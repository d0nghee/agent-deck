'use strict';

// CLI를 띄울 때 거치는 셸의 차이를 한곳에 모은다.
// Windows는 PowerShell, macOS·Linux는 로그인 셸(zsh, bash 등)을 쓴다. 셸을 거치는 이유는 같다:
// 프로필이 잡아 주는 PATH(fnm, nvm, Homebrew 등)에 CLI가 있기 때문이다.

const path = require('node:path');
const { execFileSync } = require('node:child_process');

const isWindows = process.platform === 'win32';

function isPowerShell(shell) {
  return /^(powershell|pwsh)(\.exe)?$/i.test(path.basename(String(shell || '')));
}

function defaultShell() {
  return isWindows ? 'powershell.exe' : process.env.SHELL || '/bin/zsh';
}

// 저장된 셸 설정을 이 운영체제에서 쓸 수 있는 값으로 맞춘다(다른 운영체제에서 가져온 설정 대비).
function normalizeShell(shell) {
  const value = typeof shell === 'string' ? shell.trim() : '';
  if (!value) return defaultShell();
  if (!isWindows && /\.exe$/i.test(value)) return defaultShell();
  return value;
}

// 명령 하나를 실행하고 끝나는 인자
function commandArgs(shell, command) {
  return isPowerShell(shell) ? ['-NoLogo', '-Command', command] : ['-ilc', command];
}

// 터미널 칸용 인자: 명령을 실행한 뒤에도 셸이 남는다. 명령이 없으면 빈 셸.
function interactiveArgs(shell, command) {
  if (isPowerShell(shell)) return command ? ['-NoLogo', '-NoExit', '-Command', command] : ['-NoLogo'];
  return command ? ['-ilc', `${command}; exec "${shell}" -il`] : ['-il'];
}

// 명령의 실제 위치를 묻는 인자. name은 부르는 쪽에서 형식을 확인한 값이어야 한다.
function locateArgs(shell, name) {
  return isPowerShell(shell)
    ? ['-NoLogo', '-Command', `(Get-Command ${name} -ErrorAction Stop).Source`]
    : ['-ilc', `command -v ${name}`];
}

// locateArgs의 출력에서 경로를 뽑는다. zsh는 별칭이면 "alias 이름=경로"로 답한다.
function parseLocated(stdout) {
  const line = String(stdout || '')
    .split(/\r?\n/)
    .map((text) => text.trim())
    .filter(Boolean)
    .pop();
  if (!line) return '';
  const alias = /^alias\s+[^=]+=(.*)$/.exec(line);
  if (!alias) return line;
  const value = alias[1].trim().replace(/^(['"])(.*)\1$/, '$2');
  return value.split(/\s+/)[0] || '';
}

// macOS에서 Finder로 띄운 앱은 PATH가 아주 짧다(/usr/bin:/bin ...). 로그인 셸의 PATH를 한 번 읽어 와 쓴다.
function adoptLoginPath(shell) {
  if (isWindows) return;
  try {
    const out = execFileSync(shell || defaultShell(), ['-ilc', 'printf "__AD_PATH__%s__AD_END__" "$PATH"'], {
      encoding: 'utf8',
      timeout: 8000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const match = /__AD_PATH__([\s\S]*?)__AD_END__/.exec(out);
    if (match && match[1].trim()) process.env.PATH = match[1].trim();
  } catch {
    // 읽지 못하면 지금 PATH를 그대로 쓴다
  }
}

module.exports = { isWindows, isPowerShell, defaultShell, normalizeShell, commandArgs, interactiveArgs, locateArgs, parseLocated, adoptLoginPath };
