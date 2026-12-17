'use strict';
/* "/" → skills & commands of the selected agent, "@" → files of the selected repo, in the AI prompt boxes
   (the main prompt and the follow-up box). Arrow keys to move, Enter / Tab to insert, Esc to close. */

const mention = { input: null, items: [], idx: 0, tok: null, reqId: 0, timer: null };
const mentionPop = document.createElement('div');
mentionPop.className = 'mention-pop hidden';
document.body.appendChild(mentionPop);
const skillLists = new Map(); // "agent|ws|repo" -> { t, list }

// Which agent / repo a box talks to: the main prompt uses the Run-in pickers, the follow-up box uses its job.
function mentionCtx(input) {
  if (input.id === 'followInput') {
    const j = state.jobs.get(state.activeJob);
    return j ? { agent: j.summary.agent, ws: j.summary.wsId, repo: j.summary.repo || '' } : null;
  }
  return agentTarget.wsId ? { agent: $('#agentSel').value, ws: agentTarget.wsId, repo: agentTarget.repo || '' } : null;
}
// The "/word" or "@path" right before the caret (must start the text or follow a space).
function mentionToken(input) {
  const before = input.value.slice(0, input.selectionStart);
  let m = before.match(/(^|\s)@([^\s]*)$/);
  if (m) return { type: '@', q: m[2], start: before.length - m[2].length - 1 };
  m = before.match(/(^|\s)\/([^\s/]*)$/);
  if (m) return { type: '/', q: m[2], start: before.length - m[2].length - 1 };
  return null;
}
async function skillsFor(ctx) {
  const key = `${ctx.agent}|${ctx.ws}|${ctx.repo}`;
  const hit = skillLists.get(key);
  if (hit && Date.now() - hit.t < 60e3) return hit.list;
  const r = await api('/api/agent/skills?' + qs(ctx), { silent: true });
  skillLists.set(key, { t: Date.now(), list: r.skills || [] });
  return r.skills || [];
}

async function updateMention(input) {
  const tok = mentionToken(input);
  const ctx = mentionCtx(input);
  if (!tok || !ctx) return hideMention();
  mention.input = input;
  mention.tok = tok;
  const id = ++mention.reqId;
  let items;
  let title;
  if (tok.type === '/') {
    const q = tok.q.toLowerCase();
    let loadError = '';
    const all = await skillsFor(ctx).catch((e) => { loadError = e.message; return []; });
    mention.loadError = /unknown endpoint/i.test(loadError) ? 'The dashboard server is running an old version. Restart it (start-dashboard.bat) to load skills.' : loadError ? 'Could not load skills: ' + loadError : '';
    if (id !== mention.reqId) return;
    items = all.filter((s) => !q || s.name.toLowerCase().includes(q) || (s.description || '').toLowerCase().includes(q))
      .sort((a, b) => (b.name.toLowerCase().startsWith(q) - a.name.toLowerCase().startsWith(q)) || a.name.localeCompare(b.name))
      .slice(0, 60)
      .map((s) => ({ icon: s.kind === 'command' ? '⌘' : '⚡', label: s.name, sub: s.description, badge: s.source, insert: s.insert }));
    title = `Skills & commands — ${AGENT_NAME[ctx.agent] || ctx.agent} (${all.length})`;
  } else {
    clearTimeout(mention.timer);
    await new Promise((r) => { mention.timer = setTimeout(r, 120); });
    if (id !== mention.reqId) return;
    mention.loadError = '';
    const r = await api('/api/agent/files?' + qs({ ws: ctx.ws, repo: ctx.repo, q: tok.q }), { silent: true }).catch((e) => { mention.loadError = /unknown endpoint/i.test(e.message) ? 'The dashboard server is running an old version. Restart it (start-dashboard.bat) to search files.' : 'Could not search files: ' + e.message; return { files: [] }; });
    if (id !== mention.reqId) return;
    items = r.files.map((f) => {
      const i = f.lastIndexOf('/');
      return { icon: '📄', label: f.slice(i + 1), sub: i > 0 ? f.slice(0, i + 1) : '', insert: `@${f} ` };
    });
    title = `Files in ${repoLabel(ctx.ws, ctx.repo)}`;
  }
  mention.items = items;
  mention.idx = 0;
  renderMention(title, tok, ctx);
}

