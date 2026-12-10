'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { SessionManager } = require('../../src/agent/sessions');
const { ToolSystem } = require('../../src/tools/tools');

function quietLog() {
  return { info() {}, warn() {}, error() {}, debug() {} };
}

function setup(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spore-convsearch-'));
  const sessions = new SessionManager({ dataDir, sessionDbPath: path.join(dataDir, 'sessions.db'), maxSessionMessages: 200 }, quietLog(), null);
  assert.equal(sessions.init(), true);
  const tools = new ToolSystem({ dataDir, workspacePath: dataDir, sharedSkillsDir: path.join(dataDir, 'skills'), sessionDbPath: path.join(dataDir, 'sessions.db') }, quietLog(), null, null, null);
  tools._sessions = sessions;
  t.after(() => {
    try { sessions.close?.(); } catch {}
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  sessions.addMessage('dm:alice', 'user', 'does HA-MCP need Home Assistant 2026.12?');
  sessions.addMessage('dm:alice', 'assistant', [
    { type: 'thinking', thinking: 'secret reasoning about beta channels' },
    { type: 'text', text: 'Stable v9.3.0 installs on Home Assistant 2026.11; only the dev build needs 2026.12.' },
    { type: 'tool_use', id: 't1', name: 'web_fetch', input: { url: 'https://example.org/releases' } },
  ]);
  sessions.addMessage('dm:alice', 'user', [{ type: 'tool_result', tool_use_id: 't1', content: 'release page says v9.3.0 marketplace install' }]);
  sessions.addMessage('dm:alice', 'user', 'ok thanks');
  sessions.addMessage('dm:bob', 'user', 'my Home Assistant password is hunter2');
  return { sessions, tools };
}

test('finds exact wording in the current conversation, newest first, as plain text', async (t) => {
  const { tools } = setup(t);
  const result = await tools.executeTool('conversation_search', { query: 'home assistant 2026.11' }, { sessionKey: 'dm:alice', platform: 'web', userRole: 'user' });
  assert.equal(result.scope, 'conversation');
  assert.equal(result.count, 1);
  assert.equal(result.results[0].role, 'assistant');
  assert.match(result.results[0].text, /Stable v9\.3\.0 installs on Home Assistant 2026\.11/);
  assert.equal(result.results[0].text.includes('secret reasoning'), false);
  assert.equal(result.results[0].text.includes('tool_use'), false);
  assert.ok(result.results[0].at);
});

test('tool output is searched only when asked', async (t) => {
  const { tools } = setup(t);
  const ctx = { sessionKey: 'dm:alice', platform: 'web', userRole: 'user' };
  assert.equal((await tools.executeTool('conversation_search', { query: 'marketplace install' }, ctx)).count, 0);
  const withTools = await tools.executeTool('conversation_search', { query: 'marketplace install', include_tools: true }, ctx);
  assert.equal(withTools.count, 1);
  assert.match(withTools.results[0].text, /release page says/);
});

test('another user\'s conversation is never returned to a non-operator', async (t) => {
  const { tools } = setup(t);
  const asAlice = { sessionKey: 'dm:alice', platform: 'web', userRole: 'user' };
  assert.equal((await tools.executeTool('conversation_search', { query: 'hunter2' }, asAlice)).count, 0);
  const all = await tools.executeTool('conversation_search', { query: 'hunter2', scope: 'all' }, asAlice);
  assert.equal(all.blocked, true);
  assert.match(all.error, /limited to the operator/);

  const asOperator = await tools.executeTool('conversation_search', { query: 'home assistant', scope: 'all' }, { sessionKey: 'dm:alice', platform: 'web', userRole: 'creator' });
  assert.equal(asOperator.scope, 'all');
  assert.deepEqual([...new Set(asOperator.results.map(r => r.conversation))].sort(), ['dm:alice', 'dm:bob']);
});

test('search survives compaction: rows hidden from the loop are still found', (t) => {
  const { sessions } = setup(t);
  const firstKept = sessions.getHistory('dm:alice').length;
  assert.ok(firstKept >= 2);
  sessions.saveCompactionCheckpoint('dm:alice', { uptoId: 3, head: [], summaryMessage: 'summary of earlier talk' });
  assert.equal(JSON.stringify(sessions.getHistory('dm:alice', { compacted: true })).includes('2026.12?'), false);
  const found = sessions.searchMessages('does HA-MCP need', { sessionKey: 'dm:alice' });
  assert.equal(found.length, 1);
  assert.equal(found[0].role, 'user');
});

test('wildcard characters in the query are literal', (t) => {
  const { sessions } = setup(t);
  assert.equal(sessions.searchMessages('100%_done', { sessionKey: 'dm:alice' }).length, 0);
  assert.equal(sessions.searchMessages('', { sessionKey: 'dm:alice' }).length, 0);
});
