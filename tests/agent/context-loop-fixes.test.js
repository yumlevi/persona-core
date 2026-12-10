'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { AgentLoop } = require('../../src/agent/loop');
const { SessionManager, messageRowId, attachMessageRowId } = require('../../src/agent/sessions');
const { createChatFlowHarness, textResponse, toolResponse } = require('../support/chat-flow');

function logger() {
  return { info() {}, warn() {}, error() {}, debug() {} };
}

function makeSessions(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spore-ctx-loop-fixes-'));
  const sessions = new SessionManager({
    dataDir,
    sessionDbPath: path.join(dataDir, 'sessions.db'),
    maxSessionMessages: 200,
  }, logger(), null);
  assert.equal(sessions.init(), true);
  t.after(() => {
    try { sessions.close?.(); } catch {}
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
  });
  return sessions;
}

function seedConversation(sessions, key, turns) {
  for (let i = 0; i < turns; i++) {
    sessions.addMessage(key, 'user', `question ${i}: ${'investigate the context loop pressure behavior '.repeat(50)}`);
    sessions.addMessage(key, 'assistant', `answer ${i}: ${'checked the compaction path and measurements '.repeat(50)}`);
  }
}

test('compactionThreshold includes systemTokens when softBudget is message-only, and pressure banners divide by compactionThreshold', async (t) => {
  const sessions = makeSessions(t);
  const key = 'web:budget-math';
  // Big system prompt (~5000 tokens), softBudget 6000 (msg-only), hardCeiling 20000.
  // Before the fix: compactionThreshold = Math.min(6000, 20000) = 6000, so with
  // systemTokens ~5000 + msgTokens ~1500 = 6500 (> 5400 = 90% of 6000), URGENT
  // fired immediately on a fresh turn!
  // After the fix: compactionThreshold = Math.min(6000 + ~5000, 20000) = ~11000,
  // so 6500 tokens is ~59% (no caution/urgent warning).
  const bigPrompt = 'You are an assistant. ' + 'System guideline text. '.repeat(760);
  const harness = createChatFlowHarness({
    sessions,
    prompt: bigPrompt,
    config: {
      model: 'small-window-model',
      normalModel: 'small-window-model',
      casualModel: 'small-window-model',
      plannerModel: 'small-window-model',
      modelLimits: { 'small-window-model': { contextWindow: 30000, compactAt: 20000 } },
      complexMessageBudget: 6000,
      casualMessageBudget: 6000,
      compactTokenThreshold: 20000,
      learningMode: 'disabled',
      idleCompactionDelayMs: 3600000,
    },
    tools: ['exec'],
    toolResults: { exec: () => ({ output: 'short ok result' }) },
    script: [
      toolResponse('exec', { command: 'echo ok' }),
      textResponse('Done cleanly without spurious pressure warnings.'),
    ],
  });
  t.after(() => harness.agent._idleCompactReset(key));

  const turn = await harness.send(
    'please run echo ok and report the result ' + 'detail '.repeat(250),
    { platform: 'web', trigger: 'dm', sessionKey: key },
  );

  assert.equal(turn.text, 'Done cleanly without spurious pressure warnings.');
  const sent = JSON.stringify(turn.modelRequests.map(r => r.messages));
  assert.equal(sent.includes('CONTEXT PRESSURE'), false, 'must not trigger caution below 70% of softBudget + systemTokens');
  assert.equal(sent.includes('CONTEXT CRITICAL'), false, 'must not trigger critical below 90% of softBudget + systemTokens');

  // Seed ~12000 msg tokens (still well below default complexBudget=40000 when
  // contextWindow=200000 and below hardCeiling=40000, wait: set contextWindow
  // via modelLimits so ctxScaledComplex = 20% * 20000 = 4000 <= complexFloor=6000).
  const key2 = 'web:budget-banner-pct';
  const harness2 = createChatFlowHarness({
    sessions,
    prompt: bigPrompt,
    config: {
      model: 'small-window-model',
      normalModel: 'small-window-model',
      casualModel: 'small-window-model',
      plannerModel: 'small-window-model',
      modelLimits: { 'small-window-model': { contextWindow: 30000, compactAt: 28000 } },
      complexMessageBudget: 6000,
      casualMessageBudget: 6000,
      compactTokenThreshold: 28000,
      learningMode: 'disabled',
      idleCompactionDelayMs: 3600000,
    },
    tools: ['exec'],
    toolResults: { exec: () => ({ output: 'ok' }) },
    script: [
      toolResponse('exec', { command: 'echo check' }),
      textResponse('Checked.'),
    ],
  });
  t.after(() => harness2.agent._idleCompactReset(key2));
  // With contextWindow=30000: ctxScaledComplex=6000, softBudget=6000,
  // systemTokens~5000, compactionThreshold=min(6000+5000, 28000)=11000.
  // Seed ~4500 msg tokens so total ~9500 (~86% of 11000, caution zone),
  // whereas dividing by hardCeiling (28000) would have reported ~34%!
  sessions.addMessage(key2, 'user', 'context block '.repeat(1100));
  sessions.addMessage(key2, 'assistant', 'noted context.');

  const turn2 = await harness2.send(
    'please run echo check on the repository and verify the build output right now',
    { platform: 'web', trigger: 'dm', sessionKey: key2 },
  );
  assert.equal(turn2.text, 'Checked.');
  const lastReqStr = JSON.stringify(turn2.modelRequests.at(-1).messages);
  const match = lastReqStr.match(/CONTEXT PRESSURE: (\d+)% of context used/);
  assert.ok(match, `expected CONTEXT PRESSURE banner in tool result, got: ${lastReqStr.slice(-300)}`);
  const pct = Number(match[1]);
  assert.ok(pct >= 70 && pct <= 95, `expected percentage against compactionThreshold (~70-95%), got ${pct}%`);
});

