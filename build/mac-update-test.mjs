// macOS에서만: 만들어진 .dmg로 실제 바꿔 끼우기를 해 본다(빌드 뒤에 실행).
//   node build/mac-update-test.mjs
// 임시 폴더에 "예전 앱"을 놓고 설치 스크립트를 돌려, 새 앱으로 바뀌는지와 실패했을 때 예전 앱이 남는지를 본다.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

if (process.platform !== 'darwin') {
  console.log('MAC UPDATE TEST SKIPPED (macOS 전용)');
  process.exit(0);
}

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const macUpdate = require('../src/mac-update.js');
const appUpdate = require('../src/app-update.js');
const { version } = require('../package.json');

const dmg = path.join(root, 'release', appUpdate.installerName(version, 'darwin', process.arch));
assert.ok(fs.existsSync(dmg), `.dmg가 없습니다: ${dmg}`);
assert.equal(appUpdate.looksLikeInstaller(dmg, 'darwin'), true, '만들어진 .dmg가 받은 파일 검사를 통과한다');

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'deck-mac-update-'));
const env = { ...process.env, AGENT_DECK_UPDATE_NO_OPEN: '1' };
const plist = (app, key) => execFileSync('/usr/libexec/PlistBuddy', ['-c', `Print :${key}`, path.join(app, 'Contents', 'Info.plist')], { encoding: 'utf8' }).trim();

// 예전 앱: 이름만 같고 내용이 다른 묶음
function oldApp(dir) {
  const app = path.join(dir, 'Agent Deck.app');
  fs.mkdirSync(path.join(app, 'Contents', 'MacOS'), { recursive: true });
  fs.writeFileSync(path.join(app, 'Contents', 'OLD_MARK'), 'old');
  return app;
}

function run(name, options) {
  const dir = path.join(temp, name);
  fs.mkdirSync(dir, { recursive: true });
  const app = oldApp(dir);
  const work = path.join(dir, 'work');
  const { args } = macUpdate.prepare({ dmg, app, pid: 0, work, id: 'local.agent-deck', version, ...options });
  const result = spawnSync('/bin/sh', args, { env, encoding: 'utf8' });
  const log = fs.existsSync(path.join(work, 'install.log')) ? fs.readFileSync(path.join(work, 'install.log'), 'utf8') : '';
  return { app, work, status: result.status, log, dir };
}

try {
  // 1) 정상: 새 앱으로 바뀐다
  const ok = run('ok', {});
  assert.equal(ok.status, 0, ok.log);
  assert.match(ok.log, new RegExp(`DONE ${version.replace(/\./g, '\\.')}`));
  assert.ok(!fs.existsSync(path.join(ok.app, 'Contents', 'OLD_MARK')), '예전 앱의 파일이 남지 않는다');
  assert.equal(plist(ok.app, 'CFBundleIdentifier'), 'local.agent-deck');
  assert.equal(plist(ok.app, 'CFBundleShortVersionString'), version);
  const exe = path.join(ok.app, 'Contents', 'MacOS', plist(ok.app, 'CFBundleExecutable'));
  assert.ok(fs.statSync(exe).mode & 0o111, '실행 파일의 실행 권한이 유지된다');
  assert.deepEqual(fs.readdirSync(ok.dir).sort(), ['Agent Deck.app', 'work'], '임시 묶음이 남지 않는다');
  assert.ok(!fs.existsSync(path.join(ok.work, 'mnt', 'Agent Deck.app')), '디스크 이미지를 떼어 낸다');
  execFileSync('codesign', ['--verify', '--deep', ok.app]); // 복사한 뒤에도 서명(임시 서명)이 깨지지 않는다

  // 1-1) 앱이 아직 떠 있으면 끝나기를 기다렸다가 바꾼다
  const running = spawn('/bin/sleep', ['3']);
  const started = Date.now();
  const waited = run('waited', { pid: running.pid });
  assert.equal(waited.status, 0, waited.log);
  assert.ok(Date.now() - started >= 2500, '앱이 끝날 때까지 기다린다');
  assert.ok(!fs.existsSync(path.join(waited.app, 'Contents', 'OLD_MARK')));

  // 2) 디스크 이미지가 아니면 예전 앱이 그대로 남는다
  const bogus = path.join(temp, 'bogus.dmg');
  fs.writeFileSync(bogus, 'not a disk image');
  const bad = run('bad', { dmg: bogus });
  assert.notEqual(bad.status, 0);
  assert.match(bad.log, /FAILED: attach/);
  assert.ok(fs.existsSync(path.join(bad.app, 'Contents', 'OLD_MARK')), '실패하면 예전 앱이 남는다');
  assert.deepEqual(fs.readdirSync(bad.dir).sort(), ['Agent Deck.app', 'work']);

  // 3) 기대한 버전이 아니면 바꾸지 않는다
  const wrong = run('wrong', { version: '999.0.0' });
  assert.notEqual(wrong.status, 0);
  assert.match(wrong.log, /FAILED: unexpected version/);
  assert.ok(fs.existsSync(path.join(wrong.app, 'Contents', 'OLD_MARK')));
  assert.ok(!fs.existsSync(path.join(wrong.work, 'mnt', 'Agent Deck.app')), '실패해도 디스크 이미지를 떼어 낸다');

  // 4) 다른 앱이면 바꾸지 않는다
  const other = run('other', { id: 'com.example.other' });
  assert.match(other.log, /FAILED: unexpected app/);
  assert.ok(fs.existsSync(path.join(other.app, 'Contents', 'OLD_MARK')));

  // 5) 앱 자리를 쓸 수 없으면(권한 없음) 예전 앱이 남는다
  const locked = path.join(temp, 'locked');
  fs.mkdirSync(locked, { recursive: true });
  const lockedApp = oldApp(locked);
  const lockedWork = path.join(temp, 'locked-work');
  fs.chmodSync(locked, 0o555);
  try {
    const { args } = macUpdate.prepare({ dmg, app: lockedApp, pid: 0, work: lockedWork, id: 'local.agent-deck', version });
    const result = spawnSync('/bin/sh', args, { env, encoding: 'utf8' });
    assert.notEqual(result.status, 0);
    assert.match(fs.readFileSync(path.join(lockedWork, 'install.log'), 'utf8'), /FAILED: /);
    assert.ok(fs.existsSync(path.join(lockedApp, 'Contents', 'OLD_MARK')), '쓸 수 없는 자리에서는 예전 앱이 남는다');
  } finally {
    fs.chmodSync(locked, 0o755);
  }
  console.log('MAC UPDATE TEST OK');
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
