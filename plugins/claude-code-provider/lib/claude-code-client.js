'use strict';

// Request-scoped Claude Code CLI transport for Persona.
//
// Speaks Persona's native Anthropic Messages client contract:
//   client.messages.create(params, opts) -> Promise<{ content, usage, stop_reason }>
//   client.messages.stream(params, opts) -> { on(event, cb), abort(), finalMessage() }
//
// Architecture (adapted from Hermes DirectSDK):
//   - Spawns the unmodified official `claude` binary with `-p --input-format stream-json
//     --output-format stream-json --verbose --include-partial-messages --tools ''
//     --max-turns 1 --permission-mode dontAsk --no-session-persistence --setting-sources ''
//     --disable-slash-commands --strict-mcp-config`.
//   - Leaves `CLAUDE_CODE_ENTRYPOINT` unset (native default) so subscription requests
//     aren't classified as third-party extra-usage-only callers.
//   - Attaches `lib/inert-mcp.js` to advertise Persona's tool schemas (`mcp__persona__<name>`)
//     while blocking native execution; Persona's own agent loop runs every tool.
//   - Routes each spawn through a per-request loopback `AdmissionRelay` (`ANTHROPIC_BASE_URL`)
//     that enforces single-request admission (with one 401 refresh retry), pins prompt-cache
//     breakpoints, and inspects rate-limit / extra-usage headers.
//   - Never reads, stores, or refreshes Claude Code's OAuth credentials itself — authentication
//     stays owned by the unmodified `claude` CLI (via `CLAUDE_CONFIG_DIR` or optional
//     `CLAUDE_CODE_OAUTH_TOKEN`).

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');
const { spawn, execFile } = require('child_process');
const { AdmissionRelay, DEFAULT_UPSTREAM } = require('./admission-relay');

const PREFIX = 'mcp__persona__';
const INERT_MCP_PATH = path.join(__dirname, 'inert-mcp.js');
const DEFAULT_CONFIG_DIR = '/workspace/.claude-code';
const PROVIDER_PREFIX = 'claude-sub';

const _CLAUDE_MULTIMODAL = { tools: true, vision: true, audio: false, video: false };

// Model catalog supported by modern Claude Code CLI (2.1.320+).
// Aliases (`sonnet`, `opus`, `haiku`, `fable`) resolve through Claude Code's own
// subscription routing; explicit IDs map cleanly with 1M context where supported.
const CATALOG = [
  { id: 'opus',                  displayName: 'Claude Opus (latest subscription alias)',   family: 'opus',   contextLength: 1000000, maxOutput: 128000, capabilities: _CLAUDE_MULTIMODAL },
  { id: 'sonnet',                displayName: 'Claude Sonnet (latest subscription alias)', family: 'sonnet', contextLength: 1000000, maxOutput: 128000, capabilities: _CLAUDE_MULTIMODAL },
  { id: 'haiku',                 displayName: 'Claude Haiku (latest subscription alias)',  family: 'haiku',  contextLength: 1000000, maxOutput: 64000,  capabilities: _CLAUDE_MULTIMODAL },
  { id: 'fable',                 displayName: 'Claude Fable (subscription alias)',         family: 'fable',  contextLength: 1000000, maxOutput: 128000, capabilities: _CLAUDE_MULTIMODAL },
  { id: 'claude-opus-5-5',       displayName: 'Claude Opus 5.5',                           family: 'opus',   contextLength: 1000000, maxOutput: 128000, capabilities: _CLAUDE_MULTIMODAL },
  { id: 'claude-sonnet-5-5',     displayName: 'Claude Sonnet 5.5',                         family: 'sonnet', contextLength: 1000000, maxOutput: 128000, capabilities: _CLAUDE_MULTIMODAL },
  { id: 'claude-haiku-5-5',      displayName: 'Claude Haiku 5.5',                          family: 'haiku',  contextLength: 1000000, maxOutput: 64000,  capabilities: _CLAUDE_MULTIMODAL },
  { id: 'claude-fable-5-2',      displayName: 'Claude Fable 5.2',                          family: 'fable',  contextLength: 1000000, maxOutput: 128000, capabilities: _CLAUDE_MULTIMODAL },
  { id: 'claude-opus-4-7',       displayName: 'Claude Opus 4.7',                           family: 'opus',   contextLength: 1000000, maxOutput: 128000, capabilities: _CLAUDE_MULTIMODAL },
  { id: 'claude-sonnet-4-6',     displayName: 'Claude Sonnet 4.6',                         family: 'sonnet', contextLength: 200000,  maxOutput: 64000,  capabilities: _CLAUDE_MULTIMODAL },
  { id: 'claude-haiku-4-5-20251001', displayName: 'Claude Haiku 4.5',                      family: 'haiku',  contextLength: 200000,  maxOutput: 8192,   capabilities: _CLAUDE_MULTIMODAL },
];

