'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { attach, describe } = require('../vs-attach');

test('the Run log says whether Visual Studio attached, and what to do when it did not', async () => {
  assert.match(describe({ ok: true, solution: 'D:\\x\\BrainPayroll.sln' }), /attached \(BrainPayroll\.sln\)/);
  assert.match(describe({ reason: 'no-vs' }), /not open/);
  assert.match(describe({ reason: 'other-solution', open: 'D:\\other\\a.sln' }), /D:\\other\\a\.sln/); // PowerShell sends one item as text
  assert.match(describe({ reason: 'failed', detail: 'Access denied' }), /Access denied/);
  // a project file cannot smuggle anything into the process query
  assert.equal((await attach({ rootPid: 1, assembly: "a' OR 1=1", folder: '.', project: '.', waitSeconds: 1 })).ok, false);
});
