'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const {
  normalizeGraphVisibility,
  isGraphGlobal,
  canUserAccessGraph,
} = require('../../src/graph/access');
const { GraphRegistry } = require('../../src/graph/multi');
const { GraphContext } = require('../../src/graph/context');
const { ToolSystem } = require('../../src/tools/tools');

function quietLog() {
  return { info() {}, warn() {}, error() {}, debug() {} };
}

function createHarness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'persona-access-test-'));
  const graphsDir = path.join(dir, 'graphs');
  const workspaceDir = path.join(dir, 'workspace');
  const outsideDir = path.join(dir, 'outside');
  fs.mkdirSync(graphsDir, { recursive: true });
  fs.mkdirSync(path.join(workspaceDir, 'si-projects'), { recursive: true });
  fs.mkdirSync(path.join(workspaceDir, '.ssh'), { recursive: true });
  fs.mkdirSync(path.join(workspaceDir, '.config', 'gh'), { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  fs.writeFileSync(path.join(workspaceDir, 'si-projects', 'notes.txt'), 'double_spam dataset notes\nline 2\n');
  fs.writeFileSync(path.join(workspaceDir, '.env'), 'SECRET=1\n');
  fs.writeFileSync(path.join(workspaceDir, '.ssh', 'unraid_ed25519'), 'PRIVATE KEY');
  fs.writeFileSync(path.join(workspaceDir, '.config', 'gh', 'hosts.yml'), 'oauth_token: secret\n');
  fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'outside secret\n');
  fs.symlinkSync(path.join(outsideDir, 'secret.txt'), path.join(workspaceDir, 'escape-link.txt'));

  fs.writeFileSync(path.join(dir, 'webapp-users.json'), JSON.stringify([
    { username: 'devuser', role: 'creator' },
    { username: 'alice', role: 'webapp' },
    { username: 'bob', role: 'webapp' },
  ]));

  const registry = new GraphRegistry(dir, {
    agentId: 'spore',
    agentName: 'Persona',
  }, quietLog());
  const activePath = registry.init();
  const aliceUserSlug = registry.ensureUserGraph('alice', { username: 'alice', userId: 'alice' });
  const bobUserSlug = registry.ensureUserGraph('bob', { username: 'bob', userId: 'bob' });
  const aliceProjSlug = registry.ensureProjectGraph('cwd:alice:/code/app', { userId: 'alice', name: 'Alice App' });
  const sharedCustomSlug = registry.create('Team KB', 'Shared team knowledge', { slug: 'team-kb', visibility: 'global' });
  const privateCustomSlug = registry.create('Private Notes', 'Operator only', { slug: 'private-notes', visibility: 'private' });
  const sharedCustom = registry.get(sharedCustomSlug);
  const privateCustom = registry.get(privateCustomSlug);

  const openDbs = new Map();
  const getDb = (slug) => {
    if (openDbs.has(slug)) return openDbs.get(slug);
    const db = new DatabaseSync(registry.getDbPath(slug));
    openDbs.set(slug, db);
    return db;
  };

  // Seed a distinct node in each graph so reads/writes can be verified cleanly
  const seedNode = (slug, id, label) => {
    const db = getDb(slug);
    db.prepare(`INSERT OR REPLACE INTO nodes (id, label, type, description, importance) VALUES (?, ?, 'concept', ?, 6)`)
      .run(id, label, `Seeded in ${slug}`);
  };
  seedNode('default', 'default-fact', 'Default Fact');
  seedNode(aliceUserSlug, 'alice-secret', 'Alice Secret');
  seedNode(bobUserSlug, 'bob-secret', 'Bob Secret');
  seedNode(aliceProjSlug, 'alice-proj-fact', 'Alice Project Fact');
  seedNode(sharedCustom.slug, 'team-fact', 'Team Fact');
  seedNode(privateCustom.slug, 'priv-fact', 'Private Fact');

  const graph = new GraphContext({
    graphDbPath: activePath,
    agentId: 'spore',
    dataDir: dir,
  }, quietLog());
  graph.init();

  const learner = {
    db: graph.db,
    getGraphDb: (slug) => getDb(slug),
  };

  const tools = new ToolSystem({
    agentId: 'spore',
    dataDir: dir,
    workspacePath: workspaceDir,
    webAuthUser: 'devuser',
  }, quietLog(), null, graph, null);
  tools.learner = learner;
  tools._graphRegistry = registry;

  const cleanup = async () => {
    await new Promise(r => setTimeout(r, 30));
    try { tools._killAllTracked?.(); } catch {}
    try { tools._taskManager?.stop?.(); } catch {}
    for (const db of openDbs.values()) {
      try { db.close(); } catch {}
    }
    try { graph.close?.(); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  };

  return {
    dir,
    workspaceDir,
    registry,
    tools,
    getDb,
    aliceUserSlug,
    bobUserSlug,
    aliceProjSlug,
    sharedCustom,
    privateCustom,
    cleanup,
  };
}

test('graph visibility defaults and setVisibility toggling work properly', async () => {
  const h = createHarness();
  try {
    assert.equal(normalizeGraphVisibility(h.registry.get('default'), h.registry), 'global');
    assert.equal(normalizeGraphVisibility(h.registry.get('spore-knowledge-base'), h.registry), 'global');
    assert.equal(normalizeGraphVisibility(h.registry.get(h.aliceUserSlug), h.registry), 'private');
    assert.equal(normalizeGraphVisibility(h.registry.get(h.aliceProjSlug), h.registry), 'private');
    assert.equal(isGraphGlobal(h.registry.get(h.sharedCustom.slug), h.registry), true);
    assert.equal(isGraphGlobal(h.registry.get(h.privateCustom.slug), h.registry), false);

    // Toggle private custom -> global -> private
    h.registry.setVisibility(h.privateCustom.slug, 'global');
    assert.equal(isGraphGlobal(h.registry.get(h.privateCustom.slug), h.registry), true);
    assert.equal(canUserAccessGraph(h.registry.get(h.privateCustom.slug), { userId: 'alice', userRole: 'webapp' }, h.registry), true);

    h.registry.setVisibility(h.privateCustom.slug, 'private');
    assert.equal(canUserAccessGraph(h.registry.get(h.privateCustom.slug), { userId: 'alice', userRole: 'webapp' }, h.registry), false);
    assert.equal(canUserAccessGraph(h.registry.get(h.privateCustom.slug), { userId: 'devuser', userRole: 'creator' }, h.registry), true);

    // General KB cannot be made private
    assert.throws(() => h.registry.setVisibility('spore-knowledge-base', 'private'));
  } finally {
    await h.cleanup();
  }
});

test('per-user vs global graph_query scoping in CLI and web sessions', async () => {
  const h = createHarness();
  try {
    // 1. Operator in CLI codebase-session can list & explicitly query default + all graphs
    const opCliCtx = {
      platform: 'cli',
      userId: 'devuser',
      userName: 'devuser',
      userRole: 'cli',
      projectContext: { cwd: '/Users/devuser/Documents/Code', mode: 'execute' },
      memoryEnvelope: {
        mode: 'codebase-session',
        primarySlug: h.aliceProjSlug,
        writeScopes: { defaultSlug: h.aliceProjSlug },
        readScopes: [{ slug: h.aliceProjSlug }, { slug: 'spore-knowledge-base' }],
      },
    };

    const opGraphs = await h.tools.executeTool('graph_query', { mode: 'graphs' }, opCliCtx);
    const opSlugs = opGraphs.graphs.map(g => g.slug);
    assert.ok(opSlugs.includes('default'));
    assert.ok(opSlugs.includes(h.sharedCustom.slug));
    assert.ok(opSlugs.includes(h.privateCustom.slug));

    const defHit = await h.tools.executeTool('graph_query', { graph: 'default', nodeId: 'default-fact' }, opCliCtx);
    assert.equal(defHit.node?.id, 'default-fact');

    // 2. Non-operator user alice in CLI session sees own graphs + global graphs, NOT bob's or private-notes
    const aliceCliCtx = {
      platform: 'cli',
      userId: 'alice',
      userName: 'alice',
      userRole: 'cli',
      projectContext: { cwd: '/code/app', mode: 'execute' },
      memoryEnvelope: {
        mode: 'codebase-session',
        primarySlug: h.aliceProjSlug,
        writeScopes: { defaultSlug: h.aliceProjSlug },
        readScopes: [{ slug: h.aliceProjSlug }, { slug: 'spore-knowledge-base' }],
      },
    };
    const aliceGraphs = await h.tools.executeTool('graph_query', { mode: 'graphs' }, aliceCliCtx);
    const aliceSlugs = aliceGraphs.graphs.map(g => g.slug);
    assert.ok(aliceSlugs.includes(h.aliceUserSlug));
    assert.ok(aliceSlugs.includes(h.aliceProjSlug));
    assert.ok(aliceSlugs.includes(h.sharedCustom.slug));
    assert.ok(aliceSlugs.includes('default'));
    assert.ok(!aliceSlugs.includes(h.bobUserSlug));
    assert.ok(!aliceSlugs.includes(h.privateCustom.slug));

    const deniedBob = await h.tools.executeTool('graph_query', { graph: h.bobUserSlug, nodeId: 'bob-secret' }, aliceCliCtx);
    assert.ok(deniedBob.error, 'alice must not read bob user graph');
    const deniedPriv = await h.tools.executeTool('graph_query', { graph: h.privateCustom.slug, nodeId: 'priv-fact' }, aliceCliCtx);
    assert.ok(deniedPriv.error, 'alice must not read private custom graph');
    const allowedTeam = await h.tools.executeTool('graph_query', { graph: h.sharedCustom.slug, nodeId: 'team-fact' }, aliceCliCtx);
    assert.equal(allowedTeam.node?.id, 'team-fact');
  } finally {
    await h.cleanup();
  }
});

test('scoped graph_update writes to managed user/project graphs and NEVER falls back to default.db', async () => {
  const h = createHarness();
  try {
    // Webapp user alice updates her own scoped user graph (which has activationLocked: true!)
    const aliceWebCtx = {
      platform: 'web',
      userId: 'alice',
      userName: 'alice',
      userRole: 'webapp',
      memoryEnvelope: {
        mode: 'web-user-session',
        primarySlug: h.aliceUserSlug,
        writeScopes: { defaultSlug: h.aliceUserSlug },
        readScopes: [{ slug: h.aliceUserSlug }, { slug: 'default' }, { slug: 'spore-knowledge-base' }],
      },
    };

    const res = await h.tools.executeTool('graph_update', {
      nodeId: 'alice-note',
      label: 'Alice Note',
      type: 'concept',
      description: 'Belongs only in alice user graph',
    }, aliceWebCtx);
    assert.equal(res.error, undefined);
    assert.equal(res.graph, h.aliceUserSlug);
    assert.ok(h.getDb(h.aliceUserSlug).prepare('SELECT id FROM nodes WHERE id = ?').get('alice-note'));
    assert.equal(h.getDb('default').prepare('SELECT id FROM nodes WHERE id = ?').get('alice-note'), undefined);

    // Non-operator alice cannot write to default or bob's graph
    const badDefault = await h.tools.executeTool('graph_update', {
      nodeId: 'pwned',
      label: 'Pwned',
      type: 'concept',
      project: 'default',
    }, aliceWebCtx);
    assert.ok(badDefault.error, 'webapp user must not write to default graph');
    assert.equal(h.getDb('default').prepare('SELECT id FROM nodes WHERE id = ?').get('pwned'), undefined);

    const badBob = await h.tools.executeTool('graph_update', {
      nodeId: 'pwned-bob',
      label: 'Pwned Bob',
      type: 'concept',
      project: h.bobUserSlug,
    }, aliceWebCtx);
    assert.ok(badBob.error, 'webapp user must not write to another user graph');
  } finally {
    await h.cleanup();
  }
});

test('server_* workspace tools are operator-CLI-only, workspace-confined, and block secrets/symlinks', async () => {
  const h = createHarness();
  try {
    const opCliCtx = {
      platform: 'cli',
      userId: 'devuser',
      userName: 'devuser',
      userRole: 'cli',
      projectContext: { cwd: '/Users/devuser/Documents/Code', mode: 'plan' },
    };

    // Exposed in operator CLI (including plan mode since read-only)
    const opDefs = h.tools.getToolDefinitions(opCliCtx).map(t => t.name);
    assert.ok(opDefs.includes('server_read_file'));
    assert.ok(opDefs.includes('server_grep'));
    assert.ok(opDefs.includes('server_glob'));
    assert.ok(opDefs.includes('server_list_dir'));

    // Hidden from non-operator CLI and from web platform
    const aliceCliCtx = { ...opCliCtx, userId: 'alice', userName: 'alice' };
    assert.ok(!h.tools.getToolDefinitions(aliceCliCtx).map(t => t.name).includes('server_read_file'));
    const opWebCtx = { platform: 'web', userId: 'devuser', userName: 'devuser', userRole: 'creator' };
    assert.ok(!h.tools.getToolDefinitions(opWebCtx).map(t => t.name).includes('server_read_file'));

    // Execution succeeds on normal workspace files for operator CLI
    const readOk = await h.tools.executeTool('server_read_file', { path: 'si-projects/notes.txt' }, opCliCtx);
    assert.match(readOk.content || '', /double_spam/);

    const grepOk = await h.tools.executeTool('server_grep', { pattern: 'double_spam', path: 'si-projects' }, opCliCtx);
    assert.equal(grepOk.count, 1);

    // Blocks symlink escape, .., secret files (.env, .ssh, .config/gh/hosts.yml), non-operator, and web platform
    const symBlocked = await h.tools.executeTool('server_read_file', { path: 'escape-link.txt' }, opCliCtx);
    assert.ok(symBlocked.error);
    const travBlocked = await h.tools.executeTool('server_read_file', { path: '../outside/secret.txt' }, opCliCtx);
    assert.ok(travBlocked.error);
    const envBlocked = await h.tools.executeTool('server_read_file', { path: '.env' }, opCliCtx);
    assert.ok(envBlocked.error);
    const sshBlocked = await h.tools.executeTool('server_read_file', { path: '.ssh/unraid_ed25519' }, opCliCtx);
    assert.ok(sshBlocked.error);
    const ghBlocked = await h.tools.executeTool('server_read_file', { path: '.config/gh/hosts.yml' }, opCliCtx);
    assert.ok(ghBlocked.error);
    const memberBlocked = await h.tools.executeTool('server_read_file', { path: 'si-projects/notes.txt' }, aliceCliCtx);
    assert.ok(memberBlocked.error);
    const webBlocked = await h.tools.executeTool('server_read_file', { path: 'si-projects/notes.txt' }, opWebCtx);
    assert.ok(webBlocked.error);
  } finally {
    await h.cleanup();
  }
});
