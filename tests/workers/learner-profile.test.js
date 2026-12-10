'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');

function loadAppModule(relPath) {
  try {
    return require(`../../src/${relPath}`);
  } catch (err) {
    if (err && err.code === 'MODULE_NOT_FOUND') return require(`../../${relPath}`);
    throw err;
  }
}

const { Learner } = loadAppModule('workers/learner');

function makeLogger() {
  const logs = { info: [], warn: [], error: [], debug: [] };
  return {
    logs,
    info(m) { logs.info.push(String(m)); },
    warn(m) { logs.warn.push(String(m)); },
    error(m) { logs.error.push(String(m)); },
    debug(m) { logs.debug.push(String(m)); },
  };
}

function createInMemoryGraphDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE nodes (
      id TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      type TEXT NOT NULL,
      description TEXT,
      importance INTEGER DEFAULT 5,
      mentions INTEGER DEFAULT 1,
      session_count INTEGER DEFAULT 0,
      provenance TEXT,
      extracted_with TEXT,
      extracted_at DATETIME,
      created DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated DATETIME DEFAULT CURRENT_TIMESTAMP,
      extra TEXT DEFAULT '{}'
    );
    CREATE TABLE aliases (
      node_id TEXT NOT NULL,
      alias TEXT NOT NULL
    );
    CREATE TABLE aspects (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      node_id TEXT NOT NULL,
      name TEXT NOT NULL,
      importance INTEGER DEFAULT 5
    );
    CREATE TABLE attributes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      aspect_id INTEGER NOT NULL,
      text TEXT NOT NULL,
      event_date TEXT,
      doc_date TEXT,
      source_excerpt TEXT,
      episode_id INTEGER,
      created DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE edges (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source TEXT NOT NULL,
      target TEXT NOT NULL,
      type TEXT NOT NULL,
      weight REAL DEFAULT 1.0,
      confidence TEXT DEFAULT 'extracted',
      created DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE gaps (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      node_id TEXT NOT NULL,
      question TEXT NOT NULL,
      resolved INTEGER DEFAULT 0,
      created DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE episodes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT,
      turn_idx INTEGER,
      user_id TEXT,
      user_name TEXT,
      user_msg TEXT,
      assistant_msg TEXT,
      observed_at TEXT,
      created DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE learner_processed (
      content_hash TEXT PRIMARY KEY,
      episode_id INTEGER,
      processed_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);
  return db;
}

const DUMMY_PERSONAL_ANTHROPIC = 'dummy-personal-anthropic-cred';
const DUMMY_PERSONAL_OPENAI = 'dummy-personal-openai-cred';

function makeLearner({ configOverrides = {}, responseFactory } = {}) {
  const calls = [];
  const logger = makeLogger();
  const client = {
    messages: {
      async create(params) {
        calls.push({
          model: params.model,
          _profile: params._profile,
          system: params.system,
          max_tokens: params.max_tokens,
          messages: params.messages,
        });
        if (responseFactory) return responseFactory(params, calls.length);
        return {
          content: [{ type: 'text', text: '{"entities":[],"aspects":[],"updates":[],"edges":[],"gaps":[]}' }],
          usage: { input_tokens: 10, output_tokens: 5 },
        };
      },
    },
  };

  const config = {
    agentId: 'spore',
    model: 'personal/default-model',
    casualModel: 'personal/casual-model',
    learnerModel: 'personal/learner-model',
    anthropicApiKey: DUMMY_PERSONAL_ANTHROPIC,
    openaiApiKey: DUMMY_PERSONAL_OPENAI,
    sharedGraphsDir: '/nonexistent-shared-graphs-dir',
    ...configOverrides,
  };

  const learner = new Learner(config, logger, client);
  learner.db = createInMemoryGraphDb();
  learner._sharedGraphsLastCheck = Date.now(); // skip fs scan
  return { learner, calls, logger, config };
}

test('_resolveProfileCall defaults to personal and preserves base config + learner model', () => {
  const { learner, config } = makeLearner();
  const res = learner._resolveProfileCall({});
  assert.equal(res.authProfile, 'personal');
  assert.equal(res.profileConfig, config);
  assert.equal(res.model, 'personal/learner-model');
});

test('_resolveProfileCall for work uses configForProfile (no personal key leak) and modelRoutingOverride precedence', () => {
  const { learner } = makeLearner();

  // learner tier wins
  const r1 = learner._resolveProfileCall({
    authProfile: 'work',
    modelRoutingOverride: {
      config: {
        models: {
          learner: 'work/learner-fast',
          casual: 'work/casual-fast',
          normal: 'work/normal-main',
        },
      },
    },
  });
  assert.equal(r1.authProfile, 'work');
  assert.equal(r1.model, 'work/learner-fast');
  assert.equal(r1.profileConfig._profile, 'work');
  assert.equal(r1.profileConfig._profileScoped, true);
  assert.notEqual(r1.profileConfig.anthropicApiKey, DUMMY_PERSONAL_ANTHROPIC);
  assert.notEqual(r1.profileConfig.openaiApiKey, DUMMY_PERSONAL_OPENAI);

  // falls back to casual then normal when learner is omitted
  const r2 = learner._resolveProfileCall({
    authProfile: 'work',
    modelRoutingOverride: { models: { casual: 'work/casual-only', normal: 'work/normal-only' } },
  });
  assert.equal(r2.model, 'work/casual-only');

  const r3 = learner._resolveProfileCall({
    authProfile: 'work',
    modelRoutingOverride: { config: { models: { normal: 'work/normal-only' } } },
  });
  assert.equal(r3.model, 'work/normal-only');
});

test('extractAndLearn passes _profile and model across extract, verify, and skill calls (personal default)', async () => {
  let callNum = 0;
  const { learner, calls } = makeLearner({
    responseFactory() {
      callNum++;
      if (callNum === 1) {
        // Main extraction returns an aspect so _verifyExtraction runs
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              entities: [{ id: 'alice', label: 'Alice', type: 'person', description: 'Engineer' }],
              aspects: [{ nodeId: 'alice', name: 'technical', attributes: ['Deploys with docker and nginx'], importance: 8, eventDate: null }],
              updates: [],
              edges: [],
              gaps: [],
            }),
          }],
          usage: { input_tokens: 50, output_tokens: 40 },
        };
      }
      if (callNum === 2) {
        // Verify pass
        return {
          content: [{ type: 'text', text: '{"entities":[],"aspects":[],"updates":[],"edges":[],"gaps":[]}' }],
          usage: { input_tokens: 40, output_tokens: 10 },
        };
      }
      // Skill pass
      return {
        content: [{ type: 'text', text: '{"action":"none"}' }],
        usage: { input_tokens: 30, output_tokens: 5 },
      };
    },
  });

  // Enable skills stub so _maybeExtractSkill runs through to messages.create
  learner._skills = {
    available: true,
    list: () => ({ skills: [] }),
    read: () => ({ error: 'not found' }),
    write: () => ({ ok: true }),
  };

  await learner.extractAndLearn(
    'How do I configure nginx and docker for our API endpoint deployment workflow?',
    'Here are the steps to install, configure, deploy, and debug the nginx reverse proxy with docker.',
    {
      userId: 'alice',
      userName: 'Alice',
      channelName: 'web',
      toolCalls: [
        { tool: 'read_file', input: 'nginx.conf', resultPreview: 'ok' },
        { tool: 'edit_file', input: 'nginx.conf', resultPreview: 'ok' },
        { tool: 'exec', input: 'docker compose up', resultPreview: 'started' },
      ],
    },
  );

  assert.equal(calls.length, 3, 'expected extract, verify, and skill LLM calls');
  for (const c of calls) {
    assert.equal(c._profile, 'personal');
    assert.equal(c.model, 'personal/learner-model');
  }
});

