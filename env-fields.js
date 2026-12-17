// Find editable values in Angular environment object literals and simple .env files.
'use strict';

const fail = (message) => Object.assign(new Error(message), { status: 422 });
const typeOf = (raw) => /^(true|false)$/.test(raw) ? 'boolean'
  : /^-?\d+(?:\.\d+)?$/.test(raw) ? 'number'
    : /^(['"])(?:\\[\s\S]|(?!\1)[^\\])*\1$/s.test(raw) ? (/^['"](?:true|false)['"]$/.test(raw) ? 'boolean-string' : 'string')
      : /^[\[{]/.test(raw) ? 'collection' : 'expression';
const valueOf = (raw, type) => ['string', 'boolean-string'].includes(type) ? raw.slice(1, -1).replace(/\\([\\'"nrt])/g, (_, c) => ({ n: '\n', r: '\r', t: '\t' }[c] || c)) : raw;
const encoded = (value, type, raw) => ['string', 'boolean-string'].includes(type)
  ? `${raw[0]}${String(value).replace(/\\/g, '\\\\').replace(/\r/g, '\\r').replace(/\n/g, '\\n').replace(/\t/g, '\\t').replace(new RegExp(raw[0], 'g'), `\\${raw[0]}`)}${raw[0]}`
  : String(value);

function angularFields(text) {
  const match = /\bexport\s+const\s+environment\s*=\s*\{/m.exec(text);
  if (!match) throw fail('No exported environment object was found.');
  const fields = [];
  let i = match.index + match[0].length;
  const skip = () => {
    while (i < text.length) {
      if (/\s/.test(text[i])) { i++; continue; }
      if (text.startsWith('//', i)) { i = text.indexOf('\n', i); if (i < 0) i = text.length; continue; }
      if (text.startsWith('/*', i)) { const end = text.indexOf('*/', i + 2); if (end < 0) throw fail('Unclosed comment.'); i = end + 2; continue; }
      break;
    }
  };
  const readKey = () => {
    const q = text[i];
    if (q === '"' || q === "'") {
      const start = ++i;
      while (i < text.length && text[i] !== q) { if (text[i] === '\\') i++; i++; }
      if (i >= text.length) throw fail('Unclosed property name.');
      const key = text.slice(start, i); i++; return key;
    }
    const m = /^[A-Za-z_$][\w$-]*/.exec(text.slice(i));
    if (!m) throw fail('Could not read an environment property.');
    i += m[0].length; return m[0];
  };
  const readValueEnd = () => {
    let depth = 0, quote = '', escaped = false;
    for (; i < text.length; i++) {
      const c = text[i];
      if (quote) {
        if (escaped) escaped = false;
        else if (c === '\\') escaped = true;
        else if (c === quote) quote = '';
        continue;
      }
      if (c === '"' || c === "'" || c === '`') { quote = c; continue; }
      if (text.startsWith('//', i) && depth === 0) break;
      if (c === '(' || c === '[' || c === '{') depth++;
      else if (c === ')' || c === ']' || c === '}') { if (depth === 0) break; depth--; }
      else if (c === ',' && depth === 0) break;
    }
    return i;
  };
  const parseObject = (prefix) => {
    for (;;) {
      skip();
      if (text[i] === '}') { i++; return; }
      const key = readKey();
      skip();
      if (text[i++] !== ':') throw fail(`Missing colon after ${key}.`);
      skip();
      if (text[i] === '{') { i++; parseObject([...prefix, key]); }
      else {
        const start = i;
        let end = readValueEnd();
        while (end > start && /\s/.test(text[end - 1])) end--;
        const raw = text.slice(start, end);
        if (!raw) throw fail(`Missing value for ${key}.`);
        const type = typeOf(raw);
        fields.push({ index: fields.length, key, path: [...prefix, key].join(' › '), type, value: valueOf(raw, type), raw, valueStart: start, valueEnd: end });
      }
      skip();
      if (text[i] === ',') { i++; continue; }
      if (text[i] === '}') { i++; return; }
      throw fail(`Expected a comma after ${key}.`);
    }
  };
  parseObject([]);
  return fields;
}

function dotenvFields(text) {
  const fields = [];
  const lines = /[^\r\n]*(?:\r?\n|$)/g;
  for (const line of text.matchAll(lines)) {
    const m = /^(\s*(?:export\s+)?)([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)(\r?\n)?$/.exec(line[0]);
    if (!m) continue;
    const valueStart = line.index + m[0].indexOf(m[3], m[1].length + m[2].length);
    fields.push({ index: fields.length, key: m[2], path: m[2], type: 'string', value: m[3], raw: m[3], valueStart, valueEnd: valueStart + m[3].length });
  }
  return fields;
}

function parse(text, name) { return name.endsWith('.ts') ? angularFields(text) : dotenvFields(text); }

function apply(text, name, changes) {
  const fields = parse(text, name);
  const seen = new Set();
  const edits = [];
  for (const change of changes) {
    const field = fields[change.index];
    if (!field || field.path !== change.path || typeof change.value !== 'string' || change.value.length > 100000 || seen.has(change.index)) throw fail('Invalid environment setting edit.');
    seen.add(change.index);
    if (['boolean', 'boolean-string'].includes(field.type) && !/^(true|false)$/.test(change.value)) throw fail(`${field.path} must be true or false.`);
    if (field.type === 'number' && !/^-?\d+(?:\.\d+)?$/.test(change.value)) throw fail(`${field.path} must be a number.`);
    edits.push({ ...field, next: name.endsWith('.ts') ? encoded(change.value, field.type, field.raw) : change.value });
  }
  let result = text;
  for (const edit of edits.sort((a, b) => b.valueStart - a.valueStart)) result = result.slice(0, edit.valueStart) + edit.next + result.slice(edit.valueEnd);
  parse(result, name);
  return result;
}

module.exports = { parse, apply };
