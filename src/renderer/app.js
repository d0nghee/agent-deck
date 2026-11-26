/* global Terminal, FitAddon, deck */
'use strict';

const AGENTS = ['claude', 'codex'];
const LABEL = { claude: 'Claude', codex: 'Codex' };
const IDLE_MS = 4000; // 출력이 이만큼 멈추면 "완료 또는 입력 대기"로 본다
const GIT_POLL_MS = 5000;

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
  target: 'claude',
  views: new Map(), // sessionId -> view
  gitOpen: false,
  gitSnapshot: '',
  diffFile: null,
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

function activeSession() {
  return state.config.sessions.find((s) => s.id === state.activeId) || null;
}

function other(agent) {
  return agent === 'claude' ? 'codex' : 'claude';
}

// ---------- 세션 목록 ----------

function sessionDotClass(view) {
  if (!view) return '';
  const panes = Object.values(view.panes);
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
  const session = activeSession();
  $('#session-name').textContent = session ? session.name : '세션 없음';
  $('#session-path').textContent = session ? session.cwd : '';
}

async function addSession() {
  const result = await deck.addSession();
  if (!result) return;
  state.config = result.config;
  activate(result.session.id);
}

async function removeSession(session) {
  if (!window.confirm(`"${session.name}" 세션을 닫을까요?\n실행 중인 Claude와 Codex가 종료됩니다.`)) return;
  const view = state.views.get(session.id);
  if (view) {
    for (const pane of Object.values(view.panes)) {
      clearTimeout(pane.idleTimer);
      pane.observer.disconnect();
      pane.term.dispose();
    }
    view.root.remove();
    state.views.delete(session.id);
  }
  state.config = await deck.removeSession(session.id);
  state.activeId = null;
  if (state.config.activeId) activate(state.config.activeId);
  else {
    renderSessions();
    renderGit(null);
  }
}

// ---------- 터미널 화면 ----------

function createPane(session, agent) {
  const root = el('div', 'pane');
  root.dataset.agent = agent;

  const head = el('div', 'pane-head');
  const name = el('span', 'pane-name', LABEL[agent]);
  const status = el('span', 'pane-state', '');
  const handoff = el('button', 'btn ghost small', `선택 → ${LABEL[other(agent)]}`);
  handoff.title = `터미널에서 드래그해 선택한 내용을 ${LABEL[other(agent)]}에 검토 요청으로 넘깁니다 (선택이 안 되면 Shift+드래그)`;
  const restart = el('button', 'btn ghost small', '재시작');
  restart.title = `${LABEL[agent]}를 다시 실행합니다`;
  head.append(name, status, handoff, restart);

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
    agent,
    root,
    termHost,
    status,
    term,
    fit,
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
    deck.writePty({ sessionId: session.id, agent, data });
    if (data === '\r') markBusy(session.id, pane); // 붙여넣기 안의 줄바꿈은 제외하고 Enter만
  });
  term.onResize(({ cols, rows }) => {
    deck.resizePty({ sessionId: session.id, agent, cols, rows });
  });

  handoff.addEventListener('click', () => {
    const selection = term.getSelection().trim();
    if (!selection) {
      toast('먼저 터미널에서 넘길 내용을 드래그해 선택하세요. (안 되면 Shift+드래그)');
      return;
    }
    const to = other(agent);
    setTarget(to);
    const prompt = $('#prompt');
    prompt.value =
      `다음은 ${LABEL[agent]}가 낸 결과야. 검토해서 문제점과 개선할 점을 알려줘.\n\n` +
      `-----\n${selection}\n-----`;
    autoGrow();
    prompt.focus();
    toast(`${LABEL[to]}에 보낼 내용을 입력창에 채웠습니다. 확인 후 보내기를 누르세요.`);
  });

  restart.addEventListener('click', () => {
    term.reset();
    startPane(session, pane);
  });

  return pane;
}

