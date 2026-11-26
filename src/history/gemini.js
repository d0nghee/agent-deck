'use strict';

// Gemini CLI: ~/.gemini/tmp/<프로젝트 식별자>/chats/session-<시각>-<ID 앞 8자>.jsonl
// 첫 줄에 sessionId, projectHash(프로젝트 경로의 SHA-256), directories 등이 들어 있다.
// 프로젝트 폴더 이름 규칙이 버전마다 달라질 수 있어, 폴더 경로는 파일 안의 directories와
// projects.json 등록부(있을 때)에서 찾는다. 찾지 못하면 cwd는 빈 문자열이다.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readHeadLines, parseJson, toTitle, textOf, makeFileCache, newestFirst } = require('./util');

const cached = makeFileCache();

function geminiHome() {
  return path.join(process.env.GEMINI_CLI_HOME || os.homedir(), '.gemini');
}

// projects.json(경로 → 폴더 이름 등록부)을 뒤집어 폴더 이름 → 경로 표를 만든다. 형식이 달라도 조용히 넘어간다.
function registeredPaths() {
  const byName = new Map();
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(geminiHome(), 'projects.json'), 'utf8'));
    const table = raw && typeof raw.projects === 'object' ? raw.projects : raw;
    for (const [key, value] of Object.entries(table || {})) {
      if (typeof value === 'string' && /[\\/]/.test(key)) byName.set(value, key);
    }
  } catch {
    // 등록부 없음
  }
  return byName;
}

function firstUserText(messages) {
  const first = Array.isArray(messages) ? messages.find((m) => m && m.type === 'user') : null;
  return first ? textOf(first.displayContent ?? first.content).trim() : '';
}

function readJsonl(file, stat) {
  let meta = null;
  let summary = '';
  let firstPrompt = '';
  for (const line of readHeadLines(file, 512 * 1024)) {
    const record = parseJson(line);
    if (!record) continue;
    if (record.$set && typeof record.$set.summary === 'string') summary = record.$set.summary;
    else if (!meta && typeof record.sessionId === 'string') {
      meta = record;
      if (typeof record.summary === 'string') summary = record.summary;
    } else if (!firstPrompt && record.type === 'user' && typeof record.id === 'string' && !record.$patch) {
      firstPrompt = textOf(record.displayContent ?? record.content).trim();
    }
  }
  if (!meta || meta.kind === 'subagent') return null;
  if (!summary && !firstPrompt) return null;
  return {
    id: meta.sessionId,
    directories: Array.isArray(meta.directories) ? meta.directories.filter((d) => typeof d === 'string') : [],
    title: toTitle(summary || firstPrompt),
    updatedAt: Date.parse(meta.lastUpdated) || stat.mtimeMs,
  };
}

// 예전 형식: 파일 전체가 JSON 객체 하나. 너무 큰 파일은 건너뛴다.
function readJson(file, stat) {
  if (stat.size > 8 * 1024 * 1024) return null;
  const record = parseJson(fs.readFileSync(file, 'utf8').trim());
  if (!record || typeof record.sessionId !== 'string') return null;
  const title = (typeof record.summary === 'string' && record.summary) || firstUserText(record.messages);
  if (!title) return null;
  return {
    id: record.sessionId,
    directories: [],
    title: toTitle(title),
    updatedAt: Date.parse(record.lastUpdated) || stat.mtimeMs,
  };
}

// 모든 폴더의 대화를 최근 순으로 limit개까지 돌려준다.
function listAll(limit) {
  const tmp = path.join(geminiHome(), 'tmp');
  let projects;
  try {
    projects = fs.readdirSync(tmp, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  } catch {
    return [];
  }
  const files = [];
  for (const project of projects) {
    const chats = path.join(tmp, project.name, 'chats');
    let names;
    try {
      names = fs.readdirSync(chats);
    } catch {
      continue;
    }
    for (const name of names) {
      if (name.startsWith('session-') && /\.jsonl?$/.test(name)) files.push(path.join(chats, name));
    }
  }
  const registry = registeredPaths();
  const byId = new Map();
  for (const file of newestFirst(files, limit * 4)) {
    const info = cached(file, (stat) => (file.endsWith('.jsonl') ? readJsonl(file, stat) : readJson(file, stat)));
    if (!info) continue;
    const projectName = path.basename(path.dirname(path.dirname(file)));
    const cwd = registry.get(projectName) || info.directories[0] || '';
    const previous = byId.get(info.id);
    if (!previous || previous.updatedAt < info.updatedAt) {
      byId.set(info.id, { id: info.id, title: info.title, cwd, updatedAt: info.updatedAt });
    }
    if (byId.size >= limit) break;
  }
  return [...byId.values()];
}

module.exports = {
  label: 'Gemini CLI',
  listAll,
  resume: (command, id) => `${command} --resume ${id}`,
};
