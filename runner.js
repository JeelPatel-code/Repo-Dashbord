// Run panel: find runnable projects in a folder (ASP.NET Core APIs, SharpSync, Angular apps, Python apps) and start / stop
// them as background processes with live logs — so you don't need Visual Studio open just to run things.
'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const visualStudio = require('./vs-attach');
const python = require('./python-project');

const MAX_LOG_LINES = 4000;

function createRunner({ cleanEnv, listSubmodules }) {
  // profileId -> { proc, status, lines, clients, startedAt, endedAt, exitCode, profile }
  // (an entry with status "idle" only holds the log listeners of a project that has not been started yet)
  const procs = new Map();
  const startingNow = new Set(); // ids whose start is still checking the port (double-click guard)

  // ---------------------------------------------------------------- discovery
  const readJson = async (f) => {
    try { return JSON.parse((await fsp.readFile(f, 'utf8')).replace(/^﻿/, '').replace(/\/\/[^\n"]*$/gm, '')); } catch { return null; }
  };
  const id = (...parts) => crypto.createHash('sha1').update(parts.join('|')).digest('hex').slice(0, 12);

  // Read the databases SharpSync will touch from its App.config — server and database names only, never passwords.
  async function sharpSyncInfo(projDir) {
    const text = await fsp.readFile(path.join(projDir, 'App.config'), 'utf8').catch(() => '');
    const dbs = [];
    for (const m of text.matchAll(/<add\s+name="([^"]+)"[^>]*connectionString="([^"]*)"/gi)) {
      if (/LocalSqlServer|Mongo/i.test(m[1])) continue;
      const cs = m[2];
      const get = (k) => (cs.match(new RegExp(`(?:^|;)\\s*(?:${k})\\s*=\\s*([^;]*)`, 'i')) || [])[1] || '';
      dbs.push({ name: m[1], server: get('data source|server|address'), database: get('initial catalog|database') });
    }
    const key = (k) => (text.match(new RegExp(`key="${k}"\\s+value="([^"]*)"`, 'i')) || [])[1] || '';
    return { dbs, dummyRun: key('DummyRun'), fromScratch: key('FromScratch'), releaseChannel: key('ReleaseChannel'), environment: key('Environment') };
  }
  async function regionsOf(repoDir) {
    const t = await fsp.readFile(path.join(repoDir, 'Directory.Build.props'), 'utf8').catch(() => '');
    const m = t.match(/<Regions>([^<]*)<\/Regions>/);
    return m ? m[1].split(';').map((x) => x.trim()).filter(Boolean) : [];
  }

  async function scanRepo(ws, rel, subPaths = new Set()) {
    const repoDir = path.resolve(ws.path, rel || '.');
    const out = [];
    const ents = await fsp.readdir(repoDir, { withFileTypes: true }).catch(() => []);
    for (const e of ents) {
      if (!e.isDirectory() || e.name.startsWith('.') || /^(bin|obj|node_modules|Backup\d*)$/i.test(e.name)) continue;
      const projDir = path.join(repoDir, e.name);
      const files = await fsp.readdir(projDir).catch(() => []);
      const csproj = files.find((f) => f.endsWith('.csproj'));
      if (!csproj) continue;
      const xml = await fsp.readFile(path.join(projDir, csproj), 'utf8').catch(() => '');
      const sdk = (xml.match(/<Project\s+Sdk="([^"]+)"/) || [])[1] || '';
      if (!sdk) continue; // old .NET Framework projects need Visual Studio / IIS Express
      const csprojPath = path.join(projDir, csproj);
      if (sdk === 'Microsoft.NET.Sdk.Web') {
        const ls = await readJson(path.join(projDir, 'Properties', 'launchSettings.json'));
        for (const [name, p] of Object.entries(ls?.profiles || {})) {
          if (p.commandName !== 'Project') continue;
          const url = String(p.applicationUrl || '').split(';')[0] || '';
          out.push({
            id: id(ws.id, rel, e.name, name), wsId: ws.id, repo: rel || '', kind: 'dotnet-web', name: e.name,
            assembly: (xml.match(/<AssemblyName>([^<$]+)</) || [])[1] || csproj.replace(/\.csproj$/i, ''),
            detail: `dotnet run · profile "${name}"${url ? ' · ' + url : ''}`, url, port: Number((url.match(/:(\d+)/) || [])[1]) || null,
            cwd: projDir, cmd: 'dotnet', args: ['run', '--project', csprojPath, '--launch-profile', name, '--no-launch-browser'],
          });
        }
      } else if (/WindowsServices/i.test(e.name) && /<OutputType>\s*WinExe/i.test(xml)) {
        const tf = 'net10.0';
        const outDir = path.join(projDir, 'bin', 'Debug', tf);
        const asm = (xml.match(/<AssemblyName>([^<]+)</) || [])[1] || csproj.replace(/\.csproj$/i, '');
        out.push({
          id: id(ws.id, rel, e.name), wsId: ws.id, repo: rel || '', kind: 'windows-service', name: e.name, assembly: asm,
          detail: `dotnet build -f ${tf} → run ${asm}.exe in dashboard mode`, cwd: projDir,
          steps: [
            { label: 'Build', cwd: projDir, cmd: 'dotnet', args: ['build', csprojPath, '-f', tf, '-c', 'Debug'] },
            { label: 'Run service', cwd: outDir, cmd: path.join(outDir, `${asm}.exe`), args: ['--dashboard'] },
          ],
        });
      } else if (/SharpSync/i.test(e.name) && /<OutputType>\s*Exe/i.test(xml)) {
        const fws = (xml.match(/<TargetFrameworks?>([^<]*)</) || [])[1] || '';
        const tf = fws.split(';').map((x) => x.trim()).filter(Boolean).find((x) => /^net\d+\.\d/.test(x)) || 'net472';
        const asm = (xml.match(/<AssemblyName>([^<]+)</) || [])[1] || csproj.replace(/\.csproj$/i, '');
        const outDir = path.join(projDir, 'bin', 'Debug', tf);
        // SharpSync loads its DLLs and Scripts/ from the *current folder*, so it must be built first and then
        // started from its output folder (exactly what its README says) — "dotnet run" would start it in the
        // project folder and fail with "Could not load SharpSync.Data.dll".
        out.push({
          id: id(ws.id, rel, e.name), wsId: ws.id, repo: rel || '', kind: 'sharpsync', name: e.name,
          assembly: asm,
          detail: `dotnet build -f ${tf} → run ${asm}.exe from bin\\Debug\\${tf} · runs SQL scripts on the databases in App.config`,
          cwd: projDir,
          steps: [
            { label: 'Build', cwd: projDir, cmd: 'dotnet', args: ['build', csprojPath, '-f', tf, '-c', 'Debug'], regionArg: true },
            { label: 'Run SharpSync', cwd: outDir, cmd: path.join(outDir, `${asm}.exe`), args: [] },
          ],
          regions: await regionsOf(repoDir), options: true,
        });
      }
    }
    // Angular / Node apps: npm start
    const pkg = await readJson(path.join(repoDir, 'package.json'));
    if (pkg?.scripts?.start) {
      const script = String(pkg.scripts.start);
      const ng = /\bng serve\b/.test(script);
      const port = ng ? Number((script.match(/--port[=\s]+(\d{2,5})/) || [])[1]) || 4200 : null;
      out.push({
        id: id(ws.id, rel, 'npm-start'), wsId: ws.id, repo: rel || '', kind: 'npm', name: path.basename(repoDir),
        detail: `npm start → ${script.slice(0, 80)}`, cwd: repoDir, cmd: 'npm', args: ['run', 'start'],
        url: port ? `http://localhost:${port}` : '', port,
      });
    }
    // Python apps (Django, FastAPI, Flask, Streamlit, scripts): the repo itself, or else its first-level folders.
    const pyBase = (sub) => ({ id: id(ws.id, rel, sub, 'python'), wsId: ws.id, repo: rel || '', name: sub || path.basename(repoDir) });
    const rootPy = await python.profileFor(repoDir, pyBase(''));
    if (rootPy) out.push(rootPy);
    else {
      for (const e of ents) {
        if (!e.isDirectory() || python.SKIP_DIR.test(e.name) || python.VENV_NAMES.includes(e.name)) continue;
        const sub = path.join(repoDir, e.name);
        if (subPaths.has(path.relative(path.resolve(ws.path), sub).replace(/\\/g, '/'))) continue; // a submodule is scanned on its own
        const p = await python.profileFor(sub, pyBase(e.name));
        if (p) out.push(p);
      }
    }
    return out;
  }

  const profileCache = new Map(); // wsId -> { t, list }
  async function profiles(ws, force) {
    const hit = profileCache.get(ws.id);
    if (!force && hit && Date.now() - hit.t < 60e3) return hit.list.map((p) => (p.kind === 'python' ? python.describe(p) : p));
    const subs = await listSubmodules(ws.path).catch(() => []);
    const subPaths = new Set(subs.map((s) => s.path.replace(/\\/g, '/').replace(/\/$/, '')));
    const list = (await Promise.all(['', ...subs.map((s) => s.path)].map((r) => scanRepo(ws, r, r ? new Set() : subPaths)))).flat();
    for (const p of list) if (p.kind === 'sharpsync') p.info = await sharpSyncInfo(p.cwd);
    for (const p of list) p.folder = path.resolve(ws.path); // where its Visual Studio solution lives
    profileCache.set(ws.id, { t: Date.now(), list });
    return list;
  }

  // ---------------------------------------------------------------- processes
  const portOpen = (port, host) => new Promise((resolve) => {
    const s = net.connect({ port, host });
    s.setTimeout(700);
    s.on('connect', () => { s.destroy(); resolve(true); });
    s.on('timeout', () => { s.destroy(); resolve(false); });
    s.on('error', () => resolve(false));
  });
  // "localhost" can mean IPv4 or IPv6 (Angular's dev server often listens on ::1 only), so both are checked.
  const portBusy = async (port) => !!port && (await Promise.all([portOpen(port, '127.0.0.1'), portOpen(port, '::1')])).some(Boolean);

  function push(entry, stream, text) {
    const lines = text.replace(/\r/g, '').split('\n');
    if (entry.partial[stream]) lines[0] = entry.partial[stream] + lines[0];
    entry.partial[stream] = lines.pop();
    for (const l of lines) addLine(entry, stream, l);
  }
  function addLine(entry, stream, text) {
    const line = { t: Date.now(), s: stream, text: text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '') };
    entry.lines.push(line);
    if (entry.lines.length > MAX_LOG_LINES) entry.lines.splice(0, entry.lines.length - MAX_LOG_LINES);
    const data = `data: ${JSON.stringify({ line })}\n\n`;
    for (const c of entry.clients) c.write(data);
  }
  function broadcast(entry) {
    const data = `data: ${JSON.stringify({ status: summary(entry) })}\n\n`;
    for (const c of entry.clients) c.write(data);
  }
  function summary(e) {
    return { id: e.profile.id, status: e.status, startedAt: e.startedAt, endedAt: e.endedAt, exitCode: e.exitCode, ready: e.ready, setup: !!e.profile.setup, name: e.profile.name, wsId: e.profile.wsId, repo: e.profile.repo };
  }

  function watchServiceLogs(entry, dir) {
    entry.logWatch = [];
    for (const name of ['log.txt', 'email-queue-log.txt']) {
      const file = path.join(dir, name);
      let offset = fs.existsSync(file) ? fs.statSync(file).size : 0;
      let partial = '';
      const listener = async (now) => {
        if (now.size < offset) { offset = 0; partial = ''; }
        if (now.size <= offset || now.size - offset > 1024 * 1024) { offset = now.size; return; }
        const from = offset;
        offset = now.size;
        try {
          const handle = await fsp.open(file, 'r');
          const buffer = Buffer.alloc(now.size - from);
          try { await handle.read(buffer, 0, buffer.length, from); } finally { await handle.close(); }
          const lines = (partial + buffer.toString('utf8')).replace(/\r/g, '').split('\n');
          partial = lines.pop();
          for (const line of lines) addLine(entry, 'out', `[${name}] ${line}`);
        } catch (e) { addLine(entry, 'sys', `Could not read ${name}: ${e.message}`); }
      };
      fs.watchFile(file, { interval: 1000 }, listener);
      entry.logWatch.push({ file, listener });
    }
  }

  async function start(profile, opts = {}) {
    if (startingNow.has(profile.id) || procs.get(profile.id)?.proc) throw Object.assign(new Error('It is already running.'), { status: 409 });
    startingNow.add(profile.id);
    try { return await startNow(profile, opts); } finally { startingNow.delete(profile.id); }
  }
  async function startNow(profile, opts) {
    // Python: the interpreter, command and .env values are worked out at each start, so new settings / a new venv apply.
    if (profile.kind === 'python' && !profile.setup) profile = { ...profile, ...(await python.prepareStart(profile)) };
    if (profile.port && !opts.ignorePort && (await portBusy(profile.port))) {
      throw Object.assign(new Error(`Port ${profile.port} is already in use — it may already be running in Visual Studio or in another folder.`), { status: 409, portBusy: true });
    }
    if (opts.region && !/^[A-Za-z]{2,10}$/.test(opts.region)) throw Object.assign(new Error('Invalid region'), { status: 400 });
    // A profile is one command, or several steps that run one after another (e.g. build, then run the exe).
    const steps = (profile.steps || [{ cwd: profile.cwd, cmd: profile.cmd, args: profile.args, regionArg: profile.kind === 'sharpsync' }])
      .map((s) => ({ ...s, args: [...s.args, ...(s.regionArg && opts.region ? [`-p:Region=${opts.region}`] : [])] }));
    // Read again here: a log stream may have opened while the port was being checked.
    const entry = procs.get(profile.id) || { profile, lines: [], clients: new Set(), partial: {} };
    entry.profile = profile;
    entry.partial = {};
    entry.status = 'starting';
    entry.ready = false;
    entry.startedAt = Date.now();
    entry.endedAt = null;
    entry.exitCode = null;
    procs.set(profile.id, entry);
    const env = { ...cleanEnv(), DOTNET_CLI_TELEMETRY_OPTOUT: '1', DOTNET_NOLOGO: '1', FORCE_COLOR: '0', NG_CLI_ANALYTICS: 'false' };
    if (profile.env) {
      const { __PATH_PREFIX: prefix, ...extra } = profile.env;
      Object.assign(env, extra);
      if (prefix) {
        const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
        env[key] = prefix + path.delimiter + (env[key] || '');
      }
    }
    for (const note of profile.notes || []) addLine(entry, 'sys', note);

    const finish = (code) => {
      if (entry.stopTimer) { clearTimeout(entry.stopTimer); entry.stopTimer = null; }
      for (const { file, listener } of entry.logWatch || []) fs.unwatchFile(file, listener);
      entry.logWatch = [];
      entry.proc = null;
      entry.exitCode = code;
      entry.endedAt = Date.now();
      entry.status = entry.status === 'stopping' ? 'stopped' : code === 0 ? 'exited' : 'failed';
      addLine(entry, 'sys', entry.status === 'stopped' ? '■ Stopped' : code === 0 ? '■ Finished (exit code 0)' : `■ Process ended (exit code ${code})`);
      broadcast(entry);
    };
    const runStep = (i) => {
      const step = steps[i];
      if (steps.length > 1) addLine(entry, 'sys', `— Step ${i + 1} of ${steps.length}: ${step.label || step.cmd} —`);
      addLine(entry, 'sys', `▶ ${step.cmd} ${step.args.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ')}   (in ${step.cwd})`);
      if (!fs.existsSync(step.cwd)) { addLine(entry, 'sys', `✗ Folder not found: ${step.cwd}`); return finish(1); }
      const useShell = step.cmd === 'npm'; // npm is a .cmd on Windows; its arguments here are fixed, never user text
      const proc = spawn(step.cmd, step.args, { cwd: step.cwd, env, windowsHide: true, shell: useShell });
      entry.proc = proc;
      entry.lastStep = i === steps.length - 1;
      if (profile.kind === 'windows-service' && entry.lastStep) watchServiceLogs(entry, step.cwd);
      // Every start of a .NET app gets the Visual Studio debugger (it waits while "dotnet run" builds).
      if (entry.lastStep && profile.assembly) attachDebugger(entry, 600);
      if (entry.status !== 'stopping') entry.status = 'running';
      broadcast(entry);
      // Decode as a stream, so a character split across two chunks is not garbled.
      proc.stdout.setEncoding('utf8');
      proc.stderr.setEncoding('utf8');
      const onOut = (stream) => (text) => {
        push(entry, stream, text);
        // Mark "ready" when the app says it is listening (only for the last step).
        if (i === steps.length - 1 && !entry.ready && /Now listening on|Application started|compiled successfully|Local:\s+http|Execution completed|Completed successfully|Dashboard service ready|Uvicorn running on|Application startup complete|Running on http|Starting development server at|You can now view your Streamlit app|Local URL:\s+http|Serving on http/i.test(text)) {
          entry.ready = true;
          broadcast(entry);
        }
      };
      proc.stdout.on('data', onOut('out'));
      proc.stderr.on('data', onOut('err'));
      proc.on('error', (e) => addLine(entry, 'sys', `✗ Could not start: ${e.message}`));
      proc.on('close', (code) => {
        for (const s of ['out', 'err']) if (entry.partial[s]) addLine(entry, s, entry.partial[s]);
        entry.partial = {};
        if (entry.status !== 'stopping' && code === 0 && i < steps.length - 1) {
          addLine(entry, 'sys', `✓ ${step.label || 'Step'} finished`);
          return runStep(i + 1);
        }
        if (code !== 0 && i < steps.length - 1 && entry.status !== 'stopping') addLine(entry, 'sys', `✗ ${step.label || 'Step'} failed — the next step was not started`);
        finish(code);
      });
    };
    runStep(0);
    return summary(entry);
  }

  // sync = wait until the processes are gone (used when the dashboard itself is closing).
  function stop(profileId, { sync = false } = {}) {
    const e = procs.get(profileId);
    if (!e || !e.proc) return false;
    e.status = 'stopping';
    broadcast(e);
    if (!sync && e.profile.kind === 'windows-service' && e.lastStep && e.proc.stdin?.writable) {
      e.proc.stdin.end('\n');
      e.stopTimer = setTimeout(() => {
        if (e.proc && process.platform === 'win32') spawn('taskkill', ['/pid', String(e.proc.pid), '/T', '/F'], { windowsHide: true });
      }, 5000);
      return true;
    }
    // Kill the whole tree: "dotnet run" starts the real app as a child process.
    if (process.platform === 'win32') (sync ? spawnSync : spawn)('taskkill', ['/pid', String(e.proc.pid), '/T', '/F'], { windowsHide: true });
    else e.proc.kill('SIGTERM');
    return true;
  }

  // One attempt per started process; a second request while it runs gets the same answer.
  function attachDebugger(entry, waitSeconds) {
    const rootPid = entry.proc.pid;
    if (entry.attach?.rootPid !== rootPid || entry.attach.done) {
      const { assembly, folder, cwd } = entry.profile;
      const attempt = { rootPid, done: false };
      attempt.result = visualStudio.attach({ rootPid, assembly, folder, project: cwd, waitSeconds }).then((r) => {
        attempt.done = true;
        if (entry.proc?.pid === rootPid) addLine(entry, 'sys', r.message);
        return r;
      });
      entry.attach = attempt;
    }
    return entry.attach.result;
  }

  async function debug(profileId) {
    const e = procs.get(profileId);
    if (!e?.proc) throw Object.assign(new Error('Start the project first.'), { status: 409 });
    if (!e.profile.assembly) throw Object.assign(new Error('Only .NET projects can be debugged in Visual Studio.'), { status: 400 });
    if (!e.lastStep) throw Object.assign(new Error('It is still building. The debugger attaches by itself when the app starts.'), { status: 409 });
    const r = await attachDebugger(e, 60);
    if (!r.ok) throw Object.assign(new Error(r.message), { status: 409 });
    return r;
  }

  function stream(profileId, req, res) {
    // Also listen to a project that has not been started yet — its output must reach this page once it starts.
    let e = procs.get(profileId);
    if (!e) {
      e = { profile: { id: profileId }, status: 'idle', lines: [], clients: new Set(), partial: {} };
      procs.set(profileId, e);
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write(`data: ${JSON.stringify({ status: summary(e), history: e.lines })}\n\n`);
    e.clients.add(res);
    const ping = setInterval(() => res.write(': ping\n\n'), 20000);
    req.on('close', () => {
      clearInterval(ping);
      e.clients.delete(res);
      if (e.status === 'idle' && !e.clients.size && procs.get(profileId) === e) procs.delete(profileId);
    });
  }

  return {
    profiles,
    findProfile: async (ws, profileId) => (await profiles(ws)).find((p) => p.id === profileId) || (await profiles(ws, true)).find((p) => p.id === profileId),
    start,
    stop,
    stream,
    clearLog(profileId) { const e = procs.get(profileId); if (e) e.lines = []; },
    statuses: () => [...procs.values()].filter((e) => e.status !== 'idle').map(summary),
    activeCount: () => [...procs.values()].filter((e) => e.proc).length,
    stopAll(opts) { for (const id of procs.keys()) stop(id, opts); },
    sharpSyncInfo,
    debug,
    // Python setup (create the venv, install packages) runs like a start, so its output shows in the same live log.
    async setup(profile, steps) {
      return start({ ...profile, steps, port: null, setup: true, url: '', notes: [], env: { PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8', PIP_DISABLE_PIP_VERSION_CHECK: '1', PIP_PROGRESS_BAR: 'off' } });
    },
    isActive: (profileId) => !!procs.get(profileId)?.proc,
    portBusy,
  };
}

module.exports = { createRunner };
