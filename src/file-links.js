'use strict';

// 채팅 화면에 나온 파일 경로를 여는 일. 경로는 에이전트의 출력에서 오므로 그대로 믿지 않는다.
//  - 칸의 폴더를 기준으로 실제 경로를 만들고, 네트워크 경로나 주소 형식은 받지 않는다.
//  - 누른다고 프로그램이 실행되면 안 되므로, 실행 파일·스크립트는 열지 않고 폴더에서 보여 주기만 한다.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const MAX_PATH = 400;

// 기본 프로그램으로 "열면" 실행되는 형식들.
const NEVER_LAUNCH = new Set(
  (
    '.exe .com .scr .pif .bat .cmd .ps1 .psm1 .psd1 .vbs .vbe .js .jse .mjs .cjs .wsf .wsh .hta .msi .msp .msc .cpl ' +
    '.sh .bash .zsh .fish .command .tool .app .pkg .dmg .scpt .applescript .workflow .py .rb .pl ' +
    '.lnk .url .reg .jar .py .pyw .rb .pl .sh .application .appref-ms .gadget .scf .inf .chm .dll .sys'
  ).split(' '),
);

// "src/a.js:42", "src/a.js:42:7", "src/a.js#L42" → { file, line }
function splitLine(raw) {
  const match = /^(.*?)(?::(\d+)(?::\d+)?|#L(\d+)(?:-L?\d+)?)$/.exec(raw);
  if (!match || !match[1] || /^[A-Za-z]$/.test(match[1])) return { file: raw, line: 0 };
  return { file: match[1], line: Number(match[2] || match[3]) || 0 };
}

// 칸의 폴더 기준으로 실제 경로를 만든다. 받을 수 없는 형식이면 null.
function resolve(cwd, raw) {
  if (typeof raw !== 'string') return null;
  let text = raw.trim();
  if (!text || text.length > MAX_PATH || /[<>"|?*\0\r\n]/.test(text)) return null;
  if (/^file:\/\//i.test(text)) text = text.replace(/^file:\/\/\/?/i, '');
  else if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(text) || /^(mailto|javascript|data|vbscript|about|blob):/i.test(text)) return null; // 주소 형식
  if (/^(\\\\|\/\/)/.test(text)) return null; // 네트워크 경로
  const { file, line } = splitLine(text);
  let target = file;
  if (target === '~' || /^~[\\/]/.test(target)) target = path.join(os.homedir(), target.slice(1));
  const posixDrive = process.platform === 'win32' ? /^\/([A-Za-z])\/(.*)$/.exec(target) : null; // Git Bash 식 /c/Users/...
  if (posixDrive) target = `${posixDrive[1]}:\\${posixDrive[2]}`;
  const full = path.resolve(cwd, target);
  if (/^\\\\/.test(full)) return null;
  return { full, line };
}

// 경로마다 그 파일(또는 폴더)이 있으면 실제 경로, 없으면 false. 화면은 있는 것만 링크로 만든다.
function check(cwd, list) {
  if (!Array.isArray(list)) return [];
  return list.slice(0, 200).map((raw) => {
    const target = resolve(cwd, raw);
    if (!target) return false;
    try {
      fs.statSync(target.full);
      // 있으면 실제 경로를 돌려준다(화면이 커서를 올렸을 때 보여 준다).
      return target.line ? `${target.full}:${target.line}` : target.full;
    } catch {
      return false;
    }
  });
}

// VS Code가 있으면 그 실행 파일. `code` 명령(code.cmd)은 cmd.exe를 거치므로 쓰지 않고 본체를 직접 띄운다.
let editor;
function findEditor() {
  if (editor !== undefined) return editor;
  editor = null;
  if (process.platform !== 'win32') {
    // macOS·Linux: `code` 명령(셸 스크립트)을 그대로 쓴다. 앱 묶음 안의 것을 먼저 찾고, 없으면 PATH에서 찾는다.
    const candidates = [
      '/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code',
      path.join(os.homedir(), 'Applications', 'Visual Studio Code.app', 'Contents', 'Resources', 'app', 'bin', 'code'),
      ...String(process.env.PATH || '')
        .split(path.delimiter)
        .filter(Boolean)
        .map((dir) => path.join(dir, 'code')),
    ];
    editor = candidates.find((file) => fs.existsSync(file)) || null;
    return editor;
  }
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir || !fs.existsSync(path.join(dir, 'code.cmd'))) continue;
    const exe = path.join(dir, '..', 'Code.exe');
    if (fs.existsSync(exe)) {
      editor = exe;
      break;
    }
  }
  return editor;
}

// 연다. reveal이 참이면 폴더에서 보여 주기만 한다.
// 돌려주는 값: { ok, how: 'reveal' | 'editor' | 'default', path } 또는 { ok: false }
async function open(cwd, raw, reveal, shell) {
  const target = resolve(cwd, raw);
  if (!target) return { ok: false };
  let stat;
  try {
    stat = fs.statSync(target.full);
  } catch {
    return { ok: false };
  }
  if (reveal) {
    shell.showItemInFolder(target.full);
    return { ok: true, how: 'reveal', path: target.full };
  }
  if (stat.isDirectory()) {
    await shell.openPath(target.full);
    return { ok: true, how: 'default', path: target.full };
  }
  const code = findEditor();
  if (code) {
    const child = spawn(code, ['--goto', `${target.full}:${target.line || 1}`], { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => {});
    child.unref();
    return { ok: true, how: 'editor', path: target.full, line: target.line };
  }
  if (NEVER_LAUNCH.has(path.extname(target.full).toLowerCase())) {
    shell.showItemInFolder(target.full);
    return { ok: true, how: 'reveal', path: target.full };
  }
  await shell.openPath(target.full);
  return { ok: true, how: 'default', path: target.full };
}

// ---- 웹 주소 ----

// http/https 주소만 받는다. 다듬은 주소를 돌려주고, 받을 수 없으면 null.
function webUrl(raw) {
  if (typeof raw !== 'string' || raw.length > 2000) return null;
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (!url.hostname) return null;
  return url.href;
}

// Chrome 실행 파일. 없으면 null.
let chrome;
function findChrome() {
  if (chrome !== undefined) return chrome;
  chrome = null;
  if (process.platform === 'darwin') {
    const candidates = [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      path.join(os.homedir(), 'Applications', 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome'),
    ];
    chrome = candidates.find((file) => fs.existsSync(file)) || null;
    return chrome;
  }
  const roots = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA].filter(Boolean);
  for (const root of roots) {
    const exe = path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe');
    if (fs.existsSync(exe)) {
      chrome = exe;
      break;
    }
  }
  return chrome;
}

// 웹 주소를 Chrome으로 연다(주소 하나만 인자로 넘겨 직접 띄운다). Chrome이 없으면 기본 브라우저로.
// launch는 시험할 때 바꿔 넣는다.
async function openWeb(raw, shell, launch = spawn) {
  const url = webUrl(raw);
  if (!url) return { ok: false };
  const exe = findChrome();
  if (exe) {
    const child = launch(exe, [url], { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => {});
    child.unref();
    return { ok: true, how: 'chrome', url };
  }
  await shell.openExternal(url);
  return { ok: true, how: 'default', url };
}

module.exports = { resolve, check, open, findEditor, NEVER_LAUNCH, webUrl, findChrome, openWeb };
