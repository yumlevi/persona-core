'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function requireSrc(relPath) {
  const candidates = [
    path.resolve(__dirname, '../../src', relPath),
    path.resolve(__dirname, '../..', relPath),
  ];
  for (const candidate of candidates) {
    try {
      require.resolve(candidate);
    } catch {
      continue;
    }
    return require(candidate);
  }
  throw new Error(`Could not resolve module "${relPath}" from ${candidates.join(', ')}`);
}

const { GraphContext } = requireSrc('graph/context');
const { GraphRegistry } = requireSrc('graph/multi');
const { applyRetrievalMixin } = requireSrc('graph/retrieval');
const settings = requireSrc('settings');
const settingsDbMod = requireSrc('settings/db');
const profilesMod = requireSrc('providers/profiles');

function quietLog() {
  return { info() {}, warn() {}, error() {}, debug() {} };
}

function makeRetrievalHarness() {
  class RetrievalHarness {
    constructor() {
      this.log = quietLog();
    }
  }
  applyRetrievalMixin(RetrievalHarness);
  return new RetrievalHarness();
}

function makeStubLlm(replyText) {
  const calls = [];
  const client = {
    messages: {
      async create(req) {
        calls.push(req);
        return { content: [{ type: 'text', text: replyText }] };
      },
    },
  };
  return { client, calls };
}