test('extractAndLearn routes extract, verify, and skill calls to work profile and work override model', async () => {
  let callNum = 0;
  const { learner, calls } = makeLearner({
    responseFactory() {
      callNum++;
      if (callNum === 1) {
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              entities: [{ id: 'bob', label: 'Bob', type: 'person', description: 'SRE' }],
              aspects: [{ nodeId: 'bob', name: 'technical', attributes: ['Configures kubernetes and postgres'], importance: 8, eventDate: null }],
              updates: [],
              edges: [],
              gaps: [],
            }),
          }],
          usage: { input_tokens: 50, output_tokens: 40 },
        };
      }
      if (callNum === 2) {
        return {
          content: [{ type: 'text', text: '{"entities":[],"aspects":[],"updates":[],"edges":[],"gaps":[]}' }],
          usage: { input_tokens: 40, output_tokens: 10 },
        };
      }
      return {
        content: [{ type: 'text', text: '{"action":"none"}' }],
        usage: { input_tokens: 30, output_tokens: 5 },
      };
    },
  });

  learner._skills = {
    available: true,
    list: () => ({ skills: [] }),
    read: () => ({ error: 'not found' }),
    write: () => ({ ok: true }),
  };

  await learner.extractAndLearn(
    'We need to configure kubernetes and deploy the postgres database workflow and fix auth token error.',
    'Step 1: install chart. Step 2: configure endpoint and oauth token. Step 3: debug and verify deployment.',
    {
      userId: 'bob',
      userName: 'Bob',
      channelName: 'work-chat',
      authProfile: 'work',
      modelRoutingOverride: {
        config: {
          models: {
            learner: 'anthropic/claude-haiku-work',
            normal: 'anthropic/claude-sonnet-work',
          },
        },
      },
      toolCalls: [
        { tool: 'read_file', input: 'k8s.yaml', resultPreview: 'ok' },
        { tool: 'edit_file', input: 'k8s.yaml', resultPreview: 'ok' },
        { tool: 'exec', input: 'kubectl apply -f k8s.yaml', resultPreview: 'applied' },
      ],
    },
  );

  assert.equal(calls.length, 3, 'expected extract, verify, and skill LLM calls');
  for (const c of calls) {
    assert.equal(c._profile, 'work');
    assert.equal(c.model, 'anthropic/claude-haiku-work');
  }
});

