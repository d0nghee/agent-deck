// 추론 노력·고속 모드 규칙 시험: 값 정리, CLI별 실행 인자, 모델별 노력 단계 목록.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const tuning = require('../src/tuning.js');

const claude = { command: 'claude', history: 'claude' };
const codex = { command: 'codex', history: 'codex' };
const agy = { command: 'agy' };
const other = { command: 'bash' };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deck-tuning-'));

try {
  // 값 정리
  assert.equal(tuning.normalizeEffort(claude, 'high'), 'high');
  assert.equal(tuning.normalizeEffort(claude, 'ultra'), '', 'Claude에 없는 단계는 버린다');
  assert.equal(tuning.normalizeEffort(codex, 'ultra'), 'ultra');
  assert.equal(tuning.normalizeEffort(codex, 'high; rm -rf'), '', '명령줄에 넣을 수 없는 글자는 버린다');
  assert.equal(tuning.normalizeEffort(codex, '--yolo'), '');
  assert.equal(tuning.normalizeEffort(agy, 'high'), '');
  assert.equal(tuning.normalizeEffort(other, 'high'), '');
  assert.equal(tuning.normalizeEffort(claude, undefined), '');
  assert.equal(tuning.normalizeFast(claude, true), true);
  assert.equal(tuning.normalizeFast(codex, 'true'), false, '참 값만 켠 것으로 본다');
  assert.equal(tuning.normalizeFast(agy, true), false);

  // 실행 인자
  assert.deepEqual(tuning.launchArgs(claude, {}, dir), [], '설정이 없으면 인자를 붙이지 않는다');
  assert.deepEqual(tuning.launchArgs(codex, { effort: '', fast: false }, dir), []);
  assert.deepEqual(tuning.launchArgs(codex, { effort: 'xhigh', fast: true }, dir), ['--effort', 'xhigh', '-c', 'service_tier=fast']);
  assert.deepEqual(tuning.launchArgs(codex, { effort: 'bad value' }, dir), []);
  const args = tuning.launchArgs(claude, { effort: 'max', fast: true }, dir);
  assert.deepEqual(args.slice(0, 3), ['--effort', 'max', '--settings']);
  assert.deepEqual(JSON.parse(fs.readFileSync(args[3], 'utf8')), { fastMode: true });
  assert.equal(path.dirname(args[3]), dir);
  assert.deepEqual(tuning.launchArgs(claude, { fast: true }, dir), ['--settings', args[3]], '같은 파일을 다시 쓴다');
  assert.deepEqual(tuning.launchArgs(agy, { effort: 'high', fast: true }, dir), []);
  assert.deepEqual(tuning.launchArgs(other, { effort: 'high', fast: true }, dir), []);

  // Codex 모델별 단계
  const home = path.join(dir, 'home');
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  assert.deepEqual(tuning.codexEfforts(home), { efforts: ['low', 'medium', 'high', 'xhigh'], byModel: {} }, '목록이 없으면 기본 단계');
  fs.writeFileSync(
    path.join(home, '.codex', 'models_cache.json'),
    JSON.stringify({
      models: [
        { slug: 'a', visibility: 'list', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }] },
        { slug: 'b', visibility: 'list', supported_reasoning_levels: [{ effort: 'high' }, { effort: 'ultra' }, { effort: 'BAD ONE' }] },
        { slug: 'hidden', visibility: 'hide', supported_reasoning_levels: [{ effort: 'secret' }] },
      ],
    }),
  );
  assert.deepEqual(tuning.codexEfforts(home), { efforts: ['low', 'high', 'ultra'], byModel: { a: ['low', 'high'], b: ['high', 'ultra'] } });
  fs.writeFileSync(path.join(home, '.codex', 'models_cache.json'), '{ broken');
  assert.deepEqual(tuning.codexEfforts(home).efforts, ['low', 'medium', 'high', 'xhigh'], '깨진 목록은 기본 단계');

  // 화면용 목록: 쓰는 종류만
  const catalog = tuning.catalog([claude, agy, other]);
  assert.deepEqual(Object.keys(catalog), ['claude']);
  assert.deepEqual(catalog.claude.efforts, ['low', 'medium', 'high', 'xhigh', 'max']);
  console.log('TUNING TEST OK');
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
