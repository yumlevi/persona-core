'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { PluginAPI } = require('../../src/plugins/api');
const { coreRequire } = require('../../plugins/core-require');
const providers = coreRequire('providers');
const plugin = require('../../plugins/codex-sub');
const client = require('../../plugins/codex-sub/lib/client');
const manifest = require('../../plugins/codex-sub/spore.plugin.json');
const SUB_USER = 'alice';
const model = 'chatgpt-sub/gpt-test';
const req = { model, max_tokens: 4096, messages: [{ role: 'user', content: 'hi' }] };
const ctx = { userId: SUB_USER, interactive: true, authProfile: 'personal', sessionKey: `dm:${SUB_USER}`, platform: 'web', model };
const opts = { authorizeInteractive: () => ctx };
const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'YQ==' } };
const tools = [{ name: 'read_file', description: 'Read', input_schema: { type: 'object' }, cache_control: { type: 'ephemeral' } }];
function fixture(t, profile = 'personal', { chatgptSubUser = SUB_USER } = {}) {
  const api = new PluginAPI(manifest.id, manifest, { config: { chatgptSubUser } }, { debug() {}, info() {} });
  const state = { auth_profile: profile };
  api.getSessions = () => ({ db: { prepare: () => ({ get: key => key === `dm:${SUB_USER}` ? state : null }) } });
  plugin.register(api);
  const entry = api.getProviders().find(e => e.name === 'chatgpt-sub');
  assert.deepEqual(entry.prefixes, ['chatgpt-sub']);
  const run = t.mock.method(client, 'runChat', async ({ authorize, onText, signal }) => {
    if (signal.aborted) throw new client.ClientError('aborted');
    assert(authorize());
    onText?.('Hello'); onText?.('!');
    return { text: 'Hello!', usage: { inputTokens: 12, cachedInputTokens: 3, outputTokens: 5 } };
  });
  const { messages } = entry.factory(profile === 'work' ? { _profileScoped: true, _profile: profile } : {});
  return { messages, state, entry, run };
}

test('real plugin + MultiProvider: synchronous stream API, text/events, final message and usage', async t => {
  const { entry, run } = fixture(t);
  providers.setProviderManager({ resolveProviderForModel: id => id === model ? entry : null, getProviders: () => [entry] });
  t.after(() => providers.setProviderManager(null));
  const host = new providers.MultiProvider({ model, modelLimits: { [model]: { capabilities: { vision: true, tools: true } } } });
  const s = host.messages.stream({ ...req, _profile: 'personal', _usageMeta: { source: 'agent' } }, opts);
  const chunks = [], events = [];
  let ended = false;
  s.on('text', d => chunks.push(d)).on('event', e => events.push(e.type)).on('end', () => { ended = true; });
  const msg = await s.finalMessage();
  assert.equal(msg.stop_reason, 'end_turn');
  assert.equal(msg.content[0].text, 'Hello!');
  assert.deepEqual(msg.usage, { input_tokens: 9, cache_read_input_tokens: 3, output_tokens: 5 });
  assert.deepEqual(chunks, ['Hello', '!']);
  assert.deepEqual(events, ['content_block_start', 'content_block_delta', 'content_block_delta', 'content_block_stop']);
  assert(ended);
  await assert.rejects(host.messages.create({ ...req, _usageMeta: ctx }), { code: 'forbidden' });
  assert.equal(run.mock.callCount(), 1);
});

test('missing, forged, background, mismatched and expired contexts cannot reuse a cached client', async t => {
  const { messages, state, run } = fixture(t);
  for (const patch of [{ userId: 'other' }, { interactive: false }, { platform: 'cli' }, { platform: 'worker' },
    { sessionKey: 'dm:other' }, { sessionKey: `webchat:${SUB_USER}:absent` }, { authProfile: 'work' }, { model: 'other' }]) {
    await assert.rejects(messages.create(req, { authorizeInteractive: () => ({ ...ctx, ...patch }) }), { code: 'forbidden' });
  }
  await assert.rejects(messages.create({ ...req, ...ctx }, ctx), { code: 'forbidden' });
  state.auth_profile = 'work';
  await assert.rejects(messages.stream(req, opts).finalMessage(), { code: 'forbidden' });
  assert.equal(run.mock.callCount(), 0);
});

test('fails closed when chatgptSubUser is unset', async t => {
  const { messages, run } = fixture(t, 'personal', { chatgptSubUser: null });
  await assert.rejects(messages.create(req, opts), { code: 'forbidden' });
  assert.equal(run.mock.callCount(), 0);
});

