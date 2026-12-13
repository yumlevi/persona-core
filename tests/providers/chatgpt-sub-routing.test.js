'use strict';

/**
 * chatgpt-sub routing — the turn gate, the call-time authorization, the
 * substitution helpers, the deny-by-default settings resolver and the
 * reserved-prefix rules in providers/index.js.
 *
 * Runs both in the isolated layout (<repo>/src + <repo>/tests) and straight
 * from /app, so every core module goes through plugins/core-require.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { coreRequire } = require('../../plugins/core-require');

const profiles = coreRequire('providers/profiles');
const providers = coreRequire('providers/index');
const settings = coreRequire('settings');
const { SessionManager } = coreRequire('agent/sessions');

const {
  CHATGPT_SUB_TIERS,
  CHATGPT_SUB_UNAVAILABLE_MESSAGE,
  getChatgptSubUser,
  isChatgptSubModel,
  isReservedChatgptSubModel,
  normalizeChatgptSubModel,
  isChatgptSubSessionKey,
  withoutSubscriptionModels,
  firstNonSubscriptionModel,
  noNonSubscriptionModelError,
  resolveSubscriptionGate,
  authorizeSubscriptionModel,
} = profiles;

const SUB_USER = 'alice';
process.env.PERSONA_CHATGPT_SUB_USER = SUB_USER;

const MODEL = 'chatgpt-sub/gpt-5';
const OTHER_MODEL = 'chatgpt-sub/gpt-5-codex';
const SIDE_KEY = `webchat:${SUB_USER}:abc123`;
const MAIN_KEY = `dm:${SUB_USER}`;

function logger() {
  return { info() {}, warn() {}, error() {}, debug() {} };
}

function makeSessions(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spore-chatgpt-sub-'));
  const sessions = new SessionManager(
    { dataDir, sessionDbPath: path.join(dataDir, 'sessions.db'), maxSessionMessages: 200 },
    logger(),
    null
  );
  assert.equal(sessions.init(), true);
  t.after(() => {
    try { sessions.close?.(); } catch { /* ignore */ }
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  return sessions;
}

/** A turn as the web gateway builds it for a live foreground chat submit. */
function liveTurn(overrides = {}) {
  return {
    userId: SUB_USER,
    platform: 'web',
    interactive: true,
    trigger: 'dm',
    sessionKey: SIDE_KEY,
    authProfile: 'personal',
    ...overrides,
  };
}

const GATE = {
  userId: SUB_USER,
  platform: 'web',
  interactive: true,
  trigger: 'dm',
  sessionKey: SIDE_KEY,
  authProfile: 'personal',
};

// ── Model-string helpers ───────────────────────────────────────────────────

test('only well-formed chatgpt-sub model ids are canonical, and the allowlist is enforced', () => {
  for (const good of [MODEL, 'chatgpt-sub/gpt-5.1-codex', 'chatgpt-sub/GPT-5', 'chatgpt-sub/0']) {
    assert.equal(isChatgptSubModel(good), true, good);
    assert.equal(normalizeChatgptSubModel(good), good);
  }
  // Surrounding whitespace is trimmed, never kept.
  for (const padded of [`  ${MODEL}  `, `${MODEL}\n`, `\t${MODEL}`]) {
    assert.equal(normalizeChatgptSubModel(padded), MODEL);
  }

  const rejected = [
    'gpt-5',
    'openrouter/gpt-5',
    'chatgpt-sub',
    'chatgpt-sub/',
    'chatgpt-sub//gpt-5',
    'chatgpt-sub/../gpt-5',
    'chatgpt-sub/gpt-5/../../etc',
    'CHATGPT-SUB/gpt-5',
    'chatgpt-sub/gpt 5',
    'chatgpt-sub/-gpt-5',
    `chatgpt-sub/${'a'.repeat(101)}`,
    42,
    {},
    ['chatgpt-sub/gpt-5', 'chatgpt-sub/other'],
    null,
    undefined,
  ];
  for (const bad of rejected) {
    assert.equal(isChatgptSubModel(bad), false, String(bad));
    assert.equal(normalizeChatgptSubModel(bad), null, String(bad));
  }

  // Operator allowlist: only listed models may be authorized.
  assert.equal(normalizeChatgptSubModel(OTHER_MODEL, { allowedModels: [MODEL] }), null);
  assert.equal(normalizeChatgptSubModel(MODEL, { allowedModels: [MODEL] }), MODEL);
  // An empty allowlist means "no operator restriction", not "nothing allowed".
  assert.equal(normalizeChatgptSubModel(OTHER_MODEL, { allowedModels: [] }), OTHER_MODEL);
  assert.equal(normalizeChatgptSubModel(OTHER_MODEL, { allowedModels: null }), OTHER_MODEL);
});

