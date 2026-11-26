# Agent Deck

Claude Code와 Codex CLI를 한 창에서 나란히 쓰는 Windows 데스크톱 앱입니다.

## 실행

Node.js 20 이상, 그리고 `claude`와 `codex` CLI가 PowerShell에서 실행 가능해야 합니다.

```powershell
npm install
npm start
```

## 기능

- **분할 터미널**: 프로젝트 폴더마다 Claude Code와 Codex가 좌우로 실행됩니다. 가운데 선을 끌어 비율을 바꿉니다.
- **입력창**: 프롬프트를 Claude, Codex, 또는 둘 다에 보냅니다. Enter 전송, Shift+Enter 줄바꿈. 터미널에 직접 입력해도 됩니다.
- **결과 넘기기**: 터미널에서 텍스트를 드래그해 선택한 뒤 `선택 → Codex`(또는 `→ Claude`)를 누르면 검토 요청이 입력창에 채워집니다.
- **세션**: 왼쪽 목록에서 폴더별 세션을 전환합니다. 세션 목록은 다음 실행 때도 유지됩니다.
- **알림**: 보고 있지 않은 세션의 출력이 멈추면(완료 또는 입력 대기) 점 표시와 Windows 알림으로 알려 줍니다.
- **Git 패널**: 브랜치, 변경 파일, 워크트리, 최근 커밋을 보여 줍니다. 파일을 누르면 diff가 열리고, 거기서 바로 리뷰를 요청할 수 있습니다. 읽기 전용이며 저장소를 변경하지 않습니다.

## 설정

설정 파일은 `%APPDATA%\agent-deck\config.json` 입니다. 실행 명령을 바꾸려면 앱을 끄고 이 파일을 고칩니다.

```json
{
  "shell": "powershell.exe",
  "commands": { "claude": "claude", "codex": "codex" }
}
```

## 구조

- `src/main.js` — 창, 터미널 프로세스(node-pty), Git 조회, 설정 저장
- `src/preload.js` — 화면에 노출하는 API
- `src/renderer/` — 화면(xterm.js)
