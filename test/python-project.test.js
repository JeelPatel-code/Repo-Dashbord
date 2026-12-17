'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// Keep python-settings.json out of the code folder while testing.
process.env.RD_DATA_DIR = require('node:fs').mkdtempSync(path.join(os.tmpdir(), 'dashboard-data-'));
const python = require('../python-project');
const { createRunner } = require('../runner');

const write = async (root, files) => {
  for (const [name, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), text);
  }
};
const tmp = (prefix) => fs.mkdtemp(path.join(os.tmpdir(), prefix));
const systemPython = ['python3', 'python', 'py'].find((c) => spawnSync(c, ['--version']).status === 0);

test('Python projects are recognised with their framework, start file and default command', async () => {
  const root = await tmp('dashboard-py-');
  try {
    await write(root, {
      'api/pyproject.toml': '[project]\nname = "api"\nrequires-python = ">=3.10"\ndependencies = [\n  "fastapi>=0.110",\n  "uvicorn[standard]",\n]\n\n[tool.ruff]\nline-length = 100\n',
      'api/app/main.py': 'from fastapi import FastAPI\n\napi: FastAPI = FastAPI()\n',
      'srcapi/requirements.txt': 'FastAPI\nuvicorn\n',
      'srcapi/src/service/main.py': 'import fastapi\napp = fastapi.FastAPI()\n',
      'web/requirements.txt': '# web\n-r requirements/base.txt\nFlask==3.0.0  # pinned\n-e .\n',
      'web/requirements/base.txt': 'python-dotenv>=1\nSQLAlchemy[asyncio]>=2 ; python_version >= "3.9"\n',
      'web/app.py': 'from flask import Flask\napp = Flask(__name__)\n',
      'site/requirements.txt': 'Django>=5\n',
      'site/manage.py': 'import django\n',
      'dash/Pipfile': '[packages]\nstreamlit = "*"\n"pandas" = "*"\n\n[dev-packages]\npytest = "*"\n',
      'dash/home.py': 'import streamlit as st\nst.write("hi")\n',
      'tool/setup.py': 'from setuptools import setup\nsetup()\n',
      'tool/run.py': 'print("hello")\n',
      'poet/pyproject.toml': '[tool.poetry]\nname = "poet"\n\n[tool.poetry.dependencies]\npython = "^3.11"\nrequests = "^2"\n\n[build-system]\nrequires = ["poetry-core"]\n',
      'poet/poet/__main__.py': 'print(1)\n',
      'nothing/readme.md': 'not python',
    });
    const api = await python.detect(path.join(root, 'api'));
    assert.equal(api.framework, 'fastapi');
    assert.equal(api.entry, 'app/main.py');
    assert.equal(api.appVar, 'api');
    assert.deepEqual(api.deps.names, ['fastapi', 'uvicorn']);
    assert.equal(api.deps.requiresPython, '>=3.10');
    assert.deepEqual(python.defaultCommand(api, 8000), ['-m', 'uvicorn', 'app.main:api', '--port', '8000']);

    const src = await python.detect(path.join(root, 'srcapi'));
    assert.deepEqual(python.defaultCommand(src, 8000), ['-m', 'uvicorn', 'service.main:app', '--app-dir', 'src', '--port', '8000']);

    const web = await python.detect(path.join(root, 'web'));
    assert.equal(web.framework, 'flask');
    assert.deepEqual(web.deps.names.sort(), ['flask', 'python-dotenv', 'sqlalchemy']);
    assert.deepEqual(python.defaultCommand(web, 5000), ['-m', 'flask', '--app', 'app:app', 'run', '--port', '5000']);

    const site = await python.detect(path.join(root, 'site'));
    assert.deepEqual(python.defaultCommand(site, 8000), ['manage.py', 'runserver', '8000']);

    const dash = await python.detect(path.join(root, 'dash'));
    assert.equal(dash.framework, 'streamlit');
    assert.equal(dash.deps.manager, 'pipenv');
    assert.deepEqual(dash.deps.names, ['streamlit', 'pandas']);

    const tool = await python.detect(path.join(root, 'tool'));
    assert.equal(tool.framework, 'script');
    assert.deepEqual(python.defaultCommand(tool), ['run.py']);

    const poet = await python.detect(path.join(root, 'poet'));
    assert.equal(poet.deps.manager, 'poetry');
    assert.deepEqual(poet.deps.names, ['requests']);
    assert.equal(poet.deps.requiresPython, '^3.11');

    assert.equal(await python.detect(path.join(root, 'nothing')), null);

    // The Run tab lists every one of them (first-level folders of a repo), with Python defaults.
    const runner = createRunner({ cleanEnv: () => process.env, listSubmodules: async () => [] });
    const list = await runner.profiles({ id: 'ws', path: root }, true);
    const names = list.filter((p) => p.kind === 'python').map((p) => `${p.name}:${p.framework}:${p.port || ''}`).sort();
    assert.deepEqual(names, ['api:fastapi:8000', 'dash:streamlit:8501', 'poet:script:', 'site:django:8000', 'srcapi:fastapi:8000', 'tool:script:', 'web:flask:5000']);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('small helpers: command splitting, .env parsing, Python version rules', () => {
  assert.deepEqual(python.splitArgs('-m uvicorn "app.main:app" --port 9000 --env-file \'my file.env\''), ['-m', 'uvicorn', 'app.main:app', '--port', '9000', '--env-file', 'my file.env']);
  assert.throws(() => python.splitArgs('"open'), /quote/);
  assert.deepEqual(python.parseDotenv('# c\nexport A=1\nB="two # three"\nC=four # note\nbad line\nD=\n'), [
    { key: 'A', value: '1' }, { key: 'B', value: 'two # three' }, { key: 'C', value: 'four' }, { key: 'D', value: '' },
  ]);
  assert.equal(python.versionOk('3.12.1', '>=3.10'), true);
  assert.equal(python.versionOk('3.9.7', '>=3.10'), false);
  assert.equal(python.versionOk('3.12.1', '>=3.10,<3.12'), false);
  assert.equal(python.versionOk('3.11.0', '^3.11'), true);
  assert.equal(python.versionOk('4.0.0', '^3.11'), false);
});

test('settings override the command and port, and are checked', async () => {
  const root = await tmp('dashboard-py-set-');
  try {
    await write(root, { 'requirements.txt': 'flask\n', 'app.py': 'from flask import Flask\napp = Flask(__name__)\n' });
    const runner = createRunner({ cleanEnv: () => process.env, listSubmodules: async () => [] });
    const [p] = await runner.profiles({ id: 'ws-set', path: root }, true);
    assert.equal(p.port, 5000);
    python.saveSettings(p, { command: '-m flask --app app run --debug --port 5055' });
    python.describe(p);
    assert.equal(p.port, 5055);
    assert.equal(p.url, 'http://127.0.0.1:5055');
    assert.match(p.detail, /--debug/);
    python.saveSettings(p, { command: '-m flask --app app run', port: '6000' });
    assert.equal(python.describe(p).port, 6000);
    assert.throws(() => python.saveSettings(p, { port: '70000' }), /65535/);
    assert.throws(() => python.saveSettings(p, { envFile: '../secrets.env' }), /inside the project/);
    assert.throws(() => python.saveSettings(p, { python: path.join(root, 'nope.exe') }), /not found/);
    python.saveSettings(p, {});
    assert.equal(python.describe(p).port, 5000);
    assert.equal(p.custom, false);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('environment check finds missing venv, packages and .env values; start loads .env', { skip: !systemPython && 'Python is not installed' }, async () => {
  const root = await tmp('dashboard-py-env-');
  try {
    await write(root, {
      'requirements.txt': 'surely-not-installed-package-xyz\n',
      'main.py': 'import os\nprint("TOKEN=" + os.environ.get("API_TOKEN", "?"), flush=True)\nprint("UNSET=" + os.environ.get("MISSING", "?"))\n',
      '.env.example': 'API_TOKEN=\nMISSING=\n',
    });
    const runner = createRunner({ cleanEnv: () => process.env, listSubmodules: async () => [] });
    const [p] = await runner.profiles({ id: 'ws-env', path: root }, true);
    assert.equal(p.kind, 'python');
    let c = await python.check(p);
    const byId = (id) => c.items.find((i) => i.id === id);
    assert.equal(byId('python').status, 'ok');
    assert.equal(byId('venv').fix, 'create-venv');
    assert.equal(byId('deps').fix, 'install-deps');
    assert.equal(byId('env').fix, 'create-env');
    assert.equal(c.ok, false);

    // .env is created from the example, never over an existing file.
    await python.createEnv(p);
    await assert.rejects(() => python.createEnv(p), { status: 409 });
    await fs.writeFile(path.join(root, '.env'), 'API_TOKEN=abc123\n');
    c = await python.check(p);
    assert.match(byId('env').label, /1 variable from \.env\.example not set/);

    // A virtual environment in .venv is used, and the check sees it.
    assert.equal(spawnSync(systemPython, ['-m', 'venv', path.join(root, '.venv')]).status, 0);
    c = await python.check(p);
    assert.equal(byId('venv').status, 'ok');
    assert.match(byId('venv').label, /\.venv/);
    assert.deepEqual(await python.setupSteps(p, 'install-deps').then((s) => s.map((x) => x.args.slice(-3))), [['install', '-r', 'requirements.txt']]);
    await assert.rejects(() => python.setupSteps(p, 'create-venv'), /already exists/);

    // Start runs main.py with the venv's Python and the .env values; the log streams live.
    await runner.start(p);
    const deadline = Date.now() + 15000;
    while (runner.activeCount() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    const st = runner.statuses().find((s) => s.id === p.id);
    assert.equal(st.status, 'exited');
    const lines = [];
    const res = { writeHead() {}, write: (d) => { const m = /^data: (.*)$/m.exec(d); if (m) lines.push(...(JSON.parse(m[1]).history || []).map((l) => l.text)); } };
    let closeStream = () => {};
    const req = { on: (ev, fn) => { if (ev === 'close') closeStream = fn; } };
    runner.stream(p.id, req, res);
    closeStream(); // stops the stream's keep-alive timer
    assert.ok(lines.includes('TOKEN=abc123'), lines.join('\n'));
    assert.ok(lines.includes('UNSET=?'));
    assert.ok(lines.some((l) => /virtual environment \.venv/.test(l)));
    assert.ok(lines.some((l) => /Loaded 1 variable from \.env/.test(l)));
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});
