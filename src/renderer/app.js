/* global Terminal, FitAddon, deck, createChatView */
'use strict';

const IDLE_MS = 4000; // 출력이 이만큼 멈추면 "완료 또는 입력 대기"로 본다
const GIT_POLL_MS = 5000;
const HISTORY_POLL_MS = 15000;
const HISTORY_COLLAPSED = 8; // 에이전트마다 기본으로 보여 줄 대화 수

const $ = (sel) => document.querySelector(sel);
const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

const state = {
  config: null,
  panes: new Map(), // paneId -> 화면 쪽 칸 상태
  targets: new Set(), // 입력창에서 고른 칸
  focusedId: null, // 마지막으로 선택한 칸. 위쪽 제목과 Git 패널이 이 칸의 폴더를 따른다.
  pendingResume: new Map(), // 새로 만든 칸이 처음 실행될 때 이어 열 대화 ID
  historyKinds: [], // [{ id, label }] 대화 기록을 읽을 수 있는 CLI 종류
  modelCatalog: {}, // CLI 종류별 모델 목록 { claude: [{ id, label }], ... }
  tuningCatalog: {}, // CLI 종류별 추론 노력 단계 { claude: { efforts, byModel }, ... }
  modeCatalog: {}, // CLI 종류별 모드 목록 { claude: { modes: [{ id, label }], fallback }, ... }
  history: null, // 모든 폴더의 예전 대화 [{ kind, id, title, cwd, updatedAt }]. 아직 못 읽었으면 null
  expanded: new Set(), // 대화 목록을 모두 펼친 에이전트
  showAutomated: new Set(), // '다른 도구가 실행한 대화'를 펼친 에이전트
  openSubs: new Set(), // 왼쪽 목록에서 하위 에이전트를 펼쳐 둔 대화
  subView: null, // 하위 에이전트 대화를 보여 주는 채팅 화면
  harness: null, // hehehe 하네스 상태 { latest, installed: { global, claude }, outdated }
  collapsed: new Set(JSON.parse(localStorage.getItem('collapsedAgents') || '[]')), // 목록을 접어 둔 에이전트
  gitOpen: false,
  sideTab: localStorage.getItem('sideTab') === 'git' ? 'git' : 'changes',
  gitSnapshot: '',
  diff: null, // { cwd, file }
  attachments: [], // 입력창에 붙인 이미지 [{ name, mediaType, data(base64) }]
  usage: new Map(), // paneId -> 그 칸의 사용량(대화 크기, 한도, 비용)
  // 에이전트별로 마지막에 본 한도 사용률. 앱을 다시 켜도 보이도록 저장해 둔다.
  agentLimits: JSON.parse(localStorage.getItem('agentLimits') || '{}'),
};

// ---------- 공통 ----------

let toastTimer = null;
function toast(message, duration = 3000) {
  const node = $('#toast');
  node.textContent = message;
  node.classList.remove('hidden');
  clearTimeout(toastTimer);
  // duration이 0이면 다음 안내가 올 때까지 남겨 둔다(진행 중 표시).
  if (duration > 0) toastTimer = setTimeout(() => node.classList.add('hidden'), duration);
}

function hideToast() {
  clearTimeout(toastTimer);
  $('#toast').classList.add('hidden');
}

// ---------- hehehe 하네스 ----------

const HARNESS_SCOPES = { global: 'Codex 전역', claude: 'Claude Code' };

// 하네스 상태를 읽는다. announce가 참이면 새 버전이 있을 때 토스트로 알린다.
async function refreshHarness(announce) {
  try {
    state.harness = await deck.harnessStatus();
  } catch {
    return;
  }
  if (!announce || !state.harness.outdated.length) return;
  const where = state.harness.outdated
    .map((scope) => `${HARNESS_SCOPES[scope]} ${state.harness.installed[scope]}`)
    .join(', ');
  toast(`hehehe 하네스 새 버전 ${state.harness.latest}이 있습니다 (설치됨: ${where}).\n위쪽 메뉴의 에이전트 → hehehe 하네스에서 업데이트할 수 있습니다.`, 9000);
}

// 하네스가 어디에도 설치돼 있지 않으면 설치하는 곳을 한 번 알려 준다(처음 쓰는 사람용).
// 새 버전 알림은 설치된 것이 있을 때만 뜨므로, 아예 없는 경우에는 이 안내가 없으면 존재를 알 수 없다.
function hintHarnessInstall() {
  if (!state.harness || localStorage.getItem('harnessHint') === '1') return;
  if (Object.keys(HARNESS_SCOPES).some((scope) => state.harness.installed[scope])) return;
  localStorage.setItem('harnessHint', '1');
  toast('hehehe 하네스가 설치되어 있지 않습니다.\n위쪽 메뉴의 에이전트 → hehehe 하네스 설치에서 설치할 수 있습니다.', 12000);
}

async function installHarness(scope) {
  const label = HARNESS_SCOPES[scope];
  toast(`hehehe 하네스를 ${label}에 설치하고 있습니다… (1분쯤 걸릴 수 있습니다)`, 0);
  try {
    const done = await deck.harnessInstall(scope);
    if (done.ok) {
      toast(
        done.from && done.from !== done.to
          ? `hehehe 하네스(${label}) 업데이트: ${done.from} → ${done.to}`
          : `hehehe 하네스(${label}) ${done.to} 설치를 마쳤습니다.`,
        7000,
      );
    } else {
      toast(`hehehe 하네스(${label}) 설치에 실패했습니다.\n${done.detail}`, 12000);
    }
  } catch (error) {
    toast(`hehehe 하네스(${label}) 설치에 실패했습니다.\n${errorText(error)}`, 12000);
  }
  refreshHarness(false);
}

// CLI 자동 업데이트를 돌리고 결과를 알린다. 칸을 띄우기 전에 부른다.
async function runUpdates(force) {
  const off = deck.onUpdateStatus((text) => toast(text, 0));
  let outcome = { skipped: true, results: [] };
  try {
    outcome = await deck.runUpdates({ force });
  } catch {
    // 업데이트 확인 실패는 앱 사용을 막지 않는다
  }
  off();
  hideToast();
  const lines = outcome.results.map((item) => {
    const what = item.kind === 'harness' ? item.name : `${item.name} CLI`;
    return item.updated
      ? `${what} 업데이트: ${item.from} → ${item.to}`
      : `${what} 업데이트 실패 (${item.from} → ${item.to}): ${item.error}`;
  });
  if (lines.length) toast(lines.join('\n'), 8000);
  else if (force) toast('모든 CLI와 hehehe 하네스가 최신 버전입니다.');
  if (!outcome.skipped) refreshHarness(false);
  return outcome;
}

// 앱 본체에서 넘어온 오류 문구에서 내부 호출 이름("Error invoking remote method ...")을 떼어 낸다.
function errorText(error) {
  return String((error && error.message) || error || '')
    .replace(/^Error invoking remote method '[^']*':\s*/, '')
    .replace(/^Error:\s*/, '');
}

// 그 대화가 그 에이전트의 것인지: 기록 종류와 계정(설정 폴더)이 모두 같아야 한다.
function ownedBy(item, agent) {
  return Boolean(agent) && item.kind === agent.history && (item.home || '') === (agent.home || '');
}

function samePath(a, b) {
  const clean = (p) =>
    String(p ?? '')
      .replace(/\//g, '\\')
      .replace(/\\+$/, '')
      .toLowerCase();
  return clean(a) === clean(b);
}

function baseName(dir) {
  const parts = String(dir ?? '')
    .split(/[\\/]/)
    .filter(Boolean);
  return parts.length ? parts[parts.length - 1] : '';
}

function agentOf(agentId) {
  return (
    state.config.agents.find((a) => a.id === agentId) || {
      id: agentId,
      name: '(삭제됨)',
      color: '#8b93a1',
      history: '',
      resumeCommand: '',
    }
  );
}

// 설정에 저장된 칸 정보({ id, agentId, cwd, conversationId })
function entryOf(paneId) {
  return state.config.panes.find((p) => p.id === paneId) || null;
}

// "Claude · hehehe"처럼 에이전트와 폴더로 칸을 부른다. 같은 이름이 여럿이면 번호를 붙인다.
function paneLabel(paneId) {
  const entry = entryOf(paneId);
  if (!entry) return '';
  const base = (p) => `${agentOf(p.agentId).name} · ${baseName(p.cwd)}`;
  const label = base(entry);
  const same = state.config.panes.filter((p) => base(p) === label);
  return same.length > 1 ? `${label} ${same.indexOf(entry) + 1}` : label;
}

function swatch(color) {
  const node = el('span', 'swatch');
  node.style.background = color;
  return node;
}

function relativeTime(ms) {
  const minutes = Math.round((Date.now() - ms) / 60000);
  if (minutes < 1) return '방금';
  if (minutes < 60) return `${minutes}분 전`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}시간 전`;
  const days = Math.round(hours / 24);
  if (days < 30) return `${days}일 전`;
  return new Date(ms).toLocaleDateString('ko-KR');
}

// 설정이 바뀌면(칸 추가·삭제, 폴더 변경, 에이전트 수정) 화면을 새 설정에 맞춘다.
function applyConfig(config) {
  state.config = config;
  syncPanes();
  renderAgents();
  renderTargets();
  renderFocus();
}

// ---------- 작은 메뉴 ----------

function closeMenu() {
  $('#menu').classList.add('hidden');
  for (const button of document.querySelectorAll('.menubar-item.open')) {
    if (button.dataset.menu !== 'usage') button.classList.remove('open');
  }
}

// items: [{ label, sub, onClick }] 또는 구분선을 뜻하는 null. onClick이 없으면 정보만 보여 주는 줄이다.
// ---------- 색상 테마 ----------
// 색 자체는 styles.css의 :root[data-theme]가 정한다. 여기서는 이름을 고르고 저장한다.
const THEMES = [
  { id: '', label: '그래파이트' },
  { id: 'midnight', label: '미드나이트' },
  { id: 'forest', label: '포레스트' },
  { id: 'plum', label: '플럼' },
  { id: 'mocha', label: '모카' },
  { id: 'nord', label: '노드' },
  { id: 'light', label: '라이트' },
];

const cssColor = (name) => {
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return /^#[0-9a-f]{6}$/i.test(value) ? value : '';
};

function termTheme() {
  const background = cssColor('--deep') || '#111111';
  const foreground = cssColor('--text') || '#e6e6e6';
  return { background, foreground, cursor: foreground, selectionBackground: cssColor('--line-strong') || undefined };
}

// save: 고른 테마를 설정에 남기고 창 테두리(제목 줄·창 버튼) 색도 맞춘다.
function applyTheme(id, save) {
  const theme = THEMES.find((item) => item.id === id) || THEMES[0];
  if (theme.id) document.documentElement.dataset.theme = theme.id;
  else delete document.documentElement.dataset.theme;
  const light = theme.id === 'light';
  $('#hljs-dark').disabled = light;
  $('#hljs-light').disabled = !light;
  for (const pane of state.panes.values()) if (pane.term) pane.term.options.theme = termTheme();
  redrawMermaid();
  if (save) {
    deck
      .setTheme({ id: theme.id, bar: { bg: cssColor('--bg'), color: cssColor('--panel'), symbol: cssColor('--muted') } })
      .then((saved) => {
        if (state.config) state.config.theme = saved;
      })
      .catch((error) => toast(errorText(error)));
  }
}

function showThemes(anchor) {
  const current = document.documentElement.dataset.theme || '';
  showMenu(
    anchor,
    THEMES.map((theme) => ({
      label: `${theme.id === current ? '●' : '○'}  ${theme.label}`,
      swatch: theme.id,
      onClick: () => applyTheme(theme.id, true),
    })),
  );
}

function showMenu(anchor, items) {
  const menu = $('#menu');
  menu.replaceChildren();
  for (const item of items) {
    if (!item) {
      menu.append(el('div', 'menu-sep'));
      continue;
    }
    const button = el('button', `menu-item ${item.onClick ? '' : 'plain'}`);
    const text = el('div', 'menu-text');
    text.append(el('div', '', item.label));
    if (item.sub) {
      const sub = el('div', 'menu-sub', item.sub);
      sub.style.whiteSpace = 'pre-line';
      text.append(sub);
    }
    button.append(text);
    if (item.swatch !== undefined) {
      // 테마의 바탕색과 강조색을 반씩 보여 준다(그 테마의 변수를 견본 안에서만 적용한다).
      const swatch = el('span', 'theme-swatch');
      if (item.swatch) swatch.dataset.theme = item.swatch;
      swatch.dataset.swatch = '1';
      button.prepend(swatch);
    }
    if (item.key) button.append(el('span', 'menu-key', item.key));
    button.addEventListener('click', (e) => {
      if (!item.onClick) {
        e.stopPropagation(); // 정보 줄은 눌러도 메뉴를 닫지 않는다
        return;
      }
      closeMenu();
      item.onClick();
    });
    menu.append(button);
  }
  menu.classList.remove('hidden');
  const rect = anchor.getBoundingClientRect();
  const width = menu.offsetWidth;
  const height = menu.offsetHeight;
  menu.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - width - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(rect.bottom + 4, window.innerHeight - height - 8))}px`;
}

// ---------- 에이전틱 검토 ----------

// 버튼 옆 화살표에서 고르는 값: 반복(통과할 때까지 / 한 번만)과 검증하는 칸의 권한.
function reviewOptions() {
  let saved = {};
  try {
    saved = JSON.parse(localStorage.getItem('reviewOptions') || '{}') || {};
  } catch {
    saved = {};
  }
  return { loop: saved.loop !== false, permission: ['write', 'read', 'full'].includes(saved.permission) ? saved.permission : 'write' };
}

function showReviewOptions(anchor) {
  const now = reviewOptions();
  const pick = (patch) => () => localStorage.setItem('reviewOptions', JSON.stringify({ ...reviewOptions(), ...patch }));
  const mark = (on, label) => `${on ? '●' : '○'} ${label}`;
  showMenu(anchor, [
    { label: mark(now.loop, '통과할 때까지 (최대 3번)'), onClick: pick({ loop: true }) },
    { label: mark(!now.loop, '한 번만'), onClick: pick({ loop: false }) },
    null,
    { label: mark(now.permission === 'write', '폴더 안 수정'), onClick: pick({ permission: 'write' }) },
    { label: mark(now.permission === 'read', '읽기 전용'), onClick: pick({ permission: 'read' }) },
    { label: mark(now.permission === 'full', '전체 허용'), onClick: pick({ permission: 'full' }) },
  ]);
}

// 지시서의 검토를 시작한다. 반대쪽 에이전트의 새 칸이 열리고, 결과는 이 칸의 대화로 돌아온다.
async function startReview(pane, file, anchor, extra = {}) {
  let result;
  try {
    result = await deck.startReview({ paneId: pane.id, file, ...reviewOptions(), ...extra });
  } catch (error) {
    result = { error: errorText(error) };
  }
  if (!result) return;
  if (result.overLimit) {
    if (deck.confirm(`${result.agent}의 사용량이 ${result.overLimit}%입니다. 그래도 시작할까요?`)) startReview(pane, file, anchor, { ...extra, force: true });
    return;
  }
  if (result.choose) {
    showMenu(
      anchor,
      result.choose.map((agent) => ({ label: agent.name, onClick: () => startReview(pane, file, anchor, { ...extra, reviewerAgentId: agent.id }) })),
    );
    return;
  }
  if (result.error) toast(result.error, 2500);
}

// ---------- 터미널 칸 ----------

// 칸 머리글의 버튼: 글자 대신 아이콘으로 두고, 무엇인지는 커서를 올리면 뜬다.
const HEAD_ICONS = {
  handoff: '<path d="M2.5 8h9.5"/><path d="M8.5 4.5 12 8l-3.5 3.5"/>',
  resume: '<path d="M3.2 8a4.8 4.8 0 1 0 1.5-3.5"/><path d="M3 3v3h3"/><path d="M8 5.5V8l1.8 1.2"/>',
  carry: '<path d="M3 4h10M3 8h5.5M3 12h3.5"/><path d="M11.5 9.5v4M9.5 11.5h4"/>',
  restart: '<path d="M8 3v10M3 8h10"/>',
  terminal: '<rect x="2" y="3" width="12" height="10" rx="2"/><path d="M5 6.5 7 8 5 9.5"/><path d="M8.5 10H11"/>',
  chat: '<path d="M3 4h10v7H7.5L4.5 13.5V11H3z"/>',
};

function headButton(iconName, label) {
  const button = el('button', 'btn ghost small pane-icon');
  button.setAttribute('aria-label', label);
  button.innerHTML =
    '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.4" ' +
    `stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${HEAD_ICONS[iconName]}</svg>`;
  return button;
}

