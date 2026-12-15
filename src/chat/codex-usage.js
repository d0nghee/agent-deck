'use strict';

// Codex의 한도 사용률을 지금 값으로 받아 온다.
// 기록 파일에는 마지막으로 Codex를 쓴 시점의 값만 남아서, 그 뒤 한도가 초기화돼도 예전 값이 보인다.
// app-server에 계정의 한도를 직접 물으면 요청(토큰)을 쓰지 않고 지금 값을 알 수 있다.

const os = require('node:os');
const { resolveCommand, spawnCli, killTree, readJsonLines } = require('./resolve');
const { cliEnv } = require('../env');

const LIMIT_LABELS = { 300: '5시간', 10080: '주간' };
const TIMEOUT_MS = 15000;

function limitsFromSnapshot(snapshot) {
  return [snapshot && snapshot.primary, snapshot && snapshot.secondary]
    .filter((window) => window && typeof window.usedPercent === 'number')
    .map((window) => ({
      label: LIMIT_LABELS[window.windowDurationMins] || `${Math.round((window.windowDurationMins || 0) / 60)}시간`,
      usedPercent: Math.round(window.usedPercent),
      resetsAt: window.resetsAt ? window.resetsAt * 1000 : 0,
    }));
}

// { limits, plan, at } 또는 null
async function probeCodexLimits({ shell, command, extraEnv = {} }) {
  const resolved = await resolveCommand(shell, command);
  return new Promise((resolve) => {
    const proc = spawnCli(resolved, ['app-server'], { cwd: os.homedir(), env: { ...cliEnv(), ...extraEnv } });
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      killTree(proc);
      resolve(result || null);
    };
    const timer = setTimeout(() => finish(null), TIMEOUT_MS);
    const send = (message) => proc.stdin.write(`${JSON.stringify(message)}\n`);
    readJsonLines(proc.stdout, (record) => {
      if (record.id === 0 && record.result) {
        send({ method: 'initialized' });
        send({ method: 'account/rateLimits/read', id: 1 });
      } else if (record.id === 1) {
        const snapshot = record.result && record.result.rateLimits;
        const limits = limitsFromSnapshot(snapshot);
        finish(limits.length ? { limits, plan: (snapshot && snapshot.planType) || '', at: Date.now() } : null);
      }
    });
    proc.stdin.on('error', () => {});
    proc.on('error', () => finish(null));
    proc.on('exit', () => finish(null));
    send({ method: 'initialize', id: 0, params: { clientInfo: { name: 'agent-deck', title: 'Agent Deck', version: '1' } } });
  });
}

module.exports = { probeCodexLimits };
