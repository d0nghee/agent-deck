'use strict';
// 읽기 전용 LevelDB 판독기. Chromium localStorage(테이블 파일과 기록 파일)를 읽는 데 필요한 만큼만 구현했다.
// 파일을 읽기만 하고, 어떤 것도 쓰거나 잠그지 않는다.
const fs = require('fs');
const path = require('path');

function varint(buf, pos) {
  let result = 0, shift = 0, b;
  do { b = buf[pos++]; result += (b & 0x7f) * 2 ** shift; shift += 7; } while (b & 0x80);
  return [result, pos];
}

function unsnappy(src) {
  let [len, p] = varint(src, 0);
  const out = Buffer.allocUnsafe(len);
  let o = 0;
  while (p < src.length) {
    const tag = src[p++];
    const kind = tag & 3;
    if (kind === 0) {
      let n = tag >> 2;
      if (n >= 60) { const bytes = n - 59; n = src.readUIntLE(p, bytes); p += bytes; }
      n += 1;
      src.copy(out, o, p, p + n); p += n; o += n;
      continue;
    }
    let n, off;
    if (kind === 1) { n = ((tag >> 2) & 7) + 4; off = ((tag >> 5) << 8) | src[p++]; }
    else if (kind === 2) { n = (tag >> 2) + 1; off = src.readUInt16LE(p); p += 2; }
    else { n = (tag >> 2) + 1; off = src.readUInt32LE(p); p += 4; }
    if (!off || off > o) throw new Error('bad snappy offset');
    for (let i = 0; i < n; i += 1) out[o + i] = out[o - off + i];
    o += n;
  }
  return out;
}

function readBlock(file, offset, size) {
  const raw = file.subarray(offset, offset + size);
  return file[offset + size] === 1 ? unsnappy(raw) : raw;
}

function* blockEntries(block) {
  const restarts = block.readUInt32LE(block.length - 4);
  const end = block.length - 4 - restarts * 4;
  let pos = 0, key = Buffer.alloc(0);
  while (pos < end) {
    let shared, unshared, vlen;
    [shared, pos] = varint(block, pos);
    [unshared, pos] = varint(block, pos);
    [vlen, pos] = varint(block, pos);
    key = Buffer.concat([key.subarray(0, shared), block.subarray(pos, pos + unshared)]);
    pos += unshared;
    yield [key, block.subarray(pos, pos + vlen)];
    pos += vlen;
  }
}

function* tableEntries(file) {
  const footer = file.subarray(file.length - 48);
  let p = 0, off, size;
  [, p] = varint(footer, p); [, p] = varint(footer, p);
  [off, p] = varint(footer, p); [size, p] = varint(footer, p);
  for (const [, handle] of blockEntries(readBlock(file, off, size))) {
    let q = 0, bo, bs;
    [bo, q] = varint(handle, q); [bs, q] = varint(handle, q);
    for (const [ikey, value] of blockEntries(readBlock(file, bo, bs))) {
      const trailer = ikey.subarray(ikey.length - 8);
      yield { key: ikey.subarray(0, ikey.length - 8), value, seq: Number(trailer.readBigUInt64LE() >> 8n), deleted: trailer[0] === 0 };
    }
  }
}

function* logEntries(file) {
  const BLOCK = 32768;
  let pos = 0, parts = [];
  const records = [];
  while (pos + 7 <= file.length) {
    const left = BLOCK - (pos % BLOCK);
    if (left < 7) { pos += left; continue; }
    const len = file.readUInt16LE(pos + 4), type = file[pos + 6];
    const data = file.subarray(pos + 7, pos + 7 + len);
    pos += 7 + len;
    if (type === 0 && len === 0) { pos += left - 7; continue; }
    if (type === 1) records.push(data);
    else if (type === 2) parts = [data];
    else if (type === 3) parts.push(data);
    else if (type === 4) { parts.push(data); records.push(Buffer.concat(parts)); parts = []; }
  }
  for (const rec of records) {
    if (rec.length < 12) continue;
    let seq = Number(rec.readBigUInt64LE(0));
    const count = rec.readUInt32LE(8);
    let p = 12;
    for (let i = 0; i < count && p < rec.length; i += 1, seq += 1) {
      const type = rec[p++];
      let klen, vlen = 0;
      [klen, p] = varint(rec, p);
      const key = rec.subarray(p, p + klen); p += klen;
      let value = Buffer.alloc(0);
      if (type === 1) { [vlen, p] = varint(rec, p); value = rec.subarray(p, p + vlen); p += vlen; }
      yield { key, value, seq, deleted: type === 0 };
    }
  }
}

// 폴더 안 모든 테이블·기록 파일에서 키마다 가장 최근 값을 모은다. 읽지 못한 파일은 건너뛴다.
function readAll(dir) {
  const latest = new Map();
  for (const name of fs.readdirSync(dir)) {
    const kind = /\.ldb$/.test(name) ? tableEntries : /\.log$/.test(name) ? logEntries : null;
    if (!kind) continue;
    try {
      for (const e of kind(fs.readFileSync(path.join(dir, name)))) {
        const k = e.key.toString('latin1');
        const prev = latest.get(k);
        if (!prev || prev.seq < e.seq) latest.set(k, e);
      }
    } catch {
      // 쓰는 중이거나 손상된 파일은 건너뛴다.
    }
  }
  return latest;
}

// localStorage 값: 첫 바이트가 0이면 UTF-16, 1이면 Latin-1.
function text(value) {
  if (!value.length) return '';
  return value[0] === 0 ? value.subarray(1).toString('utf16le') : value.subarray(1).toString('latin1');
}

module.exports = { readAll, text };
