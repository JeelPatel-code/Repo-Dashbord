'use strict';
/* Repo Dashboard — frontend (vanilla JS) */

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const store = {
  get(k, d) { try { const v = localStorage.getItem('rd.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('rd.' + k, JSON.stringify(v)); } catch {} },
};

const state = {
  config: null,
  status: {},          // wsId -> workspace status
  loading: {},
  open: new Set(store.get('open', [])), // "wsId|subPath"
  view: store.get('view', 'overview').replace('factory', 'overview'), // the Factory tab is hidden
  search: '',
  hidden: store.get('hiddenSubs', {}),   // wsId -> [submodule paths hidden from the column]
  showHidden: {},
  showAll: store.get('showAll', {}), // wsId -> true (all submodules) | false (only changed)
  targets: store.get('targets', {}),
  jobs: new Map(),
  activeJob: null,
  diffCtx: null,
  diffCache: new Map(),
  diff: {
    mode: store.get('diffMode', 'changes'),
    layout: store.get('diffLayout', 'split'),
    ignoreWs: store.get('ignoreWs', false),
    wrap: store.get('wrapLines', false),
    wide: store.get('drawerWide', false),
  },
  commitOpen: new Set(),
  commitDraft: {},
  commitAll: {},
  secCollapsed: new Set(store.get('secCollapsed', [])),
  pendingRender: false,
};

// ---- "something is running" indicators -------------------------------------------------
// Every api() call counts as work (top progress bar + "Working…" chip) unless it is a background poll
// ({ silent: true }). The button the user just clicked also gets a spinner until its requests finish.
const busy = { n: 0, timer: null };
let lastClick = { el: null, at: 0 };
document.addEventListener('click', (e) => {
  const b = e.target.closest('button, .btn');
  if (b) lastClick = { el: b, at: Date.now() };
}, true);
function busyStart(silent) {
  if (silent) return null;
  busy.n++;
  updateBusy();
  const el = Date.now() - lastClick.at < 600 && lastClick.el?.isConnected ? lastClick.el : null;
  if (el) { el.dataset.busy = String((+el.dataset.busy || 0) + 1); el.classList.add('is-busy'); }
  return el;
}
function busyEnd(silent, el) {
  if (silent) return;
  busy.n = Math.max(0, busy.n - 1);
  updateBusy();
  if (el) {
    const n = (+el.dataset.busy || 1) - 1;
    if (n > 0) el.dataset.busy = String(n);
    else { delete el.dataset.busy; el.classList.remove('is-busy'); }
  }
}
function runningAgents() {
  return [...(state?.jobs?.values() || [])].filter((j) => ['running', 'queued', 'stopping'].includes(j.summary.status)).length;
}
// Debounced so very quick calls do not flash the bar.
function updateBusy() {
  clearTimeout(busy.timer);
  const apply = () => {
    const working = busy.n > 0;
    const agents = runningAgents();
    document.body.classList.toggle('is-working', working);
    const ind = document.getElementById('busyInd');
    if (!ind) return;
    ind.classList.toggle('hidden', !working && !agents);
    ind.innerHTML = `<span class="spin"></span>${working ? 'Working…' : ''}${working && agents ? ' · ' : ''}${agents ? `🤖 ${agents} agent${agents > 1 ? 's' : ''} running` : ''}`;
  };
  if (busy.n > 0) busy.timer = setTimeout(apply, 150);
  else apply();
}

async function api(path, opts = {}) {
  const el = busyStart(opts.silent);
  try {
    let res;
    try {
      res = await fetch(path, {
        method: opts.method || 'GET',
        headers: opts.body ? { 'Content-Type': 'application/json' } : undefined,
        body: opts.body ? JSON.stringify(opts.body) : undefined,
      });
    } catch {
      throw new Error(`The dashboard server is not answering. ${window.desktop ? 'Quit the app from the tray icon and open it again.' : 'Check that start-dashboard.bat is still running.'}`);
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || res.statusText);
    return data;
  } finally {
    busyEnd(opts.silent, el);
  }
}
const qs = (o) => new URLSearchParams(Object.entries(o).filter(([, v]) => v != null && v !== '')).toString();
function toast(msg, ms = 2600) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove('show'), ms);
}
const wsById = (id) => state.config.workspaces.find((w) => w.id === id);
const visibleWs = () => state.config.visible.map(wsById).filter(Boolean);
function repoStatusOf(wsId, repo) {
  const st = state.status[wsId];
  if (!st || st.error || st.missing) return null;
  return repo ? st.submodules.find((s) => s.path === repo) : { ...st.root, cloned: true, isRoot: true, name: 'Root repo', path: '' };
}
const repoLabel = (wsId, repo) => `${wsById(wsId)?.name || wsId} › ${repo || '(root)'}`;
const absPath = (wsId, repo, file) => [wsById(wsId).path, repo, file].filter(Boolean).join('\\').replace(/\//g, '\\');
async function copyText(t) {
  try { await navigator.clipboard.writeText(t); toast('Copied: ' + t); } catch {
    // Clipboard blocked (e.g. page not focused): show the text so it can be copied by hand.
    const d = dialog(`<h3>Copy</h3><input class="input mono" readonly value="${esc(t)}" /><div class="modal-actions"><button class="btn primary">Close</button></div>`);
    const inp = d.querySelector('input'); inp.focus(); inp.select();
    d.querySelector('button').onclick = d.close;
  }
}

// ------------------------------------------------------------------ dialogs (stackable)
function dialog(html, cls = '') {
  const bg = document.createElement('div');
  bg.className = 'modal-bg';
  bg.style.zIndex = 45 + document.querySelectorAll('.modal-bg:not(.hidden)').length;
  bg.innerHTML = `<div class="modal ${cls}">${html}</div>`;
  document.body.appendChild(bg);
  bg.close = () => bg.remove();
  bg.addEventListener('mousedown', (e) => { if (e.target === bg) bg.close(); });
  return bg;
}
function choose(title, text, buttons) {
  return new Promise((resolve) => {
    const d = dialog(`<h3>${esc(title)}</h3><p>${esc(text)}</p><div class="modal-actions">${buttons
      .map((b, i) => `<button class="btn ${b.primary ? 'primary' : ''} ${b.danger ? 'danger' : ''}" data-i="${i}">${esc(b.label)}</button>`).join('')}</div>`);
    d.addEventListener('click', (e) => {
      const b = e.target.closest('[data-i]');
      if (!b) return;
      d.close();
      resolve(buttons[+b.dataset.i].value);
    });
    const obs = new MutationObserver(() => { if (!d.isConnected) { obs.disconnect(); resolve(null); } });
    obs.observe(document.body, { childList: true });
  });
}
// In-page replacement for window.prompt(): resolves with the typed text, or null when cancelled.
function ask(title, label, value = '') {
  return new Promise((resolve) => {
    const d = dialog(`<h3>${esc(title)}</h3><div class="field">${label ? `<label class="label">${esc(label)}</label>` : ''}<input class="input" id="askIn" value="${esc(value)}" autocomplete="off" /></div>
      <div class="modal-actions"><button class="btn" data-ask="no">Cancel</button><button class="btn primary" data-ask="yes">OK</button></div>`);
    const inp = d.querySelector('#askIn');
    let done = false;
    const finish = (v) => { if (done) return; done = true; d.close(); resolve(v); };
    inp.focus(); inp.select();
    inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); finish(inp.value); } else if (e.key === 'Escape') { e.stopPropagation(); finish(null); } });
    d.addEventListener('click', (e) => { const b = e.target.closest('[data-ask]'); if (b) finish(b.dataset.ask === 'yes' ? inp.value : null); });
    const obs = new MutationObserver(() => { if (!d.isConnected) { obs.disconnect(); finish(null); } });
    obs.observe(document.body, { childList: true });
  });
}
function errorBox(title, msg) {
  const d = dialog(`<h3>${esc(title)}</h3><div class="err-box">${esc(msg)}</div><div class="modal-actions"><button class="btn primary">OK</button></div>`);
  d.querySelector('button').onclick = d.close;
}
// Main (single) modal used for forms
let modalSeq = 0; // bumps on every open/close so slow async loaders can tell the user moved on
function modal(html, cls = '') {
  modalSeq++;
  $('#modal').className = 'modal ' + cls;
  $('#modal').oninput = $('#modal').onchange = null; // per-dialog handlers must not leak into the next dialog
  $('#modal').innerHTML = html;
  $('#modalBg').classList.remove('hidden');
}
function closeModal() { modalSeq++; $('#modalBg').classList.add('hidden'); }
$('#modalBg').addEventListener('mousedown', (e) => { if (e.target.id === 'modalBg') closeModal(); });

// Redraw a view that has a side panel without losing the reading position or a half-written comment.
function redrawKeepingPanel(el, html) {
  const label = () => el.querySelector('.issue-panel')?.getAttribute('aria-label');
  const was = label();
  const top = el.querySelector('.issue-panel-scroll')?.scrollTop;
  const box = el.querySelector('.issue-panel textarea');
  const draft = box?.value;
  const caret = box && box === document.activeElement ? box.selectionStart : null;
  el.innerHTML = html;
  if (!was || label() !== was) return;
  const now = el.querySelector('.issue-panel textarea');
  if (now && draft) now.value = draft;
  if (now && caret != null) { now.focus(); now.setSelectionRange(caret, caret); }
  if (top) el.querySelector('.issue-panel-scroll').scrollTop = top;
}

// Popup menu
function showMenu(anchor, items) {
  const m = $('#menu');
  m.innerHTML = items.map((it, i) => (it === '-' ? '<hr>' : `<button data-mi="${i}">${esc(it.label)}</button>`)).join('');
  m.classList.remove('hidden');
  const r = anchor.getBoundingClientRect();
  const w = m.offsetWidth;
  const h = m.offsetHeight;
  m.style.left = Math.max(8, Math.min(r.right - w, innerWidth - w - 8)) + 'px';
  m.style.top = (r.bottom + h + 8 > innerHeight ? Math.max(8, r.top - h - 4) : r.bottom + 4) + 'px';
  m.onclick = (e) => {
    const b = e.target.closest('[data-mi]');
    if (!b) return;
    hideMenu();
    items[+b.dataset.mi].onClick();
  };
}
function hideMenu() { $('#menu').classList.add('hidden'); }
document.addEventListener('mousedown', (e) => { if (!e.target.closest('#menu')) hideMenu(); });

// ------------------------------------------------------------------ loading
async function loadConfig() {
  state.config = await api('/api/config');
  renderSidebar();
  renderTargets();
}
const sig = (st) => JSON.stringify({ ...st, scannedAt: 0 });
// Only the newest request per folder may update the screen: an older, slower answer must not overwrite it.
const refreshSeq = {};
const refreshLatest = {};
function refreshWs(id, opts) {
  const seq = (refreshSeq[id] = (refreshSeq[id] || 0) + 1);
  return (refreshLatest[id] = loadWs(id, seq, opts));
}
async function loadWs(id, seq, { silent = false } = {}) {
  const refreshBtn = () => document.querySelector(`[data-act="refresh"][data-ws="${CSS.escape(id)}"]`);
  state.loading[id] = true;
  if (!silent) renderCtxBar();
  refreshBtn()?.classList.add('spinning');
  let next;
  try { next = await api(`/api/workspaces/${encodeURIComponent(id)}/status`, { silent }); } catch (e) { next = { error: e.message }; }
  if (seq !== refreshSeq[id]) return refreshLatest[id]; // a newer one is on its way: wait for that instead
  const prev = state.status[id];
  state.loading[id] = false;
  state.status[id] = next;
  if (typeof refreshMrs === 'function') refreshMrs(id);
  if (prev && sig(prev) === sig(next)) { refreshBtn()?.classList.remove('spinning'); renderCtxBar(); return; }
  render();
  if (!document.activeElement?.closest('#targets')) renderTargets();
  if (state.diffCtx?.ws === id) syncDrawerControls();
}
let refreshing = false;
async function refreshAll(opts = {}) {
  if (refreshing) return;
  refreshing = true;
  const btn = $('#refreshAll');
  if (!opts.silent) btn?.classList.add('is-busy');
  try { await Promise.all(visibleWs().map((w) => refreshWs(w.id, opts))); } finally { refreshing = false; btn?.classList.remove('is-busy'); }
}

// ------------------------------------------------------------------ helpers
function changeCount(st) {
  if (!st || st.missing || st.error) return 0;
  return (st.root?.files?.length || 0) + st.submodules.reduce((n, s) => n + (s.files?.length || 0), 0);
}
function matchFile(f) {
  if (!state.search) return true;
  return f.path.toLowerCase().includes(state.search) || (f.orig || '').toLowerCase().includes(state.search);
}
const STATUS_LETTER = { modified: 'M', added: 'A', deleted: 'D', untracked: 'U', renamed: 'R', conflict: '!' };
const isStaged = (f) => f.x !== ' ' && f.x !== '?';
const hasUnstaged = (f) => f.y !== ' ';
function splitPath(p) {
  const clean = p.replace(/\/$/, '');
  const i = clean.lastIndexOf('/');
  return i < 0 ? ['', p] : [clean.slice(0, i + 1), clean.slice(i + 1) + (p.endsWith('/') ? '/' : '')];
}
function branchMajority(subPath) {
  const counts = {};
  for (const w of visibleWs()) {
    const s = state.status[w.id]?.submodules?.find((x) => x.path === subPath);
    if (s?.branch) counts[s.branch] = (counts[s.branch] || 0) + 1;
  }
  const arr = Object.entries(counts).sort((a, b) => b[1] - a[1]);
  if (arr.length < 2) return null;
  return arr[0][1] > arr[1][1] ? arr[0][0] : '\u0000';
}
// "⤷ from qa" — which main branch this branch was cut from, and how far the base has moved since.
const BASE_SOURCE = {
  saved: 'Saved by the dashboard when the branch was created (or set by you)',
  reflog: 'Found in the git history (reflog)',
  guess: 'Best guess: this branch has the fewest extra commits on top of this main branch. If it is wrong, click to fix it',
};
function baseChip(ws, s) {
  const b = s.base;
  if (!b) return '';
  const tip = `This branch was created from "${b.base}". ${BASE_SOURCE[b.source] || ''}.\nMerge / MR target: ${b.base}\nCompared with ${b.comparedWith}: you have ${b.ahead ?? '?'} commit(s) on top, and ${b.behind ?? '?'} new commit(s) are not in your branch yet.${b.behind ? `\nBefore merging, merge or rebase ${b.base} into your branch.` : ''}\nClick to change the base`;
  return `<span class="chip clickable base-chip ${b.source}" data-setbase="${esc(ws)}|${esc(s.path)}" title="${esc(tip)}">⤷ from <b>${esc(b.base)}</b>${b.source === 'guess' ? ' ?' : ''}</span>` +
    (b.behind ? `<span class="chip warn" title="${esc(`${b.comparedWith} has ${b.behind} new commit(s) that your branch does not have. Update before you merge.`)}">${esc(b.base)} +${b.behind}</span>` : '');
}
async function setBaseDialog(ws, repo) {
  const s = repoStatusOf(ws, repo);
  const br = await api('/api/branches?' + qs({ ws, repo })).catch(() => ({ local: [], remote: [] }));
  const names = [...br.local.map((b) => b.name), ...br.remote.map((b) => b.name)].filter((n) => n !== s?.branch).slice(0, 600);
  const d = dialog(`<h3>“${esc(s?.branch || '')}” was created from which branch?</h3>
    <p class="muted small">Now: <b>${esc(s?.base?.base || '—')}</b> (${esc(BASE_SOURCE[s?.base?.source] || 'unknown')}). This is saved only on your computer, in this repo's .git/config.</p>
    <div class="field"><input class="input mono" id="baseIn" list="baseList" value="${esc(s?.base?.base || '')}" placeholder="qa / uat / master" />
      <datalist id="baseList">${names.map((n) => `<option value="${esc(n)}">`).join('')}</datalist></div>
    <div class="modal-actions"><button class="btn" data-x="auto">Auto-detect</button><button class="btn" data-x="cancel">Cancel</button><button class="btn primary" data-x="save">Save</button></div>`);
  d.querySelector('#baseIn').focus();
  d.addEventListener('click', async (e) => {
    const x = e.target.closest('[data-x]')?.dataset.x;
    if (!x) return;
    if (x === 'cancel') return d.close();
    const r = await gitOp(ws, repo, 'setBase', { base: x === 'auto' ? '' : d.querySelector('#baseIn').value.trim() }, { quiet: true });
    if (r.ok) { d.close(); toast('Base branch saved'); }
  });
}

function jiraLink(branch) {
  let base = state.config.jiraBaseUrl;
  const m = branch && branch.match(/[A-Z][A-Z0-9]+-\d+/);
  if (!base || !m) return '';
  // A bare Jira Cloud address ("https://x.atlassian.net") needs "/browse/" before the ticket key.
  if (/^https?:\/\/[^/]+\.atlassian\.net\/?$/i.test(base)) base = base.replace(/\/?$/, '/browse/');
  return `<a class="jira" href="${esc(base.replace(/\/?$/, '/') + m[0])}" target="_blank" rel="noopener" title="Open ${esc(m[0])} in Jira">${esc(m[0])} ↗</a>`;
}
const showAllFor = (id) => state.showAll[id] ?? true;
const isHidden = (ws, repo) => (state.hidden[ws] || []).includes(repo);
function setHidden(ws, repo, on) {
  const list = new Set(state.hidden[ws] || []);
  on ? list.add(repo) : list.delete(repo);
  state.hidden[ws] = [...list];
  store.set('hiddenSubs', state.hidden);
  render();
  toast(on ? `${repoLabel(ws, repo)} hidden — use the “hidden” chip in the header to show it again` : `${repoLabel(ws, repo)} visible`);
}
const isEditing = () => {
  const a = document.activeElement;
  // The file filter lives in the view toolbar inside #main; typing there must re-render immediately.
  return !!(a && a.id !== 'search' && a.closest?.('#main') && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName));
};
document.addEventListener('focusout', () => setTimeout(() => {
  if (state.pendingRender && !isEditing()) { state.pendingRender = false; render(); }
}, 0));

