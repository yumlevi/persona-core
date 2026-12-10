'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { SessionManager } = require('../../src/agent/sessions');
const {
  createChatFlowHarness,
  requestText,
  textResponse,
} = require('../support/chat-flow');

function logger() {
  return { debug() {}, info() {}, warn() {}, error() {} };
}

function makeSessionManager() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spore-reconnect-'));
  const sessions = new SessionManager({
    dataDir,
    sessionDbPath: path.join(dataDir, 'sessions.db'),
    maxSessionMessages: 200,
  }, logger(), null);
  assert.equal(sessions.init(), true);
  return { sessions, dataDir };
}

test('new cli turn after reconnect trims dangling tool tail before prompting model', async () => {
  const { sessions } = makeSessionManager();
  const sessionKey = 'channel:cli:test-user@spore-test';

  sessions.addMessage(sessionKey, 'user', 'debug the Go build until it passes');
  sessions.addMessage(sessionKey, 'assistant', [
    {
      type: 'tool_use',
      id: 'toolu_stale_fix',
      name: 'exec',
      input: {
        command: 'C:\\Users\\test-user\\repo\\.spore-code\\scratch\\fix-toolchain.cmd',
        timeout: 300000,
      },
    },
  ]);
  assert.equal(sessions.hasDanglingAssistantToolUse(sessionKey), true);

  const harness = createChatFlowHarness({
    sessions,
    prompt: 'You are a Spore Code agent.',
    tools: [],
    script: [
      (req) => {
        const seen = requestText(req);
        assert.match(seen, /PRIORITY/);
        assert.match(seen, /just git push your changes/);
        assert.doesNotMatch(seen, /fix-toolchain/i);
        return textResponse('I will commit and push the current changes.');
      },
    ],
  });

  try {
    const turn = await harness.send("just git push your changes and I'll compile it on another machine", {
      sessionKey,
      channelId: 'cli:test-user@spore-test',
      channelName: 'spore-test',
      platform: 'cli',
      trigger: 'dm',
      isDm: false,
      userId: 'test-user',
      userName: 'test-user',
      userRole: 'cli',
      projectContext: {
        cwd: 'C:\\Users\\test-user\\repo',
        project: 'spore-test',
        mode: 'execute',
        source: 'spore-code',
      },
    });

    assert.equal(turn.text, 'I will commit and push the current changes.');
    assert.equal(sessions.hasDanglingAssistantToolUse(sessionKey), false);
    assert.ok(sessions.getMessageCount(sessionKey) < 12);
  } finally {
    sessions.close();
  }
});

test('abort cleanup preserves raw DB message history while trimming model context via checkpoint', async () => {
  const { sessions, dataDir } = makeSessionManager();
  const sessionKey = 'webchat:devuser:preserve-history-test';

  // Seed an earlier conversation (e.g. thread bookmarking) plus a later aborted task with tool calls
  for (let i = 1; i <= 12; i++) {
    sessions.addMessage(sessionKey, 'user', `bookmarking turn #${i}: pin favorite threads in sidebar`);
    sessions.addMessage(sessionKey, 'assistant', `bookmarking reply #${i}: updated sidebar pin state`);
  }
  sessions.addMessage(sessionKey, 'user', 'now crawl tubi catalog');
  sessions.addMessage(sessionKey, 'assistant', [
    { type: 'text', text: 'Starting tubi crawl.' },
    { type: 'tool_use', id: 'toolu_tubi_1', name: 'exec', input: { command: 'node crawl-tubi.js' } },
  ]);

  const rawCountBefore = sessions.getMessageCount(sessionKey);
  assert.equal(rawCountBefore, 26);
  assert.equal(sessions.hasDanglingAssistantToolUse(sessionKey), true);

  const harness = createChatFlowHarness({
    sessions,
    prompt: 'You are Persona.',
    tools: [],
    script: [
      (req) => {
        const seen = requestText(req);
        assert.match(seen, /STOPPED/);
        assert.match(seen, /PRIORITY/);
        assert.match(seen, /what happened to the bookmarking thread/);
        assert.doesNotMatch(seen, /crawl-tubi\.js/);
        return textResponse('Your earlier bookmarking messages are still intact.');
      },
    ],
  });

  try {
    harness.agent._cleanSessionAfterAbort(sessionKey);

    // Raw DB rows must NOT be deleted (UI scrollback & conversation_search stay intact)
    assert.equal(sessions.getMessageCount(sessionKey), rawCountBefore);
    const rawHistory = sessions.getHistory(sessionKey, 500);
    assert.equal(rawHistory.length, rawCountBefore, 'raw history preserves every conversational row (assistant text block stays even after dangling tool_use block is stripped)');
    assert.match(JSON.stringify(rawHistory[0]), /bookmarking turn #1:/);
    const searchHits = sessions.searchMessages('bookmarking turn #1:', { sessionKey });
    assert.equal(searchHits.length, 1);

    // Compaction checkpoint hides the dangling tool tail from both hasDanglingAssistantToolUse and the model
    const checkpoint = sessions.getCompactionCheckpoint(sessionKey);
    assert.ok(checkpoint, 'expected an abort compaction checkpoint');
    assert.equal(sessions.hasDanglingAssistantToolUse(sessionKey), false);

    const modelView = sessions.getHistory(sessionKey, null, { compacted: true });
    assert.ok(modelView.length <= 10, `expected trimmed model view, got ${modelView.length}`);
    assert.match(modelView.at(-1).content, /STOPPED/);

    // Next user turn works cleanly and sees priority framing + trimmed context
    const turn = await harness.send('what happened to the bookmarking thread', {
      sessionKey,
      channelId: 'web:chat:preserve-history-test',
      channelName: 'control-panel',
      platform: 'web',
      trigger: 'dm',
      isDm: true,
      userId: 'devuser',
      userName: 'devuser',
      userRole: 'creator',
    });
    assert.equal(turn.text, 'Your earlier bookmarking messages are still intact.');
    // Original messages + new user + new assistant all preserved in DB
    assert.equal(sessions.getMessageCount(sessionKey), rawCountBefore + 2);
  } finally {
    sessions.close();
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
  }
});

