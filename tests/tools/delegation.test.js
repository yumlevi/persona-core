const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { ToolSystem } = require('../../src/tools');
const { WebGateway } = require('../../src/gateways/web');
const delegation = require('../../src/tools/delegation');

function tmpConfig(dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spore-delegation-'))) {
  return {
    dataDir: dir,
    workspacePath: dir,
    sharedSkillsDir: path.join(dir, 'skills'),
    sessionDbPath: path.join(dir, 'sessions.db'),
    model: 'claude-sonnet-4-6',
    subagentModel: 'claude-sonnet-4-6',
  };
}
const logger = () => ({ debug() {}, info() {}, warn() {}, error() {} });
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 4000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return true; await sleep(10); }
  return false;
}

const text = (t) => ({ content: [{ type: 'text', text: t }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 5 } });
const toolUse = (name, input, id = 'tu_1') => ({ content: [{ type: 'tool_use', id, name, input }], stop_reason: 'tool_use', usage: { input_tokens: 10, output_tokens: 5 } });

/**
 * A stand-in model. `script(call)` returns the next response, or the string
 * 'hang' to stay pending until the call's signal aborts.
 */
function fakeModel(script) {
  const requests = [];
  return {
    requests,
    messages: {
      stream(opts, { signal } = {}) {
        requests.push(opts);
        const next = script(requests.length, opts);
        return {
          on() { return this; },
          finalMessage() {
            if (next !== 'hang') return Promise.resolve(next);
            return new Promise((_, reject) => {
              const fail = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
              if (signal?.aborted) fail(); else signal?.addEventListener('abort', fail, { once: true });
            });
          },
        };
      },
    },
  };
}

function setup({ script, dir } = {}) {
  const tools = new ToolSystem(tmpConfig(dir), logger(), null, null, null);
  const model = fakeModel(script || (() => text('done')));
  tools.llmClient = model;
  tools._joinSettleMs = 20;
  const delivered = [];
  const stored = [];
  tools._agent = {
    processMessage: async (opts) => { delivered.push(opts); return { text: 'ok' }; },
    sessions: { addMessage: (key, role, content) => stored.push({ key, role, content }) },
  };
  const events = [];
  tools._wsBroadcast = (key, payload) => { events.push(payload); return 1; };
  return { tools, model, delivered, stored, events };
}

const webCtx = (over = {}) => ({ sessionKey: 'webchat:ana:c1', channelId: 'webchat:ana:c1', platform: 'web', userId: 'ana', userRole: 'creator', userMessage: 'please do the thing', ...over });

// ── pure helpers ──────────────────────────────────────────────────────

test('a worker report is read back item by item', () => {
  const criteria = delegation.parseWorkerReport(
    'Did it.\n\nDONE-WHEN REPORT\n1. PASS — ran node --test, 4 passed\n2. **FAIL** - docs/api.md is missing two routes',
    ['tests pass', 'docs list every route', 'changelog updated'],
  );
  assert.deepEqual(criteria.map(c => c.verdict), ['PASS', 'FAIL', 'NOT REPORTED']);
  assert.match(criteria[0].evidence, /4 passed/);
});

test('outcomes are graded from status and the done-when report', () => {
  const g = (e) => delegation.gradeOutcome(e).outcome;
  assert.equal(g({ status: 'done', result: { result: 'x' } }), 'succeeded');
  assert.equal(g({ status: 'done', result: { result: '' } }), 'degraded');
  assert.equal(g({ status: 'done', result: { result: 'x' }, criteria: [{ verdict: 'PASS' }] }), 'succeeded');
  assert.equal(g({ status: 'done', result: { result: 'x' }, criteria: [{ verdict: 'PASS' }, { verdict: 'FAIL' }] }), 'degraded');
  assert.equal(g({ status: 'done', result: { result: 'x' }, criteria: [{ verdict: 'NOT REPORTED' }] }), 'degraded');
  assert.equal(g({ status: 'error', result: { error: 'boom' } }), 'failed');
  assert.equal(g({ status: 'timeout', result: {} }), 'timed_out');
  assert.equal(g({ status: 'cancelled' }), 'cancelled');
  assert.equal(g({ status: 'aborted_restart' }), 'aborted_restart');
});

test('a long result is cut with a note saying how to get the rest', () => {
  const content = delegation.buildDeliveryContent({
    taskId: 't1', status: 'done', outcome: 'succeeded', startedAt: 0, completedAt: 1000,
    result: { result: 'a'.repeat(20000) },
  });
  assert.match(content, /RESULT TRUNCATED: 12000 of 20000/);
  assert.match(content, /task_status\("t1"\)/);
  assert.ok(content.startsWith('[BACKGROUND TASK completed successfully]'));
});

// ── the worker loop ───────────────────────────────────────────────────

test('the brief carries plan, done-when and files, and the outcome is graded from the report', async () => {
  const { tools, model, delivered } = setup({
    script: () => text('Wrote the file.\n\nDONE-WHEN REPORT\n1. PASS — out.txt exists\n2. FAIL — the test still fails'),
  });
  const started = await tools.executeTool('delegate_task', {
    task: 'Write out.txt', plan: ['create the file', 'run the test'], done_when: ['out.txt exists', 'test passes'], files: ['out.txt'], tools: false,
  }, webCtx());
  assert.equal(started.status, 'running');
  assert.ok(await until(() => delivered.length === 1));

  const brief = model.requests[0].messages[0].content;
  assert.match(brief, /^TASK\nWrite out\.txt/);
  assert.match(brief, /PLAN\n1\. create the file\n2\. run the test/);
  assert.match(brief, /DONE WHEN\n1\. out\.txt exists\n2\. test passes/);
  assert.match(brief, /FILES IN SCOPE\n- out\.txt/);
  assert.match(JSON.stringify(model.requests[0].system), /DONE-WHEN REPORT/);

  const turn = delivered[0];
  assert.equal(turn.trigger, 'task_complete');
  assert.match(turn.content, /^\[BACKGROUND TASK finished with problems\]/);
  assert.match(turn.content, /Outcome: degraded/);
  assert.match(turn.content, /- PASS: out\.txt exists — out\.txt exists/);
  assert.match(turn.content, /- FAIL: test passes — the test still fails/);

  const status = await tools.executeTool('task_status', { taskId: started.taskId }, webCtx());
  assert.equal(status.outcome, 'degraded');
  assert.equal(tools._activeSubagents, 0);
});

