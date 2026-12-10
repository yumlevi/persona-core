'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { SessionManager } = require('../../src/agent/sessions');
const chats = require('../../src/gateways/web/chat-sessions');
const { createChatFlowHarness, textResponse } = require('../support/chat-flow');

function logger() {
  return { info() {}, warn() {}, error() {}, debug() {} };
}

function makeSessions(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spore-webchat-'));
  const sessions = new SessionManager({ dataDir, sessionDbPath: path.join(dataDir, 'sessions.db'), maxSessionMessages: 200 }, logger(), null);
  assert.equal(sessions.init(), true);
  t.after(() => {
    try { sessions.close?.(); } catch {}
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
  });
  return sessions;
}

test('web chat ids map to per-user keys and back', () => {
  assert.equal(chats.webChatKey('devuser', 'web:chat:abc123'), 'webchat:devuser:abc123');
  assert.equal(chats.webChatKey('devuser', 'web:control-panel'), null);
  assert.equal(chats.webChatKey('devuser', 'web:chat:../x'), null);
  assert.equal(chats.webChatKey('devuser', 'cli:devuser@proj'), null);
  assert.equal(chats.webChatKey('', 'web:chat:abc123'), null);
  assert.deepEqual(chats.parseWebChatKey('webchat:a:b:abc123'), { userId: 'a:b', id: 'abc123', sessionId: 'web:chat:abc123' });
  assert.equal(chats.parseWebChatKey('dm:devuser'), null);
  assert.equal(chats.parseWebChatKey('webchat:devuser'), null);
});

test('titles come from the first line the user typed', () => {
  assert.equal(chats.titleFrom('  fix the\n garage lights  '), 'fix the garage lights');
  assert.equal(chats.titleFrom(''), 'New chat');
  assert.equal(chats.titleFrom('look\n[Attached files saved to disk: /workspace/uploads/1-a.png]'), 'look');
  const long = chats.titleFrom('word '.repeat(60));
  assert.ok(long.length <= 81 && long.endsWith('…'));
});

test('lists only the asking user\'s chats, newest first, and deletes cleanly', (t) => {
  const sessions = makeSessions(t);
  const a = chats.webChatKey('devuser', 'web:chat:aaaaaa');
  const b = chats.webChatKey('devuser', 'web:chat:bbbbbb');
  const other = chats.webChatKey('tk', 'web:chat:cccccc');
  const similar = chats.webChatKey('tkat_', 'web:chat:dddddd');
  sessions.addMessage(a, 'user', 'first chat');
  sessions.addMessage(a, 'assistant', 'hello');
  chats.setTitle(sessions, a, 'First', { onlyIfMissing: true });
  chats.setTitle(sessions, a, 'Ignored', { onlyIfMissing: true });
  sessions.addMessage(b, 'user', 'second chat');
  sessions.addMessage(other, 'user', 'someone else');
  sessions.addMessage(similar, 'user', 'like-pattern lookalike');
  sessions.addMessage('dm:devuser', 'user', 'main conversation');
  sessions.db.prepare("UPDATE sessions SET updated = datetime('now', '+1 minute') WHERE key = ?").run(b);

  const list = chats.listWebChats(sessions, 'devuser', new Set([b]));
  assert.deepEqual(list.map(c => c.sessionId), ['web:chat:bbbbbb', 'web:chat:aaaaaa']);
  assert.equal(list[1].title, 'First');
  assert.equal(list[1].messages, 2);
  assert.equal(list[0].title, 'New chat');
  assert.equal(list[0].busy, true);
  assert.equal(list[1].busy, false);

  chats.setTitle(sessions, a, '  Renamed   chat ');
  assert.equal(chats.listWebChats(sessions, 'devuser')[1].title, 'Renamed chat');

  assert.equal(chats.deleteWebChat(sessions, 'dm:devuser'), false);
  assert.equal(sessions.getMessageCount('dm:devuser'), 1);
  assert.equal(chats.deleteWebChat(sessions, a), true);
  assert.deepEqual(chats.listWebChats(sessions, 'devuser').map(c => c.sessionId), ['web:chat:bbbbbb']);
  assert.equal(sessions.getMessageCount(a), 0);
  assert.equal(chats.listWebChats(sessions, 'tk').length, 1);
});

