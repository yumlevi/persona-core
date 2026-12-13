'use strict';

// One private app-server process per operation. No caller-supplied paths,
// provider configuration, environment or CLI args. All dynamic tools are inert.
const fs = require('node:fs');
const cp = require('node:child_process');
const { StringDecoder } = require('node:string_decoder');
const { resolveSubUser } = require('./account');

const CLI = '/workspace/.codex-runtime/node_modules/.bin/codex';
const VERSION = '0.177.3'; // environments is experimental; review before upgrading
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
const MESSAGES = {
  unavailable: 'Codex is unavailable.', isolation: 'Codex isolation could not be verified.',
  auth: 'ChatGPT sign-in is required.', invalid: 'Invalid Codex request.',
  timeout: 'Codex timed out.', aborted: 'Codex was cancelled.',
  failed: 'Codex did not complete the request.', limit: 'Codex message limit exceeded.',
  quota: 'Included ChatGPT usage could not be confirmed. No paid fallback.',
  forbidden: 'An authorized interactive Persona chat is required.',
  unsupported: 'Codex does not support the requested model, input or settings.',
  busy: 'A ChatGPT subscription request is already in progress.',
};
class ClientError extends Error {
  constructor(code) {
    super(MESSAGES[code]);
    this.name = code === 'aborted' ? 'AbortError' : 'CodexError';
    this.code = code;
  }
}
function check(ok, code = 'isolation') {
  if (!ok) throw new ClientError(code);
}
const isEmpty = value => Array.isArray(value) && value.length === 0;
const emptyTable = value => value && typeof value === 'object' && !Array.isArray(value) && !Object.keys(value).length;
const validId = id => typeof id === 'string' && id.length > 0 && id.length <= 256;

function clientPaths(config = null) {
  const user = resolveSubUser(config);
  check(user, 'forbidden');
  const userDir = `/data/codex-sub/${user}`;
  const account = `${userDir}/account`;
  const codexHome = `${account}/home`;
  return { user, userDir, account, codexHome };
}

