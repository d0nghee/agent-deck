'use strict';

// 칸별 추론 노력과 고속 모드. CLI마다 넘기는 방법이 다르다(models.js와 같은 방식으로 CLI 종류를 가린다).
// 노력이 빈 문자열이거나 고속 모드가 꺼져 있으면 인자를 붙이지 않아 그 CLI의 설정이 그대로 쓰인다.
//   Claude Code: --effort <단계>, 고속 모드는 --settings <{"fastMode":true}가 든 파일>
//   Codex:       --effort <단계>, 고속 모드는 -c service_tier=fast
const fs = require('fs');
const os = require('os');
const path = require('path');
const { familyFor } = require('./models');

// 명령줄에 그대로 들어가는 값이라 글자를 제한한다.
const EFFORT_ID = /^[a-z]{2,20}$/;
const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const CODEX_EFFORTS = ['low', 'medium', 'high', 'xhigh'];

function familyOf(agent) {
  const family = familyFor(agent);
  return family === 'claude' || family === 'codex' ? family : '';
}

// Codex가 받아 둔 모델 목록에서 모델별 노력 단계를 읽는다. 없으면 기본 단계만.
function codexEfforts(home = os.homedir()) {
  const byModel = {};
  const all = [];
  try {
    const cache = JSON.parse(fs.readFileSync(path.join(home, '.codex', 'models_cache.json'), 'utf8'));
    for (const model of cache.models || []) {
      if (!model || model.visibility !== 'list' || typeof model.slug !== 'string') continue;
      const levels = (model.supported_reasoning_levels || []).map((level) => String((level && level.effort) || '')).filter((id) => EFFORT_ID.test(id));
      if (!levels.length) continue;
      byModel[model.slug] = levels;
      for (const id of levels) if (!all.includes(id)) all.push(id);
    }
  } catch {
    // 목록이 없으면 아래 기본값
  }
  return { efforts: all.length ? all : CODEX_EFFORTS, byModel };
}

function normalizeEffort(agent, effort) {
  const family = familyOf(agent);
  if (!family || typeof effort !== 'string' || !EFFORT_ID.test(effort)) return '';
  if (family === 'claude' && !CLAUDE_EFFORTS.includes(effort)) return '';
  return effort;
}

function normalizeFast(agent, fast) {
  return Boolean(familyOf(agent)) && fast === true;
}

// Claude Code의 고속 모드는 설정값으로만 켤 수 있어, 그 값만 든 파일을 만들어 넘긴다.
function claudeFastFile(dir) {
  const file = path.join(dir, 'claude-fast.json');
  const text = '{"fastMode":true}';
  try {
    if (fs.readFileSync(file, 'utf8') === text) return file;
  } catch {
    // 없으면 만든다
  }
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

// 그 설정으로 CLI를 띄울 때 붙일 인자. dir: 설정 파일을 둘 폴더.
function launchArgs(agent, pane, dir) {
  const family = familyOf(agent);
  if (!family) return [];
  const args = [];
  const effort = normalizeEffort(agent, pane.effort);
  if (effort) args.push('--effort', effort);
  if (normalizeFast(agent, pane.fast)) {
    if (family === 'claude') args.push('--settings', claudeFastFile(dir));
    else args.push('-c', 'service_tier=fast');
  }
  return args;
}

// 화면에 넘길 목록: { claude: { efforts }, codex: { efforts, byModel } } — 쓰는 에이전트가 있는 종류만.
function catalog(agents) {
  const out = {};
  for (const agent of agents) {
    const family = familyOf(agent);
    if (!family || out[family]) continue;
    out[family] = family === 'claude' ? { efforts: CLAUDE_EFFORTS, byModel: {} } : codexEfforts();
  }
  return out;
}

module.exports = { normalizeEffort, normalizeFast, launchArgs, catalog, codexEfforts };
