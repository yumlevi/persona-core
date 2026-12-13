'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const fs = require('node:fs');
const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const client = require('../../plugins/codex-sub/lib/client');
const SUB_USER = 'alice';
process.env.PERSONA_CHATGPT_SUB_USER = SUB_USER;
const home = `/data/codex-sub/${SUB_USER}/account/home`;
const root = `/data/codex-sub/${SUB_USER}/account/session-mocked`;
const prompt = 'Short chat question';
function run({ prompt, authorize = () => true, signal, onText, config = { chatgptSubUser: SUB_USER }, ...options }) {
  return client.runChat({ chat: { model: 'default', history: [], input: prompt.trim() ? [{ type: 'text', text: prompt }] : [],
    tools: [], ...options }, authorize, signal, onText, config });
}
const tid = 'thread';
const turnId = 'turn';
const final = { type: 'agentMessage', id: 'a', text: 'hello 🌎', phase: 'final_answer' };

// No child, filesystem mutations, auth files or network in normal tests.
function mockServer(t, opts = {}) {
  const calls = [], removed = [];
  const proc = new EventEmitter();
  const track = { calls, removed, methods: () => calls.map(m => m.method), closed: false };
  t.mock.method(fs, 'mkdirSync', () => {});
  t.mock.method(fs, 'lstatSync', path => [home, '/data/codex-sub', `/data/codex-sub/${SUB_USER}`, `/data/codex-sub/${SUB_USER}/account`].includes(path)
    ? { isDirectory: () => !opts.link, uid: process.getuid(), mode: opts.mode ?? 0o700 } : undefined);
  t.mock.method(fs, 'accessSync', () => {});
  t.mock.method(fs, 'realpathSync', () => home);
  t.mock.method(fs, 'mkdtempSync', () => root);
  t.mock.method(fs, 'readdirSync', () => []);
  t.mock.method(fs, 'rmSync', path => removed.push(path));
  proc.unref = () => { track.closed = true; };
  proc.stdout = new PassThrough();
  function emit(msg) {
    const bytes = Buffer.from(JSON.stringify(msg) + '\n');
    const split = Math.max(1, bytes.indexOf('🌎') + 2);
    proc.stdout.write(bytes.subarray(0, split));
    proc.stdout.write(bytes.subarray(split));
  }
  function note(method, fields) { emit({ method, params: { threadId: tid, turnId, ...fields } }); }
  proc.stdin = new Writable({ write(data, enc, done) {
    const msg = JSON.parse(data);
    calls.push(msg);
    const { id, method } = msg;
    const reply = result => emit({ id, result });
    if (opts.stopAt === method) opts.onStop?.({ emit, note, proc, id });
    else switch (method) {
      case 'initialize': reply({ userAgent: 'persona_codex_sub/0.177.3 (Linux)', codexHome: home }); break;
      case 'config/read': reply({ config: { ...track.config, ...opts.config } }); break;
      case 'account/read': reply({ account: { type: opts.type ?? 'chatgpt', email: 'private' }, requiresOpenaiAuth: true }); break;
      case 'account/rateLimits/read': reply({ ordinaryUsageAllowed: true, rateLimits: {}, ...opts.quota }); break;
      case 'model/list': reply({ data: [{ model: 'mock', isDefault: true, inputModalities: ['text', 'image'] }] }); break;
      case 'thread/inject_items': reply({}); break;
      case 'thread/start': reply({ model: 'mock',
        thread: { id: tid, cliVersion: '0.177.3', cwd: track.cwd, ephemeral: true,
          environments: [], modelProvider: 'openai', ...opts.thread },
        cwd: track.cwd, modelProvider: 'openai', approvalPolicy: 'never', approvalsReviewer: 'user',
        sandbox: { type: 'readOnly', networkAccess: false }, instructionSources: [], runtimeWorkspaceRoots: [track.cwd],
        ...opts.start,
      }); break;
      case 'mcpServerStatus/list': reply({ data: opts.mcp ?? [], nextCursor: null }); break;
      case 'turn/start':
        note('item/completed', { item: { type: 'reasoning', text: 'private' } });
        note('item/completed', { item: { ...final, phase: 'commentary', id: 'progress', text: 'working' } });
        note('item/completed', { item: { ...final, id: 'b', text: 'first' } });
        reply({ turn: { id: turnId } });
        note('item/agentMessage/delta', { itemId: 'a', delta: 'not final' });
        note('item/completed', { turnId: 'unrelated', item: { ...final, id: 'c', text: 'private' } });
        note('item/completed', { threadId: 'unrelated', item: { ...final, id: 'd', text: 'private' } });
        note('item/completed', { item: final });
        note('turn/completed', { turn: { id: turnId, status: 'completed', items: [final], ...opts.turn } });
        break;
    }
    done();
  } });
  t.mock.method(cp, 'spawn', (command, args, options) => {
    const config = { plugins: {}, model_providers: {}, chatgpt_base_url: 'https://chatgpt.com/backend-api/' };
    for (let i = 0; i < args.length; i++) {
      if (args[i] !== '-c') continue;
      const [key, value] = args[++i].split('=');
      const [a, b] = key.split('.');
      if (b) (config[a] ??= {})[b] = JSON.parse(value);
      else config[a] = JSON.parse(value);
    }
    Object.assign(track, { command, args, options, cwd: options.cwd, config });
    return proc;
  });
  return track;
}

