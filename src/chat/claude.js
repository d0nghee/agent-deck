'use strict';

// Claude Code 채팅 드라이버. 터미널 화면 대신 `claude -p`의 stream-json 입출력으로 대화한다.
// 프로세스는 첫 메시지를 보낼 때 띄우고, 대화가 이어지는 동안 유지한다.
// 권한 요청은 --permission-prompt-tool로 지정한 MCP 도구(permission-mcp.js)가 앱으로 넘긴다.

const fs = require('node:fs');
const path = require('node:path');
const { resolveCommand, spawnCli, killTree, readJsonLines } = require('./resolve');
const { cliEnv } = require('../env');
const { limitsFromEvent } = require('./claude-usage');

// getModeArgs(): 지금 칸에 설정된 모드를 명령줄 인자로 바꾼 것(예: ['--permission-mode', 'plan'])
function createClaudeChat({ shell, command, cwd, conversationId, emit, paneId, pipePath, tempDir, nodePath, getModeArgs, extraEnv = {} }) {
  let child = null;
  let sessionId = conversationId || null;
  let running = false;
  let stderrTail = '';
  let disposed = false;
  let model = '';
  let limits = [];
  let reloadPending = false; // 모드가 바뀌어, 지금 응답이 끝나면 프로세스를 새로 띄워야 한다
  // 응답 중에 보낸 메시지 수. CLI가 받아 두었다가 지금 턴 안에서 읽거나, 턴이 끝난 뒤 다음 턴으로 처리한다.
  let queued = 0;
  let nextTurnTimer = null; // 턴이 끝났을 때, 받아 둔 메시지로 다음 턴이 시작되는지 잠깐 기다린다

  function writeMcpConfig() {
    fs.mkdirSync(tempDir, { recursive: true });
    const file = path.join(tempDir, `mcp-${paneId}.json`);
    const config = {
      mcpServers: {
        deck: {
          command: nodePath,
          args: [path.join(__dirname, 'permission-mcp.js')],
          env: { ELECTRON_RUN_AS_NODE: '1', DECK_PIPE: pipePath, DECK_PANE: paneId },
        },
      },
    };
    fs.writeFileSync(file, JSON.stringify(config), 'utf8');
    return file;
  }

  // 프로세스를 내려 둔다. 다음 메시지 때 같은 대화를 이어서(--resume) 새 설정으로 다시 띄운다.
  function dropProcess() {
    reloadPending = false;
    if (!child) return;
    const proc = child;
    child = null;
    killTree(proc);
  }

  function finishTurn(error) {
    if (nextTurnTimer) {
      clearTimeout(nextTurnTimer);
      nextTurnTimer = null;
    }
    queued = 0;
    if (!running && !error) return;
    running = false;
    emit({ type: 'turn', state: 'idle', error: error || '' });
    if (reloadPending) dropProcess();
  }

  // 응답이 끝날 때 오는 사용량을 화면용으로 정리한다.
  function usageFromResult(record) {
    const usage = record.usage || {};
    const perModel = record.modelUsage || {};
    const modelName = model || Object.keys(perModel)[0] || '';
    const last = Array.isArray(usage.iterations) && usage.iterations.length ? usage.iterations.at(-1) : usage;
    return {
      model: modelName,
      // 마지막 요청에 들어간 입력 전체(캐시 포함)가 지금 대화가 차지하는 크기다.
      contextTokens:
        (last.input_tokens || 0) + (last.cache_read_input_tokens || 0) + (last.cache_creation_input_tokens || 0),
      contextWindow: (perModel[modelName] && perModel[modelName].contextWindow) || 0,
      outputTokens: usage.output_tokens || 0,
      costUsd: typeof record.total_cost_usd === 'number' ? record.total_cost_usd : null,
      limits,
      plan: '',
    };
  }

  function onRecord(record) {
    if (record.type === 'system' && record.subtype === 'init' && record.session_id) {
      sessionId = record.session_id;
      model = record.model || model;
      emit({ type: 'session', id: sessionId });
      if (nextTurnTimer) {
        // 받아 둔 메시지로 다음 턴이 시작됐다.
        clearTimeout(nextTurnTimer);
        nextTurnTimer = null;
        queued = Math.max(0, queued - 1);
        emit({ type: 'turn', state: 'running', next: true });
      }
      return;
    }
    if (record.type === 'rate_limit_event' && record.rate_limit_info) {
      limits = limitsFromEvent(record.rate_limit_info);
      emit({ type: 'usage', usage: { limits } });
      return;
    }
    if (record.parent_tool_use_id) return; // 하위 에이전트 내부 메시지는 표시하지 않는다
    if (record.type === 'system' && record.subtype === 'status') {
      if (record.status === 'requesting') emit({ type: 'phase', phase: 'requesting' });
    } else if (record.type === 'stream_event') {
      const event = record.event || {};
      if (event.type === 'content_block_start' && event.content_block) {
        const kind = event.content_block.type;
        if (kind === 'thinking' || kind === 'redacted_thinking') emit({ type: 'phase', phase: 'thinking' });
        else if (kind === 'text') emit({ type: 'phase', phase: 'writing' });
        else if (kind === 'tool_use') emit({ type: 'phase', phase: 'tool' });
      } else if (event.type === 'content_block_delta' && event.delta && event.delta.type === 'text_delta') {
        emit({ type: 'delta', text: event.delta.text || '' });
      }
    } else if (record.type === 'assistant' && record.message) {
      for (const block of record.message.content || []) {
        if (block.type === 'text' && block.text) emit({ type: 'assistant', text: block.text });
        else if (block.type === 'tool_use') {
          emit({ type: 'tool', id: block.id, name: block.name, input: block.input || {}, status: 'running' });
        }
      }
    } else if (record.type === 'user' && record.message && Array.isArray(record.message.content)) {
      for (const block of record.message.content) {
        if (block.type !== 'tool_result') continue;
        const output =
          typeof block.content === 'string'
            ? block.content
            : (block.content || []).map((part) => (part && typeof part.text === 'string' ? part.text : '')).join('');
        emit({ type: 'tool', id: block.tool_use_id, status: block.is_error ? 'error' : 'done', output });
      }
    } else if (record.type === 'prompt_suggestion') {
      // 다음 단계가 뻔하지 않으면 CLI가 아무것도 보내지 않는다.
      const text = typeof record.suggestion === 'string' ? record.suggestion.replace(/\s+/g, ' ').trim().slice(0, 200) : '';
      if (text) emit({ type: 'suggestion', text });
    } else if (record.type === 'result') {
      emit({ type: 'usage', usage: usageFromResult(record) });
      if (record.is_error || queued === 0) {
        finishTurn(record.is_error ? String(record.result || record.subtype || '오류가 발생했습니다.') : '');
      } else if (!nextTurnTimer) {
        // 응답 중에 보낸 메시지가 있다. CLI가 그것으로 다음 턴을 곧 시작하면 계속 응답 중으로 두고,
        // 이미 지금 턴 안에서 읽었다면 다음 턴이 없으므로 잠시 뒤 끝난 것으로 본다.
        nextTurnTimer = setTimeout(() => {
          nextTurnTimer = null;
          finishTurn('');
        }, 3000);
      }
    }
  }

  async function ensureProcess() {
    if (child) return;
    const resolved = await resolveCommand(shell, command);
    const args = [
      '-p',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--verbose',
      '--include-partial-messages',
      '--mcp-config',
      writeMcpConfig(),
      '--permission-prompt-tool',
      'mcp__deck__approve',
      // 협업 도구는 Agent Deck이 직접 사용자에게 묻고 제한하므로 CLI의 허용 질문은 거치지 않는다.
      '--allowedTools',
      'mcp__deck__list_agents,mcp__deck__send_task,mcp__deck__offer_review',
    ];
    args.push(...getModeArgs());
    // 턴이 끝날 때마다 다음에 보낼 법한 말을 예측해 보내 달라고 한다(prompt_suggestion 메시지).
    args.push('--prompt-suggestions', 'true');
    if (sessionId) args.push('--resume', sessionId);
    // 예측은 이 환경 변수까지 켜야 실제로 만들어진다(옵션만으로는 오지 않는다).
    const proc = spawnCli(resolved, args, { cwd, env: { ...cliEnv(), ...extraEnv, CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: 'true' } });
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
      // 중단한 뒤 새 프로세스로 다음 메시지를 보낸 다음에 이전 프로세스가 끝나는 경우가 있다. 그때는 새 턴을 끝내면 안 된다.
      if (child !== proc) return;
      child = null;
      if (disposed) return;
      if (running) finishTurn(stderrTail.trim() || `Claude Code가 종료되었습니다 (코드 ${code}).`);
    });
  }

  return {
    acceptsWhileRunning: true, // 응답 중에 보낸 메시지를 CLI가 직접 받아 처리한다
    // images: [{ mediaType, data(base64) }]
    async send(text, images = []) {
      // 응답 중에도 받는다: CLI에 바로 넘기면 CLI가 알아서 끼워 넣거나 다음 턴으로 처리한다.
      const during = running;
      if (during) queued += 1;
      else {
        running = true;
        emit({ type: 'turn', state: 'running' });
      }
      try {
        await ensureProcess();
        const content = images.length
          ? [
              ...images.map((image) => ({
                type: 'image',
                source: { type: 'base64', media_type: image.mediaType, data: image.data },
              })),
              { type: 'text', text },
            ]
          : text;
        const message = { type: 'user', message: { role: 'user', content }, parent_tool_use_id: null };
        child.stdin.write(`${JSON.stringify(message)}\n`);
      } catch (error) {
        finishTurn(error.message);
      }
    },
    // 진행 중인 응답을 멈춘다. 프로세스를 끝내고, 다음 메시지 때 같은 대화를 이어서 다시 띄운다.
    interrupt() {
      if (!child) return;
      const proc = child;
      child = null;
      killTree(proc);
      finishTurn('중단했습니다.');
    },
    // 모드가 바뀌었을 때 부른다. 응답 중이면 끝난 뒤에, 아니면 바로 프로세스를 내린다.
    reload() {
      if (running) reloadPending = true;
      else dropProcess();
    },
    dispose() {
      disposed = true;
      if (child) killTree(child);
      child = null;
    },
  };
}

module.exports = { createClaudeChat };
