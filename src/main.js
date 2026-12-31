'use strict';

const { app, BrowserWindow, ipcMain, dialog, clipboard, shell, Tray, Menu, nativeImage, Notification } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { execFile, spawn } = require('node:child_process');
const pty = require('@lydell/node-pty');
const history = require('./history');
const desktopPins = require('./desktop-pins');
const { updateAll } = require('./updater');
const harness = require('./harness');
const { probeClaudeLimits } = require('./chat/claude-usage');
const { probeCodexLimits } = require('./chat/codex-usage');
const { cliEnv } = require('./env');
const { createChatManager, chatKind } = require('./chat');
const modes = require('./modes');
const models = require('./models');
const tuning = require('./tuning');
const fileLinks = require('./file-links');
const appUpdate = require('./app-update');
const macUpdate = require('./mac-update');
const shells = require('./shell');
const accounts = require('./accounts');
const accountLogin = require('./account-login');
const { createAccountSwitch } = require('./account-switch');
const { createDispatcher } = require('./chat/dispatch');
const { createCollab } = require('./collab');
const { createCheckpoints } = require('./checkpoints');

// history: 로컬 대화 기록을 읽는 방식(src/history의 종류 이름). 없으면 빈 문자열.
// resumeCommand: 가장 최근 대화를 이어 여는 명령. 기록을 읽을 수 없는 CLI에서도 쓸 수 있다.
// updatePackage: 자동 업데이트할 npm 패키지 이름. 비어 있으면 업데이트하지 않는다.
const DEFAULT_AGENTS = [
  {
    id: 'claude',
    name: 'Claude',
    command: 'claude',
    color: '#d98a5f',
    history: 'claude',
    resumeCommand: 'claude --continue',
    updatePackage: '@anthropic-ai/claude-code',
  },
  {
    id: 'codex',
    name: 'Codex',
    command: 'codex',
    color: '#5fb6a8',
    history: 'codex',
    resumeCommand: 'codex resume --last',
    updatePackage: '@openai/codex',
  },
];
const MAX_RECENT_FOLDERS = 8;
const APP_ID = 'local.agent-deck'; // Windows가 이 앱의 창과 알림을 묶는 이름
const ICON_PATH = path.join(__dirname, '..', 'assets', 'agent-deck.ico');

// 설정 구조
//   shell: 각 CLI를 띄우는 셸. PowerShell 프로필(fnm 등)이 PATH를 잡아 주도록 셸을 거쳐 실행한다.
//   agents: 쓸 수 있는 에이전트 목록. command가 비어 있으면 빈 셸만 띄운다.
//   panes: 열려 있는 터미널 칸. 칸마다 에이전트와 작업 폴더를 따로 갖는다.
//          conversationId가 있으면 앱을 다시 켤 때 그 대화를 이어 연다.
//          view는 'chat'(말풍선 화면) 또는 'terminal'(CLI 화면 그대로). mode는 그 CLI의 모드(modes.js 참고).
//   recentFolders: 최근에 쓴 폴더(새 대화의 기본 폴더 후보).
let win = null;
let config = null;
let chatManager = null;
let dispatcher = null; // 칸마다의 메시지 대기열
let collab = null; // 에이전트끼리 작업 주고받기
let checkpoints = null; // 답변 전후의 작업 폴더(되돌리기 지점)
const turnCheckpoints = new Map(); // paneId → 진행 중인 턴의 되돌리기 지점 id(Promise)
let tray = null;
let quitting = false; // 참이면 창을 닫을 때 숨기지 않고 정말 끝낸다
const ptys = new Map(); // key: paneId

function configPath() {
  return path.join(app.getPath('userData'), 'config.json');
}

function newId(prefix) {
  return `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

const UPDATE_INTERVAL_MS = 6 * 60 * 60 * 1000; // 자동 업데이트 확인 간격

function clampZoom(value) {
  const zoom = Number(value);
  if (!Number.isFinite(zoom)) return 1;
  return Math.min(2, Math.max(0.6, Math.round(zoom * 10) / 10));
}

const IMAGE_TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_IMAGES = 8;

// 화면에서 넘어온 첨부 이미지를 검사한다: 허용된 형식, 개수와 크기 제한.
function cleanImages(list) {
  if (!Array.isArray(list)) return [];
  const allowed = new Set(Object.values(IMAGE_TYPES));
  return list
    .filter(
      (image) =>
        image &&
        allowed.has(image.mediaType) &&
        typeof image.data === 'string' &&
        image.data.length <= MAX_IMAGE_BYTES * 1.4 &&
        /^[A-Za-z0-9+/=]+$/.test(image.data),
    )
    .slice(0, MAX_IMAGES)
    .map((image) => ({ mediaType: image.mediaType, data: image.data }));
}

function isResumeId(value) {
  return typeof value === 'string' && /^[0-9a-zA-Z_-]{8,80}$/.test(value);
}

// 대화 내용 한 쪽: { items, before, more }. 읽지 못하면 빈 쪽.
function transcriptPage(provider, id, before) {
  const empty = { items: [], before: 0, more: false };
  if (!provider || !isResumeId(id)) return empty;
  try {
    if (provider.transcriptPage) return provider.transcriptPage(id, before);
    return { ...empty, items: provider.transcript(id) };
  } catch {
    return empty;
  }
}

function isDirectory(dir) {
  try {
    return typeof dir === 'string' && dir !== '' && fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

// 대화 화면의 아바타: 글자(이모지 포함 두 글자까지)이거나 작은 그림(data URL).
function cleanIcon(value) {
  if (typeof value !== 'string') return '';
  if (value.startsWith('data:')) {
    return value.length <= 80000 && /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(value) ? value : '';
  }
  const parts = [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(value.trim())];
  return parts.slice(0, 2).map((part) => part.segment).join('');
}

function cleanAgents(list, homes) {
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
    const updatePackage =
      item.updatePackage === undefined ? (preset ? preset.updatePackage : '') : String(item.updatePackage).trim();
    result.push({
      id,
      name,
      command: String(item.command ?? '').trim(),
      color,
      icon: cleanIcon(item.icon),
      history: historyKind,
      resumeCommand,
      updatePackage,
      // 추가 계정이면 그 계정의 설정 폴더. 화면이 보낸 값은 쓰지 않고, 저장돼 있던 값만 이어받는다(homes).
      home: homes && typeof homes[id] === 'string' ? homes[id] : '',
    });
  }
  return result;
}

// 채팅 화면을 쓸 수 있는 에이전트인지(구조화된 출력 모드가 있는 CLI)
function supportsChat(agent) {
  return Boolean(chatKind(agent));
}

// 대화 ID로 이어 여는 터미널 명령. 그 에이전트가 ID로 이어 열 수 없으면 null.
// 대화 기록을 읽는 CLI는 그 모듈이, Antigravity는 --conversation 옵션이 맡는다.
function resumeByIdCommand(agent, id) {
  if (!agent || !agent.command) return null;
  const provider = history.kinds[agent.history];
  if (provider) return provider.resume(agent.command, id);
  if (chatKind(agent) === 'agy') return `${agent.command} --conversation ${id}`;
  return null;
}

const MAX_PINS = 100;

// 사용자가 붙인 대화 이름 { 대화 ID: 이름 }. 이 앱 안에서만 쓰고, CLI의 기록 파일은 건드리지 않는다.
function cleanTitles(raw) {
  const result = {};
  if (!raw || typeof raw !== 'object') return result;
  for (const [id, title] of Object.entries(raw).slice(-3000)) {
    const text = typeof title === 'string' ? title.replace(/\s+/g, ' ').trim().slice(0, 120) : '';
    if (isResumeId(id) && text) result[id] = text;
  }
  return result;
}

// 고정한 대화 목록을 바로잡는다: 에이전트가 있고 대화 ID 형식이 맞는 것만, 같은 대화는 한 번만.
function cleanPins(list, agents) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const result = [];
  for (const item of list) {
    if (!item || !isResumeId(item.id) || !agents.some((a) => a.id === item.agentId)) continue;
    const key = `${item.agentId}:${item.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({
      agentId: item.agentId,
      kind: typeof item.kind === 'string' ? item.kind.slice(0, 40) : '',
      id: item.id,
      title: String(item.title ?? '').slice(0, 200) || '대화',
      cwd: typeof item.cwd === 'string' ? item.cwd : '',
    });
  }
  return result.slice(0, MAX_PINS);
}