test('web chats survive the daily stale-session reset', (t) => {
  const sessions = makeSessions(t);
  const key = chats.webChatKey('devuser', 'web:chat:keepme');
  sessions.addMessage(key, 'user', 'keep this');
  sessions.addMessage('channel:room', 'user', 'old room talk');
  sessions.db.prepare("UPDATE sessions SET updated = datetime('now', '-3 days')").run();
  sessions.config.sessionDailyResetHour = new Date().getUTCHours();
  sessions.cleanupStaleSessions();
  assert.equal(sessions.getMessageCount(key), 1);
  assert.equal(sessions.getMessageCount('channel:room'), 0);
});

test('history view hides tool results and harness prompts', () => {
  const rows = [
    { role: 'user', content: 'hi', created: 't1' },
    { role: 'assistant', content: JSON.stringify([{ type: 'tool_use', name: 'read_file', input: {} }]), created: 't2' },
    { role: 'user', content: JSON.stringify([{ type: 'tool_result', content: 'x' }]), created: 't3' },
    { role: 'assistant', content: JSON.stringify([{ type: 'text', text: 'done' }]), created: 't4' },
    { role: 'user', content: '[BACKGROUND TASK finished]', created: 't5' },
    { role: 'assistant', content: 'ack of hidden prompt', created: 't6' },
    { role: 'notification', content: '[NOTIFICATION] ping', created: 't7' },
  ];
  assert.deepEqual(chats.buildWebHistory(rows).map(m => [m.role, m.text]), [
    ['user', 'hi'],
    ['assistant', '⚙ read_file'],
    ['assistant', 'done'],
    ['notification', '[NOTIFICATION] ping'],
  ]);
});

test('history view carries tool calls so a reloaded chat can regroup them', () => {
  const big = 'x'.repeat(5000);
  const rows = [
    { role: 'user', content: 'check the file', created: 't1' },
    { role: 'assistant', content: JSON.stringify([
      { type: 'tool_use', name: 'read_file', input: { path: '/a.txt' } },
      { type: 'tool_use', name: 'write_file', input: { path: '/b.txt', content: big, opts: { deep: true } } },
    ]), created: 't2' },
    { role: 'user', content: JSON.stringify([{ type: 'tool_result', content: 'x' }]), created: 't3' },
    { role: 'assistant', content: JSON.stringify([
      { type: 'text', text: 'one more look' },
      { type: 'tool_use', name: 'grep', input: { pattern: 'foo' } },
    ]), created: 't4' },
    { role: 'user', content: JSON.stringify([{ type: 'tool_result', content: 'y' }]), created: 't5' },
    { role: 'assistant', content: JSON.stringify([{ type: 'text', text: 'done' }]), created: 't6' },
  ];
  const history = chats.buildWebHistory(rows);
  assert.deepEqual(history.map(m => [m.role, m.text, !!m.toolsOnly]), [
    ['user', 'check the file', false],
    ['assistant', '⚙ read_file, ⚙ write_file', true],
    ['assistant', 'one more look', false],
    ['assistant', 'done', false],
  ]);
  assert.deepEqual(history[1].tools[0], { name: 'read_file', input: { path: '/a.txt' } });
  assert.equal(history[1].tools[1].input.path, '/b.txt');
  assert.ok(history[1].tools[1].input.content.length < 500, 'long argument values are clipped');
  assert.equal(history[1].tools[1].input.opts, '{"deep":true}');
  assert.deepEqual(history[2].tools, [{ name: 'grep', input: { pattern: 'foo' } }]);
  assert.equal(history[0].tools, undefined);
  assert.equal(history[3].tools, undefined);
});

