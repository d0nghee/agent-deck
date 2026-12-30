// 되돌리기 지점: 답변 전후의 작업 폴더를 찍어 두고, 답변이 바꾼 파일을 보여 주거나 그 전으로 되돌린다.
// 사용자의 저장소(.git)는 건드리지 않는다. 스냅샷은 dir 아래의 별도 git 저장소(--git-dir)에 두고,
// 작업 폴더는 --work-tree로만 가리킨다. 그래서 Git 저장소가 아닌 폴더에서도 쓸 수 있다.
const { execFile } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const KEEP = 40; // 루트마다 남겨 두는 항목 수
const MAX_PLAIN_FILES = 20000; // Git 저장소가 아닌 폴더는 파일이 이보다 많으면 찍지 않는다
const SKIP_DIRS = ['node_modules', '.venv', 'venv', '__pycache__'];
const ID = /^[a-z0-9]{6,24}$/;

function createCheckpoints({ dir, gitBin = 'git', snapshotTimeout = 20000, now = () => Date.now() }) {
  const queues = new Map(); // 루트 → 마지막 작업의 Promise (같은 루트의 작업을 한 줄로 세운다)
  const pending = new Map(); // id → { root, shadow, before, meta }
  const cleaned = new Set(); // 이번 실행에서 낡은 ref를 정리한 루트

  function run(args, options = {}) {
    return new Promise((resolve) => {
      const child = execFile(
        gitBin,
        args,
        {
          maxBuffer: 64 * 1024 * 1024,
          windowsHide: true,
          encoding: 'utf8',
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: 'Agent Deck',
            GIT_AUTHOR_EMAIL: 'agent-deck@localhost',
            GIT_COMMITTER_NAME: 'Agent Deck',
            GIT_COMMITTER_EMAIL: 'agent-deck@localhost',
            GIT_TERMINAL_PROMPT: '0',
          },
        },
        (error, stdout, stderr) => resolve({ ok: !error, stdout: stdout || '', stderr: stderr || '' }),
      );
      if (options.input !== undefined) child.stdin.end(options.input);
    });
  }

  // 한 루트의 작업을 순서대로 실행한다. 앞 작업이 실패해도 다음 작업은 돈다.
  function queued(root, job) {
    const key = keyOf(root);
    const next = (queues.get(key) || Promise.resolve()).then(job, job);
    queues.set(
      key,
      next.catch(() => {}),
    );
    return next;
  }

  const keyOf = (root) => (process.platform === 'win32' ? root.toLowerCase() : root);

  // 작업 폴더의 기준 위치: Git 저장소 안이면 저장소의 맨 위, 아니면 그 폴더.
  async function locate(cwd) {
    let real;
    try {
      real = fs.realpathSync.native(cwd);
      if (!fs.statSync(real).isDirectory()) return null;
    } catch {
      return null;
    }
    const top = await run(['-C', real, 'rev-parse', '--show-toplevel']);
    let root = real;
    let repo = false;
    if (top.ok && top.stdout.trim()) {
      try {
        root = fs.realpathSync.native(top.stdout.trim());
        repo = true;
      } catch {
        root = real;
      }
    }
    const hash = crypto.createHash('sha1').update(keyOf(root)).digest('hex').slice(0, 16);
    return { root, repo, shadow: path.join(dir, hash) };
  }

  const git = (place, args, options) => run(['--git-dir', place.shadow, '--work-tree', place.root, '--literal-pathspecs', ...args], options);

  async function ensure(place) {
    if (!fs.existsSync(path.join(place.shadow, 'HEAD'))) {
      fs.mkdirSync(place.shadow, { recursive: true });
      const made = await run(['init', '--quiet', '--bare', place.shadow]);
      if (!made.ok) return false;
      // 줄바꿈과 실행 권한을 건드리지 않는다. 되돌린 파일이 원래 바이트 그대로여야 한다.
      for (const [name, value] of [
        ['core.bare', 'false'],
        ['core.autocrlf', 'false'],
        ['core.safecrlf', 'false'],
        ['core.fileMode', 'false'],
        ['core.longpaths', 'true'],
        ['core.quotepath', 'false'],
        ['gc.auto', '0'],
        ['advice.addEmbeddedRepo', 'false'],
      ]) {
        await run(['--git-dir', place.shadow, 'config', name, value]);
      }
      fs.mkdirSync(path.join(place.shadow, 'info'), { recursive: true });
      fs.writeFileSync(path.join(place.shadow, 'info', 'exclude'), SKIP_DIRS.map((name) => `${name}/`).join('\n') + '\n');
    }
    if (!cleaned.has(place.shadow)) {
      cleaned.add(place.shadow);
      await sweep(place);
    }
    return true;
  }

  // 지난 실행이 턴 도중에 끝나 남은 ref를 지운다(기록에도, 진행 중인 턴에도 없는 것).
  async function sweep(place) {
    const known = new Set(readLog(place).map((entry) => entry.id));
    for (const [id, item] of pending) if (item.shadow === place.shadow) known.add(id);
    const refs = await git(place, ['for-each-ref', '--format=%(refname)', 'refs/deck/']);
    if (!refs.ok) return;
    for (const ref of refs.stdout.split('\n').filter(Boolean)) {
      const id = ref.split('/')[2];
      if (!known.has(id)) await git(place, ['update-ref', '-d', ref]);
    }
  }

  // Git 저장소가 아닌 폴더가 너무 크면(예: 홈 폴더) 찍지 않는다.
  function tooBig(root) {
    let count = 0;
    const stack = [root];
    while (stack.length) {
      let items;
      try {
        items = fs.readdirSync(stack.pop(), { withFileTypes: true });
      } catch {
        continue;
      }
      for (const item of items) {
        if (item.name === '.git' || SKIP_DIRS.includes(item.name)) continue;
        count += 1;
        if (count > MAX_PLAIN_FILES) return true;
        if (item.isDirectory() && !item.isSymbolicLink()) stack.push(path.join(item.parentPath || item.path, item.name));
      }
    }
    return false;
  }

  // 지금의 작업 폴더를 커밋 하나로 찍는다(브랜치는 움직이지 않는다). 실패하면 빈 문자열.
  async function snapshot(place) {
    const added = await git(place, ['add', '--all', '--', '.']);
    if (!added.ok) return '';
    const tree = await git(place, ['write-tree']);
    if (!tree.ok) return '';
    const commit = await git(place, ['commit-tree', tree.stdout.trim(), '-m', 'checkpoint']);
    return commit.ok ? commit.stdout.trim() : '';
  }

  const logFile = (place) => path.join(place.shadow, 'deck-log.json');

  function readLog(place) {
    try {
      const raw = JSON.parse(fs.readFileSync(logFile(place), 'utf8'));
      return Array.isArray(raw.entries) ? raw.entries.filter(validEntry) : [];
    } catch {
      return [];
    }
  }

  function validEntry(entry) {
    return (
      entry &&
      typeof entry.id === 'string' &&
      ID.test(entry.id) &&
      /^[0-9a-f]{40,64}$/.test(entry.before || '') &&
      /^[0-9a-f]{40,64}$/.test(entry.after || '') &&
      Array.isArray(entry.files)
    );
  }

  function writeLog(place, entries) {
    const file = logFile(place);
    const temp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify({ entries }));
    fs.renameSync(temp, file);
  }

  // before → after 사이에 바뀐 파일 목록 [{ path, status: A|M|D, add, del }]
  async function changes(place, before, after) {
    const [names, stats] = await Promise.all([
      git(place, ['diff', '--no-renames', '--name-status', '-z', before, after]),
      git(place, ['diff', '--no-renames', '--numstat', '-z', before, after]),
    ]);
    if (!names.ok || !stats.ok) return null;
    const counts = new Map();
    for (const record of stats.stdout.split('\0').filter(Boolean)) {
      const [add, del, ...rest] = record.split('\t');
      counts.set(rest.join('\t'), { add: Number(add) || 0, del: Number(del) || 0 });
    }
    const parts = names.stdout.split('\0').filter(Boolean);
    const files = [];
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const status = parts[i][0] === 'A' ? 'A' : parts[i][0] === 'D' ? 'D' : 'M';
      const count = counts.get(parts[i + 1]) || { add: 0, del: 0 };
      files.push({ path: parts[i + 1], status, add: count.add, del: count.del });
    }
    return files;
  }

  async function record(place, entry) {
    const entries = readLog(place);
    entries.push(entry);
    const dropped = entries.splice(0, Math.max(0, entries.length - KEEP));
    writeLog(place, entries);
    for (const old of dropped) await dropRefs(place, old.id);
    if (dropped.length) await git(place, ['gc', '--quiet', '--prune=now']);
  }

  async function dropRefs(place, id) {
    await git(place, ['update-ref', '-d', `refs/deck/${id}/before`]);
    await git(place, ['update-ref', '-d', `refs/deck/${id}/after`]);
  }

  const newId = () => crypto.randomBytes(6).toString('hex');
  const clip = (value, size) => String(value || '').replace(/\s+/g, ' ').trim().slice(0, size);

  // 턴이 시작되기 전에 부른다. 돌려준 id를 턴이 끝났을 때 end에 넘긴다. 찍지 못했으면 null.
  // 자리를 찾는 중인 begin. 그 사이 들어온 되돌리기 요청은 이것이 끝난 뒤에 진행 중인지 판단한다.
  const arriving = new Set();
  const settled = () => Promise.allSettled([...arriving]);

  async function begin(cwd, meta = {}) {
    const locating = locate(cwd);
    arriving.add(locating);
    let place;
    try {
      place = await locating;
    } finally {
      arriving.delete(locating);
    }
    if (!place) return null;
    const id = newId();
    // 줄을 서기 전에 올려 둔다: 이 턴이 기다리는 동안 들어온 되돌리기 요청도 거절돼야 한다.
    pending.set(id, { root: place.root, shadow: place.shadow, before: '', meta });
    let late = false;
    const work = queued(place.root, async () => {
      if (!place.repo && tooBig(place.root)) return false;
      if (!(await ensure(place))) return false;
      const before = await snapshot(place);
      if (!before || late || !pending.has(id)) return false;
      await git(place, ['update-ref', `refs/deck/${id}/before`, before]);
      pending.get(id).before = before;
      return true;
    }).catch(() => false);
    let timer;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve('late'), snapshotTimeout);
    });
    const result = await Promise.race([work, timeout]);
    clearTimeout(timer);
    if (result === true) return id;
    // 너무 오래 걸리면 턴을 기다리게 하지 않는다. 늦게 끝난 스냅샷은 에이전트의 변경이 섞였을 수 있어 버린다.
    late = true;
    pending.delete(id);
    return null;
  }

  // 턴이 끝났을 때 부른다. 바뀐 파일이 있으면 기록하고 항목을 돌려준다. 없으면 null.
  // extra.conversationId: 턴이 끝난 시점의 대화 ID(화면에서 대화 이름을 찾는 데 쓴다).
  async function end(id, extra = {}) {
    const item = pending.get(id);
    if (!item || !item.before) {
      pending.delete(id);
      return null;
    }
    const place = { root: item.root, shadow: item.shadow };
    return queued(item.root, async () => {
      try {
        const after = await snapshot(place);
        const files = after ? await changes(place, item.before, after) : null;
        if (!files || !files.length) {
          await dropRefs(place, id);
          return null;
        }
        await git(place, ['update-ref', `refs/deck/${id}/after`, after]);
        const entry = {
          id,
          kind: 'turn',
          at: now(),
          paneId: clip(item.meta.paneId, 40),
          agentId: clip(item.meta.agentId, 40),
          title: clip(item.meta.title, 120),
          conversationId: clip(extra.conversationId, 80),
          before: item.before,
          after,
          files,
        };
        await record(place, entry);
        return publicEntry(entry);
      } finally {
        pending.delete(id);
      }
    }).catch(() => null);
  }

  // 턴을 기록 없이 접는다(칸이 닫혔을 때 등).
  async function discard(id) {
    const item = pending.get(id);
    pending.delete(id);
    if (item && item.before) await queued(item.root, () => dropRefs({ root: item.root, shadow: item.shadow }, id)).catch(() => {});
  }

  const publicEntry = ({ id, kind, at, paneId, agentId, title, conversationId, files }) => ({ id, kind, at, paneId, agentId, title, conversationId: conversationId || '', files });

  // 이 폴더의 기록(최근 것이 먼저).
  async function list(cwd) {
    const place = await locate(cwd);
    if (!place) return [];
    return readLog(place).map(publicEntry).reverse();
  }

  async function find(cwd, id) {
    if (typeof id !== 'string' || !ID.test(id)) return null;
    const place = await locate(cwd);
    if (!place) return null;
    const entry = readLog(place).find((item) => item.id === id);
    return entry ? { place, entry } : null;
  }

  // 그 답변이 한 파일에 한 변경(diff 글).
  async function diff(cwd, id, file) {
    const found = await find(cwd, id);
    if (!found || !found.entry.files.some((item) => item.path === file)) return '';
    const result = await git(found.place, ['diff', '--no-renames', found.entry.before, found.entry.after, '--', file]);
    return result.ok ? result.stdout : '';
  }

  const busyIn = (place) => [...pending.values()].some((item) => item.shadow === place.shadow);

  // 루트 안의 파일 경로인지 확인하고 절대 경로를 돌려준다(아니면 빈 문자열).
  function inside(root, relative) {
    const full = path.resolve(root, relative);
    const rel = path.relative(root, full);
    return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? full : '';
  }

  // 지금 상태에서 그 답변 전으로 되돌리면 바뀔 파일들.
  async function preview(cwd, id) {
    const found = await find(cwd, id);
    if (!found) return { error: '되돌리기 지점을 찾지 못했습니다.' };
    await settled();
    if (busyIn(found.place)) return { error: '응답이 진행 중입니다.' };
    return queued(found.place.root, async () => {
      const current = await snapshot(found.place);
      const files = current ? await changes(found.place, current, found.entry.before) : null;
      return files ? { files } : { error: '작업 폴더를 읽지 못했습니다.' };
    }).catch(() => ({ error: '작업 폴더를 읽지 못했습니다.' }));
  }

  // 작업 폴더의 파일을 그 답변 전 상태로 되돌린다. 되돌리기도 항목으로 남아 다시 되돌릴 수 있다.
  async function restore(cwd, id) {
    const found = await find(cwd, id);
    if (!found) return { error: '되돌리기 지점을 찾지 못했습니다.' };
    const { place, entry } = found;
    await settled();
    if (busyIn(place)) return { error: '응답이 진행 중입니다.' };
    return queued(place.root, async () => {
      if (busyIn(place)) return { error: '응답이 진행 중입니다.' };
      const current = await snapshot(place);
      if (!current) return { error: '작업 폴더를 읽지 못했습니다.' };
      // 방향: 지금(current) → 목표(entry.before). A는 목표에만 있는 파일(되살린다), D는 지금만 있는 파일(지운다).
      const files = await changes(place, current, entry.before);
      if (!files) return { error: '변경 내용을 계산하지 못했습니다.' };
      if (!files.length) return { files: [] };
      const undoId = newId();
      let failed = false;
      await git(place, ['update-ref', `refs/deck/${undoId}/before`, current]);
      const bring = files.filter((file) => file.status !== 'D' && inside(place.root, file.path)).map((file) => file.path);
      if (bring.length) {
        const out = await git(place, ['checkout', '--quiet', '--force', entry.before, '--pathspec-from-file=-', '--pathspec-file-nul'], {
          input: bring.join('\0'),
        });
        // 일부만 바뀌었을 수 있다(열려 있는 파일 등). 아래에서 실제로 바뀐 만큼을 기록해 다시 되돌릴 수 있게 한다.
        if (!out.ok) failed = true;
      }
      for (const file of files.filter((item) => item.status === 'D')) {
        const full = inside(place.root, file.path);
        if (!full) continue;
        try {
          fs.rmSync(full, { force: true });
          // 비게 된 폴더는 정리한다(루트까지는 올라가지 않는다).
          for (let folder = path.dirname(full); inside(place.root, path.relative(place.root, folder)); folder = path.dirname(folder)) {
            if (fs.readdirSync(folder).length) break;
            fs.rmdirSync(folder);
          }
        } catch {
          // 지우지 못한 파일은 아래에서 다시 찍을 때 변경으로 남는다
        }
      }
      const after = await snapshot(place);
      const done = after ? await changes(place, current, after) : null;
      if (!after || !done || !done.length) {
        await dropRefs(place, undoId);
        return failed ? { error: '파일을 되돌리지 못했습니다.' } : { files: [] };
      }
      await git(place, ['update-ref', `refs/deck/${undoId}/after`, after]);
      const made = { id: undoId, kind: 'restore', at: now(), paneId: '', agentId: '', title: clip(entry.title, 120), before: current, after, files: done };
      await record(place, made);
      if (failed || done.length !== files.length) return { error: '일부 파일을 되돌리지 못했습니다.', files: done, entry: publicEntry(made) };
      return { files: done, entry: publicEntry(made) };
    }).catch(() => ({ error: '파일을 되돌리지 못했습니다.' }));
  }

  return { begin, end, discard, list, diff, preview, restore };
}

module.exports = { createCheckpoints };
