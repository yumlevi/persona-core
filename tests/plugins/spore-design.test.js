'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const zlib = require('node:zlib');
const { DatabaseSync } = require('node:sqlite');

const { GraphContext } = require('../../src/graph/context');
const { GraphRegistry } = require('../../src/graph/multi');
const { PluginManager } = require('../../src/plugins');
const { AgentLoop } = require('../../src/agent/loop');
const { GraphMaintenanceCoordinator } = require('../../src/workers/graph-maintenance');
const graphEvents = require('../../src/graph/events');
const registerSporeDesign = require('../../plugins/spore-design');

function logger() {
  return {
    debug() {},
    info() {},
    warn() {},
    error() {},
  };
}

function jsonReq(body) {
  const req = Readable.from([JSON.stringify(body || {})]);
  req.method = 'POST';
  req.headers = { 'content-type': 'application/json' };
  return req;
}

function multipartReq(parts) {
  const boundary = `----spore-design-test-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const chunks = [];
  for (const part of parts) {
    chunks.push(Buffer.from(`--${boundary}\r\n`));
    if (part.filename) {
      chunks.push(Buffer.from(`Content-Disposition: form-data; name="${part.name || 'files'}"; filename="${part.filename}"\r\n`));
      chunks.push(Buffer.from(`Content-Type: ${part.contentType || 'application/octet-stream'}\r\n\r\n`));
      chunks.push(Buffer.isBuffer(part.data) ? part.data : Buffer.from(String(part.data || '')));
      chunks.push(Buffer.from('\r\n'));
    } else {
      chunks.push(Buffer.from(`Content-Disposition: form-data; name="${part.name}"\r\n\r\n${part.value || ''}\r\n`));
    }
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  const req = Readable.from([Buffer.concat(chunks)]);
  req.method = 'POST';
  req.headers = { 'content-type': `multipart/form-data; boundary=${boundary}` };
  return req;
}

test('spore-design salvages valid slot payloads without hard code budgets', () => {
  const {
    escapeInvalidJsonStringBackslashes,
    inferEnumeratedStateSpecs,
    collectSlotPayloadCandidatesFromRaw,
    normalizeBatchSlotPayloadsDetailed,
  } = registerSporeDesign._internals;

  const repaired = escapeInvalidJsonStringBackslashes('{"html":"<svg><path d=\\"M0 0\\"/><text>bad\\#escape</text></svg>"}');
  assert.deepEqual(JSON.parse(repaired), {
    html: '<svg><path d="M0 0"/><text>bad\\#escape</text></svg>',
  });

  const inferred = inferEnumeratedStateSpecs({
    layoutMode: 'states',
    request: 'Make it reviewable as a set of operational situations: normal fleet health, an active incident, safety review work, and resolution reporting. Use the brand.',
  });
  assert.deepEqual(inferred.map(slot => slot.id), ['S1', 'S2', 'S3', 'S4']);
  assert.match(inferred[1].direction, /active incident/i);

  const raw = [
    '{"slots":[',
    '{"slotId":"S1","title":"Recovered","html":"<section class=\\"s1\\">ok</section>","sourceAssetIds":[]},',
    '{"slotId":"S2","title":"Also recovered","html":"<section class=\\"s2\\">ok</section>","sourceAssetIds":[]},',
    '{"slotId":"S3","title":"truncated","html":"<section',
  ].join('');
  const candidates = collectSlotPayloadCandidatesFromRaw(raw);
  assert.deepEqual(candidates.map(slot => slot.slotId), ['S1', 'S2']);

  const normalized = normalizeBatchSlotPayloadsDetailed({ slots: candidates }, [
    { id: 'S1', title: 'One' },
    { id: 'S2', title: 'Two' },
    { id: 'S3', title: 'Three' },
  ], {}, { parseError: 'unterminated JSON' });
  assert.deepEqual(normalized.slots.map(slot => slot.id), ['S1', 'S2']);
  assert.deepEqual(normalized.failedSlots.map(slot => slot.slotId), ['S3']);
  assert.match(normalized.failedSlots[0].error, /unterminated JSON/);

  const large = normalizeBatchSlotPayloadsDetailed({
    slots: [{
      slotId: 'S4',
      title: 'Large but valid',
      html: `<section>${'x'.repeat(9000)}</section>`,
      css: '.large{display:grid}',
    }],
  }, [{ id: 'S4', title: 'Four' }], {});
  assert.equal(large.slots[0].id, 'S4');
  assert.match(large.slots[0].html, /x{20}/);
});

test('spore-design can target one selected object inside full-view artboard html', () => {
  const { replaceSelectedObjectHtml } = registerSporeDesign._internals;
  const base = [
    '<style data-spore-grapes-edit-css="A3">#logo{width:320px;height:320px}</style>',
    '<body><main data-spore-edit-surface="A3"><section><img id="logo" class="a3-vmark" src="/files/logo.svg" alt="Logo"/></section><p>Keep this copy</p></main></body>',
  ].join('\n');
  const replacement = '<svg id="logo" class="a3-vmark" viewBox="0 0 100 100" role="img" aria-label="Animated logo"><circle class="logo-dot" cx="50" cy="50" r="12"/></svg>';
  const result = replaceSelectedObjectHtml(base, {
    objectId: 'logo',
    tagName: 'img',
    html: '<img id="logo" class="a3-vmark" src="/files/logo.svg" alt="Logo"/>',
  }, replacement);
  assert.equal(result.ok, true);
  assert.match(result.html, /class="logo-dot"/);
  assert.doesNotMatch(result.html, /src="\/files\/logo\.svg"/);
  assert.match(result.html, /Keep this copy/);
});

test('spore-design live draft counts reflect the merged canvas', () => {
  const { liveDraftSlotCompletionCounts } = registerSporeDesign._internals;
  const counts = liveDraftSlotCompletionCounts([
    { id: 'S1', title: 'Normal state', html: '<section>ready</section>' },
    { id: 'S2', title: 'Incident state', html: '<section>ready</section>' },
    { id: 'S3', title: 'S3 failed', html: '<div data-live-draft="failed">failed</div>' },
    { id: 'S4', title: 'Queued state', summary: 'This slot will fill when the worker returns.', html: '<div data-live-draft="pending">drafting</div>' },
  ], { completed: 1, failed: 0 });
  assert.deepEqual(counts, { completed: 2, failed: 1, pending: 1 });
});

test('spore-design Grapes board preview scales tall artboards inside the visible stage', () => {
  const css = registerSporeDesign._internals.grapesBoardRuntimeCss({ theme: 'light' });
  const js = registerSporeDesign._internals.grapesBoardRuntimeJs();
  const preview = registerSporeDesign._internals.buildArtifactPreview({
    projectJson: {
      spore: {
        board: { title: 'Styled Board', layoutMode: 'single' },
        artboards: [{
          id: 'A1',
          title: 'Styled A1',
          width: 608,
          height: 1080,
          html: '<section class="styled-a1">Styled full view</section>',
          css: 'body{background:#131511;color:#f5f0e8}.styled-a1{color:#c8762c;background:#131511}',
          js: 'window.__styledA1 = true;',
        }],
      },
    },
    metadata: { engine: 'grapesjs', layoutMode: 'single' },
  }, 'Styled Board');
  assert.match(css, /\.spore-artboard-stage\{position:relative;display:block/);
  assert.match(css, /\.spore-artboard-fit\{position:absolute;left:18px;top:18px/);
  assert.match(css, /\.spore-artboard-editor-host\{[^}]*overflow:auto/);
  assert.match(css, /\.spore-artboard-editor-host \.gjs-cv-canvas\{[^}]*overflow:auto!important/);
  assert.match(css, /body\.spore-artboard-modal-open\{overflow:hidden\}/);
  assert.match(js, /getComputedStyle\(stage\)/);
  assert.match(js, /fit\.style\.left=left\.toFixed/);
  assert.match(js, /fit\.style\.top=top\.toFixed/);
  assert.match(js, /styles\.map\(styleInner\)/);
  assert.match(js, /spore-fullview-artboard-css/);
  assert.match(js, /style:source\.css\|\|''/);
  assert.doesNotMatch(js, /html,body\{[^}]*background:transparent!important/);
  assert.match(js, /body\.style\.overflow='auto'/);
  assert.match(js, /surface\.style\.overflow='auto'/);
  assert.match(js, /background:inherit/);
  assert.match(js, /document\.body\.classList\.add\('spore-artboard-modal-open'\)/);
  assert.match(preview, /data-spore-artboard-css="A1"/);
  assert.match(preview, /body\{background:#131511;color:#f5f0e8\}\.styled-a1\{color:#c8762c;background:#131511\}/);
  assert.match(preview, /type="application\/spore-design-artboard-js"/);
});

test('spore-design parses stringified repair slot ids', () => {
  const { repairSlotIdsFromInput } = registerSporeDesign._internals;
  assert.deepEqual(repairSlotIdsFromInput({ affectedSlotIds: '["A4"]' }), ['A4']);
  assert.deepEqual(repairSlotIdsFromInput({ repairSlotIds: 'S2, S3' }), ['S2', 'S3']);
  assert.deepEqual(repairSlotIdsFromInput({ affectedSlots: [{ id: 'B1' }, { slotId: 'B2' }] }), ['B1', 'B2']);
});

function hasCommand(cmd) {
  try {
    childProcess.execFileSync(cmd, ['-v'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function resCapture() {
  return {
    status: null,
    headers: null,
    body: '',
    headersSent: false,
    writeHead(status, headers) {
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

function pngRgbaBuffer(width, height, pixels) {
  const raw = [];
  for (let y = 0; y < height; y += 1) {
    raw.push(0);
    for (let x = 0; x < width; x += 1) {
      const px = pixels[y * width + x] || [0, 0, 0, 255];
      raw.push(px[0], px[1], px[2], px[3]);
    }
  }
  const chunk = (type, data = Buffer.alloc(0)) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    return Buffer.concat([len, Buffer.from(type, 'ascii'), data, Buffer.alloc(4)]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(Buffer.from(raw))),
    chunk('IEND'),
  ]);
}

async function setup(extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spore-design-test-'));
  const config = {
    dataDir: dir,
    workspacePath: path.join(dir, 'workspace'),
    graphDbPath: path.join(dir, 'graph.db'),
    agentId: 'spore',
    displayName: 'Spore',
    imageVlmModel: 'test-image-vlm',
    videoVlmModel: 'test-video-vlm',
    audioVlmModel: 'test-audio-vlm',
    ...(extra.config || {}),
  };
  const registry = new GraphRegistry(dir, config, logger());
  registry.init();
  const manager = new PluginManager(config, logger());
  if (extra.fluxTool) {
    manager.plugins.set('flux', {
      manifest: { id: 'flux', version: '0.0.0-test', kind: 'tool' },
      path: dir,
      registerFn(api) {
        api.registerTool('generate_image', {
          namespaced: false,
          description: 'Test Flux image generation tool.',
          inputSchema: {
            type: 'object',
            properties: { prompt: { type: 'string' }, input_image: { type: 'string' } },
            required: ['prompt'],
          },
          execute: extra.fluxTool,
        });
      },
      instance: null,
    });
  }
  manager.plugins.set('spore-design', {
    manifest: { id: 'spore-design', version: '0.1.0', kind: 'app' },
    path: path.join(__dirname, '..', '..', 'plugins', 'spore-design'),
    registerFn: registerSporeDesign,
    instance: null,
  });
  const defaultExecuteTool = async (name, input) => ({
    kind: name === 'analyze_image' ? 'image' : 'media',
    model: 'test-image-vlm',
    path: input?.path || '',
    mediaType: 'image/png',
    analysis: 'Visual summary: uploaded reference shows a compact brand asset with #123456 blue, pale background space, clear geometry, and should be rendered from the exact uploaded asset URL when used as a logo or mark.',
    tokens_used: { input: 1, output: 2 },
  });
  await manager.initAll({
    config,
    log: logger(),
    graph: { _graphRegistry: registry },
    tools: { _graphRegistry: registry, executeTool: defaultExecuteTool, ...(extra.tools || {}) },
    ...(extra.appContext || {}),
  });
  return { dir, config, registry, manager };
}

test('spore-design initializes shared design kb, app link, and scoped tools', async () => {
  const { registry, manager } = await setup();
  const api = manager.plugins.get('spore-design').instance;

  assert.equal(registry.get('spore-design-kb')?.role, 'design_kb');
  assert.equal(manager.getAppLinks().some(link => link.path === '/design' && link.pluginId === 'spore-design'), true);

  const hiddenTools = manager.getToolDefinitions({ platform: 'web' }).map(t => t.name);
  assert.equal(hiddenTools.includes('patch_design_board'), false);

  const designTools = manager.getToolDefinitions({
    platform: 'web',
    memoryEnvelope: { mode: 'design-project-session' },
  }).map(t => t.name);
  assert.equal(designTools.includes('inspect_design_asset'), true);
  assert.equal(designTools.includes('inspect_design_toolkit'), true);
  assert.equal(designTools.includes('import_saved_page_to_board'), true);
  assert.equal(designTools.includes('index_design_code_assets'), true);
  assert.equal(designTools.includes('design_code_overview'), true);
  assert.equal(designTools.includes('search_design_symbols'), true);
  assert.equal(designTools.includes('get_design_code_snippet'), true);
  assert.equal(designTools.includes('draft_design_board'), true);
  assert.equal(designTools.includes('patch_design_board'), true);
  assert.equal(designTools.includes('patch_design_object'), true);
  assert.equal(designTools.includes('record_design_learning'), true);
  assert.equal(designTools.includes('accept_design_artifact'), true);
  assert.equal(designTools.includes('request_design_brief'), true);
  assert.equal(designTools.includes('generate_design_image'), true);
  assert.equal(designTools.includes('trace_design_image'), true);
  assert.equal(designTools.includes('remove_design_background'), true);
  assert.equal(designTools.includes('verify_design_board'), true);
  assert.equal(registerSporeDesign._internals.DESIGN_CHAT_TOOLS.includes('analyze_image'), false);
  assert.equal(registerSporeDesign._internals.DESIGN_CHAT_TOOLS.includes('analyze_media'), false);

  const prompt = registerSporeDesign._internals.designPromptSection(api, {
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: 'design-project-test' },
    designContext: { projectSlug: 'design-project-test', projectName: 'Test Design' },
  });
  assert.match(prompt, /Spore Design Workspace/i);
  assert.match(prompt, /Spore Design Knowledge Base/i);
  assert.match(prompt, /Operating Reference Nodes/i);
  assert.match(prompt, /Spore Design Grapes Board/i);
  assert.match(prompt, /Spore Design SVG Vector Craft/i);
  assert.match(prompt, /previewable HTML\/SVG\/CSS\/JS/i);
  assert.match(prompt, /current user turn is the active brief/i);
  assert.match(prompt, /selected\/current artifact/i);
  assert.match(prompt, /sourceArtboardId\/referenceArtboardId/i);
  assert.match(prompt, /do not say you need to read the artboard code first/i);
  assert.match(prompt, /graph_query/i);
  assert.match(prompt, /inspect_design_toolkit/i);
  assert.match(prompt, /request_design_brief/i);
  assert.match(prompt, /design conference badge options/i);
  assert.match(prompt, /reasonable assumptions/i);
  assert.match(prompt, /verify_design_board/i);
  assert.match(prompt, /record_design_learning/i);
  assert.doesNotMatch(prompt, /iOS login flow means phone app artboards/i);

  const refs = registerSporeDesign._internals.designReferenceBlueprints('kb');
  assert.equal(refs.some(ref => ref.id === 'ref-spore-design-slot-canvas'), true);
  assert.equal(refs.some(ref => ref.id === 'ref-spore-design-svg-vector'), true);
  assert.equal(refs.some(ref => ref.id === 'ref-spore-design-orchestration'), true);
  const refText = JSON.stringify(refs);
  assert.match(refText, /standardized GrapesJS-backed artboards/i);
  assert.match(refText, /numeric viewBox/i);
  assert.match(refText, /serial workers/i);
  assert.match(refText, /record_design_learning/i);
  assert.equal(manager.plugins.get('spore-design').instance.getReferenceNodes(), null);
  const generalDb = new DatabaseSync(registry.getDbPath(registry.getGeneralKnowledgeSlug()));
  const designKbDb = new DatabaseSync(registry.getDbPath('spore-design-kb'));
  try {
    assert.equal(generalDb.prepare("SELECT COUNT(*) AS c FROM nodes WHERE id LIKE 'ref-spore-design-%'").get().c, 0);
    assert.equal(designKbDb.prepare("SELECT COUNT(*) AS c FROM nodes WHERE id LIKE 'ref-spore-design-%'").get().c, refs.length);
    assert.equal(designKbDb.prepare("SELECT COUNT(*) AS c FROM nodes WHERE id IN ('ref-web-architecture', 'ref-tool-workflows', 'ref-api-keys')").get().c, 0);
    generalDb.prepare(`
      INSERT OR IGNORE INTO nodes (id, label, type, description, importance, extracted_with)
      VALUES ('ref-spore-design-stale-global', 'Stale Design Ref', 'reference', 'old global copy', 7, 'spore-design')
    `).run();
  } finally {
    generalDb.close();
    designKbDb.close();
  }
  assert.equal(registerSporeDesign._internals.pruneGeneralDesignReferenceNodes(manager.plugins.get('spore-design').instance), 1);
  const prunedGeneralDb = new DatabaseSync(registry.getDbPath(registry.getGeneralKnowledgeSlug()));
  try {
    assert.equal(prunedGeneralDb.prepare("SELECT COUNT(*) AS c FROM nodes WHERE id='ref-spore-design-stale-global'").get().c, 0);
  } finally {
    prunedGeneralDb.close();
  }

  const toolDescriptions = manager.getToolDefinitions({
    platform: 'web',
    memoryEnvelope: { mode: 'design-project-session' },
  }).reduce((acc, def) => ({ ...acc, [def.name]: def.description || '' }), {});
  assert.match(toolDescriptions.patch_design_board, /storage\/mutation tool, not an instruction generator/i);
  assert.match(toolDescriptions.patch_design_board, /draft_design_board/i);
  assert.match(toolDescriptions.patch_design_board, /artboards/i);
  assert.match(toolDescriptions.patch_design_board, /verify_design_board/i);
  assert.match(toolDescriptions.request_design_brief, /brief-intake/i);
  assert.match(toolDescriptions.request_design_brief, /Do not use this for concrete exploratory option requests/i);
  assert.match(toolDescriptions.record_design_learning, /durable design lesson/i);
  assert.match(toolDescriptions.inspect_design_toolkit, /inline SVG\/vector craft/i);
  assert.match(toolDescriptions.inspect_design_toolkit, /GSAP|Chart\.js|SortableJS/i);
  assert.match(toolDescriptions.import_saved_page_to_board, /faithful 1:1 starting point/i);
  assert.match(toolDescriptions.import_saved_page_to_board, /GrapesJS-backed editable board/i);
  assert.match(toolDescriptions.patch_design_board, /numeric viewBox/i);
  assert.match(toolDescriptions.patch_design_board, /valid url\(#id\)\/href references/i);
  assert.match(toolDescriptions.patch_design_object, /selected object/i);
  assert.match(toolDescriptions.patch_design_object, /must not draft, replace, or requeue the whole board/i);
  assert.match(toolDescriptions.draft_design_board, /execution mode/i);
  assert.match(toolDescriptions.draft_design_board, /parallel workers/i);
  assert.match(toolDescriptions.draft_design_board, /serial worker/i);
  assert.match(toolDescriptions.draft_design_board, /hybrid worker/i);
  assert.match(toolDescriptions.draft_design_board, /must not mutate artifacts/i);
  assert.match(toolDescriptions.draft_design_board, /sourceArtboardId\/referenceArtboardId/i);
  assert.match(toolDescriptions.draft_design_board, /Do not restart unaffected artboards/i);
  assert.match(toolDescriptions.draft_design_board, /one live board version/i);
  assert.match(toolDescriptions.generate_design_image, /permanent Spore Design project asset/i);
  assert.match(toolDescriptions.remove_design_background, /transparent PNG/i);
  assert.match(toolDescriptions.remove_design_background, /BRIA\/RMBG/i);
  assert.match(toolDescriptions.trace_design_image, /AutoTrace/i);
  assert.match(toolDescriptions.export_design_project, /downloadable ZIP implementation handoff/i);
  assert.match(toolDescriptions.export_design_project, /README\.md/i);
  assert.match(toolDescriptions.verify_design_board, /deterministic renderability checks/i);
  assert.match(toolDescriptions.verify_design_board, /does not call the image VLM/i);
  assert.match(toolDescriptions.verify_design_board, /previous and current artifact versions/i);
  assert.match(toolDescriptions.verify_design_board, /never create a new artifact for a verification repair/i);
  assert.match(toolDescriptions.verify_design_board, /verify again/i);
  assert.match(toolDescriptions.verify_design_board, /technical checks only/i);
  assert.doesNotMatch(registerSporeDesign._internals.verifyDesignArtifact.toString(), /executeTool\(['"]analyze_image['"]/);
  assert.equal(registerSporeDesign._internals.designChatForcedToolName(
    'make a brand kit for Vibe Coalition using A2 as logo',
    { artifactId: 'artifact-test' },
  ), null);
  assert.equal(registerSporeDesign._internals.designChatForcedToolName(
    'design an export flow for the app',
    { artifactId: 'artifact-test' },
  ), null);
  assert.equal(registerSporeDesign._internals.designChatForcedToolName(
    'Analyze the newly uploaded materials, extract the useful design brief and brand/design-system cues.',
    { artifactId: 'artifact-test' },
  ), null);
  assert.equal(registerSporeDesign._internals.designChatForcedToolName(
    'export the design handoff as a zip',
    { artifactId: 'artifact-test' },
  ), 'export_design_project');
  assert.equal(registerSporeDesign._internals.selectedObjectMutationIntent('what is this'), false);
  assert.equal(registerSporeDesign._internals.selectedObjectMutationIntent('are they supposed to be animated?'), false);
  assert.equal(registerSporeDesign._internals.selectedObjectMutationIntent('is the logo animation working?'), false);
  assert.equal(registerSporeDesign._internals.selectedObjectMutationIntent('can you make it animated'), true);
  assert.equal(registerSporeDesign._internals.isBlockingRenderDiagnostic({
    type: 'error',
    text: 'Error: <svg> attribute viewBox: Expected number, "0 0 NaN 240"',
  }), false);
  assert.equal(registerSporeDesign._internals.isBlockingRenderDiagnostic({
    type: 'error',
    text: 'ReferenceError: drawChart is not defined',
  }), true);
  assert.equal(registerSporeDesign._internals.isBlockingRenderDiagnostic({
    type: 'pageerror',
    text: 'Unexpected token',
  }), true);
});

test('spore-design graph roles are managed maintenance scopes', () => {
  const coordinator = new GraphMaintenanceCoordinator({}, logger(), null, {}, {
    getActiveSlug() { return 'default'; },
  });

  const projectPolicy = coordinator.policyFor({ slug: 'design-project-test', role: 'design-project' });
  assert.equal(projectPolicy.maintainer, 'scoped');
  assert.equal(projectPolicy.janitor, 'scoped');
  assert.equal(projectPolicy.distill, false);

  const kbPolicy = coordinator.policyFor({ slug: 'spore-design-kb', role: 'design_kb' });
  assert.equal(kbPolicy.maintainer, 'scoped');
  assert.equal(kbPolicy.janitor, 'scoped');
  assert.equal(kbPolicy.distill, false);
});

test('spore-design prompt modes isolate design from generic core runtime context', async () => {
  const { manager, config } = await setup();
  const graphDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spore-design-prompt-'));
  const promptRegistry = new GraphRegistry(graphDir, config, logger());
  const promptGraphPath = promptRegistry.init();
  const graph = new GraphContext({ ...config, graphDbPath: promptGraphPath }, logger());
  assert.equal(graph.init(), true);
  graph._pluginManager = manager;

  const designOpts = {
    promptMode: 'design',
    platform: 'web',
    allowedTools: registerSporeDesign._internals.DESIGN_CHAT_TOOLS,
    memoryEnvelope: {
      mode: 'design-project-session',
      designProjectSlug: 'design-project-test',
      designKbSlug: 'spore-design-kb',
      primarySlug: 'design-project-test',
      readScopes: [
        { slug: 'design-project-test', label: 'Test Design', role: 'project' },
        { slug: 'spore-design-kb', label: 'Spore Design KB', role: 'design_kb' },
      ],
      writeScopes: { defaultSlug: 'design-project-test' },
    },
    designContext: { projectSlug: 'design-project-test', projectName: 'Test Design' },
    messageContent: 'Create four logo options from the uploaded brand.',
  };

  try {
    const orchestratorPrompt = graph.buildSystemPrompt(designOpts);
    assert.match(orchestratorPrompt, /Spore Design Workspace/);
    assert.match(orchestratorPrompt, /Current Memory Scope/);
    assert.match(orchestratorPrompt, /Spore Design Knowledge Base/);
    assert.match(orchestratorPrompt, /Operating Reference Nodes/);
    assert.match(orchestratorPrompt, /record_design_learning/);
    assert.doesNotMatch(orchestratorPrompt, /Available Tools/);
    assert.doesNotMatch(orchestratorPrompt, /Tool Selection Rules/);
    assert.doesNotMatch(orchestratorPrompt, /Platform & Messaging/);
    assert.doesNotMatch(orchestratorPrompt, /Web Control Panel/);
    assert.doesNotMatch(orchestratorPrompt, /message_send/);
    assert.doesNotMatch(orchestratorPrompt, /Pre-installed environment/);
    assert.doesNotMatch(orchestratorPrompt, /via the exec tool/);

    const workerPrompt = graph.buildSystemPrompt({
      ...designOpts,
      promptMode: 'design_worker',
      allowedTools: ['graph_query', 'inspect_design_asset', 'inspect_design_toolkit'],
      designContext: {
        ...designOpts.designContext,
        workerRole: 'artboard-drafter',
        assignedArtboardId: 'A1',
      },
    });
    assert.match(workerPrompt, /Spore Design Artboard Worker/);
    assert.match(workerPrompt, /Current Memory Scope/);
    assert.match(workerPrompt, /Return only valid JSON/);
    assert.match(workerPrompt, /Operating Reference Nodes/);
    assert.doesNotMatch(workerPrompt, /Spore Design Workspace/);
    assert.doesNotMatch(workerPrompt, /Before final delivery/);
    assert.doesNotMatch(workerPrompt, /message_send/);
    assert.doesNotMatch(workerPrompt, /Web Control Panel/);
    assert.doesNotMatch(workerPrompt, /Pre-installed environment/);

    const skipHooks = manager.getLifecycleHooks('shouldSkipRecall');
    assert.equal(skipHooks.some(hook => hook({
      opts: {
        ...designOpts,
        designContext: { ...designOpts.designContext, workerRole: 'slot-drafter' },
      },
    })), false);
  } finally {
    graph.close();
  }
});

test('spore-design creates project graphs and promotes accepted artifact patterns', async () => {
  const { registry, manager, config } = await setup();

  const createRoute = manager.resolveWebRoute('POST', '/api/plugins/spore-design/projects');
  assert.ok(createRoute);
  const createRes = resCapture();
  await createRoute.handler(jsonReq({
    name: 'Product Dashboard',
    brief: 'Design a dense but calm operations dashboard.',
    aspirations: 'Use existing Spore Petri direction.',
  }), createRes, {
    urlPath: '/api/plugins/spore-design/projects',
    user: 'tester',
    auth: { role: 'creator' },
  });
  assert.equal(createRes.status, 200);
  const created = JSON.parse(createRes.body);
  const slug = created.project.slug;
  assert.equal(registry.get(slug)?.role, 'design-project');
  const designDb = new DatabaseSync(registry.getDbPath(slug));
  try {
    const projectRow = designDb.prepare('SELECT name, brief FROM design_project_meta WHERE slug = ?').get(slug);
    assert.equal(projectRow.name, 'Product Dashboard');
    assert.equal(projectRow.brief, 'Design a dense but calm operations dashboard.');
    assert.equal(designDb.prepare("SELECT COUNT(*) AS c FROM nodes WHERE id = 'ref-spore-design-project-memory'").get().c, 1);
    assert.equal(designDb.prepare("SELECT COUNT(*) AS c FROM nodes WHERE id IN ('ref-web-architecture', 'ref-tool-workflows', 'ref-api-keys')").get().c, 0);
  } finally {
    designDb.close();
  }

  const artifactRoute = manager.resolveWebRoute('POST', `/api/plugins/spore-design/projects/${slug}/artifacts`);
  const artifactRes = resCapture();
  await artifactRoute.handler(jsonReq({
    title: 'Dashboard Shell',
    summary: 'Accepted shell candidate',
    html: '<main><h1>Dashboard</h1></main>',
    css: 'main{padding:24px}',
  }), artifactRes, {
    urlPath: `/api/plugins/spore-design/projects/${slug}/artifacts`,
    user: 'tester',
    auth: { role: 'creator' },
  });
  assert.equal(artifactRes.status, 200);
  const artifactPayload = JSON.parse(artifactRes.body);

  const acceptRoute = manager.resolveWebRoute(
    'POST',
    `/api/plugins/spore-design/projects/${slug}/artifacts/${artifactPayload.artifact.id}/versions/${artifactPayload.version.id}/accept`,
  );
  const acceptRes = resCapture();
  await acceptRoute.handler(jsonReq({ notes: 'Clear hierarchy and implementation-ready structure.' }), acceptRes, {
    urlPath: `/api/plugins/spore-design/projects/${slug}/artifacts/${artifactPayload.artifact.id}/versions/${artifactPayload.version.id}/accept`,
    user: 'tester',
    auth: { role: 'creator' },
  });
  assert.equal(acceptRes.status, 200);
  const accepted = JSON.parse(acceptRes.body);
  assert.ok(accepted.promotedPatternId);

  const acceptedDb = new DatabaseSync(registry.getDbPath(slug));
  try {
    const row = acceptedDb.prepare('SELECT status, accepted_version_id FROM design_artifacts WHERE id = ?').get(artifactPayload.artifact.id);
    assert.equal(row.status, 'accepted');
    assert.equal(row.accepted_version_id, artifactPayload.version.id);
  } finally {
    acceptedDb.close();
  }
});

test('spore-design exposes project asset analyzer paths and normalizes analyze tool inputs', async () => {
  const { manager, registry, config } = await setup();

  const createRoute = manager.resolveWebRoute('POST', '/api/plugins/spore-design/projects');
  const createRes = resCapture();
  await createRoute.handler(jsonReq({ name: 'Asset Project', brief: 'Analyze uploaded references.' }), createRes, {
    urlPath: '/api/plugins/spore-design/projects',
    user: 'tester',
    auth: { role: 'creator' },
  });
  const slug = JSON.parse(createRes.body).project.slug;

  const assetRoute = manager.resolveWebRoute('POST', `/api/plugins/spore-design/projects/${slug}/assets`);
  const assetRes = resCapture();
  await assetRoute.handler(jsonReq({
    files: [{
      name: 'spore.png',
      mimeType: 'image/png',
      data: Buffer.from('not-a-real-png-but-path-resolution-is-enough').toString('base64'),
      notes: 'reference logo',
    }],
  }), assetRes, {
    urlPath: `/api/plugins/spore-design/projects/${slug}/assets`,
    user: 'tester',
    auth: { role: 'creator' },
  });
  assert.equal(assetRes.status, 200);
  const asset = JSON.parse(assetRes.body).assets[0];
  const expectedPath = path.join(config.workspacePath, 'design', 'projects', slug, asset.path);

  const designDb = new DatabaseSync(registry.getDbPath(slug));
  try {
    const attrs = designDb.prepare(`
      SELECT attributes.content AS content
      FROM attributes
      JOIN aspects ON aspects.id = attributes.aspect_id
      WHERE aspects.node_id = ? AND aspects.name = 'metadata'
      ORDER BY attributes.id ASC
    `).all(asset.id).map(row => row.content);
    assert.equal(attrs.includes(`Analyzer path: ${expectedPath}`), true);
    assert.equal(attrs.includes(`/files/design/projects/${slug}/${asset.path}`), false);
    assert.equal(attrs.includes(`Preview URL: /files/design/projects/${slug}/${asset.path}`), true);
  } finally {
    designDb.close();
  }

  const loop = Object.create(AgentLoop.prototype);
  loop.config = config;

  const relative = loop._normalizeToolInputForExecution('analyze_image', { path: asset.path }, {
    designContext: { projectSlug: slug },
  });
  assert.equal(relative.changed, true);
  assert.equal(relative.input.path, expectedPath);

  const oldWorkspaceGuess = loop._normalizeToolInputForExecution('analyze_media', { path: `/workspace/assets/${path.basename(asset.path)}` }, {
    designContext: { projectSlug: slug },
  });
  assert.equal(oldWorkspaceGuess.input.path, expectedPath);

  const omitted = loop._normalizeToolInputForExecution('analyze_image', {}, {
    designContext: { projectSlug: slug },
  });
  assert.equal(omitted.input.path, expectedPath);
});

test('spore-design indexes uploaded source assets for design code recall', async () => {
  const { manager, registry } = await setup();
  const api = manager.plugins.get('spore-design').instance;

  const createRoute = manager.resolveWebRoute('POST', '/api/plugins/spore-design/projects');
  const createRes = resCapture();
  await createRoute.handler(jsonReq({ name: 'Code Index Project', brief: 'Redesign an uploaded app without losing its structure.' }), createRes, {
    urlPath: '/api/plugins/spore-design/projects',
    user: 'tester',
    auth: { role: 'creator' },
  });
  const slug = JSON.parse(createRes.body).project.slug;

  const source = [
    "import React from 'react';",
    "import { formatCurrency } from './money';",
    '',
    'export function AppShell({ user }) {',
    "  return <main className=\"app-shell\"><PrimaryButton label=\"Start\" /><DashboardTotal value={42} /></main>;",
    '}',
    '',
    'export const PrimaryButton = ({ label }) => <button className="primary-action">{label}</button>;',
    '',
    'function DashboardTotal({ value }) {',
    '  return <section id="dashboard-total">{formatCurrency(value)}</section>;',
    '}',
  ].join('\n');

  const assetRoute = manager.resolveWebRoute('POST', `/api/plugins/spore-design/projects/${slug}/assets`);
  const assetRes = resCapture();
  await assetRoute.handler(jsonReq({
    files: [{
      name: 'App.tsx',
      mimeType: 'text/typescript',
      data: Buffer.from(source).toString('base64'),
    }],
  }), assetRes, {
    urlPath: `/api/plugins/spore-design/projects/${slug}/assets`,
    user: 'tester',
    auth: { role: 'creator' },
  });
  assert.equal(assetRes.status, 200);
  const asset = JSON.parse(assetRes.body).assets[0];
  assert.equal(asset.analysisStatus, 'nonvisual_ready');
  assert.equal(asset.metadata.codeIndex.language, 'tsx');

  const ctx = {
    platform: 'web',
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: slug },
    designContext: { projectSlug: slug },
  };
  const overview = await manager.executePluginTool('design_code_overview', { projectSlug: slug }, ctx);
  assert.equal(overview.indexed, true);
  assert.equal(overview.stats.files, 1);
  assert.equal(overview.components.some(item => item.name === 'AppShell'), true);

  const symbols = await manager.executePluginTool('search_design_symbols', { projectSlug: slug, name: 'PrimaryButton' }, ctx);
  assert.equal(symbols.count, 1);
  assert.equal(symbols.symbols[0].kind, 'component');

  const snippet = await manager.executePluginTool('get_design_code_snippet', {
    projectSlug: slug,
    qname: symbols.symbols[0].qname,
    maxLines: 8,
  }, ctx);
  assert.match(snippet.text, /PrimaryButton/);
  assert.match(snippet.text, /primary-action/);

  const designDb = new DatabaseSync(registry.getDbPath(slug));
  try {
    const fileCount = designDb.prepare('SELECT COUNT(*) AS count FROM design_code_index_files').get().count;
    const symbolCount = designDb.prepare('SELECT COUNT(*) AS count FROM design_code_index_symbols').get().count;
    assert.equal(fileCount, 1);
    assert.ok(symbolCount >= 3);
    const indexNode = designDb.prepare("SELECT id, type, label FROM nodes WHERE type = 'design_code_index'").get();
    assert.equal(indexNode.type, 'design_code_index');
    assert.match(indexNode.label, /Code Asset Index/);
    const fileNode = designDb.prepare("SELECT type, label FROM nodes WHERE type = 'design_code_file'").get();
    assert.equal(fileNode.type, 'design_code_file');
    assert.match(fileNode.label, /App\.tsx/);
    const assetMetadataAttrs = designDb.prepare(`
      SELECT attributes.content AS content
      FROM attributes
      JOIN aspects ON aspects.id = attributes.aspect_id
      WHERE aspects.node_id = ? AND aspects.name = 'metadata'
      ORDER BY attributes.id ASC
    `).all(asset.id).map(row => row.content);
    assert.equal(assetMetadataAttrs.some(line => /Code index language: tsx/.test(line)), true);
    const fileSymbolAttrs = designDb.prepare(`
      SELECT attributes.content AS content
      FROM attributes
      JOIN aspects ON aspects.id = attributes.aspect_id
      JOIN nodes ON nodes.id = aspects.node_id
      WHERE nodes.type = 'design_code_file' AND aspects.name = 'symbols'
      ORDER BY attributes.id ASC
    `).all().map(row => row.content);
    assert.equal(fileSymbolAttrs.some(line => /PrimaryButton/.test(line)), true);
  } finally {
    designDb.close();
  }

  const prompt = registerSporeDesign._internals.designPromptSection(api, {
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: slug },
    designContext: { projectSlug: slug },
  });
  assert.match(prompt, /Uploaded code index:/);
  assert.match(prompt, /design_code_overview/);
  assert.match(prompt, /get_design_code_snippet/);
});

test('spore-design indexes browser saved-page downloads and returns bounded selector snippets', async () => {
  const { manager, registry } = await setup();
  const api = manager.plugins.get('spore-design').instance;

  const createRoute = manager.resolveWebRoute('POST', '/api/plugins/spore-design/projects');
  const createRes = resCapture();
  await createRoute.handler(jsonReq({ name: 'Saved UI Code Index', brief: 'Faithfully recreate an uploaded saved app UI.' }), createRes, {
    urlPath: '/api/plugins/spore-design/projects',
    user: 'tester',
    auth: { role: 'creator' },
  });
  const slug = JSON.parse(createRes.body).project.slug;

  const savedHtml = '<!doctype html><html><head><title>Spore Core</title><link rel="stylesheet" href="./Spore_Core_files/layout.css"><script src="./Spore_Core_files/app.js"></script></head><body class="chat-is-floating"><div id="app"><div id="desktop-dock"><div id="desktop-dock-row"><button class="desktop-dock-btn dock-active" id="dock-chat">Chat</button></div></div><main id="canvas" class="view-graph"><svg id="graph-svg"></svg><div id="event-log"></div></main><aside id="chat-panel" class="chat-floating window-open"><div id="chat-header">Chat</div><div id="chat-messages"></div></aside><aside id="right-panel"><div id="panel-body"></div></aside><section id="settings-pane"></section><section id="code-viewer"></section></div></body></html>';
  const layoutCss = ':root{--bg:#161813;--surface:#22251d;--accent:#b7ef79;--radius-window:18px}body{margin:0;background:var(--bg);font-family:Space Grotesk,Inter,sans-serif}#app{width:100vw;height:100vh;display:grid;grid-template-columns:76px minmax(0,1fr) 360px;overflow:hidden}#desktop-dock{position:fixed;left:14px;top:80px;bottom:80px;width:52px;border-radius:24px;background:rgba(35,38,30,.74)}#desktop-dock-row{display:flex;flex-direction:column;gap:8px}.desktop-dock-btn{width:42px;height:42px;border-radius:16px;background:#2d3226;color:#f7f4e8}#canvas{grid-column:1 / -1;background:radial-gradient(circle at 50% 40%,rgba(183,239,121,.14),transparent 42%),#12140f}#chat-panel{position:fixed;right:410px;top:128px;width:380px;height:760px;border-radius:20px;background:rgba(30,33,26,.84);backdrop-filter:blur(18px)}#right-panel{position:fixed;right:20px;top:96px;width:360px;bottom:88px;border-radius:20px;background:#20231c}#event-log{position:fixed;left:96px;bottom:22px;border-radius:999px;background:#22251d;color:#b7ef79}#settings-pane{position:fixed;left:220px;top:80px;width:760px;height:720px;border-radius:24px;background:#242820}#code-viewer{position:fixed;left:260px;bottom:90px;width:520px;height:320px;background:#1b1f18;border-radius:18px}';
  const script = 'function bootSporeCore(){const dock=document.getElementById("desktop-dock");const canvas=document.getElementById("canvas");const chat=document.getElementById("chat-panel");const right=document.getElementById("right-panel");return {dock,canvas,chat,right};} window.bootSporeCore=bootSporeCore;';

  const uploadRoute = manager.resolveWebRoute('POST', `/api/plugins/spore-design/projects/${slug}/assets/upload`);
  const uploadRes = resCapture();
  await uploadRoute.handler(multipartReq([
    { name: 'waitForIngestion', value: 'true' },
    { name: 'files', filename: 'Spore_Core.html', contentType: 'text/html', data: savedHtml },
    { name: 'files', filename: 'Spore_Core_files/layout.css', contentType: 'text/css', data: layoutCss },
    { name: 'files', filename: 'Spore_Core_files/app.js.download', contentType: 'application/octet-stream', data: script },
  ]), uploadRes, {
    urlPath: `/api/plugins/spore-design/projects/${slug}/assets/upload`,
    user: 'tester',
    auth: { role: 'creator' },
  });
  assert.equal(uploadRes.status, 200);
  const payload = JSON.parse(uploadRes.body);
  const page = payload.assets.find(asset => asset.name === 'Spore_Core.html');
  const downloadedJs = payload.assets.find(asset => asset.name === 'app.js.download');
  assert.ok(page);
  assert.ok(downloadedJs);
  assert.equal(downloadedJs.kind, 'code');

  const ctx = {
    platform: 'web',
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: slug },
    designContext: { projectSlug: slug },
  };
  const indexed = await manager.executePluginTool('index_design_code_assets', {
    projectSlug: slug,
  }, ctx);
  assert.equal(indexed.ok, true);
  assert.equal(indexed.indexed >= 2, true);

  const selectors = await manager.executePluginTool('search_design_symbols', {
    projectSlug: slug,
    name: '#app|#canvas|#chat-panel|#right-panel|#desktop-dock|#event-log',
    limit: 20,
  }, ctx);
  assert.ok(selectors.count >= 5, `expected selector hits, got ${selectors.count}`);
  assert.equal(selectors.symbols.some(symbol => symbol.name === '#chat-panel'), true);

  const jsSearch = await manager.executePluginTool('search_design_symbols', {
    projectSlug: slug,
    query: 'bootSporeCore',
    limit: 10,
  }, ctx);
  assert.equal(jsSearch.symbols.some(symbol => symbol.name === 'bootSporeCore'), true);

  const cssSnippet = await manager.executePluginTool('get_design_code_snippet', {
    projectSlug: slug,
    file: 'Spore_Core_files/layout.css',
    maxLines: 4,
    maxChars: 1200,
    maxLineChars: 320,
  }, ctx);
  assert.equal(cssSnippet.charsReturned <= 1200, true);
  assert.equal(cssSnippet.lineTruncated, true);
  assert.match(cssSnippet.text, /line truncated/);

  const detailed = await manager.executePluginTool('inspect_design_asset', {
    projectSlug: slug,
    assetId: page.id,
    detail: 'page_content',
    maxChars: 16000,
  }, ctx);
  const detailedChars = JSON.stringify(detailed).length;
  assert.equal(detailedChars <= 24000, true, `page_content response should stay bounded, got ${detailedChars} chars`);
  assert.match(detailed.pageContent.recreationTarget.keySelectors.join(' '), /#desktop-dock/);
  assert.match(detailed.pageContent.recreationTarget.keySelectors.join(' '), /#chat-panel/);
  assert.match(JSON.stringify(detailed.pageContent.recreationTarget.cssRuleSnippets), /#right-panel/);
  assert.match(registerSporeDesign._internals.savedPageReferenceContextText(manager.plugins.get('spore-design').instance, slug, page, 9000), /Required faithful recreation anchors/);
  assert.equal(registerSporeDesign._internals.designTurnRetryToolName(api, slug, 'Recreate the uploaded saved page as an editable 1:1 UI board.', {
    text: 'I can do that.',
    toolUsage: {},
  }, new Set()), 'import_saved_page_to_board');
  assert.equal(registerSporeDesign._internals.directSavedPageImportIntent('Recreate the uploaded saved page as an editable 1:1 UI board.'), true);

  const imported = await manager.executePluginTool('import_saved_page_to_board', {
    projectSlug: slug,
    title: 'Imported Spore Core UI',
    maxElements: 320,
  }, ctx);
  if (imported.error) {
    assert.match(imported.error, /Chromium executable not found/);
  } else {
    assert.equal(imported.artifact.layoutMode, 'single');
    assert.equal(imported.import.assetId, page.id);
    assert.equal(imported.import.width, 1440);
    assert.equal(imported.import.height, 1000);
    assert.equal(imported.import.elementCount > 8, true);
    assert.match(imported.previewUrl, /\/api\/design\/projects\//);

    const importDb = new DatabaseSync(registry.getDbPath(slug));
    try {
      const row = importDb.prepare('SELECT project_json, metadata_json FROM design_artifact_versions WHERE artifact_id = ? AND id = ?').get(imported.artifact.id, imported.version.id);
      assert.ok(row);
      const projectJson = JSON.parse(row.project_json);
      const artboard = projectJson.spore.artboards[0];
      const importedHtml = artboard.objects[0].html;
      assert.match(importedHtml, /data-spore-saved-page-import="true"/);
      assert.match(importedHtml, /data-source-selector="#desktop-dock"/);
      assert.match(importedHtml, /data-source-selector="#chat-panel"/);
      assert.match(importedHtml, /data-source-selector="#right-panel"/);
      assert.match(importedHtml, /position:absolute/);
      assert.doesNotMatch(importedHtml, /<script\b/i);
      const metadata = JSON.parse(row.metadata_json);
      assert.equal(metadata.importedSavedPageAssetId, page.id);
      assert.deepEqual(metadata.referenceAssetIds, [page.id]);
    } finally {
      importDb.close();
    }
  }

  const hiddenDiagnostics = registerSporeDesign._internals.savedPageSurfaceVisibilityDiagnostics(api, slug, {
    project: { brief: 'Faithfully recreate the uploaded saved app UI.' },
    assets: payload.assets,
  }, {
    engine: 'grapesjs',
    artboards: [{
      id: 'A1',
      title: 'Hidden panels',
      objects: [{
        html: '<section id="app"><style>#right-panel{display:none}#settings-pane{visibility:hidden}#code-viewer{opacity:0}</style><div id="desktop-dock"></div><main id="canvas"><svg id="graph-svg"></svg></main><aside id="chat-panel"></aside><aside id="right-panel"></aside><div id="event-log"></div><section id="settings-pane"></section><section id="code-viewer"></section><div id="view-mode-bar"></div></section>',
      }],
    }],
  }, {
    request: 'Recreate the uploaded Spore Core app UI as a faithful static design board.',
    referenceAssetIds: [page.id],
  });
  assert.equal(hiddenDiagnostics.length, 1);
  assert.match(hiddenDiagnostics[0].errors.join('\n'), /#right-panel .*hidden/);
  assert.match(hiddenDiagnostics[0].errors.join('\n'), /#settings-pane .*hidden/);
  assert.match(hiddenDiagnostics[0].errors.join('\n'), /#code-viewer .*hidden/);
});

test('spore-design multipart uploads auto-extract zip archives with metadata', { skip: !hasCommand('zip') || !hasCommand('unzip') }, async () => {
  const { manager, registry, config } = await setup();

  const createRoute = manager.resolveWebRoute('POST', '/api/plugins/spore-design/projects');
  const createRes = resCapture();
  await createRoute.handler(jsonReq({ name: 'Zip Upload Project', brief: 'Ingest brand source archive.' }), createRes, {
    urlPath: '/api/plugins/spore-design/projects',
    user: 'tester',
    auth: { role: 'creator' },
  });
  const slug = JSON.parse(createRes.body).project.slug;

  const zipSrc = fs.mkdtempSync(path.join(os.tmpdir(), 'spore-design-zip-src-'));
  fs.mkdirSync(path.join(zipSrc, 'brand'), { recursive: true });
  fs.writeFileSync(path.join(zipSrc, 'brand', 'logo.svg'), '<svg viewBox="0 0 10 10"><path fill="#123456" d="M0 0h10v10H0z"/></svg>');
  fs.writeFileSync(path.join(zipSrc, 'brand', 'colors.json'), JSON.stringify({ accent: '#123456' }));
  fs.mkdirSync(path.join(zipSrc, '__MACOSX'), { recursive: true });
  fs.writeFileSync(path.join(zipSrc, '__MACOSX', '.DS_Store'), 'skip');
  const zipPath = path.join(os.tmpdir(), `spore-design-${Date.now()}.zip`);
  childProcess.execFileSync('zip', ['-qr', zipPath, '.'], { cwd: zipSrc });
  const zipBuffer = fs.readFileSync(zipPath);

  const uploadRoute = manager.resolveWebRoute('POST', `/api/plugins/spore-design/projects/${slug}/assets/upload`);
  const uploadRes = resCapture();
  await uploadRoute.handler(multipartReq([
    { name: 'notes', value: 'Brand source archive' },
    { name: 'extractArchives', value: 'true' },
    { name: 'files', filename: 'brand-kit.zip', contentType: 'application/zip', data: zipBuffer },
  ]), uploadRes, {
    urlPath: `/api/plugins/spore-design/projects/${slug}/assets/upload`,
    user: 'tester',
    auth: { role: 'creator' },
  });

  assert.equal(uploadRes.status, 200);
  const payload = JSON.parse(uploadRes.body);
  assert.equal(payload.ok, true);
  assert.equal(payload.batches.length, 1);
  assert.equal(payload.batches[0].extractedCount, 2);
  assert.equal(payload.batches[0].skippedCount, 1);
  assert.equal(payload.assets.some(asset => asset.kind === 'archive' && asset.name === 'brand-kit.zip'), true);
  assert.equal(payload.assets.some(asset => asset.name === 'logo.svg' && asset.metadata.extracted === true), true);
  assert.equal(payload.ingestionQueue.queued, 1);
  assert.equal(payload.readiness.counts.pending, 1);

  const designDb = new DatabaseSync(registry.getDbPath(slug));
  try {
    const rows = designDb.prepare('SELECT id, name, kind, path, analysis_status, metadata_json FROM design_assets ORDER BY created_at ASC').all();
    const archive = rows.find(row => row.kind === 'archive');
    const logo = rows.find(row => row.name === 'logo.svg');
    assert.ok(archive);
    assert.ok(logo);
    assert.equal(JSON.parse(archive.metadata_json).extracted, true);
    const logoMeta = JSON.parse(logo.metadata_json);
    assert.equal(logoMeta.extracted, true);
    assert.equal(logoMeta.sourceArchiveAssetId, archive.id);
    assert.equal(logoMeta.archivePath, 'brand/logo.svg');
    assert.equal(['visual_pending', 'visual_ready'].includes(logoMeta.ingestion.status), true);
    assert.equal(['visual_pending', 'visual_ready'].includes(logo.analysis_status), true);
    assert.equal(fs.existsSync(path.join(config.workspacePath, 'design', 'projects', slug, logo.path)), true);
  } finally {
    designDb.close();
  }
});

test('spore-design visual asset uploads run VLM ingestion before chat', async () => {
  const calls = [];
  const { manager, registry } = await setup({
    tools: {
      async executeTool(name, input) {
        calls.push({ name, input });
        return {
          kind: 'image',
          model: 'vision-test',
          path: input.path,
          analysis: 'Visual summary: a square brand tile with #123456 blue, sharp symbol geometry, and exact-logo usage guidance.',
          tokens_used: { input: 11, output: 22 },
        };
      },
    },
  });

  const createRoute = manager.resolveWebRoute('POST', '/api/plugins/spore-design/projects');
  const createRes = resCapture();
  await createRoute.handler(jsonReq({ name: 'Visual Ingest Project', brief: 'Ingest visual brand refs.' }), createRes, {
    urlPath: '/api/plugins/spore-design/projects',
    user: 'tester',
    auth: { role: 'creator' },
  });
  const slug = JSON.parse(createRes.body).project.slug;

  const assetRoute = manager.resolveWebRoute('POST', `/api/plugins/spore-design/projects/${slug}/assets`);
  const assetRes = resCapture();
  await assetRoute.handler(jsonReq({
    files: [{
      name: 'brand-tile.png',
      mimeType: 'image/png',
      data: pngRgbaBuffer(1, 1, [[18, 52, 86, 255]]).toString('base64'),
    }],
  }), assetRes, {
    urlPath: `/api/plugins/spore-design/projects/${slug}/assets`,
    user: 'tester',
    auth: { role: 'creator' },
  });

  assert.equal(assetRes.status, 200);
  const payload = JSON.parse(assetRes.body);
  const asset = payload.assets[0];
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'analyze_image');
  assert.match(calls[0].input.prompt, /design-planning summary/i);
  assert.equal(asset.analysisStatus, 'visual_ready');
  assert.equal(asset.metadata.ingestion.status, 'visual_ready');
  assert.match(asset.metadata.ingestion.visualSummary, /#123456/);
  assert.equal(payload.readiness.canChat, true);

  const inspected = await manager.executePluginTool('inspect_design_asset', {
    assetId: asset.id,
  }, {
    platform: 'web',
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: slug },
    designContext: { projectSlug: slug },
  });
  assert.match(inspected.visualSummary.analysis, /square brand tile/);

  const designDb = new DatabaseSync(registry.getDbPath(slug));
  try {
    const assetRow = designDb.prepare('SELECT analysis_status FROM design_assets WHERE id = ?').get(asset.id);
    assert.equal(assetRow.analysis_status, 'visual_ready');
    const row = designDb.prepare('SELECT status, analysis, metadata_json FROM design_asset_analysis WHERE asset_id = ? AND tool = ?').get(asset.id, 'ingest_visual_summary');
    assert.equal(row.status, 'visual_ready');
    assert.match(row.analysis, /exact-logo usage guidance/);
    assert.match(row.metadata_json, /vision-test/);
  } finally {
    designDb.close();
  }
});

test('spore-design visual ingestion preview uses data URLs and marks stale generated previews', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spore-design-preview-'));
  const svgPath = path.join(dir, 'transparent-mark.svg');
  fs.writeFileSync(svgPath, '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="4" fill="#0e0e0e"/></svg>');

  const html = registerSporeDesign._internals.visualPreviewHtml(svgPath, { name: 'transparent-mark.svg' }, { kind: 'SVG' });
  assert.match(html, /data:image\/svg\+xml;base64,/);
  assert.doesNotMatch(html, /file:\/\//);
  assert.match(html, /paper/);
  assert.match(html, /dark/);
  assert.match(html, /lime/);
  assert.match(html, /alpha/);

  assert.equal(registerSporeDesign._internals.needsVisualIngestionRefresh({
    metadata: {
      ingestion: {
        status: 'visual_ready',
        requiredVision: true,
        analysisPathGenerated: true,
        rendererVersion: 1,
      },
    },
  }), true);
  assert.equal(registerSporeDesign._internals.needsVisualIngestionRefresh({
    metadata: {
      ingestion: {
        status: 'visual_ready',
        requiredVision: true,
        analysisPathGenerated: true,
        rendererVersion: registerSporeDesign._internals.DESIGN_INGESTION_RENDERER_VERSION,
      },
    },
  }), false);
});

test('spore-design visual ingestion falls back to local facts when VLM returns blank text', async () => {
  const calls = [];
  const { manager } = await setup({
    tools: {
      async executeTool(name, input) {
        calls.push({ name, input });
        return {
          kind: 'image',
          model: 'vision-test',
          path: input.path,
          mediaType: 'image/png',
          analysis: '',
          tokens_used: { input: 7, output: 0 },
        };
      },
    },
  });

  const createRoute = manager.resolveWebRoute('POST', '/api/plugins/spore-design/projects');
  const createRes = resCapture();
  await createRoute.handler(jsonReq({ name: 'Blank Vision Project', brief: 'Ingest transparent marks.' }), createRes, {
    urlPath: '/api/plugins/spore-design/projects',
    user: 'tester',
    auth: { role: 'creator' },
  });
  const slug = JSON.parse(createRes.body).project.slug;

  const assetRoute = manager.resolveWebRoute('POST', `/api/plugins/spore-design/projects/${slug}/assets`);
  const assetRes = resCapture();
  await assetRoute.handler(jsonReq({
    files: [{
      name: 'bfl-symbol-white.png',
      mimeType: 'image/png',
      data: pngRgbaBuffer(2, 2, [
        [255, 255, 255, 0], [255, 255, 255, 255],
        [255, 255, 255, 255], [255, 255, 255, 0],
      ]).toString('base64'),
    }],
  }), assetRes, {
    urlPath: `/api/plugins/spore-design/projects/${slug}/assets`,
    user: 'tester',
    auth: { role: 'creator' },
  });

  assert.equal(assetRes.status, 200);
  const payload = JSON.parse(assetRes.body);
  const asset = payload.assets[0];
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'analyze_image');
  assert.equal(asset.analysisStatus, 'visual_ready');
  assert.equal(asset.metadata.ingestion.status, 'visual_ready');
  assert.equal(asset.metadata.ingestion.fallback, 'local_visual_facts');
  assert.match(asset.metadata.ingestion.visualSummary, /returned no usable text/i);
  assert.match(asset.metadata.ingestion.visualSummary, /exact brand\/logo asset/i);
  assert.equal(payload.readiness.canChat, true);
});

test('spore-design visual ingestion treats analyzer errors as local-facts fallback', async () => {
  const { manager } = await setup({
    tools: {
      async executeTool() {
        return { error: 'vision provider failed' };
      },
    },
  });

  const createRoute = manager.resolveWebRoute('POST', '/api/plugins/spore-design/projects');
  const createRes = resCapture();
  await createRoute.handler(jsonReq({ name: 'Vision Error Project', brief: 'Do not block on analyzer errors.' }), createRes, {
    urlPath: '/api/plugins/spore-design/projects',
    user: 'tester',
    auth: { role: 'creator' },
  });
  const slug = JSON.parse(createRes.body).project.slug;

  const assetRoute = manager.resolveWebRoute('POST', `/api/plugins/spore-design/projects/${slug}/assets`);
  const assetRes = resCapture();
  await assetRoute.handler(jsonReq({
    files: [{
      name: 'brand-mark.png',
      mimeType: 'image/png',
      data: pngRgbaBuffer(1, 1, [[18, 52, 86, 255]]).toString('base64'),
    }],
  }), assetRes, {
    urlPath: `/api/plugins/spore-design/projects/${slug}/assets`,
    user: 'tester',
    auth: { role: 'creator' },
  });

  assert.equal(assetRes.status, 200);
  const payload = JSON.parse(assetRes.body);
  const asset = payload.assets[0];
  assert.equal(asset.analysisStatus, 'visual_ready');
  assert.equal(asset.metadata.ingestion.status, 'visual_ready');
  assert.equal(asset.metadata.ingestion.fallback, 'local_visual_facts');
  assert.match(asset.metadata.ingestion.warning, /vision provider failed/);
  assert.equal(payload.readiness.canChat, true);
});

test('spore-design nonvisual uploads are marked usable without image analysis', async () => {
  let calls = 0;
  const { manager } = await setup({
    tools: {
      async executeTool() {
        calls += 1;
        return { analysis: 'should not run' };
      },
    },
  });

  const createRoute = manager.resolveWebRoute('POST', '/api/plugins/spore-design/projects');
  const createRes = resCapture();
  await createRoute.handler(jsonReq({ name: 'Code Ingest Project', brief: 'Ingest source material.' }), createRes, {
    urlPath: '/api/plugins/spore-design/projects',
    user: 'tester',
    auth: { role: 'creator' },
  });
  const slug = JSON.parse(createRes.body).project.slug;

  const assetRoute = manager.resolveWebRoute('POST', `/api/plugins/spore-design/projects/${slug}/assets`);
  const assetRes = resCapture();
  await assetRoute.handler(jsonReq({
    files: [{
      name: 'tokens.css',
      mimeType: 'text/css',
      data: Buffer.from(':root{--brand:#123456}').toString('base64'),
    }],
  }), assetRes, {
    urlPath: `/api/plugins/spore-design/projects/${slug}/assets`,
    user: 'tester',
    auth: { role: 'creator' },
  });

  const payload = JSON.parse(assetRes.body);
  assert.equal(calls, 0);
  assert.equal(payload.assets[0].analysisStatus, 'nonvisual_ready');
  assert.equal(payload.assets[0].metadata.ingestion.requiredVision, false);
  assert.equal(payload.readiness.canChat, true);
});

test('spore-design ingests saved HTML pages as page design references', async () => {
  const calls = [];
  const { manager, registry } = await setup({
    tools: {
      async executeTool(name, input) {
        calls.push({ name, input });
        return {
          kind: 'image',
          model: 'vision-test',
          path: input.path,
          mediaType: 'image/png',
          analysis: 'Visual reconstruction blueprint: viewport shows a pale saved-page UI with one rounded hero panel, a left copy column, a right utility area, a pill Start trial CTA, #123456 brand color, #654321 support color, Inter/Space Grotesk type cues, grid spacing, and faithful recreation should preserve the observed hero layout before inventing new panels.',
          tokens_used: { input: 11, output: 44 },
        };
      },
    },
  });

  const createRoute = manager.resolveWebRoute('POST', '/api/plugins/spore-design/projects');
  const createRes = resCapture();
  await createRoute.handler(jsonReq({ name: 'Saved Page Project', brief: 'Extract the existing page design.' }), createRes, {
    urlPath: '/api/plugins/spore-design/projects',
    user: 'tester',
    auth: { role: 'creator' },
  });
  const slug = JSON.parse(createRes.body).project.slug;

  const savedPage = `<!doctype html>
    <html>
      <head>
        <title>Vibeco Launch Console</title>
        <link rel="stylesheet" href="current_files/brand.css">
        <style>
          :root{--brand:#123456;--paper:#f7f1e0;--radius:22px}
          body{margin:0;background:var(--paper);color:#10251c;font-family:Inter, Arial, sans-serif}
          .hero{display:grid;grid-template-columns:1fr auto;gap:32px;padding:72px;border-radius:var(--radius)}
          .cta{background:#123456;color:#f7f1e0;border-radius:999px}
        </style>
      </head>
      <body>
        <main class="hero">
          <section>
            <h1>Vibeco Launch Console</h1>
            <h2>Realtime creative command center</h2>
            <button class="cta">Start trial</button>
          </section>
        </main>
      </body>
    </html>`;
  const linkedCss = '.metrics{display:flex;color:#654321;font-family:"Space Grotesk", Arial, sans-serif}';

  const assetRoute = manager.resolveWebRoute('POST', `/api/plugins/spore-design/projects/${slug}/assets/upload`);
  const assetRes = resCapture();
  await assetRoute.handler(multipartReq([
    { name: 'waitForIngestion', value: 'true' },
    { name: 'files', filename: 'site/current.html', contentType: 'text/html', data: savedPage },
    { name: 'files', filename: 'site/current_files/brand.css', contentType: 'text/css', data: linkedCss },
  ]), assetRes, {
    urlPath: `/api/plugins/spore-design/projects/${slug}/assets/upload`,
    user: 'tester',
    auth: { role: 'creator' },
  });

  assert.equal(assetRes.status, 200);
  const payload = JSON.parse(assetRes.body);
  const asset = payload.assets.find(item => item.name === 'current.html');
  const cssAsset = payload.assets.find(item => item.name === 'brand.css');
  assert.ok(asset);
  assert.ok(cssAsset);
  assert.equal(asset.kind, 'page');
  assert.match(asset.path, /site\/current\.html$/);
  assert.match(cssAsset.path, /site\/current_files\/brand\.css$/);
  assert.equal(asset.metadata.ingestion.requiredVision, true);
  assert.equal(asset.metadata.ingestion.status, 'visual_ready');
  assert.match(asset.metadata.ingestion.pageSummary, /Vibeco Launch Console/);
  assert.match(asset.metadata.ingestion.pageSummary, /#123456/);
  assert.match(asset.metadata.ingestion.pageSummary, /#654321/);
  assert.match(asset.metadata.ingestion.pageBlueprint, /reconstruction/i);
  if (calls.length) {
    assert.match(calls[0].input.prompt, /reconstruction-grade UI blueprint/);
    assert.match(calls[0].input.prompt, /#654321/);
  }
  assert.equal(asset.metadata.ingestion.pageReference.title, 'Vibeco Launch Console');
  assert.match(asset.metadata.ingestion.pageReference.visualBlueprint, /faithful|recreate|reconstruction/i);
  assert.equal(asset.metadata.ingestion.pageReference.colors.includes('#123456'), true);
  assert.equal(asset.metadata.ingestion.pageReference.colors.includes('#654321'), true);
  assert.equal(asset.metadata.ingestion.pageReference.linkedResources.some(resource => resource.path.endsWith('site/current_files/brand.css') && resource.exists), true);
  assert.equal(payload.readiness.canChat, true);

  const inspected = await manager.executePluginTool('inspect_design_asset', {
    assetId: asset.id,
  }, {
    platform: 'web',
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: slug },
    designContext: { projectSlug: slug },
  });
  assert.equal(inspected.pageReference.title, 'Vibeco Launch Console');
  assert.match(inspected.pageReference.textSample, /Realtime creative command center/);

  const detailed = await manager.executePluginTool('inspect_design_asset', {
    assetId: asset.id,
    detail: 'page_content',
    maxChars: 12000,
  }, {
    platform: 'web',
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: slug },
    designContext: { projectSlug: slug },
  });
  assert.match(detailed.pageContent.visualBlueprint, /reconstruction/i);
  assert.match(detailed.pageContent.domOutline, /<main \.hero>/);
  assert.match(detailed.pageContent.cssSources.map(src => src.preview).join('\n'), /--brand/);
  assert.match(detailed.pageContent.guidance.join(' '), /faithful UI recreation/);
  assert.equal(detailed.content, null);
  assert.equal(detailed.budget.derivedFrom, 'routed_model_limits');
  assert.equal(JSON.stringify(detailed).length < 30000, true);
  assert.equal(registerSporeDesign._internals.sourceAssetIsReferenceOnly(asset), true);
  assert.equal(registerSporeDesign._internals.sourceAssetRequiresRenderedUrl(asset), false);

  const designDb = new DatabaseSync(registry.getDbPath(slug));
  try {
    const pageNode = designDb.prepare('SELECT type, label FROM nodes WHERE id = ?').get(`page-reference-${asset.id}`);
    assert.equal(pageNode.type, 'design_page_reference');
    assert.match(pageNode.label, /Vibeco Launch Console/);
    const analysis = designDb.prepare('SELECT status, analysis FROM design_asset_analysis WHERE asset_id = ? AND tool = ?').get(asset.id, 'extract_page_reference');
    assert.equal(analysis.status, 'analyzed');
    assert.match(analysis.analysis, /Saved page design reference/);
    const system = designDb.prepare("SELECT tokens_json, rules_json FROM design_system WHERE id = 'current'").get();
    assert.match(system.tokens_json, /page_reference_summary/);
    assert.match(system.rules_json, /saved page/i);
  } finally {
    designDb.close();
  }
});

test('spore-design resolves saved-page resources when uploaded paths are sanitized differently than HTML refs', async () => {
  const { manager, registry } = await setup();

  const createRoute = manager.resolveWebRoute('POST', '/api/plugins/spore-design/projects');
  const createRes = resCapture();
  await createRoute.handler(jsonReq({ name: 'Sanitized Saved Page', brief: 'Use the uploaded saved page as the source of truth.' }), createRes, {
    urlPath: '/api/plugins/spore-design/projects',
    user: 'tester',
    auth: { role: 'creator' },
  });
  const slug = JSON.parse(createRes.body).project.slug;

  const savedPage = `<!doctype html>
    <html>
      <head>
        <title>Saved Page App</title>
        <link rel="stylesheet" href="./Saved Page · App_files/base.css">
      </head>
      <body><main class="shell"><h1>Saved Page App</h1><button>Continue</button></main></body>
    </html>`;
  const linkedCss = ':root{--spore-accent:#c8762c}.shell{display:grid;grid-template-columns:220px 1fr;color:#f1ead9;background:#171614;font-family:"Space Grotesk",Inter,sans-serif}';

  const assetRoute = manager.resolveWebRoute('POST', `/api/plugins/spore-design/projects/${slug}/assets/upload`);
  const assetRes = resCapture();
  await assetRoute.handler(multipartReq([
    { name: 'waitForIngestion', value: 'true' },
    { name: 'files', filename: 'Saved_Page_U00b7_App.html', contentType: 'text/html', data: savedPage },
    { name: 'files', filename: 'Saved_Page_U00b7_App_files/base.css', contentType: 'text/css', data: linkedCss },
  ]), assetRes, {
    urlPath: `/api/plugins/spore-design/projects/${slug}/assets/upload`,
    user: 'tester',
    auth: { role: 'creator' },
  });

  assert.equal(assetRes.status, 200);
  const payload = JSON.parse(assetRes.body);
  const page = payload.assets.find(item => item.name === 'Saved_Page_U00b7_App.html');
  assert.ok(page);
  assert.equal(page.metadata.ingestion.pageReference.linkedResources.some(resource => resource.kind === 'stylesheet' && resource.exists), true);

  const detailed = await manager.executePluginTool('inspect_design_asset', {
    assetId: page.id,
    detail: 'page_content',
    maxChars: 16000,
  }, {
    platform: 'web',
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: slug },
    designContext: { projectSlug: slug },
  });
  assert.match(detailed.pageContent.cssSources.map(src => src.preview).join('\n'), /--spore-accent/);
  assert.match(detailed.pageContent.cssSources.map(src => src.preview).join('\n'), /Space Grotesk/);
  assert.equal(detailed.pageContent.linkedResources.some(resource => resource.kind === 'stylesheet' && resource.exists), true);
  assert.equal(JSON.stringify(detailed).length < 28000, true);

  const designDb = new DatabaseSync(registry.getDbPath(slug));
  try {
    const system = designDb.prepare("SELECT tokens_json FROM design_system WHERE id = 'current'").get();
    assert.match(system.tokens_json, /#c8762c/);
  } finally {
    designDb.close();
  }
});

test('spore-design blocks chat when vision ingestion is not configured', async () => {
  let submitted = false;
  const { manager } = await setup({
    config: { imageVlmModel: null },
    tools: {
      executeTool: null,
      _jobQueue: {
        async submitAgentTurn() {
          submitted = true;
          return { text: 'should not run' };
        },
      },
    },
  });

  const createRoute = manager.resolveWebRoute('POST', '/api/plugins/spore-design/projects');
  const createRes = resCapture();
  await createRoute.handler(jsonReq({ name: 'Blocked Project', brief: 'Needs visual ingestion.' }), createRes, {
    urlPath: '/api/plugins/spore-design/projects',
    user: 'tester',
    auth: { role: 'creator' },
  });
  const slug = JSON.parse(createRes.body).project.slug;

  const assetRoute = manager.resolveWebRoute('POST', `/api/plugins/spore-design/projects/${slug}/assets`);
  const assetRes = resCapture();
  await assetRoute.handler(jsonReq({
    files: [{
      name: 'logo.png',
      mimeType: 'image/png',
      data: pngRgbaBuffer(1, 1, [[18, 52, 86, 255]]).toString('base64'),
    }],
  }), assetRes, {
    urlPath: `/api/plugins/spore-design/projects/${slug}/assets`,
    user: 'tester',
    auth: { role: 'creator' },
  });
  const assetPayload = JSON.parse(assetRes.body);
  assert.equal(assetPayload.assets[0].analysisStatus, 'visual_blocked');
  assert.equal(assetPayload.readiness.canChat, false);

  const chatRoute = manager.resolveWebRoute('POST', `/api/plugins/spore-design/projects/${slug}/chat`);
  const chatRes = resCapture();
  await chatRoute.handler(jsonReq({ content: 'Design from this logo', stream: false }), chatRes, {
    urlPath: `/api/plugins/spore-design/projects/${slug}/chat`,
    user: 'tester',
    auth: { role: 'creator' },
  });
  assert.equal(chatRes.status, 409);
  assert.match(JSON.parse(chatRes.body).error, /Vision analysis|image VLM/i);
  assert.equal(submitted, false);
});

test('spore-design safely inspects uploaded image assets and records graph facts', async () => {
  const { manager, registry } = await setup();

  const createRoute = manager.resolveWebRoute('POST', '/api/plugins/spore-design/projects');
  const createRes = resCapture();
  await createRoute.handler(jsonReq({ name: 'Inspect Project', brief: 'Inspect references before designing.' }), createRes, {
    urlPath: '/api/plugins/spore-design/projects',
    user: 'tester',
    auth: { role: 'creator' },
  });
  const slug = JSON.parse(createRes.body).project.slug;

  const png = pngRgbaBuffer(2, 1, [
    [224, 32, 32, 255],
    [32, 96, 224, 128],
  ]);
  const assetRoute = manager.resolveWebRoute('POST', `/api/plugins/spore-design/projects/${slug}/assets`);
  const assetRes = resCapture();
  await assetRoute.handler(jsonReq({
    files: [{ name: 'palette.png', mimeType: 'image/png', data: png.toString('base64') }],
  }), assetRes, {
    urlPath: `/api/plugins/spore-design/projects/${slug}/assets`,
    user: 'tester',
    auth: { role: 'creator' },
  });
  const asset = JSON.parse(assetRes.body).assets[0];

  const result = await manager.executePluginTool('inspect_design_asset', {
    assetId: asset.id,
  }, {
    platform: 'web',
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: slug },
    designContext: { projectSlug: slug },
  });

  assert.equal(result.asset.id, asset.id);
  assert.equal(result.image.width, 2);
  assert.equal(result.image.height, 1);
  assert.equal(result.image.hasAlpha, true);
  assert.equal(result.image.dominantColors.some(c => c.hex === '#e02020'), true);

  const designDb = new DatabaseSync(registry.getDbPath(slug));
  try {
    const row = designDb.prepare('SELECT tool, status, analysis FROM design_asset_analysis WHERE asset_id = ? AND tool = ?').get(asset.id, 'inspect_design_asset');
    assert.equal(row.tool, 'inspect_design_asset');
    assert.equal(row.status, 'inspected');
    assert.match(row.analysis, /Dimensions: 2 x 1/);
    const attrs = designDb.prepare(`
      SELECT attributes.content AS content
      FROM attributes
      JOIN aspects ON aspects.id = attributes.aspect_id
      WHERE aspects.node_id = ? AND aspects.name = 'inspection'
    `).all(asset.id).map(r => r.content).join('\n');
    assert.match(attrs, /Dominant\/color hints:/);
  } finally {
    designDb.close();
  }
});

test('spore-design records successful asset analyzer output into project memory', async () => {
  const { manager, registry, config } = await setup();

  const createRoute = manager.resolveWebRoute('POST', '/api/plugins/spore-design/projects');
  const createRes = resCapture();
  await createRoute.handler(jsonReq({ name: 'Analysis Memory Project', brief: 'Remember brand analysis.' }), createRes, {
    urlPath: '/api/plugins/spore-design/projects',
    user: 'tester',
    auth: { role: 'creator' },
  });
  const slug = JSON.parse(createRes.body).project.slug;

  const assetRoute = manager.resolveWebRoute('POST', `/api/plugins/spore-design/projects/${slug}/assets`);
  const assetRes = resCapture();
  await assetRoute.handler(jsonReq({
    files: [{
      name: 'brand.png',
      mimeType: 'image/png',
      data: pngRgbaBuffer(1, 1, [[18, 52, 86, 255]]).toString('base64'),
    }],
  }), assetRes, {
    urlPath: `/api/plugins/spore-design/projects/${slug}/assets`,
    user: 'tester',
    auth: { role: 'creator' },
  });
  const asset = JSON.parse(assetRes.body).assets[0];
  const analyzerPath = path.join(config.workspacePath, 'design', 'projects', slug, asset.path);

  registerSporeDesign._internals.recordDesignToolOutcome({
    _appContext: manager._appContext,
    getHostConfig: () => config,
  }, {
    name: 'analyze_image',
    input: { path: analyzerPath },
    result: {
      kind: 'image',
      model: 'test-vlm',
      path: analyzerPath,
      requestedPath: analyzerPath,
      mediaType: 'image/png',
      analysis: 'The brand mark uses a calm #123456 blue, cream support space, and a precise compact symbol.',
      tokens_used: { input: 1, output: 2 },
    },
    ctx: {
      platform: 'web',
      memoryEnvelope: { mode: 'design-project-session', designProjectSlug: slug },
      designContext: { projectSlug: slug },
    },
  });

  const designDb = new DatabaseSync(registry.getDbPath(slug));
  try {
    const analysis = designDb.prepare('SELECT status, analysis FROM design_asset_analysis WHERE asset_id = ? AND tool = ?').get(asset.id, 'analyze_image');
    assert.equal(analysis.status, 'analyzed');
    assert.match(analysis.analysis, /#123456/);
    const system = designDb.prepare("SELECT tokens_json, rules_json FROM design_system WHERE id = 'current'").get();
    assert.match(system.tokens_json, /#123456/);
    assert.match(system.rules_json, /brand mark/i);
    const attrs = designDb.prepare(`
      SELECT attributes.content AS content
      FROM attributes
      JOIN aspects ON aspects.id = attributes.aspect_id
      WHERE aspects.node_id = ? AND aspects.name = 'analysis'
    `).all(asset.id).map(r => r.content).join('\n');
    assert.match(attrs, /test-vlm|analyze_image/);
    assert.match(attrs, /calm #123456 blue/);
  } finally {
    designDb.close();
  }
});

test('spore-design request_design_brief records open intake questions', async () => {
  const { manager, registry } = await setup();

  const createRoute = manager.resolveWebRoute('POST', '/api/plugins/spore-design/projects');
  const createRes = resCapture();
  await createRoute.handler(jsonReq({ name: 'Intake Project', brief: 'Need more direction.' }), createRes, {
    urlPath: '/api/plugins/spore-design/projects',
    user: 'tester',
    auth: { role: 'creator' },
  });
  const slug = JSON.parse(createRes.body).project.slug;

  const result = await manager.executePluginTool('request_design_brief', {
    reason: 'Visual direction is ambiguous.',
    questions: [
      { id: 'audience', label: 'Audience', question: 'Who is this design primarily for?' },
      { id: 'tone', label: 'Tone', question: 'Should the tone feel calm, bold, or technical?' },
    ],
  }, {
    platform: 'web',
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: slug },
    designContext: { projectSlug: slug },
  });

  assert.equal(result.briefIntake.questions.length, 2);
  const designDb = new DatabaseSync(registry.getDbPath(slug));
  try {
    const rows = designDb.prepare("SELECT title, summary, status FROM design_decisions WHERE status = 'open' ORDER BY created_at ASC").all();
    assert.equal(rows.length, 2);
    assert.match(rows[0].title, /Audience/);
    assert.match(rows[0].summary, /primarily for/);
  } finally {
    designDb.close();
  }
});

test('spore-design records durable learning into scoped design graphs', async () => {
  const { manager, registry } = await setup();

  const createRoute = manager.resolveWebRoute('POST', '/api/plugins/spore-design/projects');
  const createRes = resCapture();
  await createRoute.handler(jsonReq({ name: 'Learning Project', brief: 'Catch and remember design mistakes.' }), createRes, {
    urlPath: '/api/plugins/spore-design/projects',
    user: 'tester',
    auth: { role: 'creator' },
  });
  const project = JSON.parse(createRes.body).project;
  const api = manager.plugins.get('spore-design').instance;
  const envelope = registerSporeDesign._internals.designMemoryEnvelope(api, project);
  const projectScope = envelope.readScopes.find(scope => scope.slug === project.slug);
  const kbScope = envelope.readScopes.find(scope => scope.slug === 'spore-design-kb');
  assert.deepEqual(projectScope.operatingRefPrefixes, ['ref-spore-design-project-%']);
  assert.deepEqual(kbScope.operatingRefPrefixes, ['ref-spore-design-%']);
  assert.equal(projectScope.operatingRefMaxAttributes, 12);
  assert.equal(kbScope.operatingRefMaxAttributes, 12);

  const result = await manager.executePluginTool('record_design_learning', {
    title: 'Keep chosen states visually consistent',
    lesson: 'When expanding a selected option into states, preserve the chosen shell and only vary state content.',
    failure: 'Parallel workers drifted into unrelated layouts.',
    repair: 'Use a hybrid or serial expansion with a selected slot reference.',
    scope: 'shared',
    tags: ['continuity', 'workers'],
  }, {
    platform: 'web',
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: project.slug },
    designContext: { projectSlug: project.slug },
  });

  assert.equal(result.learning.scope, 'shared');
  assert.equal(result.learning.savedGraphs.includes(project.slug), true);
  assert.equal(result.learning.savedGraphs.includes('spore-design-kb'), true);

  const projectDb = new DatabaseSync(registry.getDbPath(project.slug));
  const kbDb = new DatabaseSync(registry.getDbPath('spore-design-kb'));
  try {
    const projectNode = projectDb.prepare('SELECT type, description FROM nodes WHERE id = ?').get(result.learning.id);
    assert.equal(projectNode.type, 'design_learning');
    assert.match(projectNode.description, /preserve the chosen shell/i);
    const kbNode = kbDb.prepare('SELECT type, description FROM nodes WHERE id = ?').get(result.learning.id);
    assert.equal(kbNode.type, 'design_learning');
    assert.match(kbNode.description, /preserve the chosen shell/i);
  } finally {
    projectDb.close();
    kbDb.close();
  }
});

test('spore-design drafts option slots with bounded worker agents', async () => {
  const calls = [];
  const statuses = [];
  const fakeAgent = {
    async processMessage(opts) {
      calls.push(opts);
      const batchSlotIds = Array.from(opts.content.matchAll(/^\d+\.\s+([A-Z]\d+):/gm), match => match[1]);
      if (batchSlotIds.length) {
        return {
          text: JSON.stringify({
            slots: batchSlotIds.map(slotId => ({
              slotId,
              title: `${slotId} cohesive section`,
              summary: `Cohesive section for ${slotId}.`,
              html: `<svg viewBox="0 0 200 160" role="img" aria-label="${slotId}"><rect width="200" height="160" fill="#123456"/><text x="20" y="84" fill="#f7f1e0">${slotId}</text></svg>`,
              sourceAssetIds: ['asset-test'],
              toolkitLibraries: [],
            })),
          }),
          usage: { input_tokens: 10, output_tokens: 20 },
        };
      }
      const slotId = /Assigned slot:\s*([A-Z]\d+)/.exec(opts.content)?.[1] || 'A1';
      opts.onStatus?.({ type: 'heartbeat', phase: 'thinking', elapsed: 4 });
      return {
        text: JSON.stringify({
          slotId,
          title: `${slotId} option`,
          summary: `Distinct direction for ${slotId}.`,
          html: `<svg viewBox="0 0 200 160" role="img" aria-label="${slotId}"><rect width="200" height="160" fill="#123456"/><text x="20" y="84" fill="#f7f1e0">${slotId}</text></svg>`,
          sourceAssetIds: ['asset-test'],
          toolkitLibraries: [],
        }),
        usage: { input_tokens: 10, output_tokens: 20 },
      };
    },
  };
  const { manager, registry } = await setup({ appContext: { agent: fakeAgent } });

  const createRoute = manager.resolveWebRoute('POST', '/api/plugins/spore-design/projects');
  const createRes = resCapture();
  await createRoute.handler(jsonReq({ name: 'Worker Slots Project', brief: 'Parallelize logo options.' }), createRes, {
    urlPath: '/api/plugins/spore-design/projects',
    user: 'tester',
    auth: { role: 'creator' },
  });
  const slug = JSON.parse(createRes.body).project.slug;

  const summarized = await manager.executePluginTool('draft_design_board', {
    _summary: '[6068 chars - see current turn for full input]',
  }, {
    platform: 'web',
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: slug },
    designContext: { projectSlug: slug },
  });
  assert.match(summarized.error, /summarized\/truncated tool input/i);

  const workerPrompt = registerSporeDesign._internals.designPromptSection(null, {
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: slug },
    designContext: { projectSlug: slug, projectName: 'Worker Slots Project', workerRole: 'slot-drafter' },
  });
  assert.match(workerPrompt, /bounded Spore Design worker/i);
  assert.match(workerPrompt, /Return only valid JSON/i);
  assert.doesNotMatch(workerPrompt, /Before final delivery/i);

  const result = await manager.executePluginTool('draft_design_board', {
    request: 'Create two distinct logo options.',
    sharedBrief: 'Use a precise blue and cream brand direction.',
    canvasTitle: 'Logo Options',
    layoutMode: 'options',
    slotAspectRatio: '1 / 1',
    maxConcurrency: 2,
    slots: [
      { id: 'A1', direction: 'Minimal symbol option.', requiredAssetIds: ['asset-test'] },
      { id: 'A2', direction: 'Typographic lockup option.', requiredAssetIds: ['asset-test'] },
    ],
  }, {
    platform: 'web',
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: slug },
    designContext: { projectSlug: slug },
    onStatus: event => statuses.push(event),
  });

  assert.equal(result.completed, 2);
  assert.equal(result.failed, 0);
  assert.equal(result.executionMode, 'parallel');
  assert.equal(!!result.liveArtifact?.artifactId, true);
  assert.equal(!!result.liveArtifact?.versionId, true);
  assert.equal(result.slots.length, 2);
  assert.equal(result.slots[0].id, 'A1');
  assert.equal(result.slots[1].id, 'A2');
  assert.equal(result.slots[0].html, undefined);
  assert.equal(result.slots[0].htmlChars > 0, true);
  assert.deepEqual(result.sourceAssetIds, []);
  assert.equal(calls.length, 2);
  assert.equal(calls.every(call => call.promptMode === 'design_worker'), true);
  assert.equal(calls.every(call => call.suppressLearning === true), true);
  assert.equal(calls.every(call => call.allowedTools.includes('graph_query')), true);
  assert.equal(calls.every(call => call.allowedTools.includes('inspect_design_asset')), true);
  assert.equal(calls.every(call => call.allowedTools.includes('inspect_design_toolkit')), true);
  assert.equal(calls.every(call => !call.allowedTools.includes('patch_design_board')), true);
  assert.equal(calls.every(call => call.designContext.workerRole === 'artboard-drafter'), true);
  assert.equal(calls.every(call => /Spore Design artboard worker graph recall/.test(call.messageContent)), true);
  assert.equal(calls.every(call => /Assigned artboard: A[12]/.test(call.messageContent)), true);
  assert.equal(calls.every(call => !/Hard contract/.test(call.messageContent)), true);
  assert.equal(calls.every(call => call.maxIterations === 30), true);
  assert.equal(calls.every(call => call.designContext.workerMaxToolCalls === 3), true);
  assert.equal(calls.every(call => call.queueJob?.signal), true);
  assert.equal(statuses.some(event => event.type === 'design_board_start' && event.workerMaxIterations === 30), true);
  assert.equal(statuses.some(event => event.type === 'design_live_board_created' && event.artifactId === result.liveArtifact.artifactId), true);
  assert.equal(statuses.filter(event => event.type === 'design_artboard_updated' && event.artifactId === result.liveArtifact.artifactId).length, 2);
  assert.equal(statuses.filter(event => event.type === 'design_artboard_worker_start').length, 2);
  assert.equal(statuses.filter(event => event.type === 'design_artboard_worker_progress').length, 2);
  assert.equal(statuses.filter(event => event.type === 'design_artboard_worker_done').length, 2);
  assert.equal(statuses.some(event => event.type === 'design_board_done' && event.completed === 2), true);
  const designDb = new DatabaseSync(registry.getDbPath(slug));
  try {
    const versions = designDb.prepare('SELECT html, metadata_json FROM design_artifact_versions WHERE artifact_id = ? ORDER BY created_at ASC').all(result.liveArtifact.artifactId);
    assert.equal(versions.length, 1);
    assert.doesNotMatch(versions[0].html, /drafting/i);
    assert.match(versions[0].html, /A1/);
    assert.match(versions[0].html, /A2/);
    const versionMetadata = JSON.parse(versions[0].metadata_json);
    assert.equal(versionMetadata.draftEphemeral, false);
    assert.equal(versionMetadata.draftStatus, 'complete');
    const metadata = JSON.parse(designDb.prepare('SELECT metadata_json FROM design_artifacts WHERE id = ?').get(result.liveArtifact.artifactId).metadata_json);
    assert.equal(metadata.draftStatus, 'complete');
    assert.equal(metadata.draftEphemeral, false);
    assert.equal(metadata.completedSlotCount, 2);
    assert.equal(metadata.failedSlotCount, 0);
  } finally {
    designDb.close();
  }
  assert.match(calls[0].content, /Minimal symbol option/);
  assert.doesNotMatch(calls[0].content, /Typographic lockup option/);

  calls.length = 0;
  const pricing = await manager.executePluginTool('draft_design_board', {
    request: 'Design a pricing and model-comparison experience with plan choice, model tiers, capability comparison, and usage estimation.',
    canvasTitle: 'Pricing Comparison',
    layoutMode: 'single',
    count: 3,
  }, {
    platform: 'web',
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: slug },
    designContext: { projectSlug: slug },
  });
  assert.equal(pricing.completed, 3);
  const pricingDb = new DatabaseSync(registry.getDbPath(slug));
  try {
    const row = pricingDb.prepare('SELECT layout_mode, metadata_json FROM design_artifacts WHERE id = ?').get(pricing.liveArtifact.artifactId);
    assert.equal(row.layout_mode, 'options');
    assert.equal(JSON.parse(row.metadata_json).layoutMode, 'options');
  } finally {
    pricingDb.close();
  }
});

test('spore-design failed targeted board drafts preserve the existing artboard content', async () => {
  const fakeAgent = {
    async processMessage() {
      return { text: '[type=checkbox]' };
    },
  };
  const { manager, registry } = await setup({ appContext: { agent: fakeAgent } });

  const createRoute = manager.resolveWebRoute('POST', '/api/plugins/spore-design/projects');
  const createRes = resCapture();
  await createRoute.handler(jsonReq({ name: 'Failed Repair Project', brief: 'Keep existing board content when repair fails.' }), createRes, {
    urlPath: '/api/plugins/spore-design/projects',
    user: 'tester',
    auth: { role: 'creator' },
  });
  const slug = JSON.parse(createRes.body).project.slug;
  const initial = await manager.executePluginTool('patch_design_board', {
    projectSlug: slug,
    title: 'Existing Board',
    layoutMode: 'single',
    artboards: [{
      id: 'A1',
      title: 'Existing A1',
      html: '<section class="keep-me"><style>.keep-me{width:100%;height:100%;display:grid;place-items:center;background:#101312;color:#f7f1e0}</style>Keep me</section>',
      aspectRatio: '4 / 3',
    }],
  }, {
    platform: 'web',
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: slug },
    designContext: { projectSlug: slug },
  });

  const result = await manager.executePluginTool('draft_design_board', {
    projectSlug: slug,
    artifactId: initial.artifact.id,
    request: 'Repair A1 only.',
    repairArtboards: [{ id: 'A1', direction: 'Fix the selected artboard.' }],
  }, {
    platform: 'web',
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: slug },
    designContext: {
      projectSlug: slug,
      currentArtifactId: initial.artifact.id,
      currentVersionId: initial.version.id,
    },
  });

  assert.equal(result.ok, false);
  assert.equal(result.failed, 1);
  const designDb = new DatabaseSync(registry.getDbPath(slug));
  try {
    const latest = designDb.prepare('SELECT html, metadata_json FROM design_artifact_versions WHERE artifact_id = ? ORDER BY created_at DESC LIMIT 1').get(initial.artifact.id);
    assert.match(latest.html, /Keep me/);
    assert.doesNotMatch(latest.html, /A1 failed/);
    assert.equal(JSON.parse(latest.metadata_json).draftStatus, 'failed');
  } finally {
    designDb.close();
  }
});

test('spore-design draft slots do not server-inject source assets workers omit', async () => {
  const calls = [];
  const fakeAgent = {
    async processMessage(opts) {
      calls.push(opts);
      const slotId = /Assigned slot:\s*([A-Z]\d+)/.exec(opts.content)?.[1] || 'A1';
      return {
        text: JSON.stringify({
          slotId,
          title: 'Brand campaign frame',
          summary: 'Worker redrew the mark but forgot the uploaded asset URL.',
          html: '<section style="width:100%;height:100%;display:grid;place-items:center;background:#111;color:#f8f4ea">BFL campaign</section>',
          sourceAssetIds: [],
          toolkitLibraries: [],
        }),
      };
    },
  };
  const { manager, registry } = await setup({ appContext: { agent: fakeAgent } });

  const createRoute = manager.resolveWebRoute('POST', '/api/plugins/spore-design/projects');
  const createRes = resCapture();
  await createRoute.handler(jsonReq({ name: 'Source Asset Draft Project', brief: 'Use BFL brand assets.' }), createRes, {
    urlPath: '/api/plugins/spore-design/projects',
    user: 'tester',
    auth: { role: 'creator' },
  });
  const slug = JSON.parse(createRes.body).project.slug;
  const assetRoute = manager.resolveWebRoute('POST', `/api/plugins/spore-design/projects/${slug}/assets`);
  const assetRes = resCapture();
  await assetRoute.handler(jsonReq({
    files: [{
      name: 'bfl-symbol-white.png',
      mimeType: 'image/png',
      data: pngRgbaBuffer(1, 1, [[248, 244, 234, 255]]).toString('base64'),
    }],
  }), assetRes, {
    urlPath: `/api/plugins/spore-design/projects/${slug}/assets`,
    user: 'tester',
    auth: { role: 'creator' },
  });
  const sourceAsset = JSON.parse(assetRes.body).assets[0];

  const result = await manager.executePluginTool('draft_design_board', {
    request: 'Create one BFL campaign frame using the uploaded brand symbol.',
    canvasTitle: 'BFL Campaign Source Asset',
    layoutMode: 'options',
    sourceAssetIds: [sourceAsset.id],
    slots: [{ id: 'A1', direction: 'Dark campaign frame.' }],
  }, {
    platform: 'web',
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: slug },
    designContext: { projectSlug: slug },
  });

  assert.equal(result.completed, 1);
  assert.equal(result.sourceAssetIds.includes(sourceAsset.id), false);
  assert.equal(calls.length, 1);
  assert.match(calls[0].content, /Exact source asset requirement/i);
  assert.match(calls[0].content, new RegExp(sourceAsset.id));
  const sourceAssetUrl = `/files/design/projects/${slug}/${sourceAsset.path}`;
  const designDb = new DatabaseSync(registry.getDbPath(slug));
  try {
    const row = designDb.prepare('SELECT html, metadata_json FROM design_artifact_versions WHERE artifact_id = ?').get(result.liveArtifact.artifactId);
    const metadata = JSON.parse(row.metadata_json);
    assert.equal((metadata.sourceAssetIds || []).includes(sourceAsset.id), false);
    assert.doesNotMatch(row.html, new RegExp(sourceAssetUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  } finally {
    designDb.close();
  }
});

test('spore-design marks stale live drafts interrupted after restart', async () => {
  const { manager, registry } = await setup();

  const createRoute = manager.resolveWebRoute('POST', '/api/plugins/spore-design/projects');
  const createRes = resCapture();
  await createRoute.handler(jsonReq({ name: 'Interrupted Draft Project', brief: 'Recover stale slot drafts.' }), createRes, {
    urlPath: '/api/plugins/spore-design/projects',
    user: 'tester',
    auth: { role: 'creator' },
  });
  const slug = JSON.parse(createRes.body).project.slug;

  const saved = await manager.executePluginTool('patch_design_board', {
    projectSlug: slug,
    title: 'Running Options',
    canvasTitle: 'Running Options',
    layoutMode: 'options',
    slots: [
      {
        id: 'A1',
        title: 'Finished',
        summary: 'Returned before restart.',
        html: '<section style="width:100%;height:100%;display:grid;place-items:center;background:#123456;color:white">A1 done</section>',
      },
      {
        id: 'A2',
        title: 'Pending',
        summary: 'Drafting in parallel. This slot will fill as soon as its worker returns.',
        html: '<div class="spore-slot-empty" data-live-draft="pending"><strong>A2 drafting...</strong></div>',
      },
    ],
    metadata: {
      liveDraft: true,
      draftEphemeral: true,
      draftStatus: 'running',
      draftRunId: 'run-stale-test',
    },
  }, {
    platform: 'web',
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: slug },
    designContext: { projectSlug: slug },
  });

  const api = manager.plugins.get('spore-design').instance;
  assert.equal(registerSporeDesign._internals.interruptStaleLiveDrafts(api, slug, 'test-restart'), 1);

  const designDb = new DatabaseSync(registry.getDbPath(slug));
  try {
    const versions = designDb.prepare('SELECT id, html, metadata_json FROM design_artifact_versions WHERE artifact_id = ? ORDER BY created_at ASC').all(saved.artifact.id);
    assert.equal(versions.length, 1);
    assert.equal(versions[0].id, saved.version.id);
    assert.match(versions[0].html, /data-live-draft="failed"/);
    const artifactMeta = JSON.parse(designDb.prepare('SELECT metadata_json FROM design_artifacts WHERE id = ?').get(saved.artifact.id).metadata_json);
    assert.equal(artifactMeta.draftStatus, 'interrupted');
    assert.equal(artifactMeta.draftEphemeral, false);
    assert.equal(artifactMeta.draftInterruptReason, 'test-restart');
    assert.equal(artifactMeta.completedSlotCount, 1);
    assert.equal(artifactMeta.failedSlotCount, 1);
    assert.equal(artifactMeta.slots.find(slot => slot.id === 'A1').title, 'Finished');
    assert.match(artifactMeta.slots.find(slot => slot.id === 'A2').summary, /interrupted by restart/i);
  } finally {
    designDb.close();
  }
});

test('spore-design draft slots keeps independent option boards parallel despite slide-motion language', async () => {
  const calls = [];
  const fakeAgent = {
    async processMessage(opts) {
      calls.push(opts);
      const slotId = /Assigned slot:\s*([A-Z]\d+)/.exec(opts.content)?.[1] || 'A1';
      return {
        text: JSON.stringify({
          slotId,
          title: `${slotId} visual option`,
          summary: `Independent option ${slotId}.`,
          html: `<section class="option-${slotId.toLowerCase()}"><style>.option-${slotId.toLowerCase()}{width:100%;height:100%;box-sizing:border-box;display:grid;place-items:center;background:#f7f1e0;color:#13251f;font:700 28px Inter,Arial,sans-serif}</style>${slotId}</section>`,
        }),
      };
    },
  };
  const { manager } = await setup({ appContext: { agent: fakeAgent } });

  const createRoute = manager.resolveWebRoute('POST', '/api/plugins/spore-design/projects');
  const createRes = resCapture();
  await createRoute.handler(jsonReq({ name: 'Motion Options Project', brief: 'Explore interface directions.' }), createRes, {
    urlPath: '/api/plugins/spore-design/projects',
    user: 'tester',
    auth: { role: 'creator' },
  });
  const slug = JSON.parse(createRes.body).project.slug;

  const result = await manager.executePluginTool('draft_design_board', {
    executionMode: 'serial',
    request: 'Provide two independent visual directions for the design assistant UI.',
    sharedBrief: 'These are options, not a flow.',
    canvasTitle: 'Two Directions',
    layoutMode: 'options',
    slots: [
      { id: 'A1', direction: 'Warm option.', instructions: 'The secondary panel slides in with a smooth curve.' },
      { id: 'A2', direction: 'Dark option.', instructions: 'The activity drawer slides in on hover.' },
    ],
  }, {
    platform: 'web',
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: slug },
    designContext: { projectSlug: slug },
  });

  assert.equal(result.ok, true);
  assert.equal(result.executionMode, 'parallel');
  assert.equal(result.completed, 2);
  assert.equal(calls.length, 2);
  assert.equal(calls.every(call => /artboard worker/i.test(call.content)), true);
  assert.equal(calls.some(call => /serial flow worker/i.test(call.content)), false);
});

