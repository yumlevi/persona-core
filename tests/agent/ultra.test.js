'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { DatabaseSync } = require('node:sqlite');
const ultra = require('../../src/agent/ultra');
const AgentLoop = require('../../src/agent/loop');

function fakeSessions() {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE sessions (key TEXT PRIMARY KEY, updated TEXT)');
  ultra.ensureColumn(db);
  ultra.ensureColumn(db);   // safe to run twice
  return { db };
}

function fakeAgent({ member = false } = {}) {
  const Loop = AgentLoop.AgentLoop || AgentLoop;
  const agent = Object.create(Loop.prototype);
  agent.sessions = fakeSessions();
  agent.config = {};
  agent.log = { info() {}, warn() {} };
  agent.tools = { isMemberSpeaker: () => member };
  return agent;
}

test('the command is recognised only as a whole message', () => {
  assert.deepStrictEqual(ultra.parseCommand('/ultra'), { action: 'toggle' });
  assert.deepStrictEqual(ultra.parseCommand('  /ULTRA on '), { action: 'on' });
  assert.deepStrictEqual(ultra.parseCommand('ultra off'), { action: 'off' });
  assert.deepStrictEqual(ultra.parseCommand('[Devuser]: /ultra status'), { action: 'status' });
  assert.deepStrictEqual(ultra.parseCommand('[PLAN MODE — read the section]\n\n/ultra'), { action: 'toggle' });
  for (const text of ['ultra', 'please /ultra', 'ultra on please', 'what is /ultra on', '/ultrasound', '']) {
    assert.strictEqual(ultra.parseCommand(text), null, text);
  }
});

test('the switch is stored per chat', () => {
  const sessions = fakeSessions();
  assert.strictEqual(ultra.isOn(sessions, 'a'), false);
  ultra.set(sessions, 'a', true);
  assert.strictEqual(ultra.isOn(sessions, 'a'), true);
  assert.strictEqual(ultra.isOn(sessions, 'b'), false);
  ultra.set(sessions, 'a', false);
  assert.strictEqual(ultra.isOn(sessions, 'a'), false);
});

test('typing the command switches the mode without a model call and streams the reply', () => {
  const agent = fakeAgent();
  const seen = [];
  const on = agent._handleUltraCommand('chat1', { content: '/ultra', onTextDelta: t => seen.push(t) });
  assert.strictEqual(on.ultraMode, true);
  assert.strictEqual(on.command, 'ultra');
  assert.match(on.text, /Ultra mode is on/);
  assert.deepStrictEqual(seen, [on.text]);
  assert.strictEqual(ultra.isOn(agent.sessions, 'chat1'), true);
  assert.strictEqual(agent._handleUltraCommand('chat1', { content: 'ultra status' }).ultraMode, true);
  assert.strictEqual(agent._handleUltraCommand('chat1', { content: '/ultra' }).ultraMode, false);
  assert.strictEqual(agent._handleUltraCommand('chat1', { content: 'fix the bug' }), null);
  assert.strictEqual(agent._handleUltraCommand('chat1', { content: '/ultra', trigger: 'task_complete' }), null);
});

test('a non-operator cannot switch it on and never gets the instructions', () => {
  const agent = fakeAgent({ member: true });
  const reply = agent._handleUltraCommand('chat2', { content: '/ultra on' });
  assert.strictEqual(reply.ultraMode, false);
  assert.match(reply.text, /only available to the operator/);
  assert.strictEqual(ultra.isOn(agent.sessions, 'chat2'), false);
  ultra.set(agent.sessions, 'chat2', true);
  assert.strictEqual(agent._withUltraSection('BASE', 'chat2', {}), 'BASE');
});

test('the instructions are appended only while the mode is on', () => {
  const agent = fakeAgent();
  assert.strictEqual(agent._withUltraSection('BASE', 'chat3', {}), 'BASE');
  ultra.set(agent.sessions, 'chat3', true);
  const out = agent._withUltraSection('BASE', 'chat3', {});
  assert.ok(out.startsWith('BASE\n\n## Ultra Mode\n'));
  assert.match(out, /same `join` name/);
  assert.match(out, /One review round only/);
  assert.doesNotMatch(out, /Spore Code session/);
  assert.strictEqual(agent._withUltraSection(out, 'chat3', {}), out, 'not added twice');
  assert.match(agent._withUltraSection('BASE', 'chat3', { platform: 'cli' }), /Spore Code session/);
  // read-only plan mode and scoped app sessions without the tool are left alone
  assert.strictEqual(agent._withUltraSection('BASE', 'chat3', { platform: 'cli', projectContext: { mode: 'plan' } }), 'BASE');
  assert.strictEqual(agent._withUltraSection('BASE', 'chat3', { allowedTools: ['graph_query'] }), 'BASE');
  // the worker limit caps the suggested split
  agent.config.maxSubagentChildren = 3;
  assert.match(agent._withUltraSection('BASE', 'chat3', {}), /2 to 3 pieces/);
});
