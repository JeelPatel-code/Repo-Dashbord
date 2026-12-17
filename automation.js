// Automations for GitLab merge requests, run on a schedule by the dashboard server.
//
// Rule types
//   update-behind     MR is behind its target and has no conflicts → bring it up to date
//                     ("merge": merge target into source in a temporary git worktree and push — a normal,
//                      non-force push; "rebase": ask GitLab to rebase the MR, which rewrites the source branch)
//   pipeline-explain  MR pipeline failed → read the failed job logs and let Claude explain cause + fix (once per pipeline)
//   conflict-alert    MR has merge conflicts → alert once per MR update
//
// Only MRs you authored are touched. Nothing is ever pushed to a target branch.
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const store = require('./store');

const STATE_PATH = store.dataFile('automation-state.json');
const RULE_TYPES = ['update-behind', 'pipeline-explain', 'conflict-alert'];

function createAutomation({ git, gitlab, runClaudeOnce, getConfig, saveConfig, findLocalRepo, fallbackDir }) {
  const st = { log: [], explained: {}, alerted: {}, ...store.loadJson(STATE_PATH, {}) };
  const save = () => { try { store.writeJson(STATE_PATH, st, 1); } catch (e) { console.log('  (could not save the automation log: ' + e.message + ')'); } };
  const running = new Set();

  function log(rule, level, text, mr) {
    st.log.unshift({
      at: new Date().toISOString(), ruleId: rule?.id || null, ruleName: rule?.name || 'Manual', level, text,
      mr: mr ? { iid: mr.iid, title: mr.title, url: mr.url, project: mr.project } : null,
    });
    st.log = st.log.slice(0, 300);
    save();
  }

  const rules = () => (getConfig().automations ||= []);

  // ---------------------------------------------------------------- schedule
  function dueTimes(rule, day) {
    return (rule.schedule?.times || []).map((t) => {
      const [h, m] = String(t).split(':').map(Number);
      const at = new Date(day);
      at.setHours(h || 0, m || 0, 0, 0);
      return at;
    }).sort((a, b) => a - b);
  }
  const skipDay = (rule, d) => rule.schedule?.weekdays && (d.getDay() === 0 || d.getDay() === 6);
  function isDue(rule, now = new Date()) {
    if (!rule.enabled || skipDay(rule, now)) return false;
    const last = rule.lastRun ? new Date(rule.lastRun) : null;
    // A daily rule created at 15:00 must not immediately "catch up" on its 09:30 run.
    const since = last || (rule.createdAt ? new Date(rule.createdAt) : null);
    if (rule.schedule?.kind === 'daily') return dueTimes(rule, now).some((at) => now >= at && (!since || since < at));
    const mins = Math.max(5, Number(rule.schedule?.minutes) || 30);
    return !last || now - last >= mins * 60e3;
  }
  function nextRun(rule, now = new Date()) {
    if (!rule.enabled) return null;
    if (rule.schedule?.kind === 'daily') {
      for (let i = 0; i < 8; i++) {
        const day = new Date(now);
        day.setDate(day.getDate() + i);
        if (skipDay(rule, day)) continue;
        const next = dueTimes(rule, day).find((at) => at > now || (i === 0 && isDue(rule, now)));
        if (next) return next.toISOString();
      }
      return null;
    }
    const mins = Math.max(5, Number(rule.schedule?.minutes) || 30);
    let t = rule.lastRun ? new Date(new Date(rule.lastRun).getTime() + mins * 60e3) : now;
    if (t < now) t = now;
    for (let i = 0; i < 8 && skipDay(rule, t); i++) { t = new Date(t); t.setDate(t.getDate() + 1); t.setHours(0, 0, 0, 0); }
    return t.toISOString();
  }

  // ---------------------------------------------------------------- actions
  // Merge origin/<target> into origin/<source> inside a throwaway worktree, then push to <source>.
  async function updateViaMerge(dir, source, target, { dryRun = false } = {}) {
    const f = await git(dir, ['fetch', 'origin', `+refs/heads/${source}:refs/remotes/origin/${source}`, `+refs/heads/${target}:refs/remotes/origin/${target}`], 180000);
    if (!f.ok) return { ok: false, error: 'git fetch failed: ' + lastLine(f.stderr) };
    const cnt = await git(dir, ['rev-list', '--count', `origin/${source}..origin/${target}`]);
    const behind = Number(cnt.stdout.trim()) || 0;
    if (!behind) return { ok: true, skipped: true, behind: 0, note: 'already up to date' };
    const wt = path.join(os.tmpdir(), `repo-dash-merge-${crypto.randomBytes(4).toString('hex')}`);
    const add = await git(dir, ['worktree', 'add', '--detach', wt, `origin/${source}`], 600000);
    if (!add.ok) return { ok: false, error: 'worktree failed: ' + lastLine(add.stderr) };
    const linked = prepareWorktree(dir, wt);
    try {
      const m = await git(wt, ['merge', '--no-ff', '--no-edit', '-m', `Merge branch '${target}' into ${source}\n\nAuto-update by Repo Dashboard`, `origin/${target}`], 600000);
      if (!m.ok) {
        // Only files git could not merge are a real conflict; anything else (e.g. a commit hook) is reported as-is.
        const unmerged = (await git(wt, ['diff', '--name-only', '--diff-filter=U'])).stdout.trim().split('\n').filter(Boolean);
        await git(wt, ['merge', '--abort']);
        if (unmerged.length) {
          return { ok: false, conflict: true, behind, files: unmerged, error: `Real merge conflict in ${unmerged.length} file(s): ${unmerged.slice(0, 6).join(', ')}${unmerged.length > 6 ? ' …' : ''}` };
        }
        const msg = lastLine(m.stderr + '\n' + m.stdout, 6);
        return { ok: false, behind, error: /husky|hook|commit-msg|pre-commit/i.test(msg) ? `The merge had no conflicts, but your git commit hook stopped the commit:\n${msg}` : `Merge failed: ${msg}` };
      }
      if (dryRun) return { ok: true, dryRun: true, behind, note: 'Test run: the merge works and the commit hook passed. Nothing was pushed.' };
      const p = await git(wt, ['push', 'origin', `HEAD:refs/heads/${source}`], 1200000);
      if (!p.ok) {
        const msg = lastLine(p.stderr + '\n' + p.stdout, 8);
        return { ok: false, behind, error: /husky|hook|lint|pre-push/i.test(msg) ? `The merge was ready, but your pre-push hook (lint) stopped the push:\n${msg}` : `Push failed: ${msg}` };
      }
      return { ok: true, behind, pushed: true };
    } finally {
      if (unlinkPrepared(linked)) {
        await git(dir, ['worktree', 'remove', '--force', wt], 120000);
        await git(dir, ['worktree', 'prune']);
      } else console.log(`  (temporary copy kept, because its node_modules link could not be removed: ${wt})`);
    }
  }
  const lastLine = (s, n = 2) => String(s || '').trim().split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('hint:')).slice(-n).join('\n');

  // Husky keeps its helper folder (.husky/_) and node_modules out of git, so a fresh worktree has neither and
  // the repo's own hooks crash. Copy the helper and link node_modules (a junction — removed again before cleanup,
  // so deleting the worktree can never touch the real node_modules).
  function prepareWorktree(dir, wt) {
    const links = [];
    const husky = path.join(dir, '.husky', '_');
    try { if (fs.existsSync(husky)) fs.cpSync(husky, path.join(wt, '.husky', '_'), { recursive: true }); } catch {}
    const nm = path.join(dir, 'node_modules');
    const link = path.join(wt, 'node_modules');
    try {
      if (fs.existsSync(nm) && !fs.existsSync(link)) { fs.symlinkSync(nm, link, 'junction'); links.push(link); }
    } catch {}
    return links;
  }
  // false = a link is still there, so the worktree must NOT be deleted (deleting it could follow the link).
  function unlinkPrepared(links) {
    let clean = true;
    for (const l of links) {
      try { fs.unlinkSync(l); } catch { try { fs.rmdirSync(l); } catch {} }
      try { fs.lstatSync(l); clean = false; } catch { /* gone */ }
    }
    return clean;
  }

  async function updateMr(creds, mr, { strategy = 'merge', dryRun = false } = {}) {
    if (mr.conflicts) return { ok: false, conflict: true, error: 'This merge request has conflicts.' };
    if (strategy === 'rebase') {
      if (dryRun) return { ok: true, dryRun: true, note: 'Test run: the rebase request was not sent to GitLab.' };
      await gitlab.rebaseMr(creds, mr.projectId, mr.iid);
      return { ok: true, rebased: true, behind: mr.behind };
    }
    const local = await findLocalRepo(mr.project);
    if (!local) return { ok: false, error: `No local copy of “${mr.project}” was found in your folders (it is needed for the merge).` };
    return updateViaMerge(local.dir, mr.source, mr.target, { dryRun });
  }

  async function explainPipeline(creds, mr, model) {
    const jobs = await gitlab.failedJobLogs(creds, mr.projectId, mr.pipeline.id);
    if (!jobs.length) return null;
    const local = await findLocalRepo(mr.project);
    const prompt =
      `A GitLab CI pipeline failed for merge request !${mr.iid} "${mr.title}" (${mr.source} → ${mr.target}) in project ${mr.project}.\n` +
      `Explain briefly: 1) the root cause, 2) the exact fix (files/commands), 3) whether it is caused by this MR or is flaky/infra.\n` +
      `Reply in short, simple English that a beginner can understand. Max 12 lines. No preamble.\n\n` +
      jobs.map((j) => `=== Failed job: ${j.name} (stage ${j.stage}) ===\n${j.log}`).join('\n\n');
    return { text: await runClaudeOnce(local?.dir || fallbackDir, prompt, model || 'haiku'), jobs: jobs.map((j) => ({ name: j.name, url: j.url })) };
  }

  // ---------------------------------------------------------------- run a rule
  async function runRule(rule, { dryRun = false, manual = false } = {}) {
    if (running.has(rule.id)) return { ok: false, error: 'This automation is already running.' };
    // lastRun goes on the rule that is in the config *now*: it may have been edited while this run was going.
    const markRun = () => {
      const cur = rules().find((r) => r.id === rule.id);
      if (!cur) return;
      cur.lastRun = new Date().toISOString();
      saveConfig();
    };
    const creds = gitlab.loadSecrets();
    if (!creds) {
      log(rule, 'error', 'GitLab is not connected.');
      if (!dryRun) markRun(); // otherwise the scheduler would try (and log this) again every minute
      return { ok: false, error: 'GitLab is not connected.' };
    }
    running.add(rule.id);
    const o = rule.options || {};
    const dry = dryRun || !!o.dryRun;
    let acted = 0;
    try {
      const mine = await gitlab.myMrs(creds, true);
      const filter = String(o.projects || '').toLowerCase().split(',').map((x) => x.trim()).filter(Boolean);
      const mrs = mine.authored.filter((mr) => (!filter.length || filter.some((f) => mr.project.toLowerCase().includes(f))) && !(o.skipDraft && mr.draft));
      if (rule.type === 'update-behind') {
        const min = Math.max(1, Number(o.minBehind) || 1);
        for (const mr of mrs) {
          if (mr.behind == null || mr.behind < min || mr.rebaseInProgress) continue;
          if (mr.conflicts) { log(rule, 'info', `!${mr.iid} is ${mr.behind} commits behind but has conflicts — skipped`, mr); continue; }
          try {
            const r = await updateMr(creds, mr, { strategy: o.strategy || 'merge', dryRun: dry });
            if (r.ok && !r.skipped) acted++;
            log(rule, r.ok ? (r.dryRun ? 'info' : 'action') : r.conflict ? 'alert' : 'error',
              r.ok
                ? r.skipped ? `!${mr.iid} already up to date` : r.dryRun ? `[test run] !${mr.iid} is ${r.behind ?? mr.behind} commits behind — it can be updated (${o.strategy || 'merge'})` : r.rebased ? `!${mr.iid}: GitLab rebase started (it was ${mr.behind} commits behind)` : `!${mr.iid}: merged ${mr.target} into it and pushed (${r.behind} commits)`
                : `!${mr.iid} was not updated: ${r.error}`, mr);
          } catch (e) { log(rule, 'error', `!${mr.iid}: ${e.message}`, mr); }
        }
      } else if (rule.type === 'pipeline-explain') {
        for (const mr of mrs) {
          if (mr.pipeline?.status !== 'failed' || !mr.pipeline.id || st.explained[mr.pipeline.id]) continue;
          if (dry) { log(rule, 'info', `[test run] !${mr.iid} pipeline failed — the AI would explain it`, mr); continue; }
          try {
            const r = await explainPipeline(creds, mr, o.model);
            if (!r) continue;
            st.explained[mr.pipeline.id] = { at: new Date().toISOString(), iid: mr.iid, project: mr.project, text: r.text, jobs: r.jobs };
            acted++;
            log(rule, 'alert', `!${mr.iid} pipeline failed — AI: ${r.text.split('\n').find((l) => l.trim()) || ''}`, mr);
          } catch (e) { log(rule, 'error', `!${mr.iid}: AI could not explain the failure: ${e.message}`, mr); }
        }
        const keys = Object.keys(st.explained);
        if (keys.length > 200) for (const k of keys.slice(0, keys.length - 200)) delete st.explained[k];
      } else if (rule.type === 'conflict-alert') {
        for (const mr of mrs) {
          const k = `${mr.project}!${mr.iid}@${mr.updated}`;
          if (!mr.conflicts || st.alerted[k]) continue;
          // A test run only reports: it must not use up the real alert for later.
          if (dry) {
            if (st.alerted[`test:${k}`] && !manual) continue; // the schedule logs each conflict once
            st.alerted[`test:${k}`] = Date.now();
            acted++;
            log(rule, 'info', `[test run] !${mr.iid} has a merge conflict — you would get an alert`, mr);
            continue;
          }
          st.alerted[k] = Date.now();
          acted++;
          log(rule, 'alert', `!${mr.iid} has a merge conflict (${mr.source} → ${mr.target}). You need to fix it by hand.`, mr);
        }
      }
      if (!acted && manual) log(rule, 'info', 'Nothing to do right now.');
      return { ok: true, acted };
    } catch (e) {
      log(rule, 'error', e.message);
      return { ok: false, error: e.message };
    } finally {
      running.delete(rule.id);
      if (!dryRun) markRun();
      save();
    }
  }

  // ---------------------------------------------------------------- scheduler
  async function tick() {
    for (const rule of rules()) {
      if (isDue(rule)) runRule(rule).catch(() => {});
    }
  }
  const timer = setInterval(() => tick().catch(() => {}), 60e3);
  timer.unref?.();
  setTimeout(() => tick().catch(() => {}), 15e3).unref?.();

  // ---------------------------------------------------------------- API helpers
  function normalizeRule(r, prev) {
    if (!RULE_TYPES.includes(r.type)) throw Object.assign(new Error('Unknown automation type'), { status: 400 });
    const kind = r.schedule?.kind === 'daily' ? 'daily' : 'interval';
    const times = (Array.isArray(r.schedule?.times) ? r.schedule.times : String(r.schedule?.times || '').split(','))
      .map((t) => String(t).trim()).filter((t) => /^([01]?\d|2[0-3]):[0-5]\d$/.test(t)).slice(0, 12);
    if (kind === 'daily' && !times.length) throw Object.assign(new Error('Please enter at least one time (for example 09:30).'), { status: 400 });
    const o = r.options || {};
    return {
      id: prev?.id || 'auto-' + crypto.randomBytes(4).toString('hex'),
      name: String(r.name || '').trim().slice(0, 80) || r.type,
      type: r.type,
      enabled: r.enabled !== false,
      schedule: { kind, minutes: Math.max(5, Math.min(1440, Number(r.schedule?.minutes) || 30)), times, weekdays: !!r.schedule?.weekdays },
      options: {
        strategy: o.strategy === 'rebase' ? 'rebase' : 'merge',
        minBehind: Math.max(1, Math.min(10000, Number(o.minBehind) || 1)),
        skipDraft: o.skipDraft !== false,
        dryRun: !!o.dryRun,
        projects: String(o.projects || '').slice(0, 300),
        model: /^[A-Za-z0-9._:-]{1,60}$/.test(o.model || '') ? o.model : 'haiku',
      },
      lastRun: prev?.lastRun || null,
      createdAt: prev ? prev.createdAt || null : new Date().toISOString(),
    };
  }
  return {
    list: () => ({ rules: rules().map((r) => ({ ...r, nextRun: nextRun(r), running: running.has(r.id) })), log: st.log, explained: st.explained }),
    save(rule) {
      const list = rules();
      const i = list.findIndex((r) => r.id === rule.id);
      const n = normalizeRule(rule, i >= 0 ? list[i] : null);
      if (i >= 0) list[i] = n; else list.push(n);
      saveConfig();
      return n;
    },
    remove(id) {
      const cfg = getConfig();
      cfg.automations = rules().filter((r) => r.id !== id);
      saveConfig();
    },
    run(id, opts) {
      const r = rules().find((x) => x.id === id);
      if (!r) throw Object.assign(new Error('Automation not found'), { status: 404 });
      return runRule(r, { ...opts, manual: true });
    },
    clearLog() { st.log = []; save(); },
    updateMr: async (mr, opts) => {
      const creds = gitlab.loadSecrets();
      const r = await updateMr(creds, mr, opts);
      log(null, r.ok ? 'action' : 'error', r.ok ? (r.dryRun ? `[test run] !${mr.iid}: ${r.note}` : r.skipped ? `!${mr.iid} already up to date` : r.rebased ? `!${mr.iid}: rebase started` : `!${mr.iid}: merged ${mr.target} into it and pushed`) : `!${mr.iid}: ${r.error}`, mr);
      return r;
    },
    explainPipeline: async (mr, model) => {
      const creds = gitlab.loadSecrets();
      const r = await explainPipeline(creds, mr, model);
      if (r && mr.pipeline?.id) { st.explained[mr.pipeline.id] = { at: new Date().toISOString(), iid: mr.iid, project: mr.project, text: r.text, jobs: r.jobs }; save(); }
      return r;
    },
    _updateViaMerge: updateViaMerge, // exposed for tests
    _isDue: isDue,
    _nextRun: nextRun,
  };
}

module.exports = { createAutomation, RULE_TYPES };