test('spore-design draft slots keeps concrete option boards serial', async () => {
  const calls = [];
  const fakeAgent = {
    async processMessage(opts) {
      calls.push(opts);
      const slotIds = Array.from(opts.content.matchAll(/^\d+\.\s+([A-Z]\d+):/gm), match => match[1]);
      assert.deepEqual(slotIds, ['A1', 'A2', 'A3', 'A4']);
      return {
        text: JSON.stringify({
          slots: slotIds.map(slotId => ({
            slotId,
            title: `${slotId} website section`,
            summary: `One cohesive website system for ${slotId}.`,
            html: `<section class="site-${slotId.toLowerCase()}"><style>.site-${slotId.toLowerCase()}{width:100%;height:100%;box-sizing:border-box;display:grid;place-items:center;background:#101312;color:#f7f1e0;font:700 28px Inter,Arial,sans-serif}</style>${slotId}</section>`,
          })),
        }),
      };
    },
  };
  const { manager } = await setup({ appContext: { agent: fakeAgent } });

  const createRoute = manager.resolveWebRoute('POST', '/api/plugins/spore-design/projects');
  const createRes = resCapture();
  await createRoute.handler(jsonReq({ name: 'Concrete Website Project', brief: 'Design one cohesive website concept.' }), createRes, {
    urlPath: '/api/plugins/spore-design/projects',
    user: 'tester',
    auth: { role: 'creator' },
  });
  const slug = JSON.parse(createRes.body).project.slug;

  const result = await manager.executePluginTool('draft_design_board', {
    executionMode: 'parallel',
    request: 'Design a mock modern website for this brand with hero, proof, services, and signup sections.',
    sharedBrief: 'Make one cohesive site surface.',
    canvasTitle: 'Website Concept',
    layoutMode: 'options',
    slots: [
      { id: 'A1', direction: 'Hero section for the same website concept.' },
      { id: 'A2', direction: 'Proof section for the same website concept.' },
      { id: 'A3', direction: 'Services section for the same website concept.' },
      { id: 'A4', direction: 'Signup section for the same website concept.' },
    ],
  }, {
    platform: 'web',
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: slug },
    designContext: { projectSlug: slug },
  });

  assert.equal(result.ok, true);
  assert.equal(result.executionMode, 'serial');
  assert.equal(result.maxConcurrency, 1);
  assert.equal(result.completed, 4);
  assert.equal(calls.length, 1);
  assert.match(calls[0].content, /serial flow worker/i);
  assert.match(calls[0].content, /cohesive deliverable/i);
  assert.doesNotMatch(calls[0].content, /option worker/i);
});

