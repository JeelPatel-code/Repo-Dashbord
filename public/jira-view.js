'use strict';
/* Jira tab — renders a Jira dashboard's gadgets (pie / stats / issue lists) from live Jira data. */

const jira = {
  status: null,                       // { configured, site, email, dashboards }
  tab: store.get('jiraTab', null),    // dashboard id or 'mine'
  mine: store.get('jiraMine', true),  // true → gadgets only count issues assigned to me
  data: {},                           // tab -> loaded payload
  busy: {},                           // tab -> true while it is loading
  errors: {},                         // tab -> why it could not load
  seq: {},                            // tab -> number of the newest request
  editing: false,                     // the connect form is open
  issueKey: null,
  issue: null,
  issueLoading: false,
  issueError: '',
  issueSeq: 0,
};
const PIE_COLORS = ['#4f6bed', '#e0a948', '#2f9e6e', '#d9534f', '#8e6bd8', '#1aa3b8', '#e07b39', '#c2457a', '#6f8f2f', '#7a8699', '#3b82c4', '#b5893a'];

async function jiraEnter(force = false) {
  const el = $('#jira');
  jira.editing = false;
  if (!jira.status || force) {
    try { jira.status = await api('/api/jira/status'); } catch (e) { el.innerHTML = `<div class="state-box bad"><b>Could not check the Jira connection</b><span>${esc(e.message)}</span></div>`; return; }
  }
  if (!jira.status.configured) return renderJiraConnect();
  if (!jira.tab || (jira.tab !== 'mine' && !jira.status.dashboards.includes(jira.tab))) jira.tab = jira.status.dashboards[0] || 'mine';
  renderJira();
  if (!jira.data[jira.tab] || force) loadJiraTab(force);
}

async function loadJiraTab(force) {
  const tab = jira.tab;
  const mine = jira.mine;
  const seq = (jira.seq[tab] = (jira.seq[tab] || 0) + 1);
  jira.busy[tab] = true;
  delete jira.errors[tab];
  renderJira();
  let data, error;
  try {
    data = tab === 'mine'
      ? await api('/api/jira/mine' + (force ? '?force=1' : ''))
      : await api('/api/jira/dashboard?' + qs({ id: tab, force: force ? '1' : '', mine: mine ? '' : '0' }));
  } catch (e) {
    error = e.message;
  }
  if (seq !== jira.seq[tab]) return; // a newer request for this tab is running
  delete jira.busy[tab];
  if (tab !== 'mine' && mine !== jira.mine) return; // the scope was switched meanwhile
  if (error) jira.errors[tab] = error;
  else jira.data[tab] = data;
  if (jira.tab === tab) renderJira();
}

function renderJiraConnect(msg = '') {
  jira.editing = true; // a dashboard that finishes loading must not replace the form while you type
  $('#jira').innerHTML = `<div class="jira-connect">
    <h2>Connect to Jira</h2>
    <p class="muted">The dashboard will read live data from your Jira account. Your token is saved only on this computer in <span class="mono">secrets.json</span> and is never sent back to the browser.</p>
    <div class="field"><span class="label">Jira site</span><input class="input mono" id="jSite" value="${esc(jira.status?.site || 'https://brainpayrolljira.atlassian.net')}" /></div>
    <div class="field"><span class="label">Email (Jira login)</span><input class="input" id="jEmail" value="${esc(jira.status?.email || '')}" placeholder="you@company.com" autocomplete="username" /></div>
    <div class="field"><span class="label">API token</span><input class="input mono" id="jToken" type="password" autocomplete="off" placeholder="${jira.status?.configured ? '(saved — type a new one to replace it)' : 'paste token'}" />
      <span class="muted small">Create a token: <a href="https://id.atlassian.com/manage-profile/security/api-tokens" target="_blank" rel="noopener">id.atlassian.com → Security → API tokens</a> → “Create API token”.</span></div>
    ${msg ? `<div class="err-box">${esc(msg)}</div>` : ''}
    <div class="modal-actions">${jira.status?.configured ? '<button class="btn" id="jCancel">Cancel</button>' : ''}<button class="btn primary" id="jConnect">Connect</button></div>
  </div>`;
  if ($('#jCancel')) $('#jCancel').onclick = () => jiraEnter();
  $('#jConnect').onclick = async () => {
    $('#jConnect').disabled = true;
    $('#jConnect').textContent = 'Checking…';
    try {
      const r = await api('/api/jira/connect', { method: 'POST', body: { site: $('#jSite').value, email: $('#jEmail').value, token: $('#jToken').value } });
      toast(`Jira connected as ${r.user}`);
      await loadConfig();
      jiraEnter(true);
    } catch (e) {
      renderJiraConnect(e.message);
    }
  };
}

