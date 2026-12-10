'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  createChatFlowHarness,
  requestText,
  textResponse,
} = require('../support/chat-flow');
const { PlannerAdvisor } = require('../../src/agent/planner-advisor');
const settingsDbMod = require('../../src/settings/db');
const profilesMod = require('../../src/providers/profiles');
const { SessionManager } = require('../../src/agent/sessions');

function advisorJson(patch = {}) {
  return textResponse(JSON.stringify({
    reason: 'complex coding turn',
    risk: 'medium',
    goal: 'Keep the lower-tier model focused on evidence before edits.',
    constraints: ['Check the repository state before making claims.'],
    next_actions: ['Inspect relevant files first.'],
    avoid: ['Do not leak personal credentials.'],
    verification: ['Verify profile routing.'],
    escalate_to_planner: false,
    ...patch,
  }));
}

function baseConfig(patch = {}) {
  return {
    model: 'personal-cheap',
    casualModel: 'personal-cheap',
    normalModel: 'personal-cheap',
    plannerModel: 'personal-planner',
    plannerAdvisor: {
      enabled: true,
      mode: 'adaptive',
      maxInputTokens: 4000,
      maxOutputTokens: 700,
      cooldownIterations: 2,
      allowEscalation: true,
    },
    plugins: {
      'spore-code': {},
    },
    ...patch,
  };
}

function cliOpts(patch = {}) {
  return {
    platform: 'cli',
    trigger: 'dm',
    userRole: 'cli',
    projectContext: {
      cwd: '/repo',
      project: 'test-repo',
      mode: 'execute',
      hasCodeIndex: true,
      ...patch.projectContext,
    },
    ...patch,
  };
}

test('PlannerAdvisor.advise tags client.messages.create request with _profile (default personal)', async () => {
  const advisor = new PlannerAdvisor(baseConfig());
  const seen = [];
  const client = {
    messages: {
      async create(req) {
        seen.push(req);
        return advisorJson();
      },
    },
  };

  const res = await advisor.advise({
    sessionKey: 'cli:personal',
    opts: cliOpts({ content: 'fix the failing tests and verify them' }),
    client,
    messages: [{ role: 'user', content: 'fix the failing tests and verify them' }],
    systemPrompt: 'sys',
    activeModel: 'personal-cheap',
    plannerModel: 'personal-planner',
    iteration: 1,
  });

  assert.equal(res.skipped, false);
  assert.equal(seen.length, 1);
  assert.equal(seen[0]._profile, 'personal');
  assert.equal(seen[0].model, 'personal-planner');
});

test('PlannerAdvisor.advise skips non-personal auto-advisor when no Work planner override exists', async () => {
  const advisor = new PlannerAdvisor(baseConfig());
  let called = 0;
  const client = {
    messages: {
      async create() {
        called += 1;
        return advisorJson();
      },
    },
  };

  const res = await advisor.advise({
    sessionKey: 'cli:work-no-planner',
    opts: cliOpts({
      authProfile: 'work',
      content: 'fix the failing tests and verify them',
      modelRoutingOverride: { config: { models: { normal: 'work-normal' } } },
    }),
    client,
    messages: [{ role: 'user', content: 'fix the failing tests and verify them' }],
    systemPrompt: 'sys',
    activeModel: 'work-normal',
    plannerModel: 'personal-planner',
    iteration: 1,
  });

  assert.equal(res.run, false);
  assert.equal(res.skipped, true);
  assert.equal(res.reason, 'profile_no_planner_model');
  assert.equal(called, 0);
});