test('idle compaction skips persisting summary/checkpoint if a live turn starts while summarizer is awaited', async (t) => {
  const sessions = makeSessions(t);
  const key = 'web:idle-race';
  seedConversation(sessions, key, 40);

  let releaseSummarizer;
  const summarizerStarted = new Promise((resolve) => {
    releaseSummarizer = resolve;
  });
  let finishSummarizer;
  const summarizerBlocker = new Promise((resolve) => {
    finishSummarizer = resolve;
  });

  const agent = new AgentLoop(
    { learningMode: 'disabled', idleCompactionDelayMs: 3600000 },
    logger(),
    null,
    sessions,
    null,
    {
      summarizeForCompaction: async () => {
        releaseSummarizer();
        await summarizerBlocker;
        return 'STALE IDLE SUMMARY';
      },
      extractAndLearn: async () => ({}),
      setLLMBusy() {},
    },
  );
  t.after(() => agent._idleCompactReset(key));

  agent._rememberSessionBudget(key, { softBudget: 15000, systemTokens: 1000, hardCeiling: 100000 });

  // Kick off idle compaction; it will pause inside summarizeForCompaction.
  const idlePromise = agent._idleCompactFire(key);
  await summarizerStarted;

  // Simulate a new live turn arriving while the idle summarizer is still in flight.
  agent._idleCompactReset(key);
  agent._compactionSummaries = new Map([[key, 'LIVE TURN SUMMARY']]);

  // Let the idle summarizer resolve.
  finishSummarizer();
  const res = await idlePromise;

  assert.equal(res.compacted, false);
  assert.equal(res.reason, 'turn started during compaction');
  assert.equal(agent._compactionSummaries.get(key), 'LIVE TURN SUMMARY', 'must not overwrite live turn summary');
  assert.equal(sessions.getCompactionCheckpoint(key), null, 'must not save stale idle checkpoint');
});

