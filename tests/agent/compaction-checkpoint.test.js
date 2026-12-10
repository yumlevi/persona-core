'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { SessionManager, messageRowId } = require('../../src/agent/sessions');
const { createChatFlowHarness, textResponse, toolResponse } = require('../support/chat-flow');

function logger() {
  return { info() {}, warn() {}, error() {}, debug() {} };
}

function makeSessions(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spore-compaction-'));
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

function seed(sessions, key, turns) {
  for (let i = 0; i < turns; i++) {
    sessions.addMessage(key, 'user', `question ${i}: ${'please look into the deploy pipeline '.repeat(60)}`);
    sessions.addMessage(key, 'assistant', `answer ${i}: ${'the pipeline step was checked and is fine '.repeat(60)}`);
  }
}

test('loaded messages carry their row id through clones but not through JSON', (t) => {
  const sessions = makeSessions(t);
  seed(sessions, 's', 2);
  const history = sessions.getHistory('s');
  assert.equal(history.length, 4);
  assert.equal(history.every(m => Number.isInteger(messageRowId(m))), true);
  const clone = { ...history[1], content: 'changed' };
  assert.equal(messageRowId(clone), messageRowId(history[1]));
  assert.equal(JSON.stringify(history[1]).includes('sessionRowId'), false);
  assert.deepEqual(Object.keys(JSON.parse(JSON.stringify(history[1]))).sort(), ['content', 'role']);
});

test('a compaction is saved once and reused on the next turn', async (t) => {
  const sessions = makeSessions(t);
  const key = 'web:long-chat';
  seed(sessions, key, 60);
  let summarizerCalls = 0;
  const harness = createChatFlowHarness({
    sessions,
    learner: {
      summarizeForCompaction: async () => { summarizerCalls += 1; return 'SUMMARY: pipeline was reviewed step by step.'; },
      extractAndLearn: async () => ({}),
      extractBatchAndLearn: async () => ({}),
      setLLMBusy() {},
    },
    config: { complexMessageBudget: 6000, casualMessageBudget: 6000, learningMode: 'disabled' },
    tools: ['exec'],
    script: [textResponse('First answer after a long history.'), textResponse('Second answer.')],
  });
  const rawBefore = sessions.getHistory(key, 500).length;

  const first = await harness.send('what did we conclude about the deploy pipeline overall?', { platform: 'web', trigger: 'dm', sessionKey: key });
  assert.equal(first.text, 'First answer after a long history.');
  assert.equal(first.events.status.some(evt => evt.type === 'compaction-done'), true);
  assert.equal(summarizerCalls, 1);

  const checkpoint = sessions.getCompactionCheckpoint(key);
  assert.ok(checkpoint, 'expected a saved checkpoint');
  assert.ok(checkpoint.uptoId > 0);
  assert.match(checkpoint.summaryMessage, /SUMMARY: pipeline was reviewed/);

  // Nothing was deleted: the raw view still has every row.
  assert.equal(sessions.getHistory(key, 500).length, rawBefore + 2);
  // The loop's view starts from the summary instead.
  const compactedView = sessions.getHistory(key, 500, { compacted: true });
  assert.ok(compactedView.length < rawBefore);
  assert.equal(JSON.stringify(compactedView).includes('SUMMARY: pipeline was reviewed'), true);

  const second = await harness.send('and what should we do next about the deploy pipeline now?', { platform: 'web', trigger: 'dm', sessionKey: key });
  assert.equal(second.text, 'Second answer.');
  assert.equal(summarizerCalls, 1, 'second turn must reuse the checkpoint, not summarise again');
  assert.equal(second.events.status.some(evt => evt.type === 'compaction-start'), false);
  const request = JSON.stringify(second.modelRequests[second.modelRequests.length - 1].messages);
  assert.equal(request.includes('SUMMARY: pipeline was reviewed'), true);
  assert.equal(request.includes('question 3:'), false);
});

test('rewriting or clearing a session drops its checkpoint', (t) => {
  const sessions = makeSessions(t);
  seed(sessions, 'a', 3);
  seed(sessions, 'b', 3);
  for (const key of ['a', 'b']) {
    assert.equal(sessions.saveCompactionCheckpoint(key, { uptoId: 2, head: [], summaryMessage: 'summary', summary: 'summary' }), true);
  }
  sessions.setMessages('a', [{ role: 'user', content: 'fresh' }]);
  assert.equal(sessions.getCompactionCheckpoint('a'), null);
  assert.equal(sessions.getHistory('a', { compacted: true }).length, 1);
  sessions.clearSession('b');
  assert.equal(sessions.getCompactionCheckpoint('b'), null);
});

test('an idle chat near its budget is compacted in the background', async (t) => {
  const sessions = makeSessions(t);
  const key = 'web:idle-chat';
  seed(sessions, key, 60);
  let summarizerCalls = 0;
  const harness = createChatFlowHarness({
    sessions,
    learner: {
      summarizeForCompaction: async () => { summarizerCalls += 1; return 'SUMMARY: idle pass.'; },
      extractAndLearn: async () => ({}),
      extractBatchAndLearn: async () => ({}),
      setLLMBusy() {},
    },
    config: { learningMode: 'disabled', idleCompactionDelayMs: 3600000 },
    tools: ['exec'],
    script: [textResponse('Follow-up answer.')],
  });
  t.after(() => harness.agent._idleCompactReset(key));

  // No budget recorded yet: nothing to do.
  assert.equal((await harness.agent._idleCompactFire(key)).reason, 'no budget record');

  // Below the trigger: left alone.
  harness.agent._rememberSessionBudget(key, { softBudget: 1000000, systemTokens: 1000, hardCeiling: 2000000 });
  assert.equal((await harness.agent._idleCompactFire(key)).reason, 'below trigger');

  // A running turn is never compacted underneath.
  harness.agent._rememberSessionBudget(key, { softBudget: 40000, systemTokens: 1000, hardCeiling: 150000 });
  harness.agent.activeRuns.add(key);
  assert.equal((await harness.agent._idleCompactFire(key)).reason, 'turn running');
  harness.agent.activeRuns.delete(key);

  const result = await harness.agent._idleCompactFire(key);
  assert.equal(result.compacted, true);
  assert.equal(summarizerCalls, 1);
  assert.ok(result.afterTokens <= 40000 * 0.6 + 2000);
  assert.ok(sessions.getCompactionCheckpoint(key));
  assert.equal(sessions.getHistory(key, 500).length, 120);

  // The next turn starts from the checkpoint with no inline compaction.
  const turn = await harness.send('so where does that leave the deploy pipeline work?', { platform: 'web', trigger: 'dm', sessionKey: key });
  assert.equal(turn.text, 'Follow-up answer.');
  assert.equal(turn.events.status.some(evt => evt.type === 'compaction-start'), false);
  assert.equal(JSON.stringify(turn.modelRequests[0].messages).includes('SUMMARY: idle pass.'), true);

  // Turn end arms a timer; the next turn start cancels it.
  assert.equal(harness.agent._idleCompactTimers.has(key), true);
  assert.equal(harness.agent._idleCompactReset(key), true);
});

// Soft budget above the hard ceiling (large-window model, default 120k cap):
// the zone just under the ceiling used to tell the model to stop using tools
// on every turn while compaction never became due.
function pressureHarness(sessions, script, toolResults, counter) {
  return createChatFlowHarness({
    sessions,
    learner: {
      summarizeForCompaction: async () => { counter.calls += 1; return 'SUMMARY: earlier work on the pipeline.'; },
      extractAndLearn: async () => ({}),
      extractBatchAndLearn: async () => ({}),
      setLLMBusy() {},
    },
    config: { compactTokenThreshold: 20000, complexMessageBudget: 200000, casualMessageBudget: 200000, learningMode: 'disabled', idleCompactionDelayMs: 3600000 },
    tools: ['exec'],
    toolResults,
    script,
  });
}

test('a turn that would start just under the hard ceiling is compacted first', async (t) => {
  const sessions = makeSessions(t);
  const key = 'web:pressure-start';
  const counter = { calls: 0 };
  const harness = pressureHarness(sessions, [textResponse('Answer with room to work.')], {}, counter);
  t.after(() => harness.agent._idleCompactReset(key));
  let turns = 0;
  while (harness.agent._estimateMessageTokens(sessions.getHistory(key, 500)) < 18700) { seed(sessions, key, 1); turns += 1; assert.ok(turns < 200); }
  assert.ok(harness.agent._estimateMessageTokens(sessions.getHistory(key, 500)) < 20000 - 700, 'history must sit under the ceiling');

  const turn = await harness.send('carry on with the deploy pipeline work please, in full detail', { platform: 'web', trigger: 'dm', sessionKey: key });
  assert.equal(turn.text, 'Answer with room to work.');
  assert.equal(counter.calls, 1);
  const sent = turn.modelRequests[turn.modelRequests.length - 1].messages;
  assert.ok(harness.agent._estimateMessageTokens(sent) < 20000 * 0.7, 'turn starts well below the pressure zone');
});

test('a long tool-using turn compacts mid-way instead of being told to stop', async (t) => {
  const sessions = makeSessions(t);
  const key = 'web:pressure-mid';
  const counter = { calls: 0 };
  seed(sessions, key, 6);
  const steps = 8;
  const script = [];
  for (let i = 0; i < steps; i++) script.push(toolResponse('exec', { command: `cat part-${i}.txt` }, { id: `toolu_exec_${i}` }));
  script.push(textResponse('All parts read.'));
  let n = 0;
  const harness = pressureHarness(sessions, script, { exec: () => ({ output: `part ${n++}: ${'line of file content that matters '.repeat(450)}` }) }, counter);
  t.after(() => harness.agent._idleCompactReset(key));

  const turn = await harness.send('read every part of the pipeline config and tell me when done', { platform: 'web', trigger: 'dm', sessionKey: key });
  assert.equal(turn.text, 'All parts read.');
  assert.equal(n, steps, 'every tool call ran');
  const all = JSON.stringify(turn.modelRequests.map(r => r.messages));
  assert.equal(all.includes('CONTEXT CRITICAL'), false);
  for (const request of turn.modelRequests) {
    assert.ok(harness.agent._estimateMessageTokens(request.messages) < 20000, 'no request above the ceiling');
  }
});
