'use strict';
/* Run tab: start / stop backend APIs, SharpSync, npm apps and Python apps found in your folders, with live logs. */

const runState = {
  profiles: {},                          // wsId -> [profile]
  statuses: {},                          // profileId -> status summary
  selected: store.get('runSelected', null),
  lines: [],                             // log lines of the selected profile
  es: null,
  filter: '',
  follow: true,
  hideWarn: store.get('runHideWarn', true),
  loading: false,
  configChanged: {},
};
const RUN_KIND = {
  'dotnet-web': { icon: '🟣', label: '.NET API' },
  'windows-service': { icon: '⚙️', label: 'Windows service' },
  sharpsync: { icon: '🗄️', label: 'SharpSync (database)' },
  npm: { icon: '🅰️', label: 'npm start' },
  python: { icon: '🐍', label: 'Python' },
};
const kindLabel = (p) => (p.kind === 'python' ? `Python · ${p.frameworkLabel || 'app'}` : RUN_KIND[p.kind]?.label || p.kind);

async function runEnter(force = false) {
  runState.loading = true;
  renderRun();
  const ws = visibleWs();
  await Promise.all(ws.map(async (w) => {
    try {
      const r = await api('/api/run/profiles?' + qs({ ws: w.id, force: force ? '1' : '' }));
      runState.profiles[w.id] = r.profiles;
      for (const s of r.statuses) runState.statuses[s.id] = s;
    } catch (e) { runState.profiles[w.id] = { error: e.message }; }
  }));
  runState.loading = false;
  renderRun();
  if (runState.selected) openRunLog(runState.selected);
}

function allProfiles() {
  return Object.values(runState.profiles).filter(Array.isArray).flat();
}
const findProfile = (id) => allProfiles().find((p) => p.id === id);
function runStatusOf(id) { return runState.statuses[id]?.status || 'idle'; }
const isActive = (st) => ['starting', 'running', 'stopping'].includes(st);

function statusChip(id) {
  const s = runState.statuses[id];
  const st = s?.status || 'idle';
  const label = st === 'running' ? (s.setup ? 'setting up…' : s.ready ? 'running · ready' : 'starting…') : st === 'idle' ? 'not running'
    : st === 'failed' ? `failed${s?.exitCode != null ? ` · exit ${s.exitCode}` : ''}` : st === 'exited' ? 'finished' : st;
  const icon = st === 'failed' ? '✗ ' : st === 'exited' ? '✓ ' : st === 'stopped' ? '■ ' : st === 'idle' ? '○ ' : '';
  return `<span class="run-st ${st}${s?.ready ? ' ready' : ''}">${isActive(st) ? '<span class="spin"></span>' : icon}${esc(label)}</span>`;
}

function renderRun() {
  if (state.view !== 'run') return;
  const el = $('#runview');
  const ws = visibleWs();
  const list = ws.map((w) => {
    const ps = runState.profiles[w.id];
    const head = (extra = '') => `<div class="run-group-head"><span class="run-group-name" title="${esc(w.path)}">${esc(w.name)}</span>${extra}</div>`;
    if (!ps) return `<section class="run-group">${head()}<div class="empty loading">Looking for projects…</div></section>`;
    if (ps.error) return `<section class="run-group">${head()}<div class="err-box">${esc(ps.error)}</div></section>`;
    const active = ps.filter((p) => isActive(runStatusOf(p.id))).length;
    return `<section class="run-group">
      ${head(`<span class="muted small">${ps.length} project${ps.length === 1 ? '' : 's'}${active ? ` · <span class="run-on">${active} running</span>` : ''}</span>`)}
      ${ps.length ? ps.map((p) => renderRunRow(p)).join('') : '<div class="empty small">No runnable projects found here.</div>'}
    </section>`;
  }).join('');
  const sel = findProfile(runState.selected);
  const lost = runState.selected && !sel && !runState.loading;
  // A status update redraws the view: keep the cursor in the log filter if you are typing there.
  const typing = document.activeElement?.id === 'runFilter' ? document.activeElement.selectionStart : null;
  el.innerHTML = `<div class="run-wrap">
    <div class="run-list">
      <div class="view-head">
        <h2>Run projects</h2>
        <span class="spacer"></span>
        <button class="btn sm" id="runRefresh" title="Look for runnable projects again. The selected project and its log stay as they are.">⟳ Find projects</button>
      </div>
      <p class="muted small run-note">${window.desktop ? 'Projects stop when you quit the app (closing the window to the tray keeps them running).' : 'Projects stop when the dashboard server stops.'}</p>
      ${ws.length ? list : '<div class="empty-state"><b>No folders shown</b><span>Tick a folder in the sidebar first.</span></div>'}
    </div>
    <section class="run-log" aria-label="Log inspector">
      ${sel ? renderRunInspectorHead(sel) + '<div class="run-banner-slot" id="runBanner"></div><div class="run-lines" id="runLines" tabindex="0" aria-label="Log output"></div><div class="run-foot muted small" id="runFoot"></div>'
        : lost ? `<div class="empty-state"><b>The selected project is not shown any more</b><span>Its folder is not ticked in the sidebar (or the project was not found again). Choose another project on the left.</span></div>`
        : '<div class="empty-state"><b>No project selected</b><span>Choose a project on the left to see its live log.</span></div>'}
    </section>
  </div>`;
  if (sel) renderRunLines();
  if (typing != null && $('#runFilter')) { $('#runFilter').focus(); $('#runFilter').setSelectionRange(typing, typing); }
  $('#runRefresh').onclick = () => runEnter(true);
  if (sel) {
    $('#runFilter').oninput = (e) => { runState.filter = e.target.value.toLowerCase(); renderRunLines(); };
    $('#runFollow').onchange = (e) => { runState.follow = e.target.checked; if (runState.follow) { const b = $('#runLines'); if (b) b.scrollTop = b.scrollHeight; } };
    $('#runHideWarn').onchange = (e) => { runState.hideWarn = e.target.checked; store.set('runHideWarn', runState.hideWarn); renderRunLines(); };
    $('#runCopy').onclick = () => copyText(runState.lines.map((l) => l.text).join('\n'));
    $('#runClear').onclick = async () => { await api('/api/run/clear', { method: 'POST', body: { id: sel.id } }); runState.lines = []; renderRunLines(); };
  }
}

