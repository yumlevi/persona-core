// The memory side of an artifact: a node of type `artifact` whose aspects say
// what it is and which versions exist. Synchronous prepared statements, the
// same way session-graph writes its nodes.

const { coreRequire } = require('../../core-require');
const graphEvents = coreRequire('graph/events');

function recordArtifact(api, meta, { relatedTo = [] } = {}) {
  const learner = api._appContext?.learner;
  const db = learner?.db;
  if (!db) return { ok: false, error: 'Graph writer not available' };
  const graph = learner._graphSlug || 'default';
  const emit = payload => { try { graphEvents.emit('change', { graph, source: 'lumina-artifacts', ...payload }); } catch { /* listeners are optional */ } };
  const latest = meta.versions[meta.versions.length - 1];
  const kindLabel = { app: 'HTML app', doc: 'Document', svg: 'Diagram' }[meta.kind] || meta.kind;
  const description = `${kindLabel} made by Persona. Latest: v${latest.v}, ${latest.note}`;

  const existing = db.prepare('SELECT id FROM nodes WHERE id = ?').get(meta.id);
  if (!existing) {
    db.prepare(
      'INSERT INTO nodes (id, label, type, description, importance, mentions, provenance, extracted_with, extracted_at, extra) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?)'
    ).run(meta.id, meta.title, 'artifact', description, 6, 'lumina-artifacts', 'artifact_create', new Date().toISOString(), '{}');
    emit({ op: 'node:create', node: { id: meta.id, label: meta.title, type: 'artifact', description } });
  } else {
    db.prepare('UPDATE nodes SET description = ?, mentions = mentions + 1, updated = CURRENT_TIMESTAMP WHERE id = ?').run(description, meta.id);
    emit({ op: 'node:update', nodeId: meta.id });
  }

  const aspect = (name, weight) => {
    let row = db.prepare('SELECT id FROM aspects WHERE node_id = ? AND name = ?').get(meta.id, name);
    if (!row) {
      db.prepare("INSERT INTO aspects (node_id, name, weight, extracted_with) VALUES (?, ?, ?, 'lumina-artifacts')").run(meta.id, name, weight);
      row = { id: db.prepare('SELECT last_insert_rowid() AS id').get().id };
      emit({ op: 'aspect:create', nodeId: meta.id, aspect: name });
    }
    return row.id;
  };
  const attribute = (aspectId, aspectName, content, importance) => {
    if (db.prepare('SELECT 1 FROM attributes WHERE aspect_id = ? AND content = ?').get(aspectId, content)) return;
    db.prepare("INSERT INTO attributes (aspect_id, content, importance, source, extracted_with) VALUES (?, ?, ?, 'artifact', 'lumina-artifacts')").run(aspectId, content, importance);
    emit({ op: 'attribute:create', nodeId: meta.id, aspect: aspectName, content });
  };

  const metaAspect = aspect('meta', 6);
  attribute(metaAspect, 'meta', `kind: ${meta.kind}`, 5);
  attribute(metaAspect, 'meta', `created: ${meta.created}`, 4);
  attribute(metaAspect, 'meta', `stored at: artifacts/lumina/${meta.graph}/${meta.id}/`, 4);
  const versionsAspect = aspect('versions', 6);
  for (const v of meta.versions) attribute(versionsAspect, 'versions', `v${v.v} · ${v.note} · ${v.when}`, 5);

  const edge = (source, target, type) => {
    if (!db.prepare('SELECT 1 FROM nodes WHERE id = ?').get(source) || !db.prepare('SELECT 1 FROM nodes WHERE id = ?').get(target)) return false;
    if (db.prepare('SELECT 1 FROM edges WHERE source = ? AND target = ? AND type = ?').get(source, target, type)) return true;
    db.prepare("INSERT INTO edges (source, target, type, weight, extracted_with) VALUES (?, ?, ?, 1, 'lumina-artifacts')").run(source, target, type);
    emit({ op: 'edge:create', edge: { source, target, type } });
    return true;
  };
  // The agent's own node, under whichever id this graph uses for it.
  const agentId = String(api._appContext?.config?.agentId || process.env.AGENT_ID || 'spore');
  for (const self of new Set([agentId, 'spore', 'self'])) if (edge(self, meta.id, 'made')) break;
  const linked = [];
  for (const target of (Array.isArray(relatedTo) ? relatedTo : []).slice(0, 12)) {
    const id = String(target || '').trim();
    if (id && id !== meta.id && edge(meta.id, id, 'about')) linked.push(id);
  }
  return { ok: true, graph, node: meta.id, linked };
}

module.exports = { recordArtifact };