test('status returns only booleans and never starts a thread', async t => {
  const s = mockServer(t);
  assert.deepEqual(await client.status(), { installed: true, signedIn: true });
  assert.deepEqual(s.methods(), ['initialize', 'initialized', 'config/read', 'account/read']);
  assert.deepEqual(s.calls.at(-1).params, { refreshToken: false });
  assert.deepEqual(s.removed, [root]);
});

test('CLI not installed', async t => {
  t.mock.method(fs, 'accessSync', () => { throw Error('missing'); });
  assert.deepEqual(await client.status(), { installed: false, signedIn: false });
});

for (const type of ['apiKey', 'amazonBedrock', 'gcp', 'unknown']) {
  test(`reject ${type}, no prompt disclosure`, async t => {
    const s = mockServer(t, { type });
    await assert.rejects(run({ prompt }), { code: 'auth' });
    assert(!s.methods().includes('thread/start'));
    assert(!JSON.stringify(s.calls).includes(prompt));
  });
}

test('unsigned status', async t => {
  mockServer(t, { stopAt: 'account/read', onStop: ({ emit, id }) => emit({ id, result: { account: null, requiresOpenaiAuth: true } }) });
  assert.deepEqual(await client.status(), { installed: true, signedIn: false });
});

test('one isolated text-only turn; validated item snapshots, early events, thread/turn scoping, utf8 framing', async t => {
  const s = mockServer(t);
  assert.deepEqual(await run({ prompt, config: { shell: true }, cwd: '/', env: {} }),
    { text: 'first\n\nhello 🌎', usage: undefined });
  assert.deepEqual(s.methods(), ['initialize', 'initialized', 'config/read', 'account/read', 'model/list', 'account/rateLimits/read', 'thread/start', 'mcpServerStatus/list', 'turn/start']);
  assert.equal(s.calls[5].params.supportsLunaReserve, false);
  assert.equal(s.command, '/workspace/.codex-runtime/node_modules/.bin/codex');
  assert.equal(s.cwd, `${root}/cwd`);
  assert.deepEqual(s.options.env, { HOME: root, CODEX_HOME: home, TMPDIR: root, PATH: '/usr/local/bin:/usr/bin:/bin', RUST_LOG: 'off' });
  assert.equal(s.options.shell, false);
  assert.equal(s.options.detached, true);
  assert.equal(s.options.stdio[2], 'ignore');
  assert.deepEqual(s.args.slice(0, 3), ['app-server', '--stdio', '--strict-config']);
  assert(!s.args.join(' ').includes(prompt));
  for (const k of ['shell_tool', 'apps', 'hooks', 'plugins', 'view_image', 'browser_use', 'unified_exec']) assert.equal(s.config.features[k], false);
  assert.equal(s.config.web_search, 'disabled');
  assert.equal(s.config.forced_login_method, 'chatgpt');
  assert.deepEqual(s.config.mcp_servers, {});
  const thread = s.calls[6].params;
  assert.equal(thread.ephemeral, true);
  assert.equal(thread.allowProviderModelFallback, false);
  assert.equal(thread.sandbox, 'read-only');
  assert.equal(thread.approvalPolicy, 'never');
  assert.deepEqual(thread.environments, []);
  assert.deepEqual(s.calls.at(-1).params, { threadId: tid, environments: [], serviceTierForTurn: 'default', input: [{ type: 'text', text: prompt }] });
  assert(s.closed);
  assert.deepEqual(s.removed, [root]);
});

