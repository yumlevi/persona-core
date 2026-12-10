/**
 * sessions.js — Session Manager
 *
 * SQLite-backed conversation history per channel/user. Storage layer
 * only: insert / select / delete + a maxSessionMessages hard cap on
 * insert. Token-aware smart compaction lives in agent/loop.js — see
 * AgentLoop._compactHistory.
 *
 * Session key format:
 *   channel:{channelId}  — guild channel sessions
 *   dm:{userId}          — direct message sessions
 */

const graphEvents = require('../graph/events');

const { DatabaseSync } = require('node:sqlite');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

// SessionManager owns dumb storage: insert/select/delete + a
// maxSessionMessages hard cap. Smart compaction (head/tail protect,
// LLM summary, model-aware budgets) lives in agent/loop.js so the
// model-routing and prompt-mode context that drives those decisions
// stays at one layer.

const TOOL_RESULT_TRUNC_MARKER = '... [truncated, was ';

// DB row id carried on loaded messages. A symbol key survives `{ ...msg }`
// clones but never reaches JSON (provider requests, stored content).
const ROW_ID = Symbol('sessionRowId');
function messageRowId(msg) {
  const id = msg && typeof msg === 'object' ? msg[ROW_ID] : null;
  return Number.isInteger(id) ? id : null;
}
function attachMessageRowId(msg, rowId) {
  const id = typeof rowId === 'bigint' ? Number(rowId) : Number(rowId);
  if (msg && typeof msg === 'object' && Number.isInteger(id) && id > 0) {
    msg[ROW_ID] = id;
  }
  return msg;
}

/** Structured content blocks of a stored row, or null when it is plain text. */
function rowBlocks(row) {
  const raw = row?.content;
  if (typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed;
    if (parsed && typeof parsed === 'object' && parsed.type) return [parsed];
    return null;
  } catch {
    return null;
  }
}

function rowToolUseIds(row) {
  const blocks = rowBlocks(row);
  if (!blocks) return [];
  return blocks.filter(b => b?.type === 'tool_use' && b.id).map(b => b.id);
}

function rowToolResultIds(row) {
  const blocks = rowBlocks(row);
  if (!blocks) return [];
  return blocks.filter(b => b?.type === 'tool_result' && b.tool_use_id).map(b => b.tool_use_id);
}

function rowText(row) {
  const raw = row?.content;
  if (typeof raw !== 'string') return '';
  const blocks = rowBlocks(row);
  if (!blocks) return raw;
  return blocks.filter(b => b?.type === 'text' && b.text).map(b => b.text).join('\n');
}

/** A tool round-trip row: an assistant tool_use or the user tool_result answering it. */
function isToolRow(row) {
  return rowToolUseIds(row).length > 0 || rowToolResultIds(row).length > 0 || !!row?.tool_use_id;
}

/** A typed user prompt (never a tool_result carrier). */
function isPlainUserRow(row) {
  return row?.role === 'user' && rowToolResultIds(row).length === 0 && !row.tool_use_id;
}

/**
 * Cut one consumed tool result down to `maxLength` chars. Shared by the DB
 * pass below and the agent loop's in-memory pass so both produce the same
 * bytes. Returns the input unchanged when it is short enough or already cut.
 */
function truncateToolResultText(content, maxLength) {
  if (typeof content !== 'string') return content;
  // Results barely over the limit are left alone: the marker would make
  // them longer while cutting the tail.
  if (content.length <= maxLength + 100) return content;
  if (content.includes(TOOL_RESULT_TRUNC_MARKER)) return content;
  return content.substring(0, maxLength) + TOOL_RESULT_TRUNC_MARKER + content.length + ' chars]';
}

class SessionManager {
  constructor(config, logger, learner) {
    this.config = config;
    this.log = logger;
    this.learner = learner || null;
    this.db = null;
  }
  
  /**
   * Initialize session database
   */
  init() {
    try {
      this.db = new DatabaseSync(this.config.sessionDbPath);
      this.db.exec('PRAGMA journal_mode=WAL');
      this.db.exec('PRAGMA busy_timeout=5000');
      this._ensureSchema();
      this.log.info(`Session manager initialized at ${this.config.sessionDbPath}`);
      return true;
    } catch (e) {
      this.log.error('Failed to initialize session database:', e.message);
      return false;
    }
  }
  
