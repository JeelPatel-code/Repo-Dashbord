// Multi-Workspace Repo Dashboard — local server (no npm dependencies)
// Run: node server.js   then open http://localhost:4545
'use strict';

const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const tls = require('tls');
const { execFile, spawn, spawnSync } = require('child_process');
const store = require('./store');
const jira = require('./jira');
const gitlab = require('./gitlab');
const appConfig = require('./app-config');
const envConfig = require('./env-config');
const pythonProject = require('./python-project');

const PORT = Number(process.env.PORT) || 4545;
const HOST = '127.0.0.1';
const ROOT = __dirname;
const DESKTOP = !!process.env.RD_DESKTOP; // running inside the desktop app
const SERVER_STARTED = Date.now();
const PUBLIC_DIR = path.join(ROOT, 'public');
const CONFIG_PATH = store.dataFile('config.json');

// Trust the Windows certificate store as well (antivirus HTTPS scanning / company CA), where Node can do that.
if (typeof tls.setDefaultCACertificates === 'function') {
  try { tls.setDefaultCACertificates([...tls.getCACertificates('default'), ...tls.getCACertificates('system')]); }
  catch (e) { console.log('  (could not load the Windows certificates: ' + e.message + ')'); }
}

// ---------------------------------------------------------------- config
const DEFAULT_CONFIG = {
  workspaces: [
    { id: 'ws-portals-1', name: 'portals-1', group: 'Brain Payroll', path: 'D:\\brain-payroll-all-portals' },
    { id: 'ws-portals-2', name: 'portals-2', group: 'Brain Payroll', path: 'D:\\brain-payroll-all-portals-2' },
    { id: 'ws-portals-3', name: 'portals-3', group: 'Brain Payroll', path: 'D:\\brain-payroll-all-portals-3' },
  ],
  visible: ['ws-portals-1', 'ws-portals-2', 'ws-portals-3'],
  agents: { claude: { command: '' }, codex: { command: '' }, cursor: { command: '' } },
  jiraBaseUrl: '',
  jiraDashboards: ['10869'],
  automations: [],
  commitModel: 'haiku', // model for ✨ AI commit message ('' = CLI default)
  hubUrl: 'http://192.168.6.122:8080', // RunnerHub (Factory tab)
  hubTokenFile: 'C:\\fjsecrets\\hub_token.txt', // read on the server only, never sent to the browser
  editor: 'code',
};

function loadConfig() {
  // A damaged config.json is copied aside by loadJson before the defaults replace it.
  const c = store.loadJson(CONFIG_PATH, null);
  if (c && typeof c === 'object') {
    return {
      ...DEFAULT_CONFIG,
      ...c,
      workspaces: Array.isArray(c.workspaces) ? c.workspaces : [],
      visible: Array.isArray(c.visible) ? c.visible : [],
      agents: { ...DEFAULT_CONFIG.agents, ...(c.agents || {}) },
    };
  }
  const d = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  saveConfig(d);
  return d;
}
function saveConfig(c) {
  store.writeJson(CONFIG_PATH, c);
}
let config = loadConfig();

const norm = (p) => path.resolve(p).toLowerCase();
function getWs(id) {
  const ws = config.workspaces.find((w) => w.id === id);
  if (!ws) throw httpError(404, 'Workspace not found');
  return ws;
}
// Resolve a repo dir inside a workspace and refuse anything that escapes it.
function repoDir(ws, rel) {
  const base = path.resolve(ws.path);
  const dir = path.resolve(base, rel || '.');
  if (dir !== base && !norm(dir).startsWith(norm(base) + path.sep)) throw httpError(400, 'Path outside workspace');
  return dir;
}
function fileInRepo(dir, rel) {
  const f = path.resolve(dir, rel);
  if (!norm(f).startsWith(norm(dir) + path.sep)) throw httpError(400, 'File outside repo');
  return f;
}
function httpError(status, msg) {
  const e = new Error(msg);
  e.status = status;
  return e;
}
const exists = (p) => fsp.access(p).then(() => true, () => false);

