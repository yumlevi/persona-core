'use strict';

// Memory mutation journal.
//
// Every change to what the agent knows (nodes, aspects, attributes, edges) is
// recorded with its before and after values, so a wrong fact can be traced to
// when it was written and by what, and undone.
//
// The journal is written by SQLite triggers, not by the writers. The graph
// has many writers (the learner, graph tools, the janitor, maintenance
// workers, plugins); triggers catch all of them, including ones added later,
// without each having to remember to log. Triggers live in the database
// file, so they fire on every connection.
//
// Only meaningful columns are journalled. Counters, timestamps and embedding
// vectors change constantly and are not memory.
//
//   ensureMutationJournal(db)       create the table and triggers (idempotent)
//   listMutations(db, filters)      read the journal, newest first
//   rollbackMutation(db, id, opts)  undo one mutation, compare-and-swap: it is
//                                   refused if the row has changed since
//   pruneMutations(db, limits)      keep the journal bounded

const TABLE = 'memory_mutations';
const META_TABLE = 'memory_mutations_meta';
const SCHEMA_VERSION = 2;

// Internal high-churn log nodes maintained by graph/feed.js (token rollups & activity feed).
// They are not agent memory and should not flood the mutation journal.
const EXCLUDED_NODE_IDS = ['spore-token-log', 'spore-activity-log'];
const EXCLUDED_SQL_LIST = EXCLUDED_NODE_IDS.map(id => `'${id}'`).join(', ');
const NOT_EXCLUDED = (expr) => `(${expr} IS NULL OR ${expr} NOT IN (${EXCLUDED_SQL_LIST}))`;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS ${TABLE} (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  at          INTEGER NOT NULL,
  tbl         TEXT NOT NULL,
  op          TEXT NOT NULL,
  row_id      TEXT NOT NULL,
  node_id     TEXT,
  aspect      TEXT,
  before      TEXT,
  after       TEXT,
  writer      TEXT,
  rolled_back INTEGER NOT NULL DEFAULT 0,
  rollback_of INTEGER,
  reason      TEXT
);
CREATE INDEX IF NOT EXISTS idx_${TABLE}_node ON ${TABLE}(node_id, id);
CREATE INDEX IF NOT EXISTS idx_${TABLE}_row ON ${TABLE}(tbl, row_id, id);
CREATE TABLE IF NOT EXISTS ${META_TABLE} (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

const NOW_MS = "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)";
const ASPECT_NODE = (ref) => `(SELECT node_id FROM aspects WHERE id = ${ref}.aspect_id)`;
const ASPECT_NAME = (ref) => `(SELECT name FROM aspects WHERE id = ${ref}.aspect_id)`;

const attrJson = (r) => `json_object('aspect_id', ${r}.aspect_id, 'content', ${r}.content, 'importance', ${r}.importance, 'source', ${r}.source, 'extracted_with', ${r}.extracted_with, 'event_date', ${r}.event_date, 'document_date', ${r}.document_date, 'source_excerpt', ${r}.source_excerpt, 'source_episode_id', ${r}.source_episode_id)`;
const nodeJson = (r) => `json_object('label', ${r}.label, 'type', ${r}.type, 'description', ${r}.description, 'importance', ${r}.importance, 'provenance', ${r}.provenance, 'extracted_with', ${r}.extracted_with, 'extra', ${r}.extra)`;
const aspectJson = (r) => `json_object('node_id', ${r}.node_id, 'name', ${r}.name, 'weight', ${r}.weight, 'extracted_with', ${r}.extracted_with)`;
const edgeJson = (r) => `json_object('source', ${r}.source, 'target', ${r}.target, 'type', ${r}.type, 'weight', ${r}.weight, 'extracted_with', ${r}.extracted_with, 'confidence', ${r}.confidence)`;

const TRIGGER_NAMES = [
  'mmj_attr_ins', 'mmj_attr_upd', 'mmj_attr_del',
  'mmj_asp_ins', 'mmj_asp_upd', 'mmj_asp_del',
  'mmj_node_ins', 'mmj_node_upd', 'mmj_node_del',
  'mmj_edge_ins', 'mmj_edge_del',
];

function trigger(name, timing, event, table, when, values) {
  return `CREATE TRIGGER IF NOT EXISTS mmj_${name} ${timing} ${event} ON ${table}${when ? ` WHEN ${when}` : ''}
BEGIN
  INSERT INTO ${TABLE} (at, tbl, op, row_id, node_id, aspect, before, after, writer)
  VALUES (${NOW_MS}, '${table}', ${values});
END;`;
}

const TRIGGERS_SQL = [
  // attributes: the facts themselves
  trigger('attr_ins', 'AFTER', 'INSERT', 'attributes',
    NOT_EXCLUDED(ASPECT_NODE('NEW')),
    `'insert', CAST(NEW.id AS TEXT), ${ASPECT_NODE('NEW')}, ${ASPECT_NAME('NEW')}, NULL, ${attrJson('NEW')}, COALESCE(NEW.extracted_with, NEW.source)`),
  trigger('attr_upd', 'AFTER', 'UPDATE OF content, importance, event_date, aspect_id', 'attributes',
    `(OLD.content IS NOT NEW.content OR OLD.importance IS NOT NEW.importance OR OLD.event_date IS NOT NEW.event_date OR OLD.aspect_id IS NOT NEW.aspect_id) AND ${NOT_EXCLUDED(ASPECT_NODE('NEW'))} AND ${NOT_EXCLUDED(ASPECT_NODE('OLD'))}`,
    `'update', CAST(NEW.id AS TEXT), ${ASPECT_NODE('NEW')}, ${ASPECT_NAME('NEW')}, ${attrJson('OLD')}, ${attrJson('NEW')}, COALESCE(NEW.extracted_with, NEW.source)`),
  trigger('attr_del', 'BEFORE', 'DELETE', 'attributes',
    NOT_EXCLUDED(ASPECT_NODE('OLD')),
    `'delete', CAST(OLD.id AS TEXT), ${ASPECT_NODE('OLD')}, ${ASPECT_NAME('OLD')}, ${attrJson('OLD')}, NULL, NULL`),

  // aspects: the facets facts hang from
  trigger('asp_ins', 'AFTER', 'INSERT', 'aspects',
    NOT_EXCLUDED('NEW.node_id'),
    `'insert', CAST(NEW.id AS TEXT), NEW.node_id, NEW.name, NULL, ${aspectJson('NEW')}, NEW.extracted_with`),
  trigger('asp_upd', 'AFTER', 'UPDATE OF name, weight, node_id', 'aspects',
    `(OLD.name IS NOT NEW.name OR OLD.weight IS NOT NEW.weight OR OLD.node_id IS NOT NEW.node_id) AND ${NOT_EXCLUDED('NEW.node_id')} AND ${NOT_EXCLUDED('OLD.node_id')}`,
    `'update', CAST(NEW.id AS TEXT), NEW.node_id, NEW.name, ${aspectJson('OLD')}, ${aspectJson('NEW')}, NEW.extracted_with`),
  trigger('asp_del', 'BEFORE', 'DELETE', 'aspects',
    NOT_EXCLUDED('OLD.node_id'),
    `'delete', CAST(OLD.id AS TEXT), OLD.node_id, OLD.name, ${aspectJson('OLD')}, NULL, NULL`),

  // nodes: the entities
  trigger('node_ins', 'AFTER', 'INSERT', 'nodes',
    NOT_EXCLUDED('NEW.id'),
    `'insert', NEW.id, NEW.id, NULL, NULL, ${nodeJson('NEW')}, NEW.extracted_with`),
  trigger('node_upd', 'AFTER', 'UPDATE OF label, type, description, importance', 'nodes',
    `(OLD.label IS NOT NEW.label OR OLD.type IS NOT NEW.type OR OLD.description IS NOT NEW.description OR OLD.importance IS NOT NEW.importance) AND ${NOT_EXCLUDED('NEW.id')}`,
    `'update', NEW.id, NEW.id, NULL, ${nodeJson('OLD')}, ${nodeJson('NEW')}, NEW.extracted_with`),
  trigger('node_del', 'BEFORE', 'DELETE', 'nodes',
    NOT_EXCLUDED('OLD.id'),
    `'delete', OLD.id, OLD.id, NULL, ${nodeJson('OLD')}, NULL, NULL`),

  // edges: the relationships
  trigger('edge_ins', 'AFTER', 'INSERT', 'edges',
    `${NOT_EXCLUDED('NEW.source')} AND ${NOT_EXCLUDED('NEW.target')}`,
    `'insert', CAST(NEW.id AS TEXT), NEW.source, NULL, NULL, ${edgeJson('NEW')}, NEW.extracted_with`),
  trigger('edge_del', 'BEFORE', 'DELETE', 'edges',
    `${NOT_EXCLUDED('OLD.source')} AND ${NOT_EXCLUDED('OLD.target')}`,
    `'delete', CAST(OLD.id AS TEXT), OLD.source, NULL, ${edgeJson('OLD')}, NULL, NULL`),
].join('\n');

const DROP_TRIGGERS_SQL = TRIGGER_NAMES.map(name => `DROP TRIGGER IF EXISTS ${name};`).join('\n');

function tableExists(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
}

function getInstalledSchemaVersion(db) {
  if (!tableExists(db, META_TABLE)) return 0;
  const row = db.prepare(`SELECT value FROM ${META_TABLE} WHERE key = 'schema_version'`).get();
  const n = row ? Number(row.value) : 0;
  return Number.isFinite(n) ? n : 0;
}

/**
 * Create the journal table and its triggers. Safe to call on every boot and
 * on every graph. Upgrades triggers in place when SCHEMA_VERSION advances.
 * Returns false when the database is not a graph (no nodes table) or the
 * journal could not be installed.
 */
function ensureMutationJournal(db, log = null) {
  try {
    if (!db) return false;
    for (const t of ['nodes', 'aspects', 'attributes', 'edges']) {
      if (!tableExists(db, t)) return false;
    }
    db.exec(SCHEMA_SQL);
    const currentVersion = getInstalledSchemaVersion(db);
    if (currentVersion < SCHEMA_VERSION) {
      db.exec('BEGIN IMMEDIATE');
      try {
        db.exec(DROP_TRIGGERS_SQL);
        db.exec(TRIGGERS_SQL);
        db.prepare(`INSERT OR REPLACE INTO ${META_TABLE} (key, value) VALUES ('schema_version', ?)`).run(String(SCHEMA_VERSION));
        db.exec('COMMIT');
      } catch (inner) {
        try { db.exec('ROLLBACK'); } catch { /* ignore */ }
        throw inner;
      }
    } else {
      // Ensure any missing trigger is recreated (idempotent)
      db.exec(TRIGGERS_SQL);
    }
    return true;
  } catch (e) {
    log?.warn?.(`[journal] could not install the mutation journal: ${e.message}`);
    return false;
  }
}

function parseJson(text) {
  if (text == null) return null;
  try { return JSON.parse(text); } catch { return null; }
}

function describe(row) {
  const before = parseJson(row.before);
  const after = parseJson(row.after);
  return {
    id: row.id,
    at: new Date(Number(row.at)).toISOString(),
    table: row.tbl,
    op: row.op,
    rowId: row.row_id,
    node: row.node_id || null,
    aspect: row.aspect || null,
    before,
    after,
    writer: row.writer || null,
    rolledBack: row.rolled_back === 1,
    ...(row.rollback_of ? { rollbackOf: row.rollback_of } : {}),
    ...(row.reason ? { reason: row.reason } : {}),
  };
}

/**
 * Read the journal, newest first.
 * filters: nodeId, table, op, text (matches before/after), since / until
 * (ISO strings or ms), includeRolledBack (default true), limit (default 20).
 */
function listMutations(db, filters = {}) {
  if (!db || !tableExists(db, TABLE)) return [];
  const where = [];
  const params = [];
  if (filters.id != null) { where.push('id = ?'); params.push(Number(filters.id)); }
  if (filters.nodeId) { where.push('node_id = ?'); params.push(String(filters.nodeId)); }
  if (filters.table) { where.push('tbl = ?'); params.push(String(filters.table)); }
  if (filters.op) { where.push('op = ?'); params.push(String(filters.op)); }
  if (filters.text) {
    where.push("(LOWER(COALESCE(before, '')) LIKE ? OR LOWER(COALESCE(after, '')) LIKE ?)");
    const like = '%' + String(filters.text).toLowerCase() + '%';
    params.push(like, like);
  }
  const toMs = (v) => (typeof v === 'number' ? v : Date.parse(String(v)));
  if (filters.since != null && Number.isFinite(toMs(filters.since))) { where.push('at >= ?'); params.push(toMs(filters.since)); }
  if (filters.until != null && Number.isFinite(toMs(filters.until))) { where.push('at <= ?'); params.push(toMs(filters.until)); }
  if (filters.includeRolledBack === false) where.push('rolled_back = 0');
  const limit = Math.max(1, Math.min(200, Number(filters.limit) || 20));
  const rows = db.prepare(
    `SELECT * FROM ${TABLE}${where.length ? ' WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ?`
  ).all(...params, limit);
  return rows.map(describe);
}

const COLUMNS = {
  attributes: ['aspect_id', 'content', 'importance', 'source', 'extracted_with', 'event_date', 'document_date', 'source_excerpt', 'source_episode_id'],
  aspects: ['node_id', 'name', 'weight', 'extracted_with'],
  nodes: ['label', 'type', 'description', 'importance', 'provenance', 'extracted_with', 'extra'],
  edges: ['source', 'target', 'type', 'weight', 'extracted_with', 'confidence'],
};
// The columns that decide whether a row is still "the same" as the journal saw it.
const COMPARE = {
  attributes: ['aspect_id', 'content', 'importance', 'event_date'],
  aspects: ['node_id', 'name', 'weight'],
  nodes: ['label', 'type', 'description', 'importance'],
  edges: ['source', 'target', 'type'],
};

function currentRow(db, table, rowId) {
  const key = table === 'nodes' ? rowId : Number(rowId);
  return db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(key) || null;
}
function same(table, row, snapshot) {
  if (!row || !snapshot) return false;
  return COMPARE[table].every(col => (row[col] ?? null) === (snapshot[col] ?? null) || String(row[col] ?? '') === String(snapshot[col] ?? ''));
}

/**
 * Undo one mutation. Compare-and-swap: the row must still be exactly as the
 * mutation left it, otherwise something newer would be overwritten and the
 * rollback is refused.
 * @returns {{ ok: boolean, error?: string, action?: string, mutation?: object }}
 */
function rollbackMutation(db, id, { reason = '' } = {}) {
  if (!db || !tableExists(db, TABLE)) return { ok: false, error: 'This graph has no mutation journal.' };
  const row = db.prepare(`SELECT * FROM ${TABLE} WHERE id = ?`).get(Number(id));
  if (!row) return { ok: false, error: `Mutation ${id} not found.` };
  if (row.rolled_back === 1) return { ok: false, error: `Mutation ${id} was already rolled back.` };
  const table = row.tbl;
  if (!COLUMNS[table]) return { ok: false, error: `Mutations on "${table}" cannot be rolled back.` };
  const before = parseJson(row.before);
  const after = parseJson(row.after);
  const key = table === 'nodes' ? row.row_id : Number(row.row_id);
  const current = currentRow(db, table, row.row_id);
  const lastForRow = db.prepare(`SELECT MAX(id) AS id FROM ${TABLE} WHERE tbl = ? AND row_id = ?`).get(table, row.row_id)?.id;

  let action;
  db.exec('BEGIN IMMEDIATE');
  try {
    if (row.op === 'insert') {
      if (!current) throw new Error('the row no longer exists, so there is nothing to undo');
      if (!same(table, current, after)) throw new Error('the row has changed since it was created; roll back the later change first');
      db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(key);
      action = 'deleted the row this mutation created';
    } else if (row.op === 'update') {
      if (!current) throw new Error('the row no longer exists');
      if (!same(table, current, after)) throw new Error('the row has changed since this update; roll back the later change first');
      const cols = COLUMNS[table].filter(c => Object.prototype.hasOwnProperty.call(before || {}, c));
      db.prepare(`UPDATE ${table} SET ${cols.map(c => `${c} = ?`).join(', ')} WHERE id = ?`).run(...cols.map(c => before[c] ?? null), key);
      action = 'restored the previous values';
    } else if (row.op === 'delete') {
      if (current) throw new Error('a row with this id exists again');
      if (!before) throw new Error('the journal holds no copy of the deleted row');
      if (table === 'attributes' && !db.prepare('SELECT 1 FROM aspects WHERE id = ?').get(before.aspect_id)) {
        throw new Error('its aspect was deleted too; roll back the aspect deletion first');
      }
      if (table === 'aspects' && !db.prepare('SELECT 1 FROM nodes WHERE id = ?').get(before.node_id)) {
        throw new Error('its node was deleted too; roll back the node deletion first');
      }
      const cols = COLUMNS[table].filter(c => Object.prototype.hasOwnProperty.call(before, c));
      db.prepare(`INSERT INTO ${table} (id, ${cols.join(', ')}) VALUES (?, ${cols.map(() => '?').join(', ')})`)
        .run(key, ...cols.map(c => before[c] ?? null));
      action = 'restored the deleted row';
    } else {
      throw new Error(`unknown operation "${row.op}"`);
    }
    db.prepare(`UPDATE ${TABLE} SET rolled_back = 1 WHERE id = ?`).run(row.id);
    // The triggers journalled the undo itself; label that entry.
    db.prepare(`UPDATE ${TABLE} SET writer = 'rollback', rollback_of = ?, reason = ? WHERE tbl = ? AND row_id = ? AND id > ?`)
      .run(row.id, String(reason || '').slice(0, 500) || null, table, row.row_id, lastForRow || row.id);
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* nothing to roll back */ }
    return { ok: false, error: `Rollback of mutation ${id} refused: ${e.message}.`, mutation: describe(row) };
  }
  return { ok: true, action, mutation: describe({ ...row, rolled_back: 1 }) };
}

