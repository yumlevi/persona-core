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

const { WebGateway, _test } = require('../../src/gateways/web');
const { SessionManager } = require('../../src/agent/sessions');
const { ToolSystem } = require('../../src/tools/tools');
const { RuntimeJobQueue } = require('../../src/runtime/job-queue');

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

test('helper checks classify owned CLI sessions and parse metadata', () => {
  assert.equal(_test._isOwnedCliSessionId('cli:devuser@repo-abc123-xyz9', 'devuser'), true);
  assert.equal(_test._isOwnedCliSessionId('cli:other@repo-abc123-xyz9', 'devuser'), false);
  assert.equal(_test._isOwnedCliSessionId('web:chat:abc123', 'devuser'), false);

  assert.equal(_test._isCliChatSession({ _role: 'creator', _user: 'devuser' }, 'cli:devuser@repo-abc123-xyz9'), true);
  assert.equal(_test._isCliChatSession({ _role: 'creator', _user: 'devuser' }, 'cli:other@repo-abc123-xyz9'), false);
  assert.equal(_test._isCliChatSession({ _role: 'creator', _user: 'devuser' }, 'web:chat:abc123'), false);

  const metaDesktop = _test._parseCliSessionMeta('cli:devuser@my-app-123456-abcd', {
    cwd: '/Users/devuser/dev/my-app',
    clientVersion: 'persona-desktop/0.5.4',
    projectContext: { gitBranch: 'main', mode: 'execute' },
  });
  assert.equal(metaDesktop.project, 'my-app');
  assert.equal(metaDesktop.clientKind, 'desktop');
  assert.equal(metaDesktop.branch, 'main');
  assert.equal(metaDesktop.mode, 'execute');
});