test('the loose reserved detector fails closed on odd model strings', () => {
  for (const odd of [' chatgpt-sub/gpt-5', 'CHATGPT-SUB/gpt-5', 'ChatGPT-Sub/gpt-5', '\tchatgpt-sub/gpt-5\n', 'chatgpt-sub /gpt-5']) {
    assert.equal(isReservedChatgptSubModel(odd), true, JSON.stringify(odd));
  }
  for (const other of ['openrouter/gpt-5', 'gpt-5', 'chatgpt-sub', '/chatgpt-sub', 'xchatgpt-sub/gpt-5', '', null, undefined, 42, {}]) {
    assert.equal(isReservedChatgptSubModel(other), false, String(other));
  }
});

test('substitution helpers drop every reserved model and keep order', () => {
  assert.deepEqual(withoutSubscriptionModels([MODEL, 'op/a', ' CHATGPT-SUB/x', 'op/a', '', null, ' op/b ']), ['op/a', 'op/b']);
  assert.equal(firstNonSubscriptionModel([MODEL, OTHER_MODEL, 'op/a']), 'op/a');
  assert.equal(firstNonSubscriptionModel([MODEL, OTHER_MODEL]), null);
  assert.equal(firstNonSubscriptionModel([]), null);
  assert.equal(firstNonSubscriptionModel(null), null);

  const err = noNonSubscriptionModelError("the 'normal' tier");
  assert.match(err.message, /No non-subscription model is configured for the 'normal' tier/);
  assert.match(err.message, /chatgpt-sub/);
  assert.ok(err.message.includes(CHATGPT_SUB_UNAVAILABLE_MESSAGE));
});

test('session keys the subscription may ever serve are the owner main chat and the owner web chats', () => {
  assert.equal(getChatgptSubUser(), SUB_USER);
  assert.equal(getChatgptSubUser({ chatgptSubUser: null }), null);
  assert.equal(isChatgptSubSessionKey(MAIN_KEY), true);
  assert.equal(isChatgptSubSessionKey(SIDE_KEY), true);
  assert.equal(isChatgptSubSessionKey(`webchat:${SUB_USER}:abcdef`), true);
  assert.equal(isChatgptSubSessionKey(MAIN_KEY, null), false);
  for (const bad of [
    'dm:bob',
    `dm:${SUB_USER}2`,
    'webchat:bob:abc123',
    `webchat:${SUB_USER}:ab`,
    `webchat:${SUB_USER}:ABC123`,
    `webchat:${SUB_USER}:abc_123`,
    `webchat:${SUB_USER}:`,
    `webchat:${SUB_USER}`,
    `channel:cli:${SUB_USER}@proj`,
    'subagent:1',
    'web:chat:abc123',
    '',
    null,
    undefined,
  ]) {
    assert.equal(isChatgptSubSessionKey(bad), false, String(bad));
  }
});

// ── The turn gate ──────────────────────────────────────────────────────────

