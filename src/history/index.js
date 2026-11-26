'use strict';

// CLI별 로컬 대화 기록 읽기. 새 CLI를 지원하려면 같은 모양의 모듈을 만들어 여기에 등록한다.
//   label: 설정 화면에 보일 이름
//   listAll(limit): [{ id, title, cwd, updatedAt }] — 모든 폴더의 대화, 최근 순
//   resume(command, id): 그 대화를 이어 여는 셸 명령 (대화의 cwd에서 실행된다)

const kinds = {
  claude: require('./claude'),
  codex: require('./codex'),
  gemini: require('./gemini'),
};

const MAX_PER_KIND = 60;

function listAll(kind) {
  const provider = kinds[kind];
  if (!provider) return [];
  let items;
  try {
    items = provider.listAll(MAX_PER_KIND);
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
  listAll,
  labels: () => Object.entries(kinds).map(([id, provider]) => ({ id, label: provider.label })),
};
