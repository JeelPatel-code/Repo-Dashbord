// Jira Cloud helper: reads a Jira dashboard's gadget configs and computes the same numbers locally.
// Credentials (site, email, API token) live in secrets.json in the data folder and never go to the browser.
'use strict';

const store = require('./store');

const loadSecrets = () => store.loadSecret('jira');
const saveSecrets = (jira) => store.saveSecret('jira', jira);

function err(status, msg) {
  const e = new Error(msg);
  e.status = status;
  return e;
}

function normSite(site) {
  let s = String(site || '').trim().replace(/\/+$/, '');
  if (!/^https:\/\//i.test(s)) s = 'https://' + s.replace(/^\w+:\/\//, '');
  const u = new URL(s);
  if (!/\.atlassian\.net$/i.test(u.hostname)) throw err(400, 'The Jira site must end with .atlassian.net');
  return `https://${u.hostname}`;
}

async function jiraFetch(creds, apiPath, { method = 'GET', body } = {}) {
  if (!creds) throw err(400, 'Jira is not connected. Open the Jira tab and click Connect.');
  const res = await store.httpFetch(creds.site + apiPath, {
    method,
    headers: {
      Authorization: authHeader(creds),
      Accept: 'application/json',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch {}
  if (!res.ok) {
    const msg = data?.errorMessages?.join(' ') || Object.values(data?.errors || {}).join(' ') || `${res.status} ${res.statusText}`;
    throw err(res.status === 401 ? 401 : res.status, res.status === 401 ? 'Jira login failed. Check your email and API token.' : msg);
  }
  return data;
}

const authHeader = (creds) => 'Basic ' + Buffer.from(`${creds.email}:${creds.token}`).toString('base64');

// Issue-type icons often need a login, which an <img> in the page does not have. The server fetches them, and
// only from the connected Jira site, so the token can never be sent anywhere else.
const iconCache = new Map(); // url -> { type, data }
async function icon(creds, url) {
  if (!creds) throw err(404, 'Jira is not connected.');
  let u;
  try { u = new URL(String(url || '')); } catch { throw err(400, 'Bad icon URL'); }
  if (u.origin !== new URL(creds.site).origin) throw err(400, 'Icons are only loaded from your Jira site.');
  const hit = iconCache.get(u.href);
  if (hit) return hit;
  const res = await store.httpFetch(u.href, { headers: { Authorization: authHeader(creds) } }, 15000);
  const type = (res.headers.get('content-type') || '').split(';')[0].trim();
  if (!res.ok || !/^image\//i.test(type)) throw err(404, 'Icon not found');
  const v = { type, data: Buffer.from(await res.arrayBuffer()) };
  iconCache.set(u.href, v);
  if (iconCache.size > 200) iconCache.delete(iconCache.keys().next().value);
  return v;
}

// An attachment of a ticket. Jira redirects to its file store; fetch() drops our login on that other host.
// shortcut: held in memory, stream it if people attach very large files.
async function attachment(creds, id) {
  if (!creds) throw err(404, 'Jira is not connected.');
  if (!/^\d+$/.test(String(id))) throw err(400, 'Bad attachment id');
  const res = await store.httpFetch(`${creds.site}/rest/api/3/attachment/content/${id}`, { headers: { Authorization: authHeader(creds) } }, 120000);
  if (!res.ok) throw err(res.status, `The attachment could not be loaded (${res.status}).`);
  return { type: (res.headers.get('content-type') || '').split(';')[0].trim(), data: Buffer.from(await res.arrayBuffer()) };
}

// --- small cache so switching tabs does not hammer Jira
const cache = new Map();
async function cached(key, ttlMs, fn) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.t < ttlMs) return hit.v;
  const v = await fn();
  cache.set(key, { t: Date.now(), v });
  return v;
}
function clearCache() { cache.clear(); }

// --- statType → Jira field + group values
const STAT_FIELDS = {
  assignees: 'assignee', reporters: 'reporter', statuses: 'status', priorities: 'priority', issuetype: 'issuetype',
  types: 'issuetype', project: 'project', labels: 'labels', components: 'components', fixfor: 'fixVersions', versions: 'versions',
  resolution: 'resolution',
};
const STAT_LABELS = {
  assignees: 'Assignee', reporters: 'Reporter', statuses: 'Status', priorities: 'Priority', issuetype: 'Issue type', types: 'Issue type',
  project: 'Project', labels: 'Label', components: 'Component', fixfor: 'Fix version', versions: 'Affects version', resolution: 'Resolution',
  customfield_10020: 'Sprint',
};
const statField = (statType) => STAT_FIELDS[statType] || statType;
function groupValues(issue, statType) {
  const f = issue.fields || {};
  const v = f[statField(statType)];
  if (v == null || (Array.isArray(v) && !v.length)) return [statType === 'assignees' ? 'Unassigned' : 'None'];
  const arr = Array.isArray(v) ? v : [v];
  return arr.map((x) => (typeof x === 'object' ? x.displayName || x.name || x.value || x.key || JSON.stringify(x) : String(x)));
}

const BASE_FIELDS = ['summary', 'status', 'assignee', 'priority', 'issuetype', 'updated', 'customfield_10020'];
function slimIssue(i) {
  const f = i.fields || {};
  const sprints = Array.isArray(f.customfield_10020) ? f.customfield_10020 : [];
  const active = sprints.find((s) => s.state === 'active') || sprints[sprints.length - 1];
  return {
    key: i.key,
    summary: f.summary || '',
    status: f.status?.name || '',
    statusCat: f.status?.statusCategory?.key || '',
    assignee: f.assignee?.displayName || '',
    priority: f.priority?.name || '',
    priorityIcon: f.priority?.iconUrl || '',
    type: f.issuetype?.name || '',
    typeIcon: f.issuetype?.iconUrl || '',
    sprint: active?.name || '',
    updated: f.updated || '',
  };
}

async function searchAll(creds, jql, fields, cap = 1000) {
  const issues = [];
  let nextPageToken;
  do {
    const r = await jiraFetch(creds, '/rest/api/3/search/jql', {
      method: 'POST',
      body: { jql, fields, maxResults: 100, ...(nextPageToken ? { nextPageToken } : {}) },
    });
    issues.push(...(r.issues || []));
    nextPageToken = r.nextPageToken;
  } while (nextPageToken && issues.length < cap);
  return { issues, truncated: !!nextPageToken };
}

async function filterInfo(creds, id) {
  return cached(`filter:${id}`, 5 * 60e3, async () => {
    const f = await jiraFetch(creds, `/rest/api/3/filter/${encodeURIComponent(id)}?expand=jql`);
    return { id: String(id), name: f.name, jql: f.jql || '' };
  });
}

// Resolve the "projectOrFilterId" / "filterId" / "id+type" shapes used by Jira gadgets into a JQL query.
async function gadgetSource(creds, cfg) {
  let filterId = cfg.filterId || null;
  let projectId = null;
  const pof = cfg.projectOrFilterId || '';
  if (!filterId && pof.startsWith('filter-')) filterId = pof.slice(7);
  if (!filterId && pof.startsWith('project-')) projectId = pof.slice(8);
  if (!filterId && !projectId && cfg.id) (cfg.type === 'project' ? (projectId = cfg.id) : (filterId = cfg.id));
  if (filterId) {
    const f = await filterInfo(creds, filterId);
    return { name: f.name, jql: f.jql, link: `/issues/?filter=${filterId}` };
  }
  if (projectId) return { name: cfg.name || `Project ${projectId}`, jql: `project = ${Number(projectId)}`, link: `/issues/?jql=${encodeURIComponent(`project = ${projectId}`)}` };
  throw err(400, 'Could not understand where this gadget gets its data.');
}
// AND an extra clause into a JQL query, keeping any ORDER BY at the end.
function addClause(jql, clause) {
  const m = jql.match(/^(.*?)((?:^|\s+)ORDER\s+BY\s+.*)?$/is);
  const where = (m[1] || '').trim();
  return (where ? `(${where}) AND ` : '') + clause + (m[2] ? ' ' + m[2].trim() : '');
}
const withUnresolved = (jql) => addClause(jql, 'resolution = EMPTY');
const MINE = 'assignee = currentUser()';

function gadgetKind(uri) {
  if (/pie-chart-gadget|piechart/i.test(uri)) return 'pie';
  if (/stats-gadget/i.test(uri)) return 'stats';
  if (/filter-results/i.test(uri)) return 'list';
  if (/assigned-to-me/i.test(uri)) return 'assigned';
  return 'unsupported';
}

// mine=true → every gadget only counts issues assigned to the connected user.
async function buildGadget(creds, dashId, g, mine) {
  const kind = gadgetKind(g.uri || g.moduleKey || '');
  const out = { id: g.id, title: g.title, kind, row: g.position?.row ?? 0, column: g.position?.column ?? 0 };
  if (kind === 'unsupported') return { ...out, error: 'This gadget type is not supported here. Open it in Jira.' };
  try {
    let cfg = {};
    try {
      cfg = (await jiraFetch(creds, `/rest/api/3/dashboard/${dashId}/items/${g.id}/properties/config`)).value || {};
    } catch {}
    if (kind === 'assigned') {
      const jql = 'assignee = currentUser() AND resolution = EMPTY ORDER BY priority DESC, updated DESC';
      const { issues } = await searchAll(creds, jql, BASE_FIELDS, 200);
      return { ...out, source: 'Assigned to me', jql, issues: issues.map(slimIssue), total: issues.length };
    }
    const src = await gadgetSource(creds, cfg);
    if (mine) src.jql = addClause(src.jql, MINE);
    out.source = src.name;
    out.link = src.link;
    if (kind === 'list') {
      const { issues, truncated } = await searchAll(creds, src.jql, BASE_FIELDS, 300);
      return { ...out, jql: src.jql, issues: issues.map(slimIssue), total: issues.length, truncated, pageSize: Number(cfg.num) || 10 };
    }
    const statType = cfg.statType || 'assignees';
    const jql = kind === 'stats' && cfg.includeResolvedIssues === 'false' ? withUnresolved(src.jql) : src.jql;
    const fields = [...new Set([...BASE_FIELDS, statField(statType)])];
    const { issues, truncated } = await searchAll(creds, jql, fields);
    const groups = new Map();
    for (const i of issues) {
      for (const v of groupValues(i, statType)) {
        if (!groups.has(v)) groups.set(v, []);
        groups.get(v).push(i.key);
      }
    }
    const list = [...groups.entries()].map(([name, keys]) => ({ name, count: keys.length, keys }));
    list.sort((a, b) => (cfg.sortBy === 'natural' ? a.name.localeCompare(b.name) : b.count - a.count));
    if (cfg.sortDirection === 'asc' && cfg.sortBy !== 'natural') list.reverse();
    return {
      ...out, jql, statType, statLabel: STAT_LABELS[statType] || statType, groups: list, total: issues.length, truncated,
      issues: issues.map(slimIssue),
    };
  } catch (e) {
    // 404 = missing / no permission. A 400 can also be a query Jira rejects, so Jira's own words are kept.
    const noAccess = 'The filter was not found, or you do not have permission to see it.';
    return { ...out, error: e.status === 404 ? noAccess : e.status === 400 ? `${noAccess} Jira said: ${e.message}` : e.message };
  }
}

async function dashboard(creds, id, force, mine = true) {
  if (!/^\d+$/.test(String(id))) throw err(400, 'The dashboard ID must be a number.');
  if (force) clearCache();
  return cached(`dash:${id}:${mine ? 'mine' : 'all'}`, 60e3, async () => {
    const [meta, gad] = await Promise.all([
      jiraFetch(creds, `/rest/api/3/dashboard/${id}`),
      jiraFetch(creds, `/rest/api/3/dashboard/${id}/gadget`),
    ]);
    const gadgets = await Promise.all((gad.gadgets || []).map((g) => buildGadget(creds, id, g, mine)));
    gadgets.sort((a, b) => a.row - b.row || a.column - b.column);
    return {
      id: String(id), name: meta.name, owner: meta.owner?.displayName || '', site: creds.site,
      url: `${creds.site}/jira/dashboards/${id}`, columns: Math.max(1, ...gadgets.map((g) => g.column + 1)), gadgets,
      loadedAt: new Date().toISOString(),
      mine,
    };
  });
}

async function myIssues(creds, force) {
  if (force) cache.delete('mine');
  return cached('mine', 60e3, async () => {
    const jql = 'assignee = currentUser() AND resolution = EMPTY ORDER BY updated DESC';
    const { issues } = await searchAll(creds, jql, BASE_FIELDS, 200);
    return { jql, issues: issues.map(slimIssue) };
  });
}

const issueKey = (key) => {
  const value = String(key || '').trim().toUpperCase();
  if (!/^[A-Z][A-Z0-9_]*-\d+$/.test(value)) throw err(400, 'Enter a valid Jira issue key.');
  return value;
};

async function issueDetail(creds, key) {
  key = issueKey(key);
  const [issue, transitions] = await Promise.all([
    jiraFetch(creds, `/rest/api/3/issue/${key}?fields=summary,description,status,assignee,reporter,priority,issuetype,project,labels,components,fixVersions,created,updated,duedate,attachment,comment,subtasks,parent,customfield_10020`),
    jiraFetch(creds, `/rest/api/3/issue/${key}/transitions`).catch(() => ({ transitions: [] })),
  ]);
  const f = issue.fields || {};
  let comments = f.comment?.comments || [];
  const total = f.comment?.total || comments.length;
  if (total > comments.length) {
    comments = [];
    for (let startAt = 0; startAt < total && startAt < 1000; startAt += 100) {
      const page = await jiraFetch(creds, `/rest/api/3/issue/${key}/comment?startAt=${startAt}&maxResults=100&orderBy=created`);
      comments.push(...(page.comments || []));
      if (!page.comments?.length) break;
    }
  }
  return {
    key, summary: f.summary || '', description: f.description, status: f.status?.name || '', statusCat: f.status?.statusCategory?.key || '',
    assignee: f.assignee?.displayName || 'Unassigned', reporter: f.reporter?.displayName || '', priority: f.priority?.name || '', type: f.issuetype?.name || '',
    project: f.project?.name || '', labels: f.labels || [], components: (f.components || []).map(x => x.name), versions: (f.fixVersions || []).map(x => x.name),
    created: f.created || '', updated: f.updated || '', due: f.duedate || '', attachments: (f.attachment || []).map(x => ({ id: x.id, name: x.filename, size: x.size, type: x.mimeType || '' })),
    parent: f.parent ? { key: f.parent.key, summary: f.parent.fields?.summary || '' } : null,
    subtasks: (f.subtasks || []).map(x => ({ key: x.key, summary: x.fields?.summary || '', status: x.fields?.status?.name || '' })),
    comments: comments.map(x => ({ id: x.id, author: x.author?.displayName || '', body: x.body, created: x.created, updated: x.updated })),
    commentTotal: total,
    transitions: (transitions.transitions || []).filter(x => x.isAvailable !== false).map(x => ({ id: x.id, name: x.name, to: x.to?.name || '', needsFields: Object.entries(x.fields || {}).filter(([,v]) => v.required && !v.hasDefaultValue).map(([name]) => name) })),
  };
}

async function addIssueComment(creds, key, text) {
  key = issueKey(key);
  text = String(text || '').trim();
  if (!text || text.length > 20000) throw err(400, 'Comment must contain 1–20,000 characters.');
  await jiraFetch(creds, `/rest/api/3/issue/${key}/comment`, { method: 'POST', body: {
    body: { type: 'doc', version: 1, content: text.split(/\n\n+/).map(p => ({ type: 'paragraph', content: [{ type: 'text', text: p }] })) },
  } });
  return { ok: true };
}

async function transitionIssue(creds, key, id) {
  key = issueKey(key);
  const available = await jiraFetch(creds, `/rest/api/3/issue/${key}/transitions`);
  const t = (available.transitions || []).find(x => String(x.id) === String(id) && x.isAvailable !== false);
  if (!t) throw err(400, 'This status change is no longer available. Refresh the issue.');
  if (Object.values(t.fields || {}).some(x => x.required && !x.hasDefaultValue)) throw err(400, 'This status change needs additional fields. Complete it in Jira.');
  await jiraFetch(creds, `/rest/api/3/issue/${key}/transitions`, { method: 'POST', body: { transition: { id: t.id } } });
  return { ok: true };
}

module.exports = { loadSecrets, saveSecrets, normSite, jiraFetch, dashboard, myIssues, issueDetail, addIssueComment, transitionIssue, clearCache, icon, attachment };