test('base64 image payloads use fixed token estimate in _compactHistory and _trimMessagesToTokenBudget', async () => {
  const agent = new AgentLoop({ learningMode: 'disabled' }, logger(), null, null, null, {
    summarizeForCompaction: async () => 'SUMMARY: prior messages',
    extractAndLearn: async () => ({}),
  });

  // ~600 KB base64 payload (~170k raw chars/3.5 tokens if JSON.stringified naively,
  // but ~1600 tokens when accounted via _messageTokenText).
  const fakeBase64 = 'A'.repeat(600 * 1024);
  const imageMsg = {
    role: 'user',
    content: [
      { type: 'tool_result', tool_use_id: 't_img', content: 'image loaded' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: fakeBase64 } },
    ],
  };

  // Build history: head (2) + middle (6 normal msgs + 1 image pair) + tail (2).
  // Total real token count is small (~2.5k tokens); target budget is 8000 tokens.
  const messages = [
    { role: 'user', content: 'start session' },
    { role: 'assistant', content: 'ready' },
    { role: 'user', content: 'step 1 details' },
    { role: 'assistant', content: 'step 1 done' },
    { role: 'user', content: 'step 2 details' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 't_img', name: 'view_image', input: { path: 'shot.png' } }] },
    imageMsg,
    { role: 'assistant', content: 'I see the screenshot clearly.' },
    { role: 'user', content: 'what is in the top bar?' },
    { role: 'assistant', content: 'The top bar shows the status badge.' },
  ];

  // _trimMessagesToTokenBudget with a generous 8000-token target must keep the
  // image chunk and tail intact instead of wiping everything due to 170k raw chars.
  const trimmed = agent._trimMessagesToTokenBudget(messages, 8000);
  assert.equal(trimmed.length, messages.length, 'trim should keep all messages when image is counted as ~1600 tokens');
  assert.ok(trimmed.some(m => Array.isArray(m.content) && m.content.some(b => b.type === 'image')));

  // _compactHistory with an 8000-token target should also keep the recent middle
  // including the image message rather than dropping everything into toDrop.
  const compacted = await agent._compactHistory('session:img-compact', messages, 8000);
  assert.equal(compacted.length, messages.length, 'compaction should not drop messages under budget because of base64 bytes');
});

test('sessions.addMessage returns row id and in-turn messages carry [ROW_ID] so long single-turn mid-turn compaction persists a checkpoint', async (t) => {
  const sessions = makeSessions(t);
  const key = 'web:single-turn-checkpoint';

  const id1 = sessions.addMessage(key, 'user', 'hello');
  const id2 = sessions.addMessage(key, 'assistant', 'hi there');
  assert.ok(Number.isInteger(id1) && id1 > 0);
  assert.ok(Number.isInteger(id2) && id2 > id1);
  assert.equal(sessions.addMessage(key, 'assistant', 'NO_REPLY'), undefined);

  const attached = attachMessageRowId({ role: 'user', content: 'x' }, id1);
  assert.equal(messageRowId(attached), id1);

  // Run a fresh session (no pre-turn history at all) with a long multi-step
  // tool turn that forces mid-turn compaction. Because every in-turn assistant
  // and tool_result message now carries [ROW_ID], _saveCompactionCheckpoint
  // must succeed even when compacting past all pre-turn history.
  const freshKey = 'web:fresh-long-turn';
  const steps = 10;
  const script = [];
  for (let i = 0; i < steps; i++) {
    script.push(toolResponse('exec', { command: `cat chunk-${i}.log` }, { id: `toolu_chunk_${i}` }));
  }
  script.push(textResponse('Finished inspecting all chunks.'));

  let n = 0;
  const harness = createChatFlowHarness({
    sessions,
    learner: {
      summarizeForCompaction: async () => 'SUMMARY: inspected early log chunks in single turn.',
      extractAndLearn: async () => ({}),
      extractBatchAndLearn: async () => ({}),
      setLLMBusy() {},
    },
    config: {
      compactTokenThreshold: 12000,
      complexMessageBudget: 12000,
      casualMessageBudget: 12000,
      learningMode: 'disabled',
      idleCompactionDelayMs: 3600000,
    },
    tools: ['exec'],
    toolResults: {
      exec: () => ({ output: `chunk ${n++}: ${'log line with useful diagnostic detail '.repeat(800)}` }),
    },
    script,
  });
  t.after(() => harness.agent._idleCompactReset(freshKey));

  const turn = await harness.send('read all chunks and summarize', {
    platform: 'web',
    trigger: 'dm',
    sessionKey: freshKey,
  });
  assert.equal(turn.text, 'Finished inspecting all chunks.');

  const checkpoint = sessions.getCompactionCheckpoint(freshKey);
  assert.ok(checkpoint, 'mid-turn compaction in a fresh session must persist a checkpoint via in-turn [ROW_ID]');
  assert.ok(checkpoint.uptoId > 0);
  assert.match(checkpoint.summaryMessage, /SUMMARY: inspected early log chunks/);
});

