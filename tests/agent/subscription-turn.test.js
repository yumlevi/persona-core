'use strict';

/**
 * agent/loop.js — chatgpt-sub models selected through normal Settings model
 * selection (models.casual / models.normal / models.planner and the profile
 * routing presets):
 *
 *   - a live owner web dm turn sends the settings model and carries a live
 *     authorizeInteractive callback that re-checks everything at call time;
 *   - every other turn (another user, a background turn, another platform, a
 *     sub-agent or tool-internal call) never sends a chatgpt-sub model — it is
 *     substituted, or the call fails with a clear error;
 *   - a chatgpt-sub turn gets no failover candidates, no forced tool_choice and
 *     no planner-advisor call.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { coreRequire } = require('../../plugins/core-require');

const { AgentLoop } = coreRequire('agent/loop');
const { SessionManager } = coreRequire('agent/sessions');
const { PlannerAdvisor } = coreRequire('agent/planner-advisor');
const { ToolSystem } = coreRequire('tools/tools');
const settings = coreRequire('settings');
const profiles = coreRequire('providers/profiles');

const SUB_USER = 'alice';
process.env.PERSONA_CHATGPT_SUB_USER = SUB_USER;

const MODEL = 'chatgpt-sub/gpt-5';
const OTHER_MODEL = 'chatgpt-sub/gpt-5-codex';
const SIDE_KEY = `webchat:${SUB_USER}:abc123`;
const MAIN_KEY = `dm:${SUB_USER}`;

const isSub = (model) => String(model || '').startsWith('chatgpt-sub/');

function logger() {
  return { info() {}, warn() {}, error() {}, debug() {} };
}

// One settings store for the whole file (node --test runs each file in its own
// process). Tests patch and clear the model tiers they use.
const settingsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spore-subscription-turn-settings-'));
process.env.SPORE_DATA_DIR = settingsDir;
settings.boot({ dataDir: settingsDir, settingsDbPath: path.join(settingsDir, 'settings.db'), skipLegacy: true });
process.on('exit', () => { try { fs.rmSync(settingsDir, { recursive: true, force: true }); } catch { /* ignore */ } });

const TIER_KEYS = ['models.casual', 'models.normal', 'models.planner', 'models.subagent', 'models.learner', 'models.recall'];

function setModels(patch = {}) {
  const flat = {};
  for (const key of TIER_KEYS) flat[key] = patch[key] ?? null;
  settings.applyPatch(flat);
}

function textResponse(text = 'ok') {
  return {
    content: [{ type: 'text', text }],
    stop_reason: 'end_turn',
    usage: { input_tokens: 1, output_tokens: 1 },
  };
}

function scriptedClient(script = []) {
  const calls = [];
  const next = () => {
    const entry = script.length > 1 ? script.shift() : script[0];
    if (entry instanceof Error) throw entry;
    return entry || textResponse();
  };
  return {
    calls,
    resolveModel: (req = {}) => req.model,
    resolveRequest: (req = {}) => req,
    messages: {
      create: async (params, opts) => { calls.push({ kind: 'create', params, opts }); return next(); },
      stream: (params, opts) => {
        calls.push({ kind: 'stream', params, opts });
        return { on() {}, abort() {}, finalMessage: async () => next() };
      },
    },
  };
}

