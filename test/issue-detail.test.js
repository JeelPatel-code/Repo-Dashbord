'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const store = require('../store');
const jira = require('../jira');
const gitlab = require('../gitlab');

test('Jira detail reads description, comments and available transitions without exposing credentials', async () => {
  const original = store.httpFetch;
  const paths = [];
  store.httpFetch = async (url) => {
    paths.push(url);
    const body = url.endsWith('/transitions')
      ? { transitions: [{ id: '31', name: 'Start progress', to: { name: 'In Progress' }, isAvailable: true }] }
      : { fields: { summary: 'Fix login', description: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Steps' }] }] }, status: { name: 'To Do' }, comment: { total: 1, comments: [{ id: '4', author: { displayName: 'A' }, body: { type: 'doc' } }] }, labels: ['auth'] } };
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    const detail = await jira.issueDetail({ site: 'https://example.atlassian.net', email: 'a@b.com', token: 'secret' }, 'ABC-12');
    assert.equal(detail.summary, 'Fix login');
    assert.equal(detail.comments[0].author, 'A');
    assert.equal(detail.transitions[0].to, 'In Progress');
    assert.deepEqual(detail.labels, ['auth']);
    assert.ok(paths.every(x => x.startsWith('https://example.atlassian.net/rest/api/3/issue/ABC-12')));
    assert.ok(!JSON.stringify(detail).includes('secret'));
    await assert.rejects(() => jira.issueDetail({}, '../ABC-12'), /valid Jira issue key/);
  } finally { store.httpFetch = original; }
});

test('GitLab detail includes human discussion and a new note uses the selected MR', async () => {
  const original = store.httpFetch;
  const calls = [];
  store.httpFetch = async (url, opts = {}) => {
    calls.push({ url, method: opts.method || 'GET', body: opts.body });
    const body = url.endsWith('/notes?per_page=100&sort=asc')
      ? [{ id: 7, system: false, author: { name: 'Reviewer' }, body: 'Please check this' }, { id: 8, system: true, body: 'changed status' }]
      : url.endsWith('/notes') ? { id: 9 }
      : { iid: 3, project_id: 42, title: 'Improve form', description: 'Details', labels: ['frontend'], source_branch: 'feature', target_branch: 'main', reviewers: [{ name: 'Reviewer' }] };
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    const creds = { base: 'https://gitlab.example.com', token: 'secret' };
    const detail = await gitlab.mrDetail(creds, 42, 3);
    assert.equal(detail.description, 'Details');
    assert.equal(detail.notes.length, 1);
    assert.deepEqual(detail.reviewers, ['Reviewer']);
    await gitlab.addMrNote(creds, 42, 3, 'Looks good');
    assert.equal(calls.at(-1).url, 'https://gitlab.example.com/api/v4/projects/42/merge_requests/3/notes');
    assert.equal(JSON.parse(calls.at(-1).body).body, 'Looks good');
    await assert.rejects(() => gitlab.addMrNote(creds, 0, 3, 'x'), /Invalid merge request/);
  } finally { store.httpFetch = original; }
});
