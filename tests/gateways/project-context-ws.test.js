'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { once } = require('node:events');
const WebSocket = require('ws');

const { WebGateway, _test } = require('../../src/gateways/web');

function makeLogger() {
  return { debug() {}, info() {}, warn() {}, error() {} };
}

async function getFreePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function connectWs(port, token) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(token)}`);
    const frames = [];
    const waiters = [];
    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(String(raw)); } catch { return; }
      frames.push(msg);
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].pred(msg, frames)) {
          const w = waiters.splice(i, 1)[0];
          clearTimeout(w.timer);
          w.resolve(msg);
        }
      }
    });
    ws.once('open', () => resolve({
      ws,
      frames,
      send(obj) { ws.send(JSON.stringify(obj)); },
      waitFor(pred, timeoutMs = 3000) {
        const hit = frames.find((m) => pred(m, frames));
        if (hit) return Promise.resolve(hit);
        return new Promise((res, rej) => {
          const entry = {
            pred,
            resolve: res,
            timer: setTimeout(() => {
              const idx = waiters.indexOf(entry);
              if (idx >= 0) waiters.splice(idx, 1);
              rej(new Error(`Timed out waiting for WS frame; received: ${JSON.stringify(frames.map((f) => f.type))}`));
            }, timeoutMs),
          };
          waiters.push(entry);
        });
      },
      async close() {
        if (ws.readyState === WebSocket.CLOSED) return;
        await new Promise((res) => {
          ws.once('close', res);
          ws.close();
        });
      },
    }));
    ws.once('error', reject);
  });
}

async function setupCliGateway(t, { pluginManager = null } = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'persona-project-context-'));
  const dataDir = path.join(tmpDir, 'data');
  const workspacePath = path.join(tmpDir, 'workspace');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(workspacePath, { recursive: true });

  const port = await getFreePort();
  const receivedCalls = [];
  const fakeAgent = {
    activeRuns: new Map(),
    _ultraAllowed: () => true,
    abortSessionKey: () => false,
    abortSession: () => false,
    async processMessage(opts) {
      receivedCalls.push(opts);
      return { text: 'ok', usage: { input_tokens: 1, output_tokens: 1 }, iterations: 1 };
    },
  };

  const gw = new WebGateway({
    config: {
      dataDir,
      workspacePath,
      webPort: port,
      webHost: '127.0.0.1',
      agentId: 'test-agent',
      displayName: 'Test Agent',
    },
    log: makeLogger(),
    graph: null,
    skills: null,
    _sessions: null,
    _agent: fakeAgent,
    _pluginManager: pluginManager,
    busySessions: (runs) => new Set(runs ? [...runs.keys()] : []),
    runningTasksForSession: () => [],
  });
  gw._currentWebPort = () => port;

  const started = gw._start(path.join(workspacePath, 'web'));
  assert.equal(started?.error, undefined);
  if (!gw.server.listening) await once(gw.server, 'listening');

  t.after(async () => {
    try { gw._stop(); } catch {}
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  });

  const cliToken = 'cli-test-token';
  gw._webSessions.set(cliToken, {
    type: 'cli',
    user: 'alice',
    created: Date.now(),
    expiresAt: Date.now() + 60_000,
    deviceId: 'dev-1',
  });

  return { gw, port, cliToken, receivedCalls };
}

test('_cacheCliProjectContext merges project:context frames for CLI sockets and ignores non-CLI sockets', () => {
  const cliWs = { _role: 'cli' };
  const first = _test._cacheCliProjectContext(cliWs, {
    type: 'project:context',
    sessionId: 'spore-code:alice:sess-1',
    cwd: '/repo/app',
    projectContext: { mode: 'plan', branch: 'main' },
  });
  assert.deepEqual(first, { mode: 'plan', branch: 'main', cwd: '/repo/app' });
  assert.deepEqual(cliWs._projectContexts.get('spore-code:alice:sess-1'), first);
  assert.deepEqual(cliWs._projectContext, first);
  assert.equal(cliWs._cwd, '/repo/app');

  const updated = _test._cacheCliProjectContext(cliWs, {
    type: 'project:context',
    sessionId: 'spore-code:alice:sess-1',
    projectContext: { mode: 'execute' },
  });
  assert.deepEqual(updated, { mode: 'execute', branch: 'main', cwd: '/repo/app' });

  const webWs = { _role: 'creator' };
  assert.equal(_test._cacheCliProjectContext(webWs, {
    type: 'project:context',
    sessionId: 'spore-code:alice:sess-1',
    projectContext: { mode: 'plan' },
  }), null);
  assert.equal(webWs._projectContext, undefined);
});

test('standalone project:context WS frame caches context even when no plugin registers a handler', async (t) => {
  const { port, cliToken, receivedCalls } = await setupCliGateway(t, {
    pluginManager: { resolveBareWsHandler: () => null },
  });

  const client = await connectWs(port, cliToken);
  t.after(() => client.close());
  await client.waitFor((m) => m.type === 'capabilities');

  const sessionId = 'cli:alice:no-plugin-1';
  client.send({
    type: 'project:context',
    sessionId,
    cwd: '/workspace/my-repo',
    projectContext: {
      mode: 'plan',
      repoName: 'my-repo',
      branch: 'feat/context-cache',
    },
  });

  // Synchronize with the gateway before submitting the follow-up chat turn.
  client.send({ type: 'ping' });
  await client.waitFor((m) => m.type === 'pong');

  client.send({
    type: 'chat:message',
    sessionId,
    content: 'Inspect the repo',
  });
  await client.waitFor((m) => m.type === 'chat:done');

  assert.equal(receivedCalls.length, 1);
  assert.deepEqual(receivedCalls[0].projectContext, {
    mode: 'plan',
    repoName: 'my-repo',
    branch: 'feat/context-cache',
    cwd: '/workspace/my-repo',
  });
});

test('project:context WS frame caches context AND dispatches to registered plugin handler', async (t) => {
  const pluginCalls = [];
  const { port, cliToken, receivedCalls } = await setupCliGateway(t, {
    pluginManager: {
      resolveBareWsHandler(type) {
        if (type !== 'project:context') return null;
        return {
          pluginId: 'spore-code',
          handler: async (ws, msg, ctx) => {
            pluginCalls.push({
              msgType: msg.type,
              sessionId: ctx.sessionId,
              cachedBeforeHandler: ws._projectContexts?.get(msg.sessionId),
            });
            ws.send(JSON.stringify({ type: 'project:context:ack', sessionId: msg.sessionId }));
          },
        };
      },
    },
  });

  const client = await connectWs(port, cliToken);
  t.after(() => client.close());
  await client.waitFor((m) => m.type === 'capabilities');

  const sessionId = 'cli:alice:with-plugin-1';
  client.send({
    type: 'project:context',
    sessionId,
    cwd: '/workspace/plugin-repo',
    projectContext: { mode: 'plan', branch: 'dev' },
  });
  await client.waitFor((m) => m.type === 'project:context:ack');

  assert.equal(pluginCalls.length, 1);
  assert.equal(pluginCalls[0].msgType, 'project:context');
  assert.equal(pluginCalls[0].sessionId, sessionId);
  assert.deepEqual(pluginCalls[0].cachedBeforeHandler, {
    mode: 'plan',
    branch: 'dev',
    cwd: '/workspace/plugin-repo',
  });

  client.send({
    type: 'chat:message',
    sessionId,
    content: 'Proceed with plan',
  });
  await client.waitFor((m) => m.type === 'chat:done');

  assert.equal(receivedCalls.length, 1);
  assert.deepEqual(receivedCalls[0].projectContext, {
    mode: 'plan',
    branch: 'dev',
    cwd: '/workspace/plugin-repo',
  });
});