test('spore-design draft slots does not inherit continuity for unrelated new deliverables', async () => {
  const calls = [];
  const fakeAgent = {
    async processMessage(opts) {
      calls.push(opts);
      const slotIds = Array.from(opts.content.matchAll(/^\d+\.\s+([A-Z]\d+):/gm), match => match[1]);
      return {
        text: JSON.stringify({
          slots: slotIds.map(slotId => ({
            slotId,
            title: `${slotId} name tag`,
            summary: `Cohesive conference name tag system for ${slotId}.`,
            html: `<section class="tag-${slotId.toLowerCase()}"><style>.tag-${slotId.toLowerCase()}{width:100%;height:100%;box-sizing:border-box;display:grid;place-items:center;background:#f7f1e0;color:#141817;font:700 28px Inter,Arial,sans-serif}</style>${slotId}</section>`,
          })),
        }),
      };
    },
  };
  const { manager, registry } = await setup({ appContext: { agent: fakeAgent } });

  const createRoute = manager.resolveWebRoute('POST', '/api/plugins/spore-design/projects');
  const createRes = resCapture();
  await createRoute.handler(jsonReq({ name: 'Unrelated Deliverable Project', brief: 'Brand system with multiple collateral surfaces.' }), createRes, {
    urlPath: '/api/plugins/spore-design/projects',
    user: 'tester',
    auth: { role: 'creator' },
  });
  const slug = JSON.parse(createRes.body).project.slug;
  const initial = await manager.executePluginTool('patch_design_board', {
    projectSlug: slug,
    title: 'Website Concept',
    canvasTitle: 'Website Concept',
    layoutMode: 'storyboard',
    slots: [
      {
        id: 'S3',
        title: 'Services - Dot-Matrix Capabilities',
        summary: 'Website section with service tiles and a dot-matrix brand field.',
        html: '<section class="website-services"><style>.website-services{width:100%;height:100%;background:#0f1412;color:#f7f1e0;display:grid;place-items:center}</style>Services</section>',
      },
    ],
  }, {
    platform: 'web',
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: slug },
    designContext: { projectSlug: slug },
  });

  const result = await manager.executePluginTool('draft_design_board', {
    request: 'Design some name tag options for a conference.',
    canvasTitle: 'Conference Name Tag Options',
    layoutMode: 'options',
    slots: [
      { id: 'A1', direction: 'Horizontal name tag.' },
      { id: 'A2', direction: 'Vertical name tag.' },
      { id: 'A3', direction: 'Speaker name tag.' },
    ],
  }, {
    platform: 'web',
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: slug },
    designContext: {
      projectSlug: slug,
      currentArtifactId: initial.artifact.id,
      currentVersionId: initial.version.id,
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.executionMode, 'serial');
  assert.equal(result.targetArtifactId, null);
  assert.notEqual(result.liveArtifact.artifactId, initial.artifact.id);
  assert.equal(calls.length, 1);
  assert.doesNotMatch(calls[0].content, /^\[STYLE CONTINUITY CONTRACT\]/m);
  assert.doesNotMatch(calls[0].content, /^Reference slot:/m);

  const designDb = new DatabaseSync(registry.getDbPath(slug));
  try {
    const metadata = JSON.parse(designDb.prepare('SELECT metadata_json FROM design_artifacts WHERE id = ?').get(result.liveArtifact.artifactId).metadata_json);
    assert.equal(metadata.continuityReference, undefined);
    assert.deepEqual(metadata.slotIds, ['A1', 'A2', 'A3']);
  } finally {
    designDb.close();
  }
});

