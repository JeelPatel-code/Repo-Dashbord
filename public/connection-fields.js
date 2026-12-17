// Structured fields for the SQL and Mongo connection strings used by the Run tab.
(function (root) {
  'use strict';
  const bool = (value) => /^(true|false)$/i.test(value) ? 'boolean' : 'text';

  function sql(value) {
    const fields = [];
    let start = 0, quote = '';
    const add = (end) => {
      const segment = value.slice(start, end);
      const eq = segment.indexOf('=');
      if (eq >= 0) {
        const key = segment.slice(0, eq).trim();
        const raw = segment.slice(eq + 1);
        const leading = (raw.match(/^\s*/) || [''])[0].length;
        const trailing = (raw.match(/\s*$/) || [''])[0].length;
        const from = start + eq + 1 + leading;
        const to = end - trailing;
        if (key && to >= from) fields.push({ key, value: value.slice(from, to), type: bool(value.slice(from, to)), from, to });
      }
      start = end + 1;
    };
    for (let i = 0; i < value.length; i++) {
      const c = value[i];
      if (quote) { if (c === quote) quote = ''; }
      else if (c === '"' || c === "'") quote = c;
      else if (c === ';') add(i);
    }
    add(value.length);
    if (!fields.length) return null;
    return {
      kind: 'sql', fields,
      serverField: fields.findIndex((f) => /^(data source|server|address|addr|network address)$/i.test(f.key)),
      update: (values) => {
        let next = value;
        for (const field of fields.map((f, i) => ({ ...f, next: values[i] })).sort((a, b) => b.from - a.from)) {
          if (field.next !== field.value) next = next.slice(0, field.from) + field.next + next.slice(field.to);
        }
        return next;
      },
    };
  }

  function mongo(value) {
    const m = /^(mongodb(?:\+srv)?:\/\/)(?:(.*?)@)?([^/?#]+)(\/[^?#]*)?(\?[^#]*)?$/i.exec(value);
    if (!m) return null;
    const credentials = m[2] || '';
    const colon = credentials.indexOf(':');
    const fields = [
      { key: 'Server', value: m[3], type: 'text' },
      { key: 'Database', value: (m[4] || '/').slice(1), type: 'text' },
    ];
    if (credentials) {
      fields.push({ key: 'User ID', value: decodeURIComponent(colon < 0 ? credentials : credentials.slice(0, colon)), type: 'text' });
      fields.push({ key: 'Password', value: colon < 0 ? '' : decodeURIComponent(credentials.slice(colon + 1)), type: 'text' });
    }
    if (m[5]) fields.push({ key: 'Options', value: m[5].slice(1), type: 'text' });
    return {
      kind: 'mongo', fields, serverField: 0,
      update: (values) => {
        let idx = 2, auth = '';
        if (credentials) { auth = `${encodeURIComponent(values[idx++])}:${encodeURIComponent(values[idx++])}@`; }
        const options = m[5] ? `?${values[idx]}` : '';
        return `${m[1]}${auth}${values[0]}/${values[1]}${options}`;
      },
    };
  }

  function parse(value) {
    if (/^mongodb(?:\+srv)?:\/\//i.test(value)) return mongo(value) || raw(value);
    return sql(value) || raw(value);
  }
  function raw(value) { return { kind: 'raw', fields: [{ key: 'Connection string', value, type: 'text' }], serverField: -1, update: (values) => values[0] }; }
  function withServer(old, host) {
    const suffix = /(?:,\d+|\\[^,;]+)$/.exec(old)?.[0] || '';
    return /[,\\]/.test(host) ? host : host + suffix;
  }
  const api = { parse, withServer };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.connectionFields = api;
})(globalThis);