test('PlannerAdvisor.advise runs with _profile: work when Work planner override exists or force=true', async () => {
  const advisor = new PlannerAdvisor(baseConfig());
  const seen = [];
  const client = {
    messages: {
      async create(req) {
        seen.push(req);
        return advisorJson();
      },
    },
  };

  // Auto-advisor with Work planner override
  const autoRes = await advisor.advise({
    sessionKey: 'cli:work-with-planner',
    opts: cliOpts({
      authProfile: 'work',
      content: 'fix the failing tests and verify them',
      modelRoutingOverride: { config: { models: { normal: 'work-normal', planner: 'work-planner' } } },
    }),
    client,
    messages: [{ role: 'user', content: 'fix the failing tests and verify them' }],
    systemPrompt: 'sys',
    activeModel: 'work-normal',
    plannerModel: 'work-planner',
    iteration: 1,
  });
  assert.equal(autoRes.skipped, false);
  assert.equal(seen.length, 1);
  assert.equal(seen[0]._profile, 'work');
  assert.equal(seen[0].model, 'work-planner');

  // Force-advisor without Work planner override skips safely rather than risking Personal plannerModel fallback
  const forceSkipped = await advisor.advise({
    force: true,
    sessionKey: 'cli:work-forced-no-override',
    opts: cliOpts({ authProfile: 'work' }),
    client,
    messages: [{ role: 'user', content: 'review this' }],
    systemPrompt: 'sys',
    activeModel: 'work-normal',
    plannerModel: 'personal-planner-leaked',
    iteration: 2,
  });
  assert.equal(forceSkipped.skipped, true);
  assert.equal(forceSkipped.reason, 'profile_no_planner_model');
  assert.equal(seen.length, 1);

  // Force-advisor with Work planner override runs and sends _profile: 'work'
  const forceRes = await advisor.advise({
    force: true,
    sessionKey: 'cli:work-forced',
    opts: cliOpts({
      authProfile: 'work',
      modelRoutingOverride: { config: { models: { planner: 'work-explicit-planner' } } },
    }),
    client,
    messages: [{ role: 'user', content: 'review this' }],
    systemPrompt: 'sys',
    activeModel: 'work-normal',
    plannerModel: 'work-explicit-planner',
    iteration: 2,
  });
  assert.equal(forceRes.skipped, false);
  assert.equal(seen.length, 2);
  assert.equal(seen[1]._profile, 'work');
  assert.equal(seen[1].model, 'work-explicit-planner');
});

test('AgentLoop does not leak Personal planner model to Work session without Work planner override', async () => {
  const harness = createChatFlowHarness({
    config: baseConfig(),
    script: [
      request => {
        assert.equal(request._profile, 'work');
        assert.equal(request.model, 'work-normal');
        assert.doesNotMatch(requestText(request), /Planner Advisor Guidance/);
        return textResponse('Handled on work-normal only.');
      },
    ],
  });

  const turn = await harness.send('fix the failing tests and verify them', cliOpts({
    authProfile: 'work',
    modelRoutingOverride: { config: { models: { normal: 'work-normal', casual: 'work-normal' } } },
  }));

  assert.equal(harness.model.requests.length, 1);
  assert.equal(harness.model.requests[0]._profile, 'work');
  assert.equal(harness.model.requests[0].model, 'work-normal');
  assert.ok(!turn.events.status.some(e => e.type === 'planner:advice'));
  assert.ok(turn.events.status.some(e => e.type === 'planner:skipped' && e.reason === 'profile_no_planner_model'));
});

test('AgentLoop runs Work planner advisor with _profile: work and can escalate when Work planner override exists', async () => {
  const harness = createChatFlowHarness({
    config: baseConfig(),
    script: [
      request => {
        assert.equal(request._profile, 'work');
        assert.equal(request.model, 'work-planner');
        return advisorJson({ escalate_to_planner: true });
      },
      request => {
        assert.equal(request._profile, 'work');
        assert.equal(request.model, 'work-planner');
        assert.match(requestText(request), /Planner Advisor Guidance/);
        return textResponse('Escalated on work-planner.');
      },
    ],
  });

  const turn = await harness.send('fix the failing tests and verify them', cliOpts({
    authProfile: 'work',
    modelRoutingOverride: {
      config: {
        models: {
          casual: 'work-normal',
          normal: 'work-normal',
          planner: 'work-planner',
        },
      },
    },
  }));

  assert.equal(harness.model.requests.length, 2);
  assert.equal(harness.model.requests[0]._profile, 'work');
  assert.equal(harness.model.requests[0].model, 'work-planner');
  assert.equal(harness.model.requests[1]._profile, 'work');
  assert.equal(harness.model.requests[1].model, 'work-planner');
  assert.ok(turn.events.status.some(e => e.type === 'planner:escalated' && e.model === 'work-planner'));
});

