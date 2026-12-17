'use strict';
/* GitLab: MR chip on every feature-branch card, "Create MR" with the detected base as target, and a GitLab tab. */

const gitlabState = {
  status: null,            // { configured, base, user }
  mrs: {},                 // wsId -> { repoPath: { project, branch, mr|null, error } }
  mine: null,
  tab: store.get('gitlabTab', 'authored'),
  loading: false,
  error: null,
  selectedMr: null,
  detail: null,
  detailError: '',
  detailLoading: false,
  detailSeq: 0,
};
const PIPE_ICON = { success: '✓', failed: '✗', running: '●', pending: '◌', canceled: '⊘', skipped: '»', manual: '▶', created: '◌' };

async function gitlabInit() {
  try { gitlabState.status = await api('/api/gitlab/status'); } catch { gitlabState.status = { configured: false }; }
}

// MR chips on the cards: GitLab is asked at most once every 3 minutes per folder (force = after an action).
const mrLoading = {};
const mrLoadedAt = {};
async function refreshMrs(wsId, force = false) {
  if (!gitlabState.status?.configured || mrLoading[wsId]) return;
  if (!force && Date.now() - (mrLoadedAt[wsId] || 0) < 180000) return;
  mrLoading[wsId] = true;
  mrLoadedAt[wsId] = Date.now();
  try {
    const r = await api('/api/gitlab/branch-mrs?' + qs({ ws: wsId }), { silent: true });
    const before = JSON.stringify(gitlabState.mrs[wsId] || {});
    gitlabState.mrs[wsId] = r.repos || {};
    // render() waits while a commit message is being typed, so the cursor is not lost.
    if (JSON.stringify(gitlabState.mrs[wsId]) !== before) render();
  } catch {}
  mrLoading[wsId] = false;
}

// Card chip: MR status, pipeline, and a warning when the MR target is not the branch it was created from.
function mrChip(ws, s) {
  if (!gitlabState.status?.configured || !s.branch) return '';
  const info = gitlabState.mrs[ws]?.[s.path];
  if (!info) return '';
  if (info.error) return `<span class="chip bad" title="${esc(info.error)}">GitLab ✗</span>`;
  const mr = info.mr;
  if (!mr || mr.state !== 'opened') {
    const old = mr ? `<a class="chip" href="${esc(mr.url)}" target="_blank" rel="noopener" title="${esc(mr.title)}">!${mr.iid} ${esc(mr.state)}</a>` : '';
    return `${old}<button class="chip clickable mr-new" data-newmr="${esc(ws)}|${esc(s.path)}" title="Create a merge request for this branch">＋ MR</button>`;
  }
  const p = mr.pipeline;
  const pipe = p ? `<span class="pipe ${esc(p.status)}" title="Pipeline: ${esc(p.status)}">${PIPE_ICON[p.status] || '•'}</span>` : '';
  const wrongTarget = s.base && mr.target !== s.base.base;
  return `<a class="chip mr-chip ${mr.draft ? 'draft' : ''}" data-mrchip="${esc(ws)}|${esc(s.path)}" href="${esc(mr.url)}" target="_blank" rel="noopener"
      title="${esc(`${mr.title}\n${mr.source} → ${mr.target}\nStatus: ${mr.mergeStatus}${mr.conflicts ? ' · CONFLICTS' : ''}${p ? '\nPipeline: ' + p.status : ''}`)}">${pipe}MR !${mr.iid} → ${esc(mr.target)}</a>` +
    (mr.conflicts ? '<span class="chip bad" title="GitLab reports merge conflicts">conflict</span>' : '') +
    (wrongTarget ? `<span class="chip bad" title="${esc(`This branch was created from "${s.base.base}", but the MR goes into "${mr.target}". It may be merged into the wrong branch!`)}">⚠ target ≠ ${esc(s.base.base)}</span>` : '');
}

