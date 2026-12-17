// Python projects for the Run tab: find them, work out how to start them, check their environment
// (Python, virtual environment, dependencies, .env values) and build the setup / start commands.
// Windows is the main target, so the virtual environment's Scripts\python.exe and the "py" launcher come first.
'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { spawn } = require('child_process');
const store = require('./store');

const WIN = process.platform === 'win32';
const SETTINGS_FILE = store.dataFile('python-settings.json');
const VENV_NAMES = ['.venv', 'venv', 'env', '.env', 'virtualenv'];
const SKIP_DIR = /^(\.|__pycache__$|node_modules$|site-packages$|dist$|build$|bin$|obj$|htmlcov$|migrations$|static$|templates$|media$|docs?$|tests?$)/i;
const MARKERS = ['pyproject.toml', 'requirements.txt', 'setup.py', 'setup.cfg', 'Pipfile', 'manage.py', 'environment.yml'];
const ENV_EXAMPLES = ['.env.example', '.env.sample', '.env.template', '.env.dist', 'example.env', 'sample.env'];
const DEFAULT_PORT = { django: 8000, fastapi: 8000, flask: 5000, streamlit: 8501 };
const FRAMEWORK_LABEL = { django: 'Django', fastapi: 'FastAPI', flask: 'Flask', streamlit: 'Streamlit', script: 'Script' };

const fail = (status, message) => Object.assign(new Error(message), { status });
const exists = (p) => fsp.access(p).then(() => true, () => false);
const isFile = (p) => fsp.stat(p).then((s) => s.isFile(), () => false);
const readText = (p, max = 256 * 1024) => fsp.readFile(p, 'utf8').then((t) => t.slice(0, max), () => '');
// PEP 503: "Django_Rest-Framework" and "django.rest.framework" are the same package.
const normName = (n) => String(n).toLowerCase().replace(/[-_.]+/g, '-');