function makeAgent(t, { script = [textResponse()], config: extraConfig = {}, sessionKeys = [SIDE_KEY, MAIN_KEY] } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spore-subscription-turn-'));
  const sessions = new SessionManager(
    { dataDir, sessionDbPath: path.join(dataDir, 'sessions.db'), maxSessionMessages: 200 },
    logger(),
    null
  );
  assert.equal(sessions.init(), true);
  for (const key of sessionKeys) sessions.ensureSession(key);

  const config = {
    model: 'operator/model',
    casualModel: 'operator/casual',
    normalModel: 'operator/normal',
    plannerModel: 'operator/planner',
    subagentModel: 'operator/subagent',
    learnerModel: 'operator/learner',
    chatgptSubUser: SUB_USER,
    maxTokens: 1024,
    maxSessionMessages: 200,
    nonStreamToolTurns: true,
    learningMode: 'disabled',
    cacheMonitor: false,
    loopDetection: { ceiling: 12, warn: 5, critical: 10, budgetPressure: 8 },
    ...extraConfig,
  };
  const graph = {
    buildSystemPromptAsync: async () => 'You are a test agent.',
    buildSystemPrompt: () => 'You are a test agent.',
    buildStaticPrompt: () => '',
  };
  const tools = {
    calls: [],
    _sessionContexts: new Map(),
    getToolDefinitions: () => [{ name: 'graph_query', description: 'test tool', input_schema: { type: 'object', properties: {} } }],
    executeTool: async (name, input) => ({ ok: true, tool: name, input }),
    planModeBlockForTool: () => null,
    killSessionLogWatches() {},
    cancelSessionAskUser() {},
    listPendingQuestions: () => [],
  };
  const agent = new AgentLoop(config, logger(), graph, sessions, tools, null);
  agent.client = scriptedClient(script);

  t.after(() => {
    try { sessions.close?.(); } catch { /* ignore */ }
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ }
    setModels({});
  });

  return { agent, sessions, config, tools };
}

/** The turn the web gateway submits for a live foreground chat message. */
function liveTurn(overrides = {}) {
  return {
    content: 'hello',
    sessionKey: SIDE_KEY,
    channelId: 'web:chat:abc123',
    channelName: 'control-panel',
    userId: SUB_USER,
    userName: SUB_USER,
    userRole: 'creator',
    platform: 'web',
    trigger: 'dm',
    isDm: true,
    interactive: true,
    suppressLearning: true,
    ...overrides,
  };
}

// Settings may supply the only model. Do not let a fake operator default
// or pre-created personal session mask startup and first-message failures.
const emptyHost = {
  model: null, casualModel: null, normalModel: null, plannerModel: null,
  learnerModel: null, subagentModel: null, fallbackModels: [],
};

for (const profile of ['personal', 'work']) {
  test(`init accepts a ${profile} subscription route with no host default`, (t) => {
    setModels(profile === 'personal' ? { 'models.normal': MODEL } : {});
    if (profile === 'work') {
      profiles.saveProfilePatch('work', { models: { normal: MODEL } });
      t.after(() => profiles.saveProfilePatch('work', { models: null }));
    }
    const { agent } = makeAgent(t, { config: emptyHost });
    agent.client = null;
    assert.equal(agent.init(), true);
    assert.ok(agent.client);
    assert.equal(agent.config.model, null, 'do not make a private model the shared host default');
  });

  test(`${profile} subscription only: first greeting and existing chat route to normal`, async (t) => {
    setModels(profile === 'personal' ? { 'models.normal': MODEL } : {});
    const { agent, sessions } = makeAgent(t, { config: emptyHost, sessionKeys: [] });
    if (profile === 'work') {
      profiles.saveProfilePatch('work', { models: { normal: MODEL } });
      t.after(() => profiles.saveProfilePatch('work', { models: null }));
      profiles.setSessionProfile(sessions, SIDE_KEY, 'work', { markDraftIfNew: true });
    }
    for (const content of ['hello', 'explain the issue']) {
      const result = await agent.processMessage(liveTurn({ content }));
      assert.equal(result.text, 'ok');
      const call = agent.client.calls.at(-1);
      assert.equal(call.params.model, MODEL);
      assert.equal(call.params._profile, profile);
      assert.equal(call.opts.authorizeInteractive()?.model, MODEL);
    }
    assert.deepEqual(agent.client.calls.map(c => c.params.model), [MODEL, MODEL]);
  });
}

test('Work route revocation invalidates the callback even with a cached turn override', async (t) => {
  setModels({});
  const { agent, sessions } = makeAgent(t, { config: emptyHost });
  profiles.setSessionProfile(sessions, SIDE_KEY, 'work');
  profiles.saveProfilePatch('work', { models: { casual: MODEL, normal: MODEL } });
  t.after(() => profiles.saveProfilePatch('work', { models: null }));
  await agent.processMessage(liveTurn());
  const call = agent.client.calls.at(-1);
  assert.equal(call.opts.authorizeInteractive()?.model, MODEL);
  profiles.saveProfilePatch('work', { models: null });
  assert.equal(call.opts.authorizeInteractive(), null);
});

