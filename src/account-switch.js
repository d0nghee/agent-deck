'use strict';

// 계정 전환. CLI가 쓰는 로그인 파일을 계정별로 보관해 두었다가 바꿔 끼운다.
// 설정 폴더는 그대로라서 대화 기록·설정·플러그인은 하나로 유지되고, 터미널에서 직접 쓰는 CLI도 같은 계정을 따른다.
//
//   Codex:       ~/.codex/auth.json
//   Claude Code: ~/.claude/.credentials.json  + ~/.claude.json 의 oauthAccount(계정 표시 정보)
//                macOS는 로그인 정보가 키체인에 있어 아직 지원하지 않는다.
//
// 보관하는 것은 CLI가 만든 로그인 파일의 사본이다. 사용자 폴더 안(앱 설정 폴더의 accounts-saved)에만 두고,
// 다른 곳으로 보내거나 기록(log)에 남기지 않는다. 화면에는 계정 표시(이메일)와 사용량만 보낸다.
//
// 주의: CLI는 쓰는 동안 로그인 파일을 갱신한다(토큰 갱신). 그래서 전환하기 직전에 지금 파일을 다시 보관하고,
// 그 CLI의 칸이 응답 중일 때는 전환하지 않는다(갱신이 바꿔 끼운 파일을 덮어쓰는 일을 막는다).

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function defaultPaths() {
  const home = os.homedir();
  return {
    codex: { cred: path.join(home, '.codex', 'auth.json') },
    claude: process.platform === 'darwin' ? null : { cred: path.join(home, '.claude', '.credentials.json'), state: path.join(home, '.claude.json') },
  };
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

// 중간에 끊겨도 반쯤 쓴 파일이 남지 않게, 옆에 쓴 뒤 이름을 바꾼다.
function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.agentdeck-${process.pid}.tmp`;
  fs.writeFileSync(temp, text, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(temp, file);
}

function createAccountSwitch({ storeDir, paths = defaultPaths(), isBusy = () => false }) {
  const supported = (kind) => Boolean(paths[kind]);
  const fileOf = (kind, id) => path.join(storeDir, kind, `${id}.json`);

  // 지금 로그인된 계정이 누구인지. 로그인돼 있지 않으면 null.
  function current(kind) {
    if (!supported(kind)) return null;
    const cred = readJson(paths[kind].cred);
    if (!cred) return null;
    if (kind === 'codex') {
      let email = '';
      try {
        const claims = JSON.parse(Buffer.from(String(cred.tokens.id_token).split('.')[1], 'base64url').toString('utf8'));
        email = typeof claims.email === 'string' ? claims.email : '';
      } catch {
        email = '';
      }
      const account = cred.tokens && cred.tokens.account_id ? String(cred.tokens.account_id) : '';
      const key = email || account || (cred.OPENAI_API_KEY ? 'api-key' : '');
      return key ? { key, label: email || (cred.OPENAI_API_KEY ? 'API 키' : '계정') } : null;
    }
    const state = readJson(paths.claude.state) || {};
    const account = state.oauthAccount || {};
    const key = account.accountUuid || account.emailAddress || cred.organizationUuid || '';
    return key ? { key: String(key), label: account.emailAddress || '계정', oauthAccount: state.oauthAccount || null } : null;
  }

  const idOf = (key) => crypto.createHash('sha1').update(key).digest('hex').slice(0, 12);

  function saved(kind) {
    let names = [];
    try {
      names = fs.readdirSync(path.join(storeDir, kind)).filter((name) => name.endsWith('.json'));
    } catch {
      names = [];
    }
    return names
      .map((name) => ({ id: name.slice(0, -5), ...(readJson(path.join(storeDir, kind, name)) || {}) }))
      .filter((profile) => profile.key && typeof profile.cred === 'string');
  }

  // 화면에 보낼 목록: 로그인 내용은 빼고 표시와 사용량만.
  function list(kind) {
    if (!supported(kind)) return { supported: false, accounts: [] };
    const now = current(kind);
    const accounts = saved(kind).map((profile) => ({
      id: profile.id,
      label: profile.label,
      active: Boolean(now) && profile.key === now.key,
      saved: true,
      limits: Array.isArray(profile.limits) ? profile.limits : [],
      limitsAt: profile.limitsAt || 0,
    }));
    // 아직 보관하지 않은 지금 계정도 목록에 보인다.
    if (now && !accounts.some((account) => account.active)) {
      accounts.unshift({ id: idOf(now.key), label: now.label, active: true, saved: false, limits: [], limitsAt: 0 });
    }
    return { supported: true, accounts: accounts.sort((a, b) => Number(b.active) - Number(a.active) || a.label.localeCompare(b.label)) };
  }

  // 지금 로그인을 보관한다(이미 보관한 계정이면 최신 내용으로 갱신). limits: 화면이 알고 있는 그 계정의 사용량.
  function saveCurrent(kind, usage) {
    const now = current(kind);
    if (!now) return null;
    const id = idOf(now.key);
    const before = readJson(fileOf(kind, id)) || {};
    const profile = {
      key: now.key,
      label: now.label,
      savedAt: Date.now(),
      cred: fs.readFileSync(paths[kind].cred, 'utf8'),
      oauthAccount: now.oauthAccount || null,
      limits: usage && Array.isArray(usage.limits) ? usage.limits : before.limits || [],
      limitsAt: usage && Array.isArray(usage.limits) ? usage.at || Date.now() : before.limitsAt || 0,
    };
    writeAtomic(fileOf(kind, id), JSON.stringify(profile));
    return id;
  }

  // 보관해 둔 로그인을 지금 로그인 자리에 끼운다.
  function restore(kind, profile) {
    writeAtomic(paths[kind].cred, profile.cred);
    if (kind === 'claude' && profile.oauthAccount) {
      // 계정 표시 정보도 함께 바꾼다. 나머지 설정은 그대로 둔다.
      const state = readJson(paths.claude.state);
      if (state) {
        state.oauthAccount = profile.oauthAccount;
        writeAtomic(paths.claude.state, JSON.stringify(state, null, 2));
      }
    }
  }

  function guard(kind) {
    if (!supported(kind)) throw new Error('이 운영체제에서는 아직 이 CLI의 계정 전환을 지원하지 않습니다.');
    if (isBusy(kind)) throw new Error('응답 중인 칸이 있습니다. 응답이 끝난 뒤에 전환해 주세요.');
  }

  return {
    list,
    saveCurrent(kind, usage) {
      if (!supported(kind)) return list(kind);
      saveCurrent(kind, usage);
      return list(kind);
    },
    // 다른 계정으로 전환한다. usage: 떠나는 계정의 지금 사용량(목록에 남겨 둔다).
    switchTo(kind, id, usage) {
      guard(kind);
      const profile = saved(kind).find((item) => item.id === id);
      if (!profile) throw new Error('보관된 계정을 찾을 수 없습니다.');
      saveCurrent(kind, usage);
      restore(kind, profile);
      return list(kind);
    },
    // 새 계정을 더한다: 지금 로그인을 보관하고 치워 둔 뒤, login()으로 새로 로그인한다.
    // 로그인에 실패하거나 취소하면 원래 로그인으로 되돌린다.
    async add(kind, usage, login) {
      guard(kind);
      const before = current(kind);
      const backup = `${paths[kind].cred}.agentdeck-backup`;
      let moved = false;
      if (before) {
        saveCurrent(kind, usage);
        fs.rmSync(backup, { force: true });
        fs.renameSync(paths[kind].cred, backup);
        moved = true;
      }
      const putBack = () => {
        if (!moved) return;
        fs.rmSync(paths[kind].cred, { force: true });
        fs.renameSync(backup, paths[kind].cred);
        if (kind === 'claude' && before.oauthAccount) restore(kind, { cred: fs.readFileSync(paths[kind].cred, 'utf8'), oauthAccount: before.oauthAccount });
      };
      let result;
      try {
        result = await login();
      } catch (error) {
        putBack();
        throw error;
      }
      const after = result && result.ok ? current(kind) : null;
      if (!after) {
        putBack();
        return { ok: false, cancelled: Boolean(result && result.cancelled), detail: (result && result.detail) || '로그인하지 못했습니다.', ...list(kind) };
      }
      fs.rmSync(backup, { force: true });
      saveCurrent(kind, null);
      return { ok: true, same: Boolean(before) && before.key === after.key, label: after.label, ...list(kind) };
    },
    // 보관해 둔 사본을 지운다(지금 로그인돼 있는 계정에서 로그아웃하지는 않는다).
    remove(kind, id) {
      if (!/^[0-9a-f]{12}$/.test(String(id))) throw new Error('계정을 찾을 수 없습니다.');
      fs.rmSync(fileOf(kind, id), { force: true });
      return list(kind);
    },
  };
}

module.exports = { createAccountSwitch, defaultPaths };
