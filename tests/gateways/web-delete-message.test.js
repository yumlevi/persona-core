'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const { once } = require('node:events');
const crypto = require('node:crypto');
const WebSocket = require('ws');

const { WebGateway } = require('../../src/gateways/web');
const { SessionManager } = require('../../src/agent/sessions');

function makeLogger() {
  return { debug() {}, info() {}, warn() {}, error() {} };
}

function makeWebappUser(username, password, role = 'creator') {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.pbkdf2Sync(password, salt, 100000, 64, 'sha512').toString('hex');
  return { username, salt, hash, created: Date.now(), role };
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

function requestJson(port, { method = 'GET', path: reqPath = '/', body = null, cookie = '' } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === null ? null : JSON.stringify(body);
    const headers = {};
    if (payload !== null) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }
    if (cookie) headers.Cookie = cookie;
    const req = http.request({ hostname: '127.0.0.1', port, path: reqPath, method, headers }, (res) => {
      let raw = '';
      res.on('data', (c) => { raw += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(raw); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, json, raw });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function extractCookiePair(setCookieHeaders, name) {
  const list = Array.isArray(setCookieHeaders) ? setCookieHeaders : (setCookieHeaders ? [setCookieHeaders] : []);
  const found = list.find((h) => String(h).startsWith(`${name}=`) && !String(h).startsWith(`${name}=;`));
  return found ? found.split(';')[0] : null;
}

async function loginAndWsToken(port, username, password, cookieName) {
  const login = await requestJson(port, { method: 'POST', path: '/api/auth/login', body: { username, password } });
  assert.equal(login.status, 200, `login failed: ${login.raw}`);
  const cookie = extractCookiePair(login.headers['set-cookie'], cookieName);
  const tok = await requestJson(port, { path: '/api/ws-token', cookie });
  assert.equal(tok.status, 200);
  return tok.json.token;
}

function connectWs(port, token) {
  return new Promise((resolve, reject) => {
    const frames = [];
    const waiters = [];
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(token)}`);
    ws._frames = frames;
    ws.waitFor = (predicate, timeoutMs = 4000) => {
      const idx = frames.findIndex(predicate);
      if (idx !== -1) return Promise.resolve(frames.splice(idx, 1)[0]);
      return new Promise((res, rej) => {
        const timer = setTimeout(() => {
          const i = waiters.findIndex((w) => w.res === res);
          if (i !== -1) waiters.splice(i, 1);
          rej(new Error(`Timed out waiting for WS frame. Remaining: ${JSON.stringify(frames.map((f) => f.type))}`));
        }, timeoutMs);
        waiters.push({ predicate, res, timer });
      });
    };
    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      for (let i = 0; i < waiters.length; i++) {
        if (waiters[i].predicate(msg)) {
          const w = waiters.splice(i, 1)[0];
          clearTimeout(w.timer);
          w.res(msg);
          return;
        }
      }
      frames.push(msg);
    });
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

test('chat:delete-message and chat:rewind work for CLI/Desktop and WebUI sessions', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spore-delmsg-ws-'));
  const port = await getFreePort();
  fs.writeFileSync(
    path.join(tmpDir, 'webapp-users.json'),
    JSON.stringify([
      makeWebappUser('devuser', 'secret-pass', 'creator'),
      makeWebappUser('alice', 'alice-pass', 'webapp'),
    ])
  );

  const sessions = new SessionManager(
    { dataDir: tmpDir, sessionDbPath: path.join(tmpDir, 'sessions.db'), maxSessionMessages: 200 },
    makeLogger(),
    null
  );
  assert.equal(sessions.init(), true);

  const fakeAgent = {
    activeRuns: new Set(),
    async processMessage(opts) {
      const key = sessions.constructor.buildKey(opts.channelId, opts.isDm, opts.userId);
      sessions.addMessage(key, 'user', opts.content);
      const reply = `echo:${opts.content}`;
      sessions.addMessage(key, 'assistant', reply);
      opts.onTextDelta?.(reply);
      return { text: reply, iterations: 1, usage: { input_tokens: 1, output_tokens: 1 } };
    },
    abortSession() { return false; },
    abortSessionKey() { return false; },
    _ultraAllowed() { return true; },
  };

  const gw = new WebGateway({
    config: {
      webPort: port,
      dataDir: tmpDir,
      workspacePath: tmpDir,
      webAuthUser: 'devuser',
      webAuthPass: 'secret-pass',
      allowInsecureAuth: true,
    },
    log: makeLogger(),
    graph: null,
    skills: null,
    _sessions: sessions,
    _agent: fakeAgent,
    busySessions: () => new Set(),
    runningTasksForSession: () => [],
    isCliLocalTool: () => false,
    isCliServerTool: () => false,
  });
  gw._currentWebPort = () => port;

  const started = gw._start(path.join(tmpDir, 'web'));
  assert.equal(started?.error, undefined);
  if (!gw.server.listening) await once(gw.server, 'listening');
  t.after(async () => {
    try { gw._stop(); } catch {}
    try { sessions.close(); } catch {}
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  });

  const webToken = await loginAndWsToken(port, 'devuser', 'secret-pass', 'spore_session');
  const aliceToken = await loginAndWsToken(port, 'alice', 'alice-pass', 'spore_webapp');
  const cliToken = 'cli-test-token-' + crypto.randomBytes(6).toString('hex');
  gw._webSessions.set(cliToken, { user: 'devuser', type: 'cli', created: Date.now() });

  const webWs = await connectWs(port, webToken);
  const aliceWs = await connectWs(port, aliceToken);
  const cliWs = await connectWs(port, cliToken);
  t.after(() => {
    try { webWs.close(); } catch {}
    try { aliceWs.close(); } catch {}
    try { cliWs.close(); } catch {}
  });

  await webWs.waitFor((m) => m.type === 'capabilities');
  await aliceWs.waitFor((m) => m.type === 'capabilities');
  await cliWs.waitFor((m) => m.type === 'capabilities');

  // ── CLI / Desktop session ──────────────────────────────────────────
  const sid = 'cli:devuser@spore-demo-abc123-9999';
  cliWs.send(JSON.stringify({
    type: 'session:start',
    sessionId: sid,
    userName: 'devuser',
    cwd: '/Users/devuser/code/spore-demo',
    clientVersion: 'persona-desktop/0.5.4',
    projectContext: { cwd: '/Users/devuser/code/spore-demo', mode: 'execute' },
  }));
  await webWs.waitFor((m) => m.type === 'cli:sessions' && m.sessions.some((s) => s.sessionId === sid));

  const cliKey = sessions.constructor.buildKey(sid, false, 'devuser');
  const keepUser = sessions.addMessage(cliKey, 'user', 'first question that stays');
  const keepAssistant = sessions.addMessage(cliKey, 'assistant', 'first answer that stays');
  const dropUser = sessions.addMessage(cliKey, 'user', 'second question that goes away');
  const dropAssistant = sessions.addMessage(cliKey, 'assistant', 'second answer that goes away');

  // Another user may not delete from devuser's session.
  aliceWs.send(JSON.stringify({ type: 'chat:delete-message', sessionId: sid, messageId: dropUser, mode: 'rewind' }));
  const denied = await aliceWs.waitFor((m) => m.type === 'chat:delete-message:ack');
  assert.equal(denied.ok, false);
  assert.match(denied.error, /Access denied/i);
  assert.equal(sessions.getMessageCount(cliKey), 4, 'nothing deleted for the denied request');

  // A running turn blocks deletion.
  fakeAgent.activeRuns.add(cliKey);
  webWs.send(JSON.stringify({ type: 'chat:delete-message', sessionId: sid, messageId: dropUser, mode: 'rewind' }));
  const busyAck = await webWs.waitFor((m) => m.type === 'chat:delete-message:ack');
  assert.equal(busyAck.ok, false);
  assert.match(busyAck.error, /Stop the active run/i);
  fakeAgent.activeRuns.delete(cliKey);

  // Owner rewinds: the target row and everything after it go, and the origin
  // CLI client is pushed a fresh history.
  webWs.send(JSON.stringify({ type: 'chat:rewind', sessionId: sid, messageId: dropUser }));
  const ack = await webWs.waitFor((m) => m.type === 'chat:delete-message:ack');
  assert.equal(ack.ok, true);
  assert.equal(ack.mode, 'rewind');
  assert.equal(ack.deletedCount, 2);
  assert.deepEqual(ack.deletedIds, [dropUser, dropAssistant]);
  assert.ok(ack.memoryCleanup, 'memory cleanup summary is returned');

  const remaining = sessions.db.prepare('SELECT id FROM messages WHERE session_key = ? ORDER BY id').all(cliKey);
  assert.deepEqual(remaining.map(r => Number(r.id)), [keepUser, keepAssistant]);

  const pushed = await cliWs.waitFor((m) => m.type === 'chat:history' && m.sessionId === sid);
  assert.equal(pushed.busy, false);
  assert.deepEqual(pushed.messages.map(m => m.id), [keepUser, keepAssistant]);

  // Unknown message id is refused.
  webWs.send(JSON.stringify({ type: 'chat:delete-message', sessionId: sid, messageId: 999999, mode: 'message' }));
  const missing = await webWs.waitFor((m) => m.type === 'chat:delete-message:ack');
  assert.equal(missing.ok, false);
  assert.match(missing.error, /not found/i);

  // ── WebUI chat ────────────────────────────────────────────────────
  const webSid = 'web:chat:abcdef123';
  const webKey = sessions.constructor.buildKey(sid, false, 'devuser'); // placeholder, replaced below
  const webChatKey = `webchat:devuser:${webSid.split(':').pop()}`;
  assert.notEqual(webKey, webChatKey);
  const webUser = sessions.addMessage(webChatKey, 'user', 'web question one');
  const webAssistant = sessions.addMessage(webChatKey, 'assistant', 'web answer one');
  const webUser2 = sessions.addMessage(webChatKey, 'user', 'web question two');
  sessions.addMessage(webChatKey, 'assistant', 'web answer two');

  webWs.send(JSON.stringify({ type: 'chat:delete-message', sessionId: webSid, messageId: webUser2, mode: 'turn' }));
  const webAck = await webWs.waitFor((m) => m.type === 'chat:delete-message:ack');
  assert.equal(webAck.ok, true);
  assert.equal(webAck.mode, 'turn');
  assert.equal(webAck.deletedCount, 2);
  // 'turn' removes that prompt and its reply; the earlier turn is untouched.
  const webRemaining = sessions.db.prepare('SELECT id FROM messages WHERE session_key = ? ORDER BY id').all(webChatKey);
  assert.deepEqual(webRemaining.map(r => Number(r.id)), [webUser, webAssistant]);

  // Alice cannot reach devuser's web chat — her key is her own.
  aliceWs.send(JSON.stringify({ type: 'chat:delete-message', sessionId: webSid, messageId: webUser, mode: 'rewind' }));
  const aliceWebAck = await aliceWs.waitFor((m) => m.type === 'chat:delete-message:ack');
  assert.equal(aliceWebAck.ok, false);
  assert.equal(sessions.getMessageCount(webChatKey), 2, "devuser's web chat untouched");

  // ── chat:done carries the row ids of the finished turn ────────────
  webWs.send(JSON.stringify({ type: 'chat', sessionId: webSid, content: 'live turn please' }));
  const done = await webWs.waitFor((m) => m.type === 'chat:done');
  const liveUser = sessions.db.prepare("SELECT id FROM messages WHERE session_key = ? AND role = 'user' ORDER BY id DESC LIMIT 1").get(webChatKey);
  const liveAssistant = sessions.db.prepare("SELECT id FROM messages WHERE session_key = ? AND role = 'assistant' ORDER BY id DESC LIMIT 1").get(webChatKey);
  assert.equal(done.userMessageId, Number(liveUser.id));
  assert.equal(done.assistantMessageId, Number(liveAssistant.id));
});
