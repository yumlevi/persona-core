/**
 * channel-distiller.js
 *
 * Periodically promotes reusable, non-private lessons from long-lived
 * scoped graphs into the protected general knowledge base. Channels/users
 * do not have a reliable session-end hook; manual distill can also target
 * ordinary custom/default graphs.
 */

const graphEvents = require('../graph/events');
const {
  linkPromotedGeneralKbNode,
  sanitizeAspectName,
} = require('../graph/general-kb-promotion');
const { syncPersonToGeneralKb } = require('../graph/general-kb-people');
const { syncSkillToGeneralKb } = require('../graph/general-kb-skills');
const { modelForTier } = require('../settings');

const SOURCE = 'channel-distill';
const DEFAULT_INTERVAL_MINUTES = 120;
const DEFAULT_IDLE_MINUTES = 45;
const DEFAULT_BATCH_SIZE = 3;

const ALLOWED_TYPES = new Set(['tool', 'library', 'framework', 'service', 'concept', 'system']);
const DIGEST_TYPES = new Set([...ALLOWED_TYPES, 'person', 'skill']);
// Only explicit `skill` nodes bypass LLM gating in `_promoteDigestReusable`.
// Generic `tool`/`library`/`framework`/`service` nodes go through LLM distillation
// so ephemeral or trivia mentions do not auto-promote into the General Knowledge Base.
const DIRECT_PROMOTE_TYPES = new Set();
const DIRECT_PERSON_ASPECTS = new Set([
  'public_context',
  'team_context',
  'shared_context',
  'role',
  'roles',
  'maintainership',
  'authorship',
  'collaboration',
  'contributions',
]);
const BLOCKED_DIGEST_TYPES = new Set(['channel', 'project', 'session', 'event', 'place', 'organization', 'reference', 'self']);
const BLOCKED_DIGEST_IDS = new Set([
  'spore',
  'knowledge-graph',
  'general-kb-distillation',
  'general-kb-people',
  'general-kb-skills',
  'spore-activity-log',
  'spore-token-log',
]);

function _minutes(configValue, fallback) {
  const n = Number(configValue);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function _parseJSON(text) {
  if (!text || !String(text).trim()) return null;
  let cleaned = String(text).replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/i, '').trim();
  if (cleaned[0] !== '{' && cleaned[0] !== '[') {
    const match = cleaned.match(/[\{\[][\s\S]*[\}\]]/);
    if (match) cleaned = match[0];
  }
  try {
    return JSON.parse(cleaned);
  } catch {
    return null;
  }
}