function createPane(paneId) {
  const entry = entryOf(paneId);
  const isChat = entry.view === 'chat';
  const root = el('div', `pane ${isChat ? 'chat-pane' : 'term-pane'}`);

  const head = el('div', 'pane-head');
  const name = el('span', 'pane-name');
  const folder = el('button', 'pane-folder');
  const modeSelect = el('select', 'pane-mode hidden');
  modeSelect.setAttribute('aria-label', '모드');
  const modelSelect = el('select', 'pane-mode pane-model hidden');
  modelSelect.setAttribute('aria-label', '모델');
  const effortSelect = el('select', 'pane-mode pane-effort hidden');
  const fastToggle = el('button', 'pane-fast hidden', '⚡');
  fastToggle.type = 'button';
  const status = el('span', 'pane-state', '');
  const usageChip = el('button', 'pane-usage hidden');
  usageChip.setAttribute('aria-label', '사용량');
  attachUsageHover(usageChip, entry.agentId, paneId);
  const handoff = headButton('handoff', '넘기기');
  handoff.title = isChat
    ? '마지막 질문과 답변(또는 드래그해 선택한 부분)을 다른 칸에 넘깁니다'
    : '터미널에서 드래그해 선택한 내용을 다른 칸에 넘깁니다 (선택이 안 되면 Shift+드래그)';
  const convTitle = el('span', 'pane-conv');
  const resume = headButton('resume', '이어 열기');
  resume.title = '이 폴더의 가장 최근 대화를 이어서 엽니다';
  const carry = headButton('carry', '요약해 새 대화');
  carry.classList.add('hidden');
  carry.title = '이 대화의 내용을 넘겨 새 대화에서 요약하고 이어갑니다 (대화가 길어져 느려졌을 때)';
  const restart = headButton('restart', '새 대화');
  restart.title = '새 대화를 시작합니다';
  const subButton = el('button', 'btn ghost small hidden', '하위 에이전트');
  subButton.title = '이 대화가 띄운 하위 에이전트의 대화를 봅니다';
  const viewToggle = headButton(isChat ? 'terminal' : 'chat', isChat ? '터미널' : '채팅');
  viewToggle.title = isChat
    ? '같은 대화를 CLI 터미널 화면으로 엽니다 (슬래시 명령 등 터미널 전용 기능이 필요할 때)'
    : '같은 대화를 채팅 화면으로 엽니다';
  const close = el('button', 'pane-close', '×');
  close.title = '이 대화(탭) 닫기';
  // 머리글은 두 줄이다. 윗줄: 이 섹션에 열린 대화들의 탭과 ＋(새 대화). 아랫줄: 설정 칩(폴더·모델·권한)과 상태·버튼.
  const tabStrip = el('div', 'pane-tabs');
  const bar = el('div', 'pane-bar');
  const tools = el('div', 'pane-tools');
  const meta = el('div', 'pane-meta');
  meta.append(folder, modelSelect, effortSelect, fastToggle, modeSelect);
  const actions = el('div', 'pane-actions');
  tools.append(status, usageChip, actions);
  bar.append(meta, tools);
  // 채팅의 새 대화는 탭 줄의 ＋로 연다. 터미널 칸은 CLI가 끝났을 때 다시 띄울 버튼이 필요해서 남긴다.
  if (isChat) actions.append(handoff, resume, viewToggle, close);
  else actions.append(handoff, resume, restart, viewToggle, close);
  // 이 대화가 띄운 하위 에이전트를 대화 위쪽 줄에 늘 보여 준다.
  const subStrip = el('div', 'sub-strip hidden');
  head.append(tabStrip, bar);

  const pane = {
    id: paneId,
    view: entry.view,
    root,
    name,
    tabStrip,
    folder,
    modeSelect,
    modelSelect,
    effortSelect,
    fastToggle,
    viewToggle,
    subButton,
    subStrip,
    subTabs: [], // 탭으로 열어 둔 하위 에이전트 { key, sub, view }
    activeSub: null, // 지금 보이는 하위 에이전트 탭(없으면 원래 대화)
    subs: [], // 이 대화가 띄운 하위 에이전트
    usageChip,
    status,
    resumeButton: resume,
    carryButton: carry,
    convTitle,
    chat: null, // 채팅 화면일 때
    term: null, // 터미널 화면일 때
    fit: null,
    termHost: null,
    grow: 1,
    opened: false,
    started: false,
    startedAt: 0,
    knownIds: null, // 실행 시점에 이미 있던 대화 ID들. 새로 생긴 대화를 알아볼 때 쓴다.
    busy: false,
    queue: [], // (대기열은 main에 있다. 예전 시험 스크립트와의 호환을 위해 빈 배열만 둔다)
    waitingTasks: new Set(), // 다른 에이전트에게 넘기고 결과를 기다리는 작업
    heldTasks: new Set(), // 그중 사용량 때문에 멈춰 있는 것
    attention: false,
    idleTimer: null,
    observer: null,
  };

  if (isChat) {
    pane.chat = createChatView({
      onPermission: (requestId, allow) => deck.answerPermission({ requestId, allow }),
      onAlwaysAllow: () => setCollabAuto(true),
      onInterrupt: () => deck.interruptChat(paneId),
      // 위로 스크롤하면 대화의 앞부분을 이어서 불러온다.
      onLoadEarlier: (before) => {
        const entry = entryOf(paneId);
        const agent = entry ? agentOf(entry.agentId) : null;
        if (!entry || !entry.conversationId || !agent || !agent.history) return null;
        return deck.transcriptPage({ kind: agent.history, id: entry.conversationId, before });
      },
      // 검색으로 대화 중간에 들어갔을 때 아래쪽을 이어서 불러온다.
      onLoadLater: (after) => {
        const entry = entryOf(paneId);
        const agent = entry ? agentOf(entry.agentId) : null;
        if (!entry || !entry.conversationId || !agent || !agent.history) return null;
        return deck.transcriptAt({ kind: agent.history, id: entry.conversationId, offset: after });
      },
      onLatest: () => showLatest(pane),
      onCheckPaths: (paths) => deck.checkPaths({ paneId, paths }),
      onCopyLink: async (text) => {
        await deck.writeClipboard(text);
        toast('복사했습니다.', 1200);
      },
      onOpenUrl: async (url) => {
        const result = await deck.openLink(url);
        if (!result || !result.ok) toast('열 수 없는 주소입니다.', 2000);
      },
      onOpenPath: async (target, reveal) => {
        const result = await deck.openPath({ paneId, path: target, reveal });
        if (!result || !result.ok) toast('파일을 찾을 수 없습니다.', 2000);
      },
      onPathMenu: (anchor, target, full) =>
        showMenu(anchor, [
          {
            label: '폴더에서 보기',
            onClick: async () => {
              const result = await deck.openPath({ paneId, path: target, reveal: true });
              if (!result || !result.ok) toast('파일을 찾을 수 없습니다.', 2000);
            },
          },
          { label: '에이전틱 검토', onClick: () => startReview(pane, full, anchor) },
        ]),
      onReview: (file, anchor, choose) => (choose ? showReviewOptions(anchor) : startReview(pane, file, anchor)),
      onChanges: (id) => showChangeEntry(id),
      onOpenSubagent: (toolUseId, input) => openSubagentByTool(pane, toolUseId, input),
    });
    root.append(head, subStrip, buildPaneSearch(pane), pane.chat.root);
  } else {
    // 여백은 바깥 상자에 두고, 터미널 크기는 여백 없는 안쪽 상자 기준으로 맞춘다.
    const termBox = el('div', 'pane-term');
    const termHost = el('div', 'pane-term-inner');
    termBox.append(termHost);
    root.append(head, termBox);

    const term = new Terminal({
      fontFamily: "'Cascadia Mono', Consolas, 'Malgun Gothic', monospace",
      fontSize: 13,
      scrollback: 5000,
      cursorBlink: true,
      allowProposedApi: true,
      theme: termTheme(),
    });
    const fit = new FitAddon.FitAddon();
    term.loadAddon(fit);
    pane.term = term;
    pane.fit = fit;
    pane.termHost = termHost;

    term.attachCustomKeyEventHandler((e) => {
      if (e.type !== 'keydown' || !e.ctrlKey) return true;
      const key = e.key.toLowerCase();
      if (key === 'c' && term.hasSelection()) {
        deck.writeClipboard(term.getSelection());
        term.clearSelection();
        e.preventDefault();
        return false;
      }
      if (key === 'v') return false; // 브라우저 기본 붙여넣기에 맡긴다
      return true;
    });

    term.onData((data) => {
      deck.writePty({ paneId, data });
      if (data === '\r') markBusy(pane); // 붙여넣기 안의 줄바꿈은 제외하고 Enter만
    });
    term.onResize(({ cols, rows }) => {
      deck.resizePty({ paneId, cols, rows });
    });

    let timer = 0;
    pane.observer = new ResizeObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(() => fitPane(pane), 30);
    });
    termHost.addEventListener('focusin', () => setFocus(paneId));
  }

  // 맨 아래로 내리는 버튼. 칸에 마우스를 올렸고, 맨 아래가 아닐 때만 보인다.
  const toBottom = el('button', 'pane-bottom');
  toBottom.type = 'button';
  toBottom.innerHTML =
    '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 3v9M4 8.5l4 4 4-4"/></svg>';
  root.append(toBottom);
  if (pane.chat) {
    const view = pane.chat.root;
    // 검색으로 대화 중간에 들어가 있으면, 이 버튼이 최신 내용으로 돌아가는 길이다.
    const sync = () =>
      toBottom.classList.toggle('away', pane.chat.isDetached() || view.scrollHeight - view.scrollTop - view.clientHeight > 80);
    view.addEventListener('scroll', sync, { passive: true });
    pane.syncBottom = sync;
    toBottom.addEventListener('click', () => {
      if (pane.chat.isDetached()) showLatest(pane);
      else view.scrollTo({ top: view.scrollHeight, behavior: 'smooth' });
    });
  } else {
    const sync = () => {
      const buffer = pane.term.buffer.active;
      toBottom.classList.toggle('away', buffer.viewportY < buffer.baseY);
    };
    pane.term.onScroll(sync);
    pane.term.onWriteParsed(sync);
    pane.termHost.addEventListener('wheel', () => setTimeout(sync, 50), { passive: true });
    toBottom.addEventListener('click', () => {
      pane.term.scrollToBottom();
      sync();
    });
  }

  root.addEventListener('mousedown', () => setFocus(paneId));
  folder.addEventListener('click', (e) => {
    e.stopPropagation();
    changeFolder(pane, folder);
  });
  modeSelect.addEventListener('change', () => changeMode(pane, modeSelect.value));
  modelSelect.addEventListener('change', () => changeModel(pane, modelSelect.value));
  effortSelect.addEventListener('change', () => changeTuning(pane, { effort: effortSelect.value }));
  fastToggle.addEventListener('click', (e) => {
    e.stopPropagation();
    changeTuning(pane, { fast: !fastToggle.classList.contains('on') });
  });

  handoff.addEventListener('click', () => {
    const selected = isChat ? pane.chat.selectionText().trim() : pane.term.getSelection().trim();
    const picked = selected || (isChat ? pane.chat.lastAssistantText().trim() : '');
    if (!picked) {
      toast(
        isChat
          ? '넘길 답변이 아직 없습니다.'
          : '먼저 터미널에서 넘길 내용을 드래그해 선택하세요. (안 되면 Shift+드래그)',
      );
      return;
    }
    const others = state.config.panes.filter((p) => p.id !== paneId).map((p) => p.id);
    if (!others.length) {
      toast('넘길 다른 칸이 없습니다. 왼쪽에서 ＋로 칸을 추가하세요.');
      return;
    }
    state.targets = new Set(others);
    renderTargets();
    // 무엇을 해 달라고 정해 두지 않는다. 앞선 대화의 맥락만 넘기고, 요청은 사용자가 이어서 적는다.
    const name = agentOf(entryOf(paneId).agentId).name;
    const asked = !selected && isChat ? pane.chat.lastUserText().trim() : '';
    const context = asked
      ? `[${name}와 나눈 대화]\n\n나: ${asked}\n\n${name}: ${picked}`
      : `[${name}와 나눈 대화에서]\n\n${picked}`;
    fillPrompt(`${context}\n\n-----\n\n`);
    toast('입력창에 채웠습니다. 이어서 요청을 적어 보내세요.');
  });

  subButton.addEventListener('click', (e) => {
    e.stopPropagation();
    showMenu(
      subButton,
      [...pane.subs].reverse().map((sub) => ({
        label: sub.title,
        sub: [sub.type, sub.finished ? relativeTime(sub.updatedAt) : '진행 중'].filter(Boolean).join(' · '),
        onClick: () => openSubagent(pane, sub),
      })),
    );
  });
  enablePaneDrag(pane, head);
  restart.addEventListener('click', () => startPane(pane));
  resume.addEventListener('click', () => startPane(pane, { resumeLatest: true }));
  carry.addEventListener('click', () => carryOver(pane));

  viewToggle.addEventListener('click', async () => {
    if (pane.busy && !deck.confirm('응답이 진행 중입니다. 중단하고 화면을 바꿀까요?')) return;
    try {
      // 설정의 보기 방식이 바뀌면 화면 정리 단계에서 이 칸을 새로 만들고 같은 대화를 이어 연다.
      applyConfig(await deck.setPaneView({ paneId, view: isChat ? 'terminal' : 'chat' }));
    } catch (error) {
      toast(errorText(error));
    }
  });

  close.addEventListener('click', async () => {
    if (!deck.confirm(`"${paneLabel(paneId)}" 칸을 닫을까요?\n진행 중인 작업은 중단됩니다. 대화 기록은 남습니다.`)) return;
    applyConfig(await deck.removePane(paneId));
  });

  return pane;
}

function disposePane(pane) {
  clearTimeout(pane.idleTimer);
  if (pane.observer) pane.observer.disconnect();
  if (pane.term) pane.term.dispose();
  pane.root.remove();
}

function makeDivider(left, right) {
  const divider = el('div', 'divider');
  divider.addEventListener('mousedown', (down) => {
    down.preventDefault();
    divider.classList.add('dragging');
    const onMove = (move) => {
      const a = left.root.getBoundingClientRect();
      const b = right.root.getBoundingClientRect();
      const total = a.width + b.width;
      const sum = left.grow + right.grow;
      const ratio = Math.min(0.85, Math.max(0.15, (move.clientX - a.left) / total));
      left.grow = sum * ratio;
      right.grow = sum * (1 - ratio);
      left.root.style.flex = `${left.grow} 1 0`;
      right.root.style.flex = `${right.grow} 1 0`;
    };
    const onUp = () => {
      divider.classList.remove('dragging');
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  });
  return divider;
}

// 칸의 머리글을 끌어 다른 칸 위에 놓으면 자리를 옮긴다. 놓는 칸의 왼쪽 절반이면 그 앞, 오른쪽 절반이면 그 뒤.
function enablePaneDrag(pane, head) {
  head.addEventListener('mousedown', (down) => {
    if (down.button !== 0 || down.target.closest('button, select, input, a')) return;
    let dragging = false;
    let drop = null; // { id, after }
    const clear = () => {
      for (const other of state.panes.values()) other.root.classList.remove('drop-before', 'drop-after', 'drag-source');
    };
    const onMove = (move) => {
      if (!dragging) {
        if (Math.hypot(move.clientX - down.clientX, move.clientY - down.clientY) < 8) return;
        dragging = true;
        document.body.classList.add('pane-dragging');
      }
      clear();
      pane.root.classList.add('drag-source');
      drop = null;
      for (const [id, other] of state.panes) {
        if (id === pane.id) continue;
        const rect = other.root.getBoundingClientRect();
        if (move.clientX < rect.left || move.clientX > rect.right || move.clientY < rect.top || move.clientY > rect.bottom) continue;
        drop = { id, after: move.clientX > rect.left + rect.width / 2 };
        other.root.classList.add(drop.after ? 'drop-after' : 'drop-before');
      }
    };
    const onUp = async () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      document.body.classList.remove('pane-dragging');
      clear();
      if (!dragging || !drop) return;
      const order = state.config.panes.map((p) => p.id).filter((id) => id !== pane.id);
      const index = order.indexOf(drop.id) + (drop.after ? 1 : 0);
      try {
        applyConfig(await deck.movePane({ paneId: pane.id, beforeId: order[index] || null }));
      } catch (error) {
        toast(errorText(error));
      }
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  });
}

// 윗줄과 아랫줄의 높이 비율. 줄 사이 선을 끌어 바꾼다.
const paneLineGrow = [1, 1];

function makeLineDivider(top, bottom) {
  const divider = el('div', 'divider line-divider');
  divider.addEventListener('mousedown', (down) => {
    down.preventDefault();
    divider.classList.add('dragging');
    const onMove = (move) => {
      const a = top.getBoundingClientRect();
      const b = bottom.getBoundingClientRect();
      const ratio = Math.min(0.8, Math.max(0.2, (move.clientY - a.top) / (a.height + b.height)));
      paneLineGrow[0] = 2 * ratio;
      paneLineGrow[1] = 2 * (1 - ratio);
      top.style.flex = `${paneLineGrow[0]} 1 0`;
      bottom.style.flex = `${paneLineGrow[1]} 1 0`;
    };
    const onUp = () => {
      divider.classList.remove('dragging');
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  });
  return divider;
}

// 설정의 칸 목록에 화면을 맞춘다: 새 칸 생성, 없어진 칸 정리, 순서와 이름 갱신.
// ---------- 섹션과 탭 ----------
// 같은 group의 칸들은 화면의 한 자리(섹션)를 나눠 쓰고, 그중 하나만 보인다. 나머지는 탭으로 남아 뒤에서 계속 돈다.
const activeTabs = new Map(Object.entries(JSON.parse(localStorage.getItem('activeTabs') || '{}')));
const groupKey = (entry) => entry.group || entry.id;

function sections() {
  const list = [];
  const byKey = new Map();
  for (const entry of state.config.panes) {
    const key = groupKey(entry);
    let section = byKey.get(key);
    if (!section) {
      section = { key, members: [] };
      byKey.set(key, section);
      list.push(section);
    }
    section.members.push(entry);
  }
  for (const section of list) {
    // 선택한 칸이 있는 섹션은 그 칸을 보인다. 아니면 마지막으로 보던 탭.
    const focused = section.members.find((entry) => entry.id === state.focusedId);
    section.active = focused || section.members.find((entry) => entry.id === activeTabs.get(section.key)) || section.members[0];
    activeTabs.set(section.key, section.active.id);
  }
  for (const key of [...activeTabs.keys()]) if (!byKey.has(key)) activeTabs.delete(key);
  const saved = JSON.stringify(Object.fromEntries(activeTabs));
  if (saved !== localStorage.getItem('activeTabs')) localStorage.setItem('activeTabs', saved);
  return list;
}

function renderTabs(section) {
  const pane = state.panes.get(section.active.id);
  if (!pane) return;
  pane.tabStrip.replaceChildren();
  for (const entry of section.members) {
    const agent = agentOf(entry.agentId);
    const member = state.panes.get(entry.id);
    const subShown = member && member.activeSub;
    const tab = el('button', `pane-tab ${entry.id === section.active.id && !subShown ? 'active' : ''} ${member && member.busy ? 'working' : ''}`);
    tab.type = 'button';
    const dot = el('span', `pane-tab-dot ${member && member.busy ? 'busy' : member && member.attention ? 'attention' : ''}`);
    dot.style.background = agent.color;
    const title = conversationTitle(entry) || agent.name;
    const label = el('span', 'pane-tab-label', title);
    tab.title = `${agent.name} · ${title}`;
    const shut = el('span', 'pane-tab-close', '×');
    shut.title = '이 대화(탭) 닫기';
    shut.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (!deck.confirm(`"${paneLabel(entry.id)}" 대화를 닫을까요?\n진행 중인 작업은 중단됩니다. 대화 기록은 남습니다.`)) return;
      applyConfig(await deck.removePane(entry.id));
    });
    tab.append(dot, label, shut);
    tab.addEventListener('click', () => {
      if (member && member.activeSub) showSubTab(member, null);
      setFocus(entry.id);
    });
    pane.tabStrip.append(tab);
    // 이 대화에서 열어 둔 하위 에이전트 탭
    for (const sub of member ? member.subTabs : []) {
      const on = entry.id === section.active.id && member.activeSub === sub.key;
      const subTab = el('button', `pane-tab pane-tab-sub ${on ? 'active' : ''}`);
      subTab.type = 'button';
      const subDot = el('span', `pane-tab-dot ${sub.sub.finished ? '' : 'busy'}`);
      subDot.style.background = agent.color;
      subTab.title = [`하위 에이전트 · ${sub.sub.title}`, sub.sub.type, sub.sub.finished ? '끝남' : '진행 중'].filter(Boolean).join('\n');
      const subShut = el('span', 'pane-tab-close', '×');
      subShut.addEventListener('click', (e) => {
        e.stopPropagation();
        closeSubTab(member, sub.key);
      });
      subTab.append(el('span', 'pane-tab-arrow', '↳'), subDot, el('span', 'pane-tab-label', sub.sub.title), subShut);
      subTab.addEventListener('click', () => {
        setFocus(entry.id);
        showSubTab(member, sub.key);
      });
      pane.tabStrip.append(subTab);
    }
  }
  const add = el('button', 'pane-tab-add', '+');
  add.type = 'button';
  add.title = '이 섹션에 새 대화 열기';
  add.addEventListener('click', (e) => {
    e.stopPropagation(); // 창의 클릭 처리가 방금 연 메뉴를 닫지 않게
    newTab(pane, add);
  });
  pane.tabStrip.append(add);
}

// 지금 보이는 섹션들의 탭 줄만 다시 그린다(대화 이름이나 상태가 바뀌었을 때).
function refreshTabs() {
  if (!state.config) return;
  for (const section of sections()) renderTabs(section);
}

