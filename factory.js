// Factory tab: a read-only live board of the `software-factory` skill. The skill writes one JSON state file per
// ticket (C:\Users\<you>\.agents\factory\state\<TICKET>.json); this module reads those files, pushes changes to the
// browser over SSE, and proxies RunnerHub's REST API so the page can show job patches and stdout.
// The RunnerHub token is read here, on the server, and is never sent to the browser or written to a log.
'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');

const DEFAULT_STATE_DIR = path.join(os.homedir(), '.agents', 'factory', 'state');
const DEFAULT_HUB_URL = 'http://192.168.6.122:8080';
const DEFAULT_TOKEN_FILE = 'C:\\fjsecrets\\hub_token.txt';
const TICKET_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const MAX_STATE_BYTES = 5e6;
const MAX_TEXT_BYTES = 4e6; // patch / stdout passed to the browser
const STDOUT_TAIL_BYTES = 128e3;
const HUB_TIMEOUT_MS = 8000;
const POLL_MS = 3000;
const DEBOUNCE_MS = 250;
const STAGES = ['Preflight', 'Analyse', 'Spec', 'Gate 1', 'Plan', 'Gate 2', 'Build', 'Review', 'MR'];
const ACTIVE_JOB = /^(queued|running)$/i;
const stageKey = (n) => String(n || '').toLowerCase().replace(/\s+/g, '');
const isTicketFile = (n) => n.toLowerCase().endsWith('.json') && TICKET_RE.test(n.slice(0, -5)); // skips .trash, *.tmp, dot-files

// Finished = every pipeline stage is in the file and done/skipped (a half-written file with only a few
// stages never counts), and nothing is waiting on the user.
function isFinished(s) {
  if (!s || s.error || s.waitingOn) return false;
  const by = new Map((Array.isArray(s.stages) ? s.stages : []).filter((x) => x && x.name).map((x) => [stageKey(x.name), String(x.status || '')]));
  return STAGES.every((n) => /^(done|skipped)$/i.test(by.get(stageKey(n)) || ''));
}

