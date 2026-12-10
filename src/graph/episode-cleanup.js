'use strict';

/**
 * episode-cleanup.js — undo learner memory for deleted conversation turns.
 *
 * When a user deletes a message (or rewinds the conversation), the raw
 * learner episodes recorded for those turns — and any facts the learner
 * extracted from them — must go with them. Otherwise a refusal the user
 * deleted keeps resurfacing through episodic recall and extracted facts.
 *
 * The module is deliberately conservative: an episode is only removed when
 * its stored `User:` / `Assistant:` text matches a deleted turn AND (when
 * timestamps are available) it was observed close to the deleted rows.
 * Short messages ("yes", "go ahead") additionally require a tight timestamp
 * window plus a matching session id, so an unrelated older "yes" is never
 * swept up.
 */

const { DatabaseSync } = require('node:sqlite');

const WINDOW_PAD_MS = 15 * 60 * 1000;
const TIGHT_PAD_MS = 5 * 60 * 1000;
const SHORT_USER_CHARS = 20;
const SHORT_ASSISTANT_CHARS = 25;
const PREFIX_CHARS = 200;
const MIN_PREFIX_CHARS = 20;
const SKIP_ROLES = new Set(['general_kb', 'design_kb', 'design-project']);
const SKIP_SLUGS = new Set(['spore-knowledge-base', 'persona-knowledge-base']);

function quietLog(log) {
  return log || { info() {}, warn() {}, error() {}, debug() {} };
}

function normalize(text) {
  return String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
}

/** Large user messages are stored behind an artifact note; the learner saw the raw text. */
function stripArtifactNote(text) {
  return String(text == null ? '' : text).replace(/^\[Full content saved to [^\]]*\]\s*/, '');
}

function rowBlocks(row) {
  const raw = row?.content;
  if (typeof raw !== 'string') return null;
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return null; }
  if (Array.isArray(parsed)) return parsed;
  if (parsed && typeof parsed === 'object' && parsed.type) return [parsed];
  return null;
}

/** Plain text of a stored message row (JSON content arrays contribute their text blocks). */
function extractRowText(row) {
  const raw = row?.content;
  if (typeof raw !== 'string') return '';
  const blocks = rowBlocks(row);
  if (!blocks) return raw;
  return blocks.filter(b => b?.type === 'text' && b.text).map(b => b.text).join('\n');
}

function rowToolResultIds(row) {
  const blocks = rowBlocks(row);
  if (!blocks) return [];
  return blocks.filter(b => b?.type === 'tool_result' && b.tool_use_id).map(b => b.tool_use_id);
}

/** Parse SQLite ('YYYY-MM-DD HH:MM:SS', UTC) and ISO timestamps to epoch ms. */
function parseTime(value) {
  if (value == null) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const raw = String(value).trim();
  if (!raw) return null;
  let candidate = raw;
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/.test(raw)) {
    candidate = raw.replace(' ', 'T') + 'Z';
  }
  const ms = Date.parse(candidate);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Group deleted rows into the exchanges the learner would have seen:
 * plain user prompts, assistant replies, and user→assistant turn pairs.
 */
function buildDeletedExchanges(deletedRows) {
  const rows = (Array.isArray(deletedRows) ? deletedRows : [])
    .filter(Boolean)
    .slice()
    .sort((a, b) => Number(a.id) - Number(b.id));

  const userTexts = [];
  const assistantTexts = [];
  const pairs = [];
  let current = null;

  for (const row of rows) {
    const text = normalize(stripArtifactNote(extractRowText(row)));
    if (!text) continue;
    const isUserPrompt = row.role === 'user' && rowToolResultIds(row).length === 0 && !row.tool_use_id;
    if (isUserPrompt) {
      userTexts.push(text);
      current = { userText: text, assistantText: '' };
      pairs.push(current);
    } else if (row.role === 'assistant') {
      assistantTexts.push(text);
      if (current) current.assistantText = current.assistantText ? `${current.assistantText}\n${text}` : text;
    }
  }

  const times = rows.map(r => parseTime(r.created)).filter(t => t != null);
  return {
    rows,
    userTexts,
    assistantTexts,
    pairs,
    minMs: times.length ? Math.min(...times) : null,
    maxMs: times.length ? Math.max(...times) : null,
  };
}