test('a task with no done-when is told so and still delivers', async () => {
  const { tools, delivered } = setup({ script: () => text('All good.') });
  const started = await tools.executeTool('delegate_task', { task: 'Look into it', tools: false }, webCtx());
  assert.match(started.note, /No done_when/);
  assert.ok(await until(() => delivered.length === 1));
  assert.match(delivered[0].content, /^\[BACKGROUND TASK completed successfully\]/);
});

test('cancel stops the model call in flight, delivers nothing and frees the slot once', async () => {
  const { tools, model, delivered, events } = setup({ script: () => 'hang' });
  const a = await tools.executeTool('delegate_task', { task: 'Slow one', tools: false }, webCtx());
  const b = await tools.executeTool('delegate_task', { task: 'Slow two', tools: false }, webCtx());
  assert.ok(await until(() => model.requests.length === 2));
  assert.equal(tools._activeSubagents, 2);

  const res = await tools.executeTool('task_cancel', { taskId: a.taskId }, webCtx());
  assert.equal(res.status, 'cancelled');
  assert.ok(await until(() => tools._activeSubagents === 1), 'the cancelled worker let go of its slot');
  await sleep(50);
  assert.equal(tools._activeSubagents, 1, 'and only its own slot');
  assert.equal(tools._delegatedTasks.get(a.taskId).status, 'cancelled');
  assert.equal(tools._delegatedTasks.get(a.taskId).outcome, 'cancelled');
  assert.equal(delivered.length, 0);
  assert.ok(events.some(e => e.type === 'subagent:error' && e.taskId === a.taskId && e.cancelled));

  await tools.executeTool('task_cancel', { taskId: b.taskId }, webCtx());
  assert.ok(await until(() => tools._activeSubagents === 0));
  assert.equal(delivered.length, 0);
});

test('a task that runs out of time is reported as timed out, with what it had so far', async () => {
  const { tools, delivered } = setup({ script: (n) => (n === 1 ? toolUse('graph_query', { query: 'x' }) : 'hang') });
  tools.executeTool = ((orig) => async function (name, input, ctx) {
    if (name === 'graph_query') return { results: [] };
    return orig.call(this, name, input, ctx);
  })(tools.executeTool);
  await tools.executeTool('delegate_task', { task: 'Never ends', timeoutSeconds: 0.15 }, webCtx());
  assert.ok(await until(() => delivered.length === 1));
  assert.match(delivered[0].content, /^\[BACKGROUND TASK timed out\]/);
  assert.match(delivered[0].content, /Outcome: timed_out/);
  assert.equal(tools._activeSubagents, 0);
});

test('tasks with the same join name come back as one combined result', async () => {
  const { tools, delivered, events } = setup({
    script: (n, opts) => text(/first/.test(opts.messages[0].content) ? 'Result of the first.' : 'Result of the second.'),
  });
  const a = await tools.executeTool('delegate_task', { task: 'Do the first part', join: 'parts', tools: false }, webCtx());
  const b = await tools.executeTool('delegate_task', { task: 'Do the second part', join: 'parts', tools: false }, webCtx());
  assert.equal(a.join, 'parts');
  assert.ok(await until(() => delivered.length >= 1));
  await sleep(80);
  assert.equal(delivered.length, 1, 'one turn for the whole group');
  const content = delivered[0].content;
  assert.match(content, /^\[BACKGROUND TASK GROUP "parts" finished: 2 tasks — 2 succeeded\]/);
  assert.match(content, /Result of the first\./);
  assert.match(content, /Result of the second\./);
  assert.ok(content.includes(a.taskId) && content.includes(b.taskId));
  assert.equal(events.filter(e => e.type === 'subagent:result').length, 2);
});

test('a join group waits for its slowest member and leaves out cancelled ones', async () => {
  const { tools, model, delivered } = setup({
    script: (n, opts) => (/slow/.test(opts.messages[0].content) ? 'hang' : text('Quick result.')),
  });
  await tools.executeTool('delegate_task', { task: 'quick part', join: 'g', tools: false }, webCtx());
  const slow = await tools.executeTool('delegate_task', { task: 'slow part', join: 'g', tools: false }, webCtx());
  assert.ok(await until(() => model.requests.length === 2));
  await sleep(100);
  assert.equal(delivered.length, 0, 'nothing is delivered while a member is running');
  await tools.executeTool('task_cancel', { taskId: slow.taskId }, webCtx());
  assert.ok(await until(() => delivered.length === 1));
  assert.match(delivered[0].content, /^\[BACKGROUND TASK completed successfully\]/);
  assert.match(delivered[0].content, /Quick result\./);
});

test('a task is invisible to other people and other chats', async () => {
  const { tools } = setup({ script: () => 'hang' });
  const started = await tools.executeTool('delegate_task', { task: 'Mine', tools: false }, webCtx());
  const other = webCtx({ sessionKey: 'webchat:bo:c9', channelId: 'webchat:bo:c9', userId: 'bo' });
  for (const [tool, input] of [['task_status', {}], ['task_cancel', {}], ['task_update', { message: 'do something else' }]]) {
    const res = await tools.executeTool(tool, { taskId: started.taskId, ...input }, other);
    assert.match(res.error, /Unknown taskId/, tool);
  }
  assert.equal(tools._delegatedTasks.get(started.taskId).status, 'running');
  // The same person from another of their chats can still reach it.
  const mine = await tools.executeTool('task_status', { taskId: started.taskId }, webCtx({ sessionKey: 'webchat:ana:c2', channelId: 'webchat:ana:c2' }));
  assert.equal(mine.status, 'running');
  await tools.executeTool('task_cancel', { taskId: started.taskId }, webCtx());
});

test('stopping a chat cancels its workers and nobody else\'s', async () => {
  const { tools, model, delivered } = setup({ script: () => 'hang' });
  const mine = await tools.executeTool('delegate_task', { task: 'Mine', tools: false }, webCtx());
  const theirs = await tools.executeTool('delegate_task', { task: 'Theirs', tools: false }, webCtx({ sessionKey: 'webchat:bo:c9', channelId: 'webchat:bo:c9', userId: 'bo' }));
  assert.ok(await until(() => model.requests.length === 2));
  const cancelled = tools.cancelSessionTasks({ sessionKey: 'webchat:ana:c1' });
  assert.deepEqual(cancelled, [mine.taskId]);
  assert.equal(tools._delegatedTasks.get(theirs.taskId).status, 'running');
  assert.ok(await until(() => tools._activeSubagents === 1));
  assert.equal(delivered.length, 0);
  tools.cancelSessionTasks({ sessionKey: 'webchat:bo:c9' });
});

