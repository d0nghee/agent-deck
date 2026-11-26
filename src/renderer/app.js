/* global Terminal, FitAddon, deck */
'use strict';

const IDLE_MS = 4000; // 출력이 이만큼 멈추면 "완료 또는 입력 대기"로 본다
const GIT_POLL_MS = 5000;
const HISTORY_POLL_MS = 15000;

const $ = (sel) => document.querySelector(sel);
const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

const state = {
  config: null,
  activeId: null,
  views: new Map(), // sessionId -> view
  gitOpen: false,
  gitSnapshot: '',
  diffFile: null,
  historyKinds: [], // [{ id, label }] 대화 기록을 읽을 수 있는 CLI 종류
  history: [], // 현재 폴더의 예전 대화 [{ kind, id, title, updatedAt }]
  historySnapshot: '',
};

// ---------- 공통 ----------

let toastTimer = null;
function toast(message) {
  const node = $('#toast');
  node.textContent = message;
  node.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => node.classList.add('hidden'), 2600);
}

function sessionById(id) {
  return state.config.sessions.find((s) => s.id === id) || null;
}

function activeSession() {
  return sessionById(state.activeId);
}

function activeView() {
  return state.views.get(state.activeId) || null;
}

function agentOf(agentId) {
  return state.config.agents.find((a) => a.id === agentId) || { id: agentId, name: '(삭제됨)', color: '#8b93a1' };
}

// 같은 에이전트를 여러 칸에 띄우면 "Claude 2"처럼 번호를 붙인다.
function paneLabel(session, paneId) {
  const entry = session.panes.find((p) => p.id === paneId);
  if (!entry) return '';
  const agent = agentOf(entry.agentId);
  const same = session.panes.filter((p) => p.agentId === entry.agentId);
  return same.length > 1 ? `${agent.name} ${same.indexOf(entry) + 1}` : agent.name;
}

function swatch(color) {
  const node = el('span', 'swatch');
  node.style.background = color;
  return node;
}

// 설정이 바뀌면(칸 추가·삭제, 에이전트 수정) 열려 있는 화면을 새 설정에 맞춘다.
function applyConfig(config) {
  state.config = config;
  for (const [id, view] of [...state.views]) {
    const session = sessionById(id);
    if (session) syncView(view, session);
    else destroyView(view);
  }
  renderSessions();
  renderTargets();
  renderHistory();
}

// ---------- 세션 목록 ----------

function sessionDotClass(view) {
  if (!view) return '';
  const panes = [...view.panes.values()];
  if (panes.some((p) => p.attention)) return 'attention';
  if (panes.some((p) => p.busy)) return 'busy';
  return '';
}

function renderSessions() {
  const list = $('#session-list');
  list.replaceChildren();
  for (const session of state.config.sessions) {
    const li = el('li', session.id === state.activeId ? 'active' : '');
    li.title = session.cwd;
    const dot = el('span', `s-dot ${sessionDotClass(state.views.get(session.id))}`);
    const name = el('span', 's-name', session.name);
    const close = el('button', 's-close', '×');
    close.title = '세션 닫기';
    close.addEventListener('click', (e) => {
      e.stopPropagation();
      removeSession(session);
    });
    li.append(dot, name, close);
    li.addEventListener('click', () => activate(session.id));
    list.append(li);
  }

  const has = state.config.sessions.length > 0;
  $('#empty-state').classList.toggle('hidden', has);
  $('#composer').classList.toggle('hidden', !has);
  $('#add-pane').classList.toggle('hidden', !has);
  const session = activeSession();
  $('#session-name').textContent = session ? session.name : '세션 없음';
  $('#session-path').textContent = session ? session.cwd : '';
}

async function addSession() {
  const result = await deck.addSession();
  if (!result) return;
  applyConfig(result.config);
  activate(result.session.id);
}

async function removeSession(session) {
  if (!window.confirm(`"${session.name}" 세션을 닫을까요?\n이 세션에서 실행 중인 CLI가 모두 종료됩니다.`)) return;
  const config = await deck.removeSession(session.id);
  state.activeId = null;
  applyConfig(config);
  if (config.activeId) activate(config.activeId);
  else renderGit(null);
}

