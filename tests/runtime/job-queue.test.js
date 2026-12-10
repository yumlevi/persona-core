'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { RuntimeJobQueue } = require('../../src/runtime');

const log = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitFor(fn, { timeout = 1000, step = 10 } = {}) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (fn()) return;
    await delay(step);
  }
  assert.fail('timed out waiting for condition');
}

function makeDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spore-runtime-queue-'));
  const dbPath = path.join(dir, 'sessions.db');
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode=WAL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS wakeups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      fired INTEGER NOT NULL DEFAULT 0,
      fired_at INTEGER,
      failed INTEGER NOT NULL DEFAULT 0,
      error TEXT
    );
  `);
  return {
    dir,
    db,
    sessions: {
      db,
      constructor: {
        buildKey(channelId, isDm, userId) {
          return isDm && userId ? `dm:${userId}` : `channel:${channelId}`;
        },
      },
    },
    cleanup() {
      try { db.close(); } catch {}
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makeQueue(sessions, deps = {}, config = {}) {
  const queue = new RuntimeJobQueue({
    runtimeQueueLaneLimits: {
      interactive: 2,
      channel: 1,
      deferred: 1,
      learner: 1,
      maintenance: 1,
      background: 1,
    },
    ...config,
  }, log, sessions, deps);
  queue.init();
  return queue;
}

test('serializes jobs that target the same session', async () => {
  const fixture = makeDb();
  const queue = makeQueue(fixture.sessions);
  const releaseFirst = deferred();
  const starts = [];

  queue.registerHandler('test.same-session', async (payload) => {
    starts.push(payload.name);
    if (payload.name === 'first') await releaseFirst.promise;
    return { ok: true, name: payload.name };
  }, { lane: 'interactive', priority: 100 });

  try {
    const first = queue.submitWorkerJob('test.same-session', { name: 'first' }, {
      lane: 'interactive',
      sessionKey: 'session:a',
    });
    await waitFor(() => starts.length === 1);

    const second = queue.submitWorkerJob('test.same-session', { name: 'second' }, {
      lane: 'interactive',
      sessionKey: 'session:a',
    });
    await delay(50);
    assert.deepEqual(starts, ['first']);

    releaseFirst.resolve();
    await Promise.all([first, second]);
    assert.deepEqual(starts, ['first', 'second']);
  } finally {
    queue.stop();
    fixture.cleanup();
  }
});

test('runs different interactive sessions up to the lane limit', async () => {
  const fixture = makeDb();
  const queue = makeQueue(fixture.sessions);
  const release = deferred();
  const started = [];
  let running = 0;
  let maxRunning = 0;

  queue.registerHandler('test.concurrent', async (payload) => {
    started.push(payload.name);
    running++;
    maxRunning = Math.max(maxRunning, running);
    await release.promise;
    running--;
    return { ok: true };
  }, { lane: 'interactive', priority: 100 });

  try {
    const a = queue.submitWorkerJob('test.concurrent', { name: 'a' }, {
      lane: 'interactive',
      sessionKey: 'session:a',
    });
    const b = queue.submitWorkerJob('test.concurrent', { name: 'b' }, {
      lane: 'interactive',
      sessionKey: 'session:b',
    });

    await waitFor(() => started.length === 2);
    assert.equal(maxRunning, 2);

    release.resolve();
    await Promise.all([a, b]);
  } finally {
    queue.stop();
    fixture.cleanup();
  }
});

test('recovers queued persistent jobs after restart', async () => {
  const fixture = makeDb();
  const firstQueue = makeQueue(fixture.sessions);

  firstQueue.submitWorkerJob('test.persist', { value: 42 }, {
    id: 'persist-1',
    persistent: true,
    lane: 'background',
    priority: 10,
    runAt: Date.now() + 60_000,
  });
  firstQueue.stop();

  fixture.db.prepare('UPDATE runtime_jobs SET run_at=? WHERE id=?').run(Date.now(), 'persist-1');

  const secondQueue = makeQueue(fixture.sessions);
  let observed = null;
  secondQueue.registerHandler('test.persist', (payload) => {
    observed = payload.value;
    return { ok: true, value: payload.value };
  }, { lane: 'background', priority: 10 });

  try {
    await waitFor(() => observed === 42);
    const row = fixture.db.prepare('SELECT status, result FROM runtime_jobs WHERE id=?').get('persist-1');
    assert.equal(row.status, 'done');
    assert.match(row.result, /"ok":true/);
  } finally {
    secondQueue.stop();
    fixture.cleanup();
  }
});

test('recovers general KB research jobs through the dedicated research handler', async () => {
  const fixture = makeDb();
  const firstQueue = makeQueue(fixture.sessions);

  firstQueue.submitWorkerJob('generalKbResearch.run', {
    slug: 'spore-knowledge-base',
    nodeIds: ['node-a'],
    agentOpts: { content: 'research node-a' },
  }, {
    id: 'kb-research-1',
    persistent: true,
    lane: 'background',
    priority: 10,
    runAt: Date.now() + 60_000,
  });
  firstQueue.stop();
  fixture.db.prepare('UPDATE runtime_jobs SET run_at=? WHERE id=?').run(Date.now(), 'kb-research-1');

  let observed = null;
  const secondQueue = makeQueue(fixture.sessions, {
    generalKbResearch: {
      runJob(payload) {
        observed = payload;
        return { ok: true, nodes: payload.nodeIds };
      },
    },
  });

  try {
    await waitFor(() => observed?.slug === 'spore-knowledge-base');
    assert.deepEqual(observed.nodeIds, ['node-a']);
    const row = fixture.db.prepare('SELECT status, result FROM runtime_jobs WHERE id=?').get('kb-research-1');
    assert.equal(row.status, 'done');
    assert.match(row.result, /"ok":true/);
  } finally {
    secondQueue.stop();
    fixture.cleanup();
  }
});

test('background jobs can detect queued interactive work and yield cooperatively', async () => {
  const fixture = makeDb();
  const queue = makeQueue(fixture.sessions);
  const backgroundStarted = deferred();
  const interactiveSubmitted = deferred();
  let sawYieldSignal = false;

  queue.registerHandler('test.background', async (_payload, job) => {
    backgroundStarted.resolve();
    await interactiveSubmitted.promise;
    sawYieldSignal = queue.shouldYield(job);
    return { ok: true };
  }, { lane: 'background', priority: 10 });
  queue.registerHandler('test.interactive', () => ({ ok: true }), { lane: 'interactive', priority: 100 });

  try {
    const background = queue.submitWorkerJob('test.background', {}, {
      lane: 'background',
      sessionKey: 'session:shared',
    });
    await backgroundStarted.promise;

    const interactive = queue.submitWorkerJob('test.interactive', {}, {
      lane: 'interactive',
      sessionKey: 'session:shared',
    });
    interactiveSubmitted.resolve();

    await background;
    await interactive;
    assert.equal(sawYieldSignal, true);
  } finally {
    queue.stop();
    fixture.cleanup();
  }
});

test('persistent wakeup jobs mark wakeups fired and run the agent once', async () => {
  const fixture = makeDb();
  let calls = 0;
  const agent = {
    activeRuns: new Set(),
    async processMessage(opts) {
      calls++;
      return { text: `wakeup:${opts.content}`, iterations: 1 };
    },
  };
  const queue = makeQueue(fixture.sessions, { agent });
  const inserted = fixture.db.prepare('INSERT INTO wakeups (fired, failed) VALUES (0, 0)').run();
  const wakeupId = inserted.lastInsertRowid;

  try {
    const result = await queue.submitWorkerJob('wakeup.fire', {
      wakeupId,
      opts: {
        content: 'ping',
        channelId: 'wakeups',
        userId: 'tester',
        isDm: true,
        sessionKey: 'dm:tester',
      },
    }, {
      id: `wakeup-${wakeupId}`,
      persistent: true,
      awaitResult: true,
      lane: 'deferred',
      sessionKey: 'dm:tester',
    });

    assert.equal(result.text, 'wakeup:ping');
    assert.equal(calls, 1);
    const row = fixture.db.prepare('SELECT fired, failed, error FROM wakeups WHERE id=?').get(wakeupId);
    assert.equal(row.fired, 1);
    assert.equal(row.failed, 0);
    assert.equal(row.error, null);
  } finally {
    queue.stop();
    fixture.cleanup();
  }
});

test('wakeup jobs preserve cli route and project memory context', async () => {
  const fixture = makeDb();
  const events = [];
  const bridgeCalls = [];
  let observedOpts = null;
  const tools = {
    isCliLocalTool: name => name === 'read_file' || name === 'exec',
    isCliServerTool: name => name === 'schedule_wakeup' || name === 'server_read_file',
    _getCliToolBridge() {
      return async (sessionId, toolName, toolInput, toolId, meta) => {
        bridgeCalls.push({ sessionId, toolName, toolInput, toolId, meta });
        return { ok: true, fromCli: true };
      };
    },
    _getSessionBroadcaster() {
      return (sessionKey, payload) => {
        events.push({ sessionKey, payload });
        return sessionKey === 'channel:cli:test-user@project' ? 1 : 0;
      };
    },
    _sessionRouteKeys(opts) {
      return [opts.sessionKey];
    },
  };
  const agent = {
    activeRuns: new Set(),
    async processMessage(opts) {
      observedOpts = opts;
      opts.onTextDelta?.('wake ');
      opts.onToolUse?.('read_file');
      if (opts.onToolExecute) {
        const localRes = await opts.onToolExecute('read_file', { path: 'README.md' }, 'tool-1');
        assert.deepEqual(localRes, { ok: true, fromCli: true });
        const serverRes = await opts.onToolExecute('schedule_wakeup', { delaySeconds: 60, prompt: 'again' }, 'tool-2');
        assert.equal(serverRes, null);
      }
      return { text: 'wake done', iterations: 1, usage: { input_tokens: 1, output_tokens: 2 } };
    },
  };
  const queue = makeQueue(fixture.sessions, { agent, tools });
  const inserted = fixture.db.prepare('INSERT INTO wakeups (fired, failed) VALUES (0, 0)').run();
  const wakeupId = inserted.lastInsertRowid;

  try {
    const result = await queue.submitWorkerJob('wakeup.fire', {
      wakeupId,
      opts: {
        content: 'ping project',
        channelId: 'cli:test-user@project',
        userId: 'test-user',
        platform: 'cli',
        isDm: false,
        sessionKey: 'channel:cli:test-user@project',
        projectContext: { cwd: '/work/project', mode: 'execute' },
        memoryEnvelope: { primarySlug: 'project-test-user', writeScopes: { defaultSlug: 'project-test-user' } },
      },
    }, {
      id: `wakeup-${wakeupId}`,
      persistent: true,
      awaitResult: true,
      lane: 'deferred',
      sessionKey: 'channel:cli:test-user@project',
      graph: 'project-test-user',
    });

    assert.equal(result.text, 'wake done');
    assert.equal(observedOpts.projectContext.cwd, '/work/project');
    assert.equal(observedOpts.memoryEnvelope.primarySlug, 'project-test-user');
    assert.deepEqual(events.map(e => e.payload.type), ['chat:start', 'chat:delta', 'chat:tool', 'chat:done']);
    assert.equal(events.every(e => e.sessionKey === 'channel:cli:test-user@project'), true);
    assert.equal(events[0].payload.sessionId, 'cli:test-user@project');
    assert.equal(bridgeCalls.length, 1);
    assert.equal(bridgeCalls[0].sessionId, 'cli:test-user@project');
    assert.equal(bridgeCalls[0].toolName, 'read_file');
    assert.equal(bridgeCalls[0].meta?.wakeup, true);
  } finally {
    queue.stop();
    fixture.cleanup();
  }
});

test('wakeup session callbacks stop after first delivered route', async () => {
  const fixture = makeDb();
  const events = [];
  const tools = {
    _getSessionBroadcaster() {
      return (sessionKey, payload) => {
        events.push({ sessionKey, payload });
        return 1;
      };
    },
    _sessionRouteKeys(opts) {
      return [opts.sessionKey, 'shared:dm:web:tester'];
    },
  };
  const agent = {
    activeRuns: new Set(),
    async processMessage(opts) {
      opts.onTextDelta?.('hello');
      return { text: 'done' };
    },
  };
  const queue = makeQueue(fixture.sessions, { agent, tools });
  const inserted = fixture.db.prepare('INSERT INTO wakeups (fired, failed) VALUES (0, 0)').run();
  const wakeupId = inserted.lastInsertRowid;

  try {
    await queue.submitWorkerJob('wakeup.fire', {
      wakeupId,
      opts: {
        content: 'visible reminder',
        channelId: 'web:control-panel',
        userId: 'tester',
        platform: 'web',
        isDm: true,
        sessionKey: 'dm:tester',
      },
    }, {
      id: `wakeup-${wakeupId}`,
      persistent: true,
      awaitResult: true,
      lane: 'deferred',
      sessionKey: 'dm:tester',
    });

    assert.deepEqual(events.map(e => e.sessionKey), ['dm:tester', 'dm:tester', 'dm:tester']);
    assert.deepEqual(events.map(e => e.payload.type), ['chat:start', 'chat:delta', 'chat:done']);
  } finally {
    queue.stop();
    fixture.cleanup();
  }
});

test('sweepWakeups direct fallback (runtimeQueue disabled) attaches CLI tool bridge and WS streaming callbacks', async () => {
  const { ToolSystem } = require('../../src/tools/tools');
  const fixture = makeDb();
  fixture.db.exec(`
    DROP TABLE wakeups;
    CREATE TABLE wakeups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_key TEXT NOT NULL,
      channel_id TEXT,
      channel_name TEXT,
      user_id TEXT,
      user_name TEXT,
      user_role TEXT,
      platform TEXT,
      is_dm INTEGER NOT NULL DEFAULT 1,
      project_context TEXT,
      memory_envelope TEXT,
      fire_at INTEGER NOT NULL,
      prompt TEXT NOT NULL,
      reason TEXT,
      created INTEGER NOT NULL,
      fired INTEGER NOT NULL DEFAULT 0,
      fired_at INTEGER,
      failed INTEGER NOT NULL DEFAULT 0,
      error TEXT,
      queue_job_id TEXT
    );
  `);
  const events = [];
  const bridgeCalls = [];
  let doneResolve;
  const donePromise = new Promise(r => { doneResolve = r; });

  const tools = Object.create(ToolSystem.prototype);
  tools.log = { info() {}, warn() {}, error() {}, debug() {} };
  tools._sessions = fixture.sessions;
  tools._jobQueue = null;
  tools._wsBroadcast = (sessionKey, payload) => {
    events.push({ sessionKey, payload });
    if (payload.type === 'chat:done') doneResolve();
    return sessionKey === 'channel:cli:devuser@proj-1' ? 1 : 0;
  };
  tools._cliToolBridge = async (sessionId, toolName, toolInput, toolId, meta) => {
    bridgeCalls.push({ sessionId, toolName, toolInput, toolId, meta });
    return { output: 'all 10 countries complete' };
  };
  tools._agent = {
    activeRuns: new Set(),
    async processMessage(opts) {
      assert.equal(typeof opts.onToolExecute, 'function', 'CLI wakeup must attach onToolExecute');
      assert.equal(typeof opts.onTextDelta, 'function', 'CLI wakeup must attach onTextDelta');
      const localRes = await opts.onToolExecute('exec', { command: 'echo ok' }, 'call-1');
      assert.deepEqual(localRes, { output: 'all 10 countries complete' });
      const serverRes = await opts.onToolExecute('schedule_wakeup', { delaySeconds: 60, prompt: 'next' }, 'call-2');
      assert.equal(serverRes, null);
      opts.onToolUse?.('exec');
      opts.onTextDelta?.('Scan finished.');
      return { text: 'Scan finished.', iterations: 1, usage: { input_tokens: 10, output_tokens: 5 } };
    },
  };

  fixture.db.prepare(`
    INSERT INTO wakeups (session_key, channel_id, channel_name, user_id, user_name, user_role, platform, is_dm, project_context, fire_at, prompt, reason, created, fired)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
  `).run(
    'channel:cli:devuser@proj-1',
    'cli:devuser@proj-1',
    'proj-1',
    'devuser',
    'devuser',
    'cli',
    'cli',
    0,
    JSON.stringify({ cwd: '/Users/test/proj', localTools: ['exec', 'read_file'] }),
    Date.now() - 1000,
    'Check the Tubi regional locale scan on ram1 and report the final table.',
    'Check scan completion',
    Date.now() - 60000,
  );

  try {
    await tools.sweepWakeups();
    await donePromise;

    assert.equal(bridgeCalls.length, 1);
    assert.equal(bridgeCalls[0].sessionId, 'cli:devuser@proj-1');
    assert.equal(bridgeCalls[0].toolName, 'exec');
    assert.equal(bridgeCalls[0].meta?.wakeup, true);

    const chatEvents = events.filter(e => e.payload.type !== 'session:wakeups');
    assert.deepEqual(chatEvents.map(e => e.payload.type), ['chat:start', 'chat:tool', 'chat:delta', 'chat:done']);
    assert.equal(chatEvents[chatEvents.length - 1].payload.text, 'Scan finished.');
    assert.equal(chatEvents[0].payload.sessionId, 'cli:devuser@proj-1');
  } finally {
    fixture.cleanup();
  }
});

test('learner.extract handler accepts scoped batched entries', async () => {
  const fixture = makeDb();
  const calls = [];
  const learner = {
    async extractAndLearn() {
      throw new Error('single extractor should not be used for batched payload');
    },
    async extractBatchAndLearn(entries, opts) {
      calls.push({ entries, opts });
      return { processed: entries.length };
    },
  };
  const queue = makeQueue(fixture.sessions, { learner });

  try {
    const result = await queue.submitWorkerJob('learner.extract', {
      entries: [
        { userMessage: 'first', assistantResponse: 'first answer', opts: { platform: 'web' } },
        { userMessage: 'second', assistantResponse: 'second answer', opts: { platform: 'web' } },
      ],
    }, {
      awaitResult: true,
      lane: 'learner',
      sessionKey: 'web:tester',
      graph: 'user-tester',
    });

    assert.deepEqual(result, { processed: 2 });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].entries.length, 2);
    assert.ok(calls[0].opts.queueJob);
  } finally {
    queue.stop();
    fixture.cleanup();
  }
});

test('a job interrupted by a restart gets one more try, then is failed', () => {
  const fixture = makeDb();
  const queue = makeQueue(fixture.sessions);
  try {
    const ins = fixture.sessions.db.prepare(
      "INSERT INTO runtime_jobs (id, kind, lane, status, run_at, attempts, max_attempts, payload, created_at, updated_at) VALUES (?, 'test.kind', 'deferred', 'running', 0, ?, ?, '{}', 0, 0)"
    );
    ins.run('first-interruption', 1, 1);
    ins.run('crashes-every-boot', 2, 1);
    ins.run('has-retries-left', 2, 5);

    queue._recoverPersistentJobs();

    const status = (id) => fixture.sessions.db.prepare('SELECT status, error FROM runtime_jobs WHERE id = ?').get(id);
    assert.equal(status('first-interruption').status, 'queued');
    assert.equal(status('has-retries-left').status, 'queued');
    assert.equal(status('crashes-every-boot').status, 'failed');
    assert.match(status('crashes-every-boot').error, /interrupted by restart/);
  } finally {
    queue.stop();
    fixture.cleanup();
  }
});
