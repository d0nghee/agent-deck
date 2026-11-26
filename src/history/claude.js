'use strict';

// Claude Code: ~/.claude/projects/<폴더 경로의 영숫자 외 문자를 '-'로 바꾼 이름>/<대화 ID>.jsonl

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
  return { title: toTitle(title || firstPrompt), cwd, updatedAt: stat.mtimeMs };
}

// 모든 폴더의 대화를 최근 순으로 limit개까지 돌려준다.
function listAll(limit) {
  const root = path.join(os.homedir(), '.claude', 'projects');
  const files = [];
  let projects;
  try {
    projects = fs.readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  } catch {
    return [];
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
  const items = [];
  for (const file of newestFirst(files, limit * 4)) {
    const info = cached(file, (stat) => readSession(file, stat));
    if (info) items.push({ id: path.basename(file, '.jsonl'), ...info });
    if (items.length >= limit) break;
  }
  return items;
}

module.exports = {
  label: 'Claude Code',
  listAll,
  resume: (command, id) => `${command} --resume ${id}`,
};
