'use strict';

// 채팅 모드 관리: 칸마다 드라이버(Claude, Codex)를 하나씩 두고, 권한 요청을 받는 파이프 서버를 운영한다.
// 드라이버가 내는 이벤트(화면이 그대로 그린다):
//   { type: 'turn', state: 'running' | 'idle', error }   응답 시작/끝
//   { type: 'session', id }                               대화 ID 확정
//   { type: 'delta', text }                               답변 글자 조각(스트리밍)
//   { type: 'assistant', text }                           완성된 답변 한 덩어리
//   { type: 'tool', id, name, input, status, output }     도구 실행 시작/끝
//   { type: 'permission', requestId, toolName, input }    허용 여부 질문
//   { type: 'permission_closed', requestId }              질문이 더 이상 유효하지 않음
//   { type: 'notice', text }                              안내/오류 문구
//   { type: 'phase', phase }                              지금 하는 일(requesting, thinking, writing, tool)
//   { type: 'usage', usage }                              사용량(대화 크기, 한도 사용률, 비용 등)

const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { createClaudeChat } = require('./claude');
const { createCodexChat } = require('./codex');
const { createAgyChat } = require('./agy');
const modes = require('../modes');
const tuning = require('../tuning');
const models = require('../models');
const accounts = require('../accounts');

// 그 에이전트를 채팅 화면으로 구동할 드라이버 종류. 없으면 빈 문자열(터미널 화면만 가능).
// Claude와 Codex는 에이전트의 "대화 기록" 설정으로, Antigravity는 실행 명령(agy)으로 가린다.
// 대화 기록을 읽을 수 없는 CLI도 채팅 화면은 쓸 수 있으므로 둘을 묶지 않는다.
function chatKind(agent) {
  if (!agent || !agent.command) return '';
  if (agent.history === 'claude' || agent.history === 'codex') return agent.history;
  if (modes.familyOf(agent.command) === 'agy') return 'agy';
  return '';
}