// ---------- 터미널 칸 ----------

function createPane(view, paneId) {
  const sessionId = view.session.id;
  const root = el('div', 'pane');

  const head = el('div', 'pane-head');
  const name = el('span', 'pane-name');
  const status = el('span', 'pane-state', '');
  const handoff = el('button', 'btn ghost small', '넘기기');
  handoff.title = '터미널에서 드래그해 선택한 내용을 다른 칸에 검토 요청으로 넘깁니다 (선택이 안 되면 Shift+드래그)';
  const resume = el('button', 'btn ghost small', '이어 열기');
  resume.title = '이 폴더의 가장 최근 대화를 이어서 엽니다';
  const restart = el('button', 'btn ghost small', '새로 시작');
  restart.title = 'CLI를 다시 실행해 새 대화를 시작합니다';
  const close = el('button', 'pane-close', '×');
  close.title = '이 칸 닫기';
  head.append(name, status, handoff, resume, restart, close);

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
    theme: { background: '#0f1114', foreground: '#dfe3ea', cursor: '#dfe3ea' },
  });
  const fit = new FitAddon.FitAddon();
  term.loadAddon(fit);

  const pane = {
    id: paneId,
    root,
    name,
    termHost,
    status,
    term,
    fit,
    resumeButton: resume,
    conversationId: null, // 목록에서 골라 연 대화의 ID
    grow: 1,
    opened: false,
    started: false,
    busy: false,
    attention: false,
    idleTimer: null,
    observer: null,
  };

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
    deck.writePty({ sessionId, paneId, data });
    if (data === '\r') markBusy(view, pane); // 붙여넣기 안의 줄바꿈은 제외하고 Enter만
  });
  term.onResize(({ cols, rows }) => {
    deck.resizePty({ sessionId, paneId, cols, rows });
  });

  let frame = 0;
  pane.observer = new ResizeObserver(() => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => fitPane(view, pane));
  });

  handoff.addEventListener('click', () => {
    const selection = term.getSelection().trim();
    if (!selection) {
      toast('먼저 터미널에서 넘길 내용을 드래그해 선택하세요. (안 되면 Shift+드래그)');
      return;
    }
    const others = view.session.panes.filter((p) => p.id !== paneId).map((p) => p.id);
    if (!others.length) {
      toast('넘길 다른 칸이 없습니다. "+ 에이전트"로 칸을 추가하세요.');
      return;
    }
    view.targets = new Set(others);
    renderTargets();
    const prompt = $('#prompt');
    prompt.value =
      `다음은 ${paneLabel(view.session, paneId)}가 낸 결과야. 검토해서 문제점과 개선할 점을 알려줘.\n\n` +
      `-----\n${selection}\n-----`;
    autoGrow();
    prompt.focus();
    toast('입력창에 채웠습니다. 보낼 대상을 확인한 뒤 보내기를 누르세요.');
  });

  termHost.addEventListener('focusin', () => {
    view.lastPaneId = paneId;
  });

  restart.addEventListener('click', () => startPane(view, pane));
  resume.addEventListener('click', () => startPane(view, pane, { resumeLatest: true }));

  close.addEventListener('click', async () => {
    const label = paneLabel(view.session, paneId);
    if (!window.confirm(`"${label}" 칸을 닫을까요?\n실행 중인 CLI가 종료됩니다.`)) return;
    applyConfig(await deck.removePane({ sessionId, paneId }));
  });

  return pane;
}

function disposePane(pane) {
  clearTimeout(pane.idleTimer);
  pane.observer.disconnect();
  pane.term.dispose();
  pane.root.remove();
}

function createView(session) {
  const root = el('div', 'session-view');
  $('#session-views').append(root);
  const view = { session, root, panes: new Map(), targets: new Set() };
  state.views.set(session.id, view);
  syncView(view, session);
  return view;
}

