'use strict';
/* Factory tab: read-only live board of the software-factory skill (state files + RunnerHub jobs).
   You answer questions and approve gates in chat; this page only shows where each ticket is. */

const FACTORY_STAGES = ['Preflight', 'Analyse', 'Spec', 'Gate 1', 'Plan', 'Gate 2', 'Build', 'Review', 'MR'];
const WAIT_KIND = {
  question: { icon: '❓', label: 'Question for you' },
  gate: { icon: '🚦', label: 'Approval gate' },
  go: { icon: '▶', label: 'Ready to continue?' },
  commit: { icon: '💾', label: 'OK to commit?' },
  push: { icon: '⬆', label: 'OK to push?' },
};

const FAC_DEL_TIP = 'Delete removes this run from the board: the state file is moved to .trash (recoverable), and its queued/running RunnerHub jobs can be cancelled. RunnerHub keeps its own job history — the hub has no per-job history delete (only the admin-only prune).';

const facState = {
  tickets: [],
  dir: '',
  exists: true,
  listError: '',
  connected: false,
  selected: store.get('factorySelected', null),
  detail: null,            // full state of the selected ticket
  detailError: '',
  hub: { ticket: null, jobs: [], error: '', loading: false, at: 0 },
  job: { id: null, info: null, stdout: '', truncated: false, loading: false, error: '' },
  es: null,
};

// ------------------------------------------------------------------ data
function factoryConnect() {
  if (facState.es) return;
  const es = new EventSource('/api/factory/stream');
  facState.es = es;
  es.onopen = () => { facState.connected = true; };
  es.onerror = () => { facState.connected = false; if (state.view === 'factory') renderFactoryLive(); };
  es.onmessage = (m) => {
    const d = JSON.parse(m.data);
    facState.connected = true;
    facState.tickets = d.tickets || [];
    facState.dir = d.dir || facState.dir;
    facState.exists = d.exists !== false;
    facState.listError = d.error || '';
    updateFactoryIndicator();
    if (!facState.selected || !facState.tickets.some((t) => t.ticket === facState.selected)) {
      const first = facState.tickets[0]?.ticket || null;
      if (first !== facState.selected) selectFactoryTicket(first, true);
    } else if (!facState.detail || (d.changed || []).includes(facState.selected)) {
      loadFactoryDetail();
    }
    if (state.view === 'factory') renderFactoryLive();
  };
}

function factoryEnter() {
  factoryConnect();
  renderFactory();
  if (facState.selected) loadFactoryDetail();
}

async function loadFactoryDetail() {
  const id = facState.selected;
  if (!id) { facState.detail = null; return; }
  try {
    const d = await api('/api/factory/ticket?' + qs({ id }), { silent: true });
    if (facState.selected !== id) return;
    facState.detail = d;
    facState.detailError = '';
  } catch (e) {
    if (facState.selected !== id) return;
    facState.detail = null;
    facState.detailError = e.message;
  }
  if (state.view === 'factory') renderFactoryLive();
  if (facHasHubJobs()) loadFactoryHub(Date.now() - facState.hub.at < 4000);
}

const facTasks = (s) => (Array.isArray(s?.slices) ? s.slices : []).flatMap((sl) => (Array.isArray(sl?.tasks) ? sl.tasks.map((t) => ({ ...t, slice: sl.id, repo: t.repo || sl.repo })) : []));
const facHasHubJobs = () => facTasks(facState.detail).some((t) => t.hubJobId != null && t.hubJobId !== '');