// ＋: 같은 섹션에 새 대화를 탭으로 연다. 진행하던 대화가 있으면 그 내용을 이어받을지 고른다.
function newTab(pane, anchor) {
  const entry = entryOf(pane.id);
  if (!entry) return;
  const agent = agentOf(entry.agentId);
  const open = () => openPane(entry.agentId, entry.cwd, null, { tabOf: entry.id, mode: entry.mode, model: entry.model });
  if (!(pane.chat && entry.conversationId && agent.history)) {
    open();
    return;
  }
  showMenu(anchor, [
    {
      label: '이어서 새 대화',
      sub: '지금 대화의 내용을 넘겨받아 새 탭에서 이어갑니다',
      onClick: async () => {
        const text = await carryText(pane);
        if (!text) return;
        const created = await open();
        // 새 탭의 채팅 화면이 준비되면 넘겨받을 내용을 첫 메시지로 보낸다.
        for (let i = 0; i < 50 && created && !(state.panes.get(created) && state.panes.get(created).chat); i += 1) {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        const target = created ? state.panes.get(created) : null;
        if (target && target.chat) sendToChat(target, text, []);
      },
    },
    { label: '빈 새 대화', onClick: open },
  ]);
}

function syncPanes() {
  const entries = state.config.panes;
  const wanted = new Set(entries.map((p) => p.id));
  for (const [id, pane] of [...state.panes]) {
    if (!wanted.has(id)) {
      disposePane(pane);
      state.panes.delete(id);
      state.targets.delete(id);
      state.pendingResume.delete(id);
      state.usage.delete(id);
    } else if (pane.view !== entryOf(id).view) {
      // 보기 방식(채팅 ↔ 터미널)이 바뀐 칸은 새로 만든다. 아래에서 같은 대화를 이어 연다.
      disposePane(pane);
      state.panes.delete(id);
    }
  }
  for (const entry of entries) {
    if (!state.panes.has(entry.id)) state.panes.set(entry.id, createPane(entry.id));
  }

  const row = $('#panes');
  const restores = [...state.panes.values()].filter((pane) => pane.chat).map((pane) => pane.chat.keepScroll());
  if (!wanted.has(state.focusedId)) state.focusedId = entries.length ? entries[0].id : null;
  // 화면의 자리는 섹션 단위다. 섹션마다 지금 보이는 탭의 칸만 놓고, 나머지 탭의 칸은 화면에서 떼어 둔다(뒤에서 계속 돈다).
  const shown = sections();
  const visible = new Set(shown.map((section) => section.active.id));
  for (const section of shown) {
    // 탭을 바꿔도 섹션의 너비가 그대로이게, 보이던 칸의 크기를 넘겨받는다.
    const active = state.panes.get(section.active.id);
    const before = section.members.map((entry) => state.panes.get(entry.id)).find((pane) => pane !== active && pane.root.isConnected);
    if (before && !active.root.isConnected) {
      active.grow = before.grow;
      active.root.style.flex = before.root.style.flex;
    }
  }
  row.replaceChildren();
  // 섹션이 셋 이상이면 두 줄로 나눈다(윗줄에 절반 올림). 옆으로만 늘어나면 칸이 너무 좁아진다.
  const perLine = shown.length >= 3 ? Math.ceil(shown.length / 2) : shown.length;
  let line = null;
  let previous = null;
  for (const [index, section] of shown.entries()) {
    const pane = state.panes.get(section.active.id);
    if (index % perLine === 0) {
      const next = el('div', 'pane-line');
      next.style.flex = `${paneLineGrow[row.children.length ? 1 : 0]} 1 0`;
      if (line) row.append(makeLineDivider(line, next));
      row.append(next);
      line = next;
      previous = null;
    }
    if (previous) line.append(makeDivider(previous, pane));
    line.append(pane.root);
    renderTabs(section);
    previous = pane;
  }
  for (const entry of entries) {
    const pane = state.panes.get(entry.id);
    const agent = agentOf(entry.agentId);
    pane.name.textContent = agent.name;
    pane.name.style.color = agent.color;
    pane.folder.textContent = baseName(entry.cwd) || entry.cwd;
    pane.folder.title = `${entry.cwd}\n클릭하면 이 칸의 작업 폴더를 바꿉니다`;
    if (pane.chat) pane.chat.setAgent(agent.name, agent.color, agent.icon);
    const chatCapable = Boolean(chatKind(agent));
    // 채팅 칸에는 '이어 열기' 대신 '요약해 새 대화'를 둔다(긴 대화를 그대로 이어 열면 압축에 오래 걸린다).
    pane.resumeButton.classList.toggle('hidden', Boolean(pane.chat) || !agent.resumeCommand);
    pane.carryButton.classList.toggle('hidden', !(pane.chat && agent.history));
    renderPaneTitle(pane);
    pane.viewToggle.classList.toggle('hidden', !chatCapable);
    renderModeSelect(pane, agent, entry);
    renderUsageChip(pane);
    // 터미널은 화면에 붙어 있을 때 처음 연다(뒤에 있는 탭은 보이게 될 때 연다).
    if (!pane.opened && visible.has(entry.id)) {
      if (pane.term) {
        pane.term.open(pane.termHost);
        pane.observer.observe(pane.termHost);
      }
      pane.opened = true;
    }
  }

  for (const restore of restores) restore();

  const has = entries.length > 0;
  $('#empty-state').classList.toggle('hidden', has);
  $('#composer').classList.toggle('hidden', !has);
  if (!wanted.has(state.focusedId)) state.focusedId = has ? entries[0].id : null;
  if (!state.targets.size && state.focusedId) state.targets.add(state.focusedId);
  for (const [id, pane] of state.panes) pane.root.classList.toggle('focused', id === state.focusedId);

  // 화면 갱신 주기에 맞추는 타이머는 창이 가려지거나 최소화되면 멈추므로 일반 타이머를 쓴다.
  setTimeout(settle, 30);
}

// 실행 명령의 첫 단어(예: "claude --model x" → claude). main의 modes.js와 같은 규칙이다.
function commandName(agent) {
  const first = String(agent.command || '')
    .trim()
    .split(/\s+/)[0];
  return first
    .split(/[\\/]/)
    .pop()
    .replace(/\.(exe|cmd|bat|ps1)$/i, '')
    .toLowerCase();
}

function modeFamily(agent) {
  const name = commandName(agent);
  // Codex 채팅은 명령 이름과 상관없이 허용 범위를 모드로 쓴다.
  if (!state.modeCatalog[name] && agent.history === 'codex') return 'codex';
  return state.modeCatalog[name] ? name : '';
}

// 채팅 화면으로 구동할 드라이버 종류(main의 chat/index.js chatKind와 같은 규칙). 없으면 터미널 화면만 가능.
function chatKind(agent) {
  if (!agent.command) return '';
  if (agent.history === 'claude' || agent.history === 'codex') return agent.history;
  return commandName(agent) === 'agy' ? 'agy' : '';
}

function loadModelCatalog() {
  deck
    .modelCatalog()
    .then((catalog) => {
      state.modelCatalog = catalog || {};
      for (const pane of state.panes.values()) {
        const entry = entryOf(pane.id);
        if (entry) renderModelSelect(pane, agentOf(entry.agentId), entry);
      }
    })
    .catch(() => {});
  deck
    .tuningCatalog()
    .then((catalog) => {
      state.tuningCatalog = catalog || {};
      for (const pane of state.panes.values()) {
        const entry = entryOf(pane.id);
        if (entry) renderTuning(pane, agentOf(entry.agentId), entry);
      }
    })
    .catch(() => {});
}

// 칸 머리글의 추론 노력 선택과 고속 모드 단추. 채팅 칸의 Claude·Codex에만 보인다.
const EFFORT_LABELS = { low: '낮음', medium: '보통', high: '높음', xhigh: '매우 높음', max: '최대', ultra: '울트라', persistent: '지속' };

function renderTuning(pane, agent, entry) {
  const family = modelFamily(agent);
  const info = pane.chat ? state.tuningCatalog[family] : null;
  pane.effortSelect.classList.toggle('hidden', !info);
  pane.fastToggle.classList.toggle('hidden', !info);
  if (!info) return;
  // CLI가 쓰는 말에 맞춘다: Codex는 추론, Claude는 노력.
  const word = family === 'codex' ? '추론' : '노력';
  pane.effortSelect.dataset.word = word;
  pane.effortSelect.title = `${word} 수준`;
  pane.effortSelect.setAttribute('aria-label', `${word} 수준`);
  const levels = (entry.model && info.byModel && info.byModel[entry.model]) || info.efforts || [];
  const list = ['', ...levels];
  if (entry.effort && !list.includes(entry.effort)) list.push(entry.effort);
  const wanted = `${word}:${list.join('|')}`;
  if (pane.effortSelect.dataset.levels !== wanted) {
    pane.effortSelect.replaceChildren(
      ...list.map((id) => {
        const option = el('option', '', id ? EFFORT_LABELS[id] || id : `기본 ${word}`);
        option.value = id;
        return option;
      }),
    );
    pane.effortSelect.dataset.levels = wanted;
  }
  pane.effortSelect.value = entry.effort || '';
  pane.fastToggle.classList.toggle('on', Boolean(entry.fast));
  pane.fastToggle.title = entry.fast ? '고속 모드 켜짐 (사용량이 더 듭니다)' : '고속 모드 꺼짐';
  pane.fastToggle.setAttribute('aria-label', '고속 모드');
  pane.fastToggle.setAttribute('aria-pressed', entry.fast ? 'true' : 'false');
}

// 추론 노력이나 고속 모드를 바꾼다. 다음 메시지부터 적용된다.
async function changeTuning(pane, change) {
  const before = entryOf(pane.id);
  if (!before) return;
  const previous = { effort: before.effort || '', fast: Boolean(before.fast) };
  try {
    state.config = await deck.setPaneTuning({ paneId: pane.id, ...change });
  } catch (error) {
    toast(errorText(error));
  }
  const entry = entryOf(pane.id);
  if (!entry) return;
  renderTuning(pane, agentOf(entry.agentId), entry);
  if (!pane.chat) return;
  if ((entry.effort || '') !== previous.effort) noteSelection(pane, pane.effortSelect, pane.effortSelect.dataset.word || '노력');
  if (Boolean(entry.fast) !== previous.fast) {
    const time = new Date().toLocaleTimeString('ko-KR', { hour: 'numeric', minute: '2-digit' });
    pane.chat.note(`고속 모드: ${entry.fast ? '켬' : '끔'} · ${time}`);
  }
}

function modelFamily(agent) {
  const name = commandName(agent);
  if (['claude', 'codex', 'agy'].includes(name)) return name;
  return agent.history === 'claude' || agent.history === 'codex' ? agent.history : '';
}

// 칸 머리글의 모델 선택. 첫 항목은 그 CLI의 설정을 그대로 쓰는 "기본 모델"이다.
function renderModelSelect(pane, agent, entry) {
  const family = modelFamily(agent);
  pane.modelSelect.classList.toggle('hidden', !family);
  if (!family) return;
  const list = [{ id: '', label: '기본 모델' }, ...(state.modelCatalog[family] || [])];
  // 목록에 없는 모델이 저장돼 있으면(목록을 아직 못 받았거나 바뀐 경우) 그 값도 보여 준다.
  if (entry.model && !list.some((item) => item.id === entry.model)) list.push({ id: entry.model, label: entry.model });
  const wanted = list.map((item) => item.id).join('|');
  if (pane.modelSelect.dataset.models !== wanted) {
    pane.modelSelect.replaceChildren(
      ...list.map((item) => {
        const option = el('option', '', item.label);
        option.value = item.id;
        return option;
      }),
    );
    pane.modelSelect.dataset.models = wanted;
  }
  pane.modelSelect.value = entry.model || '';
}

// 모델을 바꾼다. 적용 시점은 모드와 같다(채팅 칸은 다음 메시지부터, 터미널 칸은 CLI를 다시 띄울 때).
// 모델이나 권한(모드)을 바꾸면 대화 안에 한 줄로 남긴다. 어느 시점부터 바뀌었는지 나중에 볼 수 있다.
function noteSelection(pane, select, what) {
  const option = select.options[select.selectedIndex];
  const label = option ? option.textContent.trim() : select.value;
  const time = new Date().toLocaleTimeString('ko-KR', { hour: 'numeric', minute: '2-digit' });
  pane.chat.note(`${what}: ${label} · ${time}`);
}

async function changeModel(pane, model) {
  const before = entryOf(pane.id);
  const previous = before ? before.model : '';
  state.config = await deck.setPaneModel({ paneId: pane.id, model });
  const entry = entryOf(pane.id);
  if (!entry) return;
  const agent = agentOf(entry.agentId);
  renderModelSelect(pane, agent, entry);
  renderTuning(pane, agent, entry); // 모델마다 고를 수 있는 노력 단계가 다르다
  if (pane.chat && entry.model !== previous) noteSelection(pane, pane.modelSelect, '모델');
  if (pane.chat || entry.model === previous) return;
  if (!deck.confirm(`"${paneLabel(pane.id)}" 칸의 CLI를 다시 시작해 모델을 적용할까요?`)) return;
  if (entry.conversationId) startPane(pane, { resumeId: entry.conversationId });
  else if (agent.resumeCommand) startPane(pane, { resumeLatest: true });
  else startPane(pane);
}

// 칸 머리글의 모드 선택: 그 에이전트의 CLI가 가진 모드만 보여 주고, 모드가 없는 CLI면 숨긴다.
function renderModeSelect(pane, agent, entry) {
  renderModelSelect(pane, agent, entry);
  renderTuning(pane, agent, entry);
  const family = state.modeCatalog[modeFamily(agent)];
  pane.modeSelect.classList.toggle('hidden', !family);
  if (!family) return;
  const wanted = family.modes.map((mode) => mode.id).join('|');
  if (pane.modeSelect.dataset.modes !== wanted) {
    pane.modeSelect.replaceChildren(
      ...family.modes.map((mode) => {
        const option = el('option', '', mode.label);
        option.value = mode.id;
        return option;
      }),
    );
    pane.modeSelect.dataset.modes = wanted;
  }
  pane.modeSelect.value = family.modes.some((mode) => mode.id === entry.mode) ? entry.mode : family.fallback;
}

// 모드를 바꾼다. 채팅 칸은 다음 메시지부터 적용되고, 터미널 칸은 CLI를 다시 띄워야 적용된다.
async function changeMode(pane, mode) {
  const before = entryOf(pane.id);
  const previous = before ? before.mode : '';
  state.config = await deck.setPaneMode({ paneId: pane.id, mode });
  const entry = entryOf(pane.id);
  if (!entry) return;
  renderModeSelect(pane, agentOf(entry.agentId), entry);
  if (pane.chat && entry.mode !== previous) noteSelection(pane, pane.modeSelect, '권한');
  if (pane.chat || entry.mode === previous) return;
  const agent = agentOf(entry.agentId);
  if (!deck.confirm(`"${paneLabel(pane.id)}" 칸의 CLI를 다시 시작해 모드를 적용할까요?`)) return;
  if (entry.conversationId) startPane(pane, { resumeId: entry.conversationId });
  else if (agent.resumeCommand) startPane(pane, { resumeLatest: true });
  else startPane(pane);
}

function fitPane(pane) {
  if (!pane.term) return;
  if (pane.termHost.clientWidth < 40 || pane.termHost.clientHeight < 40) return;
  try {
    pane.fit.fit();
  } catch {
    // 레이아웃이 아직 잡히지 않은 경우
  }
}

// 칸 크기를 맞추고, 아직 실행하지 않은 칸을 실행한다. 저장된 대화가 있으면 그 대화를 이어 연다.
function settle() {
  for (const [id, pane] of state.panes) {
    fitPane(pane);
    if (pane.started) continue;
    const entry = entryOf(id);
    const resumeId = state.pendingResume.get(id) || (entry && entry.conversationId) || undefined;
    state.pendingResume.delete(id);
    startPane(pane, { resumeId });
  }
}

// 칸 머리글의 대화 이름. 사용자가 붙인 이름이 있으면 그것을, 없으면 기록의 제목을 쓴다.
function conversationTitle(entry) {
  if (!entry || !entry.conversationId) return '';
  const item = (state.history || []).find((found) => found.id === entry.conversationId);
  return titleOf({ id: entry.conversationId, title: item ? item.title : '' }) || '';
}

function renderPaneTitle(pane) {
  const title = conversationTitle(entryOf(pane.id));
  pane.convTitle.textContent = title;
  pane.convTitle.title = title;
  pane.convTitle.classList.toggle('hidden', !title);
  refreshTabs();
}

// ---------- 요약해 새 대화 ----------
// 긴 대화를 그대로 이어 가면 응답마다 느리고 압축에도 오래 걸린다.
// 대화에서 주고받은 글만 추려 새 대화의 첫 메시지로 넘기고, 새 대화가 그것을 요약한 뒤 이어 가게 한다.
const CARRY_TOTAL = 60000; // 넘길 글의 최대 길이(최근 것부터 채운다)
const CARRY_EACH = 3000; // 메시지 하나의 최대 길이

function conversationDigest(items, agentName) {
  const parts = [];
  let total = 0;
  for (let i = items.length - 1; i >= 0 && total < CARRY_TOTAL; i -= 1) {
    const item = items[i];
    if ((item.type !== 'user' && item.type !== 'assistant') || !item.text) continue;
    let text = item.text.trim();
    if (/^\[이전 대화에서 이어가기/.test(text)) text = text.split('\n')[0]; // 앞서 넘겨받은 기록은 다시 넘기지 않는다
    if (text.length > CARRY_EACH) text = `${text.slice(0, CARRY_EACH - 800)}\n…(중략)…\n${text.slice(-700)}`;
    parts.push(`${item.type === 'user' ? '나' : agentName}: ${text}`);
    total += text.length;
  }
  return parts.reverse().join('\n\n');
}

// 이 대화에서 새 대화로 넘길 글. 넘길 것이 없으면 알리고 null.
async function carryText(pane) {
  const entry = entryOf(pane.id);
  if (!entry || !pane.chat) return null;
  const agent = agentOf(entry.agentId);
  if (!entry.conversationId || !agent.history) {
    toast('넘길 대화가 아직 없습니다.');
    return;
  }
  if (pane.busy) {
    toast('응답이 끝난 뒤에 눌러 주세요.');
    return;
  }
  let items = [];
  try {
    items = await deck.transcript({ kind: agent.history, id: entry.conversationId });
  } catch {
    items = [];
  }
  const digest = conversationDigest(items, agent.name);
  if (!digest) {
    toast('넘길 대화 내용을 읽지 못했습니다.');
    return;
  }
  // 이미 넘겨받은 대화를 또 넘길 때 머리글이 겹치지 않게 한다.
  const title = (conversationTitle(entry) || '이전 대화').replace(/^\[이전 대화에서 이어가기: (.*)\]$/, '$1').slice(0, 80);
  return (
    `[이전 대화에서 이어가기: ${title}]\n\n` +
    '아래는 방금까지 진행하던 이전 대화의 기록이야. 오래된 부분과 도구 실행 내용은 빠져 있어.\n' +
    '목표, 정한 것, 지금까지 한 일, 남은 일을 간단히 요약해 줘. 다른 작업은 아직 하지 말고, 요약한 뒤 내 다음 요청을 기다려 줘.\n\n' +
    `-----\n${digest}\n-----`
  );
}

// 같은 칸에서 새 대화를 열고 이전 대화의 내용을 넘긴다(메뉴의 '요약해 새 대화로 열기').
async function carryOver(pane) {
  const text = await carryText(pane);
  if (!text) return;
  await startPane(pane); // 같은 칸, 같은 폴더에서 새 대화
  sendToChat(pane, text, []);
}

// options.resumeId: 그 대화를 이어 연다. options.resumeLatest: 최근 대화를 이어 연다. 없으면 새 대화.
async function startPane(pane, options = {}) {
  const entry = entryOf(pane.id);
  if (!entry) return;
  let resumeId = options.resumeId;
  // 대화 기록을 읽을 수 없는 CLI(Antigravity)는 CLI에게 가장 최근 대화를 이어 달라고 맡긴다.
  const continueLatest = Boolean(pane.chat && options.resumeLatest && !agentOf(entry.agentId).history);
  if (pane.chat && options.resumeLatest && !continueLatest) {
    // 채팅 화면에서는 기록 목록에서 이 폴더의 가장 최근 대화를 찾아 연다.
    const kind = agentOf(entry.agentId).history;
    const owner = agentOf(entry.agentId);
    const latest = (state.history || []).find((item) => ownedBy(item, owner) && samePath(item.cwd, entry.cwd));
    if (!latest) {
      toast('이 폴더에서 이어 열 대화를 찾지 못했습니다.');
      return;
    }
    resumeId = latest.id;
  }
  pane.started = true; // 중복 실행 방지
  pane.startedAt = Date.now();
  pane.knownIds = state.history ? new Set(state.history.map((item) => item.id)) : null;
  entry.conversationId = resumeId || null;
  clearTimeout(pane.idleTimer);
  setPaneState(pane, { busy: false, attention: false });
  renderAgents();
  try {
    if (pane.chat) {
      pane.suggestion = '';
      closeSubTabs(pane); // 다른 대화로 바뀌면 그 대화의 하위 에이전트 탭은 닫는다
      pane.chat.load(
        await deck.openChat({ paneId: pane.id, resumeId: resumeId || null, resumeLatest: continueLatest }),
        Boolean(resumeId || continueLatest),
      );
      refreshSubs(pane);
    } else {
      pane.term.reset();
      await deck.startPty({
        paneId: pane.id,
        cols: pane.term.cols,
        rows: pane.term.rows,
        resumeId,
        resumeLatest: options.resumeLatest,
      });
    }
  } catch (error) {
    if (pane.chat) {
      pane.chat.load([]);
      pane.chat.handle({ type: 'notice', text: `열지 못했습니다: ${errorText(error)}` });
    } else {
      pane.term.writeln(`\r\n\x1b[31m실행 실패: ${errorText(error)}\x1b[0m`);
      pane.term.writeln('\x1b[90m폴더 이름을 눌러 다른 폴더를 고르거나 "새로 시작"을 눌러 다시 시도하세요.\x1b[0m');
    }
  }
}

function setFocus(paneId) {
  if (state.focusedId === paneId || !state.panes.has(paneId)) return;
  state.focusedId = paneId;
  // 뒤에 있던 탭을 골랐으면 그 탭을 앞으로 꺼낸다.
  if (!state.panes.get(paneId).root.isConnected) syncPanes();
  for (const [id, pane] of state.panes) pane.root.classList.toggle('focused', id === paneId);
  // 대상을 여러 개 골라 둔 게 아니면, 선택한 칸이 곧 보낼 대상이다.
  if (state.targets.size <= 1) {
    state.targets = new Set([paneId]);
    renderTargets();
  }
  renderFocus();
}

// 위쪽 제목과 Git 패널을 선택한 칸에 맞춘다.
function renderFocus() {
  const entry = entryOf(state.focusedId);
  $('#focus-name').textContent = entry ? paneLabel(entry.id) : '열린 칸 없음';
  $('#focus-path').textContent = entry ? entry.cwd : '';
  state.gitSnapshot = '';
  refreshGit();
}

// 칸의 작업 폴더를 바꾼다. 폴더 이름을 누르면 최근 폴더 목록이 뜬다.
// 대화는 시작한 폴더에 묶여 있어서, 이미 진행 중인 대화가 있으면 새 폴더에서 새 대화로 시작한다.
function changeFolder(pane, anchor) {
  const entry = entryOf(pane.id);
  if (!entry) return;
  chooseFolder(anchor || pane.root, async (picked) => {
    const current = entryOf(pane.id);
    if (!current || !picked || samePath(picked, current.cwd)) return;
    // 아직 아무것도 보내지 않은 새 대화면 묻지 않고 바로 바꾼다.
    const untouched = !current.conversationId && !pane.busy;
    const message = `"${paneLabel(pane.id)}" 칸의 폴더를 바꿀까요?\n${picked}\n\n지금 대화를 닫고 새 폴더에서 새 대화를 시작합니다.`;
    if (!untouched && !deck.confirm(message)) return;
    pane.started = false; // 화면 정리 단계에서 새 폴더로 다시 실행된다
    applyConfig(await deck.setPaneCwd({ paneId: pane.id, cwd: picked }));
  });
}

// 새 칸을 연다. resumeId가 있으면 그 대화를 이어 연다.
// tab: { tabOf, mode, model } — 그 칸과 같은 섹션에 탭으로 연다. 연 칸의 id를 돌려준다.
async function openPane(agentId, cwd, resumeId, tab) {
  let result;
  try {
    result = await deck.addPane({ agentId, cwd, ...(tab || {}) });
  } catch (error) {
    toast(errorText(error));
    return null;
  }
  if (resumeId) state.pendingResume.set(result.paneId, resumeId);
  applyConfig(result.config);
  setFocus(result.paneId);
  state.targets = new Set([result.paneId]);
  renderTargets();
  return result.paneId;
}

// ---------- 상단 메뉴바 ----------

function toggleFocusedView() {
  const pane = state.panes.get(state.focusedId);
  if (pane && !pane.viewToggle.classList.contains('hidden')) pane.viewToggle.click();
  else toast('선택한 칸이 화면 전환을 지원하지 않습니다.');
}

function showShortcuts() {
  deck.alert(
    [
      '단축키',
      '',
      'Enter            메시지 보내기',
      'Shift + Enter    줄바꿈',
      'Ctrl + V         입력창에 이미지 붙여넣기',
      'Ctrl + F         선택한 칸의 대화 안에서 찾기',
      'Ctrl + B         대화 목록 접기/펼치기',
      'Ctrl + Shift + G Git 패널 접기/펼치기',
      'Ctrl + / Ctrl -  글자 크게 / 작게',
      'Ctrl 0           글자 크기 원래대로',
      'Esc              열린 창이나 메뉴 닫기',
      '',
      '대화 목록에서 Ctrl + 클릭하면 새 칸에서 엽니다.',
    ].join('\n'),
  );
}

function menuItems(name, anchor) {
  const entry = entryOf(state.focusedId);
  const pane = state.panes.get(state.focusedId);
  if (name === 'file') {
    return [
      ...state.config.agents.map((agent) => ({
        label: `새 대화 — ${agent.name}`,
        onClick: () => newConversation(agent),
      })),
      {
        label: '다른 폴더에서 새 대화…',
        onClick: () =>
          setTimeout(() => {
            const target = (entry && agentOf(entry.agentId)) || state.config.agents[0];
            chooseFolder(anchor, (dir) => openPane(target.id, dir));
          }, 0),
      },
      null,
      { label: '이미지 첨부…', onClick: pickImages },
      { label: '선택한 칸의 폴더 열기', onClick: () => entry && deck.openFolder(entry.cwd) },
      ...(entry && pane ? [{ label: '선택한 칸 닫기', onClick: () => pane.root.querySelector('.pane-close').click() }] : []),
      null,
      { label: '끝내기', onClick: () => deck.quit() },
    ];
  }
  if (name === 'view') {
    const sideOpen = !$('#app').classList.contains('side-closed');
    return [
      { label: sideOpen ? '대화 목록 접기' : '대화 목록 펼치기', key: 'Ctrl+B', onClick: () => setSideOpen(!sideOpen) },
      { label: state.gitOpen ? 'Git 패널 접기' : 'Git 패널 펼치기', key: 'Ctrl+Shift+G', onClick: () => setGitOpen(!state.gitOpen) },
      null,
      { label: '글자 크게', key: 'Ctrl +', onClick: () => deck.zoomStep(1) },
      { label: '글자 작게', key: 'Ctrl -', onClick: () => deck.zoomStep(-1) },
      { label: '글자 크기 원래대로', key: 'Ctrl 0', onClick: () => deck.zoomStep(0) },
      null,
      { label: '색상 테마', key: '▸', onClick: () => setTimeout(() => showThemes(document.querySelector('.menubar-item[data-menu="view"]') || $('#menubar')), 0) },
      null,
      { label: pane && pane.chat ? '선택한 칸을 터미널 화면으로' : '선택한 칸을 채팅 화면으로', onClick: toggleFocusedView },
    ];
  }
  if (name === 'agent') {
    const auto = state.config.autoUpdate !== false;
    return [
      { label: '에이전트 관리…', onClick: openAgentsModal },
      null,
      { label: 'CLI 업데이트 지금 확인', onClick: () => runUpdates(true) },
      {
        label: `앱을 켤 때 CLI 자동 업데이트: ${auto ? '켜짐' : '꺼짐'}`,
        onClick: async () => {
          const config = await deck.setAutoUpdate(!auto);
          state.config.autoUpdate = config.autoUpdate;
          toast(`CLI 자동 업데이트를 ${config.autoUpdate ? '켰습니다' : '껐습니다'}.`);
        },
      },
      {
        label: `작업 넘기기 전에 묻기: ${state.config.collabAuto ? '꺼짐' : '켜짐'}`,
        onClick: () => setCollabAuto(!state.config.collabAuto),
      },
      null,
      // 하네스: 상태 설명 없이 할 수 있는 일만 보여 준다(새 버전이 있으면 '업데이트'로 바뀐다).
      ...Object.entries(HARNESS_SCOPES).map(([scope, label]) => {
        const current = state.harness && state.harness.installed[scope];
        const outdated = state.harness && state.harness.outdated.includes(scope);
        const action = current ? (outdated ? '업데이트' : '다시 설치') : '설치';
        return { label: `hehehe 하네스 ${action} — ${label}`, onClick: () => installHarness(scope) };
      }),
    ];
  }
  return [
    // 새 버전이 있으면 받는 곳을 여는 항목이 맨 위에 생긴다.
    ...(state.appUpdate && state.appUpdate.newer
      ? [{ label: `새 버전 ${state.appUpdate.latest}로 업데이트`, onClick: installAppUpdate }, null]
      : []),
    { label: '업데이트 확인', onClick: () => checkAppUpdate(true) },
    { label: '단축키', onClick: showShortcuts },
    {
      label: '설정 폴더 열기',
      onClick: async () => deck.openFolder((await deck.appInfo()).settingsFolder),
    },
    {
      label: '버전 정보',
      onClick: async () => {
        const info = await deck.appInfo();
        deck.alert(`Agent Deck ${info.version}\nElectron ${info.electron}\n\n설정 폴더\n${info.settingsFolder}`);
      },
    },
  ];
}

// ---------- 앱 업데이트 확인 ----------
// 새 버전이 있으면 메뉴바의 '도움말'에 점을 찍어 알린다. 직접 확인했을 때만 결과를 말로 알려 준다.
const APP_UPDATE_CHECK_MS = 6 * 60 * 60 * 1000;

async function checkAppUpdate(manual) {
  let found = null;
  try {
    found = await deck.checkAppUpdate();
  } catch {
    found = null;
  }
  if (found && found.ok) state.appUpdate = found;
  const button = document.querySelector('.menubar-item[data-menu=help]');
  const newer = Boolean(state.appUpdate && state.appUpdate.newer);
  if (button) {
    button.classList.toggle('has-update', newer);
    button.title = newer ? `새 버전 ${state.appUpdate.latest}` : '';
  }
  if (!manual) return;
  if (!found || !found.ok) toast('업데이트를 확인하지 못했습니다.');
  else if (found.newer) toast(`새 버전 ${found.latest}이 있습니다. 도움말 메뉴에서 업데이트할 수 있습니다.`, 5000);
  else toast(`최신 버전입니다 (${found.current}).`);
}

// 새 버전을 내려받아 설치하고 앱을 다시 시작한다. 진행 중인 응답은 끊기므로 먼저 묻는다.
async function installAppUpdate() {
  if (!state.appUpdate || !state.appUpdate.newer) return;
  const busy = [...state.panes.values()].filter((pane) => pane.busy).length;
  const message =
    `Agent Deck ${state.appUpdate.latest}로 업데이트할까요?\n내려받아 설치한 뒤 앱이 다시 시작됩니다.` +
    (busy ? `\n\n응답 중인 칸 ${busy}개는 중단됩니다.` : '');
  if (!deck.confirm(message)) return;
  toast('새 버전을 내려받는 중…', 0);
  const off = deck.onAppUpdateProgress((percent) => toast(`새 버전을 내려받는 중… ${percent}%`, 0));
  let done = null;
  try {
    done = await deck.installAppUpdate();
  } catch (error) {
    done = { ok: false, error: errorText(error) };
  }
  off();
  if (done && done.installing) toast('설치를 시작합니다. 곧 다시 시작됩니다…', 0);
  else if (done && done.opened) toast('브라우저에서 설치 파일을 받아 실행해 주세요.', 6000);
  else toast(`업데이트하지 못했습니다.${done && done.error ? `\n${done.error}` : ''}`, 8000);
}

function setupMenubar() {
  for (const button of document.querySelectorAll('.menubar-item')) {
    const isUsage = button.dataset.menu === 'usage';
    const open = () => {
      closeMenu();
      hideUsage();
      button.classList.add('open');
      if (isUsage) showUsageAll(button);
      else showMenu(button, menuItems(button.dataset.menu, button));
    };
    button.addEventListener('click', (e) => {
      e.stopPropagation();
      if (button.classList.contains('open')) {
        closeMenu();
        hideUsage();
      } else {
        open();
      }
    });
    // 메뉴 하나가 열려 있을 때는 옆 메뉴로 커서만 옮겨도 바뀐다.
    button.addEventListener('mouseenter', () => {
      const current = document.querySelector('.menubar-item.open');
      if (current && current !== button) open();
    });
  }
}

// ---------- 하위 에이전트와 자동 실행 대화 ----------

// 프로그램이 실행한 대화 중 이 앱이 시작하지 않은 것: 다른 도구(다른 에이전트의 작업 흐름 등)가 띄운 대화다.
function isAutomated(item) {
  return Boolean(item.automated) && !state.config.ownConversations.includes(item.id);
}

// 다른 Claude 대화의 임시 작업 폴더에서 실행된 대화는 그 대화가 부모다(폴더 경로에 부모 대화 ID가 들어 있다).
function parentOf(item) {
  const match = /[\\/]Temp[\\/]claude[\\/][^\\/]+[\\/]([0-9a-f]{8}-[0-9a-f-]{27})(?:[\\/]|$)/i.exec(item.cwd || '');
  return match ? match[1] : '';
}

async function refreshSubs(pane) {
  const entry = entryOf(pane.id);
  const kind = entry ? agentOf(entry.agentId).history : '';
  let list = [];
  if (pane.chat && entry && entry.conversationId && kind) {
    const id = entry.conversationId;
    try {
      list = await deck.subagents({ kind, id });
    } catch {
      list = [];
    }
    // 이 대화가 다른 CLI에게 시킨 작업도 함께 보여 준다.
    for (const item of state.history || []) {
      if (isAutomated(item) && parentOf(item) === id) list.push(externalSub(item));
    }
    if (entryOf(pane.id) !== entry || entry.conversationId !== id) return; // 그 사이 대화가 바뀜
    list.sort((a, b) => a.updatedAt - b.updatedAt);
  }
  pane.subs = list;
  renderSubStrip(pane);
}

const SUB_STRIP_MAX = 5; // 줄에 바로 보여 줄 개수. 나머지는 '전체' 버튼의 목록에서 고른다.

function renderSubStrip(pane) {
  const list = pane.subs;
  // 지금 돌고 있는 것만 줄에 보여 준다. 끝난 것은 '전체' 목록과 왼쪽 대화 목록에서 볼 수 있다.
  const running = list.filter((sub) => !sub.finished);
  pane.subStrip.replaceChildren();
  pane.subStrip.classList.toggle('hidden', !running.length);
  if (!running.length) return;
  pane.subStrip.append(el('span', 'sub-strip-label', `하위 에이전트 ${running.length}`));
  for (const sub of [...running].reverse().slice(0, SUB_STRIP_MAX)) {
    const chip = el('button', `sub-chip ${sub.finished ? '' : 'running'}`);
    chip.title = [sub.title, sub.type, sub.finished ? relativeTime(sub.updatedAt) : '진행 중'].filter(Boolean).join('\n');
    chip.append(el('span', 'sub-chip-dot'), el('span', 'sub-chip-text', sub.title));
    chip.addEventListener('click', () => openSubagent(pane, sub));
    pane.subStrip.append(chip);
  }
  if (list.length > Math.min(running.length, SUB_STRIP_MAX)) {
    pane.subButton.textContent = `전체 ${list.length}개`;
    pane.subButton.className = 'sub-chip more';
    pane.subStrip.append(pane.subButton);
  }
}

// 하위 에이전트의 대화를 읽기 전용 창으로 보여 준다. agent와 conversationId는 부모 대화의 것이다.
async function showSubagent(agent, conversationId, sub) {
  let items = [];
  try {
    items = sub.external
      ? await deck.transcript(sub.external)
      : await deck.subTranscript({ kind: agent.history, id: conversationId, ref: sub.ref });
  } catch {
    items = [];
  }
  if (!state.subView) {
    state.subView = createChatView({ onPermission: () => {}, onInterrupt: () => {} });
    $('#sub-body').append(state.subView.root);
  }
  const external = sub.external ? state.config.agents.find((a) => a.history === sub.external.kind) : null;
  state.subView.setAgent(external ? external.name : sub.type || agent.name, external ? external.color : agent.color);
  state.subView.load(items);
  $('#sub-title').textContent = `하위 에이전트 · ${sub.title}`;
  $('#sub-modal').classList.remove('hidden');
}

// 칸에서 고른 하위 에이전트는 그 칸의 섹션에 탭으로 연다. 진행 중이면 내용이 계속 갱신된다.
function openSubagent(pane, sub) {
  const entry = entryOf(pane.id);
  if (!entry) return;
  if (pane.chat) openSubTab(pane, sub);
  else showSubagent(agentOf(entry.agentId), entry.conversationId, sub);
}

// 에이전트끼리 작업을 넘길 때 묻지 않게 하거나(참) 다시 묻게 한다.
async function setCollabAuto(enabled) {
  try {
    const config = await deck.setCollabAuto(Boolean(enabled));
    state.config.collabAuto = config.collabAuto;
    toast(config.collabAuto ? '작업 넘기기를 묻지 않습니다. 에이전트 메뉴에서 되돌릴 수 있습니다.' : '작업 넘기기 전에 다시 묻습니다.');
  } catch (error) {
    toast(errorText(error));
  }
}

// ---------- 하위 에이전트 탭 ----------
// 읽기 전용 탭이다. 설정에 남지 않고, 그 칸의 대화가 바뀌거나 앱을 다시 켜면 사라진다.
const subKey = (sub) => (sub.external ? `x:${sub.external.kind}:${sub.external.id}` : `s:${sub.ref}`);

function openSubTab(pane, sub) {
  const entry = entryOf(pane.id);
  const agent = agentOf(entry.agentId);
  const key = subKey(sub);
  let tab = pane.subTabs.find((found) => found.key === key);
  if (!tab) {
    const view = createChatView({ onPermission: () => {}, onInterrupt: () => {} });
    const external = sub.external ? state.config.agents.find((a) => a.history === sub.external.kind) : null;
    view.setAgent(external ? external.name : sub.type || agent.name, external ? external.color : agent.color);
    view.root.classList.add('hidden');
    pane.root.append(view.root);
    tab = { key, sub, view, kind: agent.history, conversationId: entry.conversationId, stamp: '', loading: false, done: false };
    pane.subTabs.push(tab);
  }
  setFocus(pane.id);
  showSubTab(pane, key);
}

// key가 없으면 원래 대화를 보인다.
function showSubTab(pane, key) {
  const tab = key ? pane.subTabs.find((found) => found.key === key) : null;
  const next = tab ? tab.key : null;
  if (next && !pane.activeSub) pane.subRestore = pane.chat.keepScroll();
  pane.activeSub = next;
  pane.chat.root.classList.toggle('hidden', Boolean(next));
  for (const other of pane.subTabs) other.view.root.classList.toggle('hidden', other.key !== next);
  if (!next && pane.subRestore) {
    pane.subRestore();
    pane.subRestore = null;
  }
  if (tab) pollSubTab(pane, tab);
  refreshTabs();
}

function closeSubTab(pane, key) {
  const index = pane.subTabs.findIndex((found) => found.key === key);
  if (index < 0) return;
  const [tab] = pane.subTabs.splice(index, 1);
  tab.view.root.remove();
  if (pane.activeSub === key) showSubTab(pane, null);
  else refreshTabs();
}

function closeSubTabs(pane) {
  for (const tab of [...pane.subTabs]) closeSubTab(pane, tab.key);
}

// 기록을 다시 읽어, 달라졌으면 화면을 새로 그린다. 위로 올려 읽던 중이면 그 자리를 지킨다.
async function pollSubTab(pane, tab) {
  if (tab.loading) return;
  tab.loading = true;
  try {
    const items = tab.sub.external
      ? await deck.transcript(tab.sub.external)
      : await deck.subTranscript({ kind: tab.kind, id: tab.conversationId, ref: tab.sub.ref });
    const list = Array.isArray(items) ? items : (items && items.items) || [];
    const stamp = `${list.length}:${JSON.stringify(list[list.length - 1] || '').length}`;
    if (stamp !== tab.stamp && pane.subTabs.includes(tab)) {
      const restore = tab.stamp ? tab.view.keepScroll() : null;
      tab.view.load(items);
      if (restore) restore();
      tab.stamp = stamp;
    }
    // 끝난 하위 에이전트는 마지막으로 한 번 더 읽은 뒤 그만 읽는다.
    const now = pane.subs.find((sub) => subKey(sub) === tab.key);
    if (now) tab.sub = now;
    if (tab.finishedSeen) tab.done = true;
    tab.finishedSeen = Boolean(now && now.finished);
  } catch {
    // 다음 주기에 다시 읽는다
  } finally {
    tab.loading = false;
  }
}

setInterval(() => {
  for (const pane of state.panes.values()) {
    if (!pane.activeSub || !pane.root.isConnected) continue;
    const tab = pane.subTabs.find((found) => found.key === pane.activeSub);
    if (!tab || tab.done) continue;
    refreshSubs(pane).then(() => pollSubTab(pane, tab));
  }
}, 2000);

// 다른 CLI에게 시킨 실행(부모 대화의 임시 폴더에서 돌린 것)을 하위 에이전트 항목 모양으로 바꾼다.
function externalSub(item) {
  return {
    ref: item.id,
    title: item.title,
    type: `${kindLabel(item.kind)} 실행`,
    finished: Date.now() - item.updatedAt > 60 * 1000,
    toolUseId: '',
    updatedAt: item.updatedAt,
    external: { kind: item.kind, id: item.id },
  };
}

// 그 대화 아래에 보여 줄 것들: 그 대화가 띄운 하위 에이전트와, 그 대화가 다른 CLI에게 시킨 실행
function childrenOf(conversation) {
  const list = [...(conversation.subs || [])];
  for (const item of state.history || []) {
    if (isAutomated(item) && parentOf(item) === conversation.id) list.push(externalSub(item));
  }
  return list.sort((a, b) => b.updatedAt - a.updatedAt);
}

// 부모 대화가 목록에 있어서 그 아래에 보이는 자동 실행 대화인지
function hasListedParent(item) {
  const parent = parentOf(item);
  return Boolean(parent) && (state.history || []).some((other) => other.id === parent);
}

// 채팅의 '하위 에이전트' 도구 카드에서 "대화 보기"를 눌렀을 때
async function openSubagentByTool(pane, toolUseId, input = {}) {
  // Claude는 도구 호출 ID로, Codex는 작업 이름(하위 스레드 경로의 끝부분)으로 짝을 찾는다.
  const task = String(input.task_name || input.name || '');
  const match = (item) =>
    (toolUseId && item.toolUseId === toolUseId) || (task && item.type && item.type.split('/').pop() === task);
  let sub = pane.subs.find(match);
  if (!sub) {
    await refreshSubs(pane);
    sub = pane.subs.find(match);
  }
  if (sub) openSubagent(pane, sub);
  else toast('이 하위 에이전트의 기록을 찾지 못했습니다. 아직 시작 전이거나 기록이 남지 않은 실행입니다.');
}

function closeSubagent() {
  $('#sub-modal').classList.add('hidden');
}

// ---------- 사용량 ----------

function limitClass(percent) {
  return percent >= 90 ? 'danger' : percent >= 70 ? 'warn' : '';
}

function formatTokens(count) {
  if (!count) return '0';
  return count >= 1000000 ? `${(count / 1000000).toFixed(2)}M` : count >= 1000 ? `${(count / 1000).toFixed(1)}k` : String(count);
}

function formatReset(ms) {
  if (!ms) return '';
  const date = new Date(ms);
  return `${date.toLocaleDateString('ko-KR', { month: 'long', day: 'numeric' })} ${date.toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' })}에 초기화`;
}

// 사용률을 고리 모양으로 그린다(채워진 만큼이 사용한 양).
function usageRing(percent) {
  const clamped = Math.max(0, Math.min(100, Math.round(percent)));
  const radius = 6.5;
  const length = 2 * Math.PI * radius;
  const span = el('span', `ring ${limitClass(clamped)}`);
  span.innerHTML =
    '<svg viewBox="0 0 18 18" width="18" height="18" aria-hidden="true">' +
    `<circle class="ring-track" cx="9" cy="9" r="${radius}" fill="none" stroke-width="2.5"/>` +
    `<circle class="ring-fill" cx="9" cy="9" r="${radius}" fill="none" stroke-width="2.5" stroke-linecap="round" ` +
    `stroke-dasharray="${((clamped / 100) * length).toFixed(2)} ${length.toFixed(2)}" transform="rotate(-90 9 9)"/>` +
    '</svg>';
  span.setAttribute('role', 'img');
  span.setAttribute('aria-label', `${clamped}% 사용`);
  return span;
}

// 그 칸(또는 에이전트)에서 보여 줄 사용량: 한도 사용률과 대화 크기
function usageView(agentId, paneId) {
  const usage = (paneId && state.usage.get(paneId)) || {};
  const stored = state.agentLimits[agentId];
  // 에이전트 전체의 최신 값을 먼저 쓴다(칸에 남은 값은 그 칸이 마지막으로 응답했을 때의 것이라 오래됐을 수 있다).
  const limits = stored && stored.limits.length ? stored.limits : usage.limits || [];
  const contextPercent =
    usage.contextTokens && usage.contextWindow ? Math.round((usage.contextTokens / usage.contextWindow) * 100) : null;
  return { usage, limits, contextPercent, plan: usage.plan || (stored && stored.plan) || '' };
}

// 고리로 요약할 값: 한도 중 가장 많이 쓴 것, 한도 정보가 없으면 대화가 찬 정도
function summaryPercent(view) {
  if (view.limits.length) return Math.max(...view.limits.map((limit) => limit.usedPercent));
  return view.contextPercent;
}

function usageBar(label, percent, note) {
  const row = el('div', 'usage-row');
  const head = el('div', 'usage-row-head');
  head.append(el('span', 'usage-label', label), el('span', 'usage-value', `${percent}% 사용됨`));
  const bar = el('div', `usage-bar ${limitClass(percent)}`);
  const fill = el('div', 'usage-bar-fill');
  fill.style.width = `${Math.max(0, Math.min(100, percent))}%`;
  bar.append(fill);
  row.append(head, bar);
  if (note) row.append(el('div', 'usage-note', note));
  return row;
}

let usageHideTimer = 0;
let usagePinned = false; // 눌러서 연 카드는 다른 곳을 누를 때까지 남긴다

function hideUsage() {
  clearTimeout(usageHideTimer);
  usageHideTimer = 0;
  usagePinned = false;
  $('#usage-pop').classList.add('hidden');
  const button = document.querySelector('.menubar-item[data-menu=usage]');
  if (button) button.classList.remove('open');
}

// 메뉴바의 '사용량': 쓰고 있는 에이전트 전부의 한도 사용률을 막대로 한꺼번에 보여 준다.
function showUsageAll(anchor) {
  clearTimeout(usageHideTimer);
  usageHideTimer = 0;
  usagePinned = true;
  const pop = $('#usage-pop');
  pop.replaceChildren();
  const agents = state.config.agents.filter((agent) => agent.history === 'claude' || agent.history === 'codex');
  for (const agent of agents) {
    const section = el('div', 'usage-section');
    const title = el('div', 'usage-title');
    title.append(swatch(agent.color), el('span', '', agent.name));
    section.append(title);
    const known = state.agentLimits[agent.id];
    if (known && known.limits.length) {
      for (const limit of known.limits) section.append(usageBar(`${limit.label} 한도`, limit.usedPercent, formatReset(limit.resetsAt)));
    } else {
      section.append(el('div', 'usage-note', limitFetches.has(agent.id) ? '확인하는 중…' : '정보 없음'));
    }
    // 계정 목록과 계정 추가(칸의 사용량 카드와 같은 것)
    if (!agent.home) {
      const box = el('div', 'usage-accounts');
      section.append(box);
      renderAccounts(box, agent, () => {
        if (!pop.classList.contains('hidden') && anchor.classList.contains('open')) showUsageAll(anchor);
      });
    }
    pop.append(section);
  }
  if (!agents.length) pop.append(el('div', 'usage-note', '사용량을 볼 수 있는 에이전트가 없습니다.'));

  const foot = el('div', 'usage-foot');
  const refresh = el('button', 'tool-link', '지금 확인');
  refresh.addEventListener('click', async (e) => {
    e.stopPropagation();
    refresh.disabled = true;
    refresh.textContent = '확인 중…';
    await Promise.all(agents.map((agent) => fetchLimits(agent, true)));
    if (!pop.classList.contains('hidden') && anchor.classList.contains('open')) showUsageAll(anchor);
  });
  foot.append(el('span', ''), refresh);
  pop.append(foot);

  pop.classList.remove('hidden');
  placeUsagePop(pop, anchor);
}

// 사용량 상세 카드를 anchor 옆에 띄운다. 커서를 올렸을 때와 눌렀을 때 쓴다.
function showUsage(agentId, paneId, anchor, pinned = false) {
  clearTimeout(usageHideTimer);
  usageHideTimer = 0;
  usagePinned = pinned;
  const agent = agentOf(agentId);
  const view = usageView(agentId, paneId);
  const pop = $('#usage-pop');
  pop.replaceChildren();
  const title = el('div', 'usage-title');
  title.append(swatch(agent.color), el('span', '', `${agent.name} 사용량`));
  pop.append(title);

  for (const limit of view.limits) pop.append(usageBar(`${limit.label} 한도`, limit.usedPercent, formatReset(limit.resetsAt)));
  if (!view.limits.length) {
    pop.append(el('div', 'usage-note', '한도 사용률은 메시지를 한 번 보낸 뒤부터 표시됩니다.'));
  }
  if (view.contextPercent !== null) {
    pop.append(
      usageBar(
        '이 대화의 크기',
        view.contextPercent,
        `${formatTokens(view.usage.contextTokens)} / ${formatTokens(view.usage.contextWindow)} 토큰 · 길어질수록 응답이 느려집니다`,
      ),
    );
  }
  const facts = [];
  if (view.usage.outputTokens) facts.push(`마지막 응답 출력 ${formatTokens(view.usage.outputTokens)} 토큰`);
  if (typeof view.usage.costUsd === 'number') facts.push(`이번 실행 누적 $${view.usage.costUsd.toFixed(2)} (API 요금 환산값)`);
  const meta = [view.usage.model, view.plan].filter(Boolean).join(' · ');
  if (meta) facts.push(meta);
  for (const fact of facts) pop.append(el('div', 'usage-fact', fact));

  // 계정: 보관해 둔 로그인 목록. 누르면 그 계정으로 바꿔 끼운다(터미널의 CLI도 같은 계정을 따른다).
  if (!agent.home && (agent.history === 'claude' || agent.history === 'codex')) {
    const box = el('div', 'usage-accounts');
    pop.append(box);
    renderAccounts(box, agent, () => {
      if (!$('#usage-pop').classList.contains('hidden')) showUsage(agentId, paneId, anchor, usagePinned);
    });
  }

  const stored = state.agentLimits[agentId];
  const foot = el('div', 'usage-foot');
  foot.append(
    el('span', 'usage-fact', stored && stored.at ? `${relativeTime(stored.at)} 기준` : ''),
  );
  if (agent.history === 'claude' || agent.history === 'codex') {
    const refresh = el('button', 'tool-link', '지금 확인');
    refresh.title =
      agent.history === 'claude'
        ? 'Claude에 가장 작은 요청을 한 번 보내 최신 사용률을 받아 옵니다'
        : 'Codex 계정의 지금 사용률을 받아 옵니다 (요청을 쓰지 않습니다)';
    refresh.addEventListener('click', async (e) => {
      e.stopPropagation();
      refresh.disabled = true;
      refresh.textContent = '확인 중…';
      await fetchLimits(agent, true);
      if (!$('#usage-pop').classList.contains('hidden')) showUsage(agentId, paneId, anchor, usagePinned);
    });
    foot.append(refresh);
  }
  pop.append(foot);

  pop.classList.remove('hidden');
  placeUsagePop(pop, anchor);
}

// 사용량 창을 기준 요소 옆에 둔다. 기준이 창 아래쪽(맨 아래 사용량 줄)에 있으면 위로 펼친다.
// 아래쪽을 고정해 두므로, 계정 목록처럼 내용이 나중에 늘어나도 창 밖으로 잘리지 않는다.
function placeUsagePop(pop, anchor) {
  const rect = anchor.getBoundingClientRect();
  const above = rect.top > window.innerHeight - rect.bottom;
  pop.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - pop.offsetWidth - 8))}px`;
  pop.style.overflowY = 'auto';
  if (above) {
    pop.style.top = 'auto';
    pop.style.bottom = `${window.innerHeight - rect.top + 6}px`;
    pop.style.maxHeight = `${Math.max(120, rect.top - 14)}px`;
  } else {
    pop.style.bottom = 'auto';
    pop.style.top = `${rect.bottom + 6}px`;
    pop.style.maxHeight = `${Math.max(120, window.innerHeight - rect.bottom - 14)}px`;
  }
}

// ---------- 계정 전환 ----------
// 사용량 카드 안의 계정 목록. 지금 계정에는 점이 찍히고, 다른 계정에는 마지막으로 본 사용량이 흐리게 보인다.
async function renderAccounts(box, agent, redraw) {
  let found;
  try {
    found = await deck.listAccounts(agent.id);
  } catch {
    return;
  }
  if (!found.supported || !box.isConnected) return;
  box.replaceChildren();
  for (const account of found.accounts) {
    const row = el('button', `account-row ${account.active ? 'active' : ''}`);
    row.type = 'button';
    const most = account.limits.length ? Math.max(...account.limits.map((limit) => limit.usedPercent)) : null;
    row.append(el('span', 'account-dot'), el('span', 'account-label', account.label));
    if (!account.active && most !== null) row.append(el('span', 'account-usage', `${most}%`));
    row.title = account.active
      ? '지금 쓰는 계정'
      : [
          '누르면 이 계정으로 전환합니다',
          ...account.limits.map((limit) => `${limit.label} ${limit.usedPercent}%`),
          account.limitsAt ? `${relativeTime(account.limitsAt)} 기준` : '',
        ]
          .filter(Boolean)
          .join('\n');
    if (!account.active) {
      row.addEventListener('click', (e) => {
        e.stopPropagation();
        switchAccount(agent, account, redraw);
      });
      const remove = el('span', 'account-remove', '×');
      remove.title = '보관한 로그인 지우기';
      remove.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (!deck.confirm(`${account.label}의 보관된 로그인을 지울까요?\n다시 쓰려면 새로 로그인해야 합니다.`)) return;
        await deck.removeAccount({ agentId: agent.id, id: account.id });
        redraw();
      });
      row.append(remove);
    }
    box.append(row);
  }
  const add = el('button', 'tool-link account-add', '계정 추가');
  add.title = '브라우저에서 다른 계정으로 로그인합니다. 지금 계정은 보관해 두고 언제든 되돌릴 수 있습니다';
  add.addEventListener('click', (e) => {
    e.stopPropagation();
    addAccount(agent, redraw);
  });
  box.append(add);
}

// 지금 이 에이전트로 알고 있는 사용량(떠나는 계정 옆에 남겨 둔다)
function knownUsage(agent) {
  const known = state.agentLimits[agent.id];
  return known ? { limits: known.limits, at: known.at } : null;
}

// 전환한 뒤: 새 계정의 사용량으로 바꾸고 최신 값을 다시 받는다.
function afterAccountChange(agent, accounts) {
  const active = accounts.find((account) => account.active);
  if (active && active.limits.length) state.agentLimits[agent.id] = { limits: active.limits, plan: '', at: active.limitsAt || Date.now() };
  else delete state.agentLimits[agent.id];
  localStorage.setItem('agentLimits', JSON.stringify(state.agentLimits));
  for (const pane of state.panes.values()) renderUsageChip(pane);
  renderAgents();
  fetchLimits(agent, true);
}

async function switchAccount(agent, account, redraw) {
  const message = `${agent.name}의 계정을 ${account.label}(으)로 바꿀까요?\n\n터미널에서 직접 쓰는 ${agent.name} CLI도 이 계정을 쓰게 됩니다. 다른 곳에서 실행 중인 ${agent.name}이 있으면 먼저 끝내 주세요.`;
  if (!deck.confirm(message)) return;
  try {
    const result = await deck.switchAccount({ agentId: agent.id, id: account.id, usage: knownUsage(agent) });
    afterAccountChange(agent, result.accounts);
    toast(`${agent.name}: ${account.label}`, 4000);
  } catch (error) {
    toast(errorText(error), 6000);
  }
  redraw();
}

// 계정 추가: 지금 로그인을 보관해 두고 브라우저에서 다른 계정으로 로그인한다. 진행 중 알림을 누르면 취소한다.
async function addAccount(agent, redraw) {
  const node = $('#toast');
  const cancel = () => deck.cancelAccountLogin();
  toast(`${agent.name}: 브라우저에서 추가할 계정으로 로그인해 주세요… (이 알림을 누르면 취소)`, 0);
  node.classList.add('clickable');
  node.addEventListener('click', cancel);
  let done;
  try {
    done = await deck.addAccount({ agentId: agent.id, usage: knownUsage(agent) });
  } catch (error) {
    done = { ok: false, detail: errorText(error), accounts: [] };
  }
  node.removeEventListener('click', cancel);
  node.classList.remove('clickable');
  if (done.ok) {
    afterAccountChange(agent, done.accounts);
    toast(done.same ? `${agent.name}: 같은 계정(${done.label})으로 다시 로그인했습니다.` : `${agent.name}: ${done.label} 계정을 추가하고 전환했습니다.`, 6000);
  } else if (done.cancelled) {
    toast('계정 추가를 취소했습니다. 원래 계정 그대로입니다.', 5000);
  } else {
    toast(`계정을 추가하지 못했습니다. 원래 계정 그대로입니다.${done.detail ? `\n${done.detail}` : ''}`, 9000);
  }
  redraw();
}

// 커서를 올리면 카드가 뜨고, 벗어나면 잠시 뒤 사라진다(카드 위로 옮겨 가면 유지).
function attachUsageHover(node, agentId, paneId) {
  node.addEventListener('mouseenter', () => {
    if (!usagePinned) showUsage(agentId, paneId, node);
  });
  node.addEventListener('click', (e) => {
    e.stopPropagation();
    showUsage(agentId, paneId, node, true);
  });
}

// 창 맨 아래 줄: 에이전트마다 계정 한도 사용률을 작은 막대로 보인다. 자세한 것은 커서를 올리면 뜬다.
function renderStatusbar() {
  const bar = $('#statusbar');
  if (!bar || !state.config) return;
  bar.replaceChildren();
  for (const agent of state.config.agents) {
    const known = state.agentLimits[agent.id];
    if (!known || !known.limits || !known.limits.length) continue;
    const percent = Math.round(Math.max(...known.limits.map((limit) => limit.usedPercent)));
    const item = el('button', 'status-usage');
    item.type = 'button';
    item.setAttribute('aria-label', `${agent.name} 사용량 ${percent}%`);
    const dot = el('span', 'status-dot');
    dot.style.background = agent.color;
    const meter = el('span', `status-meter ${limitClass(percent)}`);
    const fill = el('span', 'status-meter-fill');
    fill.style.width = `${Math.max(0, Math.min(100, percent))}%`;
    meter.append(fill);
    item.append(dot, meter, el('span', 'status-value', `${percent}%`));
    attachUsageHover(item, agent.id, null);
    bar.append(item);
  }
}

// 칸 머리글의 사용량 고리
function renderUsageChip(pane) {
  const entry = entryOf(pane.id);
  const percent = entry ? summaryPercent(usageView(entry.agentId, pane.id)) : null;
  pane.usageChip.replaceChildren();
  const visible = Boolean(pane.chat) && percent !== null && percent !== undefined;
  pane.usageChip.classList.toggle('hidden', !visible);
  if (visible) pane.usageChip.append(usageRing(percent));
}

// 한도 사용률을 새로 가져오는 주기.
// Codex는 요청을 쓰지 않고 계정에 물을 수 있어 자주 본다. Claude는 요청을 한 번 보내야 알 수 있어서 덜 자주 본다
// (이 앱에서 Claude와 대화하는 동안에는 응답마다 값이 따라오므로 따로 요청하지 않는다).
const CODEX_REFRESH_MS = 5 * 60 * 1000;
const LIMITS_STALE_MS = 30 * 60 * 1000;
const limitFetches = new Map(); // agentId -> 진행 중인 확인

function storeAgentLimits(agentId, found) {
  if (!found || !found.limits || !found.limits.length) return;
  const known = state.agentLimits[agentId];
  if (known && found.at && known.at > found.at) return; // 이미 더 새 값을 알고 있다
  state.agentLimits[agentId] = { limits: found.limits, plan: found.plan || '', at: found.at || Date.now() };
  localStorage.setItem('agentLimits', JSON.stringify(state.agentLimits));
  for (const pane of state.panes.values()) renderUsageChip(pane);
  renderAgents();
}

// 에이전트의 한도 사용률을 가져온다. Codex는 기록 파일에서 읽고, Claude는 작은 요청을 한 번 보낸다.
// force가 아니면 Claude는 값이 없거나 오래됐을 때만 요청한다.
function fetchLimits(agent, force) {
  if (limitFetches.has(agent.id)) return limitFetches.get(agent.id);
  const job = (async () => {
    try {
      if (agent.history === 'codex') {
        // 기록 파일의 값(마지막으로 쓴 시점)을 먼저 보여 주고, 계정에 물어 지금 값으로 바꾼다.
        storeAgentLimits(agent.id, (await deck.initialUsage(agent.id)).codex);
        storeAgentLimits(agent.id, await deck.probeUsage(agent.id));
      } else if (agent.history === 'claude') {
        const known = state.agentLimits[agent.id];
        if (!force && known && Date.now() - known.at < LIMITS_STALE_MS) return;
        storeAgentLimits(agent.id, await deck.probeUsage(agent.id));
      }
    } catch {
      // 받아 오지 못해도 앱 사용에는 지장이 없다
    } finally {
      limitFetches.delete(agent.id);
    }
  })();
  limitFetches.set(agent.id, job);
  return job;
}

// 주기적으로 한도 사용률을 갱신한다. 한도가 초기화될 시각이 지났으면 바로 다시 확인한다.
function refreshLimitsPeriodically() {
  if (document.visibilityState !== 'visible') return; // 창을 보고 있지 않으면 요청을 아낀다
  for (const agent of state.config.agents) {
    if (agent.history === 'codex') {
      fetchLimits(agent, false);
    } else if (agent.history === 'claude' && agent.command) {
      const known = state.agentLimits[agent.id];
      const resetPassed = Boolean(known) && known.limits.some((limit) => limit.resetsAt && limit.resetsAt < Date.now());
      fetchLimits(agent, resetPassed);
    }
  }
}

function recordUsage(paneId, usage) {
  const merged = { ...(state.usage.get(paneId) || {}), ...usage };
  state.usage.set(paneId, merged);
  const entry = entryOf(paneId);
  if (entry && merged.limits && merged.limits.length) {
    state.agentLimits[entry.agentId] = { limits: merged.limits, plan: merged.plan || '', at: Date.now() };
    localStorage.setItem('agentLimits', JSON.stringify(state.agentLimits));
  }
  // 같은 에이전트의 다른 칸에도 새 한도 사용률을 반영한다.
  for (const pane of state.panes.values()) renderUsageChip(pane);
  renderAgents();
}

// ---------- 첨부 이미지 ----------

const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_IMAGES = 8;

function renderAttachments() {
  const box = $('#attachments');
  box.replaceChildren();
  box.classList.toggle('hidden', !state.attachments.length);
  state.attachments.forEach((image, index) => {
    const item = el('div', 'attachment');
    item.title = image.name;
    const img = el('img');
    img.src = `data:${image.mediaType};base64,${image.data}`;
    img.alt = image.name;
    const remove = el('button', '', '×');
    remove.title = '첨부 빼기';
    remove.addEventListener('click', () => {
      state.attachments.splice(index, 1);
      renderAttachments();
    });
    item.append(img, remove);
    box.append(item);
  });
}

function addAttachments(images) {
  const room = MAX_IMAGES - state.attachments.length;
  if (images.length > room) toast(`이미지는 한 번에 ${MAX_IMAGES}장까지 첨부할 수 있습니다.`);
  state.attachments.push(...images.slice(0, Math.max(0, room)));
  renderAttachments();
}

// 클립보드나 끌어다 놓은 이미지 파일을 첨부로 읽는다.
function readImageFiles(files) {
  const accepted = [];
  let skipped = 0;
  const jobs = [...files].map(
    (file) =>
      new Promise((resolve) => {
        if (!IMAGE_TYPES.includes(file.type) || file.size > MAX_IMAGE_BYTES) {
          skipped += 1;
          resolve();
          return;
        }
        const reader = new FileReader();
        reader.onload = () => {
          const data = String(reader.result).split(',')[1] || '';
          if (data) accepted.push({ name: file.name || '붙여넣은 이미지', mediaType: file.type, data });
          resolve();
        };
        reader.onerror = () => resolve();
        reader.readAsDataURL(file);
      }),
  );
  return Promise.all(jobs).then(() => {
    if (skipped) toast('PNG, JPG, GIF, WEBP 형식이고 5MB 이하인 이미지만 첨부할 수 있습니다.');
    if (accepted.length) addAttachments(accepted);
  });
}

async function pickImages() {
  const result = await deck.pickImages();
  if (result.skipped.length) toast(`첨부하지 못한 파일: ${result.skipped.join(', ')} (5MB 이하 이미지만 가능)`);
  if (result.images.length) addAttachments(result.images);
}

function insertIntoPrompt(text) {
  const prompt = $('#prompt');
  const start = prompt.selectionStart ?? prompt.value.length;
  const end = prompt.selectionEnd ?? prompt.value.length;
  const before = prompt.value.slice(0, start);
  const spacer = before && !/\s$/.test(before) ? ' ' : '';
  prompt.value = `${before}${spacer}${text}${prompt.value.slice(end)}`;
  autoGrow();
  prompt.focus();
}

// 입력창 왼쪽 + 버튼의 메뉴
function openComposerMenu(anchor) {
  const entry = entryOf(state.focusedId);
  const pane = state.panes.get(state.focusedId);
  const items = [
    { label: '이미지 첨부…', onClick: pickImages },
    {
      label: '파일 경로 넣기…',
      onClick: async () => {
        const paths = await deck.pickPaths({ directory: false, startPath: entry ? entry.cwd : undefined });
        if (paths.length) insertIntoPrompt(paths.map((file) => `\`${file}\``).join(' '));
      },
    },
    {
      label: '폴더 경로 넣기…',
      onClick: async () => {
        const paths = await deck.pickPaths({ directory: true, startPath: entry ? entry.cwd : undefined });
        if (paths.length) insertIntoPrompt(`\`${paths[0]}\``);
      },
    },
    {
      label: 'Git 변경 리뷰 요청 문구',
      onClick: () =>
        fillPrompt(
          '현재 작업 폴더의 커밋되지 않은 변경 사항(git status, git diff)을 리뷰해줘. 버그, 회귀, 빠진 테스트 위주로 봐줘.',
        ),
    },
  ];
  if (entry && pane) {
    const agent = agentOf(entry.agentId);
    const chatCapable = Boolean(chatKind(agent));
    items.push(null);
    items.push({ label: `${paneLabel(entry.id)} — 새 대화 시작`, onClick: () => startPane(pane) });
    if (pane.chat && agent.history) items.push({ label: '요약해 새 대화로 열기', onClick: () => carryOver(pane) });
    if (!pane.chat && agent.resumeCommand) {
      items.push({ label: '이 폴더의 최근 대화 이어 열기', onClick: () => startPane(pane, { resumeLatest: true }) });
    }
    if (chatCapable) {
      items.push({ label: pane.chat ? '터미널 화면으로 전환' : '채팅 화면으로 전환', onClick: () => pane.viewToggle.click() });
    }
    if (pane.chat) items.push({ label: '사용량 보기', onClick: () => showUsage(entry.agentId, entry.id, anchor, true) });
  }
  showMenu(anchor, items);
}