const ALIAS_CANONICAL = {
  sonnet: 'claude-sonnet-5-5',
  opus: 'claude-opus-5-5',
  haiku: 'claude-haiku-5-5',
  fable: 'claude-fable-5-2',
  'claude-haiku-4-5': 'claude-haiku-4-5-20251001',
};

const CONTEXT_1M_MODELS = new Set([
  'claude-sonnet-5-5',
  'claude-sonnet-5',
  'claude-haiku-5-5',
  'claude-opus-5-5',
  'claude-opus-5',
  'claude-opus-4-8',
  'claude-opus-4-7',
  'claude-fable-5-2',
  'claude-fable-5-1',
  'claude-mythos-5-2',
  'claude-mythos-5-1',
]);

const MANDATORY_THINKING_PREFIXES = [
  'claude-fable',
  'claude-opus-5-5',
  'claude-sonnet-5-5',
  'claude-haiku-5-5',
  'claude-mythos',
];

// In-memory overage state keyed by configDir + token digest (never persisted).
const _overageState = new Map();

function stripProviderPrefix(model) {
  const raw = String(model || '').trim();
  const prefix = PROVIDER_PREFIX + '/';
  return raw.startsWith(prefix) ? raw.slice(prefix.length) : raw;
}

function resolveNativeModel(model) {
  let bare = stripProviderPrefix(model);
  if (!bare) return 'sonnet';
  const had1m = bare.endsWith('[1m]');
  if (had1m) bare = bare.slice(0, -4);
  const dotted = bare.replace(/\./g, '-');
  const canonical = ALIAS_CANONICAL[dotted] || ALIAS_CANONICAL[bare] || dotted;
  if (CONTEXT_1M_MODELS.has(canonical)) return canonical + '[1m]';
  return had1m ? canonical + '[1m]' : canonical;
}

function isMandatoryThinking(model) {
  const bare = stripProviderPrefix(model).toLowerCase().replace(/\[1m\]$/, '');
  const canonical = ALIAS_CANONICAL[bare] || bare;
  return MANDATORY_THINKING_PREFIXES.some((p) => canonical.startsWith(p));
}

function _isExecutable(filePath) {
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveClaudeBinary(overridePath) {
  if (overridePath && _isExecutable(overridePath)) return overridePath;
  const envOverride = process.env.CLAUDE_CODE_CLI_PATH || process.env.CLAUDE_SUBSCRIPTION_DIRECTSDK_COMMAND;
  if (envOverride && _isExecutable(envOverride)) return envOverride;

  const home = os.homedir();
  const candidates = [
    '/workspace/bin/claude',
    '/workspace/.npm-global/bin/claude',
    '/workspace/.local/npm-global/bin/claude',
    path.join(home, '.local/bin/claude'),
    path.join(home, '.claude/local/claude'),
    path.join(home, '.npm-global/bin/claude'),
    path.join(home, 'bin/claude'),
    '/usr/local/bin/claude',
    '/usr/bin/claude',
  ];

  // Also search PATH
  const pathDirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const d of pathDirs) {
    candidates.push(path.join(d, 'claude'));
  }

  for (const c of candidates) {
    if (_isExecutable(c)) return c;
  }
  return null;
}

function getEffectiveConfigDir(configDir) {
  const raw = String(configDir || process.env.CLAUDE_CODE_CONFIG_DIR || DEFAULT_CONFIG_DIR).trim();
  return raw || DEFAULT_CONFIG_DIR;
}

function buildChildEnv({ configDir, setupToken, telemetry = false } = {}) {
  const env = { ...process.env };

  // Drop API / third-party billing credentials so Claude Code always stays on
  // the user's Claude subscription instead of billing an API key.
  for (const key of [
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'ANTHROPIC_FOUNDRY_API_KEY',
    'ANTHROPIC_BASE_URL',
    'CLAUDE_CODE_USE_BEDROCK',
    'CLAUDE_CODE_USE_VERTEX',
    'CLAUDE_CODE_USE_FOUNDRY',
    'CLAUDE_CODE_EXTRA_BODY',
    'CLAUDE_CODE_EFFORT_LEVEL',
    'CLAUDE_CODE_ENTRYPOINT',
  ]) {
    delete env[key];
  }

  // Ensure USER / LOGNAME are set (Claude Code's local auth check fails without them).
  if (!env.USER) {
    try { env.USER = os.userInfo().username || 'spore'; } catch { env.USER = 'spore'; }
  }
  if (!env.LOGNAME) env.LOGNAME = env.USER;

  // Point at persistent config directory unless user explicitly relies on ~/.claude.
  const effectiveDir = getEffectiveConfigDir(configDir);
  if (effectiveDir) {
    try { fs.mkdirSync(effectiveDir, { recursive: true, mode: 0o700 }); } catch {}
    env.CLAUDE_CONFIG_DIR = effectiveDir;
  }

  if (setupToken && typeof setupToken === 'string' && setupToken.trim()) {
    env.CLAUDE_CODE_OAUTH_TOKEN = setupToken.trim();
  } else {
    delete env.CLAUDE_CODE_OAUTH_TOKEN;
  }

  // Keep Claude Code isolated from host memories/CLAUDE.md/@file expansions/auto-compact/retries.
  env.DISABLE_AUTOUPDATER = '1';
  env.DISABLE_FEEDBACK_COMMAND = '1';
  env.CLAUDE_CODE_DISABLE_TERMINAL_TITLE = '1';
  env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '1';
  env.CLAUDE_CODE_DISABLE_CLAUDE_MDS = '1';
  env.CLAUDE_CODE_DISABLE_FILE_MENTIONS = '1';
  env.CLAUDE_CODE_TOTAL_TOKENS_REMINDER = 'off';
  env.ENABLE_TOOL_SEARCH = 'false';
  env.CLAUDE_CODE_MAX_RETRIES = '0';
  env.DISABLE_AUTO_COMPACT = '1';
  env.DISABLE_COMPACT = '1';

  if (!telemetry) {
    env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
    env.DISABLE_TELEMETRY = '1';
    env.DISABLE_ERROR_REPORTING = '1';
  }

  return env;
}

