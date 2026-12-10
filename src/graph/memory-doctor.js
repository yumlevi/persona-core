'use strict';

// Memory doctor: a read-only audit of a knowledge graph.
//
// It looks for the ways memory quietly goes bad: the same thing stored under
// two nodes, the same fact stored twice, rows left behind by a deletion,
// facts with no record of who wrote them, and claims that were stored as
// unverified and never checked. It changes nothing; each finding names the
// rows so they can be merged, corrected or rolled back deliberately.

const { TABLE: JOURNAL_TABLE } = require('./mutation-journal');

function normalize(text) {
  return String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function tableExists(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
}

function finding(id, severity, title, items, detail, limit) {
  return { id, severity, title, count: items.length, detail, examples: items.slice(0, limit) };
}

/**
 * @param {object} db    an open graph database
 * @param {object} opts  { examples = 5 } examples per finding
 * @returns {{ ok: boolean, totals: object, findings: object[], journal: object }}
 */
function runMemoryDoctor(db, { examples = 5 } = {}) {
  const limit = Math.max(1, Math.min(25, Number(examples) || 5));
  const totals = {
    nodes: db.prepare('SELECT count(*) AS n FROM nodes').get().n,
    aspects: db.prepare('SELECT count(*) AS n FROM aspects').get().n,
    facts: db.prepare('SELECT count(*) AS n FROM attributes').get().n,
    edges: db.prepare('SELECT count(*) AS n FROM edges').get().n,
  };
  const findings = [];

  // 1. The same thing under two nodes.
  const byLabel = new Map();
  for (const node of db.prepare('SELECT id, label, type FROM nodes').all()) {
    const key = normalize(node.label);
    if (key.length < 3) continue;
    if (!byLabel.has(key)) byLabel.set(key, []);
    byLabel.get(key).push(node);
  }
  const duplicateNodes = [...byLabel.values()].filter(group => group.length > 1)
    .map(group => ({ label: group[0].label, nodes: group.map(n => `${n.id} (${n.type})`) }));
  if (duplicateNodes.length) {
    findings.push(finding('duplicate_nodes', 'warn', 'Nodes that share a label', duplicateNodes,
      'The same entity is probably split across these nodes, so recall sees only part of what is known. Merge into one.', limit));
  }

  // 2. The same fact stored twice on one node.
  const facts = db.prepare(
    'SELECT t.id, t.content, a.node_id, a.name AS aspect FROM attributes t JOIN aspects a ON a.id = t.aspect_id'
  ).all();
  const byFact = new Map();
  for (const fact of facts) {
    const key = fact.node_id + '\u0000' + normalize(fact.content);
    if (!byFact.has(key)) byFact.set(key, []);
    byFact.get(key).push(fact);
  }
  const duplicateFacts = [...byFact.values()].filter(group => group.length > 1 && normalize(group[0].content).length >= 12)
    .map(group => ({ node: group[0].node_id, fact: group[0].content.slice(0, 160), rows: group.map(f => `${f.id} (${f.aspect})`) }));
  if (duplicateFacts.length) {
    findings.push(finding('duplicate_facts', 'info', 'Facts stored more than once on a node', duplicateFacts,
      'Repeats crowd out other facts when a node is trimmed to fit the prompt. Keep one.', limit));
  }

  // 3. Rows left behind by a deletion.
  const orphanAspects = db.prepare('SELECT a.id, a.node_id, a.name FROM aspects a LEFT JOIN nodes n ON n.id = a.node_id WHERE n.id IS NULL').all();
  const orphanFacts = db.prepare('SELECT t.id, substr(t.content, 1, 120) AS content FROM attributes t LEFT JOIN aspects a ON a.id = t.aspect_id WHERE a.id IS NULL').all();
  const danglingEdges = db.prepare(
    'SELECT e.id, e.source, e.target, e.type FROM edges e LEFT JOIN nodes s ON s.id = e.source LEFT JOIN nodes d ON d.id = e.target WHERE s.id IS NULL OR d.id IS NULL'
  ).all();
  const orphans = [
    ...orphanAspects.map(a => ({ kind: 'aspect', id: a.id, detail: `${a.name} on missing node ${a.node_id}` })),
    ...orphanFacts.map(f => ({ kind: 'fact', id: f.id, detail: f.content })),
    ...danglingEdges.map(e => ({ kind: 'edge', id: e.id, detail: `${e.source} -[${e.type}]-> ${e.target}` })),
  ];
  if (orphans.length) {
    findings.push(finding('orphans', 'warn', 'Rows whose parent no longer exists', orphans,
      'Left behind when a node or aspect was deleted. They are invisible to recall and safe to remove.', limit));
  }

  // 4. Nodes nothing is known about.
  const emptyNodes = db.prepare(
    `SELECT n.id, n.label, n.type FROM nodes n
     WHERE NOT EXISTS (SELECT 1 FROM aspects a WHERE a.node_id = n.id)
       AND NOT EXISTS (SELECT 1 FROM edges e WHERE e.source = n.id OR e.target = n.id)
       AND COALESCE(n.description, '') = ''`
  ).all().map(n => ({ node: n.id, label: n.label, type: n.type }));
  if (emptyNodes.length) {
    findings.push(finding('empty_nodes', 'info', 'Nodes with no facts, description or relationships', emptyNodes,
      'Created but never filled in. Remove them or add what is known.', limit));
  }

  // 5. Facts with no record of who wrote them.
  const unattributed = db.prepare(
    `SELECT t.id, a.node_id, a.name AS aspect, substr(t.content, 1, 120) AS content
     FROM attributes t JOIN aspects a ON a.id = t.aspect_id
     WHERE COALESCE(t.extracted_with, '') = '' AND COALESCE(t.source, '') = ''`
  ).all().map(f => ({ id: f.id, node: f.node_id, aspect: f.aspect, fact: f.content }));
  if (unattributed.length) {
    findings.push(finding('unattributed_facts', 'info', 'Facts with no recorded writer or source', unattributed,
      'Written before provenance was recorded, or by a writer that does not set it. They cannot be traced back to a conversation.', limit));
  }

  // 6. Claims stored as unverified and never checked.
  const unverified = db.prepare(
    `SELECT t.id, a.node_id, a.name AS aspect, substr(t.content, 1, 200) AS content, t.created
     FROM attributes t JOIN aspects a ON a.id = t.aspect_id
     WHERE LOWER(t.content) LIKE '%(unverified)%' ORDER BY t.id`
  ).all().map(f => ({ id: f.id, node: f.node_id, aspect: f.aspect, fact: f.content, since: f.created }));
  if (unverified.length) {
    findings.push(finding('unverified_claims', 'info', 'Claims recorded as unverified', unverified,
      'The assistant stated these without a cited source. Check the ones that matter against a real source, then correct or confirm them.', limit));
  }

  // The journal itself.
  const journal = { installed: tableExists(db, JOURNAL_TABLE), triggers: 0, entries: 0, rolledBack: 0, oldest: null };
  journal.triggers = db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'mmj_%'").get().n;
  if (journal.installed) {
    journal.entries = db.prepare(`SELECT count(*) AS n FROM ${JOURNAL_TABLE}`).get().n;
    journal.rolledBack = db.prepare(`SELECT count(*) AS n FROM ${JOURNAL_TABLE} WHERE rolled_back = 1`).get().n;
    const oldest = db.prepare(`SELECT MIN(at) AS at FROM ${JOURNAL_TABLE}`).get()?.at;
    journal.oldest = oldest ? new Date(Number(oldest)).toISOString() : null;
  }
  if (!journal.installed || journal.triggers < 11) {
    findings.push(finding('journal_missing', 'warn', 'Mutation journal is not fully installed', [{ triggers: journal.triggers }],
      'Changes to this graph are not being recorded, so they cannot be traced or rolled back. It is installed at boot unless memoryJournal is false.', limit));
  }

  return { ok: !findings.some(f => f.severity === 'warn'), totals, findings, journal };
}

module.exports = { runMemoryDoctor };
