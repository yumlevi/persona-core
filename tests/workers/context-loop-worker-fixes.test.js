'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');

function loadAppModule(relPath) {
  try {
    return require(`../../src/${relPath}`);
  } catch (err) {
    if (err && err.code === 'MODULE_NOT_FOUND') return require(`../../${relPath}`);
    throw err;
  }
}

const { Learner } = loadAppModule('workers/learner');
const { ChannelDistiller } = loadAppModule('workers/channel-distiller');
const { GraphContext } = loadAppModule('graph/context');

const quietLog = () => ({ info() {}, warn() {}, error() {}, debug() {} });

function createGraphDb({ includeOldEpisodeId = true } = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE nodes (
      id TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      type TEXT NOT NULL,
      description TEXT,
      importance INTEGER DEFAULT 5,
      mentions INTEGER DEFAULT 1,
      session_count INTEGER DEFAULT 0,
      provenance TEXT,
      extracted_with TEXT,
      extracted_at DATETIME,
      created DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated DATETIME DEFAULT CURRENT_TIMESTAMP,
      extra TEXT DEFAULT '{}'
    );
    CREATE TABLE aliases (
      node_id TEXT REFERENCES nodes(id) ON DELETE CASCADE,
      alias TEXT NOT NULL,
      PRIMARY KEY (node_id, alias)
    );
    CREATE TABLE aspects (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      node_id TEXT REFERENCES nodes(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      weight INTEGER DEFAULT 5,
      extracted_with TEXT
    );
    CREATE TABLE attributes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      aspect_id INTEGER REFERENCES aspects(id) ON DELETE CASCADE,
      content TEXT NOT NULL,
      importance INTEGER DEFAULT 5,
      event_date TEXT,
      document_date TEXT,
      source_excerpt TEXT,
      source TEXT,
      extracted_with TEXT,
      source_episode_id INTEGER,
      created DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE edges (
      source TEXT NOT NULL,
      target TEXT NOT NULL,
      type TEXT NOT NULL,
      weight REAL DEFAULT 1,
      extracted_with TEXT,
      confidence TEXT DEFAULT 'extracted'
    );
    CREATE TABLE gaps (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      node_id TEXT NOT NULL,
      content TEXT NOT NULL,
      status TEXT DEFAULT 'open',
      source TEXT
    );
    CREATE TABLE episodes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT,
      turn_idx INTEGER DEFAULT 0,
      content TEXT NOT NULL,
      observed_at TEXT,
      user_id TEXT,
      user_name TEXT
    );
    CREATE VIRTUAL TABLE episodes_fts USING fts5(content);
    CREATE VIRTUAL TABLE attr_fts USING fts5(content);
    CREATE TABLE attribute_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      attribute_id INTEGER REFERENCES attributes(id) ON DELETE CASCADE,
      old_content TEXT NOT NULL,
      new_content TEXT NOT NULL,
      changed_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      source_episode_id INTEGER REFERENCES episodes(id)${includeOldEpisodeId ? ',\n      old_episode_id INTEGER' : ''}
    );
    CREATE TABLE learner_processed (
      content_hash TEXT PRIMARY KEY,
      episode_id INTEGER,
      processed_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);
  return db;
}

