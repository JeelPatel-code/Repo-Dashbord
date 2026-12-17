// GitLab helper: merge requests for the branches checked out in your folders, plus your own MR lists.
// The personal access token lives in secrets.json (git-ignored) in the data folder and is never sent to the browser.
'use strict';

const store = require('./store');

const loadSecrets = () => store.loadSecret('gitlab');
const saveSecrets = (gitlab) => store.saveSecret('gitlab', gitlab);

function err(status, msg) {
  const e = new Error(msg);
  e.status = status;
  return e;
}

function normBase(url) {
  let s = String(url || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
  const u = new URL(s);
  return `${u.protocol}//${u.host}`;
}

async function gl(creds, apiPath, { method = 'GET', body } = {}) {
  if (!creds) throw err(400, 'GitLab is not connected. Open the GitLab tab and click Connect.');
  const res = await store.httpFetch(creds.base + '/api/v4' + apiPath, {
    method,
    headers: { 'PRIVATE-TOKEN': creds.token, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch {}
  if (!res.ok) {
    const m = data?.message;
    const msg = typeof m === 'string' ? m : Array.isArray(m) ? m.join(' ') : m ? JSON.stringify(m) : data?.error || `${res.status} ${res.statusText}`;
    throw err(res.status === 401 ? 401 : res.status, res.status === 401 ? 'The GitLab token is wrong or has expired.' : msg);
  }
  return data;
}

// "http://gitlab.btl.com/brain-payroll/brain-payroll-web.git" or "git@gitlab.btl.com:group/repo.git" → { host, path }
function parseRemote(url) {
  const s = String(url || '').trim();
  let m = s.match(/^[a-z+]+:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+?)(?:\.git)?\/?$/i);
  if (m) return { host: m[1].toLowerCase(), path: m[2] };
  m = s.match(/^(?:[^@]+@)?([^:]+):(.+?)(?:\.git)?$/);
  if (m) return { host: m[1].toLowerCase(), path: m[2] };
  return null;
}
const hostOf = (base) => new URL(base).hostname.toLowerCase();

const cache = new Map();
async function cached(key, ttl, fn) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.t < ttl) return hit.v;
  const v = await fn();
  cache.set(key, { t: Date.now(), v });
  return v;
}
function clearCache() { cache.clear(); }

function slimMr(mr, detail) {
  const p = detail?.head_pipeline || mr.head_pipeline || null;
  return {
    iid: mr.iid,
    projectId: mr.project_id,
    title: mr.title,
    url: mr.web_url,
    state: mr.state,
    draft: !!(mr.draft || mr.work_in_progress),
    source: mr.source_branch,
    target: mr.target_branch,
    author: mr.author?.name || '',
    project: (mr.references?.full || '').replace(/!\d+$/, '') || '',
    updated: mr.updated_at,
    mergeStatus: detail?.detailed_merge_status || mr.detailed_merge_status || mr.merge_status || '',
    conflicts: !!(detail?.has_conflicts ?? mr.has_conflicts),
    pipeline: p ? { id: p.id, status: p.status, url: p.web_url } : null,
    comments: mr.user_notes_count || 0,
    // commits on the target branch that this MR's source branch does not have yet
    behind: typeof detail?.diverged_commits_count === 'number' ? detail.diverged_commits_count : null,
    rebaseInProgress: !!detail?.rebase_in_progress,
  };
}
const DETAIL_Q = '?include_diverged_commits_count=true&include_rebase_in_progress=true';

async function getMr(creds, projectId, iid) {
  const mr = await gl(creds, `/projects/${projectId}/merge_requests/${iid}${DETAIL_Q}`);
  return slimMr(mr, mr);
}

async function mrDetail(creds, projectId, iid) {
  if (!Number.isSafeInteger(projectId) || !Number.isSafeInteger(iid) || projectId < 1 || iid < 1) throw err(400, 'Invalid merge request.');
  const [raw, notes] = await Promise.all([
    gl(creds, `/projects/${projectId}/merge_requests/${iid}${DETAIL_Q}`),
    gl(creds, `/projects/${projectId}/merge_requests/${iid}/notes?per_page=100&sort=asc`),
  ]);
  return {
    ...slimMr(raw, raw), description: raw.description || '',
    reviewers: (raw.reviewers || []).map(x => x.name), assignees: (raw.assignees || []).map(x => x.name),
    labels: raw.labels || [], created: raw.created_at || '',
    notes: (notes || []).filter(x => !x.system).map(x => ({
      id: x.id, author: x.author?.name || '', body: x.body || '', created: x.created_at || '',
      // where a code review comment points, and whether its thread is resolved (null = a plain comment)
      where: x.position ? `${x.position.new_path || x.position.old_path}:${x.position.new_line || x.position.old_line || ''}` : '',
      resolved: x.resolvable ? !!x.resolved : null,
    })),
  };
}

async function addMrNote(creds, projectId, iid, text) {
  if (!Number.isSafeInteger(projectId) || !Number.isSafeInteger(iid) || projectId < 1 || iid < 1) throw err(400, 'Invalid merge request.');
  text = String(text || '').trim();
  if (!text || text.length > 20000) throw err(400, 'Comment must contain 1–20,000 characters.');
  await gl(creds, `/projects/${projectId}/merge_requests/${iid}/notes`, { method: 'POST', body: { body: text } });
  cache.delete('mine');
  return { ok: true };
}

// Failed jobs of a pipeline with the tail of each job log (ANSI colours stripped).
async function failedJobLogs(creds, projectId, pipelineId, { maxJobs = 3, tailLines = 120 } = {}) {
  const jobs = await gl(creds, `/projects/${projectId}/pipelines/${pipelineId}/jobs?scope[]=failed&per_page=20`);
  const out = [];
  for (const j of (jobs || []).slice(0, maxJobs)) {
    let log = '';
    try {
      const res = await store.httpFetch(`${creds.base}/api/v4/projects/${projectId}/jobs/${j.id}/trace`, { headers: { 'PRIVATE-TOKEN': creds.token } });
      if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
      log = (await res.text()).replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').replace(/\r/g, '').split('\n').slice(-tailLines).join('\n');
    } catch (e) { log = `(the job log could not be read: ${e.message})`; }
    out.push({ name: j.name, stage: j.stage, url: j.web_url, log });
  }
  return out;
}

// Unified diff text of an MR (capped), for AI review prompts.
async function mrDiffText(creds, projectId, iid, cap = 90000) {
  let changes;
  try {
    changes = (await gl(creds, `/projects/${projectId}/merge_requests/${iid}/changes`)).changes || [];
  } catch {
    changes = await gl(creds, `/projects/${projectId}/merge_requests/${iid}/diffs?per_page=100`);
  }
  let text = '';
  for (const c of changes || []) {
    const head = `diff --git a/${c.old_path} b/${c.new_path}${c.new_file ? ' (new file)' : c.deleted_file ? ' (deleted)' : c.renamed_file ? ' (renamed)' : ''}\n`;
    text += head + (c.diff || '') + '\n';
    if (text.length > cap) { text = text.slice(0, cap) + '\n…(diff truncated)'; break; }
  }
  return { text, files: (changes || []).length };
}

async function rebaseMr(creds, projectId, iid) {
  await gl(creds, `/projects/${projectId}/merge_requests/${iid}/rebase`, { method: 'PUT' });
  cache.delete('mine');
  return { ok: true };
}

// MR (open first, else latest merged/closed) for one branch of one project.
async function mrForBranch(creds, projectPath, branch) {
  return cached(`b:${projectPath}|${branch}`, 60e3, async () => {
    const pid = encodeURIComponent(projectPath);
    const list = await gl(creds, `/projects/${pid}/merge_requests?source_branch=${encodeURIComponent(branch)}&order_by=updated_at&per_page=5`);
    if (!list?.length) return null;
    const mr = list.find((x) => x.state === 'opened') || list[0];
    const detail = await gl(creds, `/projects/${pid}/merge_requests/${mr.iid}${DETAIL_Q}`).catch(() => null);
    return slimMr(mr, detail);
  });
}

async function myMrs(creds, force) {
  if (force) clearCache();
  return cached('mine', 60e3, async () => {
    const me = await cached('me', 10 * 60e3, () => gl(creds, '/user'));
    const [authored, review, assigned] = await Promise.all([
      gl(creds, '/merge_requests?scope=created_by_me&state=opened&per_page=50&order_by=updated_at'),
      gl(creds, `/merge_requests?scope=all&state=opened&reviewer_username=${encodeURIComponent(me.username)}&per_page=50&order_by=updated_at`).catch(() => []),
      gl(creds, '/merge_requests?scope=assigned_to_me&state=opened&per_page=50&order_by=updated_at').catch(() => []),
    ]);
    // Pipeline / conflict info needs the single-MR endpoint; fetch it for the MRs you authored.
    const detailed = await Promise.all(authored.slice(0, 30).map((mr) => gl(creds, `/projects/${mr.project_id}/merge_requests/${mr.iid}${DETAIL_Q}`).catch(() => null)));
    const reviewList = [...review, ...assigned.filter((a) => a.author?.id !== me.id && !review.some((r) => r.id === a.id))];
    return {
      user: { name: me.name, username: me.username },
      authored: authored.map((mr, i) => slimMr(mr, detailed[i])),
      review: reviewList.map((mr) => slimMr(mr)),
      loadedAt: new Date().toISOString(),
    };
  });
}

async function createMr(creds, projectPath, { source, target, title, description, removeSource, draft }) {
  const pid = encodeURIComponent(projectPath);
  const mr = await gl(creds, `/projects/${pid}/merge_requests`, {
    method: 'POST',
    body: {
      source_branch: source,
      target_branch: target,
      title: (draft ? 'Draft: ' : '') + title,
      description: description || '',
      remove_source_branch: !!removeSource,
    },
  });
  cache.delete(`b:${projectPath}|${source}`);
  cache.delete('mine');
  return slimMr(mr);
}

module.exports = {
  loadSecrets, saveSecrets, normBase, gl, parseRemote, hostOf, mrForBranch, myMrs, createMr, clearCache,
  getMr, mrDetail, addMrNote, failedJobLogs, mrDiffText, rebaseMr,
};