test('a worker acts with the role of the person who asked', async () => {
  const { tools, delivered } = setup({ script: (n) => (n === 1 ? toolUse('graph_query', { query: 'x' }) : text('ok')) });
  const seen = [];
  tools.executeTool = ((orig) => async function (name, input, ctx) {
    if (name === 'graph_query') { seen.push(ctx); return { results: [] }; }
    return orig.call(this, name, input, ctx);
  })(tools.executeTool);
  await tools.executeTool('delegate_task', { task: 'Check the graph' }, webCtx({ userRole: 'admin' }));
  assert.ok(await until(() => delivered.length === 1));
  assert.equal(seen[0].userRole, 'admin');
  assert.equal(seen[0].userId, 'ana');
});

// ── restart ───────────────────────────────────────────────────────────

test('tasks running at a restart are reported as interrupted and not run again', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spore-delegation-restart-'));
  const before = setup({ script: () => 'hang', dir });
  const started = await before.tools.executeTool('delegate_task', { task: 'Long job', done_when: ['report written'], tools: false }, webCtx());
  const file = path.join(dir, 'delegated-tasks.json');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).tasks[0].status, 'running');

  // A new process: nothing in memory, only the file.
  const after = setup({ script: () => text('should never be called'), dir });
  const interrupted = after.tools.restoreDelegatedTasks({ deliverAfterMs: 10 });
  assert.equal(interrupted.length, 1);
  assert.ok(await until(() => after.delivered.length === 1));
  assert.match(after.delivered[0].content, /^\[BACKGROUND TASK interrupted by a server restart\]/);
  assert.match(after.delivered[0].content, /It was not run again/);
  assert.equal(after.delivered[0].sessionKey, 'webchat:ana:c1');
  assert.equal(after.model.requests.length, 0);
  const status = await after.tools.executeTool('task_status', { taskId: started.taskId }, webCtx());
  assert.equal(status.status, 'aborted_restart');

  // A second restart does not report it again.
  const third = setup({ dir });
  assert.equal(third.tools.restoreDelegatedTasks({ deliverAfterMs: 10 }).length, 0);
  await before.tools.executeTool('task_cancel', { taskId: started.taskId }, webCtx());
});

// ── Spore Code sessions ───────────────────────────────────────────────

const cliCtx = (over = {}) => ({
  sessionKey: 'channel:cli:ana@proj', channelId: 'cli:ana@proj', platform: 'cli', userId: 'ana', userRole: 'cli',
  userMessage: 'fix the bug',
  projectContext: { cwd: '/home/ana/proj', mode: 'execute', localTools: ['exec', 'read_file', 'write_file', 'edit_file', 'grep', 'glob', 'list_dir', 'git_status'] },
  ...over,
});

