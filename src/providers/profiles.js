'use strict';

/**
 * providers/profiles.js — Provider-agnostic Personal / Work auth & routing profiles.
 *
 * Allows any chat session (web or CLI) to run independently on either:
 *   - 'personal' (default): uses the existing host/plugin settings & env vars unchanged.
 *   - 'work': overlays strictly isolated credentials from `auth_profiles` in settings.db,
 *     with zero process.env fallback and zero cross-profile key leakage, plus optional
 *     model routing preset and/or per-tier model overrides.
 *
 * Secret handling:
 *   - Raw Work profile secrets live ONLY in the dedicated `auth_profiles` table in
 *     settings.db (never in the `settings` table, never in process.env).
 *   - Read APIs return redacted status (`keySet: boolean`, masked placeholder), never raw keys.
 *   - Patch APIs treat `""` or masked placeholder as "leave unchanged", `null` as "clear secret",
 *     and a non-empty string as "set new secret".
 */

const fs = require('fs');
const path = require('path');
const dbModule = require('../settings/db');

const VALID_PROFILES = Object.freeze(['personal', 'work']);
const DEFAULT_PROFILE = 'personal';
const REDACTED_MARKER = '***hidden***';
const DEFAULT_WORK_CLAUDE_CONFIG_DIR = '/workspace/.claude-code-work';

const ROUTING_TIERS = Object.freeze([
  'casual',
  'normal',
  'planner',
  'subagent',
  'learner',
  'recall',
  'imageVlm',
  'videoVlm',
  'audioVlm',
]);

// Canonical per-provider field schema used for merge, redaction, and UI introspection.
const BUILTIN_PROVIDER_SPECS = Object.freeze({
  openrouter: {
    pluginId: 'openrouter-provider',
    label: 'OpenRouter',
    secretFields: ['apiKey'],
    plainFields: ['baseUrl', 'referer', 'title'],
    defaults: { baseUrl: '', referer: '', title: '' },
  },
  anthropic: {
    pluginId: 'anthropic-provider',
    label: 'Anthropic (Claude)',
    secretFields: ['apiKey'],
    plainFields: [],
    defaults: {},
  },
  openai: {
    pluginId: 'openai-provider',
    label: 'OpenAI',
    secretFields: ['apiKey'],
    plainFields: ['baseUrl'],
    defaults: { baseUrl: '' },
  },
  gemini: {
    pluginId: 'gemini-provider',
    label: 'Google Gemini',
    secretFields: ['apiKey'],
    plainFields: [],
    defaults: {},
  },
  zai: {
    pluginId: 'z-ai-provider',
    label: 'Z.ai (GLM)',
    secretFields: ['apiKey'],
    plainFields: ['baseUrl'],
    defaults: { baseUrl: '' },
  },
  'claude-sub': {
    pluginId: 'claude-code-provider',
    label: 'Claude Code (Subscription)',
    secretFields: ['setupToken'],
    plainFields: ['configDir', 'extraUsagePolicy', 'cliPath'],
    defaults: {
      configDir: DEFAULT_WORK_CLAUDE_CONFIG_DIR,
      extraUsagePolicy: 'notify',
      cliPath: '',
    },
  },
});

function normalizeProfile(raw) {
  const v = String(raw || '').trim().toLowerCase();
  if (!v || v === 'personal' || v === 'default') return 'personal';
  if (v === 'work') return 'work';
  return undefined;
}

function isValidProfile(raw) {
  return normalizeProfile(raw) !== undefined;
}

function _isMaskedSecret(val) {
  if (typeof val !== 'string') return false;
  const t = val.trim();
  return t === '' || t === REDACTED_MARKER || /^\*+$/.test(t);
}

function _maskSecret(val) {
  return val ? REDACTED_MARKER : '';
}

function _db(explicitDb) {
  if (explicitDb) return explicitDb;
  const inst = dbModule.instance();
  if (!inst) return null;
  return inst.db;
}

