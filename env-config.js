// Edit source environment files used by npm UI projects and Python projects. Generated .env.ts is intentionally excluded.
'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const envFields = require('./env-fields');

const fail = (status, message) => Object.assign(new Error(message), { status });
const revisionOf = (text) => crypto.createHash('sha256').update(text).digest('hex');

async function files(profile, workspacePath) {
  if (profile.kind !== 'npm' && profile.kind !== 'python') throw fail(400, 'This project has no environment editor.');
  const project = await fsp.realpath(profile.cwd);
  const workspace = await fsp.realpath(workspacePath);
  const relative = path.relative(workspace, project);
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) throw fail(403, 'Project is outside this workspace.');
  const found = [];
  for (const name of await fsp.readdir(project).catch(() => [])) {
    if (/^\.env(?:\.[A-Za-z0-9_-]+)?$/.test(name)) found.push(name);
  }
  if (profile.kind === 'python') return found.sort(); // Python reads .env files only
  const envDir = path.join(project, 'src', 'environments');
  for (const name of await fsp.readdir(envDir).catch(() => [])) {
    if (/^environment(?:\.[A-Za-z0-9_-]+)?\.ts$/.test(name)) found.push(`src/environments/${name}`);
  }
  return found.sort();
}

async function checkedFile(profile, workspacePath, name) {
  const allowed = await files(profile, workspacePath);
  if (!allowed.includes(name)) throw fail(404, 'This environment file was not found in the project.');
  const file = path.join(profile.cwd, ...name.split('/'));
  const project = await fsp.realpath(profile.cwd);
  const real = await fsp.realpath(file);
  const relative = path.relative(project, real);
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) throw fail(403, 'Environment file is outside this project.');
  return file;
}

async function read(profile, workspacePath, name) {
  if (!name) return { files: await files(profile, workspacePath) };
  const file = await checkedFile(profile, workspacePath, name);
  const content = await fsp.readFile(file, 'utf8');
  return { file: name, fields: envFields.parse(content, name).map(({ index, key, path, type, value }) => ({ index, key, path, type, value })), revision: revisionOf(content) };
}

async function save(profile, workspacePath, name, revision, changes) {
  if (!/^[a-f0-9]{64}$/.test(revision || '') || !Array.isArray(changes) || !changes.length || changes.length > 1000)
    throw fail(400, 'Invalid environment file content.');
  const file = await checkedFile(profile, workspacePath, name);
  const old = await fsp.readFile(file, 'utf8');
  if (revisionOf(old) !== revision) throw fail(409, 'This environment file changed since it was opened. Reopen it before saving.');
  const next = envFields.apply(old, name, changes);
  const backup = `${file}.dashboard-backup-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  const temp = `${file}.${process.pid}.tmp`;
  await fsp.copyFile(file, backup);
  try { await fsp.writeFile(temp, next, 'utf8'); await fsp.rename(temp, file); }
  finally { await fsp.unlink(temp).catch(() => {}); }
  return { ok: true, revision: revisionOf(next), backup: path.basename(backup) };
}

module.exports = { files, read, save };