// ---------------------------------------------------------------- light-weight git helpers
// Starting a process on Windows is slow (and antivirus scans each one), so the status screens:
//   • run at most GIT_PARALLEL git processes at the same time (the rest wait in a queue),
//   • read HEAD / refs / .gitmodules straight from the .git folder instead of starting git,
//   • cache anything that only changes when a commit changes.
const GIT_PARALLEL = 6;
let gitRunning = 0;
const gitWaiting = [];
function gitQ(cwd, args, timeout) {
  return new Promise((resolve) => {
    const queuedAt = Date.now();
    const start = () => {
      gitRunning++;
      const t0 = Date.now();
      git(cwd, args, timeout).then((r) => {
        if (process.env.RD_DEBUG) console.log(`[git] wait ${t0 - queuedAt}ms run ${Date.now() - t0}ms  ${path.basename(cwd)}: ${args.slice(0, 2).join(" ")}`);
        gitRunning--;
        const next = gitWaiting.shift();
        if (next) next();
        resolve(r);
      });
    };
    if (gitRunning < GIT_PARALLEL) start(); else gitWaiting.push(start);
  });
}
async function gitDirOf(dir) {
  const g = path.join(dir, '.git');
  const st = await fsp.stat(g).catch(() => null);
  if (!st) return null;
  if (st.isDirectory()) return g;
  const m = (await fsp.readFile(g, 'utf8').catch(() => '')).match(/gitdir:\s*(.+)/);
  return m ? path.resolve(dir, m[1].trim()) : null;
}
async function readRef(gitdir, ref) {
  if (!gitdir) return null;
  // A "git worktree" folder keeps its branches in the main repo's .git folder (named in "commondir").
  const common = (await fsp.readFile(path.join(gitdir, 'commondir'), 'utf8').catch(() => '')).trim();
  const dirs = common ? [gitdir, path.resolve(gitdir, common)] : [gitdir];
  for (const d of dirs) {
    const loose = await fsp.readFile(path.join(d, ref), 'utf8').catch(() => null);
    if (loose && /^[0-9a-f]{40}/.test(loose.trim())) return loose.trim().slice(0, 40);
    const packed = await fsp.readFile(path.join(d, 'packed-refs'), 'utf8').catch(() => '');
    const line = packed.split('\n').map((l) => l.trim()).find((l) => l.endsWith(' ' + ref));
    if (line) return line.slice(0, 40);
  }
  return null;
}
// { sha, branch } of HEAD without starting git (branch is null when detached).
async function readHead(dir) {
  const gd = await gitDirOf(dir);
  if (!gd) return { sha: null, branch: null, gitdir: null };
  const head = (await fsp.readFile(path.join(gd, 'HEAD'), 'utf8').catch(() => '')).trim();
  if (/^[0-9a-f]{40}$/.test(head)) return { sha: head, branch: null, gitdir: gd };
  const m = head.match(/^ref:\s*(.+)$/);
  return { sha: m ? await readRef(gd, m[1]) : null, branch: m ? m[1].replace(/^refs\/heads\//, '') : null, gitdir: gd };
}

// ---------------------------------------------------------------- git
function git(cwd, args, timeout = 60000) {
  return new Promise((resolve) => {
    execFile(
      'git',
      ['-c', 'core.quotepath=off', '-c', 'color.ui=false', ...args],
      {
        cwd,
        maxBuffer: 128 * 1024 * 1024,
        windowsHide: true,
        timeout,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
      },
      (err, stdout, stderr) => resolve({ ok: !err, stdout: stdout || '', stderr: stderr || '' })
    );
  });
}

function parseStatusZ(out) {
  const parts = out.split('\0');
  const res = { branch: null, upstream: null, ahead: 0, behind: 0, detached: false, gone: false, files: [] };
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (!p) continue;
    if (p.startsWith('## ')) {
      const h = p.slice(3);
      if (h.startsWith('HEAD (no branch)')) res.detached = true;
      else if (h.startsWith('No commits yet on ')) res.branch = h.slice(18);
      else {
        const m = h.match(/^(\S+?)(?:\.\.\.(\S+))?(?: \[(.+)\])?$/);
        if (m) {
          res.branch = m[1];
          res.upstream = m[2] || null;
          const info = m[3] || '';
          const a = info.match(/ahead (\d+)/);
          const b = info.match(/behind (\d+)/);
          if (a) res.ahead = +a[1];
          if (b) res.behind = +b[1];
          if (info.includes('gone')) res.gone = true;
        } else res.branch = h;
      }
      continue;
    }
    const x = p[0];
    const y = p[1];
    const file = p.slice(3);
    let orig = null;
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') orig = parts[++i] || null; // the old name is the next field
    res.files.push({ x, y, path: file, orig, kind: kindOf(x, y) });
  }
  return res;
}
function kindOf(x, y) {
  if (x === '?' && y === '?') return 'untracked';
  if (x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D')) return 'conflict';
  if (x === 'R' || y === 'R') return 'renamed';
  if (x === 'A') return 'added';
  if (x === 'D' || y === 'D') return 'deleted';
  return 'modified';
}

const lastCommitCache = new Map(); // "dir|sha" -> { hash, subject, author, time }
async function repoStatus(dir, extraStatusArgs = []) {
  if (!(await exists(path.join(dir, '.git')))) return { isRepo: false, files: [] };
  const head = await readHead(dir);
  // -uall: list every new file on its own (like VS Code), not just "folder/".
  const st = await gitQ(dir, ['status', '--porcelain=v1', '-b', '-z', '--untracked-files=all', ...extraStatusArgs]);
  if (!st.ok) return { isRepo: true, error: st.stderr.trim() || 'git status failed', files: [] };
  const s = parseStatusZ(st.stdout);
  // Line counts kept separately for the staged (HEAD→index) and unstaged (index→worktree) parts —
  // and only asked for when there is something staged / unstaged (most repos are clean).
  const hasStaged = s.files.some((f) => f.x !== ' ' && f.x !== '?');
  const hasUnstaged = s.files.some((f) => f.y !== ' ' && f.y !== '?');
  const none = Promise.resolve({ stdout: '' });
  const [numStaged, numUnstaged] = await Promise.all([
    hasStaged ? gitQ(dir, ['diff', '--cached', '-M', '--numstat', '--ignore-submodules=all']) : none,
    hasUnstaged ? gitQ(dir, ['diff', '--numstat', '--ignore-submodules=all']) : none,
  ]);
  // The last commit only changes when HEAD changes.
  let log;
  const lcKey = head.sha ? `${dir}|${head.sha}` : null;
  if (lcKey && lastCommitCache.has(lcKey)) log = { stdout: lastCommitCache.get(lcKey) };
  else {
    log = await gitQ(dir, ['log', '-1', '--format=%h%x1f%s%x1f%ct%x1f%an%x1f%H']);
    if (lcKey && log.ok) { lastCommitCache.set(lcKey, log.stdout); if (lastCommitCache.size > 1000) lastCommitCache.delete(lastCommitCache.keys().next().value); }
  }
  const parseNum = (out) => {
    const stats = {};
    for (const line of out.split('\n')) {
      const m = line.match(/^(\d+|-)\t(\d+|-)\t(.+)$/);
      if (!m) continue;
      let p = m[3];
      const br = p.match(/^(.*)\{(.*) => (.*)\}(.*)$/);
      if (br) p = (br[1] + br[3] + br[4]).replace(/\/\//g, '/');
      else if (p.includes(' => ')) p = p.split(' => ')[1];
      stats[p] = { add: m[1] === '-' ? null : +m[1], del: m[2] === '-' ? null : +m[2], binary: m[1] === '-' };
    }
    return stats;
  };
  const sStaged = parseNum(numStaged.stdout);
  const sUnstaged = parseNum(numUnstaged.stdout);
  for (const f of s.files) {
    f.staged = sStaged[f.path] || null;
    f.unstaged = sUnstaged[f.path] || null;
    const parts = [f.staged, f.unstaged].filter(Boolean);
    if (parts.length) {
      f.binary = parts.some((x) => x.binary);
      f.add = f.binary ? null : parts.reduce((n, x) => n + x.add, 0);
      f.del = f.binary ? null : parts.reduce((n, x) => n + x.del, 0);
    }
  }
  const [hash, subject, ctime, author, full] = log.stdout.trim().split('\x1f');
  const base = s.branch && full ? await branchBase(dir, s.branch, full).catch(() => null) : null;
  return { isRepo: true, ...s, base, lastCommit: hash ? { hash, subject, when: timeAgo(+ctime * 1000), author } : null };
}
// "5 minutes ago" — worked out here so a cached commit still shows the right age.
function timeAgo(ms) {
  if (!ms) return '';
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  const units = [[31536000, 'year'], [2592000, 'month'], [604800, 'week'], [86400, 'day'], [3600, 'hour'], [60, 'minute']];
  for (const [n, name] of units) if (s >= n) { const v = Math.floor(s / n); return `${v} ${name}${v > 1 ? 's' : ''} ago`; }
  return `${s} seconds ago`;
}

// Reads .gitmodules directly (no git process): [submodule "name"] … path = x
async function listSubmodules(dir) {
  const text = await fsp.readFile(path.join(dir, '.gitmodules'), 'utf8').catch(() => null);
  if (!text) return [];
  const out = [];
  let name = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const sec = line.match(/^\[submodule\s+"(.+)"\]$/);
    if (sec) { name = sec[1]; continue; }
    const kv = line.match(/^path\s*=\s*(.+)$/);
    if (kv && name) out.push({ name, path: kv[1].trim() });
  }
  return out;
}

// Same workspace asked again while it is still being scanned → share the work; reuse a result for 3 s.
const wsInflight = new Map();
function workspaceStatus(ws) {
  const hit = wsInflight.get(ws.id);
  if (hit && (hit.pending || Date.now() - hit.t < 3000)) return hit.promise;
  const entry = { pending: true, t: 0, promise: null };
  entry.promise = workspaceStatusRaw(ws).finally(() => { entry.pending = false; entry.t = Date.now(); });
  wsInflight.set(ws.id, entry);
  return entry.promise;
}
// After anything that changes a repo, the next status request must scan again (not reuse an older result).
const invalidateStatus = (wsId) => (wsId ? wsInflight.delete(wsId) : wsInflight.clear());
async function workspaceStatusRaw(ws) {
  const dir = path.resolve(ws.path);
  if (!(await exists(dir))) return { id: ws.id, missing: true };
  // "dirty": report submodules whose commit changed, but don't scan inside them here — each one is scanned
  // on its own below anyway (scanning twice was the slowest part).
  const [root, subs] = await Promise.all([repoStatus(dir, ['--ignore-submodules=dirty']), listSubmodules(dir)]);
  const subPaths = new Map(subs.map((s) => [s.path.replace(/\\/g, '/').replace(/\/$/, ''), s]));
  const rootFiles = [];
  const pointer = {};
  const nested = [];
  for (const f of root.files || []) {
    const p = f.path.replace(/\/$/, '');
    if (subPaths.has(p)) pointer[p] = f;
    // A new folder that is its own git repo (e.g. a submodule that is not in this branch's .gitmodules):
    // show it as its own card instead of one useless "folder/" line.
    else if (f.kind === 'untracked' && f.path.endsWith('/') && (await exists(path.join(dir, p, '.git')))) nested.push(p);
    else rootFiles.push(f);
  }
  const submodules = await Promise.all([
    ...subs.map(async (s) => {
      const sdir = path.join(dir, s.path);
      const cloned = await exists(path.join(sdir, '.git'));
      const st = cloned ? await repoStatus(sdir) : { isRepo: false, files: [] };
      return { name: s.name, path: s.path, cloned, pointer: pointer[s.path] || null, ...st };
    }),
    ...nested.map(async (p) => ({ name: p, path: p, cloned: true, nested: true, pointer: null, ...(await repoStatus(path.join(dir, p))) })),
  ]);
  return {
    id: ws.id,
    path: dir,
    root: { ...root, files: rootFiles },
    submodules,
    scannedAt: new Date().toISOString(),
  };
}

// area: 'staged' = HEAD→index, 'unstaged' = index→working tree, anything else = HEAD→working tree
async function fileDiff(ws, repoRel, file, orig, kind, ignoreWs, area) {
  const dir = repoDir(ws, repoRel);
  const abs = fileInRepo(dir, file);
  if (kind === 'untracked') {
    const st = await fsp.stat(abs).catch(() => null);
    if (!st) return { text: '(file not found)' };
    if (st.isDirectory()) {
      if (await exists(path.join(abs, '.git'))) {
        return { text: `"${file}" is a separate git repository inside this folder.\nIt is shown as its own card in this column, with its own branch and changes.`, plain: true };
      }
      const r = await git(dir, ['ls-files', '--others', '--exclude-standard', '--', file]);
      return { text: `New folder — ${r.stdout.split('\n').filter(Boolean).length} file(s):\n\n` + r.stdout, plain: true };
    }
    if (st.size > 1024 * 1024) return { text: `(untracked file, ${Math.round(st.size / 1024)} KB — too large to preview)`, plain: true };
    const buf = await fsp.readFile(abs);
    if (buf.includes(0)) return { text: '(binary file)', plain: true };
    const lines = buf.toString('utf8').split(/\r?\n/);
    return { text: `--- /dev/null\n+++ b/${file}\n@@ -0,0 +1,${lines.length} @@ (new file)\n` + lines.map((l) => '+' + l).join('\n') };
  }
  const paths = orig ? ['--', orig, file] : ['--', file];
  const flags = ['-M', '--no-ext-diff', ...(ignoreWs ? ['-w'] : [])];
  if (area === 'staged' || area === 'unstaged') {
    const r = await git(dir, ['diff', ...(area === 'staged' ? ['--cached'] : []), ...flags, ...paths]);
    return { text: r.stdout || (ignoreWs ? '(only whitespace changes)' : r.stderr || '(no changes in this section)') };
  }
  let r = await git(dir, ['diff', 'HEAD', ...flags, ...paths]);
  if (!r.ok || !r.stdout) r = await git(dir, ['diff', '--cached', ...flags, ...paths]);
  if (!r.stdout) r = await git(dir, ['diff', ...flags, ...paths]);
  return { text: r.stdout || (ignoreWs ? '(only whitespace changes)' : r.stderr || '(no textual diff)') };
}

// Raw file content: working tree, or HEAD version when the file is deleted.
const gitShowBuf = (dir, spec) =>
  new Promise((resolve) =>
    execFile('git', ['show', spec], { cwd: dir, encoding: 'buffer', maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (err, out) => resolve(err ? null : out))
  );
async function rawFile(ws, repoRel, file, area) {
  const dir = repoDir(ws, repoRel);
  const abs = fileInRepo(dir, file);
  const st = await fsp.stat(abs).catch(() => null);
  let buf, source = 'working tree';
  const staged = area === 'staged' ? await gitShowBuf(dir, `:${file.replace(/\\/g, '/')}`) : null;
  if (staged) {
    buf = staged;
    source = 'staged version (index)';
  } else if (st && st.isFile()) {
    if (st.size > 3 * 1024 * 1024) return { tooLarge: true, size: st.size };
    buf = await fsp.readFile(abs);
  } else {
    const r = await new Promise((resolve) =>
      execFile('git', ['show', `HEAD:${file.replace(/\\/g, '/')}`], { cwd: dir, encoding: 'buffer', maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (err, out) => resolve(err ? null : out))
    );
    if (!r) return { text: '', missing: true };
    buf = r;
    source = 'HEAD (deleted in working tree)';
  }
  if (buf.includes(0)) return { binary: true, size: buf.length };
  return { text: buf.toString('utf8'), source };
}

// ---------------------------------------------------------------- git write operations
const badRef = (s) => !s || typeof s !== 'string' || s.startsWith('-') || /[\s~^:?*[\\]|\.\.|@\{/.test(s);
async function validBranch(dir, name) {
  if (badRef(name)) return false;
  return (await git(dir, ['check-ref-format', '--branch', name])).ok;
}
function cleanErr(s, keep = 6) {
  return (s || '').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('hint:')).slice(-keep).join('\n') || 'git command failed';
}

async function listBranches(dir) {
  const fmt = ['%(refname)', '%(refname:short)', '%(upstream:short)', '%(upstream:track)', '%(committerdate:relative)', '%(subject)', '%(HEAD)'].join('%1f');
  const r = await git(dir, ['for-each-ref', '--sort=-committerdate', `--format=${fmt}`, 'refs/heads', 'refs/remotes']);
  const local = [];
  const remote = [];
  for (const line of r.stdout.split('\n')) {
    if (!line) continue;
    const [ref, short, upstream, track, when, subject, head] = line.split('\x1f');
    if (ref.startsWith('refs/heads/')) local.push({ name: short, upstream: upstream || null, track: track || '', when, subject, current: head === '*' });
    else if (ref.startsWith('refs/remotes/') && !ref.endsWith('/HEAD')) remote.push({ name: short, when, subject });
  }
  return { current: local.find((b) => b.current)?.name || null, local, remote };
}

async function doCheckout(dir, branch, { stash, create, base, createIfMissing } = {}) {
  if (!(await validBranch(dir, branch))) return { ok: false, error: `Invalid branch name: ${branch}` };
  if (base && !(await validBranch(dir, base))) return { ok: false, error: `Invalid base: ${base}` };
  const br = await listBranches(dir);
  let args;
  let localName = branch;
  if (create) {
    if (br.local.some((b) => b.name === branch)) return { ok: false, error: `Branch "${branch}" already exists` };
    // --no-track: a branch made from origin/qa must not "track" qa, or its push goes wrong.
    args = base ? ['checkout', '--no-track', '-b', branch, base] : ['checkout', '-b', branch];
  } else if (br.current === branch) {
    return { ok: true, branch, note: 'already on this branch' };
  } else if (br.local.some((b) => b.name === branch)) {
    args = ['checkout', branch];
  } else {
    const rem = br.remote.find((b) => b.name === branch) || br.remote.find((b) => b.name.replace(/^[^/]+\//, '') === branch);
    if (rem) {
      localName = rem.name.replace(/^[^/]+\//, '');
      if (localName === br.current) return { ok: true, branch: localName, note: 'already on this branch' };
      args = br.local.some((b) => b.name === localName) ? ['checkout', localName] : ['checkout', '-b', localName, '--track', rem.name];
    } else if (createIfMissing) {
      args = ['checkout', '-b', branch];
    } else {
      return { ok: false, error: `Branch "${branch}" was not found (local or remote). Try Fetch first.` };
    }
  }
  let stashed = false;
  if (stash) {
    const s = await git(dir, ['stash', 'push', '-u', '-m', `dashboard: before switching to ${localName}`], 600000);
    if (!s.ok) return { ok: false, error: cleanErr(s.stderr) };
    stashed = !/No local changes/i.test(s.stdout + s.stderr);
  }
  const r = await git(dir, args, 600000);
  if (!r.ok) {
    // The switch did not happen, so the changes that were stashed for it go straight back.
    if (stashed && (await git(dir, ['stash', 'pop', '--index'], 600000)).ok) {
      return { ok: false, error: cleanErr(r.stderr) + '\nYour uncommitted changes are back in place.', stashed: false };
    }
    return { ok: false, error: cleanErr(r.stderr), stashed };
  }
  // Remember where a new branch came from, so merge/MR target is never a guess later.
  const created = args.includes('-b') && !args.includes('--track');
  if (created) {
    const from = base || br.current;
    if (from) await git(dir, ['config', `branch.${localName}.dashboard-base`, from]);
  }
  return { ok: true, branch: localName, stashed, created: args.includes('-b') };
}

// GitLab project + current feature branch for a repo inside a workspace (null for main branches / other hosts).
async function gitlabProject(ws, rel, creds) {
  if (!creds) return null;
  const dir = repoDir(ws, rel);
  if (!(await exists(path.join(dir, '.git')))) return null;
  // Branch comes from .git/HEAD; the remote URL is cached (it almost never changes).
  const { branch } = await readHead(dir);
  if (!branch || isMainBranch(branch)) return null;
  const parsed = gitlab.parseRemote(await originUrl(dir));
  if (!parsed || parsed.host !== gitlab.hostOf(creds.base)) return null;
  return { dir, project: parsed.path, branch };
}
const originCache = new Map(); // dir -> { t, url }
async function originUrl(dir) {
  const hit = originCache.get(dir);
  if (hit && Date.now() - hit.t < 10 * 60e3) return hit.url;
  const url = (await gitQ(dir, ['remote', 'get-url', 'origin'])).stdout.trim();
  originCache.set(dir, { t: Date.now(), url });
  return url;
}

// ---------------------------------------------------------------- base branch detection
// "Which main branch was this branch created from?" — answered in this order:
//   1. saved:  recorded by the dashboard (or set by hand) in .git/config  branch.<name>.dashboard-base
//   2. reflog: "branch: Created from origin/qa", or for "Created from HEAD" the HEAD reflog line
//              "checkout: moving from qa to <branch>"
//   3. guess:  the main branch (qa/uat/master/…) the branch has the fewest own commits on top of
const MAIN_NAMES = ['master', 'main', 'uat', 'qa', 'develop', 'dev', 'staging', 'release'];
const isMainBranch = (b) => MAIN_NAMES.includes(String(b || '').replace(/^origin\//, ''));
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const baseCache = new Map();
async function refExists(dir, ref) {
  return (await gitQ(dir, ['rev-parse', '-q', '--verify', `${ref}^{commit}`])).ok;
}
async function aheadBehind(dir, base, branch) {
  const r = await gitQ(dir, ['rev-list', '--left-right', '--count', `${base}...${branch}`]);
  const m = r.stdout.trim().match(/^(\d+)\s+(\d+)$/);
  return m ? { behind: +m[1], ahead: +m[2] } : null;
}
const countCache = new Map(); // "dir|branchSha|baseSha" -> { behind, ahead }
async function branchBase(dir, branch, head) {
  if (!branch || isMainBranch(branch)) return null;
  const key = `${dir}|${branch}|${head}`;
  let found = baseCache.get(key);
  if (!found) {
    found = await detectBase(dir, branch);
    baseCache.set(key, found);
    if (baseCache.size > 500) baseCache.delete(baseCache.keys().next().value);
  }
  if (!found.base) return null;
  // The base branch keeps moving even when this branch does not, so the counts are keyed on both commits
  // (read from the .git folder — no process) and only recomputed when one of them changed.
  const short = found.base.replace(/^origin\//, '');
  const gd = await gitDirOf(dir);
  const remoteSha = await readRef(gd, `refs/remotes/origin/${short}`);
  const remote = remoteSha ? `origin/${short}` : found.base;
  const baseSha = remoteSha || (await readRef(gd, found.base.startsWith('origin/') ? `refs/remotes/${found.base}` : `refs/heads/${found.base}`));
  const ck = `${dir}|${head}|${baseSha}`;
  let counts = baseSha ? countCache.get(ck) : null;
  if (!counts) {
    counts = await aheadBehind(dir, remote, branch);
    if (baseSha && counts) { countCache.set(ck, counts); if (countCache.size > 1000) countCache.delete(countCache.keys().next().value); }
  }
  return { base: short, ref: found.base, source: found.source, ...counts, comparedWith: remote };
}
async function detectBase(dir, branch) {
  let base = null;
  let source = null;
  const saved = await gitQ(dir, ['config', '--get', `branch.${branch}.dashboard-base`]);
  if (saved.ok && saved.stdout.trim()) { base = saved.stdout.trim(); source = 'saved'; }
  if (!base) {
    const rl = (await gitQ(dir, ['reflog', 'show', '--format=%gs', `refs/heads/${branch}`])).stdout.trim().split('\n');
    const m = (rl[rl.length - 1] || '').match(/^branch: Created from (.+)$/);
    if (m && m[1] !== 'HEAD' && !/^[0-9a-f]{7,40}$/i.test(m[1])) { base = m[1]; source = 'reflog'; }
    else {
      const re = new RegExp(`^checkout: moving from (.+) to ${escRe(branch)}$`);
      const hits = (await gitQ(dir, ['reflog', 'show', '--format=%gs', 'HEAD'])).stdout.split('\n').map((l) => l.match(re)).filter(Boolean);
      const from = hits.length ? hits[hits.length - 1][1] : null;
      if (from && from !== branch && !/^[0-9a-f]{7,40}$/i.test(from)) { base = from; source = 'reflog'; }
    }
  }
  if (base && !(await refExists(dir, base))) base = (await refExists(dir, `origin/${base}`)) ? `origin/${base}` : null;
  if (!base) {
    let best = null;
    for (const n of MAIN_NAMES) {
      for (const cand of [n, `origin/${n}`]) {
        if (!(await refExists(dir, cand))) continue;
        const ab = await aheadBehind(dir, cand, branch);
        if (ab && (!best || ab.ahead < best.ab.ahead || (ab.ahead === best.ab.ahead && ab.behind < best.ab.behind))) best = { cand, ab };
      }
    }
    if (best) { base = best.cand; source = 'guess'; }
  }
  return { base, source };
}

async function gitOp(ws, b) {
  const dir = repoDir(ws, b.repo || '');
  if (!(await exists(path.join(dir, '.git')))) throw httpError(400, 'Not a git repo');
  const files = (Array.isArray(b.files) ? b.files : []).map(String);
  for (const f of files) fileInRepo(dir, f);
  const run = async (args, timeout = 600000) => {
    const r = await git(dir, args, timeout);
    return r.ok ? { ok: true, output: (r.stdout + r.stderr).trim() } : { ok: false, error: cleanErr(r.stderr || r.stdout) };
  };
  // File names are taken literally: "[id].ts" is one file, not a pattern that matches others.
  const runFiles = (args) => run(['--literal-pathspecs', ...args]);
  const push = async () => {
    const cur = (await git(dir, ['rev-parse', '--abbrev-ref', 'HEAD'])).stdout.trim();
    if (!cur || cur === 'HEAD') return { ok: false, error: 'You are not on a branch (detached HEAD). Switch to a branch to push.' };
    const remote = (await git(dir, ['config', '--get', `branch.${cur}.remote`])).stdout.trim();
    const merge = (await git(dir, ['config', '--get', `branch.${cur}.merge`])).stdout.trim();
    // A plain push only when the upstream has the same name; otherwise push to a branch of this name.
    if (remote && merge === `refs/heads/${cur}`) return run(['push'], 1200000);
    return run(['push', '-u', 'origin', cur], 1200000);
  };
  // Delete a new file — only after git confirms it really is untracked right now (the page may be out of date).
  const removeUntracked = async (f) => {
    const abs = fileInRepo(dir, f);
    const r = await git(dir, ['--literal-pathspecs', 'ls-files', '--others', '--exclude-standard', '-z', '--', f]);
    if (!r.ok) return { ok: false, error: cleanErr(r.stderr) };
    if (!r.stdout.split('\0').filter(Boolean).length) return { ok: false, error: 'This is not a new file any more, so nothing was deleted. Refresh and try again.' };
    if (await exists(path.join(abs, '.git'))) return { ok: false, error: 'This folder is its own git repository, so it is not deleted from here.' };
    await fsp.rm(abs, { recursive: true, force: true });
    return { ok: true };
  };
  switch (b.op) {
    case 'checkout': return doCheckout(dir, b.branch, { stash: !!b.stash });
    case 'createBranch': return doCheckout(dir, b.branch, { create: true, base: b.base || null, stash: !!b.stash });
    case 'fetch': return run(['fetch', '--prune'], 120000);
    case 'pull': return run(['pull', '--ff-only'], 600000);
    case 'push': return push();
    case 'stage':
      if (!files.length) throw httpError(400, 'No files');
      return runFiles(['add', '-A', '--', ...files]);
    case 'unstage':
      if (!files.length) throw httpError(400, 'No files');
      return runFiles(['reset', '-q', '--', ...files]); // no "HEAD": also works before the first commit
    case 'stageAll': return run(['add', '-A']);
    case 'unstageAll': return run(['reset', '-q']);
    case 'discard': {
      if (files.length !== 1) throw httpError(400, 'Discard one file at a time');
      const f = files[0];
      if (b.kind === 'untracked') return removeUntracked(f);
      // "Changes" section: drop only the unstaged edits, keep what is staged (like VS Code).
      if (b.area === 'unstaged' && b.kind !== 'conflict') return runFiles(['checkout', '--', f]);
      if (b.kind === 'added') return runFiles(['rm', '-f', '-q', '--', f]);
      if (b.kind === 'renamed' || b.kind === 'conflict') return { ok: false, error: 'Renamed or conflicted files cannot be discarded here.' };
      return runFiles(['checkout', 'HEAD', '--', f]);
    }
    // Discard several files at once. items: [{ path, kind }], area: 'unstaged' (keep staged part) or anything else.
    // Each file is handled on its own so one failure does not stop the rest; the result lists what failed.
    case 'discardMany': {
      const items = (Array.isArray(b.items) ? b.items : []).map((i) => ({ path: String(i.path || ''), kind: String(i.kind || '') })).filter((i) => i.path);
      if (!items.length) throw httpError(400, 'No files');
      for (const i of items) fileInRepo(dir, i.path);
      const failed = [];
      const tracked = [];
      for (const i of items) {
        if (i.kind === 'untracked') {
          const r = await removeUntracked(i.path).catch((e) => ({ ok: false, error: e.message }));
          if (!r.ok) failed.push({ path: i.path, error: r.error });
        } else if (i.kind === 'conflict' || (i.kind === 'renamed' && b.area !== 'unstaged')) {
          failed.push({ path: i.path, error: 'renamed or conflicted file — fix it in your editor' });
        } else tracked.push(i);
      }
      for (const i of tracked) {
        const args = b.area === 'unstaged' ? ['checkout', '--', i.path] : i.kind === 'added' ? ['rm', '-f', '-q', '--', i.path] : ['checkout', 'HEAD', '--', i.path];
        const r = await git(dir, ['--literal-pathspecs', ...args]);
        if (!r.ok) failed.push({ path: i.path, error: cleanErr(r.stderr) });
      }
      const done = items.length - failed.length;
      return failed.length
        ? { ok: done > 0, partial: done > 0, done, failed, error: failed.map((f) => `${f.path}: ${f.error}`).join('\n') }
        : { ok: true, done };
    }
    case 'commit': {
      const msg = String(b.message || '').trim();
      if (!msg) throw httpError(400, 'Please write a commit message.');
      if (b.all) {
        const a = await run(['add', '-A']);
        if (!a.ok) return a;
      }
      // Commit hooks (lint, tests) can take minutes and print their reason on either output.
      const done = await git(dir, ['commit', '-m', msg], 900000);
      const c = done.ok ? { ok: true, output: (done.stdout + done.stderr).trim() } : { ok: false, error: cleanErr(done.stdout + '\n' + done.stderr, 30) };
      if (!c.ok || !b.push) return c;
      const p = await push();
      return p.ok ? { ok: true, output: c.output + '\n' + p.output } : { ok: false, error: 'The commit was made, but the push failed: ' + p.error };
    }
    case 'stash': return run(['stash', 'push', '-u', '-m', String(b.message || 'dashboard stash')]);
    case 'stashPop': return run(['stash', 'pop']);
    case 'setBase': {
      const cur = (await git(dir, ['rev-parse', '--abbrev-ref', 'HEAD'])).stdout.trim();
      if (!cur || cur === 'HEAD') return { ok: false, error: 'You are not on a branch (detached HEAD), so the base cannot be set.' };
      const base = String(b.base || '').trim();
      if (!base) { await git(dir, ['config', '--unset', `branch.${cur}.dashboard-base`]); }
      else {
        if (!(await validBranch(dir, base)) || !(await refExists(dir, base))) return { ok: false, error: `Branch "${base}" was not found` };
        const r = await git(dir, ['config', `branch.${cur}.dashboard-base`, base]);
        if (!r.ok) return { ok: false, error: cleanErr(r.stderr) };
      }
      for (const k of baseCache.keys()) if (k.startsWith(`${dir}|${cur}|`)) baseCache.delete(k);
      return { ok: true };
    }
    default: throw httpError(400, 'Unknown op');
  }
}

async function commitLog(dir, n = 40) {
  const r = await git(dir, ['log', `-n${n}`, '--format=%H%x1f%h%x1f%s%x1f%an%x1f%cr%x1f%D']);
  return r.stdout.split('\n').filter(Boolean).map((l) => {
    const [hash, short, subject, author, when, refs] = l.split('\x1f');
    return { hash, short, subject, author, when, refs };
  });
}

// One-shot Claude call that writes a commit message for the repo's current changes.
async function aiCommitMessage(dir) {
  const cmd = agentCommand('claude');
  if (!cmd) throw httpError(400, 'Claude CLI not found');
  const auth = await claudeAuth();
  if (!auth.ok) throw httpError(400, `${auth.reason}. Stopped so that you are not charged for API use. ${CLAUDE_LOGIN_HELP}`);
  let diff =(await git(dir, ['diff', '--cached', '--no-ext-diff'])).stdout;
  if (!diff.trim()) diff = (await git(dir, ['diff', 'HEAD', '--no-ext-diff'])).stdout;
  const untracked = (await git(dir, ['ls-files', '--others', '--exclude-standard'])).stdout.trim();
  if (!diff.trim() && !untracked) throw httpError(400, 'There are no changes.');
  const branch = (await git(dir, ['rev-parse', '--abbrev-ref', 'HEAD'])).stdout.trim();
  const prompt =
    `Write a git commit message for the changes below. Current branch: ${branch}.\n` +
    `If the branch name contains a ticket key like BR-12345, start the subject with that key.\n` +
    `Output ONLY the commit message: one subject line (max 72 chars), optionally a blank line and up to 5 short "- " bullet points. No code fences, no preamble.\n\n` +
    (untracked ? `New untracked files:\n${untracked.slice(0, 4000)}\n\n` : '') +
    diff.slice(0, 80000);
  return runClaudeOnce(dir, prompt, config.commitModel);
}

// One-shot, read-only Claude call (plan mode) that returns plain text. Subscription login only.
async function runClaudeOnce(dir, prompt, model) {
  const cmd = agentCommand('claude');
  if (!cmd) throw httpError(400, 'Claude CLI not found');
  const auth = await claudeAuth();
  if (!auth.ok) throw httpError(400, `${auth.reason}. Stopped so that you are not charged for API use. ${CLAUDE_LOGIN_HELP}`);
  const useShell = /\.(cmd|bat)$/i.test(cmd);
  return new Promise((resolve, reject) => {
    const p = spawn(useShell ? `"${cmd}"` : cmd, ['-p', '--output-format', 'text', '--permission-mode', 'plan', ...(validModel(model) ? ['--model', model] : [])], { cwd: dir, env: cleanEnv(), windowsHide: true, shell: useShell });
    let out = '';
    let err = '';
    const t = setTimeout(() => { killTree(p); reject(httpError(504, 'AI timed out')); }, 180000);
    p.stdout.setEncoding('utf8');
    p.stderr.setEncoding('utf8');
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('error', (e) => { clearTimeout(t); reject(httpError(500, e.message)); });
    p.on('close', (code) => {
      clearTimeout(t);
      if (code !== 0) return reject(httpError(500, (out || err).trim().slice(0, 400) || 'Claude failed'));
      resolve(out.trim().replace(/^```\w*\n?|```$/g, '').trim());
    });
    p.stdin.on('error', () => {});
    p.stdin.end(prompt);
  });
}

// ---------------------------------------------------------------- agents
function newestClaudeExe() {
  const found = [];
  const bases = [path.join(process.env.LOCALAPPDATA || '', 'Claude-Data'), path.join(process.env.LOCALAPPDATA || '', 'AnthropicClaude')];
  const walk = (d, depth) => {
    if (depth > 5) return;
    let ents;
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p, depth + 1);
      // Only the Claude *Code* command line: the Claude desktop app is also a "claude.exe".
      else if (e.name.toLowerCase() === 'claude.exe' && /claude-code/i.test(p)) {
        try { found.push({ p, t: fs.statSync(p).mtimeMs }); } catch {}
      }
    }
  };
  bases.forEach((b) => walk(b, 0));
  found.sort((a, b) => b.t - a.t);
  return found[0]?.p || null;
}
function whereCmd(name) {
  try {
    const out = require('child_process').execFileSync('where.exe', [name], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const lines = out.split(/\r?\n/).filter(Boolean);
    return lines.find((l) => /\.(exe|cmd)$/i.test(l)) || lines[0] || null;
  } catch { return null; }
}
const detected = {};
const missedAt = {}; // searching is slow (it starts processes), so "not found" is remembered for a short while
function agentCommand(agent) {
  const custom = config.agents?.[agent]?.command;
  if (custom && fs.existsSync(custom)) return custom;
  if (detected[agent] && fs.existsSync(detected[agent])) return detected[agent];
  if (detected[agent] === null && Date.now() - missedAt[agent] < 30000) return null;
  let c = null;
  if (agent === 'claude') {
    c = whereCmd('claude');
    const local = path.join(os.homedir(), '.local', 'bin', 'claude.exe');
    if (!c && fs.existsSync(local)) c = local;
    if (!c) c = newestClaudeExe();
  } else if (agent === 'codex') c = whereCmd('codex');
  else if (agent === 'cursor') c = findCursorAgent();
  detected[agent] = c;
  missedAt[agent] = Date.now();
  return c;
}

// Cursor's terminal agent ships as `agent` (older builds: `cursor-agent`).
function findCursorAgent() {
  for (const name of ['cursor-agent', 'agent']) {
    const c = whereCmd(name);
    if (c && !/\\Windows\\/i.test(c)) return c;
  }
  const dirs = [
    path.join(process.env.LOCALAPPDATA || '', 'cursor-agent'),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'cursor-agent'),
    path.join(os.homedir(), '.local', 'bin'),
    path.join(os.homedir(), '.cursor', 'bin'),
  ];
  for (const d of dirs) {
    for (const n of ['agent.exe', 'cursor-agent.exe', 'agent.cmd', 'cursor-agent.cmd']) {
      const p = path.join(d, n);
      if (fs.existsSync(p)) return p;
    }
  }
  return null;
}

// Quote one argument for a .cmd/.bat target run through cmd.exe (same rules as cross-spawn).
// cmd.exe cannot carry line breaks inside an argument, so they become spaces.
function cmdQuote(arg) {
  let a = String(arg).replace(/\r?\n/g, ' ');
  a = a.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1');
  a = `"${a}"`;
  const meta = /([()\][%!^"`<>&|;, *?])/g;
  return a.replace(meta, '^$1').replace(meta, '^$1');
}

const jobs = new Map();
const SESSION_RE = /^[0-9a-zA-Z-]{8,64}$/;
// Model ids/aliases only (e.g. haiku, sonnet, claude-sonnet-5-5, gpt-5.1-codex, sonnet-4.5-thinking).
const validModel = (m) => typeof m === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:\-\[\]]{0,79}$/.test(m);

// One live stream carries every job. (A stream per job used up the browser's 6 connections per site, after
// which every button on the page stopped responding.)
const jobStreams = new Set();
const sse = (jobId, ev) => `data: ${JSON.stringify({ ...ev, jobId })}\n\n`;
function emit(job, ev) {
  ev.ts = Date.now();
  job.events.push(ev);
  if (job.events.length > 5000) job.events.splice(0, job.events.length - 5000);
  if (!jobs.has(job.id)) return; // its tab was closed
  const data = sse(job.id, ev);
  for (const res of jobStreams) res.write(data);
}
function streamJobs(req, res) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  res.write(': connected\n\n');
  for (const job of jobs.values()) {
    res.write(sse(job.id, { t: 'status', status: job.status, summary: jobSummary(job) }));
    for (const ev of job.events) res.write(sse(job.id, ev));
  }
  jobStreams.add(res);
  const ping = setInterval(() => res.write(': ping\n\n'), 20000);
  req.on('close', () => { clearInterval(ping); jobStreams.delete(res); });
}
function jobSummary(j) {
  return {
    id: j.id, wsId: j.wsId, wsName: j.wsName, repo: j.repo, agent: j.agent, mode: j.mode, prompt: j.prompt,
    model: j.model || '', status: j.status, sessionId: j.sessionId, startedAt: j.startedAt, endedAt: j.endedAt, cost: j.cost, turns: j.turns,
  };
}
function broadcastStatus(job) {
  emit(job, { t: 'status', status: job.status, summary: jobSummary(job) });
}

// Environment for agent processes. Every API-key / pay-per-use route is removed so the CLIs can only use
// their own subscription login (Claude: claude.ai account, Cursor: `agent login`, Codex: ChatGPT login).
const PAID_AUTH_VARS = [
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'AWS_BEARER_TOKEN_BEDROCK',
  'CURSOR_API_KEY', 'OPENAI_API_KEY', 'CODEX_API_KEY',
];
function cleanEnv() {
  const env = { ...process.env };
  for (const k of ['CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_PID', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'AI_AGENT', 'CLAUDE_CODE_SSE_PORT', ...PAID_AUTH_VARS]) delete env[k];
  // Settings of this app (or of whatever started it) that must not leak into the programs it runs.
  for (const k of ['ELECTRON_RUN_AS_NODE', 'ELECTRON_NO_ATTACH_CONSOLE', 'RD_DESKTOP', 'RD_DATA_DIR', 'RD_PORT', 'PORT']) delete env[k];
  env.GIT_TERMINAL_PROMPT = '0';
  // Antivirus / company proxies (here: Bitdefender HTTPS scanning, btl company CA) re-sign HTTPS traffic with their
  // own certificate. Windows trusts it, but the agent CLIs use their own list → "SELF_SIGNED_CERT_IN_CHAIN".
  // Tell them to trust the Windows certificate store, and also hand them an exported copy of it.
  env.NODE_USE_SYSTEM_CA = '1';
  if (!env.NODE_EXTRA_CA_CERTS && fs.existsSync(CA_BUNDLE)) env.NODE_EXTRA_CA_CERTS = CA_BUNDLE;
  return env;
}

// Export the Windows trusted root + intermediate certificates to a PEM file (refreshed once a week).
const CA_BUNDLE = store.dataFile('ca-bundle.pem');
function exportWindowsCertificates() {
  if (process.platform !== 'win32') return;
  try {
    const st = fs.statSync(CA_BUNDLE);
    if (Date.now() - st.mtimeMs < 7 * 24 * 3600e3 && st.size > 1000) return;
  } catch {}
  const ps = `$certs = @(Get-ChildItem Cert:\\LocalMachine\\Root) + @(Get-ChildItem Cert:\\CurrentUser\\Root) + @(Get-ChildItem Cert:\\LocalMachine\\CA) + @(Get-ChildItem Cert:\\CurrentUser\\CA)
$seen = @{}; $sb = New-Object System.Text.StringBuilder
foreach ($c in $certs) { if ($seen[$c.Thumbprint] -or $c.NotAfter -lt (Get-Date)) { continue }; $seen[$c.Thumbprint] = 1
  [void]$sb.AppendLine('-----BEGIN CERTIFICATE-----'); [void]$sb.AppendLine([Convert]::ToBase64String($c.RawData, 'InsertLineBreaks')); [void]$sb.AppendLine('-----END CERTIFICATE-----') }
[IO.File]::WriteAllText($env:RD_CA_OUT, $sb.ToString())`;
  execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, timeout: 60000, env: { ...process.env, RD_CA_OUT: CA_BUNDLE } }, (err) => {
    if (err) console.log('  (could not export Windows certificates: ' + err.message.split('\n')[0] + ')');
  });
}
exportWindowsCertificates();

// Ask the Claude CLI how it is logged in. Only a claude.ai subscription login is allowed to run.
let claudeAuthCache = { t: 0, v: null };
function claudeAuth(force = false) {
  // A good login is trusted for 5 minutes; a problem only for a few seconds, so logging in takes effect at once.
  const ttl = claudeAuthCache.v?.ok ? 5 * 60e3 : 10e3;
  if (!force && claudeAuthCache.v && Date.now() - claudeAuthCache.t < ttl) return Promise.resolve(claudeAuthCache.v);
  const cmd = agentCommand('claude');
  if (!cmd) return Promise.resolve({ ok: false, loggedIn: false, reason: 'Claude CLI not found' });
  const useShell = /\.(cmd|bat)$/i.test(cmd);
  return new Promise((resolve) => {
    execFile(useShell ? `"${cmd}"` : cmd, ['auth', 'status'], { env: cleanEnv(), windowsHide: true, timeout: 30000, shell: useShell }, (err, out) => {
      let j = null;
      try { j = JSON.parse(String(out || '').trim()); } catch {}
      const v = !j
        ? { ok: false, loggedIn: false, reason: 'Could not read the Claude login status' }
        : {
            ok: !!j.loggedIn && j.authMethod === 'claude.ai',
            loggedIn: !!j.loggedIn,
            method: j.authMethod || '',
            plan: j.subscriptionType || j.planTier || '',
            reason: !j.loggedIn
              ? 'Claude CLI is not logged in'
              : j.authMethod !== 'claude.ai'
                ? `Claude CLI is logged in with "${j.authMethod}" (API key / Console billing)`
                : '',
          };
      claudeAuthCache = { t: Date.now(), v };
      resolve(v);
    });
  });
}
// Cursor can list the models your account may use (`agent --list-models`); cached for 10 minutes.
const modelCache = {};
function listAgentModels(agent, force) {
  if (agent !== 'cursor') return Promise.resolve({ models: [] });
  const hit = modelCache[agent];
  if (!force && hit && Date.now() - hit.t < 10 * 60e3) return Promise.resolve(hit.v);
  const cmd = agentCommand('cursor');
  if (!cmd) return Promise.resolve({ models: [], missing: true });
  const useShell = /\.(cmd|bat)$/i.test(cmd);
  return new Promise((resolve) => {
    execFile(useShell ? `"${cmd}"` : cmd, ['--list-models'], { env: cleanEnv(), windowsHide: true, timeout: 30000, shell: useShell }, (err, out) => {
      const models = [];
      for (const raw of String(out || '').split(/\r?\n/)) {
        const line = raw.replace(/\x1b\[[0-9;]*m/g, '').trim().replace(/^[-*•]\s*/, '');
        const id = line.split(/\s+/)[0];
        if (id && validModel(id) && !/^(available|models?|usage|error)/i.test(id) && !models.some((m) => m.id === id)) {
          models.push({ id, label: line.length > id.length ? line : id });
        }
      }
      const v = { models, error: err && !models.length ? 'Could not get the model list. Check that you are logged in (agent login).' : null };
      modelCache[agent] = { t: Date.now(), v };
      resolve(v);
    });
  });
}
const CLAUDE_LOGIN_HELP = `To fix: in a terminal run "claude auth logout", then "claude auth login", and pick your claude.ai (Pro/Max) account — not the API key / Console option.`;

function summarizeToolInput(name, input) {
  if (!input || typeof input !== 'object') return '';
  const pick = input.file_path || input.path || input.command || input.pattern || input.url || input.description || input.prompt || '';
  return String(pick).slice(0, 300);
}

async function runAgentProcess(job, prompt, resume) {
  job.status = 'running';
  job.cancelled = false;
  job.endedAt = null;
  if (job.agent === 'claude') {
    broadcastStatus(job);
    const auth = await claudeAuth();
    if (job.cancelled) return; // stopped (or its tab closed) while the login was being checked
    if (!auth.ok) {
      job.status = 'error';
      emit(job, { t: 'user', text: (!resume && job.displayPrompt) || prompt });
      emit(job, { t: 'error', text: `Run stopped — ${auth.reason}. The dashboard only runs agents with a claude.ai subscription login, so you are never charged for API use. ${CLAUDE_LOGIN_HELP}` });
      broadcastStatus(job);
      return;
    }
    job.authNote = `Login: claude.ai ${auth.plan || ''} subscription — no API key is used`;
  }
  const cmd = agentCommand(job.agent);
  if (!cmd) {
    job.status = 'error';
    emit(job, {
      t: 'error',
      text: job.agent === 'cursor'
        ? `Cursor Agent CLI was not found. Install it in PowerShell:  irm 'https://cursor.com/install?win32=true' | iex   then run "agent login". Or set its path in ⚙ Settings.`
        : `${job.agent} CLI was not found. Set its path in ⚙ Settings.`,
    });
    broadcastStatus(job);
    return;
  }
  let args;
  let promptViaArg = false;
  if (job.agent === 'claude') {
    args = ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', job.mode, ...(job.model ? ['--model', job.model] : [])];
    if (resume && job.sessionId && SESSION_RE.test(job.sessionId)) args.push('--resume', job.sessionId);
  } else if (job.agent === 'cursor') {
    // Cursor takes the prompt as a positional argument (stdin is not documented).
    // --approve-mcps: use the MCP servers already configured in Cursor without an interactive prompt.
    args = ['-p', '--output-format', 'stream-json', '--trust', '--approve-mcps', '--workspace', job.cwd, ...(job.model ? ['--model', job.model] : [])];
    if (job.mode === 'plan') args.push('--mode', 'plan');
    if (job.mode === 'bypassPermissions') args.push('--force');
    if (resume && job.sessionId && SESSION_RE.test(job.sessionId)) args.push('--resume', job.sessionId);
    args.push(prompt);
    promptViaArg = true;
  } else {
    const sandbox = job.mode === 'plan' ? 'read-only' : job.mode === 'bypassPermissions' ? 'danger-full-access' : 'workspace-write';
    args = ['exec', '--skip-git-repo-check', '--color', 'never', '-s', sandbox, ...(job.model ? ['-m', job.model] : [])];
    if (resume && job.sessionId && SESSION_RE.test(job.sessionId)) args.push('resume', job.sessionId);
    args.push('-');
  }
  const useShell = /\.(cmd|bat)$/i.test(cmd);
  let proc;
  if (useShell && promptViaArg) {
    // Free text goes through cmd.exe here, so every argument is fully escaped and passed verbatim.
    const line = [`"${cmd}"`, ...args.map(cmdQuote)].join(' ');
    proc = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${line}"`], { cwd: job.cwd, env: cleanEnv(), windowsHide: true, windowsVerbatimArguments: true });
  } else {
    proc = spawn(useShell ? `"${cmd}"` : cmd, args, { cwd: job.cwd, env: cleanEnv(), windowsHide: true, shell: useShell });
  }
  job.proc = proc;
  job.status = 'running';
  job.endedAt = null;
  broadcastStatus(job);
  emit(job, { t: 'user', text: (!resume && job.displayPrompt) || prompt });

  proc.stdin.on('error', () => {});
  proc.stdin.end(promptViaArg ? undefined : prompt);

  let buf = '';
  // Decode as a stream, so a character split across two chunks is not garbled.
  proc.stdout.setEncoding('utf8');
  proc.stderr.setEncoding('utf8');
  proc.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, '');
      buf = buf.slice(i + 1);
      handleLine(job, line);
    }
  });
  proc.stderr.on('data', (text) => {
    if (job.agent === 'codex') {
      const m = text.match(/session id:\s*([0-9a-f-]{20,})/i);
      if (m) job.sessionId = m[1];
    }
    emit(job, { t: 'stderr', text });
  });
  proc.on('error', (e) => {
    emit(job, { t: 'error', text: 'Failed to start: ' + e.message });
  });
  proc.on('close', (code) => {
    if (buf.trim()) handleLine(job, buf);
    buf = '';
    job.proc = null;
    job.endedAt = Date.now();
    if (job.status === 'stopping') job.status = 'stopped';
    else if (job.status === 'running') job.status = code === 0 ? 'done' : 'error';
    invalidateStatus(job.wsId); // the agent may have changed files
    emit(job, { t: 'exit', code });
    broadcastStatus(job);
  });
}

function handleLine(job, line) {
  if (!line.trim()) return;
  if (job.agent === 'codex') return emit(job, { t: 'text', text: line + '\n', stream: true });
  let o;
  try { o = JSON.parse(line); } catch { return emit(job, { t: 'text', text: line + '\n', stream: true }); }
  // Cursor: tool calls arrive as their own events, keyed by tool type (readToolCall, writeToolCall, function…).
  if (o.type === 'tool_call') {
    const tc = o.tool_call || {};
    const key = Object.keys(tc)[0] || 'tool';
    const body = tc[key] || {};
    const name = key === 'function' ? body.name || 'function' : key.replace(/ToolCall$/, '');
    if (o.subtype === 'started') {
      let args = body.args || {};
      if (key === 'function' && typeof body.arguments === 'string') { try { args = JSON.parse(body.arguments); } catch { args = { command: body.arguments }; } }
      emit(job, { t: 'tool', name, text: summarizeToolInput(name, args) });
    } else if (o.subtype === 'completed') {
      const r = body.result || {};
      const ok = r.success || r;
      const text = ok.linesCreated != null ? `${ok.linesCreated} lines → ${ok.path || ''}` : typeof ok.content === 'string' ? ok.content : r.error ? JSON.stringify(r.error) : '';
      if (text) emit(job, { t: 'toolResult', text: String(text).slice(0, 1500), isError: !!r.error });
    }
    return;
  }
  if (o.type === 'system' && o.subtype === 'init') {
    job.sessionId = o.session_id;
    // Cursor reports where its credentials came from; only its own login (no API key) is allowed.
    if (job.agent === 'cursor' && o.apiKeySource && o.apiKeySource !== 'login') {
      emit(job, { t: 'error', text: `Run stopped — Cursor was using an API key (${o.apiKeySource}). Run "agent login" in a terminal and log in with your Cursor account.` });
      killJob(job);
      return;
    }
    emit(job, { t: 'info', text: `Session started · model ${o.model || '?'} · ${o.permissionMode || job.mode}${job.authNote ? ' · ' + job.authNote : ''}` });
  } else if (o.type === 'assistant' && o.message?.content) {
    for (const c of o.message.content) {
      if (c.type === 'text' && c.text) emit(job, { t: 'text', text: c.text });
      else if (c.type === 'tool_use') emit(job, { t: 'tool', name: c.name, text: summarizeToolInput(c.name, c.input) });
    }
  } else if (o.type === 'user' && Array.isArray(o.message?.content)) {
    for (const c of o.message.content) {
      if (c.type !== 'tool_result') continue;
      let text = typeof c.content === 'string' ? c.content : Array.isArray(c.content) ? c.content.map((x) => x.text || '').join('\n') : '';
      emit(job, { t: 'toolResult', text: text.slice(0, 1500), isError: !!c.is_error });
    }
  } else if (o.type === 'result') {
    job.cost = (job.cost || 0) + (o.total_cost_usd || 0);
    job.turns = (job.turns || 0) + (o.num_turns || 0);
    if (o.session_id) job.sessionId = o.session_id;
    emit(job, { t: 'result', text: o.result || '', isError: !!o.is_error, durationMs: o.duration_ms, cost: o.total_cost_usd });
    if (o.is_error && /authenticat|log ?in|oauth|api key/i.test(o.result || '')) {
      emit(job, {
        t: 'error',
        text: job.agent === 'cursor'
          ? 'You need to log in: run "agent login" in a terminal, then click Run again here.'
          : `You need to log in: run "${agentCommand('claude')}" in a terminal and type /login, then click Run again here.`,
      });
    }
  }
}

// displayPrompt: short text shown in the UI when the real prompt is huge (e.g. an MR diff for review).
function createJob({ wsId, repo, prompt, agent, mode, model, displayPrompt }) {
  const ws = getWs(wsId);
  const cwd = repoDir(ws, repo || '');
  const job = {
    id: crypto.randomUUID(),
    wsId, wsName: ws.name, repo: repo || '', cwd, agent, mode, prompt: displayPrompt || prompt, displayPrompt: displayPrompt || null, model: model || '',
    status: 'queued', sessionId: null, events: [], proc: null,
    startedAt: Date.now(), endedAt: null, cost: 0, turns: 0,
  };
  jobs.set(job.id, job);
  runAgentProcess(job, prompt, false);
  return job;
}

// Stops a process and everything it started. sync = wait until it is done (the dashboard is closing).
function killTree(proc, { sync = false } = {}) {
  if (process.platform === 'win32') (sync ? spawnSync : spawn)('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { windowsHide: true });
  else proc.kill('SIGTERM');
}
function killJob(job, opts) {
  if (!job.proc) {
    if (job.status === 'running' || job.status === 'queued') { // not started yet
      job.cancelled = true;
      job.status = 'stopped';
      job.endedAt = Date.now();
      broadcastStatus(job);
    }
    return;
  }
  job.status = 'stopping';
  killTree(job.proc, opts);
}

// ---------------------------------------------------------------- misc actions
// Start another program and let it live on its own. A failure to start must not take the server down.
function launch(cmd, args, opts) {
  const p = spawn(cmd, args, { ...opts, env: cleanEnv() });
  p.on('error', (e) => console.log(`  (could not open ${path.basename(cmd)}: ${e.message})`));
  p.unref();
}
function openIn(app, target, file, line) {
  if (app === 'explorer') return launch('explorer.exe', [target], { detached: true, windowsHide: false });
  if (app === 'terminal') {
    const wt = whereCmd('wt');
    if (wt) return launch(wt, ['-d', target], { detached: true });
    return launch('cmd.exe', ['/c', 'start', '', 'powershell.exe', '-NoExit'], { cwd: target, detached: true });
  }
  const editor = app === 'cursor' ? 'cursor' : 'code';
  const cmd = whereCmd(editor);
  if (!cmd) throw httpError(400, `${editor === 'cursor' ? 'Cursor' : 'VS Code'} command (${editor}) was not found on this computer`);
  const args = file ? [target, '-g', file + (line ? `:${line}` : '')] : [target];
  return launch(`"${cmd}"`, args.map((a) => `"${a}"`), { shell: true, detached: true, windowsHide: true });
}

function browseFolder() {
  return new Promise((resolve) => {
    const ps = `Add-Type -AssemblyName System.Windows.Forms; $o = New-Object System.Windows.Forms.Form -Property @{TopMost=$true}; $f = New-Object System.Windows.Forms.FolderBrowserDialog; $f.Description = 'Select a project folder'; if ($f.ShowDialog($o) -eq 'OK') { [Console]::Out.Write($f.SelectedPath) }`;
    execFile('powershell.exe', ['-NoProfile', '-STA', '-Command', ps], { windowsHide: true, timeout: 10 * 60 * 1000 }, (err, out) => resolve((out || '').trim() || null));
  });
}

async function scanForRepos(dir) {
  const base = path.resolve(dir);
  const out = [];
  if (await exists(path.join(base, '.git'))) out.push(base);
  let ents = [];
  try { ents = await fsp.readdir(base, { withFileTypes: true }); } catch { throw httpError(400, 'Cannot read folder'); }
  for (const e of ents) {
    if (!e.isDirectory() || e.name.startsWith('$') || e.name.startsWith('.')) continue;
    const p = path.join(base, e.name);
    if (await exists(path.join(p, '.git'))) out.push(p);
  }
  return out;
}

function makeId(name) {
  return 'ws-' + name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') + '-' + crypto.randomBytes(2).toString('hex');
}

// ---------------------------------------------------------------- http
function send(res, status, body, type = 'application/json') {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []; // joined before decoding: a character can be split across two chunks
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 2e6) return reject(httpError(413, 'Body too large'));
      chunks.push(c);
    });
    req.on('error', reject);
    req.on('end', () => {
      const d = Buffer.concat(chunks).toString('utf8');
      try {
        const v = d ? JSON.parse(d) : {};
        resolve(v && typeof v === 'object' ? v : {});
      } catch { reject(httpError(400, 'Invalid JSON')); }
    });
  });
}
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.png': 'image/png' };

