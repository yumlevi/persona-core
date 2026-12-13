'use strict';

// The app-server owns authentication, including refresh, polling and storage.
// No token import/export, auth file access, thread, shell, or TCP listener.
const fs = require('node:fs');
const cp = require('node:child_process');
const CLI = '/workspace/.codex-runtime/node_modules/.bin/codex';
const USER_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const VERSION = '0.177.3';
const APPROVAL_TTL = 15 * 60 * 1000;
const unavailable = () => new Error('ChatGPT account unavailable.');
function check(condition) { if (!condition) throw unavailable(); }

function resolveSubUser(config = null) {
  let raw = config && typeof config === 'object' && 'chatgptSubUser' in config
    ? config.chatgptSubUser
    : undefined;
  if (raw === undefined) {
    raw = process.env.PERSONA_CHATGPT_SUB_USER || process.env.SPORE_CHATGPT_SUB_USER || null;
  }
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return USER_RE.test(trimmed) ? trimmed : null;
}

function accountPaths(config = null) {
  const user = resolveSubUser(config);
  check(user);
  const userDir = `/data/codex-sub/${user}`;
  const root = `${userDir}/account`;
  const home = `${root}/home`;
  return { user, userDir, root, home };
}

// Same lockdown as lib/client.js (FEATURES/POLICY): the account server must be
// as isolated as the chat server, and the resolved config is verified against
// every flag instead of a hand-picked subset.
const FEATURES = [
  'shell_tool', 'shell_snapshot', 'unified_exec', 'view_image', 'code_mode',
  'apps', 'plugins', 'remote_plugin', 'hooks', 'browser_use', 'computer_use',
  'image_generation', 'memories', 'multi_agent', 'multi_agent_v2', 'mentions_v2',
  'skill_mcp_dependency_install', 'workspace_dependencies', 'auth_elicitation',
  'tool_suggest', 'unbounded_connection_retries', 'api_key_model_discovery',
  'api_key_cyber_access_programs', 'fast_mode', 'goals', 'code_mode_host',
  'in_app_local_automation', 'daemon_auto_start', 'daemon_updates', 'cli_daybreak',
];
const POLICY = {
  forced_login_method: 'chatgpt', cli_auth_credentials_store: 'file', model_provider: 'openai',
  approval_policy: 'never', approvals_reviewer: 'user', sandbox_mode: 'read-only',
  web_search: 'disabled', project_doc_max_bytes: 0, allow_login_shell: false,
  include_environment_context: false, check_for_update_on_startup: false,
  'history.persistence': 'none', 'analytics.enabled': false,
  'features.skip_host_skill_discovery': true,
  ...Object.fromEntries(FEATURES.map(key => [`features.${key}`, false])),
};