// ── The authorized turn ────────────────────────────────────────────────────

test("configured owner's live web dm turn runs on models.normal and carries a live authorizeInteractive", async (t) => {
  setModels({ 'models.normal': MODEL });
  const { agent } = makeAgent(t, { script: [textResponse('subscription reply')] });

  const result = await agent.processMessage(liveTurn());
  assert.equal(result.text, 'subscription reply');
  const call = agent.client.calls.at(-1);
  assert.equal(call.params.model, MODEL, 'the settings model is sent');
  assert.equal(typeof call.opts?.authorizeInteractive, 'function', 'a live authorization callback is passed');

  const ctx = call.opts.authorizeInteractive();
  assert.equal(ctx?.userId, SUB_USER);
  assert.equal(ctx?.platform, 'web');
  assert.equal(ctx?.interactive, true);
  assert.equal(ctx?.sessionKey, SIDE_KEY);
  assert.equal(ctx?.authProfile, 'personal');
  assert.equal(ctx?.model, MODEL);

  // The callback returns null once the model sent is no longer what this
  // turn's settings resolve (a settings change revokes mid-turn).
  setModels({ 'models.normal': 'operator/normal' });
  assert.equal(call.opts.authorizeInteractive(), null, 'a model settings no longer resolve is refused');
  setModels({ 'models.normal': MODEL });
  assert.equal(call.opts.authorizeInteractive()?.model, MODEL);

  // ...and when the operator allowlist excludes it.
  agent.config.chatgptSubAllowedModels = [OTHER_MODEL];
  assert.equal(call.opts.authorizeInteractive(), null, 'a model outside the allowlist is refused');
  agent.config.chatgptSubAllowedModels = [MODEL];
  assert.equal(call.opts.authorizeInteractive()?.model, MODEL);
  agent.config.chatgptSubAllowedModels = [];
  assert.equal(call.opts.authorizeInteractive()?.model, MODEL, 'an empty allowlist is unrestricted');

  // ...and when the session's stored profile changed.
  profiles.setSessionProfile(agent.sessions, SIDE_KEY, 'work');
  assert.equal(call.opts.authorizeInteractive(), null);
});

test('a model that settings do not route is never authorized, even on a gated turn', async (t) => {
  setModels({ 'models.normal': MODEL });
  const { agent } = makeAgent(t);

  await agent.processMessage(liveTurn());
  const call = agent.client.calls.at(-1);
  assert.equal(call.params.model, MODEL);
  assert.ok(call.opts.authorizeInteractive());

  // The turn asks for another subscription model the routing does not resolve:
  // it is substituted, never authorized and never sent.
  await agent._callLLMOnce('sys', [{ role: 'user', content: 'hi' }], {
    sessionKey: SIDE_KEY,
    model: OTHER_MODEL,
    _subscriptionGate: {
      userId: SUB_USER, platform: 'web', interactive: true, trigger: 'dm', sessionKey: SIDE_KEY, authProfile: 'personal',
    },
  });
  const substituted = agent.client.calls.at(-1);
  assert.equal(isSub(substituted.params.model), false, 'an unrouted subscription model is substituted');
  assert.equal(substituted.opts?.authorizeInteractive, undefined, 'and carries no authorization');
  assert.ok(!agent.client.calls.some(c => c.params.model === OTHER_MODEL));

  // The live callback itself refuses a model the routing does not resolve.
  assert.equal(agent._authorizeSubscriptionModel(OTHER_MODEL, {
    sessionKey: SIDE_KEY,
    _subscriptionGate: {
      userId: SUB_USER, platform: 'web', interactive: true, trigger: 'dm', sessionKey: SIDE_KEY, authProfile: 'personal',
    },
  }), null);
});

