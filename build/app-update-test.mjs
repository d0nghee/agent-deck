// 앱 업데이트 규칙 시험(운영체제 공통): 설치 파일 이름과 주소, 받은 파일 검사, macOS 앱 자리 판단.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const appUpdate = require('../src/app-update.js');
const macUpdate = require('../src/mac-update.js');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deck-update-'));
try {
  // 설치 파일 이름
  assert.equal(appUpdate.installerName('1.2.3', 'win32', 'x64'), 'AgentDeck-Setup-1.2.3.exe');
  assert.equal(appUpdate.installerName('1.2.3', 'darwin', 'arm64'), 'AgentDeck-1.2.3-mac-arm64.dmg');
  assert.equal(appUpdate.installerName('1.2.3', 'darwin', 'x64'), 'AgentDeck-1.2.3-mac-x64.dmg');
  assert.equal(appUpdate.installerName('1.2.3', 'linux', 'x64'), '');

  // 받을 수 있는 주소: 이 저장소의 릴리스 파일이고 그 운영체제의 설치 파일일 때만
  const base = 'https://github.com/d0nghee/agent-deck/releases/download/v1.2.3/';
  assert.equal(appUpdate.isInstallerUrl(`${base}AgentDeck-Setup-1.2.3.exe`, 'win32'), true);
  assert.equal(appUpdate.isInstallerUrl(`${base}AgentDeck-1.2.3-mac-arm64.dmg`, 'darwin'), true);
  assert.equal(appUpdate.isInstallerUrl(`${base}AgentDeck-1.2.3-mac-arm64.dmg`, 'win32'), false);
  assert.equal(appUpdate.isInstallerUrl(`${base}AgentDeck-Setup-1.2.3.exe`, 'darwin'), false);
  assert.equal(appUpdate.isInstallerUrl(`${base}AgentDeck-1.2.3.AppImage`, 'linux'), false);
  assert.equal(appUpdate.isInstallerUrl('https://github.com/someone/else/releases/download/v1/AgentDeck-1.2.3-mac-arm64.dmg', 'darwin'), false);
  assert.equal(appUpdate.isInstallerUrl('https://example.com/AgentDeck-1.2.3-mac-arm64.dmg', 'darwin'), false);

  // 받은 파일 검사
  const big = Buffer.alloc(1024 * 1024 + 2048);
  const exe = path.join(dir, 'a.exe');
  fs.writeFileSync(exe, Buffer.concat([Buffer.from('MZ'), big]));
  const dmg = path.join(dir, 'a.dmg');
  const trailer = Buffer.alloc(512);
  trailer.write('koly', 0, 'latin1');
  fs.writeFileSync(dmg, Buffer.concat([big, trailer]));
  const html = path.join(dir, 'page.dmg');
  fs.writeFileSync(html, Buffer.concat([Buffer.from('<html>'), big]));
  const small = path.join(dir, 'small.dmg');
  fs.writeFileSync(small, trailer);
  assert.equal(appUpdate.looksLikeInstaller(exe, 'win32'), true);
  assert.equal(appUpdate.looksLikeInstaller(dmg, 'darwin'), true);
  assert.equal(appUpdate.looksLikeInstaller(exe, 'darwin'), false, '실행 파일은 디스크 이미지가 아니다');
  assert.equal(appUpdate.looksLikeInstaller(dmg, 'win32'), false);
  assert.equal(appUpdate.looksLikeInstaller(html, 'darwin'), false, '오류 페이지를 받은 경우');
  assert.equal(appUpdate.looksLikeInstaller(small, 'darwin'), false, '너무 작은 파일');
  assert.equal(appUpdate.looksLikeInstaller(path.join(dir, 'none'), 'darwin'), false);

  // macOS 앱 자리
  assert.equal(macUpdate.bundlePath('/Applications/Agent Deck.app/Contents/MacOS/Agent Deck'), '/Applications/Agent Deck.app');
  assert.equal(macUpdate.bundlePath('/Users/a/Applications/Agent Deck.app/Contents/MacOS/Agent Deck'), '/Users/a/Applications/Agent Deck.app');
  assert.equal(macUpdate.bundlePath('/Volumes/Agent Deck 1.2.3/Agent Deck.app/Contents/MacOS/Agent Deck'), '', '.dmg 안에서 실행한 앱은 바꿀 수 없다');
  assert.equal(macUpdate.bundlePath('/private/var/folders/x/AppTranslocation/ABC/d/Agent Deck.app/Contents/MacOS/Agent Deck'), '');
  assert.equal(macUpdate.bundlePath('/usr/local/bin/electron'), '');
  assert.equal(macUpdate.bundlePath(''), '');

  assert.equal(macUpdate.replaceable(''), false);
  assert.equal(macUpdate.replaceable(path.join(dir, 'none.app')), false);
  fs.mkdirSync(path.join(dir, 'Here.app'));
  assert.equal(macUpdate.replaceable(path.join(dir, 'Here.app')), true);

  // 설치 스크립트 준비: 잘못된 값은 거절한다
  const good = { dmg: path.resolve(dir, 'a.dmg'), app: path.resolve(dir, 'X.app'), pid: 1, work: path.join(dir, 'work'), id: 'local.agent-deck', version: '1.2.3' };
  const made = macUpdate.prepare(good);
  assert.ok(fs.readFileSync(made.script, 'utf8').startsWith('#!/bin/sh'));
  assert.deepEqual(made.args.slice(1), [good.dmg, good.app, '0', good.work, 'local.agent-deck', '1.2.3']);
  assert.equal(macUpdate.prepare({ ...good, pid: 4321 }).args[3], '4321');
  for (const pid of [0, -1, 1, 1.5, '12', undefined]) assert.equal(macUpdate.prepare({ ...good, pid }).args[3], '0', '잘못된 번호는 0으로');
  assert.match(macUpdate.SCRIPT, /\[ "\$PID" -gt 1 \]/);
  assert.throws(() => macUpdate.prepare({ ...good, app: 'relative.app' }));
  assert.throws(() => macUpdate.prepare({ ...good, version: '1.2.3; rm -rf /' }));
  assert.throws(() => macUpdate.prepare({ ...good, id: 'bad id' }));
  assert.ok(!macUpdate.SCRIPT.includes('${'), '스크립트에 자바스크립트 치환이 섞이지 않는다');
  console.log('APP UPDATE TEST OK');
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
