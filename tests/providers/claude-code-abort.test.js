'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

function requireApp(rel) {
  try {
    return require(`../../src/${rel}`);
  } catch (err) {
    if (err.code !== 'MODULE_NOT_FOUND') throw err;
    return require(`../../${rel}`);
  }
}

const { ClaudeCodeClient } = require('../../plugins/claude-code-provider/lib/claude-code-client');
const { ToolSystem } = requireApp('tools/tools');

function noopLogger() {
  return { debug() {}, info() {}, warn() {}, error() {} };
}

test('ClaudeCodeClient defaults timeoutMs to 600000ms (10 minutes)', () => {
  const client = new ClaudeCodeClient();
  assert.equal(client.timeoutMs, 600000);
});

test('ClaudeCodeClient preserves TimeoutError reason when AbortSignal aborts before start', async () => {
  const client = new ClaudeCodeClient({ cliPath: '/nonexistent/claude' });
  const ctrl = new AbortController();
  ctrl.abort(Object.assign(new Error('model call timed out'), { name: 'TimeoutError' }));

  const stream = client.messages.stream(
    { model: 'claude-sub/opus', messages: [{ role: 'user', content: 'hi' }] },
    { signal: ctrl.signal },
  );

  await assert.rejects(
    () => stream.finalMessage(),
    (err) => {
      assert.equal(err.name, 'TimeoutError');
      assert.match(err.message, /model call timed out/);
      return true;
    },
  );
});

test('ClaudeCodeClient throws AbortError when AbortSignal aborts with no Error reason', async () => {
  const client = new ClaudeCodeClient({ cliPath: '/nonexistent/claude' });
  const ctrl = new AbortController();
  ctrl.abort('cancelled by user');

  const stream = client.messages.stream(
    { model: 'claude-sub/opus', messages: [{ role: 'user', content: 'hi' }] },
    { signal: ctrl.signal },
  );

  await assert.rejects(
    () => stream.finalMessage(),
    (err) => {
      assert.equal(err.name, 'AbortError');
      assert.match(err.message, /Claude Code request aborted/);
      return true;
    },
  );
});

test('ClaudeCodeClient preserves TimeoutError when aborted mid-stream while child is running', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-abort-mid-'));
  const mockBin = path.join(tmp, 'mock-claude-slow');
  fs.writeFileSync(mockBin, `#!/usr/bin/env node
const readline = require('readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', () => {});
setInterval(() => {}, 60000);
`, { mode: 0o755 });

  const fakeUpstream = http.createServer((req, res) => {
    res.writeHead(200);
    res.end();
  });
  await new Promise((resolve) => fakeUpstream.listen(0, '127.0.0.1', resolve));

  try {
    const client = new ClaudeCodeClient({
      cliPath: mockBin,
      configDir: path.join(tmp, 'cfg'),
      upstream: `http://127.0.0.1:${fakeUpstream.address().port}`,
      timeoutMs: 10000,
    });

    const ctrl = new AbortController();
    const stream = client.messages.stream(
      { model: 'claude-sub/opus', messages: [{ role: 'user', content: 'think long' }] },
      { signal: ctrl.signal },
    );

    const t = setTimeout(() => {
      ctrl.abort(Object.assign(new Error('model call timed out'), { name: 'TimeoutError' }));
    }, 150);

    try {
      await assert.rejects(
        () => stream.finalMessage(),
        (err) => {
          assert.equal(err.name, 'TimeoutError');
          assert.match(err.message, /model call timed out/);
          return true;
        },
      );
    } finally {
      clearTimeout(t);
    }
  } finally {
    await new Promise((resolve) => fakeUpstream.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('session_status reports active session authProfile and effective work vs personal models', async () => {
  const tools = new ToolSystem({
    model: 'personal/sonnet-default',
    learnerModel: 'personal/haiku-learner',
  }, noopLogger());

  const personalStatus = await tools.executeTool('session_status', {}, {
    sessionKey: 'web:personal-1',
    authProfile: 'personal',
  });
  assert.equal(personalStatus.authProfile, 'personal');
  assert.equal(personalStatus.model, 'personal/sonnet-default');
  assert.equal(personalStatus.learnerModel, 'personal/haiku-learner');
  assert.equal(personalStatus.globalModel, 'personal/sonnet-default');
  assert.equal(personalStatus.globalLearnerModel, 'personal/haiku-learner');

  const workStatus = await tools.executeTool('session_status', {}, {
    sessionKey: 'web:work-1',
    authProfile: 'work',
    modelRoutingOverride: {
      source: 'auth-profile',
      profile: 'work',
      config: {
        models: {
          normal: 'claude-sub/opus',
          learner: 'claude-sub/haiku',
        },
      },
    },
  });
  assert.equal(workStatus.authProfile, 'work');
  assert.equal(workStatus.model, 'claude-sub/opus');
  assert.equal(workStatus.learnerModel, 'claude-sub/haiku');
  assert.equal(workStatus.globalModel, 'personal/sonnet-default');
  assert.equal(workStatus.globalLearnerModel, 'personal/haiku-learner');
});

test('session_status resolves authProfile from session DB when absent from ctx', async () => {
  const tools = new ToolSystem({
    model: 'personal/sonnet-default',
    learnerModel: 'personal/haiku-learner',
  }, noopLogger());

  tools._sessions = {
    db: {
      prepare: () => ({
        get: (key) => (key === 'web:work-db' ? { auth_profile: 'work' } : null),
      }),
    },
    listSessions: () => [{ key: 'web:work-db' }],
  };

  const status = await tools.executeTool('session_status', {}, {
    sessionKey: 'web:work-db',
    modelRoutingOverride: {
      models: {
        normal: 'claude-sub/sonnet',
      },
    },
  });
  assert.equal(status.authProfile, 'work');
  assert.equal(status.model, 'claude-sub/sonnet');
  assert.equal(status.learnerModel, 'claude-sub/sonnet');
  assert.equal(status.globalModel, 'personal/sonnet-default');
  assert.equal(status.activeSessions, 1);
});

test('request_planner_advice resolves and passes authProfile through to planner advisor', async () => {
  const requests = [];
  const client = {
    messages: {
      create: async (request) => {
        requests.push(request);
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              reason: 'stuck',
              risk: 'low',
              goal: 'resolve',
              constraints: [],
              next_actions: ['inspect'],
              avoid: [],
              verification: ['check'],
              escalate_to_planner: false,
            }),
          }],
          usage: { input_tokens: 10, output_tokens: 10 },
        };
      },
    },
  };

  const tools = new ToolSystem({
    plannerAdvisor: {
      enabled: true,
      mode: 'adaptive',
      maxInputTokens: 4000,
      maxOutputTokens: 500,
      cooldownIterations: 2,
      allowEscalation: true,
    },
  }, noopLogger(), null, null, client);

  tools._sessions = {
    db: {
      prepare: () => ({
        get: (key) => (key === 'web:work-planner' ? { auth_profile: 'work' } : null),
      }),
    },
    getHistory: () => [{ role: 'user', content: 'help' }],
  };

  const res = await tools.executeTool('request_planner_advice', {
    goal: 'Unblock task',
    current_blocker: 'Stuck on build step',
  }, {
    sessionKey: 'web:work-planner',
    platform: 'web',
    trigger: 'dm',
    modelRoutingOverride: {
      config: {
        models: {
          normal: 'claude-sub/sonnet',
          planner: 'claude-sub/opus',
        },
      },
    },
  });

  assert.equal(res.ok, true);
  assert.equal(res.model, 'claude-sub/opus');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].model, 'claude-sub/opus');
  assert.equal(requests[0]._profile, 'work');
});

