'use strict';

// Codex 채팅 드라이버. 메시지마다 `codex exec --json`을 한 번 실행하고, 두 번째 메시지부터는
// `codex exec resume <대화 ID>`로 같은 대화를 잇는다. 프롬프트는 표준 입력으로 넘긴다.
// exec 모드에는 대화형 승인 단계가 없어서, 허용 범위는 샌드박스 설정으로 정한다.

const { resolveCommand, spawnCli, killTree, readJsonLines } = require('./resolve');
const { cliEnv } = require('../env');

const SANDBOXES = ['read-only', 'workspace-write', 'danger-full-access'];

function createCodexChat({ shell, command, cwd, conversationId, emit, getSandbox }) {
  let child = null;
  let threadId = conversationId || null;
  let running = false;
  let stderrTail = '';
  let disposed = false;

  function finishTurn(error) {
    if (!running && !error) return;
    running = false;
    emit({ type: 'turn', state: 'idle', error: error || '' });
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
    return null;
  }

  function onRecord(record) {
    if (record.type === 'thread.started' && record.thread_id) {
      threadId = record.thread_id;
      emit({ type: 'session', id: threadId });
    } else if (record.type === 'item.started' || record.type === 'item.updated' || record.type === 'item.completed') {
      const item = record.item || {};
      const done = record.type === 'item.completed';
      if (item.type === 'agent_message') {
        if (done && item.text) emit({ type: 'assistant', text: item.text });
      } else if (item.type === 'error') {
        if (done) emit({ type: 'notice', text: String(item.message || '오류') });
      } else {
        const tool = toolFromItem(item, done ? 'done' : 'running');
        if (tool) emit(tool);
      }
    } else if (record.type === 'turn.completed') {
      finishTurn('');
    } else if (record.type === 'turn.failed') {
      finishTurn(String((record.error && record.error.message) || '응답에 실패했습니다.'));
    } else if (record.type === 'error') {
      emit({ type: 'notice', text: String(record.message || '오류') });
    }
  }

  return {
    async send(text) {
      if (running) throw new Error('이전 응답이 아직 끝나지 않았습니다.');
      running = true;
      emit({ type: 'turn', state: 'running' });
      try {
        const resolved = await resolveCommand(shell, command);
        const sandbox = SANDBOXES.includes(getSandbox()) ? getSandbox() : 'workspace-write';
        const args = threadId ? ['exec', 'resume', threadId] : ['exec'];
        args.push('--json', '--skip-git-repo-check', '-c', `sandbox_mode=${sandbox}`, '-');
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

module.exports = { createCodexChat, SANDBOXES };