test('work uses its own session context, including re-check after tool return', async t => {
  const { messages, state, run } = fixture(t, 'work');
  const work = { authorizeInteractive: () => ({ ...ctx, authProfile: 'work' }) };
  assert.equal((await messages.create(req, work)).stop_reason, 'end_turn');
  run.mock.mockImplementation(async () => { state.auth_profile = 'personal'; return { text: 'private' }; });
  await assert.rejects(messages.create(req, work), { code: 'forbidden' });
});

test('translate history by role, retain inline images and replay only a host tool result', async t => {
  const { messages, run } = fixture(t);
  const call = { id: 'c1', name: 'read_file', input: { path: 'p' } };
  run.mock.mockImplementationOnce(async () => ({ text: '', call }));
  const events = [];
  const s = messages.stream({ ...req, tools }, opts).on('event', e => events.push(e));
  const first = await s.finalMessage();
  assert.equal(first.stop_reason, 'tool_use');
  assert.deepEqual(first.content, [{ type: 'tool_use', ...call }]);
  assert.equal(events[0].content_block.name, 'read_file');
  await messages.create({ model, tools, system: [{ type: 'text', text: 'Persona', cache_control: {} }], messages: [
    { role: 'user', content: [image, { type: 'text', text: 'abc' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'checking' }, ...first.content] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: 'result' }, image] },
  ] }, opts);
  const { chat } = run.mock.calls[1].arguments[0];
  assert.equal(chat.tools[0].name, 'persona_read_file');
  assert.deepEqual(chat.history.map(i => i.role || i.type), ['developer', 'user', 'assistant', 'function_call', 'function_call_output']);
  assert.equal(chat.history[3].arguments, '{"path":"p"}');
  assert.equal(chat.history[4].output[0].text, 'result');
  assert.equal(chat.input[0].url, 'data:image/png;base64,YQ==');
  assert.equal(chat.input[0].url, chat.history[1].content[0].image_url);
});

test('unsupported inputs fail explicitly; no provider or tool fallback', async t => {
  const { messages, run } = fixture(t);
  for (const patch of [{ tool_choice: { type: 'tool', name: 'read_file' } }, { tools: [...tools, ...tools] },
    { model: 'openai/api' }, { stream: true }, { temperature: 1 }, { reasoning_effort: 'ultra' },
    ...[{ type: 'audio' }, { type: 'video' }, { type: 'file' }, { type: 'image', source: { type: 'url' } },
      { type: 'tool_result', tool_use_id: 'unknown', content: 'test' }].map(b => ({ messages: [{ role: 'user', content: [b] }] }))]) {
    const r = { ...req, ...patch };
    await assert.rejects(messages.create(r, { authorizeInteractive: () => ({ ...ctx, model: r.model }) }), { code: 'unsupported' });
  }
  assert.equal(run.mock.callCount(), 0);
});

test('host effort levels map onto wire values the provider accepts', async t => {
  const { entry, messages, run } = fixture(t);
  const wire = effort => entry.applyReasoningEffort({ model }, model, effort);
  // `/effort max` (and `xhigh`, which normalizes to it) has no Codex
  // equivalent: it must not reach translate() and kill every turn.
  assert.equal(wire('max').reasoning_effort, 'high');
  assert.equal(wire('MAX').reasoning_effort, 'high');
  assert.equal(wire('xhigh').reasoning_effort, 'xhigh');
  assert.equal(wire('off').reasoning_effort, 'none');
  for (const level of ['none', 'minimal', 'low', 'medium', 'high']) {
    assert.equal(wire(level).reasoning_effort, level);
  }
  // An effort this provider cannot express is dropped, never sent.
  assert.equal(Object.prototype.hasOwnProperty.call(wire('ultra'), 'reasoning_effort'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(wire(undefined), 'reasoning_effort'), false);

  // End to end through the host hook: a pinned chat on /effort max still runs.
  providers.setProviderManager({ resolveProviderForModel: id => id === model ? entry : null, getProviders: () => [entry] });
  t.after(() => providers.setProviderManager(null));
  const host = new providers.MultiProvider({ model });
  const reqMax = providers.applyReasoningEffortViaPlugin({ ...req }, model, 'max');
  assert.equal(reqMax.reasoning_effort, 'high');
  await host.messages.create(reqMax, opts);
  assert.equal(run.mock.calls.at(-1).arguments[0].chat.effort, 'high');

  // A raw effort the provider does not support is still refused outright.
  await assert.rejects(host.messages.create({ ...req, reasoning_effort: 'ultra' }, opts), { code: 'unsupported' });
});

test('stream abort emits end once', async t => {
  const { messages } = fixture(t);
  const end = t.mock.fn();
  const s = messages.stream(req, opts).on('end', end);
  s.abort();
  await assert.rejects(s.finalMessage(), { name: 'AbortError' });
  assert.equal(end.mock.callCount(), 1);
});