function renderJira() {
  if (state.view !== 'jira' || jira.editing || !jira.status?.configured) return;
  const st = jira.status;
  const d = jira.data[jira.tab];
  const loading = !!jira.busy[jira.tab];
  const error = jira.errors[jira.tab];
  const tabs = [
    ...st.dashboards.map((id) => ({ id, label: jira.data[id]?.name || `Dashboard ${id}` })),
    { id: 'mine', label: 'My open issues' },
  ];
  // Scope is always visible: on a dashboard it is a choice; "My open issues" is always your own issues.
  const scope = jira.tab !== 'mine'
    ? `<div class="scope" role="group" aria-label="Issue scope"><span class="label">Scope</span>
        <div class="seg sm"><button id="jMineOn" class="${jira.mine ? 'active' : ''}" aria-pressed="${jira.mine}" title="Every gadget only counts issues assigned to you">Only my issues</button><button id="jMineOff" class="${jira.mine ? '' : 'active'}" aria-pressed="${!jira.mine}" title="Every gadget counts the whole team">Whole team</button></div></div>`
    : '<div class="scope"><span class="label">Scope</span><span class="muted small">Assigned to you, unresolved</span></div>';
  const head = `<div class="view-head jira-head">
    <div class="tabs-line" role="tablist">${tabs.map((t) => `<button role="tab" aria-selected="${t.id === jira.tab}" data-jtab="${esc(t.id)}" class="${t.id === jira.tab ? 'active' : ''}">${esc(t.label)}</button>`).join('')}
      <button class="icon-btn" id="jAddDash" title="Add another Jira dashboard" aria-label="Add a Jira dashboard">＋</button></div>
    <span class="spacer"></span>
    ${scope}
    <button class="btn sm" id="jOpen" title="Read any ticket here by its key">⌕ Open ticket</button>
    ${d?.loadedAt ? `<span class="muted small">Loaded ${new Date(d.loadedAt).toLocaleTimeString()}</span>` : ''}
    ${d?.url ? `<a class="btn sm" href="${esc(d.url)}" target="_blank" rel="noopener">Open in Jira ↗</a>` : ''}
    <button class="btn sm ${loading ? 'is-busy' : ''}" id="jRefresh">${loading ? 'Loading…' : '⟳ Refresh'}</button>
    <button class="icon-btn" id="jMenu" title="Account, token, remove dashboard" aria-label="Jira account menu">⋯</button>
  </div>`;
  let body = '';
  if (error) body = `<div class="state-box bad"><b>Could not load ${jira.tab === 'mine' ? 'your issues' : 'this dashboard'}</b><span>${esc(error)}</span></div>`;
  else if (!d) body = loading ? jiraLoading('Reading your Jira workspace', 'Fetching issues and dashboard gadgets') : '';
  else if (jira.tab === 'mine') body = renderMine(d);
  else body = renderDashboard(d);
  redrawKeepingPanel($('#jira'), head + body + renderJiraIssuePanel());
  $('#jOpen').onclick = async () => {
    const key = (await ask('Open a ticket', 'Ticket key or Jira link:'))?.match(/[A-Z][A-Z0-9_]*-\d+/i)?.[0];
    if (key) openJiraIssue(key.toUpperCase());
  };

  $('#jRefresh').onclick = () => loadJiraTab(true);
  const setMine = (on) => {
    if (jira.mine === on) return;
    jira.mine = on;
    store.set('jiraMine', jira.mine);
    for (const k of Object.keys(jira.data)) if (k !== 'mine') delete jira.data[k];
    loadJiraTab(false);
  };
  if ($('#jMineOn')) { $('#jMineOn').onclick = () => setMine(true); $('#jMineOff').onclick = () => setMine(false); }
  $('#jAddDash').onclick = addDashboard;
  $('#jMenu').onclick = (e) => showMenu(e.currentTarget, [
    { label: `Connected: ${st.email}`, onClick: () => {} },
    { label: '🔑 Change token / account', onClick: () => renderJiraConnect() },
    ...(jira.tab !== 'mine' ? [{ label: '✕ Remove this dashboard tab', onClick: () => removeDashboard(jira.tab) }] : []),
    '-',
    { label: '⏏ Disconnect Jira', onClick: disconnectJira },
  ]);
}