/**
 * Remove stale empty `.oauth_refresh.lock` older than 60s left behind by a
 * crashed Claude Code refresh (anthropics/claude-code#95236).
 */
function reapStaleRefreshLock(configDir) {
  if (!configDir) return;
  const lockPath = path.join(configDir, '.oauth_refresh.lock');
  try {
    const st = fs.lstatSync(lockPath);
    if (st.isFile() && st.size === 0 && (Date.now() - st.mtimeMs) > 65000) {
      fs.unlinkSync(lockPath);
    }
  } catch {
    // not present or not removable
  }
}

function _accountKey(configDir, setupToken) {
  const dir = path.resolve(getEffectiveConfigDir(configDir));
  const tokHash = setupToken ? crypto.createHash('sha256').update(setupToken).digest('hex').slice(0, 12) : '';
  return `${dir}|${tokHash}`;
}

function _recordRateLimitEvent(acctKey, event, policy, logger) {
  const info = event?.rate_limit_info;
  if (!info || typeof info !== 'object') return null;
  const windowType = String(info.rateLimitType || '');
  const usingOverage = Boolean(info.isUsingOverage) || windowType === 'overage';
  const resetsAtRaw = Number(info.resetsAt || 0);
  const resetsAt = Number.isFinite(resetsAtRaw) && resetsAtRaw > 0
    ? (resetsAtRaw > 1e11 ? resetsAtRaw : resetsAtRaw * 1000)
    : null;
  const summary = {
    window: windowType,
    overageStatus: String(info.overageStatus || ''),
    usingOverage,
    resetsAt,
    updatedAt: Date.now(),
  };
  const prev = _overageState.get(acctKey);
  _overageState.set(acctKey, summary);
  if (usingOverage && policy === 'notify' && (!prev || !prev.usingOverage || prev.resetsAt !== resetsAt)) {
    const until = resetsAt ? ` until ${new Date(resetsAt).toISOString()}` : '';
    logger?.warn?.(`[claude-code-provider] Claude subscription is drawing paid extra usage${until}. Switch extraUsagePolicy to 'stop' to refuse overage.`);
  }
  return summary;
}

function _checkOveragePolicy(acctKey, policy) {
  if (policy !== 'stop') return;
  const st = _overageState.get(acctKey);
  if (!st || !st.usingOverage) return;
  const expiry = st.resetsAt || (st.updatedAt + 15 * 60 * 1000);
  if (Date.now() < expiry) {
    const until = st.resetsAt ? ` (resets ${new Date(st.resetsAt).toISOString()})` : '';
    const err = new Error(`Claude subscription is drawing paid extra usage and extraUsagePolicy is set to 'stop'${until}.`);
    err.status = 429;
    throw err;
  }
}

function _systemToText(system) {
  if (!system) return '';
  if (typeof system === 'string') return system;
  if (Array.isArray(system)) {
    return system
      .map((b) => (typeof b === 'string' ? b : (b?.type === 'text' ? b.text || '' : '')))
      .filter(Boolean)
      .join('\n\n');
  }
  return String(system);
}

function _normalizeToolSchema(schema) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return { type: 'object', properties: {} };
  }
  const out = JSON.parse(JSON.stringify(schema));
  // Anthropic hard-400s on top-level oneOf/allOf/anyOf.
  for (const banned of ['oneOf', 'allOf', 'anyOf']) {
    if (banned in out) delete out[banned];
  }
  if (!out.type) out.type = 'object';
  if (out.type === 'object' && (!out.properties || typeof out.properties !== 'object')) {
    out.properties = {};
  }
  return out;
}