function destroyView(view) {
  for (const pane of view.panes.values()) disposePane(pane);
  view.root.remove();
  state.views.delete(view.session.id);
}

function makeDivider(view, left, right) {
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

// 세션 설정의 칸 목록에 화면을 맞춘다: 새 칸 생성, 없어진 칸 정리, 순서와 이름 갱신.
function syncView(view, session) {
  view.session = session;
  const wanted = new Set(session.panes.map((p) => p.id));
  for (const [id, pane] of [...view.panes]) {
    if (!wanted.has(id)) {
      disposePane(pane);
      view.panes.delete(id);
      view.targets.delete(id);
    }
  }
  for (const entry of session.panes) {
    if (!view.panes.has(entry.id)) view.panes.set(entry.id, createPane(view, entry.id));
  }

  view.root.replaceChildren();
  let previous = null;
  for (const entry of session.panes) {
    const pane = view.panes.get(entry.id);
    if (previous) view.root.append(makeDivider(view, previous, pane));
    view.root.append(pane.root);
    pane.name.textContent = paneLabel(session, entry.id);
    const agent = agentOf(entry.agentId);
    pane.name.style.color = agent.color;
    pane.resumeButton.classList.toggle('hidden', !agent.resumeCommand);
    if (!pane.opened) {
      pane.term.open(pane.termHost);
      pane.observer.observe(pane.termHost);
      pane.opened = true;
    }
    previous = pane;
  }
  if (!session.panes.length) {
    view.root.append(el('div', 'no-panes', '열린 칸이 없습니다. 위의 "+ 에이전트"로 추가하세요.'));
  }
  if (!view.targets.size && session.panes.length) view.targets.add(session.panes[0].id);

  if (session.id === state.activeId) requestAnimationFrame(() => settleView(view));
}

function fitPane(view, pane) {
  if (view.session.id !== state.activeId) return;
  if (pane.termHost.clientWidth < 40 || pane.termHost.clientHeight < 40) return;
  try {
    pane.fit.fit();
  } catch {
    // 레이아웃이 아직 잡히지 않은 경우
  }
}

// 보이는 세션의 칸 크기를 맞추고, 아직 실행하지 않은 칸을 실행한다.
function settleView(view) {
  if (view.session.id !== state.activeId) return;
  for (const pane of view.panes.values()) {
    fitPane(view, pane);
    if (!pane.started) startPane(view, pane);
    if (pane.attention) setPaneState(view, pane, { attention: false });
  }
}

// options.resumeId: 그 대화를 이어 연다. options.resumeLatest: 최근 대화를 이어 연다. 없으면 새 대화.
async function startPane(view, pane, options = {}) {
  if (pane.opened) pane.term.reset();
  pane.started = true; // 중복 실행 방지. 실패하면 아래에서 되돌린다.
  pane.conversationId = options.resumeId || null;
  clearTimeout(pane.idleTimer);
  setPaneState(view, pane, { busy: false, attention: false });
  renderHistory();
  try {
    await deck.startPty({
      sessionId: view.session.id,
      paneId: pane.id,
      cols: pane.term.cols,
      rows: pane.term.rows,
      resumeId: options.resumeId,
      resumeLatest: options.resumeLatest,
    });
  } catch (error) {
    pane.started = false;
    pane.term.writeln(`\r\n\x1b[31m실행 실패: ${error.message}\x1b[0m`);
  }
}

function activate(sessionId) {
  const session = sessionById(sessionId);
  if (!session) return;
  state.activeId = sessionId;
  deck.setActive(sessionId);

  const view = state.views.get(sessionId) || createView(session);
  for (const [id, v] of state.views) v.root.classList.toggle('hidden', id !== sessionId);
  requestAnimationFrame(() => settleView(view));

  renderSessions();
  renderTargets();
  state.gitSnapshot = '';
  refreshGit();
  state.history = [];
  state.historySnapshot = '';
  renderHistory();
  refreshHistory();
}

// ---------- 대화 기록 ----------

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

function kindLabel(kind) {
  const found = state.historyKinds.find((k) => k.id === kind);
  return found ? found.label : kind;
}

function renderHistory() {
  const list = $('#history-list');
  list.replaceChildren();
  const view = activeView();
  if (!view) return;
  if (!state.history.length) {
    list.append(el('li', 'plain', '이 폴더에서 나눈 대화가 없습니다.'));
    return;
  }
  const openIds = new Set([...view.panes.values()].map((pane) => pane.conversationId).filter(Boolean));
  for (const item of state.history) {
    const agent = state.config.agents.find((a) => a.history === item.kind);
    const li = el('li', openIds.has(item.id) ? 'open' : '');
    li.title = `${item.title}\n${kindLabel(item.kind)} · 클릭하면 이 대화를 이어서 엽니다`;
    const text = el('div', 'h-text');
    text.append(
      el('div', 'h-title', item.title),
      el('div', 'h-meta', `${agent ? agent.name : kindLabel(item.kind)} · ${relativeTime(item.updatedAt)}`),
    );
    li.append(swatch(agent ? agent.color : '#8b93a1'), text);
    li.addEventListener('click', () => openConversation(item));
    list.append(li);
  }
}

async function refreshHistory() {
  const session = activeSession();
  if (!session) return;
  const requested = session.id;
  const items = await deck.historyList(session.cwd);
  if (requested !== state.activeId) return;
  const snapshot = JSON.stringify(items);
  if (snapshot === state.historySnapshot) return;
  state.historySnapshot = snapshot;
  state.history = items;
  renderHistory();
}

// 목록에서 고른 대화를 연다: 같은 종류의 칸이 있으면 그 칸을 전환하고, 없으면 칸을 새로 만든다.
async function openConversation(item) {
  const view = activeView();
  if (!view) return;
  const agentIds = new Set(state.config.agents.filter((a) => a.history === item.kind).map((a) => a.id));
  if (!agentIds.size) {
    toast(`${kindLabel(item.kind)} 기록을 여는 에이전트가 없습니다. 에이전트 관리에서 설정하세요.`);
    return;
  }
  const candidates = view.session.panes.filter((p) => agentIds.has(p.agentId)).map((p) => view.panes.get(p.id));

  const already = candidates.find((pane) => pane.conversationId === item.id && pane.started);
  if (already) {
    already.term.focus();
    return;
  }

  let pane = candidates.find((p) => p.id === view.lastPaneId) || candidates[0];
  if (!pane) {
    const before = new Set(view.session.panes.map((p) => p.id));
    applyConfig(await deck.addPane({ sessionId: view.session.id, agentId: [...agentIds][0] }));
    const added = view.session.panes.find((p) => !before.has(p.id));
    pane = added && view.panes.get(added.id);
    if (!pane) return;
    pane.started = true; // 화면 정리 단계에서 새 대화로 먼저 실행되지 않게 한다
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    fitPane(view, pane);
  } else if (pane.busy) {
    const label = paneLabel(view.session, pane.id);
    if (!window.confirm(`${label} 칸이 작업 중입니다. 중단하고 고른 대화로 전환할까요?`)) return;
  }
  await startPane(view, pane, { resumeId: item.id });
  pane.term.focus();
}

// ---------- 작업 상태 ----------

function setPaneState(view, pane, patch) {
  Object.assign(pane, patch);
  pane.status.className = `pane-state ${pane.busy ? 'busy' : pane.attention ? 'attention' : ''}`;
  pane.status.textContent = pane.busy ? '작업 중' : pane.attention ? '출력 멈춤 · 확인 필요' : '';
  renderSessions();
}

function armIdle(view, pane) {
  clearTimeout(pane.idleTimer);
  pane.idleTimer = setTimeout(() => {
    const sessionId = view.session.id;
    const watching = document.hasFocus() && state.activeId === sessionId;
    setPaneState(view, pane, { busy: false, attention: !watching });
    if (!watching) {
      const note = new Notification(`${paneLabel(view.session, pane.id)} · ${view.session.name}`, {
        body: '출력이 멈췄습니다. 작업이 끝났거나 입력을 기다리고 있습니다.',
      });
      note.onclick = () => {
        window.focus();
        activate(sessionId);
      };
    }
  }, IDLE_MS);
}

function markBusy(view, pane) {
  setPaneState(view, pane, { busy: true, attention: false });
  armIdle(view, pane);
}

window.addEventListener('focus', () => {
  const view = activeView();
  if (!view) return;
  for (const pane of view.panes.values()) {
    if (pane.attention) setPaneState(view, pane, { attention: false });
  }
});

deck.onPtyData(({ sessionId, paneId, data }) => {
  const view = state.views.get(sessionId);
  const pane = view && view.panes.get(paneId);
  if (!pane) return;
  pane.term.write(data);
  if (pane.busy) armIdle(view, pane);
});

deck.onPtyExit(({ sessionId, paneId }) => {
  const view = state.views.get(sessionId);
  const pane = view && view.panes.get(paneId);
  if (!pane) return;
  pane.started = false;
  clearTimeout(pane.idleTimer);
  setPaneState(view, pane, { busy: false, attention: false });
  pane.term.writeln('\r\n\x1b[90m[프로세스가 종료되었습니다. "재시작"을 누르면 다시 실행합니다.]\x1b[0m');
});

// ---------- 입력창 ----------

function renderTargets() {
  const box = $('#targets');
  box.replaceChildren();
  const view = activeView();
  const send = $('#send');
  if (!view || !view.session.panes.length) {
    send.textContent = '보내기';
    return;
  }
  const { session } = view;
  for (const entry of session.panes) {
    const selected = view.targets.has(entry.id);
    const chip = el('button', `target ${selected ? 'selected' : ''}`);
    chip.setAttribute('aria-pressed', String(selected));
    chip.append(swatch(agentOf(entry.agentId).color), el('span', '', paneLabel(session, entry.id)));
    chip.addEventListener('click', () => {
      if (view.targets.has(entry.id)) view.targets.delete(entry.id);
      else view.targets.add(entry.id);
      renderTargets();
    });
    box.append(chip);
  }
  if (session.panes.length > 1) {
    const all = el('button', 'target all', '전체');
    all.addEventListener('click', () => {
      view.targets = new Set(session.panes.map((p) => p.id));
      renderTargets();
    });
    box.append(all);
  }
  const count = view.targets.size;
  send.textContent =
    count === 1 ? `${paneLabel(session, [...view.targets][0])}에 보내기` : count ? `${count}곳에 보내기` : '보내기';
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
  const text = prompt.value.trim();
  const view = activeView();
  if (!text || !view) return;
  const panes = view.session.panes.filter((p) => view.targets.has(p.id)).map((p) => view.panes.get(p.id));
  if (!panes.length) {
    toast('보낼 대상을 하나 이상 고르세요.');
    return;
  }
  const stopped = panes.filter((pane) => !pane.started);
  if (stopped.length) {
    const names = stopped.map((pane) => paneLabel(view.session, pane.id)).join(', ');
    toast(`${names} 칸이 실행 중이 아닙니다. 재시작을 눌러 주세요.`);
    return;
  }
  for (const pane of panes) {
    // term.paste는 CLI가 켜 둔 bracketed paste 모드를 따라 여러 줄을 한 번에 넣어 준다.
    pane.term.paste(text);
    setTimeout(() => {
      deck.writePty({ sessionId: view.session.id, paneId: pane.id, data: '\r' });
      markBusy(view, pane);
    }, 250);
  }
  prompt.value = '';
  autoGrow();
}

// ---------- 에이전트 메뉴와 관리 ----------

function closeAgentMenu() {
  $('#agent-menu').classList.add('hidden');
}

function openAgentMenu() {
  const menu = $('#agent-menu');
  menu.replaceChildren();
  for (const agent of state.config.agents) {
    const item = el('button', 'menu-item');
    item.append(swatch(agent.color), el('span', '', agent.name));
    item.addEventListener('click', async () => {
      closeAgentMenu();
      if (!state.activeId) return;
      applyConfig(await deck.addPane({ sessionId: state.activeId, agentId: agent.id }));
    });
    menu.append(item);
  }
  menu.append(el('div', 'menu-sep'));
  const manage = el('button', 'menu-item', '에이전트 관리…');
  manage.addEventListener('click', () => {
    closeAgentMenu();
    openAgentsModal();
  });
  menu.append(manage);
  menu.classList.remove('hidden');
}

const PALETTE = ['#d98a5f', '#5fb6a8', '#6c9cff', '#c58af9', '#e5b567', '#e06c95', '#7fc66b'];

function agentRow(agent) {
  const row = el('div', 'agent-row');
  row.dataset.id = agent.id || '';
  const color = el('input');
  color.type = 'color';
  color.value = agent.color;
  const name = el('input', 'name');
  name.type = 'text';
  name.placeholder = '예: Gemini';
  name.value = agent.name;
  const command = el('input', 'cmd');
  command.type = 'text';
  command.placeholder = '예: gemini (비우면 빈 셸)';
  command.value = agent.command;
  command.spellcheck = false;
  const history = el('select', 'history');
  history.title = '왼쪽 "대화 기록" 목록에 이 CLI의 예전 대화를 보여 줄 방식';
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
  const remove = el('button', 'pane-close', '×');
  remove.title = '삭제';
  remove.addEventListener('click', () => row.remove());
  row.append(color, name, command, history, resume, remove);
  return row;
}

function openAgentsModal() {
  const rows = $('#agents-rows');
  rows.replaceChildren(...state.config.agents.map(agentRow));
  $('#agents-modal').classList.remove('hidden');
}

function closeAgentsModal() {
  $('#agents-modal').classList.add('hidden');
}

async function saveAgents() {
  const list = [...document.querySelectorAll('#agents-rows .agent-row')].map((row) => ({
    id: row.dataset.id,
    color: row.querySelector('input[type=color]').value,
    name: row.querySelector('input.name').value.trim(),
    command: row.querySelector('input.cmd:not(.resume)').value.trim(),
    history: row.querySelector('select.history').value,
    resumeCommand: row.querySelector('input.resume').value.trim(),
  }));
  if (list.some((agent) => !agent.name)) {
    toast('이름이 비어 있는 에이전트가 있습니다.');
    return;
  }
  if (!list.length) {
    toast('에이전트가 하나 이상 있어야 합니다.');
    return;
  }
  const keep = new Set(list.map((agent) => agent.id).filter(Boolean));
  const inUse = state.config.agents.filter(
    (agent) => !keep.has(agent.id) && state.config.sessions.some((s) => s.panes.some((p) => p.agentId === agent.id)),
  );
  if (inUse.length) {
    const names = inUse.map((agent) => agent.name).join(', ');
    if (!window.confirm(`${names}를 삭제하면 이 에이전트를 쓰는 칸이 모두 닫히고 CLI가 종료됩니다. 계속할까요?`)) return;
  }
  applyConfig(await deck.saveAgents(list));
  state.historySnapshot = '';
  refreshHistory();
  closeAgentsModal();
  toast('저장했습니다.');
}

// ---------- Git 패널 ----------

function fileCodeClass(file) {
  if (file.untracked || file.x === 'A') return 'add';
  if (file.x === 'D' || file.y === 'D') return 'del';
  return '';
}

function renderGit(info) {
  const body = $('#git-body');
  body.replaceChildren();
  const session = activeSession();
  if (!session) {
    body.append(el('div', 'git-empty', '세션을 선택하면 저장소 상태가 표시됩니다.'));
    return;
  }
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
    if (!isDir) row.addEventListener('click', () => openDiff(file));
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
    for (const tree of info.worktrees) {
      const row = el('div', 'git-row clickable');
      row.title = `${tree.path}\n클릭하면 이 워크트리를 세션으로 엽니다`;
      row.append(el('span', 'git-hash', tree.branch || '-'), el('span', 'git-path', tree.path));
      row.addEventListener('click', async () => {
        const result = await deck.addSessionPath(tree.path);
        applyConfig(result.config);
        activate(result.session.id);
      });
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
  const session = activeSession();
  if (!session) {
    renderGit(null);
    return;
  }
  const requested = session.id;
  const info = await deck.gitOverview(session.cwd);
  if (requested !== state.activeId) return;
  const snapshot = JSON.stringify(info);
  if (snapshot === state.gitSnapshot) return;
  state.gitSnapshot = snapshot;
  renderGit(info);
}

function setGitOpen(open) {
  state.gitOpen = open;
  $('#app').classList.toggle('git-open', open);
  $('#toggle-git').classList.toggle('active', open);
  localStorage.setItem('gitOpen', open ? '1' : '0');
  if (open) {
    state.gitSnapshot = '';
    refreshGit();
  }
}

async function openDiff(file) {
  const session = activeSession();
  if (!session) return;
  state.diffFile = file.path;
  $('#diff-title').textContent = file.path;
  const body = $('#diff-body');
  body.textContent = '불러오는 중…';
  $('#diff-modal').classList.remove('hidden');
  const text = await deck.gitDiff({ cwd: session.cwd, file: file.path, untracked: file.untracked });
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
  state.diffFile = null;
}

// ---------- 시작 ----------

async function init() {
  state.config = await deck.getConfig();
  state.historyKinds = await deck.historyKinds();

  $('#add-session').addEventListener('click', addSession);
  $('#empty-add').addEventListener('click', addSession);
  $('#open-folder').addEventListener('click', () => {
    const session = activeSession();
    if (session) deck.openFolder(session.cwd);
  });
  $('#toggle-git').addEventListener('click', () => setGitOpen(!state.gitOpen));
  $('#git-refresh').addEventListener('click', () => {
    state.gitSnapshot = '';
    refreshGit();
  });

  $('#add-pane').addEventListener('click', (e) => {
    e.stopPropagation();
    if ($('#agent-menu').classList.contains('hidden')) openAgentMenu();
    else closeAgentMenu();
  });
  window.addEventListener('click', (e) => {
    if (!e.target.closest('#agent-menu')) closeAgentMenu();
  });

  $('#agents-add').addEventListener('click', () => {
    const count = document.querySelectorAll('#agents-rows .agent-row').length;
    const row = agentRow({
      id: '',
      name: '',
      command: '',
      color: PALETTE[count % PALETTE.length],
      history: '',
      resumeCommand: '',
    });
    $('#agents-rows').append(row);
    row.querySelector('input.name').focus();
  });
  $('#agents-cancel').addEventListener('click', closeAgentsModal);
  $('#agents-save').addEventListener('click', saveAgents);

  $('#send').addEventListener('click', sendPrompt);
  $('#prompt').addEventListener('input', autoGrow);
  $('#prompt').addEventListener('keydown', (e) => {
    // 한글 조합 중의 Enter는 전송하지 않는다
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      sendPrompt();
    }
  });

  $('#diff-close').addEventListener('click', closeDiff);
  $('#diff-ask').addEventListener('click', () => {
    const file = state.diffFile;
    closeDiff();
    if (file) fillPrompt(`\`${file}\` 파일의 커밋되지 않은 변경 사항(git diff)을 리뷰해줘.`);
  });
  $('#diff-modal').addEventListener('mousedown', (e) => {
    if (e.target === $('#diff-modal')) closeDiff();
  });
  window.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!$('#diff-modal').classList.contains('hidden')) closeDiff();
    else if (!$('#agents-modal').classList.contains('hidden')) closeAgentsModal();
    else closeAgentMenu();
  });

  setGitOpen(localStorage.getItem('gitOpen') !== '0');
  renderSessions();
  renderTargets();
  renderGit(null);

  const first = sessionById(state.config.activeId) || state.config.sessions[0];
  if (first) activate(first.id);

  setInterval(() => {
    if (document.visibilityState === 'visible') refreshGit();
  }, GIT_POLL_MS);
  setInterval(() => {
    if (document.visibilityState === 'visible') refreshHistory();
  }, HISTORY_POLL_MS);
}

init();
