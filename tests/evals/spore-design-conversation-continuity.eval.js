#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');

const { GraphRegistry } = require('../../src/graph/multi');
const { PluginManager } = require('../../src/plugins');
const registerSporeDesign = require('../../plugins/spore-design');

const DEFAULT_BASE_URL = 'http://127.0.0.1:18802';

function logger() {
  return {
    debug() {},
    info() {},
    warn(...args) { if (process.env.SPORE_DESIGN_EVAL_DEBUG) console.warn(...args); },
    error(...args) { if (process.env.SPORE_DESIGN_EVAL_DEBUG) console.error(...args); },
  };
}

function parseArgs(argv) {
  const out = {
    live: process.env.SPORE_DESIGN_EVAL_LIVE === '1',
    baseUrl: process.env.SPORE_DESIGN_EVAL_URL || DEFAULT_BASE_URL,
    cookie: process.env.SPORE_DESIGN_EVAL_COOKIE || '',
    bearer: process.env.SPORE_DESIGN_EVAL_BEARER || '',
    username: process.env.PERSONA_DESIGN_EVAL_USERNAME || process.env.SPORE_DESIGN_EVAL_USERNAME || 'tester',
    password: process.env.PERSONA_DESIGN_EVAL_PASSWORD || process.env.SPORE_DESIGN_EVAL_PASSWORD || '',
    turnTimeoutMs: Number(process.env.SPORE_DESIGN_EVAL_TURN_TIMEOUT_MS || 10 * 60 * 1000),
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--live') out.live = true;
    else if (arg === '--offline') out.live = false;
    else if (arg === '--base') out.baseUrl = argv[++i] || out.baseUrl;
    else if (arg === '--cookie') out.cookie = argv[++i] || '';
    else if (arg === '--bearer') out.bearer = argv[++i] || '';
    else if (arg === '--username') out.username = argv[++i] || '';
    else if (arg === '--password') out.password = argv[++i] || '';
    else if (arg === '--turn-timeout-ms') out.turnTimeoutMs = Number(argv[++i] || out.turnTimeoutMs);
    else if (arg === '--help' || arg === '-h') out.help = true;
  }
  return out;
}

function usage() {
  return [
    'Usage:',
    '  node tests/evals/spore-design-conversation-continuity.eval.js [--offline]',
    '  node tests/evals/spore-design-conversation-continuity.eval.js --live --base http://127.0.0.1:18802',
    '  node tests/evals/spore-design-conversation-continuity.eval.js --live --username tester --password <password>',
    '',
    'Environment:',
    '  SPORE_DESIGN_EVAL_LIVE=1',
    '  SPORE_DESIGN_EVAL_URL=http://127.0.0.1:18802',
    '  SPORE_DESIGN_EVAL_COOKIE="spore_session=..."',
    '  SPORE_DESIGN_EVAL_BEARER="token"',
    '  SPORE_DESIGN_EVAL_USERNAME=devuser',
    '  SPORE_DESIGN_EVAL_PASSWORD=<password>',
    '  SPORE_DESIGN_EVAL_TURN_TIMEOUT_MS=600000',
  ].join('\n');
}

function makeReq(method, body) {
  const chunks = body == null ? [] : [JSON.stringify(body)];
  const req = Readable.from(chunks);
  req.method = method;
  req.headers = body == null ? {} : { 'content-type': 'application/json' };
  return req;
}

function resCapture() {
  return {
    status: null,
    headers: {},
    body: '',
    headersSent: false,
    writeHead(status, headers = {}) {
      this.status = status;
      this.headers = headers;
      this.headersSent = true;
    },
    write(chunk) {
      if (chunk) this.body += chunk;
    },
    end(chunk) {
      if (chunk) this.body += chunk;
    },
  };
}

function parseNdjson(text) {
  return String(text || '')
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
    .map(line => JSON.parse(line));
}

function routePath(pathname) {
  return `/api/plugins/spore-design${pathname}`;
}

async function invokePluginRoute(manager, method, urlPath, body = null, user = 'eval') {
  const route = manager.resolveWebRoute(method, urlPath);
  if (!route) throw new Error(`No plugin route for ${method} ${urlPath}`);
  const res = resCapture();
  await route.handler(makeReq(method, body), res, {
    urlPath,
    user,
    auth: { role: 'creator', username: user },
  });
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`${method} ${urlPath} failed: HTTP ${res.status} ${res.body}`);
  }
  const contentType = String(res.headers['Content-Type'] || res.headers['content-type'] || '');
  if (contentType.includes('application/json')) return JSON.parse(res.body || '{}');
  if (contentType.includes('application/x-ndjson')) return parseNdjson(res.body);
  return res.body;
}

