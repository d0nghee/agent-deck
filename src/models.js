'use strict';

// 에이전트별 모델. CLI마다 고를 수 있는 모델과 넘기는 방법이 다르다(modes.js와 같은 방식으로 CLI 종류를 가린다).
// 빈 문자열은 "기본 모델"로, 인자를 붙이지 않아 그 CLI의 설정이 그대로 쓰인다.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { familyOf } = require('./modes');
const { resolveCommand, spawnCli } = require('./chat/resolve');
const { cliEnv } = require('./env');

// 명령줄에 그대로 들어가는 값이라 글자를 제한한다.
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

// Claude Code가 아는 모델 목록. CLI가 ~/.claude.json에 받아 두는 모델 정보(additionalModelCostsCache)의 이름에서 읽는다.
// 그 정보가 없으면 최신 모델을 가리키는 별칭만 보여 준다.
const CLAUDE_ALIASES = [
  { id: 'fable', label: 'Fable' },
  { id: 'opus', label: 'Opus' },
  { id: 'sonnet', label: 'Sonnet' },
  { id: 'haiku', label: 'Haiku' },
];
const CLAUDE_ORDER = ['fable', 'opus', 'sonnet', 'haiku'];

// "claude-fable-5-2" → { name: 'fable', version: [5, 2] }, "claude-haiku-4-5-20251001" → { name: 'haiku', version: [4, 5] }
function parseClaudeModel(id) {
  const match = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(id);
  if (!match) return null;
  return { name: match[1], version: [Number(match[2]), Number(match[3] || 0)] };
}

function claudeModels() {
  let ids = [];
  try {
    const state = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude.json'), 'utf8'));
    ids = Object.keys(state.additionalModelCostsCache || {});
  } catch {
    return CLAUDE_ALIASES;
  }
  const known = ids
    .map((id) => ({ id, parsed: parseClaudeModel(id) }))
    .filter((item) => item.parsed)
    .sort((a, b) => {
      const family = (item) => {
        const index = CLAUDE_ORDER.indexOf(item.parsed.name);
        return index < 0 ? CLAUDE_ORDER.length : index;
      };
      return (
        family(a) - family(b) ||
        a.parsed.name.localeCompare(b.parsed.name) ||
        b.parsed.version[0] - a.parsed.version[0] ||
        b.parsed.version[1] - a.parsed.version[1]
      );
    })
    .map(({ id, parsed }) => ({
      id,
      label: `${parsed.name[0].toUpperCase()}${parsed.name.slice(1)} ${parsed.version[0]}${parsed.version[1] ? `.${parsed.version[1]}` : ''}`,
    }));
  const list = clean(known);
  return list.length ? list : CLAUDE_ALIASES;
}

const FLAGS = { claude: '--model', codex: '-m', agy: '--model' };

function familyFor(agent) {
  if (!agent) return '';
  const family = familyOf(agent.command);
  if (FLAGS[family]) return family;
  return agent.history === 'claude' || agent.history === 'codex' ? agent.history : '';
}

function normalize(agent, model) {
  return familyFor(agent) && typeof model === 'string' && MODEL_ID.test(model) ? model : '';
}

// 그 모델로 CLI를 띄울 때 붙일 인자.
function launchArgs(agent, model) {
  const id = normalize(agent, model);
  return id ? [FLAGS[familyFor(agent)], id] : [];
}

function clean(list) {
  const out = [];
  for (const item of list) {
    const id = String((item && item.id) || '');
    if (!MODEL_ID.test(id) || out.some((known) => known.id === id)) continue;
    out.push({ id, label: String(item.label || id).slice(0, 60) });
  }
  return out;
}

// Codex가 받아 둔 모델 목록(~/.codex/models_cache.json)에서 목록에 보이는 것만.
function codexModels() {
  try {
    const cache = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.codex', 'models_cache.json'), 'utf8'));
    return clean(
      (cache.models || [])
        .filter((model) => model && model.visibility === 'list')
        .sort((a, b) => (a.priority || 0) - (b.priority || 0))
        .map((model) => ({ id: model.slug, label: model.display_name })),
    );
  } catch {
    return [];
  }
}

// Antigravity는 `agy models`가 "id<탭>이름" 줄로 알려 준다. 네트워크를 쓰므로 한 번만 묻고 기억한다.
let agyRequest = null;

function agyModels(shell, command) {
  if (agyRequest) return agyRequest;
  agyRequest = (async () => {
    try {
      const resolved = await resolveCommand(shell, command.trim().split(/\s+/)[0]);
      const proc = spawnCli(resolved, ['models'], { env: cliEnv() });
      let text = '';
      proc.stdout.on('data', (chunk) => {
        if (text.length < 20000) text += chunk.toString('utf8');
      });
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          proc.kill();
          resolve();
        }, 20000);
        const done = () => {
          clearTimeout(timer);
          resolve();
        };
        proc.on('close', done);
        proc.on('error', done);
      });
      const list = clean(
        text
          .split(/\r?\n/)
          .map((line) => line.split('\t'))
          .filter((parts) => parts.length >= 2)
          .map(([id, label]) => ({ id: id.trim(), label: label.trim() })),
      );
      if (!list.length) agyRequest = null; // 실패했으면 다음에 다시 묻는다
      return list;
    } catch {
      agyRequest = null;
      return [];
    }
  })();
  return agyRequest;
}

// 그 에이전트의 목록에서 가장 위에 있는 모델(가장 높은 모델). 목록을 바로 알 수 없으면 빈 문자열(기본 모델).
function top(agent) {
  const family = familyFor(agent);
  const list = family === 'claude' ? claudeModels() : family === 'codex' ? codexModels() : [];
  return list.length ? list[0].id : '';
}

// 화면에 넘길 목록: { claude: [{ id, label }], codex: [...], agy: [...] } — 쓰는 에이전트가 있는 종류만.
async function catalog(agents, shell) {
  const out = {};
  for (const agent of agents) {
    const family = familyFor(agent);
    if (!family || out[family]) continue;
    if (family === 'claude') out.claude = claudeModels();
    else if (family === 'codex') out.codex = codexModels();
    else if (family === 'agy') out.agy = await agyModels(shell, agent.command);
  }
  return out;
}

module.exports = { familyFor, normalize, launchArgs, catalog, top };