// ---------- 작업 상태 ----------

function setPaneState(pane, patch) {
  Object.assign(pane, patch);
  pane.status.className = `pane-state ${pane.busy ? 'busy' : pane.attention ? 'attention' : ''}`;
  pane.root.classList.toggle('busy', Boolean(pane.busy)); // 동작 중인 칸은 위쪽에 흐르는 줄이 보인다
  const waiting = pane.chat ? '확인 필요' : '출력 멈춤 · 확인 필요';
  const pendingResult = pane.waitingTasks && pane.waitingTasks.size > 0;
  const held = pane.heldTasks && pane.heldTasks.size > 0;
  pane.status.textContent = pane.busy ? '작업 중' : pane.attention ? waiting : held ? '사용량 멈춤' : pendingResult ? '결과 대기' : '';
  // 뒤에 있는 탭의 상태도 탭의 점으로 보인다.
  if ('busy' in patch || 'attention' in patch) refreshTabs();
}

// 알림에 넣을 답변 앞부분: 마크다운 기호와 코드 블록을 걷어 내고 몇 줄만 남긴다.
function previewText(text) {
  const plain = String(text || '')
    .replace(/```[\s\S]*?```/g, ' [코드] ')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^[ \t]*(#{1,6}|[-*+]|>|\d+\.)[ \t]+/gm, '')
    .replace(/[*_`~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return plain.length > 220 ? `${plain.slice(0, 220)}…` : plain;
}

// 창을 보고 있지 않을 때 Windows 알림으로 알린다. 알림을 누르면 그 칸으로 간다.
function notifyAway(pane, body) {
  if (document.hasFocus()) return;
  // 제목은 대화 이름(없으면 에이전트 · 폴더)으로, 어느 대화의 알림인지 바로 알 수 있게 한다.
  const title = conversationTitle(entryOf(pane.id));
  const note = new Notification(title ? `${agentOf(entryOf(pane.id).agentId).name} · ${title}`.slice(0, 80) : paneLabel(pane.id), { body });
  note.onclick = () => {
    deck.showWindow(); // 창을 닫아 숨겨 둔 상태일 수 있다
    window.focus();
    focusPane(pane.id);
  };
}

function armIdle(pane) {
  clearTimeout(pane.idleTimer);
  pane.idleTimer = setTimeout(() => {
    setPaneState(pane, { busy: false, attention: !document.hasFocus() });
    notifyAway(pane, '출력이 멈췄습니다. 작업이 끝났거나 입력을 기다리고 있습니다.');
    refreshHistory(); // 방금 끝난 대화의 제목과 순서를 반영한다
  }, IDLE_MS);
}

function markBusy(pane) {
  setPaneState(pane, { busy: true, attention: false });
  armIdle(pane);
}

window.addEventListener('focus', () => {
  for (const pane of state.panes.values()) {
    if (pane.attention) setPaneState(pane, { attention: false });
  }
});

// ---------- 메시지 보내기 ----------
// 보낸 메시지는 main의 대기열이 받는다. 칸이 응답 중이면 대기시키고, 말풍선은 대기열이 내는 이벤트로 그린다
// ('user': 처리 시작, 'queued': 대기). 에이전트끼리 주고받는 메시지도 같은 길로 온다.
function sendToChat(pane, text, images) {
  deck.sendChat({ paneId: pane.id, text, images }).catch((error) => {
    pane.chat.handle({ type: 'notice', text: `보내지 못했습니다: ${errorText(error)}` });
  });
}

// 대기열과 협업 이벤트를 그린다. 처리했으면 참.
function handleQueueEvent(pane, event) {
  if (event.type === 'user') {
    if (!pane.chat.startPending(event.id)) pane.chat.addUser(event.text, event.images || []);
    return true;
  }
  if (event.type === 'queued') {
    pane.chat.addPending(
      event.id,
      event.text,
      event.images || [],
      event.cancellable ? () => deck.cancelQueued({ paneId: pane.id, id: event.id }) : null,
      () => deck.interceptChat({ paneId: pane.id, id: event.id }),
    );
    return true;
  }
  if (event.type === 'dequeued') {
    pane.chat.removePending(event.id);
    return true;
  }
  if (event.type === 'queue_cleared') {
    pane.chat.clearPending();
    return true;
  }
  if (event.type === 'checkpoint') {
    // 답변이 파일을 바꿨다: 답변 끝에 요약을 달고, 패널이 닫혀 있으면 버튼에 점을 찍는다.
    pane.chat.showChanges(event.entry);
    if (state.gitOpen) {
      state.gitSnapshot = '';
      refreshGit();
    } else {
      $('#git-badge').classList.remove('hidden');
    }
    return true;
  }
  if (event.type === 'review_offer') {
    // 에이전트가 다른 에이전트에게 넘길 문서를 만들었다고 알렸다. 버튼만 보인다.
    pane.chat.offerReview(event.file, event.title || '');
    return true;
  }
  if (event.type === 'collab') {
    pane.chat.showTask(
      event.task,
      () => deck.cancelCollab(event.task.id),
      () => deck.continueReview(event.task.id),
    );
    // 다른 에이전트의 결과를 기다리는 동안 칸 머리글에 표시한다.
    const waiting = ['queued', 'running', 'needs_user'].includes(event.task.status);
    if (event.task.dir === 'out') {
      if (waiting) pane.waitingTasks.add(event.task.id);
      else pane.waitingTasks.delete(event.task.id);
      if (event.task.status === 'held') pane.heldTasks.add(event.task.id);
      else pane.heldTasks.delete(event.task.id);
      setPaneState(pane, {});
    }
    return true;
  }
  return false;
}

// ---------- 예상 질문 ----------
// 에이전트가 예측한 "다음에 보낼 말"을 입력창의 안내 글 자리에 보여 준다. 입력창이 비어 있을 때 Tab으로 채운다.
// 대상이 한 칸일 때만, 그 칸이 쉬고 있을 때만 보인다. 자동으로 보내지는 않는다.
let defaultPlaceholder = null;

function currentSuggestion() {
  if (state.targets.size !== 1) return '';
  const pane = state.panes.get([...state.targets][0]);
  return pane && pane.chat && !pane.busy && pane.suggestion ? pane.suggestion : '';
}

function updatePromptHint() {
  const prompt = $('#prompt');
  if (defaultPlaceholder === null) defaultPlaceholder = prompt.placeholder;
  const suggestion = currentSuggestion();
  prompt.placeholder = suggestion ? `${suggestion}    ⇥ Tab` : defaultPlaceholder;
  prompt.classList.toggle('suggested', Boolean(suggestion));
}

// main이 칸을 더했을 때(에이전트가 새 칸에서 검수를 맡긴 경우) 화면을 맞춘다.
deck.onConfigChanged((config) => applyConfig(config));

deck.onChatEvent(({ paneId, event }) => {
  const pane = state.panes.get(paneId);
  if (!pane || !pane.chat) return;
  if (event.type === 'session') {
    const entry = entryOf(paneId);
    if (entry) {
      if (!entry.conversationId && !state.config.ownConversations.includes(event.id)) {
        state.config.ownConversations.push(event.id);
      }
      entry.conversationId = event.id;
    }
    renderAgents();
    return;
  }
  if (event.type === 'usage') {
    recordUsage(paneId, event.usage);
    return;
  }
  if (event.type === 'suggestion') {
    pane.suggestion = event.text || '';
    updatePromptHint();
    return;
  }
  if (handleQueueEvent(pane, event)) return;
  pane.chat.handle(event);
  if (event.type === 'turn') {
    if (event.state === 'running') {
      pane.suggestion = '';
      if (!pane.busy) pane.answerBefore = pane.chat.lastAssistantText(); // 응답이 끝났을 때 새 답변인지 가리려고 기억해 둔다
      setPaneState(pane, { busy: true, attention: false });
    } else {
      if (event.continues) {
        refreshHistory();
        return; // 대기하던 다음 메시지를 main이 바로 보낸다. 아직 끝난 게 아니다.
      }
      setPaneState(pane, { busy: false, attention: !document.hasFocus() });
      updatePromptHint();
      // 이번 응답에서 새로 나온 답변이 있으면 그 앞부분을 알림에 함께 보낸다.
      const answer = pane.chat.lastAssistantText();
      const preview = answer && answer !== pane.answerBefore ? previewText(answer) : '';
      notifyAway(pane, event.error ? `응답이 중단되었습니다: ${event.error}` : preview || '응답이 끝났습니다.');
      refreshHistory();
      refreshSubs(pane);
    }
  } else if (event.type === 'permission') {
    const input = event.input || {};
    const what = [event.toolName, input.command || input.file_path || input.path || input.url || ''].filter(Boolean).join(': ');
    notifyAway(pane, `허용할지 묻고 있습니다${what ? ` — ${what.slice(0, 160)}` : ''}`);
  } else if (event.type === 'tool' && /^(Task|Agent|spawn_agent)$/.test(event.name || '')) {
    setTimeout(() => refreshSubs(pane), 2000); // 하위 에이전트가 기록을 만들 시간을 준다
  }
});

deck.onPtyData(({ paneId, data }) => {
  const pane = state.panes.get(paneId);
  if (!pane || !pane.term) return;
  pane.term.write(data);
  if (pane.busy) armIdle(pane);
});

deck.onPtyExit(({ paneId }) => {
  const pane = state.panes.get(paneId);
  if (!pane || !pane.term) return;
  clearTimeout(pane.idleTimer);
  setPaneState(pane, { busy: false, attention: false });
  pane.term.writeln('\r\n\x1b[90m[프로세스가 종료되었습니다. "새로 시작"을 누르면 다시 실행합니다.]\x1b[0m');
});

// ---------- 왼쪽: 에이전트별 대화 목록 ----------

function kindLabel(kind) {
  const found = state.historyKinds.find((k) => k.id === kind);
  return found ? found.label : kind;
}

// 새 대화를 바로 연다. 폴더는 묻지 않고 선택한 칸의 폴더(없으면 최근 폴더)를 쓴다.
// 쓸 폴더가 하나도 없는 첫 실행에서만 폴더를 고르게 한다. 폴더는 칸의 폴더 이름을 눌러 언제든 바꿀 수 있다.
async function newConversation(agent) {
  const focused = entryOf(state.focusedId);
  let cwd = (focused && focused.cwd) || state.config.recentFolders[0] || '';
  if (!cwd || !(await deck.folderExists(cwd))) cwd = await deck.pickFolder();
  if (cwd) openPane(agent.id, cwd);
}

function chooseFolder(anchor, onPick) {
  const recent = state.config.recentFolders;
  const items = recent.map((dir) => ({ label: baseName(dir) || dir, sub: dir, onClick: () => onPick(dir) }));
  if (items.length) items.push(null);
  items.push({
    label: '다른 폴더 선택…',
    onClick: async () => {
      const picked = await deck.pickFolder(recent[0]);
      if (picked) onPick(picked);
    },
  });
  showMenu(anchor, items);
}

// ---------- 고정한 대화 ----------

const PIN_ICON =
  '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<path d="M10 2l4 4-2.2.6-2.3 2.3.4 3.1-1 1L6.3 10.4 3 13.7l-.7-.7L5.6 9.7 3 7.1l1-1 3.1.4 2.3-2.3z"/></svg>';

function agentPins(agent) {
  return (state.config.pins || []).filter((pin) => pin.agentId === agent.id);
}

function isPinned(agent, id) {
  return (state.config.pins || []).some((pin) => pin.agentId === agent.id && pin.id === id);
}

// 고정 정보를 목록 항목 모양으로 바꾼다(최근 목록에서 밀려난 대화도 열 수 있게).
function pinAsItem(pin) {
  const live = (state.history || []).find((item) => item.id === pin.id && item.kind === pin.kind);
  return live || { kind: pin.kind, id: pin.id, title: pin.title, cwd: pin.cwd, updatedAt: 0, subs: [] };
}

async function togglePin(agent, item) {
  try {
    state.config = await deck.togglePin({ agentId: agent.id, kind: item.kind || '', id: item.id, title: item.title, cwd: item.cwd });
    renderAgents();
  } catch (error) {
    toast(errorText(error));
  }
}

// pin: { active, onToggle } — 있으면 행 오른쪽에 고정 표시를 단다.
const RENAME_ICON =
  '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.5 2.5l3 3L6 13l-3.5.5L3 10z"/></svg>';

// 사용자가 붙인 이름이 있으면 그것을, 없으면 원래 제목을 쓴다.
function titleOf(item) {
  return (state.config.titles && state.config.titles[item.id]) || item.title;
}

// 목록의 제목 자리에서 바로 이름을 고친다. Enter로 저장, Esc로 취소, 비우면 원래 제목으로 돌아간다.
function startRename(row, id, current) {
  const titleNode = row.querySelector('.h-title');
  const input = el('input', 'h-rename');
  input.type = 'text';
  input.value = current;
  input.maxLength = 120;
  input.spellcheck = false;
  state.renaming = true; // 고치는 동안에는 목록을 다시 그리지 않는다
  titleNode.replaceWith(input);
  input.focus();
  input.select();
  let done = false;
  const finish = async (save) => {
    if (done) return;
    done = true;
    state.renaming = false;
    if (save && input.value.trim() !== current) {
      try {
        state.config = await deck.setTitle({ id, title: input.value });
      } catch (error) {
        toast(errorText(error));
      }
    }
    renderAgents();
  };
  input.addEventListener('click', (e) => e.stopPropagation());
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter' && !e.isComposing) finish(true);
    else if (e.key === 'Escape') finish(false);
  });
  input.addEventListener('blur', () => finish(true));
}

// renameId: 대화 ID를 주면 이름을 고치는 버튼이 붙는다.
// openNew: 참이면 '새 칸에서 열기'를 메뉴에 넣는다(대화를 여는 행).
function historyRow({ color, title, meta, open, tooltip, onClick, pin, renameId, openNew }) {
  const row = el('div', `h-row ${open ? 'open' : ''}`);
  row.title = tooltip;
  const text = el('div', 'h-text');
  text.append(el('div', 'h-title', title), el('div', 'h-meta', meta));
  row.append(swatch(color), text);
  if (renameId) {
    const button = el('button', 'h-pin h-edit');
    button.innerHTML = RENAME_ICON;
    button.title = '이름 바꾸기';
    button.addEventListener('click', (e) => {
      e.stopPropagation();
      startRename(row, renameId, title);
    });
    row.append(button);
  }
  if (pin) {
    const button = el('button', `h-pin ${pin.active ? 'active' : ''}`);
    button.innerHTML = PIN_ICON;
    button.title = pin.active ? '고정 해제' : '고정';
    button.setAttribute('aria-pressed', String(pin.active));
    button.addEventListener('click', (e) => {
      e.stopPropagation();
      pin.onToggle();
    });
    row.append(button);
  }
  row.addEventListener('click', onClick);
  // 오른쪽 클릭: 이 대화로 할 수 있는 일을 커서 자리에 보여 준다.
  if (renameId || pin) {
    row.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const items = [{ label: openNew ? '열기' : '이 칸으로 이동', onClick: () => onClick({ ctrlKey: false }) }];
      if (openNew) items.push({ label: '새 칸에서 열기', onClick: () => onClick({ ctrlKey: true }) });
      items.push(null);
      if (renameId) items.push({ label: '이름 바꾸기', onClick: () => startRename(row, renameId, title) });
      if (pin) items.push({ label: pin.active ? '고정 해제' : '고정', onClick: () => pin.onToggle() });
      // 메뉴는 기준 요소 아래에 뜨므로, 커서 자리를 기준으로 넘긴다.
      const at = { left: e.clientX, right: e.clientX, top: e.clientY, bottom: e.clientY, width: 0, height: 0 };
      showMenu({ getBoundingClientRect: () => at }, items);
    });
  }
  return row;
}

function renderAgents() {
  renderStatusbar();
  for (const pane of state.panes.values()) renderPaneTitle(pane);
  renderTargets(); // 대화 이름이 바뀌었을 수 있다
  if (state.renaming) return;
  const list = $('#agent-list');
  const scroll = list.scrollTop;
  list.replaceChildren();
  const openConversations = new Map(); // 대화 ID -> 그 대화를 열고 있는 칸
  for (const entry of state.config.panes) {
    if (entry.conversationId) openConversations.set(entry.conversationId, entry.id);
  }

  for (const agent of state.config.agents) {
    const collapsed = state.collapsed.has(agent.id);
    const group = el('div', `agent-group ${collapsed ? 'collapsed' : ''}`);
    const head = el('div', 'agent-head');
    head.title = collapsed ? '클릭하면 대화 목록을 펼칩니다' : '클릭하면 대화 목록을 접습니다';
    head.addEventListener('click', () => {
      if (collapsed) state.collapsed.delete(agent.id);
      else state.collapsed.add(agent.id);
      localStorage.setItem('collapsedAgents', JSON.stringify([...state.collapsed]));
      renderAgents();
    });
    const add = el('button', 'agent-add', '＋');
    add.title = `${agent.name} 새 대화`;
    add.addEventListener('click', (e) => {
      e.stopPropagation();
      newConversation(agent);
    });
    // 오른쪽 클릭: 고정한 대화(이 앱에서 고정한 것 + 데스크톱 앱에서 고정한 것).
    add.addEventListener('contextmenu', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      const items = agentPins(agent).map(pinAsItem);
      try {
        for (const pin of await deck.desktopPins(agent.id)) {
          // 제목은 데스크톱 앱에서 보이는 이름을 쓴다.
          if (!items.some((item) => item.id === pin.id)) items.push({ ...pinAsItem(pin), title: pin.title });
        }
      } catch {
        // 데스크톱 앱 정보를 읽지 못하면 이 앱의 고정만 보여 준다.
      }
      showMenu(
        add,
        items.length
          ? items.map((item) => ({
              label: titleOf(item),
              sub: baseName(item.cwd),
              onClick: () => openConversation(item, agent, false),
            }))
          : [{ label: '고정한 대화 없음' }],
      );
    });
    const openCount = state.config.panes.filter((entry) => entry.agentId === agent.id).length;
    const label = el('span', 'agent-name', agent.name);
    if (collapsed && openCount) label.append(el('span', 'agent-count', `  열린 칸 ${openCount}`));
    const known = state.agentLimits[agent.id];
    const usageNode = el('span', 'agent-usage');
    if (known && known.limits.length) {
      usageNode.append(usageRing(Math.max(...known.limits.map((limit) => limit.usedPercent))));
      attachUsageHover(usageNode, agent.id, null);
    }
    head.append(el('span', 'agent-caret'), swatch(agent.color), label, usageNode, add);
    group.append(head);
    if (collapsed) {
      list.append(group);
      continue;
    }

    // 아직 기록에 잡히지 않은 열린 칸(막 시작한 새 대화 등)
    for (const entry of state.config.panes) {
      if (entry.agentId !== agent.id || (entry.conversationId && agent.history)) continue;
      group.append(
        historyRow({
          color: agent.color,
          title: entry.conversationId ? titleOf({ id: entry.conversationId, title: '진행 중인 대화' }) : '새 대화',
          renameId: entry.conversationId || undefined,
          meta: `${baseName(entry.cwd)} · 열려 있음`,
          open: true,
          tooltip: `${entry.cwd}\n클릭하면 이 칸으로 이동합니다`,
          onClick: () => focusPane(entry.id),
          pin: entry.conversationId
            ? {
                active: isPinned(agent, entry.conversationId),
                onToggle: () =>
                  togglePin(agent, {
                    kind: agent.history || '',
                    id: entry.conversationId,
                    title: `${agent.name} · ${baseName(entry.cwd)} · ${new Date().toLocaleDateString('ko-KR')}`,
                    cwd: entry.cwd,
                  }),
              }
            : undefined,
        }),
      );
    }

    // 대화 목록이 없는 에이전트: 고정해 둔 대화 중 지금 열려 있지 않은 것을 보여 준다.
    if (!agent.history) {
      for (const pin of agentPins(agent)) {
        if (openConversations.has(pin.id)) continue;
        const item = pinAsItem(pin);
        group.append(
          historyRow({
            color: agent.color,
            title: titleOf(pin),
            renameId: pin.id,
            openNew: true,
            meta: baseName(pin.cwd) || '폴더 알 수 없음',
            open: false,
            tooltip: `${titleOf(pin)}\n${pin.cwd}`,
            onClick: (e) => openConversation(item, agent, e.ctrlKey || e.metaKey),
            pin: { active: true, onToggle: () => togglePin(agent, item) },
          }),
        );
      }
    }

    if (agent.history) {
      const everything = (state.history || []).filter((item) => ownedBy(item, agent));
      const items = everything.filter((item) => !isAutomated(item));
      // 부모 대화 아래에 이미 보이는 것은 '다른 도구가 실행한 대화'에서 뺀다.
      const automated = everything.filter((item) => isAutomated(item) && !hasListedParent(item));
      const expanded = state.expanded.has(agent.id);
      // 고정한 대화는 맨 위에 둔다(최근 목록에서 밀려난 것도 저장해 둔 제목과 폴더로 보여 준다).
      const pinned = agentPins(agent).map(pinAsItem);
      const pinnedIds = new Set(pinned.map((item) => item.id));
      const rest = items.filter((item) => !pinnedIds.has(item.id));
      const shown = [...pinned, ...(expanded ? rest : rest.slice(0, HISTORY_COLLAPSED))];
      for (const item of shown) {
        const openIn = openConversations.get(item.id);
        group.append(
          historyRow({
            color: agent.color,
            title: titleOf(item),
            renameId: item.id,
            openNew: true,
            meta: [baseName(item.cwd) || '폴더 알 수 없음', item.updatedAt ? relativeTime(item.updatedAt) : ''].filter(Boolean).join(' · '),
            open: Boolean(openIn),
            tooltip: `${titleOf(item)}\n${item.cwd || '폴더 알 수 없음'}\n클릭: 이어서 열기 · Ctrl+클릭: 새 칸에서 열기`,
            onClick: (e) => openConversation(item, agent, e.ctrlKey || e.metaKey),
            pin: { active: pinnedIds.has(item.id), onToggle: () => togglePin(agent, item) },
          }),
        );
        // 이 대화가 띄운 하위 에이전트 가운데 지금 돌고 있는 것만 바로 아래에 접어 둔다.
        // 끝난 것은 대화 안의 작업 카드를 눌러 볼 수 있다.
        const children = childrenOf(item).filter((sub) => !sub.finished);
        if (children.length) {
          const opened = state.openSubs.has(item.id);
          const toggle = el('button', 'h-sub-toggle', `${opened ? '▾' : '▸'} 하위 에이전트 ${children.length}`);
          toggle.addEventListener('click', () => {
            if (opened) state.openSubs.delete(item.id);
            else state.openSubs.add(item.id);
            renderAgents();
          });
          group.append(toggle);
          if (opened) {
            for (const sub of children) {
              const row = el('button', `h-sub-row ${sub.finished ? '' : 'running'}`);
              row.title = [sub.title, sub.type, sub.finished ? relativeTime(sub.updatedAt) : '진행 중', '클릭하면 대화를 봅니다']
                .filter(Boolean)
                .join('\n');
              row.append(el('span', 'sub-chip-dot'), el('span', 'h-sub-text', sub.title));
              row.addEventListener('click', () => showSubagent(agent, item.id, sub));
              group.append(row);
            }
          }
        }
      }
      if (rest.length > HISTORY_COLLAPSED) {
        const more = el('button', 'h-more', expanded ? '접기' : `더 보기 (${rest.length - HISTORY_COLLAPSED})`);
        more.addEventListener('click', () => {
          if (expanded) state.expanded.delete(agent.id);
          else state.expanded.add(agent.id);
          renderAgents();
        });
        group.append(more);
      }
      if (!shown.length) {
        group.append(el('div', 'h-note', state.history ? '대화 기록이 없습니다.' : '기록을 읽는 중…'));
      }
      // 다른 도구가 자동으로 실행한 대화(다른 에이전트의 작업 흐름이 띄운 것 등)는 따로 접어 둔다.
      if (automated.length) {
        const shown = state.showAutomated.has(agent.id);
        const toggle = el('button', 'h-more h-group-toggle', `${shown ? '▾' : '▸'} 다른 도구가 실행한 대화 (${automated.length})`);
        toggle.title = '사람이 연 대화가 아니라 다른 프로그램이 자동으로 실행한 대화입니다. 부모 대화를 알 수 있으면 그 대화의 "하위 에이전트"에서도 볼 수 있습니다.';
        toggle.addEventListener('click', () => {
          if (shown) state.showAutomated.delete(agent.id);
          else state.showAutomated.add(agent.id);
          renderAgents();
        });
        group.append(toggle);
        if (shown) {
          for (const item of automated) {
            const row = historyRow({
              color: agent.color,
              title: titleOf(item),
              renameId: item.id,
              openNew: true,
              meta: `${baseName(item.cwd) || '폴더 알 수 없음'} · ${relativeTime(item.updatedAt)}`,
              open: Boolean(openConversations.get(item.id)),
              tooltip: `${item.title}\n${item.cwd || '폴더 알 수 없음'}\n자동 실행된 대화 · 클릭: 이어서 열기`,
              onClick: (e) => openConversation(item, agent, e.ctrlKey || e.metaKey),
            });
            row.classList.add('dim');
            group.append(row);
          }
        }
      }
    } else if (!state.config.panes.some((entry) => entry.agentId === agent.id)) {
      group.append(el('div', 'h-note', '대화 목록을 읽을 수 없는 CLI입니다. ＋로 시작하세요.'));
    }
    list.append(group);
  }
  list.scrollTop = scroll;
}

function focusPane(paneId) {
  const pane = state.panes.get(paneId);
  if (!pane) return;
  setFocus(paneId);
  if (pane.term) pane.term.focus();
  else $('#prompt').focus();
}

// 새로 시작한 대화가 기록에 나타나면 그 칸의 대화로 연결한다(다음 실행 때 이어 열기 위해).
function adoptNewConversations() {
  const claimed = new Set(state.config.panes.map((entry) => entry.conversationId).filter(Boolean));
  for (const entry of state.config.panes) {
    const pane = state.panes.get(entry.id);
    const kind = agentOf(entry.agentId).history;
    if (!pane || !pane.started || entry.conversationId || !kind || !pane.knownIds) continue;
    const fresh = state.history.filter(
      (item) =>
        ownedBy(item, agentOf(entry.agentId)) &&
        samePath(item.cwd, entry.cwd) &&
        !pane.knownIds.has(item.id) &&
        !claimed.has(item.id) &&
        item.updatedAt >= pane.startedAt - 5000,
    );
    if (fresh.length !== 1) continue; // 어느 대화인지 확실할 때만
    entry.conversationId = fresh[0].id;
    claimed.add(fresh[0].id);
    deck.setPaneConversation({ paneId: entry.id, conversationId: fresh[0].id });
  }
}

let historyBusy = false;
async function refreshHistory() {
  if (historyBusy) return;
  historyBusy = true;
  try {
    const items = await deck.historyAll();
    items.sort((a, b) => b.updatedAt - a.updatedAt);
    state.history = items;
    adoptNewConversations();
    renderAgents();
    for (const pane of state.panes.values()) if (pane.chat) refreshSubs(pane);
  } finally {
    historyBusy = false;
  }
}

// 목록에서 고른 대화를 연다. 같은 에이전트의 칸이 있으면 그 칸을 전환하고, 없거나 Ctrl+클릭이면 새 칸을 만든다.
async function openConversation(item, agent, forceNewPane) {
  const openEntry = state.config.panes.find((entry) => entry.conversationId === item.id);
  if (openEntry) {
    focusPane(openEntry.id);
    return;
  }

  // 방금 전까지 기록이 바뀐 대화는 다른 프로그램(데스크톱 앱, 다른 터미널)에서 진행 중일 수 있다.
  // 두 곳에서 같은 대화를 이어 가면 기록이 섞이므로 먼저 묻는다.
  if (Date.now() - item.updatedAt < 2 * 60 * 1000) {
    const message =
      `"${item.title}"\n\n이 대화는 방금 전까지 기록이 바뀌었습니다. 다른 프로그램에서 진행 중인 대화라면 ` +
      '여기서 이어 가지 마세요. 두 곳에서 동시에 쓰면 기록이 섞입니다.\n\n그래도 열까요?';
    if (!deck.confirm(message)) return;
  }

  let cwd = item.cwd;
  if (!cwd || !(await deck.folderExists(cwd))) {
    const where = cwd ? `폴더를 찾을 수 없습니다:\n${cwd}` : '이 대화의 폴더를 알 수 없습니다.';
    const message = `${where}\n\n폴더가 옮겨졌다면 새 위치를 골라 주세요. CLI에 따라 옮겨진 폴더에서는 이어 열기가 안 될 수 있습니다.`;
    if (!deck.confirm(message)) return;
    cwd = await deck.pickFolder(state.config.recentFolders[0]);
    if (!cwd) return;
  }

  const sameAgent = state.config.panes.filter((entry) => entry.agentId === agent.id);
  const targetEntry = forceNewPane ? null : sameAgent.find((entry) => entry.id === state.focusedId) || sameAgent[0];
  if (!targetEntry) {
    await openPane(agent.id, cwd, item.id);
    return;
  }

  const pane = state.panes.get(targetEntry.id);
  if (pane.busy && !deck.confirm(`"${paneLabel(pane.id)}" 칸이 작업 중입니다. 중단하고 고른 대화로 전환할까요?`)) {
    return;
  }
  if (!samePath(targetEntry.cwd, cwd)) {
    pane.started = true; // 폴더만 바꾸고, 실행은 아래에서 고른 대화로 한다
    applyConfig(await deck.setPaneCwd({ paneId: pane.id, cwd }));
  }
  await startPane(pane, { resumeId: item.id });
  focusPane(pane.id);
}

// ---------- 입력창 ----------

function renderTargets() {
  updatePromptHint();
  const box = $('#targets');
  box.replaceChildren();
  const send = $('#send');
  const entries = state.config.panes;
  if (!entries.length) {
    send.textContent = '보내기';
    return;
  }
  for (const entry of entries) {
    const selected = state.targets.has(entry.id);
    const chip = el('button', `target ${selected ? 'selected' : ''}`);
    chip.setAttribute('aria-pressed', String(selected));
    // 대화 이름이 있으면 그것으로 보여 준다(같은 에이전트·폴더의 칸이 여럿일 때 구분하기 쉽다).
    const title = conversationTitle(entry);
    chip.title = title ? `${paneLabel(entry.id)}
${title}` : paneLabel(entry.id);
    chip.append(swatch(agentOf(entry.agentId).color), el('span', 'target-text', title || paneLabel(entry.id)));
    chip.addEventListener('click', () => {
      if (state.targets.has(entry.id)) state.targets.delete(entry.id);
      else state.targets.add(entry.id);
      renderTargets();
    });
    box.append(chip);
  }
  if (entries.length > 1) {
    const all = el('button', 'target all', '전체');
    all.addEventListener('click', () => {
      state.targets = new Set(entries.map((p) => p.id));
      renderTargets();
    });
    box.append(all);
  }
  const count = state.targets.size;
  send.textContent = count > 1 ? `${count}곳에 보내기` : '보내기';
}

function autoGrow() {
  const prompt = $('#prompt');
  prompt.style.height = 'auto';
  prompt.style.height = `${Math.min(220, Math.max(70, prompt.scrollHeight + 2))}px`;
}

function fillPrompt(text) {
  const prompt = $('#prompt');
  prompt.value = text;
  autoGrow();
  prompt.focus();
}

function sendPrompt() {
  const prompt = $('#prompt');
  const images = state.attachments.map((image) => ({ mediaType: image.mediaType, data: image.data }));
  const text = prompt.value.trim() || (images.length ? '첨부한 이미지를 확인해줘.' : '');
  if (!text) return;
  const panes = state.config.panes.filter((p) => state.targets.has(p.id)).map((p) => state.panes.get(p.id));
  if (!panes.length) {
    toast('보낼 대상을 하나 이상 고르세요.');
    return;
  }
  const terminals = panes.filter((pane) => !pane.chat);
  if (images.length && terminals.length) {
    toast(`${terminals.map((pane) => paneLabel(pane.id)).join(', ')} 칸은 터미널 화면이라 이미지를 보낼 수 없습니다. 대상에서 빼거나 채팅 화면으로 전환하세요.`);
    return;
  }
  for (const pane of panes) {
    if (pane.chat) {
      const send = () => sendToChat(pane, text, images);
      // 대화 중간을 보고 있었다면 최신 내용으로 돌아간 뒤에 보낸다.
      if (pane.chat.isDetached()) showLatest(pane).then(send);
      else send();
      continue;
    }
    // term.paste는 CLI가 켜 둔 bracketed paste 모드를 따라 여러 줄을 한 번에 넣어 준다.
    pane.term.paste(text);
    setTimeout(() => {
      deck.writePty({ paneId: pane.id, data: '\r' });
      markBusy(pane);
    }, 250);
  }
  prompt.value = '';
  state.attachments = [];
  renderAttachments();
  autoGrow();
}

// ---------- 대화 안에서 찾기 ----------

const SEARCH_ICON =
  '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><circle cx="7" cy="7" r="4.2"/><path d="M10.2 10.2L13.5 13.5"/></svg>';
const TOOL_ICON =
  '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 4L2 8l3 4M11 4l3 4-3 4"/></svg>';

// 그 칸의 대화를 기록에서 찾을 수 있는지(대화가 정해져 있고, 기록을 읽을 수 있는 에이전트인지)
function searchTarget(pane) {
  const entry = entryOf(pane.id);
  const agent = entry ? agentOf(entry.agentId) : null;
  if (!pane.chat || !entry || !entry.conversationId || !agent || !agent.history) return null;
  return { kind: agent.history, id: entry.conversationId };
}

function buildPaneSearch(pane) {
  const box = el('div', 'pane-search hidden');
  const bar = el('div', 'pane-search-bar');
  const icon = el('span', 'pane-search-icon');
  icon.innerHTML = SEARCH_ICON;
  const input = el('input', 'pane-search-input');
  input.type = 'text';
  input.placeholder = '검색';
  input.spellcheck = false;
  const count = el('span', 'pane-search-count');
  const tools = el('button', 'pane-search-tools');
  tools.type = 'button';
  tools.title = '도구 내용 포함';
  tools.innerHTML = TOOL_ICON;
  const close = el('button', 'pane-search-close', '×');
  close.type = 'button';
  const results = el('div', 'pane-search-results hidden');
  bar.append(icon, input, count, tools, close);
  box.append(bar, results);
  pane.search = { box, input, count, tools, results, seq: 0, timer: 0 };

  input.addEventListener('input', () => {
    clearTimeout(pane.search.timer);
    pane.search.timer = setTimeout(() => runPaneSearch(pane), 250);
  });
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Escape') closePaneSearch(pane);
    else if (e.key === 'Enter') {
      clearTimeout(pane.search.timer);
      runPaneSearch(pane);
    }
  });
  input.addEventListener('focus', () => {
    if (results.children.length) results.classList.remove('hidden');
  });
  tools.addEventListener('click', () => {
    tools.classList.toggle('on');
    runPaneSearch(pane);
  });
  close.addEventListener('click', () => closePaneSearch(pane));
  return box;
}

function openPaneSearch(pane) {
  if (!pane.search || !searchTarget(pane)) return;
  pane.search.box.classList.remove('hidden');
  pane.search.input.focus();
  pane.search.input.select();
}

function closePaneSearch(pane) {
  if (!pane.search) return;
  pane.search.seq += 1;
  pane.search.box.classList.add('hidden');
  pane.search.results.classList.add('hidden');
}

async function runPaneSearch(pane) {
  const search = pane.search;
  const target = searchTarget(pane);
  const query = search.input.value.trim();
  const seq = ++search.seq;
  if (!target || query.length < 2) {
    search.results.replaceChildren();
    search.results.classList.add('hidden');
    search.count.textContent = '';
    return;
  }
  search.box.classList.add('busy');
  let found = { total: 0, results: [] };
  try {
    found = await deck.searchConversation({ ...target, query, tools: search.tools.classList.contains('on') });
  } catch {
    // 찾지 못한 것으로 본다.
  }
  if (seq !== search.seq) return;
  search.box.classList.remove('busy');
  search.count.textContent = String(found.total);
  search.results.replaceChildren(
    ...found.results.map((result) => {
      const row = el('button', `pane-search-row ${result.type}`);
      row.type = 'button';
      const text = el('span', 'pane-search-text');
      const lower = result.snippet.toLowerCase();
      const index = lower.indexOf(query.toLowerCase());
      if (index < 0) text.textContent = result.snippet;
      else {
        const mark = el('mark', 'search-mark', result.snippet.slice(index, index + query.length));
        text.append(result.snippet.slice(0, index), mark, result.snippet.slice(index + query.length));
      }
      row.append(text);
      if (result.at) row.append(el('span', 'pane-search-time', relativeTime(result.at)));
      row.addEventListener('click', () => jumpToResult(pane, result, query));
      return row;
    }),
  );
  search.results.classList.toggle('hidden', !found.results.length);
}

// 찾은 지점으로 화면을 옮긴다. 거기서 위아래로 스크롤하면 앞뒤 내용이 이어서 불러와진다.
async function jumpToResult(pane, result, query) {
  const target = searchTarget(pane);
  if (!target) return;
  const page = await deck.transcriptAt({ ...target, offset: result.offset });
  pane.chat.load(page, true, { highlight: query });
  pane.search.results.classList.add('hidden');
  if (pane.syncBottom) pane.syncBottom();
}

// 대화의 최신 내용으로 돌아간다.
async function showLatest(pane) {
  const target = searchTarget(pane);
  if (!target) return;
  pane.chat.load(await deck.transcriptPage(target), true);
  if (pane.syncBottom) pane.syncBottom();
}

// ---------- 에이전트 관리 ----------

const PALETTE = ['#d98a5f', '#5fb6a8', '#6c9cff', '#c58af9', '#e5b567', '#e06c95', '#7fc66b'];

// 자주 쓰는 CLI의 기본값. 에이전트를 추가할 때 고르면 각 칸이 채워진다.
const PRESETS = [
  {
    label: 'Claude Code',
    name: 'Claude',
    command: 'claude',
    color: '#d98a5f',
    history: 'claude',
    resumeCommand: 'claude --continue',
    updatePackage: '@anthropic-ai/claude-code',
  },
  {
    label: 'Codex',
    name: 'Codex',
    command: 'codex',
    color: '#5fb6a8',
    history: 'codex',
    resumeCommand: 'codex resume --last',
    updatePackage: '@openai/codex',
  },
  {
    // Google이 개인 계정의 Gemini CLI 로그인을 종료하고 Antigravity CLI(agy)로 옮기게 했다.
    label: 'Antigravity',
    name: 'Antigravity',
    command: 'agy',
    color: '#6c9cff',
    history: '', // 대화 기록 저장 형식을 아직 확인하지 못했다
    resumeCommand: 'agy --continue',
    updatePackage: '', // npm 패키지가 아니라 자체 설치 프로그램으로 설치한다
  },
  {
    label: 'Gemini CLI (API 키)',
    name: 'Gemini',
    command: 'gemini',
    color: '#8ab4f8',
    history: 'gemini',
    resumeCommand: 'gemini --resume latest',
    updatePackage: '@google/gemini-cli',
  },
  {
    label: 'Grok',
    name: 'Grok',
    command: 'grok',
    color: '#c58af9',
    history: '', // 대화 기록 형식이 공개되어 있지 않다
    resumeCommand: 'grok --continue',
    updatePackage: '', // 설치 방식에 따라 다르므로 비워 둔다
  },
];

function agentRow(agent) {
  const row = el('div', 'agent-row');
  row.dataset.id = agent.id || '';
  const color = el('input');
  color.type = 'color';
  color.value = agent.color;
  // 아바타: 누르면 그림을 고르고, 옆 칸에 글자나 이모지를 적는다.
  const picture = el('button', 'icon-pick');
  picture.type = 'button';
  picture.title = '그림 고르기 (우클릭: 지우기)';
  const glyph = el('input', 'glyph');
  glyph.type = 'text';
  glyph.maxLength = 8;
  glyph.title = '글자나 이모지';
  const image = String(agent.icon || '').startsWith('data:image/');
  row.dataset.image = image ? agent.icon : '';
  glyph.value = image ? '' : agent.icon || '';
  const file = el('input');
  file.type = 'file';
  file.accept = 'image/png,image/jpeg,image/webp,image/gif,image/svg+xml';
  const preview = () => {
    picture.style.background = row.dataset.image ? `center / cover no-repeat url("${row.dataset.image}")` : color.value;
    picture.textContent = row.dataset.image ? '' : glyph.value.trim() || name.value.trim().slice(0, 1).toUpperCase();
  };
  picture.addEventListener('click', () => file.click());
  picture.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    row.dataset.image = '';
    preview();
  });
  file.addEventListener('change', async () => {
    const chosen = file.files && file.files[0];
    file.value = '';
    if (!chosen) return;
    try {
      row.dataset.image = await avatarImage(chosen);
      glyph.value = '';
      preview();
    } catch {
      toast('그림을 읽지 못했습니다.');
    }
  });
  glyph.addEventListener('input', () => {
    if (glyph.value.trim()) row.dataset.image = '';
    preview();
  });
  color.addEventListener('input', preview);
  const name = el('input', 'name');
  name.type = 'text';
  name.addEventListener('input', preview);
  name.placeholder = '예: Antigravity';
  name.value = agent.name;
  const command = el('input', 'cmd command');
  command.type = 'text';
  command.placeholder = '예: agy (비우면 빈 셸)';
  command.value = agent.command;
  command.spellcheck = false;
  const history = el('select', 'history');
  history.title = '왼쪽 목록에 이 CLI의 예전 대화를 보여 줄 방식';
  for (const kind of [{ id: '', label: '없음' }, ...state.historyKinds]) {
    const option = el('option', '', kind.label);
    option.value = kind.id;
    history.append(option);
  }
  history.value = agent.history || '';
  const resume = el('input', 'cmd resume');
  resume.type = 'text';
  resume.placeholder = '예: grok --continue';
  resume.value = agent.resumeCommand || '';
  resume.spellcheck = false;
  const update = el('input', 'cmd update');
  update.type = 'text';
  update.placeholder = '예: @openai/codex';
  update.title = '앱을 켤 때 자동으로 업데이트할 npm 패키지 이름. 비우면 업데이트하지 않습니다.';
  update.value = agent.updatePackage || '';
  update.spellcheck = false;
  history.addEventListener('change', () => {
    const preset = PRESETS.find((item) => item.history && item.history === history.value);
    if (!preset) return;
    if (!name.value.trim()) name.value = preset.name;
    if (!command.value.trim()) command.value = preset.command;
    if (!resume.value.trim()) resume.value = preset.resumeCommand;
    if (!update.value.trim()) update.value = preset.updatePackage;
  });
  const remove = el('button', 'pane-close', '×');
  remove.title = '삭제';
  remove.addEventListener('click', () => row.remove());
  row.append(color, picture, glyph, name, command, history, resume, update, remove);
  preview();
  return row;
}

// 고른 그림을 가운데 맞춰 96px 정사각형으로 줄인다(설정 파일에 그대로 저장된다).
async function avatarImage(file) {
  const bitmap = await createImageBitmap(file);
  const canvas = document.createElement('canvas');
  canvas.width = 96;
  canvas.height = 96;
  const side = Math.min(bitmap.width, bitmap.height);
  canvas
    .getContext('2d')
    .drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, 96, 96);
  bitmap.close();
  return canvas.toDataURL('image/png');
}

function openAgentsModal() {
  $('#agents-rows').replaceChildren(...state.config.agents.map(agentRow));
  $('#auto-update').checked = state.config.autoUpdate !== false;
  $('#agents-modal').classList.remove('hidden');
}

function closeAgentsModal() {
  $('#agents-modal').classList.add('hidden');
}

async function saveAgents() {
  const list = [...document.querySelectorAll('#agents-rows .agent-row')].map((row) => ({
    id: row.dataset.id,
    color: row.querySelector('input[type=color]').value,
    icon: row.dataset.image || row.querySelector('input.glyph').value.trim(),
    name: row.querySelector('input.name').value.trim(),
    command: row.querySelector('input.command').value.trim(),
    history: row.querySelector('select.history').value,
    resumeCommand: row.querySelector('input.resume').value.trim(),
    updatePackage: row.querySelector('input.update').value.trim(),
  }));
  if (!list.length) {
    toast('에이전트가 하나 이상 있어야 합니다.');
    return;
  }
  if (list.some((agent) => !agent.name)) {
    toast('이름이 비어 있는 에이전트가 있습니다.');
    return;
  }
  const keep = new Set(list.map((agent) => agent.id).filter(Boolean));
  const inUse = state.config.agents.filter(
    (agent) => !keep.has(agent.id) && state.config.panes.some((p) => p.agentId === agent.id),
  );
  if (inUse.length) {
    const names = inUse.map((agent) => agent.name).join(', ');
    if (!deck.confirm(`${names}를 삭제하면 이 에이전트를 쓰는 칸이 모두 닫히고 CLI가 종료됩니다. 계속할까요?`)) return;
  }
  applyConfig(await deck.saveAgents(list));
  closeAgentsModal();
  refreshHistory();
  toast('저장했습니다.');
}

// ---------- Git 패널 (선택한 칸의 폴더) ----------

function fileCodeClass(file) {
  if (file.untracked || file.x === 'A') return 'add';
  if (file.x === 'D' || file.y === 'D') return 'del';
  return '';
}

function renderGit(info, entry) {
  const body = $('#git-body');
  body.replaceChildren();
  if (!entry) {
    body.append(el('div', 'git-empty', '칸을 선택하면 그 폴더의 저장소 상태가 표시됩니다.'));
    return;
  }
  body.append(el('div', 'git-folder', entry.cwd));
  if (!info || !info.repo) {
    body.append(el('div', 'git-empty', '이 폴더는 Git 저장소가 아닙니다.'));
    return;
  }

  body.append(el('div', 'git-branch', info.branch || '(브랜치 없음)'));
  const sync = [];
  if (info.upstream) sync.push(info.upstream);
  if (info.ahead) sync.push(`↑${info.ahead}`);
  if (info.behind) sync.push(`↓${info.behind}`);
  body.append(el('div', 'git-sub', sync.length ? sync.join('  ') : '업스트림 없음'));

  // 변경 파일
  const changes = el('div', 'git-section');
  changes.append(el('h3', '', `변경 파일 (${info.files.length})`));
  if (!info.files.length) changes.append(el('div', 'git-empty', '변경 사항이 없습니다.'));
  for (const file of info.files) {
    const isDir = file.path.endsWith('/');
    const row = el('div', `git-row ${isDir ? '' : 'clickable'}`);
    row.append(
      el('span', `git-code ${fileCodeClass(file)}`, `${file.x}${file.y}`.trim() || '·'),
      el('span', 'git-path', file.path),
    );
    if (!isDir) row.addEventListener('click', () => openDiff(entry.cwd, file));
    changes.append(row);
  }
  if (info.files.length) {
    const actions = el('div', 'git-actions');
    const button = el('button', 'btn ghost small', '변경 리뷰 요청 작성');
    button.title = '리뷰 요청 문구를 입력창에 채웁니다. 보낼 대상은 입력창에서 고릅니다.';
    button.addEventListener('click', () =>
      fillPrompt(
        '현재 작업 폴더의 커밋되지 않은 변경 사항(git status, git diff)을 리뷰해줘. 버그, 회귀, 빠진 테스트 위주로 봐줘.',
      ),
    );
    actions.append(button);
    changes.append(actions);
  }
  body.append(changes);

  // 워크트리
  if (info.worktrees.length > 1) {
    const section = el('div', 'git-section');
    section.append(el('h3', '', '워크트리'));
    const agent = agentOf(entry.agentId);
    for (const tree of info.worktrees) {
      const row = el('div', 'git-row clickable');
      row.title = `${tree.path}\n클릭하면 이 워크트리에서 ${agent.name} 새 칸을 엽니다`;
      row.append(el('span', 'git-hash wrap', tree.branch || '-'), el('span', 'git-path', tree.path));
      row.addEventListener('click', () => openPane(entry.agentId, tree.path.replace(/\//g, '\\')));
      section.append(row);
    }
    body.append(section);
  }

  // 최근 커밋
  const commits = el('div', 'git-section');
  commits.append(el('h3', '', '최근 커밋'));
  if (!info.commits.length) commits.append(el('div', 'git-empty', '커밋이 없습니다.'));
  for (const commit of info.commits) {
    const row = el('div', 'git-row');
    row.title = `${commit.author} · ${commit.when}`;
    row.append(
      el('span', 'git-hash', commit.hash),
      el('span', 'git-path', commit.subject),
      el('span', 'git-when', commit.when),
    );
    commits.append(row);
  }
  body.append(commits);
}

async function refreshGit() {
  if (!state.gitOpen) return;
  const entry = entryOf(state.focusedId);
  if (!entry) {
    state.gitSnapshot = '';
    renderGit(null, null);
    return;
  }
  const tab = state.sideTab;
  const info = tab === 'git' ? await deck.gitOverview(entry.cwd) : await deck.checkpointList(entry.cwd);
  const current = entryOf(state.focusedId);
  if (!current || current.id !== entry.id || current.cwd !== entry.cwd || tab !== state.sideTab) return; // 그 사이 선택이 바뀜
  const snapshot = JSON.stringify([tab, entry.cwd, entry.agentId, info]);
  if (snapshot === state.gitSnapshot) return;
  state.gitSnapshot = snapshot;
  if (tab === 'git') renderGit(info, entry);
  else renderChanges(info, entry);
}

// ---------- 변경 탭: 답변마다 바꾼 파일과 되돌리기 ----------

function setSideTab(tab) {
  state.sideTab = tab === 'git' ? 'git' : 'changes';
  localStorage.setItem('sideTab', state.sideTab);
  $('#tab-changes').classList.toggle('active', state.sideTab === 'changes');
  $('#tab-git').classList.toggle('active', state.sideTab === 'git');
  state.gitSnapshot = '';
  refreshGit();
}

function renderChanges(entries, entry) {
  const body = $('#git-body');
  body.replaceChildren();
  body.append(el('div', 'git-folder', entry.cwd));
  if (!entries.length) {
    body.append(el('div', 'git-empty', '답변이 파일을 바꾸면 여기에 나옵니다.'));
    return;
  }
  for (const item of entries) {
    const restored = item.kind === 'restore';
    const card = el('div', `cp-entry ${restored ? 'restored' : ''}`);
    card.dataset.id = item.id;
    const head = el('div', 'cp-head');
    const agent = state.config.agents.find((found) => found.id === item.agentId);
    const dot = el('span', 'cp-dot', restored ? '↶' : '');
    if (!restored) dot.style.background = agent ? agent.color : 'var(--muted)';
    const title = el('span', 'cp-title', (restored ? '되돌림 · ' : '') + (item.title || (agent ? agent.name : '답변')));
    title.title = item.title || '';
    const add = item.files.reduce((sum, file) => sum + file.add, 0);
    const del = item.files.reduce((sum, file) => sum + file.del, 0);
    const undo = el('button', 'icon-btn cp-undo', '↶');
    undo.type = 'button';
    undo.title = restored ? '이 되돌리기 전으로 (되돌리기 취소)' : '이 답변 전으로 되돌리기';
    undo.setAttribute('aria-label', undo.title);
    undo.addEventListener('click', () => restoreCheckpoint(entry.cwd, item));
    head.append(dot, title, undo);
    const meta = el('div', 'cp-meta');
    if (agent) {
      const who = el('span', 'cp-agent', agent.name);
      who.style.color = agent.color;
      meta.append(who);
    }
    // 대화 이름: 기록에 남은 대화 ID로 찾고, 예전 기록은 그 칸의 지금 대화 이름을 쓴다.
    const history = item.conversationId && (state.history || []).find((found) => found.id === item.conversationId);
    const talk = item.conversationId
      ? titleOf({ id: item.conversationId, title: history ? history.title : '' }) || ''
      : conversationTitle(entryOf(item.paneId));
    if (talk) {
      const name = el('span', 'cp-talk', talk);
      name.title = talk;
      meta.append(name);
    }
    meta.append(el('span', '', relativeTime(item.at)), el('span', '', `파일 ${item.files.length}`), el('span', 'add', `+${add}`), el('span', 'del', `−${del}`));
    card.append(head, meta);
    for (const file of item.files) {
      const row = el('div', 'git-row clickable');
      const slash = file.path.lastIndexOf('/');
      const name = el('span', 'git-path');
      name.append(el('span', 'cp-dir', slash >= 0 ? file.path.slice(0, slash + 1) : ''), file.path.slice(slash + 1));
      name.title = file.path;
      row.append(
        el('span', `git-code ${file.status === 'A' ? 'add' : file.status === 'D' ? 'del' : ''}`, file.status),
        name,
        el('span', 'cp-count add', file.add ? `+${file.add}` : ''),
        el('span', 'cp-count del', file.del ? `−${file.del}` : ''),
      );
      row.addEventListener('click', () => openCheckpointDiff(entry.cwd, item, file));
      card.append(row);
    }
    body.append(card);
  }
}

async function restoreCheckpoint(cwd, item) {
  const preview = await deck.checkpointPreview({ cwd, id: item.id });
  if (preview.error) {
    toast(preview.error);
    return;
  }
  if (!preview.files.length) {
    toast('이미 그 상태입니다.');
    return;
  }
  const names = preview.files.slice(0, 8).map((file) => `  ${file.status === 'D' ? '삭제' : file.status === 'A' ? '복원' : '수정'}  ${file.path}`);
  if (preview.files.length > 8) names.push(`  … 외 ${preview.files.length - 8}개`);
  const ask = `파일 ${preview.files.length}개를 ${item.kind === 'restore' ? '되돌리기 전' : '이 답변 전'} 상태로 되돌릴까요?\n대화는 그대로이고 파일만 바뀝니다. 되돌린 뒤에도 다시 취소할 수 있습니다.\n\n${names.join('\n')}`;
  if (!deck.confirm(ask)) return;
  const result = await deck.checkpointRestore({ cwd, id: item.id });
  if (result.error) toast(result.files ? `${result.error} (${result.files.length}개는 되돌렸습니다)` : result.error);
  else toast(`파일 ${result.files.length}개를 되돌렸습니다.`);
  state.gitSnapshot = '';
  refreshGit();
}

// 대화의 변경 요약을 눌렀다: 패널을 열고 그 답변을 보여 준다.
async function showChangeEntry(id) {
  state.sideTab = 'changes';
  localStorage.setItem('sideTab', 'changes');
  $('#tab-changes').classList.add('active');
  $('#tab-git').classList.remove('active');
  state.gitSnapshot = '';
  if (state.gitOpen) await refreshGit();
  else setGitOpen(true);
  for (let i = 0; i < 20 && !document.querySelector(`.cp-entry[data-id="${id}"]`); i += 1) await new Promise((resolve) => setTimeout(resolve, 100));
  const card = document.querySelector(`.cp-entry[data-id="${id}"]`);
  if (!card) return;
  card.scrollIntoView({ block: 'nearest' });
  card.classList.add('flash');
  setTimeout(() => card.classList.remove('flash'), 1600);
}

function openCheckpointDiff(cwd, item, file) {
  showDiff(file.path, { cwd, file: file.path, answer: true }, deck.checkpointDiff({ cwd, id: item.id, file: file.path }));
}

function setSideOpen(open) {
  $('#app').classList.toggle('side-closed', !open);
  $('#toggle-side').classList.toggle('active', open);
  localStorage.setItem('sideOpen', open ? '1' : '0');
}

function setGitOpen(open) {
  state.gitOpen = open;
  $('#app').classList.toggle('git-open', open);
  $('#toggle-git').classList.toggle('active', open);
  localStorage.setItem('gitOpen', open ? '1' : '0');
  if (open) {
    $('#git-badge').classList.add('hidden');
    state.gitSnapshot = '';
    refreshGit();
  }
}

function openDiff(cwd, file) {
  return showDiff(file.path, { cwd, file: file.path }, deck.gitDiff({ cwd, file: file.path, untracked: file.untracked }));
}

async function showDiff(title, target, loading) {
  state.diff = target;
  $('#diff-title').textContent = title;
  const body = $('#diff-body');
  body.textContent = '불러오는 중…';
  $('#diff-modal').classList.remove('hidden');
  const text = (await loading.catch(() => '')) || '(변경 내용 없음)';
  if (state.diff !== target) return; // 그 사이 다른 것을 열었다
  body.replaceChildren();
  for (const line of text.split('\n')) {
    let cls = '';
    if (line.startsWith('@@')) cls = 'hunk';
    else if (/^(diff |index |--- |\+\+\+ |new file|deleted file|similarity|rename )/.test(line)) cls = 'meta';
    else if (line.startsWith('+')) cls = 'add';
    else if (line.startsWith('-')) cls = 'del';
    body.append(el('span', cls, `${line}\n`));
  }
}

function closeDiff() {
  $('#diff-modal').classList.add('hidden');
  state.diff = null;
}

// ---------- 시작 ----------

async function init() {
  state.config = await deck.getConfig();
  state.historyKinds = await deck.historyKinds();
  state.modeCatalog = await deck.modeCatalog();
  loadModelCatalog();

  setupMenubar();
  checkAppUpdate(false);
  setInterval(() => checkAppUpdate(false), APP_UPDATE_CHECK_MS);
  $('#manage-agents').addEventListener('click', openAgentsModal);
  $('#open-folder').addEventListener('click', () => {
    const entry = entryOf(state.focusedId);
    if (entry) deck.openFolder(entry.cwd);
  });
  $('#toggle-git').addEventListener('click', () => setGitOpen(!state.gitOpen));
  $('#git-close').addEventListener('click', () => setGitOpen(false));
  $('#tab-changes').addEventListener('click', () => setSideTab('changes'));
  $('#tab-git').addEventListener('click', () => setSideTab('git'));
  $('#tab-changes').classList.toggle('active', state.sideTab === 'changes');
  $('#tab-git').classList.toggle('active', state.sideTab === 'git');
  $('#toggle-side').addEventListener('click', () => setSideOpen($('#app').classList.contains('side-closed')));
  setSideOpen(localStorage.getItem('sideOpen') !== '0');
  window.addEventListener('keydown', (e) => {
    // Ctrl+B: 왼쪽 목록, Ctrl+Shift+G: Git 패널
    // 터미널 칸 안에서는 CLI가 이 키들을 쓰므로 건드리지 않는다.
    // macOS에서는 Cmd도 같은 키로 받는다.
    if (!(e.ctrlKey || e.metaKey) || e.altKey || (e.target.closest && e.target.closest('.pane-term'))) return;
    if (!e.shiftKey && e.key.toLowerCase() === 'b') {
      e.preventDefault();
      setSideOpen($('#app').classList.contains('side-closed'));
    } else if (e.shiftKey && e.key.toLowerCase() === 'g') {
      e.preventDefault();
      setGitOpen(!state.gitOpen);
    }
  });
  $('#git-refresh').addEventListener('click', () => {
    state.gitSnapshot = '';
    refreshGit();
  });

  window.addEventListener('click', (e) => {
    if (!e.target.closest('#menu')) closeMenu();
    if (!e.target.closest('#usage-pop')) hideUsage();
  });
  // 커서가 고리와 카드를 벗어나면 잠시 뒤 닫는다. 목록이 다시 그려져 고리가 바뀌어도 카드가 남지 않는다.
  window.addEventListener('mousemove', (e) => {
    if (usagePinned || $('#usage-pop').classList.contains('hidden')) return;
    if (e.target.closest && e.target.closest('#usage-pop, .pane-usage, .agent-usage')) {
      clearTimeout(usageHideTimer);
      usageHideTimer = 0;
    } else if (!usageHideTimer) {
      usageHideTimer = setTimeout(hideUsage, 220);
    }
  });

  // 에이전트 추가: CLI 종류를 고르면 실행 명령, 대화 기록, 이어 열기 명령, 업데이트 패키지가 채워진다.
  $('#agents-add').addEventListener('click', (e) => {
    e.stopPropagation();
    const addRow = (preset) => {
      const count = document.querySelectorAll('#agents-rows .agent-row').length;
      const row = agentRow({
        id: '',
        name: preset ? preset.name : '',
        command: preset ? preset.command : '',
        color: preset ? preset.color : PALETTE[count % PALETTE.length],
        history: preset ? preset.history : '',
        resumeCommand: preset ? preset.resumeCommand : '',
        updatePackage: preset ? preset.updatePackage : '',
      });
      $('#agents-rows').append(row);
      row.querySelector(preset ? 'input.command' : 'input.name').focus();
    };
    const taken = new Set(
      [...document.querySelectorAll('#agents-rows input.command')].map((input) => input.value.trim().split(/\s+/)[0]),
    );
    showMenu($('#agents-add'), [
      ...PRESETS.map((preset) => ({
        label: preset.label,
        sub: taken.has(preset.command) ? '이미 등록됨' : '',
        onClick: () => addRow(preset),
      })),
      null,
      { label: '직접 입력', onClick: () => addRow(null) },
    ]);
  });
  $('#agents-cancel').addEventListener('click', closeAgentsModal);
  $('#auto-update').addEventListener('change', async (e) => {
    const config = await deck.setAutoUpdate(e.target.checked);
    state.config.autoUpdate = config.autoUpdate;
  });
  $('#update-now').addEventListener('click', () => {
    if (state.config.panes.length) {
      toast('열려 있는 칸의 CLI는 실행 중이라 업데이트가 실패할 수 있습니다. 확인을 시작합니다…', 0);
    }
    runUpdates(true);
  });
  // 맨 윗줄(메뉴 줄)은 글자 크기를 바꿔도 같은 크기로 보이게, 확대 배율을 거꾸로 적용한다.
  const keepTitleBarSize = (zoom) => document.documentElement.style.setProperty('--app-zoom', String(zoom || 1));
  keepTitleBarSize(state.config.zoom);
  applyTheme(state.config.theme || '', false);
  deck.onZoomChanged((zoom) => {
    keepTitleBarSize(zoom);
    toast(`글자 크기 ${Math.round(zoom * 100)}%`, 1200);
  });
  // 글자 크기: Ctrl + / Ctrl - 로 화면 전체를 키우고 줄이며, Ctrl 0 으로 되돌린다.
  // 터미널 칸에 포커스가 있어도 동작하도록 다른 처리보다 먼저(capture) 받는다.
  window.addEventListener(
    'keydown',
    (e) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return; // macOS에서는 Cmd
      // Ctrl+F: 선택한 채팅 칸의 대화 안에서 찾기
      if (e.key.toLowerCase() === 'f' && !e.shiftKey) {
        const pane = state.panes.get(state.focusedId);
        if (pane && searchTarget(pane)) {
          e.preventDefault();
          e.stopPropagation();
          openPaneSearch(pane);
        }
        return;
      }
      let step = null;
      if (e.key === '=' || e.key === '+') step = 1;
      else if (e.key === '-' || e.key === '_') step = -1;
      else if (e.key === '0') step = 0;
      if (step === null) return;
      e.preventDefault();
      e.stopPropagation();
      deck.zoomStep(step);
    },
    true,
  );
  $('#agents-save').addEventListener('click', saveAgents);

  $('#send').addEventListener('click', sendPrompt);
  $('#composer-plus').addEventListener('click', (e) => {
    e.stopPropagation();
    openComposerMenu($('#composer-plus'));
  });
  // 이미지를 복사한 뒤 입력창에서 Ctrl+V 하면 첨부된다. 글자는 평소대로 붙는다.
  $('#prompt').addEventListener('paste', (e) => {
    const files = [...(e.clipboardData ? e.clipboardData.files : [])].filter((file) => file.type.startsWith('image/'));
    if (!files.length) return;
    e.preventDefault();
    readImageFiles(files);
  });
  // 이미지 파일을 입력창 영역에 끌어다 놓아도 첨부된다.
  $('#composer').addEventListener('dragover', (e) => e.preventDefault());
  $('#composer').addEventListener('drop', (e) => {
    e.preventDefault();
    const files = [...(e.dataTransfer ? e.dataTransfer.files : [])].filter((file) => file.type.startsWith('image/'));
    if (files.length) readImageFiles(files);
  });
  $('#prompt').addEventListener('input', autoGrow);
  $('#prompt').addEventListener('keydown', (e) => {
    // 한글 조합 중의 Enter는 전송하지 않는다
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      sendPrompt();
    } else if (e.key === 'Tab' && !e.shiftKey && !e.ctrlKey && !e.altKey && e.target.value === '') {
      // 비어 있을 때 Tab: 예상 질문을 입력창에 채운다(보내지는 않는다).
      const suggestion = currentSuggestion();
      if (suggestion) {
        e.preventDefault();
        e.target.value = suggestion;
        e.target.dispatchEvent(new Event('input', { bubbles: true }));
      }
    }
  });

  $('#sub-close').addEventListener('click', closeSubagent);
  $('#sub-modal').addEventListener('mousedown', (e) => {
    if (e.target === $('#sub-modal')) closeSubagent();
  });
  $('#diff-close').addEventListener('click', closeDiff);
  $('#diff-ask').addEventListener('click', () => {
    const diff = state.diff;
    closeDiff();
    if (diff) fillPrompt(diff.answer ? `\`${diff.file}\` 파일에 방금 한 변경을 다시 검토해줘.` : `\`${diff.file}\` 파일의 커밋되지 않은 변경 사항(git diff)을 리뷰해줘.`);
  });
  $('#diff-modal').addEventListener('mousedown', (e) => {
    if (e.target === $('#diff-modal')) closeDiff();
  });
  window.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!$('#sub-modal').classList.contains('hidden')) closeSubagent();
    else if (!$('#diff-modal').classList.contains('hidden')) closeDiff();
    else if (!$('#agents-modal').classList.contains('hidden')) closeAgentsModal();
    else closeMenu();
  });

  state.gitOpen = localStorage.getItem('gitOpen') !== '0';
  $('#app').classList.toggle('git-open', state.gitOpen);
  $('#toggle-git').classList.toggle('active', state.gitOpen);

  // 기록을 먼저 읽어 두면, 실행 시점에 이미 있던 대화와 새로 생긴 대화를 구분할 수 있다.
  // 사용률 미리 받아 두기: Codex는 기록 파일에서 바로 읽고, Claude는 뒤에서 조용히 확인한다(화면을 막지 않는다).
  for (const agent of state.config.agents) {
    if (agent.history === 'codex') fetchLimits(agent, false);
    else if (agent.history === 'claude' && agent.command) fetchLimits(agent, false);
  }
  renderAgents();
  const startupUpdates = await runUpdates(false); // 칸을 띄우기 전에 CLI와 하네스의 새 버전을 설치한다
  await refreshHarness(startupUpdates.skipped); // 자동 업데이트를 하지 않았으면 새 버전이 있다는 것만 알린다
  await refreshHistory();
  applyConfig(state.config);
  setTimeout(hintHarnessInstall, 1500); // 시작할 때의 다른 알림에 묻히지 않게 조금 뒤에

  setInterval(() => {
    if (document.visibilityState === 'visible') refreshGit();
  }, GIT_POLL_MS);
  setInterval(() => {
    if (document.visibilityState === 'visible') refreshHistory();
  }, HISTORY_POLL_MS);
  setInterval(refreshLimitsPeriodically, CODEX_REFRESH_MS);
  // 창으로 돌아왔을 때도 한 번 확인한다(자리를 비운 사이 한도가 초기화됐을 수 있다).
  document.addEventListener('visibilitychange', refreshLimitsPeriodically);
}

init();
