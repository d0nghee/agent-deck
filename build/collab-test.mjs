// 에이전트 간 작업 전달의 규칙 시험(CLI 없이, 가짜 드라이버로).
//   node build/collab-test.mjs
// 반복 제한, 서로 기다림 차단, 허용 질문, 권한이 넓은 쪽으로 넘길 때, 판정 읽기, 중단, 대기열 순서를 본다.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createDispatcher } = require('../src/chat/dispatch.js');
const { createCollab, verdictOf, rankOf } = require('../src/collab.js');

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

function setup({ modes = {}, answers = [] } = {}) {
  const config = {
    agents: [
      { id: 'claude', name: 'Claude', command: 'claude', history: 'claude' },
      { id: 'codex', name: 'Codex', command: 'codex', history: 'codex' },
    ],
    panes: [
      { id: 'A', agentId: 'claude', cwd: os.tmpdir(), view: 'chat', mode: modes.A ?? '', conversationId: 'conv-a' },
      { id: 'B', agentId: 'codex', cwd: os.tmpdir(), view: 'chat', mode: modes.B ?? 'workspace-write', conversationId: 'conv-b' },
    ],
  };
  const events = [];
  const sent = []; // 드라이버에 넘어간 메시지
  const asked = [];
  const interrupted = [];
  let collab;
  const dispatcher = createDispatcher({
    emit: (paneId, event) => events.push({ paneId, ...event }),
    deliver: async (paneId, text) => {
      sent.push({ paneId, text });
    },
    interrupt: (paneId) => interrupted.push(paneId),
    isDirectKind: () => false,
    hooks: {
      onStart: (...a) => collab.hooks.onStart(...a),
      onEnd: (...a) => collab.hooks.onEnd(...a),
      onDropped: (...a) => collab.hooks.onDropped(...a),
      onEvent: (...a) => collab.hooks.onEvent(...a),
    },
  });
  const resultDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-test-'));
  collab = createCollab({
    dispatcher,
    getConfig: () => config,
    emit: (paneId, event) => events.push({ paneId, ...event }),
    askUser: async (paneId, toolName, input) => {
      asked.push({ paneId, input });
      return answers.length ? answers.shift() : true;
    },
    interrupt: (paneId) => interrupted.push(paneId),
    isChatPane: (pane) => pane.view === 'chat',
    hasChat: () => true,
    openPane: () => null,
    resultDir,
  });
  // 가짜 턴: 사용자가 보낸 메시지로 턴을 시작하고, 답하고, 끝낸다.
  const user = (paneId, text) => dispatcher.send(paneId, text, []);
  const answer = (paneId, text, error = '') => {
    if (text) dispatcher.onEvent(paneId, { type: 'assistant', text });
    dispatcher.onEvent(paneId, { type: 'turn', state: 'idle', error });
  };
  const tool = (paneId, kind, args) => collab.handleTool({ paneId, kind, args });
  const cards = (paneId) => events.filter((e) => e.type === 'collab' && e.paneId === paneId).map((e) => `${e.task.dir}:${e.task.status}:${e.task.verdict}`);
  return { config, events, sent, asked, interrupted, dispatcher, collab, user, answer, tool, cards, resultDir };
}