test('spore-design repairs small malformed worker JSON before failing a slot', async () => {
  const fakeAgent = {
    async processMessage(opts) {
      const slotId = /Assigned slot:\s*([A-Z]\d+)/.exec(opts.content)?.[1] || 'A1';
      return {
        text: `Here is the slot JSON:
\`\`\`json
{
  slotId: "${slotId}",
  title: "${slotId} repaired",
  summary: "Malformed but locally repairable.",
  html: "<svg viewBox='0 0 120 90' role='img' aria-label='${slotId}'>
<rect width='120' height='90' fill='#123456'/>
<text x='16' y='50' fill='#f7f1e0'>${slotId}</text>
</svg>",
  sourceAssetIds: [],
}
\`\`\``,
      };
    },
  };
  const { manager, registry } = await setup({ appContext: { agent: fakeAgent } });

  const createRoute = manager.resolveWebRoute('POST', '/api/plugins/spore-design/projects');
  const createRes = resCapture();
  await createRoute.handler(jsonReq({ name: 'JSON Repair Project', brief: 'Workers may return almost-JSON.' }), createRes, {
    urlPath: '/api/plugins/spore-design/projects',
    user: 'tester',
    auth: { role: 'creator' },
  });
  const slug = JSON.parse(createRes.body).project.slug;

  const result = await manager.executePluginTool('draft_design_board', {
    request: 'Create two independent compact visual options.',
    layoutMode: 'options',
    slots: [
      { id: 'A1', direction: 'First repaired option.' },
      { id: 'A2', direction: 'Second repaired option.' },
    ],
  }, {
    platform: 'web',
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: slug },
    designContext: { projectSlug: slug },
  });

  assert.equal(result.ok, true);
  assert.equal(result.completed, 2);
  assert.deepEqual(result.slots.map(slot => slot.id), ['A1', 'A2']);
  assert.equal(result.failedSlots.length, 0);

  const designDb = new DatabaseSync(registry.getDbPath(slug));
  try {
    const latest = designDb.prepare('SELECT html FROM design_artifact_versions WHERE artifact_id = ? ORDER BY created_at DESC LIMIT 1').get(result.liveArtifact.artifactId);
    assert.match(latest.html, /A1 repaired/);
    assert.match(latest.html, /A2 repaired/);
  } finally {
    designDb.close();
  }
});

test('spore-design draft slots uses one serial worker for dependent flows', async () => {
  const calls = [];
  const statuses = [];
  const fakeAgent = {
    async processMessage(opts) {
      calls.push(opts);
      const slotIds = Array.from(opts.content.matchAll(/^\d+\.\s+([A-Z]\d+):/gm), match => match[1]);
      assert.deepEqual(slotIds, ['S1', 'S2', 'S3', 'S4']);
      return {
        text: JSON.stringify({
          slots: slotIds.map(slotId => ({
            slotId,
            title: `${slotId} login step`,
            summary: `Same mobile login flow shell for ${slotId}.`,
            html: `<section class="login-flow-shell login-${slotId.toLowerCase()}"><style>.login-flow-shell{width:100%;height:100%;background:#f8fafc;color:#0f172a;font-family:Inter,Arial,sans-serif;border-radius:20px;display:grid;place-items:center}.phone{width:220px;height:390px;border:10px solid #111827;border-radius:34px;background:#fff;display:grid;place-items:center}</style><div class="phone">${slotId}</div></section>`,
          })),
        }),
      };
    },
  };
  const { manager, registry } = await setup({ appContext: { agent: fakeAgent } });

  const createRoute = manager.resolveWebRoute('POST', '/api/plugins/spore-design/projects');
  const createRes = resCapture();
  await createRoute.handler(jsonReq({ name: 'Login Flow Project', brief: 'Design dependent app flows coherently.' }), createRes, {
    urlPath: '/api/plugins/spore-design/projects',
    user: 'tester',
    auth: { role: 'creator' },
  });
  const slug = JSON.parse(createRes.body).project.slug;

  const result = await manager.executePluginTool('draft_design_board', {
    request: 'Design a four-step mobile login flow: welcome, credentials, 2FA, and success.',
    sharedBrief: 'This is a progression, not four unrelated visual directions.',
    canvasTitle: 'Mobile Login Flow',
    layoutMode: 'storyboard',
    slotAspectRatio: '9 / 16',
    slots: [
      { id: 'S1', direction: 'Welcome/login entry step.' },
      { id: 'S2', direction: 'Credentials entry step.', dependsOn: ['S1'] },
      { id: 'S3', direction: 'Two-factor verification step.', dependsOn: ['S2'] },
      { id: 'S4', direction: 'Authenticated success step.', dependsOn: ['S3'] },
    ],
  }, {
    platform: 'web',
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: slug },
    designContext: { projectSlug: slug },
    onStatus: event => statuses.push(event),
  });

  assert.equal(result.ok, true);
  assert.equal(result.executionMode, 'serial');
  assert.equal(result.maxConcurrency, 1);
  assert.equal(result.completed, 4);
  assert.equal(calls.length, 1);
  assert.match(calls[0].content, /serial flow worker/i);
  assert.match(calls[0].content, /Execution mode: serial/);
  assert.match(calls[0].content, /Own the continuity across the whole set/);
  assert.equal(calls[0].suppressLearning, true);
  assert.equal(calls[0].designContext.assignedSlotId, 'ALL');
  assert.deepEqual(calls[0].designContext.assignedSlotIds, ['S1', 'S2', 'S3', 'S4']);
  assert.equal(statuses.some(event => event.type === 'design_slot_batch_worker_start' && event.executionMode === 'serial'), true);
  assert.equal(statuses.filter(event => event.type === 'design_artboard_updated').length, 4);

  const designDb = new DatabaseSync(registry.getDbPath(slug));
  try {
    const metadata = JSON.parse(designDb.prepare('SELECT metadata_json FROM design_artifacts WHERE id = ?').get(result.liveArtifact.artifactId).metadata_json);
    assert.equal(metadata.layoutMode, 'storyboard');
    assert.deepEqual(metadata.slotIds, ['S1', 'S2', 'S3', 'S4']);
  } finally {
    designDb.close();
  }
});

test('spore-design draft slots patches the selected artifact for revision requests', async () => {
  const statuses = [];
  const fakeAgent = {
    async processMessage(opts) {
      const slotId = /Assigned slot:\s*([A-Z]\d+)/.exec(opts.content)?.[1] || 'A1';
      return {
        text: JSON.stringify({
          slotId,
          title: `${slotId} refined`,
          summary: `Revision for ${slotId}.`,
          html: `<svg viewBox="0 0 200 160" role="img" aria-label="${slotId} refined"><rect width="200" height="160" fill="#31594a"/><text x="24" y="88" fill="#fff8dd">${slotId} refined</text></svg>`,
        }),
      };
    },
  };
  const { manager, registry } = await setup({ appContext: { agent: fakeAgent } });

  const createRoute = manager.resolveWebRoute('POST', '/api/plugins/spore-design/projects');
  const createRes = resCapture();
  await createRoute.handler(jsonReq({ name: 'Revision Slots Project', brief: 'Keep building on the current option board.' }), createRes, {
    urlPath: '/api/plugins/spore-design/projects',
    user: 'tester',
    auth: { role: 'creator' },
  });
  const slug = JSON.parse(createRes.body).project.slug;

  const initial = await manager.executePluginTool('patch_design_board', {
    projectSlug: slug,
    title: 'Current Logo Board',
    canvasTitle: 'Current Logo Board',
    layoutMode: 'options',
    slotAspectRatio: '1 / 1',
    slots: [{
      id: 'A1',
      title: 'Original option',
      summary: 'Original selected direction.',
      html: '<svg viewBox="0 0 200 160" role="img" aria-label="Original A1"><rect width="200" height="160" fill="#123456"/><text x="28" y="88" fill="#f7f1e0">Original</text></svg>',
    }],
  }, {
    platform: 'web',
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: slug },
    designContext: { projectSlug: slug },
  });

  const result = await manager.executePluginTool('draft_design_board', {
    request: 'Go deeper on A1 and make the selected option feel more polished.',
    sharedBrief: 'Keep the existing option board and refine the selected design.',
    slots: [
      { id: 'A1', direction: 'Refine the current A1 option without starting a new board.' },
    ],
  }, {
    platform: 'web',
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: slug },
    designContext: {
      projectSlug: slug,
      currentArtifactId: initial.artifact.id,
      currentVersionId: initial.version.id,
    },
    onStatus: event => statuses.push(event),
  });

  assert.equal(result.targetArtifactId, initial.artifact.id);
  assert.equal(result.liveArtifact.artifactId, initial.artifact.id);
  assert.equal(statuses.some(event => event.type === 'design_live_board_attached' && event.artifactId === initial.artifact.id), true);
  assert.equal(statuses.some(event => event.type === 'design_live_board_created'), false);

  const designDb = new DatabaseSync(registry.getDbPath(slug));
  try {
    const artifactCount = designDb.prepare('SELECT COUNT(*) AS count FROM design_artifacts').get().count;
    assert.equal(artifactCount, 1);
    const versions = designDb.prepare('SELECT html, metadata_json FROM design_artifact_versions WHERE artifact_id = ? ORDER BY created_at ASC').all(initial.artifact.id);
    assert.equal(versions.length, 2);
    assert.match(versions[0].html, /Original/);
    assert.doesNotMatch(versions[1].html, /drafting/i);
    assert.match(versions[1].html, /A1 refined/);
    const versionMetadata = JSON.parse(versions[1].metadata_json);
    assert.equal(versionMetadata.draftEphemeral, false);
    assert.equal(versionMetadata.draftStatus, 'complete');
  } finally {
    designDb.close();
  }
});

test('spore-design live target repairs keep existing slot content visible while workers run', async () => {
  let registryRef = null;
  let slug = '';
  let initialArtifactId = '';
  const reads = [];
  const fakeAgent = {
    async processMessage(opts) {
      const slotId = /Assigned slot:\s*([A-Z]\d+)/.exec(opts.content)?.[1] || 'A1';
      const designDb = new DatabaseSync(registryRef.getDbPath(slug));
      try {
        const latest = designDb.prepare('SELECT html FROM design_artifact_versions WHERE artifact_id = ? ORDER BY created_at DESC LIMIT 1').get(initialArtifactId);
        reads.push(latest.html);
        assert.doesNotMatch(latest.html, /drafting/i);
        assert.match(latest.html, /A1 original|A1 repaired/);
        assert.match(latest.html, /A2 original|A2 repaired/);
      } finally {
        designDb.close();
      }
      return {
        text: JSON.stringify({
          slotId,
          title: `${slotId} repaired`,
          summary: `Render repair for ${slotId}.`,
          html: `<svg viewBox="0 0 200 160" role="img" aria-label="${slotId} repaired"><rect width="200" height="160" fill="#263f35"/><text x="28" y="88" fill="#f7f1e0">${slotId} repaired</text></svg>`,
        }),
      };
    },
  };
  const { manager, registry } = await setup({ appContext: { agent: fakeAgent } });
  registryRef = registry;

  const createRoute = manager.resolveWebRoute('POST', '/api/plugins/spore-design/projects');
  const createRes = resCapture();
  await createRoute.handler(jsonReq({ name: 'Live Repair Preservation Project', brief: 'Repair existing slot boards without blanking them.' }), createRes, {
    urlPath: '/api/plugins/spore-design/projects',
    user: 'tester',
    auth: { role: 'creator' },
  });
  slug = JSON.parse(createRes.body).project.slug;

  const initial = await manager.executePluginTool('patch_design_board', {
    projectSlug: slug,
    title: 'Existing Options',
    canvasTitle: 'Existing Options',
    layoutMode: 'options',
    slotAspectRatio: '1 / 1',
    slots: ['A1', 'A2'].map(id => ({
      id,
      title: `${id} original`,
      summary: `${id} original direction.`,
      html: `<svg viewBox="0 0 200 160" role="img" aria-label="${id} original"><rect width="200" height="160" fill="#123456"/><text x="28" y="88" fill="#f7f1e0">${id} original</text></svg>`,
    })),
  }, {
    platform: 'web',
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: slug },
    designContext: { projectSlug: slug },
  });
  initialArtifactId = initial.artifact.id;

  const result = await manager.executePluginTool('draft_design_board', {
    artifactId: initial.artifact.id,
    executionMode: 'parallel',
    request: 'Fix deterministic SVG rendering issues across the existing options.',
    canvasTitle: 'Existing Options',
    layoutMode: 'options',
    slots: [
      { id: 'A1', direction: 'Repair A1 renderability without changing the design direction.' },
      { id: 'A2', direction: 'Repair A2 renderability without changing the design direction.' },
    ],
  }, {
    platform: 'web',
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: slug },
    designContext: {
      projectSlug: slug,
      currentArtifactId: initial.artifact.id,
      currentVersionId: initial.version.id,
    },
  });

  assert.equal(result.targetArtifactId, initial.artifact.id);
  assert.equal(result.liveArtifact.artifactId, initial.artifact.id);
  assert.equal(reads.length, 2);
  const designDb = new DatabaseSync(registry.getDbPath(slug));
  try {
    const latest = designDb.prepare('SELECT html FROM design_artifact_versions WHERE artifact_id = ? ORDER BY created_at DESC LIMIT 1').get(initial.artifact.id);
    assert.doesNotMatch(latest.html, /drafting/i);
    assert.match(latest.html, /A1 repaired/);
    assert.match(latest.html, /A2 repaired/);
  } finally {
    designDb.close();
  }
});

test('spore-design verifier returns affected slot repair assignments for slot-local SVG errors', async () => {
  const { manager } = await setup();
  const api = manager.plugins.get('spore-design').instance;

  const createRoute = manager.resolveWebRoute('POST', '/api/plugins/spore-design/projects');
  const createRes = resCapture();
  await createRoute.handler(jsonReq({ name: 'Affected Slot Verify Project', brief: 'Detect slot-local render failures.' }), createRes, {
    urlPath: '/api/plugins/spore-design/projects',
    user: 'tester',
    auth: { role: 'creator' },
  });
  const slug = JSON.parse(createRes.body).project.slug;

  const saved = registerSporeDesign._internals.saveArtifact(api, slug, {
    projectSlug: slug,
    title: 'Mixed Validity Board',
    canvasTitle: 'Mixed Validity Board',
    layoutMode: 'options',
    slots: [
      {
        id: 'A1',
        title: 'Valid option',
        summary: 'Valid SVG slot.',
        html: '<svg viewBox="0 0 200 160" role="img" aria-label="A1"><rect width="200" height="160" fill="#123456"/><text x="28" y="88" fill="#f7f1e0">A1</text></svg>',
      },
      {
        id: 'A2',
        title: 'Broken option',
        summary: 'Invalid SVG attribute slot.',
        html: '<svg viewBox="0 0 200 160" role="img" aria-label="A2"><rect width={} height={} x="20" y="20" fill="#31594a"/><text x="28" y="88" fill="#f7f1e0">A2</text></svg>',
      },
    ],
  }, { allowEmpty: true });

  const verification = await manager.executePluginTool('verify_design_board', {
    projectSlug: slug,
    artifactId: saved.artifact.id,
    versionId: saved.version.id,
    request: 'Verify the board before delivery.',
  }, {
    platform: 'web',
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: slug },
    designContext: { projectSlug: slug },
  });

  assert.equal(verification.needsRevision, true);
  assert.deepEqual(verification.affectedSlots, ['A2']);
  assert.deepEqual(verification.repairSlots.map(slot => slot.id), ['A2']);
  assert.match(verification.instructions, /Affected artboard ids: A2/);
  assert.match(verification.instructions, /do not restart unaffected artboards/i);
});

test('spore-design draft slots rejects ambiguous verification repairs and accepts targeted repair slots', async () => {
  const calls = [];
  const fakeAgent = {
    async processMessage(opts) {
      calls.push(opts);
      const slotId = /Assigned slot:\s*([A-Z]\d+)/.exec(opts.content)?.[1] || 'A1';
      return {
        text: JSON.stringify({
          slotId,
          title: `${slotId} repaired`,
          summary: `Targeted repair for ${slotId}.`,
          html: `<svg viewBox="0 0 200 160" role="img" aria-label="${slotId} repaired"><rect width="200" height="160" fill="#31594a"/><text x="28" y="88" fill="#f7f1e0">${slotId} repaired</text></svg>`,
        }),
      };
    },
  };
  const { manager, registry } = await setup({ appContext: { agent: fakeAgent } });

  const createRoute = manager.resolveWebRoute('POST', '/api/plugins/spore-design/projects');
  const createRes = resCapture();
  await createRoute.handler(jsonReq({ name: 'Targeted Repair Project', brief: 'Repair only broken slots.' }), createRes, {
    urlPath: '/api/plugins/spore-design/projects',
    user: 'tester',
    auth: { role: 'creator' },
  });
  const slug = JSON.parse(createRes.body).project.slug;
  const ctx = {
    platform: 'web',
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: slug },
    designContext: { projectSlug: slug },
  };

  const initial = await manager.executePluginTool('patch_design_board', {
    projectSlug: slug,
    title: 'Repair Board',
    canvasTitle: 'Repair Board',
    layoutMode: 'options',
    slots: ['A1', 'A2'].map(id => ({
      id,
      title: `${id} original`,
      summary: `${id} original.`,
      html: `<svg viewBox="0 0 200 160" role="img" aria-label="${id}"><rect width="200" height="160" fill="#123456"/><text x="28" y="88" fill="#f7f1e0">${id} original</text></svg>`,
    })),
  }, ctx);

  const broad = await manager.executePluginTool('draft_design_board', {
    projectSlug: slug,
    artifactId: initial.artifact.id,
    request: 'Fix SVG rendering issues across this board before delivery.',
    canvasTitle: 'Repair Board',
    layoutMode: 'options',
  }, ctx);

  assert.match(broad.error, /will not infer all artboards/i);
  assert.equal(calls.length, 0);

  const targeted = await manager.executePluginTool('draft_design_board', {
    projectSlug: slug,
    artifactId: initial.artifact.id,
    request: 'Fix SVG rendering issues across this board before delivery.',
    canvasTitle: 'Repair Board',
    layoutMode: 'options',
    affectedSlotIds: ['A2'],
  }, ctx);

  assert.equal(targeted.ok, true);
  assert.equal(targeted.requested, 1);
  assert.deepEqual(targeted.slots.map(slot => slot.id), ['A2']);
  assert.equal(calls.length, 1);
  assert.match(calls[0].content, /Assigned slot:\s*A2/);

  const designDb = new DatabaseSync(registry.getDbPath(slug));
  try {
    const latest = designDb.prepare('SELECT html FROM design_artifact_versions WHERE artifact_id = ? ORDER BY created_at DESC LIMIT 1').get(initial.artifact.id);
    assert.match(latest.html, /A1 original/);
    assert.match(latest.html, /A2 repaired/);
    assert.doesNotMatch(latest.html, /A1 repaired/);
  } finally {
    designDb.close();
  }
});

test('spore-design draft slots creates a separate artifact for unrelated explicit targets', async () => {
  const fakeAgent = {
    async processMessage(opts) {
      const slotIds = Array.from(opts.content.matchAll(/^\d+\.\s+([A-Z]\d+):/gm), match => match[1]);
      if (slotIds.length) {
        return {
          text: JSON.stringify({
            slots: slotIds.map(slotId => ({
              slotId,
              title: `${slotId} banking state`,
              summary: `Banking flow state ${slotId}.`,
              html: `<section class="banking-${slotId.toLowerCase()}"><style>.banking-${slotId.toLowerCase()}{width:100%;height:100%;display:grid;place-items:center;background:#0c1412;color:#eff8e8;font-family:Inter,Arial,sans-serif}</style>${slotId} banking</section>`,
            })),
          }),
        };
      }
      const slotId = /Assigned slot:\s*([A-Z]\d+)/.exec(opts.content)?.[1] || 'S1';
      return {
        text: JSON.stringify({
          slotId,
          title: `${slotId} banking state`,
          summary: `Banking flow state ${slotId}.`,
          html: `<section class="banking-${slotId.toLowerCase()}"><style>.banking-${slotId.toLowerCase()}{width:100%;height:100%;display:grid;place-items:center;background:#0c1412;color:#eff8e8;font-family:Inter,Arial,sans-serif}</style>${slotId} banking</section>`,
        }),
      };
    },
  };
  const { manager, registry } = await setup({ appContext: { agent: fakeAgent } });

  const createRoute = manager.resolveWebRoute('POST', '/api/plugins/spore-design/projects');
  const createRes = resCapture();
  await createRoute.handler(jsonReq({ name: 'Separate Artifact Project', brief: 'Keep unrelated work separate.' }), createRes, {
    urlPath: '/api/plugins/spore-design/projects',
    user: 'tester',
    auth: { role: 'creator' },
  });
  const slug = JSON.parse(createRes.body).project.slug;

  const initial = await manager.executePluginTool('patch_design_board', {
    projectSlug: slug,
    title: 'Logo Directions',
    canvasTitle: 'Logo Directions',
    layoutMode: 'options',
    slotAspectRatio: '1 / 1',
    slots: [{
      id: 'A1',
      title: 'Original logo',
      summary: 'An existing logo direction.',
      html: '<svg viewBox="0 0 200 160" role="img" aria-label="Original logo"><rect width="200" height="160" fill="#123456"/><text x="26" y="88" fill="#f7f1e0">Logo</text></svg>',
    }],
  }, {
    platform: 'web',
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: slug },
    designContext: { projectSlug: slug },
  });

  const result = await manager.executePluginTool('draft_design_board', {
    artifactId: initial.artifact.id,
    request: 'Create a mobile banking login flow.',
    sharedBrief: 'Design two mobile banking authentication states.',
    canvasTitle: 'Mobile Banking Login Flow',
    layoutMode: 'states',
    slotAspectRatio: '9 / 16',
    executionMode: 'serial',
    slots: [
      { id: 'S1', direction: 'Mobile banking sign-in screen.' },
      { id: 'S2', direction: 'Mobile banking two-factor confirmation screen.' },
    ],
  }, {
    platform: 'web',
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: slug },
    designContext: {
      projectSlug: slug,
      currentArtifactId: initial.artifact.id,
      currentVersionId: initial.version.id,
    },
  });

  assert.equal(result.targetArtifactId, null);
  assert.notEqual(result.liveArtifact.artifactId, initial.artifact.id);

  const designDb = new DatabaseSync(registry.getDbPath(slug));
  try {
    const artifactCount = designDb.prepare('SELECT COUNT(*) AS count FROM design_artifacts').get().count;
    assert.equal(artifactCount, 2);
    const initialVersions = designDb.prepare('SELECT html FROM design_artifact_versions WHERE artifact_id = ?').all(initial.artifact.id);
    assert.equal(initialVersions.length, 1);
    assert.match(initialVersions[0].html, /Logo/);
    const newVersions = designDb.prepare('SELECT html, metadata_json FROM design_artifact_versions WHERE artifact_id = ?').all(result.liveArtifact.artifactId);
    assert.equal(newVersions.length, 1);
    assert.match(newVersions[0].html, /S1 banking/);
    assert.match(newVersions[0].html, /S2 banking/);
    const metadata = JSON.parse(newVersions[0].metadata_json);
    assert.equal(metadata.draftEphemeral, false);
    assert.equal(metadata.layoutMode, 'states');
  } finally {
    designDb.close();
  }
});

