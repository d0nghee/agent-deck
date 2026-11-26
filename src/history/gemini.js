'use strict';

// Gemini CLI: ~/.gemini/tmp/<프로젝트 식별자>/chats/session-<시각>-<ID 앞 8자>.jsonl
// 첫 줄에 sessionId, projectHash(프로젝트 경로의 SHA-256), directories 등이 들어 있다.
// 프로젝트 폴더 이름 규칙이 버전마다 달라질 수 있어, 모든 프로젝트 폴더를 훑고
// 파일 안의 정보로 현재 폴더와 맞는지 판단한다.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readHeadLines, parseJson, toTitle, textOf, samePath, makeFileCache } = require('./util');

const cached = makeFileCache();

function geminiHome() {
  return path.join(process.env.GEMINI_CLI_HOME || os.homedir(), '.gemini');
}

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

// projects.json(경로 → 폴더 이름 등록부)이 있으면 읽는다. 형식이 달라도 조용히 넘어간다.
function registeredNames(cwd) {
  const names = new Set();
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(geminiHome(), 'projects.json'), 'utf8'));
    const table = raw && typeof raw.projects === 'object' ? raw.projects : raw;
    for (const [key, value] of Object.entries(table || {})) {
      if (typeof value === 'string' && samePath(key, cwd)) names.add(value);
    }
  } catch {
    // 등록부 없음
  }
  return names;
}

function readSession(file, stat) {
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
      // 예전 형식(.json 한 덩어리)은 messages 배열을 함께 갖고 있다.
      if (Array.isArray(record.messages)) {
        const first = record.messages.find((m) => m && m.type === 'user');
        if (first) firstPrompt = textOf(first.displayContent ?? first.content).trim();
      }
    } else if (!firstPrompt && record.type === 'user' && typeof record.id === 'string' && !record.$patch) {
      firstPrompt = textOf(record.displayContent ?? record.content).trim();
    }
  }
  if (!meta || meta.kind === 'subagent') return null;
  if (!summary && !firstPrompt) return null;
  return {
    id: meta.sessionId,
    projectHash: typeof meta.projectHash === 'string' ? meta.projectHash : '',
    directories: Array.isArray(meta.directories) ? meta.directories.filter((d) => typeof d === 'string') : [],
    title: toTitle(summary || firstPrompt),
    updatedAt: Date.parse(meta.lastUpdated) || stat.mtimeMs,
  };
}

function readJsonFile(file, stat) {
  // 예전 형식: 파일 전체가 JSON 객체 하나. 너무 큰 파일은 건너뛴다.
  if (stat.size > 8 * 1024 * 1024) return null;
  const record = parseJson(fs.readFileSync(file, 'utf8').trim());
  if (!record || typeof record.sessionId !== 'string') return null;
  const first = Array.isArray(record.messages) ? record.messages.find((m) => m && m.type === 'user') : null;
  const prompt = first ? textOf(first.displayContent ?? first.content).trim() : '';
  const title = (typeof record.summary === 'string' && record.summary) || prompt;
  if (!title) return null;
  return {
    id: record.sessionId,
    projectHash: typeof record.projectHash === 'string' ? record.projectHash : '',
    directories: [],
    title: toTitle(title),
    updatedAt: Date.parse(record.lastUpdated) || stat.mtimeMs,
  };
}

function list(cwd) {
  const tmp = path.join(geminiHome(), 'tmp');
  let projects;
  try {
    projects = fs.readdirSync(tmp, { withFileTypes: true }).filter((e) => e.isDirectory());
  } catch {
    return [];
  }
  // 경로 표기 차이(대소문자, 슬래시)에 대비해 여러 형태의 해시를 허용한다.
  const hashes = new Set([cwd, cwd.toLowerCase(), cwd.replace(/\\/g, '/')].map(sha256));
  const names = registeredNames(cwd);

  const byId = new Map();
  for (const project of projects) {
    const chats = path.join(tmp, project.name, 'chats');
    let files;
    try {
      files = fs.readdirSync(chats);
    } catch {
      continue;
    }
    const dirMatches = hashes.has(project.name) || names.has(project.name);
    for (const name of files) {
      if (!name.startsWith('session-')) continue;
      const file = path.join(chats, name);
      let info = null;
      if (name.endsWith('.jsonl')) info = cached(file, (stat) => readSession(file, stat));
      else if (name.endsWith('.json')) info = cached(file, (stat) => readJsonFile(file, stat));
      if (!info) continue;
      const matches =
        dirMatches || hashes.has(info.projectHash) || info.directories.some((dir) => samePath(dir, cwd));
      if (!matches) continue;
      const previous = byId.get(info.id);
      if (!previous || previous.updatedAt < info.updatedAt) {
        byId.set(info.id, { id: info.id, title: info.title, updatedAt: info.updatedAt });
      }
    }
  }
  return [...byId.values()];
}

module.exports = {
  label: 'Gemini CLI',
  list,
  resume: (command, id) => `${command} --resume ${id}`,
};
