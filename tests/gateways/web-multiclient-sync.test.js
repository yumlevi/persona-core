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
const chatSessions = require('../../src/gateways/web/chat-sessions');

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
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: reqPath,
      method,
      headers,
    }, (res) => {
      let raw = '';
      res.on('data', (chunk) => { raw += chunk; });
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
  const login = await requestJson(port, {
    method: 'POST',
    path: '/api/auth/login',
    body: { username, password },
  });
  assert.equal(login.status, 200, `login failed for ${username}: ${login.raw}`);
  const cookie = extractCookiePair(login.headers['set-cookie'], cookieName);
  assert.ok(cookie, `expected ${cookieName} cookie`);
  const tok = await requestJson(port, { path: '/api/ws-token', cookie });
  assert.equal(tok.status, 200);
  assert.ok(tok.json?.token);
  return tok.json.token;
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
      clear() { frames.length = 0; },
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

async function setupLiveGateway(t) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'persona-multiclient-'));
  const dataDir = path.join(tmpDir, 'data');
  const workspacePath = path.join(tmpDir, 'workspace');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(workspacePath, { recursive: true });
  fs.writeFileSync(
    path.join(dataDir, 'webapp-users.json'),
    JSON.stringify([
      makeWebappUser('alice', 'alice-secret-123', 'creator'),
      makeWebappUser('bob', 'bob-secret-123', 'webapp'),
    ], null, 2),
  );

  const sessions = new SessionManager(
    { dataDir, sessionDbPath: path.join(dataDir, 'sessions.db'), maxSessionMessages: 200 },
    makeLogger(),
    null,
  );
  assert.equal(sessions.init(), true);

  const port = await getFreePort();
  const pendingAsks = new Map();
  const fakeAgent = {
    activeRuns: new Map(),
    _ultraAllowed: (who) => who?.userRole === 'creator' || who?.userRole === 'admin',
    abortSessionKey: () => false,
    abortSession: () => false,
    async processMessage(opts) {
      if (opts.sessionKey) sessions.addMessage(opts.sessionKey, 'user', opts.content);
      if (opts.onThinkingDelta) opts.onThinkingDelta('reasoning...');
      if (opts.onToolUse) opts.onToolUse('web_search');
      if (opts.onStatus) opts.onStatus({ type: 'tool_exec_start', tool: 'web_search', detail: 'query' });
      if (opts.onTextDelta) opts.onTextDelta('Hello ');
      if (opts.onTextDelta) opts.onTextDelta('world!');
      const text = opts.speakReply ? '<spoken>Hi there</spoken>\nHello world!' : 'Hello world!';
      if (opts.sessionKey) sessions.addMessage(opts.sessionKey, 'assistant', text);
      return {
        text,
        usage: { input_tokens: 10, output_tokens: 5 },
        iterations: 1,
        toolUsage: { web_search: 1 },
      };
    },
  };

  const gw = new WebGateway({
    config: {
      dataDir,
      workspacePath,
      webPort: port,
      agentId: 'test-persona',
      displayName: 'Persona',
      casualModel: 'fake-model',
    },
    log: makeLogger(),
    graph: null,
    skills: null,
    _sessions: sessions,
    _agent: fakeAgent,
    llmClient: {
      messages: {
        create: async () => ({ content: [{ type: 'text', text: 'Synced Test Chat' }] }),
      },
    },
    busySessions: (runs) => new Set(runs ? [...runs.keys()] : []),
    runningTasksForSession: () => [],
    getPendingAskUser: (qid) => pendingAsks.get(qid) || null,
    answerAskUser: (qid) => {
      if (!pendingAsks.has(qid)) return false;
      pendingAsks.delete(qid);
      return true;
    },
  });
  gw._currentWebPort = () => port;
  gw._ensureVoicePipeline = () => ({
    tts: { synthesizeStream: async () => {} },
    transcribeOnly: async () => ({ text: 'spoken hello' }),
    processFromText: async () => ({ responseText: 'spoken reply', usage: null, toolUsage: null, iterations: 1 }),
  });
  gw._createTtsStreamJob = () => 'tok-123';

  const started = gw._start(path.join(workspacePath, 'web'));
  assert.equal(started?.error, undefined);
  if (!gw.server.listening) await once(gw.server, 'listening');

  t.after(async () => {
    try { gw._stop(); } catch {}
    try { sessions.close?.(); } catch {}
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  });

  return { gw, port, sessions, fakeAgent, pendingAsks };
}