function _ensureAuthProfilesTable(db) {
  if (!db) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS auth_profiles (
      name         TEXT PRIMARY KEY NOT NULL,
      config_json  TEXT NOT NULL DEFAULT '{}',
      updated_at   INTEGER NOT NULL,
      updated_by   TEXT
    )
  `);
}

function _emptyProfileConfig(name = 'work') {
  const providers = {};
  for (const [prov, spec] of Object.entries(BUILTIN_PROVIDER_SPECS)) {
    providers[prov] = { ...spec.defaults };
    for (const sf of spec.secretFields) providers[prov][sf] = '';
  }
  return {
    name,
    providers,
    customProviders: {},
    routingPreset: '',
    models: {},
  };
}

function _normalizeStoredProfile(name, raw) {
  const base = _emptyProfileConfig(name);
  if (!raw || typeof raw !== 'object') return base;

  if (raw.providers && typeof raw.providers === 'object') {
    for (const [prov, spec] of Object.entries(BUILTIN_PROVIDER_SPECS)) {
      const src = raw.providers[prov];
      if (!src || typeof src !== 'object') continue;
      for (const sf of spec.secretFields) {
        if (typeof src[sf] === 'string') base.providers[prov][sf] = src[sf];
      }
      for (const pf of spec.plainFields) {
        if (typeof src[pf] === 'string') base.providers[prov][pf] = src[pf];
      }
    }
    // Preserve any additional third-party plugin provider slots cleanly
    for (const [prov, val] of Object.entries(raw.providers)) {
      if (BUILTIN_PROVIDER_SPECS[prov] || !val || typeof val !== 'object') continue;
      base.providers[prov] = { ...val };
    }
  }

  if (raw.customProviders && typeof raw.customProviders === 'object') {
    for (const [epName, ep] of Object.entries(raw.customProviders)) {
      const cleanName = String(epName || '').trim().toLowerCase();
      if (!cleanName || !ep || typeof ep !== 'object') continue;
      base.customProviders[cleanName] = {
        name: cleanName,
        url: typeof ep.url === 'string' ? ep.url.trim() : '',
        key: typeof ep.key === 'string' ? ep.key : '',
        authHeader: typeof ep.authHeader === 'string' && ep.authHeader.trim() ? ep.authHeader.trim() : 'bearer',
      };
    }
  }

  if (typeof raw.routingPreset === 'string') {
    base.routingPreset = raw.routingPreset.trim();
  }

  if (raw.models && typeof raw.models === 'object') {
    for (const tier of ROUTING_TIERS) {
      const val = raw.models[tier] ?? raw.models[`models.${tier}`];
      if (typeof val === 'string' && val.trim()) {
        base.models[tier] = val.trim();
      }
    }
  }

  return base;
}

/**
 * Load raw profile config (including secrets) from settings.db.
 * Internal server-side use only — NEVER return directly over HTTP/WS.
 */
function getProfileRaw(name = 'work', { db } = {}) {
  const norm = normalizeProfile(name);
  if (!norm || norm === 'personal') return null;
  const conn = _db(db);
  if (!conn) return _emptyProfileConfig(norm);
  try {
    const row = conn.prepare('SELECT config_json, updated_at, updated_by FROM auth_profiles WHERE name = ?').get(norm);
    if (!row) return _emptyProfileConfig(norm);
    const parsed = JSON.parse(row.config_json || '{}');
    const out = _normalizeStoredProfile(norm, parsed);
    out.updatedAt = row.updated_at || null;
    out.updatedBy = row.updated_by || null;
    return out;
  } catch {
    return _emptyProfileConfig(norm);
  }
}

function _hasCredentialsFile(configDir) {
  try {
    const dir = String(configDir || DEFAULT_WORK_CLAUDE_CONFIG_DIR).trim() || DEFAULT_WORK_CLAUDE_CONFIG_DIR;
    const p = path.join(dir, '.credentials.json');
    if (!fs.existsSync(p)) return false;
    const st = fs.statSync(p);
    return st.isFile() && st.size > 10;
  } catch {
    return false;
  }
}

/**
 * Redact a raw profile config for safe API/UI transport.
 * Replaces every secret with REDACTED_MARKER (or '') and emits explicit booleans
 * (`apiKeySet`, `setupTokenSet`, `keySet`, `configured`).
 */
function redactProfile(raw) {
  const data = _normalizeStoredProfile(raw?.name || 'work', raw);
  const providers = {};

  for (const [prov, spec] of Object.entries(BUILTIN_PROVIDER_SPECS)) {
    const src = data.providers[prov] || {};
    const entry = {};
    let hasSecret = false;
    for (const sf of spec.secretFields) {
      const set = Boolean(src[sf]);
      if (set) hasSecret = true;
      entry[sf] = _maskSecret(src[sf]);
      entry[`${sf}Set`] = set;
    }
    for (const pf of spec.plainFields) {
      entry[pf] = typeof src[pf] === 'string' ? src[pf] : (spec.defaults[pf] ?? '');
    }
    if (prov === 'claude-sub') {
      const dir = entry.configDir || DEFAULT_WORK_CLAUDE_CONFIG_DIR;
      entry.configDir = dir;
      entry.hasCredentialsFile = _hasCredentialsFile(dir);
      entry.configured = hasSecret || entry.hasCredentialsFile;
    } else {
      entry.configured = hasSecret;
    }
    providers[prov] = entry;
  }

  // Redact any extra unknown plugin provider entries defensively
  for (const [prov, val] of Object.entries(data.providers)) {
    if (providers[prov] || !val || typeof val !== 'object') continue;
    const entry = {};
    for (const [k, v] of Object.entries(val)) {
      if (/key|token|secret|pass/i.test(k) && typeof v === 'string') {
        entry[k] = _maskSecret(v);
        entry[`${k}Set`] = Boolean(v);
      } else {
        entry[k] = v;
      }
    }
    providers[prov] = entry;
  }

  const customProviders = {};
  for (const [epName, ep] of Object.entries(data.customProviders || {})) {
    customProviders[epName] = {
      name: epName,
      url: ep.url || '',
      key: _maskSecret(ep.key),
      keySet: Boolean(ep.key),
      authHeader: ep.authHeader || 'bearer',
      configured: Boolean(ep.url),
    };
  }

  return {
    name: data.name,
    providers,
    customProviders,
    routingPreset: data.routingPreset || '',
    models: { ...(data.models || {}) },
    updatedAt: raw?.updatedAt || null,
    updatedBy: raw?.updatedBy || null,
  };
}

function getProfileRedacted(name = 'work', opts = {}) {
  return redactProfile(getProfileRaw(name, opts));
}

/**
 * Merge a partial patch into the stored profile config and persist to settings.db.
 *
 * Secret merge rules (for `apiKey`, `setupToken`, `customProviders[x].key`):
 *   - undefined or "" or "***hidden***" → preserve existing secret
 *   - null                              → explicitly clear secret to ""
 *   - non-empty string                  → replace secret
 */
function saveProfilePatch(name = 'work', patch = {}, { db, updatedBy = 'operator' } = {}) {
  const norm = normalizeProfile(name);
  if (!norm || norm === 'personal') {
    throw new Error(`Cannot save auth profile '${name}': only non-personal profiles (e.g. 'work') are stored here.`);
  }
  const conn = _db(db);
  if (!conn) throw new Error('[auth-profiles] settings DB not open');
  _ensureAuthProfilesTable(conn);

  const current = getProfileRaw(norm, { db: conn });
  const next = _normalizeStoredProfile(norm, current);

  if (patch && typeof patch === 'object') {
    if (patch.providers && typeof patch.providers === 'object') {
      for (const [prov, pPatch] of Object.entries(patch.providers)) {
        if (!pPatch || typeof pPatch !== 'object') continue;
        const spec = BUILTIN_PROVIDER_SPECS[prov];
        if (spec) {
          const dst = next.providers[prov] || { ...spec.defaults };
          for (const sf of spec.secretFields) {
            if (!Object.prototype.hasOwnProperty.call(pPatch, sf)) continue;
            const val = pPatch[sf];
            if (val === null) {
              dst[sf] = '';
            } else if (typeof val === 'string' && !_isMaskedSecret(val)) {
              dst[sf] = val.trim();
            }
          }
          for (const pf of spec.plainFields) {
            if (!Object.prototype.hasOwnProperty.call(pPatch, pf)) continue;
            const val = pPatch[pf];
            if (val === null) {
              dst[pf] = spec.defaults[pf] ?? '';
            } else if (typeof val === 'string') {
              dst[pf] = val.trim();
            }
          }
          next.providers[prov] = dst;
        } else {
          // Generic provider slot merge
          const dst = { ...(next.providers[prov] || {}) };
          for (const [k, val] of Object.entries(pPatch)) {
            const isSecretKey = /key|token|secret|pass/i.test(k);
            if (val === null) {
              dst[k] = '';
            } else if (isSecretKey) {
              if (typeof val === 'string' && !_isMaskedSecret(val)) dst[k] = val.trim();
            } else if (typeof val === 'string') {
              dst[k] = val.trim();
            } else if (typeof val === 'boolean' || typeof val === 'number') {
              dst[k] = val;
            }
          }
          next.providers[prov] = dst;
        }
      }
    }

    if (Object.prototype.hasOwnProperty.call(patch, 'customProviders')) {
      if (patch.customProviders === null) {
        next.customProviders = {};
      } else if (patch.customProviders && typeof patch.customProviders === 'object') {
        const replaceAll = patch.replaceCustomProviders === true;
        const merged = replaceAll ? {} : { ...next.customProviders };
        for (const [rawName, epPatch] of Object.entries(patch.customProviders)) {
          const epName = String(rawName || '').trim().toLowerCase();
          if (!epName) continue;
          if (epPatch === null) {
            delete merged[epName];
            continue;
          }
          if (!epPatch || typeof epPatch !== 'object') continue;
          const prev = next.customProviders[epName] || { name: epName, url: '', key: '', authHeader: 'bearer' };
          const updated = { ...prev, name: epName };
          if (Object.prototype.hasOwnProperty.call(epPatch, 'url')) {
            updated.url = epPatch.url === null ? '' : String(epPatch.url || '').trim();
          }
          if (Object.prototype.hasOwnProperty.call(epPatch, 'authHeader')) {
            updated.authHeader = epPatch.authHeader === null ? 'bearer' : (String(epPatch.authHeader || '').trim() || 'bearer');
          }
          if (Object.prototype.hasOwnProperty.call(epPatch, 'key')) {
            const kVal = epPatch.key;
            if (kVal === null) updated.key = '';
            else if (typeof kVal === 'string' && !_isMaskedSecret(kVal)) updated.key = kVal.trim();
          }
          if (updated.url) {
            merged[epName] = updated;
          } else if (replaceAll) {
            delete merged[epName];
          } else {
            merged[epName] = updated;
          }
        }
        next.customProviders = merged;
      }
    }

    if (Object.prototype.hasOwnProperty.call(patch, 'routingPreset')) {
      next.routingPreset = patch.routingPreset === null ? '' : String(patch.routingPreset || '').trim();
    }

    if (Object.prototype.hasOwnProperty.call(patch, 'models')) {
      if (patch.models === null) {
        next.models = {};
      } else if (patch.models && typeof patch.models === 'object') {
        const nextModels = { ...next.models };
        for (const tier of ROUTING_TIERS) {
          const hasBare = Object.prototype.hasOwnProperty.call(patch.models, tier);
          const hasPrefixed = Object.prototype.hasOwnProperty.call(patch.models, `models.${tier}`);
          if (!hasBare && !hasPrefixed) continue;
          const val = hasBare ? patch.models[tier] : patch.models[`models.${tier}`];
          if (val === null || String(val || '').trim() === '') {
            delete nextModels[tier];
          } else {
            nextModels[tier] = String(val).trim();
          }
        }
        next.models = nextModels;
      }
    }
  }

  const now = Date.now();
  const toPersist = {
    providers: next.providers,
    customProviders: next.customProviders,
    routingPreset: next.routingPreset,
    models: next.models,
  };
  conn.prepare(`
    INSERT INTO auth_profiles (name, config_json, updated_at, updated_by)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(name) DO UPDATE SET
      config_json = excluded.config_json,
      updated_at  = excluded.updated_at,
      updated_by  = excluded.updated_by
  `).run(norm, JSON.stringify(toPersist), now, String(updatedBy || 'operator'));

  return getProfileRedacted(norm, { db: conn });
}

/**
 * Build a strictly isolated host-config overlay for the requested profile.
 *
 * - For 'personal' (or empty): returns `baseConfig` unchanged (zero overhead, zero behavior change).
 * - For 'work': returns a shallow-cloned config with `_profile: 'work'` and `_profileScoped: true`
 *   where EVERY provider credential, plugin slot, customProviders map, and `_isOAuth` flag is
 *   populated EXCLUSIVELY from the stored Work profile (empty string if unconfigured).
 *   Never copies Personal API keys or touches `process.env`.
 */
function configForProfile(baseConfig, profile, { db, profileData = null } = {}) {
  const norm = normalizeProfile(profile) || DEFAULT_PROFILE;
  if (norm === DEFAULT_PROFILE) return baseConfig;

  const base = baseConfig || {};
  const data = profileData ? _normalizeStoredProfile(norm, profileData) : getProfileRaw(norm, { db });
  const p = data.providers || {};

  const or = p.openrouter || {};
  const ant = p.anthropic || {};
  const oai = p.openai || {};
  const gem = p.gemini || {};
  const zai = p.zai || {};
  const cc = p['claude-sub'] || {};

  const workClaudeDir = (cc.configDir && cc.configDir.trim()) || DEFAULT_WORK_CLAUDE_CONFIG_DIR;
  const antKey = ant.apiKey || '';
  const isOAuth = Boolean(antKey && antKey.includes('sk-ant-oat'));

  // Clone base plugins map without leaking any personal provider plugin slots
  const basePlugins = base.plugins && typeof base.plugins === 'object' ? { ...base.plugins } : {};
  basePlugins['openrouter-provider'] = {
    ...(basePlugins['openrouter-provider'] || {}),
    apiKey: or.apiKey || '',
    baseUrl: or.baseUrl || '',
    referer: or.referer || '',
    title: or.title || '',
  };
  basePlugins['anthropic-provider'] = {
    ...(basePlugins['anthropic-provider'] || {}),
    apiKey: antKey,
  };
  basePlugins['openai-provider'] = {
    ...(basePlugins['openai-provider'] || {}),
    apiKey: oai.apiKey || '',
    baseUrl: oai.baseUrl || '',
  };
  basePlugins['gemini-provider'] = {
    ...(basePlugins['gemini-provider'] || {}),
    apiKey: gem.apiKey || '',
  };
  basePlugins['z-ai-provider'] = {
    ...(basePlugins['z-ai-provider'] || {}),
    apiKey: zai.apiKey || '',
    baseUrl: zai.baseUrl || '',
  };
  basePlugins['claude-code-provider'] = {
    ...(basePlugins['claude-code-provider'] || {}),
    setupToken: cc.setupToken || '',
    configDir: workClaudeDir,
    extraUsagePolicy: cc.extraUsagePolicy || 'notify',
    cliPath: cc.cliPath || (basePlugins['claude-code-provider']?.cliPath || ''),
  };
  basePlugins['local-oai-provider'] = {
    ...(basePlugins['local-oai-provider'] || {}),
    baseUrl: '',
    apiKey: '',
    authHeader: 'bearer',
  };

  // Clone customProviders strictly from Work profile
  const customProviders = {};
  for (const [epName, ep] of Object.entries(data.customProviders || {})) {
    if (!ep?.url) continue;
    customProviders[epName] = {
      name: epName,
      url: ep.url,
      key: ep.key || '',
      authHeader: ep.authHeader || 'bearer',
    };
  }

  return {
    ...base,
    _profile: norm,
    _profileScoped: true,
    _isOAuth: isOAuth,
    // Strictly replace every top-level provider key so nothing leaks from Personal
    openrouterApiKey: or.apiKey || '',
    openrouterBaseUrl: or.baseUrl || '',
    openrouterReferer: or.referer || '',
    openrouterTitle: or.title || '',
    anthropicApiKey: antKey,
    openaiApiKey: oai.apiKey || '',
    openaiBaseUrl: oai.baseUrl || '',
    geminiApiKey: gem.apiKey || '',
    zaiApiKey: zai.apiKey || '',
    zaiBaseUrl: zai.baseUrl || '',
    localModelBaseUrl: '',
    localModelApiKey: '',
    localModelAuthHeader: 'bearer',
    customProviders,
    plugins: basePlugins,
  };
}

/**
 * Resolve model routing override for a non-personal profile (e.g. 'work').
 *
 * Combines:
 *   1. Work profile's `routingPreset` (looked up in settings/routing-presets.js)
 *   2. Work profile's explicit per-tier `models` overrides (win over preset)
 *
 * Returns null if the profile is 'personal' or has neither preset nor tier overrides.
 * Returns `{ source: 'auth-profile', profile, presetName, config: { models, modelLimits } }`,
 * matching the exact `modelRoutingOverride` shape consumed by AgentLoop.
 */
function resolveProfileModelRouting(profile, { db, profileData = null, routingPresets = null } = {}) {
  const norm = normalizeProfile(profile) || DEFAULT_PROFILE;
  if (norm === DEFAULT_PROFILE) return null;

  const data = profileData ? _normalizeStoredProfile(norm, profileData) : getProfileRaw(norm, { db });
  const presetName = (data.routingPreset || '').trim();
  const explicitModels = data.models && typeof data.models === 'object' ? data.models : {};

  let presetModels = {};
  let presetLimits = {};

  if (presetName) {
    try {
      const rp = routingPresets || require('../settings/routing-presets');
      const preset = rp.get(presetName);
      if (preset?.config) {
        if (preset.config.models && typeof preset.config.models === 'object') {
          for (const [k, v] of Object.entries(preset.config.models)) {
            const tierKey = String(k).replace(/^models\./, '').trim();
            if (!tierKey) continue;
            if (typeof v === 'string' && v.trim()) {
              presetModels[tierKey] = v.trim();
            } else if (v && typeof v === 'object') {
              const prov = String(v.provider || '').trim().toLowerCase();
              const model = String(v.model || v.name || '').trim();
              if (model) {
                presetModels[tierKey] = (!prov || prov === 'anthropic' || model.startsWith(`${prov}/`))
                  ? model
                  : `${prov}/${model}`;
              }
            }
          }
        }
        if (preset.config.modelLimits && typeof preset.config.modelLimits === 'object') {
          presetLimits = { ...preset.config.modelLimits };
        }
      }
    } catch { /* preset lookup is best-effort if settings DB is not open */ }
  }

  const mergedModels = { ...presetModels };
  for (const [k, v] of Object.entries(explicitModels)) {
    if (typeof v === 'string' && v.trim()) {
      mergedModels[String(k).replace(/^models\./, '')] = v.trim();
    }
  }

  if (Object.keys(mergedModels).length === 0 && Object.keys(presetLimits).length === 0) {
    return null;
  }

  return {
    source: 'auth-profile',
    profile: norm,
    presetName: presetName || null,
    config: {
      models: mergedModels,
      modelLimits: presetLimits,
    },
  };
}

/**
 * Merge a profile's model routing override with an explicit per-turn/device override.
 * Explicit per-turn override fields win over profile defaults when both are present.
 */
function mergeModelRoutingOverrides(profileOverride, explicitOverride) {
  if (!profileOverride) return explicitOverride || null;
  if (!explicitOverride) return profileOverride;
  const pModels = profileOverride?.config?.models || profileOverride?.models || {};
  const eModels = explicitOverride?.config?.models || explicitOverride?.models || {};
  const pLimits = profileOverride?.config?.modelLimits || profileOverride?.modelLimits || {};
  const eLimits = explicitOverride?.config?.modelLimits || explicitOverride?.modelLimits || {};
  return {
    ...profileOverride,
    ...explicitOverride,
    config: {
      models: { ...pModels, ...eModels },
      modelLimits: { ...pLimits, ...eLimits },
    },
  };
}

/**
 * Helper for provider factories to build a clear missing-credential message.
 */
function missingCredentialError(providerLabel, config, envHint) {
  if (config?._profileScoped && config?._profile) {
    return `${providerLabel} provider (${config._profile} profile): no credentials configured for the '${config._profile}' profile. Configure them in Settings → Profiles → Work.`;
  }
  return `${providerLabel} provider: no API key (${envHint})`;
}

// ── Private ChatGPT-subscription models (chatgpt-sub) ───────────────────────
//
// A chatgpt-sub model is an ordinary Settings model string (`models.normal =
// 'chatgpt-sub/<slug>'`, a Work profile routing preset, …). Nothing here grants
// access by itself: a turn may send such a model only when the turn gate, the
// settings/profile routing of that turn and the operator allowlist all agree,
// and every check is re-run at call time and fails closed (null) on any error.

const CHATGPT_SUB_PREFIX = 'chatgpt-sub';
const CHATGPT_SUB_USER_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
// Same shape the codex-sub plugin accepts on the wire.
const CHATGPT_SUB_MODEL_RE = /^chatgpt-sub\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const CHATGPT_SUB_SESSION_ID_RE = /^[a-z0-9][a-z0-9-]{5,39}$/;
/** The only settings tiers a subscription model may ever be routed from. */
const CHATGPT_SUB_TIERS = Object.freeze(['casual', 'normal', 'planner']);

/** Shown instead of a raw provider code when the subscription cannot serve a turn. */
const CHATGPT_SUB_UNAVAILABLE_MESSAGE =
  'ChatGPT sign-in is required (Settings → Providers → ChatGPT), or pick another model in Settings → Models.';

/**
 * Resolve the single creator username authorized to use the private
 * chatgpt-sub subscription. Fails closed (null) when unset or invalid.
 */
function getChatgptSubUser(config = null) {
  let raw = config && typeof config === 'object' && 'chatgptSubUser' in config
    ? config.chatgptSubUser
    : undefined;
  if (raw === undefined) {
    const envRaw = process.env.PERSONA_CHATGPT_SUB_USER || process.env.SPORE_CHATGPT_SUB_USER;
    if (envRaw !== undefined && envRaw !== '') {
      raw = envRaw;
    } else {
      try {
        raw = require('../config').loadConfig()?.chatgptSubUser;
      } catch {
        raw = null;
      }
    }
  }
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return CHATGPT_SUB_USER_RE.test(trimmed) ? trimmed : null;
}

/** Whether a model string belongs to the reserved chatgpt-sub prefix. */
function isChatgptSubModel(model) {
  return CHATGPT_SUB_MODEL_RE.test(String(model || ''));
}

/**
 * Loose reserved-prefix detection: trims and case-folds the prefix, exactly
 * like providers/index.js `reservedPrefixOf`, so an odd string such as
 * ' CHATGPT-SUB/gpt-5' is treated as a subscription model (and therefore
 * substituted or refused) instead of falling through to a paid provider.
 */
function isReservedChatgptSubModel(model) {
  const raw = String(model || '').trim();
  const slash = raw.indexOf('/');
  if (slash <= 0) return false;
  return raw.slice(0, slash).trim().toLowerCase() === CHATGPT_SUB_PREFIX;
}

/**
 * Validate a requested chatgpt-sub model id. Returns the canonical string or
 * null. `allowedModels` is an optional operator allowlist (host config
 * `chatgptSubAllowedModels`); when present and non-empty the model must be in it.
 */
function normalizeChatgptSubModel(raw, { allowedModels = null } = {}) {
  const value = String(raw || '').trim();
  if (!isChatgptSubModel(value)) return null;
  if (Array.isArray(allowedModels) && allowedModels.length > 0) {
    const allow = allowedModels.map(m => String(m || '').trim()).filter(Boolean);
    if (!allow.includes(value)) return null;
  }
  return value;
}

/** Session keys the private subscription may ever be used from. */
function isChatgptSubSessionKey(sessionKey, user = getChatgptSubUser()) {
  if (!user || !CHATGPT_SUB_USER_RE.test(String(user))) return false;
  const key = String(sessionKey || '');
  if (key === `dm:${user}`) return true;
  const prefix = `webchat:${user}:`;
  return key.startsWith(prefix) && CHATGPT_SUB_SESSION_ID_RE.test(key.slice(prefix.length));
}

/**
 * Drop every reserved chatgpt-sub model from a candidate chain (trimmed,
 * de-duplicated). Call sites that may never use the subscription resolve their
 * model through this.
 */
function withoutSubscriptionModels(candidates) {
  const out = [];
  for (const candidate of candidates || []) {
    const value = typeof candidate === 'string' ? candidate.trim() : '';
    if (!value || isReservedChatgptSubModel(value) || out.includes(value)) continue;
    out.push(value);
  }
  return out;
}

/** The first candidate that is not a chatgpt-sub model, or null. */
function firstNonSubscriptionModel(candidates) {
  return withoutSubscriptionModels(candidates)[0] || null;
}

/**
 * The error a call site raises when every configured candidate is a
 * subscription model: it must fail loudly rather than fall through to the
 * subscription or to an unconfigured default.
 */
function noNonSubscriptionModelError(label = 'this call') {
  return new Error(
    `No non-subscription model is configured for ${label}: every candidate uses the reserved `
    + `'${CHATGPT_SUB_PREFIX}/' prefix, which this call may never use. ${CHATGPT_SUB_UNAVAILABLE_MESSAGE}`
  );
}

/**
 * The turn gate: may this turn ever send a chatgpt-sub model?
 *
 * `turn` must come from server-trusted turn fields (authenticated user id,
 * platform, session key, resolved auth profile, trigger) plus the explicit
 * foreground `interactive` flag the web gateway sets on a live chat submit.
 * Returns the gate context, or null. It carries no model: which model may be
 * sent is decided by the turn's settings/profile routing at call time.
 */
function resolveSubscriptionGate(sessions, turn = {}) {
  try {
    const allowedUser = getChatgptSubUser(turn.config || null);
    if (!allowedUser) return null;
    const key = String(turn.sessionKey || '');
    if (turn.userId !== allowedUser) return null;
    if (turn.platform !== 'web') return null;
    if (turn.interactive !== true) return null;
    if (turn.trigger !== 'dm') return null;
    if (!isChatgptSubSessionKey(key, allowedUser)) return null;
    const profile = normalizeProfile(turn.authProfile) || DEFAULT_PROFILE;
    // Read the session's stored profile directly and fail closed: no session
    // store, no row, or a row on another profile means no subscription.
    if (!sessions?.db) return null;
    const row = sessions.db.prepare('SELECT auth_profile FROM sessions WHERE key = ?').get(key);
    if (!row) return null;
    if ((normalizeProfile(row.auth_profile) || DEFAULT_PROFILE) !== profile) return null;
    return {
      userId: allowedUser,
      platform: 'web',
      interactive: true,
      trigger: 'dm',
      sessionKey: key,
      authProfile: profile,
    };
  } catch {
    return null;
  }
}

/**
 * Authorize one concrete model for one gated turn. Re-run on every provider
 * call (including client-cache hits), so a settings change, a profile change or
 * a narrowed operator allowlist revokes the turn mid-flight.
 *
 * `routedModels` is what this turn's settings/profile routing currently
 * resolves for the tiers casual, normal and planner; the model may only be sent
 * when it is one of them. `allowedModels` is the operator allowlist (host
 * config `chatgptSubAllowedModels`); empty means unrestricted.
 *
 * Returns the authorization context handed to the provider, or null.
 */
function authorizeSubscriptionModel(sessions, gate, model, { allowedModels = null, routedModels = null, config = null } = {}) {
  try {
    const ctx = resolveSubscriptionGate(sessions, config ? { ...gate, config } : gate);
    if (!ctx) return null;
    const normalized = normalizeChatgptSubModel(model, { allowedModels });
    if (!normalized) return null;
    const routed = Array.isArray(routedModels) ? routedModels : [];
    const routedOk = routed.some(candidate => normalizeChatgptSubModel(candidate, { allowedModels }) === normalized);
    if (!routedOk) return null;
    return { ...ctx, model: normalized };
  } catch {
    return null;
  }
}

// ── Session-level auth_profile persistence (sessions.db) ────────────────────

function ensureSessionProfileColumn(db) {
  if (!db) return;
  const cols = db.prepare('PRAGMA table_info(sessions)').all();
  if (!cols.some(c => c.name === 'auth_profile')) {
    db.exec("ALTER TABLE sessions ADD COLUMN auth_profile TEXT NOT NULL DEFAULT 'personal'");
  }
}

function getSessionProfile(sessions, sessionKey) {
  if (!sessions?.db || !sessionKey) return DEFAULT_PROFILE;
  try {
    const row = sessions.db.prepare('SELECT auth_profile FROM sessions WHERE key = ?').get(sessionKey);
    return normalizeProfile(row?.auth_profile) || DEFAULT_PROFILE;
  } catch {
    return DEFAULT_PROFILE;
  }
}

function setSessionProfile(sessions, sessionKey, profile, { markDraftIfNew = false } = {}) {
  const normalized = normalizeProfile(profile);
  if (!normalized) throw new Error(`Invalid auth profile: ${profile} (expected 'personal' or 'work')`);
  if (!sessions?.db || !sessionKey) throw new Error('Session database or sessionKey unavailable');
  const existing = sessions.db.prepare('SELECT metadata FROM sessions WHERE key = ?').get(sessionKey);
  if (!existing) {
    const meta = markDraftIfNew ? JSON.stringify({ _profileDraft: true }) : '{}';
    sessions.db.prepare('INSERT OR IGNORE INTO sessions (key, metadata) VALUES (?, ?)').run(sessionKey, meta);
  }
  sessions.db.prepare('UPDATE sessions SET auth_profile = ? WHERE key = ?').run(normalized, sessionKey);
  return normalized;
}

function clearProfileDraftFlag(sessions, sessionKey) {
  if (!sessions?.db || !sessionKey) return false;
  try {
    const row = sessions.db.prepare('SELECT metadata FROM sessions WHERE key = ?').get(sessionKey);
    if (!row?.metadata) return false;
    const meta = JSON.parse(row.metadata);
    if (!meta || meta._profileDraft !== true) return false;
    delete meta._profileDraft;
    sessions.db.prepare('UPDATE sessions SET metadata = ?, updated = CURRENT_TIMESTAMP WHERE key = ?')
      .run(JSON.stringify(meta), sessionKey);
    return true;
  } catch {
    return false;
  }
}

module.exports = {
  VALID_PROFILES,
  DEFAULT_PROFILE,
  REDACTED_MARKER,
  DEFAULT_WORK_CLAUDE_CONFIG_DIR,
  ROUTING_TIERS,
  BUILTIN_PROVIDER_SPECS,
  normalizeProfile,
  isValidProfile,
  getProfileRaw,
  getProfileRedacted,
  redactProfile,
  saveProfilePatch,
  configForProfile,
  resolveProfileModelRouting,
  mergeModelRoutingOverrides,
  missingCredentialError,
  ensureSessionProfileColumn,
  getSessionProfile,
  setSessionProfile,
  clearProfileDraftFlag,
  CHATGPT_SUB_PREFIX,
  CHATGPT_SUB_MODEL_RE,
  CHATGPT_SUB_TIERS,
  CHATGPT_SUB_UNAVAILABLE_MESSAGE,
  getChatgptSubUser,
  isChatgptSubModel,
  isReservedChatgptSubModel,
  normalizeChatgptSubModel,
  isChatgptSubSessionKey,
  withoutSubscriptionModels,
  firstNonSubscriptionModel,
  noNonSubscriptionModelError,
  resolveSubscriptionGate,
  authorizeSubscriptionModel,
};
