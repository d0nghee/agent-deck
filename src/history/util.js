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

// 파일의 [?, end) 구간을 뒤에서부터 최소 minBytes만큼 읽는다. 줄 중간에서 시작하지 않도록 시작점을 줄 머리로 맞춘다.
// 한 줄이 minBytes보다 길면 줄바꿈을 만날 때까지 더 앞에서부터 읽는다. 돌려주는 start는 실제로 읽기 시작한 위치다.
function readLinesBefore(fd, end, minBytes) {
  let bytes = minBytes;
  for (;;) {
    const from = Math.max(0, end - bytes);
    const buffer = Buffer.alloc(end - from);
    const length = fs.readSync(fd, buffer, 0, buffer.length, from);
    const data = buffer.subarray(0, length);
    if (from === 0) return { text: data.toString('utf8'), start: 0 };
    const newline = data.indexOf(0x0a);
    if (newline >= 0 && newline < data.length - 1) {
      return { text: data.subarray(newline + 1).toString('utf8'), start: from + newline + 1 };
    }
    bytes *= 2;
  }
}

const PAGE_BYTES = 256 * 1024; // 한 번에 읽어 보는 크기
const PAGE_MAX_BYTES = 8 * 1024 * 1024; // 한 쪽에 쓰는 최대 크기
const PAGE_ITEMS = 30; // 한 쪽에 이만큼은 채우려고 한다
const LOOKAHEAD_BYTES = 256 * 1024; // 쪽 경계에 걸린 도구 결과를 찾으려고 뒤쪽을 조금 더 본다

// 기록 파일을 뒤에서부터 한 쪽씩 읽는다.
//   before: 이 위치(바이트) 앞부분을 읽는다. 없으면 파일 끝부터.
//   parse(text, lookahead): 글자를 화면용 항목 배열로 바꾼다. lookahead는 이 쪽 바로 뒤의 내용(도구 결과 찾기용).
// 돌려주는 값: { items, before(다음에 넘길 위치), more(앞에 더 있는지) }
function readPage(file, before, parse) {
  const size = fs.statSync(file).size;
  const end = Number.isInteger(before) && before >= 0 && before <= size ? before : size;
  const fd = fs.openSync(file, 'r');
  try {
    let lookahead = '';
    if (end < size) {
      const buffer = Buffer.alloc(Math.min(LOOKAHEAD_BYTES, size - end));
      const length = fs.readSync(fd, buffer, 0, buffer.length, end);
      const text = buffer.subarray(0, length).toString('utf8');
      lookahead = text.slice(0, text.lastIndexOf('\n') + 1);
    }
    let start = end;
    let text = '';
    let items = [];
    let bytes = PAGE_BYTES;
    while (start > 0 && items.length < PAGE_ITEMS && end - start < PAGE_MAX_BYTES) {
      const chunk = readLinesBefore(fd, start, bytes);
      text = chunk.text + text;
      start = chunk.start;
      items = parse(text, lookahead);
      bytes *= 2;
    }
    return { items, before: start, more: start > 0 };
  } finally {
    fs.closeSync(fd);
  }
}

// 기록 파일을 from 위치(줄 머리)부터 앞으로 한 쪽 읽는다. 대화 중간으로 들어갔을 때 아래로 이어 읽는 데 쓴다.
// 돌려주는 값: { items, start(읽기 시작한 위치), after(다음에 넘길 위치), moreAfter(뒤에 더 있는지) }
function readPageAfter(file, from, parse) {
  const size = fs.statSync(file).size;
  const start = Number.isInteger(from) && from >= 0 && from <= size ? from : size;
  const fd = fs.openSync(file, 'r');
  try {
    let end = start;
    let text = '';
    let items = [];
    let bytes = PAGE_BYTES;
    while (end < size && items.length < PAGE_ITEMS && end - start < PAGE_MAX_BYTES) {
      // 줄 끝에서 끊기도록, 줄바꿈이 나올 때까지 더 읽는다.
      let chunk = null;
      for (let want = bytes; ; want *= 2) {
        const buffer = Buffer.alloc(Math.min(want, size - end));
        const length = fs.readSync(fd, buffer, 0, buffer.length, end);
        const data = buffer.subarray(0, length);
        const lastNewline = data.lastIndexOf(0x0a);
        if (end + length >= size) {
          chunk = data;
          break;
        }
        if (lastNewline >= 0) {
          chunk = data.subarray(0, lastNewline + 1);
          break;
        }
      }
      if (!chunk.length) break;
      text += chunk.toString('utf8');
      end += chunk.length;
      let lookahead = '';
      if (end < size) {
        const buffer = Buffer.alloc(Math.min(LOOKAHEAD_BYTES, size - end));
        const length = fs.readSync(fd, buffer, 0, buffer.length, end);
        const ahead = buffer.subarray(0, length).toString('utf8');
        lookahead = ahead.slice(0, ahead.lastIndexOf('\n') + 1);
      }
      items = parse(text, lookahead);
      bytes *= 2;
    }
    return { items, start, after: end, moreAfter: end < size };
  } finally {
    fs.closeSync(fd);
  }
}