test('the gate authorizes only the owner on a live foreground web dm of an existing session', (t) => {
  const sessions = makeSessions(t);
  sessions.ensureSession(SIDE_KEY);
  sessions.ensureSession(MAIN_KEY);

  assert.deepEqual(resolveSubscriptionGate(sessions, liveTurn()), GATE);
  assert.deepEqual(
    resolveSubscriptionGate(sessions, liveTurn({ sessionKey: MAIN_KEY })),
    { ...GATE, sessionKey: MAIN_KEY }
  );
  // Fail closed when chatgptSubUser is unset in config.
  assert.equal(resolveSubscriptionGate(sessions, liveTurn({ config: { chatgptSubUser: null } })), null);
  // An omitted auth profile means the default profile, which the session is on.
  assert.equal(resolveSubscriptionGate(sessions, liveTurn({ authProfile: undefined }))?.authProfile, 'personal');

  const denied = [
    { userId: 'bob' },
    { userId: `${SUB_USER}2` },
    { userId: SUB_USER.toUpperCase() },
    { userId: undefined },
    { userId: null },
    { platform: 'cli' },
    { platform: 'discord' },
    { platform: undefined },
    { interactive: false },
    { interactive: 'true' },
    { interactive: 1 },
    { interactive: undefined },
    { trigger: 'wakeup' },
    { trigger: 'mention' },
    { trigger: 'task_result' },
    { trigger: undefined },
    { sessionKey: 'dm:bob' },
    { sessionKey: 'webchat:bob:abc123' },
    { sessionKey: `channel:cli:${SUB_USER}@proj` },
    { sessionKey: 'subagent:1' },
    { sessionKey: '' },
    { sessionKey: undefined },
    { authProfile: 'work' },
  ];
  for (const patch of denied) {
    const label = JSON.stringify(patch);
    assert.equal(resolveSubscriptionGate(sessions, liveTurn(patch)), null, label);
  }

  // Fail closed without a session store, on a broken one, on a missing row and
  // on a turn that carries nothing at all.
  assert.equal(resolveSubscriptionGate(null, liveTurn()), null);
  assert.equal(resolveSubscriptionGate({}, liveTurn()), null);
  assert.equal(resolveSubscriptionGate({ db: { prepare() { throw new Error('boom'); } } }, liveTurn()), null);
  assert.equal(resolveSubscriptionGate(sessions, liveTurn({ sessionKey: `webchat:${SUB_USER}:zzzzzz` })), null);
  assert.equal(resolveSubscriptionGate(sessions, null), null);
  assert.equal(resolveSubscriptionGate(sessions), null);
});

test('a chat on the work profile is gated only for a turn on that same profile', (t) => {
  const sessions = makeSessions(t);
  profiles.setSessionProfile(sessions, SIDE_KEY, 'work');

  assert.equal(resolveSubscriptionGate(sessions, liveTurn({ authProfile: 'personal' })), null);
  assert.equal(resolveSubscriptionGate(sessions, liveTurn({ authProfile: undefined })), null);
  assert.equal(resolveSubscriptionGate(sessions, liveTurn({ authProfile: 'work' }))?.authProfile, 'work');

  // A profile switch after the gate was resolved revokes it.
  const gate = resolveSubscriptionGate(sessions, liveTurn({ authProfile: 'work' }));
  assert.ok(gate);
  profiles.setSessionProfile(sessions, SIDE_KEY, 'personal');
  assert.equal(resolveSubscriptionGate(sessions, gate), null);
});

// ── Call-time authorization ────────────────────────────────────────────────

