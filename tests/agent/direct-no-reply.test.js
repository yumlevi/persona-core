'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createChatFlowHarness, textResponse } = require('../support/chat-flow');

test('NO_REPLY to a direct message is retried once and never shown', async () => {
  const harness = createChatFlowHarness({ script: [textResponse('NO_REPLY'), textResponse('Removed the title bar.')] });
  const turn = await harness.send('remove the title above the chat', { platform: 'web', trigger: 'dm' });
  assert.equal(turn.text, 'Removed the title bar.');
  assert.equal(turn.modelRequests.length, 2);
  assert.match(JSON.stringify(turn.modelRequests[1].messages.slice(-1)), /NO_REPLY is not allowed/);
  assert.deepEqual(turn.events.textDeltas, ['Removed the title bar.']);
});

test('if the model stays silent twice the person is told, not left with nothing', async () => {
  const harness = createChatFlowHarness({ script: [textResponse('NO_REPLY'), textResponse('NO_REPLY')] });
  const turn = await harness.send('hi?', { platform: 'web', trigger: 'dm' });
  assert.match(turn.text, /did not produce a reply/);
});
