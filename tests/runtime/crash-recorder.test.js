'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const recorderPath = path.join(__dirname, '..', '..', 'src', 'lib', 'crash-recorder.js');

function run(dataDir, body) {
  const script = `const r = require(${JSON.stringify(recorderPath)}); const out = r.start({ dataDir: ${JSON.stringify(dataDir)}, getActiveRuns: () => 2 }); ${body}`;
  return spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' });
}

function events(dataDir) {
  return fs.readFileSync(path.join(dataDir, 'crash-recorder', 'events.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
}

test('records boot, exit code and the next boot sees a clean exit', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spore-crash-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  run(dir, 'process.exit(3);');
  const first = events(dir);
  assert.deepEqual(first.map(e => e.event), ['boot', 'exit']);
  assert.equal(first[0].previousUnclean, null);
  assert.equal(first[1].code, 3);
  assert.equal(first[1].activeRuns, 2);
  assert.ok(first[1].rssMb > 0);
  assert.ok(fs.existsSync(path.join(dir, 'crash-recorder', 'heartbeat.json')));

  const second = run(dir, 'console.log(require(' + JSON.stringify(recorderPath) + ').describePrevious(out.previous));');
  assert.match(second.stdout, /exited cleanly \(code 3\)/);
});

test('an uncaught error is recorded with its stack', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spore-crash-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  run(dir, 'setTimeout(() => { throw new Error("boom in handler"); }, 5);');
  const recorded = events(dir).find(e => e.event === 'uncaughtException');
  assert.ok(recorded);
  assert.equal(recorded.message, 'boom in handler');
  assert.match(recorded.stack, /boom in handler/);
});

test('a killed process is reported as an unclean exit on the next boot', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spore-crash-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // SIGKILL: nothing can run in-process, so no exit event is written.
  run(dir, 'process.kill(process.pid, "SIGKILL");');
  assert.deepEqual(events(dir).map(e => e.event), ['boot']);

  const next = run(dir, 'console.log(JSON.stringify(out.previous)); console.log(require(' + JSON.stringify(recorderPath) + ').describePrevious(out.previous));');
  assert.match(next.stdout, /"previousUnclean":true/);
  assert.match(next.stdout, /ended WITHOUT a recorded exit/);
});