test('a model is authorized only when this turn routes to it and the allowlist allows it', (t) => {
  const sessions = makeSessions(t);
  sessions.ensureSession(SIDE_KEY);

  assert.deepEqual(
    authorizeSubscriptionModel(sessions, GATE, MODEL, { routedModels: [MODEL, 'op/normal'] }),
    { ...GATE, model: MODEL }
  );

  // (b) the model being sent must be one this turn's routing resolves.
  assert.equal(authorizeSubscriptionModel(sessions, GATE, MODEL, { routedModels: ['op/normal'] }), null);
  assert.equal(authorizeSubscriptionModel(sessions, GATE, OTHER_MODEL, { routedModels: [MODEL] }), null);
  assert.equal(authorizeSubscriptionModel(sessions, GATE, MODEL, { routedModels: [] }), null);
  assert.equal(authorizeSubscriptionModel(sessions, GATE, MODEL, {}), null);
  // A tampered / non-canonical model string is never authorized.
  assert.equal(authorizeSubscriptionModel(sessions, GATE, ' CHATGPT-SUB/gpt-5', { routedModels: [MODEL] }), null);
  assert.equal(authorizeSubscriptionModel(sessions, GATE, 'op/normal', { routedModels: ['op/normal'] }), null);

  // (c) the operator allowlist, re-read at call time.
  assert.equal(authorizeSubscriptionModel(sessions, GATE, MODEL, { routedModels: [MODEL], allowedModels: [MODEL] })?.model, MODEL);
  assert.equal(authorizeSubscriptionModel(sessions, GATE, MODEL, { routedModels: [MODEL], allowedModels: [OTHER_MODEL] }), null);
  assert.equal(authorizeSubscriptionModel(sessions, GATE, MODEL, { routedModels: [MODEL], allowedModels: [] })?.model, MODEL);
  assert.equal(authorizeSubscriptionModel(sessions, GATE, MODEL, { routedModels: [MODEL], allowedModels: null })?.model, MODEL);

  // (a) is re-checked too: another user, another platform, a background turn,
  // another session key or a session whose profile changed.
  assert.equal(authorizeSubscriptionModel(sessions, { ...GATE, userId: 'bob' }, MODEL, { routedModels: [MODEL] }), null);
  assert.equal(authorizeSubscriptionModel(sessions, { ...GATE, platform: 'cli' }, MODEL, { routedModels: [MODEL] }), null);
  assert.equal(authorizeSubscriptionModel(sessions, { ...GATE, interactive: false }, MODEL, { routedModels: [MODEL] }), null);
  assert.equal(authorizeSubscriptionModel(sessions, { ...GATE, trigger: 'wakeup' }, MODEL, { routedModels: [MODEL] }), null);
  assert.equal(authorizeSubscriptionModel(sessions, { ...GATE, sessionKey: 'dm:bob' }, MODEL, { routedModels: [MODEL] }), null);
  assert.equal(authorizeSubscriptionModel(sessions, { ...GATE, authProfile: 'work' }, MODEL, { routedModels: [MODEL] }), null);
  assert.equal(authorizeSubscriptionModel(sessions, null, MODEL, { routedModels: [MODEL] }), null);
  assert.equal(authorizeSubscriptionModel(null, GATE, MODEL, { routedModels: [MODEL] }), null);
  assert.equal(
    authorizeSubscriptionModel({ db: { prepare() { throw new Error('boom'); } } }, GATE, MODEL, { routedModels: [MODEL] }),
    null
  );
});

test('only the casual, normal and planner tiers may ever carry a subscription model', () => {
  assert.deepEqual([...CHATGPT_SUB_TIERS], ['casual', 'normal', 'planner']);
});

// ── Settings: deny by default, opt in explicitly ───────────────────────────

const settingsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spore-chatgpt-sub-settings-'));
process.env.SPORE_DATA_DIR = settingsDir;
settings.boot({ dataDir: settingsDir, settingsDbPath: path.join(settingsDir, 'settings.db'), skipLegacy: true });
process.on('exit', () => { try { fs.rmSync(settingsDir, { recursive: true, force: true }); } catch { /* ignore */ } });

test('settings.modelForTier denies a reserved model by default and opts in explicitly', () => {
  settings.applyPatch({ 'models.normal': MODEL, 'models.casual': 'op/casual' });
  try {
    // Deny by default: the next candidate of the tier chain is used instead.
    assert.equal(settings.modelForTier('normal'), 'op/casual');
    assert.equal(settings.modelForTier('normal', { strict: true }), null);
    // The agent loop opts in and authorizes the turn itself.
    assert.equal(settings.modelForTier('normal', { allowSubscription: true }), MODEL);
    assert.equal(settings.modelForTier('normal', { strict: true, allowSubscription: true }), MODEL);
    // A tier that only reaches the reserved model through its fallback chain
    // is denied too — subagent / learner / recall must never resolve one.
    assert.equal(settings.modelForTier('subagent'), 'op/casual');
    assert.equal(settings.modelForTier('learner'), 'op/casual');
    // The raw candidate list still shows what is configured.
    assert.deepEqual(settings.modelCandidatesForTier('normal'), [MODEL, 'op/casual']);
    // An odd casing is reserved as well, so it can never be routed by accident:
    // the tier falls through to the next non-reserved candidate of its chain.
    settings.applyPatch({ 'models.planner': ' CHATGPT-SUB/gpt-5' });
    assert.equal(settings.modelForTier('planner'), 'op/casual');
    assert.equal(settings.modelForTier('planner', { strict: true }), null);
    assert.equal(settings.isReservedModel(' CHATGPT-SUB/gpt-5'), true);
    assert.equal(settings.modelForTier('planner', { allowSubscription: true }), ' CHATGPT-SUB/gpt-5');
  } finally {
    settings.applyPatch({ 'models.normal': null, 'models.casual': null, 'models.planner': null });
  }
  assert.equal(settings.modelForTier('normal', { allowSubscription: true }), null);
});