test('_callLLMOnce passes resolved per-call model to wrapSystemPromptForModel and applies reasoningEffort / reasoningEffortDefault', async () => {
  const providers = require('../../src/providers');
  const origWrap = providers.wrapSystemPromptForModel;
  const wrappedModels = [];
  providers.wrapSystemPromptForModel = (system, model, cfg) => {
    wrappedModels.push(model);
    return origWrap(system, model, cfg);
  };

  try {
    const capturedRequests = [];
    const { EventEmitter } = require('node:events');
    const client = {
      resolveRequest: (req) => ({ ...req }),
      messages: {
        stream: (req) => {
          capturedRequests.push(req);
          const ev = new EventEmitter();
          ev.abort = () => {};
          ev.finalMessage = async () => ({
            content: [{ type: 'text', text: 'ok' }],
            usage: { input_tokens: 1, output_tokens: 1 },
            stop_reason: 'end_turn',
          });
          queueMicrotask(() => ev.emit('end'));
          return ev;
        },
        create: async (req) => {
          capturedRequests.push(req);
          return { content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: 'end_turn' };
        },
      },
    };
    const tools = {
      getToolDefinitions: () => [],
      _sessionContexts: new Map(),
    };
    const agent = new AgentLoop(
      {
        model: 'default-model',
        modelLimits: {
          'custom-model-a': { contextWindow: 128000, reasoningEffort: 'high' },
          'custom-model-b': { contextWindow: 128000, reasoningEffortDefault: 'low' },
        },
        cacheMonitor: false,
      },
      logger(),
      null,
      null,
      tools,
      null,
    );
    agent.client = client;

    await agent._callLLMOnce('system text', [{ role: 'user', content: 'hi' }], {
      model: 'custom-model-a',
      tools: [],
    });
    assert.equal(wrappedModels.at(-1), 'custom-model-a', 'wrapSystemPromptForModel must receive opts.model, not this.config.model');
    assert.equal(capturedRequests.at(-1).reasoning_effort, 'high', 'config.modelLimits[model].reasoningEffort must be applied');

    await agent._callLLMOnce('system text', [{ role: 'user', content: 'hi' }], {
      model: 'custom-model-b',
      tools: [],
    });
    assert.equal(wrappedModels.at(-1), 'custom-model-b');
    assert.equal(capturedRequests.at(-1).reasoning_effort, 'low', 'reasoningEffortDefault must be used when reasoningEffort is unset');
  } finally {
    providers.wrapSystemPromptForModel = origWrap;
  }
});

test('_lookupModelLimit preserves config.modelLimits[model].reasoningEffort alongside model-library metadata', () => {
  const lib = require('../../src/settings/model-library');
  const origGet = lib.get;
  lib.get = (id) => (id === 'provider/lib-model'
    ? {
        modelId: 'lib-model',
        contextWindow: 256000,
        compactAt: 200000,
        maxOutput: 16384,
        capabilities: { vision: true },
        reasoningEffortDefault: 'medium',
      }
    : null);
  try {
    const agent = new AgentLoop(
      {
        modelLimits: {
          'provider/lib-model': { reasoningEffort: 'max' },
        },
      },
      logger(),
      null,
      null,
      null,
      null,
    );
    const lim = agent._lookupModelLimit('provider/lib-model');
    assert.equal(lim.contextWindow, 256000);
    assert.equal(lim.reasoningEffortDefault, 'medium');
    assert.equal(lim.reasoningEffort, 'max', 'config.modelLimits[model].reasoningEffort must not be dropped by library lookup');
  } finally {
    lib.get = origGet;
  }
});