test('spore-design draft slots revises a selected single slot without expanding it', async () => {
  const calls = [];
  const fakeAgent = {
    async processMessage(opts) {
      calls.push(opts);
      const slotId = /Assigned slot:\s*([A-Z]\d+)/.exec(opts.content)?.[1] || 'A1';
      return {
        text: JSON.stringify({
          slotId,
          title: `${slotId} animated dock`,
          summary: `Direct animation revision for ${slotId}.`,
          html: `<section class="animated-dock"><style>.animated-dock{width:100%;height:100%;display:grid;place-items:center;background:#0e0e0e;color:#f4f1ea;font-family:Inter,Arial,sans-serif}.dock{padding:20px 28px;border-radius:24px;background:#f4f1ea;color:#0e0e0e}</style><div class="dock">${slotId} animated</div><script>SporeToolkit?.when?.('gsap')?.then(({gsap})=>gsap.from('.dock',{y:40,opacity:0,duration:.6}));</script></section>`,
          toolkitLibraries: ['gsap'],
        }),
      };
    },
  };
  const { manager, registry } = await setup({ appContext: { agent: fakeAgent } });

  const createRoute = manager.resolveWebRoute('POST', '/api/plugins/spore-design/projects');
  const createRes = resCapture();
  await createRoute.handler(jsonReq({ name: 'Direct Slot Revision Project', brief: 'Revise selected slots without inventing states.' }), createRes, {
    urlPath: '/api/plugins/spore-design/projects',
    user: 'tester',
    auth: { role: 'creator' },
  });
  const slug = JSON.parse(createRes.body).project.slug;
  const initial = await manager.executePluginTool('patch_design_board', {
    projectSlug: slug,
    title: 'Website Dock',
    canvasTitle: 'Website Dock',
    layoutMode: 'single',
    slotAspectRatio: '16 / 9',
    slots: [{
      id: 'A1',
      title: 'Interactive Dot-Matrix Dock',
      summary: 'A single dark dock artboard with dot-matrix icons.',
      html: '<section class="dock-shell"><style>.dock-shell{width:100%;height:100%;display:grid;place-items:center;background:#0e0e0e;color:#f4f1ea}</style><div>A1 dock</div></section>',
    }],
  }, {
    platform: 'web',
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: slug },
    designContext: { projectSlug: slug },
  });

  const result = await manager.executePluginTool('draft_design_board', {
    currentArtifactId: initial.artifact.id,
    reviseCurrent: true,
    sourceSlotId: 'A1',
    styleSourceSlotId: 'A1',
    request: 'Make the selected dock more animated with GSAP entrance, ambient pulse, hover spring, and background dot fades. Keep the same design.',
    sharedBrief: 'Directly revise A1. Do not expand this into states or options.',
    layoutMode: 'single',
    slotAspectRatio: '16 / 9',
    toolkitLibraries: ['gsap'],
  }, {
    platform: 'web',
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: slug },
    designContext: {
      projectSlug: slug,
      currentArtifactId: initial.artifact.id,
      currentVersionId: initial.version.id,
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.targetArtifactId, initial.artifact.id);
  assert.deepEqual(result.slots.map(slot => slot.id), ['A1']);
  assert.equal(calls.length, 1);
  assert.match(calls[0].content, /Assigned slot:\s*A1/);
  assert.doesNotMatch(calls[0].content, /^\d+\.\s+S1:/m);

  const designDb = new DatabaseSync(registry.getDbPath(slug));
  try {
    const metadata = JSON.parse(designDb.prepare('SELECT metadata_json FROM design_artifacts WHERE id = ?').get(initial.artifact.id).metadata_json);
    assert.deepEqual(metadata.slotIds, ['A1']);
    assert.equal(metadata.stateCount, undefined);
    assert.equal(metadata.draftStatus, 'complete');
    assert.equal(metadata.draftEphemeral, false);
  } finally {
    designDb.close();
  }
});

test('spore-design ordinary artifact revisions clear stale live draft metadata', async () => {
  const { manager, registry } = await setup();

  const createRoute = manager.resolveWebRoute('POST', '/api/plugins/spore-design/projects');
  const createRes = resCapture();
  await createRoute.handler(jsonReq({ name: 'Stale Draft Metadata Project', brief: 'Recover from a failed live draft.' }), createRes, {
    urlPath: '/api/plugins/spore-design/projects',
    user: 'tester',
    auth: { role: 'creator' },
  });
  const slug = JSON.parse(createRes.body).project.slug;

  const initial = await manager.executePluginTool('patch_design_board', {
    projectSlug: slug,
    title: 'Failed Live States',
    canvasTitle: 'Failed Live States',
    layoutMode: 'states',
    stateCount: 4,
    metadata: {
      liveDraft: true,
      draftEphemeral: false,
      draftRunId: 'failed-run',
      draftStatus: 'failed',
      completedSlotCount: 0,
      failedSlotCount: 4,
    },
    slots: ['S1', 'S2', 'S3', 'S4'].map(id => ({
      id,
      title: `${id} failed`,
      summary: 'Previous live draft failure.',
      html: `<section class="failed-${id.toLowerCase()}"><style>.failed-${id.toLowerCase()}{width:100%;height:100%;display:grid;place-items:center;background:#111;color:#f5f0df}</style>${id}</section>`,
    })),
  }, {
    platform: 'web',
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: slug },
    designContext: { projectSlug: slug },
  });

  const revised = await manager.executePluginTool('patch_design_board', {
    projectSlug: slug,
    artifactId: initial.artifact.id,
    title: 'Recovered Single Slot',
    canvasTitle: 'Recovered Single Slot',
    layoutMode: 'single',
    replaceSlots: true,
    slots: [{
      id: 'A1',
      title: 'Recovered dock',
      summary: 'Ordinary saved artifact after the live draft failed.',
      html: '<section class="recovered"><style>.recovered{width:100%;height:100%;display:grid;place-items:center;background:#0e0e0e;color:#f4f1ea}</style>Recovered</section>',
    }],
  }, {
    platform: 'web',
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: slug },
    designContext: { projectSlug: slug },
  });

  assert.equal(revised.artifact.id, initial.artifact.id);

  const designDb = new DatabaseSync(registry.getDbPath(slug));
  try {
    const artifactMetadata = JSON.parse(designDb.prepare('SELECT metadata_json FROM design_artifacts WHERE id = ?').get(initial.artifact.id).metadata_json);
    const versionMetadata = JSON.parse(designDb.prepare('SELECT metadata_json FROM design_artifact_versions WHERE artifact_id = ? ORDER BY created_at DESC LIMIT 1').get(initial.artifact.id).metadata_json);
    for (const metadata of [artifactMetadata, versionMetadata]) {
      assert.equal(metadata.liveDraft, undefined);
      assert.equal(metadata.draftStatus, undefined);
      assert.equal(metadata.draftRunId, undefined);
      assert.equal(metadata.completedSlotCount, undefined);
      assert.equal(metadata.failedSlotCount, undefined);
      assert.equal(metadata.layoutMode, 'single');
      assert.equal(metadata.stateCount, undefined);
      assert.deepEqual(metadata.slotIds, ['A1']);
    }
  } finally {
    designDb.close();
  }
});

test('spore-design draft slots infer current board slots and do not collapse replace-slot revisions', async () => {
  const calls = [];
  const fakeAgent = {
    async processMessage(opts) {
      calls.push(opts);
      const slotIds = Array.from(opts.content.matchAll(/^\d+\.\s+([A-Z]\d+):/gm), match => match[1]);
      return {
        text: JSON.stringify({
          slots: slotIds.map(slotId => ({
            slotId,
            title: `${slotId} with logo`,
            summary: `Updated ${slotId} while preserving the state board.`,
            html: `<section class="sage-state sage-${slotId.toLowerCase()}"><style>.sage-state{width:100%;height:100%;display:grid;place-items:center;background:#1a1a1e;color:#e8e4dc;border-radius:6px}.sage-logo{color:#c98a5e}</style><span class="sage-logo">logo</span><strong>${slotId}</strong></section>`,
          })),
        }),
      };
    },
  };
  const { manager, registry } = await setup({ appContext: { agent: fakeAgent } });

  const createRoute = manager.resolveWebRoute('POST', '/api/plugins/spore-design/projects');
  const createRes = resCapture();
  await createRoute.handler(jsonReq({ name: 'Logo Revision Project', brief: 'Keep state boards intact while adding brand marks.' }), createRes, {
    urlPath: '/api/plugins/spore-design/projects',
    user: 'tester',
    auth: { role: 'creator' },
  });
  const slug = JSON.parse(createRes.body).project.slug;

  const initial = await manager.executePluginTool('patch_design_board', {
    projectSlug: slug,
    title: 'Sage States',
    canvasTitle: 'Sage States',
    layoutMode: 'states',
    slotAspectRatio: '4 / 3',
    slots: ['S1', 'S2', 'S3', 'S4'].map(id => ({
      id,
      title: `${id} original`,
      summary: `${id} original state.`,
      html: `<section class="sage-original"><style>.sage-original{width:100%;height:100%;display:grid;place-items:center;background:#1a1a1e;color:#e8e4dc}</style>${id} original</section>`,
    })),
  }, {
    platform: 'web',
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: slug },
    designContext: { projectSlug: slug },
  });

  const result = await manager.executePluginTool('draft_design_board', {
    artifactId: initial.artifact.id,
    executionMode: 'hybrid',
    layoutMode: 'states',
    canvasTitle: 'Sage States',
    replaceSlots: true,
    sharedBrief: 'Each state must show the uploaded logo in the header. Update all four states in the existing Sage board.',
  }, {
    platform: 'web',
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: slug },
    designContext: {
      projectSlug: slug,
      currentArtifactId: initial.artifact.id,
      currentVersionId: initial.version.id,
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.requested, 4);
  assert.equal(result.completed, 4);
  assert.equal(result.executionMode, 'hybrid');
  assert.equal(calls.length, 1);
  assert.deepEqual(Array.from(calls[0].content.matchAll(/^\d+\.\s+([A-Z]\d+):/gm), match => match[1]), ['S1', 'S2', 'S3', 'S4']);

  const designDb = new DatabaseSync(registry.getDbPath(slug));
  try {
    const metadata = JSON.parse(designDb.prepare('SELECT metadata_json FROM design_artifacts WHERE id = ?').get(initial.artifact.id).metadata_json);
    assert.deepEqual(metadata.slotIds, ['S1', 'S2', 'S3', 'S4']);
    assert.equal(metadata.slotCount, 4);
    assert.equal(metadata.slots.every(slot => /logo/.test(slot.html)), true);
    const latest = designDb.prepare('SELECT html FROM design_artifact_versions WHERE artifact_id = ? ORDER BY created_at DESC LIMIT 1').get(initial.artifact.id);
    assert.match(latest.html, /data-spore-artboard-id="S1"/);
    assert.match(latest.html, /data-spore-artboard-id="S4"/);
  } finally {
    designDb.close();
  }
});

test('spore-design draft slots treat selected slot variations as new S slots', async () => {
  const calls = [];
  const fakeAgent = {
    async processMessage(opts) {
      calls.push(opts);
      const slotIds = Array.from(opts.content.matchAll(/^\d+\.\s+([A-Z]\d+):/gm), match => match[1]);
      assert.deepEqual(slotIds, ['S1', 'S2', 'S3', 'S4']);
      return {
        text: JSON.stringify({
          slots: slotIds.map(slotId => ({
            slotId,
            title: `${slotId} A6 variation`,
            summary: `Same-family variation ${slotId} derived from A6.`,
            html: `<section class="a6-variation a6-${slotId.toLowerCase()}"><style>.a6-variation{width:100%;height:100%;display:grid;place-items:center;background:#111;color:#f6f0e8;border-radius:22px;font-family:Inter,Arial,sans-serif}</style>${slotId}</section>`,
          })),
        }),
      };
    },
  };
  const { manager, registry } = await setup({ appContext: { agent: fakeAgent } });

  const createRoute = manager.resolveWebRoute('POST', '/api/plugins/spore-design/projects');
  const createRes = resCapture();
  await createRoute.handler(jsonReq({ name: 'Selected Slot Variation Project', brief: 'Continue selected visual directions without overwriting the source option.' }), createRes, {
    urlPath: '/api/plugins/spore-design/projects',
    user: 'tester',
    auth: { role: 'creator' },
  });
  const slug = JSON.parse(createRes.body).project.slug;

  const initial = await manager.executePluginTool('patch_design_board', {
    projectSlug: slug,
    title: 'Six Directions',
    canvasTitle: 'Six Directions',
    layoutMode: 'options',
    slotAspectRatio: '16 / 9',
    slots: Array.from({ length: 6 }, (_, index) => {
      const id = `A${index + 1}`;
      return {
        id,
        title: `${id} option`,
        summary: `${id} original option.`,
        html: `<section class="option-${id.toLowerCase()}"><style>.option-${id.toLowerCase()}{width:100%;height:100%;display:grid;place-items:center;background:#222;color:#f7f1e0}</style>${id}</section>`,
      };
    }),
  }, {
    platform: 'web',
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: slug },
    designContext: { projectSlug: slug },
  });

  const result = await manager.executePluginTool('draft_design_board', {
    artifactId: initial.artifact.id,
    sourceSlotId: 'A6',
    executionMode: 'parallel',
    request: 'I like A6, show me a few variations on it.',
    sharedBrief: 'Use A6 as the reference, but create separate follow-up variation slots.',
    canvasTitle: 'A6 Variation Set',
    slotAspectRatio: '16 / 9',
  }, {
    platform: 'web',
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: slug },
    designContext: {
      projectSlug: slug,
      currentArtifactId: initial.artifact.id,
      currentVersionId: initial.version.id,
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.requested, 4);
  assert.equal(result.completed, 4);
  assert.equal(result.executionMode, 'hybrid');
  assert.equal(result.liveArtifact.artifactId, initial.artifact.id);
  assert.deepEqual(result.slots.map(slot => slot.id), ['S1', 'S2', 'S3', 'S4']);
  assert.equal(calls.length, 1);
  assert.match(calls[0].content, /Reference artboard: A6 - A6 option/);
  assert.doesNotMatch(calls[0].content, /^\d+\.\s+A6:/m);

  const designDb = new DatabaseSync(registry.getDbPath(slug));
  try {
    const rows = designDb.prepare('SELECT metadata_json FROM design_artifact_versions WHERE artifact_id = ? ORDER BY rowid ASC').all(initial.artifact.id);
    assert.equal(rows.length, 2);
    const completedMetadata = JSON.parse(rows[1].metadata_json);
    assert.deepEqual(completedMetadata.slotIds, ['S1', 'S2', 'S3', 'S4']);
    assert.equal(completedMetadata.updatedSlotId, 'S4');
    assert.equal(completedMetadata.stateCount, 4);
    assert.equal(completedMetadata.variantCount, undefined);
    assert.equal(completedMetadata.draftEphemeral, false);

    const metadata = JSON.parse(designDb.prepare('SELECT metadata_json FROM design_artifacts WHERE id = ?').get(initial.artifact.id).metadata_json);
    assert.deepEqual(metadata.slotIds, ['S1', 'S2', 'S3', 'S4']);
    assert.equal(metadata.layoutMode, 'states');
    assert.equal(metadata.stateCount, 4);
    assert.equal(metadata.variantCount, undefined);
    assert.equal(metadata.updatedSlotId, 'S4');
    assert.equal(metadata.continuityReference.slotId, 'A6');
  } finally {
    designDb.close();
  }
});

test('spore-design draft slots preserve selected option style when expanding into states', async () => {
  const calls = [];
  const fakeAgent = {
    async processMessage(opts) {
      calls.push(opts);
      const batchSlotIds = Array.from(opts.content.matchAll(/^\d+\.\s+([A-Z]\d+):/gm), match => match[1]);
      if (batchSlotIds.length) {
        return {
          text: JSON.stringify({
            slots: batchSlotIds.map(slotId => ({
              slotId,
              title: `${slotId} Warm Studio state`,
              summary: `Warm Studio state for ${slotId}.`,
              html: `<section class="warm-studio-shell warm-state-${slotId.toLowerCase()}"><style>.warm-studio-shell{width:100%;height:100%;background:#f5f0eb;color:#2a2520;font-family:Inter,Arial,sans-serif;border-radius:24px;box-shadow:0 18px 42px rgba(42,37,32,.14);display:grid;grid-template-columns:260px 1fr;gap:24px;padding:28px}.warm-chat{background:rgba(255,255,255,.72);border:1px solid rgba(42,37,32,.14);border-radius:18px;padding:18px}.warm-canvas{border:1px solid #c46a3d;border-radius:22px;background:#fffaf2;display:grid;place-items:center;font-size:44px}</style><aside class="warm-chat">Assistant studio</aside><main class="warm-canvas">${slotId}</main></section>`,
            })),
          }),
        };
      }
      const slotId = /Assigned slot:\s*([A-Z]\d+)/.exec(opts.content)?.[1] || 'S1';
      return {
        text: JSON.stringify({
          slotId,
          title: `${slotId} Warm Studio state`,
          summary: `Warm Studio state for ${slotId}.`,
          html: `<section class="warm-studio-shell warm-state-${slotId.toLowerCase()}"><style>.warm-studio-shell{width:100%;height:100%;background:#f5f0eb;color:#2a2520;font-family:Inter,Arial,sans-serif;border-radius:24px;box-shadow:0 18px 42px rgba(42,37,32,.14);display:grid;grid-template-columns:260px 1fr;gap:24px;padding:28px}.warm-chat{background:rgba(255,255,255,.72);border:1px solid rgba(42,37,32,.14);border-radius:18px;padding:18px}.warm-canvas{border:1px solid #c46a3d;border-radius:22px;background:#fffaf2;display:grid;place-items:center;font-size:44px}</style><aside class="warm-chat">Assistant studio</aside><main class="warm-canvas">${slotId}</main></section>`,
        }),
      };
    },
  };
  const { manager, registry } = await setup({ appContext: { agent: fakeAgent } });

  const createRoute = manager.resolveWebRoute('POST', '/api/plugins/spore-design/projects');
  const createRes = resCapture();
  await createRoute.handler(jsonReq({ name: 'Continuity Slots Project', brief: 'Expand a selected option into coherent app states.' }), createRes, {
    urlPath: '/api/plugins/spore-design/projects',
    user: 'tester',
    auth: { role: 'creator' },
  });
  const slug = JSON.parse(createRes.body).project.slug;

  const initial = await manager.executePluginTool('patch_design_board', {
    projectSlug: slug,
    title: 'AI Assistant Directions',
    canvasTitle: 'AI Assistant Directions',
    layoutMode: 'options',
    slotAspectRatio: '16 / 9',
    slots: [
      {
        id: 'A1',
        title: 'Warm Studio',
        summary: 'Cream ceramic AI design studio with rust accent, frosted left chat, and central framed canvas.',
        html: '<section class="warm-studio-shell"><style>.warm-studio-shell{width:100%;height:100%;background:#f5f0eb;color:#2a2520;font-family:Inter,Arial,sans-serif;border-radius:24px;box-shadow:0 18px 42px rgba(42,37,32,.14);display:grid;grid-template-columns:260px 1fr;gap:24px;padding:28px}.warm-chat{background:rgba(255,255,255,.72);border:1px solid rgba(42,37,32,.14);border-radius:18px;padding:18px}.warm-canvas{border:1px solid #c46a3d;border-radius:22px;background:#fffaf2;display:grid;place-items:center;font-size:44px}</style><aside class="warm-chat">Assistant studio</aside><main class="warm-canvas">A1</main></section>',
      },
      {
        id: 'A2',
        title: 'Noir Console',
        summary: 'High contrast terminal-like control room with neon graph strips.',
        html: '<section class="noir-console"><style>.noir-console{width:100%;height:100%;background:#08090a;color:#e8ff88;font-family:IBM Plex Mono,monospace;display:grid;place-items:center}</style>A2</section>',
      },
    ],
  }, {
    platform: 'web',
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: slug },
    designContext: { projectSlug: slug },
  });

  const result = await manager.executePluginTool('draft_design_board', {
    artifactId: initial.artifact.id,
    sourceSlotId: 'A1',
    request: 'I like A1. Expand it into four app states.',
    sharedBrief: 'Expand Warm Studio into welcome and active creation states while preserving the selected visual system.',
    canvasTitle: 'Warm Studio Expanded States',
    slotAspectRatio: '16 / 9',
    maxConcurrency: 2,
    slots: [
      { id: 'S1', direction: 'Welcome state for the same Warm Studio assistant design.' },
      { id: 'S2', direction: 'Active creation state for the same Warm Studio assistant design.' },
    ],
  }, {
    platform: 'web',
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: slug },
    designContext: {
      projectSlug: slug,
      currentArtifactId: initial.artifact.id,
      currentVersionId: initial.version.id,
    },
  });

  assert.equal(result.targetArtifactId, initial.artifact.id);
  assert.equal(result.liveArtifact.artifactId, initial.artifact.id);
  assert.equal(result.executionMode, 'hybrid');
  assert.equal(calls.length, 1);
  assert.equal(calls.every(call => /STYLE CONTINUITY CONTRACT/.test(call.content)), true);
  assert.equal(calls.every(call => /STATE FAMILY LOCK/.test(call.content)), true);
  assert.equal(calls.every(call => /Reference artboard: A1 - Warm Studio/.test(call.content)), true);
  assert.equal(calls.every(call => /warm-studio-shell/.test(call.content)), true);
  assert.equal(calls.every(call => /Copy the reference shell\/scaffold/.test(call.content)), true);
  assert.equal(calls.every(call => /same artboard coordinate system/.test(call.content)), true);
  assert.equal(calls.every(call => /selected design/.test(call.content)), true);
  assert.equal(calls.every(call => /not a separate option|fresh option direction/.test(call.content)), true);
  assert.match(calls[0].content, /hybrid state-family worker/i);
  assert.match(calls[0].content, /Execution mode: hybrid/);

  const designDb = new DatabaseSync(registry.getDbPath(slug));
  try {
    const metadata = JSON.parse(designDb.prepare('SELECT metadata_json FROM design_artifacts WHERE id = ?').get(initial.artifact.id).metadata_json);
    assert.deepEqual(metadata.slotIds, ['S1', 'S2']);
    assert.equal(metadata.slots.some(slot => slot.id === 'A1' || slot.id === 'A2'), false);
    assert.equal(metadata.continuityReference.slotId, 'A1');
    assert.equal(metadata.continuityReference.title, 'Warm Studio');
    assert.equal(metadata.layoutMode, 'states');
  } finally {
    designDb.close();
  }

  const revision = await manager.executePluginTool('draft_design_board', {
    artifactId: initial.artifact.id,
    request: 'Make S2 more focused, but keep the same A1 visual system.',
    sharedBrief: 'Revise the active creation state without changing the selected Warm Studio direction.',
    slotAspectRatio: '16 / 9',
    slots: [
      { id: 'S2', direction: 'Focused active creation state for the same Warm Studio assistant design.' },
    ],
  }, {
    platform: 'web',
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: slug },
    designContext: {
      projectSlug: slug,
      currentArtifactId: initial.artifact.id,
      currentVersionId: result.liveArtifact.versionId,
    },
  });

  assert.equal(revision.targetArtifactId, initial.artifact.id);
  assert.equal(revision.liveArtifact.artifactId, initial.artifact.id);
  assert.equal(calls.length, 2);
  assert.match(calls[1].content, /Reference artboard: A1 - Warm Studio/);
  assert.match(calls[1].content, /warm-studio-shell/);
  assert.match(calls[1].content, /STATE FAMILY LOCK/);
  assert.match(calls[1].content, /Copy the reference shell\/scaffold/);
  const revisedDb = new DatabaseSync(registry.getDbPath(slug));
  try {
    const metadata = JSON.parse(revisedDb.prepare('SELECT metadata_json FROM design_artifacts WHERE id = ?').get(initial.artifact.id).metadata_json);
    assert.equal(metadata.continuityReference.slotId, 'A1');
    assert.equal(metadata.layoutMode, 'states');
  } finally {
    revisedDb.close();
  }
});

test('spore-design draft slots returns successful workers when one times out', async () => {
  const fakeAgent = {
    async processMessage(opts) {
      const slotId = /Assigned slot:\s*([A-Z]\d+)/.exec(opts.content)?.[1] || 'A1';
      if (slotId === 'A2') {
        return new Promise((resolve, reject) => {
          opts.queueJob.signal.addEventListener('abort', () => reject(opts.queueJob.signal.reason || new Error('aborted')), { once: true });
        });
      }
      return {
        text: JSON.stringify({
          slotId,
          title: `${slotId} option`,
          summary: `Finished direction for ${slotId}.`,
          html: `<svg viewBox="0 0 200 160" role="img" aria-label="${slotId}"><rect width="200" height="160" fill="#123456"/><text x="20" y="84" fill="#f7f1e0">${slotId}</text></svg>`,
          sourceAssetIds: ['asset-test'],
        }),
      };
    },
  };
  const { manager, registry } = await setup({ appContext: { agent: fakeAgent } });

  const createRoute = manager.resolveWebRoute('POST', '/api/plugins/spore-design/projects');
  const createRes = resCapture();
  await createRoute.handler(jsonReq({ name: 'Timeout Slots Project', brief: 'Parallelize options.' }), createRes, {
    urlPath: '/api/plugins/spore-design/projects',
    user: 'tester',
    auth: { role: 'creator' },
  });
  const slug = JSON.parse(createRes.body).project.slug;

  const result = await manager.executePluginTool('draft_design_board', {
    request: 'Create two distinct interface options.',
    workerTimeoutMs: 50,
    workerMaxIterations: 4,
    workerMaxToolCalls: 2,
    slots: [
      { id: 'A1', direction: 'Finished option.' },
      { id: 'A2', direction: 'Slow option.' },
    ],
  }, {
    platform: 'web',
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: slug },
    designContext: { projectSlug: slug },
  });

  assert.equal(result.ok, false);
  assert.equal(result.completed, 1);
  assert.equal(result.failed, 1);
  assert.equal(result.workerTimeoutMs, 50);
  assert.equal(result.workerMaxIterations, 4);
  assert.equal(result.workerMaxToolCalls, 2);
  assert.equal(result.slots[0].id, 'A1');
  assert.equal(result.slots[0].html, undefined);
  assert.equal(result.slots[0].htmlChars > 0, true);
  assert.equal(result.failedSlots[0].slotId, 'A2');
  assert.match(result.failedSlots[0].error, /timed out/i);

  const designDb = new DatabaseSync(registry.getDbPath(slug));
  try {
    const metadata = JSON.parse(designDb.prepare('SELECT metadata_json FROM design_artifacts WHERE id = ?').get(result.liveArtifact.artifactId).metadata_json);
    assert.equal(metadata.draftStatus, 'partial');
    assert.equal(metadata.completedSlotCount, 1);
    assert.equal(metadata.failedSlotCount, 1);
  } finally {
    designDb.close();
  }
});

test('spore-design chat persists history and wraps returned media as preview artifacts', async () => {
  let submittedOpts = null;
  const { manager } = await setup({
    tools: {
      _jobQueue: {
        async submitAgentTurn(opts) {
          submittedOpts = opts;
          opts.onStatus?.({ type: 'tool_exec_start', tool: 'generate_image', detail: 'raster reference' });
          opts.onStatus?.({ type: 'tool_exec_done', tool: 'generate_image', durationMs: 12 });
          return {
            text: 'Here is the raster reference: ![reference](/files/logo.png)',
            usage: { input_tokens: 10, output_tokens: 20 },
            toolUsage: { generate_image: 1 },
          };
        },
      },
    },
  });

  const createRoute = manager.resolveWebRoute('POST', '/api/plugins/spore-design/projects');
  const createRes = resCapture();
  await createRoute.handler(jsonReq({ name: 'Logo Project', brief: 'Remake the logo.' }), createRes, {
    urlPath: '/api/plugins/spore-design/projects',
    user: 'tester',
    auth: { role: 'creator' },
  });
  const slug = JSON.parse(createRes.body).project.slug;

  const chatRoute = manager.resolveWebRoute('POST', `/api/plugins/spore-design/projects/${slug}/chat`);
  const chatRes = resCapture();
  const emitted = [];
  const onChange = evt => {
    if (evt?.source === 'spore-design' && evt.graph === slug) emitted.push(evt);
  };
  graphEvents.on('change', onChange);
  try {
    await chatRoute.handler(jsonReq({ content: 'Generate a raster reference image', stream: true }), chatRes, {
      urlPath: `/api/plugins/spore-design/projects/${slug}/chat`,
      user: 'tester',
      auth: { role: 'creator' },
    });
  } finally {
    graphEvents.off('change', onChange);
  }
  assert.equal(chatRes.status, 200);
  assert.equal(chatRes.headers['Content-Type'].includes('application/x-ndjson'), true);
  const events = chatRes.body.trim().split('\n').map(line => JSON.parse(line));
  const done = events.find(e => e.type === 'done');
  assert.ok(done);
  assert.equal(done.project.messages.length, 2);
  assert.equal(done.project.messages[0].role, 'user');
  assert.equal(done.project.messages[1].role, 'assistant');
  assert.doesNotMatch(done.text, /!\[[^\]]*]\(/);
  assert.doesNotMatch(done.project.messages[1].text, /!\[[^\]]*]\(/);
  assert.equal(done.project.artifacts.length, 1);
  assert.match(done.project.artifacts[0].versions[0].html, /spore-design-slot-canvas/);
  assert.equal(done.project.artifacts[0].metadata.slotCanvas, true);
  assert.deepEqual(done.project.artifacts[0].metadata.slotIds, ['A1']);
  assert.equal(submittedOpts.trigger, 'dm');
  assert.equal(submittedOpts.promptMode, 'design');
  assert.match(submittedOpts.sessionKey, /^design:design-project-[a-f0-9]+:tester$/);
  assert.deepEqual(submittedOpts.allowedTools, registerSporeDesign._internals.DESIGN_CHAT_TOOLS);
  assert.equal(submittedOpts.allowedTools.includes('write_file'), false);
  assert.equal(submittedOpts.allowedTools.includes('exec'), false);
  assert.equal(submittedOpts.allowedTools.includes('browser'), false);
  assert.equal(emitted.some(evt => evt.op === 'design:started'), true);
  assert.equal(emitted.some(evt => evt.op === 'design:tool_exec_start' && evt.tool === 'generate_image'), true);
  assert.equal(emitted.some(evt => evt.op === 'design:tool_exec_done' && evt.tool === 'patch_design_board'), true);
  assert.equal(emitted.some(evt => evt.op === 'design:done'), true);
  assert.equal(emitted.every(evt => evt.sessionKey === submittedOpts.sessionKey), true);
});

test('spore-design chat does not wrap referenced project asset urls as generated media', async () => {
  const { manager } = await setup({
    tools: {
      _jobQueue: {
        async submitAgentTurn() {
          return {
            text: [
              'Brand marks:',
              '| Asset | URL |',
              '|---|---|',
              '| v-mark | `/files/design/projects/design-project-test/assets/batch/static/v-mark.svg` |',
              '| scatter | /files/design/projects/design-project-test/assets/batch/static/scatter-mark.svg |',
            ].join('\n'),
            toolUsage: null,
          };
        },
      },
    },
  });

  const createRoute = manager.resolveWebRoute('POST', '/api/plugins/spore-design/projects');
  const createRes = resCapture();
  await createRoute.handler(jsonReq({ name: 'Asset Reference Project', brief: 'Use existing brand marks.' }), createRes, {
    urlPath: '/api/plugins/spore-design/projects',
    user: 'tester',
    auth: { role: 'creator' },
  });
  const slug = JSON.parse(createRes.body).project.slug;

  const chatRoute = manager.resolveWebRoute('POST', `/api/plugins/spore-design/projects/${slug}/chat`);
  const chatRes = resCapture();
  await chatRoute.handler(jsonReq({ content: 'summarize assets', stream: false }), chatRes, {
    urlPath: `/api/plugins/spore-design/projects/${slug}/chat`,
    user: 'tester',
    auth: { role: 'creator' },
  });

  assert.equal(chatRes.status, 200);
  const done = JSON.parse(chatRes.body);
  assert.equal(done.project.artifacts.length, 0);
  assert.equal(registerSporeDesign._internals.mediaPreviewToolWasUsed(null), false);
  assert.equal(registerSporeDesign._internals.mediaPreviewToolWasUsed({ generate_design_image: 1 }), true);
});

