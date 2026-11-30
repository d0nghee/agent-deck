'use strict';

// CLI에 넘길 환경 변수를 만든다.
// 1) 이 앱이 다른 Claude Code 세션 안에서 실행된 경우(예: Claude에게 `npm start`를 시킨 경우),
//    그 세션에만 해당하는 변수(세션 ID, 호스트 연결 정보 등)가 딸려 온다. 그대로 넘기면 새로 띄운 CLI가
//    바깥 세션의 대화를 이어 열려 하거나 바깥 세션의 설정으로 동작하므로 걸러 낸다.
// 2) 앱이 켜져 있는 동안 새로 설치한 CLI는 이미 떠 있는 프로그램의 PATH에 없다.
//    잘 알려진 설치 위치가 있으면 PATH에 보태 다시 로그인하지 않아도 실행되게 한다.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SESSION_SCOPED = [/^CLAUDECODE$/, /^CLAUDE_PID$/, /^CLAUDE_CODE_/, /^CLAUDE_AGENT_SDK_/, /^CLAUDE_PREVIEW_/];

// 설치 프로그램이 정해진 위치에 두는 CLI들
function knownBinDirs(env) {
  if (process.platform !== 'win32') {
    // macOS·Linux: 앱을 Finder로 띄우면 PATH가 짧다. CLI가 흔히 놓이는 곳을 보탠다.
    const home = os.homedir();
    return [path.join(home, '.local', 'bin'), path.join(home, '.claude', 'local'), '/opt/homebrew/bin', '/usr/local/bin'];
  }
  const local = env.LOCALAPPDATA;
  return local ? [path.join(local, 'agy', 'bin')] : []; // Antigravity CLI
}

function withKnownBinDirs(env) {
  const key = Object.keys(env).find((name) => name.toLowerCase() === 'path') || 'Path';
  const parts = String(env[key] || '')
    .split(path.delimiter)
    .filter(Boolean);
  const have = new Set(parts.map((dir) => dir.replace(/[\\/]+$/, '').toLowerCase()));
  for (const dir of knownBinDirs(env)) {
    if (!have.has(dir.toLowerCase()) && fs.existsSync(dir)) parts.push(dir);
  }
  env[key] = parts.join(path.delimiter);
  return env;
}

function cliEnv() {
  const env = withKnownBinDirs({ ...process.env });
  const insideSession = Boolean(env.CLAUDECODE || env.CLAUDE_CODE_SESSION_ID || env.CLAUDE_CODE_ENTRYPOINT);
  if (!insideSession) return env;
  for (const key of Object.keys(env)) {
    if (SESSION_SCOPED.some((pattern) => pattern.test(key))) delete env[key];
  }
  // 바깥 세션이 지정한 API 주소도 그 세션 전용이다.
  delete env.ANTHROPIC_BASE_URL;
  return env;
}

module.exports = { cliEnv };