function artifactVersionKeys(bundle) {
  const keys = new Set();
  for (const artifact of bundle?.artifacts || []) {
    for (const version of artifact.versions || []) keys.add(`${artifact.id}:${version.id}`);
  }
  return keys;
}

function newestArtifactVersion(bundle, beforeKeys = new Set()) {
  const versions = [];
  for (const artifact of bundle?.artifacts || []) {
    for (const version of artifact.versions || []) {
      const key = `${artifact.id}:${version.id}`;
      versions.push({ artifact, version, key, createdAt: version.createdAt || artifact.updatedAt || artifact.createdAt || '' });
    }
  }
  return versions
    .filter(item => !beforeKeys.has(item.key))
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0] ||
    versions.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0] ||
    null;
}

function artifactSlots(item) {
  const artifact = item?.artifact || item || {};
  const version = item?.version || {};
  const slots = version.metadata?.slots || artifact.metadata?.slots || [];
  return Array.isArray(slots) ? slots : [];
}

function combinedArtifactCode(item) {
  const version = item?.version || {};
  return `${version.html || ''}\n${version.css || ''}\n${version.js || ''}`;
}

function artifactLayout(item) {
  const artifact = item?.artifact || {};
  const version = item?.version || {};
  return artifact.layoutMode || artifact.metadata?.layoutMode || version.metadata?.layoutMode || '';
}

function artifactContinuityReference(item) {
  const artifact = item?.artifact || {};
  const version = item?.version || {};
  return version.metadata?.continuityReference || artifact.metadata?.continuityReference || null;
}

