'use strict';

// Claude Code가 띄우는 아주 작은 MCP 서버. 도구 하나(approve)만 제공한다.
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
function askApp(toolName, input) {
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
    socket.on('connect', () => socket.write(`${JSON.stringify({ paneId, toolName, input })}\n`));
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
        {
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
        },
      ],
    });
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