async function handle(req, res) {
  // Only this computer's own address is accepted as the site name (blocks "DNS rebinding" from web pages).
  const host = String(req.headers.host || '').toLowerCase();
  if (!/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host)) return send(res, 403, { error: 'Forbidden host' });
  const url = new URL(req.url, `http://${host}`);
  const p = url.pathname;
  const q = Object.fromEntries(url.searchParams);

  // Only accept browser requests coming from this dashboard itself — not from another local web app either.
  if (req.method !== 'GET') {
    const origin = req.headers.origin;
    if (origin && origin.toLowerCase() !== `http://${host}`) return send(res, 403, { error: 'Forbidden origin' });
  }

  if (!p.startsWith('/api/')) {
    const file = path.join(PUBLIC_DIR, p === '/' ? 'index.html' : path.normalize(p).replace(/^([\\/])+/, ''));
    if (!norm(file).startsWith(norm(PUBLIC_DIR))) return send(res, 403, 'Forbidden', 'text/plain');
    try {
      const data = await fsp.readFile(file);
      return send(res, 200, data, MIME[path.extname(file)] || 'application/octet-stream');
    } catch {
      return send(res, 404, 'Not found', 'text/plain');
    }
  }

  const m = (re) => p.match(re);
  let mm;

  if (p === '/api/config' && req.method === 'GET') {
    return send(res, 200, {
      ...config,
      detectedAgents: { claude: agentCommand('claude'), codex: agentCommand('codex'), cursor: agentCommand('cursor') },
    });
  }
  if (p === '/api/config/visible' && req.method === 'POST') {
    const b = await readBody(req);
    config.visible = (b.visible || []).filter((id) => config.workspaces.some((w) => w.id === id));
    saveConfig(config);
    return send(res, 200, { ok: true, visible: config.visible });
  }
  if (p === '/api/config/agents' && req.method === 'POST') {
    const b = await readBody(req);
    for (const a of ['claude', 'codex', 'cursor']) if (b[a] !== undefined) config.agents[a] = { command: String(b[a] || '').trim() };
    delete detected.claude; delete detected.codex; delete detected.cursor;
    claudeAuthCache = { t: 0, v: null };
    saveConfig(config);
    return send(res, 200, { ok: true, detectedAgents: { claude: agentCommand('claude'), codex: agentCommand('codex'), cursor: agentCommand('cursor') } });
  }
  if (p === '/api/workspaces' && req.method === 'POST') {
    const b = await readBody(req);
    const list = Array.isArray(b.paths) ? b.paths : [b.path];
    const added = [];
    for (const raw of list) {
      if (!raw) continue;
      const wp = path.resolve(String(raw).trim().replace(/^"|"$/g, ''));
      const st = await fsp.stat(wp).catch(() => null);
      if (!st || !st.isDirectory()) throw httpError(400, `Folder not found: ${wp}`);
      if (config.workspaces.some((w) => norm(w.path) === norm(wp))) continue;
      const name = (list.length === 1 && b.name) || path.basename(wp);
      const ws = { id: makeId(name), name, group: (b.group || 'Default').trim() || 'Default', path: wp };
      config.workspaces.push(ws);
      if (config.visible.length < 3) config.visible.push(ws.id);
      added.push(ws);
    }
    saveConfig(config);
    localRepoCache = { t: 0, map: null };
    return send(res, 200, { ok: true, added });
  }
  if ((mm = m(/^\/api\/workspaces\/([^/]+)$/)) && req.method === 'PUT') {
    const ws = getWs(decodeURIComponent(mm[1]));
    const b = await readBody(req);
    if (b.name) ws.name = String(b.name).trim();
    if (b.group !== undefined) ws.group = String(b.group).trim() || 'Default';
    saveConfig(config);
    return send(res, 200, { ok: true, workspace: ws });
  }
  if ((mm = m(/^\/api\/workspaces\/([^/]+)$/)) && req.method === 'DELETE') {
    const id = decodeURIComponent(mm[1]);
    config.workspaces = config.workspaces.filter((w) => w.id !== id);
    config.visible = config.visible.filter((v) => v !== id);
    saveConfig(config);
    invalidateStatus(id);
    localRepoCache = { t: 0, map: null };
    return send(res, 200, { ok: true });
  }
  if ((mm = m(/^\/api\/workspaces\/([^/]+)\/status$/)) && req.method === 'GET') {
    const ws = getWs(decodeURIComponent(mm[1]));
    return send(res, 200, await workspaceStatus(ws));
  }
  if ((mm = m(/^\/api\/workspaces\/([^/]+)\/fetch$/)) && req.method === 'POST') {
    const ws = getWs(decodeURIComponent(mm[1]));
    const subs = await listSubmodules(ws.path);
    const dirs = [ws.path, ...subs.map((s) => path.join(ws.path, s.path))];
    const results = await Promise.all(
      dirs.map(async (d) => ((await exists(path.join(d, '.git'))) ? { dir: d, ...(await git(d, ['fetch', '--prune'], 90000)) } : null))
    );
    invalidateStatus(ws.id);
    return send(res, 200, { ok: true, failed: results.filter((r) => r && !r.ok).map((r) => ({ dir: r.dir, error: r.stderr.trim().split('\n').pop() })) });
  }
  if (p === '/api/diff' && req.method === 'GET') {
    const ws = getWs(q.ws);
    return send(res, 200, await fileDiff(ws, q.repo || '', q.file, q.orig || null, q.kind, q.ignoreWs === '1', q.area));
  }
  if (p === '/api/file' && req.method === 'GET') {
    return send(res, 200, await rawFile(getWs(q.ws), q.repo || '', q.file, q.area));
  }
  if (p === '/api/branches' && req.method === 'GET') {
    return send(res, 200, await listBranches(repoDir(getWs(q.ws), q.repo || '')));
  }
  if (p === '/api/log' && req.method === 'GET') {
    return send(res, 200, await commitLog(repoDir(getWs(q.ws), q.repo || ''), Math.min(+q.n || 40, 200)));
  }
  if (p === '/api/show' && req.method === 'GET') {
    if (!/^[0-9a-f]{4,40}$/i.test(q.hash || '')) throw httpError(400, 'Bad commit hash');
    const r = await git(repoDir(getWs(q.ws), q.repo || ''), ['show', '-M', '--stat', '-p', '--no-ext-diff', ...(q.ignoreWs === '1' ? ['-w'] : []), '--format=commit %H%nAuthor: %an <%ae>%nDate:   %cd%n%n    %s%n%b', q.hash]);
    return send(res, 200, { text: r.stdout || cleanErr(r.stderr) });
  }
  if (p === '/api/git' && req.method === 'POST') {
    const b = await readBody(req);
    const ws = getWs(b.ws);
    try { return send(res, 200, await gitOp(ws, b)); } finally { invalidateStatus(ws.id); }
  }
  if (p === '/api/git/bulk-checkout' && req.method === 'POST') {
    const b = await readBody(req);
    const results = await Promise.all(
      (b.targets || []).map(async (t) => {
        try {
          const ws = getWs(t.ws);
          const dir = repoDir(ws, t.repo || '');
          if (!(await exists(path.join(dir, '.git')))) return { ...t, ok: false, error: 'not cloned' };
          return { ...t, ...(await doCheckout(dir, String(b.branch || '').trim(), { stash: !!b.stash, createIfMissing: !!b.create })) };
        } catch (e) {
          return { ...t, ok: false, error: e.message };
        }
      })
    );
    invalidateStatus();
    return send(res, 200, { results });
  }
  if (p === '/api/ai/commit-message' && req.method === 'POST') {
    const b = await readBody(req);
    return send(res, 200, { message: await aiCommitMessage(repoDir(getWs(b.ws), b.repo || '')) });
  }
  // ---- gitlab
  if (p === '/api/gitlab/status' && req.method === 'GET') {
    const c = gitlab.loadSecrets();
    let suggested = '';
    if (!c && config.workspaces[0]) {
      const r = await git(config.workspaces[0].path, ['remote', 'get-url', 'origin']);
      const parsed = gitlab.parseRemote(r.stdout.trim());
      const scheme = /^http:\/\//i.test(r.stdout.trim()) ? 'http' : 'https';
      if (parsed) suggested = `${scheme}://${parsed.host}`;
    }
    return send(res, 200, { configured: !!c, base: c?.base || suggested, user: c?.user || '' });
  }
  if (p === '/api/gitlab/connect' && req.method === 'POST') {
    const b = await readBody(req);
    const prev = gitlab.loadSecrets();
    const base = gitlab.normBase(b.base || prev?.base);
    const typed = String(b.token || '').trim();
    // The saved token belongs to the saved address; it is never sent to a different one.
    const creds = { base, token: typed || (prev?.base === base ? prev.token : '') || '' };
    if (!creds.token) throw httpError(400, 'Please enter a personal access token.');
    const me = await gitlab.gl(creds, '/user');
    gitlab.saveSecrets({ ...creds, user: me.username });
    gitlab.clearCache();
    return send(res, 200, { ok: true, user: me.name, username: me.username });
  }
  if (p === '/api/gitlab/disconnect' && req.method === 'POST') {
    gitlab.saveSecrets(null);
    gitlab.clearCache();
    return send(res, 200, { ok: true });
  }
  if (p === '/api/gitlab/mine' && req.method === 'GET') {
    return send(res, 200, await gitlab.myMrs(gitlab.loadSecrets(), q.force === '1'));
  }
  if ((mm = m(/^\/api\/gitlab\/mr\/(\d+)\/(\d+)\/diff$/)) && req.method === 'GET') {
    return send(res, 200, await gitlab.mrDiffText(gitlab.loadSecrets(), Number(mm[1]), Number(mm[2]), 2e6));
  }
  if ((mm = m(/^\/api\/gitlab\/mr\/(\d+)\/(\d+)$/)) && req.method === 'GET') {
    return send(res, 200, await gitlab.mrDetail(gitlab.loadSecrets(), Number(mm[1]), Number(mm[2])));
  }
  if ((mm = m(/^\/api\/gitlab\/mr\/(\d+)\/(\d+)\/note$/)) && req.method === 'POST') {
    const b = await readBody(req);
    return send(res, 200, await gitlab.addMrNote(gitlab.loadSecrets(), Number(mm[1]), Number(mm[2]), b.text));
  }
  if (p === '/api/gitlab/branch-mrs' && req.method === 'GET') {
    const creds = gitlab.loadSecrets();
    if (!creds) return send(res, 200, { configured: false, repos: {} });
    const ws = getWs(q.ws);
    const subs = await listSubmodules(ws.path);
    const repos = {};
    await Promise.all(['', ...subs.map((s) => s.path)].map(async (rel) => {
      const info = await gitlabProject(ws, rel, creds);
      if (!info) return;
      try { repos[rel] = { project: info.project, branch: info.branch, mr: await gitlab.mrForBranch(creds, info.project, info.branch) }; }
      catch (e) { repos[rel] = { project: info.project, branch: info.branch, error: e.message }; }
    }));
    return send(res, 200, { configured: true, repos });
  }
  if (p === '/api/gitlab/create-mr' && req.method === 'POST') {
    const b = await readBody(req);
    const creds = gitlab.loadSecrets();
    const ws = getWs(b.ws);
    const info = await gitlabProject(ws, b.repo || '', creds);
    if (!info) throw httpError(400, 'No GitLab project found for this repo (its origin is not on GitLab, or you are on a main branch).');
    const target = String(b.target || '').trim();
    if (!(await validBranch(info.dir, target))) throw httpError(400, 'The target branch name is not valid.');
    if (!(await refExists(info.dir, `origin/${info.branch}`))) throw httpError(400, `Branch "${info.branch}" is not on GitLab yet. Click ⇡ Push first.`);
    const title = String(b.title || '').trim();
    if (!title) throw httpError(400, 'Please enter a title for the merge request.');
    const mr = await gitlab.createMr(creds, info.project, { source: info.branch, target, title, description: String(b.description || ''), removeSource: !!b.removeSource, draft: !!b.draft });
    return send(res, 200, { ok: true, mr });
  }

  // ---- gitlab: AI on an MR (runs as a normal agent job, so output streams into the AI dock)
  if (p === '/api/gitlab/mr-ai' && req.method === 'POST') {
    const b = await readBody(req);
    const creds = gitlab.loadSecrets();
    if (!creds) throw httpError(400, 'GitLab is not connected.');
    const mr = await gitlab.getMr(creds, Number(b.projectId), Number(b.iid));
    mr.project ||= String(b.project || '');
    const local = await findLocalRepo(mr.project);
    if (!local) throw httpError(400, `No local copy of “${mr.project}” was found in your folders. The AI needs the code to read.`);
    const model = validModel(String(b.model || '')) ? b.model : '';
    const head = `GitLab merge request !${mr.iid} "${mr.title}" in ${mr.project}\nBranch: ${mr.source} → ${mr.target}${mr.behind ? ` (source is ${mr.behind} commits behind target)` : ''}${mr.conflicts ? ' — HAS CONFLICTS' : ''}\nURL: ${mr.url}\n`;
    const lang = 'Reply in simple, plain English that a beginner can understand. Do NOT modify any files.';
    let prompt, label;
    if (b.action === 'pipeline') {
      if (!mr.pipeline?.id) throw httpError(400, 'This merge request has no pipeline.');
      const logs = await gitlab.failedJobLogs(creds, mr.projectId, mr.pipeline.id);
      if (!logs.length) throw httpError(400, 'No failed job was found in the pipeline.');
      prompt = `${head}\nThe CI pipeline failed. Using the job logs below and the code in this repository, explain the root cause and give the exact fix (files, lines, commands). Say if it looks flaky/infra rather than caused by this MR. ${lang}\n\n` +
        logs.map((j) => `=== Failed job: ${j.name} (stage ${j.stage}) ===\n${j.log}`).join('\n\n');
      label = `🔧 Explain pipeline failure — MR !${mr.iid} (${mr.source} → ${mr.target})`;
    } else {
      const diff = await gitlab.mrDiffText(creds, mr.projectId, mr.iid);
      const question = String(b.question || '').trim();
      prompt = b.action === 'ask'
        ? `${head}\nQuestion about this MR: ${question}\nYou can read the repository for context. ${lang}\n\nMR diff (${diff.files} files):\n${diff.text}`
        : `${head}\nReview this merge request like a senior reviewer: bugs, risky logic, missing null/edge-case handling, missing tests, and anything inconsistent with the surrounding code (read the repository files for context). Group by severity, cite file:line. End with a one-line verdict (merge / fix first). ${lang}\n\nMR diff (${diff.files} files):\n${diff.text}`;
      if (b.action === 'ask' && !question) throw httpError(400, 'Please type your question.');
      label = b.action === 'ask' ? `💬 MR !${mr.iid}: ${question}` : `🔍 Review MR !${mr.iid} — ${mr.title} (${mr.source} → ${mr.target})`;
    }
    const job = createJob({ wsId: local.wsId, repo: local.repo, prompt, displayPrompt: label, agent: 'claude', mode: 'plan', model });
    return send(res, 200, { job: jobSummary(job) });
  }
  if (p === '/api/gitlab/update-mr' && req.method === 'POST') {
    const b = await readBody(req);
    const creds = gitlab.loadSecrets();
    if (!creds) throw httpError(400, 'GitLab is not connected.');
    const mr = await gitlab.getMr(creds, Number(b.projectId), Number(b.iid));
    mr.project ||= String(b.project || '');
    const r = await automation.updateMr(mr, { strategy: b.strategy === 'rebase' ? 'rebase' : 'merge', dryRun: !!b.dryRun });
    gitlab.clearCache();
    invalidateStatus();
    return send(res, 200, r);
  }

  // ---- automations
  if (p === '/api/automations' && req.method === 'GET') return send(res, 200, automation.list());
  if (p === '/api/automations' && req.method === 'POST') return send(res, 200, { ok: true, rule: automation.save(await readBody(req)) });
  if (p === '/api/automations/log' && req.method === 'DELETE') { automation.clearLog(); return send(res, 200, { ok: true }); }
  if ((mm = m(/^\/api\/automations\/([^/]+)\/run$/)) && req.method === 'POST') {
    const b = await readBody(req);
    return send(res, 200, await automation.run(decodeURIComponent(mm[1]), { dryRun: !!b.dryRun }));
  }
  if ((mm = m(/^\/api\/automations\/([^/]+)$/)) && req.method === 'DELETE') {
    automation.remove(decodeURIComponent(mm[1]));
    return send(res, 200, { ok: true });
  }

  // ---- jira
  if (p === '/api/jira/status' && req.method === 'GET') {
    const c = jira.loadSecrets();
    return send(res, 200, { configured: !!c, site: c?.site || '', email: c?.email || '', dashboards: config.jiraDashboards });
  }
  if (p === '/api/jira/connect' && req.method === 'POST') {
    const b = await readBody(req);
    const prev = jira.loadSecrets();
    const site = jira.normSite(b.site || prev?.site);
    const creds = {
      site,
      email: String(b.email || prev?.email || '').trim(),
      token: String(b.token || '').trim() || (prev?.site === site ? prev.token : '') || '',
    };
    if (!creds.email || !creds.token) throw httpError(400, 'Please enter both your email and API token.');
    const me = await jira.jiraFetch(creds, '/rest/api/3/myself');
    jira.saveSecrets(creds);
    jira.clearCache();
    if (!config.jiraBaseUrl) { config.jiraBaseUrl = `${creds.site}/browse/`; saveConfig(config); }
    return send(res, 200, { ok: true, user: me.displayName });
  }
  if (p === '/api/jira/disconnect' && req.method === 'POST') {
    jira.saveSecrets(null);
    jira.clearCache();
    return send(res, 200, { ok: true });
  }
  if (p === '/api/jira/dashboards' && req.method === 'POST') {
    const b = await readBody(req);
    config.jiraDashboards = [...new Set((b.dashboards || []).map((d) => String(d).match(/(\d+)\s*$/)?.[1]).filter(Boolean))];
    saveConfig(config);
    return send(res, 200, { ok: true, dashboards: config.jiraDashboards });
  }
  if (p === '/api/jira/dashboard' && req.method === 'GET') {
    return send(res, 200, await jira.dashboard(jira.loadSecrets(), q.id, q.force === '1', q.mine !== '0'));
  }
  if (p === '/api/jira/mine' && req.method === 'GET') {
    return send(res, 200, await jira.myIssues(jira.loadSecrets(), q.force === '1'));
  }
  if ((mm = m(/^\/api\/jira\/issue\/([A-Za-z][A-Za-z0-9_]*-\d+)$/)) && req.method === 'GET') {
    return send(res, 200, await jira.issueDetail(jira.loadSecrets(), mm[1]));
  }
  if ((mm = m(/^\/api\/jira\/issue\/([A-Za-z][A-Za-z0-9_]*-\d+)\/comment$/)) && req.method === 'POST') {
    const b = await readBody(req);
    return send(res, 200, await jira.addIssueComment(jira.loadSecrets(), mm[1], b.text));
  }
  if ((mm = m(/^\/api\/jira\/issue\/([A-Za-z][A-Za-z0-9_]*-\d+)\/transition$/)) && req.method === 'POST') {
    const b = await readBody(req);
    return send(res, 200, await jira.transitionIssue(jira.loadSecrets(), mm[1], b.id));
  }
  if ((mm = m(/^\/api\/jira\/attachment\/(\d+)$/)) && req.method === 'GET') {
    const f = await jira.attachment(jira.loadSecrets(), mm[1]);
    // Only plain pictures are shown in the page; anything else (HTML, SVG…) is a download.
    const picture = /^image\/(png|jpe?g|gif|webp)$/i.test(f.type);
    res.writeHead(200, { 'Content-Type': picture ? f.type : 'application/octet-stream', 'Content-Disposition': picture ? 'inline' : 'attachment', 'Cache-Control': 'max-age=3600', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox" });
    return res.end(f.data);
  }
  if (p === '/api/jira/icon' && req.method === 'GET') {
    const i = await jira.icon(jira.loadSecrets(), q.url);
    res.writeHead(200, { 'Content-Type': i.type, 'Cache-Control': 'max-age=86400', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox" });
    return res.end(i.data);
  }

  if (p === '/api/config/settings' && req.method === 'POST') {
    const b = await readBody(req);
    if (b.jiraBaseUrl !== undefined) {
      const u = String(b.jiraBaseUrl || '').trim();
      if (u && !/^https?:\/\//i.test(u)) throw httpError(400, 'The Jira URL must start with http:// or https://');
      config.jiraBaseUrl = u;
    }
    if (b.editor !== undefined) config.editor = b.editor === 'cursor' ? 'cursor' : 'code';
    if (b.hubUrl !== undefined) {
      const u = String(b.hubUrl || '').trim().replace(/\/+$/, '');
      if (u && !/^https?:\/\/[^\s]+$/i.test(u)) throw httpError(400, 'The RunnerHub URL must start with http:// or https://');
      config.hubUrl = u;
    }
    if (b.hubTokenFile !== undefined) config.hubTokenFile = String(b.hubTokenFile || '').trim();
    if (b.commitModel !== undefined) {
      const m = String(b.commitModel || '').trim();
      if (m && !validModel(m)) throw httpError(400, 'The model name is not valid.');
      config.commitModel = m;
    }
    saveConfig(config);
    return send(res, 200, { ok: true });
  }
  if (p === '/api/open' && req.method === 'POST') {
    const b = await readBody(req);
    const ws = getWs(b.ws);
    const dir = repoDir(ws, b.repo || '');
    const file = b.file ? fileInRepo(dir, b.file) : null;
    const line = Number.isInteger(b.line) && b.line > 0 ? b.line : null;
    const app = !b.app || b.app === 'editor' ? config.editor || 'code' : b.app;
    if (!['code', 'cursor', 'explorer', 'terminal'].includes(app)) throw httpError(400, 'Unknown app');
    openIn(app, dir, file, line);
    return send(res, 200, { ok: true, app });
  }
  if (p === '/api/browse' && req.method === 'POST') return send(res, 200, { path: await browseFolder() });
  if (p === '/api/scan' && req.method === 'POST') {
    const b = await readBody(req);
    const repos = await scanForRepos(String(b.path || ''));
    return send(res, 200, { repos: repos.map((r) => ({ path: r, added: config.workspaces.some((w) => norm(w.path) === norm(r)) })) });
  }

  // ---- agents
  if (p === '/api/agent/run' && req.method === 'POST') {
    const b = await readBody(req);
    const prompt = String(b.prompt || '').trim();
    if (!prompt) throw httpError(400, 'Prompt is empty');
    const agent = ['codex', 'cursor'].includes(b.agent) ? b.agent : 'claude';
    const mode = ['plan', 'acceptEdits', 'bypassPermissions', 'default'].includes(b.mode) ? b.mode : 'acceptEdits';
    const model = String(b.model || '').trim();
    if (model && !validModel(model)) throw httpError(400, 'The model name is not valid.');
    const created = (b.targets || []).map((t) => jobSummary(createJob({ wsId: t.wsId, repo: t.repo || '', prompt, agent, mode, model })));
    return send(res, 200, { jobs: created });
  }
  // ---- run panel (start / stop backend projects, SharpSync, npm start)
  if (p === '/api/run/profiles' && req.method === 'GET') {
    const ws = getWs(q.ws);
    return send(res, 200, { profiles: await runner.profiles(ws, q.force === '1'), statuses: runner.statuses() });
  }
  if (p === '/api/run/status' && req.method === 'GET') return send(res, 200, { statuses: runner.statuses() });
  if (p === '/api/run/config' && req.method === 'GET') {
    const ws = getWs(q.ws);
    const prof = await runner.findProfile(ws, String(q.id || ''));
    if (!prof) throw httpError(404, 'This run profile was not found. Click Find projects.');
    return send(res, 200, await appConfig.read(prof, ws.path));
  }
  if (p === '/api/run/config' && req.method === 'POST') {
    const b = await readBody(req);
    const ws = getWs(b.ws);
    const prof = await runner.findProfile(ws, String(b.id || ''));
    if (!prof) throw httpError(404, 'This run profile was not found. Click Find projects.');
    return send(res, 200, await appConfig.save(prof, b.revision, b.changes, ws.path));
  }
  if (p === '/api/run/env' && req.method === 'GET') {
    const ws = getWs(q.ws);
    const prof = await runner.findProfile(ws, String(q.id || ''));
    if (!prof) throw httpError(404, 'This run profile was not found. Click Find projects.');
    return send(res, 200, await envConfig.read(prof, ws.path, q.file));
  }
  if (p === '/api/run/env' && req.method === 'POST') {
    const b = await readBody(req);
    const ws = getWs(b.ws);
    const prof = await runner.findProfile(ws, String(b.id || ''));
    if (!prof) throw httpError(404, 'This run profile was not found. Click Find projects.');
    return send(res, 200, await envConfig.save(prof, ws.path, b.file, b.revision, b.changes));
  }
  // ---- Python projects: environment check, settings the user can override, and setup (venv, packages, .env)
  if (p === '/api/run/python' && req.method === 'GET') {
    const ws = getWs(q.ws);
    const prof = await runner.findProfile(ws, String(q.id || ''));
    if (!prof || prof.kind !== 'python') throw httpError(404, 'This Python project was not found. Click Find projects.');
    const busy = !runner.isActive(prof.id) && prof.port ? await runner.portBusy(prof.port) : false;
    return send(res, 200, {
      check: await pythonProject.check(prof, { portBusy: busy }),
      settings: pythonProject.settingsOf(prof.id),
      defaults: pythonProject.defaults(prof),
      running: runner.isActive(prof.id),
    });
  }
  if (p === '/api/run/python/settings' && req.method === 'POST') {
    const b = await readBody(req);
    const ws = getWs(b.ws);
    const prof = await runner.findProfile(ws, String(b.id || ''));
    if (!prof || prof.kind !== 'python') throw httpError(404, 'This Python project was not found. Click Find projects.');
    const settings = pythonProject.saveSettings(prof, b.settings || {});
    pythonProject.describe(prof);
    return send(res, 200, { ok: true, settings, profile: { id: prof.id, port: prof.port, url: prof.url, detail: prof.detail, custom: prof.custom } });
  }
  if (p === '/api/run/python/setup' && req.method === 'POST') {
    const b = await readBody(req);
    const ws = getWs(b.ws);
    const prof = await runner.findProfile(ws, String(b.id || ''));
    if (!prof || prof.kind !== 'python') throw httpError(404, 'This Python project was not found. Click Find projects.');
    if (b.action === 'create-env') return send(res, 200, await pythonProject.createEnv(prof));
    if (!['create-venv', 'install-deps', 'setup-all'].includes(b.action)) throw httpError(400, 'Unknown setup action.');
    if (runner.isActive(prof.id)) throw httpError(409, 'Stop the project first.');
    const steps = await pythonProject.setupSteps(prof, b.action);
    return send(res, 200, { ok: true, status: await runner.setup(prof, steps), steps: steps.map((x) => x.label) });
  }
  if (p === '/api/run/start' && req.method === 'POST') {
    const b = await readBody(req);
    const ws = getWs(b.ws);
    const prof = await runner.findProfile(ws, String(b.id || ''));
    if (!prof) throw httpError(404, 'This run profile was not found. Click Refresh.');
    if (prof.kind === 'sharpsync' && !b.confirmed) throw httpError(400, 'SharpSync changes databases, so it needs your confirmation.');
    try {
      return send(res, 200, { ok: true, status: await runner.start(prof, { region: b.region, ignorePort: !!b.ignorePort }) });
    } catch (e) {
      return send(res, e.status || 500, { error: e.message, portBusy: !!e.portBusy });
    }
  }
  if (p === '/api/run/debug' && req.method === 'POST') {
    const b = await readBody(req);
    return send(res, 200, await runner.debug(String(b.id || '')));
  }
  if (p === '/api/run/stop' && req.method === 'POST') {
    const b = await readBody(req);
    return send(res, 200, { ok: runner.stop(String(b.id || '')) });
  }
  if (p === '/api/run/clear' && req.method === 'POST') {
    runner.clearLog(String((await readBody(req)).id || ''));
    return send(res, 200, { ok: true });
  }
  if (p === '/api/run/stream' && req.method === 'GET') return runner.stream(String(q.id || ''), req, res);

  // ---- factory (read-only board of the software-factory skill + RunnerHub proxy; token stays on the server)
  if (p === '/api/factory/tickets' && req.method === 'GET') return send(res, 200, await factory.listTickets());
  if (p === '/api/factory/ticket' && req.method === 'GET') return send(res, 200, await factory.readTicket(q.id));
  if (p === '/api/factory/stream' && req.method === 'GET') return factory.stream(req, res);
  if (p === '/api/factory/hub/jobs' && req.method === 'GET') return send(res, 200, await factory.hubJobs(q.ticket));
  if (p === '/api/factory/hub/job' && req.method === 'GET') return send(res, 200, await factory.hubJob(q.id, q.part));
  if (p === '/api/factory/delete' && req.method === 'POST') {
    const b = await readBody(req);
    try {
      return send(res, 200, await factory.deleteTicket(b.id, { cancelJobs: b.cancelJobs === true }));
    } catch (e) {
      return send(res, e.status || 500, { error: e.message, cancelled: e.cancelled || [] });
    }
  }
  if (p === '/api/factory/clear-finished' && req.method === 'POST') return send(res, 200, await factory.clearFinished());

  // Lets the page notice when the server code was changed after this server started (restart needed).
  if (p === '/api/version' && req.method === 'GET') {
    let changedAt = 0;
    // The installed desktop app only changes when it is installed again, which restarts it.
    for (const f of DESKTOP ? [] : ['server.js', 'store.js', 'jira.js', 'gitlab.js', 'automation.js', 'runner.js', 'factory.js', 'python-project.js']) {
      try { changedAt = Math.max(changedAt, fs.statSync(path.join(ROOT, f)).mtimeMs); } catch {}
    }
    return send(res, 200, { startedAt: SERVER_STARTED, codeChangedAt: changedAt, outdated: changedAt > SERVER_STARTED + 1000 });
  }
  if (p === '/api/agent/auth' && req.method === 'GET') return send(res, 200, await claudeAuth(q.force === '1'));
  if (p === '/api/agent/skills' && req.method === 'GET') {
    const ws = getWs(q.ws);
    const dirs = [...new Set([repoDir(ws, q.repo || ''), path.resolve(ws.path)])];
    const agent = ['claude', 'cursor', 'codex'].includes(q.agent) ? q.agent : 'claude';
    return send(res, 200, { skills: await listAgentSkills(agent, dirs) });
  }
  if (p === '/api/agent/files' && req.method === 'GET') {
    const dir = repoDir(getWs(q.ws), q.repo || '');
    if (!(await exists(path.join(dir, '.git')))) return send(res, 200, { files: [] });
    return send(res, 200, { files: rankFiles(await repoFiles(dir), String(q.q || '')) });
  }
  if (p === '/api/agent/models' && req.method === 'GET') return send(res, 200, await listAgentModels(q.agent, q.force === '1'));
  if (p === '/api/jobs' && req.method === 'GET') return send(res, 200, [...jobs.values()].map(jobSummary));
  if (p === '/api/jobs' && req.method === 'DELETE') {
    for (const [id, j] of jobs) if (!j.proc) jobs.delete(id);
    return send(res, 200, { ok: true });
  }
  if (p === '/api/jobs/stream' && req.method === 'GET') return streamJobs(req, res);
  if ((mm = m(/^\/api\/jobs\/([^/]+)\/stop$/)) && req.method === 'POST') {
    const job = jobs.get(mm[1]);
    if (job) killJob(job);
    return send(res, 200, { ok: true });
  }
  if ((mm = m(/^\/api\/jobs\/([^/]+)\/followup$/)) && req.method === 'POST') {
    const job = jobs.get(mm[1]);
    if (!job) throw httpError(404, 'Job not found');
    if (job.proc || job.status === 'running') throw httpError(409, 'Agent is still running');
    const b = await readBody(req);
    const prompt = String(b.prompt || '').trim();
    if (!prompt) throw httpError(400, 'Prompt is empty');
    runAgentProcess(job, prompt, true);
    return send(res, 200, jobSummary(job));
  }
  if ((mm = m(/^\/api\/jobs\/([^/]+)$/)) && req.method === 'DELETE') {
    const job = jobs.get(mm[1]);
    if (job) { jobs.delete(job.id); killJob(job); } // removed first, so nothing more is sent about it
    return send(res, 200, { ok: true });
  }

  send(res, 404, { error: 'Unknown endpoint' });
}

// ---------------------------------------------------------------- "/" skills & commands, "@" files
// Skills  = folders with a SKILL.md (front matter: name, description).
// Commands = *.md files (custom slash commands / prompts).
// "native" items are ones the agent loads by itself, so we insert "/name". Others (the shared .agents/skills
// folder, which is not linked for Claude on Windows) are inserted as a plain instruction to read the file.
function parseFrontMatter(text) {
  const m = text.match(/^---\s*\r?\n([\s\S]*?)\r?\n---/);
  const fm = {};
  if (m) for (const line of m[1].split(/\r?\n/)) { const kv = line.match(/^(\w[\w-]*):\s*(.*)$/); if (kv) fm[kv[1]] = kv[2].replace(/^["']|["']$/g, '').trim(); }
  const body = m ? text.slice(m[0].length) : text;
  fm.firstLine = (body.split(/\r?\n/).map((l) => l.replace(/^#+\s*/, '').trim()).find((l) => l) || '').slice(0, 200);
  return fm;
}
async function scanSkills(base, source, native) {
  const out = [];
  const ents = await fsp.readdir(base, { withFileTypes: true }).catch(() => []);
  for (const e of ents) {
    if (!e.isDirectory()) continue;
    const file = path.join(base, e.name, 'SKILL.md');
    const text = await fsp.readFile(file, 'utf8').catch(() => null);
    if (text == null) continue;
    const fm = parseFrontMatter(text.slice(0, 4000));
    out.push({ kind: 'skill', name: fm.name || e.name, description: fm.description || fm.firstLine, source, native, file });
  }
  return out;
}
async function scanCommands(base, source, prefix = '') {
  const out = [];
  const ents = await fsp.readdir(base, { withFileTypes: true }).catch(() => []);
  for (const e of ents) {
    const p = path.join(base, e.name);
    if (e.isDirectory()) { out.push(...(await scanCommands(p, source, prefix + e.name + ':'))); continue; }
    if (!/\.md$/i.test(e.name)) continue;
    const fm = parseFrontMatter((await fsp.readFile(p, 'utf8').catch(() => '')).slice(0, 4000));
    out.push({ kind: 'command', name: prefix + e.name.replace(/\.md$/i, ''), description: fm.description || fm.firstLine, source, native: true, file: p });
  }
  return out;
}
const skillCache = new Map();
async function listAgentSkills(agent, dirs) {
  const key = agent + '|' + dirs.join('|');
  const hit = skillCache.get(key);
  if (hit && Date.now() - hit.t < 60e3) return hit.v;
  const home = os.homedir();
  const jobs = [];
  if (agent === 'claude') {
    jobs.push(scanSkills(path.join(home, '.claude', 'skills'), 'User', true), scanCommands(path.join(home, '.claude', 'commands'), 'User'));
    for (const d of dirs) jobs.push(scanSkills(path.join(d, '.claude', 'skills'), 'Project', true), scanCommands(path.join(d, '.claude', 'commands'), 'Project'));
  } else if (agent === 'cursor') {
    jobs.push(scanCommands(path.join(home, '.cursor', 'commands'), 'User'), scanSkills(path.join(home, '.cursor', 'skills'), 'User', true), scanSkills(path.join(home, '.cursor', 'skills-cursor'), 'Cursor built-in', true));
    for (const d of dirs) jobs.push(scanCommands(path.join(d, '.cursor', 'commands'), 'Project'), scanSkills(path.join(d, '.cursor', 'skills'), 'Project', true));
  } else if (agent === 'codex') {
    jobs.push(scanCommands(path.join(home, '.codex', 'prompts'), 'User', 'prompts:'), scanSkills(path.join(home, '.codex', 'skills'), 'User', true));
  }
  // Shared project skills used by all agents in this repo (AGENTS.md style).
  for (const d of dirs) jobs.push(scanSkills(path.join(d, '.agents', 'skills'), 'Project (.agents)', false));
  const all = (await Promise.all(jobs)).flat();
  const seen = new Set();
  const list = all.filter((s) => { const k = s.kind + '|' + s.name; if (seen.has(k)) return false; seen.add(k); return true; })
    .map((s) => ({
      ...s,
      insert: s.native ? `/${s.name} ` : `Use the "${s.name}" skill — read ${s.file.replace(/\\/g, '/')} first and follow it. `,
      file: undefined,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
  skillCache.set(key, { t: Date.now(), v: list });
  return list;
}

// Files for "@": tracked + new (not ignored) files of the chosen repo, cached for a minute.
const fileListCache = new Map();
async function repoFiles(dir) {
  const hit = fileListCache.get(dir);
  if (hit && Date.now() - hit.t < 60e3) return hit.v;
  const r = await gitQ(dir, ['ls-files', '-co', '--exclude-standard', '-z'], 60000);
  const v = r.stdout.split('\0').filter(Boolean);
  fileListCache.set(dir, { t: Date.now(), v });
  return v;
}
function rankFiles(files, q, limit = 40) {
  q = q.toLowerCase().replace(/\\/g, '/');
  if (!q) return files.slice(0, limit);
  const scored = [];
  for (const f of files) {
    const lf = f.toLowerCase();
    const base = lf.slice(lf.lastIndexOf('/') + 1);
    let score = -1;
    // first letters of the name parts: new-manual-timesheet.component.ts → "nmtct"
    const initials = base.split(/[-_.\s]+/).filter(Boolean).map((w) => w[0]).join('');
    if (base.startsWith(q)) score = 0;
    else if (base.includes(q)) score = 1;
    else if (q.length >= 2 && initials.startsWith(q)) score = 1.5;
    else if (lf.includes(q)) score = 2;
    else {
      // loose match on the file name only: letters in order (e.g. "ntmc" → new-manual-timesheet.component.ts)
      let i = 0;
      for (const ch of base) if (ch === q[i]) i++;
      if (i === q.length) score = 3;
    }
    if (score >= 0) scored.push([score, f.length, f]);
  }
  scored.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  return scored.slice(0, limit).map((x) => x[2]);
}

// ---------------------------------------------------------------- GitLab project → local clone
// Finds a folder (workspace root or submodule) whose `origin` points at the given GitLab project path.
let localRepoCache = { t: 0, map: null };
async function findLocalRepo(projectPath) {
  if (!localRepoCache.map || Date.now() - localRepoCache.t > 5 * 60e3) {
    const map = {};
    for (const ws of config.workspaces) {
      const subs = await listSubmodules(ws.path).catch(() => []);
      // Also look at folders that are their own git clone but are not in .gitmodules (e.g. auth-sharp).
      const nested = [];
      for (const e of await fsp.readdir(ws.path, { withFileTypes: true }).catch(() => [])) {
        if (e.isDirectory() && !e.name.startsWith('.') && !subs.some((s) => s.path === e.name) && (await exists(path.join(ws.path, e.name, '.git')))) nested.push(e.name);
      }
      for (const rel of ['', ...subs.map((s) => s.path), ...nested]) {
        const dir = path.resolve(ws.path, rel);
        if (!(await exists(path.join(dir, '.git')))) continue;
        const parsed = gitlab.parseRemote((await git(dir, ['remote', 'get-url', 'origin'])).stdout.trim());
        const key = parsed?.path?.toLowerCase();
        if (key && !map[key]) map[key] = { wsId: ws.id, repo: rel, dir };
      }
    }
    localRepoCache = { t: Date.now(), map };
  }
  return localRepoCache.map[String(projectPath || '').toLowerCase()] || null;
}

const { createRunner } = require('./runner');
const runner = createRunner({ cleanEnv, listSubmodules });
const { createFactory } = require('./factory');
const factory = createFactory({ getConfig: () => config });
const { createAutomation } = require('./automation');
const automation = createAutomation({
  git,
  gitlab,
  runClaudeOnce,
  getConfig: () => config,
  saveConfig: () => saveConfig(config),
  findLocalRepo,
  fallbackDir: store.DATA_DIR, // a real folder (the installed app's own files are inside an archive)
});

const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => {
    if (!res.headersSent) send(res, e.status || 500, { error: e.message });
    else res.end();
  });
});
// Resolves with the port once the server is listening; rejects when the port cannot be used.
function start(port = PORT) {
  return new Promise((resolve, reject) => {
    const onError = (e) => { server.removeListener('listening', onListening); reject(e); };
    const onListening = () => { server.removeListener('error', onError); resolve(server.address().port); };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, HOST);
  });
}
// Stop everything this server started (projects and agents), and wait until their processes are gone.
function shutdown() {
  runner.stopAll({ sync: true });
  for (const j of jobs.values()) killJob(j, { sync: true });
  factory.stopWatching();
}
// What would be interrupted by closing the dashboard now.
const activity = () => ({
  projects: runner.activeCount(),
  agents: [...jobs.values()].filter((j) => j.status === 'running' || j.status === 'stopping').length,
  automations: automation.list().rules.filter((r) => r.running).length,
});

module.exports = { start, shutdown, activity };

if (require.main === module) {
  start().then(
    (port) => console.log(`\n  Repo Dashboard running →  http://localhost:${port}\n`),
    (e) => {
      console.error(e.code === 'EADDRINUSE' ? `\n  Port ${PORT} is already in use — is the dashboard already running?\n` : e.message);
      process.exit(1);
    }
  );
  // Ctrl+C, closing the console window and Ctrl+Break all stop the started projects and agents too.
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) process.on(sig, () => { shutdown(); process.exit(0); });
}
