'use strict';

// Codex 채팅 드라이버. 메시지마다 `codex exec --json`을 한 번 실행하고, 두 번째 메시지부터는
// `codex exec resume <대화 ID>`로 같은 대화를 잇는다. 프롬프트는 표준 입력으로 넘긴다.
// exec 모드에는 대화형 승인 단계가 없어서, 허용 범위는 샌드박스 설정으로 정한다.

const fs = require('node:fs');
const path = require('node:path');
const { resolveCommand, spawnCli, killTree, readJsonLines } = require('./resolve');
const { cliEnv } = require('../env');
const codexHistory = require('../history/codex');

const EXTENSIONS = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };

// getMode(): 지금 칸에 설정된 모드(샌드박스 범위). modes.js에서 검증된 값이 온다.
// getModelArgs(): 지금 칸에 설정된 모델 인자(['-m', 모델] 또는 빈 배열). models.js에서 검증된 값이 온다.
// Agent Deck의 MCP 서버(협업 도구)를 이번 실행에만 붙이는 인자. 사용자의 Codex 설정 파일은 건드리지 않는다.
// 값은 TOML의 작은따옴표 문자열로 적는다(역슬래시와 큰따옴표를 그대로 쓸 수 있어 명령줄에서 깨지지 않는다).
function deckMcpArgs({ nodePath, pipePath, paneId }) {
  const script = path.join(__dirname, 'permission-mcp.js');
  const values = [nodePath, script, pipePath, paneId];
  if (!nodePath || !pipePath || values.some((value) => String(value).includes("'"))) return [];
  return [
    '-c',
    `mcp_servers.deck.command='${nodePath}'`,
    '-c',
    `mcp_servers.deck.args=['${script}']`,
    '-c',
    `mcp_servers.deck.env={ELECTRON_RUN_AS_NODE='1',DECK_PIPE='${pipePath}',DECK_PANE='${paneId}',DECK_TOOLS='collab'}`,
    // exec에는 도구마다 묻는 단계가 없어서, 이 서버의 도구는 묻지 않고 쓰게 해 둔다(실제 허용은 Agent Deck이 묻는다).
    '-c',
    "mcp_servers.deck.default_tools_approval_mode='approve'",
    // 작업을 넘기기 전에 사용자의 허용을 기다릴 수 있으므로 넉넉히 둔다.
    '-c',
    'mcp_servers.deck.tool_timeout_sec=900',
  ];
}