test('in a Spore Code session the worker\'s file tools run on the user\'s machine', async () => {
  const { tools, model, delivered } = setup({
    script: (n) => (n === 1 ? toolUse('read_file', { path: 'src/a.js' }) : text('Read it.')),
  });
  const bridged = [];
  tools._cliToolBridge = async (sessionId, name, input, toolId, meta) => {
    bridged.push({ sessionId, name, input, toolId, meta });
    return { content: 'const a = 1;' };
  };
  const started = await tools.executeTool('delegate_task', { task: 'Read src/a.js' }, cliCtx());
  assert.ok(await until(() => delivered.length === 1));

  const offered = model.requests[0].tools.map(t => t.name);
  for (const name of ['exec', 'read_file', 'edit_file', 'grep', 'list_dir', 'git_status', 'web_search']) assert.ok(offered.includes(name), name);
  for (const name of ['web_serve', 'browser', 'message_send', 'save_tool', 'delegate_task', 'run_tests']) assert.ok(!offered.includes(name), name);
  assert.match(JSON.stringify(model.requests[0].system), /on the user's own machine in \/home\/ana\/proj/);

  assert.equal(bridged.length, 1);
  assert.equal(bridged[0].sessionId, 'cli:ana@proj');
  assert.equal(bridged[0].name, 'read_file');
  assert.deepEqual(bridged[0].meta, { taskId: started.taskId });
  assert.match(JSON.stringify(model.requests[1].messages), /const a = 1;/);
  assert.equal(delivered[0].platform, 'cli');
});

test('a Spore Code worker cannot write in plan mode and says so when the client is gone', async () => {
  const { tools, model, delivered } = setup({
    script: (n) => (n === 1 ? toolUse('write_file', { path: 'a.txt', content: 'x' }) : text('Could not write.')),
  });
  let bridgeCalls = 0;
  tools._cliToolBridge = async () => { bridgeCalls++; return { ok: true }; };
  await tools.executeTool('delegate_task', { task: 'Write a.txt' }, cliCtx({ projectContext: { cwd: '/p', mode: 'plan', localTools: ['write_file', 'read_file'] } }));
  assert.ok(await until(() => delivered.length === 1));
  assert.equal(bridgeCalls, 0, 'plan mode blocks the write before it reaches the client');
  assert.match(JSON.stringify(model.requests[1].messages), /plan/i);

  const second = setup({ script: (n) => (n === 1 ? toolUse('read_file', { path: 'a.txt' }) : text('No client.')) });
  second.tools._cliToolBridge = null;
  second.tools._wireWebGatewayBroadcaster = () => false;
  await second.tools.executeTool('delegate_task', { task: 'Read a.txt' }, cliCtx());
  assert.ok(await until(() => second.delivered.length === 1));
  assert.match(JSON.stringify(second.model.requests[1].messages), /cannot be reached from this task/);
});

test('the gateway labels a worker\'s tool request with its task', async () => {
  const sent = [];
  const peers = [];
  const ws = { readyState: 1, _pendingTools: new Map(), send: (raw) => sent.push(JSON.parse(raw)) };
  const gw = Object.create(WebGateway.prototype);
  gw.log = logger();
  gw._sendToSession = (sessionId, payload) => peers.push({ sessionId, payload });
  gw._getOriginClient = (sessionId) => (sessionId === 'cli:ana@proj' ? ws : null);

  const pending = gw.requestCliToolForSession('cli:ana@proj', 'exec', { command: 'ls' }, 'sub_t1_tu1', { taskId: 't1' });
  assert.deepEqual(sent[0], { type: 'tool:request', id: 'sub_t1_tu1', name: 'exec', input: { command: 'ls' }, taskId: 't1', origin: 'subagent' });
  assert.equal(peers[0].payload.type, 'tool:pending');
  assert.equal(peers[0].payload.taskId, 't1');
  const entry = ws._pendingTools.get('sub_t1_tu1');
  clearTimeout(entry.ackTimeout); clearTimeout(entry.timeout);
  entry.resolve({ stdout: 'a.txt' });
  assert.deepEqual(await pending, { stdout: 'a.txt' });

  const gone = await gw.requestCliToolForSession('cli:nobody', 'exec', { command: 'ls' }, 'x', { taskId: 't1' });
  assert.equal(gone.cliLocalOnly, true);
});

test('cancelling a worker ends the shell command it is waiting on', async () => {
  const { tools, delivered } = setup({ script: (n) => (n === 1 ? toolUse('exec', { command: 'sleep 30 && echo late > late.txt', timeout: 60000 }) : text('done')) });
  const started = await tools.executeTool('delegate_task', { task: 'Run a slow command' }, webCtx());
  assert.ok(await until(() => tools._delegatedTasks.get(started.taskId)._slotReleased !== true && tools._activeSubagents === 1));
  await sleep(300); // let the command start
  const at = Date.now();
  await tools.executeTool('task_cancel', { taskId: started.taskId }, webCtx());
  assert.equal(tools._delegatedTasks.get(started.taskId).outcome, 'cancelled', 'graded at once, not when the command unwinds');
  assert.ok(await until(() => tools._activeSubagents === 0, 5000), 'the worker let go without waiting 30s');
  assert.ok(Date.now() - at < 5000);
  assert.equal(delivered.length, 0);
});

test('a dropped connection to the model is retried', async () => {
  let calls = 0;
  const { tools, delivered } = setup();
  tools.llmClient = {
    messages: {
      stream() {
        calls++;
        return {
          on() { return this; },
          finalMessage: () => (calls === 1 ? Promise.reject(new TypeError('fetch failed')) : Promise.resolve(text('Recovered.'))),
        };
      },
    },
  };
  await tools.executeTool('delegate_task', { task: 'Flaky network', tools: false }, webCtx());
  assert.ok(await until(() => delivered.length === 1, 9000));
  assert.equal(calls, 2);
  assert.match(delivered[0].content, /^\[BACKGROUND TASK completed successfully\]/);
});

test('a chat reports its running workers, and counts as busy while they run', () => {
  const tools = Object.create(ToolSystem.prototype);
  tools._delegatedTasks = new Map([
    ['t1', { taskId: 't1', status: 'running', sessionKey: 'webchat:u:a', task: 'x'.repeat(500), model: 'm', startedAt: 5, join: 'g' }],
    ['t2', { taskId: 't2', status: 'done', sessionKey: 'webchat:u:a', task: 'old' }],
    ['t3', { taskId: 't3', status: 'running', sessionKey: 'webchat:u:b', task: 'other' }],
  ]);
  const mine = tools.runningTasksForSession('webchat:u:a');
  assert.deepStrictEqual(mine.map(t => t.taskId), ['t1']);
  assert.strictEqual(mine[0].task.length, 300);
  assert.strictEqual(mine[0].join, 'g');
  assert.deepStrictEqual(tools.runningTasksForSession('webchat:u:none'), []);
  const busy = tools.busySessions(new Set(['webchat:u:c']));
  assert.strictEqual(busy.has('webchat:u:a'), true);
  assert.strictEqual(busy.has('webchat:u:c'), true);
  assert.strictEqual(busy.has('webchat:u:none'), false);
});

test('a worker can look at an image: the picture reaches its model', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deleg-img-'));
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
  fs.writeFileSync(path.join(dir, 'shot.png'), png);
  const { tools, model, delivered } = setup({
    dir,
    script: (n) => (n === 1 ? toolUse('view_image', { path: path.join(dir, 'shot.png') }) : text('It is a single pixel.')),
  });
  tools._agent._loadInlineImageBlocks = async (paths) => paths.map(p => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: fs.readFileSync(p).toString('base64') } }));
  await tools.executeTool('delegate_task', { task: 'Look at shot.png and describe it' }, webCtx());
  assert.ok(await until(() => delivered.length === 1));
  assert.ok(model.requests[0].tools.some(t => t.name === 'view_image'), 'the worker is offered view_image');
  const last = model.requests[1].messages[model.requests[1].messages.length - 1];
  assert.equal(last.role, 'user');
  assert.ok(last.content.some(b => b.type === 'image' && b.source.data === png.toString('base64')), 'the image block follows the tool result');
  const result = last.content.find(b => b.type === 'tool_result');
  assert.doesNotMatch(result.content, /_inlineImagePaths/);
  assert.match(result.content, /"ok":true/);
});

test('task deliveries run in parallel across different chats but serialize within the same chat', async () => {
  const { tools } = setup();
  let releaseChatA;
  const chatABlocked = new Promise(resolve => { releaseChatA = resolve; });
  const started = [];
  const finished = [];
  let chatASameSessionOverlap = false;
  let chatAActive = 0;

  tools._agent.processMessage = async (opts) => {
    started.push(opts.sessionKey);
    if (opts.sessionKey === 'webchat:ana:a') {
      chatAActive++;
      if (chatAActive > 1) chatASameSessionOverlap = true;
      if (started.filter(k => k === 'webchat:ana:a').length === 1) {
        await chatABlocked;
      }
      chatAActive--;
    }
    finished.push(opts.sessionKey);
    return { text: `done:${opts.sessionKey}` };
  };

  const makeEntry = (taskId, sessionKey, channelId) => ({
    taskId,
    channelId,
    sessionKey,
    platform: 'web',
    userId: 'ana',
    status: 'done',
    outcome: 'succeeded',
    startedAt: Date.now() - 1000,
    completedAt: Date.now(),
    result: { result: `result:${taskId}` },
  });

  // Start a slow delivery on chat A, then immediately deliver to chat A (2nd) and chat B.
  tools._deliverTaskResult('t-a1', makeEntry('t-a1', 'webchat:ana:a', 'web:chat:a'));
  tools._deliverTaskResult('t-a2', makeEntry('t-a2', 'webchat:ana:a', 'web:chat:a'));
  tools._deliverTaskResult('t-b1', makeEntry('t-b1', 'webchat:ana:b', 'web:chat:b'));

  // Chat B must start and finish while chat A's first delivery is still blocked.
  assert.ok(await until(() => finished.includes('webchat:ana:b')), 'chat B delivery should not block behind chat A');
  assert.equal(started.filter(k => k === 'webchat:ana:a').length, 1, 'second delivery to chat A must wait for first');

  releaseChatA();
  assert.ok(await until(() => finished.length === 3));
  assert.equal(chatASameSessionOverlap, false, 'same-session deliveries must never overlap');
  assert.equal(tools._deliveryQueues.size, 0, 'completed per-session delivery queues should clean up');
});

