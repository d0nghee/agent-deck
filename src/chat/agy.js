'use strict';

// Antigravity CLI(agy) 채팅 드라이버. 터미널 화면 대신 agy의 stream-json 입출력으로 대화한다.
//   agy --input-format stream-json --output-format stream-json [--mode X] [--conversation ID | --continue] -p ""
// 프로세스는 첫 메시지를 보낼 때 띄우고 대화가 이어지는 동안 유지한다. 한 줄에 메시지 하나씩 표준 입력으로 보낸다.
// 이 방식에는 작업마다 묻는 단계가 없다(승인이 필요한 작업은 CLI가 알아서 건너뛴다).
//
// 표준 출력(NDJSON):
//   { event: 'init', conversation_id }
//   { event: 'step_update', step_update: { step_index, state: 'ACTIVE'|'DONE', step_type, text_delta, tool_name, tool_info } }
//   { event: 'result', result: { status, response, error, usage } }

const { resolveCommand, spawnCli, killTree, readJsonLines } = require('./resolve');
const { cliEnv } = require('../env');

// agy의 도구 이름과 입력을 채팅 화면이 아는 모양으로 바꾼다. 모르는 도구는 이름과 입력을 그대로 넘긴다.
function describeStep(update) {
  const info = update.tool_info || {};
  const name = update.tool_name || info.name || 'tool';
  const parameters = info.parameters && typeof info.parameters === 'object' ? info.parameters : {};
  if (name === 'run_command') return { name: 'shell', input: { command: parameters.CommandLine || '' } };
  return { name, input: parameters };
}

function createAgyChat({ shell, command, cwd, conversationId, continueLatest, emit, getModeArgs }) {
  let child = null;
  let sessionId = conversationId || null;
  let resumeLatest = Boolean(continueLatest) && !sessionId; // 첫 실행에서 가장 최근 대화를 이어 연다
  let running = false;
  let disposed = false;
  let reloadPending = false; // 모드가 바뀌어, 지금 응답이 끝나면 프로세스를 새로 띄워야 한다
  let stderrTail = '';
  const texts = new Map(); // step_index -> 지금까지 받은 답변 글

  function dropProcess() {
    reloadPending = false;
    if (!child) return;
    const proc = child;
    child = null;
    killTree(proc);
  }

  function finishTurn(error) {
    if (!running && !error) return;
    running = false;
    texts.clear();
    emit({ type: 'turn', state: 'idle', error: error || '' });
    if (reloadPending) dropProcess();
  }

  function onStep(update) {
    const key = update.step_index;
    if (update.step_type === 'agent_response') {
      if (typeof update.text_delta === 'string' && update.text_delta) {
        texts.set(key, (texts.get(key) || '') + update.text_delta);
        emit({ type: 'phase', phase: 'writing' });
        emit({ type: 'delta', text: update.text_delta });
      }
      if (update.state === 'DONE') {
        const text = (texts.get(key) || '').trim();
        texts.delete(key);
        if (text) emit({ type: 'assistant', text });
      }
    } else if (update.step_type === 'tool') {
      const described = describeStep(update);
      const done = update.state === 'DONE';
      const output = update.tool_info && typeof update.tool_info.output === 'string' ? update.tool_info.output : '';
      // 명령 실행은 결과 글에 성공 여부가 적혀 온다(실행 자체 실패, 0이 아닌 종료 코드).
      const failed =
        done && described.name === 'shell' && /Command failed to run|exited with code (?!0\b)-?\d+/.test(output);
      emit({
        type: 'tool',
        id: `${update.conversation_id || sessionId || ''}:${key}`,
        name: described.name,
        input: described.input,
        status: failed ? 'error' : done ? 'done' : 'running',
        output,
      });
      emit({ type: 'phase', phase: done ? 'requesting' : 'tool' });
    } else if (update.step_type && update.step_type !== 'user_input') {
      emit({ type: 'phase', phase: 'thinking' });
    }
  }

  function onRecord(record) {
    if (record.event === 'init' && record.conversation_id) {
      sessionId = record.conversation_id;
      resumeLatest = false;
      emit({ type: 'session', id: sessionId });
    } else if (record.event === 'step_update' && record.step_update) {
      onStep(record.step_update);
    } else if (record.event === 'result' && record.result) {
      const result = record.result;
      const usage = result.usage || {};
      emit({
        type: 'usage',
        usage: {
          contextTokens: (usage.input_tokens || 0) + (usage.cache_read_tokens || 0),
          outputTokens: usage.output_tokens || 0,
        },
      });
      const failed = result.status && result.status !== 'SUCCESS';
      finishTurn(failed ? String(result.error || `응답이 끝나지 않았습니다 (${result.status}).`) : '');
    }
  }

  async function ensureProcess() {
    if (child) return;
    const resolved = await resolveCommand(shell, command);
    const args = ['--input-format', 'stream-json', '--output-format', 'stream-json', ...getModeArgs()];
    if (sessionId) args.push('--conversation', sessionId);
    else if (resumeLatest) args.push('--continue');
    args.push('-p', ''); // 프롬프트는 표준 입력으로 보낸다
    const proc = spawnCli(resolved, args, { cwd, env: cliEnv() });
    child = proc;
    stderrTail = '';
    readJsonLines(proc.stdout, onRecord);
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (chunk) => {
      stderrTail = (stderrTail + chunk).slice(-2000);
      // CLI가 알려 주는 주의 사항(예: 이 계정에서는 쓸 수 없는 모드)은 대화에 그대로 보여 준다.
      for (const line of String(chunk).split(/\r?\n/)) {
        const match = /^\s*warning:\s*(.+)$/i.exec(line);
        if (match) emit({ type: 'notice', text: match[1].trim() });
      }
    });
    proc.stdin.on('error', () => {});
    proc.on('error', (error) => {
      if (child === proc) child = null;
      finishTurn(`실행 실패: ${error.message}`);
    });
    proc.on('exit', (code) => {
      if (child === proc) child = null;
      if (disposed) return;
      if (running) finishTurn(stderrTail.trim().split(/\r?\n/).pop() || `Antigravity가 종료되었습니다 (코드 ${code}).`);
    });
  }

  return {
    async send(text, images = []) {
      if (running) throw new Error('이전 응답이 아직 끝나지 않았습니다.');
      running = true;
      emit({ type: 'turn', state: 'running' });
      if (images.length) {
        finishTurn('Antigravity 채팅 화면에서는 이미지를 보낼 수 없습니다.');
        return;
      }
      try {
        await ensureProcess();
        child.stdin.write(`${JSON.stringify({ event: 'user', message: { content: text } })}\n`);
      } catch (error) {
        finishTurn(error.message);
      }
    },
    // 진행 중인 응답을 멈춘다. 프로세스를 끝내고, 다음 메시지 때 같은 대화를 이어서 다시 띄운다.
    interrupt() {
      if (!child) return;
      dropProcess();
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

module.exports = { createAgyChat };
