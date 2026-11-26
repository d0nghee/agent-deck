'use strict';

const { app, BrowserWindow, ipcMain, dialog, clipboard, shell } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { execFile } = require('node:child_process');
const pty = require('@lydell/node-pty');
const history = require('./history');

// history: 로컬 대화 기록을 읽는 방식(src/history의 종류 이름). 없으면 빈 문자열.
// resumeCommand: 가장 최근 대화를 이어 여는 명령. 기록을 읽을 수 없는 CLI에서도 쓸 수 있다.
const DEFAULT_AGENTS = [
  {
    id: 'claude',
    name: 'Claude',
    command: 'claude',
    color: '#d98a5f',
    history: 'claude',
    resumeCommand: 'claude --continue',
  },
  {
    id: 'codex',
    name: 'Codex',
    command: 'codex',
    color: '#5fb6a8',
    history: 'codex',
    resumeCommand: 'codex resume --last',
  },
];
const MAX_RECENT_FOLDERS = 8;

// 설정 구조
//   shell: 각 CLI를 띄우는 셸. PowerShell 프로필(fnm 등)이 PATH를 잡아 주도록 셸을 거쳐 실행한다.
//   agents: 쓸 수 있는 에이전트 목록. command가 비어 있으면 빈 셸만 띄운다.
//   panes: 열려 있는 터미널 칸. 칸마다 에이전트와 작업 폴더를 따로 갖는다.
//          conversationId가 있으면 앱을 다시 켤 때 그 대화를 이어 연다.
//   recentFolders: 최근에 쓴 폴더(새 대화의 기본 폴더 후보).
let win = null;
let config = null;
const ptys = new Map(); // key: paneId

function configPath() {
  return path.join(app.getPath('userData'), 'config.json');
}

