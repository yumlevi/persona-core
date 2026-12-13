'use strict';

/**
 * gateways/web.js — there is no per-chat chatgpt-sub model pin any more.
 *
 * Subscription models are chosen in Settings (tier models / routing presets);
 * the gateway neither accepts a `webchat:model` message nor reports a model
 * field in its chat-list frames. The WS message handler is driven directly:
 * `_setupWebSocket` is given a bare EventEmitter as the http server and
 * `wss.emit('connection', ws)` hands the real handler a fake socket. No port,
 * no login, no network.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { coreRequire } = require('../../plugins/core-require');

const { WebGateway } = coreRequire('gateways/web');
const chatSessions = coreRequire('gateways/web/chat-sessions');
const { SessionManager } = coreRequire('agent/sessions');

const SUB_USER = 'alice';
const MODEL = 'chatgpt-sub/gpt-5';
const OTHER_MODEL = 'chatgpt-sub/gpt-5-codex';
const SIDE_SESSION_ID = 'web:chat:abc123';
const SIDE_KEY = `webchat:${SUB_USER}:abc123`;
const MAIN_KEY = `dm:${SUB_USER}`;

function logger() {
  return { info() {}, warn() {}, error() {}, debug() {} };
}

function makeGateway(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spore-webchat-model-'));
  const sessions = new SessionManager(
    { dataDir, sessionDbPath: path.join(dataDir, 'sessions.db'), maxSessionMessages: 200 },
    logger(),
    null
  );
  assert.equal(sessions.init(), true);

  const submitted = [];
  const config = {
    dataDir,
    workspacePath: dataDir,
    webPort: 19999,
    agentId: 'test-persona',
    displayName: 'Test',
  };
  const tools = {
    config,
    log: logger(),
    _sessions: sessions,
    _agent: { activeRuns: new Set(), processMessage: async () => ({ text: 'ok' }) },
    busySessions: () => new Set(),
  };
  const gateway = new WebGateway(tools);
  gateway._setupWebSocket(new EventEmitter());
  gateway._submitAgentTurn = async (opts, meta) => {
    submitted.push({ opts, meta });
    return { text: 'ok', sessionKey: opts.sessionKey || null };
  };

  t.after(() => {
    try { gateway._wss.emit('close'); } catch { /* ignore */ }
    try { gateway._wss.close(); } catch { /* ignore */ }
    try { sessions.close?.(); } catch { /* ignore */ }
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  return { gateway, sessions, submitted, config };
}

function connect(t, gateway, { user = SUB_USER, role = 'creator' } = {}) {
  const ws = new EventEmitter();
  ws.readyState = 1;
  ws._user = user;
  ws._role = role;
  ws._frames = [];
  ws.send = (data) => {
    let parsed = data;
    if (typeof data === 'string') { try { parsed = JSON.parse(data); } catch { parsed = { raw: data }; } }
    ws._frames.push(parsed);
  };
  ws.close = () => { ws.readyState = 3; };
  ws.ping = () => {};
  ws.terminate = () => { ws.readyState = 3; };
  // A real server adds the socket to `wss.clients` before emitting
  // 'connection'; do the same so a second tab is a real broadcast recipient.
  gateway._wss.clients.add(ws);
  gateway._wss.emit('connection', ws);
  t.after(() => { try { gateway._wss.clients.delete(ws); } catch { /* ignore */ } try { ws.emit('close'); } catch { /* ignore */ } });
  return ws;
}

const framesOfType = (ws, type) => ws._frames.filter(f => f && f.type === type);

async function settle(ms = 25) {
  await new Promise(resolve => setTimeout(resolve, ms));
}

async function send(ws, msg) {
  ws.emit('message', JSON.stringify(msg));
  await settle();
}

function sessionKeys(sessions) {
  return sessions.db.prepare('SELECT key FROM sessions').all().map(r => r.key);
}

function metaOf(sessions, key) {
  const row = sessions.db.prepare('SELECT metadata FROM sessions WHERE key = ?').get(key);
  return row ? JSON.parse(row.metadata || '{}') : undefined;
}

// ── the message type is gone ───────────────────────────────────────────────