/** session_id values the learner may have used for this conversation. */
function sessionHints(sessionKey, sessionMeta) {
  const hints = new Set();
  const add = (value) => {
    const s = String(value == null ? '' : value).trim().toLowerCase();
    if (s) hints.add(s);
  };
  const key = String(sessionKey || '');
  add(key);
  if (key.startsWith('channel:')) add(key.slice('channel:'.length));
  if (key.startsWith('webchat:')) {
    add('web:chat');
    add(key.split(':').slice(0, 2).join(':'));
  }
  const meta = sessionMeta?.metadata || sessionMeta || {};
  const cliMeta = meta?.cliMeta || null;
  if (cliMeta) {
    add(cliMeta.sessionId);
    add(cliMeta.user);
    add(cliMeta.userId);
    add(cliMeta.project);
    if (cliMeta.user) add(`cli:${cliMeta.user}`);
  }
  const cliMatch = /cli:([^@]+)@/.exec(key);
  if (cliMatch) {
    add(`cli:${cliMatch[1]}`);
    add(cliMatch[1]);
  }
  add('web:control-panel');
  add('web:chat');
  add('control-panel');
  return [...hints];
}

function parseEpisodeContent(content) {
  const raw = String(content == null ? '' : content);
  const lines = raw.split('\n');
  let assistantIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith('Assistant: ')) { assistantIdx = i; break; }
  }
  const userPart = assistantIdx === -1 ? raw : lines.slice(0, assistantIdx).join('\n');
  const assistantPart = assistantIdx === -1 ? '' : lines.slice(assistantIdx).join('\n');
  return {
    user: userPart.startsWith('User: ') ? normalize(userPart.slice(6)) : null,
    assistant: assistantPart.startsWith('Assistant: ') ? normalize(assistantPart.slice(11)) : null,
  };
}

/** Episode side vs deleted text: exact, or a shared leading prefix of ≥20 chars. */
function sideMatches(episodeSide, deletedText) {
  if (!episodeSide || !deletedText) return false;
  if (episodeSide === deletedText) return true;
  const d = deletedText.slice(0, PREFIX_CHARS);
  const e = episodeSide.slice(0, PREFIX_CHARS);
  if (d.length >= MIN_PREFIX_CHARS && episodeSide.startsWith(d)) return true;
  if (e.length >= MIN_PREFIX_CHARS && deletedText.startsWith(e)) return true;
  return false;
}

function hintMatches(sessionId, hints) {
  if (!hints || hints.length === 0) return true;
  const sid = String(sessionId == null ? '' : sessionId).trim().toLowerCase();
  if (!sid) return false;
  return hints.some(h => sid === h || sid.includes(h));
}

function makeMatcher(deleted, hints) {
  const inWindow = (epMs, pad) => {
    if (deleted.minMs == null || deleted.maxMs == null || epMs == null) return null;
    return epMs >= deleted.minMs - pad && epMs <= deleted.maxMs + pad;
  };

  return function episodeMatches(episode) {
    const { user, assistant } = parseEpisodeContent(episode.content);
    if (!user && !assistant) return false;
    const epMs = parseTime(episode.observed_at);
    const loose = inWindow(epMs, WINDOW_PAD_MS);
    if (loose === false) return false;
    const tight = inWindow(epMs, TIGHT_PAD_MS) === true && hintMatches(episode.session_id, hints);

    for (const pair of deleted.pairs) {
      const userOk = !!pair.userText && sideMatches(user, pair.userText);
      const assistantOk = !!pair.assistantText && sideMatches(assistant, pair.assistantText);
      if (!userOk || !assistantOk) continue;
      const shortSide = pair.userText.length < SHORT_USER_CHARS
        || pair.assistantText.length < SHORT_ASSISTANT_CHARS;
      if (shortSide && !tight) continue;
      return true;
    }

    for (const text of deleted.userTexts) {
      if (!sideMatches(user, text)) continue;
      if (text.length < SHORT_USER_CHARS) {
        if (user !== text || !tight) continue;
      }
      return true;
    }

    for (const text of deleted.assistantTexts) {
      if (!sideMatches(assistant, text)) continue;
      if (text.length < SHORT_ASSISTANT_CHARS) {
        if (assistant !== text || !tight) continue;
      }
      return true;
    }

    return false;
  };
}