test('web task_complete delivery submits on the interactive lane so it is not preempted or serialized by deferred=1', async () => {
  const { tools } = setup();
  const submitted = [];
  tools._jobQueue = {
    async submitAgentTurn(opts, meta) {
      submitted.push({ opts, meta });
      return { text: 'delivered' };
    },
  };

  tools._deliverTaskResult('t-lane', {
    taskId: 't-lane',
    channelId: 'web:chat:lane',
    sessionKey: 'webchat:ana:lane',
    platform: 'web',
    userId: 'ana',
    status: 'done',
    outcome: 'succeeded',
    startedAt: Date.now() - 1000,
    completedAt: Date.now(),
    result: { result: 'ok' },
  });

  assert.ok(await until(() => submitted.length === 1));
  assert.equal(submitted[0].meta.lane, 'interactive');
  assert.equal(submitted[0].meta.priority, 90);
  assert.equal(submitted[0].meta.route, 'task_complete');
  assert.equal(submitted[0].meta.allowInterjection, false);
});

// ── Two-Level Sub-Agent Triforce upgrades ─────────────────────────────

test('delegate_task schema exposes persona: "verifier", verify_cmd, and verify_cwd', () => {
  const { tools } = setup();
  const def = tools.getToolDefinitions().find(t => t.name === 'delegate_task');
  assert.ok(def, 'delegate_task definition exists');
  assert.deepEqual(def.input_schema.properties.persona.enum, ['researcher', 'verifier']);
  assert.equal(def.input_schema.properties.verify_cmd.type, 'string');
  assert.equal(def.input_schema.properties.verify_cwd.type, 'string');
});

test('persona: "verifier" is strictly read-only with inspection tools and blocks write/edit attempts', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spore-verifier-'));
  const target = path.join(dir, 'sample.js');
  fs.writeFileSync(target, 'module.exports = { ok: true };\n');
  const { tools, model, delivered } = setup({
    dir,
    script: (n) => {
      if (n === 1) return toolUse('write_file', { path: target, content: 'hacked' }, 'tu_bad');
      if (n === 2) return toolUse('read_file', { path: target }, 'tu_ok');
      return text('Verified sample.js.\n\nDONE-WHEN REPORT\n1. PASS — inspected sample.js directly');
    },
  });
  await tools.executeTool('delegate_task', {
    task: 'Audit sample.js for defects',
    persona: 'verifier',
    done_when: ['sample.js inspected'],
  }, webCtx());
  assert.ok(await until(() => delivered.length === 1));

  const offered = model.requests[0].tools.map(t => t.name);
  for (const ro of ['read_file', 'grep', 'glob', 'list_dir', 'git_status', 'git_diff', 'view_image', 'graph_query']) {
    assert.ok(offered.includes(ro), `verifier should include ${ro}`);
  }
  for (const rw of ['write_file', 'edit_file', 'patch_file', 'exec', 'save_tool', 'graph_update', 'graph_delete']) {
    assert.ok(!offered.includes(rw), `verifier must exclude ${rw}`);
  }
  assert.match(JSON.stringify(model.requests[0].system), /adversarial VERIFIER/i);
  // Even if the model tries to call write_file, runtime blocks it and file stays intact.
  const toolResultErrors = model.requests[1].messages
    .flatMap(m => Array.isArray(m.content) ? m.content : [])
    .filter(b => b?.type === 'tool_result')
    .map(b => { try { return JSON.parse(b.content).error || ''; } catch { return String(b.content || ''); } })
    .join('\n');
  assert.match(toolResultErrors, /not allowed in read-only "verifier" persona/);
  assert.equal(fs.readFileSync(target, 'utf8'), 'module.exports = { ok: true };\n');
  assert.match(delivered[0].content, /Outcome: succeeded/);
});

test('persona: "verifier" in CLI sessions filters to advertised read-only CLI tools', async () => {
  const { tools, model, delivered } = setup({
    script: () => text('Audit clean.'),
  });
  await tools.executeTool('delegate_task', {
    task: 'Audit diff in repo',
    persona: 'verifier',
  }, cliCtx({
    projectContext: { cwd: '/home/ana/proj', mode: 'execute', localTools: ['read_file', 'grep', 'git_diff', 'write_file', 'exec'] },
  }));
  assert.ok(await until(() => delivered.length === 1));
  const offered = model.requests[0].tools.map(t => t.name);
  assert.ok(offered.includes('read_file'));
  assert.ok(offered.includes('grep'));
  assert.ok(offered.includes('git_diff'));
  assert.ok(!offered.includes('list_dir'), 'unadvertised CLI-new tool excluded');
  assert.ok(!offered.includes('write_file'), 'mutating tool excluded');
  assert.ok(!offered.includes('exec'), 'exec excluded');
  assert.ok(!offered.includes('browser'), 'non-CLI server browser excluded');
});

test('verify_cmd auto-retries on failure and succeeds after local Fix round', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spore-verify-fix-'));
  const target = path.join(dir, 'math.js');
  fs.writeFileSync(target, 'module.exports = () => 1;\n');

  const { tools, model, delivered } = setup({
    dir,
    script: (n) => {
      if (n === 1) return toolUse('write_file', { path: target, content: 'module.exports = () => 2;\n' }, 'tu_1');
      if (n === 2) return text('Updated math.js.\n\nDONE-WHEN REPORT\n1. PASS — updated math.js');
      // After runtime verify_cmd fails (expected 42, got 2), worker fixes it in local Fix round 1:
      if (n === 3) return toolUse('write_file', { path: target, content: 'module.exports = () => 42;\n' }, 'tu_2');
      return text('Fixed math.js to return 42.\n\nDONE-WHEN REPORT\n1. PASS — math.js now returns 42');
    },
  });

  const started = await tools.executeTool('delegate_task', {
    task: 'Make math.js return 42',
    files: [target],
    done_when: ['math.js returns 42'],
    verify_cmd: `node -e "const fn = require('${target}'); if (fn() !== 42) { console.error('got ' + fn()); process.exit(1); }"`,
    verify_cwd: dir,
  }, webCtx());
  assert.ok(await until(() => delivered.length === 1, 8000));

  assert.equal(model.requests.length, 4, 'worker ran 1 fix round after initial verify_cmd failure');
  assert.match(JSON.stringify(model.requests[2].messages), /Independent runtime verification FAILED \(fix round 1\/2\)/);
  assert.match(JSON.stringify(model.requests[2].messages), /got 2/);
  assert.match(delivered[0].content, /^\[BACKGROUND TASK completed successfully\]/);
  assert.match(delivered[0].content, /Outcome: succeeded/);
  assert.match(delivered[0].content, /Runtime verify_cmd \[PASS \(exit 0\)\]/);

  const status = await tools.executeTool('task_status', { taskId: started.taskId }, webCtx());
  assert.equal(status.outcome, 'succeeded');
  assert.equal(status.traceAudit.verifyCmd.ok, true);
  assert.equal(status.traceAudit.verifyCmd.exitCode, 0);
});