function renderMention(title, tok, ctx) {
  const input = mention.input;
  const r = input.getBoundingClientRect();
  const empty = tok.type === '/'
    ? (mention.loadError ? esc(mention.loadError) : `No skills or commands found for ${esc(AGENT_NAME[ctx.agent] || ctx.agent)} here.`)
    : (mention.loadError ? esc(mention.loadError) : 'No matching files.');
  mentionPop.innerHTML = `<div class="mp-head">${esc(title)}<span class="muted"> · ↑↓ move · Enter insert · Esc close</span></div>
    <div class="mp-list">${mention.items.map((it, i) => `<div class="mp-item ${i === mention.idx ? 'active' : ''}" data-mi="${i}">
      <span class="mp-ic">${it.icon}</span>
      <span class="mp-main"><span class="mp-label">${esc(it.label)}</span>${it.sub ? `<span class="mp-sub">${esc(it.sub)}</span>` : ''}</span>
      ${it.badge ? `<span class="mp-badge">${esc(it.badge)}</span>` : ''}
    </div>`).join('') || `<div class="mp-empty">${empty}</div>`}</div>`;
  mentionPop.classList.remove('hidden');
  const w = Math.min(Math.max(r.width, 420), 640);
  mentionPop.style.width = w + 'px';
  mentionPop.style.left = Math.max(8, Math.min(r.left, innerWidth - w - 8)) + 'px';
  mentionPop.style.bottom = innerHeight - r.top + 6 + 'px';
  mentionPop.querySelector('.mp-item.active')?.scrollIntoView({ block: 'nearest' });
}
function hideMention() {
  mention.reqId++;
  mention.tok = null;
  mentionPop.classList.add('hidden');
}
function chooseMention(i) {
  const it = mention.items[i];
  const input = mention.input;
  const tok = mention.tok;
  if (!it || !input || !tok) return hideMention();
  const end = input.selectionStart;
  input.value = input.value.slice(0, tok.start) + it.insert + input.value.slice(end);
  const caret = tok.start + it.insert.length;
  input.setSelectionRange(caret, caret);
  hideMention();
  input.focus();
}

const isMentionBox = (el) => el && (el.id === 'prompt' || el.id === 'followInput');
document.addEventListener('input', (e) => { if (isMentionBox(e.target)) updateMention(e.target); });
document.addEventListener('click', (e) => { if (isMentionBox(e.target)) updateMention(e.target); else if (!e.target.closest('.mention-pop')) hideMention(); });
document.addEventListener('focusout', (e) => { if (isMentionBox(e.target)) setTimeout(() => { if (!mentionPop.matches(':hover')) hideMention(); }, 150); });
// Capture phase, so Enter picks an item instead of sending the follow-up / adding a new line.
document.addEventListener('keydown', (e) => {
  if (!isMentionBox(e.target) || mentionPop.classList.contains('hidden')) return;
  const n = mention.items.length;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    if (!n) return;
    e.preventDefault();
    mention.idx = (mention.idx + (e.key === 'ArrowDown' ? 1 : -1) + n) % n;
    mentionPop.querySelectorAll('.mp-item').forEach((el, i) => el.classList.toggle('active', i === mention.idx));
    mentionPop.querySelector('.mp-item.active')?.scrollIntoView({ block: 'nearest' });
  } else if ((e.key === 'Enter' && !e.ctrlKey && !e.metaKey) || e.key === 'Tab') {
    if (!n) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    chooseMention(mention.idx);
  } else if (e.key === 'Escape') {
    e.preventDefault();
    e.stopImmediatePropagation();
    hideMention();
  }
}, true);
mentionPop.addEventListener('mousedown', (e) => {
  const it = e.target.closest('[data-mi]');
  if (!it) return;
  e.preventDefault();
  chooseMention(+it.dataset.mi);
});
// The skill list depends on the agent and repo, so forget it when those change.
document.addEventListener('change', (e) => { if (['agentSel', 'tgtWs', 'tgtRepo'].includes(e.target.id)) hideMention(); });