// ------------------------------------------------------------------ sidebar
function renderSidebar() {
  const groups = {};
  for (const w of state.config.workspaces) (groups[w.group || 'Default'] ||= []).push(w);
  $('#wsList').innerHTML = Object.entries(groups)
    .map(([g, list]) => `
      <div class="group-name">${esc(g)}</div>
      ${list.map((w) => {
        const st = state.status[w.id];
        const n = changeCount(st);
        const shown = state.config.visible.includes(w.id);
        const rb = st && !st.missing && !st.error ? (st.root?.branch || (st.root?.detached ? 'detached' : '')) : '';
        const stateTxt = !st ? '' : st.missing ? '<span class="ws-state bad">folder not found</span>' : st.error ? '<span class="ws-state bad">status error</span>' : '';
        return `<div class="ws-item ${shown ? 'shown' : ''}">
          <label class="ws-check" title="${esc(w.path)}">
            <input type="checkbox" data-vis="${esc(w.id)}" ${shown ? 'checked' : ''} aria-label="Show ${esc(w.name)}" />
            <span class="ws-meta">
              <span class="ws-name">${esc(w.name)}</span>
              <span class="ws-sub">${rb ? `<span class="mono">⎇ ${esc(rb)}</span>` : ''}${stateTxt}</span>
            </span>
          </label>
          ${st && !st.missing && !st.error ? `<span class="count-pill ${n ? 'dirty' : 'clean'}" title="${n} changed file${n === 1 ? '' : 's'} (root + submodules)">${n ? n.toLocaleString() : '✓'}</span>` : ''}
          <span class="ws-acts">
            <button class="icon-btn sm" data-edit="${esc(w.id)}" title="Rename / change group" aria-label="Edit ${esc(w.name)}">✎</button>
            <button class="icon-btn sm" data-del="${esc(w.id)}" title="Remove from dashboard (the folder is not deleted)" aria-label="Remove ${esc(w.name)}">✕</button>
          </span>
        </div>`;
      }).join('')}`)
    .join('') || '<div class="muted small">No folders yet. Click “+ Add”.</div>';
  const vis = visibleWs().length;
  $('#wsHint').textContent = `${vis} of ${state.config.workspaces.length} folder${state.config.workspaces.length === 1 ? '' : 's'} shown · tick to show, same group name = shown together.`;
  renderCtxBar();
}

// Toolbar above Columns / Compare. The file filter, auto refresh and refresh only affect these two views.
function renderCtxBar() {
  const bar = $('#ctxbar');
  if (!bar) return;
  const git = state.view === 'columns' || state.view === 'matrix';
  bar.classList.toggle('hidden', !git);
  if (!git || !state.config) return;
  const vis = visibleWs();
  const names = vis.map((w) => w.name);
  $('#ctxScope').innerHTML = vis.length
    ? `<b>${vis.length} folder${vis.length === 1 ? '' : 's'}</b> <span class="muted" title="${esc(names.join(', '))}">${esc(names.slice(0, 4).join(' · '))}${names.length > 4 ? ` +${names.length - 4}` : ''}</span>`
    : '<span class="muted">No folders shown</span>';
  const times = vis.map((w) => state.status[w.id]?.scannedAt).filter(Boolean).map((t) => new Date(t));
  const loadingN = vis.filter((w) => state.loading[w.id]).length;
  $('#ctxScanned').textContent = loadingN ? `Scanning ${loadingN}…` : times.length ? `Scanned ${new Date(Math.min(...times)).toLocaleTimeString()}` : '';
  $('#ctxExtra').innerHTML = state.view === 'matrix'
    ? `<div class="seg sm" role="group" aria-label="Rows">
        <button data-mxfilter="all" class="${mx.filter === 'all' ? 'active' : ''}" aria-pressed="${mx.filter === 'all'}">All repos</button>
        <button data-mxfilter="diff" class="${mx.filter === 'diff' ? 'active' : ''}" aria-pressed="${mx.filter === 'diff'}" title="Only repos whose branch differs between folders">Branch differs</button>
        <button data-mxfilter="dirty" class="${mx.filter === 'dirty' ? 'active' : ''}" aria-pressed="${mx.filter === 'dirty'}" title="Only repos with changes or unpushed / unpulled commits">Has changes</button>
      </div>`
    : '';
}

async function setVisible(ids) {
  state.config.visible = ids;
  await api('/api/config/visible', { method: 'POST', body: { visible: ids } });
  render();
  renderTargets();
  for (const w of visibleWs()) if (!state.status[w.id]) refreshWs(w.id);
}

// ------------------------------------------------------------------ board (columns)
function render() {
  renderSidebar();
  if (isEditing()) { state.pendingRender = true; return; }
  if (state.view === 'matrix') renderMatrix();
  else if (state.view === 'columns') renderBoard();
  else if (state.view === 'overview') renderOverview();
  $('#overview').classList.toggle('hidden', state.view !== 'overview');
  $('#board').classList.toggle('hidden', state.view !== 'columns');
  $('#matrix').classList.toggle('hidden', state.view !== 'matrix');
  $('#jira').classList.toggle('hidden', state.view !== 'jira');
  $('#gitlab').classList.toggle('hidden', state.view !== 'gitlab');
  $('#runview').classList.toggle('hidden', state.view !== 'run');
  $('#factoryview').classList.toggle('hidden', state.view !== 'factory');
  $('#main').dataset.cur = state.view; // not data-view: the click router treats [data-view] as a tab button
}

function renderOverview() {
  if (!state.config) return;
  const ws = visibleWs();
  const statuses = ws.map((w) => ({ w, st: state.status[w.id] }));
  const changed = statuses.reduce((n, { st }) => n + (st && !st.error && !st.missing
    ? (st.root?.files?.length ? 1 : 0) + (st.submodules || []).filter((s) => s.files?.length).length : 0), 0);
  const branches = new Map();
  for (const { w, st } of statuses) for (const s of st?.submodules || []) {
    if (!s.cloned || !s.branch) continue;
    if (!branches.has(s.path)) branches.set(s.path, []);
    branches.get(s.path).push({ w, s });
  }
  const differing = [...branches.entries()].filter(([, entries]) => new Set(entries.map(({ s }) => s.branch)).size > 1);
  const dirty = statuses.flatMap(({ w, st }) => st && !st.error && !st.missing
    ? [{ w, s: { ...st.root, isRoot: true, path: '' } }, ...(st.submodules || []).map((s) => ({ w, s }))].filter(({ s }) => s.files?.length)
    : []).sort((a, b) => (b.s.files?.length || 0) - (a.s.files?.length || 0));
  const items = [
    ...differing.slice(0, 2).map(([path, entries]) => `<div class="attention-row"><span class="attention-no">⇄</span><div><b>${esc(entries[0].s.name || path)} has different branches</b><p>${entries.map(({ w, s }) => `${esc(w.name)}: <span class="mono">${esc(s.branch)}</span>`).join(' · ')}</p></div><button class="btn sm" data-overview-go="matrix">Compare →</button></div>`),
    ...dirty.slice(0, 3).map(({ w, s }) => `<div class="attention-row"><span class="attention-no">●</span><div><b>${esc(s.isRoot ? 'Root repo' : s.name)} has ${(s.files || []).length.toLocaleString()} changed files</b><p>${esc(w.name)} · <span class="mono">${esc(s.branch || 'detached')}</span></p></div><button class="btn sm" data-jump="${esc(w.id)}|${esc(s.path || '')}">Inspect →</button></div>`),
  ];
  const ready = statuses.some(({ st }) => st && !st.error && !st.missing);
  const cards = statuses.map(({ w, st }) => {
    const n = changeCount(st);
    return `<div class="pulse-row"><span class="folder-mark">${esc(w.name.slice(0, 2).toUpperCase())}</span><div><b>${esc(w.name)}</b><small>${esc(st?.root?.branch || (st ? 'unavailable' : 'scanning…'))} · ${st ? `${n.toLocaleString()} changed files` : 'reading status'}</small></div><span class="spacer"></span><span class="count-pill ${n ? 'dirty' : 'clean'}">${n ? n.toLocaleString() + ' changed' : '✓ clean'}</span></div>`;
  }).join('');
  $('#overview').innerHTML = `<div class="overview-head"><div><div class="eyebrow">Workspace / Today</div><h1>What needs attention</h1><p>Live status across your selected folders. Start with the work that needs a decision.</p></div><button class="btn" data-overview-go="columns">Open projects →</button></div>
    <div class="overview-stats"><div><small>Selected folders</small><strong>${ws.length}</strong></div><div><small>Repos with changes</small><strong>${changed}</strong></div><div><small>Branch differences</small><strong>${differing.length}</strong></div><div><small>Changed files</small><strong>${statuses.reduce((n, { st }) => n + changeCount(st), 0).toLocaleString()}</strong></div></div>
    <div class="overview-grid"><section class="overview-card"><div class="overview-card-head"><h2>Decision queue</h2><span class="muted small">From live git status</span></div>${items.length ? items.join('') : `<div class="empty-state"><b>${ready ? 'Everything is in sync' : 'Reading repositories…'}</b><span>${ready ? 'No changed repos or branch differences in the selected folders.' : 'The decision queue will appear after the first scan.'}</span></div>`}</section>
    <div><section class="overview-focus"><span class="eyebrow">Focus mode</span><h2>Keep the task in context.</h2><p>Choose a repository in Projects, then run an agent with that target already selected.</p><button class="btn" data-overview-agent>Open agent workspace →</button></section><section class="overview-card"><div class="overview-card-head"><h2>Folder pulse</h2><span class="muted small">${ws.length} selected</span></div>${cards || '<div class="empty">Select folders in Projects to start.</div>'}</section></div></div>`;
}

let projectWs = store.get('projectFocusWs', '');
let projectRepo = store.get('projectFocusRepo', null); // null selects the first changed repo; '*' shows every repo.

function renderBoard() {
  if (state.view !== 'columns') return;
  const list = visibleWs();
  const board = $('#board');
  if (!list.length) {
    board.innerHTML = '<div class="empty-state"><b>No folders shown</b><span>Tick a folder in the sidebar, or click “+ Add” to add one.</span></div>';
    return;
  }
  if (!list.some((w) => w.id === projectWs)) { projectWs = list[0].id; projectRepo = null; }
  const w = list.find((item) => item.id === projectWs);
  const st = state.status[w.id];
  if (projectRepo === null && st && !st.error && !st.missing) {
    projectRepo = st.submodules?.find((s) => s.files?.length)?.path || (st.root?.files?.length ? '' : st.submodules?.[0]?.path || '');
    state.open.add(`${w.id}|${projectRepo}`);
  }
  const repos = st && !st.error && !st.missing ? [st.root, ...(st.submodules || [])] : [];
  if (projectRepo !== '*' && projectRepo !== null && repos.length && !repos.some((s) => s.path === projectRepo)) projectRepo = repos[0].path;
  board.style.setProperty('--cols', 1);
  const scrolls = {};
  $$('.files', board).forEach((el) => { scrolls[el.closest('.sub')?.dataset.key] = el.scrollTop; });
  board.innerHTML = `<div class="project-explorer"><aside class="project-folders"><div class="project-pane-head">Folders <span>${list.length}</span></div>${list.map((item) => `<button class="project-folder ${item.id === w.id ? 'active' : ''}" data-projectws="${esc(item.id)}"><b>${esc(item.name)}</b><small>⎇ ${esc(state.status[item.id]?.root?.branch || 'scanning…')} · ${changeCount(state.status[item.id]).toLocaleString()} changes</small></button>`).join('')}<button class="project-manage" data-project-manage>Manage folders</button></aside>
    <aside class="project-repos"><div class="project-pane-head">Repositories <span>${repos.length || '…'}</span></div><button class="project-repo ${projectRepo === '*' ? 'active' : ''}" data-projectrepo="*"><b>All repositories</b><small>Full column view and every action</small></button>${repos.map((s) => `<button class="project-repo ${projectRepo === s.path ? 'active' : ''}" data-projectrepo="${esc(s.path)}"><b>${esc(s.isRoot ? 'Root repo' : s.name)}</b><small>⎇ ${esc(s.branch || 'detached')}</small><span class="count-pill ${(s.files || []).length ? 'dirty' : 'clean'}">${(s.files || []).length ? (s.files || []).length.toLocaleString() + ' changed' : '✓ clean'}</span></button>`).join('')}</aside>
    <div class="project-detail">${renderColumn(w, projectRepo === '*' ? null : projectRepo)}</div></div>`;
  $$('.files', board).forEach((el) => { const k = el.closest('.sub')?.dataset.key; if (scrolls[k]) el.scrollTop = scrolls[k]; });
}

function renderColumn(w, onlyRepo = null) {
  const st = state.status[w.id];
  const loading = state.loading[w.id];
  let body;
  if (!st) body = `<div class="col-msg ${loading ? 'note-loading' : ''}">${loading ? 'Reading git status…' : ''}</div>`;
  else if (st.missing) body = '<div class="col-msg bad">Folder not found on disk.</div>';
  else if (st.error) body = `<div class="col-msg bad">Could not read git status: ${esc(st.error)}</div>`;
  else {
    const parts = [];
    const rootFiles = (st.root.files || []).filter(matchFile);
    const onlyChanged = !showAllFor(w.id);
    if (onlyRepo === null || onlyRepo === '') if (!onlyChanged || onlyRepo === '' || rootFiles.length) parts.push(renderSub(w, repoStatusOf(w.id, ''), rootFiles));
    for (const s of st.submodules) {
      if (onlyRepo !== null && onlyRepo !== s.path) continue;
      const files = (s.files || []).filter(matchFile);
      const key = `${w.id}|${s.path}`;
      const hidden = isHidden(w.id, s.path);
      if (hidden && !state.showHidden[w.id]) continue;
      if (onlyRepo === null && onlyChanged && !files.length && !s.ahead && !state.commitOpen.has(key) && !hidden) continue;
      if (state.search && !files.length) continue;
      parts.push(renderSub(w, s, files, hidden));
    }
    body = parts.join('') || `<div class="col-msg">${state.search ? 'No changed file matches the filter.' : '✓ Every repo is clean.'}</div>`;
  }
  const total = changeCount(st);
  const ok = st && !st.missing && !st.error;
  const changedSubs = ok ? st.submodules.filter((s) => s.files?.length).length + (st.root.files?.length ? 1 : 0) : 0;
  const repoN = ok ? st.submodules.length + 1 : 0;
  const rb = st?.root?.branch;
  const hiddenN = (state.hidden[w.id] || []).length;
  return `<section class="col" data-ws="${esc(w.id)}" aria-label="${esc(w.name)}">
    <div class="col-head">
      <div class="col-title">
        <h2 title="${esc(w.name)} — ${esc(w.path)}">${esc(w.name)}</h2>
        ${ok ? `<span class="count-pill ${total ? 'dirty' : 'clean'}" title="Changed files in this folder (root + submodules)">${total ? `${total.toLocaleString()} changed` : '✓ clean'}</span>` : ''}
        <span class="spacer"></span>
        <button class="icon-btn" data-act="bulk" data-ws="${esc(w.id)}" title="Switch branch in many submodules of this folder" aria-label="Switch branch in many submodules">⇄</button>
        <button class="icon-btn ${loading ? 'spinning' : ''}" data-act="refresh" data-ws="${esc(w.id)}" title="Refresh this folder" aria-label="Refresh ${esc(w.name)}">⟳</button>
        <button class="icon-btn" data-act="wsmore" data-ws="${esc(w.id)}" title="Fetch all, pull all, open, copy path…" aria-label="More actions for ${esc(w.name)}">⋯</button>
      </div>
      ${ok ? `<div class="col-branch">
        <span class="chip branch clickable root-branch" role="button" tabindex="0" data-branch="${esc(w.id)}|" title="Root repo branch — click to switch">⎇ ${esc(rb || (st.root.detached ? 'detached HEAD' : '?'))} <span class="swap" aria-hidden="true">⇄</span></span>
        ${st.root.ahead ? `<span class="flag warn" title="Root commits not pushed">↑${st.root.ahead} to push</span>` : ''}${st.root.behind ? `<span class="flag" title="Root commits to pull">↓${st.root.behind} to pull</span>` : ''}${jiraLink(rb)}
      </div>
      <div class="col-stats">
        <span class="muted small">${changedSubs}/${repoN} repos dirty</span>
        ${hiddenN ? `<button class="chip clickable ${state.showHidden[w.id] ? 'warn' : ''}" data-showhidden="${esc(w.id)}" title="Show or hide the repos you hid">${state.showHidden[w.id] ? 'Hide' : 'Show'} ${hiddenN} hidden</button>` : ''}
        <button class="toggle ${showAllFor(w.id) ? 'on' : ''}" data-showall="${esc(w.id)}" aria-pressed="${showAllFor(w.id)}" title="ON: show every repo · OFF: only repos with changes"><span class="knob"></span>All repos</button>
      </div>` : ''}
    </div>
    <div class="col-body">${body}</div>
  </section>`;
}