function runActions(p) {
  const st = runStatusOf(p.id);
  const active = isActive(st);
  const s = runState.statuses[p.id];
  return (active
    ? `<button class="btn sm danger" data-runstop="${esc(p.id)}" ${st === 'stopping' ? 'disabled' : ''} title="Stop the whole process tree">■ Stop</button><button class="btn sm" data-runrestart="${esc(p.id)}" title="Stop and start again">⟳ Restart</button>`
    : `<button class="btn sm primary" data-runstart="${esc(p.id)}">▶ ${p.kind === 'sharpsync' ? 'Run' : 'Start'}</button>`) +
    (active && p.assembly ? `<button class="btn sm" data-rundebug="${esc(p.id)}" title="Attach the Visual Studio debugger again (it attaches by itself on every Start)">🐞 Debug</button>` : '') +
    (p.kind === 'python' ? `<button class="btn sm" data-runpy="${esc(p.id)}" title="Check Python, the virtual environment, packages and .env values, and change how it starts">Python setup</button><button class="btn sm" data-runenv="${esc(p.id)}" title="Edit this project's .env files">Environment${runState.configChanged[p.id] && active ? ' · restart needed' : ''}</button>`
      : p.kind !== 'npm' ? `<button class="btn sm" data-runconfig="${esc(p.id)}" title="Edit this project's App.config">Config${runState.configChanged[p.id] && active ? ' · restart needed' : ''}</button>`
      : `<button class="btn sm" data-runenv="${esc(p.id)}" title="Edit this UI project's environment files">Environment${runState.configChanged[p.id] && active ? ' · restart needed' : ''}</button>`) +
    (p.url && active && s?.ready ? `<a class="btn sm" href="${esc(p.url)}" target="_blank" rel="noopener" title="${esc(p.url)}">Open ↗</a>` : '');
}

function renderRunInspectorHead(sel) {
  const s = runState.statuses[sel.id];
  const started = s?.startedAt ? new Date(s.startedAt).toLocaleTimeString() : '';
  return `<div class="run-log-head">
    <div class="run-log-title">
      <div class="run-log-name"><b>${esc(sel.name)}</b> ${statusChip(sel.id)}</div>
      <div class="muted small"><span>${esc(wsById(sel.wsId)?.name || sel.wsId)} › <span class="mono">${esc(sel.repo || '(root)')}</span></span> · ${esc(kindLabel(sel))}${started ? ` · started ${esc(started)}` : ''}</div>
      <div class="muted small mono run-detail" title="${esc(sel.detail)}">${esc(sel.detail)}</div>
    </div>
    <div class="run-acts">${runActions(sel)}</div>
  </div>
  <div class="run-log-tools" role="toolbar" aria-label="Log tools">
    <input class="input sm" id="runFilter" type="search" placeholder="Filter log…" aria-label="Filter log lines" value="${esc(runState.filter)}" />
    <label class="chk" title="Hide compiler warnings like CS8632 / NU1903 / TS6133"><input type="checkbox" id="runHideWarn" ${runState.hideWarn ? 'checked' : ''}/> Hide build warnings</label>
    <label class="chk"><input type="checkbox" id="runFollow" ${runState.follow ? 'checked' : ''}/> Auto-scroll</label>
    <span class="spacer"></span>
    <button class="btn sm" id="runCopy" title="Copy the whole log (not only the filtered lines)">Copy</button>
    <button class="btn sm" id="runClear" title="Clear this project's log">Clear</button>
  </div>`;
}

function renderRunRow(p) {
  const sel = runState.selected === p.id;
  return `<div class="run-row ${sel ? 'selected' : ''}" data-runsel="${esc(p.id)}" tabindex="0" role="button" aria-pressed="${sel}" aria-label="Show log of ${esc(p.name)} in ${esc(wsById(p.wsId)?.name || '')}">
    <div class="run-main">
      <div class="run-name"><b>${esc(p.name)}</b> <span class="muted small mono">${esc(p.repo || '(root)')}</span> <span class="run-kind">${esc(kindLabel(p))}</span>${p.custom ? ' <span class="run-kind" title="Start settings changed in Python setup">custom</span>' : ''}</div>
      <div class="run-row-st">${statusChip(p.id)}</div>
    </div>
    <div class="run-acts">${runActions(p)}</div>
  </div>`;
}

