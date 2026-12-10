'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { ToolSystem } = require('../../src/tools');

function makeTools() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spore-abort-'));
  const log = { debug() {}, info() {}, warn() {}, error() {} };
  const tools = new ToolSystem({ dataDir: dir, workspacePath: dir, sharedSkillsDir: path.join(dir, 'skills'), sessionDbPath: path.join(dir, 'sessions.db') }, log, null, null, null);
  return { tools, dir };
}
const STOPPED = /Aborted by user/;

test('a stop in one session does not block tools in another', async () => {
  const { tools, dir } = makeTools();
  const a = new AbortController(), b = new AbortController();
  tools._sessionContexts = new Map([['A', { abortSignal: a.signal }], ['B', { abortSignal: b.signal }]]);
  // A started last, so the shared field holds A's signal; then A is stopped.
  tools._abortSignal = a.signal;
  a.abort();

  const file = path.join(dir, 'b.txt');
  const other = await tools.executeTool('write_file', { path: file, content: 'x' }, { sessionKey: 'B', platform: 'web', abortSignal: b.signal });
  assert.doesNotMatch(String(other?.error || ''), STOPPED);

  const own = await tools.executeTool('write_file', { path: file, content: 'x' }, { sessionKey: 'A', platform: 'web', abortSignal: a.signal });
  assert.match(String(own?.error || ''), STOPPED);
});

test('a stopped session is blocked even when the shared signal belongs to a running one', async () => {
  const { tools, dir } = makeTools();
  const a = new AbortController(), b = new AbortController();
  tools._sessionContexts = new Map([['A', { abortSignal: a.signal }], ['B', { abortSignal: b.signal }]]);
  tools._abortSignal = b.signal;   // B started last and is still running
  a.abort();

  // The call knows only its session key; the signal comes from that session's own context.
  const own = await tools.executeTool('write_file', { path: path.join(dir, 'a.txt'), content: 'x' }, { sessionKey: 'A', platform: 'web' });
  assert.match(String(own?.error || ''), STOPPED);
});
