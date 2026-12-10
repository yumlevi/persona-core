'use strict';

// claude-code-provider plugin — Claude Pro / Max / Ultra / Team subscription
// via the unmodified official Claude Code CLI (`claude -p`).
//
// Claims the `claude-sub` model prefix (e.g. `claude-sub/sonnet`,
// `claude-sub/opus`, `claude-sub/claude-opus-5-5`), keeping `anthropic-provider`
// completely untouched for standard API keys.
//
// Supports three ways to authenticate:
//   1. Import `.credentials.json` from Windows (`%USERPROFILE%\.claude\.credentials.json`)
//      or macOS/Linux directly into `/workspace/.claude-code/.credentials.json` (0600).
//   2. Paste a long-lived `claude setup-token` (`sk-ant-oat…`) into Settings.
//   3. Run `CLAUDE_CONFIG_DIR=/workspace/.claude-code claude auth login` in terminal.

const fs = require('fs');
const path = require('path');
const {
  ClaudeCodeClient,
  CATALOG,
  PROVIDER_PREFIX,
  DEFAULT_CONFIG_DIR,
  stripProviderPrefix,
  isMandatoryThinking,
  resolveClaudeBinary,
  getEffectiveConfigDir,
  probeAuthStatus,
  getCliVersion,
} = require('./lib/claude-code-client');

function _sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': String(Buffer.byteLength(body)),
  });
  res.end(body);
}

function _readJsonBody(req, maxBytes = 256 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > maxBytes) {
        req.destroy();
        return reject(new Error('Request body too large'));
      }
      chunks.push(c);
    });
    req.on('error', reject);
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        resolve(raw ? JSON.parse(raw) : {});
      } catch (e) {
        reject(new Error('Invalid JSON body: ' + e.message));
      }
    });
  });
}

function _requireAdmin(ctx, res) {
  const role = ctx?.auth?.role || null;
  if (role && role !== 'creator' && role !== 'admin') {
    _sendJson(res, 403, { ok: false, error: 'Admin or creator role required.' });
    return false;
  }
  return true;
}

function _getSlot(api, hostConfig) {
  return (hostConfig?.plugins?.['claude-code-provider']) || api.getConfig?.() || {};
}

function _resolveSettings(api, override = {}) {
  if (override?._profileScoped) {
    const setupToken = override.setupToken && override.setupToken !== '***hidden***'
      ? String(override.setupToken).trim()
      : '';
    const defaultDir = `/workspace/.claude-code-${override._profile || 'work'}`;
    const configDir = getEffectiveConfigDir(override.configDir || defaultDir);
    const hostSlot = _getSlot(api, api.getHostConfig?.());
    const cliPath = String(override.cliPath || hostSlot.cliPath || '').trim() || null;
    const extraUsagePolicy = String(override.extraUsagePolicy || 'notify').trim().toLowerCase();
    const telemetry = Boolean(override.telemetry ?? false);
    return { setupToken, configDir, cliPath, extraUsagePolicy, telemetry };
  }
  const slot = _getSlot(api, api.getHostConfig?.());
  const setupToken = (override.setupToken && override.setupToken !== '***hidden***'
    ? String(override.setupToken).trim()
    : '')
    || process.env.CLAUDE_CODE_OAUTH_TOKEN
    || (slot.setupToken || '');
  const configDir = getEffectiveConfigDir(override.configDir || slot.configDir || DEFAULT_CONFIG_DIR);
  const cliPath = String(override.cliPath || slot.cliPath || '').trim() || null;
  const extraUsagePolicy = String(override.extraUsagePolicy || slot.extraUsagePolicy || 'notify').trim().toLowerCase();
  const telemetry = Boolean(override.telemetry ?? slot.telemetry ?? false);
  return { setupToken, configDir, cliPath, extraUsagePolicy, telemetry };
}

function _hasLocalCredentials(configDir) {
  try {
    const p = path.join(getEffectiveConfigDir(configDir), '.credentials.json');
    if (!fs.existsSync(p)) return false;
    const st = fs.statSync(p);
    return st.isFile() && st.size > 10;
  } catch {
    return false;
  }
}

/**
 * Validate and normalize an imported `.credentials.json` payload (from Windows
 * `%USERPROFILE%\.claude\.credentials.json`, macOS, or Linux) without ever
 * echoing secret values back in responses or logs.
 */