/** A queued (not yet extracted) learner entry that belongs to a deleted turn. */
function pendingEntryMatches(entry, deleted) {
  const user = normalize(entry?.userMessage);
  const assistant = normalize(entry?.assistantResponse);
  for (const pair of deleted.pairs) {
    if (pair.userText && sideMatches(user, pair.userText)
      && (!pair.assistantText || sideMatches(assistant, pair.assistantText))) return true;
  }
  for (const text of deleted.userTexts) {
    if (!sideMatches(user, text)) continue;
    if (text.length < SHORT_USER_CHARS && user !== text) continue;
    return true;
  }
  for (const text of deleted.assistantTexts) {
    if (!sideMatches(assistant, text)) continue;
    if (text.length < SHORT_ASSISTANT_CHARS && assistant !== text) continue;
    return true;
  }
  return false;
}

function tableExists(db, name) {
  try {
    return !!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name);
  } catch { return false; }
}

function columnNames(db, table) {
  try { return db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name); } catch { return []; }
}

function fetchEpisodesByIds(db, ids) {
  const out = [];
  for (let i = 0; i < ids.length; i += 200) {
    const chunk = ids.slice(i, i + 200);
    const marks = chunk.map(() => '?').join(',');
    try {
      out.push(...db.prepare(`SELECT id, session_id, content, observed_at FROM episodes WHERE id IN (${marks})`).all(...chunk));
    } catch { /* table shape differs — skip this chunk */ }
  }
  return out;
}

function candidateEpisodes(db, deleted) {
  if (deleted.minMs == null || deleted.maxMs == null) {
    return db.prepare('SELECT id, session_id, content, observed_at FROM episodes').all();
  }
  const meta = db.prepare('SELECT id, observed_at FROM episodes').all();
  const inRange = [];
  const unknown = [];
  for (const row of meta) {
    const ms = parseTime(row.observed_at);
    if (ms == null) { unknown.push(row.id); continue; }
    if (ms >= deleted.minMs - WINDOW_PAD_MS && ms <= deleted.maxMs + WINDOW_PAD_MS) inRange.push(row.id);
  }
  const ids = [...new Set([...inRange, ...unknown])];
  return ids.length ? fetchEpisodesByIds(db, ids) : [];
}

function deleteAttributeRow(db, attributeId, ctx, out) {
  if (ctx.hasHints) {
    let hints = [];
    try { hints = db.prepare('SELECT id, hint FROM hints WHERE attribute_id = ?').all(attributeId); } catch { hints = []; }
    for (const hint of hints) {
      if (ctx.hasHintsFts) {
        try {
          db.prepare("INSERT INTO hints_fts(hints_fts, rowid, hint) VALUES('delete', ?, ?)").run(hint.id, hint.hint);
        } catch {
          try { db.prepare('DELETE FROM hints_fts WHERE rowid = ?').run(hint.id); } catch { /* FTS shape unknown */ }
        }
      }
      try { db.prepare('DELETE FROM hints WHERE id = ?').run(hint.id); out.hintsDeleted++; } catch { /* best effort */ }
    }
  }
  if (ctx.hasAttrFts) {
    try { db.prepare('DELETE FROM attr_fts WHERE rowid = ?').run(attributeId); } catch { /* best effort */ }
  }
  if (ctx.hasAttrHistory) {
    try { db.prepare('DELETE FROM attribute_history WHERE attribute_id = ?').run(attributeId); } catch { /* best effort */ }
  }
  db.prepare('DELETE FROM attributes WHERE id = ?').run(attributeId);
}

