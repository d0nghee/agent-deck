'use strict';

// CLI(Claude Code, Codex)가 띄우는 아주 작은 MCP 서버.
//  - approve: Claude Code의 허용 질문을 앱으로 넘긴다(아래 설명).
//  - list_agents, send_task: 다른 칸의 에이전트에게 작업을 넘기는 협업 도구. 실제 처리는 앱(src/collab.js)이 한다.
//  - offer_review: 다른 에이전트가 검증할 문서를 만들었다고 알린다. 앱은 사용자에게 검토 버튼만 보인다.
// DECK_TOOLS=collab 이면 협업 도구만 보인다(Codex에는 approve가 필요 없다).
// Claude Code는 --permission-prompt-tool로 지정된 이 도구에게 "이 작업을 허용할까?"를 묻고,
// 이 스크립트는 그 질문을 Agent Deck 앱(이름 있는 파이프)으로 넘겨 사용자의 답을 기다린다.
// 환경 변수: DECK_PIPE(앱의 파이프 경로), DECK_PANE(질문을 보여 줄 칸 ID)

const net = require('node:net');
const readline = require('node:readline');

const pipePath = process.env.DECK_PIPE;
const paneId = process.env.DECK_PANE;

function reply(id, result) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
}

function fail(id, message) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message } })}\n`);
}

// 앱에 묻고 { allow, message }를 받는다. 앱에 닿지 못하면 거부로 처리한다.
function askApp(toolName, input, extra) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (answer) => {
      if (settled) return;
      settled = true;
      resolve(answer);
    };
    const socket = net.connect(pipePath);
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('connect', () => socket.write(`${JSON.stringify({ paneId, toolName, input, ...(extra || {}) })}\n`));
    socket.on('data', (chunk) => {
      buffer += chunk;
      const index = buffer.indexOf('\n');
      if (index < 0) return;
      try {
        done(JSON.parse(buffer.slice(0, index)));
      } catch {
        done({ allow: false, message: '앱의 응답을 읽지 못했습니다.' });
      }
      socket.end();
    });
    socket.on('error', () => done({ allow: false, message: 'Agent Deck 앱에 연결하지 못했습니다.' }));
    socket.on('close', () => done({ allow: false, message: '응답 없이 연결이 닫혔습니다.' }));
  });
}

const APPROVE_TOOL = {
  name: 'approve',
  description: 'Ask the Agent Deck user whether a tool call may run.',
  inputSchema: {
    type: 'object',
    properties: {
      tool_name: { type: 'string' },
      input: { type: 'object' },
      tool_use_id: { type: 'string' },
    },
    required: ['tool_name', 'input'],
  },
};

const COLLAB_TOOLS = [
  {
    name: 'list_agents',
    description:
      'List the other agents (chat panes) open in Agent Deck that can take a task. Use this only when the user has explicitly asked you to hand work to, or get a review or verification from, another agent. Never use it on your own initiative.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'send_task',
    description:
      'Hand a task to another agent open in Agent Deck. Use only when the user explicitly asked for it. The call returns at once; the result arrives later as a new message in this conversation, so end your turn after calling it and do not call it again while waiting. Write the instruction so it stands on its own: the other agent does not see this conversation.',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'The id of the pane from list_agents.' },
        instruction: { type: 'string', description: 'What to do, what to check, and what to report back. Point to files by path instead of pasting long content.' },
        title: { type: 'string', description: 'A short name for the task.' },
        where: {
          type: 'string',
          enum: ['current', 'new'],
          description: "'current' (default) continues in the target pane's conversation: use it for follow-ups of the same task. 'new' opens a fresh pane of that agent in your folder: use it for an independent review or when the target is busy with unrelated work. If you already opened a pane this way and it is idle, Agent Deck continues in that pane instead of opening another.",
        },
      },
      required: ['target', 'instruction'],
    },
  },
  {
    name: 'offer_review',
    description:
      'Tell Agent Deck that a file you just wrote or changed is a document meant for another agent to verify or carry out: an instruction sheet, a verification or evaluation request (지시서, 검증 요청서, 평가 지시서). Agent Deck then shows the user a review button next to that file. This sends nothing and starts nothing; only the user can start the review. Call it once per such document, right after writing it.',
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string', description: 'Path of the document, absolute or relative to your working folder. It must exist.' },
        title: { type: 'string', description: 'A short name for the document.' },
      },
      required: ['file'],
    },
  },
];

async function handle(message) {
  const { id, method, params } = message;
  if (method === 'initialize') {
    reply(id, {
      protocolVersion: (params && params.protocolVersion) || '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'agent-deck', version: '1.0.0' },
    });
  } else if (method === 'tools/list') {
    reply(id, {
      tools: [
        ...COLLAB_TOOLS,
        ...(process.env.DECK_TOOLS === 'collab' ? [] : [APPROVE_TOOL]),
      ],
    });
  } else if (method === 'tools/call' && params && COLLAB_TOOLS.some((tool) => tool.name === params.name)) {
    // 협업 도구: 앱이 처리한 결과를 그대로 돌려준다. 누가 불렀는지는 앱이 넣어 준 DECK_PANE으로 정해진다.
    const answer = await askApp('', {}, { kind: params.name, args: params.arguments || {} });
    const failed = Boolean(answer && answer.error) || (answer && answer.allow === false);
    const text = failed ? String(answer.error || answer.message || '실패했습니다.') : JSON.stringify(answer);
    reply(id, { content: [{ type: 'text', text }], isError: failed });
  } else if (method === 'tools/call') {
    const args = (params && params.arguments) || {};
    const answer = await askApp(String(args.tool_name || ''), args.input || {});
    const decision = answer.allow
      ? { behavior: 'allow', updatedInput: args.input || {} }
      : { behavior: 'deny', message: answer.message || '사용자가 거부했습니다.' };
    reply(id, { content: [{ type: 'text', text: JSON.stringify(decision) }] });
  } else if (method === 'ping') {
    reply(id, {});
  } else if (id !== undefined) {
    fail(id, `지원하지 않는 요청: ${method}`);
  }
}

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  handle(message).catch(() => {
    if (message.id !== undefined) fail(message.id, '내부 오류');
  });
});