test('the operator allowlist is applied when the turn is resolved', async (t) => {
  setModels({ 'models.normal': OTHER_MODEL });
  const { agent } = makeAgent(t);

  agent.config.chatgptSubAllowedModels = [MODEL];
  await agent.processMessage(liveTurn());
  const call = agent.client.calls.at(-1);
  assert.equal(isSub(call.params.model), false, 'a model outside the allowlist is substituted');
  assert.equal(call.opts?.authorizeInteractive, undefined);

  agent.config.chatgptSubAllowedModels = [OTHER_MODEL];
  await agent.processMessage(liveTurn());
  const allowed = agent.client.calls.at(-1);
  assert.equal(allowed.params.model, OTHER_MODEL);
  assert.equal(typeof allowed.opts?.authorizeInteractive, 'function');
});

// ── Every other turn ───────────────────────────────────────────────────────

test('another user, a background turn and a non-web platform never send a chatgpt-sub model', async (t) => {
  setModels({ 'models.normal': MODEL, 'models.casual': MODEL, 'models.planner': MODEL });
  const { agent } = makeAgent(t, { sessionKeys: [SIDE_KEY, MAIN_KEY, 'dm:bob', `channel:cli:${SUB_USER}@proj`] });

  const denied = [
    { label: 'another user', patch: { userId: 'bob', sessionKey: 'dm:bob', channelId: 'web:chat:bob' } },
    { label: 'another user on the owner chat', patch: { userId: 'bob' } },
    { label: 'no interactive flag', patch: { interactive: undefined } },
    { label: 'interactive false', patch: { interactive: false } },
    { label: 'interactive string', patch: { interactive: 'true' } },
    { label: 'wakeup trigger', patch: { trigger: 'wakeup' } },
    { label: 'task result trigger', patch: { trigger: 'task_result' } },
    { label: 'proactive trigger', patch: { trigger: 'proactive' } },
    { label: 'cli platform', patch: { platform: 'cli', sessionKey: `channel:cli:${SUB_USER}@proj`, channelId: 'cli' } },
    { label: 'discord platform', patch: { platform: 'discord' } },
    { label: 'another chat', patch: { sessionKey: `webchat:${SUB_USER}:zzzzzz` } },
  ];
  for (const { label, patch } of denied) {
    const before = agent.client.calls.length;
    await agent.processMessage(liveTurn(patch));
    assert.ok(agent.client.calls.length > before, `${label}: the turn should reach the provider`);
    for (const call of agent.client.calls.slice(before)) {
      assert.equal(isSub(call.params.model), false, `${label}: no request may use chatgpt-sub`);
      assert.equal(call.opts?.authorizeInteractive, undefined, `${label}: no authorizeInteractive`);
    }
  }
  // Control: the owner's live turn still gets the subscription.
  await agent.processMessage(liveTurn());
  const live = agent.client.calls.at(-1);
  assert.equal(live.params.model, MODEL);
  assert.equal(typeof live.opts?.authorizeInteractive, 'function');
});

test('a turn with no non-subscription model configured fails with a clear error', async (t) => {
  setModels({ 'models.normal': MODEL, 'models.casual': MODEL, 'models.planner': MODEL });
  const { agent } = makeAgent(t, {
    sessionKeys: [SIDE_KEY, 'dm:alice'],
    config: {
      model: MODEL,
      casualModel: MODEL,
      normalModel: MODEL,
      plannerModel: MODEL,
      subagentModel: MODEL,
      learnerModel: MODEL,
      fallbackModels: [MODEL],
    },
  });

  // A background turn on a fully reserved configuration must fail loudly, never
  // fall through to the subscription.
  await assert.rejects(
    () => agent.processMessage(liveTurn({ interactive: false, trigger: 'wakeup' })),
    (err) => /No non-subscription model is configured/.test(err.message)
  );
  await assert.rejects(
    () => agent.processMessage(liveTurn({ userId: 'bob', sessionKey: 'dm:bob', channelId: 'web:chat:bob' })),
    (err) => /No non-subscription model is configured/.test(err.message)
  );
  assert.ok(!agent.client.calls.some(c => isSub(c.params.model)), 'no reserved model was ever sent');
});

test('when chatgptSubUser is unset, even a live web dm turn fails closed and substitutes', async (t) => {
  setModels({ 'models.normal': MODEL });
  const { agent } = makeAgent(t, { config: { chatgptSubUser: null } });
  await agent.processMessage(liveTurn());
  const call = agent.client.calls.at(-1);
  assert.equal(isSub(call.params.model), false);
  assert.equal(call.opts?.authorizeInteractive, undefined);
});