test('web observer sees live Persona Code / Desktop sessions, chats through them while online, and is blocked when offline', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spore-cli-obs-'));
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

  const receivedTurns = [];
  const fakeAgent = {
    activeRuns: new Set(),
    async processMessage(opts) {
      receivedTurns.push(opts);
      const key = sessions.constructor.buildKey(opts.channelId, opts.isDm, opts.userId);
      sessions.addMessage(key, 'user', opts.content);
      const reply = `echo:${opts.content} (platform=${opts.platform}, cwd=${opts.clientCwd || 'none'})`;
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

  // Issue a CLI-typed session token directly in the gateway's session map.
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

  const sid = 'cli:devuser@spore-demo-abc123-9999';
  cliWs.send(JSON.stringify({
    type: 'session:start',
    sessionId: sid,
    userName: 'devuser',
    cwd: '/Users/devuser/code/spore-demo',
    clientVersion: 'persona-desktop/0.5.4',
    projectContext: { cwd: '/Users/devuser/code/spore-demo', gitBranch: 'feat/live', mode: 'execute' },
  }));

  // devuser's WebUI gets pushed the live session immediately
  const livePush = await webWs.waitFor((m) => m.type === 'cli:sessions' && m.sessions.some((s) => s.sessionId === sid));
  const entry = livePush.sessions.find((s) => s.sessionId === sid);
  assert.equal(entry.project, 'spore-demo');
  assert.equal(entry.clientKind, 'desktop');
  assert.equal(entry.branch, 'feat/live');
  assert.equal(entry.online, true);

  // Another user (alice) must NOT see devuser's session or be allowed to observe it
  aliceWs.send(JSON.stringify({ type: 'cli:sessions' }));
  const aliceList = await aliceWs.waitFor((m) => m.type === 'cli:sessions');
  assert.equal(aliceList.sessions.length, 0);
  aliceWs.send(JSON.stringify({ type: 'session:observe', sessionId: sid }));
  const aliceDenied = await aliceWs.waitFor((m) => m.type === 'session:observe:error');
  assert.match(aliceDenied.error, /Access denied/i);

  // devuser's WebUI observes the session and sends a message through it
  webWs.send(JSON.stringify({ type: 'session:observe', sessionId: sid }));
  const obsOk = await webWs.waitFor((m) => m.type === 'session:observe:ok' && m.sessionId === sid);
  assert.equal(obsOk.cliConnected, true);

  webWs.send(JSON.stringify({ type: 'chat', sessionId: sid, content: 'run tests please' }));

  // Origin CLI receives the echoed user message + reply, and WebUI receives the reply too
  const cliEcho = await cliWs.waitFor((m) => m.type === 'chat:user-message' && m.sessionId === sid);
  assert.equal(cliEcho.text, 'run tests please');
  const webDone = await webWs.waitFor((m) => m.type === 'chat:done' && m.sessionId === sid);
  const cliDone = await cliWs.waitFor((m) => m.type === 'chat:done' && m.sessionId === sid);
  assert.match(webDone.text, /platform=cli/);
  assert.match(webDone.text, /spore-demo/);
  assert.equal(cliDone.text, webDone.text);
  assert.equal(receivedTurns[0].platform, 'cli');
  assert.equal(receivedTurns[0].clientCwd, '/Users/devuser/code/spore-demo');

  // Requesting history from WebUI returns the CLI conversation messages
  webWs.send(JSON.stringify({ type: 'chat:history-request', sessionId: sid }));
  const hist = await webWs.waitFor((m) => m.type === 'chat:history' && m.sessionId === sid);
  assert.equal(hist.cliConnected, true);
  assert.equal(hist.messages.length, 2);

  // Renaming the live session from WebUI persists and broadcasts the new title
  webWs.send(JSON.stringify({ type: 'cli:rename', sessionId: sid, title: 'Cluster headnode SSH' }));
  const renamedPush = await webWs.waitFor(
    (m) => m.type === 'cli:sessions' && m.sessions.some((s) => s.sessionId === sid && s.title === 'Cluster headnode SSH')
  );
  assert.equal(renamedPush.sessions.find((s) => s.sessionId === sid).titleSource, 'user');

  // Desktop vs Code session ID classification works even without clientVersion
  const desktopById = _test._parseCliSessionMeta('cli:devuser@workstation-6ba25cfa-20261208T190000Z', {
    cwd: '/Users/devuser',
    projectContext: { OS: 'darwin' },
  });
  assert.equal(desktopById.clientKind, 'desktop');
  assert.equal(desktopById.project, '~ (devuser)');
  assert.equal(desktopById.os, 'macOS');

  const codeById = _test._parseCliSessionMeta('cli:devuser@code-mxf1i30a-2aj0', {
    cwd: '/Users/devuser/code',
    clientVersion: 'persona-code/0.1.4',
  });
  assert.equal(codeById.clientKind, 'code');
  assert.equal(codeById.project, 'code');

  // Disconnect CLI origin → WebUI receives cli:status offline + updated empty list
  cliWs.close();
  const offlineStatus = await webWs.waitFor((m) => m.type === 'cli:status' && m.sessionId === sid && m.cliConnected === false);
  assert.equal(offlineStatus.cliConnected, false);
  const emptyList = await webWs.waitFor((m) => m.type === 'cli:sessions' && m.sessions.length === 0);
  assert.equal(emptyList.sessions.length, 0);

  // Sending a chat from WebUI while CLI is offline is cleanly rejected
  webWs.send(JSON.stringify({ type: 'chat', sessionId: sid, content: 'are you there?' }));
  const offlineErr = await webWs.waitFor((m) => m.type === 'chat:error' && m.sessionId === sid);
  assert.equal(offlineErr.code, 'cli-offline');
});

test('view_image in CLI sessions routes server uploads to server and client-local paths to CLI', async (t) => {
  const workspace = '/workspace';
  assert.equal(_test._isServerUploadViewImage('view_image', { path: '/workspace/uploads/image-123.jpg' }, workspace), true);
  assert.equal(_test._isServerUploadViewImage('view_image', { path: 'uploads/image-123.jpg' }, workspace), true);
  assert.equal(_test._isServerUploadViewImage('view_image', { path: './uploads/sub/shot.png' }, workspace), true);
  assert.equal(_test._isServerUploadViewImage('view_image', { path: '/workspace/uploads/../secrets.png' }, workspace), false);
  assert.equal(_test._isServerUploadViewImage('view_image', { path: 'uploads/../secrets.png' }, workspace), false);
  assert.equal(_test._isServerUploadViewImage('view_image', { path: 'C:\\Code\\proj\\shot.png' }, workspace), false);
  assert.equal(_test._isServerUploadViewImage('view_image', { path: 'C:\\workspace\\uploads\\shot.png' }, workspace), false);
  assert.equal(_test._isServerUploadViewImage('view_image', { path: '/Users/devuser/Desktop/shot.png' }, workspace), false);
  assert.equal(_test._isServerUploadViewImage('read_file', { path: '/workspace/uploads/image-123.jpg' }, workspace), false);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spore-cli-viewimg-'));
  const port = await getFreePort();
  const uploadsDir = path.join(tmpDir, 'uploads');
  fs.mkdirSync(uploadsDir, { recursive: true });
  const uploadPath = path.join(uploadsDir, 'quickbar.jpg');
  fs.writeFileSync(uploadPath, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  // Symlink inside uploads/ pointing outside uploads/ MUST be rejected (not routed to server)
  const outsidePath = path.join(tmpDir, 'outside-secret.jpg');
  fs.writeFileSync(outsidePath, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  const symlinkPath = path.join(uploadsDir, 'escape.jpg');
  fs.symlinkSync(outsidePath, symlinkPath);
  assert.equal(_test._isServerUploadViewImage('view_image', { path: symlinkPath }, tmpDir), false);
  assert.equal(_test._isServerUploadViewImage('view_image', { path: 'uploads/escape.jpg' }, tmpDir), false);

  const sessions = new SessionManager(
    { dataDir: tmpDir, sessionDbPath: path.join(tmpDir, 'sessions.db'), maxSessionMessages: 200 },
    makeLogger(),
    null
  );
  assert.equal(sessions.init(), true);

  const cliToolRequests = [];
  const onToolExecuteResults = [];
  const fakeAgent = {
    activeRuns: new Set(),
    async processMessage(opts) {
      // Simulate three view_image calls during a CLI turn:
      // 1) absolute server upload path -> must return null (fall back to server)
      // 2) relative server upload path -> must return null (fall back to server)
      // 3) client-local path -> must forward to CLI client
      onToolExecuteResults.push(await opts.onToolExecute('view_image', { path: uploadPath }, 'tu_abs'));
      onToolExecuteResults.push(await opts.onToolExecute('view_image', { path: 'uploads/quickbar.jpg' }, 'tu_rel'));
      onToolExecuteResults.push(await opts.onToolExecute('view_image', { path: 'C:\\Code\\proj\\local.png' }, 'tu_local'));
      return { text: 'checked', iterations: 1, usage: { input_tokens: 1, output_tokens: 1 } };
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
    isCliLocalTool: (name) => name === 'view_image',
    isCliServerTool: () => false,
  });
  gw._currentWebPort = () => port;
  // _mirrorSettingsToLegacyConfig() in WebGateway constructor copies from the
  // process-wide settings singleton (which earlier tests may have booted); pin
  // this test's isolated workspace/auth config explicitly.
  gw.config.workspacePath = tmpDir;
  gw.config.webAuthUser = 'devuser';
  gw.config.webAuthPass = 'secret-pass';

  const started = gw._start(path.join(tmpDir, 'web'));
  assert.equal(started?.error, undefined);
  if (!gw.server.listening) await once(gw.server, 'listening');
  t.after(async () => {
    try { gw._stop(); } catch {}
    try { sessions.close(); } catch {}
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  });

  const cliToken = 'cli-viewimg-' + crypto.randomBytes(6).toString('hex');
  gw._webSessions.set(cliToken, { user: 'devuser', type: 'cli', created: Date.now() });
  const cliWs = await connectWs(port, cliToken);
  t.after(() => { try { cliWs.close(); } catch {} });
  await cliWs.waitFor((m) => m.type === 'capabilities');

  // Auto-respond to any tool:request forwarded to the CLI client
  cliWs.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (msg.type === 'tool:request') {
      cliToolRequests.push(msg);
      cliWs.send(JSON.stringify({
        type: 'tool:result',
        id: msg.id,
        result: { ok: true, fromClient: true, path: msg.input?.path },
      }));
    }
  });

  const sid = 'cli:devuser@desktop-abc123-1111';
  cliWs.send(JSON.stringify({ type: 'session:start', sessionId: sid, userName: 'devuser', cwd: 'C:\\Code\\proj' }));
  cliWs.send(JSON.stringify({ type: 'chat', sessionId: sid, content: 'look at screenshots' }));
  await cliWs.waitFor((m) => m.type === 'chat:done' && m.sessionId === sid);

  assert.equal(onToolExecuteResults[0], null, 'absolute upload path should fall back to server');
  assert.equal(onToolExecuteResults[1], null, 'relative upload path should fall back to server');
  assert.deepEqual(onToolExecuteResults[2], { ok: true, fromClient: true, path: 'C:\\Code\\proj\\local.png' });
  assert.equal(cliToolRequests.length, 1);
  assert.equal(cliToolRequests[0].name, 'view_image');
  assert.equal(cliToolRequests[0].input.path, 'C:\\Code\\proj\\local.png');
});

test('Desktop/CLI socket accesses own WebUI conversations with opt-in live sync, role resolution, and user isolation', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spore-cli-webchats-'));
  const port = await getFreePort();
  // Note: devuser is ONLY configured via webAuthUser (not in webapp-users.json)
  // to verify webAuthUser -> 'creator' role resolution, while alice is 'webapp'.
  fs.writeFileSync(
    path.join(tmpDir, 'webapp-users.json'),
    JSON.stringify([
      makeWebappUser('alice', 'alice-pass', 'webapp'),
    ])
  );

  const sessions = new SessionManager(
    { dataDir: tmpDir, sessionDbPath: path.join(tmpDir, 'sessions.db'), maxSessionMessages: 200 },
    makeLogger(),
    null
  );
  assert.equal(sessions.init(), true);

  // Seed WebUI conversations for devuser and alice
  const tkMainKey = sessions.constructor.buildKey('web:control-panel', true, 'devuser');
  sessions.addMessage(tkMainKey, 'user', 'main hello from devuser');
  sessions.addMessage(tkMainKey, 'assistant', 'hi devuser main');

  const tkSideId = 'web:chat:side001';
  const tkSideKey = `webchat:devuser:side001`;
  sessions.addMessage(tkSideKey, 'user', 'side chat about aurora borealis');
  sessions.addMessage(tkSideKey, 'assistant', 'aurora reply');

  const aliceSideId = 'web:chat:alice01';
  const aliceSideKey = `webchat:alice:alice01`;
  sessions.addMessage(aliceSideKey, 'user', 'alice secret topic');
  sessions.addMessage(aliceSideKey, 'assistant', 'alice reply');

  const receivedTurns = [];
  const fakeAgent = {
    activeRuns: new Set(),
    async processMessage(opts) {
      receivedTurns.push(opts);
      const key = opts.sessionKey || sessions.constructor.buildKey(opts.channelId, opts.isDm, opts.userId);
      sessions.addMessage(key, 'user', opts.content);
      const reply = `web-echo:${opts.content} (role=${opts.userRole})`;
      sessions.addMessage(key, 'assistant', reply);
      opts.onTextDelta?.(reply);
      return { text: reply, iterations: 1, usage: { input_tokens: 1, output_tokens: 1 } };
    },
    abortSession() { return false; },
    abortSessionKey() { return false; },
    _ultraAllowed(who) { return who?.userRole === 'creator' || who?.userRole === 'admin'; },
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
  gw.config.workspacePath = tmpDir;
  gw.config.webAuthUser = 'devuser';
  gw.config.webAuthPass = 'secret-pass';

  const started = gw._start(path.join(tmpDir, 'web'));
  assert.equal(started?.error, undefined);
  if (!gw.server.listening) await once(gw.server, 'listening');
  t.after(async () => {
    try { gw._stop(); } catch {}
    try { sessions.close(); } catch {}
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  });

  // Issue web & CLI session tokens directly in the gateway's session map
  // (devuser is NOT in webapp-users.json, only in config.webAuthUser, proving
  // webAuthUser -> 'creator' resolution without a webapp-users entry).
  const webToken = 'web-devuser-' + crypto.randomBytes(6).toString('hex');
  const desktopToken = 'cli-desktop-' + crypto.randomBytes(6).toString('hex');
  const plainCliToken = 'cli-plain-' + crypto.randomBytes(6).toString('hex');
  const aliceCliToken = 'cli-alice-' + crypto.randomBytes(6).toString('hex');
  gw._webSessions.set(webToken, { user: 'devuser', type: 'creator', created: Date.now() });
  gw._webSessions.set(desktopToken, { user: 'devuser', type: 'cli', created: Date.now() });
  gw._webSessions.set(plainCliToken, { user: 'devuser', type: 'cli', created: Date.now() });
  gw._webSessions.set(aliceCliToken, { user: 'alice', type: 'cli', created: Date.now() });

  const webWs = await connectWs(port, webToken);
  const desktopWs = await connectWs(port, desktopToken);
  const plainCliWs = await connectWs(port, plainCliToken);
  const aliceCliWs = await connectWs(port, aliceCliToken);
  t.after(() => {
    try { webWs.close(); } catch {}
    try { desktopWs.close(); } catch {}
    try { plainCliWs.close(); } catch {}
    try { aliceCliWs.close(); } catch {}
  });

  await webWs.waitFor((m) => m.type === 'capabilities');
  await desktopWs.waitFor((m) => m.type === 'capabilities');
  await plainCliWs.waitFor((m) => m.type === 'capabilities');
  await aliceCliWs.waitFor((m) => m.type === 'capabilities');

  // 1. Before desktopWs subscribes, renaming from webWs must NOT push webchat:list to either CLI socket
  webWs.send(JSON.stringify({ type: 'webchat:rename', sessionId: tkSideId, title: 'Before Sub' }));
  await webWs.waitFor((m) => m.type === 'webchat:list' && m.chats.some((c) => c.sessionId === tkSideId && c.title === 'Before Sub'));
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(desktopWs._frames.some((f) => f.type === 'webchat:list'), false, 'unsubscribed desktop socket must not get broadcasts');
  assert.equal(plainCliWs._frames.some((f) => f.type === 'webchat:list'), false, 'plain CLI socket must not get broadcasts');

  // 2. Desktop sends webchat:list -> receives own chats (not alice's) AND opts in to broadcasts
  desktopWs.send(JSON.stringify({ type: 'webchat:list' }));
  const listFrame = await desktopWs.waitFor((m) => m.type === 'webchat:list');
  assert.deepEqual(listFrame.chats.map((c) => c.sessionId), [tkSideId]);

  // 3. Now a rename from webWs broadcasts to subscribed desktopWs, still NOT to plainCliWs or aliceCliWs
  webWs.send(JSON.stringify({ type: 'webchat:rename', sessionId: tkSideId, title: 'After Sub' }));
  const desktopListPush = await desktopWs.waitFor((m) => m.type === 'webchat:list' && m.chats.some((c) => c.title === 'After Sub'));
  assert.equal(desktopListPush.chats[0].title, 'After Sub');
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(plainCliWs._frames.some((f) => f.type === 'webchat:list'), false, 'plain CLI remains silent');
  assert.equal(aliceCliWs._frames.some((f) => f.type === 'webchat:list'), false, 'other user CLI receives nothing');

  // 4. Desktop can read history for both web:control-panel and web:chat:* (plus ultra/effort frames)
  desktopWs.send(JSON.stringify({ type: 'chat:history-request', sessionId: 'web:control-panel' }));
  const mainHist = await desktopWs.waitFor((m) => m.type === 'chat:history' && m.sessionId === 'web:control-panel');
  assert.equal(mainHist.messages.length, 2);
  assert.equal(mainHist.messages[0].text, 'main hello from devuser');
  await desktopWs.waitFor((m) => m.type === 'ultra_mode' && m.sessionId === 'web:control-panel');
  await desktopWs.waitFor((m) => m.type === 'effort_mode' && m.sessionId === 'web:control-panel');

  desktopWs.send(JSON.stringify({ type: 'chat:history-request', sessionId: tkSideId }));
  const sideHist = await desktopWs.waitFor((m) => m.type === 'chat:history' && m.sessionId === tkSideId);
  assert.equal(sideHist.messages.length, 2);
  assert.equal(sideHist.messages[0].text, 'side chat about aurora borealis');

  // Security: alice's CLI socket requesting devuser's web chat ID only reads alice's namespace (empty), never devuser's messages
  aliceCliWs.send(JSON.stringify({ type: 'chat:history-request', sessionId: tkSideId }));
  const aliceRead = await aliceCliWs.waitFor((m) => m.type === 'chat:history' && m.sessionId === tkSideId);
  assert.equal(aliceRead.messages.length, 0);

  // 5. Desktop can search, bookmark, rename, toggle ultra/effort on WebUI chats
  desktopWs.send(JSON.stringify({ type: 'webchat:search', reqId: 's1', query: 'aurora' }));
  const searchRes = await desktopWs.waitFor((m) => m.type === 'webchat:search-results' && m.reqId === 's1');
  assert.equal(searchRes.results.length, 1);
  assert.equal(searchRes.results[0].sessionId, tkSideId);

  desktopWs.send(JSON.stringify({ type: 'webchat:bookmark', sessionId: tkSideId, bookmarked: true }));
  const bmWeb = await webWs.waitFor((m) => m.type === 'webchat:list' && m.chats.some((c) => c.sessionId === tkSideId && c.bookmarked === true));
  assert.equal(bmWeb.chats[0].bookmarked, true);

  desktopWs.send(JSON.stringify({ type: 'webchat:rename', sessionId: tkSideId, title: 'Renamed From Desktop' }));
  const renWeb = await webWs.waitFor((m) => m.type === 'webchat:list' && m.chats.some((c) => c.sessionId === tkSideId && c.title === 'Renamed From Desktop'));
  assert.equal(renWeb.chats[0].title, 'Renamed From Desktop');

  // webAuthUser (devuser) resolves to 'creator' so ultra succeeds; alice ('webapp') is denied
  desktopWs.send(JSON.stringify({ type: 'webchat:ultra', sessionId: 'web:control-panel', enabled: true }));
  const ultraMain = await desktopWs.waitFor((m) => m.type === 'ultra_mode' && m.sessionId === 'web:control-panel' && m.enabled === true);
  assert.equal(ultraMain.error, undefined);

  aliceCliWs.send(JSON.stringify({ type: 'webchat:ultra', sessionId: aliceSideId, enabled: true }));
  const aliceUltraDenied = await aliceCliWs.waitFor((m) => m.type === 'ultra_mode' && m.sessionId === aliceSideId);
  assert.match(String(aliceUltraDenied.error || ''), /only available to the operator/i);

  desktopWs.send(JSON.stringify({ type: 'webchat:effort', sessionId: 'web:control-panel', level: 'high' }));
  const effMain = await webWs.waitFor((m) => m.type === 'effort_mode' && m.sessionId === 'web:control-panel' && m.level === 'high');
  assert.equal(effMain.level, 'high');

  // 6. Desktop submits chat to web:chat:* (including chat:submit wire type) -> uses webChatSessionKey, creator role, and syncs live to webWs
  desktopWs.send(JSON.stringify({ type: 'chat:submit', sessionId: tkSideId, content: 'hello from desktop into web chat' }));
  const webEchoUser = await webWs.waitFor((m) => m.type === 'chat:user-message' && m.sessionId === tkSideId);
  assert.equal(webEchoUser.text, 'hello from desktop into web chat');
  const desktopDone = await desktopWs.waitFor((m) => m.type === 'chat:done' && m.sessionId === tkSideId);
  const webDone = await webWs.waitFor((m) => m.type === 'chat:done' && m.sessionId === tkSideId);
  assert.match(desktopDone.text, /role=creator/);
  assert.equal(webDone.fromPeer, true);
  assert.equal(receivedTurns[0].sessionKey, tkSideKey);
  assert.equal(receivedTurns[0].userRole, 'creator');
  assert.equal(receivedTurns[0].platform, 'web');

  // 6b. WebUI submits chat to web:chat:* -> real-time user message + assistant reply sync to subscribed desktopWs (NOT plainCliWs or aliceCliWs)
  webWs.send(JSON.stringify({ type: 'chat', sessionId: tkSideId, content: 'hello live from webui' }));
  const desktopPeerUser = await desktopWs.waitFor((m) => m.type === 'chat:user-message' && m.sessionId === tkSideId && m.text === 'hello live from webui');
  assert.equal(desktopPeerUser.text, 'hello live from webui');
  const desktopPeerDone = await desktopWs.waitFor((m) => m.type === 'chat:done' && m.sessionId === tkSideId && m.fromPeer === true && /hello live from webui/.test(String(m.text || '')));
  assert.equal(desktopPeerDone.fromPeer, true);
  assert.equal(plainCliWs._frames.some((f) => f.type === 'chat:user-message'), false, 'plain CLI must not receive webchat messages');
  assert.equal(aliceCliWs._frames.some((f) => f.type === 'chat:user-message' && f.sessionId === tkSideId), false, 'other user must not receive devuser webchat messages');

  // Alice submitting to her own web:chat:* resolves to 'webapp'
  aliceCliWs.send(JSON.stringify({ type: 'chat:submit', sessionId: aliceSideId, content: 'alice desktop msg' }));
  const aliceDone = await aliceCliWs.waitFor((m) => m.type === 'chat:done' && m.sessionId === aliceSideId);
  assert.match(aliceDone.text, /role=webapp/);
  assert.equal(receivedTurns[2].sessionKey, aliceSideKey);
  assert.equal(receivedTurns[2].userRole, 'webapp');

  // 7. Desktop deletes its own web chat and broadcast reaches webWs
  desktopWs.send(JSON.stringify({ type: 'webchat:delete', sessionId: tkSideId }));
  const delWeb = await webWs.waitFor((m) => m.type === 'webchat:list' && m.deleted === tkSideId);
  assert.equal(delWeb.chats.length, 0);
});

test('Core WebSocket sync fixes: multi-observer fanout, busy start, proactive web delivery, control-panel tagging, rich CLI history, scoped broadcast isolation, and CLI wakeup delivery', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spore-core-sync-'));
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

  let holdTurnResolve = null;
  let holdNextTurn = false;
  const fakeAgent = {
    activeRuns: new Set(),
    async processMessage(opts) {
      const key = opts.sessionKey || sessions.constructor.buildKey(opts.channelId, opts.isDm, opts.userId);
      this.activeRuns.add(key);
      try {
        if (holdNextTurn) {
          holdNextTurn = false;
          await new Promise((r) => { holdTurnResolve = r; });
        }
        sessions.addMessage(key, 'user', opts.content);
        const reply = opts.trigger === 'proactive'
          ? `proactive:${opts.content}`
          : `reply:${opts.content}`;
        if (opts.platform === 'cli') {
          sessions.addMessage(key, 'assistant', JSON.stringify([
            { type: 'tool_use', id: 'tu_1', name: 'read_file', input: { path: 'README.md' } },
          ]));
          sessions.addMessage(key, 'user', JSON.stringify([
            { type: 'tool_result', tool_use_id: 'tu_1', content: 'readme body' },
          ]));
        }
        sessions.addMessage(key, 'assistant', reply);
        opts.onTextDelta?.(reply);
        return { text: reply, iterations: 1, usage: { input_tokens: 1, output_tokens: 1 } };
      } finally {
        this.activeRuns.delete(key);
      }
    },
    abortSession() { return false; },
    abortSessionKey() { return false; },
    _ultraAllowed() { return true; },
  };

  const pendingTasksByKey = new Map();
  const pendingWakeupsByKey = new Map();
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
    busySessions: (activeRuns) => ({ has: (k) => !!activeRuns?.has?.(k) }),
    runningTasksForSession: (k) => pendingTasksByKey.get(k) || [],
    pendingWakeupsForSession: (k) => pendingWakeupsByKey.get(k) || [],
    isCliLocalTool: () => false,
    isCliServerTool: () => false,
  });
  gw._currentWebPort = () => port;
  gw.config.workspacePath = tmpDir;
  gw.config.webAuthUser = 'devuser';
  gw.config.webAuthPass = 'secret-pass';

  const started = gw._start(path.join(tmpDir, 'web'));
  assert.equal(started?.error, undefined);
  if (!gw.server.listening) await once(gw.server, 'listening');
  t.after(async () => {
    try { gw._stop(); } catch {}
    try { sessions.close(); } catch {}
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  });

  const webToken1 = 'web-tab1-' + crypto.randomBytes(6).toString('hex');
  const webToken2 = 'web-tab2-' + crypto.randomBytes(6).toString('hex');
  const cliToken = 'cli-origin-' + crypto.randomBytes(6).toString('hex');
  const desktopSubToken = 'cli-desktop-sub-' + crypto.randomBytes(6).toString('hex');
  gw._webSessions.set(webToken1, { user: 'devuser', type: 'creator', created: Date.now() });
  gw._webSessions.set(webToken2, { user: 'devuser', type: 'creator', created: Date.now() });
  gw._webSessions.set(cliToken, { user: 'devuser', type: 'cli', created: Date.now() });
  gw._webSessions.set(desktopSubToken, { user: 'devuser', type: 'cli', created: Date.now() });

  const tab1Ws = await connectWs(port, webToken1);
  const tab2Ws = await connectWs(port, webToken2);
  const cliWs = await connectWs(port, cliToken);
  const desktopSubWs = await connectWs(port, desktopSubToken);
  t.after(() => {
    try { tab1Ws.close(); } catch {}
    try { tab2Ws.close(); } catch {}
    try { cliWs.close(); } catch {}
    try { desktopSubWs.close(); } catch {}
  });

  await tab1Ws.waitFor((m) => m.type === 'capabilities');
  await tab2Ws.waitFor((m) => m.type === 'capabilities');
  await cliWs.waitFor((m) => m.type === 'capabilities');
  await desktopSubWs.waitFor((m) => m.type === 'capabilities');

  // Opt desktopSubWs in to web chat broadcasts
  desktopSubWs.send(JSON.stringify({ type: 'webchat:list' }));
  await desktopSubWs.waitFor((m) => m.type === 'webchat:list');

  // ── Fix 1 & 5: Multiple observer sockets on same cli:* session + busy:true on turn start ──
  const sid = 'cli:devuser@sync-proj-abc123-7777';
  cliWs.send(JSON.stringify({ type: 'session:start', sessionId: sid, userName: 'devuser', cwd: '/tmp/sync-proj' }));
  await tab1Ws.waitFor((m) => m.type === 'cli:sessions' && m.sessions.some((s) => s.sessionId === sid));
  await tab2Ws.waitFor((m) => m.type === 'cli:sessions' && m.sessions.some((s) => s.sessionId === sid));

  tab1Ws.send(JSON.stringify({ type: 'session:observe', sessionId: sid }));
  await tab1Ws.waitFor((m) => m.type === 'session:observe:ok' && m.sessionId === sid);
  tab2Ws.send(JSON.stringify({ type: 'session:observe', sessionId: sid }));
  await tab2Ws.waitFor((m) => m.type === 'session:observe:ok' && m.sessionId === sid);

  // Hold the turn briefly so we can verify the initial cli:sessions broadcast has busy: true
  holdNextTurn = true;
  cliWs.send(JSON.stringify({ type: 'chat', sessionId: sid, content: 'hello observers' }));

  const [tab1Start, tab2Start, busyBroadcast] = await Promise.all([
    tab1Ws.waitFor((m) => m.type === 'chat:start' && m.sessionId === sid),
    tab2Ws.waitFor((m) => m.type === 'chat:start' && m.sessionId === sid),
    tab1Ws.waitFor((m) => m.type === 'cli:sessions' && m.sessions.some((s) => s.sessionId === sid && s.busy === true)),
  ]);
  assert.equal(tab1Start.sessionId, sid);
  assert.equal(tab2Start.sessionId, sid);
  assert.equal(busyBroadcast.sessions.find((s) => s.sessionId === sid).busy, true);

  holdTurnResolve();
  const [tab1Done, tab2Done, cliDone, idleBroadcast] = await Promise.all([
    tab1Ws.waitFor((m) => m.type === 'chat:done' && m.sessionId === sid),
    tab2Ws.waitFor((m) => m.type === 'chat:done' && m.sessionId === sid),
    cliWs.waitFor((m) => m.type === 'chat:done' && m.sessionId === sid),
    tab1Ws.waitFor((m) => m.type === 'cli:sessions' && m.sessions.some((s) => s.sessionId === sid && s.busy === false)),
  ]);
  assert.equal(tab1Done.text, 'reply:hello observers');
  assert.equal(tab2Done.text, 'reply:hello observers');
  assert.equal(cliDone.text, 'reply:hello observers');
  assert.equal(idleBroadcast.sessions.find((s) => s.sessionId === sid).busy, false);

  // ── Fix 4: cli:* chat:history-request from CLI/Desktop socket returns rich history ──
  const cliKey = sessions.constructor.buildKey(sid, false, 'devuser');
  pendingTasksByKey.set(cliKey, [{ taskId: 'task-1', label: 'linting' }]);
  pendingWakeupsByKey.set(cliKey, [{ id: 42, fireAt: Date.now() + 60_000, reason: 'check build' }]);
  cliWs.send(JSON.stringify({ type: 'chat:history-request', sessionId: sid }));
  const cliHist = await cliWs.waitFor((m) => m.type === 'chat:history' && m.sessionId === sid);
  assert.equal(cliHist.cliConnected, true);
  assert.equal(cliHist.busy, false);
  assert.deepEqual(cliHist.tasks, [{ taskId: 'task-1', label: 'linting' }]);
  assert.equal(cliHist.wakeups.length, 1);
  assert.equal(cliHist.wakeups[0].id, 42);
  // Tool call marker from loadWebHistory should be preserved with ts
  assert.ok(cliHist.messages.some((m) => m.toolsOnly && m.tools?.[0]?.name === 'read_file'));
  assert.ok(cliHist.messages.every((m) => m.ts != null));

  // ── Fix 3: web:control-panel frames always carry sessionId: 'web:control-panel' ──
  tab1Ws.send(JSON.stringify({ type: 'chat', content: 'ping control panel' }));
  const [t1Start, t1Delta, t1Done, t2UserMsg, t2Done, deskDone] = await Promise.all([
    tab1Ws.waitFor((m) => m.type === 'chat:start' && m.sessionId === 'web:control-panel'),
    tab1Ws.waitFor((m) => m.type === 'chat:delta' && m.sessionId === 'web:control-panel'),
    tab1Ws.waitFor((m) => m.type === 'chat:done' && m.sessionId === 'web:control-panel' && m.text === 'reply:ping control panel'),
    tab2Ws.waitFor((m) => m.type === 'chat:user-message' && m.sessionId === 'web:control-panel' && m.text === 'ping control panel'),
    tab2Ws.waitFor((m) => m.type === 'chat:done' && m.sessionId === 'web:control-panel' && m.fromPeer === true),
    desktopSubWs.waitFor((m) => m.type === 'chat:done' && m.sessionId === 'web:control-panel' && m.fromPeer === true),
  ]);
  assert.equal(t1Start.sessionId, 'web:control-panel');
  assert.equal(t1Delta.sessionId, 'web:control-panel');
  assert.equal(t1Done.sessionId, 'web:control-panel');
  assert.equal(t2UserMsg.sessionId, 'web:control-panel');
  assert.equal(t2Done.sessionId, 'web:control-panel');
  assert.equal(deskDone.sessionId, 'web:control-panel');

  // _broadcastToSessionKey on dm:<user> also tags sessionId: 'web:control-panel' when missing
  const dmDelivered = gw._broadcastToSessionKey('dm:devuser', { type: 'chat:status', status: 'bg-check' });
  assert.ok(dmDelivered >= 2);
  const dmFrame = await tab1Ws.waitFor((m) => m.type === 'chat:status' && m.status === 'bg-check');
  assert.equal(dmFrame.sessionId, 'web:control-panel');

  // ── Fix 2: Proactive web turn delivers live frames to both WebUI and subscribed Desktop with sessionId ──
  gw.injectProactivePrompt('web:control-panel', 'check pending deployment', 'deploy');
  const [pWebStart, pWebDelta, pWebDone, pDeskStart, pDeskDone] = await Promise.all([
    tab1Ws.waitFor((m) => m.type === 'chat:start' && m.sessionId === 'web:control-panel'),
    tab1Ws.waitFor((m) => m.type === 'chat:delta' && m.sessionId === 'web:control-panel' && /proactive:/.test(String(m.text || ''))),
    tab1Ws.waitFor((m) => m.type === 'chat:done' && m.sessionId === 'web:control-panel' && /proactive:/.test(String(m.text || ''))),
    desktopSubWs.waitFor((m) => m.type === 'chat:start' && m.sessionId === 'web:control-panel'),
    desktopSubWs.waitFor((m) => m.type === 'chat:done' && m.sessionId === 'web:control-panel' && /proactive:/.test(String(m.text || ''))),
  ]);
  assert.equal(pWebStart.sessionId, 'web:control-panel');
  assert.equal(pWebDelta.sessionId, 'web:control-panel');
  assert.equal(pWebDone.sessionId, 'web:control-panel');
  assert.equal(pDeskStart.sessionId, 'web:control-panel');
  assert.equal(pDeskDone.sessionId, 'web:control-panel');

  // ── Fix 6: _broadcastSessionEvent never falls back to global broadcast() for user-scoped routes ──
  const globalBroadcasts = [];
  const fakeTools = Object.create(ToolSystem.prototype);
  fakeTools.log = makeLogger();
  fakeTools._getSessionBroadcaster = () => () => 0; // user has 0 open sockets
  fakeTools.broadcast = (msg) => { globalBroadcasts.push(msg); };

  // User-scoped routes (userId, dm:<user>, webchat:<user>:<id>) must NOT fall back globally
  assert.equal(fakeTools._broadcastSessionEvent({ userId: 'alice', platform: 'web' }, { type: 'task:update', id: 't1' }), 0);
  assert.equal(fakeTools._broadcastSessionEvent({ sessionKey: 'dm:alice', platform: 'web' }, { type: 'task:update', id: 't2' }), 0);
  assert.equal(fakeTools._broadcastSessionEvent({ sessionKey: 'webchat:alice:abc123', platform: 'web' }, { type: 'task:update', id: 't3' }), 0);
  assert.equal(globalBroadcasts.length, 0, 'user-scoped routes must never leak via global broadcast');

  // Truly unscoped anonymous web route still allows fallback
  assert.equal(fakeTools._broadcastSessionEvent({ platform: 'web' }, { type: 'chat:status', status: 'anon' }), -1);
  assert.equal(globalBroadcasts.length, 1);

  // ── Fix 7: RuntimeJobQueue delivers quiet/completed wakeup results for platform === 'cli' ──
  const deliveredWakeup = [];
  const queue = new RuntimeJobQueue({}, makeLogger(), null, {
    tools: {
      _getSessionBroadcaster: () => (sessionKey, payload) => {
        deliveredWakeup.push({ sessionKey, payload });
        return gw._broadcastToSessionKey(sessionKey, payload);
      },
    },
  });
  await queue._deliverWakeupChannelResult(
    {
      platform: 'cli',
      channelId: sid,
      sessionKey: cliKey,
      userId: 'devuser',
      content: 'Check deployment status and only report when finished',
    },
    { text: 'Deployment finished cleanly.' }
  );
  assert.deepEqual(
    deliveredWakeup.map((d) => d.payload.type),
    ['chat:start', 'chat:delta', 'chat:done']
  );
  assert.equal(deliveredWakeup[0].sessionKey, cliKey);
  assert.equal(deliveredWakeup[0].payload.sessionId, sid);
  // Both CLI origin and observers receive the wakeup result live
  const [cliWakeDone, tab1WakeDone, tab2WakeDone] = await Promise.all([
    cliWs.waitFor((m) => m.type === 'chat:done' && m.sessionId === sid && m.text === 'Deployment finished cleanly.'),
    tab1Ws.waitFor((m) => m.type === 'chat:done' && m.sessionId === sid && m.text === 'Deployment finished cleanly.'),
    tab2Ws.waitFor((m) => m.type === 'chat:done' && m.sessionId === sid && m.text === 'Deployment finished cleanly.'),
  ]);
  assert.equal(cliWakeDone.text, 'Deployment finished cleanly.');
  assert.equal(tab1WakeDone.text, 'Deployment finished cleanly.');
  assert.equal(tab2WakeDone.text, 'Deployment finished cleanly.');

  // ── Verifier regression: cross-user CLI socket cannot read another user's cli:* history ──
  gw._webSessions.set('alice-cli-tok', { user: 'alice', type: 'cli', created: Date.now() });
  const aliceCliWs = await connectWs(port, 'alice-cli-tok');
  t.after(() => aliceCliWs.close());
  aliceCliWs.send(JSON.stringify({ type: 'chat:history-request', sessionId: sid }));
  const aliceDenied = await aliceCliWs.waitFor((m) => m.type === 'chat:error' && m.sessionId === sid);
  assert.match(aliceDenied.error, /access denied/i);

  // ── Verifier regression: chat:clear on web:control-panel tags sessionId: 'web:control-panel' ──
  tab1Ws.send(JSON.stringify({ type: 'chat:clear', sessionId: 'web:control-panel' }));
  const [tab1Cleared, desktopCleared] = await Promise.all([
    tab1Ws.waitFor((m) => m.type === 'chat:cleared' && m.sessionId === 'web:control-panel'),
    desktopSubWs.waitFor((m) => m.type === 'chat:cleared' && m.sessionId === 'web:control-panel'),
  ]);
  assert.equal(tab1Cleared.sessionId, 'web:control-panel');
  assert.equal(desktopCleared.sessionId, 'web:control-panel');
});