for (const [name, opts] of Object.entries({
  symlink: { link: true }, readable: { mode: 0o755 }, 'enabled search': { config: { web_search: 'cached' } },
  'missing features': { config: { features: {} } }, 'writable sandbox': { start: { sandbox: { type: 'workspaceWrite' } } },
  'wrong cwd': { start: { cwd: '/' } }, 'missing environments': { thread: { environments: null } },
  'host environment': { thread: { environments: [{}] } }, persistent: { thread: { ephemeral: false } },
  'unknown version': { thread: { cliVersion: '1.0.0' } }, mcp: { mcp: [{}] },
})) {
  test(`fail closed before turn: ${name}`, async t => {
    const s = mockServer(t, opts);
    await assert.rejects(run({ prompt }), { code: 'isolation' });
    assert(!s.methods().includes('turn/start'));
  });
}

test('reject server approval requests and stop', async t => {
  const s = mockServer(t, { stopAt: 'turn/start', onStop: ({ emit }) => emit({ id: 42, method: 'item/commandExecution/requestApproval' }) });
  await assert.rejects(run({ prompt }), { code: 'isolation' });
  assert.deepEqual(s.calls.at(-1), { id: 42, result: { decision: 'cancel' } });
  assert(s.closed);
});

test('failed turn does not return partial answer or leak errors', async t => {
  mockServer(t, { turn: { status: 'failed', error: { message: 'private' } } });
  await assert.rejects(run({ prompt }), { code: 'failed', message: 'Codex did not complete the request.' });
});

for (const [name, onStop] of Object.entries({
  rpc: ({ emit, id }) => emit({ id, error: { message: 'private' } }),
  malformed: ({ proc }) => proc.stdout.write('private\n'),
  eof: ({ proc }) => proc.stdout.end(),
  excessive: ({ proc }) => proc.stdout.write('a'.repeat(16 * 1024 * 1024 + 1)),
  timeout: () => {},
})) {
  test(`bounded failure, cleanup: ${name}`, async t => {
    const s = mockServer(t, { stopAt: 'turn/start', onStop });
    if (name === 'timeout') {
      const timer = global.setTimeout;
      t.mock.method(global, 'setTimeout', fn => timer(fn, 10));
    }
    await assert.rejects(run({ prompt }), error => !String(error).includes('private') &&
      error.code === ({ timeout: 'timeout', excessive: 'limit' }[name] || 'failed'));
    assert(s.closed);
    assert.deepEqual(s.removed, [root]);
  });
}

test('pre-cancelled signal and invalid input do not spawn', async t => {
  const s = mockServer(t);
  await assert.rejects(run({ prompt, signal: AbortSignal.abort() }), { name: 'AbortError' });
  await assert.rejects(run({ prompt: ' ' }), { code: 'invalid' });
  assert.equal(s.command, undefined);
});

test('cancel during wait', async t => {
  const controller = new AbortController();
  const s = mockServer(t, { stopAt: 'turn/start', onStop: () => setImmediate(() => controller.abort()) });
  await assert.rejects(run({ prompt, signal: controller.signal }), { name: 'AbortError' });
  assert(s.closed);
});

// Optional installation check, deliberately not enabled in ordinary tests.
// Only invoke status, and require proof it got past the policy checks.
test('local unsigned CLI handshake', { skip: process.env.CODEX_TEST_UNSIGNED !== '1' }, async t => {
  const methods = [];
  let unsignedReply = false;
  const spawn = cp.spawn;
  t.mock.method(cp, 'spawn', (...args) => {
    const child = spawn(...args);
    let incoming = '';
    child.stdout.on('data', chunk => {
      const lines = (incoming + chunk.toString()).split('\n');
      incoming = lines.pop();
      for (const line of lines) {
        const msg = JSON.parse(line);
        if (msg.id === 3 && msg.result?.account === null && msg.result.requiresOpenaiAuth === true) unsignedReply = true;
      }
    });
    const write = child.stdin.write.bind(child.stdin);
    child.stdin.write = line => {
      const { method } = JSON.parse(line);
      methods.push(method);
      if (!['initialize', 'initialized', 'config/read', 'account/read'].includes(method)) throw Error('unexpected RPC');
      return write(line);
    };
    return child;
  });
  assert.deepEqual(await client.status(), { installed: true, signedIn: false });
  assert.deepEqual(methods, ['initialize', 'initialized', 'config/read', 'account/read']);
  assert.equal(unsignedReply, true);
});

