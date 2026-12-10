// elevenlabs plugin — TTS + Scribe STT via ElevenLabs.
// Server-side only. Generic enough to be usable by any voice surface
// (web, telegram, discord) — VoicePipeline walks the plugin STT/TTS
// registries at boot.

const https = require('https');
const { ElevenLabsTTS } = require('./lib/elevenlabs-tts');
const { ElevenLabsSTT } = require('./lib/elevenlabs-stt');

function _resolveApiKey(api, overrideKey = '') {
  const trimmed = String(overrideKey || '').trim();
  if (trimmed) return trimmed;
  const slot = api.getConfig?.() || {};
  const hostSlot = api.getHostConfig?.()?.plugins?.elevenlabs || {};
  return slot.apiKey || hostSlot.apiKey || process.env.XI_API_KEY || '';
}

function _readJsonBody(req) {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      try { resolve(body ? JSON.parse(body) : {}); } catch { resolve({}); }
    });
    req.on('error', () => resolve({}));
  });
}

function _sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}

function _elevenLabsGet(path, apiKey) {
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: 'api.elevenlabs.io',
      path,
      method: 'GET',
      headers: {
        'xi-api-key': apiKey,
        'Accept': 'application/json',
      },
      timeout: 10000,
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed = null;
        try { parsed = text ? JSON.parse(text) : null; } catch {}
        if (res.statusCode >= 400) {
          const detail = parsed?.detail?.message || parsed?.detail?.status || parsed?.message || text.slice(0, 180) || `HTTP ${res.statusCode}`;
          return reject(new Error(`ElevenLabs ${res.statusCode}: ${detail}`));
        }
        resolve(parsed || {});
      });
    });
    req.on('timeout', () => {
      req.destroy(new Error('ElevenLabs request timed out'));
    });
    req.on('error', reject);
    req.end();
  });
}

// One-time backfill: legacy spore.json files put the key at top-level
// `xiApiKey`. Hoist it into the plugin's slot so future code paths
// only need to look in one place. Drop this shim after one release.
function _backfill(api) {
  const config = api.getHostConfig?.() || api._appContext?.config || null;
  if (!config) return;
  const legacy = config.xiApiKey;
  if (!legacy) return;
  if (!config.plugins) config.plugins = {};
  if (!config.plugins.elevenlabs) config.plugins.elevenlabs = {};
  if (!config.plugins.elevenlabs.apiKey) {
    config.plugins.elevenlabs.apiKey = legacy;
    api.getLogger().warn(
      '[plugin:elevenlabs] Migrated legacy config.xiApiKey -> config.plugins.elevenlabs.apiKey. ' +
      'Update your spore.json to remove the top-level xiApiKey field.',
    );
  }
}

