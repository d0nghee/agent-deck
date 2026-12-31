/* global marked, DOMPurify, hljs, mermaid, deck */
'use strict';

// 채팅 화면: 드라이버 이벤트를 말풍선, 마크다운 답변, 접히는 도구 카드, 허용/거부 버튼으로 그린다.

const MAX_OUTPUT = 6000;

// 도구 종류별 아이콘(16px 선 아이콘). 앱에 고정된 문자열이라 innerHTML로 넣어도 안전하다.
const ICONS = {
  terminal: '<path d="M3 4.5 6.5 8 3 11.5"/><path d="M8.5 11.5H13"/>',
  file: '<path d="M4 2h5l3 3v9H4z"/><path d="M9 2v3h3"/>',
  edit: '<path d="M3 13l.6-2.8L10.9 3a1.2 1.2 0 0 1 1.7 0l.4.4a1.2 1.2 0 0 1 0 1.7L5.8 12.4z"/><path d="M9.8 4.2l2 2"/>',
  search: '<circle cx="7" cy="7" r="4"/><path d="M10 10l3.5 3.5"/>',
  globe: '<circle cx="8" cy="8" r="5.5"/><path d="M2.5 8h11"/><path d="M8 2.5c2 2 2 9 0 11c-2-2-2-9 0-11z"/>',
  agent: '<circle cx="8" cy="5.5" r="2.5"/><path d="M3 13.5c.6-2.6 2.6-4 5-4s4.4 1.4 5 4"/>',
  list: '<path d="M6 4h7M6 8h7M6 12h7"/><path d="M2.5 4h.01M2.5 8h.01M2.5 12h.01"/>',
  code: '<path d="M5.5 4.5 2 8l3.5 3.5"/><path d="M10.5 4.5 14 8l-3.5 3.5"/>',
  tool: '<path d="M10.5 2.5a3 3 0 0 0-2.8 4L2.5 11.7v1.8h1.8l5.2-5.2a3 3 0 0 0 4-2.8l-1.9 1.4-1.6-1.6z"/>',
  shield: '<path d="M8 2l5 2v4c0 3-2.2 5-5 6c-2.8-1-5-3-5-6V4z"/>',
  check: '<path d="M3.5 8.5l3 3 6-7"/>',
  cross: '<path d="M4 4l8 8M12 4l-8 8"/>',
};

function icon(name) {
  const span = document.createElement('span');
  span.className = 'ico';
  span.innerHTML =
    '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.4" ' +
    `stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] || ICONS.tool}</svg>`;
  return span;
}