test('spore-design chat does not hard-force draft_design_board for ordinary visual requests', async () => {
  let submitCalls = 0;
  const { manager, registry } = await setup({
    tools: {
      _jobQueue: {
        async submitAgentTurn(opts) {
          submitCalls += 1;
          if (submitCalls === 1) {
            assert.equal(opts.forceToolName, null);
            return {
              text: 'I need to read A2 first, then I will call draft_design_board.',
              toolUsage: null,
            };
          }
          assert.equal(opts.forceToolName, 'draft_design_board');
          return {
            text: 'Drafted the brand kit on the canvas.',
            toolUsage: { draft_design_board: 1 },
          };
        },
      },
    },
  });

  const createRoute = manager.resolveWebRoute('POST', '/api/plugins/spore-design/projects');
  const createRes = resCapture();
  await createRoute.handler(jsonReq({ name: 'Selected Brand Project', brief: 'Build brand systems from selected options.' }), createRes, {
    urlPath: '/api/plugins/spore-design/projects',
    user: 'tester',
    auth: { role: 'creator' },
  });
  const slug = JSON.parse(createRes.body).project.slug;
  const ctx = {
    platform: 'web',
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: slug },
    designContext: { projectSlug: slug },
  };

  const source = await manager.executePluginTool('patch_design_board', {
    title: 'Logo Directions',
    canvasTitle: 'Logo Directions',
    layoutMode: 'options',
    slotAspectRatio: '1 / 1',
    slots: [
      {
        id: 'A1',
        title: 'Matrix Code Rain',
        summary: 'Green code-rain symbol option.',
        html: '<svg viewBox="0 0 200 200" role="img" aria-label="A1"><rect width="200" height="200" fill="#06130d"/></svg>',
      },
      {
        id: 'A2',
        title: 'CRT Phosphor V-Mark',
        summary: 'Phosphor green V mark with terminal glow and dark CRT base.',
        html: '<svg viewBox="0 0 200 200" role="img" aria-label="A2"><rect width="200" height="200" fill="#080b10"/><path d="M40 48 L100 152 L160 48" fill="none" stroke="#d8ff5f" stroke-width="20" stroke-linecap="round"/></svg>',
      },
    ],
  }, ctx);

  const chatRoute = manager.resolveWebRoute('POST', `/api/plugins/spore-design/projects/${slug}/chat`);
  const chatRes = resCapture();
  await chatRoute.handler(jsonReq({
    content: 'make a brand kit for a company called Vibe Coalition using A2 as logo and inspiration',
    selectedArtifactId: source.artifact.id,
    selectedVersionId: source.version.id,
    stream: false,
  }), chatRes, {
    urlPath: `/api/plugins/spore-design/projects/${slug}/chat`,
    user: 'tester',
    auth: { role: 'creator' },
  });

  assert.equal(chatRes.status, 200);
  const payload = JSON.parse(chatRes.body);
  assert.equal(payload.ok, true);
  assert.match(payload.message.text, /Drafted the brand kit/i);
  assert.equal(payload.forcedToolFailure, undefined);
  assert.equal(submitCalls, 2);
  assert.equal(payload.statuses.some(evt => evt.type === 'tool_retry' && evt.tool === 'draft_design_board'), true);

  const designDb = new DatabaseSync(registry.getDbPath(slug));
  try {
    const artifactRows = designDb.prepare('SELECT id, title, metadata_json FROM design_artifacts ORDER BY created_at ASC').all();
    assert.equal(artifactRows.length, 1);
    assert.equal(artifactRows[0].id, source.artifact.id);
  } finally {
    designDb.close();
  }
});

test('spore-design selected object edits patch objects without allowing full-board drafting', async () => {
  let submittedOpts = null;
  const { manager } = await setup({
    tools: {
      _jobQueue: {
        async submitAgentTurn(opts) {
          submittedOpts = opts;
          return {
            text: 'Patched the selected object.',
            usage: { input_tokens: 3, output_tokens: 4 },
            toolUsage: { patch_design_object: 1 },
          };
        },
      },
    },
  });

  const createRoute = manager.resolveWebRoute('POST', '/api/plugins/spore-design/projects');
  const createRes = resCapture();
  await createRoute.handler(jsonReq({ name: 'Object Edit Project', brief: 'Edit selected objects.' }), createRes, {
    urlPath: '/api/plugins/spore-design/projects',
    user: 'tester',
    auth: { role: 'creator' },
  });
  const slug = JSON.parse(createRes.body).project.slug;
  const chatRoute = manager.resolveWebRoute('POST', `/api/plugins/spore-design/projects/${slug}/chat`);
  const chatRes = resCapture();
  await chatRoute.handler(jsonReq({
    content: 'can you make it animated',
    selectedSlot: {
      action: 'object-edit',
      artboardId: 'A3',
      artifactId: 'artifact-test',
      selectedObject: {
        objectId: 'logo',
        tagName: 'img',
        html: '<img id="logo" class="a3-vmark" src="/files/logo.svg" alt="Logo"/>',
      },
      artboardHtml: '<main data-spore-edit-surface="A3"><img id="logo" class="a3-vmark" src="/files/logo.svg" alt="Logo"/></main>',
    },
    stream: false,
  }), chatRes, {
    urlPath: `/api/plugins/spore-design/projects/${slug}/chat`,
    user: 'tester',
    auth: { role: 'creator' },
  });

  assert.equal(chatRes.status, 200);
  assert.equal(submittedOpts.forceToolName, 'patch_design_object');
  assert.equal(submittedOpts.allowedTools.includes('patch_design_object'), true);
  assert.equal(submittedOpts.allowedTools.includes('draft_design_board'), false);
  assert.equal(submittedOpts.allowedTools.includes('patch_design_board'), false);
  assert.equal(submittedOpts.designContext.selectedObjectEdit, true);
  assert.equal(submittedOpts.designContext.selectedObjectNeedsAssetLookup, false);
  assert.equal(submittedOpts.designContext.selectedSlotId, 'A3');
  assert.match(submittedOpts.content, /CURRENT SELECTED DESIGN OBJECT/);
  assert.match(submittedOpts.content, /do not call draft_design_board/i);

  const assetLookupRes = resCapture();
  await chatRoute.handler(jsonReq({
    content: 'replace this with the svg version and animate the dots',
    selectedSlot: {
      action: 'object-edit',
      artboardId: 'A3',
      artifactId: 'artifact-test',
      selectedObject: {
        objectId: 'logo',
        tagName: 'img',
        attributes: {
          id: 'logo',
          class: 'a3-vmark',
          src: `/files/design/projects/${slug}/assets/batch-1/v-mark.svg`,
        },
        html: `<img id="logo" class="a3-vmark" src="/files/design/projects/${slug}/assets/batch-1/v-mark.svg" alt="Logo"/>`,
      },
      artboardHtml: `<main data-spore-edit-surface="A3"><img id="logo" class="a3-vmark" src="/files/design/projects/${slug}/assets/batch-1/v-mark.svg" alt="Logo"/></main>`,
    },
    stream: false,
  }), assetLookupRes, {
    urlPath: `/api/plugins/spore-design/projects/${slug}/chat`,
    user: 'tester',
    auth: { role: 'creator' },
  });

  assert.equal(assetLookupRes.status, 200);
  assert.equal(submittedOpts.forceToolName, null);
  assert.equal(submittedOpts.allowedTools.includes('patch_design_object'), true);
  assert.equal(submittedOpts.allowedTools.includes('inspect_design_asset'), true);
  assert.equal(submittedOpts.allowedTools.includes('draft_design_board'), false);
  assert.equal(submittedOpts.allowedTools.includes('patch_design_board'), false);
  assert.equal(submittedOpts.designContext.selectedObjectEdit, true);
  assert.equal(submittedOpts.designContext.selectedObjectNeedsAssetLookup, true);
  assert.match(submittedOpts.content, /selected object source asset\/url/i);

  const multiRes = resCapture();
  await chatRoute.handler(jsonReq({
    content: 'make these brighter',
    selectedSlot: {
      action: 'object-edit',
      artboardId: 'A3',
      artifactId: 'artifact-test',
      selectedObject: {
        objectId: 'multi:logo,caption',
        kind: 'multi-selection',
        label: '2 selected objects',
        selectedObjects: [
          { objectId: 'logo', tagName: 'svg', html: '<svg id="logo"><circle cx="5" cy="5" r="5"/></svg>' },
          { objectId: 'caption', tagName: 'p', html: '<p id="caption">Caption</p>' },
        ],
      },
      selectedObjects: [
        { objectId: 'logo', tagName: 'svg', html: '<svg id="logo"><circle cx="5" cy="5" r="5"/></svg>' },
        { objectId: 'caption', tagName: 'p', html: '<p id="caption">Caption</p>' },
      ],
      artboardHtml: '<main data-spore-edit-surface="A3"><svg id="logo"><circle cx="5" cy="5" r="5"/></svg><p id="caption">Caption</p></main>',
    },
    stream: false,
  }), multiRes, {
    urlPath: `/api/plugins/spore-design/projects/${slug}/chat`,
    user: 'tester',
    auth: { role: 'creator' },
  });

  assert.equal(multiRes.status, 200);
  assert.equal(submittedOpts.forceToolName, 'patch_design_object');
  assert.equal(submittedOpts.allowedTools.includes('patch_design_object'), true);
  assert.equal(submittedOpts.allowedTools.includes('patch_design_board'), false);
  assert.equal(submittedOpts.designContext.selectedObjects.length, 2);
  assert.match(submittedOpts.content, /selected object count: 2/i);
  assert.match(submittedOpts.content, /objectPatches/i);
});

test('spore-design selected artboard direct edits are scoped to that artboard only', async () => {
  const calls = [];
  const fakeAgent = {
    async processMessage(opts) {
      calls.push(opts);
      return {
        text: JSON.stringify({
          artboardId: 'S1',
          title: 'S1 fixed',
          summary: 'Contrast fixed for S1 only.',
          html: '<svg viewBox="0 0 200 160"><rect width="200" height="160" fill="#f7f1e0"/><text x="20" y="84" fill="#111">S1 fixed</text></svg>',
        }),
        toolUsage: {},
      };
    },
  };
  let submittedOpts = null;
  const { manager, registry } = await setup({
    appContext: { agent: fakeAgent },
    tools: {
      _jobQueue: {
        async submitAgentTurn(opts) {
          submittedOpts = opts;
          return { text: 'Updated S1 only.', toolUsage: { draft_design_board: 1 } };
        },
      },
    },
  });

  const createRoute = manager.resolveWebRoute('POST', '/api/plugins/spore-design/projects');
  const createRes = resCapture();
  await createRoute.handler(jsonReq({ name: 'Scoped Artboard Project', brief: 'Direct fixes should stay scoped.' }), createRes, {
    urlPath: '/api/plugins/spore-design/projects',
    user: 'tester',
    auth: { role: 'creator' },
  });
  const slug = JSON.parse(createRes.body).project.slug;
  const ctx = {
    platform: 'web',
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: slug },
    designContext: { projectSlug: slug },
  };
  const initial = await manager.executePluginTool('patch_design_board', {
    title: 'State Board',
    canvasTitle: 'State Board',
    layoutMode: 'states',
    slots: ['S1', 'S2', 'S6'].map(id => ({
      id,
      title: `${id} original`,
      html: `<svg viewBox="0 0 200 160"><rect width="200" height="160" fill="#111"/><text x="20" y="84" fill="#111">${id} original</text></svg>`,
    })),
  }, ctx);

  const chatRoute = manager.resolveWebRoute('POST', `/api/plugins/spore-design/projects/${slug}/chat`);
  const chatRes = resCapture();
  await chatRoute.handler(jsonReq({
    content: 'redesign S1 to improve the black logo contrast',
    selectedArtifactId: initial.artifact.id,
    selectedVersionId: initial.version.id,
    selectedSlot: {
      action: 'selected',
      artboardId: 'S1',
      artifactId: initial.artifact.id,
      versionId: initial.version.id,
      title: 'S1 original',
    },
    stream: false,
  }), chatRes, {
    urlPath: `/api/plugins/spore-design/projects/${slug}/chat`,
    user: 'tester',
    auth: { role: 'creator' },
  });
  assert.equal(chatRes.status, 200);
  assert.equal(submittedOpts.forceToolName, 'draft_design_board');
  assert.equal(submittedOpts.designContext.selectedArtboardEdit, true);
  assert.equal(submittedOpts.designContext.selectedArtboardId, 'S1');

  const scoped = await manager.executePluginTool('draft_design_board', {
    artifactId: initial.artifact.id,
    request: 'fix the black logo on the black background',
    artboards: [
      { id: 'S1', direction: 'Fix S1 contrast.' },
      { id: 'S2', direction: 'Do not touch S2.' },
      { id: 'S6', direction: 'Do not touch S6.' },
    ],
  }, {
    ...ctx,
    designContext: {
      ...ctx.designContext,
      currentArtifactId: initial.artifact.id,
      selectedSlotId: 'S1',
      selectedArtboardId: 'S1',
      selectedArtboardEdit: true,
      selectedSlot: { slotId: 'S1', artboardId: 'S1', artifactId: initial.artifact.id, title: 'S1 original' },
    },
  });
  assert.equal(scoped.ok, true);
  assert.equal(scoped.requested, 1);
  assert.deepEqual(scoped.artboards.map(artboard => artboard.id), ['S1']);
  assert.equal(calls.length, 1);
  assert.match(calls[0].content, /Assigned slot:\s*S1/);
  assert.doesNotMatch(calls[0].content, /Assigned slot:\s*S2/);
  assert.doesNotMatch(calls[0].content, /Assigned slot:\s*S6/);

  const designDb = new DatabaseSync(registry.getDbPath(slug));
  try {
    const latest = designDb.prepare('SELECT metadata_json FROM design_artifact_versions WHERE artifact_id = ? ORDER BY created_at DESC LIMIT 1').get(initial.artifact.id);
    const metadata = JSON.parse(latest.metadata_json);
    assert.match(metadata.artboards.find(slot => slot.id === 'S1').html, /S1 fixed/);
    assert.match(metadata.artboards.find(slot => slot.id === 'S2').html, /S2 original/);
    assert.match(metadata.artboards.find(slot => slot.id === 'S6').html, /S6 original/);
  } finally {
    designDb.close();
  }
});

test('spore-design targeted board patches preserve existing artboard geometry', async () => {
  const { manager, registry } = await setup();

  const createRoute = manager.resolveWebRoute('POST', '/api/plugins/spore-design/projects');
  const createRes = resCapture();
  await createRoute.handler(jsonReq({ name: 'Geometry Preserve Project', brief: 'Mobile state boards.' }), createRes, {
    urlPath: '/api/plugins/spore-design/projects',
    user: 'tester',
    auth: { role: 'creator' },
  });
  const slug = JSON.parse(createRes.body).project.slug;
  const ctx = {
    platform: 'web',
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: slug },
    designContext: { projectSlug: slug },
  };
  const initial = await manager.executePluginTool('patch_design_board', {
    title: 'Mobile States',
    canvasTitle: 'Mobile States',
    layoutMode: 'states',
    artboards: [
      {
        id: 'S1',
        title: 'Welcome',
        aspectRatio: '9 / 16',
        width: 608,
        height: 1080,
        html: '<main class="welcome">Welcome</main>',
        css: '.welcome{width:100%;height:100%;background:#f4f1ea}',
      },
      {
        id: 'S2',
        title: 'Login',
        aspectRatio: '9 / 16',
        width: 608,
        height: 1080,
        html: '<main class="login">Login</main>',
        css: '.login{width:100%;height:100%;background:#f4f1ea}',
      },
    ],
  }, ctx);

  await manager.executePluginTool('patch_design_board', {
    artifactId: initial.artifact.id,
    artboards: [{
      id: 'S1',
      title: 'Welcome animated',
      html: '<main class="welcome animated">Welcome animated</main>',
      css: '.welcome{width:100%;height:100%;background:#f4f1ea}.animated{color:#0e0e0e}',
      js: 'window.__welcomeAnimated = true;',
    }],
  }, ctx);

  const designDb = new DatabaseSync(registry.getDbPath(slug));
  try {
    const row = designDb.prepare('SELECT project_json, metadata_json FROM design_artifact_versions WHERE artifact_id = ? ORDER BY created_at DESC LIMIT 1').get(initial.artifact.id);
    const metadata = JSON.parse(row.metadata_json);
    const projectJson = JSON.parse(row.project_json);
    const metaS1 = metadata.artboards.find(artboard => artboard.id === 'S1');
    const metaS2 = metadata.artboards.find(artboard => artboard.id === 'S2');
    const projectS1 = projectJson.spore.artboards.find(artboard => artboard.id === 'S1');
    assert.equal(metaS1.aspectRatio, '9 / 16');
    assert.equal(metaS1.width, 608);
    assert.equal(metaS1.height, 1080);
    assert.equal(projectS1.aspectRatio, '9 / 16');
    assert.equal(projectS1.width, 608);
    assert.equal(projectS1.height, 1080);
    assert.equal(metaS2.aspectRatio, '9 / 16');
    assert.match(metaS1.html, /Welcome animated/);
  } finally {
    designDb.close();
  }
});

test('spore-design stale placeholder artboard selection does not force board edits', async () => {
  let submittedOpts = null;
  const { manager } = await setup({
    tools: {
      _jobQueue: {
        async submitAgentTurn(opts) {
          submittedOpts = opts;
          return { text: 'They can be animated, but this is an answer rather than a board edit.', toolUsage: {} };
        },
      },
    },
  });

  const createRoute = manager.resolveWebRoute('POST', '/api/plugins/spore-design/projects');
  const createRes = resCapture();
  await createRoute.handler(jsonReq({ name: 'Placeholder Selection Project', brief: 'Questions should not mutate boards.' }), createRes, {
    urlPath: '/api/plugins/spore-design/projects',
    user: 'tester',
    auth: { role: 'creator' },
  });
  const slug = JSON.parse(createRes.body).project.slug;
  const ctx = {
    platform: 'web',
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: slug },
    designContext: { projectSlug: slug },
  };
  const initial = await manager.executePluginTool('patch_design_board', {
    title: 'Animation Options',
    canvasTitle: 'Animation Options',
    layoutMode: 'options',
    slots: [{
      id: 'A1',
      title: 'Option one',
      html: '<section class="option-one">Option one</section>',
      css: '.option-one{color:#111}',
    }],
  }, ctx);

  const chatRoute = manager.resolveWebRoute('POST', `/api/plugins/spore-design/projects/${slug}/chat`);
  const chatRes = resCapture();
  await chatRoute.handler(jsonReq({
    content: 'are they supposed to be animated?',
    selectedArtifactId: initial.artifact.id,
    selectedVersionId: initial.version.id,
    selectedSlot: {
      action: 'selected',
      artboardId: 'SLOT',
      artifactId: initial.artifact.id,
      versionId: initial.version.id,
    },
    stream: false,
  }), chatRes, {
    urlPath: `/api/plugins/spore-design/projects/${slug}/chat`,
    user: 'tester',
    auth: { role: 'creator' },
  });

  assert.equal(chatRes.status, 200);
  assert.equal(submittedOpts.forceToolName, null);
  assert.equal(submittedOpts.designContext.selectedSlot, null);
  assert.equal(submittedOpts.designContext.selectedArtboardEdit, false);
  assert.doesNotMatch(submittedOpts.content, /artboardId:\s*SLOT/);
});

test('spore-design selected artboard copy/style tweaks use surgical board patch context', async () => {
  let submittedOpts = null;
  const { manager } = await setup({
    tools: {
      _jobQueue: {
        async submitAgentTurn(opts) {
          submittedOpts = opts;
          return { text: 'Changed S2 text only.', toolUsage: { patch_design_board: 1 } };
        },
      },
    },
  });

  const createRoute = manager.resolveWebRoute('POST', '/api/plugins/spore-design/projects');
  const createRes = resCapture();
  await createRoute.handler(jsonReq({ name: 'Surgical Artboard Project', brief: 'Copy edits should preserve layout.' }), createRes, {
    urlPath: '/api/plugins/spore-design/projects',
    user: 'tester',
    auth: { role: 'creator' },
  });
  const slug = JSON.parse(createRes.body).project.slug;
  const ctx = {
    platform: 'web',
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: slug },
    designContext: { projectSlug: slug },
  };
  const initial = await manager.executePluginTool('patch_design_board', {
    title: 'State Board',
    canvasTitle: 'State Board',
    layoutMode: 'states',
    slots: [{
      id: 'S2',
      title: 'Dashboard state',
      html: '<section class="state-shell" style="display:grid;grid-template-columns:240px 1fr;grid-template-rows:auto 1fr"><aside>Navigation</aside><main><h1>Old heading</h1><p>Keep the layout.</p></main></section>',
    }],
  }, ctx);

  const chatRoute = manager.resolveWebRoute('POST', `/api/plugins/spore-design/projects/${slug}/chat`);
  const chatRes = resCapture();
  await chatRoute.handler(jsonReq({
    content: 'change the text in S2 to Welcome back',
    selectedArtifactId: initial.artifact.id,
    selectedVersionId: initial.version.id,
    selectedSlot: {
      action: 'selected',
      artboardId: 'S2',
      artifactId: initial.artifact.id,
      versionId: initial.version.id,
      title: 'Dashboard state',
    },
    stream: false,
  }), chatRes, {
    urlPath: `/api/plugins/spore-design/projects/${slug}/chat`,
    user: 'tester',
    auth: { role: 'creator' },
  });

  assert.equal(chatRes.status, 200);
  assert.equal(submittedOpts.forceToolName, 'patch_design_board');
  assert.equal(submittedOpts.designContext.selectedArtboardEdit, true);
  assert.equal(submittedOpts.designContext.selectedArtboardPatch, true);
  assert.equal(submittedOpts.designContext.selectedArtboardId, 'S2');
  assert.match(submittedOpts.content, /surgical selected-artboard patch/i);
  assert.match(submittedOpts.content, /current artboard HTML excerpt/i);
  assert.match(submittedOpts.content, /grid-template-columns:240px 1fr/);
  assert.match(submittedOpts.content, /Do not call draft_design_board/i);

  const animateRes = resCapture();
  await chatRoute.handler(jsonReq({
    content: 'animate the dots in S2',
    selectedArtifactId: initial.artifact.id,
    selectedVersionId: initial.version.id,
    selectedSlot: {
      action: 'selected',
      artboardId: 'S2',
      artifactId: initial.artifact.id,
      versionId: initial.version.id,
      title: 'Dashboard state',
    },
    stream: false,
  }), animateRes, {
    urlPath: `/api/plugins/spore-design/projects/${slug}/chat`,
    user: 'tester',
    auth: { role: 'creator' },
  });

  assert.equal(animateRes.status, 200);
  assert.equal(submittedOpts.forceToolName, 'patch_design_board');
  assert.equal(submittedOpts.designContext.selectedArtboardPatch, true);
  assert.match(submittedOpts.content, /surgical selected-artboard patch/i);
  assert.match(submittedOpts.content, /Do not call draft_design_board/i);
});

test('spore-design object patch inlines the exact selected SVG asset instead of model redraws', async () => {
  const { manager } = await setup();

  const createRoute = manager.resolveWebRoute('POST', '/api/plugins/spore-design/projects');
  const createRes = resCapture();
  await createRoute.handler(jsonReq({ name: 'Inline SVG Project', brief: 'Use exact uploaded marks.' }), createRes, {
    urlPath: '/api/plugins/spore-design/projects',
    user: 'tester',
    auth: { role: 'creator' },
  });
  const slug = JSON.parse(createRes.body).project.slug;

  const sourceSvg = [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 245 245">',
    '<circle cx="25" cy="25" r="8" fill="#111"/>',
    '<circle cx="80" cy="80" r="10" fill="#111"/>',
    '<circle cx="160" cy="160" r="12" fill="#111"/>',
    '</svg>',
  ].join('');
  const assetRoute = manager.resolveWebRoute('POST', `/api/plugins/spore-design/projects/${slug}/assets`);
  const assetRes = resCapture();
  await assetRoute.handler(jsonReq({
    files: [{
      id: 'asset-vmark',
      name: 'v-mark.svg',
      mimeType: 'image/svg+xml',
      data: Buffer.from(sourceSvg).toString('base64'),
    }],
  }), assetRes, {
    urlPath: `/api/plugins/spore-design/projects/${slug}/assets`,
    user: 'tester',
    auth: { role: 'creator' },
  });
  assert.equal(assetRes.status, 200);
  const asset = JSON.parse(assetRes.body).assets[0];
  const assetUrl = `/files/design/projects/${slug}/${asset.path}`;
  const selectedHtml = `<img id="logo" class="a3-vmark" src="${assetUrl}" alt="V mark"/>`;
  const artboardHtml = `<main data-spore-edit-surface="A3">${selectedHtml}<p>Keep this surrounding copy</p></main>`;
  const ctx = {
    platform: 'web',
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: slug },
    designContext: { projectSlug: slug },
  };
  const initial = await manager.executePluginTool('patch_design_board', {
    title: 'Logo Motion Board',
    summary: 'Initial uploaded SVG image object.',
    layoutMode: 'options',
    artboards: [{
      id: 'A3',
      title: 'Logo Reveal',
      html: artboardHtml,
      width: 900,
      height: 620,
      aspectRatio: '9 / 6',
    }],
  }, ctx);
  assert.ok(initial.artifact.id);

  const patched = await manager.executePluginTool('patch_design_object', {
    artifactId: initial.artifact.id,
    artboardId: 'A3',
    objectId: 'logo',
    replacementHtml: '<svg id="logo" class="a3-vmark" viewBox="0 0 20 20"><circle cx="10" cy="10" r="8"/></svg>',
    css: '.a3-vdot{opacity:0;transform-origin:center}',
    sourceAssetIds: [asset.id],
    changeSummary: 'Inline exact uploaded SVG and prepare dot animation.',
  }, {
    ...ctx,
    designContext: {
      ...ctx.designContext,
      currentArtifactId: initial.artifact.id,
      selectedSlotId: 'A3',
      selectedSlotAction: 'object-edit',
      selectedObjectEdit: true,
      selectedObjectNeedsAssetLookup: true,
      selectedSlot: {
        action: 'object-edit',
        slotId: 'A3',
        artboardId: 'A3',
        artifactId: initial.artifact.id,
        selectedObject: {
          objectId: 'logo',
          tagName: 'img',
          attributes: { id: 'logo', class: 'a3-vmark', src: assetUrl, alt: 'V mark' },
          html: selectedHtml,
        },
        artboardHtml,
      },
    },
  });

  assert.equal(patched.objectPatch.inlinedSourceSvg, true);
  assert.equal(patched.objectPatch.sourceAssetId, asset.id);
  const inspected = await manager.executePluginTool('inspect_design_board', {
    artifactId: initial.artifact.id,
  }, ctx);
  const artboard = inspected.projectJson.spore.artboards.find(item => item.id === 'A3');
  assert.match(artboard.html, /data-spore-source-asset-id="asset-vmark"/);
  assert.match(artboard.html, /data-spore-source-asset-url=/);
  assert.match(artboard.html, /class="[^"]*spore-svg-dot[^"]*a3-vdot/);
  assert.match(artboard.html, /cx="25"/);
  assert.match(artboard.html, /cx="80"/);
  assert.match(artboard.html, /cx="160"/);
  assert.doesNotMatch(artboard.html, /viewBox="0 0 20 20"/);
  assert.match(artboard.html, /Keep this surrounding copy/);
});

test('spore-design object patch applies inline stylePatch for simple selected object edits', async () => {
  const { manager } = await setup();

  const createRoute = manager.resolveWebRoute('POST', '/api/plugins/spore-design/projects');
  const createRes = resCapture();
  await createRoute.handler(jsonReq({ name: 'Object Style Patch Project', brief: 'Selected object style edits.' }), createRes, {
    urlPath: '/api/plugins/spore-design/projects',
    user: 'tester',
    auth: { role: 'creator' },
  });
  const slug = JSON.parse(createRes.body).project.slug;
  const selectedHtml = '<div id="panel" class="hero-panel" style="position:absolute;left:20px;top:30px;width:180px;height:90px;border:4px solid #000;border-radius:12px;background:#f8f4ec">Panel</div>';
  const artboardHtml = `<main data-spore-edit-surface="S2">${selectedHtml}<p id="caption">Keep this copy</p></main>`;
  const ctx = {
    platform: 'web',
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: slug },
    designContext: { projectSlug: slug },
  };
  const initial = await manager.executePluginTool('patch_design_board', {
    title: 'Object Board',
    layoutMode: 'single',
    artboards: [{
      id: 'S2',
      title: 'Panel state',
      html: artboardHtml,
      width: 900,
      height: 620,
    }],
  }, ctx);

  const patched = await manager.executePluginTool('patch_design_object', {
    artifactId: initial.artifact.id,
    artboardId: 'S2',
    objectId: 'panel',
    stylePatch: { border: '0', outline: 'none' },
    changeSummary: 'Remove selected panel border.',
  }, {
    ...ctx,
    designContext: {
      ...ctx.designContext,
      currentArtifactId: initial.artifact.id,
      selectedSlotId: 'S2',
      selectedSlotAction: 'object-edit',
      selectedObjectEdit: true,
      selectedSlot: {
        action: 'object-edit',
        slotId: 'S2',
        artboardId: 'S2',
        artifactId: initial.artifact.id,
        selectedObject: {
          objectId: 'panel',
          tagName: 'div',
          attributes: { id: 'panel', class: 'hero-panel' },
          html: selectedHtml,
        },
        artboardHtml,
      },
    },
  });

  assert.equal(patched.objectPatch.method, 'exact-selected-style-patch');
  const inspected = await manager.executePluginTool('inspect_design_board', {
    artifactId: initial.artifact.id,
  }, ctx);
  const artboard = inspected.projectJson.spore.artboards.find(item => item.id === 'S2');
  assert.match(artboard.html, /id="panel"/);
  assert.match(artboard.html, /border:0/);
  assert.match(artboard.html, /outline:none/);
  assert.match(artboard.html, /border-radius:12px/);
  assert.match(artboard.html, /Keep this copy/);
  assert.doesNotMatch(artboard.html, /border:4px solid #000/);
});

test('spore-design render exports do not replace code artifacts with media wrappers', async () => {
  const { manager } = await setup({
    tools: {
      _jobQueue: {
        async submitAgentTurn(opts) {
          return {
            text: `Rendered export: /files/design/projects/${opts.designContext.projectSlug}/renders/export.png`,
            usage: { input_tokens: 4, output_tokens: 6 },
            toolUsage: { render_design_image: 1 },
          };
        },
      },
    },
  });

  const createRoute = manager.resolveWebRoute('POST', '/api/plugins/spore-design/projects');
  const createRes = resCapture();
  await createRoute.handler(jsonReq({ name: 'Export Project', brief: 'Export a static brief.' }), createRes, {
    urlPath: '/api/plugins/spore-design/projects',
    user: 'tester',
    auth: { role: 'creator' },
  });
  const slug = JSON.parse(createRes.body).project.slug;

  const chatRoute = manager.resolveWebRoute('POST', `/api/plugins/spore-design/projects/${slug}/chat`);
  const chatRes = resCapture();
  await chatRoute.handler(jsonReq({ content: 'Render PNG', stream: true }), chatRes, {
    urlPath: `/api/plugins/spore-design/projects/${slug}/chat`,
    user: 'tester',
    auth: { role: 'creator' },
  });

  const events = chatRes.body.trim().split('\n').map(line => JSON.parse(line));
  const done = events.find(e => e.type === 'done');
  assert.ok(done);
  assert.equal(done.project.artifacts.length, 0);
  assert.equal(done.message.metadata.autoArtifact, null);
});

