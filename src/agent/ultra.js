'use strict';
/**
 * Ultra mode: a per-chat switch that tells the agent to split substantial
 * work across several background workers. The switch is a column on the
 * session row; the instructions are added to the end of the system prompt.
 */

const COMMAND_RE = /^(?:\/ultra(?:\s+(on|off|status))?|ultra\s+(on|off|status))$/i;

/** Recognise "/ultra", "/ultra on|off|status" and "ultra on|off|status" as the whole message. */
function parseCommand(content) {
  let text = String(content || '').trim();
  if (!text || text.length > 400) return null;
  // Gateways may put a marker or a speaker label in front of what was typed.
  text = text.replace(/^\[[^\]\n]{0,300}\]\s*\n+/, '').replace(/^\[[^\]\n]{1,80}\]:\s*/, '').trim();
  const m = COMMAND_RE.exec(text);
  if (!m) return null;
  return { action: (m[1] || m[2] || 'toggle').toLowerCase() };
}

function ensureColumn(db) {
  const cols = db.prepare('PRAGMA table_info(sessions)').all();
  if (!cols.some(c => c.name === 'ultra_mode')) {
    db.exec('ALTER TABLE sessions ADD COLUMN ultra_mode INTEGER NOT NULL DEFAULT 0');
  }
}

function isOn(sessions, sessionKey) {
  if (!sessions?.db || !sessionKey) return false;
  try {
    return sessions.db.prepare('SELECT ultra_mode FROM sessions WHERE key=?').get(sessionKey)?.ultra_mode === 1;
  } catch { return false; }
}

function set(sessions, sessionKey, enabled) {
  sessions.db.prepare('INSERT OR IGNORE INTO sessions (key) VALUES (?)').run(sessionKey);
  sessions.db.prepare('UPDATE sessions SET ultra_mode=? WHERE key=?').run(enabled ? 1 : 0, sessionKey);
  return !!enabled;
}

const ON_TEXT = 'Ultra mode is on for this chat. Bigger requests will be split across several background workers and checked before I answer. That uses more tokens and usually more time. Send /ultra again to turn it off.';
const OFF_TEXT = 'Ultra mode is off for this chat.';

/** The prompt section. maxWorkers is the server's limit on workers running at once. */
function promptSection({ maxWorkers = 8, cli = false } = {}) {
  const most = Math.max(2, Math.min(6, maxWorkers));
  const blocks = [
    '## Ultra Mode\nUltra mode is ON for this chat. The user switched it on: they want substantial work split across several background workers instead of done by you alone, and they accept that it costs more.',
    'It applies to requests that need real work: a problem to diagnose, something to build or change, a review or audit, research that draws on several sources. Answer directly, with no workers, when the message is conversation, a quick factual answer, a single lookup or command, or a device action.',
    [
      'How to run it:',
      '1. Scope it yourself first, briefly. Read enough (the files, the error, the current state) to split the work well. Do not delegate the scoping.',
      `2. Split the work into 2 to ${most} pieces that can run at the same time without waiting on each other, and start them all in one step with \`delegate_task\`, every one with the same \`join\` name so they come back together. Splits that work: for a bug, one worker per competing explanation, plus one that only tries to reproduce it; for a build, one per component or group of files; for research, one per sub-question or source; for a decision, one per approach, each told to make the best case for its own.`,
      '3. Each brief stands alone: the worker saw none of this chat. Give it the goal, what you already found (paths, error text, versions), what is out of scope, `done_when` items it can check for itself, and what to report back. When workers change files, give each its own `files` so no two edit the same file.',
      '4. After starting them, tell the user in a line or two what you started, and end your turn. The combined result arrives as a new turn.',
      '5. When the group returns, read each outcome and its done-when lines, settle any disagreement between workers, and check the claims that matter yourself (run the test, read the diff, open the file). If the work changed code or reached a conclusion the user will act on, start ONE more worker whose brief is to find what is wrong with the result, not to confirm it. One review round only, then answer.',
      '6. Give one combined answer: what was found or done, and plainly what failed or was not verified.',
    ].join('\n'),
    'Limits: steps that depend on each other\'s output do not go to parallel workers; do them in order yourself or in a later round. If a piece failed, say so rather than quietly starting it again. Workers cannot start workers.'
      + (cli ? ' In this Spore Code session a worker\'s file and shell tools run on the user\'s machine and ask for the same approvals yours do, so keep the number of workers that write files small.' : ''),
  ];
  return blocks.join('\n\n');
}

module.exports = { parseCommand, ensureColumn, isOn, set, promptSection, ON_TEXT, OFF_TEXT };
