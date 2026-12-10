'use strict';

/**
 * Give a session-made graph a name that says what it is about.
 *
 * A graph created from a session (a design project, for one) is named after the
 * first message, so a session that opened with "hello" is a graph called
 * "hello". During maintenance, once the graph has some content, the model is
 * asked for a short title and one-line description. It runs once per graph and
 * never touches a name a person chose.
 */

const AUTO_NAMED_ROLES = new Set(['design-project']);
const MIN_NODES = 3;
const NAME_MAX = 48;
const DESCRIPTION_MAX = 160;

/** True when the name is still the automatic one and nobody has renamed the graph. */
function needsName(graph) {
  if (!graph || graph.protected || graph.nameSource) return false;
  if (!AUTO_NAMED_ROLES.has(String(graph.role || ''))) return false;
  const name = String(graph.name || '').trim();
  const description = String(graph.description || '').trim();
  // The session's first message was used for both fields.
  return !!name && name === description;
}

function gatherContext(db, limit = 30) {
  const rows = db.prepare(`
    SELECT label, type, description FROM nodes
    WHERE type != 'self' AND id NOT LIKE 'ref-%' AND id NOT LIKE 'spore-%'
    ORDER BY importance DESC, mentions DESC, updated DESC
    LIMIT ?
  `).all(limit);
  return rows
    .filter(r => r.label)
    .map(r => `- ${String(r.label).slice(0, 80)} (${r.type || 'node'})${r.description ? `: ${String(r.description).replace(/\s+/g, ' ').slice(0, 160)}` : ''}`);
}

function cleanName(text) {
  let name = String(text || '').replace(/\s+/g, ' ').trim();
  name = name.replace(/^["'“”‘’`]+|["'“”‘’`.]+$/g, '').trim();
  if (name.length > NAME_MAX) name = name.slice(0, NAME_MAX).replace(/\s+\S*$/, '').trim();
  return name;
}

/** Pull { name, description } out of the model's reply, which should be JSON but may not be. */
function parseReply(text) {
  const raw = String(text || '').trim();
  const match = raw.match(/\{[\s\S]*\}/);
  if (match) {
    try {
      const parsed = JSON.parse(match[0]);
      return { name: cleanName(parsed.name), description: String(parsed.description || '').replace(/\s+/g, ' ').trim().slice(0, DESCRIPTION_MAX) };
    } catch { /* fall through to the first line */ }
  }
  // Not valid JSON: take a quoted name field if there is one, else the first real line (never a code fence).
  const field = raw.match(/"name"\s*:\s*"([^\n]*?)"\s*[,}\n]/);
  if (field) return { name: cleanName(field[1]), description: '' };
  const line = raw.split('\n').map(l => l.trim()).find(l => l && !l.startsWith('```') && !/^[{}\[\]]/.test(l)) || '';
  return { name: cleanName(line), description: '' };
}

async function nameGraph({ client, model, graph, db, registry, log = console } = {}) {
  if (!needsName(graph)) return { skipped: 'not-needed' };
  if (!client?.messages?.create || !model) return { skipped: 'no-model' };
  let lines;
  try { lines = gatherContext(db); } catch (e) { return { skipped: 'unreadable', error: e.message }; }
  if (lines.length < MIN_NODES) return { skipped: 'too-little-content' };

  const response = await client.messages.create({
    model,
    max_tokens: 200,
    system: 'You name memory graphs. Reply with JSON only: {"name": "...", "description": "..."}. The name is 2 to 5 words, title case, specific to the subject, with no quotes and no words like "graph", "memory" or "session". The description is one plain sentence under 140 characters.',
    messages: [{
      role: 'user',
      content: `This graph was created from a session whose first message was: "${String(graph.name).slice(0, 120)}". That is its current name, and it says nothing about the content.\n\nWhat the graph holds now:\n${lines.join('\n')}\n\nName it for what it is about.`,
    }],
  });
  const text = (response?.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n');
  const { name, description } = parseReply(text);
  if (!name || name.toLowerCase() === String(graph.name).trim().toLowerCase()) return { skipped: 'no-better-name' };

  const previous = graph.name;
  registry.rename(graph.slug, name, { source: 'maintenance' });
  if (description) { try { registry.describe(graph.slug, description); } catch (e) { log.warn?.(`[graph-namer] describe failed for ${graph.slug}: ${e.message}`); } }
  log.info?.(`[graph-namer] ${graph.slug}: "${previous}" → "${name}"`);
  return { renamed: true, previous, name, description };
}

module.exports = { needsName, gatherContext, cleanName, parseReply, nameGraph, AUTO_NAMED_ROLES };
