'use strict';

// 에이전트별 모드. CLI마다 고를 수 있는 모드와, 그 모드를 명령줄에 전달하는 방법이 다르다.
// 어떤 CLI인지는 에이전트 실행 명령의 첫 단어로 가린다(예: "claude --model x" → claude).
// 모드 id는 아래 목록에 있는 것만 명령줄에 들어간다. 목록에 없는 값은 그 CLI의 기본값으로 바꾼다.
//
//   modes:      [{ id, label }] 화면에 보일 순서대로
//   fallback:   설정이 없거나 잘못됐을 때 쓰는 모드 id
//   launchArgs: 그 모드로 CLI를 띄울 때 명령 뒤에 붙일 인자(터미널 화면, Claude 채팅)

const FAMILIES = {
  claude: {
    // 모든 확인을 건너뛰는 모드(bypassPermissions, dontAsk)는 일부러 넣지 않는다.
    modes: [
      { id: '', label: '기본' },
      { id: 'manual', label: '매번 묻기' },
      { id: 'acceptEdits', label: '수정 자동 허용' },
      { id: 'plan', label: '계획만' },
      { id: 'auto', label: '자동' },
    ],
    fallback: '',
    launchArgs: (id) => (id ? ['--permission-mode', id] : []),
  },
  codex: {
    // Codex 채팅(exec)에는 작업마다 묻는 단계가 없어서, 허용 범위가 곧 모드다.
    modes: [
      { id: 'read-only', label: '읽기 전용' },
      { id: 'workspace-write', label: '폴더 안 수정' },
      { id: 'danger-full-access', label: '전체 허용' },
    ],
    fallback: 'workspace-write',
    // 터미널 화면에서는 기본값일 때 인자를 붙이지 않아, 사용자의 Codex 설정이 그대로 쓰이게 둔다.
    launchArgs: (id) => (id === 'workspace-write' ? [] : ['--sandbox', id]),
  },
  agy: {
    modes: [
      { id: '', label: '기본' },
      { id: 'accept-edits', label: '수정 자동 허용' },
      { id: 'auto', label: '자동' },
      { id: 'plan', label: '계획만' },
    ],
    fallback: '',
    launchArgs: (id) => (id ? ['--mode', id] : []),
  },
};

// 실행 명령에서 CLI 종류를 알아낸다. 모르는 CLI면 빈 문자열.
function familyOf(command) {
  const first = String(command ?? '')
    .trim()
    .split(/\s+/)[0];
  const name = first
    .split(/[\\/]/)
    .pop()
    .replace(/\.(exe|cmd|bat|ps1)$/i, '')
    .toLowerCase();
  return Object.prototype.hasOwnProperty.call(FAMILIES, name) ? name : '';
}

// 그 명령에 쓸 수 있는 모드 id로 바로잡는다. 모드가 없는 CLI면 빈 문자열.
function normalize(command, mode) {
  const family = FAMILIES[familyOf(command)];
  if (!family) return '';
  return family.modes.some((item) => item.id === mode) ? mode : family.fallback;
}

// 그 모드로 CLI를 띄울 때 명령 뒤에 붙일 인자. 값은 고정 목록에서만 나온다.
function launchArgs(command, mode) {
  const family = FAMILIES[familyOf(command)];
  return family ? family.launchArgs(normalize(command, mode)) : [];
}

// 그 CLI에서 고를 수 있는 가장 넓은 모드. 다른 에이전트가 맡긴 작업을 새 칸에서 할 때 기본으로 쓴다.
const WIDEST = { claude: 'auto', codex: 'danger-full-access', agy: 'auto' };

function widest(command) {
  return WIDEST[familyOf(command)] || '';
}

// 화면에 넘길 목록: { claude: { modes, fallback }, ... }
function catalog() {
  return Object.fromEntries(
    Object.entries(FAMILIES).map(([name, family]) => [name, { modes: family.modes, fallback: family.fallback }]),
  );
}

module.exports = { familyOf, normalize, launchArgs, catalog, widest };
