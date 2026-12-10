'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { GraphContext } = require('../../src/graph/context');
const { GraphRegistry } = require('../../src/graph/multi');
const { WORKING_METHOD_RULES, ensureWorkingMethod } = require('../../src/graph/working-method');

function quietLog() {
  return { info() {}, warn() {}, error() {}, debug() {} };
}

function makeGraph(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spore-working-method-'));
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

function rulesOf(db) {
  return db.prepare(
    "SELECT t.content FROM attributes t JOIN aspects a ON a.id = t.aspect_id WHERE a.node_id = 'spore' AND a.name = 'working_method' ORDER BY t.id"
  ).all().map(r => r.content);
}

test('a new graph is seeded with the working method', (t) => {
  const graph = makeGraph(t);
  assert.equal(rulesOf(graph.db).length, WORKING_METHOD_RULES.length);
});

test('the working method is rendered in the Rules section, once', (t) => {
  const graph = makeGraph(t);
  const rules = graph._buildRulesSection();
  assert.match(rules, /### How You Work/);
  assert.match(rules, /Answer first\./);
  assert.match(rules, /re-test the exact behavior that was broken/);
  // "Never ..." bullets must not be repeated under the operator-rules block.
  assert.equal(rules.split('Never promise to report back').length - 1, 1);
  // And it is not echoed again as learned self-knowledge.
  const self = graph._buildSelfKnowledgeSection() || '';
  assert.equal(self.includes('Answer first.'), false);
});

test('seeding never overwrites an operator edit', (t) => {
  const graph = makeGraph(t);
  const db = graph.db;
  const aspectId = db.prepare("SELECT id FROM aspects WHERE node_id = 'spore' AND name = 'working_method'").get().id;
  db.prepare('DELETE FROM attributes WHERE aspect_id = ?').run(aspectId);
  db.prepare("INSERT INTO attributes (aspect_id, content, importance) VALUES (?, 'Operator rule: reply in haiku.', 10)").run(aspectId);

  assert.equal(ensureWorkingMethod(db, 'spore', quietLog()), 0);
  assert.deepEqual(rulesOf(db), ['Operator rule: reply in haiku.']);

  // A graph that predates the aspect gets it added.
  db.prepare('DELETE FROM attributes WHERE aspect_id = ?').run(aspectId);
  db.prepare('DELETE FROM aspects WHERE id = ?').run(aspectId);
  assert.equal(ensureWorkingMethod(db, 'spore', quietLog()), WORKING_METHOD_RULES.length);
  assert.equal(rulesOf(db).length, WORKING_METHOD_RULES.length);
});

test('a graph seeded by an older version gets only the newer rules, once', (t) => {
  const graph = makeGraph(t);
  const db = graph.db;
  const { SEED_VERSION } = require('../../src/graph/working-method');
  const newer = WORKING_METHOD_RULES.filter(([, , since = 1]) => since > 1);
  assert.ok(newer.length >= 1);
  const aspectId = db.prepare("SELECT id FROM aspects WHERE node_id = 'spore' AND name = 'working_method'").get().id;

  // Rewind to what version 1 left behind, with one rule the operator removed.
  for (const [, text] of newer) db.prepare('DELETE FROM attributes WHERE aspect_id = ? AND content = ?').run(aspectId, text);
  db.prepare("DELETE FROM attributes WHERE aspect_id = ? AND content LIKE 'Answer first.%'").run(aspectId);
  db.prepare("UPDATE aspects SET extracted_with = 'seed' WHERE id = ?").run(aspectId);

  assert.equal(ensureWorkingMethod(db, 'spore', quietLog()), newer.length);
  const after = rulesOf(db);
  for (const [, text] of newer) assert.ok(after.includes(text));
  assert.equal(after.some(r => r.startsWith('Answer first.')), false, 'a rule the operator removed must not come back');
  assert.equal(db.prepare('SELECT extracted_with FROM aspects WHERE id = ?').get(aspectId).extracted_with, `seed:v${SEED_VERSION}`);
  assert.equal(ensureWorkingMethod(db, 'spore', quietLog()), 0);
});
