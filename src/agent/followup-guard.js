'use strict';

// Follow-up guard. A turn may not end on a commitment that nothing will keep.
//
// Two cases, each checked once per turn by the agent loop before a final
// answer is accepted:
//
//   reviewIntentOnly  the reply only announces work ("Yes, starting now.",
//                     "Checking that now.") and carries no result. The turn
//                     would stop there and the user would see nothing more.
//   reviewFollowups   the reply promises to report back later ("I'll post the
//                     results when it finishes") but nothing will re-enter the
//                     session: no schedule_wakeup or delegate_task this turn
//                     and no wakeup already pending.
//
// Either returns a one-shot nudge the loop appends as a system note, so the
// model does the work, schedules the follow-up, or drops the promise.

const PROMISE_RE = new RegExp(
  String.raw`\b(?:i['’]ll|i will|i['’]m going to|i am going to|will)\s+(?:also\s+|then\s+|again\s+)?` +
  String.raw`(?:post|report(?: back)?|share|send|drop|update (?:you|this|the thread|here)|check (?:back|again|in)|follow up|circle back|ping|let (?:you|them|\w+) know|keep (?:you )?posted|re-?check|look again)\b`,
  'i'
);
// Verbs that are also common in present-tense narration only count as a
// promise when the same sentence carries a time (TIMED_RE).
const PROMISE_TIMED_RE = new RegExp(
  String.raw`\b(?:(?:i['’]ll|i will|i['’]m going to|i am going to)\s+(?:also\s+|then\s+|again\s+)?` +
  String.raw`(?:check|read|look at|confirm|tell|message|reply|notify|ask|pick (?:this|it) up|come back|get back|launch|start)\b` +
  String.raw`|my next check\b|i check (?:\w+ ){0,3}(?:at|in)\b)`,
  'i'
);
// Offers and conditionals are not commitments.
const OFFER_RE = /\b(?:if you(?:['’]d)? (?:want|like|prefer)|want me to|should i|shall i|say (?:if|the word)|happy to|can also|could also|if needed|on request|when you ask|let me know if)\b/i;
// Commitments made by the system itself (cron, bots) are fine.
const SYSTEM_RE = /\b(?:the (?:bot|tracker|watcher|cron|card|poller|collector)|it) will (?:post|report|send|update)\b/i;
// "When you say go" hands the turn to the user; it is not a follow-up owed.
const USER_GATED_RE = /\b(?:when|once|after|if|until) you\b|\byour (?:go|ok|call)\b/i;
const TIMED_RE = /\b(?:in (?:~|about |around )?\d+\s*(?:s|sec|seconds?|m|min|mins|minutes?|h|hours?)\b|at ~?\d{1,2}[:.]\d{2}|around ~?\d{1,2}[:.]?\d{0,2}\s*(?:z|utc)?\b|~\d+\s*(?:min|h)\b|tomorrow|tonight|every (?:\d+|hour|day|morning|night|run|step)|hourly|as soon as|once (?:it|the|that|this|they|you)|when (?:it|the|that|this|they|you)|from now on|until)|\d{1,2}:\d{2}/i;

// Tools whose results come back into the session on their own.
const REENTRY_TOOLS = new Set(['schedule_wakeup', 'delegate_task']);

const INTENT_PREFIX = String.raw`^(?:(?:ok(?:ay)?|sure|got it|right|yes|yep|on it)[,.!:\s—-]+)?(?:(?:first|now|next),?\s+)?`;
const INTENT_RE = new RegExp(
  INTENT_PREFIX + '(?:' +
  String.raw`let me\b(?! know)|` +
  String.raw`i['’]ll (?:first |now |quickly |go |get )?(?:check|look|dig|verify|confirm|read|pull|grep|inspect|find|investigate|take a look|start|started|run|see|search|trace|compare|go through|open|do|write|build|register|set|fix|test|try)\b|` +
  String.raw`i['’]m (?:now |first )?(?:checking|looking|digging|verifying|reading|pulling|searching|tracing|starting|working on|on it|going to (?:check|look|dig|verify|read|run|start|do))\b|` +
  String.raw`i am (?:now )?(?:checking|looking|starting|working on)\b|going to (?:check|look|start)\b|` +
  String.raw`starting (?:now|on (?:it|that|this))\b|getting started\b|working on (?:it|that|this)\b|` +
  String.raw`on it\b|one (?:moment|sec)\b|give me a (?:sec|second|moment|minute)\b|stand by\b|hang on\b)`,
  'i'
);
// A bare gerund ("Checking how usage is tracked now.") counts only with
// "now", "first" or a trailing ellipsis; "Reading the docs is fine." must not.
const INTENT_GERUND_RE = new RegExp(
  INTENT_PREFIX +
  String.raw`(?:checking|looking (?:into|at|for|through)|digging (?:into|through)|verifying|pulling up|reading|searching|inspecting|investigating|tracing|adding|fixing|running|comparing|reviewing|going through|testing|registering|building|writing)\b` +
  String.raw`(?:\s+first\b|.*(?:\bnow\b|…|\.\.\.)[.!]?$)`,
  'i'
);

function sentencesOf(text) {
  return String(text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .split(/(?<=[.!?])\s+|\n+/)
    .map(s => s.trim())
    .filter(Boolean);
}

function findPromises(text) {
  if (!text || typeof text !== 'string') return [];
  const out = [];
  for (const s of sentencesOf(text)) {
    if (!PROMISE_RE.test(s) && !(PROMISE_TIMED_RE.test(s) && TIMED_RE.test(s) && !USER_GATED_RE.test(s))) continue;
    if (OFFER_RE.test(s) || SYSTEM_RE.test(s)) continue;
    out.push(s.slice(0, 240));
  }
  return out;
}

function hasPendingWakeup(db, sessionKey) {
  if (!db || !sessionKey) return false;
  try {
    const row = db.prepare('SELECT COUNT(*) AS n FROM wakeups WHERE session_key = ? AND fired = 0 AND fire_at > ?')
      .get(sessionKey, Date.now());
    return Number(row?.n || 0) > 0;
  } catch {
    return false;
  }
}

function hasReentry({ toolNames, db, sessionKey }) {
  for (const name of toolNames || []) if (REENTRY_TOOLS.has(name)) return true;
  return hasPendingWakeup(db, sessionKey);
}

function isIntentSentence(sentence) {
  if (!sentence || TIMED_RE.test(sentence)) return false;
  return INTENT_RE.test(sentence) || INTENT_GERUND_RE.test(sentence);
}

/**
 * The line that only announces upcoming work, or null when the text carries a
 * result. A result is anything long, a code block, a table, a list, or a
 * question (which hands the turn to the user). The last sentence is always
 * checked; when the turn ran no tools at all, an announcement anywhere in a
 * short reply counts ("Yes, starting now. Sorry for the delay.").
 */
function intentOnlyLine(text, { ranTools = true } = {}) {
  if (!text || typeof text !== 'string') return null;
  const t = text.trim();
  if (!t || t === 'NO_REPLY') return null;
  if (/```|\n\s*\|.*\|/.test(t)) return null;
  if ((t.match(/^\s*(?:[-*•]|\d+[.)])\s+/gm) || []).length >= 2) return null;
  if (t.length > 320) return null;
  if (/\?/.test(t)) return null;
  const parts = sentencesOf(t);
  const last = parts[parts.length - 1] || '';
  if (isIntentSentence(last)) return last;
  if (!ranTools) {
    const hit = parts.find(isIntentSentence);
    if (hit) return hit;
  }
  return null;
}

/** @returns {null | { promises: string[], nudge: string }} */
function reviewFollowups({ texts, toolNames, db, sessionKey, canSchedule = true }) {
  const promises = [];
  for (const t of texts || []) promises.push(...findPromises(t));
  if (!promises.length) return null;
  if (hasReentry({ toolNames, db, sessionKey })) return null;
  const nudge = '[SYSTEM: Follow-up guard. This reply commits to a future action, but nothing will re-enter this session to do it ' +
    '(no schedule_wakeup or delegate_task this turn, and no wakeup pending). Committed lines:\n' +
    promises.slice(0, 4).map(p => `- "${p}"`).join('\n') +
    (canSchedule
      ? '\nIf the commitment is real, call schedule_wakeup with a self-contained prompt that says exactly what to do and report, or do the work now. '
      : '\nIf the commitment is real, do the work now in this turn. ') +
    'If it is not real, rewrite the final answer without it. Then give your final answer again.]';
  return { promises, nudge };
}

/** @returns {null | { line: string, nudge: string }} */
function reviewIntentOnly({ finalText, toolNames, db, sessionKey }) {
  const ranTools = Array.isArray(toolNames) && toolNames.length > 0;
  const line = intentOnlyLine(finalText, { ranTools });
  if (!line) return null;
  if (hasReentry({ toolNames, db, sessionKey })) return null;
  const nudge = '[SYSTEM: Intent-only guard. Your final answer only announces work you have not done yet ' +
    `("${line.slice(0, 240)}") and contains no result, so the turn would stop here and the user would see nothing more. ` +
    'Do that work now with tool calls, then give the actual answer. Do not repeat the announcement. ' +
    'If you cannot do it, say in one line what blocked you.]';
  return { line, nudge };
}

module.exports = {
  findPromises,
  hasPendingWakeup,
  intentOnlyLine,
  reviewFollowups,
  reviewIntentOnly,
};