test('a client that adapts the model away from an authorized subscription turn fails the turn', async (t) => {
  setModels({ 'models.normal': MODEL });
  const { agent } = makeAgent(t);
  const messages = [{ role: 'user', content: 'hi' }];
  const gate = {
    userId: SUB_USER, platform: 'web', interactive: true, trigger: 'dm', sessionKey: SIDE_KEY, authProfile: 'personal',
  };

  agent.client.resolveRequest = (req = {}) => ({ ...req, model: 'operator/swapped' });
  await assert.rejects(
    () => agent._callLLMOnce('sys', messages, { sessionKey: SIDE_KEY, model: MODEL, _subscriptionGate: gate }),
    /Refusing to run this turn on 'operator\/swapped'.*authorized for 'chatgpt-sub\/gpt-5'/
  );

  // A client that swaps an ordinary turn ONTO the reserved prefix is refused too.
  agent.client.resolveRequest = (req = {}) => ({ ...req, model: MODEL });
  await assert.rejects(
    () => agent._callLLMOnce('sys', messages, { sessionKey: SIDE_KEY, model: 'operator/model' }),
    /Refusing to send 'chatgpt-sub\/gpt-5'/
  );

  // Control: with no gate the same call is substituted, not authorized.
  agent.client.resolveRequest = (req = {}) => req;
  await agent._callLLMOnce('sys', messages, { sessionKey: SIDE_KEY, model: MODEL });
  const substituted = agent.client.calls.at(-1);
  assert.equal(isSub(substituted.params.model), false);
  assert.equal(substituted.opts?.authorizeInteractive, undefined);
  assert.ok(!agent.client.calls.some(c => isSub(c.params.model)));
});

test('a chat on the work profile is served only for a turn on that same profile', async (t) => {
  setModels({ 'models.normal': MODEL });
  const { agent, sessions } = makeAgent(t);
  profiles.setSessionProfile(sessions, SIDE_KEY, 'work');

  // The loop resolves the profile from the session when the caller sends none.
  await agent.processMessage(liveTurn());
  const work = agent.client.calls.at(-1);
  assert.equal(work.params.model, MODEL);
  assert.equal(work.params._profile, 'work');
  assert.equal(typeof work.opts?.authorizeInteractive, 'function');

  // A turn that claims another profile than the chat is on is not served.
  await agent.processMessage(liveTurn({ authProfile: 'personal' }));
  const personal = agent.client.calls.at(-1);
  assert.equal(isSub(personal.params.model), false);
  assert.equal(personal.opts?.authorizeInteractive, undefined);
});

// ── A chatgpt-sub turn: one model, no forced tool, no advisor ──────────────

test('a chatgpt-sub turn has exactly one model candidate and never fails over', async (t) => {
  setModels({ 'models.normal': MODEL });
  const { agent, config } = makeAgent(t);
  config.fallbackModels = ['operator/fallback-1', 'operator/fallback-2'];
  const gate = {
    userId: SUB_USER, platform: 'web', interactive: true, trigger: 'dm', sessionKey: SIDE_KEY, authProfile: 'personal',
  };

  const tried = [];
  agent._callLLMOnce = async (systemPrompt, messages, opts) => {
    tried.push(agent._turnModel(opts));
    throw new Error('upstream down');
  };

  await assert.rejects(
    () => agent._callLLMWithFailover('sys', [{ role: 'user', content: 'hi' }], {
      sessionKey: SIDE_KEY, model: MODEL, _subscriptionGate: gate,
    }),
    /upstream down/
  );
  assert.deepEqual(tried, [MODEL], 'a chatgpt-sub turn must not try a fallback model');

  // Control: an ordinary turn still walks the whole failover chain.
  tried.length = 0;
  await assert.rejects(
    () => agent._callLLMWithFailover('sys', [{ role: 'user', content: 'hi' }], { sessionKey: MAIN_KEY }),
    /upstream down/
  );
  assert.deepEqual(tried, ['operator/model', 'operator/fallback-1', 'operator/fallback-2']);

  // A reserved model never appears in an ordinary turn's candidate list.
  config.fallbackModels = ['operator/fallback-1', MODEL];
  assert.deepEqual(agent._modelCandidates('operator/model'), ['operator/model', 'operator/fallback-1']);
});

