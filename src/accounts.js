'use strict';

// 계정 여러 개. Claude Code와 Codex는 설정 폴더를 따로 주면 별개의 로그인으로 동작한다.
//   Claude Code: CLAUDE_CONFIG_DIR=<폴더>   (기본 ~/.claude)
//   Codex:       CODEX_HOME=<폴더>          (기본 ~/.codex)
// 에이전트에 home(설정 폴더)이 있으면 그 계정으로 실행하고, 대화 기록과 사용량도 그 폴더에서 읽는다.
// home이 없는 에이전트는 지금까지처럼 기본 폴더를 쓴다.

const os = require('node:os');
const path = require('node:path');

const extra = { claude: [], codex: [] }; // 등록된 추가 계정 폴더

// 그 에이전트를 그 계정으로 실행할 때 더할 환경 변수
function envFor(agent) {
  if (!agent || !agent.home) return {};
  if (agent.history === 'claude') return { CLAUDE_CONFIG_DIR: agent.home };
  if (agent.history === 'codex') return { CODEX_HOME: agent.home };
  return {};
}

// 설정의 에이전트 목록에서 계정 폴더를 다시 읽어 둔다(기록 읽기가 이 목록을 본다).
function sync(agents) {
  for (const kind of Object.keys(extra)) {
    extra[kind] = [...new Set((agents || []).filter((agent) => agent.history === kind && agent.home).map((agent) => agent.home))];
  }
}

// 그 종류의 설정 폴더 전부: [{ home, dir }]. home은 기본 계정이면 빈 문자열.
function dirs(kind) {
  const base = kind === 'claude' ? '.claude' : '.codex';
  return [{ home: '', dir: path.join(os.homedir(), base) }, ...extra[kind].map((home) => ({ home, dir: home }))];
}

// home에 해당하는 설정 폴더 하나
function dirOf(kind, home) {
  return home || path.join(os.homedir(), kind === 'claude' ? '.claude' : '.codex');
}

module.exports = { envFor, sync, dirs, dirOf };