test('real-time multi-client web chat sync fans out to same-user peers and isolates other users', async (t) => {
  const { port, sessions, fakeAgent, pendingAsks } = await setupLiveGateway(t);

  const aliceToken1 = await loginAndWsToken(port, 'alice', 'alice-secret-123', 'spore_session');
  const aliceToken2 = await loginAndWsToken(port, 'alice', 'alice-secret-123', 'spore_session');
  const bobToken = await loginAndWsToken(port, 'bob', 'bob-secret-123', 'spore_webapp');

  const alice1 = await connectWs(port, aliceToken1);
  const alice2 = await connectWs(port, aliceToken2);
  const bob = await connectWs(port, bobToken);
  t.after(async () => {
    await alice1.close();
    await alice2.close();
    await bob.close();
  });

  await Promise.all([
    alice1.waitFor((m) => m.type === 'capabilities'),
    alice2.waitFor((m) => m.type === 'capabilities'),
    bob.waitFor((m) => m.type === 'capabilities'),
  ]);
  alice1.clear();
  alice2.clear();
  bob.clear();

  const sid = 'web:chat:sync0001';

  // 1. Alice tab 1 sends a chat message with speakReply=true
  alice1.send({ type: 'chat', sessionId: sid, content: 'hello from tab 1', speakReply: true });

  const [originDone, peerUserMsg, peerDone, peerList] = await Promise.all([
    alice1.waitFor((m) => m.type === 'chat:done' && m.sessionId === sid),
    alice2.waitFor((m) => m.type === 'chat:user-message' && m.sessionId === sid),
    alice2.waitFor((m) => m.type === 'chat:done' && m.sessionId === sid),
    alice2.waitFor((m) => m.type === 'webchat:list' && Array.isArray(m.chats) && m.chats.some((c) => c.sessionId === sid && c.title === 'Synced Test Chat')),
  ]);

  // Originating socket does NOT get echoed chat:user-message (prevents duplicate bubble)
  assert.equal(alice1.frames.some((m) => m.type === 'chat:user-message'), false);
  assert.equal(peerUserMsg.text, 'hello from tab 1');

  // Originating socket must NOT receive duplicate chat:delta frames (proxy vs rawWs identity bug)
  const originDeltas = alice1.frames.filter((m) => m.type === 'chat:delta' && m.sessionId === sid);
  const peerDeltas = alice2.frames.filter((m) => m.type === 'chat:delta' && m.sessionId === sid);
  assert.equal(originDeltas.length, peerDeltas.length);
  assert.equal(originDeltas.map((m) => m.text).join(''), 'Hello world!');

  // Peer socket receives full live turn lifecycle tagged with sessionId
  for (const frameType of ['chat:start', 'chat:thinking', 'chat:tool', 'chat:status', 'chat:delta', 'chat:done']) {
    assert.ok(
      alice2.frames.some((m) => m.type === frameType && m.sessionId === sid),
      `expected alice2 to receive ${frameType} for ${sid}`,
    );
  }

  // audioStreamUrl goes ONLY to originating socket, never leaked to peer sockets
  assert.equal(originDone.audioStreamUrl, '/api/voice/stream?token=tok-123');
  assert.equal(peerDone.audioStreamUrl, undefined);
  assert.equal(peerDone.text, 'Hello world!');
  assert.ok(peerList);

  // Bob receives NONE of Alice's chat frames
  assert.equal(bob.frames.length, 0, `bob should not receive Alice frames, got: ${JSON.stringify(bob.frames)}`);

  // 2. Rename, ultra toggle, ask_user ack, chat:clear, voice-chat, and delete all fan out to alice2 (not bob)
  alice1.clear();
  alice2.clear();
  bob.clear();

  alice1.send({ type: 'webchat:rename', sessionId: sid, title: 'Renamed Live' });
  const peerRenamed = await alice2.waitFor((m) => m.type === 'webchat:list' && m.chats.some((c) => c.sessionId === sid && c.title === 'Renamed Live'));
  assert.ok(peerRenamed);

  alice1.send({ type: 'webchat:ultra', sessionId: sid, enabled: true });
  const peerUltra = await alice2.waitFor((m) => m.type === 'ultra_mode' && m.sessionId === sid);
  assert.equal(peerUltra.enabled, true);

  const webKey = chatSessions.webChatKey('alice', sid);
  pendingAsks.set('q-1', { qid: 'q-1', sessionKey: webKey, channelId: sid });
  alice1.send({ type: 'ask_user_answer', sessionId: sid, qid: 'q-1', answer: 'Option A' });
  const peerAck = await alice2.waitFor((m) => m.type === 'ask_user_answer_ack' && m.qid === 'q-1');
  assert.equal(peerAck.ok, true);
  assert.equal(peerAck.sessionId, sid);

  alice1.send({ type: 'chat:clear', sessionId: sid });
  const peerCleared = await alice2.waitFor((m) => m.type === 'chat:cleared' && m.sessionId === sid);
  assert.ok(peerCleared);

  // Voice-chat on alice1 syncs live chat frames to alice2 without leaking audioStreamUrl
  alice1.clear();
  alice2.clear();
  alice1.send({ type: 'voice-chat', sessionId: sid, content: 'voice check' });
  const [originVoiceResp, peerVoiceUser, peerVoiceDone] = await Promise.all([
    alice1.waitFor((m) => m.type === 'voice:response' && m.sessionId === sid),
    alice2.waitFor((m) => m.type === 'chat:user-message' && m.sessionId === sid && m.text === 'voice check'),
    alice2.waitFor((m) => m.type === 'chat:done' && m.sessionId === sid),
  ]);
  assert.equal(originVoiceResp.audioStreamUrl, '/api/voice/stream?token=tok-123');
  assert.ok(peerVoiceUser);
  assert.equal(peerVoiceDone.audioStreamUrl, undefined);
  assert.ok(alice2.frames.some((m) => m.type === 'chat:delta' && m.sessionId === sid));

  // Voice call mode (msg.type === 'voice', mode === 'call') also syncs to alice2 without leaking audio
  alice1.clear();
  alice2.clear();
  alice1.send({ type: 'voice', mode: 'call', sessionId: sid, audio: Buffer.from('fake-audio').toString('base64'), mimeType: 'audio/webm' });
  const [originCallResp, peerCallUser, peerCallDone] = await Promise.all([
    alice1.waitFor((m) => m.type === 'voice:response' && m.sessionId === sid),
    alice2.waitFor((m) => m.type === 'chat:user-message' && m.sessionId === sid && m.text === 'spoken hello'),
    alice2.waitFor((m) => m.type === 'chat:done' && m.sessionId === sid && m.text === 'spoken reply'),
  ]);
  assert.equal(originCallResp.text, 'spoken reply');
  assert.ok(peerCallUser);
  assert.equal(peerCallDone.audio, undefined);
  assert.equal(peerCallDone.audioStreamUrl, undefined);

  // Error turns also sync chat:error to peer sockets
  alice1.clear();
  alice2.clear();
  const origProcess = fakeAgent.processMessage;
  fakeAgent.processMessage = async () => { throw new Error('simulated failure'); };
  alice1.send({ type: 'chat', sessionId: sid, content: 'trigger error' });
  const [originErr, peerErr] = await Promise.all([
    alice1.waitFor((m) => m.type === 'chat:error' && m.sessionId === sid),
    alice2.waitFor((m) => m.type === 'chat:error' && m.sessionId === sid),
  ]);
  fakeAgent.processMessage = origProcess;
  assert.match(originErr.error, /simulated failure/);
  assert.match(peerErr.error, /simulated failure/);

  // Delete fans out deleted id to alice2
  alice2.clear();
  alice1.send({ type: 'webchat:delete', sessionId: sid });
  const peerDeleted = await alice2.waitFor((m) => m.type === 'webchat:list' && m.deleted === sid);
  assert.ok(peerDeleted);
  assert.equal(sessions.getMessageCount(webKey), 0);

  // Bob remained completely isolated throughout
  assert.equal(bob.frames.length, 0, `bob should remain isolated, got: ${JSON.stringify(bob.frames)}`);
});