function createFactory({ getConfig }) {
  const cfg = () => getConfig() || {};
  const stateDir = () => cfg().factoryStateDir || DEFAULT_STATE_DIR;
  const hubUrl = () => String(cfg().hubUrl || DEFAULT_HUB_URL).replace(/\/+$/, '');
  const tokenFile = () => cfg().hubTokenFile || DEFAULT_TOKEN_FILE;
  const err = (status, msg, extra) => Object.assign(new Error(msg), { status }, extra || {});

  // ---------------------------------------------------------------- state files
  function checkId(id) {
    const t = String(id || '');
    if (!TICKET_RE.test(t)) throw err(400, 'Invalid ticket id');
    return t;
  }
  async function readTicket(id) {
    const t = checkId(id);
    const file = path.join(stateDir(), `${t}.json`);
    const st = await fsp.stat(file).catch(() => null);
    if (!st) throw err(404, `No state file for ${t}`);
    if (st.size > MAX_STATE_BYTES) return { ticket: t, error: 'State file is too large to show' };
    const text = await fsp.readFile(file, 'utf8').catch((e) => { throw err(500, e.message); });
    try {
      const s = JSON.parse(text.replace(/^\uFEFF/, ''));
      if (!s || typeof s !== 'object' || Array.isArray(s)) throw new Error('not an object');
      return { ...s, ticket: s.ticket || t, fileMtime: st.mtimeMs };
    } catch (e) {
      // The skill may be half-way through writing the file; the next change event will bring the good version.
      return { ticket: t, error: `State file is not valid JSON (${e.message})`, fileMtime: st.mtimeMs };
    }
  }
  function summarize(s) {
    const tasks = (Array.isArray(s.slices) ? s.slices : []).flatMap((sl) => (Array.isArray(sl?.tasks) ? sl.tasks : []));
    const by = (re) => tasks.filter((t) => re.test(String(t?.status || ''))).length;
    return {
      ticket: s.ticket, title: s.title || '', stage: s.stage || '', updatedAt: s.updatedAt || (s.fileMtime ? new Date(s.fileMtime).toISOString() : ''),
      harness: s.harness || '', workspace: s.workspace || '', error: s.error || '',
      waitingOn: s.waitingOn && typeof s.waitingOn === 'object' ? { kind: s.waitingOn.kind || '', text: s.waitingOn.text || '' } : null,
      done: isFinished(s),
      tasks: { total: tasks.length, done: by(/^(done|passed|applied|merged|ok)$/i), running: by(/^(running|queued|submitted|applying|testing)$/i), failed: by(/^(failed|error|rejected|killed)$/i) },
    };
  }
  async function listTickets() {
    const dir = stateDir();
    const names = await fsp.readdir(dir).catch(() => null);
    if (!names) return { dir, exists: false, tickets: [] };
    const ids = names.filter(isTicketFile).map((n) => n.slice(0, -5));
    const tickets = (await Promise.all(ids.map((id) => readTicket(id).then(summarize, () => null)))).filter(Boolean);
    tickets.sort((a, b) => (!!b.waitingOn - !!a.waitingOn) || String(b.updatedAt).localeCompare(String(a.updatedAt)));
    return { dir, exists: true, tickets };
  }

  // ---------------------------------------------------------------- live updates (SSE)
  const clients = new Set();
  let watcher = null, pollTimer = null, debounce = null, lastSig = new Map(), watchedDir = null;

  async function signature() {
    const dir = stateDir();
    const sig = new Map();
    const names = await fsp.readdir(dir).catch(() => null);
    if (!names) return { sig, exists: false };
    await Promise.all(names.filter(isTicketFile).map(async (n) => {
      const st = await fsp.stat(path.join(dir, n)).catch(() => null);
      if (st) sig.set(n.slice(0, -5), `${st.mtimeMs}:${st.size}`);
    }));
    return { sig, exists: true };
  }
  let checking = false, again = false;
  async function check() {
    if (checking) { again = true; return; }
    checking = true;
    try {
      const { sig, exists } = await signature();
      ensureWatch(exists);
      const changed = [];
      for (const [k, v] of sig) if (lastSig.get(k) !== v) changed.push(k);
      for (const k of lastSig.keys()) if (!sig.has(k)) changed.push(k);
      lastSig = sig;
      if (changed.length) broadcast({ changed, ...(await listTickets()) });
    } catch { /* keep polling */ } finally {
      checking = false;
      if (again) { again = false; check(); }
    }
  }
  function ensureWatch(exists) {
    const dir = stateDir();
    if (watcher && (watchedDir !== dir || !exists)) { try { watcher.close(); } catch {} watcher = null; }
    if (watcher || !exists) return;
    try {
      watcher = fs.watch(dir, () => { clearTimeout(debounce); debounce = setTimeout(check, DEBOUNCE_MS); });
      watcher.on('error', () => { try { watcher.close(); } catch {} watcher = null; });
      watchedDir = dir;
    } catch { watcher = null; } // polling below still works
  }
  function startWatching() {
    if (pollTimer) return;
    pollTimer = setInterval(check, POLL_MS); // fallback: fs.watch misses events on some drives / network folders
    check();
  }
  function stopWatching() {
    clearInterval(pollTimer); pollTimer = null;
    clearTimeout(debounce);
    if (watcher) { try { watcher.close(); } catch {} watcher = null; }
  }
  function broadcast(obj) {
    const data = `data: ${JSON.stringify(obj)}\n\n`;
    for (const c of clients) c.write(data);
  }
  async function stream(req, res) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    // Listen for "close" before the first await: a page that leaves during it must not stay registered.
    let closed = false;
    let ping = null;
    req.on('close', () => {
      closed = true;
      clearInterval(ping);
      clients.delete(res);
      if (!clients.size) stopWatching();
    });
    const first = await listTickets().catch((e) => ({ tickets: [], error: e.message }));
    lastSig = (await signature()).sig;
    if (closed) return;
    res.write(`data: ${JSON.stringify({ changed: [], ...first })}\n\n`);
    clients.add(res);
    startWatching();
    ping = setInterval(() => res.write(': ping\n\n'), 20000);
  }

  // ---------------------------------------------------------------- RunnerHub proxy
  async function token() {
    const f = tokenFile();
    const t = (await fsp.readFile(f, 'utf8').catch(() => '')).trim();
    if (!t) throw err(502, `RunnerHub token file not found or empty: ${f}`, { hub: true });
    return t;
  }
  const scrub = (text, tok) => (tok && text ? String(text).split(tok).join('***') : text);
  async function hubFetch(rel, { text = false, method = 'GET' } = {}) {
    const tok = await token();
    const url = hubUrl() + rel;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), HUB_TIMEOUT_MS);
    let r;
    try {
      r = await fetch(url, { method, headers: { Authorization: `Bearer ${tok}`, Accept: text ? 'text/plain, */*' : 'application/json' }, signal: ac.signal });
    } catch (e) {
      const why = e.name === 'AbortError' ? `no answer within ${HUB_TIMEOUT_MS / 1000}s` : (e.cause?.code || e.cause?.message || e.message);
      throw err(502, `RunnerHub is not reachable at ${hubUrl()} (${scrub(why, tok)})`, { hub: true });
    } finally { clearTimeout(timer); }
    const body = scrub(await r.text().catch(() => ''), tok);
    if (!r.ok) {
      let msg = body.slice(0, 300);
      try { msg = JSON.parse(body).error || msg; } catch {}
      if (r.status === 401 || r.status === 403) msg = 'the token was refused — check the token file';
      throw err(r.status === 404 ? 404 : 502, `RunnerHub ${r.status}: ${msg || r.statusText}`, { hub: true });
    }
    if (text) return body;
    try { return JSON.parse(body); } catch { throw err(502, 'RunnerHub sent a reply that is not JSON', { hub: true }); }
  }
  const JOB_FIELDS = ['id', 'status', 'lane', 'runner', 'model', 'owner', 'title', 'repo', 'branch', 'base', 'exit_code', 'timed_out', 'has_patch',
    'created', 'started', 'finished', 'error', 'error_class', 'queue_reason', 'retry_count', 'tokens_in', 'tokens_out', 'ticket'];
  const slim = (j) => Object.fromEntries(JOB_FIELDS.filter((k) => j[k] !== undefined).map((k) => [k, j[k]]));
  const itemsOf = (b) => (Array.isArray(b) ? b : Array.isArray(b?.items) ? b.items : Array.isArray(b?.jobs) ? b.jobs : []);

  async function hubJobs(ticket) {
    const t = ticket ? checkId(ticket) : '';
    const s = t ? await readTicket(t).catch(() => null) : null;
    const wanted = new Set((s?.slices || []).flatMap((sl) => sl?.tasks || []).map((x) => x?.hubJobId).filter((x) => x != null && x !== '').map(String));
    const all = itemsOf(await hubFetch('/api/jobs?limit=200'));
    const hay = (j) => `${j.ticket || ''} ${j.title || ''} ${j.branch || ''}`.toLowerCase();
    let jobs = t ? all.filter((j) => wanted.has(String(j.id)) || String(j.ticket || '') === t || hay(j).includes(t.toLowerCase())) : all;
    // Jobs older than the last 200 are fetched one by one (only the ones the state file names).
    const missing = [...wanted].filter((id) => /^\d+$/.test(id) && !jobs.some((j) => String(j.id) === id)).slice(0, 30);
    const extra = await Promise.all(missing.map((id) => hubFetch(`/api/jobs/${id}`).catch(() => null)));
    jobs = [...jobs, ...extra.filter(Boolean)].map(slim).sort((a, b) => (b.created || 0) - (a.created || 0));
    return { hubUrl: hubUrl(), jobs };
  }
  async function hubJob(id, part) {
    const jid = String(id || '');
    if (!/^\d{1,12}$/.test(jid)) throw err(400, 'Invalid job id');
    if (part === 'patch' || part === 'stdout') {
      let text = await hubFetch(`/api/jobs/${jid}/${part}`, { text: true });
      let truncated = false;
      if (part === 'stdout' && text.length > STDOUT_TAIL_BYTES) { text = text.slice(-STDOUT_TAIL_BYTES); truncated = true; }
      if (text.length > MAX_TEXT_BYTES) { text = text.slice(0, MAX_TEXT_BYTES); truncated = true; }
      return { id: jid, part, text, truncated };
    }
    const j = await hubFetch(`/api/jobs/${jid}`);
    return { id: jid, part: 'info', job: { ...slim(j), text: typeof j.text === 'string' ? j.text.slice(0, 20000) : j.text ?? null, stderr_tail: j.stderr_tail ?? null } };
  }

  // ---------------------------------------------------------------- delete (move to .trash, recoverable)
  // RunnerHub keeps its own job history (only an admin prune removes it), so "delete" means: stop the run's
  // queued/running hub jobs if asked, then move the state file to <stateDir>\.trash\<id>-<UTC stamp>.json.
  async function moveToTrash(t) {
    const dir = stateDir();
    const src = path.join(dir, `${t}.json`);
    if (!(await fsp.stat(src).catch(() => null))) throw err(404, `No state file for ${t}`);
    const trash = path.join(dir, '.trash');
    await fsp.mkdir(trash, { recursive: true });
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z'); // 20261119T073100Z
    let dest = path.join(trash, `${t}-${stamp}.json`);
    for (let i = 2; await fsp.stat(dest).catch(() => null); i++) dest = path.join(trash, `${t}-${stamp}-${i}.json`);
    await fsp.rename(src, dest);
    return dest;
  }
  async function activeJobs(t) {
    return (await hubJobs(t)).jobs.filter((j) => ACTIVE_JOB.test(String(j.status || '')));
  }
  async function deleteTicket(id, { cancelJobs = false } = {}) {
    const t = checkId(id);
    if (!(await fsp.stat(path.join(stateDir(), `${t}.json`)).catch(() => null))) throw err(404, `No state file for ${t}`);
    const cancelled = [];
    if (cancelJobs) {
      // If the hub cannot be asked, nothing is moved: the user wanted the jobs stopped first.
      let active;
      try { active = await activeJobs(t); } catch (e) { throw err(502, `Not deleted — could not check RunnerHub jobs: ${e.message}`); }
      const failed = [];
      for (const j of active) {
        try {
          const r = await hubFetch(`/api/jobs/${encodeURIComponent(j.id)}`, { method: 'DELETE' });
          cancelled.push({ id: j.id, status: j.status, killed: r?.killed !== false });
        } catch (e) { failed.push(`#${j.id}: ${e.message}`); }
      }
      if (failed.length) {
        throw err(502, `Not deleted — could not cancel ${failed.length} RunnerHub job(s): ${failed.join('; ')}${cancelled.length ? ` (cancelled: ${cancelled.map((c) => '#' + c.id).join(', ')})` : ''}`, { cancelled });
      }
    }
    const movedTo = await moveToTrash(t);
    check();
    return { ok: true, ticket: t, cancelled, movedTo };
  }
  async function clearFinished() {
    const dir = stateDir();
    const names = (await fsp.readdir(dir).catch(() => [])).filter(isTicketFile);
    const moved = [], failed = [];
    for (const n of names) {
      const t = n.slice(0, -5);
      const s = await readTicket(t).catch(() => null);
      if (!isFinished(s)) continue;
      try { moved.push({ ticket: t, movedTo: await moveToTrash(t) }); } catch (e) { failed.push({ ticket: t, error: e.message }); }
    }
    if (moved.length) check();
    return { ok: !failed.length, moved, failed, trash: path.join(dir, '.trash') };
  }

  return { listTickets, readTicket, stream, hubJobs, hubJob, deleteTicket, clearFinished, stateDir, hubUrl, tokenFile, stopWatching, defaults: { DEFAULT_STATE_DIR, DEFAULT_HUB_URL, DEFAULT_TOKEN_FILE } };
}

module.exports = { createFactory };
