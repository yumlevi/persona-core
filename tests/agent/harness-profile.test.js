'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const harness = require('../../src/agent/harness-profile');
const { createChatFlowHarness, textResponse } = require('../support/chat-flow');

test('profile is default unless lean is asked for', () => {
  const saved = process.env.SPORE_HARNESS;
  delete process.env.SPORE_HARNESS;
  try {
    assert.equal(harness.isLean({}), false);
    assert.equal(harness.isLean({ harnessProfile: 'lean' }), true);
    assert.equal(harness.isLean({ harnessProfile: 'LEAN ' }), true);
    assert.equal(harness.isLean({ harnessProfile: 'other' }), false);
    process.env.SPORE_HARNESS = 'lean';
    assert.equal(harness.isLean({}), true);
  } finally {
    if (saved === undefined) delete process.env.SPORE_HARNESS; else process.env.SPORE_HARNESS = saved;
  }
});

test('meter line reports step, context, usage and time without advice', () => {
  const line = harness.formatMeter({ step: 3, contextTokens: 24100, contextLimit: 200000, inputTokens: 61000, outputTokens: 2040, elapsedMs: 42300 });
  assert.equal(line, '[meter: step 3 · context 24.1K (12% of 200.0K) · this turn 61.0K in / 2.0K out · 42s elapsed]');
});

test('default profile sends the full tool list and no lean text', async () => {
  const saved = process.env.SPORE_HARNESS;
  delete process.env.SPORE_HARNESS;
  try {
    const h = createChatFlowHarness({ script: [textResponse('hi')] });
    const turn = await h.send('hello', { platform: 'web', trigger: 'dm' });
    const req = turn.modelRequests[0];
    assert.doesNotMatch(JSON.stringify(req), /Nothing else is decided for you/);
    assert.ok(!(req.tools || []).some(t => t.name === 'request_tools'));
  } finally {
    if (saved !== undefined) process.env.SPORE_HARNESS = saved;
  }
});

test('lean profile offers a shell plus the loader, and shows the meter after a tool round', async () => {
  const { toolResponse } = require('../support/chat-flow');
  const h = createChatFlowHarness({
    config: { harnessProfile: 'lean' },
    tools: ['exec', 'read_file', 'graph_query', 'web_search'],
    toolResults: { exec: { output: 'ok' } },
    script: [toolResponse('exec', { command: 'true' }), textResponse('done')],
  });
  const turn = await h.send('hello there', { platform: 'web', trigger: 'dm' });
  const first = turn.modelRequests[0];
  const names = (first.tools || []).map(t => t.name);
  assert.ok(names.includes('request_tools'), 'loader offered');
  assert.ok(names.includes('exec') && names.includes('read_file'), 'shell and files always offered');
  assert.ok(!names.includes('web_search'), 'other schemas wait until asked for');
  assert.match(JSON.stringify(first), /Nothing else is decided for you/);
  assert.match(JSON.stringify(turn.modelRequests[1].messages.slice(-1)), /\[meter: step 1 · context /);
  assert.equal(turn.text, 'done');
});

test('lean profile leaves the end-of-turn guards out', async () => {
  const h = createChatFlowHarness({
    config: { harnessProfile: 'lean' },
    tools: ['exec'],
    script: [textResponse("I'll check on it in ten minutes and report back."), textResponse('second')],
  });
  const turn = await h.send('how is the build', { platform: 'web', trigger: 'dm' });
  assert.equal(turn.modelRequests.length, 1);
});

test('the same reply does draw a guard nudge on the default profile', async () => {
  const saved = process.env.SPORE_HARNESS;
  delete process.env.SPORE_HARNESS;
  try {
    const h = createChatFlowHarness({
      tools: ['exec'],
      script: [textResponse("I'll check on it in ten minutes and report back."), textResponse('second')],
    });
    const turn = await h.send('how is the build', { platform: 'web', trigger: 'dm' });
    assert.equal(turn.modelRequests.length, 2);
  } finally {
    if (saved !== undefined) process.env.SPORE_HARNESS = saved;
  }
});