test('verify_cmd persistent failure exhausts 2 fix rounds and forces degraded outcome even if worker claims PASS', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spore-verify-fail-'));
  const { tools, model, delivered } = setup({
    dir,
    script: () => text('All set!\n\nDONE-WHEN REPORT\n1. PASS — everything works great'),
  });

  const started = await tools.executeTool('delegate_task', {
    task: 'Fix broken check',
    done_when: ['check passes'],
    verify_cmd: 'echo "assertion failed" >&2 && exit 1',
    verify_cwd: dir,
  }, webCtx());
  assert.ok(await until(() => delivered.length === 1, 8000));

  // Initial attempt + 2 local Fix rounds = 3 model calls total.
  assert.equal(model.requests.length, 3);
  assert.match(delivered[0].content, /^\[BACKGROUND TASK finished with problems\]/);
  assert.match(delivered[0].content, /Outcome: degraded/);
  assert.match(delivered[0].content, /runtime verify_cmd failed \(exit 1\)/);
  assert.match(delivered[0].content, /Runtime verify_cmd \[FAIL \(exit 1\)\]/);

  const status = await tools.executeTool('task_status', { taskId: started.taskId }, webCtx());
  assert.equal(status.outcome, 'degraded');
  assert.equal(status.traceAudit.verifyCmd.ok, false);
  assert.equal(status.traceAudit.verifyCmd.exitCode, 1);
});

test('traceAudit downgrades out-of-scope file edits to degraded even if worker claims PASS', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spore-scope-'));
  const allowed = path.join(dir, 'allowed.js');
  const forbidden = path.join(dir, 'forbidden.js');
  fs.writeFileSync(allowed, 'const a = 1;\n');
  fs.writeFileSync(forbidden, 'const b = 1;\n');

  const { tools, delivered } = setup({
    dir,
    script: (n) => {
      if (n === 1) return toolUse('write_file', { path: forbidden, content: 'const b = 2;\n' }, 'tu_1');
      if (n === 2) return toolUse('read_file', { path: forbidden }, 'tu_2');
      return text('Done.\n\nDONE-WHEN REPORT\n1. PASS — edited and verified');
    },
  });

  const started = await tools.executeTool('delegate_task', {
    task: 'Update allowed.js only',
    files: [allowed],
    done_when: ['allowed.js updated'],
  }, webCtx());
  assert.ok(await until(() => delivered.length === 1));

  assert.match(delivered[0].content, /Outcome: degraded/);
  assert.match(delivered[0].content, /out-of-scope/i);
  assert.match(delivered[0].content, /forbidden\.js/);
  const status = await tools.executeTool('task_status', { taskId: started.taskId }, webCtx());
  assert.equal(status.outcome, 'degraded');
  assert.deepEqual(status.traceAudit.outOfScopeFiles, [forbidden]);
});

test('SPORE_HARNESS=triforce nudges unchecked edits once and downgrades to degraded if still unverified', async () => {
  const prevHarness = process.env.SPORE_HARNESS;
  process.env.SPORE_HARNESS = 'triforce';
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spore-triforce-'));
    const target = path.join(dir, 'app.js');
    const { tools, model, delivered } = setup({
      dir,
      script: (n) => {
        if (n === 1) return toolUse('write_file', { path: target, content: 'module.exports = 1;\n' }, 'tu_1');
        // Ignores the post-edit verification nudge and claims PASS without checking.
        return text('Finished.\n\nDONE-WHEN REPORT\n1. PASS — app.js written');
      },
    });

    const started = await tools.executeTool('delegate_task', {
      task: 'Write app.js',
      files: [target],
      done_when: ['app.js written'],
    }, webCtx());
    assert.ok(await until(() => delivered.length === 1));

    // Call 1: write_file; Call 2: tries to finish -> nudged once; Call 3: still doesn't check -> finalized as degraded.
    assert.equal(model.requests.length, 3);
    assert.match(JSON.stringify(model.requests[2].messages), /Trace audit detected file edits after your last verification check/);
    assert.match(delivered[0].content, /Outcome: degraded/);
    assert.match(delivered[0].content, /wrote files without running a post-edit check/);

    const status = await tools.executeTool('task_status', { taskId: started.taskId }, webCtx());
    assert.equal(status.outcome, 'degraded');
    assert.equal(status.traceAudit.wroteFiles, true);
    assert.equal(status.traceAudit.checkedAfterLastWrite, false);
    assert.equal(status.traceAudit.lastEditStep, 0);
    assert.equal(status.traceAudit.lastCheckStep, -1);
  } finally {
    if (prevHarness === undefined) delete process.env.SPORE_HARNESS;
    else process.env.SPORE_HARNESS = prevHarness;
  }
});

test('gradeOutcome and taskBlock integrate traceAudit fields cleanly', () => {
  const failVerify = delegation.gradeOutcome({
    status: 'done',
    result: { result: 'PASS' },
    criteria: [{ item: 'tests', verdict: 'PASS', evidence: 'claimed' }],
    traceAudit: { wroteFiles: true, checkedAfterLastWrite: true, outOfScopeFiles: [], verifyCmd: { command: 'npm test', ok: false, exitCode: 2, output: 'boom' }, strictTrace: false },
  });
  assert.equal(failVerify.outcome, 'degraded');
  assert.match(failVerify.reason, /verify_cmd failed \(exit 2\)/);

  const uncheckedStrict = delegation.gradeOutcome({
    status: 'done',
    result: { result: 'PASS' },
    criteria: [{ item: 'edit', verdict: 'PASS', evidence: 'done' }],
    traceAudit: { wroteFiles: true, checkedAfterLastWrite: false, outOfScopeFiles: [], verifyCmd: null, strictTrace: true },
  });
  assert.equal(uncheckedStrict.outcome, 'degraded');
  assert.match(uncheckedStrict.reason, /without running a post-edit check/);

  // Non-strict mode without verify_cmd failure or out-of-scope edits preserves backward compatibility.
  const uncheckedDefault = delegation.gradeOutcome({
    status: 'done',
    result: { result: 'PASS' },
    criteria: [{ item: 'edit', verdict: 'PASS', evidence: 'done' }],
    traceAudit: { wroteFiles: true, checkedAfterLastWrite: false, outOfScopeFiles: [], verifyCmd: null, strictTrace: false },
  });
  assert.equal(uncheckedDefault.outcome, 'succeeded');

  const delivery = delegation.buildDeliveryContent({
    taskId: 't-audit',
    status: 'done',
    outcome: 'degraded',
    outcomeReason: failVerify.reason,
    startedAt: 0,
    completedAt: 1000,
    traceAudit: {
      wroteFiles: true,
      checkedAfterLastWrite: false,
      filesTouched: ['src/a.js'],
      outOfScopeFiles: ['src/b.js'],
      verifyCmd: { command: 'node --test', ok: false, exitCode: 1, output: '1 failed' },
    },
    result: { result: 'claimed ok' },
  });
  assert.match(delivery, /Trace audit:/);
  assert.match(delivery, /checked after last write: NO/);
  assert.match(delivery, /Out-of-scope edits: src\/b\.js/);
  assert.match(delivery, /Runtime verify_cmd \[FAIL \(exit 1\)\]: node --test/);
  assert.match(delivery, /Output: 1 failed/);
});