function createCodexChat({ shell, command, cwd, conversationId, emit, getMode, getModelArgs = () => [], tempDir, paneId, pipePath, nodePath, extraEnv = {} }) {
  let child = null;
  let threadId = conversationId || null;
  let running = false;
  let stderrTail = '';
  let disposed = false;
  let imageCount = 0;

  function finishTurn(error) {
    if (!running && !error) return;
    running = false;
    emit({ type: 'turn', state: 'idle', error: error || '' });
  }

  // 첨부 이미지는 파일로 저장해 -i 옵션으로 넘긴다.
  function saveImages(images) {
    if (!images.length) return [];
    fs.mkdirSync(tempDir, { recursive: true });
    return images.map((image) => {
      imageCount += 1;
      const file = path.join(tempDir, `img-${paneId}-${Date.now()}-${imageCount}.${EXTENSIONS[image.mediaType] || 'png'}`);
      fs.writeFileSync(file, Buffer.from(image.data, 'base64'));
      return file;
    });
  }

  function toolFromItem(item, status) {
    if (item.type === 'command_execution') {
      const failed = status === 'done' && typeof item.exit_code === 'number' && item.exit_code !== 0;
      return {
        type: 'tool',
        id: item.id,
        name: 'shell',
        input: { command: item.command },
        status: failed ? 'error' : status,
        output: item.aggregated_output || '',
      };
    }
    if (item.type === 'file_change') {
      return { type: 'tool', id: item.id, name: 'file_change', input: { changes: item.changes || [] }, status, output: '' };
    }
    if (item.type === 'mcp_tool_call') {
      return {
        type: 'tool',
        id: item.id,
        name: `${item.server || 'mcp'}.${item.tool || ''}`,
        input: item.arguments || {},
        status: item.status === 'failed' ? 'error' : status,
        output: item.error ? String(item.error.message || '') : '',
      };
    }
    if (item.type === 'web_search') {
      return { type: 'tool', id: item.id, name: 'web_search', input: { query: item.query || '' }, status, output: '' };
    }
    if (item.type === 'todo_list') {
      const lines = (item.items || []).map((todo) => `${todo.completed ? '[x]' : '[ ]'} ${todo.text}`);
      return { type: 'tool', id: item.id, name: 'todo_list', input: {}, status, output: lines.join('\n') };
    }
    if (item.id && item.type) {
      // 그 밖의 항목(하위 에이전트 띄우기 등)도 빠뜨리지 않고 카드로 보여 준다.
      const { id, type, ...rest } = item;
      const spawns = /spawn/i.test(String(item.tool || '')) || /spawn/i.test(type);
      return { type: 'tool', id, name: spawns ? 'spawn_agent' : String(item.tool || type), input: rest, status, output: '' };
    }
    return null;
  }

  // 한도 사용률과 대화 크기는 exec 출력에는 없고 기록 파일에 남으므로, 응답이 끝난 뒤 거기서 읽는다.
  function emitUsage(turnUsage) {
    let usage = null;
    try {
      usage = threadId ? codexHistory.usage(threadId) : null;
    } catch {
      usage = null;
    }
    if (!usage && turnUsage) {
      usage = { contextTokens: turnUsage.input_tokens || 0, outputTokens: turnUsage.output_tokens || 0, limits: [] };
    }
    if (usage) emit({ type: 'usage', usage });
  }

  function onRecord(record) {
    if (record.type === 'thread.started' && record.thread_id) {
      threadId = record.thread_id;
      emit({ type: 'session', id: threadId });
    } else if (record.type === 'turn.started') {
      emit({ type: 'phase', phase: 'requesting' });
    } else if (record.type === 'item.started' || record.type === 'item.updated' || record.type === 'item.completed') {
      const item = record.item || {};
      const done = record.type === 'item.completed';
      if (item.type === 'agent_message') {
        if (done && item.text) emit({ type: 'assistant', text: item.text });
      } else if (item.type === 'reasoning') {
        emit({ type: 'phase', phase: 'thinking' });
      } else if (item.type === 'error') {
        if (done) emit({ type: 'notice', text: String(item.message || '오류') });
      } else {
        const tool = toolFromItem(item, done ? 'done' : 'running');
        if (tool) {
          emit(tool);
          emit({ type: 'phase', phase: done ? 'requesting' : 'tool' });
        }
      }
    } else if (record.type === 'turn.completed') {
      emitUsage(record.usage);
      finishTurn('');
    } else if (record.type === 'turn.failed') {
      finishTurn(String((record.error && record.error.message) || '응답에 실패했습니다.'));
    } else if (record.type === 'error') {
      emit({ type: 'notice', text: String(record.message || '오류') });
    }
  }

  return {
    // images: [{ mediaType, data(base64) }]
    async send(text, images = []) {
      if (running) throw new Error('이전 응답이 아직 끝나지 않았습니다.');
      running = true;
      emit({ type: 'turn', state: 'running' });
      try {
        const resolved = await resolveCommand(shell, command);
        const args = threadId ? ['exec', 'resume', threadId] : ['exec'];
        // -i는 여러 값을 받으므로 파일마다 따로 적고, 프롬프트 자리('-')와 붙지 않게 다른 옵션 앞에 둔다.
        for (const file of saveImages(images)) args.push('-i', file);
        args.push(...getModelArgs(), '--json', '--skip-git-repo-check', '-c', `sandbox_mode=${getMode()}`, ...deckMcpArgs({ nodePath, pipePath, paneId }), '-');
        const proc = spawnCli(resolved, args, { cwd, env: { ...cliEnv(), ...extraEnv } });
        child = proc;
        stderrTail = '';
        readJsonLines(proc.stdout, onRecord);
        proc.stderr.setEncoding('utf8');
        proc.stderr.on('data', (chunk) => {
          stderrTail = (stderrTail + chunk).slice(-2000);
        });
        proc.stdin.on('error', () => {});
        proc.on('error', (error) => {
          if (child !== proc) return;
          child = null;
          finishTurn(`실행 실패: ${error.message}`);
        });
        proc.on('exit', (code) => {
          // 다음 메시지를 이미 새 프로세스로 보낸 뒤에 이전 프로세스가 끝나는 경우가 있다. 그때는 새 턴을 끝내면 안 된다.
          if (child !== proc) return;
          child = null;
          if (disposed) return;
          if (running) finishTurn(code === 0 ? '' : stderrTail.trim() || `Codex가 종료되었습니다 (코드 ${code}).`);
        });
        proc.stdin.end(text, 'utf8');
      } catch (error) {
        finishTurn(error.message);
      }
    },
    interrupt() {
      if (!child) return;
      const proc = child;
      child = null;
      killTree(proc);
      finishTurn('중단했습니다.');
    },
    dispose() {
      disposed = true;
      if (child) killTree(child);
      child = null;
    },
  };
}

module.exports = { createCodexChat };
