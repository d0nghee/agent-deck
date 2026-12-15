'use strict';

// Codex: ~/.codex/sessions/YYYY/MM/DD/rollout-<시각>-<대화 ID>.jsonl
// 첫 줄(session_meta)에 대화 ID와 작업 폴더가 들어 있다.

const accounts = require('../accounts');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readHeadLines, parseJson, toTitle, textOf, makeFileCache, newestFirst } = require('./util');

const cached = makeFileCache();

function walk(dir, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.name.startsWith('rollout-') && entry.name.endsWith('.jsonl')) out.push(full);
  }
}

// 첨부 파일이 있으면 앞에 파일 목록이 붙으므로, 실제 요청 부분만 남긴다.
function cleanPrompt(text) {
  const mark = '## My request for Codex:';
  const at = text.lastIndexOf(mark);
  return at >= 0 ? text.slice(at + mark.length).trim() || text : text;
}

function readSession(file, stat) {
  let meta = null;
  let fromEvent = '';
  let fromMessage = '';
  for (const line of readHeadLines(file, 1024 * 1024)) {
    const record = parseJson(line);
    if (!record) continue;
    const payload = record.payload || {};
    if (record.type === 'session_meta') {
      if (typeof payload.source !== 'string') {
        // source가 객체면 다른 대화가 띄운 하위 에이전트 스레드다. 목록에는 넣지 않고 부모와의 연결만 기억한다.
        const spawn = (payload.source && payload.source.subagent && payload.source.subagent.thread_spawn) || {};
        const parentId = payload.parent_thread_id || spawn.parent_thread_id || '';
        if (typeof payload.id !== 'string' || !parentId) return null;
        return {
          sub: true,
          id: payload.id,
          parentId,
          cwd: typeof payload.cwd === 'string' ? payload.cwd : '',
          // 작업 이름(경로의 끝부분)이 무엇을 하는지 알려 주므로 제목으로 쓰고, 별명은 뒤에 붙인다.
          title: toTitle(
            [
              String(payload.agent_path || spawn.agent_path || '').split('/').filter(Boolean).pop(),
              payload.agent_nickname || spawn.agent_nickname,
            ]
              .filter(Boolean)
              .join(' · ') || '하위 에이전트',
          ),
          type: String(payload.agent_path || spawn.agent_path || ''),
          updatedAt: stat.mtimeMs,
        };
      }
      // source가 'exec'면 사람이 연 대화가 아니라 프로그램이 `codex exec`로 실행한 대화다.
      meta = { id: payload.id, cwd: payload.cwd, automated: payload.source === 'exec' };
    } else if (record.type === 'event_msg') {
      if (payload.type === 'item_completed' && payload.item && payload.item.type === 'UserMessage') {
        fromEvent = textOf(payload.item.content).trim();
      } else if (payload.type === 'user_message' && typeof payload.message === 'string') {
        fromEvent = payload.message.trim();
      }
    } else if (!fromMessage && record.type === 'response_item' && payload.type === 'message' && payload.role === 'user') {
      // 지침·환경 정보 묶음은 '#'이나 '<'로 시작하므로 건너뛴다.
      const text = textOf(payload.content).trim();
      if (text && !text.startsWith('<') && !text.startsWith('#')) fromMessage = text;
    }
    if (fromEvent) break;
  }
  if (!meta || typeof meta.id !== 'string' || typeof meta.cwd !== 'string') return null;
  const prompt = cleanPrompt(fromEvent || fromMessage);
  if (!prompt) return null;
  return { id: meta.id, cwd: meta.cwd, title: toTitle(prompt), updatedAt: stat.mtimeMs, automated: meta.automated };
}

// 모든 폴더의 대화를 최근 순으로 limit개까지 돌려준다.
// 계정 폴더 전부에서 기록 파일을 모은다.
function sessionFiles(home) {
  const files = [];
  for (const account of accounts.dirs('codex')) {
    if (home !== undefined && account.home !== home) continue;
    walk(path.join(account.dir, 'sessions'), files);
  }
  return files;
}

// 계정마다 대화를 limit개까지 읽어 합친다. 항목의 home은 어느 계정 것인지(기본이면 빈 문자열).
function listAll(limit) {
  const items = [];
  for (const { home } of accounts.dirs('codex')) {
    let count = 0;
    for (const file of newestFirst(sessionFiles(home), limit * 6)) {
      const info = cached(file, (stat) => readSession(file, stat));
      if (info && !info.sub) {
        items.push({ ...info, home });
        count += 1;
      }
      if (count >= limit) break;
    }
  }
  return items;
}

function findFile(id) {
  const files = sessionFiles();
  return files.find((file) => file.endsWith(`-${id}.jsonl`)) || null;
}

function shortArgs(raw) {
  if (typeof raw !== 'string') return raw && typeof raw === 'object' ? raw : {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : { input: raw };
  } catch {
    return { input: raw };
  }
}

// 예전 대화의 내용을 채팅 화면용 항목으로 돌려준다(최근 것 위주).
function transcript(id) {
  const file = findFile(id);
  if (!file) return [];
  const { readTailText } = require('./util');
  return parseText(readTailText(file, 4 * 1024 * 1024), '');
}

