'use strict';

// Claude Code: ~/.claude/projects/<폴더 경로의 영숫자 외 문자를 '-'로 바꾼 이름>/<대화 ID>.jsonl

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readHeadLines, readTailLines, parseJson, toTitle, textOf, makeFileCache } = require('./util');

const cached = makeFileCache();
const ID_FILE = /^[0-9a-f]{8}-[0-9a-f-]{27}\.jsonl$/i;

function readSession(file, stat) {
  let firstPrompt = '';
  let title = '';
  const scan = (lines) => {
    for (const line of lines) {
      const record = parseJson(line);
      if (!record) continue;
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
  return { title: toTitle(title || firstPrompt), updatedAt: stat.mtimeMs };
}

function list(cwd) {
  const dir = path.join(os.homedir(), '.claude', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const items = [];
  for (const name of names) {
    if (!ID_FILE.test(name)) continue;
    const file = path.join(dir, name);
    const info = cached(file, (stat) => readSession(file, stat));
    if (info) items.push({ id: name.slice(0, -'.jsonl'.length), ...info });
  }
  return items;
}

module.exports = {
  label: 'Claude Code',
  list,
  resume: (command, id) => `${command} --resume ${id}`,
};
