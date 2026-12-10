'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createChatFlowHarness, textResponse, toolResponse } = require('../support/chat-flow');
const { intentOnlyLine, reviewFollowups, reviewIntentOnly } = require('../../src/agent/followup-guard');
const { isConcurrencySafe, shellIsReadonly } = require('../../src/agent/concurrency-safe');
const { truncateToolResultText } = require('../../src/agent/sessions');

const WEB_DM = { platform: 'web', trigger: 'dm' };

test('a bare "do it" does not force a tool chosen from old history', async () => {
  const harness = createChatFlowHarness({
    tools: ['browser', 'exec'],
    script: [textResponse('Registered. sensor.kitchen reads 21.5 C.')],
  });
  harness.sessions.addMessage('s1', 'user', 'can you browse to example.com and check it');
  harness.sessions.addMessage('s1', 'assistant', 'Done, the page loads.');
  harness.sessions.addMessage('s1', 'assistant', 'Next I would register the server. Should I go ahead?');

  const turn = await harness.send('do it', { ...WEB_DM, sessionKey: 's1' });

  assert.equal(turn.text, 'Registered. sensor.kitchen reads 21.5 C.');
  assert.equal(turn.modelRequests[0].tool_choice?.type === 'tool', false);
  assert.equal(turn.result.forcedToolFailure, null);
});

test('a final that only announces work is continued until the work runs', async () => {
  const harness = createChatFlowHarness({
    tools: ['exec'],
    toolResults: { exec: { output: 'registered' } },
    script: [
      textResponse('Yes, starting now. Sorry, I should have been mid-work already.'),
      toolResponse('exec', { command: 'register-server' }),
      textResponse('Registered the server and read one entity.'),
    ],
  });

  const turn = await harness.send('are you doing anything?', WEB_DM);

  assert.deepEqual(turn.toolCalls.map(call => call.name), ['exec']);
  assert.equal(turn.text, 'Registered the server and read one entity.');
  assert.equal(turn.events.status.some(evt => evt.type === 'followup_guard_retry' && evt.reason === 'intent_only'), true);
});

test('the follow-up guard fires once per turn and never loops', async () => {
  const harness = createChatFlowHarness({
    tools: ['exec'],
    script: [textResponse('Checking that now.')],
  });

  const turn = await harness.send('status?', WEB_DM);

  assert.equal(turn.text, 'Checking that now.');
  assert.equal(turn.modelRequests.length, 2);
  assert.equal(turn.events.status.filter(evt => evt.type === 'followup_guard_retry').length, 1);
});

test('answers, questions and offers pass the follow-up guard untouched', async () => {
  const harness = createChatFlowHarness({
    tools: ['exec'],
    script: [textResponse('Yes. It is connected, 77 tools available. Should I go ahead?')],
  });

  const turn = await harness.send('is it connectable?', WEB_DM);

  assert.equal(turn.modelRequests.length, 1);
  assert.equal(turn.events.status.some(evt => evt.type === 'followup_guard_retry'), false);
});

test('follow-up guard classification', () => {
  assert.equal(intentOnlyLine('Checking that now.'), 'Checking that now.');
  assert.equal(intentOnlyLine('Reading the docs is fine for this.'), null);
  assert.equal(intentOnlyLine('Let me look.\n\n- a\n- b'), null);
  assert.ok(reviewIntentOnly({ finalText: 'On it.', toolNames: [] }));
  assert.equal(reviewIntentOnly({ finalText: 'On it.', toolNames: ['schedule_wakeup'] }), null);
  assert.ok(reviewFollowups({ texts: ['The job is running. I will post the results when it finishes.'], toolNames: ['exec'] }));
  assert.equal(reviewFollowups({ texts: ['I will post the results when it finishes.'], toolNames: ['delegate_task'] }), null);
  assert.equal(reviewFollowups({ texts: ['If you want, I can also check the logs.'], toolNames: [] }), null);
});

test('tool results stay intact across iterations of a turn', async () => {
  const big = 'x'.repeat(5000);
  const harness = createChatFlowHarness({
    tools: ['read_file'],
    toolResults: { read_file: { content: big } },
    script: [
      toolResponse('read_file', { path: 'a.txt' }),
      toolResponse('read_file', { path: 'b.txt' }),
      toolResponse('read_file', { path: 'c.txt' }),
      textResponse('Read all three.'),
    ],
  });

  const turn = await harness.send('read the three files', WEB_DM);

  const lastRequest = JSON.stringify(turn.modelRequests[turn.modelRequests.length - 1].messages);
  assert.equal(lastRequest.includes('[COMPRESSED'), false);
  assert.equal(lastRequest.includes('[truncated, was'), false);
  assert.equal(lastRequest.split(big).length - 1, 3);
  const stored = JSON.stringify(turn.history);
  assert.equal(stored.includes('truncated from'), false);
  assert.equal(stored.split(big).length - 1, 3);
});

test('deferred truncation is idempotent and spares near-limit results', () => {
  const long = 'y'.repeat(2000);
  const cut = truncateToolResultText(long, 600);
  assert.equal(cut.length < long.length, true);
  assert.equal(truncateToolResultText(cut, 600), cut);
  const near = 'z'.repeat(650);
  assert.equal(truncateToolResultText(near, 600), near);
});