test('loadWebHistory does not let a long tool-call turn push out earlier visible messages', (t) => {
  const sessions = makeSessions(t);
  const key = chats.webChatKey('devuser', 'web:chat:toolheavy');
  sessions.addMessage(key, 'user', 'first question');
  sessions.addMessage(key, 'assistant', 'first answer');
  sessions.addMessage(key, 'user', 'do a big edit');
  for (let i = 0; i < 40; i++) {
    sessions.addMessage(key, 'assistant', JSON.stringify([{ type: 'tool_use', id: `t${i}`, name: 'read_file', input: { path: `/f${i}.js` } }]));
    sessions.addMessage(key, 'user', JSON.stringify([{ type: 'tool_result', tool_use_id: `t${i}`, content: 'ok' }]));
  }
  sessions.addMessage(key, 'assistant', 'finished the edit');

  const history = chats.loadWebHistory(sessions, key, 60);
  const visible = history.filter(m => !m.toolsOnly).map(m => [m.role, m.text]);
  assert.deepEqual(visible, [
    ['user', 'first question'],
    ['assistant', 'first answer'],
    ['user', 'do a big edit'],
    ['assistant', 'finished the edit'],
  ]);
  assert.equal(history.filter(m => m.toolsOnly).length, 40);
});

test('tagged socket adds the chat id to JSON frames only', () => {
  const sent = [];
  const raw = { _user: 'devuser', readyState: 1, send: data => sent.push(data), who() { return this._user; } };
  const ws = chats.tagSocket(raw, 'web:chat:abc123');
  ws.send(JSON.stringify({ type: 'chat:delta', text: 'a "sessionId" mention is fine' }));
  ws.send(JSON.stringify({ type: 'chat:start', sessionId: 'web:chat:abc123' }));
  ws.send(Buffer.from('bin'));
  assert.deepEqual(JSON.parse(sent[0]), { sessionId: 'web:chat:abc123', type: 'chat:delta', text: 'a "sessionId" mention is fine' });
  assert.deepEqual(JSON.parse(sent[1]), { type: 'chat:start', sessionId: 'web:chat:abc123' });
  assert.ok(Buffer.isBuffer(sent[2]));
  assert.equal(ws._user, 'devuser');
  assert.equal(ws.who(), 'devuser');
  ws._cwd = '/x';
  assert.equal(raw._cwd, '/x');
});

test('a turn given a web chat key keeps its history apart from the main conversation', async () => {
  const harness = createChatFlowHarness({ script: [textResponse('in the side chat'), textResponse('in the main chat')] });
  const key = chats.webChatKey('test-user', 'web:chat:side01');
  const side = await harness.send('side question', { sessionKey: key, channelId: 'web:chat:side01' });
  const main = await harness.send('main question', { channelId: 'web:control-panel' });
  assert.equal(side.sessionKey, key);
  const sideText = JSON.stringify(harness.sessions.getHistory(key, 50));
  const mainText = JSON.stringify(harness.sessions.getHistory('dm:test-user', 50));
  assert.ok(sideText.includes('side question') && !sideText.includes('main question'));
  assert.ok(mainText.includes('main question') && !mainText.includes('side question'));
  assert.ok(!harness.contentToText(main.modelRequests.at(-1).messages.map(m => m.content).flat()).includes('side question'));
  assert.equal(harness.agent.abortSessionKey(key), false);
});

function fakeModel(replies) {
  const calls = [];
  return {
    calls,
    messages: { create: async (req) => {
      calls.push(req);
      const next = replies.shift();
      if (next instanceof Error) throw next;
      return { content: [{ type: 'text', text: next }] };
    } },
  };
}

test('a chat is named by the model: early from the first message, then settled once a reply exists', async (t) => {
  const sessions = makeSessions(t);
  const key = chats.webChatKey('devuser', 'web:chat:title1');
  sessions.ensureSession(key);
  const llm = fakeModel(['"Garage lights automation."', 'Garage morning lights']);

  const early = await chats.proposeTitle(sessions, key, { llmClient: llm, model: 'm', pendingText: 'hey can you make the garage lights come on at 7' });
  assert.equal(early.changed, true);
  assert.equal(chats.listWebChats(sessions, 'devuser')[0].title, 'Garage lights automation');
  assert.match(llm.calls[0].messages[0].content, /garage lights come on at 7/);

  sessions.addMessage(key, 'user', 'hey can you make the garage lights come on at 7');
  sessions.addMessage(key, 'assistant', 'Done, they switch on at 07:00.');
  const settled = await chats.proposeTitle(sessions, key, { llmClient: llm, model: 'm' });
  assert.equal(settled.title, 'Garage morning lights');
  assert.equal((await chats.proposeTitle(sessions, key, { llmClient: llm, model: 'm' })).reason, 'settled');
  assert.equal(llm.calls.length, 2);
});