test('_verifyExtraction respects personal default and work profile with override model', async () => {
  const { learner, calls } = makeLearner();
  const firstExtraction = {
    entities: [{ id: 'acme', label: 'Acme', type: 'organization', description: 'Corp' }],
    aspects: [{ nodeId: 'acme', name: 'notes', attributes: ['Uses AWS'], importance: 7 }],
    updates: [],
    edges: [],
    gaps: [],
  };

  await learner._verifyExtraction('user: Acme uses AWS', firstExtraction, '2026-12-10T00:00:00Z', {});
  await learner._verifyExtraction('user: Acme uses AWS', firstExtraction, '2026-12-10T00:00:00Z', {
    authProfile: 'work',
    modelRoutingOverride: { config: { models: { learner: 'work/verify-model' } } },
  });

  assert.equal(calls.length, 2);
  assert.equal(calls[0]._profile, 'personal');
  assert.equal(calls[0].model, 'personal/learner-model');
  assert.equal(calls[1]._profile, 'work');
  assert.equal(calls[1].model, 'work/verify-model');
});

test('summarizeForCompaction accepts optional opts and passes _profile and model', async () => {
  const { learner, calls } = makeLearner({
    responseFactory() {
      return {
        content: [{ type: 'text', text: '## Goal\nShip auth profiles cleanly.' }],
        usage: { input_tokens: 20, output_tokens: 10 },
      };
    },
  });

  const messages = [
    { role: 'user', content: 'Please isolate work and personal auth profiles.' },
    { role: 'assistant', content: 'Updating all learner LLM call sites now.' },
  ];

  // Backward-compatible 2-arg call defaults to personal
  const summaryPersonal = await learner.summarizeForCompaction(messages, null);
  assert.match(summaryPersonal, /Ship auth profiles/);

  // 3-arg call with work profile + routing override
  const summaryWork = await learner.summarizeForCompaction(messages, summaryPersonal, {
    authProfile: 'work',
    modelRoutingOverride: { config: { models: { learner: 'work/compact-model' } } },
  });
  assert.match(summaryWork, /Ship auth profiles/);

  assert.equal(calls.length, 2);
  assert.equal(calls[0]._profile, 'personal');
  assert.equal(calls[0].model, 'personal/learner-model');
  assert.equal(calls[1]._profile, 'work');
  assert.equal(calls[1].model, 'work/compact-model');
});

