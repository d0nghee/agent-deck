'use strict';

// Claude Code 채팅 드라이버. 터미널 화면 대신 `claude -p`의 stream-json 입출력으로 대화한다.
// 프로세스는 첫 메시지를 보낼 때 띄우고, 대화가 이어지는 동안 유지한다.
// 권한 요청은 --permission-prompt-tool로 지정한 MCP 도구(permission-mcp.js)가 앱으로 넘긴다.

const fs = require('node:fs');
const path = require('node:path');
const { resolveCommand, spawnCli, killTree, readJsonLines } = require('./resolve');
const { cliEnv } = require('../env');

function createClaudeChat({ shell, command, cwd, conversationId, emit, paneId, pipePath, tempDir, nodePath }) {
  let child = null;
  let sessionId = conversationId || null;
  let running = false;
  let stderrTail = '';
  let disposed = false;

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

  function finishTurn(error) {
    if (!running && !error) return;
    running = false;
    emit({ type: 'turn', state: 'idle', error: error || '' });
  }

  function onRecord(record) {
    if (record.type === 'system' && record.subtype === 'init' && record.session_id) {
      sessionId = record.session_id;
      emit({ type: 'session', id: sessionId });
      return;
    }
    if (record.parent_tool_use_id) return; // 하위 에이전트 내부 메시지는 표시하지 않는다
    if (record.type === 'stream_event') {
      const event = record.event || {};
      if (event.type === 'content_block_delta' && event.delta && event.delta.type === 'text_delta') {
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
    } else if (record.type === 'result') {
      finishTurn(record.is_error ? String(record.result || record.subtype || '오류가 발생했습니다.') : '');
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
    ];
    if (sessionId) args.push('--resume', sessionId);
    const proc = spawnCli(resolved, args, { cwd, env: cliEnv() });
    child = proc;
    stderrTail = '';
    readJsonLines(proc.stdout, onRecord);
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (chunk) => {
      stderrTail = (stderrTail + chunk).slice(-2000);
    });
    proc.stdin.on('error', () => {});
    proc.on('error', (error) => {
      if (child === proc) child = null;
      finishTurn(`실행 실패: ${error.message}`);
    });
    proc.on('exit', (code) => {
      if (child === proc) child = null;
      if (disposed) return;
      if (running) finishTurn(stderrTail.trim() || `Claude Code가 종료되었습니다 (코드 ${code}).`);
    });
  }

  return {
    async send(text) {
      if (running) throw new Error('이전 응답이 아직 끝나지 않았습니다.');
      running = true;
      emit({ type: 'turn', state: 'running' });
      try {
        await ensureProcess();
        const message = { type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null };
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
    dispose() {
      disposed = true;
      if (child) killTree(child);
      child = null;
    },
  };
}

module.exports = { createClaudeChat };