test('a failed model call falls over to the configured fallback model', async () => {
  const harness = createChatFlowHarness({
    config: { model: 'primary-model', fallbackModels: ['backup-model'] },
    tools: ['exec'],
    script: [textResponse('Answer from the backup.')],
  });
  const seen = [];
  const original = harness.agent._callLLMOnce.bind(harness.agent);
  harness.agent._callLLMOnce = async (systemPrompt, messages, opts = {}) => {
    seen.push(opts.model);
    if (opts.model !== 'backup-model') {
      const err = new Error('upstream exploded');
      err.status = 500;
      throw err;
    }
    return original(systemPrompt, messages, opts);
  };

  const turn = await harness.send('hello there, what is the status of things?', WEB_DM);

  assert.equal(turn.text, 'Answer from the backup.');
  assert.deepEqual(seen.slice(-2), ['primary-model', 'backup-model']);
  assert.equal(turn.events.status.some(evt => evt.type === 'failover' && evt.to === 'backup-model'), true);
});

test('read-only calls are classified per call', () => {
  assert.equal(shellIsReadonly('cat a.txt | grep foo | wc -l'), true);
  assert.equal(shellIsReadonly('echo hi > f'), false);
  assert.equal(shellIsReadonly('ls $(whoami)'), false);
  assert.equal(shellIsReadonly('sed -i s/a/b/ f'), false);
  assert.equal(isConcurrencySafe({ name: 'exec', input: { command: 'git status' } }), true);
  assert.equal(isConcurrencySafe({ name: 'exec', input: { command: 'git status' } }, { localExec: false }), false);
  assert.equal(isConcurrencySafe({ name: 'web_fetch', input: { url: 'https://example.com', method: 'POST' } }), false);
  assert.equal(isConcurrencySafe({ name: 'graph_update', input: {} }), false);
  assert.equal(isConcurrencySafe({ name: 'unknown_tool', input: {} }), false);
});

test('a refusal with no text becomes a visible notice instead of silence', async () => {
  const harness = createChatFlowHarness({
    tools: ['exec'],
    script: [{ content: [], stop_reason: 'refusal', usage: { input_tokens: 1, output_tokens: 0 } }],
  });

  const turn = await harness.send('please answer this question about the thing', WEB_DM);

  assert.match(turn.text, /safety refusal/);
  assert.equal(turn.events.status.some(evt => evt.type === 'model_refusal'), true);
});

test('a refusal falls over to the fallback model when one is configured', async () => {
  const harness = createChatFlowHarness({
    config: { model: 'primary-model', fallbackModels: ['backup-model'] },
    tools: ['exec'],
    script: [textResponse('Answer from the backup.')],
  });
  const original = harness.agent._callLLMOnce.bind(harness.agent);
  harness.agent._callLLMOnce = async (systemPrompt, messages, opts = {}) => {
    if (opts.model !== 'backup-model') return { content: [], stop_reason: 'refusal', usage: { input_tokens: 1, output_tokens: 0 } };
    return original(systemPrompt, messages, opts);
  };

  const turn = await harness.send('please answer this question about the thing', WEB_DM);

  assert.equal(turn.text, 'Answer from the backup.');
  assert.equal(turn.events.status.some(evt => evt.type === 'model_refusal'), false);
});

test('a "fixed" claim after an unchecked edit gets one verify nudge', async () => {
  const harness = createChatFlowHarness({
    tools: ['write_file', 'exec'],
    toolResults: { write_file: { ok: true }, exec: { output: 'ok', exitCode: 0 } },
    script: [
      toolResponse('write_file', { path: '/workspace/web/app/server.js', content: 'fixed' }),
      textResponse('Fixed the crash in the server.'),
      toolResponse('exec', { command: 'node --check /workspace/web/app/server.js' }),
      textResponse('Fixed the crash; node --check passes.'),
    ],
  });

  const turn = await harness.send('the server crashes on start, fix it', WEB_DM);

  assert.deepEqual(turn.toolCalls.map(call => call.name), ['write_file', 'exec']);
  assert.equal(turn.text, 'Fixed the crash; node --check passes.');
  assert.equal(turn.events.status.filter(evt => evt.type === 'verify_nudge').length, 1);
});

test('no verify nudge when the edit was checked or the reply says it is untested', async () => {
  const checked = createChatFlowHarness({
    tools: ['write_file', 'exec'],
    toolResults: { write_file: { ok: true }, exec: { output: 'ok', exitCode: 0 } },
    script: [
      toolResponse('write_file', { path: '/workspace/web/app/server.js', content: 'fixed' }),
      toolResponse('exec', { command: 'node --check /workspace/web/app/server.js' }),
      textResponse('Fixed the crash in the server.'),
    ],
  });
  const a = await checked.send('the server crashes on start, fix it', WEB_DM);
  assert.equal(a.events.status.some(evt => evt.type === 'verify_nudge'), false);

  const hedged = createChatFlowHarness({
    tools: ['write_file'],
    toolResults: { write_file: { ok: true } },
    script: [
      toolResponse('write_file', { path: '/workspace/web/app/server.js', content: 'fixed' }),
      textResponse('I changed the handler, but I have not tested it yet.'),
    ],
  });
  const b = await hedged.send('the server crashes on start, fix it', WEB_DM);
  assert.equal(b.events.status.some(evt => evt.type === 'verify_nudge'), false);
  assert.equal(b.modelRequests.length, 2);
});