// ── Reserved prefix ownership (providers/index.js) ─────────────────────────

function fakeManager(entries, { catchAll = null } = {}) {
  return {
    getProviders: () => entries,
    resolveProviderForModel(model) {
      const raw = String(model || '');
      const slash = raw.indexOf('/');
      if (slash > 0) {
        const prefix = raw.slice(0, slash);
        const hit = entries.find(e => e.prefixes.includes(prefix));
        if (hit) return hit;
      }
      return catchAll;
    },
  };
}

function entry(name, prefixes, factory, extra = {}) {
  return { name, pluginId: `${name}-provider`, prefixes, factory, ...extra };
}

function useManager(t, manager) {
  providers.setProviderManager(manager);
  t.after(() => providers.setProviderManager({ getProviders: () => [], resolveProviderForModel: () => null }));
}

test('the chatgpt-sub prefix is reserved and recognised only in its own position', () => {
  assert.deepEqual([...providers.RESERVED_MODEL_PREFIXES], ['chatgpt-sub']);
  assert.equal(providers.reservedPrefixOf(MODEL), 'chatgpt-sub');
  assert.equal(providers.reservedPrefixOf('chatgpt-sub/'), 'chatgpt-sub');
  assert.equal(providers.isReservedModel(MODEL), true);
  for (const other of ['openrouter/gpt-5', 'gpt-5', 'chatgpt-sub', '/chatgpt-sub', 'xchatgpt-sub/gpt-5', '', null]) {
    assert.equal(providers.reservedPrefixOf(other), null, String(other));
    assert.equal(providers.isReservedModel(other), false, String(other));
  }
});

test('reserved-prefix detection trims and case-folds, so an odd model string fails closed', async (t) => {
  const odd = [
    ' chatgpt-sub/gpt-5',
    'CHATGPT-SUB/gpt-5',
    'ChatGPT-Sub/gpt-5',
    '\tchatgpt-sub/gpt-5\n',
    'chatgpt-sub /gpt-5',
  ];
  for (const model of odd) {
    assert.equal(providers.reservedPrefixOf(model), 'chatgpt-sub', JSON.stringify(model));
    assert.equal(providers.isReservedModel(model), true, JSON.stringify(model));
  }
  for (const other of ['xchatgpt-sub/gpt-5', '/chatgpt-sub', 'chatgpt-sub', 'openrouter/chatgpt-sub/gpt-5', '', null]) {
    assert.equal(providers.reservedPrefixOf(other), null, String(other));
  }

  const calls = [];
  const owner = entry('chatgpt-sub', ['chatgpt-sub'], () => { calls.push('owner'); return { id: 'owner-client' }; });
  const anthropic = entry('anthropic', ['claude'], () => { calls.push('anthropic'); return { id: 'anthropic' }; });

  // With its owner registered, the odd string is still served only by it.
  useManager(t, fakeManager([anthropic, owner]));
  assert.deepEqual(providers.createClientForModel(' CHATGPT-SUB/gpt-5', {}), { id: 'owner-client' });
  assert.equal(providers.detectBackend(' CHATGPT-SUB/gpt-5'), 'chatgpt-sub');
  assert.deepEqual(calls, ['owner']);

  // Without an owner it is refused outright — never the Anthropic default.
  calls.length = 0;
  providers.setProviderManager(fakeManager([anthropic]));
  assert.throws(() => providers.createClientForModel(' CHATGPT-SUB/gpt-5', {}), /reserved 'chatgpt-sub\/' prefix/);
  assert.equal(providers.detectBackend(' CHATGPT-SUB/gpt-5'), 'none');
  assert.deepEqual(calls, []);

  // And a reserved request is never adapted to another provider's model.
  providers.setProviderManager(fakeManager([anthropic, owner]));
  const provider = new providers.MultiProvider({ model: 'claude-opus-4-7', visionFallbackModel: 'claude-haiku-4-5' });
  const params = {
    model: ' CHATGPT-SUB/gpt-5',
    max_tokens: 16,
    messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAA' } }] }],
  };
  assert.equal(provider.resolveRequest(params), params);
  await assert.rejects(
    () => provider.messages.create(params),
    (err) => err.code === 'forbidden' && /requires an interactive authorization/.test(err.message)
  );
  assert.deepEqual(calls, [], 'no client is built at all without a live authorization');
});

