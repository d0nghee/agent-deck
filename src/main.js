'use strict';

const { app, BrowserWindow, ipcMain, dialog, clipboard, shell } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { execFile } = require('node:child_process');
const pty = require('@lydell/node-pty');

const AGENTS = ['claude', 'codex'];
const DEFAULT_CONFIG = {
  // 각 CLI를 띄우는 셸과 명령. PowerShell 프로필(fnm 등)이 PATH를 잡아 주도록 셸을 거쳐 실행한다.
  shell: 'powershell.exe',
  commands: { claude: 'claude', codex: 'codex' },
  sessions: [],
  activeId: null,
};

let win = null;
let config = null;
const ptys = new Map(); // key: `${sessionId}:${agent}`

function configPath() {
  return path.join(app.getPath('userData'), 'config.json');
}

function loadConfig() {
  try {
    const raw = JSON.parse(fs.readFileSync(configPath(), 'utf8'));
    return {
      ...DEFAULT_CONFIG,
      ...raw,
      commands: { ...DEFAULT_CONFIG.commands, ...(raw.commands || {}) },
      sessions: Array.isArray(raw.sessions) ? raw.sessions : [],
    };
  } catch {
    return structuredClone(DEFAULT_CONFIG);
  }
}

function saveConfig() {
  fs.mkdirSync(path.dirname(configPath()), { recursive: true });
  fs.writeFileSync(configPath(), JSON.stringify(config, null, 2), 'utf8');
}

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

// ---------- 터미널(PTY) ----------

function killPty(key) {
  const entry = ptys.get(key);
  if (!entry) return;
  ptys.delete(key);
  try {
    entry.proc.kill();
  } catch {
    // 이미 종료된 프로세스
  }
}

function startPty({ sessionId, agent, cols, rows }) {
  if (!AGENTS.includes(agent)) throw new Error(`알 수 없는 에이전트: ${agent}`);
  const session = config.sessions.find((s) => s.id === sessionId);
  if (!session) throw new Error('세션을 찾을 수 없습니다.');
  if (!fs.existsSync(session.cwd)) throw new Error(`폴더가 없습니다: ${session.cwd}`);

  const key = `${sessionId}:${agent}`;
  killPty(key);

  const proc = pty.spawn(config.shell, ['-NoLogo', '-NoExit', '-Command', config.commands[agent]], {
    name: 'xterm-256color',
    cols: Math.max(20, cols || 80),
    rows: Math.max(5, rows || 24),
    cwd: session.cwd,
    env: process.env,
  });
  const entry = { proc };
  ptys.set(key, entry);

  proc.onData((data) => {
    if (ptys.get(key) === entry) send('pty:data', { sessionId, agent, data });
  });
  proc.onExit(({ exitCode }) => {
    if (ptys.get(key) === entry) {
      ptys.delete(key);
      send('pty:exit', { sessionId, agent, exitCode });
    }
  });
  return true;
}

// ---------- Git ----------

function git(cwd, args) {
  return new Promise((resolve) => {
    execFile(
      'git',
      ['-c', 'core.quotepath=false', '-C', cwd, ...args],
      { maxBuffer: 16 * 1024 * 1024, windowsHide: true, encoding: 'utf8' },
      (error, stdout, stderr) => {
        resolve({ ok: !error, code: error ? error.code : 0, stdout: stdout || '', stderr: stderr || '' });
      },
    );
  });
}

function parseStatus(raw) {
  const entries = raw.split('\0').filter(Boolean);
  const result = { branch: '', upstream: '', ahead: 0, behind: 0, files: [] };
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (entry.startsWith('## ')) {
      const head = entry.slice(3);
      const m = head.match(/^(.+?)(?:\.\.\.(\S+))?(?: \[(.+)\])?$/);
      if (m) {
        result.branch = m[1].replace(/^No commits yet on /, '');
        result.upstream = m[2] || '';
        const ahead = (m[3] || '').match(/ahead (\d+)/);
        const behind = (m[3] || '').match(/behind (\d+)/);
        result.ahead = ahead ? Number(ahead[1]) : 0;
        result.behind = behind ? Number(behind[1]) : 0;
      }
      continue;
    }
    const x = entry[0];
    const y = entry[1];
    const file = entry.slice(3);
    if (x === 'R' || x === 'C') i += 1; // 다음 항목은 원래 경로
    result.files.push({ x, y, path: file, untracked: x === '?' });
  }
  return result;
}

function parseWorktrees(raw) {
  const list = [];
  let current = null;
  for (const line of raw.split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      current = { path: line.slice(9), branch: '' };
      list.push(current);
    } else if (current && line.startsWith('branch ')) {
      current.branch = line.slice(7).replace(/^refs\/heads\//, '');
    } else if (current && line === 'detached') {
      current.branch = '(detached)';
    }
  }
  return list;
}