test('spore-design artifact tools store full content but return slim model results', async () => {
  const { manager, registry } = await setup();

  const createRoute = manager.resolveWebRoute('POST', '/api/plugins/spore-design/projects');
  const createRes = resCapture();
  await createRoute.handler(jsonReq({ name: 'Slim Tool Project', brief: 'Avoid huge tool results.' }), createRes, {
    urlPath: '/api/plugins/spore-design/projects',
    user: 'tester',
    auth: { role: 'creator' },
  });
  const slug = JSON.parse(createRes.body).project.slug;
  let html = `<main>${'x'.repeat(8000)}</main>`;
  const assetRoute = manager.resolveWebRoute('POST', `/api/plugins/spore-design/projects/${slug}/assets`);
  const assetRes = resCapture();
  await assetRoute.handler(jsonReq({
    files: [{
      name: 'source.png',
      mimeType: 'image/png',
      data: pngRgbaBuffer(1, 1, [[224, 32, 32, 255]]).toString('base64'),
    }],
  }), assetRes, {
    urlPath: `/api/plugins/spore-design/projects/${slug}/assets`,
    user: 'tester',
    auth: { role: 'creator' },
  });
  const sourceAsset = JSON.parse(assetRes.body).assets[0];
  const sourceAssetUrl = `/files/design/projects/${slug}/${sourceAsset.path}`;
  html = `<main><img src="${sourceAssetUrl}" alt="Source reference">${'x'.repeat(8000)}</main>`;

  const result = await manager.executePluginTool('patch_design_board', {
    title: 'Large Artifact',
    summary: 'Large stored artifact',
    artifactType: 'board',
    layoutMode: 'storyboard',
    stateCount: 4,
    sourceAssetIds: [sourceAsset.id],
    html,
    css: 'main{display:block}',
    js: 'window.ok=true;',
  }, {
    platform: 'web',
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: slug },
    designContext: { projectSlug: slug },
  });

  assert.equal(result.artifact.title, 'Large Artifact');
  assert.equal(result.artifact.artifactType, 'board');
  assert.equal(result.artifact.layoutMode, 'storyboard');
  assert.equal(result.artifact.stateCount, 4);
  assert.deepEqual(result.artifact.sourceAssetIds, [sourceAsset.id]);
  assert.equal(result.version.html, undefined);
  assert.equal(result.version.htmlChars > html.length, true);
  assert.equal(result.version.projectJsonChars > html.length, true);
  assert.match(result.previewUrl, /\/api\/design\/projects\//);
  assert.deepEqual(result.verification, { required: true, tool: 'verify_design_board', status: 'pending' });
  assert.ok(JSON.stringify(result).length < 2200);

  const designDb = new DatabaseSync(registry.getDbPath(slug));
  try {
    const artifactRow = designDb.prepare('SELECT artifact_type, layout_mode, state_count, metadata_json FROM design_artifacts WHERE id = ?').get(result.artifact.id);
    assert.equal(artifactRow.artifact_type, 'board');
    assert.equal(artifactRow.layout_mode, 'storyboard');
    assert.equal(artifactRow.state_count, 4);
    const artifactMetadata = JSON.parse(artifactRow.metadata_json);
    assert.equal(artifactMetadata.layoutMode, 'storyboard');
    assert.equal(artifactMetadata.stateCount, 4);
    const sourceRow = designDb.prepare('SELECT asset_id FROM design_artifact_sources WHERE artifact_id = ?').get(result.artifact.id);
    assert.equal(sourceRow.asset_id, sourceAsset.id);
    const row = designDb.prepare('SELECT html, project_json, metadata_json FROM design_artifact_versions WHERE id = ?').get(result.version.id);
    assert.match(row.html, /spore-grapes-board/);
    assert.match(row.project_json, /Source reference/);
    assert.match(row.project_json, new RegExp(sourceAsset.id));
    assert.equal(JSON.parse(row.metadata_json).layoutMode, 'storyboard');
  } finally {
    designDb.close();
  }
});

test('spore-design artifact guard blocks instructions-only calls and accepts aliased slot artifacts', async () => {
  const { manager, config, registry } = await setup();

  const createRoute = manager.resolveWebRoute('POST', '/api/plugins/spore-design/projects');
  const createRes = resCapture();
  await createRoute.handler(jsonReq({ name: 'Artifact Guard Project', brief: 'Compare several redesigned directions.' }), createRes, {
    urlPath: '/api/plugins/spore-design/projects',
    user: 'tester',
    auth: { role: 'creator' },
  });
  const slug = JSON.parse(createRes.body).project.slug;
  const ctx = {
    platform: 'web',
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: slug },
    designContext: { projectSlug: slug },
  };
  const loop = new AgentLoop(config, logger(), null, null, {
    getToolDefinitions(toolCtx) {
      return [
        ...manager.getToolDefinitions(toolCtx),
        { name: 'analyze_image', input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
      ];
    },
  });

  const normalized = loop._normalizeToolInputForExecution('patch_design_board', {
    artifactTitle: 'Three Directions',
    artifactType: 'board/options',
    layoutMode: 'board',
    slots: { A1: 'Warm natural system', A2: 'Precise studio system' },
    instructions: 'Create two options.',
  }, ctx);
  assert.equal(normalized.changed, true);
  assert.equal(normalized.input.title, 'Three Directions');
  assert.equal(normalized.input.artifactType, 'board');
  assert.equal(normalized.input.layoutMode, 'options');
  const schemaBlock = loop._toolInputSchemaBlock('patch_design_board', normalized.input, ctx);
  assert.equal(schemaBlock.reason, 'design_board_missing_preview_code');
  assert.match(schemaBlock.error, /draft_design_board/);

  const blockedAnalyze = loop._toolInputSchemaBlock('analyze_image', {
    path: path.join(config.workspacePath, 'design', 'projects', slug, 'renders', 'verification-sheet-1.png'),
  }, ctx);
  assert.equal(blockedAnalyze.reason, 'design_verification_vlm_blocked');

  const rejected = await manager.executePluginTool('patch_design_board', {
    artifactTitle: 'Instructions Only',
    slots: { A1: 'Warm natural system' },
    instructions: 'Make the design.',
  }, ctx);
  assert.match(rejected.error, /draft_design_board|Every slot must include slot\.html|slots must be an array/i);

  const comparativeSingle = await manager.executePluginTool('patch_design_board', {
    title: 'Pricing Comparison Page',
    summary: 'Plan choice, model capability comparison, and usage estimator for commercial review.',
    artifactType: 'board',
    layoutMode: 'single',
    html: '<main class="pricing"><section><h1>Pricing tiers</h1><p>Compare plans, capabilities, and usage estimates.</p></section></main>',
    css: '.pricing{width:100%;max-width:1180px;margin:auto;padding:48px;font-family:sans-serif}',
  }, ctx);
  assert.match(comparativeSingle.error, /structured artboards|draft_design_board/i);

  const comparativeOptions = await manager.executePluginTool('patch_design_board', {
    title: 'Pricing Comparison Page',
    summary: 'Plan choice, model capability comparison, and usage estimator for commercial review.',
    artifactType: 'board',
    layoutMode: 'options',
    html: '<main class="pricing"><section><h1>Pricing tiers</h1><p>Compare plans, capabilities, and usage estimates.</p></section></main>',
    css: '.pricing{width:100%;max-width:1180px;margin:auto;padding:48px;font-family:sans-serif}',
  }, ctx);
  assert.match(comparativeOptions.error, /structured artboards|draft_design_board/i);

  const created = await manager.executePluginTool('patch_design_board', {
    artifactTitle: 'Aliased Slot Board',
    artifactType: 'board/options',
    layoutMode: 'board',
    slots: {
      A1: {
        title: 'Warm Natural',
        summary: 'A finished visual fragment, not a prompt.',
        html: '<svg viewBox="0 0 120 90" role="img" aria-label="Warm natural direction"><rect width="120" height="90" fill="#f6eddc"/><circle cx="60" cy="45" r="24" fill="#314a36"/></svg>',
      },
    },
  }, ctx);
  assert.equal(created.artifact.title, 'Aliased Slot Board');
  assert.equal(created.artifact.artifactType, 'board');
  assert.equal(created.artifact.layoutMode, 'options');
  assert.equal(created.artifact.metadata.engine, 'grapesjs');
  assert.equal(created.artifact.metadata.slotCanvas, false);
  assert.deepEqual(created.artifact.metadata.slotIds, ['A1']);

  const designDb = new DatabaseSync(registry.getDbPath(slug));
  try {
    const row = designDb.prepare('SELECT title, layout_mode, metadata_json FROM design_artifacts WHERE id = ?').get(created.artifact.id);
    assert.equal(row.title, 'Aliased Slot Board');
    assert.equal(row.layout_mode, 'options');
    const metadata = JSON.parse(row.metadata_json);
    assert.equal(metadata.engine, 'grapesjs');
    assert.equal(metadata.slotCanvas, false);
    assert.deepEqual(metadata.slotIds, ['A1']);
  } finally {
    designDb.close();
  }
});