test('a reserved model is served by its single owner only — never by a fallback provider', (t) => {
  const calls = [];
  const owner = entry('chatgpt-sub', ['chatgpt-sub'], config => { calls.push(['owner', config]); return { id: 'owner-client' }; });
  const paid = entry('openrouter', ['openrouter'], () => { calls.push(['openrouter']); return { id: 'paid' }; });
  const anthropic = entry('anthropic', ['claude'], () => { calls.push(['anthropic']); return { id: 'anthropic' }; });
  const config = { model: 'claude-opus-4-7', fallbackModels: ['openrouter/gpt-5'] };

  useManager(t, fakeManager([paid, anthropic, owner]));
  assert.deepEqual(providers.createClientForModel(MODEL, config), { id: 'owner-client' });
  assert.deepEqual(calls, [['owner', config]]);
  assert.equal(providers.detectBackend(MODEL, config), 'chatgpt-sub');

  // No owner at all: an error, and no other provider is asked — even one that
  // claims every model string.
  calls.length = 0;
  const catchAll = entry('catch-all', ['everything'], () => { calls.push(['catch-all']); return { id: 'catch-all' }; });
  providers.setProviderManager(fakeManager([paid, anthropic], { catchAll }));
  assert.throws(() => providers.createClientForModel(MODEL, config), /reserved 'chatgpt-sub\/' prefix/);
  assert.throws(() => providers.createClientForModel(MODEL, config), /no such provider is registered/);
  assert.equal(providers.detectBackend(MODEL, config), 'none');
  assert.deepEqual(calls, []);

  // Two owners: a collision is an error, never resolved by preference.
  const second = entry('chatgpt-sub-clone', ['chatgpt-sub'], () => { calls.push(['clone']); return { id: 'clone' }; });
  providers.setProviderManager(fakeManager([owner, second, paid]));
  assert.throws(() => providers.createClientForModel(MODEL, config), /claimed by more than one provider/);
  assert.deepEqual(calls, []);

  // No provider manager at all (pre-plugins boot window) still refuses.
  providers.setProviderManager(null);
  assert.throws(() => providers.createClientForModel(MODEL, config), /reserved/);
  assert.equal(providers.detectBackend(MODEL, config), 'none');
  assert.deepEqual(calls, []);

  // Non-reserved models keep routing exactly as before.
  providers.setProviderManager(fakeManager([paid, anthropic, owner]));
  assert.deepEqual(providers.createClientForModel('openrouter/gpt-5', config), { id: 'paid' });
  assert.deepEqual(providers.createClientForModel('claude-opus-4-7', config), { id: 'anthropic' });
});

// ── Authorization required / stripped (MultiProvider) ──────────────────────

function fakeClient() {
  const calls = [];
  return {
    calls,
    messages: {
      create: async (params, opts) => { calls.push({ kind: 'create', params, opts }); return { content: [] }; },
      stream: (params, opts) => { calls.push({ kind: 'stream', params, opts }); return { on() {}, finalMessage: async () => ({ content: [] }) }; },
    },
  };
}

