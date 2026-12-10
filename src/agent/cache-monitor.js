'use strict';

// Prompt-cache monitor.
//
// Providers bill a cached prompt prefix at a fraction of the normal input
// price, but only while the prefix is byte-identical to the previous call and
// the cache has not expired. This module answers two questions the usage
// numbers alone cannot: how much of each session's input is actually served
// from cache, and, when a call misses, which part of the request changed.
//
//   snapshot(sessionKey, request)   short hashes of model / tools / system /
//                                   each message, taken just before send.
//   record(sessionKey, snap, usage) compares with the session's previous
//                                   snapshot and returns the hit rate plus,
//                                   for a cold call, the first component that
//                                   changed: model, tools, system, history
//                                   (with the index of the first changed
//                                   message), ttl_expired, or first_call.
//   stats() / sessionStats(key)     running totals since process start.
//
// Never throws; a monitoring failure must not affect a model call.

const crypto = require('crypto');

const MAX_SESSIONS = 500;
const TTL_MS = 5 * 60 * 1000;
// A call is "cold" when less than this share of its input came from cache...
const COLD_READ_FRACTION = 0.2;
// ...and the prompt is big enough for caching to matter at all.
const MIN_PROMPT_TOKENS = 4000;

const sessions = new Map();   // sessionKey -> { snap, ts, totals }
const totals = { calls: 0, coldCalls: 0, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasons: {} };

function stripCacheControl(key, value) {
  return key === 'cache_control' ? undefined : value;
}

function hashOf(value) {
  let text;
  try { text = typeof value === 'string' ? value : JSON.stringify(value, stripCacheControl); } catch { text = String(value); }
  return crypto.createHash('sha1').update(text || '').digest('hex').slice(0, 12);
}

function systemText(system) {
  if (typeof system === 'string') return system;
  if (Array.isArray(system)) return system.map(block => (typeof block === 'string' ? block : (block?.text || ''))).join('\n\u0000');
  return '';
}

/** Hashes of the request's cacheable parts. Returns null on any failure. */
function snapshot(sessionKey, request = {}) {
  try {
    if (!sessionKey) return null;
    const messages = Array.isArray(request.messages) ? request.messages : [];
    // Only the first system block is the stable part; later blocks carry
    // per-turn context and are expected to change.
    const system = Array.isArray(request.system) ? request.system : [request.system];
    return {
      model: hashOf(request.model || ''),
      tools: hashOf(Array.isArray(request.tools) ? request.tools : []),
      system: hashOf(systemText(system.slice(0, 1))),
      messages: messages.map(hashOf),
      at: Date.now(),
    };
  } catch {
    return null;
  }
}

function firstChangedMessage(prev, next) {
  const n = Math.min(prev.length, next.length);
  for (let i = 0; i < n; i++) if (prev[i] !== next[i]) return i;
  // The new request is shorter than the old one: history was replaced.
  return next.length < prev.length ? next.length : -1;
}

function breakReason(prev, snap) {
  if (!prev) return { reason: 'first_call' };
  if (prev.snap.model !== snap.model) return { reason: 'model' };
  if (prev.snap.tools !== snap.tools) return { reason: 'tools' };
  if (prev.snap.system !== snap.system) return { reason: 'system' };
  if (snap.at - prev.ts > TTL_MS) return { reason: 'ttl_expired', idleMs: snap.at - prev.ts };
  const at = firstChangedMessage(prev.snap.messages, snap.messages);
  if (at >= 0) return { reason: 'history', changedAt: at, messageCount: snap.messages.length };
  return { reason: 'unknown' };
}

function emptyTotals() {
  return { calls: 0, coldCalls: 0, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasons: {} };
}

function addUsage(target, numbers, cold, reason) {
  target.calls += 1;
  target.inputTokens += numbers.total;
  target.cacheReadTokens += numbers.read;
  target.cacheWriteTokens += numbers.write;
  if (cold) {
    target.coldCalls += 1;
    target.reasons[reason] = (target.reasons[reason] || 0) + 1;
  }
}

/**
 * Compare this call with the session's previous one.
 * @returns {null | { hitRate:number, readTokens:number, writeTokens:number,
 *   promptTokens:number, cold:boolean, reason?:string, changedAt?:number,
 *   messageCount?:number, idleMs?:number }}
 */
function record(sessionKey, snap, usage = {}) {
  try {
    if (!sessionKey || !snap) return null;
    const read = Number(usage.cache_read_input_tokens) || 0;
    const write = Number(usage.cache_creation_input_tokens) || 0;
    const fresh = Number(usage.input_tokens) || 0;
    const total = read + write + fresh;
    const prev = sessions.get(sessionKey) || null;
    const hitRate = total > 0 ? read / total : 0;
    const cold = total >= MIN_PROMPT_TOKENS && hitRate < COLD_READ_FRACTION;
    const why = cold ? breakReason(prev, snap) : {};

    if (!prev && sessions.size >= MAX_SESSIONS) sessions.delete(sessions.keys().next().value);
    const sessionTotals = prev?.totals || emptyTotals();
    // A session's first call cannot hit a cache; it is counted but not as a break.
    const countsAsCold = cold && why.reason !== 'first_call';
    addUsage(sessionTotals, { total, read, write }, countsAsCold, why.reason);
    addUsage(totals, { total, read, write }, countsAsCold, why.reason);
    sessions.delete(sessionKey);
    sessions.set(sessionKey, { snap, ts: snap.at, totals: sessionTotals });

    return { hitRate, readTokens: read, writeTokens: write, promptTokens: total, cold, ...why };
  } catch {
    return null;
  }
}

function summarize(t) {
  return {
    calls: t.calls,
    coldCalls: t.coldCalls,
    inputTokens: t.inputTokens,
    cacheReadTokens: t.cacheReadTokens,
    cacheWriteTokens: t.cacheWriteTokens,
    hitRate: t.inputTokens > 0 ? Math.round((t.cacheReadTokens / t.inputTokens) * 1000) / 1000 : 0,
    breakReasons: { ...t.reasons },
  };
}

function stats() {
  return { ...summarize(totals), sessions: sessions.size };
}

function sessionStats(sessionKey) {
  const entry = sessions.get(sessionKey);
  return entry ? summarize(entry.totals) : null;
}

function reset() {
  sessions.clear();
  Object.assign(totals, emptyTotals());
}

module.exports = { snapshot, record, stats, sessionStats, reset, hashOf, TTL_MS, COLD_READ_FRACTION, MIN_PROMPT_TOKENS };
