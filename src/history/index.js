'use strict';

// CLI별 로컬 대화 기록 읽기. 새 CLI를 지원하려면 같은 모양의 모듈을 만들어 여기에 등록한다.
//   label: 설정 화면에 보일 이름
//   list(cwd): [{ id, title, updatedAt }] — 해당 폴더에서 나눈 대화
//   resume(command, id): 그 대화를 이어 여는 셸 명령

const kinds = {
  claude: require('./claude'),
  codex: require('./codex'),
  gemini: require('./gemini'),
};

const MAX_PER_KIND = 40;

function list(kind, cwd) {
  const provider = kinds[kind];
  if (!provider) return [];
  let items;
  try {
    items = provider.list(cwd);
  } catch {
    return [];
  }
  return items
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, MAX_PER_KIND)
    .map((item) => ({ ...item, kind }));
}

module.exports = {
  kinds,
  list,
  labels: () => Object.entries(kinds).map(([id, provider]) => ({ id, label: provider.label })),
};