test('Learner._buildGraphSummary reads from the active target DB for scoped graphs', async () => {
  const defaultDb = createGraphDb();
  const scopedDb = createGraphDb();

  defaultDb.prepare(
    "INSERT INTO nodes (id, label, type, description, importance) VALUES ('default-only-node', 'Default Only', 'concept', 'Lives only in default graph', 8)"
  ).run();
  scopedDb.prepare(
    "INSERT INTO nodes (id, label, type, description, importance) VALUES ('scoped-project-node', 'Scoped Project', 'project', 'Lives only in scoped graph', 9)"
  ).run();

  let capturedSystem = '';
  const fakeClient = {
    messages: {
      async create(params) {
        capturedSystem = Array.isArray(params.system)
          ? params.system.map(b => b.text || '').join('\n')
          : String(params.system || '');
        return {
          content: [{ type: 'text', text: '{"entities":[],"aspects":[],"updates":[],"edges":[],"gaps":[]}' }],
          usage: { input_tokens: 10, output_tokens: 5 },
        };
      },
    },
  };

  const learner = new Learner({ agentId: 'spore', model: 'claude-sonnet-4-6', sharedGraphsDir: '/tmp/nonexistent-shared-graphs' }, quietLog(), fakeClient);
  learner.db = defaultDb;
  learner.getGraphDb = (slug) => (slug === 'project-alpha' ? scopedDb : null);

  // Direct call with explicit targetDb
  const scopedSummary = learner._buildGraphSummary(scopedDb);
  assert.match(scopedSummary, /scoped-project-node/);
  assert.doesNotMatch(scopedSummary, /default-only-node/);

  // Default fallback still uses this.db
  const defaultSummary = learner._buildGraphSummary();
  assert.match(defaultSummary, /default-only-node/);
  assert.doesNotMatch(defaultSummary, /scoped-project-node/);

  // End-to-end extraction with memoryEnvelope queries the scoped target DB
  await learner.extractAndLearn(
    'We updated the deployment script for project alpha today.',
    'Got it, noted the deployment script change for project alpha.',
    {
      platform: 'cli',
      userId: 'alex',
      userName: 'Alex',
      channelName: 'cli',
      memoryEnvelope: {
        primarySlug: 'project-alpha',
        writeScopes: { defaultSlug: 'project-alpha', personalSlug: 'default', projectSlug: 'project-alpha' },
      },
    }
  );

  assert.match(capturedSystem, /scoped-project-node/);
  assert.doesNotMatch(capturedSystem, /default-only-node/);

  defaultDb.close();
  scopedDb.close();
});

test('Learner._recordAttributeHistory writes old_episode_id and migrates legacy DBs safely', () => {
  // Legacy DB without old_episode_id column
  const db = createGraphDb({ includeOldEpisodeId: false });
  const learner = new Learner({ agentId: 'spore' }, quietLog(), null);
  learner.db = db;

  const ep1 = learner.storeEpisode('My personal best is 27:12 in the 5k.', 'Noted your 5k PB of 27:12.', { sessionId: 's1' });
  const ep2 = learner.storeEpisode('I beat my record! My new personal best is 25:50.', 'Congrats on 25:50!', { sessionId: 's1' });

  db.prepare(
    "INSERT INTO nodes (id, label, type, description) VALUES ('alex', 'Alex', 'person', 'Runner')"
  ).run();
  const aspId = db.prepare(
    "INSERT INTO aspects (node_id, name, weight, extracted_with) VALUES ('alex', 'running', 7, 'spore-learner')"
  ).run().lastInsertRowid;
  const attrId = db.prepare(
    "INSERT INTO attributes (aspect_id, content, importance, source_episode_id) VALUES (?, '5k personal best is 27:12', 7, ?)"
  ).run(aspId, ep1).lastInsertRowid;

  learner._currentEpisodeId = ep2;
  const wrote = learner._writeToGraph({
    entities: [],
    aspects: [],
    updates: [{
      nodeId: 'alex',
      aspectName: 'running',
      old: '5k personal best is 27:12',
      new: '5k personal best is 25:50',
      eventDate: '2026-12-08',
    }],
    edges: [],
    gaps: [],
  }, { userId: 'alex', userName: 'Alex' });
  learner._currentEpisodeId = null;

  assert.equal(wrote.updates, 1);
  const cols = db.prepare('PRAGMA table_info(attribute_history)').all().map(c => c.name);
  assert.ok(cols.includes('old_episode_id'), 'old_episode_id column should be added on legacy DB');

  const hist = db.prepare('SELECT attribute_id, old_content, new_content, source_episode_id, old_episode_id FROM attribute_history').all();
  assert.equal(hist.length, 1);
  assert.equal(hist[0].attribute_id, attrId);
  assert.equal(hist[0].old_content, '5k personal best is 27:12');
  assert.equal(hist[0].new_content, '5k personal best is 25:50');
  assert.equal(hist[0].source_episode_id, ep2);
  assert.equal(hist[0].old_episode_id, ep1);

  // Also test date-conflict overwrite path inside aspects loop
  // (word overlap 2/4 = 0.50: passes isDuplicate (< 0.6) and triggers _findDateConflict (>= 0.5))
  const ep3 = learner.storeEpisode('Wait, the dentist checkup happened on 2026-12-10 instead.', 'Updated date.', { sessionId: 's1' });
  const attrDateId = db.prepare(
    "INSERT INTO attributes (aspect_id, content, importance, event_date, source_episode_id) VALUES (?, 'Dentist checkup downtown 2026-12-09', 7, '2026-12-09', ?)"
  ).run(aspId, ep1).lastInsertRowid;

  learner._currentEpisodeId = ep3;
  learner._writeToGraph({
    entities: [],
    aspects: [{
      nodeId: 'alex',
      name: 'running',
      attributes: ['Dentist checkup rescheduled 2026-12-10'],
      importance: 7,
      eventDate: '2026-12-10',
    }],
    updates: [],
    edges: [],
    gaps: [],
  }, { userId: 'alex', userName: 'Alex' });
  learner._currentEpisodeId = null;

  const dateHist = db.prepare('SELECT source_episode_id, old_episode_id FROM attribute_history WHERE attribute_id = ?').get(attrDateId);
  assert.ok(dateHist);
  assert.equal(dateHist.source_episode_id, ep3);
  assert.equal(dateHist.old_episode_id, ep1);

  db.close();
});