test('request_planner_advice refuses to fall back to personal plannerModel on Work without planner override', async () => {
  const requests = [];
  const client = {
    messages: {
      create: async (request) => {
        requests.push(request);
        return { content: [{ type: 'text', text: '{}' }] };
      },
    },
  };

  const tools = new ToolSystem({
    plannerModel: 'openrouter/personal-planner',
    plannerAdvisor: {
      enabled: true,
      mode: 'adaptive',
      maxInputTokens: 4000,
      maxOutputTokens: 500,
      cooldownIterations: 2,
      allowEscalation: true,
    },
  }, noopLogger(), null, null, client);

  const res = await tools.executeTool('request_planner_advice', {
    goal: 'Unblock task',
    current_blocker: 'Stuck',
  }, {
    sessionKey: 'web:work-no-planner',
    authProfile: 'work',
    platform: 'web',
    trigger: 'dm',
    modelRoutingOverride: {
      config: {
        models: {
          normal: 'claude-sub/sonnet',
        },
      },
    },
  });

  assert.equal(res.blocked, true);
  assert.match(res.error, /work/i);
  assert.equal(requests.length, 0);
});

test('ClaudeCodeClient preserves TimeoutError when aborted during multi-turn history replay', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-abort-replay-'));
  const mockBin = path.join(tmp, 'mock-claude-replay-hang');
  fs.writeFileSync(mockBin, `#!/usr/bin/env node
const readline = require('readline');
// Ignore SIGTERM to verify abort() wakes nextEvent() immediately without waiting for child exit.
process.on('SIGTERM', () => {});
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', () => {});
setInterval(() => {}, 60000);
`, { mode: 0o755 });

  const fakeUpstream = http.createServer((req, res) => {
    res.writeHead(200);
    res.end();
  });
  await new Promise((resolve) => fakeUpstream.listen(0, '127.0.0.1', resolve));

  try {
    const client = new ClaudeCodeClient({
      cliPath: mockBin,
      configDir: path.join(tmp, 'cfg'),
      upstream: `http://127.0.0.1:${fakeUpstream.address().port}`,
      timeoutMs: 10000,
    });

    const ctrl = new AbortController();
    const stream = client.messages.stream(
      {
        model: 'claude-sub/opus',
        messages: [
          { role: 'user', content: 'turn 1' },
          { role: 'assistant', content: 'reply 1' },
          { role: 'user', content: 'turn 2' },
        ],
      },
      { signal: ctrl.signal },
    );

    const t = setTimeout(() => {
      ctrl.abort(Object.assign(new Error('model call timed out'), { name: 'TimeoutError' }));
    }, 150);

    const started = Date.now();
    try {
      await assert.rejects(
        () => stream.finalMessage(),
        (err) => {
          assert.equal(err.name, 'TimeoutError');
          assert.match(err.message, /model call timed out/);
          return true;
        },
      );
      assert.ok(Date.now() - started < 1200, 'abort during replay should reject immediately even if child ignores SIGTERM');
    } finally {
      clearTimeout(t);
    }
  } finally {
    await new Promise((resolve) => fakeUpstream.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
