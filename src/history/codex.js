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

function readSession(file, stat) {
  let meta = null;
  let fromEvent = '';
  let fromMessage = '';
  for (const line of readHeadLines(file, 1024 * 1024)) {
    const record = parseJson(line);
    if (!record) continue;
    const payload = record.payload || {};
    if (record.type === 'session_meta') {
      // 하위 에이전트 스레드(source가 객체)와 일회성 exec 실행은 대화 목록에서 뺀다.
      if (typeof payload.source !== 'string' || payload.source === 'exec') return null;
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
  let prompt = fromEvent || fromMessage;
  // 첨부 파일이 있으면 앞에 파일 목록이 붙으므로, 실제 요청 부분만 남긴다.
  const marker = prompt.lastIndexOf('## My request for Codex:');
  if (marker >= 0) prompt = prompt.slice(marker + '## My request for Codex:'.length).trim() || prompt;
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

module.exports = {
  label: 'Codex',
  listAll,
  resume: (command, id) => `${command} resume ${id}`,
};