// What the log box shows when there is nothing to show — each case says why.
function renderRunLines() {
  const box = $('#runLines');
  if (!box) return;
  const sel = findProfile(runState.selected);
  const s = runState.statuses[runState.selected];
  const st = s?.status || 'idle';
  const all = runState.lines;
  const warnHidden = runState.hideWarn ? all.filter((l) => BUILD_WARNING.test(l.text)).length : 0;
  const lines = all.filter(showRunLine);
  let html = lines.slice(-2000).map(runLineHtml).join('');
  if (!lines.length) {
    let msg;
    if (runState.connecting) msg = '<span class="note-loading">Connecting to the log…</span>';
    else if (!all.length) msg = st === 'idle' ? `Not started yet. Press <b>${sel?.kind === 'sharpsync' ? '▶ Run' : '▶ Start'}</b> to run it.`
      : isActive(st) ? '<span class="note-loading">Started — waiting for the first output…</span>'
      : 'The process produced no output.';
    else if (runState.filter) msg = `No lines match “<b>${esc(runState.filter)}</b>” (${all.length.toLocaleString()} lines in the log). <button class="link" id="runClearFilter">Clear filter</button>`;
    else msg = `All ${all.length.toLocaleString()} lines are build warnings, which are hidden. <button class="link" id="runShowWarn">Show them</button>`;
    html = `<div class="run-empty">${msg}</div>`;
  }
  box.innerHTML = html;
  $('#runClearFilter')?.addEventListener('click', () => { runState.filter = ''; $('#runFilter').value = ''; renderRunLines(); });
  $('#runShowWarn')?.addEventListener('click', () => { runState.hideWarn = false; store.set('runHideWarn', false); $('#runHideWarn').checked = false; renderRunLines(); });
  // Failure banner: only when the process really ended with a non-zero exit code.
  const banner = $('#runBanner');
  if (banner) {
    banner.innerHTML = st === 'failed'
      ? `<div class="run-banner bad" role="alert"><b>✗ Process failed${s.exitCode != null ? ` with exit code ${esc(s.exitCode)}` : ''}</b>${s.endedAt ? ` <span class="muted">at ${esc(new Date(s.endedAt).toLocaleTimeString())}</span>` : ''}<span class="muted"> — see the last lines below.</span>${lines.some((l) => l.cls === 'err' || /\b(error|exception|fail(ed|ure)?|fatal|unhandled)\b/i.test(l.text)) ? ' <button class="link" id="runJumpErr">Jump to first error</button>' : ''}</div>`
      : '';
    $('#runJumpErr')?.addEventListener('click', () => { const el = box.querySelector('.rl.err'); if (el) { runState.follow = false; $('#runFollow').checked = false; el.scrollIntoView({ block: 'center' }); } });
  }
  const foot = $('#runFoot');
  if (foot) foot.textContent = all.length ? `${lines.length.toLocaleString()} of ${all.length.toLocaleString()} lines shown${warnHidden ? ` · ${warnHidden.toLocaleString()} build warning${warnHidden === 1 ? '' : 's'} hidden` : ''}${runState.filter ? ` · filter “${runState.filter}”` : ''}${lines.length > 2000 ? ' · showing the last 2,000' : ''}` : '';
  if (runState.follow) box.scrollTop = box.scrollHeight;
}
// Build warnings (e.g. "warning CS8632", "warning NU1903") flood the log; hide them unless asked.
const BUILD_WARNING = /(^|:)\s*warning\s+[A-Z]{2,8}\d{3,6}\b/i;
function showRunLine(l) {
  if (runState.hideWarn && BUILD_WARNING.test(l.text)) return false;
  return !runState.filter || l.text.toLowerCase().includes(runState.filter);
}
function runLineHtml(l) {
  const cls = l.s === 'sys' ? 'sys' : /\b(error|exception|fail(ed|ure)?|fatal|unhandled)\b/i.test(l.text) ? 'err' : /\b(warn(ing)?)\b/i.test(l.text) ? 'warn' : l.s === 'err' ? 'stderr' : '';
  return `<div class="rl ${cls}">${esc(l.text) || ' '}</div>`;
}

function openRunLog(id) {
  runState.selected = id;
  store.set('runSelected', id);
  runState.es?.close();
  runState.lines = [];
  runState.connecting = true;
  renderRun();
  const es = new EventSource('/api/run/stream?' + qs({ id }));
  runState.es = es;
  es.onmessage = (m) => {
    // A late message from a stream we already left must never show up under another project.
    if (runState.es !== es || runState.selected !== id) return;
    const d = JSON.parse(m.data);
    if (d.status && d.status.id && d.status.id !== id) return;
    if (d.history) { runState.lines = d.history; }
    if (runState.connecting) { runState.connecting = false; if (!d.history) renderRunLines(); }
    if (d.history) renderRunLines();
    if (d.status) {
      const was = runState.statuses[d.status.id];
      runState.statuses[d.status.id] = { ...was, ...d.status };
      if (state.view === 'run') {
        // Re-render rows and header but keep the log box scroll position.
        const keepScroll = $('#runLines')?.scrollTop;
        renderRun();
        if (!runState.follow && keepScroll != null && $('#runLines')) $('#runLines').scrollTop = keepScroll;
      }
      updateRunIndicator();
    }
    if (d.line) {
      runState.lines.push(d.line);
      if (runState.lines.length > 4000) runState.lines.splice(0, runState.lines.length - 4000);
      const box = $('#runLines');
      if (!box) return;
      if (box.querySelector('.run-empty') || !showRunLine(d.line)) return renderRunLines();
      box.insertAdjacentHTML('beforeend', runLineHtml(d.line));
      const foot = $('#runFoot');
      if (foot) foot.textContent = foot.textContent.replace(/^[\d,]+ of [\d,]+/, `${runState.lines.filter(showRunLine).length.toLocaleString()} of ${runState.lines.length.toLocaleString()}`);
      if (runState.follow) box.scrollTop = box.scrollHeight;
    }
  };
  es.onerror = () => { if (runState.es === es && runState.connecting) { runState.connecting = false; renderRunLines(); } };
}