async function gitOverview(cwd) {
  const inside = await git(cwd, ['rev-parse', '--show-toplevel']);
  if (!inside.ok) return { repo: false };
  const [status, log, worktrees] = await Promise.all([
    git(cwd, ['status', '--porcelain=v1', '-b', '-z']),
    git(cwd, ['log', '-n', '15', '--pretty=format:%h%x09%an%x09%ar%x09%s']),
    git(cwd, ['worktree', 'list', '--porcelain']),
  ]);
  const commits = log.ok
    ? log.stdout
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          const [hash, author, when, ...subject] = line.split('\t');
          return { hash, author, when, subject: subject.join('\t') };
        })
    : [];
  return {
    repo: true,
    root: inside.stdout.trim(),
    ...parseStatus(status.stdout),
    commits,
    worktrees: worktrees.ok ? parseWorktrees(worktrees.stdout) : [],
  };
}

async function gitDiff(cwd, file, untracked) {
  if (untracked) {
    // --no-index는 차이가 있으면 종료 코드 1을 돌려준다.
    const r = await git(cwd, ['diff', '--no-index', '--', '/dev/null', file]);
    return r.stdout || r.stderr;
  }
  let r = await git(cwd, ['diff', 'HEAD', '--', file]);
  if (!r.ok) r = await git(cwd, ['diff', '--cached', '--', file]);
  return r.stdout || r.stderr || '(변경 내용 없음)';
}

// ---------- IPC ----------

function registerIpc() {
  ipcMain.handle('config:get', () => config);

  ipcMain.handle('session:add', async () => {
    const picked = await dialog.showOpenDialog(win, {
      title: '프로젝트 폴더 선택',
      properties: ['openDirectory'],
    });
    if (picked.canceled || !picked.filePaths[0]) return null;
    return addSession(picked.filePaths[0]);
  });

  ipcMain.handle('session:addPath', (_e, cwd) => {
    if (typeof cwd !== 'string' || !fs.existsSync(cwd)) throw new Error('폴더가 없습니다.');
    return addSession(cwd);
  });

  ipcMain.handle('session:remove', (_e, sessionId) => {
    for (const agent of AGENTS) killPty(`${sessionId}:${agent}`);
    config.sessions = config.sessions.filter((s) => s.id !== sessionId);
    if (config.activeId === sessionId) config.activeId = config.sessions[0]?.id ?? null;
    saveConfig();
    return config;
  });

  ipcMain.handle('session:setActive', (_e, sessionId) => {
    config.activeId = sessionId;
    saveConfig();
  });

  ipcMain.handle('pty:start', (_e, args) => startPty(args));
  ipcMain.on('pty:write', (_e, { sessionId, agent, data }) => {
    ptys.get(`${sessionId}:${agent}`)?.proc.write(data);
  });
  ipcMain.on('pty:resize', (_e, { sessionId, agent, cols, rows }) => {
    const entry = ptys.get(`${sessionId}:${agent}`);
    if (!entry || !(cols > 1) || !(rows > 1)) return;
    try {
      entry.proc.resize(cols, rows);
    } catch {
      // 종료 직후의 resize는 무시
    }
  });

  ipcMain.handle('git:overview', (_e, cwd) => gitOverview(cwd));
  ipcMain.handle('git:diff', (_e, { cwd, file, untracked }) => gitDiff(cwd, file, untracked));

  ipcMain.handle('clipboard:read', () => clipboard.readText());
  ipcMain.handle('clipboard:write', (_e, text) => clipboard.writeText(String(text ?? '')));
  ipcMain.handle('shell:openFolder', (_e, cwd) => shell.openPath(cwd));
  ipcMain.handle('window:isFocused', () => Boolean(win && win.isFocused()));
}

function addSession(cwd) {
  const existing = config.sessions.find((s) => path.resolve(s.cwd) === path.resolve(cwd));
  if (existing) {
    config.activeId = existing.id;
    saveConfig();
    return { config, session: existing };
  }
  const session = {
    id: `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    name: path.basename(cwd) || cwd,
    cwd,
  };
  config.sessions.push(session);
  config.activeId = session.id;
  saveConfig();
  return { config, session };
}

// ---------- 앱 ----------

function createWindow() {
  win = new BrowserWindow({
    width: 1500,
    height: 920,
    minWidth: 980,
    minHeight: 600,
    backgroundColor: '#14161a',
    title: 'Agent Deck',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.on('closed', () => {
    win = null;
  });
}

app.setAppUserModelId('local.agent-deck');

app.whenReady().then(() => {
  config = loadConfig();
  registerIpc();
  createWindow();
});

app.on('window-all-closed', () => {
  for (const key of [...ptys.keys()]) killPty(key);
  app.quit();
});
