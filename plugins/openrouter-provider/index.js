// openrouter-provider plugin — OpenRouter chat completions.
//
// Wraps the canonical OAICompatClient from local-oai-provider with
// OpenRouter's defaults. Adds the HTTP-Referer + X-Title headers
// OpenRouter uses for attribution. Claims the 'openrouter' model prefix.

const { OAICompatClient, listOaiCompatModels } = require('../local-oai-provider/lib/oai-compat-client');

// OpenRouter forwards to whatever upstream model the operator picks.
// Most thinking-capable upstreams accept the OAI-shape reasoning_effort
// field (OpenRouter normalizes internally per model). Use it as a
// generic passthrough; OpenRouter's `supported_parameters` would let
// us skip the field for models that don't take it, but sending an
// unsupported param is a no-op there, not an error.
function applyOpenRouterReasoningEffort(req, model, effort) {
  if (!/^openrouter\//.test(String(model || '').toLowerCase())) return req;
  const out = { ...req };
  if (effort === 'off') { delete out.reasoning_effort; return out; }
  const v = effort === 'minimal' ? 'low' : (effort === 'max' ? 'high' : effort);
  out.reasoning_effort = v;
  return out;
}

function backfillLegacyConfig(api) {
  const current = api.getConfig();
  if (Object.keys(current).length > 0) return;
  const host = api.getHostConfig();
  const patch = {};
  if (host?.openrouterApiKey) patch.apiKey = host.openrouterApiKey;
  if (host?.openrouterBaseUrl) patch.baseUrl = host.openrouterBaseUrl;
  if (host?.openrouterReferer) patch.referer = host.openrouterReferer;
  if (Object.keys(patch).length > 0) {
    api.setConfig(patch).catch(e => api.getLogger().warn('legacy backfill failed: ' + e.message));
    api.getLogger().info(`Migrated legacy openrouter* keys into plugins.openrouter-provider.${Object.keys(patch).join(', ')}`);
  }
}

module.exports = function register(api) {
  api.registerReferenceNodes({
    install:   './sql/install.sql',
    uninstall: './sql/uninstall.sql',
    schemaVersion: 1,
  });

  backfillLegacyConfig(api);

  api.registerProvider('openrouter', (config) => {
    const slot = config?.plugins?.['openrouter-provider'] || {};
    const scoped = Boolean(config?._profileScoped);
    // Env wins over slot for personal profile; profile-scoped configs (e.g. 'work')
    // MUST NOT fall back to process.env so Personal keys can never leak.
    const apiKey = scoped
      ? (config.openrouterApiKey || slot.apiKey || '')
      : (process.env.OPENROUTER_API_KEY || config.openrouterApiKey || slot.apiKey || '');
    if (!apiKey) {
      throw new Error(scoped
        ? `OpenRouter provider (${config._profile || 'work'} profile): no API key configured for this profile`
        : 'OpenRouter provider: no API key (set plugins.openrouter-provider.apiKey or OPENROUTER_API_KEY)');
    }
    const baseURL = scoped
      ? (config.openrouterBaseUrl || slot.baseUrl || 'https://openrouter.ai/api/v1')
      : (process.env.OPENROUTER_BASE_URL || config.openrouterBaseUrl || slot.baseUrl || 'https://openrouter.ai/api/v1');
    const referer = scoped
      ? (config.openrouterReferer || slot.referer || 'https://persona.local')
      : (process.env.OPENROUTER_REFERER || config.openrouterReferer || slot.referer || 'https://persona.local');
    return new OAICompatClient({
      baseURL,
      apiKey,
      headers: {
        'HTTP-Referer': referer,
        'X-Title': config.openrouterTitle || slot.title || (config.displayName || 'Persona Core'),
      },
      timeoutMs: config.apiTimeoutMs || 120000,
      // Claude models through OpenRouter support prompt caching, but only
      // when the request carries cache breakpoints. Off: promptCaching:false.
      promptCaching: slot.promptCaching !== false && config.openrouterPromptCaching !== false,
    });
  }, {
    prefixes: ['openrouter'],
    label: 'OpenRouter',
    modelsPlaceholder: 'anthropic/claude-sonnet-4-6',
    capabilities: { tools: true, vision: true, audio: false, video: false },
    isConfigured: (config) => {
      const slot = config?.plugins?.['openrouter-provider'] || {};
      if (config?._profileScoped) return !!(config?.openrouterApiKey || slot.apiKey);
      return !!(process.env.OPENROUTER_API_KEY || config?.openrouterApiKey || slot.apiKey);
    },
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    // OpenRouter ships rich metadata in /v1/models — context_length AND
    // top_provider.context_length AND top_provider.max_completion_tokens.
    // listOaiCompatModels reads all three; the transform here just adds
    // displayName and family hints so the wizard can group/sort.
    listModels: async (body) => {
      const host = api.getHostConfig();
      const slot = api.getConfig();
      const apiKey = (body?.apiKey || '').trim()
        || process.env.OPENROUTER_API_KEY
        || host?.openrouterApiKey
        || slot?.apiKey
        || '';
      const baseUrl = (body?.baseUrl || '').trim()
        || process.env.OPENROUTER_BASE_URL
        || host?.openrouterBaseUrl
        || slot?.baseUrl
        || 'https://openrouter.ai/api/v1';
      const r = await listOaiCompatModels({
        baseUrl, apiKey, authHeader: 'bearer',
        transform: (m, base) => {
          // OpenRouter exposes per-model modalities + supported params.
          // architecture.input_modalities is an array like ['text','image']
          // (sometimes also 'audio', 'video'). supported_parameters lists
          // everything the model accepts on its chat-completion endpoint.
          // OAICompatClient transports image/audio/video, so the
          // capability claim is just (model supports it).
          const im = Array.isArray(m.architecture?.input_modalities) ? m.architecture.input_modalities : [];
          const sp = Array.isArray(m.supported_parameters) ? m.supported_parameters : [];
          return {
            ...base,
            displayName: m.name || base.displayName,
            family: (m.id || '').split('/')[0] || null,
            capabilities: {
              tools: sp.includes('tools') || sp.includes('tool_choice'),
              vision: im.includes('image'),
              audio:  im.includes('audio'),
              video:  im.includes('video'),
            },
          };
        },
      });
      return r;
    },
    applyReasoningEffort: applyOpenRouterReasoningEffort,
    // /models GET probe.
    probe: async (body) => {
      const scoped = Boolean(body?._profileScoped);
      const apiKey = (body?.apiKey || '').trim()
        || (scoped ? '' : (process.env.OPENROUTER_API_KEY
          || api.getHostConfig()?.openrouterApiKey
          || api.getConfig()?.apiKey
          || ''));
      const baseUrl = (body?.baseUrl || '').trim()
        || (scoped ? '' : (process.env.OPENROUTER_BASE_URL
          || api.getHostConfig()?.openrouterBaseUrl
          || api.getConfig()?.baseUrl
          || ''))
        || 'https://openrouter.ai/api/v1';
      if (!apiKey) return { ok: false, error: scoped ? `missing apiKey (${body._profile || 'work'} profile)` : 'missing apiKey' };
      try {
        const t0 = Date.now();
        const r = await fetch(baseUrl.replace(/\/$/, '') + '/models', {
          headers: { Authorization: `Bearer ${apiKey}` },
          signal: AbortSignal.timeout(10000),
        });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const d = await r.json().catch(() => ({}));
        const count = Array.isArray(d?.data) ? d.data.length : 0;
        return { ok: true, latency_ms: Date.now() - t0, model: `${count} models listed` };
      } catch (e) {
        return { ok: false, error: String(e.message || e).slice(0, 200) };
      }
    },
  });

  api.registerSettingsPane({
    tab: 'providers',
    title: 'OpenRouter',
    description: 'Single key, hundreds of models. Use model strings like `openrouter/anthropic/claude-haiku-4-5` in tier routing.',
    schema: [
      { key: 'apiKey', label: 'OPENROUTER_API_KEY', type: 'password', secret: true,
        envFallback: 'OPENROUTER_API_KEY',
        help: 'OpenRouter API key (sk-or-…).' },
      { key: 'baseUrl', label: 'Base URL (optional)', type: 'text',
        envFallback: 'OPENROUTER_BASE_URL',
        help: 'Default https://openrouter.ai/api/v1.' },
      { key: 'referer', label: 'HTTP-Referer (attribution)', type: 'text',
        envFallback: 'OPENROUTER_REFERER',
        help: 'OpenRouter requires a Referer for free-tier; defaults to https://persona.local.' },
    ],
  });

  api.onConfigChange((newCfg) => {
    // Only mirror NON-EMPTY values — same reasoning as in
    // local-oai-provider's onConfigChange.
    const host = api.getHostConfig();
    const upd = {};
    if (newCfg.apiKey)  { host.openrouterApiKey = newCfg.apiKey;   upd.OPENROUTER_API_KEY = newCfg.apiKey; }
    if (newCfg.baseUrl) { host.openrouterBaseUrl = newCfg.baseUrl; upd.OPENROUTER_BASE_URL = newCfg.baseUrl; }
    if (newCfg.referer) { host.openrouterReferer = newCfg.referer; }
    if (Object.keys(upd).length === 0) return;
    try {
      const gw = api._appContext?.tools?.gateway;
      if (gw && typeof gw._applyEnvUpdates === 'function') gw._applyEnvUpdates(upd);
    } catch (e) { api.getLogger().warn('OPENROUTER env mirror failed: ' + e.message); }
  });

  api.registerWebRoute('POST', '/test', async (req, res) => {
    const slot = api.getConfig();
    const host = api.getHostConfig();
    const apiKey = process.env.OPENROUTER_API_KEY || host.openrouterApiKey || slot.apiKey || '';
    if (!apiKey) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'No API key configured' }));
      return;
    }
    try {
      const t0 = Date.now();
      const r = await fetch((process.env.OPENROUTER_BASE_URL || host.openrouterBaseUrl || slot.baseUrl || 'https://openrouter.ai/api/v1').replace(/\/$/, '') + '/models', {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(10000),
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const d = await r.json().catch(() => ({}));
      const count = Array.isArray(d?.data) ? d.data.length : 0;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, latency_ms: Date.now() - t0, model: `${count} models listed` }));
    } catch (e) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: e.message }));
    }
  });

  api.getLogger().info(`Plugin ready — provider 'openrouter' (prefix: openrouter) registered.`);
};