/**
 * Keep the journal bounded:
 *   1. Drop any leftover entries for excluded internal log nodes (e.g. from v1 triggers).
 *   2. Drop entries older than maxAgeDays beyond the newest keepRows.
 */
function pruneMutations(db, { keepRows = 50000, maxAgeDays = 180 } = {}) {
  try {
    if (!db || !tableExists(db, TABLE)) return 0;
    let deleted = 0;
    deleted += Number(
      db.prepare(`DELETE FROM ${TABLE} WHERE node_id IN (${EXCLUDED_SQL_LIST})`).run().changes
    ) || 0;
    const newest = db.prepare(`SELECT MAX(id) AS id FROM ${TABLE}`).get()?.id || 0;
    const cutoffId = newest - keepRows;
    if (cutoffId > 0) {
      const cutoffAt = Date.now() - maxAgeDays * 86400000;
      deleted += Number(
        db.prepare(`DELETE FROM ${TABLE} WHERE id <= ? AND at < ?`).run(cutoffId, cutoffAt).changes
      ) || 0;
    }
    return deleted;
  } catch {
    return 0;
  }
}

module.exports = {
  TABLE,
  META_TABLE,
  SCHEMA_VERSION,
  EXCLUDED_NODE_IDS,
  ensureMutationJournal,
  listMutations,
  rollbackMutation,
  pruneMutations,
};
