// Edit values in a discovered project's App.config without reformatting the XML.
'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');

const fail = (status, message) => Object.assign(new Error(message), { status });
const revisionOf = (text) => crypto.createHash('sha256').update(text).digest('hex');
const decode = (text) => text.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, e) => {
  if (e[0] === '#') return String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
  return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[e.toLowerCase()];
});
const encode = (value, quote) => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(quote === '"' ? /"/g : /'/g, quote === '"' ? '&quot;' : '&apos;');

function entries(text) {
  const section = /<appSettings\b[^>]*>([\s\S]*?)<\/appSettings\s*>/i.exec(text);
  if (!section) throw fail(422, 'No valid appSettings section was found in App.config.');
  const bodyStart = section.index + section[0].indexOf(section[1]);
  const body = section[1];
  const searchable = body.replace(/<!--[\s\S]*?-->/g, (comment) => ' '.repeat(comment.length));
  const found = [];
  const tags = /<add\b[^>]*?\/\s*>|<add\b[^>]*?>\s*<\/add\s*>/gi;
  for (const tag of searchable.matchAll(tags)) {
    const attr = (name) => new RegExp(`\\b${name}\\s*=\\s*(["'])([\\s\\S]*?)\\1`, 'i').exec(tag[0]);
    const keyAttr = attr('key');
    const valueAttr = attr('value');
    if (!keyAttr || !valueAttr) throw fail(422, 'An appSettings entry has no key or value attribute.');
    const key = decode(keyAttr[2]);
    const value = decode(valueAttr[2]);
    const valueStart = bodyStart + tag.index + valueAttr.index + valueAttr[0].indexOf(valueAttr[2]);
    found.push({ index: found.length, key, value, valueStart, valueEnd: valueStart + valueAttr[2].length, quote: valueAttr[1] });
  }
  if ((searchable.match(/<add\b/gi) || []).length !== found.length) throw fail(422, 'An appSettings entry is malformed.');
  return found;
}

// Walk tags and attributes. Offsets point into the original text, so changing one value
// preserves comments, layout, unrelated elements, and duplicate names exactly.
function otherEntries(text) {
  const result = { extra: [], connections: [] };
  const stack = [];
  let pos = 0;
  while (pos < text.length) {
    const start = text.indexOf('<', pos);
    if (start < 0) break;
    if (text.startsWith('<!--', start)) { const end = text.indexOf('-->', start + 4); if (end < 0) throw fail(422, 'Unclosed XML comment.'); pos = end + 3; continue; }
    if (text.startsWith('<![CDATA[', start)) { const end = text.indexOf(']]>', start + 9); if (end < 0) throw fail(422, 'Unclosed CDATA section.'); pos = end + 3; continue; }
    let end = start + 1, quote = '';
    for (; end < text.length; end++) {
      const c = text[end];
      if (quote) { if (c === quote) quote = ''; }
      else if (c === '"' || c === "'") quote = c;
      else if (c === '>') break;
    }
    if (end >= text.length) throw fail(422, 'Unclosed XML element.');
    const tag = text.slice(start, end + 1);
    pos = end + 1;
    if (/^<\?/.test(tag) || /^<!/.test(tag)) continue;
    const closing = /^<\/\s*([\w:.-]+)/.exec(tag);
    if (closing) { if (stack.pop() !== closing[1]) throw fail(422, 'XML element nesting is invalid.'); continue; }
    const opening = /^<([\w:.-]+)/.exec(tag);
    if (!opening) continue;
    const element = opening[1];
    const pathParts = [...stack, element];
    const section = pathParts[1];
    const target = section === 'connectionStrings' ? result.connections
      : section && !['configSections', 'appSettings'].includes(section) ? result.extra : null;
    if (target) {
      const attrs = [...tag.matchAll(/([\w:.-]+)\s*=\s*(["'])(.*?)\2/gs)];
      const identity = attrs.find((a) => /^(name|key)$/i.test(a[1]))?.[3] || element;
      for (const attr of attrs) {
        const valueStart = start + attr.index + attr[0].indexOf(attr[3]);
        target.push({ index: target.length, section, path: pathParts.slice(1).join(' › '), identity: decode(identity),
          key: attr[1], value: decode(attr[3]), valueStart, valueEnd: valueStart + attr[3].length, quote: attr[2] });
      }
    }
    if (!/\/\s*>$/.test(tag)) stack.push(element);
  }
  if (stack.length) throw fail(422, 'XML element nesting is invalid.');
  return result;
}

function configPath(profile, workspacePath = profile.cwd) {
  if (!['dotnet-web', 'sharpsync', 'windows-service'].includes(profile.kind)) throw fail(400, 'This project has no App.config editor.');
  const file = path.join(profile.cwd, 'App.config');
  let rootReal, fileReal;
  try { rootReal = fs.realpathSync(workspacePath); fileReal = fs.realpathSync(file); }
  catch (e) { if (e.code === 'ENOENT') throw fail(404, 'App.config was not found for this project.'); throw e; }
  const relative = path.relative(rootReal, fileReal);
  if (relative.startsWith('..' + path.sep) || relative === '..' || path.isAbsolute(relative)) throw fail(403, 'App.config is outside this workspace.');
  return file;
}

async function read(profile, workspacePath) {
  const file = configPath(profile, workspacePath);
  let text;
  try { text = await fsp.readFile(file, 'utf8'); }
  catch (e) { if (e.code === 'ENOENT') throw fail(404, 'App.config was not found for this project.'); throw e; }
  const other = otherEntries(text);
  return { revision: revisionOf(text), file: 'App.config', entries: entries(text).map(({ index, key, value }) => ({
    index, key, value,
    boolean: /^(true|false)$/i.test(value),
  })), extraEntries: other.extra.map(({ index, section, path, identity, key, value }) => ({ index, section, path, identity, key, value, boolean: /^(true|false)$/i.test(value) })),
  connections: other.connections.map(({ index, section, path, identity, key, value }) => ({ index, section, path, identity, key, value })) };
}

async function save(profile, revision, changes, workspacePath) {
  if (!/^[a-f0-9]{64}$/.test(revision || '') || !Array.isArray(changes) || !changes.length) throw fail(400, 'No valid config changes were supplied.');
  const file = configPath(profile, workspacePath);
  const text = await fsp.readFile(file, 'utf8');
  if (revisionOf(text) !== revision) throw fail(409, 'App.config changed since it was opened. Reopen it before saving.');
  const list = entries(text);
  const other = otherEntries(text);
  const seen = new Set();
  const replacements = [];
  for (const change of changes) {
    if (change.group && !['appSettings', 'extra', 'connections'].includes(change.group)) throw fail(400, 'Unknown config section.');
    const group = change.group === 'extra' ? other.extra : change.group === 'connections' ? other.connections : list;
    const item = group[change.index];
    if (!item || item.key !== change.key || typeof change.value !== 'string' || change.value.length > 100000)
      throw fail(400, 'A config edit is invalid.');
    const marker = `${change.group || 'appSettings'}:${change.index}`;
    if (seen.has(marker)) throw fail(400, 'The same setting was edited twice.');
    seen.add(marker);
    if (/^(true|false)$/i.test(item.value) && !/^(true|false)$/i.test(change.value)) throw fail(400, `${item.key} must be true or false.`);
    replacements.push({ ...item, value: change.value });
  }
  let next = text;
  for (const item of replacements.sort((a, b) => b.valueStart - a.valueStart))
    next = next.slice(0, item.valueStart) + encode(item.value, item.quote) + next.slice(item.valueEnd);
  entries(next); // Reject an edit that would damage the appSettings structure.
  otherEntries(next);
  const latest = await fsp.readFile(file, 'utf8');
  if (revisionOf(latest) !== revision) throw fail(409, 'App.config changed during save. Reopen it before saving.');
  const backup = `${file}.dashboard-backup-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  const temp = `${file}.${process.pid}.tmp`;
  await fsp.copyFile(file, backup);
  try { await fsp.writeFile(temp, next, 'utf8'); await fsp.rename(temp, file); }
  finally { await fsp.unlink(temp).catch(() => {}); }
  return { ok: true, revision: revisionOf(next), backup: path.basename(backup) };
}

module.exports = { read, save };
