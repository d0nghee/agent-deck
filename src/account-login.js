'use strict';

// 추가 계정의 로그인을 앱 안에서 진행한다.
// CLI의 로그인 명령을 화면 없이 띄우면 CLI가 브라우저를 열고, 사용자가 거기서 로그인을 마치면 명령이 끝난다.
//   Codex:       codex login            (확인: codex login status)
//   Claude Code: claude auth login      (확인: claude auth status --json)
// 로그인 정보는 그 계정의 설정 폴더(CODEX_HOME / CLAUDE_CONFIG_DIR)에 저장된다. 앱은 그 내용을 읽거나 보관하지 않는다.

const { resolveCommand, spawnCli, killTree } = require('./chat/resolve');
const { cliEnv } = require('./env');
const accounts = require('./accounts');

const LOGIN_ARGS = { codex: ['login'], claude: ['auth', 'login'] };
const STATUS_ARGS = { codex: ['login', 'status'], claude: ['auth', 'status', '--json'] };
const TIMEOUT_MS = 10 * 60 * 1000;

function run(resolved, args, env, onLine, timeoutMs, spawn = spawnCli) {
  let proc = null;
  const promise = new Promise((resolve) => {
    proc = spawn(resolved, args, { env });
    let output = '';
    let done = false;
    const finish = (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, output });
    };
    const timer = setTimeout(() => {
      killTree(proc);
      finish(-1);
    }, timeoutMs);
    const feed = (chunk) => {
      const text = String(chunk);
      output = (output + text).slice(-8000);
      for (const line of text.split(/\r?\n/)) {
        if (line.trim() && onLine) onLine(line.trim());
      }
    };
    proc.stdout.on('data', feed);
    proc.stderr.on('data', feed);
    proc.stdin.on('error', () => {});
    proc.stdin.end();
    proc.on('error', () => finish(-1));
    proc.on('exit', (code) => finish(code === null ? -1 : code));
  });
  return { promise, kill: () => proc && killTree(proc) };
}

// 그 계정이 로그인돼 있는지. { loggedIn, label } — label은 화면에 보일 계정 표시(이메일 등, 알 수 있을 때만).
async function status({ shell, agent, spawn }) {
  const args = STATUS_ARGS[agent.history];
  if (!args) return { loggedIn: false, label: '' };
  const resolved = await resolveCommand(shell, agent.command);
  const { code, output } = await run(resolved, args, { ...cliEnv(), ...accounts.envFor(agent) }, null, 30000, spawn).promise;
  if (agent.history === 'claude') {
    try {
      const info = JSON.parse(output.slice(output.indexOf('{')));
      return { loggedIn: Boolean(info.loggedIn), label: typeof info.email === 'string' ? info.email : '' };
    } catch {
      return { loggedIn: false, label: '' };
    }
  }
  return { loggedIn: code === 0 && !/not logged in/i.test(output), label: '' };
}

// 로그인을 시작한다. { promise, cancel } — promise는 { ok, label, detail }.
// onStatus(text): CLI가 내는 안내 가운데 주소가 있으면 알려 준다(브라우저가 자동으로 열리지 않았을 때 쓴다).
function login({ shell, agent, onStatus = () => {}, spawn }) {
  let cancel = () => {};
  let cancelled = false;
  const promise = (async () => {
    const args = LOGIN_ARGS[agent.history];
    if (!args || !agent.home) return { ok: false, detail: '이 에이전트는 앱에서 로그인할 수 없습니다.' };
    const env = { ...cliEnv(), ...accounts.envFor(agent) };
    const resolved = await resolveCommand(shell, agent.command);
    const job = run(
      resolved,
      args,
      env,
      (line) => {
        const url = /https?:\/\/\S+/.exec(line);
        if (url) onStatus(url[0]);
      },
      TIMEOUT_MS,
      spawn,
    );
    cancel = () => {
      cancelled = true;
      job.kill();
    };
    if (cancelled) job.kill();
    const { code, output } = await job.promise;
    if (cancelled) return { ok: false, cancelled: true, detail: '' };
    const now = await status({ shell, agent, spawn });
    if (now.loggedIn) return { ok: true, label: now.label, detail: '' };
    const last = output
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .pop();
    return { ok: false, detail: code === -1 ? '로그인을 끝내지 못했습니다(시간 초과 또는 실행 실패).' : last || '로그인하지 못했습니다.' };
  })();
  return { promise, cancel: () => cancel() };
}

module.exports = { login, status };