function renderDashboard(d) {
  const cols = Array.from({ length: d.columns }, () => []);
  for (const g of d.gadgets) cols[Math.min(g.column, d.columns - 1)].push(g);
  const unavailable = d.gadgets.filter((g) => g.error).length;
  return `<div class="jira-title"><h2>${esc(d.name)}</h2><span class="muted">${esc(d.owner)}</span>
      <span class="chip ${d.mine ? 'ok' : 'warn'}">${d.mine ? 'Counting only issues assigned to you' : 'Counting the whole team'}</span>
      ${unavailable ? `<span class="chip bad">${unavailable} gadget${unavailable === 1 ? '' : 's'} unavailable</span>` : ''}</div>
    <div class="jira-grid" style="--jcols:${d.columns}">${cols.map((list) => `<div class="jira-col">${list.map(renderGadget).join('')}</div>`).join('')}</div>`;
}

function gadgetHead(g, extra = '') {
  const site = jira.status.site;
  return `<div class="gadget-head">
    <div><div class="gadget-title">${esc(g.title)}</div>
    ${g.source ? `<div class="muted small">${g.link ? `<a href="${esc(site + g.link)}" target="_blank" rel="noopener">${esc(g.source)}</a>` : esc(g.source)}${g.statLabel ? ` · by ${esc(g.statLabel)}` : ''}</div>` : ''}</div>
    ${extra}
  </div>`;
}

// "No issues" (the filter ran and matched nothing) must look different from "the filter could not be read".
// The reason for an unavailable filter is the server's own message — we do not guess which cause applies.
function gadgetEmpty(g) {
  const scoped = jira.mine && jira.tab !== 'mine';
  return `<div class="state-box ok"><b>✓ No issues</b><span>The filter ran and matched nothing${scoped ? ' assigned to you. Switch Scope to “Whole team” to see everyone’s issues' : ''}.</span></div>`;
}
function renderGadget(g) {
  if (g.error) {
    return `<section class="gadget unavailable">${gadgetHead(g, '<span class="flag bad">unavailable</span>')}
      <div class="state-box bad"><b>⚠ Filter unavailable</b><span>${esc(g.error)}</span>
      ${g.kind !== 'unsupported' ? '<span class="muted small">This is not the same as “no issues”: the dashboard could not read this gadget’s data.</span>' : ''}</div></section>`;
  }
  const total = `<span class="gadget-total" title="Total issues">${g.total}${g.truncated ? '+' : ''}</span>`;
  if (!g.total && !(g.issues || []).length) return `<section class="gadget">${gadgetHead(g, total)}${gadgetEmpty(g)}</section>`;
  // A chart with a single slice explains nothing — show it as a table row instead.
  if (g.kind === 'pie' && (g.groups || []).length > 1) return `<section class="gadget">${gadgetHead(g, total)}${renderPie(g)}</section>`;
  if (g.kind === 'pie' || g.kind === 'stats') return `<section class="gadget">${gadgetHead(g, total)}${renderStats({ ...g, statLabel: g.statLabel || 'Group' })}</section>`;
  const list = g.issues; // keep the filter's own order (it may sort by priority)
  return `<section class="gadget">${gadgetHead(g, total)}${renderIssueTable(list.slice(0, g.pageSize || 10))}
    ${g.issues.length > (g.pageSize || 10) ? `<button class="link gadget-more" data-jall="${g.id}">Show all ${g.issues.length} →</button>` : ''}</section>`;
}