// SharpSync changes databases → show exactly which ones, and the important App.config flags, before running.
function confirmSharpSync(p) {
  return new Promise((resolve) => {
    const i = p.info || { dbs: [] };
    const dummy = String(i.dummyRun).toLowerCase() === 'true';
    const shared = i.dbs.some((d) => !/^(\.|localhost|\(local\)|127\.0\.0\.1)/i.test(d.server) && !/BG-CPU/i.test(d.server));
    const d = dialog(`<h3>🗄️ Run SharpSync?</h3>
      <p>SharpSync will run SQL scripts on <b>these databases</b> (from <span class="mono">App.config</span>):</p>
      <table class="md-table">${i.dbs.map((x) => `<tr><td class="mono">${esc(x.name)}</td><td class="mono">${esc(x.server)}</td><td class="mono"><b>${esc(x.database)}</b></td></tr>`).join('') || '<tr><td>No connection strings found</td></tr>'}</table>
      ${shared ? '<div class="err-box">⚠ At least one of these is a shared server, not your own computer. Other people may use it.</div>' : ''}
      <p class="small">DummyRun: <b>${dummy ? 'true — scripts are only recorded, not executed' : 'false — scripts WILL be executed'}</b> · ReleaseChannel: <b>${esc(i.releaseChannel || '—')}</b> · Environment: <b>${esc(i.environment || '—')}</b>${i.fromScratch === 'true' ? ' · <b>FromScratch is ON</b>' : ''}</p>
      <div class="field"><span class="label">Region</span>
        <select class="input" id="ssRegion">${(p.regions.length ? p.regions : ['UK']).map((r) => `<option ${r === 'UK' ? 'selected' : ''}>${esc(r)}</option>`).join('')}</select></div>
      <label class="chk"><input type="checkbox" id="ssOk" /> I checked the databases above and want to run SharpSync now</label>
      <div class="modal-actions"><button class="btn" data-x="no">Cancel</button><button class="btn primary" data-x="yes" disabled>Run SharpSync</button></div>`, 'wide');
    d.querySelector('#ssOk').onchange = (e) => { d.querySelector('[data-x="yes"]').disabled = !e.target.checked; };
    d.addEventListener('click', (e) => {
      const x = e.target.closest('[data-x]')?.dataset.x;
      if (!x) return;
      const region = d.querySelector('#ssRegion').value;
      d.close();
      resolve(x === 'yes' ? { region } : null);
    });
  });
}

async function runStart(id, extra = {}) {
  const p = findProfile(id);
  if (!p) return;
  let opts = { ...extra };
  if (p.kind === 'sharpsync' && !extra.confirmed) {
    const c = await confirmSharpSync(p);
    if (!c) return;
    opts = { ...opts, ...c, confirmed: true };
  }
  // Python: check the environment first; only ask when something is wrong.
  if (p.kind === 'python' && !extra.checked) {
    let info;
    try { info = await api('/api/run/python?' + qs({ ws: p.wsId, id })); }
    catch (e) { return errorBox('Could not check the Python environment', e.message); }
    if (!info.check.ok) return pythonSetup(id, { info, beforeStart: true });
  }
  openRunLog(id);
  try {
    const r = await api('/api/run/start', { method: 'POST', body: { ws: p.wsId, id, ...opts } });
    runState.statuses[id] = r.status;
    delete runState.configChanged[id];
    renderRun();
    updateRunIndicator();
  } catch (e) {
    if (/already in use/i.test(e.message)) {
      const go = await choose('Port already in use', e.message, [{ label: 'Cancel', value: false }, { label: 'Start anyway', value: true, primary: true }]);
      if (go) return runStart(id, { ...opts, ignorePort: true });
    } else errorBox('Could not start', e.message);
  }
}
async function runStop(id) {
  await api('/api/run/stop', { method: 'POST', body: { id } }).catch((e) => errorBox('Could not stop', e.message));
}
async function runDebug(id) {
  try { toast((await api('/api/run/debug', { method: 'POST', body: { id } })).message, 7000); }
  catch (e) { errorBox('Could not start debugging', e.message); }
}
async function runRestart(id) {
  await runStop(id);
  const t0 = Date.now();
  while (isActive(runStatusOf(id)) && Date.now() - t0 < 15000) {
    await new Promise((r) => setTimeout(r, 300));
    await updateRunIndicator(true);
  }
  if (!isActive(runStatusOf(id))) await runStart(id);
  else errorBox('Could not restart', 'The project did not stop within 15 seconds.');
}

