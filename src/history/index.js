'use strict';

// CLI별 로컬 대화 기록 읽기. 새 CLI를 지원하려면 같은 모양의 모듈을 만들어 여기에 등록한다.
//   label: 설정 화면에 보일 이름
//   listAll(limit): [{ id, title, cwd, updatedAt, automated }] — 모든 폴더의 대화, 최근 순.
//                   automated는 사람이 연 대화가 아니라 프로그램이 실행한 대화라는 뜻
//   subagents(id): 그 대화가 띄운 하위 에이전트 목록(선택)
//   subTranscript(id, ref): 하위 에이전트의 대화 내용(선택)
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
    .map((item) => {
      // 왼쪽 목록에서 대화 아래에 펼쳐 보일 하위 에이전트
      let subs = [];
      try {
        subs = provider.subagents ? provider.subagents(item.id) : [];
      } catch {
        subs = [];
      }
      return { ...item, kind, subs };
    });
}

function subagents(kind, id) {
  const provider = kinds[kind];
  if (!provider || !provider.subagents) return [];
  try {
    return provider.subagents(id);
  } catch {
    return [];
  }
}

function subTranscript(kind, id, ref) {
  const provider = kinds[kind];
  if (!provider || !provider.subTranscript) return [];
  try {
    return provider.subTranscript(id, ref);
  } catch {
    return [];
  }
}

module.exports = {
  kinds,
  listAll,
  subagents,
  subTranscript,
  labels: () => Object.entries(kinds).map(([id, provider]) => ({ id, label: provider.label })),
};
