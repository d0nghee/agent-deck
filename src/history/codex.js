'use strict';

// Codex: ~/.codex/sessions/YYYY/MM/DD/rollout-<시각>-<대화 ID>.jsonl
// 첫 줄(session_meta)에 대화 ID와 작업 폴더가 들어 있다.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readHeadLines, parseJson, toTitle, textOf, samePath, makeFileCache } = require('./util');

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
  const prompt = fromEvent || fromMessage;
  if (!prompt) return null;
  return { id: meta.id, cwd: meta.cwd, title: toTitle(prompt), updatedAt: stat.mtimeMs };
}

function list(cwd) {
  const files = [];
  walk(path.join(os.homedir(), '.codex', 'sessions'), files);
  const items = [];
  for (const file of files) {
    const info = cached(file, (stat) => readSession(file, stat));
    if (info && samePath(info.cwd, cwd)) {
      items.push({ id: info.id, title: info.title, updatedAt: info.updatedAt });
    }
  }
  return items;
}

module.exports = {
  label: 'Codex',
  list,
  resume: (command, id) => `${command} resume ${id}`,
};