function renderPie(g) {
  const total = g.groups.reduce((n, x) => n + x.count, 0) || 1;
  const R = 70, r = 42, C = 90;
  let angle = -Math.PI / 2;
  const arcs = g.groups.map((grp, i) => {
    const frac = grp.count / total;
    const color = PIE_COLORS[i % PIE_COLORS.length];
    if (frac >= 0.9999) return `<circle cx="${C}" cy="${C}" r="${(R + r) / 2}" fill="none" stroke="${color}" stroke-width="${R - r}" data-jgroup="${g.id}|${i}"><title>${esc(grp.name)}: ${grp.count}</title></circle>`;
    const a0 = angle, a1 = angle + frac * Math.PI * 2;
    angle = a1;
    const large = a1 - a0 > Math.PI ? 1 : 0;
    const p = (rad, a) => `${(C + rad * Math.cos(a)).toFixed(2)} ${(C + rad * Math.sin(a)).toFixed(2)}`;
    return `<path d="M ${p(R, a0)} A ${R} ${R} 0 ${large} 1 ${p(R, a1)} L ${p(r, a1)} A ${r} ${r} 0 ${large} 0 ${p(r, a0)} Z" fill="${color}" data-jgroup="${g.id}|${i}"><title>${esc(grp.name)}: ${grp.count} (${Math.round(frac * 100)}%)</title></path>`;
  }).join('');
  return `<div class="pie-wrap">
    <svg viewBox="0 0 180 180" class="pie" role="img" aria-label="${esc(g.title)}">${arcs}
      <text x="${C}" y="${C - 2}" text-anchor="middle" class="pie-num">${g.total}</text>
      <text x="${C}" y="${C + 14}" text-anchor="middle" class="pie-lbl">issues</text></svg>
    <div class="legend">${g.groups.map((grp, i) => `<div class="leg-row" data-jgroup="${g.id}|${i}">
      <span class="sw" style="background:${PIE_COLORS[i % PIE_COLORS.length]}"></span><span class="leg-name">${esc(grp.name)}</span>
      <span class="leg-n">${grp.count}</span><span class="muted small">${Math.round((grp.count / total) * 100)}%</span></div>`).join('')}</div>
  </div>`;
}

function renderStats(g) {
  const max = Math.max(1, ...g.groups.map((x) => x.count));
  const total = g.total || 1;
  return `<table class="stats"><thead><tr><th>${esc(g.statLabel)}</th><th>Count</th><th></th><th>%</th></tr></thead><tbody>
    ${g.groups.map((grp, i) => `<tr data-jgroup="${g.id}|${i}"><td>${esc(grp.name)}</td><td class="num">${grp.count}</td>
      <td class="barcell"><span class="bar" style="width:${Math.max(2, (grp.count / max) * 100)}%"></span></td>
      <td class="num muted">${Math.round((grp.count / total) * 100)}%</td></tr>`).join('')}
    <tr class="total-row"><td>Total</td><td class="num">${g.total}</td><td></td><td></td></tr>
  </tbody></table>`;
}

// Branches in the visible folders whose name contains the issue key.
function branchesFor(key) {
  const out = [];
  const re = new RegExp(`(^|[^A-Z0-9])${key}([^0-9]|$)`, 'i');
  for (const w of visibleWs()) {
    const st = state.status[w.id];
    if (!st || st.error || st.missing) continue;
    if (st.root?.branch && re.test(st.root.branch)) out.push({ ws: w.id, repo: '', branch: st.root.branch });
    for (const s of st.submodules) if (s.branch && re.test(s.branch)) out.push({ ws: w.id, repo: s.path, branch: s.branch });
  }
  return out;
}

function renderIssueTable(issues) {
  if (!issues.length) return '<div class="state-box ok"><b>✓ No issues</b><span>Nothing matches.</span></div>';
  const site = jira.status.site;
  const showAssignee = !(jira.mine || jira.tab === 'mine');
  return `<table class="issues"><tbody>${issues.map((i) => {
    const br = branchesFor(i.key);
    return `<tr>
      <td class="it">${i.typeIcon ? `<img class="type-ico" src="/api/jira/icon?${esc(qs({ url: i.typeIcon }))}" alt="${esc(i.type)}" title="${esc(i.type)}" width="16" height="16" />` : ''}</td>
      <td class="ik"><button class="issue-open" data-jissue="${esc(i.key)}" title="Read ${esc(i.key)} here">${esc(i.key)}</button></td>
      <td class="is"><button class="issue-summary" data-jissue="${esc(i.key)}">${esc(i.summary)}</button>
        ${br.length ? `<div class="ibr">${br.map((b) => `<span class="chip branch clickable" data-jump="${esc(b.ws)}|${esc(b.repo)}" title="${esc(b.branch)}">⎇ ${esc(repoLabel(b.ws, b.repo))}</span>`).join('')}</div>` : ''}</td>
      <td><span class="stat-chip ${esc(i.statusCat)}">${esc(i.status)}</span></td>
      ${showAssignee ? `<td class="ia muted">${esc(i.assignee || 'Unassigned')}</td>` : ''}
      <td class="iact"><button class="fa" data-jbranch="${esc(i.key)}" data-jsum="${esc(i.summary)}" title="Create or switch to a branch for this ticket">⎇</button></td>
    </tr>`;
  }).join('')}</tbody></table>`;
}

