'use strict';

// CLI에 넘길 환경 변수를 만든다.
// 이 앱이 다른 Claude Code 세션 안에서 실행된 경우(예: Claude에게 `npm start`를 시킨 경우),
// 그 세션에만 해당하는 변수(세션 ID, 호스트 연결 정보 등)가 딸려 온다. 그대로 넘기면 새로 띄운 CLI가
// 바깥 세션의 대화를 이어 열려 하거나 바깥 세션의 설정으로 동작하므로 걸러 낸다.

const SESSION_SCOPED = [/^CLAUDECODE$/, /^CLAUDE_PID$/, /^CLAUDE_CODE_/, /^CLAUDE_AGENT_SDK_/, /^CLAUDE_PREVIEW_/];

function cliEnv() {
  const env = { ...process.env };
  const insideSession = Boolean(env.CLAUDECODE || env.CLAUDE_CODE_SESSION_ID || env.CLAUDE_CODE_ENTRYPOINT);
  if (!insideSession) return env;
  for (const key of Object.keys(env)) {
    if (SESSION_SCOPED.some((pattern) => pattern.test(key))) delete env[key];
  }
  // 바깥 세션이 지정한 API 주소도 그 세션 전용이다.
  delete env.ANTHROPIC_BASE_URL;
  return env;
}

module.exports = { cliEnv };