test('AgentLoop forwards authProfile and modelRoutingOverride into dynamicOpts/promptBuildOpts, _buildLearnerOpts, and _compactHistory', async () => {
  const workRouting = {
    config: {
      models: {
        normal: 'work-normal',
        learner: 'work-learner',
        recall: 'work-recall',
      },
    },
  };

  let capturedPromptOpts = null;
  const extractCalls = [];
  const summarizeCalls = [];

  const harness = createChatFlowHarness({
    config: baseConfig({ plannerAdvisor: { enabled: false, mode: 'off' }, learningMode: 'always' }),
    script: [textResponse('ok')],
  });

  const origBuildPrompt = harness.agent.graph.buildSystemPromptAsync.bind(harness.agent.graph);
  harness.agent.graph.buildSystemPromptAsync = async (opts) => {
    capturedPromptOpts = opts;
    return origBuildPrompt(opts);
  };

  harness.agent.learner = {
    setLLMBusy() {},
    async extractAndLearn(userText, assistantText, opts) {
      extractCalls.push({ userText, assistantText, opts });
    },
    async summarizeForCompaction(toDrop, previousSummary, opts) {
      summarizeCalls.push({ toDropCount: toDrop.length, previousSummary, opts });
      return 'Compacted summary';
    },
  };

  await harness.send('hello from work session', {
    platform: 'web',
    trigger: 'dm',
    authProfile: 'work',
    modelRoutingOverride: workRouting,
  });

  // 1. promptBuildOpts / dynamicOpts for Enhanced Recall
  assert.ok(capturedPromptOpts, 'buildSystemPromptAsync should have been called');
  assert.equal(capturedPromptOpts.authProfile, 'work');
  assert.deepEqual(capturedPromptOpts.modelRoutingOverride, workRouting);

  // 2. _buildLearnerOpts
  const learnerOpts = harness.agent._buildLearnerOpts({
    platform: 'web',
    userId: 'u1',
    userName: 'Alice',
    authProfile: 'work',
    modelRoutingOverride: workRouting,
  }, []);
  assert.equal(learnerOpts.authProfile, 'work');
  assert.deepEqual(learnerOpts.modelRoutingOverride, workRouting);

  // 3. _compactHistory forwards authProfile + modelRoutingOverride to extractAndLearn + summarizeForCompaction
  const longMsgs = [];
  for (let i = 0; i < 12; i++) {
    longMsgs.push({ role: 'user', content: `Work user message ${i}: ` + 'x'.repeat(200) });
    longMsgs.push({ role: 'assistant', content: `Work assistant reply ${i}: ` + 'y'.repeat(200) });
  }
  await harness.agent._compactHistory('web:work-compact', longMsgs, 200, null, {
    systemTokens: 100,
    beforeMessageTokens: 3000,
    limitTokens: 1000,
    reason: 'complex',
    sessionId: 'web:work-compact',
    platform: 'web',
    authProfile: 'work',
    modelRoutingOverride: workRouting,
  });

  assert.ok(extractCalls.length >= 1, 'extractAndLearn should be called during pre-compaction flush');
  assert.equal(extractCalls[extractCalls.length - 1].opts.authProfile, 'work');
  assert.deepEqual(extractCalls[extractCalls.length - 1].opts.modelRoutingOverride, workRouting);

  assert.equal(summarizeCalls.length, 1, 'summarizeForCompaction should be called');
  assert.equal(summarizeCalls[0].opts.authProfile, 'work');
  assert.deepEqual(summarizeCalls[0].opts.modelRoutingOverride, workRouting);
});

test('AgentLoop._idleCompactFire resolves session authProfile and profile model routing for idle compaction', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'idle-compact-profile-'));
  const dbPath = path.join(dir, 'settings.db');
  settingsDbMod._reset();

  let sessions = null;
  try {
    settingsDbMod.open(dbPath);
    profilesMod.saveProfilePatch('work', {
      models: {
        learner: 'work-idle-learner',
        normal: 'work-idle-normal',
      },
    });

    sessions = new SessionManager({ sessionDbPath: path.join(dir, 'sessions.db'), maxSessionMessages: 200 }, { info() {}, warn() {}, error() {}, debug() {} });
    sessions.init();
    const harness = createChatFlowHarness({
      config: baseConfig({ plannerAdvisor: { enabled: false, mode: 'off' } }),
      sessions,
      script: [],
    });

    const sessionKey = 'web:idle-work-session';
    profilesMod.setSessionProfile(sessions, sessionKey, 'work');
    for (let i = 0; i < 10; i++) {
      harness.sessions.addMessage(sessionKey, 'user', `Idle work message ${i}: ` + 'a'.repeat(300));
      harness.sessions.addMessage(sessionKey, 'assistant', `Idle work reply ${i}: ` + 'b'.repeat(300));
    }

    harness.agent._sessionBudgets = new Map([[sessionKey, {
      systemTokens: 100,
      softBudget: 400,
      hardCeiling: 2000,
      sessionId: sessionKey,
      platform: 'web',
      userId: 'u1',
      userName: 'Alice',
      memoryEnvelope: null,
    }]]);

    let capturedContextMeter = null;
    harness.agent._compactHistory = async (_key, msgs, _target, _onStatus, contextMeter) => {
      capturedContextMeter = contextMeter;
      return msgs.slice(-2);
    };

    const res = await harness.agent._idleCompactFire(sessionKey);
    assert.equal(res.compacted, true);
    assert.ok(capturedContextMeter, '_compactHistory should have been invoked');
    assert.equal(capturedContextMeter.authProfile, 'work');
    assert.equal(capturedContextMeter.modelRoutingOverride?.config?.models?.learner, 'work-idle-learner');
  } finally {
    try { sessions?.close?.(); } catch {}
    settingsDbMod._reset();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