function renderSub(w, s, files, hidden = false) {
  const key = `${w.id}|${s.path}`;
  const isOpen = state.open.has(key) || (state.search && files.length);
  const n = s.files?.length || 0;
  const maj = s.isRoot ? null : branchMajority(s.path);
  const branchDiff = maj && s.branch && s.branch !== maj;
  const a = (act, label, title = '') => `<button class="btn sm" data-act="${act}" data-ws="${esc(w.id)}" data-repo="${esc(s.path)}" title="${esc(title)}">${label}</button>`;
  // line 2: branch + state flags; line 3: references (base branch, Jira, MR)
  const flags = [];
  const refs = [];
  if (!s.cloned) flags.push('<span class="flag muted-flag" title="This submodule is listed in .gitmodules but not checked out here">not cloned</span>');
  else {
    flags.push(`<span class="chip branch clickable ${branchDiff ? 'diff' : ''}" role="button" tabindex="0" data-branch="${esc(key)}" title="${branchDiff ? `Branch differs: most shown folders are on “${maj === '\u0000' ? 'mixed branches' : maj}”. ` : ''}Click to switch branch">${branchDiff ? '<span class="diff-mark" aria-hidden="true">≠</span>' : ''}${esc(s.detached ? 'detached HEAD' : s.branch || '?')} <span class="swap" aria-hidden="true">⇄</span></span>`);
    if (branchDiff) flags.push(`<span class="flag diverge" title="Other folders have this repo on a different branch">${maj === '\u0000' ? 'mixed across folders' : `others on ${esc(maj)}`}</span>`);
    refs.push(baseChip(w.id, s));
    refs.push(jiraLink(s.branch));
    refs.push(mrChip(w.id, s));
  }
  if (s.ahead) flags.push(`<span class="flag warn" title="Commits not pushed">↑${s.ahead} to push</span>`);
  if (s.behind) flags.push(`<span class="flag" title="Commits to pull">↓${s.behind} to pull</span>`);
  if (s.gone) flags.push('<span class="flag bad" title="The upstream branch was deleted on the remote">upstream gone</span>');
  if (s.pointer && !s.isRoot) flags.push('<span class="flag ptr" title="The submodule commit differs from the one recorded in the parent repo">⇕ parent pointer</span>');
  if (s.nested) flags.push('<span class="flag warn" title="This folder is its own git repo, but it is not listed in .gitmodules on the current root branch. It is shown here so you can still see its changes.">not in .gitmodules</span>');
  if (s.error) flags.push(`<span class="flag bad">${esc(s.error)}</span>`);
  const refHtml = refs.filter(Boolean).join('');

  let commitBox = '';
  if (state.commitOpen.has(key)) {
    const all = state.commitAll[key] ?? !(s.files || []).some(isStaged);
    commitBox = `<div class="commit-box">
      <textarea class="input" data-commitmsg="${esc(key)}" placeholder="Commit message… (Ctrl+Enter = commit)" aria-label="Commit message for ${esc(repoLabel(w.id, s.path))}">${esc(state.commitDraft[key] || '')}</textarea>
      <div class="row">
        <label class="chk"><input type="checkbox" data-commitall="${esc(key)}" ${all ? 'checked' : ''}/> Stage all changes</label>
        <span class="spacer"></span>
        ${a('aimsg', '✨ AI message', 'Let Claude write the commit message')}
        <button class="btn sm primary" data-act="docommit" data-ws="${esc(w.id)}" data-repo="${esc(s.path)}">Commit</button>
        ${a('docommitpush', 'Commit &amp; Push')}
      </div>
    </div>`;
  }
  const count = !s.cloned ? '' : n
    ? `<span class="count-pill dirty" title="${n} changed file${n === 1 ? '' : 's'}">${state.search ? `${files.length.toLocaleString()}/` : ''}${n.toLocaleString()} changed</span>`
    : '<span class="count-pill clean" title="No uncommitted changes">✓ clean</span>';

  return `<div class="sub ${n ? 'dirty' : ''} ${branchDiff ? 'diverged' : ''} ${isOpen ? 'open' : ''} ${hidden ? 'is-hidden' : ''}" data-key="${esc(key)}">
    <div class="sub-head" data-toggle="${esc(key)}" role="button" tabindex="0" aria-expanded="${!!isOpen}">
      <span class="caret" aria-hidden="true">▶</span>
      <span class="sub-name" title="${esc(s.path || 'root repo')}">${esc(s.isRoot ? 'Root repo' : s.name)}</span>
      <span class="right">${s.isRoot ? '' : `<button class="fa hide-btn" data-hide="${esc(key)}" title="${hidden ? 'Show this repo again' : 'Hide this repo from the column'}">${hidden ? 'Unhide' : 'Hide'}</button>`}${count}</span>
    </div>
    <div class="sub-meta">${flags.join('')}</div>
    ${refHtml ? `<div class="sub-refs">${refHtml}</div>` : ''}
    ${isOpen ? `
      ${s.lastCommit ? `<div class="sub-commit" title="${esc(s.lastCommit.subject)} — ${esc(s.lastCommit.author)}"><span class="mono">${esc(s.lastCommit.hash)}</span> ${esc(s.lastCommit.subject)} · ${esc(s.lastCommit.when)}</div>` : ''}
      ${s.cloned ? `<div class="sub-actions" role="toolbar" aria-label="Actions for ${esc(repoLabel(w.id, s.path))}">
        ${a('branch', '⇄ Branch', 'See all branches, switch, or create a new one')}
        ${a('pull', `⇣ Pull${s.behind ? ' ' + s.behind : ''}`, 'git pull --ff-only')}
        ${a('push', `⇡ Push${s.ahead ? ' ' + s.ahead : ''}`, 'git push (asks first)')}
        ${a('commit', '✓ Commit')}
        ${a('history', 'History')}
        ${a('agent', 'Agent', 'Run the AI agent in this repo')}
        ${a('more', '⋯', 'Fetch, stash, stage all, open in editor…')}
      </div>` : ''}
      ${commitBox}
      ${files.length ? `<div class="files">${renderFileSections(w, s, files)}</div>` : ''}
    ` : ''}
  </div>`;
}

// VS Code-style split: Merge Changes (conflicts) / Staged Changes (HEAD→index) / Changes (index→working tree).
// A partly staged file shows up in both Staged and Changes.
function fileSections(files) {
  const merge = files.filter((f) => f.kind === 'conflict');
  const rest = files.filter((f) => f.kind !== 'conflict');
  return [
    { area: 'merge', title: 'Merge Changes', list: merge },
    { area: 'staged', title: 'Staged Changes', list: rest.filter(isStaged) },
    { area: 'unstaged', title: 'Changes', list: rest.filter((f) => hasUnstaged(f) || f.kind === 'untracked') },
  ].filter((sec) => sec.list.length);
}
function renderFileSections(w, s, files) {
  const repoAttrs = `data-ws="${esc(w.id)}" data-repo="${esc(s.path)}"`;
  return fileSections(files).map((sec) => {
    const k = `${w.id}|${s.path}|${sec.area}`;
    const collapsed = state.secCollapsed.has(k);
    const actions = sec.area === 'staged'
      ? `<button class="fa" data-secact="unstageAll" ${repoAttrs} title="Unstage all">−</button>`
      : sec.area === 'unstaged'
        ? `<button class="fa danger" data-discardall="${esc(k)}" title="Discard ALL changes in this section">↺</button><button class="fa" data-secact="stageAll" ${repoAttrs} title="Stage all changes">+</button>`
        : '';
    // Multi-select: checkboxes per file, a select-all box on the header, and a bar with bulk actions.
    const sel = selectedIn(k, sec.list);
    const all = sel.length && sel.length === sec.list.length;
    const bar = sel.length ? `<div class="sel-bar" data-selbar="${esc(k)}">
        <b>${sel.length} selected</b>
        ${sec.area === 'staged'
          ? `<button class="btn sm" data-selact="unstage">− Unstage</button>`
          : `<button class="btn sm" data-selact="stage">+ Stage</button><button class="btn sm danger" data-selact="discard">↺ Discard ${sel.length}</button>`}
        <button class="link" data-selact="clear">Clear</button>
      </div>` : '';
    return `<div class="fsec ${sec.area} ${collapsed ? 'collapsed' : ''}" data-sec="${esc(k)}">
        ${sec.area !== 'merge' ? `<input type="checkbox" class="fsel-all" data-selall="${esc(k)}" ${all ? 'checked' : ''} title="Sab select / unselect" />` : ''}
        <span class="caret">▶</span><span>${sec.title}</span><span class="badge ${sec.area === 'staged' ? 'staged-badge' : ''}">${sec.list.length}</span>
        <span class="fsec-actions">${actions}</span>
      </div>${bar}${collapsed ? '' : renderFileList(k, sec.list, (f) => renderFile(w, s, f, sec.area, sel.includes(f.path)))}`;
  }).join('');
}
// Very long lists (thousands of generated files) stay usable: render the first rows, reveal the rest on demand.
// Selection, "select all" and bulk actions work on the full list, not only on the rendered rows.
const FILE_PAGE = 200;
const fileShowAll = new Set();
function renderFileList(k, list, row) {
  if (list.length <= FILE_PAGE || fileShowAll.has(k)) return list.map(row).join('');
  return list.slice(0, FILE_PAGE).map(row).join('') +
    `<div class="more-row"><span class="muted">Showing ${FILE_PAGE} of ${list.length.toLocaleString()} files</span><button class="btn sm" data-showfiles="${esc(k)}">Show all ${list.length.toLocaleString()}</button></div>`;
}

// Unstaging a renamed file must unstage the removal of the old name too.
const withOldName = (op, file, orig) => (op === 'unstage' && orig ? [file, orig] : [file]);

// ---- multi-select state: "ws|repo|area" -> Set(paths). Stale paths drop out automatically after refresh.
const selection = new Map();
function selectedIn(k, list) {
  const set = selection.get(k);
  if (!set) return [];
  const live = list.map((f) => f.path).filter((p) => set.has(p));
  if (live.length !== set.size) selection.set(k, new Set(live));
  return live;
}
let lastSel = null; // { k, path } for shift-click ranges
function toggleSelect(k, path, on, shift) {
  const [ws, ...rest] = k.split('|');
  const area = rest.pop();
  const repo = rest.join('|');
  const list = (fileSections((repoStatusOf(ws, repo)?.files || []).filter(matchFile)).find((s) => s.area === area)?.list || []).map((f) => f.path);
  const set = selection.get(k) || new Set();
  if (shift && lastSel?.k === k) {
    const a = list.indexOf(lastSel.path);
    const b = list.indexOf(path);
    if (a >= 0 && b >= 0) for (const p of list.slice(Math.min(a, b), Math.max(a, b) + 1)) on ? set.add(p) : set.delete(p);
  } else on ? set.add(path) : set.delete(path);
  selection.set(k, set);
  lastSel = { k, path };
  renderBoard();
}
async function bulkFileAction(k, action, paths) {
  const [ws, ...rest] = k.split('|');
  const area = rest.pop();
  const repo = rest.join('|');
  const files = repoStatusOf(ws, repo)?.files || [];
  const items = paths.map((p) => files.find((f) => f.path === p)).filter(Boolean);
  if (!items.length) return;
  if (action === 'stage' || action === 'unstage') {
    const r = await gitOp(ws, repo, action, { files: items.flatMap((f) => withOldName(action, f.path, f.orig)) }, { quiet: true });
    if (r.ok) { selection.delete(k); toast(`${items.length} file(s) ${action === 'stage' ? 'staged' : 'unstaged'}`); renderBoard(); }
    return;
  }
  // discard
  const newOnes = items.filter((f) => f.kind === 'untracked' || (f.kind === 'added' && area !== 'unstaged')).length;
  const shown = items.slice(0, 12).map((f) => `• ${f.path}`).join('\n') + (items.length > 12 ? `\n…and ${items.length - 12} more files` : '');
  const ok = await choose(`Discard changes in ${items.length} file(s)?`,
    `${area === 'unstaged' ? 'Only unstaged changes will be removed (staged changes stay).' : 'All uncommitted changes will be removed.'}${newOnes ? ` ${newOnes} new file(s) will be deleted.` : ''} This cannot be undone.\n\n${shown}`,
    [{ label: 'Cancel', value: false }, { label: `Discard ${items.length}`, value: true, danger: true, primary: true }]);
  if (!ok) return;
  const r = await api('/api/git', { method: 'POST', body: { ws, repo, op: 'discardMany', area, items: items.map((f) => ({ path: f.path, kind: f.kind })) } }).catch((e) => ({ ok: false, error: e.message }));
  selection.delete(k);
  if (r.failed?.length) errorBox(`${r.done || 0} discarded, ${r.failed.length} failed`, r.error);
  else if (!r.ok) errorBox('Discard failed', r.error);
  else toast(`${r.done} file(s) discarded`);
  if (state.diffCtx?.ws === ws && state.diffCtx?.repo === repo && items.some((f) => f.path === state.diffCtx.file)) closeDiff();
  refreshWs(ws);
}

function renderFile(w, s, f, area, checked = false) {
  const [dir, base] = splitPath(f.path);
  const c = state.diffCtx;
  const active = c && !c.commit && c.ws === w.id && c.repo === s.path && c.file === f.path && c.area === area;
  const st = area === 'staged' ? f.staged : area === 'unstaged' ? f.unstaged : f;
  const nums = st?.binary ? '<span class="muted">bin</span>' : st && st.add != null ? `<span class="a">+${st.add}</span><span class="d">−${st.del}</span>` : '';
  const letter = area === 'staged' ? kindOfCode(f.x) : area === 'unstaged' ? (f.kind === 'untracked' ? 'untracked' : kindOfCode(f.y)) : f.kind;
  const ed = editorName();
  return `<div class="file ${active ? 'active' : ''} ${checked ? 'checked' : ''}" tabindex="0" data-file="${esc(f.path)}" data-orig="${esc(f.orig || '')}" data-kind="${f.kind}" data-area="${area}" data-ws="${esc(w.id)}" data-repo="${esc(s.path)}" title="${esc((f.orig ? f.orig + ' → ' : '') + f.path)}">
    ${area !== 'merge' ? `<input type="checkbox" class="fsel" data-fsel="${esc(`${w.id}|${s.path}|${area}`)}" ${checked ? 'checked' : ''} title="Select (Shift+click = range)" />` : ''}
    <span class="st ${letter}">${STATUS_LETTER[letter] || '?'}</span>
    <span class="fpath"><bdi><span class="dir">${esc(dir)}</span>${esc(base)}</bdi></span>
    <span class="nums">${nums}</span>
    <span class="factions" role="toolbar" aria-label="File actions">
      ${area === 'staged' ? '<button class="fa" data-fileact="unstage" title="Unstage">−</button>' : '<button class="fa" data-fileact="stage" title="Stage">+</button>'}
      ${area === 'unstaged' ? `<button class="fa danger" data-fileact="discard" title="Discard changes">↺</button>` : ''}
      <button class="fa" data-fileact="open" title="Open in ${ed}">⌘</button>
      <button class="fa" data-fileact="copy" title="Copy full path">⧉</button>
    </span>
  </div>`;
}
function kindOfCode(c) {
  return { M: 'modified', A: 'added', D: 'deleted', R: 'renamed', C: 'added', U: 'conflict', T: 'modified' }[c] || 'modified';
}
const editorName = () => (state.config?.editor === 'cursor' ? 'Cursor' : 'VS Code');

// ------------------------------------------------------------------ matrix (compare view)
// Rows = repos (root + submodules), columns = shown folders. Sticky header row + sticky repo column; only the
// matrix scrolls sideways. A branch that differs from the other folders gets a ≠ marker, bold text and a
// colored outline (never color alone). "Not in this folder" is shown differently from "clean" and "not cloned".
const mx = { filter: store.get('mxFilter', 'all'), openCells: new Set() };
const MX_TIE = ' tie '; // no git branch name can contain spaces
const MX_FILES = 3;       // file names shown in a cell before "Show files"
const MX_FILE_PAGE = 150; // files listed when a cell is expanded
function mxCell(w, p) {
  const st = state.status[w.id];
  if (!st) return { kind: 'loading' };
  if (st.error || st.missing) return { kind: 'error', text: st.missing ? 'folder not found' : 'status error' };
  const s = repoStatusOf(w.id, p);
  if (!s) return { kind: 'missing' };
  if (!s.cloned) return { kind: 'notcloned', s };
  return { kind: 'repo', s, files: (s.files || []).filter(matchFile) };
}
function renderMatrix() {
  const list = visibleWs();
  if (!list.length) { $('#matrix').innerHTML = '<div class="empty-state"><b>No folders shown</b><span>Tick at least two folders in the sidebar to compare them.</span></div>'; return; }
  const names = [];
  for (const w of list) for (const s of state.status[w.id]?.submodules || []) if (!names.includes(s.path)) names.push(s.path);
  const allRows = ['', ...names.filter((p) => !list.every((w) => isHidden(w.id, p)))];
  const rows = allRows.map((p) => {
    const cells = list.map((w) => mxCell(w, p));
    const branches = new Set(cells.filter((c) => c.kind === 'repo').map((c) => (c.s.detached ? '(detached)' : c.s.branch || '?')));
    const dirty = cells.some((c) => c.kind === 'repo' && (c.files.length || c.s.ahead || c.s.behind));
    const gaps = cells.filter((c) => c.kind === 'missing' || c.kind === 'notcloned').length;
    const counts = {};
    for (const c of cells) if (c.kind === 'repo') { const b = c.s.detached ? '(detached)' : c.s.branch || '?'; counts[b] = (counts[b] || 0) + 1; }
    const ranked = Object.entries(counts).sort((a, b) => b[1] - a[1]);
    const maj = ranked.length < 2 ? null : ranked[0][1] > ranked[1][1] ? ranked[0][0] : MX_TIE;
    return { p, cells, branches, dirty, gaps, maj };
  });
  const shown = rows.filter((r) => mx.filter === 'all' || (mx.filter === 'diff' ? r.branches.size > 1 : r.dirty));
  const diffN = rows.filter((r) => r.branches.size > 1).length;
  const head = `<thead><tr><th class="mx-corner" scope="col">Repo <span class="muted small">${rows.length} · ${diffN} with different branches</span></th>${list.map((w) => {
    const st = state.status[w.id];
    const total = changeCount(st);
    return `<th scope="col"><div class="mx-folder">${esc(w.name)}</div>
      <div class="mx-folder-sub"><span class="mono">⎇ ${esc(st?.root?.branch || (st?.root?.detached ? 'detached' : '—'))}</span>${st && !st.error && !st.missing ? `<span class="count-pill ${total ? 'dirty' : 'clean'}">${total ? total.toLocaleString() + ' changed' : '✓ clean'}</span>` : ''}</div></th>`;
  }).join('')}</tr></thead>`;
  const body = shown.map((r) => {
    const label = r.p ? esc(r.p) : '<span class="muted">(root repo)</span>';
    const tag = r.branches.size > 1 ? `<span class="flag diverge" title="${esc([...r.branches].join(', '))}">≠ ${r.branches.size} branches</span>` : '';
    const gapTag = r.gaps ? `<span class="flag muted-flag" title="Missing or not cloned in ${r.gaps} folder(s)">${r.gaps} missing</span>` : '';
    return `<tr class="${r.branches.size > 1 ? 'mx-diverged' : ''}"><th scope="row" class="mx-repo">
        <div class="mx-repo-name">${label}</div>
        <div class="mx-repo-tags">${tag}${gapTag}
          <button class="btn xs" data-act="rowbulk" data-repo="${esc(r.p)}" title="Switch this repo to one branch in all shown folders (you confirm the list first)">⇄ Switch in all…</button></div>
      </th>${r.cells.map((c, i) => renderMxCell(list[i], r, c)).join('')}</tr>`;
  }).join('') || `<tr><td class="mx-none" colspan="${list.length + 1}">${mx.filter === 'diff' ? '✓ Every repo is on the same branch in all shown folders.' : '✓ No repo has changes or unpushed / unpulled commits.'}</td></tr>`;
  const scroller = $('#matrix .mx-scroll');
  const keep = scroller ? [scroller.scrollLeft, scroller.scrollTop] : null;
  $('#matrix').innerHTML = `<div class="mx-scroll"><table class="mx" style="--mx-cols:${list.length}">${head}<tbody>${body}</tbody></table></div>
    <p class="mx-legend muted small"><span class="flag diverge">≠</span> branch differs from the other folders · <span class="mx-key missing"></span> repo not in this folder · <span class="flag muted-flag">not cloned</span> listed but not checked out · Click a cell to open that repo in Columns.</p>`;
  if (keep) { const sc = $('#matrix .mx-scroll'); sc.scrollLeft = keep[0]; sc.scrollTop = keep[1]; }
}
function renderMxCell(w, r, c) {
  const jump = `data-jump="${esc(w.id)}|${esc(r.p)}"`;
  if (c.kind === 'loading') return '<td class="mx-cell muted"><span class="note-loading small">reading…</span></td>';
  if (c.kind === 'error') return `<td class="mx-cell mx-gap"><span class="flag bad">${esc(c.text)}</span></td>`;
  if (c.kind === 'missing') return '<td class="mx-cell mx-gap missing"><span class="muted small">not in this folder</span></td>';
  if (c.kind === 'notcloned') return '<td class="mx-cell mx-gap"><span class="flag muted-flag">not cloned</span></td>';
  const s = c.s;
  const br = s.detached ? 'detached HEAD' : s.branch || '?';
  const differs = !!r.maj && (r.maj === MX_TIE || (s.detached ? '(detached)' : s.branch || '?') !== r.maj);
  const n = (s.files || []).length;
  const key = `${w.id}|${r.p}`;
  const open = mx.openCells.has(key);
  const files = c.files;
  const list = open
    ? `<div class="mx-files open">${files.slice(0, MX_FILE_PAGE).map((f) => `<div><span class="st ${f.kind}">${STATUS_LETTER[f.kind] || '?'}</span> <span title="${esc(f.path)}">${esc(f.path)}</span></div>`).join('')}
        ${files.length > MX_FILE_PAGE ? `<div class="muted">…and ${(files.length - MX_FILE_PAGE).toLocaleString()} more — open the card to see all</div>` : ''}</div>`
    : files.length ? `<div class="mx-files">${files.slice(0, MX_FILES).map((f) => `<div><span class="st ${f.kind}">${STATUS_LETTER[f.kind] || '?'}</span> ${esc(splitPath(f.path)[1])}</div>`).join('')}</div>` : '';
  return `<td class="mx-cell ${differs ? 'differs' : ''} ${n ? 'dirty' : ''}">
    <button class="mx-open" ${jump} title="Open ${esc(repoLabel(w.id, r.p))} in Columns">
      <span class="chip branch ${differs ? 'diff' : ''}">${differs ? '<span class="diff-mark" aria-label="differs">≠</span>' : ''}${esc(br)}</span>
    </button>
    <div class="mx-state">
      ${n ? `<span class="count-pill dirty">${state.search ? `${files.length.toLocaleString()}/` : ''}${n.toLocaleString()} changed</span>` : '<span class="count-pill clean">✓ clean</span>'}
      ${s.ahead ? `<span class="flag warn" title="Commits not pushed">↑${s.ahead}</span>` : ''}${s.behind ? `<span class="flag" title="Commits to pull">↓${s.behind}</span>` : ''}
      ${s.pointer && r.p ? '<span class="flag ptr" title="Submodule commit differs from the one recorded in the parent repo">⇕ ptr</span>' : ''}
    </div>
    ${list}
    ${files.length > MX_FILES ? `<button class="link mx-more" data-mxcell="${esc(key)}" aria-expanded="${open}">${open ? 'Hide files' : `Show ${files.length > MX_FILE_PAGE ? `first ${MX_FILE_PAGE} of ` : ''}${files.length.toLocaleString()} files`}</button>` : ''}
  </td>`;
}