async function loadFactoryHub(skipIfFresh = false) {
  const ticket = facState.selected;
  if (!ticket || facState.hub.loading || (skipIfFresh && facState.hub.ticket === ticket)) return;
  if (facState.hub.ticket !== ticket) facState.hub = { ticket, jobs: [], error: '', loading: false, at: 0 };
  facState.hub.loading = true;
  try {
    const r = await api('/api/factory/hub/jobs?' + qs({ ticket }), { silent: true });
    if (facState.selected !== ticket) return;
    facState.hub = { ticket, jobs: r.jobs || [], hubUrl: r.hubUrl, error: '', loading: false, at: Date.now() };
  } catch (e) {
    if (facState.selected !== ticket) return;
    facState.hub = { ...facState.hub, error: e.message, loading: false, at: Date.now() };
  } finally {
    facState.hub.loading = false;
  }
  if (state.view === 'factory') renderFactoryLive();
}

function selectFactoryTicket(id, quiet) {
  facState.selected = id;
  store.set('factorySelected', id);
  facState.detail = null;
  facState.detailError = '';
  facState.job = { id: null, info: null, stdout: '', truncated: false, loading: false, error: '' };
  if (!quiet && state.view === 'factory') renderFactory();
  if (id) loadFactoryDetail();
}

async function openFactoryJob(id) {
  facState.job = { id: String(id), info: null, stdout: '', truncated: false, loading: true, error: '' };
  renderFactoryLive();
  const [info, out] = await Promise.allSettled([
    api('/api/factory/hub/job?' + qs({ id, part: 'info' }), { silent: true }),
    api('/api/factory/hub/job?' + qs({ id, part: 'stdout' }), { silent: true }),
  ]);
  if (facState.job.id !== String(id)) return;
  facState.job = {
    id: String(id),
    info: info.status === 'fulfilled' ? info.value.job : null,
    stdout: out.status === 'fulfilled' ? out.value.text : '',
    truncated: out.status === 'fulfilled' && out.value.truncated,
    loading: false,
    error: info.status === 'rejected' ? info.reason.message : out.status === 'rejected' ? out.reason.message : '',
  };
  renderFactoryLive();
  const box = $('#facStdout');
  if (box) box.scrollTop = box.scrollHeight;
}

function openFactoryPatch(id, task) {
  openDiff({
    commit: `hub-${id}`,
    title: `RunnerHub job #${id} — patch`,
    sub: `${facState.selected || ''}${task ? `  ·  ${task.slice || ''} ${task.id || ''}  ·  ${task.repo || ''}` : ''}  ·  read-only (the skill applies it)`,
    loader: async () => {
      const r = await api('/api/factory/hub/job?' + qs({ id, part: 'patch' }));
      return r.text.trim() ? { text: r.text } : { plain: true, text: 'This job has no patch (yet).' };
    },
  });
}