test('caller authorization is re-checked in the same tick as the prompt send', async t => {
  const denied = mockServer(t);
  await assert.rejects(run({ prompt, authorize: () => !denied.methods().includes('mcpServerStatus/list') }), { code: 'forbidden' });
  // Denial happens after preflight, so the gate must sit at the send itself.
  assert(denied.methods().includes('thread/start'));
  assert(!denied.methods().includes('turn/start'));
  assert(!JSON.stringify(denied.calls).includes(prompt));
  const allowed = mockServer(t);
  const result = await run({ prompt, authorize: () => true });
  assert.equal(typeof result.text, 'string');
  assert(allowed.methods().includes('turn/start'));
  await assert.rejects(run({ prompt, authorize: 'yes' }), { code: 'forbidden' });
});

test('status honors the caller signal and stops its process', async t => {
  const s = mockServer(t, { stopAt: 'account/read' });
  const controller = new AbortController();
  const pending = client.status({ signal: controller.signal });
  controller.abort();
  assert.deepEqual(await pending, { installed: true, signedIn: false });
  assert(s.closed);
  assert.deepEqual(s.removed, [root]);
});

for (const quota of [{ ordinaryUsageAllowed: null }, { ordinaryUsageAllowed: false },
  { rateLimits: { primary: { usedPercent: 100 }, credits: { hasCredits: true } } },
  { rateLimitsByLimitId: { x: { normalModelSlug: 'mock', spendControlReached: true } } }]) {
  test('no included quota, no thread: ' + JSON.stringify(quota), async t => {
    const s = mockServer(t, { quota });
    await assert.rejects(run({ prompt }), { code: 'quota' });
    assert(!s.methods().includes('thread/start'));
  });
}

test('stream only matching final-answer deltas; reconcile snapshot and usage', async t => {
  const chunks = [];
  mockServer(t, { stopAt: 'turn/start', onStop({ id, emit, note }) {
    note('item/started', { item: { ...final, text: '' } });
    note('item/agentMessage/delta', { itemId: 'a', delta: 'hello' });
    note('item/agentMessage/delta', { itemId: 'other', delta: 'not for display' });
    emit({ id, result: { turn: { id: turnId } } });
    note('item/completed', { item: final });
    note('thread/tokenUsage/updated', { tokenUsage: { total: { outputTokens: 2 } } });
    note('turn/completed', { turn: { id: turnId, status: 'completed', items: [final] } });
  } });
  assert.deepEqual(await run({ prompt, onText: c => chunks.push(c) }), { text: final.text, usage: { outputTokens: 2 } });
  assert.deepEqual(chunks, ['hello', ' 🌎']);
});

const tool = { type: 'function', name: 'persona_read_file', inputSchema: { type: 'object' }, description: 'Read' };
for (const extra of [null, { tool: 'shell' }, { turnId: 'other' }, { namespace: 'x' }, { arguments: 'bad' }]) {
  test('dynamic RPC: ' + JSON.stringify(extra), async t => {
    const s = mockServer(t, { stopAt: 'turn/start', onStop({ id, emit, note }) {
      note('item/started', { item: { type: 'dynamicToolCall', tool: tool.name } });
      emit({ id: 44, method: 'item/tool/call', params: { threadId: tid, turnId, callId: 'c1', tool: tool.name,
        namespace: null, arguments: { path: 'p' }, ...extra } });
      emit({ id, result: { turn: { id: turnId } } });
    } });
    const result = run({ prompt, tools: [tool], history: [{ type: 'message', role: 'user', content: [] }] });
    if (extra) await assert.rejects(result, { code: 'isolation' });
    else assert.deepEqual((await result).call, { id: 'c1', name: 'read_file', input: { path: 'p' } });
    assert.equal(s.calls.at(-2).method, 'thread/inject_items');
    assert.equal(s.calls.at(-1).method, 'turn/start'); // no reply, no run
    assert(s.closed);
  });
}