function makeProvider(t, { allowedModels = null } = {}) {
  const sub = fakeClient();
  const other = fakeClient();
  const manager = fakeManager([
    entry('chatgpt-sub', ['chatgpt-sub'], () => sub),
    entry('fake', ['fake'], () => other),
  ]);
  useManager(t, manager);
  const config = {
    model: 'fake/model-1',
    fallbackModels: ['fake/fallback'],
    visionFallbackModel: 'fake/vision',
    modelLimits: { 'fake/model-1': { capabilities: { tools: false, vision: false } } },
    ...(allowedModels ? { chatgptSubAllowedModels: allowedModels } : {}),
  };
  const provider = new providers.MultiProvider(config);
  return { provider, sub, other, config };
}

const request = (model, extra = {}) => ({
  model,
  max_tokens: 16,
  system: [{ type: 'text', text: 'sys' }],
  messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  ...extra,
});

test('a reserved model is refused without a live authorizeInteractive callback', async (t) => {
  const { provider, sub } = makeProvider(t);

  for (const opts of [undefined, null, {}, { authorizeInteractive: true }, { authorizeInteractive: 'yes' }, { authorizeInteractive: null }]) {
    await assert.rejects(
      () => provider.messages.create(request(MODEL), opts),
      (err) => err.code === 'forbidden' && /requires an interactive authorization/.test(err.message)
    );
    assert.throws(
      () => provider.messages.stream(request(MODEL), opts),
      (err) => err.code === 'forbidden'
    );
  }
  assert.deepEqual(sub.calls, [], 'the owning provider must never be called without authorization');

  // With a live callback the call goes through and the callback is handed to
  // the owning client untouched.
  const authorizeInteractive = () => ({ ok: true });
  const created = await provider.messages.create(request(MODEL), { authorizeInteractive });
  assert.deepEqual(created, { content: [] });
  assert.equal(sub.calls.length, 1);
  assert.equal(sub.calls[0].kind, 'create');
  assert.equal(sub.calls[0].opts.authorizeInteractive, authorizeInteractive);
  assert.equal(sub.calls[0].params.model, MODEL);

  const streamed = provider.messages.stream(request(MODEL), { authorizeInteractive });
  assert.equal(typeof streamed.finalMessage, 'function');
  assert.equal(sub.calls.length, 2);
  assert.equal(sub.calls[1].kind, 'stream');
  assert.equal(sub.calls[1].opts.authorizeInteractive, authorizeInteractive);
});

test('authorizeInteractive is stripped from every non-reserved model call', async (t) => {
  const { provider, other, sub } = makeProvider(t);
  const authorizeInteractive = () => ({ ok: true });

  await provider.messages.create(request('fake/model-1'), { authorizeInteractive, signal: 'sig' });
  assert.equal(other.calls.length, 1);
  assert.equal(Object.prototype.hasOwnProperty.call(other.calls[0].opts, 'authorizeInteractive'), false);
  assert.equal(other.calls[0].opts.signal, 'sig');

  provider.messages.stream(request('fake/model-1'), { authorizeInteractive });
  assert.equal(other.calls.length, 2);
  assert.equal(Object.prototype.hasOwnProperty.call(other.calls[1].opts, 'authorizeInteractive'), false);

  // A reserved model never reaches the non-reserved client, authorized or not.
  await provider.messages.create(request(MODEL), { authorizeInteractive });
  assert.equal(other.calls.length, 2);
  assert.equal(sub.calls.length, 1);
});

test('a reserved request is served exactly as asked — no tool stripping, no modality swap', (t) => {
  const { provider } = makeProvider(t);
  const params = request(MODEL, {
    tools: [{ name: 'exec', input_schema: { type: 'object' } }],
    tool_choice: { type: 'tool', name: 'exec' },
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: 'look' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAA' } },
      ],
    }],
  });
  assert.equal(provider.resolveRequest(params), params, 'reserved params must be returned unchanged');
  assert.equal(provider.resolveModel(params), MODEL);

  // Control: the same shape on a non-reserved model is adapted as usual.
  const ordinary = { ...params, model: 'fake/model-1' };
  const adapted = provider.resolveRequest(ordinary);
  assert.notEqual(adapted, ordinary);
  assert.equal(adapted.model, 'fake/vision');
});
