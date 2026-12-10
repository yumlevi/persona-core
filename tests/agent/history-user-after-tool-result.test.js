'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { SessionManager } = require('../../src/agent/sessions');

test('a message typed after a turn that ended on a tool result still reaches the model', (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spore-hist-'));
  const log = { info() {}, warn() {}, error() {}, debug() {} };
  const sessions = new SessionManager({ dataDir, sessionDbPath: path.join(dataDir, 'sessions.db'), maxSessionMessages: 200 }, log, null);
  assert.equal(sessions.init(), true);
  t.after(() => { try { sessions.close?.(); } catch {} fs.rmSync(dataDir, { recursive: true, force: true }); });

  const key = 'webchat:owner:abc123';
  sessions.addMessage(key, 'user', 'restart when the other chat is done');
  sessions.addMessage(key, 'assistant', [{ type: 'tool_use', id: 't1', name: 'schedule_wakeup', input: { delaySeconds: 180 } }]);
  sessions.addMessage(key, 'user', [{ type: 'tool_result', tool_use_id: 't1', content: '{"ok":true}' }]);
  // The turn ended with NO_REPLY, which is not stored. Then a wakeup prompt and two real messages arrive.
  sessions.addMessage(key, 'assistant', 'NO_REPLY');
  sessions.addMessage(key, 'user', 'Follow-up: check whether the other chat finished.');
  sessions.addMessage(key, 'user', 'remove the title above the chat');
  sessions.addMessage(key, 'user', '?');

  const history = sessions.getHistory(key);
  const last = history[history.length - 1];
  assert.equal(last.role, 'user');
  const text = JSON.stringify(last.content);
  assert.match(text, /remove the title above the chat/);
  assert.match(text, /Follow-up/);
  assert.equal(last.content[0].type, 'tool_result');
  for (let i = 1; i < history.length; i++) assert.notEqual(history[i].role, history[i - 1].role);
});