async function editRunConfig(id) {
  const p = findProfile(id);
  if (!p || p.kind === 'npm') return;
  let config;
  try { config = await api('/api/run/config?' + qs({ ws: p.wsId, id })); }
  catch (e) { return errorBox('Could not open App.config', e.message); }
  const field = (item, group) => {
    const id = `cfg-${group}-${item.index}`;
    if (item.boolean) return `<select class="input" id="${id}"><option value="true" ${item.value.toLowerCase() === 'true' ? 'selected' : ''}>true</option><option value="false" ${item.value.toLowerCase() === 'false' ? 'selected' : ''}>false</option></select>`;
    return item.value.length > 120 || item.value.includes('\n')
      ? `<textarea class="input" id="${id}" rows="2" spellcheck="false">${esc(item.value)}</textarea>`
      : `<input class="input" id="${id}" type="text" value="${esc(item.value)}" autocomplete="off" spellcheck="false" />`;
  };
  const row = (item, group) => `<div class="config-row" data-key="${esc(`${item.path || ''} ${item.identity || ''} ${item.key}`.toLowerCase())}">
    <label class="mono" for="cfg-${group}-${item.index}">${esc(group === 'appSettings' ? item.key : `${item.path} › ${item.identity} · ${item.key}`)}</label>${field(item, group)}</div>`;
  const changed = (items, group) => items.flatMap((item) => {
    const value = d.querySelector(`#cfg-${group}-${item.index}`).value;
    return value === item.value ? [] : [{ group, index: item.index, key: item.key, value }];
  });
  const d = dialog(`<h3>${esc(p.name)} · App.config</h3>
    <p class="muted small">${esc(wsById(p.wsId)?.name || p.wsId)} · All current values are shown. Changes to a running project need a manual restart.</p>
    <button class="btn sm" data-connections ${config.connections.length ? '' : 'disabled'}>Connection strings (${config.connections.filter((x) => x.key === 'connectionString').length})</button>
    <input class="input config-search" type="search" placeholder="Find a setting…" aria-label="Find a setting" />
    <div class="config-rows"><h4>appSettings</h4>${config.entries.map((item) => row(item, 'appSettings')).join('')}
      <h4>Other configuration sections</h4>${config.extraEntries.map((item) => row(item, 'extra')).join('') || '<p class="muted small">No other settings found.</p>'}</div>
    <div class="modal-actions"><span class="muted small config-count">${config.entries.length + config.extraEntries.length} settings</span><span class="spacer"></span><button class="btn" data-config-cancel>Cancel</button><button class="btn primary" data-config-save>Save changes</button></div>`, 'wide config-dialog');
  const search = d.querySelector('.config-search');
  search.oninput = () => {
    let shown = 0;
    for (const row of d.querySelectorAll('.config-row')) {
      row.hidden = !row.dataset.key.includes(search.value.toLowerCase());
      if (!row.hidden) shown++;
    }
    d.querySelector('.config-count').textContent = `${shown} of ${config.entries.length + config.extraEntries.length} settings`;
  };
  d.querySelector('[data-config-cancel]').onclick = d.close;
  d.querySelector('[data-connections]').onclick = () => {
    const serverPrefs = store.get('runConnServers', {});
    const openPrefs = store.get('runConnOpen', {});
    const openForProject = openPrefs[p.id] || {};
    const groups = [];
    for (const item of config.connections) {
      let group = groups.find((g) => g.identity === item.identity);
      if (!group) { group = { identity: item.identity, items: [] }; groups.push(group); }
      group.items.push(item);
    }
    for (const group of groups) {
      group.connection = group.items.find((x) => x.key === 'connectionString');
      group.parsed = group.connection ? connectionFields.parse(group.connection.value) : null;
    }
    const control = (id, value, type = 'text') => type === 'boolean'
      ? `<select class="input" id="${id}"><option value="true" ${value.toLowerCase() === 'true' ? 'selected' : ''}>true</option><option value="false" ${value.toLowerCase() === 'false' ? 'selected' : ''}>false</option></select>`
      : value.length > 120 ? `<textarea class="input" id="${id}" rows="2" spellcheck="false">${esc(value)}</textarea>`
        : `<input class="input" id="${id}" type="text" value="${esc(value)}" spellcheck="false" />`;
    const c = dialog(`<h3>${esc(p.name)} · Connection strings</h3>
      <div class="config-shared-server"><label for="conn-shared-server">SQL server for all connections</label><input class="input" id="conn-shared-server" value="${esc(serverPrefs[p.id] || '')}" placeholder="For example BG-CPU-205" />
        <button class="btn sm" id="conn-apply-server">Apply to all SQL connections</button></div>
      <div class="config-connection-toolbar"><button class="btn sm" data-conn-all="open">Expand all</button><button class="btn sm" data-conn-all="close">Collapse all</button></div>
      <div class="config-rows config-connection-rows">${groups.map((g, gi) => `<details class="config-connection-group" data-conn-group="${gi}" ${Object.hasOwn(openForProject, g.identity) ? openForProject[g.identity] ? 'open' : '' : gi === 0 ? 'open' : ''}>
        <summary>${esc(g.identity)}<span class="muted small">${g.parsed?.fields.length || 0} settings</span></summary>
        ${g.items.filter((x) => x.key !== 'connectionString').map((x) => `<div class="config-row"><label class="mono" for="conn-attr-${x.index}">${esc(x.key)}</label>${control(`conn-attr-${x.index}`, x.value)}</div>`).join('')}
        ${g.parsed?.fields.map((f, fi) => `<div class="config-row"><label class="mono" for="conn-${gi}-${fi}">${esc(f.key)}</label>${control(`conn-${gi}-${fi}`, f.value, f.type)}</div>`).join('') || ''}
      </details>`).join('')}</div>
      <div class="modal-actions"><button class="btn" data-conn-cancel>Cancel</button><button class="btn primary" data-conn-save>Save connection strings</button></div>`, 'wide config-dialog');
    c.querySelector('[data-conn-cancel]').onclick = c.close;
    c.querySelector('#conn-shared-server').oninput = (e) => { serverPrefs[p.id] = e.target.value; store.set('runConnServers', serverPrefs); };
    c.querySelectorAll('[data-conn-group]').forEach((details) => details.addEventListener('toggle', () => {
      openForProject[groups[Number(details.dataset.connGroup)].identity] = details.open;
      openPrefs[p.id] = openForProject;
      store.set('runConnOpen', openPrefs);
    }));
    c.querySelectorAll('[data-conn-all]').forEach((button) => button.onclick = () => {
      const open = button.dataset.connAll === 'open';
      c.querySelectorAll('[data-conn-group]').forEach((details) => { details.open = open; });
    });
    c.querySelector('#conn-apply-server').onclick = () => {
      const host = c.querySelector('#conn-shared-server').value.trim();
      if (!host || /[;\r\n]/.test(host)) return errorBox('Invalid server', 'Enter one server name or address.');
      let count = 0;
      groups.forEach((g, gi) => {
        if (g.parsed?.kind !== 'sql' || g.parsed.serverField < 0) return;
        const field = g.parsed.fields[g.parsed.serverField];
        c.querySelector(`#conn-${gi}-${g.parsed.serverField}`).value = connectionFields.withServer(field.value, host);
        count++;
      });
      toast(`Server set in ${count} SQL connection${count === 1 ? '' : 's'}. Save to write App.config.`);
    };
    c.querySelector('[data-conn-save]').onclick = async () => {
      const changes = [];
      groups.forEach((g, gi) => {
        for (const item of g.items.filter((x) => x.key !== 'connectionString')) {
          const value = c.querySelector(`#conn-attr-${item.index}`).value;
          if (value !== item.value) changes.push({ group: 'connections', index: item.index, key: item.key, value });
        }
        if (g.connection && g.parsed) {
          const values = g.parsed.fields.map((_, fi) => c.querySelector(`#conn-${gi}-${fi}`).value);
          const value = g.parsed.update(values);
          if (value !== g.connection.value) changes.push({ group: 'connections', index: g.connection.index, key: 'connectionString', value });
        }
      });
      if (!changes.length) return c.close();
      const button = c.querySelector('[data-conn-save]');
      button.disabled = true;
      try {
        const saved = await api('/api/run/config', { method: 'POST', body: { ws: p.wsId, id, revision: config.revision, changes } });
        config.revision = saved.revision;
        for (const change of changes) config.connections[change.index].value = change.value;
        if (isActive(runStatusOf(id))) runState.configChanged[id] = true;
        c.close();
        await runEnter(true);
        toast('Connection strings saved. Restart this project to apply them.');
      } catch (e) { errorBox('Could not save connection strings', e.message); }
      finally { button.disabled = false; }
    };
  };
  d.querySelector('[data-config-save]').onclick = async () => {
    const changes = [...changed(config.entries, 'appSettings'), ...changed(config.extraEntries, 'extra')];
    if (!changes.length) { d.close(); return toast('No config changes to save.'); }
    const save = d.querySelector('[data-config-save]');
    save.disabled = true;
    try {
      await api('/api/run/config', { method: 'POST', body: { ws: p.wsId, id, revision: config.revision, changes } });
      if (isActive(runStatusOf(id))) runState.configChanged[id] = true;
      d.close();
      await runEnter(true); // Refresh SharpSync's confirmation values as well as the project list.
      toast('App.config saved. Restart this project to apply the changes.');
    } catch (e) { errorBox('Could not save App.config', e.message); }
    finally { save.disabled = false; }
  };
}

