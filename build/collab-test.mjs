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
const { createCollab, verdictOf, rankOf, isBriefName } = require('../src/collab.js');

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

function setup({ modes = {}, answers = [], cwd = os.tmpdir(), probe = null, auto = false } = {}) {
  const config = {
    agents: [
      { id: 'claude', name: 'Claude', command: 'claude', history: 'claude' },
      { id: 'codex', name: 'Codex', command: 'codex', history: 'codex' },
    ],
    panes: [
      { id: 'A', agentId: 'claude', cwd, view: 'chat', mode: modes.A ?? '', conversationId: 'conv-a' },
      { id: 'B', agentId: 'codex', cwd, view: 'chat', mode: modes.B ?? 'workspace-write', conversationId: 'conv-b' },
    ],
  };
  const events = [];
  const sent = []; // 드라이버에 넘어간 메시지
  const asked = [];
  const interrupted = [];
  let collab;
  let opened = 0;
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
    autoAllow: () => auto,
    askUser: async (paneId, toolName, input) => {
      asked.push({ paneId, input });
      return answers.length ? answers.shift() : true;
    },
    interrupt: (paneId) => interrupted.push(paneId),
    isChatPane: (pane) => pane.view === 'chat',
    hasChat: () => true,
    // 새 칸: 검토 버튼이 여는 칸(R1, R2, …). 권한(mode)도 기록한다.
    openPane: (agentId, dir, mode, options = {}) => {
      if (!config.agents.some((a) => a.id === agentId)) return null;
      opened += 1;
      const id = `R${opened}`;
      config.panes.push({ id, agentId, cwd: dir, view: 'chat', mode: mode ?? '', topModel: Boolean(options.topModel), conversationId: null });
      return id;
    },
    probeUsage: probe,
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
  // 드라이버가 낸 한도 사용률(그 칸의 에이전트 것으로 기록된다)
  const usage = (paneId, percent) => dispatcher.onEvent(paneId, { type: 'usage', usage: { limits: [{ label: '5시간', usedPercent: percent, resetsAt: 0 }] } });
  const last = (paneId) => events.filter((e) => e.type === 'collab' && e.paneId === paneId).at(-1).task;
  return { config, events, sent, asked, interrupted, dispatcher, collab, user, answer, tool, cards, resultDir, usage, last };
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

// 5-1) 새 칸에 맡기면 그 에이전트의 가장 넓은 권한과 가장 높은 모델로 열고, 요청한 칸보다 넓으면 경고를 붙여 묻는다.
{
  const t = setup({ modes: { A: '', B: 'read-only' } });
  t.user('A', 'x');
  await t.tool('A', 'send_task', { target: 'B', instruction: 'a', where: 'new' });
  const made = t.config.panes.find((pane) => pane.id === 'R1');
  assert.deepEqual([made.agentId, made.mode, made.topModel], ['codex', 'danger-full-access', true], '대상 칸의 권한이 아니라 가장 넓은 권한으로 연다');
  assert.ok(t.asked[0].input['주의'], '요청한 칸보다 넓으므로 경고가 붙는다');
  assert.equal(t.sent[t.sent.length - 1].paneId, 'R1', '작업은 새 칸으로 간다');

  const wide = setup({ modes: { A: 'auto', B: 'read-only' } });
  wide.user('A', 'x');
  await wide.tool('A', 'send_task', { target: 'B', instruction: 'a', where: 'new' });
  assert.equal(wide.asked[0].input['주의'], undefined, '요청한 칸도 그만큼 넓으면 경고는 없다');
}

// 5-2) '항상 허용'을 켜 두면 권한이 더 넓은 칸으로 넘겨도 묻지 않는다. 횟수 제한은 그대로다.
{
  const t = setup({ modes: { A: 'plan', B: 'danger-full-access' }, auto: true });
  t.user('A', 'x');
  const r = await t.tool('A', 'send_task', { target: 'B', instruction: 'a' });
  assert.equal(r.task, '#1');
  assert.equal(t.asked.length, 0, '묻지 않는다');
  assert.equal(t.sent.at(-1).paneId, 'B');
  let last = r;
  for (let i = 0; i < 12 && !last.error; i += 1) {
    t.answer('A', '넘겼습니다'); // A의 턴이 끝나고, 결과가 오면 그 결과로 다음 턴이 시작된다
    t.answer('B', '판정: 실패');
    await tick();
    last = await t.tool('A', 'send_task', { target: 'B', instruction: 'again' });
  }
  assert.match(String(last.error), /횟수/, '자동으로 넘길 수 있는 횟수는 여전히 제한된다');
  assert.equal(t.asked.length, 0);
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

// 8-1) 칸에서 멈춘 작업: 사용자가 그 칸에서 대화를 이어 가면 다시 살아나, 그 답이 요청한 쪽으로 돌아간다.
{
  const t = setup();
  t.user('A', 'x');
  await t.tool('A', 'send_task', { target: 'B', instruction: 'a' });
  t.answer('A', 'ok');
  t.answer('B', '', '중단했습니다.');
  await tick();
  assert.equal(t.last('A').status, 'cancelled');
  const before = t.sent.length;
  t.user('B', '모델을 바꿨어. 계속해');
  await tick();
  assert.equal(t.last('A').status, 'running', '요청한 칸의 카드도 다시 작업 중이 된다');
  assert.equal(t.sent.at(-1).paneId, 'B');
  t.answer('B', '판정: 통과\n이어서 끝냄');
  await tick();
  const back = t.sent.at(-1);
  assert.equal(back.paneId, 'A', '이어 간 턴의 답이 요청한 쪽으로 간다');
  assert.match(back.text, /작업 결과 #1 .*판정: 통과/);
  assert.ok(back.text.includes('이어서 끝냄'));
  assert.equal(t.sent.length, before + 2);
  // 한 번 돌려보낸 뒤의 대화는 더 보내지 않는다
  t.answer('A', '받음');
  t.user('B', '고마워');
  t.answer('B', '네');
  await tick();
  assert.equal(t.sent.filter((m) => m.paneId === 'A' && m.text.includes('작업 결과')).length, 1);

  // 이어 가다 또 멈추면 다시 기다린다
  const again = setup();
  again.user('A', 'x');
  await again.tool('A', 'send_task', { target: 'B', instruction: 'a' });
  again.answer('A', 'ok');
  again.answer('B', '', '중단했습니다.');
  again.user('B', '계속');
  again.answer('B', '', '중단했습니다.');
  await tick();
  assert.equal(again.last('A').status, 'cancelled');
  again.user('B', '진짜 계속');
  again.answer('B', '판정: 실패\n문제 있음');
  await tick();
  assert.match(again.sent.at(-1).text, /작업 결과 #1 .*판정: 실패/);

  // 카드의 중단으로 끝낸 작업은 다시 살리지 않는다
  const final = setup();
  final.user('A', 'x');
  await final.tool('A', 'send_task', { target: 'B', instruction: 'a' });
  final.answer('A', 'ok');
  final.collab.cancel('');
  final.answer('B', '', '중단했습니다.');
  final.user('B', '다른 질문');
  final.answer('B', '답');
  await tick();
  assert.equal(final.last('A').status, 'cancelled');
  assert.ok(!final.sent.some((m) => m.paneId === 'A' && m.text.includes('작업 결과')));

  // 그 칸이 다른 대화로 바뀌었으면 살리지 않는다
  const moved = setup();
  moved.user('A', 'x');
  await moved.tool('A', 'send_task', { target: 'B', instruction: 'a' });
  moved.answer('A', 'ok');
  moved.answer('B', '', '중단했습니다.');
  moved.config.panes.find((pane) => pane.id === 'B').conversationId = 'conv-other';
  moved.user('B', '새 대화');
  moved.answer('B', '답');
  await tick();
  assert.ok(!moved.sent.some((m) => m.paneId === 'A' && m.text.includes('작업 결과')));
}

// 8-1b) 중단 단추 없이, 작업 중인 칸에 사용자가 메시지로 끼어든 경우에도 그 턴의 답이 요청한 쪽으로 돌아간다.
{
  const t = setup();
  t.user('A', 'x');
  await t.tool('A', 'send_task', { target: 'B', instruction: 'a' });
  t.answer('A', 'ok');
  const mine = t.user('B', '어떤 모델로 작업 중이야?'); // B는 작업 중이라 대기열에 들어간다
  assert.equal(mine.queued, true);
  assert.equal(t.dispatcher.intercept('B', mine.id), true);
  t.answer('B', '', '중단했습니다.'); // 끼어들기가 작업 턴을 멈춘다
  await tick();
  assert.equal(t.last('A').status, 'running', '끼어든 메시지가 작업을 이어 간다');
  t.answer('B', '판정: 통과\n모델은 X이고 평가를 마쳤습니다');
  await tick();
  assert.equal(t.sent.at(-1).paneId, 'A');
  assert.match(t.sent.at(-1).text, /작업 결과 #1 .*판정: 통과/);
}

// 8-2) 새 칸에 다시 맡기면 전에 연 칸의 대화를 이어 쓴다. 그 칸이 바쁘거나 닫혔으면 새로 연다.
{
  const t = setup({ modes: { A: 'auto' } });
  t.user('A', 'x');
  await t.tool('A', 'send_task', { target: 'B', instruction: '1차', where: 'new' });
  t.answer('A', 'ok');
  t.answer('R1', '판정: 실패\n고칠 것');
  await tick();
  assert.ok(t.sent.at(-1).text.includes('send_task(target="R1", where="current")'), '결과에 같은 대화로 이어 맡기는 방법을 적는다');
  await t.tool('A', 'send_task', { target: 'B', instruction: '2차', where: 'new' });
  assert.equal(t.config.panes.filter((pane) => pane.id.startsWith('R')).length, 1, '칸을 또 열지 않는다');
  assert.ok(t.sent.at(-1).paneId === 'R1' && t.sent.at(-1).text.includes('2차'));
  assert.ok(t.asked.at(-1).input.to.includes('전에 연 칸'));
  // 그 칸이 아직 일하는 중이면 새 칸
  t.answer('A', 'ok');
  await t.tool('A', 'send_task', { target: 'B', instruction: '3차', where: 'new' });
  assert.equal(t.config.panes.filter((pane) => pane.id.startsWith('R')).length, 2, '바쁘면 새로 연다');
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

// ---- 에이전틱 검토(버튼으로 시작하는 검증 반복) ----
{
  const briefDir = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-test-'));
    fs.writeFileSync(path.join(dir, 'B7-평가지시서.md'), '# 지시서\n');
    return dir;
  };
  const brief = (dir) => path.join(dir, 'B7-평가지시서.md');
  const start = (t, options = {}) => t.collab.startReview('A', { file: 'B7-평가지시서.md', ...options });

  // R1) 버튼 → 반대 에이전트의 새 칸, 묻지 않음. 실패 → 규칙이 붙어 돌아옴 → 같은 칸에서 재검증 → 통과.
  {
    const dir = briefDir();
    const t = setup({ cwd: dir });
    const started = await start(t);
    assert.equal(started.ok, true);
    assert.equal(t.asked.length, 0, '버튼을 누른 것이 허용이다');
    const opened = t.config.panes.find((pane) => pane.id === started.paneId);
    assert.deepEqual([opened.agentId, opened.mode, opened.cwd], ['codex', 'workspace-write', dir], 'Claude가 만든 문서는 Codex의 새 칸이, 폴더 안 수정 권한으로');
    assert.ok(t.sent.at(-1).paneId === opened.id && t.sent.at(-1).text.includes(brief(dir)) && t.sent.at(-1).text.includes('검증만'));
    assert.ok(!t.sent.at(-1).text.includes('# 지시서'), '지시서 내용은 붙여 넣지 않는다');
    assert.deepEqual([t.last('A').round, t.last('A').max], [1, 3]);
    assert.match((await start(t)).error, /이미 검토/, '진행 중인 문서는 다시 시작하지 않는다');

    t.answer(opened.id, '판정: 실패\n합계가 다릅니다');
    await tick();
    const first = path.join(dir, 'B7-평가지시서.결과-1.md');
    assert.match(fs.readFileSync(first, 'utf8'), /판정: 실패[\s\S]*합계가 다릅니다/);
    assert.equal(fs.readdirSync(t.resultDir).length, 0, '설정 폴더에 사본을 남기지 않는다');
    const back = t.sent.at(-1);
    assert.equal(back.paneId, 'A');
    assert.ok(back.text.includes(`send_task(target="${opened.id}"`) && back.text.includes('지시가 아닙니다') && back.text.includes(first));

    const again = await t.tool('A', 'send_task', { target: opened.id, instruction: '합계를 고쳤음' });
    assert.ok(!again.error, again.error);
    assert.equal(t.asked.length, 0, '같은 묶음의 재검증은 묻지 않는다');
    assert.equal(t.config.panes.length, 3, '칸이 늘어나지 않는다');
    const second = t.sent.at(-1);
    assert.ok(second.paneId === opened.id && second.text.includes('2번째 검증') && second.text.includes(first) && second.text.includes('합계를 고쳤음'));
    assert.equal(t.last('A').round, 2);
    assert.match((await t.tool('A', 'send_task', { target: opened.id, instruction: 'x' })).error, /아직 진행 중/);
    t.answer('A', '넘겼습니다');
    t.answer(opened.id, '판정: 통과\n확인했습니다');
    await tick();
    assert.ok(fs.existsSync(path.join(dir, 'B7-평가지시서.결과-2.md')));
    assert.match(t.sent.at(-1).text, /더 넘기지 마세요/);
    assert.match((await t.tool('A', 'send_task', { target: opened.id, instruction: 'x' })).error, /이미 통과/);
    // 검토 묶음의 허용은 그 검증 칸까지다. 다른 칸으로 넘기면 평소처럼 묻는다.
    await t.tool('A', 'send_task', { target: 'B', instruction: '다른 일' });
    assert.equal(t.asked.length, 1);
  }

  // R2) 정한 횟수를 다 쓰면 더 넘기지 못한다. '한 번만'은 한 번에서 끝난다.
  {
    const dir = briefDir();
    const t = setup({ cwd: dir });
    const { paneId } = await start(t);
    for (let round = 1; round <= 3; round += 1) {
      t.answer(paneId, `판정: 실패\n${round}`);
      await tick();
      const text = t.sent.at(-1).text;
      if (round < 3) {
        assert.match(text, /재검증을 맡기세요/);
        assert.ok(!(await t.tool('A', 'send_task', { target: paneId, instruction: '고침' })).error);
        t.answer('A', 'ok');
      } else {
        assert.match(text, /더 넘길 수 없습니다/);
        assert.equal(t.last('A').reason, '횟수 소진');
        assert.match((await t.tool('A', 'send_task', { target: paneId, instruction: '고침' })).error, /횟수\(3번\)/);
      }
    }
    assert.deepEqual(fs.readdirSync(dir).filter((name) => name.includes('결과')).sort(), [1, 2, 3].map((n) => `B7-평가지시서.결과-${n}.md`));

    const once = setup({ cwd: briefDir() });
    const one = await start(once, { loop: false, permission: 'read' });
    assert.equal(once.config.panes.find((pane) => pane.id === one.paneId).mode, 'read-only');
    once.answer(one.paneId, '판정: 실패');
    await tick();
    assert.match((await once.tool('A', 'send_task', { target: one.paneId, instruction: '고침' })).error, /한 번만/);
  }

  // R3) 확인 불가면 자동으로 이어 가지 않는다.
  {
    const t = setup({ cwd: briefDir() });
    const { paneId } = await start(t);
    t.answer(paneId, '서버에 접속하지 못했습니다');
    await tick();
    assert.match(t.sent.at(-1).text, /판정: 확인 불가[\s\S]*자동으로 이어 가지 말고/);
    assert.match((await t.tool('A', 'send_task', { target: paneId, instruction: '다시' })).error, /확인 불가/);
  }

  // R4) 결과서는 덮어쓰지 않는다. 지시서 폴더에 쓸 수 없으면 설정 폴더에 둔다. 검증 칸이 닫혔으면 새 칸을 연다.
  {
    const dir = briefDir();
    fs.writeFileSync(path.join(dir, 'B7-평가지시서.결과-1.md'), '사용자의 파일');
    const t = setup({ cwd: dir });
    const { paneId } = await start(t);
    t.answer(paneId, '판정: 실패');
    await tick();
    assert.equal(fs.readFileSync(path.join(dir, 'B7-평가지시서.결과-1.md'), 'utf8'), '사용자의 파일');
    assert.ok(fs.existsSync(path.join(dir, 'B7-평가지시서.결과-2.md')));
    t.config.panes = t.config.panes.filter((pane) => pane.id !== paneId); // 사용자가 검증 칸을 닫았다
    const again = await t.tool('A', 'send_task', { target: paneId, instruction: '고침' });
    assert.ok(!again.error, again.error);
    const reopened = t.sent.at(-1);
    assert.ok(reopened.paneId !== paneId && reopened.text.includes('결과-2.md'), '새 칸에 이전 결과서 경로를 넘긴다');

    const sub = fs.mkdtempSync(path.join(os.tmpdir(), 'review-gone-'));
    fs.writeFileSync(path.join(sub, 'x.md'), 'x');
    const g = setup({ cwd: sub });
    const gone = await g.collab.startReview('A', { file: 'x.md' });
    fs.rmSync(sub, { recursive: true, force: true });
    g.answer(gone.paneId, '판정: 통과');
    await tick();
    assert.equal(fs.readdirSync(g.resultDir).length, 1);
    assert.ok(g.last('A').file.startsWith(g.resultDir));
  }

  // R5) 사용량 70%: 넘으면 그 단계를 보류하고, 이어서 진행은 한 단계만. 알 수 없으면 진행한다.
  {
    const t = setup({ cwd: briefDir() });
    t.usage('B', 80); // Codex 계정
    const asked = await start(t);
    assert.deepEqual([asked.overLimit, t.config.panes.length], [80, 2], '시작하기 전에 먼저 묻고, 아무것도 열지 않는다');
    const { paneId } = await start(t, { force: true });
    t.usage('A', 75); // Claude 계정
    const before = t.sent.length;
    t.answer(paneId, '판정: 실패');
    await tick();
    assert.equal(t.sent.length, before, '원래 에이전트를 깨우지 않는다');
    assert.deepEqual([t.last('A').status, t.last('A').reason], ['held', '사용량 75%']);
    assert.ok(t.last('A').file, '결과서는 이미 저장돼 있다');
    assert.equal(t.collab.continueReview(t.last('A').id).ok, true);
    assert.equal(t.sent.at(-1).paneId, 'A');
    const held = await t.tool('A', 'send_task', { target: paneId, instruction: '고침' });
    assert.equal(held.status, 'held');
    assert.equal(t.sent.at(-1).paneId, 'A', '재검증도 보류된다');
    assert.equal(t.collab.continueReview(t.last('A').id).ok, true);
    assert.ok(t.sent.at(-1).paneId === paneId && t.sent.at(-1).text.includes('2번째 검증'));
    assert.ok(t.collab.continueReview(t.last('A').id).error, '보류한 단계가 없으면 아무것도 하지 않는다');
    // 보류 중에 중단하면 취소된다
    t.answer('A', 'ok');
    t.answer(paneId, '판정: 실패');
    await tick();
    const stuck = t.last('A');
    assert.equal(stuck.status, 'held');
    t.collab.cancel(stuck.id);
    assert.equal(t.last('A').status, 'cancelled');
    assert.ok(t.collab.continueReview(stuck.id).error);

    // 초기화 시각이 지난 한도는 세지 않는다
    const old = setup({ cwd: briefDir() });
    old.dispatcher.onEvent('B', { type: 'usage', usage: { limits: [{ usedPercent: 99, resetsAt: Date.now() - 1000 }] } });
    assert.equal((await start(old)).ok, true);
    // Codex는 단계 직전에 계정에 물어 최신 값을 쓴다
    const probed = setup({ cwd: briefDir(), probe: async () => ({ limits: [{ usedPercent: 91, resetsAt: 0 }] }) });
    assert.equal((await start(probed)).overLimit, 91);
  }

  // R6) offer_review는 버튼만 띄운다.
  {
    const dir = briefDir();
    const t = setup({ cwd: dir });
    for (const file of ['없는파일.md', '\\\\server\\share\\a.md', 'https://example.com/a.md', '', '.']) {
      assert.ok((await t.tool('A', 'offer_review', { file })).error, file);
    }
    const shown = await t.tool('A', 'offer_review', { file: 'B7-평가지시서.md', title: '검증 요청' });
    assert.equal(shown.shown, true);
    assert.deepEqual(t.events.filter((e) => e.type === 'review_offer').map((e) => [e.paneId, e.file, e.title]), [['A', brief(dir), '검증 요청']]);
    assert.deepEqual([t.sent.length, t.events.filter((e) => e.type === 'collab').length, t.config.panes.length], [0, 0, 2], '아무것도 보내지 않는다');
  }

  // R7) 중단하면 검증을 멈추고 원래 에이전트를 깨우지 않는다.
  {
    const t = setup({ cwd: briefDir() });
    const { paneId, task } = await start(t);
    const before = t.sent.length;
    t.collab.cancel(task);
    assert.deepEqual(t.interrupted, [paneId]);
    t.answer(paneId, '', '중단했습니다.');
    await tick();
    assert.equal(t.sent.length, before);
    assert.equal(t.last('A').status, 'cancelled');
    assert.equal((await start(t)).ok, true, '끝난 뒤에는 다시 시작할 수 있다');
  }

  // R8) 반대쪽 에이전트가 없으면 고를 목록을 돌려준다. 받을 수 없는 파일과 칸은 거부한다.
  {
    const t = setup({ cwd: briefDir() });
    t.config.agents = t.config.agents.filter((agent) => agent.id !== 'codex');
    t.config.panes = t.config.panes.filter((pane) => pane.id !== 'B');
    assert.deepEqual((await start(t)).choose, [{ id: 'claude', name: 'Claude' }]);
    assert.equal((await start(t, { reviewerAgentId: 'claude' })).ok, true);
    assert.ok((await start(t, { file: '없음.md' })).error);
    assert.ok((await t.collab.startReview('nope', { file: 'B7-평가지시서.md' })).error);
    // Codex가 만든 문서는 Claude가 검증한다
    const c = setup({ cwd: briefDir() });
    const reverse = await c.collab.startReview('B', { file: 'B7-평가지시서.md' });
    assert.deepEqual([c.config.panes.find((pane) => pane.id === reverse.paneId).agentId, c.config.panes.find((pane) => pane.id === reverse.paneId).mode], ['claude', 'acceptEdits']);
  }

  assert.deepEqual(
    ['B7-평가지시서.md', 'docs/검증-요청.md', 'INSTRUCTIONS.md', 'eval-plan.MD', 'README.md', '지시서.txt', '검증.js'].map(isBriefName),
    [true, true, true, true, false, false, false],
  );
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
  // 로그인 명령이 없는 CLI는 하지 않는다
  done = await login.login({ shell: 'x', agent: { ...agent, history: '' } }).promise;
  assert.equal(done.ok, false);
  console.log('ACCOUNT LOGIN TEST OK');
}

// ---- 계정 전환(가짜 로그인 파일로. 실제 로그인 파일은 건드리지 않는다) ----
{
  const { createAccountSwitch } = require('../src/account-switch.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acct-switch-'));
  const jwt = (email) => `x.${Buffer.from(JSON.stringify({ email })).toString('base64url')}.y`;
  const codexCred = (email, refresh) => JSON.stringify({ tokens: { id_token: jwt(email), account_id: `acc-${email}`, refresh_token: refresh } });
  const paths = {
    codex: { cred: path.join(dir, 'codex', 'auth.json') },
    claude: { cred: path.join(dir, 'claude', '.credentials.json'), state: path.join(dir, 'claude.json') },
  };
  fs.mkdirSync(path.dirname(paths.codex.cred), { recursive: true });
  fs.mkdirSync(path.dirname(paths.claude.cred), { recursive: true });
  let busy = false;
  const sw = createAccountSwitch({ storeDir: path.join(dir, 'store'), paths, isBusy: () => busy });
  const readCred = () => JSON.parse(fs.readFileSync(paths.codex.cred, 'utf8'));

  // 로그인 전: 목록이 비어 있다
  assert.deepEqual(sw.list('codex').accounts, []);
  // A로 로그인된 상태: 보관하지 않아도 지금 계정이 보인다
  fs.writeFileSync(paths.codex.cred, codexCred('a@x.com', 'ra1'));
  assert.deepEqual(sw.list('codex').accounts.map((a) => [a.label, a.active, a.saved]), [['a@x.com', true, false]]);
  // B 추가: A를 보관하고 치운 뒤 로그인, 성공하면 B가 활성
  let added = await sw.add('codex', { limits: [{ label: '주간', usedPercent: 89 }], at: 111 }, async () => {
    assert.equal(fs.existsSync(paths.codex.cred), false, '로그인하는 동안 이전 로그인은 치워져 있다');
    fs.writeFileSync(paths.codex.cred, codexCred('b@x.com', 'rb1'));
    return { ok: true };
  });
  assert.equal(added.ok, true);
  assert.deepEqual(added.accounts.map((a) => [a.label, a.active]), [['b@x.com', true], ['a@x.com', false]]);
  assert.equal(added.accounts[1].limits[0].usedPercent, 89, '떠난 계정의 사용량이 남는다');
  const idA = added.accounts[1].id;
  const idB = added.accounts[0].id;
  // CLI가 B의 토큰을 갱신했다고 치고 A로 전환: 갱신된 B가 보관되고 A가 끼워진다
  fs.writeFileSync(paths.codex.cred, codexCred('b@x.com', 'rb2'));
  let after = sw.switchTo('codex', idA, { limits: [{ label: '주간', usedPercent: 5 }], at: 222 });
  assert.equal(readCred().tokens.refresh_token, 'ra1');
  assert.deepEqual(after.accounts.map((a) => [a.label, a.active]), [['a@x.com', true], ['b@x.com', false]]);
  // 다시 B로: 갱신됐던 토큰(rb2)이 돌아온다
  sw.switchTo('codex', idB, null);
  assert.equal(readCred().tokens.refresh_token, 'rb2', '전환 직전에 다시 보관한 최신 로그인이 돌아온다');
  // 응답 중이면 전환하지 않는다
  busy = true;
  assert.throws(() => sw.switchTo('codex', idA, null), /응답 중/);
  await assert.rejects(() => sw.add('codex', null, async () => ({ ok: true })), /응답 중/);
  busy = false;
  // 추가를 취소하면 원래 로그인으로 돌아온다
  added = await sw.add('codex', null, async () => ({ ok: false, cancelled: true }));
  assert.equal(added.ok, false);
  assert.equal(readCred().tokens.refresh_token, 'rb2');
  assert.equal(fs.existsSync(`${paths.codex.cred}.agentdeck-backup`), false);
  // 로그인 도중 오류가 나도 돌아온다
  await assert.rejects(() => sw.add('codex', null, async () => { throw new Error('boom'); }), /boom/);
  assert.equal(readCred().tokens.refresh_token, 'rb2');
  // 같은 계정으로 다시 로그인하면 새 계정이 늘지 않는다
  added = await sw.add('codex', null, async () => { fs.writeFileSync(paths.codex.cred, codexCred('b@x.com', 'rb3')); return { ok: true }; });
  assert.equal(added.same, true);
  assert.equal(added.accounts.length, 2);
  // 보관 사본 지우기, 잘못된 id
  assert.equal(sw.remove('codex', idA).accounts.length, 1);
  assert.throws(() => sw.remove('codex', '../../x'), /찾을 수 없습니다/);
  assert.throws(() => sw.switchTo('codex', idA, null), /찾을 수 없습니다/);

  // Claude: 로그인 파일과 함께 계정 표시 정보(oauthAccount)만 바뀌고 나머지 설정은 그대로다
  const state = (uuid, email) => JSON.stringify({ theme: 'dark', oauthAccount: { accountUuid: uuid, emailAddress: email }, projects: { x: 1 } });
  fs.writeFileSync(paths.claude.cred, JSON.stringify({ claudeAiOauth: { refreshToken: 'c1' } }));
  fs.writeFileSync(paths.claude.state, state('u1', 'one@x.com'));
  const c = await sw.add('claude', null, async () => {
    fs.writeFileSync(paths.claude.cred, JSON.stringify({ claudeAiOauth: { refreshToken: 'c2' } }));
    fs.writeFileSync(paths.claude.state, state('u2', 'two@x.com'));
    return { ok: true };
  });
  assert.deepEqual(c.accounts.map((a) => [a.label, a.active]), [['two@x.com', true], ['one@x.com', false]]);
  sw.switchTo('claude', c.accounts[1].id, null);
  assert.equal(JSON.parse(fs.readFileSync(paths.claude.cred, 'utf8')).claudeAiOauth.refreshToken, 'c1');
  const st = JSON.parse(fs.readFileSync(paths.claude.state, 'utf8'));
  assert.equal(st.oauthAccount.emailAddress, 'one@x.com');
  assert.deepEqual([st.theme, st.projects.x], ['dark', 1], '다른 설정은 그대로다');
  // 지원하지 않는 곳
  const none = createAccountSwitch({ storeDir: path.join(dir, 's2'), paths: { codex: paths.codex, claude: null } });
  assert.equal(none.list('claude').supported, false);
  assert.throws(() => none.switchTo('claude', idA, null), /지원하지 않습니다/);
  // 화면에 보내는 목록에 로그인 내용이 섞이지 않는다
  assert.ok(!JSON.stringify(sw.list('codex')).includes('rb3') && !JSON.stringify(sw.list('claude')).includes('c1'));
  fs.rmSync(dir, { recursive: true, force: true });
  console.log('ACCOUNT SWITCH TEST OK');
}