function prepare(paths) {
  check(process.platform === 'linux');
  const { userDir, account, codexHome } = paths;
  // Do not follow an existing symlink, silently repair a shared home, or
  // start the server with user/project configuration (including MCP hooks).
  for (const dir of ['/data/codex-sub', userDir, account, codexHome]) {
    try { fs.mkdirSync(dir, { mode: 0o700 }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    const info = fs.lstatSync(dir);
    check(info.isDirectory() && info.uid === process.getuid() && (info.mode & 0o777) === 0o700);
  }
  check(fs.realpathSync(codexHome) === codexHome);
  for (const path of ['/etc/codex', '/.codex', '/data/.codex', '/data/codex-sub/.codex',
    `${userDir}/.codex`, `${account}/.codex`, `${codexHome}/config.toml`,
    `${codexHome}/hooks.json`, `${codexHome}/AGENTS.md`, `${codexHome}/AGENTS.override.md`]) {
    check(!fs.lstatSync(path, { throwIfNoEntry: false }));
  }
  return fs.mkdtempSync(`${account}/session-`);
}

function verifyConfig(config, policy) {
  for (const [key, expected] of Object.entries(policy)) {
    check(key.split('.').reduce((v, k) => v?.[k], config) === expected);
  }
  check(emptyTable(config.mcp_servers) && emptyTable(config.plugins) && emptyTable(config.model_providers));
  check(config.chatgpt_base_url === 'https://chatgpt.com/backend-api/' && config.openai_base_url == null);
  check(config.hooks == null && config.notify == null && config.tools == null && config.apps == null);
}
function verifyThread(result, cwd) {
  const t = result.thread;
  // read-only alone permits file reads. Require positive acknowledgement
  // that NO environment is attached, not a null/omitted selection.
  check(t && validId(t.id) && t.cliVersion === VERSION && t.ephemeral === true && isEmpty(t.environments));
  check(result.cwd === cwd && t.cwd === cwd && t.modelProvider === 'openai' && result.modelProvider === 'openai');
  check(result.approvalPolicy === 'never' && result.approvalsReviewer === 'user');
  check(result.sandbox?.type === 'readOnly' && result.sandbox.networkAccess === false);
  check(isEmpty(result.instructionSources) && result.runtimeWorkspaceRoots?.every(path => path === cwd));
  return t.id;
}

async function* frames(stream) {
  let bytes = 0, count = 0, rest = '';
  const decoder = new StringDecoder('utf8');
  for await (const chunk of stream) {
    bytes += chunk.length;
    // User-image data URIs can be echoed in both item and turn snapshots.
    check(bytes <= 64 * 1024 * 1024, 'limit');
    const lines = (rest + decoder.write(chunk)).split('\n');
    rest = lines.pop();
    check(rest.length <= 16 * 1024 * 1024, 'limit');
    for (const line of lines) {
      check(++count <= 16000 && line.length <= 16 * 1024 * 1024, 'limit');
      if (line.trim()) yield JSON.parse(line);
    }
  }
  throw new ClientError('failed');
}

function included(snapshot) {
  check(snapshot && snapshot.rateLimitReachedType == null && snapshot.spendControlReached !== true &&
    !(snapshot.primary?.usedPercent >= 100 || snapshot.secondary?.usedPercent >= 100), 'quota');
}

// No multiplexing: one RPC outstanding. Some turn events can precede the
// turn/start response, so retain them until the authoritative id arrives.
async function exchange(child, cwd, codexHome, policy, chat, guard, authorize, onText) {
  const messages = frames(child.stdout);
  const early = [];
  let seq = 0;
  function send(message) {
    guard();
    child.stdin.write(JSON.stringify(message) + '\n');
  }
  async function receive() {
    const { value: msg } = await messages.next();
    guard();
    check(msg && typeof msg === 'object', 'failed');
    if (msg.method != null && msg.id != null && msg.method !== 'item/tool/call') {
      if (['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'].includes(msg.method)) {
        send({ id: msg.id, result: { decision: 'cancel' } });
      } else {
        send({ id: msg.id, error: { code: -32601, message: 'Denied' } });
      }
      throw new ClientError('isolation');
    }
    if (msg.method === 'account/updated') check(msg.params?.authMode === 'chatgpt', 'auth');
    if (chat && msg.method === 'account/rateLimits/updated') included(msg.params?.rateLimits);
    check(msg.method !== 'model/rerouted', 'unsupported');
    if (msg.method === 'configWarning') {
      // 0.177.3 ships its own fallback; all other config warnings are fatal.
      check(msg.params?.summary?.startsWith('Codex could not find bubblewrap on PATH.') &&
        msg.params.summary.endsWith('Codex will use the bundled bubblewrap in the meantime.'));
    }
    check(msg.method !== 'error' && msg.error == null, 'failed');
    return msg;
  }
  async function request(method, params) {
    const id = ++seq;
    send({ id, method, params });
    for (;;) {
      const msg = await receive();
      if (msg.method === 'item/tool/call') {
        check(method === 'turn/start');
        early.push(msg);
        continue;
      }
      if (msg.id != null) {
        check(msg.id === id && msg.result && typeof msg.result === 'object', 'failed');
        return msg.result;
      }
      if (method === 'turn/start') early.push(msg);
    }
  }
  const init = await request('initialize', {
    clientInfo: { name: 'persona_codex_sub', version: '1.0.0' },
    capabilities: { experimentalApi: true, explicitGatewayOauth: true },
  });
  check(init.codexHome === codexHome && init.userAgent?.startsWith(`persona_codex_sub/${VERSION} `));
  send({ method: 'initialized' });
  verifyConfig((await request('config/read', { cwd, includeLayers: false })).config, policy);
  const auth = await request('account/read', { refreshToken: false });
  const signedIn = auth.requiresOpenaiAuth === true && auth.account?.type === 'chatgpt';
  if (!chat) return { installed: true, signedIn };
  check(signedIn, 'auth');
  let cursor, model;
  for (let page = 0; page < 8; page++) {
    const { data, nextCursor } = await request('model/list', { modelProvider: 'openai', includeHidden: false, limit: 100, cursor });
    model = data.find(m => !m.hidden && (chat.model === 'default' ? m.isDefault : m.model === chat.model));
    if (model || !nextCursor || cursor === nextCursor) break;
    cursor = nextCursor;
  }
  check(validId(model?.model) && (!chat.images || model.inputModalities?.includes('image')) &&
    (!chat.effort || model.supportedReasoningEfforts?.some(e => e.reasoningEffort === chat.effort)), 'unsupported');
  const quota = await request('account/rateLimits/read', { supportsLunaReserve: false, excludeResetCreditDetails: true });
  check(quota.ordinaryUsageAllowed === true, 'quota');
  included(quota.rateLimits);
  for (const snapshot of Object.values(quota.rateLimitsByLimitId || {})) {
    if (snapshot.normalModelSlug === model.model || snapshot.limitId === 'codex') included(snapshot);
  }
  // Re-check the session before *each* disclosure, not only the last prompt.
  function admit() {
    guard();
    check(authorize() === true, 'forbidden');
  }
  admit();
  const started = await request('thread/start', {
    cwd, ephemeral: true, environments: [], dynamicTools: chat.tools, selectedCapabilityRoots: [],
    model: model.model, modelProvider: 'openai', allowProviderModelFallback: false,
    sandbox: 'read-only', approvalPolicy: 'never', approvalsReviewer: 'user',
    developerInstructions: 'You are answering in Persona. Use only the supplied persona_ tools, one at a time. Never use native commands or tools.',
  });
  const threadId = verifyThread(started, cwd);
  check(started.model === model.model && (started.serviceTier == null || started.serviceTier === 'default'), 'unsupported');
  const mcp = await request('mcpServerStatus/list', { threadId, limit: 1 });
  check(isEmpty(mcp.data) && mcp.nextCursor == null && isEmpty(fs.readdirSync(cwd)));
  if (chat.history.length) {
    admit();
    await request('thread/inject_items', { threadId, items: chat.history });
  }
  admit();
  const { turn } = await request('turn/start', {
    threadId, environments: [], input: chat.input, effort: chat.effort, serviceTierForTurn: 'default',
  });
  check(validId(turn?.id), 'failed');
  let usage, liveId, liveText = '', text = '';
  const answers = new Map();
  const offered = name => chat.tools.some(t => t.name === name);
  function append(delta) {
    if (!delta) return;
    check(text.length + delta.length <= 256 * 1024, 'limit');
    if (onText) { admit(); onText(delta); }
    text += delta;
  }
  function itemEvent(item, completed) {
    if (item?.type === 'dynamicToolCall') {
      check(!completed && item.namespace == null && offered(item.tool));
      return;
    }
    check(['userMessage', 'agentMessage', 'reasoning', 'plan'].includes(item?.type));
    if (item.type !== 'agentMessage') return;
    check(!item.moderation?.moderated && (item.moderation?.display == null || item.moderation.display.mode === 'show'), 'failed');
    check(item.delivery == null && !item.questions?.length, 'unsupported');
    check(validId(item.id) && typeof item.text === 'string', 'failed');
    if (item.phase === 'commentary') return;
    if (!completed) {
      // Unknown phases can become commentary. Do not stream them, reasoning,
      // or deltas with no matching item/started. Always reconcile the snapshot.
      if (item.phase === 'final_answer') liveId = item.id;
      return;
    }
    if (answers.has(item.id)) {
      check(answers.get(item.id) === item.text, 'failed');
      return;
    }
    check(!liveId || (item.id === liveId && item.text.startsWith(liveText)), 'failed');
    if (text && !liveText && item.text) append('\n\n');
    append(item.text.slice(liveText.length));
    answers.set(item.id, item.text);
    liveId = undefined;
    liveText = '';
  }
  let i = 0;
  for (;;) {
    const { method, params: p, id } = i < early.length ? early[i++] : await receive();
    if (method === 'item/tool/call') {
      check(id != null && p?.threadId === threadId && p.turnId === turn.id && !liveId &&
        p.namespace == null && offered(p.tool) && validId(p.callId) &&
        p.arguments && typeof p.arguments === 'object' && !Array.isArray(p.arguments));
      // Do not answer this RPC or run the tool. Tear the process down, hand
      // exactly one proposal to Persona, and replay the checked result on
      // Persona's NEXT inference iteration (fresh process and fresh thread).
      admit();
      return { text, usage, call: { id: p.callId, name: p.tool.slice('persona_'.length), input: p.arguments } };
    }
    if (p?.threadId !== threadId) continue;
    if (method === 'turn/completed' && p.turn?.id === turn.id) {
      check(p.turn.status === 'completed' && !p.turn.error, 'failed');
      for (const item of p.turn.items ?? []) itemEvent(item, true);
      check(!liveId && text.trim(), 'failed');
      admit();
      return { text, usage };
    }
    if (p.turnId !== turn.id) continue;
    if (method === 'thread/tokenUsage/updated') usage = p.tokenUsage?.total;
    if (method === 'item/started' || method === 'item/completed') itemEvent(p.item, method === 'item/completed');
    if (method === 'item/agentMessage/delta' && liveId && p.itemId === liveId) {
      check(typeof p.delta === 'string', 'failed');
      if (text && !liveText && p.delta) append('\n\n');
      append(p.delta);
      liveText += p.delta;
    }
  }
}

async function invoke(chat, signal, authorize, onText, config) {
  let root, child, timer, failure, exited = Promise.resolve();
  function guard() {
    if (failure) throw failure;
    check(!signal?.aborted, 'aborted');
  }
  function terminate() {
    if (!child) return;
    const proc = child;
    child = undefined;
    let done;
    exited = new Promise(resolve => { done = resolve; });
    // The npm launcher spawns the native binary. Stop the entire private
    // process group, not just the launcher, including on timeout or EPIPE.
    if (proc.pid > 1 && proc.exitCode == null && proc.signalCode == null) {
      // Keep the loop alive for the exit (bounded): the handle is unref'd, so an
      // unref'd fallback would let a quiet process exit before reaping it.
      const fallback = setTimeout(done, 2000);
      proc.once('exit', () => { clearTimeout(fallback); done(); });
      try { process.kill(-proc.pid, 'SIGKILL'); } catch { proc.kill('SIGKILL'); }
    } else done();
    proc.stdin?.destroy();
    proc.stdout?.destroy();
    proc.unref();
  }
  function stop(code) {
    failure ??= new ClientError(code);
    terminate();
  }
  const abort = () => stop('aborted');
  try {
    guard();
    const paths = clientPaths(config);
    root = prepare(paths);
    const cwd = `${root}/cwd`;
    fs.mkdirSync(cwd, { mode: 0o700 });
    const policy = { ...POLICY, log_dir: root, sqlite_home: root };
    const args = ['app-server', '--stdio', '--strict-config', '-c', 'mcp_servers={}'];
    for (const [k, v] of Object.entries(policy)) args.push('-c', `${k}=${JSON.stringify(v)}`);
    child = cp.spawn(CLI, args, {
      cwd, detached: true, shell: false, stdio: ['pipe', 'pipe', 'ignore'],
      env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: root, CODEX_HOME: paths.codexHome, TMPDIR: root, RUST_LOG: 'off' },
    });
    child.on('error', () => stop('unavailable'));
    child.stdin.on('error', () => stop('failed'));
    child.stdout.on('error', () => stop('failed'));
    signal?.addEventListener('abort', abort, { once: true });
    timer = setTimeout(() => stop('timeout'), chat ? 600000 : 10000);
    return await exchange(child, cwd, paths.codexHome, policy, chat, guard, authorize, onText);
  } catch (error) {
    throw failure || (error instanceof ClientError ? error : new ClientError('failed'));
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    terminate();
    await exited; // the stopped process must be gone before its files are removed
    if (root) {
      try { fs.rmSync(root, { recursive: true, force: true }); } catch { throw new ClientError('isolation'); }
    }
  }
}

async function status({ signal, config } = {}) {
  check(signal == null || signal instanceof AbortSignal, 'invalid');
  try { fs.accessSync(CLI, fs.constants.X_OK); } catch { return { installed: false, signedIn: false }; }
  try { return await invoke(undefined, signal, undefined, undefined, config); } catch { return { installed: true, signedIn: false }; }
}
// Only accept the already translated, bounded protocol shape from provider.js.
let active = false;
async function runChat({ chat, signal, authorize, onText, config } = {}) {
  check(signal == null || signal instanceof AbortSignal, 'invalid');
  check(typeof authorize === 'function' && authorize() === true, 'forbidden');
  check(chat?.input?.length && Array.isArray(chat.history) && Array.isArray(chat.tools), 'invalid');
  check(Buffer.byteLength(JSON.stringify(chat)) <= 14 * 1024 * 1024, 'limit');
  check(!active, 'busy');
  active = true;
  try { return await invoke(chat, signal, authorize, onText, config); }
  finally { active = false; }
}
module.exports = { status, runChat, ClientError };
