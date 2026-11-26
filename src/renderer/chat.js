/* global marked, DOMPurify */
'use strict';

// 채팅 화면: 드라이버 이벤트를 말풍선, 마크다운 답변, 접히는 도구 카드, 허용/거부 버튼으로 그린다.

const MAX_OUTPUT = 6000;

function chatEl(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function renderMarkdown(text) {
  const html = marked.parse(String(text ?? ''), { breaks: true, gfm: true });
  return DOMPurify.sanitize(html, { FORBID_TAGS: ['style', 'form', 'input', 'button', 'iframe'] });
}

function clip(text, max) {
  const value = String(text ?? '');
  return value.length > max ? `${value.slice(0, max)}\n… (${value.length - max}자 생략)` : value;
}

function commandText(command) {
  if (Array.isArray(command)) return command.join(' ');
  return String(command ?? '');
}

// 도구 이름과 입력을 사람이 읽을 제목·요약·본문으로 바꾼다.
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
      return { title: '명령 실행', detail: commandText(data.command || data.cmd), body: '' };
    case 'exec':
    case 'js': {
      const code = String(data.input || data.code || '');
      return { title: '코드 실행', detail: data.title || code.split('\n')[0], body: clip(code, 4000) };
    }
    case 'Read':
      return { title: '파일 읽기', detail: file, body: '' };
    case 'Write':
      return { title: '파일 쓰기', detail: file, body: clip(data.content, 3000) };
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit': {
      const edits = Array.isArray(data.edits) ? data.edits : [data];
      const body = edits
        .filter((edit) => edit && (edit.old_string !== undefined || edit.new_string !== undefined))
        .map((edit) => `- ${clip(edit.old_string, 1200)}\n+ ${clip(edit.new_string, 1200)}`)
        .join('\n\n');
      return { title: '파일 수정', detail: file, body };
    }
    case 'apply_patch':
      return { title: '파일 수정', detail: '', body: clip(data.input || data.patch || '', 4000) };
    case 'file_change': {
      const changes = Array.isArray(data.changes) ? data.changes : [];
      return { title: '파일 수정', detail: changes.map((c) => `${c.kind || ''} ${c.path || ''}`.trim()).join(', '), body: '' };
    }
    case 'Glob':
    case 'Grep':
      return { title: '검색', detail: [data.pattern, data.path].filter(Boolean).join('  in  '), body: '' };
    case 'WebFetch':
      return { title: '웹 페이지 읽기', detail: data.url || '', body: '' };
    case 'WebSearch':
    case 'web_search':
      return { title: '웹 검색', detail: data.query || '', body: '' };
    case 'Task':
    case 'Agent':
      return { title: '하위 에이전트', detail: data.description || '', body: clip(data.prompt, 2000) };
    case 'TodoWrite':
    case 'todo_list':
    case 'update_plan':
      return { title: '할 일 목록', detail: '', body: '' };
    default: {
      const json = Object.keys(data).length ? JSON.stringify(data, null, 2) : '';
      return { title: name || '도구', detail: '', body: clip(json, 3000) };
    }
  }
}