function makeTempSettingsDb(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spore-retrieval-profile-sdb-'));
  const prevPath = settingsDbMod.instance()?.dbPath || null;
  settingsDbMod._reset();
  const sdb = settingsDbMod.open(path.join(dir, 'settings.db'));
  t.after(() => {
    settingsDbMod._reset();
    if (prevPath && fs.existsSync(prevPath)) {
      try { settingsDbMod.open(prevPath); } catch {}
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return sdb;
}

function makeGraphEnv(t, configOverrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spore-retrieval-profile-graph-'));
  const registry = new GraphRegistry(dir, { agentId: 'spore', displayName: 'Spore' }, quietLog());
  registry.init();
  const graph = new GraphContext({
    graphDbPath: registry.getActiveDbPath(),
    sharedGraphsDir: path.join(dir, 'graphs'),
    agentId: 'spore',
    displayName: 'Spore',
    enhancedRecall: true,
    ...configOverrides,
  }, quietLog());
  assert.equal(graph.init(), true);
  t.after(() => {
    try { graph.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, registry, graph };
}

const SAMPLE_CANDIDATES = [
  { id: 'n0', label: 'Project Alpha', type: 'project', description: 'Work roadmap', aspects: [] },
  { id: 'n1', label: 'Project Beta', type: 'project', description: 'Side quest', aspects: [] },
];

// ── 1. Backward compatibility (no opts) ─────────────────────────────────────

test('_rerankWithLLM and _llmDecomposeQuery default to personal profile and settings.modelForTier("recall") when opts is omitted', async () => {
  const harness = makeRetrievalHarness();
  const expectedModel = settings.modelForTier('recall');

  const rerankStub = makeStubLlm('1, 0');
  const reranked = await harness._rerankWithLLM(rerankStub.client, 'roadmap', SAMPLE_CANDIDATES);
  assert.equal(rerankStub.calls.length, 1);
  assert.equal(rerankStub.calls[0]._profile, 'personal');
  assert.equal(rerankStub.calls[0].model, expectedModel);
  assert.deepEqual(reranked.map(n => n.id), ['n1', 'n0']);

  const decompStub = makeStubLlm('{"entities":["Alpha"],"subQueries":["alpha roadmap"],"dateRange":null}');
  const decomposed = await harness._llmDecomposeQuery(decompStub.client, 'Alpha roadmap?');
  assert.equal(decompStub.calls.length, 1);
  assert.equal(decompStub.calls[0]._profile, 'personal');
  assert.equal(decompStub.calls[0].model, expectedModel);
  assert.deepEqual(decomposed.subQueries, ['alpha roadmap']);
});

// ── 2. Explicit modelRoutingOverride precedence (recall -> casual -> normal) ──

test('_rerankWithLLM and _llmDecomposeQuery honor work profile and explicit modelRoutingOverride (config.models and flat models)', async () => {
  const harness = makeRetrievalHarness();

  // Explicit recall model in config.models
  const overrideRecall = {
    source: 'auth-profile',
    profile: 'work',
    config: {
      models: {
        recall: 'openai/work-recall-mini',
        casual: 'openai/work-casual',
        normal: 'openai/work-normal',
      },
    },
  };
  const rerankStub = makeStubLlm('0');
  await harness._rerankWithLLM(rerankStub.client, 'roadmap', SAMPLE_CANDIDATES, {
    authProfile: 'work',
    modelRoutingOverride: overrideRecall,
  });
  assert.equal(rerankStub.calls[0]._profile, 'work');
  assert.equal(rerankStub.calls[0].model, 'openai/work-recall-mini');

  const decompStub = makeStubLlm('{"entities":[],"subQueries":["q1"],"dateRange":null}');
  await harness._llmDecomposeQuery(decompStub.client, 'roadmap', {
    authProfile: 'work',
    modelRoutingOverride: overrideRecall,
  });
  assert.equal(decompStub.calls[0]._profile, 'work');
  assert.equal(decompStub.calls[0].model, 'openai/work-recall-mini');

  // Fallback chain: casual when recall absent
  const casualStub = makeStubLlm('0');
  await harness._rerankWithLLM(casualStub.client, 'roadmap', SAMPLE_CANDIDATES, {
    authProfile: 'work',
    modelRoutingOverride: { models: { casual: 'openai/work-casual-only', normal: 'openai/work-normal' } },
  });
  assert.equal(casualStub.calls[0]._profile, 'work');
  assert.equal(casualStub.calls[0].model, 'openai/work-casual-only');

  // Fallback chain: normal when recall and casual absent
  const normalStub = makeStubLlm('{"entities":[],"subQueries":["q2"],"dateRange":null}');
  await harness._llmDecomposeQuery(normalStub.client, 'roadmap', {
    authProfile: 'work',
    modelRoutingOverride: { config: { models: { normal: 'openai/work-normal-only' } } },
  });
  assert.equal(normalStub.calls[0]._profile, 'work');
  assert.equal(normalStub.calls[0].model, 'openai/work-normal-only');
});

// ── 3. Work profile without explicit override falls back to resolveProfileModelRouting ──

test('work profile without modelRoutingOverride resolves model via resolveProfileModelRouting(work)', async (t) => {
  const sdb = makeTempSettingsDb(t);
  profilesMod.saveProfilePatch('work', {
    models: {
      recall: 'anthropic/work-db-recall',
      normal: 'anthropic/work-db-normal',
    },
  }, { db: sdb.db });

  const harness = makeRetrievalHarness();

  const rerankStub = makeStubLlm('0, 1');
  await harness._rerankWithLLM(rerankStub.client, 'roadmap', SAMPLE_CANDIDATES, { authProfile: 'work' });
  assert.equal(rerankStub.calls[0]._profile, 'work');
  assert.equal(rerankStub.calls[0].model, 'anthropic/work-db-recall');

  const decompStub = makeStubLlm('{"entities":[],"subQueries":["work db query"],"dateRange":null}');
  await harness._llmDecomposeQuery(decompStub.client, 'roadmap', { authProfile: 'work' });
  assert.equal(decompStub.calls[0]._profile, 'work');
  assert.equal(decompStub.calls[0].model, 'anthropic/work-db-recall');
});

test('personal profile ignores work profile DB overrides and falls back to settings.modelForTier("recall")', async (t) => {
  const sdb = makeTempSettingsDb(t);
  profilesMod.saveProfilePatch('work', {
    models: { recall: 'anthropic/work-only-recall' },
  }, { db: sdb.db });

  const harness = makeRetrievalHarness();
  const expectedPersonalModel = settings.modelForTier('recall');

  const stub = makeStubLlm('{"entities":[],"subQueries":["personal query"],"dateRange":null}');
  await harness._llmDecomposeQuery(stub.client, 'personal question', { authProfile: 'personal' });
  assert.equal(stub.calls[0]._profile, 'personal');
  assert.equal(stub.calls[0].model, expectedPersonalModel);
  assert.notEqual(stub.calls[0].model, 'anthropic/work-only-recall');
});

// ── 4. GraphContext forwards authProfile and modelRoutingOverride at all 3 call sites ──

test('GraphContext.buildSystemPromptAsync forwards authProfile and modelRoutingOverride to decompose and rerank', async (t) => {
  const { graph } = makeGraphEnv(t, { enhancedRecall: true });

  // Seed >5 nodes so the reranker branch triggers in recall mode
  const fakeNodes = Array.from({ length: 7 }, (_, i) => ({
    id: `node-${i}`,
    label: `Topic ${i}`,
    type: 'concept',
    description: `Work topic ${i} details`,
    aspects: [],
  }));
  graph.hybridSearchSelf = async () => fakeNodes;

  const calls = [];
  const llmClient = {
    messages: {
      async create(req) {
        calls.push(req);
        const promptText = req.messages?.[0]?.content || '';
        if (promptText.includes('Decompose this question')) {
          return { content: [{ type: 'text', text: '{"entities":["Topic"],"subQueries":["work topic"],"dateRange":null}' }] };
        }
        return { content: [{ type: 'text', text: '0, 1, 2' }] };
      },
    },
  };

  const workOverride = {
    source: 'auth-profile',
    profile: 'work',
    config: { models: { recall: 'openai/work-ctx-recall' } },
  };

  await graph.buildSystemPromptAsync({
    messageContent: 'What is the status of Topic 0?',
    promptMode: 'recall',
    _llmClient: llmClient,
    authProfile: 'work',
    modelRoutingOverride: workOverride,
  });

  // Both decompose (call site 2) and rerank (call site 3) must have run with work profile + model
  assert.equal(calls.length, 2, `expected decompose + rerank calls, got ${calls.length}`);
  for (const call of calls) {
    assert.equal(call._profile, 'work');
    assert.equal(call.model, 'openai/work-ctx-recall');
  }
});

test('GraphContext._buildScopedRecallBundle forwards authProfile and modelRoutingOverride to _llmDecomposeQuery', async (t) => {
  const { graph, registry } = makeGraphEnv(t, { enhancedRecall: true });

  const calls = [];
  const llmClient = {
    messages: {
      async create(req) {
        calls.push(req);
        return { content: [{ type: 'text', text: '{"entities":["Scoped"],"subQueries":["scoped work query"],"dateRange":null}' }] };
      },
    },
  };

  const workOverride = {
    source: 'auth-profile',
    profile: 'work',
    config: { models: { recall: 'openai/work-scoped-recall' } },
  };

  await graph.buildSystemPromptAsync({
    messageContent: 'Check scoped work memory for release checklist',
    promptMode: 'full',
    _llmClient: llmClient,
    authProfile: 'work',
    modelRoutingOverride: workOverride,
    memoryEnvelope: {
      mode: 'project',
      readScopes: [{ slug: 'main', role: 'main', dbPath: registry.getActiveDbPath(), limit: 5 }],
    },
  });

  assert.equal(calls.length, 1, `expected 1 scoped decompose call, got ${calls.length}`);
  assert.equal(calls[0]._profile, 'work');
  assert.equal(calls[0].model, 'openai/work-scoped-recall');
});
