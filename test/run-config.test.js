'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const appConfig = require('../app-config');
const envConfig = require('../env-config');
const connectionFields = require('../public/connection-fields');
const envFields = require('../env-fields');
const { createRunner } = require('../runner');

test('App.config edits expose values and preserve unrelated XML and duplicate keys', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dashboard-config-'));
  try {
    const file = path.join(dir, 'App.config');
    const original = '<configuration>\n<!-- keep -->\n<connectionStrings><add name="Main" connectionString="Server=old;Password=p" providerName="Sql"/></connectionStrings>\n<appSettings><!-- <add key="Ignored" value="x"/> --><add key="Flag" value="true"/><add key="Flag" value="false"/><add key="ClientSecret" value="old-secret"/><add key="Text" value="A &amp; B"></add></appSettings>\n<shielderConfiguration><cryptographyConfiguration><cryptography name="AesCryptoKey" key="old-key"/></cryptographyConfiguration></shielderConfiguration>\n<other attr="keep"/>\n</configuration>';
    await fs.writeFile(file, original);
    const profile = { kind: 'dotnet-web', cwd: dir };
    const before = await appConfig.read(profile);
    assert.equal(before.entries[2].value, 'old-secret');
    assert.equal(before.entries.length, 4);
    const cryptoKey = before.extraEntries.find((item) => item.identity === 'AesCryptoKey' && item.key === 'key');
    const connection = before.connections.find((item) => item.key === 'connectionString');
    assert.equal(cryptoKey.value, 'old-key');
    assert.equal(connection.value, 'Server=old;Password=p');
    assert.equal(before.entries[3].value, 'A & B');
    await appConfig.save(profile, before.revision, [
      { index: 1, key: 'Flag', value: 'true' },
      { index: 2, key: 'ClientSecret', value: 'new-secret' },
      { index: 3, key: 'Text', value: 'C & "D"' },
      { group: 'extra', index: cryptoKey.index, key: 'key', value: 'new-key' },
      { group: 'connections', index: connection.index, key: 'connectionString', value: 'Server=new;Password=q' },
    ]);
    const after = await fs.readFile(file, 'utf8');
    assert.match(after, /<!-- keep -->/);
    assert.match(after, /<other attr="keep"\/>/);
    assert.match(after, /value="C &amp; &quot;D&quot;"/);
    assert.match(after, /name="AesCryptoKey" key="new-key"/);
    assert.match(after, /connectionString="Server=new;Password=q"/);
    assert.match(after, /<add key="Flag" value="true"\/><add key="Flag" value="true"\/>/);
    const backups = (await fs.readdir(dir)).filter((name) => name.includes('.dashboard-backup-'));
    assert.equal(backups.length, 1);
    assert.equal(await fs.readFile(path.join(dir, backups[0]), 'utf8'), original);
    await assert.rejects(() => appConfig.save(profile, before.revision, [{ index: 0, key: 'Flag', value: 'false' }]), { status: 409 });
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('UI environment editor lists lasting source files and checks revisions', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dashboard-env-'));
  try {
    const dir = path.join(root, 'web');
    await fs.mkdir(path.join(dir, 'src', 'environments'), { recursive: true });
    await fs.writeFile(path.join(dir, 'package.json'), '{"scripts":{"start":"ng serve"}}');
    await fs.writeFile(path.join(dir, 'src', 'environments', 'environment.ts'), 'import { env } from "./.env";\nexport const environment = { production: false, serverUrl: "http://old", recaptcha: { siteKey: "old-key" }, version: env.npm_package_version };\nexport class ApiConfig { baseUrl = environment.serverUrl; }');
    await fs.writeFile(path.join(dir, 'src', 'environments', '.env.ts'), 'generated');
    await fs.writeFile(path.join(dir, '.env.local'), 'API_URL=http://localhost\r\nMODE=dev\r\n');
    const profile = { kind: 'npm', cwd: dir };
    const list = await envConfig.read(profile, root);
    assert.deepEqual(list.files, ['.env.local', 'src/environments/environment.ts']);
    const before = await envConfig.read(profile, root, 'src/environments/environment.ts');
    assert.deepEqual(before.fields.map((f) => f.path), ['production', 'serverUrl', 'recaptcha › siteKey', 'version']);
    await envConfig.save(profile, root, before.file, before.revision, [
      { index: 0, path: 'production', value: 'true' },
      { index: 1, path: 'serverUrl', value: 'http://new' },
      { index: 2, path: 'recaptcha › siteKey', value: 'new-key' },
    ]);
    assert.match(await fs.readFile(path.join(dir, 'src', 'environments', 'environment.ts'), 'utf8'), /production: true/);
    assert.match(await fs.readFile(path.join(dir, 'src', 'environments', 'environment.ts'), 'utf8'), /serverUrl: "http:\/\/new"/);
    assert.match(await fs.readFile(path.join(dir, 'src', 'environments', 'environment.ts'), 'utf8'), /export class ApiConfig/);
    await assert.rejects(() => envConfig.save(profile, root, before.file, before.revision, [{ index: 0, path: 'production', value: 'false' }]), { status: 409 });
    const dotEnv = await envConfig.read(profile, root, '.env.local');
    await envConfig.save(profile, root, dotEnv.file, dotEnv.revision, [{ index: 0, path: 'API_URL', value: 'http://new' }]);
    assert.equal(await fs.readFile(path.join(dir, '.env.local'), 'utf8'), 'API_URL=http://new\r\nMODE=dev\r\n');
    await assert.rejects(() => envConfig.read(profile, root, '../outside'), { status: 404 });
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('dashboard service process stops through its input pipe', async () => {
  const runner = createRunner({ cleanEnv: () => process.env, listSubmodules: async () => [] });
  const profile = {
    id: 'synthetic-service', wsId: 'test', repo: '', name: 'Synthetic service', kind: 'windows-service', cwd: os.tmpdir(),
    cmd: process.execPath, args: ['-e', 'process.stdout.write("Dashboard service ready\\n");process.stdin.resume();process.stdin.on("end",()=>process.exit(0));'],
  };
  await runner.start(profile);
  const deadline = Date.now() + 5000;
  while (!runner.statuses()[0]?.ready && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
  assert.equal(runner.statuses()[0]?.ready, true);
  assert.equal(runner.stop(profile.id), true);
  while (runner.activeCount() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
  assert.equal(runner.activeCount(), 0);
  assert.equal(runner.statuses()[0]?.status, 'stopped');
});

test('connection form updates individual fields and one shared SQL server', () => {
  const first = connectionFields.parse('data source=BG-CPU-205;initial catalog=Payroll;user id=dev;password=old;MultipleActiveResultSets=true');
  const second = connectionFields.parse('data source=192.168.6.8,1655;initial catalog=Archive;user id=dev;password=old');
  const values = first.fields.map((f) => f.value);
  values[first.serverField] = connectionFields.withServer(values[first.serverField], 'NEW-SERVER');
  values[first.fields.findIndex((f) => f.key === 'password')] = 'new';
  assert.equal(first.update(values), 'data source=NEW-SERVER;initial catalog=Payroll;user id=dev;password=new;MultipleActiveResultSets=true');
  const nextServer = connectionFields.withServer(second.fields[second.serverField].value, 'NEW-SERVER');
  assert.equal(nextServer, 'NEW-SERVER,1655');
  const mongo = connectionFields.parse('mongodb://localhost:27017/Payroll?retryWrites=true');
  assert.equal(mongo.update(mongo.fields.map((f) => f.value)), 'mongodb://localhost:27017/Payroll?retryWrites=true');
});

test('environment form preserves quoted flag type and surrounding code', () => {
  const source = 'export const environment = { flag: "true", enabled: false, api: { url: "http://old" }, languages: ["en", "fr"] };\nexport class Other {}';
  const fields = envFields.parse(source, 'environment.ts');
  assert.equal(fields[0].type, 'boolean-string');
  const next = envFields.apply(source, 'environment.ts', [
    { index: 0, path: 'flag', value: 'false' },
    { index: 2, path: 'api › url', value: 'http://new' },
  ]);
  assert.match(next, /flag: "false"/);
  assert.match(next, /url: "http:\/\/new"/);
  assert.match(next, /export class Other \{\}/);
});