test('Learner temp -> candidate promotion clears ttl:temp and enters candidate lifecycle', () => {
  const db = createGraphDb();
  const learner = new Learner({ agentId: 'spore' }, quietLog(), null);
  learner.db = db;

  // Insert an existing hard-temp node
  db.prepare(`
    INSERT INTO nodes (id, label, type, description, extra)
    VALUES ('crawl-findings', 'Crawl Findings', 'concept', 'Initial scratch', ?)
  `).run(JSON.stringify({
    ttl: 'temp',
    tempCreated: '2026-12-01T00:00:00.000Z',
    tempSource: 'learner',
  }));

  learner._writeToGraph({
    entities: [{
      id: 'crawl-findings',
      label: 'Crawl Findings',
      type: 'concept',
      description: 'Durable research findings',
      ephemeral: false,
    }],
    aspects: [],
    updates: [],
    edges: [],
    gaps: [],
  }, { userId: 'alex', userName: 'Alex' });

  const row = db.prepare("SELECT extra FROM nodes WHERE id = 'crawl-findings'").get();
  const extra = JSON.parse(row.extra);
  assert.equal(extra.ttl, undefined, 'ttl:temp must be cleared');
  assert.equal(extra.tempCreated, undefined, 'tempCreated must be cleared');
  assert.equal(extra.tempSource, undefined, 'tempSource must be cleared');
  assert.equal(extra.lifecycle, 'candidate', 'lifecycle must become candidate');
  assert.equal(extra.candidateSource, 'learner');
  assert.match(extra.candidateReason, /re-extracted as non-ephemeral/);

  db.close();
});

test('Learner pre-compaction flush scopes dedup hashes and episodes by graph/session', async () => {
  const defaultDb = createGraphDb();
  const scopedA = createGraphDb();
  const scopedB = createGraphDb();

  let llmCalls = 0;
  const fakeClient = {
    messages: {
      async create() {
        llmCalls++;
        return {
          content: [{ type: 'text', text: '{"entities":[],"aspects":[],"updates":[],"edges":[],"gaps":[]}' }],
          usage: { input_tokens: 10, output_tokens: 5 },
        };
      },
    },
  };

  const learner = new Learner({ agentId: 'spore', model: 'claude-sonnet-4-6', sharedGraphsDir: '/tmp/nonexistent-shared-graphs' }, quietLog(), fakeClient);
  learner.db = defaultDb;
  learner.getGraphDb = (slug) => (slug === 'proj-a' ? scopedA : slug === 'proj-b' ? scopedB : null);

  const flushTranscript = 'user: Remember to run npm run build before deploying\nassistant: Noted.';
  const flushAssistant = '[pre-compaction flush — extracting from messages about to be compacted]';

  // Flush for proj-a runs once
  await learner.extractAndLearn(flushTranscript, flushAssistant, {
    channelName: 'compaction',
    sessionId: 'sess-a',
    platform: 'cli',
    userId: 'alex',
    memoryEnvelope: { primarySlug: 'proj-a', writeScopes: { defaultSlug: 'proj-a', personalSlug: 'default' } },
  });
  assert.equal(llmCalls, 1);

  // Exact replay for the same proj-a + sess-a is deduplicated
  const dupRes = await learner.extractAndLearn(flushTranscript, flushAssistant, {
    channelName: 'compaction',
    sessionId: 'sess-a',
    platform: 'cli',
    userId: 'alex',
    memoryEnvelope: { primarySlug: 'proj-a', writeScopes: { defaultSlug: 'proj-a', personalSlug: 'default' } },
  });
  assert.equal(llmCalls, 1);
  assert.equal(dupRes?.skipped, 'empty-batch');

  // Same flush content in a different scoped graph (proj-b) is NOT blocked by proj-a's hash
  await learner.extractAndLearn(flushTranscript, flushAssistant, {
    channelName: 'compaction',
    sessionId: 'sess-b',
    platform: 'cli',
    userId: 'alex',
    memoryEnvelope: { primarySlug: 'proj-b', writeScopes: { defaultSlug: 'proj-b', personalSlug: 'default' } },
  });
  assert.equal(llmCalls, 2);

  // Episodes were recorded in the respective scoped DBs with the real sessionId
  const epA = scopedA.prepare('SELECT session_id FROM episodes').all();
  const epB = scopedB.prepare('SELECT session_id FROM episodes').all();
  assert.equal(epA.length, 1);
  assert.equal(epA[0].session_id, 'sess-a');
  assert.equal(epB.length, 1);
  assert.equal(epB[0].session_id, 'sess-b');

  defaultDb.close();
  scopedA.close();
  scopedB.close();
});

