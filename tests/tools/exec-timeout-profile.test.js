'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// The exec tool reads the profile where it picks its timeout; assert on the
// source so this does not need a live shell.
test('exec timeout default and ceiling follow the harness profile', () => {
  const src = fs.readFileSync(path.join(__dirname, '../../src/tools/tools.js'), 'utf8');
  assert.match(src, /timeout = \(lean \? harnessProfile\.LEAN_EXEC_DEFAULT_MS : 30000\)/);
  assert.match(src, /lean \? harnessProfile\.LEAN_EXEC_MAX_MS : 600000/);
  const h = require('../../src/agent/harness-profile');
  assert.equal(h.LEAN_EXEC_DEFAULT_MS, 120000);
  assert.equal(h.LEAN_EXEC_MAX_MS, 3600000);
});
