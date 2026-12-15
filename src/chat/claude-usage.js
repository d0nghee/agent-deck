'use strict';

// Claude의 한도 사용률. Claude Code는 이 값을 파일에 남기지 않고 응답을 받을 때만 알려 주므로,
// 아직 값이 없을 때는 가장 작은 요청을 한 번 보내 받아 온다(가장 가벼운 모델, 한 턴, 기록은 바로 지움).

const fs = require('node:fs');
const { resolveCommand, spawnCli, killTree, readJsonLines } = require('./resolve');
const { cliEnv } = require('../env');

const WINDOW_LABELS = { five_hour: '5시간', seven_day: '주간', seven_day_opus: '주간(Opus)', seven_day_sonnet: '주간(Sonnet)' };

// 응답 스트림의 rate_limit_event에서 한도별 사용률을 뽑는다.
function limitsFromEvent(info) {
  const windows = (info && info.unifiedWindows) || {};
  return Object.entries(windows).map(([key, window]) => ({
    label: WINDOW_LABELS[key] || key,
    usedPercent: Math.round((Number(window.utilization) || 0) * 100),
    resetsAt: window.resetsAt ? window.resetsAt * 1000 : 0,
  }));
}

// { limits, at } 또는 null. cwd는 이 요청만을 위한 폴더(대화 목록에 섞이지 않게).
async function probeClaudeLimits({ shell, command, cwd, removeSession, extraEnv = {} }) {
  const resolved = await resolveCommand(shell, command);
  fs.mkdirSync(cwd, { recursive: true });
  return new Promise((resolve) => {
    const args = ['-p', '--output-format', 'stream-json', '--verbose', '--model', 'haiku', '--max-turns', '1'];
    const proc = spawnCli(resolved, args, { cwd, env: { ...cliEnv(), ...extraEnv } });
    let limits = null;
    let sessionId = null;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      killTree(proc);
      // 확인용 요청이 대화 기록으로 남지 않게 지운다.
      if (sessionId) setTimeout(() => removeSession(sessionId), 2000);
      resolve(limits && limits.length ? { limits, plan: '', at: Date.now() } : null);
    };
    const timer = setTimeout(finish, 60000);
    readJsonLines(proc.stdout, (record) => {
      if (record.session_id) sessionId = record.session_id;
      if (record.type === 'rate_limit_event') limits = limitsFromEvent(record.rate_limit_info);
      if (record.type === 'result') finish();
    });
    proc.stdin.on('error', () => {});
    proc.on('error', finish);
    proc.on('exit', finish);
    proc.stdin.end('ok');
  });
}

module.exports = { limitsFromEvent, probeClaudeLimits };
