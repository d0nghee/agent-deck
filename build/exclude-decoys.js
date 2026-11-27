'use strict';
// 설치 파일 빌드 전에 불러온다(npm run dist).
// 일부 보안 프로그램은 낯선 프로그램이 폴더를 훑을 때 가짜 미끼 파일(*.DOCX)을 보여 준다.
// 실제로는 없는 파일이라 지울 수 없고, 압축 프로그램(7za)은 "Duplicate filename on disk"로 실패한다.
// electron-builder에는 압축 제외 옵션이 없어서, 7za로 압축할 때만 제외 인자를 덧붙인다.
const childProcess = require('child_process');
const path = require('path');

const EXCLUDE = '-xr!*.DOCX';

function withExclude(file, args) {
  if (!Array.isArray(args) || args[0] !== 'a') return args;
  if (!/^7za?(\.exe)?$/i.test(path.basename(String(file)))) return args;
  return args.includes(EXCLUDE) ? args : [...args, EXCLUDE];
}

for (const name of ['execFile', 'spawn']) {
  const original = childProcess[name];
  childProcess[name] = function patched(file, args, ...rest) {
    return original.call(this, file, withExclude(file, args), ...rest);
  };
}