function newId(prefix) {
  return `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

function isResumeId(value) {
  return typeof value === 'string' && /^[0-9a-zA-Z_-]{8,80}$/.test(value);
}

function isDirectory(dir) {
  try {
    return typeof dir === 'string' && dir !== '' && fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function cleanAgents(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const result = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const name = String(item.name ?? '').trim();
    if (!name) continue;
    let id = String(item.id ?? '').trim();
    if (!id || seen.has(id)) id = newId('a');
    seen.add(id);
    const color = /^#[0-9a-fA-F]{6}$/.test(item.color) ? item.color : '#8b93a1';
    // 이 항목들이 없는 예전 설정은 기본 에이전트 값으로 채운다.
    const preset = DEFAULT_AGENTS.find((agent) => agent.id === id);
    const historyKind =
      item.history === undefined ? (preset ? preset.history : '') : history.kinds[item.history] ? item.history : '';
    const resumeCommand =
      item.resumeCommand === undefined ? (preset ? preset.resumeCommand : '') : String(item.resumeCommand).trim();
    result.push({
      id,
      name,
      command: String(item.command ?? '').trim(),
      color,
      history: historyKind,
      resumeCommand,
    });
  }
  return result;
}

function cleanPanes(list, agentIds) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const result = [];
  for (const item of list) {
    if (!item || typeof item.cwd !== 'string' || !item.cwd || !agentIds.has(item.agentId)) continue;
    let id = typeof item.id === 'string' && item.id && !seen.has(item.id) ? item.id : newId('p');
    seen.add(id);
    result.push({
      id,
      agentId: item.agentId,
      cwd: item.cwd,
      conversationId: isResumeId(item.conversationId) ? item.conversationId : null,
    });
  }
  return result;
}

function loadConfig() {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(configPath(), 'utf8'));
  } catch {
    raw = {};
  }
  let agents = cleanAgents(raw.agents);
  if (!agents.length) {
    agents = DEFAULT_AGENTS.map((agent) => ({
      ...agent,
      command: (raw.commands && raw.commands[agent.id]) || agent.command, // 아주 예전 형식
    }));
  }
  const agentIds = new Set(agents.map((a) => a.id));

  let panes;
  let recentFolders = Array.isArray(raw.recentFolders) ? raw.recentFolders.filter((f) => typeof f === 'string') : [];
  if (Array.isArray(raw.panes)) {
    panes = cleanPanes(raw.panes, agentIds);
  } else {
    // 예전 형식(폴더별 세션)에서 넘어오는 경우: 보고 있던 세션의 칸만 옮기고, 나머지 폴더는 최근 폴더로 남긴다.
    const sessions = (Array.isArray(raw.sessions) ? raw.sessions : []).filter((s) => s && typeof s.cwd === 'string');
    const active = sessions.find((s) => s.id === raw.activeId) || sessions[0];
    panes = active
      ? cleanPanes(
          (Array.isArray(active.panes) ? active.panes : agents.slice(0, 2).map((a) => ({ agentId: a.id }))).map(
            (p) => ({ ...p, cwd: active.cwd }),
          ),
          agentIds,
        )
      : [];
    recentFolders = [...(active ? [active.cwd] : []), ...sessions.map((s) => s.cwd), ...recentFolders];
  }
  return {
    shell: typeof raw.shell === 'string' && raw.shell ? raw.shell : 'powershell.exe',
    agents,
    panes,
    recentFolders: [...new Set(recentFolders)].slice(0, MAX_RECENT_FOLDERS),
  };
}

function saveConfig() {
  fs.mkdirSync(path.dirname(configPath()), { recursive: true });
  fs.writeFileSync(configPath(), JSON.stringify(config, null, 2), 'utf8');
}

function rememberFolder(cwd) {
  const rest = config.recentFolders.filter((f) => path.resolve(f).toLowerCase() !== path.resolve(cwd).toLowerCase());
  config.recentFolders = [cwd, ...rest].slice(0, MAX_RECENT_FOLDERS);
}

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function findPane(paneId) {
  const pane = config.panes.find((p) => p.id === paneId);
  if (!pane) throw new Error('터미널 칸을 찾을 수 없습니다.');
  return pane;
}

// ---------- 터미널(PTY) ----------

function killPty(paneId) {
  const entry = ptys.get(paneId);
  if (!entry) return;
  ptys.delete(paneId);
  try {
    entry.proc.kill();
  } catch {
    // 이미 종료된 프로세스
  }
}

// resumeId: 그 대화를 이어 연다. resumeLatest: 가장 최근 대화를 이어 연다. 둘 다 없으면 새로 시작.
function startPty({ paneId, cols, rows, resumeId, resumeLatest }) {
  const pane = findPane(paneId);
  const agent = config.agents.find((a) => a.id === pane.agentId);
  if (!agent) throw new Error('이 칸의 에이전트가 목록에서 삭제되었습니다.');
  if (!isDirectory(pane.cwd)) throw new Error(`폴더가 없습니다: ${pane.cwd}`);

  killPty(paneId);

  let command = agent.command;
  if (resumeId) {
    // 대화 ID는 셸 명령에 들어가므로 형식을 엄격히 확인한다.
    if (!isResumeId(resumeId)) throw new Error('대화 ID 형식이 올바르지 않습니다.');
    const provider = history.kinds[agent.history];
    if (!command || !provider) throw new Error('이 에이전트는 대화를 골라 여는 기능을 지원하지 않습니다.');
    command = provider.resume(command, resumeId);
  } else if (resumeLatest) {
    if (!agent.resumeCommand) throw new Error('이 에이전트에는 이어 열기 명령이 설정되어 있지 않습니다.');
    command = agent.resumeCommand;
  }
  const conversationId = resumeId || null;
  if (pane.conversationId !== conversationId) {
    pane.conversationId = conversationId;
    saveConfig();
  }

  const args = command ? ['-NoLogo', '-NoExit', '-Command', command] : ['-NoLogo'];
  const proc = pty.spawn(config.shell, args, {
    name: 'xterm-256color',
    cols: Math.max(20, cols || 80),
    rows: Math.max(5, rows || 24),
    cwd: pane.cwd,
    env: process.env,
  });
  const entry = { proc };
  ptys.set(paneId, entry);

  proc.onData((data) => {
    if (ptys.get(paneId) === entry) send('pty:data', { paneId, data });
  });
  proc.onExit(({ exitCode }) => {
    if (ptys.get(paneId) === entry) {
      ptys.delete(paneId);
      send('pty:exit', { paneId, exitCode });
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
  if (!isDirectory(cwd)) return { repo: false };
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

  ipcMain.handle('folder:pick', async (_e, startPath) => {
    const picked = await dialog.showOpenDialog(win, {
      title: '작업 폴더 선택',
      defaultPath: isDirectory(startPath) ? startPath : undefined,
      properties: ['openDirectory'],
    });
    return picked.canceled || !picked.filePaths[0] ? null : picked.filePaths[0];
  });
  ipcMain.handle('folder:exists', (_e, dir) => isDirectory(dir));

  ipcMain.handle('pane:add', (_e, { agentId, cwd }) => {
    if (!config.agents.some((a) => a.id === agentId)) throw new Error('에이전트를 찾을 수 없습니다.');
    if (!isDirectory(cwd)) throw new Error(`폴더가 없습니다: ${cwd}`);
    const pane = { id: newId('p'), agentId, cwd, conversationId: null };
    config.panes.push(pane);
    rememberFolder(cwd);
    saveConfig();
    return { config, paneId: pane.id };
  });

  ipcMain.handle('pane:remove', (_e, paneId) => {
    killPty(paneId);
    config.panes = config.panes.filter((p) => p.id !== paneId);
    saveConfig();
    return config;
  });

  // 칸의 작업 폴더를 바꾼다. 실행 중인 CLI는 화면 쪽에서 새 폴더로 다시 띄운다.
  ipcMain.handle('pane:setCwd', (_e, { paneId, cwd }) => {
    const pane = findPane(paneId);
    if (!isDirectory(cwd)) throw new Error(`폴더가 없습니다: ${cwd}`);
    killPty(paneId);
    pane.cwd = cwd;
    pane.conversationId = null;
    rememberFolder(cwd);
    saveConfig();
    return config;
  });

  // 새로 시작한 대화의 ID를 나중에 알아냈을 때 기록해 둔다(다음 실행 때 이어 열기 위해).
  ipcMain.handle('pane:setConversation', (_e, { paneId, conversationId }) => {
    const pane = findPane(paneId);
    pane.conversationId = isResumeId(conversationId) ? conversationId : null;
    saveConfig();
  });

  ipcMain.handle('agents:save', (_e, list) => {
    const agents = cleanAgents(list);
    if (!agents.length) throw new Error('에이전트가 하나 이상 있어야 합니다.');
    const ids = new Set(agents.map((a) => a.id));
    // 삭제된 에이전트를 쓰던 칸은 함께 닫는다.
    for (const pane of config.panes) {
      if (!ids.has(pane.agentId)) killPty(pane.id);
    }
    config.panes = config.panes.filter((p) => ids.has(p.agentId));
    config.agents = agents;
    saveConfig();
    return config;
  });

  ipcMain.handle('pty:start', (_e, args) => startPty(args));
  ipcMain.on('pty:write', (_e, { paneId, data }) => {
    ptys.get(paneId)?.proc.write(data);
  });
  ipcMain.on('pty:resize', (_e, { paneId, cols, rows }) => {
    const entry = ptys.get(paneId);
    if (!entry || !(cols > 1) || !(rows > 1)) return;
    try {
      entry.proc.resize(cols, rows);
    } catch {
      // 종료 직후의 resize는 무시
    }
  });

  ipcMain.handle('history:kinds', () => history.labels());
  ipcMain.handle('history:all', () => {
    const used = new Set(config.agents.map((agent) => agent.history).filter(Boolean));
    return [...used].flatMap((kind) => history.listAll(kind));
  });

  ipcMain.handle('git:overview', (_e, cwd) => gitOverview(cwd));
  ipcMain.handle('git:diff', (_e, { cwd, file, untracked }) => gitDiff(cwd, file, untracked));

  ipcMain.handle('clipboard:write', (_e, text) => clipboard.writeText(String(text ?? '')));
  ipcMain.handle('shell:openFolder', (_e, cwd) => (isDirectory(cwd) ? shell.openPath(cwd) : ''));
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
  saveConfig(); // 예전 형식에서 옮겨 온 내용을 바로 저장한다
  registerIpc();
  createWindow();
});

app.on('window-all-closed', () => {
  for (const paneId of [...ptys.keys()]) killPty(paneId);
  app.quit();
});
