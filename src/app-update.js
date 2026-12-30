'use strict';

// 앱 자체의 새 버전 확인. 공개 저장소의 최신 릴리스를 읽어 지금 버전과 비교한다.
// 새 버전이 있으면 화면이 알려 주고, 사용자가 누르면 설치 파일을 내려받아(download) 설치한 뒤 앱을 다시 시작한다.
// 내려받는 주소는 이 저장소의 릴리스 파일일 때만 받아들인다.

const fs = require('node:fs');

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

// 릴리스에 올라가는 설치 파일 이름. 자동 설치를 하지 않는 운영체제면 빈 문자열.
function installerName(version, platform = process.platform, arch = process.arch) {
  if (platform === 'win32') return `AgentDeck-Setup-${version}.exe`;
  if (platform === 'darwin') return `AgentDeck-${version}-mac-${arch === 'arm64' ? 'arm64' : 'x64'}.dmg`;
  return '';
}

// { ok, current, latest, newer, url, page } — url은 설치 파일(없으면 릴리스 페이지), page는 릴리스 페이지.
// GitHub API는 로그인 없이 쓰면 시간당 횟수 제한에 자주 걸리므로 쓰지 않는다.
// 대신 '최신 릴리스' 주소가 그 릴리스의 태그 주소로 넘겨 주는 것(302)을 읽어 버전을 안다.
async function check(current, fetchImpl = fetch) {
  const repo = feedRepo();
  const result = { ok: false, current, latest: '', newer: false, url: '', page: '' };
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
    const name = installerName(latest);
    if (newer && name) {
      // 설치 파일 이름은 정해져 있다. 그 파일이 실제로 올라가 있으면 바로 받는 주소를 쓴다.
      const installer = `${base}/download/${tag}/${name}`;
      try {
        const probe = await fetchImpl(installer, { ...options, method: 'HEAD', signal: AbortSignal.timeout(10000) });
        if (probe.status === 302 || probe.status === 200) url = installer;
      } catch {
        // 확인하지 못하면 릴리스 페이지를 연다
      }
    }
    return { ok: true, current, latest, newer, url, page: location };
  } catch {
    return result; // 네트워크가 없거나 막혀 있어도 앱 사용에는 지장이 없다
  }
}

// 이 저장소의 릴리스에 올라간 설치 파일 주소인지
function isInstallerUrl(url, platform = process.platform) {
  const extension = platform === 'win32' ? /\.exe$/i : platform === 'darwin' ? /\.dmg$/i : null;
  if (!extension) return false; // 그 밖의 운영체제에서는 릴리스 페이지를 열어 직접 받는다
  return String(url || '').startsWith(`https://github.com/${feedRepo()}/releases/download/`) && extension.test(url);
}

// 다 받은 파일이 설치 파일 모양인지: Windows 실행 파일은 'MZ'로 시작하고, macOS 디스크 이미지는 끝 512바이트가 'koly'로 시작한다.
function looksLikeInstaller(file, platform = process.platform) {
  try {
    const size = fs.statSync(file).size;
    if (size < 1024 * 1024) return false;
    const fd = fs.openSync(file, 'r');
    try {
      const mark = Buffer.alloc(4);
      if (platform === 'darwin') {
        fs.readSync(fd, mark, 0, 4, size - 512);
        return mark.toString('latin1') === 'koly';
      }
      fs.readSync(fd, mark, 0, 2, 0);
      return mark.subarray(0, 2).toString('latin1') === 'MZ';
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

// 설치 파일을 dest에 내려받는다. 다 받은 뒤에야 dest 이름이 되고, 크기와 실행 파일 형식이 맞지 않으면 버린다.
// onProgress(0~100)
async function download(url, dest, onProgress = () => {}, fetchImpl = fetch) {
  if (!isInstallerUrl(url)) throw new Error('받을 수 없는 주소입니다.');
  const response = await fetchImpl(url, { headers: { 'User-Agent': 'agent-deck' }, signal: AbortSignal.timeout(15 * 60 * 1000) });
  if (!response.ok || !response.body) throw new Error(`내려받지 못했습니다 (${response.status}).`);
  const total = Number(response.headers.get('content-length')) || 0;
  const part = `${dest}.part`;
  const file = fs.createWriteStream(part);
  let received = 0;
  let shown = -1;
  try {
    for await (const chunk of response.body) {
      const bytes = Buffer.from(chunk);
      received += bytes.length;
      if (!file.write(bytes)) await new Promise((resolve) => file.once('drain', resolve));
      const percent = total ? Math.floor((received / total) * 100) : 0;
      if (percent !== shown) {
        shown = percent;
        onProgress(percent);
      }
    }
    // 파일이 완전히 닫힌 뒤에 검사하고 이름을 바꾼다(Windows에서는 열려 있는 파일을 지우거나 옮길 수 없다).
    await new Promise((resolve, reject) => {
      file.once('error', reject);
      file.once('close', resolve);
      file.end();
    });
    const complete = received > 1024 * 1024 && (!total || received === total);
    if (!complete || !looksLikeInstaller(part)) throw new Error('내려받은 파일이 올바르지 않습니다.');
    fs.renameSync(part, dest);
    return dest;
  } catch (error) {
    if (!file.closed) {
      await new Promise((resolve) => {
        file.once('close', resolve);
        file.destroy();
      });
    }
    fs.rmSync(part, { force: true });
    throw error;
  }
}

module.exports = { check, download, installerName, isInstallerUrl, isNewer, looksLikeInstaller, parseVersion };