test('_maybeExtractSkill passes _profile and model for personal and work batches', async () => {
  const { learner, calls } = makeLearner({
    responseFactory() {
      return {
        content: [{ type: 'text', text: '{"action":"none"}' }],
        usage: { input_tokens: 25, output_tokens: 5 },
      };
    },
  });

  learner._skills = {
    available: true,
    list: () => ({ skills: [] }),
    read: () => ({ error: 'not found' }),
    write: () => ({ ok: true }),
  };

  const toolCalls = [
    { tool: 'read_file', input: 'Dockerfile', resultPreview: 'ok' },
    { tool: 'edit_file', input: 'Dockerfile', resultPreview: 'ok' },
    { tool: 'exec', input: 'docker build .', resultPreview: 'built' },
  ];
  const exchange = 'Configure docker deployment workflow, fix api endpoint auth error, and install deps.';

  await learner._maybeExtractSkill([{ opts: { toolCalls } }], exchange);
  learner._lastSkillExtractAt = 0; // reset cooldown for second call
  await learner._maybeExtractSkill(
    [{
      opts: {
        toolCalls,
        authProfile: 'work',
        modelRoutingOverride: { config: { models: { learner: 'work/skill-model' } } },
      },
    }],
    exchange,
  );

  assert.equal(calls.length, 2);
  assert.equal(calls[0]._profile, 'personal');
  assert.equal(calls[0].model, 'personal/learner-model');
  assert.equal(calls[1]._profile, 'work');
  assert.equal(calls[1].model, 'work/skill-model');
});

test('mixed-profile batch preserves work authProfile and routing override instead of falling back to personal', async () => {
  let callNum = 0;
  const { learner, calls, logger } = makeLearner({
    responseFactory() {
      callNum++;
      if (callNum === 1) {
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              entities: [{ id: 'carol', label: 'Carol', type: 'person', description: 'Lead' }],
              aspects: [{ nodeId: 'carol', name: 'work', attributes: ['Leads platform team'], importance: 8, eventDate: null }],
              updates: [],
              edges: [],
              gaps: [],
            }),
          }],
          usage: { input_tokens: 40, output_tokens: 30 },
        };
      }
      return {
        content: [{ type: 'text', text: '{"entities":[],"aspects":[],"updates":[],"edges":[],"gaps":[]}' }],
        usage: { input_tokens: 20, output_tokens: 10 },
      };
    },
  });

  learner._skills = { available: false };

  await learner.extractBatchAndLearn([
    {
      userMessage: 'Work turn: Carol leads the internal platform engineering team at WorkCorp.',
      assistantResponse: 'Noted that Carol leads the platform engineering team.',
      opts: {
        userId: 'carol',
        authProfile: 'work',
        modelRoutingOverride: { config: { models: { learner: 'work/batch-learner' } } },
      },
    },
    {
      userMessage: 'Trailing turn without explicit authProfile should not downgrade the batch to personal.',
      assistantResponse: 'Understood, keeping the work profile active for this batch.',
      opts: {
        userId: 'carol',
      },
    },
  ]);

  assert.equal(calls.length, 2, 'expected extract + verify calls');
  for (const c of calls) {
    assert.equal(c._profile, 'work');
    assert.equal(c.model, 'work/batch-learner');
  }
  assert.ok(
    logger.logs.warn.some(w => w.includes('Mixed auth profiles in batch')),
    'expected warning logged when mixed auth profiles are present in a batch',
  );
});
