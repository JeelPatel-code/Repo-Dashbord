// Where the dashboard keeps its own files, and safe ways to read / write them.
// Browser mode (node server.js): next to the code, as before.
// Desktop app: RD_DATA_DIR points to %APPDATA%\Repo Dashboard, because the installed program folder is read-only.
'use strict';

const fs = require('fs');
const path = require('path');

const APP_DIR = __dirname;
const DATA_DIR = process.env.RD_DATA_DIR ? path.resolve(process.env.RD_DATA_DIR) : APP_DIR;
if (DATA_DIR !== APP_DIR) fs.mkdirSync(DATA_DIR, { recursive: true });

const dataFile = (name) => path.join(DATA_DIR, name);

// undefined = the file does not exist. A file that exists but cannot be parsed throws.
function readJson(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return undefined;
    throw e;
  }
  return JSON.parse(text.replace(/^﻿/, '')); // Notepad saves a BOM that JSON.parse rejects
}

// Read a JSON file for the app to use. A damaged file is copied aside (never silently lost) and the fallback is used.
function loadJson(file, fallback) {
  try {
    const v = readJson(file);
    return v === undefined ? fallback : v;
  } catch (e) {
    const copy = `${file}.damaged-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    try { fs.copyFileSync(file, copy); } catch {}
    console.log(`  (could not read ${path.basename(file)}: ${e.message}. A copy was saved as ${path.basename(copy)})`);
    return fallback;
  }
}

// Write to a temporary file first and rename it over the old one, so a crash in the middle of a save
// can never leave a half-written config or token file behind.
function writeJson(file, value, indent = 2) {
  const text = JSON.stringify(value, null, indent);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  for (let i = 0; i < 5; i++) {
    try { fs.renameSync(tmp, file); return; } catch { /* antivirus may hold the file for a moment */ }
  }
  fs.writeFileSync(file, text);
  try { fs.unlinkSync(tmp); } catch {}
}

const SECRETS_PATH = dataFile('secrets.json');
const loadSecret = (key) => loadJson(SECRETS_PATH, {})[key] || null;
function saveSecret(key, value) {
  const all = loadJson(SECRETS_PATH, {});
  all[key] = value;
  writeJson(SECRETS_PATH, all);
}

// fetch() that gives up after a while and says why it failed (plain "fetch failed" helps nobody).
async function httpFetch(url, opts = {}, timeoutMs = 45000) {
  try {
    return await fetch(url, { ...opts, signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    const host = new URL(url).host;
    const why = e.name === 'TimeoutError' || e.name === 'AbortError'
      ? `no answer within ${Math.round(timeoutMs / 1000)} seconds`
      : e.cause?.code || e.cause?.message || e.message;
    throw Object.assign(new Error(`Could not reach ${host} (${why}). Check your network / VPN.`), { status: 502 });
  }
}

module.exports = { APP_DIR, DATA_DIR, dataFile, readJson, loadJson, writeJson, loadSecret, saveSecret, httpFetch };
