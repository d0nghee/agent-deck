# Agent Deck

Claude Code와 Codex CLI를 한 창에서 나란히 쓰는 Windows 데스크톱 앱입니다.

## 실행

Node.js 20 이상, 그리고 `claude`와 `codex` CLI가 PowerShell에서 실행 가능해야 합니다.

```powershell
npm install
npm start
```

## 기능

- **분할 터미널**: 프로젝트 폴더마다 에이전트 CLI들이 나란히 실행됩니다. 처음에는 Claude Code와 Codex 두 칸이고, `+ 에이전트`로 칸을 더하거나 `×`로 닫습니다. 같은 에이전트를 여러 칸에 띄울 수도 있습니다. 칸 사이 선을 끌어 비율을 바꿉니다.
- **에이전트 관리**: `+ 에이전트 → 에이전트 관리…`에서 쓸 CLI(이름, 실행 명령, 색)를 등록·수정·삭제합니다. 명령을 비우면 빈 셸이 열립니다.
- **대화 기록**: 왼쪽 아래에 현재 폴더에서 나눈 예전 대화가 최근 순으로 나옵니다. 클릭하면 같은 CLI의 칸이 그 대화로 전환되고, 그런 칸이 없으면 새로 생깁니다. 칸의 `이어 열기`는 가장 최근 대화를, `새로 시작`은 새 대화를 엽니다. 목록은 Claude Code, Codex, Gemini CLI를 지원하며 `src/history/`에 모듈을 추가해 늘릴 수 있습니다.
- **입력창**: 보낼 대상 칸을 하나 이상 골라 프롬프트를 보냅니다. Enter 전송, Shift+Enter 줄바꿈. 터미널에 직접 입력해도 됩니다.
- **결과 넘기기**: 터미널에서 텍스트를 드래그해 선택한 뒤 `선택 넘기기`를 누르면 다른 칸들에 보낼 검토 요청이 입력창에 채워집니다.
- **세션**: 왼쪽 목록에서 폴더별 세션을 전환합니다. 세션 목록은 다음 실행 때도 유지됩니다.
- **알림**: 보고 있지 않은 세션의 출력이 멈추면(완료 또는 입력 대기) 점 표시와 Windows 알림으로 알려 줍니다.
- **Git 패널**: 브랜치, 변경 파일, 워크트리, 최근 커밋을 보여 줍니다. 파일을 누르면 diff가 열리고, 거기서 바로 리뷰를 요청할 수 있습니다. 읽기 전용이며 저장소를 변경하지 않습니다.

## 설정

설정 파일은 `%APPDATA%\agent-deck\config.json` 입니다. 에이전트 목록은 앱 안의 에이전트 관리 화면에서 바꾸고, 셸을 바꾸려면 앱을 끄고 이 파일의 `shell` 값을 고칩니다.

```json
{
  "shell": "powershell.exe",
  "agents": [
    {
      "id": "claude",
      "name": "Claude",
      "command": "claude",
      "color": "#d98a5f",
      "history": "claude",
      "resumeCommand": "claude --continue"
    }
  ]
}
```

- `history`: 대화 기록을 읽는 방식(`claude`, `codex`, `gemini`, 또는 빈 문자열).
- `resumeCommand`: 가장 최근 대화를 이어 여는 명령. 목록을 읽을 수 없는 CLI(예: Grok의 `grok --continue`)에서도 쓸 수 있습니다.

## 구조

- `src/main.js` — 창, 터미널 프로세스(node-pty), Git 조회, 설정 저장
- `src/history/` — CLI별 로컬 대화 기록 읽기(읽기 전용)
- `src/preload.js` — 화면에 노출하는 API
- `src/renderer/` — 화면(xterm.js)
