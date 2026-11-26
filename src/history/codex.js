'use strict';

// Codex: ~/.codex/sessions/YYYY/MM/DD/rollout-<시각>-<대화 ID>.jsonl
// 첫 줄(session_meta)에 대화 ID와 작업 폴더가 들어 있다.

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
      // 하위 에이전트 스레드(source가 객체)는 대화 목록에서 뺀다.
      // source가 'exec'인 것은 남긴다: 이 앱의 채팅 화면이 만든 대화가 여기에 해당한다.
      if (typeof payload.source !== 'string') return null;
      meta = { id: payload.id, cwd: payload.cwd };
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
  return { id: meta.id, cwd: meta.cwd, title: toTitle(prompt), updatedAt: stat.mtimeMs };
}

// 모든 폴더의 대화를 최근 순으로 limit개까지 돌려준다.
function listAll(limit) {
  const files = [];
  walk(path.join(os.homedir(), '.codex', 'sessions'), files);
  const items = [];
  for (const file of newestFirst(files, limit * 6)) {
    const info = cached(file, (stat) => readSession(file, stat));
    if (info) items.push(info);
    if (items.length >= limit) break;
  }
  return items;
}

function findFile(id) {
  const files = [];
  walk(path.join(os.homedir(), '.codex', 'sessions'), files);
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
  const items = [];
  const tools = new Map();
  for (const line of readTailText(file, 4 * 1024 * 1024).split('\n')) {
    const record = parseJson(line);
    if (!record) continue;
    const payload = record.payload || {};
    if (record.type === 'event_msg') {
      if (payload.type === 'item_completed' && payload.item) {
        const text = textOf(payload.item.content).trim();
        if (payload.item.type === 'UserMessage' && text) items.push({ type: 'user', text: cleanPrompt(text) });
        else if (payload.item.type === 'AgentMessage' && text) items.push({ type: 'assistant', text });
      } else if (payload.type === 'user_message' && typeof payload.message === 'string') {
        items.push({ type: 'user', text: cleanPrompt(payload.message) });
      } else if (payload.type === 'agent_message' && typeof payload.message === 'string') {
        items.push({ type: 'assistant', text: payload.message });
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
      } else if (payload.type === 'function_call_output' || payload.type === 'custom_tool_call_output') {
        const tool = tools.get(payload.call_id);
        if (tool) tool.output = typeof payload.output === 'string' ? payload.output : textOf(payload.output);
      }
    }
  }
  return items;
}

module.exports = {
  label: 'Codex',
  listAll,
  transcript,
  resume: (command, id) => `${command} resume ${id}`,
};