async function editRunEnv(id) {
  const p = findProfile(id);
  if (!p || (p.kind !== 'npm' && p.kind !== 'python')) return;
  let list;
  try { list = await api('/api/run/env?' + qs({ ws: p.wsId, id })); }
  catch (e) { return errorBox('Could not open environment files', e.message); }
  if (!list.files.length) return errorBox('No environment files', p.kind === 'python' ? 'No .env file was found in this project. Python setup can create one from .env.example.' : 'No .env or src/environments/environment*.ts files were found in this project.');
  const d = dialog(`<h3>${esc(p.name)} · Environment files</h3>
    <p class="muted small">${p.kind === 'python' ? 'Set each environment value below. The dashboard loads .env when it starts the project (change this in Python setup).' : 'Set each environment value below. Generated .env.ts is rebuilt by npm run env.'} Restart a running project after saving.</p>
    <select class="input config-env-select" aria-label="Environment file">${list.files.map((file) => `<option value="${esc(file)}">${esc(file)}</option>`).join('')}</select>
    <input class="input config-search" type="search" placeholder="Find a setting…" aria-label="Find an environment setting" />
    <div class="config-rows config-env-rows"></div>
    <div class="modal-actions"><button class="btn" data-env-cancel>Cancel</button><button class="btn primary" data-env-save>Save file</button></div>`, 'wide config-dialog');
  const picker = d.querySelector('.config-env-select');
  const rows = d.querySelector('.config-env-rows');
  const search = d.querySelector('.config-search');
  let current = null;
  const changes = () => current?.fields.flatMap((item) => {
    const value = d.querySelector(`#env-field-${item.index}`).value;
    return value === item.value ? [] : [{ index: item.index, path: item.path, value }];
  }) || [];
  const load = async () => {
    try {
      current = await api('/api/run/env?' + qs({ ws: p.wsId, id, file: picker.value }));
      rows.innerHTML = current.fields.length ? current.fields.map((item) => `<div class="config-row" data-key="${esc(item.path.toLowerCase())}">
        <label class="mono" for="env-field-${item.index}">${esc(item.path)}${item.type === 'expression' ? ' · expression' : ''}</label>
        ${item.type === 'boolean' || item.type === 'boolean-string'
          ? `<select class="input" id="env-field-${item.index}"><option value="true" ${item.value === 'true' ? 'selected' : ''}>true</option><option value="false" ${item.value === 'false' ? 'selected' : ''}>false</option></select>`
          : item.type === 'collection' || item.value.length > 120
            ? `<textarea class="input" id="env-field-${item.index}" rows="2" spellcheck="false">${esc(item.value)}</textarea>`
            : `<input class="input" id="env-field-${item.index}" type="text" value="${esc(item.value)}" spellcheck="false" />`}</div>`).join('')
        : '<div class="empty small">No editable settings found in this file.</div>';
      search.value = '';
    } catch (e) { errorBox('Could not read environment file', e.message); }
  };
  search.oninput = () => rows.querySelectorAll('.config-row').forEach((row) => { row.hidden = !row.dataset.key.includes(search.value.toLowerCase()); });
  picker.onchange = async () => {
    if (changes().length) {
      const discard = await choose('Discard unsaved changes?', 'Switch files without saving these edits?', [{ label: 'Keep editing', value: false }, { label: 'Discard and switch', value: true, primary: true }]);
      if (!discard) { picker.value = current.file; return; }
    }
    await load();
  };
  d.querySelector('[data-env-cancel]').onclick = d.close;
  d.querySelector('[data-env-save]').onclick = async () => {
    if (!current) return;
    const edits = changes();
    if (!edits.length) return d.close();
    const save = d.querySelector('[data-env-save]');
    save.disabled = true;
    try {
      await api('/api/run/env', { method: 'POST', body: { ws: p.wsId, id, file: current.file, revision: current.revision, changes: edits } });
      if (isActive(runStatusOf(id))) runState.configChanged[id] = true;
      d.close();
      renderRun();
      toast('Environment file saved. Restart this project to apply the changes.');
    } catch (e) { errorBox('Could not save environment file', e.message); }
    finally { save.disabled = false; }
  };
  await load();
}

