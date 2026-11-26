'use strict';

// hehehe 하네스(npm 패키지 harness-hehehe)의 설치 상태 확인과 설치.
// 하네스는 Codex와 Claude Code에 얹는 작업 흐름 플러그인이다. 설치는 패키지가 제공하는 설치 명령을 그대로 쓴다.
//   Codex 전역:   npx harness-hehehe@latest install --global   → ~/plugins/hehehe
//   Claude Code:  npx harness-hehehe@latest install --claude   → ~/.claude/hehehe-marketplace/hehehe

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { run, compareVersions } = require('./updater');

const PACKAGE = 'harness-hehehe';
const SCOPES = {
  global: { flag: '--global', label: 'Codex 전역' },
  claude: { flag: '--claude', label: 'Claude Code' },
};

function readVersion(file) {
  try {
    const version = JSON.parse(fs.readFileSync(file, 'utf8')).version;
    return typeof version === 'string' ? version : null;
  } catch {
    return null;
  }
}

// 지금 설치된 버전. 설치되어 있지 않으면 null
function installed() {
  const home = os.homedir();
  return {
    global: readVersion(path.join(home, 'plugins', 'hehehe', '.codex-plugin', 'plugin.json')),
    claude: readVersion(path.join(home, '.claude', 'hehehe-marketplace', 'hehehe', '.claude-plugin', 'plugin.json')),
  };
}

// { latest, installed: { global, claude }, outdated: ['global', ...] }
async function status(shell) {
  const view = await run(shell, `npm view ${PACKAGE} version`, 30000);
  const latest = view.ok ? view.stdout.trim().split(/\r?\n/).pop() || '' : '';
  const current = installed();
  const outdated = Object.keys(SCOPES).filter(
    (scope) => current[scope] && /^\d+\.\d+/.test(latest) && compareVersions(latest, current[scope]) > 0,
  );
  return { latest: /^\d+\.\d+/.test(latest) ? latest : '', installed: current, outdated };
}

// 해당 범위에 최신 버전을 설치(또는 업데이트)한다.
async function install(shell, scope) {
  const target = SCOPES[scope];
  if (!target) throw new Error('알 수 없는 설치 범위입니다.');
  const before = installed()[scope];
  const result = await run(shell, `npx --yes ${PACKAGE}@latest install ${target.flag}`, 300000);
  const after = installed()[scope];
  const lines = `${result.stdout}\n${result.stderr}`
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return {
    scope,
    label: target.label,
    ok: result.ok && Boolean(after),
    from: before,
    to: after,
    detail: result.ok ? '' : lines.slice(-3).join(' / ').slice(0, 400),
  };
}

module.exports = { status, install, SCOPES };
