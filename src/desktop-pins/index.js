'use strict';
// 데스크톱 앱(Codex, Claude)에서 고정해 둔 대화를 읽어 온다. 읽기 전용이며 그 앱들의 파일은 절대 바꾸지 않는다.
const fs = require('fs');
const os = require('os');
const path = require('path');
const leveldb = require('./leveldb');

const MAX = 50;

function cleanTitle(value) {
  const line =
    String(value || '')
      .split('\n')
      .map((part) => part.trim())
      .find(Boolean) || '';
  return line.slice(0, 80);
}

function openReadOnly(file) {
  const { DatabaseSync } = require('node:sqlite');
  return new DatabaseSync(file, { readOnly: true });
}

function codexPinnedIds(home) {
  const dbFile = path.join(home, '.codex-global-state.sqlite');
  if (fs.existsSync(dbFile)) {
    try {
      const db = openReadOnly(dbFile);
      try {
        const row = db.prepare("select value from settings where scope = 'global' and key = 'pinned-thread-ids'").get();
        if (row) return JSON.parse(row.value);
      } finally {
        db.close();
      }
    } catch {
      // 아래 JSON 파일로 넘어간다.
    }
  }
  try {
    return JSON.parse(fs.readFileSync(path.join(home, '.codex-global-state.json'), 'utf8'))['pinned-thread-ids'] || [];
  } catch {
    return [];
  }
}

function codex() {
  const home = path.join(os.homedir(), '.codex');
  const ids = codexPinnedIds(home);
  if (!Array.isArray(ids) || !ids.length) return [];
  const wanted = ids.filter((id) => typeof id === 'string').slice(0, MAX);
  let stateFile = null;
  try {
    stateFile = fs
      .readdirSync(home)
      .map((name) => /^state_(\d+)\.sqlite$/.exec(name))
      .filter(Boolean)
      .sort((a, b) => Number(b[1]) - Number(a[1]))[0];
  } catch {
    return [];
  }
  if (!stateFile) return [];
  const out = [];
  try {
    const db = openReadOnly(path.join(home, stateFile[0]));
    try {
      const find = db.prepare('select title, cwd, archived from threads where id = ?');
      for (const id of wanted) {
        const row = find.get(id);
        if (!row || row.archived) continue;
        out.push({
          kind: 'codex',
          id,
          title: cleanTitle(row.title) || id.slice(0, 8),
          cwd: String(row.cwd || '').replace(/^\\\\\?\\/, ''),
        });
      }
    } finally {
      db.close();
    }
  } catch {
    return out;
  }
  return out;
}

// Claude 데스크톱 앱의 데이터 폴더. 스토어 패키지로 설치하면 패키지 폴더 아래에 있다.
function claudeDataDirs() {
  const dirs = [];
  if (process.env.APPDATA) dirs.push(path.join(process.env.APPDATA, 'Claude'));
  if (process.platform === 'darwin') dirs.push(path.join(os.homedir(), 'Library', 'Application Support', 'Claude'));
  const packages = process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Packages') : null;
  if (packages) {
    try {
      for (const name of fs.readdirSync(packages)) {
        if (/^Claude_/i.test(name)) dirs.push(path.join(packages, name, 'LocalCache', 'Roaming', 'Claude'));
      }
    } catch {
      // 스토어 패키지가 없는 환경.
    }
  }
  return dirs.filter((dir) => fs.existsSync(path.join(dir, 'Local Storage', 'leveldb')));
}

const CLAUDE_PIN_KEY = 'LSS-persisted.starred-local-code-sessions';
const CLAUDE_SESSION_ID = /^local_[0-9a-f-]{36}$/;

// 값의 정확한 모양에 기대지 않고, 안에 들어 있는 세션 ID를 모두 모은다.
function collectSessionIds(value, into) {
  if (typeof value === 'string') {
    if (CLAUDE_SESSION_ID.test(value) && !into.includes(value)) into.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) collectSessionIds(item, into);
  } else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      collectSessionIds(key, into);
      collectSessionIds(item, into);
    }
  }
}

function claudeSessionFile(dir, sessionId) {
  const root = path.join(dir, 'claude-code-sessions');
  try {
    for (const account of fs.readdirSync(root)) {
      for (const org of fs.readdirSync(path.join(root, account))) {
        const file = path.join(root, account, org, `${sessionId}.json`);
        if (fs.existsSync(file)) return file;
      }
    }
  } catch {
    // 폴더 구성이 다르면 찾지 못한 것으로 본다.
  }
  return null;
}

function claude() {
  const out = [];
  for (const dir of claudeDataDirs()) {
    let entries;
    try {
      entries = leveldb.readAll(path.join(dir, 'Local Storage', 'leveldb'));
    } catch {
      continue;
    }
    const sessionIds = [];
    for (const [key, entry] of entries) {
      if (entry.deleted || !key.endsWith(CLAUDE_PIN_KEY)) continue;
      try {
        collectSessionIds(JSON.parse(leveldb.text(entry.value)).value, sessionIds);
      } catch {
        // 형식이 바뀌었으면 고정이 없는 것으로 본다.
      }
    }
    for (const sessionId of sessionIds.slice(0, MAX)) {
      const file = claudeSessionFile(dir, sessionId);
      if (!file) continue;
      try {
        const session = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (session.isArchived || typeof session.cliSessionId !== 'string') continue;
        if (out.some((item) => item.id === session.cliSessionId)) continue;
        out.push({
          kind: 'claude',
          id: session.cliSessionId,
          title: cleanTitle(session.title) || sessionId.slice(6, 14),
          cwd: String(session.cwd || ''),
        });
      } catch {
        // 읽지 못한 세션은 건너뛴다.
      }
    }
  }
  return out;
}

const readers = { codex, claude };

function list(kind) {
  const reader = readers[kind];
  if (!reader) return [];
  try {
    return reader();
  } catch {
    return [];
  }
}

module.exports = { list, collectSessionIds };