function _prepareTools(tools) {
  const manifest = [];
  const wireTools = [];
  const origToNative = new Map();
  const nativeToOrig = new Map();

  for (const t of tools || []) {
    const origName = String(t?.name || '').trim();
    if (!origName || origToNative.has(origName)) continue;
    const nativeName = origName.length <= 50
      ? origName
      : `${origName.slice(0, 41)}_${crypto.createHash('sha256').update(origName).digest('hex').slice(0, 8)}`;
    origToNative.set(origName, nativeName);
    nativeToOrig.set(nativeName, origName);

    const schema = _normalizeToolSchema(t.input_schema || t.parameters);
    const description = typeof t.description === 'string' ? t.description : '';
    manifest.push({ name: nativeName, description, inputSchema: schema });
    wireTools.push({ name: PREFIX + nativeName, description, input_schema: schema });
  }

  return { manifest, wireTools, origToNative, nativeToOrig };
}

function _unprefixToolName(name, nativeToOrig) {
  if (!name || typeof name !== 'string') return name;
  let bare = name;
  if (bare.startsWith(PREFIX)) {
    bare = bare.slice(PREFIX.length);
  } else if (bare.startsWith('mcp__')) {
    const rest = bare.slice(5);
    if (nativeToOrig.has(rest)) bare = rest;
  }
  return nativeToOrig.get(bare) || bare;
}

function _normalizeToolId(id, idMap, usedIds) {
  if (typeof id === 'string' && /^[a-zA-Z0-9_-]+$/.test(id)) return id;
  const raw = String(id || 'toolu_missing');
  if (idMap.has(raw)) return idMap.get(raw);
  const base = 'toolu_persona_' + crypto.createHash('sha256').update(raw).digest('hex').slice(0, 24);
  let candidate = base;
  let i = 0;
  while (usedIds.has(candidate)) {
    i += 1;
    candidate = `${base}_${i}`;
  }
  idMap.set(raw, candidate);
  usedIds.add(candidate);
  return candidate;
}

function _prepareHistory(messages, origToNative) {
  const frames = [];
  const idMap = new Map();
  const usedIds = new Set();

  // First pass: reserve valid native IDs
  for (const m of messages || []) {
    if (!Array.isArray(m?.content)) continue;
    for (const blk of m.content) {
      const tid = blk?.type === 'tool_use' ? blk.id : (blk?.type === 'tool_result' ? blk.tool_use_id : null);
      if (typeof tid === 'string' && /^[a-zA-Z0-9_-]+$/.test(tid)) usedIds.add(tid);
    }
  }

  for (const m of messages || []) {
    const role = m?.role === 'assistant' ? 'assistant' : 'user';
    const content = m?.content;
    const blocks = [];

    if (typeof content === 'string') {
      if (content) blocks.push({ type: 'text', text: content });
    } else if (Array.isArray(content)) {
      for (const blk of content) {
        if (!blk || typeof blk !== 'object') continue;
        if (blk.type === 'text') {
          if (blk.text !== undefined) blocks.push({ type: 'text', text: String(blk.text) });
        } else if (blk.type === 'thinking' || blk.type === 'redacted_thinking') {
          // Only replay thinking blocks that carry a valid cryptographic signature
          if (blk.type === 'redacted_thinking' || blk.signature) {
            blocks.push(JSON.parse(JSON.stringify(blk)));
          }
        } else if (blk.type === 'tool_use') {
          const origName = String(blk.name || '');
          const mapped = origToNative.has(origName) ? PREFIX + origToNative.get(origName) : origName;
          const tid = _normalizeToolId(blk.id, idMap, usedIds);
          const inputObj = blk.input && typeof blk.input === 'object' && !Array.isArray(blk.input)
            ? blk.input
            : {};
          blocks.push({ type: 'tool_use', id: tid, name: mapped, input: inputObj });
        } else if (blk.type === 'tool_result') {
          const tid = _normalizeToolId(blk.tool_use_id, idMap, usedIds);
          const tr = {
            type: 'tool_result',
            tool_use_id: tid,
            content: typeof blk.content === 'string' || Array.isArray(blk.content)
              ? JSON.parse(JSON.stringify(blk.content))
              : String(blk.content ?? ''),
          };
          if (blk.is_error !== undefined) tr.is_error = Boolean(blk.is_error);
          blocks.push(tr);
        } else if (blk.type === 'image' || blk.type === 'document') {
          blocks.push(JSON.parse(JSON.stringify(blk)));
        }
      }
    }

    if (blocks.length === 0) continue;

    // Merge consecutive user frames (e.g. tool_result followed by user note).
    if (frames.length > 0 && frames[frames.length - 1].type === 'user' && role === 'user') {
      frames[frames.length - 1].message.content.push(...blocks);
    } else {
      frames.push({ type: role, message: { role, content: blocks } });
    }
  }

  if (frames.length === 0 || frames[frames.length - 1].type !== 'user') {
    frames.push({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'Continue.' }] } });
  }

  return frames;
}