test('forced final response after loop-break sanitizes consecutive user messages before calling LLM', async () => {
  const harness = createChatFlowHarness({
    tools: ['exec'],
    toolResults: { exec: () => ({ output: 'ok' }) },
    config: { dmMaxIterations: 1, learningMode: 'disabled' },
    script: [
      toolResponse('exec', { command: 'ls' }, { id: 'toolu_cap_1' }),
      textResponse('Here is the final summary after hitting the round cap.'),
    ],
  });

  const turn = await harness.send('inspect the repo', {
    platform: 'web',
    trigger: 'dm',
    sessionKey: 'web:forced-final-sanitize',
  });

  assert.equal(turn.text, 'Here is the final summary after hitting the round cap.');
  assert.ok(turn.modelRequests.length >= 2);
  const forcedReq = turn.modelRequests.at(-1);
  for (let i = 1; i < forcedReq.messages.length; i++) {
    assert.notEqual(
      forcedReq.messages[i].role,
      forcedReq.messages[i - 1].role,
      `forced final request had consecutive ${forcedReq.messages[i].role} messages at index ${i}`,
    );
  }
  const lastContent = JSON.stringify(forcedReq.messages.at(-1).content);
  assert.match(lastContent, /limit of tool rounds/);
});

test('intermediate opening ack before tool calls does not skip forced summary when hitting dmMaxIterations', async () => {
  const harness = createChatFlowHarness({
    tools: ['exec'],
    toolResults: { exec: () => ({ output: 'ok' }) },
    config: { dmMaxIterations: 2, learningMode: 'disabled' },
    script: [
      {
        stop_reason: 'tool_use',
        content: [
          { type: 'text', text: 'Let me check that right now.' },
          { type: 'tool_use', id: 'toolu_ack_1', name: 'exec', input: { command: 'ls -la' } },
        ],
        usage: { input_tokens: 100, output_tokens: 30 },
      },
      toolResponse('exec', { command: 'pwd' }, { id: 'toolu_ack_2' }),
      textResponse('I ran ls -la and pwd, hit the 2-round cap, and still need to inspect the config.'),
    ],
  });

  const turn = await harness.send('check the repo and fix the bug', {
    platform: 'web',
    trigger: 'dm',
    sessionKey: 'web:ack-then-round-cap',
  });

  assert.equal(turn.modelRequests.length, 3, 'should still invoke forced-final-response after opening ack + round cap');
  assert.match(turn.text || '', /hit the 2-round cap/);
  assert.notEqual(turn.text, 'Let me check that right now.');
});

test('forced summary failure falls back to an explicit round-cap notice instead of silent stop', async () => {
  const harness = createChatFlowHarness({
    tools: ['exec'],
    toolResults: { exec: () => ({ output: 'ok' }) },
    config: { dmMaxIterations: 1, learningMode: 'disabled' },
    script: [
      {
        stop_reason: 'tool_use',
        content: [
          { type: 'text', text: 'Checking now.' },
          { type: 'tool_use', id: 'toolu_fail_1', name: 'exec', input: { command: 'ls' } },
        ],
        usage: { input_tokens: 100, output_tokens: 20 },
      },
      new Error('upstream 503 during forced summary'),
    ],
  });

  const turn = await harness.send('do something long', {
    platform: 'web',
    trigger: 'dm',
    sessionKey: 'web:forced-summary-fallback',
  });

  assert.match(turn.text || '', /1-round tool limit/);
  assert.match(turn.text || '', /continue/i);
});

test('hitting safetyCeiling without end_turn triggers forced summary instead of silent stop', async () => {
  const harness = createChatFlowHarness({
    tools: ['exec'],
    toolResults: { exec: () => ({ output: 'ok' }) },
    config: { dmMaxIterations: 10, loopDetection: { ceiling: 2, warn: 5, critical: 10, pingPong: 8, budgetPressure: 5 }, learningMode: 'disabled' },
    script: [
      {
        stop_reason: 'tool_use',
        content: [
          { type: 'text', text: 'Starting work now.' },
          { type: 'tool_use', id: 'toolu_ceil_1', name: 'exec', input: { command: 'echo 1' } },
        ],
        usage: { input_tokens: 100, output_tokens: 20 },
      },
      toolResponse('exec', { command: 'echo 2' }, { id: 'toolu_ceil_2' }),
      textResponse('Stopped at safety ceiling after echo 1 and echo 2.'),
    ],
  });

  const turn = await harness.send('run checks', {
    platform: 'web',
    trigger: 'dm',
    sessionKey: 'web:safety-ceiling-forced-summary',
  });

  assert.equal(turn.modelRequests.length, 3);
  assert.match(turn.text || '', /Stopped at safety ceiling/);
});
