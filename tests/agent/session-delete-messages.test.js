'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { SessionManager } = require('../../src/agent/sessions');

function logger() {
  return { info() {}, warn() {}, error() {}, debug() {} };
}

function makeSessions(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spore-delmsg-'));
  const sessions = new SessionManager(
    { dataDir, sessionDbPath: path.join(dataDir, 'sessions.db'), maxSessionMessages: 200 },
    logger(),
    null
  );
  assert.equal(sessions.init(), true);
  t.after(() => {
    try { sessions.close?.(); } catch {}
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
  });
  return sessions;
}

function toolUse(id, name = 'exec') {
  return JSON.stringify([{ type: 'tool_use', id, name, input: { cmd: 'ls' } }]);
}

function toolResult(id, content = 'ok') {
  return JSON.stringify([{ type: 'tool_result', tool_use_id: id, content }]);
}

/** user prompt → assistant tool_use → tool_result → assistant reply → next prompt */
function seedTurn(sessions, key, prompt, reply, toolId = null) {
  const ids = {};
  ids.user = sessions.addMessage(key, 'user', prompt);
  if (toolId) {
    ids.toolUse = sessions.addMessage(key, 'assistant', toolUse(toolId));
    ids.toolResult = sessions.addMessage(key, 'user', toolResult(toolId));
  }
  ids.assistant = sessions.addMessage(key, 'assistant', reply);
  return ids;
}

test('rewind deletes the target message and everything after it', (t) => {
  const sessions = makeSessions(t);
  const key = 'channel:cli:devuser@demo';
  const first = seedTurn(sessions, key, 'first question', 'first answer');
  const second = seedTurn(sessions, key, 'second question', 'second answer');

  const res = sessions.deleteMessages(key, { messageId: second.user, mode: 'rewind' });
  assert.equal(res.ok, true);
  assert.equal(res.mode, 'rewind');
  assert.deepEqual(res.deletedIds, [second.user, second.assistant]);
  assert.equal(res.deletedCount, 2);
  assert.equal(res.minDeletedId, second.user);
  assert.equal(res.remainingCount, 2);
  assert.deepEqual(res.deletedRows.map(r => r.role), ['user', 'assistant']);
  assert.equal(res.deletedRows[0].content, 'second question');
  assert.ok(res.deletedRows[0].created, 'deleted rows keep their timestamps');

  const rows = sessions.db.prepare('SELECT id FROM messages WHERE session_key = ? ORDER BY id').all(key);
  assert.deepEqual(rows.map(r => Number(r.id)), [first.user, first.assistant]);
});

test('rewind removes tool_use / tool_result pairs whole', (t) => {
  const sessions = makeSessions(t);
  const key = 'channel:cli:devuser@demo';
  seedTurn(sessions, key, 'keep me', 'kept');
  const turn = seedTurn(sessions, key, 'run the thing', 'done', 'toolu_1');

  const res = sessions.deleteMessages(key, { messageId: turn.toolUse, mode: 'rewind' });
  assert.equal(res.ok, true);
  assert.deepEqual(res.deletedIds, [turn.toolUse, turn.toolResult, turn.assistant]);
  // The prompt that started the turn survives; no tool_use/tool_result is orphaned.
  const history = sessions.getHistory(key);
  assert.deepEqual(history.map(m => m.role), ['user', 'assistant', 'user']);
  assert.equal(sessions.hasDanglingAssistantToolUse(key), false);
});

test('turn mode deletes the whole user→assistant turn containing the target', (t) => {
  const sessions = makeSessions(t);
  const key = 'channel:cli:devuser@demo';
  const first = seedTurn(sessions, key, 'first question', 'first answer', 'toolu_a');
  const second = seedTurn(sessions, key, 'second question', 'second answer');

  // Targeting an assistant row inside turn one still removes the whole turn.
  const res = sessions.deleteMessages(key, { messageId: first.assistant, mode: 'turn' });
  assert.equal(res.ok, true);
  assert.deepEqual(res.deletedIds, [first.user, first.toolUse, first.toolResult, first.assistant]);
  const remaining = sessions.db.prepare('SELECT id FROM messages WHERE session_key = ? ORDER BY id').all(key);
  assert.deepEqual(remaining.map(r => Number(r.id)), [second.user, second.assistant]);
});