// ------------------------------------------------------------------ diff parsing / rendering
function parseDiff(text) {
  const rows = [];
  let o = 0, n = 0, inHunk = false, adds = 0, dels = 0;
  const lines = text.split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  for (const l of lines) {
    if (l.startsWith('diff --git ')) {
      inHunk = false;
      const m = l.match(/^diff --git a\/(.*) b\/(.*)$/);
      rows.push({ type: 'file', text: m ? m[2] : l });
      continue;
    }
    const h = l.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/);
    if (h) { o = +h[1]; n = +h[2]; inHunk = true; rows.push({ type: 'hunk', text: l }); continue; }
    if (inHunk) {
      const c = l[0];
      if (c === '+') { rows.push({ type: 'add', text: l.slice(1), newNo: n++ }); adds++; continue; }
      if (c === '-') { rows.push({ type: 'del', text: l.slice(1), oldNo: o++, atNew: n }); dels++; continue; }
      if (c === ' ' || l === '') { rows.push({ type: 'ctx', text: l.slice(1), oldNo: o++, newNo: n++ }); continue; }
      if (c === '\\') { rows.push({ type: 'meta', text: l }); continue; }
      inHunk = false;
    }
    if (/^(index |--- |\+\+\+ )/.test(l)) rows.push({ type: 'hdr', text: l });
    else rows.push({ type: 'meta', text: l });
  }
  return { rows, adds, dels };
}

function renderUnified(rows, multi) {
  return rows.map((r) => {
    if (r.type === 'hdr') return '';
    if (r.type === 'file') return multi ? `<div class="dfile">${esc(r.text)}</div>` : '';
    if (r.type === 'hunk') return `<div class="dl hunk"><span class="g"></span><span class="g"></span><span class="c">${esc(r.text)}</span></div>`;
    if (r.type === 'meta') return `<div class="dl meta"><span class="g"></span><span class="g"></span><span class="c">${esc(r.text) || ' '}</span></div>`;
    return `<div class="dl ${r.type}"><span class="g">${r.oldNo ?? ''}</span><span class="g" ${r.newNo ? `data-ln="${r.newNo}" title="Open at line ${r.newNo}"` : ''}>${r.newNo ?? ''}</span><span class="c">${esc(r.text) || ' '}</span></div>`;
  }).join('');
}

function renderSplit(rows, multi) {
  const out = [];
  let dels = [], adds = [];
  const flush = () => {
    const n = Math.max(dels.length, adds.length);
    for (let i = 0; i < n; i++) {
      const d = dels[i], a = adds[i];
      out.push(`<div class="n">${d ? d.oldNo : ''}</div><div class="l ${d ? 'del' : 'empty-side'}">${d ? esc(d.text) : ''}</div><div class="n" ${a ? `data-ln="${a.newNo}"` : ''}>${a ? a.newNo : ''}</div><div class="${a ? 'add' : 'empty-side'}">${a ? esc(a.text) : ''}</div>`);
    }
    dels = []; adds = [];
  };
  for (const r of rows) {
    if (r.type === 'del') { if (adds.length) flush(); dels.push(r); continue; }
    if (r.type === 'add') { adds.push(r); continue; }
    flush();
    if (r.type === 'ctx') out.push(`<div class="n">${r.oldNo}</div><div class="l">${esc(r.text)}</div><div class="n" data-ln="${r.newNo}">${r.newNo}</div><div>${esc(r.text)}</div>`);
    else if (r.type === 'hunk') out.push(`<div class="hunkrow">${esc(r.text)}</div>`);
    else if (r.type === 'file') { if (multi) out.push(`<div class="filerow">${esc(r.text)}</div>`); }
    else if (r.type === 'meta') out.push(`<div class="metarow">${esc(r.text) || ' '}</div>`);
  }
  flush();
  return `<div class="split">${out.join('')}</div>`;
}

function renderRaw(raw, parsed) {
  if (raw.tooLarge) return `<div class="note">This file is too big to show (${Math.round(raw.size / 1024)} KB). Open it in your editor.</div>`;
  if (raw.binary) return '<div class="note">This is a binary file, so it cannot be shown.</div>';
  if (raw.missing) return '<div class="note">File not found.</div>';
  const added = new Set();
  const delAt = new Set();
  for (const r of parsed.rows) {
    if (r.type === 'add') added.add(r.newNo);
    if (r.type === 'del') delAt.add(r.atNew);
  }
  const lines = raw.text.split(/\r?\n/);
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  const src = raw.source !== 'working tree' ? `<div class="note" style="padding:8px 14px">Source: ${esc(raw.source)}</div>` : '';
  return src + lines.map((l, i) => {
    const no = i + 1;
    return `<div class="dl ${added.has(no) ? 'add' : ''} ${delAt.has(no) ? 'delmark' : ''}"><span class="g" data-ln="${no}">${no}</span><span class="c">${esc(l) || ' '}</span></div>`;
  }).join('');
}

// ------------------------------------------------------------------ diff drawer
let loadToken = 0;
function currentFileStatus() {
  const c = state.diffCtx;
  if (!c || c.commit) return null;
  return repoStatusOf(c.ws, c.repo)?.files?.find((f) => f.path === c.file) || null;
}
function syncDrawerControls() {
  const c = state.diffCtx;
  const d = state.diff;
  $('#drawer').classList.toggle('wide', d.wide);
  $$('#modeSeg button').forEach((b) => b.classList.toggle('active', b.dataset.mode === d.mode));
  $$('#layoutSeg button').forEach((b) => b.classList.toggle('active', b.dataset.layout === d.layout));
  const raw = d.mode === 'raw' && !c?.commit;
  $('#modeSeg').classList.toggle('hidden', !!c?.commit);
  $('#layoutSeg').classList.toggle('hidden', raw);
  $('#wsWrap').classList.toggle('hidden', raw);
  $('#ignoreWs').checked = d.ignoreWs;
  $('#wrapLines').checked = d.wrap;
  $('#diffBody').classList.toggle('wrap', d.wrap);
  const f = currentFileStatus();
  $('#fileActions').classList.toggle('hidden', !f);
  $('#copyPath').classList.toggle('hidden', !!c?.commit);
  $('#diffOpen').classList.toggle('hidden', !!c?.commit);
  $('#diffCursor').classList.toggle('hidden', !!c?.commit);
  $('#prevFile').disabled = $('#nextFile').disabled = !!c?.commit;
  if (f) {
    const stageMode = c.area === 'staged' ? 'unstage' : 'stage';
    $('#fileStage').textContent = stageMode === 'stage' ? '+ Stage' : '− Unstage';
    $('#fileStage').dataset.op = stageMode;
    $('#fileDiscard').classList.toggle('hidden', c.area !== 'unstaged');
  }
}
const AREA_LABEL = { staged: 'Staged (HEAD → index)', unstaged: 'Changes (index → working tree)', merge: 'Merge conflict' };
// Ordered (file, area) list exactly as shown in the card, for ↑/↓ navigation.
function navList(ws, repo) {
  const files = (repoStatusOf(ws, repo)?.files || []).filter(matchFile);
  return fileSections(files).flatMap((sec) => sec.list.map((f) => ({ f, area: sec.area })));
}
async function openDiff(ctx) {
  state.diffCtx = ctx;
  state.diffCache.clear();
  if (ctx.loader) {
    $('#diffTitle').textContent = ctx.title || '';
    $('#diffSub').textContent = ctx.sub || '';
  } else if (ctx.commit) {
    $('#diffTitle').textContent = ctx.title || ctx.commit.slice(0, 10);
    $('#diffSub').textContent = `${repoLabel(ctx.ws, ctx.repo)}  ·  commit ${ctx.commit.slice(0, 10)}`;
  } else {
    $('#diffTitle').textContent = ctx.file;
    $('#diffSub').textContent = `${repoLabel(ctx.ws, ctx.repo)}  ·  ${AREA_LABEL[ctx.area] || ''}${ctx.orig ? `  ·  renamed from ${ctx.orig}` : ''}`;
  }
  $('#drawer').classList.add('open');
  syncDrawerControls();
  $$('.file.active').forEach((el) => el.classList.remove('active'));
  if (!ctx.commit) $$(`.file[data-ws="${CSS.escape(ctx.ws)}"][data-repo="${CSS.escape(ctx.repo)}"]`).find((el) => el.dataset.file === ctx.file && el.dataset.area === ctx.area)?.classList.add('active');
  await loadDiffView();
}
async function getDiffText(ctx) {
  const key = `${ctx.commit || ctx.file}|${ctx.area}|${state.diff.ignoreWs}`;
  if (state.diffCache.has(key)) return state.diffCache.get(key);
  const ws = state.diff.ignoreWs ? '1' : '';
  const r = ctx.loader ? await ctx.loader()
    : ctx.commit
    ? await api('/api/show?' + qs({ ws: ctx.ws, repo: ctx.repo, hash: ctx.commit, ignoreWs: ws }))
    : await api('/api/diff?' + qs({ ws: ctx.ws, repo: ctx.repo, file: ctx.file, kind: ctx.kind, orig: ctx.orig, ignoreWs: ws, area: ctx.area === 'merge' ? '' : ctx.area }));
  state.diffCache.set(key, r);
  return r;
}
async function loadDiffView() {
  const ctx = state.diffCtx;
  if (!ctx) return;
  const token = ++loadToken;
  const body = $('#diffBody');
  body.innerHTML = '<div class="note note-loading">Loading…</div>';
  try {
    const d = await getDiffText(ctx);
    const parsed = d.plain ? { rows: d.text.split('\n').map((t) => ({ type: 'meta', text: t })), adds: 0, dels: 0 } : parseDiff(d.text);
    let html;
    if (state.diff.mode === 'raw' && !ctx.commit) {
      const raw = await api('/api/file?' + qs({ ws: ctx.ws, repo: ctx.repo, file: ctx.file, area: ctx.area === 'staged' ? 'staged' : '' }));
      if (token !== loadToken) return;
      html = renderRaw(raw, parsed);
    } else {
      const multi = !!ctx.commit;
      html = parsed.rows.length ? (state.diff.layout === 'split' && !d.plain ? renderSplit(parsed.rows, multi) : renderUnified(parsed.rows, multi)) : '<div class="note">No differences.</div>';
    }
    if (token !== loadToken) return;
    body.innerHTML = html;
    $('#diffStats').innerHTML = parsed.adds || parsed.dels ? `<span style="color:var(--add)">+${parsed.adds}</span> <span style="color:var(--del)">−${parsed.dels}</span>` : '';
    body.scrollTop = 0;
    if (state.diff.mode === 'raw' && !ctx.commit) body.querySelector('.dl.add, .dl.delmark')?.scrollIntoView({ block: 'center' });
  } catch (e) {
    if (token === loadToken) body.innerHTML = `<div class="note" style="color:var(--del)">${esc(e.message)}</div>`;
  }
}
function closeDiff() {
  $('#drawer').classList.remove('open');
  state.diffCtx = null;
  $$('.file.active').forEach((el) => el.classList.remove('active'));
}
function stepFile(delta) {
  const c = state.diffCtx;
  if (!c || c.commit) return;
  const list = navList(c.ws, c.repo);
  if (!list.length) return closeDiff();
  let i = list.findIndex((x) => x.f.path === c.file && x.area === c.area);
  i = i < 0 ? 0 : (i + delta + list.length) % list.length;
  const { f, area } = list[i];
  openDiff({ ws: c.ws, repo: c.repo, file: f.path, orig: f.orig, kind: f.kind, area });
}
// After stage/unstage/discard from the panel: keep showing the same file in whichever section it now lives.
function reopenAfterChange() {
  const c = state.diffCtx;
  if (!c) return;
  const list = navList(c.ws, c.repo);
  const same = list.find((x) => x.f.path === c.file && x.area === c.area) || list.find((x) => x.f.path === c.file);
  if (same) openDiff({ ws: c.ws, repo: c.repo, file: same.f.path, orig: same.f.orig, kind: same.f.kind, area: same.area });
  else if (list.length) openDiff({ ws: c.ws, repo: c.repo, file: list[0].f.path, orig: list[0].f.orig, kind: list[0].f.kind, area: list[0].area });
  else closeDiff();
}

$('#modeSeg').onclick = (e) => { const b = e.target.closest('[data-mode]'); if (!b) return; state.diff.mode = b.dataset.mode; store.set('diffMode', state.diff.mode); syncDrawerControls(); loadDiffView(); };
$('#layoutSeg').onclick = (e) => { const b = e.target.closest('[data-layout]'); if (!b) return; state.diff.layout = b.dataset.layout; store.set('diffLayout', state.diff.layout); syncDrawerControls(); loadDiffView(); };
$('#ignoreWs').onchange = (e) => { state.diff.ignoreWs = e.target.checked; store.set('ignoreWs', state.diff.ignoreWs); loadDiffView(); };
$('#wrapLines').onchange = (e) => { state.diff.wrap = e.target.checked; store.set('wrapLines', state.diff.wrap); syncDrawerControls(); };
$('#drawerWide').onclick = () => { state.diff.wide = !state.diff.wide; store.set('drawerWide', state.diff.wide); syncDrawerControls(); };
$('#prevFile').onclick = () => stepFile(-1);
$('#nextFile').onclick = () => stepFile(1);
$('#diffClose').onclick = closeDiff;
$('#diffOpen').onclick = () => { const c = state.diffCtx; if (c) openApp('code', c.ws, c.repo, c.file); };
$('#diffCursor').onclick = () => { const c = state.diffCtx; if (c) openApp('cursor', c.ws, c.repo, c.file); };
$('#copyPath').onclick = () => { const c = state.diffCtx; if (c) copyText(absPath(c.ws, c.repo, c.file)); };
$('#fileStage').onclick = async () => {
  const c = state.diffCtx;
  if (!c) return;
  const op = $('#fileStage').dataset.op;
  const r = await gitOp(c.ws, c.repo, op, { files: withOldName(op, c.file, c.orig) }, { quiet: true });
  if (r.ok) reopenAfterChange();
};
$('#fileDiscard').onclick = async () => {
  const c = state.diffCtx;
  if (c && (await discardFile(c.ws, c.repo, c.file, c.kind, c.area))) reopenAfterChange();
};
// Click a (new-side) line number → open that line in the default editor.
$('#diffBody').addEventListener('click', (e) => {
  const g = e.target.closest('[data-ln]');
  const c = state.diffCtx;
  if (!g || !c || c.commit) return;
  openApp('editor', c.ws, c.repo, c.file, +g.dataset.ln);
});