// 검색용: 한 줄에서 화면에 보이는 글을 뽑는다. 도구는 이름과 입력만 본다(결과는 너무 크다).
function lineTexts(line, withTools) {
  const record = parseJson(line);
  const at = record && record.timestamp ? Date.parse(record.timestamp) || 0 : 0;
  const out = [];
  for (const item of parseText(line, '')) {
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
  const page = readPageAfter(file, offset, parseText);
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
  return readPage(file, before, parseText);
}

// lookahead: 이 구간 바로 뒤의 내용. 여기서는 구간 안 도구의 결과만 찾아 채운다.
function parseText(text, lookahead) {
  const items = [];
  const tools = new Map();
  const fillResult = (payload) => {
    const tool = tools.get(payload.call_id);
    if (tool) tool.output = typeof payload.output === 'string' ? payload.output : textOf(payload.output);
  };
  const isOutput = (payload) => payload.type === 'function_call_output' || payload.type === 'custom_tool_call_output';
  for (const line of text.split('\n')) {
    const record = parseJson(line);
    if (!record) continue;
    const payload = record.payload || {};
    const at = record.timestamp ? Date.parse(record.timestamp) || 0 : 0; // 보내거나 받은 시각
    if (record.type === 'event_msg') {
      if (payload.type === 'item_completed' && payload.item) {
        const text = textOf(payload.item.content).trim();
        if (payload.item.type === 'UserMessage' && text) items.push({ type: 'user', text: cleanPrompt(text), at });
        else if (payload.item.type === 'AgentMessage' && text) items.push({ type: 'assistant', text, at });
      } else if (payload.type === 'user_message' && typeof payload.message === 'string') {
        items.push({ type: 'user', text: cleanPrompt(payload.message), at });
      } else if (payload.type === 'agent_message' && typeof payload.message === 'string') {
        items.push({ type: 'assistant', text: payload.message, at });
      }
    } else if (record.type === 'response_item') {
      if (payload.type === 'function_call' || payload.type === 'custom_tool_call') {
        const tool = {
          type: 'tool',
          id: payload.call_id,
          name: payload.name || payload.type,
          input: shortArgs(payload.arguments ?? payload.input),
          output: '',
          isError: false,
        };
        tools.set(payload.call_id, tool);
        items.push(tool);
      } else if (isOutput(payload)) {
        fillResult(payload);
      }
    }
  }
  if (tools.size && lookahead) {
    for (const line of lookahead.split('\n')) {
      const record = parseJson(line);
      if (record && record.type === 'response_item' && record.payload && isOutput(record.payload)) fillResult(record.payload);
    }
  }
  return items;
}

// 그 대화가 띄운 하위 에이전트 스레드 목록
//   { ref(스레드 ID), title, type, model, finished, toolUseId, updatedAt }
function subagents(id) {
  const files = sessionFiles();
  const list = [];
  for (const file of files) {
    const info = cached(file, (stat) => readSession(file, stat));
    if (!info || !info.sub || info.parentId !== id) continue;
    list.push({
      ref: info.id,
      title: info.title,
      type: info.type,
      model: '',
      finished: Date.now() - info.updatedAt > 60 * 1000, // 끝났다는 표시가 따로 없어 최근 기록 여부로 본다
      toolUseId: '',
      updatedAt: info.updatedAt,
    });
  }
  return list.sort((a, b) => a.updatedAt - b.updatedAt);
}

function subTranscript(_id, ref) {
  return /^[0-9a-fA-F-]{8,80}$/.test(ref) ? transcript(ref) : [];
}

const LIMIT_LABELS = { 300: '5시간', 10080: '주간' };

// 기록 파일 끝에서 가장 최근의 token_count 이벤트를 찾아 화면용 사용량으로 정리한다.
function usageFromFile(file) {
  const { readTailText } = require('./util');
  const lines = readTailText(file, 512 * 1024).split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const record = parseJson(lines[i]);
    if (!record || record.type !== 'event_msg' || !record.payload || record.payload.type !== 'token_count') continue;
    const info = record.payload.info || {};
    const rate = record.payload.rate_limits || {};
    const last = info.last_token_usage || {};
    const limits = [rate.primary, rate.secondary]
      .filter((window) => window && typeof window.used_percent === 'number')
      .map((window) => ({
        label: LIMIT_LABELS[window.window_minutes] || `${Math.round((window.window_minutes || 0) / 60)}시간`,
        usedPercent: Math.round(window.used_percent),
        resetsAt: window.resets_at ? window.resets_at * 1000 : 0,
      }));
    return {
      model: '',
      contextTokens: last.input_tokens || 0,
      contextWindow: info.model_context_window || 0,
      outputTokens: last.output_tokens || 0,
      costUsd: null,
      limits,
      plan: rate.plan_type || '',
      at: Date.parse(record.timestamp) || 0,
    };
  }
  return null;
}

// 특정 대화의 사용량
function usage(id) {
  const file = findFile(id);
  return file ? usageFromFile(file) : null;
}

// 가장 최근에 쓴 대화에서 한도 사용률만 가져온다(앱을 켰을 때 바로 보여 주기 위해).
// home: 어느 계정의 것인지(기본 계정은 빈 문자열).
function latestLimits(home = '') {
  const files = sessionFiles(home);
  for (const file of newestFirst(files, 8)) {
    const found = usageFromFile(file);
    if (found && found.limits.length) return { limits: found.limits, plan: found.plan, at: found.at };
  }
  return null;
}

module.exports = {
  label: 'Codex',
  usage,
  latestLimits,
  subagents,
  subTranscript,
  listAll,
  transcript,
  transcriptPage,
  transcriptAt,
  search,
  resume: (command, id) => `${command} resume ${id}`,
};
