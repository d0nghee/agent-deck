// 되돌리기 지점의 규칙 시험.  node build/checkpoint-test.mjs
// 임시 폴더에 작은 저장소를 만들고, 답변 전후를 찍어 변경 목록·되돌리기·사용자 저장소 무변경을 확인한다.
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { createCheckpoints } = require('../src/checkpoints.js');
const { createDispatcher } = require('../src/chat/dispatch.js');

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'deck-cp-'));
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
const write = (root, file, text) => {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), text);
};
const read = (root, file) => fs.readFileSync(path.join(root, file), 'utf8');
const has = (root, file) => fs.existsSync(path.join(root, file));
let step = 0;
const ok = (name) => console.log(`  ok ${(step += 1)} ${name}`);

function makeRepo(name) {
  const root = path.join(base, name);
  fs.mkdirSync(root, { recursive: true });
  git(root, 'init', '-q');
  git(root, 'config', 'user.email', 't@example.invalid');
  git(root, 'config', 'user.name', 't');
  git(root, 'config', 'core.autocrlf', 'false');
  write(root, '.gitignore', 'ignored/\n*.log\n');
  write(root, 'a.txt', 'one\ntwo\n');
  write(root, 'crlf.txt', 'x\r\ny\r\n');
  write(root, '한글 폴더/메모 파일.md', '처음\n');
  write(root, 'gone.txt', 'bye\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'init');
  return root;
}

// 사용자 저장소의 상태(HEAD, 인덱스, ref, stash)를 한 줄로 요약한다.
const repoState = (root) =>
  [
    git(root, 'rev-parse', 'HEAD'),
    git(root, 'for-each-ref'),
    git(root, 'stash', 'list'),
    git(root, 'ls-files', '--stage'),
    fs.readdirSync(path.join(root, '.git')).filter((name) => !/^(index|ORIG_HEAD|FETCH_HEAD)$/.test(name)).sort().join(','),
  ].join('|');

try {
  const store = path.join(base, 'store');
  let cp = createCheckpoints({ dir: store });
  const root = makeRepo('repo');

  // 턴 전에 사용자가 직접 한 변경과 무시되는 파일
  write(root, 'a.txt', 'one\ntwo\nuser edit\n');
  write(root, 'ignored/keep.bin', 'secret');
  write(root, 'run.log', 'log');
  const state0 = repoState(root);

  // E1: 답변이 수정·추가·삭제
  const id1 = await cp.begin(root, { paneId: 'p1', agentId: 'claude', title: '첫 요청\n둘째 줄' });
  assert.ok(id1, 'begin이 id를 준다');
  write(root, 'a.txt', 'one\nTWO\nuser edit\nagent\n');
  write(root, 'crlf.txt', 'x\r\ny\r\nz\r\n');
  write(root, 'new/added file.txt', 'fresh\n');
  write(root, '한글 폴더/메모 파일.md', '처음\n고침\n');
  fs.rmSync(path.join(root, 'gone.txt'));
  write(root, 'ignored/keep.bin', 'changed secret');
  const e1 = await cp.end(id1);
  assert.ok(e1, '변경이 있으면 항목이 생긴다');
  const byPath = Object.fromEntries(e1.files.map((f) => [f.path, f]));
  assert.deepEqual(Object.keys(byPath).sort(), ['a.txt', 'crlf.txt', 'gone.txt', 'new/added file.txt', '한글 폴더/메모 파일.md'].sort());
  assert.equal(byPath['gone.txt'].status, 'D');
  assert.equal(byPath['new/added file.txt'].status, 'A');
  assert.equal(byPath['a.txt'].status, 'M');
  assert.deepEqual([byPath['a.txt'].add, byPath['a.txt'].del], [2, 1]);
  assert.equal(e1.title, '첫 요청 둘째 줄');
  assert.equal(e1.before, undefined, '내부 커밋 값은 내보내지 않는다');
  ok('E1 답변의 변경 목록과 줄 수');

  const idNone = await cp.begin(root, { paneId: 'p1' });
  assert.equal(await cp.end(idNone), null);
  assert.equal((await cp.list(root)).length, 1);
  ok('E1 바뀐 게 없으면 항목이 없다');

  const d = await cp.diff(root, e1.id, 'a.txt');
  assert.match(d, /^-two$/m);
  assert.match(d, /^\+TWO$/m);
  assert.equal(await cp.diff(root, e1.id, '../outside.txt'), '');
  assert.equal(await cp.diff(root, e1.id, 'run.log'), '');
  assert.equal(await cp.diff(root, 'nope', 'a.txt'), '');
  ok('E1/E8 diff는 목록에 있는 파일만');

  assert.equal(repoState(root), state0);
  ok('E4 사용자 저장소(HEAD·인덱스·ref·stash)는 그대로');

  // E2/E3: 되돌리기
  const pre = await cp.preview(root, e1.id);
  assert.equal(pre.files.length, 5);
  const r1 = await cp.restore(root, e1.id);
  assert.equal(r1.files.length, 5);
  assert.equal(read(root, 'a.txt'), 'one\ntwo\nuser edit\n', '턴 이전의 사용자 변경은 남는다');
  assert.equal(read(root, 'crlf.txt'), 'x\r\ny\r\n', '줄바꿈이 그대로다');
  assert.equal(read(root, '한글 폴더/메모 파일.md'), '처음\n');
  assert.equal(read(root, 'gone.txt'), 'bye\n', '지운 파일이 돌아온다');
  assert.equal(has(root, 'new/added file.txt'), false, '추가한 파일은 지워진다');
  assert.equal(has(root, 'new'), false, '비게 된 폴더도 지워진다');
  assert.equal(read(root, 'ignored/keep.bin'), 'changed secret', '무시된 파일은 건드리지 않는다');
  assert.equal(read(root, 'run.log'), 'log');
  assert.equal(repoState(root), state0);
  ok('E2/E3/E4 되돌리기: 수정·추가·삭제, CRLF, 한글·공백 경로, 무시된 파일');

  // E5: 되돌리기를 되돌린다
  const entries = await cp.list(root);
  assert.equal(entries[0].kind, 'restore');
  assert.equal(entries[0].id, r1.entry.id);
  const r2 = await cp.restore(root, r1.entry.id);
  assert.equal(r2.files.length, 5);
  assert.equal(read(root, 'a.txt'), 'one\nTWO\nuser edit\nagent\n');
  assert.equal(read(root, 'new/added file.txt'), 'fresh\n');
  assert.equal(has(root, 'gone.txt'), false);
  assert.equal(read(root, 'crlf.txt'), 'x\r\ny\r\nz\r\n');
  ok('E5 되돌리기도 항목으로 남고 다시 되돌릴 수 있다');

  const same = await cp.restore(root, r1.entry.id);
  assert.deepEqual(same.files, [], '이미 그 상태면 아무것도 하지 않는다');
  ok('E5 같은 되돌리기를 다시 눌러도 변화 없음');

  // E6: 겹친 호출
  const [ia, ib] = await Promise.all([cp.begin(root, { paneId: 'pa', title: 'A' }), cp.begin(root, { paneId: 'pb', title: 'B' })]);
  assert.ok(ia && ib && ia !== ib);
  const busy = await cp.restore(root, e1.id);
  assert.equal(busy.error, '응답이 진행 중입니다.', '턴 진행 중에는 되돌리기를 거절한다');
  assert.equal((await cp.preview(root, e1.id)).error, '응답이 진행 중입니다.');
  write(root, 'a.txt', 'A wrote\n');
  write(root, 'b.txt', 'B wrote\n');
  const [ea, eb] = await Promise.all([cp.end(ia), cp.end(ib)]);
  assert.ok(ea && eb);
  const log = JSON.parse(fs.readFileSync(path.join(store, fs.readdirSync(store)[0], 'deck-log.json'), 'utf8'));
  assert.equal(new Set(log.entries.map((e) => e.id)).size, log.entries.length);
  assert.ok(log.entries.some((e) => e.id === ia) && log.entries.some((e) => e.id === ib));
  ok('E6 겹친 begin/end가 둘 다 기록되고, 진행 중 되돌리기는 거절');

  const starting = cp.begin(root, { paneId: 'pc' }); // 아직 기다리는 중에 되돌리기를 누른 경우
  assert.equal((await cp.restore(root, e1.id)).error, '응답이 진행 중입니다.');
  await cp.discard(await starting);
  const afterDiscard = await cp.restore(root, ea.id);
  assert.ok(!afterDiscard.error, 'discard 뒤에는 되돌릴 수 있다');
  ok('E6 시작 중인 턴이 있어도 거절, 접은 뒤에는 허용');

  // E8: 다시 열기, 손상된 기록
  cp = createCheckpoints({ dir: store });
  const reopened = await cp.list(root);
  assert.ok(reopened.length >= 4);
  assert.ok(!(await cp.restore(root, e1.id)).error, '새 인스턴스에서도 되돌린다');
  assert.equal(read(root, 'gone.txt'), 'bye\n');
  assert.equal((await cp.restore(root, 'zzzzzzzzzzzz')).error, '되돌리기 지점을 찾지 못했습니다.');
  assert.equal((await cp.restore(root, '../../x')).error, '되돌리기 지점을 찾지 못했습니다.');
  assert.equal((await cp.restore(path.join(base, 'missing'), e1.id)).error, '되돌리기 지점을 찾지 못했습니다.');
  const shadow = path.join(store, fs.readdirSync(store)[0]);
  fs.writeFileSync(path.join(shadow, 'deck-log.json'), '{ broken');
  assert.deepEqual(await cp.list(root), []);
  const idAfter = await cp.begin(root, { paneId: 'p1' });
  write(root, 'a.txt', 'after corruption\n');
  assert.ok(await cp.end(idAfter), '기록이 깨져도 다음 턴은 기록된다');
  assert.equal((await cp.list(root)).length, 1);
  ok('E8 다시 열기, 없는 id, 손상된 기록');
  assert.equal(repoState(root), state0);
  ok('E4 모든 작업 뒤에도 사용자 저장소는 그대로');

  // 하위 폴더에서 열어도 저장소 전체를 본다
  const idSub = await cp.begin(path.join(root, '한글 폴더'), { paneId: 'p1' });
  write(root, 'a.txt', 'from sub\n');
  const eSub = await cp.end(idSub, { conversationId: 'conv-1' });
  assert.deepEqual(eSub.files.map((f) => f.path), ['a.txt']);
  assert.equal((await cp.list(root))[0].id, eSub.id);
  assert.equal(eSub.conversationId, 'conv-1');
  assert.equal((await cp.list(root))[0].conversationId, 'conv-1', '대화 ID가 기록에 남는다');
  ok('하위 폴더의 칸도 저장소 맨 위를 기준으로 한다');

  // 기록은 40개까지만
  for (let i = 0; i < 43; i += 1) {
    const id = await cp.begin(root, { paneId: 'p1' });
    write(root, 'a.txt', `round ${i}\n`);
    await cp.end(id);
  }
  const kept = await cp.list(root);
  assert.equal(kept.length, 40);
  const refs = execFileSync('git', ['--git-dir', shadow, 'for-each-ref', '--format=%(refname)'], { encoding: 'utf8' }).split('\n').filter(Boolean);
  assert.equal(refs.length, 80, '남은 항목의 ref만 있다');
  assert.ok(!(await cp.restore(root, kept[kept.length - 1].id)).error, '가장 오래 남은 항목도 되돌릴 수 있다');
  ok('오래된 항목과 ref 정리');

  // E7: Git 저장소가 아닌 폴더
  const plain = path.join(base, 'plain');
  write(plain, 'note.txt', 'v1\n');
  write(plain, 'node_modules/pkg/index.js', 'x');
  const idP = await cp.begin(plain, { paneId: 'pp' });
  write(plain, 'note.txt', 'v2\n');
  write(plain, 'node_modules/pkg/index.js', 'y');
  const eP = await cp.end(idP);
  assert.deepEqual(eP.files.map((f) => f.path), ['note.txt']);
  await cp.restore(plain, eP.id);
  assert.equal(read(plain, 'note.txt'), 'v1\n');
  assert.equal(read(plain, 'node_modules/pkg/index.js'), 'y');
  assert.equal(has(plain, '.git'), false, '작업 폴더에 .git을 만들지 않는다');
  ok('E7 Git 저장소가 아닌 폴더');

  const big = path.join(base, 'big');
  fs.mkdirSync(big);
  for (let i = 0; i < 20010; i += 1) fs.writeFileSync(path.join(big, `f${i}`), '');
  assert.equal(await cp.begin(big, {}), null);
  assert.equal(await cp.begin(path.join(base, 'no-such-folder'), {}), null);
  assert.equal(await cp.end('nothing'), null);
  ok('E7 너무 큰 폴더·없는 폴더는 건너뛴다');

  // git이 없을 때
  const noGit = createCheckpoints({ dir: path.join(base, 'store2'), gitBin: 'git-does-not-exist' });
  assert.equal(await noGit.begin(plain, {}), null);
  assert.deepEqual(await noGit.list(plain), []);
  ok('git이 없으면 기능만 빠진다');

  // 늦은 스냅샷은 버린다
  const slow = createCheckpoints({ dir: path.join(base, 'store3'), snapshotTimeout: 0 });
  assert.equal(await slow.begin(root, {}), null);
  assert.ok(!(await slow.restore(root, 'aaaaaaaaaaaa')).files);
  ok('시간 안에 못 찍으면 턴을 기다리게 하지 않는다');

  // E9: 디스패처는 준비가 끝난 뒤에 보낸다
  {
    const order = [];
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    const d = createDispatcher({
      isDirectKind: () => false,
      interrupt: async () => {},
      deliver: async (paneId, text) => order.push(`deliver:${text}`),
      prepare: async (paneId, item) => {
        order.push(`prepare:${item.text}`);
        if (item.text === 'wait') await gate;
        if (item.text === 'boom') throw new Error('x');
      },
      hooks: {},
      emit: () => {},
    });
    d.send('p', 'wait', []);
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(order, ['prepare:wait']);
    release();
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(order, ['prepare:wait', 'deliver:wait']);
    d.onEvent('p', { type: 'turn', state: 'idle' });
    d.send('p', 'boom', []);
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(order.slice(2), ['prepare:boom', 'deliver:boom'], '준비가 실패해도 보낸다');
    d.onEvent('p', { type: 'turn', state: 'idle' });

    let open;
    const hold = new Promise((resolve) => (open = resolve));
    const sent = [];
    const d2 = createDispatcher({
      isDirectKind: () => false,
      interrupt: async () => {},
      deliver: async (paneId, text) => sent.push(text),
      prepare: () => hold,
      hooks: {},
      emit: () => {},
    });
    d2.send('p', 'closing', []);
    d2.reset('p');
    open();
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(sent, [], '준비 중 칸이 닫히면 보내지 않는다');
    ok('E9 디스패처: 준비 뒤 전송, 실패해도 전송, 닫히면 취소');
  }

  console.log('CHECKPOINT TEST OK');
} finally {
  fs.rmSync(base, { recursive: true, force: true });
}