test('cross-PC Desktop observer discovers online + offline CLI sessions with hostname, routes tools to remote origin, approves tools, renames, and enforces user isolation', async (t) => {
  const parsedWithHost = _test._parseCliSessionMeta('cli:devuser@studio-app-1234abcd-20261209T120000Z', {
    cwd: '/Users/devuser/dev/studio-app',
    clientVersion: 'persona-desktop/0.6.0',
    projectContext: { OS: 'darwin', hostname: '  mac-studio.local  ', gitBranch: 'main', mode: 'execute' },
  });
  assert.equal(parsedWithHost.hostname, 'mac-studio.local');
  assert.equal(parsedWithHost.os, 'macOS');
  assert.equal(parsedWithHost.clientKind, 'desktop');

  const parsedBlankHost = _test._parseCliSessionMeta('cli:devuser@studio-app-1234abcd-20261209T120000Z', {
    projectContext: { hostname: '   ' },
  });
  assert.equal(parsedBlankHost.hostname, null);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spore-cli-crosspc-'));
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

  const receivedTurns = [];
  const remoteToolCalls = [];
  const observerToolCalls = [];
  let runLocalToolOnNextTurn = false;

  const fakeAgent = {
    activeRuns: new Set(),
    async processMessage(opts) {
      receivedTurns.push(opts);
      const key = sessions.constructor.buildKey(opts.channelId, opts.isDm, opts.userId);
      sessions.addMessage(key, 'user', opts.content);
      let toolOut = null;
      if (runLocalToolOnNextTurn && typeof opts.onToolExecute === 'function') {
        runLocalToolOnNextTurn = false;
        toolOut = await opts.onToolExecute('exec', { command: 'uname -n' }, 'tu_remote_1');
      }
      const reply = `remote-reply:${opts.content}${toolOut ? ` tool=${JSON.stringify(toolOut)}` : ''}`;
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
    isCliLocalTool: (name) => name === 'exec',
    isCliServerTool: () => false,
  });
  gw._currentWebPort = () => port;
  gw.config.workspacePath = tmpDir;
  gw.config.webAuthUser = 'devuser';
  gw.config.webAuthPass = 'secret-pass';

  const started = gw._start(path.join(tmpDir, 'web'));
  assert.equal(started?.error, undefined);
  if (!gw.server.listening) await once(gw.server, 'listening');
  t.after(async () => {
    try { gw._stop(); } catch {}
    try { sessions.close(); } catch {}
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  });

  // Connect: PC-A (origin), PC-B (subscribed Desktop observer), plainCli (unsubscribed CLI), and aliceDesk (subscribed Desktop for alice)
  const pcAToken = 'cli-pca-' + crypto.randomBytes(6).toString('hex');
  const pcBToken = 'cli-pcb-' + crypto.randomBytes(6).toString('hex');
  const plainCliToken = 'cli-plain-' + crypto.randomBytes(6).toString('hex');
  const aliceDeskToken = 'cli-alice-' + crypto.randomBytes(6).toString('hex');
  gw._webSessions.set(pcAToken, { user: 'devuser', type: 'cli', created: Date.now() });
  gw._webSessions.set(pcBToken, { user: 'devuser', type: 'cli', created: Date.now() });
  gw._webSessions.set(plainCliToken, { user: 'devuser', type: 'cli', created: Date.now() });
  gw._webSessions.set(aliceDeskToken, { user: 'alice', type: 'cli', created: Date.now() });

  const pcAWs = await connectWs(port, pcAToken);
  const pcBWs = await connectWs(port, pcBToken);
  const plainCliWs = await connectWs(port, plainCliToken);
  const aliceDeskWs = await connectWs(port, aliceDeskToken);
  t.after(() => {
    try { pcAWs.close(); } catch {}
    try { pcBWs.close(); } catch {}
    try { plainCliWs.close(); } catch {}
    try { aliceDeskWs.close(); } catch {}
  });

  await Promise.all([
    pcAWs.waitFor((m) => m.type === 'capabilities'),
    pcBWs.waitFor((m) => m.type === 'capabilities'),
    plainCliWs.waitFor((m) => m.type === 'capabilities'),
    aliceDeskWs.waitFor((m) => m.type === 'capabilities'),
  ]);

  // Subscribe Desktop observer sockets (pcBWs + aliceDeskWs); leave plainCliWs unsubscribed
  pcBWs.send(JSON.stringify({ type: 'webchat:subscribe' }));
  aliceDeskWs.send(JSON.stringify({ type: 'webchat:subscribe' }));

  // PC-A starts a session with hostname + OS + branch
  const remoteSid = 'cli:devuser@render-farm-99aa88bb-20261209T101500Z';
  const remoteKey = sessions.constructor.buildKey(remoteSid, false, 'devuser');
  pcAWs.send(JSON.stringify({
    type: 'session:start',
    sessionId: remoteSid,
    userName: 'devuser',
    cwd: '/Users/devuser/work/render-farm',
    clientVersion: 'persona-desktop/0.6.1',
    projectContext: {
      cwd: '/Users/devuser/work/render-farm',
      OS: 'darwin',
      hostname: 'render-mac-01',
      gitBranch: 'feat/cross-pc',
      mode: 'execute',
    },
  }));

  // Subscribed Desktop PC-B receives live cli:sessions push with hostname
  const initialPush = await pcBWs.waitFor(
    (m) => m.type === 'cli:sessions' && m.sessions.some((s) => s.sessionId === remoteSid)
  );
  const onlineEntry = initialPush.sessions.find((s) => s.sessionId === remoteSid);
  assert.equal(onlineEntry.hostname, 'render-mac-01');
  assert.equal(onlineEntry.os, 'macOS');
  assert.equal(onlineEntry.branch, 'feat/cross-pc');
  assert.equal(onlineEntry.clientKind, 'desktop');
  assert.equal(onlineEntry.online, true);
  assert.ok(Array.isArray(initialPush.offlineSessions));

  // Unsubscribed plain CLI should NOT have received cli:sessions pushes
  assert.equal(plainCliWs._frames.some((m) => m.type === 'cli:sessions'), false);

  // Also no phantom 0-message session row should have been created in sessions.db just from session:start
  const rowBeforeChat = sessions.db.prepare('SELECT key FROM sessions WHERE key = ?').get(remoteKey);
  assert.equal(rowBeforeChat, undefined, 'session:start alone must not create empty 0-message DB rows');

  // Explicit cli:sessions request from subscribed Desktop PC-B returns sessions + offlineSessions
  pcBWs.send(JSON.stringify({ type: 'cli:sessions' }));
  const pcBList = await pcBWs.waitFor((m) => m.type === 'cli:sessions' && m.sessions.some((s) => s.sessionId === remoteSid));
  assert.equal(pcBList.sessions[0].hostname, 'render-mac-01');

  // Track if observer mistakenly receives any tool:request
  pcBWs.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (msg.type === 'tool:request') observerToolCalls.push(msg);
  });

  // On PC-A (origin), when tool:request arrives, pause for approval and wait for tool:approval-resolved
  let pendingToolIdOnOrigin = null;
  pcAWs.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (msg.type === 'tool:request') {
      remoteToolCalls.push(msg);
      pendingToolIdOnOrigin = msg.id;
      pcAWs.send(JSON.stringify({
        type: 'tool:awaiting-approval',
        id: msg.id,
        name: msg.name,
        summary: msg.input?.command || '',
        dangerous: true,
      }));
    } else if (msg.type === 'tool:approval-resolved' && pendingToolIdOnOrigin && msg.id === pendingToolIdOnOrigin) {
      const id = pendingToolIdOnOrigin;
      pendingToolIdOnOrigin = null;
      pcAWs.send(JSON.stringify({
        type: 'tool:result',
        id,
        result: { host: 'render-mac-01', allowed: msg.allowed },
      }));
    }
  });

  // PC-B observes PC-A's session and sends a chat that triggers a local tool + remote approval
  pcBWs.send(JSON.stringify({ type: 'session:observe', sessionId: remoteSid }));
  const obsOk = await pcBWs.waitFor((m) => m.type === 'session:observe:ok' && m.sessionId === remoteSid);
  assert.equal(obsOk.cliConnected, true);

  runLocalToolOnNextTurn = true;
  pcBWs.send(JSON.stringify({
    type: 'chat',
    sessionId: remoteSid,
    cwd: '/Users/devuser/local-other-pc',
    content: 'check hostname on remote box',
  }));

  // PC-B receives tool:awaiting-approval forwarded from PC-A, and approves it
  const awaitFrame = await pcBWs.waitFor((m) => m.type === 'tool:awaiting-approval' && m.name === 'exec');
  assert.equal(awaitFrame.dangerous, true);
  assert.equal(remoteToolCalls.length, 1, 'tool:request must route to remote origin PC-A');
  assert.equal(observerToolCalls.length, 0, 'tool:request must NEVER route to observer PC-B');

  pcBWs.send(JSON.stringify({
    type: 'tool:approve',
    sessionId: remoteSid,
    id: awaitFrame.id,
    allowed: true,
  }));

  const [resolvedOnObs, doneOnObs, doneOnOrigin] = await Promise.all([
    pcBWs.waitFor((m) => m.type === 'tool:approval-resolved' && m.sessionId === remoteSid && m.id === awaitFrame.id),
    pcBWs.waitFor((m) => m.type === 'chat:done' && m.sessionId === remoteSid),
    pcAWs.waitFor((m) => m.type === 'chat:done' && m.sessionId === remoteSid),
  ]);
  assert.equal(resolvedOnObs.allowed, true);
  assert.match(doneOnObs.text, /render-mac-01/);
  assert.equal(doneOnOrigin.text, doneOnObs.text);
  assert.equal(receivedTurns[0].clientCwd, '/Users/devuser/work/render-farm', 'observer cwd must not clobber remote origin cwd');

  // Subscribed Desktop PC-B can rename the remote CLI session
  pcBWs.send(JSON.stringify({ type: 'cli:rename', sessionId: remoteSid, title: 'Render Mac Build' }));
  const renamedPush = await pcBWs.waitFor(
    (m) => m.type === 'cli:sessions' && m.sessions.some((s) => s.sessionId === remoteSid && s.title === 'Render Mac Build')
  );
  assert.equal(renamedPush.sessions.find((s) => s.sessionId === remoteSid).titleSource, 'user');

  // Verify cliMeta was persisted in sessions.db without clobbering title
  const savedRow = sessions.db.prepare('SELECT metadata FROM sessions WHERE key = ?').get(remoteKey);
  const savedMeta = JSON.parse(savedRow.metadata);
  assert.equal(savedMeta.title, 'Render Mac Build');
  assert.equal(savedMeta.cliMeta.hostname, 'render-mac-01');
  assert.equal(savedMeta.cliMeta.os, 'macOS');
  assert.equal(savedMeta.cliMeta.cwd, '/Users/devuser/work/render-farm');
  assert.equal(savedMeta.cliMeta.clientKind, 'desktop');

  // Cross-user isolation: alice's subscribed Desktop cannot list, observe, chat into, or rename devuser's session
  aliceDeskWs.send(JSON.stringify({ type: 'cli:sessions' }));
  const aliceOnlineCheck = await aliceDeskWs.waitFor((m) => m.type === 'cli:sessions');
  assert.equal(aliceOnlineCheck.sessions.length, 0);
  assert.equal(aliceOnlineCheck.offlineSessions.length, 0);

  aliceDeskWs.send(JSON.stringify({ type: 'session:observe', sessionId: remoteSid }));
  const aliceObsErr = await aliceDeskWs.waitFor((m) => m.type === 'session:observe:error' && m.sessionId === remoteSid);
  assert.match(aliceObsErr.error, /access denied/i);

  aliceDeskWs.send(JSON.stringify({ type: 'chat', sessionId: remoteSid, content: 'hijack attempt' }));
  const aliceChatErr = await aliceDeskWs.waitFor((m) => m.type === 'chat:error' && m.sessionId === remoteSid);
  assert.match(aliceChatErr.error, /access denied/i);

  aliceDeskWs.send(JSON.stringify({ type: 'cli:rename', sessionId: remoteSid, title: 'Pwned Title' }));
  await new Promise((r) => setTimeout(r, 80));
  const titleAfterAlice = JSON.parse(sessions.db.prepare('SELECT metadata FROM sessions WHERE key = ?').get(remoteKey).metadata).title;
  assert.equal(titleAfterAlice, 'Render Mac Build');

  // Disconnect PC-A (origin) → PC-B gets cli:status offline AND cli:sessions moves remoteSid into offlineSessions with hostname intact
  pcAWs.close();
  const [offlineStatus, offlinePush] = await Promise.all([
    pcBWs.waitFor((m) => m.type === 'cli:status' && m.sessionId === remoteSid && m.cliConnected === false),
    pcBWs.waitFor((m) => m.type === 'cli:sessions' && m.sessions.length === 0 && m.offlineSessions.some((s) => s.sessionId === remoteSid)),
  ]);
  assert.equal(offlineStatus.cliConnected, false);
  const offEntry = offlinePush.offlineSessions.find((s) => s.sessionId === remoteSid);
  assert.equal(offEntry.online, false);
  assert.equal(offEntry.busy, false);
  assert.equal(offEntry.hostname, 'render-mac-01');
  assert.equal(offEntry.os, 'macOS');
  assert.equal(offEntry.cwd, '/Users/devuser/work/render-farm');
  assert.equal(offEntry.title, 'Render Mac Build');
  assert.equal(offEntry.messages, 2);

  // Alice still cannot see devuser's offline session either
  aliceDeskWs.send(JSON.stringify({ type: 'cli:sessions' }));
  const aliceOfflineCheck = await aliceDeskWs.waitFor((m) => m.type === 'cli:sessions');
  assert.equal(aliceOfflineCheck.sessions.length, 0);
  assert.equal(aliceOfflineCheck.offlineSessions.length, 0);

  // PC-B (subscribed Desktop observer, role='cli') trying to chat into the now-offline remote session MUST get cli-offline, NEVER hijack origin, and NEVER overwrite remote cliMeta!
  pcBWs.send(JSON.stringify({ type: 'chat', sessionId: remoteSid, cwd: 'C:\\\\wrong-observer-cwd', content: 'hello offline box' }));
  const offErr = await pcBWs.waitFor((m) => m.type === 'chat:error' && m.sessionId === remoteSid);
  assert.equal(offErr.code, 'cli-offline');
  assert.equal(gw._getOriginClient(remoteSid), null, 'observer must never hijack origin role when remote is offline');
  const metaAfterOfflineChat = JSON.parse(sessions.db.prepare('SELECT metadata FROM sessions WHERE key = ?').get(`channel:${remoteSid}`).metadata);
  assert.equal(metaAfterOfflineChat.cliMeta?.hostname, 'render-mac-01', 'offline chat rejection must not clobber remote hostname');
  assert.equal(metaAfterOfflineChat.cliMeta?.cwd, '/Users/devuser/work/render-farm', 'offline chat rejection must not clobber remote cwd');

  // Alice (different user, role='cli') MUST NOT be able to chat:clear or wakeup:cancel devuser's cli:* session
  aliceDeskWs.send(JSON.stringify({ type: 'chat:clear', sessionId: remoteSid }));
  const aliceClearDenied = await aliceDeskWs.waitFor((m) => m.type === 'chat:error' && m.sessionId === remoteSid);
  assert.match(aliceClearDenied.error, /access denied/i);
  const devUserMsgCountAfterAliceClear = sessions.db.prepare('SELECT count(*) AS c FROM messages WHERE session_key = ?').get(`channel:${remoteSid}`).c;
  assert.equal(devUserMsgCountAfterAliceClear, 2, 'cross-user chat:clear must not delete devuser messages');

  aliceDeskWs.send(JSON.stringify({ type: 'wakeup:cancel', sessionId: remoteSid, wakeupId: 999 }));
  const aliceWakeDenied = await aliceDeskWs.waitFor((m) => m.type === 'wakeup:cancel:ack' && m.ok === false);
  assert.match(aliceWakeDenied.error, /access denied/i);

  // Even without prior session:observe (e.g. race before observe completes), a webChatsSubscribed socket chatting into another offline cli:* session must get cli-offline, never become origin, and never create a DB row
  const unObservedSid = 'cli:devuser@other-box-55667788-20261209T110000Z';
  pcBWs.send(JSON.stringify({ type: 'chat', sessionId: unObservedSid, content: 'premature send' }));
  const raceErr = await pcBWs.waitFor((m) => m.type === 'chat:error' && m.sessionId === unObservedSid);
  assert.equal(raceErr.code, 'cli-offline');
  assert.equal(gw._getOriginClient(unObservedSid), null, 'webChatsSubscribed socket must not register as origin on unobserved cli:* session');
  assert.equal(sessions.db.prepare('SELECT 1 FROM sessions WHERE key = ?').get(`channel:${unObservedSid}`), undefined, 'offline observer send must not create empty session row');
});