// Python setup: what is checked before a start (Python, virtual environment, packages, .env values),
// one-click fixes that run in the live log, and the start settings the user can override.
const PY_FIX = {
  'create-venv': { label: 'Create .venv', run: true },
  'install-deps': { label: 'Install packages', run: true },
  'create-env': { label: 'Create .env from example' },
  'edit-env': { label: 'Edit .env' },
};
async function pythonSetup(id, { info, beforeStart = false } = {}) {
  const p = findProfile(id);
  if (!p || p.kind !== 'python') return;
  if (!info) {
    try { info = await api('/api/run/python?' + qs({ ws: p.wsId, id })); }
    catch (e) { return errorBox('Could not check the Python environment', e.message); }
  }
  const c = info.check;
  const icon = { ok: '✓', warn: '!', bad: '✗' };
  const canSetupAll = c.items.some((i) => i.fix === 'create-venv') && c.items.some((i) => i.fix === 'install-deps' || i.id === 'deps');
  const s = info.settings || {};
  const df = info.defaults || {};
  const d = dialog(`<h3>🐍 ${esc(p.name)} · ${beforeStart ? 'Check before starting' : 'Python setup'}</h3>
    <p class="muted small">${esc(wsById(p.wsId)?.name || p.wsId)} › <span class="mono">${esc(p.repo || '(root)')}</span> · ${esc(df.framework || '')}${df.manager && df.manager !== 'pip' ? ' · ' + esc(df.manager) : ''}${c.entry ? ` · <span class="mono">${esc(c.entry)}</span>` : ''}</p>
    ${beforeStart ? '<div class="err-box">Some things need attention before this project can start. Fix them below, or start anyway.</div>' : ''}
    <div class="py-checks">${c.items.map((i) => `<div class="py-check ${i.status}">
      <span class="py-ic" aria-hidden="true">${icon[i.status]}</span>
      <div class="py-text"><b>${esc(i.label)}</b>${i.detail ? `<div class="muted small py-detail">${esc(i.detail)}</div>` : ''}</div>
      ${i.fix && PY_FIX[i.fix] && !info.running ? `<button class="btn sm" data-pyfix="${esc(i.fix)}">${esc(PY_FIX[i.fix].label)}</button>` : ''}
    </div>`).join('')}</div>
    ${canSetupAll && !info.running ? '<p class="small"><button class="btn sm primary" data-pyfix="setup-all">Set up everything</button> <span class="muted">creates .venv and installs the packages, with the output in the log</span></p>' : ''}
    ${info.running ? '<p class="muted small">The project (or a setup step) is running. Stop it to create the venv or install packages.</p>' : ''}
    <details class="py-settings" ${beforeStart ? '' : 'open'}><summary><b>Start settings</b> <span class="muted small">leave a box empty to use what was detected</span></summary>
      <div class="config-rows">
        <div class="config-row"><label for="py-python">Python interpreter</label><input class="input mono" id="py-python" value="${esc(s.python || '')}" placeholder="${esc(c.python?.exe || 'Full path to python.exe')}" spellcheck="false" /></div>
        <div class="config-row"><label for="py-command">Start command <span class="muted small">(after python)</span></label><input class="input mono" id="py-command" value="${esc(s.command || '')}" placeholder="${esc(df.command || 'main.py')}" spellcheck="false" /></div>
        <div class="config-row"><label for="py-port">Port</label><input class="input mono" id="py-port" type="number" min="1" max="65535" value="${esc(s.port || '')}" placeholder="${esc(df.port || 'none')}" /></div>
        <div class="config-row"><label for="py-envfile">.env file</label><input class="input mono" id="py-envfile" value="${esc(s.envFile || '')}" placeholder=".env" spellcheck="false" /></div>
        <div class="config-row"><label for="py-loadenv">Load the .env file when starting</label><select class="input" id="py-loadenv"><option value="true" ${s.loadEnv !== false ? 'selected' : ''}>Yes</option><option value="false" ${s.loadEnv === false ? 'selected' : ''}>No, the app loads it itself</option></select></div>
      </div>
      <p class="small"><button class="btn sm" data-pysave>Save settings</button> <span class="muted">Examples: <span class="mono">-m uvicorn app.main:app --reload --port 8000</span> · <span class="mono">manage.py runserver 8001</span> · <span class="mono">-m flask --app app run --debug</span></span></p>
    </details>
    <div class="modal-actions"><button class="btn" data-pyrecheck>⟳ Check again</button><span class="spacer"></span><button class="btn" data-pyclose>${beforeStart ? 'Cancel' : 'Close'}</button>${!info.running ? `<button class="btn ${beforeStart ? '' : 'primary'}" data-pystart>${beforeStart ? 'Start anyway' : '▶ Start'}</button>` : ''}</div>`, 'wide config-dialog');
  d.querySelector('[data-pyclose]').onclick = d.close;
  d.querySelector('[data-pyrecheck]').onclick = () => { d.close(); pythonSetup(id, { beforeStart }); };
  d.querySelector('[data-pystart]')?.addEventListener('click', () => { d.close(); runStart(id, { checked: true }); });
  d.querySelector('[data-pysave]').onclick = async (e) => {
    const settings = {
      python: d.querySelector('#py-python').value, command: d.querySelector('#py-command').value,
      port: d.querySelector('#py-port').value, envFile: d.querySelector('#py-envfile').value, loadEnv: d.querySelector('#py-loadenv').value === 'true',
    };
    e.target.disabled = true;
    try {
      const r = await api('/api/run/python/settings', { method: 'POST', body: { ws: p.wsId, id, settings } });
      Object.assign(p, r.profile);
      if (isActive(runStatusOf(id))) runState.configChanged[id] = true;
      renderRun();
      toast(isActive(runStatusOf(id)) ? 'Settings saved. Restart the project to use them.' : 'Settings saved.');
      d.close();
      pythonSetup(id, { beforeStart });
    } catch (err) { errorBox('Could not save the settings', err.message); }
    finally { e.target.disabled = false; }
  };
  d.querySelectorAll('[data-pyfix]').forEach((b) => b.onclick = async () => {
    const fix = b.dataset.pyfix;
    if (fix === 'edit-env') { d.close(); return editRunEnv(id); }
    if (fix === 'create-env') {
      try { const r = await api('/api/run/python/setup', { method: 'POST', body: { ws: p.wsId, id, action: fix } }); toast(`${r.file} created from ${r.from}. Fill in its values.`); }
      catch (err) { return errorBox('Could not create the .env file', err.message); }
      d.close();
      await pythonSetup(id, { beforeStart });
      return;
    }
    const what = fix === 'create-venv' ? 'create a virtual environment in .venv'
      : fix === 'install-deps' ? `install the packages listed in ${c.deps?.source || 'the project'}${c.deps?.manager && c.deps.manager !== 'pip' ? ` with ${c.deps.manager}` : ''}`
        : `create .venv and install the packages listed in ${c.deps?.source || 'the project'}`;
    const go = await choose('Set up Python?', `This will ${what}. Packages are downloaded from the package index. The output is shown in the log.`, [{ label: 'Cancel', value: false }, { label: 'Run it', value: true, primary: true }]);
    if (!go) return;
    try {
      openRunLog(id);
      const r = await api('/api/run/python/setup', { method: 'POST', body: { ws: p.wsId, id, action: fix } });
      runState.statuses[id] = r.status;
      d.close();
      renderRun();
      updateRunIndicator();
      toast(`Running: ${r.steps.join(' → ')}. Open Python setup again when it has finished.`, 6000);
    } catch (err) { errorBox('Could not run the setup', err.message); }
  });
}