function prepare(paths) {
  check(process.platform === 'linux');
  const { userDir, root, home } = paths;
  for (const path of ['/data/codex-sub', userDir, root, home]) {
    try { fs.mkdirSync(path, { mode: 0o700 }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    const info = fs.lstatSync(path);
    check(info.isDirectory() && info.uid === process.getuid() && (info.mode & 0o777) === 0o700);
  }
  check(fs.realpathSync(home) === home);
  // Don't load a system or project configuration, even if this process runs
  // in an installation that normally uses custom providers or MCP servers.
  for (const path of ['/etc/codex', '/.codex', '/data/.codex', '/data/codex-sub/.codex',
    `${userDir}/.codex`, `${root}/.codex`, `${home}/config.toml`, `${home}/hooks.json`,
    `${home}/AGENTS.md`, `${home}/AGENTS.override.md`]) {
    check(!fs.lstatSync(path, { throwIfNoEntry: false }));
  }
  return fs.mkdtempSync(`${root}/session-`);
}

function start(onEnd, getConfig) {
  const paths = accountPaths(typeof getConfig === 'function' ? getConfig() : null);
  const { home: HOME } = paths;
  const temp = prepare(paths);
  const cleanup = () => { try { fs.rmSync(temp, { force: true, recursive: true }); } catch {} };
  const options = { ...POLICY, log_dir: temp, sqlite_home: temp };
  const args = ['app-server', '--stdio', '--strict-config', '-c', 'mcp_servers={}'];
  for (const [k, v] of Object.entries(options)) args.push('-c', `${k}=${JSON.stringify(v)}`);
  let child;
  try {
    child = cp.spawn(CLI, args, {
      cwd: temp, detached: true, shell: false, stdio: ['pipe', 'pipe', 'ignore'],
      env: { HOME: temp, CODEX_HOME: HOME, TMPDIR: temp, PATH: '/usr/local/bin:/usr/bin:/bin', RUST_LOG: 'off' },
    });
  } catch { cleanup(); throw unavailable(); }

  // Only one request in flight; notifications keep arriving while the user
  // approves in a separate browser. Never pass raw errors or frames upstream.
  let seq = 0, inflight, closed = false, buffer = '', bytes = 0, loginId, completedId;
  const exited = new Promise(resolve => {
    child.once('close', () => { close(); cleanup(); resolve(); });
  });
  function close() {
    if (closed) return exited;
    closed = true;
    inflight?.finish();
    if (child.pid > 1 && child.exitCode == null && child.signalCode == null) {
      // The npm launcher is not the app-server: stop the private group.
      try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
    }
    child.stdin.destroy();
    child.stdout.destroy();
    onEnd();
    return exited;
  }
  function send(message) {
    check(!closed);
    child.stdin.write(JSON.stringify(message) + '\n');
  }
  function rpc(method, params) {
    check(!closed && !inflight);
    return new Promise((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(close, 15000);
      inflight = { id, finish(result) {
        clearTimeout(timer);
        inflight = null;
        if (result && typeof result === 'object') resolve(result);
        else reject(unavailable());
      } };
      try { send({ id, method, params }); } catch { close(); }
    });
  }
  child.on('error', close);
  child.stdin.on('error', close);
  child.stdout.on('error', close);
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    try {
      bytes += Buffer.byteLength(chunk);
      check(bytes <= 4 * 1024 * 1024);
      const lines = (buffer + chunk).split('\n');
      buffer = lines.pop();
      for (const line of lines) {
        if (closed || !line.trim()) continue;
        const msg = JSON.parse(line);
        if (msg.id != null) {
          check(!msg.method && msg.id === inflight?.id);
          inflight.finish(msg.error ? null : msg.result);
        } else if (msg.method === 'account/login/completed') {
          completedId = msg.params?.loginId;
          // Cancellation may notify before its RPC response. Wait for it.
          if (loginId && completedId === loginId && !inflight) close();
        } else if (msg.method === 'error') close();
      }
    } catch { close(); }
  });
  async function initialize() {
    const init = await rpc('initialize', {
      clientInfo: { name: 'persona_codex_sub', version: '1.0.0' },
      capabilities: { experimentalApi: true, explicitGatewayOauth: true },
    });
    check(init.codexHome === HOME && init.userAgent?.startsWith(`persona_codex_sub/${VERSION} `));
    send({ method: 'initialized' });
    const { config } = await rpc('config/read', { cwd: temp, includeLayers: false });
    check(config.chatgpt_base_url === 'https://chatgpt.com/backend-api/' && config.openai_base_url == null);
    // Every requested flag, including all ~30 disabled features, must come back
    // exactly as requested; no MCP server, provider, plugin, hook or tool table.
    for (const [key, expected] of Object.entries(options)) {
      check(key.split('.').reduce((value, part) => value?.[part], config) === expected);
    }
    check(!Object.keys(config.mcp_servers).length && !Object.keys(config.model_providers).length &&
      !Object.keys(config.plugins).length && config.hooks == null && config.notify == null &&
      config.tools == null && config.apps == null);
  }
  return { initialize, rpc, close, watch(id) { check(!closed && completedId !== id); loginId = id; } };
}

const validLabel = value => typeof value === 'string' && /^[\p{L}\p{N} .:()_+\/-]{1,100}$/u.test(value);
async function listModels(server) {
  const models = new Map();
  let cursor;
  for (let page = 0; page < 8; page++) {
    const { data, nextCursor } = await server.rpc('model/list', { includeHidden: false, limit: 100, cursor });
    for (const entry of data) {
      const id = entry?.model ?? entry?.id;
      if (entry?.hidden || typeof id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/.test(id)) continue;
      models.set(id, { id, label: validLabel(entry.displayName) ? entry.displayName : id });
    }
    if (!nextCursor || nextCursor === cursor) break;
    cursor = nextCursor;
  }
  return [...models.values()];
}