// ---------------------------------------------------------------- settings the user can override
function allSettings() { return store.loadJson(SETTINGS_FILE, {}); }
function settingsOf(id) { return allSettings()[id] || {}; }
function saveSettings(profile, input) {
  const s = {};
  const command = String(input.command || '').trim();
  if (command.length > 2000) throw fail(400, 'The start command is too long.');
  if (command) s.command = command;
  if (input.port !== undefined && input.port !== null && String(input.port).trim() !== '') {
    const port = Number(input.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw fail(400, 'The port must be a number from 1 to 65535.');
    s.port = port;
  }
  const python = String(input.python || '').trim().replace(/^"(.*)"$/, '$1');
  if (python) {
    if (!path.isAbsolute(python) || !fs.existsSync(python) || !fs.statSync(python).isFile()) throw fail(400, `Python was not found at ${python}. Give the full path to python.exe.`);
    s.python = python;
  }
  const envFile = String(input.envFile || '').trim();
  if (envFile) {
    if (path.isAbsolute(envFile) || envFile.split(/[\\/]/).includes('..')) throw fail(400, 'The .env file must be inside the project folder.');
    s.envFile = envFile.replace(/\\/g, '/');
  }
  if (input.loadEnv === false) s.loadEnv = false;
  const all = allSettings();
  if (Object.keys(s).length) all[profile.id] = s; else delete all[profile.id];
  store.writeJson(SETTINGS_FILE, all);
  return s;
}

// ---------------------------------------------------------------- small parsers
// Split a command line the way a user types it: spaces separate arguments, "double" or 'single' quotes keep them together.
function splitArgs(text) {
  const out = [];
  let cur = '', quote = '', has = false;
  for (const c of String(text)) {
    if (quote) { if (c === quote) quote = ''; else cur += c; continue; }
    if (c === '"' || c === "'") { quote = c; has = true; continue; }
    if (/\s/.test(c)) { if (has || cur) out.push(cur); cur = ''; has = false; continue; }
    cur += c;
  }
  if (quote) throw fail(400, 'The start command has a quote that is not closed.');
  if (has || cur) out.push(cur);
  return out;
}

// KEY=value lines of a .env file (comments, "export" and quotes handled). Returns [{ key, value }].
function parseDotenv(text) {
  const out = [];
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2].trim();
    if (/^(['"]).*\1$/s.test(v)) v = v.slice(1, -1);
    else v = v.replace(/\s+#.*$/, '');
    out.push({ key: m[1], value: v });
  }
  return out;
}

// Top-level section of a TOML file as text (good enough for dependency lists; no full TOML parser needed).
function tomlSection(text, name) {
  const lines = String(text).split(/\r?\n/);
  const start = lines.findIndex((l) => l.trim() === `[${name}]`);
  if (start < 0) return '';
  const body = [];
  for (const l of lines.slice(start + 1)) {
    if (/^\s*\[\[?[A-Za-z0-9_.\-\s]+\]\]?\s*(#.*)?$/.test(l)) break; // the next [table] header
    body.push(l);
  }
  return body.join('\n');
}
// Names of the packages a requirement line asks for: "Django>=4.2 ; python_version>'3'" → "django".
const reqName = (line) => (String(line).trim().match(/^([A-Za-z0-9][A-Za-z0-9._-]*)/) || [])[1];

async function requirementsNames(file, seen = new Set()) {
  if (seen.has(file) || seen.size > 5) return [];
  seen.add(file);
  const names = [];
  for (const raw of (await readText(file)).split(/\r?\n/)) {
    const line = raw.replace(/(^|\s)#.*$/, '').trim();
    if (!line) continue;
    const inc = line.match(/^(?:-r|--requirement)[\s=]+(.+)$/);
    if (inc) { names.push(...await requirementsNames(path.resolve(path.dirname(file), inc[1].trim()), seen)); continue; }
    if (line.startsWith('-') || /^(git\+|https?:|file:|\.|\/)/.test(line)) continue; // options, editable installs, URLs, paths
    const n = reqName(line);
    if (n) names.push(n);
  }
  return names;
}

// What the project says it needs, and how it is managed (uv, Poetry, Pipenv, pip).
async function dependencyInfo(dir) {
  const pyproject = await readText(path.join(dir, 'pyproject.toml'));
  const pipfile = await readText(path.join(dir, 'Pipfile'));
  let manager = 'pip', source = '', names = [];
  if (pyproject && await exists(path.join(dir, 'uv.lock'))) manager = 'uv';
  else if (pyproject && (/^\[tool\.poetry\]/m.test(pyproject) || await exists(path.join(dir, 'poetry.lock')))) manager = 'poetry';
  else if (pipfile) manager = 'pipenv';
  if (await exists(path.join(dir, 'requirements.txt'))) {
    source = 'requirements.txt';
    names = await requirementsNames(path.join(dir, 'requirements.txt'));
  }
  if (!names.length && pyproject) {
    // PEP 621: dependencies = ["fastapi>=0.110", "uvicorn[standard]"]
    const proj = tomlSection(pyproject, 'project');
    // Quoted strings until the closing ] (a ] inside quotes, as in "uvicorn[standard]", does not end the list).
    const open = proj.match(/^\s*dependencies\s*=\s*\[/m);
    let arr = null;
    if (open) {
      arr = [];
      const re = /(?:\s|#[^\n]*)*(?:"([^"]*)"|'([^']*)'|(\]))\s*,?/gy;
      re.lastIndex = open.index + open[0].length;
      for (let m; (m = re.exec(proj)) && !m[3];) arr.push(m[1] ?? m[2]);
    }
    if (arr) names = arr.map(reqName).filter(Boolean);
    // Poetry: [tool.poetry.dependencies] python = "^3.11" / fastapi = "^0.110"
    if (!names.length) names = [...tomlSection(pyproject, 'tool.poetry.dependencies').matchAll(/^\s*([A-Za-z0-9][A-Za-z0-9._-]*)\s*=/gm)].map((m) => m[1]).filter((n) => n.toLowerCase() !== 'python');
    if (names.length || arr) source = 'pyproject.toml';
  }
  if (!names.length && pipfile) {
    names = [...tomlSection(pipfile, 'packages').matchAll(/^\s*["']?([A-Za-z0-9][A-Za-z0-9._-]*)["']?\s*=/gm)].map((m) => m[1]);
    if (names.length) source = 'Pipfile';
  }
  const requires = ((pyproject.match(/^\s*requires-python\s*=\s*["']([^"']+)["']/m) || [])[1])
    || ((tomlSection(pyproject, 'tool.poetry.dependencies').match(/^\s*python\s*=\s*["']([^"']+)["']/m) || [])[1]) || '';
  return { manager, source, names: [...new Set(names.map(normName))], requiresPython: requires, hasPyproject: !!pyproject, hasPipfile: !!pipfile };
}

// ---------------------------------------------------------------- detection
async function pyFiles(dir, depth = 2, out = [], rel = '') {
  if (out.length > 300) return out;
  const ents = await fsp.readdir(path.join(dir, rel), { withFileTypes: true }).catch(() => []);
  for (const e of ents) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isFile() && e.name.endsWith('.py')) out.push(r);
    else if (e.isDirectory() && depth > 0 && !SKIP_DIR.test(e.name) && !VENV_NAMES.includes(e.name)
      && !(await exists(path.join(dir, r, 'pyvenv.cfg')))) await pyFiles(dir, depth - 1, out, r);
  }
  return out;
}

// Look at the code to see what kind of app this is and which file starts it.
async function detect(dir) {
  const files = await fsp.readdir(dir).catch(() => []);
  if (!MARKERS.some((m) => files.includes(m))) return null;
  const deps = await dependencyInfo(dir);
  const has = (n) => deps.names.includes(n);
  const pys = await pyFiles(dir);
  const preferred = (list) => list.sort((a, b) => a.split('/').length - b.split('/').length || /(^|\/)(main|app|server|run|wsgi|asgi)\.py$/.test(b) - /(^|\/)(main|app|server|run|wsgi|asgi)\.py$/.test(a));
  const contents = new Map();
  const text = async (f) => { if (!contents.has(f)) contents.set(f, await readText(path.join(dir, f), 64 * 1024)); return contents.get(f); };
  const find = async (re) => { for (const f of preferred([...pys])) { const m = re.exec(await text(f)); if (m) return { file: f, match: m }; } return null; };

  const manage = pys.find((f) => /(^|\/)manage\.py$/.test(f) && f.split('/').length <= 2);
  if (manage) return { framework: 'django', entry: manage, deps };
  if (has('fastapi') || has('starlette')) {
    const hit = await find(/^(\w+)\s*(?::[^=]+)?=\s*(?:fastapi\.)?(?:FastAPI|Starlette)\(/m);
    if (hit) return { framework: 'fastapi', entry: hit.file, appVar: hit.match[1], deps };
  }
  if (has('flask')) {
    const hit = await find(/^(\w+)\s*(?::[^=]+)?=\s*(?:flask\.)?Flask\(/m) || await find(/^def\s+(create_app)\s*\(/m);
    if (hit) return { framework: 'flask', entry: hit.file, appVar: hit.match[1] === 'create_app' ? '' : hit.match[1], deps };
  }
  if (has('streamlit')) {
    const hit = await find(/^\s*import\s+streamlit\b|^\s*from\s+streamlit\b/m);
    if (hit) return { framework: 'streamlit', entry: hit.file, deps };
  }
  // A plain script: main.py / app.py / run.py / __main__.py, or a file with  if __name__ == "__main__":
  const plain = pys.filter((f) => f.split('/').length <= 2 && /(^|\/)(main|app|run|server|__main__)\.py$/.test(f));
  const entry = preferred(plain)[0] || (await find(/^if\s+__name__\s*==\s*['"]__main__['"]\s*:/m))?.file || '';
  return { framework: 'script', entry, deps };
}

// The command (arguments after "python") a project starts with when the user has not set one.
function defaultCommand(d, port) {
  const e = d.entry;
  if (!e) return [];
  const mod = (f) => f.replace(/\.py$/, '').split('/').join('.');
  switch (d.framework) {
    case 'django': return [e, 'runserver', String(port)];
    case 'fastapi': {
      const src = e.startsWith('src/') ? ['--app-dir', 'src'] : [];
      return ['-m', 'uvicorn', `${mod(src.length ? e.slice(4) : e)}:${d.appVar || 'app'}`, ...src, '--port', String(port)];
    }
    case 'flask': return ['-m', 'flask', '--app', `${e.replace(/\.py$/, '')}${d.appVar ? ':' + d.appVar : ''}`, 'run', '--port', String(port)];
    case 'streamlit': return ['-m', 'streamlit', 'run', e, '--server.port', String(port), '--server.headless', 'true'];
    default: return [e];
  }
}

const quoteArgs = (args) => args.map((a) => (/[\s"]/.test(a) ? `"${a}"` : a)).join(' ');

// Fill in what depends on the user's settings (port, command, detail line). Called on every profile list.
function describe(profile) {
  const s = settingsOf(profile.id);
  const d = profile.python;
  const cmdPort = s.command ? Number((s.command.match(/(?:--port|--server\.port)[=\s]+(\d{2,5})|runserver\s+(?:[\w.:-]*:)?(\d{2,5})/) || []).slice(1).find(Boolean)) || null : null;
  const port = s.port || cmdPort || (s.command ? null : DEFAULT_PORT[d.framework] || null);
  const args = s.command ? s.command : quoteArgs(defaultCommand(d, port));
  profile.port = port;
  profile.url = port ? `http://127.0.0.1:${port}` : '';
  profile.framework = d.framework;
  profile.frameworkLabel = FRAMEWORK_LABEL[d.framework];
  profile.custom = !!(s.command || s.port || s.python || s.envFile);
  profile.detail = args ? `python ${args} · ${FRAMEWORK_LABEL[d.framework]}${d.deps.manager !== 'pip' ? ' · ' + d.deps.manager : ''}` : `${FRAMEWORK_LABEL[d.framework]} · no start file found — set the start command in Python setup`;
  return profile;
}

// What the settings form shows as placeholders when the user has not set a value.
function defaults(profile) {
  const d = profile.python;
  const port = DEFAULT_PORT[d.framework] || null;
  return { command: quoteArgs(defaultCommand(d, settingsOf(profile.id).port || port)), port, envFile: '.env', framework: FRAMEWORK_LABEL[d.framework], manager: d.deps.manager };
}

async function profileFor(dir, base) {
  const d = await detect(dir);
  if (!d) return null;
  return describe({ ...base, kind: 'python', cwd: dir, python: d });
}

// ---------------------------------------------------------------- interpreter
function run(cmd, args, { cwd, timeout = 15000, env } = {}) {
  return new Promise((resolve) => {
    let out = '', err = '', done = false;
    let p;
    try { p = spawn(cmd, args, { cwd, env: env || process.env, windowsHide: true }); } catch (e) { return resolve({ code: -1, out: '', err: e.message }); }
    const t = setTimeout(() => { if (!done) { try { p.kill(); } catch {} resolve({ code: -1, out, err: err + '\n(timed out)' }); done = true; } }, timeout);
    p.stdout.on('data', (b) => { out += b; });
    p.stderr.on('data', (b) => { err += b; });
    p.on('error', (e) => { if (!done) { done = true; clearTimeout(t); resolve({ code: -1, out, err: e.message }); } });
    p.on('close', (code) => { if (!done) { done = true; clearTimeout(t); resolve({ code, out, err }); } });
  });
}
const venvPython = (venvDir) => WIN ? path.join(venvDir, 'Scripts', 'python.exe') : path.join(venvDir, 'bin', 'python');

async function findVenv(dir) {
  for (const name of VENV_NAMES) {
    const v = path.join(dir, name);
    if (await isFile(path.join(v, 'pyvenv.cfg')) && await isFile(venvPython(v))) return { dir: v, name, python: venvPython(v) };
  }
  return null;
}

// Python found on this computer (to create a virtual environment): the py launcher first on Windows.
async function systemPython() {
  const tries = WIN ? [['py', ['-3']], ['python', []], ['python3', []]] : [['python3', []], ['python', []]];
  for (const [cmd, pre] of tries) {
    const r = await run(cmd, [...pre, '-c', 'import sys;print(sys.executable);print("%d.%d.%d" % sys.version_info[:3])'], { timeout: 10000 });
    const [exe, version] = r.out.trim().split(/\r?\n/);
    // The Windows Store "python" stub prints nothing and exits with an error: treat it as not installed.
    if (r.code === 0 && exe && /^\d+\.\d+/.test(version || '')) return { cmd, pre, exe: exe.trim(), version: version.trim() };
  }
  return null;
}

// Which Python runs the project: the user's choice, a venv in the project, Poetry's / Pipenv's venv, or the system one.
async function interpreter(profile) {
  const s = settingsOf(profile.id);
  if (s.python) return { exe: s.python, source: 'settings', venv: null };
  const v = await findVenv(profile.cwd);
  if (v) return { exe: v.python, source: v.name, venv: v.dir };
  const m = profile.python.deps.manager;
  if (m === 'poetry' || m === 'pipenv') {
    const r = await run(m, m === 'poetry' ? ['env', 'info', '--executable'] : ['--py'], { cwd: profile.cwd, timeout: 12000 });
    const exe = r.code === 0 ? r.out.trim().split(/\r?\n/).pop().trim() : '';
    if (exe && await isFile(exe)) return { exe, source: m, venv: path.dirname(path.dirname(exe)) };
  }
  const sys = await systemPython();
  return sys ? { exe: sys.exe, source: 'system', venv: null, version: sys.version } : null;
}

const PROBE = 'import sys,json\ntry:\n import importlib.metadata as m\n names=sorted({(d.metadata["Name"] or "") for d in m.distributions()})\nexcept Exception:\n names=[]\nprint(json.dumps({"version":"%d.%d.%d" % sys.version_info[:3],"exe":sys.executable,"prefix":sys.prefix,"base":getattr(sys,"base_prefix",sys.prefix),"packages":names}))';

function versionOk(version, spec) {
  if (!spec) return true;
  const v = version.split('.').map(Number);
  const cmp = (a, b) => { for (let i = 0; i < 3; i++) { if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) - (b[i] || 0); } return 0; };
  for (const part of spec.split(',')) {
    const m = part.trim().match(/^(>=|<=|==|>|<|~=|\^|~)?\s*(\d+(?:\.\d+)*)/);
    if (!m) continue;
    const want = m[2].split('.').map(Number);
    const c = cmp(v, want);
    const op = m[1] || '==';
    if (op === '>=' && c < 0) return false;
    if (op === '>' && c <= 0) return false;
    if (op === '<' && c >= 0) return false;
    if (op === '<=' && c > 0) return false;
    if ((op === '^' || op === '~=' || op === '~') && (c < 0 || v[0] !== want[0])) return false;
    if (op === '==' && want.some((n, i) => n !== v[i])) return false;
  }
  return true;
}

// ---------------------------------------------------------------- environment file
async function envFiles(profile) {
  const s = settingsOf(profile.id);
  const envFile = s.envFile || '.env';
  const files = await fsp.readdir(profile.cwd).catch(() => []);
  const example = ENV_EXAMPLES.find((f) => files.includes(f)) || '';
  return { envFile, envPath: path.join(profile.cwd, ...envFile.split('/')), example, examplePath: example ? path.join(profile.cwd, example) : '', loadEnv: s.loadEnv !== false };
}

// ---------------------------------------------------------------- the check shown before a start
async function check(profile, { portBusy } = {}) {
  const d = profile.python;
  const items = [];
  const add = (id, status, label, detail = '', fix = '') => items.push({ id, status, label, detail, fix });
  const py = await interpreter(profile);
  let probe = null;
  if (py) {
    const r = await run(py.exe, ['-c', PROBE], { cwd: profile.cwd, timeout: 20000 });
    try { probe = JSON.parse(r.out.trim().split(/\r?\n/).pop()); } catch { probe = null; }
    if (!probe) add('python', 'bad', 'Python does not start', `${py.exe}\n${(r.err || r.out).trim().slice(-600)}`);
  }
  if (!py) add('python', 'bad', 'Python was not found', WIN ? 'Install Python from python.org (tick "Add python.exe to PATH" and the "py launcher"), or set the interpreter in the settings below.' : 'Install Python 3, or set the interpreter in the settings below.');
  else if (probe) {
    const ok = versionOk(probe.version, d.deps.requiresPython);
    add('python', ok ? 'ok' : 'bad', `Python ${probe.version}`, `${probe.exe}${d.deps.requiresPython ? `\nThe project asks for Python ${d.deps.requiresPython}${ok ? '' : ' — this version does not match'}` : ''}`);
  }
  // Virtual environment
  const inVenv = probe && probe.prefix !== probe.base;
  if (py?.source === 'system' || (probe && !inVenv && py?.source === 'settings')) {
    add('venv', 'bad', 'No virtual environment', `Packages would go into the Python of the whole computer. Create one in .venv${d.deps.manager === 'poetry' || d.deps.manager === 'uv' ? ` (or run ${d.deps.manager} first)` : ''}.`, 'create-venv');
  } else if (py) add('venv', 'ok', `Virtual environment: ${py.source === 'settings' ? 'from settings' : py.source}`, py.venv || probe?.prefix || '');
  // Dependencies
  if (probe) {
    const installed = new Set(probe.packages.map(normName));
    const missing = d.deps.names.filter((n) => !installed.has(n));
    if (!d.deps.names.length) add('deps', 'ok', 'Dependencies', d.deps.source ? `No packages listed in ${d.deps.source}.` : 'No requirements.txt, pyproject.toml or Pipfile dependencies found.');
    else if (missing.length) add('deps', 'bad', `${missing.length} of ${d.deps.names.length} packages are not installed`, `Missing: ${missing.slice(0, 15).join(', ')}${missing.length > 15 ? ` and ${missing.length - 15} more` : ''}\nListed in ${d.deps.source}`, 'install-deps');
    else add('deps', 'ok', `All ${d.deps.names.length} packages installed`, `From ${d.deps.source}${d.deps.manager !== 'pip' ? ` · managed with ${d.deps.manager}` : ''}`);
    // The server the framework needs (FastAPI without uvicorn cannot be started with "python -m uvicorn").
    const need = { fastapi: 'uvicorn', flask: 'flask', django: 'django', streamlit: 'streamlit' }[d.framework];
    const s = settingsOf(profile.id);
    if (need && !s.command && !installed.has(need)) add('server', 'bad', `${need} is not installed`, `The default start command uses ${need}. Install it, or change the start command below.`, d.deps.names.includes(need) ? 'install-deps' : '');
  }
  // Environment variables
  const env = await envFiles(profile);
  const have = await exists(env.envPath);
  const values = have ? parseDotenv(await readText(env.envPath)) : [];
  if (env.example) {
    const wanted = parseDotenv(await readText(env.examplePath)).map((x) => x.key);
    const set = new Map(values.map((x) => [x.key, x.value]));
    const missing = wanted.filter((k) => !set.has(k) && !process.env[k]);
    const empty = wanted.filter((k) => set.has(k) && set.get(k) === '' && !process.env[k]);
    if (!have) add('env', 'bad', `${env.envFile} is missing`, `${env.example} lists ${wanted.length} variable${wanted.length === 1 ? '' : 's'}: ${wanted.slice(0, 12).join(', ')}${wanted.length > 12 ? ' …' : ''}`, 'create-env');
    else if (missing.length) add('env', 'bad', `${missing.length} variable${missing.length === 1 ? '' : 's'} from ${env.example} not set`, `Not in ${env.envFile}: ${missing.join(', ')}`, 'edit-env');
    else if (empty.length) add('env', 'warn', `${empty.length} variable${empty.length === 1 ? ' is' : 's are'} empty in ${env.envFile}`, empty.join(', '), 'edit-env');
    else add('env', 'ok', `All ${wanted.length} variables from ${env.example} are set`, env.loadEnv ? `${env.envFile} is loaded when the project starts.` : `${env.envFile} is not loaded by the dashboard (turned off in settings).`);
  } else if (have) add('env', 'ok', `${env.envFile}: ${values.length} variable${values.length === 1 ? '' : 's'}`, env.loadEnv ? 'Loaded when the project starts.' : 'Not loaded by the dashboard (turned off in settings).');
  else add('env', 'ok', 'No .env file', 'The project has no .env or .env.example file.');
  // Start command and port
  if (!settingsOf(profile.id).command && !d.entry) add('command', 'bad', 'No start file found', 'Set the start command in the settings below, for example  main.py  or  -m mypackage', '');
  if (profile.port && portBusy) add('port', 'warn', `Port ${profile.port} is already in use`, 'Another program (maybe this project in another folder) is using it. Change the port below or stop the other program.');
  return { items, ok: !items.some((i) => i.status === 'bad'), python: py ? { exe: py.exe, source: py.source } : null, deps: d.deps, framework: d.framework, entry: d.entry, envFile: env.envFile, example: env.example };
}

// ---------------------------------------------------------------- what Start runs
async function prepareStart(profile) {
  const s = settingsOf(profile.id);
  const py = await interpreter(profile);
  if (!py) throw fail(409, 'Python was not found. Open Python setup to see what is needed.');
  const args = s.command ? splitArgs(s.command) : defaultCommand(profile.python, profile.port);
  if (!args.length) throw fail(409, 'No start file was found in this project. Set the start command in Python setup.');
  const env = { PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' };
  if (py.venv) {
    env.VIRTUAL_ENV = py.venv;
    env.__PATH_PREFIX = path.dirname(py.exe); // tools installed in the venv (uvicorn, alembic, …) must be found first
  }
  const files = await envFiles(profile);
  let loaded = 0;
  if (files.loadEnv && await exists(files.envPath)) {
    for (const { key, value } of parseDotenv(await readText(files.envPath))) { env[key] = value; loaded++; }
  }
  return {
    cmd: py.exe, args, cwd: profile.cwd, env,
    notes: [`Python: ${py.exe} (${py.source === 'settings' ? 'from settings' : py.source === 'system' ? 'system Python, no virtual environment' : 'virtual environment ' + py.source})`,
      files.loadEnv && loaded ? `Loaded ${loaded} variable${loaded === 1 ? '' : 's'} from ${files.envFile}` : ''].filter(Boolean),
  };
}

// ---------------------------------------------------------------- setup (create venv, install packages, .env)
async function onPath(cmd) {
  const r = await run(cmd, ['--version'], { timeout: 8000 });
  return r.code === 0;
}

async function setupSteps(profile, action) {
  const d = profile.python;
  const dir = profile.cwd;
  const steps = [];
  const s = settingsOf(profile.id);
  let venv = s.python ? null : await findVenv(dir);
  const mgr = d.deps.manager;
  const useTool = (mgr === 'uv' || mgr === 'poetry' || mgr === 'pipenv') && await onPath(mgr);
  if (action === 'create-venv' || (action === 'setup-all' && !venv && !s.python && !useTool)) {
    if (venv) throw fail(409, `A virtual environment already exists in ${venv.name}.`);
    if (mgr === 'uv' && useTool) steps.push({ label: 'Create .venv (uv)', cwd: dir, cmd: 'uv', args: ['venv'] });
    else {
      const sys = await systemPython();
      if (!sys) throw fail(409, 'Python was not found on this computer. Install it from python.org first.');
      steps.push({ label: 'Create .venv', cwd: dir, cmd: sys.cmd, args: [...sys.pre, '-m', 'venv', '.venv'] });
    }
    venv = { dir: path.join(dir, '.venv'), python: venvPython(path.join(dir, '.venv')) };
  }
  if (action === 'install-deps' || action === 'setup-all') {
    if (useTool && mgr === 'uv') steps.push({ label: 'uv sync', cwd: dir, cmd: 'uv', args: ['sync'] });
    else if (useTool && mgr === 'poetry') steps.push({ label: 'poetry install', cwd: dir, cmd: 'poetry', args: ['install'] });
    else if (useTool && mgr === 'pipenv') steps.push({ label: 'pipenv install', cwd: dir, cmd: 'pipenv', args: ['install', '--dev'] });
    else {
      const py = s.python || venv?.python;
      if (!py) throw fail(409, 'Create a virtual environment first, so the packages do not go into the Python of the whole computer.');
      if (d.deps.source === 'requirements.txt') steps.push({ label: 'pip install -r requirements.txt', cwd: dir, cmd: py, args: ['-m', 'pip', 'install', '-r', 'requirements.txt'] });
      else if (d.deps.hasPyproject || await exists(path.join(dir, 'setup.py'))) steps.push({ label: 'pip install -e .', cwd: dir, cmd: py, args: ['-m', 'pip', 'install', '-e', '.'] });
      else if (d.deps.hasPipfile) throw fail(409, 'This project uses a Pipfile, but pipenv is not installed. Run  pip install pipenv  first.');
      else throw fail(409, 'This project lists no packages to install.');
    }
  }
  if (!steps.length) throw fail(400, 'Nothing to do.');
  return steps;
}

// Copy .env.example to .env (never over an existing file).
async function createEnv(profile) {
  const files = await envFiles(profile);
  if (!files.example) throw fail(404, 'This project has no .env.example file to copy.');
  if (await exists(files.envPath)) throw fail(409, `${files.envFile} already exists. Use Environment to edit it.`);
  await fsp.mkdir(path.dirname(files.envPath), { recursive: true });
  await fsp.copyFile(files.examplePath, files.envPath, fs.constants.COPYFILE_EXCL);
  return { ok: true, file: files.envFile, from: files.example };
}

module.exports = {
  detect, profileFor, describe, defaults, check, prepareStart, setupSteps, createEnv, interpreter,
  settingsOf, saveSettings, splitArgs, parseDotenv, dependencyInfo, defaultCommand, versionOk, envFiles,
  SKIP_DIR, VENV_NAMES, DEFAULT_PORT,
};