// ------------------------------------------------------------------ git actions
async function gitOp(ws, repo, op, extra = {}, { quiet = false, label } = {}) {
  try {
    const r = await api('/api/git', { method: 'POST', body: { ws, repo, op, ...extra } });
    if (!r.ok) errorBox(`${label || op} failed — ${repoLabel(ws, repo)}`, r.error);
    else if (!quiet) toast(`${label || op} ✓ ${repoLabel(ws, repo)}${r.output && op !== 'commit' ? ' — ' + r.output.split('\n').pop().slice(0, 90) : ''}`, 3500);
    await refreshWs(ws);
    return r;
  } catch (e) {
    errorBox(`${label || op} failed`, e.message);
    return { ok: false };
  }
}
async function discardFile(ws, repo, file, kind, area) {
  const what = kind === 'untracked'
    ? 'This new (untracked) file will be deleted'
    : area === 'unstaged'
      ? 'The unstaged changes in this file will be removed (staged changes stay)'
      : 'All uncommitted changes in this file will be removed';
  const ok = await choose('Discard changes?', `"${file}" — ${what}. This cannot be undone.`, [
    { label: 'Cancel', value: false },
    { label: 'Discard', value: true, danger: true, primary: true },
  ]);
  if (!ok) return false;
  const r = await gitOp(ws, repo, 'discard', { files: [file], kind, area }, { label: 'Discard' });
  return r.ok;
}
async function confirmPush(ws, repo) {
  const s = repoStatusOf(ws, repo);
  const ok = await choose('Push?', `${repoLabel(ws, repo)}: push branch "${s?.branch}" to origin?${s?.ahead ? ` (${s.ahead} commit(s))` : ''}`, [
    { label: 'Cancel', value: false },
    { label: 'Push', value: true, primary: true },
  ]);
  if (ok) gitOp(ws, repo, 'push', {}, { label: 'Push' });
}
async function doCommit(ws, repo, push) {
  const key = `${ws}|${repo}`;
  const message = (state.commitDraft[key] || '').trim();
  if (!message) return toast('Please write a commit message');
  const s = repoStatusOf(ws, repo);
  const all = state.commitAll[key] ?? !(s?.files || []).some(isStaged);
  if (!all && !(s?.files || []).some(isStaged)) return toast('Nothing is staged. Tick "Stage all" or stage some files.');
  if (push && !(await choose('Commit & Push?', `${repoLabel(ws, repo)} — commit and push "${s?.branch}"?`, [{ label: 'Cancel', value: false }, { label: 'Commit & Push', value: true, primary: true }]))) return;
  const r = await gitOp(ws, repo, 'commit', { message, all, push }, { label: push ? 'Commit & Push' : 'Commit' });
  if (r.ok) {
    delete state.commitDraft[key];
    delete state.commitAll[key];
    state.commitOpen.delete(key);
    render();
  }
}
async function aiMessage(ws, repo, btn) {
  const key = `${ws}|${repo}`;
  btn.disabled = true;
  btn.textContent = '✨ Writing…';
  try {
    const r = await api('/api/ai/commit-message', { method: 'POST', body: { ws, repo } });
    state.commitDraft[key] = r.message;
    const ta = document.querySelector(`[data-commitmsg="${CSS.escape(key)}"]`);
    if (ta) ta.value = r.message;
  } catch (e) {
    errorBox('AI commit message failed', e.message + (/auth|login/i.test(e.message) ? '\n\nRun claude in a terminal and type /login.' : ''));
  }
  btn.disabled = false;
  btn.textContent = '✨ AI message';
}
async function openApp(app, ws, repo, file, line) {
  const names = { code: 'VS Code', cursor: 'Cursor', explorer: 'Explorer', terminal: 'Terminal', editor: editorName() };
  try { await api('/api/open', { method: 'POST', body: { app, ws, repo, file, line } }); toast(`Opening ${names[app] || app}${line ? ' at line ' + line : ''}…`); }
  catch (e) { toast(e.message); }
}
async function runMany(title, targets, op) {
  toast(`${title}: ${targets.length} repo(s)…`, 4000);
  const results = await Promise.all(targets.map(async (t) => {
    try { return { ...t, ...(await api('/api/git', { method: 'POST', body: { ws: t.ws, repo: t.repo, op } })) }; }
    catch (e) { return { ...t, ok: false, error: e.message }; }
  }));
  showResults(title, results);
  for (const ws of new Set(targets.map((t) => t.ws))) refreshWs(ws);
}
function showResults(title, results) {
  const failed = results.filter((r) => !r.ok).length;
  const d = dialog(`<h3>${esc(title)} — ${results.length - failed} ✓ ${failed ? `· ${failed} ✗` : ''}</h3>
    ${results.map((r) => `<div class="res-row"><span>${r.ok ? '✅' : '❌'}</span><span class="mono">${esc(repoLabel(r.ws, r.repo))}</span>
      <span class="muted" style="white-space:pre-wrap">${esc(r.ok ? [r.branch && 'on ' + r.branch, r.created && '(created)', r.stashed && '(changes stashed)', r.note, (r.output || '').split('\n').pop()].filter(Boolean).join(' ') : r.error)}</span></div>`).join('')}
    <div class="modal-actions"><button class="btn primary">OK</button></div>`, 'wide');
  d.querySelector('.modal-actions button').onclick = d.close;
}
const clonedTargets = (wsId, includeRoot = true) => {
  const st = state.status[wsId];
  if (!st || st.error || st.missing) return [];
  return [...(includeRoot ? [{ ws: wsId, repo: '' }] : []), ...st.submodules.filter((s) => s.cloned).map((s) => ({ ws: wsId, repo: s.path }))];
};

// ------------------------------------------------------------------ branches
async function switchBranch(ws, repo, branch, { create = false, base = null } = {}) {
  const s = repoStatusOf(ws, repo);
  const dirty = s?.files?.length || 0;
  let stash = false;
  if (dirty) {
    const c = await choose('You have uncommitted changes', `${repoLabel(ws, repo)} has ${dirty} changed file(s). What should happen before switching to "${branch}"?`, [
      { label: 'Cancel', value: null },
      { label: 'Keep my changes', value: 'carry' },
      { label: 'Stash, then switch', value: 'stash', primary: true },
    ]);
    if (!c) return false;
    stash = c === 'stash';
  }
  const r = await api('/api/git', { method: 'POST', body: { ws, repo, op: create ? 'createBranch' : 'checkout', branch, base, stash } }).catch((e) => ({ ok: false, error: e.message }));
  if (!r.ok) {
    errorBox('Branch switch failed', r.error + (r.stashed ? '\n\nNote: your changes were stashed. Use "⋯ → Pop stash" to bring them back.' : ''));
    return false;
  }
  toast(`${repoLabel(ws, repo)} → ${r.branch}${r.created ? ' (new)' : ''}${r.stashed ? ' · changes stashed' : ''}${r.note ? ' · ' + r.note : ''}`, 4000);
  refreshWs(ws);
  return true;
}

async function showBranches(ws, repo) {
  modal(`<h3>Branches — ${esc(repoLabel(ws, repo))}</h3><div id="brBody" class="muted note-loading">Loading…</div>`, 'wide');
  const seq = modalSeq;
  let br;
  try { br = await api('/api/branches?' + qs({ ws, repo })); } catch (e) { if (seq === modalSeq) { $('#brBody').className = 'err-box'; $('#brBody').textContent = e.message; } return; }
  if (seq !== modalSeq) return; // closed (or replaced) while loading
  let tab = 'local';
  let q = '';
  const baseOpts = () => [br.current, ...br.local.map((b) => b.name), ...br.remote.map((b) => b.name)].filter((v, i, a) => v && a.indexOf(v) === i);
  $('#brBody').className = '';
  $('#brBody').innerHTML = `
    <div class="field"><div class="row">
      <input class="input" id="brSearch" placeholder="Search branches… (e.g. BR-23684, qa)" />
      <button class="btn" id="brFetch" title="git fetch --prune">⇣ Fetch</button>
    </div></div>
    <div class="tabs" id="brTabs"></div>
    <div class="blist" id="brList"></div>
    <div class="field" style="margin-top:14px">
      <span class="label">Create a new branch</span>
      <div class="row">
        <input class="input mono" id="newBr" placeholder="BR-12345-name" />
        <span class="muted" style="align-self:center">from</span>
        <select class="input" id="newBase">${baseOpts().map((b) => `<option ${b === br.current ? 'selected' : ''}>${esc(b)}</option>`).join('')}</select>
        <button class="btn primary" id="newCreate">Create &amp; switch</button>
      </div>
    </div>
    <div class="modal-actions"><button class="btn" id="brClose">Close</button></div>`;
  const draw = () => {
    const list = (tab === 'local' ? br.local : br.remote).filter((b) => !q || b.name.toLowerCase().includes(q));
    $('#brTabs').innerHTML = `<button data-tab="local" class="${tab === 'local' ? 'active' : ''}">Local (${br.local.length})</button><button data-tab="remote" class="${tab === 'remote' ? 'active' : ''}">Remote (${br.remote.length})</button>`;
    $('#brList').innerHTML = list.slice(0, 400).map((b) => `
      <div class="brow ${b.current ? 'current' : ''}" data-bname="${esc(b.name)}" title="${b.current ? 'Current branch' : 'Click to switch'}">
        <span>${b.current ? '✓' : '⎇'}</span>
        <span class="bname">${esc(b.name)}</span>
        <span class="bsub">${esc(b.subject || '')}</span>
        <span class="binfo">${b.track ? esc(b.track) + ' · ' : ''}${esc(b.when || '')}</span>
      </div>`).join('') || '<div class="empty">No branch matches.</div>';
  };
  draw();
  $('#brSearch').focus();
  $('#brSearch').oninput = (e) => { q = e.target.value.trim().toLowerCase(); draw(); };
  $('#brTabs').onclick = (e) => { const b = e.target.closest('[data-tab]'); if (b) { tab = b.dataset.tab; draw(); } };
  $('#brList').onclick = async (e) => {
    const row = e.target.closest('[data-bname]');
    if (!row || row.classList.contains('current')) return;
    if (await switchBranch(ws, repo, row.dataset.bname)) closeModal();
  };
  $('#brFetch').onclick = async () => {
    $('#brFetch').textContent = 'Fetching…';
    const r = await gitOp(ws, repo, 'fetch', {}, { label: 'Fetch' });
    if (seq !== modalSeq) return; // the window was closed while fetching: do not open it again
    if (r.ok) showBranches(ws, repo);
    else $('#brFetch').textContent = '⇣ Fetch';
  };
  $('#newCreate').onclick = async () => {
    const name = $('#newBr').value.trim();
    if (!name) return toast('Please enter a branch name');
    if (await switchBranch(ws, repo, name, { create: true, base: $('#newBase').value })) closeModal();
  };
  $('#brClose').onclick = closeModal;
}