function renderMine(d) {
  const groups = {};
  for (const i of d.issues) (groups[i.status] ||= { cat: i.statusCat, list: [] }).list.push(i);
  // Work you can act on first: In progress-type statuses, then To do-type, then the rest (Jira's own order inside).
  const CAT = { indeterminate: 0, new: 1 };
  const ordered = Object.entries(groups).sort((a, b) => (CAT[a[1].cat] ?? 2) - (CAT[b[1].cat] ?? 2));
  const CAT_LABEL = { indeterminate: 'In progress', new: 'To do' };
  return `<div class="jira-title"><h2>My open issues</h2><span class="muted">${d.issues.length} issue(s)</span><span class="muted small mono" title="JQL">${esc(d.jql)}</span></div>
    ${d.issues.length ? `<div class="mine">${ordered.map(([s, g]) => `<section class="gadget"><div class="gadget-head"><div><div class="gadget-title">${esc(s)}</div>${CAT_LABEL[g.cat] ? `<div class="muted small">${CAT_LABEL[g.cat]}</div>` : ''}</div><span class="gadget-total">${g.list.length}</span></div>${renderIssueTable(g.list)}</section>`).join('')}</div>`
      : '<div class="state-box ok"><b>✓ No open issues</b><span>Nothing unresolved is assigned to you.</span></div>'}`;
}

function jiraLoading(title, subtitle) {
  return `<div class="workspace-loading" role="status" aria-live="polite"><div class="load-orbit"><span></span><span></span><span></span></div><div><b>${esc(title)}</b><p>${esc(subtitle)}</p></div><div class="load-lines"><i></i><i></i><i></i></div></div>`;
}

// Jira Cloud uses Atlassian Document Format. Render it ourselves (never Jira-provided HTML);
// unknown nodes still show their text.
let adfFiles = []; // attachments of the open ticket, to show pictures placed inside the text
const isPicture = (a) => /^image\/(png|jpe?g|gif|webp)$/i.test(a.type);
const attachmentHtml = (a) => (isPicture(a)
  ? `<button class="att-thumb" data-jimage="${esc(a.id)}" title="${esc(a.name)} — click to enlarge"><img src="/api/jira/attachment/${esc(a.id)}" alt="${esc(a.name)}" loading="lazy" /></button>`
  : `<a class="att-file" href="/api/jira/attachment/${esc(a.id)}" download="${esc(a.name)}">▤ ${esc(a.name)} <span class="muted">${Math.round((a.size || 0) / 1024)} KB</span></a>`);