test('a title the user typed is never replaced, and a failed model call falls back to the first message', async (t) => {
  const sessions = makeSessions(t);
  const renamed = chats.webChatKey('devuser', 'web:chat:title2');
  sessions.addMessage(renamed, 'user', 'something about backups');
  chats.setTitle(sessions, renamed, 'My name for it');
  const llm = fakeModel(['Backup plan']);
  assert.equal((await chats.proposeTitle(sessions, renamed, { llmClient: llm, model: 'm' })).changed, false);
  assert.equal(llm.calls.length, 0);

  const failing = chats.webChatKey('devuser', 'web:chat:title3');
  sessions.addMessage(failing, 'user', 'why is plex buffering');
  const result = await chats.proposeTitle(sessions, failing, { llmClient: fakeModel([new Error('provider down')]), model: 'm' });
  assert.equal(result.reason, 'error');
  assert.equal(result.title, 'why is plex buffering');

  const chatty = chats.webChatKey('devuser', 'web:chat:title4');
  sessions.addMessage(chatty, 'user', 'hi');
  const none = await chats.proposeTitle(sessions, chatty, { llmClient: fakeModel(['NONE']), model: 'm' });
  assert.equal(none.changed, false);
  assert.equal(chats.cleanProposedTitle('Sure! Here is a long sentence answering the chat instead of naming it properly, sorry.'), null);
});

test('a scheduled follow-up is folded in with the tool calls, not shown as something the user said', (t) => {
  const sessions = makeSessions(t);
  const key = chats.webChatKey('devuser', 'web:chat:wake01');
  sessions.addMessage(key, 'user', 'restart when the other chat is done');
  sessions.addMessage(key, 'user', '[Scheduled follow-up you set for yourself earlier. This is not a message from the person.]\nCheck whether the other chat finished.');
  sessions.addMessage(key, 'assistant', 'It finished, restarting now.');
  const history = chats.loadWebHistory(sessions, key);
  assert.deepEqual(history.map(m => m.role), ['user', 'assistant', 'assistant']);
  assert.equal(history[1].toolsOnly, true);
  assert.equal(history[1].tools[0].name, 'scheduled_follow_up');
  assert.match(history[1].tools[0].input.note, /^Check whether the other chat finished/);
  assert.equal(history[2].text, 'It finished, restarting now.');

  assert.equal(sessions.removeTrailingUserMessage(key, 'not the last row'), false);
  sessions.addMessage(key, 'user', 'a prompt answered with silence');
  assert.equal(sessions.removeTrailingUserMessage(key, 'a prompt answered with silence'), true);
  assert.equal(chats.loadWebHistory(sessions, key).length, 3);
});

test('chats can be bookmarked and unbookmarked without altering title or updated timestamp', (t) => {
  const sessions = makeSessions(t);
  const key = chats.webChatKey('devuser', 'web:chat:bmark01');
  sessions.addMessage(key, 'user', 'keep this thread handy');
  chats.setTitle(sessions, key, 'Important architecture notes');
  const before = chats.listWebChats(sessions, 'devuser')[0];
  assert.equal(before.bookmarked, false);
  assert.equal(before.bookmarkedAt, undefined);

  assert.equal(chats.setBookmarked(sessions, key, true), true);
  const on = chats.listWebChats(sessions, 'devuser')[0];
  assert.equal(on.bookmarked, true);
  assert.equal(typeof on.bookmarkedAt, 'string');
  assert.equal(on.title, 'Important architecture notes');
  assert.equal(on.updated, before.updated);

  assert.equal(chats.setBookmarked(sessions, key, false), false);
  const off = chats.listWebChats(sessions, 'devuser')[0];
  assert.equal(off.bookmarked, false);
  assert.equal(off.bookmarkedAt, undefined);
  assert.equal(off.title, 'Important architecture notes');

  assert.equal(chats.setBookmarked(sessions, 'dm:devuser', true), false);
});