function sessionNodeIdFromKey(sessionKey, sessionMeta) {
  const key = String(sessionKey || '').trim();
  const channelMatch = /^(?:(?:shared|private):)?channel:(.+)$/.exec(key);
  if (channelMatch) return 'session-' + channelMatch[1];
  const cliSid = sessionMeta?.metadata?.cliMeta?.sessionId || sessionMeta?.cliMeta?.sessionId || null;
  if (cliSid) return 'session-' + String(cliSid).trim();
  return null;
}

/**
 * Parse a session-graph `rounds` breadcrumb:
 *   `turn N | user: "<snip>" | tools: ... | files: ... | reply: "<snip>"`
 */
function parseRoundContent(content) {
  const raw = String(content == null ? '' : content);
  const userMatch = /\|\s*user:\s*"([\s\S]*?)"\s*\|\s*tools:/.exec(raw);
  const replyMatch = /\|\s*reply:\s*"([\s\S]*)"\s*$/.exec(raw);
  const stripEllipsis = (s) => normalize(String(s || '').replace(/…$/, ''));
  return {
    user: userMatch ? stripEllipsis(userMatch[1]) : null,
    reply: replyMatch && replyMatch[1] !== '(no text)' ? stripEllipsis(replyMatch[1]) : null,
  };
}

/**
 * Parse a project-node `recent_activity` entry:
 *   `<ISO ts> — <user snippet>[ [N tool calls: ...]]`
 */
function parseRecentActivityContent(content) {
  const raw = String(content == null ? '' : content).trim();
  const sep = raw.indexOf(' — ');
  if (sep === -1) return { tsMs: null, text: normalize(raw) };
  const tsMs = parseTime(raw.slice(0, sep));
  const body = raw.slice(sep + 3).replace(/\s*\[\d+\s+tool calls:[^\]]*\]\s*$/, '');
  return { tsMs, text: normalize(body) };
}

/**
 * Remove session-graph `rounds` and project `recent_activity` breadcrumbs that
 * correspond to the deleted turns. Unlike learner facts, these are written with
 * `source_episode_id = NULL` on every turn, so leaving them behind causes
 * deleted turns (including verbatim replies) to be re-injected on the next turn.
 */