function _validateCredentialsPayload(raw) {
  let obj = raw;
  if (typeof obj === 'string') {
    const trimmed = obj.trim();
    if (!trimmed) throw new Error('Empty credentials input.');
    obj = JSON.parse(trimmed);
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error('Credentials must be a JSON object.');
  }

  // Accept either full `{ claudeAiOauth: { accessToken, refreshToken, ... } }`
  // or a bare `{ accessToken, refreshToken, ... }` inner object.
  let normalized = obj;
  if (!obj.claudeAiOauth && (obj.accessToken || obj.refreshToken)) {
    normalized = { claudeAiOauth: obj };
  }
  const oauth = normalized.claudeAiOauth;
  if (!oauth || typeof oauth !== 'object' || (!oauth.accessToken && !oauth.refreshToken)) {
    throw new Error('JSON must contain a `claudeAiOauth` object with `accessToken` or `refreshToken` (copy directly from %USERPROFILE%\\.claude\\.credentials.json).');
  }
  return normalized;
}

function _writeCredentialsFile(configDir, normalizedObj) {
  const dir = getEffectiveConfigDir(configDir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = path.join(dir, '.credentials.json');
  const tmp = path.join(dir, `.credentials.json.tmp.${process.pid}.${Date.now()}`);
  fs.writeFileSync(tmp, JSON.stringify(normalizedObj, null, 2) + '\n', { mode: 0o600 });
  try { fs.chmodSync(tmp, 0o600); } catch {}
  fs.renameSync(tmp, target);
  try { fs.chmodSync(target, 0o600); } catch {}
  return target;
}

function applyClaudeSubReasoningEffort(req, model, effort) {
  const bare = stripProviderPrefix(model).toLowerCase().replace(/\[1m\]$/, '');
  const out = { ...req };
  if (effort === 'off') {
    if (isMandatoryThinking(bare)) {
      out.output_config = { ...(out.output_config || {}), effort: 'low' };
      delete out.thinking;
    } else {
      out.thinking = { type: 'disabled' };
    }
    return out;
  }
  const efMap = { minimal: 'low', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' };
  const mapped = efMap[effort] || 'medium';
  if (/haiku-4-5/.test(bare)) {
    // Haiku 4.5 rejects thinking.type=adaptive; pass effort only.
    out.output_config = { ...(out.output_config || {}), effort: mapped === 'max' || mapped === 'xhigh' ? 'high' : mapped };
    return out;
  }
  out.thinking = { type: 'adaptive' };
  out.output_config = { ...(out.output_config || {}), effort: mapped };
  return out;
}

module.exports = function register(api) {
  api.registerReferenceNodes({
    install: './sql/install.sql',
    uninstall: './sql/uninstall.sql',
    schemaVersion: 1,
  });

  api.registerProvider(PROVIDER_PREFIX, (config) => {
    const scoped = Boolean(config?._profileScoped);
    const slot = scoped
      ? (config?.plugins?.['claude-code-provider'] || {})
      : (config?.plugins?.['claude-code-provider'] || api.getConfig?.() || {});
    const setupToken = scoped
      ? (slot.setupToken || '')
      : (process.env.CLAUDE_CODE_OAUTH_TOKEN || slot.setupToken || '');
    const defaultDir = scoped
      ? `/workspace/.claude-code-${config._profile || 'work'}`
      : DEFAULT_CONFIG_DIR;
    const configDir = getEffectiveConfigDir(slot.configDir || defaultDir);
    if (scoped && !setupToken && !_hasLocalCredentials(configDir)) {
      throw new Error(`Claude Code provider (${config._profile || 'work'} profile): no setupToken or .credentials.json configured in ${configDir}`);
    }
    return new ClaudeCodeClient({
      cliPath: slot.cliPath || null,
      configDir,
      setupToken,
      extraUsagePolicy: slot.extraUsagePolicy || 'notify',
      telemetry: Boolean(slot.telemetry),
      timeoutMs: config?.apiTimeoutMs || 600000,
      logger: api.getLogger(),
    });
  }, {
    prefixes: [PROVIDER_PREFIX],
    label: 'Claude Code (Subscription)',
    modelsPlaceholder: 'claude-sub/sonnet, claude-sub/opus, claude-sub/haiku',
    capabilities: { tools: true, vision: true, audio: false, video: false },
    isConfigured: (config) => {
      const scoped = Boolean(config?._profileScoped);
      const slot = scoped
        ? (config?.plugins?.['claude-code-provider'] || {})
        : (config?.plugins?.['claude-code-provider'] || api.getConfig?.() || {});
      const cli = resolveClaudeBinary(slot.cliPath || null);
      if (!cli) return false;
      if (scoped) {
        if (slot.setupToken) return true;
        const defaultDir = `/workspace/.claude-code-${config._profile || 'work'}`;
        return _hasLocalCredentials(slot.configDir || defaultDir);
      }
      if (process.env.CLAUDE_CODE_OAUTH_TOKEN || slot.setupToken) return true;
      return _hasLocalCredentials(slot.configDir || DEFAULT_CONFIG_DIR);
    },
    listModels: async () => ({
      ok: true,
      models: CATALOG.map((m) => ({
        id: m.id,
        displayName: m.displayName,
        family: m.family,
        contextLength: m.contextLength,
        maxOutput: m.maxOutput,
        capabilities: m.capabilities,
      })),
    }),
    applyReasoningEffort: applyClaudeSubReasoningEffort,
    getDefaultReasoningEffort: (model, hostConfig) => {
      return (hostConfig?.thinkingBudget > 0) ? 'medium' : null;
    },
    probe: async (body) => {
      const settings = _resolveSettings(api, body || {});
      const status = await probeAuthStatus(settings);
      if (!status.ok) return { ok: false, error: status.error };
      try {
        const t0 = Date.now();
        const client = new ClaudeCodeClient({
          ...settings,
          timeoutMs: 45000,
          logger: api.getLogger(),
        });
        const resp = await client.messages.create({
          model: 'claude-sub/haiku',
          max_tokens: 32,
          messages: [{ role: 'user', content: 'Respond with a single word: ok' }],
        });
        const text = (resp.content || []).find((b) => b.type === 'text')?.text || '';
        return {
          ok: true,
          latency_ms: Date.now() - t0,
          model: resp.model || 'haiku',
          excerpt: text.slice(0, 80),
        };
      } catch (e) {
        return { ok: false, error: String(e?.message || e).slice(0, 260) };
      }
    },
  });

  api.registerSettingsPane({
    tab: 'providers',
    title: 'Claude Code (Subscription)',
    description: 'Uses the unmodified official Claude Code CLI against your Claude Pro / Max / Ultra / Team subscription (model prefix: `claude-sub/`, e.g. `claude-sub/sonnet` or `claude-sub/opus`). Import `.credentials.json` from Windows below, paste a `claude setup-token`, or run `claude auth login`.',
    schema: [
      {
        key: 'setupToken',
        label: 'Setup Token (optional — from `claude setup-token`)',
        type: 'password',
        secret: true,
        envFallback: 'CLAUDE_CODE_OAUTH_TOKEN',
        help: 'Recommended if you also use Claude Code on Windows — avoids refresh-token conflicts between machines. Leave blank to use the `.credentials.json` login stored in Config Directory.',
      },
      {
        key: 'configDir',
        label: 'Claude Config Directory',
        type: 'text',
        default: DEFAULT_CONFIG_DIR,
        placeholder: DEFAULT_CONFIG_DIR,
        help: 'Persistent directory passed as CLAUDE_CONFIG_DIR to `claude` (holds `.credentials.json`). Survives container restarts.',
      },
      {
        key: 'extraUsagePolicy',
        label: 'Extra Usage Policy',
        type: 'select',
        default: 'notify',
        options: [
          { value: 'notify', label: 'Notify — log a warning if paid extra usage starts' },
          { value: 'stop',   label: 'Stop — refuse turns if plan limit spills into paid extra usage' },
          { value: 'allow',  label: 'Allow — permit extra usage silently' },
        ],
        help: 'Controls behavior when Claude Code reports that your subscription window has spilled into paid extra usage.',
      },
      {
        key: 'cliPath',
        label: 'Claude CLI Path (optional override)',
        type: 'text',
        default: '',
        placeholder: '/workspace/bin/claude',
        help: 'Auto-detected from /workspace/bin/claude or PATH when blank.',
      },
    ],
    html: '<div data-plugin-mount="claude-code-provider"></div>',
  });

  api.registerFrontendAsset('claude-code-settings.js');

  // GET /api/plugins/claude-code-provider/status — offline auth & CLI status
  api.registerWebRoute('GET', '/status', async (req, res, ctx) => {
    if (!_requireAdmin(ctx, res)) return;
    const settings = _resolveSettings(api);
    const [status, version] = await Promise.all([
      probeAuthStatus(settings),
      getCliVersion(settings.cliPath),
    ]);
    _sendJson(res, 200, {
      ...status,
      version,
      hasCredentialsFile: _hasLocalCredentials(settings.configDir),
      hasSetupToken: Boolean(settings.setupToken),
      extraUsagePolicy: settings.extraUsagePolicy,
    });
  });

  // POST /api/plugins/claude-code-provider/import-credentials — write Windows/Linux `.credentials.json`
  api.registerWebRoute('POST', '/import-credentials', async (req, res, ctx) => {
    if (!_requireAdmin(ctx, res)) return;
    try {
      const body = await _readJsonBody(req);
      const settings = _resolveSettings(api, body);
      const normalized = _validateCredentialsPayload(body.credentials ?? body.raw ?? body);
      const writtenPath = _writeCredentialsFile(settings.configDir, normalized);
      // Verify immediately using `claude auth status` (offline local check)
      const status = await probeAuthStatus({ ...settings, setupToken: '' });
      api.getLogger().info(`[claude-code-provider] Imported .credentials.json into ${writtenPath} (loggedIn=${status.loggedIn})`);
      _sendJson(res, 200, {
        ok: true,
        path: writtenPath,
        loggedIn: status.loggedIn,
        authMethod: status.authMethod || null,
        subscriptionType: status.subscriptionType || null,
        email: status.email || null,
        loginExpiresAt: status.loginExpiresAt || null,
        warning: status.loggedIn
          ? 'Imported. Note: because Anthropic rotates OAuth refresh tokens on use, if Windows Claude Code also refreshes this same session one machine may eventually need a re-login. For zero-conflict dual-machine use, `claude setup-token` creates an independent token.'
          : (status.error || 'File written, but `claude auth status` did not report loggedIn=true.'),
      });
    } catch (e) {
      _sendJson(res, 400, { ok: false, error: String(e?.message || e) });
    }
  });

  // POST /api/plugins/claude-code-provider/test — live end-to-end turn via `claude -p`
  api.registerWebRoute('POST', '/test', async (req, res, ctx) => {
    if (!_requireAdmin(ctx, res)) return;
    let body = {};
    try { body = await _readJsonBody(req); } catch {}
    const settings = _resolveSettings(api, body);
    const status = await probeAuthStatus(settings);
    if (!status.ok) {
      return _sendJson(res, 200, { ok: false, error: status.error, status });
    }
    try {
      const t0 = Date.now();
      const client = new ClaudeCodeClient({
        ...settings,
        timeoutMs: 45000,
        logger: api.getLogger(),
      });
      const resp = await client.messages.create({
        model: body.model || 'claude-sub/haiku',
        max_tokens: 32,
        messages: [{ role: 'user', content: 'Respond with a single word: ok' }],
      });
      const text = (resp.content || []).find((b) => b.type === 'text')?.text || '';
      _sendJson(res, 200, {
        ok: true,
        latency_ms: Date.now() - t0,
        model: resp.model || 'haiku',
        excerpt: text.slice(0, 80),
        usage: resp.usage || null,
        subscriptionType: status.subscriptionType || null,
      });
    } catch (e) {
      _sendJson(res, 200, { ok: false, error: String(e?.message || e).slice(0, 300) });
    }
  });

  const detectedBin = resolveClaudeBinary(api.getConfig?.()?.cliPath || null);
  api.getLogger().info(
    `Plugin ready — provider '${PROVIDER_PREFIX}' registered (cli=${detectedBin || 'not found'}, configDir=${getEffectiveConfigDir(api.getConfig?.()?.configDir)}).`
  );
};

module.exports._test = {
  _validateCredentialsPayload,
  applyClaudeSubReasoningEffort,
};
