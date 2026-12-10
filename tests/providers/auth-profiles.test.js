'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const settingsDbMod = require('../../src/settings/db');
const routingPresets = require('../../src/settings/routing-presets');
const providersMod = require('../../src/providers');
const profilesMod = require('../../src/providers/profiles');
const { SessionManager } = require('../../src/agent/sessions');
const { AgentLoop } = require('../../src/agent/loop');
const chatSessions = require('../../src/gateways/web/chat-sessions');

const openrouterPlugin = require('../../plugins/openrouter-provider');
const anthropicPlugin = require('../../plugins/anthropic-provider');
const openaiPlugin = require('../../plugins/openai-provider');
const geminiPlugin = require('../../plugins/gemini-provider');
const zaiPlugin = require('../../plugins/z-ai-provider');
const claudeCodePlugin = require('../../plugins/claude-code-provider');
const localOaiPlugin = require('../../plugins/local-oai-provider');

// Synthetic fixture tokens built dynamically so credential scanners never flag them
const tok = (...parts) => parts.join('-');
const OAT = 'sk-ant' + '-oat';
const STD_ANT = 'sk-ant' + '-api03';

function makeTempDir(prefix = 'auth-profiles-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createFakePluginManager(hostConfig = {}) {
  const providers = [];
  const registerPlugin = (pluginFn, pluginId) => {
    const api = {
      registerReferenceNodes() {},
      registerSettingsPane() {},
      registerWebRoute() {},
      registerFrontendAsset() {},
      onConfigChange() {},
      getConfig: () => hostConfig?.plugins?.[pluginId] || {},
      setConfig: async () => {},
      getHostConfig: () => hostConfig,
      getLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
      registerProvider(name, factory, opts = {}) {
        providers.push({ name, factory, pluginId, prefixes: opts.prefixes || [], ...opts });
      },
    };
    pluginFn(api);
  };

  registerPlugin(openrouterPlugin, 'openrouter-provider');
  registerPlugin(anthropicPlugin, 'anthropic-provider');
  registerPlugin(openaiPlugin, 'openai-provider');
  registerPlugin(geminiPlugin, 'gemini-provider');
  registerPlugin(zaiPlugin, 'z-ai-provider');
  registerPlugin(claudeCodePlugin, 'claude-code-provider');
  registerPlugin(localOaiPlugin, 'local-oai-provider');

  return {
    getProviders() {
      return providers;
    },
    resolveProviderForModel(model) {
      const slash = String(model || '').indexOf('/');
      if (slash <= 0) return null;
      const prefix = String(model).slice(0, slash);
      return providers.find(p => p.prefixes.includes(prefix)) || null;
    },
  };
}