// ── Regression tests for DEFECT-A1 through DEFECT-A5 ──────────────────

test('DEFECT-A1: persona "verifier" blocks mutating webapp_request methods and mutating browser actions at runtime', async () => {
  const { tools, model, delivered } = setup({
    script: (n) => {
      if (n === 1) return toolUse('webapp_request', { method: 'POST', path: '/api/items', body: { a: 1 } }, 'tu_post');
      if (n === 2) return toolUse('webapp_request', { method: 'DELETE', path: '/api/items/1' }, 'tu_del');
      if (n === 3) return toolUse('webapp_request', { method: 'GET', path: '/api/health' }, 'tu_get');
      if (n === 4) return toolUse('browser', { action: 'click', selector: '#delete-btn' }, 'tu_click');
      if (n === 5) return toolUse('browser', { action: 'type', selector: 'input', text: 'bad' }, 'tu_type');
      if (n === 6) return toolUse('browser', { action: 'close' }, 'tu_close');
      if (n === 7) return toolUse('browser', { action: 'snapshot' }, 'tu_snap');
      return text('Audit finished.\n\nDONE-WHEN REPORT\n1. PASS — probed read-only endpoints');
    },
  });
  // Make webapp_request & browser appear in tool definitions so verifier offers them.
  tools.gateway = { _server: {} };
  const origGetDefs = tools.getToolDefinitions.bind(tools);
  tools.getToolDefinitions = () => {
    const defs = origGetDefs();
    if (!defs.some(t => t.name === 'browser')) {
      defs.push({ name: 'browser', description: 'browser', input_schema: { type: 'object', properties: { action: { type: 'string' } } } });
    }
    return defs;
  };
  const executed = [];
  const origExec = tools.executeTool.bind(tools);
  tools.executeTool = async (name, input, ctx) => {
    if (name === 'webapp_request' || name === 'browser') {
      executed.push({ name, input });
      return { ok: true, name, input };
    }
    return origExec(name, input, ctx);
  };

  await tools.executeTool('delegate_task', {
    task: 'Verify web endpoints read-only',
    persona: 'verifier',
    done_when: ['probed safely'],
  }, webCtx());
  assert.ok(await until(() => delivered.length === 1));

  // Only GET webapp_request and snapshot browser should have executed.
  assert.deepEqual(executed.map(e => `${e.name}:${e.input.method || e.input.action}`), [
    'webapp_request:GET',
    'browser:snapshot',
  ]);
  const allToolResults = model.requests[model.requests.length - 1].messages
    .flatMap(m => Array.isArray(m.content) ? m.content : [])
    .filter(b => b?.type === 'tool_result')
    .map(b => { try { return JSON.parse(b.content).error || ''; } catch { return String(b.content || ''); } })
    .join('\n');
  assert.match(allToolResults, /HTTP method "POST" on webapp_request is not allowed/);
  assert.match(allToolResults, /HTTP method "DELETE" on webapp_request is not allowed/);
  assert.match(allToolResults, /Browser action "click" is not allowed/);
  assert.match(allToolResults, /Browser action "type" is not allowed/);
  assert.match(allToolResults, /Browser action "close" is not allowed/);
  assert.match(delivered[0].content, /Outcome: succeeded/);
});

test('DEFECT-A2: verify_cmd on CLI tasks routes through the CLI tool bridge and handles unavailable bridge gracefully', async () => {
  const { tools, model, delivered } = setup({
    script: (n) => {
      if (n === 1) return text('Updated locally.\n\nDONE-WHEN REPORT\n1. PASS — updated');
      return text('Fixed after CLI verify.\n\nDONE-WHEN REPORT\n1. PASS — fixed and verified');
    },
  });
  const bridged = [];
  let verifyAttempt = 0;
  tools._cliToolBridge = async (sessionId, name, input, toolId, meta) => {
    bridged.push({ sessionId, name, input, toolId, meta });
    verifyAttempt++;
    if (verifyAttempt === 1) return { exitCode: 1, stderr: 'test failed on laptop' };
    return { exitCode: 0, stdout: 'all 5 tests passed on laptop' };
  };

  const started = await tools.executeTool('delegate_task', {
    task: 'Fix laptop repo bug',
    done_when: ['tests pass'],
    verify_cmd: 'npm test',
  }, cliCtx({ projectContext: { cwd: '/Users/nonexistent-laptop/myrepo', mode: 'execute', localTools: ['exec', 'read_file', 'edit_file'] } }));
  assert.ok(await until(() => delivered.length === 1));

  // Verify it routed via CLI bridge (never failed with ENOENT on server host) and succeeded after fix round 1.
  assert.equal(bridged.length, 2);
  assert.equal(bridged[0].sessionId, 'cli:ana@proj');
  assert.equal(bridged[0].name, 'exec');
  assert.equal(bridged[0].input.command, 'npm test');
  assert.equal(bridged[0].input.workdir, '/Users/nonexistent-laptop/myrepo');
  assert.equal(bridged[0].meta.verifyCmd, true);
  assert.equal(model.requests.length, 2);
  assert.match(delivered[0].content, /Outcome: succeeded/);

  // When bridge is unavailable, verify_cmd reports skipped and degrades without wasting fix rounds.
  const second = setup({
    script: () => text('Done.\n\nDONE-WHEN REPORT\n1. PASS — done'),
  });
  second.tools._cliToolBridge = null;
  second.tools._wireWebGatewayBroadcaster = () => false;
  const started2 = await second.tools.executeTool('delegate_task', {
    task: 'Fix with offline client',
    done_when: ['tests pass'],
    verify_cmd: 'npm test',
  }, cliCtx({ projectContext: { cwd: '/Users/nonexistent-laptop/myrepo', mode: 'execute', localTools: ['exec'] } }));
  assert.ok(await until(() => second.delivered.length === 1));
  assert.equal(second.model.requests.length, 1, 'should not burn fix rounds when CLI bridge is unavailable');
  const st2 = await second.tools.executeTool('task_status', { taskId: started2.taskId }, cliCtx());
  assert.equal(st2.outcome, 'degraded');
  assert.equal(st2.traceAudit.verifyCmd.skipped, true);
  assert.match(second.delivered[0].content, /SKIPPED \(CLI unavailable\)/);
});