function createChatManager({ emit, shell, tempDir, nodePath }) {
  const chats = new Map(); // paneId -> 드라이버
  const pending = new Map(); // requestId -> { socket, paneId }
  // Windows는 이름 있는 파이프, macOS·Linux는 소켓 파일을 쓴다.
  const pipePath =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\agent-deck-${process.pid}`
      : path.join(os.tmpdir(), `agent-deck-${process.pid}.sock`);
  let toolHandler = null; // 협업 도구(list_agents, send_task) 호출을 처리하는 함수
  let counter = 0;

  const server = net.createServer((socket) => {
    let buffer = '';
    let requestId = null;
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      if (requestId) return;
      buffer += chunk;
      const index = buffer.indexOf('\n');
      if (index < 0) return;
      let request;
      try {
        request = JSON.parse(buffer.slice(0, index));
      } catch {
        socket.end(`${JSON.stringify({ allow: false, message: '요청을 읽지 못했습니다.' })}\n`);
        return;
      }
      if (!chats.has(request.paneId)) {
        socket.end(`${JSON.stringify({ allow: false, error: '이 대화의 칸이 닫혔습니다.', message: '이 대화의 칸이 닫혔습니다.' })}\n`);
        return;
      }
      if (request.kind) {
        // 허용 질문이 아니라 협업 도구 호출이다. 처리한 결과를 그대로 돌려준다.
        requestId = 'tool';
        Promise.resolve(toolHandler ? toolHandler(request) : { error: '이 기능을 쓸 수 없습니다.' })
          .catch((error) => ({ error: String((error && error.message) || error) }))
          .then((result) => socket.end(`${JSON.stringify(result)}\n`));
        return;
      }
      counter += 1;
      requestId = `r${Date.now().toString(36)}${counter}`;
      pending.set(requestId, { socket, paneId: request.paneId });
      emit(request.paneId, {
        type: 'permission',
        requestId,
        toolName: String(request.toolName || ''),
        input: request.input || {},
      });
    });
    const closed = () => {
      if (!requestId || !pending.has(requestId)) return;
      const { paneId } = pending.get(requestId);
      pending.delete(requestId);
      emit(paneId, { type: 'permission_closed', requestId });
    };
    socket.on('close', closed);
    socket.on('error', closed);
  });
  server.on('error', () => {});
  if (process.platform !== 'win32') {
    try {
      require('node:fs').unlinkSync(pipePath); // 예전 실행이 남긴 소켓 파일
    } catch {
      // 없으면 그만
    }
  }
  server.listen(pipePath);

  function dropPending(paneId) {
    for (const [requestId, entry] of [...pending]) {
      if (entry.paneId !== paneId) continue;
      pending.delete(requestId);
      if (entry.resolve) {
        entry.resolve(false);
        emit(paneId, { type: 'permission_closed', requestId });
        continue;
      }
      entry.socket.end(`${JSON.stringify({ allow: false, message: '대화가 닫혔습니다.' })}\n`);
    }
  }

  function close(paneId) {
    const chat = chats.get(paneId);
    if (!chat) return;
    chats.delete(paneId);
    dropPending(paneId);
    chat.dispose();
  }

  // pane: 설정의 칸 정보, agent: 그 칸의 에이전트. 드라이버가 없으면 만든다.
  // options.continueLatest: 대화 ID 없이 그 폴더의 가장 최근 대화를 이어 연다(지원하는 드라이버만).
  function ensure(pane, agent, options = {}) {
    let chat = chats.get(pane.id);
    if (chat) return chat;
    const common = {
      shell,
      command: agent.command,
      cwd: pane.cwd,
      conversationId: pane.conversationId,
      emit: (event) => emit(pane.id, event),
      extraEnv: accounts.envFor(agent), // 그 에이전트의 계정(설정 폴더)
    };
    const kind = chatKind(agent);
    if (kind === 'claude') {
      chat = createClaudeChat({
        ...common,
        paneId: pane.id,
        pipePath,
        tempDir,
        nodePath,
        getModeArgs: () => [...modes.launchArgs(agent.command, pane.mode), ...models.launchArgs(agent, pane.model), ...tuning.launchArgs(agent, pane, tempDir)],
      });
    } else if (kind === 'codex') {
      // Codex 채팅은 허용 범위를 -c sandbox_mode로 넘긴다. 명령이 codex가 아니어도 그 목록에서 고른다.
      chat = createCodexChat({ ...common, pipePath, nodePath, getMode: () => modes.normalize('codex', pane.mode), getModelArgs: () => [...models.launchArgs(agent, pane.model), ...tuning.launchArgs(agent, pane, tempDir)], tempDir, paneId: pane.id });
    } else if (kind === 'agy') {
      chat = createAgyChat({
        ...common,
        continueLatest: Boolean(options.continueLatest),
        getModeArgs: () => [...modes.launchArgs(agent.command, pane.mode), ...models.launchArgs(agent, pane.model)],
      });
    } else {
      throw new Error('이 에이전트는 채팅 화면을 지원하지 않습니다.');
    }
    chats.set(pane.id, chat);
    return chat;
  }

  return {
    ensure,
    close,
    // 칸의 모드가 바뀌었을 때: 오래 떠 있는 드라이버는 새 설정으로 다시 뜨게 한다.
    modeChanged(paneId) {
      const chat = chats.get(paneId);
      if (chat && chat.reload) chat.reload();
    },
    interrupt(paneId) {
      const chat = chats.get(paneId);
      if (chat) chat.interrupt();
      dropPending(paneId);
    },
    answer(requestId, allow) {
      const entry = pending.get(requestId);
      if (!entry) return;
      pending.delete(requestId);
      if (entry.resolve) {
        entry.resolve(Boolean(allow));
        return;
      }
      const answer = allow ? { allow: true } : { allow: false, message: '사용자가 거부했습니다.' };
      entry.socket.end(`${JSON.stringify(answer)}\n`);
    },
    closeAll() {
      for (const paneId of [...chats.keys()]) close(paneId);
      server.close();
    },
    has: (paneId) => chats.has(paneId),
    isDirect: (paneId) => Boolean(chats.get(paneId) && chats.get(paneId).acceptsWhileRunning),
    setToolHandler(handler) {
      toolHandler = handler;
    },
    // Agent Deck이 직접 사용자에게 묻는다(허용 카드로 보인다). 참/거짓을 돌려준다.
    askUser(paneId, toolName, input) {
      return new Promise((resolve) => {
        if (!chats.has(paneId)) {
          resolve(false);
          return;
        }
        counter += 1;
        const requestId = `r${Date.now().toString(36)}${counter}`;
        pending.set(requestId, { paneId, resolve });
        emit(paneId, { type: 'permission', requestId, toolName, input });
      });
    },
  };
}

module.exports = { createChatManager, chatKind };