function duration(mins, fallback) {
  if (!Number.isSafeInteger(mins) || mins <= 0) return fallback;
  if (mins === 10080) return 'Weekly';
  if (mins % 1440 === 0) return `${mins / 1440}d`;
  return mins % 60 === 0 ? `${mins / 60}h` : `${mins}m`;
}
async function readLimits(server) {
  const result = await server.rpc('account/rateLimits/read', { excludeResetCreditDetails: true });
  const buckets = Object.entries(result.rateLimitsByLimitId ?? {});
  if (!buckets.length) buckets.push(['codex', result.rateLimits]);
  const limits = [];
  for (const [key, snapshot] of buckets) {
    const name = validLabel(snapshot?.limitName) ? snapshot.limitName :
      key !== 'codex' && validLabel(key) ? key : 'Codex';
    for (const slot of ['primary', 'secondary']) {
      const window = snapshot?.[slot];
      if (!Number.isFinite(window?.usedPercent)) continue;
      const at = window.resetsAt;
      limits.push({
        label: `${name} · ${duration(window.windowDurationMins, slot)}`,
        remainingPercent: Math.max(0, Math.min(100, 100 - window.usedPercent)),
        resetAt: Number.isSafeInteger(at) && at > 0 && at <= 253402300799 ? new Date(at * 1000).toISOString() : null,
      });
    }
  }
  return limits;
}

function createAccount({ getConfig } = {}) {
  let active, approval, statusRead, stopped = false, busy = false;
  function clear(server) {
    if (active === server) active = null;
    if (approval?.server === server) {
      clearTimeout(approval.timer);
      approval = null;
    }
  }
  async function cancel() {
    if (!approval) return;
    const { server, loginId } = approval;
    try { await server.rpc('account/login/cancel', { loginId }); }
    finally { await server.close(); }
  }
  async function perform(action) {
    check(!stopped);
    const unsigned = { installed: true, signedIn: false, models: [], limits: [], pending: !!approval };
    if (action === 'cancel') return cancel();
    if (action === 'status' && approval) return unsigned;
    if (action === 'logout' && approval) await cancel();
    check(!stopped && !approval);
    try { fs.accessSync(CLI, fs.constants.X_OK); } catch {
      if (action === 'status') return { ...unsigned, installed: false };
      throw unavailable();
    }
    const server = start(() => clear(server), getConfig);
    active = server;
    try {
      await server.initialize();
      if (action === 'logout') {
        await server.rpc('account/logout');
        return;
      }
      const auth = await server.rpc('account/read', { refreshToken: false });
      if (action === 'status') {
        if (!auth.requiresOpenaiAuth || auth.account?.type !== 'chatgpt') return unsigned;
        // An unavailable usage read doesn't mean the user is signed out.
        const models = await listModels(server).catch(() => []);
        const limits = await readLimits(server).catch(() => []);
        return { ...unsigned, signedIn: true, models, limits };
      }
      check(action === 'login' && auth.requiresOpenaiAuth === true && auth.account === null);
      const result = await server.rpc('account/login/start', { type: 'chatgptDeviceCode' });
      const { loginId, verificationUrl: url, userCode } = result;
      check(result.type === 'chatgptDeviceCode' && typeof loginId === 'string' && loginId.length > 0 &&
        typeof url === 'string' && /^https:\/\/auth\.openai\.com\/(?:codex\/)?device\/?$/.test(url) &&
        typeof userCode === 'string' && /^[A-Za-z0-9-]{4,32}$/.test(userCode));
      server.watch(loginId);
      const timer = setTimeout(() => server.close(), APPROVAL_TTL);
      timer.unref();
      approval = { server, loginId, timer }; // Never retain the challenge in status.
      return { url, userCode };
    } finally {
      if (approval?.server !== server) await server.close();
    }
  }
  async function run(action) {
    if (busy || (action === 'login' && approval)) throw Object.assign(unavailable(), { code: 'busy' });
    busy = true;
    try { return await perform(action); }
    catch { throw unavailable(); }
    finally { busy = false; }
  }
  return {
    // Settings and the model picker can refresh at the same time. Share only
    // a read already in flight, never cache results across account changes.
    status: () => statusRead ??= run('status').finally(() => { statusRead = null; }),
    login: () => run('login'),
    cancel: () => run('cancel'), logout: () => run('logout'),
    shutdown() { stopped = true; return active?.close(); },
  };
}

module.exports = { createAccount, resolveSubUser };