test('spore-design export creates a zip handoff for implementation agents', async () => {
  const { manager, config } = await setup();

  const createRoute = manager.resolveWebRoute('POST', '/api/plugins/spore-design/projects');
  const createRes = resCapture();
  await createRoute.handler(jsonReq({
    name: 'Handoff Project',
    brief: 'Prepare a reproducible redesign handoff.',
    aspirations: 'Keep the brand precise and implementation-ready.',
  }), createRes, {
    urlPath: '/api/plugins/spore-design/projects',
    user: 'tester',
    auth: { role: 'creator' },
  });
  const slug = JSON.parse(createRes.body).project.slug;
  const ctx = {
    platform: 'web',
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: slug },
    designContext: { projectSlug: slug },
  };

  const assetRoute = manager.resolveWebRoute('POST', `/api/plugins/spore-design/projects/${slug}/assets`);
  const assetRes = resCapture();
  await assetRoute.handler(jsonReq({
    files: [{
      name: 'brand-mark.png',
      mimeType: 'image/png',
      data: pngRgbaBuffer(1, 1, [[18, 52, 86, 255]]).toString('base64'),
    }],
  }), assetRes, {
    urlPath: `/api/plugins/spore-design/projects/${slug}/assets`,
    user: 'tester',
    auth: { role: 'creator' },
  });
  const asset = JSON.parse(assetRes.body).assets[0];
  const assetUrl = `/files/design/projects/${encodeURIComponent(slug)}/${asset.path.split('/').map(encodeURIComponent).join('/')}`;

  await manager.executePluginTool('extract_design_system', {
    tokens: {
      colors: { brandBlue: '#123456', paper: '#f7f1e0' },
      typography: { display: 'Inter' },
    },
    rules: ['Use exact uploaded brand marks; do not redraw logos.'],
  }, ctx);

  const artifact = await manager.executePluginTool('patch_design_board', {
    title: 'Implementation Board',
    summary: 'Board for implementation handoff.',
    artifactType: 'board',
    layoutMode: 'states',
    stateCount: 2,
    sourceAssetIds: [asset.id],
    html: `<main class="handoff-board"><img src="${assetUrl}" alt="Brand mark"><section class="card">Ready</section></main>`,
    css: '.handoff-board{display:grid;gap:16px;color:#123456;font-family:Inter,sans-serif}.card{background:#f7f1e0;padding:24px}',
    js: 'document.documentElement.dataset.handoff="ready";',
  }, ctx);

  const exported = await manager.executePluginTool('export_design_project', {
    notes: 'Implement this board in the product app.',
  }, ctx);

  assert.match(exported.handoff.downloadUrl, /\.zip$/);
  assert.match(exported.handoff.readmeUrl, /README\.md$/);
  assert.equal(exported.handoff.artifactCount, 1);
  assert.equal(exported.handoff.assetCount, 1);
  assert.equal(fs.readFileSync(exported.handoff.archivePath).subarray(0, 2).toString('utf8'), 'PK');
  assert.equal(fs.existsSync(path.join(exported.handoff.packagePath, 'README.md')), true);
  assert.equal(fs.existsSync(path.join(exported.handoff.packagePath, 'manifest.json')), true);

  const readme = fs.readFileSync(path.join(exported.handoff.packagePath, 'README.md'), 'utf8');
  assert.match(readme, /coding agent|implementation engineer/i);
  assert.match(readme, /#123456/);
  assert.match(readme, /Use exact uploaded brand marks/i);
  assert.match(readme, /Implementation Board/);

  const manifest = JSON.parse(fs.readFileSync(path.join(exported.handoff.packagePath, 'manifest.json'), 'utf8'));
  assert.equal(manifest.artifacts[0].artifactId, artifact.artifact.id);
  const previewPath = path.join(exported.handoff.packagePath, manifest.artifacts[0].previewPath);
  const sourcePath = path.join(exported.handoff.packagePath, manifest.artifacts[0].sourceHtmlPath);
  assert.equal(fs.existsSync(previewPath), true);
  assert.equal(fs.existsSync(sourcePath), true);
  assert.doesNotMatch(fs.readFileSync(previewPath, 'utf8'), /\/files\/design\/projects\//);
  assert.match(fs.readFileSync(sourcePath, 'utf8'), /\.\.\/\.\.\/assets\//);
  assert.equal(fs.existsSync(path.join(config.workspacePath, 'design', 'projects', slug, 'handoffs', 'latest.json')), true);
});

test('spore-design artifact tools create standardized slot canvases and patch slots', async () => {
  const { manager, registry } = await setup();

  const createRoute = manager.resolveWebRoute('POST', '/api/plugins/spore-design/projects');
  const createRes = resCapture();
  await createRoute.handler(jsonReq({ name: 'Slot Canvas Project', brief: 'Create logo options.' }), createRes, {
    urlPath: '/api/plugins/spore-design/projects',
    user: 'tester',
    auth: { role: 'creator' },
  });
  const slug = JSON.parse(createRes.body).project.slug;
  const ctx = {
    platform: 'web',
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: slug },
    designContext: { projectSlug: slug },
  };

  const created = await manager.executePluginTool('patch_design_board', {
    title: 'Logo directions',
    summary: 'Three logo variants.',
    artifactType: 'asset',
    layoutMode: 'options',
    variantCount: 3,
    canvasTitle: 'Bloom Mark Exploration',
    slots: [
      { id: 'A1', title: 'Monoline', html: '<svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="32" fill="#123456"/></svg>', aspectRatio: '1 / 1' },
      { id: 'A2', title: 'Stacked', html: '<svg viewBox="0 0 100 100"><rect x="20" y="20" width="60" height="60" fill="#654321"/></svg>', aspectRatio: '1 / 1' },
      { id: 'A3', title: 'Wordmark', html: '<div class="wordmark">Bloom</div>', aspectRatio: '4 / 3' },
    ],
    css: '.wordmark{font-size:54px;font-weight:700;color:#123456}',
  }, ctx);

  assert.equal(created.artifact.metadata.engine, 'grapesjs');
  assert.equal(created.artifact.metadata.slotCanvas, false);
  assert.equal(created.artifact.metadata.slotCount, 3);
  assert.deepEqual(created.artifact.metadata.slotIds, ['A1', 'A2', 'A3']);
  assert.match(created.previewUrl, /\/versions\//);

  const revised = await manager.executePluginTool('patch_design_board', {
    artifactId: created.artifact.id,
    title: 'Logo directions',
    summary: 'Updated A2 only.',
    slots: [
      { id: 'A2', title: 'Stacked revised', html: '<svg viewBox="0 0 100 100"><path d="M50 12 88 88H12Z" fill="#abcdef"/></svg>', aspectRatio: '1 / 1' },
    ],
  }, ctx);

  assert.equal(revised.artifact.metadata.slotCount, 3);
  assert.deepEqual(revised.artifact.metadata.slotIds, ['A1', 'A2', 'A3']);

  const designDb = new DatabaseSync(registry.getDbPath(slug));
  try {
    const row = designDb.prepare('SELECT html, css, js, metadata_json FROM design_artifact_versions WHERE id = ?').get(revised.version.id);
    assert.match(row.html, /spore-grapes-board/);
    assert.match(row.html, /data-spore-engine="grapesjs"/);
    assert.match(row.html, /spore-artboard-stage/);
    assert.match(row.html, /--artboard-design-width:/);
    assert.match(row.html, /--artboard-grid-min:/);
    assert.match(row.html, /data-spore-artboard-id="A2"/);
    assert.match(row.html, /#abcdef/);
    assert.match(row.html, /data-spore-artboard-id="A1"/);
    assert.match(row.html, /data-spore-artboard-action="full"/);
    assert.match(row.html, /data-spore-artboard-action="select"/);
    assert.match(row.html, /data-spore-artboard-action="requeue"/);
    assert.match(row.html, /data-artboard-ratio=/);
    assert.match(row.css, /spore-artboard-grid/);
    assert.match(row.css, /background:\s*transparent/);
    assert.match(row.css, /spore-artboard-actions/);
    assert.match(row.css, /spore-artboard-action/);
    assert.match(row.css, /rgba\(54,\s*50,\s*44|rgba\(255,\s*255,\s*252/);
    assert.match(row.css, /spore-artboard-fullscreen/);
    assert.doesNotMatch(row.css, /background:#fff/);
    assert.doesNotMatch(row.css, /gjs-cv-canvas\{top:0!important;width:100%!important;height:100%!important\}/);
    assert.match(row.js, /__sporeFitArtboards/);
    assert.match(row.js, /function open\(artboard\)/);
    assert.match(row.js, /spore-design-artboard-action/);
    assert.match(row.js, /function notify\(artboard,\s*action\)/);
    const metadata = JSON.parse(row.metadata_json);
    assert.equal(metadata.slots.find(slot => slot.id === 'A2').title, 'Stacked revised');
    assert.match(metadata.slots.find(slot => slot.id === 'A1').html, /circle/);
  } finally {
    designDb.close();
  }

  const rawReplacement = await manager.executePluginTool('patch_design_board', {
    artifactId: created.artifact.id,
    title: 'Logo directions',
    html: '<main class="bespoke-board"><section>replace the whole canvas</section></main>',
    css: '.bespoke-board{display:grid}',
  }, ctx);
  assert.match(rawReplacement.error, /multi-artboard Grapes board|unlabeled raw board|structured artboards|draft_design_board/i);
});

test('spore-design slot requeue route patches only the requested slot', async () => {
  const calls = [];
  const fakeAgent = {
    async processMessage(opts) {
      calls.push(opts);
      return {
        text: JSON.stringify({
          slots: [{
            slotId: 'A2',
            title: 'Requeued A2',
            summary: 'Only the selected slot was regenerated.',
            html: '<svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="40" fill="#00aa88"/></svg>',
            sourceAssetIds: [],
          }],
        }),
      };
    },
  };
  const { manager, registry } = await setup({ appContext: { agent: fakeAgent } });
  const createRoute = manager.resolveWebRoute('POST', '/api/plugins/spore-design/projects');
  const createRes = resCapture();
  await createRoute.handler(jsonReq({ name: 'Slot Requeue Project', brief: 'Patch one slot at a time.' }), createRes, {
    urlPath: '/api/plugins/spore-design/projects',
    user: 'tester',
    auth: { role: 'creator' },
  });
  const slug = JSON.parse(createRes.body).project.slug;
  const ctx = {
    platform: 'web',
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: slug },
    designContext: { projectSlug: slug },
  };
  const created = await manager.executePluginTool('patch_design_board', {
    title: 'Three Slots',
    summary: 'Test board.',
    artifactType: 'board',
    layoutMode: 'options',
    canvasTitle: 'Three Slots',
    slots: [
      { id: 'A1', title: 'One', html: '<svg viewBox="0 0 100 100"><rect width="100" height="100" fill="#111"/></svg>', aspectRatio: '1 / 1' },
      { id: 'A2', title: 'Two', html: '<svg viewBox="0 0 100 100"><rect width="100" height="100" fill="#222"/></svg>', aspectRatio: '1 / 1' },
      { id: 'A3', title: 'Three', html: '<svg viewBox="0 0 100 100"><rect width="100" height="100" fill="#333"/></svg>', aspectRatio: '1 / 1' },
    ],
  }, ctx);

  const pathUrl = `/api/plugins/spore-design/projects/${slug}/artifacts/${created.artifact.id}/slots/A2/requeue`;
  const route = manager.resolveWebRoute('POST', pathUrl);
  const res = resCapture();
  await route.handler(jsonReq({ versionId: created.version.id }), res, {
    urlPath: pathUrl,
    user: 'tester',
    auth: { role: 'creator' },
  });
  assert.equal(res.status, 200);
  const payload = JSON.parse(res.body);
  assert.equal(payload.ok, true);
  assert.equal(calls.length, 1);
  assert.match(calls[0].content, /^1\. A2:/m);
  assert.doesNotMatch(calls[0].content, /^\d+\. A1:/m);
  assert.doesNotMatch(calls[0].content, /^\d+\. A3:/m);

  const designDb = new DatabaseSync(registry.getDbPath(slug));
  try {
    const row = designDb.prepare('SELECT metadata_json FROM design_artifact_versions WHERE artifact_id = ? ORDER BY created_at DESC LIMIT 1').get(created.artifact.id);
    const metadata = JSON.parse(row.metadata_json);
    assert.deepEqual(metadata.slotIds, ['A1', 'A2', 'A3']);
    assert.match(metadata.slots.find(slot => slot.id === 'A1').html, /#111/);
    assert.match(metadata.slots.find(slot => slot.id === 'A2').html, /#00aa88/);
    assert.match(metadata.slots.find(slot => slot.id === 'A3').html, /#333/);
  } finally {
    designDb.close();
  }
});

test('spore-design artifact tools reject empty or non-previewable artifacts', async () => {
  const { manager } = await setup();

  const createRoute = manager.resolveWebRoute('POST', '/api/plugins/spore-design/projects');
  const createRes = resCapture();
  await createRoute.handler(jsonReq({ name: 'Validation Project', brief: 'Reject broken artifacts.' }), createRes, {
    urlPath: '/api/plugins/spore-design/projects',
    user: 'tester',
    auth: { role: 'creator' },
  });
  const slug = JSON.parse(createRes.body).project.slug;

  const result = await manager.executePluginTool('patch_design_board', {
    title: 'Broken Artifact',
    summary: 'No preview markup',
    html: 'plain text only',
  }, {
    platform: 'web',
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: slug },
    designContext: { projectSlug: slug },
  });

  assert.match(result.error, /previewable HTML/i);

  const relativeAsset = await manager.executePluginTool('patch_design_board', {
    title: 'Broken Asset Path',
    summary: 'Relative assets do not work in preview.',
    html: '<main><img src="./assets/logo.svg" alt=""></main>',
    css: 'main{display:block}',
  }, {
    platform: 'web',
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: slug },
    designContext: { projectSlug: slug },
  });

  assert.match(relativeAsset.error, /relative \.\/assets paths/i);

  const assetRoute = manager.resolveWebRoute('POST', `/api/plugins/spore-design/projects/${slug}/assets`);
  const assetRes = resCapture();
  await assetRoute.handler(jsonReq({
    files: [{
      name: 'brand-logo.png',
      mimeType: 'image/png',
      data: pngRgbaBuffer(1, 1, [[20, 20, 20, 255]]).toString('base64'),
    }],
  }), assetRes, {
    urlPath: `/api/plugins/spore-design/projects/${slug}/assets`,
    user: 'tester',
    auth: { role: 'creator' },
  });
  const visualAsset = JSON.parse(assetRes.body).assets[0];

  const missingSourceUrl = await manager.executePluginTool('patch_design_board', {
    title: 'Claimed Source Asset',
    summary: 'Links a visual source asset without rendering it.',
    sourceAssetIds: [visualAsset.id],
    html: '<main>Brand-inspired composition</main>',
    css: 'main{display:block}',
  }, {
    platform: 'web',
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: slug },
    designContext: { projectSlug: slug },
  });

  assert.match(missingSourceUrl.error, /source asset check failed/i);
  assert.match(missingSourceUrl.error, /does not render its project asset URL/i);

  const withSourceUrl = await manager.executePluginTool('patch_design_board', {
    title: 'Rendered Source Asset',
    summary: 'Renders the exact uploaded source asset.',
    sourceAssetIds: [visualAsset.id],
    html: `<main><img src="/files/design/projects/${slug}/${visualAsset.path}" alt="Brand logo"></main>`,
    css: 'main{display:block}',
  }, {
    platform: 'web',
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: slug },
    designContext: { projectSlug: slug },
  });

  assert.ok(withSourceUrl.version.id);
});

test('spore-design preview injects saved css and js into full html documents', () => {
  const preview = registerSporeDesign._internals.buildArtifactPreview({
    html: '<!doctype html><html><head><title>Doc</title></head><body><main class="board">Hello</main></body></html>',
    css: '.board{color:red}',
    js: 'window.__sporePreviewOk = true;',
  }, 'Doc');

  assert.match(preview, /data-spore-design-artifact-css/);
  assert.match(preview, /\.board\{color:red\}/);
  assert.match(preview, /data-spore-design-artifact-js/);
  assert.match(preview, /window\.__sporePreviewOk = true/);
  assert.ok(preview.indexOf('.board{color:red}') < preview.indexOf('</head>'));
  assert.ok(preview.indexOf('window.__sporePreviewOk = true') < preview.indexOf('</body>'));
});

test('spore-design slot previews keep percent-height svg options visible', () => {
  const preview = registerSporeDesign._internals.buildArtifactPreview({
    html: '<main class="spore-design-slot-canvas"><section class="spore-slot"><div class="spore-slot-stage" data-fit="contain"><div class="spore-slot-fit"><svg class="omark" viewBox="0 0 100 100"><rect width="100" height="100"/></svg></div></div></section></main>',
    css: '.omark{width:100%;height:100%;display:block}',
    js: '',
    metadata: { slotCanvas: true },
  }, 'Slots');
  const slotCss = registerSporeDesign._internals.slotPreviewRuntimeCss();
  const darkSlotCss = registerSporeDesign._internals.slotPreviewRuntimeCss({ theme: 'dark' });
  const darkPreview = registerSporeDesign._internals.buildArtifactPreview({
    html: '<main class="spore-design-slot-canvas"><section class="spore-slot"><div class="spore-slot-stage" data-fit="contain"><div class="spore-slot-fit"><svg viewBox="0 0 100 100"></svg></div></div></section></main>',
    css: '',
    js: '',
    metadata: { slotCanvas: true },
  }, 'Slots', { theme: 'dark' });

  assert.match(preview, /spore-slot-fit/);
  assert.match(preview, /body \{ margin: 0; min-height: 100vh; background: transparent/);
  assert.match(darkPreview, /color-scheme: dark/);
  assert.match(darkPreview, /rgba\(54,\s*50,\s*44,\s*\.74\)/);
  assert.match(preview, /height: auto !important/);
  assert.match(slotCss, /spore-design-slot-canvas[\s\S]*background: transparent !important/);
  assert.match(slotCss, /--spore-slot-card-bg/);
  assert.match(slotCss, /rgba\(54,\s*50,\s*44/);
  assert.match(darkSlotCss, /\.spore-design-slot-canvas[\s\S]*--spore-slot-card-bg: rgba\(54,\s*50,\s*44,\s*\.74\)/);
  assert.match(slotCss, /spore-slot-stage[\s\S]*background: var\(--spore-slot-stage-bg\) !important/);
  assert.match(slotCss, /place-items: center/);
  assert.match(slotCss, /aspect-ratio: 1 \/ 1/);
  assert.match(slotCss, /spore-slot-fullscreen/);
  const slotJs = registerSporeDesign._internals.slotPreviewRuntimeJs();
  assert.match(slotJs, /Full view/);
  assert.match(slotJs, /Select/);
  assert.match(slotJs, /Requeue/);
  assert.match(slotJs, /postMessage/);
  assert.match(slotJs, /dataset\.sporeSlotBound/);
  assert.doesNotMatch(slotJs, /bar\.querySelector\('\\.spore-slot-enlarge'\)\) return/);

  const previewWithStoredRuntime = registerSporeDesign._internals.buildArtifactPreview({
    html: '<main class="spore-design-slot-canvas"><section class="spore-slot"><div class="spore-slot-bar"><button class="spore-slot-enlarge" type="button">Full view</button></div><div class="spore-slot-stage" data-fit="contain"><div class="spore-slot-fit"><svg viewBox="0 0 100 100"></svg></div></div></section></main>',
    css: '',
    js: 'window.__savedRuntimeMarker = true;',
    metadata: { slotCanvas: true },
  }, 'Slots');
  assert.ok(previewWithStoredRuntime.indexOf('function installSlotButtons()') < previewWithStoredRuntime.indexOf('window.__savedRuntimeMarker = true'));

  const fullDocumentPreview = registerSporeDesign._internals.buildArtifactPreview({
    html: '<!doctype html><html><head><title>Slots</title></head><body><main class="spore-design-slot-canvas"><section class="spore-slot"><div class="spore-slot-bar"><button class="spore-slot-enlarge" type="button">Full view</button></div><div class="spore-slot-stage" data-fit="contain"><div class="spore-slot-fit"><svg viewBox="0 0 100 100"></svg></div></div></section></main></body></html>',
    css: '',
    js: 'window.__savedRuntimeMarker = true;',
    metadata: { slotCanvas: true },
  }, 'Slots');
  assert.ok(fullDocumentPreview.indexOf('data-spore-design-slot-preview-js') < fullDocumentPreview.indexOf('data-spore-design-artifact-js'));
});

test('spore-design artifact diagnostics catch fragile svg output', () => {
  const invalidViewBox = registerSporeDesign._internals.artifactRenderabilityDiagnostics({
    html: '<svg viewBox="0 0 NaN 100"><rect width="100" height="100"/></svg>',
  });
  assert.match(invalidViewBox.errors.join(' '), /invalid viewBox/i);

  const missingViewBox = registerSporeDesign._internals.artifactRenderabilityDiagnostics({
    html: '<svg><rect width="100" height="100"/></svg>',
  });
  assert.match(missingViewBox.errors.join(' '), /missing viewBox/i);

  const brokenRef = registerSporeDesign._internals.artifactRenderabilityDiagnostics({
    html: '<svg viewBox="0 0 100 100"><rect width="100" height="100" fill="url(#missing-grad)"/></svg>',
  });
  assert.match(brokenRef.errors.join(' '), /no matching id/i);

  const duplicateDefs = registerSporeDesign._internals.artifactRenderabilityDiagnostics({
    html: '<svg viewBox="0 0 100 100"><defs><linearGradient id="grad"></linearGradient><filter id="grad"></filter></defs><rect fill="url(#grad)"/></svg>',
  });
  assert.match(duplicateDefs.warnings.join(' '), /Duplicate SVG id/i);

  const missingMotion = registerSporeDesign._internals.artifactMotionDiagnostics({
    html: '<main><svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="20"/></svg></main>',
  }, {}, 'animated logo');
  assert.match(missingMotion.errors.join(' '), /no detectable CSS keyframes/i);

  const gsapWithoutRuntime = registerSporeDesign._internals.artifactMotionDiagnostics({
    html: '<main><script>SporeToolkit.when("gsap").then(gsap=>gsap.to(".dot",{x:10}))</script></main>',
  }, {}, 'animated logo');
  assert.match(gsapWithoutRuntime.errors.join(' '), /does not include "gsap"/i);

  const cssMotion = registerSporeDesign._internals.artifactMotionDiagnostics({
    html: '<main><style>@keyframes pulse{to{opacity:.2}}.dot{animation:pulse 1s infinite}</style><span class="dot"></span></main>',
  }, {}, 'animated logo');
  assert.deepEqual(cssMotion.errors, []);
});

test('spore-design infers exact logo assets and flags redraw-only slots', () => {
  const assets = [
    { id: 'asset-primary', name: 'v-mark.svg', kind: 'image', mimeType: 'image/svg+xml', path: 'assets/v-mark.svg' },
    { id: 'asset-lime', name: 'v-mark-on-lime.svg', kind: 'image', mimeType: 'image/svg+xml', path: 'assets/v-mark-on-lime.svg' },
    { id: 'asset-favicon', name: 'favicon-64.png', kind: 'image', mimeType: 'image/png', path: 'assets/favicon-64.png' },
  ];

  assert.equal(registerSporeDesign._internals.requestRequiresExactSourceAsset('make animation variations for the logo'), true);
  assert.equal(registerSporeDesign._internals.requestRequiresExactSourceAsset('create two new logo options from scratch'), false);
  assert.deepEqual(
    registerSporeDesign._internals.inferRequiredSourceAssetIds({ assets }, { request: 'make animation variations for the logo' }),
    ['asset-primary'],
  );
  assert.deepEqual(
    registerSporeDesign._internals.inferRequiredSourceAssetIds(
      { assets },
      {
        request: 'make animation variations for the logo',
        sourceAssetIds: ['asset-primary', 'asset-lime', 'asset-favicon'],
      },
      { limit: 1 },
    ),
    ['asset-primary'],
  );

  const missing = registerSporeDesign._internals.slotRequiredSourceAssetDiagnostics('project-slug', {
    slotCanvas: true,
    slots: [{
      id: 'A1',
      title: 'Redrawn mark',
      html: '<svg viewBox="0 0 100 100" role="img" aria-label="redrawn"><circle cx="50" cy="50" r="20"/></svg>',
    }],
  }, [assets[0]]);
  assert.equal(missing.length, 1);
  assert.match(missing[0].errors.join(' '), /required exact source asset/i);

  const rendered = registerSporeDesign._internals.slotRequiredSourceAssetDiagnostics('project-slug', {
    slotCanvas: true,
    slots: [{
      id: 'A1',
      title: 'Rendered asset',
      html: '<img src="/files/design/projects/project-slug/assets/v-mark.svg" alt="V mark">',
    }],
  }, [assets[0]]);
  assert.deepEqual(rendered, []);
});

test('spore-design routes logo motion variations as parallel new deliverables', () => {
  const request = 'Create 6 animation variations for the Vibe Coalition V-mark logo.';
  const slots = Array.from({ length: 6 }, (_, index) => ({
    id: `A${index + 1}`,
    direction: `Build a distinct logo animation variation ${index + 1}.`,
  }));
  const input = {
    artifactId: 'artifact-existing-hero',
    request,
    canvasTitle: 'Vibe Coalition — Logo Animation Variations',
    layoutMode: 'options',
    executionMode: 'auto',
    slots,
  };

  assert.equal(registerSporeDesign._internals.textLooksLikeLogoMotionExploration(request), true);
  assert.equal(registerSporeDesign._internals.textLooksLikeAbstractParallelExploration(request), true);
  assert.equal(registerSporeDesign._internals.inferDraftExecutionMode(input, slots, null), 'parallel');
  assert.equal(registerSporeDesign._internals.shouldDetachDraftTarget(input), true);
  assert.equal(registerSporeDesign._internals.inferDraftExecutionMode({ ...input, executionMode: 'parallel' }, slots, null), 'parallel');
});

test('spore-design storyboard slide slots use presentation frames instead of thumbnail layout', () => {
  const preview = registerSporeDesign._internals.buildArtifactPreview({
    html: '<main class="spore-design-slot-canvas" data-slot-count="1"><section class="spore-slot-grid"><article class="spore-slot" data-slot="S1"><div class="spore-slot-stage" data-fit="contain" style="--slot-aspect:16 / 9"><div class="spore-slot-fit"><section class="slide">Slide</section></div></div></article></section></main>',
    css: '.slide{width:100%;height:100%;font-size:80px}',
    js: '',
    metadata: {
      slotCanvas: true,
      layoutMode: 'storyboard',
      slots: [{ id: 'S1', label: 'S1', title: 'Cover slide', aspectRatio: '16 / 9', html: '<section class="slide">Slide</section>' }],
    },
  }, 'Slides');

  assert.match(preview, /data-slot-frame="presentation"/);
  assert.match(preview, /data-layout="storyboard"/);
  assert.match(preview, /data-frame="presentation"/);
  assert.match(preview, /--slot-design-width:1280px/);
  assert.match(preview, /--slot-design-height:720px/);
  assert.match(preview, /--slot-grid-min:560px/);
  assert.match(preview, /data-spore-design-slot-preview-js|fitSporeSlots/);
  assert.match(registerSporeDesign._internals.slotPreviewRuntimeJs(), /translate\(/);
});

test('spore-design renderer rewrites toolkit scripts and verifier images for local chromium', () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'spore-design-workspace-'));
  const projectAsset = path.join(workspace, 'design', 'projects', 'test', 'logo.png');
  fs.mkdirSync(path.dirname(projectAsset), { recursive: true });
  fs.writeFileSync(projectAsset, pngRgbaBuffer(1, 1, [[40, 50, 60, 255]]));
  const api = { getHostConfig: () => ({ workspacePath: workspace }) };
  const html = '<script src="/api/design/toolkit/gsap-3.15.0.min.js"></script><script src="/api/design/toolkit/not-allowed.js"></script><img src="/files/design/projects/test/logo.png">';
  const rewritten = registerSporeDesign._internals.rewriteFilesToLocalUrls(api, html);
  const tmpImage = path.join(os.tmpdir(), `spore-design-shot-${Date.now()}.png`);
  fs.writeFileSync(tmpImage, pngRgbaBuffer(1, 1, [[12, 34, 56, 255]]));
  try {
    const uri = registerSporeDesign._internals.fileImageDataUri(tmpImage);
    assert.match(rewritten, /data-spore-design-toolkit-inline="gsap-3\.15\.0\.min\.js"/);
    assert.match(rewritten, /GSAP 3\.15\.0/);
    assert.match(rewritten, /\/api\/design\/toolkit\/not-allowed\.js/);
    assert.match(rewritten, /<img src="data:image\/png;base64,/);
    assert.match(uri, /^data:image\/png;base64,/);
    assert.equal(Buffer.from(uri.split(',')[1], 'base64').subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), true);
  } finally {
    fs.rmSync(tmpImage, { force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('spore-design toolkit recipes and preview loader are focused and lazy', async () => {
  const { manager, registry } = await setup();

  const createRoute = manager.resolveWebRoute('POST', '/api/plugins/spore-design/projects');
  const createRes = resCapture();
  await createRoute.handler(jsonReq({ name: 'Toolkit Project', brief: 'Animate a metric board.' }), createRes, {
    urlPath: '/api/plugins/spore-design/projects',
    user: 'tester',
    auth: { role: 'creator' },
  });
  const slug = JSON.parse(createRes.body).project.slug;
  const ctx = {
    platform: 'web',
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: slug },
    designContext: { projectSlug: slug },
  };

  const recipe = await manager.executePluginTool('inspect_design_toolkit', {
    intent: 'animated metric chart',
    library: 'gsap',
  }, ctx);
  assert.equal(recipe.card.id, 'animation_gsap');
  assert.deepEqual(recipe.card.toolkitLibraries, ['gsap']);
  assert.equal(recipe.card.graphBacked, true);
  assert.equal(recipe.card.refNodeId, 'ref-spore-design-toolkit-runtime');
  assert.match(recipe.card.reference.aspects.libraries.join(' '), /SporeToolkit\.when/);
  assert.equal(recipe.libraryIds.includes('chartjs'), true);
  assert.match(recipe.usage.loader, /SporeToolkit\.when/);
  assert.deepEqual(registerSporeDesign._internals.inferToolkitLibrariesFromCode({
    html: '<script>SporeToolkit.when("gsap", function(gsap){ gsap.set(".x",{opacity:1}); })</script>',
  }), ['gsap']);

  const svgRecipe = await manager.executePluginTool('inspect_design_toolkit', {
    intent: 'new scalable svg icon system',
    library: 'svg',
  }, ctx);
  assert.equal(svgRecipe.card.id, 'svg_vector');
  assert.equal(svgRecipe.card.graphBacked, true);
  assert.equal(svgRecipe.card.refNodeId, 'ref-spore-design-svg-vector');
  assert.deepEqual(svgRecipe.card.toolkitLibraries, []);
  assert.match(svgRecipe.card.pattern, /numeric viewBox/);
  assert.match(JSON.stringify(svgRecipe.card.quickReference), /Prefix ids|prefixed defs ids/i);

  const created = await manager.executePluginTool('patch_design_board', {
    title: 'Animated Metrics',
    summary: 'Chart and motion toolkit smoke test.',
    artifactType: 'prototype',
    layoutMode: 'single',
    toolkitLibraries: ['gsap', 'chartjs'],
    html: '<main><canvas id="metric-chart"></canvas><section class="option-card">Lift</section></main>',
    css: 'main{width:100%;max-width:900px;margin:auto;padding:24px}.option-card{padding:16px;background:#f7f5ef}',
    js: 'SporeToolkit.when("gsap").then(gsap=>gsap.set(".option-card",{opacity:1})); SporeToolkit.when("chartjs").then(Chart=>window.__chartReady=!!Chart);',
  }, ctx);

  assert.deepEqual(created.artifact.metadata.toolkitLibraries, ['gsap', 'chartjs']);
  const designDb = new DatabaseSync(registry.getDbPath(slug));
  try {
    const row = designDb.prepare('SELECT html, js, metadata_json FROM design_artifact_versions WHERE id = ?').get(created.version.id);
    const metadata = JSON.parse(row.metadata_json);
    assert.deepEqual(metadata.toolkitLibraries, ['gsap', 'chartjs']);
    const preview = registerSporeDesign._internals.buildArtifactPreview({
      html: row.html,
      css: '.option-card{color:#123456}',
      js: row.js,
      metadata,
    }, 'Animated Metrics');
    assert.match(preview, /data-spore-design-toolkit/);
    assert.match(preview, /gsap-3\.15\.0\.min\.js/);
    assert.match(preview, /chart-4\.5\.1\.umd\.min\.js/);
    assert.match(preview, /SporeToolkit/);
    assert.match(preview, /typeof onReady === 'function'/);
    assert.match(preview, /Object\.defineProperty\(api, id/);
  } finally {
    designDb.close();
  }

  const rejected = await manager.executePluginTool('patch_design_board', {
    title: 'Unknown Toolkit',
    toolkitLibraries: ['randomlib'],
    html: '<main>Bad toolkit</main>',
  }, ctx);
  assert.match(rejected.error, /Unknown Spore Design toolkit library/);
});

test('spore-design serves allowlisted toolkit assets only', async () => {
  const { manager } = await setup();
  const route = manager.resolveWebRoute('GET', '/api/plugins/spore-design/toolkit/gsap-3.15.0.min.js');
  assert.ok(route);
  const res = resCapture();
  await route.handler({ method: 'GET', headers: {} }, res, {
    urlPath: '/api/plugins/spore-design/toolkit/gsap-3.15.0.min.js',
    user: 'tester',
  });
  assert.equal(res.status, 200);
  assert.match(res.headers['Content-Type'], /text\/javascript/);
  assert.match(res.body, /GSAP 3\.15\.0/);

  const badRes = resCapture();
  await route.handler({ method: 'GET', headers: {} }, badRes, {
    urlPath: '/api/plugins/spore-design/toolkit/not-allowed.js',
    user: 'tester',
  });
  assert.equal(badRes.status, 404);
});

test('spore-design image generation stores Flux output as a project asset', async () => {
  const png = pngRgbaBuffer(1, 1, [[12, 34, 56, 255]]);
  const calls = [];
  const { manager, registry, config } = await setup({
    fluxTool: async (input) => {
      calls.push(input);
      return {
        ok: true,
        url: `data:image/png;base64,${png.toString('base64')}`,
        model: 'test-flux',
        id: 'flux-test-id',
        ms: 7,
      };
    },
  });

  const createRoute = manager.resolveWebRoute('POST', '/api/plugins/spore-design/projects');
  const createRes = resCapture();
  await createRoute.handler(jsonReq({ name: 'Flux Project', brief: 'Create a texture.' }), createRes, {
    urlPath: '/api/plugins/spore-design/projects',
    user: 'tester',
    auth: { role: 'creator' },
  });
  const slug = JSON.parse(createRes.body).project.slug;
  const result = await manager.executePluginTool('generate_design_image', {
    prompt: 'soft product gradient texture',
    output_format: 'png',
    fileName: 'texture.png',
  }, {
    platform: 'web',
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: slug },
    designContext: { projectSlug: slug },
  });

  assert.equal(result.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].prompt, 'soft product gradient texture');
  assert.match(result.url, new RegExp(`/files/design/projects/${slug}/`));
  assert.equal(result.asset.name, 'texture.png');
  assert.equal(result.asset.analysisStatus, 'visual_ready');
  assert.match(result.slot.html, /<img/);
  assert.deepEqual(result.slot.sourceAssetIds, [result.asset.id]);
  assert.equal(fs.existsSync(path.join(config.workspacePath, 'design', 'projects', slug, result.asset.path)), true);

  const designDb = new DatabaseSync(registry.getDbPath(slug));
  try {
    const row = designDb.prepare('SELECT metadata_json FROM design_assets WHERE id = ?').get(result.asset.id);
    const metadata = JSON.parse(row.metadata_json);
    assert.equal(metadata.generatedBy, 'generate_design_image');
    assert.equal(metadata.flux.model, 'test-flux');
    assert.match(metadata.ingestion.visualSummary, /uploaded reference|compact brand asset/i);
  } finally {
    designDb.close();
  }
});

test('spore-design background removal stores transparent derived assets and blocks BRIA models', async () => {
  const fakeRembg = path.join(os.tmpdir(), `fake-rembg-${Date.now()}-${Math.random().toString(16).slice(2)}.js`);
  fs.writeFileSync(fakeRembg, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('fake rembg 1.0'); process.exit(0); }
const input = args[args.length - 2];
const output = args[args.length - 1];
fs.copyFileSync(input, output);
`);
  fs.chmodSync(fakeRembg, 0o755);

  const { manager, registry, config } = await setup({
    config: { plugins: { 'spore-design': { rembgPath: fakeRembg, rembgModelDir: path.join(os.tmpdir(), 'spore-design-rembg-models-test') } } },
  });

  const createRoute = manager.resolveWebRoute('POST', '/api/plugins/spore-design/projects');
  const createRes = resCapture();
  await createRoute.handler(jsonReq({ name: 'Background Removal Project', brief: 'Prepare cutout assets.' }), createRes, {
    urlPath: '/api/plugins/spore-design/projects',
    user: 'tester',
    auth: { role: 'creator' },
  });
  const slug = JSON.parse(createRes.body).project.slug;

  const sourcePng = pngRgbaBuffer(1, 1, [[230, 120, 40, 255]]);
  const assetRoute = manager.resolveWebRoute('POST', `/api/plugins/spore-design/projects/${slug}/assets`);
  const assetRes = resCapture();
  await assetRoute.handler(jsonReq({
    files: [{
      name: 'product-photo.png',
      mimeType: 'image/png',
      data: sourcePng.toString('base64'),
    }],
  }), assetRes, {
    urlPath: `/api/plugins/spore-design/projects/${slug}/assets`,
    user: 'tester',
    auth: { role: 'creator' },
  });
  const sourceAsset = JSON.parse(assetRes.body).assets[0];
  const ctx = {
    platform: 'web',
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: slug },
    designContext: { projectSlug: slug },
  };

  const blocked = await manager.executePluginTool('remove_design_background', {
    assetId: sourceAsset.id,
    model: 'RMBG-1.4',
  }, ctx);
  assert.match(blocked.error, /non-commercial/i);

  const result = await manager.executePluginTool('remove_design_background', {
    assetId: sourceAsset.id,
    model: 'u2netp',
    fileName: 'product-cutout.png',
    alphaMatting: true,
  }, ctx);

  assert.equal(result.ok, true);
  assert.equal(result.model, 'u2netp');
  assert.match(result.url, new RegExp(`/files/design/projects/${slug}/`));
  assert.equal(result.asset.name, 'product-cutout.png');
  assert.equal(result.asset.analysisStatus, 'visual_ready');
  assert.equal(result.sourceAssetId, sourceAsset.id);
  assert.match(result.slot.html, /product-cutout/);
  assert.deepEqual(result.slot.sourceAssetIds, [result.asset.id]);
  assert.equal(fs.existsSync(path.join(config.workspacePath, 'design', 'projects', slug, result.asset.path)), true);

  const designDb = new DatabaseSync(registry.getDbPath(slug));
  try {
    const row = designDb.prepare('SELECT metadata_json FROM design_assets WHERE id = ?').get(result.asset.id);
    const metadata = JSON.parse(row.metadata_json);
    assert.equal(metadata.generatedBy, 'remove_design_background');
    assert.equal(metadata.sourceAssetId, sourceAsset.id);
    assert.equal(metadata.model, 'u2netp');
    assert.equal(metadata.alphaMatting, true);
    assert.match(metadata.ingestion.visualSummary, /transparent PNG foreground asset|foreground mask/);
  } finally {
    designDb.close();
    try { fs.rmSync(fakeRembg, { force: true }); } catch {}
  }
});

test('spore-design chat executes explicit background removal requests with attachments', async () => {
  const fakeRembg = path.join(os.tmpdir(), `fake-rembg-chat-${Date.now()}-${Math.random().toString(16).slice(2)}.js`);
  fs.writeFileSync(fakeRembg, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const input = args[args.length - 2];
const output = args[args.length - 1];
fs.copyFileSync(input, output);
`);
  fs.chmodSync(fakeRembg, 0o755);

  const { manager, registry } = await setup({
    config: { plugins: { 'spore-design': { rembgPath: fakeRembg, rembgModelDir: path.join(os.tmpdir(), 'spore-design-rembg-chat-models-test') } } },
  });

  const createRoute = manager.resolveWebRoute('POST', '/api/plugins/spore-design/projects');
  const createRes = resCapture();
  await createRoute.handler(jsonReq({ name: 'Chat Background Removal', brief: 'Remove logo backgrounds.' }), createRes, {
    urlPath: '/api/plugins/spore-design/projects',
    user: 'tester',
    auth: { role: 'creator' },
  });
  const slug = JSON.parse(createRes.body).project.slug;

  const assetRoute = manager.resolveWebRoute('POST', `/api/plugins/spore-design/projects/${slug}/assets`);
  const assetRes = resCapture();
  await assetRoute.handler(jsonReq({
    files: [{
      name: 'spore-logo.png',
      mimeType: 'image/png',
      data: pngRgbaBuffer(1, 1, [[12, 20, 18, 255]]).toString('base64'),
    }],
  }), assetRes, {
    urlPath: `/api/plugins/spore-design/projects/${slug}/assets`,
    user: 'tester',
    auth: { role: 'creator' },
  });
  const sourceAsset = JSON.parse(assetRes.body).assets[0];

  const chatRoute = manager.resolveWebRoute('POST', `/api/plugins/spore-design/projects/${slug}/chat`);
  const chatRes = resCapture();
  await chatRoute.handler(jsonReq({
    content: 'Can you remove its background?',
    attachmentAssetIds: [sourceAsset.id],
    stream: true,
  }), chatRes, {
    urlPath: `/api/plugins/spore-design/projects/${slug}/chat`,
    user: 'tester',
    auth: { role: 'creator' },
  });

  try {
    assert.equal(chatRes.status, 200);
    const events = chatRes.body.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    assert.equal(events.some(evt => evt.type === 'status' && evt.event?.tool === 'remove_design_background'), true);
    const done = events.find(evt => evt.type === 'done');
    assert.ok(done);
    assert.match(done.text, /Removed the background/);
    assert.equal(done.toolUsage.remove_design_background, 1);
    assert.equal(done.toolUsage.patch_design_board, 1);
    assert.equal(done.project.artifacts.length, 1);
    const artifact = done.project.artifacts[0];
    assert.equal(artifact.metadata.engine, 'grapesjs');
    assert.equal(artifact.metadata.slotCanvas, false);
    assert.deepEqual(artifact.metadata.sourceAssetIds.length, 2);

    const designDb = new DatabaseSync(registry.getDbPath(slug));
    try {
      const generated = designDb.prepare("SELECT id, metadata_json FROM design_assets WHERE id != ? ORDER BY created_at DESC LIMIT 1").get(sourceAsset.id);
      assert.ok(generated);
      const metadata = JSON.parse(generated.metadata_json);
      assert.equal(metadata.generatedBy, 'remove_design_background');
      const version = designDb.prepare('SELECT html FROM design_artifact_versions ORDER BY created_at DESC LIMIT 1').get();
      assert.match(version.html, /Transparent cutout/);
      assert.match(version.html, new RegExp(generated.id));
    } finally {
      designDb.close();
    }
  } finally {
    try { fs.rmSync(fakeRembg, { force: true }); } catch {}
  }
});

test('spore-design image and tracing tools report unavailable dependencies clearly', async () => {
  const { manager } = await setup({
    config: { plugins: { 'spore-design': { autotracePath: '/definitely/missing/autotrace', rembgPath: '/definitely/missing/rembg' } } },
  });
  const createRoute = manager.resolveWebRoute('POST', '/api/plugins/spore-design/projects');
  const createRes = resCapture();
  await createRoute.handler(jsonReq({ name: 'Optional Tool Project', brief: 'Check optional tools.' }), createRes, {
    urlPath: '/api/plugins/spore-design/projects',
    user: 'tester',
    auth: { role: 'creator' },
  });
  const slug = JSON.parse(createRes.body).project.slug;
  const ctx = {
    platform: 'web',
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: slug },
    designContext: { projectSlug: slug },
  };

  const generated = await manager.executePluginTool('generate_design_image', { prompt: 'a texture' }, ctx);
  assert.match(generated.error, /Flux image generation is unavailable/i);

  const traced = await manager.executePluginTool('trace_design_image', { assetId: 'missing' }, ctx);
  assert.match(traced.error, /AutoTrace is unavailable/i);

  const removed = await manager.executePluginTool('remove_design_background', { assetId: 'missing' }, ctx);
  assert.match(removed.error, /rembg is unavailable/i);
});

test('spore-design app UI uses dock panels and removes direct system/export controls', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', '..', 'plugins', 'spore-design', 'static', 'app.html'), 'utf8');
  assert.match(html, /class="dock"/);
  assert.match(html, /desktop-dock-btn/);
  assert.match(html, /32px 32px/);
  assert.match(html, /160px 160px/);
  assert.match(html, /mask-image:\s*radial-gradient/);
  assert.match(html, /--draft-grid-opacity:\s*\.58/);
  assert.match(html, /--draft-grid-fine:\s*16%/);
  assert.match(html, /opacity:\s*var\(--draft-grid-opacity\)/);
  assert.match(html, /id="panel-uploads"/);
  assert.match(html, /<h2>Assets<\/h2>/);
  assert.match(html, /dock-label">Assets/);
  assert.match(html, /Let's Create/);
  assert.match(html, /Add & Analyze/);
  assert.match(html, /id="dropzone"/);
  assert.match(html, /id="pending-upload-grid"/);
  assert.match(html, /Asset Command Center/);
  assert.match(html, /upload-command[\s\S]*font-size:\s*\.72rem/);
  assert.match(html, /id="asset-search"/);
  assert.match(html, /data-asset-filter="selected"/);
  assert.match(html, /data-asset-action="use-selected"/);
  assert.match(html, /copyAssetLinks/);
  assert.match(html, /panel-resize-grip/);
  assert.match(html, /savePanelRect/);
  assert.match(html, /clampPanelSize/);
  assert.match(html, /spore-design-slot-transparency/);
  assert.match(html, /visibleArtifactVersions/);
  assert.match(html, /draftEphemeral/);
  assert.match(html, /slotCardBg/);
  assert.match(html, /slotStageBg/);
  assert.match(html, /previewRev/);
  assert.match(html, /handleSlotActionMessage/);
  assert.match(html, /injectSlotIntoChat/);
  assert.match(html, /requeueSlotThroughChat/);
  assert.match(html, /selected-slot-chip/);
  assert.match(html, /selectedSlotPayload/);
  assert.match(html, /function isPlaceholderArtboardId/);
  assert.match(html, /function artifactHasKnownArtboard/);
  assert.doesNotMatch(html, /slot\.artboardId \|\| slot\.slotId \|\| slot\.id \|\| slot\.label \|\| 'slot'/);
  assert.match(html, /pendingFullViewArtboardId/);
  assert.match(html, /requestFullViewReopen/);
  assert.match(html, /spore-design-open-artboard-full/);
  assert.match(html, /activeFullViewArtboardId/);
  assert.match(html, /artboard-full-open/);
  assert.match(html, /setArtboardFullOpen/);
  assert.match(html, /spore-design-artboard-full-open/);
  assert.match(html, /selectedObjects/);
  const pluginJs = fs.readFileSync(path.join(__dirname, '..', '..', 'plugins', 'spore-design', 'index.js'), 'utf8');
  assert.match(pluginJs, /getSelectedAll/);
  assert.match(pluginJs, /runPreviewScripts/);
  assert.match(pluginJs, /replayCssAnimations/);
  assert.match(pluginJs, /spore-fullview-canvas-chrome/);
  assert.match(pluginJs, /stabilizeCanvasGeometry/);
  assert.match(pluginJs, /deviceManager/);
  assert.match(pluginJs, /spore-design-artboard-working-copy/);
  assert.match(pluginJs, /objectPatches/);
  assert.match(pluginJs, /stylePatch/);
  assert.match(html, /artboards\/\$\{encodeURIComponent\(clean\.slotId\)\}\/requeue/);
  assert.match(html, /activeArtboardWorkingCopies/);
  assert.match(html, /spore-design-artboard-working-copy/);
  assert.match(html, /theme=\$\{encodeURIComponent\(themeName\)\}/);
  assert.match(html, /marked@15\/marked\.min\.js/);
  assert.match(html, /dompurify@3\/dist\/purify\.min\.js/);
  assert.match(html, /markdown-body/);
  assert.match(html, /sanitizeMarkdownHtml/);
  assert.match(html, /chatScrollContainer/);
  assert.match(html, /scrollChatToBottom/);
  assert.match(html, /starter-card\{[^}]*background:transparent/);
  assert.match(html, /\.spore-slot-empty/);
  assert.doesNotMatch(html, /background:#fff/);
  assert.match(html, /id="chat-ingestion"/);
  assert.match(html, /readinessIsBlocked/);
  assert.match(html, /stageUploadFiles/);
  assert.match(html, /assets\/upload/);
  assert.match(html, /versionLabel/);
  assert.match(html, /Exit Designer/);
  assert.match(html, /data-maximize-panel="workspace"/);
  assert.match(html, /initFloatingPanels/);
  assert.doesNotMatch(html, /data-tab="system"/);
  assert.doesNotMatch(html, /data-tab="activity"/);
  assert.doesNotMatch(html, /Accept Version/);
  assert.doesNotMatch(html, /Blank Artifact/);
  assert.doesNotMatch(html, /Upload Materials/);
  assert.doesNotMatch(html, /Upload & Analyze/);
  assert.doesNotMatch(html, />Open Chat</);
  assert.doesNotMatch(html, /id="export-project"/);
  assert.doesNotMatch(html, /id="token-json"/);
});

test('spore-design artifact tools reject missing css and oversized outer boards', async () => {
  const { manager } = await setup();

  const createRoute = manager.resolveWebRoute('POST', '/api/plugins/spore-design/projects');
  const createRes = resCapture();
  await createRoute.handler(jsonReq({ name: 'Renderability Project', brief: 'Catch bad artifacts.' }), createRes, {
    urlPath: '/api/plugins/spore-design/projects',
    user: 'tester',
    auth: { role: 'creator' },
  });
  const slug = JSON.parse(createRes.body).project.slug;
  const ctx = {
    platform: 'web',
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: slug },
    designContext: { projectSlug: slug },
  };

  const noCss = await manager.executePluginTool('patch_design_board', {
    title: 'No CSS',
    html: '<main class="board"><section class="card">Hello</section></main>',
  }, ctx);
  assert.match(noCss.error, /classed HTML but no rendering CSS/i);

  const oversized = await manager.executePluginTool('patch_design_board', {
    title: 'Huge Board',
    html: '<main class="board">Huge</main>',
    css: '.board{width:1920px;min-height:1200px}',
  }, ctx);
  assert.match(oversized.error, /renderability check failed/i);
  assert.match(oversized.error, /fixed width 1920px/i);

  const phone = await manager.executePluginTool('patch_design_board', {
    title: 'Phone Board',
    html: '<main class="board"><section class="phone">Login</section></main>',
    css: '.board{width:100%;max-width:920px}.phone{width:390px;height:844px}',
  }, ctx);
  assert.ok(phone.version.id);
});

test('spore-design scoped agent tool lookup includes design artifact tools', async () => {
  const { manager } = await setup();
  const loop = Object.create(AgentLoop.prototype);
  loop.log = logger();
  loop.tools = {
    getToolDefinitions: opts => manager.getToolDefinitions(opts),
  };

  const defs = loop._toolDefinitionsByName(registerSporeDesign._internals.DESIGN_CHAT_TOOLS, {
    platform: 'web',
    trigger: 'dm',
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: 'design-project-test' },
    designContext: { projectSlug: 'design-project-test' },
  });
  const names = defs.map(t => t.name);

  assert.equal(names.includes('patch_design_board'), true);
  assert.equal(names.includes('patch_design_board'), true);
  assert.equal(names.includes('record_design_decision'), true);
  assert.equal(names.includes('record_design_learning'), true);
  assert.equal(names.includes('inspect_design_asset'), true);
  assert.equal(names.includes('inspect_design_toolkit'), true);
  assert.equal(names.includes('request_design_brief'), true);
  assert.equal(names.includes('generate_design_image'), true);
  assert.equal(names.includes('trace_design_image'), true);
  assert.equal(names.includes('verify_design_board'), true);
});

test('spore-design scoped agent contract and history exclude core shell tools', async () => {
  const { manager } = await setup();
  const loop = Object.create(AgentLoop.prototype);
  loop.log = logger();
  loop.tools = {
    getToolDefinitions: opts => manager.getToolDefinitions(opts),
  };

  const opts = {
    platform: 'web',
    allowedTools: registerSporeDesign._internals.DESIGN_CHAT_TOOLS,
    memoryEnvelope: { mode: 'design-project-session', designProjectSlug: 'design-project-test' },
    designContext: { projectSlug: 'design-project-test' },
  };
  const contract = loop._buildRuntimeToolContract(opts);
  assert.match(contract, /Scoped Tool Contract/);
  assert.match(contract, /Never call unlisted Core shell/);
  assert.match(contract, /inspect_design_asset/);
  assert.match(contract, /inspect_design_toolkit/);
  assert.match(contract, /request_design_brief/);
  assert.match(contract, /generate_design_image/);
  assert.match(contract, /trace_design_image/);
  assert.match(contract, /record_design_learning/);
  assert.match(contract, /verify_design_board/);
  assert.match(contract, /may be rerun after technical\/renderability fixes/i);
  assert.match(contract, /unified design boards/);
  assert.doesNotMatch(contract, /run a command, test something/);

  const toolDefs = manager.getToolDefinitions(opts);
  assert.equal(toolDefs.some(def => def.name === 'verify_design_board'), true);
  const limitedDefs = loop._applyScopedToolTurnLimits(toolDefs, [{ tool: 'verify_design_board', succeeded: true }], opts);
  assert.equal(limitedDefs.some(def => def.name === 'verify_design_board'), true);
  assert.equal(limitedDefs.some(def => def.name === 'patch_design_board'), true);
  assert.equal(loop._detectForcedToolNameForIntent('open the browser and inspect it', {
    ...opts,
    allowedTools: ['inspect_design_asset', 'inspect_design_toolkit'],
    messages: [],
  }), null);
  assert.equal(loop._detectForcedToolNameForIntent('use message_send to post the result', {
    ...opts,
    allowedTools: ['inspect_design_asset', 'inspect_design_toolkit'],
    messages: [],
  }), null);
  assert.equal(registerSporeDesign._internals.designChatForcedToolName(
    'Design a pricing and model-comparison experience with plan choice, tiers, and a usage estimator.',
  ), null);

  const cleaned = loop._sanitizeScopedToolHistory([
    { role: 'user', content: 'animate this' },
    {
      role: 'assistant',
      content: [
        { type: 'text', text: 'I will look for it.' },
        { type: 'tool_use', id: 'bad-tool', name: 'exec', input: { command: 'find /workspace' } },
      ],
    },
    {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'bad-tool', content: '{"blocked":true}' },
      ],
    },
    {
      role: 'assistant',
      content: [
        { type: 'tool_use', id: 'good-tool', name: 'graph_query', input: { mode: 'overview' } },
      ],
    },
    {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'good-tool', content: '{"ok":true}' },
      ],
    },
    {
      role: 'assistant',
      content: '<｜｜DSML｜｜tool_calls><｜｜DSML｜｜invoke name="message_send"><｜｜DSML｜｜parameter name="text" string="not for design workers">',
    },
    {
      role: 'assistant',
      content: '<tool_calls><tool_invoke name="message_send" parameters=\'{"content":"leaked"}\'></tool_invoke></tool_calls>',
    },
    {
      role: 'assistant',
      content: [
        { type: 'text', text: '<tool_call name="exec"><arg>ls</arg></tool_call>' },
        { type: 'text', text: 'Safe design summary.' },
      ],
    },
  ], registerSporeDesign._internals.DESIGN_CHAT_TOOLS);
  const encoded = JSON.stringify(cleaned);
  assert.equal(encoded.includes('"name":"exec"'), false);
  assert.equal(encoded.includes('bad-tool'), false);
  assert.equal(encoded.includes('message_send'), false);
  assert.equal(encoded.includes('<tool_call name="exec"'), false);
  assert.equal(encoded.includes('Safe design summary.'), true);
  assert.equal(encoded.includes('"name":"graph_query"'), true);
  assert.equal(encoded.includes('good-tool'), true);
});

test('a batch worker gets a longer timeout the more slots it drafts', () => {
  const { batchWorkerTimeoutMs } = registerSporeDesign._internals;
  assert.equal(batchWorkerTimeoutMs(180000, 1), 180000);
  assert.equal(batchWorkerTimeoutMs(180000, 3), 450000);
  assert.equal(batchWorkerTimeoutMs(180000, 12), 900000);
  assert.equal(batchWorkerTimeoutMs(50, 2), 88);
});