module.exports = function register(api) {
  api.registerReferenceNodes({
    install:   './sql/install.sql',
    uninstall: './sql/uninstall.sql',
    // v3 adds the spore→ref-elevenlabs-api `documents` edge that used
    // to live in seed-graph.sql.
    schemaVersion: 3,
  });

  _backfill(api);

  api.registerSettingsPane({
    title: 'ElevenLabs Voice (TTS & Scribe STT)',
    description: 'Configure your ElevenLabs API key, TTS voice/model, and Scribe speech-to-text model. One key powers both TTS and STT under Settings → Agent → Voice.',
    schema: [
      {
        key: 'apiKey',
        label: 'API key (XI_API_KEY)',
        type: 'password',
        secret: true,
        envFallback: 'XI_API_KEY',
        placeholder: 'sk_…',
        help: 'From elevenlabs.io → Developers → API Keys. Stored securely in settings.db (or falls back to XI_API_KEY env).',
      },
      {
        key: 'voiceId',
        label: 'Voice ID',
        type: 'text',
        default: 'JBFqnCBsd6RMkjVDRZzb',
        placeholder: 'JBFqnCBsd6RMkjVDRZzb',
        help: 'ElevenLabs voice ID (default: George — JBFqnCBsd6RMkjVDRZzb). Use "Fetch voices" below to browse and pick from your account.',
      },
      {
        key: 'modelId',
        label: 'TTS Model',
        type: 'select',
        dynamicOptions: true,
        default: 'eleven_v4_turbo',
        options: [
          { value: 'eleven_v4_turbo', label: 'Eleven v4 Turbo (low latency, 90+ langs)' },
          { value: 'eleven_v4', label: 'Eleven v4 (latest flagship, 90+ langs)' },
          { value: 'eleven_v4_hq', label: 'Eleven v4 HQ (highest quality v4)' },
          { value: 'eleven_v4_post_trained', label: 'Eleven v4 Post Trained' },
          { value: 'eleven_v3_conversational', label: 'Eleven v3 Conversational' },
          { value: 'eleven_v3', label: 'Eleven v3 (expressive)' },
          { value: 'eleven_flash_v2_5', label: 'Eleven Flash v2.5 (legacy ultra-low latency)' },
          { value: 'eleven_turbo_v2_5', label: 'Eleven Turbo v2.5 (legacy low latency)' },
          { value: 'eleven_multilingual_v2', label: 'Eleven Multilingual v2 (legacy narration)' },
        ],
        help: 'Auto-populated from your ElevenLabs account (/v1/models). Eleven v4 Turbo is recommended for real-time replies.',
      },
      {
        key: 'sttModelId',
        label: 'Scribe STT Model',
        type: 'select',
        default: 'scribe_v2',
        options: [
          { value: 'scribe_v2', label: 'scribe_v2 (fast, accurate batch STT)' },
          { value: 'scribe_v3', label: 'scribe_v3 (latest, highest accuracy)' },
          { value: 'scribe_v1', label: 'scribe_v1 (legacy)' },
        ],
        help: 'ElevenLabs Scribe model used for speech-to-text (web mic, voice call, Telegram voice notes).',
      },
      {
        key: 'sttLanguage',
        label: 'STT Language (optional)',
        type: 'text',
        default: '',
        placeholder: 'auto (e.g. en, es, ja)',
        help: 'Optional ISO-639 language code for Scribe. Leave blank to auto-detect.',
      },
      {
        key: 'stability',
        label: 'Stability (0–1)',
        type: 'number',
        default: 0.5,
        min: 0,
        max: 1,
        step: 0.05,
        help: 'Lower values are more expressive/varied; higher values are steadier. Default 0.5.',
      },
      {
        key: 'similarityBoost',
        label: 'Similarity boost (0–1)',
        type: 'number',
        default: 0.75,
        min: 0,
        max: 1,
        step: 0.05,
        help: 'How closely output adheres to the original voice. Default 0.75.',
      },
      {
        key: 'speed',
        label: 'Speed (0.7–1.2)',
        type: 'number',
        default: 1.0,
        min: 0.7,
        max: 1.2,
        step: 0.05,
        help: 'Speech playback rate multiplier. Default 1.0.',
      },
    ],
    html: '<div data-plugin-mount="elevenlabs"></div>',
  });
  api.registerFrontendAsset('elevenlabs-settings.js');

  api.onConfigChange((newCfg) => {
    const host = api.getHostConfig?.();
    if (host) {
      if (!host.plugins) host.plugins = {};
      host.plugins.elevenlabs = { ...(host.plugins.elevenlabs || {}), ...(newCfg || {}) };
    }
    if (newCfg?.apiKey) {
      try {
        const gw = api._appContext?.tools?.gateway;
        if (gw && typeof gw._applyEnvUpdates === 'function') {
          gw._applyEnvUpdates({ XI_API_KEY: newCfg.apiKey });
        }
      } catch (e) {
        api.getLogger().warn('XI_API_KEY env mirror failed: ' + e.message);
      }
    }
  });

  async function _fetchAccountCatalog(apiKey) {
    const t0 = Date.now();
    const [voicesData, modelsData] = await Promise.all([
      _elevenLabsGet('/v1/voices', apiKey),
      _elevenLabsGet('/v1/models', apiKey).catch(() => []),
    ]);
    const voices = Array.isArray(voicesData?.voices) ? voicesData.voices : [];
    const rawModels = Array.isArray(modelsData) ? modelsData : [];
    const models = rawModels
      .filter((m) => m && m.model_id && m.can_do_text_to_speech !== false)
      .map((m) => ({
        model_id: m.model_id,
        name: m.name || m.model_id,
        description: m.description || '',
        max_chars: m.maximum_text_length_per_request || null,
      }));
    return {
      ok: true,
      latency_ms: Date.now() - t0,
      voiceCount: voices.length,
      modelCount: models.length,
      voices: voices.map((v) => ({
        voice_id: v.voice_id,
        name: v.name,
        category: v.category || '',
        accent: v.labels?.accent || '',
        gender: v.labels?.gender || '',
        preview_url: v.preview_url || '',
      })),
      models,
    };
  }

  api.registerWebRoute('GET', '/models', async (req, res, ctx) => {
    const role = ctx?.auth?.role || null;
    if (role && role !== 'creator' && role !== 'admin') {
      return _sendJson(res, 403, { ok: false, error: 'Admin or creator role required.' });
    }
    const apiKey = _resolveApiKey(api);
    if (!apiKey) return _sendJson(res, 200, { ok: false, error: 'No API key configured.' });
    try {
      const t0 = Date.now();
      const rawModels = await _elevenLabsGet('/v1/models', apiKey);
      const models = (Array.isArray(rawModels) ? rawModels : [])
        .filter((m) => m && m.model_id && m.can_do_text_to_speech !== false)
        .map((m) => ({
          model_id: m.model_id,
          name: m.name || m.model_id,
          description: m.description || '',
          max_chars: m.maximum_text_length_per_request || null,
        }));
      _sendJson(res, 200, { ok: true, latency_ms: Date.now() - t0, models });
    } catch (e) {
      _sendJson(res, 200, { ok: false, error: e.message || String(e) });
    }
  });

  api.registerWebRoute('POST', '/test', async (req, res, ctx) => {
    const role = ctx?.auth?.role || null;
    if (role && role !== 'creator' && role !== 'admin') {
      return _sendJson(res, 403, { ok: false, error: 'Admin or creator role required.' });
    }
    const body = await _readJsonBody(req);
    const apiKey = _resolveApiKey(api, body.apiKey);
    if (!apiKey) return _sendJson(res, 200, { ok: false, error: 'No API key entered or saved yet.' });
    try {
      const catalog = await _fetchAccountCatalog(apiKey);
      _sendJson(res, 200, catalog);
    } catch (e) {
      _sendJson(res, 200, { ok: false, error: e.message || String(e) });
    }
  });

  const hasKey = (config) => {
    const slot = config?.plugins?.elevenlabs || {};
    return !!(slot.apiKey || process.env.XI_API_KEY);
  };

  api.registerTTSProvider('elevenlabs', (config) => new ElevenLabsTTS(config), {
    isConfigured: hasKey,
  });

  api.registerSTTProvider('elevenlabs', (config) => new ElevenLabsSTT(config), {
    isConfigured: hasKey,
  });

  api.getLogger().info('Plugin ready — TTS + Scribe STT provider "elevenlabs" + settings pane + ref-elevenlabs-api node registered.');
};