test('listWebChats exposes pending wakeups for threads waiting on scheduled follow-ups', (t) => {
  const sessions = makeSessions(t);
  const kWaiting = chats.webChatKey('devuser', 'web:chat:wait01');
  const kIdle = chats.webChatKey('devuser', 'web:chat:idle01');
  sessions.addMessage(kWaiting, 'user', 'kick off the benchmark');
  sessions.addMessage(kIdle, 'user', 'ordinary chat');

  const now = Date.now();
  sessions.db.prepare(
    `INSERT INTO wakeups (session_key, channel_id, user_id, platform, is_dm, fire_at, prompt, reason, created, fired)
     VALUES (?, ?, ?, 'web', 1, ?, 'check bench', 'Monitor Terminal-Bench run', ?, 0)`
  ).run(kWaiting, 'web:chat:wait01', 'devuser', now + 600000, now);
  sessions.db.prepare(
    `INSERT INTO wakeups (session_key, channel_id, user_id, platform, is_dm, fire_at, prompt, reason, created, fired)
     VALUES (?, ?, ?, 'web', 1, ?, 'already done', 'Old check', ?, 1)`
  ).run(kIdle, 'web:chat:idle01', 'devuser', now - 60000, now - 120000);

  const list = chats.listWebChats(sessions, 'devuser');
  const waitingRow = list.find(c => c.sessionId === 'web:chat:wait01');
  const idleRow = list.find(c => c.sessionId === 'web:chat:idle01');

  assert.equal(waitingRow.waiting, true);
  assert.equal(waitingRow.wakeups.length, 1);
  assert.equal(waitingRow.wakeups[0].reason, 'Monitor Terminal-Bench run');
  assert.equal(waitingRow.wakeups[0].fireAt, now + 600000);

  assert.equal(idleRow.waiting, false);
  assert.equal(idleRow.wakeups, undefined);
});

test('searchWebChats finds message content, ignores tool noise and other users, and returns snippets', (t) => {
  const sessions = makeSessions(t);
  const k1 = chats.webChatKey('devuser', 'web:chat:srch01');
  const k2 = chats.webChatKey('devuser', 'web:chat:srch02');
  const kOther = chats.webChatKey('alice', 'web:chat:srch03');

  sessions.addMessage(k1, 'user', 'How do we wire up the DockerHost Tailscale subnet router?');
  sessions.addMessage(k1, 'assistant', [
    { type: 'tool_use', id: 'tu1', name: 'exec', input: { command: 'tailscale status secret_tool_token' } },
    { type: 'text', text: 'Advertise 192.168.1.0/24 on BuildHost so the Tailscale subnet routes cleanly.' },
  ]);
  chats.setTitle(sessions, k1, 'DockerHost networking');
  chats.setBookmarked(sessions, k1, true);

  sessions.addMessage(k2, 'user', 'Completely unrelated chat about pasta recipes');
  chats.setTitle(sessions, k2, 'Tailscale notes');

  sessions.addMessage(kOther, 'user', 'Tailscale subnet router on alice machine');

  const hits = chats.searchWebChats(sessions, 'devuser', 'tailscale subnet');
  assert.equal(hits.length, 1);
  assert.equal(hits[0].sessionId, 'web:chat:srch01');
  assert.equal(hits[0].title, 'DockerHost networking');
  assert.equal(hits[0].bookmarked, true);
  assert.equal(hits[0].matchCount, 2);
  assert.equal(typeof hits[0].messageId, 'number');
  assert.match(hits[0].snippet, /Tailscale subnet/i);

  // Title-only matches also appear when searching a title keyword.
  const titleHits = chats.searchWebChats(sessions, 'devuser', 'tailscale');
  assert.deepEqual(titleHits.map(h => h.sessionId).sort(), ['web:chat:srch01', 'web:chat:srch02']);

  // Tool call arguments are excluded from chat search.
  assert.equal(chats.searchWebChats(sessions, 'devuser', 'secret_tool_token').length, 0);

  // History entries include message row IDs so the UI can jump straight to a hit.
  const hist = chats.loadWebHistory(sessions, k1);
  assert.ok(hist.every(m => typeof m.id === 'number'));
});
