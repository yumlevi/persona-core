// effort.js — Agent Effort presets.
//
// "Agent Effort" bundles ten orthogonal knobs (message budgets, iteration
// caps, tool-result cap, sub-agent fan-out + iter + timeout + max-tokens)
// into three named tiers so an operator can pick a single dial instead of
// tuning each field.
//
// Resolution model: default-fallback. The preset wins ONLY where the
// operator hasn't pinned an explicit value on the field. Explicit field
// values in config / settings always take precedence — so "Deep with
// maxToolResultChars=10k" is expressible by picking Deep and pinning
// just that field.
//
// Balanced is the default tier and its values match the historical
// defaults, so picking Balanced (or leaving agentEffort unset) changes
// nothing about runtime behavior.

const EFFORT_PRESETS = {
  quick: {
    casualMessageBudget:         15000,
    complexMessageBudget:        50000,
    maxToolResultChars:          15000,
    dmMaxIterations:                 6,
    lullMaxIterations:               2,
    loopDetectionBudgetPressure:     4,
    subagentMaxTokens:            4096,
    subagentMaxIter:                30,
    subagentTimeoutSeconds:        300,
    maxSubagentChildren:             2,
  },
  balanced: {
    casualMessageBudget:         30000,
    complexMessageBudget:        80000,
    maxToolResultChars:          30000,
    dmMaxIterations:                12,
    lullMaxIterations:               4,
    loopDetectionBudgetPressure:     6,
    subagentMaxTokens:            8192,
    subagentMaxIter:                60,
    subagentTimeoutSeconds:        900,
    maxSubagentChildren:             4,
  },
  deep: {
    casualMessageBudget:         60000,
    complexMessageBudget:       160000,
    maxToolResultChars:          60000,
    dmMaxIterations:                24,
    lullMaxIterations:               8,
    loopDetectionBudgetPressure:    10,
    subagentMaxTokens:           16384,
    subagentMaxIter:               100,
    subagentTimeoutSeconds:       1800,
    maxSubagentChildren:             8,
  },
};

const EFFORT_TIERS = ['quick', 'balanced', 'deep'];
const DEFAULT_EFFORT = 'balanced';

// Per-session categorical reasoning effort overrides (like Claude Code's /effort).
// null / 'auto' clears the session override and falls back to model/provider defaults.
const SESSION_EFFORT_LEVELS = ['auto', 'off', 'low', 'medium', 'high', 'max'];

const EFFORT_COMMAND_RE = /^\/effort(?:\s+(auto|default|off|minimal|low|medium|med|high|xhigh|max|status))?$/i;

function normalizeSessionEffort(raw) {
  const v = String(raw || '').trim().toLowerCase();
  if (!v || v === 'auto' || v === 'default') return null;
  if (v === 'med') return 'medium';
  if (v === 'minimal') return 'low';
  if (v === 'xhigh') return 'max';
  if (['off', 'low', 'medium', 'high', 'max'].includes(v)) return v;
  return undefined;
}

function parseEffortCommand(content) {
  let text = String(content || '').trim();
  if (!text || text.length > 400) return null;
  text = text.replace(/^\[[^\]\n]{0,300}\]\s*\n+/, '').replace(/^\[[^\]\n]{1,80}\]:\s*/, '').trim();
  const m = EFFORT_COMMAND_RE.exec(text);
  if (!m) return null;
  const arg = (m[1] || 'status').toLowerCase();
  if (arg === 'status') return { action: 'status' };
  const level = normalizeSessionEffort(arg);
  return { action: 'set', level };
}

function ensureEffortColumn(db) {
  const cols = db.prepare('PRAGMA table_info(sessions)').all();
  if (!cols.some(c => c.name === 'effort_level')) {
    db.exec('ALTER TABLE sessions ADD COLUMN effort_level TEXT');
  }
}

function getSessionEffort(sessions, sessionKey) {
  if (!sessions?.db || !sessionKey) return null;
  try {
    const val = sessions.db.prepare('SELECT effort_level FROM sessions WHERE key=?').get(sessionKey)?.effort_level;
    return normalizeSessionEffort(val) || null;
  } catch { return null; }
}

function setSessionEffort(sessions, sessionKey, level) {
  const normalized = normalizeSessionEffort(level);
  if (normalized === undefined) throw new Error(`Invalid effort level: ${level}`);
  sessions.db.prepare('INSERT OR IGNORE INTO sessions (key) VALUES (?)').run(sessionKey);
  sessions.db.prepare('UPDATE sessions SET effort_level=? WHERE key=?').run(normalized, sessionKey);
  return normalized;
}

function resolveEffortTier(config) {
  const raw = config && config.agentEffort;
  if (typeof raw === 'string' && EFFORT_TIERS.includes(raw)) return raw;
  return DEFAULT_EFFORT;
}

function effortDefaults(config) {
  return EFFORT_PRESETS[resolveEffortTier(config)] || EFFORT_PRESETS[DEFAULT_EFFORT];
}

module.exports = {
  EFFORT_PRESETS,
  EFFORT_TIERS,
  DEFAULT_EFFORT,
  SESSION_EFFORT_LEVELS,
  normalizeSessionEffort,
  parseEffortCommand,
  ensureEffortColumn,
  getSessionEffort,
  setSessionEffort,
  resolveEffortTier,
  effortDefaults,
};