test('ChannelDistiller does not bypass LLM gating for generic tool/library/framework/service nodes', () => {
  const source = createGraphDb();
  const kb = createGraphDb();

  const insert = (id, label, type, aspect, content) => {
    source.prepare(
      "INSERT INTO nodes (id, label, type, description, importance, provenance, extracted_with) VALUES (?, ?, ?, ?, 7, 'self', 'spore-learner')"
    ).run(id, label, type, `${label} description`);
    const asp = source.prepare(
      "INSERT INTO aspects (node_id, name, weight, extracted_with) VALUES (?, ?, 7, 'spore-learner')"
    ).run(id, aspect).lastInsertRowid;
    source.prepare(
      "INSERT INTO attributes (aspect_id, content, importance, source, extracted_with) VALUES (?, ?, 7, 'test', 'spore-learner')"
    ).run(asp, content);
  };

  insert('generic-tool', 'Generic Tool', 'tool', 'notes', 'A one-off mention of a generic tool during chat debugging.');
  insert('generic-lib', 'Generic Lib', 'library', 'notes', 'A library that was briefly mentioned in conversation.');
  insert('generic-fw', 'Generic Framework', 'framework', 'notes', 'A framework casually compared during a brainstorming chat.');
  insert('generic-svc', 'Generic Service', 'service', 'notes', 'A service endpoint mentioned once without reusable steps.');

  // Explicit skill node should still be directly promoted
  source.prepare(
    "INSERT INTO nodes (id, label, type, description, importance, provenance, extracted_with) VALUES ('skill-deploy-check', 'Deploy Check', 'skill', 'Verify deployments safely after rollout.', 7, 'self', 'spore-learner')"
  ).run();
  const addSkillAttr = (name, val) => {
    let asp = source.prepare("SELECT id FROM aspects WHERE node_id = 'skill-deploy-check' AND name = ?").get(name);
    if (!asp) {
      asp = { id: source.prepare("INSERT INTO aspects (node_id, name, weight, extracted_with) VALUES ('skill-deploy-check', ?, 7, 'spore-learner')").run(name).lastInsertRowid };
    }
    source.prepare("INSERT INTO attributes (aspect_id, content, importance, source, extracted_with) VALUES (?, ?, 7, 'test', 'spore-learner')").run(asp.id, val);
  };
  addSkillAttr('commands', 'curl -fsS http://127.0.0.1:8080/healthz verifies the running service responds 200.');
  addSkillAttr('steps', 'Run the health check command after starting the new process.');
  addSkillAttr('steps', 'Inspect startup logs for bind or schema migration errors.');
  addSkillAttr('validation', 'Confirm HTTP 200 status and zero error lines in startup logs.');

  const registry = {
    getGeneralKnowledgeSlug: () => 'spore-knowledge-base',
    get: slug => (slug === 'channel-demo' ? { slug, role: 'channel' } : null),
    refreshStats() {},
  };
  const learner = { getGraphDb: slug => (slug === 'spore-knowledge-base' ? kb : null) };
  const distiller = new ChannelDistiller({}, quietLog(), null, learner, registry);

  const digest = distiller._collectDigest(source, { slug: 'channel-demo', role: 'channel' }, { fullScan: true });
  const promoted = distiller._promoteDigestReusable(digest, 'channel-demo');

  assert.equal(promoted, 1, 'Only explicit skill node should direct-promote without LLM approval');
  assert.equal(kb.prepare("SELECT COUNT(*) AS c FROM nodes WHERE id = 'skill-deploy-check'").get().c, 1);
  for (const id of ['generic-tool', 'generic-lib', 'generic-fw', 'generic-svc']) {
    assert.equal(kb.prepare('SELECT COUNT(*) AS c FROM nodes WHERE id = ?').get(id).c, 0, `${id} must not bypass LLM gating`);
  }

  source.close();
  kb.close();
});