test('a webchat:model message is ignored: no reply, nothing stored, no chat created', async (t) => {
  const { gateway, sessions } = makeGateway(t);
  const ws = connect(t, gateway);

  const before = sessionKeys(sessions);
  await send(ws, { type: 'webchat:model', sessionId: SIDE_SESSION_ID, model: MODEL });
  await send(ws, { type: 'webchat:model', model: OTHER_MODEL });
  await send(ws, { type: 'webchat:model', sessionId: SIDE_SESSION_ID, model: null });
  await settle();

  // Nobody is told anything: the frame type no longer exists on the wire.
  assert.deepEqual(framesOfType(ws, 'webchat:model'), []);
  // ...and nothing was written: no draft chat, no metadata key.
  assert.deepEqual(sessionKeys(sessions), before);
  assert.equal(metaOf(sessions, SIDE_KEY), undefined);
  assert.equal(metaOf(sessions, MAIN_KEY), undefined);

  // A second tab and another account hear nothing either.
  const tabB = connect(t, gateway);
  const other = connect(t, gateway, { user: 'bob' });
  await send(tabB, { type: 'webchat:model', sessionId: SIDE_SESSION_ID, model: MODEL });
  await send(other, { type: 'webchat:model', sessionId: SIDE_SESSION_ID, model: MODEL });
  assert.deepEqual(framesOfType(tabB, 'webchat:model'), []);
  assert.deepEqual(framesOfType(other, 'webchat:model'), []);
  assert.deepEqual(sessionKeys(sessions), before);

  // The socket is still usable: a normal chat-list request still answers.
  await send(ws, { type: 'webchat:list' });
  assert.equal(framesOfType(ws, 'webchat:list').length >= 1, true);
});

// ── no frame carries a model ───────────────────────────────────────────────

test('chat-list frames carry no per-chat model field and no main-chat model field', async (t) => {
  const { gateway, sessions } = makeGateway(t);
  const ws = connect(t, gateway);

  // A chat that exists (it has history), so it is listed, plus a leftover
  // `modelSelection` in the metadata of both the chat and the main conversation:
  // stale data must never be reported to a client again.
  sessions.ensureSession(SIDE_KEY);
  sessions.addMessage(SIDE_KEY, 'user', 'hello');
  sessions.ensureSession(MAIN_KEY);
  for (const key of [SIDE_KEY, MAIN_KEY]) {
    const meta = metaOf(sessions, key) || {};
    meta.modelSelection = MODEL;
    sessions.db.prepare('UPDATE sessions SET metadata = ? WHERE key = ?').run(JSON.stringify(meta), key);
  }

  // The direct listing.
  const direct = chatSessions.listWebChats(sessions, SUB_USER);
  assert.equal(direct.length, 1);
  assert.equal('model' in direct[0], false);

  // The list a freshly loaded page asks for.
  await send(ws, { type: 'webchat:list' });
  const asked = framesOfType(ws, 'webchat:list').at(-1);
  assert.equal('mainModel' in asked, false);
  assert.equal(asked.chats.length, 1);
  assert.equal('model' in asked.chats[0], false);
  assert.equal(asked.chats.some(c => c.sessionId === chatSessions.MAIN_SESSION_ID), false);

  // The list pushed to every tab (a bookmark toggles a broadcast).
  const tabB = connect(t, gateway);
  await send(ws, { type: 'webchat:bookmark', sessionId: SIDE_SESSION_ID, bookmarked: true });
  await settle();
  for (const socket of [ws, tabB]) {
    const pushed = framesOfType(socket, 'webchat:list').at(-1);
    assert.ok(pushed, 'a pushed chat list was expected');
    assert.equal('mainModel' in pushed, false);
    assert.equal(pushed.chats.some(c => 'model' in c), false);
  }
});

// ── turn submission is untouched ───────────────────────────────────────────

test('chat submits are unchanged: server-trusted fields and the interactive flag', async (t) => {
  const { gateway, sessions, submitted } = makeGateway(t);
  const ws = connect(t, gateway);

  // Side chat submit.
  await send(ws, { type: 'chat:submit', sessionId: SIDE_SESSION_ID, content: 'hello', userId: 'bob', userName: 'Mallory' });
  assert.equal(submitted.length, 1);
  const side = submitted[0].opts;
  assert.equal(side.sessionKey, SIDE_KEY);
  // Server-trusted turn fields: the client-sent userId is ignored.
  assert.equal(side.userId, SUB_USER);
  assert.equal(side.platform, 'web');
  assert.equal(side.trigger, 'dm');
  assert.equal(side.isDm, true);
  assert.equal(side.interactive, true);
  assert.equal(side.channelId, SIDE_SESSION_ID);

  // Main chat submit.
  await send(ws, { type: 'chat:submit', content: 'hello again' });
  assert.equal(submitted.length, 2);
  const main = submitted[1].opts;
  assert.equal(main.sessionKey, undefined, 'the main chat carries no explicit session key');
  assert.equal(sessions.constructor.buildKey(main.channelId, main.isDm, main.userId), MAIN_KEY);
  assert.equal(main.channelId, chatSessions.MAIN_SESSION_ID);
  assert.equal(main.userId, SUB_USER);
  assert.equal(main.platform, 'web');
  assert.equal(main.trigger, 'dm');
  assert.equal(main.interactive, true);

  // A submit from an anonymous socket is never interactive.
  const anon = connect(t, gateway, { user: null, role: null });
  await send(anon, { type: 'chat:submit', sessionId: SIDE_SESSION_ID, content: 'hi' });
  assert.equal(submitted.at(-1).opts.interactive, false);
});
