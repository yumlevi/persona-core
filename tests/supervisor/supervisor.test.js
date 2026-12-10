'use strict';

// End-to-end test of the self-edit supervisor against a throwaway "runtime":
// a tiny HTTP server whose source the test edits, breaks and restores.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn, execFileSync } = require('node:child_process');

const SUPERVISOR = path.join(__dirname, '..', '..', 'src', 'supervisor', 'supervisor.js');
const hasGit = (() => { try { execFileSync('git', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; } })();

const GOOD_APP = port => `
const http = require('node:http');
const { VERSION } = require('./version');
http.createServer((req, res) => res.end(JSON.stringify({ version: VERSION }))).listen(${port}, '127.0.0.1');
process.on('SIGTERM', () => process.exit(0));
`;

function freePort() {
  return new Promise(resolve => {
    const s = http.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

function control(socket, action, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: socket, path: `/${action}`, method: 'POST' }, res => {
      let data = '';
      res.on('data', c => { data += c; });
      res.on('end', () => { try { resolve(JSON.parse(data)); } catch (e) { reject(e); } });
    });
    req.on('error', reject);
    req.end(body ? JSON.stringify(body) : '');
  });
}

function version(port) {
  return new Promise(resolve => {
    const req = http.get(`http://127.0.0.1:${port}/health`, { timeout: 1000 }, res => {
      let data = '';
      res.on('data', c => { data += c; });
      res.on('end', () => { try { resolve(JSON.parse(data).version); } catch { resolve(null); } });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
  });
}

async function until(fn, ms = 20000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise(r => setTimeout(r, 150));
  }
}

async function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spore-supervisor-'));
  const work = path.join(dir, 'app');
  const port = await freePort();
  fs.mkdirSync(work);
  fs.writeFileSync(path.join(work, 'index.js'), GOOD_APP(port));
  fs.writeFileSync(path.join(work, 'version.js'), "exports.VERSION = 'v1';\n");
  const socket = path.join(dir, 'run', 'control.sock');
  const envFor = marker => ({
    ...process.env,
    SPORE_SELF_WORK_TREE: work,
    SPORE_SELF_DIR: path.join(dir, 'self'),
    SPORE_SELF_MARKER: path.join(dir, marker),
    SPORE_SELF_SOCKET: socket,
    SPORE_SELF_NO_DROP: '1',
    SPORE_SELF_HEALTH_URL: `http://127.0.0.1:${port}/health`,
    SPORE_SELF_TRIAL_SECONDS: '6',
    SPORE_SELF_SETTLE_SECONDS: '1',
    SPORE_SELF_STOP_GRACE_SECONDS: '3',
  });
  const start = (marker = 'marker-1') => {
    const proc = spawn(process.execPath, [SUPERVISOR], { env: envFor(marker), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    proc.stdout.on('data', d => { out += d; });
    proc.stderr.on('data', d => { out += d; });
    return { proc, output: () => out };
  };
  const stop = sup => new Promise(resolve => {
    if (sup.proc.exitCode !== null) return resolve();
    sup.proc.once('exit', resolve);
    sup.proc.kill('SIGTERM');
  });
  const status = () => JSON.parse(fs.readFileSync(path.join(dir, 'self', 'status.json'), 'utf8'));
  return { dir, work, port, socket, start, stop, status };
}

test('a working self-edit is adopted as the new known-good state', { skip: !hasGit }, async () => {
  const t = await setup();
  const sup = t.start();
  try {
    await until(async () => (await version(t.port)) === 'v1');
    const cp = await control(t.socket, 'checkpoint', { label: 'Before the change' });
    assert.match(cp.ref, /^cp\/.*before-the-change$/);

    fs.writeFileSync(path.join(t.work, 'version.js'), "exports.VERSION = 'v2';\n");
    const before = await control(t.socket, 'status');
    assert.equal(before.pendingRestart, true);
    assert.deepEqual(before.changedSinceKnownGood.map(f => f.path), ['version.js']);
    const diff = await control(t.socket, 'diff', {});
    assert.match(diff.diff, /\+exports\.VERSION = 'v2'/);

    const restart = await control(t.socket, 'restart', { reason: 'bump version' });
    assert.equal(restart.trial, true);
    await until(async () => (await version(t.port)) === 'v2');
    await until(() => t.status().boot?.result === 'ok' && t.status().boot.trial === true);
    const after = await control(t.socket, 'status');
    assert.equal(after.pendingRestart, false);
    assert.equal(after.head, after.knownGood);
  } finally {
    await t.stop(sup);
    fs.rmSync(t.dir, { recursive: true, force: true });
  }
});

test('a self-edit that cannot start is rolled back and kept for inspection', { skip: !hasGit }, async () => {
  const t = await setup();
  const sup = t.start();
  try {
    await until(async () => (await version(t.port)) === 'v1');
    fs.writeFileSync(path.join(t.work, 'version.js'), 'this is not javascript (\n');
    fs.writeFileSync(path.join(t.work, 'stray.js'), '// added by the bad edit\n');
    await control(t.socket, 'restart', { reason: 'bad edit' });

    await until(() => t.status().boot?.result === 'rolled_back');
    await until(async () => (await version(t.port)) === 'v1');
    const boot = t.status().boot;
    assert.equal(boot.why, 'exited during start');
    assert.match(boot.failedRef, /^failed\//);
    assert.ok(boot.logTail.some(line => /SyntaxError/.test(line)), 'the crash output is recorded');
    assert.equal(fs.readFileSync(path.join(t.work, 'version.js'), 'utf8'), "exports.VERSION = 'v1';\n");
    assert.equal(fs.existsSync(path.join(t.work, 'stray.js')), false, 'files the bad edit added are removed');

    const failedDiff = await control(t.socket, 'diff', { from: 'good', to: boot.failedRef });
    assert.match(failedDiff.diff, /this is not javascript/);
    const history = await control(t.socket, 'history');
    assert.ok(history.setAside.some(entry => entry.ref === boot.failedRef));
  } finally {
    await t.stop(sup);
    fs.rmSync(t.dir, { recursive: true, force: true });
  }
});

test('a self-edit that starts but never answers health checks is rolled back', { skip: !hasGit }, async () => {
  const t = await setup();
  const sup = t.start();
  try {
    await until(async () => (await version(t.port)) === 'v1');
    fs.writeFileSync(path.join(t.work, 'index.js'), "setInterval(() => {}, 1000); process.on('SIGTERM', () => process.exit(0));\n");
    await control(t.socket, 'restart', { reason: 'hangs' });
    await until(() => t.status().boot?.result === 'rolled_back', 30000);
    assert.equal(t.status().boot.why, 'never became healthy');
    await until(async () => (await version(t.port)) === 'v1');
  } finally {
    await t.stop(sup);
    fs.rmSync(t.dir, { recursive: true, force: true });
  }
});

test('restore puts an earlier checkpoint back and edits survive a rebuilt container', { skip: !hasGit }, async () => {
  const t = await setup();
  let sup = t.start();
  try {
    await until(async () => (await version(t.port)) === 'v1');
    fs.writeFileSync(path.join(t.work, 'version.js'), "exports.VERSION = 'v2';\n");
    await control(t.socket, 'restart', {});
    await until(async () => (await version(t.port)) === 'v2');
    await until(() => t.status().boot?.result === 'ok');

    // Restore to the image's code, then go forward again.
    const restored = await control(t.socket, 'restore', { ref: 'image' });
    assert.equal(restored.restartRequired, true);
    assert.equal(fs.readFileSync(path.join(t.work, 'version.js'), 'utf8'), "exports.VERSION = 'v1';\n");
    const bad = await control(t.socket, 'restore', { ref: '--upload-pack=x' });
    assert.match(bad.error, /invalid checkpoint/);
    await control(t.socket, 'restore', { ref: restored.previousStateKeptAs });
    assert.equal(fs.readFileSync(path.join(t.work, 'version.js'), 'utf8'), "exports.VERSION = 'v2';\n");
    await t.stop(sup);

    // A rebuilt container: the image's files are back (with a new image file),
    // and the marker that says "edits already applied" is gone.
    fs.writeFileSync(path.join(t.work, 'version.js'), "exports.VERSION = 'v1';\n");
    fs.writeFileSync(path.join(t.work, 'from-new-image.js'), '// shipped by the rebuilt image\n');
    const firstOk = t.status().boot.at;
    sup = t.start('marker-2');
    await until(async () => (await version(t.port)) === 'v2');
    assert.ok(fs.existsSync(path.join(t.work, 'from-new-image.js')), 'new image files are kept');
    assert.equal(t.status().merge.result, 'merged');

    // Rebuilt again, this time the image changes the same line: the image wins
    // and the edits are archived rather than lost.
    await until(() => t.status().boot.result === 'ok' && t.status().boot.at !== firstOk);
    await t.stop(sup);
    fs.writeFileSync(path.join(t.work, 'version.js'), "exports.VERSION = 'v3-image';\n");
    sup = t.start('marker-3');
    await until(async () => (await version(t.port)) === 'v3-image');
    const merge = t.status().merge;
    assert.equal(merge.result, 'conflict');
    const archived = await control(t.socket, 'diff', { from: 'image', to: merge.archivedAs });
    assert.match(archived.diff, /v2/);
  } finally {
    await t.stop(sup);
    fs.rmSync(t.dir, { recursive: true, force: true });
  }
});

test('stopping the container during a trial does not discard the edit', { skip: !hasGit }, async () => {
  const t = await setup();
  let sup = t.start();
  try {
    await until(async () => (await version(t.port)) === 'v1');
    fs.writeFileSync(path.join(t.work, 'version.js'), "exports.VERSION = 'v2';\n");
    await control(t.socket, 'restart', {});
    await until(async () => (await version(t.port)) === 'v2');
    await t.stop(sup); // before the trial has settled
    assert.equal(fs.readFileSync(path.join(t.work, 'version.js'), 'utf8'), "exports.VERSION = 'v2';\n");
    sup = t.start();
    await until(async () => (await version(t.port)) === 'v2');
    await until(() => t.status().boot?.result === 'ok');
  } finally {
    await t.stop(sup);
    fs.rmSync(t.dir, { recursive: true, force: true });
  }
});