test('message mode deletes only the target plus its attached tool rows', (t) => {
  const sessions = makeSessions(t);
  const key = 'channel:cli:devuser@demo';
  const turn = seedTurn(sessions, key, 'run the thing', 'all done', 'toolu_1');

  const res = sessions.deleteMessages(key, { messageId: turn.assistant, mode: 'message' });
  assert.equal(res.ok, true);
  assert.deepEqual(res.deletedIds, [turn.toolUse, turn.toolResult, turn.assistant]);

  const remaining = sessions.db.prepare('SELECT id, role, content FROM messages WHERE session_key = ?').all(key);
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].role, 'user', 'the user prompt survives');
  // No dangling tool_use/tool_result pairs are left behind.
  assert.equal(sessions.hasDanglingAssistantToolUse(key), false);
});

test('message mode on a plain user row deletes only that row', (t) => {
  const sessions = makeSessions(t);
  const key = 'webchat:devuser:abc123';
  const turn = seedTurn(sessions, key, 'hello there', 'hi back');

  const res = sessions.deleteMessages(key, { messageId: turn.user, mode: 'message' });
  assert.equal(res.ok, true);
  assert.deepEqual(res.deletedIds, [turn.user]);
  assert.equal(sessions.getMessageCount(key), 1);
});

test('deleteMessages rejects unknown ids and foreign sessions', (t) => {
  const sessions = makeSessions(t);
  const key = 'channel:cli:devuser@demo';
  const other = 'channel:cli:alice@demo';
  const turn = seedTurn(sessions, key, 'mine', 'yours');
  sessions.addMessage(other, 'user', 'not yours');

  assert.deepEqual(sessions.deleteMessages(key, { messageId: 999999 }), { ok: false, error: 'Message not found' });
  assert.deepEqual(sessions.deleteMessages(other, { messageId: turn.user }), { ok: false, error: 'Message not found' });
  assert.deepEqual(sessions.deleteMessages(key, { messageId: 'abc' }), { ok: false, error: 'Message not found' });
  assert.deepEqual(sessions.deleteMessages(key, { messageId: -1 }), { ok: false, error: 'Message not found' });
  assert.equal(sessions.getMessageCount(key), 2, 'nothing was deleted');
});

test('a compaction checkpoint covering a deleted row is cleared', (t) => {
  const sessions = makeSessions(t);
  const key = 'channel:cli:devuser@demo';
  const first = seedTurn(sessions, key, 'first question', 'first answer');
  const second = seedTurn(sessions, key, 'second question', 'second answer');

  sessions.saveCompactionCheckpoint(key, {
    uptoId: second.assistant,
    head: [],
    summaryMessage: '[summary]',
  });
  assert.ok(sessions.getCompactionCheckpoint(key));

  const res = sessions.deleteMessages(key, { messageId: second.user, mode: 'rewind' });
  assert.equal(res.ok, true);
  assert.equal(res.compactionCleared, true);
  assert.equal(sessions.getCompactionCheckpoint(key), null);

  // A checkpoint that only covers surviving rows is left alone.
  sessions.saveCompactionCheckpoint(key, { uptoId: first.assistant, head: [], summaryMessage: '[summary]' });
  const third = seedTurn(sessions, key, 'third question', 'third answer');
  const res2 = sessions.deleteMessages(key, { messageId: third.user, mode: 'rewind' });
  assert.equal(res2.ok, true);
  assert.equal(res2.compactionCleared, false);
  assert.ok(sessions.getCompactionCheckpoint(key), 'checkpoint still valid');
});

test('getLatestMessageIds returns the newest visible prompt and reply', (t) => {
  const sessions = makeSessions(t);
  const key = 'channel:cli:devuser@demo';
  const turn = seedTurn(sessions, key, 'what is up', 'all good', 'toolu_9');
  assert.deepEqual(sessions.getLatestMessageIds(key), {
    userMessageId: turn.user,
    assistantMessageId: turn.assistant,
  });
  assert.deepEqual(sessions.getLatestMessageIds('nope'), { userMessageId: null, assistantMessageId: null });
});