function cleanSessionBreadcrumbs(db, deleted, sessionNodeId, ctx, out) {
  if (!tableExists(db, 'attributes') || !tableExists(db, 'aspects')) return;

  const inWindow = (ms, pad) => {
    if (deleted.minMs == null || deleted.maxMs == null || ms == null) return null;
    return ms >= deleted.minMs - pad && ms <= deleted.maxMs + pad;
  };

  // 1. Session node `rounds` aspect (scoped to this session node when known).
  let roundRows = [];
  try {
    roundRows = sessionNodeId
      ? db.prepare(
        "SELECT a.id, a.content, a.created FROM attributes a JOIN aspects asp ON asp.id = a.aspect_id WHERE asp.node_id = ? AND asp.name = 'rounds'"
      ).all(sessionNodeId)
      : db.prepare(
        "SELECT a.id, a.content, a.created FROM attributes a JOIN aspects asp ON asp.id = a.aspect_id WHERE asp.name = 'rounds'"
      ).all();
  } catch { roundRows = []; }

  for (const row of roundRows) {
    const rowMs = parseTime(row.created);
    if (inWindow(rowMs, WINDOW_PAD_MS) === false) continue;
    const { user, reply } = parseRoundContent(row.content);
    if (!user && !reply) continue;
    const tight = inWindow(rowMs, TIGHT_PAD_MS) === true;

    let matched = false;
    for (const pair of deleted.pairs) {
      const userOk = !!pair.userText && sideMatches(user, pair.userText);
      const replyOk = !!pair.assistantText && sideMatches(reply, pair.assistantText);
      if (userOk && replyOk) {
        const shortSide = pair.userText.length < SHORT_USER_CHARS || pair.assistantText.length < SHORT_ASSISTANT_CHARS;
        if (!shortSide || tight || sessionNodeId) { matched = true; break; }
      }
    }
    if (!matched) {
      for (const text of deleted.userTexts) {
        if (!sideMatches(user, text)) continue;
        if (text.length < SHORT_USER_CHARS && (user !== text || (!tight && !sessionNodeId))) continue;
        matched = true;
        break;
      }
    }
    if (!matched) {
      for (const text of deleted.assistantTexts) {
        if (!sideMatches(reply, text)) continue;
        if (text.length < SHORT_ASSISTANT_CHARS && (reply !== text || (!tight && !sessionNodeId))) continue;
        matched = true;
        break;
      }
    }
    if (matched) {
      deleteAttributeRow(db, row.id, ctx, out);
      out.attributesDeleted++;
      out.roundsDeleted++;
    }
  }

  // 2. Project node `recent_activity` entries.
  let actRows = [];
  try {
    actRows = db.prepare(
      "SELECT a.id, a.content, a.created FROM attributes a JOIN aspects asp ON asp.id = a.aspect_id WHERE asp.name = 'recent_activity'"
    ).all();
  } catch { actRows = []; }

  for (const row of actRows) {
    const { tsMs, text } = parseRecentActivityContent(row.content);
    if (!text) continue;
    const rowMs = tsMs ?? parseTime(row.created);
    if (inWindow(rowMs, WINDOW_PAD_MS) === false) continue;
    const tight = inWindow(rowMs, TIGHT_PAD_MS) === true;

    let matched = false;
    for (const u of deleted.userTexts) {
      if (!sideMatches(text, u)) continue;
      if (u.length < SHORT_USER_CHARS && (text !== u || !tight)) continue;
      matched = true;
      break;
    }
    if (matched) {
      deleteAttributeRow(db, row.id, ctx, out);
      out.attributesDeleted++;
      out.recentActivityDeleted++;
    }
  }
}

