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

const CLAUDE_MODELS = [
  { id: 'fable', label: 'Fable' },
  { id: 'opus', label: 'Opus' },
  { id: 'sonnet', label: 'Sonnet' },
  { id: 'haiku', label: 'Haiku' },
];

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

// 화면에 넘길 목록: { claude: [{ id, label }], codex: [...], agy: [...] } — 쓰는 에이전트가 있는 종류만.
async function catalog(agents, shell) {
  const out = {};
  for (const agent of agents) {
    const family = familyFor(agent);
    if (!family || out[family]) continue;
    if (family === 'claude') out.claude = CLAUDE_MODELS;
    else if (family === 'codex') out.codex = codexModels();
    else if (family === 'agy') out.agy = await agyModels(shell, agent.command);
  }
  return out;
}

module.exports = { familyFor, normalize, launchArgs, catalog };
