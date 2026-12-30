'use strict';

// macOS에서 앱을 새 버전으로 바꿔 끼운다.
// 내려받은 .dmg를 붙여(mount) 그 안의 앱을 지금 앱 자리에 복사하고, 앱을 다시 띄운다.
// 앱이 끝난 뒤에 해야 하는 일이라, 따로 도는 셸 스크립트에 맡긴다.
// 새 앱이 기대한 앱(식별자와 버전)이 아니면 바꾸지 않고, 중간에 실패하면 원래 앱을 되돌려 놓고 다시 띄운다.

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

// 실행 파일 경로(…/Agent Deck.app/Contents/MacOS/Agent Deck)에서 앱 묶음 경로를 얻는다.
// 스스로 바꿀 수 없는 자리면 빈 문자열: .dmg 안에서 바로 실행했거나(/Volumes), macOS가 임시 자리로 옮겨 실행한 경우.
function bundlePath(execPath) {
  const match = /^(\/.+\.app)\/Contents\/MacOS\/[^/]+$/.exec(String(execPath || ''));
  if (!match) return '';
  const bundle = match[1];
  if (bundle.startsWith('/Volumes/') || bundle.includes('/AppTranslocation/')) return '';
  return bundle;
}

// 앱과 앱이 놓인 폴더를 둘 다 쓸 수 있어야 바꿔 끼울 수 있다(관리자만 쓸 수 있는 자리에 설치된 경우는 제외).
function replaceable(bundle) {
  if (!bundle) return false;
  try {
    fs.accessSync(bundle, fs.constants.W_OK);
    fs.accessSync(path.dirname(bundle), fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

const SCRIPT = `#!/bin/sh
# Agent Deck 업데이트: DMG APP PID WORK ID VERSION
DMG="$1"; APP="$2"; PID="$3"; WORK="$4"; WANT_ID="$5"; WANT_VERSION="$6"
exec >"$WORK/install.log" 2>&1
MNT="$WORK/mnt"; NEW="$APP.update-new"; OLD="$APP.update-old"
reopen() { [ -n "$AGENT_DECK_UPDATE_NO_OPEN" ] || open "$APP"; }
fail() {
  echo "FAILED: $1"
  if [ -d "$OLD" ] && [ ! -d "$APP" ]; then mv "$OLD" "$APP"; fi
  rm -rf "$NEW"
  hdiutil detach "$MNT" -quiet -force 2>/dev/null
  reopen
  exit 1
}
# 앱이 끝나기를 기다린다(최대 20초). 그래도 남아 있으면 끝낸다.
# 번호가 1 이하면 건너뛴다: 0이나 음수는 kill에서 프로세스 묶음 전체를 뜻한다.
case "$PID" in ''|*[!0-9]*) PID=0 ;; esac
if [ "$PID" -gt 1 ]; then
  i=0
  while kill -0 "$PID" 2>/dev/null && [ $i -lt 100 ]; do sleep 0.2; i=$((i+1)); done
  if kill -0 "$PID" 2>/dev/null; then kill "$PID" 2>/dev/null; sleep 2; fi
fi
mkdir -p "$MNT" || fail "mkdir"
hdiutil attach "$DMG" -nobrowse -readonly -noautoopen -mountpoint "$MNT" -quiet || fail "attach"
SRC=""
for candidate in "$MNT"/*.app; do
  if [ -d "$candidate" ]; then SRC="$candidate"; break; fi
done
[ -n "$SRC" ] || fail "no app in image"
PLIST="$SRC/Contents/Info.plist"
[ -f "$PLIST" ] || fail "no Info.plist"
GOT_ID=$(/usr/libexec/PlistBuddy -c "Print :CFBundleIdentifier" "$PLIST" 2>/dev/null)
GOT_VERSION=$(/usr/libexec/PlistBuddy -c "Print :CFBundleShortVersionString" "$PLIST" 2>/dev/null)
[ "$GOT_ID" = "$WANT_ID" ] || fail "unexpected app: $GOT_ID"
[ "$GOT_VERSION" = "$WANT_VERSION" ] || fail "unexpected version: $GOT_VERSION"
rm -rf "$NEW" "$OLD"
ditto "$SRC" "$NEW" || fail "copy"
mv "$APP" "$OLD" || fail "move old"
mv "$NEW" "$APP" || fail "move new"
rm -rf "$OLD"
hdiutil detach "$MNT" -quiet -force
echo "DONE $GOT_VERSION"
reopen
`;

// 스크립트를 work 폴더에 쓰고 인자를 돌려준다.
function prepare({ dmg, app, pid, work, id, version }) {
  for (const value of [dmg, app, work]) {
    if (typeof value !== 'string' || !path.isAbsolute(value)) throw new Error('경로가 올바르지 않습니다.');
  }
  if (!/^[A-Za-z0-9.-]{1,100}$/.test(String(id)) || !/^\d+\.\d+\.\d+[A-Za-z0-9.-]*$/.test(String(version))) throw new Error('앱 정보가 올바르지 않습니다.');
  fs.mkdirSync(work, { recursive: true });
  const script = path.join(work, 'install.sh');
  fs.writeFileSync(script, SCRIPT, { mode: 0o700 });
  const appPid = Number.isInteger(pid) && pid > 1 ? pid : 0; // 0이면 스크립트가 기다리지 않는다
  return { script, args: [script, dmg, app, String(appPid), work, String(id), String(version)] };
}

// 앱이 끝난 뒤에도 이어지도록 따로 띄운다.
function start(options) {
  const { args } = prepare(options);
  spawn('/bin/sh', args, { detached: true, stdio: 'ignore' }).unref();
}

module.exports = { bundlePath, prepare, replaceable, start, SCRIPT };
