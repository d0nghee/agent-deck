'use strict';

// Claude Code: ~/.claude/projects/<폴더 경로의 영숫자 외 문자를 '-'로 바꾼 이름>/<대화 ID>.jsonl

const accounts = require('../accounts');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readHeadLines, readTailLines, parseJson, toTitle, textOf, makeFileCache, newestFirst } = require('./util');

const cached = makeFileCache();
const ID_FILE = /^[0-9a-f]{8}-[0-9a-f-]{27}\.jsonl$/i;

const encode = (dir) => dir.replace(/[^a-zA-Z0-9]/g, '-');

function readSession(file, stat) {
  let firstPrompt = '';
  let title = '';
  let entrypoint = ''; // 이 대화를 시작한 프로그램(claude-desktop, cli, sdk-cli 등)
  const folders = new Set(); // 기록에 나온 작업 폴더들(대화 도중 폴더가 바뀌기도 한다)
  const scan = (lines) => {
    for (const line of lines) {
      const record = parseJson(line);
      if (!record) continue;
      if (typeof record.cwd === 'string') folders.add(record.cwd);
      if (typeof record.relocatedCwd === 'string') folders.add(record.relocatedCwd);
      if (record.type === 'custom-title' && record.customTitle) title = record.customTitle;
      else if (record.type === 'ai-title' && record.aiTitle) title = title || record.aiTitle;
      else if (record.type === 'summary' && record.summary) title = title || record.summary;
      else if (!firstPrompt && record.type === 'user' && !record.isSidechain && !record.isMeta) {
        if (!entrypoint && typeof record.entrypoint === 'string') entrypoint = record.entrypoint;
        const text = textOf(record.message && record.message.content).trim();
        if (text && !text.startsWith('<')) firstPrompt = text;
      }
    }
  };
  scan(readHeadLines(file, 256 * 1024));
  scan(readTailLines(file, 64 * 1024, stat.size)); // 제목은 나중에 다시 기록되므로 끝부분도 본다
  if (!firstPrompt && !title) return null; // 대화가 시작되지 않은 파일
  // 이어 열려면 이 파일이 들어 있는 프로젝트 폴더에서 실행해야 하므로, 폴더 이름과 맞는 경로를 고른다.
  const project = path.basename(path.dirname(file)).toLowerCase();
  const all = [...folders];
  const cwd = all.find((dir) => encode(dir).toLowerCase() === project) || all[0] || '';
  // sdk-cli는 사람이 터미널에서 연 대화가 아니라 프로그램이 `claude -p`로 실행한 대화다.
  return { title: toTitle(title || firstPrompt), cwd, updatedAt: stat.mtimeMs, automated: entrypoint === 'sdk-cli' };
}

// 모든 폴더의 대화를 최근 순으로 limit개까지 돌려준다.
// 계정마다(기본 계정과 추가 계정) 대화를 limit개까지 읽어 합친다. 항목의 home은 어느 계정 것인지(기본이면 빈 문자열).
function listAll(limit) {
  const items = [];
  for (const { home, dir } of accounts.dirs('claude')) {
    const root = path.join(dir, 'projects');
    const files = [];
    let projects;
    try {
      projects = fs.readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory());
    } catch {
      continue;
    }
    for (const project of projects) {
      let names;
      try {
        names = fs.readdirSync(path.join(root, project.name));
      } catch {
        continue;
      }
      for (const name of names) {
        if (ID_FILE.test(name)) files.push(path.join(root, project.name, name));
      }
    }
    let count = 0;
    for (const file of newestFirst(files, limit * 4)) {
      const info = cached(file, (stat) => readSession(file, stat));
      if (info) {
        items.push({ id: path.basename(file, '.jsonl'), ...info, home });
        count += 1;
      }
      if (count >= limit) break;
    }
  }
  return items;
}

function findFile(id) {
  for (const { dir } of accounts.dirs('claude')) {
    const root = path.join(dir, 'projects');
    let projects;
    try {
      projects = fs.readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory());
    } catch {
      continue;
    }
    for (const project of projects) {
      const file = path.join(root, project.name, `${id}.jsonl`);
      if (fs.existsSync(file)) return file;
    }
  }
  return null;
}

// 기록 파일의 내용을 채팅 화면용 항목으로 바꾼다(최근 것 위주).
//   { type: 'user' | 'assistant', text } 또는 { type: 'tool', id, name, input, output, isError }
// sidechain이 참이면 하위 에이전트 기록(isSidechain)을 읽는다.
function parseTranscript(file, sidechain) {
  const { readTailText } = require('./util');
  return parseText(readTailText(file, 4 * 1024 * 1024), sidechain, '');
}