test('a forced tool is never forced on a chatgpt-sub turn — the user gets a notice instead', async (t) => {
  setModels({ 'models.normal': MODEL });
  const { agent } = makeAgent(t);
  const messages = [{ role: 'user', content: 'hi' }];
  const statuses = [];
  const gate = {
    userId: SUB_USER, platform: 'web', interactive: true, trigger: 'dm', sessionKey: SIDE_KEY, authProfile: 'personal',
  };

  await agent._callLLMOnce('sys', messages, {
    sessionKey: SIDE_KEY,
    model: MODEL,
    _subscriptionGate: gate,
    forceToolName: 'graph_query',
    onStatus: (evt) => statuses.push(evt),
  });
  const subCall = agent.client.calls.at(-1);
  assert.equal(subCall.params.model, MODEL);
  assert.equal(subCall.params.tool_choice, undefined, 'the chatgpt-sub provider rejects a forced tool_choice');
  const notice = statuses.find(e => e.type === 'forced_tool_skipped');
  assert.ok(notice, 'the skipped force must be surfaced, not dropped silently');
  assert.equal(notice.tool, 'graph_query');
  assert.equal(notice.reason, 'subscription_turn');
  assert.ok(String(notice.detail || '').length > 0);

  // Control: an ordinary turn is still forced.
  await agent._callLLMOnce('sys', messages, { sessionKey: MAIN_KEY, forceToolName: 'graph_query' });
  assert.deepEqual(agent.client.calls.at(-1).params.tool_choice, { type: 'tool', name: 'graph_query' });
});

test('the planner advisor never runs on a chatgpt-sub turn, from any caller', async (t) => {
  setModels({ 'models.normal': MODEL, 'models.planner': MODEL });
  const advisor = new PlannerAdvisor({ plannerAdvisor: { enabled: true, mode: 'always' } }, logger());

  let advisorCalls = 0;
  const client = {
    messages: {
      create: async () => { advisorCalls += 1; return textResponse('{}'); },
    },
  };
  for (const input of [
    { plannerModel: MODEL, activeModel: MODEL },
    { plannerModel: 'operator/planner', activeModel: MODEL },
    { plannerModel: MODEL, activeModel: 'operator/normal' },
  ]) {
    const result = await advisor.advise({
      force: true,
      reasons: ['agent_requested'],
      client,
      sessionKey: SIDE_KEY,
      messages: [{ role: 'user', content: 'hi' }],
      ...input,
    });
    assert.equal(result.skipped, true);
    assert.equal(result.reason, 'subscription_turn');
  }
  assert.equal(advisorCalls, 0, 'no planner model call may be made for a chatgpt-sub model');

  // The loop itself skips its own advisor calls on a chatgpt-sub turn.
  const { agent } = makeAgent(t);
  let loopAdvisorCalls = 0;
  agent.plannerAdvisor.advise = async () => { loopAdvisorCalls += 1; return { run: false, skipped: true, reason: 'no_trigger' }; };
  await agent.processMessage(liveTurn());
  assert.equal(agent.client.calls.at(-1).params.model, MODEL);
  assert.equal(loopAdvisorCalls, 0, 'a chatgpt-sub turn must not call the planner advisor');
});

// ── A subscription that cannot serve the turn ──────────────────────────────

test('a provider refusal on a chatgpt-sub turn surfaces a short actionable message', async (t) => {
  setModels({ 'models.normal': MODEL });
  const { agent } = makeAgent(t);
  const forbidden = Object.assign(new Error('Model \'chatgpt-sub/gpt-5\' requires an interactive authorization for this turn; refusing to call it.'), { code: 'forbidden' });
  agent.client.messages.create = async () => { throw forbidden; };

  await assert.rejects(
    () => agent.processMessage(liveTurn()),
    (err) => {
      assert.equal(err.message, profiles.CHATGPT_SUB_UNAVAILABLE_MESSAGE);
      assert.match(err.message, /ChatGPT sign-in is required/);
      assert.equal(err.code, 'chatgpt_sub_unavailable');
      return true;
    }
  );

  // An ordinary provider error is passed through untouched.
  setModels({ 'models.normal': 'operator/normal' });
  agent.client.messages.create = async () => { throw new Error('upstream down'); };
  await assert.rejects(() => agent.processMessage(liveTurn()), /upstream down/);
});