// Small "▶ N running" chip in the top bar, so you always know something is still running.
async function updateRunIndicator(fetchNow = false) {
  if (fetchNow) {
    try {
      const list = (await api('/api/run/status', { silent: true })).statuses;
      // The server's list is the truth: forget projects it no longer knows (it was restarted).
      const known = new Set(list.map((s) => s.id));
      for (const [id, s] of Object.entries(runState.statuses)) if (!known.has(id) && isActive(s.status)) delete runState.statuses[id];
      for (const s of list) runState.statuses[s.id] = s;
    } catch {}
  }
  const n = Object.values(runState.statuses).filter((s) => isActive(s.status)).length;
  let chip = document.getElementById('runInd');
  if (!chip) {
    chip = document.createElement('button');
    chip.id = 'runInd';
    chip.className = 'run-ind hidden';
    chip.title = 'Projects running from the Run tab';
    chip.onclick = () => document.querySelector('#viewSeg [data-view="run"]').click();
    $('#busyInd').after(chip);
  }
  chip.classList.toggle('hidden', !n);
  chip.innerHTML = `<span class="run-dot"></span>${n} running`;
}
setInterval(() => updateRunIndicator(true), 15000);
setTimeout(() => updateRunIndicator(true), 1500);

document.addEventListener('click', (e) => {
  if (!e.target.closest('#runview')) return;
  const t = e.target.closest('[data-runstart],[data-runstop],[data-runrestart],[data-rundebug],[data-runconfig],[data-runenv],[data-runpy],[data-runsel]');
  if (!t) return;
  if (t.dataset.rundebug) runDebug(t.dataset.rundebug);
  else if (t.dataset.runstart) runStart(t.dataset.runstart);
  else if (t.dataset.runstop) runStop(t.dataset.runstop);
  else if (t.dataset.runrestart) runRestart(t.dataset.runrestart);
  else if (t.dataset.runconfig) editRunConfig(t.dataset.runconfig);
  else if (t.dataset.runenv) editRunEnv(t.dataset.runenv);
  else if (t.dataset.runpy) pythonSetup(t.dataset.runpy);
  else if (t.dataset.runsel && !e.target.closest('a,button')) openRunLog(t.dataset.runsel);
});
document.addEventListener('keydown', (e) => {
  if ((e.key !== 'Enter' && e.key !== ' ') || !e.target.matches?.('#runview [data-runsel]')) return;
  e.preventDefault();
  openRunLog(e.target.dataset.runsel);
});
