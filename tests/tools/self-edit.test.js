'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { ToolSystem } = require('../../src/tools/tools');
const untrustedGuard = require('../../src/agent/untrusted-guard');
const selfEdit = require('../../src/lib/self-edit');

// _safePath and the verdict only need config, a logger and the turn context.
function tools({ srcEditable = true, trigger = 'dm', sessionKey = 'web:self-edit-test' } = {}) {
  const t = Object.create(ToolSystem.prototype);
  t.config = { srcEditable, workspacePath: '/workspace', hostReadPaths: [], extraPaths: [] };
  t.log = { warn() {}, info() {} };
  t._ctx = () => ({ trigger, sessionKey });
  return t;
}

test('own code is read-only unless self-editing is on', () => {
  const off = tools({ srcEditable: false });
  assert.match(off._safePath('/app/agent/loop.js', true).error, /outside allowed paths/);
  assert.equal(off._safePath('/app/agent/loop.js', false).path, '/app/agent/loop.js');
  assert.equal(off._safePath('/app/static/x.html', true).path, '/app/static/x.html');
});

test('with self-editing on, a direct user turn may write own code but not dependencies', () => {
  const on = tools();
  assert.equal(on._safePath('/app/agent/loop.js', true).path, '/app/agent/loop.js');
  assert.equal(on._safePath('/app/tests/agent/new.test.js', true).path, '/app/tests/agent/new.test.js');
  assert.match(on._safePath('/app/node_modules/ws/index.js', true).error, /dependencies are not editable/);
  assert.match(on._safePath('/app/.env', true).error, /protected file/);
  assert.match(on._safePath('/etc/passwd', true).error, /outside allowed paths/);
});

test('background turns and turns that read outside content may not self-edit', async () => {
  for (const trigger of ['lull', 'cron', 'wakeup:reminder', null]) {
    const t = tools({ trigger });
    t._currentTrigger = undefined;
    assert.match(t._safePath('/app/agent/loop.js', true).error, /directly asked/, String(trigger));
    assert.match((await t._selfEditTool({ action: 'restart' })).error, /directly asked/);
    assert.match((await t._selfEditTool({ action: 'restore', ref: 'image' })).error, /directly asked/);
  }
  const key = 'web:self-edit-tainted';
  untrustedGuard.markTainted(key, { tool: 'web_fetch', host: 'example.com' });
  try {
    const t = tools({ sessionKey: key });
    assert.match(t._safePath('/app/agent/loop.js', true).error, /content from outside/);
    assert.match((await t._selfEditTool({ action: 'restart' })).error, /content from outside/);
  } finally {
    untrustedGuard.reset(key);
  }
});

test('self_edit reports plainly when the instance has it switched off or no supervisor', async () => {
  assert.match((await tools({ srcEditable: false })._selfEditTool({ action: 'status' })).error, /Self-editing is off/);
  const prev = process.env.SPORE_SELF_SOCKET;
  process.env.SPORE_SELF_SOCKET = path.join(os.tmpdir(), 'no-such-supervisor.sock');
  try {
    assert.match((await tools()._selfEditTool({ action: 'status' })).error, /supervisor is not running/);
    assert.match((await tools()._selfEditTool({ action: 'restart' })).error, /supervisor is not running/);
    assert.match((await tools()._selfEditTool({ action: 'nope' })).error, /Unknown action/);
  } finally {
    if (prev === undefined) delete process.env.SPORE_SELF_SOCKET; else process.env.SPORE_SELF_SOCKET = prev;
  }
});

test('the isolated test run executes tests against a copy laid out like the repo', async () => {
  const app = fs.mkdtempSync(path.join(os.tmpdir(), 'spore-selftest-app-'));
  try {
    fs.mkdirSync(path.join(app, 'lib'));
    fs.mkdirSync(path.join(app, 'node_modules'));
    fs.mkdirSync(path.join(app, 'plugins'));
    fs.mkdirSync(path.join(app, 'tests', 'lib'), { recursive: true });
    fs.writeFileSync(path.join(app, 'lib', 'add.js'), 'module.exports = (a, b) => a + b;\n');
    const body = expected => `const test = require('node:test'); const assert = require('node:assert/strict');
const add = require('../../src/lib/add');
test('adds', () => assert.equal(add(1, 2), ${expected}));\n`;
    fs.writeFileSync(path.join(app, 'tests', 'lib', 'add.test.js'), body(3));
    fs.writeFileSync(path.join(app, 'tests', 'lib', 'broken.test.js'), body(4));

    const good = await selfEdit.runTests({ appDir: app, pattern: 'add' });
    assert.equal(good.passed, true);
    assert.equal(good.pass, 1);

    const all = await selfEdit.runTests({ appDir: app });
    assert.equal(all.passed, false);
    assert.equal(all.fail, 1);
    assert.match(all.failures[0], /not ok \d+ - adds/);

    assert.match((await selfEdit.runTests({ appDir: app, pattern: 'zzz' })).error, /No test file matches/);
  } finally {
    fs.rmSync(app, { recursive: true, force: true });
  }
});

test('queued self-restart waits until all other active threads and sub-agent tasks are idle', async () => {
  const t = tools({ sessionKey: 'web:chat:a' });
  t._agent = { activeRuns: new Set(['web:chat:a', 'web:chat:b']) };
  t._delegatedTasks = new Map([['t1', { taskId: 't1', status: 'running' }]]);
  t._selfRestartGraceMs = 10;

  let restartCalls = 0;
  const origCall = selfEdit.call;
  selfEdit.call = async (action, payload) => {
    if (action === 'restart') { restartCalls++; return { ok: true, reason: payload.reason }; }
    return origCall(action, payload);
  };

  try {
    t._pendingSelfRestart = { sessionKey: 'web:chat:a', reason: 'wait-for-idle', at: Date.now(), turnDone: false };

    // Requesting turn ends, but thread B and sub-agent t1 are still running.
    t._agent.activeRuns.delete('web:chat:a');
    assert.equal(await t._flushSelfRestart('web:chat:a'), false);
    assert.equal(restartCalls, 0);
    assert.ok(t._pendingSelfRestart, 'restart stays armed while thread B & task t1 run');

    // Thread B finishes, but sub-agent t1 is still running.
    t._agent.activeRuns.delete('web:chat:b');
    assert.equal(await t._flushSelfRestart('web:chat:b'), false);
    assert.equal(restartCalls, 0);
    assert.ok(t._pendingSelfRestart, 'restart stays armed while task t1 runs');

    // Sub-agent t1 finishes — now everything is idle and restart fires.
    t._delegatedTasks.get('t1').status = 'done';
    assert.equal(await t._flushSelfRestart(null), true);
    assert.equal(restartCalls, 1);
    assert.equal(t._pendingSelfRestart, null);
  } finally {
    if (t._selfRestartTimer) clearTimeout(t._selfRestartTimer);
    selfEdit.call = origCall;
  }
});