const webLink = (url, label) => (/^https?:\/\//i.test(url || '') ? `<a href="${esc(url)}" target="_blank" rel="noopener">${label || esc(url)}</a>` : label || '');
const ADF_TAGS = { bulletList: 'ul', orderedList: 'ol', listItem: 'li', blockquote: 'blockquote', tableRow: 'tr', tableHeader: 'th', tableCell: 'td' };
function jiraAdf(node) {
  if (!node) return '<span class="muted">No description provided.</span>';
  if (typeof node === 'string') return esc(node).replace(/\n/g, '<br>');
  if (Array.isArray(node)) return node.map(jiraAdf).join('');
  if (node.type === 'text') {
    let out = esc(node.text || '');
    for (const mark of node.marks || []) {
      if (mark.type === 'strong') out = `<strong>${out}</strong>`;
      if (mark.type === 'em') out = `<em>${out}</em>`;
      if (mark.type === 'code') out = `<code>${out}</code>`;
      if (mark.type === 'strike') out = `<s>${out}</s>`;
      if (mark.type === 'underline') out = `<u>${out}</u>`;
      if (mark.type === 'link') out = webLink(mark.attrs?.href, out);
    }
    return out;
  }
  const children = jiraAdf(node.content || []);
  if (node.type === 'paragraph') return `<p>${children || '<br>'}</p>`;
  if (node.type === 'heading') return `<h${Math.min(5, Math.max(3, Number(node.attrs?.level || 3)))}>${children}</h${Math.min(5, Math.max(3, Number(node.attrs?.level || 3))) }>`;
  if (ADF_TAGS[node.type]) return `<${ADF_TAGS[node.type]}>${children}</${ADF_TAGS[node.type]}>`;
  if (node.type === 'table') return `<div class="adf-table"><table>${children}</table></div>`;
  if (node.type === 'codeBlock') return `<pre><code>${children}</code></pre>`;
  if (node.type === 'panel') return `<div class="adf-panel">${children}</div>`;
  if (node.type === 'expand' || node.type === 'nestedExpand') return `<details open><summary>${esc(node.attrs?.title || 'Details')}</summary>${children}</details>`;
  if (node.type === 'inlineCard' || node.type === 'blockCard' || node.type === 'embedCard') return webLink(node.attrs?.url);
  if (node.type === 'media') {
    const file = adfFiles.find((a) => a.name === node.attrs?.alt);
    return file ? attachmentHtml(file) : '<span class="muted">▤ picture or file — see Attachments below</span>';
  }
  if (node.type === 'taskItem') return `<div>${node.attrs?.state === 'DONE' ? '☑' : '☐'} ${children}</div>`;
  if (node.type === 'decisionItem') return `<div>◆ ${children}</div>`;
  if (node.type === 'status') return `<span class="chip">${esc(node.attrs?.text || '')}</span>`;
  if (node.type === 'emoji') return esc(node.attrs?.text || node.attrs?.shortName || '');
  if (node.type === 'date') return esc(new Date(Number(node.attrs?.timestamp)).toLocaleDateString());
  if (node.type === 'hardBreak') return '<br>';
  if (node.type === 'rule') return '<hr>';
  if (node.type === 'mention') return `<span class="adf-mention">${esc(node.attrs?.text || '@user')}</span>`;
  return children;
}

function renderJiraIssuePanel() {
  if (!jira.issueKey) return '';
  const i = jira.issue?.key === jira.issueKey ? jira.issue : null;
  adfFiles = i?.attachments || [];
  const meta = (label, value) => `<div><span>${label}</span><b>${esc(value || '—')}</b></div>`;
  return `<div class="issue-scrim" data-jclose></div><aside class="issue-panel" role="dialog" aria-label="Jira issue ${esc(jira.issueKey)}" aria-modal="true">
    <div class="issue-panel-head"><div><span class="eyebrow">JIRA ISSUE</span><div class="issue-key">${esc(jira.issueKey)}</div></div><div class="row"><button class="btn sm" data-jreload title="Refresh issue">⟳ Refresh</button><button class="icon-btn" data-jclose aria-label="Close issue">✕</button></div></div>
    <div class="issue-panel-scroll">${jira.issueError ? `<div class="state-box bad"><b>Could not read issue</b><span>${esc(jira.issueError)}</span></div>` : jira.issueLoading && !i ? jiraLoading('Opening issue', 'Reading details and comments') : i ? `
      <h2>${esc(i.summary)}</h2><div class="issue-identity"><span class="stat-chip ${esc(i.statusCat)}">${esc(i.status)}</span><span>${esc(i.type)}</span><span>${esc(i.project)}</span></div>
      <div class="issue-section"><h3>Description</h3><div class="adf-content">${jiraAdf(i.description)}</div></div>
      <div class="issue-metadata">${meta('Assignee',i.assignee)}${meta('Reporter',i.reporter)}${meta('Priority',i.priority)}${meta('Due date',i.due)}${meta('Updated',i.updated ? new Date(i.updated).toLocaleString() : '')}${meta('Created',i.created ? new Date(i.created).toLocaleString() : '')}</div>
      ${i.labels.length || i.components.length || i.versions.length ? `<div class="issue-section issue-taxonomy">${i.labels.length ? meta('Labels',i.labels.join(', ')) : ''}${i.components.length ? meta('Components',i.components.join(', ')) : ''}${i.versions.length ? meta('Fix versions',i.versions.join(', ')) : ''}</div>` : ''}
      ${i.parent || i.subtasks.length ? `<div class="issue-section"><h3>Related issues</h3>${i.parent ? `<button class="related-issue" data-jissue="${esc(i.parent.key)}">↑ ${esc(i.parent.key)} ${esc(i.parent.summary)}</button>` : ''}${i.subtasks.map(s => `<button class="related-issue" data-jissue="${esc(s.key)}">${esc(s.key)} · ${esc(s.summary)} <span>${esc(s.status)}</span></button>`).join('')}</div>` : ''}
      ${i.attachments.length ? `<div class="issue-section"><h3>Attachments <span>${i.attachments.length}</span></h3><div class="attachment-list">${i.attachments.map(attachmentHtml).join('')}</div></div>` : ''}
      <div class="issue-section"><h3>Activity <span>${i.commentTotal || i.comments.length} comments${i.commentTotal > i.comments.length ? ` · latest ${i.comments.length} shown` : ''}</span></h3>
        <div class="issue-comments">${i.comments.length ? i.comments.map(c => `<article class="issue-comment"><div><b>${esc(c.author)}</b><time>${esc(c.created ? new Date(c.created).toLocaleString() : '')}</time></div><div class="adf-content">${jiraAdf(c.body)}</div></article>`).join('') : '<p class="muted">No comments yet.</p>'}</div>
        <label class="label" for="jComment">Add a comment</label><textarea class="input" id="jComment" rows="4" placeholder="Write a comment for this issue…"></textarea><div class="issue-comment-actions"><span class="muted small">Posted to Jira as your connected account</span><button class="btn primary" id="jPostComment">Post comment</button></div>
      </div>
      <div class="issue-section"><h3>Change status</h3><div class="issue-transitions">${i.transitions.length ? i.transitions.map(t => `<button class="btn sm" data-jtransition="${esc(t.id)}" ${t.needsFields.length ? 'disabled' : ''} title="${t.needsFields.length ? esc('Requires fields: '+t.needsFields.join(', ')) : 'Move to '+esc(t.to)}">${esc(t.name)} → ${esc(t.to)}</button>`).join('') : '<span class="muted">No status changes available for this account.</span>'}</div></div>
    ` : ''}</div>
    <div class="issue-panel-foot"><span>Updated directly from Jira</span><a class="btn sm" href="${esc(jira.status.site)}/browse/${esc(jira.issueKey)}" target="_blank" rel="noopener">Open in Jira ↗</a></div>
  </aside>`;
}

async function openJiraIssue(key, force = false) {
  if (!/^[A-Z][A-Z0-9_]*-\d+$/i.test(key)) return;
  if (jira.issueKey !== key) jira.issue = null;
  jira.issueKey = key;
  jira.issueError = '';
  jira.issueLoading = true;
  const seq = ++jira.issueSeq;
  renderJira();
  try { const issue = await api(`/api/jira/issue/${encodeURIComponent(key)}`); if (seq === jira.issueSeq) jira.issue = issue; }
  catch (e) { if (seq === jira.issueSeq) jira.issueError = e.message; }
  if (seq === jira.issueSeq) { jira.issueLoading = false; renderJira(); }
}

function showGroupIssues(gadgetId, idx) {
  const d = jira.data[jira.tab];
  const g = d?.gadgets?.find((x) => String(x.id) === String(gadgetId));
  if (!g) return;
  const grp = idx == null ? null : g.groups[idx];
  const keys = grp ? new Set(grp.keys) : null;
  const issues = keys ? g.issues.filter((i) => keys.has(i.key)) : g.issues;
  modal(`<h3>${esc(grp ? `${grp.name} — ${g.title}` : g.title)} <span class="muted">(${issues.length})</span></h3>
    <div class="issues-modal">${renderIssueTable(issues)}</div>
    <div class="modal-actions">
      ${g.jql ? `<a class="btn" target="_blank" rel="noopener" href="${esc(jira.status.site)}/issues/?jql=${encodeURIComponent(g.jql)}">Open in Jira ↗</a>` : ''}
      <button class="btn primary" id="jgClose">Close</button></div>`, 'wide');
  $('#jgClose').onclick = closeModal;
}

// Every link to a ticket of your Jira site (branch chips, factory, text inside tickets) opens here.
// Ctrl+click and the "Open in Jira ↗" buttons still go to Jira.
document.addEventListener('click', async (e) => {
  const a = e.target.closest('a[href]');
  if (!a || e.ctrlKey || e.metaKey || e.shiftKey || a.classList.contains('btn')) return;
  const m = a.href.match(/^https:\/\/([a-z0-9-]+\.atlassian\.net)\/browse\/([A-Z][A-Z0-9_]*-\d+)(?:[?#]|$)/i);
  if (!m) return;
  e.preventDefault();
  jira.status ||= await api('/api/jira/status').catch(() => null);
  if (!jira.status?.configured || new URL(jira.status.site).host !== m[1].toLowerCase()) return window.open(a.href, '_blank', 'noopener');
  closeModal();
  if (state.view !== 'jira') document.querySelector('#viewSeg [data-view="jira"]').click();
  openJiraIssue(m[2].toUpperCase());
});

// An icon that cannot be loaded is replaced by the first letter of the issue type, not a broken picture.
document.addEventListener('error', (e) => {
  const img = e.target;
  if (!img.classList?.contains('type-ico')) return;
  const s = document.createElement('span');
  s.className = 'type-letter';
  s.title = img.alt;
  s.textContent = (img.alt || '•').slice(0, 1);
  img.replaceWith(s);
}, true);

async function startTicketBranch(key, summary) {
  const slug = summary.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').split('-').slice(0, 4).join('-');
  // Opened straight on the Jira tab, a folder may not have been scanned yet.
  const unread = visibleWs().filter((w) => !state.status[w.id]);
  if (unread.length) { toast('Reading the folders first…'); await Promise.all(unread.map((w) => refreshWs(w.id))); }
  const targets = visibleWs().flatMap((w) => clonedTargets(w.id, false));
  showBulk(targets, `Branch for ${key}`, { branch: slug ? `${key}-${slug}` : key, create: true, uncheckAll: true });
}

async function addDashboard() {
  const v = await ask('Add a Jira dashboard', 'Paste the Jira dashboard link or ID:', 'https://brainpayrolljira.atlassian.net/jira/dashboards/');
  const id = v && v.match(/(\d+)\s*\/?\s*$/)?.[1];
  if (!id) return;
  const r = await api('/api/jira/dashboards', { method: 'POST', body: { dashboards: [...jira.status.dashboards, id] } });
  jira.status.dashboards = r.dashboards;
  jira.tab = id;
  store.set('jiraTab', id);
  jiraEnter();
}
async function removeDashboard(id) {
  const r = await api('/api/jira/dashboards', { method: 'POST', body: { dashboards: jira.status.dashboards.filter((x) => x !== id) } });
  jira.status.dashboards = r.dashboards;
  delete jira.data[id];
  jira.tab = null;
  jiraEnter();
}
async function disconnectJira() {
  if (!(await choose('Disconnect Jira?', 'The saved API token will be removed from this computer.', [{ label: 'Cancel', value: false }, { label: 'Disconnect', value: true, primary: true }]))) return;
  await api('/api/jira/disconnect', { method: 'POST' });
  jira.data = {};
  jiraEnter(true);
}

document.addEventListener('click', (e) => {
  if (!e.target.closest('#jira, #modal')) return;
  const issue = e.target.closest('[data-jissue]');
  if (issue) { if (e.target.closest('#modal')) closeModal(); return openJiraIssue(issue.dataset.jissue); }
  if (e.target.closest('[data-jclose]')) { jira.issueKey = null; jira.issue = null; jira.issueSeq++; renderJira(); return; }
  if (e.target.closest('[data-jreload]')) return openJiraIssue(jira.issueKey, true);
  const image = e.target.closest('[data-jimage]');
  if (image) {
    const d = dialog(`<img class="att-full" src="/api/jira/attachment/${esc(image.dataset.jimage)}" alt="" /><div class="modal-actions"><button class="btn primary">Close</button></div>`, 'image');
    d.querySelector('button').onclick = d.close;
    return;
  }
  if (e.target.closest('#jPostComment')) {
    const text = $('#jComment')?.value.trim();
    if (!text) { toast('Write a comment first.'); return; }
    const btn = $('#jPostComment'); btn.disabled = true; btn.textContent = 'Posting…';
    const key = jira.issueKey;
    api(`/api/jira/issue/${encodeURIComponent(key)}/comment`, { method: 'POST', body: { text } })
      .then(() => { toast('Comment posted'); if (jira.issueKey !== key) return; if ($('#jComment')) $('#jComment').value = ''; openJiraIssue(key, true); })
      .catch(err => { btn.disabled = false; btn.textContent = 'Post comment'; errorBox('Could not post comment', err.message); });
    return;
  }
  const transition = e.target.closest('[data-jtransition]');
  if (transition) {
    const key = jira.issueKey, id = transition.dataset.jtransition;
    transition.disabled = true;
    api(`/api/jira/issue/${encodeURIComponent(key)}/transition`, { method: 'POST', body: { id } })
      .then(() => { toast('Issue status updated'); if (jira.issueKey === key) openJiraIssue(key, true); loadJiraTab(true); })
      .catch(err => { transition.disabled = false; errorBox('Could not change status', err.message); });
    return;
  }
  const t = e.target.closest('[data-jtab]');
  if (t) {
    jira.tab = t.dataset.jtab;
    store.set('jiraTab', jira.tab);
    renderJira();
    if (!jira.data[jira.tab]) loadJiraTab(false);
    return;
  }
  const grp = e.target.closest('[data-jgroup]');
  if (grp) {
    const [gid, idx] = grp.dataset.jgroup.split('|');
    return showGroupIssues(gid, +idx);
  }
  const all = e.target.closest('[data-jall]');
  if (all) return showGroupIssues(all.dataset.jall, null);
  const jb = e.target.closest('[data-jbranch]');
  if (jb) { closeModal(); return startTicketBranch(jb.dataset.jbranch, jb.dataset.jsum); }
});
