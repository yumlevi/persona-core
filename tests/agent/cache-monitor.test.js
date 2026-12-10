'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const cacheMonitor = require('../../src/agent/cache-monitor');
const { createChatFlowHarness, textResponse } = require('../support/chat-flow');

function request(overrides = {}) {
  return {
    model: 'model-a',
    tools: [{ name: 'exec' }],
    system: [{ type: 'text', text: 'static rules', cache_control: { type: 'ephemeral' } }, { type: 'text', text: 'turn context 1' }],
    messages: [
      { role: 'user', content: 'first question' },
      { role: 'assistant', content: 'first answer' },
      { role: 'user', content: 'second question' },
    ],
    ...overrides,
  };
}

const WARM = { input_tokens: 500, cache_read_input_tokens: 19500, cache_creation_input_tokens: 0 };
const COLD = { input_tokens: 500, cache_read_input_tokens: 0, cache_creation_input_tokens: 19500 };

test('a warm call reports its hit rate and no break', () => {
  cacheMonitor.reset();
  cacheMonitor.record('s', cacheMonitor.snapshot('s', request()), COLD);
  const result = cacheMonitor.record('s', cacheMonitor.snapshot('s', request()), WARM);
  assert.equal(result.cold, false);
  assert.equal(Math.round(result.hitRate * 100), 98);
  assert.equal(result.reason, undefined);
});

test('a cold call names the first component that changed', () => {
  const cases = [
    ['model', { model: 'model-b' }],
    ['tools', { tools: [{ name: 'exec' }, { name: 'browser' }] }],
    ['system', { system: [{ type: 'text', text: 'different static rules' }] }],
  ];
  for (const [reason, change] of cases) {
    cacheMonitor.reset();
    cacheMonitor.record('s', cacheMonitor.snapshot('s', request()), COLD);
    const result = cacheMonitor.record('s', cacheMonitor.snapshot('s', request(change)), COLD);
    assert.equal(result.reason, reason);
  }
});

test('a rewritten earlier message is reported as a history break with its index', () => {
  cacheMonitor.reset();
  cacheMonitor.record('s', cacheMonitor.snapshot('s', request()), COLD);
  const changed = request();
  changed.messages[1] = { role: 'assistant', content: 'first answer... [truncated, was 9000 chars]' };
  changed.messages.push({ role: 'assistant', content: 'second answer' });
  const result = cacheMonitor.record('s', cacheMonitor.snapshot('s', changed), COLD);
  assert.equal(result.reason, 'history');
  assert.equal(result.changedAt, 1);
  assert.equal(result.messageCount, 4);
});

test('per-turn context, cache markers and appended messages are not breaks', () => {
  cacheMonitor.reset();
  const first = cacheMonitor.snapshot('s', request());
  const next = request({ system: [{ type: 'text', text: 'static rules' }, { type: 'text', text: 'turn context 2' }] });
  next.messages[2] = { role: 'user', content: [{ type: 'text', text: 'second question', cache_control: { type: 'ephemeral' } }] };
  const second = cacheMonitor.snapshot('s', next);
  assert.equal(first.system, second.system);
  assert.equal(first.messages[0], second.messages[0]);
});

test('an idle gap past the cache lifetime is reported as expiry', () => {
  cacheMonitor.reset();
  const first = cacheMonitor.snapshot('s', request());
  cacheMonitor.record('s', first, COLD);
  const later = cacheMonitor.snapshot('s', request());
  later.at = first.at + cacheMonitor.TTL_MS + 1000;
  assert.equal(cacheMonitor.record('s', later, COLD).reason, 'ttl_expired');
});

test('a first call and small prompts are never counted as breaks', () => {
  cacheMonitor.reset();
  const first = cacheMonitor.record('s', cacheMonitor.snapshot('s', request()), COLD);
  assert.equal(first.reason, 'first_call');
  const small = cacheMonitor.record('t', cacheMonitor.snapshot('t', request()), { input_tokens: 300 });
  assert.equal(small.cold, false);
  assert.equal(cacheMonitor.stats().coldCalls, 0);
  assert.equal(cacheMonitor.stats().calls, 2);
});

test('the agent loop records cache usage for each model call', async () => {
  cacheMonitor.reset();
  const harness = createChatFlowHarness({
    tools: ['exec'],
    script: [textResponse('ok', { usage: { input_tokens: 400, output_tokens: 5, cache_read_input_tokens: 9600, cache_creation_input_tokens: 0 } })],
  });

  const turn = await harness.send('hello there, how are things going today?', { platform: 'web', trigger: 'dm' });

  const evt = turn.events.status.find(e => e.type === 'context:cache');
  assert.ok(evt, 'expected a context:cache status event');
  assert.equal(evt.hitRate, 96);
  assert.equal(cacheMonitor.stats().calls, 1);
  assert.equal(cacheMonitor.stats().cacheReadTokens, 9600);
});
