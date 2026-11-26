'use strict';

const fs = require('node:fs');

// 파일 앞부분만 읽어 줄 단위로 돌려준다. 잘린 마지막 줄은 버린다.
function readHeadLines(file, maxBytes) {
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(maxBytes);
    const length = fs.readSync(fd, buffer, 0, maxBytes, 0);
    const lines = buffer.subarray(0, length).toString('utf8').split('\n');
    if (length === maxBytes) lines.pop();
    return lines;
  } finally {
    fs.closeSync(fd);
  }
}

// 파일 끝부분만 읽어 줄 단위로 돌려준다. 잘린 첫 줄은 버린다.
function readTailLines(file, maxBytes, size) {
  if (size <= maxBytes) return [];
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(maxBytes);
    const length = fs.readSync(fd, buffer, 0, maxBytes, size - maxBytes);
    const lines = buffer.subarray(0, length).toString('utf8').split('\n');
    lines.shift();
    return lines;
  } finally {
    fs.closeSync(fd);
  }
}

// 파일 끝에서 최대 maxBytes만 글자로 읽는다. 앞이 잘렸으면 첫 줄(불완전)은 버린다.
function readTailText(file, maxBytes) {
  const size = fs.statSync(file).size;
  const start = Math.max(0, size - maxBytes);
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(size - start);
    const length = fs.readSync(fd, buffer, 0, buffer.length, start);
    const text = buffer.subarray(0, length).toString('utf8');
    return start > 0 ? text.slice(text.indexOf('\n') + 1) : text;
  } finally {
    fs.closeSync(fd);
  }
}

function parseJson(line) {
  if (!line || line[0] !== '{') return null;
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

// 목록에 보일 한 줄 제목으로 다듬는다.
function toTitle(text) {
  const oneLine = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return oneLine.length > 90 ? `${oneLine.slice(0, 90)}…` : oneLine;
}

// 문자열 또는 [{ text }] 배열 형태의 내용에서 글자만 뽑는다.
function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) => (part && typeof part.text === 'string' ? part.text : '')).join('');
  }
  return '';
}

function samePath(a, b) {
  const clean = (p) =>
    String(p ?? '')
      .replace(/^\\\\\?\\/, '')
      .replace(/\//g, '\\')
      .replace(/\\+$/, '')
      .toLowerCase();
  return clean(a) === clean(b);
}

// 파일이 바뀌지 않았으면 다시 읽지 않도록 (경로, 수정 시각, 크기)로 결과를 기억한다.
function makeFileCache() {
  const cache = new Map();
  return function cached(file, compute) {
    let stat;
    try {
      stat = fs.statSync(file);
    } catch {
      cache.delete(file);
      return null;
    }
    const stamp = `${stat.mtimeMs}:${stat.size}`;
    const hit = cache.get(file);
    if (hit && hit.stamp === stamp) return hit.value;
    let value = null;
    try {
      value = compute(stat);
    } catch {
      value = null;
    }
    cache.set(file, { stamp, value });
    return value;
  };
}

// 파일들을 수정 시각이 최근인 순으로 정렬해 앞에서 max개만 돌려준다.
function newestFirst(files, max) {
  const stamped = [];
  for (const file of files) {
    try {
      stamped.push({ file, mtime: fs.statSync(file).mtimeMs });
    } catch {
      // 그 사이 지워진 파일
    }
  }
  stamped.sort((a, b) => b.mtime - a.mtime);
  return stamped.slice(0, max).map((entry) => entry.file);
}

module.exports = {
  readHeadLines,
  readTailLines,
  readTailText,
  parseJson,
  toTitle,
  textOf,
  samePath,
  makeFileCache,
  newestFirst,
};
