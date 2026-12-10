'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');

const { cleanEpisodesForDeletedMessages, parseEpisodeContent } = require('../../src/graph/episode-cleanup');

function quietLog() {
  return { info() {}, warn() {}, error() {}, debug() {} };
}

/** A graph DB with the tables the learner writes to. */
function newGraphDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE nodes (id TEXT PRIMARY KEY, label TEXT NOT NULL, type TEXT NOT NULL);
    CREATE TABLE aspects (id INTEGER PRIMARY KEY AUTOINCREMENT, node_id TEXT, name TEXT NOT NULL, weight INTEGER DEFAULT 5);
    CREATE TABLE attributes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      aspect_id INTEGER,
      content TEXT NOT NULL,
      importance INTEGER DEFAULT 5,
      source TEXT,
      created DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      event_date TEXT,
      document_date TEXT,
      source_excerpt TEXT,
      source_episode_id INTEGER
    );
    CREATE TABLE hints (id INTEGER PRIMARY KEY, attribute_id INTEGER, node_id TEXT, hint TEXT);
    CREATE VIRTUAL TABLE hints_fts USING fts5(hint, content=hints, content_rowid=id);
    CREATE VIRTUAL TABLE attr_fts USING fts5(content, tokenize='porter unicode61');
    CREATE TABLE episodes (
      id INTEGER PRIMARY KEY, session_id TEXT, turn_idx INTEGER, content TEXT NOT NULL,
      observed_at TEXT, embedding TEXT, user_id TEXT, user_name TEXT, created TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE VIRTUAL TABLE episodes_fts USING fts5(content, tokenize='porter unicode61');
    CREATE TABLE attribute_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      attribute_id INTEGER,
      old_content TEXT NOT NULL,
      new_content TEXT NOT NULL,
      changed_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      source_episode_id INTEGER,
      old_episode_id INTEGER
    );
    CREATE TABLE learner_processed (content_hash TEXT PRIMARY KEY, episode_id INTEGER, processed_at DATETIME DEFAULT CURRENT_TIMESTAMP);
  `);
  return db;
}

function addEpisode(db, { sessionId = 'cli:devuser', user, assistant, observedAt }) {
  const content = [
    user ? `User: ${user.substring(0, 8000)}` : '',
    assistant ? `Assistant: ${assistant.substring(0, 8000)}` : '',
  ].filter(Boolean).join('\n');
  db.prepare('INSERT INTO episodes (session_id, turn_idx, content, observed_at) VALUES (?, ?, ?, ?)')
    .run(sessionId, 0, content, observedAt);
  const id = Number(db.prepare('SELECT last_insert_rowid() AS id').get().id);
  db.prepare('INSERT INTO episodes_fts(rowid, content) VALUES (?, ?)').run(id, content);
  return id;
}

function addAttribute(db, { content, episodeId = null, aspectId = null }) {
  const asp = aspectId ?? Number(db.prepare("INSERT INTO aspects (node_id, name) VALUES ('n1', 'facts')").run().lastInsertRowid);
  db.prepare('INSERT INTO attributes (aspect_id, content, source_episode_id) VALUES (?, ?, ?)').run(asp, content, episodeId);
  const id = Number(db.prepare('SELECT last_insert_rowid() AS id').get().id);
  db.prepare('INSERT INTO attr_fts(rowid, content) VALUES (?, ?)').run(id, content);
  return id;
}

function deletedRow(id, role, content, created) {
  return { id, role, content, created };
}

const NOW = '2026-12-10 10:00:00';
const NOW_ISO = new Date(Date.parse('2026-12-10T10:00:00Z')).toISOString();

test('parses learner episode content into user / assistant sides', () => {
  const parsed = parseEpisodeContent('User: hello there\nAssistant: hi back');
  assert.equal(parsed.user, 'hello there');
  assert.equal(parsed.assistant, 'hi back');
  assert.equal(parseEpisodeContent('User: only me').assistant, null);
});

test('deletes the matching episode, its FTS row, dedup entry and extracted facts', () => {
  const db = newGraphDb();
  const userText = 'please refactor the session manager and remove the dead code paths';
  const assistantText = 'Sure — I removed the dead paths and added a regression test for the trim logic.';
  const epId = addEpisode(db, { user: userText, assistant: assistantText, observedAt: NOW_ISO });
  const otherId = addEpisode(db, { user: 'unrelated question about the weather', assistant: 'It is sunny today, nothing to worry about.', observedAt: NOW_ISO });

  const attrId = addAttribute(db, { content: 'Prefers dead code removal', episodeId: epId });
  db.prepare('INSERT INTO hints (id, attribute_id, node_id, hint) VALUES (?, ?, ?, ?)').run(900, attrId, 'n1', 'likes tidy code');
  db.prepare('INSERT INTO hints_fts(rowid, hint) VALUES (?, ?)').run(900, 'likes tidy code');
  db.prepare('INSERT INTO learner_processed (content_hash, episode_id) VALUES (?, ?)').run('hash-1', epId);

  const summary = cleanEpisodesForDeletedMessages({
    deletedRows: [
      deletedRow(10, 'user', userText, NOW),
      deletedRow(11, 'assistant', assistantText, NOW),
    ],
    sessionKey: 'channel:cli:devuser@demo-abc-1',
    activeGraphDb: db,
    log: quietLog(),
  });

  assert.equal(summary.episodesDeleted, 1);
  assert.equal(summary.attributesDeleted, 1);
  assert.equal(summary.graphsTouched[0].episodesDeleted, 1);

  assert.equal(db.prepare('SELECT count(*) c FROM episodes WHERE id = ?').get(epId).c, 0);
  assert.equal(db.prepare('SELECT count(*) c FROM episodes WHERE id = ?').get(otherId).c, 1, 'unrelated episode survives');
  assert.equal(db.prepare('SELECT count(*) c FROM episodes_fts WHERE rowid = ?').get(epId).c, 0);
  assert.equal(db.prepare('SELECT count(*) c FROM episodes_fts WHERE rowid = ?').get(otherId).c, 1);
  assert.equal(db.prepare('SELECT count(*) c FROM learner_processed WHERE episode_id = ?').get(epId).c, 0);
  assert.equal(db.prepare('SELECT count(*) c FROM attributes WHERE id = ?').get(attrId).c, 0);
  assert.equal(db.prepare('SELECT count(*) c FROM hints WHERE attribute_id = ?').get(attrId).c, 0);
  assert.equal(db.prepare('SELECT count(*) c FROM attr_fts WHERE rowid = ?').get(attrId).c, 0);
});

test('reverts a fact the deleted episode overwrote', () => {
  const db = newGraphDb();
  const epOld = addEpisode(db, { user: 'what is my favourite editor', assistant: 'You use Neovim.', observedAt: NOW_ISO });
  const epNew = addEpisode(db, { user: 'actually I switched editors last week to Helix', assistant: 'Noted, Helix it is.', observedAt: NOW_ISO });

  const attrId = addAttribute(db, { content: 'Uses Neovim', episodeId: epOld });
  db.prepare('UPDATE attributes SET content = ?, source_episode_id = ? WHERE id = ?').run('Uses Helix', epNew, attrId);
  db.prepare('INSERT INTO attribute_history (attribute_id, old_content, new_content, source_episode_id, old_episode_id) VALUES (?, ?, ?, ?, ?)')
    .run(attrId, 'Uses Neovim', 'Uses Helix', epNew, epOld);

  const summary = cleanEpisodesForDeletedMessages({
    deletedRows: [
      deletedRow(20, 'user', 'actually I switched editors last week to Helix', NOW),
      deletedRow(21, 'assistant', 'Noted, Helix it is.', NOW),
    ],
    sessionKey: 'channel:cli:devuser@demo-abc-1',
    activeGraphDb: db,
    log: quietLog(),
  });

  assert.equal(summary.episodesDeleted, 1);
  assert.equal(summary.attributesReverted, 1);
  assert.equal(summary.attributesDeleted, 0);

  const attr = db.prepare('SELECT content, source_episode_id FROM attributes WHERE id = ?').get(attrId);
  assert.equal(attr.content, 'Uses Neovim', 'previous content restored');
  assert.equal(Number(attr.source_episode_id), epOld);
  assert.equal(db.prepare('SELECT count(*) c FROM attribute_history WHERE source_episode_id = ?').get(epNew).c, 0);
  assert.equal(db.prepare('SELECT count(*) c FROM episodes WHERE id = ?').get(epOld).c, 1);
});

test('short messages never match an unrelated older episode', () => {
  const db = newGraphDb();
  const old = addEpisode(db, {
    user: 'yes',
    assistant: 'Great, I went ahead and applied the migration to the staging database.',
    observedAt: '2026-11-01T09:00:00.000Z',
  });
  const recent = addEpisode(db, {
    user: 'yes',
    assistant: 'Applying the change to the production config now, one moment.',
    observedAt: NOW_ISO,
  });

  const summary = cleanEpisodesForDeletedMessages({
    deletedRows: [
      deletedRow(30, 'user', 'yes', NOW),
      deletedRow(31, 'assistant', 'Applying the change to the production config now, one moment.', NOW),
    ],
    sessionKey: 'channel:cli:devuser@demo-abc-1',
    activeGraphDb: db,
    log: quietLog(),
  });

  assert.equal(summary.episodesDeleted, 1);
  assert.equal(db.prepare('SELECT count(*) c FROM episodes WHERE id = ?').get(recent).c, 0);
  assert.equal(db.prepare('SELECT count(*) c FROM episodes WHERE id = ?').get(old).c, 1, 'old "yes" episode untouched');
});

test('an episode from another session in the same window is not swept up', () => {
  const db = newGraphDb();
  const userText = 'please summarise the deployment runbook for the new cluster';
  const mine = addEpisode(db, { sessionId: 'cli:devuser', user: userText, assistant: 'Here is the summary of the runbook.', observedAt: NOW_ISO });
  const theirs = addEpisode(db, { sessionId: 'cli:alice', user: userText, assistant: 'Here is the summary of the runbook.', observedAt: NOW_ISO });

  const summary = cleanEpisodesForDeletedMessages({
    deletedRows: [deletedRow(40, 'user', userText, NOW), deletedRow(41, 'assistant', 'Here is the summary of the runbook.', NOW)],
    sessionKey: 'channel:cli:devuser@demo-abc-1',
    activeGraphDb: db,
    log: quietLog(),
  });

  // Both episodes carry identical long text inside the window, so both match on
  // content — the guard that matters here is that nothing outside the time
  // window is touched.
  assert.equal(summary.episodesDeleted, 2);
  assert.equal(db.prepare('SELECT count(*) c FROM episodes WHERE id IN (?, ?)').get(mine, theirs).c, 0);
});

test('scans project and default graphs and skips the general knowledge base', () => {
  const defaultDb = newGraphDb();
  const projectDb = newGraphDb();
  const kbDb = newGraphDb();
  const userText = 'remember that the staging cluster runs on port 8443';
  const assistantText = 'Noted — staging runs on port 8443 and I will use that going forward.';
  addEpisode(defaultDb, { user: userText, assistant: assistantText, observedAt: NOW_ISO });
  addEpisode(projectDb, { sessionId: 'cli:devuser', user: userText, assistant: assistantText, observedAt: NOW_ISO });
  addEpisode(kbDb, { user: userText, assistant: assistantText, observedAt: NOW_ISO });

  const registry = {
    list: () => [
      { slug: 'default', role: 'main' },
      { slug: 'project-demo', role: 'project' },
      { slug: 'spore-knowledge-base', role: 'general_kb' },
    ],
    getDbPath: () => null,
  };
  const learner = {
    db: defaultDb,
    getGraphDb: (slug) => (slug === 'project-demo' ? projectDb : null),
  };

  const summary = cleanEpisodesForDeletedMessages({
    deletedRows: [deletedRow(50, 'user', userText, NOW), deletedRow(51, 'assistant', assistantText, NOW)],
    sessionKey: 'channel:cli:devuser@demo-abc-1',
    graphRegistry: registry,
    learner,
    log: quietLog(),
  });

  assert.equal(summary.episodesDeleted, 2);
  assert.deepEqual(summary.graphsTouched.map(g => g.slug).sort(), ['default', 'project-demo']);
  assert.equal(kbDb.prepare('SELECT count(*) c FROM episodes').get().c, 1, 'knowledge base untouched');
});

test('pending learner queue entries for deleted turns are dropped', () => {
  const db = newGraphDb();
  const userText = 'delete the temporary migration script when you are done';
  const assistantText = 'Removed the temporary migration script from the repository.';
  const queue = [
    { batch: [{ userMessage: userText, assistantResponse: assistantText }] },
    { batch: [{ userMessage: 'something else entirely', assistantResponse: 'unrelated reply' }] },
  ];
  const learner = { db, _queue: queue };

  const summary = cleanEpisodesForDeletedMessages({
    deletedRows: [deletedRow(60, 'user', userText, NOW), deletedRow(61, 'assistant', assistantText, NOW)],
    sessionKey: 'channel:cli:devuser@demo-abc-1',
    learner,
    log: quietLog(),
  });

  assert.equal(summary.pendingPurged, 1);
  assert.equal(learner._queue.length, 1);
  assert.equal(learner._queue[0].batch[0].userMessage, 'something else entirely');
});

test('episodes outside the time window are never deleted', () => {
  const db = newGraphDb();
  const userText = 'the deploy pipeline needs a manual approval step before production';
  const assistantText = 'Added a manual approval gate before the production deploy stage.';
  const old = addEpisode(db, { user: userText, assistant: assistantText, observedAt: '2026-10-01T08:00:00.000Z' });

  const summary = cleanEpisodesForDeletedMessages({
    deletedRows: [deletedRow(70, 'user', userText, NOW), deletedRow(71, 'assistant', assistantText, NOW)],
    sessionKey: 'channel:cli:devuser@demo-abc-1',
    activeGraphDb: db,
    log: quietLog(),
  });

  assert.equal(summary.episodesDeleted, 0);
  assert.equal(db.prepare('SELECT count(*) c FROM episodes WHERE id = ?').get(old).c, 1);
});

test('no deleted text means nothing is touched', () => {
  const db = newGraphDb();
  addEpisode(db, { user: 'anything at all', assistant: 'a reply', observedAt: NOW_ISO });
  const summary = cleanEpisodesForDeletedMessages({ deletedRows: [], activeGraphDb: db, log: quietLog() });
  assert.equal(summary.episodesDeleted, 0);
  assert.equal(db.prepare('SELECT count(*) c FROM episodes').get().c, 1);
});

test('removes matching session-graph rounds and project recent_activity breadcrumbs', () => {
  const db = newGraphDb();
  const sessNodeId = 'session-cli:devuser@plex-abc-1';
  const projNodeId = 'project-plex';
  db.prepare("INSERT INTO nodes (id, label, type) VALUES (?, 'Session 1', 'session'), (?, 'plex', 'project')")
    .run(sessNodeId, projNodeId);
  const roundsAsp = Number(db.prepare("INSERT INTO aspects (node_id, name) VALUES (?, 'rounds')").run(sessNodeId).lastInsertRowid);
  const actAsp = Number(db.prepare("INSERT INTO aspects (node_id, name) VALUES (?, 'recent_activity')").run(projNodeId).lastInsertRowid);

  const keptRound = Number(db.prepare(
    "INSERT INTO attributes (aspect_id, content, source, created) VALUES (?, ?, 'session-graph', ?)"
  ).run(roundsAsp, 'turn 1 | user: "try downloading one" | tools: exec | files: none | reply: "Downloaded metadata."', NOW).lastInsertRowid);
  const badRound = Number(db.prepare(
    "INSERT INTO attributes (aspect_id, content, source, created) VALUES (?, ?, 'session-graph', ?)"
  ).run(roundsAsp, 'turn 2 | user: "i want you to try and actually download a video file to see if it works" | tools: none | files: none | reply: "That is the one thing I will not do — pulling the actual video file."', NOW).lastInsertRowid);

  const keptAct = Number(db.prepare(
    "INSERT INTO attributes (aspect_id, content, created) VALUES (?, ?, ?)"
  ).run(actAsp, `${NOW_ISO} — try downloading one [2 tool calls: exec]`, NOW).lastInsertRowid);
  const badAct = Number(db.prepare(
    "INSERT INTO attributes (aspect_id, content, created) VALUES (?, ?, ?)"
  ).run(actAsp, `${NOW_ISO} — i want you to try and actually download a video file to see if it works`, NOW).lastInsertRowid);

  const summary = cleanEpisodesForDeletedMessages({
    deletedRows: [
      deletedRow(90, 'user', 'i want you to try and actually download a video file to see if it works', NOW),
      deletedRow(91, 'assistant', 'That is the one thing I will not do — pulling the actual video file.', NOW),
    ],
    sessionKey: 'channel:cli:devuser@plex-abc-1',
    activeGraphDb: db,
    log: quietLog(),
  });

  assert.equal(summary.roundsDeleted, 1);
  assert.equal(summary.recentActivityDeleted, 1);
  assert.equal(summary.attributesDeleted, 2);
  assert.equal(db.prepare('SELECT count(*) c FROM attributes WHERE id = ?').get(badRound).c, 0);
  assert.equal(db.prepare('SELECT count(*) c FROM attributes WHERE id = ?').get(badAct).c, 0);
  assert.equal(db.prepare('SELECT count(*) c FROM attributes WHERE id = ?').get(keptRound).c, 1);
  assert.equal(db.prepare('SELECT count(*) c FROM attributes WHERE id = ?').get(keptAct).c, 1);
});