// ------------------------------------------------------------------ helpers
function facAgo(ts) {
  const t = typeof ts === 'number' ? (ts < 1e12 ? ts * 1000 : ts) : Date.parse(ts);
  if (!t || Number.isNaN(t)) return '';
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (s < 45) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}
const facTime = (ts) => { const t = Date.parse(ts); return t ? new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : esc(ts || ''); };
function facDur(a, b) {
  const s = Date.parse(a);
  if (!s) return '';
  const e = Date.parse(b) || Date.now();
  const sec = Math.max(0, Math.round((e - s) / 1000));
  return sec < 60 ? `${sec}s` : sec < 3600 ? `${Math.floor(sec / 60)}m ${sec % 60}s` : `${Math.floor(sec / 3600)}h ${Math.floor((sec % 3600) / 60)}m`;
}
function facStatusCls(st) {
  const s = String(st || '').toLowerCase();
  if (/^(done|passed|applied|merged|ok|approved|finished|success)$/.test(s)) return 'ok';
  if (/^(failed|error|rejected|killed|timeout|timed_out)$/.test(s)) return 'bad';
  if (/^(waiting|blocked|needs?-?input|retry|retrying)$/.test(s)) return 'warn';
  if (/^(running|active|queued|submitted|applying|testing|in[-_ ]?progress|started)$/.test(s)) return 'run';
  return '';
}
const facChip = (st) => `<span class="fac-st ${facStatusCls(st)}">${/^(running|active|queued|submitted|applying|testing)$/i.test(st || '') ? '<span class="spin"></span>' : ''}${esc(st || '—')}</span>`;
function facTests(t) {
  if (t == null || t === '') return '<span class="muted">—</span>';
  if (typeof t === 'boolean') return t ? '<span class="fac-ok">✓ pass</span>' : '<span class="fac-bad">✗ fail</span>';
  if (typeof t === 'object') {
    const p = t.passed ?? t.pass, f = t.failed ?? t.fail;
    if (p != null || f != null) return `<span class="fac-ok">✓ ${esc(p ?? 0)}</span>${f ? ` <span class="fac-bad">✗ ${esc(f)}</span>` : ''}`;
    return `<span class="mono small">${esc(JSON.stringify(t)).slice(0, 80)}</span>`;
  }
  const s = String(t);
  return `<span class="${/fail|✗|error/i.test(s) ? 'fac-bad' : /pass|✓|ok/i.test(s) ? 'fac-ok' : ''}">${esc(s)}</span>`;
}
const safeUrl = (u) => (/^https?:\/\//i.test(String(u || '')) ? String(u) : '');

// Stage list for the stepper: what the state file says, in the fixed order, plus any extra names it uses.
function facStages(s) {
  const given = Array.isArray(s?.stages) ? s.stages.filter((x) => x && x.name) : [];
  const key = (n) => String(n).toLowerCase().replace(/\s+/g, '');
  const byName = new Map(given.map((x) => [key(x.name), x]));
  const names = [...FACTORY_STAGES, ...given.map((x) => x.name).filter((n) => !FACTORY_STAGES.some((f) => key(f) === key(n)))];
  const curIdx = names.findIndex((n) => key(n) === key(s?.stage || ''));
  return names.map((n, i) => {
    const g = byName.get(key(n));
    let st = g?.status || (curIdx < 0 ? 'pending' : i < curIdx ? 'done' : i === curIdx ? 'active' : 'pending');
    if (i === curIdx && s?.waitingOn && !/^(done|failed|skipped)$/i.test(st)) st = 'waiting';
    return { name: n, status: String(st).toLowerCase(), at: g?.at, current: i === curIdx, gate: /^gate/i.test(n) };
  });
}

// ------------------------------------------------------------------ render
function renderFactoryLive() {
  // Re-render but keep the scroll position of the log boxes.
  const keep = ['#facStdout', '#facEvents', '#factoryview .fac-list'].map((s) => [s, $(s)?.scrollTop, $(s) && $(s).scrollTop + $(s).clientHeight >= $(s).scrollHeight - 4]);
  renderFactory();
  for (const [s, top, atEnd] of keep) { const el = $(s); if (el && top != null) el.scrollTop = atEnd ? el.scrollHeight : top; }
}

function renderFactory() {
  if (state.view !== 'factory') return;
  const el = $('#factoryview');
  el.innerHTML = `<div class="fac-wrap">
    <div class="fac-list gadget">
      <div class="gadget-head"><div style="min-width:0"><div class="gadget-title">Factory tickets</div>
        <div class="muted small fac-dir" title="State folder: ${esc(facState.dir)}">Read-only · from the skill's state files</div></div>
        <span class="fac-live ${facState.connected ? 'on' : ''}" title="${facState.connected ? 'Live: updates appear as soon as the skill writes its state file' : 'Not connected — retrying'}">${facState.connected ? '● live' : '○ offline'}</span>
      </div>
      ${facState.tickets.some((t) => t.done) ? `<div class="fac-list-acts"><button class="btn sm" id="facClearDone" title="Move every finished run (all stages done) to .trash. ${esc(FAC_DEL_TIP)}">🧹 Clear finished (${facState.tickets.filter((t) => t.done).length})</button></div>` : ''}
      ${renderFactoryList()}
    </div>
    <div class="fac-main">${renderFactoryDetail()}</div>
  </div>`;
}

function renderFactoryList() {
  if (facState.listError) return `<div class="err-box" style="margin:10px">${esc(facState.listError)}</div>`;
  if (!facState.tickets.length) {
    return `<div class="empty fac-empty">${facState.exists ? 'No tickets yet.' : 'The state folder does not exist yet.'}<br/>
      <span class="small">Start one in chat with <span class="mono">/software-factory BR-1234</span>. It shows up here by itself.</span></div>`;
  }
  return facState.tickets.map((t) => `<div class="fac-row ${t.ticket === facState.selected ? 'selected' : ''}" data-facsel="${esc(t.ticket)}">
      <div class="fac-row-top"><b class="mono">${esc(t.ticket)}</b>${t.stage ? `<span class="fac-stage">${esc(t.stage)}</span>` : ''}
        ${t.waitingOn ? `<span class="fac-wait-badge" title="${esc(t.waitingOn.text)}">● waiting on you</span>` : t.done ? '<span class="fac-st ok">done</span>' : ''}
        ${t.error ? '<span class="fac-st bad" title="State file problem">!</span>' : ''}
        <button class="icon-btn fac-del" data-facdel="${esc(t.ticket)}" title="Delete ${esc(t.ticket)} — ${esc(FAC_DEL_TIP)}">🗑</button></div>
      <div class="fac-row-title">${esc(t.title || '')}</div>
      <div class="muted small">${t.tasks.total ? `${t.tasks.done}/${t.tasks.total} tasks${t.tasks.running ? ` · ${t.tasks.running} running` : ''}${t.tasks.failed ? ` · <span class="fac-bad">${t.tasks.failed} failed</span>` : ''} · ` : ''}${esc(facAgo(t.updatedAt))}${t.harness ? ` · ${esc(t.harness)}` : ''}</div>
    </div>`).join('');
}

function renderFactoryDetail() {
  if (!facState.selected) return '<div class="gadget"><div class="empty">Choose a ticket on the left.</div></div>';
  if (facState.detailError) return `<div class="gadget"><div class="err-box" style="margin:12px">${esc(facState.detailError)}</div></div>`;
  const s = facState.detail;
  if (!s) return '<div class="gadget"><div class="empty loading">Loading…</div></div>';
  const cmd = `/software-factory ${s.ticket}`;
  const mrs = (Array.isArray(s.mrs) ? s.mrs : []).filter((m) => m && safeUrl(m.url));
  return `
  <section class="gadget fac-head">
    <div class="gadget-head">
      <div style="min-width:0">
        <div class="gadget-title fac-title"><span class="mono">${esc(s.ticket)}</span> ${esc(s.title || '')}
          ${state.config ? jiraLink(s.ticket) : ''}</div>
        <div class="muted small fac-meta">
          ${s.harness ? `<span>🧠 ${esc(s.harness)}</span>` : ''}
          ${s.workspace ? `<span>📁 ${esc(s.workspace)}</span>` : ''}
          ${s.folder ? `<span class="mono" title="${esc(s.folder)}">${esc(String(s.folder).split(/[\\/]/).filter(Boolean).pop() || s.folder)}</span>` : ''}
          ${s.updatedAt ? `<span title="${esc(s.updatedAt)}">updated ${esc(facAgo(s.updatedAt))}</span>` : ''}
        </div>
      </div>
      <div class="fac-head-acts">
        <button class="btn sm" data-faccopy="${esc(cmd)}" title="Copy the command that resumes this ticket in chat">⧉ ${esc(cmd)}</button>
        <button class="btn sm danger" data-facdel="${esc(s.ticket)}" title="${esc(FAC_DEL_TIP)}">🗑 Delete</button>
      </div>
    </div>
    ${s.error ? `<div class="err-box" style="margin:0 12px 12px">${esc(s.error)}</div>` : ''}
    <div class="fac-stepper">${facStages(s).map((st, i) => `${i ? '<span class="fac-step-line"></span>' : ''}<div class="fac-step ${esc(st.status)} ${st.current ? 'current' : ''} ${st.gate ? 'gate' : ''}" title="${esc(st.name)}: ${esc(st.status)}${st.at ? ' · ' + esc(st.at) : ''}">
        <span class="fac-dot">${st.status === 'done' ? '✓' : st.status === 'failed' ? '✗' : st.status === 'waiting' ? '!' : st.status === 'skipped' ? '–' : st.gate ? '🚦' : i + 1}</span>
        <span class="fac-step-name">${esc(st.name)}</span></div>`).join('')}</div>
  </section>
  ${s.waitingOn ? renderFactoryWaiting(s.waitingOn, cmd) : ''}
  ${renderFactoryTasks(s)}
  ${facState.job.id ? renderFactoryJob() : ''}
  <div class="fac-bottom">
    <section class="gadget">
      <div class="gadget-head"><div class="gadget-title">Event log</div><span class="muted small">${(s.events || []).length} events</span></div>
      <div class="fac-events" id="facEvents">${(Array.isArray(s.events) ? s.events : []).map((e) => `<div class="fac-ev"><span class="muted mono">${facTime(e?.at)}</span> ${esc(e?.msg ?? '')}</div>`).join('') || '<div class="muted small" style="padding:8px 12px">No events yet.</div>'}</div>
    </section>
    <section class="gadget">
      <div class="gadget-head"><div class="gadget-title">Merge requests</div></div>
      ${mrs.length ? mrs.map((m) => `<a class="fac-mr" href="${esc(safeUrl(m.url))}" target="_blank" rel="noopener"><b>${esc(m.repo || 'MR')}</b><span class="mono small muted">${esc(m.url)}</span></a>`).join('') : '<div class="muted small" style="padding:10px 12px">No MRs yet — they appear after the MR stage.</div>'}
    </section>
  </div>`;
}

function renderFactoryWaiting(w, cmd) {
  const k = WAIT_KIND[w.kind] || { icon: '●', label: 'Waiting on you' };
  const opts = Array.isArray(w.options) ? w.options : [];
  return `<section class="fac-waiting">
    <div class="fac-wait-top"><span class="fac-wait-icon">${k.icon}</span><div><div class="fac-wait-label">Waiting on you · ${esc(k.label)}</div>
      <div class="fac-wait-text">${esc(w.text || '')}</div></div></div>
    ${opts.length ? `<ol class="fac-opts">${opts.map((o) => `<li>${esc(typeof o === 'string' ? o : o?.label || JSON.stringify(o))}</li>`).join('')}</ol>` : ''}
    <div class="fac-wait-foot"><span>💬 Answer in chat — this board is read-only.</span>
      <button class="btn sm" data-faccopy="${esc(cmd)}">⧉ Copy ${esc(cmd)}</button></div>
  </section>`;
}

function renderFactoryTasks(s) {
  const slices = Array.isArray(s.slices) ? s.slices : [];
  const hub = facState.hub.ticket === s.ticket ? facState.hub : { jobs: [], error: '' };
  const hubById = new Map(hub.jobs.map((j) => [String(j.id), j]));
  const known = new Set(facTasks(s).map((t) => String(t.hubJobId)));
  const extra = hub.jobs.filter((j) => !known.has(String(j.id)));
  const hubLine = hub.error
    ? `<div class="fac-hub-err">⚠ ${esc(hub.error)} <span class="muted">— task data below is from the state file.</span></div>`
    : hub.at ? `<span class="muted small">RunnerHub checked ${esc(facAgo(hub.at))}</span>` : '';
  const rows = slices.map((sl) => {
    const tasks = Array.isArray(sl?.tasks) ? sl.tasks : [];
    return `<tr class="fac-slice"><td colspan="10"><b>${esc(sl?.id || 'slice')}</b> <span class="muted mono small">${esc(sl?.repo || '')}</span></td></tr>` +
      (tasks.length ? tasks.map((t) => {
        const jid = t.hubJobId != null && t.hubJobId !== '' ? String(t.hubJobId) : '';
        const hj = hubById.get(jid);
        const task = { ...t, slice: sl.id, repo: t.repo || sl.repo };
        return `<tr class="${facState.job.id && facState.job.id === jid ? 'selected' : ''}">
          <td class="mono">${esc(t.id || '')}</td>
          <td class="mono small">${esc(task.repo || '')}</td>
          <td>${facChip(t.status)}</td>
          <td>${jid ? `<button class="linkish mono" data-facjob="${esc(jid)}" title="Show job info and stdout">#${esc(jid)}</button>${hj && String(hj.status).toLowerCase() !== String(t.status).toLowerCase() ? ` <span class="muted small" title="Live status on RunnerHub">hub: ${esc(hj.status)}</span>` : ''}` : '<span class="muted">local</span>'}</td>
          <td class="mono small">${esc(t.lane || hj?.lane || '')}</td>
          <td>${esc(t.tier ?? '')}</td>
          <td>${t.retries ? `<span class="fac-warn">${esc(t.retries)}</span>` : '<span class="muted">0</span>'}</td>
          <td class="small">${esc(facDur(t.startedAt, t.endedAt))}</td>
          <td class="small">${facTests(t.tests)}</td>
          <td>${jid ? `<button class="btn sm" data-facpatch="${esc(jid)}" data-factask="${esc(JSON.stringify({ id: t.id, slice: sl.id, repo: task.repo }))}" ${hj && !hj.has_patch ? 'title="RunnerHub says this job has no patch yet"' : ''}>Patch</button>` : ''}</td>
        </tr>`;
      }).join('') : '<tr><td colspan="10" class="muted small">No tasks yet.</td></tr>');
  }).join('');
  return `<section class="gadget fac-tasks">
    <div class="gadget-head"><div class="gadget-title">Slices &amp; tasks</div>
      <div class="fac-hub-acts">${hubLine}${facHasHubJobs() ? `<button class="btn sm" id="facHubRefresh" ${hub.loading ? 'disabled' : ''}>⟳ Hub</button>` : ''}</div></div>
    ${slices.length ? `<div class="fac-table-wrap"><table class="fac-table">
      <thead><tr><th>Task</th><th>Repo</th><th>Status</th><th>Hub job</th><th>Lane</th><th>Tier</th><th>Retries</th><th>Duration</th><th>Tests</th><th></th></tr></thead>
      <tbody>${rows}</tbody></table></div>` : '<div class="muted small" style="padding:10px 12px">No slices yet — they are filled in after the Plan stage.</div>'}
    ${extra.length ? `<div class="fac-extra muted small">Other RunnerHub jobs for this ticket: ${extra.map((j) => `<button class="linkish mono" data-facjob="${esc(j.id)}">#${esc(j.id)}</button> ${esc(j.status)}`).join(' · ')}</div>` : ''}
  </section>`;
}

function renderFactoryJob() {
  const j = facState.job;
  const i = j.info || {};
  return `<section class="gadget fac-job">
    <div class="gadget-head">
      <div><div class="gadget-title">RunnerHub job <span class="mono">#${esc(j.id)}</span> ${i.status ? facChip(i.status) : ''}</div>
        <div class="muted small">${[i.lane, i.title || i.owner, i.branch, i.exit_code != null ? `exit ${i.exit_code}` : '', i.created ? `created ${facAgo(i.created)}` : ''].filter(Boolean).map(esc).join(' · ')}</div></div>
      <div class="run-log-acts">
        <button class="btn sm" data-facpatch="${esc(j.id)}">View patch</button>
        <button class="btn sm" data-facjob="${esc(j.id)}">⟳</button>
        <button class="btn sm" id="facJobClose">✕</button>
      </div>
    </div>
    ${j.error ? `<div class="err-box" style="margin:8px 12px">${esc(j.error)}</div>` : ''}
    ${i.error ? `<div class="err-box" style="margin:8px 12px">${esc(i.error)}</div>` : ''}
    <div class="run-lines fac-stdout" id="facStdout">${j.loading ? '<div class="muted small" style="padding:8px 12px">Loading…</div>'
      : (j.truncated ? '<div class="rl sys">… showing the last part of stdout</div>' : '') + (j.stdout ? j.stdout.split('\n').slice(-1500).map((l) => `<div class="rl">${esc(l) || ' '}</div>`).join('') : '<div class="muted small" style="padding:8px 12px">No stdout.</div>')}</div>
  </section>`;
}

// ------------------------------------------------------------------ delete / clear finished
const FAC_ACTIVE = /^(queued|running)$/i;
function factoryDelete(id) {
  const d = dialog(`<h3>🗑 Delete factory run <span class="mono">${esc(id)}</span>?</h3>
    <p>The state file is moved to <span class="mono">.trash</span> in the state folder (you can restore it from there), and the run disappears from this board.</p>
    <div id="facDelJobs" class="fac-del-jobs"><span class="empty loading" style="padding:0">Checking RunnerHub for queued / running jobs…</span></div>
    <label class="chk hidden" id="facDelCancelWrap"><input type="checkbox" id="facDelCancel" checked /> Cancel these RunnerHub jobs</label>
    <p class="muted small">RunnerHub keeps its own job history — the hub has no per-job history delete (only the admin-only prune). This only stops the run's jobs that are still queued or running.</p>
    <div class="modal-actions"><button class="btn" data-x="no">Keep it</button><button class="btn danger" data-x="yes">🗑 Delete ${esc(id)}</button></div>`);
  let active = null; // null = unknown (hub not reachable)
  api('/api/factory/hub/jobs?' + qs({ ticket: id }), { silent: true }).then((r) => {
    active = (r.jobs || []).filter((j) => FAC_ACTIVE.test(String(j.status || '')));
    const box = d.querySelector('#facDelJobs');
    if (!box) return;
    box.innerHTML = active.length
      ? `<b>${active.length} RunnerHub job(s) are still active:</b><ul>${active.map((j) => `<li><span class="mono">#${esc(j.id)}</span> ${facChip(j.status)} <span class="muted small">${esc(j.lane || '')} ${esc(j.title || '')}</span></li>`).join('')}</ul>`
      : '<span class="muted">No queued or running RunnerHub jobs for this run.</span>';
    d.querySelector('#facDelCancelWrap').classList.toggle('hidden', !active.length);
  }).catch((e) => {
    const box = d.querySelector('#facDelJobs');
    if (!box) return;
    box.innerHTML = `<div class="fac-hub-err">⚠ Could not check RunnerHub: ${esc(e.message)}<br/>With “Cancel” ticked, the delete stops and nothing is moved. Untick it to remove the run from the board anyway.</div>`;
    d.querySelector('#facDelCancelWrap').classList.remove('hidden');
  });
  d.addEventListener('click', async (e) => {
    const x = e.target.closest('[data-x]')?.dataset.x;
    if (!x) return;
    if (x === 'no') return d.close();
    // Ask the server to cancel unless we know there is nothing active (it re-checks the hub itself).
    const cancelJobs = d.querySelector('#facDelCancel').checked && (active === null || active.length > 0);
    d.close();
    try {
      const r = await api('/api/factory/delete', { method: 'POST', body: { id, cancelJobs } });
      const c = r.cancelled || [];
      toast(`🗑 ${id} moved to .trash${c.length ? ` · cancelled RunnerHub job${c.length > 1 ? 's' : ''} ${c.map((j) => '#' + j.id).join(', ')}` : ''}`, 5000);
    } catch (err) { errorBox(`Could not delete ${id}`, err.message); }
  });
}

async function factoryClearFinished() {
  const done = facState.tickets.filter((t) => t.done);
  if (!done.length) return;
  const ok = await choose(`🧹 Clear ${done.length} finished run${done.length > 1 ? 's' : ''}?`,
    `${done.map((t) => t.ticket).join(', ')} — every stage is done. Their state files are moved to .trash (recoverable). RunnerHub job history is not touched.`,
    [{ label: 'Keep them', value: false }, { label: `Move ${done.length} to .trash`, value: true, danger: true }]);
  if (!ok) return;
  try {
    const r = await api('/api/factory/clear-finished', { method: 'POST' });
    if (r.failed?.length) errorBox('Some runs were not moved', r.failed.map((f) => `${f.ticket}: ${f.error}`).join('\n'));
    toast(`🧹 Moved ${r.moved.length} finished run${r.moved.length === 1 ? '' : 's'} to .trash${r.moved.length ? ': ' + r.moved.map((m) => m.ticket).join(', ') : ''}`, 5000);
  } catch (err) { errorBox('Could not clear finished runs', err.message); }
}

// ------------------------------------------------------------------ "N waiting on you" chip in the top bar
function updateFactoryIndicator() {
  const n = facState.tickets.filter((t) => t.waitingOn).length;
  let chip = document.getElementById('facInd');
  if (!chip) {
    chip = document.createElement('button');
    chip.id = 'facInd';
    chip.className = 'fac-ind hidden';
    chip.title = 'software-factory tickets waiting for your answer in chat';
    chip.onclick = () => document.querySelector('#viewSeg [data-view="factory"]').click();
    $('#busyInd').after(chip);
  }
  chip.classList.toggle('hidden', !n);
  chip.innerHTML = `🏭 ${n} waiting on you`;
}

// ------------------------------------------------------------------ events
document.addEventListener('click', (e) => {
  if (!e.target.closest('#factoryview')) return;
  const t = e.target.closest('[data-facdel],[data-facsel],[data-facjob],[data-facpatch],[data-faccopy],#facJobClose,#facHubRefresh,#facClearDone');
  if (!t) return;
  if (t.dataset.facdel) factoryDelete(t.dataset.facdel);
  else if (t.id === 'facClearDone') factoryClearFinished();
  else if (t.dataset.faccopy) copyText(t.dataset.faccopy);
  else if (t.dataset.facpatch) {
    let task = null;
    try { task = t.dataset.factask ? JSON.parse(t.dataset.factask) : null; } catch {}
    openFactoryPatch(t.dataset.facpatch, task);
  } else if (t.dataset.facjob) openFactoryJob(t.dataset.facjob);
  else if (t.dataset.facsel) { if (t.dataset.facsel !== facState.selected) selectFactoryTicket(t.dataset.facsel); }
  else if (t.id === 'facJobClose') { facState.job = { id: null }; renderFactoryLive(); }
  else if (t.id === 'facHubRefresh') loadFactoryHub();
});

// Keep "updated N min ago", durations and RunnerHub status fresh while the tab is open.
setInterval(() => {
  if (state.view !== 'factory' || document.hidden || !facState.detail) return;
  if (String(window.getSelection?.() || '')) return; // don't wipe a text selection the user is copying
  const running = facTasks(facState.detail).some((t) => facStatusCls(t.status) === 'run');
  if (facHasHubJobs() && running && Date.now() - facState.hub.at > 15000) loadFactoryHub();
  else renderFactoryLive();
}, 10000);
setTimeout(factoryConnect, 1200);
// If the page opened on this tab before this script loaded, app.js could not call factoryEnter yet.
if (state.view === 'factory' && !facState.es) factoryEnter();