async function showBulk(targets, title, opts = {}) {
  targets = targets.filter((t) => repoStatusOf(t.ws, t.repo)?.cloned);
  if (!targets.length) return toast('No cloned repo');
  modal(`<h3>${esc(title)}</h3><div class="muted note-loading">Loading branches…</div>`, 'wide');
  const seq = modalSeq;
  const lists = await Promise.all(targets.map((t) => api('/api/branches?' + qs({ ws: t.ws, repo: t.repo })).catch(() => ({ local: [], remote: [] }))));
  if (seq !== modalSeq) return; // closed (or replaced) while the branches were loading — don't pop it back up
  const counts = {};
  lists.forEach((l) => {
    const names = new Set([...l.local.map((b) => b.name), ...l.remote.map((b) => b.name.replace(/^[^/]+\//, ''))]);
    names.forEach((n) => (counts[n] = (counts[n] || 0) + 1));
  });
  const options = Object.entries(counts).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 500);
  const exists = (i, b) => { const l = lists[i]; return l.local.some((x) => x.name === b) || l.remote.some((x) => x.name === b || x.name.replace(/^[^/]+\//, '') === b); };
  modal(`<h3>${esc(title)}</h3>
    <div class="field">
      <label class="label" for="bkBranch">Target branch</label>
      <input class="input mono" id="bkBranch" list="bkList" placeholder="e.g. qa, uat, BR-23684-name" autocomplete="off" />
      <datalist id="bkList">${options.map(([n, c]) => `<option value="${esc(n)}">${c}/${targets.length} repos</option>`).join('')}</datalist>
    </div>
    <div class="field">
      <span class="label">Repos — tick the ones to switch (click anywhere on a row)</span>
      <div class="bk-table-wrap"><table class="bk-table">
        <thead><tr><th><input type="checkbox" id="bkAll" aria-label="Select all repos" /></th><th>Folder</th><th>Repo</th><th>Now on</th><th>After</th><th>Uncommitted</th></tr></thead>
        <tbody id="bkBody">${targets.map((t, i) => {
          const s = repoStatusOf(t.ws, t.repo);
          const n = s.files?.length || 0;
          return `<tr data-bkrow="${i}"><td><input type="checkbox" data-bk="${i}" ${opts.uncheckAll ? '' : 'checked'} aria-label="Switch ${esc(repoLabel(t.ws, t.repo))}" /></td>
            <td>${esc(wsById(t.ws)?.name || t.ws)}</td><td class="mono">${esc(t.repo || '(root)')}</td>
            <td class="mono bk-now">${esc(s.branch || 'detached')}</td><td class="mono bk-after" data-bkafter="${i}">—</td>
            <td>${n ? `<span class="count-pill dirty">${n.toLocaleString()} changed</span>` : '<span class="muted">none</span>'}</td></tr>`;
        }).join('')}</tbody></table></div>
    </div>
    <div class="field">
      <label class="chk"><input type="checkbox" id="bkCreate" ${opts.create ? 'checked' : ''} /> If the branch does not exist, create it from the current commit</label>
      <label class="chk"><input type="checkbox" id="bkStash" checked /> Stash uncommitted changes first (safe)</label>
    </div>
    <div class="bk-summary" id="bkSummary" role="status" aria-live="polite"></div>
    <div class="modal-actions"><button class="btn" id="bkCancel">Cancel</button><button class="btn primary" id="bkGo">Switch</button></div>`, 'wide bulk');
  if (opts.branch) $('#bkBranch').value = opts.branch;
  if (opts.uncheckAll) $('#bkBranch').insertAdjacentHTML('afterend', '<span class="muted small">Tick the repos below where you will work on this ticket.</span>');
  $('#bkBody').onclick = (e) => {
    const row = e.target.closest('[data-bkrow]');
    if (!row || e.target.closest('input') || String(window.getSelection())) return;
    const box = row.querySelector('[data-bk]');
    box.checked = !box.checked;
    preview();
  };
  // Live preview: what happens in each repo, and how many repos / folders the switch will touch.
  const preview = () => {
    const branch = $('#bkBranch').value.trim();
    const create = $('#bkCreate').checked;
    const chosen = $$('[data-bk]').filter((c) => c.checked).map((c) => +c.dataset.bk);
    targets.forEach((t, i) => {
      const s = repoStatusOf(t.ws, t.repo);
      const cell = $(`[data-bkafter="${i}"]`);
      if (!cell) return;
      // Selected rows are highlighted. Unselected rows stay fully readable (they are not disabled).
      const on = chosen.includes(i);
      $(`[data-bkrow="${i}"]`).classList.toggle('on', on);
      if (!branch) { cell.textContent = '—'; return; }
      if (!on) cell.innerHTML = '<span class="muted">no change</span>';
      else if (s?.branch === branch) cell.innerHTML = '<span class="muted">already there</span>';
      else if (exists(i, branch)) cell.innerHTML = `→ ${esc(branch)}`;
      else cell.innerHTML = create ? `<span class="flag warn">+ new ${esc(branch)}</span>` : '<span class="flag bad">branch not found</span>';
    });
    // Repos already on the branch are left alone by the server (no checkout, no stash).
    const missing = branch && !create ? chosen.filter((i) => !exists(i, branch)).length : 0;
    const moving = branch ? chosen.filter((i) => repoStatusOf(targets[i].ws, targets[i].repo)?.branch !== branch && (create || exists(i, branch))) : chosen;
    const already = chosen.length - moving.length - missing;
    const folders = new Set(moving.map((i) => targets[i].ws)).size;
    const dirty = moving.filter((i) => repoStatusOf(targets[i].ws, targets[i].repo)?.files?.length).length;
    const where = (list) => list.map((i) => `${esc(wsById(targets[i].ws)?.name || '')} › ${esc(targets[i].repo || '(root)')}`).join(', ');
    const notFound = missing ? ` The branch was not found in ${missing} selected repo${missing === 1 ? '' : 's'} (tick “create it” to make it there).` : '';
    $('#bkSummary').innerHTML = !chosen.length ? '<span class="muted">No repo selected yet — click a row (or the box in the header for all).</span>'
      : !moving.length ? (missing ? `Nothing to switch.${notFound}` : `All ${chosen.length} selected repo${chosen.length === 1 ? ' is' : 's are'} already on <span class="mono">${esc(branch)}</span> — nothing will change.`)
      : `Will switch <b>${moving.length} repo${moving.length === 1 ? '' : 's'}</b> in <b>${folders} folder${folders === 1 ? '' : 's'}</b>${branch ? ` to <span class="mono">${esc(branch)}</span>` : ''}${moving.length <= 4 ? ` (${where(moving)})` : ''}.`
        + (already > 0 ? ` ${already} already on it — no change.` : '') + notFound
        + (dirty ? ` ${dirty} of the switching repos ha${dirty === 1 ? 's' : 've'} uncommitted changes — ${$('#bkStash').checked ? 'they will be stashed first.' : '<b>they will be carried over (stash is off).</b>'}` : '');
    $('#bkGo').textContent = moving.length ? `Switch ${moving.length} repo${moving.length === 1 ? '' : 's'}` : 'Switch';
    $('#bkAll').checked = chosen.length === targets.length;
    $('#bkAll').indeterminate = chosen.length > 0 && chosen.length < targets.length;
  };
  $('#bkAll').onchange = (e) => { $$('[data-bk]').forEach((c) => { c.checked = e.target.checked; }); preview(); };
  $('#modal').oninput = preview;
  $('#modal').onchange = preview;
  preview();
  $('#bkBranch').focus();
  $('#bkCancel').onclick = closeModal;
  $('#bkGo').onclick = async () => {
    const branch = $('#bkBranch').value.trim();
    if (!branch) return toast('Please enter a branch name');
    const chosen = $$('[data-bk]').filter((c) => c.checked).map((c) => targets[+c.dataset.bk]);
    if (!chosen.length) return toast('Please select at least one repo');
    $('#bkGo').disabled = true;
    $('#bkGo').textContent = 'Switching…';
    try {
      const r = await api('/api/git/bulk-checkout', { method: 'POST', body: { targets: chosen, branch, create: $('#bkCreate').checked, stash: $('#bkStash').checked } });
      closeModal();
      showResults(`Switch → ${branch}`, r.results);
      for (const ws of new Set(chosen.map((t) => t.ws))) refreshWs(ws);
    } catch (e) { errorBox('Bulk switch failed', e.message); $('#bkGo').disabled = false; }
  };
}

async function showHistory(ws, repo) {
  modal(`<h3>History — ${esc(repoLabel(ws, repo))}</h3><div id="hBody" class="muted note-loading">Loading…</div>`, 'wide');
  const seq = modalSeq;
  try {
    const list = await api('/api/log?' + qs({ ws, repo, n: 60 }));
    if (seq !== modalSeq) return;
    $('#hBody').className = 'blist';
    $('#hBody').innerHTML = list.map((c) => `<div class="crow" data-hash="${esc(c.hash)}" data-subj="${esc(c.subject)}">
      <span class="mono">${esc(c.short)}</span>
      <span class="subj">${esc(c.subject)} ${c.refs ? `<span class="refs">${esc(c.refs)}</span>` : ''}</span>
      <span class="muted small" style="white-space:nowrap">${esc(c.author)} · ${esc(c.when)}</span></div>`).join('') || '<div class="empty">No commits</div>';
    $('#hBody').onclick = (e) => {
      const r = e.target.closest('[data-hash]');
      if (!r) return;
      closeModal();
      openDiff({ ws, repo, commit: r.dataset.hash, title: r.dataset.subj });
    };
  } catch (e) { if (seq === modalSeq) { $('#hBody').className = 'err-box'; $('#hBody').textContent = e.message; } }
}

function repoMenu(btn, ws, repo) {
  showMenu(btn, [
    { label: '⇣ Fetch', onClick: () => gitOp(ws, repo, 'fetch', {}, { label: 'Fetch' }) },
    { label: '📦 Stash changes', onClick: () => gitOp(ws, repo, 'stash', {}, { label: 'Stash' }) },
    { label: '📤 Pop stash', onClick: () => gitOp(ws, repo, 'stashPop', {}, { label: 'Stash pop' }) },
    { label: '＋ Stage all', onClick: () => gitOp(ws, repo, 'stageAll', {}, { label: 'Stage all' }) },
    { label: '－ Unstage all', onClick: () => gitOp(ws, repo, 'unstageAll', {}, { label: 'Unstage all' }) },
    '-',
    { label: '⌘ Open in VS Code', onClick: () => openApp('code', ws, repo) },
    { label: '⌘ Open in Cursor', onClick: () => openApp('cursor', ws, repo) },
    { label: '📁 Explorer', onClick: () => openApp('explorer', ws, repo) },
    { label: '>_ Terminal', onClick: () => openApp('terminal', ws, repo) },
    { label: '⧉ Copy path', onClick: () => copyText(absPath(ws, repo)) },
    ...(repo ? ['-', { label: isHidden(ws, repo) ? '👁 Unhide submodule' : '🙈 Hide submodule', onClick: () => setHidden(ws, repo, !isHidden(ws, repo)) }] : []),
  ]);
}
function wsMenu(btn, ws) {
  showMenu(btn, [
    { label: '⇣ Fetch all repos', onClick: () => runMany('Fetch', clonedTargets(ws), 'fetch') },
    { label: '⇣ Pull all (fast-forward only)', onClick: () => runMany('Pull', clonedTargets(ws), 'pull') },
    { label: '⇄ Switch branch (many submodules)', onClick: () => showBulk(clonedTargets(ws, false), `Switch branch — ${wsById(ws).name}`) },
    '-',
    { label: '⌘ Open in VS Code', onClick: () => openApp('code', ws, '') },
    { label: '⌘ Open in Cursor', onClick: () => openApp('cursor', ws, '') },
    { label: '📁 Explorer', onClick: () => openApp('explorer', ws, '') },
    { label: '>_ Terminal', onClick: () => openApp('terminal', ws, '') },
    { label: '⧉ Copy path', onClick: () => copyText(wsById(ws).path) },
  ]);
}

// ------------------------------------------------------------------ click routing
document.addEventListener('click', (e) => {
  const projectFolder = e.target.closest('[data-projectws]');
  if (projectFolder) { projectWs = projectFolder.dataset.projectws; projectRepo = null; store.set('projectFocusWs', projectWs); store.set('projectFocusRepo', projectRepo); return renderBoard(); }
  const projectItem = e.target.closest('[data-projectrepo]');
  if (projectItem) {
    projectRepo = projectItem.dataset.projectrepo;
    store.set('projectFocusRepo', projectRepo);
    if (projectRepo !== '*') state.open.add(`${projectWs}|${projectRepo}`);
    return renderBoard();
  }
  if (e.target.closest('[data-project-manage]')) return $('#toggleSidebar').click();
  const overviewGo = e.target.closest('[data-overview-go]');
  if (overviewGo) return document.querySelector(`#viewSeg [data-view="${overviewGo.dataset.overviewGo}"]`)?.click();
  if (e.target.closest('[data-overview-agent]')) return dockSize('mid');
  const mf = e.target.closest('[data-mxfilter]');
  if (mf) { mx.filter = mf.dataset.mxfilter; store.set('mxFilter', mx.filter); renderCtxBar(); return renderMatrix(); }
  const mc = e.target.closest('[data-mxcell]');
  if (mc) { const k = mc.dataset.mxcell; mx.openCells.has(k) ? mx.openCells.delete(k) : mx.openCells.add(k); return renderMatrix(); }
  const sf = e.target.closest('[data-showfiles]');
  if (sf) { fileShowAll.add(sf.dataset.showfiles); return renderBoard(); }
  const fa = e.target.closest('[data-fileact]');
  if (fa) {
    const f = fa.closest('.file').dataset;
    const act = fa.dataset.fileact;
    if (act === 'stage' || act === 'unstage') gitOp(f.ws, f.repo, act, { files: withOldName(act, f.file, f.orig) }, { quiet: true });
    else if (act === 'discard') discardFile(f.ws, f.repo, f.file, f.kind, f.area);
    else if (act === 'open') openApp('editor', f.ws, f.repo, f.file);
    else if (act === 'copy') copyText(absPath(f.ws, f.repo, f.file));
    return;
  }
  // multi-select checkboxes + bulk actions (handled before the row/section click handlers)
  const fsel = e.target.closest('[data-fsel]');
  if (fsel) {
    e.stopPropagation();
    return toggleSelect(fsel.dataset.fsel, fsel.closest('.file').dataset.file, fsel.checked, e.shiftKey);
  }
  const sall = e.target.closest('[data-selall]');
  if (sall) {
    const k = sall.dataset.selall;
    const [ws, ...rest] = k.split('|');
    const area = rest.pop();
    const list = fileSections((repoStatusOf(ws, rest.join('|'))?.files || []).filter(matchFile)).find((s) => s.area === area)?.list || [];
    selection.set(k, new Set(sall.checked ? list.map((f) => f.path) : []));
    return renderBoard();
  }
  const sact = e.target.closest('[data-selact]');
  if (sact) {
    const k = sact.closest('[data-selbar]').dataset.selbar;
    if (sact.dataset.selact === 'clear') { selection.delete(k); return renderBoard(); }
    return bulkFileAction(k, sact.dataset.selact, [...(selection.get(k) || [])]);
  }
  const dall = e.target.closest('[data-discardall]');
  if (dall) {
    const k = dall.dataset.discardall;
    const [ws, ...rest] = k.split('|');
    const area = rest.pop();
    const list = fileSections((repoStatusOf(ws, rest.join('|'))?.files || []).filter(matchFile)).find((s) => s.area === area)?.list || [];
    return bulkFileAction(k, 'discard', list.map((f) => f.path));
  }
  const sb = e.target.closest('[data-setbase]');
  if (sb) {
    const [ws, ...rest] = sb.dataset.setbase.split('|');
    return setBaseDialog(ws, rest.join('|'));
  }
  const mrc = e.target.closest('[data-newmr]');
  if (mrc) {
    const [ws, ...rest] = mrc.dataset.newmr.split('|');
    return createMrDialog(ws, rest.join('|'));
  }
  const sa = e.target.closest('[data-secact]');
  if (sa) return gitOp(sa.dataset.ws, sa.dataset.repo, sa.dataset.secact, {}, { quiet: true });
  const sec = e.target.closest('[data-sec]');
  if (sec) {
    const k = sec.dataset.sec;
    state.secCollapsed.has(k) ? state.secCollapsed.delete(k) : state.secCollapsed.add(k);
    store.set('secCollapsed', [...state.secCollapsed]);
    return renderBoard();
  }
  const hb = e.target.closest('[data-hide]');
  if (hb) {
    const [ws, ...rest] = hb.dataset.hide.split('|');
    return setHidden(ws, rest.join('|'), !isHidden(ws, rest.join('|')));
  }
  const sh = e.target.closest('[data-showhidden]');
  if (sh) {
    state.showHidden[sh.dataset.showhidden] = !state.showHidden[sh.dataset.showhidden];
    return renderBoard();
  }
  const sw = e.target.closest('[data-showall]');
  if (sw) {
    const id = sw.dataset.showall;
    state.showAll[id] = !showAllFor(id);
    store.set('showAll', state.showAll);
    return renderBoard();
  }
  const br = e.target.closest('[data-branch]');
  if (br) {
    const [ws, repo] = br.dataset.branch.split('|');
    return showBranches(ws, repo);
  }
  const t = e.target.closest('[data-toggle],[data-act],.file,[data-vis],[data-edit],[data-del],[data-jump],[data-job],#viewSeg [data-view]');
  if (!t) return;
  if (t.dataset.toggle) {
    const k = t.dataset.toggle;
    state.open.has(k) ? state.open.delete(k) : state.open.add(k);
    store.set('open', [...state.open]);
    renderBoard();
  } else if (t.classList.contains('file')) {
    openDiff({ ws: t.dataset.ws, repo: t.dataset.repo, file: t.dataset.file, orig: t.dataset.orig || null, kind: t.dataset.kind, area: t.dataset.area });
  } else if (t.dataset.act) {
    const { act, ws, repo = '' } = t.dataset;
    const key = `${ws}|${repo}`;
    switch (act) {
      case 'refresh': return refreshWs(ws);
      case 'wsmore': return wsMenu(t, ws);
      case 'more': return repoMenu(t, ws, repo);
      case 'bulk': return showBulk(clonedTargets(ws, false), `Switch branch — ${wsById(ws).name}`);
      case 'rowbulk': return showBulk(visibleWs().map((w) => ({ ws: w.id, repo })), `Switch "${repo || '(root)'}" in all folders`);
      case 'branch': return showBranches(ws, repo);
      case 'pull': return gitOp(ws, repo, 'pull', {}, { label: 'Pull' });
      case 'push': return confirmPush(ws, repo);
      case 'history': return showHistory(ws, repo);
      case 'agent': return targetOnly(ws, repo);
      case 'commit':
        state.commitOpen.has(key) ? state.commitOpen.delete(key) : state.commitOpen.add(key);
        renderBoard();
        return document.querySelector(`[data-commitmsg="${CSS.escape(key)}"]`)?.focus();
      case 'aimsg': return aiMessage(ws, repo, t);
      case 'docommit': return doCommit(ws, repo, false);
      case 'docommitpush': return doCommit(ws, repo, true);
      default: return openApp(act, ws, repo);
    }
  } else if (t.dataset.vis) {
    const id = t.dataset.vis;
    const vis = state.config.visible.filter((v) => v !== id);
    if (t.checked) vis.push(id);
    setVisible(vis);
  } else if (t.dataset.edit) editWs(t.dataset.edit);
  else if (t.dataset.del) removeWs(t.dataset.del);
  else if (t.dataset.jump) {
    const [ws, p] = t.dataset.jump.split('|');
    closeModal();
    state.view = 'columns';
    store.set('view', state.view);
    projectWs = ws;
    projectRepo = p;
    store.set('projectFocusWs', projectWs);
    store.set('projectFocusRepo', projectRepo);
    state.open.add(`${ws}|${p}`);
    syncViewSeg();
    render();
    const el = document.querySelector(`.sub[data-key="${CSS.escape(`${ws}|${p}`)}"]`);
    if (el) { el.scrollIntoView({ block: 'center', behavior: 'smooth' }); el.classList.add('flash'); }
  } else if (t.dataset.view) {
    state.view = t.dataset.view;
    store.set('view', state.view);
    syncViewSeg();
    render();
    if (state.view === 'jira') jiraEnter();
    if (state.view === 'gitlab') gitlabEnter();
    if (state.view === 'run') runEnter();
    if (state.view === 'factory') factoryEnter();
  } else if (t.dataset.job) {
    state.activeJob = t.dataset.job;
    renderJobs();
  }
});
document.addEventListener('input', (e) => {
  if (e.target.dataset?.commitmsg) state.commitDraft[e.target.dataset.commitmsg] = e.target.value;
});
document.addEventListener('change', (e) => {
  if (e.target.dataset?.commitall) state.commitAll[e.target.dataset.commitall] = e.target.checked;
});
document.addEventListener('keydown', (e) => {
  const k = e.target.dataset?.commitmsg;
  if (k && e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
    const [ws, ...rest] = k.split('|');
    doCommit(ws, rest.join('|'), false);
  }
});
function syncViewSeg() {
  $$('#viewSeg button').forEach((b) => {
    b.classList.toggle('active', b.dataset.view === state.view);
    if (b.dataset.view === state.view) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
  });
  renderCtxBar();
}

// ------------------------------------------------------------------ add / edit workspaces
function groupOptions() {
  return [...new Set(state.config.workspaces.map((w) => w.group || 'Default'))].map((g) => `<option value="${esc(g)}">`).join('');
}
function showAdd() {
  modal(`<h3>Add folders</h3>
    <div class="field">
      <span class="label">Folder path</span>
      <div class="row">
        <input class="input mono" id="addPath" placeholder="D:\\my-project" />
        <button class="btn" id="browseBtn">Browse…</button>
      </div>
      <span class="muted small">Enter one project folder, or a parent folder (like <span class="mono">D:\\</span>) and click “Scan” to list all the git repos inside it.</span>
    </div>
    <div class="field">
      <span class="label">Group</span>
      <input class="input" id="addGroup" list="groupList" value="Default" />
      <datalist id="groupList">${groupOptions()}</datalist>
    </div>
    <div id="scanOut"></div>
    <div class="modal-actions">
      <button class="btn" id="cancelAdd">Cancel</button>
      <button class="btn" id="scanBtn">Scan for repos</button>
      <button class="btn primary" id="doAdd">Add</button>
    </div>`);
  $('#addPath').focus();
  $('#cancelAdd').onclick = closeModal;
  $('#browseBtn').onclick = async () => {
    let picked;
    if (window.desktop) picked = await window.desktop.pickFolder();
    else {
      toast('Opening the folder picker… (check the taskbar if you do not see it)', 4000);
      picked = (await api('/api/browse', { method: 'POST' }).catch(() => ({}))).path;
    }
    if (picked && $('#addPath')) $('#addPath').value = picked;
  };
  $('#scanBtn').onclick = async () => {
    try {
      const r = await api('/api/scan', { method: 'POST', body: { path: $('#addPath').value } });
      $('#scanOut').innerHTML = r.repos.length
        ? `<div class="field"><span class="label">Found ${r.repos.length} repo(s)</span><div class="scan-list">${r.repos.map((x) => `
            <label><input type="checkbox" value="${esc(x.path)}" ${x.added ? 'disabled' : 'checked'} /> ${esc(x.path)} ${x.added ? '<span class="muted">(already added)</span>' : ''}</label>`).join('')}</div></div>`
        : '<p class="muted">No git repos found.</p>';
    } catch (e) { toast(e.message); }
  };
  $('#doAdd').onclick = async () => {
    const checked = $$('#scanOut input:checked').map((i) => i.value);
    const paths = checked.length ? checked : [$('#addPath').value.trim()];
    if (!paths[0]) return toast('Please enter a folder path');
    try {
      const r = await api('/api/workspaces', { method: 'POST', body: { paths, group: $('#addGroup').value } });
      closeModal();
      toast(`${r.added.length} folder(s) added`);
      await loadConfig();
      render();
      for (const w of r.added) refreshWs(w.id);
    } catch (e) { toast(e.message); }
  };
}
function editWs(id) {
  const w = wsById(id);
  modal(`<h3>Edit folder</h3>
    <div class="field"><span class="label">Display name</span><input class="input" id="edName" value="${esc(w.name)}" /></div>
    <div class="field"><span class="label">Group</span><input class="input" id="edGroup" list="groupList2" value="${esc(w.group || 'Default')}" /><datalist id="groupList2">${groupOptions()}</datalist></div>
    <div class="muted mono small">${esc(w.path)}</div>
    <div class="modal-actions"><button class="btn" id="edCancel">Cancel</button><button class="btn primary" id="edSave">Save</button></div>`);
  $('#edCancel').onclick = closeModal;
  $('#edSave').onclick = async () => {
    try {
      await api(`/api/workspaces/${encodeURIComponent(id)}`, { method: 'PUT', body: { name: $('#edName').value, group: $('#edGroup').value } });
      closeModal();
      await loadConfig();
      render();
    } catch (e) { toast(e.message); }
  };
}
async function removeWs(id) {
  const w = wsById(id);
  if (!(await choose('Remove folder?', `Remove "${w.name}" from the dashboard? The folder itself is not deleted, only removed from this list.`, [{ label: 'Cancel', value: false }, { label: 'Remove', value: true, primary: true }]))) return;
  await api(`/api/workspaces/${encodeURIComponent(id)}`, { method: 'DELETE' });
  delete state.status[id];
  await loadConfig();
  render();
}
function showSettings() {
  const c = state.config;
  // Detected CLI paths are machine-specific: shown only on request, so they do not end up in shared screenshots.
  const detected = (p, extra = '') => p
    ? `<span class="set-detect ok">✓ Found automatically <details class="inline-details"><summary>show path</summary><span class="mono small">${esc(p)}</span></details></span>`
    : `<span class="set-detect bad">Not found on PATH${extra}</span>`;
  modal(`<h3>Settings</h3>
    <nav class="set-toc" aria-label="Settings sections"><a href="#setAgents">Agent tooling</a><a href="#setEditor">Editor</a><a href="#setIntegrations">Integrations</a>${window.desktop ? '<a href="#setDesktop">Desktop app</a>' : ''}</nav>
    <section class="set-group" id="setAgents">
      <h4>Agent tooling</h4>
      <p class="muted small">Leave a path empty to find the CLI automatically. Before you use Claude the first time, run <span class="mono">claude</span> in a terminal and type /login.</p>
      <div class="field">
        <label class="label" for="setClaude">Claude Code CLI path</label>
        <input class="input mono" id="setClaude" value="${esc(c.agents.claude.command)}" placeholder="auto-detect" />
        ${detected(c.detectedAgents.claude)}
        <span class="small" id="claudeAuthLine">Checking login…</span>
      </div>
      <div class="field">
        <label class="label" for="setCodex">Codex CLI path</label>
        <input class="input mono" id="setCodex" value="${esc(c.agents.codex.command)}" placeholder="auto-detect" />
        ${detected(c.detectedAgents.codex)}
      </div>
      <div class="field">
        <label class="label" for="setCursorAgent">Cursor Agent CLI path</label>
        <input class="input mono" id="setCursorAgent" value="${esc(c.agents.cursor?.command || '')}" placeholder="auto-detect (agent / cursor-agent)" />
        ${detected(c.detectedAgents.cursor, ` — install (PowerShell): <span class="mono">irm 'https://cursor.com/install?win32=true' | iex</span>, then run <span class="mono">agent login</span>`)}
      </div>
      <div class="field">
        <label class="label" for="setCommitModel">Model for ✨ AI commit messages</label>
        <select class="input" id="setCommitModel">
          ${[['haiku', '⚡ Haiku — cheap and fast (recommended)'], ['sonnet', '⚖️ Sonnet'], ['opus', '🧠 Opus'], ['', 'Claude CLI default']]
            .map(([v, l]) => `<option value="${v}" ${(c.commitModel ?? 'haiku') === v ? 'selected' : ''}>${l}</option>`).join('')}
        </select>
        <span class="muted small">A commit message is a small task, so Haiku uses very little of your plan.</span>
      </div>
    </section>
    <section class="set-group" id="setEditor">
      <h4>Editor</h4>
      <div class="field">
        <label class="label" for="setEditorSel">Default editor (⌘ buttons, line-number click)</label>
        <select class="input" id="setEditorSel">
          <option value="code" ${c.editor !== 'cursor' ? 'selected' : ''}>VS Code</option>
          <option value="cursor" ${c.editor === 'cursor' ? 'selected' : ''}>Cursor</option>
        </select>
      </div>
      <p class="muted small">Keyboard: <span class="kbd">1</span>–<span class="kbd">5</span> switch views · <span class="kbd">/</span> filter files · <span class="kbd">r</span> refresh · in the diff: <span class="kbd">j</span>/<span class="kbd">k</span> next/previous file · <span class="kbd">v</span> Changes↔Raw · <span class="kbd">Esc</span> close</p>
    </section>
    <section class="set-group" id="setIntegrations">
      <h4>Integrations</h4>
      <p class="muted small">Jira and GitLab accounts are connected from their own tabs (⋯ menu → change token). Tokens are kept on this computer only and are never sent to this page.</p>
      <div class="field">
        <label class="label" for="setJira">Jira browse URL (optional)</label>
        <input class="input mono" id="setJira" value="${esc(c.jiraBaseUrl || '')}" placeholder="https://yourcompany.atlassian.net/browse/" />
        <span class="muted small">If a branch name has a ticket key like BR-12345, a Jira link is shown next to it.</span>
      </div>
      <div class="field hidden">
        <label class="label" for="setHubUrl">RunnerHub URL (Factory tab)</label>
        <input class="input mono" id="setHubUrl" value="${esc(c.hubUrl || '')}" placeholder="http://hub.example:8080" />
      </div>
      <div class="field hidden">
        <label class="label" for="setHubToken">RunnerHub token file</label>
        <input class="input mono" id="setHubToken" value="${esc(c.hubTokenFile || '')}" placeholder="C:\\secrets\\hub_token.txt" />
        <span class="muted small">Only the file path is stored. The server reads the token from this file; it is never sent to the page.</span>
      </div>
    </section>
    ${window.desktop ? `<section class="set-group" id="setDesktop">
      <h4>Desktop app</h4>
      <p class="muted small">These take effect as soon as you change them.</p>
      <div class="field">
        <label class="chk"><input type="checkbox" id="setTray" /> Closing the window keeps the app running in the system tray (projects, agents and automations continue)</label>
        <label class="chk"><input type="checkbox" id="setAutoStart" /> Start Repo Dashboard when Windows starts (in the tray)</label>
      </div>
      <div class="field"><div class="row">
        <button class="btn sm" id="setDataDir">Open the data folder</button>
        <button class="btn sm" id="setImport">Import settings from an old dashboard folder…</button>
      </div><span class="muted small" id="setVersion"></span></div>
    </section>` : ''}
    <div class="modal-actions sticky-actions"><button class="btn" id="setCancel">Close</button><button class="btn primary" id="setSave">Save</button></div>`, 'wide settings');
  $('#setCancel').onclick = closeModal;
  if (window.desktop) {
    window.desktop.getSettings().then((s) => {
      if (!$('#setTray')) return;
      $('#setTray').checked = s.closeToTray;
      $('#setAutoStart').checked = s.autoStart;
      $('#setAutoStart').disabled = !s.installed;
      $('#setVersion').textContent = `Version ${s.version} · data: ${s.dataDir}`;
    });
    $('#setTray').onchange = (e) => window.desktop.setSetting('closeToTray', e.target.checked);
    $('#setAutoStart').onchange = (e) => window.desktop.setSetting('autoStart', e.target.checked);
    $('#setDataDir').onclick = () => window.desktop.openDataFolder();
    $('#setImport').onclick = () => window.desktop.importSettings();
  }
  $('#modal').querySelector('.set-toc').onclick = (e) => {
    const a = e.target.closest('a');
    if (!a) return;
    e.preventDefault();
    $(a.getAttribute('href'))?.scrollIntoView({ block: 'start', behavior: 'smooth' });
  };
  api('/api/agent/auth?force=1').then((a) => {
    const el = $('#claudeAuthLine');
    if (!el) return;
    el.innerHTML = a.ok
      ? `<span class="set-detect ok">✓ claude.ai ${esc(a.plan || '')} subscription login — no API key is used, so you are not charged extra</span>`
      : `<span class="set-detect bad">✗ ${esc(a.reason || 'Login problem')} — the dashboard will not run the Claude agent. Run "claude auth login" in a terminal and pick your claude.ai account.</span>`;
  }).catch(() => {});
  $('#setSave').onclick = async () => {
    try {
      await api('/api/config/agents', { method: 'POST', body: { claude: $('#setClaude').value, codex: $('#setCodex').value, cursor: $('#setCursorAgent').value } });
      await api('/api/config/settings', { method: 'POST', body: { jiraBaseUrl: $('#setJira').value, editor: $('#setEditorSel').value, commitModel: $('#setCommitModel').value, hubUrl: $('#setHubUrl').value, hubTokenFile: $('#setHubToken').value } });
      await loadConfig();
      render();
      closeModal();
      toast('Saved');
    } catch (e) { toast(e.message); }
  };
}

// ------------------------------------------------------------------ agent dock
const TEMPLATES = [
  { label: '🔍 Review changes', mode: 'plan', text: 'Review the uncommitted changes in this repository (git diff HEAD plus untracked files). List bugs, risky changes, missing null checks and anything inconsistent with the surrounding code, with file:line references. Do not modify any files.' },
  { label: '📝 Explain changes', mode: 'plan', text: 'Explain in simple language what the current uncommitted changes in this repository do, grouped by feature. Do not modify any files.' },
  { label: '✍️ Commit message', mode: 'plan', text: 'Look at the uncommitted changes and propose a good commit message (subject under 72 chars, ticket key from the branch name first if present, then short bullets). Do not commit.' },
  { label: '🧪 Write tests', mode: 'acceptEdits', text: 'Write unit tests for the uncommitted changes in this repository, following the existing test project conventions. Keep production code unchanged.' },
  { label: '🛠 Fix build', mode: 'acceptEdits', text: 'Build this project and fix any compile errors or warnings introduced by the uncommitted changes. Explain each fix.' },
  { label: '🔀 Compare with other folder', mode: 'plan', text: 'Compare the uncommitted changes in this folder with the same files in the sibling folder(s) and tell me what is different. Do not modify any files.' },
];
function renderTemplates() {
  $('#templates').innerHTML = TEMPLATES.map((t, i) => `<button data-tpl="${i}" title="${esc(t.text)}">${esc(t.label)}</button>`).join('');
}
$('#templates').onclick = (e) => {
  const b = e.target.closest('[data-tpl]');
  if (!b) return;
  const t = TEMPLATES[+b.dataset.tpl];
  $('#prompt').value = t.text;
  $('#modeSel').value = t.mode;
  store.set('modeSel', t.mode);
  $('#prompt').focus();
};

// Single target: one project (folder) + one repo inside it (root or a submodule), picked from two dropdowns.
const agentTarget = store.get('agentTarget', { wsId: '', repo: '' });
function renderTargets() {
  const all = state.config.workspaces;
  if (!all.some((w) => w.id === agentTarget.wsId)) { agentTarget.wsId = (visibleWs()[0] || all[0])?.id || ''; agentTarget.repo = ''; }
  const st = state.status[agentTarget.wsId];
  const subs = st?.submodules?.filter((s) => s.cloned) || [];
  if (agentTarget.repo && !subs.some((s) => s.path === agentTarget.repo) && st) agentTarget.repo = '';
  const rootN = st?.root?.files?.length || 0;
  const wsOpt = (w) => `<option value="${esc(w.id)}" ${w.id === agentTarget.wsId ? 'selected' : ''}>${esc(w.name)}${changeCount(state.status[w.id]) ? ` · ${changeCount(state.status[w.id])} changed` : ''}</option>`;
  const vis = visibleWs();
  const rest = all.filter((w) => !vis.includes(w));
  $('#targets').innerHTML = all.length ? `<div class="target-pick">
      <label class="tp-field"><span>Project</span>
        <select class="input sm" id="tgtWs">${rest.length ? `<optgroup label="Screen par">${vis.map(wsOpt).join('')}</optgroup><optgroup label="Baaki">${rest.map(wsOpt).join('')}</optgroup>` : all.map(wsOpt).join('')}</select></label>
      <label class="tp-field"><span>Repo</span>
        <select class="input sm" id="tgtRepo">
          <option value="">/ root — whole project${rootN ? ` · ${rootN} changed` : ''}</option>
          ${subs.map((s) => `<option value="${esc(s.path)}" ${agentTarget.repo === s.path ? 'selected' : ''}>${esc(s.path)}${s.branch ? ` (${esc(s.branch)})` : ''}${s.files.length ? ` · ${s.files.length} changed` : ''}</option>`).join('')}
        </select></label>
    </div>` : '<span class="muted">Add a folder first.</span>';
  updateRunBtn();
}
function saveTargets() { store.set('agentTarget', agentTarget); updateRunBtn(); }
function selectedTargets() {
  return agentTarget.wsId ? [{ wsId: agentTarget.wsId, repo: agentTarget.repo || '' }] : [];
}
function updateRunBtn() {
  const t = selectedTargets()[0];
  $('#runBtn').innerHTML = `Run ▶${t ? ` <span class="run-where">${esc(wsById(t.wsId)?.name || '')}${t.repo ? ' › ' + esc(t.repo) : ''}</span>` : ''} <span class="kbd">Ctrl+Enter</span>`;
  $('#runBtn').disabled = !t;
}
$('#targets').addEventListener('change', (e) => {
  if (e.target.id === 'tgtWs') { agentTarget.wsId = e.target.value; agentTarget.repo = ''; renderTargets(); }
  else if (e.target.id === 'tgtRepo') agentTarget.repo = e.target.value;
  else return;
  saveTargets();
});
function targetOnly(wsId, repo) {
  agentTarget.wsId = wsId;
  agentTarget.repo = repo || '';
  saveTargets();
  renderTargets();
  setDock(true);
  $('#prompt').focus();
}
const DOCK_BAR = 40;
const dock = {
  open: store.get('dockOpen', false),
  h: store.get('dockH', Math.round(innerHeight * 0.45)),
  cw: store.get('composerW', 380),
};
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
function applyDock() {
  const maxH = innerHeight - 70;
  const h = dock.open ? clamp(dock.h, 180, maxH) : DOCK_BAR;
  const el = $('#dock');
  el.style.height = h + 'px';
  el.classList.toggle('open', dock.open);
  document.documentElement.style.setProperty('--dock-space', h + 'px');
  $('#dockBody').style.setProperty('--composer-w', clamp(dock.cw, 260, Math.max(300, innerWidth * 0.6)) + 'px');
  const size = !dock.open ? 'min' : h >= maxH - 4 ? 'max' : 'mid';
  $$('#dock [data-dsize]').forEach((b) => b.classList.toggle('active', b.dataset.dsize === size));
}
function setDock(open, h) {
  dock.open = open;
  if (h) dock.h = h;
  store.set('dockOpen', dock.open);
  store.set('dockH', dock.h);
  applyDock();
}
function dockSize(size) {
  if (size === 'min') setDock(false);
  else if (size === 'max') setDock(true, innerHeight - 70);
  else setDock(true, Math.round(innerHeight * 0.45));
}
$('#dockBar').addEventListener('click', (e) => {
  const b = e.target.closest('[data-dsize]');
  if (b) return dockSize(b.dataset.dsize);
  if (!e.target.closest('button')) setDock(!dock.open);
});
// Drag helpers (pointer capture keeps the drag alive even if the cursor leaves the handle).
function dragHandle(handle, onMove, onEnd) {
  handle.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    $('#dock').classList.add('dragging');
    const move = (ev) => onMove(ev);
    const up = () => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', up);
      handle.removeEventListener('pointercancel', up);
      $('#dock').classList.remove('dragging');
      onEnd();
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up);
    handle.addEventListener('pointercancel', up);
  });
}
dragHandle($('#dockResize'), (e) => { dock.open = true; dock.h = innerHeight - e.clientY; applyDock(); }, () => setDock(dock.open, dock.h));
dragHandle($('#dockSplit'), (e) => { dock.cw = e.clientX - $('#dockBody').getBoundingClientRect().left; applyDock(); }, () => store.set('composerW', dock.cw));
$('#dockResize').addEventListener('dblclick', () => dockSize(dock.open && dock.h >= innerHeight - 74 ? 'mid' : 'max'));
$('#dockBar').addEventListener('dblclick', (e) => { if (!e.target.closest('button')) dockSize(dock.open && dock.h >= innerHeight - 74 ? 'mid' : 'max'); });
window.addEventListener('resize', applyDock);

async function runAgent() {
  const prompt = $('#prompt').value.trim();
  const targets = selectedTargets();
  if (!prompt) return toast('Please write a prompt');
  if (!targets.length) return toast('Please select a folder');
  const mode = $('#modeSel').value;
  if (mode === 'bypassPermissions' && !(await choose('Full auto?', 'In Full auto mode the agent can run commands without asking you. Continue?', [{ label: 'Cancel', value: false }, { label: 'Continue', value: true, primary: true }]))) return;
  if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission().catch(() => {});
  $('#runBtn').disabled = true;
  try {
    const r = await api('/api/agent/run', { method: 'POST', body: { prompt, targets, agent: $('#agentSel').value, mode, model: currentModel() } });
    for (const j of r.jobs) attachJob(j);
    state.activeJob = r.jobs[0]?.id;
    $('#prompt').value = '';
    renderJobs();
  } catch (e) { toast(e.message); }
  updateRunBtn();
}
$('#runBtn').onclick = runAgent;
$('#prompt').addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) runAgent(); });
['agentSel', 'modeSel'].forEach((id) => {
  const el = $('#' + id);
  el.value = store.get(id, el.value);
  el.onchange = () => { store.set(id, el.value); if (id === 'agentSel') renderModelSel(); };
});