const isHexColor = (value) => typeof value === 'string' && /^#[0-9a-fA-F]{6}$/.test(value);
const cleanTheme = (value) => (typeof value === 'string' && /^[a-z-]{1,20}$/.test(value) ? value : '');
const DEFAULT_BAR = { bg: '#171717', color: '#1c1c1c', symbol: '#b4b4b4' };

function cleanThemeBar(raw) {
  const bar = raw && typeof raw === 'object' ? raw : {};
  return {
    bg: isHexColor(bar.bg) ? bar.bg : DEFAULT_BAR.bg,
    color: isHexColor(bar.color) ? bar.color : DEFAULT_BAR.color,
    symbol: isHexColor(bar.symbol) ? bar.symbol : DEFAULT_BAR.symbol,
  };
}

function cleanPanes(list, agents) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const result = [];
  for (const item of list) {
    const agent = item && agents.find((a) => a.id === item.agentId);
    if (!agent || typeof item.cwd !== 'string' || !item.cwd) continue;
    let id = typeof item.id === 'string' && item.id && !seen.has(item.id) ? item.id : newId('p');
    seen.add(id);
    result.push({
      id,
      agentId: item.agentId,
      cwd: item.cwd,
      // 대화 ID는 ID로 이어 열 수 있는 에이전트의 칸에만 남긴다(에이전트 설정이 바뀌면 낡은 ID가 남을 수 있다).
      conversationId:
        isResumeId(item.conversationId) && resumeByIdCommand(agent, item.conversationId) ? item.conversationId : null,
      // 보기 방식이 없는 예전 설정은 가능하면 채팅 화면으로 둔다.
      view: supportsChat(agent) && item.view !== 'terminal' ? 'chat' : 'terminal',
      // 예전 설정의 sandbox(Codex 허용 범위)는 mode로 옮긴다. 그 CLI에 없는 값은 기본값이 된다.
      mode: modes.normalize(agent.command, item.mode !== undefined ? item.mode : item.sandbox),
      model: models.normalize(agent, item.model),
      // 추론 노력과 고속 모드(채팅 칸에서 쓴다). 비어 있으면 그 CLI의 설정을 따른다.
      effort: tuning.normalizeEffort(agent, item.effort),
      fast: tuning.normalizeFast(agent, item.fast),
      // 같은 값을 가진 칸들은 화면에서 한 자리(섹션)에 탭으로 겹쳐 보인다.
      group: typeof item.group === 'string' ? item.group.slice(0, 40) : '',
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
  // 저장돼 있던 계정 폴더는 그대로 이어받는다.
  const savedHomes = Object.fromEntries((Array.isArray(raw.agents) ? raw.agents : []).filter((a) => a && a.id).map((a) => [a.id, a.home]));
  let agents = cleanAgents(raw.agents, savedHomes);
  if (!agents.length) {
    agents = DEFAULT_AGENTS.map((agent) => ({
      ...agent,
      command: (raw.commands && raw.commands[agent.id]) || agent.command, // 아주 예전 형식
    }));
  }
  // 한 번만 하는 설정 옮기기. 한 것은 migrations에 적어 두어 다시 하지 않는다.
  const migrations = raw.migrations && typeof raw.migrations === 'object' ? { ...raw.migrations } : {};
  if (!migrations.geminiToAntigravity) {
    // 개인 요금제의 Gemini CLI는 2026년 6월에 종료되고 Antigravity CLI(agy)로 바뀌었다.
    // 이 앱의 예전 기본값 그대로 등록된 Gemini 에이전트만 옮긴다. 한 번만 하므로, 그 뒤에 API 키용으로
    // 다시 추가한 "Gemini CLI (API 키)" 에이전트는 건드리지 않는다.
    for (const agent of agents) {
      if (agent.name === 'Gemini' && agent.command === 'gemini' && agent.updatePackage === '@google/gemini-cli') {
        agent.name = 'Antigravity';
        agent.command = 'agy';
        agent.history = '';
        agent.resumeCommand = 'agy --continue';
        agent.updatePackage = '';
      }
    }
    migrations.geminiToAntigravity = true;
  }
  // Antigravity에 채팅 화면이 생기기 전에 열어 둔 칸은 터미널로 저장돼 있다. 한 번만 채팅 화면으로 바꾼다.
  const switchAgyToChat = !migrations.agyChatView;
  migrations.agyChatView = true;

  let panes;
  let recentFolders = Array.isArray(raw.recentFolders) ? raw.recentFolders.filter((f) => typeof f === 'string') : [];
  if (Array.isArray(raw.panes)) {
    panes = cleanPanes(raw.panes, agents);
    if (switchAgyToChat) {
      for (const pane of panes) {
        if (chatKind(agents.find((a) => a.id === pane.agentId)) === 'agy') pane.view = 'chat';
      }
    }
  } else {
    // 예전 형식(폴더별 세션)에서 넘어오는 경우: 보고 있던 세션의 칸만 옮기고, 나머지 폴더는 최근 폴더로 남긴다.
    const sessions = (Array.isArray(raw.sessions) ? raw.sessions : []).filter((s) => s && typeof s.cwd === 'string');
    const active = sessions.find((s) => s.id === raw.activeId) || sessions[0];
    panes = active
      ? cleanPanes(
          (Array.isArray(active.panes) ? active.panes : agents.slice(0, 2).map((a) => ({ agentId: a.id }))).map(
            (p) => ({ ...p, cwd: active.cwd }),
          ),
          agents,
        )
      : [];
    recentFolders = [...(active ? [active.cwd] : []), ...sessions.map((s) => s.cwd), ...recentFolders];
  }
  return {
    shell: shells.normalizeShell(raw.shell),
    agents,
    panes,
    recentFolders: [...new Set(recentFolders)].slice(0, MAX_RECENT_FOLDERS),
    migrations,
    trayHintShown: Boolean(raw.trayHintShown),
    // 앱을 켤 때 CLI 새 버전을 확인해 설치할지, 마지막으로 확인한 시각
    autoUpdate: raw.autoUpdate !== false,
    // 에이전트끼리 작업을 넘길 때 묻지 않는다(사용자가 '항상 허용'을 골랐을 때만 켜진다).
    collabAuto: raw.collabAuto === true,
    lastUpdateCheck: Number(raw.lastUpdateCheck) || 0,
    // 이 앱이 직접 시작한 대화의 ID. 프로그램이 실행한 대화 중 '내 것'과 '다른 도구의 것'을 가르는 데 쓴다.
    ownConversations: Array.isArray(raw.ownConversations) ? raw.ownConversations.filter(isResumeId).slice(-500) : [],
    // 고정한 대화(즐겨찾기). 왼쪽 목록 맨 위와 ＋ 메뉴에 나온다.
    pins: cleanPins(raw.pins, agents),
    titles: cleanTitles(raw.titles),
    // 화면 확대 비율(Ctrl +/-로 조절)
    zoom: clampZoom(raw.zoom),
    // 색상 테마의 이름과, 다음 실행 때 창을 처음 그릴 색(바탕·제목 줄·창 버튼).
    theme: cleanTheme(raw.theme),
    themeBar: cleanThemeBar(raw.themeBar),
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

function rememberOwnConversation(id) {
  if (!isResumeId(id) || config.ownConversations.includes(id)) return;
  config.ownConversations = [...config.ownConversations, id].slice(-500);
}

// 칸의 채팅을 닫는다: 대기 중인 메시지를 버리고 드라이버를 내린다.
function closeChat(paneId) {
  if (dispatcher) dispatcher.reset(paneId);
  if (chatManager) chatManager.close(paneId);
}

// 칸을 하나 더한다. 화면의 ＋와 협업(새 칸에서 검수)이 함께 쓴다.
function addPane(agentId, cwd, mode, tab) {
  const agent = config.agents.find((a) => a.id === agentId);
  if (!agent) throw new Error('에이전트를 찾을 수 없습니다.');
  if (!isDirectory(cwd)) throw new Error(`폴더가 없습니다: ${cwd}`);
  const pane = {
    id: newId('p'),
    agentId,
    cwd,
    conversationId: null,
    view: supportsChat(agent) ? 'chat' : 'terminal',
    // 검토 버튼이 여는 칸은 사용자가 버튼에서 고른 권한으로 연다. 그 밖에는 그 CLI의 기본 모드다.
    mode: modes.normalize(agent.command, mode),
    model: '',
    effort: '',
    fast: false,
    group: '',
  };
  // tab: { of, model } — 그 칸과 같은 섹션에 탭으로 연다. 섹션의 마지막 탭 바로 뒤에 둔다.
  const sibling = tab && tab.of ? config.panes.find((p) => p.id === tab.of) : null;
  if (sibling) {
    if (!sibling.group) sibling.group = sibling.id;
    pane.group = sibling.group;
    if (sibling.agentId === agentId) {
      pane.model = models.normalize(agent, tab.model);
      pane.effort = tuning.normalizeEffort(agent, sibling.effort);
      pane.fast = tuning.normalizeFast(agent, sibling.fast);
    }
    let last = config.panes.indexOf(sibling);
    config.panes.forEach((p, index) => {
      if (p.group === sibling.group) last = index;
    });
    config.panes.splice(last + 1, 0, pane);
  } else {
    config.panes.push(pane);
  }
  rememberFolder(cwd);
  saveConfig();
  return pane;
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
  if (pane.view !== 'terminal') throw new Error('채팅 화면인 칸에서는 터미널을 띄우지 않습니다.');
  if (!isDirectory(pane.cwd)) throw new Error(`폴더가 없습니다: ${pane.cwd}`);

  killPty(paneId);

  let command = agent.command;
  if (resumeId && !(isResumeId(resumeId) && resumeByIdCommand(agent, resumeId))) {
    // 대화 ID로 이어 열 수 없는 CLI(대화 기록을 읽지 못하는 에이전트)다. 칸에 예전 ID가 남아 있어도
    // 실패시키지 않고, 최근 대화 이어 열기 명령이 있으면 그것으로, 없으면 새로 시작한다.
    resumeId = undefined;
    resumeLatest = Boolean(agent.resumeCommand);
  }
  if (resumeId) {
    // 대화 ID는 셸 명령에 들어가므로 형식을 엄격히 확인한다.
    command = resumeByIdCommand(agent, resumeId);
  } else if (resumeLatest) {
    if (!agent.resumeCommand) throw new Error('이 에이전트에는 이어 열기 명령이 설정되어 있지 않습니다.');
    command = agent.resumeCommand;
  }
  const conversationId = resumeId || null;
  if (pane.conversationId !== conversationId) {
    pane.conversationId = conversationId;
    saveConfig();
  }

  // 칸의 모드를 실행 인자로 붙인다(고정 목록에서 나온 값만 들어간다).
  if (command) {
    command = [command, ...modes.launchArgs(agent.command, pane.mode), ...models.launchArgs(agent, pane.model)].join(' ');
  }
  const args = shells.interactiveArgs(config.shell, command);
  const proc = pty.spawn(config.shell, args, {
    name: 'xterm-256color',
    cols: Math.max(20, cols || 80),
    rows: Math.max(5, rows || 24),
    cwd: pane.cwd,
    env: { ...cliEnv(), ...accounts.envFor(agent) },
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

// 턴이 끝났다: 그 턴이 바꾼 파일을 기록하고 화면에 알린다.
function finishCheckpoint(paneId) {
  const turn = turnCheckpoints.get(paneId);
  if (!turn) return;
  turnCheckpoints.delete(paneId);
  turn.started
    .then((id) => {
      const pane = config.panes.find((found) => found.id === paneId);
      return id ? checkpoints.end(id, { conversationId: (pane && pane.conversationId) || '' }) : null;
    })
    .then((entry) => {
      if (entry) send('chat:event', { paneId, event: { type: 'checkpoint', entry, cwd: turn.cwd } });
    })
    .catch(() => {});
}

// 그 폴더에서 답변이 진행 중인 칸이 있으면 파일을 되돌리지 않는다.
function busyIn(cwd) {
  const key = String(cwd || '').toLowerCase();
  return config.panes.some((pane) => pane.cwd.toLowerCase() === key && dispatcher && dispatcher.isBusy(pane.id));
}

// ---------- IPC ----------

function registerIpc() {
  ipcMain.handle('config:get', () => config);
  ipcMain.handle('app:info', () => ({
    version: app.getVersion(),
    electron: process.versions.electron,
    settingsFolder: app.getPath('userData'),
  }));
  // 앱의 새 버전 확인. 받는 주소는 여기서 기억해 두고, 화면에는 버전만 알려 준다.
  let updateUrl = '';
  let updatePage = '';
  let updateVersion = '';
  ipcMain.handle('app:checkUpdate', async () => {
    const found = await appUpdate.check(app.getVersion());
    updateUrl = found.newer ? found.url : '';
    updatePage = found.newer ? found.page || found.url : '';
    updateVersion = found.newer ? found.latest : '';
    return { ok: found.ok, current: found.current, latest: found.latest, newer: found.newer };
  });
  // 새 버전을 설치한다: 설치 파일을 내려받아 화면 없이 실행하고 앱을 끝낸다. 설치가 끝나면 설치 파일이 새 버전을 다시 띄운다.
  // 설치본이 아니거나(개발 실행) 설치 파일이 릴리스에 없으면 받는 곳을 브라우저로 연다.
  let updating = false;
  ipcMain.handle('app:installUpdate', async () => {
    if (!updateUrl) return { ok: false };
    // macOS: 지금 앱의 자리를 스스로 바꿀 수 있을 때만 자동으로 설치한다(.dmg 안에서 바로 실행했거나 쓸 수 없는 자리면 제외).
    const macBundle = process.platform === 'darwin' ? macUpdate.bundlePath(process.execPath) : '';
    const macApp = macUpdate.replaceable(macBundle) ? macBundle : '';
    if (!app.isPackaged || !appUpdate.isInstallerUrl(updateUrl) || (process.platform === 'darwin' && !macApp)) {
      shell.openExternal(updatePage || updateUrl);
      return { ok: true, opened: true };
    }
    if (updating) return { ok: true };
    updating = true;
    try {
      const folder = path.join(app.getPath('temp'), 'agent-deck-update');
      fs.rmSync(folder, { recursive: true, force: true });
      fs.mkdirSync(folder, { recursive: true });
      const installer = await appUpdate.download(updateUrl, path.join(folder, path.basename(new URL(updateUrl).pathname)), (percent) =>
        send('appUpdate:progress', percent),
      );
      if (process.platform === 'darwin') {
        // 앱이 끝나면 .dmg 안의 새 앱으로 바꿔 끼우고 다시 띄운다. 실패하면 원래 앱이 다시 뜬다.
        macUpdate.start({ dmg: installer, app: macApp, pid: process.pid, work: folder, id: 'local.agent-deck', version: updateVersion });
      } else {
        // /S: 화면 없이 설치, --force-run: 끝나면 앱을 다시 시작. 앱이 끝난 뒤에도 설치가 이어지도록 따로 띄운다.
        spawn(installer, ['/S', '--force-run'], { detached: true, stdio: 'ignore' }).unref();
      }
      setTimeout(() => quitApp(), 800);
      return { ok: true, installing: true };
    } catch (error) {
      updating = false;
      return { ok: false, error: String((error && error.message) || error) };
    }
  });
  ipcMain.handle('app:quit', () => quitApp());
  ipcMain.handle('app:show', () => showWindow());

  ipcMain.handle('folder:pick', async (_e, startPath) => {
    const picked = await dialog.showOpenDialog(win, {
      title: '작업 폴더 선택',
      defaultPath: isDirectory(startPath) ? startPath : undefined,
      properties: ['openDirectory'],
    });
    return picked.canceled || !picked.filePaths[0] ? null : picked.filePaths[0];
  });
  ipcMain.handle('folder:exists', (_e, dir) => isDirectory(dir));

  // 채팅 화면의 파일 경로: 있는 것만 링크가 되고, 누르면 연다(실행은 하지 않는다. file-links.js 참고).
  ipcMain.handle('file:check', (_e, { paneId, paths }) => {
    const pane = config.panes.find((item) => item.id === paneId);
    return pane ? fileLinks.check(pane.cwd, paths) : [];
  });
  // 답변 속 웹 주소(http/https)를 Chrome으로 연다.
  ipcMain.handle('link:open', (_e, url) => fileLinks.openWeb(url, shell));
  ipcMain.handle('file:open', (_e, { paneId, path: raw, reveal }) => {
    const pane = config.panes.find((item) => item.id === paneId);
    if (!pane) return { ok: false };
    return fileLinks.open(pane.cwd, raw, Boolean(reveal), shell);
  });

  ipcMain.handle('pane:add', (_e, { agentId, cwd, tabOf, mode, model }) => {
    const pane = addPane(agentId, cwd, tabOf ? mode : undefined, tabOf ? { of: String(tabOf), model } : null);
    return { config, paneId: pane.id };
  });

  ipcMain.handle('pane:remove', (_e, paneId) => {
    killPty(paneId);
    closeChat(paneId);
    config.panes = config.panes.filter((p) => p.id !== paneId);
    saveConfig();
    return config;
  });

  // 칸의 순서를 바꾼다: paneId 칸을 beforeId 칸 앞으로 옮긴다(beforeId가 없으면 맨 끝).
  ipcMain.handle('pane:move', (_e, { paneId, beforeId }) => {
    const pane = findPane(paneId);
    // 탭으로 묶인 칸들은 함께 옮긴다. 놓는 자리도 그 섹션의 첫 탭 앞으로 맞춘다.
    const moving = pane.group ? config.panes.filter((p) => p.group === pane.group) : [pane];
    const rest = config.panes.filter((p) => !moving.includes(p));
    const before = rest.find((p) => p.id === beforeId);
    const index = before ? rest.findIndex((p) => p === before || (before.group && p.group === before.group)) : -1;
    rest.splice(index < 0 ? rest.length : index, 0, ...moving);
    config.panes = rest;
    saveConfig();
    return config;
  });

  // 칸의 작업 폴더를 바꾼다. 실행 중인 CLI는 화면 쪽에서 새 폴더로 다시 띄운다.
  ipcMain.handle('pane:setCwd', (_e, { paneId, cwd }) => {
    const pane = findPane(paneId);
    if (!isDirectory(cwd)) throw new Error(`폴더가 없습니다: ${cwd}`);
    killPty(paneId);
    closeChat(paneId);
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

  // 확인·알림 창. 렌더러의 window.confirm/alert는 Windows에서 닫은 뒤 입력란이 먹통이 되는 문제가 있어 여기서 띄운다.
  const messageBox = (event, message, buttons) => {
    const owner = BrowserWindow.fromWebContents(event.sender);
    const [title, ...rest] = String(message).slice(0, 2000).split('\n');
    const choice = dialog.showMessageBoxSync(owner, {
      type: buttons.length > 1 ? 'question' : 'info',
      buttons,
      defaultId: 0,
      cancelId: buttons.length - 1,
      noLink: true,
      title: 'Agent Deck',
      message: title,
      detail: rest.join('\n').trim() || undefined,
    });
    if (owner && !owner.isDestroyed()) owner.webContents.focus();
    return choice;
  };
  ipcMain.on('dialog:confirm', (event, message) => {
    event.returnValue = messageBox(event, message, ['확인', '취소']) === 0;
  });
  ipcMain.on('dialog:alert', (event, message) => {
    messageBox(event, message, ['확인']);
    event.returnValue = true;
  });

  // 대화 이름을 바꾼다. 빈 이름이면 원래 제목으로 되돌린다.
  ipcMain.handle('titles:set', (_e, { id, title }) => {
    if (!isResumeId(id)) throw new Error('이름을 바꿀 수 없는 대화입니다.');
    const next = { ...config.titles, [id]: title };
    if (typeof title !== 'string' || !title.trim()) delete next[id];
    config.titles = cleanTitles(next);
    saveConfig();
    return config;
  });

  // 데스크톱 앱(Codex, Claude)에서 고정해 둔 대화. 읽기만 한다.
  ipcMain.handle('pins:desktop', (_e, agentId) => {
    const agent = config.agents.find((item) => item.id === agentId);
    if (!agent || !agent.history) return [];
    return desktopPins
      .list(agent.history)
      .filter((item) => isResumeId(item.id) && resumeByIdCommand(agent, item.id))
      .map((item) => ({ kind: item.kind, id: item.id, title: String(item.title || '').slice(0, 200), cwd: String(item.cwd || '') }));
  });

  // 대화를 고정하거나 고정을 푼다(이미 고정돼 있으면 푼다).
  ipcMain.handle('pins:toggle', (_e, pin) => {
    const [clean] = cleanPins([pin], config.agents);
    if (!clean) throw new Error('고정할 수 없는 대화입니다.');
    const index = config.pins.findIndex((item) => item.agentId === clean.agentId && item.id === clean.id);
    if (index >= 0) config.pins.splice(index, 1);
    else config.pins = cleanPins([clean, ...config.pins], config.agents);
    saveConfig();
    return config;
  });

  // ---- 계정 전환 ----
  // 보관해 둔 로그인을 바꿔 끼운다(src/account-switch.js). 기본 설정 폴더를 쓰는 Claude Code·Codex 에이전트만 해당한다.
  const accountSwitch = createAccountSwitch({
    storeDir: path.join(app.getPath('userData'), 'accounts-saved'),
    // 그 CLI의 칸이 응답 중이면 전환하지 않는다(CLI의 토큰 갱신이 바꿔 끼운 파일을 덮어쓸 수 있다).
    isBusy: (kind) =>
      config.panes.some((pane) => {
        const agent = config.agents.find((item) => item.id === pane.agentId);
        return agent && agent.history === kind && !agent.home && dispatcher.isBusy(pane.id);
      }),
  });
  const switchable = (agentId) => {
    const agent = config.agents.find((item) => item.id === agentId);
    if (!agent || agent.home || (agent.history !== 'claude' && agent.history !== 'codex')) throw new Error('계정을 전환할 수 없는 에이전트입니다.');
    return agent;
  };
  // 계정이 바뀌면, 떠 있는 Claude 프로세스가 예전 로그인을 들고 있지 않게 다음 메시지 때 새로 띄운다.
  const reloadKind = (kind) => {
    for (const pane of config.panes) {
      const agent = config.agents.find((item) => item.id === pane.agentId);
      if (agent && agent.history === kind) chatManager.modeChanged(pane.id);
    }
  };
  let loginJob = null;
  ipcMain.handle('accounts:list', (_e, agentId) => accountSwitch.list(switchable(agentId).history));
  ipcMain.handle('accounts:switch', (_e, { agentId, id, usage }) => {
    const agent = switchable(agentId);
    const result = accountSwitch.switchTo(agent.history, String(id), usage || null);
    reloadKind(agent.history);
    return result;
  });
  ipcMain.handle('accounts:add', async (_e, { agentId, usage }) => {
    const agent = switchable(agentId);
    const result = await accountSwitch.add(agent.history, usage || null, () => {
      if (loginJob) loginJob.cancel();
      loginJob = accountLogin.login({ shell: config.shell, agent });
      return loginJob.promise.finally(() => {
        loginJob = null;
      });
    });
    reloadKind(agent.history);
    return result;
  });
  ipcMain.handle('accounts:cancelLogin', () => {
    if (loginJob) loginJob.cancel();
  });
  ipcMain.handle('accounts:remove', (_e, { agentId, id }) => accountSwitch.remove(switchable(agentId).history, String(id)));

  ipcMain.handle('agents:save', (_e, list) => {
    const agents = cleanAgents(list, Object.fromEntries(config.agents.map((agent) => [agent.id, agent.home || ''])));
    if (!agents.length) throw new Error('에이전트가 하나 이상 있어야 합니다.');
    const ids = new Set(agents.map((a) => a.id));
    // 삭제된 에이전트를 쓰던 칸은 함께 닫는다.
    for (const pane of config.panes) {
      if (!ids.has(pane.agentId)) killPty(pane.id);
      closeChat(pane.id); // 바뀐 명령이 다음 메시지부터 적용되도록 드라이버를 새로 만든다
    }
    config.agents = agents;
    accounts.sync(agents);
    config.panes = cleanPanes(config.panes, agents);
    config.pins = cleanPins(config.pins, agents);
    for (const paneId of [...ptys.keys()]) {
      const pane = config.panes.find((p) => p.id === paneId);
      if (!pane || pane.view !== 'terminal') killPty(paneId);
    }
    saveConfig();
    return config;
  });

  // 칸의 보기 방식을 바꾼다(채팅 ↔ 터미널). 같은 대화를 다른 화면으로 이어 볼 수 있다.
  ipcMain.handle('pane:setView', (_e, { paneId, view }) => {
    const pane = findPane(paneId);
    const agent = config.agents.find((a) => a.id === pane.agentId);
    if (view === 'chat' && !supportsChat(agent)) throw new Error('이 에이전트는 채팅 화면을 지원하지 않습니다.');
    killPty(paneId);
    closeChat(paneId);
    pane.view = view === 'chat' ? 'chat' : 'terminal';
    saveConfig();
    return config;
  });

  // 칸의 모드를 바꾼다. 채팅 칸은 다음 메시지부터 적용되고, 터미널 칸은 CLI를 다시 시작할 때 적용된다.
  ipcMain.handle('pane:setMode', (_e, { paneId, mode }) => {
    const pane = findPane(paneId);
    const agent = config.agents.find((a) => a.id === pane.agentId);
    const next = modes.normalize(agent ? agent.command : '', mode);
    if (pane.mode !== next) {
      pane.mode = next;
      saveConfig();
      chatManager.modeChanged(paneId);
    }
    return config;
  });
  ipcMain.handle('modes:catalog', () => modes.catalog());

  // 칸의 모델을 바꾼다. 적용 시점은 모드와 같다.
  ipcMain.handle('pane:setModel', (_e, { paneId, model }) => {
    const pane = findPane(paneId);
    const agent = config.agents.find((a) => a.id === pane.agentId);
    const next = models.normalize(agent, model);
    if (pane.model !== next) {
      pane.model = next;
      saveConfig();
      chatManager.modeChanged(paneId);
    }
    return config;
  });
  ipcMain.handle('models:catalog', () => models.catalog(config.agents, config.shell));

  // 칸의 추론 노력·고속 모드를 바꾼다. 준 값만 바꾸고, 적용 시점은 모드와 같다.
  ipcMain.handle('pane:setTuning', (_e, { paneId, effort, fast }) => {
    const pane = findPane(paneId);
    const agent = config.agents.find((a) => a.id === pane.agentId);
    const nextEffort = effort === undefined ? pane.effort || '' : tuning.normalizeEffort(agent, effort);
    const nextFast = fast === undefined ? Boolean(pane.fast) : tuning.normalizeFast(agent, fast);
    if ((pane.effort || '') !== nextEffort || Boolean(pane.fast) !== nextFast) {
      pane.effort = nextEffort;
      pane.fast = nextFast;
      saveConfig();
      chatManager.modeChanged(paneId);
    }
    return config;
  });
  ipcMain.handle('tuning:catalog', () => tuning.catalog(config.agents));

  // 채팅 칸을 연다: 대화를 바꾸거나(resumeId) 새 대화로 비우고, 예전 대화면 그 내용을 돌려준다.
  // resumeLatest: 대화 ID를 모르는 채로 그 폴더의 가장 최근 대화를 이어 연다(Antigravity).
  ipcMain.handle('chat:open', (_e, { paneId, resumeId, resumeLatest }) => {
    const pane = findPane(paneId);
    const agent = config.agents.find((a) => a.id === pane.agentId);
    if (pane.view !== 'chat' || !supportsChat(agent)) throw new Error('채팅 화면을 쓸 수 없는 칸입니다.');
    if (!isDirectory(pane.cwd)) throw new Error(`폴더가 없습니다: ${pane.cwd}`);
    if (resumeId && !isResumeId(resumeId)) throw new Error('대화 ID 형식이 올바르지 않습니다.');
    closeChat(paneId);
    pane.conversationId = resumeId || null;
    saveConfig();
    if (!resumeId && resumeLatest) chatManager.ensure(pane, agent, { continueLatest: true });
    const provider = history.kinds[agent.history];
    return transcriptPage(provider, resumeId, undefined);
  });

  ipcMain.handle('chat:send', (_e, { paneId, text, images }) => {
    const pane = findPane(paneId);
    const agent = config.agents.find((a) => a.id === pane.agentId);
    if (pane.view !== 'chat' || !supportsChat(agent)) throw new Error('채팅 화면을 쓸 수 없는 칸입니다.');
    if (!isDirectory(pane.cwd)) throw new Error(`폴더가 없습니다: ${pane.cwd}`);
    // 응답 중이면 대기시킨다. 말풍선은 대기열이 내는 이벤트로 그려진다.
    return dispatcher.send(paneId, String(text ?? ''), cleanImages(images));
  });
  ipcMain.handle('chat:interrupt', (_e, paneId) => chatManager.interrupt(paneId));
  ipcMain.handle('chat:intercept', (_e, { paneId, id }) => dispatcher.intercept(paneId, String(id)));
  ipcMain.handle('chat:cancelQueued', (_e, { paneId, id }) => dispatcher.cancel(paneId, String(id)));
  // 에이전트끼리 주고받는 작업을 멈춘다(id가 없으면 진행 중인 것 전부).
  ipcMain.handle('collab:cancel', (_e, id) => collab.cancel(typeof id === 'string' ? id : ''));
  // 에이전틱 검토: 사용자가 지시서의 버튼을 눌렀다 / 사용량 때문에 멈춘 단계를 이어 가라고 했다.
  ipcMain.handle('review:start', (_e, args) => {
    const input = args && typeof args === 'object' ? args : {};
    return collab.startReview(String(input.paneId || ''), {
      file: input.file,
      loop: input.loop !== false,
      permission: input.permission,
      reviewerAgentId: input.reviewerAgentId,
      force: input.force === true,
    });
  });
  ipcMain.handle('review:continue', (_e, id) => collab.continueReview(typeof id === 'string' ? id : ''));
  ipcMain.handle('chat:permission', (_e, { requestId, allow }) => chatManager.answer(requestId, Boolean(allow)));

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

  // CLI 자동 업데이트. 화면이 칸을 띄우기 전에 부른다(실행 중인 CLI는 파일을 바꿀 수 없기 때문).
  // force가 아니면 설정이 켜져 있고 마지막 확인 뒤 일정 시간이 지났을 때만 확인한다.
  ipcMain.handle('updates:run', async (_e, { force } = {}) => {
    if (!force && (!config.autoUpdate || Date.now() - config.lastUpdateCheck < UPDATE_INTERVAL_MS)) {
      return { skipped: true, results: [] };
    }
    let results = [];
    try {
      results = await updateAll({
        shell: config.shell,
        agents: config.agents,
        onStatus: (text) => send('updates:status', text),
      });
    } catch {
      results = [];
    }
    // hehehe 하네스: 이미 설치된 범위에 새 버전이 있으면 함께 올린다.
    try {
      const state = await harness.status(config.shell);
      for (const scope of state.outdated) {
        send('updates:status', `hehehe 하네스(${harness.SCOPES[scope].label})를 ${state.latest} 버전으로 업데이트하고 있습니다…`);
        const done = await harness.install(config.shell, scope);
        results.push({
          name: `hehehe 하네스(${done.label})`,
          pkg: 'harness-hehehe',
          from: done.from,
          to: done.ok ? done.to : state.latest,
          updated: done.ok,
          error: done.ok ? '' : done.detail || '설치에 실패했습니다.',
          kind: 'harness',
        });
      }
    } catch {
      // 하네스 확인 실패는 앱 사용을 막지 않는다
    }
    config.lastUpdateCheck = Date.now();
    saveConfig();
    return { skipped: false, results };
  });

  // hehehe 하네스의 설치 상태와, 메뉴에서 고른 범위에 설치하기
  ipcMain.handle('harness:status', async () => {
    try {
      return await harness.status(config.shell);
    } catch {
      return { latest: '', installed: { global: null, claude: null }, outdated: [] };
    }
  });
  ipcMain.handle('harness:install', (_e, scope) => harness.install(config.shell, scope));

  ipcMain.handle('settings:setCollabAuto', (_e, enabled) => {
    config.collabAuto = enabled === true;
    saveConfig();
    return config;
  });
  ipcMain.handle('settings:setAutoUpdate', (_e, enabled) => {
    config.autoUpdate = Boolean(enabled);
    saveConfig();
    return config;
  });

  // 첨부할 이미지를 고른다. 내용을 읽어 화면에 넘긴다(너무 큰 파일은 건너뛴다).
  ipcMain.handle('file:pickImages', async () => {
    const picked = await dialog.showOpenDialog(win, {
      title: '첨부할 이미지 선택',
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: '이미지', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp'] }],
    });
    if (picked.canceled) return { images: [], skipped: [] };
    const images = [];
    const skipped = [];
    for (const file of picked.filePaths.slice(0, MAX_IMAGES)) {
      const mediaType = IMAGE_TYPES[path.extname(file).toLowerCase()];
      try {
        if (!mediaType || fs.statSync(file).size > MAX_IMAGE_BYTES) {
          skipped.push(path.basename(file));
          continue;
        }
        images.push({ name: path.basename(file), mediaType, data: fs.readFileSync(file).toString('base64') });
      } catch {
        skipped.push(path.basename(file));
      }
    }
    return { images, skipped };
  });

  // 입력창에 경로를 넣기 위해 파일이나 폴더를 고른다.
  ipcMain.handle('file:pickPaths', async (_e, { directory, startPath } = {}) => {
    const picked = await dialog.showOpenDialog(win, {
      title: directory ? '폴더 선택' : '파일 선택',
      defaultPath: isDirectory(startPath) ? startPath : undefined,
      properties: directory ? ['openDirectory'] : ['openFile', 'multiSelections'],
    });
    return picked.canceled ? [] : picked.filePaths;
  });

  // 앱을 켰을 때 바로 보여 줄 한도 사용률. 지금은 Codex만 기록 파일에서 읽을 수 있다.
  ipcMain.handle('usage:initial', (_e, agentId) => {
    const result = {};
    const agent = config.agents.find((a) => a.id === agentId);
    try {
      const codex = history.kinds.codex.latestLimits((agent && agent.home) || '');
      if (codex) result.codex = codex;
    } catch {
      // 읽지 못하면 비워 둔다
    }
    return result;
  });

  // 한도 사용률을 지금 값으로 받아 온다.
  // Claude는 가장 작은 요청 한 번으로(값이 없거나 오래됐을 때만 화면이 부른다), Codex는 요청을 쓰지 않고 계정 정보로 묻는다.
  ipcMain.handle('usage:probe', async (_e, agentId) => {
    const agent = config.agents.find((a) => a.id === agentId);
    if (!agent || !agent.command) return null;
    if (agent.history === 'codex') {
      try {
        return await probeCodexLimits({ shell: config.shell, command: agent.command, extraEnv: accounts.envFor(agent) });
      } catch {
        return null;
      }
    }
    if (agent.history !== 'claude') return null;
    try {
      return await probeClaudeLimits({
        shell: config.shell,
        command: agent.command,
        cwd: path.join(app.getPath('userData'), 'usage-probe'),
        removeSession: (id) => history.kinds.claude.remove(id),
        extraEnv: accounts.envFor(agent),
      });
    } catch {
      return null;
    }
  });

  ipcMain.handle('history:subagents', (_e, { kind, id }) => (isResumeId(id) ? history.subagents(kind, id) : []));
  ipcMain.handle('history:subTranscript', (_e, { kind, id, ref }) =>
    isResumeId(id) && typeof ref === 'string' ? history.subTranscript(kind, id, ref) : [],
  );
  // 대화 내용의 앞쪽 한 쪽(위로 스크롤할 때 이어서 불러온다).
  ipcMain.handle('history:page', (_e, { kind, id, before }) =>
    transcriptPage(history.kinds[kind], id, Number.isInteger(before) ? before : undefined),
  );
  // 대화 중간(검색 결과의 위치)부터 한 쪽. 같은 호출로 아래쪽을 이어 읽는다.
  ipcMain.handle('history:pageAt', (_e, { kind, id, offset }) => {
    const empty = { items: [], before: 0, more: false, after: 0, moreAfter: false };
    const provider = history.kinds[kind];
    if (!provider || !provider.transcriptAt || !isResumeId(id) || !Number.isInteger(offset) || offset < 0) return empty;
    try {
      return provider.transcriptAt(id, offset);
    } catch {
      return empty;
    }
  });
  // 대화 안에서 찾기. 글자 그대로 찾으며(정규식 아님) 길이를 제한한다.
  ipcMain.handle('history:search', async (_e, { kind, id, query, tools }) => {
    const empty = { total: 0, results: [] };
    const provider = history.kinds[kind];
    const text = typeof query === 'string' ? query.trim().slice(0, 200) : '';
    if (!provider || !provider.search || !isResumeId(id) || text.length < 2) return empty;
    try {
      return await provider.search(id, text, Boolean(tools));
    } catch {
      return empty;
    }
  });
  ipcMain.handle('history:transcript', (_e, { kind, id }) => {
    try {
      return isResumeId(id) && history.kinds[kind] ? history.kinds[kind].transcript(id) : [];
    } catch {
      return [];
    }
  });

  ipcMain.handle('history:kinds', () => history.labels());
  ipcMain.handle('history:all', () => {
    const used = new Set(config.agents.map((agent) => agent.history).filter(Boolean));
    return [...used].flatMap((kind) => history.listAll(kind));
  });

  ipcMain.handle('git:overview', (_e, cwd) => gitOverview(cwd));
  ipcMain.handle('git:diff', (_e, { cwd, file, untracked }) => gitDiff(cwd, file, untracked));
  ipcMain.handle('checkpoint:list', (_e, cwd) => checkpoints.list(String(cwd || '')));
  ipcMain.handle('checkpoint:diff', (_e, { cwd, id, file }) => checkpoints.diff(String(cwd || ''), id, String(file || '')));
  ipcMain.handle('checkpoint:preview', (_e, { cwd, id }) =>
    busyIn(cwd) ? { error: '응답이 진행 중입니다.' } : checkpoints.preview(String(cwd || ''), id),
  );
  ipcMain.handle('checkpoint:restore', (_e, { cwd, id }) =>
    busyIn(cwd) ? { error: '응답이 진행 중입니다.' } : checkpoints.restore(String(cwd || ''), id),
  );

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
    backgroundColor: config.themeBar.bg,
    title: 'Agent Deck',
    icon: ICON_PATH,
    autoHideMenuBar: true,
    // Windows 기본 제목 표시줄을 숨기고 앱의 메뉴 줄을 창 맨 윗줄로 쓴다. 창 버튼만 그 위에 겹쳐 그린다.
    // macOS도 같은 방식이다. 신호등 버튼은 왼쪽에 남고, 메뉴 줄은 그 오른쪽부터 시작한다(CSS가 자리를 비운다).
    ...(process.platform === 'win32'
      ? { titleBarStyle: 'hidden', titleBarOverlay: { color: config.themeBar.color, symbolColor: config.themeBar.symbol, height: 32 } }
      : process.platform === 'darwin'
        ? { titleBarStyle: 'hidden', titleBarOverlay: true }
        : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  // 글자 크기: Ctrl + / Ctrl - 로 화면 전체를 확대·축소하고 Ctrl 0 으로 되돌린다. 다음 실행 때도 유지한다.
  const applyZoom = (zoom) => {
    config.zoom = clampZoom(zoom);
    win.webContents.setZoomFactor(config.zoom);
    saveConfig();
    send('zoom:changed', config.zoom);
  };
  win.webContents.on('did-finish-load', () => win.webContents.setZoomFactor(config.zoom));
  // 색상 테마: 색은 화면(CSS)이 정하고, 여기서는 이름과 창 테두리 색만 받아 저장한다.
  ipcMain.removeHandler('theme:set');
  ipcMain.handle('theme:set', (_e, { id, bar }) => {
    config.theme = cleanTheme(id);
    config.themeBar = cleanThemeBar(bar);
    saveConfig();
    if (process.platform === 'win32' && !win.isDestroyed()) {
      win.setTitleBarOverlay({ color: config.themeBar.color, symbolColor: config.themeBar.symbol, height: 32 });
    }
    if (!win.isDestroyed()) win.setBackgroundColor(config.themeBar.bg);
    return config.theme;
  });
  ipcMain.removeHandler('zoom:step');
  ipcMain.handle('zoom:step', (_e, step) => applyZoom(step === 0 ? 1 : config.zoom + (step > 0 ? 0.1 : -0.1)));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  // 창을 닫아도 앱은 끝내지 않는다. 진행 중인 응답과 에이전트끼리의 작업이 계속 돌고, 트레이 아이콘으로 다시 연다.
  win.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    win.hide();
    if (!config.trayHintShown) {
      config.trayHintShown = true;
      saveConfig();
      if (Notification.isSupported()) {
        new Notification({ title: 'Agent Deck', body: '창을 닫아도 계속 실행됩니다. 끝내려면 트레이 아이콘을 오른쪽 클릭해 종료를 누르세요.' }).show();
      }
    }
  });
  win.on('closed', () => {
    win = null;
  });
}

function showWindow() {
  // 화면이 없어졌으면(창이 숨겨지지 않고 내용만 닫힌 경우) 새로 만든다.
  if (win && (win.isDestroyed() || win.webContents.isDestroyed())) {
    if (!win.isDestroyed()) win.destroy();
    win = null;
  }
  if (!win) {
    createWindow();
    return;
  }
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function quitApp() {
  quitting = true;
  app.quit();
}

function createTray() {
  try {
    const image = nativeImage.createFromPath(path.join(__dirname, '..', 'assets', 'agent-deck.png')).resize({ width: 16, height: 16 });
    tray = new Tray(image);
    tray.setToolTip('Agent Deck');
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: '열기', click: showWindow },
        { type: 'separator' },
        { label: '종료', click: quitApp },
      ]),
    );
    tray.on('click', showWindow);
  } catch {
    // 트레이를 만들지 못하면(일부 환경) 창을 닫을 때 그냥 끝낸다
    quitting = true;
  }
}

app.setAppUserModelId(APP_ID);

// 창을 닫아도 앱이 남아 있으므로, 바로가기를 다시 누르면 새로 띄우지 않고 숨겨 둔 창을 보인다.
// (--user-data-dir을 따로 준 실행은 설정이 다르므로 별개의 앱으로 친다.)
const firstInstance = app.requestSingleInstanceLock();
if (!firstInstance) {
  app.quit();
} else {
  app.on('second-instance', () => showWindow());
}

// 시작 메뉴에 이 앱의 바로가기를 등록한다(설치 프로그램이 하는 일과 같다).
// Windows는 앱 ID가 같은 시작 메뉴 바로가기가 있어야 작업 표시줄 고정과 알림을 제대로 처리한다.
// exe로 실행할 때는 항상 현재 exe를 가리키게 갱신하고, 개발 실행에서는 바로가기가 없을 때만 만든다.
function registerStartMenuShortcut() {
  if (process.platform !== 'win32') return;
  try {
    const folder = path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs');
    const link = path.join(folder, 'Agent Deck.lnk');
    const exists = fs.existsSync(link);
    if (!app.isPackaged && exists) return;
    // 설치본이 따로 있으면 그 바로가기를 건드리지 않는다. 설치본이 아닌 exe(빌드 폴더의 것)가 바로가기를
    // 자기 쪽으로 돌려 놓으면, 업데이트를 설치한 뒤 설치 프로그램이 이 바로가기로 앱을 다시 띄울 때 예전 exe가 뜬다.
    const installed = path.join(process.env.LOCALAPPDATA || '', 'Programs', 'agent-deck', 'AgentDeck.exe');
    const isInstalledCopy = path.resolve(process.execPath).toLowerCase() === path.resolve(installed).toLowerCase();
    if (!isInstalledCopy && fs.existsSync(installed)) return;
    shell.writeShortcutLink(link, exists ? 'update' : 'create', {
      target: process.execPath,
      args: app.isPackaged ? '' : `"${app.getAppPath()}"`,
      cwd: app.isPackaged ? path.dirname(process.execPath) : app.getAppPath(),
      description: 'Agent Deck',
      icon: ICON_PATH,
      iconIndex: 0,
      appUserModelId: APP_ID,
    });
  } catch {
    // 바로가기를 만들지 못해도 앱 사용에는 지장이 없다
  }
}

app.whenReady().then(() => {
  if (!firstInstance) return; // 이미 떠 있는 앱이 창을 보인다
  registerStartMenuShortcut();
  config = loadConfig();
  accounts.sync(config.agents);
  shells.adoptLoginPath(config.shell); // macOS: Finder로 띄우면 PATH가 짧아 CLI를 못 찾는다
  saveConfig(); // 예전 형식에서 옮겨 온 내용을 바로 저장한다
  chatManager = createChatManager({
    shell: config.shell,
    tempDir: path.join(app.getPath('userData'), 'mcp'),
    nodePath: process.execPath,
    emit: (paneId, event) => dispatcher.onEvent(paneId, event),
  });
  dispatcher = createDispatcher({
    isDirectKind: (paneId) => chatManager.isDirect(paneId),
    interrupt: (paneId) => chatManager.interrupt(paneId),
    deliver: async (paneId, text, images) => {
      const pane = findPane(paneId);
      const agent = config.agents.find((a) => a.id === pane.agentId);
      if (pane.view !== 'chat' || !supportsChat(agent)) throw new Error('채팅 화면을 쓸 수 없는 칸입니다.');
      if (!isDirectory(pane.cwd)) throw new Error(`폴더가 없습니다: ${pane.cwd}`);
      return chatManager.ensure(pane, agent).send(text, images);
    },
    // 메시지를 보내기 전에 작업 폴더를 찍어 둔다(답변이 바꾼 파일을 보여 주고 되돌릴 수 있게).
    prepare: (paneId, item) => {
      const pane = config.panes.find((p) => p.id === paneId);
      if (!pane || !checkpoints) return null;
      const started = checkpoints.begin(pane.cwd, { paneId, agentId: pane.agentId, title: item.text }).catch(() => null);
      turnCheckpoints.set(paneId, { started, cwd: pane.cwd });
      return started;
    },
    hooks: {
      onStart: (...args) => collab.hooks.onStart(...args),
      onEnd: (...args) => {
        finishCheckpoint(args[0]);
        return collab.hooks.onEnd(...args);
      },
      onDropped: (...args) => collab.hooks.onDropped(...args),
      onEvent: (...args) => collab.hooks.onEvent(...args),
    },
    emit: (paneId, event) => {
      if (event.type === 'session') {
        // 새 대화의 ID가 정해지면 기록해 둔다(다음 실행 때 이어 열기 위해).
        const pane = config.panes.find((p) => p.id === paneId);
        if (pane && isResumeId(event.id)) {
          const known = config.ownConversations.includes(event.id);
          // 목록에서 골라 이어 연 대화가 아니라 이 앱에서 새로 시작한 대화만 '내 것'으로 기록한다.
          if (!pane.conversationId) rememberOwnConversation(event.id);
          if (pane.conversationId !== event.id || known !== config.ownConversations.includes(event.id)) {
            pane.conversationId = event.id;
            saveConfig();
          }
        }
      }
      send('chat:event', { paneId, event });
    },
  });
  checkpoints = createCheckpoints({ dir: path.join(app.getPath('userData'), 'checkpoints') });
  collab = createCollab({
    dispatcher,
    getConfig: () => config,
    emit: (paneId, event) => send('chat:event', { paneId, event }),
    askUser: (paneId, toolName, input) => chatManager.askUser(paneId, toolName, input),
    autoAllow: () => config.collabAuto === true,
    interrupt: (paneId) => chatManager.interrupt(paneId),
    isChatPane: (pane) => pane.view === 'chat' && supportsChat(config.agents.find((a) => a.id === pane.agentId)),
    hasChat: (paneId) => chatManager.has(paneId),
    resultDir: path.join(app.getPath('userData'), 'collab'),
    canChat: (agent) => supportsChat(agent),
    // Codex는 요청을 쓰지 않고 계정에 사용량을 물을 수 있다(자동으로 이어 가기 직전에 본다).
    probeUsage: (agent) => probeCodexLimits({ shell: config.shell, command: agent.command, extraEnv: accounts.envFor(agent) }),
    // 새 칸을 열고 화면에 알린다. 화면이 그 칸의 채팅을 열 때까지 부른 쪽이 기다린다.
    openPane: (agentId, cwd, mode, options = {}) => {
      try {
        const pane = addPane(agentId, cwd, mode);
        // 맡긴 작업의 새 칸은 가장 높은 모델로 연다.
        if (options.topModel) {
          const agent = config.agents.find((a) => a.id === agentId);
          pane.model = models.normalize(agent, models.top(agent));
          saveConfig();
        }
        send('config:changed', config);
        return pane.id;
      } catch {
        return null;
      }
    },
  });
  chatManager.setToolHandler((request) => collab.handleTool(request));
  registerIpc();
  createWindow();
  createTray();
});

// 끝낼 때: 띄워 둔 CLI를 모두 정리한다.
app.on('before-quit', () => {
  quitting = true;
  for (const paneId of [...ptys.keys()]) killPty(paneId);
  if (chatManager) chatManager.closeAll();
  if (tray) tray.destroy();
});
app.on('window-all-closed', () => {
  if (quitting) app.quit();
});
// macOS: 독 아이콘을 누르면 숨겨 둔 창을 다시 보인다.
app.on('activate', () => {
  if (app.isReady() && chatManager) showWindow();
});