test('ChannelDistiller does not auto-inflate distilled trivia nodes past the High-Signal playbook threshold (>= 5)', () => {
  const kb = createGraphDb();
  const registry = {
    getGeneralKnowledgeSlug: () => 'spore-knowledge-base',
    get: slug => (slug === 'channel-demo' ? { slug, role: 'channel' } : null),
    refreshStats() {},
  };
  const learner = { getGraphDb: slug => (slug === 'spore-knowledge-base' ? kb : null) };
  const distiller = new ChannelDistiller({}, quietLog(), null, learner, registry);

  // LLM-approved single trivia note under a non-playbook aspect ("notes")
  const promoted = distiller._promoteReusable({
    createNodes: [{
      nodeId: 'redis-trivia',
      label: 'Redis',
      type: 'service',
      description: 'In-memory key-value store',
      aspects: [{
        name: 'notes',
        attributes: ['Redis defaults to port 6379 in standard local installations.'],
      }],
    }],
  }, 'channel-demo');

  assert.equal(promoted, 1);

  const aspects = kb.prepare("SELECT name FROM aspects WHERE node_id = 'redis-trivia'").all().map(r => r.name);
  assert.ok(!aspects.includes('summary'), 'must not auto-stamp summary aspect on every distilled note');
  assert.deepEqual(aspects, ['notes'], 'single note should stay under its canonical aspect only');

  // Verify against GraphContext._buildScopedSkillBrief scoring (>= 5 threshold)
  const nodeRow = kb.prepare("SELECT id, label, type, description, importance FROM nodes WHERE id = 'redis-trivia'").get();
  const nodeWithAspects = {
    ...nodeRow,
    aspects: aspects.map(name => ({
      name,
      attributes: kb.prepare(`
        SELECT a.content FROM attributes a
        JOIN aspects asp ON asp.id = a.aspect_id
        WHERE asp.node_id = 'redis-trivia' AND asp.name = ?
      `).all(name),
    })),
  };

  const ctx = Object.create(GraphContext.prototype);
  const playbookSection = ctx._buildScopedSkillBrief([nodeWithAspects], 'redis port');
  assert.equal(playbookSection, null, 'single distilled trivia note must not qualify as a High-Signal Reusable Knowledge playbook');

  // Even a single bare reusable_lessons note (no aspectRaw) scores 3 (< 5), not 5
  const promoted2 = distiller._promoteReusable({
    appendNotes: [{
      targetNodeId: 'sqlite-tip',
      content: 'SQLite WAL mode allows concurrent readers while a writer commits.',
    }],
  }, 'channel-demo');
  assert.equal(promoted2, 1);
  const aspects2 = kb.prepare("SELECT name FROM aspects WHERE node_id = 'sqlite-tip'").all().map(r => r.name);
  assert.deepEqual(aspects2, ['reusable_lessons']);

  const node2 = {
    ...kb.prepare("SELECT id, label, type, description, importance FROM nodes WHERE id = 'sqlite-tip'").get(),
    aspects: aspects2.map(name => ({
      name,
      attributes: kb.prepare(`
        SELECT a.content FROM attributes a
        JOIN aspects asp ON asp.id = a.aspect_id
        WHERE asp.node_id = 'sqlite-tip' AND asp.name = ?
      `).all(name),
    })),
  };
  assert.equal(ctx._buildScopedSkillBrief([node2], 'sqlite wal'), null, 'bare single reusable_lessons note scores 3 (< 5)');

  kb.close();
});
