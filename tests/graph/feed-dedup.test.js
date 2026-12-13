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
const feed = requireSrc('graph/feed');
const { ensureMutationJournal, listMutations } = requireSrc('graph/mutation-journal');

function quietLog() {
  return { info() {}, warn() {}, error() {}, debug() {} };
}

function setupFeedDb(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spore-feed-dedup-'));
  const registry = new GraphRegistry(dir, { agentId: 'spore', displayName: 'Spore' }, quietLog());
  registry.init();
  const dbPath = registry.getActiveDbPath();

  const prevGraphDbPath = process.env.GRAPH_DB_PATH;
  const prevPersonaDir = process.env.PERSONA_DATA_DIR;
  const prevSporeDir = process.env.SPORE_DATA_DIR;

  feed._closeDb();
  process.env.GRAPH_DB_PATH = dbPath;
  process.env.PERSONA_DATA_DIR = dir;
  delete process.env.SPORE_DATA_DIR;

  const db = new DatabaseSync(dbPath);
  ensureMutationJournal(db);
  db.exec('DELETE FROM memory_mutations');

  t.after(() => {
    feed._closeDb();
    try { db.close(); } catch {}
    if (prevGraphDbPath === undefined) delete process.env.GRAPH_DB_PATH;
    else process.env.GRAPH_DB_PATH = prevGraphDbPath;
    if (prevPersonaDir === undefined) delete process.env.PERSONA_DATA_DIR;
    else process.env.PERSONA_DATA_DIR = prevPersonaDir;
    if (prevSporeDir === undefined) delete process.env.SPORE_DATA_DIR;
    else process.env.SPORE_DATA_DIR = prevSporeDir;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  return { db, dbPath };
}

test('repeated logTokens and readTokenSummary calls create only a single daily aspect', (t) => {
  const { db } = setupFeedDb(t);

  for (let i = 0; i < 10; i++) {
    feed.logTokens({
      channelName: 'dm',
      trigger: 'message',
      usage: { input_tokens: 100, output_tokens: 50 },
      iterations: 1,
      model: 'claude-sonnet-4-6',
      source: 'test',
    });
    const summary = feed.readTokenSummary();
    assert.ok(summary);
  }

  const aspects = db.prepare(
    "SELECT id, node_id, name FROM aspects WHERE node_id = 'spore-token-log' AND name = 'daily'"
  ).all();
  assert.equal(aspects.length, 1);

  const summary = feed.readTokenSummary();
  assert.equal(summary.today.input, 1000);
  assert.equal(summary.today.output, 500);
  assert.equal(summary.today.calls, 10);

  // Also verify zero journal entries were created for spore-token-log
  assert.equal(listMutations(db, { nodeId: 'spore-token-log', limit: 200 }).length, 0);
});

test('repeated feed.write and feed.log calls create only a single entries aspect', (t) => {
  const { db } = setupFeedDb(t);

  for (let i = 0; i < 10; i++) {
    feed.write(`event ${i}`);
    feed.log({
      channelName: 'general',
      userName: 'alice',
      userMessage: `hello ${i}`,
      myResponse: `hi ${i}`,
    });
  }

  const aspects = db.prepare(
    "SELECT id, node_id, name FROM aspects WHERE node_id = 'spore-activity-log' AND name = 'entries'"
  ).all();
  assert.equal(aspects.length, 1);

  const entries = feed.readActivityLog(50);
  assert.equal(entries.length, 20);

  // Also verify zero journal entries were created for spore-activity-log
  assert.equal(listMutations(db, { nodeId: 'spore-activity-log', limit: 200 }).length, 0);
});

test('existing duplicate aspects in a pre-fix DB are reused stably (lowest id) without adding more', (t) => {
  const { db } = setupFeedDb(t);

  // Pre-seed duplicate aspects as produced by the old INSERT OR IGNORE bug
  db.prepare("INSERT OR IGNORE INTO nodes (id, label, type, description) VALUES ('spore-token-log', 'Persona Token Log', 'log', '')").run();
  const firstId = Number(db.prepare("INSERT INTO aspects (node_id, name, weight) VALUES ('spore-token-log', 'daily', 5)").run().lastInsertRowid);
  db.prepare("INSERT INTO aspects (node_id, name, weight) VALUES ('spore-token-log', 'daily', 5)").run();
  db.prepare("INSERT INTO aspects (node_id, name, weight) VALUES ('spore-token-log', 'daily', 5)").run();

  const beforeCount = db.prepare("SELECT COUNT(*) AS c FROM aspects WHERE node_id = 'spore-token-log' AND name = 'daily'").get().c;
  assert.equal(beforeCount, 3);

  feed.logTokens({
    channelName: 'dm',
    usage: { input_tokens: 250, output_tokens: 75 },
    model: 'claude-sonnet-4-6',
  });
  feed.readTokenSummary();

  const afterCount = db.prepare("SELECT COUNT(*) AS c FROM aspects WHERE node_id = 'spore-token-log' AND name = 'daily'").get().c;
  assert.equal(afterCount, 3);

  // Attribute was written onto the canonical (lowest-id) aspect
  const attrRow = db.prepare('SELECT aspect_id FROM attributes WHERE aspect_id = ?').get(firstId);
  assert.equal(attrRow.aspect_id, firstId);
});
