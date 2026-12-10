'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');

const namer = require('../../src/workers/graph-namer');

function makeDb(labels) {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE nodes (id TEXT PRIMARY KEY, label TEXT, type TEXT, description TEXT, importance REAL DEFAULT 5, mentions INTEGER DEFAULT 1, updated TEXT)');
  const insert = db.prepare('INSERT INTO nodes (id, label, type, description) VALUES (?, ?, ?, ?)');
  insert.run('spore', 'Spore', 'self', 'the agent');
  insert.run('ref-spore-design-project-memory', 'Design memory', 'reference', 'operating reference');
  labels.forEach((label, i) => insert.run('n' + i, label, 'concept', 'about ' + label));
  return db;
}
function makeRegistry(graph) {
  const calls = [];
  return { calls, rename(slug, name, opts) { calls.push(['rename', slug, name, opts]); graph.name = name; graph.nameSource = opts?.source; }, describe(slug, d) { calls.push(['describe', slug, d]); graph.description = d; } };
}
const client = (text, seen = []) => ({ messages: { create: async (params) => { seen.push(params); return { content: [{ type: 'text', text }] }; } } });

test('only an untouched session-made graph is a candidate', () => {
  assert.equal(namer.needsName({ role: 'design-project', name: 'hello', description: 'hello' }), true);
  assert.equal(namer.needsName({ role: 'design-project', name: 'hello', description: 'hello', nameSource: 'user' }), false);
  assert.equal(namer.needsName({ role: 'design-project', name: 'Lumina UI', description: 'hello' }), false);
  assert.equal(namer.needsName({ role: 'custom', name: 'hello', description: 'hello' }), false);
  assert.equal(namer.needsName({ role: 'design-project', name: 'hello', description: 'hello', protected: true }), false);
});

test('reply parsing accepts JSON, fenced JSON and a bare line', () => {
  assert.deepEqual(namer.parseReply('{"name": "Lumina Web Shell", "description": "Redesign of the Spore web UI."}'), { name: 'Lumina Web Shell', description: 'Redesign of the Spore web UI.' });
  assert.equal(namer.parseReply('```json\n{"name": "Prism Optics."}\n```').name, 'Prism Optics');
  assert.equal(namer.parseReply('```json\n{"name": "Broken Json", oops}\n```').name, 'Broken Json');
  assert.equal(namer.parseReply('```\nPlain Title\n```').name, 'Plain Title');
  assert.equal(namer.parseReply('Fluted Glass Study\nbecause...').name, 'Fluted Glass Study');
  assert.ok(namer.cleanName('word '.repeat(30)).length <= 48);
});

test('a graph called hello is renamed from its content, once', async () => {
  const graph = { slug: 'design-project-1', role: 'design-project', name: 'hello', description: 'hello' };
  const registry = makeRegistry(graph);
  const seen = [];
  const db = makeDb(['Fluted prism backdrop', 'Six-stem mark', 'Composer glow', 'Sidebar rail']);
  const result = await namer.nameGraph({ client: client('{"name":"Lumina Design System","description":"Visual direction for the Spore web app."}', seen), model: 'm', graph, db, registry, log: {} });
  assert.equal(result.renamed, true);
  assert.deepEqual(registry.calls[0], ['rename', 'design-project-1', 'Lumina Design System', { source: 'maintenance' }]);
  assert.equal(graph.description, 'Visual direction for the Spore web app.');
  assert.ok(seen[0].messages[0].content.includes('Fluted prism backdrop'));
  assert.ok(!seen[0].messages[0].content.includes('Design memory'), 'seeded reference nodes are not content');
  const again = await namer.nameGraph({ client: client('{"name":"Other"}', seen), model: 'm', graph, db, registry, log: {} });
  assert.equal(again.skipped, 'not-needed');
  assert.equal(seen.length, 1);
});

test('nothing is renamed without content, a model, or a better name', async () => {
  const fresh = () => ({ slug: 's', role: 'design-project', name: 'hello', description: 'hello' });
  let graph = fresh();
  assert.equal((await namer.nameGraph({ client: client('{"name":"X Y"}'), model: 'm', graph, db: makeDb(['one']), registry: makeRegistry(graph), log: {} })).skipped, 'too-little-content');
  graph = fresh();
  assert.equal((await namer.nameGraph({ client: null, model: 'm', graph, db: makeDb(['a', 'b', 'c']), registry: makeRegistry(graph), log: {} })).skipped, 'no-model');
  graph = fresh();
  const registry = makeRegistry(graph);
  assert.equal((await namer.nameGraph({ client: client('{"name":"Hello"}'), model: 'm', graph, db: makeDb(['a', 'b', 'c']), registry, log: {} })).skipped, 'no-better-name');
  assert.equal(registry.calls.length, 0);
});
