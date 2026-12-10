'use strict';

/**
 * Harness profile.
 * - `default`: full scaffolding (standing working method + soft end-of-turn nudges).
 * - `lean`: hands more decisions to the model (lazy tool schemas, model-chosen
 *   exec timeouts, usage meter, no prescriptive working-method or end-of-turn guards).
 * - `triforce`: Execute→Verify→Fix runtime harness (domain-agnostic mutation
 *   tracking, weak-vs-strong behavioral check verification, stuck-failure
 *   root-cause breakout, bounded fix rounds).
 *
 * Set with config.harnessProfile, PERSONA_HARNESS, or SPORE_HARNESS.
 */
function harnessProfile(config = {}) {
  const raw = String(config?.harnessProfile || process.env.PERSONA_HARNESS || process.env.SPORE_HARNESS || '').trim().toLowerCase();
  if (raw === 'lean') return 'lean';
  if (raw === 'triforce') return 'triforce';
  return 'default';
}

function isLean(config = {}) {
  return harnessProfile(config) === 'lean';
}

function isTriforce(config = {}) {
  return harnessProfile(config) === 'triforce';
}

const LEAN_EXEC_DEFAULT_MS = 120_000;
const LEAN_EXEC_MAX_MS = 3_600_000;

function formatMeter({ step, contextTokens, contextLimit, inputTokens, outputTokens, elapsedMs }) {
  const k = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1)}K` : String(Math.round(n || 0)));
  const pct = contextLimit ? ` (${Math.round((contextTokens / contextLimit) * 100)}% of ${k(contextLimit)})` : '';
  return `[meter: step ${step} · context ${k(contextTokens)}${pct} · this turn ${k(inputTokens)} in / ${k(outputTokens)} out · ${Math.round((elapsedMs || 0) / 1000)}s elapsed]`;
}

module.exports = { harnessProfile, isLean, isTriforce, formatMeter, LEAN_EXEC_DEFAULT_MS, LEAN_EXEC_MAX_MS };