function cleanGraphDb(db, slug, deleted, hints, log, sessionNodeId = null) {
  const out = {
    slug,
    episodesDeleted: 0,
    attributesDeleted: 0,
    attributesReverted: 0,
    hintsDeleted: 0,
    historyRowsDeleted: 0,
    roundsDeleted: 0,
    recentActivityDeleted: 0,
  };
  if (!db) return out;

  const hasEpisodes = tableExists(db, 'episodes');
  let matches = [];
  if (hasEpisodes) {
    let rows = [];
    try { rows = candidateEpisodes(db, deleted); } catch (e) {
      log.warn?.(`[episode-cleanup] Could not read episodes in "${slug}": ${e.message}`);
      rows = [];
    }
    matches = rows.filter(makeMatcher(deleted, hints));
  }

  const ctx = {
    hasAttrHistory: tableExists(db, 'attribute_history'),
    hasHints: tableExists(db, 'hints'),
    hasHintsFts: tableExists(db, 'hints_fts'),
    hasAttrFts: tableExists(db, 'attr_fts'),
    hasProcessed: tableExists(db, 'learner_processed'),
    hasEpisodesFts: tableExists(db, 'episodes_fts'),
    attrCols: tableExists(db, 'attributes') ? columnNames(db, 'attributes') : [],
    histCols: tableExists(db, 'attribute_history') ? columnNames(db, 'attribute_history') : [],
  };

  db.exec('BEGIN');
  try {
    for (const episode of matches) {
      const epId = Number(episode.id);

      // 1. Facts this episode overwrote: put the previous content back.
      if (ctx.hasAttrHistory) {
        const history = db.prepare('SELECT * FROM attribute_history WHERE source_episode_id = ? ORDER BY id DESC').all(epId);
        for (const row of history) {
          const attr = ctx.attrCols.length
            ? db.prepare('SELECT id, content, source_episode_id FROM attributes WHERE id = ?').get(row.attribute_id)
            : null;
          if (attr && Number(attr.source_episode_id) === epId) {
            if (row.old_content != null) {
              const sets = ['content = ?'];
              const params = [row.old_content];
              if (ctx.attrCols.includes('source_episode_id')) {
                sets.push('source_episode_id = ?');
                params.push(ctx.histCols.includes('old_episode_id') ? (row.old_episode_id ?? null) : null);
              }
              if (ctx.attrCols.includes('updated_at')) sets.push('updated_at = CURRENT_TIMESTAMP');
              db.prepare(`UPDATE attributes SET ${sets.join(', ')} WHERE id = ?`).run(...params, row.attribute_id);
              out.attributesReverted++;
            } else {
              deleteAttributeRow(db, row.attribute_id, ctx, out);
              out.attributesDeleted++;
            }
          }
          db.prepare('DELETE FROM attribute_history WHERE id = ?').run(row.id);
          out.historyRowsDeleted++;
        }
        db.prepare('DELETE FROM attribute_history WHERE source_episode_id = ?').run(epId);
        if (ctx.histCols.includes('old_episode_id')) {
          db.prepare('DELETE FROM attribute_history WHERE old_episode_id = ?').run(epId);
        }
      }

      // 2. Facts this episode created: drop them (and their hints / FTS rows).
      if (ctx.attrCols.includes('source_episode_id')) {
        const created = db.prepare('SELECT id FROM attributes WHERE source_episode_id = ?').all(epId);
        for (const attr of created) {
          deleteAttributeRow(db, attr.id, ctx, out);
          out.attributesDeleted++;
        }
      }

      if (ctx.hasProcessed) db.prepare('DELETE FROM learner_processed WHERE episode_id = ?').run(epId);
      if (ctx.hasEpisodesFts) {
        try { db.prepare('DELETE FROM episodes_fts WHERE rowid = ?').run(epId); } catch { /* best effort */ }
      }
      db.prepare('DELETE FROM episodes WHERE id = ?').run(epId);
      out.episodesDeleted++;
    }

    // 3. Session-graph breadcrumbs (`rounds` on the session node and
    //    `recent_activity` on the project node), which have no source_episode_id.
    cleanSessionBreadcrumbs(db, deleted, sessionNodeId, ctx, out);

    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
    log.warn?.(`[episode-cleanup] Cleanup failed in "${slug}": ${e.message}`);
    return { ...out, episodesDeleted: 0, attributesDeleted: 0, attributesReverted: 0, hintsDeleted: 0, historyRowsDeleted: 0, roundsDeleted: 0, recentActivityDeleted: 0 };
  }

  return out;
}

function collectGraphDbs({ graphRegistry, learner, activeGraphDb, log }) {
  const seen = new Set();
  const list = [];
  const add = (slug, db, closeAfter = false) => {
    if (!db || seen.has(db)) return;
    seen.add(db);
    list.push({ slug, db, closeAfter });
  };

  add('active', activeGraphDb);
  if (learner?.db) add('default', learner.db);
  for (const [slug, db] of Object.entries(learner?._sharedDbs || {})) add(slug, db);
  for (const [slug, db] of Object.entries(learner?._graphDbs || {})) add(slug, db);

  let entries = [];
  try { entries = graphRegistry?.list?.() || []; } catch { entries = []; }
  for (const entry of entries) {
    const slug = entry?.slug;
    if (!slug || SKIP_SLUGS.has(slug)) continue;
    if (SKIP_ROLES.has(String(entry.role || '').toLowerCase())) continue;
    let db = null;
    try { db = learner?.getGraphDb?.(slug) || null; } catch { db = null; }
    if (db) { add(slug, db); continue; }
    const dbPath = entry.dbPath || graphRegistry?.getDbPath?.(slug);
    if (!dbPath) continue;
    try {
      const opened = new DatabaseSync(dbPath);
      opened.exec('PRAGMA busy_timeout=5000');
      add(slug, opened, true);
    } catch (e) {
      log.warn?.(`[episode-cleanup] Could not open graph "${slug}": ${e.message}`);
    }
  }
  return list;
}