function chatEl(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

// 파일을 가리키는 링크([이름](C:/폴더/파일.md) 등)는 주소를 data-path에 옮겨 둔다.
// href에 그대로 두면 "C:" 같은 드라이브 문자가 주소 형식으로 취급되어 정리 단계에서 지워진다.
function escapeAttribute(text) {
  return String(text).replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

marked.use({
  renderer: {
    link(token) {
      const href = String(token.href || '');
      if (!href || /^(https?:|mailto:|#)/i.test(href)) return false; // 웹 주소는 기본 처리
      return `<a data-path="${escapeAttribute(href)}">${this.parser.parseInline(token.tokens)}</a>`;
    },
  },
});

function renderMarkdown(text) {
  const html = marked.parse(String(text ?? ''), { breaks: true, gfm: true });
  return DOMPurify.sanitize(html, { FORBID_TAGS: ['style', 'form', 'input', 'button', 'iframe'] });
}

// 머메이드 코드 블록은 그림으로 바꿔 보여 준다. 그린 결과는 원문별로 기억해 두어
// 응답이 흘러나오는 동안 같은 블록을 다시 그릴 때 깜빡이지 않게 한다.
// 문법이 틀렸거나 아직 다 오지 않은 코드는 코드 그대로 둔다.
const mermaidCache = new Map();
let mermaidCount = 0;

function mermaidTheme() {
  return document.documentElement.dataset.theme === 'light' ? 'default' : 'dark';
}

async function mermaidSvg(source) {
  const theme = mermaidTheme();
  const key = `${theme}\n${source}`;
  if (mermaidCache.has(key)) return mermaidCache.get(key);
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: 'strict',
    suppressErrorRendering: true,
    theme,
    fontFamily: 'inherit',
  });
  if (!(await mermaid.parse(source, { suppressErrors: true }))) return '';
  const { svg } = await mermaid.render(`mermaid-${(mermaidCount += 1)}`, source);
  if (mermaidCache.size >= 60) mermaidCache.delete(mermaidCache.keys().next().value);
  mermaidCache.set(key, svg);
  return svg;
}

function drawMermaid(box) {
  const source = box.mermaidSource;
  const show = (svg) => {
    if (!svg || box.mermaidSource !== source) return;
    box.querySelector('.mermaid-view').innerHTML = svg;
    box.classList.add('has-diagram');
  };
  const ready = mermaidCache.get(`${mermaidTheme()}\n${source}`);
  if (ready) show(ready);
  else mermaidSvg(source).then(show, () => {});
}

// 색상 테마가 바뀌면 화면에 있는 그림을 새 색으로 다시 그린다.
function redrawMermaid() {
  if (!window.mermaid) return;
  for (const box of document.querySelectorAll('.mermaid-box')) drawMermaid(box);
}

// 마크다운을 그린 뒤 코드 블록에 언어 표시, 복사 버튼, 문법 강조를 입힌다.
function fillMarkdown(node, text) {
  node.innerHTML = renderMarkdown(text);
  for (const pre of node.querySelectorAll('pre')) {
    const code = pre.querySelector('code');
    if (!code) continue;
    const language = (code.className.match(/language-([\w+#.-]+)/) || [])[1] || '';
    if (language && window.hljs && hljs.getLanguage(language)) {
      try {
        hljs.highlightElement(code);
      } catch {
        // 강조 실패는 무시하고 원문 그대로 둔다
      }
    }
    const box = chatEl('div', 'code-box');
    const bar = chatEl('div', 'code-bar');
    const copy = chatEl('button', 'code-copy', '복사');
    copy.addEventListener('click', () => {
      deck.writeClipboard(code.textContent);
      copy.textContent = '복사됨';
      setTimeout(() => {
        copy.textContent = '복사';
      }, 1200);
    });
    bar.append(chatEl('span', 'code-lang', language || '코드'));
    pre.replaceWith(box);
    if (language === 'mermaid' && window.mermaid && code.textContent.trim()) {
      const toggle = chatEl('button', 'code-copy mermaid-toggle', '코드');
      toggle.addEventListener('click', () => {
        toggle.textContent = box.classList.toggle('as-code') ? '그림' : '코드';
      });
      bar.append(toggle);
      box.classList.add('mermaid-box');
      box.mermaidSource = code.textContent;
      box.append(bar, chatEl('div', 'mermaid-view'), pre);
      drawMermaid(box);
    } else {
      box.append(bar, pre);
    }
    bar.append(copy);
  }
}

function clip(text, max) {
  const value = String(text ?? '');
  return value.length > max ? `${value.slice(0, max)}\n… (${value.length - max}자 생략)` : value;
}

function commandText(command) {
  if (Array.isArray(command)) return command.join(' ');
  return String(command ?? '');
}

// 도구 이름과 입력을 사람이 읽을 제목·요약·본문·아이콘으로 바꾼다.
function describeTool(name, input) {
  const data = input && typeof input === 'object' ? input : {};
  const file = data.file_path || data.path || data.notebook_path || '';
  switch (name) {
    case 'Bash':
    case 'shell':
    case 'shell_command':
    case 'exec_command':
    case 'local_shell_call':
    case 'PowerShell':
      return { icon: 'terminal', title: '명령 실행', detail: commandText(data.command || data.cmd), body: '' };
    case 'exec':
    case 'js': {
      const code = String(data.input || data.code || '');
      return { icon: 'code', title: '코드 실행', detail: data.title || code.split('\n')[0], body: clip(code, 4000) };
    }
    case 'Read':
      return { icon: 'file', title: '파일 읽기', detail: file, body: '' };
    case 'Write':
      return { icon: 'edit', title: '파일 쓰기', detail: file, body: clip(data.content, 3000) };
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit': {
      const edits = Array.isArray(data.edits) ? data.edits : [data];
      const body = edits
        .filter((edit) => edit && (edit.old_string !== undefined || edit.new_string !== undefined))
        .map((edit) => `- ${clip(edit.old_string, 1200)}\n+ ${clip(edit.new_string, 1200)}`)
        .join('\n\n');
      return { icon: 'edit', title: '파일 수정', detail: file, body };
    }
    case 'apply_patch':
      return { icon: 'edit', title: '파일 수정', detail: '', body: clip(data.input || data.patch || '', 4000) };
    case 'file_change': {
      const changes = Array.isArray(data.changes) ? data.changes : [];
      const detail = changes.map((c) => `${c.kind || ''} ${c.path || ''}`.trim()).join(', ');
      return { icon: 'edit', title: '파일 수정', detail, body: '' };
    }
    case 'Glob':
    case 'Grep':
      return { icon: 'search', title: '검색', detail: [data.pattern, data.path].filter(Boolean).join('  in  '), body: '' };
    case 'WebFetch':
      return { icon: 'globe', title: '웹 페이지 읽기', detail: data.url || '', body: '' };
    case 'WebSearch':
    case 'web_search':
      return { icon: 'globe', title: '웹 검색', detail: data.query || '', body: '' };
    case 'Task':
    case 'Agent':
    case 'spawn_agent':
      return {
        icon: 'agent',
        title: '하위 에이전트',
        detail: data.description || data.task_name || '',
        body: clip(data.prompt || data.message, 2000),
      };
    case 'send_task':
      // 다른 에이전트에게 작업을 넘겨도 되는지 Agent Deck이 묻는다.
      return { icon: 'agent', title: `${data.to || '다른 에이전트'}에 작업 넘기기`, detail: data['주의'] || '', body: clip(String(data.instruction || ''), 3000) };
    case 'TodoWrite':
    case 'todo_list':
    case 'update_plan':
      return { icon: 'list', title: '할 일 목록', detail: '', body: '' };
    default: {
      const json = Object.keys(data).length ? JSON.stringify(data, null, 2) : '';
      // MCP 도구는 mcp__서버__도구 형태라, 도구 이름만 제목으로 쓰고 서버는 옆에 적는다.
      const mcp = /^mcp__(.+?)__(.+)$/.exec(name || '');
      if (mcp) return { icon: 'tool', title: mcp[2].replace(/_/g, ' '), detail: mcp[1], body: clip(json, 3000) };
      return { icon: 'tool', title: name || '도구', detail: '', body: clip(json, 3000) };
    }
  }
}

// handlers: { onPermission(requestId, allow), onInterrupt(), onOpenSubagent(toolUseId)(선택) }
// eslint-disable-next-line no-unused-vars
// '요약해 새 대화'로 넘겨받은 첫 메시지의 머리글. app.js의 carryOver와 같은 글이어야 한다.
// Agent Deck이 넣은 작업 요청과 결과도 같은 방식으로 머리글만 보여 준다(누르면 펼친다).
const CARRY_MARK = /^\[(이전 대화에서 이어가기|Agent Deck 작업 (요청|결과))/;

function createChatView(handlers) {
  const root = chatEl('div', 'chat');
  const list = chatEl('div', 'chat-list');
  const working = chatEl('div', 'chat-working hidden');
  const dots = chatEl('span', 'chat-dots');
  dots.append(chatEl('i'), chatEl('i'), chatEl('i'));
  const stop = chatEl('button', 'chat-stop', '중단');
  stop.addEventListener('click', () => handlers.onInterrupt());
  const workingText = chatEl('span', 'chat-working-text', '');
  const workingTime = chatEl('span', 'chat-working-time', '');
  working.append(dots, workingText, workingTime, stop);
  // 응답 중에 보낸 메시지는 차례가 올 때까지 여기에 흐리게 둔다.
  const pendingBox = chatEl('div', 'chat-pending');
  const pendings = new Map(); // id -> { row, text, images }
  root.append(list, pendingBox, working);

  const tools = new Map(); // 도구 ID -> 카드 구성 요소
  const permissions = new Map(); // requestId -> 카드
  let agentName = '';
  let agentIcon = '';

  // 아바타: 고른 그림이나 글자, 없으면 이름 첫 글자.
  function paintAvatar(node) {
    const image = agentIcon.startsWith('data:image/');
    node.classList.toggle('pictured', image);
    node.style.backgroundImage = image ? `url("${agentIcon}")` : '';
    node.textContent = image ? '' : agentIcon || (agentName || '?').slice(0, 1).toUpperCase();
    return node;
  }
  let streaming = null; // 스트리밍 중인 답변 { node, text }
  let turn = null; // 에이전트가 답하고 있는 묶음(.turn-body). 내 메시지가 오면 끊는다.
  let lastAssistant = '';
  let renderQueued = false;
  // 예전 내용을 위에 끼워 넣을 때는 임시 상자에 먼저 그린다(sink). 평소에는 목록 자체다.
  let sink = list;
  let earlier = { before: 0, more: false }; // 아직 불러오지 않은 앞부분
  let loadingEarlier = false;
  // 검색 결과로 대화 중간에 들어가 있으면 아래쪽에도 아직 불러오지 않은 부분이 있다.
  let later = { after: 0, more: false };
  let loadingLater = false;
  let quiet = false; // 참이면 내용을 붙여도 맨 아래로 내리지 않는다
  let loadSeq = 0; // 대화가 바뀌면 진행 중이던 불러오기를 버린다
  let workingSince = 0;
  let workingTimer = 0;
  const PHASES = {
    requesting: '응답을 기다리는 중',
    thinking: '생각하는 중',
    writing: '답변을 쓰는 중',
    tool: '도구를 실행하는 중',
  };

  // 멈춘 것처럼 보이지 않게, 지금 하는 일과 경과 시간을 계속 보여 준다.
  function setPhase(phase) {
    workingText.textContent = PHASES[phase] || PHASES.requesting;
  }

  function tickWorking() {
    const seconds = Math.round((Date.now() - workingSince) / 1000);
    workingTime.textContent = seconds < 60 ? `${seconds}초` : `${Math.floor(seconds / 60)}분 ${seconds % 60}초`;
  }

  function nearBottom() {
    return root.scrollHeight - root.scrollTop - root.clientHeight < 80;
  }

  function scrollToEnd() {
    if (sink !== list || quiet) return; // 앞뒤 내용을 이어 붙이는 중에는 화면을 움직이지 않는다
    root.scrollTop = root.scrollHeight;
  }

  // ---- 파일 경로 링크 ----
  // 글 속의 경로(링크, `코드`)와 도구 카드의 파일 경로 가운데, 실제로 있는 것만 누를 수 있게 만든다.
  const PATH_LIKE = /^[^\s<>"|?*]{1,300}$/;
  const LINK_PATH = /^[^<>"|?*\r\n]{1,400}$/;
  const HAS_EXTENSION = /\.[A-Za-z0-9]{1,8}(?::\d+(?::\d+)?|#L\d+)?$/;

  async function markExisting(pairs) {
    if (!pairs.length || !handlers.onCheckPaths) return;
    let found = [];
    try {
      found = (await handlers.onCheckPaths(pairs.map((pair) => pair.path))) || [];
    } catch {
      return;
    }
    pairs.forEach((pair, index) => {
      if (!found[index]) return;
      pair.node.classList.add('file-link');
      pair.node.dataset.path = pair.path;
      pair.node.dataset.tip = typeof found[index] === 'string' ? found[index] : pair.path;
    });
  }

  function linkPaths(node) {
    const pairs = [];
    // 웹 주소는 어디로 가는지 커서를 올리면 보이게 한다.
    for (const link of node.querySelectorAll('a[href]')) {
      link.dataset.tip = link.getAttribute('href');
      link.removeAttribute('title');
    }
    for (const link of node.querySelectorAll('a[data-path]')) {
      let target = link.dataset.path || '';
      if (/%[0-9A-Fa-f]{2}/.test(target)) {
        try {
          target = decodeURIComponent(target);
        } catch {
          // 그대로 쓴다
        }
      }
      // 링크로 적힌 경로는 빈칸이 들어 있어도 받는다.
      if (LINK_PATH.test(target)) pairs.push({ node: link, path: target });
    }
    for (const code of node.querySelectorAll('code')) {
      if (code.closest('pre') || code.closest('a')) continue;
      const text = code.textContent.trim();
      if (PATH_LIKE.test(text) && (/[\\/]/.test(text) || HAS_EXTENSION.test(text))) pairs.push({ node: code, path: text });
    }
    markExisting(pairs.slice(0, 60));
  }

  const FILE_TOOLS = new Set(['Read', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'file_change']);
  const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'file_change']);

  // 에이전틱 검토 버튼. 다른 에이전트가 검증할 문서(지시서)마다 한 줄을 두고, 같은 문서는 가장 최근 자리에만 남긴다.
  // 이름 규칙은 src/collab.js의 isBriefName과 같다.
  const reviewRows = new Map(); // 실제 경로 → 줄
  function isBriefPath(file) {
    const name = String(file || '').split(/[\\/]/).pop();
    return /\.md$/i.test(name) && /지시서|평가서|검증|instruction|eval/i.test(name);
  }
  // 답변이 바꾼 파일의 요약. 누르면 오른쪽 변경 패널에서 그 답변을 보여 준다.
  let lastTurn = null;
  function showChanges(entry) {
    if (!handlers.onChanges || !entry || !lastTurn || !lastTurn.isConnected) return;
    const add = entry.files.reduce((sum, file) => sum + file.add, 0);
    const del = entry.files.reduce((sum, file) => sum + file.del, 0);
    const row = chatEl('button', 'turn-changes');
    row.type = 'button';
    row.dataset.tip = entry.files.map((file) => file.path).slice(0, 12).join('\n');
    row.append(icon('file'), chatEl('span', '', `파일 ${entry.files.length}`), chatEl('span', 'add', `+${add}`), chatEl('span', 'del', `−${del}`));
    row.addEventListener('click', () => handlers.onChanges(entry.id));
    const stick = nearBottom();
    lastTurn.append(row);
    if (stick) scrollToEnd();
  }

  function offerReview(file, title) {
    if (!handlers.onReview || !file) return;
    const key = file.toLowerCase();
    const old = reviewRows.get(key);
    if (old) old.remove();
    const row = chatEl('div', 'review-offer');
    const name = chatEl('span', 'review-file file-link', title || file.split(/[\\/]/).pop());
    name.dataset.path = file;
    name.dataset.tip = file;
    const go = chatEl('button', 'review-btn', '에이전틱 검토');
    go.type = 'button';
    go.addEventListener('click', () => handlers.onReview(file, go, false));
    const more = chatEl('button', 'review-more', '▾');
    more.type = 'button';
    more.setAttribute('aria-label', '검토 선택');
    more.addEventListener('click', (e) => {
      e.stopPropagation(); // 창의 클릭 처리가 방금 연 메뉴를 닫지 않게
      handlers.onReview(file, more, true);
    });
    row.append(icon('file'), name, go, more);
    const stick = nearBottom();
    turnBody().append(row);
    reviewRows.set(key, row);
    if (stick) scrollToEnd();
  }

  function linkToolPaths(detail, name, input) {
    if (!FILE_TOOLS.has(name) || !input || typeof input !== 'object') return;
    const changes = Array.isArray(input.changes) ? input.changes.filter((change) => change && typeof change.path === 'string') : [];
    const single = input.file_path || input.path || input.notebook_path;
    const pairs = [];
    if (changes.length) {
      detail.replaceChildren();
      changes.forEach((change, index) => {
        if (index) detail.append(', ');
        if (change.kind) detail.append(`${change.kind} `);
        const span = chatEl('span', 'file-ref', change.path);
        detail.append(span);
        pairs.push({ node: span, path: change.path });
      });
    } else if (typeof single === 'string' && single) {
      const span = chatEl('span', 'file-ref', single);
      detail.replaceChildren(span);
      pairs.push({ node: span, path: single });
    }
    markExisting(pairs.slice(0, 20)).then(() => {
      // 에이전트가 만들거나 고친 문서의 이름이 지시서로 보이면, 알리지 않았어도 검토 버튼을 띄운다.
      if (!WRITE_TOOLS.has(name)) return;
      for (const pair of pairs) {
        if (pair.node.classList.contains('file-link') && isBriefPath(pair.path)) offerReview(pair.node.dataset.tip || pair.path, '');
      }
    });
  }

  // 누르면 주소(파일의 실제 경로, 웹 주소)를 복사한다. Ctrl+클릭은 열고, 파일의 오른쪽 클릭은 폴더에서 보여 준다.
  function onPathClick(e, reveal) {
    const link = e.target.closest ? e.target.closest('.file-link') : null;
    if (link && root.contains(link)) {
      e.preventDefault();
      e.stopPropagation();
      if (reveal) {
        if (handlers.onOpenPath) handlers.onOpenPath(link.dataset.path, true);
      } else if (e.ctrlKey || e.metaKey) {
        if (handlers.onOpenPath) handlers.onOpenPath(link.dataset.path, false);
      } else if (handlers.onCopyLink) {
        handlers.onCopyLink(link.dataset.tip || link.dataset.path);
      }
      return;
    }
    // 웹 주소는 창 안에서 열리지 않게 한다. Ctrl+클릭이면 브라우저로 넘긴다.
    const anchor = e.type === 'click' && e.target.closest ? e.target.closest('a[href]') : null;
    if (anchor && root.contains(anchor)) {
      e.preventDefault();
      const href = anchor.getAttribute('href') || '';
      if (!/^https?:\/\//i.test(href)) return;
      if (e.ctrlKey || e.metaKey) {
        if (handlers.onOpenUrl) handlers.onOpenUrl(href);
      } else if (handlers.onCopyLink) {
        handlers.onCopyLink(href);
      }
    }
  }
  // 링크에 커서를 올리면 어디로 가는지(파일의 실제 경로, 웹 주소) 작은 말풍선으로 보여 준다.
  const tip = chatEl('div', 'link-tip hidden');
  document.body.append(tip);
  let tipTimer = 0;
  function hideTip() {
    clearTimeout(tipTimer);
    tip.classList.add('hidden');
  }
  root.addEventListener('mouseover', (e) => {
    const link = e.target.closest ? e.target.closest('[data-tip]') : null;
    if (!link || !root.contains(link)) return;
    clearTimeout(tipTimer);
    tipTimer = setTimeout(() => {
      if (!link.isConnected) return;
      tip.textContent = `${link.dataset.tip}
클릭: 복사 · Ctrl+클릭: 열기`;
      tip.classList.remove('hidden');
      const rect = link.getBoundingClientRect();
      const above = rect.top - tip.offsetHeight - 6;
      tip.style.top = `${above < 4 ? rect.bottom + 6 : above}px`;
      tip.style.left = `${Math.max(4, Math.min(rect.left, window.innerWidth - tip.offsetWidth - 4))}px`;
    }, 200);
  });
  root.addEventListener('mouseout', (e) => {
    if (e.target.closest && e.target.closest('[data-tip]')) hideTip();
  });
  root.addEventListener('scroll', hideTip, { passive: true });
  root.addEventListener('mousedown', hideTip);

  root.addEventListener('click', (e) => onPathClick(e, false));
  root.addEventListener('contextmenu', (e) => {
    const link = e.target.closest ? e.target.closest('.file-link') : null;
    if (!link || !root.contains(link)) return;
    if (!handlers.onPathMenu) {
      onPathClick(e, true);
      return;
    }
    // 파일의 오른쪽 클릭: 폴더에서 보기, 에이전틱 검토
    e.preventDefault();
    e.stopPropagation();
    hideTip();
    handlers.onPathMenu(link, link.dataset.path, link.dataset.tip || link.dataset.path);
  });

  function renderItems(items) {
    for (const item of items) {
      if (item.type === 'user') addUser(item.text, [], item.at || 0);
      else if (item.type === 'assistant') addAssistant(item.text, item.at || 0);
      else if (item.type === 'tool') upsertTool({ ...item, status: item.isError ? 'error' : 'done' });
      streaming = null;
    }
  }

  function maybeLoadEarlier() {
    if (earlier.more && !loadingEarlier && root.scrollTop < 400) loadEarlier();
  }

  // 앞부분 한 쪽을 불러와 목록 위에 끼워 넣는다. 보고 있던 위치는 그대로 둔다.
  async function loadEarlier() {
    if (!handlers.onLoadEarlier) return;
    const seq = loadSeq;
    loadingEarlier = true;
    const mark = chatEl('div', 'chat-earlier');
    mark.append(chatEl('i'), chatEl('i'), chatEl('i'));
    list.prepend(mark);
    let page = null;
    try {
      page = await handlers.onLoadEarlier(earlier.before);
    } catch {
      page = null;
    }
    mark.remove();
    if (seq !== loadSeq) return; // 그 사이 다른 대화를 열었다
    loadingEarlier = false;
    if (!page || !Array.isArray(page.items)) {
      earlier = { before: 0, more: false };
      return;
    }
    const saved = { turn, streaming, lastAssistant };
    const box = chatEl('div');
    sink = box;
    turn = null;
    streaming = null;
    try {
      renderItems(page.items);
    } finally {
      sink = list;
      turn = saved.turn;
      streaming = saved.streaming;
      lastAssistant = saved.lastAssistant;
    }
    const height = root.scrollHeight;
    const top = root.scrollTop;
    list.prepend(...box.childNodes);
    root.scrollTop = top + (root.scrollHeight - height);
    earlier = { before: page.before, more: Boolean(page.more) && page.before < earlier.before };
    setTimeout(maybeLoadEarlier, 0);
  }

  function maybeLoadLater() {
    if (later.more && !loadingLater && root.scrollHeight - root.scrollTop - root.clientHeight < 400) loadLater();
  }

  // 대화 중간에 들어가 있을 때, 아래쪽 한 쪽을 불러와 이어 붙인다.
  async function loadLater() {
    if (!handlers.onLoadLater) return;
    const seq = loadSeq;
    loadingLater = true;
    let page = null;
    try {
      page = await handlers.onLoadLater(later.after);
    } catch {
      page = null;
    }
    if (seq !== loadSeq) return;
    loadingLater = false;
    if (!page || !Array.isArray(page.items)) {
      later = { after: 0, more: false };
      return;
    }
    quiet = true;
    try {
      renderItems(page.items);
    } finally {
      quiet = false;
    }
    later = { after: page.after, more: Boolean(page.moreAfter) && page.after > later.after };
    setTimeout(maybeLoadLater, 0);
  }

  // 찾은 글이 있는 줄을 표시하고, 글자가 한 덩어리로 있으면 그 부분을 칠한다.
  function markHit(query) {
    const needle = query.toLowerCase();
    const row = [...list.children].find((node) => node.textContent.toLowerCase().includes(needle)) || list.firstElementChild;
    if (!row) return;
    row.classList.add('search-hit');
    const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
    const nodes = [];
    while (walker.nextNode()) {
      if (walker.currentNode.nodeValue.toLowerCase().includes(needle)) nodes.push(walker.currentNode);
    }
    for (const node of nodes.slice(0, 20)) {
      const index = node.nodeValue.toLowerCase().indexOf(needle);
      const range = document.createRange();
      range.setStart(node, index);
      range.setEnd(node, index + needle.length);
      const mark = document.createElement('mark');
      mark.className = 'search-mark';
      try {
        range.surroundContents(mark);
      } catch {
        // 글자가 여러 요소에 걸쳐 있으면 줄 표시만 남긴다.
      }
    }
    row.scrollIntoView({ block: 'start' });
  }

  root.addEventListener(
    'scroll',
    () => {
      maybeLoadEarlier();
      maybeLoadLater();
    },
    { passive: true },
  );

  function clearEmpty() {
    const empty = list.querySelector('.chat-empty');
    if (empty) empty.remove();
  }

  // resumed: 이어 여는 대화인데 예전 내용을 불러올 수 없는 경우(대화 기록을 읽지 못하는 CLI)
  function showEmpty(resumed) {
    if (list.children.length) return;
    const empty = chatEl('div', 'chat-empty');
    empty.append(
      paintAvatar(chatEl('div', 'chat-empty-mark')),
      chatEl('div', 'chat-empty-title', resumed ? `${agentName || '에이전트'} 대화 이어가기` : `${agentName || '에이전트'}와 새 대화`),
      chatEl('div', 'chat-empty-hint', resumed ? '이전 내용은 표시되지 않습니다.' : '아래 입력창에 메시지를 쓰면 시작됩니다.'),
    );
    list.append(empty);
  }

  // 에이전트의 답(글, 도구 카드, 허용 질문)은 아바타가 붙은 한 묶음 안에 쌓는다.
  function turnBody() {
    if (turn) return turn;
    clearEmpty();
    const row = chatEl('div', 'turn');
    const avatar = paintAvatar(chatEl('div', 'avatar'));
    const column = chatEl('div', 'turn-col');
    const body = chatEl('div', 'turn-body');
    column.append(chatEl('div', 'turn-name', agentName), body);
    row.append(avatar, column);
    sink.append(row);
    turn = body;
    lastTurn = body;
    return turn;
  }

  function append(node) {
    const stick = nearBottom();
    turnBody().append(node);
    if (stick) scrollToEnd();
  }

  // 대기 중인 메시지. onCancel이 있으면 취소 버튼을 붙인다(아직 CLI에 넘기지 않은 것만 취소할 수 있다).
  // onIntercept가 있으면 말풍선 아래에 '지금 보내기' 버튼을 붙인다(지금 답변을 멈추고 이 메시지를 바로 보낸다).
  function addPending(id, text, images = [], onCancel = null, onIntercept = null) {
    const row = chatEl('div', 'msg-user pending');
    const column = chatEl('div', 'msg-user-col');
    column.append(chatEl('div', 'bubble', images.length ? `${text}  (이미지 ${images.length})` : text));
    if (onIntercept) {
      const now = chatEl('button', 'pending-now', '지금 보내기');
      now.type = 'button';
      now.title = '지금 답변을 멈추고 이 메시지를 바로 보냅니다';
      now.addEventListener('click', () => {
        now.disabled = true;
        onIntercept();
      });
      column.append(now);
    }
    row.append(column);
    if (onCancel) {
      const cancel = chatEl('button', 'pending-cancel', '×');
      cancel.type = 'button';
      cancel.title = '보내지 않기';
      cancel.addEventListener('click', () => {
        removePending(id);
        onCancel();
      });
      row.append(cancel);
    }
    pendingBox.append(row);
    pendings.set(id, { row, text, images });
    root.scrollTop = root.scrollHeight;
  }

  function removePending(id) {
    const pending = pendings.get(id);
    if (!pending) return null;
    pending.row.remove();
    pendings.delete(id);
    return pending;
  }

  // 차례가 된 메시지를 보통 말풍선으로 옮긴다.
  function startPending(id) {
    const pending = removePending(id);
    if (pending) addUser(pending.text, pending.images);
    return Boolean(pending);
  }

  // ---- 에이전트끼리 주고받는 작업 카드 ----
  // 한 줄짜리 카드: 방향, 상대, 작업 이름, 상태. 자세한 것은 커서를 올리면 보인다.
  const taskCards = new Map(); // `${id}:${dir}` -> { card, state, stop }
  const TASK_STATES = {
    queued: '대기',
    running: '작업 중',
    needs_user: '확인 필요',
    held: '멈춤',
    returned: '',
    failed: '실패',
    cancelled: '중단됨',
  };
  function showTask(task, onStop, onContinue) {
    const key = `${task.id}:${task.dir}`;
    let entry = taskCards.get(key);
    if (!entry) {
      clearEmpty();
      const card = chatEl('div', 'task-card');
      const state = chatEl('span', 'task-state');
      const stop = chatEl('button', 'task-stop', '중단');
      stop.type = 'button';
      stop.addEventListener('click', () => {
        stop.disabled = true;
        onStop();
      });
      // 검토: 회차, 결과서 열기, 사용량 때문에 멈춘 단계를 이어 가는 버튼
      const round = chatEl('span', 'task-round');
      const file = chatEl('button', 'task-file hidden');
      file.type = 'button';
      file.append(icon('file'));
      file.addEventListener('click', () => {
        if (file.dataset.path && handlers.onOpenPath) handlers.onOpenPath(file.dataset.path, false);
      });
      const resume = chatEl('button', 'task-stop task-continue hidden', '이어서 진행');
      resume.type = 'button';
      resume.addEventListener('click', () => {
        if (onContinue) onContinue();
      });
      card.append(
        chatEl('span', 'task-dir', task.dir === 'out' ? '→' : '←'),
        chatEl('span', 'task-peer', task.peer),
        chatEl('span', 'task-title', `#${task.n} ${task.title}`),
        round,
        state,
        file,
        resume,
        stop,
      );
      const stick = nearBottom();
      sink.append(card);
      turn = null;
      if (stick) scrollToEnd();
      entry = { card, state, stop, round, file, resume };
      taskCards.set(key, entry);
    }
    const active = task.status === 'queued' || task.status === 'running' || task.status === 'needs_user' || task.status === 'held';
    entry.stop.disabled = false;
    entry.round.textContent = task.round ? `${task.round}/${task.max}` : '';
    entry.file.classList.toggle('hidden', !task.file);
    entry.file.dataset.path = task.file || '';
    entry.file.dataset.tip = task.file || '';
    // 이어서 진행은 요청한 쪽 카드에만 둔다(누르는 것은 한 번이면 된다).
    entry.resume.classList.toggle('hidden', !(task.status === 'held' && task.dir === 'out'));
    entry.card.dataset.status = task.status;
    entry.card.dataset.verdict = task.verdict || '';
    entry.state.textContent = [task.status === 'returned' ? task.verdict : TASK_STATES[task.status] || '', task.reason || ''].filter(Boolean).join(' · ');
    entry.stop.classList.toggle('hidden', !active);
    entry.card.title = [
      task.dir === 'out' ? `${task.peer}에 넘긴 작업` : `${task.peer}가 맡긴 작업`,
      task.title,
      task.file ? `결과 파일: ${task.file}` : '',
    ]
      .filter(Boolean)
      .join('\n');
  }

  function clearPending() {
    pendingBox.replaceChildren();
    pendings.clear();
  }

  // images: [{ mediaType, data(base64) }] — 첨부한 이미지는 말풍선 위에 작게 보여 준다.
  // 말풍선에 커서를 올리면 보내거나 받은 시각이 뜬다. 오늘이 아니면 날짜도 붙인다.
  function stamp(node, at) {
    if (!at) return;
    const date = new Date(at);
    const time = date.toLocaleTimeString('ko-KR', { hour: 'numeric', minute: '2-digit' });
    const today = date.toDateString() === new Date().toDateString();
    node.title = today ? time : `${date.toLocaleDateString('ko-KR', { year: 'numeric', month: 'long', day: 'numeric' })} ${time}`;
  }

  // at: 보낸 시각. 기록에서 불러온 것은 기록의 시각을, 지금 보낸 것은 지금 시각을 쓴다.
  function addUser(text, images = [], at = Date.now()) {
    clearEmpty();
    turn = null;
    streaming = null;
    const row = chatEl('div', 'msg-user');
    const column = chatEl('div', 'msg-user-col');
    if (images.length) {
      const strip = chatEl('div', 'bubble-images');
      for (const image of images) {
        const img = chatEl('img');
        img.src = `data:${image.mediaType};base64,${image.data}`;
        img.alt = '첨부 이미지';
        strip.append(img);
      }
      column.append(strip);
    }
    // 이전 대화를 넘겨받은 첫 메시지는 기록 전체가 붙어 있어 아주 길다. 머리글 한 줄만 보여 준다.
    const carried = CARRY_MARK.test(text);
    const bubble = chatEl('div', `bubble ${carried ? 'carried' : ''}`, carried ? text.split('\n')[0] : text);
    if (carried) {
      // 누르면 전체 내용을 펼치고 접는다.
      let open = false;
      bubble.addEventListener('click', () => {
        if (window.getSelection && String(window.getSelection())) return;
        open = !open;
        bubble.textContent = open ? text : text.split('\n')[0];
        bubble.classList.toggle('open', open);
      });
    }
    stamp(bubble, at);
    column.append(bubble);
    row.append(column);
    sink.append(row);
    scrollToEnd();
  }

  function assistantNode() {
    const body = chatEl('div', 'md');
    append(body);
    return body;
  }

  function addAssistant(text, at = Date.now()) {
    const stick = nearBottom();
    const body = streaming ? streaming.node : assistantNode();
    streaming = null;
    stamp(body, at);
    fillMarkdown(body, text);
    linkPaths(body);
    lastAssistant = text;
    if (stick) scrollToEnd();
  }

  function addDelta(text) {
    if (!streaming) streaming = { node: assistantNode(), text: '' };
    streaming.text += text;
    if (renderQueued) return;
    renderQueued = true;
    // 창이 가려져 있어도 갱신되도록 일반 타이머를 쓴다.
    setTimeout(() => {
      renderQueued = false;
      if (!streaming) return;
      const stick = nearBottom();
      fillMarkdown(streaming.node, streaming.text);
      if (stick) scrollToEnd();
    }, 60);
  }

  function setToolStatus(tool, status) {
    tool.card.dataset.status = status;
    tool.state.replaceChildren();
    if (status === 'running') tool.state.append(chatEl('span', 'spinner'));
    else if (status === 'error') tool.state.append(icon('cross'));
    else tool.state.append(icon('check'));
    tool.state.title = status === 'running' ? '실행 중' : status === 'error' ? '실패' : '완료';
  }

  function upsertTool(event) {
    streaming = null; // 도구 실행 뒤의 글은 새 답변 덩어리로 시작한다
    let tool = tools.get(event.id);
    if (!tool) {
      const card = chatEl('details', 'tool');
      const summary = chatEl('summary');
      const iconBox = chatEl('span', 'tool-icon');
      const title = chatEl('span', 'tool-title');
      const detail = chatEl('span', 'tool-detail');
      const state = chatEl('span', 'tool-state');
      const chevron = chatEl('span', 'tool-chevron');
      summary.append(iconBox, title, detail, state, chevron);
      const body = chatEl('pre', 'tool-body hidden');
      const output = chatEl('pre', 'tool-output hidden');
      card.append(summary, body, output);
      tool = { card, iconBox, title, detail, state, body, output, link: null };
      tools.set(event.id, tool);
      appendTool(card);
    }
    if (event.name !== undefined) {
      const described = describeTool(event.name, event.input);
      tool.iconBox.replaceChildren(icon(described.icon));
      tool.card.dataset.kind = described.icon; // 종류별 색을 고른다
      tool.title.textContent = described.title;
      tool.detail.textContent = described.detail;
      tool.detail.title = described.detail;
      linkToolPaths(tool.detail, event.name, event.input);
      tool.body.textContent = described.body;
      tool.body.classList.toggle('hidden', !described.body);
      // 하위 에이전트를 띄운 도구에는 그 에이전트의 대화를 여는 버튼을 붙인다.
      if (described.icon === 'agent' && handlers.onOpenSubagent && !tool.link) {
        tool.link = chatEl('button', 'tool-link', '대화 보기');
        tool.link.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          handlers.onOpenSubagent(event.id, event.input || {});
        });
        tool.state.before(tool.link);
      }
    }
    if (event.output) {
      tool.output.textContent = clip(event.output, MAX_OUTPUT);
      tool.output.classList.remove('hidden');
    }
    tool.card.classList.toggle('empty', tool.body.classList.contains('hidden') && tool.output.classList.contains('hidden'));
    setToolStatus(tool, event.status || (event.isError ? 'error' : 'done'));
    const group = tool.card.closest('.tool-group');
    if (group) updateToolGroup(group);
  }

  // 연달아 나오는 작업 카드는 한 묶음으로 접어 둔다. 묶음을 누르면 안의 카드들이 펼쳐진다.
  function appendTool(card) {
    const body = turnBody();
    const last = body.lastElementChild;
    const stick = nearBottom();
    if (last && last.classList.contains('tool-group')) {
      last.querySelector('.tool-group-body').append(card);
    } else if (last && last.classList.contains('tool')) {
      const group = chatEl('details', 'tool-group');
      const summary = chatEl('summary');
      const iconBox = chatEl('span', 'tool-icon');
      iconBox.append(icon('list'));
      summary.append(
        iconBox,
        chatEl('span', 'tool-title group-title'),
        chatEl('span', 'tool-detail group-detail'),
        chatEl('span', 'tool-state group-state'),
        chatEl('span', 'tool-chevron'),
      );
      const inner = chatEl('div', 'tool-group-body');
      group.append(summary, inner);
      last.replaceWith(group);
      inner.append(last, card);
    } else {
      body.append(card);
    }
    if (stick) scrollToEnd();
  }

  // 묶음의 한 줄 요약: 작업 개수, 지금 실행 중인 작업(없으면 종류별 개수), 전체 상태
  function updateToolGroup(group) {
    const cards = [...group.querySelectorAll(':scope > .tool-group-body > .tool')];
    const running = cards.find((card) => card.dataset.status === 'running');
    const failed = cards.filter((card) => card.dataset.status === 'error').length;
    group.querySelector('.group-title').textContent = `작업 ${cards.length}개`;
    const detail = group.querySelector('.group-detail');
    // 종류마다 그 종류의 색으로 적는다.
    const kindSpan = (card, text) => {
      const span = chatEl('span', 'group-kind', text);
      span.dataset.kind = card.dataset.kind || 'tool';
      return span;
    };
    detail.replaceChildren();
    if (running) {
      detail.append(kindSpan(running, running.querySelector('.tool-title').textContent));
      const text = running.querySelector('.tool-detail').textContent;
      if (text) detail.append(`  ${text}`);
    } else {
      const counts = new Map();
      for (const card of cards) {
        const title = card.querySelector('.tool-title').textContent;
        const found = counts.get(title) || { card, count: 0 };
        found.count += 1;
        counts.set(title, found);
      }
      [...counts].forEach(([title, found], index) => {
        if (index) detail.append(' · ');
        detail.append(kindSpan(found.card, `${title} ${found.count}`));
      });
    }
    const state = group.querySelector('.group-state');
    state.replaceChildren();
    // 실패한 뒤 다시 해서 성공하는 경우가 많으므로, 묶음의 상태는 가장 마지막 작업의 결과로 보여 준다.
    // 중간에 실패가 있었으면 커서를 올렸을 때 알려 준다.
    const lastFailed = cards.length > 0 && cards[cards.length - 1].dataset.status === 'error';
    if (running) state.append(chatEl('span', 'spinner'));
    else if (lastFailed) state.append(icon('cross'));
    else state.append(icon('check'));
    state.title = !running && failed ? (lastFailed ? `실패 ${failed}개` : `중간에 실패 ${failed}개, 마지막은 성공`) : '';
    group.dataset.status = running ? 'running' : lastFailed ? 'error' : 'done';
  }

  function addPermission(event) {
    const described = describeTool(event.toolName, event.input);
    const card = chatEl('div', 'perm');
    const head = chatEl('div', 'perm-head');
    head.append(icon('shield'), chatEl('span', 'perm-title', `${described.title} — 허용할까요?`));
    card.append(head);
    if (described.detail) card.append(chatEl('div', 'perm-detail', described.detail));
    if (described.body) card.append(chatEl('pre', 'perm-body', described.body));
    const actions = chatEl('div', 'perm-actions');
    const allow = chatEl('button', 'btn primary small', '허용');
    const deny = chatEl('button', 'btn ghost small', '거부');
    const settle = (allowed) => {
      handlers.onPermission(event.requestId, allowed);
      permissions.delete(event.requestId);
      actions.replaceChildren(chatEl('span', 'perm-result', allowed ? '허용함' : '거부함'));
      card.classList.add('settled');
    };
    allow.addEventListener('click', () => settle(true));
    deny.addEventListener('click', () => settle(false));
    actions.append(allow, deny);
    // 에이전트끼리 작업 넘기기는 앞으로 묻지 않게 할 수 있다.
    if (event.toolName === 'send_task' && handlers.onAlwaysAllow) {
      const always = chatEl('button', 'btn ghost small', '항상 허용');
      always.title = '앞으로 에이전트끼리 작업을 넘길 때 묻지 않습니다. 에이전트 메뉴에서 다시 켤 수 있습니다.';
      always.addEventListener('click', () => {
        handlers.onAlwaysAllow();
        settle(true);
      });
      actions.append(always);
    }
    card.append(actions);
    permissions.set(event.requestId, { card, actions });
    append(card);
    scrollToEnd();
  }

  function closePermission(requestId) {
    const entry = permissions.get(requestId);
    if (!entry) return;
    permissions.delete(requestId);
    entry.actions.replaceChildren(chatEl('span', 'perm-result', '만료됨'));
    entry.card.classList.add('settled');
  }

  function addNotice(text, isError) {
    clearEmpty();
    const stick = nearBottom();
    sink.append(chatEl('div', `notice ${isError ? 'error' : ''}`, text));
    turn = null;
    if (stick) scrollToEnd();
  }

  function setWorking(on) {
    working.classList.toggle('hidden', !on);
    clearInterval(workingTimer);
    if (on) {
      workingSince = Date.now();
      setPhase('requesting');
      tickWorking();
      workingTimer = setInterval(tickWorking, 1000);
      scrollToEnd();
    }
    if (!on) {
      streaming = null;
      // 응답이 끝났는데 '실행 중'으로 남은 도구는 끝난 것으로 표시한다.
      for (const tool of tools.values()) {
        if (tool.card.dataset.status === 'running') setToolStatus(tool, 'done');
      }
      for (const group of list.querySelectorAll('.tool-group')) updateToolGroup(group);
    }
  }

  return {
    root,
    addUser,
    addPending,
    startPending,
    showTask,
    offerReview,
    showChanges,
    removePending,
    clearPending,
    // 에이전트 이름과 색. 아바타와 강조 색에 쓴다.
    setAgent(name, color, icon = '') {
      agentName = name;
      agentIcon = typeof icon === 'string' ? icon : '';
      root.style.setProperty('--agent', color);
      for (const node of list.querySelectorAll('.turn-name')) node.textContent = name;
      for (const node of list.querySelectorAll('.avatar, .chat-empty-mark')) paintAvatar(node);
    },
    // 예전 대화 내용으로 화면을 채운다. items: [{ type: 'user' | 'assistant' | 'tool', ... }]
    // page: 항목 배열, 또는 { items, before, more } — more가 참이면 위로 스크롤할 때 앞부분을 이어서 불러온다.
    // options.highlight: 검색어. 주면 그 글이 있는 줄을 맨 위에 두고 표시한다(대화 중간으로 들어간 경우).
    load(page, resumed = false, options = {}) {
      const items = Array.isArray(page) ? page : (page && page.items) || [];
      const paged = !Array.isArray(page) && page;
      loadSeq += 1;
      clearPending();
      taskCards.clear();
      loadingEarlier = false;
      loadingLater = false;
      earlier = paged ? { before: page.before, more: Boolean(page.more) } : { before: 0, more: false };
      later = paged && page.moreAfter ? { after: page.after, more: true } : { after: 0, more: false };
      list.replaceChildren();
      tools.clear();
      permissions.clear();
      streaming = null;
      turn = null;
      lastAssistant = '';
      setWorking(false);
      quiet = Boolean(options.highlight);
      try {
        renderItems(items);
      } finally {
        quiet = false;
      }
      showEmpty(resumed);
      if (options.highlight) {
        root.scrollTop = 0;
        markHit(options.highlight);
      } else {
        scrollToEnd();
      }
      // 화면이 다 차지 않았으면 바로 더 불러온다
      setTimeout(() => {
        maybeLoadEarlier();
        maybeLoadLater();
      }, 0);
    },
    // 대화 중간을 보고 있어서 최신 내용이 화면에 없는 상태인지
    isDetached: () => later.more,
    handle(event) {
      // 대화 중간을 보는 동안 새로 온 내용은 그리지 않는다(순서가 어긋난다). 최신으로 돌아가면 기록에서 다시 읽는다.
      if (later.more) {
        if (event.type === 'delta' || event.type === 'assistant' || event.type === 'tool') return;
        if (event.type === 'permission' && handlers.onLatest) {
          // 허용 질문은 놓치면 안 되므로 최신 내용으로 돌아간 뒤 보여 준다.
          Promise.resolve(handlers.onLatest()).then(() => addPermission(event));
          return;
        }
      }
      if (event.type === 'phase') setPhase(event.phase);
      else if (event.type === 'delta') addDelta(event.text);
      else if (event.type === 'assistant') addAssistant(event.text);
      else if (event.type === 'tool') upsertTool(event);
      else if (event.type === 'permission') addPermission(event);
      else if (event.type === 'permission_closed') closePermission(event.requestId);
      else if (event.type === 'notice') addNotice(event.text, true);
      else if (event.type === 'turn') {
        setWorking(event.state === 'running');
        if (event.state === 'idle' && event.error) addNotice(event.error, event.error !== '중단했습니다.');
      }
    },
    lastAssistantText: () => lastAssistant,
    // 대화 안에 남기는 한 줄 안내(오류 아님)
    note: (text) => addNotice(text, false),
    // 마지막으로 보낸 내 메시지(대기 중인 것은 뺀다)
    lastUserText() {
      const bubbles = list.querySelectorAll('.msg-user .bubble');
      return bubbles.length ? bubbles[bubbles.length - 1].textContent : '';
    },
    // 다른 곳으로 옮겨 붙이면 스크롤이 맨 위로 돌아가므로, 옮기기 전 위치를 기억했다가 되돌린다.
    keepScroll() {
      const atEnd = nearBottom();
      const top = root.scrollTop;
      return () => {
        root.scrollTop = atEnd ? root.scrollHeight : top;
      };
    },
    // 이 화면 안에서 드래그해 선택한 글
    selectionText() {
      const selection = window.getSelection();
      if (!selection || selection.isCollapsed || !root.contains(selection.anchorNode)) return '';
      return selection.toString();
    },
  };
}
