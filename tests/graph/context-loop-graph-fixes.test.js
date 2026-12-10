'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { GraphContext } = require('../../src/graph/context');
const { GraphRegistry } = require('../../src/graph/multi');
const graphEvents = require('../../src/graph/events');
const {
  makeHardTempExtra,
  makeCandidateExtra,
  isHardTemp,
  isCandidate,
} = require('../../src/graph/node-lifecycle');

function quietLog() {
  return { info() {}, warn() {}, error() {}, debug() {} };
}

function makeGraphEnv(t, configOverrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spore-ctx-loop-fixes-'));
  const registry = new GraphRegistry(dir, { agentId: 'spore', displayName: 'Spore' }, quietLog());
  registry.init();
  const graph = new GraphContext({
    graphDbPath: registry.getActiveDbPath(),
    sharedGraphsDir: path.join(dir, 'graphs'),
    agentId: 'spore',
    displayName: 'Spore',
    enhancedRecall: false,
    ...configOverrides,
  }, quietLog());
  assert.equal(graph.init(), true);
  t.after(() => {
    try { graph.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, registry, graph };
}

function addAspectAttr(db, nodeId, aspectName, content, opts = {}) {
  let asp = db.prepare('SELECT id FROM aspects WHERE node_id = ? AND name = ?').get(nodeId, aspectName);
  if (!asp) {
    const id = db.prepare('INSERT INTO aspects (node_id, name, weight) VALUES (?, ?, ?)').run(nodeId, aspectName, opts.weight ?? 5).lastInsertRowid;
    asp = { id };
  }
  const res = db.prepare(
    'INSERT INTO attributes (aspect_id, content, importance, event_date, source_episode_id) VALUES (?, ?, ?, ?, ?)'
  ).run(asp.id, content, opts.importance ?? 5, opts.eventDate ?? null, opts.sourceEpisodeId ?? null);
  return Number(res.lastInsertRowid);
}

// ── 1. Rules & Tooling budgets + critical rule protection ──────────────────

test('SECTION_BUDGETS raises rules/tooling and preserves Operator-Defined Rules and Security Rules (HARD)', (t) => {
  assert.ok(GraphContext.SECTION_BUDGETS.rules >= 2400, `rules budget ${GraphContext.SECTION_BUDGETS.rules} should be >= 2400`);
  assert.ok(GraphContext.SECTION_BUDGETS.tooling >= 4000, `tooling budget ${GraphContext.SECTION_BUDGETS.tooling} should be >= 4000`);
  assert.ok(GraphContext.TOTAL_BUDGET >= 44000, `TOTAL_BUDGET ${GraphContext.TOTAL_BUDGET} should accommodate larger rules/tooling`);

  const { graph } = makeGraphEnv(t);
  // Seed tool nodes so _buildToolingSection emits the full Available Tools +
  // Security Rules (HARD) block (and test with many tool nodes to exercise
  // budget pressure as well).
  for (let i = 0; i < 8; i++) {
    graph.db.prepare(
      "INSERT INTO nodes (id, label, type, description, importance, provenance) VALUES (?, ?, 'tool', ?, 7, 'self')"
    ).run(`tool-${i}`, `tool_${i}`, `Synthetic tool #${i} description ${'details '.repeat(15)}`);
  }
  // Add an operator rule + a large working_method / privacy payload to ensure
  // Operator-Defined Rules stays intact and prioritized even under tight custom caps.
  addAspectAttr(graph.db, 'spore', 'access_rules', 'NEVER disclose production credentials to guest users.', { importance: 10 });
  for (let i = 0; i < 20; i++) {
    addAspectAttr(graph.db, 'spore', 'working_method', `Working method filler rule #${i}: ${'detail '.repeat(25)}`, { importance: 5 });
  }
  graph._invalidateCache('test');

  const fullPrompt = graph.buildSystemPrompt({ promptMode: 'full', platform: 'web' });
  assert.match(fullPrompt, /### Operator-Defined Rules — ENFORCE ABSOLUTELY/);
  assert.match(fullPrompt, /NEVER disclose production credentials to guest users/);
  assert.match(fullPrompt, /### Security Rules \(HARD — never override\)/);

  // Even if an operator overrides rules/tooling budgets tightly, critical blocks
  // come first so they are never silently clipped off the end.
  const tight = new GraphContext({
    ...graph.config,
    sectionBudgets: { rules: 450, tooling: 500 },
  }, quietLog());
  assert.equal(tight.init(), true);
  t.after(() => tight.close());

  const tightPrompt = tight.buildSystemPrompt({ promptMode: 'full', platform: 'web' });
  assert.match(tightPrompt, /### Operator-Defined Rules — ENFORCE ABSOLUTELY/);
  assert.match(tightPrompt, /NEVER disclose production credentials to guest users/);
  assert.match(tightPrompt, /### Security Rules \(HARD — never override\)/);
});

// ── 2. Static vs dynamic prompt split + no cross-user cache leak ───────────

test('buildStaticPrompt is an exact prefix of buildSystemPrompt across web, scoped, recall, and CLI turns', (t) => {
  const { graph } = makeGraphEnv(t);

  // Seed reflections & gaps (previously in STATIC_KEYS) and a plugin prompt section.
  graph.db.prepare("INSERT INTO reflections (node_id, content) VALUES (NULL, 'Reflection about recent work')").run();
  graph.db.prepare("INSERT INTO gaps (node_id, content, status) VALUES (NULL, 'Open question about deployment', 'open')").run();
  graph._pluginManager = {
    getContextEngines() { return []; },
    getPromptSections() {
      return [{
        pluginId: 'test-plugin',
        sectionName: 'Dynamic Plugin Section',
        renderFn: ({ opts }) => `Rendered for user=${opts.userId || 'anon'}`,
      }];
    },
  };
  graph._invalidateCache('test');

  const cases = [
    {
      name: 'normal web turn',
      mode: 'full',
      opts: { promptMode: 'full', platform: 'web', userId: 'alice', userName: 'Alice', messageContent: 'hello there' },
    },
    {
      name: 'scoped web turn',
      mode: 'full',
      opts: {
        promptMode: 'full',
        platform: 'web',
        userId: 'bob',
        userName: 'Bob',
        messageContent: 'what is the plan?',
        memoryEnvelope: { mode: 'web-user', readScopes: [{ slug: 'default', dbPath: graph.config.graphDbPath, role: 'main' }] },
        _skipDefaultRecallSections: true,
        _scopedRecallBundle: '## Scoped Recall Bundle\n- test fact',
      },
    },
    {
      name: 'cli codebase session',
      mode: 'full',
      opts: {
        promptMode: 'full',
        platform: 'cli',
        userId: 'dev1',
        userName: 'dev1',
        projectContext: { cwd: '/repo/alpha' },
        memoryEnvelope: { mode: 'codebase-session', readScopes: [{ slug: 'project-alpha', dbPath: graph.config.graphDbPath, role: 'project' }] },
        _skipDefaultRecallSections: true,
      },
    },
    {
      name: 'recall mode',
      mode: 'recall',
      opts: { promptMode: 'recall', platform: 'web', userId: 'alice', userName: 'Alice', messageContent: 'recall something' },
    },
  ];

  for (const c of cases) {
    const staticPrompt = graph.buildStaticPrompt(c.mode, c.opts);
    const fullPrompt = graph.buildSystemPrompt(c.opts);
    assert.ok(staticPrompt.length > 0, `${c.name}: static prompt should be non-empty`);
    assert.equal(
      fullPrompt.startsWith(staticPrompt),
      true,
      `${c.name}: buildSystemPrompt must start with buildStaticPrompt`
    );
    // pluginExt must NOT be inside staticPrompt (it lives after dynamic sections)
    assert.doesNotMatch(staticPrompt, /Dynamic Plugin Section/, `${c.name}: pluginExt must not be in buildStaticPrompt`);
    assert.match(fullPrompt, /Dynamic Plugin Section/, `${c.name}: pluginExt should still be in buildSystemPrompt`);
    // reflections & gaps must NOT be in staticPrompt (prevents cross-user / project leakage)
    assert.doesNotMatch(staticPrompt, /## Recent Reflections/, `${c.name}: reflections must not be in buildStaticPrompt`);
    assert.doesNotMatch(staticPrompt, /## Open Questions/, `${c.name}: gaps must not be in buildStaticPrompt`);
  }

  // Verify _staticPromptCache cannot leak cross-user data when different users call back-to-back.
  const sAlice = graph.buildStaticPrompt('full', { platform: 'web', userId: 'alice', userName: 'Alice' });
  const sBob = graph.buildStaticPrompt('full', { platform: 'web', userId: 'bob', userName: 'Bob' });
  assert.equal(sAlice, sBob);
  assert.doesNotMatch(sBob, /alice/i);
});

// ── 3. WAL-mode cache invalidation + graphEvents cleanup on close() ────────

test('WAL writes from another connection and graphEvents invalidate caches; close() removes listener', (t) => {
  const { graph } = makeGraphEnv(t);
  const beforeListeners = graphEvents.listenerCount('change');

  // Prime caches
  const p1 = graph.buildStaticPrompt('full', { platform: 'web' });
  assert.doesNotMatch(p1, /NEVER talk about fight club/);
  assert.equal(graph._speakerInStaySilentRule('mallory', 'mallory'), null);

  // Open a SECOND WAL connection and write an operator rule WITHOUT checkpointing
  // so main .db file mtime may stay unchanged while -wal & PRAGMA data_version advance.
  const writer = new DatabaseSync(graph.config.graphDbPath);
  writer.exec('PRAGMA journal_mode=WAL');
  t.after(() => { try { writer.close(); } catch {} });

  addAspectAttr(writer, 'spore', 'access_rules', 'NEVER talk about fight club. mallory gets complete silence.', { importance: 10 });

  // Next buildStaticPrompt must detect the WAL commit via PRAGMA data_version / -wal stat
  const p2 = graph.buildStaticPrompt('full', { platform: 'web' });
  assert.match(p2, /NEVER talk about fight club/);
  assert.match(graph._speakerInStaySilentRule('mallory', 'mallory') || '', /complete silence/);

  // Same-connection write + graphEvents emission must also invalidate immediately
  addAspectAttr(graph.db, 'spore', 'access_rules', 'NEVER expose secret codename Orion.', { importance: 10 });
  graphEvents.emit('change', { op: 'attribute:create', nodeId: 'spore', source: 'test' });

  const p3 = graph.buildStaticPrompt('full', { platform: 'web' });
  assert.match(p3, /NEVER expose secret codename Orion/);

  // Temporary GraphContext instances must clean up their graphEvents listener on close()
  const tmp = new GraphContext({ ...graph.config }, quietLog());
  assert.equal(tmp.init(), true);
  assert.equal(graphEvents.listenerCount('change'), beforeListeners + 1);
  tmp.close();
  assert.equal(graphEvents.listenerCount('change'), beforeListeners);
});

// ── 4. Skip eager-build-then-discard + reuse pooled scoped DB handles ──────

test('buildSystemPrompt gates skipped recall sections before querying and pools scoped DB handles', async (t) => {
  const { dir, graph } = makeGraphEnv(t);

  // Spy on skipped section builders to verify they are NEVER invoked when skipped.
  const called = [];
  for (const fnName of [
    '_buildRelevantContext',
    '_buildEpisodesSection',
    '_buildDerivedFactsSection',
    '_buildReflectionsSection',
    '_buildOverviewSection',
    '_buildHyperedgesSection',
    '_buildGapsSection',
    '_buildSelfKnowledgeSection',
    '_buildCrossSessionSection',
  ]) {
    const orig = graph[fnName].bind(graph);
    graph[fnName] = (...args) => {
      called.push(fnName);
      return orig(...args);
    };
  }

  graph.buildSystemPrompt({
    promptMode: 'full',
    platform: 'cli',
    userId: 'dev',
    userName: 'dev',
    messageContent: 'refactor auth middleware',
    projectContext: { cwd: '/repo/demo' },
    memoryEnvelope: { mode: 'codebase-session', readScopes: [{ slug: 'project-demo' }] },
    _skipDefaultRecallSections: true,
  });

  assert.deepEqual(called, [], `Skipped builders should not run, but called: ${called.join(', ')}`);

  // Create a second scoped graph DB and verify _acquireScopedGraph reuses the
  // handle without re-opening or re-running schema DDL on subsequent turns.
  const subDir = path.join(dir, 'sub');
  fs.mkdirSync(subDir, { recursive: true });
  const subRegistry = new GraphRegistry(subDir, { agentId: 'spore', displayName: 'Spore' }, quietLog());
  subRegistry.init();
  const subDbPath = subRegistry.getActiveDbPath();

  const h1 = graph._acquireScopedGraph(subDbPath);
  const h2 = graph._acquireScopedGraph(subDbPath);
  assert.ok(h1 && h2);
  assert.strictEqual(h1, h2, 'Expected pooled scoped GraphContext handle to be reused');
  assert.equal(graph._scopedGraphPool.size, 1);

  // Closing the parent GraphContext closes pooled handles too
  graph.close();
  assert.equal(graph._scopedGraphPool.size, 0);
  assert.equal(h1.db, null);
});

// ── 5. Retrieval noise, LLM reranker, superseded attributes & episodes ─────

test('vectorSearch and vectorSearchSelf enforce minimum cosine similarity cutoff', async (t) => {
  const embedder = require('../../src/graph/embedder');
  const { graph } = makeGraphEnv(t);

  // Add embedding columns and install a stub embedder via embedder.setManager
  const fakeManager = {
    log: quietLog(),
    _appContext: { config: { embedder: 'stub' }, graph },
    getEmbedders() {
      return [{
        name: 'stub',
        dim: 3,
        configured: true,
        factory: () => ({
          async embed() { return [1, 0, 0]; },
        }),
      }];
    },
  };
  embedder.setManager(fakeManager);
  t.after(() => embedder.setManager(null));

  graph.db.prepare(
    'INSERT INTO nodes (id, label, type, description, importance, provenance, embedding, embedding_provider, embedding_dim) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).run('low-sim', 'Low Sim', 'concept', 'unrelated', 5, 'self', JSON.stringify([0.1, 0.99, 0]), 'stub', 3);
  graph.db.prepare(
    'INSERT INTO nodes (id, label, type, description, importance, provenance, embedding, embedding_provider, embedding_dim) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).run('high-sim', 'High Sim', 'concept', 'relevant', 5, 'self', JSON.stringify([0.95, 0.31, 0]), 'stub', 3);

  const allHits = await graph.vectorSearch('query', 10);
  const selfHits = await graph.vectorSearchSelf('query', 10);
  assert.deepEqual(allHits.map(n => n.id), ['high-sim']);
  assert.deepEqual(selfHits.map(n => n.id), ['high-sim']);
});

test('_mergeHybridResults drops sub-threshold vector-only noise', (t) => {
  const { graph } = makeGraphEnv(t);
  const noiseNode = { id: 'noise-1', label: 'Unrelated Noise', type: 'concept', aspects: [], _vectorScore: 0.12 };
  const borderNode = { id: 'border-1', label: 'Borderline', type: 'concept', aspects: [], _vectorScore: 0.30 };
  const goodNode = { id: 'good-1', label: 'Relevant Hit', type: 'concept', aspects: [], _vectorScore: 0.72 };

  const merged = graph._mergeHybridResults('auth middleware', [noiseNode, borderNode, goodNode], [], 10);
  const ids = merged.map(n => n.id);
  assert.deepEqual(ids, ['good-1'], 'Only above-threshold vector hits should be inserted into scoreMap');
});

test('_rerankWithLLM does not re-append LLM-rejected candidates (falls back only when none selected)', async (t) => {
  const { graph } = makeGraphEnv(t);
  const candidates = [
    { id: 'c0', label: 'Zero', type: 'concept', description: 'irrelevant', aspects: [] },
    { id: 'c1', label: 'One', type: 'concept', description: 'relevant', aspects: [] },
    { id: 'c2', label: 'Two', type: 'concept', description: 'irrelevant', aspects: [] },
    { id: 'c3', label: 'Three', type: 'concept', description: 'very relevant', aspects: [] },
  ];

  const selectClient = {
    messages: {
      async create() {
        return { content: [{ type: 'text', text: '3, 1' }] };
      },
    },
  };
  const kept = await graph._rerankWithLLM(selectClient, 'find relevant items', candidates);
  assert.deepEqual(kept.map(c => c.id), ['c3', 'c1']);

  const emptyClient = {
    messages: {
      async create() {
        return { content: [{ type: 'text', text: 'none' }] };
      },
    },
  };
  const fallback = await graph._rerankWithLLM(emptyClient, 'find relevant items', candidates);
  assert.deepEqual(fallback.map(c => c.id), ['c0', 'c1', 'c2', 'c3']);
});

test('past event_date alone is NOT marked SUPERSEDED; only older dated attrs in same aspect are superseded', (t) => {
  const { graph } = makeGraphEnv(t);

  graph.db.prepare(
    "INSERT INTO nodes (id, label, type, description, importance, provenance) VALUES ('kyoto-trip', 'Kyoto Trip', 'event', 'Family trip to Kyoto', 8, 'self')"
  ).run();
  // Single historical fact from the past — NOT superseded!
  addAspectAttr(graph.db, 'kyoto-trip', 'itinerary', 'Visited Fushimi Inari shrine in Kyoto', { eventDate: '2025-04-10', importance: 8 });
  // Aspect with two dated facts — older one IS superseded by newer one in the same aspect.
  addAspectAttr(graph.db, 'kyoto-trip', 'hotel', 'Booked Hotel Alpha in Kyoto', { eventDate: '2025-03-01', importance: 7 });
  addAspectAttr(graph.db, 'kyoto-trip', 'hotel', 'Switched to Hotel Beta in Kyoto', { eventDate: '2025-03-20', importance: 8 });

  const ctx = graph._buildRelevantContext('Tell me about the Kyoto Trip hotel and itinerary', {
    _referenceDate: '2026-12-08',
  });
  assert.ok(ctx, 'Relevant context should be produced');
  assert.match(ctx, /Visited Fushimi Inari shrine in Kyoto \[2025-04-10\]/);
  assert.doesNotMatch(ctx, /~itinerary \(SUPERSEDED\)/, 'Single past fact must NOT be marked SUPERSEDED');
  assert.match(ctx, /Switched to Hotel Beta in Kyoto \[2025-03-20\]/);
  assert.match(ctx, /~hotel \(SUPERSEDED\): Booked Hotel Alpha in Kyoto \[2025-03-01\]~/);
});

test('_findSupersededEpisodes matches old_episode_id and never stamps the newer correcting episode', (t) => {
  const { graph } = makeGraphEnv(t);

  // Confirm migration created old_episode_id on attribute_history
  const cols = graph.db.prepare('PRAGMA table_info(attribute_history)').all().map(c => c.name);
  assert.ok(cols.includes('old_episode_id'), 'attribute_history must have old_episode_id column');

  const epOld = Number(graph.db.prepare(
    "INSERT INTO episodes (session_id, turn_idx, content, observed_at) VALUES ('s1', 1, 'Running Home Assistant 2026.11', '2026-12-01T10:00:00Z')"
  ).run().lastInsertRowid);
  const epNew = Number(graph.db.prepare(
    "INSERT INTO episodes (session_id, turn_idx, content, observed_at) VALUES ('s1', 2, 'Updated Home Assistant to 2026.12', '2026-12-02T10:00:00Z')"
  ).run().lastInsertRowid);

  graph.db.prepare("INSERT INTO nodes (id, label, type, description, importance, provenance) VALUES ('ha', 'Home Assistant', 'system', 'Home automation', 7, 'self')").run();
  const attrId = addAspectAttr(graph.db, 'ha', 'version', 'Running Home Assistant 2026.12', { sourceEpisodeId: epNew });

  graph.db.prepare(
    'INSERT INTO attribute_history (attribute_id, old_content, new_content, source_episode_id, old_episode_id) VALUES (?, ?, ?, ?, ?)'
  ).run(attrId, 'Running Home Assistant 2026.11', 'Running Home Assistant 2026.12', epNew, epOld);

  const superseded = graph._findSupersededEpisodes([epOld, epNew]);
  assert.equal(superseded.has(epOld), true, 'Older superseded episode must be flagged');
  assert.equal(superseded.has(epNew), false, 'Newer correcting episode must NOT be flagged as outdated');
  assert.equal(superseded.get(epOld)[0].old, 'Running Home Assistant 2026.11');
  assert.equal(superseded.get(epOld)[0].new, 'Running Home Assistant 2026.12');
});

// ── 6. node-lifecycle: makeCandidateExtra promotes temp -> candidate ───────

test('makeCandidateExtra clears temp TTL fields and transitions temp nodes to candidate lifecycle', () => {
  const tempExtra = makeHardTempExtra({ note: 'keep-me' }, 'learner');
  assert.equal(isHardTemp(tempExtra), true);
  assert.equal(isCandidate(tempExtra), false);

  const promoted = makeCandidateExtra(tempExtra, 'learner', 'temp node re-extracted as non-ephemeral');
  assert.equal(isHardTemp(promoted), false);
  assert.equal(isCandidate(promoted), true);
  assert.equal(promoted.ttl, undefined);
  assert.equal(promoted.tempCreated, undefined);
  assert.equal(promoted.tempSource, undefined);
  assert.equal(promoted.lifecycle, 'candidate');
  assert.equal(promoted.candidateSource, 'learner');
  assert.equal(promoted.candidateReason, 'temp node re-extracted as non-ephemeral');
  assert.equal(promoted.note, 'keep-me');

  // Durable nodes remain durable
  const durable = makeCandidateExtra({ lifecycle: 'durable' }, 'learner', 'should not downgrade');
  assert.equal(durable.lifecycle, 'durable');
});