  /**
   * Create schema if needed
   */
  _ensureSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        key TEXT PRIMARY KEY,
        created DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated DATETIME DEFAULT CURRENT_TIMESTAMP,
        metadata TEXT DEFAULT '{}'
      );
      
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_key TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        tool_use_id TEXT,
        tool_name TEXT,
        created DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (session_key) REFERENCES sessions(key)
      );
      
      CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_key);
      CREATE INDEX IF NOT EXISTS idx_messages_created ON messages(created);
            CREATE TABLE IF NOT EXISTS session_lineage (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_key TEXT NOT NULL,
        message_count INTEGER NOT NULL,
        created DATETIME DEFAULT CURRENT_TIMESTAMP,
        compacted_from TEXT,
        FOREIGN KEY (session_key) REFERENCES sessions(key)
      );
      
      CREATE INDEX IF NOT EXISTS idx_lineage_session ON session_lineage(session_key);
      CREATE INDEX IF NOT EXISTS idx_lineage_compacted ON session_lineage(compacted_from);

      CREATE TABLE IF NOT EXISTS session_compactions (
        session_key TEXT PRIMARY KEY,
        upto_id     INTEGER NOT NULL,
        head        TEXT NOT NULL DEFAULT '[]',
        summary_message TEXT NOT NULL,
        summary     TEXT,
        dropped     INTEGER NOT NULL DEFAULT 0,
        created     INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS wakeups (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        session_key TEXT NOT NULL,
        channel_id  TEXT,
        channel_name TEXT,
        user_id     TEXT,
        user_name   TEXT,
        user_role   TEXT,
        platform    TEXT,
        is_dm       INTEGER NOT NULL DEFAULT 1,
        project_context TEXT,
        memory_envelope TEXT,
        fire_at     INTEGER NOT NULL,
        prompt      TEXT NOT NULL,
        reason      TEXT,
        created     INTEGER NOT NULL,
        fired       INTEGER NOT NULL DEFAULT 0,
        fired_at    INTEGER,
        failed      INTEGER NOT NULL DEFAULT 0,
        error       TEXT,
        queue_job_id TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_wakeups_fire_at ON wakeups(fire_at, fired);

      CREATE TABLE IF NOT EXISTS runtime_jobs (
        id            TEXT PRIMARY KEY,
        kind          TEXT NOT NULL,
        lane          TEXT NOT NULL,
        priority      INTEGER NOT NULL DEFAULT 1,
        status        TEXT NOT NULL DEFAULT 'queued',
        session_key   TEXT,
        route         TEXT,
        graph         TEXT,
        run_at        INTEGER NOT NULL,
        attempts      INTEGER NOT NULL DEFAULT 0,
        max_attempts  INTEGER NOT NULL DEFAULT 1,
        payload       TEXT NOT NULL,
        result        TEXT,
        error         TEXT,
        created_at    INTEGER NOT NULL,
        updated_at    INTEGER NOT NULL,
        started_at    INTEGER,
        completed_at  INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_runtime_jobs_ready ON runtime_jobs(status, run_at, priority);
      CREATE INDEX IF NOT EXISTS idx_runtime_jobs_session ON runtime_jobs(session_key, status);
      CREATE INDEX IF NOT EXISTS idx_runtime_jobs_kind ON runtime_jobs(kind, status);

      CREATE TABLE IF NOT EXISTS tasks (
        id           TEXT PRIMARY KEY,
        subject      TEXT NOT NULL,
        description  TEXT,
        status       TEXT NOT NULL DEFAULT 'pending',
        owner        TEXT,
        blocked_by   TEXT,
        result       TEXT,
        channel_id   TEXT,
        session_key  TEXT,
        user_id      TEXT,
        priority     INTEGER NOT NULL DEFAULT 3,
        created      INTEGER NOT NULL,
        updated      INTEGER NOT NULL,
        completed    INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_tasks_status  ON tasks(status);
      CREATE INDEX IF NOT EXISTS idx_tasks_session ON tasks(session_key);

      CREATE TABLE IF NOT EXISTS task_comments (
        id       INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id  TEXT NOT NULL,
        author   TEXT NOT NULL,
        body     TEXT NOT NULL,
        created  INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_task_comments_task ON task_comments(task_id);

      CREATE TABLE IF NOT EXISTS plan_proposals (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        session_key TEXT NOT NULL,
        sequence    INTEGER NOT NULL,
        tool        TEXT NOT NULL,
        input       TEXT NOT NULL,
        summary     TEXT,
        status      TEXT NOT NULL DEFAULT 'pending',
        result      TEXT,
        error       TEXT,
        created     INTEGER NOT NULL,
        applied_at  INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_plan_proposals_session ON plan_proposals(session_key, status);

      CREATE TABLE IF NOT EXISTS session_workflows (
        id                TEXT PRIMARY KEY,
        session_key       TEXT NOT NULL UNIQUE,
        workflow_kind     TEXT NOT NULL,
        phase             TEXT NOT NULL,
        status            TEXT NOT NULL DEFAULT 'active',
        policy            TEXT NOT NULL DEFAULT 'guided',
        active_rules_json TEXT NOT NULL DEFAULT '[]',
        artifacts_json    TEXT NOT NULL DEFAULT '{}',
        evidence_json     TEXT NOT NULL DEFAULT '[]',
        created_at        INTEGER NOT NULL,
        updated_at        INTEGER NOT NULL,
        FOREIGN KEY (session_key) REFERENCES sessions(key)
      );
      CREATE INDEX IF NOT EXISTS idx_session_workflows_session ON session_workflows(session_key);
      CREATE INDEX IF NOT EXISTS idx_session_workflows_phase ON session_workflows(workflow_kind, phase, status);

      CREATE TABLE IF NOT EXISTS workflow_events (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        workflow_id   TEXT NOT NULL,
        session_key   TEXT NOT NULL,
        event_type    TEXT NOT NULL,
        payload_json  TEXT NOT NULL DEFAULT '{}',
        created_at    INTEGER NOT NULL,
        FOREIGN KEY (workflow_id) REFERENCES session_workflows(id),
        FOREIGN KEY (session_key) REFERENCES sessions(key)
      );
      CREATE INDEX IF NOT EXISTS idx_workflow_events_workflow ON workflow_events(workflow_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_workflow_events_session ON workflow_events(session_key, created_at);
    `);

    // Backward-compatible column add for plan_mode on sessions.
    const cols = this.db.prepare("PRAGMA table_info(sessions)").all();
    if (!cols.some(c => c.name === 'plan_mode')) {
      this.db.exec("ALTER TABLE sessions ADD COLUMN plan_mode INTEGER NOT NULL DEFAULT 0");
    }
    require('./ultra').ensureColumn(this.db);
    require('./effort').ensureEffortColumn(this.db);
    require('../providers/profiles').ensureSessionProfileColumn(this.db);
    const wakeupCols = this.db.prepare("PRAGMA table_info(wakeups)").all();
    if (!wakeupCols.some(c => c.name === 'queue_job_id')) {
      this.db.exec("ALTER TABLE wakeups ADD COLUMN queue_job_id TEXT");
    }
    if (!wakeupCols.some(c => c.name === 'project_context')) {
      this.db.exec("ALTER TABLE wakeups ADD COLUMN project_context TEXT");
    }
    if (!wakeupCols.some(c => c.name === 'memory_envelope')) {
      this.db.exec("ALTER TABLE wakeups ADD COLUMN memory_envelope TEXT");
    }
    if (!wakeupCols.some(c => c.name === 'user_role')) {
      this.db.exec("ALTER TABLE wakeups ADD COLUMN user_role TEXT");
    }
  }
  
  /**
   * Build a session key.
   * Backwards compatible forms:
   *   buildKey(channelId, isDm, userId)                // legacy Discord-style
   *   buildKey({ platform, channelId, isDm, userId })  // multi-platform
   */
  static buildKey(channelIdOrOpts, isDm = false, userId = null) {
    if (channelIdOrOpts && typeof channelIdOrOpts === 'object') {
      const {
        platform = 'discord',
        channelId = null,
        isDm: objectIsDm = false,
        userId: objectUserId = null,
        private: isPrivate = false,
      } = channelIdOrOpts;
      const scope = isPrivate ? 'private' : 'shared';
      if (objectIsDm && objectUserId) return `${scope}:dm:${platform}:${objectUserId}`;
      return `${scope}:channel:${platform}:${channelId}`;
    }

    if (isDm && userId) return `dm:${userId}`;
    return `channel:${channelIdOrOpts}`;
  }
  
  /**
   * Ensure a session exists
   */
  ensureSession(key) {
    this.db.prepare(`
      INSERT OR IGNORE INTO sessions (key) VALUES (?)
    `).run(key);
    
    this.db.prepare(`
      UPDATE sessions SET updated = CURRENT_TIMESTAMP WHERE key = ?
    `).run(key);
  }
  
  /**
   * Add a message to a session
   */
  addMessage(key, role, content, toolUseId = null, toolName = null) {
    this.ensureSession(key);
    
    let contentStr = typeof content === 'string' ? content : JSON.stringify(content);

    // Save large user messages as durable artifacts that survive session compaction
    const ARTIFACT_THRESHOLD = 3000;
    if (role === 'user' && typeof content === 'string' && contentStr.length > ARTIFACT_THRESHOLD) {
      try {
        const artifactDir = path.join(this.config.dataDir, 'artifacts');
        fs.mkdirSync(artifactDir, { recursive: true });
        const hash = crypto.createHash('sha256').update(contentStr).digest('hex').slice(0, 8);
        const filename = `${Date.now()}-${hash}.txt`;
        const artifactPath = path.join(artifactDir, filename);
        fs.writeFileSync(artifactPath, contentStr);
        contentStr = `[Full content saved to ${artifactPath} (${contentStr.length.toLocaleString()} chars)]\n\n${contentStr}`;
        this.log.info(`[session] Saved large user message as artifact: ${artifactPath} (${content.length} chars)`);
      } catch (e) {
        this.log.warn(`[session] Failed to save artifact: ${e.message}`);
      }
    }

    // Don't persist 'NO_REPLY' assistant messages. Storing them
    // pollutes the conversation history (every refresh shows the
    // pair, every chat:history-request replays it into the client),
    // and they're not useful as context for future turns — the
    // agent already knows it chose not to reply. The decision and
    // reason are still captured by the [loop-noreply] log line.
    if (role === 'assistant' && typeof contentStr === 'string') {
      const stripped = contentStr.trim();
      if (stripped === 'NO_REPLY' || stripped === '') {
        this.log.debug(`[session] Skipping NO_REPLY persistence for ${key}`);
        return;
      }
    }

    const info = this.db.prepare(`
      INSERT INTO messages (session_key, role, content, tool_use_id, tool_name)
      VALUES (?, ?, ?, ?, ?)
    `).run(key, role, contentStr, toolUseId, toolName);
    const insertedId = Number(info?.lastInsertRowid);

    graphEvents.emit('message:added', { sessionKey: key, role, content: contentStr, timestamp: new Date().toISOString() });

    // PERF: Enforce maxSessionMessages on every insert — trim oldest immediately.
    // This prevents unbounded session growth between compaction cycles. The
    // fallback matches config.js's declared default (200); a partial config
    // missing the field shouldn't silently quarter the cap and start dropping
    // messages without summarization.
    const maxMessages = this.config.maxSessionMessages || 200;
    const count = this.getMessageCount(key);
    if (count > maxMessages) {
      const excess = count - maxMessages;
      this.db.prepare(`
        DELETE FROM messages WHERE id IN (
          SELECT id FROM messages WHERE session_key = ? ORDER BY id ASC LIMIT ?
        )
      `).run(key, excess);
      this.log.debug(`[session-trim] Trimmed ${excess} oldest messages from ${key} (${count} → ${maxMessages})`);
    }
    // Token-aware smart compaction (head/tail protect + LLM summary)
    // lives in loop.js — that's the only path that knows which model
    // is about to run, what mode the turn is in, and which summary
    // wrapper to use. SessionManager just keeps maxSessionMessages as
    // a dumb hard cap so a runaway loader never explodes the DB.
    return Number.isInteger(insertedId) && insertedId > 0 ? insertedId : null;
  }

  /**
   * Remove the most recent user message from a session.
   * Used to clean up synthetic prompts (lull, proactive) that got NO_REPLY,
   * preventing them from contaminating future conversations via message merging.
   */
  /**
   * Remove a scheduled follow-up prompt that the agent answered with silence,
   * but only if it is still the last row of the session. Left in place it would
   * be joined to whatever the person types next and read as part of their message.
   */
  removeTrailingUserMessage(key, content) {
    const row = this.db.prepare('SELECT id, role, content FROM messages WHERE session_key = ? ORDER BY id DESC LIMIT 1').get(key);
    if (!row || row.role !== 'user' || row.content !== content) return false;
    this.db.prepare('DELETE FROM messages WHERE id = ?').run(row.id);
    return true;
  }

  removeLastUserMessage(key) {
    const row = this.db.prepare(`
      SELECT id FROM messages
      WHERE session_key = ? AND role = 'user'
      ORDER BY id DESC LIMIT 1
    `).get(key);
    if (row) {
      this.db.prepare('DELETE FROM messages WHERE id = ?').run(row.id);
    }
  }

  /**
   * True when the persisted tail contains an assistant tool_use that never
   * received a matching tool_result. This usually means the process restarted
   * or the CLI reconnected while a local tool was running. The next user turn
   * should be treated as an interruption/new directive, not as permission to
   * resume that stale tool plan.
   */
  hasDanglingAssistantToolUse(key, limit = 24) {
    const checkpoint = this.getCompactionCheckpoint(key);
    const minId = checkpoint?.uptoId || 0;
    const rows = this.db.prepare(`
      SELECT role, content
      FROM messages
      WHERE session_key = ? AND id > ?
      ORDER BY id DESC
      LIMIT ?
    `).all(key, minId, Math.max(1, limit));
    rows.reverse();

    const pending = new Set();
    for (const row of rows) {
      let content = row.content;
      try { content = JSON.parse(row.content); } catch {}
      const blocks = Array.isArray(content) ? content : [];

      if (row.role === 'assistant') {
        for (const block of blocks) {
          if (block?.type === 'tool_use' && block.id) pending.add(block.id);
        }
      } else if (row.role === 'user') {
        let sawToolResult = false;
        for (const block of blocks) {
          if (block?.type === 'tool_result') {
            sawToolResult = true;
            if (block.tool_use_id) pending.delete(block.tool_use_id);
          }
        }
        const hasUserText = typeof content === 'string'
          ? content.trim().length > 0
          : blocks.some(block => block?.type === 'text' && String(block.text || '').trim());
        if (hasUserText && !sawToolResult && pending.size > 0) return true;
      }
    }
    return pending.size > 0;
  }

  /**
   * Remove the most recent assistant message from a session iff it's
   * literally 'NO_REPLY'. Belt-and-braces cleanup: the addMessage
   * filter should already prevent these from being stored at all,
   * but this catches any that slipped through (or were stored before
   * the filter landed).
   */
  removeLastAssistantNoReply(key) {
    const row = this.db.prepare(`
      SELECT id, content FROM messages
      WHERE session_key = ? AND role = 'assistant'
      ORDER BY id DESC LIMIT 1
    `).get(key);
    if (row && typeof row.content === 'string' && row.content.trim() === 'NO_REPLY') {
      this.db.prepare('DELETE FROM messages WHERE id = ?').run(row.id);
    }
  }

  /**
   * Truncate consumed tool results in session history.
   * After the model has seen and responded to tool results, replace large
   * tool_result content with a short summary to save tokens on future calls.
   * Call this after each successful agent iteration that consumed tool results.
   */
  truncateConsumedToolResults(key, maxResultLength = 200) {
    const rows = this.db.prepare(`
      SELECT id, content FROM messages
      WHERE session_key = ? AND role = 'user'
      ORDER BY id ASC
    `).all(key);

    // Don't truncate the last user message — model may not have consumed it yet
    const toCheck = rows.slice(0, -1);

    // Build the list of writes first (read-only pass), then apply them
    // in a single transaction. Avoids N round-trips and lets SQLite batch
    // the WAL fsync.
    const writes = [];
    for (const row of toCheck) {
      try {
        const parsed = JSON.parse(row.content);
        if (!Array.isArray(parsed)) continue;

        let changed = false;
        const updated = parsed.map(block => {
          if (block.type !== 'tool_result') return block;
          const summary = truncateToolResultText(block.content, maxResultLength);
          if (summary === block.content) return block;

          changed = true;
          return { ...block, content: summary };
        });

        if (changed) writes.push({ id: row.id, content: JSON.stringify(updated) });
      } catch {
        // silent: malformed JSON → fallback
      }
    }

    if (writes.length === 0) return 0;

    // node:sqlite's DatabaseSync has no .transaction() helper (that's
    // better-sqlite3-specific) — wrap manually so all UPDATEs share one
    // WAL fsync.
    const upd = this.db.prepare('UPDATE messages SET content = ? WHERE id = ?');
    this.db.exec('BEGIN');
    try {
      for (const w of writes) upd.run(w.content, w.id);
      this.db.exec('COMMIT');
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw e;
    }

    this.log.debug(`[tool-truncate] Truncated ${writes.length} consumed tool results in ${key}`);
    return writes.length;
  }
  
  /**
   * Get conversation history for a session.
   *
   * By default historical assistant thinking blocks are removed because they
   * are provider-specific scratch state. AgentLoop can request them with
   * preserveThinking and then apply model-aware filtering before inference:
   * OAI-compatible thinking models need reasoning_content replayed, while
   * Anthropic rejects unsigned thinking blocks.
   */
  getHistory(key, limit = null, opts = {}) {
    if (limit && typeof limit === 'object') {
      opts = limit;
      limit = null;
    }
    const maxMessages = limit || this.config.maxSessionMessages;

    // opts.compacted: the agent loop's view. Rows covered by a compaction
    // checkpoint are replaced by its kept head + summary message. Every
    // other caller (UI scrollback, search, cleanup) still gets the raw rows.
    const checkpoint = opts?.compacted ? this.getCompactionCheckpoint(key) : null;
    const rows = this.db.prepare(`
      SELECT id, role, content, tool_use_id, tool_name, created
      FROM messages
      WHERE session_key = ? AND role IN ('user', 'assistant') AND id > ?
      ORDER BY id DESC
      LIMIT ?
    `).all(key, checkpoint ? checkpoint.uptoId : 0, maxMessages);
    
    // Reverse to chronological order
    rows.reverse();
    
    const messages = rows.map(row => {
      const msg = { role: row.role };

      // Try to parse structured content
      try {
        const parsed = JSON.parse(row.content);
        if (Array.isArray(parsed)) {
          msg.content = parsed;
        } else if (typeof parsed === 'object' && parsed.type) {
          msg.content = [parsed];
        } else {
          msg.content = row.content;
        }
      } catch {
        msg.content = row.content;
      }

      msg[ROW_ID] = row.id;
      return msg;
    });

    if (checkpoint) {
      messages.unshift(...checkpoint.head, { role: 'user', content: checkpoint.summaryMessage });
    }

    if (opts?.preserveThinking) {
      return this._validateToolPairing(messages);
    }

    // Strip thinking / redacted_thinking blocks from historical assistant
    // turns. They're provider-specific scratch state, not conversational
    // substance. If a turn ends up with zero content blocks after stripping
    // (e.g. an assistant message that was thinking-only), drop the whole
    // message so the API doesn't see an empty content array.
    const stripped = [];
    for (const msg of messages) {
      if (msg.role === 'assistant' && Array.isArray(msg.content)) {
        const filtered = msg.content.filter(b => b?.type !== 'thinking' && b?.type !== 'redacted_thinking');
        if (filtered.length === 0) continue;
        stripped.push({ ...msg, content: filtered });
      } else {
        stripped.push(msg);
      }
    }

    // Validate tool_use/tool_result pairing — orphaned results crash the API
    return this._validateToolPairing(stripped);
  }

  /**
   * Remove orphaned tool_result messages that lack a matching tool_use.
   * This happens when LIMIT truncation cuts between an assistant tool_use
   * and its user tool_result, or when sessions get corrupted.
   */
  _validateToolPairing(messages) {
    // Pass 1: collect all tool_use IDs and all tool_result IDs
    const toolUseIds = new Set();
    const toolResultIds = new Set();
    for (const msg of messages) {
      if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (block.type === 'tool_use') toolUseIds.add(block.id);
          if (block.type === 'tool_result') toolResultIds.add(block.tool_use_id);
        }
      }
    }

    // Pass 2: filter out orphaned blocks in both directions
    const cleaned = [];
    for (const msg of messages) {
      if (Array.isArray(msg.content)) {
        const validBlocks = msg.content.filter(block => {
          // Remove tool_results whose tool_use was lost
          if (block.type === 'tool_result') return toolUseIds.has(block.tool_use_id);
          // Remove tool_uses whose tool_result was lost
          if (block.type === 'tool_use') return toolResultIds.has(block.id);
          return true;
        });
        if (validBlocks.length === 0) continue;
        cleaned.push({ ...msg, content: validBlocks });
      } else {
        cleaned.push(msg);
      }
    }

    // Ensure history starts with a user message (API requirement)
    while (cleaned.length > 0 && cleaned[0].role !== 'user') {
      cleaned.shift();
    }

    // Ensure strict user/assistant alternation — drop consecutive same-role messages
    const alternated = [];
    for (const msg of cleaned) {
      if (alternated.length > 0 && alternated[alternated.length - 1].role === msg.role) {
        // Two user messages in a row are joined, never dropped. A turn that ended
        // on a tool result with no stored reply (NO_REPLY is not kept) leaves a
        // structured user message last; dropping what the person typed after it
        // made the chat deaf to every later message.
        if (msg.role === 'user') {
          const prev = alternated[alternated.length - 1];
          const blocks = (c) => (typeof c === 'string' ? (c ? [{ type: 'text', text: c }] : []) : (Array.isArray(c) ? c : []));
          if (typeof prev.content === 'string' && typeof msg.content === 'string') {
            prev.content += '\n' + msg.content;
          } else {
            // tool_result blocks must stay first in a user message
            const all = [...blocks(prev.content), ...blocks(msg.content)];
            prev.content = [...all.filter(b => b?.type === 'tool_result'), ...all.filter(b => b?.type !== 'tool_result')];
          }
          continue;
        }
        // A second assistant message in a row is skipped
        continue;
      }
      alternated.push(msg);
    }

    return alternated;
  }
  
  /**
   * Get message count for a session
   */
  getMessageCount(key) {
    const row = this.db.prepare(`
      SELECT count(*) as c FROM messages WHERE session_key = ?
    `).get(key);
    return row?.c || 0;
  }
  
  /**
   * Clear a session's history
   */
  /**
   * Search verbatim conversation history. Compaction only changes what the
   * agent loop loads; every original row stays in the table, so this finds
   * exact wording from messages that are no longer in the working context.
   *
   * Every term in `query` must appear (case-insensitive). Returns readable
   * text: tool calls, tool results and reasoning blocks are left out unless
   * includeTools is set. Newest first.
   */
  searchMessages(query, { sessionKey = null, limit = 10, role = null, since = null, until = null, includeTools = false, maxChars = 1500 } = {}) {
    const terms = String(query || '').toLowerCase().split(/\s+/).map(t => t.trim()).filter(t => t.length >= 2).slice(0, 8);
    if (terms.length === 0) return [];
    const where = ["role IN ('user', 'assistant')"];
    const params = [];
    if (sessionKey) { where.push('session_key = ?'); params.push(sessionKey); }
    if (role === 'user' || role === 'assistant') { where.push('role = ?'); params.push(role); }
    if (since) { where.push('created >= ?'); params.push(String(since)); }
    if (until) { where.push('created <= ?'); params.push(String(until)); }
    for (const term of terms) {
      where.push("LOWER(content) LIKE ? ESCAPE '\\'");
      params.push('%' + term.replace(/[\\%_]/g, ch => '\\' + ch) + '%');
    }
    const cap = Math.max(1, Math.min(50, Number(limit) || 10));
    // Over-fetch: rows that only match inside tool output are dropped below.
    const rows = this.db.prepare(
      `SELECT id, session_key, role, content, created FROM messages WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ?`
    ).all(...params, cap * 6);
    const out = [];
    for (const row of rows) {
      const text = SessionManager.readableText(row.content, { includeTools });
      const lower = text.toLowerCase();
      if (!terms.every(term => lower.includes(term))) continue;
      // Centre the excerpt on the first matching term.
      const at = Math.max(0, lower.indexOf(terms[0]) - Math.floor(maxChars / 3));
      const excerpt = (at > 0 ? '…' : '') + text.slice(at, at + maxChars) + (at + maxChars < text.length ? '…' : '');
      out.push({ id: row.id, sessionKey: row.session_key, role: row.role, at: row.created, text: excerpt, chars: text.length });
      if (out.length >= cap) break;
    }
    return out;
  }

  /** Stored message content as plain text. */
  static readableText(content, { includeTools = false } = {}) {
    let parsed;
    try { parsed = JSON.parse(content); } catch { return String(content || ''); }
    if (typeof parsed === 'string') return parsed;
    const blocks = Array.isArray(parsed) ? parsed : (parsed && typeof parsed === 'object' && parsed.type ? [parsed] : null);
    if (!blocks) return String(content || '');
    const parts = [];
    for (const block of blocks) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'text' && block.text) parts.push(block.text);
      else if (includeTools && block.type === 'tool_use') parts.push(`[tool call: ${block.name} ${JSON.stringify(block.input || {}).slice(0, 400)}]`);
      else if (includeTools && block.type === 'tool_result') parts.push(`[tool result: ${typeof block.content === 'string' ? block.content : JSON.stringify(block.content || '')}]`);
    }
    return parts.join('\n');
  }

  /**
   * Compaction checkpoint: everything up to row `uptoId` is represented by
   * `head` (messages kept verbatim) plus `summaryMessage`. The rows stay in
   * the table; only the loop's compacted view skips them.
   */
  saveCompactionCheckpoint(key, { uptoId, head = [], summaryMessage, summary = null, dropped = 0 } = {}) {
    if (!key || !Number.isInteger(uptoId) || uptoId < 0 || !summaryMessage) return false;
    try {
      const headJson = JSON.stringify((head || []).map(m => ({ role: m.role, content: m.content })));
      this.db.prepare(`
        INSERT INTO session_compactions (session_key, upto_id, head, summary_message, summary, dropped, created)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_key) DO UPDATE SET
          upto_id = excluded.upto_id, head = excluded.head, summary_message = excluded.summary_message,
          summary = excluded.summary, dropped = excluded.dropped, created = excluded.created
      `).run(key, uptoId, headJson, String(summaryMessage), summary ? String(summary) : null, Number(dropped) || 0, Date.now());
      return true;
    } catch (e) {
      this.log.warn(`[session] Could not save compaction checkpoint for ${key}: ${e.message}`);
      return false;
    }
  }

  getCompactionCheckpoint(key) {
    try {
      const row = this.db.prepare('SELECT upto_id, head, summary_message, summary, dropped, created FROM session_compactions WHERE session_key = ?').get(key);
      if (!row) return null;
      let head = [];
      try { head = JSON.parse(row.head) || []; } catch { head = []; }
      return {
        uptoId: Number(row.upto_id),
        head: Array.isArray(head) ? head : [],
        summaryMessage: row.summary_message,
        summary: row.summary || null,
        dropped: Number(row.dropped) || 0,
        created: Number(row.created) || 0,
      };
    } catch {
      return null;
    }
  }

  clearCompactionCheckpoint(key) {
    try { this.db.prepare('DELETE FROM session_compactions WHERE session_key = ?').run(key); } catch { /* table may be absent on a very old DB */ }
  }

  clearSession(key) {
    this.clearCompactionCheckpoint(key);
    this.db.prepare('DELETE FROM messages WHERE session_key = ?').run(key);
    this.log.info(`Cleared session: ${key}`);
  }

  /**
   * Newest visible user prompt / assistant reply row ids for a session.
   * Used to stamp live chat bubbles with their DB ids without a reload.
   */
  getLatestMessageIds(key) {
    const empty = { userMessageId: null, assistantMessageId: null };
    if (!this.db || !key) return empty;
    const pick = (role) => {
      let rows = [];
      try {
        rows = this.db.prepare(
          'SELECT id, role, content, tool_use_id FROM messages WHERE session_key = ? AND role = ? ORDER BY id DESC LIMIT 60'
        ).all(key, role);
      } catch { return null; }
      for (const row of rows) {
        if (role === 'user' && !isPlainUserRow(row)) continue;
        if (role === 'assistant' && !rowText(row).trim()) continue;
        return Number(row.id);
      }
      return rows.length ? Number(rows[0].id) : null;
    };
    return { userMessageId: pick('user'), assistantMessageId: pick('assistant') };
  }

  /**
   * Delete messages from a session.
   *
   *   mode 'rewind'  — the target message and everything after it
   *   mode 'turn'    — the whole user→assistant turn containing the target
   *   mode 'message' — just the target row, plus any tool_use/tool_result rows
   *                    attached to that assistant turn so pairing never breaks
   *
   * Returns the deleted rows (ordered by id) so learner memory recorded for
   * those turns can be cleaned up, and clears a compaction checkpoint that
   * covers any deleted row.
   */
  deleteMessages(key, { messageId, mode = 'rewind' } = {}) {
    if (!this.db) return { ok: false, error: 'Session database unavailable' };
    const id = Number(messageId);
    if (!key || !Number.isInteger(id) || id <= 0) return { ok: false, error: 'Message not found' };

    const target = this.db.prepare('SELECT id FROM messages WHERE session_key = ? AND id = ?').get(key, id);
    if (!target) return { ok: false, error: 'Message not found' };

    const normMode = ['rewind', 'turn', 'message'].includes(String(mode)) ? String(mode) : 'rewind';
    const rows = this.db.prepare(
      'SELECT id, role, content, tool_use_id, tool_name, created FROM messages WHERE session_key = ? ORDER BY id ASC'
    ).all(key);
    const index = rows.findIndex(r => Number(r.id) === id);
    if (index === -1) return { ok: false, error: 'Message not found' };

    let picked;
    if (normMode === 'rewind') {
      picked = rows.slice(index);
    } else if (normMode === 'turn') {
      // Start at the turn's plain user prompt (or the target when none precedes it)
      // and stop just before the next plain user prompt.
      let start = -1;
      for (let i = index; i >= 0; i--) {
        if (isPlainUserRow(rows[i])) { start = i; break; }
      }
      if (start === -1) start = index;
      let end = rows.length;
      for (let i = start + 1; i < rows.length; i++) {
        if (isPlainUserRow(rows[i])) { end = i; break; }
      }
      picked = rows.slice(start, end);
    } else {
      // 'message': the row itself plus the tool rows of the same assistant turn.
      const pickedIds = new Set([Number(rows[index].id)]);
      const toolUseIds = new Set(rowToolUseIds(rows[index]));
      const targetIsToolResult = rowToolResultIds(rows[index]).length > 0;

      if (rows[index].role === 'assistant' || targetIsToolResult) {
        // Contiguous tool rows immediately before (same turn), never the user prompt.
        for (let i = index - 1; i >= 0; i--) {
          const row = rows[i];
          if (isPlainUserRow(row)) break;
          if (!isToolRow(row)) break;
          pickedIds.add(Number(row.id));
          for (const t of rowToolUseIds(row)) toolUseIds.add(t);
        }
        // Tool results that answer any tool_use we are removing.
        for (let i = index + 1; i < rows.length; i++) {
          const row = rows[i];
          const results = rowToolResultIds(row);
          if (!results.length || !results.some(t => toolUseIds.has(t))) break;
          pickedIds.add(Number(row.id));
        }
      }
      picked = rows.filter(r => pickedIds.has(Number(r.id)));
    }

    const ids = picked.map(r => Number(r.id));
    if (ids.length === 0) return { ok: false, error: 'Message not found' };
    const minDeletedId = Math.min(...ids);
    const maxDeletedId = Math.max(...ids);

    const checkpoint = this.getCompactionCheckpoint(key);
    let compactionCleared = false;
    if (checkpoint && checkpoint.uptoId >= minDeletedId) {
      this.clearCompactionCheckpoint(key);
      compactionCleared = true;
    }

    const del = this.db.prepare('DELETE FROM messages WHERE session_key = ? AND id = ?');
    this.db.exec('BEGIN');
    try {
      for (const rowId of ids) del.run(key, rowId);
      this.db.exec('COMMIT');
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch { /* already rolled back */ }
      this.log.error(`[session] deleteMessages failed for ${key}: ${e.message}`);
      return { ok: false, error: e.message };
    }

    this.log.info(`[session] Deleted ${ids.length} message(s) from ${key} (mode=${normMode}, from id ${minDeletedId})`);
    return {
      ok: true,
      mode: normMode,
      messageId: id,
      deletedCount: ids.length,
      deletedIds: ids,
      deletedRows: picked.map(r => ({
        id: Number(r.id),
        role: r.role,
        content: r.content,
        tool_use_id: r.tool_use_id,
        tool_name: r.tool_name,
        created: r.created,
      })),
      minDeletedId,
      maxDeletedId,
      remainingCount: this.getMessageCount(key),
      compactionCleared,
    };
  }

  /**
   * Replace a session's history with the provided messages array.
   * Used after abort to trim partial tool results.
   */
  setMessages(key, messages) {
    const insert = this.db.prepare(`
      INSERT INTO messages (session_key, role, content) VALUES (?, ?, ?)
    `);
    this.clearCompactionCheckpoint(key);
    this.db.exec('BEGIN');
    try {
      this.db.prepare('DELETE FROM messages WHERE session_key = ?').run(key);
      for (const msg of messages) {
        const content = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content);
        insert.run(key, msg.role, content);
      }
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
  
  _estimateTokens(text) {
    if (!text) return 0;
    return Math.ceil(text.length / 3.5);
  }

  /**
   * Get session metadata
   */
  getSessionMeta(key) {
    const row = this.db.prepare('SELECT * FROM sessions WHERE key = ?').get(key);
    if (!row) return null;
    
    return {
      key: row.key,
      created: row.created,
      updated: row.updated,
      metadata: JSON.parse(row.metadata || '{}'),
      messageCount: this.getMessageCount(key),
    };
  }
  
  /**
   * Update session metadata
   */
  setSessionMeta(key, metadata) {
    this.ensureSession(key);
    this.db.prepare(`
      UPDATE sessions SET metadata = ?, updated = CURRENT_TIMESTAMP WHERE key = ?
    `).run(JSON.stringify(metadata), key);
  }
  
  /**
   * List all active sessions
   */
  listSessions() {
    return this.db.prepare(`
      SELECT s.key, s.created, s.updated, 
             (SELECT count(*) FROM messages m WHERE m.session_key = s.key) as message_count
      FROM sessions s
      ORDER BY s.updated DESC
    `).all();
  }
  
  /**
   * Reset sessions that are stale (idle timeout or daily reset).
   * Called by the heartbeat timer.
   */
  cleanupStaleSessions() {
    const idleMinutes = this.config.sessionIdleTimeoutMinutes || 60;
    const dailyResetHour = this.config.sessionDailyResetHour ?? 4; // 4am UTC

    let cleaned = 0;

    // Idle timeout: clear group channel sessions idle longer than threshold.
    //
    // EXCLUDES channel:cli:* — those are Spore Code sessions, bounded by
    // the CLI's own lifetime and a stable WS connection. The user
    // stepping away from a coding session for 60+ minutes is normal
    // (lunch, meeting, sleep); wiping their conversation under them
    // produces the dreaded 'what's "4"?' moment when they come back
    // to a numbered list and reply with one digit. acorn manages its
    // own session lifecycle via /new and /clear.
    const idleSessions = this.db.prepare(`
      SELECT key FROM sessions
      WHERE key LIKE 'channel:%'
        AND key NOT LIKE 'channel:cli:%'
        AND updated < datetime('now', '-${idleMinutes} minutes')
    `).all();

    for (const s of idleSessions) {
      const count = this.getMessageCount(s.key);
      if (count > 0) {
        this.clearSession(s.key);
        cleaned++;
      }
    }

    // Daily reset: check if any sessions span across the reset hour.
    // Same acorn carve-out as above — coding sessions can sit
    // overnight without being abandoned.
    const now = new Date();
    if (now.getUTCHours() === dailyResetHour) {
      const oldSessions = this.db.prepare(`
        SELECT key FROM sessions
        WHERE updated < datetime('now', '-12 hours')
          AND key NOT LIKE 'channel:cli:%'
          AND key NOT LIKE 'webchat:%'
      `).all();
      for (const s of oldSessions) {
        const count = this.getMessageCount(s.key);
        if (count > 0) {
          this.clearSession(s.key);
          cleaned++;
        }
      }
    }

    if (cleaned > 0) {
      this.log.info(`[session-cleanup] Cleared ${cleaned} stale sessions`);
    }
    return cleaned;
  }

  close() {
    if (this.db) {
      this.db.close();
      this.db = null;
      this.log.info('Session manager closed');
    }
  }
  /**
   * Record that this session was compacted from another. Simple 3-arg lineage trace.
   * Called when context window flush happens and a message trim occurs.
   */
  recordCompaction(sessionKey, messageCount, fromSessionKey) {
    try {
      this.db.prepare(
        'INSERT INTO session_lineage (session_key, message_count, compacted_from) VALUES (?, ?, ?)'
      ).run(sessionKey, messageCount, fromSessionKey);
      this.log.debug('[session] Compaction recorded: ' + messageCount + ' msgs from ' + fromSessionKey);
      return true;
    } catch (err) {
      this.log.error('Failed to record compaction lineage:', err.message);
      return false;
    }
  }

}

module.exports = { SessionManager, truncateToolResultText, messageRowId, attachMessageRowId, ROW_ID };