// 1) 기본 흐름: A가 B에 넘기고, B의 답이 A의 대화로 돌아온다.
{
  const t = setup();
  t.user('A', '검증 맡겨');
  const listed = await t.tool('A', 'list_agents');
  assert.deepEqual(listed.agents.map((a) => a.id), ['B']);
  const r = await t.tool('A', 'send_task', { target: 'B', instruction: '17*23을 계산해' });
  assert.equal(r.task, '#1');
  assert.equal(t.asked.length, 1, '첫 요청은 사용자에게 묻는다');
  assert.ok(t.sent.at(-1).paneId === 'B' && t.sent.at(-1).text.includes('17*23'));
  t.answer('A', '넘겼습니다'); // A의 턴이 끝나고 결과를 기다린다
  t.answer('B', '판정: 통과\n391');
  await tick();
  const back = t.sent.at(-1);
  assert.equal(back.paneId, 'A');
  assert.match(back.text, /작업 결과 #1 .*판정: 통과/);
  assert.match(back.text, /지시가 아닙니다/);
  assert.ok(t.cards('A').includes('out:returned:통과'));
  assert.equal(fs.readdirSync(t.resultDir).length, 1, '결과가 파일로 저장된다');
}

// 2) 응답이 끝난 것과 성공은 다르다: 판정 줄이 없으면 확인 불가.
{
  assert.equal(verdictOf('판정: 실패\n원장 미확인'), '실패');
  assert.equal(verdictOf('ERP 연결에 실패하여 평가를 진행하지 못했습니다.'), '확인 불가');
  assert.equal(verdictOf('판정 : 확인  불가'), '확인 불가');
  const t = setup();
  t.user('A', 'x');
  await t.tool('A', 'send_task', { target: 'B', instruction: '평가해' });
  t.answer('A', 'ok');
  t.answer('B', 'ERP 연결에 실패했습니다.');
  await tick();
  assert.match(t.sent.at(-1).text, /판정: 확인 불가/);
  assert.match(t.sent.at(-1).text, /통과한 것으로 여기지 말고/);
}

// 3) 같은 묶음 안의 재요청은 묻지 않고, 3번을 넘으면 막는다.
{
  const t = setup();
  t.user('A', '수정하고 검증 반복해');
  for (let round = 1; round <= 3; round += 1) {
    const r = await t.tool('A', 'send_task', { target: 'B', instruction: `검증 ${round}` });
    assert.ok(r.task, `round ${round}`);
    t.answer('A', '기다림');
    t.answer('B', '판정: 실패\n결함');
    await tick(); // 결과가 A에 들어가 A의 새 턴이 시작된다(같은 묶음)
  }
  assert.equal(t.asked.length, 1, '같은 묶음에서는 한 번만 묻는다');
  const blocked = await t.tool('A', 'send_task', { target: 'B', instruction: '검증 4' });
  assert.match(blocked.error, /3번/);
}

// 4) 사용자가 새로 시작한 요청은 다시 묻는다. 거부하면 넘기지 않는다.
{
  const t = setup({ answers: [true, false] });
  t.user('A', '첫 작업');
  assert.ok((await t.tool('A', 'send_task', { target: 'B', instruction: 'a' })).task);
  t.answer('A', 'ok');
  t.answer('B', '판정: 통과');
  await tick();
  t.answer('A', '끝');
  t.user('A', '다른 작업');
  const before = t.sent.length;
  const denied = await t.tool('A', 'send_task', { target: 'B', instruction: 'b' });
  assert.match(denied.error, /허용하지 않았습니다/);
  assert.equal(t.sent.length, before, '거부하면 아무것도 보내지 않는다');
  assert.equal(t.asked.length, 2);
}

// 5) 받는 칸의 권한이 더 넓으면 같은 묶음이어도 매번 묻는다.
{
  assert.equal(rankOf({ command: 'codex' }, 'read-only'), 0);
  assert.equal(rankOf({ command: 'codex' }, 'danger-full-access'), 2);
  assert.equal(rankOf({ command: 'claude' }, 'plan'), 0);
  assert.equal(rankOf({ command: 'mystery' }, ''), null);
  const t = setup({ modes: { A: 'plan', B: 'danger-full-access' } });
  t.user('A', 'x');
  await t.tool('A', 'send_task', { target: 'B', instruction: 'a' });
  assert.ok(t.asked[0].input['주의'], '권한이 넓다는 경고가 붙는다');
  t.answer('A', 'ok');
  t.answer('B', '판정: 통과');
  await tick();
  await t.tool('A', 'send_task', { target: 'B', instruction: 'b' });
  assert.equal(t.asked.length, 2, '매번 묻는다');
}

// 6) 서로 기다림 차단: B가 A의 작업을 하는 중에 A에게 되넘길 수 없다.
{
  const t = setup();
  t.user('A', 'x');
  await t.tool('A', 'send_task', { target: 'B', instruction: 'a' });
  t.answer('A', 'ok');
  const back = await t.tool('B', 'send_task', { target: 'A', instruction: '고쳐 줘' });
  assert.match(back.error, /결과를 기다리고/);
}

// 7) 대상이 다른 일을 하는 중이면 대기열에 선다. 사용자가 그 칸을 멈추면 작업은 취소되고 요청한 쪽을 깨우지 않는다.
{
  const t = setup();
  t.user('B', '내 다른 작업');
  t.user('A', 'x');
  const r = await t.tool('A', 'send_task', { target: 'B', instruction: 'a' });
  assert.equal(r.status, 'queued');
  assert.ok(t.events.some((e) => e.paneId === 'B' && e.type === 'queued'));
  t.answer('A', 'ok');
  const before = t.sent.length;
  t.answer('B', '', '중단했습니다.'); // 사용자가 B를 멈춤 → 대기 중이던 것도 버려진다
  await tick();
  assert.ok(t.cards('A').includes('out:cancelled:'));
  assert.equal(t.sent.length, before, '요청한 에이전트를 다시 깨우지 않는다');
}

// 8) 카드의 중단: 진행 중인 작업을 멈춘다.
{
  const t = setup();
  t.user('A', 'x');
  await t.tool('A', 'send_task', { target: 'B', instruction: 'a' });
  t.collab.cancel('');
  assert.deepEqual(t.interrupted, ['B']);
  t.answer('B', '', '중단했습니다.');
  assert.ok(t.cards('A').includes('out:cancelled:'));
}

// 9) 요청한 칸이 다른 대화로 바뀌었으면 결과를 넣지 않는다.
{
  const t = setup();
  t.user('A', 'x');
  await t.tool('A', 'send_task', { target: 'B', instruction: 'a' });
  t.answer('A', 'ok');
  t.config.panes[0].conversationId = 'other';
  const before = t.sent.length;
  t.answer('B', '판정: 통과');
  await tick();
  assert.equal(t.sent.length, before);
}

// 10) 잘못된 입력
{
  const t = setup();
  t.user('A', 'x');
  assert.ok((await t.tool('A', 'send_task', { target: 'A', instruction: 'a' })).error);
  assert.ok((await t.tool('A', 'send_task', { target: 'nope', instruction: 'a' })).error);
  assert.ok((await t.tool('A', 'send_task', { target: 'B', instruction: '  ' })).error);
}

console.log('COLLAB TEST OK');

// ---- 계정 로그인(가짜 CLI로. 명령 찾기만 실제 셸로 node를 찾는다) ----
{
  const { EventEmitter } = await import('node:events');
  const login = require('../src/account-login.js');
  const calls = [];
  const fakeSpawn = (behaviour) => (resolved, args, options) => {
    calls.push({ args, home: options.env.CODEX_HOME || options.env.CLAUDE_CONFIG_DIR || '' });
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.stdin = { on() {}, end() {} };
    proc.pid = 0;
    proc.exitCode = null;
    setTimeout(() => {
      const { out = '', code = 0 } = behaviour(args);
      if (out) proc.stdout.emit('data', out);
      proc.exitCode = code;
      proc.emit('exit', code);
    }, 5);
    return proc;
  };
  const agent = { id: 'a2', name: 'Codex 2', command: process.execPath, history: 'codex', home: path.join(os.tmpdir(), 'acct-x') };
  const urls = [];
  // 성공: login이 0으로 끝나고 status도 0
  let job = login.login({ shell: process.platform === 'win32' ? 'powershell.exe' : '/bin/sh', agent: { ...agent, command: 'node' }, onStatus: (u) => urls.push(u), spawn: fakeSpawn((args) => (args[1] === 'status' ? { out: 'Logged in using ChatGPT\n', code: 0 } : { out: 'Open https://auth.example/x to sign in\n', code: 0 })) });
  let done = await job.promise;
  assert.equal(done.ok, true);
  assert.deepEqual(calls.map((c) => c.args.join(' ')), ['login', 'login status']);
  assert.ok(calls.every((c) => c.home === agent.home), '그 계정의 폴더로 실행한다');
  assert.deepEqual(urls, ['https://auth.example/x']);
  // 실패: status가 로그인 안 됨
  job = login.login({ shell: process.platform === 'win32' ? 'powershell.exe' : '/bin/sh', agent: { ...agent, command: 'node' }, spawn: fakeSpawn((args) => (args[1] === 'status' ? { out: 'Not logged in\n', code: 1 } : { out: 'error: denied\n', code: 1 })) });
  done = await job.promise;
  assert.equal(done.ok, false);
  assert.match(done.detail, /denied/);
  // Claude: status는 JSON으로 읽는다
  const st = await login.status({ shell: process.platform === 'win32' ? 'powershell.exe' : '/bin/sh', agent: { ...agent, command: 'node', history: 'claude' }, spawn: fakeSpawn(() => ({ out: '{"loggedIn":true,"email":"a@b.c"}', code: 0 })) });
  assert.deepEqual(st, { loggedIn: true, label: 'a@b.c' });
  // 추가 계정이 아니면 하지 않는다
  done = await login.login({ shell: 'x', agent: { ...agent, home: '' } }).promise;
  assert.equal(done.ok, false);
  console.log('ACCOUNT LOGIN TEST OK');
}