const SEARCH_CHUNK = 8 * 1024 * 1024;
const SEARCH_MAX_RESULTS = 200;
let searchSeq = 0; // 새 검색이 시작되면 진행 중이던 검색은 그만둔다

function snippetOf(text, lower, query) {
  const index = lower.indexOf(query);
  const from = Math.max(0, index - 40);
  const to = Math.min(text.length, index + query.length + 80);
  return `${from > 0 ? '…' : ''}${text.slice(from, to).replace(/\s+/g, ' ')}${to < text.length ? '…' : ''}`;
}

// 기록 파일 전체에서 글자를 찾는다(대소문자 구분 없음). 파일을 조각으로 읽어 창이 멈추지 않게 한다.
//   textsOf(line): 그 줄에서 화면에 보이는 글 [{ type, text, at }]
// 돌려주는 값: { total, results: [{ offset(그 줄의 위치), type, snippet, at }] } — 최근 것이 앞, 최대 200개
async function searchFile(file, query, textsOf) {
  const seq = ++searchSeq;
  const needle = query.toLowerCase();
  const results = [];
  let total = 0;
  const handle = await fs.promises.open(file, 'r');
  try {
    const { size } = await handle.stat();
    let position = 0;
    let carry = Buffer.alloc(0);
    let carryStart = 0;
    while (position < size || carry.length) {
      if (seq !== searchSeq) return { total: 0, results: [], cancelled: true };
      let body;
      if (position < size) {
        const buffer = Buffer.alloc(Math.min(SEARCH_CHUNK, size - position));
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
        position += bytesRead;
        const data = carry.length ? Buffer.concat([carry, buffer.subarray(0, bytesRead)]) : buffer.subarray(0, bytesRead);
        const cut = position < size ? data.lastIndexOf(0x0a) + 1 : data.length;
        body = data.subarray(0, cut);
        const bodyStart = carryStart;
        carry = data.subarray(cut);
        carryStart = bodyStart + cut;
        scan(body, bodyStart);
      } else {
        scan(carry, carryStart);
        carry = Buffer.alloc(0);
      }
    }
  } finally {
    await handle.close();
  }
  results.reverse();
  return { total, results };

  function scan(body, bodyStart) {
    if (!body.length) return;
    const text = body.toString('utf8');
    const lower = text.toLowerCase();
    if (lower.length !== text.length) return scanLines(text, bodyStart);
    let from = 0; // 글자 위치
    let counted = 0; // 여기까지의 글자를 바이트로 센 값
    let countedAt = 0;
    for (;;) {
      const hit = lower.indexOf(needle, from);
      if (hit < 0) return;
      const lineStart = text.lastIndexOf('\n', hit) + 1;
      let lineEnd = text.indexOf('\n', hit);
      if (lineEnd < 0) lineEnd = text.length;
      counted += Buffer.byteLength(text.slice(countedAt, lineStart));
      countedAt = lineStart;
      collect(text.slice(lineStart, lineEnd), bodyStart + counted);
      from = lineEnd + 1;
    }
  }

  // 소문자로 바꾸면 길이가 달라지는 글자가 섞인 드문 경우: 줄 단위로 본다.
  function scanLines(text, bodyStart) {
    let offset = bodyStart;
    for (const line of text.split('\n')) {
      if (line.toLowerCase().includes(needle)) collect(line, offset);
      offset += Buffer.byteLength(line) + 1;
    }
  }

  function collect(line, offset) {
    let found;
    try {
      found = textsOf(line);
    } catch {
      return;
    }
    for (const item of found) {
      const lower = String(item.text || '').toLowerCase();
      if (!lower.includes(needle)) continue;
      total += 1;
      results.push({ offset, type: item.type, snippet: snippetOf(item.text, lower, needle), at: item.at || 0 });
      if (results.length > SEARCH_MAX_RESULTS) results.shift();
    }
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
  readPage,
  readPageAfter,
  searchFile,
  parseJson,
  toTitle,
  textOf,
  samePath,
  makeFileCache,
  newestFirst,
};
