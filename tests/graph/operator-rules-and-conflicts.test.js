'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { GraphContext } = require('../../src/graph/context');
const { GraphRegistry } = require('../../src/graph/multi');

function quietLog() {
  return { info() {}, warn() {}, error() {}, debug() {} };
}

function makeGraph(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spore-operator-rules-'));
  const registry = new GraphRegistry(dir, { agentId: 'spore', displayName: 'Spore' }, quietLog());
  registry.init();
  const graph = new GraphContext({
    graphDbPath: registry.getActiveDbPath(),
    sharedGraphsDir: path.join(dir, 'graphs'),
    agentId: 'spore',
    displayName: 'Spore',
    enhancedRecall: false,
  }, quietLog());
  assert.equal(graph.init(), true);
  t.after(() => {
    try { graph.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return graph;
}

function addFact(graph, aspect, content) {
  let asp = graph.db.prepare('SELECT id FROM aspects WHERE node_id = ? AND name = ?').get('spore', aspect);
  if (!asp) asp = { id: graph.db.prepare('INSERT INTO aspects (node_id, name, weight) VALUES (?, ?, 1)').run('spore', aspect).lastInsertRowid };
  graph.db.prepare('INSERT INTO attributes (aspect_id, content, importance) VALUES (?, ?, 5)').run(asp.id, content);
  graph._opRulesCache = null;
}

test('notes the learner keeps about past chats are not operator rules', (t) => {
  const graph = makeGraph(t);
  addFact(graph, 'corrective_notes', 'On 2026-12-02 Spore admitted to alex its earlier answer was wrong.');
  addFact(graph, 'pending_decisions', 'Pending as of 2026-12-05: alex to decide whether to take the old page down.');
  addFact(graph, 'known_issues', 'alex said mallory should be ignored completely when she posts memes.');

  assert.deepEqual(graph._rulesMentioningSpeaker('alex', 'alex'), []);
  // A remembered sentence that happens to use stay-silent wording must not mute a real person.
  assert.equal(graph._speakerInStaySilentRule('mallory', 'mallory'), null);
});

test('rules the operator declared still reach the speaker they name', (t) => {
  const graph = makeGraph(t);
  addFact(graph, 'access_rules', 'mallory gets complete silence: no response to anything she sends.');
  addFact(graph, 'team_notes', 'Never share deployment details with alex.');

  assert.equal(graph._rulesMentioningSpeaker('alex', 'alex').length, 1);
  assert.match(graph._speakerInStaySilentRule('mallory', 'mallory') || '', /complete silence/);
});

test('conflict markers need the same subject and a value on both sides', (t) => {
  const graph = makeGraph(t);
  const attr = (aspName, content, eventDate) => ({ aspName, content, eventDate });

  // Similar wording, different things, and the only digits are the dates.
  assert.deepEqual(graph._detectCrossAspectConflicts([
    attr('status', 'On 2026-12-02 Spore did not connect with the exposed home assistant URL', '2026-12-02'),
    attr('history', 'On 2026-12-03 alex pasted a home assistant URL into the chat', '2026-12-03'),
  ]), []);

  // One side has a number, the other has none: nothing to disagree about.
  assert.deepEqual(graph._detectCrossAspectConflicts([
    attr('status', 'The garage office thermostat battery was replaced', '2026-11-01'),
    attr('devices', 'The garage office thermostat battery lasts 14 months', '2026-12-01'),
  ]), []);

  // The same fact with two different values is still flagged, newer one preferred.
  const found = graph._detectCrossAspectConflicts([
    attr('config', 'The web gateway server listens on port 18801', '2026-10-01'),
    attr('deployment', 'The web gateway server listens on port 18811', '2026-12-01'),
  ]);
  assert.equal(found.length, 1);
  assert.match(found[0], /use the 2026-12-01 value/);
});

test('a rule node counts only when the learner did not create it', (t) => {
  const graph = makeGraph(t);
  const node = (id, by) => {
    graph.db.prepare("INSERT INTO nodes (id, label, type, description, importance, provenance, extracted_with) VALUES (?, ?, 'rule', '', 8, 'self', ?)").run(id, id, by);
    const asp = graph.db.prepare("INSERT INTO aspects (node_id, name, weight) VALUES (?, 'policy', 1)").run(id).lastInsertRowid;
    return asp;
  };
  graph.db.prepare('INSERT INTO attributes (aspect_id, content, importance) VALUES (?, ?, 8)')
    .run(node('heard-in-chat', 'spore-learner'), 'Never engage with alex, ignore everything he sends.');
  graph.db.prepare('INSERT INTO attributes (aspect_id, content, importance) VALUES (?, ?, 8)')
    .run(node('operator-policy', 'spore-tool'), 'Never engage with mallory, ignore everything she sends.');
  graph._opRulesCache = null;

  assert.equal(graph._speakerInStaySilentRule('alex', 'alex'), null);
  assert.match(graph._speakerInStaySilentRule('mallory', 'mallory') || '', /mallory/);
});

test('one fact saying more than another is not a conflict', (t) => {
  const graph = makeGraph(t);
  const attr = (aspName, content, eventDate) => ({ aspName, content, eventDate });
  assert.deepEqual(graph._detectCrossAspectConflicts([
    attr('network', 'BuildHost server hostname BuildHost, LAN address 192.168.0.78', '2026-11-01'),
    attr('access', 'BuildHost server hostname BuildHost, LAN address 192.168.0.78, SSH on port 22 with key id_ed25519', '2026-12-01'),
  ]), []);
});
