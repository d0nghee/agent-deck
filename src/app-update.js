'use strict';

// 앱 자체의 새 버전 확인. 설치 파일만 올려 두는 공개 저장소의 최신 릴리스를 읽어 지금 버전과 비교한다.
// 내려받거나 실행하지는 않는다. 새 버전이 있으면 화면이 알려 주고, 사용자가 누르면 브라우저로 받는 곳을 연다.

const DEFAULT_REPO = 'd0nghee/agent-deck-releases';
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

// { ok, current, latest, newer, url } — url은 설치 파일(없으면 릴리스 페이지). 그 저장소의 주소가 아니면 비운다.
async function check(current, fetchImpl = fetch) {
  const repo = feedRepo();
  const result = { ok: false, current, latest: '', newer: false, url: '' };
  try {
    const response = await fetchImpl(`https://api.github.com/repos/${repo}/releases/latest`, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'agent-deck' },
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) return result;
    const release = await response.json();
    const latest = String(release.tag_name || '').replace(/^v/, '');
    if (!parseVersion(latest)) return result;
    const prefix = `https://github.com/${repo}/`;
    const installer = (Array.isArray(release.assets) ? release.assets : []).find(
      (asset) => asset && /\.exe$/i.test(String(asset.name || '')) && String(asset.browser_download_url || '').startsWith(prefix),
    );
    const page = String(release.html_url || '').startsWith(prefix) ? release.html_url : `${prefix}releases/latest`;
    return { ok: true, current, latest, newer: isNewer(latest, current), url: installer ? installer.browser_download_url : page };
  } catch {
    return result; // 네트워크가 없거나 막혀 있어도 앱 사용에는 지장이 없다
  }
}

module.exports = { check, isNewer, parseVersion };
