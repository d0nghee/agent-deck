'use strict';

// 에이전트의 실행 명령("claude", "codex --model x" 등)을 직접 실행할 수 있는 파일 경로와 인자로 바꾼다.
// 채팅 모드는 터미널 없이 표준 입출력으로 CLI를 띄우므로, 셸 프로필이 잡아 주는 PATH에 기대지 않고
// PowerShell에게 한 번 물어 실제 위치를 알아낸다.

const fs = require('node:fs');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');
const shells = require('../shell');

const cache = new Map();

function locate(shell, name) {
  return new Promise((resolve, reject) => {
    if (!/^[\w.-]+$/.test(name)) {
      reject(new Error(`실행 명령을 해석할 수 없습니다: ${name}`));
      return;
    }
    execFile(
      shell,
      shells.locateArgs(shell, name),
      { windowsHide: true, encoding: 'utf8' },
      (error, stdout) => {
        const found = shells.parseLocated(stdout);
        if (error || !found) reject(new Error(`"${name}" 명령을 찾을 수 없습니다. 설치되어 있는지 확인하세요.`));
        else resolve(found);
      },
    );
  });
}

// { file, args, viaShell }를 돌려준다. .cmd/.bat은 cmd.exe를 거쳐야 실행된다.
async function resolveCommand(shell, command) {
  const [name, ...rest] = String(command).trim().split(/\s+/);
  if (!name) throw new Error('실행 명령이 비어 있습니다.');
  let file = cache.get(name);
  if (!file) {
    let found = await locate(shell, name);
    try {
      found = fs.realpathSync(found);
    } catch {
      // 그대로 사용
    }
    if (/\.ps1$/i.test(found)) {
      // npm이 만든 실행 파일은 .ps1 옆에 같은 이름의 .cmd가 있다.
      const cmd = found.replace(/\.ps1$/i, '.cmd');
      if (!fs.existsSync(cmd)) throw new Error(`"${name}"의 실행 파일(.cmd)을 찾을 수 없습니다: ${found}`);
      found = cmd;
    }
    file = found;
    cache.set(name, file);
  }
  return { file, args: rest, viaShell: /\.(cmd|bat)$/i.test(file) };
}

function quote(arg) {
  const text = String(arg);
  return /^[\w.:\\/=@-]+$/.test(text) ? text : `"${text.replace(/"/g, '\\"')}"`;
}

// 표준 입출력을 파이프로 연결해 CLI를 띄운다.
function spawnCli(resolved, extraArgs, options) {
  const args = [...resolved.args, ...extraArgs];
  if (resolved.viaShell) {
    return spawn(`"${resolved.file}" ${args.map(quote).join(' ')}`, {
      ...options,
      shell: true,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  }
  // macOS·Linux에서는 프로세스 묶음을 따로 만들어, 끝낼 때 CLI가 띄운 자식들까지 함께 끝낼 수 있게 한다.
  return spawn(resolved.file, args, { ...options, windowsHide: true, detached: !shells.isWindows, stdio: ['pipe', 'pipe', 'pipe'] });
}

// cmd.exe를 거쳐 띄운 경우 자식의 자식까지 끝내야 하므로 프로세스 트리째 종료한다.
function killTree(child) {
  if (!child || child.exitCode !== null || !child.pid) return;
  if (!shells.isWindows) {
    try {
      process.kill(-child.pid, 'SIGTERM'); // 프로세스 묶음 전체
    } catch {
      child.kill();
    }
    return;
  }
  try {
    execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
  } catch {
    child.kill();
  }
}

// 표준 출력에서 줄 단위 JSON을 읽어 onRecord로 넘긴다.
function readJsonLines(stream, onRecord) {
  let buffer = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line || line[0] !== '{') continue;
      try {
        onRecord(JSON.parse(line));
      } catch {
        // JSON이 아닌 줄은 무시
      }
    }
  });
}

module.exports = { resolveCommand, spawnCli, killTree, readJsonLines, dirname: path.dirname };