function _sanitizeLesson(text) {
  const raw = String(text || '').replace(/^Learned in channel:\s*/i, '').trim();
  if (!raw || raw.length < 20) return null;
  if (/(sk-[a-z0-9]|ghp_[a-z0-9]|password\s*=|api[_-]?key\s*=|secret\s*=)/i.test(raw)) return null;
  if (_looksChannelPrivate(raw)) return null;
  return raw
    .replace(/\s*\(source:\s*[^)]+\)\s*$/i, '')
    .replace(/\/(?:home|Users|mnt|app|workspace|data)\/[^\s`'")]+/g, '<path>')
    .replace(/[A-Za-z]:\\[^\s`'")]+/g, '<path>')
    .replace(/\b-?\d{6,}\b/g, '<id>')
    .slice(0, 600);
}

function _sanitizePersonFact(text) {
  const raw = String(text || '').trim();
  if (!raw || raw.length < 8) return null;
  if (/(sk-[a-z0-9]|ghp_[a-z0-9]|password\s*=|api[_-]?key\s*=|secret\s*=)/i.test(raw)) return null;
  if (_looksChannelPrivate(raw)) return null;
  return raw
    .replace(/\s*\(source:\s*[^)]+\)\s*$/i, '')
    .replace(/\/(?:home|Users|mnt|app|workspace|data)\/[^\s`'")]+/g, '<path>')
    .replace(/[A-Za-z]:\\[^\s`'")]+/g, '<path>')
    .replace(/\b-?\d{6,}\b/g, '<id>')
    .slice(0, 500);
}

function _looksChannelPrivate(text) {
  const raw = String(text || '');
  const s = raw.toLowerCase();
  if (!s) return true;
  if (/@[a-z0-9_]{3,}/i.test(raw)) return true;
  if (/\b[\w.+-]+@[\w.-]+\.[a-z]{2,}\b/i.test(raw)) return true;
  if (/\b(?:user|chat|channel|telegram|slack|discord)[ _-]?id\b/i.test(raw)) return true;
  if (/\b(?:pairing code|approved user|dm policy|private dm)\b/i.test(s)) return true;
  if (/\b(?:remind|reminder|schedule|cron job|daily report|weekly report|notification preference|timezone|wake me|send me|send him|send her)\b/i.test(s)) return true;
  if (/\b(?:this user|that user|for this person|for him|for her|my report|my preference|my schedule)\b/i.test(s)) return true;
  if (/\b-?\d{8,}\b/.test(raw)) return true;
  return false;
}

function _nodeId(value) {
  return String(value || 'lesson')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
}

function _isGenericPersonLabel(value) {
  const label = String(value || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return !label || ['person', 'user', 'unknown', 'anonymous', 'someone', 'operator', 'this-user', 'that-user'].includes(label);
}

function _distillRole(graph) {
  const role = String(graph?.role || '').toLowerCase();
  if (role === 'project' || role === 'user' || role === 'channel') return role;
  if (role === 'main' || role === 'custom') return 'graph';
  return role || 'graph';
}

function _isDistillableGraph(graph) {
  const role = String(graph?.role || '').toLowerCase();
  return !!graph?.slug && role !== 'general_kb' && role !== 'design_kb' && role !== 'design-project';
}

function _isDistillableDigestNode(node) {
  const id = String(node?.id || '').trim().toLowerCase();
  const type = String(node?.type || '').trim().toLowerCase();
  const extractedWith = String(node?.extracted_with || '').trim().toLowerCase();
  if (!id || id.startsWith('ref-') || BLOCKED_DIGEST_IDS.has(id)) return false;
  if (BLOCKED_DIGEST_TYPES.has(type) || !DIGEST_TYPES.has(type)) return false;
  if (extractedWith === 'seed') return false;
  return true;
}

function _personNodeId(nodeIdRaw, labelRaw) {
  const id = _nodeId(nodeIdRaw || labelRaw);
  if (!id) return null;
  if (/^(?:channel|chat|telegram|slack|discord)-/.test(id)) return null;
  if (/^(?:user|web-user)-/.test(id)) {
    const labelId = _nodeId(labelRaw || '');
    if (labelId && !/^(?:user|web-user|channel|chat|telegram|slack|discord)-/.test(labelId)) return labelId;
    return null;
  }
  return id;
}

function _aspectWithAttr(db, nodeId, aspectName, content, source = SOURCE) {
  if (!content) return false;
  let asp = db.prepare('SELECT id FROM aspects WHERE node_id = ? AND name = ?').get(nodeId, aspectName);
  if (!asp) {
    db.prepare('INSERT INTO aspects (node_id, name, weight, extracted_with) VALUES (?, ?, 7, ?)').run(nodeId, aspectName, source);
    asp = { id: db.prepare('SELECT last_insert_rowid() AS id').get().id };
  }
  const dup = db.prepare('SELECT 1 FROM attributes WHERE aspect_id = ? AND content = ?').get(asp.id, content);
  if (dup) return false;
  db.prepare('INSERT INTO attributes (aspect_id, content, importance, source, extracted_with) VALUES (?, ?, 7, ?, ?)')
    .run(asp.id, content, source, source);
  return true;
}

class ChannelDistiller {
  constructor(config, log, llmClient, learner, registry) {
    this.config = config || {};
    this.log = log || console;
    this.client = llmClient;
    this.learner = learner;
    this.registry = registry;
    this._running = false;
    this._lastRunAt = null;
    this.stats = {
      cycles: 0,
      graphsChecked: 0,
      graphsDistilled: 0,
      promoted: 0,
      errors: 0,
      lastRunAt: null,
    };
  }

  getStats() {
    return { ...this.stats, running: this._running };
  }

  async run({ force = false } = {}) {
    if (this._running) return null;
    if (this.config.channelDistillerEnabled === false) return null;
    if (!this.registry || !this.learner || !this.client) return null;

    const intervalMs = _minutes(this.config.channelDistillerIntervalMinutes, DEFAULT_INTERVAL_MINUTES) * 60_000;
    if (!force && this._lastRunAt && Date.now() - this._lastRunAt < intervalMs) return null;

    this._running = true;
    this._lastRunAt = Date.now();
    this.stats.cycles++;
    this.stats.lastRunAt = new Date().toISOString();

    const idleMs = _minutes(this.config.channelDistillerIdleMinutes, DEFAULT_IDLE_MINUTES) * 60_000;
    const batchSize = Math.max(1, Math.floor(Number(this.config.channelDistillerBatchSize) || DEFAULT_BATCH_SIZE));
    const now = Date.now();
    let checked = 0;
    let distilled = 0;
    let promoted = 0;

    try {
      const graphs = (this.registry.list?.() || [])
        .filter(g => _isDistillableGraph(g) && g.distillDirty)
        .filter(g => {
          if (force) return true;
          const lastActivity = Date.parse(g.lastActivityAt || g.distillDirtySince || 0);
          return Number.isFinite(lastActivity) && now - lastActivity >= idleMs;
        })
        .slice(0, batchSize);

      for (const graph of graphs) {
        checked++;
        const result = await this.distillGraph(graph, { force });
        if (result?.distilled) distilled++;
        if (Number.isFinite(result?.promoted)) promoted += result.promoted;
      }

      this.stats.graphsChecked += checked;
      this.stats.graphsDistilled += distilled;
      this.stats.promoted += promoted;
      return { checked, distilled, promoted };
    } finally {
      this._running = false;
    }
  }

  async distillGraph(graph, { force = false } = {}) {
    const slug = graph?.slug;
    if (!slug) return { skipped: 'missing-slug' };
    if (!_isDistillableGraph(graph)) return { skipped: 'not-distillable' };
    const db = this.learner.getGraphDb?.(slug);
    if (!db) return { skipped: 'missing-db' };
    const role = _distillRole(graph);
    const recordDistill = (meta) => {
      if (this.registry.recordScopedGraphDistill?.(slug, meta)) return true;
      if (role === 'user') return this.registry.recordUserGraphDistill?.(slug, meta);
      if (role === 'project') return this.registry.recordProjectGraphDistill?.(slug, meta);
      return this.registry.recordChannelGraphDistill?.(slug, meta);
    };

    graphEvents.emit('change', { op: `${role}:distill-start`, graph: slug, source: SOURCE });
    try {
      const fullScan = force || !graph.distillFullScanAt;
      const digest = this._collectDigest(db, graph, { force, fullScan });
      if (digest.length === 0) {
        recordDistill({ success: true, promoted: 0, candidates: 0, fullScan });
        graphEvents.emit('change', { op: `${role}:distill-done`, graph: slug, promoted: 0, empty: true, source: SOURCE });
        return { distilled: true, promoted: 0, candidates: 0, fullScan };
      }

      const parsed = await this._askLlm(graph, digest);
      const directPromoted = this._promoteDigestReusable(digest, slug);
      const promoted = directPromoted + this._promoteReusable(parsed, slug);
      recordDistill({
        success: true,
        promoted,
        candidates: digest.length,
        fullScan,
      });
      graphEvents.emit('change', { op: `${role}:distill-done`, graph: slug, promoted, candidates: digest.length, source: SOURCE });
      return { distilled: true, promoted, candidates: digest.length, fullScan };
    } catch (e) {
      this.stats.errors++;
      recordDistill({ success: false, error: e.message });
      graphEvents.emit('change', { op: `${role}:distill-done`, graph: slug, error: e.message, source: SOURCE });
      this.log.warn?.(`[channel-distill] ${slug} failed: ${e.message}`);
      return { error: e.message };
    }
  }

  _collectDigest(db, graph, { force = false, fullScan = false } = {}) {
    const since = (force || fullScan) ? null : (graph.distillDirtySince || graph.lastDistilledAt || null);
    const nodeLimit = Math.max(5, Math.min(50, Number(this.config.channelDistillerNodeLimit) || 24));
    const attrLimit = Math.max(4, Math.min(30, Number(this.config.channelDistillerAttrLimit) || 12));
    const params = since ? [since, since, nodeLimit] : [nodeLimit];
    const whereRecent = since ? 'AND (a.created >= ? OR a.updated_at >= ?)' : '';
    const nodes = db.prepare(`
      SELECT n.id, n.label, n.type, n.description, n.importance,
             n.provenance, n.extracted_with, MAX(a.created) AS last_attr
       FROM nodes n
        JOIN aspects asp ON asp.node_id = n.id
        JOIN attributes a ON a.aspect_id = asp.id
       WHERE n.id NOT LIKE 'ref-%'
         AND n.type NOT IN ('channel', 'project', 'session', 'event', 'place', 'organization', 'reference', 'self')
         ${whereRecent}
       GROUP BY n.id
       ORDER BY datetime(last_attr) DESC, n.importance DESC
       LIMIT ?
    `).all(...params);

    const attrStmt = db.prepare(`
      SELECT asp.name AS aspect, a.content, a.importance, a.created
        FROM aspects asp
        JOIN attributes a ON a.aspect_id = asp.id
       WHERE asp.node_id = ?
       ORDER BY a.importance DESC, datetime(a.created) DESC, a.id DESC
       LIMIT ?
    `);

    return nodes
      .filter(n => _isDistillableDigestNode(n))
      .map(n => {
        const type = String(n.type || '').toLowerCase();
        const aspects = {};
        for (const row of attrStmt.all(n.id, attrLimit)) {
          const text = String(row.content || '').trim();
          const clean = type === 'person'
            ? _sanitizePersonFact(text)
            : _sanitizeLesson(text);
          if (!clean) continue;
          const name = String(row.aspect || 'notes').slice(0, 40);
          if (!aspects[name]) aspects[name] = [];
          aspects[name].push(clean);
        }
        return {
          id: n.id,
          label: n.label,
          type: n.type,
          extractedWith: n.extracted_with || '',
          description: type === 'person'
            ? (_sanitizePersonFact(n.description) || '')
            : String(n.description || '').slice(0, 300),
          aspects,
        };
      })
      .filter(n => Object.keys(n.aspects || {}).length > 0);
  }

  async _askLlm(graph, digest) {
    const scopeLabel = graph.role === 'project'
      ? 'project'
      : (graph.role === 'user'
        ? 'web user'
        : (graph.role === 'channel' ? 'chat channel' : 'memory graph'));
    const prompt = [
      `You are distilling a long-lived ${scopeLabel} memory graph into reusable general knowledge.`,
      '',
      'The source graph is scoped to one project, person, or chat. Your job is to copy out ONLY lessons that are reusable across users, projects, or channels, plus safe public/team person context.',
      '',
      'Hard privacy rules:',
      '- Do not include usernames, chat IDs, user IDs, channel IDs, schedules, reminders, report formats, notification preferences, recurring jobs, private plans, or commitments.',
      '- You may include or update people only when the fact is durable shared context and safe for the protected General Knowledge Base; omit private preferences, contact handles, access details, or anything only useful inside this one source graph.',
      '- Do not include facts that are only true for this one source graph.',
      '- Do not include pairing codes, access tokens, credentials, or operational authorization details.',
      '- If a lesson needs a person or channel identity to be useful, leave it in the channel graph and omit it.',
      '',
      'Good candidates:',
      '- Technical fixes, library/tool gotchas, protocol behavior, durable UI/backend patterns, or general integration lessons discovered while helping through the channel.',
      '- Channel-independent agent workflow lessons, if sanitized.',
      '- Reusable replayable workflows learned through repeated support or coding work; include commands, code/tool replay snippets, validation, and gotchas.',
      '- Safe people context such as public/team role, authorship, maintainership, project responsibility, or collaboration facts that should be available across project/user/channel scopes.',
      '',
      'Skill rules:',
      '- A skill is not a task title or feature request. Do not emit thin skills like "Add CLI Typo Suggestions"; use createNodes/appendNotes for those.',
      '- Emit a skill only when another agent could replay the workflow later from the stored commands/code/steps.',
      '- Required shape for useful skills: applicability, prerequisites if any, commands or replay code, ordered steps, validation checks, and gotchas.',
      '',
      'People rules:',
      '- Emit people[] when a candidate person has safe public/team context such as maintainer, author, contributor, reviewer, project owner, or team member working on a shared project/tool.',
      '- Omit private preferences, contact details, handles, schedules, account IDs, and person facts that only matter inside this one graph.',
      '',
      `Source graph: ${graph.slug} (role=${graph.role || 'channel'})`,
      'Candidate digest:',
      JSON.stringify(digest, null, 2),
      '',
      'Output valid JSON only. If nothing is safe to promote, return empty arrays.',
      '{',
      '  "createNodes": [',
      '    { "nodeId": "telegram-bot-api", "label": "Telegram Bot API", "type": "service", "description": "Bot integration API", "aspects": [{ "name": "gotchas", "attributes": ["Reusable sanitized lesson"] }] }',
      '  ],',
      '  "skills": [',
      '    { "slug": "debug-webhook-delivery", "title": "Debug Webhook Delivery", "tags": ["webhooks"], "summary": "Diagnose webhook delivery failures without preserving private endpoint details.", "applicability": "Use when an integration reports webhook callbacks are missing or failing.", "commands": ["curl -i <callback-url-health-endpoint>"], "steps": ["Verify the provider accepted the callback URL.", "Check recent delivery attempts and HTTP status codes.", "Replay one sanitized test event if the provider supports it."], "replay": ["Use the provider delivery log to resend a sanitized failed event, then compare request arrival logs."], "validation": ["Confirm a 2xx delivery in provider logs and a matching server-side request log."], "gotchas": ["Do not save tokens, private callback URLs, chat IDs, or user IDs."] }',
      '  ],',
      '  "people": [',
      '    { "nodeId": "ada-lovelace", "label": "Ada Lovelace", "description": "Mathematician and computing pioneer", "aspects": [{ "name": "public_context", "attributes": ["Known for early computing work"] }] }',
      '  ],',
      '  "appendNotes": [',
      '    { "targetNodeId": "existing-or-new-node-id", "aspect": "gotchas", "content": "Reusable sanitized lesson" }',
      '  ]',
      '}',
    ].join('\n');

    const model = modelForTier('casual') || this.config.learnerModel || this.config.casualModel || this.config.model;
    const params = {
      model,
      max_tokens: 3000,
      messages: [{ role: 'user', content: prompt }],
    };
    const text = await this._callLlm(params);
    return _parseJSON(text) || { createNodes: [], appendNotes: [] };
  }

  async _callLlm(params) {
    let text = '';
    try {
      const stream = this.client.messages.stream(params);
      if (stream && typeof stream.finalMessage === 'function') {
        const result = await stream.finalMessage();
        text = (result?.content || []).find(b => b.type === 'text')?.text || '';
      } else if (stream && typeof stream.on === 'function') {
        await new Promise((resolve, reject) => {
          stream.on('text', chunk => { text += chunk; });
          stream.on('end', resolve);
          stream.on('error', reject);
        });
      } else {
        const response = await this.client.messages.create(params);
        text = (response?.content || []).find(b => b.type === 'text')?.text || '';
      }
    } catch (e) {
      this.log.debug?.(`[channel-distill] stream failed (${e.message}), falling back to create()`);
      const response = await this.client.messages.create(params);
      text = (response?.content || []).find(b => b.type === 'text')?.text || '';
    }
    return text;
  }

  _promoteReusable(parsed, sourceSlug) {
    const registry = this.registry;
    const kbSlug = registry?.getGeneralKnowledgeSlug?.();
    const kb = kbSlug ? this.learner.getGraphDb?.(kbSlug) : null;
    if (!kb) return 0;
    const sourceGraph = registry?.get?.(sourceSlug);
    const sourceRole = _distillRole(sourceGraph);

    let promoted = 0;
    const upsertPerson = (personRaw) => {
      const result = syncPersonToGeneralKb({
        getGraphDb: this.learner.getGraphDb?.bind(this.learner),
        _graphRegistry: registry,
      }, personRaw, { source: SOURCE, sourceGraph: sourceSlug, sourceRole });
      if (result.synced && result.changed) {
        graphEvents.emit('change', { op: 'node:upsert', nodeId: result.nodeId, type: 'person', source: SOURCE });
      }
      return result.synced && result.changed;
    };

    const upsert = (nodeIdRaw, labelRaw, typeRaw, descriptionRaw, lessonRaw, aspectRaw) => {
      const clean = _sanitizeLesson(lessonRaw);
      if (!clean) return false;
      const type = String(typeRaw || 'concept').toLowerCase();
      if (!ALLOWED_TYPES.has(type)) return false;
      const id = _nodeId(nodeIdRaw || labelRaw);
      if (!id || id.startsWith('channel-') || id.startsWith('user-') || id.startsWith('person-')) return false;
      if (_looksChannelPrivate(`${id} ${labelRaw || ''} ${descriptionRaw || ''} ${clean}`)) return false;

      const label = String(labelRaw || id).slice(0, 120);
      const description = String(descriptionRaw || clean).replace(/\s+/g, ' ').slice(0, 500);
      const existing = kb.prepare('SELECT id, description FROM nodes WHERE id = ?').get(id);
      if (!existing) {
        kb.prepare(
          'INSERT INTO nodes (id, label, type, description, importance, mentions, provenance, extracted_with, extracted_at, extra) VALUES (?, ?, ?, ?, 6, 1, ?, ?, ?, ?)'
        ).run(id, label, type, description, 'general-kb', SOURCE, new Date().toISOString(), JSON.stringify({
          sourceScopedGraph: sourceSlug,
          sourceRole,
          sourceChannelGraph: sourceRole === 'channel' ? sourceSlug : undefined,
          sourceUserGraph: sourceRole === 'user' ? sourceSlug : undefined,
          confidence: 'conservative-auto',
        }));
      } else {
        kb.prepare('UPDATE nodes SET mentions = mentions + 1, updated = CURRENT_TIMESTAMP WHERE id = ?').run(id);
      }

      const source = `source: ${sourceRole}/${sourceSlug}`;
      const attr = `${clean} (${source})`;
      const sanitizedAspect = aspectRaw ? sanitizeAspectName(aspectRaw, 'notes') : null;
      const targetAspect = sanitizedAspect && sanitizedAspect !== 'reusable_lessons'
        ? sanitizedAspect
        : 'reusable_lessons';
      // Write under one canonical aspect instead of auto-stamping both
      // `reusable_lessons` (+3) AND `summary` (+2) on every distilled fact,
      // which previously pushed every trivia note past the `score >= 5`
      // High-Signal Reusable Knowledge playbook threshold.
      if (_aspectWithAttr(kb, id, targetAspect, attr, SOURCE)) {
        linkPromotedGeneralKbNode(kb, id, type, SOURCE);
        graphEvents.emit('change', { op: 'attribute:create', nodeId: id, aspect: targetAspect, content: attr, source: SOURCE });
        return true;
      }
      linkPromotedGeneralKbNode(kb, id, type, SOURCE);
      return false;
    };

    for (const skill of [
      ...(Array.isArray(parsed?.skills) ? parsed.skills : []),
      ...(Array.isArray(parsed?.createSkills) ? parsed.createSkills : []),
    ]) {
      const result = syncSkillToGeneralKb({ getGraphDb: this.learner.getGraphDb?.bind(this.learner), _graphRegistry: registry }, { ...skill, sharedSkill: false }, { source: SOURCE });
      if (result.synced && result.changed) promoted++;
    }
    for (const c of Array.isArray(parsed?.createNodes) ? parsed.createNodes : []) {
      const type = String(c?.type || 'concept').toLowerCase();
      if (type === 'skill') {
        const result = syncSkillToGeneralKb({ getGraphDb: this.learner.getGraphDb?.bind(this.learner), _graphRegistry: registry }, {
          slug: c.nodeId,
          title: c.label,
          summary: c.description,
          lessons: (Array.isArray(c?.aspects) ? c.aspects : []).flatMap(asp => Array.isArray(asp?.attributes) ? asp.attributes : []),
          sharedSkill: false,
        }, { source: SOURCE });
        if (result.synced && result.changed) promoted++;
        continue;
      }
      if (type === 'person') {
        if (upsertPerson(c)) promoted++;
        continue;
      }
      if (!ALLOWED_TYPES.has(type)) continue;
      for (const asp of Array.isArray(c?.aspects) ? c.aspects : []) {
        for (const attr of Array.isArray(asp?.attributes) ? asp.attributes : []) {
          if (upsert(c.nodeId, c.label, type, c.description, attr, asp.name)) promoted++;
        }
      }
    }
    for (const p of [
      ...(Array.isArray(parsed?.people) ? parsed.people : []),
      ...(Array.isArray(parsed?.updatePeople) ? parsed.updatePeople : []),
    ]) {
      if (upsertPerson(p)) promoted++;
    }
    for (const a of Array.isArray(parsed?.appendNotes) ? parsed.appendNotes : []) {
      const noteType = String(a?.type || a?.targetType || '').toLowerCase();
      if (noteType === 'person') {
        if (upsertPerson({
          nodeId: a.targetNodeId,
          label: a.label || a.targetLabel || a.targetNodeId,
          aspect: a.aspect,
          content: a.content,
        })) promoted++;
        continue;
      }
      if (upsert(a.targetNodeId, a.targetNodeId, 'concept', 'Reusable channel lesson', a.content, a.aspect)) promoted++;
    }

    try { registry.refreshStats(kbSlug); } catch {}
    return promoted;
  }

  _promoteDigestReusable(digest, sourceSlug) {
    const registry = this.registry;
    const sourceGraph = registry?.get?.(sourceSlug);
    const sourceRole = _distillRole(sourceGraph);
    const learner = { getGraphDb: this.learner.getGraphDb?.bind(this.learner), _graphRegistry: registry };
    const directNodes = [];
    let promoted = 0;

    const pickAspect = (node, names) => {
      const wanted = new Set(names.map(name => sanitizeAspectName(name, name)));
      const out = [];
      for (const [nameRaw, attrsRaw] of Object.entries(node.aspects || {})) {
        const name = sanitizeAspectName(nameRaw, 'notes');
        if (!wanted.has(name)) continue;
        for (const attr of Array.isArray(attrsRaw) ? attrsRaw : []) {
          if (attr) out.push(attr);
        }
      }
      return out;
    };

    for (const node of Array.isArray(digest) ? digest : []) {
      const type = String(node?.type || '').toLowerCase();
      if (DIRECT_PROMOTE_TYPES.has(type) || (type === 'tool' && String(node?.extractedWith || node?.extracted_with || '').trim() === 'save_tool')) {
        const aspects = Object.entries(node.aspects || {})
          .map(([name, attributes]) => ({
            name,
            attributes: (Array.isArray(attributes) ? attributes : [])
              .map(v => _sanitizeLesson(v))
              .filter(Boolean),
          }))
          .filter(asp => asp.attributes.length);
        if (aspects.length) {
          directNodes.push({
            nodeId: node.id,
            label: node.label || node.id,
            type,
            description: node.description || '',
            aspects,
          });
        }
        continue;
      }

      if (type === 'skill') {
        const skillSlug = String(node.id || '').replace(/^skill[-_]/i, '');
        const result = syncSkillToGeneralKb(learner, {
          slug: skillSlug || node.id,
          title: node.label || node.id,
          summary: node.description,
          applicability: pickAspect(node, ['applicability', 'when_to_use', 'whenToUse', 'use_cases'])[0],
          prerequisites: pickAspect(node, ['prerequisites', 'requirements', 'setup']),
          commands: pickAspect(node, ['commands', 'command', 'cli']),
          steps: pickAspect(node, ['steps', 'procedure', 'workflow', 'instructions']),
          replay: pickAspect(node, ['replay', 'replay_steps', 'replayCode', 'code', 'script', 'snippets']),
          examples: pickAspect(node, ['examples', 'example']),
          gotchas: pickAspect(node, ['gotchas', 'pitfalls', 'warnings']),
          validation: pickAspect(node, ['validation', 'verification', 'checks', 'tests']),
          lessons: pickAspect(node, ['lessons', 'notes']),
          sharedSkill: false,
        }, { source: SOURCE });
        if (result.synced && result.changed) promoted++;
        continue;
      }

      if (type === 'person') {
        const aspects = Object.entries(node.aspects || {})
          .map(([nameRaw, attrsRaw]) => {
            const name = sanitizeAspectName(nameRaw, 'shared_context');
            if (!DIRECT_PERSON_ASPECTS.has(name)) return null;
            const attributes = (Array.isArray(attrsRaw) ? attrsRaw : []).filter(Boolean);
            return attributes.length ? { name, attributes } : null;
          })
          .filter(Boolean);
        const result = syncPersonToGeneralKb(learner, {
          nodeId: node.id,
          label: node.label || node.id,
          description: node.description,
          aspects,
        }, { source: SOURCE, sourceGraph: sourceSlug, sourceRole });
        if (result.synced && result.changed) promoted++;
      }
    }

    for (const node of directNodes) {
      if (this._promoteReusable({ createNodes: [node] }, sourceSlug) > 0) promoted++;
    }
    return promoted;
  }
}

module.exports = { ChannelDistiller };
