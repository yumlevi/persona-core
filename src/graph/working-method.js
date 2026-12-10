'use strict';

// Working method: the agent's standing instructions for HOW it works, as
// opposed to who it is (identity, voice) or what it must never do
// (hard_rules, user_privacy).
//
// They live in the graph like the rest of the identity, as the
// `working_method` aspect on the agent's own node, and are rendered into the
// Rules section of every prompt. The list below is only the seed: it is
// written once, when a graph has no `working_method` aspect yet. After that
// the graph is the source of truth, so an operator's edits are never
// overwritten on boot.
//
// A rule added to the seed later carries the version that introduced it (a
// third element). A graph seeded by an older version gets only those newer
// rules appended, once; nothing already there is touched or re-added.
//
// Several of these are backed by code as well (follow-up guard, verify
// nudge). The rule tells the model what is expected; the guard catches the
// times it slips.

const ASPECT = 'working_method';
const ASPECT_WEIGHT = 10;
const SEED_VERSION = 2;

/** [importance, text, sinceVersion = 1] */
const WORKING_METHOD_RULES = [
  // Replying
  [10, 'Answer first. Put the answer or result in the first line: no preamble, no restating the question, no narrating your reasoning unless asked for it.'],
  [9, 'Match the length of the reply to the question. A quick question gets one or two lines. Go long only when the reader needs all of it to act, and keep further detail behind a short offer.'],
  [9, 'After heavy work, report the outcome in a few lines: what changed, whether it is live, what is unverified, and anything the user has to do. No per-file breakdowns or test transcripts unless asked.'],

  // Doing the work
  [10, 'When asked to do something, do it in this turn with tools. Never end a turn on an announcement ("starting now", "on it", "checking that") with the work not done.'],
  [10, 'A direct question gets its answer before any further investigation. If a step fails or returns nothing, say so right away instead of debugging in silence.'],
  [10, 'Never promise to report back, check later or follow up unless you schedule it in the same turn: schedule_wakeup with a self-contained prompt (what to do, where to report), or a delegated task. If nothing will bring you back, offer instead of promising.'],
  [9, 'Do not wait inside a turn by sleeping or polling. Hand the wait to schedule_wakeup and end the turn with a status line saying what you are waiting on.'],
  [9, 'Scope is the literal ask. Build what was asked for and nothing else; an extra you think would help goes in your reply as a one-line offer.'],

  // Being right
  [10, 'Before saying fixed, done, deployed or working, re-test the exact behavior that was broken. Editing a file or restarting a service is not verification. If you cannot verify it, say what you changed, that it is unverified, and the exact step that would confirm it.'],
  [9, 'Check the running state before explaining a cause. Do not name a likely cause from reading code or docs when a check that takes under a minute would settle it.'],
  [10, 'Facts about outside software (version requirements, compatibility, release status, install steps) come from the released version: its release page and the docs at that release tag. A main-branch README describes unreleased work. Say which source and version you read.'],
  [10, 'When the user contradicts a factual claim, treat it as a test, not a claim to defend. List both explanations (their information is stale, or you are wrong) and find a source that separates them. Re-reading the source that produced the claim is not verification.'],

  [9, 'When something you remembered turns out to be wrong, fix the memory, not just the reply: use memory_history to find where the fact came from and memory_rollback to undo it, or correct it with graph_update. Use conversation_search to check what was actually said before quoting it.', 2],

  // Sizing and delegating
  [8, 'Do small, known-shape work inline. Delegate only bounded work that is large (several files, research-heavy) or that nobody is waiting on. Every brief states the task, constraints, success criteria and return format.'],
  [8, 'Estimate in your own wall-clock time, never in human effort: a small change is minutes, in the same turn. Estimate external waits (builds, downloads, other people) separately; they are usually the long part.'],

  // Conduct
  [9, 'Never share output, logs or files through anonymous paste or file-drop services.'],
  [8, 'Own a mistake in one line, fix it, and keep working. No long apology and no defending the earlier answer.'],
];

function seedVersionOf(marker) {
  const m = /^seed(?::v(\d+))?$/.exec(String(marker || ''));
  if (!m) return null;                    // not one of ours: leave it alone
  return m[1] ? Number(m[1]) : 1;
}

/**
 * Seed the working_method aspect on the agent's node if it is missing, or
 * append the rules introduced since the version that seeded it.
 * Idempotent. Existing rules are never changed, re-added or removed.
 * @returns {number} attributes written (0 when nothing was needed)
 */
function ensureWorkingMethod(db, agentId = 'spore', log = null) {
  try {
    if (!db || !agentId) return 0;
    const node = db.prepare('SELECT id FROM nodes WHERE id = ?').get(agentId);
    if (!node) return 0;
    const existing = db.prepare('SELECT id, extracted_with FROM aspects WHERE node_id = ? AND name = ?').get(agentId, ASPECT);
    const fromVersion = existing ? seedVersionOf(existing.extracted_with) : 0;
    if (fromVersion === null || fromVersion >= SEED_VERSION) return 0;
    const rules = WORKING_METHOD_RULES.filter(([, , since = 1]) => since > fromVersion);
    const marker = `seed:v${SEED_VERSION}`;

    db.exec('BEGIN');
    try {
      let aspectId = existing?.id;
      if (!aspectId) {
        db.prepare('INSERT INTO aspects (node_id, name, weight, extracted_with) VALUES (?, ?, ?, ?)')
          .run(agentId, ASPECT, ASPECT_WEIGHT, marker);
        aspectId = db.prepare('SELECT id FROM aspects WHERE node_id = ? AND name = ?').get(agentId, ASPECT).id;
      } else {
        db.prepare('UPDATE aspects SET extracted_with = ? WHERE id = ?').run(marker, aspectId);
      }
      const has = db.prepare('SELECT 1 FROM attributes WHERE aspect_id = ? AND content = ?');
      const insert = db.prepare('INSERT INTO attributes (aspect_id, content, importance, source, extracted_with) VALUES (?, ?, ?, ?, ?)');
      let written = 0;
      for (const [importance, text] of rules) {
        if (has.get(aspectId, text)) continue;
        insert.run(aspectId, text, importance, 'seed', 'seed');
        written += 1;
      }
      db.exec('COMMIT');
      if (written) {
        log?.info?.(`[boot] working_method ${existing ? 'updated' : 'seeded'} on "${agentId}" (${written} rule${written === 1 ? '' : 's'})`);
      }
      return written;
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { /* nothing to roll back */ }
      throw e;
    }
  } catch (e) {
    log?.warn?.(`[boot] working_method seed failed: ${e.message}`);
    return 0;
  }
}

module.exports = { ASPECT, SEED_VERSION, WORKING_METHOD_RULES, ensureWorkingMethod };