function withEnv(vars, fn) {
  const prev = {};
  for (const [k, v] of Object.entries(vars)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  const restore = () => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  try {
    const r = fn();
    if (r && typeof r.then === 'function') return r.finally(restore);
    restore();
    return r;
  } catch (e) {
    restore();
    throw e;
  }
}

test('auth_profiles migration & CRUD: secret preservation on "", explicit clear on null, redacted on read, isolated from settings table', () => {
  const dir = makeTempDir();
  const dbPath = path.join(dir, 'settings.db');
  settingsDbMod._reset();

  const fOr = tok('fixture', 'or', 'work', '123');
  const fAnt = tok(OAT, 'work', '456');
  const fOai = tok('fixture', 'oai', 'work', '789');
  const fGem = tok('fixture', 'gem', 'work', '111');
  const fZai = tok('fixture', 'zai', 'work', '222');
  const fCc = tok(OAT, 'cc', 'work', '333');
  const fCorp = tok('fixture', 'corp', 'work', '999');

  try {
    const sdb = settingsDbMod.open(dbPath);
    // Migration 004 should have created auth_profiles
    const tbl = sdb.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='auth_profiles'").get();
    assert.ok(tbl, 'auth_profiles table should exist after migration 004');

    // Save initial Work secrets
    const saved1 = profilesMod.saveProfilePatch('work', {
      providers: {
        openrouter: { apiKey: fOr, baseUrl: 'https://openrouter.work/v1', referer: 'https://corp.local' },
        anthropic: { apiKey: fAnt },
        openai: { apiKey: fOai, baseUrl: 'https://oai.corp/v1' },
        gemini: { apiKey: fGem },
        zai: { apiKey: fZai },
        'claude-sub': { setupToken: fCc, configDir: '/workspace/.claude-code-work', extraUsagePolicy: 'stop' },
      },
      customProviders: {
        corp: { url: 'https://llm.corp.local/v1', key: fCorp, authHeader: 'x-api-key' },
      },
      routingPreset: 'work-default',
      models: { normal: 'openai/gpt-5', subagent: 'claude-sonnet-4-6' },
    }, { updatedBy: 'devuser' });

    // Redacted output must NEVER expose raw secrets
    const serialized = JSON.stringify(saved1);
    for (const secret of [fOr, fAnt, fOai, fGem, fZai, fCc, fCorp]) {
      assert.equal(serialized.includes(secret), false, `redacted output must not leak ${secret}`);
    }
    assert.equal(saved1.providers.openrouter.apiKeySet, true);
    assert.equal(saved1.providers.openrouter.apiKey, profilesMod.REDACTED_MARKER);
    assert.equal(saved1.providers.openrouter.baseUrl, 'https://openrouter.work/v1');
    assert.equal(saved1.customProviders.corp.keySet, true);
    assert.equal(saved1.customProviders.corp.key, profilesMod.REDACTED_MARKER);
    assert.equal(saved1.routingPreset, 'work-default');
    assert.equal(saved1.models.normal, 'openai/gpt-5');

    // Generic settings table must have 0 rows (no leakage into GET /api/settings or settings_read)
    assert.equal(sdb.all().length, 0);

    // Patching with empty string "" or "***hidden***" MUST preserve existing secrets
    profilesMod.saveProfilePatch('work', {
      providers: {
        openrouter: { apiKey: '', referer: 'https://corp2.local' },
        anthropic: { apiKey: '***hidden***' },
      },
      customProviders: {
        corp: { url: 'https://llm2.corp.local/v1', key: '' },
      },
    });
    const rawAfterPreserve = profilesMod.getProfileRaw('work');
    assert.equal(rawAfterPreserve.providers.openrouter.apiKey, fOr);
    assert.equal(rawAfterPreserve.providers.openrouter.referer, 'https://corp2.local');
    assert.equal(rawAfterPreserve.providers.anthropic.apiKey, fAnt);
    assert.equal(rawAfterPreserve.customProviders.corp.key, fCorp);
    assert.equal(rawAfterPreserve.customProviders.corp.url, 'https://llm2.corp.local/v1');

    // Patching with explicit null MUST clear secrets
    const afterClear = profilesMod.saveProfilePatch('work', {
      providers: {
        openrouter: { apiKey: null },
        anthropic: { apiKey: null },
      },
      customProviders: {
        corp: { key: null },
      },
    });
    assert.equal(afterClear.providers.openrouter.apiKeySet, false);
    assert.equal(afterClear.providers.openrouter.apiKey, '');
    assert.equal(afterClear.providers.anthropic.apiKeySet, false);
    assert.equal(afterClear.customProviders.corp.keySet, false);
    const rawAfterClear = profilesMod.getProfileRaw('work');
    assert.equal(rawAfterClear.providers.openrouter.apiKey, '');
    assert.equal(rawAfterClear.providers.anthropic.apiKey, '');
    assert.equal(rawAfterClear.customProviders.corp.key, '');
  } finally {
    settingsDbMod._reset();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('strict provider isolation: all 7 provider plugins honor _profileScoped without falling back to process.env or Personal keys', () => {
  const dir = makeTempDir();
  const dbPath = path.join(dir, 'settings.db');
  settingsDbMod._reset();

  const pOr = tok('fixture', 'or', 'personal');
  const pAnt = tok(OAT, 'personal');
  const pOai = tok('fixture', 'oai', 'personal');
  const pGem = tok('fixture', 'gem', 'personal');
  const pZai = tok('fixture', 'zai', 'personal');
  const pCc = tok(OAT, 'cc', 'personal');
  const pLoc = tok('fixture', 'local', 'personal');
  const pCus = tok('fixture', 'custom', 'personal');

  const wOr = tok('fixture', 'or', 'WORK', 'ONLY');
  const wAntStd = tok(STD_ANT, 'WORK', 'STD');
  const wAntOauth = tok(OAT, 'WORK', 'OAUTH');
  const wOai = tok('fixture', 'oai', 'WORK', 'ONLY');
  const wGem = tok('fixture', 'gem', 'WORK', 'ONLY');
  const wZai = tok('fixture', 'zai', 'WORK', 'ONLY');
  const wCc = tok(OAT, 'cc', 'WORK', 'ONLY');
  const wCorp = tok('fixture', 'corp', 'WORK', 'ONLY');

  const personalConfig = {
    openrouterApiKey: pOr,
    anthropicApiKey: pAnt,
    openaiApiKey: pOai,
    geminiApiKey: pGem,
    zaiApiKey: pZai,
    localModelBaseUrl: 'http://personal-local:11434/v1',
    localModelApiKey: pLoc,
    customProviders: {
      mycustom: { name: 'mycustom', url: 'http://personal-custom:8000/v1', key: pCus, authHeader: 'bearer' },
    },
    _isOAuth: true,
    plugins: {
      'openrouter-provider': { apiKey: pOr },
      'anthropic-provider': { apiKey: pAnt },
      'openai-provider': { apiKey: pOai },
      'gemini-provider': { apiKey: pGem },
      'z-ai-provider': { apiKey: pZai },
      'claude-code-provider': { setupToken: pCc, configDir: path.join(dir, 'cc-personal') },
      'local-oai-provider': { baseUrl: 'http://personal-local:11434/v1', apiKey: pLoc },
    },
  };

  withEnv({
    OPENROUTER_API_KEY: tok('env', 'or', 'personal'),
    ANTHROPIC_API_KEY: tok(STD_ANT, 'env', 'personal'),
    OPENAI_API_KEY: tok('env', 'oai', 'personal'),
    GEMINI_API_KEY: tok('env', 'gem', 'personal'),
    ZAI_API_KEY: tok('env', 'zai', 'personal'),
    CLAUDE_CODE_OAUTH_TOKEN: tok(OAT, 'env', 'personal'),
    LOCAL_MODEL_BASE_URL: 'http://env-local:11434/v1',
    LOCAL_MODEL_API_KEY: tok('env', 'local', 'key'),
  }, () => {
    try {
      settingsDbMod.open(dbPath);
      const mgr = createFakePluginManager(personalConfig);
      providersMod.setProviderManager(mgr);

      // With empty Work profile, EVERY provider must throw a clear work-profile error instead of leaking Personal/env keys
      // Isolate claude-sub configDir to a clean temp dir so a real /workspace/.claude-code-work/.credentials.json doesn't satisfy the empty-profile check
      const emptyWorkCcDir = path.join(dir, 'cc-work-empty');
      profilesMod.saveProfilePatch('work', { providers: { 'claude-sub': { configDir: emptyWorkCcDir } } });
      const emptyWorkCfg = profilesMod.configForProfile(personalConfig, 'work');
      assert.equal(emptyWorkCfg._profileScoped, true);
      assert.equal(emptyWorkCfg._profile, 'work');
      assert.equal(emptyWorkCfg._isOAuth, false);

      assert.throws(() => providersMod.createClientForModel('openrouter/openai/gpt-4o', emptyWorkCfg), /work profile/i);
      assert.throws(() => providersMod.createClientForModel('claude-sonnet-4-6', emptyWorkCfg), /work profile/i);
      assert.throws(() => providersMod.createClientForModel('openai/gpt-5', emptyWorkCfg), /work profile/i);
      assert.throws(() => providersMod.createClientForModel('gemini/gemini-2.5-flash', emptyWorkCfg), /work profile/i);
      assert.throws(() => providersMod.createClientForModel('zai/glm-4.6', emptyWorkCfg), /work profile/i);
      assert.throws(() => providersMod.createClientForModel('claude-sub/sonnet', emptyWorkCfg), /work profile/i);

      // Custom OAI endpoint: personal 'mycustom' and legacy 'local' must NOT be accessible from Work profile
      const customProxy = mgr.getProviders().find(p => p.name === 'custom').factory(emptyWorkCfg);
      assert.throws(() => customProxy.messages.create({ model: 'mycustom/llama' }), /work profile/i);
      assert.throws(() => customProxy.messages.create({ model: 'local/qwen' }), /work profile/i);

      // Configure distinct Work keys for every provider & verify each client uses Work's key (and NOT env/personal)
      const workCcDir = path.join(dir, 'cc-work');
      profilesMod.saveProfilePatch('work', {
        providers: {
          openrouter: { apiKey: wOr, baseUrl: 'https://or.work/v1' },
          anthropic: { apiKey: wAntStd },
          openai: { apiKey: wOai, baseUrl: 'https://oai.work/v1' },
          gemini: { apiKey: wGem },
          zai: { apiKey: wZai, baseUrl: 'https://zai.work/v4' },
          'claude-sub': { setupToken: wCc, configDir: workCcDir },
        },
        customProviders: {
          corp: { url: 'https://corp.work/v1', key: wCorp, authHeader: 'bearer' },
        },
      });

      const workCfg = profilesMod.configForProfile(personalConfig, 'work');
      assert.equal(workCfg._isOAuth, false, 'standard Work Anthropic key must have _isOAuth=false even when Personal has _isOAuth=true');

      // wrapSystemPrompt must reflect per-profile _isOAuth
      // Note: register() sets personalConfig._isOAuth from process.env.ANTHROPIC_API_KEY
      // (which is standard in this test env); explicitly test Personal OAuth vs Work non-OAuth.
      const personalOauthCfg = { ...personalConfig, _isOAuth: true };
      const wrappedPersonal = providersMod.wrapSystemPromptForModel('hello', 'claude-sonnet-4-6', personalOauthCfg);
      assert.ok(Array.isArray(wrappedPersonal) && wrappedPersonal[0].text.includes('Claude Code'));
      const wrappedWorkStd = providersMod.wrapSystemPromptForModel('hello', 'claude-sonnet-4-6', workCfg);
      assert.equal(wrappedWorkStd, 'hello');

      // Now switch Work Anthropic key to OAuth token and verify _isOAuth flips to true for Work
      profilesMod.saveProfilePatch('work', { providers: { anthropic: { apiKey: wAntOauth } } });
      const workOauthCfg = profilesMod.configForProfile({ ...personalConfig, _isOAuth: false }, 'work');
      assert.equal(workOauthCfg._isOAuth, true);
      const wrappedWorkOauth = providersMod.wrapSystemPromptForModel('hello', 'claude-sonnet-4-6', workOauthCfg);
      assert.ok(Array.isArray(wrappedWorkOauth) && wrappedWorkOauth[0].text.includes('Claude Code'));

      const orClient = providersMod.createClientForModel('openrouter/x/y', workCfg);
      assert.equal(orClient.apiKey, wOr);
      assert.equal(orClient.baseURL, 'https://or.work/v1');

      const oaiClient = providersMod.createClientForModel('openai/gpt-5', workCfg);
      assert.equal(oaiClient.apiKey, wOai);
      assert.equal(oaiClient.baseURL, 'https://oai.work/v1');

      const gemClient = providersMod.createClientForModel('gemini/gemini-2.5-flash', workCfg);
      assert.equal(gemClient.apiKey, wGem);

      const zaiClient = providersMod.createClientForModel('zai/glm-4.6', workCfg);
      assert.equal(zaiClient.apiKey, wZai);
      assert.equal(zaiClient.baseURL, 'https://zai.work/v4');

      const ccClient = providersMod.createClientForModel('claude-sub/sonnet', workCfg);
      assert.equal(ccClient.setupToken, wCc);
      assert.equal(ccClient.configDir, workCcDir);
    } finally {
      providersMod.setProviderManager(null);
      settingsDbMod._reset();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

test('MultiProvider caches clients per profile:model and strips _profile before wire calls', async () => {
  const dir = makeTempDir();
  const dbPath = path.join(dir, 'settings.db');
  settingsDbMod._reset();

  const personalVal = tok('fixture', 'personal', 'val');
  const workVal = tok('fixture', 'work', 'val');

  try {
    settingsDbMod.open(dbPath);
    profilesMod.saveProfilePatch('work', {
      providers: {
        openai: { apiKey: workVal },
      },
    });

    const wireCalls = [];
    const fakeManager = {
      getProviders() {
        return [{
          name: 'openai',
          prefixes: ['openai'],
          capabilities: { tools: true, vision: true, audio: false, video: false },
          factory: (cfg) => {
            const keyUsed = cfg.openaiApiKey;
            const profileTag = cfg._profile || 'personal';
            return {
              messages: {
                create: async (params, opts) => {
                  wireCalls.push({ kind: 'create', profileTag, keyUsed, params, opts });
                  return { content: [{ type: 'text', text: `${profileTag}:${keyUsed}` }], usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: 'end_turn' };
                },
                stream: (params, opts) => {
                  wireCalls.push({ kind: 'stream', profileTag, keyUsed, params, opts });
                  return {
                    on() { return this; },
                    finalMessage: async () => ({ content: [{ type: 'text', text: `${profileTag}:${keyUsed}` }], usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: 'end_turn' }),
                  };
                },
              },
            };
          },
        }];
      },
      resolveProviderForModel(model) {
        return String(model).startsWith('openai/') ? this.getProviders()[0] : null;
      },
    };
    providersMod.setProviderManager(fakeManager);

    const mp = new providersMod.MultiProvider({ openaiApiKey: personalVal });

    // Concurrent calls to the EXACT SAME model string under Personal and Work profiles
    const [resPersonal, resWork] = await Promise.all([
      mp.messages.create({ model: 'openai/gpt-5', messages: [{ role: 'user', content: 'hi' }], _profile: 'personal' }),
      mp.messages.create({ model: 'openai/gpt-5', messages: [{ role: 'user', content: 'hi' }], _profile: 'work' }),
    ]);

    assert.equal(resPersonal.content[0].text, `personal:${personalVal}`);
    assert.equal(resWork.content[0].text, `work:${workVal}`);
    assert.equal(mp._cache.has('personal:openai/gpt-5'), true);
    assert.equal(mp._cache.has('work:openai/gpt-5'), true);

    // Stream call via opts.profile also routes cleanly and strips _profile & opts.profile
    const streamRes = await mp.messages.stream(
      { model: 'openai/gpt-5', messages: [{ role: 'user', content: 'stream' }], _profile: 'work' },
      { profile: 'work', signal: undefined }
    ).finalMessage();
    assert.equal(streamRes.content[0].text, `work:${workVal}`);

    for (const c of wireCalls) {
      assert.equal(Object.prototype.hasOwnProperty.call(c.params, '_profile'), false, '_profile must be stripped before wire call');
      assert.equal(Object.prototype.hasOwnProperty.call(c.params, '_usageMeta'), false, '_usageMeta must be stripped before wire call');
      if (c.opts) {
        assert.equal(Object.prototype.hasOwnProperty.call(c.opts, 'profile'), false, 'opts.profile must be stripped before wire call');
      }
    }

    // Profile-scoped clearCache('work') leaves personal cache intact
    mp.clearCache('work');
    assert.equal(mp._cache.has('personal:openai/gpt-5'), true);
    assert.equal(mp._cache.has('work:openai/gpt-5'), false);
  } finally {
    providersMod.setProviderManager(null);
    settingsDbMod._reset();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Session auth_profile persistence, listWebChats exposure, and Work routing preset + tier override resolution', () => {
  const dir = makeTempDir();
  const sessPath = path.join(dir, 'sessions.db');
  const setPath = path.join(dir, 'settings.db');
  settingsDbMod._reset();

  const silentLog = { info() {}, warn() {}, error() {}, debug() {} };
  const sm = new SessionManager({ sessionDbPath: sessPath, dataDir: dir, maxSessionMessages: 50 }, silentLog);
  assert.equal(sm.init(), true);

  try {
    settingsDbMod.open(setPath);

    // Default profile is 'personal'
    const key1 = 'webchat:devuser:chat0001';
    const key2 = 'webchat:devuser:chat0002';
    sm.ensureSession(key1);
    sm.ensureSession(key2);
    assert.equal(profilesMod.getSessionProfile(sm, key1), 'personal');

    // Set key2 to 'work'
    assert.equal(profilesMod.setSessionProfile(sm, key2, 'work'), 'work');
    assert.equal(profilesMod.getSessionProfile(sm, key2), 'work');
    assert.throws(() => profilesMod.setSessionProfile(sm, key2, 'invalid'), /Invalid auth profile/);

    // listWebChats includes authProfile for every chat
    const chats = chatSessions.listWebChats(sm, 'devuser');
    const c1 = chats.find(c => c.sessionId === 'web:chat:chat0001');
    const c2 = chats.find(c => c.sessionId === 'web:chat:chat0002');
    assert.equal(c1.authProfile, 'personal');
    assert.equal(c2.authProfile, 'work');

    // Routing preset + explicit tier overrides for Work profile
    routingPresets.save('corp-preset', {
      models: {
        casual: 'openai/gpt-5-mini',
        normal: 'openai/gpt-5',
        subagent: 'openai/gpt-5',
      },
      modelLimits: {
        'openai/gpt-5': { contextWindow: 400000, maxTokens: 16384 },
      },
    });
    profilesMod.saveProfilePatch('work', {
      routingPreset: 'corp-preset',
      models: {
        normal: 'claude-sonnet-4-6', // overrides preset's normal tier
      },
    });

    const workRouting = profilesMod.resolveProfileModelRouting('work');
    assert.equal(workRouting.presetName, 'corp-preset');
    assert.equal(workRouting.config.models.casual, 'openai/gpt-5-mini');
    assert.equal(workRouting.config.models.normal, 'claude-sonnet-4-6');
    assert.equal(workRouting.config.models.subagent, 'openai/gpt-5');
    assert.equal(workRouting.config.modelLimits['openai/gpt-5'].contextWindow, 400000);
    assert.equal(profilesMod.resolveProfileModelRouting('personal'), null);

    // Routing preset saved via UI uses `{ provider, model }` objects — must also resolve cleanly!
    routingPresets.save('ui-shape-preset', {
      models: {
        casual: { provider: 'claude-sub', model: 'haiku' },
        normal: { provider: 'claude-sub', model: 'opus' },
        planner: { provider: 'anthropic', model: 'claude-opus-5-5' },
        subagent: { provider: 'openrouter', model: 'anthropic/claude-sonnet-5.5' },
      },
      modelLimits: {},
    });
    profilesMod.saveProfilePatch('work', {
      routingPreset: 'ui-shape-preset',
      models: { casual: null, normal: null, planner: null, subagent: null },
    });
    const uiWorkRouting = profilesMod.resolveProfileModelRouting('work');
    assert.equal(uiWorkRouting.config.models.casual, 'claude-sub/haiku');
    assert.equal(uiWorkRouting.config.models.normal, 'claude-sub/opus');
    assert.equal(uiWorkRouting.config.models.planner, 'claude-opus-5-5');
    assert.equal(uiWorkRouting.config.models.subagent, 'openrouter/anthropic/claude-sonnet-5.5');

    // Explicit per-device override merges on top of Work profile routing
    const merged = profilesMod.mergeModelRoutingOverrides(workRouting, {
      config: { models: { casual: 'gemini/gemini-2.5-flash' } },
    });
    assert.equal(merged.config.models.casual, 'gemini/gemini-2.5-flash');
    assert.equal(merged.config.models.normal, 'claude-sonnet-4-6');

    // AgentLoop._modelForTier honors the merged Work override
    const fakeLoop = Object.create(AgentLoop.prototype);
    fakeLoop.config = { casualModel: 'personal-casual', normalModel: 'personal-normal', model: 'personal-default' };
    assert.equal(fakeLoop._modelForTier('casual', { modelRoutingOverride: workRouting }), 'openai/gpt-5-mini');
    assert.equal(fakeLoop._modelForTier('normal', { modelRoutingOverride: workRouting }), 'claude-sonnet-4-6');
  } finally {
    sm.close();
    settingsDbMod._reset();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AgentLoop._callLLMOnce propagates session authProfile as _profile onto client.messages.create', async () => {
  const dir = makeTempDir();
  const sessPath = path.join(dir, 'sessions.db');
  const setPath = path.join(dir, 'settings.db');
  settingsDbMod._reset();

  const silentLog = { info() {}, warn() {}, error() {}, debug() {} };
  const sm = new SessionManager({ sessionDbPath: sessPath, dataDir: dir, maxSessionMessages: 50 }, silentLog);
  sm.init();

  try {
    settingsDbMod.open(setPath);
    const workSessionKey = 'webchat:devuser:worktest01';
    profilesMod.setSessionProfile(sm, workSessionKey, 'work');

    const captured = [];
    const fakeClient = {
      resolveRequest: (req) => req,
      messages: {
        create: async (req) => {
          captured.push(req);
          return { content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 5, output_tokens: 2 }, stop_reason: 'end_turn' };
        },
        stream: (req) => {
          captured.push(req);
          return {
            on() { return this; },
            finalMessage: async () => ({ content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 5, output_tokens: 2 }, stop_reason: 'end_turn' }),
          };
        },
      },
    };

    const fakeLoop = Object.create(AgentLoop.prototype);
    fakeLoop.client = fakeClient;
    fakeLoop.sessions = sm;
    fakeLoop.log = silentLog;
    fakeLoop.config = { model: 'openai/gpt-5', maxTokens: 4096, cacheMonitor: false, nonStreamToolTurns: false };
    fakeLoop.tools = {
      getToolDefinitions: () => [],
      _sessionContexts: new Map(),
    };

    await fakeLoop._callLLMOnce('You are helpful.', [{ role: 'user', content: 'hi' }], {
      model: 'openai/gpt-5',
      sessionKey: workSessionKey,
    });

    assert.equal(captured.length, 1);
    assert.equal(captured[0]._profile, 'work');
  } finally {
    sm.close();
    settingsDbMod._reset();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pre-first-message Work toggle creates hidden draft session row that promotes cleanly on first message', () => {
  const dir = makeTempDir();
  const sessPath = path.join(dir, 'sessions.db');
  const silentLog = { info() {}, warn() {}, error() {}, debug() {} };
  const sm = new SessionManager({ sessionDbPath: sessPath, dataDir: dir, maxSessionMessages: 50 }, silentLog);
  assert.equal(sm.init(), true);

  try {
    const draftKey = chatSessions.webChatKey('devuser', 'web:chat:draft001');
    // Flipping Personal -> Work on an unsaved new chat persists auth_profile='work'
    // with markDraftIfNew=true so 0-message drafts do not clutter listWebChats.
    const saved = profilesMod.setSessionProfile(sm, draftKey, 'work', { markDraftIfNew: true });
    assert.equal(saved, 'work');
    assert.equal(profilesMod.getSessionProfile(sm, draftKey), 'work');
    assert.equal(chatSessions.listWebChats(sm, 'devuser').length, 0, '0-message profile draft must stay hidden from sidebar');

    // Flipping back to personal before first message also stays hidden
    assert.equal(profilesMod.setSessionProfile(sm, draftKey, 'personal', { markDraftIfNew: true }), 'personal');
    assert.equal(chatSessions.listWebChats(sm, 'devuser').length, 0);

    // Flipping back to work and then sending the first message promotes the draft cleanly
    assert.equal(profilesMod.setSessionProfile(sm, draftKey, 'work', { markDraftIfNew: true }), 'work');
    assert.equal(profilesMod.clearProfileDraftFlag(sm, draftKey), true);
    assert.equal(profilesMod.clearProfileDraftFlag(sm, draftKey), false);
    sm.addMessage(draftKey, 'user', 'Start work thread');

    const listed = chatSessions.listWebChats(sm, 'devuser');
    assert.equal(listed.length, 1);
    assert.equal(listed[0].sessionId, 'web:chat:draft001');
    assert.equal(listed[0].authProfile, 'work');
    assert.equal(listed[0].messages, 1);
  } finally {
    sm.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
