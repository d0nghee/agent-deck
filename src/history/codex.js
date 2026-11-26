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
function latestLimits() {
  const files = [];
  walk(path.join(os.homedir(), '.codex', 'sessions'), files);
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
  listAll,
  transcript,
  resume: (command, id) => `${command} resume ${id}`,
};