// handlers: { onPermission(requestId, allow), onInterrupt() }
// eslint-disable-next-line no-unused-vars
function createChatView(handlers) {
  const root = chatEl('div', 'chat');
  const list = chatEl('div', 'chat-list');
  const working = chatEl('div', 'chat-working hidden');
  const stop = chatEl('button', 'btn ghost small', '중단');
  stop.addEventListener('click', () => handlers.onInterrupt());
  working.append(chatEl('span', 'chat-dots'), chatEl('span', '', '응답 중…'), stop);
  root.append(list, working);

  const tools = new Map(); // 도구 ID -> { card, status, detail, body, output }
  const permissions = new Map(); // requestId -> 카드
  let streaming = null; // 스트리밍 중인 답변 { node, text }
  let lastAssistant = '';
  let renderQueued = false;

  function nearBottom() {
    return root.scrollHeight - root.scrollTop - root.clientHeight < 80;
  }

  function append(node) {
    const stick = nearBottom();
    list.append(node);
    if (stick) root.scrollTop = root.scrollHeight;
  }

  function showEmpty() {
    if (list.children.length) return;
    list.append(chatEl('div', 'chat-empty', '아래 입력창에 메시지를 쓰면 대화가 시작됩니다.'));
  }

  function clearEmpty() {
    const empty = list.querySelector('.chat-empty');
    if (empty) empty.remove();
  }

  function addUser(text) {
    clearEmpty();
    const row = chatEl('div', 'msg user');
    row.append(chatEl('div', 'bubble', text));
    append(row);
  }

  function assistantNode() {
    clearEmpty();
    const row = chatEl('div', 'msg assistant');
    const body = chatEl('div', 'md');
    row.append(body);
    append(row);
    return body;
  }

  function addAssistant(text) {
    const stick = nearBottom();
    const body = streaming ? streaming.node : assistantNode();
    streaming = null;
    body.innerHTML = renderMarkdown(text);
    lastAssistant = text;
    if (stick) root.scrollTop = root.scrollHeight;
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
      streaming.node.innerHTML = renderMarkdown(streaming.text);
      if (stick) root.scrollTop = root.scrollHeight;
    }, 60);
  }

  function setToolStatus(tool, status) {
    tool.card.dataset.status = status;
    tool.status.textContent = status === 'running' ? '실행 중' : status === 'error' ? '실패' : '';
  }

  function upsertTool(event) {
    clearEmpty();
    streaming = null; // 도구 실행 뒤의 글은 새 답변 덩어리로 시작한다
    let tool = tools.get(event.id);
    if (!tool) {
      const card = chatEl('details', 'tool');
      const summary = chatEl('summary');
      const title = chatEl('span', 'tool-title');
      const detail = chatEl('span', 'tool-detail');
      const status = chatEl('span', 'tool-status');
      summary.append(title, detail, status);
      const body = chatEl('pre', 'tool-body hidden');
      const output = chatEl('pre', 'tool-output hidden');
      card.append(summary, body, output);
      tool = { card, title, detail, status, body, output };
      tools.set(event.id, tool);
      append(card);
    }
    if (event.name !== undefined) {
      const described = describeTool(event.name, event.input);
      tool.title.textContent = described.title;
      tool.detail.textContent = described.detail;
      tool.detail.title = described.detail;
      tool.body.textContent = described.body;
      tool.body.classList.toggle('hidden', !described.body);
    }
    if (event.output) {
      tool.output.textContent = clip(event.output, MAX_OUTPUT);
      tool.output.classList.remove('hidden');
    }
    setToolStatus(tool, event.status || (event.isError ? 'error' : 'done'));
  }

  function addPermission(event) {
    clearEmpty();
    const described = describeTool(event.toolName, event.input);
    const card = chatEl('div', 'perm');
    card.append(chatEl('div', 'perm-title', `허용할까요? — ${described.title}`));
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
    card.append(actions);
    permissions.set(event.requestId, { card, actions });
    append(card);
    root.scrollTop = root.scrollHeight;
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
    append(chatEl('div', `notice ${isError ? 'error' : ''}`, text));
  }

  function setWorking(on) {
    working.classList.toggle('hidden', !on);
    if (on) root.scrollTop = root.scrollHeight;
    if (!on) {
      streaming = null;
      // 응답이 끝났는데 '실행 중'으로 남은 도구는 끝난 것으로 표시한다.
      for (const tool of tools.values()) {
        if (tool.card.dataset.status === 'running') setToolStatus(tool, 'done');
      }
    }
  }

  return {
    root,
    addUser,
    // 예전 대화 내용으로 화면을 채운다. items: [{ type: 'user' | 'assistant' | 'tool', ... }]
    load(items) {
      list.replaceChildren();
      tools.clear();
      permissions.clear();
      streaming = null;
      lastAssistant = '';
      setWorking(false);
      for (const item of items) {
        if (item.type === 'user') addUser(item.text);
        else if (item.type === 'assistant') addAssistant(item.text);
        else if (item.type === 'tool') upsertTool({ ...item, status: item.isError ? 'error' : 'done' });
        streaming = null;
      }
      showEmpty();
      root.scrollTop = root.scrollHeight;
    },
    handle(event) {
      if (event.type === 'delta') addDelta(event.text);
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
    // 이 화면 안에서 드래그해 선택한 글
    selectionText() {
      const selection = window.getSelection();
      if (!selection || selection.isCollapsed || !root.contains(selection.anchorNode)) return '';
      return selection.toString();
    },
    hasPendingPermission: () => permissions.size > 0,
  };
}