test('DEFECT-A3: _runSubagentVerifyCmd distinguishes abort/timeout and strictTrace rejects weak checks', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spore-a3-'));
  const { tools } = setup({ dir });

  // Abort handling
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 50);
  const abortedRes = await tools._runSubagentVerifyCmd('sleep 5', { cwd: dir, signal: ac.signal });
  assert.equal(abortedRes.ok, false);
  assert.equal(abortedRes.aborted, true);
  assert.equal(abortedRes.exitCode, null);

  // Timeout handling
  const timedOutRes = await tools._runSubagentVerifyCmd('sleep 5', { cwd: dir, timeoutMs: 80 });
  assert.equal(timedOutRes.ok, false);
  assert.equal(timedOutRes.aborted, undefined);
  assert.equal(timedOutRes.timedOut, true);

  // strictTrace (Triforce) rejects weak checks like read_file, node --check, git diff; accepts strong checks
  const fileA = path.join(dir, 'a.js');
  const weakReadAudit = tools._computeSubagentTraceAudit([
    { name: 'write_file', input: { path: fileA, content: 'module.exports = 1;' }, failed: false },
    { name: 'read_file', input: { path: fileA }, failed: false },
  ], [fileA], null, { strictTrace: true, cwd: dir });
  assert.equal(weakReadAudit.checkedAfterLastWrite, false, 'read_file must not pass strictTrace');

  const weakSyntaxAudit = tools._computeSubagentTraceAudit([
    { name: 'write_file', input: { path: fileA, content: 'module.exports = 1;' }, failed: false },
    { name: 'exec', input: { command: `node --check ${fileA}` }, failed: false },
  ], [fileA], null, { strictTrace: true, cwd: dir });
  assert.equal(weakSyntaxAudit.checkedAfterLastWrite, false, 'node --check must not pass strictTrace');

  const weakDiffAudit = tools._computeSubagentTraceAudit([
    { name: 'write_file', input: { path: fileA, content: 'module.exports = 1;' }, failed: false },
    { name: 'exec', input: { command: 'git diff' }, failed: false },
  ], [fileA], null, { strictTrace: true, cwd: dir });
  assert.equal(weakDiffAudit.checkedAfterLastWrite, false, 'git diff must not pass strictTrace');

  // Non-strict mode still accepts read_file for backward compatibility
  const nonStrictRead = tools._computeSubagentTraceAudit([
    { name: 'write_file', input: { path: fileA, content: 'module.exports = 1;' }, failed: false },
    { name: 'read_file', input: { path: fileA }, failed: false },
  ], [fileA], null, { strictTrace: false, cwd: dir });
  assert.equal(nonStrictRead.checkedAfterLastWrite, true);

  // Strong check passes strictTrace
  const strongAudit = tools._computeSubagentTraceAudit([
    { name: 'write_file', input: { path: fileA, content: 'module.exports = 1;' }, failed: false },
    { name: 'exec', input: { command: `node --test ${fileA}` }, failed: false },
  ], [fileA], null, { strictTrace: true, cwd: dir });
  assert.equal(strongAudit.checkedAfterLastWrite, true, 'node --test must pass strictTrace');
});

test('DEFECT-A4: outOfScopeFiles resolves relative scope accurately without basename false negatives and tracks patch_file paths', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spore-a4-'));
  const { tools } = setup({ dir });

  // Relative scope "index.js" must NOT allow editing "/other/dir/index.js"
  const basenameBypass = tools._computeSubagentTraceAudit([
    { name: 'write_file', input: { path: '/other/dir/index.js', content: 'x' }, failed: false },
  ], ['index.js'], null, { strictTrace: false, cwd: dir });
  assert.deepEqual(basenameBypass.outOfScopeFiles, ['/other/dir/index.js']);

  // Relative scope "./src/app.js" matches path resolved against workspacePath or cwd
  const relInScope = tools._computeSubagentTraceAudit([
    { name: 'write_file', input: { path: path.join(dir, 'src/app.js'), content: 'x' }, failed: false },
  ], ['./src/app.js'], null, { strictTrace: false, cwd: dir });
  assert.deepEqual(relInScope.outOfScopeFiles, []);

  // Multi-file unified diff in patch_file extracts every modified file path for scope checking
  const diff = [
    '--- a/src/allowed.js',
    '+++ b/src/allowed.js',
    '@@ -1 +1 @@',
    '-const a = 1;',
    '+const a = 2;',
    '--- a/src/forbidden.js',
    '+++ b/src/forbidden.js',
    '@@ -1 +1 @@',
    '-const b = 1;',
    '+const b = 2;',
  ].join('\n');
  const patchAudit = tools._computeSubagentTraceAudit([
    { name: 'patch_file', input: { patch: diff, path: dir }, failed: false },
  ], [path.join(dir, 'src/allowed.js')], null, { strictTrace: false, cwd: dir });
  assert.equal(patchAudit.wroteFiles, true);
  assert.deepEqual(patchAudit.outOfScopeFiles, [path.join(dir, 'src/forbidden.js')]);
});

test('DEFECT-A5: delegate_task returns an explicit warning when persona "verifier" is combined with verify_cmd', async () => {
  const { tools, delivered } = setup({
    script: () => text('Audit clean.\n\nDONE-WHEN REPORT\n1. PASS — clean'),
  });
  const started = await tools.executeTool('delegate_task', {
    task: 'Audit repo',
    persona: 'verifier',
    verify_cmd: 'node --test',
    done_when: ['audited'],
  }, webCtx());
  assert.equal(started.status, 'running');
  assert.match(started.warning, /verify_cmd was ignored.*verifier.*read-only/i);
  assert.ok(await until(() => delivered.length === 1));
  const status = await tools.executeTool('task_status', { taskId: started.taskId }, webCtx());
  assert.equal(status.traceAudit.verifyCmd, null);
});