function createView(session) {
  const root = el('div', 'session-view');
  const claude = createPane(session, 'claude');
  const codex = createPane(session, 'codex');
  const divider = el('div', 'divider');
  root.append(claude.root, divider, codex.root);
  $('#session-views').append(root);

  const view = { session, root, panes: { claude, codex } };

  for (const pane of [claude, codex]) {
    pane.term.open(pane.termHost);
    let frame = 0;
    pane.observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => fitPane(view, pane));
    });
    pane.observer.observe(pane.termHost);
  }

  // 가운데 구분선 드래그로 좌우 비율 조절
  divider.addEventListener('mousedown', (down) => {
    down.preventDefault();
    divider.classList.add('dragging');
    const onMove = (move) => {
      const rect = root.getBoundingClientRect();
      const ratio = Math.min(0.85, Math.max(0.15, (move.clientX - rect.left) / rect.width));
      claude.root.style.flex = `${ratio} 1 0`;
      codex.root.style.flex = `${1 - ratio} 1 0`;
    };
    const onUp = () => {
      divider.classList.remove('dragging');
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  });

  state.views.set(session.id, view);
  return view;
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

async function startPane(session, pane) {
  setPaneState(session.id, pane, { busy: false, attention: false });
  try {
    await deck.startPty({
      sessionId: session.id,
      agent: pane.agent,
      cols: pane.term.cols,
      rows: pane.term.rows,
    });
    pane.started = true;
  } catch (error) {
    pane.started = false;
    pane.term.writeln(`\r\n\x1b[31m실행 실패: ${error.message}\x1b[0m`);
  }
}

function activate(sessionId) {
  const session = state.config.sessions.find((s) => s.id === sessionId);
  if (!session) return;
  state.activeId = sessionId;
  deck.setActive(sessionId);

  let view = state.views.get(sessionId);
  if (!view) view = createView(session);
  for (const [id, v] of state.views) v.root.classList.toggle('hidden', id !== sessionId);

  requestAnimationFrame(() => {
    for (const pane of Object.values(view.panes)) {
      fitPane(view, pane);
      if (!pane.started) startPane(session, pane);
      if (pane.attention) setPaneState(sessionId, pane, { attention: false });
    }
  });

  renderSessions();
  state.gitSnapshot = '';
  refreshGit();
}

// ---------- 작업 상태 ----------

function setPaneState(sessionId, pane, patch) {
  Object.assign(pane, patch);
  pane.status.className = `pane-state ${pane.busy ? 'busy' : pane.attention ? 'attention' : ''}`;
  pane.status.textContent = pane.busy ? '작업 중' : pane.attention ? '출력 멈춤 · 확인 필요' : '';
  renderSessions();
}

function armIdle(sessionId, pane) {
  clearTimeout(pane.idleTimer);
  pane.idleTimer = setTimeout(() => {
    const watching = document.hasFocus() && state.activeId === sessionId;
    setPaneState(sessionId, pane, { busy: false, attention: !watching });
    if (!watching) {
      const session = state.config.sessions.find((s) => s.id === sessionId);
      const note = new Notification(`${LABEL[pane.agent]} · ${session ? session.name : ''}`, {
        body: '출력이 멈췄습니다. 작업이 끝났거나 입력을 기다리고 있습니다.',
      });
      note.onclick = () => {
        window.focus();
        activate(sessionId);
      };
    }
  }, IDLE_MS);
}

function markBusy(sessionId, pane) {
  setPaneState(sessionId, pane, { busy: true, attention: false });
  armIdle(sessionId, pane);
}

window.addEventListener('focus', () => {
  const view = state.views.get(state.activeId);
  if (!view) return;
  for (const pane of Object.values(view.panes)) {
    if (pane.attention) setPaneState(state.activeId, pane, { attention: false });
  }
});

deck.onPtyData(({ sessionId, agent, data }) => {
  const view = state.views.get(sessionId);
  if (!view) return;
  const pane = view.panes[agent];
  pane.term.write(data);
  if (pane.busy) armIdle(sessionId, pane);
});

deck.onPtyExit(({ sessionId, agent }) => {
  const view = state.views.get(sessionId);
  if (!view) return;
  const pane = view.panes[agent];
  pane.started = false;
  clearTimeout(pane.idleTimer);
  setPaneState(sessionId, pane, { busy: false, attention: false });
  pane.term.writeln('\r\n\x1b[90m[프로세스가 종료되었습니다. "재시작"을 누르면 다시 실행합니다.]\x1b[0m');
});

// ---------- 입력창 ----------

function setTarget(target) {
  state.target = target;
  for (const button of document.querySelectorAll('.target')) {
    const selected = button.dataset.target === target;
    button.classList.toggle('selected', selected);
    button.setAttribute('aria-checked', String(selected));
  }
  $('#send').textContent = target === 'both' ? '둘 다 보내기' : `${LABEL[target]}에 보내기`;
}

function autoGrow() {
  const prompt = $('#prompt');
  prompt.style.height = 'auto';
  prompt.style.height = `${Math.min(220, Math.max(70, prompt.scrollHeight + 2))}px`;
}

function sendPrompt() {
  const prompt = $('#prompt');
  const text = prompt.value.trim();
  const view = state.views.get(state.activeId);
  if (!text || !view) return;
  const agents = state.target === 'both' ? AGENTS : [state.target];
  const notRunning = agents.filter((agent) => !view.panes[agent].started);
  if (notRunning.length) {
    toast(`${notRunning.map((a) => LABEL[a]).join(', ')}가 실행 중이 아닙니다. 재시작을 눌러 주세요.`);
    return;
  }
  for (const agent of agents) {
    const pane = view.panes[agent];
    // term.paste는 CLI가 켜 둔 bracketed paste 모드를 따라 여러 줄을 한 번에 넣어 준다.
    pane.term.paste(text);
    setTimeout(() => {
      deck.writePty({ sessionId: view.session.id, agent, data: '\r' });
      markBusy(view.session.id, pane);
    }, 250);
  }
  prompt.value = '';
  autoGrow();
}

// ---------- Git 패널 ----------

function fileCodeClass(file) {
  if (file.untracked || file.x === 'A') return 'add';
  if (file.x === 'D' || file.y === 'D') return 'del';
  return '';
}

function fillPrompt(target, text) {
  setTarget(target);
  const prompt = $('#prompt');
  prompt.value = text;
  autoGrow();
  prompt.focus();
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
    for (const agent of AGENTS) {
      const button = el('button', 'btn ghost small', `${LABEL[agent]}에 변경 리뷰 요청`);
      button.addEventListener('click', () =>
        fillPrompt(
          agent,
          '현재 작업 폴더의 커밋되지 않은 변경 사항(git status, git diff)을 리뷰해줘. 버그, 회귀, 빠진 테스트 위주로 봐줘.',
        ),
      );
      actions.append(button);
    }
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
        state.config = result.config;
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

function askAboutDiff(agent) {
  const file = state.diffFile;
  closeDiff();
  if (file) fillPrompt(agent, `\`${file}\` 파일의 커밋되지 않은 변경 사항(git diff)을 리뷰해줘.`);
}

// ---------- 시작 ----------

async function init() {
  state.config = await deck.getConfig();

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

  for (const button of document.querySelectorAll('.target')) {
    button.addEventListener('click', () => setTarget(button.dataset.target));
  }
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
  $('#diff-ask-claude').addEventListener('click', () => askAboutDiff('claude'));
  $('#diff-ask-codex').addEventListener('click', () => askAboutDiff('codex'));
  $('#diff-modal').addEventListener('mousedown', (e) => {
    if (e.target === $('#diff-modal')) closeDiff();
  });
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('#diff-modal').classList.contains('hidden')) closeDiff();
  });

  setTarget('claude');
  setGitOpen(localStorage.getItem('gitOpen') !== '0');
  renderSessions();
  renderGit(null);

  const first = state.config.sessions.find((s) => s.id === state.config.activeId) || state.config.sessions[0];
  if (first) activate(first.id);

  setInterval(() => {
    if (document.visibilityState === 'visible') refreshGit();
  }, GIT_POLL_MS);
}

init();
