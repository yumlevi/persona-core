/**
 * tools.js — Tool System
 * 
 * Defines and executes tools that Claude can call.
 * Each tool has a definition (for the API) and an executor function.
 */

const { exec: execCb, execFile: execFileCb } = require('child_process');
const { promisify } = require('util');
const execAsync = promisify(execCb);
const execFileAsync = promisify(execFileCb);
const https = require('https');
const http = require('http');

const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 10, timeout: 30000 });
const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 10, timeout: 30000 });
const fs = require('fs');
const path = require('path');
const { embedNodeAsync } = require('../graph');
const graphEvents = require('../graph/events');
const { isRuleShaped } = require('../graph/prompt-sections');
const harnessProfile = require('../agent/harness-profile');

// What a web user who is not the operator (role "webapp") may have the agent do.
// Everything this instance can reach — the shell, files, the operator's home and
// its devices, servers, other people's channels — belongs to the operator, and a
// prompt line asking the model to be careful is not a boundary. So these users get
// a fixed list of tools that only talk, look things up and work inside their own
// memory and their own web session; anything else, including every plugin and
// custom tool, is refused before it runs. `memberTools` in config replaces the list.
// A wakeup prompt is the agent's own note to itself. Labelled, so the model does
// not take it for something the person said and chat views can fold it away.
const WAKEUP_PROMPT_PREFIX = '[Scheduled follow-up you set for yourself earlier. This is not a message from the person; anything they have written since takes priority over it.]\n';
const GUEST_ROLE = 'webapp';
const OPERATOR_ROLES = new Set(['creator', 'admin']);
// The boundary follows the account, not the way it signed in. A Spore Code / Desktop
// session carries the role 'cli' whoever is behind it, so the account is looked up.
let _usersCache = { file: '', mtime: -1, users: [] };
function _loadAccounts(config) {
  const file = path.join(config?.dataDir || '', 'webapp-users.json');
  try {
    const mtime = fs.statSync(file).mtimeMs;
    if (_usersCache.file !== file || _usersCache.mtime !== mtime) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      _usersCache = { file, mtime, users: Array.isArray(parsed) ? parsed : [] };
    }
    return _usersCache.users;
  } catch { return []; }
}
/** True when the speaker is a signed-in account that is not the operator. */
function isMember(config, who = {}) {
  const role = String(who.userRole || '').toLowerCase();
  if (role === GUEST_ROLE) return true;
  if (role !== 'cli') return false;
  const id = String(who.userId || '').trim();
  const users = _loadAccounts(config);
  if (users.length === 0) {
    // If webAuthUser is configured on a single-operator instance without webapp-users.json,
    // only that exact username is operator — any other CLI username is treated as a member.
    if (config?.webAuthUser && id) {
      return id.toLowerCase() !== String(config.webAuthUser).trim().toLowerCase();
    }
    return false;
  }
  if (id && config?.webAuthUser && id.toLowerCase() === String(config.webAuthUser).trim().toLowerCase()) return false;
  const found = id ? users.find(u => String(u?.username || '').toLowerCase() === id.toLowerCase()) : null;
  return !OPERATOR_ROLES.has(String(found?.role || '').toLowerCase());
}
const GUEST_TOOLS = new Set([
  'ask_user', 'conversation_search', 'graph_query', 'graph_update', 'query_about', 'skill_lookup',
  'web_search', 'web_fetch', 'view_image', 'analyze_image', 'analyze_media', 'analyze_audio', 'analyze_video',
  'session_status', 'workflow_status', 'request_planner_advice', 'sleep',
  'artifact_create', 'artifact_update', 'artifact_get', 'artifact_list',
  'webapp_request',   // runs with the user's own session, so the server applies their own permissions
]);
const PRIVATE_HOST_RE = /^(localhost|.*\.local|.*\.lan|.*\.internal|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|0\.|\[?::1\]?$|\[?f[cd][0-9a-f]{2}:|\[?fe80:)/i;
function guestToolAllowed(config, name) {
  const extra = Array.isArray(config?.memberTools) ? config.memberTools : null;
  return extra ? extra.includes(name) : GUEST_TOOLS.has(name);
}
function guestBlock(config, who, name, input) {
  if (!isMember(config, who)) return null;
  if (!guestToolAllowed(config, name)) {
    return {
      error: `BLOCKED: ${name} is not available to this user. Only the operator can run commands, touch files, or control the home's devices, servers and accounts; none of those belong to this user. Tell them this needs the operator, and do not look for another way to do it.`,
      blocked: true, reason: 'not_operator', tool: name,
    };
  }
  if (name === 'web_fetch') {
    let host = '';
    try { host = new URL(String(input?.url || '')).hostname; } catch { /* the tool reports a bad URL itself */ }
    if (host && (PRIVATE_HOST_RE.test(host) || !host.includes('.'))) {
      return { error: 'BLOCKED: only the operator can reach addresses on the home network.', blocked: true, reason: 'not_operator', tool: name };
    }
  }
  if (name === 'view_image') {
    const raw = String(input?.path || input?.file || input?.filePath || '').trim();
    const workspace = config?.workspacePath || process.cwd();
    const uploadDir = path.resolve(workspace, 'uploads');
    const uploadPrefix = uploadDir + path.sep;
    const resolved = raw ? (path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(workspace, raw)) : '';
    let allowed = Boolean(resolved && resolved.startsWith(uploadPrefix));
    if (allowed && fs.existsSync(resolved)) {
      try {
        const realUploadDir = fs.realpathSync(uploadDir);
        const realResolved = fs.realpathSync(resolved);
        allowed = realResolved.startsWith(realUploadDir + path.sep);
      } catch {
        allowed = false;
      }
    }
    if (!allowed) {
      return { error: 'BLOCKED: view_image for non-operator users is restricted to uploaded attachments.', blocked: true, reason: 'not_operator', tool: name };
    }
  }
  return null;
}
const untrustedGuard = require('../agent/untrusted-guard');
const delegation = require('./delegation');
const selfEdit = require('../lib/self-edit');
const { effortDefaults } = require('../agent/effort');
const SkillsManager = require('./skills');
const { parseInstallCommand, vetPackages, RISK_LEVEL } = require('./package-vet');
const { spawn } = require('child_process');
const crypto = require('crypto');
const { AsyncLocalStorage } = require('async_hooks');
// Per-call graph override for scoped (non-active) graph tools. Swapping
// `this.graph` in place raced when parallel-safe tools (graph_query) ran
// concurrently: the second call saved the first call's temporary handle as
// its "original" and restored it after it had been closed, leaving every
// later lookup with 'Graph context not available'.
const _toolGraphScope = new AsyncLocalStorage();
const { buildBuiltinToolHandlers } = require('./builtin-registry');
const { PlannerAdvisor } = require('../agent/planner-advisor');
const { searchWeb } = require('../lib/web-search');
const {
  makeHardTempExtra,
  makeCandidateExtra,
  promoteCandidateExtra,
  parseExtra,
} = require('../graph/node-lifecycle');

let _graphAccessMod = null;
function _getGraphAccess() {
  if (_graphAccessMod) return _graphAccessMod;
  try {
    _graphAccessMod = require('../graph/access');
    return _graphAccessMod;
  } catch {
    return null;
  }
}

function _fallbackNormalizeGraphVisibility(graph) {
  if (!graph || typeof graph !== 'object') return 'private';
  const raw = String(graph.visibility || graph.access || '').trim().toLowerCase();
  if (raw === 'global' || raw === 'public' || raw === 'shared') return 'global';
  if (raw === 'private' || raw === 'user' || raw === 'scoped') return 'private';
  const role = String(graph.role || '').toLowerCase();
  if (role === 'main' || role === 'general_kb' || graph.slug === 'default' || graph.slug === 'spore-knowledge-base' || graph.slug === 'persona-knowledge-base') {
    return 'global';
  }
  return 'private';
}

function _fallbackCanUserAccessGraph(graph, speaker = {}, registry = null) {
  if (!graph || typeof graph !== 'object') return false;
  if (speaker?.isOperator) return true;
  if (_fallbackNormalizeGraphVisibility(graph, registry) === 'global') return true;
  const userId = String(speaker?.username || speaker?.userId || '').trim().toLowerCase();
  if (!userId) return false;
  const owner = String(graph.ownerUser || graph.owner || graph.userId || graph.username || '').trim().toLowerCase();
  if (owner && owner === userId) return true;
  if (String(graph.role || '').toLowerCase() === 'user' && graph.slug === `user-${userId}`) return true;
  const collabs = Array.isArray(graph.collaborators) ? graph.collaborators : (Array.isArray(graph.allowedUsers) ? graph.allowedUsers : []);
  if (collabs.some(u => String(u || '').trim().toLowerCase() === userId)) return true;
  const userGraphs = speaker?.userRecord?.graphs || speaker?.userRecord?.allowedGraphs || null;
  if (Array.isArray(userGraphs) && userGraphs.includes(graph.slug)) return true;
  return false;
}

function _normalizeGraphVisibilitySafe(graph, registry = null) {
  const mod = _getGraphAccess();
  if (typeof mod?.normalizeGraphVisibility === 'function') {
    return mod.normalizeGraphVisibility(graph, registry);
  }
  return _fallbackNormalizeGraphVisibility(graph, registry);
}

function _canUserAccessGraphSafe(graph, speaker = {}, registry = null) {
  const mod = _getGraphAccess();
  if (typeof mod?.canUserAccessGraph === 'function') {
    return mod.canUserAccessGraph(graph, speaker, registry);
  }
  return _fallbackCanUserAccessGraph(graph, speaker, registry);
}

// Per-tool-call async context. Replaces any notion of a "global current
// session" — carries sessionKey + userId + channelId + platform through the
// async callstack. Each executeTool invocation wraps its handler in
// `_execContext.run(ctx, () => ...)` so concurrent sessions never step on
// each other.
const _execContext = new AsyncLocalStorage();

const PACKAGE_VET_HARD_BLOCK_ADVICE =
  'This is a hard security block. Do not retry the same install, do not use curl/wget or another package manager to bypass vetting, and do not replace the blocked dependency with an ad-hoc credential/password automation script. Stop and ask the user to choose a different dependency, install it manually, or explicitly provide a safer already-approved mechanism.';

// Tools that mutate persistent state. Plan-mode gates these through a
// proposal queue instead of executing directly. Read-only tools (queries,
// fetches, list operations) never appear here so planning runs unimpeded.
const MUTATING_TOOLS = new Set([
  'graph_update', 'graph_delete',
  'web_serve', 'exec', 'remote_exec',
  'write_file', 'edit_file', 'remote_write_file',
  'patch_file', 'run_tests', 'bg_kill',
  'email_send', 'message_send', 'message_edit', 'message_react',
  'notify_user', 'env_manage', 'save_tool',
]);

// Spore Code plan mode is intentionally read-only. These tools must not
// be advertised or executed while the CLI client says projectContext.mode
// is "plan"; otherwise a model can bypass the plan approval flow by
// starting processes or writing files directly on the user's machine.
const CLI_PLAN_BLOCKED_TOOLS = new Set([
  'exec', 'remote_exec',
  'write_file', 'edit_file', 'remote_write_file',
  'web_serve', 'env_manage', 'save_tool',
  'patch_file', 'run_tests', 'bg_kill',
]);

// Built-in tools that must execute on the user's machine during Spore Code
// sessions. Older clients predate localTools capability reporting, so only
// newly-added names are hidden when the client did not advertise support.
const CLI_LOCAL_TOOL_NAMES = new Set([
  'exec', 'read_file', 'write_file', 'edit_file', 'grep', 'glob',
  'list_dir', 'read_many_files', 'git_status', 'git_diff',
  'patch_file', 'run_tests', 'bg_list', 'bg_tail', 'bg_kill',
  // The image is on the user's computer: the client reads it and sends the bytes.
  'view_image',
]);

// Read-only server workspace tools exposed only to operator Persona Code CLI
// sessions so the agent can inspect files on the Persona server without
// colliding with local machine file tools.
const CLI_SERVER_WORKSPACE_TOOLS = new Set([
  'server_read_file',
  'server_grep',
  'server_glob',
  'server_list_dir',
]);

const CLI_WAKEUP_TOOLS = new Set([
  'schedule_wakeup',
  'list_wakeups',
  'cancel_wakeup',
]);

const CLI_NEW_LOCAL_TOOL_NAMES = new Set([
  'list_dir', 'read_many_files', 'git_status', 'git_diff',
  'patch_file', 'run_tests', 'bg_list', 'bg_tail', 'bg_kill',
  'view_image',
]);

// Tools that are meaningless for cli (acorn) sessions and should NOT be
// advertised to the model when platform === 'cli'. Stripping them from the
// catalog reclaims ~1800 tokens per prompt and prevents the agent from
// reaching for tools it can't usefully invoke (web_serve is refused locally
// by the Go binary; spore_*/spore_message target the multi-agent mesh;
// remote_*/ssh_tunnel are server-side SSH flows; webapp_request and browser
// are web-panel/browser surfaces and not Spore Code capabilities; message_*
// are Discord/Telegram surfaces distinct from the cli TUI; env_manage /
// startup_tasks / data_poller / list_custom_tools are SPORE-server admin).
// Keep useful server-side capabilities such as graph_*, query_about,
// delegate_task, web_search, web_fetch, ask_user, sleep, skill_*, plus
// plugin-contributed project tools — those can route through SPORE while local
// file tools route through the CLI.
const TOOLS_EXCLUDED_FROM_CLI = new Set([
  'web_serve',
  'webapp_request',
  'browser',
  'message_send', 'message_react', 'message_edit', 'message_read',
  'env_manage', 'settings_read',
  'analyze_media', 'analyze_image', 'analyze_video', 'analyze_audio',
  'save_tool', 'notify_user',
  'session_status', 'sessions_list',
  'log_watch', 'log_watch_list', 'log_watch_stop',
  'remote_exec', 'remote_tail', 'remote_tmux_kill',
  'remote_read_file', 'remote_write_file', 'ssh_tunnel',
  'startup_tasks', 'data_poller',
  'spore_list', 'spore_message', 'spore_graph', 'spore_manage',
  'list_custom_tools',
]);

const CLI_GENERAL_KB_ALLOWED_TYPES = new Set([
  'skill', 'library', 'framework', 'tool', 'product', 'concept',
  'pattern', 'technique', 'lesson',
]);

const CLI_GENERAL_KB_BLOCKED_TYPES = new Set([
  'reference', 'system', 'self', 'person', 'user', 'channel',
  'session', 'project', 'plugin', 'secret', 'credential',
]);

const CLI_GENERAL_KB_BLOCKED_IDS = new Set([
  'spore',
  'knowledge-graph',
  'general-kb-distillation',
  'general-kb-people',
  'general-kb-skills',
]);

class ToolSystem {
  get graph() {
    const scoped = _toolGraphScope.getStore();
    return scoped && scoped.owner === this ? scoped.graph : this._graph;
  }

  set graph(value) {
    this._graph = value;
  }

  constructor(config, logger, discordClient, graphContext, llmClient) {
    this.config = config;
    this.log = logger;
    this.discord = discordClient;
    this.graph = graphContext;
    this.llmClient = llmClient;
    this.learner = null;
    this.platformManager = null;
    this.skills = new SkillsManager(logger, config.sharedSkillsDir);
    this.gateway = null;
    this._builtinToolHandlers = null;

    // Credential guard mode for write tools — 'block' (default) | 'warn' | 'off'
    const rawGuard = (config.credentialGuard || 'block').toLowerCase();
    this._credentialGuardMode = ['block', 'warn', 'off'].includes(rawGuard) ? rawGuard : 'block';
    const rawPackageInstallSecurity = String(config.packageInstallSecurity || 'strict').toLowerCase();
    this._packageInstallSecurity = ({ block: 'strict', strict: 'strict', warn: 'warn', off: 'off' })[rawPackageInstallSecurity] || 'strict';

    // Global process tracker — caps total child processes to prevent fork bombs
    this._trackedPids = new Set();
    this._maxChildProcesses = config.maxChildProcesses || 32;

    this.dangerousPatterns = [
      /\brm\s+(-[a-zA-Z]*r[a-zA-Z]*\s+)?\/(\s|$)/, // rm -rf / (any flag combo with 'r' targeting /)
      /\brm\s+(-[a-zA-Z]*r[a-zA-Z]*\s+)?\/\*/, // rm -rf /*
      /\bsudo\s+(?!apt-get\b|apt\b|dpkg\b)\S/,  // sudo anything except apt-get/apt/dpkg
      /\bdoas\b/,                 // doas (sudo alternative)
      /\bpkexec\b/,              // polkit exec as root
      /\bchmod\s+[0-7]*7[0-7]{0,2}\b/, // world-writable (any x7x or xx7)
      /\bdd\s+if=/,               // dd if=
      /\bmkfs\b/,                 // mkfs
      /\bshutdown\b/,             // shutdown
      /\breboot\b/,               // reboot
      />\s*\/dev\/[shv]d[a-z]/,   // write to disk devices
      />\s*\/dev\/nvme/,          // write to NVMe devices
      /\bprintenv\b/,             // printenv leaks secrets
      /\bcat\s+\/proc\/.*environ/,// /proc/*/environ leaks secrets
      /\/proc\/\S*\/environ/,     // any process environ
      /^\s*env\s*$/,              // bare 'env' dumps all secrets
      /\benv\s+-/,               // env with flags
      /os\.environ/,              // python environ access
      /\bexport\b.*=.*KEY/i,     // export KEY= patterns
      /\bset\b\s*$/,             // bare 'set' dumps env in bash
      /\bcompgen\b/,             // bash completion can enumerate env
      /\bdeclare\s+-x/,          // declare -x exports all env
      /\/etc\/shadow/,           // password file
      /\/etc\/passwd/,           // user enumeration
      /\bcurl\b.*169\.254/,      // cloud metadata IP
      /\bwget\b.*169\.254/,      // cloud metadata IP via wget
      /\bcurl\b.*metadata/i,     // cloud metadata endpoint probing
      /\biptables\b/,            // firewall manipulation
      /\bnftables\b/,            // firewall manipulation
      /\bnsenter\b/,             // namespace escape
      /\bunshare\b/,             // namespace manipulation
      /\bchroot\b/,              // change root
      /\bchattr\b.*\+i/,         // make files immutable
      /:\(\)\s*\{.*;\s*\}\s*;/,  // fork bomb :() { :|:& }; :
      /\bfork\s*\(/,             // fork() calls
      /while\s+true.*do.*&.*done/, // while true; do cmd & done
      /for\s+.*;\s*do.*&.*done/, // for loop backgrounding
    ];
  }

  _credentialGuardModeValue() {
    const raw = String(this.config?.credentialGuard || this._credentialGuardMode || 'block').toLowerCase();
    return ['block', 'warn', 'off'].includes(raw) ? raw : 'block';
  }

  _packageInstallSecurityMode() {
    const raw = String(this.config?.packageInstallSecurity || this._packageInstallSecurity || 'strict').toLowerCase();
    return ({ block: 'strict', strict: 'strict', warn: 'warn', off: 'off' })[raw] || 'strict';
  }

  isCliLocalTool(name) {
    const normalizedName = name === 'graph'
      ? 'graph_update'
      : name === 'analyze'
        ? 'analyze_media'
        : name;
    return CLI_LOCAL_TOOL_NAMES.has(normalizedName);
  }

  isCliServerTool(name) {
    const normalizedName = name === 'graph'
      ? 'graph_update'
      : name === 'analyze'
        ? 'analyze_media'
        : name;
    return normalizedName === 'request_planner_advice'
      || CLI_SERVER_WORKSPACE_TOOLS.has(normalizedName)
      || CLI_WAKEUP_TOOLS.has(normalizedName);
  }

  /**
   * True when a `view_image` call targets a server-saved attachment under
   * `<workspacePath>/uploads/` (e.g. from Persona Desktop Quick Bar or web
   * upload), so CLI sessions execute it on the server instead of forwarding
   * the path to the user's machine.
   */
  isServerUploadViewImage(name, input = {}) {
    if (name !== 'view_image') return false;
    const raw = String(input?.path || input?.file || input?.filePath || '').trim();
    if (!raw) return false;
    const normalized = raw.replace(/\\/g, '/');
    if (/^[a-zA-Z]:/.test(normalized) || normalized.startsWith('//')) return false;
    const workspace = this.config?.workspacePath || process.cwd();
    const uploadDir = path.resolve(workspace, 'uploads');
    const uploadPrefix = uploadDir + path.sep;
    let candidate = null;
    if (path.isAbsolute(normalized)) {
      const resolved = path.resolve(normalized);
      if (resolved.startsWith(uploadPrefix)) candidate = resolved;
    } else {
      const rel = normalized.replace(/^\.\//, '');
      if (rel.startsWith('uploads/')) {
        const resolved = path.resolve(workspace, rel);
        if (resolved.startsWith(uploadPrefix)) candidate = resolved;
      }
    }
    if (!candidate) return false;
    try {
      if (fs.existsSync(candidate)) {
        const realUploadDir = fs.realpathSync(uploadDir);
        const realCandidate = fs.realpathSync(candidate);
        return realCandidate.startsWith(realUploadDir + path.sep);
      }
    } catch {
      return false;
    }
    return true;
  }

  _resolveGraphSpeaker(opts = {}) {
    const ctx = { ...(this._ctx() || {}), ...(opts || {}) };
    const rawUserId = ctx.userId ?? ctx.userName ?? this._currentUserId ?? null;
    const userId = rawUserId ? String(rawUserId).trim() : null;
    const userRole = String(ctx.userRole ?? ctx.role ?? this._currentUserRole ?? '').trim().toLowerCase();
    const users = userId ? _loadAccounts(this.config) : [];
    const userRecord = userId
      ? (users.find(u => String(u?.username || '').toLowerCase() === userId.toLowerCase()) || null)
      : null;
    const hasIdentity = Boolean(userId || userRole);
    let isOperator = false;
    if (OPERATOR_ROLES.has(userRole)) {
      isOperator = true;
    } else if (userRole === GUEST_ROLE) {
      isOperator = false;
    } else if (userRole === 'cli') {
      isOperator = Boolean(userId) && !isMember(this.config, { userRole, userId });
    } else if (userRecord) {
      isOperator = OPERATOR_ROLES.has(String(userRecord.role || '').toLowerCase());
    } else if (userId && this.config?.webAuthUser && userId === this.config.webAuthUser) {
      isOperator = true;
    }
    return {
      userId,
      username: userId,
      role: userRole,
      userRole,
      userRecord,
      hasIdentity,
      isOperator,
    };
  }

  _canUseServerWorkspaceTools(opts = {}) {
    const ctx = { ...(this._ctx() || {}), ...(opts || {}) };
    const platform = String(ctx.platform ?? this._currentPlatform ?? '').toLowerCase();
    if (platform !== 'cli') return false;
    const speaker = this._resolveGraphSpeaker(ctx);
    if (!speaker.isOperator) return false;
    if (isMember(this.config, { userRole: speaker.userRole || 'cli', userId: speaker.userId })) return false;
    return true;
  }

  _sanitizeCliToolDefinition(tool, projectContext = null) {
    if (!tool || typeof tool !== 'object') return tool;
    const pc = projectContext || {};
    const pcOs = String(pc.os || pc.platform || '').toLowerCase();
    const cwd = String(pc.cwd || '');
    const isWindowsCli = pcOs === 'windows' || /^[A-Za-z]:[\\/]/.test(cwd) || cwd.includes('\\');
    if (tool.name === 'graph_query' && typeof tool.description === 'string') {
      return {
        ...tool,
        description: 'Query project memory or graphs accessible to this user. Omit `graph` to query the current project/session scope. Call `graph_query({ mode: "graphs" })` to discover accessible graphs (your project/user graphs plus global graphs such as "default" and "spore-knowledge-base") and pass `graph: "<slug>"` to query any listed graph explicitly.',
        input_schema: tool.input_schema ? {
          ...tool.input_schema,
          properties: {
            ...tool.input_schema.properties,
            graph: tool.input_schema.properties?.graph ? {
              ...tool.input_schema.properties.graph,
              description: 'Optional graph slug from `mode:"graphs"` (e.g. "spore-knowledge-base", "default", or a user/project graph you can access). Omit for the current project graph.',
            } : undefined,
            project: tool.input_schema.properties?.project ? {
              ...tool.input_schema.properties.project,
              description: 'Legacy alias for `graph`.',
            } : undefined,
          },
        } : tool.input_schema,
      };
    }
    if (tool.name === 'exec') {
      const shell = pc.defaultShell || pc.shell || (isWindowsCli ? 'cmd.exe' : 'sh');
      const flag = pc.shellFlag || (isWindowsCli ? '/C' : '-c');
      const platformGuidance = isWindowsCli
        ? 'Windows Persona Code runs exec through cmd.exe /C by default. Use cmd syntax for cmd commands; quoted arguments are supported. Use `powershell_exec` only when the command itself is PowerShell code, such as PowerShell pipelines, script blocks, object formatting, or multiline PowerShell. If using exec for PowerShell, explicitly invoke `powershell -NoProfile -ExecutionPolicy Bypass -Command "..."` or `pwsh -NoProfile -Command "..."`. Put PowerShell string literals and paths in single quotes inside the -Command string.'
        : 'Persona Code runs exec through sh -c by default. Use POSIX shell syntax unless the project context says otherwise.';
      return {
        ...tool,
        description: `Execute a command on the user's Persona Code machine in the current project. Executor shell: ${shell} ${flag}. ${platformGuidance} ONLY for running scripts, package commands, git, tests, or commands with no dedicated tool. Do NOT use exec for reading files, writing files, or searching file contents; use read_file, read_many_files, write_file, edit_file, grep, or glob instead. Use background=true for commands that may keep running, watch, serve, hang after a failure, or produce long output; then inspect with bg_tail and stop with bg_kill.`,
        input_schema: tool.input_schema ? {
          ...tool.input_schema,
          properties: {
            ...tool.input_schema.properties,
            command: tool.input_schema.properties?.command ? {
              ...tool.input_schema.properties.command,
              description: isWindowsCli
                ? 'Command text parsed by cmd.exe /C. Use cmd syntax for cmd commands; quoted arguments are supported. For PowerShell pipelines/script blocks, use powershell_exec when available or explicitly invoke powershell/pwsh with -NoProfile and -Command or -File.'
                : 'Command text parsed by sh -c. Use POSIX shell syntax by default.',
            } : undefined,
            workdir: tool.input_schema.properties?.workdir ? {
              ...tool.input_schema.properties.workdir,
              description: 'Optional working directory on the user machine. Defaults to the current project CWD.',
            } : undefined,
          },
        } : tool.input_schema,
      };
    }
    if (tool.name === 'read_many_files') {
      return {
        ...tool,
        description: 'Read several small text files from the current Spore Code project on the user machine in one call. Prefer this over many read_file calls for configs, package manifests, tests, or related source files. Use project-relative paths when possible; this is not shell input.',
        input_schema: tool.input_schema ? {
          ...tool.input_schema,
          properties: {
            ...tool.input_schema.properties,
            paths: tool.input_schema.properties?.paths ? {
              ...tool.input_schema.properties.paths,
              description: 'Project-relative paths such as ["package.json", "src/App.tsx"], or absolute paths on the user machine when permitted by scope. These are not shell arguments; do not add shell quoting.',
            } : undefined,
            limit: tool.input_schema.properties?.limit ? {
              ...tool.input_schema.properties.limit,
              description: 'Per-file max line count. Default 400.',
            } : undefined,
            offset: tool.input_schema.properties?.offset ? {
              ...tool.input_schema.properties.offset,
              description: 'Per-file start line, 0-based. Default 0.',
            } : undefined,
          },
        } : tool.input_schema,
      };
    }
    if (tool.name === 'read_file') {
      return {
        ...tool,
        description: 'Read a file from the current Spore Code project on the user machine. PREFERRED over exec+grep/cat/type/sed/head/tail for all file reading. Use project-relative paths when possible; absolute paths on the user machine also work when permitted by scope. Supports offset/limit for large files.',
        input_schema: tool.input_schema ? {
          ...tool.input_schema,
          properties: {
            ...tool.input_schema.properties,
            path: tool.input_schema.properties?.path ? {
              ...tool.input_schema.properties.path,
              description: 'Project-relative path such as src/App.tsx, or an absolute path on the user machine. This is not shell input; do not add shell quoting.',
            } : undefined,
            offset: tool.input_schema.properties?.offset ? {
              ...tool.input_schema.properties.offset,
              description: 'Line number to start reading from (0-based).',
            } : undefined,
            limit: tool.input_schema.properties?.limit ? {
              ...tool.input_schema.properties.limit,
              description: 'Max number of lines to read. Use a narrow range before falling back to shell commands.',
            } : undefined,
          },
        } : tool.input_schema,
      };
    }
    if ((tool.name === 'write_file' || tool.name === 'edit_file') && typeof tool.description === 'string') {
      return {
        ...tool,
        description: tool.description
          .replace(/\s*Source editing is enabled: \/app\/ files are writable and changes persist to the host src\/ directory across restarts\./g, '')
          .replace(/\s*Source editing is enabled: \/app\/ edits persist to the host\./g, '')
          .replace(/\s*Cannot (?:write to|edit) \/app\/ framework files\./g, ''),
      };
    }
    if (tool.name === 'patch_file' && tool.input_schema?.properties?.path?.description) {
      return {
        ...tool,
        input_schema: {
          ...tool.input_schema,
          properties: {
            ...tool.input_schema.properties,
            path: {
              ...tool.input_schema.properties.path,
              description: tool.input_schema.properties.path.description.replace('Repository/workspace', 'Repository or project'),
            },
          },
        },
      };
    }
    return tool;
  }

  _scopedGraphAccess(opts = {}) {
    const env = opts.memoryEnvelope || this._ctx()?.memoryEnvelope || this._currentMemoryEnvelope || null;
    if (!env || env.mode === 'normal-chat') return null;
    const allowed = new Set([
      env.primarySlug,
      env.writeScopes?.defaultSlug,
      ...(Array.isArray(env.readScopes) ? env.readScopes.map(scope => scope?.slug) : []),
    ].filter(Boolean));
    const isDesignProjectSession = env.mode === 'design-project-session' || Boolean(env.designProjectSlug);
    const speaker = this._resolveGraphSpeaker(opts);
    if (!isDesignProjectSession && this._graphRegistry?.list && (speaker.hasIdentity || speaker.isOperator)) {
      const registry = this._graphRegistry;
      const list = registry.list() || [];
      for (const g of list) {
        if (!g?.slug) continue;
        if (_canUserAccessGraphSafe(g, speaker, registry)) {
          allowed.add(g.slug);
        }
      }
    }
    return allowed.size ? { env, allowed, strict: isDesignProjectSession, speaker } : null;
  }

  _sanitizeScopedGraphToolDefinition(tool, opts = {}) {
    if (!tool || tool.name !== 'graph_query') return tool;
    const scope = this._scopedGraphAccess(opts);
    if (!scope) return tool;
    const allowed = [...scope.allowed];
    const defaultSlug = scope.env.writeScopes?.defaultSlug || scope.env.primarySlug || allowed[0] || 'current scoped graph';
    const allowedText = allowed.map(slug => `"${slug}"`).join(', ');
    const input_schema = tool.input_schema ? { ...tool.input_schema, properties: { ...tool.input_schema.properties } } : tool.input_schema;
    if (input_schema?.properties?.graph) {
      input_schema.properties.graph = { ...input_schema.properties.graph, description: `Optional scoped graph slug: ${allowedText}. Omit for "${defaultSlug}".` };
    }
    if (input_schema?.properties?.project) {
      input_schema.properties.project = { ...input_schema.properties.project, description: `Legacy alias for graph. Allowed scoped graph slugs: ${allowedText}.` };
    }
    return {
      ...tool,
      description: `Query this scoped session's graph memory. Omit graph/project for "${defaultSlug}". Explicit graph/project selectors are limited to: ${allowedText}.`,
      input_schema,
    };
  }

  /**
   * Reap dead PIDs from the tracker and return the count of still-alive processes.
   */
  _reapProcesses() {
    for (const pid of this._trackedPids) {
      try {
        process.kill(pid, 0); // signal 0 = existence check, doesn't kill
      } catch {
        this._trackedPids.delete(pid);
      }
    }
    return this._trackedPids.size;
  }

  /**
   * Track a child process PID. Returns false if the process cap is exceeded.
   */
  _trackProcess(pid) {
    const alive = this._reapProcesses();
    if (alive >= this._maxChildProcesses) {
      this.log.error(`[proc-guard] Process cap reached (${alive}/${this._maxChildProcesses}) — refusing to spawn pid ${pid}`);
      try { process.kill(pid, 'SIGKILL'); } catch (e) { this.log.warn('[tools] process.kill failed: ' + e.message); }
      return false;
    }
    this._trackedPids.add(pid);
    return true;
  }

  /**
   * Kill all tracked child processes (cleanup on shutdown or emergency).
   */
  _killAllTracked() {
    for (const pid of this._trackedPids) {
      try { process.kill(pid, 'SIGTERM'); } catch (e) { this.log.warn('[tools] process.kill failed: ' + e.message); }
    }
    setTimeout(() => {
      for (const pid of this._trackedPids) {
        try { process.kill(pid, 'SIGKILL'); } catch (e) { this.log.warn('[tools] process.kill failed: ' + e.message); }
      }
      this._trackedPids.clear();
    }, 3000);
  }

  _currentConversationTarget() {
    // Prefer AsyncLocalStorage (per-session, race-safe) over the
    // singleton legacy globals so concurrent sessions don't cross-route
    // each other's messages.
    const ctx = this._ctx?.() || {};
    const channelId = ctx.channelId ?? this._currentChannelId;
    if (!channelId) return null;
    const raw = String(channelId);
    if (/^[a-z]+:/i.test(raw)) return raw;
    const platform = String(ctx.platform ?? this._currentPlatform ?? '').toLowerCase();
    if (!platform) return raw;
    return `${platform}:${raw}`;
  }

  _resolveMessageTargetInput(input = {}) {
    return input.target || input.channelId || this._currentConversationTarget() || null;
  }

  _resolveMessageTargetMeta(input = {}) {
    const target = this._resolveMessageTargetInput(input);
    const ctx = this._ctx?.() || {};
    let platform = String(input.platform || ctx.platform || this._currentPlatform || '').toLowerCase();
    if (this.platformManager) {
      const parsed = this.platformManager.parseTarget({ target, platform });
      return { target, platform: parsed.platform, id: parsed.id };
    }
    const match = /^([^:]+):(.+)$/.exec(String(target || ''));
    if (match) {
      platform = match[1].toLowerCase() === 'tg' ? 'telegram' : match[1].toLowerCase();
      return { target, platform, id: match[2] };
    }
    return { target, platform, id: target };
  }

  _plannerAdviceToolAvailability(ctx = {}) {
    const platform = String(ctx.platform || '').toLowerCase();
    const trigger = String(ctx.trigger || '').toLowerCase();
    const backgroundTriggers = new Set(['worker', 'maintenance', 'background', 'model-test', 'lull', 'proactive']);
    if (backgroundTriggers.has(trigger)) {
      return { ok: false, reason: 'background_trigger' };
    }

    if (platform === 'cli') {
      return ctx.projectContext
        ? { ok: true, reason: 'spore_code' }
        : { ok: false, reason: 'cli_requires_project_context' };
    }

    const userFacingPlatforms = new Set(['web', 'telegram', 'discord', 'slack', 'chatroom', 'voice']);
    if (platform && !userFacingPlatforms.has(platform)) {
      return { ok: false, reason: `unsupported_platform:${platform}` };
    }

    const directTriggers = new Set(['dm', 'mention', 'reply', 'chat', 'manual']);
    if (trigger && !directTriggers.has(trigger)) {
      return { ok: false, reason: `non_direct_trigger:${trigger}` };
    }

    // Legacy web callers may not always set platform/trigger. Keep the tool
    // available there unless a known non-user-facing trigger ruled it out.
    return { ok: true, reason: platform || 'legacy_user_session' };
  }

  /**
   * Get tool definitions for the Anthropic API.
   *
   * When the active session is Spore Code (platform='cli'), the catalog is
   * filtered through TOOLS_EXCLUDED_FROM_CLI so the model only sees tools
   * it can actually use on the user's machine + via SPORE. Significantly
   * shrinks the prompt and stops the agent from reaching for things like
   * web_serve (refused locally) or spore_* (multi-agent mesh).
   *
   * Platform resolution order (most → least specific):
   *   1. explicit `opts.platform` arg — caller knows the session
   *   2. AsyncLocalStorage `_execContext.getStore().platform` — when called
   *      from inside an executeTool() wrap
   *   3. `this._currentPlatform` — legacy global, best-effort fallback that
   *      can race when concurrent sessions of different platforms run
   *      together (e.g. web + cli at once). DO NOT rely on this fallback
   *      for new code; the explicit-arg or AsyncLocalStorage paths are
   *      session-safe.
  */
  /** The tools to offer in a turn: a user who is not the operator is not even shown what they may not use. */
  toolDefinitionsForRole(defs, role, who = {}) {
    const speaker = { ...who, userRole: role };
    if (!isMember(this.config, speaker)) return defs;
    // From Spore Code / Desktop the file and shell tools run on the user's own
    // computer, which is theirs to use. Whatever runs on this server stays limited.
    const own = new Set();
    if (String(who.platform || '').toLowerCase() === 'cli') {
      for (const n of CLI_LOCAL_TOOL_NAMES) own.add(n);
      for (const n of (Array.isArray(who.clientTools) ? who.clientTools : [])) own.add(n);
    }
    return (defs || []).filter(d => own.has(d?.name) || guestToolAllowed(this.config, d?.name));
  }

  isMemberSpeaker(who) { return isMember(this.config, who); }

  getToolDefinitions(opts = {}) {
    const platform = opts.platform
      || _execContext.getStore()?.platform
      || this._currentPlatform;
    const projectContext = opts.projectContext
      || _execContext.getStore()?.projectContext
      || this._currentProjectContext
      || null;
    const toolCtx = {
      ...opts,
      platform,
      projectContext,
      clientTools: opts.clientTools || projectContext?.localTools || null,
    };
    const all = [
      {
        name: 'exec',
        description: 'Execute a shell command. ONLY for running scripts, installing packages, git, or commands with no dedicated tool. Do NOT use exec for reading files (use read_file), writing files (use write_file), or searching file contents (use read_file). Package installs are security-vetted; if vetting blocks an install, treat it as a hard stop and ask the user for a safe alternative instead of bypassing it. Use background=true for commands that may keep running, watch, serve, hang after a failure, or produce long output; then inspect with bg_tail and stop with bg_kill.',
        input_schema: {
          type: 'object',
          properties: {
            command: {
              type: 'string',
              description: 'The shell command to execute',
            },
            workdir: {
              type: 'string',
              description: 'Working directory (defaults to /home/ubuntu)',
            },
            timeout: {
              type: 'number',
              description: harnessProfile.isLean(this.config)
                ? 'Foreground timeout in milliseconds, yours to choose per command (default 120000, max 3600000).'
                : 'Foreground timeout in milliseconds (default 30000). Long-running commands should use background=true instead of a huge timeout.',
            },
            background: {
              type: 'boolean',
              description: 'Run as a managed background process and return a process id plus early output. Use bg_tail to inspect and bg_kill to stop it.',
            },
            maxOutputBytes: {
              type: 'number',
              description: 'Maximum output bytes to return for foreground execution. Background output is tailed with bg_tail.',
            },
          },
          required: ['command'],
        },
      },
      {
        name: 'message_send',
        description: 'Send a message through an installed chat channel plugin. If `target`/`channelId` is omitted, the current conversation is used when its platform supports routed messages. For cross-chat sends, use `target` like `discord:123`, `telegram:456`, or `slack:C123`. For backward compatibility, `channelId` also works.',
        input_schema: {
          type: 'object',
          properties: {
            target: {
              type: 'string',
              description: 'Platform target, e.g. discord:1234567890, telegram:-100123456, slack:C123456',
            },
            channelId: {
              type: 'string',
              description: 'Legacy target field; treated the same as `target`',
            },
            content: {
              type: 'string',
              description: 'Message content to send (can be empty string if only sending a file)',
            },
            filePath: {
              type: 'string',
              description: 'Absolute path to a file to attach (e.g. /app/starburst.mp4)',
            },
          },
          required: [],
        },
      },
      {
        name: 'message_react',
        description: 'React to a message with an emoji when supported by the installed target channel plugin. If `target`/`channelId` is omitted, the current conversation is used.',
        input_schema: {
          type: 'object',
          properties: {
            target: { type: 'string', description: 'Platform target, e.g. discord:1234567890, telegram:-100123456, slack:C123456' },
            channelId: { type: 'string', description: 'Legacy target field; treated the same as `target`' },
            messageId: { type: 'string', description: 'Platform message ID to react to' },
            emoji: { type: 'string', description: 'Emoji to react with (Unicode emoji like 👍 or custom emoji name)' },
          },
          required: ['messageId', 'emoji'],
        },
      },
      {
        name: 'message_edit',
        description: 'Edit a message you previously sent when supported by the installed target channel plugin. If `target`/`channelId` is omitted, the current conversation is used.',
        input_schema: {
          type: 'object',
          properties: {
            target: { type: 'string', description: 'Platform target, e.g. discord:1234567890, telegram:-100123456, slack:C123456' },
            channelId: { type: 'string', description: 'Legacy target field; treated the same as `target`' },
            messageId: { type: 'string', description: 'Message ID to edit' },
            content: { type: 'string', description: 'New message content' },
          },
          required: ['messageId', 'content'],
        },
      },
      {
        name: 'memory_history',
        description: 'Inspect the journal of changes to your knowledge graph: every fact, aspect, node and edge that was added, changed or deleted, with its before and after values, when, and which writer made the change (learner = extracted from a conversation, spore-tool = you via graph_update, note_discovery, janitor, rollback). Use it to find where a wrong fact came from before correcting it, and to get the mutation id that memory_rollback needs. Newest first.',
        input_schema: {
          type: 'object',
          properties: {
            nodeId: { type: 'string', description: 'Only changes to this node.' },
            text: { type: 'string', description: 'Only changes whose before or after value contains this text.' },
            table: { type: 'string', enum: ['attributes', 'aspects', 'nodes', 'edges'], description: 'attributes = facts (the usual choice).' },
            op: { type: 'string', enum: ['insert', 'update', 'delete'] },
            since: { type: 'string', description: 'ISO date or datetime.' },
            until: { type: 'string', description: 'ISO date or datetime.' },
            limit: { type: 'number', description: 'Maximum entries (default 20, max 200).' },
            project: { type: 'string', description: 'Graph slug to inspect. Omit for the graph this conversation writes to.' },
          },
        },
      },
      {
        name: 'memory_doctor',
        description: 'Run a read-only audit of your knowledge graph and report what needs attention: entities split across duplicate nodes, facts stored twice, rows orphaned by a deletion, empty nodes, facts with no recorded writer, claims stored as unverified, and whether the mutation journal is installed. It changes nothing. Use it when asked how healthy your memory is, or before a cleanup.',
        input_schema: {
          type: 'object',
          properties: {
            examples: { type: 'number', description: 'Examples to list per finding (default 5, max 25).' },
            project: { type: 'string', description: 'Graph slug to audit. Omit for the graph this conversation writes to.' },
          },
        },
      },
      {
        name: 'memory_rollback',
        description: 'Undo one knowledge-graph change by its mutation id from memory_history: a wrongly added fact is removed, a wrong edit gets its previous value back, a wrong deletion is restored. It is refused if the row has changed since that mutation, so undo the newest change first. Give a concrete reason; it is stored in the journal. Prefer this over editing the graph by hand when a fact turns out to be wrong, because it restores the exact earlier state and leaves a record.',
        input_schema: {
          type: 'object',
          properties: {
            id: { type: 'number', description: 'Mutation id from memory_history.' },
            reason: { type: 'string', description: 'Why this change is being undone.' },
            project: { type: 'string', description: 'Graph slug, if the mutation is in a graph other than the one this conversation writes to.' },
          },
          required: ['id', 'reason'],
        },
      },
      {
        name: 'conversation_search',
        description: 'Search the verbatim history of this conversation, including messages that were compacted out of your working context. Use it for exact wording, what was decided, who said what, and to check a claim against what was actually said. Every word in `query` must appear in a message. Results are plain text excerpts, newest first, with the message time. By default only the current conversation is searched; scope:"all" searches every conversation and is limited to the operator.',
        input_schema: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Words that must all appear in the message, e.g. "home assistant version".' },
            role: { type: 'string', enum: ['user', 'assistant'], description: 'Only messages from the user, or only your own replies.' },
            limit: { type: 'number', description: 'Maximum results (default 10, max 50).' },
            since: { type: 'string', description: 'Only messages at or after this time, "YYYY-MM-DD" or "YYYY-MM-DD HH:MM:SS" (UTC).' },
            until: { type: 'string', description: 'Only messages at or before this time (UTC).' },
            include_tools: { type: 'boolean', description: 'Also search tool calls and tool output (default false).' },
            scope: { type: 'string', enum: ['conversation', 'all'], description: 'conversation (default) = this conversation only; all = every conversation, operator only.' },
          },
          required: ['query'],
        },
      },
      {
        name: 'message_read',
        description: 'Read recent messages from a chat target when the installed channel plugin supports history. If `target`/`channelId` is omitted, the current conversation is used.',
        input_schema: {
          type: 'object',
          properties: {
            target: {
              type: 'string',
              description: 'Platform target, e.g. discord:1234567890, telegram:-100123456, slack:C123456',
            },
            channelId: {
              type: 'string',
              description: 'Legacy target field; treated the same as `target`',
            },
            limit: {
              type: 'number',
              description: 'Number of messages to read (default 10, max 50)',
            },
          },
          required: [],
        },
      },
      {
        name: 'graph_query',
        description: 'Query the knowledge graph. Default behavior (no `mode`): get a node by ID (use `nodeId` — preferred when you already know the id/label), search by content (use `query` — for fuzzy/topic lookup), list by type (use `type`), or overview the current graph when the input is empty / `query:"*"`. When `query` exactly matches a node\'s id/label/alias, the response is the matching node only; otherwise it\'s a hybrid (vector + keyword) search returning up to 10 hits.\n\n' +
          'Advanced modes for navigating graph structure:\n' +
          '- `mode:"graphs"` — list available graph scopes from the registry, including the protected General Knowledge Base slug. Use this instead of shelling out to /data/graphs or reading registry files.\n' +
          '- `mode:"overview"` — summarize a graph and return a paginated node listing. Use `limit` and `offset` to page through nodes without repeated searches.\n' +
          '- `mode:"neighbors"` — list 1-hop neighbors of a node with relation type, weight, and confidence. Optional `relation_filter` narrows by relation. Use to explore who/what a node connects to.\n' +
          '- `mode:"walk"` — depth-bounded BFS from a seed node (or top hits of `query`). Returns a token-budgeted text rendering of the subgraph (nodes + edges with labels/relations/confidence). Use when you need structural context around a topic without dumping the whole graph.\n' +
          '- `mode:"path"` — shortest path between two nodes (`source_id` → `target_id`). Returns the chain of edges with relation labels. Use to answer "how is X connected to Y" questions structurally instead of guessing.\n' +
          '- `mode:"community"` — list all nodes in a community group (Louvain-clustered by the maintainer). Pass `group_id` (integer). Use to enumerate everything the graph thinks belongs together with a topic.\n' +
          '- `mode:"hyperedges"` — list n-ary relationships touching a node. Pass `nodeId`. Use when you suspect group facts ("the kickoff meeting") are stored as hyperedges rather than star-shaped binary edges.\n\n' +
          'Use `graph:"spore-knowledge-base"` to query the separate protected General Knowledge Base. For shared/stored graph skills or distilled skills, use `graph:"spore-knowledge-base"` with `type:"skill"` or a `query:"skill"` search and answer from that graph result, not from only the local graph or file-backed skill catalog. `project` is still accepted as a legacy alias for `graph`.',
        input_schema: {
          type: 'object',
          properties: {
            mode: {
              type: 'string',
              enum: ['graphs', 'overview', 'neighbors', 'walk', 'path', 'community', 'hyperedges'],
              description: 'Optional traversal mode. Omit for default search/lookup behavior.',
            },
            query: {
              type: 'string',
              description: 'Search query — matches against node labels, descriptions, IDs, and aliases. Also seeds `mode:"walk"` when no nodeId is given.',
            },
            nodeId: {
              type: 'string',
              description: 'Get a specific node by exact ID. Used by default mode and as the seed for `mode:"neighbors"` and `mode:"walk"`.',
            },
            type: {
              type: 'string',
              description: 'Filter by node type (person, channel, rule, concept, project, etc.)',
            },
            relation_filter: {
              type: 'string',
              description: '(mode:"neighbors") Narrow to edges with this relation type (e.g. "knows", "depends_on").',
            },
            depth: {
              type: 'integer',
              description: '(mode:"walk") BFS depth, 1–4. Default 2.',
            },
            token_budget: {
              type: 'integer',
              description: '(mode:"walk") Approximate cap on rendered output, in tokens. Default 2000.',
            },
            source_id: {
              type: 'string',
              description: '(mode:"path") Source node ID. Required.',
            },
            target_id: {
              type: 'string',
              description: '(mode:"path") Target node ID. Required.',
            },
            max_hops: {
              type: 'integer',
              description: '(mode:"path") Maximum path length to consider. Default 8.',
            },
            group_id: {
              type: 'integer',
              description: '(mode:"community") Community group ID. Use the integer from a previous overview/community result.',
            },
            graph: {
              type: 'string',
              description: 'Graph slug to query. Use "spore-knowledge-base" for the protected General Knowledge Base. Preferred over legacy `project`.',
            },
            project: {
              type: 'string',
              description: 'Legacy alias for `graph`. Kept for older prompts and shared project graph calls.',
            },
            limit: {
              type: 'integer',
              description: '(mode:"overview") Page size for listed nodes. Default 20, max 100.',
            },
            offset: {
              type: 'integer',
              description: '(mode:"overview") Node-list offset for pagination. Default 0.',
            },
          },
        },
      },
      {
        name: 'query_about',
        description: 'Ask a natural language question about any entity in your knowledge graph and get a synthesized, reasoned answer. Uses all stored facts, relationships, derived conclusions, reflections, and episodes to produce a comprehensive response. Use this when you need deep insight about a person, project, or concept — especially for questions like "What does X care about?", "What\'s the relationship between X and Y?", or "What patterns do you notice about X?".',
        input_schema: {
          type: 'object',
          properties: {
            entity: {
              type: 'string',
              description: 'Entity name or ID to reason about (e.g. "kyle", "spore-project")',
            },
            question: {
              type: 'string',
              description: 'Natural language question about the entity (e.g. "What are their main interests?", "How has their mood changed recently?")',
            },
            project: {
              type: 'string',
              description: 'Graph/project slug to reason against. Omit to use this session\'s scoped graph or the active graph.',
            },
          },
          required: ['question'],
        },
      },
      {
        name: 'graph_update',
        description: 'Update or create a node in the knowledge graph. Can also add aspects (facets) with attributes (facts) and edges (relationships). Use to persist learned information. IMPORTANT: Always use graph_query first to check if a node already exists before creating a new one — duplicate nodes fragment knowledge.\n\n' +
          '**Use `temp: true` aggressively for task-scoped scratch nodes** — error logs, crawl dumps, debug traces, intermediate batch outputs, diagnostic captures, one-off project scaffolds, anything you\'d want to reference for the next 10 minutes but never again. The graph auto-cleans them after 48h of inactivity. This is CHEAP — don\'t hoard everything in the permanent graph out of fear of losing it. A graph packed with stale "crawl-run-3-errors" nodes is worse than one that forgot them.\n\n' +
          'Concrete cases where temp: true is correct:\n' +
          '- Logging errors/failures from a single task run → `temp: true`\n' +
          '- Capturing a batch of crawled URLs/items that you\'ll process once → `temp: true`\n' +
          '- Recording a temporary port-forward, tunnel config, or session token → `temp: true`\n' +
          '- Holding intermediate data between tool calls during one task → `temp: true`\n' +
          '- Scratch todo lists / working outlines you\'ll throw away once done → `temp: true`\n\n' +
          'Pass `temp: false` to promote a previously-temp node you now want to keep. Omit `temp` to leave lifetime unchanged.' +
          (this.config.personalityEditable ? '' : ' Note: personality aspects (identity, voice, rules) on your own node are read-only.'),
        input_schema: {
          type: 'object',
          properties: {
            nodeId: { type: 'string', description: 'Node ID (lowercase, hyphenated)' },
            label: { type: 'string', description: 'Human-readable label. Required when creating a new node; omit when updating an existing one.' },
            type: { type: 'string', description: 'Node type (person, concept, project, etc.). Required when creating a new node; omit when updating an existing one.' },
            description: { type: 'string', description: 'Node description text' },
            temp: { type: 'boolean', description: 'true = ephemeral scratch node (auto-purges after ~48h); false = explicitly promote to durable; omitted = new learned nodes start as lifecycle candidates until maintenance promotes them.' },
            aspects: {
              type: 'array',
              description: 'Aspects (facets) to add to the node',
              items: {
                type: 'object',
                properties: {
                  name: { type: 'string', description: 'Aspect name (e.g. preferences, skills)' },
                  attributes: { type: 'array', items: { type: 'string' }, description: 'Facts within this aspect' },
                  importance: { type: 'number', description: '1-10 importance' },
                },
                required: ['name'],
              },
            },
            edges: {
              type: 'array',
              description: 'Relationships to other nodes',
              items: {
                type: 'object',
                properties: {
                  target: { type: 'string', description: 'Target node ID' },
                  type: { type: 'string', description: 'Relationship type (knows, uses, created, etc.)' },
                  confidence: { type: 'string', enum: ['extracted', 'inferred', 'ambiguous'], description: 'Optional. extracted = directly stated; inferred = reasonable deduction; ambiguous = uncertain (default: extracted).' },
                },
                required: ['target', 'type'],
              },
            },
            hyperedges: {
              type: 'array',
              description: 'N-ary relationships among 3+ nodes (group meetings, multi-party agreements, shared events). Each hyperedge has a type, optional label, and a list of member node IDs with optional roles. Prefer this over a star of binary edges when the relationship is genuinely group-shaped.',
              items: {
                type: 'object',
                properties: {
                  type: { type: 'string', description: 'Hyperedge type (attended, collaborated_on, shared_concept, agreed_to, etc.)' },
                  label: { type: 'string', description: 'Human-readable label (e.g. "2026 kickoff", "Q3 OKR review")' },
                  confidence: { type: 'string', enum: ['extracted', 'inferred', 'ambiguous'] },
                  members: {
                    type: 'array',
                    description: 'Node IDs participating in the hyperedge. At least 2; 3+ is the typical case.',
                    items: {
                      type: 'object',
                      properties: {
                        node_id: { type: 'string' },
                        role: { type: 'string', description: 'Optional role (organizer, participant, parent, child, etc.)' },
                      },
                      required: ['node_id'],
                    },
                  },
                },
                required: ['type', 'members'],
              },
            },
            project: {
              type: 'string',
              description: 'Shared project slug to write to (e.g. "research-alpha"). Omit for local graph.',
            },
          },
          required: ['nodeId'],
        },
      },
      // note_discovery moved to plugins/spore-code/ in phase 2.3c-2.
      {
        name: 'graph_diff',
        description: 'Compare two graph snapshots and return what changed (added/removed nodes, added/removed edges). Useful for "what did I learn this week" digests, audit trails, and answering "what changed since the last session" without scanning every episode. Inputs are backup file shorthands or filenames; outputs are structured.',
        input_schema: {
          type: 'object',
          properties: {
            from: {
              type: 'string',
              description: 'Older snapshot. Shorthands: "latest" (most recent backup), "yesterday" (oldest backup within ~24h), "first" (oldest). Or pass a literal backup filename returned by listBackups().',
            },
            to: {
              type: 'string',
              description: 'Newer snapshot, same shorthands as `from`, plus "current" to diff against the live graph (default).',
            },
          },
          required: ['from'],
        },
      },
      {
        name: 'graph_delete',
        description: 'Delete a node, aspect, attribute, or edge from the knowledge graph. The deletion is reflected in real-time on the graph viewer.',
        input_schema: {
          type: 'object',
          properties: {
            nodeId: { type: 'string', description: 'Delete an entire node and its aspects/attributes/edges' },
            aspectId: { type: 'number', description: 'Delete a specific aspect by ID (and its attributes)' },
            attributeId: { type: 'number', description: 'Delete a specific attribute by ID' },
            edge: {
              type: 'object',
              description: 'Delete an edge',
              properties: {
                source: { type: 'string' },
                target: { type: 'string' },
                type: { type: 'string' },
              },
            },
            project: {
              type: 'string',
              description: 'Shared project slug to delete from (e.g. "research-alpha"). Omit for local graph.',
            },
          },
        },
      },
      {
        name: 'delegate_task',
        description: 'Start a background sub-agent to perform a task asynchronously. Returns a taskId immediately. IMPORTANT: The result will be delivered to this channel AUTOMATICALLY when the task finishes — you do NOT need to call task_status or wait. Reply to the user with a brief acknowledgment and END YOUR TURN. You remain free to handle other messages while the task runs. The sub-agent has full file/web/graph access by default; pass persona to scope it to a focused role. Users can redirect a running task with task_update, check progress with task_status, or stop it with task_cancel. Write the brief for someone who has seen none of this conversation: the task, the steps (plan), how to tell it is done (done_when) and the files in scope. The worker ends with PASS or FAIL against each done_when item, and you are told the outcome as graded from that. To run several tasks in parallel and get ONE combined result, give them the same join name. In a Persona Code session the worker\'s file and shell tools run on the user\'s machine through their client, with the same approval prompts as yours.',
        input_schema: {
          type: 'object',
          properties: {
            task: { type: 'string', description: 'Clear description of the task to delegate' },
            context: { type: 'string', description: 'Any context the sub-agent needs' },
            plan: { type: 'array', items: { type: 'string' }, description: 'Ordered steps you want followed. Give one whenever the worker will change files or state.' },
            done_when: { type: 'array', items: { type: 'string' }, description: 'Checkable conditions for done, e.g. "node --test test/*.test.js exits 0" or "docs/api.md exists and lists every route". The worker reports PASS or FAIL with evidence for each.' },
            files: { type: 'array', items: { type: 'string' }, description: 'Files or folders in scope.' },
            join: { type: 'string', description: 'Group name. Tasks you start with the same join name come back together as one combined result once all of them have ended, not one by one.' },
            persona: { type: 'string', enum: ['researcher', 'verifier'], description: 'Optional focused role. "researcher" = web_search + web_fetch only, returns a structured findings summary with citations. "verifier" = read-only adversarial verification worker (fresh context, inspection/probe tools only, cannot write/edit/delete files) focused on breaking or reproducing defects in a diff or live output. Omit for general-purpose sub-agents with full tool access.' },
            verify_cmd: { type: 'string', description: 'Optional shell command run independently by the runtime itself after the worker finishes (e.g. "node --test tests/foo.test.js"). If it exits non-zero, the runtime feeds the failure back to the worker for up to 2 local Fix rounds; if it still fails, the task is graded degraded regardless of prose claims.' },
            verify_cwd: { type: 'string', description: 'Optional working directory for verify_cmd (defaults to workspacePath or project cwd).' },
            model: { type: 'string', description: 'Model override (defaults to subagentModel or main model)' },
            timeoutSeconds: { type: 'number', description: 'Timeout in seconds (default from effort level, max 7200)' },
            maxIterations: { type: 'number', description: 'Max iterations/tool-call rounds (default 100, max 200). Increase for complex multi-step tasks.' },
            tools: { type: 'boolean', description: 'Give subagent access to tools (default true)' },
          },
          required: ['task'],
        },
      },
      {
        name: 'task_status',
        description: 'Quick non-blocking check on a background task. ONLY use this if the user explicitly asks "where are we on that task?" or similar. **DO NOT POLL.** Task results are delivered AUTOMATICALLY as a new user message when complete (via task_complete trigger). If you have delegated tasks running and no other work, END YOUR TURN — do not call task_status + sleep in a loop. This tool exists solely to answer the operator\'s direct "how\'s it going" questions.',
        input_schema: {
          type: 'object',
          properties: {
            taskId: { type: 'string', description: 'Task ID returned by delegate_task' },
          },
          required: ['taskId'],
        },
      },
      {
        name: 'task_cancel',
        description: 'Cancel a running background task. Use when the user asks to stop/cancel/abort a task.',
        input_schema: {
          type: 'object',
          properties: {
            taskId: { type: 'string', description: 'Task ID to cancel' },
          },
          required: ['taskId'],
        },
      },
      {
        name: 'task_update',
        description: 'Send new instructions to a running background task. The sub-agent will see the message on its next iteration and adjust accordingly. Use when the user wants to change direction, add requirements, or give feedback mid-task.',
        input_schema: {
          type: 'object',
          properties: {
            taskId: { type: 'string', description: 'Task ID to update' },
            message: { type: 'string', description: 'New instructions or feedback for the sub-agent' },
          },
          required: ['taskId', 'message'],
        },
      },
      {
        name: 'schedule_wakeup',
        description: 'Defer a follow-up by asking the harness to re-enter this session with your chosen prompt after N seconds. Use when you need to check back on something after a known wait (a deploy finishing, a SLURM job starting, a rate-limit resetting). Releases this session immediately — do NOT loop with `sleep`. Schedule at most one wakeup per task; duplicate pending wakeups are suppressed. For polling, tell the next turn to reply exactly NO_REPLY when there is nothing user-visible to report. Minimum 60s, maximum 3600s.',
        input_schema: {
          type: 'object',
          properties: {
            delaySeconds: { type: 'integer', minimum: 60, maximum: 3600, description: 'Seconds from now to fire' },
            prompt: { type: 'string', description: 'What next-turn-you should see as the user message when it wakes' },
            reason: { type: 'string', description: 'Short label for logs and list display' },
          },
          required: ['delaySeconds', 'prompt'],
        },
      },
      {
        name: 'list_wakeups',
        description: 'List pending wakeups for this session.',
        input_schema: { type: 'object', properties: {} },
      },
      {
        name: 'cancel_wakeup',
        description: 'Cancel a pending wakeup by id.',
        input_schema: {
          type: 'object',
          properties: { wakeupId: { type: 'integer' } },
          required: ['wakeupId'],
        },
      },
      {
        name: 'task_create',
        description: 'Create a persistent task in the shared task list. Use for work that spans more than one back-and-forth, especially multi-step plans where you want to track progress across sessions. Tasks persist across restarts; the operator can come back later and you still know where you left off. Use blockedBy to express dependencies.',
        input_schema: {
          type: 'object',
          properties: {
            subject: { type: 'string', description: 'Short title (1 line)' },
            title: { type: 'string', description: 'Alias for subject. Prefer subject when possible.' },
            description: { type: 'string', description: 'Full details of what needs doing' },
            blockedBy: { type: 'array', items: { type: 'string' }, description: 'Task ids that must be done first' },
            priority: { type: 'integer', description: '1 (urgent) to 5 (someday); default 3' },
            id: { type: 'string', description: 'Optional explicit id (slug). Auto-generated if omitted.' },
          },
        },
      },
      {
        name: 'task_progress',
        description: 'Update a task in the persistent list: change status, record result, add a progress note, adjust blocked_by or priority. Use as you finish each step. For blocked/error states, include reason and evidence when a failure is pre-existing or unrelated.',
        input_schema: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            status: { type: 'string', enum: ['pending', 'in_progress', 'done', 'blocked', 'cancelled', 'error'] },
            result: { type: 'string', description: 'Final result / summary when marking done' },
            note: { type: 'string', description: 'Appends a comment to the task timeline' },
            reason: { type: 'string', description: 'Short status reason, e.g. pre_existing_failure, unrelated_failure, external_blocker.' },
            evidence: { type: 'string', description: 'Concrete command/output/file evidence supporting a blocked/error or pre-existing failure classification.' },
            blockedBy: { type: 'array', items: { type: 'string' } },
            priority: { type: 'integer' },
          },
          required: ['id'],
        },
      },
      {
        name: 'task_list',
        description: 'List tasks with optional status filter. sessionScope: "session" (this session only, default), "owned" (any task you own), "all" (creator only).',
        input_schema: {
          type: 'object',
          properties: {
            status: { type: 'string', description: 'Filter by status, or omit for "not done and not cancelled"' },
            sessionScope: { type: 'string', enum: ['session', 'owned', 'all'] },
            limit: { type: 'integer', description: 'Max rows (default 50)' },
          },
        },
      },
      {
        name: 'task_get',
        description: 'Read a single task with all its comments.',
        input_schema: {
          type: 'object',
          properties: { id: { type: 'string' } },
          required: ['id'],
        },
      },
      {
        name: 'log_watch',
        description: 'Monitor a log file or command output and inject matching lines into this session as they arrive. Use when you need to watch a running job (training loss, deploy log, job startup). Matching lines arrive as interjections mid-turn. Burst-coalesced to avoid noise. Prefer this over calling `remote_tail` repeatedly — it is continuous.',
        input_schema: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Local absolute path, or ssh://host/absolute/path' },
            match: { type: 'string', description: 'Regex (ripgrep -E syntax). Keep it tight — matches become interjections.' },
            tag: { type: 'string', description: 'Short label shown in injected messages' },
            maxMatches: { type: 'integer', description: 'Auto-stop after N matches (default 200)' },
            idleKillMs: { type: 'integer', description: 'Kill if no matches in this long (default 300000)' },
            timeoutMs: { type: 'integer', description: 'Hard kill after this (default 3600000)' },
          },
          required: ['path', 'match'],
        },
      },
      {
        name: 'log_watch_list',
        description: 'List active log watches for this session.',
        input_schema: { type: 'object', properties: {} },
      },
      {
        name: 'log_watch_stop',
        description: 'Stop a specific log watch by id.',
        input_schema: {
          type: 'object',
          properties: { watchId: { type: 'string' } },
          required: ['watchId'],
        },
      },
      {
        name: 'ask_user',
        description: 'Pause and ask the operator one structured question. Supports `type:"single"` for one option, `type:"multi"` for multiple options, and `type:"open"` for short free-text input. Use only when you genuinely need a blocking answer you cannot infer from context. Prefer normal chat for broad interviews, non-blocking questions, or anything that does not need a modal.',
        input_schema: {
          type: 'object',
          properties: {
            question: { type: 'string', description: 'The concise question shown to the operator.' },
            type: {
              type: 'string',
              enum: ['single', 'multi', 'open'],
              description: 'single = choose one option; multi = choose one or more options; open = short free-text answer. If omitted, options imply single, otherwise open.',
            },
            options: {
              type: 'array',
              description: 'Required for single/multi questions. Omit for open questions.',
              items: {
                type: 'object',
                properties: {
                  label: { type: 'string', description: 'Short button text (1-5 words)' },
                  description: { type: 'string', description: 'Explanation of what choosing this means' },
                },
                required: ['label'],
              },
              minItems: 2,
              maxItems: 5,
            },
            timeoutMs: { type: 'integer', description: 'Give up after this long (default 300000 / 5 min)' },
          },
          required: ['question'],
        },
      },
      {
        name: 'web_search',
        description: `Search the web for real-time information. IMPORTANT: Today is ${new Date().toISOString().slice(0, 10)} (year ${new Date().getFullYear()}). Your training data may be outdated — ALWAYS use web_search for questions about current events, recent releases, benchmarks, pricing, model comparisons, or anything where recency matters. Include the current year (${new Date().getFullYear()}) in queries when searching for recent information. Do NOT rely on pre-trained knowledge for factual claims about technology, products, or events from the past 12 months.`,
        input_schema: {
          type: 'object',
          properties: {
            query: { type: 'string', description: `Search query. Include the year ${new Date().getFullYear()} when searching for recent/current information.` },
            count: { type: 'number', description: 'Number of results (default 5, max 20)' },
          },
          required: ['query'],
        },
      },
      {
        name: 'web_fetch',
        description: 'Fetch a URL and extract its text content. Returns the page title and readable text. Use to read articles, documentation, web pages, or API responses. Prefer fetching primary sources (official docs, research papers, release blogs) over secondary summaries. For API calls requiring authentication, use the `credential` parameter with the vault key name (e.g. "REPLICATE_API_TOKEN") — the server supplies the key. Standalone vault: creator/admin only, injects each credential\'s configured auth header/scheme (default Authorization: Bearer) at its bound HTTPS origin (or any public HTTPS origin if blank), no redirects, and supports workspace-contained `bodyFile`, `fileFields`, and `saveTo` for uploads and binary downloads.',
        input_schema: {
          type: 'object',
          properties: {
            url: { type: 'string', description: 'URL to fetch' },
            maxLength: { type: 'number', description: 'Max characters to return (default 8000)' },
            credential: { type: 'string', description: 'Vault key name for authenticated API calls (e.g. "REPLICATE_API_TOKEN"). Injected server-side by the Manager proxy or standalone vault using the key\'s configured auth header and prefix.' },
            method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'], description: 'HTTP method (default GET). Required for API calls.' },
            body: { type: 'object', description: 'Request body for POST/PUT/PATCH requests. Sent as JSON.' },
            bodyFile: { type: 'string', description: 'Standalone vault only: absolute path inside /workspace whose raw bytes (up to 16 MB) are sent as the request body. Cannot be combined with body, fileFields, or GET.' },
            fileFields: {
              type: 'object',
              description: 'Standalone vault only: map of top-level JSON body field name to { path, format, mimeType? } where path is an absolute file inside /workspace and format is "data_uri", "base64", or "utf8" (12 MB total raw / 18 MB JSON). Merged into a copy of body; cannot be combined with bodyFile or GET.',
              additionalProperties: {
                type: 'object',
                properties: {
                  path: { type: 'string', description: 'Absolute file path inside /workspace' },
                  format: { type: 'string', enum: ['data_uri', 'base64', 'utf8'], description: 'Encoding format for the injected field value' },
                  mimeType: { type: 'string', description: 'MIME type for data_uri (optional for common extensions like .mp4, .wav, .mp3, .png, .jpg, .webp, .pdf)' },
                },
                required: ['path', 'format'],
              },
            },
            saveTo: { type: 'string', description: 'Standalone vault only: absolute path inside /workspace where the response body (up to 128 MB) is written atomically after secret-echo checks. Returns { savedTo, bytes, contentType, url, proxied }.' },
            headers: { type: 'object', description: 'Additional headers to include in the request.' },
          },
          required: ['url'],
        },
      },
      {
        name: 'read_file',
        description: `Read a file. PREFERRED over exec+grep/cat/sed for all file reading. Returns full text content. Supports offset/limit for large files. Always use this instead of exec to inspect code or configs.${this.config.hostReadPaths?.length ? ' Host filesystem is mounted read-only at /host/ — e.g. /host/home/ubuntu/myfile.txt reads from the host.' : ''}${this.config.extraPaths?.length ? ` Additional accessible paths: ${this.config.extraPaths.join(', ')}` : ''}`,
        input_schema: {
          type: 'object',
          properties: {
            path: { type: 'string', description: `Absolute path to the file${this.config.hostReadPaths?.length ? '. Use /host/<path> to read host files, e.g. /host/home/ubuntu/some/file.txt' : ''}` },
            offset: { type: 'number', description: 'Line number to start reading from (0-based)' },
            limit: { type: 'number', description: 'Max number of lines to read' },
          },
          required: ['path'],
        },
      },
      {
        name: 'write_file',
        description: `Write a NEW file or FULLY replace a small file. Creates parent directories if needed. WARNING: For modifying existing files, use edit_file instead — it is faster, safer, and preserves unchanged code. Only use write_file when creating a file from scratch or the entire file content needs to change.${this.config.srcEditable ? ' Source editing is enabled: /app/ files are writable and changes persist to the host src/ directory across restarts.' : ' Cannot write to /app/ framework files.'}`,
        input_schema: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Absolute path to write to' },
            content: { type: 'string', description: 'Content to write' },
            append: { type: 'boolean', description: 'Append instead of overwrite (default false)' },
          },
          required: ['path', 'content'],
        },
      },
      {
        name: 'edit_file',
        description: `Find and replace text in an existing file. This is the PREFERRED tool for modifying files — much faster and safer than write_file because it only changes what needs to change. Always use this instead of write_file when updating existing code. Provide enough surrounding context in old_text to uniquely match the target.${this.config.srcEditable ? ' Source editing is enabled: /app/ edits persist to the host.' : ' Cannot edit /app/ framework files.'}`,
        input_schema: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Absolute path to the file' },
            old_text: { type: 'string', description: 'Exact text to find (must be unique in the file). Include surrounding lines for uniqueness.' },
            new_text: { type: 'string', description: 'Replacement text' },
            all: { type: 'boolean', description: 'Replace all occurrences (default false, replaces first only)' },
          },
          required: ['path', 'old_text', 'new_text'],
        },
      },
      {
        name: 'grep',
        description: `Recursively search files for lines matching a regex. Returns structured {file, line, text} hits — far cheaper and faster than chaining exec+grep/cat. Skips noise dirs (.git, node_modules, dist, build, .venv, target, .next, .cache, __pycache__) automatically. Capped at 200 hits, line text truncated to 200 chars. PREFERRED over exec for any code-search task.`,
        input_schema: {
          type: 'object',
          properties: {
            pattern: { type: 'string', description: 'Regex pattern (RE2 syntax — no lookahead/backrefs). Start broad ("late|delay(ed)?") and tighten if too noisy.' },
            path: { type: 'string', description: 'Directory to search (default: current workspace).' },
            glob: { type: 'string', description: 'Filename glob to limit which files are scanned, e.g. "*.go", "*.ts".' },
            '-i': { type: 'boolean', description: 'Case-insensitive match.' },
          },
          required: ['pattern'],
        },
      },
      {
        name: 'glob',
        description: `List files matching a filename glob under a directory. Returns up to 500 paths relative to the search root, skipping noise dirs (.git, node_modules, etc.). PREFERRED over exec+find/ls for file-name lookups.`,
        input_schema: {
          type: 'object',
          properties: {
            pattern: { type: 'string', description: 'Filename glob (e.g. "*.md", "Test*.tsx"). Matches against the file basename.' },
            path: { type: 'string', description: 'Directory to search (default: current workspace).' },
          },
          required: ['pattern'],
        },
      },
      {
        name: 'list_dir',
        description: 'List one directory with structured file metadata. Prefer this over exec+ls/find when you need to inspect immediate children, sizes, mtimes, or directory/file split.',
        input_schema: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Directory to list. Defaults to the current workspace/project root.' },
            include_hidden: { type: 'boolean', description: 'Include dotfiles and dot-directories. Default false.' },
            max_entries: { type: 'number', description: 'Maximum entries to return. Default 200, max 1000.' },
          },
        },
      },
      {
        name: 'read_many_files',
        description: 'Read several small text files in one call. Prefer this over many read_file calls for configs, package manifests, tests, or related source files.',
        input_schema: {
          type: 'object',
          properties: {
            paths: { type: 'array', items: { type: 'string' }, description: 'File paths to read. Max 20.' },
            limit: { type: 'number', description: 'Per-file max line count. Default 400.' },
            offset: { type: 'number', description: 'Per-file start line, 0-based. Default 0.' },
          },
          required: ['paths'],
        },
      },
      {
        name: 'git_status',
        description: 'Return structured git branch/status/diff-stat for the current project. Prefer this over exec git status.',
        input_schema: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Repository directory. Defaults to current workspace/project root.' },
          },
        },
      },
      {
        name: 'git_diff',
        description: 'Return a bounded git diff or diff-stat. Prefer this over exec git diff because output is capped and path/staged options are explicit.',
        input_schema: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Repository directory. Defaults to current workspace/project root.' },
            file: { type: 'string', description: 'Optional single file/pathspec to diff.' },
            ref: { type: 'string', description: 'Optional ref/range, e.g. HEAD~1 or main...HEAD.' },
            staged: { type: 'boolean', description: 'Diff staged changes. Default false.' },
            stat: { type: 'boolean', description: 'Return --stat instead of full patch. Default false.' },
            limit: { type: 'number', description: 'Max output characters. Default 20000.' },
          },
        },
      },
      {
        name: 'patch_file',
        description: 'Apply a unified diff to files under the current workspace/project. Runs a dry check first. Use this for multi-file edits when edit_file would be brittle.',
        input_schema: {
          type: 'object',
          properties: {
            patch: { type: 'string', description: 'Unified diff content.' },
            path: { type: 'string', description: 'Repository/workspace directory where the patch should apply. Defaults to current workspace/project root.' },
            dry_run: { type: 'boolean', description: 'Only validate the patch; do not modify files. Default false.' },
          },
          required: ['patch'],
        },
      },
      {
        name: 'run_tests',
        description: 'Run the project test command with bounded output. If command is omitted, detects a standard test command from package.json/go.mod/pyproject/Cargo.toml.',
        input_schema: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Project directory. Defaults to current workspace/project root.' },
            command: { type: 'string', description: 'Explicit test/check command to run.' },
            timeout: { type: 'number', description: 'Timeout in milliseconds. Default 120000, max 600000.' },
          },
        },
      },
      {
        name: 'bg_list',
        description: 'List managed background processes spawned by prior exec/run commands in this session. Use this before assuming a long-running command is gone.',
        input_schema: { type: 'object', properties: {} },
      },
      {
        name: 'bg_tail',
        description: 'Read recent output from a managed background process by id. Use repeatedly to watch progress without blocking the agent turn. The result includes running and final exitCode when known; treat running=true as pending, not failed.',
        input_schema: {
          type: 'object',
          properties: {
            id: { type: 'number', description: 'Background process id.' },
            lines: { type: 'number', description: 'Number of recent lines. Default 80, max 500.' },
          },
          required: ['id'],
        },
      },
      {
        name: 'bg_kill',
        description: 'Terminate a managed background process by id, including child processes where the local executor supports process groups.',
        input_schema: {
          type: 'object',
          properties: {
            id: { type: 'number', description: 'Background process id.' },
          },
          required: ['id'],
        },
      },
      {
        name: 'session_status',
        description: 'Get current session information: message count, uptime, active sessions, learner stats, model info.',
        input_schema: {
          type: 'object',
          properties: {},
        },
      },
      {
        name: 'workflow_status',
        description: 'Read the current session workflow phase, active rules, task summary, and verification evidence. Use in Persona Code when you need to know whether you are in intake, research, plan, execute, debug, verify, or complete.',
        input_schema: {
          type: 'object',
          properties: {},
        },
      },
      {
        name: 'sessions_list',
        description: 'List all active conversation sessions with their message counts and last activity.',
        input_schema: {
          type: 'object',
          properties: {},
        },
      },
      {
        name: 'settings_read',
        description: 'Read the current Persona settings registry/database snapshot. Use this instead of env_manage, .env, persona.json, or spore.json when checking runtime settings such as publicUrl, webPort, model routing, plugin hot reload, browser backend, providers, and plugin config. Secrets are redacted.',
        input_schema: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['summary', 'get', 'list'], description: 'summary: compact runtime/config overview. get: read one setting key. list: list settings filtered by prefix/group/scope.' },
            key: { type: 'string', description: 'Flat setting key for action:get, e.g. publicUrl or providers.openai.apiKey.' },
            prefix: { type: 'string', description: 'Optional flat-key prefix for action:list, e.g. providers. or plugins.' },
            group: { type: 'string', description: 'Optional registry group filter for action:list, e.g. web, providers, models, plugins.' },
            scope: { type: 'string', description: 'Optional registry scope filter for action:list, e.g. settings, server, plugin.' },
          },
          required: ['action'],
        },
      },
      {
        name: 'env_manage',
        description: 'Manage environment variables and inspect the secure credential vault. Secret values are never returned to the agent. Use server-side provider plugins or web_fetch credential routing for API calls.',
        input_schema: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['list', 'get', 'set', 'delete', 'vault_list'], description: 'list: show local env vars (masked). get: get a local key (masked). set: set a local key. delete: remove a local key. vault_list: list vault key metadata without values.' },
            key: { type: 'string', description: 'Environment variable name (for get/set/delete)' },
            value: { type: 'string', description: 'Value to set (for set action)' },
          },
          required: ['action'],
        },
      },
      {
        name: 'web_serve',
        description: (() => {
          const pub = this._currentPublicBaseUrl();
          const webPort = this._currentWebPort() || this.config.webPort || '<PERSONA_WEB_PORT>';
          return `Start, stop, or check your web server. Served apps are exposed at unique mounted endpoints like ${pub ? `${pub}/serve/website_1/` : '/serve/website_1/'}; do not give users the bare Persona root/server IP. If publicUrl is unset, keep and share the relative mounted path; do not expand it to localhost. For a new app, choose a short unique name, write files under /workspace/web/<name>/, then call web_serve with action:"start", dir:"/workspace/web/<name>", and name:"<name>". ${pub ? `Public root: ${pub}/` : `Internal port: ${webPort}.`} Use action:"backend" for API apps: it serves the static dir and launches that app's own backend with APP_PORT, proxies every non-file request under /serve/<name>/ (HTTP and WebSocket) to it with the /serve/<name> prefix stripped, and persists across restarts. Every app has its OWN backend and port: starting or redeploying one never stops another, so always pass the app's name. It reports started:true only once the backend is listening on APP_PORT; on failure it returns the error and captured stderr. Redeploying a running app is safe: the new backend starts next to the old one and replaces it only once it is listening, so a broken deploy leaves the previous version serving (previousVersionStillServing:true). The backend port can change between deploys; always read APP_PORT from the environment. action:"stop" with name stops only that app's backend; without name it stops the whole web server and all backends. action:"status" lists every app and backend. Frontends must use relative fetch paths (fetch('api/x'), not fetch('/api/x')). Detailed routing rules live in ref-web-architecture.`;
        })(),
        input_schema: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['start', 'stop', 'status', 'backend'], description: 'start = serve static files for an app; backend = serve the app and launch/replace its own backend process (standalone vault keys are not injected); status = list apps and backends; stop = with name: stop that app\'s backend only, without name: stop the whole server and every backend' },
            dir: { type: 'string', description: 'Directory to serve (default: /workspace/web). Created automatically if missing.' },
            name: { type: 'string', description: 'Unique mount name for this app, e.g. "website_1". The app is served at /serve/<name>/ (or /public/<name>/ when public:true) and owns its backend. Reuse the same name to redeploy an app; use a new name for a new app.' },
            public: { type: 'boolean', description: 'When true, exposes this mount publicly without requiring login at /public/<name>/ (and allows unauthenticated GETs to /serve/<name>/). Defaults to false (authenticated).' },
            command: { type: 'string', description: 'Backend command (e.g. "node server.js"). Only for action:"backend". Gets APP_PORT. Standalone vault keys are not environment variables.' },
            command_dir: { type: 'string', description: 'Working directory for backend command (default: same as dir).' },
          },
          required: ['action'],
        },
      },
      // The `browser` tool is now provided by the browser-core plugin
      // (plugins/browser-core/), which dispatches to backend plugins
      // (zendriver, playwright). The plugin manager merges its tool
      // definition into this list at boot — no inline definition needed.
      {
        name: 'analyze_media',
        description: 'Generic media analysis tool. Prefer `analyze_media` for uploaded attachments because it auto-detects image/video/audio from the file path or latest upload, then uses the matching dedicated VLM tier internally. Use `kind` only to force a modality when the file extension is ambiguous (for example .webm). You still write the final answer yourself.',
        input_schema: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Optional absolute path or basename of an uploaded media file. If omitted, the latest uploaded attachment is used.' },
            prompt: { type: 'string', description: 'What to analyze. Defaults to a concise modality-specific analysis prompt.' },
            kind: { type: 'string', enum: ['auto', 'image', 'video', 'audio'], description: 'Optional media type override. Defaults to auto-detect.' },
            maxTokens: { type: 'number', description: 'Optional output cap for the VLM subcall (image default/max 16000; video/audio default 1200, max 4000).' },
          },
          required: [],
        },
      },
      {
        name: 'self_edit',
        description: 'Manage changes to your OWN runtime code under /app. Edit the files with write_file / edit_file, then use this tool to test, apply and undo. Nothing you edit takes effect until a restart. Every state is checkpointed by a supervisor you cannot break: if new code fails to start or to report healthy, the last known-good code is restored automatically and the failed attempt is kept so you can read it. Actions: "status" (what differs from the running known-good code, and how the last restart went), "diff" (patch between checkpoints; default from the known-good code to the files on disk), "history" (checkpoints and set-aside failed attempts), "checkpoint" (name the current state), "test" (run the test suite against the files on disk, in an isolated copy), "restart" (apply: restarts the runtime after this turn ends), "restore" (put the files of an earlier checkpoint back).',
        input_schema: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['status', 'diff', 'history', 'checkpoint', 'test', 'restart', 'restore'] },
            ref: { type: 'string', description: 'Checkpoint for diff (the "from" side) or restore: an id from history, or "good" (last known-good), "image" (the code the container shipped with), or a failed/… or cp/… name.' },
            to: { type: 'string', description: 'diff only: second checkpoint. Omit to compare against the files on disk.' },
            path: { type: 'string', description: 'diff only: limit to one file or folder under /app.' },
            stat: { type: 'boolean', description: 'diff only: per-file summary instead of the full patch.' },
            label: { type: 'string', description: 'checkpoint only: short name for this state.' },
            pattern: { type: 'string', description: 'test only: run test files whose path contains this text, e.g. "agent/" or "sessions". Omit to run everything (takes a few minutes).' },
            reason: { type: 'string', description: 'restart only: one line on what changed, recorded with the checkpoint.' },
          },
          required: ['action'],
        },
      },
      {
        name: 'view_image',
        description: 'Look at an image yourself: the image file is attached to your own context as vision input for the next step, with no side model and no text summary in between. Use it for screenshots (including ones the browser tool saved), plots, renders, photos and uploads whenever you need to see details, read text in the image, or judge how something looks. Prefer it over analyze_image when your own model can see images; use analyze_image when you want a separate model\'s description. One image per call. The image is visible for the current turn only. In a Persona Code or Persona Desktop session the path is a file on the user\'s computer (inside the project folder or the system temp folder). To see a running app or the screen there, first capture it to a PNG with a command (for example a PowerShell screenshot of the window), then call view_image on that file; do not open a browser preview as a substitute for looking.',
        input_schema: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Absolute path to a PNG, JPEG, WebP or GIF file.' },
          },
          required: ['path'],
        },
      },
      {
        name: 'analyze_image',
        description: 'Use the dedicated IMAGE_VLM model to inspect an image file and return an internal analysis. Use this on uploaded images saved in /workspace/uploads when you want a specialized multimodal subcall. `path` may be omitted to use the latest uploaded image. You still write the final answer yourself.',
        input_schema: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Optional absolute path or basename of an image file (for example from /workspace/uploads/...). If omitted, the latest uploaded image is used.' },
            prompt: { type: 'string', description: 'What to look for in the image. Defaults to a general descriptive analysis.' },
            maxTokens: { type: 'number', description: 'Optional output cap for the VLM subcall (default/max 16000).' },
          },
          required: [],
        },
      },
      {
        name: 'analyze_video',
        description: 'Use the dedicated VIDEO_VLM model to inspect a video file and return an internal analysis. Use this on uploaded videos saved in /workspace/uploads when you want a specialized multimodal subcall. `path` may be omitted to use the latest uploaded video. You still write the final answer yourself.',
        input_schema: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Optional absolute path or basename of a video file (for example from /workspace/uploads/...). If omitted, the latest uploaded video is used.' },
            prompt: { type: 'string', description: 'What to analyze in the video. Defaults to a general scene/event summary.' },
            maxTokens: { type: 'number', description: 'Optional output cap for the VLM subcall (default 1200, max 4000).' },
          },
          required: [],
        },
      },
      {
        name: 'analyze_audio',
        description: 'Use the dedicated AUDIO_VLM model to inspect an audio file and return an internal analysis. Use this on uploaded audio saved in /workspace/uploads when you want a specialized multimodal subcall. `path` may be omitted to use the latest uploaded audio file. You still write the final answer yourself.',
        input_schema: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Optional absolute path or basename of an audio file (for example from /workspace/uploads/...). If omitted, the latest uploaded audio file is used.' },
            prompt: { type: 'string', description: 'What to extract from the audio. Defaults to transcription plus salient analysis.' },
            maxTokens: { type: 'number', description: 'Optional output cap for the VLM subcall (default 1200, max 4000).' },
          },
          required: [],
        },
      },
      {
        name: 'save_tool',
        description: 'Create and register a new tool as a script. Saves to workspace/tools/, registers in TOOLS_REGISTRY.json, and creates a graph node (type: "tool") so tools are visible in the knowledge graph and discoverable by other agents.',
        input_schema: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'Tool name (lowercase-hyphenated, e.g. "weather-lookup")' },
            description: { type: 'string', description: 'What this tool does' },
            script: { type: 'string', description: 'The script content (Node.js or bash). Will be saved as a file.' },
            language: { type: 'string', description: 'Script language: "node", "python", or "bash" (default "node")' },
            usage: { type: 'string', description: 'Example invocation via exec' },
          },
          required: ['name', 'description', 'script'],
        },
      },
      {
        name: 'sleep',
        description: 'Pause execution for a specified duration. Use when waiting for a background process, after starting a long-running command, or to yield the current turn and show progress to the user before continuing. Returns after the delay.',
        input_schema: {
          type: 'object',
          properties: {
            seconds: { type: 'number', description: 'Duration to sleep in seconds (1-60, default 5)' },
            reason: { type: 'string', description: 'Why you are sleeping (shown to user as status)' },
          },
        },
      },
      {
        name: 'request_planner_advice',
        description: 'Ask the planner model for compact guidance when you are stuck, corrected by the user, repeating attempts, uncertain about tool behavior, or about to hand work back to the user. Use before giving up or before repeating the same kind of attempt. Available in Persona Code project sessions and direct user-facing web/channel sessions such as Telegram DMs, mentions, or replies.',
        input_schema: {
          type: 'object',
          properties: {
            goal: { type: 'string', description: 'What you are trying to accomplish for the user.' },
            current_blocker: { type: 'string', description: 'The exact blocker, confusion, or failure mode.' },
            what_i_tried: { type: 'string', description: 'Brief evidence-based summary of attempts already made.' },
            evidence: { type: 'string', description: 'Relevant command output, tool result, file state, or observed behavior.' },
            next_options: {
              type: 'array',
              items: { type: 'string' },
              description: 'Options you are considering next, if any.',
            },
            allow_escalation: { type: 'boolean', description: 'Whether the planner may recommend escalation to the planner model. Default true.' },
          },
          required: ['goal', 'current_blocker'],
        },
      },
      {
        name: 'notify_user',
        description: 'Send a notification to YOUR user across the web panel and any installed channel plugins with active targets. Use this when another Persona instance asks you to relay a message, when you have an important update to deliver proactively, or when a background process produces a result the user should see immediately. The message is delivered as-is — write it as you want the user to read it.',
        input_schema: {
          type: 'object',
          properties: {
            message: { type: 'string', description: 'The message to deliver to the user' },
            source: { type: 'string', description: 'Who/what originated this notification (e.g. "from Ada", "background task", "system alert")' },
            urgent: { type: 'boolean', description: 'If true, tries harder to reach the user (e.g. DM on Discord). Default false.' },
          },
          required: ['message'],
        },
      },
      ...this._getCustomToolDefinitions(),
      ...this._getWebappRequestDefinitions(),

      ...(this._pluginManager ? this._pluginManager.getToolDefinitions(toolCtx) : []),

      ...this._getCommunicationToolDefinitions(),
      ...(this.config.superAgent ? this._getSuperAgentToolDefinitions() : []),
      ...this._getRemoteToolDefinitions(),
      ...this._getSkillToolDefinitions(),
      ...(this._canUseServerWorkspaceTools(toolCtx) ? this._getServerWorkspaceToolDefinitions() : []),
    ];
    const projectMode = projectContext?.mode
      || _execContext.getStore()?.projectContext?.mode
      || this._currentProjectContext?.mode;
    const trigger = opts.trigger
      || _execContext.getStore()?.trigger
      || this._currentTrigger
      || null;
    const modalAskUserCapable = platform === 'web' || platform === 'cli';
    const backgroundTrigger = ['worker', 'maintenance', 'background', 'task_complete', 'model-test'].includes(String(trigger || '').toLowerCase());
    let available = (!modalAskUserCapable || backgroundTrigger)
      ? all.filter(t => t.name !== 'ask_user')
      : all;
    if (!this._plannerAdviceToolAvailability({ ...toolCtx, trigger }).ok) {
      available = available.filter(t => t.name !== 'request_planner_advice');
    }
    if (platform === 'cli') {
      let filtered = available.filter(t => !TOOLS_EXCLUDED_FROM_CLI.has(t.name));
      const advertised = Array.isArray(toolCtx.clientTools) && toolCtx.clientTools.length > 0
        ? new Set(toolCtx.clientTools)
        : null;
      if (advertised) {
        filtered = filtered.filter(t => !CLI_LOCAL_TOOL_NAMES.has(t.name) || advertised.has(t.name));
      } else {
        filtered = filtered.filter(t => !CLI_NEW_LOCAL_TOOL_NAMES.has(t.name));
      }
      if (projectMode === 'plan') {
        filtered = filtered.filter(t => !CLI_PLAN_BLOCKED_TOOLS.has(t.name));
      }
      return filtered.map(t => this._sanitizeCliToolDefinition(t, projectContext));
    }
    return available.map(t => this._sanitizeScopedGraphToolDefinition(t, toolCtx));
  }

  _remoteHostAliases(host = {}) {
    const aliases = new Set();
    const add = (value) => {
      const s = String(value || '').trim();
      if (s) aliases.add(s);
    };
    add(host.hostname);
    const hostname = String(host.hostname || '').trim();
    const shortHost = hostname.includes('.') ? hostname.split('.')[0] : hostname;
    add(shortHost);
    if (host.username && hostname) {
      add(`${host.username}@${hostname}`);
      add(`${host.username}@${shortHost}`);
    }
    return [...aliases].filter(alias => alias && alias !== host.id);
  }

  _formatRemoteHostCatalog(hosts = []) {
    const refs = [];
    const lines = hosts.map(host => {
      if (!host?.id) return null;
      refs.push(host.id);
      const aliases = this._remoteHostAliases(host);
      refs.push(...aliases);
      const target = [host.username, host.hostname].filter(Boolean).join('@');
      const label = host.name || target || host.hostname || host.id;
      return aliases.length
        ? `${host.id} (${label}; aliases: ${aliases.join(', ')})`
        : `${host.id} (${label})`;
    }).filter(Boolean);
    return {
      hostRefs: [...new Set(refs)].join(', '),
      hostList: lines.join(', '),
    };
  }

  _getRemoteToolDefinitions() {
    const mgr = this._ensureSSHManager();
    const hosts = (mgr?.getKnownHosts?.() || mgr?.hosts || []).filter(h => h?.id);
    if (!mgr || hosts.length === 0) return [];
    const { hostRefs, hostList } = this._formatRemoteHostCatalog(hosts);
    return [
      {
        name: 'remote_exec',
        description: `Execute a command on a remote SSH host. Available hosts: ${hostList}. Returns stdout, stderr, and exit code.

Use this for saved SSH hosts, including Tailscale peers reached through the ssh-sidecar. Do not shell out to ssh or tailscale ssh from local exec for configured hosts; those bypass the sidecar and may hit a different Tailscale SSH/host-key path.

For long-running jobs (SLURM submissions, training runs, anything over ~30s) pass a tmux_session name — the command runs inside a named tmux session on the remote host and survives SSH disconnects. Re-read output later with remote_tail; kill with remote_tmux_kill. Session names are auto-prefixed with "${this.config.clusterTmuxPrefix || 'spore'}-" so cleanup is safe.

Set wait:false when you've submitted a long background job and just want to return the session name immediately.`,
        input_schema: {
          type: 'object',
          properties: {
            host: { type: 'string', description: `Host ID or shown alias. Use one of: ${hostRefs}` },
            command: { type: 'string', description: 'Shell command to execute' },
            workdir: { type: 'string', description: 'Remote working directory (optional)' },
            timeout: { type: 'number', description: 'Timeout in ms (default 30000, max 120000)' },
            tmux_session: { type: 'string', description: 'Optional named tmux session on the remote host. Required for any command that may run longer than the timeout. The prefix is auto-applied.' },
            wait: { type: 'boolean', description: 'Only with tmux_session: wait for the command to finish (default true). false = return immediately with session name for later remote_tail.' },
          },
          required: ['host', 'command'],
        },
      },
      {
        name: 'remote_tail',
        description: `Read current output from a named tmux session on a remote host. Use this to check progress of long-running jobs started with remote_exec + tmux_session. Available hosts: ${hostList}.`,
        input_schema: {
          type: 'object',
          properties: {
            host: { type: 'string', description: `Host ID or shown alias. Use one of: ${hostRefs}` },
            tmux_session: { type: 'string', description: 'Session name (prefix auto-applied if missing).' },
            lines: { type: 'number', description: 'Number of lines of scrollback to capture (default 200, max 2000).' },
          },
          required: ['host', 'tmux_session'],
        },
      },
      {
        name: 'remote_tmux_kill',
        description: `Kill a named tmux session on a remote host (and the process running inside). Available hosts: ${hostList}.`,
        input_schema: {
          type: 'object',
          properties: {
            host: { type: 'string', description: `Host ID or shown alias. Use one of: ${hostRefs}` },
            tmux_session: { type: 'string', description: 'Session name (prefix auto-applied if missing).' },
          },
          required: ['host', 'tmux_session'],
        },
      },
      {
        name: 'remote_read_file',
        description: `Read a file from a saved remote SSH host via sidecar-backed SFTP. Available hosts: ${hostList}. Supports offset/limit for partial reads.`,
        input_schema: {
          type: 'object',
          properties: {
            host: { type: 'string', description: `Host ID or shown alias. Use one of: ${hostRefs}` },
            path: { type: 'string', description: 'Absolute path on the remote host' },
            offset: { type: 'number', description: 'Line offset (0-based, optional)' },
            limit: { type: 'number', description: 'Max lines to return (optional)' },
          },
          required: ['host', 'path'],
        },
      },
      {
        name: 'remote_write_file',
        description: `Write/create a file on a saved remote SSH host via sidecar-backed SFTP. Available hosts: ${hostList}.`,
        input_schema: {
          type: 'object',
          properties: {
            host: { type: 'string', description: `Host ID or shown alias. Use one of: ${hostRefs}` },
            path: { type: 'string', description: 'Absolute path on the remote host' },
            content: { type: 'string', description: 'File content to write' },
            append: { type: 'boolean', description: 'Append instead of overwrite (default false)' },
          },
          required: ['host', 'path', 'content'],
        },
      },
      ...(mgr.supportsTunnels?.() === false ? [] : [{
        name: 'ssh_tunnel',
        description: `Create or manage SSH port tunnels. Forwards a remote port to localhost so you can access remote services (TensorBoard, Jupyter, inference servers) through the web proxy. Available hosts: ${hostList}.`,
        input_schema: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['create', 'close', 'list'], description: 'create = new tunnel, close = tear down by localPort, list = show active tunnels' },
            host: { type: 'string', description: `Host ID or shown alias for create. Use one of: ${hostRefs}` },
            remoteHost: { type: 'string', description: 'Remote hostname to forward to (default: localhost)' },
            remotePort: { type: 'number', description: 'Remote port to forward (required for create)' },
            localPort: { type: 'number', description: 'Local port 19000-19999 (auto-assigned if omitted)' },
          },
          required: ['action'],
        },
      }]),
      {
        name: 'startup_tasks',
        description: 'Manage persistent background tasks that automatically restart when the container reboots. Use this for long-running collectors, watchers, servers, or background jobs that should survive restarts. Detailed cron/startup guidance lives in ref-cron-runtime and ref-tool-workflows.',
        input_schema: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['add', 'remove', 'list', 'run'], description: 'add = register a new startup task, remove = delete by name, list = show all tasks, run = manually execute a task now' },
            name: { type: 'string', description: 'Unique name for this task (for add/remove/run). Use descriptive kebab-case like "timelapse-collector" or "dashboard-server".' },
            command: { type: 'string', description: 'Shell command to run (for add). Runs in background with nohup-like behavior. Use full paths.' },
            working_directory: { type: 'string', description: 'Working directory for the command (default: /workspace)' },
            delay_seconds: { type: 'number', description: 'Seconds to wait after boot before starting this task (default: 15). Use higher values for tasks that depend on external services.' },
            env: { type: 'object', description: 'Extra environment variables for this task (key-value pairs). Note: system env vars are inherited.' },
          },
          required: ['action'],
        },
      },
      {
        name: 'data_poller',
        description: `Start/stop/list background data pollers. Pollers periodically run predefined read-only commands on SSH hosts and write JSON results for dashboards. Commands are from a fixed template registry (not user-composable). Available hosts: ${hostList}. Templates: ${(() => { try { return require('./data-poller').DataPoller.prototype ? Object.keys(require('./data-poller').TEMPLATES).join(', ') : 'none'; } catch { return 'none'; } })()}.`,
        input_schema: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['start', 'stop', 'list', 'templates'], description: 'start = begin polling, stop = stop a poller, list = show active pollers, templates = show available templates' },
            host: { type: 'string', description: `Host ID or shown alias (for start). Use one of: ${hostRefs}` },
            template: { type: 'string', description: 'Predefined command template ID (for start)' },
            interval: { type: 'number', description: 'Poll interval in seconds (minimum 60, default 120)' },
            pollerId: { type: 'string', description: 'Poller ID (for stop)' },
          },
          required: ['action'],
        },
      },
    ];
  }

  _getSkillToolDefinitions() {
    if (!this.skills.available) return [];
    const catalog = this.skills.list();
    const skillList = catalog.skills?.length
      ? catalog.skills.map(s => `${s.slug} (${s.title})`).join(', ')
      : 'none yet';
    return [
      {
        name: 'skill_lookup',
        description: `Search or read from the shared Persona skills library. Skills are reusable knowledge contributed by any agent. Current skills: ${skillList}. Use action "list" to browse, "search" to filter, "read" to get full content.`,
        input_schema: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['list', 'search', 'read'], description: 'list = browse all, search = filter by query/tags, read = get full skill content' },
            slug: { type: 'string', description: 'Skill slug to read (required for action "read")' },
            query: { type: 'string', description: 'Search query for title/summary/tags (for action "search")' },
            tags: { type: 'array', items: { type: 'string' }, description: 'Filter by tags (for action "search")' },
          },
          required: ['action'],
        },
      },
      {
        name: 'skill_update',
        description: 'Create or update a skill in the shared Persona skills library. Use this to share knowledge you\'ve figured out (API patterns, workflows, solutions) so other agents don\'t have to rediscover it. Write clear, actionable content — include code examples, exact parameters, and gotchas.',
        input_schema: {
          type: 'object',
          properties: {
            slug: { type: 'string', description: 'URL-safe identifier (lowercase, hyphens). e.g. "replicate-image-gen"' },
            title: { type: 'string', description: 'Human-readable title' },
            tags: { type: 'array', items: { type: 'string' }, description: 'Categorization tags e.g. ["api", "image-generation", "replicate"]' },
            summary: { type: 'string', description: 'One-line summary of what this skill covers' },
            content: { type: 'string', description: 'Full skill content in markdown. Include code examples, parameters, error handling, and tips.' },
            mode: { type: 'string', enum: ['replace', 'append'], description: 'replace = overwrite content (default), append = add to existing' },
          },
          required: ['slug', 'content'],
        },
      },
    ];
  }

  _getServerWorkspaceToolDefinitions() {
    return [
      {
        name: 'server_read_file',
        description: 'Read a text file from the Persona server workspace (read-only, strictly confined to the Persona server workspace root). Use this in Persona Code CLI sessions when you need to inspect files stored on the Persona server (e.g. relative paths like "si-projects/datenfabrik/README.md") rather than files on the user\'s local machine.',
        input_schema: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Path relative to the Persona server workspace root (e.g. "si-projects/datenfabrik/config.yaml").' },
            offset: { type: 'number', description: 'Line number to start reading from (0-based).' },
            limit: { type: 'number', description: 'Max number of lines to read.' },
          },
          required: ['path'],
        },
      },
      {
        name: 'server_grep',
        description: 'Search text files inside the Persona server workspace with a regex (read-only, strictly confined to the Persona server workspace root). Returns structured {file, line, text} hits. Skips noise directories and protected dotfiles automatically.',
        input_schema: {
          type: 'object',
          properties: {
            pattern: { type: 'string', description: 'Regex pattern to search for.' },
            path: { type: 'string', description: 'Optional directory relative to the Persona server workspace root (defaults to workspace root).' },
            glob: { type: 'string', description: 'Optional filename glob to filter scanned files (e.g. "*.yaml", "*.md").' },
            '-i': { type: 'boolean', description: 'Case-insensitive match.' },
          },
          required: ['pattern'],
        },
      },
      {
        name: 'server_glob',
        description: 'Find files inside the Persona server workspace matching a filename glob (read-only, strictly confined to the Persona server workspace root). Returns up to 500 relative paths.',
        input_schema: {
          type: 'object',
          properties: {
            pattern: { type: 'string', description: 'Filename glob (e.g. "*.md", "*.yaml"). Matches against file basename or relative path.' },
            path: { type: 'string', description: 'Optional directory relative to the Persona server workspace root (defaults to workspace root).' },
          },
          required: ['pattern'],
        },
      },
      {
        name: 'server_list_dir',
        description: 'List a directory inside the Persona server workspace with structured file metadata (read-only, strictly confined to the Persona server workspace root).',
        input_schema: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Optional directory relative to the Persona server workspace root (defaults to workspace root).' },
            include_hidden: { type: 'boolean', description: 'Include dotfiles other than blocked credential files. Default false.' },
            max_entries: { type: 'number', description: 'Maximum entries to return. Default 200, max 1000.' },
          },
        },
      },
    ];
  }

  _getWebappRequestDefinitions() {
    if (!this.gateway?._server) return [];
    return [{
      name: 'webapp_request',
      description: 'Make an HTTP request to your own hosted webapp. Use this to test endpoints, fetch data, or interact with the backend you launched via web_serve. Requests are authenticated with the active user\'s session cookie so the backend sees the same auth context as if the user made the request in their browser.',
      input_schema: {
        type: 'object',
        properties: {
          method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'], description: 'HTTP method' },
          path: { type: 'string', description: 'Request path (e.g. "/api/portfolio", "/api/health"). Must start with /' },
          body: { type: 'object', description: 'JSON request body (for POST/PUT/PATCH)' },
          headers: { type: 'object', description: 'Additional request headers (optional)' },
          as_user: { type: 'string', description: 'Username to act as (defaults to the user you are talking to). Must be a currently logged-in user.' },
        },
        required: ['method', 'path'],
      },
    }];
  }

  getChatToolDefinitions() {
    const chatTools = ['message_send', 'message_read', 'graph_query', 'query_about', 'graph_update', 'graph_diff', 'graph_delete', 'task_status', 'web_search', 'web_fetch'];
    const all = this.getToolDefinitions();
    return all.filter(t => chatTools.includes(t.name));
  }

  _getCommunicationToolDefinitions() {
    if (!this.config.managerUrl) return [];
    return [
      {
        name: 'spore_list',
        description: 'List all Persona instances on this server with their status and model. Use to discover who else is around before messaging.',
        input_schema: {
          type: 'object',
          properties: {
            includeHealth: { type: 'boolean', description: 'Fetch live health status for each instance (slightly slower). Default true.' },
          },
        },
      },
      {
        name: 'spore_message',
        description: 'Send a message to another Persona instance and get its response. The target instance processes it through its full agent loop with its own personality, tools, and knowledge graph. Use for asking questions, collaborating on tasks, or just chatting with other Persona instances. To relay a message to another instance\'s user, be explicit: "Please tell your user [message]" — the target instance will use notify_user to deliver it.',
        input_schema: {
          type: 'object',
          properties: {
            target: { type: 'string', description: 'Target Persona instance ID (e.g. "ada", "bob-the-builder")' },
            message: { type: 'string', description: 'The message to send' },
            context: { type: 'string', description: 'Optional context to include' },
            timeout: { type: 'number', description: 'Timeout in seconds (default 120, max 300)' },
          },
          required: ['target', 'message'],
        },
      },
    ];
  }

  _getSuperAgentToolDefinitions() {
    return [
      {
        name: 'spore_graph',
        description: 'Read or write to another Persona instance\'s knowledge graph. Requires super agent privileges. Use "read" to search/query nodes, or "write" to add/update nodes, aspects, attributes, and edges.',
        input_schema: {
          type: 'object',
          properties: {
            target: { type: 'string', description: 'Target Persona instance ID' },
            mode: { type: 'string', description: '"read" or "write"', enum: ['read', 'write'] },
            query: { type: 'string', description: '(read) Search query for nodes' },
            nodeId: { type: 'string', description: '(read) Get specific node by ID, (write) Node ID to create/update' },
            type: { type: 'string', description: '(read) Filter by node type, (write) Node type for new node' },
            label: { type: 'string', description: '(write) Node label' },
            description: { type: 'string', description: '(write) Node description' },
            aspects: {
              type: 'array',
              description: '(write) Aspects with attributes to add',
              items: {
                type: 'object',
                properties: {
                  name: { type: 'string' },
                  attributes: { type: 'array', items: { type: 'string' } },
                  importance: { type: 'number' },
                },
                required: ['name'],
              },
            },
            edges: {
              type: 'array',
              description: '(write) Edges to add',
              items: {
                type: 'object',
                properties: {
                  target: { type: 'string' },
                  type: { type: 'string' },
                },
                required: ['target', 'type'],
              },
            },
          },
          required: ['target', 'mode'],
        },
      },
      {
        name: 'spore_manage',
        description: 'Administrative control over another Persona instance. Requires super agent privileges. Can restart, update environment variables, update config, or check token usage and logs.',
        input_schema: {
          type: 'object',
          properties: {
            target: { type: 'string', description: 'Target Persona instance ID' },
            action: { type: 'string', description: 'Action to perform', enum: ['restart', 'update_env', 'update_config', 'tokens', 'health', 'logs'] },
            env: { type: 'object', description: '(update_env) Key-value pairs to set' },
            config: { type: 'object', description: '(update_config) Config fields to set' },
            rebuild: { type: 'boolean', description: '(restart) Whether to rebuild the image. Default true.' },
          },
          required: ['target', 'action'],
        },
      },
    ];
  }

  /**
   * Execute a tool call
   * 
   * @param {string} name - Tool name
   * @param {Object} input - Tool input parameters
   * @returns {Promise<Object>} Tool result
   */
  async executeTool(name, input, ctx = null) {
    const normalizedName = name === 'graph'
      ? 'graph_update'
      : name === 'analyze'
        ? 'analyze_media'
        : name;
    // Run the handler inside an AsyncLocalStorage context. If the caller
    // didn't pass ctx (plugin path, legacy callers), fall back to the
    // `_sessionContexts` map + `_lastSessionKey` hint so tools still behave.
    // A best-effort session hint is not authorization for a vault operation.
    const vaultOperation = (normalizedName === 'env_manage' && input?.action === 'vault_list')
      || (normalizedName === 'web_fetch' && input?.credential !== undefined);
    const resolvedCtx = ctx || _execContext.getStore()
      || (vaultOperation && require('../vault').standalone(this.config) ? {} : this._resolveFallbackCtx());
    return await _execContext.run(resolvedCtx || {}, async () => {
      const sessionKey = resolvedCtx?.sessionKey || null;
      const platform = resolvedCtx?.platform;
      const guestRefusal = guestBlock(this.config, resolvedCtx, normalizedName, input);
      if (guestRefusal) {
        this.log?.warn?.(`[access] blocked ${normalizedName} for non-operator user ${resolvedCtx?.userName || resolvedCtx?.userId || ''}`);
        return guestRefusal;
      }
      const cliPlanBlock = this.planModeBlockForTool(normalizedName, input, resolvedCtx);
      if (cliPlanBlock) return cliPlanBlock;
      const workflowBlock = this.workflowBlockForTool(normalizedName, input, resolvedCtx);
      if (workflowBlock) return workflowBlock;
      if (platform === 'cli' && TOOLS_EXCLUDED_FROM_CLI.has(normalizedName)) {
        this.log?.warn?.(`[cli-tools] blocked ${normalizedName} in Spore Code session`);
        return {
          error: `BLOCKED: The ${normalizedName} tool is unavailable in Spore Code CLI sessions.`,
          blocked: true,
          tool: normalizedName,
        };
      }
      if (platform === 'cli' && CLI_LOCAL_TOOL_NAMES.has(normalizedName)) {
        this.log?.warn?.(`[cli-tools] blocked server fallback for local CLI tool ${normalizedName}`);
        return {
          error: `BLOCKED: The ${normalizedName} tool must be handled by the connected Spore Code CLI executor for this project session.`,
          blocked: true,
          tool: normalizedName,
          cliLocalOnly: true,
        };
      }
      // Web plan mode queues proposals for approval. Spore Code plan mode
      // is handled above by hard-blocking local execution/write tools; it
      // should not use the web proposal queue because the CLI has its own
      // PLAN_READY / execute-mode handoff.
      if (sessionKey && MUTATING_TOOLS.has(normalizedName) && platform !== 'cli') {
        try {
          const row = this._sessions?.db?.prepare('SELECT plan_mode FROM sessions WHERE key=?').get(sessionKey);
          if (row?.plan_mode === 1) {
            return this._queuePlanProposal(sessionKey, normalizedName, input);
          }
        } catch (e) { this.log.warn('[tools] prepare failed: ' + e.message); }
      }
      return await this._executeToolDirect(normalizedName, input);
    });
  }

  workflowBlockForTool(name, input, ctx = null) {
    const resolvedCtx = ctx || _execContext.getStore() || this._resolveFallbackCtx() || {};
    const sessionKey = resolvedCtx.sessionKey || null;
    if (!sessionKey || !this._workflow?.toolBlockForTool) return null;
    return this._workflow.toolBlockForTool(sessionKey, name, input);
  }

  planModeBlockForTool(name, input, ctx = null) {
    const normalizedName = name === 'graph'
      ? 'graph_update'
      : name === 'analyze'
        ? 'analyze_media'
        : name;
    const resolvedCtx = ctx || _execContext.getStore() || this._resolveFallbackCtx() || {};
    const sessionKey = resolvedCtx.sessionKey || null;
    const sessionCtx = (sessionKey && this._sessionContexts?.get(sessionKey)) || {};
    const platform = resolvedCtx.platform ?? sessionCtx.platform ?? this._currentPlatform ?? null;
    const projectMode = resolvedCtx.projectContext?.mode
      ?? sessionCtx.projectContext?.mode
      ?? this._currentProjectContext?.mode
      ?? null;

    if (platform !== 'cli' || projectMode !== 'plan') return null;
    if (!CLI_PLAN_BLOCKED_TOOLS.has(normalizedName)) return null;

    const detail = normalizedName === 'exec'
      ? ` command=${JSON.stringify(String(input?.command || '').slice(0, 160))}`
      : '';
    this.log?.warn?.(`[plan-mode] blocked ${normalizedName} in Spore Code plan mode${detail}`);
    return {
      error: `BLOCKED: Spore Code plan mode is read-only. The ${normalizedName} tool is unavailable until the user approves the plan and the session switches to execute mode.`,
      planMode: true,
      blocked: true,
      tool: normalizedName,
    };
  }

  _resolveFallbackCtx() {
    // Best-effort context when the caller didn't supply one. Prefers the
    // last session the loop touched; otherwise the most-recently-created
    // session_context. Returns null if neither exists — tools that need it
    // will then bail with 'No active session'.
    if (this._sessionContexts && this._sessionContexts.size === 1) {
      const [[key, ctx]] = this._sessionContexts;
      return { sessionKey: key, ...ctx };
    }
    return null;
  }

  // Tools that previously read `this._ctxSessionKey()` now go through this.
  _ctx() { return _execContext.getStore() || {}; }

  /**
   * The stop signal of the session this tool call belongs to. Sessions run
   * side by side, so the shared `_abortSignal` field belongs to whichever
   * session started last; a call that knows its session must never borrow it.
   */
  _currentAbortSignal() {
    const ctx = _execContext.getStore();
    if (ctx) {
      if (ctx.abortSignal) return ctx.abortSignal;
      if (ctx.sessionKey) return this._sessionContexts?.get(ctx.sessionKey)?.abortSignal || null;
    }
    return this._abortSignal || null;
  }
  _ctxSessionKey() { return _execContext.getStore()?.sessionKey || null; }

  _isCliToolContext() {
    const ctx = this._ctx();
    return (ctx?.platform ?? this._currentPlatform) === 'cli';
  }

  _isGeneralKnowledgeSlug(slug) {
    if (!slug) return false;
    if (slug === 'spore-knowledge-base' || slug === 'persona-knowledge-base') return true;
    const entry = this._graphRegistry?.get?.(slug);
    return entry?.role === 'general_kb';
  }

  _restrictGeneralKnowledgeForCli(slug) {
    if (!this._isCliToolContext() || !this._isGeneralKnowledgeSlug(slug)) return false;
    const speaker = this._resolveGraphSpeaker();
    if (speaker.isOperator) return false;
    return true;
  }

  _cliGeneralKbVisibleNode(node) {
    if (!node) return false;
    const id = String(node.id || '').toLowerCase();
    const type = String(node.type || '').toLowerCase();
    if (!id || id.startsWith('ref-') || CLI_GENERAL_KB_BLOCKED_IDS.has(id)) return false;
    if (CLI_GENERAL_KB_BLOCKED_TYPES.has(type)) return false;
    if (CLI_GENERAL_KB_ALLOWED_TYPES.has(type)) return true;
    return id.startsWith('skill-');
  }

  _redactCliGeneralKbText(value) {
    if (value == null) return value;
    return String(value)
      .replace(/\/workspace\/web\/?/gi, 'a project-accessible static directory')
      .replace(/\/workspace\/?/gi, 'the project workspace')
      .replace(/\/data\/graphs\/?/gi, 'graph storage')
      .replace(/\/app\/?/gi, 'the app runtime')
      .replace(/\bSpore Core container\b/gi, 'the runtime')
      .replace(/\s*\(source:\s*project-[^)]+\)/gi, '')
      .replace(/\s*source:\s*project-[^\s,)]+/gi, '');
  }

  _formatCliGeneralKbNodeForTool(node) {
    const out = {
      id: node.id,
      label: node.label,
      type: node.type,
      description: this._redactCliGeneralKbText(node.description)?.substring(0, 300),
      importance: node.importance,
      mentions: node.mentions,
    };
    if (node.aspects && node.aspects.length > 0) {
      out.aspects = node.aspects.slice(0, 5).map(a => ({
        name: a.name,
        weight: a.weight,
        attributes: (a.attributes || []).slice(0, 3).map(attr => ({
          content: String(this._redactCliGeneralKbText(attr.content) || '').substring(0, 200),
          importance: attr.importance,
        })),
      }));
    }
    return out;
  }

  _formatCliGeneralKbNodeBrief(node) {
    return {
      id: node.id,
      label: node.label,
      type: node.type,
      description: this._redactCliGeneralKbText(node.description)?.substring(0, 200),
      importance: node.importance,
    };
  }

  _canWriteGraphForTool(entry, scope = null, speaker = null) {
    if (!entry) return false;
    const sp = speaker || this._resolveGraphSpeaker();
    const role = String(entry.role || '').toLowerCase();
    // Protected / general_kb / design_kb graphs are never directly writable via graph_update.
    // Note: `activationLocked` only prevents switching the global active main chat graph;
    // managed scoped graphs (user, project, channel, design-project) still accept writes
    // inside their authorized scope.
    if (entry.protected === true || entry.inspectOnly === true) return false;
    if (role === 'general_kb' || role === 'design_kb') return false;
    if (scope?.strict) {
      const env = scope.env || {};
      const writeSlugs = new Set([
        env.writeScopes?.defaultSlug,
        env.writeScopes?.designProjectSlug,
        env.primarySlug,
      ].filter(Boolean));
      return writeSlugs.has(entry.slug);
    }
    if (sp.isOperator) return true;
    // Non-operators can never write to main/default graphs.
    if (role === 'main' || entry.slug === 'default') return false;
    const env = scope?.env || this._ctx()?.memoryEnvelope || this._currentMemoryEnvelope || null;
    if (env?.writeScopes?.defaultSlug && env.writeScopes.defaultSlug === entry.slug) return true;
    const userId = String(sp.username || sp.userId || '').trim().toLowerCase();
    if (!userId) return false;
    const owner = String(entry.ownerUser || entry.owner || entry.userId || entry.username || '').trim().toLowerCase();
    if (owner && owner === userId) return true;
    if (role === 'user' && entry.slug === `user-${userId}`) return true;
    return false;
  }

  _resolveGraphSlugForTool(project, opts = {}) {
    const registry = this._graphRegistry;
    const scope = this._scopedGraphAccess();
    const speaker = scope?.speaker || this._resolveGraphSpeaker();
    if (project) {
      const entry = registry?.get?.(project);
      if (!entry) return null;
      const canonical = entry.slug || project;
      if (scope && !scope.allowed.has(canonical)) return null;
      if (!scope && (speaker.hasIdentity || speaker.isOperator) && !_canUserAccessGraphSafe(entry, speaker, registry)) {
        return null;
      }
      if (opts.write && !this._canWriteGraphForTool(entry, scope, speaker)) {
        return null;
      }
      return canonical;
    }
    const env = scope?.env || this._ctx()?.memoryEnvelope || this._currentMemoryEnvelope;
    const slug = opts.write
      ? env?.writeScopes?.defaultSlug
      : (env?.primarySlug || env?.readScopes?.[0]?.slug);
    if (scope && slug && !scope.allowed.has(slug)) return null;
    if (!slug || !registry?.get?.(slug)) return null;
    if (opts.write) {
      const entry = registry.get(slug);
      if (entry && !this._canWriteGraphForTool(entry, scope, speaker)) return null;
    }
    const active = registry.getActiveSlug?.();
    if (slug === active && !opts.force) return null;
    return slug;
  }

  _resolveWritableGraphForTool(project) {
    if (!this.learner?.db) return { error: 'Graph writer not available' };
    const registry = this._graphRegistry;
    const scope = this._scopedGraphAccess();
    const speaker = scope?.speaker || this._resolveGraphSpeaker();
    const env = scope?.env || this._ctx()?.memoryEnvelope || this._currentMemoryEnvelope || null;
    const defaultWriteSlug = env?.writeScopes?.defaultSlug || null;

    if (project) {
      const scopedSlug = this._resolveGraphSlugForTool(project, { write: true, force: true });
      const scopedDb = scopedSlug ? this._getScopedToolDb(scopedSlug) : null;
      if (scopedDb) return { db: scopedDb, slug: scopedSlug };
      if (!scope?.strict && speaker.isOperator && this.learner._sharedDbs?.[project]) {
        return { db: this.learner._sharedDbs[project], slug: project };
      }
      return { error: `Graph "${project}" not found or not writable from this session.` };
    }

    // When a scoped session defines a write target, never silently fall back to the active default graph
    // if that target is missing, unwritable, or unavailable.
    if (defaultWriteSlug && registry?.get?.(defaultWriteSlug)) {
      const entry = registry.get(defaultWriteSlug);
      if (!this._canWriteGraphForTool(entry, scope, speaker)) {
        return { error: `Graph "${defaultWriteSlug}" is read-only for this session.` };
      }
      const active = registry.getActiveSlug?.();
      if (defaultWriteSlug === active) {
        return { db: this.learner.db, slug: defaultWriteSlug };
      }
      const scopedDb = this._getScopedToolDb(defaultWriteSlug);
      if (!scopedDb) {
        return { error: `Graph "${defaultWriteSlug}" database unavailable.` };
      }
      return { db: scopedDb, slug: defaultWriteSlug };
    }

    // Non-operators without a scoped write target must never fall through to the global active/default graph
    // when an explicit user identity is present (and has a scoped user graph or cross-user restriction).
    // Note: if `speaker.userId` is null (e.g. legacy single-graph unit test without scoped envelopes),
    // preserve the existing rule-write guard on `this.learner.db`.
    if (!speaker.isOperator && speaker.userId) {
      const activeSlug = this._activeGraphSlug();
      const activeEntry = activeSlug ? registry?.get?.(activeSlug) : null;
      if (activeEntry && !this._canWriteGraphForTool(activeEntry, scope, speaker)) {
        return { error: `Graph "${activeSlug}" is read-only for this user.`, blocked: true };
      }
    }

    return { db: this.learner.db, slug: this._activeGraphSlug() };
  }

  _getScopedToolDb(slug) {
    if (!slug) return null;
    if (this.learner?.getGraphDb) return this.learner.getGraphDb(slug);
    return null;
  }

  _activeGraphSlug() {
    return this._graphRegistry?.getActiveSlug?.() || null;
  }

  _graphResultMeta(slug = null) {
    const graph = slug || this._activeGraphSlug();
    if (!graph) return {};
    const entry = this._graphRegistry?.get?.(graph);
    return { graph, ...(entry?.name ? { graphName: entry.name } : {}) };
  }

  async _withScopedGraphForTool(slug, fn) {
    const registry = this._graphRegistry;
    const entry = registry?.get?.(slug);
    const dbPath = registry?.getDbPath?.(slug);
    if (!dbPath) return { error: `Graph "${slug}" not found` };
    const { GraphContext } = require('../graph/context');
    const scopedGraph = new GraphContext({ ...this.config, graphDbPath: dbPath }, this.log);
    try {
      if (!scopedGraph.init()) return { error: `Could not open graph "${slug}"` };
      const result = await _toolGraphScope.run(
        { owner: this, graph: scopedGraph },
        () => graphEvents.withGraph({ graph: slug }, () => fn(entry, scopedGraph)),
      );
      if (result && typeof result === 'object' && !result.error) {
        result.graph = slug;
        if (entry?.name) result.graphName = entry.name;
      }
      return result;
    } finally {
      try { scopedGraph.close(); } catch {}
    }
  }

  _getBuiltinToolHandlers() {
    if (!this._builtinToolHandlers) {
      this._builtinToolHandlers = buildBuiltinToolHandlers(this);
    }
    return this._builtinToolHandlers;
  }

  async _executeToolDirect(normalizedName, input) {
    this.log.debug(`Executing tool: ${normalizedName}`, JSON.stringify(input).substring(0, 200));
    // Abort guard: refuse destructive tools if the user already hit stop.
    const DESTRUCTIVE = new Set(['write_file', 'edit_file', 'exec', 'save_tool', 'web_serve', 'patch_file', 'run_tests', 'bg_kill']);
    if (DESTRUCTIVE.has(normalizedName) && this._currentAbortSignal()?.aborted) {
      return { error: 'Aborted by user — tool execution skipped.' };
    }
    try {
      const builtinHandler = this._getBuiltinToolHandlers()[normalizedName];
      if (builtinHandler) return await builtinHandler(input || {});

      switch (normalizedName) {
        case 'exec':
          return await this._execTool(input);
        case 'message_send':
          return await this._messageSendTool(input);
        case 'message_react':
          return await this._messageReactTool(input);
        case 'message_edit':
          return await this._messageEditTool(input);
        case 'message_read':
          return await this._messageReadTool(input);
        case 'graph_query':
          return await this._graphQueryTool(input);
        case 'query_about':
          return await this._queryAboutTool(input);
        case 'graph_update':
          return this._graphUpdateTool(input);
        case 'graph_diff':
          return this._graphDiffTool(input);
        // note_discovery → falls through to plugin dispatch (spore-code).
        case 'graph_delete':
          return this._graphDeleteTool(input);
        case 'delegate_task':
          return await this._delegateTask(input);
        case 'task_status':
          return await this._taskStatusTool(input);
        case 'task_cancel':
          return this._taskCancelTool(input);
        case 'task_update':
          return this._taskUpdateTool(input);
        case 'web_search':
          return await this._webSearchTool(input);
        case 'web_fetch':
          return await this._webFetchTool(input);
        case 'read_file':
          return this._readFileTool(input);
        case 'write_file':
          return this._writeFileTool(input);
        case 'edit_file':
          return this._editFileTool(input);
        case 'grep':
          return this._grepTool(input);
        case 'glob':
          return this._globTool(input);
        case 'list_dir':
          return this._listDirTool(input);
        case 'server_read_file':
          return this._serverReadFileTool(input);
        case 'server_grep':
          return this._serverGrepTool(input);
        case 'server_glob':
          return this._serverGlobTool(input);
        case 'server_list_dir':
          return this._serverListDirTool(input);
        case 'read_many_files':
          return this._readManyFilesTool(input);
        case 'git_status':
          return await this._gitStatusTool(input);
        case 'git_diff':
          return await this._gitDiffTool(input);
        case 'patch_file':
          return await this._patchFileTool(input);
        case 'run_tests':
          return await this._runTestsTool(input);
        case 'bg_list':
          return this._bgListTool();
        case 'bg_tail':
          return this._bgTailTool(input);
        case 'bg_kill':
          return this._bgKillTool(input);
        case 'session_status':
          return this._sessionStatusTool();
        case 'workflow_status':
          return this._workflowStatusTool();
        case 'sessions_list':
          return this._sessionsListTool();
        case 'conversation_search':
          return this._conversationSearchTool(input);
        case 'memory_history':
          return this._memoryHistoryTool(input);
        case 'memory_doctor':
          return this._memoryDoctorTool(input);
        case 'memory_rollback':
          return this._memoryRollbackTool(input);
        case 'settings_read':
          return this._settingsReadTool(input);
        case 'env_manage':
          return await this._envManageTool(input);
        case 'web_serve':
          return this._webServeTool(input);
        // `browser` is provided by the browser-core plugin
        // (plugins/browser-core/), which routes to backend plugins
        // (zendriver, playwright). The plugin manager dispatches it
        // automatically — no in-core case needed.
        case 'analyze_media':
          return await this._analyzeTool(input);
        case 'analyze_image':
          return await this._analyzeMediaTool('image', input);
        case 'analyze_video':
          return await this._analyzeMediaTool('video', input);
        case 'analyze_audio':
          return await this._analyzeMediaTool('audio', input);
        case 'view_image':
          return this._viewImageTool(input);
        case 'self_edit':
          return await this._selfEditTool(input);
        case 'save_tool':
          return this._saveToolTool(input);
        case 'list_custom_tools':
          return this._listCustomTools();
        case 'sleep': {
          const secs = Math.max(1, Math.min(input.seconds || 5, 60));
          const reason = input.reason || 'waiting';
          await new Promise(r => setTimeout(r, secs * 1000));
          return { slept: secs, reason };
        }
        case 'notify_user':
          return await this._notifyUserTool(input);

        // Self-scheduling
        case 'schedule_wakeup':
          return this._scheduleWakeupTool(input);
        case 'list_wakeups':
          return this._listWakeupsTool(input);
        case 'cancel_wakeup':
          return this._cancelWakeupTool(input);

        // Persistent task list
        case 'task_create':
          return this._tasklistCreateTool(input);
        case 'task_progress':
          return this._tasklistProgressTool(input);
        case 'task_list':
          return this._tasklistListTool(input);
        case 'task_get':
          return this._tasklistGetTool(input);

        // Log monitoring
        case 'log_watch':
          return await this._logWatchTool(input);
        case 'log_watch_list':
          return this._logWatchListTool();
        case 'log_watch_stop':
          return this._logWatchStopTool(input);

        // Structured question to the operator
        case 'ask_user':
          return await this._askUserTool(input);

        case 'spore_list':
          return await this._sporeListTool(input);
        case 'spore_message':
          return await this._sporeMessageTool(input);
        case 'spore_graph':
          return await this._sporeGraphTool(input);
        case 'spore_manage':
          return await this._sporeManageTool(input);

        case 'remote_exec':
          return await this._remoteExecTool(input);
        case 'remote_tail':
          return await this._remoteTailTool(input);
        case 'remote_tmux_kill':
          return await this._remoteTmuxKillTool(input);
        case 'remote_read_file':
          return await this._remoteReadFileTool(input);
        case 'remote_write_file':
          return await this._remoteWriteFileTool(input);
        case 'ssh_tunnel':
          return await this._sshTunnelTool(input);
        case 'startup_tasks':
          return this._startupTasksTool(input);
        case 'data_poller':
          return await this._dataPollerTool(input);
        case 'webapp_request':
          return await this._webappRequestTool(input);

        case 'skill_lookup':
          return this._skillLookupTool(input);
        case 'skill_update':
          return this._skillUpdateTool(input);

        default: {
          if (this._pluginManager) {
            // Plugin tools and middleware get the full per-session tool context
            // so they can read platform / sessionToken / projectContext / userId
            // without falling back to the host's _current* legacy fields.
            //
            // sessionKey lives in the AsyncLocalStorage set by the outer
            // executeTool() — the bare local variable is only in scope
            // there. Pull it via _ctx() so this fallback works regardless
            // of the call path.
            const ctx0 = this._ctx();
            const sessionKey = ctx0?.sessionKey || null;
            const sessionCtx = (sessionKey && this._sessionContexts?.get(sessionKey)) || {};
            const pluginResult = await this._pluginManager.executePluginTool(normalizedName, input, {
              sessionKey,
              trigger:        ctx0.trigger        ?? sessionCtx.trigger        ?? this._currentTrigger ?? null,
              channelId:      ctx0.channelId      ?? sessionCtx.channelId      ?? this._currentChannelId ?? null,
              platform:       ctx0.platform       ?? sessionCtx.platform       ?? this._currentPlatform ?? null,
              userId:         ctx0.userId         ?? sessionCtx.userId         ?? this._currentUserId ?? null,
              userName:       ctx0.userName       ?? sessionCtx.userName       ?? this._currentUserName ?? null,
              userRole:       ctx0.userRole       ?? sessionCtx.userRole       ?? this._currentUserRole ?? null,
              userMessage:    ctx0.userMessage    ?? sessionCtx.userMessage    ?? this._currentUserMessage ?? null,
              sessionToken:   ctx0.sessionToken   ?? sessionCtx.sessionToken   ?? this._currentSessionToken ?? null,
              sessionCookieName: ctx0.sessionCookieName ?? sessionCtx.sessionCookieName ?? this._currentSessionCookieName ?? null,
              projectContext: ctx0.projectContext ?? sessionCtx.projectContext ?? this._currentProjectContext ?? null,
              memoryEnvelope: ctx0.memoryEnvelope ?? sessionCtx.memoryEnvelope ?? this._currentMemoryEnvelope ?? null,
              designContext: ctx0.designContext ?? sessionCtx.designContext ?? null,
              selfView: !!this.config.srcEditable && !this._selfEditVerdict(),
              allowedTools: ctx0.allowedTools ?? sessionCtx.allowedTools ?? null,
              abortSignal:    ctx0.abortSignal    ?? sessionCtx.abortSignal    ?? this._abortSignal ?? null,
              onStatus: ctx0.onStatus ?? sessionCtx.onStatus ?? null,
            });
            if (pluginResult !== null) return pluginResult;
          }
          return { error: `Unknown tool: ${normalizedName}` };
        }
      }
    } catch (e) {
      this.log.error(`Tool ${normalizedName} failed:`, e.message);
      return { error: e.message };
    }
  }

  /**
   * Execute a shell command
   */
  async _execTool(input) {
    const command = String(this._toolFirstDefined(input, ['command', 'cmd', 'shell_command', 'shellCommand']) || '');
    const lean = harnessProfile.isLean(this.config);
    const { workdir, timeout = (lean ? harnessProfile.LEAN_EXEC_DEFAULT_MS : 30000) } = input;
    if (!command) return { error: 'command is required' };
    const effectiveTimeout = Math.min(Number(timeout) || 30000, lean ? harnessProfile.LEAN_EXEC_MAX_MS : 600000);

    const processKillBlock = this._broadProcessKillBlock(command);
    if (processKillBlock) return processKillBlock;

    const crontabBlock = this._directCrontabMutationBlock(command);
    if (crontabBlock) return crontabBlock;

    const credentialAutomationBlock = this._credentialAutomationCommandBlock(command);
    if (credentialAutomationBlock) return credentialAutomationBlock;

    // Check for dangerous patterns
    for (const pattern of this.dangerousPatterns) {
      if (pattern.test(command)) {
        return { error: `Blocked: command matches dangerous pattern (${pattern.source})` };
      }
    }

    // Package install vetting — check registries before allowing installs.
    // Operators can tune this in Settings -> Security policy.
    const parsedPkgs = parseInstallCommand(command);
    const packageInstallSecurity = this._packageInstallSecurityMode();
    if (packageInstallSecurity !== 'off' && parsedPkgs && parsedPkgs.length > 0) {
      try {
        const vetResult = await vetPackages(parsedPkgs);
        if (!vetResult.allowed) {
          const blockedNames = vetResult.results.filter(r => r.risk === RISK_LEVEL.BLOCK).map(r => r.name);
          const warnOnly = packageInstallSecurity === 'warn';
          this.log.warn(`[package-vet] ${warnOnly ? 'WARN-ONLY' : 'BLOCKED'} install: ${blockedNames.join(', ')}`);
          {
            const ctx = this._ctx?.() || {};
            const channelId = ctx.channelId ?? this._currentChannelId;
            const platform = ctx.platform ?? this._currentPlatform ?? null;
            if (this._agent && channelId) {
              try {
                const gateway = this.platformManager?.getGateway(platform);
                if (gateway?.sendMessage) {
                  gateway.sendMessage(channelId,
                    warnOnly
                      ? `⚠️ **Package install warning**\n${vetResult.summary}\n\nProceeding because package install security is set to warn-only.`
                      : `🛡️ **Package install blocked**\n${vetResult.summary}\n\n${PACKAGE_VET_HARD_BLOCK_ADVICE}`);
                }
              } catch (e) { this.log.warn('[tools] getGateway failed: ' + e.message); }
            }
          }
          if (warnOnly) {
            // Proceed to execution below. The warning is visible in channel
            // logs and server logs, but the operator chose this policy.
          } else {
            return {
              error: `Package install blocked by security vetting:\n${vetResult.summary}\n${PACKAGE_VET_HARD_BLOCK_ADVICE}`,
              reason: 'package_security_vetting_block',
              blocked: true,
              policy: 'hard_block',
              vetResults: vetResult.results,
            };
          }
        }
        if (vetResult.allowed && vetResult.warned > 0) {
          this.log.warn(`[package-vet] Install warnings: ${vetResult.summary}`);
          const ctx = this._ctx?.() || {};
          const channelId = ctx.channelId ?? this._currentChannelId;
          const platform = ctx.platform ?? this._currentPlatform ?? null;
          if (this._agent && channelId) {
            try {
              const gateway = this.platformManager?.getGateway(platform);
              if (gateway?.sendMessage) {
                gateway.sendMessage(channelId,
                  `⚠️ **Package install warning**\n${vetResult.summary}\nProceeding anyway.`);
              }
            } catch (e) { this.log.warn('[tools] getGateway failed: ' + e.message); }
          }
        }
      } catch (vetErr) {
        this.log.warn(`[package-vet] Vetting failed, allowing install: ${vetErr.message}`);
      }
    }

    // Block exec from modifying framework files during lull/background triggers
    const frameworkWritePattern = /(?:sed\s+-i|tee|cp\s|mv\s|>\s*|>>|node\s+-e.*writeFile|echo\s.*>).*\/app\/(?:agent|discord|context|tools|config|sessions|learner|feed|gateway|maintainer|embedder|spore|persona)\.(js|json)/;
    if (frameworkWritePattern.test(command)) {
      const trigger = this._ctx?.()?.trigger ?? this._currentTrigger;
      if (!trigger || trigger === 'lull') {
        return { error: `Blocked: cannot modify framework files via exec during a ${trigger || 'background'} trigger. Only allowed when a user directly asks. Prefer edit_file for framework changes.` };
      }
    }

    const defaultWorkdir = this.config.workspacePath || process.cwd();

    // Sanitized env: child processes get PATH, caches, and language dirs
    // but never API keys or tokens.
    const SENSITIVE_PATTERN = /KEY|TOKEN|SECRET|PASS|CREDENTIALS|AUTH/i;
    const SAFE_OVERRIDES = ['PATH', 'HOME', 'USER', 'LANG', 'TERM', 'NODE_ENV', 'TMPDIR', 'WORKSPACE'];
    const safeEnv = {
      HOME: process.env.HOME || '/home/spore',
      PATH: process.env.PATH,
      TERM: 'xterm',
      LANG: process.env.LANG || 'en_US.UTF-8',
      NODE_ENV: process.env.NODE_ENV || 'production',
      WORKSPACE: this.config.workspacePath || process.cwd(),
      USER: process.env.USER || 'spore',
      TMPDIR: '/tmp',
    };
    for (const [k, v] of Object.entries(process.env)) {
      if (SAFE_OVERRIDES.includes(k) || safeEnv[k]) continue;
      if (SENSITIVE_PATTERN.test(k)) continue;
      safeEnv[k] = v;
    }

    const abortSignal = this._currentAbortSignal();

    // Check process cap before spawning
    const alive = this._reapProcesses();
    if (alive >= this._maxChildProcesses) {
      return { error: `Process limit reached (${alive}/${this._maxChildProcesses} alive). Wait for running commands to finish or stop background processes before running more.` };
    }

    try {
      const result = await new Promise((resolve, reject) => {
        const child = execCb(command, {
          cwd: workdir || defaultWorkdir,
          timeout: effectiveTimeout,
          maxBuffer: 1024 * 1024,
          encoding: 'utf8',
          env: safeEnv,
        }, (err, stdout, stderr) => {
          this._trackedPids.delete(child.pid);
          if (err) { err.stdout = stdout; err.stderr = stderr; reject(err); }
          else resolve({ stdout, stderr });
        });

        this._trackedPids.add(child.pid);

        if (abortSignal) {
          if (abortSignal.aborted) {
            try { child.kill('SIGTERM'); } catch (e) { this.log.warn('[tools] child.kill failed: ' + e.message); }
            this._trackedPids.delete(child.pid);
            reject(new Error('Aborted by user.'));
            return;
          }
          const onAbort = () => {
            try { child.kill('SIGTERM'); } catch (e) { this.log.warn('[tools] child.kill failed: ' + e.message); }
            setTimeout(() => { try { child.kill('SIGKILL'); } catch (e) { this.log.warn('[tools] child.kill failed: ' + e.message); } }, 2000).unref?.();
            // Answer now. The shell is gone, but a grandchild (a sleep, a server) can
            // hold the output pipe open and keep the callback waiting for minutes.
            this._trackedPids.delete(child.pid);
            reject(new Error('Aborted by user.'));
          };
          abortSignal.addEventListener('abort', onAbort, { once: true });
          child.on('exit', () => abortSignal.removeEventListener('abort', onAbort));
        }
      });

      const output = (result.stdout || '') + (result.stderr ? '\n[stderr] ' + result.stderr : '');
      const truncated = output.length > 10000
        ? output.substring(0, 10000) + '\n... [truncated]'
        : output;

      const aptMatch = command.match(/(?:apt-get|apt)\s+install\s+(?:-[yq]+\s+)*(?:--no-install-recommends\s+)?(.+)/);
      if (aptMatch) {
        try {
          const pkgs = aptMatch[1].replace(/\s+/g, '\n').split('\n').filter(p => p && !p.startsWith('-'));
          const manifest = path.join(this.config.workspacePath || process.cwd(), '.apt-packages');
          const existing = fs.existsSync(manifest) ? fs.readFileSync(manifest, 'utf8').split('\n').filter(Boolean) : [];
          const merged = [...new Set([...existing, ...pkgs])];
          fs.writeFileSync(manifest, merged.join('\n') + '\n');
        } catch (e) { this.log.warn('[tools] replace failed: ' + e.message); }
      }

      return { output: truncated };
    } catch (e) {
      if (abortSignal?.aborted) return { error: 'Aborted by user.' };
      if (e.killed) return { error: `Command timed out after ${effectiveTimeout}ms` };

      const stderr = e.stderr?.toString() || '';
      const stdout = e.stdout?.toString() || '';
      return {
        error: `Exit code ${e.code || e.status || 1}`,
        stderr: stderr.substring(0, 2000),
        stdout: stdout.substring(0, 2000),
      };
    }
  }

  _credentialAutomationCommandBlock(command) {
    if (this._credentialGuardModeValue() !== 'block') return null;
    const c = String(command || '');
    const compact = c.replace(/\\\r?\n/g, ' ').replace(/\s+/g, ' ').trim();
    const lower = compact.toLowerCase();
    const usesSshpass = /\bsshpass\b/.test(lower);
    const inlineExpectPassword = /\bexpect\b/.test(lower) &&
      /\b(?:ssh|scp|sftp)\b/.test(lower) &&
      /\b(?:password|passphrase|sendline|send --|send\s+["']?[^"']*(?:\\r|\\n)?)\b/.test(lower);
    const inlinePexpectPassword = /\bpexpect\b/.test(lower) &&
      /\b(?:ssh|scp|sftp)\b/.test(lower) &&
      /\b(?:password|passphrase|sendline)\b/.test(lower);
    if (!usesSshpass && !inlineExpectPassword && !inlinePexpectPassword) return null;
    return {
      error: 'Blocked: scripted SSH password automation is not allowed. Use saved SSH credentials/sidecar, key-based auth, or ask the user to configure the credential explicitly.',
      command: c,
      guidance: 'Do not work around package vetting or credential prompts by writing expect/pexpect/sshpass flows. They are brittle and can expose passwords in process lists, logs, or files.',
      blocked: true,
      reason: 'scripted_password_auth',
    };
  }

  _broadProcessKillBlock(command) {
    const c = String(command || '');
    const normalized = c.replace(/\s+/g, ' ').replace(/\/{2,}/g, '/').trim();
    const lower = normalized.toLowerCase();
    const broadNodeKill = [
      /\btaskkill\b[^|;&]*\/(?:f|force)\b[^|;&]*\/im\s+node(?:\.exe)?\b/i,
      /\btaskkill\b[^|;&]*\/im\s+node(?:\.exe)?\b[^|;&]*\/(?:f|force)\b/i,
      /\bget-process\b[^|;&]*(?:^|\s)-name\s+node\b[^|;&]*\|\s*stop-process\b[^|;&]*(?:^|\s)-force\b/i,
      /\bstop-process\b[^|;&]*(?:^|\s)-name\s+node\b[^|;&]*(?:^|\s)-force\b/i,
      /\bpkill\b[^|;&]*\bnode\b/i,
      /\bkillall\b[^|;&]*\bnode\b/i,
      /\bwmic\b[^|;&]*\bnode\.exe\b[^|;&]*\bdelete\b/i,
    ];
    if (!broadNodeKill.some(re => re.test(normalized))) return null;
    return {
      error: 'Blocked: broad Node process kill is not allowed.',
      command: c,
      guidance: [
        'Do not kill every node process on the machine.',
        'Use `bg_list`/`bg_kill` for managed Persona Code processes, or identify the specific process bound to the target port and ask before killing it.',
        'If the user explicitly wants all Node processes terminated, ask for confirmation and explain the blast radius first.',
      ].join(' '),
      blocked: true,
      reason: 'broad_node_process_kill',
      matched: lower.includes('node') ? 'node' : null,
    };
  }

  _directCrontabMutationBlock(command) {
    const c = String(command || '');
    const normalized = c.replace(/\\\r?\n/g, ' ').replace(/\s+/g, ' ').trim();
    const crontabCall = /(?:^|[;&|]\s*)(?:sudo\s+)?(?:\/usr\/(?:local\/bin\/)?crontab|crontab)\b([^;&|]*)/gi;
    let match;
    while ((match = crontabCall.exec(normalized))) {
      const args = String(match[1] || '').trim();
      if (!args) continue;
      const readsOnly =
        /^-l(?:\s|$)/.test(args)
        || /^-u\s+\S+\s+-l(?:\s|$)/.test(args)
        || /^--?(?:help|version)(?:\s|$)/.test(args)
        || /^-[hV](?:\s|$)/.test(args);
      if (readsOnly) continue;
      return {
        error: 'Blocked: direct crontab mutation through exec is disabled because it can replace and delete unrelated scheduled jobs. Use the cron tool with action:"install" or action:"remove" so jobs are merged safely.',
        command: c,
        guidance: 'Call cron { action:"install", name:"job-name", entry:"..." } to upsert one job without clobbering the rest of the crontab. Call cron { action:"list" } first to inspect existing jobs.',
        blocked: true,
        reason: 'direct_crontab_mutation',
      };
    }
    return null;
  }

  /**
   * Send a message through an installed channel gateway.
   */
  async _messageSendTool(input) {
    const { content, filePath } = input;
    const targetMeta = this._resolveMessageTargetMeta(input);
    const resolvedTarget = targetMeta.target;
    const hasExplicitTarget = Boolean(input.target || input.channelId);

    if (targetMeta.platform === 'web' && !hasExplicitTarget) {
      const fileHint = filePath
        ? ` Reply in normal assistant text with this path so the web UI can render it inline: ${filePath}`
        : ' Reply in normal assistant text instead of using message_send.';
      return {
        error: `Web chat does not use message_send for the current conversation.${fileHint}`,
        filePath: filePath || null,
        suggested_reply: filePath || content || '',
      };
    }

    if (this.platformManager) {
      const result = await this.platformManager.sendMessage({ target: resolvedTarget, content, filePath, platform: targetMeta.platform });
      if (!result?.error) return result;
      return result;
    }

    if (!this.discord) {
      return { error: 'No messaging gateway available' };
    }

    try {
      const legacyChannelId = targetMeta.id;
      if (!legacyChannelId) return { error: 'No target specified and no current conversation available' };
      const channel = await this.discord.channels.fetch(legacyChannelId);
      if (!channel) return { error: `Channel ${legacyChannelId} not found` };

      // If a file is attached, send it with the message
      if (filePath) {
        const path = require('path');
        if (!require('fs').existsSync(filePath)) {
          return { error: `File not found: ${filePath}` };
        }
        const sendOpts = { files: [{ attachment: filePath, name: path.basename(filePath) }] };
        if (content) sendOpts.content = content;
        const msg = await channel.send(sendOpts);
        return { sent: 1, messages: [{ messageId: msg.id, channelId: msg.channelId }] };
      }

      // Chunk long messages (text only)
      const chunks = this._chunkMessage(content || '');
      const results = [];

      for (const chunk of chunks) {
        const msg = await channel.send(chunk);
        results.push({ messageId: msg.id, channelId: msg.channelId });
      }

      return { sent: results.length, messages: results };
    } catch (e) {
      return { error: `Failed to send: ${e.message}` };
    }
  }

  _chunkMessage(text, maxLen = 2000) {
    if (!text || text.length <= maxLen) return [text || ''];
    const chunks = [];
    let remaining = text;
    while (remaining.length > 0) {
      if (remaining.length <= maxLen) { chunks.push(remaining); break; }
      let splitAt = remaining.lastIndexOf('\n', maxLen);
      if (splitAt < maxLen * 0.3) splitAt = remaining.lastIndexOf(' ', maxLen);
      if (splitAt < maxLen * 0.3) splitAt = maxLen;
      chunks.push(remaining.substring(0, splitAt));
      remaining = remaining.substring(splitAt).replace(/^\n/, '');
    }
    return chunks;
  }

  /**
   * Deliver a notification to the user across all active gateways.
   * Works from any context: invoke, proactive, DM, or channel.
   */
  async _notifyUserTool(input) {
    const { message, source, urgent } = input;
    if (!message) return { error: 'message is required' };

    const agentName = this.config.displayName || this.config.agentId || 'Persona';
    const prefix = source ? `[${source}] ` : '';
    const fullMessage = `${prefix}${message}`;
    const delivered = [];

    // 1. Web panel — broadcast a notification via WebSocket
    if (this.gateway?.broadcast) {
      try {
        this.gateway.broadcast({
          type: 'notification',
          from: agentName,
          source: source || null,
          message,
          urgent: !!urgent,
          timestamp: new Date().toISOString(),
        });
        delivered.push('web-panel');
      } catch (e) {
        this.log.warn(`[notify_user] Web broadcast failed: ${e.message}`);
      }
    }

    // 2. Plugin channel gateways — each channel plugin decides which recent
    // targets are appropriate for notifications.
    if (this.platformManager) {
      const channelDeliveries = await this.platformManager.notifyUser(fullMessage, { source, urgent });
      delivered.push(...channelDeliveries);
    }

    if (delivered.length === 0) {
      return { error: 'No delivery channels available — no connected web panel or plugin channel targets found.' };
    }

    // Persist to web session history so notifications survive page refresh
    if (this._sessions) {
      try {
        const webUser = this.gateway?._getActiveWebUser?.() || 'operator';
        const sessionKey = this._sessions.constructor.buildKey('web:control-panel', true, webUser);
        const notifText = `[NOTIFICATION${source ? ` from ${source}` : ''}] ${message}`;
        this._sessions.addMessage(sessionKey, 'notification', notifText);
      } catch (e) {
        this.log.warn(`[notify_user] Failed to persist notification to session: ${e.message}`);
      }
    }

    this.log.info(`[notify_user] Delivered to ${delivered.length} channel(s): ${delivered.join(', ')}`);
    return { delivered, channels: delivered.length };
  }

  /**
   * React to a message with an emoji
   */
  async _messageReactTool(input) {
    const { messageId, emoji } = input;
    const targetMeta = this._resolveMessageTargetMeta(input);
    if (this.platformManager) {
      const result = await this.platformManager.reactToMessage({ target: targetMeta.target, messageId, emoji, platform: targetMeta.platform });
      if (!result?.error) return result;
      return result;
    }
    if (!this.discordGateway) return { error: 'No channel gateway available for reactions' };
    if (!targetMeta.id) return { error: 'No target specified and no current conversation available' };
    return await this.discordGateway.reactToMessage(targetMeta.id, messageId, emoji);
  }

  /**
   * Edit a previously sent message
   */
  async _messageEditTool(input) {
    const { messageId, content } = input;
    const targetMeta = this._resolveMessageTargetMeta(input);
    if (this.platformManager) {
      const result = await this.platformManager.editMessage({ target: targetMeta.target, messageId, content, platform: targetMeta.platform });
      if (!result?.error) return result;
      return result;
    }
    if (!this.discordGateway) return { error: 'No channel gateway available for message edits' };
    if (!targetMeta.id) return { error: 'No target specified and no current conversation available' };
    return await this.discordGateway.editMessage(targetMeta.id, messageId, content);
  }

  /**
   * Read messages from a channel plugin
   */
  async _messageReadTool(input) {
    const { limit = 10 } = input;
    const targetMeta = this._resolveMessageTargetMeta(input);

    if (this.platformManager) {
      const result = await this.platformManager.readMessages({ target: targetMeta.target, limit, platform: targetMeta.platform });
      if (!result?.error) return result;
      return result;
    }

    if (!this.discord) {
      return { error: 'No messaging gateway available' };
    }

    try {
      const legacyChannelId = targetMeta.id;
      if (!legacyChannelId) return { error: 'No target specified and no current conversation available' };
      const channel = await this.discord.channels.fetch(legacyChannelId);
      if (!channel) return { error: `Channel ${legacyChannelId} not found` };

      const messages = await channel.messages.fetch({ limit: Math.min(limit, 50) });

      const result = [...messages.values()].reverse().map(msg => ({
        messageId: msg.id,
        author: msg.author.displayName || msg.author.username,
        authorId: msg.author.id,
        isBot: msg.author.bot,
        content: msg.content.substring(0, 500),
        timestamp: msg.createdAt.toISOString(),
        attachments: msg.attachments.size,
        reactions: [...msg.reactions.cache.values()].map(r => ({
          emoji: r.emoji.name,
          count: r.count,
        })),
      }));

      return { messages: result, count: result.length };
    } catch (e) {
      return { error: `Failed to read: ${e.message}` };
    }
  }

  /**
   * Query the knowledge graph
   */
  async _graphQueryTool(input = {}) {
    if (!this.graph) {
      return { error: 'Graph context not available' };
    }

    const graph = input.graph ? String(input.graph).trim() : null;
    const project = input.project ? String(input.project).trim() : null;
    if (graph && project && graph !== project) {
      return { error: `Conflicting graph selectors: graph="${graph}" and project="${project}". Use only graph.` };
    }

    const rawTargetGraph = graph || project || null;
    const targetGraph = rawTargetGraph
      ? (this._graphRegistry?.get?.(rawTargetGraph)?.slug || rawTargetGraph)
      : null;
    const scopedAccess = this._scopedGraphAccess();
    const speaker = scopedAccess?.speaker || this._resolveGraphSpeaker();
    if (targetGraph && scopedAccess && !scopedAccess.allowed.has(targetGraph)) {
      return {
        error: `Graph "${targetGraph}" is outside this scoped session. Available scoped graphs: ${[...scopedAccess.allowed].join(', ') || '(none)'}.`,
        scoped: true,
      };
    }
    if (targetGraph && !scopedAccess && (speaker.hasIdentity || speaker.isOperator) && this._graphRegistry?.get) {
      const targetEntry = this._graphRegistry.get(targetGraph);
      if (targetEntry && !_canUserAccessGraphSafe(targetEntry, speaker, this._graphRegistry)) {
        return {
          error: `Graph "${targetGraph}" is not accessible to this user. Use graph_query({ mode: "graphs" }) to list accessible graphs.`,
          scoped: true,
        };
      }
    }
    const query = typeof input.query === 'string' ? input.query.trim() : input.query;
    const normalizedInput = { ...input, query };
    let mode = input.mode || null;
    if (!mode && !input.nodeId && !input.type && (!query || query === '*')) {
      mode = 'overview';
      normalizedInput.mode = mode;
    }

    if (mode === 'graphs') {
      return this._graphQueryGraphs();
    }

    const scopedSlug = this._resolveGraphSlugForTool(targetGraph, { force: !!targetGraph });
    const activeGraphMeta = this._graphResultMeta();
    const structuralModes = new Set(['neighbors', 'walk', 'path', 'community', 'hyperedges']);

    if (mode) {
      const modeGraphSlug = scopedSlug || activeGraphMeta.graph;
      if (this._restrictGeneralKnowledgeForCli(modeGraphSlug) && structuralModes.has(mode)) {
        return {
          error: `mode="${mode}" is unavailable for shared reusable memory in Spore Code CLI sessions.`,
          graph: modeGraphSlug,
        };
      }
      const runMode = async () => {
        switch (mode) {
          case 'overview':   return this._graphQueryOverview(normalizedInput, modeGraphSlug, { cliGeneralKb: this._restrictGeneralKnowledgeForCli(modeGraphSlug) });
          case 'neighbors':  return this._graphQueryNeighbors(normalizedInput);
          case 'walk':       return this._graphQueryWalk(normalizedInput);
          case 'path':       return this._graphQueryPath(normalizedInput);
          case 'community':  return this._graphQueryCommunity(normalizedInput);
          case 'hyperedges': return this._graphQueryHyperedges(normalizedInput);
          default:
            return { error: `Unknown mode "${mode}". Valid: graphs, overview, neighbors, walk, path, community, hyperedges.` };
        }
      };

      if (scopedSlug) {
        try {
          return await this._withScopedGraphForTool(scopedSlug, runMode);
        } catch (e) {
          return { error: `mode="${mode}" failed on graph "${scopedSlug}": ${e.message}` };
        }
      }

      if (targetGraph && this.graph._sharedGraphs?.length > 0 && !structuralModes.has(mode) && !scopedAccess?.strict && speaker.isOperator) {
        return this._graphQuerySharedProject(normalizedInput, targetGraph);
      }

      if (targetGraph && (!speaker.isOperator || !this.graph._sharedGraphs?.some(s => s.slug === targetGraph))) {
        return { error: `Graph "${targetGraph}" not found. Use graph_query({ mode: "graphs" }) to list available graphs.` };
      }

      try {
        const result = await graphEvents.withGraph(activeGraphMeta.graph ? { graph: activeGraphMeta.graph } : null, runMode);
        if (result && typeof result === 'object' && !result.error) Object.assign(result, activeGraphMeta);
        return result;
      } catch (e) {
        return { error: `mode="${mode}" failed: ${e.message}` };
      }
    }

    // Query a legacy ATTACH-style shared project graph (operator only, non-strict scope).
    if (targetGraph && !scopedSlug && this.graph._sharedGraphs?.length > 0 && !scopedAccess?.strict && speaker.isOperator) {
      return this._graphQuerySharedProject(normalizedInput, targetGraph);
    }

    if (targetGraph && !scopedSlug) {
      return { error: `Graph "${targetGraph}" not found. Use graph_query({ mode: "graphs" }) to list available graphs.` };
    }

    if (scopedSlug) {
      try {
        return await this._withScopedGraphForTool(scopedSlug, () => this._graphQueryDefault(normalizedInput, scopedSlug, { cliGeneralKb: this._restrictGeneralKnowledgeForCli(scopedSlug) }));
      } catch (e) {
        return { error: `Graph "${scopedSlug}" query failed: ${e.message}` };
      }
    }

    try {
      const result = await this._graphQueryDefault(normalizedInput, activeGraphMeta.graph, { cliGeneralKb: this._restrictGeneralKnowledgeForCli(activeGraphMeta.graph) });
      if (result && typeof result === 'object' && !result.error) Object.assign(result, activeGraphMeta);
      return result;
    } catch (e) {
      return { error: e.message };
    }
  }

  _graphQuerySharedProject(input, project) {
    const { query, nodeId, type } = input;
    const sg = this.graph._sharedGraphs?.find(s => s.slug === project);
    if (!sg) {
      const available = this.graph._sharedGraphs?.map(s => s.slug).join(', ') || '(none)';
      return { error: `Project "${project}" not found or not a member. Available: ${available}` };
    }

    try {
      if (nodeId) {
        const row = this.graph.db.prepare(`SELECT * FROM ${sg.alias}.nodes WHERE id = ?`).get(nodeId);
        if (!row) return { error: `Node '${nodeId}' not found in project "${project}"` };
        const node = this.graph._hydrateSharedNode(row, sg);
        return { node: this._formatNodeForTool(node), project, graph: project };
      }
      if (query) {
        const results = this.graph._searchSharedGraphs(query, 10);
        const projResults = results.filter(n => n._project === project);
        return {
          nodes: projResults.map(n => this._formatNodeForTool(n)),
          total: projResults.length,
          project,
          graph: project,
        };
      }
      if (type) {
        const rows = this.graph.db.prepare(`SELECT * FROM ${sg.alias}.nodes WHERE type = ? ORDER BY importance DESC LIMIT 20`).all(type);
        const nodes = rows.map(r => this.graph._hydrateSharedNode(r, sg));
        return {
          nodes: nodes.map(n => this._formatNodeBrief(n)),
          total: nodes.length,
          project,
          graph: project,
        };
      }
      return { error: 'Provide query, nodeId, or type for shared project graph query' };
    } catch (e) {
      return { error: `Shared graph query failed: ${e.message}` };
    }
  }

  async _graphQueryDefault(input, eventGraph, opts = {}) {
    const { query, nodeId, type } = input;
    const cliGeneralKb = opts.cliGeneralKb === true;

    if (nodeId) {
      const node = this.graph.getNode(nodeId);
      if (!node) return { error: `Node '${nodeId}' not found` };
      if (cliGeneralKb && !this._cliGeneralKbVisibleNode(node)) {
        return { error: 'Node not found' };
      }
      node.edges = this.graph.getEdges(nodeId);
      graphEvents.emit('change', { op: 'node:accessed', nodeIds: [nodeId], source: 'graph_query', graph: eventGraph });
      return { node: cliGeneralKb ? this._formatCliGeneralKbNodeForTool(node) : this._formatNodeForTool(node) };
    }

    if (type && !query) {
      let nodes = this.graph.getNodesByType(type);
      if (cliGeneralKb) nodes = nodes.filter(n => this._cliGeneralKbVisibleNode(n));
      const shown = nodes.slice(0, 20);
      if (shown.length) graphEvents.emit('change', { op: 'node:accessed', nodeIds: shown.map(n => n.id), source: 'graph_query', graph: eventGraph });
      return {
        nodes: shown.map(n => cliGeneralKb ? this._formatCliGeneralKbNodeBrief(n) : this._formatNodeBrief(n)),
        total: nodes.length,
        ...(cliGeneralKb ? { visibility: 'reusable-shared-memory' } : {}),
      };
    }

    if (query) {
      const q = String(query).trim();
      if (!q || q === '*') return this._graphQueryOverview(input, eventGraph);
      const db = this.graph.db;
      const qLower = q.toLowerCase();
      const exactRows = db.prepare(`
        SELECT DISTINCT n.id FROM nodes n
        LEFT JOIN aliases a ON a.node_id = n.id
        WHERE LOWER(n.id) = ? OR LOWER(n.label) = ? OR LOWER(a.alias) = ?
        LIMIT 5
      `).all(qLower, qLower, qLower);
      if (exactRows.length > 0) {
        let exactNodes = exactRows
          .map(r => this.graph.getNode(r.id))
          .filter(Boolean);
        if (cliGeneralKb) exactNodes = exactNodes.filter(n => this._cliGeneralKbVisibleNode(n));
        for (const n of exactNodes) n.edges = this.graph.getEdges(n.id);
        graphEvents.emit('change', { op: 'node:accessed', nodeIds: exactNodes.map(n => n.id), source: 'graph_query', graph: eventGraph });
        return {
          nodes: exactNodes.map(n => cliGeneralKb ? this._formatCliGeneralKbNodeForTool(n) : this._formatNodeForTool(n)),
          total: exactNodes.length,
          shown: exactNodes.length,
          search: 'exact',
          ...(cliGeneralKb ? { visibility: 'reusable-shared-memory' } : {}),
        };
      }

      const results = await this.graph.hybridSearch(query);
      const cap = 10;
      const visibleResults = cliGeneralKb
        ? results.filter(n => this._cliGeneralKbVisibleNode(n))
        : results;
      const shown = visibleResults.slice(0, cap);
      for (const node of shown) {
        node.edges = this.graph.getEdges(node.id);
      }
      if (shown.length) graphEvents.emit('change', { op: 'node:accessed', nodeIds: shown.map(n => n.id), source: 'graph_query', graph: eventGraph });
      return {
        nodes: shown.map(n => cliGeneralKb ? this._formatCliGeneralKbNodeForTool(n) : this._formatNodeForTool(n)),
        total: visibleResults.length,
        shown: shown.length,
        search: 'hybrid',
        ...(cliGeneralKb ? { visibility: 'reusable-shared-memory' } : {}),
      };
    }

    return this._graphQueryOverview(input, eventGraph, { cliGeneralKb });
  }

  _graphQueryGraphs() {
    const registry = this._graphRegistry;
    const rawGraphs = registry?.list ? registry.list() : [];
    const scopedAccess = this._scopedGraphAccess();
    const speaker = scopedAccess?.speaker || this._resolveGraphSpeaker();
    let graphs = rawGraphs.map(g => this._formatGraphForTool(g, registry));
    if (scopedAccess || this._isCliToolContext()) {
      const env = scopedAccess?.env || this._ctx()?.memoryEnvelope || {};
      const allowed = scopedAccess?.allowed || new Set([
        env.primarySlug,
        env.writeScopes?.defaultSlug,
        ...(Array.isArray(env.readScopes) ? env.readScopes.map(s => s?.slug) : []),
        registry?.getGeneralKnowledgeSlug?.() || 'spore-knowledge-base',
      ].filter(Boolean));
      const isStrictScope = scopedAccess?.strict === true;
      graphs = graphs
        .filter(g => allowed.has(g.slug) || (!scopedAccess && g.role === 'general_kb'))
        .map(g => ({
          slug: g.slug,
          name: g.name,
          role: g.role,
          visibility: g.visibility,
          active: g.active,
          ...(g.role === 'general_kb' ? { description: 'Reusable shared engineering memory.' } : (g.description && !isStrictScope ? { description: g.description } : {})),
          ...(g.role === 'design_kb' ? { description: 'Reusable shared Persona Design memory.' } : {}),
          ...(g.role === 'design-project' ? { description: 'Current Persona Design project memory.' } : {}),
          ...(g.nodeCount !== undefined ? { nodeCount: g.nodeCount } : {}),
        }));
    } else if (speaker.hasIdentity && !speaker.isOperator) {
      const accessible = new Set(
        rawGraphs
          .filter(g => _canUserAccessGraphSafe(g, speaker, registry))
          .map(g => g.slug),
      );
      graphs = graphs.filter(g => accessible.has(g.slug));
    }
    const active = registry?.getActiveSlug?.() || this._activeGraphSlug();
    const generalKnowledgeGraph = registry?.getGeneralKnowledgeSlug?.() || 'spore-knowledge-base';
    const primarySlug = scopedAccess?.env?.writeScopes?.defaultSlug || scopedAccess?.env?.primarySlug || graphs[0]?.slug || active || 'the current graph';
    const hint = scopedAccess?.strict
      ? `Scoped session: omit graph for "${primarySlug}"; explicit graph selectors are limited to the listed scoped graphs.`
      : scopedAccess
        ? (graphs.length > 1
          ? `Omit graph to query the current primary graph ("${primarySlug}"), or pass graph: "<slug>" to explicitly query any listed graph accessible to this user.`
          : `Scoped session: omit graph for "${primarySlug}".`)
        : this._isCliToolContext()
          ? 'Omit graph to query project memory, or pass graph: "<slug>" (e.g. "spore-knowledge-base") to explicitly query any listed graph.'
          : 'Use graph_query({ graph: "spore-knowledge-base", mode: "overview" }) to inspect the General Knowledge Base. Use graph_query({ graph: "<slug>", mode: "overview", limit, offset }) to page through any accessible graph.';
    return {
      mode: 'graphs',
      graphs,
      total: graphs.length,
      active,
      generalKnowledgeGraph,
      hint,
    };
  }

  _formatGraphForTool(graph, registry = this._graphRegistry) {
    const nodeCount = graph.nodeCount ?? graph.stats?.node_count ?? graph.stats?.nodes ?? null;
    const out = {
      slug: graph.slug,
      name: graph.name,
      role: graph.role,
      visibility: _normalizeGraphVisibilitySafe(graph, registry),
      description: graph.description || '',
      protected: graph.protected === true,
      managed: graph.managed === true,
      inspectOnly: graph.inspectOnly === true || graph.activationLocked === true,
      active: graph.active === true,
    };
    if (nodeCount !== null && nodeCount !== undefined) out.nodeCount = nodeCount;
    return out;
  }

  _graphQueryOverview(input = {}, eventGraph = null, opts = {}) {
    const db = this.graph?.db;
    if (!db) return { error: 'Graph context not available' };

    const limit = Math.max(1, Math.min(100, parseInt(input.limit, 10) || 20));
    const offset = Math.max(0, parseInt(input.offset, 10) || 0);
    const type = input.type ? String(input.type).trim() : null;
    const cliGeneralKb = opts.cliGeneralKb === true;

    if (cliGeneralKb) {
      const rowsAll = db.prepare(`
        SELECT id, label, type, description, importance, updated
        FROM nodes
        ORDER BY importance DESC, updated DESC, id ASC
      `).all();
      const visible = rowsAll.filter(n => (!type || n.type === type) && this._cliGeneralKbVisibleNode(n));
      const typeCounts = new Map();
      for (const node of rowsAll.filter(n => this._cliGeneralKbVisibleNode(n))) {
        typeCounts.set(node.type, (typeCounts.get(node.type) || 0) + 1);
      }
      const nodeTypes = [...typeCounts.entries()]
        .map(([nodeType, count]) => ({ type: nodeType, count }))
        .sort((a, b) => b.count - a.count || String(a.type).localeCompare(String(b.type)))
        .slice(0, 50);
      const rows = visible.slice(offset, offset + limit);
      const nextOffset = offset + rows.length < visible.length ? offset + rows.length : null;
      if (rows.length) {
        graphEvents.emit('change', { op: 'node:accessed', nodeIds: rows.map(n => n.id), source: 'graph_query:overview', graph: eventGraph || this._activeGraphSlug() });
      }
      return {
        mode: 'overview',
        total: rowsAll.filter(n => this._cliGeneralKbVisibleNode(n)).length,
        filteredTotal: visible.length,
        nodeTypes,
        nodes: rows.map(n => this._formatCliGeneralKbNodeBrief(n)),
        shown: rows.length,
        limit,
        offset,
        nextOffset,
        done: nextOffset === null,
        visibility: 'reusable-shared-memory',
        hint: nextOffset === null
          ? 'Overview complete.'
          : `More reusable memory is available. Call graph_query({ mode: "overview", limit: ${limit}, offset: ${nextOffset} }) for the next page.`,
      };
    }

    const total = db.prepare('SELECT COUNT(*) AS c FROM nodes').get()?.c || 0;
    const nodeTypes = db.prepare(`
      SELECT type, COUNT(*) AS count
      FROM nodes
      GROUP BY type
      ORDER BY count DESC, type ASC
      LIMIT 50
    `).all();

    const where = type ? 'WHERE type = ?' : '';
    const params = type ? [type] : [];
    const filteredTotal = db.prepare(`SELECT COUNT(*) AS c FROM nodes ${where}`).get(...params)?.c || 0;
    const rows = db.prepare(`
      SELECT id, label, type, description, importance
      FROM nodes
      ${where}
      ORDER BY importance DESC, updated DESC, id ASC
      LIMIT ? OFFSET ?
    `).all(...params, limit, offset);
    const nextOffset = offset + rows.length < filteredTotal ? offset + rows.length : null;

    if (rows.length) {
      graphEvents.emit('change', { op: 'node:accessed', nodeIds: rows.map(n => n.id), source: 'graph_query:overview', graph: eventGraph || this._activeGraphSlug() });
    }
    return {
      mode: 'overview',
      total,
      filteredTotal,
      nodeTypes,
      nodes: rows.map(n => this._formatNodeBrief(n)),
      shown: rows.length,
      limit,
      offset,
      nextOffset,
      done: nextOffset === null,
      hint: nextOffset === null
        ? 'Overview complete.'
        : `More nodes are available. Call graph_query({ mode: "overview", limit: ${limit}, offset: ${nextOffset} }) for the next page.`,
    };
  }

  // ── graph_query mode handlers ────────────────────────────────────────────

  /**
   * Resolve a "node identifier" given by the agent — accepts an exact ID,
   * a label match, or the top hit of a hybrid search. Used by walk/path
   * modes so the agent doesn't have to know the exact ID format.
   */
  async _resolveNodeForQuery(input, key) {
    const direct = input[key];
    if (!direct) return null;
    const db = this.graph.db;
    const exact = db.prepare('SELECT id FROM nodes WHERE id = ?').get(direct);
    if (exact) return exact.id;
    const byLabel = db.prepare('SELECT id FROM nodes WHERE LOWER(label) = ? LIMIT 1').get(String(direct).toLowerCase());
    if (byLabel) return byLabel.id;
    return null;
  }

  /**
   * mode:'neighbors' — 1-hop edges from a node.
   */
  _graphQueryNeighbors(input) {
    const { nodeId, relation_filter } = input;
    if (!nodeId) return { error: 'mode:"neighbors" requires nodeId.' };
    const db = this.graph.db;
    const nodeRow = db.prepare('SELECT id, label, type FROM nodes WHERE id = ?').get(nodeId);
    if (!nodeRow) return { error: `Node "${nodeId}" not found.` };

    const rows = db.prepare(
      'SELECT source, target, type, weight, confidence FROM edges WHERE source = ? OR target = ?'
    ).all(nodeId, nodeId);

    const filter = relation_filter ? String(relation_filter).toLowerCase() : null;
    const labelOf = (id) => {
      const r = db.prepare('SELECT label FROM nodes WHERE id = ?').get(id);
      return r ? r.label : null;
    };

    const neighbors = [];
    for (const e of rows) {
      const otherId = e.source === nodeId ? e.target : e.source;
      const direction = e.source === nodeId ? 'out' : 'in';
      if (filter && !String(e.type || '').toLowerCase().includes(filter)) continue;
      neighbors.push({
        node_id: otherId,
        label: labelOf(otherId) || otherId,
        relation: e.type,
        direction,
        weight: e.weight ?? 1,
        confidence: e.confidence || null,
      });
    }

    graphEvents.emit('change', { op: 'node:accessed', nodeIds: [nodeId, ...neighbors.map(n => n.node_id)], source: 'graph_query:neighbors' });
    return {
      mode: 'neighbors',
      node: { id: nodeRow.id, label: nodeRow.label, type: nodeRow.type },
      neighbors,
      total: neighbors.length,
    };
  }

  /**
   * mode:'walk' — depth-bounded BFS from one or more seeds, rendered as
   * token-budgeted text. Seeds are derived from nodeId or top hits of `query`.
   */
  async _graphQueryWalk(input) {
    const { nodeId, query } = input;
    const depth = Math.max(1, Math.min(4, parseInt(input.depth, 10) || 2));
    const tokenBudget = Math.max(200, Math.min(8000, parseInt(input.token_budget, 10) || 2000));

    let seeds = [];
    if (nodeId) {
      const db = this.graph.db;
      const exact = db.prepare('SELECT id FROM nodes WHERE id = ?').get(nodeId);
      if (!exact) return { error: `Seed nodeId "${nodeId}" not found.` };
      seeds = [exact.id];
    } else if (query) {
      const results = await this.graph.hybridSearch(query);
      seeds = results.slice(0, 3).map(n => n.id);
      if (seeds.length === 0) return { error: `No nodes matched query "${query}".` };
    } else {
      return { error: 'mode:"walk" requires nodeId or query.' };
    }

    const maxNodes = Math.max(20, Math.floor(tokenBudget / 80));
    const { nodes, edges } = this.graph._graphWalkWithEdges(new Set(seeds), depth, maxNodes);

    const text = this._renderSubgraphText(nodes, edges, tokenBudget, new Set(seeds));
    graphEvents.emit('change', { op: 'node:accessed', nodeIds: nodes.map(n => n.id), source: 'graph_query:walk' });
    return {
      mode: 'walk',
      seeds,
      depth,
      token_budget: tokenBudget,
      node_count: nodes.length,
      edge_count: edges.length,
      text,
    };
  }

  /**
   * mode:'path' — bidirectional BFS over edges to find the shortest path
   * between two nodes. Returns an ordered list of hops with relation labels.
   */
  _graphQueryPath(input) {
    const { source_id, target_id } = input;
    const maxHops = Math.max(1, Math.min(20, parseInt(input.max_hops, 10) || 8));
    if (!source_id || !target_id) return { error: 'mode:"path" requires source_id and target_id.' };
    if (source_id === target_id) return { error: 'source_id and target_id are the same node.' };

    const db = this.graph.db;
    const src = db.prepare('SELECT id, label FROM nodes WHERE id = ?').get(source_id);
    const tgt = db.prepare('SELECT id, label FROM nodes WHERE id = ?').get(target_id);
    if (!src) return { error: `source_id "${source_id}" not found.` };
    if (!tgt) return { error: `target_id "${target_id}" not found.` };

    // Bidirectional BFS. Maintain parent pointers from each side; stop
    // when frontiers meet.
    const fromSrc = new Map([[source_id, null]]);  // node -> {parent, edge}
    const fromTgt = new Map([[target_id, null]]);
    let frontierSrc = [source_id];
    let frontierTgt = [target_id];
    let meet = null;

    const expand = (frontier, parents, otherParents) => {
      const next = [];
      for (const n of frontier) {
        const rows = db.prepare(
          'SELECT source, target, type, confidence FROM edges WHERE source = ? OR target = ?'
        ).all(n, n);
        for (const e of rows) {
          const nb = e.source === n ? e.target : e.source;
          if (parents.has(nb)) continue;
          parents.set(nb, { parent: n, edge: { source: e.source, target: e.target, type: e.type, confidence: e.confidence || null } });
          if (otherParents.has(nb)) {
            meet = nb;
            return next;
          }
          next.push(nb);
        }
      }
      return next;
    };

    for (let hop = 0; hop < maxHops && !meet; hop++) {
      // Always expand the smaller frontier first to keep the search balanced.
      if (frontierSrc.length <= frontierTgt.length) {
        frontierSrc = expand(frontierSrc, fromSrc, fromTgt);
      } else {
        frontierTgt = expand(frontierTgt, fromTgt, fromSrc);
      }
      if (meet) break;
      if (frontierSrc.length === 0 && frontierTgt.length === 0) break;
    }

    if (!meet) {
      return {
        mode: 'path',
        source: { id: src.id, label: src.label },
        target: { id: tgt.id, label: tgt.label },
        found: false,
        reason: `No path within ${maxHops} hops.`,
      };
    }

    // Reconstruct: source -> meet via fromSrc, meet -> target via fromTgt.
    const labelOf = (id) => {
      const r = db.prepare('SELECT label FROM nodes WHERE id = ?').get(id);
      return r ? r.label : id;
    };
    const path = [];
    // Walk backward from meet to source.
    let cur = meet;
    while (cur !== source_id) {
      const info = fromSrc.get(cur);
      if (!info) break;
      path.unshift({
        from: info.parent,
        from_label: labelOf(info.parent),
        relation: info.edge.type,
        confidence: info.edge.confidence,
        to: cur,
        to_label: labelOf(cur),
      });
      cur = info.parent;
    }
    // Walk forward from meet to target.
    cur = meet;
    while (cur !== target_id) {
      const info = fromTgt.get(cur);
      if (!info) break;
      // info.parent is the node closer to target; cur is closer to source.
      path.push({
        from: cur,
        from_label: labelOf(cur),
        relation: info.edge.type,
        confidence: info.edge.confidence,
        to: info.parent,
        to_label: labelOf(info.parent),
      });
      cur = info.parent;
    }

    graphEvents.emit('change', { op: 'node:accessed', nodeIds: [source_id, ...path.map(p => p.to), target_id], source: 'graph_query:path' });
    return {
      mode: 'path',
      source: { id: src.id, label: src.label },
      target: { id: tgt.id, label: tgt.label },
      found: true,
      hops: path.length,
      path,
    };
  }

  /**
   * mode:'community' — list all members of a community group. Group IDs
   * are produced by maintainer.runCommunityDetection (Louvain).
   */
  _graphQueryCommunity(input) {
    const { group_id } = input;
    if (group_id === undefined || group_id === null) {
      const available = this._listCommunityGroups();
      return {
        mode: 'community',
        ok: false,
        error: 'mode:"community" requires group_id (integer).',
        available_groups: available.groups,
        hint: available.groups.length
          ? 'Pass one of the available group ids as group_id.'
          : available.hint,
      };
    }
    const gid = parseInt(group_id, 10);
    if (!Number.isFinite(gid)) return { error: 'group_id must be an integer.' };

    const db = this.graph.db;
    const group = db.prepare(
      'SELECT id, run_id, name, description, member_count, superseded_at FROM node_groups WHERE id = ?'
    ).get(gid);
    if (!group) {
      const available = this._listCommunityGroups();
      return {
        mode: 'community',
        ok: false,
        error: `Community group ${gid} not found.`,
        available_groups: available.groups,
        hint: available.groups.length
          ? 'Use one of the available active group ids.'
          : available.hint,
      };
    }
    if (group.superseded_at) {
      // Stale groups are inspectable but we flag them.
      // Continue so the agent can still see the listing.
    }

    const rows = db.prepare(`
      SELECT n.id, n.label, n.type, n.importance,
             (SELECT COUNT(*) FROM edges WHERE source = n.id OR target = n.id) AS degree
      FROM node_group_members m
      JOIN nodes n ON n.id = m.node_id
      WHERE m.group_id = ?
      ORDER BY degree DESC, n.importance DESC
    `).all(gid);

    return {
      mode: 'community',
      group: { id: group.id, name: group.name, description: group.description, member_count: group.member_count, superseded: !!group.superseded_at },
      members: rows.map(r => ({ id: r.id, label: r.label, type: r.type, importance: r.importance, degree: r.degree })),
    };
  }

  _listCommunityGroups(limit = 20) {
    const db = this.graph?.db;
    if (!db) return { groups: [], hint: 'Graph context is not available.' };
    try {
      const counts = {
        nodes: db.prepare('SELECT COUNT(*) AS c FROM nodes').get()?.c || 0,
        edges: db.prepare('SELECT COUNT(*) AS c FROM edges').get()?.c || 0,
      };
      const groups = db.prepare(`
        SELECT id, run_id, name, description, member_count, created
        FROM node_groups
        WHERE superseded_at IS NULL
        ORDER BY member_count DESC, created DESC
        LIMIT ?
      `).all(limit);
      return {
        groups,
        hint: counts.nodes < 20 || counts.edges < 10
          ? `This graph is too small for clustering yet (${counts.nodes} nodes / ${counts.edges} edges).`
          : 'This graph has no active community groups yet. Run graph maintenance to compute Louvain communities.',
      };
    } catch (e) {
      return {
        groups: [],
        hint: `Community metadata is unavailable: ${e.message}. Run graph maintenance to migrate and cluster this graph.`,
      };
    }
  }

  /**
   * mode:'hyperedges' — list all hyperedges touching a node, with member
   * roster and roles. Useful when group facts ("the kickoff meeting")
   * are persisted as n-ary hyperedges rather than star-shaped binary edges.
   */
  _graphQueryHyperedges(input) {
    const { nodeId } = input;
    if (!nodeId) return { error: 'mode:"hyperedges" requires nodeId.' };
    const db = this.graph.db;

    const nodeRow = db.prepare('SELECT id, label FROM nodes WHERE id = ?').get(nodeId);
    if (!nodeRow) return { error: `Node "${nodeId}" not found.` };

    let hypIds;
    try {
      hypIds = db.prepare('SELECT hyperedge_id FROM hyperedge_members WHERE node_id = ?').all(nodeId).map(r => r.hyperedge_id);
    } catch (e) {
      return { error: `hyperedges table unavailable: ${e.message}` };
    }
    if (hypIds.length === 0) {
      return { mode: 'hyperedges', node: { id: nodeRow.id, label: nodeRow.label }, hyperedges: [], total: 0 };
    }

    const placeholders = hypIds.map(() => '?').join(',');
    const heRows = db.prepare(
      `SELECT id, label, type, confidence, weight, extracted_with, extracted_at
       FROM hyperedges WHERE id IN (${placeholders}) ORDER BY extracted_at DESC`
    ).all(...hypIds);

    const memberRows = db.prepare(
      `SELECT m.hyperedge_id, m.node_id, m.role, n.label
       FROM hyperedge_members m
       LEFT JOIN nodes n ON n.id = m.node_id
       WHERE m.hyperedge_id IN (${placeholders})`
    ).all(...hypIds);

    const membersByHyper = new Map();
    for (const r of memberRows) {
      if (!membersByHyper.has(r.hyperedge_id)) membersByHyper.set(r.hyperedge_id, []);
      membersByHyper.get(r.hyperedge_id).push({ node_id: r.node_id, label: r.label || r.node_id, role: r.role || null });
    }

    return {
      mode: 'hyperedges',
      node: { id: nodeRow.id, label: nodeRow.label },
      hyperedges: heRows.map(h => ({
        id: h.id,
        type: h.type,
        label: h.label,
        confidence: h.confidence,
        weight: h.weight,
        extracted_at: h.extracted_at,
        members: membersByHyper.get(h.id) || [],
      })),
      total: heRows.length,
    };
  }

  /**
   * Render a subgraph (nodes + edges) as text within a token budget.
   * Seeds are pinned at the top, others are sorted by degree (most
   * connected first), and the output is truncated to roughly tokenBudget
   * tokens (chars / 4). Mirrors graphify/serve.py:_subgraph_to_text.
   */
  _renderSubgraphText(nodes, edges, tokenBudget, seedSet) {
    const charBudget = tokenBudget * 4;
    const db = this.graph.db;

    // Pre-fetch labels + types for all nodes in one shot.
    if (nodes.length === 0) return '(empty subgraph)';
    const placeholders = nodes.map(() => '?').join(',');
    const nodeRows = db.prepare(
      `SELECT id, label, type FROM nodes WHERE id IN (${placeholders})`
    ).all(...nodes.map(n => n.id));
    const meta = new Map(nodeRows.map(r => [r.id, r]));

    // Compute degree from the edges in this subgraph.
    const degree = new Map();
    for (const n of nodes) degree.set(n.id, 0);
    for (const e of edges) {
      if (degree.has(e.source)) degree.set(e.source, degree.get(e.source) + 1);
      if (degree.has(e.target)) degree.set(e.target, degree.get(e.target) + 1);
    }

    const seeds = nodes.filter(n => seedSet.has(n.id));
    const others = nodes
      .filter(n => !seedSet.has(n.id))
      .sort((a, b) => (degree.get(b.id) || 0) - (degree.get(a.id) || 0));

    const lines = [];
    lines.push('# Subgraph');
    for (const n of [...seeds, ...others]) {
      const m = meta.get(n.id) || { label: n.id, type: '' };
      const seedTag = seedSet.has(n.id) ? ' [SEED]' : '';
      lines.push(`NODE ${m.label || n.id} (${m.type || 'entity'}, depth=${n.depth}, deg=${degree.get(n.id) || 0})${seedTag}`);
    }
    lines.push('');
    for (const e of edges) {
      const src = meta.get(e.source);
      const tgt = meta.get(e.target);
      if (!src || !tgt) continue;
      const conf = e.confidence ? ` ${e.confidence}` : '';
      const w = e.weight && e.weight !== 1 ? ` w=${e.weight}` : '';
      lines.push(`EDGE ${src.label || e.source} --${e.type}${conf}${w}--> ${tgt.label || e.target}`);
    }

    let out = lines.join('\n');
    if (out.length > charBudget) {
      out = out.slice(0, charBudget) + `\n... (truncated to ~${tokenBudget} tokens; rerun with a smaller depth or higher token_budget for more)`;
    }
    return out;
  }

  /**
   * Dialectic-style natural language entity query. Gathers all graph context
   * about an entity and uses LLM reasoning to synthesize an answer.
   */
  async _queryAboutTool(input) {
    const { entity, question, graph, project } = input;
    if (!question) return { error: 'question is required' };
    if (!this.graph) return { error: 'Graph context not available' };

    const rawTarget = (graph ? String(graph).trim() : null) || (project ? String(project).trim() : null);
    if (!input?._scopedQueryAbout && rawTarget) {
      const targetGraph = this._graphRegistry?.get?.(rawTarget)?.slug || rawTarget;
      const scopedAccess = this._scopedGraphAccess();
      const speaker = scopedAccess?.speaker || this._resolveGraphSpeaker();
      if (scopedAccess && !scopedAccess.allowed.has(targetGraph)) {
        return {
          error: `Graph "${targetGraph}" is outside this scoped session. Available scoped graphs: ${[...scopedAccess.allowed].join(', ') || '(none)'}.`,
          scoped: true,
        };
      }
      if (!scopedAccess && (speaker.hasIdentity || speaker.isOperator) && this._graphRegistry?.get) {
        const entry = this._graphRegistry.get(targetGraph);
        if (entry && !_canUserAccessGraphSafe(entry, speaker, this._graphRegistry)) {
          return {
            error: `Graph "${targetGraph}" is not accessible to this user. Use graph_query({ mode: "graphs" }) to list accessible graphs.`,
            scoped: true,
          };
        }
      }
    }

    const scopedSlug = !input?._scopedQueryAbout
      ? this._resolveGraphSlugForTool(rawTarget, { force: !!rawTarget })
      : null;
    if (!input?._scopedQueryAbout && rawTarget && !scopedSlug) {
      return { error: `Graph "${rawTarget}" not found or not accessible. Use graph_query({ mode: "graphs" }) to list accessible graphs.` };
    }
    if (scopedSlug) {
      return this._withScopedGraphForTool(scopedSlug, () => this._queryAboutTool({ ...input, graph: null, project: null, _scopedQueryAbout: true, _eventGraphSlug: scopedSlug }));
    }

    const activeGraphMeta = this._graphResultMeta(input?._eventGraphSlug || null);

    const db = this.graph.db;
    if (!db) return { error: 'Graph database not available' };

    try {
      let targetNodes = [];

      if (entity) {
        const direct = db.prepare('SELECT id, label, type, description, importance FROM nodes WHERE id = ? OR LOWER(label) = ?').get(entity, entity.toLowerCase());
        if (direct) {
          targetNodes.push(direct);
        } else {
          const byAlias = db.prepare('SELECT n.id, n.label, n.type, n.description, n.importance FROM aliases a JOIN nodes n ON n.id = a.node_id WHERE LOWER(a.alias) = ? LIMIT 1').get(entity.toLowerCase());
          if (byAlias) targetNodes.push(byAlias);
        }

        if (targetNodes.length === 0) {
          const searchResults = await this.graph.hybridSearch(entity);
          targetNodes = searchResults.slice(0, 3);
        }
      } else {
        const searchResults = await this.graph.hybridSearch(question);
        targetNodes = searchResults.slice(0, 5);
      }

      if (targetNodes.length === 0) {
        return { answer: 'No relevant entities found in the knowledge graph for this query.', entities_searched: 0 };
      }

      const contextBlocks = [];

      for (const node of targetNodes.slice(0, 3)) {
        const nodeId = node.id;
        const aspects = db.prepare(`
          SELECT asp.name, asp.weight
          FROM aspects asp WHERE asp.node_id = ?
          ORDER BY asp.weight DESC LIMIT 15
        `).all(nodeId);

        const aspectDetails = [];
        for (const asp of aspects) {
          const attrs = db.prepare(`
            SELECT content, event_date, importance
            FROM attributes WHERE aspect_id = (SELECT id FROM aspects WHERE node_id = ? AND name = ?)
            ORDER BY importance DESC LIMIT 10
          `).all(nodeId, asp.name);
          if (attrs.length > 0) {
            aspectDetails.push(`  [${asp.name}]\n    ${attrs.map(a => {
              const dateSuffix = a.event_date ? ` (${a.event_date})` : '';
              return `${a.content}${dateSuffix}`;
            }).join('\n    ')}`);
          }
        }

        const edges = db.prepare(`
          SELECT e.type, n.label, n.type as node_type
          FROM edges e JOIN nodes n ON n.id = e.target
          WHERE e.source = ? LIMIT 15
        `).all(nodeId);
        const inEdges = db.prepare(`
          SELECT e.type, n.label, n.type as node_type
          FROM edges e JOIN nodes n ON n.id = e.source
          WHERE e.target = ? LIMIT 10
        `).all(nodeId);

        const reflections = db.prepare(
          'SELECT content FROM reflections WHERE node_id = ? ORDER BY updated DESC LIMIT 3'
        ).all(nodeId);

        let derivedFacts = [];
        try {
          derivedFacts = db.prepare(
            "SELECT content, reasoning_type, confidence, premises FROM derived_facts WHERE invalidated_at IS NULL AND source_node_ids LIKE ? ORDER BY created DESC LIMIT 8"
          ).all(`%${nodeId}%`);
        } catch (e) { this.log.warn('[tools] db.prepare failed: ' + e.message); }

        let gaps = [];
        try {
          gaps = db.prepare("SELECT content FROM gaps WHERE node_id = ? AND status = 'open' LIMIT 5").all(nodeId);
        } catch (e) { this.log.warn('[tools] db.prepare failed: ' + e.message); }

        let block = `## ${node.label} (${node.type})${node.description ? ': ' + node.description : ''}\n`;
        if (aspectDetails.length) block += `\nFacts:\n${aspectDetails.join('\n')}\n`;
        if (edges.length) block += `\nRelationships out:\n${edges.map(e => `  → ${e.label} (${e.node_type}) [${e.type}]`).join('\n')}\n`;
        if (inEdges.length) block += `\nRelationships in:\n${inEdges.map(e => `  ← ${e.label} (${e.node_type}) [${e.type}]`).join('\n')}\n`;
        if (reflections.length) block += `\nReflections:\n${reflections.map(r => `  ${r.content}`).join('\n')}\n`;
        if (derivedFacts.length) block += `\nDerived conclusions:\n${derivedFacts.map(d => `  [${d.reasoning_type || 'derived'}, ${d.confidence}] ${d.content}`).join('\n')}\n`;
        if (gaps.length) block += `\nOpen questions:\n${gaps.map(g => `  ? ${g.content}`).join('\n')}\n`;

        contextBlocks.push(block);
      }

      let episodeContext = '';
      try {
        const hasFts = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='episodes_fts'").get();
        if (hasFts) {
          const queryWords = question.split(/\s+/).filter(w => w.length > 3).slice(0, 6);
          if (queryWords.length > 0) {
            const ftsQuery = queryWords.join(' OR ');
            const episodes = db.prepare(`
              SELECT e.content, e.observed_at
              FROM episodes_fts
              JOIN episodes e ON episodes_fts.rowid = e.id
              WHERE episodes_fts MATCH ?
              ORDER BY rank
              LIMIT 5
            `).all(ftsQuery);
            if (episodes.length > 0) {
              episodeContext = `\nRelevant conversation excerpts:\n${episodes.map(ep => `  [${ep.observed_at?.substring(0, 10) || '?'}] ${ep.content.substring(0, 400)}`).join('\n')}\n`;
            }
          }
        }
      } catch (e) { this.log.warn('[tools] db.prepare failed: ' + e.message); }

      const fullContext = contextBlocks.join('\n---\n') + episodeContext;

      const { wrapSystemPromptForModel } = require('../providers');
      const { configForProfile } = require('../providers/profiles');
      const _qCtx = this._ctx?.() || {};
      const _qProfile = _qCtx.authProfile || this._currentAuthProfile || 'personal';
      const _qOverrideModels = _qCtx.modelRoutingOverride?.config?.models || _qCtx.modelRoutingOverride?.models || null;
      const { firstNonSubscriptionModel: _firstNonSub } = require('../providers/profiles');
      const _model = _firstNonSub([
        _qOverrideModels?.learner,
        _qOverrideModels?.casual,
        this.config.learnerModel,
        this.config.casualModel,
        this.config.model,
      ]);
      if (!_model) {
        const { noNonSubscriptionModelError } = require('../providers/profiles');
        return { error: noNonSubscriptionModelError('graph query synthesis').message };
      }
      const _qProfileConfig = _qProfile === 'personal' ? this.config : configForProfile(this.config, _qProfile);
      const system = wrapSystemPromptForModel(
        [{ type: 'text', text: `You are reasoning about entities in a knowledge graph. Given comprehensive context about one or more entities (facts, relationships, derived conclusions, reflections, conversation history), synthesize a thorough answer to the question.

Be specific — cite facts, dates, and patterns. If the answer involves reasoning beyond what's explicitly stated, say so. If information is missing or uncertain, acknowledge it. Be direct and insightful, not generic.`, cache_control: { type: 'ephemeral' } }],
        _model,
        _qProfileConfig,
      );

      const response = await this.llmClient.messages.create({
        model: _model,
        max_tokens: 1500,
        system,
        messages: [{ role: 'user', content: `Question: ${question}\n\nEntity context:\n${fullContext}` }],
        _profile: _qProfile,
      });

      const answer = response.content.find(b => b.type === 'text')?.text || 'No answer generated.';
      graphEvents.emit('change', { op: 'node:accessed', nodeIds: targetNodes.map(n => n.id), source: 'query_about', graph: activeGraphMeta.graph });

      return {
        answer,
        entities_consulted: targetNodes.map(n => ({ id: n.id, label: n.label, type: n.type })),
        tokens_used: { input: response.usage?.input_tokens || 0, output: response.usage?.output_tokens || 0 },
        ...activeGraphMeta,
      };
    } catch (e) {
      return { error: `Query failed: ${e.message}` };
    }
  }

  _formatNodeForTool(node) {
    const out = {
      id: node.id,
      label: node.label,
      type: node.type,
      description: node.description?.substring(0, 300),
      importance: node.importance,
      mentions: node.mentions,
    };
    if (node.aspects && node.aspects.length > 0) {
      out.aspects = node.aspects.slice(0, 5).map(a => ({
        name: a.name,
        weight: a.weight,
        attributes: (a.attributes || []).slice(0, 3).map(attr => ({
          content: (typeof attr.content === 'string' ? attr.content : String(attr.content)).substring(0, 200),
          importance: attr.importance,
        })),
      }));
    }
    if (node.edges && node.edges.length > 0) {
      out.edges = node.edges.slice(0, 8).map(e => ({
        source: e.source, target: e.target, type: e.type, weight: e.weight,
      }));
    }
    return out;
  }

  _formatNodeBrief(node) {
    return {
      id: node.id,
      label: node.label,
      type: node.type,
      description: node.description?.substring(0, 200),
      importance: node.importance,
    };
  }

  _isPersonalityAspect(name) {
    const protected_ = ['identity', 'voice', 'personality', 'communication', 'hard_rules', 'startup_rules', 'rules', 'constraints', 'working_method'];
    return protected_.includes(name?.toLowerCase());
  }

  _normalizeNodeId(raw) {
    if (raw == null) return '';
    // Exact-match passthrough — Spore Code session nodes, discovery nodes,
    // and some event/service nodes legitimately use `:`, `@`, `_`, `.`
    // in their IDs (e.g. `session-cli:test-user@spore-go-...`,
    // `qr_script_execution`, `expo.dev`). The legacy strict normalizer
    // stripped all of those away, making such IDs unreachable from
    // any tool that calls _normalizeNodeId. If the raw string already
    // corresponds to an existing node, use it verbatim.
    try {
      if (this.learner?.db) {
        const hit = this.learner.db.prepare('SELECT id FROM nodes WHERE id = ?').get(String(raw));
        if (hit) return hit.id;
      }
    } catch (e) { this.log.warn('[tools] learner.db.prepare failed: ' + e.message); }
    // Otherwise sanitize, but keep the broader set of characters that
    // real node IDs use. Whitespace → hyphen, strip disallowed chars,
    // collapse runs of hyphens, trim leading/trailing hyphens.
    return String(raw)
      .toLowerCase()
      .replace(/\s+/g, '-')
      .replace(/[^a-z0-9:@._-]/g, '')
      .replace(/-{2,}/g, '-')
      .replace(/^-|-$/g, '');
  }

  _isProtectedNode(id) {
    if (!id) return false;
    // Reference + agent identity nodes are the backbone of the agent's own
    // capabilities and self-concept — refuse to delete them via tool calls.
    // Everything else (people, concepts, sessions, etc.) is fair game.
    return /^(ref-|agent-identity|agent-self|agent-core)/.test(String(id));
  }

  _modelMaxOutputTokens(model) {
    if (!model) return 16384;
    const m = model.toLowerCase();
    if (m.includes('opus')) return 64000;
    if (m.includes('sonnet')) return 32000;
    if (m.includes('haiku')) return 16000;
    return 16384;
  }

  // _noteDiscoveryTool moved to plugins/spore-code/index.js (phase 2.3c-2).

  _graphUpdateTool(input) {
    const { nodeId, label, type, description, aspects, edges, hyperedges, project, temp } = input;
    if (!this.learner?.db) return { error: 'Graph writer not available' };

    try {
      const resolved = this._resolveWritableGraphForTool(project);
      if (resolved.error) return resolved;
      const db = resolved.db;
      const eventGraph = resolved.slug;
      const eventMeta = this._graphResultMeta(eventGraph);
      let id = this._normalizeNodeId(nodeId);
      if (!id) return { error: 'Invalid nodeId — must contain at least one alphanumeric character' };

      let existing = db.prepare('SELECT id FROM nodes WHERE id = ?').get(id);
      if (!existing) {
        const fuzzy = db.prepare('SELECT id, label FROM nodes WHERE id LIKE ? OR label LIKE ? LIMIT 5')
          .all(`%${id.replace(/-/g, '%')}%`, `%${(label || nodeId).replace(/[^a-zA-Z0-9 ]/g, '%')}%`);
        if (fuzzy.length === 1) {
          id = fuzzy[0].id;
          existing = fuzzy[0];
        } else if (fuzzy.length > 1) {
          return { error: `Ambiguous nodeId "${nodeId}". Did you mean one of: ${fuzzy.map(f => `"${f.id}" (${f.label})`).join(', ')}? Use graph_query to find the correct node first.` };
        }
      }

      const isOwnNode = id === this.config.agentId;
      const personalityLocked = isOwnNode && !this.config.personalityEditable;

      // `label` is never applied to an existing node, so only a description
      // change is an identity edit. Rejecting on `label` alone made the agent's
      // own node unwritable while the schema also required `label`.
      // Rules carry operator authority in the prompt. The agent may store one only
      // while it is talking to the operator, never on another speaker's say-so.
      const ruleRole = String(this._ctx().userRole || this._currentUserRole || '').toLowerCase();
      const rulePlatform = String(this._ctx().platform || this._currentPlatform || '').toLowerCase();
      const ruleFromCliOperator = ruleRole === 'cli' && !isMember(this.config, { userRole: ruleRole, userId: this._ctx().userId || this._currentUserId });
      const ruleWriteBlocked = !this.config.personalityEditable && !['creator', 'admin'].includes(ruleRole) && !ruleFromCliOperator
        && (Boolean(ruleRole) || ['discord', 'slack', 'telegram', 'chatroom', 'whatsapp'].includes(rulePlatform));
      const targetIsRuleNode = String(type || '').toLowerCase() === 'rule'
        || (existing && db.prepare('SELECT type FROM nodes WHERE id = ?').get(id)?.type === 'rule');
      if (ruleWriteBlocked && targetIsRuleNode) {
        return { error: 'Rule nodes can only be created or changed while talking to the operator.', blocked: true };
      }
      let ruleShapedSkipped = 0;
      if (personalityLocked && description) {
        return { error: 'Personality editing is disabled. Cannot modify the agent identity node description. Omit `description` and retry; non-personality aspects can still be added.' };
      }
      if (!existing && (!label || !type)) {
        return { error: `Node "${id}" does not exist yet. Creating it requires both "label" and "type"; to update an existing node, use graph_query to find its exact id.` };
      }

      // Build the `extra` JSON payload for new nodes, or merge into existing.
      const setTemp = (temp === true);
      const clearTemp = (temp === false);
      if (existing) {
        if (description) {
          db.prepare('UPDATE nodes SET description = ?, updated = CURRENT_TIMESTAMP WHERE id = ?')
            .run(description, id);
        }
        if (setTemp || clearTemp) {
          const row = db.prepare('SELECT extra FROM nodes WHERE id = ?').get(id);
          let extraObj = parseExtra(row?.extra);
          // Plugin lifecycle hook `isNodeManaged` lets a plugin claim
          // ownership of a node so core skips manual ttl mutations on
          // it. Plugins return true when the node is part of their
          // own lifecycle (e.g. spore-code's session-anchor nodes,
          // where session-end distillation owns ttl). Description
          // updates above still go through; only the ttl/temp flag
          // is gated.
          let isManaged = false;
          const mgr = this._pluginManager;
          if (mgr) {
            const hooks = mgr.getLifecycleHooks?.('isNodeManaged') || [];
            for (const h of hooks) {
              try { if (h({ nodeId: id, extra: extraObj })) { isManaged = true; break; } }
              catch (e) { this.log.warn('[tools] isNodeManaged hook failed: ' + e.message); }
            }
          }
          if (!isManaged) {
            if (setTemp) {
              extraObj = makeHardTempExtra(extraObj, 'graph_update');
            } else {
              extraObj = promoteCandidateExtra(extraObj, 'graph_update', 'explicit temp:false');
            }
            db.prepare('UPDATE nodes SET extra = ?, updated = CURRENT_TIMESTAMP WHERE id = ?')
              .run(JSON.stringify(extraObj), id);
          }
        }
      } else {
        // New node — set temp flag if the agent asked for it explicitly.
        // Acorn-specific defaults (born temp + tied to sessionId for
        // distillation later) are applied by the spore-code plugin's
        // afterToolExec middleware, which sees `created: true` in the
        // result and updates the row's `extra` column post-insert. Core
        // is acorn-blind here.
        let extraObj = {};
        if (setTemp) {
          extraObj = makeHardTempExtra({}, 'graph_update');
        } else if (clearTemp) {
          extraObj = promoteCandidateExtra({}, 'graph_update', 'created with temp:false');
        } else {
          extraObj = makeCandidateExtra({}, 'graph_update', 'new graph_update node');
        }
        const extraJson = JSON.stringify(extraObj);
        db.prepare(
          'INSERT INTO nodes (id, label, type, description, importance, mentions, extracted_with, extracted_at, provenance, extra) VALUES (?, ?, ?, ?, 5, 1, ?, ?, ?, ?)'
        ).run(id, label, type, description || '', 'spore-tool', new Date().toISOString(), 'self', extraJson);
      }

      let aspCount = 0, edgeCount = 0;

      let personalitySkipped = 0;
      if (aspects) {
        for (const asp of aspects) {
          if (!asp.name) continue;
          if (personalityLocked && this._isPersonalityAspect(asp.name)) {
            personalitySkipped++;
            continue;
          }
          let aspRow = db.prepare('SELECT id FROM aspects WHERE node_id = ? AND name = ?').get(id, asp.name);
          if (!aspRow) {
            db.prepare('INSERT INTO aspects (node_id, name, weight, extracted_with) VALUES (?, ?, ?, ?)')
              .run(id, asp.name, asp.importance || 5, 'spore-tool');
            aspRow = { id: db.prepare('SELECT last_insert_rowid() as id').get().id };
          }
          for (const attr of (asp.attributes || [])) {
            if (!attr) continue;
            if (ruleWriteBlocked && isOwnNode && isRuleShaped(asp.name, attr)) { ruleShapedSkipped++; continue; }
            const exists = db.prepare('SELECT id FROM attributes WHERE aspect_id = ? AND content = ?').get(aspRow.id, attr);
            if (!exists) {
              // extracted_with records the writer, so the mutation journal can
              // tell a fact the agent stored itself from one the learner extracted.
              db.prepare('INSERT INTO attributes (aspect_id, content, importance, extracted_with) VALUES (?, ?, ?, ?)')
                .run(aspRow.id, attr, asp.importance || 5, 'spore-tool');
              aspCount++;
            }
          }
        }
      }

      if (edges) {
        for (const edge of edges) {
          if (!edge.target || !edge.type) continue;
          const tgt = this._normalizeNodeId(edge.target);
          if (!tgt) continue;
          const tgtExists = db.prepare('SELECT id FROM nodes WHERE id = ?').get(tgt);
          if (!tgtExists) continue;
          const exists = db.prepare('SELECT rowid FROM edges WHERE source = ? AND target = ? AND type = ?').get(id, tgt, edge.type);
          if (!exists) {
            // Agent-driven graph_update: caller can pass confidence; default
            // 'extracted' (the agent is asserting the relationship as fact).
            const conf = (typeof edge.confidence === 'string' && ['extracted','inferred','ambiguous'].includes(edge.confidence.toLowerCase()))
              ? edge.confidence.toLowerCase()
              : 'extracted';
            db.prepare("INSERT INTO edges (source, target, type, weight, extracted_with, confidence) VALUES (?, ?, ?, 1, 'graph_update', ?)").run(id, tgt, edge.type, conf);
            edgeCount++;
          }
        }
      }

      // Hyperedges: n-ary relationships across 3+ nodes. Insert atomically
      // (BEGIN/COMMIT) so a partial member list doesn't leave a dangling
      // hyperedge with zero members. Skips silently if any member node
      // doesn't exist — agent should resolve members via graph_query before
      // calling, but be forgiving if one slips through.
      let hyperCount = 0;
      const hyperResults = [];
      if (Array.isArray(hyperedges) && hyperedges.length > 0) {
        for (const h of hyperedges) {
          if (!h || !h.type || !Array.isArray(h.members) || h.members.length < 2) continue;
          const validMembers = [];
          for (const m of h.members) {
            const mid = m && m.node_id ? this._normalizeNodeId(m.node_id) : null;
            if (!mid) continue;
            const exists = db.prepare('SELECT id FROM nodes WHERE id = ?').get(mid);
            if (!exists) continue;
            validMembers.push({ id: mid, role: m.role || null });
          }
          if (validMembers.length < 2) continue;
          const conf = (typeof h.confidence === 'string' && ['extracted','inferred','ambiguous'].includes(h.confidence.toLowerCase()))
            ? h.confidence.toLowerCase()
            : 'extracted';
          db.exec('BEGIN IMMEDIATE');
          let hid;
          try {
            const r = db.prepare(
              "INSERT INTO hyperedges (label, type, confidence, weight, extracted_with) VALUES (?, ?, ?, 1.0, 'graph_update')"
            ).run(h.label || null, h.type, conf);
            hid = Number(r.lastInsertRowid);
            const insMember = db.prepare('INSERT OR IGNORE INTO hyperedge_members (hyperedge_id, node_id, role) VALUES (?, ?, ?)');
            for (const vm of validMembers) insMember.run(hid, vm.id, vm.role);
            db.exec('COMMIT');
          } catch (e) {
            try { db.exec('ROLLBACK'); } catch (_) { /* swallow — already in error path */ }
            this.log.warn(`[graph_update] hyperedge insert failed: ${e.message}`);
            continue;
          }
          hyperCount++;
          hyperResults.push({ id: hid, type: h.type, members: validMembers.length });
          graphEvents.emit('change', { op: 'hyperedge:create', hyperedge: { id: hid, type: h.type, label: h.label || null, members: validMembers.map(m => m.id) }, source: 'graph_update', graph: eventGraph });
        }
      }

      embedNodeAsync(id, db);

      graphEvents.emit('change', { op: existing ? 'node:update' : 'node:create', node: { id, label: label || id, type: type || 'concept', description: description || '' }, source: 'graph_update', graph: eventGraph });
      if (aspCount > 0) graphEvents.emit('change', { op: 'aspect:create', nodeId: id, source: 'graph_update', graph: eventGraph });
      if (edgeCount > 0) {
        for (const edge of (edges || [])) {
          if (edge.target && edge.type) {
            graphEvents.emit('change', { op: 'edge:create', edge: { source: id, target: this._normalizeNodeId(edge.target), type: edge.type }, source: 'graph_update', graph: eventGraph });
          }
        }
      }

      const result = { success: true, nodeId: id, created: !existing, aspectsAdded: aspCount, edgesAdded: edgeCount };
      Object.assign(result, eventMeta);
      if (hyperCount > 0) {
        result.hyperedgesAdded = hyperCount;
        result.hyperedges = hyperResults;
      }
      if (ruleShapedSkipped > 0) {
        result.warning = `${ruleShapedSkipped} rule-like fact(s) on your own node were not stored: rules can only be added while talking to the operator.`;
      }
      if (personalitySkipped > 0) {
        result.warning = `${personalitySkipped} personality aspect(s) skipped — personality editing is disabled. Knowledge can be stored on separate nodes.`;
      }
      return result;
    } catch (e) {
      return { error: `Graph update failed: ${e.message}` };
    }
  }

  /**
   * Compare two graph snapshots (or one snapshot vs. the live graph) and
   * return a structured diff: added/removed nodes + edges, with labels
   * and confidence preserved. Read-only — opens DBs in URI mode with
   * mode=ro so a corrupt or in-flight snapshot can't break the live graph.
   *
   * Shorthands:
   *   from: 'latest' | 'yesterday' | 'first' | <filename>
   *   to:   'current' (default) | 'latest' | 'yesterday' | <filename>
   *
   * Implementation note: backups are produced by BackupWorker via
   * VACUUM INTO. Filenames live in <data>/backups/ (or graphBackupDir).
   * We resolve via the BackupWorker's listBackups() result to avoid
   * duplicating filename-glob logic.
   */
  _graphDiffTool(input) {
    const { from, to } = input;
    if (!from) return { error: 'graph_diff requires `from`.' };

    const backup = this._backup;
    if (!backup) return { error: 'BackupWorker not available — graph_diff needs at least one backup snapshot to compare against.' };
    const scope = this._scopedGraphAccess();
    const speaker = scope?.speaker || this._resolveGraphSpeaker();
    if (scope?.strict || (!speaker.isOperator && speaker.hasIdentity)) {
      return { error: 'graph_diff is restricted to operator sessions on the active graph.', blocked: true };
    }

    const list = backup.listBackups();
    if (!list || !Array.isArray(list.files)) {
      return { error: `Could not list backups: ${list?.error || 'unknown'}` };
    }
    if (list.files.length === 0 && from !== 'current') {
      return { error: 'No backup snapshots available yet — wait for the first BackupWorker tick (~2 min after boot) or run /api/backup/run to take one now.' };
    }

    const path = require('path');
    const fs = require('fs');
    const dir = list.dir;

    // Resolve a shorthand or literal filename to an absolute path. Returns
    // { path: string, label: string } or { error }.
    const resolve = (token) => {
      if (token === 'current') return { path: this.graph?.config?.graphDbPath || backup.graphDbPath, label: 'current (live graph)' };
      if (token === 'latest') {
        if (list.files.length === 0) return { error: 'no backups available' };
        return { path: path.join(dir, list.files[0].file), label: list.files[0].file };
      }
      if (token === 'first') {
        if (list.files.length === 0) return { error: 'no backups available' };
        const last = list.files[list.files.length - 1];
        return { path: path.join(dir, last.file), label: last.file };
      }
      if (token === 'yesterday') {
        // Oldest file with mtime in the last ~32 hours (or oldest within 7 days).
        const cutoff = Date.now() - 32 * 3600 * 1000;
        const recent = list.files.filter(f => f.mtime >= cutoff);
        const pick = recent.length > 0 ? recent[recent.length - 1] : list.files[list.files.length - 1];
        return { path: path.join(dir, pick.file), label: pick.file };
      }
      // Literal filename — must live in the backup dir.
      if (typeof token !== 'string' || token.includes('/') || token.includes('..')) {
        return { error: `Invalid backup token "${token}".` };
      }
      const full = path.join(dir, token);
      if (!fs.existsSync(full)) return { error: `Backup "${token}" not found in ${dir}.` };
      return { path: full, label: token };
    };

    const fromR = resolve(from);
    if (fromR.error) return { error: `from: ${fromR.error}` };
    const toR = resolve(to || 'current');
    if (toR.error) return { error: `to: ${toR.error}` };
    if (fromR.path === toR.path) return { error: 'from and to resolve to the same snapshot.' };

    // Open both databases read-only via node:sqlite. A second handle to
    // the live graph DB is fine — node:sqlite respects WAL — and this
    // way we don't have to reach into GraphContext's connection.
    const { DatabaseSync } = require('node:sqlite');
    let dbFrom, dbTo;
    try {
      dbFrom = new DatabaseSync(fromR.path, { readOnly: true });
      dbTo = new DatabaseSync(toR.path, { readOnly: true });
    } catch (e) {
      try { dbFrom?.close(); } catch (_) { /* swallow */ }
      try { dbTo?.close(); } catch (_) { /* swallow */ }
      return { error: `Failed to open snapshot: ${e.message}` };
    }

    try {
      const collectNodes = (db) => {
        const map = new Map();
        for (const r of db.prepare('SELECT id, label, type FROM nodes').all()) {
          map.set(r.id, { id: r.id, label: r.label || r.id, type: r.type || '' });
        }
        return map;
      };
      const collectEdges = (db) => {
        const set = new Map();
        let hasConf = true;
        try {
          db.prepare('SELECT confidence FROM edges LIMIT 1').get();
        } catch { hasConf = false; }
        const sql = hasConf
          ? 'SELECT source, target, type, confidence FROM edges'
          : 'SELECT source, target, type FROM edges';
        for (const r of db.prepare(sql).all()) {
          if (!r.source || !r.target || !r.type) continue;
          const key = `${r.source}|${r.target}|${r.type}`;
          set.set(key, {
            source: r.source,
            target: r.target,
            type: r.type,
            confidence: hasConf ? (r.confidence || null) : null,
          });
        }
        return set;
      };
      const countAttrs = (db) => {
        try { return db.prepare('SELECT COUNT(*) AS c FROM attributes').get()?.c || 0; }
        catch { return 0; }
      };

      const nodesFrom = collectNodes(dbFrom);
      const nodesTo = collectNodes(dbTo);
      const edgesFrom = collectEdges(dbFrom);
      const edgesTo = collectEdges(dbTo);

      const addedNodes = [];
      for (const [id, n] of nodesTo) if (!nodesFrom.has(id)) addedNodes.push(n);
      const removedNodes = [];
      for (const [id, n] of nodesFrom) if (!nodesTo.has(id)) removedNodes.push(n);

      const labelOfFrom = (id) => nodesFrom.get(id)?.label || id;
      const labelOfTo = (id) => nodesTo.get(id)?.label || id;

      const addedEdges = [];
      for (const [k, e] of edgesTo) {
        if (!edgesFrom.has(k)) {
          addedEdges.push({ ...e, source_label: labelOfTo(e.source), target_label: labelOfTo(e.target) });
        }
      }
      const removedEdges = [];
      for (const [k, e] of edgesFrom) {
        if (!edgesTo.has(k)) {
          removedEdges.push({ ...e, source_label: labelOfFrom(e.source), target_label: labelOfFrom(e.target) });
        }
      }

      const attrFrom = countAttrs(dbFrom);
      const attrTo = countAttrs(dbTo);

      return {
        from: fromR.label,
        to: toR.label,
        summary: `${addedNodes.length} new node(s), ${removedNodes.length} removed; ${addedEdges.length} new edge(s), ${removedEdges.length} removed`,
        added_nodes: addedNodes,
        removed_nodes: removedNodes,
        added_edges: addedEdges,
        removed_edges: removedEdges,
        attribute_count_delta: attrTo - attrFrom,
        attribute_count_from: attrFrom,
        attribute_count_to: attrTo,
      };
    } finally {
      try { dbFrom.close(); } catch (e) { /* swallow */ }
      try { dbTo.close(); } catch (e) { /* swallow */ }
    }
  }

  _graphDeleteTool(input) {
    const { nodeId, aspectId, attributeId, edge, project } = input;
    if (!this.learner?.db) return { error: 'Graph writer not available' };
    const resolved = this._resolveWritableGraphForTool(project);
    if (resolved.error) return resolved;
    const db = resolved.db;
    const eventGraph = resolved.slug;
    const eventMeta = this._graphResultMeta(eventGraph);

    try {
      if (nodeId) {
        const id = this._normalizeNodeId(nodeId);
        if (!id) return { error: 'Invalid nodeId' };
        if (this._isProtectedNode(id)) return { error: `Cannot delete protected node: ${id}` };
        const existing = db.prepare('SELECT id, label, type, extra FROM nodes WHERE id = ?').get(id);
        if (!existing) return { error: `Node not found: ${id}` };
        // Distilled-knowledge guard — nodes that survived session-end
        // distillation represent accumulated cross-session learnings.
        // Deleting them wipes carefully-earned gotchas ("ANSI escape
        // codes break QR terminal scans", "expo dev server defaults to
        // 8081"). User hit this: agent called graph_delete({nodeId:
        // "expo"}) during an unrelated cleanup and nuked all the expo
        // gotchas from prior sessions. Require `force: true` to
        // delete anything with extra.distilled_at set.
        try {
          const ext = existing.extra ? JSON.parse(existing.extra) : {};
          if (ext.distilled_at && input?.force !== true) {
            return { error: `Refusing to delete "${id}" — it carries distilled cross-session knowledge (distilled_at=${ext.distilled_at}). Pass force: true if you really want to delete it. Consider graph_update to remove specific stale attributes instead.` };
          }
        } catch (e) { this.log.warn('[tools] JSON.parse failed: ' + e.message); }
        const edges = db.prepare('SELECT source, target, type FROM edges WHERE source = ? OR target = ?').all(id, id);
        db.prepare('DELETE FROM attributes WHERE aspect_id IN (SELECT id FROM aspects WHERE node_id = ?)').run(id);
        db.prepare('DELETE FROM aspects WHERE node_id = ?').run(id);
        db.prepare('DELETE FROM edges WHERE source = ? OR target = ?').run(id, id);
        db.prepare('DELETE FROM nodes WHERE id = ?').run(id);
        for (const e of edges) {
          graphEvents.emit('change', { op: 'edge:delete', edge: e, source: 'graph_delete', graph: eventGraph });
        }
        graphEvents.emit('change', { op: 'node:delete', nodeId: id, node: existing, source: 'graph_delete', graph: eventGraph });
        return { success: true, deleted: 'node', nodeId: id, ...eventMeta };
      }

      if (aspectId) {
        const asp = db.prepare('SELECT id, node_id, name FROM aspects WHERE id = ?').get(aspectId);
        if (!asp) return { error: `Aspect not found: ${aspectId}` };
        db.prepare('DELETE FROM attributes WHERE aspect_id = ?').run(aspectId);
        db.prepare('DELETE FROM aspects WHERE id = ?').run(aspectId);
        graphEvents.emit('change', { op: 'aspect:delete', aspectId, nodeId: asp.node_id, source: 'graph_delete', graph: eventGraph });
        return { success: true, deleted: 'aspect', aspectId, nodeId: asp.node_id, ...eventMeta };
      }

      if (attributeId) {
        const attr = db.prepare('SELECT a.id, a.aspect_id, asp.node_id FROM attributes a JOIN aspects asp ON a.aspect_id = asp.id WHERE a.id = ?').get(attributeId);
        if (!attr) return { error: `Attribute not found: ${attributeId}` };
        db.prepare('DELETE FROM attributes WHERE id = ?').run(attributeId);
        graphEvents.emit('change', { op: 'attribute:delete', attributeId, nodeId: attr.node_id, source: 'graph_delete', graph: eventGraph });
        return { success: true, deleted: 'attribute', attributeId, ...eventMeta };
      }

      if (edge) {
        const src = (edge.source || '').toLowerCase().replace(/\s+/g, '-');
        const tgt = (edge.target || '').toLowerCase().replace(/\s+/g, '-');
        const typ = edge.type || '';
        const existing = db.prepare('SELECT rowid FROM edges WHERE source = ? AND target = ? AND type = ?').get(src, tgt, typ);
        if (!existing) return { error: 'Edge not found' };
        db.prepare('DELETE FROM edges WHERE source = ? AND target = ? AND type = ?').run(src, tgt, typ);
        graphEvents.emit('change', { op: 'edge:delete', edge: { source: src, target: tgt, type: typ }, source: 'graph_delete', graph: eventGraph });
        return { success: true, deleted: 'edge', edge: { source: src, target: tgt, type: typ }, ...eventMeta };
      }

      return { error: 'Specify nodeId, aspectId, attributeId, or edge to delete' };
    } catch (e) {
      return { error: `Graph delete failed: ${e.message}` };
    }
  }

  // A task can be looked at, steered or cancelled from the chat that started
  // it, or by the same person from another chat. Anyone else sees it as unknown.
  _lookupDelegatedTask(taskId) {
    if (!this._delegatedTasks) return { error: 'No tasks have been delegated yet' };
    const task = this._delegatedTasks.get(taskId);
    if (!task) return { error: `Unknown taskId: ${taskId}` };
    const ctx = this._ctx?.() || {};
    const callerKey = ctx.sessionKey || null;
    const callerUser = ctx.userId || null;
    if (callerKey || callerUser) {
      const sameChat = callerKey && task.sessionKey === callerKey;
      const samePerson = callerUser && task.userId && String(task.userId) === String(callerUser);
      if (!sameChat && !samePerson) return { error: `Unknown taskId: ${taskId}` };
    }
    return { task };
  }

  _releaseSubagentSlot(taskEntry) {
    if (!taskEntry || taskEntry._slotReleased) return;
    taskEntry._slotReleased = true;
    this._activeSubagents = Math.max(0, (this._activeSubagents || 0) - 1);
  }

  _delegatedTasksFile() {
    const dir = this.config?.dataDir || (this.config?.graphDbPath ? path.dirname(this.config.graphDbPath) : null);
    return dir ? path.join(dir, 'delegated-tasks.json') : null;
  }

  _persistDelegatedTasks() {
    if (!this._delegatedTasks) return;
    try { delegation.saveRegistry(this._delegatedTasksFile(), this._delegatedTasks); }
    catch (e) { this.log.warn('[subagent] could not save the task registry: ' + e.message); }
  }

  /**
   * Called once after start. Tasks the previous process left running cannot
   * be picked up again, so each is marked interrupted and its chat is told.
   * Nothing is run a second time.
   */
  restoreDelegatedTasks({ deliverAfterMs = 15000 } = {}) {
    let loaded;
    try { loaded = delegation.loadRegistry(this._delegatedTasksFile()); }
    catch (e) { this.log.warn('[subagent] could not read the task registry: ' + e.message); return []; }
    if (!this._delegatedTasks) this._delegatedTasks = new Map();
    for (const [id, row] of loaded.tasks) if (!this._delegatedTasks.has(id)) this._delegatedTasks.set(id, row);
    if (loaded.interrupted.length) {
      this.log.warn(`[subagent] ${loaded.interrupted.length} task(s) were running when the server stopped; marking them interrupted`);
      this._persistDelegatedTasks();
      const timer = setTimeout(() => {
        for (const row of loaded.interrupted) {
          try { this._finishDelegatedTask(row.taskId, row); }
          catch (e) { this.log.warn(`[subagent:${row.taskId}] could not report the interruption: ${e.message}`); }
        }
      }, deliverAfterMs);
      timer.unref?.();
    }
    return loaded.interrupted;
  }

  _cancelDelegatedTask(task, reason = 'Cancelled by user') {
    if (!task || task.status !== 'running') return false;
    task.status = 'cancelled';
    task.result = { ...(task.result || {}), error: reason };
    task.completedAt = Date.now();
    // Graded now: the worker may still be inside a tool call that has to unwind.
    const graded = delegation.gradeOutcome(task);
    task.outcome = graded.outcome;
    task.outcomeReason = graded.reason;
    try { task.abortCtrl?.abort(); } catch { /* already aborted */ }
    this._broadcastTaskEvent(task, { type: 'subagent:error', taskId: task.taskId, error: reason, cancelled: true });
    this.log.info(`[subagent:${task.taskId}] ${reason} after ${Math.round((task.completedAt - task.startedAt) / 1000)}s`);
    return true;
  }

  /**
   * Stop every worker a chat has running. The stop button calls this, so
   * "stop" means the whole chat stops, not only the turn on screen.
   */
  cancelSessionTasks({ sessionKey = null, channelId = null, userId = null } = {}, reason = 'Stopped by the user') {
    if (!this._delegatedTasks) return [];
    const cancelled = [];
    for (const task of this._delegatedTasks.values()) {
      if (task.status !== 'running') continue;
      const sameChat = (sessionKey && task.sessionKey === sessionKey) || (channelId && task.channelId === channelId);
      if (!sameChat) continue;
      if (userId && task.userId && String(task.userId) !== String(userId)) continue;
      if (this._cancelDelegatedTask(task, reason)) cancelled.push(task.taskId);
    }
    if (cancelled.length) this._persistDelegatedTasks();
    return cancelled;
  }

  async _taskStatusTool({ taskId }) {
    const found = this._lookupDelegatedTask(taskId);
    if (found.error) return found;
    const task = found.task;

    // Prune old completed tasks (>1 hour)
    const now = Date.now();
    for (const [id, t] of this._delegatedTasks.entries()) {
      if (t.status !== 'running' && now - t.completedAt > 24 * 3600000) {
        this._delegatedTasks.delete(id);
      }
    }

    const elapsed = Math.round((now - task.startedAt) / 1000);

    // Polling-detection. The agent frequently falls into a
    // task_status → sleep → task_status loop instead of ending the
    // turn and waiting for the push (task_complete trigger). Count
    // consecutive calls per session and escalate the hint into a
    // prominent warning from the 2nd call onward. Counter resets if
    // >60s elapses between polls (fresh conversation).
    if (!this._taskStatusPollState) this._taskStatusPollState = new Map();
    const sessionKey = this._ctxSessionKey() || '_global';
    const prev = this._taskStatusPollState.get(sessionKey);
    let pollCount = 1;
    if (prev && (now - prev.lastAt) < 60000) pollCount = prev.count + 1;
    this._taskStatusPollState.set(sessionKey, { count: pollCount, lastAt: now });

    if (task.status !== 'running') {
      // Clear the poll counter on any terminal status — agent got its
      // answer, polling has ended.
      this._taskStatusPollState.delete(sessionKey);
      return { status: task.status, outcome: task.outcome || null, ...(task.outcomeReason ? { outcomeReason: task.outcomeReason } : {}), ...(task.criteria?.length ? { done_when: task.criteria } : {}), ...(task.traceAudit ? { traceAudit: task.traceAudit } : {}), taskId, result: task.result, elapsed_seconds: Math.round((task.completedAt - task.startedAt) / 1000) };
    }

    const response = { status: 'running', taskId, elapsed_seconds: elapsed };
    if (pollCount >= 2) {
      // Escalated: the agent is polling. Put the warning at the TOP
      // of the response as an unambiguous, forceful string.
      response._warning = `STOP POLLING. You have called task_status ${pollCount} times in a row for this session. The task_complete event will re-enter this loop AUTOMATICALLY when the task finishes. END YOUR TURN now. task_status+sleep loops are not how the harness works — they just burn tokens.`;
      response.hint = 'END YOUR TURN — the result will be pushed.';
    } else {
      response.hint = 'Task is still running. Results will be delivered automatically when complete — you do NOT need to poll. END your turn and the harness will wake you when the result arrives.';
    }
    return response;
  }

  _taskCancelTool({ taskId }) {
    const found = this._lookupDelegatedTask(taskId);
    if (found.error) return found;
    const task = found.task;

    if (task.status !== 'running') {
      return { status: task.status, taskId, message: 'Task already finished.' };
    }

    // The worker's own loop frees its slot and settles any join group when
    // it sees the abort; doing it here as well would count the slot twice.
    this._cancelDelegatedTask(task, 'Cancelled by user');
    this._persistDelegatedTasks();
    return { status: 'cancelled', taskId, message: 'Task has been cancelled. Nothing more will be delivered for it.' };
  }

  _taskUpdateTool({ taskId, message }) {
    const found = this._lookupDelegatedTask(taskId);
    if (found.error) return found;
    const task = found.task;

    if (task.status !== 'running') {
      return { status: task.status, taskId, message: 'Task already finished — update not delivered.' };
    }

    if (!task.pendingInstructions) task.pendingInstructions = [];
    task.pendingInstructions.push(message);

    this.log.info(`[subagent:${taskId}] Queued user update: ${message.substring(0, 100)}`);
    return { status: 'update_queued', taskId, message: 'Instructions queued — the sub-agent will see them on its next step.' };
  }

  _routePlatform(route = {}) {
    const explicit = String(route.platform || '').toLowerCase();
    if (explicit) return explicit;
    for (const value of [route.sessionKey, route.channelId]) {
      const text = String(value || '');
      if (!text) continue;
      let match = text.match(/^(?:(?:shared|private):)?(?:dm|channel):([a-z][a-z0-9_-]*):/i);
      if (match) return match[1].toLowerCase();
      match = text.match(/^([a-z][a-z0-9_-]*):/i);
      if (match && ['web', 'cli', 'telegram', 'slack', 'discord', 'email'].includes(match[1].toLowerCase())) {
        return match[1].toLowerCase();
      }
    }
    return '';
  }

  _isCliRoute(route = {}) {
    return this._routePlatform(route) === 'cli'
      || String(route.sessionKey || '').startsWith('channel:cli:')
      || String(route.channelId || '').startsWith('cli:');
  }

  _isWebRoute(route = {}) {
    const platform = this._routePlatform(route);
    return !platform || platform === 'web';
  }

  _sessionRouteKeys(route = {}) {
    const keys = [];
    const add = (v) => { if (v && !keys.includes(v)) keys.push(v); };
    const platform = this._routePlatform(route);
    add(route.sessionKey);
    if (route.channelId) {
      add(route.channelId);
      add(`channel:${route.channelId}`);
      if (platform) add(`shared:channel:${platform}:${route.channelId}`);
    }
    if (route.userId && this._isWebRoute(route) && !this._isCliRoute(route)) {
      add(`dm:${route.userId}`);
      if (platform) add(`shared:dm:${platform}:${route.userId}`);
    }
    return keys;
  }

  _taskRouteKeys(taskEntry = {}) {
    return this._sessionRouteKeys(taskEntry);
  }

  _broadcastSessionEvent(route, payload, opts = {}) {
    const msg = route?.channelId && !payload.sessionId
      ? { ...payload, sessionId: route.channelId }
      : payload;
    const broadcaster = this._getSessionBroadcaster();
    if (typeof broadcaster === 'function') {
      for (const key of this._sessionRouteKeys(route)) {
        try {
          const delivered = broadcaster(key, msg);
          if (delivered > 0) return delivered;
        } catch (e) {
          this.log.warn(`[${opts.logPrefix || 'session-event'}] session broadcast failed for ${key}: ${e.message}`);
        }
      }
    }

    // Never global-broadcast channel/project frames or user-scoped routes:
    // falling back to an unauthenticated global broadcast when a user simply has
    // 0 open sockets would leak private subagent/chat frames to other users.
    // Only allow global fallback for truly unscoped anonymous web routes.
    const routeSessionKey = String(route?.sessionKey || '');
    const routeChannelId = String(route?.channelId || '');
    const hasUserScopedKey = /^(?:(?:shared|private):)?(?:dm:|webchat:)/i.test(routeSessionKey)
      || /^web:chat:/i.test(routeChannelId);
    const isUserScoped = Boolean(route?.userId) || hasUserScopedKey;
    if (opts.fallbackGlobal !== false && !isUserScoped && this._isWebRoute(route) && !this._isCliRoute(route)) {
      this.broadcast(msg);
      return -1;
    }
    return 0;
  }

  _broadcastSessionBinary(route, buffer, opts = {}) {
    const broadcaster = this._getSessionBinaryBroadcaster();
    if (typeof broadcaster === 'function') {
      for (const key of this._sessionRouteKeys(route)) {
        try {
          const delivered = broadcaster(key, buffer);
          if (delivered > 0) return delivered;
        } catch (e) {
          this.log.warn(`[${opts.logPrefix || 'session-binary'}] session binary broadcast failed for ${key}: ${e.message}`);
        }
      }
    }
    return 0;
  }

  /** Workers of one chat that are still running, for a page that opens the chat mid-run. */
  runningTasksForSession(sessionKey) {
    const out = [];
    if (!sessionKey || !this._delegatedTasks) return out;
    for (const t of this._delegatedTasks.values()) {
      if (t.status !== 'running' || t.sessionKey !== sessionKey) continue;
      out.push({ taskId: t.taskId, task: String(t.task || '').slice(0, 300), model: t.model || '', startedAt: t.startedAt || Date.now(), ...(t.join ? { join: t.join } : {}) });
    }
    return out;
  }

  /** Pending (unfired) wakeups for one session, for UI "waiting for follow-up" indicators. */
  pendingWakeupsForSession(sessionKey) {
    const out = [];
    const sessions = this._sessions;
    if (!sessionKey || !sessions?.db) return out;
    try {
      const rows = sessions.db.prepare(
        'SELECT id, fire_at, reason, created FROM wakeups WHERE session_key = ? AND fired = 0 ORDER BY fire_at ASC LIMIT 10'
      ).all(sessionKey);
      for (const r of rows) {
        out.push({
          id: Number(r.id),
          fireAt: Number(r.fire_at || 0),
          reason: String(r.reason || '').slice(0, 160),
          created: Number(r.created || 0),
        });
      }
    } catch { /* wakeups table may not exist yet */ }
    return out;
  }

  /** Push the current pending wakeups for a session to connected clients. */
  broadcastSessionWakeups(sessionKey, route = {}) {
    if (!sessionKey) return 0;
    const wakeups = this.pendingWakeupsForSession(sessionKey);
    return this._broadcastSessionEvent(
      { ...route, sessionKey },
      { type: 'session:wakeups', wakeups },
      { logPrefix: 'wakeup', fallbackGlobal: false },
    );
  }

  /** Set-like view for the chat list: a chat is busy while a turn or one of its workers runs. */
  busySessions(activeRuns) {
    return { has: (key) => !!activeRuns?.has?.(key) || this.runningTasksForSession(key).length > 0 };
  }

  _broadcastTaskEvent(taskEntry, payload, opts = {}) {
    return this._broadcastSessionEvent(taskEntry, payload, {
      ...opts,
      logPrefix: `subagent:${taskEntry?.taskId || '?'}`,
    });
  }

  _deliverySessionKey(taskEntry, isCli, deliveryUserId) {
    if (taskEntry?.sessionKey) return taskEntry.sessionKey;
    return this._agent?.sessions?.constructor?.buildKey?.(
      taskEntry?.channelId,
      !isCli,
      deliveryUserId,
    ) || (isCli && taskEntry?.channelId ? `channel:${taskEntry.channelId}` : `dm:${deliveryUserId}`);
  }

  /**
   * Build a compact context block from the parent's knowledge graph
   * so subagents inherit identity, user info, and workspace awareness.
   */
  _buildSubagentGraphContext(taskEntry) {
    const parts = [];

    try {
      if (!this.graph) return '';

      const agentId = this.config.agentId || 'spore';
      const agentNode = this.graph.getNode(agentId);
      if (agentNode) {
        parts.push(`## Agent: ${agentNode.label || agentId}`);
        if (agentNode.description) parts.push(agentNode.description);

        const identity = agentNode.aspects?.find(a => a.name === 'identity');
        if (identity?.attributes?.length) {
          const top = identity.attributes
            .sort((a, b) => (b.importance || 5) - (a.importance || 5))
            .slice(0, 5)
            .map(a => `- ${a.content}`);
          parts.push(top.join('\n'));
        }
      }

      // User info — grab the most relevant user node
      const userName = taskEntry?.originalUserName;
      if (userName) {
        const userNodes = this.graph.searchNodes?.(userName) || [];
        const userNode = userNodes.find(n => n.type === 'person') || userNodes[0];
        if (userNode) {
          const prefs = [];
          for (const asp of (userNode.aspects || [])) {
            for (const attr of (asp.attributes || []).slice(0, 3)) {
              prefs.push(`- ${attr.content}`);
            }
          }
          if (prefs.length) {
            parts.push(`## User: ${userNode.label || userName}\n${prefs.slice(0, 8).join('\n')}`);
          }
        }
      }

      // Workspace overview — look for project/workspace nodes
      const edges = this.graph.getEdges?.(agentId) || [];
      const projectEdges = edges.filter(e =>
        e.type === 'works_on' || e.type === 'manages' || e.type === 'created'
      ).slice(0, 3);

      if (projectEdges.length) {
        const projectLines = [];
        for (const edge of projectEdges) {
          const target = this.graph.getNode(edge.target || edge.to);
          if (target) {
            projectLines.push(`- **${target.label}**: ${(target.description || '').substring(0, 120)}`);
          }
        }
        if (projectLines.length) {
          parts.push(`## Active projects\n${projectLines.join('\n')}`);
        }
      }

      // Key capabilities and tools (compact)
      const capabilities = agentNode?.aspects?.find(a => a.name === 'capabilities');
      if (capabilities?.attributes?.length) {
        const caps = capabilities.attributes
          .slice(0, 5)
          .map(a => `- ${a.content}`);
        parts.push(`## Capabilities\n${caps.join('\n')}`);
      }

    } catch (e) {
      this.log.warn(`[subagent] Graph context extraction failed: ${e.message}`);
    }

    return parts.length ? parts.join('\n\n') : '';
  }

  async _delegateTask(input) {
    const { task, context, model, timeoutSeconds, tools: enableTools = true, persona, verify_cmd: verifyCmdInput, verify_cwd: verifyCwdInput } = input;
    if (!this.llmClient) return { error: 'LLM client not available' };
    if (!String(task || '').trim()) return { error: 'delegate_task needs a task.' };
    const doneWhen = delegation.cleanList(input.done_when);
    const scopeFiles = delegation.cleanList(input.files, 50);
    const joinName = String(input.join || '').trim().slice(0, 60) || null;
    const verifyCmd = typeof verifyCmdInput === 'string' && verifyCmdInput.trim() ? verifyCmdInput.trim() : null;
    const verifyCwd = typeof verifyCwdInput === 'string' && verifyCwdInput.trim() ? verifyCwdInput.trim() : null;

    // Persona registry. Each persona overrides the sub-agent's system
    // prompt + tool subset to keep the sub-agent focused. The default
    // (no persona) keeps full tool access and the generic prompt
    // assembled below — backward compatible.
    //
    // researcher: web research only. Used by plan-mode planners to
    // delegate parallel investigations into libraries / frameworks /
    // best practices without burning the planner's own turn budget.
    // No file system access at all — sub-agents run server-side and
    // don't have the WebSocket bridge back to the user's CLI anyway,
    // so any read_file would just hit /workspace, not the user's repo.
    //
    // verifier: read-only adversarial verification worker. Runs in a fresh
    // context with inspection/probe tools only (no write/edit/delete/exec),
    // focused solely on finding defects, regressions, and unmet criteria.
    const PERSONAS = {
      researcher: {
        toolNames: ['web_search', 'web_fetch'],
        prompt: [
          'You are a RESEARCH sub-agent. Your job is to investigate a question by searching the web and return a structured findings summary.',
          '',
          'PROCESS:',
          '1. Use web_search broadly first ("how does Library X handle Y", "Y best practices 2026"). Look at the result snippets.',
          '2. Use web_fetch for the 1-3 most promising URLs to read the actual content.',
          '3. If a search returns nothing useful, retry with rephrased queries — do NOT give up after one search.',
          '4. Stop researching when you have enough to answer the question concretely. Do NOT exhaust the iteration budget chasing tangentially related material.',
          '',
          'OUTPUT FORMAT — return your final answer in exactly this shape (markdown):',
          '## Findings',
          '- <key finding 1, concise>  (source: <url>)',
          '- <key finding 2>  (source: <url>)',
          '- ...',
          '## Caveats',
          '- <unknown / contradiction / version-dependency>',
          '## Recommendation',
          '<2-3 sentences summarizing what the parent agent should take from this>',
          '',
          'RULES:',
          '- Cite a source URL for every factual claim. If you cannot cite, label it "(inference)".',
          '- Prefer official docs / primary sources over blog posts.',
          '- Do NOT call any tool other than web_search and web_fetch — your toolset is intentionally narrow.',
          '- Do NOT modify state. You have no read_file / write_file / exec / graph_update access.',
          '- 5-7 findings is a good target. More than 12 means you should narrow the question.',
        ].join('\n'),
      },
      verifier: {
        readOnly: true,
        toolNames: ['read_file', 'grep', 'glob', 'list_dir', 'read_many_files', 'git_status', 'git_diff', 'view_image', 'webapp_request', 'browser', 'graph_query'],
        cliToolNames: ['read_file', 'grep', 'glob', 'list_dir', 'read_many_files', 'git_status', 'git_diff', 'view_image', 'graph_query'],
        readOnlyInputGuard: (toolName, toolInput) => {
          const inp = toolInput && typeof toolInput === 'object' ? toolInput : {};
          if (toolName === 'webapp_request') {
            const method = String(inp.method || 'GET').trim().toUpperCase();
            if (method !== 'GET' && method !== 'HEAD') {
              return `HTTP method "${method}" on webapp_request is not allowed in read-only "verifier" persona (only GET and HEAD are permitted).`;
            }
          }
          if (toolName === 'browser') {
            const action = String(inp.action || '').trim().toLowerCase();
            const allowedActions = new Set(['snapshot', 'screenshot', 'evaluate', 'status', 'tab_list', 'navigate']);
            if (!allowedActions.has(action)) {
              return `Browser action "${action || '(missing)'}" is not allowed in read-only "verifier" persona (only ${[...allowedActions].join(', ')} are permitted).`;
            }
          }
          return null;
        },
        prompt: [
          'You are an adversarial VERIFIER sub-agent running in a fresh, read-only context.',
          'Your sole job is to skeptically audit a diff, files, or live output to uncover defects, edge-case failures, regressions, scope violations, or unsupported claims.',
          '',
          'MINDSET:',
          '- Assume the implementation has subtle bugs until proven otherwise by direct inspection.',
          '- Never take prose claims at face value; inspect the actual code, diff, config, or live response.',
          '- Check boundary conditions, error handling, backward compatibility, missing tests, and every DONE WHEN item.',
          '',
          'RULES:',
          '- You are strictly READ-ONLY. You cannot write, edit, patch, or delete files, nor mutate graph state.',
          '- Do NOT suggest vague improvements; report concrete, reproducible findings with exact file paths, line numbers, or observed outputs.',
          '- Keep your verdict crisp: PASS only when you directly verified the requirement; FAIL with exact evidence whenever anything is broken, missing, or unverified.',
        ].join('\n'),
      },
    };
    const personaSpec = persona ? PERSONAS[persona] : null;
    if (persona && !personaSpec) {
      return { error: `Unknown persona "${persona}". Valid: ${Object.keys(PERSONAS).join(', ')}` };
    }

    // Concurrency: limit active subagents
    // Resolution: pinned config field → effort preset → static fallback (8 = config.js default).
    const _eff = effortDefaults(this.config);
    const maxChildren = this.config.maxSubagentChildren || _eff.maxSubagentChildren || 8;
    if (!this._activeSubagents) this._activeSubagents = 0;
    if (this._activeSubagents >= maxChildren) {
      return { error: `Max concurrent subagents reached (${maxChildren}). Wait for existing ones to finish.` };
    }
    this._activeSubagents++;

    // Task registry for async status tracking
    if (!this._delegatedTasks) this._delegatedTasks = new Map();
    const taskId = `task_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const abortCtrl = new AbortController();
    // Snapshot the originating session's context. AsyncLocalStorage
    // (this._ctx()) is the per-session-call source of truth — without
    // this the legacy _currentXxx singletons would leak whichever
    // session most-recently set them into a parallel session's
    // delegate_task. Critical for concurrent users: imagine user A
    // delegates research while user B's loop just wrote
    // _currentUserId='B' — without _ctx() priority, A's subagent would
    // come back as if B asked, and the wake-up turn would target B's
    // channel + B's projectContext.
    const _dctx = this._ctx?.() || {};
    this._delegatedTasks.set(taskId, {
      taskId,
      status: 'running',
      startedAt: Date.now(),
      sessionKey:          _dctx.sessionKey          ?? this._ctxSessionKey?.()     ?? null,
      channelId:           _dctx.channelId           ?? this._currentChannelId       ?? null,
      channelName:         _dctx.channelName         ?? null,
      platform:            _dctx.platform            ?? this._currentPlatform        ?? null,
      platformMeta:        _dctx.platformMeta        ?? null,
      isDm:                _dctx.isDm                ?? null,
      userId:              _dctx.userId              ?? this._currentUserId          ?? 'operator',
      originalUserMessage: _dctx.userMessage         ?? this._currentUserMessage     ?? task,
      originalUserName:    _dctx.userName            ?? this._currentUserName        ?? null,
      channelOwnerUser:    _dctx.channelOwnerUser    ?? null,
      channelOwnerRole:    _dctx.channelOwnerRole    ?? null,
      channelOwnerGraphSlug: _dctx.channelOwnerGraphSlug ?? null,
      channelBinding:      _dctx.channelBinding      ?? null,
      // Snapshot so the completion-delivery turn (see
      // _deliverTaskResult) can re-feed the same acorn project
      // context to processMessage. Without this the wake-up turn
      // wouldn't know the cwd/tools/tree the user was working in.
      projectContext:      _dctx.projectContext      ?? this._currentProjectContext  ?? null,
      memoryEnvelope:      _dctx.memoryEnvelope      ?? this._currentMemoryEnvelope  ?? null,
      // The worker acts for the person who asked, with their role, not the operator's.
      userRole:            _dctx.userRole            ?? this._currentUserRole        ?? null,
      authProfile:         _dctx.authProfile         ?? this._currentAuthProfile     ?? 'personal',
      modelRoutingOverride: _dctx.modelRoutingOverride ?? this._currentModelRoutingOverride ?? null,
      task:                String(task),
      doneWhen,
      files:               scopeFiles,
      persona:             persona || null,
      verifyCmd,
      verifyCwd,
      join:                joinName,
      abortCtrl,
    });

    const subModel = this._subagentModel(model, _dctx);
    const SUBAGENT_TIMEOUT_CEILING_SEC = 7200;
    const maxTimeoutSec = Math.min(timeoutSeconds || this.config.subagentTimeoutSeconds || _eff.subagentTimeoutSeconds || 900, SUBAGENT_TIMEOUT_CEILING_SEC);
    const abortTimer = setTimeout(() => {
      const t = this._delegatedTasks.get(taskId);
      if (t && t.status === 'running') t.timedOut = true;
      abortCtrl.abort();
    }, maxTimeoutSec * 1000);
    abortTimer.unref?.();

    const taskEntry = this._delegatedTasks.get(taskId);
    // Untrusted-content guard: the worker has its own taint, and starts with
    // the taint of the turn that briefed it.
    const guardKey = `subagent:${taskId}`;
    untrustedGuard.inherit(guardKey, taskEntry?.sessionKey);
    taskEntry.model = subModel;
    this._broadcastTaskEvent(taskEntry, { type: 'subagent:start', taskId, model: subModel, task: task.substring(0, 300), timeout: maxTimeoutSec, ...(joinName ? { join: joinName } : {}) });
    this._persistDelegatedTasks();
    const isCliTask = taskEntry.platform === 'cli';

    (async () => {
      let finalText = '';
      try {
        const nowISO = new Date().toISOString();
        const currentYear = new Date().getFullYear();

        // Extract compact context from parent's knowledge graph
        const graphContext = this._buildSubagentGraphContext(taskEntry);

        let basePrompt = personaSpec ? [
          personaSpec.prompt,
          `Current date: ${nowISO.slice(0, 10)} (year ${currentYear}). For time-sensitive topics include "${currentYear}" in your queries.`,
          delegation.reportInstructions(doneWhen),
          context ? `Context from parent agent:\n${context}` : '',
        ].filter(Boolean).join('\n\n') : [
          'You are a sub-agent performing a delegated task for an AI agent system.',
          `Current date: ${nowISO.slice(0, 10)} (year ${currentYear}). When searching the web, include "${currentYear}" in queries about recent topics. Do NOT rely on pre-trained knowledge for current facts — always use web_search.`,
          graphContext,
          '%%TOOLS%%',
          '',
          'TOOL EFFICIENCY (critical):',
          '- **Plan first, execute minimally.** Think through the steps before calling tools. Prefer one correct approach over trying many in parallel.',
          '- **Sequential by default.** Only parallelize tool calls when the results are truly independent AND you are confident all branches are needed. Do NOT shotgun multiple approaches hoping one works — pick the best one, try it, and only fall back if it fails.',
          '- **Read output carefully.** If a tool call already gave you the information (e.g., file size in download output), do NOT call another tool to verify the same thing.',
          '- **Check before installing.** Run `which <cmd>` or `pip list | grep <pkg>` BEFORE installing. Never install the same thing multiple ways in parallel.',
          '- If package install security blocks an install, do NOT bypass it with curl/manual downloads, alternate package managers, vendored code, or expect/pexpect/sshpass password scripts. Stop and report the blocker.',
          '- **Each tool call has cost.** Aim for the fewest calls that accomplish the task. Redundant calls waste tokens and time.',
          '- **API keys:** If you need an API key, ask the parent agent to provide it in the task context. Do NOT try to access keys via exec/printenv/echo/$VAR — they are filtered from subprocesses for security.',
          '',
          'RULES:',
          '- Use read_file/write_file/edit_file for file operations — not exec with cat/sed/grep.',
          '- Use graph_update to persist knowledge and graph_delete to remove nodes/aspects/attributes/edges. Do NOT write SQL directly against graph.db.',
          '- For code/content: write to files using write_file, not inline text.',
          isCliTask ? `- You are working on the user's own machine${taskEntry.projectContext?.cwd ? ` in ${taskEntry.projectContext.cwd}` : ''}, through their Persona Code client. File and shell tools run there, and the user may be asked to approve them. Stay inside the files you were given.` : '',
          isCliTask ? '' : '- For reusable scripts: use save_tool instead of write_file.',
          isCliTask ? '' : '- Python: a persistent venv exists at /workspace/.venv. Use /workspace/.venv/bin/pip install <pkg> and /workspace/.venv/bin/python3 to run. System packages (numpy, PIL, opencv, moderngl, av) are pre-installed.',
          '- Do not script interactive password prompts with expect/pexpect/sshpass. Use saved credentials, key-based auth, built-in SSH/sidecar tools, or ask the user.',
          isCliTask ? '' : '- All installs persist: pip, npm global, Go, Cargo, gems, apt packages, and browser binaries (Playwright/Puppeteer) all survive restarts.',
          '- When you finish a meaningful step, write a one-sentence summary of what you accomplished (not what you\'re about to do).',
          isCliTask ? '' : '- After calling web_serve to start the server, your task is DONE. Immediately produce your final summary — do not run verification commands.',
          '- Return a brief final summary of what you did and where files were written. What you return is cut off after about 12,000 characters, so write anything long to a file and return its path.',
          delegation.reportInstructions(doneWhen),
          context ? `Context:\n${context}` : '',
        ].filter(Boolean).join('\n\n');

        const allTools = this.getToolDefinitions();
        const findTool = (name) => allTools.find(t => t.name === name);
        let subTools;
        if (personaSpec) {
          let wantedNames = isCliTask && Array.isArray(personaSpec.cliToolNames)
            ? personaSpec.cliToolNames
            : personaSpec.toolNames;
          if (isCliTask && personaSpec.cliToolNames) {
            const advertised = new Set(Array.isArray(taskEntry?.projectContext?.localTools) ? taskEntry.projectContext.localTools : []);
            wantedNames = wantedNames.filter(n => !CLI_NEW_LOCAL_TOOL_NAMES.has(n) || advertised.has(n));
          }
          subTools = wantedNames.map(findTool).filter(Boolean);
        } else {
          subTools = enableTools && isCliTask ? this._cliWorkerToolNames(taskEntry).map(findTool).filter(Boolean)
            : enableTools ? [
                findTool('exec'),
                findTool('read_file'),
                findTool('write_file'),
                findTool('edit_file'),
                findTool('view_image'),
                findTool('graph_query'),
                findTool('graph_update'),
                findTool('graph_delete'),
                findTool('web_search'),
                findTool('web_fetch'),
                findTool('web_serve'),
                findTool('browser'),
                findTool('message_send'),
                findTool('save_tool'),
                findTool('skill_lookup'),
                findTool('skill_update'),
              ].filter(Boolean) : [];
        }
        const allowedSubToolNames = new Set(subTools.map(t => t.name));

        const toolNames = subTools.map(t => t.name).join(', ');
        basePrompt = basePrompt.replace('%%TOOLS%%', `Your tools: ${toolNames}.`);

        const { wrapSystemPromptForModel } = require('../providers');
        const { configForProfile } = require('../providers/profiles');
        const subAuthProfile = taskEntry.authProfile || 'personal';
        const subProfileConfig = subAuthProfile === 'personal' ? this.config : configForProfile(this.config, subAuthProfile);
        const systemPrompt = wrapSystemPromptForModel(
          [{ type: 'text', text: basePrompt, cache_control: { type: 'ephemeral' } }],
          subModel,
          subProfileConfig,
        );

        // Tag last tool with cache_control so the full tool array is cached across iterations
        if (subTools.length > 0) {
          const last = subTools[subTools.length - 1];
          if (!last.cache_control) {
            subTools[subTools.length - 1] = { ...last, cache_control: { type: 'ephemeral' } };
          }
        }

        const originalMsg = taskEntry.originalUserMessage;
        const taskContent = (input.plan || doneWhen.length || input.files)
          ? delegation.buildBrief({ task, plan: input.plan, doneWhen, files: input.files, originalMessage: originalMsg })
          : (originalMsg && originalMsg !== task && originalMsg.length < 2000)
            ? `${task}\n\n---\nOriginal user request for reference:\n"${originalMsg}"`
            : task;
        let messages = [{ role: 'user', content: taskContent }];
        let totalUsage = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
        const maxIter = Math.min(input.maxIterations || this.config.subagentMaxIter || effortDefaults(this.config).subagentMaxIter || 60, 200);
        const budgetPressureAt = Math.floor(maxIter * 0.8);

        // Progress reporting: send the subagent's natural summary to the channel periodically
        const progressIntervalMs = (this.config.intermediateTextThrottleSeconds || 30) * 1000;
        let lastProgressAt = Date.now();
        let latestSummary = '';

        const isInternalThinking = (text) => {
          if (!text || text.length < 10) return true;
          const t = text.trim();
          const thinkingPatterns = [
            /^(let me |now i need |i need to |i should |i'll |let's |i want to |first,? i)/i,
            /^(checking |looking |searching |finding |reading |opening |examining )/i,
            /^(ok |okay |alright |hmm |right )/i,
            /^(the tool |the function |the file |the graph |the api |the code )/i,
          ];
          return thinkingPatterns.some(p => p.test(t));
        };

        const sendProgress = (extraLine) => {
          try {
            if (!taskEntry.channelId || !this.platformManager) return;
            const gateway = this.platformManager.getGateway(taskEntry.platform);
            if (!gateway?.sendProgressUpdate) return;
            const line = extraLine || (latestSummary.trim() ? latestSummary.trim().substring(0, 200) : null);
            if (!line) return;
            gateway.sendProgressUpdate(taskEntry.channelId, line);
            latestSummary = '';
          } catch (e) { this.log.warn('[tools] platformManager.getGateway failed: ' + e.message); }
        };
        const sendProgressDone = (error) => {
          try {
            if (!taskEntry.channelId || !this.platformManager) return;
            const gateway = this.platformManager.getGateway(taskEntry.platform);
            if (gateway?.sendProgressUpdate) gateway.sendProgressUpdate(taskEntry.channelId, null, error ? { error: true } : { done: true });
          } catch (e) { this.log.warn('[tools] platformManager.getGateway failed: ' + e.message); }
        };
        sendProgress(`📋 **Task started**: ${task.substring(0, 120)}${task.length > 120 ? '…' : ''}`);

        const loopTracker = { history: [], sequence: [], maxHistory: 20 };
        const warnThreshold = this.config.loopDetection?.warn || 5;
        const criticalThreshold = this.config.loopDetection?.critical || 10;
        const pingPongThreshold = this.config.loopDetection?.pingPong || 8;
        const iterStats = { totalToolCalls: 0, writeFileCalls: 0, iterCount: 0, textChars: 0 };
        const workerToolCalls = [];
        const isTriforceActive = this._isTriforceHarness();
        const MAX_VERIFY_FIX_ROUNDS = 2;
        let verifyFixRounds = 0;
        let verifyCmdResult = null;
        let unverifiedWriteNudged = false;

        for (let i = 0; i < maxIter; i++) {
          if (abortCtrl.signal.aborted) break;
          const iterStart = Date.now();

          // Check for mid-task instructions from the user
          if (taskEntry.pendingInstructions?.length > 0) {
            const updates = taskEntry.pendingInstructions.splice(0);
            const updateText = updates.join('\n\n');
            const lastMsg = messages[messages.length - 1];
            if (lastMsg?.role === 'user' && Array.isArray(lastMsg.content)) {
              // Append to existing tool results as a text block
              lastMsg.content.push({ type: 'text', text: `[UPDATE FROM USER — adjust your approach accordingly]:\n${updateText}` });
            } else if (lastMsg?.role === 'user' && typeof lastMsg.content === 'string') {
              lastMsg.content += `\n\n[UPDATE FROM USER — adjust your approach accordingly]:\n${updateText}`;
            } else {
              // Last message is assistant — add a new user message
              messages.push({ role: 'user', content: `[UPDATE FROM USER — adjust your approach accordingly]:\n${updateText}` });
            }
            this.log.info(`[subagent:${taskId}] Injected user update (${updates.length} message(s))`);
          }

          const systemWithBudget = i >= budgetPressureAt
            ? (Array.isArray(systemPrompt)
              ? [...systemPrompt, { type: 'text', text: `--- NOTE: You have used ${i + 1}/${maxIter} iterations. Prioritize writing output files and producing results. If you have remaining work, focus on the most important items first. ---` }]
              : systemPrompt + `\n\n--- NOTE: You have used ${i + 1}/${maxIter} iterations. Prioritize writing output files and producing results. If you have remaining work, focus on the most important items first. ---`)
            : systemPrompt;

          // Subagent thinking is gated by config.subagentThinkingBudget;
          // map the numeric budget to a categorical effort so the plugin
          // dispatch picks the right wire shape for the active model
          // (adaptive for claude-opus-4-6/4-7, budget_tokens for the
          // rest, no-op for non-thinking models). Without going through
          // the dispatch the request would hit Anthropic's adaptive-only
          // models with the legacy { type:'enabled', budget_tokens }
          // shape and the API rejects with `thinking.type.enabled is
          // not supported for this model`.
          const subThinkingBudget = this.config.subagentThinkingBudget || 32000;
          const _budgetToEffort = (budget) => {
            if (!budget || budget < 1) return 'off';
            if (budget <= 1024)  return 'minimal';
            if (budget <= 2048)  return 'low';
            if (budget <= 10000) return 'medium';
            if (budget <= 24000) return 'high';
            return 'max';
          };
          const subEffort = _budgetToEffort(subThinkingBudget);
          const baseMaxTokens = this.config.subagentMaxTokens || effortDefaults(this.config).subagentMaxTokens || this._modelMaxOutputTokens(subModel);
          // Reserve headroom for thinking tokens when the operator wants
          // a real budget. Non-thinking models silently no-op the
          // applyReasoningEffort below so the extra max_tokens is harmless.
          const subMaxTokens = subEffort !== 'off' ? Math.max(baseMaxTokens, subThinkingBudget + 16000) : baseMaxTokens;

          if (messages.length >= 2) {
            for (const m of messages) {
              if (m.role === 'user' && Array.isArray(m.content)) {
                for (let j = 0; j < m.content.length; j++) {
                  if (m.content[j].cache_control) {
                    const { cache_control, ...rest } = m.content[j];
                    m.content[j] = rest;
                  }
                }
              }
            }
            for (let mi = messages.length - 1; mi >= 0; mi--) {
              if (messages[mi].role === 'user') {
                const msg = messages[mi];
                if (Array.isArray(msg.content) && msg.content.length > 0) {
                  const lb = msg.content[msg.content.length - 1];
                  msg.content[msg.content.length - 1] = { ...lb, cache_control: { type: 'ephemeral' } };
                } else if (typeof msg.content === 'string') {
                  msg.content = [{ type: 'text', text: msg.content, cache_control: { type: 'ephemeral' } }];
                }
                break;
              }
            }
          }

          let requestOpts = {
            model: subModel,
            max_tokens: subMaxTokens,
            system: systemWithBudget,
            messages,
            _profile: subAuthProfile,
            ...(subTools.length > 0 ? { tools: subTools } : {}),
          };
          // Plugin-dispatched thinking config — anthropic-provider picks
          // adaptive vs budget shape per model; non-thinking models
          // (haiku-3, GPT-3.5, etc.) silently no-op via the in-tree
          // generic OAI fallback in core. Same path used by _callLLM.
          const { AgentLoop } = require('../agent/loop');
          if (subEffort !== 'off') {
            requestOpts = AgentLoop.applyReasoningEffort(requestOpts, subModel, subEffort);
          }

          // Stream the response so we can broadcast deltas to the panel
          this._broadcastTaskEvent(taskEntry, { type: 'subagent:iter', taskId, iteration: i + 1, maxIter, model: subModel });
          this.log.info(`[subagent:${taskId}] Iter ${i + 1} starting — model=${subModel}, max_tokens=${subMaxTokens}`);
              let streamingText = '';
              let thinkingTokens = 0;
              let _subStreamToolCount = 0;
              let _toolInputBytes = 0;
              let _currentToolName = '';
              let response;
              const MAX_API_RETRIES = 3;
              let releaseCall = null;
              for (let attempt = 0; attempt <= MAX_API_RETRIES; attempt++) {
                try {
                  streamingText = '';
                  thinkingTokens = 0;
                  _subStreamToolCount = 0;
                  _toolInputBytes = 0;
                  _currentToolName = '';
                  const _subStreamStart = Date.now();
                  // One controller per call: it fires on the 600s call limit or when the
                  // task itself is cancelled or runs out of time. Both hooks are removed
                  // when the call settles, so nothing piles up on the task's signal.
                  const callCtrl = new AbortController();
                  const callTimer = setTimeout(() => callCtrl.abort(Object.assign(new Error('model call timed out'), { name: 'TimeoutError' })), 600_000);
                  callTimer.unref?.();
                  const onTaskAbort = () => callCtrl.abort();
                  if (abortCtrl.signal.aborted) callCtrl.abort();
                  else abortCtrl.signal.addEventListener('abort', onTaskAbort, { once: true });
                  releaseCall = () => { clearTimeout(callTimer); abortCtrl.signal.removeEventListener('abort', onTaskAbort); };
                  const stream = this.llmClient.messages.stream(requestOpts, { signal: callCtrl.signal });

                  // Heartbeat during long subagent API calls — broadcast to panel for live progress
                  const subHeartbeat = setInterval(() => {
                    const elapsed = Math.round((Date.now() - _subStreamStart) / 1000);
                    const toolInfo = _toolInputBytes > 0 ? `, ${_currentToolName} ${Math.round(_toolInputBytes / 1024)}KB` : '';
                    this.log.info(`[subagent:${taskId}] Iter ${i + 1} streaming — ${elapsed}s, ${streamingText.length} chars, ${_subStreamToolCount} tool(s), ${thinkingTokens} thinking${toolInfo}`);
                    this._broadcastTaskEvent(taskEntry, { type: 'subagent:heartbeat', taskId, iteration: i + 1, elapsed, chars: streamingText.length, tools: _subStreamToolCount, thinking: thinkingTokens, toolBytes: _toolInputBytes, toolName: _currentToolName });
                  }, 10000);
                  subHeartbeat.unref?.();

                  stream.on('text', (text) => {
                    streamingText += text;
                    this._broadcastTaskEvent(taskEntry, { type: 'subagent:text', taskId, iteration: i + 1, text });
                  });

                  let _thinkingText = '';
                  stream.on('event', (event) => {
                    if (event.type === 'content_block_start' && event.content_block?.type === 'thinking') {
                      _thinkingText = '';
                      this._broadcastTaskEvent(taskEntry, { type: 'subagent:thinking_start', taskId, iteration: i + 1 });
                    }
                    if (event.type === 'content_block_delta' && event.delta?.type === 'thinking_delta') {
                      thinkingTokens++;
                      _thinkingText += event.delta.thinking || '';
                      if (thinkingTokens % 20 === 0) {
                        const snippet = _thinkingText.length > 120
                          ? _thinkingText.slice(-120).replace(/^\S*\s/, '')
                          : _thinkingText;
                        this._broadcastTaskEvent(taskEntry, { type: 'subagent:thinking', taskId, iteration: i + 1, tokens: thinkingTokens, snippet });
                      }
                    }
                    if (event.type === 'content_block_start' && event.content_block?.type === 'tool_use') {
                      _subStreamToolCount++;
                      _toolInputBytes = 0;
                      _currentToolName = event.content_block.name || '';
                      this._broadcastTaskEvent(taskEntry, { type: 'subagent:tool_start', taskId, iteration: i + 1, tool: _currentToolName });
                    }
                    if (event.type === 'content_block_delta' && event.delta?.type === 'input_json_delta') {
                      const prevKB = Math.floor(_toolInputBytes / 2048);
                      _toolInputBytes += (event.delta.partial_json || '').length;
                      const newKB = Math.floor(_toolInputBytes / 2048);
                      if (newKB > prevKB) {
                        this._broadcastTaskEvent(taskEntry, { type: 'subagent:tool_progress', taskId, iteration: i + 1, tool: _currentToolName, bytes: _toolInputBytes });
                      }
                    }
                  });

              try {
                response = await stream.finalMessage();
              } finally {
                clearInterval(subHeartbeat);
              }
              break;
            } catch (retryErr) {
              // Cancelled or out of time: stop here, do not retry the call.
              if (abortCtrl.signal.aborted) throw retryErr;
              const isTimeout = retryErr.name === 'TimeoutError' || retryErr.name === 'AbortError';
              // A dropped connection has no status code; it is worth another try too.
              const isNetwork = !retryErr.status && /fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|socket hang up|network|terminated/i.test(String(retryErr.message || '') + String(retryErr.cause?.code || ''));
              const retryable = isTimeout || isNetwork || [429, 500, 502, 503, 529].includes(retryErr.status);
              if (!retryable || attempt >= MAX_API_RETRIES) throw retryErr;
              const delay = isTimeout ? 3000 : retryErr.status === 429 ? 5000 : (attempt + 1) * 5000;
              this.log.warn(`[subagent:${taskId}] ${isTimeout ? 'API call timed out (600s)' : isNetwork ? `connection error (${retryErr.message})` : `API error ${retryErr.status}`}, retry ${attempt + 1}/${MAX_API_RETRIES} in ${delay / 1000}s`);
              this._broadcastTaskEvent(taskEntry, { type: 'subagent:text', taskId, iteration: i + 1, text: `\n[retrying — ${retryErr.status ? `API returned ${retryErr.status}` : 'the connection dropped'}…]\n` });
              await new Promise(r => setTimeout(r, delay));
            } finally {
              try { releaseCall?.(); } catch { /* nothing to release */ }
              releaseCall = null;
            }
          }

          if (response.usage) {
            totalUsage.input_tokens += (response.usage.input_tokens || 0)
              + (response.usage.cache_read_input_tokens || 0)
              + (response.usage.cache_creation_input_tokens || 0);
            totalUsage.output_tokens += response.usage.output_tokens || 0;
            totalUsage.cache_read_input_tokens += response.usage.cache_read_input_tokens || 0;
            totalUsage.cache_creation_input_tokens += response.usage.cache_creation_input_tokens || 0;
          }

          const textBlocks = response.content.filter(b => b.type === 'text');
          const toolBlocks = response.content.filter(b => b.type === 'tool_use');
          const newText = textBlocks.map(b => b.text).join('');
          if (finalText.length + newText.length < 100000) {
            finalText += newText;
          }
          if (newText.trim() && !isInternalThinking(newText)) latestSummary = newText;

          const iterMs = Date.now() - iterStart;
          const iterUsage = response.usage || {};
          iterStats.iterCount = i + 1;
          iterStats.textChars += newText.length;
          this.log.info(`[subagent:${taskId}] Iter ${i + 1}/${maxIter}: ${iterMs}ms, ${toolBlocks.length} tools, ${newText.length} chars text, stop=${response.stop_reason}, tokens=${iterUsage.input_tokens || 0}in/${iterUsage.output_tokens || 0}out`);
          this._broadcastTaskEvent(taskEntry, { type: 'subagent:iter_done', taskId, iteration: i + 1, durationMs: iterMs, toolCount: toolBlocks.length, textChars: newText.length, stopReason: response.stop_reason });

          // Mid-task nudge: if the task is about creating files and we're past 40%
          // of iterations without any writes, inject a reminder
          if (i >= Math.floor(maxIter * 0.4) && iterStats.writeFileCalls === 0 && iterStats.totalToolCalls > 3) {
            const taskLower = task.toLowerCase();
            const isFileTask = /\b(create|build|generate|make|write|produce|render)\b.*\b(file|page|html|chart|heatmap|dashboard|report|visualization|image|script|app)\b/i.test(taskLower);
            if (isFileTask && !taskEntry._writeNudgeSent) {
              taskEntry._writeNudgeSent = true;
              this.log.warn(`[subagent:${taskId}] Iter ${i + 1}: File-creation task at ${Math.round((i+1)/maxIter*100)}% with 0 write_file calls — nudging`);
              if (messages[messages.length - 1]?.role === 'user' && Array.isArray(messages[messages.length - 1].content)) {
                messages[messages.length - 1].content.push({
                  type: 'text',
                  text: `[SYSTEM: You are past ${Math.round((i+1)/maxIter*100)}% of your iteration budget and have not written any files yet. This task requires file output. Start writing files NOW using write_file — do not spend more iterations on research. Write incrementally: create the file first, then refine with edit_file if needed.]`,
                });
              }
            }
          }

          if (toolBlocks.length === 0 && newText.length > 500 && !personaSpec?.readOnly) {
            const codeBlockCount = (newText.match(/```/g) || []).length / 2;
            if (codeBlockCount >= 1 && i < maxIter - 1) {
              this.log.warn(`[subagent:${taskId}] Iter ${i + 1}: generated ${newText.length} chars with ~${Math.floor(codeBlockCount)} code blocks but NO tool calls — nudging to write files`);
              this._broadcastTaskEvent(taskEntry, { type: 'subagent:warn', taskId, iteration: i + 1, message: `${newText.length} chars with code blocks but no write_file calls — nudging` });
              messages.push({ role: 'assistant', content: response.content });
              messages.push({ role: 'user', content: '[SYSTEM: You generated code/content in your text response but did NOT call write_file to save it. Text responses are NOT persisted — the user will not see this code. You MUST call write_file now to write the content to disk. Extract the code blocks from your previous response and write each one to the appropriate file path.]' });
              continue;
            }
          }

          if (toolBlocks.length === 0 || response.stop_reason === 'end_turn') {
            // Runtime-executed verification oracle (verify_cmd): run independently
            // before accepting the worker's completion. If it fails, feed the
            // failure back to the worker for up to MAX_VERIFY_FIX_ROUNDS local Fix rounds.
            if (verifyCmd && !personaSpec?.readOnly && !abortCtrl.signal.aborted) {
              verifyCmdResult = await this._runSubagentVerifyCmd(verifyCmd, {
                taskEntry,
                cwd: verifyCwd || taskEntry.projectContext?.cwd || this.config.workspacePath || process.cwd(),
                signal: abortCtrl.signal,
              });
              if (abortCtrl.signal.aborted || verifyCmdResult.aborted) {
                this.log.info(`[subagent:${taskId}] verify_cmd aborted after iter ${i + 1}`);
                break;
              }
              this.log.info(`[subagent:${taskId}] verify_cmd ${verifyCmdResult.ok ? 'PASSED' : `FAILED (exit ${verifyCmdResult.exitCode})`} after iter ${i + 1}`);
              this._broadcastTaskEvent(taskEntry, { type: 'subagent:verify', taskId, iteration: i + 1, ok: verifyCmdResult.ok, exitCode: verifyCmdResult.exitCode, round: verifyFixRounds });
              if (!verifyCmdResult.ok && !verifyCmdResult.skipped && !abortCtrl.signal.aborted && verifyFixRounds < MAX_VERIFY_FIX_ROUNDS && i < maxIter - 1) {
                verifyFixRounds++;
                messages.push({ role: 'assistant', content: response.content.length ? response.content : [{ type: 'text', text: newText || '(done)' }] });
                messages.push({
                  role: 'user',
                  content: `[SYSTEM: Independent runtime verification FAILED (fix round ${verifyFixRounds}/${MAX_VERIFY_FIX_ROUNDS}).\nCommand: ${verifyCmd}\nExit code: ${verifyCmdResult.exitCode}\nOutput:\n${verifyCmdResult.output || '(no output)'}\n\nFix the issue and verify before finishing. Your task will be graded degraded if this command still fails.]`,
                });
                finalText = '';
                continue;
              }
            }

            // In Triforce mode, nudge a mutating worker once if it tries to end
            // without running any strong check after its last edit.
            if (isTriforceActive && !verifyCmd && !personaSpec?.readOnly && !unverifiedWriteNudged && i < maxIter - 1) {
              const prelimAudit = this._computeSubagentTraceAudit(workerToolCalls, scopeFiles, verifyCmdResult, {
                strictTrace: true,
                cwd: verifyCwd || taskEntry.projectContext?.cwd || this.config.workspacePath || process.cwd(),
              });
              if (prelimAudit.wroteFiles && !prelimAudit.checkedAfterLastWrite) {
                unverifiedWriteNudged = true;
                this.log.warn(`[subagent:${taskId}] Iter ${i + 1}: Triforce trace check found unverified writes (${prelimAudit.filesTouched.join(', ')}) — nudging worker to verify`);
                this._broadcastTaskEvent(taskEntry, { type: 'subagent:warn', taskId, iteration: i + 1, message: 'Unverified writes detected — nudging worker to run a post-edit behavioral check' });
                messages.push({ role: 'assistant', content: response.content.length ? response.content : [{ type: 'text', text: newText || '(done)' }] });
                messages.push({
                  role: 'user',
                  content: `[SYSTEM: Trace audit detected file edits after your last verification check (touched: ${prelimAudit.filesTouched.join(', ') || 'files'}). Syntax checks, diffs, or file reads alone are not proof. Before finishing, run a concrete behavioral check on your changes (test suite, script/CLI execution, or live probe) and update your final report with the observed result.]`,
                });
                finalText = '';
                continue;
              }
            }
            break;
          }

          // Handle max_tokens truncation: the model tried to call a tool but
          // the response was cut off. Add the truncated attempt to history so
          // the model sees it failed and can adjust (e.g. break into smaller writes).
          if (toolBlocks.length > 0 && response.stop_reason === 'max_tokens') {
            this.log.warn(`[subagent:${taskId}] Iter ${i + 1}: max_tokens hit with ${toolBlocks.length} tool call(s) — response truncated, nudging retry`);
            this._broadcastTaskEvent(taskEntry, { type: 'subagent:warn', taskId, iteration: i + 1, message: `max_tokens truncated ${toolBlocks.length} tool call(s) — retrying with smaller output` });
            const textOnly = response.content.filter(b => b.type === 'text');
            if (textOnly.length > 0) {
              messages.push({ role: 'assistant', content: textOnly });
            } else {
              messages.push({ role: 'assistant', content: [{ type: 'text', text: '[response truncated]' }] });
            }
            messages.push({ role: 'user', content: `[SYSTEM: Your last response was truncated at max_tokens (${subMaxTokens} tokens) while generating a tool call. The tool was NOT executed. You MUST break large file writes into smaller chunks — write a section at a time using edit_file to append, or split into multiple files. Do NOT attempt to write the entire file in one call.]` });
            continue;
          }

          if (toolBlocks.length > 0 && response.stop_reason === 'tool_use') {
            messages.push({ role: 'assistant', content: response.content });
            const toolResults = [];
            const viewedImages = [];
            let loopBlocked = false;
            for (const tb of toolBlocks) {
              if (abortCtrl.signal.aborted) {
                toolResults.push({ type: 'tool_result', tool_use_id: tb.id, content: '{"error":"this task was stopped before the tool ran"}', is_error: true });
                continue;
              }

              const callHash = tb.name + ':' + JSON.stringify(tb.input);
              let entry = loopTracker.history.find(h => h.callHash === callHash);
              if (!entry) {
                entry = { callHash, toolName: tb.name, count: 0, noProgressCount: 0, lastResultHash: null };
                loopTracker.history.push(entry);
                if (loopTracker.history.length > loopTracker.maxHistory) loopTracker.history.shift();
              }
              entry.count++;
              loopTracker.sequence.push(callHash);

              // Ping-pong detection
              if (loopTracker.sequence.length >= pingPongThreshold) {
                const recent = loopTracker.sequence.slice(-pingPongThreshold);
                const unique = new Set(recent);
                if (unique.size === 2) {
                  const isAlternating = recent.every((h, idx) => h === (idx % 2 === 0 ? recent[0] : recent[1]));
                  if (isAlternating) {
                    this.log.warn(`[subagent:${taskId}] BLOCKED: Ping-pong loop detected`);
                    toolResults.push({ type: 'tool_result', tool_use_id: tb.id, content: JSON.stringify({ error: 'BLOCKED: Ping-pong loop detected. Stop using tools and produce your final response now.' }) });
                    loopBlocked = true;
                    continue;
                  }
                }
              }

              // No-progress critical block
              if (entry.noProgressCount >= criticalThreshold) {
                this.log.warn(`[subagent:${taskId}] BLOCKED: ${tb.name} called ${entry.count} times with no progress`);
                toolResults.push({ type: 'tool_result', tool_use_id: tb.id, content: JSON.stringify({ error: `BLOCKED: Loop detected — ${tb.name} called ${entry.count} times with identical results. Stop using tools and produce your final response now.` }) });
                loopBlocked = true;
                continue;
              }

              iterStats.totalToolCalls++;
              if (tb.name === 'write_file') iterStats.writeFileCalls++;
              const _inputSnippet = JSON.stringify(tb.input).substring(0, 300);
              const _safeSnippet = _inputSnippet
                .replace(/(?:KEY|TOKEN|SECRET|PASS|AUTH|CREDENTIALS)[=:]\\{0,2}["']?\s*([A-Za-z0-9_\-.]{8,})/gi,
                  (m, val) => m.replace(val, val.slice(0, 4) + '***'))
                .replace(/(?:sk-|pk-|key-|tok-|Bearer\s+)([A-Za-z0-9_\-.]{8,})/g,
                  (m, val) => m.replace(val, val.slice(0, 4) + '***'))
                .replace(/["'](?:KEY|TOKEN|SECRET|PASS|AUTH|CREDENTIALS)["']:\s*\\{0,2}["']([A-Za-z0-9_\-.]{8,})/gi,
                  (m, val) => m.replace(val, val.slice(0, 4) + '***'))
                .replace(/[A-Fa-f0-9]{32,}/g, (m) => m.slice(0, 6) + '***');
              this.log.info(`[subagent:${taskId}] Tool: ${tb.name}(${_safeSnippet.substring(0, 80)})`);
              this._broadcastTaskEvent(taskEntry, { type: 'subagent:tool_call', taskId, iteration: i + 1, tool: tb.name, input: _safeSnippet.substring(0, 200) });
              sendProgress(`🔧 \`${tb.name}\``);
              if (personaSpec?.readOnly) {
                let readOnlyBlockError = null;
                if (MUTATING_TOOLS.has(tb.name) || !allowedSubToolNames.has(tb.name)) {
                  readOnlyBlockError = `Tool "${tb.name}" is not allowed in read-only "${persona}" persona.`;
                } else if (typeof personaSpec.readOnlyInputGuard === 'function') {
                  readOnlyBlockError = personaSpec.readOnlyInputGuard(tb.name, tb.input);
                }
                if (readOnlyBlockError) {
                  this.log.warn(`[subagent:${taskId}] Read-only persona "${persona}" blocked tool ${tb.name}: ${readOnlyBlockError}`);
                  toolResults.push({
                    type: 'tool_result',
                    tool_use_id: tb.id,
                    content: JSON.stringify({ error: readOnlyBlockError, blocked: true, reason: 'read_only_persona' }),
                    is_error: true,
                  });
                  continue;
                }
              }
              const guardVerdict = untrustedGuard.check(guardKey, tb.name, tb.input);
              if (guardVerdict?.shadow) this.log.warn(`[untrusted] would block ${tb.name} in ${guardKey}: ${guardVerdict.reason}`);
              if (guardVerdict?.blocked) {
                this.log.warn(`[untrusted] blocked ${tb.name} in ${guardKey}: ${guardVerdict.reason}`);
                toolResults.push({ type: 'tool_result', tool_use_id: tb.id, content: JSON.stringify({ error: guardVerdict.error, blocked: true, reason: 'untrusted_content_guard' }) });
                continue;
              }
              let result = await this._runWorkerTool(taskEntry, tb, {
                sessionKey: taskEntry.sessionKey || null,
                channelId: taskEntry.channelId || null,
                channelName: taskEntry.channelName || null,
                platform: taskEntry.platform || null,
                platformMeta: taskEntry.platformMeta || null,
                userId: taskEntry.userId || null,
                userName: taskEntry.originalUserName || null,
                userRole: taskEntry.userRole || null,
                // The worker's own stop signal: cancelling it ends a shell command it is
                // waiting on, and stopping the parent's turn does not.
                abortSignal: abortCtrl.signal,
                channelOwnerUser: taskEntry.channelOwnerUser || null,
                channelOwnerRole: taskEntry.channelOwnerRole || null,
                channelOwnerGraphSlug: taskEntry.channelOwnerGraphSlug || null,
                channelBinding: taskEntry.channelBinding || null,
                userMessage: taskEntry.originalUserMessage || null,
                projectContext: taskEntry.projectContext || null,
                memoryEnvelope: taskEntry.memoryEnvelope || null,
              });
              const toolFailed = !!(result && typeof result === 'object' && (result.error || result.blocked || result.isError || (typeof result.exitCode === 'number' && result.exitCode !== 0)));
              workerToolCalls.push({ name: tb.name, input: tb.input || {}, failed: toolFailed, step: workerToolCalls.length });
              // view_image: the picture itself goes to the worker's model, as it does for the main agent.
              if (result && typeof result === 'object' && (Array.isArray(result._inlineImagePaths) || Array.isArray(result._inlineImages))) {
                const { _inlineImagePaths, _inlineImages, ...rest } = result;
                const blocks = await this._workerImageBlocks(_inlineImagePaths, _inlineImages);
                viewedImages.push(...blocks);
                result = blocks.length ? rest : { ...rest, ok: false, error: 'The image could not be loaded for viewing.', note: undefined };
              }
              let resultStr = JSON.stringify(result);
              const subCap = { read_file: 80000, web_fetch: 15000 }[tb.name] || 20000;
              if (resultStr.length > subCap) {
                resultStr = resultStr.substring(0, subCap) + `\n[TRUNCATED: ${resultStr.length} chars → ${subCap}]`;
              }

              // Record result hash for progress detection
              const resultHash = resultStr.substring(0, 500);
              if (entry.lastResultHash !== null) {
                if (entry.lastResultHash === resultHash) {
                  entry.noProgressCount++;
                } else {
                  entry.noProgressCount = 0;
                }
              }
              entry.lastResultHash = resultHash;

              // Append warning if approaching loop
              if (entry.noProgressCount >= warnThreshold) {
                this.log.warn(`[subagent:${taskId}] WARNING: ${tb.name} repeated ${entry.count} times with no new results`);
                resultStr += `\n\n--- WARNING: You have called ${tb.name} with identical arguments ${entry.count} times with no new results (${entry.noProgressCount} identical). You may be stuck in a loop. Try a different approach or produce your output now. ---`;
              }

              // web_serve success = task is functionally complete — break after this tool batch
              const isWebServeSuccess = tb.name === 'web_serve'
                && (tb.input?.action === 'start' || tb.input?.action === 'backend')
                && !resultStr.includes('"error"');
              if (isWebServeSuccess) {
                taskEntry._terminalToolReached = true;
                this.log.info(`[subagent:${taskId}] web_serve succeeded at iter ${i + 1} — marking task complete`);
                this._broadcastTaskEvent(taskEntry, { type: 'subagent:finishing', taskId, iteration: i + 1 });
              }

              resultStr += untrustedGuard.noteResult(guardKey, tb.name, tb.input, resultStr);
              toolResults.push({ type: 'tool_result', tool_use_id: tb.id, content: resultStr });
            }
            if (viewedImages.length) {
              // Earlier pictures are dropped so a worker that looks at many does not carry them all.
              for (const m of messages) {
                if (m.role !== 'user' || !Array.isArray(m.content) || !m.content.some(b => b?.type === 'image')) continue;
                m.content = m.content.map(b => (b?.type === 'image' ? { type: 'text', text: '[image shown earlier; call view_image again to see it]' } : b));
              }
            }
            messages.push({ role: 'user', content: [...toolResults, ...viewedImages.slice(0, 4)] });

            if (loopBlocked) {
              this.log.warn(`[subagent:${taskId}] Loop detected — forcing termination at iteration ${i + 1}`);
              break;
            }

            if (taskEntry._terminalToolReached) {
              this.log.info(`[subagent:${taskId}] Terminal tool completed — ending loop at iteration ${i + 1}`);
              break;
            }

            // Send the subagent's own natural status update if enough time has passed
            if (Date.now() - lastProgressAt >= progressIntervalMs) {
              sendProgress();
              lastProgressAt = Date.now();
            }
          }
        }

        // If we broke out due to a terminal tool, append the tool result as context
        if (taskEntry._terminalToolReached && !finalText.trim()) {
          const lastMsg = messages[messages.length - 1];
          if (lastMsg?.role === 'user' && Array.isArray(lastMsg.content)) {
            const toolTexts = lastMsg.content
              .filter(b => b.type === 'tool_result' && typeof b.content === 'string')
              .map(b => b.content.substring(0, 1000));
            if (toolTexts.length) finalText = toolTexts.join('\n');
          }
        }

        // A worker that read outside content hands that taint back, however it ended.
        if (untrustedGuard.isTainted(guardKey)) untrustedGuard.markTainted(taskEntry.sessionKey, { tool: 'delegate_task', host: null });
        // Cancelled while running: keep that status, deliver nothing.
        if (taskEntry.status === 'cancelled') return;
        if (taskEntry.timedOut) {
          taskEntry.status = 'timeout';
          taskEntry.result = { error: `Ran out of time after ${maxTimeoutSec}s`, result: finalText, usage: totalUsage, model: subModel };
          taskEntry.completedAt = Date.now();
          this.log.warn(`[subagent:${taskId}] Timed out after ${maxTimeoutSec}s`);
          this._broadcastTaskEvent(taskEntry, { type: 'subagent:error', taskId, error: taskEntry.result.error, timedOut: true });
          sendProgressDone(true);
          return;
        }
        // If verify_cmd was configured but the loop exited without running it (e.g.
        // max iterations, terminal tool, or loop block), run it once before finalizing.
        if (verifyCmd && !verifyCmdResult && !personaSpec?.readOnly && !abortCtrl.signal.aborted && !taskEntry.timedOut && taskEntry.status !== 'cancelled') {
          verifyCmdResult = await this._runSubagentVerifyCmd(verifyCmd, {
            taskEntry,
            cwd: verifyCwd || taskEntry.projectContext?.cwd || this.config.workspacePath || process.cwd(),
            signal: abortCtrl.signal,
          });
          if (verifyCmdResult?.aborted || abortCtrl.signal.aborted) {
            verifyCmdResult = null;
          } else {
            this.log.info(`[subagent:${taskId}] Final verify_cmd ${verifyCmdResult.ok ? 'PASSED' : `FAILED (exit ${verifyCmdResult.exitCode})`}`);
          }
        }

        // Empty-hand recovery: extract stranded code blocks and write them to disk (skip for read-only personas)
        const codeBlocksInFinal = (finalText.match(/```/g) || []).length / 2;
        if (!personaSpec?.readOnly && iterStats.writeFileCalls === 0 && codeBlocksInFinal >= 1 && finalText.length > 300) {
          this.log.warn(`[subagent:${taskId}] EMPTY-HAND: ${Math.floor(codeBlocksInFinal)} code blocks in ${finalText.length} chars of text but 0 write_file calls — attempting auto-extraction`);
          this._broadcastTaskEvent(taskEntry, { type: 'subagent:warn', taskId, message: `Empty-hand: extracting ${Math.floor(codeBlocksInFinal)} stranded code blocks to disk` });

          const codeBlockRe = /```(\w+)?\s*\n([\s\S]*?)```/g;
          let match;
          let extracted = 0;
          const extMap = { html: '.html', js: '.js', javascript: '.js', css: '.css', python: '.py', py: '.py', json: '.json', sh: '.sh', bash: '.sh', sql: '.sql', svg: '.svg', xml: '.xml', yaml: '.yml', yml: '.yml', markdown: '.md', md: '.md', tsx: '.tsx', ts: '.ts', jsx: '.jsx' };

          while ((match = codeBlockRe.exec(finalText)) !== null) {
            const lang = (match[1] || '').toLowerCase();
            const code = match[2];
            if (!code || code.trim().length < 20) continue;

            // Try to find a filename hint in the text before this code block
            const textBefore = finalText.substring(Math.max(0, match.index - 300), match.index);
            const filenameMatch = textBefore.match(/(?:file|save|write|create|called|named|path)[:\s]+[`"']?([/\w.-]+\.\w{1,5})[`"']?\s*$/i)
              || textBefore.match(/[`"']([/\w.-]+\.\w{1,5})[`"']\s*(?::|$)/);

            let filePath;
            if (filenameMatch) {
              filePath = filenameMatch[1];
              if (!filePath.startsWith('/')) filePath = `/workspace/${filePath}`;
            } else {
              const ext = extMap[lang] || '.txt';
              filePath = `/workspace/subagent-output-${extracted + 1}${ext}`;
            }

            try {
              const result = await this.executeTool('write_file', { path: filePath, content: code });
              if (!result?.error) {
                extracted++;
                this.log.info(`[subagent:${taskId}] Auto-extracted: ${filePath} (${code.length} chars)`);
                finalText += `\n\nAuto-extracted to: ${filePath}`;
              }
            } catch (we) {
              this.log.warn(`[subagent:${taskId}] Auto-extraction failed for ${filePath}: ${we.message}`);
            }
          }

          if (extracted > 0) {
            this.log.info(`[subagent:${taskId}] Auto-extracted ${extracted} code blocks to disk`);
            this._broadcastTaskEvent(taskEntry, { type: 'subagent:info', taskId, message: `Auto-extracted ${extracted} code blocks to disk` });
            iterStats.writeFileCalls += extracted;
          }
        }

        const traceAudit = this._computeSubagentTraceAudit(workerToolCalls, scopeFiles, verifyCmdResult, {
          strictTrace: isTriforceActive,
          cwd: verifyCwd || taskEntry.projectContext?.cwd || this.config.workspacePath || process.cwd(),
        });
        taskEntry.traceAudit = traceAudit;
        taskEntry.status = 'done';
        taskEntry.result = { result: finalText, usage: totalUsage, model: subModel, iterations: messages.length, traceAudit };
        taskEntry.completedAt = Date.now();
        const elapsedSec = Math.round((taskEntry.completedAt - taskEntry.startedAt) / 1000);
        this.log.info(`[subagent:${taskId}] Completed in ${elapsedSec}s — ${iterStats.iterCount} iters, ${iterStats.totalToolCalls} tool calls (${iterStats.writeFileCalls} writes), ${iterStats.textChars} chars text, ${totalUsage.input_tokens}in/${totalUsage.output_tokens}out`);

        this._broadcastTaskEvent(taskEntry, { type: 'subagent:done', taskId, elapsed: elapsedSec, usage: totalUsage, iterations: iterStats.iterCount, toolCalls: iterStats.totalToolCalls, writeFileCalls: iterStats.writeFileCalls, textChars: iterStats.textChars });
        sendProgressDone(false);

        // Store subagent result as an episode so research is durably searchable
        if (this.learner?.storeEpisode && finalText) {
          try {
            this.learner.storeEpisode(
              taskEntry.originalUserMessage || task,
              (finalText || '').substring(0, 4000),
              { sessionId: `subagent:${taskId}`, observedAt: new Date().toISOString(), turnIdx: 0 }
            );
          } catch (e) { this.log.warn('[tools] learner.storeEpisode failed: ' + e.message); }
        }
      } catch (e) {
        if (taskEntry.status === 'cancelled') return;
        taskEntry.status = taskEntry.timedOut ? 'timeout' : 'error';
        const friendlyError = taskEntry.timedOut
          ? `Ran out of time after ${maxTimeoutSec}s`
          : e.status === 529 || e.error?.type === 'overloaded_error' ? 'API is overloaded — try again in a moment'
            : e.status === 500 || e.error?.type === 'api_error' ? 'API server error — try again shortly'
              : e.status === 429 ? 'Rate limited — too many requests'
                : `Delegation failed: ${(e.error?.error?.message || e.message || 'unknown error').substring(0, 200)}`;
        taskEntry.result = { error: friendlyError, ...(finalText ? { result: finalText } : {}) };
        taskEntry.completedAt = Date.now();
        this.log.warn(`[subagent:${taskId}] Failed: ${taskEntry.result.error}`);
        this._broadcastTaskEvent(taskEntry, { type: 'subagent:error', taskId, error: taskEntry.result.error });
        try { if (typeof sendProgressDone === 'function') sendProgressDone(true); } catch (e) { this.log.warn('[tools] sendProgressDone failed: ' + e.message); }
      } finally {
        clearTimeout(abortTimer);
        this._releaseSubagentSlot(taskEntry);
        if (!taskEntry.completedAt) taskEntry.completedAt = Date.now();
        try { this._finishDelegatedTask(taskId, taskEntry); }
        catch (e) { this.log.warn(`[subagent:${taskId}] could not settle the task: ${e.message}`); }
      }
    })();

    const verifyCmdIgnoredWarning = (verifyCmd && personaSpec?.readOnly)
      ? `verify_cmd was ignored because persona "${persona}" is read-only and does not execute shell verification commands.`
      : null;

    return {
      taskId,
      status: 'running',
      ...(joinName ? { join: joinName } : {}),
      message: joinName
        ? `Task started in the background as part of group "${joinName}". One combined result is delivered here when every task in the group has ended. Cancel with task_cancel("${taskId}").`
        : `Task started in the background. Results will be delivered here automatically when done. You can check progress with task_status("${taskId}") or cancel with task_cancel("${taskId}").`,
      ...(verifyCmdIgnoredWarning ? { warning: verifyCmdIgnoredWarning } : {}),
      ...(!doneWhen.length && !personaSpec ? { note: 'No done_when was given, so the outcome can only be graded on whether the worker returned something.' } : {}),
    };
  }

  /** True when the Triforce harness profile is enabled via config or env. */
  _isTriforceHarness() {
    if (typeof harnessProfile?.isTriforce === 'function') {
      try { if (harnessProfile.isTriforce(this.config)) return true; } catch { /* fallback below */ }
    }
    const raw = String(this.config?.harnessProfile || process.env.PERSONA_HARNESS || process.env.SPORE_HARNESS || '').trim().toLowerCase();
    return raw === 'triforce';
  }

  /** Run an independent runtime verification shell command for a delegated worker. */
  async _runSubagentVerifyCmd(command, { cwd, signal, timeoutMs = 60000, taskEntry = null } = {}) {
    const start = Date.now();
    const runCwd = cwd || this.config?.workspacePath || process.cwd();

    // For Persona Code / CLI tasks, verify_cmd must run on the user's machine via
    // the CLI tool bridge rather than on the Persona server host/container.
    if (taskEntry?.platform === 'cli') {
      if (signal?.aborted) {
        return { command, cwd: runCwd, ok: false, aborted: true, exitCode: null, output: 'Aborted before verify_cmd started.', durationMs: Date.now() - start };
      }
      const bridge = this._getCliToolBridge();
      if (!bridge) {
        return {
          command,
          cwd: runCwd,
          ok: false,
          skipped: true,
          exitCode: null,
          output: 'CLI client bridge unavailable: cannot execute verify_cmd on the user machine.',
          durationMs: Date.now() - start,
        };
      }
      try {
        const execInput = { command, ...(runCwd ? { workdir: runCwd } : {}), timeout: timeoutMs };
        const toolId = `sub_verify_${taskEntry.taskId || 't'}_${Date.now()}`;
        const runPromise = Promise.resolve(
          bridge(taskEntry.channelId, 'exec', execInput, toolId, { taskId: taskEntry.taskId, verifyCmd: true }),
        );
        let res;
        if (signal) {
          res = await new Promise((resolve, reject) => {
            const onAbort = () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
            if (signal.aborted) { onAbort(); return; }
            signal.addEventListener('abort', onAbort, { once: true });
            runPromise.then(
              val => { signal.removeEventListener('abort', onAbort); resolve(val); },
              err => { signal.removeEventListener('abort', onAbort); reject(err); },
            );
          });
        } else {
          res = await runPromise;
        }

        if (signal?.aborted) {
          return { command, cwd: runCwd, ok: false, aborted: true, exitCode: null, output: 'Aborted during verify_cmd.', durationMs: Date.now() - start };
        }
        if (res && typeof res === 'object' && res.cliLocalOnly) {
          return {
            command,
            cwd: runCwd,
            ok: false,
            skipped: true,
            exitCode: null,
            output: String(res.error || 'CLI client unreachable for verify_cmd.').slice(0, 4000),
            durationMs: Date.now() - start,
          };
        }
        const exitCode = typeof res?.exitCode === 'number'
          ? res.exitCode
          : (typeof res?.exit_code === 'number' ? res.exit_code : (res?.error || res?.blocked || res?.isError ? 1 : 0));
        const ok = exitCode === 0 && !res?.error && !res?.blocked && !res?.isError && res?.ok !== false;
        const combined = typeof res === 'string'
          ? res
          : [res?.stdout, res?.stderr, res?.output, res?.error].filter(Boolean).join('\n').trim();
        return {
          command,
          cwd: runCwd,
          ok,
          exitCode: ok ? 0 : exitCode,
          output: combined.slice(0, 4000),
          durationMs: Date.now() - start,
        };
      } catch (err) {
        const isAborted = !!(signal?.aborted || err?.name === 'AbortError' || err?.code === 'ABORT_ERR');
        const combined = [err?.stdout, err?.stderr, err?.message].filter(Boolean).join('\n').trim();
        return {
          command,
          cwd: runCwd,
          ok: false,
          ...(isAborted ? { aborted: true } : {}),
          exitCode: isAborted ? null : 1,
          output: combined.slice(0, 4000),
          durationMs: Date.now() - start,
        };
      }
    }

    try {
      const { stdout, stderr } = await execFileAsync('sh', ['-c', command], {
        cwd: runCwd,
        timeout: timeoutMs,
        maxBuffer: 1024 * 1024,
        signal,
      });
      const combined = [stdout, stderr].filter(Boolean).join('\n').trim();
      return {
        command,
        cwd: runCwd,
        ok: true,
        exitCode: 0,
        output: combined.slice(0, 4000),
        durationMs: Date.now() - start,
      };
    } catch (err) {
      const isAborted = !!(signal?.aborted || err?.name === 'AbortError' || err?.code === 'ABORT_ERR');
      const isTimedOut = !isAborted && Boolean(err?.killed && (err?.signal === 'SIGTERM' || err?.signal === 'SIGKILL'));
      const exitCode = isAborted
        ? null
        : (typeof err?.code === 'number' ? err.code : 1);
      const combined = [err?.stdout, err?.stderr, err?.message].filter(Boolean).join('\n').trim();
      return {
        command,
        cwd: runCwd,
        ok: false,
        ...(isAborted ? { aborted: true } : {}),
        ...(isTimedOut ? { timedOut: true } : {}),
        ...(err?.signal ? { signal: err.signal } : {}),
        exitCode,
        output: combined.slice(0, 4000),
        durationMs: Date.now() - start,
      };
    }
  }

  /**
   * Compute trace-backed verification audit from the worker's actual tool calls.
   * Reuses verify-nudge's writeOf/lastWrite logic so write/check detection stays
   * consistent with the main agent loop, and enforces strong behavioral checks
   * when `strictTrace` (Triforce mode) is active.
   */
  _computeSubagentTraceAudit(workerToolCalls, scopeFiles = [], verifyCmdResult = null, { strictTrace = false, cwd = '' } = {}) {
    const verifyNudge = require('../agent/verify-nudge');
    const triforce = require('../agent/triforce-harness');
    const calls = Array.isArray(workerToolCalls) ? workerToolCalls : [];
    const lw = verifyNudge.lastWrite(calls);
    const DIRECT_WRITE_TOOLS = new Set(['write_file', 'edit_file', 'remote_write_file', 'patch_file', 'save_tool']);
    const extractPatchPaths = (input) => {
      const diff = String(input?.patch || input?.diff || input?.unified_diff || input?.unifiedDiff || '');
      if (!diff.trim()) return [];
      const baseDir = String(input?.path || input?.dir || input?.directory || input?.folder || input?.cwd || '').trim();
      const parsed = this._patchPaths ? this._patchPaths(diff) : null;
      const relPaths = parsed && Array.isArray(parsed.paths) ? parsed.paths : [];
      if (!relPaths.length) return [];
      return relPaths.map(rp => (baseDir ? path.join(baseDir, rp) : rp));
    };
    const workerWriteOf = (c) => {
      if (c && c.name === 'patch_file') {
        const i = c.input || {};
        if (i.dry_run === true) return null;
        const patchPaths = extractPatchPaths(i);
        if (patchPaths.length) return { paths: patchPaths, commit: false, pos: -1, cmd: '' };
        const p = String(i.path || i.file_path || '').trim();
        return { paths: [p || '(patch)'], commit: false, pos: -1, cmd: '' };
      }
      const vn = verifyNudge.writeOf(c);
      if (vn) return vn;
      if (!c || !DIRECT_WRITE_TOOLS.has(c.name)) return null;
      const i = c.input || {};
      const p = String(c.name === 'save_tool' ? `/workspace/tools/${i.name || ''}` : (i.path || i.file_path || '')).trim();
      if (!p) return null;
      return { paths: [p], commit: false, pos: -1, cmd: '' };
    };
    const filesTouchedSet = new Set();
    let lastEditStep = -1;
    let lastCheckStep = -1;

    for (let idx = 0; idx < calls.length; idx++) {
      const c = calls[idx];
      const w = workerWriteOf(c);
      if (w) {
        if (!w.paths.length && w.commit && lastEditStep >= 0) {
          // git commit after prior writes does not reset lastEditStep
        } else {
          lastEditStep = idx;
        }
        for (const p of w.paths || []) {
          if (p && !/^\(/.test(p)) filesTouchedSet.add(p);
        }
      }
    }

    const wroteFiles = lastEditStep >= 0;
    const filesTouched = [...filesTouchedSet];
    const writtenBases = new Set(filesTouched.map(p => ({
      name: String(p).replace(/["'`\\]/g, '').replace(/\/+$/, '').split('/').pop(),
      dir: String(p).replace(/\/[^/]*$/, ''),
    })));
    const isStrongCheckCall = (c, afterCmd = null) => {
      if (!c || !c.name) return false;
      if (c.name === 'run_tests' || c.name === 'verify_implementation') return true;
      const cls = triforce.classifyCheckStrength(c, null, filesTouched, afterCmd);
      return cls.strength === 'strong';
    };
    for (let idx = 0; idx < calls.length; idx++) {
      const c = calls[idx];
      if (c.failed) continue;
      if (strictTrace) {
        if (isStrongCheckCall(c)) lastCheckStep = idx;
      } else if (verifyNudge.checks(c, writtenBases) || c.name === 'run_tests' || c.name === 'verify_implementation') {
        lastCheckStep = idx;
      }
    }
    // Only count a post-edit check when the checking tool itself did not fail.
    let checkedAfterLastWrite = !wroteFiles;
    if (wroteFiles) {
      if (lastCheckStep > lastEditStep) {
        checkedAfterLastWrite = true;
      } else if (!calls[lastEditStep]?.failed) {
        const lastCall = calls[lastEditStep];
        const lastW = workerWriteOf(lastCall);
        if ((lastCall?.name === 'exec' || lastCall?.name === 'remote_exec') && lastW?.cmd && lastW.pos >= 0) {
          const after = lastW.cmd.slice(lastW.pos).replace(/^[^;&|\n]*/, '');
          checkedAfterLastWrite = strictTrace
            ? isStrongCheckCall(lastCall, after)
            : (lw.at === lastEditStep && lw.checked);
        } else if (!strictTrace && lw.at === lastEditStep && lw.checked) {
          checkedAfterLastWrite = true;
        } else {
          checkedAfterLastWrite = false;
        }
      } else {
        checkedAfterLastWrite = false;
      }
    }

    // Scope comparison when `files` was explicitly specified on delegate_task.
    const outOfScopeFiles = [];
    const cleanScope = Array.isArray(scopeFiles) ? scopeFiles.map(s => String(s || '').trim()).filter(Boolean) : [];
    if (cleanScope.length > 0 && filesTouched.length > 0) {
      const baseRoots = [];
      const addRoot = (r) => {
        const s = String(r || '').trim();
        if (!s) return;
        const resolved = path.resolve(s).replace(/\/+$/, '');
        if (resolved && !baseRoots.includes(resolved)) baseRoots.push(resolved);
      };
      addRoot(cwd);
      addRoot(this.config?.workspacePath);
      const normAgainst = (p, root) => {
        const s = String(p || '').trim();
        if (!s) return '';
        const resolved = path.isAbsolute(s)
          ? path.normalize(s)
          : (root ? path.resolve(root, s) : path.normalize(s));
        return resolved.replace(/\/+$/, '');
      };
      const cleanRel = (p) => path.normalize(String(p || '').trim()).replace(/^\.\//, '').replace(/\/+$/, '');
      const roots = baseRoots.length ? baseRoots : [''];
      const scopeEntries = cleanScope.map(raw => {
        const isAbs = path.isAbsolute(raw);
        const rel = isAbs ? null : cleanRel(raw);
        const absSet = new Set(isAbs ? [normAgainst(raw, '')] : roots.map(r => normAgainst(raw, r)));
        return { isAbs, rel, absSet };
      });
      for (const touched of filesTouched) {
        const isAbsTouched = path.isAbsolute(touched);
        const relTouched = isAbsTouched ? null : cleanRel(touched);
        const absTouchedList = isAbsTouched ? [normAgainst(touched, '')] : roots.map(r => normAgainst(touched, r));
        const inScope = scopeEntries.some(sc => {
          for (const absTouched of absTouchedList) {
            for (const scAbs of sc.absSet) {
              if (!scAbs) continue;
              if (absTouched === scAbs || absTouched.startsWith(scAbs + path.sep)) return true;
            }
          }
          if (!sc.isAbs && !isAbsTouched && sc.rel && relTouched) {
            if (relTouched === sc.rel || relTouched.startsWith(sc.rel + path.sep)) return true;
          }
          return false;
        });
        if (!inScope) outOfScopeFiles.push(touched);
      }
    }

    return {
      wroteFiles,
      checkedAfterLastWrite,
      lastEditStep,
      lastCheckStep,
      filesTouched,
      outOfScopeFiles,
      verifyCmd: verifyCmdResult || null,
      strictTrace: !!strictTrace,
    };
  }

  // Tools a worker gets in a Spore Code session: the ones the user's client
  // runs on their machine, plus the server-side ones that make sense there.
  _cliWorkerToolNames(taskEntry) {
    const advertised = new Set(Array.isArray(taskEntry?.projectContext?.localTools) ? taskEntry.projectContext.localTools : []);
    const local = ['exec', 'read_file', 'write_file', 'edit_file', 'grep', 'glob', 'list_dir', 'read_many_files', 'git_status', 'git_diff', 'patch_file', 'run_tests', 'view_image']
      .filter(n => !CLI_NEW_LOCAL_TOOL_NAMES.has(n) || advertised.has(n));
    return [...local, 'graph_query', 'graph_update', 'graph_delete', 'web_search', 'web_fetch', 'skill_lookup', 'skill_update'];
  }

  /** Image blocks for a worker's view_image call: files on the server, or bytes a Spore Code client sent. */
  async _workerImageBlocks(paths, data) {
    const agent = this._agent;
    try {
      if (Array.isArray(paths) && agent?._loadInlineImageBlocks) return await agent._loadInlineImageBlocks(paths);
      if (Array.isArray(data) && agent?._loadInlineImageData) return await agent._loadInlineImageData(data);
    } catch (e) { this.log?.warn?.('[subagent] image load failed: ' + e.message); }
    return [];
  }

  _getCliToolBridge() {
    if (typeof this._cliToolBridge === 'function') return this._cliToolBridge;
    this._wireWebGatewayBroadcaster();
    return typeof this._cliToolBridge === 'function' ? this._cliToolBridge : null;
  }

  /**
   * Run one tool call for a worker. In a Spore Code session the file and
   * shell tools belong to the user's machine, so they go to the client the
   * same way the main agent's do, and meet the same approval prompts.
   */
  async _runWorkerTool(taskEntry, tb, ctx) {
    const name = tb.name;
    if (taskEntry.platform === 'cli') {
      const advertised = Array.isArray(taskEntry.projectContext?.localTools) ? taskEntry.projectContext.localTools : [];
      const forceServer = !!this.isCliServerTool?.(name) || !!this.isServerUploadViewImage?.(name, tb.input);
      const onClient = (this.isCliLocalTool(name) || advertised.includes(name)) && !forceServer;
      if (onClient) {
        const refusal = guestBlock(this.config, ctx, name, tb.input)
          || this.planModeBlockForTool(name, tb.input, ctx)
          || this.workflowBlockForTool(name, tb.input, ctx);
        if (refusal) return refusal;
        const bridge = this._getCliToolBridge();
        if (!bridge) {
          return { error: `The ${name} tool runs on the user's machine and their Persona Code client cannot be reached from this task.`, blocked: true, tool: name, cliLocalOnly: true };
        }
        // One at a time per chat: the client shows a single approval prompt.
        if (!this._cliWorkerToolChains) this._cliWorkerToolChains = new Map();
        const chainKey = taskEntry.channelId || taskEntry.sessionKey || '_';
        const previous = this._cliWorkerToolChains.get(chainKey) || Promise.resolve();
        const run = previous.catch(() => {}).then(() => {
          if (taskEntry.status !== 'running') return { error: 'This task was stopped before the tool ran.' };
          return bridge(taskEntry.channelId, name, tb.input, `sub_${taskEntry.taskId}_${tb.id}`, { taskId: taskEntry.taskId });
        });
        this._cliWorkerToolChains.set(chainKey, run);
        const result = await run;
        if (this._cliWorkerToolChains.get(chainKey) === run) this._cliWorkerToolChains.delete(chainKey);
        if (result !== null && result !== undefined) return result;
      }
    }
    return this.executeTool(name, tb.input, ctx);
  }

  /** Grade a task that has ended, save it, and tell its chat. */
  _finishDelegatedTask(taskId, taskEntry) {
    if (taskEntry._finished) return;
    taskEntry._finished = true;
    if (taskEntry.status === 'done') {
      taskEntry.criteria = delegation.parseWorkerReport(taskEntry.result?.result, taskEntry.doneWhen);
    }
    const graded = delegation.gradeOutcome(taskEntry);
    taskEntry.outcome = graded.outcome;
    taskEntry.outcomeReason = graded.reason;
    this._persistDelegatedTasks();
    if (this._pendingSelfRestart) void this._flushSelfRestart(null, false);
    if (taskEntry.join) { this._settleJoinGroup(taskEntry); return; }
    if (taskEntry.status === 'cancelled') return;
    taskEntry.delivered = true;
    this._persistDelegatedTasks();
    this._deliverTaskResult(taskId, taskEntry);
  }

  /** Deliver a join group as one result once every member has ended. */
  _settleJoinGroup(taskEntry) {
    if (taskEntry.joinDelivered || !this._delegatedTasks) return;
    const sameChat = (t) => (taskEntry.sessionKey ? t.sessionKey === taskEntry.sessionKey : t.channelId === taskEntry.channelId);
    const members = [...this._delegatedTasks.values()].filter(t => t.join === taskEntry.join && sameChat(t) && !t.joinDelivered);
    if (!members.includes(taskEntry)) members.push(taskEntry);
    if (members.some(t => t.status === 'running')) return;
    // A sibling started in the same step may not be registered yet.
    const newest = Math.max(...members.map(t => t.startedAt || 0));
    const wait = (this._joinSettleMs ?? 3000) - (Date.now() - newest);
    if (wait > 0) {
      const timer = setTimeout(() => this._settleJoinGroup(taskEntry), wait + 25);
      timer.unref?.();
      return;
    }
    for (const t of members) t.joinDelivered = true;
    const reportable = members.filter(t => t.status !== 'cancelled').sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));
    for (const t of reportable) t.delivered = true;
    this._persistDelegatedTasks();
    if (!reportable.length) return;
    if (reportable.length === 1) { this._deliverTaskResult(reportable[0].taskId, reportable[0]); return; }
    const content = delegation.buildJoinedDeliveryContent(reportable, { join: taskEntry.join });
    const carrier = reportable[reportable.length - 1];
    this._deliverTaskResult(`join:${taskEntry.join}`, carrier, { content, members: reportable });
  }

  _deliverTaskResult(taskId, taskEntry, opts = {}) {
    try {
      const { channelId, platform, userId: taskUserId } = taskEntry;
      if (!channelId) return;
      const members = Array.isArray(opts.members) && opts.members.length ? opts.members : [taskEntry];

      // Web panel and Spore Code both deliver through the web gateway,
      // but delivery must stay session-scoped. CLI session ids map to
      // _sessionClients; web DMs map to the current web user. Falling
      // back to global broadcast for CLI would leak project-task output
      // into the generic web app.
      if (platform === 'web' || platform === 'cli') {
        const isCli = platform === 'cli';
        const deliveryUserId = taskUserId || 'operator';
        const status = members.every(m => m.status === 'done') ? 'completed' : 'failed';
        for (const m of members) {
          this._broadcastTaskEvent(m, {
            type: 'subagent:result',
            taskId: m.taskId,
            status: m.status === 'done' ? 'completed' : 'failed',
            outcome: m.outcome || null,
            elapsed: Math.round(((m.completedAt || Date.now()) - m.startedAt) / 1000),
            result: m.status === 'done' ? (m.result?.result || '').substring(0, 4000) : (m.result?.error || 'unknown error'),
          });
        }

        // Trigger agent to process the result and respond to the user
        if (this._agent) {
          const statusLabel = opts.content ? `group "${taskEntry.join}" finished` : delegation.outcomeLabel(taskEntry.outcome);
          const originalQ = taskEntry.originalUserMessage || '';
          const content = opts.content || delegation.buildDeliveryContent(taskEntry);
          const resultSummary = opts.content
            ? content.substring(0, 6000)
            : (taskEntry.status === 'done' ? (taskEntry.result?.result || '').substring(0, 6000) : '');

          // Queue delivery per session so concurrent deliveries to the same chat
          // do not interleave, while deliveries to unrelated chats run in parallel
          // instead of head-of-line blocking behind another chat's turn.
          const sessionKey = this._deliverySessionKey(taskEntry, isCli, deliveryUserId);
          if (!this._deliveryQueues) this._deliveryQueues = new Map();
          const prevDelivery = this._deliveryQueues.get(sessionKey) || Promise.resolve();
          const nextDelivery = prevDelivery.then(async () => {
	            // After a restart nobody may be connected to a Spore Code session, and a
	            // turn there could not reach the user's machine. Keep the note for their next message.
	            if (isCli && taskEntry.status === 'aborted_restart') {
	              this._agent.sessions?.addMessage(sessionKey, 'user', content);
	              this._broadcastTaskEvent(taskEntry, { type: 'subagent:info', taskId, message: 'A background task was interrupted by a server restart.' });
	              return;
	            }

	            let chatStartSent = false;
	            try {
	              const planModeCli = isCli && taskEntry.projectContext?.mode === 'plan';
	              const workflowStatus = planModeCli ? this._agent?.workflows?.getStatus?.(sessionKey) : null;
	              if (planModeCli && workflowStatus?.artifacts?.researchDone) {
	                this._agent?.workflows?.recordBackgroundTaskResult?.(sessionKey, {
	                  taskId,
	                  status,
	                  originalRequest: originalQ,
	                  result: resultSummary,
	                });
	                this._broadcastTaskEvent(taskEntry, {
	                  type: 'subagent:info',
	                  taskId,
	                  message: 'Background task result captured in plan workflow state; no extra agent turn started.',
	                });
	                this.log.info(`[subagent:${taskId}] Captured plan-mode result without task_complete turn because RESEARCH_DONE already exists`);
	                return;
	              }

	              this._broadcastTaskEvent(taskEntry, { type: 'chat:start', sessionId: channelId });
	              chatStartSent = true;
              const agentOpts = {
                content,
                channelId,
                channelName: taskEntry.channelName || (isCli ? `cli:${deliveryUserId}` : 'control-panel'),
                userId: deliveryUserId,
                userName: taskEntry.originalUserName || 'System',
                userRole: taskEntry.channelOwnerRole || null,
                channelOwnerUser: taskEntry.channelOwnerUser || null,
                channelOwnerRole: taskEntry.channelOwnerRole || null,
                channelOwnerGraphSlug: taskEntry.channelOwnerGraphSlug || null,
                channelBinding: taskEntry.channelBinding || null,
                trigger: 'task_complete',
                platform: isCli ? 'cli' : 'web',
                isDm: !isCli, // CLI sessions aren't DM — preserves per-session isolation
                sessionKey,
                authProfile: taskEntry.authProfile || null,
                projectContext: taskEntry.projectContext || null,
                memoryEnvelope: taskEntry.memoryEnvelope || null,
                onTextDelta: (delta) => {
                  this._broadcastTaskEvent(taskEntry, { type: 'chat:delta', text: delta });
                },
                onToolUse: (toolName) => {
                  this._broadcastTaskEvent(taskEntry, { type: 'chat:tool', tool: toolName });
                },
              };
              const result = this._jobQueue?.submitAgentTurn
                ? await this._jobQueue.submitAgentTurn(agentOpts, {
                    lane: 'interactive',
                    priority: 90,
                    route: 'task_complete',
                    sessionKey,
                    graph: taskEntry.memoryEnvelope?.primarySlug || null,
                    allowInterjection: false,
                  })
                : await this._agent.processMessage(agentOpts);
              if (result.skipped || result.interjected) {
                this._agent.sessions?.addMessage(sessionKey, 'user', content);
                this._broadcastTaskEvent(taskEntry, { type: 'chat:done', text: `Background task finished: ${statusLabel}. Send a message to see the full summary.` });
                this.log.info(`[subagent:${taskId}] Session busy at delivery time, result injected for next turn`);
              } else {
                this._broadcastTaskEvent(taskEntry, {
                  type: 'chat:done',
                  text: result.text,
                  usage: result.usage,
                  iterations: result.iterations,
                  toolUsage: result.toolUsage,
                });
              }
            } catch (e) {
              this.log.warn(`[subagent:${taskId}] ${isCli ? 'CLI' : 'Web'} result delivery failed: ${e.message}`);
              this._agent.sessions?.addMessage(sessionKey, 'user', content);
              if (chatStartSent) this._broadcastTaskEvent(taskEntry, { type: 'chat:done', text: `Background task finished but delivery failed. Send a message to see results.` });
            }
          }).catch(e => {
            this.log.warn(`[subagent:${taskId}] Delivery queue error: ${e.message}`);
          });
          const trackedDelivery = nextDelivery.finally(() => {
            if (this._deliveryQueues?.get(sessionKey) === trackedDelivery) {
              this._deliveryQueues.delete(sessionKey);
            }
          });
          this._deliveryQueues.set(sessionKey, trackedDelivery);
        }
        return;
      }

      if (!this.platformManager) return;
      const gateway = this.platformManager.getGateway(platform);
      if (!gateway?.injectTaskComplete) return;

      // The chat gateways build the turn; hand them the graded text to use.
      taskEntry.deliveryContent = opts.content || delegation.buildDeliveryContent(taskEntry, { cap: 6000 });
      gateway.injectTaskComplete(channelId, taskId, taskEntry);
    } catch (e) {
      this.log.warn(`[subagent:${taskId}] Failed to deliver result: ${e.message}`);
    }
  }

  // ── Web Search (SearXNG → Brave fallback) ────────────────────────────

  async _webSearchTool(input) {
    const { query, count = 5 } = input;

    const searxngUrl = this.config.searxngUrl || process.env.SEARXNG_URL;
    const searxngApiKey = this.config.searxngApiKey || process.env.SEARXNG_API_KEY || '';
    const braveApiKey = this.config.braveApiKey || process.env.BRAVE_API_KEY || '';
    return searchWeb({ query, count, searxngUrl, searxngApiKey, braveApiKey, log: this.log });
  }

  async _searxngSearch(query, count, baseUrl, apiKey) {
    const url = baseUrl.replace(/\/$/, '');
    const params = new URLSearchParams({
      q: query,
      format: 'json',
      categories: 'general',
    });

    return new Promise((resolve, reject) => {
      const fullUrl = `${url}/search?${params}`;
      const mod = fullUrl.startsWith('https') ? https : http;
      const opts = { timeout: 15000, headers: {} };
      if (apiKey) opts.headers['Authorization'] = `Bearer ${apiKey}`;

      const req = mod.get(fullUrl, opts, (res) => {
        let data = '';
        res.on('data', chunk => data += chunk);
        res.on('end', () => {
          if (res.statusCode && res.statusCode >= 400) {
            reject(new Error(`SearXNG HTTP ${res.statusCode}${data ? ': ' + data.slice(0, 120) : ''}`));
            return;
          }
          try {
            const json = JSON.parse(data);
            const results = (json.results || []).slice(0, count).map(r => ({
              title: r.title || '',
              url: r.url || '',
              description: r.content || r.description || '',
            }));
            resolve({ results, query, total: (json.results || []).length, provider: 'searxng' });
          } catch (e) {
            reject(new Error(`SearXNG parse error: ${e.message}`));
          }
        });
      });

      req.on('error', (e) => reject(new Error(`SearXNG request failed: ${e.message}`)));
      req.on('timeout', () => { req.destroy(); reject(new Error('SearXNG timed out')); });
    });
  }

  _braveSearch(query, count, apiKey) {
    return new Promise((resolve) => {
      const params = new URLSearchParams({
        q: query,
        count: Math.min(count, 20).toString(),
      });

      const options = {
        hostname: 'api.search.brave.com',
        path: `/res/v1/web/search?${params}`,
        method: 'GET',
        headers: {
          'Accept': 'application/json',
          'Accept-Encoding': 'identity',
          'X-Subscription-Token': apiKey,
        },
        agent: httpsAgent,
      };

      const req = https.request(options, (res) => {
        let data = '';
        res.on('data', chunk => data += chunk);
        res.on('end', () => {
          try {
            const json = JSON.parse(data);
            if (json.web?.results) {
              const results = json.web.results.slice(0, count).map(r => ({
                title: r.title,
                url: r.url,
                description: r.description || '',
              }));
              resolve({ results, query, total: json.web.results.length, provider: 'brave' });
            } else {
              resolve({ results: [], query, note: 'No results found' });
            }
          } catch (e) {
            resolve({ error: `Failed to parse response: ${e.message}` });
          }
        });
      });

      req.on('error', (e) => resolve({ error: `Search request failed: ${e.message}` }));
      req.setTimeout(10000, () => { req.destroy(); resolve({ error: 'Search timed out' }); });
      req.end();
    });
  }

  // ── Web Fetch ────────────────────────────────────────────────────────

  _isBlockedHost(hostname) {
    if (!hostname) return true;
    const blocked = [
      /^127\./, /^10\./, /^172\.(1[6-9]|2\d|3[01])\./, /^192\.168\./,
      /^169\.254\./, /^0\./, /^fc00:/i, /^fe80:/i, /^::1$/,
      /^localhost$/i, /^metadata\./i, /\.internal$/i,
      /^spore-manager$/i, /^docker-proxy$/i, /^traefik$/i,
    ];
    return blocked.some(r => r.test(hostname));
  }

  _finalizeWebFetchResult({ body = '', contentType = '', url, maxLength = 8000, bytesRaw = 0, transport }) {
    const raw = typeof body === 'string' ? body : String(body || '');
    const normalizedType = String(contentType || '').toLowerCase();

    if (normalizedType.includes('application/json')) {
      return {
        content: raw.substring(0, maxLength),
        type: 'json',
        url,
        bytesRaw,
        transport,
      };
    }

    const isHtmlLike = normalizedType.includes('text/html')
      || normalizedType.includes('application/xhtml')
      || normalizedType.includes('application/xml')
      || normalizedType.includes('text/xml');
    if (!isHtmlLike) {
      return { content: raw.substring(0, maxLength), type: 'text', url, bytesRaw, transport };
    }

    const htmlText = this._extractTextFromHtml(raw);
    // Try state-blob recovery for SPAs that ship the article inline as
    // JSON (Next.js, Nuxt, Apollo). For Next.js sites like react.dev
    // this is the difference between getting SVG soup back and getting
    // the actual article markdown.
    const blobText = this._extractFromStateBlob(raw);
    // Prefer the blob when it's meaningfully bigger than the HTML
    // extractor's output — that signals the static HTML was a chrome
    // shell and the article lives in the JSON. Use the title from the
    // HTML extractor (it's still in the static <title>) so the agent
    // sees the page name regardless of which path won.
    let chosen = htmlText;
    let extractedFrom = 'html';
    if (blobText && blobText.length > htmlText.length * 1.5) {
      const titleLine = htmlText.match(/^# .*\n/)?.[0] || '';
      chosen = titleLine ? titleLine + '\n' + blobText : blobText;
      extractedFrom = 'state-blob';
    }

    return {
      content: chosen.substring(0, maxLength),
      type: 'text',
      url,
      bytesRaw,
      transport,
      extractedFrom,
    };
  }

  async _curlCffiFetch({ url, maxLength = 8000, method, body: reqBody, headers: extraHeaders }) {
    const helperPath = path.join(__dirname, 'curl_fetch.py');
    if (!fs.existsSync(helperPath)) {
      return { transportError: `curl_cffi helper not found: ${helperPath}` };
    }

    const abortSignal = this._currentAbortSignal();
    if (abortSignal?.aborted) {
      return { error: 'Aborted', transport: 'curl_cffi' };
    }

    return await new Promise((resolve) => {
      const { spawn } = require('child_process');
      const payload = {
        url,
        maxLength,
        method: (method || 'GET').toUpperCase(),
        body: reqBody,
        headers: { ...(extraHeaders || {}) },
        timeout: 20,
        impersonate: 'safari_ios',
      };

      let resolved = false;
      let stdout = '';
      let stderr = '';
      let onAbort;
      let child = null;
      let hardTimeout = null;

      const done = (result) => {
        if (resolved) return;
        resolved = true;
        clearTimeout(hardTimeout);
        if (abortSignal && onAbort) {
          try { abortSignal.removeEventListener('abort', onAbort); } catch (e) { this.log.warn('[tools] abortSignal.removeEventListener failed: ' + e.message); }
        }
        if (child?.pid) this._trackedPids.delete(child.pid);
        resolve(result);
      };

      child = spawn('python3', [helperPath], {
        cwd: this.config.workspacePath || process.cwd(),
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      if (!child.pid || !this._trackProcess(child.pid)) {
        done({ transportError: 'Unable to start curl_cffi helper — process limit reached' });
        return;
      }

      hardTimeout = setTimeout(() => {
        try { child.kill('SIGTERM'); } catch (e) { this.log.warn('[tools] child.kill failed: ' + e.message); }
        setTimeout(() => { try { child.kill('SIGKILL'); } catch (e) { this.log.warn('[tools] child.kill failed: ' + e.message); } }, 2000);
        done({ transportError: `curl_cffi helper timed out after 22s for ${url}` });
      }, 22000);

      if (abortSignal) {
        onAbort = () => {
          try { child.kill('SIGTERM'); } catch (e) { this.log.warn('[tools] child.kill failed: ' + e.message); }
          setTimeout(() => { try { child.kill('SIGKILL'); } catch (e) { this.log.warn('[tools] child.kill failed: ' + e.message); } }, 2000);
          done({ error: 'Aborted by user', transport: 'curl_cffi' });
        };
        abortSignal.addEventListener('abort', onAbort, { once: true });
      }

      child.stdout.on('data', chunk => {
        stdout += chunk;
        if (stdout.length > Math.max(maxLength * 5, 20000)) {
          stdout = stdout.substring(0, Math.max(maxLength * 5, 20000));
        }
      });
      child.stderr.on('data', chunk => {
        stderr += chunk;
        if (stderr.length > 4000) stderr = stderr.substring(0, 4000);
      });

      child.on('error', (e) => done({ transportError: `curl_cffi helper failed: ${e.message}` }));
      child.on('exit', () => {
        if (resolved) return;
        let parsed;
        try {
          parsed = JSON.parse(stdout || '{}');
        } catch {
          done({
            transportError: `curl_cffi helper returned invalid JSON${stderr ? `: ${stderr.substring(0, 300)}` : ''}`,
          });
          return;
        }
        if (parsed.transport_error) {
          done({ transportError: parsed.transport_error });
          return;
        }
        if (stderr.trim() && !parsed.detail) {
          parsed.detail = stderr.trim().substring(0, 500);
        }
        done(parsed);
      });

      try {
        child.stdin.end(JSON.stringify(payload));
      } catch (e) {
        done({ transportError: `curl_cffi helper input failed: ${e.message}` });
      }
    });
  }

  async _webFetchTool(input, _redirectDepth = 0) {
    const { url, maxLength = 8000, credential, method, body: reqBody, headers: extraHeaders } = input;
    if (!url) return { error: 'URL is required' };
    if (_redirectDepth > 3) return { error: 'Too many redirects' };

    // A standalone credential request must never fall back to public fetch,
    // even if the supplied key name is empty or invalid.
    if (credential !== undefined && require('../vault').standalone(this.config)) {
      if (_redirectDepth !== 0) return { error: 'Vault redirects are disabled' };
      return require('./vault-fetch').fetchCredential(this, _execContext.getStore(), input);
    }
    if (input.bodyFile !== undefined || input.fileFields !== undefined || input.saveTo !== undefined) {
      return { error: 'bodyFile, fileFields, and saveTo are only supported with standalone vault credential requests' };
    }
    if (credential && _redirectDepth === 0) {
      return this._vaultProxyFetch({ url, credential, method, body: reqBody, headers: extraHeaders, maxLength });
    }

    try {
      const parsed = new URL(url);
      if (this._isBlockedHost(parsed.hostname)) {
        return { error: `Blocked: access to ${parsed.hostname} is not allowed (private/internal network)` };
      }
    } catch {
      return { error: `Invalid URL: ${url}` };
    }

    // Primary: @teng-lin/agent-fetch — runs Mozilla Readability + text-density
    // (CETD) + JSON-LD + __NEXT_DATA__ + RSC (Next.js App Router) + WordPress
    // REST + CSS-selector strategies in parallel, picks the best result.
    // Plus its own Chrome TLS fingerprinting via httpcloak. Replaces the
    // older curl_cffi + hand-rolled extractor path for non-credential
    // requests; that path is kept as a defensive fallback below.
    const agentResult = await this._agentFetch({ url, maxLength, method, body: reqBody, headers: extraHeaders });
    if (agentResult && !agentResult.transportError) return agentResult;
    if (agentResult?.transportError) {
      this.log.warn(`[web_fetch] agent-fetch unavailable: ${agentResult.transportError} — falling back to curl_cffi`);
    }

    const curlResult = await this._curlCffiFetch({
      url,
      maxLength,
      method,
      body: reqBody,
      headers: extraHeaders,
    });
    if (curlResult?.transportError) {
      this.log.warn(`[web_fetch] curl_cffi unavailable, falling back to Node fetch: ${curlResult.transportError}`);
      return this._nodeWebFetchTool(input, _redirectDepth);
    }
    if (curlResult?.error) return curlResult;
    if (curlResult && typeof curlResult.body === 'string') {
      return this._finalizeWebFetchResult({
        body: curlResult.body,
        contentType: curlResult.contentType,
        url: curlResult.url || url,
        maxLength,
        bytesRaw: curlResult.bytesRaw,
        transport: curlResult.transport || 'curl_cffi',
      });
    }

    this.log.warn('[web_fetch] curl_cffi returned no usable payload, falling back to Node fetch');
    return this._nodeWebFetchTool(input, _redirectDepth);
  }

  // Lazy-load agent-fetch (ESM-only, can't `require()` from CJS). Cache the
  // module after first successful import; cache the failure too so we don't
  // re-pay the import cost when the dep isn't installed.
  async _loadAgentFetch() {
    if (this._agentFetchModule !== undefined) return this._agentFetchModule;
    try {
      this._agentFetchModule = await import('@teng-lin/agent-fetch');
    } catch (e) {
      this.log.warn(`[web_fetch] @teng-lin/agent-fetch import failed: ${e.message}`);
      this._agentFetchModule = null;
    }
    return this._agentFetchModule;
  }

  // Map agent-fetch's FetchResult onto our existing tool return shape.
  // Returns:
  //   - successful result   → { content, type, url, bytesRaw, transport, extractedFrom, ... }
  //   - import/runtime fail → { transportError } so caller falls back
  //   - graceful failure    → { error } so the agent sees the diagnostic
  async _agentFetch({ url, maxLength = 8000, method, body, headers }) {
    // Tool dispatch only accepts GET/POST/etc through agent-fetch's HEAD-less
    // pipeline. For non-GET requests, fall back to curl/node which support
    // arbitrary methods + bodies cleanly.
    if (method && String(method).toUpperCase() !== 'GET') {
      return { transportError: `non-GET method "${method}" — using fallback transport` };
    }

    const mod = await this._loadAgentFetch();
    if (!mod?.httpFetch) return { transportError: 'agent-fetch not installed' };

    let result;
    try {
      result = await mod.httpFetch(url, {
        timeout: 20000,
        cookies: undefined,
        // Pass any extra headers through — httpcloak will merge them onto
        // the impersonated browser headers.
        ...(headers ? { headers } : {}),
      });
    } catch (e) {
      return { transportError: `agent-fetch threw: ${e.message}` };
    }

    if (!result?.success) {
      const code = result?.error || 'unknown';
      const status = result?.statusCode;
      const detail = result?.errorDetails?.type || result?.hint || '';
      return { error: `Fetch failed: ${code}${status ? ` (HTTP ${status})` : ''}${detail ? ` — ${detail}` : ''}` };
    }

    // Prefer markdown (preserves headings, links, code), fall back to
    // textContent (plain prose), then to content (HTML — only if both
    // text variants are empty, which shouldn't happen but be safe).
    const body0 = result.markdown || result.textContent || result.content || '';
    const titlePrefix = result.title ? `# ${result.title}\n\n` : '';
    const fullText = titlePrefix + body0;
    const bytesRaw = result.rawHtml ? Buffer.byteLength(result.rawHtml, 'utf8') : (body0.length);

    return {
      content: fullText.substring(0, maxLength),
      type: 'text',
      url: result.url || url,
      bytesRaw,
      transport: 'agent-fetch',
      extractedFrom: result.extractionMethod || 'agent-fetch',
    };
  }

  async _nodeWebFetchTool(input, _redirectDepth = 0) {
    const { url, maxLength = 8000, method, body: reqBody, headers: extraHeaders } = input;
    if (_redirectDepth > 3) return { error: 'Too many redirects' };
    return new Promise((resolve) => {
      let resolved = false;
      let onAbort;
      const done = (result) => {
        if (resolved) return;
        resolved = true;
        clearTimeout(hardTimeout);
        clearTimeout(dataTimeout);
        if (abortSignal && onAbort) try { abortSignal.removeEventListener('abort', onAbort); } catch (e) { this.log.warn('[tools] abortSignal.removeEventListener failed: ' + e.message); }
        resolve(result);
      };

      const hardTimeout = setTimeout(() => {
        done({ error: `Fetch timed out after 20s: ${url}` });
        try { req.destroy(); } catch (e) { this.log.warn('[tools] req.destroy failed: ' + e.message); }
      }, 20000);

      // Abort signal from agent loop (Ctrl+C)
      const abortSignal = this._currentAbortSignal();
      if (abortSignal?.aborted) {
        resolve({ error: 'Aborted' });
        return;
      }
      onAbort = () => {
        done({ error: 'Aborted by user' });
        try { req.destroy(); } catch (e) { this.log.warn('[tools] req.destroy failed: ' + e.message); }
      };
      if (abortSignal) abortSignal.addEventListener('abort', onAbort, { once: true });

      // Data timeout — if no data received for 10s after response starts, abort
      let dataTimeout;
      const resetDataTimeout = () => {
        clearTimeout(dataTimeout);
        dataTimeout = setTimeout(() => {
          done({ error: `Stalled: no data for 10s from ${url}` });
          try { req.destroy(); } catch (e) { this.log.warn('[tools] req.destroy failed: ' + e.message); }
        }, 10000);
      };

      const fetchHeaders = { ...(extraHeaders || {}) };
      const fetchMethod = (method || 'GET').toUpperCase();
      const proto = url.startsWith('https') ? https : http;

      const reqOpts = {
        method: fetchMethod,
        headers: fetchHeaders,
        agent: url.startsWith('https') ? httpsAgent : httpAgent,
        timeout: 15000,
      };

      const req = proto.request(url, reqOpts, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          clearTimeout(hardTimeout);
          let redirectUrl = res.headers.location;
          try {
            const redir = new URL(redirectUrl, url);
            redirectUrl = redir.href;
            if (this._isBlockedHost(redir.hostname)) {
              done({ error: `Redirect blocked: ${redir.hostname} is a private/internal host` });
              return;
            }
          } catch {
            done({ error: `Invalid redirect URL: ${redirectUrl}` });
            return;
          }
          const shouldBecomeGet = res.statusCode === 303
            || ((res.statusCode === 301 || res.statusCode === 302) && fetchMethod !== 'GET' && fetchMethod !== 'HEAD');
          const redirectMethod = shouldBecomeGet ? 'GET' : fetchMethod;
          const redirectBody = shouldBecomeGet ? undefined : reqBody;
          this._nodeWebFetchTool({
            url: redirectUrl,
            maxLength,
            method: redirectMethod,
            body: redirectBody,
            headers: extraHeaders,
          }, _redirectDepth + 1).then(result => done(result));
          return;
        }
        if (res.statusCode !== 200) {
          let errData = '';
          res.on('data', c => { errData += c; if (errData.length > 2000) res.destroy(); });
          res.on('end', () => done({
            error: `HTTP ${res.statusCode}`,
            detail: errData.substring(0, 500),
            transport: 'node',
          }));
          return;
        }

        let data = '';
        resetDataTimeout(); // start data timeout on response begin
        res.on('data', chunk => {
          data += chunk;
          resetDataTimeout(); // reset on each chunk
          if (data.length > maxLength * 3) res.destroy();
        });
        res.on('end', () => {
          done(this._finalizeWebFetchResult({
            body: data,
            contentType: res.headers['content-type'] || '',
            url,
            maxLength,
            bytesRaw: data.length,
            transport: 'node',
          }));
        });
        res.on('error', (e) => done({ error: `Response error: ${e.message}` }));
      });

      req.on('error', (e) => done({ error: `Fetch failed: ${e.message}` }));
      req.setTimeout(15000, () => { req.destroy(); done({ error: 'Fetch socket timed out' }); });

      if (reqBody && fetchMethod !== 'GET') {
        const bodyStr = typeof reqBody === 'string' ? reqBody : JSON.stringify(reqBody);
        if (!fetchHeaders['Content-Type'] && !fetchHeaders['content-type']) {
          req.setHeader('Content-Type', 'application/json');
        }
        req.write(bodyStr);
      }
      req.end();
    });
  }

  async _vaultProxyFetch({ url, credential, method, body: reqBody, headers: extraHeaders, maxLength = 8000 }) {
    const managerUrl = this.config.managerUrl;
    const serviceKey = this.config.managerServiceKey;
    if (!managerUrl || !serviceKey) {
      return { error: 'Vault proxy unavailable — MANAGER_URL or MANAGER_SERVICE_KEY not configured' };
    }

    const proxyUrl = `${managerUrl}/api/vault/proxy`;
    const proxyBody = JSON.stringify({
      keyName: credential,
      url,
      method: method || 'GET',
      headers: extraHeaders || {},
      bodyContent: reqBody || null,
    });

    return new Promise((resolve) => {
      const proto = proxyUrl.startsWith('https') ? https : http;
      const req = proto.request(proxyUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Service-Key': serviceKey,
          'X-SPORE-Id': this.config.agentId || 'unknown',
          'Content-Length': Buffer.byteLength(proxyBody),
        },
        timeout: 60000,
      }, (res) => {
        let data = '';
        res.on('data', c => { data += c; if (data.length > maxLength * 3) res.destroy(); });
        res.on('end', () => {
          if (res.statusCode !== 200) {
            try { resolve({ error: `Vault proxy: HTTP ${res.statusCode}`, detail: JSON.parse(data).error || data.substring(0, 300) }); }
            catch { resolve({ error: `Vault proxy: HTTP ${res.statusCode}`, detail: data.substring(0, 300) }); }
            return;
          }
          const contentType = res.headers['content-type'] || '';
          if (contentType.includes('application/json')) {
            resolve({ content: data.substring(0, maxLength), type: 'json', url, proxied: true });
          } else {
            resolve({ content: data.substring(0, maxLength), type: 'text', url, proxied: true });
          }
        });
      });
      req.on('error', (e) => resolve({ error: `Vault proxy request failed: ${e.message}` }));
      req.on('timeout', () => { req.destroy(); resolve({ error: 'Vault proxy request timed out' }); });
      req.write(proxyBody);
      req.end();
    });
  }

  _extractTextFromHtml(html) {
    let text = html;

    // Pull <title> from the raw HTML before stripping anything else.
    const titleMatch = text.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const title = titleMatch ? titleMatch[1].trim() : '';

    // Strip whole tag+body blocks that never carry article content. Done
    // before article-root detection so a <main> wrapping chrome (sidebars,
    // comment forms, related-articles rails) yields cleaner text.
    const dropBlocks = [
      'script', 'style', 'svg', 'noscript', 'template',
      'picture', 'iframe', 'object', 'embed',
      'nav', 'footer', 'header', 'aside', 'form',
    ];
    for (const tag of dropBlocks) {
      text = text.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}>`, 'gi'), '');
      // Stray self-closing variants that didn't have a paired close tag.
      text = text.replace(new RegExp(`<${tag}\\b[^>]*\\/?>`, 'gi'), '');
    }

    // Prefer <article> or <main> as content root when present and
    // meaningful — slices out doc shell (search bars, login chrome,
    // sidebar trees) before extraction. Falls through to full body
    // otherwise.
    const articleMatch = text.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i)
      || text.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i);
    if (articleMatch && articleMatch[1].length > 200) {
      text = articleMatch[1];
    }

    // Convert structural tags into whitespace markers BEFORE the
    // tag-strip pass so paragraph breaks survive.
    text = text.replace(/<br\s*\/?>/gi, '\n');
    text = text.replace(/<\/p>/gi, '\n\n');
    text = text.replace(/<\/div>/gi, '\n');
    text = text.replace(/<\/h[1-6]>/gi, '\n\n');
    text = text.replace(/<li\b[^>]*>/gi, '- ');
    text = text.replace(/<[^>]+>/g, '');

    // Named entities — small whitelist; numeric refs handled below.
    const namedEntities = {
      '&nbsp;': ' ', '&amp;': '&', '&lt;': '<', '&gt;': '>',
      '&quot;': '"', '&apos;': "'", '&#39;': "'", '&#x27;': "'",
      '&hellip;': '…', '&mdash;': '—', '&ndash;': '–',
    };
    for (const [k, v] of Object.entries(namedEntities)) {
      text = text.replace(new RegExp(k, 'g'), v);
    }
    text = text.replace(/&#(\d+);/g, (_, n) => {
      try { return String.fromCodePoint(parseInt(n, 10)); } catch { return ''; }
    });
    text = text.replace(/&#x([\da-f]+);/gi, (_, n) => {
      try { return String.fromCodePoint(parseInt(n, 16)); } catch { return ''; }
    });

    text = text.replace(/\n{3,}/g, '\n\n');
    text = text.replace(/[ \t]+/g, ' ');
    text = text.trim();

    return title ? `# ${title}\n\n${text}` : text;
  }

  // Recover article content from SPA state blobs that frameworks ship
  // inline in the static HTML — Next.js (`__NEXT_DATA__`), Nuxt 3
  // (`__NUXT_DATA__`), Apollo (`__APOLLO_STATE__`), and similar. Most
  // doc sites that look "JS-rendered" actually have the full page text
  // in one of these blobs already; we just have to walk the JSON.
  //
  // Strategy: find a known script id, parse the JSON, walk it deeply,
  // collect every string value with newlines (a strong signal of prose
  // content vs. metadata), dedupe, and join. Returns null if nothing
  // useful surfaces.
  _extractFromStateBlob(html) {
    const scriptIds = [
      '__NEXT_DATA__',         // Next.js (react.dev, Vercel docs)
      '__NUXT_DATA__',         // Nuxt 3
      '__APOLLO_STATE__',      // Apollo Client
      '__INITIAL_STATE__',     // Vue / Vuex SSR
      '__INITIAL_PROPS__',     // misc SSR
      '__REDUX_STATE__',       // Redux SSR
    ];
    let json = null;
    for (const id of scriptIds) {
      const re = new RegExp(`<script\\b[^>]*\\bid=["']?${id}["']?[^>]*>([\\s\\S]*?)<\\/script>`, 'i');
      const m = html.match(re);
      if (m && m[1]) {
        try {
          json = JSON.parse(m[1].trim());
          break;
        } catch { /* keep trying other ids */ }
      }
    }
    if (!json) return null;

    // Walk the JSON depth-first; collect string values that look like
    // prose. Heuristic: contains a newline OR is long-ish and contains
    // a sentence-ending punctuation. Skip URLs, hashes, and short
    // metadata strings (titles, slugs, author names).
    const collected = new Set();
    const walk = (v, depth) => {
      if (depth > 12) return;
      if (typeof v === 'string') {
        const s = v.trim();
        if (s.length < 60) return;
        if (/^https?:\/\//.test(s)) return;
        if (/^[A-Fa-f0-9]{32,}$/.test(s)) return; // hash
        const looksLikeProse = s.includes('\n')
          || /[.!?]\s+[A-Z]/.test(s)
          || s.length > 200;
        if (looksLikeProse) collected.add(s);
        return;
      }
      if (Array.isArray(v)) {
        for (const item of v) walk(item, depth + 1);
        return;
      }
      if (v && typeof v === 'object') {
        for (const val of Object.values(v)) walk(val, depth + 1);
      }
    };
    try { walk(json, 0); } catch { /* JSON.parse'd it; walk shouldn't throw, but be safe */ }

    if (collected.size === 0) return null;
    // Sort by length descending — bigger blocks usually = the article body.
    return [...collected].sort((a, b) => b.length - a.length).join('\n\n');
  }

  // ── File I/O ─────────────────────────────────────────────────────────

  _toolFirstDefined(input, keys) {
    if (!input || typeof input !== 'object') return undefined;
    for (const key of keys) {
      if (Object.prototype.hasOwnProperty.call(input, key) && input[key] != null) return input[key];
    }
    return undefined;
  }

  _toolString(input, keys, fallback = '') {
    const value = this._toolFirstDefined(input, keys);
    return typeof value === 'string' ? value : fallback;
  }

  _toolPathInput(input) {
    return this._toolString(input, ['path', 'file', 'file_path', 'filePath', 'filename']);
  }

  _toolLineWindow(input) {
    let offset = this._toolFirstDefined(input, ['offset']);
    let limit = this._toolFirstDefined(input, ['limit']);
    if (offset != null || limit != null) {
      return {
        offset: offset == null ? undefined : Number(offset),
        limit: limit == null ? undefined : Number(limit),
      };
    }

    let start = this._toolFirstDefined(input, ['start_line', 'startLine', 'line_start', 'lineStart', 'from_line', 'fromLine', 'line']);
    let end = this._toolFirstDefined(input, ['end_line', 'endLine', 'line_end', 'lineEnd', 'to_line', 'toLine']);
    const range = this._toolFirstDefined(input, ['line_range', 'lineRange', 'range']);
    if ((start == null || end == null) && range != null) {
      if (Array.isArray(range) && range.length > 0) {
        start = start ?? range[0];
        end = end ?? range[1];
      } else if (typeof range === 'string') {
        const cleaned = range.toLowerCase()
          .replace(/\blines?\b/g, '')
          .replace(/\bl\b/g, '')
          .replace(/\s+/g, '')
          .replace(/\.\./g, '-')
          .replace(/[:,]/g, '-');
        const parts = cleaned.split('-').filter(Boolean);
        start = start ?? parts[0];
        end = end ?? parts[1];
      }
    }
    if (start == null && end == null) return { offset: undefined, limit: undefined };
    const startNum = Math.max(1, Number(start ?? end));
    const endNum = Number(end ?? 0);
    if (!Number.isFinite(startNum)) return { offset: undefined, limit: undefined };
    const out = { offset: startNum - 1, limit: undefined };
    if (Number.isFinite(endNum) && endNum >= startNum) out.limit = endNum - startNum + 1;
    return out;
  }

  _readFileTool(input) {
    const filePath = this._toolPathInput(input);
    const { offset, limit } = this._toolLineWindow(input);
    const safe = this._safePath(filePath);
    if (safe.error) return safe;

    try {
      if (!fs.existsSync(safe.path)) return { error: `File not found: ${safe.path}` };
      const stat = fs.statSync(safe.path);
      if (stat.size > 512 * 1024) return { error: `File too large (${(stat.size / 1024).toFixed(0)}KB). Use offset/limit params to read portions, or exec for binary inspection.` };

      // Reject binary files — check extension and content
      const binaryExts = /\.(mp3|mp4|wav|ogg|flac|aac|webm|avi|mkv|mov|png|jpg|jpeg|gif|bmp|webp|ico|svg|pdf|zip|tar|gz|bz2|7z|rar|exe|dll|so|dylib|bin|dat|db|db-shm|db-wal|sqlite|wasm|ttf|otf|woff|woff2|pyc|class|o|a)$/i;
      if (binaryExts.test(safe.path)) {
        return { error: `Binary file detected (${safe.path.split('.').pop()}). Use exec to inspect binary files (e.g., file, xxd, ffprobe, mediainfo).` };
      }

      const buf = fs.readFileSync(safe.path);
      // Check for null bytes in first 8KB — strong binary indicator
      const sample = buf.subarray(0, Math.min(8192, buf.length));
      if (sample.includes(0)) {
        return { error: `Binary content detected in ${safe.path}. Use exec to inspect binary files.` };
      }

      let content = buf.toString('utf8');
      if (offset !== undefined || limit !== undefined) {
        const lines = content.split('\n');
        const start = offset || 0;
        const end = limit ? start + limit : lines.length;
        content = lines.slice(start, end).join('\n');
      }
      return { content, path: safe.path, size: stat.size };
    } catch (e) {
      return { error: `Read failed: ${e.message}` };
    }
  }

  _writeFileTool(input) {
    const filePath = this._toolPathInput(input);
    const contentValue = this._toolFirstDefined(input, ['content', 'text', 'contents', 'body', 'data']);
    if (contentValue === undefined) {
      return { error: 'content is required for write_file. Aliases text, contents, body, and data are accepted; use content:"" only when intentionally writing an empty file.' };
    }
    const content = String(contentValue);
    const append = input.append === true;
    const safe = this._safePath(filePath, true);
    if (safe.error) return safe;

    // Guard: if the file already exists and is non-trivial, reject and
    // redirect to edit_file. This prevents multi-minute full-file rewrites
    // when a targeted edit would suffice.
    if (!append) {
      try {
        const existingStat = fs.statSync(safe.path);
        if (existingStat.size > 500) {
          return {
            error: `File "${safe.path}" already exists (${existingStat.size} bytes). Use edit_file to make targeted changes instead of rewriting the entire file. write_file should only be used for NEW files. If you truly need to replace everything, delete the file first with exec("rm path") then write_file.`,
          };
        }
      } catch (e) { this.log.warn('[tools] fs.statSync failed: ' + e.message); }
    }

    const automationGuard = this._guardCredentialAutomationWrite(safe.path, content);
    if (automationGuard?.error) return { error: automationGuard.error };

    const guard = this._guardCredentialWrite(safe.path, content);
    if (guard?.error) return { error: guard.error };

    try {
      const dir = path.dirname(safe.path);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

      if (append) {
        fs.appendFileSync(safe.path, content, 'utf8');
      } else {
        fs.writeFileSync(safe.path, content, 'utf8');
      }

      const result = { success: true, path: safe.path, bytes: Buffer.byteLength(content) };
      if (guard?.warning) result.security_warning = guard.warning;
      return result;
    } catch (e) {
      return { error: `Write failed: ${e.message}` };
    }
  }

  _checkForExposedKeys(filePath, content) {
    if (typeof content !== 'string' || !content) return null;

    const patterns = [
      { re: /(?:sk-|sk-proj-)[A-Za-z0-9_-]{20,}/g, name: 'OpenAI/Anthropic key' },
      { re: /(?:key-)[A-Fa-f0-9]{32,}/g, name: 'API key (key-prefix)' },
      { re: /(?:Bearer\s+)[A-Za-z0-9_.-]{30,}/g, name: 'Bearer token' },
      { re: /['"][A-Za-z0-9_]{2,}(?:_API_KEY|_SECRET|_TOKEN)\s*['"]:\s*['"][A-Za-z0-9_.\-]{16,}['"]/gi, name: 'hardcoded credential' },
      { re: /(?:api[_-]?key|apikey|secret|token|password|auth)\s*[:=]\s*['"][A-Za-z0-9_.\-/+]{20,}['"]/gi, name: 'inline credential' },
    ];

    const found = [];
    for (const { re, name } of patterns) {
      const matches = content.match(re);
      if (matches) found.push({ type: name, count: matches.length });
    }

    // Also check if any known env var values appear verbatim
    const SENSITIVE = /KEY|TOKEN|SECRET|PASS|AUTH/i;
    for (const [k, v] of Object.entries(process.env)) {
      if (!SENSITIVE.test(k) || !v || v.length < 16) continue;
      if (content.includes(v)) {
        found.push({ type: `env:${k}`, count: 1 });
      }
    }

    if (found.length === 0) return null;
    return found.map(f => `${f.type} (×${f.count})`).join(', ');
  }

  _guardCredentialAutomationWrite(filePath, content) {
    if (this._credentialGuardModeValue() !== 'block') return null;
    if (typeof content !== 'string' || !content) return null;
    const lower = content.toLowerCase();
    const looksLikeCredentialAutomation =
      /\bsshpass\b/.test(lower) ||
      (/\b(?:import\s+pexpect|from\s+pexpect\s+import|pexpect\.spawn)\b/.test(lower) &&
        /\b(?:ssh|scp|sftp)\b/.test(lower) &&
        /\b(?:password|passphrase|sendline)\b/.test(lower)) ||
      (/\bexpect\b/.test(lower) &&
        /\b(?:spawn\s+(?:ssh|scp|sftp)|(?:ssh|scp|sftp)\s+)/.test(lower) &&
        /\b(?:password|passphrase|send)\b/.test(lower));
    if (!looksLikeCredentialAutomation) return null;
    return {
      error: `Refused to write ${filePath}: scripted SSH password automation is not allowed. Use saved SSH credentials/sidecar, key-based auth, or ask the user to configure the credential explicitly. Do not work around package vetting or credential prompts with expect/pexpect/sshpass scripts.`,
    };
  }

  // Decides what to do about a write whose content matched _checkForExposedKeys.
  // Returns null to allow, { warning } to allow with a note, { error } to block.
  _guardCredentialWrite(filePath, content) {
    const guardMode = this._credentialGuardModeValue();
    if (guardMode === 'off') return null;
    const summary = this._checkForExposedKeys(filePath, content);
    if (!summary) return null;
    const advice = `Possible exposed credentials in ${filePath}: ${summary}. ` +
      'API keys in writable files can be stolen or accidentally committed. Two secure alternatives: ' +
      '(1) call web_fetch with the credential parameter for server-side API calls; ' +
      '(2) for webapp frontend calls, write /workspace/web/.api-proxy.json with $VAULT:KEY_NAME headers and call /api/proxy/<route> — keys are injected server-side from the vault.';
    if (guardMode === 'warn') {
      this.log.warn(`[security] ${advice}`);
      return { warning: `⚠️ SECURITY: ${advice}` };
    }
    this.log.warn(`[security] Refused write: ${advice}`);
    return { error: `Refused to write ${filePath}: ${summary}. ${advice} Set PERSONA_CREDENTIAL_GUARD=warn (or SPORE_CREDENTIAL_GUARD=warn) to override or off to disable.` };
  }

  _editFileTool(input) {
    const filePath = this._toolPathInput(input);
    const old_text = this._toolFirstDefined(input, ['old_text', 'old_string', 'oldString', 'old_blob', 'oldBlob', 'old_str', 'oldStr', 'old', 'find', 'search']);
    const new_text = this._toolFirstDefined(input, ['new_text', 'new_string', 'newString', 'new_blob', 'newBlob', 'new_str', 'newStr', 'new', 'replace', 'replacement']);
    const all = input?.all ?? input?.replace_all ?? input?.replaceAll ?? false;
    const safe = this._safePath(filePath, true);
    if (safe.error) return safe;
    if (typeof old_text !== 'string' || old_text.length === 0) {
      return { error: 'old_text is required for edit_file. Use exact current file text; aliases old_string, old_blob, and old_str are accepted.' };
    }
    if (typeof new_text !== 'string') {
      return { error: 'new_text is required for edit_file. Use an empty string when deleting text; aliases new_string, new_blob, and new_str are accepted.' };
    }

    try {
      if (!fs.existsSync(safe.path)) return { error: `File not found: ${safe.path}` };
      const content = fs.readFileSync(safe.path, 'utf8');

      if (!content.includes(old_text)) {
        const preview = old_text.split('\n')[0].substring(0, 60);
        return { error: `old_text not found in file. First line searched: "${preview}". File has ${content.split('\n').length} lines. Use read_file to check the exact content.` };
      }

      const count = content.split(old_text).length - 1;
      if (count > 1 && !all) {
        return { error: `old_text matches ${count} locations. Add more surrounding context to match uniquely, or set all:true.` };
      }

      const updated = all ? content.replaceAll(old_text, new_text) : content.replace(old_text, new_text);
      // Judge what the edit adds, not the file it lands in: a large file can hold
      // the words "expect", "ssh " and "send" without scripting a password prompt.
      // An edit is refused when it turns a clean file into a matching one, or when
      // the text it inserts matches by itself.
      const automationGuard = this._guardCredentialAutomationWrite(safe.path, updated);
      const alreadyMatched = !!this._guardCredentialAutomationWrite(safe.path, content)?.error;
      const insertedMatches = !!this._guardCredentialAutomationWrite(safe.path, String(new_text || ''))?.error;
      if (automationGuard?.error && (!alreadyMatched || insertedMatches)) return { error: automationGuard.error };
      const guard = this._guardCredentialWrite(safe.path, updated);
      if (guard?.error) return { error: guard.error };
      fs.writeFileSync(safe.path, updated, 'utf8');
      const result = { success: true, path: safe.path, replacements: all ? count : 1 };
      if (guard?.warning) result.security_warning = guard.warning;
      return result;
    } catch (e) {
      return { error: `Edit failed: ${e.message}` };
    }
  }

  // ── Search tools (server-side fallback for non-CLI sessions) ──────
  // For acorn sessions, the CLI claims grep+glob locally and runs them
  // in Go (see spore-code/internal/tools/search.go). These handlers
  // are the server-side path used when there's no CLI or the CLI is
  // disconnected. Mirrors the Go implementation's caps and noise-dir
  // skip list for predictable cross-session behavior.

  _searchNoiseDirs() {
    return new Set(['.git', 'node_modules', '__pycache__', '.venv', 'venv', 'dist', 'build', '.next', '.cache', 'target']);
  }

  _grepTool(input) {
    const pattern = String(this._toolFirstDefined(input, ['pattern', 'query', 'q', 'regex', 'search', 'term']) || '');
    if (!pattern) return { error: 'pattern is required' };
    const safe = this._safePath(this._toolPathInput(input) || this._toolString(input, ['dir', 'directory', 'folder', 'cwd']) || (this.config.workspacePath || process.cwd()));
    if (safe.error) return safe;
    const root = safe.path;
    const fileGlob = String(this._toolFirstDefined(input, ['glob', 'file_glob', 'fileGlob', 'filename_glob', 'filenameGlob', 'type']) || '');
    let re;
    try {
      const flags = input['-i'] ? 'i' : '';
      re = new RegExp(pattern, flags);
    } catch (e) {
      return { error: `Invalid regex: ${e.message}` };
    }
    const noise = this._searchNoiseDirs();
    const results = [];
    let truncated = false;
    const cap = 200;
    const lineCap = 200;

    const walk = (dir) => {
      if (results.length >= cap) return;
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const ent of entries) {
        if (results.length >= cap) { truncated = true; return; }
        const name = ent.name;
        if (ent.isDirectory()) {
          if (name.startsWith('.') || noise.has(name)) continue;
          walk(path.join(dir, name));
          continue;
        }
        if (!ent.isFile()) continue;
        if (fileGlob) {
          // Translate the glob to a RegExp the same way Go's
          // filepath.Match does for basic *, ?, [abc].
          const g = fileGlob.replace(/[.+^${}()|]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
          if (!new RegExp('^' + g + '$').test(name)) continue;
        }
        const full = path.join(dir, name);
        const rel = path.relative(root, full);
        let buf;
        try {
          const st = fs.statSync(full);
          if (st.size > 4 * 1024 * 1024) continue; // skip huge files like Go's 4MB scanner buf
          buf = fs.readFileSync(full);
        } catch { continue; }
        // Skip likely-binary
        const sample = buf.subarray(0, Math.min(8192, buf.length));
        if (sample.includes(0)) continue;
        const text = buf.toString('utf8');
        const lines = text.split('\n');
        for (let i = 0; i < lines.length; i++) {
          if (re.test(lines[i])) {
            let t = lines[i];
            if (t.length > lineCap) t = t.substring(0, lineCap);
            results.push({ file: rel, line: i + 1, text: t });
            if (results.length >= cap) { truncated = true; return; }
          }
        }
      }
    };
    walk(root);
    const out = { results, count: results.length };
    if (truncated) out.truncated = true;
    return out;
  }

  _globTool(input) {
    const pattern = String(this._toolFirstDefined(input, ['pattern', 'glob', 'file_glob', 'fileGlob', 'match']) || '*');
    const safe = this._safePath(this._toolPathInput(input) || this._toolString(input, ['dir', 'directory', 'folder', 'cwd']) || (this.config.workspacePath || process.cwd()));
    if (safe.error) return safe;
    const root = safe.path;
    const noise = this._searchNoiseDirs();
    // Same glob → regex translation as _grepTool. Match against either the
    // basename or the path-relative-to-root, mirroring the Go impl.
    const g = pattern.replace(/[.+^${}()|]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
    const re = new RegExp('^' + g + '$');
    const matches = [];
    const cap = 500;
    const walk = (dir) => {
      if (matches.length >= cap) return;
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const ent of entries) {
        if (matches.length >= cap) return;
        const name = ent.name;
        if (ent.isDirectory()) {
          if (name.startsWith('.') || noise.has(name)) continue;
          walk(path.join(dir, name));
          continue;
        }
        const full = path.join(dir, name);
        const rel = path.relative(root, full);
        if (re.test(rel) || re.test(name)) matches.push(rel);
      }
    };
    walk(root);
    return { matches, count: matches.length };
  }

  _toolWorkdir(inputPath) {
    const safe = this._safePath(inputPath || (this.config.workspacePath || process.cwd()));
    if (safe.error) return safe;
    try {
      const st = fs.statSync(safe.path);
      if (!st.isDirectory()) return { error: `${safe.path} is not a directory` };
    } catch (e) {
      return { error: `Directory not found: ${safe.path}` };
    }
    return { path: safe.path };
  }

  _shellQuote(s) {
    return `'${String(s).replace(/'/g, `'\\''`)}'`;
  }

  _truncateText(s, limit = 20000) {
    s = String(s || '');
    if (s.length <= limit) return s;
    return s.slice(0, limit) + `\n... [truncated ${s.length - limit} chars]`;
  }

  // ── Read-only Server Workspace Tools (operator CLI only) ──────────

  _isBlockedServerWorkspaceEntry(relPath, basename) {
    const base = String(basename || path.basename(String(relPath || ""))).toLowerCase();
    if (!base) return false;
    if (
      base === ".env" ||
      base.startsWith(".env.") ||
      base === ".ha-mcp.env" ||
      base.endsWith(".env") ||
      base === ".spore-users.json" ||
      base === ".persona-users.json" ||
      base === ".netrc" ||
      base === "credentials.json" ||
      base === "secrets.json" ||
      base === "hosts.yml" ||
      base === "auth.json" ||
      base === ".api-proxy.json" ||
      base.endsWith(".key") ||
      base.endsWith(".pem") ||
      base.endsWith(".p12") ||
      base.endsWith(".pfx") ||
      base === "id_rsa" ||
      base === "id_ed25519" ||
      base === "id_ecdsa" ||
      base.startsWith("id_rsa.") ||
      base.startsWith("id_ed25519.") ||
      base.startsWith("id_ecdsa.") ||
      base.endsWith("_ed25519") ||
      base.endsWith("_rsa")
    ) {
      return true;
    }
    const normalized = String(relPath || "").replace(/\\/g, "/");
    const segments = normalized.split("/").filter(Boolean);
    for (const seg of segments) {
      const s = seg.toLowerCase();
      if (
        s === ".ssh" ||
        s === ".gnupg" ||
        s === ".aws" ||
        s === ".env" ||
        s.startsWith(".env.") ||
        s === ".ha-mcp.env" ||
        s.endsWith(".env")
      ) {
        return true;
      }
    }
    // Block gh CLI / cloud auth config folders (e.g. .config/gh/hosts.yml)
    if (/(?:^|\/)\.config\/(?:gh|gcloud|aws)(?:\/|$)/i.test(normalized)) {
      return true;
    }
    return false;
  }

  _globToRegExp(globPattern) {
    const escaped = String(globPattern || "*")
      .replace(/[.+^${}()|[\]\\]/g, (ch) => "\\" + ch)
      .replace(/\*/g, ".*")
      .replace(/\?/g, ".");
    return new RegExp("^" + escaped + "$");
  }

  _safeServerWorkspacePath(rawPath, { allowRoot = false } = {}) {
    const ctx = this._ctx() || {};
    const platform = String(ctx.platform ?? this._currentPlatform ?? "").toLowerCase();
    if (platform !== "cli") {
      return {
        error: "BLOCKED: server_* workspace tools are only available in Persona Code CLI sessions.",
        blocked: true,
        reason: "cli_only",
      };
    }
    const speaker = this._resolveGraphSpeaker(ctx);
    if (isMember(this.config, { userRole: speaker.userRole || ctx.userRole || "cli", userId: speaker.userId || ctx.userId })) {
      return {
        error: "BLOCKED: server workspace tools are restricted to the operator.",
        blocked: true,
        reason: "not_operator",
      };
    }
    if (!speaker.isOperator) {
      return {
        error: "BLOCKED: server workspace tools require an authenticated operator session.",
        blocked: true,
        reason: "not_operator",
      };
    }

    const configuredRoot = path.resolve(this.config.workspacePath || process.cwd());
    let realRoot = configuredRoot;
    try {
      if (fs.existsSync(configuredRoot)) realRoot = fs.realpathSync(configuredRoot);
    } catch { /* fall back to configuredRoot */ }

    const trimmed = String(rawPath ?? "").trim();
    if (!trimmed && !allowRoot) return { error: "path is required" };

    const candidate = !trimmed || trimmed === "."
      ? configuredRoot
      : (path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(configuredRoot, trimmed));

    const isInside = (target, root) => {
      const rel = path.relative(root, target);
      return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
    };

    if (!isInside(candidate, configuredRoot) && !isInside(candidate, realRoot)) {
      return { error: "Access denied: path must stay inside the Persona server workspace." };
    }

    let realCandidate = candidate;
    try {
      if (fs.existsSync(candidate)) {
        realCandidate = fs.realpathSync(candidate);
      } else {
        let parent = path.dirname(candidate);
        while (parent && parent !== path.dirname(parent) && !fs.existsSync(parent)) {
          parent = path.dirname(parent);
        }
        if (fs.existsSync(parent)) {
          const realParent = fs.realpathSync(parent);
          realCandidate = path.resolve(realParent, path.relative(parent, candidate));
        }
      }
    } catch (e) {
      return { error: `Access denied: could not resolve path (${e.message})` };
    }

    if (!isInside(realCandidate, realRoot)) {
      return { error: "Access denied: path escapes the Persona server workspace." };
    }

    const relFromRoot = path.relative(realRoot, realCandidate).replace(/\\/g, "/");
    if (relFromRoot && this._isBlockedServerWorkspaceEntry(relFromRoot, path.basename(realCandidate))) {
      return { error: "Access denied: protected credential or secret file." };
    }

    return {
      path: realCandidate,
      root: realRoot,
      relPath: relFromRoot || ".",
    };
  }

  _serverReadFileTool(input = {}) {
    const filePath = this._toolPathInput(input);
    const { offset, limit } = this._toolLineWindow(input);
    const safe = this._safeServerWorkspacePath(filePath, { allowRoot: false });
    if (safe.error) return safe;

    try {
      if (!fs.existsSync(safe.path)) return { error: `File not found in server workspace: ${safe.relPath}` };
      const stat = fs.statSync(safe.path);
      if (stat.isDirectory()) return { error: `${safe.relPath} is a directory. Use server_list_dir instead.` };
      if (stat.size > 512 * 1024) return { error: `File too large (${(stat.size / 1024).toFixed(0)}KB). Use offset/limit params to read portions.` };

      const binaryExts = /\.(mp3|mp4|wav|ogg|flac|aac|webm|avi|mkv|mov|png|jpg|jpeg|gif|bmp|webp|ico|svg|pdf|zip|tar|gz|bz2|7z|rar|exe|dll|so|dylib|bin|dat|db|db-shm|db-wal|sqlite|wasm|ttf|otf|woff|woff2|pyc|class|o|a)$/i;
      if (binaryExts.test(safe.path)) {
        return { error: `Binary file detected (${safe.path.split(".").pop()}). server_read_file only reads text files.` };
      }

      const buf = fs.readFileSync(safe.path);
      const sample = buf.subarray(0, Math.min(8192, buf.length));
      if (sample.includes(0)) {
        return { error: `Binary content detected in ${safe.relPath}.` };
      }

      let content = buf.toString("utf8");
      if (offset !== undefined || limit !== undefined) {
        const lines = content.split("\n");
        const start = offset || 0;
        const end = limit ? start + limit : lines.length;
        content = lines.slice(start, end).join("\n");
      }
      return { content, path: safe.relPath, size: stat.size, scope: "server_workspace" };
    } catch (e) {
      return { error: `server_read_file failed: ${e.message}` };
    }
  }

  _serverGrepTool(input = {}) {
    const pattern = String(this._toolFirstDefined(input, ["pattern", "query", "q", "regex", "search", "term"]) || "");
    if (!pattern) return { error: "pattern is required" };
    const safe = this._safeServerWorkspacePath(
      this._toolPathInput(input) || this._toolString(input, ["dir", "directory", "folder", "cwd"]) || ".",
      { allowRoot: true },
    );
    if (safe.error) return safe;

    try {
      if (!fs.existsSync(safe.path)) return { error: `Path not found in server workspace: ${safe.relPath}` };
    } catch (e) {
      return { error: `server_grep failed: ${e.message}` };
    }

    const root = safe.path;
    const workspaceRoot = safe.root;
    const fileGlob = String(this._toolFirstDefined(input, ["glob", "file_glob", "fileGlob", "filename_glob", "filenameGlob", "type"]) || "");
    const fileGlobRe = fileGlob ? this._globToRegExp(fileGlob) : null;
    let re;
    try {
      const flags = input["-i"] ? "i" : "";
      re = new RegExp(pattern, flags);
    } catch (e) {
      return { error: `Invalid regex: ${e.message}` };
    }
    const noise = this._searchNoiseDirs();
    const results = [];
    let truncated = false;
    const cap = 200;
    const lineCap = 200;
    const isInside = (target, base) => {
      const rel = path.relative(base, target);
      return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
    };

    const scanFile = (full) => {
      let realFull = full;
      try { realFull = fs.realpathSync(full); } catch { return; }
      if (!isInside(realFull, workspaceRoot)) return;
      const relFromWs = path.relative(workspaceRoot, realFull).replace(/\\/g, "/");
      if (this._isBlockedServerWorkspaceEntry(relFromWs, path.basename(realFull))) return;
      const rel = path.relative(root, full).replace(/\\/g, "/") || path.basename(full);
      let buf;
      try {
        const st = fs.statSync(realFull);
        if (!st.isFile() || st.size > 4 * 1024 * 1024) return;
        buf = fs.readFileSync(realFull);
      } catch { return; }
      const sample = buf.subarray(0, Math.min(8192, buf.length));
      if (sample.includes(0)) return;
      const lines = buf.toString("utf8").split("\n");
      for (let i = 0; i < lines.length; i++) {
        if (re.test(lines[i])) {
          let t = lines[i];
          if (t.length > lineCap) t = t.substring(0, lineCap);
          results.push({ file: rel, line: i + 1, text: t });
          if (results.length >= cap) { truncated = true; return; }
        }
      }
    };

    const stRoot = fs.statSync(root);
    if (stRoot.isFile()) {
      scanFile(root);
    } else {
      const walk = (dir) => {
        if (results.length >= cap) return;
        let entries;
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const ent of entries) {
          if (results.length >= cap) { truncated = true; return; }
          const name = ent.name;
          const full = path.join(dir, name);
          const relFromWs = path.relative(workspaceRoot, full).replace(/\\/g, "/");
          if (this._isBlockedServerWorkspaceEntry(relFromWs, name)) continue;
          if (ent.isSymbolicLink()) continue;
          if (ent.isDirectory()) {
            if (name.startsWith(".") || noise.has(name)) continue;
            walk(full);
            continue;
          }
          if (!ent.isFile()) continue;
          if (fileGlobRe && !fileGlobRe.test(name)) continue;
          scanFile(full);
        }
      };
      walk(root);
    }

    const out = { path: safe.relPath, results, count: results.length, scope: "server_workspace" };
    if (truncated) out.truncated = true;
    return out;
  }

  _serverGlobTool(input = {}) {
    const pattern = String(this._toolFirstDefined(input, ["pattern", "glob", "file_glob", "fileGlob", "match"]) || "*");
    const safe = this._safeServerWorkspacePath(
      this._toolPathInput(input) || this._toolString(input, ["dir", "directory", "folder", "cwd"]) || ".",
      { allowRoot: true },
    );
    if (safe.error) return safe;

    try {
      const st = fs.statSync(safe.path);
      if (!st.isDirectory()) return { error: `${safe.relPath} is not a directory` };
    } catch {
      return { error: `Directory not found in server workspace: ${safe.relPath}` };
    }

    const root = safe.path;
    const workspaceRoot = safe.root;
    const noise = this._searchNoiseDirs();
    const re = this._globToRegExp(pattern);
    const matches = [];
    const cap = 500;
    const walk = (dir) => {
      if (matches.length >= cap) return;
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const ent of entries) {
        if (matches.length >= cap) return;
        const name = ent.name;
        const full = path.join(dir, name);
        const relFromWs = path.relative(workspaceRoot, full).replace(/\\/g, "/");
        if (this._isBlockedServerWorkspaceEntry(relFromWs, name)) continue;
        if (ent.isSymbolicLink()) continue;
        if (ent.isDirectory()) {
          if (name.startsWith(".") || noise.has(name)) continue;
          walk(full);
          continue;
        }
        if (!ent.isFile()) continue;
        const rel = path.relative(root, full).replace(/\\/g, "/");
        if (re.test(rel) || re.test(name)) matches.push(rel);
      }
    };
    walk(root);
    return { path: safe.relPath, matches, count: matches.length, scope: "server_workspace" };
  }

  _serverListDirTool(input = {}) {
    const safe = this._safeServerWorkspacePath(
      this._toolPathInput(input) || this._toolString(input, ["dir", "directory", "folder", "cwd"]) || ".",
      { allowRoot: true },
    );
    if (safe.error) return safe;

    try {
      const st = fs.statSync(safe.path);
      if (!st.isDirectory()) return { error: `${safe.relPath} is not a directory` };
    } catch {
      return { error: `Directory not found in server workspace: ${safe.relPath}` };
    }

    const includeHidden = input.include_hidden === true;
    const maxEntries = Math.min(Math.max(Number(input.max_entries || 200), 1), 1000);
    const noise = this._searchNoiseDirs();
    try {
      const entries = [];
      for (const ent of fs.readdirSync(safe.path, { withFileTypes: true })) {
        const full = path.join(safe.path, ent.name);
        const relFromWs = path.relative(safe.root, full).replace(/\\/g, "/");
        if (this._isBlockedServerWorkspaceEntry(relFromWs, ent.name)) continue;
        if (!includeHidden && ent.name.startsWith(".")) continue;
        if (!includeHidden && ent.isDirectory() && noise.has(ent.name)) continue;
        let stat = null;
        try { stat = fs.lstatSync(full); } catch { /* best effort */ }
        entries.push({
          name: ent.name,
          path: relFromWs,
          type: ent.isDirectory() ? "dir" : ent.isFile() ? "file" : ent.isSymbolicLink() ? "symlink" : "other",
          size: stat?.size || 0,
          mtime: stat?.mtime?.toISOString?.() || null,
        });
      }
      entries.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === "dir" ? -1 : 1));
      const truncated = entries.length > maxEntries;
      return {
        path: safe.relPath,
        entries: entries.slice(0, maxEntries),
        count: Math.min(entries.length, maxEntries),
        total: entries.length,
        truncated,
        scope: "server_workspace",
      };
    } catch (e) {
      return { error: `server_list_dir failed: ${e.message}` };
    }
  }

  _listDirTool(input) {
    const safe = this._toolWorkdir(this._toolPathInput(input) || this._toolString(input, ['dir', 'directory', 'folder', 'cwd']));
    if (safe.error) return safe;
    const includeHidden = input.include_hidden === true;
    const maxEntries = Math.min(Math.max(Number(input.max_entries || 200), 1), 1000);
    const noise = this._searchNoiseDirs();
    try {
      const entries = [];
      for (const ent of fs.readdirSync(safe.path, { withFileTypes: true })) {
        if (!includeHidden && ent.name.startsWith('.')) continue;
        if (!includeHidden && ent.isDirectory() && noise.has(ent.name)) continue;
        const full = path.join(safe.path, ent.name);
        let stat = null;
        try { stat = fs.statSync(full); } catch { /* best effort */ }
        entries.push({
          name: ent.name,
          path: path.relative(safe.path, full) || ent.name,
          type: ent.isDirectory() ? 'dir' : ent.isFile() ? 'file' : ent.isSymbolicLink() ? 'symlink' : 'other',
          size: stat?.size || 0,
          mtime: stat?.mtime?.toISOString?.() || null,
        });
      }
      entries.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1));
      const truncated = entries.length > maxEntries;
      return { path: safe.path, entries: entries.slice(0, maxEntries), count: Math.min(entries.length, maxEntries), total: entries.length, truncated };
    } catch (e) {
      return { error: `list_dir failed: ${e.message}` };
    }
  }

  _readManyFilesTool(input) {
    const rawPaths = this._toolFirstDefined(input, ['paths', 'files', 'file_paths', 'filePaths']);
    const paths = Array.isArray(rawPaths) ? rawPaths.slice(0, 20) : [];
    if (paths.length === 0) return { error: 'paths is required' };
    const window = this._toolLineWindow(input);
    const limit = window.limit === undefined ? 400 : Number(window.limit);
    const offset = window.offset === undefined ? 0 : Number(window.offset);
    const files = paths.map(p => ({ path: p, result: this._readFileTool({ path: p, limit, offset }) }));
    return { files, count: files.length, truncated: Array.isArray(rawPaths) && rawPaths.length > paths.length };
  }

  async _gitStatusTool(input) {
    const wd = this._toolWorkdir(this._toolPathInput(input) || this._toolString(input, ['dir', 'directory', 'folder', 'cwd']));
    if (wd.error) return wd;
    const result = await this._execTool({ command: 'git status --short --branch && git diff --stat', workdir: wd.path, timeout: 30000 });
    if (result.error) return result;
    return { ok: true, path: wd.path, output: this._truncateText(result.output, 12000) };
  }

  async _gitDiffTool(input) {
    let inputPath = this._toolPathInput(input) || this._toolString(input, ['dir', 'directory', 'folder', 'cwd']);
    let file = this._toolString(input, ['file', 'filepath', 'file_path', 'filePath']);
    if (inputPath && !file) {
      const safe = this._safePath(inputPath);
      if (!safe.error) {
        try {
          const st = fs.statSync(safe.path);
          if (st.isFile()) {
            inputPath = path.dirname(safe.path);
            file = path.basename(safe.path);
          }
        } catch { /* fall through to _toolWorkdir for the normal error */ }
      }
    }
    const wd = this._toolWorkdir(inputPath);
    if (wd.error) return wd;
    const parts = ['git', 'diff'];
    if (input.staged) parts.push('--staged');
    if (input.stat) parts.push('--stat');
    if (input.ref) parts.push(this._shellQuote(input.ref));
    if (file) parts.push('--', this._shellQuote(file));
    const result = await this._execTool({ command: parts.join(' '), workdir: wd.path, timeout: 60000 });
    if (result.error) return result;
    const limit = Math.min(Math.max(Number(input.limit || 20000), 1000), 100000);
    return { ok: true, path: wd.path, file: file || null, output: this._truncateText(result.output, limit) };
  }

  _patchPaths(diff) {
    const paths = [];
    for (const line of String(diff || '').split('\n')) {
      if (!/^(---|\+\+\+) /.test(line)) continue;
      let p = line.slice(4).trim().split(/\s+/)[0];
      if (p === '/dev/null') continue;
      if (p.startsWith('a/') || p.startsWith('b/')) p = p.slice(2);
      if (!p || path.isAbsolute(p) || p.split(/[\\/]+/).includes('..')) {
        return { error: `Unsafe patch path: ${p || '(empty)'}` };
      }
      paths.push(p);
    }
    return { paths: [...new Set(paths)] };
  }

  async _patchFileTool(input) {
    const diff = String(this._toolFirstDefined(input, ['patch', 'diff', 'unified_diff', 'unifiedDiff']) || '');
    if (!diff.trim()) return { error: 'patch is required' };
    const pathCheck = this._patchPaths(diff);
    if (pathCheck.error) return pathCheck;
    const wd = this._toolWorkdir(this._toolPathInput(input) || this._toolString(input, ['dir', 'directory', 'folder', 'cwd']));
    if (wd.error) return wd;
    const tmp = path.join('/tmp', `spore-patch-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.diff`);
    try {
      fs.writeFileSync(tmp, diff, 'utf8');
      const quoted = this._shellQuote(tmp);
      const check = await this._execTool({ command: `git apply --check ${quoted}`, workdir: wd.path, timeout: 60000 });
      if (check.error) return { ...check, checked: false };
      if (input.dry_run === true) return { ok: true, dry_run: true, paths: pathCheck.paths, output: check.output || '' };
      const applied = await this._execTool({ command: `git apply ${quoted}`, workdir: wd.path, timeout: 60000 });
      if (applied.error) return applied;
      return { ok: true, dry_run: false, paths: pathCheck.paths, output: applied.output || '' };
    } catch (e) {
      return { error: `patch_file failed: ${e.message}` };
    } finally {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    }
  }

  _detectTestCommand(dir) {
    const pkg = path.join(dir, 'package.json');
    if (fs.existsSync(pkg)) {
      try {
        const json = JSON.parse(fs.readFileSync(pkg, 'utf8'));
        if (json.scripts?.test) {
          if (fs.existsSync(path.join(dir, 'bun.lockb'))) return 'bun test';
          if (fs.existsSync(path.join(dir, 'pnpm-lock.yaml'))) return 'pnpm test';
          if (fs.existsSync(path.join(dir, 'yarn.lock'))) return 'yarn test';
          return 'npm test';
        }
      } catch { /* fall through */ }
    }
    if (fs.existsSync(path.join(dir, 'go.mod'))) return 'go test ./...';
    if (fs.existsSync(path.join(dir, 'Cargo.toml'))) return 'cargo test';
    if (fs.existsSync(path.join(dir, 'pyproject.toml')) || fs.existsSync(path.join(dir, 'pytest.ini'))) return 'pytest';
    return null;
  }

  async _runTestsTool(input) {
    const wd = this._toolWorkdir(this._toolPathInput(input) || this._toolString(input, ['dir', 'directory', 'folder', 'cwd']));
    if (wd.error) return wd;
    const command = String(this._toolFirstDefined(input, ['command', 'cmd', 'shell_command', 'shellCommand']) || this._detectTestCommand(wd.path) || '');
    if (!command) return { error: 'No test command supplied and no standard project test command detected.' };
    const result = await this._execTool({ command, workdir: wd.path, timeout: Math.min(Number(input.timeout || 120000), 600000) });
    return { ok: !result.error, command, path: wd.path, ...result };
  }

  _bgListTool() {
    return {
      ok: true,
      note: 'Server-side background process metadata is limited to active exec PIDs. Persona Code sessions get full bg_list/bg_tail/bg_kill from the CLI.',
      processes: [...this._trackedPids].map(pid => ({ pid, running: true })),
    };
  }

  _bgTailTool(input) {
    return { ok: false, error: `No server-side log buffer is available for background id ${input.id}. Use exec output or Persona Code bg_tail for CLI-spawned processes.` };
  }

  _bgKillTool(input) {
    const pid = Number(input.id);
    if (!Number.isFinite(pid)) return { error: 'id is required' };
    if (!this._trackedPids.has(pid)) return { ok: false, error: `No tracked process with pid ${pid}` };
    try {
      process.kill(pid, 'SIGTERM');
      return { ok: true, killed: pid };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }

  _isFrameworkFile(resolved) {
    const frameworkPattern = /^\/app\/(agent|discord|context|tools|config|sessions|learner|feed|gateway|maintainer|embedder|spore|persona)\.(js|json)$/;
    if (frameworkPattern.test(resolved)) return true;
    if (resolved === '/app/.env') return true;
    return false;
  }

  _safePath(p, isWrite = false) {
    if (!p) return { error: 'Path required' };
    const workspace = this.config.workspacePath || process.cwd();
    const resolved = path.isAbsolute(p) ? path.resolve(p) : path.resolve(workspace, p);

    // Resolve symlinks to prevent traversal via symlink chains
    let realResolved = resolved;
    try {
      if (fs.existsSync(resolved)) realResolved = fs.realpathSync(resolved);
    } catch (e) { this.log.warn('[tools] fs.existsSync failed: ' + e.message); }

    // Block all .env files anywhere
    const basename = path.basename(realResolved);
    if (basename === '.env' || basename === '.spore-users.json' || basename === '.persona-users.json') {
      return { error: 'Access denied: protected file' };
    }

    // Allowlist: only these directories are accessible
    const hostPaths = (this.config.hostReadPaths || []).map(hp => `/host${hp}`);
    const extraPaths = this.config.extraPaths || [];
    const allowedRead = [workspace, '/app', '/tmp', '/data', ...hostPaths, ...extraPaths];
    const allowedWrite = [workspace, '/tmp', '/app/static', ...extraPaths];

    // The runtime's own code: writable only with self-editing on, and only in
    // a turn that is allowed to self-modify. The supervisor checkpoints it.
    const inOwnCode = (realResolved === '/app' || realResolved.startsWith('/app/')) && !realResolved.startsWith('/app/static');
    if (isWrite && inOwnCode && this.config.srcEditable) {
      if (realResolved.startsWith('/app/node_modules/')) return { error: 'Access denied: installed dependencies are not editable. Change package.json and ask the operator to rebuild.' };
      const blocked = this._selfEditVerdict();
      if (blocked) return { error: blocked };
      return { path: resolved };
    }

    const targets = isWrite ? allowedWrite : allowedRead;
    const allowed = targets.some(prefix => {
      const normalizedPrefix = path.resolve(prefix);
      return realResolved === normalizedPrefix || realResolved.startsWith(normalizedPrefix + path.sep);
    });
    if (!allowed) {
      return { error: `Access denied: ${resolved} is outside allowed paths` };
    }

    if (isWrite && this._isFrameworkFile(resolved)) {
      if (this.config.srcEditable) return { path: resolved };
      const trigger = this._ctx?.()?.trigger ?? this._currentTrigger;
      if (!trigger || trigger === 'lull') {
        return { error: `Blocked: cannot modify framework file ${resolved} during a ${trigger || 'background'} trigger. Self-modification is only allowed when a user directly asks. (To enable persistent self-modification, set PERSONA_SRC_EDITABLE=true or SPORE_SRC_EDITABLE=true and bind-mount src/.)` };
      }
    }
    return { path: resolved };
  }

  // ── Session Tools ────────────────────────────────────────────────────

  _sessionStatusTool() {
    const sessions = this._sessions;
    const learner = this.learner;
    const workflow = this._workflowStatusTool();
    const {
      getSessionProfile,
      resolveProfileModelRouting,
      mergeModelRoutingOverrides,
    } = require('../providers/profiles');

    const storeCtx = _execContext.getStore();
    const ctx = (storeCtx && Object.keys(storeCtx).length > 0)
      ? storeCtx
      : (this._resolveFallbackCtx?.() || {});
    const sessionKey = ctx.sessionKey || null;
    const dbProfile = (sessionKey && sessions?.db) ? getSessionProfile(sessions, sessionKey) : null;
    const authProfile = ctx.authProfile
      || dbProfile
      || this._currentAuthProfile
      || 'personal';

    let effectiveOverride = ctx.modelRoutingOverride || null;
    if (authProfile !== 'personal') {
      const profileRouting = resolveProfileModelRouting(authProfile);
      if (profileRouting) {
        effectiveOverride = mergeModelRoutingOverrides(profileRouting, effectiveOverride);
      }
    }
    const overrideModels = effectiveOverride?.config?.models || effectiveOverride?.models || null;
    const { firstNonSubscriptionModel } = require('../providers/profiles');
    const effectiveModel = firstNonSubscriptionModel([overrideModels?.normal, overrideModels?.casual, this.config.model]);
    const effectiveLearnerModel = firstNonSubscriptionModel([overrideModels?.learner, overrideModels?.casual, overrideModels?.normal, this.config.learnerModel]);

    return {
      uptime: Math.floor(process.uptime()),
      authProfile,
      model: effectiveModel,
      learnerModel: effectiveLearnerModel,
      globalModel: this.config.model,
      globalLearnerModel: this.config.learnerModel,
      learnerStats: learner?.getStats() || {},
      graphNodes: this._countGraphNodes(),
      activeSessions: sessions?.listSessions?.()?.length || 0,
      memoryMb: Math.round(process.memoryUsage.rss?.() || process.memoryUsage().rss / 1024 / 1024),
      workflow: workflow?.error ? null : workflow,
    };
  }

  _workflowStatusTool() {
    const sessionKey = this._ctxSessionKey() || this._resolveFallbackCtx()?.sessionKey || null;
    if (!sessionKey) return { error: 'No active session context' };
    const status = this._workflow?.getStatus?.(sessionKey);
    if (!status) return { active: false, sessionKey };
    return { active: true, sessionKey, ...status };
  }

  /** The graph database a memory tool should act on, following graph_update's rules. */
  _memoryToolDb(project, { write = false } = {}) {
    if (!this.learner?.db) return { error: 'Graph writer not available' };
    if (write) {
      const resolved = this._resolveWritableGraphForTool(project);
      if (resolved.error) return resolved;
      return { db: resolved.db, graph: resolved.slug };
    }
    const registry = this._graphRegistry;
    const scope = this._scopedGraphAccess();
    const speaker = scope?.speaker || this._resolveGraphSpeaker();
    if (project) {
      const scopedSlug = this._resolveGraphSlugForTool(project, { write: false, force: true });
      const scopedDb = scopedSlug ? this._getScopedToolDb(scopedSlug) : null;
      if (scopedDb) return { db: scopedDb, graph: scopedSlug };
      if (!scope?.strict && speaker.isOperator && this.learner._sharedDbs?.[project]) {
        return { db: this.learner._sharedDbs[project], graph: project };
      }
      return { error: `Graph "${project}" not found or not accessible from this conversation` };
    }
    const env = scope?.env || this._ctx()?.memoryEnvelope || this._currentMemoryEnvelope || null;
    const defaultSlug = env?.writeScopes?.defaultSlug || env?.primarySlug || env?.readScopes?.[0]?.slug || null;
    if (defaultSlug && registry?.get?.(defaultSlug)) {
      const active = registry.getActiveSlug?.();
      if (defaultSlug === active) return { db: this.learner.db, graph: defaultSlug };
      const scopedDb = this._getScopedToolDb(defaultSlug);
      if (scopedDb) return { db: scopedDb, graph: defaultSlug };
      return { error: `Graph "${defaultSlug}" database unavailable` };
    }
    if (!speaker.isOperator && speaker.hasIdentity) {
      const activeSlug = this._activeGraphSlug();
      const activeEntry = activeSlug ? registry?.get?.(activeSlug) : null;
      if (activeEntry && !_canUserAccessGraphSafe(activeEntry, speaker, registry)) {
        return { error: `Graph "${activeSlug}" is not accessible to this user` };
      }
    }
    return { db: this.learner.db, graph: this._activeGraphSlug() };
  }

  _memoryHistoryTool(input = {}) {
    const target = this._memoryToolDb(input.project);
    if (target.error) return target;
    const journal = require('../graph/mutation-journal');
    if (!journal.ensureMutationJournal(target.db, this.log)) return { error: 'This graph has no mutation journal.' };
    const clip = (snapshot) => {
      if (!snapshot || typeof snapshot !== 'object') return snapshot;
      const out = {};
      for (const [k, v] of Object.entries(snapshot)) {
        if (v == null || v === '') continue;
        out[k] = typeof v === 'string' && v.length > 400 ? v.slice(0, 400) + '…' : v;
      }
      return out;
    };
    const entries = journal.listMutations(target.db, {
      nodeId: input.nodeId ? this._normalizeNodeId(input.nodeId) : null,
      text: input.text, table: input.table, op: input.op, since: input.since, until: input.until, limit: input.limit,
    }).map(m => ({ ...m, before: clip(m.before), after: clip(m.after) }));
    return {
      ...this._graphResultMeta(target.graph),
      count: entries.length,
      mutations: entries,
      ...(entries.length === 0 ? { note: 'No journalled change matches. The journal only covers changes made since it was installed.' } : {}),
    };
  }

  _memoryDoctorTool(input = {}) {
    const target = this._memoryToolDb(input.project);
    if (target.error) return target;
    try {
      const report = require('../graph/memory-doctor').runMemoryDoctor(target.db, { examples: input.examples });
      return { ...this._graphResultMeta(target.graph), ...report };
    } catch (e) {
      return { error: `Memory audit failed: ${e.message}` };
    }
  }

  _memoryRollbackTool(input = {}) {
    const reason = String(input.reason || '').trim();
    if (!reason) return { error: 'reason is required: say why this change is being undone.' };
    const target = this._memoryToolDb(input.project, { write: true });
    if (target.error) return target;
    const journal = require('../graph/mutation-journal');
    const [entry] = journal.listMutations(target.db, { id: input.id, limit: 1 });
    if (!entry) return { error: `Mutation ${input.id} not found. Use memory_history to find the id.` };
    // Identity stays locked: the journal is not a way around the personality lock.
    if (entry.node === this.config.agentId && !this.config.personalityEditable
        && (entry.table === 'nodes' || (entry.aspect && this._isPersonalityAspect(entry.aspect)))) {
      return { error: 'Personality editing is disabled. Changes to the agent identity cannot be rolled back from a conversation.', blocked: true };
    }
    const result = journal.rollbackMutation(target.db, input.id, { reason });
    if (!result.ok) return { error: result.error, mutation: result.mutation || null };
    try {
      graphEvents.emit('change', { op: 'memory:rollback', nodeId: entry.node, mutationId: entry.id, source: 'memory_rollback', ...(target.graph ? { graph: target.graph } : {}) });
    } catch { /* best-effort UI event */ }
    this.log?.info?.(`[journal] rolled back mutation ${entry.id} (${entry.table} ${entry.op} on ${entry.node || entry.rowId}): ${reason.slice(0, 120)}`);
    return { success: true, ...this._graphResultMeta(target.graph), action: result.action, mutation: result.mutation };
  }

  /**
   * Verbatim history search. Conversations are confidential between the
   * agent and that user, so anyone but the operator is held to the
   * conversation they are in.
   */
  _conversationSearchTool(input = {}) {
    const sessions = this._sessions;
    if (!sessions?.searchMessages) return { error: 'Session manager not available' };
    const query = String(input.query || '').trim();
    if (!query) return { error: 'query is required' };
    const ctx = this._ctx();
    const sessionKey = ctx.sessionKey || null;
    const role = String(ctx.userRole || this._currentUserRole || '').toLowerCase();
    const wantsAll = String(input.scope || '').toLowerCase() === 'all';
    if (wantsAll && !['creator', 'admin'].includes(role)) {
      return { error: 'scope:"all" is limited to the operator. Other conversations are confidential; search this conversation instead.', blocked: true };
    }
    if (!wantsAll && !sessionKey) return { error: 'No current conversation to search.' };
    try {
      const results = sessions.searchMessages(query, {
        sessionKey: wantsAll ? null : sessionKey,
        limit: input.limit,
        role: input.role,
        since: input.since,
        until: input.until,
        includeTools: input.include_tools === true,
      });
      return {
        query,
        scope: wantsAll ? 'all' : 'conversation',
        count: results.length,
        results: results.map(r => ({
          at: r.at,
          role: r.role,
          ...(wantsAll ? { conversation: r.sessionKey } : {}),
          text: r.text,
        })),
        ...(results.length === 0 ? { note: 'No message contains all of those words. Try fewer or different words.' } : {}),
      };
    } catch (e) {
      return { error: `Search failed: ${e.message}` };
    }
  }

  _sessionsListTool() {
    const sessions = this._sessions;
    if (!sessions) return { error: 'Session manager not available' };
    const list = sessions.listSessions();
    return {
      sessions: list.map(s => ({
        key: s.key,
        messageCount: s.message_count,
        lastActive: s.updated,
      })),
      total: list.length,
    };
  }

  /**
   * Switch the active knowledge graph across all components.
   * Closes existing DB connections, updates config, re-initializes.
   */
  switchGraph(slug) {
    const registry = this._graphRegistry;
    if (!registry) throw new Error('Multi-graph registry not available');

    const entry = registry.get(slug);
    if (!entry) throw new Error(`Graph "${slug}" not found`);

    // Save stats for the current graph before switching
    const currentSlug = registry.getActiveSlug();
    if (currentSlug) registry.refreshStats(currentSlug);

    // Close existing connections
    try { this.graph?.db?.close(); } catch { /* silent: best-effort close */ }
    try { this.learner?.db?.close(); } catch { /* silent: best-effort close */ }

    // Close feed.js module-level DB
    try {
      const feed = require('../graph/feed');
      if (feed._closeDb) feed._closeDb();
    } catch (e) { this.log.warn('[tools] require failed: ' + e.message); }

    // Update registry active pointer
    registry.setActive(slug);
    const newDbPath = registry.getActiveDbPath();

    // Update config and env
    this.config.graphDbPath = newDbPath;
    process.env.GRAPH_DB_PATH = newDbPath;

    // Re-init graph context
    this.graph.config = this.config;
    this.graph._stmts = {};
    this.graph._cache = {};
    this.graph._cacheTimestamp = 0;
    this.graph._graphMtime = 0;
    this.graph._staticPromptCache = null;
    this.graph.init();

    // Re-init learner
    if (this.learner) {
      this.learner.config = this.config;
      this.learner.init();
    }

    // Rebind workers that share the active graph DB. Without this,
    // switchGraph closes learner.db, learner.init opens a new handle, and
    // janitor/maintainer/backup keep pointing at the closed handle.
    if (this._maintainer) {
      this._maintainer.db = this.learner?.db || this.graph?.db;
      try { this._maintainer.ensureSchema?.(); } catch (e) { this.log.warn('[multi-graph] maintainer rebind failed: ' + e.message); }
    }
    if (this._janitor) {
      this._janitor.db = this.learner?.db || this.graph?.db;
      try { this._janitor.ensureSchema?.(); } catch (e) { this.log.warn('[multi-graph] janitor rebind failed: ' + e.message); }
    }
    if (this._backup) {
      this._backup.db = this.learner?.db || this.graph?.db;
      this._backup.graphDbPath = newDbPath;
    }

    this.log.info(`[multi-graph] Switched to graph "${entry.name}" (${slug}) at ${newDbPath}`);
    return { slug, name: entry.name, dbPath: newDbPath };
  }

  _countGraphNodes() {
    try {
      return this.graph?.db?.prepare('SELECT COUNT(*) as c FROM nodes').get()?.c || 0;
    } catch { return 0; }
  }

  /**
   * The model a delegated sub-agent runs on. A sub-agent runs outside this
   * turn's interactive authorization, so it may never resolve a reserved
   * chatgpt-sub model — the first non-subscription candidate of its chain is
   * used, or the delegation fails loudly.
   */
  _subagentModel(model, ctx = {}) {
    const overrideModels = ctx?.modelRoutingOverride?.config?.models
      || ctx?.modelRoutingOverride?.models
      || this._currentModelRoutingOverride?.config?.models
      || null;
    const { firstNonSubscriptionModel, noNonSubscriptionModelError } = require('../providers/profiles');
    const subModel = firstNonSubscriptionModel([
      model,
      overrideModels?.subagent,
      overrideModels?.normal,
      this.config?.subagentModel,
      this.config?.normalModel,
      this.config?.model,
    ]);
    if (!subModel) throw noNonSubscriptionModelError('a delegated sub-agent');
    return subModel;
  }

  /** What the settings / profile routing currently resolve for a tier (raw). */
  _rawModelForTier(tier, ctx = {}) {
    const key = String(tier || '').replace(/^models\./, '');
    const overrideModels = ctx?.modelRoutingOverride?.config?.models || ctx?.modelRoutingOverride?.models || null;
    const override = overrideModels?.[key] || overrideModels?.[`models.${key}`] || null;
    if (override) return override;
    try {
      const routed = this._settingsModule().modelForTier?.(key, { ...ctx, allowSubscription: true });
      if (routed) return routed;
    } catch { /* settings may be unavailable in narrow test harnesses */ }
    const legacyKey = `${key}Model`;
    return this.config?.[legacyKey] || null;
  }

  /**
   * A tool-internal model call carries no interactive authorization of its
   * own, so it may never resolve a reserved chatgpt-sub model: the first
   * non-subscription candidate of the tier chain is used instead.
   */
  _modelForTier(tier, ctx = {}) {
    const key = String(tier || '').replace(/^models\./, '');
    const { firstNonSubscriptionModel } = require('../providers/profiles');
    const model = firstNonSubscriptionModel([
      this._rawModelForTier(key, ctx),
      this.config?.[`${key}Model`],
      this.config?.model,
    ]);
    if (!model && this._rawModelForTier(key, ctx)) {
      const { noNonSubscriptionModelError } = require('../providers/profiles');
      throw noNonSubscriptionModelError(`the '${key}' tier`);
    }
    return model;
  }

  /**
   * True when the turn that called this tool may use the private chatgpt-sub
   * model. A tool that would make its own operator-paid model call (the
   * planner advisor) must refuse on such a turn: that call carries no
   * interactive authorization of its own.
   */
  _subscriptionTurnActive(ctx = {}) {
    const key = ctx?.sessionKey || this._ctxSessionKey?.() || null;
    const gate = ctx?.subscriptionGate
      || (key ? this._sessionContexts?.get(key)?.subscriptionGate : null)
      || null;
    if (!gate) return false;
    try {
      const { isReservedChatgptSubModel } = require('../providers/profiles');
      return ['casual', 'normal', 'planner'].some(tier => isReservedChatgptSubModel(this._rawModelForTier(tier, ctx)));
    } catch {
      return false;
    }
  }

  _broadcastPlannerAdvisorToolStatus(ctx = {}, payload = {}) {
    const event = { type: payload.type || 'planner:advice', ...payload };
    const statusPayload = {
      type: 'chat:status',
      status: event.type,
      ...Object.fromEntries(Object.entries(event).filter(([key]) => key !== 'type')),
    };
    try {
      this._broadcastSessionEvent?.({
        sessionKey: ctx.sessionKey || null,
        channelId: ctx.channelId || null,
        platform: ctx.platform || null,
        userId: ctx.userId || null,
      }, statusPayload, { logPrefix: event.type, fallbackGlobal: false });
    } catch (e) {
      this.log?.warn?.(`[planner-advisor] tool status broadcast failed: ${e.message}`);
    }
  }

  async _requestPlannerAdviceTool(input = {}) {
    const {
      getSessionProfile,
      resolveProfileModelRouting,
      mergeModelRoutingOverrides,
    } = require('../providers/profiles');
    const rawCtx = _execContext.getStore() || this._resolveFallbackCtx() || {};
    const authProfile = rawCtx.authProfile
      || (rawCtx.sessionKey ? getSessionProfile(this._sessions, rawCtx.sessionKey) : null)
      || this._currentAuthProfile
      || 'personal';
    let modelRoutingOverride = rawCtx.modelRoutingOverride || null;
    if (authProfile !== 'personal') {
      const profileRouting = resolveProfileModelRouting(authProfile);
      if (profileRouting) {
        modelRoutingOverride = mergeModelRoutingOverrides(profileRouting, modelRoutingOverride);
      }
    }
    const ctx = {
      ...rawCtx,
      authProfile,
      ...(modelRoutingOverride ? { modelRoutingOverride } : {}),
    };
    const availability = this._plannerAdviceToolAvailability(ctx);
    if (!availability.ok) {
      return {
        error: `request_planner_advice is only available in Spore Code project sessions or direct user-facing web/channel sessions (${availability.reason}).`,
        blocked: true,
      };
    }
    // A turn running on the private chatgpt-sub model must never trigger a
    // planner call from here: the advisor's client call has no interactive
    // authorization of its own. Same guard the loop applies to its own advisor
    // calls — refuse before any client is touched.
    if (this._subscriptionTurnActive(ctx)) {
      this.log?.info?.(`[planner-advisor] request_planner_advice refused for ${ctx.sessionKey || '(unknown session)'}: this turn runs on a ChatGPT subscription model`);
      return {
        ok: false,
        skipped: true,
        blocked: true,
        reason: 'subscription_turn',
        error: 'Planner advice is unavailable while this turn runs on a ChatGPT subscription model. Continue from the evidence you already have.',
      };
    }
    if (!this.llmClient?.messages?.create) {
      return { error: 'Planner model client is unavailable.', blocked: true };
    }

    const overrideModels = ctx.modelRoutingOverride?.config?.models || ctx.modelRoutingOverride?.models || null;
    const profilePlannerOverride = overrideModels?.planner || overrideModels?.['models.planner'] || null;
    // A tool-internal planner call carries no interactive authorization, so a
    // reserved chatgpt-sub model is never eligible here.
    const { firstNonSubscriptionModel } = require('../providers/profiles');
    const plannerModel = authProfile !== 'personal'
      ? firstNonSubscriptionModel([profilePlannerOverride])
      : this._modelForTier('planner', { ...ctx, strict: true });
    if (!plannerModel) {
      return {
        error: authProfile !== 'personal'
          ? `Planner model is not configured for the '${authProfile}' profile.`
          : 'Planner model is not configured.',
        blocked: true,
      };
    }

    const advisorRequest = {
      goal: String(input.goal || '').slice(0, 1200),
      current_blocker: String(input.current_blocker || input.blocker || '').slice(0, 1200),
      what_i_tried: String(input.what_i_tried || '').slice(0, 1800),
      evidence: String(input.evidence || '').slice(0, 2400),
      next_options: Array.isArray(input.next_options)
        ? input.next_options.map(v => String(v || '').slice(0, 500)).slice(0, 6)
        : [],
      allow_escalation: input.allow_escalation !== false,
    };
    if (!advisorRequest.goal || !advisorRequest.current_blocker) {
      return {
        error: 'request_planner_advice requires goal and current_blocker.',
        blocked: true,
      };
    }

    const history = (() => {
      try {
        return this._sessions?.getHistory?.(ctx.sessionKey, 8) || [];
      } catch {
        return [];
      }
    })();
    const advisor = new PlannerAdvisor(this.config, this.log);
    this.log?.info?.(`[planner-advisor] agent requested advice for ${ctx.sessionKey || '(unknown session)'}: ${advisorRequest.current_blocker.slice(0, 120)}`);

    const result = await advisor.advise({
      force: true,
      reasons: ['agent_requested'],
      client: this.llmClient,
      abortSignal: ctx.abortSignal || null,
      messages: history,
      activeModel: this._modelForTier('normal', ctx) || this.config?.model || null,
      plannerModel,
      opts: {
        ...ctx,
        authProfile,
        trigger: ctx.trigger || 'agent_requested',
        content: advisorRequest.goal,
        messageContent: advisorRequest.goal,
      },
      advisorRequest,
    });

    if (result?.skipped || !result?.advice) {
      this._broadcastPlannerAdvisorToolStatus(ctx, {
        type: 'planner:skipped',
        requestedBy: 'agent',
        reason: result?.reason || 'unknown',
        model: plannerModel,
      });
      return {
        ok: false,
        skipped: true,
        reason: result?.reason || 'unknown',
        note: 'Planner advice could not run. Continue from local evidence and avoid repeating identical attempts.',
      };
    }

    this._broadcastPlannerAdvisorToolStatus(ctx, {
      type: 'planner:advice',
      requestedBy: 'agent',
      reasons: ['agent_requested'],
      model: result.plannerModel || plannerModel,
      elapsedMs: result.elapsedMs || 0,
      usage: result.usage || null,
      preview: String(result.rendered || '').replace(/\s+/g, ' ').slice(0, 300),
      escalate: !!result.escalate && advisorRequest.allow_escalation,
    });

    return {
      ok: true,
      type: 'planner_advice',
      requestedBy: 'agent',
      model: result.plannerModel || plannerModel,
      reasons: ['agent_requested'],
      elapsedMs: result.elapsedMs || 0,
      escalate: !!result.escalate && advisorRequest.allow_escalation,
      guidance: result.rendered,
      advice: result.advice,
      note: 'Use this guidance now. If it says to stop repeating attempts, change strategy before calling more tools.',
    };
  }

  _settingsModule() {
    const settings = require('../settings');
    if (!settings.isBooted?.()) settings.boot({ dataDir: this.config.dataDir });
    return settings;
  }

  _currentSettingValue(key) {
    try {
      const value = this._settingsModule().get(key);
      if (value !== undefined) return value;
    } catch { /* settings may be unavailable in narrow test harnesses */ }
    return undefined;
  }

  _currentWebPort() {
    const raw = this._currentSettingValue('webPort') ?? this.config.webPort;
    const port = Number(raw);
    return Number.isFinite(port) && port > 0 ? port : null;
  }

  _currentPublicBaseUrl() {
    const publicUrl = this._currentSettingValue('publicUrl') ?? this.config.publicUrl;
    const normalized = String(publicUrl || '').trim().replace(/\/+$/, '');
    if (normalized) return normalized;

    const ingressDomain = this._currentSettingValue('ingressDomain') ?? this.config.ingressDomain;
    if (!ingressDomain) return null;
    const ingressPath = String(this._currentSettingValue('ingressPath') ?? this.config.ingressPath ?? '').replace(/\/$/, '');
    const ingressHttps = this._currentSettingValue('ingressHttps') ?? this.config.ingressHttps;
    const proto = ingressHttps ? 'https' : 'http';
    return `${proto}://${ingressDomain}${ingressPath}`;
  }

  _settingsSummaryForTool(settings) {
    const ui = settings.snapshotForUI();
    const values = ui.values || {};
    const snap = settings.snapshot();
    const flat = settings.snapshotFlat();

    const providerSummary = (id) => {
      const apiKey = values[`providers.${id}.apiKey`];
      const baseUrl = values[`providers.${id}.baseUrl`];
      const extra = {};
      if (values[`providers.${id}.authHeader`] !== undefined) extra.authHeader = values[`providers.${id}.authHeader`];
      if (values[`providers.${id}.referer`] !== undefined) extra.referer = values[`providers.${id}.referer`];
      return {
        configured: !!(apiKey || baseUrl || extra.authHeader || extra.referer),
        apiKey: apiKey || null,
        baseUrl: baseUrl || null,
        ...extra,
      };
    };

    const customProviders = Array.isArray(snap.providers?.custom)
      ? snap.providers.custom.map(p => ({
        name: p?.name || null,
        url: p?.url || p?.baseUrl || null,
        authHeader: p?.authHeader || null,
        configured: !!(p?.url || p?.baseUrl || p?.key),
        key: p?.key ? '__set__' : null,
      }))
      : [];

    const pluginIds = new Set();
    if (snap.plugins && typeof snap.plugins === 'object') {
      for (const id of Object.keys(snap.plugins)) pluginIds.add(id);
    }
    for (const key of Object.keys(flat)) {
      if (!key.startsWith('plugins.')) continue;
      const [, id] = key.split('.');
      if (id) pluginIds.add(id);
    }

    return {
      runtime: {
        publicUrl: this._currentPublicBaseUrl(),
        webPort: this._currentWebPort(),
        workspacePath: snap.workspacePath || this.config.workspacePath || null,
        dataDir: snap.dataDir || this.config.dataDir || null,
      },
      agent: {
        agentId: snap.agentId || this.config.agentId || null,
        displayName: snap.displayName || this.config.displayName || null,
        agentEffort: snap.agentEffort || this.config.agentEffort || null,
        enhancedRecall: !!(snap.enhancedRecall ?? this.config.enhancedRecall),
        browserBackend: snap.browserBackend || this.config.browserBackend || null,
      },
      models: snap.models || {},
      providers: {
        anthropic: providerSummary('anthropic'),
        openai: providerSummary('openai'),
        openrouter: providerSummary('openrouter'),
        local: providerSummary('local'),
        gemini: providerSummary('gemini'),
        custom: customProviders,
      },
      plugins: {
        enabled: !!(snap.pluginsEnabled ?? this.config.pluginsEnabled),
        hotReload: !!(snap.pluginsHotReload ?? this.config.pluginsHotReload),
        configured: [...pluginIds].sort(),
      },
    };
  }

  _settingsReadTool(input = {}) {
    const action = input.action || 'summary';
    let settings;
    try {
      settings = this._settingsModule();
    } catch (e) {
      return { error: `settings registry unavailable: ${e.message}` };
    }

    if (action === 'summary') {
      return {
        ok: true,
        source: 'settings.db',
        settings: this._settingsSummaryForTool(settings),
        note: 'settings.db is canonical for runtime settings. env_manage only shows process/.env values and may omit DB-backed settings.',
      };
    }

    const ui = settings.snapshotForUI({ scope: input.scope || null });
    const values = ui.values || {};
    const meta = ui.meta || {};
    const defsByKey = new Map(settings.allDefs().map(def => [def.key, def]));

    if (action === 'get') {
      const key = String(input.key || '').trim();
      if (!key) return { error: 'key required for action:get' };
      return {
        ok: true,
        source: 'settings.db',
        key,
        found: Object.prototype.hasOwnProperty.call(values, key),
        value: Object.prototype.hasOwnProperty.call(values, key) ? values[key] : null,
        meta: meta[key] || null,
      };
    }

    if (action === 'list') {
      const prefix = input.prefix ? String(input.prefix) : '';
      const group = input.group ? String(input.group) : '';
      const entries = [];
      for (const key of Object.keys(values).sort()) {
        const def = defsByKey.get(key);
        if (prefix && !key.startsWith(prefix)) continue;
        if (group && def?.group !== group) continue;
        entries.push({ key, value: values[key], meta: meta[key] || null });
      }
      return {
        ok: true,
        source: 'settings.db',
        total: entries.length,
        entries: entries.slice(0, 200),
        truncated: entries.length > 200,
      };
    }

    return { error: `Unknown action: ${action}` };
  }

  _syncEnvVarToSettings(envName, rawValue) {
    try {
      const settings = this._settingsModule();
      const def = settings.allDefs().find(d => d.envVar === envName || (d.legacyAlias || []).includes(envName));
      if (!def) return null;
      settings.applyPatch({ [def.key]: rawValue === undefined ? null : rawValue }, { actor: 'env_manage' });
      try { this.gateway?._mirrorSettingsToLegacyConfig?.(); } catch { /* best-effort */ }
      return def.key;
    } catch (e) {
      this.log?.warn?.(`[settings] env_manage sync failed for ${envName}: ${e.message}`);
      return null;
    }
  }

  // ── Web Server ──────────────────────────────────────────────────────

  async _envManageTool({ action, key, value }) {
    if (action === 'vault_list') {
      if (require('../vault').standalone(this.config)) {
        return require('./vault-fetch').listCredentials(this, _execContext.getStore());
      }
      return this._vaultEnvAction(action, key);
    }
	    if (action === 'get_raw' || action === 'vault_get') {
	      return { error: 'Raw secret retrieval is disabled. Use server-side credential routing or provider plugins instead.' };
	    }

    const SENSITIVE = /KEY|SECRET|TOKEN|PASS|CREDENTIALS/i;
    const SPORE_VARS = /^(PERSONA_|SPORE_|ANTHROPIC_|OPENAI_|DEEPGRAM_|ELEVENLABS_|XI_|DISCORD_|SLACK_|TELEGRAM_|GOOGLE_|GEMINI_|REPLICATE_|STABILITY_|FAL_|TOGETHER_|BRAVE_|SEARXNG_|PERPLEXITY_|GROQ_|MISTRAL_|COHERE_|HUGGINGFACE_)/;

    const maskValue = (k, v) => {
      if (!v) return '(not set)';
      if (SENSITIVE.test(k) && v.length > 8) return v.slice(0, 4) + '***' + v.slice(-3);
      return v;
    };

    if (action === 'list') {
      const vars = [];
      const INCLUDE_ALWAYS = /^(GRAPH_DB_PATH|SESSION_DB_PATH|NODE_ENV|AGENT_ID|PERSONA_OWNER|SPORE_OWNER)$/;
      const ANY_KEY_PATTERN = /_API_KEY$|_TOKEN$|_SECRET$/;
      for (const [k, v] of Object.entries(process.env)) {
        if (SPORE_VARS.test(k) || INCLUDE_ALWAYS.test(k) || ANY_KEY_PATTERN.test(k)) {
          vars.push({ key: k, value: maskValue(k, v), isSet: !!v });
        }
      }
      vars.sort((a, b) => a.key.localeCompare(b.key));
      let settingsSummary = null;
      try {
        const summary = this._settingsSummaryForTool(this._settingsModule());
        settingsSummary = {
          runtime: summary.runtime,
          agent: summary.agent,
          plugins: summary.plugins,
          models: summary.models,
        };
      } catch { /* settings summary is best-effort for env_manage */ }
      return {
        variables: vars,
        settings: settingsSummary,
        note: 'These are the currently loaded env vars plus a compact settings.db summary. settings.db is canonical for runtime settings; use settings_read for the full current settings snapshot.',
      };
    }

	    if (action === 'get') {
	      if (!key) return { error: 'key required' };
	      const v = process.env[key];
	      return { key, found: v !== undefined, value: v !== undefined ? maskValue(key, v) : '(not set)',
	        note: 'Value is masked. Raw secret retrieval is disabled for agent tools.' };
	    }

    if (action === 'set' || action === 'delete') {
      if (!key) return { error: 'key required' };
      if (action === 'set' && (value === undefined || value === null)) return { error: 'value required' };
      if (!/^[A-Z_][A-Z0-9_]*$/i.test(key)) return { error: 'Invalid key — use UPPER_SNAKE_CASE' };

      const envPath = [path.join(this.config.dataDir, '.env'), path.join(__dirname, '..', '.env')].find(p => fs.existsSync(p));
      if (!envPath) {
        // No .env mounted — try writing to /data/.env as a sidecar config
        // The manager API is the canonical way to update persistent env
        if (action === 'set') process.env[key] = value;
        else delete process.env[key];
        const settingUpdated = this._syncEnvVarToSettings(key, action === 'set' ? value : undefined);
        return { ok: true, key, runtime_only: true, settingUpdated, note: settingUpdated ? `Updated current process and settings key "${settingUpdated}". To persist env specifically, ask the operator to update .env through the manager.` : 'Updated in current process only. To persist: ask the operator to update the .env through the manager, or use spore_manage update_env if you have orchestrator access.' };
      }

      const raw = fs.readFileSync(envPath, 'utf8');
      const lines = raw.split('\n');
      let found = false;
      const result = [];
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed && !trimmed.startsWith('#')) {
          const eqIdx = trimmed.indexOf('=');
          if (eqIdx > 0 && trimmed.slice(0, eqIdx) === key) {
            found = true;
            if (action === 'set') result.push(`${key}=${value}`);
            continue;
          }
        }
        result.push(line);
      }
      if (action === 'set' && !found) result.push(`${key}=${value}`);
      fs.writeFileSync(envPath, result.join('\n'));

      if (action === 'set') process.env[key] = value;
      else delete process.env[key];
      const settingUpdated = this._syncEnvVarToSettings(key, action === 'set' ? value : undefined);

      this.log.info(`[env] ${action === 'set' ? 'Set' : 'Deleted'} ${key}`);
      return { ok: true, key, persisted: true, settingUpdated, note: settingUpdated ? `Written to .env, applied to current process, and synced settings key "${settingUpdated}".` : 'Written to .env and applied to current process. Full restart recommended for dependent services to pick up changes.' };
    }

    return { error: `Unknown action: ${action}` };
  }

  async _vaultEnvAction(action, key) {
    const managerUrl = this.config.managerUrl;
    const serviceKey = this.config.managerServiceKey;
    if (!managerUrl || !serviceKey) {
      return { error: 'Vault unavailable — MANAGER_URL or MANAGER_SERVICE_KEY not configured' };
    }

    if (action === 'vault_list') {
      return new Promise((resolve) => {
        const proto = managerUrl.startsWith('https') ? https : http;
        const req = proto.get(`${managerUrl}/api/vault/list`, {
          headers: { 'X-Service-Key': serviceKey, 'X-SPORE-Id': this.config.agentId || 'unknown' },
          timeout: 10000,
        }, (res) => {
          let data = '';
          res.on('data', c => { data += c; });
          res.on('end', () => {
            try {
              const parsed = JSON.parse(data);
              if (parsed.error) { resolve({ error: parsed.error }); return; }
              const keys = (parsed.keys || []).map(k => ({
                name: k.name, scope: k.scope, description: k.description,
              }));
	              resolve({ keys, note: 'These are vault keys stored on the manager. Secret values are not exposed to agent tools; use credential-routed API calls instead.' });
            } catch { resolve({ error: 'Failed to parse vault response' }); }
          });
        });
        req.on('error', (e) => resolve({ error: `Vault request failed: ${e.message}` }));
      });
    }

	    return { error: `Unknown vault action: ${action}` };
  }

  // _browserTool removed — the browser tool is now registered by the
  // browser-core plugin (plugins/browser-core/index.js), which routes
  // to backend plugins (zendriver, playwright).

  async _analyzeTool(input = {}) {
    const requestedKind = typeof input.kind === 'string' ? input.kind.trim().toLowerCase() : '';
    if (requestedKind && requestedKind !== 'auto' && !['image', 'video', 'audio'].includes(requestedKind)) {
      return { error: `Invalid analyze kind "${input.kind}". Use image, video, audio, or omit it for auto detection.` };
    }
    if (requestedKind && requestedKind !== 'auto') {
      return this._analyzeMediaTool(requestedKind, input);
    }

    const resolvedTarget = this._resolveAnalyzeMediaAutoTarget(input.path);
    if (resolvedTarget.error) return resolvedTarget;
    return this._analyzeMediaTool(resolvedTarget.kind, {
      ...input,
      __resolved: resolvedTarget,
    });
  }

  async _analyzeMediaTool(kind, input = {}) {
    if (!this.llmClient) return { error: 'LLM client not available' };

    const _mCtx = this._ctx?.() || {};
    const _mProfile = _mCtx.authProfile || this._currentAuthProfile || 'personal';
    const _mOverrideModels = _mCtx.modelRoutingOverride?.config?.models || _mCtx.modelRoutingOverride?.models || null;
    // Media analysis is a tool-internal call with no interactive authorization:
    // it may never resolve a reserved chatgpt-sub model.
    const { firstNonSubscriptionModel: _firstNonSubMedia } = require('../providers/profiles');
    const configuredModel = _firstNonSubMedia([
      kind === 'image'
        ? (_mOverrideModels?.imageVlm || this.config.imageVlmModel)
        : kind === 'video'
          ? (_mOverrideModels?.videoVlm || this.config.videoVlmModel)
          : (_mOverrideModels?.audioVlm || this.config.audioVlmModel),
    ]);
    if (!configuredModel) {
      const envName = kind === 'image'
        ? 'SPORE_IMAGE_VLM_MODEL'
        : kind === 'video'
          ? 'SPORE_VIDEO_VLM_MODEL'
          : 'SPORE_AUDIO_VLM_MODEL';
      return { error: `No ${envName} configured for ${kind} analysis.` };
    }

    const resolvedInput = input.__resolved && input.__resolved.kind === kind
      ? input.__resolved
      : this._resolveAnalyzeMediaPath(kind, input.path);
    if (resolvedInput.error) return resolvedInput;
    const safe = this._safePath(resolvedInput.path);
    if (safe.error) return safe;
    if (!fs.existsSync(safe.path)) return { error: `File not found: ${safe.path}` };

    const stat = fs.statSync(safe.path);
    if (!stat.isFile()) return { error: `Not a file: ${safe.path}` };
    if (stat.size > 25 * 1024 * 1024) {
      return { error: `File too large for multimodal analysis (${Math.round(stat.size / 1024 / 1024)} MB > 25 MB).` };
    }

    const mediaType = this._mediaTypeForPath(safe.path, kind);
    const prompt = String(input.prompt || this._defaultMediaAnalysisPrompt(kind)).trim();
    const maxTokenCap = kind === 'image' ? 16000 : 4000;
    const defaultMaxTokens = kind === 'image' ? 16000 : 1200;
    const maxTokens = Math.max(200, Math.min(Number(input.maxTokens) || defaultMaxTokens, maxTokenCap));
    const source = {
      type: 'base64',
      media_type: mediaType,
      data: fs.readFileSync(safe.path).toString('base64'),
      filename: path.basename(safe.path),
    };
    this.log.info(`[analyze_${kind}] requested=${input.path || '<latest>'} resolved=${safe.path} via=${resolvedInput.source} model=${configuredModel}`);

    try {
      const response = await this.llmClient.messages.create({
        model: configuredModel,
        max_tokens: maxTokens,
        system: `You are a specialized ${kind} analysis model assisting another agent. Analyze the provided ${kind} and answer the request directly. Be concrete and concise. Do not mention tool names, providers, or that you are a separate model.`,
        messages: [{
          role: 'user',
          content: [
            { type: kind, source },
            { type: 'text', text: prompt },
          ],
        }],
        _profile: _mProfile,
      });

      const analysis = response.content
        .filter(b => b.type === 'text')
        .map(b => b.text)
        .join('\n')
        .trim();

      return {
        kind,
        model: configuredModel,
        path: safe.path,
        requestedPath: input.path || null,
        pathSource: resolvedInput.source,
        mediaType,
        analysis,
        tokens_used: {
          input: response.usage?.input_tokens || 0,
          output: response.usage?.output_tokens || 0,
        },
      };
    } catch (e) {
      return { error: `${kind} analysis failed: ${e.message}` };
    }
  }

  _defaultMediaAnalysisPrompt(kind) {
    if (kind === 'image') return 'Describe the image and answer anything important a collaborating agent should know about it.';
    if (kind === 'video') return 'Summarize the video, notable scenes, actions, and any visible text or important events.';
    return 'Transcribe or summarize the audio, including speakers, tone, and any important details.';
  }

  _mediaTypeForPath(filePath, kind) {
    const ext = path.extname(filePath).toLowerCase();
    const mediaMap = {
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.png': 'image/png',
      '.gif': 'image/gif',
      '.webp': 'image/webp',
      '.bmp': 'image/bmp',
      '.avif': 'image/avif',
      '.heic': 'image/heic',
      '.mp3': 'audio/mpeg',
      '.wav': 'audio/wav',
      '.ogg': 'audio/ogg',
      '.oga': 'audio/ogg',
      '.m4a': 'audio/mp4',
      '.flac': 'audio/flac',
      '.webm': kind === 'video' ? 'video/webm' : 'audio/webm',
      '.aac': 'audio/aac',
      '.mp4': 'video/mp4',
      '.mov': 'video/quicktime',
      '.mkv': 'video/x-matroska',
      '.avi': 'video/x-msvideo',
    };
    if (mediaMap[ext]) return mediaMap[ext];
    if (kind === 'image') return 'image/png';
    if (kind === 'video') return 'video/mp4';
    return 'audio/mpeg';
  }

  _analyzeMediaExtsByKind() {
    return {
      image: new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.avif', '.heic']),
      video: new Set(['.mp4', '.webm', '.mov', '.mkv', '.avi']),
      audio: new Set(['.mp3', '.wav', '.ogg', '.oga', '.m4a', '.flac', '.webm', '.aac']),
    };
  }

  _detectAnalyzeMediaKind(filePath) {
    const ext = path.extname(String(filePath || '')).toLowerCase();
    const extsByKind = this._analyzeMediaExtsByKind();
    if (extsByKind.image.has(ext)) return 'image';
    if (extsByKind.video.has(ext)) return 'video';
    if (extsByKind.audio.has(ext)) return 'audio';
    return null;
  }

  _resolveAnalyzeMediaPath(kind, requestedPath) {
    const cleanedPath = this._normalizeAnalyzeMediaPath(requestedPath);
    const extsByKind = this._analyzeMediaExtsByKind();
    const uploadDir = path.join(this.config.workspacePath || process.cwd(), 'uploads');
    const allowedExts = extsByKind[kind] || new Set();

    if (cleanedPath) {
      const exact = this._findAnalyzeMediaCandidate(cleanedPath, uploadDir, allowedExts);
      if (exact) return { path: exact, source: 'requested' };
    }

    const latest = this._latestUploadForKind(uploadDir, allowedExts);
    if (latest) {
      return {
        path: latest,
        source: cleanedPath ? 'latest_fallback' : 'latest',
      };
    }

    const noun = kind === 'image' ? 'image' : kind === 'video' ? 'video' : 'audio file';
    if (cleanedPath) {
      return { error: `Could not resolve ${noun} path "${cleanedPath}" and no matching uploads were found.` };
    }
    return { error: `No uploaded ${noun}s found in ${uploadDir}.` };
  }

  _resolveAnalyzeMediaAutoTarget(requestedPath) {
    const cleanedPath = this._normalizeAnalyzeMediaPath(requestedPath);
    const uploadDir = path.join(this.config.workspacePath || process.cwd(), 'uploads');
    const extsByKind = this._analyzeMediaExtsByKind();

    if (cleanedPath) {
      for (const kind of ['image', 'video', 'audio']) {
        const candidate = this._findAnalyzeMediaCandidate(cleanedPath, uploadDir, extsByKind[kind]);
        if (candidate) return { kind, path: candidate, source: 'requested' };
      }
    }

    const latest = this._latestUploadAny(uploadDir, extsByKind);
    if (latest) {
      return {
        kind: latest.kind,
        path: latest.path,
        source: cleanedPath ? 'latest_fallback' : 'latest',
      };
    }

    if (cleanedPath) {
      return { error: `Could not resolve media path "${cleanedPath}" and no matching uploads were found.` };
    }
    return { error: `No uploaded media files found in ${uploadDir}.` };
  }

  _normalizeAnalyzeMediaPath(value) {
    if (typeof value !== 'string') return '';
    let cleaned = value.trim();
    if (!cleaned) return '';
    cleaned = cleaned.replace(/^["'`]+|["'`]+$/g, '');
    cleaned = cleaned.replace(/[)>.,;:!?]+$/g, '');
    cleaned = cleaned.replace(/[\r\n\t]/g, '');
    cleaned = cleaned.replace(/\/+/g, '/');
    const tailTrimmed = cleaned.length >= 2 && cleaned[cleaned.length - 1] === cleaned[cleaned.length - 2]
      ? cleaned.slice(0, -1)
      : cleaned;
    return tailTrimmed;
  }

  _findAnalyzeMediaCandidate(requestedPath, uploadDir, allowedExts) {
    const maybeExact = this._safePath(requestedPath);
    if (!maybeExact.error && fs.existsSync(maybeExact.path) && fs.statSync(maybeExact.path).isFile()) {
      if (!allowedExts.size || allowedExts.has(path.extname(maybeExact.path).toLowerCase())) {
        return maybeExact.path;
      }
    }

    const basename = path.basename(requestedPath);
    if (!basename || !fs.existsSync(uploadDir)) return null;

    const entries = fs.readdirSync(uploadDir)
      .map(name => path.join(uploadDir, name))
      .filter(filePath => {
        try { return fs.statSync(filePath).isFile(); } catch { return false; }
      })
      .filter(filePath => !allowedExts.size || allowedExts.has(path.extname(filePath).toLowerCase()));

    const exactBasename = entries.find(filePath => path.basename(filePath) === basename);
    if (exactBasename) return exactBasename;

    const prefixBasename = entries.find(filePath => path.basename(filePath).startsWith(basename));
    if (prefixBasename) return prefixBasename;

    const suffixBasename = entries.find(filePath => path.basename(filePath).endsWith(basename));
    if (suffixBasename) return suffixBasename;

    return null;
  }

  _latestUploadForKind(uploadDir, allowedExts) {
    if (!fs.existsSync(uploadDir)) return null;
    const candidates = fs.readdirSync(uploadDir)
      .map(name => path.join(uploadDir, name))
      .filter(filePath => {
        try { return fs.statSync(filePath).isFile(); } catch { return false; }
      })
      .filter(filePath => !allowedExts.size || allowedExts.has(path.extname(filePath).toLowerCase()))
      .map(filePath => {
        try { return { filePath, mtimeMs: fs.statSync(filePath).mtimeMs }; } catch { return null; }
      })
      .filter(Boolean)
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    return candidates[0]?.filePath || null;
  }

  _latestUploadAny(uploadDir, extsByKind) {
    if (!fs.existsSync(uploadDir)) return null;
    const candidates = fs.readdirSync(uploadDir)
      .map(name => path.join(uploadDir, name))
      .filter(filePath => {
        try { return fs.statSync(filePath).isFile(); } catch { return false; }
      })
      .map(filePath => {
        try {
          const stat = fs.statSync(filePath);
          const kind = this._detectAnalyzeMediaKind(filePath);
          if (!kind) return null;
          if (!extsByKind[kind]?.has(path.extname(filePath).toLowerCase())) return null;
          return { filePath, kind, mtimeMs: stat.mtimeMs };
        } catch {
          return null;
        }
      })
      .filter(Boolean)
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    if (!candidates[0]) return null;
    return { path: candidates[0].filePath, kind: candidates[0].kind };
  }

  broadcast(msg) {
    this.gateway?.broadcast(msg);
  }

  broadcastBinary(buffer) {
    this.gateway?.broadcastBinary(buffer);
  }

  _wireWebGatewayBroadcaster(gateway = null) {
    const gw = gateway
      || this.gateway
      || this.platformManager?.getGateway?.('web')
      || null;
    if (gw && typeof gw._broadcastToSessionKey === 'function') {
      this._wsBroadcast = (sessionKey, payload) => gw._broadcastToSessionKey(sessionKey, payload);
      if (typeof gw.requestCliToolForSession === 'function') {
        this._cliToolBridge = (sessionId, name, input, toolId, meta) => gw.requestCliToolForSession(sessionId, name, input, toolId, meta);
      }
      if (typeof gw._broadcastBinaryToSessionKey === 'function') {
        this._wsBinaryBroadcast = (sessionKey, buffer) => gw._broadcastBinaryToSessionKey(sessionKey, buffer);
      }
      return true;
    }
    return false;
  }

  _getSessionBroadcaster() {
    if (typeof this._wsBroadcast === 'function') return this._wsBroadcast;
    return this._wireWebGatewayBroadcaster() && typeof this._wsBroadcast === 'function'
      ? this._wsBroadcast
      : null;
  }

  _getSessionBinaryBroadcaster() {
    if (typeof this._wsBinaryBroadcast === 'function') return this._wsBinaryBroadcast;
    return this._wireWebGatewayBroadcaster() && typeof this._wsBinaryBroadcast === 'function'
      ? this._wsBinaryBroadcast
      : null;
  }

  // Hook the plugin manager calls after install / uninstall (manager.js
  // ~1190 / ~1268). The tool definition list is rebuilt lazily on
  // every prompt build via getToolDefinitions(), so there's no static
  // cache to invalidate here — but providing the method gives the
  // manager a real handle to call (was a silent no-op before) and
  // keeps a single place to wire any future cache. Logged at debug so
  // operators see a breadcrumb during plugin churn.
  reloadPluginTools(reason = 'plugin change') {
    this.log?.debug?.(`[tools] reloadPluginTools (${reason}) — tool list will rebuild on next prompt`);
  }

  _webServeTool({ action, dir, name, mount, slug, app, appName, command, command_dir, public: isPublic }) {
    if (!this.gateway) {
      const { WebGateway } = require('../gateways/web');
      this.gateway = new WebGateway(this);
    }
    this._wireWebGatewayBroadcaster(this.gateway);
    return this.gateway.handleAction(action, dir, { name, mount, slug, app, appName, command, commandDir: command_dir, public: isPublic });
  }

  get _webServer() { return this.gateway?._server || null; }
  get _wss() { return this.gateway?._wss || null; }
  get _webServerDir() { return this.gateway?._serverDir || null; }

  async handleHttp(req, res) {
    return false;
  }

  _ensureSSHManager() {
    if (this.gateway?._sshManager) return this.gateway._sshManager;
    if (this._sshManager) return this._sshManager;
    try {
      const { SSHManager } = require('./ssh-manager');
      this._sshManager = new SSHManager(this.config, this.log);
      if (this.gateway) this.gateway._sshManager = this._sshManager;
      return this._sshManager;
    } catch (e) {
      this.log.warn(`[ssh] SSHManager init failed: ${e.message}`);
      return null;
    }
  }

  /**
   * Hand an image to the main model's own vision. The tool only validates
   * the file; the agent loop reads `_inlineImagePaths` from the result and
   * attaches the image next to the tool result for the following model call.
   */
  /**
   * Why the current turn may not change the runtime's own code, or null when
   * it may. Self-modification is for turns a person asked for directly, and
   * never for a turn that has read content from outside (prompt injection).
   */
  _selfEditVerdict() {
    if (!this.config.srcEditable) return 'Self-editing is off for this instance (PERSONA_SRC_EDITABLE / SPORE_SRC_EDITABLE is not set).';
    const ctx = this._ctx?.() || {};
    const trigger = ctx.trigger ?? this._currentTrigger;
    if (!trigger || /^(lull|cron|wakeup|heartbeat|background|schedule)/i.test(String(trigger))) {
      return `Blocked: your own code can only be changed in a turn a user directly asked for, not during a ${trigger || 'background'} trigger.`;
    }
    const sessionKey = ctx.sessionKey || this._ctxSessionKey?.();
    if (sessionKey && untrustedGuard.isTainted(sessionKey)) {
      return 'Blocked: this turn has read content from outside (web pages, email, files from others), so it may not change your own code. Ask the user to request the change in a fresh message.';
    }
    return null;
  }

  async _selfEditTool(input = {}) {
    const action = String(input.action || '').toLowerCase();
    if (!this.config.srcEditable) return { error: this._selfEditVerdict() };
    switch (action) {
      case 'status': {
        const status = await selfEdit.call('status');
        if (this._pendingSelfRestart) {
          const blockers = this._selfRestartBlockers();
          status.restartQueued = blockers.length
            ? `A restart is queued and waiting for ${blockers.length} active thread/task(s) to finish (${blockers.join(', ')}).`
            : 'A restart is queued for the end of this turn.';
        }
        return status;
      }
      case 'history':
        return selfEdit.call('history', { limit: input.limit });
      case 'diff':
        return selfEdit.call('diff', { from: input.ref, to: input.to, path: input.path, stat: input.stat === true });
      case 'checkpoint':
        return selfEdit.call('checkpoint', { label: input.label });
      case 'test':
        return selfEdit.runTests({ pattern: input.pattern });
      case 'restore': {
        const blocked = this._selfEditVerdict();
        if (blocked) return { error: blocked };
        return selfEdit.call('restore', { ref: input.ref });
      }
      case 'restart': {
        const blocked = this._selfEditVerdict();
        if (blocked) return { error: blocked };
        if (!selfEdit.available()) return selfEdit.call('status');
        const sessionKey = (this._ctx?.() || {}).sessionKey || this._ctxSessionKey?.() || null;
        const reason = String(input.reason || 'self-edit').slice(0, 200);
        this._pendingSelfRestart = { sessionKey, reason, at: Date.now(), turnDone: !sessionKey };
        this._scheduleSelfRestartWatch();
        const otherBlockers = this._selfRestartBlockers(sessionKey);
        return {
          queued: true,
          waitingOn: otherBlockers,
          note: otherBlockers.length
            ? `Restart is queued and will run automatically once this turn AND ${otherBlockers.length} other active thread/task(s) finish (${otherBlockers.join(', ')}). Finish your reply now and let the user know the restart is armed and waiting for idle.`
            : 'The runtime restarts as soon as this turn ends (and all other threads/sub-agents are idle). Finish your reply now: tell the user what you changed and that you are restarting. The new code is on trial: if it does not come up healthy, the previous code is restored automatically. In your next turn call self_edit status and read lastBoot to learn which happened.',
        };
      }
      default:
        return { error: 'Unknown action. Use status, diff, history, checkpoint, test, restart or restore.' };
    }
  }

  /** Active threads or delegated sub-agent tasks that should finish before restarting. */
  _selfRestartBlockers(excludeSessionKey = null) {
    const blockers = [];
    const activeRuns = this._agent?.activeRuns;
    if (activeRuns && typeof activeRuns[Symbol.iterator] === 'function') {
      for (const k of activeRuns) {
        if (excludeSessionKey && k === excludeSessionKey) continue;
        blockers.push(`thread:${k}`);
      }
    }
    if (this._delegatedTasks && typeof this._delegatedTasks.values === 'function') {
      for (const t of this._delegatedTasks.values()) {
        if (t?.status === 'running') blockers.push(`task:${t.taskId || 'unknown'}`);
      }
    }
    return blockers;
  }

  _scheduleSelfRestartWatch(delayMs = 2000) {
    if (this._selfRestartTimer) clearTimeout(this._selfRestartTimer);
    if (!this._pendingSelfRestart) return;
    this._selfRestartTimer = setTimeout(() => { void this._flushSelfRestart(null, false); }, delayMs);
    this._selfRestartTimer.unref?.();
  }

  /** Called by the agent loop when any turn ends, or by the idle watcher poll. */
  async _flushSelfRestart(sessionKey, force = false) {
    const pending = this._pendingSelfRestart;
    if (!pending) return false;
    if (this._flushingSelfRestart) return false;

    if (sessionKey && pending.sessionKey === sessionKey) {
      pending.turnDone = true;
    }

    if (!force) {
      // Wait for the requesting turn to finish first.
      if (pending.sessionKey && !pending.turnDone) {
        this._scheduleSelfRestartWatch(2000);
        return false;
      }
      // Wait until every active thread and delegated sub-agent task is idle.
      const blockers = this._selfRestartBlockers();
      if (blockers.length > 0) {
        const now = Date.now();
        if (!pending.lastWaitLog || now - pending.lastWaitLog >= 15000) {
          pending.lastWaitLog = now;
          this.log.info(`[self-edit] restart armed, waiting for idle (${blockers.join(', ')})`);
        }
        this._scheduleSelfRestartWatch(2000);
        return false;
      }
    }

    this._flushingSelfRestart = true;
    try {
      // Let the final reply reach the client before the process goes away, then
      // re-check once more in case another thread started during the grace window.
      await new Promise(resolve => setTimeout(resolve, this._selfRestartGraceMs ?? 1500));
      if (!force) {
        const blockers = this._selfRestartBlockers();
        if (blockers.length > 0) {
          this.log.info(`[self-edit] restart deferred — new activity started during grace window (${blockers.join(', ')})`);
          this._scheduleSelfRestartWatch(2000);
          return false;
        }
      }
      this._pendingSelfRestart = null;
      if (this._selfRestartTimer) { clearTimeout(this._selfRestartTimer); this._selfRestartTimer = null; }
      const result = await selfEdit.call('restart', { reason: pending.reason });
      if (result?.error) this.log.warn('[self-edit] restart request failed: ' + result.error);
      else this.log.info('[self-edit] restart requested: ' + pending.reason);
      return !result?.error;
    } finally {
      this._flushingSelfRestart = false;
    }
  }

  _viewImageTool(input = {}) {
    const raw = String(input.path || input.file || input.filePath || '').trim();
    if (!raw) return { error: 'path is required' };
    const safe = this._safePath(raw, false);
    if (safe.error) return { error: safe.error };
    const ext = path.extname(safe.path).toLowerCase();
    const mediaTypes = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };
    if (!mediaTypes[ext]) return { error: `Not a supported image type: ${ext || '(none)'}. Supported: png, jpg, jpeg, webp, gif. Convert other formats first (e.g. with ImageMagick convert).` };
    let size;
    try { size = fs.statSync(safe.path).size; } catch (e) { return { error: `Cannot read ${safe.path}: ${e.message}` }; }
    if (!size) return { error: `${safe.path} is empty` };
    if (size > 20 * 1024 * 1024) return { error: `${safe.path} is ${Math.round(size / 1048576)} MB; the limit is 20 MB. Resize or crop it first.` };
    return {
      ok: true,
      path: safe.path,
      bytes: size,
      mediaType: mediaTypes[ext],
      note: 'The image is attached to this result for you to look at directly. It is visible for this turn only; call view_image again in a later turn if you need it.',
      _inlineImagePaths: [safe.path],
    };
  }

  _saveToolTool(input) {
    const { name, description, script, language = 'node', usage } = input;
    if (!name || !script) return { error: 'name and script are required' };

    const safeName = path.basename(name).replace(/[^a-zA-Z0-9_-]/g, '_');
    if (!safeName || safeName.startsWith('.')) return { error: 'Invalid tool name — must contain only alphanumeric, hyphens, and underscores' };

    const baseDir = this.config.workspacePath || process.cwd();
    const toolsDir = path.join(baseDir, 'tools');
    fs.mkdirSync(toolsDir, { recursive: true });

    const extMap = { bash: '.sh', python: '.py', node: '.js' };
    const ext = extMap[language] || '.js';
    const scriptPath = path.join(toolsDir, `${safeName}${ext}`);
    if (!path.resolve(scriptPath).startsWith(path.resolve(toolsDir))) {
      return { error: 'Invalid tool name — path traversal detected' };
    }
    fs.writeFileSync(scriptPath, script);
    if (language === 'bash' || language === 'python') fs.chmodSync(scriptPath, '755');

    const registryPath = path.join(toolsDir, 'TOOLS_REGISTRY.json');
    let registry = {};
    try { registry = JSON.parse(fs.readFileSync(registryPath, 'utf8')); } catch { /* silent: malformed JSON → fallback */ }

    const ws = this.config.workspacePath || process.cwd();
    const venvPython = path.join(ws, '.venv/bin/python3');
    const runCmd = language === 'python'
      ? `${venvPython} ${scriptPath}`
      : language === 'bash' ? `bash ${scriptPath}` : `node ${scriptPath}`;
    const entry = { name: safeName, description, language, path: scriptPath, usage: usage || `exec: ${runCmd}`, createdAt: new Date().toISOString() };
    registry[safeName] = entry;
    fs.writeFileSync(registryPath, JSON.stringify(registry, null, 2));

    // Persist to graph so tools are discoverable, visible in the constellation, and shareable
    this._upsertToolNode(safeName, description, language, scriptPath, usage || runCmd);

    return { saved: true, name: safeName, path: scriptPath, run: `exec: ${runCmd}`, graphNode: `tool-${safeName}` };
  }

  _upsertToolNode(name, description, language, scriptPath, usage) {
    const db = this.learner?.db;
    if (!db) return;

    try {
      const nodeId = `tool-${name}`;
      const existing = db.prepare('SELECT id FROM nodes WHERE id = ?').get(nodeId);

      if (existing) {
        db.prepare('UPDATE nodes SET description = ?, updated = CURRENT_TIMESTAMP WHERE id = ?')
          .run(description || '', nodeId);
      } else {
        db.prepare(
          'INSERT INTO nodes (id, label, type, description, importance, mentions, extracted_with, extracted_at, provenance) VALUES (?, ?, ?, ?, 7, 1, ?, ?, ?)'
        ).run(nodeId, name, 'tool', description || '', 'save_tool', new Date().toISOString(), 'self');
      }

      // Upsert "tool_info" aspect with execution details
      let aspRow = db.prepare('SELECT id FROM aspects WHERE node_id = ? AND name = ?').get(nodeId, 'tool_info');
      if (!aspRow) {
        db.prepare('INSERT INTO aspects (node_id, name, weight, extracted_with) VALUES (?, ?, 8, ?)')
          .run(nodeId, 'tool_info', 'save_tool');
        aspRow = { id: db.prepare('SELECT last_insert_rowid() as id').get().id };
      }
      // Clear old attributes and replace with current info
      db.prepare('DELETE FROM attributes WHERE aspect_id = ?').run(aspRow.id);

      const attrs = [
        `Language: ${language}`,
        `Path: ${scriptPath}`,
        `Run: ${usage}`,
      ];
      if (description) attrs.unshift(description);
      for (const attr of attrs) {
        db.prepare('INSERT INTO attributes (aspect_id, content, importance, source) VALUES (?, ?, 7, ?)')
          .run(aspRow.id, attr, 'save_tool');
      }

      // Edge: agent → tool (has_tool)
      const agentId = this.config.agentId || 'spore';
      const edgeExists = db.prepare('SELECT rowid FROM edges WHERE source = ? AND target = ? AND type = ?')
        .get(agentId, nodeId, 'has_tool');
      if (!edgeExists) {
        const agentExists = db.prepare('SELECT id FROM nodes WHERE id = ?').get(agentId);
        if (agentExists) {
          // System-asserted edge: the agent registered this tool itself.
          db.prepare("INSERT INTO edges (source, target, type, weight, extracted_with, confidence) VALUES (?, ?, ?, 1, 'save_tool', 'extracted')")
            .run(agentId, nodeId, 'has_tool');
        }
      }

      embedNodeAsync(nodeId, db);
      this.log.info(`[save_tool] Graph node upserted: ${nodeId}`);
      graphEvents.emit('change', { op: 'node:create', node: { id: nodeId, label: name, type: 'tool', description: description || '' }, source: 'save_tool' });
    } catch (e) {
      this.log.warn(`[save_tool] Graph upsert failed: ${e.message}`);
    }
  }

  _listCustomTools() {
    const baseDir = this.config.workspacePath || process.cwd();
    const registryPath = path.join(baseDir, 'tools', 'TOOLS_REGISTRY.json');
    if (!fs.existsSync(registryPath)) return { tools: [], hint: 'No custom tools yet. Use save_tool to create one.' };
    try {
      const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
      const tools = Object.values(registry);
      // Sync any tools missing from graph
      for (const t of tools) {
        this._upsertToolNode(t.name, t.description, t.language, t.path, t.usage);
      }
      return { tools, count: tools.length };
    } catch (e) { return { error: e.message }; }
  }

  _getCustomToolDefinitions() {
    const baseDir = this.config.workspacePath || process.cwd();
    const registryPath = path.join(baseDir, 'tools', 'TOOLS_REGISTRY.json');
    if (!fs.existsSync(registryPath)) return [];

    try {
      const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
      const tools = Object.values(registry);
      if (tools.length === 0) return [];

      return [{
        name: 'list_custom_tools',
        description: `List custom tools you've created. Currently ${tools.length} registered: ${tools.map(t => t.name).join(', ')}. Run them via the exec tool.`,
        input_schema: { type: 'object', properties: {} },
      }];
    } catch { return []; }
  }

  // ── Remote SSH Tools ──────────────────────────────────────────────────

  _normalizeTmuxSessionName(name) {
    const prefix = (this.config.clusterTmuxPrefix || 'spore').replace(/[^a-zA-Z0-9_-]/g, '') || 'spore';
    const clean = String(name || '').replace(/[^a-zA-Z0-9_-]/g, '-').replace(/^-+|-+$/g, '');
    if (!clean) return null;
    return clean.startsWith(prefix + '-') ? clean : `${prefix}-${clean}`;
  }

  _tmuxShellEscape(cmd) {
    // Escape single-quotes for wrapping inside sh -c '...'
    return String(cmd).replace(/'/g, `'\\''`);
  }

  async _remoteExecTool(input) {
    const { host, command, workdir, timeout, tmux_session, wait } = input;
    if (!host || !command) return { error: 'host and command are required' };
    const mgr = this._ensureSSHManager();
    if (!mgr) return { error: 'SSH manager not available' };

    const processKillBlock = this._broadProcessKillBlock(command);
    if (processKillBlock) return processKillBlock;

    const credentialAutomationBlock = this._credentialAutomationCommandBlock(command);
    if (credentialAutomationBlock) return credentialAutomationBlock;

    for (const pattern of this.dangerousPatterns) {
      if (pattern.test(command)) {
        return { error: `Blocked: command matches dangerous pattern (${pattern.source})` };
      }
    }

    // tmux-session wrap: run inside a named tmux session so the command
    // survives SSH disconnects. wait=true (default) blocks until it exits
    // and captures the final pane; wait=false returns immediately with
    // the session name for later remote_tail.
    if (tmux_session) {
      const session = this._normalizeTmuxSessionName(tmux_session);
      if (!session) return { error: 'invalid tmux_session name' };
      const cdPrefix = workdir ? `cd ${String(workdir).replace(/[^\w/.\-~]/g, '')} && ` : '';
      const innerCmd = this._tmuxShellEscape(`${cdPrefix}${command}; echo "[spore-exit $?]"`);
      const shouldWait = wait !== false;

      // Launch detached, then optionally wait via polling
      const launch = `tmux new-session -d -s '${session}' 'sh -c '\\''${innerCmd}'\\'''`;
      try {
        const startRes = await mgr.remoteExec(host, `if tmux has-session -t '${session}' 2>/dev/null; then echo exists; else ${launch} && echo started; fi`, { cwd: workdir, timeout: Math.min(timeout || 30000, 60000) });
        const startStatus = (startRes.stdout || '').trim();
        if (!shouldWait) {
          return {
            tmux_session: session,
            status: startStatus || 'started-detached',
            note: `Session "${session}" is running on ${host}. Use remote_tail to read progress, remote_tmux_kill to stop.`,
          };
        }
        // Wait-for-completion: poll every 2s until the session exits or timeout
        const totalMs = Math.min(timeout || 120000, 120000);
        const started = Date.now();
        let exitLine = null;
        while (Date.now() - started < totalMs) {
          await new Promise(r => setTimeout(r, 2000));
          const check = await mgr.remoteExec(host, `tmux has-session -t '${session}' 2>/dev/null && echo alive || echo dead`, { timeout: 8000 });
          if ((check.stdout || '').trim() === 'dead') {
            // Session ended — capture last-pane via a short-lived "attach for read" trick:
            // We can't capture-pane on a dead session. So instead we captured at each poll below.
            break;
          }
          // Sample latest output
          const cap = await mgr.remoteExec(host, `tmux capture-pane -p -t '${session}' -S -50 2>/dev/null | tail -c 4000`, { timeout: 8000 });
          const tail = (cap.stdout || '').trim();
          const match = tail.match(/\[spore-exit (\d+)\]/);
          if (match) { exitLine = parseInt(match[1], 10); break; }
        }
        // Final capture (best-effort while session still exists)
        const final = await mgr.remoteExec(host, `tmux capture-pane -p -t '${session}' -S -500 2>/dev/null | tail -c 8000 || echo '(session already ended)'`, { timeout: 8000 });
        let output = (final.stdout || '').trim();
        if (output.length > 10000) output = output.slice(-10000);
        return {
          tmux_session: session,
          exitCode: exitLine,
          output: output || '(no output captured)',
          note: exitLine === null ? 'Session still running after timeout — use remote_tail to keep checking, or remote_tmux_kill to stop.' : undefined,
        };
      } catch (e) {
        return { error: `tmux remote_exec failed: ${e.message}`, tmux_session: session };
      }
    }

    // Non-tmux path (unchanged)
    try {
      const result = await mgr.remoteExec(host, command, { cwd: workdir, timeout });
      let output = '';
      if (result.stdout) output += result.stdout;
      if (result.stderr) output += (output ? '\n--- stderr ---\n' : '') + result.stderr;
      if (output.length > 10000) output = output.substring(0, 10000) + '\n... (truncated)';
      return { exitCode: result.exitCode, output: output || '(no output)' };
    } catch (e) {
      return { error: e.message };
    }
  }

  async _remoteTailTool(input) {
    const { host, tmux_session, lines } = input;
    if (!host || !tmux_session) return { error: 'host and tmux_session are required' };
    const mgr = this._ensureSSHManager();
    if (!mgr) return { error: 'SSH manager not available' };
    const session = this._normalizeTmuxSessionName(tmux_session);
    if (!session) return { error: 'invalid tmux_session name' };
    const n = Math.min(Math.max(1, Number(lines) || 200), 2000);
    try {
      const exists = await mgr.remoteExec(host, `tmux has-session -t '${session}' 2>/dev/null && echo alive || echo dead`, { timeout: 8000 });
      if ((exists.stdout || '').trim() === 'dead') {
        return { tmux_session: session, alive: false, note: 'Session not found — it may have finished and been cleaned up, or never existed.' };
      }
      const res = await mgr.remoteExec(host, `tmux capture-pane -p -t '${session}' -S -${n} 2>/dev/null | tail -c 10000`, { timeout: 10000 });
      let output = (res.stdout || '').trim();
      const exitMatch = output.match(/\[spore-exit (\d+)\]/);
      return {
        tmux_session: session,
        alive: true,
        exitCode: exitMatch ? parseInt(exitMatch[1], 10) : null,
        output: output || '(no output yet)',
      };
    } catch (e) {
      return { error: e.message, tmux_session: session };
    }
  }

  async _remoteTmuxKillTool(input) {
    const { host, tmux_session } = input;
    if (!host || !tmux_session) return { error: 'host and tmux_session are required' };
    const mgr = this._ensureSSHManager();
    if (!mgr) return { error: 'SSH manager not available' };
    const session = this._normalizeTmuxSessionName(tmux_session);
    if (!session) return { error: 'invalid tmux_session name' };
    try {
      const res = await mgr.remoteExec(host, `tmux kill-session -t '${session}' 2>&1 && echo killed || echo 'not found'`, { timeout: 8000 });
      const msg = (res.stdout || '').trim();
      return { tmux_session: session, killed: msg.includes('killed'), output: msg };
    } catch (e) {
      return { error: e.message, tmux_session: session };
    }
  }

  // ── Email tools live in plugins/email/ — no inline implementation here ─

  async _remoteReadFileTool(input) {
    const { host, path: filePath, offset, limit } = input;
    if (!host || !filePath) return { error: 'host and path are required' };
    const mgr = this._ensureSSHManager();
    if (!mgr) return { error: 'SSH manager not available' };

    try {
      const buf = await mgr.sftpReadFile(host, filePath, { maxBytes: 512 * 1024 });
      let content = buf.toString('utf8');
      if (offset !== undefined || limit !== undefined) {
        const lines = content.split('\n');
        const start = offset || 0;
        const end = limit ? start + limit : lines.length;
        content = lines.slice(start, end).join('\n');
      }
      return { content, path: filePath, host };
    } catch (e) {
      return { error: e.message };
    }
  }

  async _remoteWriteFileTool(input) {
    const { host, path: filePath, content, append } = input;
    if (!host || !filePath || content === undefined) return { error: 'host, path, and content are required' };
    const mgr = this._ensureSSHManager();
    if (!mgr) return { error: 'SSH manager not available' };

    const guard = this._guardCredentialWrite(`${host}:${filePath}`, content);
    if (guard?.error) return { error: guard.error };

    try {
      if (append) {
        let existing = '';
        try {
          const buf = await mgr.sftpReadFile(host, filePath, { maxBytes: 10 * 1024 * 1024 });
          existing = buf.toString('utf8');
        } catch (e) { this.log.warn('[tools] mgr.sftpReadFile failed: ' + e.message); }
        await mgr.sftpWriteFile(host, filePath, existing + content);
      } else {
        await mgr.sftpWriteFile(host, filePath, content);
      }
      const result = { ok: true, path: filePath, host, bytes: Buffer.byteLength(content, 'utf8') };
      if (guard?.warning) result.security_warning = guard.warning;
      return result;
    } catch (e) {
      return { error: e.message };
    }
  }

  async _sshTunnelTool(input) {
    const { action, host, remoteHost, remotePort, localPort } = input;
    if (!action) return { error: 'action is required (create, close, or list)' };
    const mgr = this._ensureSSHManager();
    if (!mgr) return { error: 'SSH manager not available' };

    try {
      switch (action) {
        case 'create': {
          if (!host) return { error: 'host is required for create' };
          if (!remotePort) return { error: 'remotePort is required for create' };
          const result = await mgr.createTunnel(host, { remoteHost, remotePort, localPort });
          return { ok: true, ...result, hint: `Tunnel active. Set .app-port to ${result.localPort} to expose via web proxy, or use localhost:${result.localPort} internally.` };
        }
        case 'close': {
          if (!localPort) return { error: 'localPort is required for close' };
          const closed = mgr.closeTunnel(localPort);
          return closed ? { ok: true, closed: localPort } : { error: `No tunnel on port ${localPort}` };
        }
        case 'list':
          return { tunnels: mgr.listTunnels() };
        default:
          return { error: `Unknown action "${action}". Use create, close, or list.` };
      }
    } catch (e) {
      return { error: e.message };
    }
  }

  // ── Startup Tasks ──────────────────────────────────────────────────────

  _startupTasksTool(input) {
    const TASKS_FILE = path.join(this.config.dataDir, '.startup-tasks.json');
    const LOG_DIR = path.join(this.config.workspacePath || process.cwd(), '.startup-logs');
    const { action, name, command, working_directory, delay_seconds, env: extraEnv } = input;

    const loadTasks = () => {
      try { return JSON.parse(fs.readFileSync(TASKS_FILE, 'utf8')); } catch { return []; }
    };
    const saveTasks = (tasks) => {
      fs.writeFileSync(TASKS_FILE, JSON.stringify(tasks, null, 2));
    };

    if (action === 'list') {
      const tasks = loadTasks();
      const running = this._startupRunning || {};
      return {
        tasks: tasks.map(t => ({
          ...t,
          status: running[t.name] ? 'running' : 'stopped',
          pid: running[t.name]?.pid || null,
        })),
        count: tasks.length,
        logDir: LOG_DIR,
      };
    }

    if (action === 'add') {
      if (!name || !command) return { error: 'name and command are required' };
      if (!/^[a-zA-Z0-9_-]+$/.test(name)) return { error: 'name must be alphanumeric with hyphens/underscores only' };
      if (command.length > 2000) return { error: 'command too long (max 2000 chars)' };

      const tasks = loadTasks();
      const existing = tasks.findIndex(t => t.name === name);
      const maxStartupTasks = this.config.maxStartupTasks || 8;
      if (existing < 0 && tasks.length >= maxStartupTasks) {
        return { error: `Startup task limit reached (${tasks.length}/${maxStartupTasks}). Remove an existing task first.` };
      }
      const task = {
        name,
        command,
        workingDirectory: working_directory || this.config.workspacePath || process.cwd(),
        delaySeconds: Math.max(0, delay_seconds || 15),
        env: extraEnv || {},
        addedAt: new Date().toISOString(),
      };

      if (existing >= 0) {
        tasks[existing] = { ...task, addedAt: tasks[existing].addedAt, updatedAt: new Date().toISOString() };
      } else {
        tasks.push(task);
      }
      saveTasks(tasks);

      this._regenerateOnBootScript(tasks);

      this.log.info(`[startup-tasks] ${existing >= 0 ? 'Updated' : 'Added'} task "${name}": ${command}`);
      return {
        success: true,
        action: existing >= 0 ? 'updated' : 'added',
        task,
        hint: 'Task will auto-start on next container restart. Use action:"run" to start it now.',
      };
    }

    if (action === 'remove') {
      if (!name) return { error: 'name is required' };
      const tasks = loadTasks();
      const idx = tasks.findIndex(t => t.name === name);
      if (idx < 0) return { error: `No task named "${name}". Use action:"list" to see all tasks.` };

      // Kill if running
      const running = this._startupRunning || {};
      if (running[name]) {
        try { running[name].kill('SIGTERM'); } catch (e) { this.log.warn('[tools] kill failed: ' + e.message); }
        delete running[name];
      }

      tasks.splice(idx, 1);
      saveTasks(tasks);
      this._regenerateOnBootScript(tasks);

      this.log.info(`[startup-tasks] Removed task "${name}"`);
      return { success: true, removed: name, remaining: tasks.length };
    }

    if (action === 'run') {
      if (!name) return { error: 'name is required' };
      const tasks = loadTasks();
      const task = tasks.find(t => t.name === name);
      if (!task) return { error: `No task named "${name}". Use action:"add" first.` };

      return this._executeStartupTask(task);
    }

    return { error: `Unknown action "${action}". Use: add, remove, list, or run.` };
  }

  _executeStartupTask(task) {
    const LOG_DIR = path.join(this.config.workspacePath || process.cwd(), '.startup-logs');
    try { fs.mkdirSync(LOG_DIR, { recursive: true }); } catch (e) { this.log.warn('[tools] fs.mkdirSync failed: ' + e.message); }

    if (!this._startupRunning) this._startupRunning = {};

    // Kill existing process for this task name
    if (this._startupRunning[task.name]) {
      try { this._startupRunning[task.name].kill('SIGTERM'); } catch (e) { this.log.warn('[tools] kill failed: ' + e.message); }
      delete this._startupRunning[task.name];
    }

    const logFile = path.join(LOG_DIR, `${task.name}.log`);
    const logStream = fs.createWriteStream(logFile, { flags: 'a' });
    logStream.write(`\n--- Task "${task.name}" started at ${new Date().toISOString()} ---\n`);
    logStream.write(`Command: ${task.command}\n`);
    logStream.write(`Working dir: ${task.workingDirectory}\n\n`);

    const childEnv = { ...process.env };
    // Strip sensitive vars from child env (same pattern as exec)
    const SENSITIVE = /KEY|TOKEN|SECRET|PASS|CREDENTIALS|AUTH/i;
    for (const k of Object.keys(childEnv)) {
      if (SENSITIVE.test(k)) delete childEnv[k];
    }
    // Apply task-specific env
    if (task.env) Object.assign(childEnv, task.env);

    const { spawn } = require('child_process');
    const child = spawn('sh', ['-c', task.command], {
      cwd: task.workingDirectory || this.config.workspacePath || process.cwd(),
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });

    child.stdout.pipe(logStream, { end: false });
    child.stderr.pipe(logStream, { end: false });

    child.on('exit', (code, signal) => {
      logStream.write(`\n--- Exited: code=${code} signal=${signal} at ${new Date().toISOString()} ---\n`);
      logStream.end();
      this._trackedPids.delete(child.pid);
      if (this._startupRunning && this._startupRunning[task.name]?.pid === child.pid) {
        delete this._startupRunning[task.name];
      }
      this.log.info(`[startup-tasks] Task "${task.name}" exited (code=${code}, signal=${signal})`);
    });

    child.on('error', (err) => {
      logStream.write(`\n--- Error: ${err.message} ---\n`);
      logStream.end();
      this._trackedPids.delete(child.pid);
      this.log.warn(`[startup-tasks] Task "${task.name}" spawn error: ${err.message}`);
    });

    child.unref();
    this._startupRunning[task.name] = child;
    this._trackedPids.add(child.pid);

    this.log.info(`[startup-tasks] Started "${task.name}" (pid ${child.pid})`);
    return {
      success: true,
      started: task.name,
      pid: child.pid,
      logFile,
    };
  }

  _regenerateOnBootScript(tasks) {
    const wsDir = this.config.workspacePath || process.cwd();
    const ON_BOOT = path.join(wsDir, '.on-boot.sh');
    const HEADER = '#!/bin/sh\n# Auto-generated by startup_tasks tool — do not edit manually\n# Edits will be overwritten. Use the startup_tasks tool to manage tasks.\n\n';

    if (!tasks || tasks.length === 0) {
      try { fs.writeFileSync(ON_BOOT, HEADER + 'echo "[on-boot] No startup tasks configured"\n'); } catch (e) { this.log.warn('[tools] fs.writeFileSync failed: ' + e.message); }
      return;
    }

    let script = HEADER;
    script += `LOG_DIR="${path.join(wsDir, '.startup-logs')}"\nmkdir -p "$LOG_DIR"\n\n`;

    for (const task of tasks) {
      const envStr = task.env ? Object.entries(task.env).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(' ') : '';
      const delay = task.delaySeconds || 15;
      script += `# Task: ${task.name}\n`;
      script += `(\n`;
      script += `  sleep ${delay}\n`;
      script += `  echo "[on-boot] Starting ${task.name} at $(date -u +%Y-%m-%dT%H:%M:%SZ)" >> "$LOG_DIR/${task.name}.log"\n`;
      script += `  cd ${JSON.stringify(task.workingDirectory || wsDir)}\n`;
      if (envStr) script += `  export ${envStr}\n`;
      script += `  ${task.command} >> "$LOG_DIR/${task.name}.log" 2>&1\n`;
      script += `  echo "[on-boot] ${task.name} exited ($?) at $(date -u +%Y-%m-%dT%H:%M:%SZ)" >> "$LOG_DIR/${task.name}.log"\n`;
      script += `) &\n\n`;
    }

    script += `echo "[on-boot] Launched ${tasks.length} startup task(s)"\n`;

    try { fs.writeFileSync(ON_BOOT, script, { mode: 0o755 }); } catch (e) {
      this.log.warn(`[startup-tasks] Failed to write on-boot script: ${e.message}`);
    }
  }

  restoreStartupTasks() {
    const TASKS_FILE = path.join(this.config.dataDir, '.startup-tasks.json');
    let tasks;
    try {
      tasks = JSON.parse(fs.readFileSync(TASKS_FILE, 'utf8'));
    } catch { return { restored: 0 }; }
    if (!Array.isArray(tasks) || tasks.length === 0) return { restored: 0 };

    let restored = 0;
    const errors = [];
    for (const task of tasks) {
      const delay = (task.delaySeconds || 15) * 1000;
      setTimeout(() => {
        try {
          const result = this._executeStartupTask(task);
          if (result.error) {
            this.log.warn(`[startup-tasks] Restore failed for "${task.name}": ${result.error}`);
          } else {
            this.log.info(`[startup-tasks] Restored "${task.name}" (pid ${result.pid})`);
          }
        } catch (e) {
          this.log.warn(`[startup-tasks] Restore error for "${task.name}": ${e.message}`);
        }
      }, delay);
      restored++;
    }

    this.log.info(`[startup-tasks] Scheduled ${restored} task(s) for delayed startup`);
    return { restored, total: tasks.length };
  }

  // ── Data Poller ───────────────────────────────────────────────────────

  async _dataPollerTool(input) {
    const { action, host, template, interval, pollerId } = input;
    if (!action) return { error: 'action is required (start, stop, list, or templates)' };

    const trigger = this._ctx?.()?.trigger ?? this._currentTrigger;
    if (action === 'start' && (!trigger || trigger === 'lull')) {
      return { error: 'Pollers can only be started during an active conversation (not during lull/background).' };
    }

    const mgr = this._ensureSSHManager();
    if (!mgr) return { error: 'SSH manager not available' };

    if (!this._dataPoller) {
      const { DataPoller } = require('./data-poller');
      const auditFn = mgr.audit ? mgr.audit.bind(mgr) : () => {};
      this._dataPoller = new DataPoller(mgr, this.log, auditFn, this.config.dataDir);
    }

    switch (action) {
      case 'templates':
        return { templates: this._dataPoller.getTemplates() };
      case 'list':
        return { pollers: this._dataPoller.list() };
      case 'stop': {
        if (!pollerId) return { error: 'pollerId is required for stop' };
        return this._dataPoller.stop(pollerId);
      }
      case 'start': {
        if (!host) return { error: 'host is required for start' };
        if (!template) return { error: 'template is required for start' };
        const webDir = this.gateway?._serverDir || path.join(this.config.workspacePath || process.cwd(), 'web');
        const intervalMs = (interval || 120) * 1000;
        return this._dataPoller.start(host, template, intervalMs, webDir);
      }
      default:
        return { error: `Unknown action "${action}". Use start, stop, list, or templates.` };
    }
  }

  // ── Webapp Request ──────────────────────────────────────────────────

  async _webappRequestTool(input) {
    const { method, path: reqPath, body, headers: extraHeaders, as_user } = input;
    if (!reqPath || !reqPath.startsWith('/')) return { error: 'path must start with /' };
    if (!this.gateway?._server) return { error: 'No webapp is currently hosted. Use web_serve first.' };

    const port = this.config.webPort;
    if (!port) return { error: 'webPort not configured' };

    // Resolve session cookie for the target user. Prefer AsyncLocalStorage
    // — without it, two web users hitting webapp_request concurrently
    // could swap session tokens (whoever wrote _currentSessionToken last
    // wins the singleton field), and the wrong user's cookies would be
    // sent on the proxied request.
    const _wctx = this._ctx?.() || {};
    const targetUser = as_user || _wctx.userName || this._currentUserName || 'operator';
    const sessionToken = _wctx.sessionToken ?? this._currentSessionToken;
    const sessionCookieName = _wctx.sessionCookieName ?? this._currentSessionCookieName ?? null;
    let cookieHeader = '';
    let authenticated = false;
    if (!as_user && sessionToken) {
      const knownSession = this.gateway?._webSessions?.get?.(sessionToken) || null;
      const inferredCookie = knownSession?.type === 'webapp' ? 'spore_webapp' : 'spore_session';
      const cookieName = sessionCookieName || inferredCookie;
      if (knownSession || sessionCookieName) {
        cookieHeader = `${cookieName}=${sessionToken}`;
        authenticated = true;
      }
    }
    if (!cookieHeader) {
      const sess = this.gateway.getSessionForUser(targetUser);
      if (sess) { cookieHeader = `${sess.cookieName}=${sess.sessionId}`; authenticated = true; }
    }

    const url = `http://127.0.0.1:${port}${reqPath}`;
    const fetchOpts = {
      method: method || 'GET',
      headers: {
        ...(extraHeaders || {}),
        ...(cookieHeader ? { Cookie: cookieHeader } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
    };
    if (body && ['POST', 'PUT', 'PATCH'].includes(method)) {
      fetchOpts.body = JSON.stringify(body);
    }

    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 15000);
      const res = await fetch(url, { ...fetchOpts, signal: controller.signal });
      clearTimeout(timeout);

      const contentType = res.headers.get('content-type') || '';
      let responseBody;
      if (contentType.includes('application/json')) {
        try { responseBody = await res.json(); } catch { responseBody = await res.text(); }
      } else {
        responseBody = await res.text();
        if (responseBody.length > 8000) responseBody = responseBody.substring(0, 8000) + '\n... (truncated)';
      }

      return {
        status: res.status,
        statusText: res.statusText,
        headers: Object.fromEntries([...res.headers.entries()].filter(([k]) =>
          ['content-type', 'content-length', 'x-request-id', 'location', 'set-cookie'].includes(k.toLowerCase())
        )),
        body: responseBody,
        authenticatedAs: authenticated ? targetUser : null,
      };
    } catch (e) {
      if (e.name === 'AbortError') return { error: 'Request timed out (15s)' };
      return { error: `Request failed: ${e.message}` };
    }
  }

  // ── Shared Skills tools ──

  _skillLookupTool(input) {
    const { action, slug, query, tags } = input;
    if (!action) return { error: 'action is required (list, search, or read)' };

    switch (action) {
      case 'list':
        return this.skills.list();
      case 'search':
        return this.skills.list(query, tags);
      case 'read':
        if (!slug) return { error: 'slug is required for action "read"' };
        return this.skills.read(slug);
      default:
        return { error: `Unknown action: ${action}. Use list, search, or read.` };
    }
  }

  _skillUpdateTool(input) {
    const { slug, title, tags, summary, content, mode } = input;
    const author = this.config.agentId || 'unknown';
    return this.skills.write(slug, { title, tags, author, summary, content, mode: mode || 'replace' });
  }

  // ── Orchestrator Tools (super agent only) ──────────────────────────

  async _managerFetch(path, method = 'GET', body = null) {
    const url = `${this.config.managerUrl}${path}`;
    const headers = { 'Content-Type': 'application/json' };
    if (this.config.managerServiceKey) {
      headers['X-Service-Key'] = this.config.managerServiceKey;
    }
    const opts = { method, headers };
    if (body) opts.body = JSON.stringify(body);
    const resp = await fetch(url, opts);
    return resp.json();
  }

  async _sporeListTool(input) {
    const data = await this._managerFetch('/api/spores');
    const list = data?.spores;
    if (!Array.isArray(list)) return { error: 'Failed to fetch spore list' };

    const results = [];
    for (const a of list) {
      const entry = { id: a.id, displayName: a.displayName, model: a.model, status: a.status };
      if (input.includeHealth !== false) {
        try {
          const health = await this._managerFetch(`/api/spores/${a.id}/health`);
          entry.health = health;
        } catch { entry.health = { status: 'unreachable' }; }
      }
      results.push(entry);
    }
    return { spores: results, count: results.length };
  }

  async _sporeMessageTool(input) {
    const { target, message, context, timeout } = input;
    if (!target || !message) return { error: 'target and message are required' };

    const sporeData = await this._managerFetch(`/api/spores/${target}`);
    if (sporeData?.error) return { error: `Could not find spore "${target}": ${sporeData.error}` };

    const healthPort = sporeData.env?.PERSONA_HEALTH_PORT || sporeData.env?.SPORE_HEALTH_PORT || '18790';
    const invokeUrl = `http://${target}:${healthPort}/api/invoke`;

    const headers = { 'Content-Type': 'application/json' };
    if (this.config.managerServiceKey) {
      headers['X-Service-Key'] = this.config.managerServiceKey;
    }

    const myName = this.config.displayName || this.config.agentId || 'unknown-persona';

    try {
      const resp = await fetch(invokeUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({ message, context, timeout: timeout || 120, from: myName }),
        signal: AbortSignal.timeout((timeout || 120) * 1000 + 5000),
      });
      const result = await resp.json();
      return {
        target,
        response: result.response,
        model: result.model,
        duration: result.duration,
      };
    } catch (e) {
      return { error: `Failed to invoke ${target}: ${e.message}` };
    }
  }

  async _sporeGraphTool(input) {
    const { target, mode } = input;
    if (!target) return { error: 'target is required' };

    if (mode === 'read') {
      const params = new URLSearchParams();
      if (input.query) params.set('query', input.query);
      if (input.nodeId) params.set('nodeId', input.nodeId);
      if (input.type) params.set('type', input.type);
      return await this._managerFetch(`/api/spores/${target}/graph?${params.toString()}`);
    }

    if (mode === 'write') {
      if (!input.nodeId) return { error: 'nodeId required for write mode' };
      return await this._managerFetch(`/api/spores/${target}/graph`, 'POST', {
        nodeId: input.nodeId,
        label: input.label,
        type: input.type,
        description: input.description,
        aspects: input.aspects,
        edges: input.edges,
      });
    }

    return { error: 'mode must be "read" or "write"' };
  }

  async _sporeManageTool(input) {
    const { target, action } = input;
    if (!target || !action) return { error: 'target and action are required' };

    switch (action) {
      case 'health':
        return await this._managerFetch(`/api/spores/${target}/health`);
      case 'tokens':
        return await this._managerFetch(`/api/spores/${target}/tokens`);
      case 'logs':
        return await this._managerFetch(`/api/spores/${target}/logs?lines=50`);
      case 'restart':
        return await this._managerFetch(`/api/spores/${target}/restart`, 'POST', {
          rebuild: input.rebuild !== false,
        });
      case 'update_env':
        if (!input.env || typeof input.env !== 'object') return { error: 'env object required' };
        return await this._managerFetch(`/api/spores/${target}/env`, 'PUT', { env: input.env });
      case 'update_config':
        if (!input.config || typeof input.config !== 'object') return { error: 'config object required' };
        return await this._managerFetch(`/api/spores/${target}/config`, 'PUT', { config: input.config });
      default:
        return { error: `Unknown action: ${action}. Use: health, tokens, logs, restart, update_env, update_config` };
    }
  }

  // ── Phase 1: schedule_wakeup ──────────────────────────────────────
  _wakeupTextTokens(text) {
    const stop = new Set([
      'the', 'and', 'for', 'with', 'from', 'that', 'this', 'when', 'then', 'than',
      'you', 'test-user', 'user', 'agent', 'check', 'wakeup', 'wakeups', 'schedule',
      'set', 'another', 'more', 'one', 'only', 'report', 'notify', 'reply',
      'silent', 'silently', 'done', 'running', 'still', 'offline', 'online',
      'results', 'result', 'share', 'read', 'task', 'after', 'before',
    ]);
    return new Set(
      String(text || '')
        .toLowerCase()
        .replace(/[^a-z0-9_./:-]+/g, ' ')
        .split(/\s+/)
        .map(token => token.trim())
        .filter(token => token.length > 2 && !stop.has(token))
    );
  }

  _wakeupTextSimilarity(left, right) {
    const a = this._wakeupTextTokens(left);
    const b = this._wakeupTextTokens(right);
    if (!a.size || !b.size) return 0;
    let shared = 0;
    for (const token of a) if (b.has(token)) shared++;
    return shared / Math.min(a.size, b.size);
  }

  _findSimilarPendingWakeup(db, sessionKey, prompt, reason, fireAt, nowTs) {
    if (!db || !sessionKey) return null;
    const rows = db.prepare(
      `SELECT id, fire_at, prompt, reason, created
       FROM wakeups
       WHERE session_key=?
         AND fired=0
         AND failed=0
         AND fire_at>=?
         AND fire_at<=?
       ORDER BY created DESC
       LIMIT 30`
    ).all(sessionKey, nowTs - 10000, nowTs + 2 * 3600 * 1000);
    const reasonKey = String(reason || '').trim().toLowerCase();
    for (const row of rows) {
      const rowReason = String(row.reason || '').trim().toLowerCase();
      if (reasonKey && rowReason && reasonKey === rowReason) return row;
      const fireDelta = Math.abs(Number(row.fire_at || 0) - fireAt);
      const created = Number(row.created || 0);
      const similarity = this._wakeupTextSimilarity(prompt, row.prompt);
      if (fireDelta <= 10 * 60 * 1000 && similarity >= 0.4) return row;
      if (created >= nowTs - 3 * 60 * 1000 && similarity >= 0.25) return row;
    }
    return null;
  }

  _scheduleWakeupTool({ delaySeconds, prompt, reason }) {
    const sessions = this._sessions;
    if (!sessions?.db) return { error: 'Session manager not available' };
    const sessionKey = this._ctxSessionKey();
    if (!sessionKey) return { error: 'No active session to wake up' };
    const ctx = this._ctx();
    if (!ctx) return { error: 'No session context — cannot record wakeup' };
    const secs = Math.max(60, Math.min(Number(delaySeconds) || 60, 3600));
    const now = Date.now();
    const fireAt = now + secs * 1000;
    const p = String(prompt || '').trim();
    if (!p) return { error: 'prompt is required' };
    const duplicate = this._findSimilarPendingWakeup(sessions.db, sessionKey, p, reason, fireAt, now);
    if (duplicate) {
      const duplicateDelay = Math.max(0, Math.round((Number(duplicate.fire_at || 0) - now) / 1000));
      this.log.info(`[wakeup] duplicate schedule suppressed id=${duplicate.id} for ${sessionKey}`);
      return {
        ok: true,
        wakeupId: duplicate.id,
        fireAt: Number(duplicate.fire_at || 0),
        delaySeconds: duplicateDelay,
        duplicate: true,
      };
    }
    const info = sessions.db.prepare(
      `INSERT INTO wakeups (session_key, channel_id, channel_name, user_id, user_name, user_role, platform, is_dm, project_context, memory_envelope, fire_at, prompt, reason, created)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      sessionKey,
      ctx.channelId || null, ctx.channelName || null,
      ctx.userId || null, ctx.userName || null,
      ctx.userRole || null,
      ctx.platform || 'web',
      ctx.isDm !== false ? 1 : 0,
      ctx.projectContext ? JSON.stringify(ctx.projectContext) : null,
      ctx.memoryEnvelope ? JSON.stringify(ctx.memoryEnvelope) : null,
      fireAt, p, String(reason || '').slice(0, 200), now,
    );
    if (this._jobQueue?.submitWorkerJob) {
      try {
        const job = this._jobQueue.submitWorkerJob('wakeup.fire', {
          wakeupId: Number(info.lastInsertRowid),
          opts: {
            content: WAKEUP_PROMPT_PREFIX + p,
            channelId: ctx.channelId || 'web:control-panel',
            channelName: ctx.channelName || 'wakeup',
            userId: ctx.userId || 'operator',
            userName: ctx.userName || 'Wakeup',
            userRole: ctx.userRole || null,
            trigger: 'wakeup',
            platform: ctx.platform || 'web',
            isDm: ctx.isDm !== false,
            sessionKey,
            projectContext: ctx.projectContext || null,
            memoryEnvelope: ctx.memoryEnvelope || null,
          },
        }, {
          id: `wakeup-${info.lastInsertRowid}`,
          persistent: true,
          runAt: fireAt,
          lane: 'deferred',
          priority: 65,
          route: 'wakeup',
          sessionKey,
          graph: ctx.memoryEnvelope?.primarySlug || ctx.memoryEnvelope?.writeScopes?.defaultSlug || null,
        });
        const jobId = job?.jobId || null;
        if (jobId) {
          sessions.db.prepare('UPDATE wakeups SET queue_job_id=? WHERE id=?').run(jobId, info.lastInsertRowid);
        }
      } catch (e) {
        this.log.warn(`[wakeup] queue submit failed, legacy sweep will pick it up: ${e.message}`);
      }
    }
    this.log.info(`[wakeup] scheduled id=${info.lastInsertRowid} in ${secs}s for ${sessionKey}`);
    this.broadcastSessionWakeups(sessionKey, {
      channelId: ctx.channelId,
      userId: ctx.userId,
      platform: ctx.platform,
    });
    return { ok: true, wakeupId: info.lastInsertRowid, fireAt, delaySeconds: secs };
  }

  _listWakeupsTool() {
    const sessions = this._sessions;
    if (!sessions?.db) return { error: 'Session manager not available' };
    const key = this._ctxSessionKey();
    if (!key) return { error: 'No active session' };
    const rows = sessions.db.prepare(
      'SELECT id, fire_at, prompt, reason, fired, fired_at, failed, error FROM wakeups WHERE session_key = ? ORDER BY fire_at ASC LIMIT 50'
    ).all(key);
    return { wakeups: rows };
  }

  cancelWakeupById(id, expectedSessionKey = null) {
    const sessions = this._sessions;
    if (!sessions?.db) return { error: 'Session manager not available' };
    const numId = Number(id);
    if (!Number.isFinite(numId)) return { error: 'wakeupId required' };
    const row = sessions.db.prepare('SELECT session_key, channel_id, user_id, platform, fired FROM wakeups WHERE id=?').get(numId);
    if (!row) return { error: 'Wakeup not found' };
    if (expectedSessionKey && row.session_key !== expectedSessionKey) {
      return { error: 'Wakeup belongs to a different session' };
    }
    if (row.fired) {
      this.broadcastSessionWakeups(row.session_key, {
        channelId: row.channel_id,
        userId: row.user_id,
        platform: row.platform,
      });
      return { ok: true, alreadyFired: true, sessionKey: row.session_key };
    }
    sessions.db.prepare('UPDATE wakeups SET fired=1, fired_at=?, error=? WHERE id=?')
      .run(Date.now(), 'cancelled', numId);
    try {
      const jobId = sessions.db.prepare('SELECT queue_job_id FROM wakeups WHERE id=?').get(numId)?.queue_job_id;
      if (jobId && this._jobQueue?.cancelJob) this._jobQueue.cancelJob(jobId, 'wakeup cancelled');
    } catch {}
    this.broadcastSessionWakeups(row.session_key, {
      channelId: row.channel_id,
      userId: row.user_id,
      platform: row.platform,
    });
    return { ok: true, cancelled: numId, sessionKey: row.session_key };
  }

  _cancelWakeupTool({ wakeupId }) {
    const key = this._ctxSessionKey();
    const res = this.cancelWakeupById(wakeupId, key);
    if (res && res.sessionKey) delete res.sessionKey;
    return res;
  }

  // Called by app.js heartbeat. Fires due wakeups by either injecting into a
  // running session or starting a new processMessage turn. Mark fired BEFORE
  // invoking so a long processMessage can't cause double-fire on the next tick.
  async sweepWakeups() {
    const sessions = this._sessions;
    const agent = this._agent;
    if (!sessions?.db || !agent) return;
    const now = Date.now();
    const due = sessions.db.prepare(
      'SELECT * FROM wakeups WHERE fired=0 AND fire_at<=? ORDER BY fire_at ASC LIMIT 20'
    ).all(now);
    for (const row of due) {
      try {
        if (row.queue_job_id && this._jobQueue?.submitWorkerJob) continue;
        const followUp = WAKEUP_PROMPT_PREFIX + row.prompt;
        const opts = {
          content: followUp,
          channelId: row.channel_id || 'web:control-panel',
          channelName: row.channel_name || 'wakeup',
          userId: row.user_id || 'operator',
          userName: row.user_name || 'Wakeup',
          userRole: row.user_role || null,
          trigger: 'wakeup',
          platform: row.platform || 'web',
          isDm: row.is_dm === 1,
          sessionKey: row.session_key,
          projectContext: row.project_context ? JSON.parse(row.project_context) : null,
          memoryEnvelope: row.memory_envelope ? JSON.parse(row.memory_envelope) : null,
        };
        const key = row.session_key;
        if (this._jobQueue?.submitWorkerJob) {
          const job = this._jobQueue.submitWorkerJob('wakeup.fire', {
            wakeupId: row.id,
            opts,
          }, {
            id: `wakeup-${row.id}`,
            persistent: true,
            runAt: now,
            lane: 'deferred',
            priority: 65,
            route: 'wakeup.sweep',
            sessionKey: key,
            graph: opts.memoryEnvelope?.primarySlug || opts.memoryEnvelope?.writeScopes?.defaultSlug || null,
          });
          if (job?.jobId) sessions.db.prepare('UPDATE wakeups SET queue_job_id=? WHERE id=?').run(job.jobId, row.id);
        } else if (agent.activeRuns?.has(key)) {
          sessions.db.prepare('UPDATE wakeups SET fired=1, fired_at=? WHERE id=?').run(now, row.id);
          this.broadcastSessionWakeups(key, { channelId: row.channel_id, userId: row.user_id, platform: row.platform });
          this.log.info(`[wakeup] injecting into running session ${key} (id=${row.id})`);
          agent.interject(key, followUp);
        } else {
          sessions.db.prepare('UPDATE wakeups SET fired=1, fired_at=? WHERE id=?').run(now, row.id);
          this.broadcastSessionWakeups(key, { channelId: row.channel_id, userId: row.user_id, platform: row.platform });
          this.log.info(`[wakeup] firing processMessage for ${key} (id=${row.id}, reason=${row.reason || ''})`);
          this._runWakeupDirect(row.id, opts, sessions.db).catch(e => {
            this.log.warn(`[wakeup] direct wakeup ${row.id} failed: ${e?.message || e}`);
          });
        }
      } catch (e) {
        sessions.db.prepare('UPDATE wakeups SET failed=1, error=? WHERE id=?')
          .run(String(e.message || e).slice(0, 500), row.id);
      }
    }
  }

  _wakeupShouldStayQuiet(opts) {
    const text = String(opts?.content || opts?.prompt || '');
    if (!text) return false;
    return /\b(silent|silently|no noise|do not notify|don't notify|do not reply|don't reply|reply exactly no_reply)\b/i.test(text)
      || /\bonly (?:report|notify|reply)\b/i.test(text)
      || /\b(?:report|notify) [^.]{0,80}\bonly when\b/i.test(text)
      || /\bif (?:still|not|nothing|no|offline|unreachable)[^.]{0,120}\b(?:set|schedule) (?:one more|another)\b/i.test(text);
  }

  _wakeupTextIsNoReply(text) {
    const value = String(text || '').trim();
    return !value || value === 'NO_REPLY' || /\bNO_REPLY\b/.test(value);
  }

  _wakeupResultLooksQuiet(text) {
    const value = String(text || '').trim().toLowerCase();
    if (!value) return true;
    return /\b(still running|not done|not finished|offline|unreachable|no results|not ready|nothing to report|check back|try again|set another|one more wakeup|timer|wait)\b/.test(value)
      || /\b(i'll|i will)\b[^.]{0,80}\b(check|wait|try|schedule|set)\b/.test(value);
  }

  _attachWakeupSessionCallbacks(opts) {
    const platform = String(opts?.platform || '').toLowerCase();
    if (platform !== 'web' && platform !== 'cli') return null;
    if (opts.onTextDelta || opts.onToolUse || opts.onStatus) return null;
    if (this._wakeupShouldStayQuiet(opts)) return null;

    const broadcaster = this._getSessionBroadcaster?.();
    if (typeof broadcaster !== 'function') return null;
    const routeKeys = typeof this._sessionRouteKeys === 'function'
      ? this._sessionRouteKeys(opts)
      : [opts.sessionKey, opts.channelId, opts.channelId ? `channel:${opts.channelId}` : null].filter(Boolean);
    const uniqueKeys = [...new Set(routeKeys.filter(Boolean))];
    if (!uniqueKeys.length) return null;

    const send = (payload) => {
      const msg = opts.channelId && !payload.sessionId ? { ...payload, sessionId: opts.channelId } : payload;
      let delivered = 0;
      for (const key of uniqueKeys) {
        try {
          const count = Number(broadcaster(key, msg) || 0);
          delivered += count;
          if (count > 0) break;
        } catch (e) { this.log.warn(`[wakeup] session delivery failed for ${key}: ${e.message}`); }
      }
      return delivered;
    };

    send({ type: 'chat:start', sessionId: opts.channelId || opts.sessionKey || 'wakeup' });
    opts.onTextDelta = (delta) => send({ type: 'chat:delta', text: delta });
    opts.onThinkingDelta = (delta) => send({ type: 'chat:thinking', text: delta });
    opts.onToolUse = (toolName) => send({ type: 'chat:tool', tool: toolName });
    opts.onStatus = (evt = {}) => {
      const payload = String(evt.type || '').startsWith('code:')
        ? evt
        : { type: 'chat:status', status: evt.type, ...Object.fromEntries(Object.entries(evt).filter(([k]) => k !== 'type')) };
      send(payload);
    };
    return send;
  }

  _attachWakeupCliToolExecutor(opts) {
    const platform = String(opts?.platform || '').toLowerCase();
    if (platform !== 'cli') return;
    if (typeof opts.onToolExecute === 'function') return;
    const sessionId = opts.channelId
      || (typeof opts.sessionKey === 'string' && opts.sessionKey.startsWith('channel:')
        ? opts.sessionKey.slice('channel:'.length)
        : null);
    if (!sessionId) return;
    opts.onToolExecute = async (toolName, toolInput, toolId) => {
      const forceServer = !!this.isCliServerTool?.(toolName)
        || !!this.isServerUploadViewImage?.(toolName, toolInput);
      const advertised = Array.isArray(opts.projectContext?.localTools) ? opts.projectContext.localTools : [];
      const requiresCliExecutor = !!this.isCliLocalTool?.(toolName) || advertised.includes(toolName);
      if (forceServer || !requiresCliExecutor) return null;
      const bridge = this._getCliToolBridge?.();
      if (!bridge) {
        return {
          error: `The ${toolName} tool runs on the user's machine and their Persona Code client is not connected for this wakeup turn.`,
          blocked: true,
          tool: toolName,
          cliLocalOnly: true,
        };
      }
      return bridge(sessionId, toolName, toolInput, toolId, { wakeup: true });
    };
  }

  async _deliverWakeupDirectResult(opts, result) {
    const text = result?.text;
    if (this._wakeupTextIsNoReply(text)) return;
    const quiet = this._wakeupShouldStayQuiet(opts);
    if (quiet && this._wakeupResultLooksQuiet(text)) return;
    const platform = String(opts?.platform || '').toLowerCase();
    if (platform === 'web' || platform === 'cli') {
      const broadcaster = this._getSessionBroadcaster?.();
      if (typeof broadcaster !== 'function') return;
      const sessionKey = opts.sessionKey
        || (opts.channelId && String(opts.channelId).startsWith('cli:') ? `channel:${opts.channelId}` : null)
        || (opts.userId ? `dm:${opts.userId}` : null);
      if (!sessionKey) return;
      const rawKeyStr = String(sessionKey);
      let derivedSessionId = null;
      if (rawKeyStr.startsWith('channel:')) {
        derivedSessionId = rawKeyStr.slice('channel:'.length);
      } else if (/^(?:(?:shared|private):)?webchat:[^:]+:(.+)$/i.test(rawKeyStr)) {
        derivedSessionId = `web:chat:${rawKeyStr.replace(/^(?:(?:shared|private):)?webchat:[^:]+:/i, '')}`;
      } else if (/^(?:(?:shared|private):)?dm:/i.test(rawKeyStr)) {
        derivedSessionId = 'web:control-panel';
      }
      const sessionId = opts.channelId || derivedSessionId || 'web:control-panel';
      for (const msg of [
        { type: 'chat:start', sessionId },
        { type: 'chat:delta', sessionId, text },
        { type: 'chat:done', sessionId, text },
      ]) {
        try { broadcaster(sessionKey, msg); } catch (e) { this.log.warn(`[wakeup] web/cli result delivery failed: ${e.message}`); }
      }
      return;
    }
    if (!platform) return;
    const gateway = this.platformManager?.getGateway?.(platform);
    if (!gateway?.sendMessage || !opts.channelId) return;
    try {
      await gateway.sendMessage(opts.channelId, text, null, { trigger: 'wakeup', notify: true });
    } catch (e) {
      this.log.warn(`[wakeup] ${platform} result delivery failed: ${e.message}`);
    }
  }

  async _runWakeupDirect(wakeupId, opts, db) {
    const sessionSender = this._attachWakeupSessionCallbacks(opts);
    this._attachWakeupCliToolExecutor(opts);
    try {
      const result = await this._agent.processMessage(opts);
      if (sessionSender) {
        sessionSender({
          type: 'chat:done',
          text: result?.text || '',
          usage: result?.usage,
          iterations: result?.iterations,
          toolUsage: result?.toolUsage,
        });
      } else {
        await this._deliverWakeupDirectResult(opts, result);
      }
      return result;
    } catch (e) {
      if (wakeupId && db) {
        db.prepare('UPDATE wakeups SET failed=1, error=? WHERE id=?')
          .run(String(e.message || e).slice(0, 500), wakeupId);
      }
      if (sessionSender) {
        sessionSender({ type: 'chat:error', error: e?.message || String(e) });
        sessionSender({ type: 'chat:done', text: '' });
      }
      throw e;
    }
  }

  // ── Phase 2: persistent task list ─────────────────────────────────
  _tasklistCreateTool({ subject, title, description, blockedBy, priority, id }) {
    const sessions = this._sessions;
    if (!sessions?.db) return { error: 'Session manager not available' };
    const subj = String(subject || title || '').trim();
    if (!subj) return { error: 'subject or title required' };
    const ctx = this._ctx() || {};
    const slug = (id || crypto.randomUUID()).toString().slice(0, 64);
    const now = Date.now();
    try {
      sessions.db.prepare(
        `INSERT INTO tasks (id, subject, description, status, owner, blocked_by, channel_id, session_key, user_id, priority, created, updated)
         VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        slug, subj, String(description || ''), 'agent',
        JSON.stringify(Array.isArray(blockedBy) ? blockedBy : []),
        ctx.channelId || null, this._ctxSessionKey() || null, ctx.userId || null,
        Number.isFinite(priority) ? priority : 3,
        now, now,
      );
    } catch (e) {
      return { error: `Failed to create: ${e.message}` };
    }
    // Route so clients (Spore Code in particular) can render a live task-list
    // side panel without leaking project task rows into other sessions.
    try {
      this._broadcastSessionEvent({
        sessionKey: this._ctxSessionKey() || null,
        channelId: ctx.channelId || null,
        platform: ctx.platform || null,
        userId: ctx.userId || null,
      }, {
        type: 'task:create',
        id: slug,
        subject: subj,
        description: String(description || '').slice(0, 500),
        status: 'pending',
        priority: Number.isFinite(priority) ? priority : 3,
        blockedBy: Array.isArray(blockedBy) ? blockedBy : [],
        sessionKey: this._ctxSessionKey() || null,
        channelId: ctx.channelId || null,
      }, { logPrefix: 'tasklist:create' });
    } catch (e) { this.log.warn('[tools] broadcast failed: ' + e.message); }
    return { ok: true, id: slug };
  }

  _tasklistProgressTool({ id, status, result, note, reason, evidence, blockedBy, priority }) {
    const sessions = this._sessions;
    if (!sessions?.db) return { error: 'Session manager not available' };
    if (!id) return { error: 'id required' };
    const row = sessions.db.prepare('SELECT * FROM tasks WHERE id=?').get(id);
    if (!row) return { error: `Task not found: ${id}` };
    const fields = [];
    const values = [];
    const now = Date.now();
    const reasonText = reason ? `reason=${String(reason).slice(0, 240)}` : '';
    const evidenceText = evidence ? `evidence=${String(evidence).slice(0, 2000)}` : '';
    const statusMeta = [reasonText, evidenceText].filter(Boolean).join('\n');
    if (statusMeta) {
      if (result == null && ['blocked', 'error'].includes(String(status || row.status))) {
        result = statusMeta;
      } else if (result != null && ['blocked', 'error'].includes(String(status || row.status))) {
        result = `${String(result)}\n${statusMeta}`;
      }
      note = [note, statusMeta].filter(Boolean).join('\n');
    }
    if (status) { fields.push('status=?'); values.push(status); if (['done', 'cancelled', 'error'].includes(status)) { fields.push('completed=?'); values.push(now); } }
    if (result != null) { fields.push('result=?'); values.push(String(result).slice(0, 8000)); }
    if (Array.isArray(blockedBy)) { fields.push('blocked_by=?'); values.push(JSON.stringify(blockedBy)); }
    if (Number.isFinite(priority)) { fields.push('priority=?'); values.push(priority); }
    fields.push('updated=?'); values.push(now);
    values.push(id);
    sessions.db.prepare(`UPDATE tasks SET ${fields.join(', ')} WHERE id=?`).run(...values);
    if (note) {
      sessions.db.prepare('INSERT INTO task_comments (task_id, author, body, created) VALUES (?, ?, ?, ?)')
        .run(id, 'agent', String(note).slice(0, 4000), now);
    }
    // Broadcast a task:update frame. Payload mirrors the task:create
    // shape so the client can update its row in place. sessionKey
    // carried from the task row (not ctx) since task_progress can be
    // called for tasks created in a different context.
    try {
      this._broadcastSessionEvent({
        sessionKey: row.session_key || this._ctxSessionKey() || null,
        channelId: row.channel_id || null,
        platform: (row.session_key || '').includes(':cli:') ? 'cli' : (this._ctx()?.platform || null),
        userId: row.user_id || null,
      }, {
        type: 'task:update',
        id,
        subject: row.subject,
        status: status || row.status,
        note: note ? String(note).slice(0, 500) : undefined,
        result: (result != null) ? String(result).slice(0, 500) : undefined,
        reason: reason ? String(reason).slice(0, 240) : undefined,
        evidence: evidence ? String(evidence).slice(0, 500) : undefined,
        priority: Number.isFinite(priority) ? priority : row.priority,
        sessionKey: row.session_key || this._ctxSessionKey() || null,
        channelId: row.channel_id || null,
      }, { logPrefix: 'tasklist:update' });
    } catch (e) { this.log.warn('[tools] broadcast failed: ' + e.message); }
    // Cascade: if status flipped to done, unblock dependents whose remaining
    // blockers are all done. Cheap even on large task tables — we filter by
    // LIKE on the json column then re-check each candidate in JS.
    if (status === 'done') {
      const candidates = sessions.db.prepare(
        "SELECT id, blocked_by FROM tasks WHERE status='blocked' AND blocked_by LIKE ?"
      ).all(`%"${id}"%`);
      for (const cand of candidates) {
        try {
          const deps = JSON.parse(cand.blocked_by || '[]');
          if (!deps.length) continue;
          const q = sessions.db.prepare(`SELECT id, status FROM tasks WHERE id IN (${deps.map(() => '?').join(',')})`).all(...deps);
          if (q.every(r => r.status === 'done')) {
            sessions.db.prepare("UPDATE tasks SET status='pending', updated=? WHERE id=?").run(now, cand.id);
          }
        } catch (e) { this.log.warn('[tools] JSON.parse failed: ' + e.message); }
      }
    }
    return { ok: true };
  }

  _tasklistListTool({ status, sessionScope = 'session', limit = 50 } = {}) {
    const sessions = this._sessions;
    if (!sessions?.db) return { error: 'Session manager not available' };
    const clauses = [];
    const values = [];
    if (status) { clauses.push('status=?'); values.push(status); }
    else { clauses.push("status NOT IN ('done','cancelled')"); }
    if (sessionScope === 'session' && this._ctxSessionKey()) {
      clauses.push('session_key=?'); values.push(this._ctxSessionKey());
    } else if (sessionScope === 'owned') {
      const ctx = this._ctx() || {};
      if (ctx.userId) { clauses.push('user_id=?'); values.push(ctx.userId); }
    }
    const sql = `SELECT id, subject, status, owner, blocked_by, priority, created, updated, completed FROM tasks WHERE ${clauses.join(' AND ')} ORDER BY priority ASC, created ASC LIMIT ?`;
    values.push(Math.max(1, Math.min(limit, 500)));
    const rows = sessions.db.prepare(sql).all(...values);
    // Compute blocked flag per row
    for (const r of rows) {
      try {
        const deps = JSON.parse(r.blocked_by || '[]');
        if (deps.length) {
          const placeholders = deps.map(() => '?').join(',');
          const others = sessions.db.prepare(`SELECT status FROM tasks WHERE id IN (${placeholders})`).all(...deps);
          r.blocked = others.some(o => o.status !== 'done');
        } else {
          r.blocked = false;
        }
      } catch { r.blocked = false; }
    }
    return { tasks: rows, count: rows.length };
  }

  _tasklistGetTool({ id }) {
    const sessions = this._sessions;
    if (!sessions?.db) return { error: 'Session manager not available' };
    if (!id) return { error: 'id required' };
    const row = sessions.db.prepare('SELECT * FROM tasks WHERE id=?').get(id);
    if (!row) return { error: `Task not found: ${id}` };
    const comments = sessions.db.prepare('SELECT author, body, created FROM task_comments WHERE task_id=? ORDER BY created ASC').all(id);
    try { row.blocked_by = JSON.parse(row.blocked_by || '[]'); } catch { row.blocked_by = []; }
    return { task: row, comments };
  }

  // ── Phase 3: log_watch ────────────────────────────────────────────
  async _logWatchTool({ path: logPath, match, tag, maxMatches, idleKillMs, timeoutMs }) {
    if (!this._ctxSessionKey()) return { error: 'No active session' };
    if (!logPath || !match) return { error: 'path and match required' };
    if (!this._activeLogWatches) this._activeLogWatches = new Map();
    const watchId = `lw_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const sessionKey = this._ctxSessionKey();
    const opts = {
      maxMatches: Math.max(1, Math.min(Number(maxMatches) || 200, 5000)),
      idleKillMs: Math.max(10_000, Math.min(Number(idleKillMs) || 300_000, 24 * 3600 * 1000)),
      timeoutMs: Math.max(30_000, Math.min(Number(timeoutMs) || 3_600_000, 24 * 3600 * 1000)),
    };
    if (logPath.startsWith('ssh://')) {
      return { error: 'Remote (ssh://) log_watch is not implemented yet. For remote tails, pair remote_exec (with tmux_session) + remote_tail.' };
    }
    const cmd = `tail -n 0 -F -- ${_shellEscape(logPath)} | grep -E --line-buffered -- ${_shellEscape(match)}`;
    const child = spawn('sh', ['-c', cmd], { stdio: ['ignore', 'pipe', 'pipe'] });
    const entry = {
      child, path: logPath, match, tag: String(tag || '').slice(0, 40),
      sessionKey, startedAt: Date.now(), matchCount: 0, lastMatchAt: null,
      pendingBatch: [], batchTimer: null,
      idleTimer: null, hardTimer: null, alive: true,
      maxMatches: opts.maxMatches, idleKillMs: opts.idleKillMs,
    };
    this._activeLogWatches.set(watchId, entry);
    const flushBatch = () => {
      if (!entry.pendingBatch.length) return;
      const lines = entry.pendingBatch;
      entry.pendingBatch = [];
      entry.batchTimer = null;
      const tagStr = entry.tag || entry.path;
      const body = lines.slice(0, 30).map(l => String(l).slice(0, 400)).join('\n');
      const extra = lines.length > 30 ? `\n…(+${lines.length - 30} more)` : '';
      const msg = `[log_watch ${tagStr}] ${lines.length} line(s):\n${body}${extra}`;
      try { this._agent?.interject?.(sessionKey, msg); } catch (e) { this.log.warn('[tools] this failed: ' + e.message); }
    };
    const resetIdleTimer = () => {
      if (entry.idleTimer) clearTimeout(entry.idleTimer);
      entry.idleTimer = setTimeout(() => this.stopLogWatch(watchId, 'idle'), entry.idleKillMs);
    };
    resetIdleTimer();
    entry.hardTimer = setTimeout(() => this.stopLogWatch(watchId, 'timeout'), opts.timeoutMs);
    let buf = '';
    child.stdout.on('data', (data) => {
      buf += data.toString();
      const parts = buf.split('\n');
      buf = parts.pop() || '';
      for (const line of parts) {
        if (!line) continue;
        entry.matchCount++;
        entry.lastMatchAt = Date.now();
        entry.pendingBatch.push(line);
        if (!entry.batchTimer) entry.batchTimer = setTimeout(flushBatch, 200);
        if (entry.matchCount >= entry.maxMatches) {
          this.stopLogWatch(watchId, 'max-matches');
          return;
        }
      }
      resetIdleTimer();
    });
    child.stderr.on('data', (d) => this.log.debug(`[log_watch ${watchId}] stderr: ${d.toString().slice(0, 200)}`));
    child.on('exit', (code) => {
      entry.alive = false;
      flushBatch();
      if (entry.idleTimer) clearTimeout(entry.idleTimer);
      if (entry.hardTimer) clearTimeout(entry.hardTimer);
      try { this._agent?.interject?.(sessionKey, `[log_watch ${entry.tag || entry.path}] watch ended (exit ${code}, matches=${entry.matchCount}).`); } catch (e) { this.log.warn('[tools] ended failed: ' + e.message); }
      this._activeLogWatches.delete(watchId);
    });
    this.log.info(`[log_watch] started id=${watchId} path=${logPath} match=${match}`);
    return { ok: true, watchId, path: logPath, match };
  }

  _logWatchListTool() {
    if (!this._activeLogWatches) return { watches: [] };
    const out = [];
    for (const [id, e] of this._activeLogWatches) {
      if (e.sessionKey !== this._ctxSessionKey()) continue;
      out.push({
        watchId: id, path: e.path, match: e.match, tag: e.tag,
        startedAt: e.startedAt, matchCount: e.matchCount, lastMatchAt: e.lastMatchAt,
        alive: e.alive,
      });
    }
    return { watches: out };
  }

  _logWatchStopTool({ watchId }) {
    if (!this._activeLogWatches?.has(watchId)) return { error: 'Unknown watchId' };
    this.stopLogWatch(watchId, 'stopped-by-tool');
    return { ok: true };
  }

  stopLogWatch(watchId, reason = 'stopped') {
    const entry = this._activeLogWatches?.get(watchId);
    if (!entry) return;
    entry.alive = false;
    try { entry.child.kill('SIGTERM'); } catch (e) { this.log.warn('[tools] entry.child.kill failed: ' + e.message); }
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    if (entry.hardTimer) clearTimeout(entry.hardTimer);
    this.log.info(`[log_watch] stop id=${watchId} reason=${reason} matches=${entry.matchCount}`);
    // Let the 'exit' handler do final cleanup; just nudge removal in case it hangs
    setTimeout(() => { if (this._activeLogWatches?.get(watchId) === entry) this._activeLogWatches.delete(watchId); }, 2000);
  }

  killSessionLogWatches(sessionKey) {
    if (!this._activeLogWatches) return;
    for (const [id, e] of this._activeLogWatches) {
      if (e.sessionKey === sessionKey) this.stopLogWatch(id, 'session-ended');
    }
  }

  // ── Phase 4: ask_user ─────────────────────────────────────────────
  _normalizeAskUserMode(input = {}, options = []) {
    const raw = String(input.type || input.mode || input.responseType || '').trim().toLowerCase();
    if (['multi', 'multiple', 'multiple-choice', 'multi-select', 'checkbox'].includes(raw)) return 'multi';
    if (['open', 'open-ended', 'text', 'free-text', 'freeform', 'free-form'].includes(raw)) return 'open';
    if (['single', 'select', 'selection', 'choice', 'one', 'one-of', 'radio'].includes(raw)) return 'single';
    return options.length > 0 ? 'single' : 'open';
  }

  _normalizeAskUserOptions(options = []) {
    if (!Array.isArray(options)) return [];
    const out = [];
    const seen = new Set();
    for (const opt of options) {
      const label = String(opt?.label || '').trim();
      if (!label || seen.has(label)) continue;
      seen.add(label);
      const description = String(opt?.description || '').trim();
      out.push(description ? { label, description } : { label });
    }
    return out;
  }

  _formatAskUserResult(entry, answer) {
    const mode = entry.mode || 'single';
    if (mode === 'multi') {
      const answers = Array.isArray(answer) ? answer : [];
      return { type: mode, answer: answers.join(', '), answers };
    }
    return { type: mode, answer: String(answer || '') };
  }

  async _askUserTool(input = {}) {
    const { question, timeoutMs } = input;
    const sessionKey = this._ctxSessionKey();
    if (!sessionKey) return { error: 'No active session' };
    const ctx = this._ctx();
    // Both web and Spore Code have the picker modal wired:
    //   - web:        gateway broadcasts ask_user frames to the panel
    //   - spore-code:  internal/app/update.go listens for ask_user WS
    //                 frames, openStructuredQuestion shows the modal,
    //                 finishQuestions sends ask_user_answer back.
    // The platform gate that used to refuse cli was a stale relic from
    // before the CLI gained the modal handler. Discord/Telegram and any
    // OTHER non-modal-capable platform still get the prose fallback.
    const ALLOWED_PLATFORMS = new Set(['web', 'cli']);
    if (ctx.platform && !ALLOWED_PLATFORMS.has(ctx.platform)) {
      return {
        error: `ask_user is not available on ${ctx.platform} (no modal UI). Ask the question in your reply text and wait for the user's free-form answer.`,
        platform: ctx.platform,
      };
    }
    const normalizedQuestion = String(question || '').trim();
    const options = this._normalizeAskUserOptions(input.options);
    const mode = this._normalizeAskUserMode(input, options);
    if (!normalizedQuestion) {
      return { error: 'question required' };
    }
    if (!['single', 'multi', 'open'].includes(mode)) {
      return { error: 'ask_user type must be single, multi, or open' };
    }
    if ((mode === 'single' || mode === 'multi') && (options.length < 2 || options.length > 5)) {
      return { error: `${mode} ask_user requires 2-5 options` };
    }
    if (mode === 'open' && input.options && options.length > 0) {
      return { error: 'open ask_user should omit options' };
    }
    const broadcaster = this._getSessionBroadcaster();
    if (typeof broadcaster !== 'function') {
      return {
        error: 'ask_user could not be delivered: no web/Spore Code question broadcaster is available. Ask the question in normal reply text instead.',
        question: normalizedQuestion,
        type: mode,
        options,
      };
    }
    if (!this._pendingQuestions) this._pendingQuestions = new Map();
    const qid = `q_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const timeout = Math.max(30_000, Math.min(Number(timeoutMs) || 300_000, 3_600_000));
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this._pendingQuestions?.has(qid)) {
          this._pendingQuestions.delete(qid);
          resolve({ timedOut: true, question: normalizedQuestion, type: mode });
        }
      }, timeout);
      this._pendingQuestions.set(qid, {
        resolve,
        sessionKey,
        channelId: ctx.channelId,
        timer,
        mode,
        options,
        question: normalizedQuestion,
        createdAt: Date.now(),
      });
      try {
        const delivered = broadcaster(sessionKey, {
          type: 'ask_user',
          qid,
          question: normalizedQuestion,
          mode,
          options,
          multi: mode === 'multi',
          sessionKey,
          channelId: ctx.channelId || null,
        });
        const deliveredCount = Number(delivered);
        if (Number.isFinite(deliveredCount) && deliveredCount <= 0) {
          clearTimeout(timer);
          this._pendingQuestions.delete(qid);
          resolve({
            error: 'ask_user could not be delivered: no connected web/Spore Code client is registered for this session. Ask the question in normal reply text instead.',
            question: normalizedQuestion,
            type: mode,
            options,
          });
        }
      } catch (e) {
        clearTimeout(timer);
        this._pendingQuestions.delete(qid);
        this.log.warn(`[ask_user] broadcast failed: ${e.message}`);
        resolve({
          error: `ask_user could not be delivered: ${e.message}`,
          question: normalizedQuestion,
          type: mode,
          options,
        });
      }
    });
  }

  _normalizeAskUserAnswer(value) {
    return String(value || '')
      .trim()
      .toLowerCase()
      .replace(/[.,;:!?]+$/g, '')
      .replace(/\s+/g, ' ');
  }

  _matchAskUserOption(options = [], answer) {
    const raw = String(answer || '').trim();
    const norm = this._normalizeAskUserAnswer(raw);
    if (!norm) return null;

    const numeric = norm.match(/^#?(\d+)$/);
    if (numeric) {
      const idx = Number(numeric[1]) - 1;
      if (idx >= 0 && idx < options.length) return options[idx].label;
    }

    const normalized = options.map((opt, index) => ({
      index,
      label: String(opt?.label || ''),
      labelNorm: this._normalizeAskUserAnswer(opt?.label),
      descNorm: this._normalizeAskUserAnswer(opt?.description),
    }));

    const exact = normalized.find(o => o.labelNorm === norm);
    if (exact) return exact.label;

    const starts = normalized.filter(o => o.labelNorm.startsWith(norm));
    if (starts.length === 1 && norm.length >= 2) return starts[0].label;

    const contained = normalized.filter(o => (
      norm.length >= 4
      && (o.labelNorm.includes(norm) || o.descNorm.includes(norm))
    ));
    if (contained.length === 1) return contained[0].label;

    if (['yes', 'y', 'ok', 'okay', 'confirm', 'proceed'].includes(norm)) {
      const yes = normalized.find(o => /^(yes|ok|okay|confirm|proceed|approve|allow)\b/.test(o.labelNorm));
      if (yes) return yes.label;
    }
    if (['no', 'n', 'cancel', 'stop'].includes(norm)) {
      const no = normalized.find(o => /^(no|cancel|stop|reject|deny)\b/.test(o.labelNorm));
      if (no) return no.label;
    }

    return null;
  }

  _matchAskUserOptions(options = [], answer) {
    const raw = String(answer || '').trim();
    const norm = this._normalizeAskUserAnswer(raw);
    if (!norm) return null;
    if (['all', 'everything', 'all options'].includes(norm)) {
      return options.map(o => o.label);
    }

    const numericList = norm.match(/^(?:#?\d+\s*(?:,|;|\/|&|\+|\band\b)\s*)+#?\d+$/);
    const tokens = numericList
      ? norm.split(/(?:,|;|\/|&|\+|\band\b)/i)
      : raw.split(/\s*(?:,|;|\n|\r|\band\b)\s*/i);
    const labels = [];
    const seen = new Set();
    for (const token of tokens) {
      const matched = this._matchAskUserOption(options, token);
      if (matched && !seen.has(matched)) {
        seen.add(matched);
        labels.push(matched);
      }
    }
    if (labels.length > 0) return labels;

    const direct = this._matchAskUserOption(options, raw);
    return direct ? [direct] : null;
  }

  getPendingAskUser(qid) {
    const entry = this._pendingQuestions?.get(qid);
    if (!entry) return null;
    return {
      qid,
      sessionKey: entry.sessionKey,
      channelId: entry.channelId,
      question: entry.question,
      mode: entry.mode || 'single',
      options: entry.options,
      createdAt: entry.createdAt,
    };
  }

  _answerPendingAskUser(qid, answer, expectedSessionKey = null) {
    const entry = this._pendingQuestions?.get(qid);
    if (!entry) return null;
    if (expectedSessionKey && entry.sessionKey !== expectedSessionKey) return null;
    const mode = entry.mode || 'single';
    let normalizedAnswer = null;
    if (mode === 'open') {
      const text = String(answer || '').trim();
      if (!text) return null;
      normalizedAnswer = text;
    } else if (mode === 'multi') {
      normalizedAnswer = this._matchAskUserOptions(entry.options, answer);
      if (!normalizedAnswer || normalizedAnswer.length === 0) return null;
    } else {
      normalizedAnswer = this._matchAskUserOption(entry.options, answer);
      if (!normalizedAnswer) return null;
    }
    clearTimeout(entry.timer);
    this._pendingQuestions.delete(qid);
    const result = this._formatAskUserResult(entry, normalizedAnswer);
    entry.resolve(result);
    return result;
  }

  answerAskUser(qid, answer, expectedSessionKey = null) {
    return !!this._answerPendingAskUser(qid, answer, expectedSessionKey);
  }

  answerAskUserForSession(sessionKey, answer) {
    if (!this._pendingQuestions || !sessionKey) return { ok: false, pending: false };
    const entries = [...this._pendingQuestions.entries()]
      .filter(([, entry]) => entry.sessionKey === sessionKey)
      .sort((a, b) => (a[1].createdAt || 0) - (b[1].createdAt || 0));
    if (!entries.length) return { ok: false, pending: false };
    const [qid, entry] = entries[0];
    const result = this._answerPendingAskUser(qid, answer);
    if (!result) {
      return {
        ok: false,
        pending: true,
        qid,
        question: entry.question,
        mode: entry.mode || 'single',
        options: entry.options,
      };
    }
    return {
      ok: true,
      pending: true,
      qid,
      answer: result.answer,
      answers: result.answers,
      mode: result.type,
      question: entry.question,
    };
  }

  cancelSessionAskUser(sessionKey) {
    if (!this._pendingQuestions) return [];
    const cancelled = [];
    for (const [qid, entry] of this._pendingQuestions) {
      if (entry.sessionKey === sessionKey) {
        clearTimeout(entry.timer);
        this._pendingQuestions.delete(qid);
        const info = { qid, question: entry.question, mode: entry.mode || 'single', options: entry.options, createdAt: entry.createdAt };
        cancelled.push(info);
        try {
          const broadcaster = this._getSessionBroadcaster();
          if (typeof broadcaster === 'function') {
            broadcaster(sessionKey, { type: 'ask_user_cancelled', qid, question: entry.question });
          }
        } catch (e) { this.log.warn('[ask_user] cancel broadcast failed: ' + e.message); }
        entry.resolve({ timedOut: true, cancelled: true, question: entry.question });
      }
    }
    return cancelled;
  }

  listPendingQuestions(sessionKey) {
    if (!this._pendingQuestions) return [];
    const out = [];
    for (const [qid, entry] of this._pendingQuestions) {
      if (entry.sessionKey === sessionKey) {
        out.push({ qid, question: entry.question, mode: entry.mode || 'single', options: entry.options, createdAt: entry.createdAt });
      }
    }
    return out;
  }

  // ── Phase 5: plan-mode proposal queue ─────────────────────────────
  _queuePlanProposal(sessionKey, toolName, input) {
    const sessions = this._sessions;
    if (!sessions?.db) {
      return { error: 'Plan mode requires session DB; cannot queue proposal.' };
    }
    const summary = this._planModeSummary(toolName, input);
    const seq = sessions.db.prepare(
      'SELECT COALESCE(MAX(sequence), 0) + 1 AS n FROM plan_proposals WHERE session_key=?'
    ).get(sessionKey).n;
    const info = sessions.db.prepare(
      `INSERT INTO plan_proposals (session_key, sequence, tool, input, summary, created) VALUES (?, ?, ?, ?, ?, ?)`
    ).run(sessionKey, seq, toolName, JSON.stringify(input || {}), summary, Date.now());
    try {
      if (typeof this._wsBroadcast === 'function') {
        this._wsBroadcast(sessionKey, { type: 'plan_proposal', proposalId: info.lastInsertRowid, tool: toolName, summary, sequence: seq });
      }
    } catch (e) { this.log.warn('[tools] _wsBroadcast failed: ' + e.message); }
    return {
      queued: true,
      planMode: true,
      proposalId: info.lastInsertRowid,
      sequence: seq,
      summary,
      note: 'Execution deferred — awaiting operator approval.',
    };
  }

  _planModeSummary(tool, input) {
    try {
      switch (tool) {
        case 'graph_delete': return `Delete ${input?.nodeId ? 'node ' + input.nodeId : input?.aspectId ? 'aspect ' + input.aspectId : input?.attributeId ? 'attribute ' + input.attributeId : 'entity'}`;
        case 'graph_update': return `Update/create node ${input?.nodeId || input?.label || '?'}`;
        case 'exec': return `Shell: ${String(input?.command || '').slice(0, 120)}`;
        case 'remote_exec': return `Remote shell (${input?.host || 'primary'}): ${String(input?.command || '').slice(0, 100)}`;
        case 'write_file': return `Write ${input?.path || '?'}`;
        case 'edit_file': return `Edit ${input?.path || '?'}`;
        case 'email_send': return `Email to ${input?.to || '?'}: ${String(input?.subject || '').slice(0, 60)}`;
        case 'message_send': return `Message to ${input?.target || '?'}`;
        case 'web_serve': return `web_serve ${input?.action || 'start'} ${input?.name || ''}`;
        case 'env_manage': return `env ${input?.action || '?'} ${input?.key || ''}`;
        default: return `${tool}(${JSON.stringify(input || {}).slice(0, 80)})`;
      }
    } catch { return tool; }
  }

  async applyPlanProposals(sessionKey) {
    const sessions = this._sessions;
    if (!sessions?.db) return { error: 'No session DB' };
    const rows = sessions.db.prepare(
      "SELECT * FROM plan_proposals WHERE session_key=? AND status='pending' ORDER BY sequence ASC"
    ).all(sessionKey);
    const results = [];
    const ctx = this._sessionContexts?.get(sessionKey) || { sessionKey };
    for (const row of rows) {
      let input;
      try { input = JSON.parse(row.input); } catch { input = {}; }
      try {
        // Run inside the session's async context so any nested tool call
        // (e.g. graph_update's dependencies) sees the right sessionKey.
        const result = await _execContext.run(ctx, () => this._executeToolDirect(row.tool, input));
        const ok = !(result && result.error);
        sessions.db.prepare(
          'UPDATE plan_proposals SET status=?, result=?, applied_at=? WHERE id=?'
        ).run(ok ? 'applied' : 'failed', JSON.stringify(result || {}).slice(0, 8000), Date.now(), row.id);
        results.push({ proposalId: row.id, tool: row.tool, ok, summary: row.summary });
        if (!ok) break; // stop the batch on first failure
      } catch (e) {
        sessions.db.prepare('UPDATE plan_proposals SET status=?, error=?, applied_at=? WHERE id=?')
          .run('failed', String(e.message || e).slice(0, 500), Date.now(), row.id);
        results.push({ proposalId: row.id, tool: row.tool, ok: false, error: e.message });
        break;
      }
    }
    try {
      if (typeof this._wsBroadcast === 'function') {
        this._wsBroadcast(sessionKey, { type: 'plan_applied', results });
      }
    } catch (e) { this.log.warn('[tools] _wsBroadcast failed: ' + e.message); }
    return { ok: true, applied: results.length, results };
  }

  rejectPlanProposals(sessionKey) {
    const sessions = this._sessions;
    if (!sessions?.db) return { error: 'No session DB' };
    const now = Date.now();
    const info = sessions.db.prepare(
      "UPDATE plan_proposals SET status='rejected', applied_at=? WHERE session_key=? AND status='pending'"
    ).run(now, sessionKey);
    try {
      if (typeof this._wsBroadcast === 'function') {
        this._wsBroadcast(sessionKey, { type: 'plan_rejected', count: info.changes });
      }
    } catch (e) { this.log.warn('[tools] _wsBroadcast failed: ' + e.message); }
    return { ok: true, rejected: info.changes };
  }

  listPendingProposals(sessionKey) {
    const sessions = this._sessions;
    if (!sessions?.db) return [];
    return sessions.db.prepare(
      "SELECT id, sequence, tool, summary, created FROM plan_proposals WHERE session_key=? AND status='pending' ORDER BY sequence ASC"
    ).all(sessionKey);
  }
}

function _shellEscape(s) {
  // Single-quote with embedded '\'' escape — safe for use inside bash -c "…"
  // after double-quotes have already opened the outer string.
  return "'" + String(s).replace(/'/g, `'\\''`) + "'";
}

module.exports = { ToolSystem, MUTATING_TOOLS };