// ---- model picker (remembered per agent)
const MODEL_PRESETS = {
  claude: [
    { id: '', label: 'Default model (from your plan)' },
    { id: 'haiku', label: '⚡ Haiku — cheapest and fastest' },
    { id: 'sonnet', label: '⚖️ Sonnet — balanced (everyday work)' },
    { id: 'opus', label: '🧠 Opus — hard tasks' },
    { id: 'fable', label: '🚀 Fable — most powerful (uses the most)' },
  ],
  cursor: [{ id: '', label: 'Default model (Cursor auto)' }],
  codex: [{ id: '', label: 'Default model' }],
};
const modelPrefs = store.get('agentModels', { claude: '', cursor: '', codex: '' });
const customModels = store.get('customModels', { claude: [], cursor: [], codex: [] });
const fetchedModels = {};
const currentModel = () => modelPrefs[$('#agentSel').value] || '';
function renderModelSel() {
  const agent = $('#agentSel').value;
  const list = [...(MODEL_PRESETS[agent] || [])];
  for (const m of fetchedModels[agent] || []) if (!list.some((x) => x.id === m.id)) list.push(m);
  for (const id of customModels[agent] || []) if (!list.some((x) => x.id === id)) list.push({ id, label: `${id} (custom)` });
  const cur = modelPrefs[agent] || '';
  if (cur && !list.some((x) => x.id === cur)) list.push({ id: cur, label: cur });
  $('#modelSel').innerHTML = list.map((m) => `<option value="${esc(m.id)}">${esc(m.label)}</option>`).join('') +
    '<option value="__custom">✎ Type another model ID…</option>' +
    (agent === 'cursor' ? '<option value="__refresh">⟳ Get the model list from Cursor</option>' : '');
  $('#modelSel').value = cur;
  if (agent === 'cursor' && !fetchedModels.cursor) loadAgentModels('cursor');
}
async function loadAgentModels(agent, force = false) {
  try {
    const r = await api('/api/agent/models?' + qs({ agent, force: force ? '1' : '' }));
    fetchedModels[agent] = r.models || [];
    if (force) toast(r.models?.length ? `Found ${r.models.length} Cursor models` : (r.missing ? 'Cursor Agent CLI is not installed' : r.error || 'No models found'));
    if ($('#agentSel').value === agent) renderModelSel();
  } catch {}
}
$('#modelSel').onchange = (e) => {
  const agent = $('#agentSel').value;
  let v = e.target.value;
  if (v === '__refresh') { loadAgentModels(agent, true); return renderModelSel(); }
  if (v === '__custom') {
    renderModelSel(); // keep the old choice shown while the dialog is open
    ask('Custom model', `Type a model ID for ${AGENT_NAME[agent]} (for example ${agent === 'claude' ? 'claude-sonnet-5-5' : agent === 'cursor' ? 'sonnet-4.5' : 'gpt-5-codex'}):`).then((typed) => {
      const id = (typed || '').trim();
      if (!id || !/^[A-Za-z0-9][A-Za-z0-9._:\-\[\]]{0,79}$/.test(id)) { if (id) toast('A model ID can only have letters, numbers and . _ - :'); return renderModelSel(); }
      customModels[agent] = [...new Set([...(customModels[agent] || []), id])];
      store.set('customModels', customModels);
      modelPrefs[agent] = id;
      store.set('agentModels', modelPrefs);
      renderModelSel();
    });
    return;
  }
  modelPrefs[agent] = v;
  store.set('agentModels', modelPrefs);
  renderModelSel();
};
renderModelSel();