// lookahead: 이 구간 바로 뒤의 내용. 여기서는 구간 안 도구의 결과만 찾아 채운다.
function parseText(text, sidechain, lookahead) {
  const items = [];
  const tools = new Map();
  const fillResult = (block) => {
    const tool = tools.get(block.tool_use_id);
    if (!tool) return;
    tool.output = textOf(block.content) || (typeof block.content === 'string' ? block.content : '');
    tool.isError = Boolean(block.is_error);
  };
  for (const line of text.split('\n')) {
    const record = parseJson(line);
    if (!record || Boolean(record.isSidechain) !== sidechain || record.isMeta || !record.message) continue;
    const content = record.message.content;
    const at = record.timestamp ? Date.parse(record.timestamp) || 0 : 0; // 보내거나 받은 시각
    if (record.type === 'user') {
      if (typeof content === 'string') {
        if (content.trim() && !content.startsWith('<')) items.push({ type: 'user', text: content, at });
        continue;
      }
      for (const block of Array.isArray(content) ? content : []) {
        if (block.type === 'text' && block.text && !block.text.startsWith('<')) {
          items.push({ type: 'user', text: block.text, at });
        } else if (block.type === 'tool_result') {
          fillResult(block);
        }
      }
    } else if (record.type === 'assistant') {
      for (const block of Array.isArray(content) ? content : []) {
        if (block.type === 'text' && block.text) items.push({ type: 'assistant', text: block.text, at });
        else if (block.type === 'tool_use') {
          const tool = { type: 'tool', id: block.id, name: block.name, input: block.input || {}, output: '', isError: false };
          tools.set(block.id, tool);
          items.push(tool);
        }
      }
    }
  }
  if (tools.size && lookahead) {
    for (const line of lookahead.split('\n')) {
      const record = parseJson(line);
      if (!record || record.type !== 'user' || Boolean(record.isSidechain) !== sidechain || !record.message) continue;
      const content = record.message.content;
      for (const block of Array.isArray(content) ? content : []) {
        if (block.type === 'tool_result') fillResult(block);
      }
    }
  }
  return items;
}

function transcript(id) {
  const file = findFile(id);
  return file ? parseTranscript(file, false) : [];
}

// 검색용: 한 줄에서 화면에 보이는 글을 뽑는다. 도구는 이름과 입력만 본다(결과는 너무 크다).
function lineTexts(line, withTools) {
  const record = parseJson(line);
  const at = record && record.timestamp ? Date.parse(record.timestamp) || 0 : 0;
  const out = [];
  for (const item of parseText(line, false, '')) {
    if (item.type === 'tool') {
      if (withTools) out.push({ type: 'tool', text: `${item.name} ${JSON.stringify(item.input)}`, at });
    } else {
      out.push({ type: item.type, text: item.text, at });
    }
  }
  return out;
}

// 대화 중간(offset)부터 한 쪽: { items, before, more, after, moreAfter }
function transcriptAt(id, offset) {
  const file = findFile(id);
  if (!file) return { items: [], before: 0, more: false, after: 0, moreAfter: false };
  const { readPageAfter } = require('./util');
  const page = readPageAfter(file, offset, (text, lookahead) => parseText(text, false, lookahead));
  return { items: page.items, before: page.start, more: page.start > 0, after: page.after, moreAfter: page.moreAfter };
}

// 대화 전체에서 글자를 찾는다.
function search(id, query, withTools) {
  const file = findFile(id);
  if (!file) return Promise.resolve({ total: 0, results: [] });
  const { searchFile } = require('./util');
  return searchFile(file, query, (line) => lineTexts(line, withTools));
}

// 대화 내용을 뒤에서부터 한 쪽씩: { items, before, more }
function transcriptPage(id, before) {
  const file = findFile(id);
  if (!file) return { items: [], before: 0, more: false };
  const { readPage } = require('./util');
  return readPage(file, before, (text, lookahead) => parseText(text, false, lookahead));
}

// 하위 에이전트 기록은 <프로젝트>/<대화 ID>/subagents/agent-<ID>.jsonl 에, 설명은 옆의 .meta.json 에 있다.
function subagentDir(id) {
  const file = findFile(id);
  return file ? path.join(path.dirname(file), id, 'subagents') : null;
}

// 그 대화가 띄운 하위 에이전트 목록
//   { ref, title, type, model, finished, toolUseId, updatedAt }
function subagents(id) {
  const dir = subagentDir(id);
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const list = [];
  for (const name of names) {
    const match = /^agent-([\w-]+)\.jsonl$/.exec(name);
    if (!match) continue;
    let meta = {};
    try {
      meta = JSON.parse(fs.readFileSync(path.join(dir, `agent-${match[1]}.meta.json`), 'utf8'));
    } catch {
      // 설명 파일이 없는 경우
    }
    let updatedAt = 0;
    try {
      updatedAt = fs.statSync(path.join(dir, name)).mtimeMs;
    } catch {
      continue;
    }
    list.push({
      ref: match[1],
      title: toTitle(meta.description || meta.agentType || '하위 에이전트'),
      type: String(meta.agentType || ''),
      model: String(meta.model || ''),
      finished: meta.finished !== false,
      toolUseId: String(meta.toolUseId || ''),
      updatedAt,
    });
  }
  return list.sort((a, b) => a.updatedAt - b.updatedAt);
}

function subTranscript(id, ref) {
  const dir = subagentDir(id);
  if (!dir || !/^[\w-]+$/.test(ref)) return [];
  const file = path.join(dir, `agent-${ref}.jsonl`);
  return fs.existsSync(file) ? parseTranscript(file, true) : [];
}

// 앱이 사용량 확인용으로 보낸 한 번짜리 요청의 기록을 지운다.
function remove(id) {
  const file = findFile(id);
  if (!file) return;
  try {
    fs.unlinkSync(file);
  } catch {
    // 이미 없거나 지울 수 없으면 둔다
  }
}

module.exports = {
  label: 'Claude Code',
  remove,
  listAll,
  transcript,
  transcriptPage,
  transcriptAt,
  search,
  subagents,
  subTranscript,
  resume: (command, id) => `${command} --resume ${id}`,
};