async function createMrDialog(ws, repo) {
  const s = repoStatusOf(ws, repo);
  if (!s?.branch) return;
  const br = await api('/api/branches?' + qs({ ws, repo })).catch(() => ({ remote: [] }));
  const targets = [...new Set(br.remote.map((b) => b.name.replace(/^origin\//, '')))].filter((n) => n !== s.branch);
  const key = (s.branch.match(/[A-Z][A-Z0-9]+-\d+/) || [])[0];
  const subject = s.lastCommit?.subject || '';
  const title = key && !subject.includes(key) ? `${key}: ${subject}` : subject || s.branch;
  const base = s.base?.base || '';
  const d = dialog(`<h3>Merge request — ${esc(repoLabel(ws, repo))}</h3>
    <div class="field"><span class="label">Source → Target</span>
      <div class="row"><span class="chip branch">${esc(s.branch)}</span><span class="muted">→</span>
      <input class="input mono" id="mrTarget" list="mrTargets" value="${esc(base)}" placeholder="qa / uat / master" />
      <datalist id="mrTargets">${targets.slice(0, 500).map((n) => `<option value="${esc(n)}">`).join('')}</datalist></div>
      <span class="small" id="mrTargetHint"></span>
    </div>
    <div class="field"><span class="label">Title</span><input class="input" id="mrTitle" value="${esc(title)}" /></div>
    <div class="field"><span class="label">Description (optional)</span><textarea class="input" id="mrDesc" rows="4"></textarea></div>
    <label class="chk"><input type="checkbox" id="mrDraft" /> Draft MR</label>
    <label class="chk"><input type="checkbox" id="mrRemove" checked /> Delete the source branch after merge</label>
    ${s.ahead ? `<div class="err-box">${s.ahead} commit(s) on this branch are not pushed yet, so they will not be in the MR. Click ⇡ Push first.</div>` : ''}
    <div class="modal-actions"><button class="btn" data-x="cancel">Cancel</button><button class="btn primary" data-x="create">Create MR</button></div>`, 'wide');
  const hint = () => {
    const t = d.querySelector('#mrTarget').value.trim();
    d.querySelector('#mrTargetHint').innerHTML = !base
      ? '<span class="muted">We could not find which branch this one was created from. Please choose the target carefully.</span>'
      : t === base
        ? `<span style="color:var(--add)">✓ This branch was created from “${esc(base)}”${s.base.behind ? ` — but “${esc(base)}” has ${s.base.behind} new commits, so there may be conflicts` : ''}</span>`
        : `<span style="color:var(--del)">⚠ This branch was created from “${esc(base)}”, but you are merging it into “${esc(t)}”. Please check!</span>`;
  };
  d.querySelector('#mrTarget').addEventListener('input', hint);
  hint();
  d.addEventListener('click', async (e) => {
    const x = e.target.closest('[data-x]')?.dataset.x;
    if (x === 'cancel') return d.close();
    if (x !== 'create') return;
    const btn = e.target.closest('button');
    btn.disabled = true;
    btn.textContent = 'Creating…';
    try {
      const r = await api('/api/gitlab/create-mr', { method: 'POST', body: {
        ws, repo, target: d.querySelector('#mrTarget').value.trim(), title: d.querySelector('#mrTitle').value.trim(),
        description: d.querySelector('#mrDesc').value, draft: d.querySelector('#mrDraft').checked, removeSource: d.querySelector('#mrRemove').checked,
      } });
      d.close();
      toast(`MR !${r.mr.iid} created → ${r.mr.target}`, 4000);
      window.open(r.mr.url, '_blank', 'noopener');
      gitlabState.mine = null;
      refreshMrs(ws, true);
    } catch (err) {
      btn.disabled = false;
      btn.textContent = 'Create MR';
      errorBox('Could not create the MR', err.message);
    }
  });
}

// ---------------------------------------------------------------- GitLab tab
async function gitlabEnter(force = false) {
  gitlabState.editing = false;
  if (!gitlabState.status || force) await gitlabInit();
  if (!gitlabState.status.configured) return renderGitlabConnect();
  renderGitlab();
  loadAutomations();
  if (!gitlabState.mine || force) loadMine(force);
}
async function loadMine(force) {
  gitlabState.loading = true;
  gitlabState.error = null;
  renderGitlab();
  try { gitlabState.mine = await api('/api/gitlab/mine' + (force ? '?force=1' : '')); } catch (e) { gitlabState.error = e.message; }
  gitlabState.loading = false;
  renderGitlab();
}

function renderGitlabConnect(msg = '') {
  gitlabState.editing = true; // background refreshes must not replace the form while you type
  const base = gitlabState.status?.base || 'https://gitlab.com';
  $('#gitlab').innerHTML = `<div class="jira-connect">
    <h2>Connect to GitLab</h2>
    <p class="muted">Each feature branch card will show its MR, pipeline and target, and you can create MRs from here. Your token is saved only on this computer in <span class="mono">secrets.json</span> and is never sent back to the browser.</p>
    <div class="field"><span class="label">GitLab URL</span><input class="input mono" id="gBase" value="${esc(base)}" /></div>
    <div class="field"><span class="label">Personal access token</span><input class="input mono" id="gToken" type="password" autocomplete="off" placeholder="${gitlabState.status?.configured ? '(saved — type a new one to replace it)' : 'glpat-…'}" />
      <span class="muted small">Create one: <a id="gTokLink" target="_blank" rel="noopener" href="${esc(base)}/-/user_settings/personal_access_tokens">${esc(base)} → Preferences → Access tokens</a>. Scope: <b>api</b> (needed to create MRs). If you only want to view, <b>read_api</b> is enough.</span>
      ${/^http:/i.test(base) ? '<span class="small" style="color:var(--mod)">Note: this GitLab uses http (not https), so the token is sent unencrypted inside the company network — the same as with git push.</span>' : ''}</div>
    ${msg ? `<div class="err-box">${esc(msg)}</div>` : ''}
    <div class="modal-actions">${gitlabState.status?.configured ? '<button class="btn" id="gCancel">Cancel</button>' : ''}<button class="btn primary" id="gConnect">Connect</button></div>
  </div>`;
  if ($('#gCancel')) $('#gCancel').onclick = () => gitlabEnter();
  $('#gBase').oninput = (e) => { $('#gTokLink').href = e.target.value.replace(/\/+$/, '') + '/-/user_settings/personal_access_tokens'; };
  $('#gConnect').onclick = async () => {
    $('#gConnect').disabled = true;
    $('#gConnect').textContent = 'Checking…';
    try {
      const r = await api('/api/gitlab/connect', { method: 'POST', body: { base: $('#gBase').value, token: $('#gToken').value } });
      toast(`GitLab connected as ${r.user}`);
      gitlabState.mine = null;
      await gitlabEnter(true);
      for (const w of visibleWs()) refreshMrs(w.id, true);
    } catch (e) { renderGitlabConnect(e.message); }
  };
}

function renderGitlab() {
  if (state.view !== 'gitlab' || gitlabState.editing || !gitlabState.status?.configured) return;
  const m = gitlabState.mine;
  const tab = gitlabState.tab;
  const head = `<div class="view-head jira-head">
    <div class="tabs-line" role="tablist">
      <button data-gtab="authored" class="${tab === 'authored' ? 'active' : ''}">My MRs${m ? ` (${m.authored.length})` : ''}</button>
      <button data-gtab="review" class="${tab === 'review' ? 'active' : ''}">To review${m ? ` (${m.review.length})` : ''}</button>
      <button data-gtab="auto" class="${tab === 'auto' ? 'active' : ''}">Automations${autoState.data ? ` (${autoState.data.rules.filter((r) => r.enabled).length})` : ''}</button>
    </div>
    <span class="spacer"></span>
    ${m?.loadedAt ? `<span class="muted small">Loaded ${new Date(m.loadedAt).toLocaleTimeString()}</span>` : ''}
    <button class="btn sm ${gitlabState.loading ? 'is-busy' : ''}" id="gRefresh">${gitlabState.loading ? 'Loading…' : '⟳ Refresh'}</button>
    <button class="icon-btn" id="gMenu" title="${esc(gitlabState.status.user || '')}">⋯</button>
  </div>`;
  let body;
  if (tab === 'auto') body = renderAutomations();
  else if (gitlabState.error) body = `<div class="state-box bad"><b>Could not load merge requests</b><span>${esc(gitlabState.error)}</span></div>`;
  else if (!m) body = gitlabState.loading ? jiraLoading('Reading merge requests', 'Checking reviews, pipelines and conflicts') : '';
  else body = renderMrTable(tab === 'authored' ? m.authored : m.review, tab);
  redrawKeepingPanel($('#gitlab'), head + body + renderMrDetailPanel());
  $('#gRefresh').onclick = () => loadMine(true);
  $('#gMenu').onclick = (e) => showMenu(e.currentTarget, [
    { label: `Connected: ${gitlabState.status.user} @ ${gitlabState.status.base}`, onClick: () => {} },
    { label: '🔑 Change token', onClick: () => renderGitlabConnect() },
    '-',
    { label: '⏏ Disconnect GitLab', onClick: async () => {
      if (!(await choose('Disconnect GitLab?', 'The saved token will be removed from this computer.', [{ label: 'Cancel', value: false }, { label: 'Disconnect', value: true, primary: true }]))) return;
      await api('/api/gitlab/disconnect', { method: 'POST' });
      gitlabState.mrs = {};
      gitlabState.mine = null;
      renderBoard();
      gitlabEnter(true);
    } },
  ]);
}

function renderMrTable(list, tab) {
  if (!list.length) return `<div class="empty mr-empty">${tab === 'authored' ? 'You have no open merge requests.' : 'Nothing to review right now 🎉'}</div>`;
  const explained = autoState.data?.explained || {};
  const failed = list.filter(mr => mr.pipeline?.status === 'failed').length;
  const conflicts = list.filter(mr => mr.conflicts).length;
  return `<div class="mr-overview"><div><span class="eyebrow">${tab === 'authored' ? 'YOUR WORK' : 'REVIEW QUEUE'}</span><h2>${tab === 'authored' ? 'Merge requests' : 'Waiting for your review'}</h2><p>${list.length} open · ${failed} failed pipelines · ${conflicts} conflicts</p></div></div><div class="mr-list">${list.map((mr, i) => {
    const p = mr.pipeline;
    const ai = p?.id && explained[p.id];
    const canUpdate = tab === 'authored' && mr.behind > 0 && !mr.conflicts && !mr.rebaseInProgress;
    return `<article class="mr-card"><div class="mr-card-main"><div class="mr-card-kicker"><span class="mono">!${mr.iid}</span><span>${esc(mr.project)}</span>${mr.draft ? '<span class="chip">Draft</span>' : ''}</div>
      <button class="mr-card-title" data-mropen="${tab}|${i}">${esc(mr.title)}</button><div class="mr-card-branch mono">${esc(mr.source)} <span>→</span> ${esc(mr.target)}</div>
      ${ai && p?.status === 'failed' ? `<details class="ai-note"><summary>🤖 AI: why the pipeline failed</summary><div class="md">${md(ai.text)}</div></details>` : ''}</div>
      <div class="mr-card-status"><span class="mr-pipeline ${esc(p?.status || 'none')}">${p ? (PIPE_ICON[p.status] || '•') + ' ' + esc(p.status) : 'No pipeline'}</span>
        ${mr.conflicts ? '<span class="stat-chip" style="color:var(--del)">conflict</span>' : mr.mergeStatus ? `<span class="stat-chip ${/mergeable|can_be_merged/.test(mr.mergeStatus) ? 'done' : ''}">${esc(mr.mergeStatus.replace(/_/g, ' '))}</span>` : ''}
        ${mr.behind > 0 ? `<span class="stat-chip behind" title="${esc(mr.target)} has ${mr.behind} commits that this branch does not have yet">↓${mr.behind} behind</span>` : mr.behind === 0 ? '<span class="stat-chip done" title="Up to date with the target branch">up to date</span>' : ''}
        ${mr.rebaseInProgress ? '<span class="stat-chip">rebasing…</span>' : ''}
      </div><div class="mr-card-footer"><span class="muted small">${tab === 'review' ? esc(mr.author) + ' · ' : ''}${mr.comments ? `💬 ${mr.comments} · ` : ''}Updated ${esc(new Date(mr.updated).toLocaleDateString())}</span><div class="mr-card-actions">
        ${canUpdate ? `<button class="btn sm" data-mrupdate="${tab}|${i}" title="Bring the latest target branch changes into this MR">⟳ Update</button>` : ''}
        <button class="btn sm" data-mrai="${tab}|${i}" title="Ask the AI to review, explain the pipeline, or answer a question">🤖 AI</button>
        <button class="btn sm" data-mropen="${tab}|${i}">Read MR →</button>
      </div></div></article>`;
  }).join('')}</div>`;
}

function renderMrDetailPanel() {
  const sel = gitlabState.selectedMr;
  if (!sel) return '';
  const d = gitlabState.detail?.projectId === sel.projectId && gitlabState.detail?.iid === sel.iid ? gitlabState.detail : null;
  return `<div class="issue-scrim" data-gclose></div><aside class="issue-panel mr-detail-panel" role="dialog" aria-modal="true" aria-label="Merge request !${sel.iid}">
    <div class="issue-panel-head"><div><span class="eyebrow">MERGE REQUEST · ${esc(sel.project || '')}</span><div class="issue-key">!${sel.iid}</div></div><div class="row"><button class="btn sm" data-greload>⟳ Refresh</button><button class="icon-btn" data-gclose aria-label="Close merge request">✕</button></div></div>
    <div class="issue-panel-scroll">${gitlabState.detailError ? `<div class="state-box bad"><b>Could not read MR</b><span>${esc(gitlabState.detailError)}</span></div>` : gitlabState.detailLoading && !d ? jiraLoading('Opening merge request', 'Reading discussion and checks') : d ? `
      <h2>${esc(d.title)}</h2><div class="issue-identity"><span class="stat-chip ${d.conflicts ? 'bad' : 'done'}">${d.conflicts ? 'Conflict' : esc(d.mergeStatus.replace(/_/g,' ') || d.state)}</span><span>${d.draft ? 'Draft · ' : ''}${esc(d.author)}</span></div>
      <div class="mr-detail-branch mono">${esc(d.source)} <span>→</span> ${esc(d.target)}</div>
      <button class="btn sm mr-code" data-gdiff>View code changes</button>
      <div class="mr-detail-checks"><div><span>Pipeline</span><b class="${esc(d.pipeline?.status || '')}">${esc(d.pipeline?.status || 'None')}</b></div><div><span>Target sync</span><b>${d.behind == null ? 'Unknown' : d.behind ? `${d.behind} commits behind` : 'Up to date'}</b></div><div><span>Reviewers</span><b>${esc(d.reviewers.join(', ') || 'None')}</b></div></div>
      <div class="issue-section"><h3>Description</h3><div class="md adf-content">${d.description ? md(d.description) : '<p class="muted">No description provided.</p>'}</div></div>
      ${d.labels.length ? `<div class="issue-section"><h3>Labels</h3><div class="row">${d.labels.map(l => `<span class="chip">${esc(l)}</span>`).join('')}</div></div>` : ''}
      <div class="issue-section"><h3>Discussion <span>${d.notes.length} comments</span></h3><div class="issue-comments">${d.notes.length ? d.notes.map(n => `<article class="issue-comment"><div><b>${esc(n.author)}</b><time>${esc(new Date(n.created).toLocaleString())}</time></div>${n.where || n.resolved != null ? `<div class="note-where">${n.resolved != null ? `<span class="flag ${n.resolved ? '' : 'warn'}">${n.resolved ? '✓ resolved' : 'unresolved'}</span> ` : ''}<span class="mono small muted">${esc(n.where)}</span></div>` : ''}<div class="md adf-content">${md(n.body)}</div></article>`).join('') : '<p class="muted">No comments yet.</p>'}</div>
        <label class="label" for="gNote">Add a comment</label><textarea class="input" id="gNote" rows="4" placeholder="Reply to this merge request…"></textarea><div class="issue-comment-actions"><span class="muted small">Posted to GitLab as your connected account</span><button class="btn primary" id="gPostNote">Post comment</button></div></div>
      ` : ''}</div><div class="issue-panel-foot"><span>Live GitLab details</span><a class="btn sm" href="${esc(sel.url)}" target="_blank" rel="noopener">Open in GitLab ↗</a></div>
  </aside>`;
}

async function openMrDetail(mr) {
  // On Refresh of the same MR the old content stays while the new one loads.
  if (gitlabState.selectedMr?.projectId !== mr.projectId || gitlabState.selectedMr?.iid !== mr.iid) gitlabState.detail = null;
  gitlabState.selectedMr = { projectId: mr.projectId, iid: mr.iid, project: mr.project, url: mr.url };
  gitlabState.detailLoading = true;
  gitlabState.detailError = '';
  const seq = ++gitlabState.detailSeq;
  renderGitlab();
  try {
    const detail = await api(`/api/gitlab/mr/${mr.projectId}/${mr.iid}`);
    if (seq === gitlabState.detailSeq) gitlabState.detail = detail;
  } catch (e) { if (seq === gitlabState.detailSeq) gitlabState.detailError = e.message; }
  if (seq === gitlabState.detailSeq) { gitlabState.detailLoading = false; renderGitlab(); }
}

// ---------------------------------------------------------------- outcome of an MR update / automation entry
// Turns the server's message into a one-line result. The patterns follow the exact messages automation.js writes,
// so old log entries are classified the same way. Test runs are always marked as such and never read as a push.
// kind: ok (something really changed on GitLab) · test (test run, nothing pushed) · blocked (stopped by a hook,
// nothing pushed) · conflict · error · alert · info
function mrOutcome(text, level) {
  const t = String(text || '');
  const raw = t.replace(/^\[test run\]\s*/i, '');
  const test = /^\[test run\]/i.test(t) || /^Test run:/i.test(raw.replace(/^!\d+:\s*/, ''));
  const body = raw.replace(/^!\d+(:| was not updated:)?\s*/, '');
  const first = body.split('\n')[0];
  const multi = t.includes('\n');
  let kind = level === 'error' ? 'error' : level === 'alert' ? 'alert' : level === 'action' ? 'ok' : 'info';
  let title = first;
  let note = '';
  if (test) {
    kind = 'test';
    if (/commits behind — it can be updated/i.test(raw)) title = `Test run: ${raw.match(/is (\d+) commits behind/)?.[0] || 'behind'} — it can be updated`;
    else if (/merge works and the commit hook passed/i.test(raw)) title = 'Test run passed: merge works and the commit hook passed';
    else if (/rebase request was not sent/i.test(raw)) title = 'Test run: the rebase request was not sent';
    else if (/pipeline failed — the AI would explain/i.test(raw)) title = 'Test run: the pipeline failed — the AI would explain it';
    else title = 'Test run: ' + first;
    note = 'Nothing was pushed or changed on GitLab.';
  } else if (/pre-push hook \(lint\) stopped the push/i.test(t)) {
    kind = 'blocked'; title = 'Push blocked by pre-push lint hook';
    note = 'The merge was prepared in a temporary copy, but nothing was pushed. Fix the lint errors on the branch, then update again.';
  } else if (/commit hook stopped the commit/i.test(t)) {
    kind = 'blocked'; title = 'Merge commit blocked by a commit hook';
    note = 'The merge had no conflicts, but the hook rejected the commit. Nothing was pushed.';
  } else if (/Real merge conflict in (\d+) file/i.test(t)) {
    kind = 'conflict'; title = `Merge conflict in ${t.match(/Real merge conflict in (\d+) file/i)[1]} file(s) — not updated`;
    note = 'Nothing was pushed. Resolve the conflict by hand.';
  } else if (/has conflicts — skipped/i.test(t)) {
    kind = 'conflict'; title = 'Skipped: the MR has conflicts';
  } else if (/has a merge conflict/i.test(t)) {
    kind = 'conflict'; title = 'Merge conflict detected — fix it by hand';
  } else if (/merged .+ into it and pushed/i.test(t)) {
    kind = 'ok'; title = `Pushed: ${first.replace(/ and pushed/, '')}`;
  } else if (/rebase started/i.test(t)) {
    kind = 'ok'; title = 'GitLab rebase started';
  } else if (/already up to date/i.test(t)) {
    kind = 'info'; title = 'Already up to date — nothing to do';
  } else if (/pipeline failed — AI:/i.test(t)) {
    kind = 'alert'; title = 'Pipeline failed — AI explanation ready';
    note = t.split('— AI:')[1]?.trim() || '';
  } else if (/^Push failed:/i.test(body)) { kind = 'error'; title = 'Push failed'; }
  else if (/^Merge failed:/i.test(body)) { kind = 'error'; title = 'Merge failed'; }
  else if (/git fetch failed/i.test(t)) { kind = 'error'; title = 'git fetch failed'; }
  else if (/worktree failed/i.test(t)) { kind = 'error'; title = 'Could not create the temporary copy (worktree)'; }
  else if (/No local copy of/i.test(t)) { kind = 'error'; title = 'No local copy of this project in your folders'; }
  else if (/Nothing to do right now/i.test(t)) { kind = 'info'; title = 'Nothing to do right now'; }
  // Raw output is kept for the expandable detail whenever the headline does not already say everything.
  const detail = multi || ['blocked', 'error', 'conflict'].includes(kind) ? t : '';
  return { kind, title, note, detail, test };
}
const OUTCOME_ICON = { ok: '✓', test: '◇', blocked: '⛔', conflict: '⚠', error: '✗', alert: '!', info: '·' };
const OUTCOME_LABEL = { ok: 'Done', test: 'Test run', blocked: 'Blocked', conflict: 'Conflict', error: 'Failed', alert: 'Alert', info: 'Info' };
function outcomeBadge(o) {
  return `<span class="outcome ${o.kind}"><span aria-hidden="true">${OUTCOME_ICON[o.kind]}</span> ${OUTCOME_LABEL[o.kind]}</span>`;
}
// Result-first dialog for a manual MR update.
function showMrResult(mr, r) {
  const text = r.ok
    ? (r.dryRun ? `[test run] !${mr.iid}: ${r.note || ''}` : r.skipped ? `!${mr.iid} already up to date` : r.rebased ? `!${mr.iid}: rebase started` : `!${mr.iid}: merged ${mr.target} into it and pushed`)
    : `!${mr.iid}: ${r.error || 'failed'}`;
  const o = mrOutcome(text, r.ok ? 'action' : 'error');
  const d = dialog(`<div class="result-dlg ${o.kind}">
      <div class="result-top">${outcomeBadge(o)}<span class="muted small">MR !${esc(mr.iid)} · ${esc(mr.source)} → ${esc(mr.target)}</span></div>
      <h3>${esc(o.title)}</h3>
      ${o.note ? `<p class="result-note">${esc(o.note)}</p>` : ''}
      ${o.detail ? `<details class="raw"><summary>Show full output</summary><pre>${esc(o.detail)}</pre></details>` : ''}
    </div>
    <div class="modal-actions"><a class="btn" href="${esc(mr.url)}" target="_blank" rel="noopener">Open MR ↗</a><button class="btn primary" data-x="ok">OK</button></div>`, 'wide');
  d.querySelector('[data-x="ok"]').onclick = d.close;
}

// ---------------------------------------------------------------- MR actions (AI + update)
const mrAt = (ref) => { const [tab, i] = ref.split('|'); return gitlabState.mine?.[tab]?.[+i]; };
async function runMrAi(mr, action, question) {
  try {
    const r = await api('/api/gitlab/mr-ai', { method: 'POST', body: { projectId: mr.projectId, iid: mr.iid, project: mr.project, action, question, model: currentModel() } });
    attachJob(r.job);
    state.activeJob = r.job.id;
    if (!dock.open) dockSize('mid');
    renderJobs();
    toast('The AI agent is running — see the AI panel at the bottom');
  } catch (e) { errorBox('Could not start the AI', e.message); }
}
function mrAiMenu(btn, mr) {
  showMenu(btn, [
    { label: '🔍 Review this MR', onClick: () => runMrAi(mr, 'review') },
    ...(mr.pipeline?.status === 'failed' ? [{ label: '🔧 Why did the pipeline fail? + fix', onClick: () => runMrAi(mr, 'pipeline') }] : []),
    { label: '💬 Ask a question about this MR…', onClick: async () => {
      const q = await ask(`Ask about MR !${mr.iid}`, 'What do you want to ask about this MR?', 'What changed in this MR and what should be tested?');
      if (q && q.trim()) runMrAi(mr, 'ask', q.trim());
    } },
  ]);
}
function mrUpdateMenu(btn, mr) {
  const go = async (strategy, dryRun) => {
    if (!dryRun) {
      const ok = await choose(`Update MR !${mr.iid}?`, strategy === 'merge'
        ? `The latest ${mr.behind} commit(s) from ${mr.target} will be merged into ${mr.source} and pushed to GitLab (a normal push, not a force push). Your local files will not be touched.`
        : `GitLab will rebase ${mr.source} on top of ${mr.target}. This rewrites the branch history (like a force push). If someone else also works on this branch, choose Merge instead.`,
        [{ label: 'Cancel', value: false }, { label: strategy === 'merge' ? 'Merge & push' : 'Rebase', value: true, primary: true }]);
      if (!ok) return;
    }
    toast(dryRun ? 'Running a test…' : 'Updating… (this can take 1–2 minutes for a big repo)', 5000);
    try {
      const r = await api('/api/gitlab/update-mr', { method: 'POST', body: { projectId: mr.projectId, iid: mr.iid, project: mr.project, strategy, dryRun } });
      // Success is a toast; anything that did not reach GitLab gets a result-first dialog (raw output behind a toggle).
      if (r.ok && !r.dryRun) toast(r.skipped ? 'Already up to date — nothing pushed' : r.rebased ? 'GitLab started the rebase' : `Pushed — merged ${mr.target} into ${mr.source}`, 5000);
      else { $('#toast').classList.remove('show'); showMrResult(mr, r); }
      loadMine(true);
      loadAutomations();
    } catch (e) { errorBox('Update failed', e.message); }
  };
  showMenu(btn, [
    { label: `⤵ Reverse merge: ${mr.target} → ${mr.source} (recommended)`, onClick: () => go('merge', false) },
    { label: '↻ Rebase (GitLab, history rewrite)', onClick: () => go('rebase', false) },
    '-',
    { label: '◇ Test run — check only, nothing is pushed', onClick: () => go('merge', true) },
  ]);
}

// ---------------------------------------------------------------- Automations
const autoState = { data: null, seen: store.get('autoSeen', null), logFilter: store.get('autoLogFilter', 'all') };
const AUTO_TYPES = {
  'update-behind': { icon: '⤵', label: 'Auto-update MRs that are behind', desc: 'When my MR is behind its target and has no conflicts → merge (or rebase) the target into it and push.' },
  'pipeline-explain': { icon: '🤖', label: 'Pipeline failed → AI reason + fix', desc: 'When my MR pipeline fails → the AI reads the failed job logs and briefly explains the cause and the fix (once per pipeline).' },
  'conflict-alert': { icon: '⚠', label: 'Conflict alert', desc: 'When my MR gets a merge conflict → you get a notification.' },
};
const AUTO_TEMPLATES = [
  { name: 'Auto-update MRs that are behind', type: 'update-behind', schedule: { kind: 'interval', minutes: 30, weekdays: true }, options: { strategy: 'merge', minBehind: 1, skipDraft: true, dryRun: true } },
  { name: 'Pipeline failed → AI reason', type: 'pipeline-explain', schedule: { kind: 'interval', minutes: 15, weekdays: true }, options: { model: 'haiku', dryRun: true } },
  { name: 'Conflict alert', type: 'conflict-alert', schedule: { kind: 'interval', minutes: 30, weekdays: true }, options: {} },
];
async function loadAutomations(silent = true) {
  try {
    const data = await api('/api/automations', { silent });
    const sig = JSON.stringify(data);
    const changed = sig !== autoState.sig; // redrawing for nothing would close the opened "Raw output" boxes
    autoState.sig = sig;
    autoState.data = data;
    notifyNewAutomationLog();
    if (changed && state.view === 'gitlab') renderGitlab();
  } catch {}
}
// Toast + desktop notification for new "action" / "alert" log entries.
function notifyNewAutomationLog() {
  const log = autoState.data?.log || [];
  if (!log.length) return;
  const newest = log[0].at;
  if (autoState.seen === null) { autoState.seen = newest; store.set('autoSeen', newest); return; }
  const fresh = log.filter((e) => e.at > autoState.seen && (e.level === 'action' || e.level === 'alert'));
  autoState.seen = newest;
  store.set('autoSeen', newest);
  for (const e of fresh.slice(0, 3).reverse()) {
    const o = mrOutcome(e.text, e.level);
    toast(`${e.ruleName}: ${o.title}${e.mr ? ` (!${e.mr.iid})` : ''}`, 6000);
    if ('Notification' in window && Notification.permission === 'granted') new Notification('Repo Dashboard — GitLab', { body: `${o.title}${e.mr ? ` (!${e.mr.iid})` : ''}` });
  }
}
setInterval(loadAutomations, 60e3);
setTimeout(loadAutomations, 3000);

const fmtWhen = (iso) => (iso ? new Date(iso).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit', day: 'numeric', month: 'short' }) : '—');
function scheduleText(s) {
  const wd = s.weekdays ? ' · Mon–Fri only' : '';
  return s.kind === 'daily' ? `Every day at ${s.times.join(', ')}${wd}` : `Every ${s.minutes} min${wd}`;
}
function ruleMode(r) {
  // Test run = only writes to the log. Live = acts on GitLab (or runs the AI) when it runs.
  if (r.options?.dryRun) return { cls: 'test', label: 'Test mode', tip: 'Only writes to the activity log — nothing is pushed, rebased or sent to the AI.' };
  if (r.type === 'update-behind') return { cls: 'live', label: r.options?.strategy === 'rebase' ? 'Live · rebases on GitLab' : 'Live · pushes to GitLab', tip: 'When it runs, it really updates your MRs on GitLab.' };
  if (r.type === 'pipeline-explain') return { cls: 'live', label: 'Live · runs the AI', tip: 'When it runs, it uses your Claude plan to explain failed pipelines.' };
  return { cls: 'live', label: 'Live · alerts only', tip: 'Only sends notifications.' };
}
function renderAutomations() {
  const d = autoState.data;
  if (!d) return '<div class="empty loading">Loading…</div>';
  const rules = d.rules.map((r) => {
    const t = AUTO_TYPES[r.type] || { icon: '•', label: r.type };
    const o = r.options || {};
    const mode = ruleMode(r);
    const extra = r.type === 'update-behind' ? `${o.strategy === 'rebase' ? 'Rebase' : 'Reverse merge'} · at least ${o.minBehind} commit(s) behind${o.skipDraft ? ' · skips drafts' : ''}` : r.type === 'pipeline-explain' ? `AI model: ${o.model}` : '';
    return `<div class="auto-card ${r.enabled ? '' : 'off'} mode-${mode.cls}">
      <div class="auto-top">
        <button class="toggle ${r.enabled ? 'on' : ''}" data-autotoggle="${esc(r.id)}" aria-pressed="${r.enabled}" title="Turn the schedule on / off"><span class="knob"></span><span class="sr-only">Enabled</span></button>
        <div class="auto-title"><b>${esc(r.name)}</b> <span class="mode-badge ${mode.cls}" title="${esc(mode.tip)}">${mode.cls === 'test' ? '◇' : '●'} ${esc(mode.label)}</span>
          <div class="muted small">${esc(t.label)}${extra ? ' · ' + esc(extra) : ''}${o.projects ? ` · projects: ${esc(o.projects)}` : ''}</div></div>
        <div class="auto-acts">
          <button class="btn sm ${r.running ? 'is-busy' : ''}" data-autorun="${esc(r.id)}" ${r.running ? 'disabled' : ''} title="${o.dryRun ? 'Runs now in test mode: only writes to the log' : 'Runs now for real (asks first when it would push)'}">${r.running ? 'Running…' : o.dryRun ? '▶ Run now (test)' : '▶ Run now'}</button>
          ${o.dryRun ? '' : `<button class="btn sm" data-autodry="${esc(r.id)}" title="Check what would happen without changing anything">◇ Test run</button>`}
          <button class="icon-btn" data-autoedit="${esc(r.id)}" title="Edit" aria-label="Edit ${esc(r.name)}">✎</button>
          <button class="icon-btn" data-autodel="${esc(r.id)}" title="Delete" aria-label="Delete ${esc(r.name)}">✕</button>
        </div>
      </div>
      <div class="auto-meta muted small">${esc(scheduleText(r.schedule))} · Last: ${esc(fmtWhen(r.lastRun))} · Next: ${esc(r.enabled ? fmtWhen(r.nextRun) : 'off')}</div>
    </div>`;
  }).join('');
  const f = autoState.logFilter || 'all';
  const entries = d.log.slice(0, 120).map((e) => ({ e, o: mrOutcome(e.text, e.level) }));
  const attention = (o) => ['blocked', 'conflict', 'error', 'alert'].includes(o.kind);
  const shownLog = entries.filter(({ o }) => f === 'all' || (f === 'attention' ? attention(o) : f === 'test' ? o.kind === 'test' : o.kind === 'ok')).slice(0, 80);
  const count = (fn) => entries.filter(({ o }) => fn(o)).length;
  const log = shownLog.map(({ e, o }) => `<div class="log-entry ${o.kind}">
      <div class="log-line">${outcomeBadge(o)}<b class="log-title">${esc(o.title)}</b>
        ${e.mr ? `<a class="log-mr mono" href="${esc(e.mr.url)}" target="_blank" rel="noopener" title="${esc(e.mr.title || '')}">!${esc(e.mr.iid)} ↗</a>` : ''}</div>
      <div class="log-sub muted small"><span>${esc(fmtWhen(e.at))}</span> · <span>${esc(e.ruleName)}</span>${e.mr?.project ? ` · <span class="mono">${esc(e.mr.project)}</span>` : ''}</div>
      ${o.note ? `<div class="log-note small">${esc(o.note)}</div>` : ''}
      ${o.detail ? `<details class="raw"><summary>Raw output</summary><pre>${esc(o.detail)}</pre></details>` : ''}
    </div>`).join('');
  return `<div class="auto-wrap">
    <section class="gadget">
      <div class="gadget-head"><div><div class="gadget-title">Scheduled automations</div>
        <div class="muted small">They run only while ${window.desktop ? 'the app is running (also in the tray)' : 'the dashboard server is running'}, only on your own MRs, and never push to a target branch.</div></div>
        <button class="btn sm primary" id="autoNew">＋ New</button></div>
      <div class="auto-list">${rules || `<div class="empty">No automations yet. Start from a template (it starts in test mode):
        <div class="auto-templates">${AUTO_TEMPLATES.map((t, i) => `<button class="btn" data-autotpl="${i}">${AUTO_TYPES[t.type].icon} ${esc(t.name)}</button>`).join('')}</div></div>`}</div>
    </section>
    <section class="gadget">
      <div class="gadget-head"><div class="gadget-title">Activity log</div>
        <div class="log-tools">
          <div class="seg sm" role="group" aria-label="Show">
            <button data-logf="all" class="${f === 'all' ? 'active' : ''}" aria-pressed="${f === 'all'}">All</button>
            <button data-logf="attention" class="${f === 'attention' ? 'active' : ''}" aria-pressed="${f === 'attention'}">Needs attention${count(attention) ? ` (${count(attention)})` : ''}</button>
            <button data-logf="ok" class="${f === 'ok' ? 'active' : ''}" aria-pressed="${f === 'ok'}">Done</button>
            <button data-logf="test" class="${f === 'test' ? 'active' : ''}" aria-pressed="${f === 'test'}">Test runs</button>
          </div>
          ${d.log.length ? '<button class="link" id="autoClearLog">Clear</button>' : ''}</div></div>
      <div class="auto-log">${log || `<div class="empty">${d.log.length ? 'No entries match this filter.' : 'Nothing has happened yet.'}</div>`}</div>
    </section>
  </div>`;
}

function editAutomation(rule) {
  const r = rule || { ...AUTO_TEMPLATES[0] };
  const s = r.schedule || {};
  const o = r.options || {};
  const d = dialog(`<h3>${rule?.id ? 'Edit automation' : 'New automation'}</h3>
    <div class="field"><span class="label">What should it do?</span>
      <select class="input" id="auType">${Object.entries(AUTO_TYPES).map(([k, t]) => `<option value="${k}" ${r.type === k ? 'selected' : ''}>${t.icon} ${t.label}</option>`).join('')}</select>
      <span class="muted small" id="auDesc"></span></div>
    <div class="field"><span class="label">Name</span><input class="input" id="auName" value="${esc(r.name || '')}" /></div>
    <div class="field"><span class="label">When should it run?</span>
      <div class="row"><select class="input" id="auKind"><option value="interval" ${s.kind !== 'daily' ? 'selected' : ''}>Every few minutes</option><option value="daily" ${s.kind === 'daily' ? 'selected' : ''}>Every day at set times</option></select>
        <input class="input" id="auMinutes" type="number" min="5" max="1440" value="${esc(s.minutes || 30)}" title="minutes" />
        <input class="input mono" id="auTimes" value="${esc((s.times || ['09:30', '14:00']).join(', '))}" placeholder="09:30, 14:00" /></div>
      <label class="chk"><input type="checkbox" id="auWeekdays" ${s.weekdays !== false ? 'checked' : ''} /> Monday–Friday only</label></div>
    <div class="field au-only" data-for="update-behind"><span class="label">How to update</span>
      <select class="input" id="auStrategy"><option value="merge" ${o.strategy !== 'rebase' ? 'selected' : ''}>⤵ Reverse merge (target → source, normal push) — recommended</option><option value="rebase" ${o.strategy === 'rebase' ? 'selected' : ''}>↻ GitLab rebase (history rewrite)</option></select>
      <div class="row"><label class="chk">Only when at least <input class="input" id="auMin" type="number" min="1" value="${esc(o.minBehind || 1)}" style="width:70px" /> commit(s) behind</label></div>
      <label class="chk"><input type="checkbox" id="auSkipDraft" ${o.skipDraft !== false ? 'checked' : ''} /> Skip draft MRs</label></div>
    <div class="field au-only" data-for="pipeline-explain"><span class="label">AI model</span>
      <select class="input" id="auModel">${[['haiku', '⚡ Haiku — cheapest (recommended)'], ['sonnet', '⚖️ Sonnet'], ['opus', '🧠 Opus']].map(([v, l]) => `<option value="${v}" ${(o.model || 'haiku') === v ? 'selected' : ''}>${l}</option>`).join('')}</select>
      <span class="muted small">Runs once for each failed pipeline. This uses some of your plan usage.</span></div>
    <div class="field"><span class="label">Only in these projects (optional)</span><input class="input mono" id="auProjects" value="${esc(o.projects || '')}" placeholder="brain-payroll-web, employee-web-v2 (empty = all)" /></div>
    <label class="chk"><input type="checkbox" id="auDry" ${o.dryRun ? 'checked' : ''} /> Test run — only write to the log, do not push or run the AI</label>
    <div class="modal-actions"><button class="btn" data-x="cancel">Cancel</button><button class="btn primary" data-x="save">Save</button></div>`, 'wide');
  const sync = () => {
    const type = d.querySelector('#auType').value;
    d.querySelector('#auDesc').textContent = AUTO_TYPES[type].desc;
    d.querySelectorAll('.au-only').forEach((el) => el.classList.toggle('hidden', el.dataset.for !== type));
    const daily = d.querySelector('#auKind').value === 'daily';
    d.querySelector('#auMinutes').classList.toggle('hidden', daily);
    d.querySelector('#auTimes').classList.toggle('hidden', !daily);
  };
  d.querySelector('#auType').onchange = () => { if (!d.querySelector('#auName').value || Object.values(AUTO_TYPES).some((t) => t.label === d.querySelector('#auName').value)) d.querySelector('#auName').value = AUTO_TYPES[d.querySelector('#auType').value].label; sync(); };
  d.querySelector('#auKind').onchange = sync;
  sync();
  d.addEventListener('click', async (e) => {
    const x = e.target.closest('[data-x]')?.dataset.x;
    if (x === 'cancel') return d.close();
    if (x !== 'save') return;
    const q = (id) => d.querySelector(id);
    try {
      await api('/api/automations', { method: 'POST', body: {
        id: rule?.id, enabled: rule ? rule.enabled : true, name: q('#auName').value, type: q('#auType').value,
        schedule: { kind: q('#auKind').value, minutes: +q('#auMinutes').value, times: q('#auTimes').value, weekdays: q('#auWeekdays').checked },
        options: { strategy: q('#auStrategy').value, minBehind: +q('#auMin').value, skipDraft: q('#auSkipDraft').checked, model: q('#auModel').value, projects: q('#auProjects').value, dryRun: q('#auDry').checked },
      } });
      d.close();
      toast('Automation saved');
      loadAutomations();
    } catch (err) { errorBox('Could not save', err.message); }
  });
}

// The MR chip on a repo card opens the merge request here (Ctrl+click still opens GitLab).
document.addEventListener('click', (e) => {
  const chip = e.target.closest('[data-mrchip]');
  if (!chip || e.ctrlKey || e.metaKey || e.shiftKey) return;
  const [ws, ...repo] = chip.dataset.mrchip.split('|');
  const mr = gitlabState.mrs[ws]?.[repo.join('|')]?.mr;
  if (!mr) return;
  e.preventDefault();
  document.querySelector('#viewSeg [data-view="gitlab"]').click();
  openMrDetail({ ...mr, project: mr.project || gitlabState.mrs[ws][repo.join('|')].project });
});

document.addEventListener('click', async (e) => {
  if (!e.target.closest('#gitlab')) return;
  const open = e.target.closest('[data-mropen]');
  if (open) { const mr = mrAt(open.dataset.mropen); if (mr) openMrDetail(mr); return; }
  if (e.target.closest('[data-gclose]')) { gitlabState.selectedMr = null; gitlabState.detail = null; gitlabState.detailSeq++; renderGitlab(); return; }
  if (e.target.closest('[data-greload]')) { if (gitlabState.selectedMr) openMrDetail(gitlabState.selectedMr); return; }
  if (e.target.closest('[data-gdiff]')) {
    const mr = gitlabState.detail;
    return openDiff({
      commit: `mr-${mr.projectId}-${mr.iid}`, title: `!${mr.iid} — ${mr.title}`, sub: `${mr.source} → ${mr.target}`,
      loader: async () => {
        const r = await api(`/api/gitlab/mr/${mr.projectId}/${mr.iid}/diff`);
        return r.text.trim() ? { text: r.text } : { plain: true, text: 'This merge request has no code changes.' };
      },
    });
  }
  if (e.target.closest('#gPostNote')) {
    const text = $('#gNote')?.value.trim();
    if (!text) { toast('Write a comment first.'); return; }
    const btn = $('#gPostNote'); btn.disabled = true; btn.textContent = 'Posting…';
    const mr = gitlabState.selectedMr;
    try {
      await api(`/api/gitlab/mr/${mr.projectId}/${mr.iid}/note`, { method: 'POST', body: { text } });
      if ($('#gNote')) $('#gNote').value = '';
      toast('Comment posted');
      if (gitlabState.selectedMr?.iid === mr.iid) openMrDetail(mr);
      loadMine(true);
    } catch (err) { btn.disabled = false; btn.textContent = 'Post comment'; errorBox('Could not post comment', err.message); }
    return;
  }
  const t = e.target.closest('[data-mrai],[data-mrupdate],[data-autorun],[data-autodry],[data-autoedit],[data-autodel],[data-autotoggle],[data-autotpl],#autoNew,#autoClearLog');
  if (!t) return;
  const rule = (id) => autoState.data?.rules.find((r) => r.id === id);
  if (t.dataset.mrai) { const mr = mrAt(t.dataset.mrai); if (mr) mrAiMenu(t, mr); }
  else if (t.dataset.mrupdate) { const mr = mrAt(t.dataset.mrupdate); if (mr) mrUpdateMenu(t, mr); }
  else if (t.id === 'autoNew') editAutomation(null);
  else if (t.id === 'autoClearLog') { await api('/api/automations/log', { method: 'DELETE' }); loadAutomations(); }
  else if (t.dataset.autotpl) { await api('/api/automations', { method: 'POST', body: AUTO_TEMPLATES[+t.dataset.autotpl] }); toast('Automation created. It starts in TEST RUN mode (log only). Check the log, then use ✎ Edit to turn off Test run.', 7000); loadAutomations(); }
  else if (t.dataset.autoedit) editAutomation(rule(t.dataset.autoedit));
  else if (t.dataset.autotoggle) { const r = rule(t.dataset.autotoggle); await api('/api/automations', { method: 'POST', body: { ...r, enabled: !r.enabled } }); loadAutomations(); }
  else if (t.dataset.autodel) {
    const r = rule(t.dataset.autodel);
    if (await choose('Delete automation?', `"${r.name}" will be deleted for good.`, [{ label: 'Cancel', value: false }, { label: 'Delete', value: true, danger: true, primary: true }])) {
      await api('/api/automations/' + encodeURIComponent(r.id), { method: 'DELETE' });
      loadAutomations();
    }
  } else if (t.dataset.autorun || t.dataset.autodry) {
    const id = t.dataset.autorun || t.dataset.autodry;
    const dryRun = !!t.dataset.autodry;
    const r0 = rule(id);
    if (!dryRun && !r0?.options?.dryRun && r0?.type === 'update-behind'
      && !(await choose('Run it for real?', `"${r0.name}" will now ${r0.options.strategy === 'rebase' ? 'ask GitLab to rebase' : 'merge the target branch into and push'} all your matching MRs. You can first use "◇ Test run" to see which MRs would change.`,
        [{ label: 'Cancel', value: false }, { label: '◇ Test run first', value: 'dry' }, { label: 'Yes, run it', value: true, danger: true }]).then((v) => {
          if (v === 'dry') { t.dataset.autodry = id; delete t.dataset.autorun; }
          return v;
        }))) return;
    const dryRunNow = dryRun || !!t.dataset.autodry;   // what we ask the server for (unchanged behaviour)
    const isTest = dryRunNow || !!r0?.options?.dryRun; // a rule in test mode only ever logs, whatever we ask
    t.disabled = true;
    t.textContent = isTest ? 'Testing…' : 'Running…';
    if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission().catch(() => {});
    const r = await api(`/api/automations/${encodeURIComponent(id)}/run`, { method: 'POST', body: { dryRun: dryRunNow } }).catch((err) => ({ ok: false, error: err.message }));
    if (!r.ok) errorBox('Automation run failed', r.error || '');
    else toast(r.acted ? (isTest ? `Test run: ${r.acted} MR(s) would change — nothing was pushed. See the log.` : `Worked on ${r.acted} MR(s) — see the log for each result`) : 'Nothing to do right now', 5000);
    await loadAutomations();
    if (!isTest) loadMine(true);
  }
});

document.addEventListener('click', (e) => {
  const lf = e.target.closest('#gitlab [data-logf]');
  if (lf) { autoState.logFilter = lf.dataset.logf; store.set('autoLogFilter', autoState.logFilter); return renderGitlab(); }
  const t = e.target.closest('#gitlab [data-gtab]');
  if (!t) return;
  gitlabState.tab = t.dataset.gtab;
  gitlabState.selectedMr = null;
  gitlabState.detailSeq++;
  store.set('gitlabTab', gitlabState.tab);
  renderGitlab();
});