// ── Tool-internal / sub-agent calls ────────────────────────────────────────
test('a tool-internal or sub-agent model call never resolves a chatgpt-sub model', async (t) => {
  setModels({ 'models.normal': MODEL, 'models.casual': MODEL, 'models.planner': MODEL, 'models.subagent': MODEL, 'models.learner': MODEL, 'models.recall': MODEL });
  const requests = [];
  const tools = new ToolSystem(
    { plannerAdvisor: { enabled: true, mode: 'adaptive' }, model: MODEL, casualModel: MODEL, normalModel: MODEL, subagentModel: MODEL, learnerModel: MODEL },
    logger(),
    null,
    null,
    { messages: { create: async (request) => { requests.push(request); return textResponse('{}'); } } },
  );
  tools._sessions = { getHistory: () => [] };
  t.after(() => setModels({}));

  // A delegated sub-agent never runs on the reserved prefix.
  assert.throws(
    () => tools._subagentModel(MODEL, { modelRoutingOverride: { config: { models: { subagent: MODEL, normal: MODEL } } } }),
    /No non-subscription model is configured for a delegated sub-agent/
  );
  const subagentTools = new ToolSystem(
    { plannerAdvisor: { enabled: false }, model: 'operator/model', subagentModel: MODEL, normalModel: MODEL },
    logger(), null, null, null,
  );
  assert.equal(subagentTools._subagentModel(MODEL, {}), 'operator/model');
  assert.equal(isSub(subagentTools._subagentModel(null, {})), false);

  // Tool-internal tier resolution never returns a reserved model either: with
  // only reserved models configured it fails loudly, otherwise it substitutes.
  for (const tier of ['casual', 'normal', 'planner', 'subagent', 'learner', 'recall']) {
    assert.throws(() => tools._modelForTier(tier, {}), /No non-subscription model is configured/, tier);
    const resolved = subagentTools._modelForTier(tier, {});
    assert.equal(isSub(resolved), false, `${tier}: a tool-internal call may never use chatgpt-sub`);
  }

  // The planner-advice tool refuses outright on a chatgpt-sub turn...
  tools._sessionContexts = new Map([[SIDE_KEY, {
    platform: 'web',
    trigger: 'dm',
    authProfile: 'personal',
    subscriptionGate: { userId: SUB_USER, platform: 'web', interactive: true, sessionKey: SIDE_KEY, authProfile: 'personal' },
  }]]);
  const refused = await tools._requestPlannerAdviceTool({ goal: 'ship it', current_blocker: 'stuck' });
  assert.equal(refused.reason, 'subscription_turn');
  assert.equal(refused.blocked, true);
  assert.deepEqual(requests, [], 'the planner model must never be called from a chatgpt-sub turn');

  // ...and on an ordinary session it runs on a substituted, non-reserved model.
  const controlRequests = [];
  const controlTools = new ToolSystem(
    { plannerAdvisor: { enabled: true, mode: 'adaptive' }, model: 'operator/model', plannerModel: 'operator/planner', normalModel: 'operator/normal' },
    logger(),
    null,
    null,
    { messages: { create: async (request) => { controlRequests.push(request); return textResponse('{}'); } } },
  );
  controlTools._sessions = { getHistory: () => [] };
  controlTools._sessionContexts = new Map([['channel:discord:1', { platform: 'discord', trigger: 'dm', authProfile: 'personal' }]]);
  await controlTools._requestPlannerAdviceTool({ goal: 'ship it', current_blocker: 'stuck' });
  assert.equal(controlRequests.length, 1);
  assert.equal(isSub(controlRequests[0].model), false, 'the control turn uses an operator model');
  assert.deepEqual(requests, [], 'no reserved model was ever requested by the reserved-only instance');
});