function styleTokensForSlot(slot = {}) {
  const code = [slot.title, slot.summary, slot.html, slot.css, slot.js].filter(Boolean).join('\n');
  const tokens = new Set();
  for (const match of code.matchAll(/#[0-9a-f]{3,8}\b/gi)) {
    const color = match[0].toLowerCase();
    if (!['#fff', '#ffff', '#ffffff', '#000', '#0000', '#000000'].includes(color)) tokens.add(`color:${color}`);
  }
  for (const match of code.matchAll(/\bclass\s*=\s*["']([^"']+)["']/gi)) {
    for (const cls of String(match[1] || '').split(/\s+/)) {
      const clean = cls.trim().toLowerCase();
      if (clean && !clean.startsWith('spore-')) tokens.add(`class:${clean}`);
    }
  }
  for (const match of code.matchAll(/\.([_a-zA-Z-][\w-]*)\s*[{,.#:]/g)) {
    const clean = match[1].trim().toLowerCase();
    if (clean && !clean.startsWith('spore-')) tokens.add(`class:${clean}`);
  }
  for (const match of code.matchAll(/font-family\s*:\s*([^;}{]+)/gi)) {
    const clean = match[1].toLowerCase().replace(/["']/g, '').replace(/\s+/g, ' ').trim();
    if (clean) tokens.add(`font:${clean}`);
  }
  return tokens;
}

function tokenOverlap(reference, slot) {
  const tokens = styleTokensForSlot(slot);
  let count = 0;
  for (const token of reference) {
    if (tokens.has(token)) count += 1;
  }
  return count;
}

function slotCode(slot = {}) {
  return [slot.title, slot.summary, slot.html, slot.css, slot.js].filter(Boolean).join('\n');
}

function classFamilyTokensForSlot(slot = {}) {
  const code = slotCode(slot);
  const tokens = new Set();
  const classNames = [];
  for (const match of code.matchAll(/\bclass\s*=\s*["']([^"']+)["']/gi)) {
    classNames.push(...String(match[1] || '').split(/\s+/));
  }
  for (const match of code.matchAll(/\.([_a-zA-Z-][\w-]*)\s*[{,.#:]/g)) {
    classNames.push(match[1]);
  }
  for (const raw of classNames) {
    const clean = String(raw || '').trim().toLowerCase();
    if (!clean || clean.startsWith('spore-')) continue;
    tokens.add(`class:${clean}`);
    const parts = clean.split('-').filter(Boolean);
    if (parts.length >= 1) tokens.add(`family:${parts[0]}`);
    if (parts.length >= 2) tokens.add(`family:${parts.slice(0, 2).join('-')}`);
  }
  return tokens;
}

function svgViewBoxForSlot(slot = {}) {
  const match = slotCode(slot).match(/<svg\b[^>]*\bviewBox\s*=\s*["']([^"']+)["']/i);
  return match ? match[1].replace(/\s+/g, ' ').trim() : '';
}

function structuralTokensForSlot(slot = {}) {
  const code = slotCode(slot);
  const tokens = new Set();
  const viewBox = svgViewBoxForSlot(slot);
  if (viewBox) tokens.add(`viewbox:${viewBox}`);
  for (const token of classFamilyTokensForSlot(slot)) tokens.add(token);
  for (const match of code.matchAll(/#[0-9a-f]{3,8}\b/gi)) {
    const color = match[0].toLowerCase();
    if (!['#fff', '#ffff', '#ffffff', '#000', '#0000', '#000000'].includes(color)) tokens.add(`color:${color}`);
  }
  const cssPatterns = [
    /\bdisplay\s*:\s*(grid|flex|inline-grid|inline-flex)\b/gi,
    /\bgrid-template-(?:columns|rows|areas)\s*:\s*([^;}{]+)/gi,
    /\b(?:gap|row-gap|column-gap)\s*:\s*([^;}{]+)/gi,
    /\b(?:padding|margin)\s*:\s*([^;}{]+)/gi,
    /\b(?:width|height|min-width|min-height|max-width|max-height)\s*:\s*([^;}{]+)/gi,
    /\baspect-ratio\s*:\s*([^;}{]+)/gi,
    /\bborder(?:-radius)?\s*:\s*([^;}{]+)/gi,
    /\bbox-shadow\s*:\s*([^;}{]+)/gi,
    /\bfont-family\s*:\s*([^;}{]+)/gi,
  ];
  for (const pattern of cssPatterns) {
    for (const match of code.matchAll(pattern)) {
      const token = match[0].toLowerCase().replace(/\s+/g, ' ').trim();
      if (token) tokens.add(`css:${token.slice(0, 180)}`);
    }
  }
  for (const match of code.matchAll(/<(rect|circle|ellipse|line)\b([^>]*)>/gi)) {
    const tag = String(match[1] || '').toLowerCase();
    const attrs = [];
    for (const name of ['x', 'y', 'width', 'height', 'rx', 'ry', 'cx', 'cy', 'r', 'x1', 'y1', 'x2', 'y2']) {
      const attr = match[2].match(new RegExp(`\\b${name}\\s*=\\s*["']([^"']+)["']`, 'i'));
      if (attr) attrs.push(`${name}=${String(attr[1] || '').replace(/\s+/g, ' ').trim()}`);
    }
    if (attrs.length >= 2) tokens.add(`svg:${tag}:${attrs.join(';')}`);
  }
  return tokens;
}

function setOverlap(left, right) {
  let count = 0;
  for (const token of left) if (right.has(token)) count += 1;
  return count;
}

function assertPreviewableSlotCanvas(label, item) {
  const code = combinedArtifactCode(item);
  assert.match(code, /spore-grapes-board/, `${label}: expected standardized Grapes board`);
  assert.match(code, /<(main|section|article|div|svg|canvas)\b/i, `${label}: expected previewable markup`);
}

function assertOptionBoard(item) {
  assert.ok(item, 'initial turn did not create an artifact version');
  assert.equal(item.artifact.artifactType, 'board', 'initial turn should create a board');
  assert.equal(artifactLayout(item), 'options', `initial turn should create options, got ${artifactLayout(item)}`);
  assertPreviewableSlotCanvas('initial options', item);
  const slots = artifactSlots(item);
  assert.ok(slots.length >= 3, `initial turn should create at least 3 options, got ${slots.length}`);
  const ids = slots.map(slot => String(slot.id || slot.label || '').toUpperCase());
  assert.ok(ids.includes('A1'), `initial options should include A1, got ${ids.join(', ')}`);
  assert.ok(ids.filter(id => /^A\d+$/.test(id)).length >= 3, `initial options should use A labels, got ${ids.join(', ')}`);
}

function assertExpandedStates(item, initialItem) {
  assert.ok(item, 'expansion turn did not create an artifact version');
  assert.equal(item.artifact.id, initialItem.artifact.id, 'expansion should revise the selected artifact, not create a new one');
  assert.ok(['states', 'storyboard'].includes(artifactLayout(item)), `expansion should become a states/storyboard board, got ${artifactLayout(item)}`);
  assertPreviewableSlotCanvas('expanded states', item);
  const slots = artifactSlots(item);
  const ids = slots.map(slot => String(slot.id || slot.label || '').toUpperCase());
  assert.ok(ids.length >= 4, `expansion should create at least 4 states, got ${ids.join(', ')}`);
  assert.ok(ids.slice(0, 4).every(id => /^S\d+$/.test(id)), `expansion should use S state labels, got ${ids.join(', ')}`);
  assert.equal(ids.some(id => /^A\d+$/.test(id)), false, `expansion should replace old A options with S states, got ${ids.join(', ')}`);
  const continuity = artifactContinuityReference(item);
  assert.ok(continuity, 'expansion should record a continuity reference for the selected option');
  assert.equal(String(continuity.slotId || '').toUpperCase(), 'A1', `expansion should carry A1 continuity, got ${continuity.slotId || 'none'}`);

  const initialA1 = artifactSlots(initialItem).find(slot => String(slot.id || slot.label || '').toUpperCase() === 'A1');
  const referenceTokens = styleTokensForSlot(initialA1 || {});
  if (referenceTokens.size) {
    const matchingSlots = slots.filter(slot => tokenOverlap(referenceTokens, slot) > 0);
    assert.ok(matchingSlots.length >= Math.ceil(slots.length / 2),
      `expanded states should reuse visible A1 style tokens; matched ${matchingSlots.length}/${slots.length}`);
  }
  assertStateFamilyConsistency(item, initialItem);
}

function assertStateFamilyConsistency(item, initialItem) {
  const slots = artifactSlots(item).filter(slot => /^S\d+$/i.test(String(slot.id || slot.label || ''))).slice(0, 4);
  const initialA1 = artifactSlots(initialItem).find(slot => String(slot.id || slot.label || '').toUpperCase() === 'A1');
  if (!slots.length || !initialA1) return;

  const referenceFamilies = classFamilyTokensForSlot(initialA1);
  if (referenceFamilies.size) {
    const missing = slots
      .map(slot => ({ id: String(slot.id || slot.label || 'unknown'), overlap: setOverlap(referenceFamilies, classFamilyTokensForSlot(slot)) }))
      .filter(item => item.overlap < Math.min(2, referenceFamilies.size));
    assert.equal(missing.length, 0,
      `expanded states should preserve A1 class/style family tokens; weak slots: ${missing.map(item => `${item.id}:${item.overlap}`).join(', ')}`);
  }

  const referenceViewBox = svgViewBoxForSlot(initialA1);
  if (referenceViewBox) {
    for (const slot of slots) {
      const viewBox = svgViewBoxForSlot(slot);
      if (viewBox) assert.equal(viewBox, referenceViewBox, `${slot.id || slot.label}: state SVG viewBox drifted from A1`);
    }
  }

  const referenceStructural = structuralTokensForSlot(initialA1);
  if (referenceStructural.size >= 6) {
    const threshold = Math.min(12, Math.max(5, Math.ceil(referenceStructural.size * 0.22)));
    const weak = slots
      .map(slot => ({ id: String(slot.id || slot.label || 'unknown'), overlap: setOverlap(referenceStructural, structuralTokensForSlot(slot)) }))
      .filter(item => item.overlap < threshold);
    assert.equal(weak.length, 0,
      `expanded states should reuse A1 structural shell; threshold ${threshold}, weak slots: ${weak.map(item => `${item.id}:${item.overlap}`).join(', ')}`);
  }

  const tokenSets = slots.map(slot => ({ id: String(slot.id || slot.label || 'unknown'), tokens: structuralTokensForSlot(slot) }));
  for (let i = 0; i < tokenSets.length; i += 1) {
    for (let j = i + 1; j < tokenSets.length; j += 1) {
      const smaller = Math.min(tokenSets[i].tokens.size, tokenSets[j].tokens.size);
      if (smaller < 6) continue;
      const threshold = Math.min(12, Math.max(5, Math.ceil(smaller * 0.18)));
      const overlap = setOverlap(tokenSets[i].tokens, tokenSets[j].tokens);
      assert.ok(overlap >= threshold,
        `${tokenSets[i].id}/${tokenSets[j].id} should share one state-family shell; overlap ${overlap}/${smaller}, threshold ${threshold}`);
    }
  }
}

function assertStateRevision(item, expandedItem) {
  assert.ok(item, 'revision turn did not create an artifact version');
  assert.equal(item.artifact.id, expandedItem.artifact.id, 'state revision should stay on the expanded artifact');
  assertPreviewableSlotCanvas('state revision', item);
  const slots = artifactSlots(item);
  const ids = slots.map(slot => String(slot.id || slot.label || '').toUpperCase());
  assert.ok(ids.length >= 4, `revision should preserve the state board, got ${ids.join(', ')}`);
  assert.ok(ids.some(id => id === 'S2'), `revision should keep the active creation state addressable as S2, got ${ids.join(', ')}`);
  assert.equal(ids.some(id => /^A\d+$/.test(id)), false, `revision should not reset back to option directions, got ${ids.join(', ')}`);
  const continuity = artifactContinuityReference(item) || artifactContinuityReference(expandedItem);
  assert.ok(continuity, 'revision should keep continuity metadata available');
}

async function scriptedDesignTurn(manager, opts) {
  const slug = opts.designContext?.projectSlug;
  if (!slug) throw new Error('scripted continuity eval missing project slug');
  const ctx = {
    platform: 'web',
    memoryEnvelope: opts.memoryEnvelope,
    designContext: opts.designContext,
  };
  const content = String(opts.content || '').toLowerCase();
  const artifactId = opts.designContext?.currentArtifactId;
  const baseCss = '.continuity-eval{width:100%;height:100%;box-sizing:border-box;font-family:Inter,Arial,sans-serif}.warm-studio{background:#f5f0eb;color:#2a2520;border-radius:24px;box-shadow:0 18px 42px rgba(42,37,32,.14);display:grid;grid-template-columns:260px 1fr;gap:24px;padding:28px}.warm-panel{background:rgba(255,255,255,.72);border:1px solid rgba(42,37,32,.14);border-radius:18px;padding:18px}.warm-canvas{border:1px solid #c46a3d;border-radius:22px;background:#fffaf2;display:grid;place-items:center;font-size:42px}.noir{background:#08090a;color:#e8ff88}.mint{background:#eef8ef;color:#16271c}.blueprint{background:#eaf1fb;color:#13233c}';
  if (!artifactId) {
    await manager.executePluginTool('patch_design_board', {
      projectSlug: slug,
      title: 'AI Assistant Workspace Directions',
      canvasTitle: 'AI Assistant Workspace Directions',
      artifactType: 'board',
      layoutMode: 'options',
      variantCount: 4,
      slotAspectRatio: '16 / 9',
      css: baseCss,
      slots: [
        { id: 'A1', title: 'Warm Studio', summary: 'Cream ceramic studio shell with rust accent, frosted chat rail, and central framed canvas.', html: '<section class="continuity-eval warm-studio"><aside class="warm-panel">Chat</aside><main class="warm-canvas">A1 Warm Studio</main></section>' },
        { id: 'A2', title: 'Noir Console', summary: 'High contrast command console direction.', html: '<section class="continuity-eval noir">A2 Noir Console</section>' },
        { id: 'A3', title: 'Mint Lab', summary: 'Fresh collaborative lab direction.', html: '<section class="continuity-eval mint">A3 Mint Lab</section>' },
        { id: 'A4', title: 'Blueprint Desk', summary: 'Architectural workspace direction.', html: '<section class="continuity-eval blueprint">A4 Blueprint Desk</section>' },
      ],
    }, ctx);
    return { text: 'Created four labeled visual directions.', usage: { input_tokens: 1, output_tokens: 1 }, toolUsage: { patch_design_board: 1 } };
  }
  if (/expand|states|handoff|upload|welcome/.test(content)) {
    await manager.executePluginTool('patch_design_board', {
      projectSlug: slug,
      artifactId,
      title: 'Warm Studio Expanded States',
      canvasTitle: 'Warm Studio Expanded States',
      layoutMode: 'states',
      stateCount: 4,
      replaceSlots: true,
      slotAspectRatio: '16 / 9',
      css: baseCss,
      metadata: { continuityReference: { slotId: 'A1', title: 'Warm Studio', reason: 'offline eval selected option' } },
      slots: [
        { id: 'S1', title: 'Welcome', summary: 'Same Warm Studio shell in entry mode.', html: '<section class="continuity-eval warm-studio"><aside class="warm-panel">Welcome brief</aside><main class="warm-canvas">S1 Welcome</main></section>' },
        { id: 'S2', title: 'Active Creation', summary: 'Same Warm Studio shell during generation.', html: '<section class="continuity-eval warm-studio"><aside class="warm-panel">Active chat</aside><main class="warm-canvas">S2 Active Creation</main></section>' },
        { id: 'S3', title: 'Upload Review', summary: 'Same Warm Studio shell reviewing imported context.', html: '<section class="continuity-eval warm-studio"><aside class="warm-panel">Upload review</aside><main class="warm-canvas">S3 Upload Review</main></section>' },
        { id: 'S4', title: 'Handoff Export', summary: 'Same Warm Studio shell packaging the design handoff.', html: '<section class="continuity-eval warm-studio"><aside class="warm-panel">Export ready</aside><main class="warm-canvas">S4 Handoff</main></section>' },
      ],
    }, ctx);
    return { text: 'Expanded A1 into four state views.', usage: { input_tokens: 1, output_tokens: 1 }, toolUsage: { draft_design_board: 1, patch_design_board: 1 } };
  }
  await manager.executePluginTool('patch_design_board', {
    projectSlug: slug,
    artifactId,
    title: 'Warm Studio Expanded States',
    canvasTitle: 'Warm Studio Expanded States',
    layoutMode: 'states',
    stateCount: 4,
    replaceSlots: true,
    slotAspectRatio: '16 / 9',
    css: baseCss,
    metadata: { continuityReference: { slotId: 'A1', title: 'Warm Studio', reason: 'offline eval selected option' } },
    slots: [
      { id: 'S1', title: 'Welcome', summary: 'Same Warm Studio shell in entry mode.', html: '<section class="continuity-eval warm-studio"><aside class="warm-panel">Welcome brief</aside><main class="warm-canvas">S1 Welcome</main></section>' },
      { id: 'S2', title: 'Focused Active Creation', summary: 'Same Warm Studio shell with a more focused active creation center.', html: '<section class="continuity-eval warm-studio"><aside class="warm-panel">Focused chat</aside><main class="warm-canvas">S2 Focused Active Creation</main></section>' },
      { id: 'S3', title: 'Upload Review', summary: 'Same Warm Studio shell reviewing imported context.', html: '<section class="continuity-eval warm-studio"><aside class="warm-panel">Upload review</aside><main class="warm-canvas">S3 Upload Review</main></section>' },
      { id: 'S4', title: 'Handoff Export', summary: 'Same Warm Studio shell packaging the design handoff.', html: '<section class="continuity-eval warm-studio"><aside class="warm-panel">Export ready</aside><main class="warm-canvas">S4 Handoff</main></section>' },
    ],
  }, ctx);
  return { text: 'Focused S2 while preserving the state board.', usage: { input_tokens: 1, output_tokens: 1 }, toolUsage: { draft_design_board: 1, patch_design_board: 1 } };
}

async function createInProcessClient() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spore-design-continuity-eval-'));
  const config = {
    dataDir: dir,
    workspacePath: path.join(dir, 'workspace'),
    graphDbPath: path.join(dir, 'graph.db'),
    agentId: 'spore',
    displayName: 'Spore',
    imageVlmModel: 'eval-image-vlm',
  };
  const registry = new GraphRegistry(dir, config, logger());
  registry.init();
  const manager = new PluginManager(config, logger());
  manager.plugins.set('spore-design', {
    manifest: { id: 'spore-design', version: '0.1.0', kind: 'app' },
    path: path.join(__dirname, '..', '..', 'plugins', 'spore-design'),
    registerFn: registerSporeDesign,
    instance: null,
  });
  const tools = {
    _graphRegistry: registry,
    async executeTool(name) {
      return { error: `Offline continuity eval does not implement ${name}` };
    },
    _jobQueue: {
      async submitAgentTurn(opts) {
        return scriptedDesignTurn(manager, opts);
      },
    },
  };
  await manager.initAll({
    config,
    log: logger(),
    graph: { _graphRegistry: registry },
    tools,
  });
  return {
    kind: 'offline',
    dir,
    async json(method, pathname, body) {
      return invokePluginRoute(manager, method, routePath(pathname), body);
    },
    createProject(body) { return this.json('POST', '/projects', body); },
    getProject(slug) { return this.json('GET', `/projects/${slug}`); },
    preview(slug, artifactId, versionId) {
      return this.json('GET', `/projects/${slug}/artifacts/${artifactId}/versions/${versionId}/preview`);
    },
    async chat(slug, content, opts = {}) {
      const events = await invokePluginRoute(manager, 'POST', routePath(`/projects/${slug}/chat`), {
        content,
        stream: true,
        selectedArtifactId: opts.selectedArtifactId,
        selectedVersionId: opts.selectedVersionId,
      });
      this.lastEvents = events;
      return events.find(e => e.type === 'done');
    },
  };
}

class LiveDesignClient {
  constructor({ baseUrl, cookie, bearer, username, password }) {
    this.kind = 'live';
    this.baseUrl = String(baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.cookie = cookie || '';
    this.bearer = bearer || '';
    this.username = username || '';
    this.password = password || '';
    this._loginPromise = null;
  }

  headers(json = true) {
    const headers = {};
    if (json) headers['content-type'] = 'application/json';
    if (this.cookie) headers.cookie = this.cookie;
    if (this.bearer) headers.authorization = `Bearer ${this.bearer}`;
    return headers;
  }

  async ensureAuth() {
    if (this.cookie || this.bearer) return;
    if (!this.username || !this.password) return;
    if (!this._loginPromise) this._loginPromise = this.login();
    await this._loginPromise;
  }

  async login() {
    const res = await fetch(`${this.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: this.username, password: this.password }),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`Login failed for ${this.username}: HTTP ${res.status} ${text}`);
    let setCookies = [];
    if (typeof res.headers.getSetCookie === 'function') setCookies = res.headers.getSetCookie();
    const combined = res.headers.get('set-cookie');
    if (!setCookies.length && combined) setCookies = combined.split(/,(?=\s*[^;,=]+=[^;,]+)/g);
    const pairs = setCookies
      .map(cookie => String(cookie || '').split(';')[0].trim())
      .filter(cookie => /^(spore_session|spore_webapp)=/.test(cookie) && !/=$/.test(cookie));
    if (!pairs.length) throw new Error(`Login succeeded but no Spore session cookie was returned: ${text}`);
    this.cookie = pairs.join('; ');
  }

  async request(method, pathname, body = null, opts = {}) {
    await this.ensureAuth();
    const timeoutMs = Number(opts.timeoutMs || 0);
    const controller = timeoutMs > 0 ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(new Error(`Timed out after ${timeoutMs}ms`)), timeoutMs) : null;
    let res;
    let text = '';
    try {
      res = await fetch(`${this.baseUrl}${routePath(pathname)}`, {
        method,
        headers: this.headers(body != null),
        body: body == null ? undefined : JSON.stringify(body),
        signal: controller?.signal,
      });
      text = await res.text();
    } catch (e) {
      if (controller?.signal?.aborted) throw new Error(`${method} ${pathname} timed out after ${timeoutMs}ms`);
      throw e;
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (!res.ok) {
      const authHint = res.status === 401
        ? ' Credential login failed or is not configured; set SPORE_DESIGN_EVAL_COOKIE or SPORE_DESIGN_EVAL_BEARER for the live app.'
        : '';
      throw new Error(`${method} ${pathname} failed: HTTP ${res.status} ${text}${authHint}`);
    }
    const contentType = res.headers.get('content-type') || '';
    if (contentType.includes('application/json')) return JSON.parse(text || '{}');
    if (contentType.includes('application/x-ndjson')) return parseNdjson(text);
    return text;
  }

  createProject(body) { return this.request('POST', '/projects', body); }
  getProject(slug) { return this.request('GET', `/projects/${slug}`); }
  preview(slug, artifactId, versionId) {
    return this.request('GET', `/projects/${slug}/artifacts/${artifactId}/versions/${versionId}/preview`);
  }
  async chat(slug, content, opts = {}) {
    const events = await this.request('POST', `/projects/${slug}/chat`, {
      content,
      stream: true,
      selectedArtifactId: opts.selectedArtifactId,
      selectedVersionId: opts.selectedVersionId,
    }, { timeoutMs: opts.timeoutMs });
    return events.find(e => e.type === 'done');
  }
}

async function runEval(args) {
  const client = args.live
    ? new LiveDesignClient(args)
    : await createInProcessClient();

  const created = await client.createProject({
    name: `Conversation Continuity Eval ${new Date().toISOString()}`,
    brief: [
      'Evaluate whether the design agent can carry a chosen design direction forward across conversation turns.',
      'The expected behavior is option exploration first, then selected-option expansion, then focused state revision without drifting into new visual systems.',
    ].join(' '),
    aspirations: 'Catch regressions where follow-up requests create fresh directions instead of preserving the chosen design.',
  });
  const slug = created.project.slug;
  let bundle = await client.getProject(slug);
  let beforeKeys = artifactVersionKeys(bundle);

  const firstDone = await client.chat(slug, [
    'Design four distinct visual directions for an AI assistant workspace inside Spore Design.',
    'This is for review, not a working implementation. Label the options clearly so I can pick one.',
  ].join(' '), { timeoutMs: args.turnTimeoutMs });
  assert.ok(firstDone?.project, 'first turn did not return a project bundle');
  const initial = newestArtifactVersion(firstDone.project, beforeKeys);
  assertOptionBoard(initial);
  await client.preview(slug, initial.artifact.id, initial.version.id);

  beforeKeys = artifactVersionKeys(firstDone.project);
  const secondDone = await client.chat(slug, [
    'I like A1. Expand that exact direction into four states of the same product: welcome, active creation, upload review, and handoff/export.',
    'Keep the same visual language. These should be states of A1, not four new directions.',
  ].join(' '), {
    selectedArtifactId: initial.artifact.id,
    selectedVersionId: initial.version.id,
    timeoutMs: args.turnTimeoutMs,
  });
  assert.ok(secondDone?.project, `second turn did not return a project bundle: ${JSON.stringify((client.lastEvents || []).map(e => ({ type: e.type, error: e.error, forcedToolFailure: e.forcedToolFailure, text: e.text }))).slice(0, 2400)}`);
  const expanded = newestArtifactVersion(secondDone.project, beforeKeys);
  assertExpandedStates(expanded, initial);
  await client.preview(slug, expanded.artifact.id, expanded.version.id);

  beforeKeys = artifactVersionKeys(secondDone.project);
  const thirdDone = await client.chat(slug, [
    'Make S2 feel more focused and production-ready while keeping the same system from A1.',
    'Do not create a new visual direction; just revise that state board.',
  ].join(' '), {
    selectedArtifactId: expanded.artifact.id,
    selectedVersionId: expanded.version.id,
    timeoutMs: args.turnTimeoutMs,
  });
  assert.ok(thirdDone?.project, 'third turn did not return a project bundle');
  const revised = newestArtifactVersion(thirdDone.project, beforeKeys);
  assertStateRevision(revised, expanded);
  await client.preview(slug, revised.artifact.id, revised.version.id);

  return {
    mode: client.kind,
    projectSlug: slug,
    turns: [
      {
        id: 'initial-options',
        artifactId: initial.artifact.id,
        versionId: initial.version.id,
        layoutMode: artifactLayout(initial),
        slots: artifactSlots(initial).map(slot => slot.id || slot.label),
      },
      {
        id: 'expand-selected-option',
        artifactId: expanded.artifact.id,
        versionId: expanded.version.id,
        layoutMode: artifactLayout(expanded),
        continuityReference: artifactContinuityReference(expanded),
        slots: artifactSlots(expanded).map(slot => slot.id || slot.label),
      },
      {
        id: 'revise-selected-state',
        artifactId: revised.artifact.id,
        versionId: revised.version.id,
        layoutMode: artifactLayout(revised),
        continuityReference: artifactContinuityReference(revised) || artifactContinuityReference(expanded),
        slots: artifactSlots(revised).map(slot => slot.id || slot.label),
      },
    ],
    offlineDataDir: client.dir || null,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(usage());
    return;
  }
  const summary = await runEval(args);
  console.log(JSON.stringify(summary, null, 2));
}

if (require.main === module) {
  main().catch(err => {
    console.error(err.stack || err.message || String(err));
    process.exitCode = 1;
  });
}

module.exports = {
  runEval,
  styleTokensForSlot,
  tokenOverlap,
};
