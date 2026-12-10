'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createChatFlowHarness, textResponse } = require('../support/chat-flow');

test('a published output limit above the ceiling is not sent to the provider', async () => {
  const harness = createChatFlowHarness({
    script: [textResponse('ok'), textResponse('ok')],
    config: { modelLimits: { 'test-model': { maxTokens: 524288, contextWindow: 1000000 } } },
  });
  const turn = await harness.send('hello');
  assert.equal(turn.modelRequests.at(-1).max_tokens, 128000);
});

test('a published output limit below the ceiling is used as is', async () => {
  const harness = createChatFlowHarness({
    script: [textResponse('ok')],
    config: { modelLimits: { 'test-model': { maxTokens: 32000, contextWindow: 200000 } } },
  });
  const turn = await harness.send('hello');
  assert.equal(turn.modelRequests.at(-1).max_tokens, 32000);
});