function purgePendingLearnerEntries(learner, deleted, log) {
  const queue = learner?._queue;
  if (!Array.isArray(queue) || queue.length === 0) return 0;
  let purged = 0;
  const keep = [];
  for (const entry of queue) {
    const batch = Array.isArray(entry?.batch) ? entry.batch : null;
    if (!batch) { keep.push(entry); continue; }
    const remaining = batch.filter(item => !pendingEntryMatches(item, deleted));
    purged += batch.length - remaining.length;
    if (remaining.length) keep.push({ ...entry, batch: remaining });
  }
  if (purged > 0) {
    try { queue.splice(0, queue.length, ...keep); } catch { /* frozen queue — leave it */ }
    log.info?.(`[episode-cleanup] Dropped ${purged} pending learner exchange(s) for deleted messages`);
  }
  return purged;
}

/**
 * Remove learner episodes and extracted facts for deleted conversation rows.
 *
 * @param {object} opts
 * @param {Array} opts.deletedRows   rows as returned by SessionManager.deleteMessages
 * @param {string} [opts.sessionKey]
 * @param {object} [opts.sessionMeta]
 * @param {object} [opts.graphRegistry]
 * @param {object} [opts.learner]
 * @param {object} [opts.activeGraphDb]
 * @param {object} [opts.log]
 */
function cleanEpisodesForDeletedMessages({ deletedRows, sessionKey = null, sessionMeta = null, graphRegistry = null, learner = null, activeGraphDb = null, log = null } = {}) {
  const logger = quietLog(log);
  const summary = {
    episodesDeleted: 0,
    attributesDeleted: 0,
    attributesReverted: 0,
    hintsDeleted: 0,
    historyRowsDeleted: 0,
    pendingPurged: 0,
    graphsTouched: [],
  };

  const deleted = buildDeletedExchanges(deletedRows);
  if (deleted.userTexts.length === 0 && deleted.assistantTexts.length === 0) return summary;

  const hints = sessionHints(sessionKey, sessionMeta);
  const sessionNodeId = sessionNodeIdFromKey(sessionKey, sessionMeta);
  const graphs = collectGraphDbs({ graphRegistry, learner, activeGraphDb, log: logger });

  for (const { slug, db, closeAfter } of graphs) {
    let result;
    try {
      result = cleanGraphDb(db, slug, deleted, hints, logger, sessionNodeId);
    } catch (e) {
      logger.warn?.(`[episode-cleanup] Skipped graph "${slug}": ${e.message}`);
      continue;
    } finally {
      if (closeAfter) { try { db.close(); } catch { /* best effort */ } }
    }
    summary.episodesDeleted += result.episodesDeleted;
    summary.attributesDeleted += result.attributesDeleted;
    summary.attributesReverted += result.attributesReverted;
    summary.hintsDeleted += result.hintsDeleted;
    summary.historyRowsDeleted += result.historyRowsDeleted;
    summary.roundsDeleted = (summary.roundsDeleted || 0) + (result.roundsDeleted || 0);
    summary.recentActivityDeleted = (summary.recentActivityDeleted || 0) + (result.recentActivityDeleted || 0);
    if (result.episodesDeleted || result.attributesDeleted || result.attributesReverted) {
      summary.graphsTouched.push({
        slug,
        episodesDeleted: result.episodesDeleted,
        attributesDeleted: result.attributesDeleted,
        attributesReverted: result.attributesReverted,
      });
    }
  }

  summary.pendingPurged = purgePendingLearnerEntries(learner, deleted, logger);

  if (summary.episodesDeleted || summary.attributesDeleted || summary.attributesReverted) {
    logger.info?.(`[episode-cleanup] Removed ${summary.episodesDeleted} episode(s), ${summary.attributesDeleted} fact(s), reverted ${summary.attributesReverted} fact(s) for ${sessionKey || 'session'}`);
  }
  return summary;
}

module.exports = {
  cleanEpisodesForDeletedMessages,
  // exported for tests
  buildDeletedExchanges,
  parseEpisodeContent,
  sessionHints,
  parseTime,
};
