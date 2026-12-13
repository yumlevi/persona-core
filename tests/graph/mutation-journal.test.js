'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

function requireSrc(relPath) {
  const candidates = [
    path.resolve(__dirname, '../../src', relPath),
    path.resolve(__dirname, '../..', relPath),
  ];
  for (const candidate of candidates) {
    try {
      require.resolve(candidate);
    } catch {
      continue;
    }
    return require(candidate);
  }
  throw new Error(`Could not resolve ${relPath}`);
}

const { GraphRegistry } = requireSrc('graph/multi');
const {
  SCHEMA_VERSION,
  META_TABLE,
  EXCLUDED_NODE_IDS,
  ensureMutationJournal,
  listMutations,
  rollbackMutation,
  pruneMutations,
} = requireSrc('graph/mutation-journal');

function quietLog() {
  return { info() {}, warn() {}, error() {}, debug() {} };
}

function makeDb(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spore-journal-'));
  const registry = new GraphRegistry(dir, { agentId: 'spore', displayName: 'Spore' }, quietLog());
  registry.init();
  const db = new DatabaseSync(registry.getActiveDbPath());
  assert.equal(ensureMutationJournal(db), true);
  db.exec('DELETE FROM memory_mutations');
  t.after(() => {
    try { db.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return db;
}

function addFact(db, nodeId, aspect, content, writer = 'learner') {
  if (!db.prepare('SELECT 1 FROM nodes WHERE id = ?').get(nodeId)) {
    db.prepare("INSERT INTO nodes (id, label, type, description, extracted_with) VALUES (?, ?, 'concept', '', ?)").run(nodeId, nodeId, writer);
  }
  let asp = db.prepare('SELECT id FROM aspects WHERE node_id = ? AND name = ?').get(nodeId, aspect);
  if (!asp) {
    const r = db.prepare('INSERT INTO aspects (node_id, name, weight, extracted_with) VALUES (?, ?, 5, ?)').run(nodeId, aspect, writer);
    asp = { id: Number(r.lastInsertRowid) };
    // A trigger insert must not leak into last_insert_rowid: writers rely on it.
    assert.equal(db.prepare('SELECT last_insert_rowid() AS id').get().id, asp.id);
  }
  const r = db.prepare('INSERT INTO attributes (aspect_id, content, importance, extracted_with) VALUES (?, ?, 7, ?)').run(asp.id, content, writer);
  return Number(r.lastInsertRowid);
}

test('every writer is journalled with before and after values', (t) => {
  const db = makeDb(t);
  const attrId = addFact(db, 'ha-mcp', 'requirements', 'Requires Home Assistant 2026.12 or newer');
  db.prepare("UPDATE attributes SET content = ?, extracted_with = 'spore-tool' WHERE id = ?").run('Stable v9.3.0 needs Home Assistant 2026.11', attrId);

  const log = listMutations(db, { nodeId: 'ha-mcp' });
  assert.deepEqual(log.map(m => `${m.table}:${m.op}`), ['attributes:update', 'attributes:insert', 'aspects:insert', 'nodes:insert']);
  const update = log[0];
  assert.equal(update.before.content, 'Requires Home Assistant 2026.12 or newer');
  assert.equal(update.after.content, 'Stable v9.3.0 needs Home Assistant 2026.11');
  assert.equal(update.aspect, 'requirements');
  assert.equal(update.writer, 'spore-tool');
  assert.equal(log[1].writer, 'learner');
  assert.equal(listMutations(db, { text: '2026.12' }).length, 2);
});

test('bookkeeping columns do not flood the journal', (t) => {
  const db = makeDb(t);
  addFact(db, 'noise', 'facts', 'a fact');
  const before = listMutations(db, { limit: 200 }).length;
  db.prepare("UPDATE nodes SET mentions = mentions + 1, updated = CURRENT_TIMESTAMP, session_count = 3 WHERE id = 'noise'").run();
  db.prepare("UPDATE attributes SET updated_at = CURRENT_TIMESTAMP WHERE content = 'a fact'").run();
  assert.equal(listMutations(db, { limit: 200 }).length, before);
});

test('rollback restores the previous value and refuses when the row moved on', (t) => {
  const db = makeDb(t);
  const attrId = addFact(db, 'ha-mcp', 'requirements', 'needs 2026.11');
  db.prepare('UPDATE attributes SET content = ? WHERE id = ?').run('needs 2026.12', attrId);
  const wrongUpdate = listMutations(db, { nodeId: 'ha-mcp', op: 'update' })[0];

  // A later edit: undoing the older one would overwrite it.
  db.prepare('UPDATE attributes SET content = ? WHERE id = ?').run('needs 2026.12 (dev build only)', attrId);
  const refused = rollbackMutation(db, wrongUpdate.id, { reason: 'wrong' });
  assert.equal(refused.ok, false);
  assert.match(refused.error, /has changed since this update/);
  assert.equal(db.prepare('SELECT content FROM attributes WHERE id = ?').get(attrId).content, 'needs 2026.12 (dev build only)');

  // Undo newest first, then the older one goes through.
  const latest = listMutations(db, { nodeId: 'ha-mcp', op: 'update' })[0];
  assert.equal(rollbackMutation(db, latest.id, { reason: 'undo edit' }).ok, true);
  const ok = rollbackMutation(db, wrongUpdate.id, { reason: 'claim came from the dev branch docs' });
  assert.equal(ok.ok, true);
  assert.equal(db.prepare('SELECT content FROM attributes WHERE id = ?').get(attrId).content, 'needs 2026.11');

  const again = rollbackMutation(db, wrongUpdate.id);
  assert.match(again.error, /already rolled back/);
  const undoEntry = listMutations(db, { nodeId: 'ha-mcp' })[0];
  assert.equal(undoEntry.writer, 'rollback');
  assert.equal(undoEntry.rollbackOf, wrongUpdate.id);
  assert.equal(undoEntry.reason, 'claim came from the dev branch docs');
});

test('rollback of an insert removes the fact; rollback of a delete brings it back', (t) => {
  const db = makeDb(t);
  const attrId = addFact(db, 'ha-mcp', 'requirements', 'a wrong fact');
  const insert = listMutations(db, { table: 'attributes', op: 'insert' })[0];
  assert.equal(rollbackMutation(db, insert.id, { reason: 'wrong' }).ok, true);
  assert.equal(db.prepare('SELECT 1 FROM attributes WHERE id = ?').get(attrId), undefined);

  const keptId = addFact(db, 'ha-mcp', 'requirements', 'a fact deleted by mistake');
  db.prepare('DELETE FROM attributes WHERE id = ?').run(keptId);
  const del = listMutations(db, { table: 'attributes', op: 'delete' })[0];
  assert.equal(del.before.content, 'a fact deleted by mistake');
  assert.equal(del.aspect, 'requirements');
  assert.equal(rollbackMutation(db, del.id, { reason: 'deleted by mistake' }).ok, true);
  assert.equal(db.prepare('SELECT content FROM attributes WHERE id = ?').get(keptId).content, 'a fact deleted by mistake');
});

test('installing twice is harmless and pruning keeps recent entries', (t) => {
  const db = makeDb(t);
  assert.equal(ensureMutationJournal(db), true);
  addFact(db, 'n', 'a', 'one');
  assert.equal(listMutations(db, { nodeId: 'n', table: 'attributes' }).length, 1);
  assert.equal(pruneMutations(db, { keepRows: 1, maxAgeDays: 1 }), 0);
  db.prepare('UPDATE memory_mutations SET at = at - 400 * 86400000').run();
  assert.ok(pruneMutations(db, { keepRows: 1, maxAgeDays: 1 }) >= 1);
  assert.equal(listMutations(db, { limit: 200 }).length, 1);
});

test('excludes internal log nodes (spore-token-log, spore-activity-log) from all triggers', (t) => {
  const db = makeDb(t);
  assert.deepEqual(EXCLUDED_NODE_IDS, ['spore-token-log', 'spore-activity-log']);

  for (const logId of EXCLUDED_NODE_IDS) {
    // Insert, update, delete across nodes, aspects, attributes, and edges
    db.prepare("INSERT INTO nodes (id, label, type, description) VALUES (?, ?, 'log', 'log node')").run(logId, logId);
    db.prepare("UPDATE nodes SET description = 'updated' WHERE id = ?").run(logId);
    const aspId = Number(db.prepare("INSERT INTO aspects (node_id, name, weight) VALUES (?, 'daily', 5)").run(logId).lastInsertRowid);
    db.prepare('UPDATE aspects SET weight = 6 WHERE id = ?').run(aspId);
    const attrId = Number(db.prepare("INSERT INTO attributes (aspect_id, content, importance, source) VALUES (?, '{\"input\":10}', 5, '2026-12-13')").run(aspId).lastInsertRowid);
    db.prepare("UPDATE attributes SET content = '{\"input\":20}' WHERE id = ?").run(attrId);
    db.prepare("INSERT INTO nodes (id, label, type, description) VALUES ('peer-node', 'Peer', 'concept', '') ON CONFLICT(id) DO NOTHING").run();
    const edgeId = Number(db.prepare("INSERT INTO edges (source, target, type) VALUES (?, 'peer-node', 'relates')").run(logId).lastInsertRowid);
    db.prepare('DELETE FROM edges WHERE id = ?').run(edgeId);
    db.prepare('DELETE FROM attributes WHERE id = ?').run(attrId);
    db.prepare('DELETE FROM aspects WHERE id = ?').run(aspId);
    db.prepare('DELETE FROM nodes WHERE id = ?').run(logId);

    assert.equal(listMutations(db, { nodeId: logId, limit: 200 }).length, 0);
  }

  // Normal nodes are still journalled
  addFact(db, 'regular-node', 'facts', 'still recorded');
  assert.equal(listMutations(db, { nodeId: 'regular-node', limit: 200 }).length, 3);
});

test('upgrades existing v1 triggers in place on boot and prunes historical log-node rows', (t) => {
  const db = makeDb(t);

  // Simulate a v1 database: no meta table, un-filtered triggers that record log nodes
  db.exec(`DROP TABLE IF EXISTS ${META_TABLE}`);
  db.exec(`
    DROP TRIGGER IF EXISTS mmj_asp_ins;
    CREATE TRIGGER mmj_asp_ins AFTER INSERT ON aspects
    BEGIN
      INSERT INTO memory_mutations (at, tbl, op, row_id, node_id, aspect, before, after, writer)
      VALUES (CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER), 'aspects', 'insert', CAST(NEW.id AS TEXT), NEW.node_id, NEW.name, NULL, json_object('node_id', NEW.node_id, 'name', NEW.name), NULL);
    END;
  `);

  db.prepare("INSERT INTO nodes (id, label, type, description) VALUES ('spore-token-log', 'Token Log', 'log', '')").run();
  // Under v1 trigger, inserting an aspect on spore-token-log writes a journal row
  db.prepare("INSERT INTO aspects (node_id, name, weight) VALUES ('spore-token-log', 'daily', 5)").run();
  assert.equal(listMutations(db, { nodeId: 'spore-token-log' }).length, 1);

  // Boot runs ensureMutationJournal -> upgrades triggers to SCHEMA_VERSION
  assert.equal(ensureMutationJournal(db), true);
  const ver = db.prepare(`SELECT value FROM ${META_TABLE} WHERE key = 'schema_version'`).get();
  assert.equal(Number(ver.value), SCHEMA_VERSION);

  // New writes to spore-token-log are no longer journalled
  db.prepare("INSERT INTO aspects (node_id, name, weight) VALUES ('spore-token-log', 'daily', 5)").run();
  assert.equal(listMutations(db, { nodeId: 'spore-token-log' }).length, 1);

  // Normal memory mutation is preserved when pruning cleans historical log-node rows
  addFact(db, 'keep-me', 'facts', 'important fact');
  const pruned = pruneMutations(db);
  assert.equal(pruned, 1);
  assert.equal(listMutations(db, { nodeId: 'spore-token-log' }).length, 0);
  assert.equal(listMutations(db, { nodeId: 'keep-me' }).length, 3);
});
