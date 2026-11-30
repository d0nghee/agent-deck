'use strict';

// 앱 자체의 새 버전 확인. 공개 저장소의 최신 릴리스를 읽어 지금 버전과 비교한다.
// 내려받거나 실행하지는 않는다. 새 버전이 있으면 화면이 알려 주고, 사용자가 누르면 브라우저로 받는 곳을 연다.

const DEFAULT_REPO = 'd0nghee/agent-deck';
const REPO_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;

// 확인할 저장소. 시험할 때만 환경 변수로 바꾼다(형식이 맞지 않으면 무시).
function feedRepo() {
  const override = process.env.AGENT_DECK_UPDATE_REPO || '';
  return REPO_PATTERN.test(override) ? override : DEFAULT_REPO;
}

// 'v1.2.3' → [1, 2, 3]. 읽을 수 없으면 null.
function parseVersion(text) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(text || '').trim());
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

function isNewer(latest, current) {
  const a = parseVersion(latest);
  const b = parseVersion(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return false;
}

// { ok, current, latest, newer, url } — url은 설치 파일(없으면 릴리스 페이지).
// GitHub API는 로그인 없이 쓰면 시간당 횟수 제한에 자주 걸리므로 쓰지 않는다.
// 대신 '최신 릴리스' 주소가 그 릴리스의 태그 주소로 넘겨 주는 것(302)을 읽어 버전을 안다.
async function check(current, fetchImpl = fetch) {
  const repo = feedRepo();
  const result = { ok: false, current, latest: '', newer: false, url: '' };
  const base = `https://github.com/${repo}/releases`;
  const options = { redirect: 'manual', headers: { 'User-Agent': 'agent-deck' } };
  try {
    const response = await fetchImpl(`${base}/latest`, { ...options, signal: AbortSignal.timeout(10000) });
    const location = String(response.headers.get('location') || '');
    const prefix = `${base}/tag/`;
    const tag = location.startsWith(prefix) ? location.slice(prefix.length) : '';
    // 릴리스가 없거나 저장소를 볼 수 없으면 태그 주소로 넘어가지 않는다.
    if (!/^v?\d+\.\d+\.\d+[A-Za-z0-9.-]*$/.test(tag)) return result;
    const latest = tag.replace(/^v/, '');
    const newer = isNewer(latest, current);
    let url = location;
    if (newer) {
      // 설치 파일 이름은 정해져 있다. 그 파일이 실제로 올라가 있으면 바로 받는 주소를 쓴다.
      const installer = `${base}/download/${tag}/AgentDeck-Setup-${latest}.exe`;
      try {
        const probe = await fetchImpl(installer, { ...options, method: 'HEAD', signal: AbortSignal.timeout(10000) });
        if (probe.status === 302 || probe.status === 200) url = installer;
      } catch {
        // 확인하지 못하면 릴리스 페이지를 연다
      }
    }
    return { ok: true, current, latest, newer, url };
  } catch {
    return result; // 네트워크가 없거나 막혀 있어도 앱 사용에는 지장이 없다
  }
}

module.exports = { check, isNewer, parseVersion };
