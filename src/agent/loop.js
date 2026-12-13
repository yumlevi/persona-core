/**
 * agent.js — Agent Loop
 * 
 * The core agentic loop:
 *   message in → build context from graph → call Claude → handle tool calls → respond
 * 
 * Supports streaming responses back to Discord.
 * Handles multi-turn tool use conversations within a single request.
 */

const { MultiProvider, detectBackend } = require('../providers');
const graphEvents = require('../graph/events');
const { truncateToolResultText, messageRowId, attachMessageRowId } = require('./sessions');
const { reviewFollowups, reviewIntentOnly } = require('./followup-guard');
const { isConcurrencySafe } = require('./concurrency-safe');
const verifyNudge = require('./verify-nudge');
const harness = require('./harness-profile');
const triforce = require('./triforce-harness');
const ultra = require('./ultra');
const cacheMonitor = require('./cache-monitor');
const untrustedGuard = require('./untrusted-guard');
const { effortDefaults, parseEffortCommand, getSessionEffort, setSessionEffort } = require('./effort');
const {
  normalizeProfile,
  getSessionProfile,
  configForProfile,
  resolveProfileModelRouting,
  mergeModelRoutingOverrides,
  CHATGPT_SUB_TIERS,
  CHATGPT_SUB_UNAVAILABLE_MESSAGE,
  getChatgptSubUser,
  isChatgptSubSessionKey,
  isReservedChatgptSubModel,
  withoutSubscriptionModels,
  firstNonSubscriptionModel,
  noNonSubscriptionModelError,
  resolveSubscriptionGate,
  authorizeSubscriptionModel,
} = require('../providers/profiles');
const { resolveDefaultMemoryEnvelope, mergeMemoryEnvelope } = require('../graph/scopes');
const { WorkflowManager } = require('./workflows');
const { PlannerAdvisor } = require('./planner-advisor');

// ── Budget-scaling constants ─────────────────────────────────────────
// All message-budget fractions are expressed against the active model's
// contextWindow. Documented here so changes are explicit and reviewable
// instead of buried in expressions inside the loop body.
//
// Compaction-trigger thresholds:
const CTX_HARD_CEILING_FRACTION   = 0.85;  // compact when systemTokens+msgTokens crosses this
const CTX_HARD_CEILING_FALLBACK   = 0.75;  // when neither modelLimits.compactAt nor 0.85 ceiling is set
const CTX_SOFT_BUDGET_CASUAL      = 0.05;  // casual chat in-loop trigger — 5% of window
const CTX_SOFT_BUDGET_COMPLEX     = 0.20;  // complex/coding in-loop trigger — 20% of window
// Pressure warnings (caution / urgent) along the way to compaction:
const CTX_PRESSURE_CAUTION        = 0.70;  // warn at 70% of compactionThreshold
const CTX_PRESSURE_URGENT         = 0.90;  // urgent warn at 90% of compactionThreshold
// Compaction internals:
const COMPACT_HEAD_GUARD_FRACTION = 0.5;   // if head messages alone > N% of target, drop to single-msg head
// Floors below the dynamic scaling (sized for 200k Sonnet/Haiku
// historic behavior). Operators can override via config; setting any
// to 0 effectively disables the floor for that tier.
const SOFT_BUDGET_FLOOR_CASUAL    = 30000;
const SOFT_BUDGET_FLOOR_COMPLEX   = 80000;
// Default contextWindow when the active model has no modelLimits entry
// AND no global config.contextWindow override.
const DEFAULT_CONTEXT_WINDOW      = 200000;
// Length consumed tool results are cut to once the context needs trimming
// (see _flushDeferredHistory). Until then they stay as the model saw them.
const DEFERRED_TOOL_RESULT_CHARS = 600;

// Tiers a chatgpt-sub model may ever be routed from (Settings → Models and the
// Work profile routing presets). The subagent/learner/recall tiers are
// deliberately excluded: that work runs outside this turn's interactive
// authorization, so it must keep using the operator's own models.
const SUBSCRIPTION_TIERS = CHATGPT_SUB_TIERS;

// Pre-turn compaction shrinks history to this share of the soft budget, so
// one compaction buys many turns before the next one is due.
const COMPACT_TARGET_FRACTION = 0.6;

/**
 * Shorten a large tool input for session storage while keeping it a real call:
 * same keys, long values cut. (It used to become { _summary }, which had to be
 * shown to the model as a bracketed note in the assistant's own voice, and
 * models then wrote that note instead of calling the tool.)
 */
const HISTORY_INPUT_VALUE_CHARS = 300;
function compactToolInputForHistory(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input;
  const out = {};
  for (const [key, value] of Object.entries(input)) {
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    if (typeof text === 'string' && text.length > HISTORY_INPUT_VALUE_CHARS + 100) {
      out[key] = `${text.slice(0, HISTORY_INPUT_VALUE_CHARS)} …(${text.length - HISTORY_INPUT_VALUE_CHARS} more characters were sent; not kept in history)`;
    } else {
      out[key] = value;
    }
  }
  return out;
}
const LEGACY_OMITTED_NOTE_RE = /^\s*\[Historical [^\]]* tool call omitted:[^\]]*\]\s*$/;
// How many times one turn may summarise its own history to keep working.
const MID_TURN_COMPACT_LIMIT = 4;

// Images the model views directly: downscale above this size, and count
// each one as roughly 1,600 tokens when estimating context use.
const INLINE_IMAGE_MAX_BYTES = 600 * 1024;
const INLINE_IMAGE_TOKEN_TEXT = 'x'.repeat(5600);

// Idle compaction: once a chat has been quiet this long and its history is
// past this share of the budget, compact in the background.
const IDLE_COMPACT_DELAY_MS = 120000;
const IDLE_COMPACT_TRIGGER_FRACTION = 0.8;

// Headroom reserved below hardCeiling for the next model response when
// computing a compaction target. Without this, compaction would size
// messages exactly to the ceiling and leave no room for output.
const RESPONSE_HEADROOM_TOKENS    = 2000;
// Extra buffer subtracted from targetTokens when picking how many tail
// messages survive Phase 2 of compaction — guards against borderline
// arithmetic where the next-message tokens push us just over.
const COMPACT_TAIL_HEADROOM_TOKENS = 500;
// Model output-token sizing:
//   FALLBACK = used when modelLimits[model].maxTokens is missing/zero
//              AND when matching against config.maxTokens to detect "operator
//              hasn't customized this" (config.maxTokens === FALLBACK ⇒ use
//              the model-family heuristic).
//   CEILING  = absolute hard cap on output tokens regardless of vendor
//              claims; no current model exceeds 128K output in practice.
const MODEL_OUTPUT_TOKEN_FALLBACK = 8192;
const MODEL_OUTPUT_TOKEN_CEILING  = 128000;
// Tool result truncation caps (chars, NOT tokens — applied before
// JSON-encoding into the tool_result block). Per-tool overrides live
// in TOOL_RESULT_CAPS; everything else falls back to TOOL_RESULT_DEFAULT_CAP.
const TOOL_RESULT_DEFAULT_CAP = 30000;
const TOOL_RESULT_CAPS = {
  read_file:    120000,
  web_fetch:     30000,
  exec:          30000,
  verify_implementation: 10000,
  message_read:  15000,
  graph_query:   15000,
};
const DUPLICATE_TOOL_BATCH_CRITICAL = 10;
const LEARNER_DEFAULT_PLATFORMS = ['web', 'cli', 'telegram', 'slack', 'discord', 'chatroom', 'api', 'unknown'];
const CONTEXT_OVERFLOW_RETRY_FLOOR_TOKENS = 4000;
const CONTEXT_OVERFLOW_RETRY_FRACTION = 0.55;
// Compaction message-window shape:
//   PROTECT_HEAD_COUNT — head messages always kept verbatim (system intro,
//                        first user/assistant exchange).
//   PROTECT_TAIL_MAX   — upper bound on tail messages preserved verbatim;
//                        actual count is min(this, messages.length - 2).
//   HEAD_EXTEND_MAX    — max additional head pairs to absorb when an
//                        unfinished tool_use/tool_result chain straddles
//                        the head/middle boundary.
const PROTECT_HEAD_COUNT = 2;
const PROTECT_TAIL_MAX   = 4;
const HEAD_EXTEND_MAX    = 6;

class AgentLoop {
  constructor(config, logger, graphContext, sessionManager, toolSystem, learner) {
    this.config = config;
    this.log = logger;
    this.graph = graphContext;
    this.sessions = sessionManager;
    this.tools = toolSystem;
    this.learner = learner || null;
    try { untrustedGuard.configure(config || {}); } catch { /* guard is optional */ }
    this.client = null;
    this.workflows = new WorkflowManager(sessionManager, logger);
    this.plannerAdvisor = new PlannerAdvisor(config, logger);
    if (this.tools) this.tools._workflow = this.workflows;

    this.activeRuns = new Set();
    this._pendingInterjections = new Map(); // sessionKey → [content, ...]
    this._sessionWaiters = new Map();       // sessionKey → [resolve, ...]
    this._learnerBatches = new Map();       // scoped idle-batch learner buffers
  }

  /**
   * Initialize the Anthropic client
   */
  init() {
    // A private route can initialize the dispatcher without becoming a global default.
    let privateRoute = isReservedChatgptSubModel(this.config.model);
    if (!this.config.model) {
      try {
        privateRoute = this._routedTierModels().some(isReservedChatgptSubModel) ||
          Object.values(resolveProfileModelRouting('work')?.config?.models || {}).some(isReservedChatgptSubModel);
      } catch { /* no settings store */ }
    }
    if (privateRoute) {
      if (!this.client) this.client = new MultiProvider(this.config);
      return true;
    }
    if (!this.config.model) {
      this.log.warn('No model configured — agent AI is disabled. Set up a provider in the Manager, create a new agent, and restart.');
      return false;
    }
    const backend = detectBackend(this.config.model, this.config);
    // Plugin-driven configuration check. Each provider plugin exposes
    // isConfigured(config) → bool through its registerProvider opts;
    // manager.getProviders surfaces the result. If the model's owning
    // plugin reports not-configured, log the actionable warning and
    // bail. No vendor strings here.
    const mgr = this.tools?._pluginManager;
    if (mgr?.getProviders) {
      const entry = mgr.getProviders().find(p => p.name === backend);
      if (entry && entry.configured === false) {
        this.log.warn(`No API key configured for provider '${entry.name}' — agent AI is disabled. Configure the ${entry.pluginId} plugin (Settings → Plugins) and restart.`);
        return false;
      }
    }
    if (!this.client) this.client = new MultiProvider(this.config);
    const multimodal = [
      this.config.imageVlmModel ? `imageVLM=${this.config.imageVlmModel}` : null,
      this.config.videoVlmModel ? `videoVLM=${this.config.videoVlmModel}` : null,
      this.config.audioVlmModel ? `audioVLM=${this.config.audioVlmModel}` : null,
    ].filter(Boolean).join(' ');
    this.log.info(`Agent loop initialized — tiers: casual=${this.config.casualModel} normal=${this.config.normalModel} planner=${this.config.plannerModel}${multimodal ? ` ${multimodal}` : ''} (${backend})`);
    return true;
  }

  _graphEventScope(sessionKey, opts = {}) {
    const env = opts.memoryEnvelope || null;
    const scopes = Array.isArray(env?.readScopes) ? env.readScopes.map(s => s?.slug).filter(Boolean) : [];
    const out = {
      sessionKey,
      channelId: opts.channelId || null,
      platform: opts.platform || null,
      userId: opts.userId || null,
      userName: opts.userName || null,
      isDm: opts.isDm !== false,
      trigger: opts.trigger || null,
      route: opts.trigger || null,
    };
    if (scopes.length) out.graphs = scopes;
    else if (env?.primarySlug) out.graph = env.primarySlug;
    return out;
  }

  _emitWorkflowStatus(opts = {}, workflowStatus = null) {
    if (!workflowStatus) return;
    const payload = { type: 'workflow:update', workflow: workflowStatus };
    if (this.tools?._broadcastSessionEvent && opts.sessionKey) {
      try {
        this.tools._broadcastSessionEvent({
          sessionKey: opts.sessionKey,
          channelId: opts.channelId || null,
          platform: opts.platform || null,
          userId: opts.userId || null,
        }, payload, { logPrefix: 'workflow:update', fallbackGlobal: false });
        return;
      } catch (e) {
        this.log.warn(`[workflow] status broadcast failed: ${e.message}`);
      }
    }
    if (typeof opts.onStatus === 'function') {
      try { opts.onStatus(payload); } catch { /* best-effort UI signal */ }
    }
  }

  _emitPlannerAdvisorStatus(opts = {}, payload = {}) {
    const event = { type: payload.type || 'planner:advice', ...payload };
    const statusPayload = {
      type: 'chat:status',
      status: event.type,
      ...Object.fromEntries(Object.entries(event).filter(([key]) => key !== 'type')),
    };
    if (this.tools?._broadcastSessionEvent && opts.sessionKey) {
      try {
        const delivered = this.tools._broadcastSessionEvent({
          sessionKey: opts.sessionKey,
          channelId: opts.channelId || null,
          platform: opts.platform || null,
          userId: opts.userId || null,
        }, statusPayload, { logPrefix: event.type, fallbackGlobal: false });
        if (delivered > 0) return;
      } catch (e) {
        this.log.warn(`[planner-advisor] status broadcast failed: ${e.message}`);
      }
    }
    if (typeof opts.onStatus === 'function') {
      try { opts.onStatus(event); } catch { /* best-effort UI signal */ }
    }
  }

  _broadcastWorkflowTasks(sessionKey, opts = {}, tasks = []) {
    if (!tasks.length || !this.tools?._broadcastSessionEvent) return;
    for (const task of tasks) {
      try {
        this.tools._broadcastSessionEvent({
          sessionKey,
          channelId: opts.channelId || null,
          platform: opts.platform || null,
          userId: opts.userId || null,
        }, {
          type: 'task:create',
          id: task.id,
          subject: task.subject,
          description: String(task.description || '').slice(0, 500),
          status: 'pending',
          priority: task.kind === 'verification' ? 2 : 3,
          blockedBy: [],
          sessionKey,
          channelId: opts.channelId || null,
          source: 'workflow',
          kind: task.kind,
        }, { logPrefix: 'workflow:task:create', fallbackGlobal: false });
      } catch (e) {
        this.log.warn(`[workflow] task broadcast failed: ${e.message}`);
      }
    }
  }

  _lazyToolSchemasEnabled(opts = {}) {
    if (opts.lazyToolSchemas === false) return false;
    const sporeCodeRaw = opts.platform === 'cli'
      ? this.config?.plugins?.['spore-code']?.lazyToolSchemas
      : undefined;
    const raw = opts.lazyToolSchemas
      ?? sporeCodeRaw
      ?? this.config?.lazyToolSchemas
      ?? this.config?.agent?.lazyToolSchemas
      ?? process.env.PERSONA_LAZY_TOOL_SCHEMAS
      ?? process.env.SPORE_LAZY_TOOL_SCHEMAS;
    // The lean profile loads schemas on request unless that is set explicitly.
    if ((raw === undefined || raw === null || raw === '') && harness.isLean(this.config)) return true;
    return raw === true || raw === 'true' || raw === '1' || raw === 1;
  }

  _lazyToolPacks() {
    return [
      {
        id: 'files',
        description: 'Read, list, search, create, and edit project files.',
        tools: ['list_dir', 'read_file', 'read_many_files', 'write_file', 'edit_file', 'patch_file', 'glob', 'grep'],
      },
      {
        id: 'server_files',
        description: 'Read, list, and search files stored in the Persona server workspace (read-only, operator CLI only).',
        tools: ['server_list_dir', 'server_read_file', 'server_glob', 'server_grep'],
      },
      {
        id: 'shell',
        description: 'Run commands, tests, installers, servers, and managed background processes.',
        tools: ['exec', 'powershell_exec', 'run_tests', 'bg_list', 'bg_tail', 'bg_kill'],
      },
      {
        id: 'git',
        description: 'Inspect repository status and diffs; use shell when an actual git command has no dedicated tool.',
        tools: ['git_status', 'git_diff'],
      },
      {
        id: 'code_index',
        description: 'Use indexed symbols, snippets, architecture, impact, traces, and implementation checks.',
        tools: ['index_codebase', 'search_symbols', 'get_snippet', 'architecture', 'code_overview', 'trace_calls', 'trace_path', 'impact', 'code_diff', 'verify_implementation'],
      },
      {
        id: 'graph',
        description: 'Query and maintain scoped graph context, nodes, edges, and graph diffs.',
        tools: ['graph_query', 'graph_update', 'memory_history', 'memory_rollback', 'memory_doctor', 'graph_delete', 'graph_diff', 'query_about'],
      },
      {
        id: 'memory',
        description: 'Record discoveries, decisions, workflow tasks, scheduled wakeups, and reusable project scripts.',
        tools: ['note_discovery', 'decisions_new', 'decisions_list', 'decisions_get', 'decisions_update', 'task_create', 'task_progress', 'task_list', 'task_get', 'task_status', 'task_cancel', 'task_update', 'schedule_wakeup', 'list_wakeups', 'cancel_wakeup', 'workflow_status', 'save_project_script', 'list_project_scripts', 'get_project_script', 'record_script_outcome', 'update_code_graph_summary'],
      },
      {
        id: 'web',
        description: 'Search the web and fetch static public pages or docs.',
        tools: ['web_search', 'web_fetch'],
      },
      {
        id: 'browser',
        description: 'Use interactive browser automation when a browser backend is available.',
        tools: ['browser'],
      },
      {
        id: 'channels',
        description: 'Ask the current user or read/send/react/edit messages through channel plugins.',
        tools: ['ask_user', 'message_send', 'message_read', 'conversation_search', 'message_react', 'message_edit', 'telegram_pairing'],
      },
      {
        id: 'settings',
        description: 'Read or update Persona runtime settings and public configuration.',
        tools: ['settings_read', 'settings_write'],
      },
      {
        id: 'agents',
        description: 'Delegate, coordinate, or request planner-model guidance when stuck.',
        tools: ['delegate_task', 'request_planner_advice'],
      },
      {
        id: 'plugins',
        description: 'Installed plugin tools that do not fit a core pack.',
        tools: [],
      },
    ];
  }

  _lazyToolPackMap() {
    const out = new Map();
    for (const pack of this._lazyToolPacks()) out.set(pack.id, pack);
    return out;
  }

  _lazyToolNameToPack() {
    const out = new Map();
    for (const pack of this._lazyToolPacks()) {
      for (const name of pack.tools || []) out.set(name, pack.id);
    }
    return out;
  }

  _toolDefinitionsForContext(opts = {}) {
    try {
      return this.tools?.getToolDefinitions?.({
        ...opts,
        platform: opts.platform,
        projectContext: opts.projectContext,
        trigger: opts.trigger,
      }) || [];
    } catch (e) {
      this.log?.warn?.(`[tools] Failed to build tool inventory: ${e.message}`);
      return [];
    }
  }

  _toolDefinitionsByName(names = [], opts = {}) {
    const wanted = new Set((Array.isArray(names) ? names : [names]).filter(Boolean));
    if (!wanted.size) return null;
    const defs = this._toolDefinitionsForContext(opts);
    const filtered = defs.filter(t => wanted.has(t?.name));
    return filtered.length ? filtered : null;
  }

  _lazyAvailablePacks(opts = {}, fullTools = null) {
    const tools = Array.isArray(fullTools) ? fullTools : this._toolDefinitionsForContext(opts);
    const available = new Set(tools.map(t => t?.name).filter(Boolean));
    const nameToPack = this._lazyToolNameToPack();
    const unclassified = [];
    const packs = [];
    for (const pack of this._lazyToolPacks()) {
      if (pack.id === 'plugins') continue;
      const names = (pack.tools || []).filter(name => available.has(name));
      if (names.length) packs.push({ ...pack, tools: names });
    }
    for (const name of available) {
      if (!nameToPack.has(name) && name !== 'request_tools') unclassified.push(name);
    }
    if (unclassified.length) {
      const pluginPack = this._lazyToolPackMap().get('plugins');
      packs.push({ ...pluginPack, tools: unclassified.sort() });
    }
    return packs;
  }

  _requestToolsDefinition(opts = {}) {
    const packIds = this._lazyAvailablePacks(opts).map(p => p.id);
    return {
      name: 'request_tools',
      description: [
        'Load additional tool schemas for this turn. Call this as the only tool in an iteration when the needed tool schema is not currently available.',
        'Prefer packs for broad work; use exact tool names only when you already know the name. After this returns, retry the real operation.',
      ].join(' '),
      input_schema: {
        type: 'object',
        properties: {
          packs: {
            type: 'array',
            items: { type: 'string', enum: packIds.length ? packIds : this._lazyToolPacks().map(p => p.id) },
            description: 'Tool packs to load for the next iteration.',
          },
          tools: {
            type: 'array',
            items: { type: 'string' },
            description: 'Exact tool names to load if known.',
          },
          reason: {
            type: 'string',
            description: 'Brief reason these schemas are needed.',
          },
        },
        required: [],
      },
    };
  }

  _normalizeLazySelection(selection = {}) {
    const packs = new Set();
    const tools = new Set();
    const packMap = this._lazyToolPackMap();
    for (const raw of selection.packs || []) {
      const id = String(raw || '').trim().toLowerCase();
      if (packMap.has(id)) packs.add(id);
    }
    for (const raw of selection.tools || []) {
      const name = String(raw || '').trim();
      if (name && name !== 'request_tools') tools.add(name);
    }
    return { packs, tools };
  }

  _inferLazyToolSelection(content, opts = {}) {
    const t = String(content || '').toLowerCase();
    const packs = new Set();
    const tools = new Set();
    const add = (...ids) => ids.forEach(id => packs.add(id));

    // Lean profile: a shell and the file tools are always on hand.
    if (harness.isLean(this.config)) add('shell', 'files');

    if (/\b(read|open|inspect|show|view|cat|file|files|folder|directory|list|tree|grep|search|find|edit|write|patch|change|replace|refactor|implement|fix|add|update|delete|remove)\b/.test(t)) {
      add('files');
    }
    if (/\b(codebase|symbol|symbols|snippet|architecture|impact|call\s*graph|trace|index|component|function|class|method|interface|implementation)\b/.test(t)) {
      add('code_index');
    }
    if (/\b(run|execute|command|shell|terminal|start|serve|server|build|test|verify|install|npm|pnpm|yarn|node|python|pip|go|cargo|docker|expo|qr|venv)\b/.test(t)) {
      add('shell');
    }
    if (/\b(git|status|diff|commit|push|pull|merge|branch|stash|rebase|tag)\b/.test(t)) {
      add('git');
    }
    if (/\b(graph|node|edge|memory|recall|knowledge|distill|learn|session|summary|summarize)\b/.test(t)) {
      add('graph', 'memory');
    }
    if (/\b(wake\s*up|wakeup|check\s+back|check\s+in|follow\s*up|later|remind|poll|monitor|timer|wait\s+for|watch\s+the\s+(?:job|build|run|deploy|training))\b/.test(t)) {
      add('memory');
    }
    if (/\b(web|internet|search|docs?|documentation|latest|current|website|url|http|https|fetch)\b/.test(t)) {
      add('web');
    }
    if (/\b(browser|browse|open\s+(?:site|website|page)|click|screenshot|playwright|form)\b/.test(t)) {
      add('browser');
    }
    if (/\b(telegram|discord|slack|channel|dm|message|send|react|ask_user|ask\s+the\s+user|pairing)\b/.test(t)) {
      add('channels');
    }
    if (/\b(settings?|config(?:uration)?|routing|preset|provider|public\s+url|web\s+port|theme)\b/.test(t)) {
      add('settings');
    }
    if (/\b(plugin|plugins|tailscale|sidecar|cron|benchmark|longmembench)\b/.test(t)) {
      add('plugins', 'settings');
    }
    if (/\b(delegate|subagent|sub-agent|parallel agent)\b/.test(t)) {
      add('agents');
    }

    if (opts.platform === 'cli' && opts.projectContext) {
      if (/\b(read|audit|inspect|understand|plan|review|analy[sz]e|codebase)\b/.test(t)) add('files', 'code_index');
      if (/\b(implement|fix|add|update|refactor|change|build|release|publish)\b/.test(t)) add('files', 'code_index', 'shell', 'git');
      if (/\b(server\s+files?|server\s+workspace|persona\s+server|spore\s+server|si-projects|archive|archived\s+files?|on\s+the\s+server)\b/.test(t)) {
        add('server_files');
      }
      if (opts.projectContext.mode === 'plan') packs.delete('shell');
    }
    if (opts.memoryEnvelope?.mode === 'design-project-session' || opts.designContext?.projectSlug) {
      add('plugins', 'graph');
    }

    return { packs: [...packs], tools: [...tools] };
  }

  _getLazyToolDefinitions(opts = {}, selection = {}) {
    const full = this._toolDefinitionsForContext(opts);
    const byName = new Map(full.map(t => [t?.name, t]).filter(([name]) => Boolean(name)));
    const normalized = this._normalizeLazySelection(selection);
    const packMap = this._lazyToolPackMap();
    const selectedNames = new Set(normalized.tools);
    for (const packId of normalized.packs) {
      const pack = packMap.get(packId);
      if (!pack) continue;
      if (packId === 'plugins') {
        const nameToPack = this._lazyToolNameToPack();
        for (const name of byName.keys()) {
          if (!nameToPack.has(name) && name !== 'request_tools') selectedNames.add(name);
        }
        continue;
      }
      for (const name of pack.tools || []) selectedNames.add(name);
    }
    const selected = full.filter(t => selectedNames.has(t?.name));
    const alwaysAvailable = ['request_planner_advice']
      .map(name => byName.get(name))
      .filter(Boolean);
    const defs = [this._requestToolsDefinition(opts), ...alwaysAvailable, ...selected];
    const seen = new Set();
    return defs.filter((tool) => {
      const name = tool?.name;
      if (!name || seen.has(name)) return false;
      seen.add(name);
      return true;
    });
  }

  _lazySelectionLabel(selection = {}) {
    const normalized = this._normalizeLazySelection(selection);
    const packs = [...normalized.packs].sort();
    const tools = [...normalized.tools].sort();
    const bits = [];
    if (packs.length) bits.push(`packs=${packs.join('+')}`);
    if (tools.length) bits.push(`tools=${tools.join('+')}`);
    return bits.join(',') || 'catalog';
  }

  _buildLazyRuntimeToolContract(opts = {}) {
    const packs = this._lazyAvailablePacks(opts);
    if (!packs.length) return null;
    const inferred = this._inferLazyToolSelection(opts.content || opts.messageContent || '', opts);
    const inferredLabel = this._lazySelectionLabel(inferred);
    const lines = [
      '## Runtime Tool Contract',
      'Lazy tool schemas are active to preserve context. You may not see every callable schema up front.',
      `Callable now: \`request_tools\` plus any schemas preloaded for this turn (${inferredLabel}).`,
        '- If the user request needs a capability whose schema is not currently listed, call `request_tools` as the only tool in that iteration with `packs`, `tools`, and `reason`; after it returns, retry the real operation.',
        '- Do not claim that a capability is unavailable just because its schema was not preloaded. Request the relevant pack first unless policy or platform restrictions block it.',
        '- If you are stuck, corrected by the user, repeating unsuccessful attempts, uncertain about tool behavior, or about to tell the user to do something manually, call `request_planner_advice` with what you tried and the exact blocker before giving up.',
        '- Available packs:',
      ...packs.map(p => `  - ${p.id}: ${p.description}`),
    ];
    if (harness.isLean(this.config)) {
      lines.push(
        '- How you work is yours to decide: which tools, in what order, how much to check. Nothing else is decided for you.',
        '- `exec` takes a `timeout` in milliseconds that you choose per command (default 120000, up to 3600000). Give long jobs the time they need.',
        '- After each tool round a `[meter: …]` line reports step count, context size, tokens used this turn and time elapsed. It is information, not an instruction.',
      );
    }

    if (opts.platform === 'cli' && opts.projectContext?.mode === 'plan') {
      lines.push(
        '## Plan Mode Guard',
        'RULES (HARD):',
        '- Persona Code plan mode is read-only. Do NOT run commands or write/edit files.',
        '- Do not start servers, install packages, create temp scripts, delete files, or change environment/configuration.',
        '- Follow the active Plan Mode phase. Router phases emit `QUESTIONS:` or `NO_INTERVIEW_NEEDED`; research emits `RESEARCH_DONE`; building ends with `PLAN_READY`.',
      );
    }

    if (opts.platform === 'cli' && opts.projectContext) {
      lines.push(
        '- In coding/project sessions, prefer repository/file/shell tools for repo inspection and verification. Use browser/web tools only when the user explicitly asks for live web research or external docs.',
        '- The latest user message is the active task. Use earlier history only as supporting context; do not resume older tasks, restart servers, kill processes, or continue prior debugging unless the latest message asks for that.',
        '- Evidence discipline: treat memory, prompt context, prior failures, and inferred environment details as hints, not proof. Before claiming file state, tool availability, test status, project structure, or what changed, check the current repo or command output with the relevant local tool.',
        '- Before declaring a task blocked or asking the user to run something, try the direct local check once when it is safe: read the file/range, inspect git diff/status, or run the narrow command. Do not infer host/container boundaries, missing toolchains, or missing files from stale context.',
        '- Ask the user when uncertainty is about intent, desired behavior, acceptable risk, credentials/access, destructive changes, or a product decision that repo/tool evidence cannot answer.',
        '- After edits or failed edits, re-read the changed range or inspect the diff before deciding the next step. If a command fails, use the exact error output to guide the next check; do not repeat the same failing call without changing something meaningful.',
        '- After edits, final verification claims must be command-derived: list exact commands run and outcomes. Say "focused tests" when you used grep, -k, a named test file, or another filter.',
        '- Before a final code-task answer, check git_status and summarize both tracked and untracked changes.',
        '- If the user asks you to print/show/display a QR code, terminal art, table, or other visual command output, paste the relevant tool output verbatim in a fenced code block in the visible reply.',
      );
    }

    if (opts.memoryEnvelope?.mode === 'design-project-session' || opts.designContext?.projectSlug) {
      if (['slot-drafter', 'artboard-drafter'].includes(opts.designContext?.workerRole)) {
        lines.push(
          '- This is a Persona Design artboard worker turn. Return the requested artboard JSON only.',
          '- Use only explicitly listed worker tools, typically graph_query, inspect_design_asset, and inspect_design_toolkit. Do not mutate boards, verify, export, record decisions, write files, start servers, browse, or run shell commands.',
        );
      } else {
        lines.push(
          '- This is Persona Design. Request the plugin/design tools pack or exact tool schemas before visual work if they are not preloaded.',
          '- Use `inspect_design_toolkit` for graph-backed board/runtime/image-tool recipes, `draft_design_board` for option/state/storyboard artboard drafting, `patch_design_board` for targeted board mutations, `record_design_learning` for durable corrections or eval misses, and `verify_design_board` before final delivery and after technical/renderability fixes.',
          '- Do not write files, start servers, browse, or run shell commands for design creation in Persona Design.',
        );
      }
    }

    return lines.join('\n');
  }

  _mergeLazyToolState(state, selection = {}) {
    const normalized = this._normalizeLazySelection(selection);
    const target = state || { packs: new Set(), tools: new Set(), requestCount: 0 };
    for (const pack of normalized.packs) target.packs.add(pack);
    for (const tool of normalized.tools) target.tools.add(tool);
    return target;
  }

  _handleLazyToolRequestBlocks(toolBlocks = [], opts = {}, state = null) {
    const requests = (toolBlocks || []).filter(tb => tb?.name === 'request_tools');
    if (!requests.length) return null;
    const nextState = state || { packs: new Set(), tools: new Set(), requestCount: 0 };
    nextState.requestCount = (nextState.requestCount || 0) + requests.length;
    for (const tb of requests) {
      this._mergeLazyToolState(nextState, {
        packs: Array.isArray(tb.input?.packs) ? tb.input.packs : [],
        tools: Array.isArray(tb.input?.tools) ? tb.input.tools : [],
      });
    }
    const toolDefinitions = this._getLazyToolDefinitions(opts, nextState);
    const loadedNames = toolDefinitions.map(t => t.name).filter(name => name && name !== 'request_tools');
    const resultPayload = {
      ok: true,
      loadedPacks: [...nextState.packs].sort(),
      loadedTools: loadedNames,
      toolCount: toolDefinitions.length,
      note: 'Schemas loaded. Retry the actual operation now.',
    };
    const toolResults = (toolBlocks || []).map(tb => {
      if (tb.name === 'request_tools') {
        return {
          type: 'tool_result',
          tool_use_id: tb.id,
          content: JSON.stringify(resultPayload),
        };
      }
      return {
        type: 'tool_result',
        tool_use_id: tb.id,
        content: JSON.stringify({
          error: `Tool ${tb.name} was not executed because request_tools must run alone. Retry now that schemas are loaded.`,
          loadedTools: loadedNames,
        }),
      };
    });
    return { state: nextState, toolDefinitions, toolResults, loadedNames, loadedPacks: [...nextState.packs].sort() };
  }

  _runtimeToolNames(opts = {}) {
    try {
      const defs = Array.isArray(opts.allowedTools)
        ? (this._toolDefinitionsByName(opts.allowedTools, opts) || [])
        : this._toolDefinitionsForContext(opts);
      return [...new Set(defs.map(t => t?.name).filter(Boolean))].sort();
    } catch (e) {
      this.log?.warn?.(`[prompt] Failed to build runtime tool inventory: ${e.message}`);
      return [];
    }
  }

  _buildRuntimeToolContract(opts = {}) {
    const scopedToolNames = Array.isArray(opts.allowedTools)
      ? opts.allowedTools.map(name => String(name || '').trim()).filter(Boolean)
      : null;
    if (scopedToolNames?.length) {
      const names = this._runtimeToolNames(opts);
      const available = names.length ? names : scopedToolNames;
      const fmt = (list) => list.map(n => `\`${n}\``).join(', ');
      const lines = [
        '## Scoped Tool Contract',
        `This is a scoped app session. Callable tool names for this turn are exactly: ${fmt(available)}.`,
        '- Only call tools listed above. Do not invent, request, or attempt any other Core tool name.',
        '- If a tool is not listed above, it is unavailable in this scoped session even if it exists elsewhere in Persona.',
        '- Never call unlisted Core shell, file, web-automation, server, testing, or messaging tools. If an exact tool name is not in the callable list above, it is out of scope.',
        '- If a listed tool fails, use another listed tool or give a concise explanation of the blocker. Do not fall back to unlisted tools.',
      ];
      if (opts.memoryEnvelope?.mode === 'design-project-session' || opts.designContext?.projectSlug) {
        if (['slot-drafter', 'artboard-drafter'].includes(opts.designContext?.workerRole)) {
          lines.push(
            '- This is a Persona Design artboard worker. Produce one artboard payload for the orchestrator and return JSON only.',
            '- Do not call artifact mutation, verification, export, decision, shell, file, web-automation, or server tools. If a needed tool is not listed, work from the provided brief/assets or explain the artboard blocker in the JSON notes.',
          );
        } else {
          lines.push(
            '- This is Persona Design. Use `graph_query` for design graph state, `inspect_design_asset` for asset facts, `inspect_design_toolkit` for graph-backed board/runtime/image-tool recipes, `draft_design_board` for artboard work, `patch_design_board` for targeted board mutations, `record_design_learning` for durable corrections or eval misses, `verify_design_board` for deterministic pre-delivery renderability checks, and `render_design_image` only when an explicit static export is needed.',
            '- `verify_design_board` may be rerun after technical/renderability fixes in the same request. Do not loop on subjective styling preferences; use verifier reruns for browser errors, missing assets, CSS/render failures, and preview-fit issues.',
            '- `patch_design_board` stores supplied board/artboard code only. Do not call it with instructions-only input, empty artboards, or label maps; call `draft_design_board` first when you need generated option fragments.',
            '- Default to unified design boards backed by GrapesJS project data with options, states, or storyboards. Build interactive prototypes only when interaction is explicitly requested.',
            '- Design output must be an HTML/SVG/CSS/JS board in the canvas. Verify the canvas before final delivery. Do not write files, start servers, browse, or run commands for design creation.',
          );
        }
      }
      return lines.join('\n');
    }

    if (this._lazyToolSchemasEnabled(opts)) {
      return this._buildLazyRuntimeToolContract(opts);
    }

    const names = this._runtimeToolNames(opts);
    if (names.length === 0) return null;

    const has = (name) => names.includes(name);
    const keyOrder = [
      'browser',
      'web_search',
      'web_fetch',
      'graph_query',
      'graph_update',
      'settings_read',
      'web_serve',
      'webapp_request',
      'list_dir',
      'read_file',
      'read_many_files',
      'server_list_dir',
      'server_read_file',
      'server_glob',
      'server_grep',
      'write_file',
      'edit_file',
      'patch_file',
      'git_status',
      'git_diff',
      'run_tests',
      'bg_list',
      'bg_tail',
      'bg_kill',
      'exec',
      'env_manage',
      'message_read',
      'message_send',
      'telegram_pairing',
      'delegate_task',
      'ask_user',
    ];
    const keyNames = keyOrder.filter(has);
    const fmt = (list) => list.map(n => `\`${n}\``).join(', ');

    const lines = [
      '## Runtime Tool Contract',
      `You have callable tools in this chat (${names.length} total). Key tools now available: ${fmt(keyNames.length ? keyNames : names.slice(0, 18))}.`,
      `Callable tool names: ${fmt(names)}.`,
      '- Do not claim that browser, web, graph, file, shell, or other tool access is unavailable when the relevant callable tool is listed above.',
      opts.platform === 'cli' && opts.projectContext?.mode === 'plan'
        ? '- PLAN MODE IS ACTIVE. Do not run commands or write/edit files. Use read-only tools only, and produce the phase-specific plan-mode marker instead of executing.'
        : '- If the user asks you to browse/open a website, inspect/query the graph, read/check files, run a command, test something, or verify current state, call the relevant tool unless policy blocks it.',
      '- If a tool call fails or a backend is unavailable, report the actual tool error and then offer the best fallback.',
    ];

    if (opts.platform === 'cli' && opts.projectContext?.mode === 'plan') {
      lines.push(
        '## Plan Mode Guard',
        'RULES (HARD):',
        '- Persona Code plan mode is read-only. Do NOT call `exec`, `write_file`, `edit_file`, `patch_file`, `run_tests`, `bg_kill`, `web_serve`, `env_manage`, or `save_tool`.',
        '- Do not start servers, install packages, edit project files, create temp scripts, delete files, or change environment/configuration.',
        '- Follow the active Plan Mode phase. Router phases emit `QUESTIONS:` or `NO_INTERVIEW_NEEDED`; research emits `RESEARCH_DONE`; building ends with `PLAN_READY`.',
      );
    }

    if (has('browser')) {
      const backends = this.tools?._pluginManager?.getBrowserBackends?.()
        ?.filter(b => b?.available)
        ?.map(b => b.name)
        ?.filter(Boolean) || [];
      lines.push(`- For live websites or interactive browsing, use \`browser\` first${backends.length ? ` (available backend${backends.length === 1 ? '' : 's'}: ${backends.join(', ')})` : ''}. Use \`web_search\` / \`web_fetch\` for search and static article fetches.`);
    } else if (has('web_search') || has('web_fetch')) {
      lines.push('- No interactive browser tool is listed, but web search/fetch tools are available for non-interactive web tasks.');
    }
    if (has('graph_query')) {
      lines.push('- When the user asks about your graph, memory, nodes, edges, or stored context, use `graph_query` instead of answering from the prompt projection alone.');
      if (opts.platform === 'cli') {
        lines.push('- For graph discovery, call `graph_query({ mode: "graphs" })` once to see graphs accessible to this user (current project graph, any owned/shared graphs, and global graphs such as "default" and "spore-knowledge-base").');
      } else {
        lines.push('- For graph discovery, call `graph_query({ mode: "graphs" })` once. For the General Knowledge Base, use `graph_query({ graph: "spore-knowledge-base", mode: "overview", limit, offset })`; do not inspect `/data/graphs` or registry files through shell commands.');
      }
      lines.push('- When the user asks about shared/stored graph knowledge, reusable lessons, distilled skills, or what the shared graph knows, query the General Knowledge Base directly. For stored skills use `graph_query({ graph: "spore-knowledge-base", type: "skill" })` or `graph_query({ graph: "spore-knowledge-base", query: "skill" })`, then answer from those results. Do not call it empty or "fresh" if the General KB overview/list returned nodes.');
      lines.push('- Keep local graph and General Knowledge Base separate in replies: local graph = this conversation/user/project context; General Knowledge Base = reusable shared knowledge.');
    }
    if (has('settings_read')) {
      lines.push('- For current Persona settings/configuration (public URL, web port, model routing, providers, plugins, hot reload, browser backend), use `settings_read`. Do not infer these from `.env`, `persona.json`, `spore.json`, shell env, or old prompt memory.');
      try {
        const summary = this.tools?._settingsSummaryForTool?.(this.tools._settingsModule?.());
        if (summary?.runtime) {
          lines.push(`- Current runtime settings: publicUrl=${summary.runtime.publicUrl || '(none)'}, webPort=${summary.runtime.webPort || '(none)'}, browserBackend=${summary.agent?.browserBackend || '(none)'}, pluginsHotReload=${summary.plugins?.hotReload === undefined ? '(unknown)' : String(summary.plugins.hotReload)}.`);
        }
      } catch { /* settings summary is best-effort prompt context */ }
    }
    if (has('web_serve')) {
      lines.push('- Use `web_serve` action:"status" to check hosted app URLs, action:"start" for static apps, or action:"backend" for apps with an API backend. For a new app, choose a short unique mount name, write files under `/workspace/web/<name>/`, call `web_serve` with `name:"<name>"`, and share the mounted endpoint returned by the tool (`url`/`serveUrl`, e.g. `/serve/website_1/`), not the bare Persona root/server IP. If publicUrl is unset, do not expand `/serve/<name>/` into localhost; use `webapp_request` on the mounted path for HTTP checks and share the mounted path with the user.');
    }
    if (opts.platform === 'cli' && opts.projectContext) {
      lines.push('- In coding/project sessions, prefer repository/file/shell tools for repo inspection and verification. Use browser/web tools only when the user explicitly asks for live web research or external docs.');
      lines.push('- The latest user message is the active task. Use earlier history only as supporting context; do not resume older tasks, restart servers, kill processes, or continue prior debugging unless the latest message asks for that.');
      lines.push('- Evidence discipline: treat memory, prompt context, prior failures, and inferred environment details as hints, not proof. Before claiming file state, tool availability, test status, project structure, or what changed, check the current repo or command output with the relevant local tool.');
      lines.push('- Before declaring a task blocked or asking the user to run something, try the direct local check once when it is safe: read the file/range, inspect git diff/status, or run the narrow command. Do not infer host/container boundaries, missing toolchains, or missing files from stale context.');
      lines.push('- Ask the user when uncertainty is about intent, desired behavior, acceptable risk, credentials/access, destructive changes, or a product decision that repo/tool evidence cannot answer. Do not silently choose a risky interpretation just to keep moving.');
      lines.push('- After edits or failed edits, re-read the changed range or inspect the diff before deciding the next step. If a command fails, use the exact error output to guide the next check; do not repeat the same failing call without changing something meaningful.');
      lines.push('- After edits, final verification claims must be command-derived: list exact commands run and outcomes. Say "focused tests" when you used grep, -k, a named test file, or another filter. Do not say "all tests", "full suite", or quote a total test count unless an unfiltered full-suite command produced that output.');
      lines.push('- Before a final code-task answer, check git_status and summarize both tracked and untracked changes. Remember that `git diff --check` does not cover untracked new files; if untracked files exist, run a safe untracked-file whitespace check or clearly state that only tracked diff whitespace was checked.');
      lines.push('- Keep public API and behavior changes scoped to the user request. If you intentionally add optional surface area beyond the minimal request, call that out briefly and justify it.');
      lines.push('- If the user asks you to print/show/display a QR code, terminal art, table, or other visual command output, paste the relevant tool output verbatim in a fenced code block in the visible reply. Do not claim it was shown, printed, or stripped by chat unless your visible reply actually includes it or a renderer error says so.');
    }

    return lines.join('\n');
  }

  /** Whether this speaker, in this chat, may use ultra mode at all. */
  _ultraAllowed(opts = {}) {
    if (this.tools?.isMemberSpeaker?.(opts)) return false;                 // workers are an operator tool
    if (Array.isArray(opts.allowedTools) && !opts.allowedTools.includes('delegate_task')) return false;
    return true;
  }

  /** "/ultra" typed as a whole message switches the mode and is answered without a model call. */
  _handleUltraCommand(sessionKey, opts = {}) {
    if (opts.trigger === 'task_complete' || opts.trigger === 'wakeup') return null;
    const cmd = ultra.parseCommand(opts.displayText || opts.content);
    if (!cmd) return null;
    const reply = (text, enabled) => {
      try { opts.onTextDelta?.(text); } catch { /* the returned text still carries it */ }
      return { text, iterations: 0, usage: {}, toolUsage: {}, command: 'ultra', ultraMode: enabled };
    };
    if (!this._ultraAllowed(opts)) return reply('Ultra mode is only available to the operator.', false);
    const current = ultra.isOn(this.sessions, sessionKey);
    if (cmd.action === 'status') return reply(current ? 'Ultra mode is on for this chat.' : 'Ultra mode is off for this chat.', current);
    const next = cmd.action === 'toggle' ? !current : cmd.action === 'on';
    try { ultra.set(this.sessions, sessionKey, next); }
    catch (e) { return reply(`Could not change ultra mode: ${e.message}`, current); }
    this.log.info(`[ultra] ${next ? 'on' : 'off'} for ${sessionKey}`);
    return reply(next ? ultra.ON_TEXT : ultra.OFF_TEXT, next);
  }

  /** "/effort [auto|off|low|medium|high|max]" typed as a whole message sets per-session reasoning effort. */
  _handleEffortCommand(sessionKey, opts = {}) {
    if (opts.trigger === 'task_complete' || opts.trigger === 'wakeup') return null;
    const cmd = parseEffortCommand(opts.displayText || opts.content);
    if (!cmd) return null;
    const reply = (text, level) => {
      try { opts.onTextDelta?.(text); } catch { /* the returned text still carries it */ }
      return { text, iterations: 0, usage: {}, toolUsage: {}, command: 'effort', effortLevel: level || 'auto' };
    };
    const current = getSessionEffort(this.sessions, sessionKey);
    if (cmd.action === 'status') {
      const label = current || 'auto (model default)';
      return reply(`Reasoning effort for this chat is ${label}.`, current);
    }
    try {
      const saved = setSessionEffort(this.sessions, sessionKey, cmd.level);
      this.log.info(`[effort] ${saved || 'auto'} for ${sessionKey}`);
      return reply(
        saved ? `Reasoning effort set to ${saved} for this chat.` : 'Reasoning effort reset to auto (model default) for this chat.',
        saved
      );
    } catch (e) {
      return reply(`Could not change effort: ${e.message}`, current);
    }
  }

  /** Append the ultra instructions when the chat has the mode on. */
  _withUltraSection(systemPrompt, sessionKey, opts = {}) {
    if (!sessionKey || !ultra.isOn(this.sessions, sessionKey)) return systemPrompt;
    if (!this._ultraAllowed(opts)) return systemPrompt;
    if (opts.platform === 'cli' && opts.projectContext?.mode === 'plan') return systemPrompt;   // plan mode is read-only
    if (String(systemPrompt || '').includes('\n## Ultra Mode\n')) return systemPrompt;
    const { effortDefaults } = require('./effort');
    const maxWorkers = this.config.maxSubagentChildren || effortDefaults(this.config).maxSubagentChildren || 8;
    return `${systemPrompt || ''}\n\n${ultra.promptSection({ maxWorkers, cli: opts.platform === 'cli' })}`;
  }

  _withRuntimeToolContract(systemPrompt, opts = {}) {
    const contract = this._buildRuntimeToolContract(opts);
    if (!contract) return systemPrompt || '';
    const body = systemPrompt || '';
    if (body.startsWith('## Runtime Tool Contract\n')) return body;
    return `${contract}\n\n${body}`;
  }

  _detectForcedToolNameForIntent(content, opts = {}) {
    const text = String(content || '').toLowerCase();
    if (!text.trim()) return null;
    const promptMode = String(opts.promptMode || '').toLowerCase();
    const workerRole = String(opts.designContext?.workerRole || '').toLowerCase();
    const sessionKey = String(opts.sessionKey || opts.channelId || '').toLowerCase();
    if (promptMode === 'design_worker' || ['slot-drafter', 'artboard-drafter'].includes(workerRole) || sessionKey.startsWith('design-worker:')) {
      return null;
    }
    const platform = String(opts.platform || '').toLowerCase();
    const trigger = String(opts.trigger || '').toLowerCase();
    if (!['web', 'cli'].includes(platform)) return null;
    if (trigger && !['dm', 'mention', 'reply', 'chat', 'manual'].includes(trigger)) return null;
    const names = new Set(this._runtimeToolNames(opts));
    const has = (name) => names.has(name);
    const escapeRegExp = (s) => String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const mentionsToolName = (haystack, name) => {
      const needle = String(name || '').toLowerCase();
      if (!needle) return false;
      return new RegExp(`(^|[^a-z0-9_])${escapeRegExp(needle)}([^a-z0-9_]|$)`, 'i').test(haystack);
    };

    const textFromMessage = (msg) => {
      if (!msg) return '';
      if (typeof msg.content === 'string') return msg.content;
      if (Array.isArray(msg.content)) {
        return msg.content
          // Tool output and model reasoning are not something the user can
          // be agreeing to; only visible prose carries intent.
          .filter(b => typeof b === 'string' || !['tool_result', 'tool_use', 'thinking'].includes(b?.type))
          .map(b => typeof b === 'string' ? b : (b?.text || (typeof b?.content === 'string' ? b.content : '')))
          .join('\n');
      }
      return '';
    };
    const detectFromText = (raw) => {
      const t = String(raw || '').toLowerCase();
      if (!t.trim()) return null;

      const inlineTool = t.match(/<tool_call\b[^>]*\bname=(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i);
      const inlineName = inlineTool && (inlineTool[1] || inlineTool[2] || inlineTool[3] || '').trim();
      if (inlineName && has(inlineName)) return inlineName;

      const verb = /\b(use|call|run|invoke|execute|try|test|route|open|browse|query|make|create|add|save|write|record)\b/i;
      for (const name of names) {
        if (mentionsToolName(t, name) && verb.test(t)) return name;
      }

      const hasUrl = /\bhttps?:\/\/\S+|\b(?:[a-z0-9-]+\.)+[a-z]{2,}(?:\/\S*)?/i.test(t);
      const browserIntent = /\b(browse|browser|open\s+(?:a\s+)?(?:site|website|webpage|page|url)|visit|navigate|go\s+to|load\s+(?:a\s+)?(?:site|website|webpage|page|url)|zendriver|playwright)\b/i.test(t);
      if (has('browser') && (browserIntent || (hasUrl && /\b(open|browse|visit|navigate|load|check|look\s+at|read)\b/i.test(t)))) {
        return 'browser';
      }

      const graphTarget = /\b(graph|nodes?|edges?|memory|memories|stored\s+context|knowledge\s+graph)\b/i.test(t);
      const graphQueryAction = /\b(check|inspect|query|search|look\s+at|look\s+up|show|list|read|find|use|what(?:'s| is)?\s+in|do\s+you\s+have)\b/i.test(t);
      if (has('graph_query') && graphTarget && graphQueryAction) {
        return 'graph_query';
      }

      const graphWriteTarget = graphTarget || /\b(node|fact|remember|reminder|note)\b/i.test(t);
      const graphWriteAction = /\b(make|create|add|save|write|record|remember|store)\b/i.test(t);
      if (has('graph_update') && graphWriteTarget && graphWriteAction) {
        return 'graph_update';
      }

      const pairingCode = /\b[A-HJ-NP-Z2-9]{4}[-\s]?[A-HJ-NP-Z2-9]{4}\b/i.test(t);
      const pairingIntent = /\b(pair(?:ing)?|approve|authorize|allow|connect|link|revoke)\b/i.test(t);
      const telegramTarget = /\b(?:telegram|tg)\b/i.test(t);
      if (has('telegram_pairing') && ((telegramTarget && (pairingCode || pairingIntent)) || (pairingCode && pairingIntent))) {
        return 'telegram_pairing';
      }

      const settingsTarget = /\b(settings?|settings\s+panel|(?:persona|spore)\s+config(?:uration)?|runtime\s+config(?:uration)?|current\s+config(?:uration)?|your\s+config(?:uration)?|the\s+config(?:uration)?|public\s+url|web\s+port|web_serve|model\s+routing|providers?|plugins?|hot\s+reload|browser\s+backend)\b/i.test(t);
      const settingsAction = /\b(check|inspect|read|show|list|see|view|tell|what(?:'s| is| are)?|current|configured|enabled|disabled|access)\b/i.test(t);
      const configFileIntent = /\b(config\s+file|file|repo|codebase|package\.json|tsconfig|vite|webpack|eslint|docker[-\s]?compose|ya?ml|json)\b/i.test(t);
      if (has('settings_read') && settingsTarget && settingsAction && !configFileIntent) {
        return 'settings_read';
      }

      return null;
    };

    const direct = detectFromText(text);
    if (direct) return direct;

    const retryIntent = /^(?:try\s+again|again|retry|retry\s+it|do\s+it|run\s+it|call\s+it|use\s+it|same(?:\s+thing)?|one\s+more(?:\s+time)?|yes(?:\s+please)?|yeah|yep|ok(?:ay)?|pair\s+it|approve\s+it|authorize\s+it|yes\s+pair\s+it|yes\s+approve\s+it|try\s+the\s+(?:actual\s+)?tool(?:\s+again)?)\.?$/i.test(text.trim());
    if (retryIntent && Array.isArray(opts.messages)) {
      // A bare "do it" / "yes" / "again" refers to the exchange it answers:
      // the latest assistant message and the user request before it. Walking
      // further back let any old message that happened to look like a tool
      // request (a filename plus the word "check") force an unrelated tool,
      // and the turn then ended silently when the model refused to call it.
      const seen = new Set();
      for (let i = opts.messages.length - 1; i >= 0 && seen.size < 2; i--) {
        const role = opts.messages[i]?.role;
        if (role !== 'user' && role !== 'assistant') continue;
        const previous = textFromMessage(opts.messages[i]);
        if (!previous.trim() || previous.trim().toLowerCase() === text.trim()) continue;
        if (seen.has(role)) continue;
        seen.add(role);
        const inherited = detectFromText(previous);
        if (inherited) return inherited;
      }
    }

    return null;
  }

  _buildPromptCallParts(systemPrompt, promptMode, opts = {}) {
    const staticPrompt = this._withRuntimeToolContract(
      this.graph.buildStaticPrompt(promptMode, opts),
      opts
    );
    if (systemPrompt && staticPrompt && systemPrompt.startsWith(staticPrompt)) {
      const dynamicContext = systemPrompt.length > staticPrompt.length
        ? systemPrompt.slice(staticPrompt.length)
        : null;
      return { staticPrompt, dynamicContext };
    }
    this.log?.debug?.('[prompt] Static prompt split skipped because static prompt is not a prefix of the full system prompt');
    return { staticPrompt: null, dynamicContext: null };
  }

  /**
   * Process an incoming message through the agent loop.
   * 
   * @param {Object} opts
   * @param {string} opts.content - Message content
   * @param {string} opts.channelId - Source chat ID
   * @param {string} opts.channelName - Source chat name
   * @param {string} opts.userId - Source user ID
   * @param {string} opts.userName - Discord display name
   * @param {string} opts.guildName - Guild name
   * @param {boolean} opts.isDm - Whether this is a DM
   * @param {Function} opts.onText - Callback for text chunks (streaming)
   * @param {Function} opts.onComplete - Callback when complete
   * @param {Function} opts.onError - Callback on error
   * @returns {Promise<Object>} Result with response text and usage
   */
  async processMessage(opts) {
    if (!this.client) {
      const msg = 'No LLM provider configured — set up a provider in the Manager and restart this agent.';
      this.log.error(msg);
      if (opts.onError) opts.onError(new Error(msg));
      return { text: msg, error: true };
    }

    const sessionKey = opts.sessionKey || this.sessions.constructor.buildKey(
      opts.channelId, opts.isDm, opts.userId
    );
    opts.sessionKey = sessionKey;

    const resolvedProfile = (opts.authProfile ? normalizeProfile(opts.authProfile) : null)
      || getSessionProfile(this.sessions, sessionKey)
      || 'personal';
    opts.authProfile = resolvedProfile;
    if (resolvedProfile !== 'personal') {
      const profileRouting = resolveProfileModelRouting(resolvedProfile);
      if (profileRouting) {
        opts.modelRoutingOverride = mergeModelRoutingOverrides(profileRouting, opts.modelRoutingOverride || null);
      }
    }

    // Turn gate for the private chatgpt-sub subscription. Computed here from
    // server-trusted turn fields — never from a client message field — and
    // stamped on THIS turn's opts only, so no other turn (a background wakeup,
    // a task result, another user, a sub-agent) can inherit it. Which model may
    // actually be sent is decided at call time from the turn's settings/profile
    // routing and the operator allowlist.
    const chatgptSubUser = getChatgptSubUser(this.config);
    if (chatgptSubUser && opts.interactive === true && opts.platform === 'web' && opts.trigger === 'dm' &&
        opts.userId === chatgptSubUser && isChatgptSubSessionKey(sessionKey, chatgptSubUser) &&
        (sessionKey === `dm:${chatgptSubUser}` ? opts.channelId === 'web:control-panel' : opts.channelId === `web:chat:${sessionKey.slice(`webchat:${chatgptSubUser}:`.length)}`) &&
        resolvedProfile === 'personal' && this.sessions.db && !this.sessions.db.prepare('SELECT 1 FROM sessions WHERE key = ?').get(sessionKey)) {
      this.sessions.ensureSession?.(sessionKey);
    }
    const subscriptionGate = resolveSubscriptionGate(this.sessions, {
      userId: opts.userId,
      platform: opts.platform,
      sessionKey,
      authProfile: resolvedProfile,
      interactive: opts.interactive === true,
      trigger: opts.trigger,
      config: this.config,
    });
    const ultraReply = this._handleUltraCommand(sessionKey, opts);
    if (ultraReply) return ultraReply;

    const effortReply = this._handleEffortCommand(sessionKey, opts);
    if (effortReply) return effortReply;

    // Prevent concurrent runs on same session
    if (this.activeRuns.has(sessionKey)) {
      this.log.warn(`Skipping concurrent run for session: ${sessionKey}`);
      return { text: null, skipped: true };
    }

    this.activeRuns.add(sessionKey);
    if (subscriptionGate) {
      opts._subscriptionGate = subscriptionGate;
      this.log.info(`[chatgpt-sub] ${sessionKey} may use the subscription on this turn (${subscriptionGate.authProfile})`);
    } else {
      delete opts._subscriptionGate;
    }
    this._idleCompactReset(sessionKey);

    const ac = new AbortController();
    const queueSignal = opts.queueJob?.signal || null;
    let onQueueAbort = null;
    opts._abortController = ac;
    opts._abortSignal = ac.signal;
    if (!this._activeAbortControllers) this._activeAbortControllers = new Map();
    this._activeAbortControllers.set(sessionKey, ac);

    if (queueSignal) {
      onQueueAbort = () => {
        if (!ac.signal.aborted) ac.abort(queueSignal.reason || new Error('queue job aborted'));
      };
      if (queueSignal.aborted) onQueueAbort();
      else queueSignal.addEventListener('abort', onQueueAbort, { once: true });
    }

    // Safety: if an aborted run hangs for >10s, force-release the session lock
    // so new messages aren't permanently blocked.
    let forceReleaseTimer = null;
    const onAbort = () => {
      forceReleaseTimer = setTimeout(() => {
        if (this.activeRuns.has(sessionKey)) {
          this.log.warn(`[abort] Force-releasing session ${sessionKey} after 10s timeout`);
          this.activeRuns.delete(sessionKey);
          this._activeAbortControllers.delete(sessionKey);
          // Clear the shared field only if it is still ours: another session may be running.
          if (this.tools._abortSignal === ac.signal) this.tools._abortSignal = null;
          // Notify any waiters (e.g. gateway retrying after abort)
          const fw = this._sessionWaiters.get(sessionKey);
          if (fw) { this._sessionWaiters.delete(sessionKey); for (const r of fw) r(); }
        }
      }, 10_000);
    };
    ac.signal.addEventListener('abort', onAbort, { once: true });

    // Per-session context so tool handlers (schedule_wakeup, task_create,
    // log_watch, ask_user, plan-mode gate) know who called them. This map is
    // keyed by sessionKey so it's safe under concurrent sessions. The tool
    // layer itself uses AsyncLocalStorage for the "which session is calling
    // RIGHT NOW" question — see tools.js:_execContext.
    if (!this.tools._sessionContexts) this.tools._sessionContexts = new Map();
    this.tools._sessionContexts.set(sessionKey, {
      channelId: opts.channelId,
      channelName: opts.channelName,
      userId: opts.userId,
      userName: opts.userName,
      userRole: opts.userRole || null,
      channelOwnerUser: opts.channelOwnerUser || null,
      channelOwnerRole: opts.channelOwnerRole || null,
      channelOwnerGraphSlug: opts.channelOwnerGraphSlug || null,
      channelBinding: opts.channelBinding || null,
      platform: opts.platform,
      messageTarget: opts.messageTarget || null,
      platformMeta: opts.platformMeta || null,
      modelRoutingOverride: opts.modelRoutingOverride || null,
      authProfile: opts.authProfile || 'personal',
      designContext: opts.designContext || null,
      allowedTools: Array.isArray(opts.allowedTools) ? opts.allowedTools : null,
      isDm: opts.isDm !== false,
      sessionKey,
      // Tool handlers that would make their own (paid) model call — e.g.
      // request_planner_advice — must be able to see that this turn carries a
      // chatgpt-sub gate and refuse.
      subscriptionGate: subscriptionGate || null,
    });

    try {
      return await this._runLoop(sessionKey, opts);
    } finally {
      if (queueSignal && onQueueAbort) {
        try { queueSignal.removeEventListener('abort', onQueueAbort); } catch {}
      }
      if (forceReleaseTimer) clearTimeout(forceReleaseTimer);
      this.activeRuns.delete(sessionKey);
      // The gate lives on this turn's opts only; drop the stamp so an opts
      // object reused by a later (e.g. background) turn can never inherit it.
      if (opts._subscriptionGate === subscriptionGate) delete opts._subscriptionGate;
      this._idleCompactArm(sessionKey);
      if (this.tools?._pendingSelfRestart) void this.tools._flushSelfRestart(sessionKey);
      this._activeAbortControllers.delete(sessionKey);
      if (ac.signal.aborted) {
        this._preservePendingInterjectionsOnAbort(sessionKey);
      }
      this._pendingInterjections.delete(sessionKey);
      if (this.tools._abortSignal === ac.signal) this.tools._abortSignal = null;
      // Clean up per-session tool context
      if (this.tools._sessionContexts) this.tools._sessionContexts.delete(sessionKey);
      // Kill any per-session log watches so subprocesses don't outlive sessions.
      if (typeof this.tools.killSessionLogWatches === 'function') {
        try { this.tools.killSessionLogWatches(sessionKey); } catch (e) { this.log.warn('[loop] this.tools.killSessionLogWatches failed: ' + e.message); }
      }
      // Reject any pending ask_user prompts for this session so the tool
      // handler doesn't hang forever.
      if (typeof this.tools.cancelSessionAskUser === 'function') {
        try { this.tools.cancelSessionAskUser(sessionKey); } catch (e) { this.log.warn('[loop] this.tools.cancelSessionAskUser failed: ' + e.message); }
      }
      // Notify any waiters (e.g. gateway retrying after abort)
      const waiters = this._sessionWaiters.get(sessionKey);
      if (waiters) { this._sessionWaiters.delete(sessionKey); for (const r of waiters) r(); }
    }
  }

  abortSession(channelId, isDm, userId) {
    return this.abortSessionKey(this.sessions.constructor.buildKey(channelId, isDm, userId));
  }

  abortSessionKey(sessionKey) {
    const ac = this._activeAbortControllers?.get(sessionKey);
    if (ac) {
      ac._userAbort = true;
      ac.abort();
      return true;
    }
    if (this._cleanupStaleInterruptedSession(sessionKey, 'stop-no-active')) return true;
    return false;
  }

  _cleanupStaleInterruptedSession(sessionKey, reason = 'stale-tool-tail') {
    try {
      if (!this.sessions?.hasDanglingAssistantToolUse?.(sessionKey)) return false;
      const stale = this.sessions.hasDanglingAssistantToolUse(sessionKey);
      if (!stale) return false;
      this.log.info(`[interrupt] Cleaning stale interrupted session ${sessionKey} (${reason})`);
      this._cleanSessionAfterAbort(sessionKey, { reason });
      return true;
    } catch (e) {
      this.log.warn(`[interrupt] Stale interrupted-session cleanup failed for ${sessionKey}: ${e.message}`);
      return false;
    }
  }

  /**
   * Inject a user message into an active session's loop.
   * The message will be picked up before the next _callLLM() iteration.
   * Returns false if the session isn't running or is already aborting.
   */
  interject(sessionKey, content, newOpts) {
    if (!this.activeRuns.has(sessionKey)) return false;
    const ac = this._activeAbortControllers?.get(sessionKey);
    if (!ac || ac.signal.aborted) return false; // Can't inject into a dying loop
    const arr = this._pendingInterjections.get(sessionKey) || [];
    // Items used to be raw strings. Now stored as {content, opts} so a
    // mode toggle (plan↔execute) carried by the new message can drive a
    // system-prompt rebuild on the next iteration. Old call sites that
    // pass just a string still work via the typeof-string fallback in
    // _injectPendingInterjections.
    arr.push({ content, opts: newOpts || null });
    this._pendingInterjections.set(sessionKey, arr);
    const modeNote = newOpts?.projectContext?.mode ? `, mode=${newOpts.projectContext.mode}` : '';
    this.log.info(`[interject] Queued interjection for session ${sessionKey} (${content.length} chars, ${arr.length} pending${modeNote})`);
    return true;
  }

  /**
   * Returns a promise that resolves when the given session is no longer in activeRuns.
   * Resolves immediately if the session is not currently active.
   */
  waitForSession(sessionKey) {
    if (!this.activeRuns.has(sessionKey)) return Promise.resolve();
    return new Promise(resolve => {
      const waiters = this._sessionWaiters.get(sessionKey) || [];
      waiters.push(resolve);
      this._sessionWaiters.set(sessionKey, waiters);
    });
  }

  _preservePendingInterjectionsOnAbort(sessionKey) {
    const queued = this._pendingInterjections.get(sessionKey);
    if (!(queued && queued.length > 0)) return 0;
    const items = queued.map(ij => typeof ij === 'string' ? { content: ij, opts: null } : ij);
    let saved = 0;
    for (const item of items) {
      let content = String(item?.content || '').trim();
      if (!content) continue;
      try {
        const blocks = this._buildMediaBlocks(item.opts || {});
        const savedPaths = blocks.length ? this._saveMediaToDisk(blocks) : [];
        if (savedPaths.length) content += `\n[Attached files saved to disk: ${savedPaths.join(', ')}]`;
        this.sessions.addMessage(sessionKey, 'user', content);
        saved++;
      } catch (e) {
        this.log.warn(`[abort] Failed to preserve queued interjection for ${sessionKey}: ${e.message}`);
      }
    }
    if (saved > 0) {
      this.log.info(`[abort] Preserved ${saved} queued interjection(s) for ${sessionKey}`);
    }
    return saved;
  }

  /**
   * The main agent loop — handles multi-turn tool use
   */
  async _runLoop(sessionKey, opts) {
    // Store per-session tool context so concurrent sessions (e.g. Spore Code + main chat)
    // don't corrupt each other. Tools read from _sessionContexts[sessionKey] when available.
    if (!this.tools._sessionContexts) this.tools._sessionContexts = new Map();
    this.tools._sessionContexts.set(sessionKey, {
      trigger: opts.trigger || null,
      channelId: opts.channelId || null,
      channelName: opts.channelName || null,
      platform: opts.platform || null,
      messageTarget: opts.messageTarget || null,
      platformMeta: opts.platformMeta || null,
      isDm: opts.isDm !== false,
      userMessage: opts.content || null,
      userName: opts.userName || null,
      userId: opts.userId || null,
      userRole: opts.userRole || null,
      channelOwnerUser: opts.channelOwnerUser || null,
      channelOwnerRole: opts.channelOwnerRole || null,
      channelOwnerGraphSlug: opts.channelOwnerGraphSlug || null,
      channelBinding: opts.channelBinding || null,
      sessionToken: opts.sessionToken || null,
      sessionCookieName: opts.sessionCookieName || null,
      projectContext: opts.projectContext || null,
      modelRoutingOverride: opts.modelRoutingOverride || null,
      authProfile: opts.authProfile || 'personal',
      abortSignal: opts._abortSignal || null,
      subscriptionGate: opts._subscriptionGate || null,
    });

    // Also set the legacy globals (for tools that haven't been updated to use _sessionContexts).
    // These are best-effort when multiple sessions run concurrently.
    this.tools._currentTrigger = opts.trigger || null;
    this.tools._currentChannelId = opts.channelId || null;
    this.tools._currentPlatform = opts.platform || null;
    this.tools._currentUserMessage = opts.content || null;
    this.tools._currentUserName = opts.userName || null;
    this.tools._currentUserId = opts.userId || null;
    this.tools._currentUserRole = opts.userRole || null;
    this.tools._currentSessionToken = opts.sessionToken || null;
    this.tools._currentSessionCookieName = opts.sessionCookieName || null;
    this.tools._currentAuthProfile = opts.authProfile || 'personal';
    this.tools._currentModelRoutingOverride = opts.modelRoutingOverride || null;
    // Capture so delegate_task can stash it onto the _delegatedTasks
    // entry; when the subagent finishes, _deliverTaskResult re-feeds
    // it into processMessage so the wake-up turn has the same Spore Code
    // project context (cwd, tools, tree) the agent saw at delegation.
    this.tools._currentProjectContext = opts.projectContext || null;
    this.tools._abortSignal = opts._abortSignal || null;

    const staleInterrupted = this._cleanupStaleInterruptedSession(sessionKey, 'new-turn-after-reconnect');

    // Plugin middleware: beforeIngest — observers see the incoming message
    // and session metadata before the agent starts processing.
    if (this._pluginManager) {
      for (const handler of this._pluginManager.getMiddleware('beforeIngest')) {
        try { await handler({ sessionKey, content: opts.content, trigger: opts.trigger, platform: opts.platform, userId: opts.userId, userName: opts.userName, channelId: opts.channelId }); } catch (e) { this.log.warn('[loop] beforeIngest handler failed: ' + e.message); }
      }
    }

    const dynamicOpts = {
      channelId: opts.channelId,
      channelName: opts.channelName,
      userId: opts.userId,
      userName: opts.userName,
      userRole: opts.userRole,
      userIsMember: typeof this.tools.isMemberSpeaker === 'function' ? this.tools.isMemberSpeaker({ userRole: opts.userRole, userId: opts.userId }) : false,
      channelOwnerUser: opts.channelOwnerUser || null,
      channelOwnerRole: opts.channelOwnerRole || null,
      channelOwnerGraphSlug: opts.channelOwnerGraphSlug || null,
      channelBinding: opts.channelBinding || null,
      guildName: opts.guildName,
      messageContent: opts.messageContent || opts.content,
      trigger: opts.trigger,
      platform: opts.platform,
      guildName: opts.guildName,
      isThread: opts.isThread,
      parentChannelName: opts.parentChannelName,
      messageId: opts.messageId,
      lazyToolSchemas: opts.lazyToolSchemas,
      modality: opts.modality || null,
      speakReply: !!opts.speakReply,
      webappStatus: this.tools?.gateway?.getWebappStatus?.() || null,
      clientCwd: opts.clientCwd || null,
      // Structured project metadata from Spore Code (cwd, git, tree, SPORE.md,
      // tools, mode). Routed into the system prompt by prompt-sections.js,
      // never into messages[]. Replaces the old "glue GatherContext onto
      // message content" path. See plan/spore-context.
      projectContext: opts.projectContext || null,
      designContext: opts.designContext || null,
      allowedTools: Array.isArray(opts.allowedTools) ? opts.allowedTools : null,
      authProfile: opts.authProfile || 'personal',
      modelRoutingOverride: opts.modelRoutingOverride || null,
    };

    const memoryEnvelope = this._resolveMemoryEnvelope(opts, dynamicOpts);
    if (memoryEnvelope) {
      opts.memoryEnvelope = memoryEnvelope;
      dynamicOpts.memoryEnvelope = memoryEnvelope;
      const ctx = this.tools._sessionContexts?.get(sessionKey);
      if (ctx) {
        ctx.memoryEnvelope = memoryEnvelope;
        ctx.projectContext = opts.projectContext || null;
        ctx.designContext = opts.designContext || null;
        ctx.allowedTools = Array.isArray(opts.allowedTools) ? opts.allowedTools : null;
      }
      this.tools._currentMemoryEnvelope = memoryEnvelope;
      if (memoryEnvelope.mode && memoryEnvelope.mode !== 'normal-chat') {
        this.log.info(`[memory] session=${sessionKey} mode=${memoryEnvelope.mode} write=${memoryEnvelope.writeScopes?.defaultSlug || memoryEnvelope.primarySlug || '(none)'} reads=${(memoryEnvelope.readScopes || []).map(s => s.slug).join(',')}`);
      }
    }

    const workflow = this.workflows?.ensureForTurn(sessionKey, opts);
    if (workflow) {
      const execTasks = opts.projectContext?.mode === 'execute'
        ? this.workflows.ensureExecutionTasks(sessionKey, {
            channelId: opts.channelId || null,
            userId: opts.userId || null,
          })
        : null;
      if (execTasks?.created?.length) {
        this._broadcastWorkflowTasks(sessionKey, opts, execTasks.created);
      }
      const workflowStatus = execTasks?.workflow || this.workflows.getStatus(sessionKey);
      dynamicOpts.workflowStatus = workflowStatus;
      opts.workflowStatus = workflowStatus;
      const ctx = this.tools._sessionContexts?.get(sessionKey);
      if (ctx) ctx.workflowStatus = workflowStatus;
      this._emitWorkflowStatus(opts, workflowStatus);
    }

    // Detect casual chat for lighter prompt mode
    const msgText = typeof opts.content === 'string' ? opts.content : '';
    const directTriggers = ['mention', 'reply', 'dm', 'task_complete'];
    // Casual = short conversational messages (greetings, reactions, simple questions).
    // Anything that sounds like a task/instruction is NOT casual.
    // Status/progress questions are NOT casual — they need recent context to answer.
    const hasTaskWords = /\b(file|code|write|read|edit|exec|run|build|deploy|install|script|create|generate|save|delete|fix|update|refactor|search|find|look\s?up|query|research|analyze|summarize|compare|explain|describe|list|show|add|remove|change|make|brand|ensure|set\s?up|configure|modify|replace|move|copy|send|fetch|download|upload|check|test|debug|implement|design|render|compile|parse|convert|merge|split|connect|disconnect|publish|schedule|cancel|approve|reject|assign|review|tone|adjust|tweak|polish|clean|improve|optimize|finish|complete|continue|proceed|resume|redo|undo|revert|restart|stop|pause|wrap\s?up|serve|host|share|put|post|drop|deliver|attach|play|record|stream|open|close|start|enable|disable|turn\s?on|turn\s?off|browse|browser|internet|website|webpage|url|zendriver|playwright)\b/i.test(msgText);
    const hasCapabilityWords = /\b(tool|tools|browser|browse|web|internet|website|webpage|url|zendriver|playwright|graph|nodes?|edges?|memory|memories|exec|shell|terminal|files?)\b/i.test(msgText);
    const hasStatusWords = /\b(status|progress|going|doing|happening|working\s+on|how.*going|how.*coming|update\s+on|where.*at|eta|done\s+yet|finished|ready)\b/i.test(msgText);
    const hasActiveTasks = this.tools?._delegatedTasks && [...this.tools._delegatedTasks.values()].some(t => t.status === 'running');
    // Stickiness: once a session has accumulated substantive coding work
    // (any prior tool_use in the conversation, or projectContext present),
    // a short follow-up like "do both" or "ok try that" is a CONTINUATION
    // — not a casual greeting. Without this, a 7-char direct-trigger
    // message with no task-words flipped isCasualChat=true and dropped
    // softBudget from 80k → 30k mid-session, triggering compaction on a
    // session the user thought was deep in a coding flow.
    let sessionHasToolUse = false;
    try {
      const recent = this.sessions?.getHistory?.(sessionKey, 30) || [];
      sessionHasToolUse = recent.some(m => {
        if (m.role !== 'assistant') return false;
        let c = m.content;
        if (typeof c === 'string') {
          try { c = JSON.parse(c); } catch { return false; }
        }
        return Array.isArray(c) && c.some(b => b?.type === 'tool_use');
      });
    } catch { /* best-effort; if we can't tell, fall through */ }
    const sessionIsSubstantive = sessionHasToolUse || !!opts.projectContext;
    const isCasualChat = directTriggers.includes(opts.trigger) && msgText.length < 200
      && !hasTaskWords && !(hasStatusWords && hasActiveTasks)
      && !hasCapabilityWords
      && !sessionIsSubstantive;
    const isDesignTurn = opts.memoryEnvelope?.mode === 'design-project-session' || opts.designContext?.projectSlug;
    const requestedPromptMode = String(opts.promptMode || '').trim();
    const promptMode = requestedPromptMode
      || (isDesignTurn
        ? (['slot-drafter', 'artboard-drafter'].includes(opts.designContext?.workerRole) ? 'design_worker' : 'design')
        : (isCasualChat ? 'chat' : 'full'));
    dynamicOpts.promptMode = promptMode;

    // beforeMessage lifecycle hook — plugins can inject per-turn data
    // into dynamicOpts before the prompt builds. Spore Code uses this to
    // upsert the per-(user, cwd) project node and surface
    // cachedProject* flags so its own Project Context prompt section
    // can reference the cached node id. Returns null if no plugin
    // handles it; merged into dynamicOpts below.
    let cachedProjectNodeId = null;
    let cachedProjectStale = false;
    let cachedProjectIsNew = false;
    let cachedProjectHasPriorSessions = false;
    let cachedProjectHasPriorActivity = false;
    let cachedProjectHasPriorMemory = false;
    const beforePatch = this._firePluginBeforeMessage(opts);
    if (beforePatch) {
      cachedProjectNodeId = beforePatch.cachedProjectNodeId || null;
      cachedProjectStale  = !!beforePatch.cachedProjectStale;
      cachedProjectIsNew  = !!beforePatch.cachedProjectIsNew;
      cachedProjectHasPriorSessions = !!beforePatch.cachedProjectHasPriorSessions;
      cachedProjectHasPriorActivity = !!beforePatch.cachedProjectHasPriorActivity;
      cachedProjectHasPriorMemory = !!beforePatch.cachedProjectHasPriorMemory;
    }

    // Build system prompt using async path (hybrid search + Enhanced Recall).
    // `let` (not `const`) so a mid-loop mode toggle via interjection can
    // rebuild it — see _injectPendingInterjections.
    const llmClient = this.tools?.llmClient || null;
    if (opts.platform === 'cli' && opts.projectContext) {
      if (!this._sessionProjectContexts) this._sessionProjectContexts = new Map();
      this._sessionProjectContexts.set(sessionKey, opts.projectContext);
    }

    const promptBuildOpts = {
      ...dynamicOpts,
      authProfile: opts.authProfile || 'personal',
      modelRoutingOverride: opts.modelRoutingOverride || null,
      promptMode,
      _llmClient: llmClient,
      cachedProjectNodeId,
      cachedProjectStale,
      cachedProjectIsNew,
      cachedProjectHasPriorSessions,
      cachedProjectHasPriorActivity,
      cachedProjectHasPriorMemory,
      postCompaction: !!this._postCompactionRefresh?.has(sessionKey),
    };
    if (promptBuildOpts.postCompaction) {
      this._postCompactionRefresh.delete(sessionKey);
    }
    let systemPrompt = await graphEvents.withGraph(
      this._graphEventScope(sessionKey, promptBuildOpts),
      () => this.graph.buildSystemPromptAsync(promptBuildOpts)
    );
    systemPrompt = this._withRuntimeToolContract(systemPrompt, dynamicOpts);
    systemPrompt = this._withUltraSection(systemPrompt, sessionKey, opts);
    // DEBUG: dump the assembled system prompt + tool list to disk so we can
    // inspect exactly what hit the model. Toggle with PERSONA_DEBUG_DUMP_PROMPT=1 (or SPORE_DEBUG_DUMP_PROMPT=1).
    if (process.env.PERSONA_DEBUG_DUMP_PROMPT === '1' || process.env.SPORE_DEBUG_DUMP_PROMPT === '1') {
      try {
        const fs = require('fs');
        const path = require('path');
        const dir = process.env.PERSONA_DEBUG_DUMP_DIR || process.env.SPORE_DEBUG_DUMP_DIR || '/data';
        const outFile = path.join(dir, 'last-prompt.txt');
        const toolList = (this.tools?.getToolDefinitions?.({
          ...dynamicOpts,
        }) || []).map(t => t.name);
        const dump = [
          `# trigger=${opts.trigger} platform=${opts.platform} promptMode=${promptMode}`,
          `# user=${opts.userId || ''} session=${sessionKey}`,
          `# tools (${toolList.length}): ${toolList.join(', ')}`,
          `# systemPrompt length: ${systemPrompt.length} chars`,
          `# tooling section present: ${systemPrompt.includes('### Tool Selection Rules')}`,
          `# web_search mentioned: ${systemPrompt.includes('web_search')}`,
          '',
          '── SYSTEM PROMPT ──',
          systemPrompt,
        ].join('\n');
        fs.writeFileSync(outFile, dump);
        this.log.info(`[debug] wrote system prompt to ${outFile} (${systemPrompt.length} chars, mode=${promptMode}, tooling=${systemPrompt.includes('### Tool Selection Rules')})`);
      } catch (e) {
        this.log.warn(`[debug] dump failed: ${e.message}`);
      }
    }
    // Plan-mode verification logging — confirms the QUESTIONS:/PLAN_READY
    // instructions actually reach the model. Counts marker occurrences
    // in the final assembled system prompt and warns if they're missing
    // when projectContext.mode === 'plan'.
    if (opts.platform === 'cli' && opts.projectContext?.mode === 'plan') {
      const has = {
        planHeader: systemPrompt.includes('## Plan Mode'),
        questionsMarker: systemPrompt.includes('QUESTIONS:'),
        planReadyMarker: systemPrompt.includes('PLAN_READY'),
        rulesHeader: systemPrompt.includes('RULES'),
      };
      const missing = Object.entries(has).filter(([_, v]) => !v).map(([k]) => k);
      if (missing.length > 0) {
        this.log.warn(`[plan-mode] system prompt MISSING markers: ${missing.join(', ')} | total prompt size: ${systemPrompt.length} bytes`);
      } else {
        this.log.info(`[plan-mode] system prompt OK — all 4 markers present, ${systemPrompt.length} bytes total`);
      }
    }
    // Split for prompt caching: static part can be cached by the API between calls.
    // opts forwarded so plugin-contributed prompt sections can branch on
    // platform / projectContext / sessionId without breaking the static cache
    // (plugin sections are computed fresh, not cached).
    let { staticPrompt, dynamicContext } = this._buildPromptCallParts(systemPrompt, promptMode, dynamicOpts);

    // 2. Add the user message to session history (text only — images are ephemeral)
    // Task completion messages are internal system prompts — don't pollute chat history
    // If this message follows an interruption, the new instruction takes priority
    const wasInterrupted = staleInterrupted || this._recentAborts?.delete(sessionKey) || false;

    if (['dm', 'mention', 'reply', 'chat', 'manual'].includes(String(opts.trigger || '').toLowerCase())) {
      untrustedGuard.turnStart(sessionKey, opts.content);
    }

    let userRowId = null;
    if (opts.trigger !== 'task_complete') {
      userRowId = this.sessions.addMessage(sessionKey, 'user', opts.content);
    }

    // 3. Get conversation history
    // The loop reads the compacted view: rows already summarised by an
    // earlier compaction come back as that summary, not as raw history.
    let messages = this.sessions.getHistory(sessionKey, null, { preserveThinking: true, compacted: true });
    if (userRowId && messages.length > 0 && messages[messages.length - 1]?.role === 'user' && !messageRowId(messages[messages.length - 1])) {
      attachMessageRowId(messages[messages.length - 1], userRowId);
    }
    this._restoreCompactionSummary(sessionKey);

    // For task_complete triggers, inject the completion content as an ephemeral user message
    // so the agent sees it but it doesn't persist in chat history
    if (opts.trigger === 'task_complete') {
      messages.push({ role: 'user', content: opts.content });
    }

    // 3.5. Attach multimodal inputs to the last user message.
    //      Images/audio/video are ephemeral in the prompt, but also saved to disk
    //      so tools (exec, delegate_task, browser, etc.) can access them.
    const mediaBlocks = this._buildMediaBlocks(opts);
    if (mediaBlocks.length > 0 && messages.length > 0) {
      const savedPaths = this._saveMediaToDisk(mediaBlocks);
      const attachInline = !this._hasDedicatedVlmTiers();
      const lastMsg = messages[messages.length - 1];
      if (lastMsg.role === 'user') {
        const pathNote = savedPaths.length
          ? `\n[Attached files saved to disk: ${savedPaths.join(', ')}]`
          : '';
        if (attachInline && typeof lastMsg.content === 'string') {
          lastMsg.content = [
            ...mediaBlocks,
            { type: 'text', text: lastMsg.content + pathNote },
          ];
        } else if (attachInline && Array.isArray(lastMsg.content)) {
          lastMsg.content = [
            ...mediaBlocks,
            ...lastMsg.content,
            ...(pathNote ? [{ type: 'text', text: pathNote.trim() }] : []),
          ];
        } else if (typeof lastMsg.content === 'string' && pathNote) {
          lastMsg.content = `${lastMsg.content}${pathNote}`;
        } else if (Array.isArray(lastMsg.content) && pathNote) {
          lastMsg.content = [...lastMsg.content, { type: 'text', text: pathNote.trim() }];
        }
      }
    }

    // 3.9. If this follows an interruption, prefix the user's new message with a priority signal.
    // This goes into the messages array (not session storage) so it's ephemeral.
    if (wasInterrupted && messages.length > 0) {
      const last = messages[messages.length - 1];
      if (last.role === 'user' && typeof last.content === 'string') {
        last.content = `[PRIORITY — The user interrupted your previous task. That task is CANCELLED. Focus ONLY on this new message:]\n\n${last.content}`;
      }
      this.log.info(`[interrupt] Priority framing injected for ${sessionKey}`);
    } else if ((opts.memoryEnvelope?.mode === 'design-project-session' || opts.designContext?.projectSlug) && messages.length > 1) {
      const last = messages[messages.length - 1];
      if (last.role === 'user' && typeof last.content === 'string' && !last.content.startsWith('[CURRENT DESIGN REQUEST')) {
        last.content = `[CURRENT DESIGN REQUEST - treat this latest user message as the active design brief. Use earlier project history, artifact history, and uploaded brand context only as supporting material. Do not continue an older eval case, artifact domain, or previous task unless this message asks for it.]\n\n${last.content}`;
      }
    } else if (opts.platform === 'cli' && opts.projectContext?.mode === 'execute' && messages.length > 1) {
      const last = messages[messages.length - 1];
      if (last.role === 'user' && typeof last.content === 'string' && !last.content.startsWith('[CURRENT REQUEST')) {
        last.content = `[CURRENT REQUEST — treat this latest user message as the active task. Use earlier history only as context; do not continue older tasks unless this message asks for it.]\n\n${last.content}`;
      }
    }

    // 4. Ensure messages alternate user/assistant properly
    messages = this._sanitizeMessages(messages);
    messages = this._sanitizeScopedToolHistory(messages, opts.allowedTools);
    messages = this._sanitizeMessages(messages);
    messages = this._compactVisualHistoryForModel(messages);

    // 4.5. Token-aware compaction: summarize old messages instead of dropping them.
    // We pick the active model FIRST so the budget tracks the model that will
    // actually run inference. Without this, a BUILDING turn (which routes to
    // plannerModel) would compact against normalModel's contextWindow and
    // throw away history the planner could happily hold. Mirrors the routing
    // logic at the start of the inference loop below.
    const isBuildingTurn = opts.projectContext?.mode === 'plan'
      && /^\s*\[BUILD_PLAN\]/.test(typeof opts.content === 'string' ? opts.content : '');
    // `let` because _maybeEscalateModel below reassigns it when a tool call
    // forces a tier bump (e.g. casual → planner mid-loop).
    let activeModel = isBuildingTurn
      ? ((opts.authProfile && opts.authProfile !== 'personal')
        ? (opts?.modelRoutingOverride?.config?.models?.planner || opts?.modelRoutingOverride?.models?.planner || this._modelForTier('normal', opts))
        : this._modelForTier('planner', opts))
      : isCasualChat
        ? this._modelForTier('casual', opts)
        : this._modelForTier('normal', opts);
    messages = this._stripThinkingBlocksForModel(messages, activeModel, opts);
    const _modelLimit = this._lookupModelLimit(activeModel, opts.modelRoutingOverride);
    const contextWindow = (_modelLimit?.contextWindow && Number(_modelLimit.contextWindow) > 0)
      ? Number(_modelLimit.contextWindow)
      : DEFAULT_CONTEXT_WINDOW;
    const configuredCeiling = (_modelLimit?.compactAt && Number(_modelLimit.compactAt) > 0)
      ? Number(_modelLimit.compactAt)
      : Math.floor(contextWindow * CTX_HARD_CEILING_FRACTION);
    let hardCeiling = Math.min(
      contextWindow,
      configuredCeiling && configuredCeiling > 0
        ? configuredCeiling
        : Math.floor(contextWindow * CTX_HARD_CEILING_FALLBACK)
    );
    // Operator-pinned absolute hardCeiling override (Settings → Agent →
    // Context budgets). Caps below the model-derived ceiling so
    // operators can force tighter compaction on a session-by-session
    // basis without touching per-model contextWindow entries.
    const _absoluteCeiling = Number(this.config.compactTokenThreshold);
    if (Number.isFinite(_absoluteCeiling) && _absoluteCeiling > 0) {
      hardCeiling = Math.min(hardCeiling, _absoluteCeiling);
    }
    if (!_modelLimit?.contextWindow) {
      this.log.debug(`[budget] No modelLimits entry for ${activeModel || '(no model)'}; falling back to ${contextWindow.toLocaleString()}-token default. Set per-model context in Settings → Providers to scale budgets correctly.`);
    }
    let systemTokens = this._estimateTokens(systemPrompt);
    let msgTokens = this._estimateMessageTokens(messages);

    // Complexity-aware message budget: casual chat gets a tight budget so
    // simple greetings don't drag 30K of history. Complex requests get more
    // room. The hard ceiling stays as a safety cap for multi-iteration loops.
    //
    // Both soft budgets scale with the model's actual context window. The
    // 30k/80k defaults were sized for 200k Sonnet/Haiku — fixed values
    // would compact a 1M-context Opus 4.7 session at ~3-8% of capacity,
    // dropping mid-session state the model could easily hold in working
    // memory. We take the MAX of the configured floor and a percentage
    // of contextWindow so:
    //   - small-context models (Sonnet 200k) keep their historic 30k/80k
    //     behavior (200k * 5%/20% = 10k/40k, both below the floor),
    //   - large-context models (Opus 4.7 1M) get 50k/200k respectively,
    //     letting deep coding sessions accumulate state appropriate to
    //     the model's reach.
    // Operators can still pin explicit budgets via casualMessageBudget /
    // complexMessageBudget; setting either to 0 disables the floor.
    // Resolution: pinned config field → effort preset → in-source floor.
    const eff = effortDefaults(this.config);
    const casualFloor  = this.config.casualMessageBudget  ?? eff.casualMessageBudget  ?? SOFT_BUDGET_FLOOR_CASUAL;
    const complexFloor = this.config.complexMessageBudget ?? eff.complexMessageBudget ?? SOFT_BUDGET_FLOOR_COMPLEX;
    const ctxScaledCasual  = Math.floor(contextWindow * CTX_SOFT_BUDGET_CASUAL);
    const ctxScaledComplex = Math.floor(contextWindow * CTX_SOFT_BUDGET_COMPLEX);
    const casualBudget  = Math.max(casualFloor,  ctxScaledCasual);
    const complexBudget = Math.max(complexFloor, ctxScaledComplex);
    const softBudget = isCasualChat ? casualBudget : complexBudget;
    // Remembered for idle compaction, which runs outside any turn. The larger
    // budget is kept so one casual message does not shrink a working session.
    this._rememberSessionBudget(sessionKey, {
      softBudget: Math.max(softBudget, complexBudget),
      systemTokens,
      hardCeiling,
      sessionId: opts.channelId || sessionKey,
      platform: opts.platform || null,
      userId: opts.userId || null,
      userName: opts.userName || null,
      memoryEnvelope: opts.memoryEnvelope || null,
    });

    // Compaction point: apply the deferred tool-result truncation first and
    // compact only if that is not enough. A no-op below the soft budget, so
    // earlier messages stay byte-stable from turn to turn.
    // A turn must not START inside the pressure zone just under the hard
    // ceiling: there the model is told to stop using tools, so it would end
    // the turn early every time while compaction never became due.
    const preTurnCeiling = Math.floor(hardCeiling * CTX_PRESSURE_URGENT);
    if (msgTokens > softBudget || systemTokens + msgTokens > preTurnCeiling) {
      if (this._flushDeferredHistory(sessionKey, messages, 'pre-turn')) {
        msgTokens = this._estimateMessageTokens(messages);
      }
    }

    // Helper to rebuild the system prompt with full project context right
    // after a compaction so the post-compaction model immediately re-anchors
    // on the project tree, SPORE.md, and git state even if cached memory
    // previously elided them.
    const refreshSystemPromptAfterCompaction = async () => {
      if (opts.platform !== 'cli' || !opts.projectContext) return;
      try {
        const refreshedOpts = {
          ...promptBuildOpts,
          projectContext: opts.projectContext,
          postCompaction: true,
        };
        let rebuilt = await graphEvents.withGraph(
          this._graphEventScope(sessionKey, refreshedOpts),
          () => this.graph.buildSystemPromptAsync(refreshedOpts)
        );
        rebuilt = this._withRuntimeToolContract(rebuilt, dynamicOpts);
        rebuilt = this._withUltraSection(rebuilt, sessionKey, opts);
        systemPrompt = rebuilt;
        ({ staticPrompt, dynamicContext } = this._buildPromptCallParts(systemPrompt, promptMode, dynamicOpts));
        systemTokens = this._estimateTokens(systemPrompt);
        this._postCompactionRefresh?.delete(sessionKey);
      } catch (e) {
        this.log.warn(`[compaction] post-compaction prompt refresh failed: ${e.message}`);
      }
    };

    if (msgTokens > softBudget) {
      // Compact well below the budget, not just under it. Landing exactly on
      // the budget meant the very next turn crossed it again, so a long
      // session summarised a few more messages on every turn.
      const targetMsgTokens = Math.min(
        Math.floor(softBudget * COMPACT_TARGET_FRACTION),
        hardCeiling - systemTokens - RESPONSE_HEADROOM_TOKENS,
      );
      messages = await this._compactHistory(sessionKey, messages, targetMsgTokens, opts.onStatus, {
        systemTokens,
        beforeMessageTokens: msgTokens,
        limitTokens: systemTokens + softBudget,
        reason: isCasualChat ? 'casual' : 'complex',
        sessionId: opts.channelId || sessionKey,
        platform: opts.platform || null,
        userId: opts.userId || null,
        userName: opts.userName || null,
        memoryEnvelope: opts.memoryEnvelope || null,
        authProfile: opts.authProfile || 'personal',
        modelRoutingOverride: opts.modelRoutingOverride || null,
      });
      messages = this._sanitizeMessages(messages);
      await refreshSystemPromptAfterCompaction();
      this.log.info(`[compaction] ${isCasualChat ? 'casual' : 'complex'} ${msgTokens} → ~${targetMsgTokens} msg tokens`);
    } else if (systemTokens + msgTokens > preTurnCeiling) {
      const targetMsgTokens = Math.max(1, Math.min(
        hardCeiling - systemTokens - RESPONSE_HEADROOM_TOKENS,
        Math.floor((hardCeiling - systemTokens) * COMPACT_TARGET_FRACTION),
      ));
      messages = await this._compactHistory(sessionKey, messages, targetMsgTokens, opts.onStatus, {
        systemTokens,
        beforeMessageTokens: msgTokens,
        limitTokens: hardCeiling,
        reason: 'hard-ceiling',
        sessionId: opts.channelId || sessionKey,
        platform: opts.platform || null,
        userId: opts.userId || null,
        userName: opts.userName || null,
        memoryEnvelope: opts.memoryEnvelope || null,
        authProfile: opts.authProfile || 'personal',
        modelRoutingOverride: opts.modelRoutingOverride || null,
      });
      messages = this._sanitizeMessages(messages);
      await refreshSystemPromptAfterCompaction();
      this.log.info(`[compaction] hard-ceiling ${msgTokens} → ~${targetMsgTokens} msg tokens`);
    }

    // 5. Run inference loop (may include tool calls)
    let totalUsage = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
    let finalText = '';
    let lastSentIntermediate = '';
    let iterations = 0;
    let apiRetries = 0;
    let sessionRecoveredThisCall = false;
    let contextOverflowRecoveredThisCall = false;
    let loopBroken = false;
    let hitRoundCap = false;
    let delegatedThisTurn = false;
    let responseRepair = null;
    let workflowRepairAttempts = 0;
    let workflowRepairReason = null;
    let plannerFinalReviewAttempts = 0;
    let rawToolMarkupRepairAttempts = 0;
    let followupGuardRetries = 0;
    let noReplyRetries = 0;
    const leanHarness = harness.isLean(this.config);
    const triforceHarness = harness.isTriforce(this.config);
    const leanTurnStartedAt = Date.now();
    const turnToolCalls = [];          // every tool call this turn, full input
    const verifyNudgeFired = new Set();
    const triforceState = triforceHarness
      ? triforce.createTurnState({ maxFixRounds: this.config.triforceMaxFixRounds })
      : null;
    let nextIterationToolsOverride = null;

    // Collect tool call summaries for the learner (procedural knowledge)
    const toolLog = [];

    const isLull = opts.trigger === 'lull';
    const isDirect = directTriggers.includes(opts.trigger);
    const lullMaxIter = this.config.lullMaxIterations || eff.lullMaxIterations;
    const requestedMaxIterations = Math.round(Number(opts.maxIterations));
    const safetyCeiling = Number.isFinite(requestedMaxIterations) && requestedMaxIterations > 0
      ? Math.max(1, Math.min(200, requestedMaxIterations))
      : (this.config.loopDetection?.ceiling || 50);
    // Tiered iteration caps: chat/DM gets a tighter leash than proactive/continuation
    const dmMaxIter = this.config.dmMaxIterations || eff.dmMaxIterations;
    const isCliExecuteTurn = opts.platform === 'cli' && opts.projectContext?.mode === 'execute';
    const chatMaxIter = isDirect && !isCliExecuteTurn ? dmMaxIter : safetyCeiling;
    const activeIterationCeiling = isLull ? lullMaxIter : chatMaxIter;
    const configuredBudgetPressureAt = this.config.loopDetection?.budgetPressure || eff.loopDetectionBudgetPressure;
    const budgetPressureAt = isCliExecuteTurn
      ? Math.max(configuredBudgetPressureAt, Math.floor(activeIterationCeiling * 0.8))
      : configuredBudgetPressureAt;
    let budgetHintSent = false;
    let tokenBudgetWarned = false;
    let contextPressureLevel = 0; // 0=ok, 1=caution(70%), 2=urgent(90%)
    let midTurnCompactions = 0;

    // Loop detection state (local to this invocation)
    const loopTracker = { history: [], maxHistory: 20 };

    // 3-tier model escalation: casual → normal → planner
    // Full toolset is always provided (stripping tools causes denial of capabilities).
    // Escalation happens on tool_use: casual→normal on first tools, normal→planner on next.
    //
    // Special case: the BUILDING turn of the Spore Code multi-turn plan flow
    // synthesizes a structured plan from a prior RESEARCH_DONE block.
    // It typically does no tool calls (which means the delegate_task
    // escalation never fires) but it's THE highest-leverage turn —
    // its output gets reviewed and approved by the user, then drives
    // every execute-mode turn that follows. Bias it toward plannerModel
    // up-front rather than relying on the tool-call escalation path.
    // No-op when all tiers point to the same model (single-provider
    // deployments); kicks in automatically the moment plannerModel
    // diverges from normalModel.
    // activeModel + isBuildingTurn are computed earlier alongside the
    // budget calc so the same model drives both. Just log routing here.
    if (isBuildingTurn) {
      this.log.info(`[routing] BUILDING turn → planner (${activeModel})`);
    }
    const scopedToolNames = Array.isArray(opts.allowedTools)
      ? opts.allowedTools.map(name => String(name || '').trim()).filter(Boolean)
      : null;
    let chatTools = null;
    const lazyToolSchemas = this._lazyToolSchemasEnabled({
      ...opts,
      content: opts.content,
    });
    let lazyToolState = null;
    let forcedToolName = opts.forceToolName && this._runtimeToolNames(opts).includes(opts.forceToolName)
      ? opts.forceToolName
      : null;
    // Guessing a required tool from the wording of the message is off unless
    // `forceToolOnIntent` is set. With tool_choice forced, a wrong guess ("do
    // it" read as a browser request) left the model unable to answer and the
    // turn ended with no reply. The model picks its own tools by default;
    // callers that really need one tool pass opts.forceToolName.
    if (!forcedToolName && this.config.forceToolOnIntent === true) forcedToolName = this._detectForcedToolNameForIntent(opts.toolIntentContent || opts.content, {
      platform: opts.platform,
      trigger: opts.trigger,
      projectContext: opts.projectContext,
      memoryEnvelope: opts.memoryEnvelope,
      designContext: opts.designContext,
      allowedTools: opts.allowedTools,
      promptMode,
      sessionKey,
      channelId: opts.channelId,
      messages,
    });
    if (forcedToolName) {
      this.log.info(`[agent] Explicit tool intent detected — forcing first turn to use ${forcedToolName}`);
    }
    // A chatgpt-sub turn cannot carry a forced tool_choice (the provider
    // rejects it), and the forced-tool retry/failure machinery below would turn
    // "the model answered in prose" into a dead turn. Drop the force here and
    // tell the user; _callLLMOnce refuses to force on such a turn as well.
    if (forcedToolName && this._isSubscriptionTurn(activeModel, opts)) {
      const skippedTool = forcedToolName;
      this.log.info(`[agent] Not forcing ${skippedTool}: the chat is pinned to a subscription model`);
      forcedToolName = null;
      if (typeof opts.onStatus === 'function') {
        try {
          opts.onStatus({
            type: 'forced_tool_skipped',
            tool: skippedTool,
            reason: 'subscription_turn',
            detail: `${skippedTool} could not be forced on this chat's pinned subscription model; the model picks its own tools.`,
          });
        } catch { /* best-effort UI callback */ }
      }
    }
    if (scopedToolNames?.length) {
      chatTools = this._toolDefinitionsByName(scopedToolNames, opts) || [];
      this.log.info(`[tools] Scoped schemas for ${sessionKey}: ${chatTools.map(t => t.name).join(', ') || '(none)'} (${chatTools.length} schemas)`);
      if (typeof opts.onStatus === 'function') {
        try {
          opts.onStatus({
            type: 'tools:scoped',
            sessionKey,
            tools: chatTools.map(t => t.name).sort(),
            schemaCount: chatTools.length,
          });
        } catch { /* best-effort UI callback */ }
      }
    } else if (lazyToolSchemas) {
      const inferred = this._inferLazyToolSelection(opts.content, opts);
      lazyToolState = this._mergeLazyToolState(null, inferred);
      if (forcedToolName) lazyToolState.tools.add(forcedToolName);
      chatTools = this._getLazyToolDefinitions(opts, lazyToolState);
      this.log.info(`[tools] Lazy schemas enabled for ${sessionKey}: ${this._lazySelectionLabel(lazyToolState)} (${chatTools.length} schemas)`);
      if (typeof opts.onStatus === 'function') {
        try {
          opts.onStatus({
            type: 'tools:lazy',
            sessionKey,
            mode: 'initial',
            packs: [...lazyToolState.packs].sort(),
            tools: [...lazyToolState.tools].sort(),
            schemaCount: chatTools.length,
          });
        } catch { /* best-effort UI callback */ }
      }
    }

    const abortSignal = opts._abortSignal;

    if (this.learner) this.learner.setLLMBusy(true);

    let forcedToolNoopRetries = 0;
    let forcedToolFailure = null;

    while (iterations < safetyCeiling) {
      iterations++;
      const toolsOverriddenThisIteration = nextIterationToolsOverride !== null;
      let iterationTools = toolsOverriddenThisIteration ? nextIterationToolsOverride : chatTools;
      iterationTools = this._applyScopedToolTurnLimits(iterationTools, toolLog, opts);
      nextIterationToolsOverride = null;

      if (opts.queueJob?.shouldYield?.()) {
        this.log.info(`[queue] Yielding ${sessionKey} before iteration ${iterations} for higher-priority work`);
        if (this.learner) this.learner.setLLMBusy(false);
        return { text: null, yielded: true, iterations: iterations - 1, sessionKey };
      }

      if (abortSignal?.aborted) {
        this.log.info(`[abort] Session ${sessionKey} aborted by user after ${iterations - 1} iterations`);
        loopBroken = true;
        break;
      }

      // Lull triggers get a simple hard cap
      if (isLull && iterations > lullMaxIter) {
        this.log.warn(`Lull hit max iterations (${lullMaxIter}) for session ${sessionKey}`);
        break;
      }

      // DM/mention/reply: hard cap to prevent runaway tool usage
      if (isDirect && !isCliExecuteTurn && iterations > chatMaxIter) {
        this.log.warn(`Chat hit max iterations (${chatMaxIter}) for session ${sessionKey} — forcing response`);
        // Without this the turn ends with no reply at all: the forced summary below only runs for a broken loop.
        loopBroken = true;
        hitRoundCap = true;
        break;
      }

      // Progressive context pressure warnings tied to the actual
      // compaction trigger — whichever fires first, softBudget (message-only,
      // converted to total tokens by adding systemTokens) or hardCeiling.
      // Without this, warnings fire at 70/90% of hardCeiling but pre-turn
      // compaction can fire earlier on softBudget, so "compaction imminent"
      // would lie.
      const compactionThreshold = Math.min(softBudget + systemTokens, hardCeiling);
      const cautionAt = Math.floor(compactionThreshold * CTX_PRESSURE_CAUTION);
      const urgentAt  = Math.floor(compactionThreshold * CTX_PRESSURE_URGENT);
      const currentTokens = systemTokens + msgTokens;
      if (contextPressureLevel < 2 && currentTokens > urgentAt) {
        contextPressureLevel = 2;
        tokenBudgetWarned = true;
        this.log.warn(`[budget] URGENT: ${currentTokens.toLocaleString()}/${compactionThreshold.toLocaleString()} tokens (${Math.round(currentTokens/compactionThreshold*100)}%) — compaction imminent`);
        const wfStatus = this.workflows?.recordContextPressure?.(sessionKey, {
          level: contextPressureLevel,
          totalTokens: currentTokens,
          limitTokens: compactionThreshold,
          usedPercent: Math.round(currentTokens / Math.max(1, compactionThreshold) * 100),
        });
        if (wfStatus) {
          opts.workflowStatus = wfStatus;
          const ctx = this.tools?._sessionContexts?.get(sessionKey);
          if (ctx) ctx.workflowStatus = wfStatus;
          this._emitWorkflowStatus(opts, wfStatus);
        }
      } else if (contextPressureLevel < 1 && currentTokens > cautionAt) {
        contextPressureLevel = 1;
        this.log.info(`[budget] Caution: ${currentTokens.toLocaleString()}/${compactionThreshold.toLocaleString()} tokens (${Math.round(currentTokens/compactionThreshold*100)}%) — approaching compaction`);
        const wfStatus = this.workflows?.recordContextPressure?.(sessionKey, {
          level: contextPressureLevel,
          totalTokens: currentTokens,
          limitTokens: compactionThreshold,
          usedPercent: Math.round(currentTokens / Math.max(1, compactionThreshold) * 100),
        });
        if (wfStatus) {
          opts.workflowStatus = wfStatus;
          const ctx = this.tools?._sessionContexts?.get(sessionKey);
          if (ctx) ctx.workflowStatus = wfStatus;
          this._emitWorkflowStatus(opts, wfStatus);
        }
      }

      this.log.debug(`Agent iteration ${iterations}, messages: ${messages.length}, sysPromptLen: ${systemPrompt.length}`);

      try {
        // Plugin middleware: beforeInference
        if (this._pluginManager) {
          for (const handler of this._pluginManager.getMiddleware('beforeInference')) {
            try { await handler({ systemPrompt, messages, iteration: iterations }); } catch (e) { this.log.warn('[loop] handler failed: ' + e.message); }
          }
        }

        // Pending interjections (extracted to keep _runLoop slim).
        // Returns updated iterations + a possibly-rebuilt systemPrompt
        // when the interjection arrived with a different mode (e.g.
        // user toggled /plan during a streaming execute turn).
        const ijResult = await this._injectPendingInterjections(sessionKey, messages, opts, iterations, {
          systemPrompt,
          dynamicOpts,
          promptMode,
          llmClient,
          cachedProjectNodeId,
          cachedProjectStale,
          cachedProjectIsNew,
          cachedProjectHasPriorSessions,
          cachedProjectHasPriorActivity,
          cachedProjectHasPriorMemory,
        });
        iterations = ijResult.iterations;
        if (ijResult.systemPrompt && ijResult.systemPrompt !== systemPrompt) {
          systemPrompt = ijResult.systemPrompt;
          ({ staticPrompt, dynamicContext } = this._buildPromptCallParts(systemPrompt, promptMode, dynamicOpts));
          systemTokens = this._estimateTokens(systemPrompt);
        }
        msgTokens = this._estimateMessageTokens(messages);

        const totalBudgetLimit = Math.min(
          softBudget ? softBudget + systemTokens : Infinity,
          hardCeiling || Infinity,
          contextWindow || Infinity,
        );
        const tokenState = {
          systemTokens,
          messageTokens: msgTokens,
          totalTokens: systemTokens + msgTokens,
          softBudget,
          hardCeiling,
          contextWindow,
          usedPercent: Math.max(0, Math.min(999, Math.round(((systemTokens + msgTokens) / Math.max(1, totalBudgetLimit)) * 100))),
        };
        let callStaticPrompt = staticPrompt;
        let callDynamicContext = dynamicContext;
        let plannerAdviceForTrace = null;
        let plannerAdviceContextText = '';
        const authProfileForPlanner = opts.authProfile || 'personal';
        const profilePlannerOverride = opts?.modelRoutingOverride?.config?.models?.planner
          || opts?.modelRoutingOverride?.config?.models?.['models.planner']
          || opts?.modelRoutingOverride?.models?.planner
          || opts?.modelRoutingOverride?.models?.['models.planner']
          || null;
        const activeModelForAdvisor = activeModel || this.config.model || null;
        // The advisor's own client call carries no interactive authorization,
        // so its model is resolved with the subscription denied outright. A
        // planner tier that resolves to nothing else simply skips the advisor.
        let plannerModel = null;
        try {
          plannerModel = this._sanitizeModel(
            authProfileForPlanner !== 'personal'
              ? profilePlannerOverride
              : (this._modelForTier('planner', { ...opts, strict: true, denySubscription: true }) || this.config.plannerModel || null),
            { ...opts, denySubscription: true },
            'the planner advisor'
          );
        } catch (e) {
          this.log.warn(`[planner-advisor] ${e.message}`);
        }
        try {
          // A chatgpt-sub turn skips the advisor rather than routing advice
          // through a client call that carries no interactive authorization.
          const advisor = this._isSubscriptionTurn(activeModel, opts)
            ? { skipped: true, reason: 'subscription_turn' }
            : await this.plannerAdvisor.advise({
            sessionKey,
            opts,
            client: this.client,
            abortSignal,
            messages,
            systemPrompt,
            activeModel: activeModelForAdvisor,
            plannerModel,
            isCasualChat,
            iteration: iterations,
            toolLog,
            tokenState,
            workflowStatus: opts.workflowStatus || null,
          });
          if (advisor?.skipped) {
            if (advisor.reason && !['no_trigger', 'already_advised', 'cooldown', 'casual'].includes(advisor.reason)) {
              this._emitPlannerAdvisorStatus(opts, {
                type: 'planner:skipped',
                reason: advisor.reason,
                model: plannerModel,
                activeModel: activeModelForAdvisor,
              });
              this.workflows?.recordPlannerAdvisorEvent?.(sessionKey, {
                status: 'skipped',
                phase: 'pre_turn',
                reason: advisor.reason,
                reasons: advisor.reasons || [],
                model: plannerModel,
                activeModel: activeModelForAdvisor,
              });
            }
          } else if (advisor?.advice) {
            plannerAdviceForTrace = {
              reasons: advisor.reasons || [],
              model: advisor.plannerModel || plannerModel,
              elapsedMs: advisor.elapsedMs || 0,
              inputTokens: advisor.usage?.input_tokens || 0,
              outputTokens: advisor.usage?.output_tokens || 0,
              preview: String(advisor.rendered || '').replace(/\s+/g, ' ').slice(0, 300),
              escalate: !!advisor.escalate,
              fallback: !!advisor.fallback,
              malformed: !!advisor.malformed,
            };
            plannerAdviceContextText = advisor.rendered || '';
            callDynamicContext = [dynamicContext, advisor.rendered].filter(Boolean).join('\n\n');
            this.log.info(`[planner-advisor] advice for ${sessionKey}: ${(advisor.reasons || []).join(',')} (${advisor.elapsedMs || 0}ms, escalate=${!!advisor.escalate})`);
            this._emitPlannerAdvisorStatus(opts, {
              type: 'planner:advice',
              reasons: advisor.reasons || [],
              model: advisor.plannerModel || plannerModel,
              activeModel: activeModelForAdvisor,
              elapsedMs: advisor.elapsedMs || 0,
              usage: advisor.usage || null,
              preview: plannerAdviceForTrace.preview,
              escalate: !!advisor.escalate,
              fallback: !!advisor.fallback,
              malformed: !!advisor.malformed,
            });
            this.workflows?.recordPlannerAdvisorEvent?.(sessionKey, {
              status: 'advice',
              phase: 'pre_turn',
              reasons: advisor.reasons || [],
              model: advisor.plannerModel || plannerModel,
              activeModel: activeModelForAdvisor,
              elapsedMs: advisor.elapsedMs || 0,
              usage: advisor.usage || null,
              preview: plannerAdviceForTrace.preview,
              fallback: !!advisor.fallback,
              malformed: !!advisor.malformed,
              rawPreview: advisor.rawText || null,
            });
            if (advisor.escalate && plannerModel && (authProfileForPlanner === 'personal' || !!profilePlannerOverride)) {
              activeModel = plannerModel;
              this.log.info(`[planner-advisor] escalating ${sessionKey} to planner (${plannerModel})`);
              this._emitPlannerAdvisorStatus(opts, {
                type: 'planner:escalated',
                reasons: advisor.reasons || [],
                model: plannerModel,
                previousModel: activeModelForAdvisor,
              });
            }
          }
        } catch (e) {
          this.log.warn(`[planner-advisor] advice failed for ${sessionKey}: ${e.message}`);
          this._emitPlannerAdvisorStatus(opts, {
            type: 'planner:skipped',
            reason: 'error',
            error: e.message,
            model: plannerModel,
            activeModel: activeModelForAdvisor,
          });
        }

        const iterModel = activeModel || this.config.plannerModel;
        const resolvedIterModel = this.client?.resolveModel?.({
          model: iterModel,
          messages,
          tools: iterationTools,
        }) || iterModel;

        const iterStart = Date.now();
        const contextToolDefinitions = toolsOverriddenThisIteration
          ? (Array.isArray(iterationTools) ? iterationTools : [])
          : (chatTools || this._getContextToolDefinitions({
            platform: opts.platform,
            projectContext: opts.projectContext,
            trigger: opts.trigger,
          }));
        const toolsMode = toolsOverriddenThisIteration
          ? (Array.isArray(iterationTools) && iterationTools.length === 0 ? 'none' : 'override')
          : (lazyToolSchemas ? `lazy:${this._lazySelectionLabel(lazyToolState)}` : (chatTools ? 'chat' : 'full'));
        const traceSystemPrompt = plannerAdviceContextText
          ? [systemPrompt, plannerAdviceContextText].filter(Boolean).join('\n\n')
          : systemPrompt;
        const traceSystemTokens = plannerAdviceContextText
          ? this._estimateTokens(traceSystemPrompt)
          : systemTokens;
        const contextTrace = this._buildContextTrace({
          sessionKey,
          iteration: iterations,
          model: resolvedIterModel,
          messages,
          systemPrompt: traceSystemPrompt,
          staticPrompt: callStaticPrompt,
          dynamicContext: callDynamicContext,
          systemTokens: traceSystemTokens,
          msgTokens,
          contextWindow,
          hardCeiling,
          softBudget,
          toolsMode,
          toolDefinitions: contextToolDefinitions,
          opts,
          plannerAdvice: plannerAdviceForTrace,
        });
        this._emitContextTrace(contextTrace, opts);
        this.log.info(`[agent] Iter ${iterations} starting — model=${resolvedIterModel}, msgs=${messages.length}, tools=${toolsMode}, ctx=${contextTrace.totalTokens}/${contextTrace.limitTokens} (${contextTrace.usedPercent}%), tail=${contextTrace.tail.map(m => `${m.index}:${m.role}:${m.tokens}`).join(',')}`);

        const forceToolNameForIteration = forcedToolName;
        const deferWorkflowText = this._shouldDeferWorkflowText(sessionKey, opts);
        let deferredText = '';
        const streamText = (delta) => {
          if (!delta || !opts.onTextDelta) return;
          try { opts.onTextDelta(delta); } catch { /* silent: best-effort UI callback */ }
        };
        const iterOnTextDelta = (deferWorkflowText || forceToolNameForIteration)
          ? (delta) => { deferredText += delta || ''; }
          : this._holdBackNoReply(opts.onTextDelta);

        const response = await this._callLLM(systemPrompt, messages, {
          staticPrompt: callStaticPrompt,
          dynamicContext: callDynamicContext,
          onTextDelta: iterOnTextDelta,
          onThinkingDelta: opts.onThinkingDelta,
          onToolUse: opts.onToolUse,
          onStatus: opts.onStatus,
          tools: iterationTools,
          model: activeModel,
          platform: opts.platform,
          authProfile: opts.authProfile || 'personal',
          modelRoutingOverride: opts.modelRoutingOverride || null,
          channelName: opts.channelName,
          channelId: opts.channelId,
          trigger: opts.trigger,
          sessionKey,
          projectContext: opts.projectContext,
          forceToolName: forceToolNameForIteration,
          abortSignal,
          // This turn's chatgpt-sub gate, so the call can be authorized (and
          // re-checked) at call time. Never inherited by another turn.
          _subscriptionGate: opts._subscriptionGate || null,
        });
        forcedToolName = null;

        const iterMs = Date.now() - iterStart;

        if (abortSignal?.aborted) {
          this.log.info(`[abort] Session ${sessionKey} aborted after LLM call (before tool execution)`);
          loopBroken = true;
          break;
        }

        // Plugin middleware: afterInference
        if (this._pluginManager) {
          for (const handler of this._pluginManager.getMiddleware('afterInference')) {
            try { await handler({ response, iteration: iterations }); } catch (e) { this.log.warn('[loop] handler failed: ' + e.message); }
          }
        }

        // Track usage — include cached tokens for accurate reporting
        if (response.usage) {
          totalUsage.input_tokens += (response.usage.input_tokens || 0)
            + (response.usage.cache_read_input_tokens || 0)
            + (response.usage.cache_creation_input_tokens || 0);
          totalUsage.output_tokens += response.usage.output_tokens || 0;
          totalUsage.cache_read_input_tokens += response.usage.cache_read_input_tokens || 0;
          totalUsage.cache_creation_input_tokens += response.usage.cache_creation_input_tokens || 0;
        }

        // Extract text and tool use blocks
        const textBlocks = response.content.filter(b => b.type === 'text');
        let toolBlocks = response.content.filter(b => b.type === 'tool_use');

        const iterUsage = response.usage || {};
        const cacheRead = iterUsage.cache_read_input_tokens || 0;
        const cacheCreate = iterUsage.cache_creation_input_tokens || 0;
        const cacheInfo = (cacheRead || cacheCreate) ? `, cache:${cacheRead}r/${cacheCreate}w` : '';
        this._emitContextUsageComparison(contextTrace, iterUsage, opts);
        this.log.info(`[agent] Iter ${iterations} done — ${iterMs}ms, ${toolBlocks.length} tools, ${textBlocks.map(b => b.text).join('').length} chars, stop=${response.stop_reason}, ${iterUsage.input_tokens || 0}in/${iterUsage.output_tokens || 0}out${cacheInfo}`);

        // Collect text — only keep text from the final turn.
        let responseText = textBlocks.map(b => b.text).join('');
        if (toolBlocks.length === 0 && forceToolNameForIteration && responseText) {
          const recoveredToolBlock = this._recoverForcedRawToolUse(responseText, forceToolNameForIteration, opts);
          if (recoveredToolBlock) {
            this.log.warn(`[agent] Recovered raw ${forceToolNameForIteration} markup into a structured forced tool call`);
            if (typeof opts.onStatus === 'function') {
              try {
                opts.onStatus({
                  type: 'forced_tool_recovered',
                  tool: forceToolNameForIteration,
                  detail: `${forceToolNameForIteration} was emitted as raw markup and was recovered before execution.`,
                });
              } catch { /* best-effort UI callback */ }
            }
            response.content = [recoveredToolBlock];
            response.stop_reason = 'tool_use';
            toolBlocks = [recoveredToolBlock];
            responseText = '';
            deferredText = '';
          }
        }

        // If no tool calls, we're done — this text IS the final response.
        // Do not trust stop_reason alone here: some OpenAI-compatible local
        // servers stream tool_calls and still report finish_reason="stop".
        // A visible tool_use block must be executed, not finalized as text.
        if (toolBlocks.length === 0 && forceToolNameForIteration && forcedToolNoopRetries < 2 && !abortSignal?.aborted) {
          forcedToolNoopRetries += 1;
          this.log.warn(`[agent] Forced ${forceToolNameForIteration} produced no tool call; retrying tool-only turn (${forcedToolNoopRetries}/2)`);
          if (typeof opts.onStatus === 'function') {
            try {
              opts.onStatus({
                type: 'forced_tool_retry',
                tool: forceToolNameForIteration,
                attempt: forcedToolNoopRetries,
                detail: `${forceToolNameForIteration} was required but the model answered without a tool call; retrying.`,
              });
            } catch { /* best-effort UI callback */ }
          }
          messages.push({
            role: 'assistant',
            content: [{ type: 'text', text: responseText || `I need to call ${forceToolNameForIteration}.` }],
          });
          messages.push({
            role: 'user',
            content: [
              `[SYSTEM: Your previous response did not call the required tool \`${forceToolNameForIteration}\`.`,
              `Call \`${forceToolNameForIteration}\` now with concrete JSON arguments that satisfy the current user request.`,
              'Do not answer in prose and do not describe future work. If you need project/artifact context, use the context already provided in this turn.]',
            ].join(' '),
          });
          forcedToolName = forceToolNameForIteration;
          deferredText = '';
          continue;
        }
        if (toolBlocks.length === 0 && forceToolNameForIteration && !abortSignal?.aborted) {
          forcedToolFailure = {
            tool: forceToolNameForIteration,
            attempts: forcedToolNoopRetries + 1,
            reason: 'model_returned_no_tool_call',
            textPreview: responseText ? responseText.trim().slice(0, 500) : '',
          };
          this.log.error(`[agent] Forced ${forceToolNameForIteration} failed after ${forcedToolFailure.attempts} attempt(s); model returned no tool call`);
          if (typeof opts.onStatus === 'function') {
            try {
              opts.onStatus({
                type: 'forced_tool_failed',
                tool: forceToolNameForIteration,
                attempts: forcedToolFailure.attempts,
                detail: `${forceToolNameForIteration} was required but the model answered without a tool call after retries.`,
              });
            } catch { /* best-effort UI callback */ }
          }
          finalText = null;
          break;
        }

        if (toolBlocks.length > 0 && forceToolNameForIteration && !toolBlocks.some(block => block.name === forceToolNameForIteration) && !abortSignal?.aborted) {
          const calledTools = Array.from(new Set(toolBlocks.map(block => block.name).filter(Boolean)));
          if (forcedToolNoopRetries < 2) {
            forcedToolNoopRetries += 1;
            this.log.warn(`[agent] Forced ${forceToolNameForIteration} returned wrong tool(s) ${calledTools.join(', ') || '(unknown)'}; retrying tool-only turn (${forcedToolNoopRetries}/2)`);
            if (typeof opts.onStatus === 'function') {
              try {
                opts.onStatus({
                  type: 'forced_tool_retry',
                  tool: forceToolNameForIteration,
                  attempt: forcedToolNoopRetries,
                  reason: 'wrong_tool',
                  calledTools,
                  detail: `${forceToolNameForIteration} was required but the model called ${calledTools.join(', ') || 'another tool'}; retrying.`,
                });
              } catch { /* best-effort UI callback */ }
            }
            messages.push({
              role: 'assistant',
              content: [{ type: 'text', text: responseText || `I called ${calledTools.join(', ') || 'another tool'} instead of ${forceToolNameForIteration}.` }],
            });
            messages.push({
              role: 'user',
              content: [
                `[SYSTEM: Your previous response called the wrong tool. Required tool: \`${forceToolNameForIteration}\`.`,
                `Wrong tool(s): ${calledTools.join(', ') || '(unknown)'}.`,
                `Call \`${forceToolNameForIteration}\` now with concrete JSON arguments that satisfy the current user request.`,
                'Do not call any other tool on this retry, do not answer in prose, and do not describe future work.]',
              ].join(' '),
            });
            forcedToolName = forceToolNameForIteration;
            deferredText = '';
            continue;
          }
          forcedToolFailure = {
            tool: forceToolNameForIteration,
            attempts: forcedToolNoopRetries + 1,
            reason: 'model_called_wrong_tool',
            calledTools,
            textPreview: responseText ? responseText.trim().slice(0, 500) : '',
          };
          this.log.error(`[agent] Forced ${forceToolNameForIteration} failed after ${forcedToolFailure.attempts} attempt(s); model called wrong tool(s): ${calledTools.join(', ') || '(unknown)'}`);
          if (typeof opts.onStatus === 'function') {
            try {
              opts.onStatus({
                type: 'forced_tool_failed',
                tool: forceToolNameForIteration,
                attempts: forcedToolFailure.attempts,
                reason: 'wrong_tool',
                calledTools,
                detail: `${forceToolNameForIteration} was required but the model kept calling the wrong tool.`,
              });
            } catch { /* best-effort UI callback */ }
          }
          finalText = null;
          break;
        }

        // A direct message never gets silence: one retry that says so. Without it a
        // chat whose history holds a "stay silent" routine (a scheduled follow-up the
        // agent wrote for itself) can answer NO_REPLY to everything the person types.
        if (toolBlocks.length === 0 && opts.trigger === 'dm' && noReplyRetries < 1 && !abortSignal?.aborted
            && String(responseText || '').trim() && this._isNoReplyText(responseText)) {
          noReplyRetries += 1;
          this.log.warn(`[agent] NO_REPLY to a direct message in ${sessionKey}; retrying once`);
          messages.push({ role: 'assistant', content: [{ type: 'text', text: 'NO_REPLY' }] });
          messages.push({ role: 'user', content: '[SYSTEM: The person wrote to you directly and is waiting for an answer. NO_REPLY is not allowed in reply to a direct message. Any earlier scheduled follow-up routine that said to stay silent is over and does not apply to what they wrote. Answer their latest message now, and use tools if the request needs them.]' });
          continue;
        }

        // Follow-up guard: one retry per turn when the final answer only
        // announces work, or promises a later report nothing will deliver.
        if (toolBlocks.length === 0 && followupGuardRetries < 1 && !abortSignal?.aborted
            && this._followupGuardApplies(sessionKey, opts)) {
          try {
            const toolNames = toolLog.map(entry => entry?.tool).filter(Boolean);
            const guardArgs = { toolNames, db: this.sessions?.db, sessionKey };
            const canSchedule = this._runtimeToolNames(opts).includes('schedule_wakeup');
            const intent = reviewIntentOnly({ finalText: responseText, ...guardArgs });
            const followup = intent ? null : reviewFollowups({ texts: [responseText], canSchedule, ...guardArgs });
            const hit = intent || followup;
            if (hit) {
              followupGuardRetries += 1;
              this.log.warn(`[agent] follow-up guard (${intent ? 'intent-only' : 'unscheduled promise'}) in ${sessionKey}: ${intent ? intent.line : followup.promises[0]}`);
              if (typeof opts.onStatus === 'function') {
                try {
                  opts.onStatus({
                    type: 'followup_guard_retry',
                    reason: intent ? 'intent_only' : 'unscheduled_promise',
                    detail: intent
                      ? 'The reply only announced work; continuing so the work actually runs.'
                      : 'The reply promised a follow-up nothing would deliver; asking the model to schedule it or drop it.',
                  });
                } catch { /* best-effort UI callback */ }
              }
              messages.push({ role: 'assistant', content: [{ type: 'text', text: responseText || '(no text)' }] });
              messages.push({ role: 'user', content: hit.nudge });
              continue;
            }
          } catch (e) {
            this.log.warn(`[agent] follow-up guard error: ${e.message}`);
          }
        }

        // Triforce Execute→Verify→Fix gate (only when SPORE_HARNESS=triforce).
        // Replaces the single soft verifyNudge with a bounded behavioral check gate.
        if (triforceHarness && triforceState && toolBlocks.length === 0 && !abortSignal?.aborted
            && this._followupGuardApplies(sessionKey, opts)) {
          const gate = triforce.evaluateFinal({
            state: triforceState,
            text: responseText,
            sessionKey,
            config: this.config,
          });
          if (gate.action === 'retry') {
            this.log.warn(`[agent] triforce gate (${gate.reason}, round ${gate.fixRound}/${gate.maxFixRounds}) in ${sessionKey}: domains=[${gate.domains.join(',')}] touched=[${gate.touchedPaths.slice(-3).join(',')}]`);
            if (typeof opts.onStatus === 'function') {
              try {
                opts.onStatus({
                  type: 'triforce_gate',
                  action: gate.action,
                  reason: gate.reason,
                  fixRound: gate.fixRound,
                  maxFixRounds: gate.maxFixRounds,
                  domains: gate.domains,
                  touchedPaths: gate.touchedPaths,
                  stuckTriggered: gate.stuckTriggered,
                });
              } catch { /* best-effort UI callback */ }
            }
            messages.push({ role: 'assistant', content: [{ type: 'text', text: responseText || '(no text)' }] });
            messages.push({ role: 'user', content: gate.prompt });
            continue;
          }
          if (gate.warning) {
            this.log.warn(`[agent] ${gate.warning} in ${sessionKey}`);
            if (typeof opts.onStatus === 'function') {
              try {
                opts.onStatus({
                  type: 'triforce_gate',
                  action: gate.action,
                  reason: gate.reason,
                  fixRound: gate.fixRound,
                  maxFixRounds: gate.maxFixRounds,
                  domains: gate.domains,
                  touchedPaths: gate.touchedPaths,
                  stuckTriggered: gate.stuckTriggered,
                  warning: gate.warning,
                });
              } catch { /* best-effort UI callback */ }
            }
          }
        }

        // Check before saying done: files were written after the turn's last
        // test or run, and the reply claims the change works. One note per turn.
        if (!triforceHarness && toolBlocks.length === 0 && turnToolCalls.length > 0 && !abortSignal?.aborted
            && this.config.verifyNudge !== false && this._followupGuardApplies(sessionKey, opts)) {
          const nudge = verifyNudge.checkFinal({
            sessionKey,
            text: responseText,
            turnTools: turnToolCalls,
            fired: verifyNudgeFired,
            shadow: this.config.verifyNudge === 'shadow',
          });
          if (nudge) {
            this.log.warn(`[agent] verify nudge${nudge.shadow ? ' (shadow)' : ''} in ${sessionKey}: "${nudge.claim.word}" after unchecked ${nudge.write.what}`);
            if (!nudge.shadow) {
              if (typeof opts.onStatus === 'function') {
                try {
                  opts.onStatus({
                    type: 'verify_nudge',
                    claim: nudge.claim.word,
                    write: nudge.write.what,
                    detail: 'The reply claimed the change works but nothing checked it after the last edit; asking for one check.',
                  });
                } catch { /* best-effort UI callback */ }
              }
              messages.push({ role: 'assistant', content: [{ type: 'text', text: responseText || '(no text)' }] });
              messages.push({ role: 'user', content: nudge.note });
              continue;
            }
          }
        }

        if (toolBlocks.length === 0) {
          const r = await this._handleEndTurn({
            response,
            responseText,
            finalText,
            lastSentIntermediate,
            sessionKey,
            opts,
            messages,
            client: this.client,
            abortSignal,
            systemPrompt,
            activeModel,
            plannerModel,
            isCasualChat,
            iterations,
            tokenState,
            toolLog,
            workflowRepairAttempts,
            workflowRepairReason,
            plannerFinalReviewAttempts,
            rawToolMarkupRepairAttempts,
          });
          finalText = r.finalText;
          lastSentIntermediate = r.lastSentIntermediate;
          workflowRepairAttempts = r.workflowRepairAttempts ?? workflowRepairAttempts;
          workflowRepairReason = r.workflowRepairReason ?? workflowRepairReason;
          plannerFinalReviewAttempts = r.plannerFinalReviewAttempts ?? plannerFinalReviewAttempts;
          rawToolMarkupRepairAttempts = r.rawToolMarkupRepairAttempts ?? rawToolMarkupRepairAttempts;
          if (r.action === 'continue') {
            if (Object.prototype.hasOwnProperty.call(r, 'toolOverride')) {
              nextIterationToolsOverride = r.toolOverride;
            }
            // The candidate final answer failed plan/workflow validation.
            // When streaming is deferred, do not leak the rejected answer to
            // the client; the repair turn will produce the visible response.
            deferredText = '';
            continue;
          }
          if (deferWorkflowText && finalText && !this.workflows?.hiddenControlKind?.(sessionKey, finalText)) {
            streamText(finalText);
          }
          break;
        }

        if (lazyToolSchemas) {
          const lazyRequest = this._handleLazyToolRequestBlocks(toolBlocks, opts, lazyToolState);
          if (lazyRequest) {
            lazyToolState = lazyRequest.state;
            chatTools = lazyRequest.toolDefinitions;
            const assistantContent = this._stripUnsignedThinkingBlocks(response.content, activeModel, opts);
            const compactContent = assistantContent.map(block => {
              if (block.type === 'tool_use' && block.input) {
                const inputStr = JSON.stringify(block.input);
                if (inputStr.length > 2000) {
                  return { ...block, input: compactToolInputForHistory(block.input) };
                }
              }
              return block;
            });
            const lazyAssistantRowId = this.sessions.addMessage(sessionKey, 'assistant', compactContent);
            messages.push(attachMessageRowId({ role: 'assistant', content: assistantContent }, lazyAssistantRowId));
            this._persistToolResults(sessionKey, messages, lazyRequest.toolResults, iterations);
            msgTokens = this._estimateMessageTokens(messages);
            this.log.info(`[tools] Loaded lazy schemas for ${sessionKey}: packs=${lazyRequest.loadedPacks.join(',') || '(none)'} tools=${lazyRequest.loadedNames.length}/${chatTools.length}`);
            if (typeof opts.onStatus === 'function') {
              try {
                opts.onStatus({
                  type: 'tools:lazy',
                  sessionKey,
                  mode: 'loaded',
                  packs: lazyRequest.loadedPacks,
                  tools: lazyRequest.loadedNames,
                  schemaCount: chatTools.length,
                  requestCount: lazyToolState.requestCount || 0,
                });
              } catch { /* best-effort UI callback */ }
            }
            continue;
          }
        }

        // Intermediate turn with tool calls — send text immediately if present,
        // then continue with tool execution. This ensures chat replies aren't lost
        // when tools are called in the same turn.
        // Skip sending if we just delegated a task — the user already got the ack.
        // Do NOT keep this preamble in `finalText` once tools run below; otherwise
        // a later iteration-cap or loop-detect break treats the opening ack as a
        // completed final answer and skips the forced summary, leaving the chat silent.
        if (responseText) {
          if (toolBlocks.length === 0) {
            finalText = responseText;
          }
          if (deferWorkflowText && deferredText) {
            streamText(deferredText);
            deferredText = '';
          }
          if (opts.onIntermediateText && !delegatedThisTurn) {
            opts.onIntermediateText(responseText);
          }
          // Always mark as sent — onTextDelta already streamed it to the panel
          lastSentIntermediate = responseText;
          delegatedThisTurn = false;
        }

        // Handle max_tokens truncation — model tried to generate tool calls but
        // hit the output limit. The tool JSON is truncated and unusable.
        // Notify user, add continuation message, and let the model retry with smaller output.
        if (response.stop_reason === 'max_tokens') {
          this._handleMaxTokens({ iterations, iterUsage, responseText, sessionKey, opts, messages });
          continue;
        }

        // 2-tier escalation (extracted)
        activeModel = this._maybeEscalateModel(toolBlocks, activeModel, opts);
        messages = this._stripThinkingBlocksForModel(messages, activeModel, opts);
        if (toolBlocks.length > 0) {
          finalText = '';
          if (response.stop_reason !== 'tool_use') {
            this.log.warn(`[agent] executing ${toolBlocks.length} tool block(s) despite stop=${response.stop_reason}`);
          }
          const assistantContent = this._stripUnsignedThinkingBlocks(response.content, activeModel, opts);
          // Store compact version in session — trim large tool inputs for history
          const compactContent = assistantContent.map(block => {
            if (block.type === 'tool_use' && block.input) {
              const inputStr = JSON.stringify(block.input);
              if (inputStr.length > 2000) {
                return { ...block, input: compactToolInputForHistory(block.input) };
              }
            }
            return block;
          });
          const assistantRowId = this.sessions.addMessage(sessionKey, 'assistant', compactContent);
          messages.push(attachMessageRowId({ role: 'assistant', content: assistantContent }, assistantRowId));

          for (const tb of toolBlocks) turnToolCalls.push({ name: tb.name, input: tb.input });
          const dispatch = await this._executeToolBatch(toolBlocks, { abortSignal, sessionKey, loopTracker, toolLog, opts });
          const toolResults = dispatch.toolResults;
          if (triforceHarness && triforceState) {
            const resultsById = new Map((toolResults || []).map(r => [r?.tool_use_id, r]));
            for (const tb of toolBlocks) {
              triforce.recordToolCall(triforceState, { name: tb.name, input: tb.input }, resultsById.get(tb.id));
            }
          }
          const criticalBlock = dispatch.criticalBlock;
          if (dispatch.delegated) delegatedThisTurn = true;
          workflowRepairAttempts = 0;
          workflowRepairReason = null;
          rawToolMarkupRepairAttempts = 0;

          if (abortSignal?.aborted) {
            this.log.info(`[abort] Session ${sessionKey} aborted during tool execution`);
            if (toolResults.length > 0) {
              this._persistToolResults(sessionKey, messages, toolResults, iterations);
            }
            loopBroken = true;
            break;
          }

          // Budget pressure: escalating warnings injected into tool results
          if (!isLull && toolResults.length > 0) {
            const last = toolResults[toolResults.length - 1];
            if (!budgetHintSent && iterations >= budgetPressureAt) {
              budgetHintSent = true;
              last.content += `\n\n--- BUDGET: ${iterations}/${activeIterationCeiling} iterations used, ${totalUsage.input_tokens.toLocaleString()} input tokens consumed. You are near the turn budget. If implementation or verification is still unfinished, keep going with only high-value tool calls that directly finish the task. If enough is done, respond with exact status and verification. Do not stop solely because this warning appeared. ---`;
            }
            if (contextPressureLevel === 1) {
              last.content += `\n\n--- ⚠ CONTEXT PRESSURE: ${Math.round((systemTokens + msgTokens) / Math.max(1, compactionThreshold) * 100)}% of context used. Be concise in tool calls — old context will be compacted soon. ---`;
            } else if (contextPressureLevel >= 2) {
              last.content += `\n\n--- 🚨 CONTEXT CRITICAL: ${Math.round((systemTokens + msgTokens) / Math.max(1, compactionThreshold) * 100)}% of context used. STOP using tools and respond immediately with what you know. Compaction is imminent. ---`;
            }
          }
          if (leanHarness && !isLull && toolResults.length > 0) {
            const lastResult = toolResults[toolResults.length - 1];
            if (typeof lastResult.content === 'string') {
              lastResult.content += '\n\n' + harness.formatMeter({
                step: iterations,
                contextTokens: systemTokens + msgTokens,
                contextLimit: hardCeiling,
                inputTokens: totalUsage.input_tokens,
                outputTokens: totalUsage.output_tokens,
                elapsedMs: Date.now() - leanTurnStartedAt,
              });
            }
          }
          this._anchorPlanModeToolResults(toolResults, opts);

          this._persistToolResults(sessionKey, messages, toolResults, iterations, dispatch.inlineImages);

          // Mid-loop token check must include the tool results we just appended.
          // Provider usage for this iteration only describes the request before
          // the current assistant/tool messages existed, so using it here misses
          // large result batches and can let the next request exceed context.
          msgTokens = this._estimateMessageTokens(messages);
          if (systemTokens + msgTokens > hardCeiling
              && this._flushDeferredHistory(sessionKey, messages, 'hard-ceiling')) {
            msgTokens = this._estimateMessageTokens(messages);
          }
          // Running out of room mid-task: summarise older history and keep
          // working, instead of telling the model to stop using tools.
          if (systemTokens + msgTokens > urgentAt && midTurnCompactions < MID_TURN_COMPACT_LIMIT) {
            if (this._flushDeferredHistory(sessionKey, messages, 'mid-turn')) {
              msgTokens = this._estimateMessageTokens(messages);
            }
            if (systemTokens + msgTokens > urgentAt) {
              midTurnCompactions += 1;
              const beforeTokens = msgTokens;
              const target = Math.max(1, Math.floor(Math.min(softBudget, hardCeiling - systemTokens) * COMPACT_TARGET_FRACTION));
              try {
                const compacted = this._sanitizeMessages(await this._compactHistory(sessionKey, messages, target, opts.onStatus, {
                  systemTokens,
                  beforeMessageTokens: beforeTokens,
                  limitTokens: compactionThreshold,
                  reason: 'mid-turn',
                  sessionId: opts.channelId || sessionKey,
                  platform: opts.platform || null,
                  userId: opts.userId || null,
                  userName: opts.userName || null,
                  memoryEnvelope: opts.memoryEnvelope || null,
                  authProfile: opts.authProfile || 'personal',
                  modelRoutingOverride: opts.modelRoutingOverride || null,
                }));
                const afterTokens = this._estimateMessageTokens(compacted);
                if (afterTokens < beforeTokens) {
                  messages = compacted;
                  msgTokens = afterTokens;
                  await refreshSystemPromptAfterCompaction();
                }
                this.log.info(`[compaction] mid-turn ${beforeTokens} → ~${msgTokens} msg tokens (target ${target})`);
              } catch (e) {
                this.log.warn(`[compaction] mid-turn failed: ${e.message}`);
              }
            }
            if (systemTokens + msgTokens <= urgentAt) contextPressureLevel = systemTokens + msgTokens > cautionAt ? 1 : 0;
          }
          if (systemTokens + msgTokens > hardCeiling) {
            const beforeTrimTokens = msgTokens;
            const target = Math.max(1, hardCeiling - systemTokens - RESPONSE_HEADROOM_TOKENS);
            messages = this._trimMessagesToTokenBudget(messages, target);
            messages = this._sanitizeMessages(messages);
            msgTokens = this._estimateMessageTokens(messages);
            this.log.warn(`Mid-loop token trim at iter ${iterations}: ${beforeTrimTokens} → ~${msgTokens} msg tokens (target ${target})`);
          }

          if (criticalBlock) {
            // A critical tool guard means the model is stuck or unsafe. Any
            // text emitted before the tool call is usually just a preamble
            // ("let me try..."), not a valid final answer. Clear it so the
            // Spore Code workflow can synthesize an evidence-grounded fallback.
            if (this.workflows?.get(sessionKey)?.workflow_kind === 'spore-code' || this._isDesignScopedTurn(opts)) {
              finalText = null;
            }
            loopBroken = true;
            break;
          }

          continue;
        }

        // Default: done
        if (finalText) {
          this._persistAssistantFinalText(sessionKey, finalText);
        }
        break;

      } catch (e) {
        const errState = { sessionRecoveredThisCall, contextOverflowRecoveredThisCall, apiRetries };
        const result = await this._handleIterationError(e, {
          abortSignal, sessionKey, iterations, opts, messages, state: errState, systemPrompt, hardCeiling,
        });
        sessionRecoveredThisCall = errState.sessionRecoveredThisCall;
        contextOverflowRecoveredThisCall = errState.contextOverflowRecoveredThisCall;
        apiRetries = errState.apiRetries;
        if (result.messages) messages = result.messages;
        if (result.action === 'break') { loopBroken = true; break; }
        if (result.action === 'continue') continue;
        if (result.action === 'rethrow') throw e;
      }
    }

    if (iterations >= safetyCeiling) {
      this.log.warn(`Agent loop hit safety ceiling (${safetyCeiling}) for session ${sessionKey}`);
      if (!finalText || !finalText.trim()) {
        loopBroken = true;
        hitRoundCap = true;
      }
    }

    const wasUserAbort = abortSignal?.aborted && opts._abortController?._userAbort;
    const turnCanceled = !!wasUserAbort;

    if (wasUserAbort) {
      this.log.info(`[abort] User-initiated stop for ${sessionKey} — interrupted current generation/tool execution; trimming stale tool context`);
      try {
        this._cleanSessionAfterAbort(sessionKey, { reason: 'user-abort' });
      } catch (e) {
        this.log.warn(`[abort] Session cleanup failed for ${sessionKey}: ${e.message}`);
      }
      finalText = null;
    } else if (loopBroken && (!finalText || !finalText.trim()) && this.workflows?.get(sessionKey)?.workflow_kind === 'spore-code') {
      finalText = this.workflows.finalFallbackText(sessionKey, { reason: 'agent loop stopped before a validated final answer' });
      if (finalText) {
        const wfStatus = this.workflows.recordFinalText(sessionKey, opts, finalText);
        if (wfStatus) this._emitWorkflowStatus(opts, wfStatus);
        this._persistAssistantFinalText(sessionKey, finalText);
        if (opts.onTextDelta) {
          try { opts.onTextDelta(finalText); } catch { /* best effort */ }
        }
      }
    } else if (loopBroken && (!finalText || !finalText.trim()) && this._isDesignScopedTurn(opts)) {
      finalText = this._designToolFailureFallbackText(toolLog, 'the design runtime stopped a repeated or malformed tool sequence');
      if (finalText) {
        this._persistAssistantFinalText(sessionKey, finalText);
        if (opts.onTextDelta) {
          try { opts.onTextDelta(finalText); } catch { /* best effort */ }
        }
      }
    } else if (loopBroken && (!finalText || !finalText.trim())) {
      try {
        this.log.info(`[loop-detect] Forcing final response for ${sessionKey}`);
        messages = this._sanitizeMessages([
          ...messages,
          {
            role: 'user',
            content: hitRoundCap
              ? '[SYSTEM: You have reached the limit of tool rounds for this turn. Tell the user what you have accomplished so far and what is still left to do. Do not call any more tools.]'
              : '[SYSTEM: Your tool calls were blocked because you appeared to be stuck in a loop. Summarize what you have accomplished so far and respond to the user. Do not call any more tools.]',
          },
        ]);
        const finalResponse = await this._callLLM(systemPrompt, messages, {
          staticPrompt,
          dynamicContext,
          onTextDelta: opts.onTextDelta,
          onThinkingDelta: opts.onThinkingDelta,
          platform: opts.platform,
          authProfile: opts.authProfile || 'personal',
          modelRoutingOverride: opts.modelRoutingOverride || null,
          channelName: opts.channelName,
          channelId: opts.channelId,
          trigger: opts.trigger,
          sessionKey,
          projectContext: opts.projectContext,
          tools: [],
          route: 'forced-final-response',
          // A turn that started on an authorized chatgpt-sub model stays on it;
          // any other turn keeps resolving the operator's models.
          model: isReservedChatgptSubModel(activeModel) ? activeModel : undefined,
          _subscriptionGate: opts._subscriptionGate || null,
        });
        if (finalResponse.usage) {
          totalUsage.input_tokens += finalResponse.usage.input_tokens;
          totalUsage.output_tokens += finalResponse.usage.output_tokens;
        }
        const text = finalResponse.content.filter(b => b.type === 'text').map(b => b.text).join('');
        if (text && text.trim()) {
          finalText = text;
          this._persistAssistantFinalText(sessionKey, finalText);
        }
      } catch (e) {
        this.log.error(`[loop-detect] Forced response failed: ${e.message}`);
      }
      if (!finalText || !finalText.trim()) {
        finalText = hitRoundCap
          ? `I stopped because this turn hit the ${activeIterationCeiling}-round tool limit after ${toolLog.length} tool call${toolLog.length === 1 ? '' : 's'}. Send a follow-up (e.g. "continue") and I'll pick up right where I left off.`
          : `I stopped early because the loop guard interrupted repeated tool calls after ${toolLog.length} tool call${toolLog.length === 1 ? '' : 's'}. Let me know how you'd like me to proceed.`;
        this._persistAssistantFinalText(sessionKey, finalText);
        if (opts.onTextDelta) {
          try { opts.onTextDelta(finalText); } catch { /* best effort */ }
        }
      }
    }

    if (!turnCanceled && this._shouldRepairEmptyDirectToolReply({ finalText, isDirect, wasUserAbort, opts, toolLog })) {
      responseRepair = await this._repairEmptyDirectToolReply({
        systemPrompt,
        staticPrompt,
        dynamicContext,
        messages,
        opts,
        sessionKey,
        totalUsage,
        toolLog,
        model: isReservedChatgptSubModel(activeModel) ? activeModel : null,
      });
      if (responseRepair?.text) {
        finalText = responseRepair.text;
        this._persistAssistantFinalText(sessionKey, finalText);
        if (opts.onTextDelta) {
          try { opts.onTextDelta(finalText); } catch { /* best effort */ }
        }
      }
    }

    if (!turnCanceled && (!finalText || finalText.trim() === '') && this.workflows?.get(sessionKey)?.workflow_kind === 'spore-code') {
      finalText = this.workflows.finalFallbackText(sessionKey, { reason: iterations >= safetyCeiling ? 'iteration ceiling reached before a validated final answer' : 'no validated final answer was produced' });
      if (finalText) {
        const wfStatus = this.workflows.recordFinalText(sessionKey, opts, finalText);
        if (wfStatus) this._emitWorkflowStatus(opts, wfStatus);
        this._persistAssistantFinalText(sessionKey, finalText);
        if (opts.onTextDelta) {
          try { opts.onTextDelta(finalText); } catch { /* best effort */ }
        }
      }
    }

    if (!turnCanceled && (!finalText || finalText.trim() === 'NO_REPLY' || finalText.includes('NO_REPLY') || finalText.trim() === '')) {
      if (isDirect) {
        const behaviorSnippet = dynamicContext?.substring(dynamicContext.indexOf('## Conversation'), dynamicContext.indexOf('## Conversation') + 200) || 'NO_BEHAVIOR_SECTION';
        this.log.warn(`NO_REPLY on direct trigger '${opts.trigger}' in ${sessionKey} — suppressed | finalText=${JSON.stringify((finalText || '').substring(0, 100))} | msgCount=${messages.length} | behavior=${behaviorSnippet}`);
      }
      finalText = null;
      if (opts.trigger === 'wakeup') {
        try { this.sessions.removeTrailingUserMessage?.(sessionKey, opts.content); } catch (e) { this.log.warn('[wakeup] prompt cleanup failed: ' + e.message); }
      } else if (opts.trigger === 'dm' && !forcedToolFailure) {
        // The person wrote to the agent directly. Silence here looks like a dead chat,
        // and an unanswered message would be joined to their next one.
        finalText = 'I did not produce a reply to that message. Please send it again.';
        this._persistAssistantFinalText(sessionKey, finalText);
        if (opts.onTextDelta) { try { opts.onTextDelta(finalText); } catch { /* best effort */ } }
      }
    }

    const hiddenWorkflowControl = this.workflows?.hiddenControlKind
      ? this.workflows.hiddenControlKind(sessionKey, finalText)
      : null;
    const hookFinalText = turnCanceled || hiddenWorkflowControl ? null : finalText;

    // Signal LLM is idle so learner can process its queue
    if (this.learner) this.learner.setLLMBusy(false);

    if (turnCanceled) {
      this.log.info(`[abort] Skipping learner/plugin after-turn hooks for canceled turn ${sessionKey}`);
    } else {
      // Post-loop fire-and-forget hooks (extracted to keep _runLoop slim)
      this._kickOffLearnerExtraction(opts, hookFinalText, toolLog);
      // _captureFailureFix + _recordRoundCheckpoint + _noteProjectActivity
      // moved to plugins/spore-code/ — they now run via the afterTurn
      // lifecycle hook fired inside _firePluginAfterTurn below.
      this._firePluginAfterTurn(opts, hookFinalText, toolLog);

      // Plugin middleware: afterIngest — fires once the full turn is complete.
      // Observers see the incoming message, the assistant's final reply, and
      // every tool call made along the way.
      if (this._pluginManager) {
        for (const handler of this._pluginManager.getMiddleware('afterIngest')) {
          try { await handler({ sessionKey, content: opts.content, finalText: hookFinalText, toolLog, trigger: opts.trigger, platform: opts.platform }); } catch (e) { this.log.warn('[loop] afterIngest handler failed: ' + e.message); }
        }
      }
    }

    if (opts.onComplete) opts.onComplete(finalText, totalUsage, { responseRepair, hiddenWorkflowControl, canceled: turnCanceled });

    // Summarise tool usage: { toolName: callCount }
    const toolUsage = toolLog.reduce((acc, t) => {
      acc[t.tool] = (acc[t.tool] || 0) + 1;
      return acc;
    }, {});

    return {
      text: finalText,
      usage: totalUsage,
      toolUsage: Object.keys(toolUsage).length > 0 ? toolUsage : undefined,
      iterations,
      sessionKey,
      responseRepair,
      hiddenWorkflowControl,
      canceled: turnCanceled,
      forcedToolFailure,
    };
  }

  // ── Post-loop graphcorn helpers ────────────────────────────────────
  // _captureFailureFix + _recordRoundCheckpoint moved to plugins/spore-code/
  // (phase 2.3e). The plugin registers an afterTurn lifecycle hook that
  // re-implements both behaviors using the wide opts/toolLog passed by
  // _firePluginAfterTurn — see plugins/spore-code/index.js.


  _normalLearnerPlatform(platform) {
    return String(platform || 'unknown').trim().toLowerCase() || 'unknown';
  }

  _normalLearnerPlatforms(value) {
    const raw = Array.isArray(value)
      ? value
      : (typeof value === 'string' ? value.split(',') : LEARNER_DEFAULT_PLATFORMS);
    const out = raw.map(v => this._normalLearnerPlatform(v)).filter(Boolean);
    return out.length ? [...new Set(out)] : [...LEARNER_DEFAULT_PLATFORMS];
  }

  _learnerGraphKey(opts = {}) {
    return opts.memoryEnvelope?.primarySlug
      || opts.graph
      || opts.projectContext?.graphSlug
      || opts.projectContext?.slug
      || 'default';
  }

  _learnerSessionKey(opts = {}, platform = 'unknown') {
    return opts.sessionKey
      || opts.channelId
      || opts.userId
      || opts.channelName
      || `${platform}:conversation`;
  }

  _learnerBatchKey(opts = {}, platform = 'unknown') {
    return JSON.stringify({
      graph: this._learnerGraphKey(opts),
      platform,
      session: this._learnerSessionKey(opts, platform),
    });
  }

  _learnerMinExchangeChars() {
    const n = Number(this.config.learnerMinExchangeChars);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 20;
  }

  _buildLearnerOpts(opts = {}, toolLog = []) {
    const platform = this._normalLearnerPlatform(opts.platform);
    return {
      userName: opts.userName,
      userId: opts.userId,
      channelName: opts.channelName,
      toolCalls: Array.isArray(toolLog) && toolLog.length > 0 ? toolLog : undefined,
      platform,
      projectContext: opts.projectContext || null,
      memoryEnvelope: opts.memoryEnvelope || null,
      authProfile: opts.authProfile || 'personal',
      modelRoutingOverride: opts.modelRoutingOverride || null,
      // graphcorn: pass the sessionId (= opts.channelId for Spore Code —
      // see web.js where agentOpts.channelId is set to the WS sessionId).
      // The learner uses this to link every newly-created entity to the
      // session node via a `discovered_in` edge. Only fires for cli turns
      // where the session node was actually created at session:start.
      sessionId: platform === 'cli' ? opts.channelId : null,
    };
  }

  _learnerDecision(opts = {}, finalText = '') {
    if (opts.suppressLearning === true) return { ok: false, reason: 'suppressed' };
    if (!this.learner) return { ok: false, reason: 'learner-unavailable' };
    if (!String(finalText || '').trim()) return { ok: false, reason: 'empty-assistant-response' };

    const learningMode = this.config.learningMode || 'always';
    if (learningMode === 'disabled') return { ok: false, reason: 'learning-disabled' };
    if (learningMode === 'flush_only') return { ok: false, reason: 'flush-only' };
    if (learningMode !== 'always') return { ok: false, reason: `unknown-learning-mode:${learningMode}` };

    const platform = this._normalLearnerPlatform(opts.platform);
    const enabled = this._normalLearnerPlatforms(this.config.learnerEnabledPlatforms);
    if (!enabled.includes(platform)) return { ok: false, reason: `platform-disabled:${platform}`, platform };

    const exchangeChars = `${String(opts.content || '').trim()}\n${String(finalText || '').trim()}`.trim().length;
    if (exchangeChars < this._learnerMinExchangeChars()) {
      return { ok: false, reason: 'exchange-too-short', platform, exchangeChars };
    }

    const mode = this.config.learnerActivationMode === 'idle_batch' ? 'idle_batch' : 'every_turn';
    return { ok: true, mode, platform };
  }

  _submitLearnerExtraction(payload, meta) {
    const queue = this.tools?._jobQueue || this._jobQueue || null;
    if (queue?.submitWorkerJob) {
      queue.submitWorkerJob('learner.extract', payload, {
        lane: 'learner',
        priority: 40,
        route: 'learner.extract',
        ...meta,
      });
      return true;
    }
    return false;
  }

  _flushLearnerBatch(key, reason = 'idle') {
    const batch = this._learnerBatches?.get(key);
    if (!batch) return;
    if (batch.timer) clearTimeout(batch.timer);
    this._learnerBatches.delete(key);

    const minTurns = Math.max(1, Math.floor(Number(this.config.learnerBatchMinTurns) || 1));
    if (batch.entries.length < minTurns) {
      graphEvents.emit('change', {
        op: 'learner:skip',
        reason: 'idle-batch-below-min-turns',
        batchSize: batch.entries.length,
        minTurns,
        source: 'learner',
      });
      return;
    }

    const payload = { entries: batch.entries };
    if (this._submitLearnerExtraction(payload, batch.meta)) return;
    if (this.learner?.extractBatchAndLearn) {
      this.learner.extractBatchAndLearn(batch.entries)
        .catch(e => this.log.error('[learner] Background batch extraction error:', e.message));
    } else {
      Promise.all(batch.entries.map(entry =>
        this.learner.extractAndLearn(entry.userMessage, entry.assistantResponse, entry.opts)
      )).catch(e => this.log.error('[learner] Background extraction error:', e.message));
    }
    graphEvents.emit('change', {
      op: 'learner:batch-flush',
      reason,
      batchSize: batch.entries.length,
      source: 'learner',
    });
  }

  _enqueueLearnerBatch(opts, finalText, learnOpts, decision) {
    if (!this._learnerBatches) this._learnerBatches = new Map();
    const key = this._learnerBatchKey(opts, decision.platform);
    const meta = {
      sessionKey: this._learnerSessionKey(opts, decision.platform),
      graph: this._learnerGraphKey(opts),
    };
    const entry = {
      userMessage: opts.content,
      assistantResponse: finalText,
      opts: learnOpts,
    };
    let batch = this._learnerBatches.get(key);
    if (!batch) {
      batch = { entries: [], timer: null, meta };
      this._learnerBatches.set(key, batch);
    }
    batch.entries.push(entry);
    batch.meta = meta;

    const maxTurns = Math.max(1, Math.floor(Number(this.config.learnerBatchMaxTurns) || 6));
    if (batch.entries.length >= maxTurns) {
      this._flushLearnerBatch(key, 'max-turns');
      return;
    }

    const delaySeconds = Math.max(1, Math.floor(Number(this.config.learnerIdleDelaySeconds) || 45));
    if (batch.timer) clearTimeout(batch.timer);
    batch.timer = setTimeout(() => this._flushLearnerBatch(key, 'idle'), delaySeconds * 1000);
    if (typeof batch.timer.unref === 'function') batch.timer.unref();
    graphEvents.emit('change', {
      op: 'learner:batch-queued',
      batchSize: batch.entries.length,
      maxTurns,
      idleDelaySeconds: delaySeconds,
      source: 'learner',
    });
  }

  /**
   * Fire-and-forget: kick off learner extraction for the just-completed
   * turn. Learning mode remains the master switch; activation settings
   * control whether eligible turns run immediately or are idle-batched.
   */
  _kickOffLearnerExtraction(opts, finalText, toolLog) {
    const decision = this._learnerDecision(opts, finalText);
    if (!decision.ok) {
      if (decision.reason && !['suppressed', 'learner-unavailable', 'empty-assistant-response'].includes(decision.reason)) {
        this.log.debug?.(`[learner] skipped after-turn extraction: ${decision.reason}`);
      }
      return;
    }

    const learnOpts = this._buildLearnerOpts(opts, toolLog);
    if (decision.mode === 'idle_batch') {
      this._enqueueLearnerBatch(opts, finalText, learnOpts, decision);
      return;
    }

    const payload = {
      userMessage: opts.content,
      assistantResponse: finalText,
      opts: learnOpts,
    };
    const meta = {
      sessionKey: this._learnerSessionKey(opts, decision.platform),
      graph: this._learnerGraphKey(opts),
    };
    if (this._submitLearnerExtraction(payload, meta)) return;
    this.learner.extractAndLearn(opts.content, finalText, learnOpts)
      .catch(e => this.log.error('[learner] Background extraction error:', e.message));
  }

  /**
   * Fire each plugin context engine's afterTurn hook with the just-
   * completed turn's data. All calls are fire-and-forget; plugin errors
   * are caught at the engine boundary so one bad plugin can't break the
   * loop.
   */
  _firePluginAfterTurn(opts, finalText, toolLog) {
    if (!this._pluginManager) return;
    const turnData = { userMessage: opts.content, assistantResponse: finalText, toolCalls: toolLog };
    for (const engine of this._pluginManager.getContextEngines()) {
      if (engine.engine?.afterTurn) {
        engine.engine.afterTurn(turnData).catch(() => { /* silent: plugin best-effort */ });
      } else if (engine.afterTurn) {
        engine.afterTurn(turnData).catch(() => { /* silent: plugin best-effort */ });
      }
    }
    // Plugin lifecycle hooks (registerLifecycleHook('afterTurn', ...)). Distinct
    // from context-engine afterTurn above — these are plain handlers that get
    // the full opts so plugins can stand in for `_captureFailureFix` /
    // `_recordRoundCheckpoint` etc. without core knowing they exist.
    for (const handler of this._pluginManager.getLifecycleHooks?.('afterTurn') || []) {
      try { handler({ opts, finalText, toolLog, learner: this.learner, log: this.log }); } catch (e) { this.log.warn('[loop] afterTurn lifecycle hook failed: ' + e.message); }
    }
  }

  /**
   * Fire `beforeMessage` plugin lifecycle hooks at the top of _runLoop,
   * BEFORE the system prompt is built. Each handler receives `{ opts }`
   * and may return an object with fields to merge into dynamicOpts
   * (e.g. spore-code returns `{ cachedProjectNodeId, cachedProjectStale,
   * cachedProjectIsNew }` after upserting the project node). Synchronous
   * — handlers that need IO must keep work cheap. Returns the merged
   * patch (or null if no handler ran).
   */
  _firePluginBeforeMessage(opts) {
    if (!this._pluginManager) return null;
    const handlers = this._pluginManager.getLifecycleHooks?.('beforeMessage') || [];
    if (!handlers.length) return null;
    const merged = {};
    let any = false;
    for (const handler of handlers) {
      try {
        const out = handler({ opts, learner: this.learner, log: this.log });
        if (out && typeof out === 'object') { Object.assign(merged, out); any = true; }
      } catch (e) {
        this.log.warn('[loop] beforeMessage lifecycle hook failed: ' + e.message);
      }
    }
    return any ? merged : null;
  }

  _resolveMemoryEnvelope(opts, dynamicOpts) {
    const registry = this.tools?._graphRegistry || this.graph?._graphRegistry || null;
    let envelope = resolveDefaultMemoryEnvelope({
      opts: { ...opts, ...dynamicOpts },
      registry,
      log: this.log,
    });
    if (this._pluginManager) {
      const handlers = this._pluginManager.getLifecycleHooks?.('resolveMemoryScope') || [];
      for (const handler of handlers) {
        try {
          const patch = handler({
            opts,
            dynamicOpts,
            envelope,
            registry,
            learner: this.learner,
            log: this.log,
          });
          envelope = mergeMemoryEnvelope(envelope, patch);
        } catch (e) {
          this.log.warn('[loop] resolveMemoryScope lifecycle hook failed: ' + e.message);
        }
      }
    }
    return envelope;
  }

  /**
   * Build the wide ctx passed to plugin tool/middleware handlers. Pulls from
   * the per-session tool context map first (set in _runLoop), falls back to
   * `opts` so the ctx is populated even before _sessionContexts is attached.
   */
  _buildPluginToolCtx(sessionKey, toolCtx, opts) {
    const sessionCtx = this.tools?._sessionContexts?.get(sessionKey) || toolCtx || {};
    return {
      sessionKey,
      trigger:        sessionCtx.trigger        ?? opts?.trigger        ?? null,
      channelId:      sessionCtx.channelId      ?? opts?.channelId      ?? null,
      platform:       sessionCtx.platform       ?? opts?.platform       ?? null,
      userId:         sessionCtx.userId         ?? opts?.userId         ?? null,
      userName:       sessionCtx.userName       ?? opts?.userName       ?? null,
      userRole:       sessionCtx.userRole       ?? opts?.userRole       ?? null,
      userMessage:    sessionCtx.userMessage    ?? opts?.content        ?? null,
      sessionToken:   sessionCtx.sessionToken   ?? opts?.sessionToken   ?? null,
      sessionCookieName: sessionCtx.sessionCookieName ?? opts?.sessionCookieName ?? null,
      projectContext: sessionCtx.projectContext ?? opts?.projectContext ?? null,
      memoryEnvelope: sessionCtx.memoryEnvelope ?? opts?.memoryEnvelope ?? null,
      designContext:  sessionCtx.designContext  ?? opts?.designContext  ?? null,
      allowedTools:   sessionCtx.allowedTools   ?? opts?.allowedTools   ?? null,
      abortSignal:    sessionCtx.abortSignal    ?? opts?._abortSignal   ?? null,
      onStatus:       opts?.onStatus            ?? null,
    };
  }

  /**
   * Categorize errors thrown inside the inference-loop iteration and
   * decide what to do next. Returns one of:
   *   { action: 'break' }    — abort signal fired; caller breaks loop
   *   { action: 'continue', messages? } — retry next iteration; caller
   *     re-binds messages if the helper returned a sanitized array
   *   { action: 'rethrow' }  — caller re-throws e
   *
   * Also mutates `ctx.state` (sessionRecoveredThisCall, apiRetries) so the
   * caller can copy the values back into its own let-bindings. Tracks
   * retries across iterations via that shared state.
   */
  async _handleIterationError(e, ctx) {
    const { abortSignal, sessionKey, iterations, opts, messages, state } = ctx;

    if (abortSignal?.aborted || e.name === 'AbortError' || e.message?.includes('aborted')) {
      this.log.info(`[abort] Session ${sessionKey} aborted mid-call`);
      return { action: 'break' };
    }

    this.log.error(`Agent loop error (iteration ${iterations}):`, e.message);
    if (e.stack) this.log.error('  stack:', e.stack);
    if (e.error) this.log.error('API error detail:', JSON.stringify(e.error));

    // Provider context-limit 400s are recoverable if we compact the live
    // message array before retrying. This is distinct from malformed
    // tool_use/tool_result 400s below: the session itself is valid, but the
    // current request is too large.
    if (this._isContextOverflowError(e) && !state.contextOverflowRecoveredThisCall) {
      state.contextOverflowRecoveredThisCall = true;
      const beforeTokens = this._estimateMessageTokens(messages);
      const systemTokens = this._estimateTokens(ctx.systemPrompt || '');
      const ceiling = Number(ctx.hardCeiling) > 0 ? Number(ctx.hardCeiling) : DEFAULT_CONTEXT_WINDOW;
      const modelRoom = Math.max(
        CONTEXT_OVERFLOW_RETRY_FLOOR_TOKENS,
        ceiling - systemTokens - RESPONSE_HEADROOM_TOKENS,
      );
      const target = Math.max(
        CONTEXT_OVERFLOW_RETRY_FLOOR_TOKENS,
        Math.min(modelRoom, Math.floor(ceiling * CONTEXT_OVERFLOW_RETRY_FRACTION)),
      );
      this.log.warn(`[budget] Context overflow in ${sessionKey}; compacting ${beforeTokens} msg tokens to retry under ~${target}`);
      if (opts.onStatus) {
        try { opts.onStatus({ type: 'context_overflow_recover', beforeTokens, targetTokens: target }); } catch { /* silent: best-effort UI callback */ }
      }
      let compacted = await this._compactHistory(sessionKey, messages, target, opts.onStatus, {
        systemTokens,
        beforeMessageTokens: beforeTokens,
        limitTokens: ceiling,
        reason: 'context-overflow',
        sessionId: opts.channelId || sessionKey,
        platform: opts.platform || null,
        userId: opts.userId || null,
        userName: opts.userName || null,
        memoryEnvelope: opts.memoryEnvelope || null,
        authProfile: opts.authProfile || 'personal',
        modelRoutingOverride: opts.modelRoutingOverride || null,
      });
      compacted = this._sanitizeMessages(compacted);
      let afterTokens = this._estimateMessageTokens(compacted);
      if (afterTokens >= beforeTokens) {
        compacted = this._sanitizeMessages(this._trimMessagesToTokenBudget(messages, target));
        afterTokens = this._estimateMessageTokens(compacted);
      }
      if (opts.onStatus) {
        try { opts.onStatus({ type: 'context_overflow_retry', beforeTokens, afterTokens, targetTokens: target }); } catch { /* silent: best-effort UI callback */ }
      }
      this.log.warn(`[budget] Context overflow recovery retry: ${beforeTokens} → ${afterTokens} msg tokens`);
      return { action: 'continue', messages: compacted };
    }

    // 400 with mismatched tool_use/tool_result pairs — try to recover by
    // re-sanitizing, then fall back to clearing the session entirely.
    if (e.status === 400 && e.message?.includes('tool_use') && e.message?.includes('tool_result') && !state.sessionRecoveredThisCall) {
      state.sessionRecoveredThisCall = true;
      this.log.warn(`Corrupted session in ${sessionKey} — attempting re-sanitization`);
      const sanitized = this._sanitizeMessages(messages);
      if (sanitized.length > 1) {
        this.log.info(`Re-sanitized to ${sanitized.length} messages — retrying`);
        return { action: 'continue', messages: sanitized };
      }
      this.log.warn(`Re-sanitization insufficient for ${sessionKey} — clearing session`);
      this.sessions.clearSession(sessionKey);
      return { action: 'continue', messages: [{ role: 'user', content: opts.content }] };
    }

    if (e.status === 400) {
      this.log.error('Request params — model:', this.config.model, 'msgs:', messages.length, 'tools:', this.tools.getToolDefinitions().length);
    }

    if (e.status === 429) {
      this.log.warn('Rate limited, waiting 5s...');
      await this._sleep(5000);
      return { action: 'continue' };
    }

    if (e.status === 529) {
      this.log.warn('API overloaded, waiting 10s...');
      await this._sleep(10000);
      return { action: 'continue' };
    }

    if (e.status === 500 || e.status === 502 || e.status === 503) {
      state.apiRetries = (state.apiRetries || 0) + 1;
      if (state.apiRetries <= 5) {
        const delay = state.apiRetries * 5000;
        this.log.warn(`API server error (${e.status}), retry ${state.apiRetries}/5 in ${delay / 1000}s...`);
        if (opts.onStatus) { try { opts.onStatus({ type: 'api_retry', status: e.status, attempt: state.apiRetries, maxAttempts: 5, delaySec: delay / 1000 }); } catch { /* silent: best-effort UI callback */ } }
        await this._sleep(delay);
        return { action: 'continue' };
      }
      this.log.error(`API server error (${e.status}) — all 5 retries exhausted for session ${sessionKey}`);
    }

    // Network-level failures (no HTTP status). Undici throws a TypeError
    // with message 'fetch failed' when the TCP connection drops mid-
    // stream, the TLS handshake times out, DNS fails, or the peer sends
    // a reset. Also covers ECONNRESET / ETIMEDOUT / ENOTFOUND / socket
    // hang up / premature close. This hits a LOT on custom OAI-compatible
    // providers whose streaming endpoints are less forgiving than
    // Anthropic's — without a retry branch the turn silently dies.
    const msg = (e?.message || '') + ' ' + (e?.cause?.message || '') + ' ' + (e?.cause?.code || '');
    const isNetworkFail = !e.status && /fetch failed|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|Premature close|network|aborted|terminated/i.test(msg);
    if (isNetworkFail) {
      state.apiRetries = (state.apiRetries || 0) + 1;
      if (state.apiRetries <= 5) {
        const delay = Math.min(state.apiRetries * 3000, 15000);
        this.log.warn(`Network error (${(e.message || '').substring(0, 80)}), retry ${state.apiRetries}/5 in ${delay / 1000}s...`);
        if (opts.onStatus) {
          try { opts.onStatus({ type: 'api_retry', status: 'network', attempt: state.apiRetries, maxAttempts: 5, delaySec: delay / 1000 }); } catch { /* silent: best-effort UI callback */ }
        }
        await this._sleep(delay);
        return { action: 'continue' };
      }
      this.log.error(`Network error — all 5 retries exhausted for session ${sessionKey}`);
    }

    if (opts.onError) opts.onError(e);
    return { action: 'rethrow' };
  }

  /**
   * After tool dispatch: stitch the tool_results into messages, persist a
   * compressed copy to session history, then trim historical tool results
   * from previous iterations (in both the in-memory messages array and
   * the session DB) so the context window doesn't bloat.
   *
   * Mutates `messages` in place. Idempotent across iterations.
   */
  _persistToolResults(sessionKey, messages, toolResults, iterations, inlineImages = []) {
    const images = Array.isArray(inlineImages) ? inlineImages.filter(b => b?.type === 'image') : [];
    if (images.length) {
      // Keep up to the 2 most recent inline-image tool results so the model
      // can compare two images side by side (e.g. before/after frames) without
      // ping-ponging between them, while still bounding multimodal context size.
      const MAX_RETAINED_INLINE_IMAGE_MSGS = 1; // 1 previous + the 1 being appended below = 2 total
      const imageMsgIndices = [];
      for (let i = 0; i < messages.length; i++) {
        const msg = messages[i];
        if (msg?.role !== 'user' || !Array.isArray(msg.content)) continue;
        if (msg.content.some(b => b?.type === 'tool_result') && msg.content.some(b => b?.type === 'image')) {
          imageMsgIndices.push(i);
        }
      }
      const dropCount = Math.max(0, imageMsgIndices.length - MAX_RETAINED_INLINE_IMAGE_MSGS);
      for (let k = 0; k < dropCount; k++) {
        const msg = messages[imageMsgIndices[k]];
        msg.content = msg.content.filter(b => b?.type !== 'image');
      }
    }
    // Image bytes are never written to the session store.
    // Stable history: store exactly what the model was sent and leave earlier
    // results alone. Rewriting consumed results after every iteration cut
    // them to 200-char stubs one step later (the model could no longer
    // re-read what it had fetched) and changed the request prefix on every
    // call, defeating the provider prompt cache. The cut now happens once,
    // in _flushDeferredHistory, and only when the context needs the room.
    const toolResultRowId = this.sessions.addMessage(sessionKey, 'user', toolResults);
    messages.push(attachMessageRowId(
      { role: 'user', content: images.length ? [...toolResults, ...images] : toolResults },
      toolResultRowId,
    ));
  }

  /**
   * Apply the deferred tool-result truncation: every consumed tool_result
   * (all user messages but the last) is cut to DEFERRED_TOOL_RESULT_CHARS in
   * the session DB and, when `messages` is given, in memory with the same
   * bytes, so the next turn reloads what this call sends. Mutates `messages`
   * in place. Idempotent. Returns the number of in-memory blocks cut.
   */
  _flushDeferredHistory(sessionKey, messages, reason = '') {
    try {
      this.sessions?.truncateConsumedToolResults?.(sessionKey, DEFERRED_TOOL_RESULT_CHARS);
    } catch (e) {
      this.log.warn(`[history-stable] DB flush failed (${reason}): ${e.message}`);
    }
    if (!Array.isArray(messages)) return 0;
    let lastUser = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i]?.role === 'user') { lastUser = i; break; }
    }
    let cut = 0;
    for (let i = 0; i < lastUser; i++) {
      const msg = messages[i];
      if (msg?.role !== 'user' || !Array.isArray(msg.content)) continue;
      let changed = false;
      const next = msg.content.map(block => {
        if (block?.type !== 'tool_result') return block;
        const summary = truncateToolResultText(block.content, DEFERRED_TOOL_RESULT_CHARS);
        if (summary === block.content) return block;
        changed = true;
        cut++;
        return { ...block, content: summary };
      });
      if (changed) msg.content = next;
    }
    if (cut) this.log.info(`[history-stable] ${reason || 'flush'}: cut ${cut} consumed tool result(s) in ${sessionKey}`);
    return cut;
  }

  _duplicateToolResult(toolBlock, firstToolUseId) {
    return {
      type: 'tool_result',
      tool_use_id: toolBlock.id,
      content: JSON.stringify({
        error: `Duplicate ${toolBlock.name} call skipped: identical input was already requested in this tool batch.`,
        duplicateOf: firstToolUseId,
        note: 'Use the first matching result already returned in this batch. Do not call the same tool with the same input again.',
      }),
    };
  }

  _dedupeToolBlocksForBatch(toolBlocks) {
    const seen = new Map();
    const executable = [];
    const skippedById = new Map();
    const duplicateCounts = new Map();

    for (const tb of toolBlocks || []) {
      const callHash = this._hashToolCall(tb.name, tb.input);
      const first = seen.get(callHash);
      if (!first) {
        seen.set(callHash, { id: tb.id, name: tb.name });
        executable.push(tb);
        continue;
      }
      skippedById.set(tb.id, this._duplicateToolResult(tb, first.id));
      duplicateCounts.set(tb.name, (duplicateCounts.get(tb.name) || 0) + 1);
    }

    const duplicateCount = skippedById.size;
    return {
      executable,
      skippedById,
      duplicateCount,
      duplicateCounts,
      critical: duplicateCount >= DUPLICATE_TOOL_BATCH_CRITICAL,
    };
  }

  /**
   * Run all tool_use blocks in this turn, returning the collected
   * tool_result blocks plus aggregated flags. Handles:
   *
   *   - parallel-safe tools (read-only, no cross-tool side effects) run
   *     concurrently with Promise.all
   *   - other tools run sequentially
   *   - mixed batches: parallel-safe prefixes are batched, then a
   *     sequential tool runs, then the next parallel-safe prefix, etc.
   *   - abort: each tool is raced against the abort signal so a stuck
   *     tool doesn't block the loop. The race resolves to a synthetic
   *     "Aborted by user." tool_result.
   *
   * Returns:
   *   { toolResults, criticalBlock, delegated }
   * where criticalBlock is OR'd from any per-tool loop-detector trip,
   * and delegated is true if any tool was delegate_task.
   */
  async _executeToolBatch(toolBlocks, ctx) {
    const { abortSignal, sessionKey, loopTracker, toolLog, opts } = ctx;
    let toolResults = [];
    let criticalBlock = false;
    let delegated = false;
    const inlineImages = [];

    // Safe-to-parallelize calls: read-only, judged per call (a read-only
    // shell command or a GET fetch qualifies; anything unknown runs serially).
    // Shell tools run by a connected CLI client always stay serial.
    const concurrencyCtx = { localExec: opts.platform !== 'cli' };
    const isParallelSafe = (tb) => {
      try { return isConcurrencySafe(tb, concurrencyCtx) === true; } catch { return false; }
    };

    const runOne = async (toolBlock) => {
      const r = await this._executeOneTool(toolBlock, { abortSignal, sessionKey, loopTracker, toolLog, opts });
      if (r.criticalBlock) criticalBlock = true;
      if (r.delegated) delegated = true;
      if (r.inlineImages?.length) inlineImages.push(...r.inlineImages);
      return r.result;
    };

    // Race externally backed read tools against a hard deadline. Provider
    // socket timeouts are not enough: DNS/proxy/stream edge cases can leave
    // the Promise unsettled and strand the whole agent turn.
    const toolHardTimeoutMs = (tb) => {
      if (!tb?.name) return 0;
      if (tb.name === 'web_search') return 30000;
      if (tb.name === 'web_fetch') return 60000;
      return 0;
    };

    const timedOutToolResult = (tb, timeoutMs) => ({
      type: 'tool_result',
      tool_use_id: tb.id,
      content: JSON.stringify({
        timeout: true,
        recoverable: true,
        error: `Tool ${tb.name} timed out after ${Math.round(timeoutMs / 1000)}s.`,
        note: 'The session was unblocked. Continue with available context, try a narrower request, or use a different source instead of waiting on the same call.',
      }),
    });

    const guardedRunOne = (tb) => {
      const timeoutMs = toolHardTimeoutMs(tb);
      const running = runOne(tb).catch(e => ({
        type: 'tool_result',
        tool_use_id: tb.id,
        content: JSON.stringify({
          error: `Tool ${tb.name} failed before returning a result: ${e.message}`,
          recoverable: true,
        }),
      }));
      if (!timeoutMs) return running;

      let timer;
      const timeout = new Promise(resolve => {
        timer = setTimeout(() => {
          const result = timedOutToolResult(tb, timeoutMs);
          const resultContent = result.content;
          const detail = this._toolInputSummary(tb.name, tb.input);
          this.log.warn(`[tool-timeout] ${tb.name} exceeded ${timeoutMs}ms in ${sessionKey}`);
          if (opts.onStatus) {
            try {
              opts.onStatus({
                type: 'tool_exec_done',
                tool: tb.name,
                detail,
                durationMs: timeoutMs,
                resultChars: resultContent.length,
                error: `Timed out after ${Math.round(timeoutMs / 1000)}s`,
                timeout: true,
              });
            } catch { /* silent: best-effort UI callback */ }
          }
          toolLog.push({
            tool: tb.name,
            input: JSON.stringify(tb.input).substring(0, 300),
            resultPreview: resultContent.substring(0, 300),
            succeeded: false,
            exitCode: null,
            timeout: true,
          });
          resolve(result);
        }, timeoutMs);
        timer.unref?.();
      });

      return Promise.race([
        running.finally(() => { if (timer) clearTimeout(timer); }),
        timeout,
      ]);
    };

    // Race each tool against the abort signal so a stuck tool doesn't block the loop
    const interruptedToolResult = (tb) => ({
      type: 'tool_result',
      tool_use_id: tb.id,
      content: JSON.stringify({
        interrupted: true,
        error: 'Interrupted by user before this tool completed.',
        note: 'Only the current generation/tool execution was stopped. Preserve the conversation/task context and wait for the next user instruction.',
      }),
    });

    const abortRace = abortSignal ? (tb) => Promise.race([
      guardedRunOne(tb),
      new Promise(resolve => {
        const onAbort = () => resolve(interruptedToolResult(tb));
        if (abortSignal.aborted) { onAbort(); return; }
        abortSignal.addEventListener('abort', onAbort, { once: true });
      }),
    ]) : guardedRunOne;

    const deduped = this._dedupeToolBlocksForBatch(toolBlocks);
    if (deduped.duplicateCount > 0) {
      const detail = [...deduped.duplicateCounts.entries()].map(([name, count]) => `${name}×${count}`).join(', ');
      this.log.warn(`[loop-detect] Skipped ${deduped.duplicateCount} duplicate tool calls in one batch (${detail})`);
      if (opts.onStatus) {
        try { opts.onStatus({ type: 'duplicate_tool_batch', skipped: deduped.duplicateCount, tools: Object.fromEntries(deduped.duplicateCounts) }); } catch { /* silent: best-effort UI callback */ }
      }
      if (deduped.critical) criticalBlock = true;
    }

    const executableBlocks = deduped.executable;
    const actualResults = [];
    const allParallel = executableBlocks.length > 1 && executableBlocks.every(isParallelSafe);
    if (allParallel) {
      this.log.info(`[agent] Executing ${executableBlocks.length} tools in parallel: ${executableBlocks.map(t => t.name).join(', ')}`);
      if (opts.onStatus) { try { opts.onStatus({ type: 'parallel_exec', count: executableBlocks.length, tools: executableBlocks.map(t => t.name) }); } catch { /* silent: best-effort UI callback */ } }
      const results = await Promise.all(executableBlocks.map(tb => abortRace(tb)));
      actualResults.push(...results);
    } else {
      // Mixed batch: run parallel-safe prefix concurrently, then sequential remainder
      let i = 0;
      while (i < executableBlocks.length && !abortSignal?.aborted) {
        // Collect contiguous parallel-safe run
        const batch = [];
        while (i < executableBlocks.length && isParallelSafe(executableBlocks[i])) {
          batch.push(executableBlocks[i]);
          i++;
        }
        if (batch.length > 1) {
          this.log.info(`[agent] Parallel batch: ${batch.length} tools (${batch.map(t => t.name).join(', ')})`);
          if (opts.onStatus) { try { opts.onStatus({ type: 'parallel_exec', count: batch.length, tools: batch.map(t => t.name) }); } catch { /* silent: best-effort UI callback */ } }
          const results = await Promise.all(batch.map(tb => abortRace(tb)));
          actualResults.push(...results);
        } else if (batch.length === 1) {
          actualResults.push(await abortRace(batch[0]));
        }
        if (abortSignal?.aborted) break;
        // Execute next sequential tool
        if (i < executableBlocks.length) {
          actualResults.push(await abortRace(executableBlocks[i]));
          i++;
        }
      }
    }

    const actualById = new Map(actualResults.map(r => [r?.tool_use_id, r]).filter(([id]) => Boolean(id)));
    toolResults = toolBlocks.map(tb => (
      actualById.get(tb.id)
      || deduped.skippedById.get(tb.id)
      || interruptedToolResult(tb)
    ));

    const seen = new Set(toolResults.map(r => r?.tool_use_id).filter(Boolean));
    for (const tb of toolBlocks) {
      if (!seen.has(tb.id)) {
        toolResults.push(interruptedToolResult(tb));
      }
    }

    return { toolResults, criticalBlock, delegated, inlineImages };
  }

  /**
   * Handle the max_tokens stop reason — the model started a tool call
   * but ran out of output budget mid-JSON, so the tool block is unusable.
   * Persists the partial assistant text (or a placeholder), pushes a
   * system reminder telling the model to break its operation up, and
   * lets the loop continue.
   */
  _handleMaxTokens(ctx) {
    const { iterations, iterUsage, responseText, sessionKey, opts, messages } = ctx;
    this.log.warn(`[agent] Iter ${iterations}: hit max_tokens (${iterUsage.output_tokens || '?'} out) — tool call truncated`);
    if (opts.onStatus) { try { opts.onStatus({ type: 'truncated', iteration: iterations, outputTokens: iterUsage.output_tokens }); } catch { /* silent: best-effort UI callback */ } }
    // Store what we have (text only, skip truncated tool blocks)
    if (responseText) {
      const truncatedRowId = this.sessions.addMessage(sessionKey, 'assistant', responseText);
      messages.push(attachMessageRowId({ role: 'assistant', content: [{ type: 'text', text: responseText }] }, truncatedRowId));
    } else {
      const truncatedRowId = this.sessions.addMessage(sessionKey, 'assistant', '[Response truncated at output token limit]');
      messages.push(attachMessageRowId({ role: 'assistant', content: [{ type: 'text', text: '[Response truncated at output token limit]' }] }, truncatedRowId));
    }
    const retryRowId = this.sessions.addMessage(sessionKey, 'user', '[System: output truncated, retry with smaller operations]');
    messages.push(attachMessageRowId({ role: 'user', content: '[SYSTEM: Your last response was truncated at the output token limit. Your tool call was NOT executed because the JSON was incomplete. Break large operations into smaller steps — write files in sections using edit_file to append, or split into multiple files. Do NOT attempt to write an entire large file in one tool call.]' }, retryRowId));
  }

  _shouldDeferWorkflowText(sessionKey, opts = {}) {
    if (!opts.onTextDelta || !this.workflows?.get) return false;
    const wf = this.workflows.get(sessionKey);
    if (!wf || wf.workflow_kind !== 'spore-code') return false;
    if (opts.platform === 'cli' && opts.projectContext?.mode === 'plan') return true;
    // Execute/verify/debug turns have final-answer gatekeeping. If we
    // stream candidate final text immediately, the user sees both the
    // rejected answer and the repaired answer. Buffer text until the
    // final repair checks pass; tool-use preambles are flushed as soon
    // as we know the iteration is not a final answer.
    return ['execute', 'verify', 'debug'].includes(wf.phase);
  }

  _persistAssistantFinalText(sessionKey, text) {
    if (!text) return false;
    if (this.workflows?.shouldPersistFinalText
      && !this.workflows.shouldPersistFinalText(sessionKey, text)) {
      this.log.debug?.(`[workflow] suppressing hidden control artifact from visible history for ${sessionKey}`);
      return false;
    }
    this.sessions.addMessage(sessionKey, 'assistant', text);
    return true;
  }

  /**
   * Finalize the iteration when the model produced no tool_use blocks
   * (or signalled end_turn). Persists the assistant text to session
   * history, suppresses re-emission if the text was already streamed as
   * intermediate, and detects mid-stream interjections that should keep
   * the loop running for one more iteration.
   *
   * Returns { action: 'continue' | 'break', finalText, lastSentIntermediate, workflowRepairAttempts, workflowRepairReason, plannerFinalReviewAttempts, rawToolMarkupRepairAttempts, toolOverride? }
   * — the caller mutates messages in place when a continuation is needed
   * (the response.content is pushed onto messages here).
   */
  _substantialToolWorkForPlannerReview(toolLog = []) {
    const items = Array.isArray(toolLog) ? toolLog : [];
    if (items.length >= 6) return true;
    const mutating = new Set(['write_file', 'edit_file', 'patch_file', 'remote_write_file', 'exec', 'run_tests', 'bg_kill']);
    const verification = /\b(?:go\s+test|npm\s+(?:run\s+)?test|pnpm\s+(?:run\s+)?test|yarn\s+(?:run\s+)?test|bun\s+(?:run\s+)?test|pytest|cargo\s+test|git\s+diff\s+--check|gofmt|go\s+fmt)\b/i;
    const hasMutation = items.some(t => mutating.has(t?.tool));
    const hasVerification = items.some(t => verification.test(String(t?.input || '')));
    const hasFailure = items.some(t => !t?.pending && (t?.succeeded === false || (Number.isFinite(Number(t?.exitCode)) && Number(t.exitCode) !== 0)));
    return (hasMutation && (hasVerification || items.length >= 3)) || hasFailure;
  }

  async _plannerFinalReview(ctx = {}) {
    const {
      sessionKey,
      opts = {},
      messages = [],
      finalText = '',
      toolLog = [],
      client,
      abortSignal,
      systemPrompt,
      activeModel,
      plannerModel,
      isCasualChat,
      iterations,
      tokenState,
    } = ctx;
    if (!this.plannerAdvisor?.sporeCodeAggressiveEnabled?.(opts)) return null;
    // No unauthorized advisor call on a chatgpt-sub turn.
    if (this._isSubscriptionTurn(activeModel, opts)) return null;
    if (this._isSubscriptionTurn(plannerModel, opts)) return null;
    if (!this._substantialToolWorkForPlannerReview(toolLog)) return null;
    if (!String(finalText || '').trim()) return null;
    if (!plannerModel) return null;
    try {
      const advisor = await this.plannerAdvisor.advise({
        force: true,
        reasons: ['final_review'],
        sessionKey,
        opts,
        client,
        abortSignal,
        messages: [
          ...messages.slice(-12),
          { role: 'assistant', content: [{ type: 'text', text: String(finalText || '').slice(0, 4000) }] },
        ],
        systemPrompt,
        activeModel,
        plannerModel,
        isCasualChat,
        iteration: iterations,
        toolLog,
        tokenState,
        workflowStatus: opts.workflowStatus || null,
        advisorRequest: {
          goal: 'Review the agent draft before it is sent to the user after substantial Persona Code tool activity.',
          current_blocker: 'Final review: check whether the draft overclaims, misses verification, ignores tool evidence, or should run one more focused check before finalizing.',
          evidence: this._toolLogEvidenceSummary(toolLog),
          next_options: [
            'Approve the final answer as evidence-grounded.',
            'Ask the agent to revise wording to match recorded evidence.',
            'Tell the agent to run one narrow missing verification check before finalizing.',
          ],
          what_i_tried: String(finalText || '').slice(0, 1200),
          allow_escalation: false,
        },
      });
      if (advisor?.skipped) {
        this._emitPlannerAdvisorStatus(opts, {
          type: 'planner:skipped',
          reason: advisor.reason || 'final_review_skipped',
          model: plannerModel,
          activeModel,
          phase: 'final_review',
        });
        this.workflows?.recordPlannerAdvisorEvent?.(sessionKey, {
          status: 'skipped',
          phase: 'final_review',
          reason: advisor.reason || 'final_review_skipped',
          model: plannerModel,
          activeModel,
        });
        return null;
      }
      if (!advisor?.advice) return null;
      const preview = String(advisor.rendered || '').replace(/\s+/g, ' ').slice(0, 300);
      this.log.info(`[planner-advisor] final review for ${sessionKey}: ${(advisor.reasons || []).join(',')} (${advisor.elapsedMs || 0}ms)`);
      this._emitPlannerAdvisorStatus(opts, {
        type: 'planner:advice',
        reasons: advisor.reasons || ['final_review'],
        model: advisor.plannerModel || plannerModel,
        activeModel,
        elapsedMs: advisor.elapsedMs || 0,
        usage: advisor.usage || null,
        preview,
        escalate: false,
        phase: 'final_review',
        fallback: !!advisor.fallback,
        malformed: !!advisor.malformed,
      });
      this.workflows?.recordPlannerAdvisorEvent?.(sessionKey, {
        status: 'advice',
        phase: 'final_review',
        reasons: advisor.reasons || ['final_review'],
        model: advisor.plannerModel || plannerModel,
        activeModel,
        elapsedMs: advisor.elapsedMs || 0,
        usage: advisor.usage || null,
        preview,
        fallback: !!advisor.fallback,
        malformed: !!advisor.malformed,
        rawPreview: advisor.rawText || null,
      });
      return advisor;
    } catch (e) {
      this.log.warn(`[planner-advisor] final review failed for ${sessionKey}: ${e.message}`);
      this._emitPlannerAdvisorStatus(opts, {
        type: 'planner:skipped',
        reason: 'final_review_error',
        error: e.message,
        model: plannerModel,
        activeModel,
        phase: 'final_review',
      });
      this.workflows?.recordPlannerAdvisorEvent?.(sessionKey, {
        status: 'error',
        phase: 'final_review',
        reason: 'final_review_error',
        error: e.message,
        model: plannerModel,
        activeModel,
      });
      return null;
    }
  }

  _isWorkflowRepairMetaResponse(text = '') {
    const s = String(text || '');
    if (!s.trim()) return false;
    if (/\b(?:false trigger|nothing to repair|repair turn|repair prompt|guard reason|workflow guard|validator)\b/i.test(s)) return true;
    if (/\bmy bad\b/i.test(s) && /\b(?:claim|evidence|repair|tests?|verification|workflow|guard)\b/i.test(s)) return true;
    if (/\bI\s+(?:did not|didn't)\s+actually\s+run\b.{0,80}\btests?\b/i.test(s)) return true;
    if (/\bshould(?:'| ha)?ve\s+been\s+clearer\b/i.test(s) && /\b(?:tests?|verification|claim)\b/i.test(s)) return true;
    return false;
  }

  async _handleEndTurn(ctx) {
    const { response, responseText, sessionKey, opts, messages } = ctx;
    let { finalText, lastSentIntermediate } = ctx;
    let workflowRepairAttempts = ctx.workflowRepairAttempts || 0;
    let workflowRepairReason = ctx.workflowRepairReason || null;
    let plannerFinalReviewAttempts = ctx.plannerFinalReviewAttempts || 0;
    let rawToolMarkupRepairAttempts = ctx.rawToolMarkupRepairAttempts || 0;
    finalText = responseText || '';
    const pendingIj = this._pendingInterjections.get(sessionKey);
    const hasPendingInterjection = pendingIj && pendingIj.length > 0;
    if (!hasPendingInterjection) {
      const toolMarkupRepair = this._rawToolMarkupEndTurnRepair({ responseText: finalText, opts, attempts: rawToolMarkupRepairAttempts });
      if (toolMarkupRepair?.prompt) {
        rawToolMarkupRepairAttempts += 1;
        this.log.warn(`[response-repair] Raw tool-call markup in final text for ${sessionKey}; requesting executable tool retry`);
        if (opts.onStatus) {
          try {
            opts.onStatus({
              type: 'response_repair',
              reason: 'raw_tool_markup',
              attempt: rawToolMarkupRepairAttempts,
              limit: toolMarkupRepair.limit,
            });
          } catch { /* best effort */ }
        }
        messages.push({ role: 'assistant', content: response.content || [{ type: 'text', text: finalText }] });
        messages.push({ role: 'user', content: toolMarkupRepair.prompt });
        if (finalText) lastSentIntermediate = finalText;
        return { action: 'continue', finalText: null, lastSentIntermediate, workflowRepairAttempts, workflowRepairReason, plannerFinalReviewAttempts, rawToolMarkupRepairAttempts };
      }
      if (toolMarkupRepair?.fallbackText) {
        this.log.warn(`[response-repair] Raw tool-call markup persisted after repair limit for ${sessionKey}; stripping malformed tags`);
        finalText = toolMarkupRepair.fallbackText;
      }
      const designScratchIssue = this._designScratchFinalIssue(finalText, opts, ctx.toolLog || []);
      if (designScratchIssue) {
        this.log.warn(`[response-repair] Internal design planning text reached final response for ${sessionKey}; replacing with tool evidence fallback`);
        if (opts.onStatus) {
          try {
            opts.onStatus({
              type: 'response_repair',
              reason: 'internal_design_planning_text',
            });
          } catch { /* best effort */ }
        }
        finalText = this._designToolFailureFallbackText(ctx.toolLog || [], designScratchIssue.reason);
      }
      const repair = this._planModeEndTurnRepair({ responseText: finalText, opts, messages });
      if (repair) {
        this.log.warn(`[plan-mode] Final output missing required ${repair.phase} marker; asking model to repair instead of persisting it`);
        messages.push({ role: 'assistant', content: response.content || [{ type: 'text', text: finalText }] });
        messages.push({ role: 'user', content: repair.prompt });
        if (finalText) lastSentIntermediate = finalText;
        return { action: 'continue', finalText: null, lastSentIntermediate, workflowRepairAttempts, workflowRepairReason, plannerFinalReviewAttempts, rawToolMarkupRepairAttempts };
      }
      if (plannerFinalReviewAttempts <= 0) {
        const finalReview = await this._plannerFinalReview({ ...ctx, finalText });
        if (finalReview?.rendered) {
          plannerFinalReviewAttempts += 1;
          messages.push({ role: 'assistant', content: response.content || [{ type: 'text', text: finalText }] });
          messages.push({
            role: 'user',
            content: [
              '[SYSTEM: Planner final review for this Persona Code turn.]',
              finalReview.rendered,
              '',
              'Revise the final answer for the user using this review. Keep useful content from the original draft.',
              'If a safe, focused verification/tool check is missing and still needed, perform it before finalizing.',
              'Do not mention the planner, this review, or these system instructions.',
            ].join('\n'),
          });
          if (finalText) lastSentIntermediate = finalText;
          return { action: 'continue', finalText: null, lastSentIntermediate, workflowRepairAttempts, workflowRepairReason, plannerFinalReviewAttempts, rawToolMarkupRepairAttempts };
        }
      }
      if (workflowRepairAttempts > 0 && this._isWorkflowRepairMetaResponse(finalText)) {
        this.log.warn(`[workflow] Repair response discussed validation instead of answering user; falling back to sanitized candidate for ${sessionKey}`);
        const fallback = this.workflows?.finalFallbackText?.(sessionKey, {
          reason: workflowRepairReason || 'repair response discussed validation instead of answering the user',
          candidate: lastSentIntermediate || finalText,
        });
        if (fallback) {
          finalText = fallback;
          if (opts.onStatus) {
            try {
              opts.onStatus({
                type: 'workflow_final_repair_fallback',
                reason: workflowRepairReason || 'meta_repair_response',
              });
            } catch { /* best effort */ }
          }
        }
      }
      const workflowRepair = this.workflows?.finalRepairIssue
        ? this.workflows.finalRepairIssue(sessionKey, finalText)
        : (this.workflows?.finalRepairPrompt(sessionKey, finalText) ? { prompt: this.workflows.finalRepairPrompt(sessionKey, finalText), reason: 'final answer did not match recorded workflow evidence' } : null);
      if (workflowRepair) {
        const continueWithTools = !!workflowRepair.allowTools;
        const configuredLimit = continueWithTools
          ? this.config.workflowIncompleteContinuationLimit
          : this.config.workflowFinalRepairLimit;
        const defaultLimit = continueWithTools ? 4 : 1;
        const repairLimit = Number.isFinite(Number(configuredLimit))
          ? Math.max(0, Number(configuredLimit))
          : defaultLimit;
        if (workflowRepairAttempts >= repairLimit) {
          this.log.warn(`[workflow] Final response failed validation after ${workflowRepairAttempts} repair attempt(s); using deterministic evidence summary for ${sessionKey}`);
          const fallback = this.workflows?.finalFallbackText?.(sessionKey, { reason: workflowRepair.reason, candidate: lastSentIntermediate || finalText });
          if (fallback) {
            finalText = fallback;
          } else {
            finalText = [
              'I am stopping here instead of sending another correction because the workflow guard could not validate the model final answer.',
              `Guard reason: ${workflowRepair.reason || 'final answer did not match recorded workflow evidence'}.`,
            ].join('\n');
          }
        } else {
          workflowRepairAttempts += 1;
          workflowRepairReason = workflowRepair.reason || 'validation failed';
          this.log.warn(`[workflow] Final response needs repair for ${sessionKey}: ${workflowRepair.reason || 'validation failed'}`);
          if (opts.onStatus) {
            try {
              opts.onStatus({
                type: 'workflow_final_repair',
                reason: workflowRepair.reason || 'validation failed',
                attempt: workflowRepairAttempts,
                limit: repairLimit,
              });
            } catch { /* best effort */ }
          }
          messages.push({ role: 'assistant', content: response.content || [{ type: 'text', text: finalText }] });
          messages.push({ role: 'user', content: workflowRepair.prompt });
          if (finalText) lastSentIntermediate = finalText;
          const toolOverride = continueWithTools && workflowRepair.toolNames
            ? this._toolDefinitionsByName(workflowRepair.toolNames, opts)
            : null;
          return {
            action: 'continue',
            finalText: null,
            lastSentIntermediate,
            workflowRepairAttempts,
            workflowRepairReason,
            plannerFinalReviewAttempts,
            rawToolMarkupRepairAttempts,
            ...(continueWithTools ? (toolOverride ? { toolOverride } : {}) : { toolOverride: [] }),
          };
        }
      }
    }
    const wfStatus = this.workflows?.recordFinalText(sessionKey, opts, finalText);
    if (wfStatus) this._emitWorkflowStatus(opts, wfStatus);
    // Store user-visible final text. Hidden workflow control artifacts
    // remain in workflow state instead of becoming ordinary chat history.
    if (finalText) this._persistAssistantFinalText(sessionKey, finalText);
    // If the final text was already sent as intermediate, don't re-send it
    if (finalText && finalText === lastSentIntermediate) finalText = null;
    // Before breaking: if a user interjection arrived while we were streaming,
    // don't exit — send the current text as intermediate and continue the loop
    // so the interjection gets processed on the next iteration.
    if (hasPendingInterjection) {
      this.log.info(`[interject] Interjection pending at end_turn — continuing loop`);
      if (finalText && opts.onTextDelta) {
        // The text was already streamed via deltas, just record it
        lastSentIntermediate = finalText;
      } else if (finalText && typeof opts.onIntermediateText === 'function') {
        // Non-streaming surface: the finished answer must be posted before
        // the loop pivots to the interjection. Otherwise it is stored in
        // history and the user never sees it.
        try { opts.onIntermediateText(finalText); } catch { /* best-effort surface callback */ }
        lastSentIntermediate = finalText;
      }
      messages.push({ role: 'assistant', content: response.content });
      finalText = null;
      return { action: 'continue', finalText, lastSentIntermediate, workflowRepairAttempts, workflowRepairReason, plannerFinalReviewAttempts, rawToolMarkupRepairAttempts };
    }
    return { action: 'break', finalText, lastSentIntermediate, workflowRepairAttempts, workflowRepairReason, plannerFinalReviewAttempts, rawToolMarkupRepairAttempts };
  }

  _decodeRawToolXmlEntities(value) {
    return String(value || '')
      .replace(/&quot;/g, '"')
      .replace(/&#34;/g, '"')
      .replace(/&apos;/g, '\'')
      .replace(/&#39;/g, '\'')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&');
  }

  _extractBalancedJsonText(source, fromIndex = 0) {
    const raw = String(source || '');
    const startObj = raw.indexOf('{', Math.max(0, fromIndex));
    const startArr = raw.indexOf('[', Math.max(0, fromIndex));
    const starts = [startObj, startArr].filter(i => i >= 0);
    if (starts.length === 0) return null;
    const start = Math.min(...starts);
    const rootOpen = raw[start];
    const rootClose = rootOpen === '{' ? '}' : ']';
    const stack = [];
    let inString = false;
    let escaped = false;
    for (let i = start; i < raw.length; i++) {
      const ch = raw[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
        continue;
      }
      if (ch === '{' || ch === '[') {
        stack.push(ch);
        continue;
      }
      if (ch === '}' || ch === ']') {
        const open = stack.pop();
        if ((ch === '}' && open !== '{') || (ch === ']' && open !== '[')) return null;
        if (stack.length === 0) {
          if (ch !== rootClose) return null;
          return raw.slice(start, i + 1);
        }
      }
    }
    return null;
  }

  _parseRawToolJsonInput(jsonText, toolName = '') {
    const raw = this._decodeRawToolXmlEntities(String(jsonText || '').trim());
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const args = parsed.arguments || parsed.parameters || parsed.input || parsed.args;
        if (args && (parsed.name || parsed.tool) && (!toolName || [parsed.name, parsed.tool].includes(toolName))) {
          if (typeof args === 'string') return this._parseRawToolJsonInput(args, toolName);
          if (args && typeof args === 'object' && !Array.isArray(args)) return args;
        }
      }
      return parsed;
    } catch {
      return null;
    }
  }

  _extractRawToolParameters(body = '') {
    const input = {};
    let count = 0;
    const readAttr = (attrs, key) => {
      const re = new RegExp(`${key}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s/>]+))`, 'i');
      const match = re.exec(attrs || '');
      return this._decodeRawToolXmlEntities((match && (match[1] || match[2] || match[3]) || '').trim());
    };
    const parseValue = (value, asString = false) => {
      const decoded = this._decodeRawToolXmlEntities(String(value || '').trim());
      if (asString) return decoded;
      try { return JSON.parse(decoded); } catch { return decoded; }
    };
    const simpleRe = /<parameter\b([^>]*)>\s*([\s\S]*?)\s*<\/parameter>/gi;
    let match;
    while ((match = simpleRe.exec(String(body || ''))) !== null) {
      const key = readAttr(match[1], 'name') || readAttr(match[1], 'key');
      if (!key) continue;
      const asString = /^(true|1|yes)$/i.test(readAttr(match[1], 'string'));
      input[key] = parseValue(match[2], asString);
      count++;
    }
    const qwenRe = /<parameter=([^>]+)>\s*([\s\S]*?)\s*<\/parameter>/gi;
    while ((match = qwenRe.exec(String(body || ''))) !== null) {
      const key = this._decodeRawToolXmlEntities(match[1].trim());
      if (!key) continue;
      input[key] = parseValue(match[2]);
      count++;
    }
    return count > 0 ? input : null;
  }

  _extractForcedRawToolInput(text, toolName) {
    const raw = String(text || '');
    const name = String(toolName || '').trim();
    if (!raw || !name) return null;
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

    const wrapperIndex = raw.search(/"tool_calls"\s*:/i);
    if (wrapperIndex >= 0) {
      const start = raw.lastIndexOf('{', wrapperIndex);
      const jsonText = this._extractBalancedJsonText(raw, start >= 0 ? start : wrapperIndex);
      const parsed = this._parseRawToolJsonInput(jsonText, name);
      const calls = Array.isArray(parsed?.tool_calls) ? parsed.tool_calls : [];
      for (const call of calls) {
        const callName = call?.name || call?.function?.name || call?.tool;
        if (String(callName || '').trim() !== name) continue;
        const args = call.arguments || call.parameters || call.input || call.args || call.function?.arguments || {};
        if (typeof args === 'string') return this._parseRawToolJsonInput(args, name);
        if (args && typeof args === 'object' && !Array.isArray(args)) return args;
      }
    }

    const tagRe = new RegExp(`<\\s*(?:tool_invoke|tool_call|invoke)\\b[\\s\\S]{0,8000}?\\bname\\s*=\\s*(?:"${escaped}"|'${escaped}'|${escaped})(?=[\\s/>])`, 'i');
    const tagMatch = tagRe.exec(raw);
    if (tagMatch) {
      const tagStart = tagMatch.index;
      const tail = raw.slice(tagStart);
      const attrMatch = /\b(?:parameters|arguments|input|args)\s*=/i.exec(tail);
      if (attrMatch) {
        const jsonText = this._extractBalancedJsonText(raw, tagStart + attrMatch.index + attrMatch[0].length);
        const parsed = this._parseRawToolJsonInput(jsonText, name);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
      }
      const openEnd = raw.indexOf('>', tagStart);
      if (openEnd >= 0) {
        const closeMatch = raw.slice(openEnd + 1).match(/<\/\s*(?:tool_invoke|tool_call|invoke)\s*>/i);
        const bodyEnd = closeMatch ? openEnd + 1 + closeMatch.index : raw.length;
        const body = raw.slice(openEnd + 1, bodyEnd).trim();
        const params = this._extractRawToolParameters(body);
        if (params) return params;
        const jsonText = this._extractBalancedJsonText(body, 0);
        const parsed = this._parseRawToolJsonInput(jsonText, name);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
      }
    }

    const fnRe = new RegExp(`<function=${escaped}>\\s*([\\s\\S]*?)\\s*<\\/function>`, 'i');
    const fnMatch = fnRe.exec(raw);
    if (fnMatch) return this._extractRawToolParameters(fnMatch[1]);

    return null;
  }

  _recoverForcedRawToolUse(text, forceToolName, opts = {}) {
    const name = String(forceToolName || '').trim();
    const raw = String(text || '');
    if (!name || !raw.trim()) return null;
    if (!/(<\s*(?:tool_calls|tool_invoke|tool_call|invoke)\b|<function=|<[\|｜]{2}DSML[\|｜]{2}(?:tool_calls|invoke|parameter)\b|"tool_calls"\s*:)/i.test(raw)) {
      return null;
    }
    const available = this._toolDefinitionsByName([name], opts);
    if (!available || !available.some(tool => tool?.name === name)) return null;
    const input = this._extractForcedRawToolInput(raw, name);
    if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
    return {
      type: 'tool_use',
      id: `toolu_forced_raw_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      name,
      input,
    };
  }

  _rawToolMarkupIssue(text, opts = {}) {
    const raw = String(text || '');
    if (!raw.trim()) return null;
    const hasRawTag = /<\/?(?:tool_calls|tool_invoke|tool_call|function|parameter)(?:\b|=|>)|<[\|｜]{2}DSML[\|｜]{2}(?:tool_calls|invoke|parameter)\b/i.test(raw);
    if (!hasRawTag) return null;
    const inProjectSession = !!opts.projectContext || opts.platform === 'cli' || this._isDesignScopedTurn(opts);
    if (!inProjectSession) return null;
    const hasFencedBlock = /```[\s\S]*```/.test(raw);
    const hasDanglingClose = /<\/(?:tool_calls|tool_invoke|tool_call|function|parameter)>|<\/[\|｜]{2}DSML[\|｜]{2}(?:tool_calls|invoke|parameter)>/i.test(raw);
    const hasFunctionOpen = /<tool_invoke\b|<function=[^>]+>|<[\|｜]{2}DSML[\|｜]{2}invoke\b/i.test(raw);
    if (hasFencedBlock && !hasDanglingClose && !hasFunctionOpen) return null;
    return {
      reason: 'raw tool-call markup was emitted as assistant text',
      excerpt: raw.length > 1200 ? `${raw.slice(0, 1200)}...` : raw,
    };
  }

  _designScratchFinalIssue(text, opts = {}, toolLog = []) {
    if (!this._isDesignScopedTurn(opts)) return null;
    if (!Array.isArray(toolLog) || toolLog.length === 0) return null;
    const raw = String(text || '').trim();
    if (!raw) return null;
    const looksLikeReasoning =
      /^(?:The user|User)\s+(?:is|says|said|asked|wants|requested|pointing out|needs)\b/i.test(raw)
      && /\b(?:I need to|I should|I will|Let me|The fix is|tool|artifact|slots?|asset URL|projectSlug)\b/i.test(raw);
    const looksLikePrivatePlan =
      /\bI need to\s+(?:call|pass|construct|revise|use|create|embed|draft)\b/i.test(raw)
      && /\b(?:tool|artifact|slots?|HTML|asset URLs?|projectSlug|sourceAssetIds)\b/i.test(raw);
    if (!looksLikeReasoning && !looksLikePrivatePlan) return null;
    return {
      reason: 'internal design planning text was emitted as assistant text',
      excerpt: raw.length > 1200 ? `${raw.slice(0, 1200)}...` : raw,
    };
  }

  _designToolFailureFallbackText(toolLog = [], reason = 'the design runtime stopped before a valid final response') {
    const items = Array.isArray(toolLog) ? toolLog.slice(-4) : [];
    const failed = items.filter(item => item?.succeeded === false || item?.blocked || item?.parseError);
    const lines = (failed.length ? failed : items).slice(-3).map(item => {
      const tool = item?.tool || 'tool';
      const why = item?.reason || (item?.blocked ? 'blocked' : (item?.parseError ? 'malformed input' : 'failed'));
      const preview = String(item?.resultPreview || '').replace(/\s+/g, ' ').trim().slice(0, 180);
      return preview ? `- ${tool}: ${why}; ${preview}` : `- ${tool}: ${why}`;
    });
    return [
      'I could not complete that design action cleanly.',
      `The runtime stopped because ${reason}. I did not save a reliable new design revision from that attempt.`,
      lines.length ? 'Latest tool state:' : '',
      ...lines,
    ].filter(Boolean).join('\n');
  }

  _stripRawToolMarkup(text) {
    return String(text || '')
      .replace(/<tool_call\b[^>]*>/gi, '')
      .replace(/<\/tool_call>/gi, '')
      .replace(/<tool_calls\b[^>]*>/gi, '')
      .replace(/<\/tool_calls>/gi, '')
      .replace(/<tool_invoke\b[^>]*>/gi, '')
      .replace(/<\/tool_invoke>/gi, '')
      .replace(/<function=[^>]+>/gi, '')
      .replace(/<\/function>/gi, '')
      .replace(/<parameter=[^>]+>/gi, '')
      .replace(/<\/parameter>/gi, '')
      .replace(/<[\|｜]{2}DSML[\|｜]{2}(?:tool_calls|invoke|parameter)\b[^>]*>/gi, '')
      .replace(/<\/[\|｜]{2}DSML[\|｜]{2}(?:tool_calls|invoke|parameter)>/gi, '')
      .trim();
  }

  _rawToolMarkupEndTurnRepair({ responseText = '', opts = {}, attempts = 0 } = {}) {
    const issue = this._rawToolMarkupIssue(responseText, opts);
    if (!issue) return null;
    const rawLimit = Object.prototype.hasOwnProperty.call(opts, 'rawToolMarkupRepairLimit')
      ? opts.rawToolMarkupRepairLimit
      : this.config.rawToolMarkupRepairLimit;
    const limit = Number.isFinite(Number(rawLimit))
      ? Math.max(0, Number(rawLimit))
      : 1;
    if (attempts >= limit) {
      const stripped = this._stripRawToolMarkup(responseText);
      return {
        limit,
        fallbackText: stripped || 'I hit a tool-call formatting error before the next action could run. Please retry the last step.',
      };
    }
    return {
      limit,
      prompt: [
        '[SYSTEM: Tool-call format repair]',
        'Your previous assistant message contained raw or incomplete tool-call markup, so it was not accepted as a final answer.',
        'If you intended to use a tool, call exactly one appropriate tool now using the runtime tool protocol with valid JSON arguments.',
        'If no tool is needed, answer the user plainly without XML/function/parameter/tool_call tags.',
        'Continue the current task from the latest tool result. Do not restart the conversation and do not repeat the raw markup.',
        '',
        'Rejected assistant text excerpt:',
        issue.excerpt,
      ].join('\n'),
    };
  }

  /** Wrap a text stream so a reply that is only NO_REPLY is never shown, not even briefly. */
  _holdBackNoReply(send) {
    if (typeof send !== 'function') return send;
    let held = '';
    let open = false;
    return (delta) => {
      if (open) return send(delta);
      held += delta || '';
      if ('NO_REPLY'.startsWith(held.trim())) return undefined;
      open = true;
      return send(held);
    };
  }

  _isNoReplyText(text) {
    const s = String(text || '').trim();
    return !s || s === 'NO_REPLY' || s.includes('NO_REPLY');
  }

  _shouldRepairEmptyDirectToolReply({ finalText, isDirect, wasUserAbort, opts = {}, toolLog = [] } = {}) {
    if (wasUserAbort || !isDirect) return false;
    if (!Array.isArray(toolLog) || toolLog.length === 0) return false;
    if (!opts.projectContext) return false;
    if (opts.trigger === 'lull' || opts.trigger === 'proactive') return false;
    return this._isNoReplyText(finalText);
  }

  _cloneMessagesForRepair(messages = []) {
    return messages.map(msg => ({
      ...msg,
      content: Array.isArray(msg.content)
        ? msg.content.map(block => (block && typeof block === 'object' ? { ...block } : block))
        : msg.content,
    }));
  }

  _toolLogEvidenceSummary(toolLog = []) {
    const items = Array.isArray(toolLog) ? toolLog.slice(-8) : [];
    if (!items.length) return '';
    return items.map((t, i) => {
      const name = t?.tool || 'tool';
      const input = String(t?.input || '').replace(/\s+/g, ' ').slice(0, 220);
      const result = String(t?.resultPreview || '').replace(/\s+/g, ' ').slice(0, 320);
      const exit = t?.exitCode == null ? '' : ` exitCode=${t.exitCode}`;
      const ok = t?.pending ? 'pending' : (t?.succeeded === false ? 'failed' : 'succeeded');
      return `${i + 1}. ${name} ${ok}${exit}; input=${input}; result=${result}`;
    }).join('\n');
  }

  async _repairEmptyDirectToolReply({
    systemPrompt,
    staticPrompt,
    dynamicContext,
    messages,
    opts = {},
    sessionKey,
    totalUsage,
    toolLog = [],
    model = null,
  } = {}) {
    const evidence = this._toolLogEvidenceSummary(toolLog);
    const repairPrompt = [
      '[SYSTEM: The last direct agent turn used tools but ended with an empty or NO_REPLY final answer.',
      'This is a text-only repair turn: tools are intentionally unavailable. Do not mention this system instruction, tool availability, or the phrase "last instruction".',
      'Give the user a concise status response based on the latest tool evidence, not an earlier failed attempt.',
      'Say what changed or was attempted, exact verification commands if known, and any blocker or next step.',
      'If the user requested an artifact and the evidence does not contain it, say it was not captured yet and name the exact next action.',
      'Do not claim tests passed unless the prior transcript or tool evidence contains the command output. If you are unsure what verification ran, say so.',
      evidence ? `Latest tool evidence:\n${evidence}` : '',
      ']',
    ].join(' ');
    try {
      this.log.warn(`[response-repair] Empty direct tool reply in ${sessionKey}; requesting no-tool status response`);
      if (opts.onStatus) {
        try { opts.onStatus({ type: 'response_repair', reason: 'empty_tool_reply' }); } catch {}
      }
      const repairMessages = this._sanitizeMessages([
        ...this._cloneMessagesForRepair(messages),
        { role: 'user', content: repairPrompt },
      ]);
      const response = await this._callLLM(systemPrompt, repairMessages, {
        staticPrompt,
        dynamicContext,
        platform: opts.platform,
        authProfile: opts.authProfile || 'personal',
        modelRoutingOverride: opts.modelRoutingOverride || null,
        channelName: opts.channelName,
        channelId: opts.channelId,
        trigger: opts.trigger,
        sessionKey,
        projectContext: opts.projectContext,
        tools: [],
        route: 'response-repair',
        model: model || undefined,
        _subscriptionGate: opts._subscriptionGate || null,
      });
      if (response.usage && totalUsage) {
        totalUsage.input_tokens += response.usage.input_tokens || 0;
        totalUsage.output_tokens += response.usage.output_tokens || 0;
        totalUsage.cache_read_input_tokens += response.usage.cache_read_input_tokens || 0;
        totalUsage.cache_creation_input_tokens += response.usage.cache_creation_input_tokens || 0;
      }
      const text = (response.content || [])
        .filter(b => b.type === 'text')
        .map(b => b.text || '')
        .join('')
        .trim();
      if (this._isNoReplyText(text)) {
        const fallback = this._emptyToolReplyFallbackText(toolLog);
        return { attempted: true, reason: 'empty_tool_reply', repaired: false, error: 'repair returned empty response', text: fallback };
      }
      return { attempted: true, reason: 'empty_tool_reply', repaired: true, text };
    } catch (e) {
      this.log.warn(`[response-repair] Failed for ${sessionKey}: ${e.message}`);
      return { attempted: true, reason: 'empty_tool_reply', repaired: false, error: e.message, text: this._emptyToolReplyFallbackText(toolLog) };
    }
  }

  _emptyToolReplyFallbackText(toolLog = []) {
    const items = Array.isArray(toolLog) ? toolLog.slice(-3) : [];
    if (!items.length) {
      return 'I ran into an empty final response after trying to process that. Please send the last request again and I will continue from the current state.';
    }
    const lines = items.map(t => {
      const name = t?.tool || 'tool';
      const status = t?.pending ? 'pending' : (t?.succeeded === false ? 'failed' : 'ran');
      const result = String(t?.resultPreview || '').replace(/\s+/g, ' ').trim().slice(0, 220);
      return result ? `- ${name} ${status}: ${result}` : `- ${name} ${status}`;
    });
    return [
      'I used tools for that request, but the model ended without a final message. Here is the latest state I can see:',
      ...lines,
      'Send "continue" and I will pick up from there.',
    ].join('\n');
  }

  /**
   * Splice any user interjections that arrived during streaming into the
   * messages array. Interjections are presented as plain user messages —
   * sometimes they're added context, sometimes a pivot, sometimes a
   * cancellation. The model reads the language and decides; we don't
   * prescribe a behavior.
   *
   * Mutates `messages` in place and returns the adjusted iteration count
   * (with headroom restored so the agent has room to respond).
   */
  async _injectPendingInterjections(sessionKey, messages, opts, iterations, ctx) {
    const queued = this._pendingInterjections.get(sessionKey);
    if (!(queued && queued.length > 0)) return { iterations, systemPrompt: ctx?.systemPrompt };
    this._pendingInterjections.delete(sessionKey);

    // Normalize legacy (string) and new ({content, opts}) shapes.
    const items = queued.map(ij => typeof ij === 'string' ? { content: ij, opts: null } : ij);
    const contents = items.map(ij => ij.content);

    this.log.info(`[interject] Injecting ${items.length} user message(s) into session ${sessionKey}`);

    // The Anthropic API requires alternating user/assistant turns. If the
    // last message is already a user turn (e.g. tool_results still pending),
    // insert a minimal assistant ack so the new user message is well-formed.
    const lastMsg = messages[messages.length - 1];
    if (lastMsg?.role === 'user') {
      messages.push({ role: 'assistant', content: [{ type: 'text', text: '[Acknowledged.]' }] });
    }
    // A message sent while the agent is busy can carry attachments too.
    // Save them and hand them to the model the same way a normal turn does.
    const mediaBlocks = [];
    for (let i = 0; i < items.length; i++) {
      const blocks = this._buildMediaBlocks(items[i].opts || {});
      if (!blocks.length) continue;
      const savedPaths = this._saveMediaToDisk(blocks);
      if (savedPaths.length) contents[i] = `${contents[i]}\n[Attached files saved to disk: ${savedPaths.join(', ')}]`;
      if (!this._hasDedicatedVlmTiers()) mediaBlocks.push(...blocks);
    }
    const raw = contents.length === 1
      ? contents[0]
      : contents.map((c, i) => `(${i + 1}) ${c}`).join('\n\n');
    let firstInterjectionRowId = null;
    for (const c of contents) {
      const rowId = this.sessions.addMessage(sessionKey, 'user', c);
      if (firstInterjectionRowId == null && rowId != null) firstInterjectionRowId = rowId;
    }
    messages.push(attachMessageRowId(
      { role: 'user', content: mediaBlocks.length ? [...mediaBlocks, { type: 'text', text: raw }] : raw },
      firstInterjectionRowId,
    ));
    if (opts.onStatus) {
      try { opts.onStatus({ type: 'interjection', count: items.length }); } catch { /* silent */ }
    }

    // Mode toggle detection — if any queued interjection brings a
    // different projectContext.mode (plan↔execute), the loop's original
    // system prompt is wrong for the rest of this run. Rebuild before
    // the next iteration so the agent sees Plan Mode / Execute Mode
    // sections matching the user's actual current intent. Without this,
    // a user typing during a streaming response and toggling /plan
    // would have their plan request processed under the execute-mode
    // prompt — agent never sees the PLAN_READY rule and the modal
    // never triggers.
    let systemPrompt = ctx?.systemPrompt;
    if (ctx && ctx.dynamicOpts) {
      const currentMode = opts.projectContext?.mode;
      const newMode = items.map(ij => ij.opts?.projectContext?.mode).filter(Boolean).pop();
      if (newMode && newMode !== currentMode) {
        // Adopt the new projectContext for the rest of the loop (including
        // dynamicOpts so _buildPromptCallParts stays aligned with rebuilt prompt).
        opts.projectContext = items.map(ij => ij.opts?.projectContext).filter(Boolean).pop() || opts.projectContext;
        ctx.dynamicOpts.projectContext = opts.projectContext;
        this.tools._currentProjectContext = opts.projectContext || null;
        try {
          const workflow = this.workflows?.ensureForTurn(sessionKey, opts);
          let workflowStatus = workflow ? this.workflows.getStatus(sessionKey) : null;
          if (newMode === 'execute') {
            const execTasks = this.workflows?.ensureExecutionTasks(sessionKey, {
              channelId: opts.channelId || null,
              userId: opts.userId || null,
            });
            if (execTasks?.created?.length) this._broadcastWorkflowTasks(sessionKey, opts, execTasks.created);
            workflowStatus = execTasks?.workflow || workflowStatus;
          }
          if (workflowStatus) this._emitWorkflowStatus(opts, workflowStatus);
          const toolCtx = this.tools._sessionContexts?.get(sessionKey);
          if (toolCtx) {
            toolCtx.projectContext = opts.projectContext;
            toolCtx.workflowStatus = workflowStatus;
          }
          const rebuildOpts = {
            ...ctx.dynamicOpts,
            promptMode: ctx.promptMode,
            projectContext: opts.projectContext,
            workflowStatus,
            _llmClient: ctx.llmClient,
            cachedProjectNodeId: ctx.cachedProjectNodeId,
            cachedProjectStale: ctx.cachedProjectStale,
            cachedProjectIsNew: ctx.cachedProjectIsNew,
            cachedProjectHasPriorSessions: ctx.cachedProjectHasPriorSessions,
            cachedProjectHasPriorActivity: ctx.cachedProjectHasPriorActivity,
            cachedProjectHasPriorMemory: ctx.cachedProjectHasPriorMemory,
          };
          systemPrompt = await graphEvents.withGraph(
            this._graphEventScope(sessionKey, rebuildOpts),
            () => this.graph.buildSystemPromptAsync(rebuildOpts)
          );
          systemPrompt = this._withRuntimeToolContract(systemPrompt, {
            ...ctx.dynamicOpts,
            projectContext: opts.projectContext,
          });
          systemPrompt = this._withUltraSection(systemPrompt, sessionKey, opts);
          this.log.info(`[interject] Mode change ${currentMode || '(unset)'} → ${newMode} — system prompt rebuilt (${systemPrompt.length} bytes)`);
          // Run the same marker validator the initial build does, so we
          // can confirm that the rebuilt plan-mode prompt actually carries
          // the planHeader / rulesHeader / QUESTIONS: / PLAN_READY anchors
          // (without this we'd be flying blind on the rebuild path).
          if (newMode === 'plan') {
            const has = {
              planHeader: systemPrompt.includes('## Plan Mode'),
              questionsMarker: systemPrompt.includes('QUESTIONS:'),
              planReadyMarker: systemPrompt.includes('PLAN_READY'),
              rulesHeader: systemPrompt.includes('RULES'),
            };
            const missing = Object.entries(has).filter(([_, v]) => !v).map(([k]) => k);
            if (missing.length > 0) {
              this.log.warn(`[plan-mode] (rebuild) system prompt MISSING markers: ${missing.join(', ')}`);
            } else {
              this.log.info(`[plan-mode] (rebuild) system prompt OK — all 4 markers present`);
            }
          }
          // Dump the rebuilt prompt to disk under a distinct filename so
          // we can inspect what actually went to the model on the
          // post-mode-toggle iteration (the regular SPORE_DEBUG_DUMP_PROMPT
          // dump fires only on the initial build at _runLoop start, which
          // captures the OLD mode's prompt — useless for diagnosing
          // "the rebuild fired but the modal didn't trigger" cases).
          if (process.env.PERSONA_DEBUG_DUMP_PROMPT === '1' || process.env.SPORE_DEBUG_DUMP_PROMPT === '1') {
            try {
              const fs = require('fs');
              const path = require('path');
              const dir = process.env.PERSONA_DEBUG_DUMP_DIR || process.env.SPORE_DEBUG_DUMP_DIR || '/data';
              const outFile = path.join(dir, `last-prompt-rebuild-${newMode}.txt`);
              const dump = [
                `# REBUILT — mode change ${currentMode || '(unset)'} → ${newMode}`,
                `# session=${sessionKey}`,
                `# systemPrompt length: ${systemPrompt.length} chars`,
                `# planHeader=${systemPrompt.includes('## Plan Mode')} rulesHeader=${systemPrompt.includes('RULES')} planReady=${systemPrompt.includes('PLAN_READY')} questions=${systemPrompt.includes('QUESTIONS:')}`,
                '',
                '── SYSTEM PROMPT ──',
                systemPrompt,
              ].join('\n');
              fs.writeFileSync(outFile, dump);
              this.log.info(`[debug] wrote rebuilt system prompt to ${outFile}`);
            } catch (e) {
              this.log.warn(`[debug] rebuild dump failed: ${e.message}`);
            }
          }
        } catch (e) {
          this.log.warn(`[interject] system prompt rebuild failed: ${e.message} — continuing with old prompt`);
          systemPrompt = ctx.systemPrompt;
        }
      }
    }

    return { iterations: Math.max(0, iterations - 4), systemPrompt };
  }

  /**
   * 2-tier escalation: casual → normal on any tool use. Planner (Opus) is
   * reserved for explicit delegation only — triggered when the agent calls
   * delegate_task, not on routine tool use. Returns the (possibly updated)
   * activeModel; caller assigns the result back.
   */
  /**
   * The chatgpt-sub gate for THIS call's turn, or null.
   *
   * It is stamped on the turn's opts in processMessage from server-trusted
   * fields and must be propagated explicitly by every internal call site, so a
   * background turn, another user, a sub-agent or a tool-internal call can
   * never inherit another turn's authorization.
   */
  _subscriptionGateFor(opts = {}) {
    return opts?._subscriptionGate || null;
  }

  /** What this turn's settings / profile routing currently resolves for a tier. */
  _rawTierModel(tier, opts = {}) {
    const key = String(tier || '').replace(/^models\./, '');
    const overrideModels = opts?.modelRoutingOverride?.config?.models || opts?.modelRoutingOverride?.models || null;
    const override = overrideModels?.[key] || overrideModels?.[`models.${key}`] || null;
    if (override) return override;
    const settings = require('../settings');
    if (overrideModels && !opts.strict && SUBSCRIPTION_TIERS.includes(key)) {
      for (const fallback of settings.getDef(`models.${key}`)?.fallbackChain || []) {
        const candidate = overrideModels[fallback.slice(7)] || overrideModels[fallback];
        if (candidate) return candidate;
      }
    }
    const routed = settings.modelForTier(key, { ...opts, allowSubscription: true });
    if (routed) return routed;
    const legacyKey = `${key}Model`;
    return this.config?.[legacyKey] || null;
  }

  /**
   * The models this turn's routing resolves for the only tiers a chatgpt-sub
   * model may come from. Re-read on every check, so a settings change
   * mid-turn revokes the turn.
   */
  _routedTierModels(opts = {}) {
    return SUBSCRIPTION_TIERS
      .map(tier => this._rawTierModel(tier, opts))
      .filter(Boolean);
  }

  /** What a tier resolves to with the subscription denied (the substitution chain). */
  _deniedTierModel(tier, opts = {}) {
    const key = String(tier || '').replace(/^models\./, '');
    try {
      const settings = require('../settings');
      const routed = settings.modelForTier(key, opts);
      if (routed) return routed;
    } catch { /* settings unavailable in narrow harnesses */ }
    return this.config?.[`${key}Model`] || null;
  }

  /**
   * The authorization context for sending `model` on this turn, or null.
   * Re-checks the turn gate, the session's stored profile, the turn's routing
   * and the operator allowlist on every call.
   */
  _authorizeSubscriptionModel(model, opts = {}) {
    const gate = this._subscriptionGateFor(opts);
    if (!gate) return null;
    return authorizeSubscriptionModel(this.sessions, gate, model, {
      allowedModels: this.config?.chatgptSubAllowedModels || null,
      routedModels: this._routedTierModels(gate.authProfile === 'work'
        ? { ...opts, modelRoutingOverride: resolveProfileModelRouting('work') } : opts),
      config: this.config,
    });
  }

  /** True when this turn is running on an authorized chatgpt-sub model. */
  _isSubscriptionTurn(model, opts = {}) {
    if (!isReservedChatgptSubModel(model)) return false;
    return !!this._authorizeSubscriptionModel(model, opts);
  }

  /**
   * Make a model safe to send. An ordinary model passes through. A chatgpt-sub
   * model is kept only when this turn is authorized for it; every other caller
   * gets the first non-subscription model of the turn's tier fallback order,
   * or a clear error when none is configured. Never falls through to the
   * subscription.
   */
  _sanitizeModel(model, opts = {}, label = 'this turn') {
    if (!isReservedChatgptSubModel(model)) return model;
    if (!opts?.denySubscription && this._authorizeSubscriptionModel(model, opts)) return model;
    const fallback = firstNonSubscriptionModel([
      ...SUBSCRIPTION_TIERS.flatMap(tier => [this._rawTierModel(tier, opts), this._deniedTierModel(tier, opts)]),
      this.config?.model,
      ...(Array.isArray(this.config?.fallbackModels) ? this.config.fallbackModels : []),
    ]);
    if (!fallback) throw noNonSubscriptionModelError(label);
    this.log.warn(`[chatgpt-sub] Substituting '${fallback}' for '${model}': ${label} may not use the private subscription.`);
    return fallback;
  }

  /** The model this turn must use: as asked, unless that is an unauthorized subscription model. */
  _turnModel(opts = {}) {
    return this._sanitizeModel(opts.model || this.config.model, opts, 'this turn');
  }

  _modelForTier(tier, opts = {}) {
    const key = String(tier || '').replace(/^models\./, '');
    const raw = this._rawTierModel(key, opts);
    if (!raw) return null;
    if (!isReservedChatgptSubModel(raw)) return raw;
    // Only the three subscription tiers may ever resolve a chatgpt-sub model:
    // learner / recall / subagent / VLM work runs outside this turn's
    // interactive authorization.
    const tierOpts = SUBSCRIPTION_TIERS.includes(key) ? opts : { ...opts, denySubscription: true };
    return this._sanitizeModel(raw, tierOpts, `the '${key}' tier`);
  }

  _maybeEscalateModel(toolBlocks, activeModel, opts = {}) {
    if (!(toolBlocks.length > 0 && activeModel)) return activeModel;
    // A turn that started on an authorized chatgpt-sub model stays on it: no
    // tier escalation to another model.
    if (this._isSubscriptionTurn(activeModel, opts)) return activeModel;
    const casualM = this._modelForTier('casual', opts);
    const normalM = this._modelForTier('normal', opts);
    if (activeModel === casualM && casualM !== normalM) {
      activeModel = normalM;
      this.log.info(`[escalation] casual → normal (${activeModel})`);
    }
    const plannerM = (opts.authProfile && opts.authProfile !== 'personal')
      ? (opts?.modelRoutingOverride?.config?.models?.planner || opts?.modelRoutingOverride?.models?.planner || null)
      : this._modelForTier('planner', { ...opts, strict: true });
    if (activeModel === normalM && normalM !== plannerM && plannerM) {
      const hasDelegation = toolBlocks.some(b => b.name === 'delegate_task');
      if (hasDelegation) {
        activeModel = plannerM;
        this.log.info(`[escalation] normal → planner (${activeModel}) — delegation requested`);
      }
    }
    return activeModel;
  }

  _shouldRoundTripUnsignedThinking(model, opts = {}) {
    const backend = detectBackend(model, this.config);
    if (['custom', 'openrouter', 'zai'].includes(backend)) return true;
    if (opts?.preserveOaiReasoningContent === true) return true;
    return false;
  }

  _stripUnsignedThinkingBlocks(content, model = null, opts = {}) {
    if (!Array.isArray(content)) return content;
    const keepUnsignedThinking = this._shouldRoundTripUnsignedThinking(model, opts);
    return content.filter(block => {
      if (!block || typeof block !== 'object') return true;
      if (block.type === 'thinking') return keepUnsignedThinking || !!block.signature;
      return block.type !== 'redacted_thinking';
    });
  }

  _stripThinkingBlocksForModel(messages, model = null, opts = {}) {
    if (!Array.isArray(messages)) return [];
    return messages
      .map((msg) => {
        if (msg?.role !== 'assistant' || !Array.isArray(msg.content)) return msg;
        const content = this._stripUnsignedThinkingBlocks(msg.content, model, opts);
        if (!Array.isArray(content) || content.length === 0) return null;
        return content === msg.content ? msg : { ...msg, content };
      })
      .filter(Boolean);
  }

  /**
   * Execute one tool_use block and return the tool_result plus side-effect
   * flags. Handles abort, malformed input, loop detection, status callbacks,
   * result truncation, and the loop-tracker bookkeeping. Pure on its inputs
   * apart from emitting graphEvents and pushing to ctx.toolLog.
   *
   * Returns: {
   *   result: { type, tool_use_id, content }   // tool_result block to send back
   *   criticalBlock: bool                      // loop detector tripped
   *   delegated: bool                          // delegate_task was the tool
   * }
   */
  async _executeOneTool(toolBlock, ctx) {
    const { abortSignal, sessionKey, loopTracker, toolLog, opts } = ctx;
    let criticalBlock = false;
    let delegated = false;

    if (abortSignal?.aborted) {
      return {
        result: {
          type: 'tool_result',
          tool_use_id: toolBlock.id,
          content: JSON.stringify({
            interrupted: true,
            error: 'Interrupted by user before this tool started.',
            note: 'Only the current generation/tool execution was stopped. Preserve the conversation/task context and wait for the next user instruction.',
          }),
        },
        criticalBlock, delegated,
      };
    }

    this.log.info(`Tool call: ${toolBlock.name}(${JSON.stringify(toolBlock.input).substring(0, 100)})`);

    const scopedLimit = this._scopedToolTurnLimitRule(toolBlock.name, toolLog, opts, toolBlock.input);
    if (scopedLimit) {
      criticalBlock = !!scopedLimit.critical;
      const resultContent = JSON.stringify({
        error: scopedLimit.error || `${toolBlock.name} reached its scoped tool budget.`,
        blocked: true,
        reason: 'tool_turn_limit_reached',
        tool: toolBlock.name,
        limit: scopedLimit.limit,
        scope: scopedLimit.scope,
        note: scopedLimit.note || 'Use the information already returned in this turn and finish the response without calling this tool again.',
      });
      this.log.warn(`[agent] Tool ${toolBlock.name} blocked by scoped per-turn limit`);
      if (opts.onStatus) {
        try {
          opts.onStatus({
            type: 'tool_exec_done',
            tool: toolBlock.name,
            durationMs: 0,
            resultChars: resultContent.length,
            blocked: true,
            reason: 'tool_turn_limit_reached',
            error: scopedLimit.error || `${toolBlock.name} reached its scoped tool budget`,
          });
        } catch { /* silent: best-effort UI callback */ }
      }
      toolLog.push({
        tool: toolBlock.name,
        input: JSON.stringify(toolBlock.input).substring(0, 300),
        resultPreview: resultContent.substring(0, 300),
        succeeded: false,
        exitCode: null,
        blocked: true,
        reason: scopedLimit.reason || 'tool_turn_limit_reached',
      });
      return {
        result: {
          type: 'tool_result',
          tool_use_id: toolBlock.id,
          content: resultContent,
        },
        criticalBlock, delegated,
      };
    }

    if (Array.isArray(opts.allowedTools) && opts.allowedTools.length > 0) {
      const allowed = new Set(opts.allowedTools.map(name => String(name || '').trim()).filter(Boolean));
      if (!allowed.has(toolBlock.name)) {
        criticalBlock = true;
        const allowedTools = [...allowed].sort();
        const resultContent = JSON.stringify({
          error: `Tool ${toolBlock.name} is not allowed in this scoped session.`,
          blocked: true,
          reason: 'tool_not_allowed',
          allowedTools,
          note: 'Use the listed scoped tools for this turn, or respond without calling tools.',
        });
        this.log.warn(`[agent] Tool ${toolBlock.name} blocked by scoped allowedTools guard`);
        if (opts.onStatus) {
          try {
            opts.onStatus({
              type: 'tool_exec_done',
              tool: toolBlock.name,
              durationMs: 0,
              resultChars: resultContent.length,
              blocked: true,
              reason: 'tool_not_allowed',
              error: `Tool ${toolBlock.name} is not allowed here`,
            });
          } catch { /* silent: best-effort UI callback */ }
        }
        toolLog.push({
          tool: toolBlock.name,
          input: JSON.stringify(toolBlock.input).substring(0, 300),
          resultPreview: resultContent.substring(0, 300),
          succeeded: false,
          exitCode: null,
        });
        return {
          result: {
            type: 'tool_result',
            tool_use_id: toolBlock.id,
            content: resultContent,
          },
          criticalBlock, delegated,
        };
      }
    }

    if (toolBlock.input?._parse_error) {
      this.log.warn(`[agent] Tool ${toolBlock.name}: argument JSON was malformed`);
      const parseErrorCount = (Array.isArray(toolLog) ? toolLog : [])
        .filter(entry => entry?.tool === toolBlock.name && entry.reason === 'tool_parse_error')
        .length + 1;
      const parseLimit = this._isDesignScopedTurn(opts) ? 3 : 5;
      criticalBlock = parseErrorCount >= parseLimit;
      const resultContent = JSON.stringify({
        error: toolBlock.input._parse_error,
        blocked: criticalBlock || undefined,
        reason: criticalBlock ? 'repeated_tool_parse_error' : 'tool_parse_error',
        note: criticalBlock
          ? `The model has emitted malformed ${toolBlock.name} JSON ${parseErrorCount} times in this turn. Stop retrying this tool and report the blocker.`
          : (this._isDesignScopedTurn(opts) && ['patch_design_board'].includes(toolBlock.name)
            ? 'Do not recover by hand-building a large whole-board JSON payload. Retry the failed work through draft_design_board with explicit artboards, or use a small targeted patch_design_board call with valid JSON.'
            : 'Retry with valid JSON arguments only.'),
      });
      toolLog.push({
        tool: toolBlock.name,
        input: JSON.stringify(toolBlock.input).substring(0, 300),
        resultPreview: resultContent.substring(0, 300),
        succeeded: false,
        exitCode: null,
        reason: 'tool_parse_error',
        parseError: true,
      });
      return {
        result: {
          type: 'tool_result',
          tool_use_id: toolBlock.id,
          content: resultContent,
        },
        criticalBlock, delegated,
      };
    }

    const normalizedTool = this._normalizeToolInputForExecution(toolBlock.name, toolBlock.input, opts);
    if (normalizedTool.changed) {
      toolBlock = { ...toolBlock, input: normalizedTool.input };
      this.log.info(`[agent] Normalized ${toolBlock.name} tool input aliases before execution`);
    }

    const callHash = this._hashToolCall(toolBlock.name, toolBlock.input);
    const loopCheck = this._checkToolLoop(loopTracker, callHash, toolBlock.name);

    if (loopCheck.blocked) {
      this.log.warn(`[loop-detect] CRITICAL: ${loopCheck.message}`);
      criticalBlock = true;
      return {
        result: {
          type: 'tool_result',
          tool_use_id: toolBlock.id,
          content: JSON.stringify({ error: loopCheck.message }),
        },
        criticalBlock, delegated,
      };
    }

    if (toolBlock.name === 'delegate_task') delegated = true;

    const toolDetail = this._toolInputSummary(toolBlock.name, toolBlock.input);
    graphEvents.emit('change', { op: 'tool:call', tool: toolBlock.name, input: JSON.stringify(toolBlock.input).substring(0, 200), source: 'agent' });
    if (opts.onStatus) { try { opts.onStatus({ type: 'tool_exec_start', tool: toolBlock.name, detail: toolDetail, input: toolBlock.input }); } catch { /* silent: best-effort UI callback */ } }
    const toolExecStart = Date.now();
    const duplicateBackgroundBlock = this._duplicateBackgroundToolBlock(toolBlock, loopTracker, callHash);
    if (duplicateBackgroundBlock) {
      const resultContent = JSON.stringify(duplicateBackgroundBlock);
      this.log.warn(`[loop-detect] Blocking duplicate background command for ${sessionKey}: ${duplicateBackgroundBlock.command || toolBlock.name}`);
      if (opts.onStatus) {
        try {
          opts.onStatus({
            type: 'tool_exec_done',
            tool: toolBlock.name,
            detail: toolDetail,
            durationMs: Date.now() - toolExecStart,
            resultChars: resultContent.length,
            blocked: true,
          });
        } catch { /* silent: best-effort UI callback */ }
      }
      toolLog.push({
        tool: toolBlock.name,
        input: JSON.stringify(toolBlock.input).substring(0, 300),
        resultPreview: resultContent.substring(0, 300),
        succeeded: false,
        exitCode: null,
      });
      return {
        result: {
          type: 'tool_result',
          tool_use_id: toolBlock.id,
          content: resultContent,
        },
        criticalBlock, delegated,
      };
    }
    // Pass the session's context explicitly so concurrent sessions
    // don't race on a shared "current session" field in tools.js.
    const toolCtx = {
      ...(this.tools._sessionContexts?.get(sessionKey) || {}),
      sessionKey,
      platform: opts.platform || this.tools._sessionContexts?.get(sessionKey)?.platform || null,
      projectContext: opts.projectContext || this.tools._sessionContexts?.get(sessionKey)?.projectContext || null,
      onStatus: opts.onStatus || null,
    };
    const schemaBlock = this._toolInputSchemaBlock(toolBlock.name, toolBlock.input, opts);
    if (schemaBlock) {
      const resultContent = JSON.stringify(schemaBlock);
      this.log.warn(`[agent] Tool ${toolBlock.name} blocked by input schema guard`);
      if (opts.onStatus) {
        try {
          opts.onStatus({
            type: 'tool_exec_done',
            tool: toolBlock.name,
            detail: toolDetail,
            durationMs: Date.now() - toolExecStart,
            resultChars: resultContent.length,
            blocked: true,
            reason: schemaBlock.reason,
          });
        } catch { /* silent: best-effort UI callback */ }
      }
      toolLog.push({
        tool: toolBlock.name,
        input: JSON.stringify(toolBlock.input).substring(0, 300),
        resultPreview: resultContent.substring(0, 300),
        succeeded: false,
        exitCode: null,
      });
      return {
        result: {
          type: 'tool_result',
          tool_use_id: toolBlock.id,
          content: resultContent,
        },
        criticalBlock, delegated,
      };
    }
    const workflowBlock = this.tools.workflowBlockForTool?.(toolBlock.name, toolBlock.input, toolCtx);
    if (workflowBlock) {
      const resultContent = JSON.stringify(workflowBlock);
      this.log.warn(`[agent] Tool ${toolBlock.name} blocked by workflow guard`);
      if (opts.onStatus) {
        try {
          opts.onStatus({
            type: 'tool_exec_done',
            tool: toolBlock.name,
            detail: toolDetail,
            durationMs: Date.now() - toolExecStart,
            resultChars: resultContent.length,
            blocked: true,
            workflow: workflowBlock.workflow || null,
            reason: workflowBlock.reason || null,
            error: workflowBlock.error || null,
          });
        } catch { /* silent: best-effort UI callback */ }
      }
      toolLog.push({
        tool: toolBlock.name,
        input: JSON.stringify(toolBlock.input).substring(0, 300),
        resultPreview: resultContent.substring(0, 300),
        succeeded: false,
        exitCode: null,
      });
      return {
        result: {
          type: 'tool_result',
          tool_use_id: toolBlock.id,
          content: resultContent,
        },
        criticalBlock, delegated,
      };
    }
    const untrustedVerdict = untrustedGuard.check(sessionKey, toolBlock.name, toolBlock.input);
    if (untrustedVerdict?.shadow) {
      this.log.warn(`[untrusted] would block ${toolBlock.name} in ${sessionKey}: ${untrustedVerdict.reason}`);
    }
    if (untrustedVerdict?.blocked) {
      const resultContent = JSON.stringify({ error: untrustedVerdict.error, blocked: true, reason: 'untrusted_content_guard' });
      this.log.warn(`[untrusted] blocked ${toolBlock.name} in ${sessionKey}: ${untrustedVerdict.reason}`);
      if (opts.onStatus) {
        try {
          opts.onStatus({
            type: 'tool_exec_done',
            tool: toolBlock.name,
            detail: toolDetail,
            durationMs: Date.now() - toolExecStart,
            resultChars: resultContent.length,
            blocked: true,
            reason: 'untrusted_content_guard',
            error: untrustedVerdict.reason,
          });
        } catch { /* silent: best-effort UI callback */ }
      }
      toolLog.push({
        tool: toolBlock.name,
        input: JSON.stringify(toolBlock.input).substring(0, 300),
        resultPreview: resultContent.substring(0, 300),
        succeeded: false,
        exitCode: null,
      });
      return {
        result: { type: 'tool_result', tool_use_id: toolBlock.id, content: resultContent },
        criticalBlock, delegated,
      };
    }

    const planModeBlock = this.tools.planModeBlockForTool?.(toolBlock.name, toolBlock.input, toolCtx);
    if (planModeBlock) {
      const resultContent = JSON.stringify(planModeBlock);
      this.log.warn(`[agent] Tool ${toolBlock.name} blocked by plan-mode guard`);
      if (opts.onStatus) {
        try {
          opts.onStatus({
            type: 'tool_exec_done',
            tool: toolBlock.name,
            detail: toolDetail,
            durationMs: Date.now() - toolExecStart,
            resultChars: resultContent.length,
            blocked: true,
            reason: planModeBlock.reason || null,
            error: planModeBlock.error || null,
          });
        } catch { /* silent: best-effort UI callback */ }
      }
      toolLog.push({
        tool: toolBlock.name,
        input: JSON.stringify(toolBlock.input).substring(0, 300),
        resultPreview: resultContent.substring(0, 300),
        succeeded: false,
        exitCode: null,
      });
      return {
        result: {
          type: 'tool_result',
          tool_use_id: toolBlock.id,
          content: resultContent,
        },
        criticalBlock, delegated,
      };
    }

    // Plugin middleware: beforeToolExec — handlers get the same wide ctx the
    // plugin tool dispatcher gets, so a plugin observing graph_update can read
    // sessionToken / projectContext / platform without touching `this.tools`.
    if (this._pluginManager) {
      const pluginCtx = this._buildPluginToolCtx(sessionKey, toolCtx, opts);
      for (const handler of this._pluginManager.getMiddleware('beforeToolExec')) {
        try { await handler({ name: toolBlock.name, input: toolBlock.input, toolUseId: toolBlock.id, sessionKey, ctx: pluginCtx }); } catch (e) { this.log.warn('[loop] beforeToolExec handler failed: ' + e.message); }
      }
    }

    let result;
    if (opts.onToolExecute) {
      result = await opts.onToolExecute(toolBlock.name, toolBlock.input, toolBlock.id);
      if (result === null || result === undefined) {
        result = await this.tools.executeTool(toolBlock.name, toolBlock.input, toolCtx);
      }
    } else {
      result = await this.tools.executeTool(toolBlock.name, toolBlock.input, toolCtx);
    }
    // Tools that hand over an image for the model to see (view_image, pc_screenshot).
    let inlineImages = [];
    if (result && typeof result === 'object' && !Array.isArray(result) && Array.isArray(result._inlineImages)) {
      // A Spore Code / Desktop Companion client read/captured the image on the user's computer and sent the bytes.
      const { _inlineImages, ...rest } = result;
      inlineImages = (opts.onToolExecute || toolBlock.name.startsWith('pc_'))
        ? await this._loadInlineImageData(_inlineImages)
        : [];
      result = inlineImages.length
        ? rest
        : { ...rest, ok: false, error: 'The image could not be loaded for viewing.', note: undefined };
    } else if (result && typeof result === 'object' && !Array.isArray(result) && Array.isArray(result._inlineImagePaths)) {
      const { _inlineImagePaths, ...rest } = result;
      inlineImages = await this._loadInlineImageBlocks(_inlineImagePaths);
      result = inlineImages.length
        ? rest
        : { ...rest, ok: false, error: 'The image could not be loaded for viewing.', note: undefined };
    }
    let resultContent = JSON.stringify(result);
    const untrustedNotice = untrustedGuard.noteResult(sessionKey, toolBlock.name, toolBlock.input, resultContent);

    const toolExecMs = Date.now() - toolExecStart;

    // Plugin middleware: afterToolExec — handlers can mutate the graph as a
    // side-effect (e.g. spore-code plugin tags new nodes after graph_update). The
    // wide ctx mirrors what executePluginTool passes so middleware doesn't
    // need to reach into the tools host for session metadata.
    if (this._pluginManager) {
      const pluginCtx = this._buildPluginToolCtx(sessionKey, toolCtx, opts);
      for (const handler of this._pluginManager.getMiddleware('afterToolExec')) {
        try { await handler({ name: toolBlock.name, input: toolBlock.input, toolUseId: toolBlock.id, result, durationMs: toolExecMs, sessionKey, ctx: pluginCtx }); } catch (e) { this.log.warn('[loop] afterToolExec handler failed: ' + e.message); }
      }
    }
    this.log.info(`[agent] Tool ${toolBlock.name} done — ${toolExecMs}ms, ${resultContent.length} chars`);
    const pendingBackgroundToolResult = this._isPendingBackgroundToolResult(result);
    const statusExitCode = (result && typeof result === 'object')
      ? (result.exitCode ?? result.exit_code ?? result.exit ?? null)
      : null;
    const statusError = result && typeof result === 'object' ? (result.error || null) : null;
    if (opts.onStatus) {
      try {
        opts.onStatus({
          type: 'tool_exec_done',
          tool: toolBlock.name,
          detail: toolDetail,
          durationMs: toolExecMs,
          resultChars: resultContent.length,
          error: statusError || undefined,
          exitCode: statusExitCode ?? undefined,
          reason: (result && typeof result === 'object' ? result.reason : null) || undefined,
          blocked: (result && typeof result === 'object' ? result.blocked : null) || undefined,
          pending: pendingBackgroundToolResult || undefined,
          backgrounded: result?.backgrounded || undefined,
        });
      } catch { /* silent: best-effort UI callback */ }
    }

    if (opts.onStatus && !result.error) {
      try { this._emitCodeEvent(toolBlock.name, toolBlock.input, result, opts.onStatus); } catch (e) { this.log.warn('[loop] this._emitCodeEvent failed: ' + e.message); }
    }

    const wfStatus = this.workflows?.recordToolResult(sessionKey, toolBlock.name, toolBlock.input, result);
    if (wfStatus) {
      opts.workflowStatus = wfStatus;
      const ctx = this.tools?._sessionContexts?.get(sessionKey);
      if (ctx) ctx.workflowStatus = wfStatus;
      this._emitWorkflowStatus(opts, wfStatus);
    }

    let originalResultChars = resultContent.length;
    const compactedToolResult = this._compactVisualToolResultForModel(toolBlock.name, toolBlock.input, result, resultContent, {
      sessionKey,
      toolUseId: toolBlock.id,
      latestUserContent: opts.content,
    });
    if (compactedToolResult.changed || compactedToolResult.compacted) {
      originalResultChars = compactedToolResult.originalChars || originalResultChars;
      resultContent = compactedToolResult.content;
      if (compactedToolResult.compacted) {
        this.log.info(`[agent] Tool ${toolBlock.name} result compacted for model context — ${compactedToolResult.originalChars} chars -> ${resultContent.length} chars (${compactedToolResult.reason})`);
      }
      if (compactedToolResult.compacted && opts.onStatus) {
        try {
          opts.onStatus({
            type: 'tool_result_compacted',
            tool: toolBlock.name,
            reason: compactedToolResult.reason,
            originalChars: compactedToolResult.originalChars,
            resultChars: resultContent.length,
            urls: compactedToolResult.urls || [],
          });
        } catch { /* silent: best-effort UI callback */ }
      }
    }

    // Normalize the failure signal across tool result shapes:
    //   • Local-tool error path returns { error: '...' } → succeeded=false.
    //   • Spore Code shell.go returns { output, exitCode: N } with no error key
    //     even for non-zero exits — succeeded would be true. Surface exitCode
    //     so plugin middleware (e.g. spore-code failure_fix) can detect those.
    const exitCode = statusExitCode;
    const gitStatusNotRepo = toolBlock.name === 'git_status'
      && /not a git repository/i.test(`${resultContent || ''} ${statusError || ''}`);
    const toolFailed = !pendingBackgroundToolResult && !gitStatusNotRepo && (
      !!(result && typeof result === 'object' && result.error)
      || (Number.isFinite(Number(exitCode)) && Number(exitCode) !== 0)
    );
    if (wfStatus?.artifacts?.recovery?.active && toolFailed) {
      resultContent += [
        '',
        '--- RECOVERY: Workflow recovery is active and this check failed.',
        'Do not stop solely because of this failure. Use the exact error to make one narrow fix, or report the blocker with the command/output if the failure is outside the requested work.',
        'Do not rerun the same verification command again until a relevant file change has been made. ---',
      ].join('\n');
      this.log.warn(`[workflow] recovery check failed for ${sessionKey} after ${toolBlock.name}`);
      if (opts.onStatus) {
        try {
          opts.onStatus({
            type: 'workflow:recovery_check_failed',
            reason: wfStatus.artifacts.recovery.reason,
            latestFailedCommand: wfStatus.artifacts.recovery.latestFailedCommand || null,
          });
        } catch { /* best-effort */ }
      }
    }
    const designOutcome = this._designToolOutcome(toolBlock.name, toolBlock.input, result);
    toolLog.push({
      tool: toolBlock.name,
      input: JSON.stringify(toolBlock.input).substring(0, 300),
      resultPreview: resultContent.substring(0, 300),
      resultChars: originalResultChars,
      modelResultChars: resultContent.length,
      succeeded: !toolFailed,
      exitCode,
      pending: pendingBackgroundToolResult || undefined,
      ...(designOutcome ? { designOutcome } : {}),
    });

    const defaultCap = this.config.maxToolResultChars || effortDefaults(this.config).maxToolResultChars || TOOL_RESULT_DEFAULT_CAP;
    const maxResultChars = TOOL_RESULT_CAPS[toolBlock.name] ?? defaultCap;
    if (resultContent.length > maxResultChars) {
      const truncated = resultContent.length;
      resultContent = resultContent.substring(0, maxResultChars)
        + `\n\n[OUTPUT TRUNCATED: ${truncated} chars → ${maxResultChars}. Use offset/limit params for large files.]`;
      this.log.warn(`Tool result truncated: ${toolBlock.name} returned ${truncated} chars`);
    }

    // Added after truncation so the notice always survives.
    if (untrustedNotice) resultContent += untrustedNotice;

    const resultHash = this._hashResult(resultContent);
    this._recordToolResult(loopTracker, callHash, resultHash);

    const graphDiscoveryCheck = this._recordGraphDiscoveryProgress(loopTracker, toolBlock.name, toolBlock.input, resultContent);
    if (graphDiscoveryCheck.blocked) {
      this.log.warn(`[loop-detect] CRITICAL: ${graphDiscoveryCheck.message}`);
      criticalBlock = true;
      resultContent += `\n\n--- BLOCKED: ${graphDiscoveryCheck.message} ---`;
    } else if (graphDiscoveryCheck.warning) {
      this.log.warn(`[loop-detect] WARNING: ${graphDiscoveryCheck.message}`);
      resultContent += `\n\n--- WARNING: ${graphDiscoveryCheck.message} ---`;
    }

    if (loopCheck.warning) {
      this.log.warn(`[loop-detect] WARNING: ${loopCheck.message}`);
      resultContent += `\n\n--- WARNING: ${loopCheck.message} ---`;
    }

    return {
      result: {
        type: 'tool_result',
        tool_use_id: toolBlock.id,
        content: resultContent,
      },
      criticalBlock, delegated, inlineImages,
    };
  }

  /**
   * Read image files into vision blocks for the model. At most two images;
   * anything over the size cap is downscaled with ImageMagick first so one
   * screenshot does not cost a large share of the context.
   */
  /** Image bytes sent by a client ({ mediaType, data: base64 }): checked, then loaded like a file so large ones are downsized. */
  async _loadInlineImageData(items) {
    const fsp = require('fs').promises;
    const os = require('os');
    const path = require('path');
    const extensions = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif' };
    const blocks = [];
    for (const item of (Array.isArray(items) ? items : []).slice(0, 2)) {
      const ext = extensions[item?.mediaType];
      if (!ext || typeof item.data !== 'string' || item.data.length > 17 * 1024 * 1024 || !/^[A-Za-z0-9+/=\s]+$/.test(item.data.slice(0, 4096))) continue;
      let dir = null;
      try {
        const buf = Buffer.from(item.data, 'base64');
        if (!buf.length) continue;
        dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'spore-client-image-'));
        const file = path.join(dir, 'image' + ext);
        await fsp.writeFile(file, buf);
        blocks.push(...await this._loadInlineImageBlocks([file]));
      } catch (e) {
        this.log.warn(`[loop] client image load failed: ${e.message}`);
      } finally {
        if (dir) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
      }
    }
    return blocks;
  }

  async _loadInlineImageBlocks(paths) {
    const fsp = require('fs').promises;
    const blocks = [];
    for (const file of (Array.isArray(paths) ? paths : []).slice(0, 2)) {
      try {
        let buf = await fsp.readFile(file);
        if (!buf.length) continue;
        let mediaType = /\.png$/i.test(file) ? 'image/png' : /\.webp$/i.test(file) ? 'image/webp' : /\.gif$/i.test(file) ? 'image/gif' : 'image/jpeg';
        if (buf.length > INLINE_IMAGE_MAX_BYTES) {
          const shrunk = await this._shrinkInlineImage(file);
          if (shrunk && shrunk.length < buf.length) { buf = shrunk; mediaType = 'image/jpeg'; }
        }
        if (buf.length > 4.5 * 1024 * 1024) {
          this.log.warn(`[loop] inline image too large after shrink (${buf.length} bytes): ${file}`);
          continue;
        }
        blocks.push({ type: 'image', source: { type: 'base64', media_type: mediaType, data: buf.toString('base64') } });
      } catch (e) {
        this.log.warn(`[loop] inline image load failed: ${e.message}`);
      }
    }
    return blocks;
  }

  /** Downscale to fit 1568px on the long edge as JPEG. Null when ImageMagick is missing or fails. */
  _shrinkInlineImage(file) {
    return new Promise((resolve) => {
      try {
        const { execFile } = require('child_process');
        execFile('convert', [`${file}[0]`, '-auto-orient', '-resize', '1568x1568>', '-quality', '82', 'jpg:-'],
          { encoding: 'buffer', maxBuffer: 16 * 1024 * 1024, timeout: 15000 },
          (err, stdout) => resolve(err || !stdout?.length ? null : stdout));
      } catch {
        resolve(null);
      }
    });
  }

  // ── Multimodal attachment handling ──────────────────────────────────

  _buildMediaBlocks(opts = {}) {
    const blocks = [];
    if (Array.isArray(opts.images)) {
      for (const img of opts.images) {
        if (img?.type === 'image' && img.source?.type === 'base64') blocks.push(img);
      }
    }
    if (Array.isArray(opts.media)) {
      for (const media of opts.media) {
        if (!media?.type || media.source?.type !== 'base64') continue;
        if (['image', 'audio', 'input_audio', 'video', 'file'].includes(media.type)) {
          blocks.push(media);
        }
      }
    }
    return blocks;
  }

  _hasDedicatedVlmTiers() {
    return Boolean(
      this.config.imageVlmModel
      || this.config.videoVlmModel
      || this.config.audioVlmModel
    );
  }

  _saveMediaToDisk(mediaBlocks) {
    const fs = require('fs');
    const path = require('path');
    const uploadDir = path.join(this.config.workspacePath || process.cwd(), 'uploads');
    try { fs.mkdirSync(uploadDir, { recursive: true }); } catch (e) { this.log.warn('[loop] fs.mkdirSync failed: ' + e.message); }
    const saved = [];
    const extByMime = {
      'image/jpeg': 'jpg',
      'image/jpg': 'jpg',
      'image/png': 'png',
      'image/gif': 'gif',
      'image/webp': 'webp',
      'image/avif': 'avif',
      'audio/mpeg': 'mp3',
      'audio/mp3': 'mp3',
      'audio/wav': 'wav',
      'audio/x-wav': 'wav',
      'audio/mp4': 'm4a',
      'audio/ogg': 'ogg',
      'audio/webm': 'webm',
      'audio/flac': 'flac',
      'video/mp4': 'mp4',
      'video/webm': 'webm',
      'video/quicktime': 'mov',
      'video/x-matroska': 'mkv',
      'video/x-msvideo': 'avi',
    };
    for (const media of mediaBlocks) {
      try {
        if (!media?.type || media.source?.type !== 'base64') continue;
        const mediaType = String(media.source.media_type || '').toLowerCase();
        const ext = extByMime[mediaType] || mediaType.split('/')[1] || 'bin';
        const safeExt = ext.replace(/[^a-z0-9]/gi, '') || 'bin';
        const prefix = media.type === 'input_audio' ? 'audio' : media.type;
        const name = `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.${safeExt}`;
        const filePath = path.join(uploadDir, name);
        fs.writeFileSync(filePath, Buffer.from(media.source.data, 'base64'));
        saved.push(filePath);
        this.log.info(`[upload] Saved ${prefix} to ${filePath} (${media.source.media_type})`);
      } catch (e) {
        this.log.warn(`[upload] Failed to save attachment: ${e.message}`);
      }
    }
    return saved;
  }

  _saveImagesToDisk(images) {
    return this._saveMediaToDisk(images);
  }

  // ── Model-aware output token limits ─────────────────────────────────

  _modelMaxOutputTokens(model, routingOverride = null) {
    if (!model) return MODEL_OUTPUT_TOKEN_FALLBACK;
    // Plugin-populated source of truth: each provider plugin's listModels
    // returns maxOutput per-model and the wizard / settings save persists
    // it into config.modelLimits[model].maxTokens (see _enrichModelLimits
    // in the web gateway). Look up the resolved entry directly so the
    // agent gets the actual vendor-published cap (claude-opus-4-7 → 32K,
    // sonnet-4-x → 64K, haiku-4-5 → 8K, gpt-4.1 → 32K, etc.) without
    // hardcoded vendor patterns here.
    const lim = this._lookupModelLimit(model, routingOverride);
    if (lim?.maxTokens > 0) return Math.min(lim.maxTokens, MODEL_OUTPUT_TOKEN_CEILING);
    return MODEL_OUTPUT_TOKEN_FALLBACK; // generic fallback for models not yet probed
  }

  // Resolve a model ref against the centralized model library, with
  // legacy `config.modelLimits` as fallback. Returns the limit entry
  // ({ contextWindow, compactAt, ... }) or null.
  //
  // Lookup order:
  //   1. model_library row by exact id ("claude-opus-4-7" or
  //      "openai/gpt-4o")
  //   2. model_library row by trailing modelId ("/<model>" suffix)
  //   3. legacy config.modelLimits (same fallback shape — kept so any
  //      stale modelLimits not yet migrated still resolves)
  _lookupModelLimit(model, routingOverride = null) {
    if (!model) return null;
    const overrideLimits = routingOverride?.config?.modelLimits || routingOverride?.modelLimits || null;
    if (overrideLimits) {
      if (overrideLimits[model]) return overrideLimits[model];
      for (const k of Object.keys(overrideLimits)) {
        if (k.endsWith('/' + model)) return overrideLimits[k];
        const slash = k.indexOf('/');
        if (slash > 0 && k.slice(slash + 1) === model) return overrideLimits[k];
      }
    }
    const limits = this.config.modelLimits;
    const findConfigLimit = () => {
      if (!limits) return null;
      if (limits[model]) return limits[model];
      for (const k of Object.keys(limits)) {
        if (k.endsWith('/' + model)) return limits[k];
        const slash = k.indexOf('/');
        if (slash > 0 && k.slice(slash + 1) === model) return limits[k];
      }
      return null;
    };
    const configLimit = findConfigLimit();
    try {
      const lib = require('../settings/model-library');
      let entry = lib.get(model);
      if (!entry) {
        // Bare-name lookup: any row whose modelId equals the requested
        // model (e.g. requesting "gpt-4o" matches "openai/gpt-4o")
        for (const e of lib.list()) {
          if (e.modelId === model) {
            entry = e;
            break;
          }
        }
      }
      if (entry) {
        return {
          ...(configLimit || {}),
          contextWindow: entry.contextWindow,
          compactAt: entry.compactAt,
          maxTokens: entry.maxOutput,
          capabilities: entry.capabilities,
          reasoningEffortDefault: entry.reasoningEffortDefault,
          ...(configLimit?.reasoningEffort !== undefined ? { reasoningEffort: configLimit.reasoningEffort } : {}),
        };
      }
    } catch { /* settings not booted (e.g. unit test) — fall through */ }

    return configLimit;
  }

  // Translator: turns a categorical reasoning effort
  // (off/minimal/low/medium/high/max) into whatever field each provider
  // family actually accepts. Now plugin-first — each provider plugin
  // owns its own vendor switch (see e.g. plugins/anthropic-provider's
  // applyAnthropicReasoningEffort, plugins/openai-provider's
  // applyOpenAIReasoningEffort). Core only carries the no-plugin
  // fallback (generic OAI-compat reasoning_effort passthrough) for
  // models that route through a backend without a plugin attached.
  // Static so the probe endpoint can reuse it without constructing a loop.
  static applyReasoningEffort(req, model, effort) {
    return AgentLoop._applyReasoningEffortImpl(req, model, effort);
  }
  _applyReasoningEffort(req, model, effort) {
    return AgentLoop._applyReasoningEffortImpl(req, model, effort);
  }
  static _applyReasoningEffortImpl(req, model, effort) {
    // Plugin-first: any registered provider plugin whose name matches
    // detectBackend(model) and that exposes applyReasoningEffort wins.
    try {
      const { applyReasoningEffortViaPlugin } = require('../providers');
      const viaPlugin = applyReasoningEffortViaPlugin(req, model, effort);
      if (viaPlugin) return viaPlugin;
    } catch (e) {
      // Module load errors fall through to the generic fallback below.
    }

    // No-plugin fallback — generic OAI-compat reasoning_effort passthrough.
    // Only fires when the model's backend has no provider plugin attached
    // (early boot or operator-disabled). Keeps the agent loop alive on
    // unfamiliar endpoints.
    const out = { ...req };
    if (effort === 'off') { delete out.reasoning_effort; return out; }
    if (effort) {
      const v = effort === 'minimal' ? 'low' : (effort === 'max' ? 'high' : effort);
      out.reasoning_effort = v;
    }
    return out;
  }

  // ── Tool Input Summary (for panel streaming) ────────────────────────

  _normalizeToolInputForExecution(name, input, opts = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return { input, changed: false };
    const toolName = name === 'graph'
      ? 'graph_update'
      : name === 'analyze'
        ? 'analyze_media'
        : String(name || '');
    const firstDefined = (...keys) => {
      for (const key of keys) {
        if (Object.prototype.hasOwnProperty.call(input, key) && input[key] != null) return input[key];
      }
      return undefined;
    };
    let next = null;
    const setIfMissing = (key, value) => {
      if (value === undefined) return;
      if (!next) next = { ...input };
      if (next[key] == null) next[key] = value;
    };
    const setPathAliases = () => setIfMissing('path', firstDefined('path', 'file', 'file_path', 'filePath', 'filename'));
    const setDirectoryAliases = () => setIfMissing('path', firstDefined('path', 'dir', 'directory', 'folder', 'cwd'));
    const setCommandAliases = () => setIfMissing('command', firstDefined('command', 'cmd', 'shell_command', 'shellCommand'));
    const setContentAliases = () => setIfMissing('content', firstDefined('content', 'text', 'contents', 'body', 'data'));
    const setQueryAliases = () => setIfMissing('query', firstDefined('query', 'q', 'search', 'term', 'question'));
    const setMessageAliases = () => setIfMissing('message', firstDefined('message', 'text', 'content', 'body'));
    const setIdAliases = () => setIfMissing('id', firstDefined('id', 'taskId', 'task_id', 'processId', 'process_id', 'jobId', 'job_id', 'bgId', 'bg_id'));
    const setHostAliases = () => setIfMissing('host', firstDefined('host', 'hostname', 'host_id', 'hostId', 'target'));
    const setTmuxAliases = () => setIfMissing('tmux_session', firstDefined('tmux_session', 'tmuxSession', 'session', 'sessionName', 'session_name'));
    const normalizeDesignAnalyzePath = () => {
      setPathAliases();
      const designSlug = opts?.designContext?.projectSlug || opts?.memoryEnvelope?.designProjectSlug;
      if (!designSlug) return;
      const current = (next || input).path;
      const workspace = this.config?.workspacePath || process.cwd();
      const path = require('path');
      const fs = require('fs');
      const projectRoot = path.join(workspace, 'design', 'projects', String(designSlug));
      const assetsRoot = path.join(projectRoot, 'assets');
      const mediaExts = {
        analyze_image: new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.avif', '.heic', '.svg']),
        analyze_video: new Set(['.mp4', '.webm', '.mov', '.mkv', '.avi']),
        analyze_audio: new Set(['.mp3', '.wav', '.ogg', '.oga', '.m4a', '.flac', '.webm', '.aac']),
      };
      const allowed = mediaExts[toolName] || new Set([...mediaExts.analyze_image, ...mediaExts.analyze_video, ...mediaExts.analyze_audio]);
      const valid = (filePath) => {
        try {
          return !!filePath && fs.existsSync(filePath) && fs.statSync(filePath).isFile() && allowed.has(path.extname(filePath).toLowerCase());
        } catch {
          return false;
        }
      };
      const latestProjectAsset = () => {
        try {
          if (!fs.existsSync(assetsRoot)) return null;
          return fs.readdirSync(assetsRoot)
            .map(name => path.join(assetsRoot, name))
            .filter(valid)
            .map(filePath => ({ filePath, mtimeMs: fs.statSync(filePath).mtimeMs }))
            .sort((a, b) => b.mtimeMs - a.mtimeMs)[0]?.filePath || null;
        } catch {
          return null;
        }
      };
      const resolveProjectAsset = (raw) => {
        const value = String(raw || '').trim().replace(/^["'`]+|["'`]+$/g, '');
        if (!value) return latestProjectAsset();
        let decoded = value;
        try { decoded = decodeURIComponent(value); } catch { /* keep raw */ }
        const workspacePrefix = `${workspace.replace(/\/+$/, '')}/`;
        if (decoded.startsWith('/files/design/projects/')) {
          const rel = decoded.replace(/^\/files\/design\/projects\/[^/]+\//, '');
          const candidate = path.join(projectRoot, rel);
          if (valid(candidate)) return candidate;
        }
        if (decoded.startsWith('/workspace/design/projects/') || decoded.startsWith(workspacePrefix + 'design/projects/')) {
          if (valid(decoded)) return decoded;
          return null;
        }
        if (decoded.startsWith('/workspace/assets/') || decoded.startsWith(workspacePrefix + 'assets/')) {
          const candidate = path.join(assetsRoot, path.basename(decoded));
          if (valid(candidate)) return candidate;
        }
        if (decoded.startsWith('assets/')) {
          const candidate = path.join(projectRoot, decoded);
          if (valid(candidate)) return candidate;
        }
        const basename = path.basename(decoded);
        if (!basename) return null;
        try {
          if (!fs.existsSync(assetsRoot)) return null;
          const candidates = fs.readdirSync(assetsRoot)
            .map(name => path.join(assetsRoot, name))
            .filter(valid);
          return candidates.find(filePath => path.basename(filePath) === basename)
            || candidates.find(filePath => path.basename(filePath).endsWith(basename))
            || null;
        } catch {
          return null;
        }
      };
      const resolved = resolveProjectAsset(current);
      if (resolved && resolved !== current) {
        if (!next) next = { ...input };
        next.path = resolved;
      }
    };
    const normalizeDesignArtifactInput = () => {
      setIfMissing('title', firstDefined('title', 'artifactTitle', 'artifact_title', 'name'));
      setIfMissing('canvasTitle', firstDefined('canvasTitle', 'canvas_title', 'canvasName', 'canvas_name'));
      setIfMissing('artifactType', firstDefined('artifactType', 'artifact_type', 'type'));
      setIfMissing('layoutMode', firstDefined('layoutMode', 'layout_mode', 'mode'));

      const current = () => next || input;
      const artifactType = String(current().artifactType || '').trim();
      if (artifactType.includes('/')) {
        const parts = artifactType.split('/').map(part => part.trim()).filter(Boolean);
        const types = new Set(['board', 'prototype', 'asset', 'brief']);
        const modes = new Set(['options', 'states', 'storyboard', 'single']);
        const type = parts.find(part => types.has(part));
        const mode = parts.find(part => modes.has(part));
        if (!next) next = { ...input };
        if (type) next.artifactType = type;
        if (mode && !next.layoutMode) next.layoutMode = mode;
      }

      const layoutMode = String(current().layoutMode || '').trim();
      if (layoutMode === 'board') {
        if (!next) next = { ...input };
        next.layoutMode = 'options';
      } else if (layoutMode.includes('/')) {
        const modes = new Set(['options', 'states', 'storyboard', 'single']);
        const mode = layoutMode.split('/').map(part => part.trim()).find(part => modes.has(part));
        if (mode) {
          if (!next) next = { ...input };
          next.layoutMode = mode;
        }
      }

      const slots = current().slots;
      if (!Array.isArray(slots) && slots && typeof slots === 'object') {
        const entries = Object.entries(slots);
        if (entries.length && entries.every(([, value]) => value && typeof value === 'object' && !Array.isArray(value))) {
          if (!next) next = { ...input };
          next.slots = entries.map(([label, value]) => ({ id: label, label, ...value }));
        }
      }
    };

    if (toolName === 'edit_file') {
      setPathAliases();
      setIfMissing('old_text', firstDefined('old_text', 'old_string', 'oldString', 'old_blob', 'oldBlob', 'old_str', 'oldStr', 'old', 'find', 'search'));
      setIfMissing('new_text', firstDefined('new_text', 'new_string', 'newString', 'new_blob', 'newBlob', 'new_str', 'newStr', 'new', 'replace', 'replacement'));
      setIfMissing('all', firstDefined('all', 'replace_all', 'replaceAll'));
    } else if (toolName === 'patch_file') {
      setDirectoryAliases();
      setIfMissing('patch', firstDefined('patch', 'diff', 'unified_diff', 'unifiedDiff'));
    } else if (toolName === 'read_file' || toolName === 'remote_read_file') {
      if (toolName === 'remote_read_file') setHostAliases();
      setPathAliases();
      setIfMissing('start_line', firstDefined('start_line', 'startLine', 'line_start', 'lineStart', 'from_line', 'fromLine'));
      setIfMissing('end_line', firstDefined('end_line', 'endLine', 'line_end', 'lineEnd', 'to_line', 'toLine'));
      const rangeInput = next || input;
      if (rangeInput?.start_line != null && rangeInput?.end_line != null && rangeInput.offset == null && rangeInput.limit == null) {
        const start = Number(rangeInput.start_line);
        const end = Number(rangeInput.end_line);
        if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
          if (!next) next = { ...input };
          next.offset = Math.max(0, start - 1);
          next.limit = end - start + 1;
        }
      }
    } else if (toolName === 'read_many_files') {
      setIfMissing('paths', firstDefined('paths', 'files', 'file_paths', 'filePaths'));
      setIfMissing('start_line', firstDefined('start_line', 'startLine', 'line_start', 'lineStart', 'from_line', 'fromLine'));
      setIfMissing('end_line', firstDefined('end_line', 'endLine', 'line_end', 'lineEnd', 'to_line', 'toLine'));
    } else if (toolName === 'write_file' || toolName === 'remote_write_file') {
      if (toolName === 'remote_write_file') setHostAliases();
      setPathAliases();
      setContentAliases();
    } else if (toolName === 'grep') {
      setDirectoryAliases();
      setIfMissing('pattern', firstDefined('pattern', 'query', 'q', 'regex', 'search', 'term'));
      setIfMissing('glob', firstDefined('glob', 'file_glob', 'fileGlob', 'filename_glob', 'filenameGlob', 'type'));
    } else if (toolName === 'glob') {
      setDirectoryAliases();
      setIfMissing('pattern', firstDefined('pattern', 'glob', 'file_glob', 'fileGlob', 'match'));
    } else if (toolName === 'list_dir' || toolName === 'git_status' || toolName === 'git_diff' || toolName === 'run_tests') {
      setDirectoryAliases();
      if (toolName === 'git_diff') setIfMissing('file', firstDefined('file', 'filepath', 'file_path', 'filePath'));
      if (toolName === 'run_tests') setCommandAliases();
    } else if (toolName === 'exec' || toolName === 'remote_exec') {
      if (toolName === 'remote_exec') setHostAliases();
      setCommandAliases();
    } else if (['analyze_media', 'analyze_image', 'analyze_video', 'analyze_audio'].includes(toolName)) {
      normalizeDesignAnalyzePath();
    } else if (toolName === 'patch_design_board') {
      normalizeDesignArtifactInput();
    } else if (toolName === 'web_search' || toolName === 'graph_query' || toolName === 'query_about') {
      setQueryAliases();
    } else if (toolName === 'web_fetch') {
      setIfMissing('url', firstDefined('url', 'uri', 'href', 'link'));
    } else if (toolName === 'ask_user') {
      setIfMissing('question', firstDefined('question', 'prompt', 'message', 'text'));
      setIfMissing('options', firstDefined('options', 'choices', 'answers'));
      setIfMissing('allowMultiple', firstDefined('allowMultiple', 'allow_multiple', 'multi', 'multiple'));
    } else if (toolName === 'notify_user' || toolName === 'spore_message') {
      if (toolName === 'spore_message') setIfMissing('target', firstDefined('target', 'spore', 'sporeId', 'spore_id'));
      setMessageAliases();
    } else if (toolName === 'message_send') {
      setIfMissing('target', firstDefined('target', 'channel', 'channelId', 'channel_id', 'chatId', 'chat_id'));
      setIfMissing('content', firstDefined('content', 'message', 'text', 'body'));
    } else if (toolName === 'message_edit') {
      setIfMissing('messageId', firstDefined('messageId', 'message_id', 'id'));
      setIfMissing('content', firstDefined('content', 'message', 'text', 'body'));
    } else if (toolName === 'message_react') {
      setIfMissing('messageId', firstDefined('messageId', 'message_id', 'id'));
      setIfMissing('emoji', firstDefined('emoji', 'reaction'));
    } else if (['task_status', 'task_cancel', 'task_update', 'task_progress', 'task_get', 'bg_tail', 'bg_kill', 'cancel_wakeup', 'log_watch_stop'].includes(toolName)) {
      setIdAliases();
      setIfMissing('taskId', firstDefined('taskId', 'task_id', 'id'));
      setIfMissing('wakeupId', firstDefined('wakeupId', 'wakeup_id', 'id'));
      setIfMissing('watchId', firstDefined('watchId', 'watch_id', 'id'));
      if (toolName === 'task_update') setMessageAliases();
      if (toolName === 'task_progress') setIfMissing('status', firstDefined('status', 'state'));
    } else if (toolName === 'request_planner_advice') {
      setIfMissing('goal', firstDefined('goal', 'task', 'question', 'objective'));
      setIfMissing('current_blocker', firstDefined('current_blocker', 'currentBlocker', 'blocker', 'problem', 'issue'));
    } else if (toolName === 'save_tool') {
      setIfMissing('name', firstDefined('name', 'tool_name', 'toolName'));
      setIfMissing('script', firstDefined('script', 'content', 'code', 'source'));
    } else if (toolName === 'remote_tail' || toolName === 'remote_tmux_kill') {
      setHostAliases();
      setTmuxAliases();
    } else if (toolName === 'webapp_request') {
      setIfMissing('method', firstDefined('method', 'verb'));
      setIfMissing('path', firstDefined('path', 'url', 'route'));
    } else if (['settings_read', 'env_manage', 'web_serve', 'startup_tasks', 'data_poller', 'skill_lookup', 'ssh_tunnel', 'spore_graph', 'spore_manage'].includes(toolName)) {
      setIfMissing('action', firstDefined('action', 'mode', 'operation'));
      setIfMissing('target', firstDefined('target', 'spore', 'sporeId', 'spore_id'));
      setHostAliases();
    }

    return next ? { input: next, changed: true } : { input, changed: false };
  }

  _toolInputSchemaBlock(name, input = {}, opts = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
    const defs = this._toolDefinitionsForContext(opts);
    const def = defs.find(t => t?.name === name);
    const required = Array.isArray(def?.input_schema?.required) ? def.input_schema.required : [];
    const isDesignSession = opts.memoryEnvelope?.mode === 'design-project-session' || opts.designContext?.projectSlug;
    if (isDesignSession && name === 'patch_design_board') {
      const hasHtml = String(input.html || '').trim().length > 0;
      const hasProjectJson = input.projectJson && typeof input.projectJson === 'object' && !Array.isArray(input.projectJson);
      const rawArtboards = Array.isArray(input.artboards)
        ? input.artboards
        : (input.artboards && typeof input.artboards === 'object' ? Object.values(input.artboards) : []);
      const rawSlots = Array.isArray(input.slots)
        ? input.slots
        : (input.slots && typeof input.slots === 'object' ? Object.values(input.slots) : []);
      const hasArtboardPayload = rawArtboards.some(artboard => artboard && typeof artboard === 'object' && (
        String(artboard.html || artboard.content || '').trim() || Array.isArray(artboard.objects)
      ));
      const hasSlotHtml = rawSlots.some(slot => slot && typeof slot === 'object' && String(slot.html || slot.content || '').trim());
      if (!hasHtml && !hasProjectJson && !hasArtboardPayload && !hasSlotHtml && !input.objects) {
        return {
          error: [
            `BLOCKED: ${name} stores supplied board/artboard code only; it does not generate designs from instructions.`,
            'Provide previewable `html`/`css`/`js`, `projectJson`, `objects`, or `artboards` where each artboard has completed `html` or `objects`.',
            'For multiple options, storyboards, states, or visual directions, call `draft_design_board` first and let it patch the live board.',
          ].join(' '),
          blocked: true,
          tool: name,
          reason: 'design_board_missing_preview_code',
        };
      }
    }

    if (isDesignSession && ['analyze_media', 'analyze_image', 'analyze_video'].includes(name)) {
      const mediaPath = String(input.path || input.file || input.filePath || '').trim();
      if (/\/renders\/(?:verification-sheet|verify-|verification-)|(?:^|\/)verification-sheet/i.test(mediaPath)) {
        return {
          error: [
            `BLOCKED: ${name} must not be used on Persona Design verification screenshots.`,
            'Use verify_design_board for deterministic renderability checks only, then make technical fixes from its returned errors/warnings.',
          ].join(' '),
          blocked: true,
          tool: name,
          reason: 'design_verification_vlm_blocked',
        };
      }
    }
    if (!required.length) return null;
    const allowEmpty = new Set([
      'edit_file:new_text',
      'write_file:content',
      'remote_write_file:content',
    ]);
    const missing = required.filter(field => {
      const value = input[field];
      if (value === undefined || value === null) return true;
      if (typeof value === 'string' && value.length === 0 && !allowEmpty.has(`${name}:${field}`)) return true;
      return false;
    });
    if (missing.length) {
      return {
        error: [
          `BLOCKED: ${name} is missing required field(s): ${missing.map(f => `\`${f}\``).join(', ')}.`,
          'The input was normalized for known aliases before this check.',
          'Retry the same tool with the canonical required fields shown in its schema.',
        ].join(' '),
        blocked: true,
        tool: name,
        reason: 'tool_input_missing_required_fields',
        missing,
        required,
      };
    }

    return null;
  }

  _toolInputSummary(name, input) {
    if (!input) return '';
    switch (name) {
      case 'web_fetch': return input.url ? input.url.substring(0, 120) : '';
      case 'web_search': return input.query ? input.query.substring(0, 100) : '';
      case 'read_file': return input.path ? input.path.split('/').slice(-2).join('/') : '';
      case 'write_file': return input.path ? input.path.split('/').slice(-2).join('/') : '';
      case 'edit_file': return input.path ? input.path.split('/').slice(-2).join('/') : '';
      case 'exec': return (input.command || '').substring(0, 80);
      case 'graph_query': return input.query ? input.query.substring(0, 80) : '';
      case 'graph_update': return input.label ? input.label.substring(0, 60) : '';
      case 'graph_delete': return input.label || input.nodeId || '';
      case 'message_send': return input.target ? input.target.substring(0, 40) : '';
      case 'delegate_task': return (input.task || '').substring(0, 80);
      case 'web_serve': return input.action || '';
      case 'save_tool': return input.name || '';
      default: return '';
    }
  }

  // ── Code Viewer Events (floating panel) ─────────────────────────────

  _emitCodeEvent(toolName, input, result, onStatus) {
    const CODE_CAP = 51200;
    const EXT_LANG = {
      js: 'javascript', mjs: 'javascript', cjs: 'javascript', ts: 'typescript', tsx: 'tsx', jsx: 'jsx',
      py: 'python', rb: 'ruby', go: 'go', rs: 'rust', java: 'java', c: 'c', cpp: 'cpp', h: 'c',
      html: 'html', htm: 'html', css: 'css', scss: 'css', json: 'json', yaml: 'yaml', yml: 'yaml',
      md: 'markdown', sql: 'sql', sh: 'bash', bash: 'bash', xml: 'xml', svg: 'xml', toml: 'toml',
      lua: 'lua', php: 'php', swift: 'swift', kt: 'kotlin', r: 'r', pl: 'perl',
    };
    const langFromPath = (p) => {
      if (!p) return 'text';
      const ext = p.split('.').pop().toLowerCase();
      return EXT_LANG[ext] || 'text';
    };

    if (toolName === 'read_file' && result.content != null) {
      const content = String(result.content);
      if (content.length > CODE_CAP || /[\x00-\x08\x0E-\x1F]/.test(content.substring(0, 512))) return;
      onStatus({
        type: 'code:view',
        path: input.path,
        content,
        language: langFromPath(input.path),
        lineCount: content.split('\n').length,
      });
    } else if (toolName === 'write_file' && input.content != null) {
      const content = String(input.content);
      if (content.length > CODE_CAP) return;
      onStatus({
        type: 'code:view',
        path: input.path,
        content,
        language: langFromPath(input.path),
        lineCount: content.split('\n').length,
        isNew: true,
      });
    } else if (toolName === 'edit_file' && input.old_text != null && input.new_text != null) {
      onStatus({
        type: 'code:diff',
        path: input.path,
        language: langFromPath(input.path),
        oldText: String(input.old_text).substring(0, CODE_CAP),
        newText: String(input.new_text).substring(0, CODE_CAP),
      });
    }
  }

  // ── Loop Detection ──────────────────────────────────────────────────

  _hashToolCall(toolName, input) {
    return toolName + ':' + JSON.stringify(input);
  }

  _estimateMessageTokens(messages) {
    if (!Array.isArray(messages)) return 0;
    return messages.reduce((sum, m) => sum + this._estimateTokens(this._messageTokenText(m)), 0);
  }

  _getContextToolDefinitions(opts = {}) {
    try {
      return this._toolDefinitionsForContext(opts);
    } catch (e) {
      this.log?.warn?.(`[context] tool schema estimate failed: ${e.message}`);
      return [];
    }
  }

  _estimateToolSchemaContext(toolDefinitions = []) {
    const tools = Array.isArray(toolDefinitions) ? toolDefinitions.filter(Boolean) : [];
    if (tools.length === 0) {
      return { count: 0, chars: 0, tokens: 0, largest: [] };
    }

    const largest = tools
      .map((tool) => {
        const text = JSON.stringify(tool || {});
        return {
          name: tool?.name || 'unknown',
          chars: text.length,
          tokens: this._estimateTokens(text),
        };
      })
      .sort((a, b) => b.tokens - a.tokens)
      .slice(0, 8);
    const text = JSON.stringify(tools);
    return {
      count: tools.length,
      chars: text.length,
      tokens: this._estimateTokens(text),
      largest,
    };
  }

  _contextTracePreviewChars() {
    const configured = this.config?.contextTelemetryPreviewChars
      ?? process.env.PERSONA_CONTEXT_PREVIEW_CHARS
      ?? process.env.SPORE_CONTEXT_PREVIEW_CHARS
      ?? 120;
    const n = Number(configured);
    if (!Number.isFinite(n)) return 120;
    return Math.max(0, Math.min(500, Math.floor(n)));
  }

  _previewContextText(text, limit = this._contextTracePreviewChars()) {
    if (!limit) return '';
    const compact = String(text || '')
      .replace(/\s+/g, ' ')
      .trim();
    if (compact.length <= limit) return compact;
    return `${compact.slice(0, Math.max(0, limit - 1))}…`;
  }

  _messageTokenText(msg = {}) {
    if (typeof msg.content === 'string') return msg.content;
    // Base64 image data is not text: counting its characters would make one
    // screenshot look like hundreds of thousands of tokens and trigger a
    // needless trim. Each image is charged a flat estimate instead.
    return JSON.stringify(msg.content || '', (key, value) => (
      key === 'data' && typeof value === 'string' && value.length > 2000 ? INLINE_IMAGE_TOKEN_TEXT : value
    ));
  }

  _summarizeContextMessage(msg = {}, index = 0) {
    const tokenText = this._messageTokenText(msg);
    const tokens = this._estimateTokens(tokenText);
    const out = {
      index,
      role: msg.role || 'unknown',
      tokens,
      chars: tokenText.length,
      kind: 'unknown',
      blocks: {},
      tools: [],
      toolResultCount: 0,
      toolResultChars: 0,
      preview: '',
    };

    const addBlock = (type) => {
      const key = type || 'unknown';
      out.blocks[key] = (out.blocks[key] || 0) + 1;
    };

    if (typeof msg.content === 'string') {
      out.kind = 'text';
      out.blocks.text = 1;
      out.preview = this._previewContextText(msg.content);
      return out;
    }

    if (!Array.isArray(msg.content)) {
      out.kind = typeof msg.content;
      out.preview = this._previewContextText(tokenText);
      return out;
    }

    out.kind = 'blocks';
    const previews = [];
    for (const block of msg.content) {
      const type = block?.type || 'unknown';
      addBlock(type);
      if (type === 'text') {
        const p = this._previewContextText(block.text || block.content || '', 80);
        if (p) previews.push(`text:${p}`);
      } else if (type === 'tool_use') {
        const name = block.name || 'unknown';
        out.tools.push(name);
        const detail = this._toolInputSummary(name, block.input || {});
        previews.push(`tool_use:${name}${detail ? `(${this._previewContextText(detail, 80)})` : ''}`);
      } else if (type === 'tool_result') {
        const content = typeof block.content === 'string' ? block.content : JSON.stringify(block.content || '');
        out.toolResultCount++;
        out.toolResultChars += content.length;
        previews.push(`tool_result:${block.tool_use_id || '?'}:${content.length}c`);
      } else if (type === 'image' || type === 'image_url') {
        previews.push(type);
      }
    }
    out.tools = [...new Set(out.tools)];
    out.preview = this._previewContextText(previews.join(' | '), this._contextTracePreviewChars());
    return out;
  }

  _buildContextTrace({
    sessionKey,
    iteration,
    model,
    messages = [],
    systemPrompt = '',
    staticPrompt = '',
    dynamicContext = '',
    systemTokens = null,
    msgTokens = null,
    contextWindow = null,
    hardCeiling = null,
    softBudget = null,
    toolsMode = 'full',
    toolDefinitions = null,
    plannerAdvice = null,
    opts = {},
  } = {}) {
    const systemTokenCount = systemTokens != null && Number.isFinite(Number(systemTokens))
      ? Math.max(0, Math.round(Number(systemTokens)))
      : this._estimateTokens(systemPrompt);
    const messageTokenCount = msgTokens != null && Number.isFinite(Number(msgTokens))
      ? Math.max(0, Math.round(Number(msgTokens)))
      : this._estimateMessageTokens(messages);
    const summaries = (Array.isArray(messages) ? messages : [])
      .map((msg, index) => this._summarizeContextMessage(msg, index));
    const roleCounts = {};
    const roleTokens = {};
    const blockCounts = {};
    let toolResultCount = 0;
    let toolResultChars = 0;

    for (const summary of summaries) {
      roleCounts[summary.role] = (roleCounts[summary.role] || 0) + 1;
      roleTokens[summary.role] = (roleTokens[summary.role] || 0) + summary.tokens;
      toolResultCount += summary.toolResultCount || 0;
      toolResultChars += summary.toolResultChars || 0;
      for (const [type, count] of Object.entries(summary.blocks || {})) {
        blockCounts[type] = (blockCounts[type] || 0) + count;
      }
    }

    const conversationTokens = systemTokenCount + messageTokenCount;
    const resolvedToolDefinitions = Array.isArray(toolDefinitions)
      ? toolDefinitions
      : this._getContextToolDefinitions({
        platform: opts.platform,
        projectContext: opts.projectContext,
        trigger: opts.trigger,
      });
    const toolSchema = this._estimateToolSchemaContext(resolvedToolDefinitions);
    const totalTokens = conversationTokens + toolSchema.tokens;
    const limitTokens = Math.max(1, Math.round(Math.min(
      Number(softBudget) > 0 ? Number(softBudget) + systemTokenCount : Infinity,
      Number(hardCeiling) > 0 ? Number(hardCeiling) : Infinity,
      Number(contextWindow) > 0 ? Number(contextWindow) : Infinity,
    )));
    const usedPercent = Math.max(0, Math.min(999, Math.round((totalTokens / limitTokens) * 100)));
    const largest = [...summaries]
      .sort((a, b) => b.tokens - a.tokens)
      .slice(0, 6);
    const largeToolResults = summaries
      .filter(s => s.toolResultChars > 0)
      .sort((a, b) => b.toolResultChars - a.toolResultChars)
      .slice(0, 6)
      .map(s => ({
        index: s.index,
        role: s.role,
        tokens: s.tokens,
        toolResultCount: s.toolResultCount,
        toolResultChars: s.toolResultChars,
        preview: s.preview,
      }));

    return {
      type: 'context:loop',
      sessionKey,
      iteration,
      model,
      platform: opts.platform || null,
      mode: opts.projectContext?.mode || null,
      trigger: opts.trigger || null,
      toolsMode,
      messageCount: summaries.length,
      systemTokens: systemTokenCount,
      messageTokens: messageTokenCount,
      conversationTokens,
      toolSchemaTokens: toolSchema.tokens,
      toolSchemaChars: toolSchema.chars,
      toolCount: toolSchema.count,
      totalTokens,
      contextWindow: Number(contextWindow) > 0 ? Math.round(Number(contextWindow)) : null,
      hardCeiling: Number(hardCeiling) > 0 ? Math.round(Number(hardCeiling)) : null,
      softBudget: Number(softBudget) > 0 ? Math.round(Number(softBudget)) : null,
      limitTokens,
      usedPercent,
      roleCounts,
      roleTokens,
      blockCounts,
      promptParts: {
        systemChars: String(systemPrompt || '').length,
        systemTokens: systemTokenCount,
        staticChars: String(staticPrompt || '').length,
        staticTokens: this._estimateTokens(staticPrompt || ''),
        dynamicChars: String(dynamicContext || '').length,
        dynamicTokens: this._estimateTokens(dynamicContext || ''),
        toolSchemaChars: toolSchema.chars,
        toolSchemaTokens: toolSchema.tokens,
        toolCount: toolSchema.count,
      },
      plannerAdvice,
      toolSchema,
      toolResultCount,
      toolResultChars,
      largest,
      largeToolResults,
      tail: summaries.slice(-8),
    };
  }

  _emitContextTrace(trace, opts = {}) {
    if (!trace) return;
    const roleBits = Object.entries(trace.roleTokens || {})
      .map(([role, tokens]) => `${role}:${trace.roleCounts?.[role] || 0}/${tokens}`)
      .join(' ');
    const largestBits = (trace.largest || [])
      .map(m => `${m.index}:${m.role}:${m.tokens}:${m.preview || m.kind}`)
      .join(' | ');
    const toolBits = (trace.toolSchema?.largest || [])
      .slice(0, 4)
      .map(t => `${t.name}:${t.tokens}`)
      .join(' ');
    const plannerBit = trace.plannerAdvice
      ? ` planner=${(trace.plannerAdvice.reasons || []).join('+') || 'advice'}:${trace.plannerAdvice.outputTokens || 0}out`
      : '';
    this.log.info(`[context] session=${trace.sessionKey} iter=${trace.iteration} total=${trace.totalTokens}/${trace.limitTokens} (${trace.usedPercent}%) conversation=${trace.conversationTokens} system=${trace.systemTokens} messages=${trace.messageTokens} tools=${trace.toolSchemaTokens}/${trace.toolCount}${plannerBit} roles=[${roleBits}] blocks=${JSON.stringify(trace.blockCounts || {})} toolResults=${trace.toolResultCount}/${trace.toolResultChars}c largestTools=[${toolBits}] largest=[${largestBits}]`);

    if (typeof opts.onStatus === 'function') {
      try { opts.onStatus(trace); } catch { /* best-effort UI callback */ }
    }

    const enabled = this.config?.contextTraceJsonl === true
      || process.env.PERSONA_CONTEXT_TRACE === '1'
      || process.env.SPORE_CONTEXT_TRACE === '1';
    if (!enabled) return;
    try {
      const fs = require('fs');
      const path = require('path');
      const dir = this.config?.contextTraceDir
        || process.env.PERSONA_CONTEXT_TRACE_DIR
      || process.env.SPORE_CONTEXT_TRACE_DIR
        || '/data/context-traces';
      fs.mkdirSync(dir, { recursive: true });
      const safeSession = String(trace.sessionKey || 'session').replace(/[^A-Za-z0-9_.@-]+/g, '_').slice(0, 120);
      const file = path.join(dir, `${safeSession}.jsonl`);
      fs.appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), ...trace }) + '\n');
    } catch (e) {
      this.log.warn(`[context] trace write failed: ${e.message}`);
    }
  }

  _emitContextUsageComparison(trace, usage = {}, opts = {}) {
    if (!trace || !usage) return;
    const providerInput = Number(usage.input_tokens || 0)
      + Number(usage.cache_read_input_tokens || 0)
      + Number(usage.cache_creation_input_tokens || 0);
    if (!Number.isFinite(providerInput) || providerInput <= 0) return;
    const estimated = Number(trace.totalTokens || 0);
    const delta = providerInput - estimated;
    const pct = estimated > 0 ? Math.round((delta / estimated) * 100) : null;
    this.log.info(`[context] observed session=${trace.sessionKey} iter=${trace.iteration} providerInput=${providerInput} estimated=${estimated} delta=${delta}${pct == null ? '' : ` (${pct}%)`} conversation=${trace.conversationTokens || 0} tools=${trace.toolSchemaTokens || 0}`);
    if (typeof opts.onStatus === 'function') {
      try {
        opts.onStatus({
          type: 'context:usage',
          sessionKey: trace.sessionKey,
          iteration: trace.iteration,
          providerInputTokens: providerInput,
          estimatedInputTokens: estimated,
          deltaTokens: delta,
          deltaPercent: pct,
          conversationTokens: trace.conversationTokens || 0,
          toolSchemaTokens: trace.toolSchemaTokens || 0,
        });
      } catch { /* best-effort UI callback */ }
    }
  }

  _isContextOverflowError(e) {
    const msg = `${e?.message || ''} ${e?.cause?.message || ''} ${e?.error ? JSON.stringify(e.error) : ''}`;
    const isBadRequest = e?.status === 400 || /\bHTTP 400\b/i.test(msg);
    return isBadRequest && /maximum context length|context length|too many tokens|prompt contains at least \d+ input tokens|requested \d+ output tokens/i.test(msg);
  }

  _hashResult(resultStr) {
    return String(resultStr).substring(0, 500);
  }

  _isPendingBackgroundToolResult(result) {
    if (!result || typeof result !== 'object') return false;
    if (result.pending === true) return true;
    if (result.running === true && (result.id != null || result.processId != null || result.logFile || result.log_file)) return true;
    if (result.running === true && result.backgrounded === true) return true;
    if (result.backgrounded === true) {
      const exitCode = result.exitCode ?? result.exit_code;
      if (exitCode == null || Number(exitCode) === -1) return true;
      const note = `${result.note || ''} ${result.status || ''}`;
      if (/moved to background|running in background|use bg_tail/i.test(note)) return true;
    }
    return false;
  }

  _compactVerifyImplementationResult(result, resultContent) {
    if (!result || typeof result !== 'object') return { compacted: false, content: resultContent };
    const originalChars = String(resultContent || '').length;
    const results = Array.isArray(result.results) ? result.results : [];
    if (originalChars <= 8000 && results.length <= 30) return { compacted: false, content: resultContent };

    const failed = results.filter(item => item && (
      item.exists === false
      || item.substantive === false
      || item.wired === false
      || item.export_level === false
      || item.exportLevel === false
      || item.ok === false
    ));
    const passed = results.filter(item => !failed.includes(item));
    const summarizeItem = (item = {}) => ({
      qname: item.qname || item.name || null,
      file: item.file || null,
      line: item.line || null,
      kind: item.kind || null,
      exists: item.exists,
      substantive: item.substantive,
      wired: item.wired,
      export_level: item.export_level ?? item.exportLevel,
      callers_count: item.callers_count ?? item.callersCount,
      notes: Array.isArray(item.notes) ? item.notes.slice(0, 4) : item.notes,
    });
    const compact = {
      ok: result.ok,
      count: Number.isFinite(Number(result.count)) ? Number(result.count) : results.length,
      passed: result.passed ?? passed.length,
      failed: result.failed ?? failed.length,
      hint: result.hint,
      index_refreshed: result.index_refreshed || undefined,
      compactedForModelContext: true,
      omittedResultCount: Math.max(0, results.length - Math.min(results.length, failed.length + Math.min(8, passed.length))),
      topFailures: failed.slice(0, 20).map(summarizeItem),
      samplePasses: passed.slice(0, 8).map(summarizeItem),
      guidance: [
        'Full verify_implementation result was compacted to keep context stable.',
        failed.length
          ? 'Fix or classify topFailures first; rerun verify_implementation with targeted qnames/paths after edits.'
          : 'No failures shown in the compact summary; use targeted qnames/paths if you need per-symbol detail.',
      ].join(' '),
    };
    if (!results.length && typeof result.output === 'string') {
      compact.output = result.output.slice(0, 6000);
    }
    return {
      compacted: true,
      reason: 'verify_implementation_summary',
      originalChars,
      content: JSON.stringify(compact),
    };
  }

  _compactVisualToolResultForModel(toolName, input, result, resultContent, meta = {}) {
    const name = String(toolName || '');
    if (name === 'verify_implementation') {
      return this._compactVerifyImplementationResult(result, resultContent);
    }
    if (!['exec', 'run_tests', 'remote_exec', 'web_serve', 'read_file'].includes(name)) {
      return { compacted: false, content: resultContent };
    }
    if (!result || typeof result !== 'object') {
      return { compacted: false, content: resultContent };
    }

    const outputKey = typeof result.output === 'string'
      ? 'output'
      : (typeof result.stdout === 'string'
        ? 'stdout'
        : (typeof result.content === 'string' ? 'content' : null));
    if (!outputKey) return { compacted: false, content: resultContent };
    if (name === 'read_file' && this._isSourceLikeReadFilePath(input?.path || result.path || '')) {
      return { compacted: false, content: resultContent };
    }

    const info = this._visualTerminalOutputInfo(result[outputKey]);
    if (!info) return { compacted: false, content: resultContent };

    const userAskedToDisplay = this._isVisualDisplayRequest(meta.latestUserContent)
      || this._isVisualOutputDisplaySource(input?.command || input?.cmd || '')
      || this._isVisualOutputDisplaySource(input?.path || result.path || result.logFile || result.log_file || '');
    if (userAskedToDisplay && info.originalChars <= 4000) {
      const clone = { ...result };
      clone.visualOutputHint = [
        'The user asked to see this terminal visual/QR output.',
        `Paste ${outputKey} verbatim in a fenced code block in the next visible reply.`,
        'Do not claim chat stripped or cannot display it unless the visible reply actually includes the output or a renderer error says so.',
      ].join(' ');
      return {
        changed: true,
        compacted: false,
        reason: 'visual_display_hint',
        originalChars: String(resultContent || '').length,
        urls: info.urls,
        content: JSON.stringify(clone),
      };
    }

    const summary = this._summarizeVisualTerminalOutput(result[outputKey], result, info);
    if (!summary) return { compacted: false, content: resultContent };
    const artifactPath = result.logFile || result.log_file || result.path
      || this._writeVisualToolArtifact(toolName, result[outputKey], meta);

    const clone = { ...result };
    clone[outputKey] = summary.output;
    if (typeof clone.stdout === 'string' && outputKey !== 'stdout') clone.stdout = summary.output;
    clone.outputSummary = summary.summary;
    clone.visualArtifact = {
      type: 'terminal_visual_or_qr',
      omittedFromModelContext: true,
      originalOutputChars: summary.originalChars,
      artLikeLines: summary.artLikeLines,
      urls: summary.urls,
      logFile: artifactPath || null,
    };

    return {
      compacted: true,
      reason: 'visual_terminal_output',
      originalChars: String(resultContent || '').length,
      urls: summary.urls,
      content: JSON.stringify(clone),
    };
  }

  _isVisualDisplayRequest(text) {
    return /\b(?:print|show|display|render|paste|give|send)\b[\s\S]{0,80}\b(?:qr|qrcode|qr-code|terminal art|ascii|box[-\s]?drawing|table|diagram|chart)\b/i.test(String(text || ''))
      || /\b(?:qr|qrcode|qr-code|terminal art|ascii|box[-\s]?drawing|table|diagram|chart)\b[\s\S]{0,80}\b(?:print|show|display|render|paste|give|send)\b/i.test(String(text || ''));
  }

  _isVisualOutputDisplaySource(text) {
    const value = String(text || '');
    if (!value) return false;
    if (this._isVisualDisplayRequest(value)) return true;
    if (/\b(?:qrcode|qr-code|qr_code|qrcode-terminal)\b/i.test(value)) return true;
    if (/\bqr\s*\.\s*(?:generate|tostring)\b/i.test(value)) return true;
    if (/\bqrcode\s*\.\s*tostring\b/i.test(value)) return true;
    if (/(?:^|[\\/])qrcode(?:[-_.][^\\/\s"'`<>]*)?\.(?:txt|log|out|ansi|ascii)$/i.test(value)) return true;
    return false;
  }

  _isSourceLikeReadFilePath(filePath) {
    const path = String(filePath || '').toLowerCase().split(/[?#]/)[0];
    return /\.(?:[cm]?[jt]sx?|tsx?|jsx?|vue|svelte|go|rs|py|rb|php|java|kt|kts|swift|c|cc|cpp|cxx|h|hh|hpp|cs|m|mm|scala|clj|erl|ex|exs|fs|fsx|dart|lua|r|sql|sh|bash|zsh|fish|ps1|bat|cmd|css|scss|sass|less|html?|xml|json|jsonc|ya?ml|toml|ini|env|mdx?)$/i.test(path);
  }

  _visualTerminalOutputInfo(output) {
    const text = String(output || '');
    const urls = [...new Set(
      [...text.matchAll(/\b(?:exp|https?):\/\/[^\s"'`<>]+/gi)].map(m => m[0])
    )];
    const lines = text.split(/\r?\n/);
    const artLines = lines.filter(line => {
      const s = String(line || '').trim();
      if (s.length < 12) return false;
      if (/\b(?:exp|https?):\/\//i.test(s)) return false;
      const nonSpace = s.replace(/\s/g, '');
      if (nonSpace.length < 12) return false;
      const visualChars = (nonSpace.match(/[█▀▄░▒▓■□▪▫▌▐#.+|/\\_\-─│┌┐└┘├┤┬┴┼╭╮╰╯═║╔╗╚╝╠╣╦╩╬]/g) || []).join('').length;
      const alphaNumChars = (nonSpace.match(/[A-Za-z0-9]/g) || []).join('').length;
      return visualChars / Math.max(1, nonSpace.length) > 0.75
        && alphaNumChars / Math.max(1, nonSpace.length) < 0.2;
    });

    if (artLines.length < 6) return null;

    return {
      text,
      originalChars: text.length,
      artLikeLines: artLines.length,
      urls,
    };
  }

  _summarizeVisualTerminalOutput(output, result = {}, precomputedInfo = null) {
    const info = precomputedInfo || this._visualTerminalOutputInfo(output);
    if (!info) return null;
    if (info.originalChars < 500) return null;

    const logFile = result.logFile || result.log_file || result.path || 'the tool log';
    const summary = [
      `Visual/QR-like terminal output omitted from model context (${info.originalChars} chars, ${info.artLikeLines} art-like lines).`,
      info.urls.length ? `URL(s): ${info.urls.join(', ')}.` : '',
      `Full output remains in ${logFile}.`,
      'If the user asked to see it, say it was not included in context and fetch the log/output before claiming it was shown.',
    ].filter(Boolean).join(' ');

    return {
      originalChars: info.originalChars,
      artLikeLines: info.artLikeLines,
      urls: info.urls,
      summary,
      output: [
        ...info.urls,
        `[${summary}]`,
      ].join('\n'),
    };
  }

  _compactVisualHistoryForModel(messages = []) {
    if (!Array.isArray(messages) || messages.length === 0) return messages;
    let changed = false;
    const compactText = (text) => {
      const summary = this._summarizeVisualTerminalOutput(text, { path: 'assistant history' });
      if (!summary) return text;
      changed = true;
      return summary.output;
    };
    const mapped = messages.map(msg => {
      if (!msg || msg.role !== 'assistant') return msg;
      if (typeof msg.content === 'string') {
        const next = compactText(msg.content);
        return next === msg.content ? msg : { ...msg, content: next };
      }
      if (!Array.isArray(msg.content)) return msg;
      let blockChanged = false;
      const blocks = msg.content.map(block => {
        if (!block || block.type !== 'text' || typeof block.text !== 'string') return block;
        const next = compactText(block.text);
        if (next !== block.text) blockChanged = true;
        return next === block.text ? block : { ...block, text: next };
      });
      return blockChanged ? { ...msg, content: blocks } : msg;
    });
    if (changed) this.log?.info?.('[context] Compacted visual/QR assistant history before model context');
    return mapped;
  }

  _writeVisualToolArtifact(toolName, output, meta = {}) {
    try {
      const fs = require('fs');
      const path = require('path');
      const crypto = require('crypto');
      const root = this.config?.dataDir
        || process.env.PERSONA_DATA_DIR
      || process.env.SPORE_DATA_DIR
        || '/data';
      const dir = path.join(root, 'tool-artifacts', 'visual');
      fs.mkdirSync(dir, { recursive: true });
      const safeSession = String(meta.sessionKey || 'session')
        .replace(/[^A-Za-z0-9_.@-]+/g, '_')
        .slice(0, 80);
      const safeTool = String(toolName || 'tool')
        .replace(/[^A-Za-z0-9_.-]+/g, '_')
        .slice(0, 40);
      const hash = crypto.createHash('sha256')
        .update(String(output || ''))
        .digest('hex')
        .slice(0, 12);
      const file = path.join(dir, `${Date.now()}-${safeSession}-${safeTool}-${hash}.txt`);
      fs.writeFileSync(file, String(output || ''), 'utf8');
      return file;
    } catch (e) {
      this.log?.warn?.(`[agent] visual tool artifact write failed: ${e.message}`);
      return null;
    }
  }

  _recordToolResult(tracker, callHash, resultHash) {
    const entry = tracker.history.find(h => h.callHash === callHash);
    if (entry) {
      const progressed = entry.lastResultHash !== resultHash;
      entry.lastResultHash = resultHash;
      if (progressed) {
        entry.noProgressCount = 0;
      } else {
        entry.noProgressCount++;
      }
    }
  }

  _checkToolLoop(tracker, callHash, toolName) {
    const warnThreshold = this.config.loopDetection?.warn || 5;
    const criticalThreshold = this.config.loopDetection?.critical || 10;
    const pingPongThreshold = this.config.loopDetection?.pingPong || 8;

    // Find or create entry for this call pattern
    let entry = tracker.history.find(h => h.callHash === callHash);
    if (!entry) {
      entry = { callHash, toolName, count: 0, noProgressCount: 0, lastResultHash: null };
      tracker.history.push(entry);
      if (tracker.history.length > tracker.maxHistory) tracker.history.shift();
    }
    entry.count++;

    // Track call sequence for ping-pong detection
    if (!tracker.sequence) tracker.sequence = [];
    tracker.sequence.push(callHash);

    // Check for ping-pong: last N calls alternate between exactly 2 patterns
    if (tracker.sequence.length >= pingPongThreshold) {
      const recent = tracker.sequence.slice(-pingPongThreshold);
      const unique = new Set(recent);
      if (unique.size === 2) {
        const [a, b] = [...unique];
        const isAlternating = recent.every((h, i) => h === (i % 2 === 0 ? recent[0] : recent[1]));
        if (isAlternating) {
          const entryA = tracker.history.find(h => h.callHash === a);
          const entryB = tracker.history.find(h => h.callHash === b);
          const nameA = entryA?.toolName || 'unknown';
          const nameB = entryB?.toolName || 'unknown';
          return {
            blocked: true,
            warning: false,
            message: `BLOCKED: Ping-pong loop detected — alternating between ${nameA} and ${nameB} for ${pingPongThreshold} calls with no progress. Produce your final response now.`,
          };
        }
      }
    }

    // Check no-progress repeats (only meaningful after we have result hashes)
    const noProgress = entry.noProgressCount;

    if (noProgress >= criticalThreshold) {
      return {
        blocked: true,
        warning: false,
        message: `BLOCKED: Loop detected — ${toolName} called ${entry.count} times with identical args and no progress (${noProgress} identical results). Produce your final response now.`,
      };
    }

    if (noProgress >= warnThreshold) {
      return {
        blocked: false,
        warning: true,
        message: `You have called ${toolName} with identical arguments ${entry.count} times with no new results (${noProgress} identical). You may be stuck in a loop. Try a different approach.`,
      };
    }

    return { blocked: false, warning: false };
  }

  _duplicateBackgroundToolBlock(toolBlock, tracker, callHash) {
    const name = String(toolBlock?.name || '');
    const input = toolBlock?.input || {};
    if (name !== 'exec' && name !== 'remote_exec') return null;
    if (input.background !== true && !input.tmux_session) return null;
    const entry = tracker?.history?.find?.(h => h.callHash === callHash);
    if (!entry || entry.count <= 1) return null;
    const command = input.command || input.cmd || '';
    return {
      blocked: true,
      error: 'Duplicate background command blocked in this turn.',
      command,
      guidance: [
        'This exact background command was already started or attempted in the current turn.',
        'Do not start another copy. Inspect the existing background process/log instead, then report from that evidence.',
        'For Persona Code local exec, use the existing background id/log from the previous tool result, or run the narrow bg-tail/status command if one is available.',
      ].join(' '),
    };
  }

  _graphDiscoveryCategory(toolName, input = {}) {
    if (toolName !== 'graph_query') return null;
    const mode = String(input.mode || '').toLowerCase();
    const query = String(input.query || '').trim().toLowerCase();
    const selector = String(input.graph || input.project || '').trim().toLowerCase();
    if (mode === 'graphs' || mode === 'overview') return 'graph-discovery';
    if (!input.nodeId && !input.type && (!query || query === '*')) return 'graph-discovery';
    if (selector === 'spore-knowledge-base' && !input.nodeId && !input.source_id && !input.target_id) return 'graph-discovery';
    if (/\b(graphs?|knowledge graph|general knowledge|shared graph|shared knowledge|stored skills?|distilled skills?|reusable lessons?|memory graph|current graph)\b/.test(query)) return 'graph-discovery';
    return null;
  }

  _recordGraphDiscoveryProgress(tracker, toolName, input, resultContent) {
    const category = this._graphDiscoveryCategory(toolName, input);
    if (!category) return { blocked: false, warning: false };

    if (!tracker.graphDiscovery) {
      tracker.graphDiscovery = {
        calls: 0,
        noNewInfo: 0,
        seen: new Set(),
      };
    }
    const state = tracker.graphDiscovery;
    state.calls++;

    const keys = this._graphDiscoveryResultKeys(resultContent);
    let newKeys = 0;
    for (const key of keys) {
      if (state.seen.has(key)) continue;
      state.seen.add(key);
      newKeys++;
    }
    if (newKeys > 0) state.noNewInfo = 0;
    else state.noNewInfo++;

    const warnAt = this.config.loopDetection?.graphDiscoveryWarn || 5;
    const criticalAt = this.config.loopDetection?.graphDiscoveryCritical || 8;
    const noNewWarn = this.config.loopDetection?.graphDiscoveryNoNewWarn || 2;
    const noNewCritical = this.config.loopDetection?.graphDiscoveryNoNewCritical || 4;
    const message = `Repeated graph-discovery queries are not adding new information. Use graph_query({ mode: "graphs" }) once, then graph_query({ graph: "spore-knowledge-base", mode: "overview", limit, offset }) for paginated General Knowledge Base inspection, and answer the user from the results already returned.`;

    if (state.calls >= criticalAt && state.noNewInfo >= noNewCritical) {
      return { blocked: true, warning: false, message };
    }
    if (state.calls >= warnAt && state.noNewInfo >= noNewWarn) {
      return { blocked: false, warning: true, message };
    }
    return { blocked: false, warning: false };
  }

  _graphDiscoveryResultKeys(resultContent) {
    const keys = new Set();
    const visit = (value) => {
      if (!value || keys.size >= 200) return;
      if (Array.isArray(value)) {
        for (const item of value) visit(item);
        return;
      }
      if (typeof value !== 'object') return;
      if (value.slug) keys.add(`graph:${value.slug}`);
      if (value.graph) keys.add(`graph:${value.graph}`);
      if (value.id) keys.add(`node:${value.id}`);
      if (value.nodeId) keys.add(`node:${value.nodeId}`);
      if (value.type && value.count !== undefined) keys.add(`type:${value.type}:${value.count}`);
      if (value.mode) keys.add(`mode:${value.mode}`);
      for (const child of Object.values(value)) visit(child);
    };
    try {
      visit(JSON.parse(String(resultContent || '')));
    } catch {
      const fallback = this._hashResult(resultContent);
      if (fallback) keys.add(`raw:${fallback}`);
    }
    if (!keys.size) keys.add(`empty:${this._hashResult(resultContent)}`);
    return keys;
  }

  /**
   * Decide whether a tool-enabled turn should skip streaming.
   *
   * History: tool turns used to always go non-stream because some providers
   * had flaky tool_call delta reassembly. That's been solid in
   * providers/index.js for a while now — every OAI chunk's
   * `delta.tool_calls[].function.{name,arguments}` is accumulated across
   * chunks and emitted cleanly at stream end.
   *
   * The non-stream fallback is actively harmful on slow upstreams: a big
   * reasoning model (Kimi, GLM, long context) can generate for longer than
   * the fronting nginx's `proxy_read_timeout`, and we get a 504 while the
   * model is still producing tokens. Streaming keeps bytes flowing, so
   * nginx stays happy.
   *
   * Default is now streaming. Set `config.nonStreamToolTurns: true` to
   * revert if a provider regresses. Provider-specific forced-tool
   * transport fallbacks belong in provider plugins/clients, not here.
   */
  _shouldUseNonStreamToolTurn(requestOpts) {
    if (!Array.isArray(requestOpts?.tools) || requestOpts.tools.length === 0) return false;
    return this.config.nonStreamToolTurns === true;
  }

  _createAbortError() {
    const err = new Error('aborted');
    err.name = 'AbortError';
    return err;
  }

  async _callNonStream(requestOpts, opts = {}, clientOpts = null) {
    const signal = opts.abortSignal;
    if (signal?.aborted) throw this._createAbortError();

    const callOpts = clientOpts || (signal ? { signal } : undefined);
    const callPromise = Promise.resolve(
      this.client.messages.create(requestOpts, callOpts)
    );

    const response = signal
      ? await new Promise((resolve, reject) => {
        const onAbort = () => reject(this._createAbortError());
        if (signal.aborted) return onAbort();
        signal.addEventListener('abort', onAbort, { once: true });
        callPromise
          .then(resolve, reject)
          .finally(() => signal.removeEventListener('abort', onAbort));
      })
      : await callPromise;

    const textBlocks = Array.isArray(response?.content)
      ? response.content.filter(b => b.type === 'text')
      : [];
    const toolBlocks = Array.isArray(response?.content)
      ? response.content.filter(b => b.type === 'tool_use')
      : [];
    const responseText = textBlocks.map(b => b.text || '').join('');

    if (responseText && opts.onTextDelta) {
      try { opts.onTextDelta(responseText); } catch { /* silent: best-effort UI callback */ }
    }
    if (toolBlocks.length > 0 && opts.onToolUse) {
      for (const toolBlock of toolBlocks) {
        if (!toolBlock?.name) continue;
        try { opts.onToolUse(toolBlock.name, toolBlock.input); } catch { /* silent: best-effort UI callback */ }
      }
    }

    return response;
  }

  _modelCandidates(primary) {
    const list = [primary];
    const fallbacks = Array.isArray(this.config.fallbackModels) ? this.config.fallbackModels : [];
    for (const fb of fallbacks) {
      if (fb && !list.includes(fb)) list.push(fb);
    }
    // A cross-provider failover must never introduce a reserved subscription
    // model: no candidate of an ordinary turn may use the private provider.
    return withoutSubscriptionModels(list);
  }

  /**
   * A response is empty/stalled when it carries no tool calls, no text and no
   * thinking: the shape a dead upstream produces.
   */
  _isEmptyLLMResponse(resp) {
    const blocks = Array.isArray(resp?.content) ? resp.content : [];
    if (blocks.some(b => b.type === 'tool_use')) return false;
    if (blocks.filter(b => b.type === 'text').map(b => b.text || '').join('').trim()) return false;
    if (blocks.filter(b => b.type === 'thinking').map(b => b.thinking || '').join('').trim()) return false;
    return true;
  }

  /**
   * Failover wrapper around _callLLMOnce. Tries the requested model, then each
   * entry of config.fallbackModels in order, on a thrown error or an
   * empty/stalled response. With no fallbacks configured this is a plain call.
   *
   * Never fails over on a user abort, on a context-overflow error (the loop
   * compacts and retries that itself), or once visible text has streamed: a
   * mid-stream failure cannot be restarted on another model without
   * duplicating output.
   */
  async _callLLM(systemPrompt, messages, opts = {}) {
    const resp = await this._callLLMWithFailover(systemPrompt, messages, opts);
    this._recordCacheUsage(resp, opts);
    return this._ensureRefusalVisible(resp, opts);
  }

  /**
   * Log how much of the prompt was served from the provider cache and, on a
   * cold call, which part of the request changed since the previous call.
   */
  _recordCacheUsage(resp, opts = {}) {
    try {
      const sessionKey = opts.sessionKey;
      const snap = sessionKey ? this._cacheSnapshots?.get(sessionKey) : null;
      if (!snap || !resp?.usage) return null;
      this._cacheSnapshots.delete(sessionKey);
      const result = cacheMonitor.record(sessionKey, snap, resp.usage);
      if (!result) return null;
      if (result.cold && result.reason !== 'first_call') {
        const where = result.reason === 'history'
          ? ` (message ${result.changedAt} of ${result.messageCount} changed)`
          : result.reason === 'ttl_expired' ? ` (idle ${Math.round(result.idleMs / 1000)}s)` : '';
        this.log.warn(`[cache] miss in ${sessionKey}: ${result.reason}${where}; ${result.readTokens} of ${result.promptTokens} prompt tokens from cache`);
      }
      if (typeof opts.onStatus === 'function') {
        try {
          opts.onStatus({
            type: 'context:cache',
            hitRate: Math.round(result.hitRate * 100),
            readTokens: result.readTokens,
            writeTokens: result.writeTokens,
            promptTokens: result.promptTokens,
            cold: result.cold,
            reason: result.reason || null,
          });
        } catch { /* best-effort UI callback */ }
      }
      return result;
    } catch {
      return null;
    }
  }

  /** A safety stop: the provider ended the turn itself and produced no tool call. */
  _isRefusalResponse(resp) {
    const reason = String(resp?.stop_reason || '').toLowerCase();
    if (reason !== 'refusal' && reason !== 'content_filter') return false;
    const blocks = Array.isArray(resp?.content) ? resp.content : [];
    return !blocks.some(b => b.type === 'tool_use');
  }

  /**
   * A refusal with no text used to end the turn with nothing shown. Replace it
   * with a short visible notice so the user knows what happened and that
   * nothing ran. Text the model did write is left as it is.
   */
  _ensureRefusalVisible(resp, opts = {}) {
    if (!this._isRefusalResponse(resp)) return resp;
    const blocks = Array.isArray(resp.content) ? resp.content : [];
    const text = blocks.filter(b => b.type === 'text').map(b => b.text || '').join('').trim();
    this.log.warn(`[refusal] model stopped with ${resp.stop_reason} in ${opts.sessionKey || '?'}${text ? '' : ' and no text; showing a notice'}`);
    if (typeof opts.onStatus === 'function') {
      try { opts.onStatus({ type: 'model_refusal', stopReason: resp.stop_reason, hadText: !!text }); } catch { /* best-effort UI callback */ }
    }
    if (text) return { ...resp, stop_reason: 'end_turn', refusal: true };
    const notice = 'The model stopped this request with a safety refusal and gave no answer. Nothing was run. '
      + 'Rephrasing the request usually helps; if it keeps happening in this chat, start a new one.';
    if (typeof opts.onTextDelta === 'function') {
      try { opts.onTextDelta(notice); } catch { /* best-effort UI callback */ }
    }
    return { ...resp, content: [{ type: 'text', text: notice }], stop_reason: 'end_turn', refusal: true };
  }

  async _callLLMWithFailover(systemPrompt, messages, opts = {}) {
    const primary = this._turnModel(opts);
    // A chatgpt-sub turn never fails over: one model, or an error. Every other
    // turn never sees a subscription model in its candidate list at all.
    const subscription = this._isSubscriptionTurn(primary, opts);
    const candidates = subscription ? [primary] : this._modelCandidates(primary);
    if (candidates.length <= 1) return this._callLLMOnce(systemPrompt, messages, opts);

    let streamedAny = false;
    const origOnTextDelta = opts.onTextDelta;
    const wrappedOpts = {
      ...opts,
      onTextDelta: (delta) => {
        if (delta) streamedAny = true;
        if (origOnTextDelta) origOnTextDelta(delta);
      },
    };

    let lastErr = null;
    let lastEmptyResp = null;
    for (let i = 0; i < candidates.length; i++) {
      const model = candidates[i];
      const isFallback = i > 0;
      const hasMore = i < candidates.length - 1;
      if (isFallback) {
        this.log.warn(`[failover] '${candidates[i - 1]}' failed; trying fallback '${model}' (${i}/${candidates.length - 1})`);
        if (typeof opts.onStatus === 'function') {
          try { opts.onStatus({ type: 'failover', from: candidates[0], to: model }); } catch { /* best-effort UI callback */ }
        }
      }
      try {
        const resp = await this._callLLMOnce(systemPrompt, messages, { ...wrappedOpts, model });
        if ((this._isEmptyLLMResponse(resp) || this._isRefusalResponse(resp)) && hasMore && !streamedAny) {
          this.log.warn(`[failover] model '${model}' returned ${this._isRefusalResponse(resp) ? 'a refusal' : 'an empty response'}`);
          lastEmptyResp = resp;
          continue;
        }
        if (isFallback) this.log.info(`[failover] fallback '${model}' succeeded`);
        return resp;
      } catch (e) {
        if (e?.name === 'AbortError' || opts.abortSignal?.aborted) throw e;
        if (this._isContextOverflowError(e)) throw e;
        lastErr = e;
        this.log.warn(`[failover] model '${model}' errored: ${e.message}`);
        if (streamedAny || !hasMore) throw e;
      }
    }
    if (lastEmptyResp) return lastEmptyResp;
    throw lastErr;
  }

  /**
   * Call the model API: a single attempt against one model. Wrapped by
   * _callLLM, which adds the cross-model failover chain.
   */
  async _callLLMOnce(systemPrompt, messages, opts = {}) {
    const staticPart = opts.staticPrompt || null;
    const dynamicPart = opts.dynamicContext || null;
    let system;
    if (staticPart && dynamicPart) {
      system = [
        { type: 'text', text: staticPart, cache_control: { type: 'ephemeral' } },
        { type: 'text', text: dynamicPart },
      ];
    } else if (staticPart) {
      system = [
        { type: 'text', text: staticPart, cache_control: { type: 'ephemeral' } },
      ];
    } else {
      system = [
        { type: 'text', text: systemPrompt, cache_control: { type: 'ephemeral' } },
      ];
    }
    const requestedModel = this._turnModel(opts);
    const authProfile = (opts.authProfile ? normalizeProfile(opts.authProfile) : null)
      || (opts.sessionKey ? getSessionProfile(this.sessions, opts.sessionKey) : null)
      || 'personal';
    const profileConfig = authProfile === 'personal'
      ? this.config
      : configForProfile(this.config, authProfile);
    // Plugin hook — anthropic-provider prepends its Claude Code
    // identity prefix when an OAuth token is active. Other providers
    // pass through unchanged. Use profileConfig so _isOAuth reflects
    // the active profile's Anthropic key, not Personal's.
    const { wrapSystemPromptForModel } = require('../providers');
    system = wrapSystemPromptForModel(system, requestedModel, profileConfig);

    // Tag last tool with cache_control so the full tool array is cached on repeat calls.
    // Pass the per-call platform and speaker identity explicitly so the cli-tool-catalog
    // and operator-only server_* filters never race with legacy globals in concurrent runs.
    const turnRole = opts.userRole ?? (opts.sessionKey ? this.tools._sessionContexts?.get(opts.sessionKey)?.userRole : null);
    const turnUserId = opts.userId ?? (opts.sessionKey ? this.tools._sessionContexts?.get(opts.sessionKey)?.userId : null);
    const offered = opts.tools || this.tools.getToolDefinitions({
      platform: opts.platform,
      projectContext: opts.projectContext,
      trigger: opts.trigger,
      userRole: turnRole,
      userId: turnUserId,
    });
    const tools = typeof this.tools.toolDefinitionsForRole === 'function' ? this.tools.toolDefinitionsForRole(offered, turnRole, {
      userId: turnUserId,
      platform: opts.platform,
      clientTools: opts.projectContext?.localTools || null,
    }) : offered;
    if (tools.length > 0) {
      const last = tools[tools.length - 1];
      if (!last.cache_control) {
        tools[tools.length - 1] = { ...last, cache_control: { type: 'ephemeral' } };
      }
    }

    // Tag the last user message for caching — ensures the full conversation
    // prefix (system + tools + all prior turns) is cached across iterations.
    // First, strip any prior cache_control from earlier iterations to stay under
    // the 4-breakpoint API limit (system + tools + 1 message = 3).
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
      for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i].role === 'user') {
          const msg = messages[i];
          if (Array.isArray(msg.content) && msg.content.length > 0) {
            const lastBlock = msg.content[msg.content.length - 1];
            msg.content[msg.content.length - 1] = { ...lastBlock, cache_control: { type: 'ephemeral' } };
          } else if (typeof msg.content === 'string') {
            msg.content = [{ type: 'text', text: msg.content, cache_control: { type: 'ephemeral' } }];
          }
          break;
        }
      }
    }

    const baseRequest = {
      model: requestedModel,
      system,
      messages,
      tools,
    };
    const resolvedRequest = this.client?.resolveRequest?.(baseRequest)
      || { ...baseRequest, model: this.client?.resolveModel?.(baseRequest) || requestedModel };
    const model = resolvedRequest.model || requestedModel;
    // Authorization is decided on the model this turn ASKED for, then enforced
    // on the model that would actually be sent. A client that adapts the model
    // away (modality swap, capability adapter) must never move a turn onto or
    // off the private subscription behind the loop's back.
    const subscriptionTurn = this._isSubscriptionTurn(requestedModel, opts)
      ? this._authorizeSubscriptionModel(requestedModel, opts)
      : null;
    if (isReservedChatgptSubModel(requestedModel) && !subscriptionTurn) {
      throw noNonSubscriptionModelError('this turn');
    }
    if (subscriptionTurn && model !== requestedModel) {
      throw new Error(
        `Refusing to run this turn on '${model}': this turn is authorized for '${requestedModel}' only.`
      );
    }
    if (!subscriptionTurn && isReservedChatgptSubModel(model)) {
      throw new Error(
        `Refusing to send '${model}': this turn is not authorized to use the reserved 'chatgpt-sub/' prefix.`
      );
    }
    // Precedence: per-model override (modelLimits[<ref>].maxTokens) → global
    // config.maxTokens (if operator changed it from the MODEL_OUTPUT_TOKEN_FALLBACK
    // default) → model family heuristic.
    const _modelLim = this._lookupModelLimit(model, opts.modelRoutingOverride);
    const _perModelMax = Number(_modelLim?.maxTokens) || 0;
    // A catalogue can publish a larger output limit than the provider that ends up serving
    // the request accepts (OpenRouter listed 524,288 for a model whose provider rejects
    // anything above 262,144). No turn needs more than the ceiling, so never ask for more.
    const maxTokens = _perModelMax > 0
      ? Math.min(_perModelMax, MODEL_OUTPUT_TOKEN_CEILING)
      : (this.config.maxTokens !== MODEL_OUTPUT_TOKEN_FALLBACK ? this.config.maxTokens : this._modelMaxOutputTokens(model, opts.modelRoutingOverride));
    const forceToolName = opts.forceToolName && tools.some(t => t?.name === opts.forceToolName)
      ? opts.forceToolName
      : null;
    let requestOpts = {
      max_tokens: maxTokens,
      ...resolvedRequest,
      model,
      _profile: authProfile,
      _usageMeta: {
        source: opts.projectContext ? 'spore-code' : 'agent',
        route: opts.route || opts.trigger || opts.platform || null,
        platform: opts.platform || null,
        channelName: opts.channelName || opts.channelId || null,
        channelId: opts.channelId || null,
        trigger: opts.trigger || null,
        sessionKey: opts.sessionKey || null,
      },
    };
    if (forceToolName && !Array.isArray(requestOpts.tools)) {
      requestOpts.tools = tools;
      this.log.warn(`[agent] Re-attached tools for forced ${forceToolName} call after provider capability adapter stripped them`);
    }
    if (forceToolName) {
      if (subscriptionTurn) {
        // The chatgpt-sub provider rejects a forced tool_choice outright, which
        // would kill every forced-tool turn of a subscription chat. Never force
        // on such a turn; say so instead of failing or dropping it silently.
        this.log.info(`[agent] Not forcing ${forceToolName}: this turn runs on ${subscriptionTurn.model}`);
        if (typeof opts.onStatus === 'function') {
          try {
            opts.onStatus({
              type: 'forced_tool_skipped',
              tool: forceToolName,
              reason: 'subscription_turn',
              detail: `${forceToolName} could not be forced on this turn's ChatGPT subscription model; the model picks its own tools.`,
            });
          } catch { /* best-effort UI callback */ }
        }
      } else {
        requestOpts.tool_choice = { type: 'tool', name: forceToolName };
        this.log.info(`[agent] Tool choice forced: ${forceToolName}`);
      }
    }
    // Default reasoning effort — each provider plugin declares
    // getDefaultReasoningEffort(model, hostConfig) and knows which
    // host-config field is its knob (anthropic.thinkingBudget vs
    // openai.openaiReasoningEffort vs ...). The translator then maps
    // the categorical effort to the vendor's wire shape. Vendor logic
    // lives in the plugin, not duplicated here.
    let _defaultEffort = null;
    try {
      const { getDefaultReasoningEffort } = require('../providers');
      _defaultEffort = getDefaultReasoningEffort(model, this.config);
    } catch { /* module load — fall through, no default effort applied */ }
    if (_defaultEffort) {
      requestOpts = this._applyReasoningEffort(requestOpts, model, _defaultEffort);
    }
    // Per-model reasoning effort override (categorical: off/minimal/low/medium/high/max),
    // with per-session /effort override taking highest precedence and model-library
    // reasoningEffortDefault as fallback when no per-model override is configured.
    const _sessionEffort = opts.sessionKey ? getSessionEffort(this.sessions, opts.sessionKey) : null;
    const _effort = _sessionEffort || (_modelLim?.reasoningEffort ?? _modelLim?.reasoningEffortDefault ?? null);
    if (_effort && _effort !== 'auto') {
      requestOpts = this._applyReasoningEffort(requestOpts, model, _effort);
    }

    // Prompt-cache monitor: hash the cacheable parts of the request now; the
    // usage that comes back is matched against it in _callLLM.
    if (this.config.cacheMonitor !== false && opts.sessionKey) {
      if (!this._cacheSnapshots) this._cacheSnapshots = new Map();
      const cacheSnap = cacheMonitor.snapshot(opts.sessionKey, requestOpts);
      if (cacheSnap) this._cacheSnapshots.set(opts.sessionKey, cacheSnap);
    }

    const signal = opts.abortSignal;
    const useToolTurnNonStream = this._shouldUseNonStreamToolTurn(requestOpts);

    // Per-call options for the provider. A chatgpt-sub turn carries a live
    // authorization callback that re-checks the turn gate, the session's stored
    // profile, this turn's settings routing and the operator allowlist on every
    // call (including client-cache hits); it is never cached and never built
    // from the request body.
    const clientOpts = {};
    if (signal) clientOpts.signal = signal;
    if (subscriptionTurn) {
      clientOpts.authorizeInteractive = () => this._authorizeSubscriptionModel(model, opts);
    }
    const callOpts = Object.keys(clientOpts).length > 0 ? clientOpts : undefined;

    if (useToolTurnNonStream) {
      const fallbackStart = Date.now();
      this.log.info(`[stream] ${model} — tool turn using non-stream request`);
      if (opts.onStatus) {
        try { opts.onStatus({ type: 'mode', mode: 'non_stream_tool_turn', model, reason: 'tool_turn' }); } catch { /* silent: best-effort UI callback */ }
      }

      let response;
      try {
        response = await this._callNonStream(requestOpts, opts, callOpts);
      } catch (e) {
        throw this._providerCallError(e, model);
      }
      const elapsedMs = Date.now() - fallbackStart;
      const content = Array.isArray(response?.content) ? response.content : [];
      const responseText = content.filter(b => b.type === 'text').map(b => b.text || '').join('');
      const toolCount = content.filter(b => b.type === 'tool_use').length;

      this.log.info(`[stream] ${model} — non-stream fallback complete, ${elapsedMs}ms, ${responseText.length} chars, ${toolCount} tool(s)`);
      if (opts.onStatus) {
        try {
          opts.onStatus({
            type: 'non_stream_done',
            elapsed: Math.round(elapsedMs / 1000),
            phase: toolCount > 0 ? 'tool_call' : 'generating',
            chars: responseText.length,
            tools: toolCount,
            thinkingTokens: 0,
          });
        } catch { /* silent: best-effort UI callback */ }
      }
      return response;
    }

    // Always stream — Anthropic API requires it for long-running requests.
    // Callbacks are optional; when absent we still stream but discard events.
    let stream;
    try {
      stream = this.client.messages.stream(requestOpts, callOpts);
    } catch (e) {
      throw this._providerCallError(e, model);
    }
    if (signal) {
      const onAbort = () => { try { stream.abort(); } catch { /* silent: best-effort terminate */ } };
      signal.addEventListener('abort', onAbort, { once: true });
      stream.on('end', () => signal.removeEventListener('abort', onAbort));
    }

    let _streamChars = 0;
    let _streamToolCount = 0;
    let _thinkingTokens = 0;
    let _thinkingText = '';
    let _phase = 'thinking';
    let _currentToolName = '';
    let _toolArgBytes = 0;
    const _streamStart = Date.now();
    const heartbeatMs = 5000;
    const heartbeat = setInterval(() => {
      const elapsed = Math.round((Date.now() - _streamStart) / 1000);
      this.log.info(`[stream] ${model} — ${elapsed}s, phase=${_phase}, ${_streamChars} chars, ${_streamToolCount} tool(s), ${_thinkingTokens} thinking`);
      if (opts.onStatus) {
        try { opts.onStatus({ type: 'heartbeat', elapsed, phase: _phase, chars: _streamChars, tools: _streamToolCount, thinkingTokens: _thinkingTokens, toolName: _currentToolName }); } catch { /* silent: best-effort UI callback */ }
      }
    }, heartbeatMs);
    heartbeat.unref?.();

    stream.on('event', (event) => {
      try {
        if (event.type === 'content_block_start' && event.content_block?.type === 'thinking') {
          _phase = 'thinking';
          _thinkingText = '';
          if (opts.onStatus) opts.onStatus({ type: 'thinking_start' });
        }
        if (event.type === 'content_block_delta' && event.delta?.type === 'thinking_delta') {
          _thinkingTokens++;
          const chunk = event.delta.thinking || '';
          _thinkingText += chunk;
          if (chunk && opts.onThinkingDelta) {
            try { opts.onThinkingDelta(chunk); } catch { /* silent: best-effort UI callback */ }
          }
          if (_thinkingTokens % 5 === 0 && opts.onStatus) {
            const snippet = _thinkingText.length > 200
              ? _thinkingText.slice(-200).replace(/^\S*\s/, '')
              : _thinkingText;
            opts.onStatus({ type: 'thinking', tokens: _thinkingTokens, snippet });
          }
        }
        if (event.type === 'content_block_stop' && _phase === 'thinking') {
          _phase = 'generating';
          if (opts.onStatus) opts.onStatus({ type: 'thinking_done', tokens: _thinkingTokens });
        }
        if (event.type === 'content_block_start' && event.content_block?.type === 'tool_use') {
          _phase = 'tool_call';
          _currentToolName = event.content_block.name || '';
          _streamToolCount++;
          _toolArgBytes = 0;
          if (opts.onToolUse) opts.onToolUse(event.content_block.name);
        }
        if (event.type === 'tool_use_delta' && opts.onStatus) {
          opts.onStatus({ type: 'tool_progress', tool: event.name || _currentToolName, bytes: event.argsLength });
        }
        if (event.type === 'content_block_delta' && event.delta?.type === 'input_json_delta') {
          _toolArgBytes += (event.delta.partial_json || '').length;
          if (_toolArgBytes % 200 < 50 && opts.onStatus) {
            opts.onStatus({ type: 'tool_progress', tool: _currentToolName, bytes: _toolArgBytes });
          }
        }
        if (event.type === 'content_block_start' && event.content_block?.type === 'text') {
          _phase = 'generating';
        }
      } catch { /* silent: best-effort UI callback */ }
    });

    if (opts.onTextDelta) {
      stream.on('text', (text) => {
        _streamChars += text.length;
        try { opts.onTextDelta(text); } catch { /* silent: best-effort UI callback */ }
      });
    }

    try {
      return await stream.finalMessage();
    } catch (e) {
      throw this._providerCallError(e, model);
    } finally {
      clearInterval(heartbeat);
    }
  }

  /**
   * When the private subscription cannot serve a turn (not signed in,
   * unauthorized, provider 'forbidden'), surface a short actionable message
   * instead of a raw provider code. Every other error passes through.
   */
  _providerCallError(e, model) {
    if (!isReservedChatgptSubModel(model)) return e;
    const code = String(e?.code || '').toLowerCase();
    const message = String(e?.message || '');
    const authFailure = code === 'forbidden' || code === 'unauthorized'
      || /sign[- ]?in|not signed|unauthoriz|forbidden|interactive authorization/i.test(message);
    if (!authFailure) return e;
    const err = new Error(CHATGPT_SUB_UNAVAILABLE_MESSAGE);
    err.code = 'chatgpt_sub_unavailable';
    err.cause = e;
    return err;
  }

  /**
   * After a user-initiated abort, aggressively trim the session so the
   * new instruction has maximum weight over old context.
   *
   * Strategy: keep only the last few real conversational exchanges
   * (user text + assistant text, no tool blocks). This prevents hundreds
   * of old messages from drowning out the user's new direction.
   */
  _cleanSessionAfterAbort(sessionKey) {
    const history = this.sessions.getHistory(sessionKey, 200, { compacted: true });
    if (!history || history.length === 0) return;
    const isDesignSession = String(sessionKey || '').startsWith('design:');
    const pendingAskUser = (() => {
      try {
        return typeof this.tools.listPendingQuestions === 'function'
          ? this.tools.listPendingQuestions(sessionKey)
          : [];
      } catch {
        return [];
      }
    })();

    // ── Pass 1: extract real conversational turns and tool activity ──
    const realTurns = [];
    const filesRead = new Set();
    const filesWritten = new Set();
    const commandsRun = [];
    const toolCounts = {};
    const userTopics = [];

    for (const msg of history) {
      if (msg.role === 'user') {
        const isToolResult = Array.isArray(msg.content) && msg.content.every(b => b.type === 'tool_result');
        if (isToolResult) continue;
        const text = typeof msg.content === 'string' ? msg.content
          : Array.isArray(msg.content) ? msg.content.filter(b => b.type === 'text').map(b => b.text).join('') : '';
        if (
          text.startsWith('[SYSTEM:')
          || text.startsWith('[PRIORITY')
          || text.startsWith('[You were working on a ')
          || text.startsWith('[SESSION SUMMARY —')
        ) continue;
        if (text.trim()) {
          realTurns.push({ role: 'user', content: text.length > 2000 ? text.slice(0, 2000) + '...' : text });
          if (text.length > 20 && text.length < 500) userTopics.push(text.slice(0, 150));
        }
      } else if (msg.role === 'assistant') {
        const blocks = Array.isArray(msg.content) ? msg.content : [];
        // Extract tool usage from assistant messages
        for (const b of blocks) {
          if (b.type === 'tool_use') {
            toolCounts[b.name] = (toolCounts[b.name] || 0) + 1;
            const inp = b.input || {};
            if (b.name === 'read_file' && inp.path) filesRead.add(inp.path);
            if (b.name === 'write_file' && inp.path) filesWritten.add(inp.path);
            if (b.name === 'edit_file' && inp.path) filesWritten.add(inp.path);
            if (b.name === 'exec' && inp.command) commandsRun.push(inp.command.slice(0, 80));
          }
        }
        const text = typeof msg.content === 'string' ? msg.content
          : blocks.filter(b => b.type === 'text').map(b => b.text).join('');
        if (text.trim()) realTurns.push({ role: 'assistant', content: text.length > 2000 ? text.slice(0, 2000) + '...' : text });
      }
    }

    // ── Pass 2: build the activity summary ──
    const summaryParts = ['[SESSION SUMMARY — your previous work before the user interrupted:]'];
    if (userTopics.length > 0 && !isDesignSession) {
      summaryParts.push(`User requests: ${userTopics.slice(0, 5).join(' | ')}`);
    }
    if (pendingAskUser.length > 0) {
      const pending = pendingAskUser[0];
      const labels = (pending.options || []).map((o, i) => `${i + 1}. ${o.label}`).join(' | ');
      summaryParts.push(`Pending ask_user question at interruption: ${pending.question}${labels ? ` Options: ${labels}` : ''}`);
    }
    if (filesWritten.size > 0) {
      summaryParts.push(`Files modified: ${[...filesWritten].slice(0, 10).join(', ')}`);
    }
    if (filesRead.size > 0) {
      const readOnly = [...filesRead].filter(f => !filesWritten.has(f));
      if (readOnly.length > 0) summaryParts.push(`Files read: ${readOnly.slice(0, 8).join(', ')}`);
    }
    if (commandsRun.length > 0) {
      summaryParts.push(`Commands run (${commandsRun.length}): ${commandsRun.slice(-5).join(' ; ')}`);
    }
    const toolList = Object.entries(toolCounts).sort((a, b) => b[1] - a[1]).map(([t, c]) => `${t}×${c}`).join(', ');
    if (toolList) summaryParts.push(`Tool usage: ${toolList}`);
    if (isDesignSession) {
      summaryParts.push('Use graph_query, inspect_design_asset, inspect_design_board, and selected artifact context to recover durable design context if needed.');
      summaryParts.push('Do not continue cancelled intake, verification, or artboard drafting work unless the next user message asks for it.');
    } else {
      summaryParts.push('Use read_file to check the current state of any files if needed.');
    }

    // ── Pass 3: keep early + recent turns with summary in the gap ──
    const KEEP_EARLY = isDesignSession ? 0 : 4;
    const KEEP_RECENT = isDesignSession ? 0 : 4;
    const early = realTurns.slice(0, KEEP_EARLY);
    const recent = realTurns.length > KEEP_EARLY + KEEP_RECENT
      ? realTurns.slice(-KEEP_RECENT)
      : realTurns.slice(KEEP_EARLY);

    const summary = summaryParts.join('\n');
    let kept;
    if (isDesignSession) {
      kept = [{ role: 'user', content: summary }];
    } else {
      kept = [...early];
      // Insert the activity summary in the gap between early and recent
      if (kept.length > 0 && kept[kept.length - 1].role === 'user') {
        kept.push({ role: 'assistant', content: summary });
      } else if (kept.length > 0) {
        kept.push({ role: 'user', content: summary });
      }
      if (recent.length > 0) kept.push(...recent);
    }

    // Ensure starts with user and alternates
    while (kept.length > 0 && kept[0].role !== 'user') kept.shift();
    const cleaned = [];
    for (const msg of kept) {
      if (cleaned.length > 0 && cleaned[cleaned.length - 1].role === msg.role) continue;
      cleaned.push(msg);
    }

    // Cancellation note. Do not add an assistant ack here: a user stop
    // should not create visible assistant chatter or trigger learning.
    const cancelNote = pendingAskUser.length > 0
      ? '[You were working on a task but the user STOPPED you while an ask_user question was pending. That task is CANCELLED. Await their next message as a new instruction, but if it appears to answer the pending question in the summary, briefly ask whether they want to resume that task from the saved context.]'
      : isDesignSession
        ? '[You were working on a design task but the user STOPPED you. That task is CANCELLED. Await their next message as a new design request. Follow ONLY the new instruction. You can use the design project graph, uploaded assets, and selected artifact context if needed.]'
        : '[You were working on a task but the user STOPPED you. That task is CANCELLED. Await their next message — it is a completely new instruction. Follow ONLY the new instruction. You can reference the session summary above if context is needed, and use read_file to check file state.]';
    cleaned.push({ role: 'user', content: cancelNote });

    // Mark as recently interrupted
    if (!this._recentAborts) this._recentAborts = new Set();
    this._recentAborts.add(sessionKey);
    const abortExpireTimer = setTimeout(() => this._recentAborts?.delete(sessionKey), 30_000);
    abortExpireTimer.unref?.();

    // Non-destructive path: save a compaction checkpoint up to the latest DB row
    // so the LLM sees the trimmed abort context without deleting user-visible
    // messages from `sessions.db` (UI scrollback and conversation_search stay intact).
    let latestRowId = null;
    try {
      const row = this.sessions?.db?.prepare?.(
        'SELECT MAX(id) AS maxId FROM messages WHERE session_key = ?'
      )?.get(sessionKey);
      if (Number.isInteger(row?.maxId) && row.maxId > 0) latestRowId = row.maxId;
    } catch { /* fall back to row ids attached on history */ }
    if (!latestRowId) {
      for (let i = history.length - 1; i >= 0; i--) {
        const rid = messageRowId(history[i]);
        if (Number.isInteger(rid) && rid > 0) {
          latestRowId = rid;
          break;
        }
      }
    }

    if (typeof this.sessions?.saveCompactionCheckpoint === 'function' && Number.isInteger(latestRowId) && latestRowId > 0) {
      const head = cleaned.slice(0, -1);
      const summaryMessage = cleaned[cleaned.length - 1].content;
      const saved = this.sessions.saveCompactionCheckpoint(sessionKey, {
        uptoId: latestRowId,
        head,
        summaryMessage,
        summary,
        dropped: history.length,
      });
      if (saved) {
        if (!this._compactionSummaries) this._compactionSummaries = new Map();
        this._compactionSummaries.set(sessionKey, summary);
        this.log.info(`[abort-clean] Session ${sessionKey} checkpointed at row ${latestRowId} (${history.length} → ${cleaned.length} model messages; raw history preserved; summary: ${filesWritten.size} files modified, ${Object.values(toolCounts).reduce((a, b) => a + b, 0)} tool calls)`);
        return;
      }
    }

    // Fallback for mock/in-memory session stores without saveCompactionCheckpoint
    if (typeof this.sessions?.setMessages === 'function') {
      this.sessions.setMessages(sessionKey, cleaned);
      this.log.info(`[abort-clean] Session ${sessionKey} trimmed ${history.length} → ${cleaned.length} messages (summary: ${filesWritten.size} files modified, ${Object.values(toolCounts).reduce((a, b) => a + b, 0)} tool calls)`);
    }
  }

  /**
   * Ensure messages properly alternate between user and assistant.
   * The Anthropic API requires strict alternation.
   */
  _sanitizeMessages(messages) {
    if (!messages || messages.length === 0) return [];

    const sanitized = [];
    let lastRole = null;

    for (const msg of messages) {
      if (!msg.content || (typeof msg.content === 'string' && !msg.content.trim())) continue;

      if (msg.role === lastRole) {
        const last = sanitized[sanitized.length - 1];
        const lastIsStr = typeof last.content === 'string';
        const msgIsStr = typeof msg.content === 'string';

        if (lastIsStr && msgIsStr) {
          last.content += '\n' + msg.content;
        } else if (Array.isArray(last.content) && msgIsStr) {
          last.content.push({ type: 'text', text: msg.content });
        } else if (lastIsStr && Array.isArray(msg.content)) {
          last.content = [{ type: 'text', text: last.content }, ...msg.content];
        } else if (Array.isArray(last.content) && Array.isArray(msg.content)) {
          last.content.push(...msg.content);
        }
        continue;
      }

      sanitized.push({ ...msg });
      lastRole = msg.role;
    }

    // Ensure first message is from user
    if (sanitized.length > 0 && sanitized[0].role !== 'user') {
      sanitized.unshift({ role: 'user', content: '[conversation continued]' });
    }

    // Older sessions stored large tool inputs as { _summary } placeholders.
    // Those calls are dropped together with their results, without leaving a
    // note in the assistant's voice: models imitated such notes and "wrote a
    // file" by printing the note. Notes left by that behaviour go too.
    const isLegacyNote = block => block?.type === 'text' && LEGACY_OMITTED_NOTE_RE.test(block.text || '');
    const hasSubstance = content => Array.isArray(content)
      ? content.some(block => (block?.type === 'text' && String(block.text || '').trim()) || block?.type === 'tool_use')
      : !!String(content || '').trim();
    for (let i = 0; i < sanitized.length; i++) {
      const msg = sanitized[i];
      if (msg.role !== 'assistant') continue;
      if (typeof msg.content === 'string') {
        if (!LEGACY_OMITTED_NOTE_RE.test(msg.content)) continue;
        sanitized[i] = { ...msg, content: '' };
      } else if (Array.isArray(msg.content)) {
        const compactedIds = new Set(msg.content.filter(block =>
          block?.type === 'tool_use' &&
          block.input &&
          typeof block.input === 'object' &&
          !Array.isArray(block.input) &&
          (Object.prototype.hasOwnProperty.call(block.input, '_summary') ||
            Object.prototype.hasOwnProperty.call(block.input, '_inputOmitted'))
        ).map(block => block.id).filter(Boolean));
        if (compactedIds.size === 0 && !msg.content.some(isLegacyNote)) continue;
        sanitized[i] = {
          ...msg,
          content: msg.content.filter(block => !(block?.type === 'tool_use' && compactedIds.has(block.id)) && !isLegacyNote(block)),
        };
        const next = sanitized[i + 1];
        if (compactedIds.size && next?.role === 'user' && Array.isArray(next.content)) {
          sanitized[i + 1] = { ...next, content: next.content.filter(block => !(block?.type === 'tool_result' && compactedIds.has(block.tool_use_id))) };
        }
      } else continue;

      if (hasSubstance(sanitized[i].content)) continue;
      const next = sanitized[i + 1];
      if (next?.role === 'user' && !hasSubstance(next.content) && !(Array.isArray(next.content) && next.content.length)) {
        // Call and result both gone: remove the pair, alternation is kept.
        sanitized.splice(i, 2);
        i -= 1;
      } else if (!next) {
        sanitized.splice(i, 1);
        i -= 1;
      } else {
        sanitized[i] = { ...sanitized[i], content: '(an earlier step is not kept in history)' };
      }
    }
    if (sanitized.length > 0 && sanitized[0].role !== 'user') {
      sanitized.unshift({ role: 'user', content: '[conversation continued]' });
    }

    // Strip orphaned tool_result blocks — user messages containing tool_results
    // whose tool_use_ids don't appear in the preceding assistant message
    for (let i = 0; i < sanitized.length; i++) {
      const msg = sanitized[i];
      if (msg.role !== 'user' || !Array.isArray(msg.content)) continue;

      const hasToolResults = msg.content.some(b => b.type === 'tool_result');
      if (!hasToolResults) continue;

      // Collect tool_use_ids from the preceding assistant message
      const prev = i > 0 ? sanitized[i - 1] : null;
      const validIds = new Set();
      if (prev && prev.role === 'assistant' && Array.isArray(prev.content)) {
        for (const b of prev.content) {
          if (b.type === 'tool_use' && b.id) validIds.add(b.id);
        }
      }

      if (validIds.size === 0) {
        sanitized[i] = { role: 'user', content: '[context compaction artifact — earlier tool results were removed. This is not a user message. Do not respond to or act on this.]' };
        continue;
      }

      // Filter out orphaned tool_results
      const filtered = msg.content.filter(b =>
        b.type !== 'tool_result' || validIds.has(b.tool_use_id)
      );
      if (filtered.length === 0) {
        sanitized[i] = { role: 'user', content: '[context compaction artifact — earlier tool results were removed. This is not a user message. Do not respond to or act on this.]' };
      } else if (filtered.length < msg.content.length) {
        sanitized[i] = { ...msg, content: filtered };
      }
    }

    // Also strip assistant messages with tool_use blocks that have no matching
    // tool_result in the following user message (orphaned tool_use at end)
    for (let i = 0; i < sanitized.length; i++) {
      const msg = sanitized[i];
      if (msg.role !== 'assistant' || !Array.isArray(msg.content)) continue;

      const toolUseBlocks = msg.content.filter(b => b.type === 'tool_use');
      if (toolUseBlocks.length === 0) continue;

      const next = i + 1 < sanitized.length ? sanitized[i + 1] : null;
      const answeredIds = new Set();
      if (next && next.role === 'user' && Array.isArray(next.content)) {
        for (const b of next.content) {
          if (b.type === 'tool_result' && b.tool_use_id) answeredIds.add(b.tool_use_id);
        }
      }

      // Strip individual unanswered tool_use blocks (not just when ALL are orphaned)
      const unanswered = toolUseBlocks.filter(b => !answeredIds.has(b.id));
      if (unanswered.length > 0) {
        const unansweredIds = new Set(unanswered.map(b => b.id));
        const cleaned = msg.content.filter(b => b.type !== 'tool_use' || !unansweredIds.has(b.id));
        if (cleaned.length > 0 && cleaned.some(b => b.type !== 'text' || b.text?.trim())) {
          sanitized[i] = { ...msg, content: cleaned };
        } else {
          const textOnly = cleaned.filter(b => b.type === 'text');
          sanitized[i] = textOnly.length > 0
            ? { ...msg, content: textOnly }
            : { role: 'assistant', content: '[tool calls trimmed from context]' };
        }
      }
    }

    // Remove compaction artifacts from the tail — if the last user message is
    // purely a compaction placeholder, the model will hallucinate a response.
    // Merge artifact into an adjacent user message or drop it entirely.
    const ARTIFACT_TAG = 'context compaction artifact';
    const isArtifact = (m) => typeof m.content === 'string' && m.content.includes(ARTIFACT_TAG);
    while (sanitized.length > 0 && isArtifact(sanitized[sanitized.length - 1])) {
      sanitized.pop();
    }
    // Also strip mid-conversation artifacts that ended up as standalone messages
    // by merging them into the preceding user message (preserves alternation)
    for (let i = sanitized.length - 1; i >= 1; i--) {
      if (isArtifact(sanitized[i]) && sanitized[i - 1]?.role === 'user') {
        sanitized.splice(i, 1);
      }
    }

    return sanitized;
  }

  _sanitizeScopedToolHistory(messages, allowedTools) {
    if (!Array.isArray(allowedTools) || allowedTools.length === 0) return messages || [];
    const allowed = new Set(allowedTools.map(name => String(name || '').trim()).filter(Boolean));
    if (!allowed.size) return messages || [];

    const strippedToolUseIds = new Set();
    const cleanedMessages = [];
    const extractRawToolNames = (text = '') => {
      const source = String(text || '');
      if (!/(<\s*tool_call\b|<\s*tool_calls\b|<\s*tool_invoke\b|<\s*invoke\b|<｜｜DSML｜｜(?:tool_calls|invoke)\b|"tool_calls"\s*:|"name"\s*:)/i.test(source)) {
        return [];
      }
      const names = new Set();
      const patterns = [
        /\bname\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/gi,
        /"name"\s*:\s*"([^"]+)"/gi,
      ];
      for (const pattern of patterns) {
        let match;
        while ((match = pattern.exec(source))) {
          const name = String(match[1] || match[2] || match[3] || '').trim();
          if (name) names.add(name);
        }
      }
      return [...names];
    };
    const rawToolMarkupMentionsDisallowed = (text = '') => {
      const names = extractRawToolNames(text);
      return names.some(name => !allowed.has(name));
    };

    const isMeaningfulTextBlock = (block) => block?.type === 'text' && String(block.text || '').trim();
    const normalizeContent = (content) => {
      if (!Array.isArray(content)) return content;
      if (content.length === 1 && isMeaningfulTextBlock(content[0])) return content[0].text;
      return content;
    };

    for (const msg of messages || []) {
      if (!Array.isArray(msg?.content)) {
        if (msg?.role === 'assistant' && typeof msg.content === 'string' && rawToolMarkupMentionsDisallowed(msg.content)) {
          cleanedMessages.push({
            ...msg,
            content: '[Omitted malformed prior tool-call markup for unavailable scoped tools.]',
          });
          continue;
        }
        cleanedMessages.push(msg);
        continue;
      }

      if (msg.role === 'assistant') {
        const nextContent = [];
        for (const block of msg.content) {
          if (block?.type === 'tool_use' && !allowed.has(block.name)) {
            if (block.id) strippedToolUseIds.add(block.id);
            continue;
          }
          if (block?.type === 'text' && rawToolMarkupMentionsDisallowed(block.text)) {
            continue;
          }
          nextContent.push(block);
        }
        if (nextContent.length === 0) continue;
        cleanedMessages.push({ ...msg, content: normalizeContent(nextContent) });
        continue;
      }

      if (msg.role === 'user') {
        const nextContent = msg.content.filter(block => {
          if (block?.type !== 'tool_result') return true;
          return !strippedToolUseIds.has(block.tool_use_id);
        });
        if (nextContent.length === 0) continue;
        cleanedMessages.push({ ...msg, content: normalizeContent(nextContent) });
        continue;
      }

      cleanedMessages.push(msg);
    }

    return cleanedMessages;
  }

  _isDesignScopedTurn(opts = {}) {
    return opts?.memoryEnvelope?.mode === 'design-project-session' || !!opts?.designContext?.projectSlug;
  }

  _scopedToolTurnLimitReached(toolName, toolLog = [], opts = {}, input = {}) {
    return !!this._scopedToolTurnLimitRule(toolName, toolLog, opts, input);
  }

  _normalizeDesignSlotId(value = '') {
    let raw = value;
    if (raw && typeof raw === 'object') raw = raw.slotId || raw.id || raw.label || raw.name || '';
    const text = String(raw || '').trim();
    if (!text) return '';
    const match = text.match(/\b[A-Z]{1,3}\d{1,2}\b/i);
    return String(match ? match[0] : text).trim().toUpperCase();
  }

  _designSlotIdsFromValue(value) {
    if (value == null) return [];
    if (Array.isArray(value)) {
      return Array.from(new Set(value.flatMap(item => this._designSlotIdsFromValue(item))));
    }
    if (value && typeof value === 'object') {
      const direct = this._normalizeDesignSlotId(value);
      return direct ? [direct] : [];
    }
    const text = String(value || '').trim();
    if (!text) return [];
    if (/^\s*[\[{]/.test(text)) {
      try {
        return this._designSlotIdsFromValue(JSON.parse(text));
      } catch {}
    }
    const matches = text.match(/\b[A-Z]{1,3}\d{1,2}\b/gi);
    if (matches?.length) {
      return Array.from(new Set(matches.map(item => this._normalizeDesignSlotId(item)).filter(Boolean)));
    }
    return text.split(',').map(item => this._normalizeDesignSlotId(item)).filter(Boolean);
  }

  _designRepairSlotIdsFromInput(input = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return [];
    return Array.from(new Set([
      ...this._designSlotIdsFromValue(input.repairSlots),
      ...this._designSlotIdsFromValue(input.repairSlotIds),
      ...this._designSlotIdsFromValue(input.affectedSlotIds),
      ...this._designSlotIdsFromValue(input.affectedSlots),
      ...this._designSlotIdsFromValue(input.repairArtboards),
      ...this._designSlotIdsFromValue(input.repairArtboardIds),
      ...this._designSlotIdsFromValue(input.affectedArtboardIds),
      ...this._designSlotIdsFromValue(input.affectedArtboards),
    ].filter(Boolean)));
  }

  _designSlotIdsFromOutcome(outcome = {}) {
    if (!outcome || typeof outcome !== 'object') return [];
    return Array.from(new Set([
      ...this._designSlotIdsFromValue(outcome.slotIds),
      ...this._designSlotIdsFromValue(outcome.failedSlotIds),
      ...this._designSlotIdsFromValue(outcome.artboardIds),
      ...this._designSlotIdsFromValue(outcome.failedArtboardIds),
      ...this._designSlotIdsFromValue(outcome.affectedSlots),
      ...this._designSlotIdsFromValue(outcome.repairSlots),
      ...this._designSlotIdsFromValue(outcome.affectedArtboards),
      ...this._designSlotIdsFromValue(outcome.repairArtboards),
      ...this._designSlotIdsFromValue(Array.isArray(outcome.slots) ? outcome.slots.map(slot => slot?.id || slot?.slotId || slot?.label) : []),
      ...this._designSlotIdsFromValue(Array.isArray(outcome.artboards) ? outcome.artboards.map(artboard => artboard?.id || artboard?.artboardId || artboard?.slotId || artboard?.label) : []),
    ].filter(Boolean)));
  }

  _designKnownSlotCount(outcome = {}) {
    if (!outcome || typeof outcome !== 'object') return 0;
    const ids = this._designSlotIdsFromOutcome(outcome);
    const counts = [
      Number(outcome.requested || 0),
      Number(outcome.completed || 0) + Number(outcome.failed || 0),
      ids.length,
    ].filter(value => Number.isFinite(value) && value > 0);
    return counts.length ? Math.max(...counts) : 0;
  }

  _designToolOutcome(toolName, input = {}, result = null) {
    const name = String(toolName || '');
    if (!['draft_design_board', 'verify_design_board'].includes(name)) return null;
    const obj = result && typeof result === 'object' && !Array.isArray(result) ? result : {};
    if (name === 'draft_design_board') {
      const live = obj.liveArtifact && typeof obj.liveArtifact === 'object' ? obj.liveArtifact : null;
      const slotIds = Array.from(new Set([
        ...this._designSlotIdsFromValue(Array.isArray(obj.artboards) ? obj.artboards.map(artboard => artboard?.id || artboard?.artboardId || artboard?.slotId || artboard?.label) : []),
        ...this._designSlotIdsFromValue(Array.isArray(obj.slots) ? obj.slots.map(slot => slot?.id || slot?.slotId || slot?.label) : []),
        ...this._designSlotIdsFromValue(obj.failedArtboardIds),
        ...this._designSlotIdsFromValue(obj.failedSlotIds),
      ].filter(Boolean)));
      return {
        ok: obj.ok === true,
        status: String(obj.status || '').trim(),
        requested: Number(obj.requested || 0),
        completed: Number(obj.completed || 0),
        failed: Number(obj.failed || 0),
        failedSlotIds: Array.isArray(obj.failedArtboardIds) ? obj.failedArtboardIds.map(String) : (Array.isArray(obj.failedSlotIds) ? obj.failedSlotIds.map(String) : []),
        failedArtboardIds: Array.isArray(obj.failedArtboardIds) ? obj.failedArtboardIds.map(String) : (Array.isArray(obj.failedSlotIds) ? obj.failedSlotIds.map(String) : []),
        slotIds,
        retryRecommended: obj.retryRecommended === true,
        createNewArtifact: input?.createNewArtifact === true,
        artifactId: String(input?.artifactId || input?.targetArtifactId || input?.currentArtifactId || '').trim() || null,
        canvasTitle: String(input?.canvasTitle || input?.title || '').trim().slice(0, 160),
        layoutMode: String(input?.layoutMode || '').trim(),
        liveArtifact: live ? {
          artifactId: String(live.artifactId || '').trim() || null,
          versionId: String(live.versionId || '').trim() || null,
          status: String(live.status || '').trim(),
          title: String(live.title || '').trim().slice(0, 160),
        } : null,
      };
    }
    return {
      verified: obj.verified === true,
      needsRevision: obj.needsRevision === true,
      artifactId: String(obj.artifactId || input?.artifactId || '').trim() || null,
      versionId: String(obj.versionId || input?.versionId || '').trim() || null,
      affectedSlots: Array.isArray(obj.affectedArtboards) ? obj.affectedArtboards.map(String) : (Array.isArray(obj.affectedSlots) ? obj.affectedSlots.map(String) : []),
      affectedArtboards: Array.isArray(obj.affectedArtboards) ? obj.affectedArtboards.map(String) : (Array.isArray(obj.affectedSlots) ? obj.affectedSlots.map(String) : []),
      repairSlots: Array.isArray(obj.repairArtboards) ? obj.repairArtboards : (Array.isArray(obj.repairSlots) ? obj.repairSlots : []),
      repairArtboards: Array.isArray(obj.repairArtboards) ? obj.repairArtboards : (Array.isArray(obj.repairSlots) ? obj.repairSlots : []),
    };
  }

  _scopedToolTurnLimitRule(toolName, toolLog = [], opts = {}, input = {}) {
    if (!this._isDesignScopedTurn(opts)) return false;
    const designContext = opts.designContext || {};
    const entries = Array.isArray(toolLog) ? toolLog.filter(entry => entry?.tool && !entry.pending) : [];

    if (!['slot-drafter', 'artboard-drafter'].includes(designContext.workerRole)) {
      if (toolName === 'draft_design_board') {
        const current = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
        const currentRepairSlotIds = this._designRepairSlotIdsFromInput(current);
        const currentArtifactId = String(current.artifactId || current.targetArtifactId || current.currentArtifactId || '').trim();
        const latestDraft = [...entries].reverse().find(entry => {
          if (entry.tool !== 'draft_design_board') return false;
          const outcome = entry?.designOutcome || {};
          const liveArtifactId = outcome.liveArtifact?.artifactId || outcome.artifactId || '';
          return !currentArtifactId || !liveArtifactId || String(liveArtifactId) === currentArtifactId;
        });
        const latestDraftOutcome = latestDraft?.designOutcome || {};
        const knownSlotCount = this._designKnownSlotCount(latestDraftOutcome);
        const targetsWholeBoard = currentRepairSlotIds.length > 0
          && knownSlotCount > 1
          && currentRepairSlotIds.length >= knownSlotCount;
        const latestVerifyForArtifact = [...entries].reverse().find(entry => {
          if (entry.tool !== 'verify_design_board') return false;
          const outcome = entry?.designOutcome || {};
          return !currentArtifactId || !outcome.artifactId || String(outcome.artifactId) === currentArtifactId;
        });
        const latestVerifyOutcome = latestVerifyForArtifact?.designOutcome || {};
        const verifySlotIds = this._designSlotIdsFromOutcome(latestVerifyOutcome);
        const verifierExplicitlyTargetsWholeBoard = latestVerifyOutcome.needsRevision === true
          && knownSlotCount > 1
          && verifySlotIds.length >= knownSlotCount
          && currentRepairSlotIds.every(id => verifySlotIds.includes(id));
        const previousAttemptAllFailed = Number(latestDraftOutcome.requested || 0) > 0
          && Number(latestDraftOutcome.completed || 0) === 0
          && Number(latestDraftOutcome.failed || 0) >= Number(latestDraftOutcome.requested || 0);
        const previousAttemptPartialFailed = Number(latestDraftOutcome.requested || 0) > 1
          && Number(latestDraftOutcome.failed || 0) > 0
          && Number(latestDraftOutcome.failed || 0) < Number(latestDraftOutcome.requested || 0);
        const repairSlotCount = targetsWholeBoard && !verifierExplicitlyTargetsWholeBoard
          ? 0
          : currentRepairSlotIds.length;
        const broadDraftAttempts = entries.filter(entry => {
          if (entry.tool !== 'draft_design_board') return false;
          let entryInput = {};
          if (entry.input && typeof entry.input === 'object') entryInput = entry.input;
          else if (typeof entry.input === 'string' && entry.input.trim().startsWith('{')) {
            try { entryInput = JSON.parse(entry.input); } catch { entryInput = {}; }
          }
          const entryRepairSlotIds = this._designRepairSlotIdsFromInput(entryInput);
          const entryOutcome = entry?.designOutcome || {};
          const entryKnownSlotCount = this._designKnownSlotCount(entryOutcome);
          const entryTargetsWholeBoard = entryRepairSlotIds.length > 0
            && entryKnownSlotCount > 1
            && entryRepairSlotIds.length >= entryKnownSlotCount;
          const entryRepairSlotCount = entryTargetsWholeBoard ? 0 : entryRepairSlotIds.length;
          const inputText = typeof entry.input === 'string' ? entry.input : '';
          const textLooksTargeted = /"(?:repairArtboards|repairArtboardIds|affectedArtboardIds|repairSlots|repairSlotIds|affectedSlotIds)"\s*:\s*\[/.test(inputText);
          return entryRepairSlotCount === 0 && (!textLooksTargeted || entryTargetsWholeBoard);
        }).length;
        if (targetsWholeBoard && !verifierExplicitlyTargetsWholeBoard && !previousAttemptAllFailed) {
          return {
            limit: Math.max(1, knownSlotCount),
            scope: 'design-turn-draft',
            reason: 'design_full_board_repair_not_targeted',
            critical: true,
            error: [
              `The draft_design_board repair names ${currentRepairSlotIds.length} artboard(s), which covers the whole known board.`,
              'That is broad regeneration, not a targeted repair.',
              'Repair only the verifier/failedArtboardIds strict subset, or stop and deliver/report the current artifact.',
            ].join(' '),
            note: 'All-artboard affectedArtboardIds/repairArtboardIds are allowed only when verify_design_board explicitly reports every artboard as affected.',
          };
        }
        if (repairSlotCount === 0 && previousAttemptPartialFailed) {
          const failedIds = this._designSlotIdsFromValue(latestDraftOutcome.failedArtboardIds || latestDraftOutcome.failedSlotIds);
          return {
            limit: 1,
            scope: 'design-turn-draft',
            reason: 'design_partial_draft_retry_not_targeted',
            critical: true,
            error: [
              'The previous draft_design_board attempt produced a partial/failed board.',
              failedIds.length ? `Retry only failedArtboardIds ${failedIds.join(', ')}.` : 'Retry only explicit failedArtboardIds.',
              'Do not restart or regenerate unaffected artboards in the same user request.',
            ].join(' '),
            note: 'Pass affectedArtboardIds/repairArtboardIds for the failed subset, or stop and deliver/report the current artifact.',
          };
        }
        if (repairSlotCount === 0 && broadDraftAttempts >= 2) {
          return {
            limit: 2,
            scope: 'design-turn-draft',
            reason: 'design_broad_draft_retry_limit',
            critical: true,
            error: [
              'Broad draft_design_board has already been attempted twice for this user request.',
              'Do not restart the whole board again.',
              'Finalize the usable partial artifact, or retry only explicit failedArtboardIds/repairArtboards if available.',
            ].join(' '),
            note: 'Use affectedArtboardIds/repairArtboardIds for a targeted repair. If no targeted artboards are available, stop and report the partial result/blocker.',
          };
        }
        const completedDraft = [...entries].reverse().find(entry => {
          const outcome = entry?.designOutcome || {};
          return entry.tool === 'draft_design_board'
            && entry.succeeded !== false
            && outcome.ok === true
            && Number(outcome.requested || 0) > 0
            && Number(outcome.completed || 0) >= Number(outcome.requested || 0)
            && Number(outcome.failed || 0) === 0
            && outcome.liveArtifact?.versionId;
        });
        if (completedDraft) {
          const hasConcreteInput = Object.keys(current).length > 0;
          const live = completedDraft.designOutcome.liveArtifact || {};
          const latestVerify = [...entries].reverse().find(entry => (
            entry.tool === 'verify_design_board'
            && (!live.artifactId || entry.designOutcome?.artifactId === live.artifactId)
          ));
          if (!hasConcreteInput && latestVerify?.designOutcome?.needsRevision === true) return null;
          if (repairSlotCount > 0 && latestVerify?.designOutcome?.needsRevision === true) return null;
          const duplicateBlocks = entries.filter(entry => entry.reason === 'design_duplicate_completed_draft').length;
          return {
            limit: 1,
            scope: 'design-turn-draft',
            reason: 'design_duplicate_completed_draft',
            critical: duplicateBlocks >= 1,
            error: [
              'A complete draft_design_board result already exists for this user request.',
              live.versionId ? `Use liveArtifact.versionId ${live.versionId}.` : '',
              'Do not redraft the same broad canvas. Verify the existing live artifact or deliver it.',
            ].filter(Boolean).join(' '),
            note: 'Only call draft_design_board again in this turn for explicit repairArtboards after verify_design_board returns needsRevision:true.',
          };
        }
      }
      return null;
    }

    const totalLimitRaw = Number(designContext.workerMaxToolCalls ?? opts.workerMaxToolCalls);
    const totalLimit = Number.isFinite(totalLimitRaw)
      ? Math.max(0, Math.min(20, Math.round(totalLimitRaw)))
      : 3;
    if (entries.length >= totalLimit) {
      return {
        limit: totalLimit,
        scope: 'artboard-worker-total',
        error: `Artboard worker reached its ${totalLimit}-tool budget.`,
        note: 'Return the assigned artboard JSON now using the context already available. Do not inspect more assets or toolkit cards.',
      };
    }

    const perToolLimits = {
      inspect_design_asset: 1,
      inspect_design_toolkit: 2,
      generate_design_image: 1,
      trace_design_image: 1,
    };
    const perToolLimit = perToolLimits[toolName];
    if (perToolLimit == null) return null;
    const used = entries.filter(entry => entry.tool === toolName).length;
    if (used >= perToolLimit) {
      return {
        limit: perToolLimit,
        scope: 'artboard-worker-tool',
        error: `${toolName} reached its artboard-worker limit of ${perToolLimit}.`,
        note: 'Do not repeat the same inspection. Use the previous tool result and return the assigned artboard JSON.',
      };
    }
    return null;
  }

  _applyScopedToolTurnLimits(toolDefinitions, toolLog = [], opts = {}) {
    if (!Array.isArray(toolDefinitions) || !this._isDesignScopedTurn(opts)) return toolDefinitions;
    return toolDefinitions.filter(def => !this._scopedToolTurnLimitReached(def?.name, toolLog, opts));
  }

  _estimateTokens(text) {
    if (!text) return 0;
    return Math.ceil(text.length / 3.5);
  }

  /**
   * Smart compaction: summarize messages being dropped instead of just losing them.
   * 1. Pre-compaction flush: extract knowledge from messages about to be dropped
   * 2. Summarize the dropped messages using the cheap learner model
   * 3. Inject the summary as a compact context message
   * Falls back to plain trimming if summarization fails.
   */
  // Detect messages that contribute nothing to a session summary. Used
  // to filter the compaction drop-set so the summarizer doesn't burn
  // tokens narrating "the assistant said [Acknowledged.]" or "user
  // returned [Old tool output cleared to save context space]". The
  // fundamental check: would removing this message lose any meaningful
  // signal about what happened in the session? If no, drop it silently.
  //
  // What counts as useless:
  //   - empty content (string or array)
  //   - bland alternation acks ("[Acknowledged.]")
  //   - assistant text turns that are too short to carry intent (<5 chars)
  //   - user tool_result arrays where every block has been pre-pruned to
  //     "[Old tool output cleared ...]" — the actual content already
  //     vanished in Phase 1, only the placeholder remains
  //   - text-only messages whose payload is just a system-style stub
  //     ("[Old tool output cleared to save context space]" can also
  //     appear as a top-level string when serialized weirdly)
  //
  // What is NEVER useless:
  //   - any message with a tool_use block (the call itself is signal —
  //     "the agent called search_symbols for X" matters even if its
  //     result was later cleared)
  //   - any text containing a workflow marker (RESEARCH_DONE:, PLAN_READY,
  //     NO_INTERVIEW_NEEDED:, NO_FOLLOWUP_QUESTIONS:, QUESTIONS:) — those
  //     anchor the multi-turn flow
  _isMessageUseless(msg) {
    if (!msg) return true;
    const c = msg.content;
    if (c == null) return true;
    if (typeof c === 'string') {
      const t = c.trim();
      if (t === '') return true;
      // Workflow markers are never useless even when the message is short
      if (this._hasWorkflowMarker(t)) return false;
      if (t === '[Acknowledged.]') return true;
      if (t.length < 5) return true;
      if (t.startsWith('[Old tool output cleared')) return true;
      return false;
    }
    if (!Array.isArray(c) || c.length === 0) return true;
    // Tool_use blocks always carry signal — keep the message.
    if (c.some(b => b.type === 'tool_use')) return false;
    // All blocks must be useless for the message to be useless.
    return c.every(b => {
      if (b.type === 'tool_result') {
        const tc = typeof b.content === 'string' ? b.content : '';
        if (!tc || tc.startsWith('[Old tool output cleared') || tc.length < 5) return true;
        if (this._hasWorkflowMarker(tc)) return false;
        return false;
      }
      if (b.type === 'text') {
        const tx = (b.text || '').trim();
        if (!tx) return true;
        if (this._hasWorkflowMarker(tx)) return false;
        if (tx === '[Acknowledged.]') return true;
        if (tx.length < 5) return true;
        return false;
      }
      // Unknown block type — preserve to be safe.
      return false;
    });
  }

  _hasWorkflowMarker(text) {
    if (!text || typeof text !== 'string') return false;
    return /\b(RESEARCH_DONE:|PLAN_READY|NO_INTERVIEW_NEEDED:|NO_FOLLOWUP_QUESTIONS:|QUESTIONS:|\[BUILD_PLAN\]|\[REVIEW\]|\[RESEARCH\])/.test(text);
  }

  /**
   * The follow-up guard only makes sense where the model can act on the
   * nudge: an ordinary session with tools. Sub-agents, plan mode, scoped app
   * workers and tool-less turns are left alone.
   */
  _followupGuardApplies(sessionKey, opts = {}) {
    if (this.config.followupGuard === false) return false;
    if (harness.isLean(this.config)) return false;
    if (opts.noTools === true || this._runtimeToolNames(opts).length === 0) return false;
    const key = String(sessionKey || '');
    if (key.startsWith('subagent:') || key.startsWith('design-worker:')) return false;
    if (this._isCliPlanMode(opts)) return false;
    if (Array.isArray(opts.allowedTools)) return false;
    if (this._shouldDeferWorkflowText(sessionKey, opts)) return false;
    return true;
  }

  _isCliPlanMode(opts = {}) {
    return opts.platform === 'cli' && opts.projectContext?.mode === 'plan';
  }

  _planModePhase(opts = {}) {
    const content = typeof opts.content === 'string' ? opts.content : '';
    if (/^\s*\[BUILD_PLAN\]/.test(content)) return 'build';
    if (/^\s*\[RESEARCH\]/.test(content)) return 'research';
    if (/^\s*\[REVIEW\]/.test(content)) return 'post_research_router';
    return 'interview_router';
  }

  _planModeExpectedMarkers(opts = {}) {
    switch (this._planModePhase(opts)) {
      case 'build':
        return {
          phase: 'build',
          markers: [/^\s*PLAN_READY\s*$/m],
          instruction: 'This is the BUILDING turn. Produce the final plan and end with PLAN_READY on its own line. Do not redo research.',
        };
      case 'research':
        return {
          phase: 'research',
          markers: [/\bRESEARCH_DONE:/, /\bQUESTIONS:/],
          instruction: 'This is the RESEARCH turn. Continue from the tool results and emit RESEARCH_DONE: as the final block, or emit QUESTIONS: only if a blocker preference is needed. Do not emit PLAN_READY in this turn.',
        };
      case 'post_research_router':
        return {
          phase: 'post_research_router',
          markers: [/\bNO_FOLLOWUP_QUESTIONS:/, /\bQUESTIONS:/],
          instruction: 'This is the post-research router turn. Emit only NO_FOLLOWUP_QUESTIONS: or QUESTIONS:. Do not write the final plan.',
        };
      default:
        return {
          phase: 'interview_router',
          markers: [/\bNO_INTERVIEW_NEEDED:/, /\bQUESTIONS:/],
          instruction: 'This is the first plan-mode router turn. Emit only NO_INTERVIEW_NEEDED: or QUESTIONS:. Do not perform the implementation.',
        };
    }
  }

  _planModeRepairAlreadyRequested(messages = []) {
    return messages.some(msg => {
      if (msg?.role !== 'user') return false;
      const content = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content || '');
      return content.includes('[SYSTEM: Plan Mode output repair]');
    });
  }

  _planModeEndTurnRepair({ responseText = '', opts = {}, messages = [] } = {}) {
    if (!this._isCliPlanMode(opts)) return null;
    if (this._planModeRepairAlreadyRequested(messages)) return null;
    const expected = this._planModeExpectedMarkers(opts);
    const text = String(responseText || '');
    if (expected.markers.some(re => re.test(text))) return null;
    return {
      phase: expected.phase,
      prompt: [
        '[SYSTEM: Plan Mode output repair]',
        'Your previous response did not follow the active Persona Code plan-mode marker protocol, so it was not accepted.',
        expected.instruction,
        'Do not greet, restart the conversation, or answer an older message. Use the current request and the tool results already above.',
        'Plan mode remains read-only: do not call mutating tools or run implementation commands.',
      ].join('\n'),
    };
  }

  _anchorPlanModeToolResults(toolResults = [], opts = {}) {
    if (!this._isCliPlanMode(opts) || !Array.isArray(toolResults) || toolResults.length === 0) return;
    const expected = this._planModeExpectedMarkers(opts);
    const last = toolResults[toolResults.length - 1];
    if (!last || typeof last.content !== 'string') return;
    last.content += [
      '',
      '',
      '--- PLAN MODE CONTINUATION ANCHOR ---',
      expected.instruction,
      'You are continuing the current Persona Code plan-mode turn. Do not answer an earlier greeting or restart the conversation. Use the tool results above as the newest context.',
      '--- END PLAN MODE CONTINUATION ANCHOR ---',
    ].join('\n');
  }

  async _compactHistory(sessionKey, messages, targetTokens, onStatus, contextMeter = {}) {
    if (messages.length <= 6) return this._trimMessagesToTokenBudget(messages, targetTokens);

    const boundedPercent = (used, limit) => {
      if (!Number.isFinite(used) || !Number.isFinite(limit) || limit <= 0) return null;
      return Math.max(0, Math.min(100, Math.round((used / limit) * 100)));
    };
    const contextMetric = (messageTokens) => {
      const systemTokenCount = Number(contextMeter.systemTokens) > 0 ? Number(contextMeter.systemTokens) : 0;
      const usedTokens = systemTokenCount + Math.max(0, Number(messageTokens) || 0);
      const fallbackLimit = Math.max(
        usedTokens,
        systemTokenCount + Math.max(0, Number(targetTokens) || 0),
      );
      const limitTokens = Number(contextMeter.limitTokens) > 0 ? Number(contextMeter.limitTokens) : fallbackLimit;
      const usedPercent = boundedPercent(usedTokens, limitTokens);
      const remainingPercent = usedPercent == null ? null : Math.max(0, 100 - usedPercent);
      return { usedTokens, limitTokens, usedPercent, remainingPercent };
    };
    const statusFields = (metric) => {
      const systemTokenCount = Number(contextMeter.systemTokens) > 0 ? Number(contextMeter.systemTokens) : 0;
      const fields = {
        reason: contextMeter.reason || null,
        targetTokens: Number.isFinite(Number(targetTokens)) ? Math.max(0, Math.round(systemTokenCount + Number(targetTokens))) : 0,
        limitTokens: Math.round(metric.limitTokens),
        usedPercent: metric.usedPercent,
        remainingPercent: metric.remainingPercent,
      };
      return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== null && value !== undefined));
    };
    const beforeMessageTokens = Number(contextMeter.beforeMessageTokens) > 0
      ? Number(contextMeter.beforeMessageTokens)
      : this._estimateMessageTokens(messages);
    const beforeMetric = contextMetric(beforeMessageTokens);

    const _msgHasToolUse = (m) => m.role === 'assistant' && Array.isArray(m.content) && m.content.some(b => b.type === 'tool_use');
    const _msgHasToolResult = (m) => m.role === 'user' && Array.isArray(m.content) && m.content.some(b => b.type === 'tool_result');
    const _tokOf = (m) => this._estimateTokens(this._messageTokenText(m));

    // ── Phase 1: Cheap tool output pruning (no LLM call) ──
    // Replace verbose tool results outside the protected tail with placeholders.
    // This saves tokens for both the summarizer AND the final context.
    const PRUNE_THRESHOLD = 200;
    const tailProtectCount = Math.max(4, Math.min(20, messages.length - 2));
    const pruneBeforeIdx = messages.length - tailProtectCount;
    let prunedTokens = 0;

    for (let i = 0; i < pruneBeforeIdx; i++) {
      const msg = messages[i];
      if (msg.role !== 'user' || !Array.isArray(msg.content)) continue;
      for (let j = 0; j < msg.content.length; j++) {
        const block = msg.content[j];
        if (block.type !== 'tool_result' || typeof block.content !== 'string') continue;
        if (block.content.length <= PRUNE_THRESHOLD) continue;
        if (block.content.startsWith('[Old tool output cleared')) continue;
        const savedChars = block.content.length - 45;
        prunedTokens += Math.ceil(savedChars / 3.5);
        msg.content[j] = { ...block, content: '[Old tool output cleared to save context space]' };
      }
    }
    if (prunedTokens > 0) {
      this.log.info(`[compaction] Phase 1: pruned ~${prunedTokens} tokens of old tool output`);
    }

    // ── Phase 2: Determine boundaries ──
    let tailProtect = Math.min(PROTECT_TAIL_MAX, messages.length - 2);
    if (tailProtect < 1) tailProtect = 1;
    const tail = messages.slice(messages.length - tailProtect);
    const tailTokens = tail.reduce((s, m) => s + _tokOf(m), 0);

    let protect = PROTECT_HEAD_COUNT;
    let head = messages.slice(0, protect);
    let middle = messages.slice(protect, messages.length - tailProtect);

    let extended = 0;
    while (extended < HEAD_EXTEND_MAX && head.length > 0 && middle.length > 0 && _msgHasToolUse(head[head.length - 1]) && _msgHasToolResult(middle[0])) {
      head.push(middle.shift());
      extended++;
      if (middle.length > 0 && _msgHasToolUse(middle[0])) {
        head.push(middle.shift());
        extended++;
      }
    }

    let headTokens = head.reduce((s, m) => s + _tokOf(m), 0);
    if (headTokens > targetTokens * COMPACT_HEAD_GUARD_FRACTION) {
      head = messages.slice(0, 1);
      middle = messages.slice(1, messages.length - tailProtect);
      headTokens = head.reduce((s, m) => s + _tokOf(m), 0);
    }

    let total = headTokens + tailTokens;

    let keepFromIdx = middle.length;
    for (let i = middle.length - 1; i >= 0; i--) {
      const tok = _tokOf(middle[i]);
      if (total + tok > targetTokens - COMPACT_TAIL_HEADROOM_TOKENS) break;
      total += tok;
      keepFromIdx = i;
    }

    while (keepFromIdx > 0 && keepFromIdx < middle.length) {
      const msg = middle[keepFromIdx];
      if (_msgHasToolResult(msg)) {
        keepFromIdx--;
      } else {
        break;
      }
    }

    let toDrop = middle.slice(0, keepFromIdx);
    const toKeep = [...middle.slice(keepFromIdx), ...tail];

    // Filter out USELESS messages from the drop set. These contribute
    // nothing to a summary and would just waste summarizer tokens:
    //   - already-cleared tool result placeholders (Phase 1 above
    //     replaced their bodies with a stub)
    //   - bland alternation acks ("[Acknowledged.]")
    //   - empty / single-character content
    //   - assistant messages whose entire payload was a tool_use that's
    //     paired with an already-cleared result (no narrative left)
    // They're dropped silently — no summary line, no entry in the
    // pre-compaction knowledge flush. The result: a tighter summary
    // focused on actual content.
    const droppedUseless = [];
    toDrop = toDrop.filter(m => {
      if (this._isMessageUseless(m)) {
        droppedUseless.push(m);
        return false;
      }
      return true;
    });
    if (droppedUseless.length > 0) {
      this.log.info(`[compaction] Phase 2.5: skipped ${droppedUseless.length} useless messages from summarization (acks, cleared tool stubs, blanks)`);
    }

    if (toDrop.length === 0) {
      // All to-be-dropped messages were useless — nothing to summarize.
      // Still need to remove them from the messages array so context
      // shrinks. Splice them out, return without inserting a summary.
      if (droppedUseless.length > 0) {
        return [...head, ...toKeep];
      }
      return messages;
    }

    // Surface compaction in the CLI status bar so the user sees that
    // the visible "stuck for ~5s" is actual work, not a hang. The CLI
    // displays this on the input bar and in the transcript.
    if (typeof onStatus === 'function') {
      try {
        onStatus({
          type: 'compaction-start',
          count: toDrop.length,
          dropped_useless: droppedUseless.length,
          beforeTokens: Math.round(beforeMetric.usedTokens),
          ...statusFields(beforeMetric),
        });
      } catch { /* silent: best-effort UI signal */ }
    }

    // Pre-compaction knowledge flush (fire-and-forget)
    const compactLearningMode = this.config.learningMode || 'always';
    if (this.learner && compactLearningMode !== 'disabled') {
      try {
        const flushTranscript = toDrop
          .filter(m => typeof m.content === 'string')
          .map(m => `${m.role}: ${m.content.substring(0, 300)}`)
          .join('\n');
        if (flushTranscript.length > 50) {
          this.learner.extractAndLearn(
            flushTranscript,
            '[pre-compaction flush — extracting from messages about to be compacted]',
            {
              channelName: 'compaction',
              isCompactionFlush: true,
              sessionId: contextMeter.sessionId || sessionKey,
              platform: contextMeter.platform || null,
              userId: contextMeter.userId || null,
              userName: contextMeter.userName || null,
              memoryEnvelope: contextMeter.memoryEnvelope || null,
              authProfile: contextMeter.authProfile || 'personal',
              modelRoutingOverride: contextMeter.modelRoutingOverride || null,
            }
          ).catch(() => { });
        }
      } catch (e) { this.log.warn('[loop] filter failed: ' + e.message); }
    }

    // ── Phase 3: Generate structured summary (iterative if previous exists) ──
    if (!this._compactionSummaries) this._compactionSummaries = new Map();
    const previousSummary = this._compactionSummaries.get(sessionKey) || null;

    let summary = null;
    if (this.learner && toDrop.length > 2) {
      try {
        summary = await this.learner.summarizeForCompaction(toDrop, previousSummary, {
          authProfile: contextMeter.authProfile || 'personal',
          modelRoutingOverride: contextMeter.modelRoutingOverride || null,
        });
      } catch (e) {
        this.log.warn('[compaction] Summarization failed, falling back to trim:', e.message);
      }
    }

    // Store for iterative re-compression on subsequent compactions.
    // Capped at 200 sessions (insertion-order eviction).
    // When a caller provides a `shouldPersist` guard (e.g. idle compaction),
    // re-check it right after awaiting the summarizer so a live turn that
    // started mid-flight cannot have its summary/checkpoint overwritten.
    const canPersist = typeof contextMeter.shouldPersist === 'function'
      ? !!contextMeter.shouldPersist()
      : true;
    if (!canPersist) {
      this.log.info(`[compaction] ${sessionKey}: skipping persistence (${contextMeter.reason || 'guarded'} superseded by newer turn activity)`);
      return messages;
    }

    if (summary) {
      if (!this._compactionSummaries.has(sessionKey) && this._compactionSummaries.size >= 200) {
        this._compactionSummaries.delete(this._compactionSummaries.keys().next().value);
      }
      this._compactionSummaries.set(sessionKey, summary);
    }

    // ── Phase 4: Assemble compressed messages ──
    // Fallback summary when the LLM call failed: extract role+snippet
    // pairs from the dropped messages so the agent at least knows what
    // topics were touched. Better than a bare "N earlier messages were
    // compacted" line — that one made the agent treat the compaction
    // as a hard reset and "continue like it was the first message in
    // the chat" (real bug observed in long execute-mode sessions).
    let resolvedSummary = summary;
    if (!resolvedSummary && toDrop.length > 0) {
      const topics = new Set();
      for (const m of toDrop) {
        let c = '';
        if (typeof m.content === 'string') c = m.content;
        else if (Array.isArray(m.content)) {
          c = m.content.map(b => b.type === 'text' ? b.text : (b.type === 'tool_use' ? `[tool: ${b.name}]` : '')).filter(Boolean).join(' ');
        }
        const snip = c.trim().slice(0, 140);
        if (snip) topics.add(snip);
      }
      const lines = [...topics].slice(0, 12).map(t => `- ${t}`);
      resolvedSummary = `## Critical Context\nLLM summarizer unavailable — best-effort topic extraction:\n${lines.join('\n')}`;
    }

    // Wrap with framing that primes the agent to TREAT THE SUMMARY AS
    // WORKING MEMORY, not as background. The previous wording said
    // "historical context only; base responses on the LIVE messages
    // below" — Claude reads that as "deprioritize" and grounds in
    // whatever short tail follows. Long execute-mode sessions then
    // looked like fresh starts because the actual state lived in the
    // compacted summary that the agent was told to ignore.
    const pc = this._sessionProjectContexts?.get(sessionKey) || null;
    const projectAnchorLines = [];
    if (pc && (pc.cwd || pc.project)) {
      projectAnchorLines.push('## Active Project Anchor');
      if (pc.project) projectAnchorLines.push(`- Project: ${pc.project}${pc.projectType ? ` (${pc.projectType})` : ''}`);
      if (pc.cwd) projectAnchorLines.push(`- CWD: ${pc.cwd}`);
      if (pc.gitBranch) projectAnchorLines.push(`- Git: branch=${pc.gitBranch}${pc.gitHash ? ` @ ${pc.gitHash}` : ''}`);
      if (pc.mode || pc.scope) projectAnchorLines.push(`- Mode/Scope: ${pc.mode || 'execute'} / ${pc.scope || 'strict'}`);
      if (pc.os || pc.arch || pc.defaultShell) {
        projectAnchorLines.push(`- Environment: ${pc.os || '?'}/${pc.arch || '?'}${pc.defaultShell ? ` (${pc.defaultShell})` : ''}`);
      }
      if (pc.sporeMd) {
        const snippet = String(pc.sporeMd).trim();
        if (snippet) {
          projectAnchorLines.push('### Project Instructions (SPORE.md / PERSONA.md)');
          projectAnchorLines.push(snippet.length > 1500 ? snippet.slice(0, 1500) + '\n…[truncated]' : snippet);
        }
      }
    }
    const projectAnchorBlock = projectAnchorLines.length ? `\n\n${projectAnchorLines.join('\n')}` : '';

    const summaryText = resolvedSummary
      ? `[ACTIVE SESSION STATE — ${toDrop.length} earlier turns compressed below. THIS IS YOUR WORKING MEMORY for the rest of this session: the user's goal, decisions already made, files touched, what's done, what's in progress, and what's next. The messages after this block are the most recent exchanges — combine them with the state here to know where you are. DO NOT restart the conversation or treat this as background; continue the work in progress.]\n${resolvedSummary}${projectAnchorBlock}\n[END SESSION STATE]`
      : `[${toDrop.length} earlier turns dropped. No summary available — ask the user to clarify where you left off before continuing.]${projectAnchorBlock}`;

    this.log.info(`[compaction] Compacted ${toDrop.length} messages → ${summaryText.length} char summary (${previousSummary ? 'iterative update' : 'fresh'}${summary ? '' : ', LLM-FAILED-fallback'}), keeping ${toKeep.length} recent`);

    const compactedMessages = [...head, { role: 'user', content: summaryText }, ...toKeep];
    this._saveCompactionCheckpoint(sessionKey, { head, toKeep, summaryText, summary: resolvedSummary, dropped: toDrop.length + droppedUseless.length });
    if (!this._postCompactionRefresh) this._postCompactionRefresh = new Set();
    this._postCompactionRefresh.add(sessionKey);
    const afterMetric = contextMetric(this._estimateMessageTokens(compactedMessages));

    if (typeof onStatus === 'function') {
      try {
        onStatus({
          type: 'compaction-done',
          count: toDrop.length,
          summary_chars: summaryText.length,
          fallback: summary ? false : true,
          beforeTokens: Math.round(beforeMetric.usedTokens),
          afterTokens: Math.round(afterMetric.usedTokens),
          ...statusFields(afterMetric),
        });
      } catch { /* silent */ }
    }

    return compactedMessages;
  }

  _rememberSessionBudget(sessionKey, budget) {
    if (!this._sessionBudgets) this._sessionBudgets = new Map();
    if (!this._sessionBudgets.has(sessionKey) && this._sessionBudgets.size >= 500) {
      this._sessionBudgets.delete(this._sessionBudgets.keys().next().value);
    }
    this._sessionBudgets.set(sessionKey, budget);
  }

  _idleCompactEnabled(sessionKey) {
    if (this.config.idleCompaction === false || this.config.persistCompaction === false) return false;
    if (typeof this.sessions?.saveCompactionCheckpoint !== 'function') return false;
    const key = String(sessionKey || '');
    return !(key.startsWith('subagent:') || key.startsWith('design-worker:'));
  }

  /** Any activity on the session cancels a pending idle compaction and bumps its epoch. */
  _idleCompactBumpEpoch(sessionKey) {
    if (!this._sessionActivityEpoch) this._sessionActivityEpoch = new Map();
    const next = (this._sessionActivityEpoch.get(sessionKey) || 0) + 1;
    this._sessionActivityEpoch.set(sessionKey, next);
    return next;
  }

  _idleCompactEpoch(sessionKey) {
    return this._sessionActivityEpoch?.get(sessionKey) || 0;
  }

  _idleCompactReset(sessionKey) {
    this._idleCompactBumpEpoch(sessionKey);
    const timer = this._idleCompactTimers?.get(sessionKey);
    if (!timer) return false;
    clearTimeout(timer);
    this._idleCompactTimers.delete(sessionKey);
    return true;
  }

  /**
   * Turn end: if the history is close to its budget, compact it in the
   * background once the chat has been quiet for a while. The next turn then
   * starts from the saved checkpoint instead of making the user wait for a
   * summariser call before the first token.
   */
  _idleCompactArm(sessionKey) {
    this._idleCompactReset(sessionKey);
    if (!this._idleCompactEnabled(sessionKey)) return null;
    const budget = this._sessionBudgets?.get(sessionKey);
    if (!budget) return null;
    const delayMs = Number(this.config.idleCompactionDelayMs) > 0 ? Number(this.config.idleCompactionDelayMs) : IDLE_COMPACT_DELAY_MS;
    if (!this._idleCompactTimers) this._idleCompactTimers = new Map();
    const timer = setTimeout(() => {
      this._idleCompactTimers.delete(sessionKey);
      this._idleCompactFire(sessionKey).catch(e => this.log.warn(`[idle-compact] ${sessionKey}: ${e.message}`));
    }, delayMs);
    timer.unref?.();
    this._idleCompactTimers.set(sessionKey, timer);
    return { delayMs };
  }

  async _idleCompactFire(sessionKey) {
    const skip = (reason) => ({ compacted: false, reason });
    if (!this._idleCompactEnabled(sessionKey)) return skip('disabled');
    if (this.activeRuns?.has(sessionKey)) return skip('turn running');
    if ((this._pendingInterjections?.get(sessionKey) || []).length > 0) return skip('message queued');
    if (this._idleCompactRunning?.has(sessionKey)) return skip('already running');
    const budget = this._sessionBudgets?.get(sessionKey);
    if (!budget) return skip('no budget record');
    const threshold = Math.min(budget.softBudget, budget.hardCeiling - budget.systemTokens);
    if (!(threshold > 0)) return skip('no threshold');
    const startEpoch = this._idleCompactEpoch(sessionKey);
    const stillIdle = () => (
      !this.activeRuns?.has(sessionKey)
      && (this._pendingInterjections?.get(sessionKey) || []).length === 0
      && this._idleCompactEpoch(sessionKey) === startEpoch
    );
    const messages = this.sessions.getHistory(sessionKey, null, { preserveThinking: true, compacted: true });
    const beforeTokens = this._estimateMessageTokens(messages);
    if (beforeTokens < threshold * IDLE_COMPACT_TRIGGER_FRACTION) return skip('below trigger');
    if (!this._idleCompactRunning) this._idleCompactRunning = new Set();
    this._idleCompactRunning.add(sessionKey);
    const startedAt = Date.now();
    try {
      this._restoreCompactionSummary(sessionKey);
      // Tool results past the limit are cut first, exactly as a turn would.
      this._flushDeferredHistory(sessionKey, messages, 'idle');
      const target = Math.floor(threshold * COMPACT_TARGET_FRACTION);
      const idleProfile = getSessionProfile(this.sessions, sessionKey) || 'personal';
      const idleRouting = idleProfile !== 'personal' ? resolveProfileModelRouting(idleProfile) : null;
      let abortedByActivity = false;
      const compacted = await this._compactHistory(sessionKey, messages, target, null, {
        systemTokens: budget.systemTokens,
        beforeMessageTokens: beforeTokens,
        limitTokens: budget.systemTokens + budget.softBudget,
        reason: 'idle',
        sessionId: budget.sessionId || sessionKey,
        platform: budget.platform || null,
        userId: budget.userId || null,
        userName: budget.userName || null,
        memoryEnvelope: budget.memoryEnvelope || null,
        authProfile: idleProfile,
        modelRoutingOverride: idleRouting || null,
        shouldPersist: () => {
          const ok = stillIdle();
          if (!ok) abortedByActivity = true;
          return ok;
        },
      });
      if (abortedByActivity || !stillIdle()) {
        return skip('turn started during compaction');
      }
      const afterTokens = this._estimateMessageTokens(compacted);
      this.log.info(`[idle-compact] ${sessionKey}: ${beforeTokens} -> ~${afterTokens} msg tokens in ${Date.now() - startedAt} ms`);
      return { compacted: afterTokens < beforeTokens, beforeTokens, afterTokens };
    } finally {
      this._idleCompactRunning.delete(sessionKey);
    }
  }

  /**
   * Persist a compaction so the next turn starts from the summary instead of
   * re-reading and re-summarising the whole history. Without this, a session
   * past its budget paid for a summariser call (and a learner flush of the
   * same dropped messages) on every turn, and the changing summary broke the
   * provider prompt cache each time.
   *
   * The checkpoint is anchored on the DB row of the first kept message. If
   * that message has no row (ephemeral or rebuilt), nothing is saved and the
   * session simply compacts again next turn, as before.
   */
  _saveCompactionCheckpoint(sessionKey, { head, toKeep, summaryText, summary, dropped }) {
    if (this.config.persistCompaction === false) return false;
    if (typeof this.sessions?.saveCompactionCheckpoint !== 'function') return false;
    const firstKeptId = messageRowId(toKeep?.[0]);
    if (!firstKeptId) {
      this.log.debug?.(`[compaction] ${sessionKey}: first kept message has no row id; checkpoint not saved`);
      return false;
    }
    const saved = this.sessions.saveCompactionCheckpoint(sessionKey, {
      uptoId: firstKeptId - 1,
      head,
      summaryMessage: summaryText,
      summary,
      dropped,
    });
    if (saved) {
      this.sessions.recordCompaction?.(sessionKey, dropped, `${sessionKey}:checkpoint`);
      this.log.info(`[compaction] ${sessionKey}: checkpoint saved (rows <= ${firstKeptId - 1} summarised)`);
    }
    return saved;
  }

  /** After a restart, seed the iterative-summary cache from the saved checkpoint. */
  _restoreCompactionSummary(sessionKey) {
    if (!this._compactionSummaries) this._compactionSummaries = new Map();
    if (this._compactionSummaries.has(sessionKey)) return;
    const checkpoint = this.sessions?.getCompactionCheckpoint?.(sessionKey);
    if (checkpoint?.summary) this._compactionSummaries.set(sessionKey, checkpoint.summary);
  }

  /**
   * Trim messages to fit within a token budget (fast, no LLM calls).
   * Used for mid-loop trimming where async summarization isn't viable.
   * Protects first 2 messages (identity context) and last N messages.
   * Keeps tool_use/tool_result pairs together to avoid API errors.
   */
  _trimMessagesToTokenBudget(messages, targetTokens) {
    if (messages.length <= 4) return messages;

    const protect = PROTECT_HEAD_COUNT;
    const head = messages.slice(0, protect);
    const tail = messages.slice(protect);

    // Group messages into atomic chunks that can't be split.
    // An assistant msg with tool_use + the following user msg with tool_result = one chunk.
    const chunks = [];
    let i = 0;
    while (i < tail.length) {
      const msg = tail[i];
      const hasToolUse = msg.role === 'assistant' && Array.isArray(msg.content)
        && msg.content.some(b => b.type === 'tool_use');

      if (hasToolUse && i + 1 < tail.length) {
        const next = tail[i + 1];
        const hasToolResult = next.role === 'user' && Array.isArray(next.content)
          && next.content.some(b => b.type === 'tool_result');
        if (hasToolResult) {
          chunks.push([msg, next]);
          i += 2;
          continue;
        }
      }
      chunks.push([msg]);
      i++;
    }

    let total = head.reduce((s, m) => s + this._estimateTokens(this._messageTokenText(m)), 0);

    const keptChunks = [];
    for (let ci = chunks.length - 1; ci >= 0; ci--) {
      const chunkTokens = chunks[ci].reduce((s, m) => s + this._estimateTokens(this._messageTokenText(m)), 0);
      if (total + chunkTokens > targetTokens) break;
      total += chunkTokens;
      keptChunks.unshift(chunks[ci]);
    }

    const kept = keptChunks.flat();
    const trimmedCount = tail.length - kept.length;

    if (trimmedCount > 0) {
      head.push({ role: 'user', content: `[${trimmedCount} earlier messages trimmed for context]` });
    }

    return [...head, ...kept];
  }

  _sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }
}

module.exports = { AgentLoop };
