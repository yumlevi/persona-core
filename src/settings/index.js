/**
 * settings/index.js — public surface.
 *
 *   const settings = require('./settings');
 *   settings.boot({ dataDir, settingsDbPath });
 *   settings.get('voice.silenceThresholdMs');
 *   settings.modelForTier('planner');
 *   settings.snapshot();           // nested object view
 *   settings.snapshotFlat();
 *   settings.subscribe('voice.*', handler);
 *   settings.applyPatch({ ... }, { actor: 'settings-ui' });
 */

'use strict';

const registry = require('./registry');
const store = require('./store');
const loader = require('./loader');
const transport = require('./transport');
const { matchGlob } = require('./paths');

function get(key) { return store.get(key); }

function has(key) { return store.has(key); }

function provenance(key) { return store.provenance(key); }
function isEnvLocked(key) { return store.isEnvLocked(key); }

/**
 * Reserved model prefixes. A model using one of them is only ever served by
 * the plugin that owns it, and only for a turn that carries a live interactive
 * authorization. Every other caller — a background turn, another user, a
 * sub-agent, a tool-internal or plugin-internal call — must never resolve one,
 * so `modelForTier` skips them unless the caller explicitly opts in with
 * `{ allowSubscription: true }`.
 */
const RESERVED_MODEL_PREFIXES = Object.freeze(['chatgpt-sub']);

/**
 * The reserved prefix of a model string, or null. Trims surrounding whitespace
 * and case-folds the prefix, so an odd string fails closed instead of being
 * treated as an ordinary model.
 */
function reservedPrefixOf(model) {
  const raw = String(model || '').trim();
  const slash = raw.indexOf('/');
  if (slash <= 0) return null;
  const prefix = raw.slice(0, slash).trim().toLowerCase();
  return RESERVED_MODEL_PREFIXES.includes(prefix) ? prefix : null;
}

function isReservedModel(model) {
  return reservedPrefixOf(model) !== null;
}

/**
 * Every configured candidate for a tier, in resolution order: the tier's own
 * value first, then its declared fallback chain. Raw — reserved models are NOT
 * filtered out here.
 */
function modelCandidatesForTier(tier) {
  const key = String(tier || '').startsWith('models.') ? String(tier) : `models.${tier}`;
  const def = registry.get(key);
  if (!def) return [];
  const out = [];
  const direct = store.get(key);
  if (direct) out.push(direct);
  if (Array.isArray(def.fallbackChain)) {
    for (const fkey of def.fallbackChain) {
      const v = store.get(fkey);
      if (v && !out.includes(v)) out.push(v);
    }
  }
  return out;
}

/**
 * Resolve a model tier with fallback chain. The chain is declared once
 * on each model SettingDef via `fallbackChain`. Replaces the duplicated
 * `plannerModel || normalModel || casualModel` ladders.
 *
 *   settings.modelForTier('planner')
 *   settings.modelForTier('subagent', { strict: true })
 *   settings.modelForTier('normal', { allowSubscription: true })  // opt in
 *
 * Reserved (chatgpt-sub) models are denied by default: a denied value is
 * skipped and the next candidate of the tier's chain is used instead. The
 * opt-in is only for the agent loop, which authorizes the turn itself.
 */
function modelForTier(tier, opts = {}) {
  const key = tier.startsWith('models.') ? tier : `models.${tier}`;
  const def = registry.get(key);
  if (!def) return null;

  const allowSubscription = opts.allowSubscription === true;
  const usable = (value) => !!value && (allowSubscription || !isReservedModel(value));

  const direct = store.get(key);
  if (usable(direct)) return direct;
  if (opts.strict) return null;

  if (Array.isArray(def.fallbackChain)) {
    for (const fkey of def.fallbackChain) {
      const v = store.get(fkey);
      if (usable(v)) return v;
    }
  }
  return null;
}

function snapshotFlat() { return store.snapshotFlat(); }
function snapshot() { return store.snapshotNested(); }

/**
 * Snapshot suitable for the settings UI: secrets masked, provenance
 * stamped, env-lock flag attached.
 */
function snapshotForUI(opts = {}) {
  const wantScope = opts.scope || null;
  const flat = store.snapshotFlat();
  const out = { values: {}, meta: {} };
  const hasSecretValue = (value) => {
    if (Array.isArray(value)) return value.length > 0;
    if (value && typeof value === 'object') return Object.keys(value).length > 0;
    return !!value;
  };
  for (const [key, value] of Object.entries(flat)) {
    const def = registry.get(key);
    if (!def) continue;
    if (wantScope && !def.scope.includes(wantScope)) continue;
    out.values[key] = def.secret ? (hasSecretValue(value) ? '__set__' : null) : value;
    out.meta[key] = {
      provenance: store.provenance(key),
      envLocked: store.isEnvLocked(key),
      envVar: def.envVar || null,
      type: def.type,
      label: def.label || null,
      group: def.group || null,
      secret: !!def.secret,
    };
  }
  return out;
}

function subscribe(pattern, handler) { return store.subscribe(pattern, handler); }

function applyPatch(patch, opts) { return transport.applyPatch(patch, opts); }

/**
 * Translate a legacy nested wizard / settings payload into a flat
 * patch ready for applyPatch. See transport.flattenWizardPayload for
 * the supported input shape.
 */
function flattenWizardPayload(body) { return transport.flattenWizardPayload(body); }

function listByGroup(group) { return registry.listByGroup(group); }
function listByScope(scope) { return registry.listByScope(scope); }
function listByPlugin(pluginId) { return registry.listByPlugin(pluginId); }
function getDef(key) { return registry.get(key); }
function allDefs() { return registry.all(); }

function boot(opts) { return loader.boot(opts); }
function isBooted() { return loader.isBooted(); }

module.exports = {
  // boot
  boot, isBooted,
  // reads
  get, has, provenance, isEnvLocked,
  modelForTier, modelCandidatesForTier,
  reservedPrefixOf, isReservedModel, RESERVED_MODEL_PREFIXES,
  snapshot, snapshotFlat, snapshotForUI,
  // writes + reactivity
  applyPatch, flattenWizardPayload, subscribe,
  // registry introspection
  listByGroup, listByScope, listByPlugin, getDef, allDefs,
  // sub-module access (for tests)
  _registry: registry, _store: store, _loader: loader, _transport: transport,
  matchGlob,
  PatchError: transport.PatchError,
};