// All jobs share one live connection (the browser allows only a few connections to one site).
let jobStream = null;
const closedJobs = new Set(); // tabs the user closed
function addJob(summary) {
  let job = state.jobs.get(summary.id);
  if (!job) {
    job = { summary, events: [], attachedAt: Date.now() };
    state.jobs.set(summary.id, job);
  }
  return job;
}
function attachJob(summary) {
  addJob(summary);
  connectJobStream();
}
function connectJobStream() {
  if (jobStream) return;
  jobStream = new EventSource('/api/jobs/stream');
  jobStream.onmessage = (m) => onJobEvent(JSON.parse(m.data));
  // After a reconnect (server restarted), drop the tabs of jobs the server no longer has.
  jobStream.onopen = async () => {
    const known = [...state.jobs.keys()];
    if (!known.length) return;
    const list = await api('/api/jobs', { silent: true }).catch(() => null);
    if (!list) return;
    const alive = new Set(list.map((j) => j.id));
    const gone = known.filter((id) => !alive.has(id));
    if (!gone.length) return;
    gone.forEach((id) => state.jobs.delete(id));
    if (!state.jobs.has(state.activeJob)) state.activeJob = [...state.jobs.keys()].pop() || null;
    renderJobs();
  };
}
function onJobEvent(ev) {
  const id = ev.jobId;
  if (closedJobs.has(id)) return;
  let job = state.jobs.get(id);
  if (ev.t === 'status') {
    const isNew = !job;
    job = addJob(ev.summary);
    job.summary = ev.summary;
    if (!ev.ts) { // start of a replay: everything that follows is sent again
      job.events = [];
      if (state.activeJob === id) { const l = $('#jobLog'); if (l) l.innerHTML = ''; }
    }
    if (ev.ts > job.attachedAt && ['done', 'error', 'stopped'].includes(ev.status)) {
      refreshWs(job.summary.wsId);
      const msg = `${job.summary.wsName}${job.summary.repo ? ' › ' + job.summary.repo : ''}: agent ${ev.status}`;
      toast(msg);
      if (document.hidden && 'Notification' in window && Notification.permission === 'granted') new Notification('Repo Dashboard', { body: msg });
    }
    if (isNew && !state.activeJob) { state.activeJob = id; return renderJobs(); }
    renderJobTabs();
    if (state.activeJob === id) renderJobHead();
    return;
  }
  if (!job) return;
  job.events.push(ev);
  if (state.activeJob === id) appendEvent(ev);
}

const COST_TIP = 'This is only an estimate from Claude CLI of what the job would cost with the API. You use a claude.ai subscription, so you are not charged extra — it only counts toward your plan usage limit.';
const AGENT_ICON = { claude: '✳️', cursor: '⌖', codex: '◎' };
const AGENT_NAME = { claude: 'Claude Code', cursor: 'Cursor Agent', codex: 'Codex' };
const MODE_NAME = { plan: 'read-only', acceptEdits: 'can edit', bypassPermissions: 'full auto', default: 'default' };
// Small, safe markdown renderer for agent replies: code fences, inline code, bold, headings, lists.
function md(text) {
  const parts = String(text).split(/```[^\n]*\n?([\s\S]*?)```/g);
  let html = '';
  for (let i = 0; i < parts.length; i++) {
    if (i % 2) { html += `<pre class="md-code"><code>${esc(parts[i].replace(/\n$/, ''))}</code></pre>`; continue; }
    const inline = (t) => esc(t).replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
    const cells = (row) => row.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
    const lines = parts[i].split('\n');
    for (let j = 0; j < lines.length; j++) {
      const line = lines[j];
      // | a | b |  followed by  |---|---|  → a real table
      if (/^\s*\|.*\|\s*$/.test(line) && /^\s*\|?\s*:?-{2,}/.test(lines[j + 1] || '')) {
        const head = cells(line);
        const rows = [];
        j += 2;
        while (j < lines.length && /^\s*\|.*\|\s*$/.test(lines[j])) rows.push(cells(lines[j++]));
        j--;
        html += `<div class="md-table-wrap"><table class="md-table"><thead><tr>${head.map((c) => `<th>${inline(c)}</th>`).join('')}</tr></thead><tbody>${rows
          .map((r) => `<tr>${head.map((_, k) => `<td>${inline(r[k] || '')}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
        continue;
      }
      let m;
      if ((m = line.match(/^#{1,4}\s+(.*)$/))) html += `<div class="md-h">${inline(m[1])}</div>`;
      else if ((m = line.match(/^\s*[-*]\s+(.*)$/))) html += `<div class="md-li"><span>•</span><span>${inline(m[1])}</span></div>`;
      else if ((m = line.match(/^\s*(\d+)[.)]\s+(.*)$/))) html += `<div class="md-li"><span>${m[1]}.</span><span>${inline(m[2])}</span></div>`;
      else html += line.trim() ? `<div>${inline(line)}</div>` : '<div class="md-gap"></div>';
    }
  }
  return html;
}
function renderJobs() {
  renderJobTabs();
  const job = state.jobs.get(state.activeJob);
  if (!job) {
    $('#jobView').innerHTML = '<div class="empty dock-empty"><div class="big">🤖</div><b>Agent ready</b><div>Choose a project and repo on the left, write a prompt (or pick a quick prompt), and click Run.<br>Each run opens in its own tab.</div></div>';
    return;
  }
  $('#jobView').innerHTML = `<div class="job-head" id="jobHead"></div><div class="job-log" id="jobLog"></div>
    <div class="followup"><input class="input" id="followInput" placeholder="Follow-up — same session (Enter to send · / skills · @ files)" /><button class="btn primary" id="followBtn">Send ↵</button></div>`;
  renderJobHead();
  for (const ev of job.events) appendEvent(ev, false);
  scrollLog();
  const send = async () => {
    const v = $('#followInput').value.trim();
    if (!v) return;
    try {
      await api(`/api/jobs/${job.summary.id}/followup`, { method: 'POST', body: { prompt: v } });
      $('#followInput').value = '';
    } catch (e) { toast(e.message); }
  };
  $('#followBtn').onclick = send;
  $('#followInput').onkeydown = (e) => { if (e.key === 'Enter') send(); };
}
function renderJobHead() {
  const job = state.jobs.get(state.activeJob);
  const el = $('#jobHead');
  if (!job || !el) return;
  const s = job.summary;
  const running = ['running', 'queued', 'stopping'].includes(s.status);
  el.innerHTML = `<span class="dot ${s.status}"></span><b>${esc(s.wsName)}</b><span class="muted mono">${esc(s.repo || '/')}</span>
    <span class="chip">${AGENT_ICON[s.agent] || ''} ${esc(AGENT_NAME[s.agent] || s.agent)} · ${esc(s.model || 'default model')} · ${esc(MODE_NAME[s.mode] || s.mode)}</span><span class="chip status-${s.status}">${running ? '<span class="spin"></span> ' : ''}${esc(s.status)}</span>
    ${s.cost ? `<span class="muted small" title="${COST_TIP}">≈$${s.cost.toFixed(2)} estimate</span>` : ''}
    <span style="flex:1"></span>
    <button class="btn sm" id="jobDiff">View changes</button>
    ${running ? '<button class="btn sm danger" id="jobStop">Stop</button>' : '<button class="btn sm" id="jobClose">Close tab</button>'}`;
  $('#jobDiff').onclick = () => {
    state.view = 'columns'; syncViewSeg();
    state.open.add(`${s.wsId}|${s.repo}`);
    refreshWs(s.wsId);
    render();
  };
  if (running) $('#jobStop').onclick = () => api(`/api/jobs/${s.id}/stop`, { method: 'POST' });
  else $('#jobClose').onclick = async () => {
    closedJobs.add(s.id);
    state.jobs.delete(s.id);
    await api(`/api/jobs/${s.id}`, { method: 'DELETE' }).catch(() => {});
    state.activeJob = [...state.jobs.keys()].pop() || null;
    renderJobs();
  };
  const fi = $('#followInput');
  if (fi) fi.disabled = running;
}
function renderJobTabs() {
  updateBusy();
  const all = [...state.jobs.values()];
  const running = all.filter((j) => ['running', 'queued', 'stopping'].includes(j.summary.status)).length;
  $('#dockSummary').innerHTML = all.length ? `${running ? '<span class="spin"></span>' : ''}${all.length} job(s) · ${running} running` : 'No jobs yet';
  $('#jobTabs').innerHTML = all.map((j) => `<button class="job-tab ${j.summary.id === state.activeJob ? 'active' : ''}" data-job="${j.summary.id}" title="${esc(j.summary.prompt || '')}">
      <span class="dot ${j.summary.status}"></span><span class="agent-ico">${AGENT_ICON[j.summary.agent] || '🤖'}</span>${esc(j.summary.wsName)}<span class="muted">${esc(j.summary.repo ? '› ' + j.summary.repo : '')}</span></button>`).join('') || '<span class="muted small" style="padding:4px">No jobs yet</span>';
}
function scrollLog() { const l = $('#jobLog'); if (l) l.scrollTop = l.scrollHeight; }
function appendEvent(ev, scroll = true) {
  const log = $('#jobLog');
  if (!log) return;
  const near = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
  if (ev.t === 'text' && ev.stream && log.lastElementChild?.classList.contains('stream')) {
    log.lastElementChild.textContent += ev.text;
  } else {
    const d = document.createElement('div');
    d.className = 'ev ' + ev.t;
    if (ev.t === 'tool') d.innerHTML = `<span class="tool-ico">⚙</span><b>${esc(ev.name)}</b> <span class="tool-arg">${esc(ev.text)}</span>`;
    else if (ev.t === 'toolResult') {
      if (ev.isError) d.classList.add('err');
      const first = (ev.text || '').split('\n')[0].slice(0, 120);
      d.innerHTML = `<details><summary>${ev.isError ? '✗ ' : '↳ '}${esc(first || '(output)')}</summary><pre>${esc(ev.text)}</pre></details>`;
    } else if (ev.t === 'result') {
      if (ev.isError) d.classList.add('err');
      d.innerHTML = `<div class="result-head">${ev.isError ? '✗ Failed' : '✓ Done'}<span class="meta">${ev.durationMs ? (ev.durationMs / 1000).toFixed(1) + 's' : ''}${ev.cost ? ` · <span title="${COST_TIP}">≈$${ev.cost.toFixed(2)} estimated API cost (you are not charged — subscription)</span>` : ''}</span></div><div class="md">${md(ev.text || '')}</div>`;
    } else if (ev.t === 'exit') d.textContent = `Process exited (code ${ev.code})`;
    else if (ev.t === 'text' && !ev.stream) d.innerHTML = `<div class="md">${md(ev.text)}</div>`;
    else { d.textContent = ev.text; if (ev.stream) d.classList.add('stream'); }
    log.appendChild(d);
  }
  if (scroll && near) scrollLog();
}

// ------------------------------------------------------------------ wiring
$('#addBtn').onclick = showAdd;
$('#settingsBtn').onclick = showSettings;
$('#refreshAll').onclick = refreshAll;
$('#agentNav').onclick = () => dockSize('max');
$('#quickFind').onclick = () => { document.querySelector('#viewSeg [data-view="columns"]').click(); $('#search').focus(); };
document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    $('#quickFind').click();
  }
});
// Keyboard: Enter / Space activate focusable non-button controls (repo rows, file rows, branch chips).
document.addEventListener('keydown', (e) => {
  if ((e.key !== 'Enter' && e.key !== ' ') || e.ctrlKey || e.metaKey || e.altKey) return;
  const t = e.target;
  if (!t?.matches?.('[data-toggle][tabindex], .file[tabindex], [role="button"][data-branch]')) return;
  e.preventDefault();
  t.click();
});
const VIEW_KEYS = { 1: 'columns', 2: 'matrix', 3: 'run', 4: 'jira', 5: 'gitlab' };
document.addEventListener('keydown', (e) => {
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName);
  const dlg = [...document.querySelectorAll('body > .modal-bg:not(#modalBg)')].pop(); // the one on top
  if (e.key === 'Escape') {
    if (!$('#menu').classList.contains('hidden')) return hideMenu();
    if (dlg) return dlg.close();
    if (!$('#modalBg').classList.contains('hidden')) return closeModal();
    if ($('#drawer').classList.contains('open')) return closeDiff();
    return document.querySelector(`#${state.view} .issue-panel :is([data-jclose], [data-gclose])`)?.click();
  }
  if (typing || e.ctrlKey || e.metaKey || e.altKey || dlg || !$('#modalBg').classList.contains('hidden')) return;
  const drawerOpen = $('#drawer').classList.contains('open');
  if (VIEW_KEYS[e.key]) { document.querySelector(`#viewSeg [data-view="${VIEW_KEYS[e.key]}"]`)?.click(); }
  else if (e.key === '/' && (state.view === 'columns' || state.view === 'matrix')) { e.preventDefault(); $('#search').focus(); }
  else if (e.key === 'r') refreshAll();
  else if (drawerOpen && e.key === 'j') stepFile(1);
  else if (drawerOpen && e.key === 'k') stepFile(-1);
  else if (drawerOpen && e.key === 'v' && !state.diffCtx?.commit) {
    state.diff.mode = state.diff.mode === 'raw' ? 'changes' : 'raw';
    store.set('diffMode', state.diff.mode);
    syncDrawerControls();
    loadDiffView();
  }
});
$('#toggleSidebar').onclick = () => {
  $('#sidebar').classList.remove('collapsed');
  $('#sidebar').classList.toggle('overlay-open');
  $('#toggleSidebar').setAttribute('aria-expanded', $('#sidebar').classList.contains('overlay-open'));
};
$('#toggleSidebar').setAttribute('aria-expanded', 'false');
applyDock();

let searchT;
$('#search').addEventListener('input', (e) => {
  clearTimeout(searchT);
  searchT = setTimeout(() => { state.search = e.target.value.trim().toLowerCase(); render(); }, 150);
});

const themes = ['auto', 'light', 'dark'];
function applyTheme(t) {
  if (t === 'auto') document.documentElement.removeAttribute('data-theme');
  else document.documentElement.setAttribute('data-theme', t);
  $('#themeBtn').title = 'Theme: ' + t;
}
let theme = store.get('theme', 'auto');
applyTheme(theme);
$('#themeBtn').onclick = () => { theme = themes[(themes.indexOf(theme) + 1) % 3]; store.set('theme', theme); applyTheme(theme); toast('Theme: ' + theme); };

$('#autoRefresh').checked = store.get('autoRefresh', true);
$('#autoRefresh').onchange = (e) => store.set('autoRefresh', e.target.checked);
// Auto refresh: every 60 s, only while this tab is visible and the window has focus, and only on the
// Columns / Compare screens. Coming back to the tab refreshes right away (if the data is older than 15 s).
const AUTO_REFRESH_MS = 60000;
let lastAutoRefresh = Date.now();
function autoRefreshAllowed() {
  return $('#autoRefresh').checked && !document.hidden && document.hasFocus() && $('#modalBg').classList.contains('hidden') && (state.view === 'columns' || state.view === 'matrix' || state.view === 'overview');
}
function autoRefreshNow() {
  lastAutoRefresh = Date.now();
  refreshAll({ silent: true });
}
setInterval(() => { if (autoRefreshAllowed() && Date.now() - lastAutoRefresh >= AUTO_REFRESH_MS) autoRefreshNow(); }, 5000);
const refreshOnReturn = () => { if (autoRefreshAllowed() && Date.now() - lastAutoRefresh > 15000) autoRefreshNow(); };
window.addEventListener('focus', refreshOnReturn);
document.addEventListener('visibilitychange', refreshOnReturn);

(async function init() {
  syncViewSeg();
  renderTemplates();
  await loadConfig();
  render();
  if (state.view === 'jira') jiraEnter();
  if (state.view === 'gitlab') gitlabEnter();
  if (state.view === 'run') runEnter();
  if (state.view === 'factory' && typeof factoryEnter === 'function') factoryEnter(); // else factory-view.js starts itself when it loads
  await gitlabInit();
  await refreshAll();
  renderTargets();
  const existing = await api('/api/jobs', { silent: true }).catch(() => []);
  for (const j of existing) addJob(j);
  if (existing.length) state.activeJob = existing[existing.length - 1].id;
  renderJobs();
  connectJobStream();
})();

// ---- "server is running old code" banner ---------------------------------------------------
// The page files are read fresh from disk, but server code only changes after a restart. If the
// server code is newer than the running server (or the server is too old to answer), say so.
async function checkServerVersion() {
  let outdated = false;
  try {
    const v = await api('/api/version', { silent: true });
    outdated = !!v.outdated;
  } catch (e) {
    outdated = /unknown endpoint/i.test(e.message);
  }
  let bar = document.getElementById('restartBar');
  if (!outdated) { bar?.remove(); return; }
  if (!bar) {
    bar = document.createElement('div');
    bar.id = 'restartBar';
    bar.className = 'restart-bar';
    bar.innerHTML = '⚠ The dashboard was updated, but the server is still running the old version. Some features will not work until you restart it: close the server window, then run <b>start-dashboard.bat</b>.';
    document.querySelector('.topbar').after(bar);
  }
}
checkServerVersion();
setInterval(checkServerVersion, 60000);
