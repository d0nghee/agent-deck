// 앱이 뜨고 기본 동작이 되는지 확인하는 짧은 시험(운영체제 공통).
//   node build/smoke.mjs
// 새 설정 폴더로 앱을 띄우고, 화면이 그려졌는지와 셸 칸에서 명령이 실행되는지를 본다.
// CI(특히 macOS처럼 직접 확인할 수 없는 환경)에서 쓴다. CLI 에이전트는 설치돼 있지 않아도 된다.

import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const electron = require('electron'); // 실행 파일 경로
const port = 9400 + Math.floor(Math.random() * 400);
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-smoke-'));
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 명령이 없는 에이전트(빈 셸)를 하나 넣어 둔다. CLI가 설치돼 있지 않아도 터미널 칸을 시험할 수 있다.
fs.writeFileSync(
  path.join(userData, 'config.json'),
  JSON.stringify({ agents: [{ id: 'sh', name: 'Shell', command: '', color: '#8b949e' }], panes: [], autoUpdate: false }),
);

const app = spawn(electron, [root, `--remote-debugging-port=${port}`, `--user-data-dir=${userData}`], { stdio: 'inherit' });
let exited = false;
app.on('exit', () => {
  exited = true;
});

function finish(code, message) {
  console.log(message);
  try {
    app.kill();
  } catch {
    // 이미 끝남
  }
  setTimeout(() => {
    fs.rmSync(userData, { recursive: true, force: true });
    process.exit(code);
  }, 500);
}

async function pageSocket() {
  for (let i = 0; i < 120; i += 1) {
    if (exited) throw new Error('앱이 바로 끝났습니다.');
    try {
      const pages = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      const page = pages.find((item) => item.type === 'page' && item.webSocketDebuggerUrl);
      if (page) return page.webSocketDebuggerUrl;
    } catch {
      // 아직 뜨는 중
    }
    await wait(500);
  }
  throw new Error('앱 화면에 연결하지 못했습니다.');
}

function connect(url) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    let id = 0;
    const pending = new Map();
    socket.addEventListener('open', () =>
      resolve({
        evaluate(expression) {
          id += 1;
          const request = id;
          socket.send(JSON.stringify({ id: request, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
          return new Promise((done, fail) => pending.set(request, { done, fail }));
        },
      }),
    );
    socket.addEventListener('error', () => reject(new Error('화면 연결 오류')));
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      const waiting = pending.get(message.id);
      if (!waiting) return;
      pending.delete(message.id);
      const details = message.result && message.result.exceptionDetails;
      if (message.error || details) waiting.fail(new Error(JSON.stringify(message.error || details).slice(0, 600)));
      else waiting.done(message.result.result.value);
    });
  });
}

const CHECK = `(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  // 시작 처리(설정 읽기, 목록 그리기)가 끝날 때까지 기다린다.
  for (let i = 0; i < 240 && !(typeof state === 'object' && state.config && document.querySelector('#agent-list .agent-group')); i += 1) await wait(500);
  const out = { agents: state.config.agents.map((a) => a.id), shell: state.config.shell, groups: document.querySelectorAll('#agent-list .agent-group').length };
  const shellAgent = state.config.agents.find((a) => !a.command);
  out.shellAgent = shellAgent ? shellAgent.id : null;
  if (!shellAgent) return out;
  const before = state.config.panes.length;
  const result = await deck.addPane({ agentId: shellAgent.id, cwd: ${JSON.stringify(os.tmpdir())} });
  applyConfig(result.config);
  out.paneAdded = state.config.panes.length === before + 1;
  const pane = state.panes.get(result.paneId);
  const text = () => {
    const buffer = pane.term.buffer.active;
    let all = '';
    for (let i = 0; i < buffer.length; i += 1) all += buffer.getLine(i).translateToString(true) + '\\n';
    return all;
  };
  // 셸이 뜰 시간을 준 뒤 계산이 들어간 명령을 보낸다(입력한 글자와 결과를 구분하려고).
  for (let i = 0; i < 40 && !text().trim(); i += 1) await wait(500);
  deck.writePty({ paneId: result.paneId, data: 'echo AD_SMOKE_$((40+2))\\r' });
  for (let i = 0; i < 40 && !text().includes('AD_SMOKE_42'); i += 1) await wait(500);
  out.shellRan = text().includes('AD_SMOKE_42');
  out.tail = text().trim().split('\\n').slice(-6).join(' | ').slice(-400);
  out.menubar = getComputedStyle(document.querySelector('#menubar')).paddingLeft;
  return out;
})()`;

// 앱이 뜨는 도중 화면이 한 번 다시 만들어지면 실행 중이던 확인이 끊긴다("Execution context was destroyed").
// 화면이 자리 잡은 뒤 다시 붙어 처음부터 확인한다.
async function check() {
  let last;
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    try {
      const page = await connect(await pageSocket());
      return await page.evaluate(CHECK);
    } catch (error) {
      last = error;
      if (exited || !/context was destroyed|Cannot find context|화면 연결 오류|Target closed/i.test(error.message)) throw error;
      console.log(`화면이 다시 만들어져 다시 확인합니다 (${attempt}번째): ${error.message.slice(0, 120)}`);
      await wait(2000);
    }
  }
  throw last;
}

try {
  const out = await check();
  console.log(JSON.stringify(out, null, 1));
  const ok = out.groups > 0 && out.paneAdded && out.shellRan;
  finish(ok ? 0 : 1, ok ? 'SMOKE OK' : 'SMOKE FAILED');
} catch (error) {
  finish(1, `SMOKE FAILED: ${error.message}`);
}
