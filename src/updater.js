'use strict';

// 등록된 CLI의 자동 업데이트. 에이전트마다 npm 패키지 이름(updatePackage)을 갖고 있으면,
// 전역 설치된 버전과 npm의 최신 버전을 비교해 새 버전이 있을 때 `npm install -g <패키지>@latest`를 실행한다.
// npm은 셸 프로필이 잡아 주는 PATH에 있으므로(fnm 등) 설정의 셸을 거쳐 실행한다.
// 실행 중인 CLI의 파일은 바꿀 수 없으므로, 칸을 띄우기 전인 앱 시작 시점에 돌린다.

const { execFile } = require('node:child_process');
const shells = require('./shell');

const PACKAGE_NAME = /^(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/i;

function run(shell, command, timeout) {
  return new Promise((resolve) => {
    execFile(
      shell,
      shells.commandArgs(shell, command),
      { windowsHide: true, encoding: 'utf8', timeout, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout, stderr) => resolve({ ok: !error, stdout: String(stdout || ''), stderr: String(stderr || '') }),
    );
  });
}

// "1.2.3"과 "1.10.0" 같은 버전을 숫자 단위로 비교한다. a가 더 새 버전이면 양수.
function compareVersions(a, b) {
  const parts = (v) =>
    String(v)
      .split('-')[0]
      .split('.')
      .map((n) => Number.parseInt(n, 10) || 0);
  const x = parts(a);
  const y = parts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i += 1) {
    const diff = (x[i] || 0) - (y[i] || 0);
    if (diff) return diff;
  }
  return 0;
}

async function installedVersions(shell) {
  const result = await run(shell, 'npm ls -g --depth=0 --json', 30000);
  try {
    const json = JSON.parse(result.stdout.slice(result.stdout.indexOf('{')));
    const versions = new Map();
    for (const [name, info] of Object.entries(json.dependencies || {})) {
      if (info && info.version) versions.set(name, info.version);
    }
    return versions;
  } catch {
    return null;
  }
}

// npm의 오류 출력에서 원인을 알려 주는 줄을 고른다. 마지막 줄은 대개 로그 파일 위치뿐이라 쓸모가 없다.
function failureReason(stderr) {
  const lines = String(stderr || '')
    .split(/\r?\n/)
    .map((line) => line.replace(/^npm (ERR!|error)\s*/i, '').trim())
    .filter((line) => line && !/complete log of this run|_logs[\\/]/i.test(line));
  if (!lines.length) return '설치에 실패했습니다.';
  const code = lines.find((line) => /^code\s+\S+/i.test(line)) || '';
  // 권한 문제는 흔하고 해결 방법이 정해져 있어서 따로 알려 준다.
  if (/EACCES|EPERM/i.test(code) || lines.some((line) => /EACCES|permission denied/i.test(line))) {
    return '전역 설치 폴더에 쓸 권한이 없습니다. 터미널에서 직접 업데이트해 주세요 (sudo가 필요할 수 있습니다).';
  }
  const detail = lines.filter((line) => line !== code && !/^(syscall|errno|path|dest)\b/i.test(line)).slice(0, 2);
  return [code, ...detail].filter(Boolean).join(' · ').slice(0, 300);
}

// agents: [{ name, updatePackage }]. onStatus(text)로 진행 상황을 알린다.
// 결과: [{ name, pkg, from, to, updated, error }] — 새 버전이 있었던 것만 담는다.
async function updateAll({ shell, agents, onStatus }) {
  const targets = [];
  const seen = new Set();
  for (const agent of agents) {
    const pkg = String(agent.updatePackage || '').trim();
    if (!pkg || !PACKAGE_NAME.test(pkg) || seen.has(pkg)) continue;
    seen.add(pkg);
    targets.push({ name: agent.name, pkg });
  }
  if (!targets.length) return [];

  onStatus('CLI 업데이트를 확인하고 있습니다…');
  const installed = await installedVersions(shell);
  if (!installed) return []; // npm을 쓸 수 없는 환경

  const checks = await Promise.all(
    targets.map(async (target) => {
      const from = installed.get(target.pkg);
      if (!from) return null; // npm 전역 설치가 아닌 CLI는 건드리지 않는다
      const view = await run(shell, `npm view ${target.pkg} version`, 30000);
      const to = view.stdout.trim().split(/\r?\n/).pop() || '';
      if (!view.ok || !/^\d+\.\d+/.test(to) || compareVersions(to, from) <= 0) return null;
      return { ...target, from, to };
    }),
  );

  const results = [];
  for (const item of checks.filter(Boolean)) {
    onStatus(`${item.name} CLI를 ${item.to} 버전으로 업데이트하고 있습니다…`);
    const install = await run(shell, `npm install -g ${item.pkg}@latest`, 240000);
    const after = (await installedVersions(shell)) || installed;
    const now = after.get(item.pkg) || item.from;
    const updated = compareVersions(now, item.from) > 0;
    results.push({
      ...item,
      to: updated ? now : item.to,
      updated,
      error: updated ? '' : failureReason(install.stderr),
    });
  }
  return results;
}

module.exports = { updateAll, compareVersions, run };