function _conversationSessionId(systemText, frames) {
  const first = frames[0]?.message || null;
  const hash = crypto.createHash('sha256')
    .update(JSON.stringify([systemText, first]))
    .digest();
  // Format 16 bytes as deterministic UUIDv4
  const b = Buffer.from(hash.subarray(0, 16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const hex = b.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function _killProcessTree(child) {
  if (!child || child.exitCode !== null) return;
  try {
    if (process.platform !== 'win32' && child.pid) {
      try { process.kill(-child.pid, 'SIGTERM'); } catch {}
      setTimeout(() => {
        try { process.kill(-child.pid, 'SIGKILL'); } catch {}
      }, 1500).unref();
    } else {
      child.kill('SIGTERM');
    }
  } catch {
    // already exited
  }
}

function _buildExtraBody(params, wireTools, nativeModel) {
  const extra = {};
  if (Number.isInteger(params.max_tokens) && params.max_tokens > 0) {
    extra.max_tokens = params.max_tokens;
  }
  if (Array.isArray(params.stop_sequences) && params.stop_sequences.length > 0) {
    extra.stop_sequences = params.stop_sequences;
  }
  if (params.thinking && typeof params.thinking === 'object') {
    if (params.thinking.type === 'disabled' && isMandatoryThinking(nativeModel)) {
      extra.output_config = { ...(params.output_config || {}), effort: 'low' };
    } else {
      extra.thinking = params.thinking;
    }
  }
  if (params.output_config && typeof params.output_config === 'object') {
    extra.output_config = { ...(extra.output_config || {}), ...params.output_config };
  }
  extra.tools = wireTools;
  return extra;
}

function _rewriteStreamEventToolNames(nativeEvent, nativeToOrig) {
  if (!nativeEvent || typeof nativeEvent !== 'object') return nativeEvent;
  if (nativeEvent.type === 'content_block_start' && nativeEvent.content_block?.type === 'tool_use') {
    return {
      ...nativeEvent,
      content_block: {
        ...nativeEvent.content_block,
        name: _unprefixToolName(nativeEvent.content_block.name, nativeToOrig),
      },
    };
  }
  return nativeEvent;
}

function _normalizeFinalMessage(msg, nativeToOrig) {
  const content = Array.isArray(msg?.content) ? msg.content.map((blk) => {
    if (!blk || typeof blk !== 'object') return blk;
    if (blk.type === 'tool_use') {
      return {
        ...blk,
        name: _unprefixToolName(blk.name, nativeToOrig),
        input: blk.input && typeof blk.input === 'object' ? blk.input : {},
      };
    }
    return blk;
  }) : [];

  const usage = msg?.usage && typeof msg.usage === 'object'
    ? {
        input_tokens: Number(msg.usage.input_tokens || 0),
        output_tokens: Number(msg.usage.output_tokens || 0),
        cache_creation_input_tokens: Number(msg.usage.cache_creation_input_tokens || 0),
        cache_read_input_tokens: Number(msg.usage.cache_read_input_tokens || 0),
      }
    : { input_tokens: 0, output_tokens: 0 };

  const hasToolUse = content.some((b) => b?.type === 'tool_use');
  const stopReason = msg?.stop_reason || (hasToolUse ? 'tool_use' : 'end_turn');

  return {
    id: msg?.id || `msg_${crypto.randomBytes(12).toString('hex')}`,
    type: 'message',
    role: 'assistant',
    model: msg?.model || '',
    content: content.length ? content : [{ type: 'text', text: '' }],
    stop_reason: stopReason,
    stop_sequence: msg?.stop_sequence ?? null,
    usage,
  };
}

/**
 * Check `claude auth status` (zero inference, reads local credentials only).
 */
async function probeAuthStatus({ cliPath, configDir, setupToken, timeoutMs = 15000 } = {}) {
  const bin = resolveClaudeBinary(cliPath);
  if (!bin) {
    return {
      ok: false,
      installed: false,
      loggedIn: false,
      error: 'Claude Code CLI not found. Install @anthropic-ai/claude-code or set CLI Path.',
    };
  }
  const env = buildChildEnv({ configDir, setupToken, telemetry: false });
  // Keep auth status able to report cleanly without proxy overrides
  return await new Promise((resolve) => {
    execFile(bin, ['auth', 'status'], { env, timeout: timeoutMs, maxBuffer: 512 * 1024 }, (err, stdout, stderr) => {
      const raw = String(stdout || '').trim();
      let parsed = null;
      try {
        parsed = raw ? JSON.parse(raw) : null;
      } catch {
        // non-JSON output
      }
      if (parsed && typeof parsed === 'object') {
        const loggedIn = Boolean(parsed.loggedIn);
        const authMethod = String(parsed.authMethod || 'none');
        const subscriptionType = parsed.subscriptionType || parsed.plan || null;
        const email = parsed.email || parsed.accountEmail || null;
        resolve({
          ok: loggedIn,
          installed: true,
          loggedIn,
          cliPath: bin,
          configDirectory: parsed.configDirectory || getEffectiveConfigDir(configDir),
          authMethod,
          apiProvider: parsed.apiProvider || null,
          subscriptionType,
          email,
          loginExpiresAt: parsed.loginExpiresAt || null,
          raw: parsed,
          error: loggedIn ? null : `Not logged in (authMethod=${authMethod}). Import .credentials.json, paste a setup-token, or run claude auth login.`,
        });
        return;
      }
      resolve({
        ok: false,
        installed: true,
        loggedIn: false,
        cliPath: bin,
        configDirectory: getEffectiveConfigDir(configDir),
        error: (err?.message || String(stderr || raw || 'claude auth status failed')).slice(0, 240),
      });
    });
  });
}

/**
 * Get the installed Claude Code CLI version string.
 */
async function getCliVersion(cliPath) {
  const bin = resolveClaudeBinary(cliPath);
  if (!bin) return null;
  return await new Promise((resolve) => {
    execFile(bin, ['--version'], { timeout: 5000 }, (err, stdout) => {
      if (err) return resolve(null);
      resolve(String(stdout || '').trim() || null);
    });
  });
}

class ClaudeCodeClient {
  constructor(opts = {}) {
    this.cliPath = opts.cliPath || null;
    this.configDir = getEffectiveConfigDir(opts.configDir);
    this.setupToken = opts.setupToken || '';
    this.extraUsagePolicy = opts.extraUsagePolicy || 'notify';
    this.telemetry = Boolean(opts.telemetry);
    this.upstream = opts.upstream || DEFAULT_UPSTREAM;
    this.timeoutMs = Number(opts.timeoutMs || 600000);
    this.logger = opts.logger || console;
  }

  get messages() {
    return {
      create: async (params, opts) => {
        const stream = this.messages.stream(params, opts);
        return await stream.finalMessage();
      },
      stream: (params, opts) => this._stream(params, opts),
    };
  }

  _stream(params, opts = {}) {
    const listeners = { event: [], text: [], end: [] };
    const emit = (type, payload) => {
      for (const cb of listeners[type] || []) {
        try { cb(payload); } catch {}
      }
    };

    let aborted = false;
    let activeChild = null;
    let activeRelay = null;
    let wakeOnAbort = null;

    const abort = () => {
      aborted = true;
      if (wakeOnAbort) {
        try { wakeOnAbort(); } catch {}
      }
      if (activeRelay) {
        try { activeRelay.abort(); } catch {}
      }
      if (activeChild) {
        _killProcessTree(activeChild);
      }
    };

    if (opts?.signal) {
      if (opts.signal.aborted) abort();
      else opts.signal.addEventListener('abort', abort, { once: true });
    }

    const _makeAbortError = () => {
      const reason = opts?.signal?.reason;
      if (reason instanceof Error) return reason;
      return Object.assign(new Error('Claude Code request aborted'), { name: 'AbortError' });
    };

    const done = (async () => {
      let tmpDir = null;
      try {
        if (aborted) throw _makeAbortError();

        const bin = resolveClaudeBinary(this.cliPath);
        if (!bin) {
          throw new Error(
            'Claude Code CLI (`claude`) not found. Install @anthropic-ai/claude-code or configure CLI Path in Settings → Providers → Claude Code (Subscription).'
          );
        }

        const acctKey = _accountKey(this.configDir, this.setupToken);
        _checkOveragePolicy(acctKey, this.extraUsagePolicy);

        reapStaleRefreshLock(this.configDir);

        const nativeModel = resolveNativeModel(params.model);
        const systemText = _systemToText(params.system);
        const { manifest, wireTools, origToNative, nativeToOrig } = _prepareTools(params.tools);
        const frames = _prepareHistory(params.messages, origToNative);
        const queriedBlocks = frames[frames.length - 1]?.message?.content || null;
        const oneShot = frames.length === 1 && manifest.length === 0;

        const extraBody = _buildExtraBody(params, wireTools, nativeModel);
        const extraBodyJson = JSON.stringify(extraBody);

        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'persona-cc-'));
        const manifestFile = path.join(tmpDir, 'tools.json');
        const settingsFile = path.join(tmpDir, 'settings.json');
        const systemFile = path.join(tmpDir, 'system.md');
        const workDir = path.join(tmpDir, 'work');
        fs.mkdirSync(workDir, { mode: 0o700 });

        fs.writeFileSync(manifestFile, JSON.stringify(manifest), 'utf8');
        fs.writeFileSync(settingsFile, JSON.stringify({ env: { CLAUDE_CODE_EXTRA_BODY: extraBodyJson } }), 'utf8');
        fs.writeFileSync(systemFile, systemText, 'utf8');

        const mcpConfig = {
          mcpServers: {
            persona: {
              type: 'stdio',
              command: process.execPath,
              args: [INERT_MCP_PATH, manifestFile],
            },
          },
        };

        const relay = new AdmissionRelay({
          upstream: this.upstream,
          timeoutMs: this.timeoutMs,
          queriedBlocks,
          oneShot,
        });
        activeRelay = relay;
        const relayUrl = await relay.start();

        if (aborted) throw _makeAbortError();

        const env = buildChildEnv({
          configDir: this.configDir,
          setupToken: this.setupToken,
          telemetry: this.telemetry,
        });
        env.ANTHROPIC_BASE_URL = relayUrl;
        if (extraBody.max_tokens) {
          env.CLAUDE_CODE_MAX_OUTPUT_TOKENS = String(extraBody.max_tokens);
        }

        const sessionId = _conversationSessionId(systemText, frames);
        const args = [
          '-p',
          '--model', nativeModel,
          '--input-format', 'stream-json',
          '--output-format', 'stream-json',
          '--verbose',
          '--include-partial-messages',
          '--tools', '',
          '--system-prompt-file', systemFile,
          '--settings', settingsFile,
          '--setting-sources', '',
          '--strict-mcp-config',
          '--disable-slash-commands',
          '--max-turns', '1',
          '--permission-mode', 'dontAsk',
          '--no-session-persistence',
          '--mcp-config', JSON.stringify(mcpConfig),
          '--session-id', sessionId,
        ];

        const effort = extraBody.output_config?.effort;
        if (effort && ['low', 'medium', 'high', 'xhigh', 'max'].includes(String(effort))) {
          args.push('--effort', String(effort));
        }

        const child = spawn(bin, args, {
          cwd: workDir,
          env,
          stdio: ['pipe', 'pipe', 'pipe'],
          detached: process.platform !== 'win32',
        });
        activeChild = child;

        const stderrLines = [];
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (chunk) => {
          for (const line of String(chunk).split(/\r?\n/)) {
            if (line.trim()) {
              stderrLines.push(line.trim());
              if (stderrLines.length > 30) stderrLines.shift();
            }
          }
        });

        const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
        const eventQueue = [];
        let eventWaiter = null;
        let stdoutEnded = false;

        const pushEvent = (item) => {
          if (eventWaiter) {
            const w = eventWaiter;
            eventWaiter = null;
            w(item);
          } else {
            eventQueue.push(item);
          }
        };

        wakeOnAbort = () => {
          try { rl.close(); } catch {}
          pushEvent({ aborted: true });
        };
        if (aborted) wakeOnAbort();

        rl.on('line', (line) => {
          const trimmed = line.trim();
          if (!trimmed) return;
          try {
            pushEvent({ ok: true, data: JSON.parse(trimmed) });
          } catch (e) {
            pushEvent({ ok: false, error: new Error(`Invalid stream-json from claude CLI: ${trimmed.slice(0, 240)}`) });
          }
        });

        rl.on('close', () => {
          stdoutEnded = true;
          pushEvent({ eof: true });
        });

        const exitPromise = new Promise((resolve) => {
          child.once('exit', (code, sig) => resolve({ code, sig }));
          child.once('error', (err) => resolve({ error: err }));
        });

        const nextEvent = () => {
          if (aborted) return Promise.reject(_makeAbortError());
          if (eventQueue.length > 0) return Promise.resolve(eventQueue.shift());
          if (stdoutEnded) return Promise.resolve({ eof: true });
          return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
              eventWaiter = null;
              reject(Object.assign(
                new Error(`Claude Code request timed out after ${Math.round(this.timeoutMs / 1000)}s`),
                { name: 'TimeoutError' }
              ));
            }, this.timeoutMs);
            timer.unref?.();
            eventWaiter = (item) => {
              clearTimeout(timer);
              if (aborted || item?.aborted) reject(_makeAbortError());
              else resolve(item);
            };
          });
        };

        const writeFrame = (obj) => new Promise((resolve, reject) => {
          if (aborted) return reject(_makeAbortError());
          child.stdin.write(JSON.stringify(obj) + '\n', 'utf8', (err) => {
            if (aborted) reject(_makeAbortError());
            else if (err) reject(err);
            else resolve();
          });
        });

        // Replay prior conversation frames with `shouldQuery: false`, waiting for
        // each zero-turn `result` ack, then send the final user turn to trigger inference.
        for (let i = 0; i < frames.length; i++) {
          const frame = JSON.parse(JSON.stringify(frames[i]));
          const isFinal = i === frames.length - 1;
          if (frame.type === 'user' && !isFinal) {
            frame.shouldQuery = false;
          } else if (frame.type === 'user' && isFinal) {
            frame.text_not_typed = true;
          }

          await writeFrame(frame);

          if (frame.shouldQuery === false) {
            while (true) {
              if (aborted) throw _makeAbortError();
              const item = await nextEvent();
              if (aborted) throw _makeAbortError();
              if (item.eof) {
                const ex = await exitPromise;
                const tail = stderrLines.length ? ` (stderr: ${stderrLines.join(' | ').slice(0, 300)})` : '';
                throw new Error(`Claude Code exited before history replay ack (code=${ex.code ?? ex.sig ?? ex.error?.message})${tail}`);
              }
              if (!item.ok) throw item.error;
              if (item.data?.type === 'result') {
                if (item.data.num_turns !== 0 || item.data.is_error) {
                  throw new Error(`Claude Code history replay rejected (num_turns=${item.data.num_turns}, is_error=${item.data.is_error})`);
                }
                break;
              }
            }
          }
        }

        child.stdin.end();

        let nativeError = null;
        let nativeErrorCode = null;
        let lastAssistantMsg = null;
        let sawStop = false;

        while (true) {
          if (aborted) throw _makeAbortError();
          const item = await nextEvent();
          if (item.eof) break;
          if (!item.ok) throw item.error;
          const ev = item.data;
          if (!ev || typeof ev !== 'object') continue;

          if (ev.type === 'stream_event' && ev.event) {
            const rewritten = _rewriteStreamEventToolNames(ev.event, nativeToOrig);
            if (rewritten.type === 'message_stop') sawStop = true;
            emit('event', rewritten);
            if (rewritten.type === 'content_block_delta' && rewritten.delta?.type === 'text_delta' && rewritten.delta.text) {
              emit('text', rewritten.delta.text);
            }
          } else if (ev.type === 'assistant') {
            if (ev.error || ev.message?.error) {
              const detail = Array.isArray(ev.message?.content)
                ? ev.message.content.filter((b) => b?.type === 'text').map((b) => b.text).join('\n')
                : String(ev.error || ev.message?.error);
              nativeError = detail || String(ev.error || 'assistant error');
              nativeErrorCode = ev.error || ev.message?.error || null;
            } else if (ev.message) {
              lastAssistantMsg = ev.message;
            }
          } else if (ev.type === 'rate_limit_event') {
            _recordRateLimitEvent(acctKey, ev, this.extraUsagePolicy, this.logger);
          } else if (ev.type === 'result') {
            // Fast path: once we have a clean completed admitted response + result,
            // break immediately and clean up the child in the background.
            const cleanAdmitted = relay.used && relay.status === 200 && relay.capture.complete
              && sawStop && !nativeError && relay.denied === 0;
            if (cleanAdmitted && (ev.subtype === 'success' || ev.subtype === 'error_max_turns')) {
              break;
            }
            if (ev.is_error && !nativeError && ev.result) {
              nativeError = String(ev.result);
            }
          }
        }

        if (aborted) throw _makeAbortError();

        // Wait briefly for child exit; kill if it lingers after result.
        const exitWait = Promise.race([
          exitPromise,
          new Promise((r) => setTimeout(() => r({ timedOut: true }), 2000).unref?.()),
        ]);
        const ex = await exitWait;
        if (ex.timedOut) _killProcessTree(child);

        if (aborted) throw _makeAbortError();

        if (relay.used) {
          if (relay.status !== 200 || !relay.capture.complete) {
            const upstreamMsg = relay.errorText();
            const reqTag = relay.requestId ? ` (request_id=${relay.requestId})` : '';
            const detail = upstreamMsg || nativeError || `status=${relay.status}, failure=${relay.failure || 'incomplete'}`;
            const err = new Error(`Claude Code upstream error${reqTag}: ${detail}`);
            if (relay.status >= 400) err.status = relay.status;
            throw err;
          }
          return _normalizeFinalMessage(relay.capture.message, nativeToOrig);
        }

        if (nativeError) {
          const tail = stderrLines.length ? ` (stderr: ${stderrLines.join(' | ').slice(0, 240)})` : '';
          const err = new Error(`Claude Code error (${nativeErrorCode || 'cli'}): ${nativeError}${tail}`);
          if (nativeErrorCode === 'authentication_failed') err.status = 401;
          else if (nativeErrorCode === 'rate_limit') err.status = 429;
          else if (nativeErrorCode === 'billing_error') err.status = 402;
          throw err;
        }

        if (lastAssistantMsg) {
          return _normalizeFinalMessage(lastAssistantMsg, nativeToOrig);
        }

        const tail = stderrLines.length ? ` (stderr: ${stderrLines.join(' | ').slice(0, 300)})` : '';
        throw new Error(`Claude Code returned no assistant response${tail}`);
      } finally {
        wakeOnAbort = null;
        if (opts?.signal) {
          try { opts.signal.removeEventListener('abort', abort); } catch {}
        }
        if (activeChild) _killProcessTree(activeChild);
        if (activeRelay) {
          try { await activeRelay.close(); } catch {}
        }
        if (tmpDir) {
          try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
        }
        emit('end', undefined);
      }
    })();

    return {
      on(event, cb) {
        if (listeners[event]) listeners[event].push(cb);
        return this;
      },
      abort,
      async finalMessage() {
        return done;
      },
    };
  }
}

module.exports = {
  ClaudeCodeClient,
  CATALOG,
  PROVIDER_PREFIX,
  DEFAULT_CONFIG_DIR,
  PREFIX,
  stripProviderPrefix,
  resolveNativeModel,
  isMandatoryThinking,
  resolveClaudeBinary,
  getEffectiveConfigDir,
  buildChildEnv,
  probeAuthStatus,
  getCliVersion,
  _prepareTools,
  _prepareHistory,
  _unprefixToolName,
  _conversationSessionId,
  _normalizeFinalMessage,
};
