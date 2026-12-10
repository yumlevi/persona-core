'use strict';

const crypto = require('node:crypto');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fileURLToPath, pathToFileURL } = require('node:url');
const zlib = require('node:zlib');
const { DatabaseSync } = require('node:sqlite');
const { coreRequire } = require('../core-require');

const graphEvents = coreRequire('graph/events');
const { effortDefaults } = coreRequire('agent/effort');

const PLUGIN_ID = 'spore-design';
const DESIGN_KB_SLUG = 'spore-design-kb';
const DESIGN_PROJECT_ROLE = 'design-project';
const DESIGN_MODE = 'design-project-session';
const SOURCE = 'spore-design';
const GRAPH_EXTRACTED_WITH = 'spore-design-runtime';
const MAX_JSON_BYTES = 50 * 1024 * 1024;
const MAX_DESIGN_UPLOAD_BYTES = 100 * 1024 * 1024;
const MAX_DESIGN_FILE_BYTES = 50 * 1024 * 1024;
const MAX_DESIGN_ARCHIVE_BYTES = 75 * 1024 * 1024;
const MAX_DESIGN_EXTRACTED_BYTES = 250 * 1024 * 1024;
const MAX_DESIGN_EXTRACTED_FILES = 500;
const MAX_DESIGN_TEXT_ANALYSIS_BYTES = 2 * 1024 * 1024;
const DESIGN_INGESTION_CONCURRENCY = 4;
const DESIGN_INGESTION_RENDERER_VERSION = 3;
const DEFAULT_DESIGN_INGESTION_VISION_TIMEOUT_MS = 60_000;
const MAX_DESIGN_ASSET_CONTENT_CHARS = 16000;
const MAX_SAVED_PAGE_BLUEPRINT_CHARS = 9000;
const DESIGN_REQUIRED_SOURCE_ASSET_LIMIT = 6;
const DESIGN_READY_STATUSES = new Set(['visual_ready', 'nonvisual_ready']);
const DESIGN_BLOCKING_STATUSES = new Set(['visual_pending', 'visual_blocked', 'visual_failed', 'needs_review']);
const MIGRATED_DESIGN_STATE = new Set();
const DESIGN_INGESTION_QUEUE = {
  pending: [],
  running: 0,
  queuedKeys: new Set(),
};
const DESIGN_CHAT_TOOLS = [
  'inspect_design_asset',
  'inspect_design_toolkit',
  'import_saved_page_to_board',
  'index_design_code_assets',
  'search_design_symbols',
  'get_design_code_snippet',
  'design_code_overview',
  'draft_design_board',
  'patch_design_board',
  'inspect_design_board',
  'graph_query',
  'record_design_decision',
  'record_design_learning',
  'accept_design_artifact',
  'extract_design_system',
  'request_design_brief',
  'generate_design_image',
  'trace_design_image',
  'remove_design_background',
  'render_design_image',
  'patch_design_object',
  'verify_design_board',
  'export_design_project',
  // Read-only file access, so a design session can look at source code
  // (the runtime's own under /app, or a project's) when asked about it.
  'read_file',
  'grep',
  'glob',
];
const DESIGN_ARTIFACT_TYPES = new Set(['board', 'prototype', 'asset', 'brief']);
const DESIGN_LAYOUT_MODES = new Set(['options', 'states', 'storyboard', 'single']);
const DESIGN_SLOT_EXECUTION_MODES = new Set(['auto', 'parallel', 'serial', 'hybrid']);
const DESIGN_SLOT_FITS = new Set(['contain', 'cover', 'none']);
const DESIGN_ENGINE_GRAPES = 'grapesjs';
const DESIGN_BOARD_SCHEMA_VERSION = 1;
const DESIGN_GRAPES_ASSET_ROUTE = '/api/design/grapesjs';
const DESIGN_CODE_INDEX_VERSION = 1;
const DESIGN_BACKGROUND_REMOVAL_MODELS = new Set(['u2net', 'u2netp']);
const DESIGN_SLOT_PREFIXES = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const DESIGN_TOOLKIT_ROUTE = '/api/design/toolkit';
const DESIGN_TOOLKIT_ASSET_DIR = path.join(__dirname, 'static', 'toolkit');
const DESIGN_TOOLKIT_LIBRARIES = Object.freeze({
  gsap: {
    id: 'gsap',
    label: 'GSAP',
    kind: 'script',
    global: 'gsap',
    file: 'gsap-3.15.0.min.js',
    useFor: 'timeline, sequence, microinteraction, motion, animated UI state',
    note: 'Use for reliable timeline animation in artifacts. Respect reduced motion.',
  },
  chartjs: {
    id: 'chartjs',
    label: 'Chart.js',
    kind: 'script',
    global: 'Chart',
    file: 'chart-4.5.1.umd.min.js',
    useFor: 'charts, metric cards, dashboards, data storytelling',
    note: 'Use for simple charts when the visual depends on data shape.',
  },
  sortable: {
    id: 'sortable',
    label: 'SortableJS',
    kind: 'script',
    global: 'Sortable',
    file: 'sortable-1.15.7.min.js',
    useFor: 'drag sorting, reorderable lists, kanban lanes, ranked options',
    note: 'Use when drag/reorder behavior is the requested interaction.',
  },
  three: {
    id: 'three',
    label: 'Three.js',
    kind: 'module',
    moduleUrl: 'https://cdn.jsdelivr.net/npm/three@0.184.0/build/three.module.js',
    useFor: '3D scenes, spatial product explorations, WebGL hero prototypes',
    note: 'Use only when 3D is explicitly useful; create a full-bleed scene, not a tiny preview card.',
  },
});
const DESIGN_TOOLKIT_ASSET_NAMES = new Map(Object.values(DESIGN_TOOLKIT_LIBRARIES)
  .filter(lib => lib.file)
  .map(lib => [lib.file, lib]));
const SVG_TOOLKIT_RULES = Object.freeze([
  'Use inline SVG for new logos, icons, marks, diagrams, and vector illustrations unless the user asks for raster output.',
  'Every SVG root needs xmlns, a numeric viewBox like "0 0 320 240", width:100%, height:100%, display:block, and preserveAspectRatio:"xMidYMid meet" unless intentional cropping is required.',
  'For meaningful SVGs include role="img" plus title/desc or aria-label. For decorative SVGs use aria-hidden="true" focusable="false".',
  'Prefix ids inside <defs> per artboard/artifact, for example a1-grad-main, because all artboards render in one document and duplicated gradient/filter/clip ids can collide.',
  'Keep defs local and referenced with url(#id). Check gradients, masks, filters, clipPaths, markers, and symbols have matching ids.',
  'Use vector primitives intentionally: paths for custom marks, symbols/use for repeated shapes, gradients and filters sparingly, and text only when it should remain editable.',
  'Do not redraw uploaded logos, wordmarks, symbols, or exact brand assets. Render their project asset URL unless the user explicitly asks for reinterpretation.',
  'For Grapes board artboards, keep the SVG as the artboard fragment or inside one scoped wrapper; avoid body/html/root selectors and fixed oversized boards.',
  'Animation should be CSS or GSAP over SVG elements, with transform-box:fill-box and transform-origin set for animated vector parts.',
  'Only describe animation that is actually implemented. If a motion concept says dots, letters, strokes, or pieces animate independently, the SVG/HTML must expose those parts as separate elements and the CSS/JS must target them individually.',
  'Optimize mentally before saving: remove unused defs, avoid excessive decimal precision, avoid invisible off-canvas geometry, and preserve viewBox.',
]);
const TOOLKIT_REF_BY_CARD = Object.freeze({
  slot_canvas: 'ref-spore-design-slot-canvas',
  svg_vector: 'ref-spore-design-svg-vector',
  animation_gsap: 'ref-spore-design-toolkit-runtime',
  chart_chartjs: 'ref-spore-design-toolkit-runtime',
  drag_sortable: 'ref-spore-design-toolkit-runtime',
  three_cdn_recipe: 'ref-spore-design-toolkit-runtime',
  image_flux: 'ref-spore-design-asset-tools',
  trace_autotrace: 'ref-spore-design-asset-tools',
  canvas_vanilla: 'ref-spore-design-artifact-workflow',
});

function designReferenceBlueprints(kind = 'kb') {
  if (kind === 'project') {
    return [
      {
        id: 'ref-spore-design-project-memory',
        label: 'Spore Design Project Memory',
        description: 'How a design project graph should be used during a Spore Design turn.',
        aspects: {
          scope: [
            'This graph is scoped to one design project and stores the brief, uploaded references, artifact versions, comments, decisions, failures, repairs, and open questions.',
            'Treat accepted project decisions as local truth. Keep rejected directions for recall, but do not let them override accepted rules.',
            'The current user message is the active request; prior memory supports it but must not override explicit new instructions.',
          ],
          learning: [
            'When a design repair, eval failure, or user correction reveals a durable lesson, save it with record_design_learning instead of relying on chat history.',
            'Project-specific lessons stay in the project graph unless they clearly generalize across projects.',
          ],
        },
      },
    ];
  }
  return [
    {
      id: 'ref-spore-design-context',
      label: 'Spore Design Runtime Contract',
      description: 'Stable operating contract for Spore Design sessions.',
      aspects: {
        scope: [
          'Spore Design is a design app inside Core. Use the design project graph plus the Spore Design Knowledge Base; do not rely on unrelated channel/web/user graphs.',
          'The canvas is the primary output. Visual deliverables should be code-first and previewable as HTML/SVG/CSS/JS artifacts.',
          'Ask focused intake questions only when the brief is contradictory or so underspecified that no useful exploratory options can be drafted. If the user asks for concrete exploratory options such as badges, posters, slides, logos, landing pages, cards, or screens and brand/project context exists, proceed with reasonable assumptions.',
        ],
        asset_truth: [
          'Uploaded assets are project evidence, not mandatory decorations. Use them when they are relevant to the requested design direction, and do not sprinkle them into unrelated work.',
          'When the user says "our logo", "the brand mark", "uploaded materials", or otherwise references an existing project asset, treat that as an exact asset requirement until the user asks for a reinterpretation.',
          'When the design uses an exact uploaded logo, wordmark, symbol, product image, or brand mark, render its project asset URL instead of redrawing, approximating, tracing, or reconstructing it unless explicitly asked.',
          'Use inspect_design_asset for visual summaries, exact Preview URLs, dimensions, palette facts, and analyzer paths.',
        ],
      },
    },
    {
      id: 'ref-spore-design-code-index',
      label: 'Spore Design Code Index',
      description: 'How uploaded source assets are indexed and used as design evidence.',
      aspects: {
        workflow: [
          'Uploaded source files and saved-page HTML are indexed into the project graph during ingestion.',
          'Use design_code_overview to understand the uploaded source shape, search_design_symbols to locate relevant components/selectors/routes, and get_design_code_snippet for exact bounded source.',
          'The code index is structural evidence for components, selectors, imports, and implementation cues. Pair it with visual ingestion or saved-page blueprints for actual layout and style.',
          'When the user wants an existing saved page/current UI as a 1:1 editable starting point, use import_saved_page_to_board instead of asking workers to redraw it.',
        ],
        graph_memory: [
          'The project graph stores a Design Code Asset Index node plus indexed code-file nodes connected to their source assets.',
          'When graph recall surfaces a code index/file node, use the code tools for exact snippets instead of guessing from the graph summary.',
        ],
      },
    },
    {
      id: 'ref-spore-design-artifact-workflow',
      label: 'Spore Design Artifact Workflow',
      description: 'How to create, revise, and preserve durable design workstreams.',
      aspects: {
        artifact: [
          'Artifacts are durable workstreams or surfaces; versions are iterations of the same workstream. Create a new artifact for a materially different deliverable, flow, platform, surface, or product.',
          'import_saved_page_to_board deterministically converts uploaded HTML/MHTML/WebArchive page states into an editable GrapesJS board. Use it for faithful imports and then revise the imported board incrementally.',
          'patch_design_board is a board mutation/storage tool, not an instruction generator. It must receive previewable artboards or a targeted artboard patch.',
          'Default to GrapesJS-backed boards, state boards, option boards, storyboards, or annotated visual explorations unless the user explicitly asks for a working prototype.',
        ],
        continuity: [
          'For follow-ups such as edit, refine, expand, polish, or selected artboards like A2/S3, preserve the current artifact and selected visual system.',
          'When expanding a chosen option into states, create new S artboards while using the chosen artboard as reference. Do not overwrite the referenced A artboard unless the user asked for a direct edit.',
        ],
      },
    },
    {
      id: 'ref-spore-design-slot-canvas',
      label: 'Spore Design Grapes Board',
      description: 'Standardized GrapesJS-backed board rules for options, states, slides, and batches of variations.',
      aspects: {
        workflow: [
          'Use standardized GrapesJS-backed artboards for option boards, state boards, storyboards, logo sheets, comparison matrices, slide decks, and large batches of variations.',
          'Each artboard is a complete normal-scale design surface. Spore provides outer board structure, labels, readable artboard surfaces, transparent board background, responsive frames, and scaling.',
          'For decks and 16:9 storyboards, use layoutMode:"storyboard", artboardAspectRatio:"16 / 9", and S labels.',
        ],
        slot_contract: [
          'Artboard roots should fill width:100% and height:100%, use box-sizing:border-box, readable UI-scale type, and scoped CSS or inline SVG styles.',
          'Do not put full-page outer canvases, body/html/root selectors, giant fixed boards, tiny thumbnails, or relative ./assets paths inside artboards.',
          'Each artboard needs a stable visible moniker so the user can say "I like A2" or "revise S3".',
        ],
      },
    },
    {
      id: 'ref-spore-design-svg-vector',
      label: 'Spore Design SVG Vector Craft',
      description: 'Reusable rules for creating scalable, inspectable SVG design assets.',
      aspects: {
        quick_reference: [
          'Use inline SVG for new logos, icons, marks, diagrams, and vector illustrations unless raster output is explicitly requested.',
          'Path basics: M/m move, L/l line, H/V axis line, C/S cubic curve, Q/T quadratic curve, A arc, Z close.',
          'Use rect, circle, ellipse, line, polyline, polygon, path, text, defs, symbol, and use intentionally.',
        ],
        root_contract: [
          'Every SVG root needs xmlns, a numeric viewBox like "0 0 320 240", width:100%, height:100%, display:block, and preserveAspectRatio:"xMidYMid meet" unless intentional cropping is required.',
          'Meaningful SVGs need role="img" plus title/desc or aria-label. Decorative SVGs need aria-hidden="true" focusable="false".',
          'For artboard SVGs, use the SVG as the artboard fragment or inside one scoped wrapper; avoid body/html/root selectors and fixed oversized boards.',
        ],
        defs_and_animation: [
          ...SVG_TOOLKIT_RULES.slice(3, 6),
          'Animation should be CSS or GSAP over SVG elements, with transform-box:fill-box and transform-origin set for animated vector parts.',
          'Optimize before saving: remove unused defs, avoid excessive decimal precision, avoid invisible off-canvas geometry, and preserve viewBox.',
        ],
      },
    },
    {
      id: 'ref-spore-design-toolkit-runtime',
      label: 'Spore Design Runtime Toolkit',
      description: 'Approved runtime libraries and usage rules for artifacts.',
      aspects: {
        libraries: [
          'Approved artifact runtime libraries are gsap for timelines/microinteractions, chartjs for charts and metric visuals, sortable for drag/reorder concepts, and three only for explicitly 3D/WebGL scenes.',
          'Use SporeToolkit.when("gsap"|"chartjs"|"sortable"|"three") in artifact JS. Do not install packages, use random CDNs, or paste external library code into artifacts.',
          'The static design must be visible before animation starts. Guard optional selectors before passing them to GSAP to avoid missing-target warnings.',
          'Do not claim a sequenced motion effect unless the code implements it on the named elements. For example, dot-by-dot logo reveals need separate dot nodes/classes and a GSAP/CSS stagger over those nodes, not one whole-image fade.',
        ],
      },
    },
    {
      id: 'ref-spore-design-asset-tools',
      label: 'Spore Design Asset Tools',
      description: 'Rules for generated images, background removal, tracing, and media ingestion.',
      aspects: {
        generated_assets: [
          'Use generate_design_image only for raster support assets or explicit image generation/editing requests, then place the stored /files asset inside a code artifact.',
          'Use remove_design_background when an uploaded or generated raster image needs to become a reusable transparent PNG/foreground asset.',
          'Use trace_design_image only when the user explicitly asks to vectorize or trace an image. Do not trace uploaded brand marks unless requested.',
        ],
        ingestion: [
          'Visual assets must have visual_ready summaries before they are used as known visual content. Code/text/nonvisual assets get local extraction summaries and are marked nonvisual_ready without VLM calls.',
          'Saved browser pages (.html/.mhtml/.webarchive) are viewable references: render them, extract page tokens/layout/resources, and store them as project page-reference graph nodes before redesign work.',
          'If VLM analysis is blank or fails twice, inspect local facts and ask a focused question only if visual content remains genuinely unknowable.',
        ],
      },
    },
    {
      id: 'ref-spore-design-verification',
      label: 'Spore Design Verification',
      description: 'Renderability checks and repair behavior.',
      aspects: {
        verification: [
          'Before final delivery after creating or revising a visual board, call verify_design_board with the current user request.',
          'Verification is deterministic renderability checking: browser errors, blocking runtime errors, missing CSS, broken local asset paths, SVG reference issues, and preview-fit risks.',
          'If verify_design_board returns verified:true or needsRevision:false, treat warnings as informational. Do not run another mutation tool just to satisfy warnings.',
          'If verification needs revision, use affectedArtboards/repairArtboards to repair only the broken artboard ids on the same artifact. Do not restart unaffected artboards and do not create a new artifact for verification repair.',
        ],
      },
    },
    {
      id: 'ref-spore-design-orchestration',
      label: 'Spore Design Orchestration',
      description: 'How to choose serial, parallel, or hybrid artboard workers.',
      aspects: {
        worker_modes: [
          'Use parallel workers only for explicit abstract/directional exploration: independent visual directions, logo variants, icon sets, mood tiles, style tiles, and divergent brand routes.',
          'Use serial workers for concrete surfaces and cohesive deliverables even when they have multiple options: websites, pages, app screens, name tags, badges, posters, flows, storyboards, decks, and conference collateral.',
          'Use hybrid workers when artboards should share one selected shell/design family, such as expanding A2 into product states. Do not parallelize selected-design states because workers drift.',
        ],
      },
    },
    {
      id: 'ref-spore-design-handoff',
      label: 'Spore Design Handoff',
      description: 'How to package design work for implementation agents.',
      aspects: {
        export: [
          'When the user asks for handoff, implementation package, extract, export, or to send a design to a coding agent, call export_design_project.',
          'The handoff ZIP should include README.md, manifest.json, copied assets, artifact previews, raw HTML/CSS/JS, metadata, design cues, colors, decisions, and source mappings.',
        ],
      },
    },
    {
      id: 'ref-spore-design-pattern-quality',
      label: 'Spore Design Pattern Quality',
      description: 'Criteria for shared reusable design knowledge.',
      aspects: {
        quality: [
          'Promote accepted reusable patterns, tokens, component lessons, motion rules, accessibility notes, implementation constraints, and evidence from accepted artifacts.',
          'Do not promote unaccepted experiments, private project specifics, or discarded directions into shared Spore Design memory.',
          'Prefer concrete tokens, spacing rules, component states, and interaction details over vague aesthetic adjectives.',
          'Use record_design_learning for durable mistakes and repairs; choose shared scope only when the lesson generalizes beyond the current project.',
        ],
      },
    },
  ];
}

function hash(value, len = 12) {
  return crypto.createHash('sha256').update(String(value || '')).digest('hex').slice(0, len);
}

function nowIso() {
  return new Date().toISOString();
}

function safeSlug(value, fallback = 'design-project') {
  return String(value || fallback)
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 64) || fallback;
}

function safeFileName(value, fallback = 'asset') {
  return String(value || fallback)
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 120) || fallback;
}

function getRegistry(api) {
  return api?._appContext?.tools?._graphRegistry || api?._appContext?.graph?._graphRegistry || null;
}

function getConfig(api) {
  return api?._appContext?.config || api?.getHostConfig?.() || {};
}

function workspaceDir(api) {
  const config = getConfig(api);
  return path.join(config.workspacePath || process.cwd(), 'design');
}

function projectDir(api, slug) {
  return path.join(workspaceDir(api), 'projects', safeSlug(slug));
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function readJsonFile(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonFile(file, value) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, file);
}

function parseJson(value, fallback) {
  if (value == null || value === '') return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function ensureColumn(db, table, column, definition) {
  const safeTable = String(table || '').replace(/[^a-zA-Z0-9_]/g, '');
  const safeColumn = String(column || '').replace(/[^a-zA-Z0-9_]/g, '');
  if (!safeTable || !safeColumn) throw new Error('Invalid schema migration target');
  const cols = db.prepare(`PRAGMA table_info(${safeTable})`).all();
  if (cols.some(col => col.name === safeColumn)) return;
  db.exec(`ALTER TABLE ${safeTable} ADD COLUMN ${safeColumn} ${definition}`);
}

function manifestPath(api, slug) {
  return path.join(projectDir(api, slug), 'project.json');
}

function assetsPath(api, slug) {
  return path.join(projectDir(api, slug), 'assets.json');
}

function artifactsPath(api, slug) {
  return path.join(projectDir(api, slug), 'artifacts.json');
}

function decisionsPath(api, slug) {
  return path.join(projectDir(api, slug), 'decisions.json');
}

function tokensPath(api, slug) {
  return path.join(projectDir(api, slug), 'design-system.json');
}

function messagesPath(api, slug) {
  return path.join(projectDir(api, slug), 'messages.json');
}

function ensureDesignTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS design_project_meta (
      slug TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT DEFAULT '',
      brief TEXT DEFAULT '',
      aspirations TEXT DEFAULT '',
      created_at TEXT,
      created_by TEXT,
      design_kb_slug TEXT,
      identity_key TEXT,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS design_assets (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      mime_type TEXT DEFAULT '',
      kind TEXT DEFAULT 'document',
      path TEXT DEFAULT '',
      bytes INTEGER DEFAULT 0,
      notes TEXT DEFAULT '',
      analysis_status TEXT DEFAULT 'recorded',
      created_at TEXT,
      metadata_json TEXT DEFAULT '{}'
    );
    CREATE TABLE IF NOT EXISTS design_artifacts (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      summary TEXT DEFAULT '',
      status TEXT DEFAULT 'draft',
      accepted_version_id TEXT,
      artifact_type TEXT DEFAULT 'board',
      layout_mode TEXT DEFAULT 'options',
      state_count INTEGER,
      variant_count INTEGER,
      metadata_json TEXT DEFAULT '{}',
      created_at TEXT,
      updated_at TEXT
    );
    CREATE TABLE IF NOT EXISTS design_artifact_sources (
      artifact_id TEXT NOT NULL,
      asset_id TEXT NOT NULL,
      PRIMARY KEY (artifact_id, asset_id),
      FOREIGN KEY (artifact_id) REFERENCES design_artifacts(id) ON DELETE CASCADE,
      FOREIGN KEY (asset_id) REFERENCES design_assets(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS design_artifact_versions (
      id TEXT PRIMARY KEY,
      artifact_id TEXT NOT NULL,
      html TEXT DEFAULT '',
      css TEXT DEFAULT '',
      js TEXT DEFAULT '',
      project_json TEXT DEFAULT '',
      summary TEXT DEFAULT '',
      change_summary TEXT DEFAULT '',
      metadata_json TEXT DEFAULT '{}',
      created_at TEXT,
      FOREIGN KEY (artifact_id) REFERENCES design_artifacts(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_design_artifact_versions_artifact ON design_artifact_versions(artifact_id, created_at);
    CREATE TABLE IF NOT EXISTS design_decisions (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      summary TEXT DEFAULT '',
      rationale TEXT DEFAULT '',
      status TEXT DEFAULT 'accepted',
      artifact_id TEXT,
      version_id TEXT,
      source_asset_ids_json TEXT DEFAULT '[]',
      created_at TEXT
    );
    CREATE TABLE IF NOT EXISTS design_system (
      id TEXT PRIMARY KEY CHECK (id = 'current'),
      tokens_json TEXT DEFAULT '{}',
      rules_json TEXT DEFAULT '[]',
      updated_at TEXT
    );
    CREATE TABLE IF NOT EXISTS design_asset_analysis (
      id TEXT PRIMARY KEY,
      asset_id TEXT,
      tool TEXT DEFAULT '',
      status TEXT DEFAULT 'recorded',
      analysis TEXT DEFAULT '',
      created_at TEXT,
      metadata_json TEXT DEFAULT '{}',
      FOREIGN KEY (asset_id) REFERENCES design_assets(id) ON DELETE SET NULL
    );
    CREATE INDEX IF NOT EXISTS idx_design_asset_analysis_asset ON design_asset_analysis(asset_id, created_at);
    CREATE TABLE IF NOT EXISTS design_messages (
      id TEXT PRIMARY KEY,
      role TEXT NOT NULL,
      text TEXT DEFAULT '',
      created_at TEXT,
      metadata_json TEXT DEFAULT '{}'
    );
    CREATE INDEX IF NOT EXISTS idx_design_messages_created ON design_messages(created_at);
    CREATE TABLE IF NOT EXISTS design_code_index_files (
      id TEXT PRIMARY KEY,
      asset_id TEXT,
      path TEXT DEFAULT '',
      language TEXT DEFAULT '',
      bytes INTEGER DEFAULT 0,
      content_hash TEXT DEFAULT '',
      indexed_at TEXT,
      summary TEXT DEFAULT '',
      metadata_json TEXT DEFAULT '{}',
      FOREIGN KEY (asset_id) REFERENCES design_assets(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_design_code_index_files_asset ON design_code_index_files(asset_id);
    CREATE INDEX IF NOT EXISTS idx_design_code_index_files_path ON design_code_index_files(path);
    CREATE TABLE IF NOT EXISTS design_code_index_symbols (
      id TEXT PRIMARY KEY,
      file_id TEXT,
      asset_id TEXT,
      name TEXT DEFAULT '',
      qname TEXT DEFAULT '',
      kind TEXT DEFAULT '',
      language TEXT DEFAULT '',
      file_path TEXT DEFAULT '',
      start_line INTEGER DEFAULT 0,
      end_line INTEGER DEFAULT 0,
      signature TEXT DEFAULT '',
      container TEXT DEFAULT '',
      exported INTEGER DEFAULT 0,
      metadata_json TEXT DEFAULT '{}',
      FOREIGN KEY (file_id) REFERENCES design_code_index_files(id) ON DELETE CASCADE,
      FOREIGN KEY (asset_id) REFERENCES design_assets(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_design_code_symbols_name ON design_code_index_symbols(name);
    CREATE INDEX IF NOT EXISTS idx_design_code_symbols_qname ON design_code_index_symbols(qname);
    CREATE INDEX IF NOT EXISTS idx_design_code_symbols_file ON design_code_index_symbols(file_path);
    CREATE TABLE IF NOT EXISTS design_code_index_imports (
      id TEXT PRIMARY KEY,
      file_id TEXT,
      asset_id TEXT,
      source TEXT DEFAULT '',
      imported TEXT DEFAULT '',
      line INTEGER DEFAULT 0,
      FOREIGN KEY (file_id) REFERENCES design_code_index_files(id) ON DELETE CASCADE,
      FOREIGN KEY (asset_id) REFERENCES design_assets(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_design_code_imports_source ON design_code_index_imports(source);
    CREATE TABLE IF NOT EXISTS design_code_index_calls (
      id TEXT PRIMARY KEY,
      file_id TEXT,
      asset_id TEXT,
      caller_qname TEXT DEFAULT '',
      callee_name TEXT DEFAULT '',
      line INTEGER DEFAULT 0,
      FOREIGN KEY (file_id) REFERENCES design_code_index_files(id) ON DELETE CASCADE,
      FOREIGN KEY (asset_id) REFERENCES design_assets(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_design_code_calls_callee ON design_code_index_calls(callee_name);
  `);
  ensureColumn(db, 'design_artifacts', 'artifact_type', "TEXT DEFAULT 'board'");
  ensureColumn(db, 'design_artifacts', 'layout_mode', "TEXT DEFAULT 'options'");
  ensureColumn(db, 'design_artifacts', 'state_count', 'INTEGER');
  ensureColumn(db, 'design_artifacts', 'variant_count', 'INTEGER');
  ensureColumn(db, 'design_artifacts', 'metadata_json', "TEXT DEFAULT '{}'");
  ensureColumn(db, 'design_artifact_versions', 'project_json', "TEXT DEFAULT ''");
  ensureColumn(db, 'design_artifact_versions', 'metadata_json', "TEXT DEFAULT '{}'");
  ensureColumn(db, 'design_assets', 'metadata_json', "TEXT DEFAULT '{}'");
}

function migrateLegacyJsonState(api, slug, db) {
  const key = `${slug}:${projectDir(api, slug)}`;
  if (MIGRATED_DESIGN_STATE.has(key)) return;
  MIGRATED_DESIGN_STATE.add(key);

  const project = readJsonFile(manifestPath(api, slug), null);
  if (project) {
    db.prepare(`
      INSERT OR IGNORE INTO design_project_meta
        (slug, name, description, brief, aspirations, created_at, created_by, design_kb_slug, identity_key, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      slug,
      project.name || slug,
      project.description || '',
      project.brief || '',
      project.aspirations || '',
      project.createdAt || nowIso(),
      project.createdBy || null,
      project.designKbSlug || DESIGN_KB_SLUG,
      project.identityKey || null,
      nowIso(),
    );
  }

  const assets = readJsonFile(assetsPath(api, slug), { assets: [] }).assets || [];
  const legacyAssetIds = new Set(assets.map(asset => asset.id).filter(Boolean));
  for (const asset of assets) {
    db.prepare(`
      INSERT OR IGNORE INTO design_assets
        (id, name, mime_type, kind, path, bytes, notes, analysis_status, created_at, metadata_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      asset.id,
      asset.name || asset.id,
      asset.mimeType || '',
      asset.kind || 'document',
      asset.path || '',
      Number(asset.bytes || 0),
      asset.notes || '',
      asset.analysisStatus || 'recorded',
      asset.createdAt || nowIso(),
      JSON.stringify(asset.metadata || {}),
    );
  }

  const artifacts = readJsonFile(artifactsPath(api, slug), { artifacts: [] }).artifacts || [];
  for (const artifact of artifacts) {
    const artifactMetadata = artifactMetadataFromInput(artifact, artifact.metadata || {});
    artifactMetadata.sourceAssetIds = (artifactMetadata.sourceAssetIds || []).filter(assetId => legacyAssetIds.has(assetId));
    db.prepare(`
      INSERT OR IGNORE INTO design_artifacts
        (id, title, summary, status, accepted_version_id, artifact_type, layout_mode, state_count, variant_count, metadata_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      artifact.id,
      artifact.title || artifact.id,
      artifact.summary || '',
      artifact.status || 'draft',
      artifact.acceptedVersionId || null,
      artifactMetadata.artifactType || 'board',
      artifactMetadata.layoutMode || 'options',
      artifactMetadata.stateCount || null,
      artifactMetadata.variantCount || null,
      JSON.stringify(artifactMetadata),
      artifact.createdAt || nowIso(),
      artifact.updatedAt || artifact.createdAt || nowIso(),
    );
    for (const assetId of artifactMetadata.sourceAssetIds || []) {
      db.prepare('INSERT OR IGNORE INTO design_artifact_sources (artifact_id, asset_id) VALUES (?, ?)')
        .run(artifact.id, assetId);
    }
    for (const version of artifact.versions || []) {
      const versionMetadata = artifactMetadataFromInput(version, version.metadata || artifactMetadata);
      db.prepare(`
        INSERT OR IGNORE INTO design_artifact_versions
          (id, artifact_id, html, css, js, summary, change_summary, metadata_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        version.id,
        artifact.id,
        version.html || '',
        version.css || '',
        version.js || '',
        version.summary || '',
        version.changeSummary || '',
        JSON.stringify(versionMetadata),
        version.createdAt || nowIso(),
      );
    }
  }

  const decisions = readJsonFile(decisionsPath(api, slug), { decisions: [] }).decisions || [];
  for (const decision of decisions) {
    db.prepare(`
      INSERT OR IGNORE INTO design_decisions
        (id, title, summary, rationale, status, artifact_id, version_id, source_asset_ids_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      decision.id,
      decision.title || decision.id,
      decision.summary || decision.content || '',
      decision.rationale || '',
      decision.status || 'accepted',
      decision.artifactId || null,
      decision.versionId || null,
      JSON.stringify(decision.sourceAssetIds || []),
      decision.createdAt || nowIso(),
    );
  }

  const designSystem = readJsonFile(tokensPath(api, slug), { tokens: {}, rules: [] });
  if (Object.keys(designSystem.tokens || {}).length || (designSystem.rules || []).length) {
    db.prepare(`
      INSERT OR IGNORE INTO design_system (id, tokens_json, rules_json, updated_at)
      VALUES ('current', ?, ?, ?)
    `).run(JSON.stringify(designSystem.tokens || {}), JSON.stringify(designSystem.rules || []), nowIso());
  }

  const messages = readJsonFile(messagesPath(api, slug), { messages: [] }).messages || [];
  for (const msg of messages) {
    db.prepare(`
      INSERT OR IGNORE INTO design_messages (id, role, text, created_at, metadata_json)
      VALUES (?, ?, ?, ?, ?)
    `).run(
      msg.id || `msg-${hash(`${msg.role}:${msg.text || msg.content}:${msg.createdAt || ''}:${crypto.randomUUID()}`)}`,
      msg.role || 'assistant',
      msg.text || msg.content || '',
      msg.createdAt || nowIso(),
      JSON.stringify(msg.metadata || {}),
    );
  }
}

function withDesignDb(api, slug, fn, opts = {}) {
  const handle = openGraphDb(api, slug);
  if (!handle?.db) {
    if (opts.allowMissing) return null;
    throw new Error('Design project database unavailable');
  }
  try {
    ensureDesignTables(handle.db);
    migrateLegacyJsonState(api, slug, handle.db);
    return fn(handle.db);
  } finally {
    handle.close();
  }
}

function json(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

async function readJsonBody(req, maxBytes = MAX_JSON_BYTES) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (Buffer.byteLength(body) > maxBytes) throw new Error('Request body too large');
  }
  if (!body.trim()) return {};
  return JSON.parse(body);
}

async function readRawBody(req, maxBytes) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw new Error('Request body too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function parseContentDisposition(value = '') {
  const out = {};
  for (const part of String(value || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim().toLowerCase();
    let val = part.slice(idx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[key] = val.replace(/\\"/g, '"');
  }
  return out;
}

function safeUploadRelativePath(value) {
  const raw = String(value || '').replace(/\\/g, '/').trim();
  if (!raw || raw.startsWith('/') || /^[a-zA-Z]:\//.test(raw)) {
    return safeFileName(path.basename(raw || 'asset'), 'asset');
  }
  const parts = raw.split('/').filter(Boolean);
  if (!parts.length || parts.some(part => part === '..')) {
    return safeFileName(path.basename(raw || 'asset'), 'asset');
  }
  const safeParts = parts.map(part => safeFileName(part, 'asset')).filter(Boolean);
  return safeParts.length ? safeParts.join('/') : safeFileName(path.basename(raw || 'asset'), 'asset');
}

function parseMultipartBody(buffer, boundary) {
  if (!boundary) throw new Error('Missing multipart boundary');
  const sep = Buffer.from(`--${boundary}`);
  const fields = {};
  const files = [];
  let pos = 0;
  while (pos < buffer.length) {
    const start = buffer.indexOf(sep, pos);
    if (start === -1) break;
    const next = buffer.indexOf(sep, start + sep.length);
    if (next === -1) break;
    let part = buffer.subarray(start + sep.length, next);
    if (part.subarray(0, 2).toString('binary') === '\r\n') part = part.subarray(2);
    if (part.subarray(0, 2).toString('binary') === '--') break;
    const headerEnd = part.indexOf('\r\n\r\n');
    if (headerEnd === -1) {
      pos = next;
      continue;
    }
    const headerLines = part.subarray(0, headerEnd).toString('utf8').split('\r\n');
    const headers = {};
    for (const line of headerLines) {
      const idx = line.indexOf(':');
      if (idx === -1) continue;
      headers[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
    }
    const disposition = parseContentDisposition(headers['content-disposition'] || '');
    const name = disposition.name || '';
    let body = part.subarray(headerEnd + 4);
    if (body.length >= 2 && body[body.length - 2] === 13 && body[body.length - 1] === 10) {
      body = body.subarray(0, body.length - 2);
    }
    if (disposition.filename != null) {
      const relativePath = safeUploadRelativePath(disposition.filename || 'asset');
      files.push({
        field: name || 'files',
        name: safeFileName(path.basename(relativePath || disposition.filename || 'asset'), 'asset'),
        relativePath,
        mimeType: headers['content-type'] || 'application/octet-stream',
        buffer: Buffer.from(body),
      });
    } else if (name) {
      fields[name] = body.toString('utf8');
    }
    pos = next;
  }
  return { fields, files };
}

function pluginPath(parsed) {
  const raw = String(parsed?.urlPath || '');
  const prefix = `/api/plugins/${PLUGIN_ID}`;
  if (raw.startsWith(prefix)) return raw.slice(prefix.length) || '/';
  return raw || '/';
}

function routeParts(parsed) {
  return pluginPath(parsed).split('/').filter(Boolean).map(x => decodeURIComponent(x));
}

function openGraphDb(api, slug) {
  const learner = api?._appContext?.learner || api?._appContext?.tools?.learner || null;
  const fromLearner = learner?.getGraphDb?.(slug);
  if (fromLearner) return { db: fromLearner, close: () => {} };
  const registry = getRegistry(api);
  const dbPath = registry?.getDbPath?.(slug);
  if (!dbPath) return null;
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode=WAL');
  db.exec('PRAGMA busy_timeout=5000');
  return { db, close: () => { try { db.close(); } catch {} } };
}

function ensureNode(db, node) {
  const id = String(node.id);
  const extra = JSON.stringify(node.extra || {});
  const extractedWith = node.extractedWith || GRAPH_EXTRACTED_WITH;
  db.prepare(`
    INSERT OR IGNORE INTO nodes (id, label, type, description, importance, mentions, provenance, extracted_with, extracted_at, extra)
    VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
  `).run(
    id,
    node.label || id,
    node.type || 'concept',
    node.description || '',
    node.importance || 6,
    node.provenance || SOURCE,
    extractedWith,
    node.extractedAt || nowIso(),
    extra,
  );
  db.prepare('UPDATE nodes SET label = ?, type = ?, description = ?, importance = ?, extracted_with = ?, updated = CURRENT_TIMESTAMP, extra = ? WHERE id = ?')
    .run(node.label || id, node.type || 'concept', node.description || '', node.importance || 6, extractedWith, extra, id);
}

function ensureAspect(db, nodeId, name, weight = 7, extractedWith = GRAPH_EXTRACTED_WITH) {
  let row = db.prepare('SELECT id FROM aspects WHERE node_id = ? AND name = ?').get(nodeId, name);
  if (!row) {
    db.prepare('INSERT INTO aspects (node_id, name, weight, extracted_with) VALUES (?, ?, ?, ?)')
      .run(nodeId, name, weight, extractedWith);
    row = { id: db.prepare('SELECT last_insert_rowid() AS id').get().id };
  } else {
    db.prepare('UPDATE aspects SET weight = ?, extracted_with = ? WHERE id = ?').run(weight, extractedWith, row.id);
  }
  return row.id;
}

function replaceAspectAttributes(db, nodeId, name, attrs, weight = 7, extractedWith = GRAPH_EXTRACTED_WITH) {
  const aspectId = ensureAspect(db, nodeId, name, weight, extractedWith);
  db.prepare('DELETE FROM attributes WHERE aspect_id = ? AND extracted_with IN (?, ?)').run(aspectId, extractedWith, SOURCE);
  const stmt = db.prepare('INSERT INTO attributes (aspect_id, content, importance, source, extracted_with) VALUES (?, ?, ?, ?, ?)');
  for (const attr of attrs.map(a => String(a || '').trim()).filter(Boolean)) {
    stmt.run(aspectId, attr, weight, SOURCE, extractedWith);
  }
}

function ensureEdge(db, source, target, type, weight = 0.8, extractedWith = GRAPH_EXTRACTED_WITH) {
  const exists = db.prepare('SELECT id FROM edges WHERE source = ? AND target = ? AND type = ?').get(source, target, type);
  if (!exists) {
    db.prepare('INSERT INTO edges (source, target, type, weight, extracted_with, confidence) VALUES (?, ?, ?, ?, ?, ?)')
      .run(source, target, type, weight, extractedWith, 'explicit');
  } else {
    db.prepare('UPDATE edges SET weight = ?, extracted_with = ? WHERE id = ?').run(weight, extractedWith, exists.id);
  }
}

function pruneNonDesignReferenceNodes(api, slug) {
  const handle = openGraphDb(api, slug);
  if (!handle?.db) return 0;
  let removed = 0;
  try {
    handle.db.exec('PRAGMA foreign_keys=ON');
    const rows = handle.db.prepare(`
      SELECT id
        FROM nodes
       WHERE type = 'reference'
         AND id LIKE 'ref-%'
         AND id NOT LIKE 'ref-spore-design-%'
    `).all();
    const ids = rows.map(row => row.id).filter(Boolean);
    if (!ids.length) return 0;
    const q = ids.map(() => '?').join(',');
    handle.db.exec('BEGIN');
    try {
      handle.db.prepare(`DELETE FROM edges WHERE source IN (${q}) OR target IN (${q})`).run(...ids, ...ids);
      try { handle.db.prepare(`DELETE FROM aliases WHERE node_id IN (${q})`).run(...ids); } catch {}
      removed = handle.db.prepare(`DELETE FROM nodes WHERE id IN (${q})`).run(...ids).changes || 0;
      handle.db.exec('COMMIT');
    } catch (e) {
      handle.db.exec('ROLLBACK');
      throw e;
    }
  } finally {
    handle.close();
  }
  if (removed) getRegistry(api)?.refreshStats?.(slug);
  return removed;
}

function seedDesignReferences(api, slug, kind) {
  pruneNonDesignReferenceNodes(api, slug);
  const handle = openGraphDb(api, slug);
  if (!handle?.db) return;
  const refs = designReferenceBlueprints(kind);

  try {
    for (const ref of refs) {
      ensureNode(handle.db, { ...ref, type: 'reference', importance: 8 });
      for (const [aspect, attrs] of Object.entries(ref.aspects || {})) {
        replaceAspectAttributes(handle.db, ref.id, aspect, attrs, 8);
      }
    }
  } finally {
    handle.close();
  }
  getRegistry(api)?.refreshStats?.(slug);
}

function readDesignReferenceNodes(api, slug, prefixes = ['ref-spore-design-%'], options = {}) {
  const handle = openGraphDb(api, slug);
  if (!handle?.db) return [];
  const maxRefs = Math.max(1, Math.min(50, Number(options.maxRefs) || 20));
  const maxAspects = Math.max(1, Math.min(20, Number(options.maxAspects) || 8));
  const maxAttributes = Math.max(1, Math.min(20, Number(options.maxAttributes) || 6));
  try {
    const likes = prefixes.map(() => 'id LIKE ?').join(' OR ');
    const rows = handle.db.prepare(`
      SELECT id, label, description
        FROM nodes
       WHERE type = 'reference'
         AND (${likes})
       ORDER BY importance DESC, id ASC
       LIMIT ?
    `).all(...prefixes, maxRefs);
    const includeIds = Array.isArray(options.includeIds)
      ? new Set(options.includeIds.map(id => String(id || '').trim()).filter(Boolean))
      : null;
    return rows.filter(row => !includeIds || includeIds.has(row.id)).map(row => {
      const aspects = handle.db.prepare(`
        SELECT id, name
          FROM aspects
         WHERE node_id = ?
         ORDER BY weight DESC, name ASC
         LIMIT ?
      `).all(row.id, maxAspects).map(aspect => ({
        name: aspect.name,
        attributes: handle.db.prepare(`
          SELECT content
            FROM attributes
           WHERE aspect_id = ?
           ORDER BY importance DESC, id ASC
           LIMIT ?
        `).all(aspect.id, maxAttributes).map(attr => String(attr.content || '').trim()).filter(Boolean),
      })).filter(aspect => aspect.attributes.length);
      return { ...row, aspects };
    }).filter(ref => ref.aspects.length);
  } finally {
    handle.close();
  }
}

function renderDesignReferenceSection(api, slug, options = {}) {
  const refs = readDesignReferenceNodes(api, slug, options.prefixes, options);
  if (!refs.length) return '';
  const lines = [
    options.heading || `### Design Reference Nodes (${slug})`,
    options.note || '_Loaded from this scoped graph, not from unrelated Core/channel/web memory._',
  ];
  for (const ref of refs) {
    const desc = ref.description ? `: ${ref.description}` : '';
    lines.push(`- **${ref.label || ref.id}**${desc}`);
    for (const aspect of ref.aspects) {
      lines.push(`  - ${aspect.name}: ${aspect.attributes.join(' ')}`);
    }
  }
  return lines.join('\n');
}

function renderDesignOperatingReferences(api, opts = {}, options = {}) {
  if (!api) return '';
  const project = opts.designContext || {};
  const env = opts.memoryEnvelope || {};
  const projectSlug = project.projectSlug || env.designProjectSlug || env.primarySlug || null;
  const designKbSlug = env.designKbSlug || DESIGN_KB_SLUG;
  const sections = [];
  const workerSharedIds = [
    'ref-spore-design-context',
    'ref-spore-design-slot-canvas',
    'ref-spore-design-svg-vector',
    'ref-spore-design-code-index',
    'ref-spore-design-toolkit-runtime',
    'ref-spore-design-asset-tools',
    'ref-spore-design-orchestration',
  ];
  if (projectSlug) {
    const projectRefs = renderDesignReferenceSection(api, projectSlug, {
      prefixes: ['ref-spore-design-project-%'],
      heading: `### Project Design Reference Nodes (${projectSlug})`,
      note: '_Project-local operating rules and project memory contract._',
      maxRefs: 8,
      maxAspects: 8,
      maxAttributes: 6,
    });
    if (projectRefs) sections.push(projectRefs);
  }
  if (designKbSlug) {
    const kbRefs = renderDesignReferenceSection(api, designKbSlug, {
      prefixes: ['ref-spore-design-%'],
      heading: '### Shared Spore Design Reference Nodes',
      note: '_Reusable Spore Design operating playbooks from the design knowledge graph._',
      includeIds: options.worker ? workerSharedIds : null,
      maxRefs: 20,
      maxAspects: 10,
      maxAttributes: 8,
    });
    if (kbRefs) sections.push(kbRefs);
  }
  if (!sections.length) return '';
  return ['## Spore Design Operating Reference Nodes', ...sections].join('\n\n');
}

function designBaseContextDirections(role = 'orchestrator', opts = {}) {
  const project = opts.designContext || {};
  const env = opts.memoryEnvelope || {};
  const projectName = project.projectName || env.designProjectSlug || env.primarySlug || 'current design project';
  if (role === 'worker') {
    return [
      '## Spore Design Artboard Worker Base Context',
      `Project: ${projectName}`,
      '- Role: you are a bounded Spore Design worker drafting only the assigned artboard or assigned coherent artboard set for the parent Spore Design orchestrator.',
      '- Scope: use only the scoped design project graph and Spore Design Knowledge Base. Do not use unrelated Core, web, channel, or user graphs.',
      '- Output: Return only valid JSON for the requested payload. Do not create/revise artifacts, verify, export, record decisions, write files, start servers, browse, run shell commands, or message the user.',
      '- Board contract: the orchestrator owns the outer GrapesJS-backed Spore board. Your artboard content must be normal-scale HTML/SVG/CSS/JS or object specs that fill the artboard root; do not build another full canvas or a tiny screenshot.',
      '- Asset contract: assigned assets are scoped inputs. If the artboard/request mentions an existing logo, "our logo", wordmark, brand mark, product image, or uploaded reference, use the assigned asset Preview URL or inspect the assigned asset before deriving exact geometry. Do not approximate exact uploaded assets from memory or from a generic visual summary.',
      '- Saved-page contract: if assigned a saved-page/current-UI asset, use its reconstruction packet as the visual/layout source of truth. If exact DOM/CSS is needed, call inspect_design_asset with detail:"page_content" for that assigned asset before drafting.',
      '- Code asset contract: when assigned uploaded source code, use design_code_overview, search_design_symbols, and get_design_code_snippet to inspect structure and relevant snippets. Use the code index as source evidence; use saved-page visual summaries for what the UI looks like.',
      '- Source assets: include sourceAssetIds only for assigned assets whose project Preview URL appears in your html/css/js. If an exact asset is required but not assigned, say so in notes instead of inventing or redrawing it.',
      '- Toolkit: call inspect_design_toolkit only when a recipe is needed, then use approved runtime helpers such as SporeToolkit.when("gsap") rather than external CDNs or packages.',
      '- Motion truth: describe only the animation you actually coded. If a concept names dots, strokes, letters, or pieces animating independently, expose those as individual elements and target them with real CSS/GSAP sequencing.',
    ].join('\n');
  }
  return [
    '## Spore Design Orchestrator Base Context',
    `Project: ${projectName}`,
    '- Role: interpret the current user request, gather only the missing design context, choose the right design tools, and produce or revise previewable HTML/SVG/CSS/JS boards backed by GrapesJS project data on the canvas.',
    `- Scope: use the scoped design project graph for project truth and ${DESIGN_KB_SLUG} for reusable Spore Design playbooks. Do not rely on unrelated Core, web, channel, or user graphs.`,
    '- Active brief: the current user turn is the active brief and the latest user message is authoritative. Earlier graph memory and selected artifacts support it but must not override explicit new instructions.',
    '- Asset discipline: uploaded assets are project evidence. When the user references "our logo", brand marks, uploaded materials, product imagery, or existing assets, inspect/select the relevant project assets and pass their IDs into design tools as sourceAssetIds or artboard requiredAssetIds. Exact uploaded assets must be rendered from their project Preview URL, or explicitly inspected/derived when the user asks for vector-level reinterpretation.',
    '- Saved-page discipline: when the user uploads or references a browser-saved page/current design/existing site, use the saved page reference extracted into the project graph and inspect_design_asset with detail:"page_content" when needed. Preserve the rendered page layout, panels, spacing, copy, colors, and typography before inventing new structure. Do not infer the page design from filename or generic web memory.',
    '- Code asset discipline: when the user asks to recreate, revamp, preserve, or inspect an uploaded app/codebase/source file, use design_code_overview first, then search_design_symbols/get_design_code_snippet for the relevant components, routes, selectors, or entry points before designing from it.',
    '- Motion truth: do not accept or summarize fake animation claims. If the result claims dot-by-dot, stroke-by-stroke, letter-by-letter, morphing, or reveal sequencing, the saved artifact code must contain separate targets and CSS/GSAP that performs that motion.',
    '- Worker briefing: never ask workers to recreate an uploaded mark from a generic description if an exact asset exists. Give workers the relevant asset IDs plus the intended use of each asset.',
    '- Board workflow: use draft_design_board for options, states, storyboards, logo sheets, decks, comparison boards, and batches. Workers create artboard fragments or objects; the Spore Grapes board supplies labels, frames, scaling, and board chrome.',
    '- Full-view object edits: when the UI supplies a selected object and the user asks to edit/animate/restyle it, use patch_design_object. Do not call draft_design_board for selected-object edits, and do not replace unaffected artboards.',
    '- Execution mode: use parallel only for independent exploratory directions. Use serial for cohesive surfaces/flows and hybrid for multiple states of one selected design so artboards stay visually consistent.',
    '- Artifact workflow: create a new artifact only for a materially new surface, flow, product, platform, or deliverable. For edits and selected-artboard follow-ups, target the current artifact and preserve continuity.',
    '- Verification and repair: verify boards before final delivery with verify_design_board. If verification needs revision, repair only the affected artboards or code path on the same artifact with patch_design_board; do not restart unaffected artboards or create a duplicate artifact for repair.',
    '- Learning: when a user correction or eval failure teaches a durable rule, record it in the design graph instead of relying on chat history.',
  ].join('\n');
}

function ensureDesignKb(api) {
  const registry = getRegistry(api);
  if (!registry) return null;
  let slug = DESIGN_KB_SLUG;
  if (!registry.get?.(slug)) {
    slug = registry.ensureSystemGraph({
      slug: DESIGN_KB_SLUG,
      name: 'Persona Design Knowledge Base',
      description: 'Protected reusable design knowledge distilled from accepted Persona Design work.',
      role: 'design_kb',
      identityKey: DESIGN_KB_SLUG,
      seedProfile: 'design',
      ownerAppId: PLUGIN_ID,
      appScope: 'shared',
    });
  } else {
    const graph = registry.get?.(slug);
    if (graph && (graph.ownerAppId !== PLUGIN_ID || graph.appScope !== 'shared' || graph.seedProfile !== 'design')) {
      graph.ownerAppId = PLUGIN_ID;
      graph.appScope = 'shared';
      graph.seedProfile = 'design';
      registry._save?.();
    }
  }
  seedDesignReferences(api, slug, 'kb');
  return slug;
}

function pruneGeneralDesignReferenceNodes(api) {
  const registry = getRegistry(api);
  const generalSlug = registry?.getGeneralKnowledgeSlug?.();
  if (!generalSlug) return 0;
  const handle = openGraphDb(api, generalSlug);
  if (!handle?.db) return 0;
  try {
    const rows = handle.db.prepare("SELECT id FROM nodes WHERE id LIKE 'ref-spore-design-%' AND extracted_with = ?").all(SOURCE);
    const ids = rows.map(row => row.id).filter(Boolean);
    let removed = 0;
    handle.db.exec('BEGIN');
    try {
      if (ids.length) {
        const placeholders = ids.map(() => '?').join(',');
        handle.db.prepare(`DELETE FROM edges WHERE source IN (${placeholders}) OR target IN (${placeholders})`).run(...ids, ...ids);
        handle.db.prepare(`DELETE FROM attributes WHERE aspect_id IN (SELECT id FROM aspects WHERE node_id IN (${placeholders}))`).run(...ids);
        handle.db.prepare(`DELETE FROM aspects WHERE node_id IN (${placeholders})`).run(...ids);
        removed = handle.db.prepare(`DELETE FROM nodes WHERE id IN (${placeholders})`).run(...ids).changes || 0;
      }
      try {
        handle.db.prepare('DELETE FROM plugin_installs WHERE plugin_id = ?').run(SOURCE);
      } catch {}
      handle.db.exec('COMMIT');
    } catch (e) {
      handle.db.exec('ROLLBACK');
      throw e;
    }
    if (removed) registry?.refreshStats?.(generalSlug);
    return removed;
  } finally {
    handle.close();
  }
}

function designMemoryEnvelope(api, project) {
  const registry = getRegistry(api);
  const designKbSlug = ensureDesignKb(api);
  const readScopes = [];
  const projectGraph = registry?.get?.(project.slug);
  if (projectGraph) {
    readScopes.push({
      slug: project.slug,
      role: DESIGN_PROJECT_ROLE,
      label: project.name || 'Design Project',
      dbPath: registry.getDbPath(project.slug),
      budget: 18,
      operatingRefPrefixes: ['ref-spore-design-project-%'],
      operatingRefHeading: `### Spore Design Project References (${project.slug})`,
      operatingRefNote: '_Project-local design operating rules loaded from graph reference nodes._',
      operatingRefMaxRefs: 20,
      operatingRefMaxAspects: 12,
      operatingRefMaxAttributes: 12,
    });
  }
  if (designKbSlug && registry?.get?.(designKbSlug)) {
    readScopes.push({
      slug: designKbSlug,
      role: 'design_kb',
      label: 'Spore Design Knowledge',
      dbPath: registry.getDbPath(designKbSlug),
      budget: 10,
      operatingRefPrefixes: ['ref-spore-design-%'],
      operatingRefHeading: '### Spore Design Playbooks',
      operatingRefNote: '_Stable design playbooks loaded from the Spore Design Knowledge Base graph._',
      operatingRefMaxRefs: 20,
      operatingRefMaxAspects: 12,
      operatingRefMaxAttributes: 12,
    });
  }
  return {
    version: 1,
    source: SOURCE,
    mode: DESIGN_MODE,
    activeSlug: registry?.getActiveSlug?.() || null,
    primarySlug: project.slug,
    designProjectSlug: project.slug,
    designKbSlug,
    readScopes,
    writeScopes: {
      defaultSlug: project.slug,
      designProjectSlug: project.slug,
      designKbSlug,
      generalKbSlug: registry?.getGeneralKnowledgeSlug?.() || null,
    },
  };
}

function readProjectMetaDb(api, slug) {
  return withDesignDb(api, slug, (db) => {
    const row = db.prepare('SELECT * FROM design_project_meta WHERE slug = ?').get(slug);
    if (!row) return null;
    return {
      slug,
      name: row.name || slug,
      description: row.description || '',
      brief: row.brief || '',
      aspirations: row.aspirations || '',
      createdAt: row.created_at || null,
      createdBy: row.created_by || null,
      designKbSlug: row.design_kb_slug || DESIGN_KB_SLUG,
      identityKey: row.identity_key || null,
    };
  }, { allowMissing: true });
}

function writeProjectMetaDb(api, slug, project) {
  return withDesignDb(api, slug, (db) => {
    db.prepare(`
      INSERT INTO design_project_meta
        (slug, name, description, brief, aspirations, created_at, created_by, design_kb_slug, identity_key, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(slug) DO UPDATE SET
        name = excluded.name,
        description = excluded.description,
        brief = excluded.brief,
        aspirations = excluded.aspirations,
        created_at = excluded.created_at,
        created_by = excluded.created_by,
        design_kb_slug = excluded.design_kb_slug,
        identity_key = excluded.identity_key,
        updated_at = excluded.updated_at
    `).run(
      slug,
      project.name || slug,
      project.description || '',
      project.brief || '',
      project.aspirations || '',
      project.createdAt || nowIso(),
      project.createdBy || null,
      project.designKbSlug || DESIGN_KB_SLUG,
      project.identityKey || null,
      nowIso(),
    );
    db.prepare(`
      INSERT OR IGNORE INTO design_system (id, tokens_json, rules_json, updated_at)
      VALUES ('current', '{}', '[]', ?)
    `).run(nowIso());
  });
}

function readAssetsDb(db) {
  return db.prepare('SELECT * FROM design_assets ORDER BY created_at ASC').all().map(row => {
    const metadata = parseJson(row.metadata_json, {});
    return {
      id: row.id,
      name: row.name,
      mimeType: row.mime_type || '',
      kind: row.kind || 'document',
      path: row.path || '',
      bytes: Number(row.bytes || 0),
      notes: row.notes || '',
      analysisStatus: metadata.ingestion?.status || row.analysis_status || 'recorded',
      createdAt: row.created_at || null,
      metadata,
    };
  });
}

function readArtifactsDb(db) {
  const artifacts = db.prepare('SELECT * FROM design_artifacts ORDER BY created_at ASC').all().map(row => {
    const metadata = artifactMetadataFromInput({
      artifactType: row.artifact_type,
      layoutMode: row.layout_mode,
      stateCount: row.state_count,
      variantCount: row.variant_count,
    }, parseJson(row.metadata_json, {}));
    return {
      id: row.id,
      title: row.title,
      summary: row.summary || '',
      status: row.status || 'draft',
      acceptedVersionId: row.accepted_version_id || null,
      artifactType: metadata.artifactType || 'board',
      layoutMode: metadata.layoutMode || 'options',
      stateCount: metadata.stateCount || null,
      variantCount: metadata.variantCount || null,
      sourceAssetIds: metadata.sourceAssetIds || [],
      metadata,
      createdAt: row.created_at || null,
      updatedAt: row.updated_at || null,
      versions: [],
    };
  });
  const sourceRows = db.prepare('SELECT artifact_id, asset_id FROM design_artifact_sources ORDER BY asset_id ASC').all();
  const byId = new Map(artifacts.map(a => [a.id, a]));
  for (const row of sourceRows) {
    const artifact = byId.get(row.artifact_id);
    if (!artifact) continue;
    artifact.sourceAssetIds = Array.from(new Set([...(artifact.sourceAssetIds || []), row.asset_id].filter(Boolean)));
    artifact.metadata = artifactMetadataFromInput({ sourceAssetIds: artifact.sourceAssetIds }, artifact.metadata || {});
  }
  const versions = db.prepare('SELECT * FROM design_artifact_versions ORDER BY created_at ASC').all();
  for (const row of versions) {
    const artifact = byId.get(row.artifact_id);
    if (!artifact) continue;
    const metadata = artifactMetadataFromInput({}, parseJson(row.metadata_json, artifact.metadata || {}));
    artifact.versions.push({
      id: row.id,
      html: row.html || '',
      css: row.css || '',
      js: row.js || '',
      projectJson: parseJson(row.project_json, null),
      summary: row.summary || '',
      changeSummary: row.change_summary || '',
      metadata,
      createdAt: row.created_at || null,
    });
  }
  return artifacts;
}

function readAssetAnalysesDb(db) {
  return db.prepare('SELECT * FROM design_asset_analysis ORDER BY created_at ASC').all().map(row => ({
    id: row.id,
    assetId: row.asset_id || null,
    tool: row.tool || '',
    status: row.status || 'recorded',
    analysis: row.analysis || '',
    createdAt: row.created_at || null,
    metadata: parseJson(row.metadata_json, {}),
  }));
}

function readDecisionsDb(db) {
  return db.prepare('SELECT * FROM design_decisions ORDER BY created_at ASC').all().map(row => ({
    id: row.id,
    title: row.title,
    summary: row.summary || '',
    rationale: row.rationale || '',
    status: row.status || 'accepted',
    artifactId: row.artifact_id || null,
    versionId: row.version_id || null,
    sourceAssetIds: parseJson(row.source_asset_ids_json, []),
    createdAt: row.created_at || null,
  }));
}

function readDesignSystemDb(db) {
  const row = db.prepare("SELECT * FROM design_system WHERE id = 'current'").get();
  return {
    tokens: parseJson(row?.tokens_json, {}),
    rules: parseJson(row?.rules_json, []),
  };
}

function readMessagesDb(db) {
  return db.prepare('SELECT * FROM design_messages ORDER BY created_at ASC').all().map(row => ({
    id: row.id,
    role: row.role,
    text: row.text || '',
    createdAt: row.created_at || null,
    metadata: parseJson(row.metadata_json, {}),
  }));
}

function appendProjectMessage(api, slug, message = {}) {
  return withDesignDb(api, slug, (db) => {
    const entry = {
      id: message.id || `msg-${hash(`${message.role || 'assistant'}:${message.text || message.content || ''}:${Date.now()}:${crypto.randomUUID()}`)}`,
      role: String(message.role || 'assistant'),
      text: String(message.text || message.content || ''),
      createdAt: message.createdAt || nowIso(),
      metadata: message.metadata || {},
    };
    db.prepare(`
      INSERT INTO design_messages (id, role, text, created_at, metadata_json)
      VALUES (?, ?, ?, ?, ?)
    `).run(entry.id, entry.role, entry.text, entry.createdAt, JSON.stringify(entry.metadata || {}));
    return entry;
  });
}

function projectManifest(api, slug) {
  const registry = getRegistry(api);
  const graph = registry?.get?.(slug);
  stampDesignProjectGraphOwnership(registry, graph);
  const stored = readProjectMetaDb(api, slug) || readJsonFile(manifestPath(api, slug), null);
  if (!graph && !stored) return null;
  return {
    slug,
    name: stored?.name || graph?.name || slug,
    description: stored?.description || graph?.description || '',
    brief: stored?.brief || '',
    aspirations: stored?.aspirations || '',
    createdAt: stored?.createdAt || graph?.created || null,
    createdBy: stored?.createdBy || graph?.createdBy || null,
    designKbSlug: stored?.designKbSlug || DESIGN_KB_SLUG,
    identityKey: stored?.identityKey || null,
  };
}

function stampDesignProjectGraphOwnership(registry, graph) {
  if (!registry || !graph || graph.role !== DESIGN_PROJECT_ROLE) return false;
  let changed = false;
  if (graph.ownerAppId !== PLUGIN_ID) {
    graph.ownerAppId = PLUGIN_ID;
    changed = true;
  }
  if (graph.appScope !== 'project') {
    graph.appScope = 'project';
    changed = true;
  }
  if (changed) registry._save?.();
  return changed;
}

function readProjectBundle(api, slug) {
  const project = projectManifest(api, slug);
  if (!project) return null;
  reconcileLiveDraftArtifactStatuses(api, slug);
  ensureProjectDerivedReferenceAssets(api, slug);
  const state = withDesignDb(api, slug, (db) => ({
    assets: readAssetsDb(db),
    assetAnalyses: readAssetAnalysesDb(db),
    artifacts: readArtifactsDb(db),
    decisions: readDecisionsDb(db),
    designSystem: readDesignSystemDb(db),
    messages: readMessagesDb(db),
  }), { allowMissing: true });
  return {
    project,
    assets: state?.assets || readJsonFile(assetsPath(api, slug), { assets: [] }).assets || [],
    assetAnalyses: state?.assetAnalyses || [],
    artifacts: state?.artifacts || readJsonFile(artifactsPath(api, slug), { artifacts: [] }).artifacts || [],
    decisions: state?.decisions || readJsonFile(decisionsPath(api, slug), { decisions: [] }).decisions || [],
    designSystem: state?.designSystem || readJsonFile(tokensPath(api, slug), { tokens: {}, rules: [] }),
    messages: state?.messages || readJsonFile(messagesPath(api, slug), { messages: [] }).messages || [],
  };
}

function ensureProjectNode(db, project) {
  const nodeId = `design-project-${hash(project.slug)}`;
  ensureNode(db, {
    id: nodeId,
    label: project.name || project.slug,
    type: 'design_project',
    description: project.description || project.brief || 'Persona Design project',
    importance: 8,
    extra: { designProject: true, slug: project.slug },
  });
  replaceAspectAttributes(db, nodeId, 'brief', [project.brief, project.aspirations], 8);
  return nodeId;
}

function fallbackProjectManifest(api, slug) {
  return projectManifest(api, slug) || {
    slug,
    name: getRegistry(api)?.get?.(slug)?.name || slug,
    description: getRegistry(api)?.get?.(slug)?.description || '',
    brief: '',
    aspirations: '',
  };
}

function writeProjectNode(api, project) {
  const handle = openGraphDb(api, project.slug);
  if (!handle?.db) return;
  try {
    ensureProjectNode(handle.db, project);
  } finally {
    handle.close();
  }
  getRegistry(api)?.refreshStats?.(project.slug);
}

function createProject(api, body = {}, user = 'designer') {
  const registry = getRegistry(api);
  if (!registry) throw new Error('Graph registry unavailable');
  const designKbSlug = ensureDesignKb(api);
  const name = String(body.name || '').trim();
  if (!name) throw new Error('Project name is required');
  const identityKey = body.identityKey || `design:${crypto.randomUUID()}`;
  let graph = registry.findByIdentityKey?.(identityKey, DESIGN_PROJECT_ROLE);
  let slug = graph?.slug || `design-project-${hash(identityKey)}`;
  if (!graph) {
    slug = registry.create(name, body.description || body.brief || 'Persona Design project', {
      slug,
      role: DESIGN_PROJECT_ROLE,
      managed: true,
      activationLocked: true,
      seedProfile: 'design',
      source: SOURCE,
      createdBy: SOURCE,
      ownerAppId: PLUGIN_ID,
      appScope: 'project',
      owner: user || 'designer',
      collaborators: user ? [user] : [],
      identityKey,
    });
    graph = registry.get(slug);
  } else if (graph && (graph.ownerAppId !== PLUGIN_ID || graph.appScope !== 'project')) {
    graph.ownerAppId = PLUGIN_ID;
    graph.appScope = 'project';
    registry._save?.();
  }
  const project = {
    slug,
    name,
    description: String(body.description || '').trim(),
    brief: String(body.brief || '').trim(),
    aspirations: String(body.aspirations || '').trim(),
    createdAt: graph?.created || nowIso(),
    createdBy: user || 'designer',
    designKbSlug,
    identityKey,
  };
  ensureDir(projectDir(api, slug));
  ensureDir(path.join(projectDir(api, slug), 'assets'));
  writeProjectMetaDb(api, slug, project);
  seedDesignReferences(api, slug, 'project');
  writeProjectNode(api, project);
  registry.refreshStats?.(slug);
  return readProjectBundle(api, slug);
}

function listProjects(api) {
  const registry = getRegistry(api);
  if (!registry?.list) return [];
  return registry.list()
    .filter(g => g.role === DESIGN_PROJECT_ROLE)
    .map(g => {
      stampDesignProjectGraphOwnership(registry, g);
      return g;
    })
    .map(g => projectManifest(api, g.slug) || {
      slug: g.slug,
      name: g.name,
      description: g.description || '',
      createdAt: g.created || null,
    })
    .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
}

function encodeUrlPath(value) {
  return String(value || '').split('/').filter(Boolean).map(encodeURIComponent).join('/');
}

function assetAnalyzerPath(api, slug, asset) {
  const stored = String(asset?.path || '').trim();
  if (!stored) return '';
  if (path.isAbsolute(stored)) return stored;
  return path.join(projectDir(api, slug), stored);
}

function assetPublicUrl(slug, asset) {
  const stored = String(asset?.path || '').trim();
  if (!stored) return '';
  return `/files/design/projects/${encodeURIComponent(slug)}/${encodeUrlPath(stored)}`;
}

function isInsidePath(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!!rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}

function mimeTypeForFile(filePath, fallback = '') {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  const map = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.svg': 'image/svg+xml',
    '.bmp': 'image/bmp',
    '.avif': 'image/avif',
    '.mp4': 'video/mp4',
    '.mov': 'video/quicktime',
    '.webm': 'video/webm',
    '.mp3': 'audio/mpeg',
    '.wav': 'audio/wav',
    '.m4a': 'audio/mp4',
    '.html': 'text/html',
    '.htm': 'text/html',
    '.mhtml': 'multipart/related',
    '.mht': 'multipart/related',
    '.webarchive': 'application/x-webarchive',
    '.css': 'text/css',
    '.js': 'text/javascript',
    '.json': 'application/json',
    '.md': 'text/markdown',
    '.txt': 'text/plain',
  };
  return map[ext] || fallback || 'application/octet-stream';
}

function safeJsonForScript(value) {
  return JSON.stringify(value || {})
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function normalizeToolkitId(value) {
  const id = String(value || '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '');
  if (id === 'chart' || id === 'charts' || id === 'chart.js') return 'chartjs';
  if (id === 'sortablejs' || id === 'sortable-js') return 'sortable';
  if (id === 'greensock') return 'gsap';
  return id;
}

function normalizeToolkitLibraries(value) {
  const raw = Array.isArray(value) ? value : (typeof value === 'string' ? value.split(',') : []);
  const out = [];
  for (const item of raw) {
    const id = normalizeToolkitId(item);
    if (!id) continue;
    if (!DESIGN_TOOLKIT_LIBRARIES[id]) {
      throw new Error(`Unknown Spore Design toolkit library "${item}"`);
    }
    if (!out.includes(id)) out.push(id);
  }
  return out.slice(0, 8);
}

function toolkitLibrarySummaries() {
  return Object.values(DESIGN_TOOLKIT_LIBRARIES).map(lib => ({
    id: lib.id,
    label: lib.label,
    kind: lib.kind,
    global: lib.global || null,
    useFor: lib.useFor,
    bundled: !!lib.file,
    note: lib.note,
  }));
}

function toolkitScriptTags(libraryIds = []) {
  const ids = normalizeToolkitLibraries(libraryIds);
  const libs = ids.map(id => DESIGN_TOOLKIT_LIBRARIES[id]).filter(Boolean);
  const config = {
    libraries: Object.fromEntries(libs.map(lib => [lib.id, {
      id: lib.id,
      label: lib.label,
      kind: lib.kind,
      global: lib.global || null,
      moduleUrl: lib.kind === 'module' ? lib.moduleUrl : null,
      url: lib.file ? `${DESIGN_TOOLKIT_ROUTE}/${lib.file}` : (lib.moduleUrl || null),
    }])),
  };
  const loader = `<script data-spore-design-toolkit>
(() => {
  const config = ${safeJsonForScript(config)};
  const cache = {};
  const exposeAlias = (id, value) => {
    if (!value || !['object', 'function'].includes(typeof value)) return value;
    try {
      if (!(id in value)) Object.defineProperty(value, id, { value, enumerable: false, configurable: true });
    } catch {}
    return value;
  };
  const get = (id) => {
    const lib = config.libraries[id];
    if (!lib) return null;
    return lib.global ? exposeAlias(id, window[lib.global]) : null;
  };
  const when = (id, onReady, onError) => {
    const lib = config.libraries[id];
    let promise;
    if (!lib) {
      promise = Promise.reject(new Error('Spore Design toolkit library is not loaded: ' + id));
    } else if (lib.kind === 'module') {
      cache[id] = cache[id] || import(lib.moduleUrl).then(value => exposeAlias(id, value));
      promise = cache[id];
    } else {
      const globalValue = get(id);
      promise = globalValue
        ? Promise.resolve(globalValue)
        : Promise.reject(new Error('Spore Design toolkit global was not found: ' + (lib.global || id)));
    }
    if (typeof onReady === 'function') return promise.then(onReady, typeof onError === 'function' ? onError : undefined);
    return promise;
  };
  const api = { libraries: config.libraries, get, when };
  for (const id of Object.keys(config.libraries)) {
    try { Object.defineProperty(api, id, { enumerable: true, get: () => get(id) }); } catch {}
  }
  window.SporeToolkit = Object.freeze(api);
})();
</script>`;
  const scriptTags = libs
    .filter(lib => lib.kind === 'script' && lib.file)
    .map(lib => `<script data-spore-design-toolkit-lib="${escapeHtml(lib.id)}" src="${DESIGN_TOOLKIT_ROUTE}/${escapeHtml(lib.file)}"></script>`);
  return `${loader}\n${scriptTags.join('\n')}`;
}

function inferToolkitLibrariesFromCode(input = {}) {
  const code = [
    String(input.html || ''),
    String(input.css || ''),
    String(input.js || ''),
  ].join('\n').toLowerCase();
  const out = [];
  const add = id => {
    if (DESIGN_TOOLKIT_LIBRARIES[id] && !out.includes(id)) out.push(id);
  };
  if (/\bsporetoolkit\.when\s*\(\s*['"]gsap['"]|\bwindow\.gsap\b|\bgsap\./i.test(code)) add('gsap');
  if (/\bsporetoolkit\.when\s*\(\s*['"]chartjs['"]|\bwindow\.chart\b|\bnew\s+chart\s*\(/i.test(code)) add('chartjs');
  if (/\bsporetoolkit\.when\s*\(\s*['"]sortable['"]|\bnew\s+sortable\s*\(/i.test(code)) add('sortable');
  if (/\bsporetoolkit\.when\s*\(\s*['"]three['"]|\bthree\./i.test(code)) add('three');
  return out;
}

function slotPreviewRuntimeCss(opts = {}) {
  const theme = normalizePreviewTheme(typeof opts === 'string' ? opts : opts.theme);
  const forcedThemeCss = theme === 'dark'
    ? `
    .spore-design-slot-canvas {
      --spore-slot-card-bg: rgba(54, 50, 44, .74);
      --spore-slot-stage-bg: linear-gradient(180deg, rgba(44, 41, 37, .8), rgba(35, 33, 30, .84)), radial-gradient(circle at 18% 20%, rgba(212, 165, 116, .12), transparent 42%);
      --spore-slot-bar-bg: rgba(42, 39, 35, .78);
      --spore-slot-note-bg: rgba(42, 39, 35, .58);
    }`
    : (theme === 'light'
      ? `
    .spore-design-slot-canvas {
      --spore-slot-card-bg: rgba(255, 255, 252, .82);
      --spore-slot-stage-bg: linear-gradient(180deg, rgba(255,255,255,.76), rgba(238,241,232,.78)), radial-gradient(circle at 18% 20%, rgba(133, 162, 116, .12), transparent 38%);
      --spore-slot-bar-bg: rgba(255, 255, 252, .42);
      --spore-slot-note-bg: rgba(255, 255, 252, .32);
    }`
      : '');
  return `
    html,
    body {
      background: transparent !important;
    }
    .spore-design-slot-canvas {
      background: transparent !important;
      background-color: transparent !important;
      --spore-slot-card-bg: rgba(255, 255, 252, .82);
      --spore-slot-stage-bg: linear-gradient(180deg, rgba(255,255,255,.76), rgba(238,241,232,.78)), radial-gradient(circle at 18% 20%, rgba(133, 162, 116, .12), transparent 38%);
      --spore-slot-bar-bg: rgba(255, 255, 252, .42);
      --spore-slot-note-bg: rgba(255, 255, 252, .32);
    }
    @media (prefers-color-scheme: dark) {
      .spore-design-slot-canvas {
        --spore-slot-card-bg: rgba(54, 50, 44, .74);
        --spore-slot-stage-bg: linear-gradient(180deg, rgba(44, 41, 37, .8), rgba(35, 33, 30, .84)), radial-gradient(circle at 18% 20%, rgba(212, 165, 116, .12), transparent 42%);
        --spore-slot-bar-bg: rgba(42, 39, 35, .78);
        --spore-slot-note-bg: rgba(42, 39, 35, .58);
      }
    }
    ${forcedThemeCss}
    .spore-slot {
      background: var(--spore-slot-card-bg) !important;
      background-color: var(--spore-slot-card-bg) !important;
      box-shadow: none !important;
    }
    .spore-slot-stage {
      background: var(--spore-slot-stage-bg) !important;
    }
    .spore-slot-bar {
      background: var(--spore-slot-bar-bg) !important;
      background-color: var(--spore-slot-bar-bg) !important;
    }
    .spore-slot-note,
    .spore-slot-empty,
    .spore-slot-fullscreen,
    .spore-slot-fullbar,
    .spore-slot-fullbody {
      background: transparent !important;
      background-color: transparent !important;
    }
    .spore-design-slot-canvas[data-slot-frame="presentation"] .spore-slot-grid {
      max-width: 1500px;
    }
    .spore-slot-stage[data-fit="contain"] > .spore-slot-fit,
    .spore-slot-stage:not([data-fit]) > .spore-slot-fit {
      width: 100%;
      height: 100%;
      min-width: 0;
      min-height: 0;
      display: grid;
      place-items: center;
    }
    .spore-slot-stage[data-fit="cover"] > .spore-slot-fit {
      width: 100%;
      height: 100%;
      min-width: 0;
      min-height: 0;
    }
    .spore-slot-stage[data-frame="presentation"] > .spore-slot-fit,
    .spore-slot-stage[data-frame="design"] > .spore-slot-fit {
      width: var(--slot-design-width, 1280px);
      height: var(--slot-design-height, 720px);
      max-width: none;
      max-height: none;
      min-width: 0;
      min-height: 0;
      display: grid;
      place-items: center;
      justify-self: start;
      align-self: start;
      transform-origin: top left;
    }
    .spore-slot-stage[data-frame="presentation"] .spore-slot-fit > *,
    .spore-slot-stage[data-frame="design"] .spore-slot-fit > * {
      box-sizing: border-box;
      width: 100% !important;
      height: 100% !important;
      max-width: none !important;
      max-height: none !important;
    }
    .spore-slot-stage[data-fit="contain"] .spore-slot-fit > svg,
    .spore-slot-stage:not([data-fit]) .spore-slot-fit > svg {
      width: 100% !important;
      height: auto !important;
      max-width: 100% !important;
      max-height: 100% !important;
      aspect-ratio: 1 / 1;
    }
    .spore-slot-stage .spore-slot-fit > img,
    .spore-slot-stage .spore-slot-fit > canvas,
    .spore-slot-stage .spore-slot-fit > video {
      max-width: 100% !important;
      max-height: 100% !important;
    }
    .spore-slot-stage[data-frame="presentation"] .spore-slot-fit > *,
    .spore-slot-stage[data-frame="design"] .spore-slot-fit > * {
      box-sizing: border-box;
      width: 100% !important;
      height: 100% !important;
      max-width: none !important;
      max-height: none !important;
    }
    .spore-slot-bar {
      grid-template-columns: auto minmax(0, 1fr) auto !important;
    }
    .spore-slot-actions {
      display: flex;
      align-items: center;
      justify-content: flex-end;
      gap: 5px;
      min-width: 0;
    }
    .spore-slot-action,
    .spore-slot-enlarge {
      appearance: none;
      border: 1px solid var(--spore-slot-border, rgba(40, 45, 36, .16));
      border-radius: 5px;
      background: transparent !important;
      background-color: transparent !important;
      color: var(--spore-slot-muted, #42463c);
      cursor: pointer;
      font: 700 11px/1 Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      min-height: 24px;
      padding: 0 8px;
      white-space: nowrap;
    }
    .spore-slot-action[data-spore-slot-action="select"] {
      border-color: color-mix(in srgb, var(--spore-slot-border, rgba(40,45,36,.18)) 70%, var(--spore-slot-inverse-bg, #25231f));
      color: var(--spore-slot-ink, #25231f);
    }
    .spore-slot-enlarge:hover,
    .spore-slot-enlarge:focus-visible,
    .spore-slot-action:hover,
    .spore-slot-action:focus-visible {
      border-color: var(--spore-slot-border, rgba(40, 45, 36, .34));
      background: var(--spore-slot-inverse-bg, #25231f) !important;
      color: var(--spore-slot-inverse-ink, #f7f5ef);
      outline: none;
    }
    .spore-slot-fullscreen[hidden] {
      display: none !important;
    }
    .spore-slot-fullscreen {
      position: fixed;
      inset: 0;
      z-index: 2147483000;
      display: grid;
      grid-template-rows: auto minmax(0, 1fr);
      background:
        linear-gradient(135deg, rgba(251, 250, 244, .98), rgba(234, 238, 229, .96)),
        repeating-linear-gradient(0deg, rgba(42, 50, 37, .08) 0 1px, transparent 1px 32px),
        repeating-linear-gradient(90deg, rgba(42, 50, 37, .06) 0 1px, transparent 1px 32px);
      color: #25231f;
      font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    }
    .spore-slot-fullbar {
      min-width: 0;
      display: grid;
      grid-template-columns: auto minmax(0, 1fr) auto;
      gap: 10px;
      align-items: center;
      padding: 12px 14px;
      border-bottom: 1px solid rgba(40, 45, 36, .14);
      background: rgba(246, 246, 238, .94);
    }
    .spore-slot-fulltitle {
      min-width: 0;
      color: #25231f;
      font-size: 14px;
      font-weight: 750;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .spore-slot-close {
      appearance: none;
      border: 1px solid rgba(40, 45, 36, .18);
      border-radius: 6px;
      background: #25231f;
      color: #f7f5ef;
      cursor: pointer;
      font: 750 12px/1 Inter, ui-sans-serif, system-ui, sans-serif;
      min-height: 30px;
      padding: 0 11px;
    }
    .spore-slot-fullbody {
      min-width: 0;
      min-height: 0;
      display: grid;
      place-items: center;
      padding: 18px;
      overflow: auto;
    }
    .spore-slot-fullbody > .spore-slot-stage {
      box-shadow: 0 22px 70px rgba(34, 39, 31, .22);
      border: 1px solid rgba(40, 45, 36, .14);
      border-radius: 10px;
    }
    body.spore-slot-modal-open {
      overflow: hidden;
    }
  `;
}

function injectIntoHtmlHead(html, addition) {
  if (!addition) return html;
  if (/<head\b[^>]*>/i.test(html)) return html.replace(/<head\b[^>]*>/i, match => `${match}\n${addition}\n`);
  if (/<html\b[^>]*>/i.test(html)) return html.replace(/<html\b[^>]*>/i, match => `${match}\n<head>\n${addition}\n</head>\n`);
  return `${addition}\n${html}`;
}

function serveToolkitAsset(res, parsed) {
  const parts = routeParts(parsed);
  const fileName = safeFileName(path.basename(parts[1] || ''), '');
  const lib = DESIGN_TOOLKIT_ASSET_NAMES.get(fileName);
  if (!lib) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Unknown Persona Design toolkit asset');
    return;
  }
  const filePath = path.join(DESIGN_TOOLKIT_ASSET_DIR, lib.file);
  if (!fs.existsSync(filePath)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Persona Design toolkit asset is not installed');
    return;
  }
  const body = fs.readFileSync(filePath);
  res.writeHead(200, {
    'Content-Type': 'text/javascript; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'public, max-age=31536000, immutable',
  });
  res.end(body);
}

function resolveGrapesAsset(fileName = '') {
  const clean = safeFileName(path.basename(String(fileName || '').split(/[?#]/)[0]), '');
  const allowed = {
    'grapes.min.js': { rel: 'dist/grapes.min.js', type: 'text/javascript; charset=utf-8' },
    'grapes.min.css': { rel: 'dist/css/grapes.min.css', type: 'text/css; charset=utf-8' },
  }[clean];
  if (!allowed) return null;
  const candidates = [
    path.join(__dirname, '..', '..', 'src', 'node_modules', 'grapesjs', allowed.rel),
    path.join(__dirname, '..', 'node_modules', 'grapesjs', allowed.rel),
    path.join(process.cwd(), 'node_modules', 'grapesjs', allowed.rel),
    path.join(process.cwd(), 'src', 'node_modules', 'grapesjs', allowed.rel),
  ];
  for (const filePath of candidates) {
    try {
      if (fs.existsSync(filePath)) return { filePath, contentType: allowed.type };
    } catch {}
  }
  try {
    const resolved = require.resolve(`grapesjs/${allowed.rel}`);
    if (resolved && fs.existsSync(resolved)) return { filePath: resolved, contentType: allowed.type };
  } catch {}
  return null;
}

function serveGrapesAsset(res, parsed) {
  const parts = routeParts(parsed);
  const asset = resolveGrapesAsset(parts[1] || '');
  if (!asset) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('GrapesJS asset is not installed');
    return;
  }
  const body = fs.readFileSync(asset.filePath);
  res.writeHead(200, {
    'Content-Type': asset.contentType,
    'Content-Length': body.length,
    'Cache-Control': 'public, max-age=31536000, immutable',
  });
  res.end(body);
}

function cleanAssetRef(value) {
  if (value == null) return '';
  let out = String(value).trim().replace(/^["'`]+|["'`]+$/g, '');
  try { out = decodeURIComponent(out); } catch {}
  return out;
}

function resolveDesignAsset(api, slug, input = {}, opts = {}) {
  const assets = withDesignDb(api, slug, readAssetsDb, { allowMissing: true }) || [];
  const projectRoot = projectDir(api, slug);
  const workspace = getConfig(api).workspacePath || process.cwd();
  const refs = [
    input.assetId,
    input.path,
    input.file,
    input.filePath,
    input.fileName,
    input.filename,
    input.name,
    input.requestedPath,
  ].map(cleanAssetRef).filter(Boolean);
  let asset = null;

  if (input.assetId) asset = assets.find(a => a.id === String(input.assetId));

  const assetRefs = (candidate) => {
    const analyzer = assetAnalyzerPath(api, slug, candidate);
    const publicUrl = assetPublicUrl(slug, candidate);
    return [
      candidate.id,
      candidate.name,
      candidate.path,
      analyzer,
      publicUrl,
      path.basename(candidate.path || ''),
      path.basename(analyzer || ''),
    ].map(cleanAssetRef).filter(Boolean);
  };

  if (!asset) {
    for (const ref of refs) {
      asset = assets.find(candidate => assetRefs(candidate).some(value => value === ref || value.endsWith(`/${ref}`) || path.basename(value) === path.basename(ref)));
      if (asset) break;
    }
  }

  if (!asset && opts.latest !== false && assets.length) {
    asset = assets.slice().sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))[0];
  }

  const resolveFileRef = (ref) => {
    if (!ref) return '';
    const value = cleanAssetRef(ref);
    const workspacePrefix = `${workspace.replace(/\/+$/, '')}/`;
    const candidates = [];
    if (value.startsWith('/files/design/projects/')) {
      candidates.push(path.join(projectRoot, value.replace(/^\/files\/design\/projects\/[^/]+\//, '')));
    } else if (value.startsWith('/workspace/design/projects/')) {
      candidates.push(path.join(projectRoot, value.replace(/^\/workspace\/design\/projects\/[^/]+\//, '')));
    } else if (value.startsWith(workspacePrefix + 'design/projects/')) {
      candidates.push(path.join(projectRoot, value.slice((workspacePrefix + 'design/projects/').length).replace(/^[^/]+\//, '')));
    } else if (path.isAbsolute(value)) {
      candidates.push(value);
    } else {
      candidates.push(path.join(projectRoot, value));
      candidates.push(path.join(projectRoot, 'assets', path.basename(value)));
    }
    for (const candidate of candidates) {
      if (candidate && isInsidePath(projectRoot, candidate) && fs.existsSync(candidate)) return candidate;
    }
    return '';
  };

  let filePath = asset ? assetAnalyzerPath(api, slug, asset) : '';
  if (!filePath || !fs.existsSync(filePath)) {
    for (const ref of refs) {
      filePath = resolveFileRef(ref);
      if (filePath) break;
    }
  }
  const relPath = filePath && isInsidePath(projectRoot, filePath)
    ? path.relative(projectRoot, filePath).split(path.sep).join('/')
    : (asset?.path || '');
  const publicUrl = asset ? assetPublicUrl(slug, asset) : (relPath ? `/files/design/projects/${encodeURIComponent(slug)}/${encodeUrlPath(relPath)}` : '');
  return { asset, assets, filePath, publicUrl, relPath, projectRoot };
}

function hexColor(r, g, b) {
  return `#${[r, g, b].map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('')}`;
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function dominantColorsFromPixels(pixels, sampleCount) {
  const buckets = new Map();
  for (const [r, g, b] of pixels) {
    const q = v => Math.max(0, Math.min(255, Math.round(v / 32) * 32));
    const key = hexColor(q(r), q(g), q(b));
    buckets.set(key, (buckets.get(key) || 0) + 1);
  }
  return Array.from(buckets.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([hex, count]) => ({ hex, count, ratio: sampleCount ? Number((count / sampleCount).toFixed(3)) : 0 }));
}

function inspectPng(buffer) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (!buffer.subarray(0, 8).equals(signature)) return null;
  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let palette = null;
  let transparency = null;
  const idats = [];
  while (pos + 12 <= buffer.length) {
    const len = buffer.readUInt32BE(pos); pos += 4;
    const type = buffer.toString('ascii', pos, pos + 4); pos += 4;
    const data = buffer.subarray(pos, pos + len); pos += len + 4;
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'PLTE') {
      palette = [];
      for (let i = 0; i + 2 < data.length; i += 3) palette.push([data[i], data[i + 1], data[i + 2]]);
    } else if (type === 'tRNS') {
      transparency = data;
    } else if (type === 'IDAT') {
      idats.push(data);
    } else if (type === 'IEND') {
      break;
    }
  }
  const out = {
    format: 'png',
    width,
    height,
    bitDepth,
    colorType,
    interlace,
    hasAlpha: colorType === 4 || colorType === 6 || !!transparency,
    dominantColors: [],
    sampledPixels: 0,
  };
  const samplesByColorType = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
  const samples = samplesByColorType[colorType];
  if (!width || !height || bitDepth !== 8 || interlace !== 0 || !samples || !idats.length) {
    out.warning = 'PNG color sampling supports non-interlaced 8-bit PNG files only.';
    return out;
  }
  try {
    const inflated = zlib.inflateSync(Buffer.concat(idats));
    const bpp = samples;
    const rowBytes = width * bpp;
    let offset = 0;
    let prev = Buffer.alloc(rowBytes);
    const pixels = [];
    let transparentPixels = 0;
    const step = Math.max(1, Math.floor(Math.sqrt((width * height) / 5000)));
    for (let y = 0; y < height && offset < inflated.length; y += 1) {
      const filter = inflated[offset++];
      const raw = inflated.subarray(offset, offset + rowBytes);
      offset += rowBytes;
      if (raw.length < rowBytes) break;
      const row = Buffer.alloc(rowBytes);
      for (let x = 0; x < rowBytes; x += 1) {
        const left = x >= bpp ? row[x - bpp] : 0;
        const up = prev[x] || 0;
        const upLeft = x >= bpp ? prev[x - bpp] || 0 : 0;
        let value = raw[x];
        if (filter === 1) value += left;
        else if (filter === 2) value += up;
        else if (filter === 3) value += Math.floor((left + up) / 2);
        else if (filter === 4) value += paethPredictor(left, up, upLeft);
        row[x] = value & 0xff;
      }
      if (y % step === 0) {
        for (let x = 0; x < width; x += step) {
          let r = 0; let g = 0; let b = 0; let a = 255;
          const i = x * bpp;
          if (colorType === 6) {
            r = row[i]; g = row[i + 1]; b = row[i + 2]; a = row[i + 3];
          } else if (colorType === 2) {
            r = row[i]; g = row[i + 1]; b = row[i + 2];
          } else if (colorType === 4) {
            r = g = b = row[i]; a = row[i + 1];
          } else if (colorType === 0) {
            r = g = b = row[i];
          } else if (colorType === 3) {
            const idx = row[i];
            const color = palette?.[idx] || [0, 0, 0];
            r = color[0]; g = color[1]; b = color[2]; a = transparency?.[idx] ?? 255;
          }
          if (a < 250) transparentPixels += 1;
          if (a > 10) pixels.push([r, g, b]);
        }
      }
      prev = row;
    }
    out.sampledPixels = pixels.length;
    out.transparentPixels = transparentPixels;
    out.hasAlpha = out.hasAlpha || transparentPixels > 0;
    out.dominantColors = dominantColorsFromPixels(pixels, pixels.length);
  } catch (e) {
    out.warning = `PNG color sampling failed: ${e.message}`;
  }
  return out;
}

function inspectJpeg(buffer) {
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return null;
  let pos = 2;
  while (pos + 9 < buffer.length) {
    if (buffer[pos] !== 0xff) { pos += 1; continue; }
    const marker = buffer[pos + 1];
    pos += 2;
    if (marker === 0xda || marker === 0xd9) break;
    const len = buffer.readUInt16BE(pos);
    if (len < 2 || pos + len > buffer.length) break;
    if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
      return {
        format: 'jpeg',
        width: buffer.readUInt16BE(pos + 5),
        height: buffer.readUInt16BE(pos + 3),
        bitDepth: buffer[pos + 2],
        channels: buffer[pos + 7],
        hasAlpha: false,
        dominantColors: [],
      };
    }
    pos += len;
  }
  return { format: 'jpeg', dominantColors: [], warning: 'Could not read JPEG dimensions.' };
}

function inspectSvg(buffer) {
  const text = buffer.toString('utf8', 0, Math.min(buffer.length, 512 * 1024));
  if (!/<svg[\s>]/i.test(text)) return null;
  const svgTag = text.match(/<svg\b[^>]*>/i)?.[0] || '';
  const attr = (name) => {
    const match = svgTag.match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'));
    return match?.[1] || match?.[2] || match?.[3] || '';
  };
  const parseLength = value => {
    const n = Number(String(value || '').replace(/[^0-9.+-]/g, ''));
    return Number.isFinite(n) && n > 0 ? n : null;
  };
  const viewBox = attr('viewBox') || attr('viewbox');
  const parts = viewBox ? viewBox.split(/[\s,]+/).map(Number).filter(Number.isFinite) : [];
  const colors = Array.from(new Set((text.match(/#[0-9a-f]{3,8}\b/ig) || []).map(c => c.toLowerCase()))).slice(0, 12);
  return {
    format: 'svg',
    width: parseLength(attr('width')) || (parts.length === 4 ? parts[2] : null),
    height: parseLength(attr('height')) || (parts.length === 4 ? parts[3] : null),
    viewBox: parts.length === 4 ? parts : null,
    colorHints: colors,
    hasAlpha: /opacity=|rgba\(|fill=["']none|stroke=["']none/i.test(text),
    dominantColors: colors.map(hex => ({ hex, count: 1, ratio: 0 })),
  };
}

function inspectImageFile(filePath, buffer) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.svg') return inspectSvg(buffer);
  return inspectPng(buffer) || inspectJpeg(buffer) || (buffer.toString('ascii', 0, 6).startsWith('GIF')
    ? { format: 'gif', width: buffer.readUInt16LE(6), height: buffer.readUInt16LE(8), hasAlpha: true, dominantColors: [] }
    : null);
}

function safeJsonForDb(value, maxChars = 24000) {
  try {
    const json = JSON.stringify(value || {});
    if (json.length <= maxChars) return json;
    return JSON.stringify({ truncated: true, preview: json.slice(0, maxChars) });
  } catch {
    return '{}';
  }
}

function mergeAssetMetadata(api, slug, asset, patch = {}, analysisStatus = null) {
  const next = {
    ...(asset?.metadata || {}),
    ...plainObject(patch),
  };
  asset.metadata = next;
  if (analysisStatus) asset.analysisStatus = analysisStatus;
  updateAssetRecordMetadata(api, slug, asset.id, next, analysisStatus);
  upsertAssetNode(api, slug, asset);
  return asset;
}

function truncateText(value, max = 4000) {
  const text = String(value || '').trim();
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

function summarizeInspection(inspection = {}) {
  const image = inspection.image || {};
  const colors = (image.dominantColors || image.colorHints || []).map(c => c.hex || c).filter(Boolean).slice(0, 6);
  return [
    inspection.exists === false ? 'File missing' : '',
    inspection.bytes != null ? `Bytes: ${inspection.bytes}` : '',
    inspection.mimeType ? `MIME type: ${inspection.mimeType}` : '',
    image.width && image.height ? `Dimensions: ${image.width} x ${image.height}` : '',
    image.format ? `Format: ${image.format}` : '',
    image.hasAlpha ? 'Alpha/transparency detected' : '',
    colors.length ? `Dominant/color hints: ${colors.join(', ')}` : '',
    inspection.pageReference ? `Saved page reference: ${savedPageReferenceSummary(inspection.pageReference)}` : '',
    inspection.pageContent?.domOutline ? `Saved page DOM outline available (${inspection.pageContent.domOutline.split('\n').length} lines).` : '',
    inspection.pageContent?.visualBlueprint ? `Saved page visual blueprint available: ${truncateText(inspection.pageContent.visualBlueprint, 420)}` : '',
    image.warning || '',
  ].filter(Boolean).join('\n');
}

function compactPageReferenceForResult(ref = {}, opts = {}) {
  if (!ref || typeof ref !== 'object') return null;
  const blueprintMax = boundedInt(opts.blueprintMax, 200, 4000) || 1000;
  const resources = Array.isArray(ref.linkedResources) ? ref.linkedResources : [];
  const stylesheets = Array.isArray(ref.linkedStylesheets) ? ref.linkedStylesheets : [];
  return {
    kind: ref.kind || 'saved_page_design_reference',
    assetId: ref.assetId || null,
    assetName: ref.assetName || '',
    title: ref.title || '',
    headings: Array.isArray(ref.headings) ? ref.headings.slice(0, 12) : [],
    components: Array.isArray(ref.components) ? ref.components.slice(0, 24) : [],
    textSample: truncateText(ref.textSample || '', 1200),
    colors: Array.isArray(ref.colors) ? ref.colors.slice(0, 24) : [],
    fonts: Array.isArray(ref.fonts) ? ref.fonts.slice(0, 12) : [],
    cssVariables: plainObject(ref.cssVariables) ? Object.fromEntries(Object.entries(ref.cssVariables || {}).slice(0, 24)) : {},
    radii: Array.isArray(ref.radii) ? ref.radii.slice(0, 16) : [],
    layoutHints: Array.isArray(ref.layoutHints) ? ref.layoutHints.slice(0, 12) : [],
    selectors: Array.isArray(ref.selectors) ? ref.selectors.slice(0, 32) : [],
    classNames: Array.isArray(ref.classNames) ? ref.classNames.slice(0, 48) : [],
    linkedResources: resources.slice(0, 24).map(resource => ({
      kind: resource.kind || '',
      path: resource.path || '',
      ref: truncateText(resource.ref || resource.href || '', 180),
      exists: resource.exists === true,
      url: resource.url || resource.publicUrl || '',
    })),
    linkedStylesheets: stylesheets.slice(0, 12).map(sheet => typeof sheet === 'string'
      ? truncateText(sheet, 220)
      : {
        href: truncateText(sheet.href || sheet.ref || '', 180),
        path: sheet.path || '',
        exists: sheet.exists === true,
      }),
    previewUrl: ref.previewUrl || '',
    sourceStats: ref.sourceStats || null,
    warnings: Array.isArray(ref.warnings) ? ref.warnings.slice(0, 8) : [],
    visualBlueprint: truncateText(ref.visualBlueprint || '', blueprintMax),
  };
}

function compactIngestionForResult(ingestion = {}, opts = {}) {
  if (!ingestion || typeof ingestion !== 'object') return null;
  const blueprintMax = boundedInt(opts.blueprintMax, 200, 4000) || 1000;
  return {
    status: ingestion.status || '',
    requiredVision: ingestion.requiredVision === true,
    visualSummaryRequired: ingestion.visualSummaryRequired === true,
    analysisPublicUrl: ingestion.analysisPublicUrl || ingestion.pageReferencePublicUrl || '',
    analysisPathGenerated: ingestion.analysisPathGenerated === true,
    rendererVersion: ingestion.rendererVersion || null,
    model: ingestion.model || null,
    pageSummary: truncateText(ingestion.pageSummary || '', 1400),
    visualSummary: truncateText(ingestion.visualSummary || '', 1400),
    pageBlueprint: truncateText(ingestion.pageBlueprint || '', blueprintMax),
    pageReference: ingestion.pageReference ? compactPageReferenceForResult(ingestion.pageReference, { blueprintMax }) : null,
    warning: ingestion.warning || '',
    error: ingestion.error || '',
    updatedAt: ingestion.updatedAt || null,
  };
}

function assetSummaryForResult(api, slug, asset, filePath = '') {
  if (!asset && !filePath) return null;
  return {
    id: asset?.id || null,
    name: asset?.name || path.basename(filePath || ''),
    kind: asset?.kind || inferAssetKind(filePath, mimeTypeForFile(filePath)),
    mimeType: asset?.mimeType || mimeTypeForFile(filePath),
    path: asset?.path || '',
    analyzerPath: filePath || (asset ? assetAnalyzerPath(api, slug, asset) : ''),
    publicUrl: asset ? assetPublicUrl(slug, asset) : '',
    notes: asset?.notes || '',
    analysisStatus: asset?.analysisStatus || '',
    ingestion: compactIngestionForResult(asset?.metadata?.ingestion || null),
  };
}

function compactInspectionForToolResult(inspection = {}, opts = {}) {
  if (!inspection || typeof inspection !== 'object') return inspection;
  const wantsPagePacket = opts.wantsPagePacket === true;
  const targetChars = wantsPagePacket
    ? Math.min(16000, Math.max(8000, boundedInt(opts.maxChars, 3000, 64000) || 16000))
    : Math.min(30000, Math.max(8000, boundedInt(opts.maxChars, 3000, 64000) || 16000));
  const out = {
    ...inspection,
    textPreview: truncateText(inspection.textPreview || '', inspection.content ? 900 : 1400),
    pageReference: inspection.pageReference ? compactPageReferenceForResult(inspection.pageReference, {
      blueprintMax: wantsPagePacket ? 900 : 1200,
    }) : null,
    ingestion: inspection.ingestion ? compactIngestionForResult(inspection.ingestion, {
      blueprintMax: wantsPagePacket ? 700 : 1200,
    }) : null,
    visualSummary: inspection.visualSummary ? {
      ...inspection.visualSummary,
      analysis: truncateText(inspection.visualSummary.analysis || '', 1400),
    } : null,
  };
  if (out.asset?.ingestion) {
    out.asset = {
      ...out.asset,
      ingestion: compactIngestionForResult(out.asset.ingestion, {
        blueprintMax: wantsPagePacket ? 500 : 900,
      }),
    };
  }
  if (out.content?.text) {
    const contentMax = wantsPagePacket
      ? 900
      : Math.min(Math.max(1200, targetChars - 5000), boundedInt(opts.maxChars, 1000, 64000) || 16000);
    out.content = {
      ...out.content,
      text: truncateText(out.content.text, contentMax),
      charsReturned: Math.min(out.content.charsReturned || out.content.text.length, contentMax),
      truncated: out.content.truncated === true || String(out.content.text || '').length > contentMax,
    };
  }
  if (out.pageContent) {
    const packet = out.pageContent;
    out.pageContent = {
      ...packet,
      pageReference: packet.pageReference ? compactPageReferenceForResult(packet.pageReference, { blueprintMax: 500 }) : null,
      visualBlueprint: truncateText(packet.visualBlueprint || '', 1600),
      recreationTarget: packet.recreationTarget ? {
        ...packet.recreationTarget,
        keySelectors: (packet.recreationTarget.keySelectors || []).slice(0, 48),
        requiredElements: (packet.recreationTarget.requiredElements || []).slice(0, 18),
        domOutline: truncateText(packet.recreationTarget.domOutline || '', 1800),
        cssRuleSnippets: (packet.recreationTarget.cssRuleSnippets || []).slice(0, 6).map(src => ({
          label: truncateText(src.label || '', 180),
          selectors: (src.selectors || []).slice(0, 12),
          text: truncateText(src.text || '', 1000),
        })),
        visualBlueprint: truncateText(packet.recreationTarget.visualBlueprint || '', 900),
      } : null,
      domOutline: truncateText(packet.domOutline || '', 1400),
      readableText: truncateText(packet.readableText || '', 1000),
      htmlPreview: truncateText(packet.htmlPreview || '', 2200),
      cssSources: (packet.cssSources || []).slice(0, 6).map(src => ({
        kind: src.kind || '',
        href: truncateText(src.href || '', 160),
        path: src.path || '',
        label: truncateText(src.label || '', 220),
        chars: src.chars || 0,
        preview: truncateText(src.preview || '', 750),
      })),
      linkedResources: (packet.linkedResources || []).slice(0, 16).map(resource => ({
        kind: resource.kind || '',
        path: resource.path || '',
        href: truncateText(resource.href || '', 160),
        publicUrl: resource.publicUrl || resource.url || '',
        exists: resource.exists === true,
      })),
    };
  }
  const shrinkHard = () => {
    if (out.asset?.ingestion) out.asset.ingestion.pageReference = null;
    if (out.ingestion) out.ingestion.pageReference = null;
    if (out.pageContent) {
      out.pageContent.pageReference = null;
      out.pageContent.htmlPreview = truncateText(out.pageContent.htmlPreview || '', 1400);
      out.pageContent.visualBlueprint = truncateText(out.pageContent.visualBlueprint || '', 1100);
      if (out.pageContent.recreationTarget) {
        out.pageContent.recreationTarget.domOutline = truncateText(out.pageContent.recreationTarget.domOutline || '', 1100);
        out.pageContent.recreationTarget.cssRuleSnippets = (out.pageContent.recreationTarget.cssRuleSnippets || []).slice(0, 4).map(src => ({
          ...src,
          text: truncateText(src.text || '', 650),
        }));
      }
      out.pageContent.domOutline = truncateText(out.pageContent.domOutline || '', 1000);
      out.pageContent.cssSources = (out.pageContent.cssSources || []).slice(0, 4).map(src => ({
        ...src,
        preview: truncateText(src.preview || '', 500),
      }));
    }
  };
  try {
    if (JSON.stringify(out).length > targetChars) shrinkHard();
    if (JSON.stringify(out).length > targetChars && out.pageContent) {
      out.pageContent = {
        pageReferenceSummary: truncateText(out.pageContent.pageReferenceSummary || '', 700),
        visualBlueprint: truncateText(out.pageContent.visualBlueprint || '', 900),
        recreationTarget: out.pageContent.recreationTarget ? {
          role: out.pageContent.recreationTarget.role,
          instructions: (out.pageContent.recreationTarget.instructions || []).slice(0, 4),
          requiredElements: (out.pageContent.recreationTarget.requiredElements || []).slice(0, 18),
          keySelectors: (out.pageContent.recreationTarget.keySelectors || []).slice(0, 40),
          domOutline: truncateText(out.pageContent.recreationTarget.domOutline || '', 900),
          cssRuleSnippets: (out.pageContent.recreationTarget.cssRuleSnippets || []).slice(0, 3).map(src => ({
            label: truncateText(src.label || '', 160),
            selectors: (src.selectors || []).slice(0, 10),
            text: truncateText(src.text || '', 500),
          })),
          fidelityChecklist: (out.pageContent.recreationTarget.fidelityChecklist || []).slice(0, 6),
          visualBlueprint: truncateText(out.pageContent.recreationTarget.visualBlueprint || '', 500),
        } : null,
        domOutline: truncateText(out.pageContent.domOutline || '', 700),
        readableText: truncateText(out.pageContent.readableText || '', 500),
        cssSources: (out.pageContent.cssSources || []).slice(0, 2).map(src => ({
          kind: src.kind || '',
          path: src.path || '',
          chars: src.chars || 0,
          preview: truncateText(src.preview || '', 320),
        })),
        linkedResources: (out.pageContent.linkedResources || []).slice(0, 8).map(resource => ({
          kind: resource.kind || '',
          path: resource.path || '',
          publicUrl: resource.publicUrl || resource.url || '',
          exists: resource.exists === true,
        })),
        // Usage guidance survives the tightest shrink: it tells the model
        // how to use what is left of the packet.
        guidance: (out.pageContent.guidance || []).slice(0, 4).map(line => truncateText(line || '', 220)),
        warnings: (out.pageContent.warnings || []).slice(0, 4),
      };
    }
    if (wantsPagePacket && JSON.stringify(out).length > targetChars) {
      out.asset = out.asset ? {
        id: out.asset.id,
        name: out.asset.name,
        kind: out.asset.kind,
        mimeType: out.asset.mimeType,
        publicUrl: out.asset.publicUrl,
        analysisStatus: out.asset.analysisStatus,
      } : null;
      out.ingestion = out.ingestion ? {
        status: out.ingestion.status,
        requiredVision: out.ingestion.requiredVision,
        analysisPublicUrl: out.ingestion.analysisPublicUrl,
        pageSummary: truncateText(out.ingestion.pageSummary || '', 450),
        visualSummary: truncateText(out.ingestion.visualSummary || '', 450),
        warning: out.ingestion.warning || '',
      } : null;
      out.pageReference = null;
      out.visualSummary = null;
      out.content = null;
      out.textPreview = truncateText(out.textPreview || '', 500);
    }
  } catch {}
  return out;
}

function routedDesignModelBudget(api, ctx = {}, input = {}, opts = {}) {
  const config = getConfig(api);
  const agent = api?._appContext?.agent || api?._appContext?.tools?._agent || null;
  let model = String(ctx.model || ctx.resolvedModel || ctx.activeModel || '').trim();
  if (!model && agent?._modelForTier) {
    try {
      model = agent._modelForTier('normal', ctx) || '';
    } catch {}
  }
  if (!model) model = config.normalModel || config.model || '';
  let limit = null;
  if (agent?._lookupModelLimit && model) {
    try {
      limit = agent._lookupModelLimit(model, ctx.modelRoutingOverride);
    } catch {}
  }
  const contextWindow = Math.max(
    1,
    Number(limit?.contextWindow) ||
      Number(config.contextWindow) ||
      120000,
  );
  const effortToolCap = effortDefaults(config)?.maxToolResultChars;
  const configuredToolCap = Math.max(4000, Number(config.maxToolResultChars) || Number(effortToolCap) || 30000);
  const requested = boundedInt(input.maxChars, 1000, 64000);
  const minChars = boundedInt(opts.minChars, 1000, 64000) || 4000;
  const maxChars = boundedInt(opts.maxChars, 1000, 64000) || 24000;
  const derivedDefault = Math.round(contextWindow * 0.05);
  const derivedHard = Math.round(contextWindow * 0.12);
  const hardMax = Math.max(minChars, Math.min(64000, Math.floor(configuredToolCap * 0.75), derivedHard));
  const defaultMax = Math.max(minChars, Math.min(maxChars, Math.floor(configuredToolCap * 0.65), derivedDefault, hardMax));
  const resolvedMaxChars = requested ? Math.min(requested, hardMax) : defaultMax;
  return {
    model,
    contextWindow,
    toolResultCapChars: configuredToolCap,
    requestedMaxChars: requested || null,
    maxChars: resolvedMaxChars,
    derivedFrom: 'routed_model_limits',
  };
}

function latestAssetAnalysis(api, slug, assetId, tool = '') {
  if (!assetId) return null;
  return withDesignDb(api, slug, (db) => {
    const row = tool
      ? db.prepare('SELECT * FROM design_asset_analysis WHERE asset_id = ? AND tool = ? ORDER BY created_at DESC LIMIT 1').get(assetId, tool)
      : db.prepare('SELECT * FROM design_asset_analysis WHERE asset_id = ? ORDER BY created_at DESC LIMIT 1').get(assetId);
    if (!row) return null;
    return {
      id: row.id,
      assetId: row.asset_id,
      tool: row.tool || '',
      status: row.status || '',
      analysis: row.analysis || '',
      createdAt: row.created_at || null,
      metadata: parseJson(row.metadata_json, {}),
    };
  }, { allowMissing: true });
}

function compactAssetAnalysisForResult(analysis = null, maxAnalysis = 1200) {
  if (!analysis || typeof analysis !== 'object') return null;
  return {
    id: analysis.id || null,
    assetId: analysis.assetId || null,
    tool: analysis.tool || '',
    status: analysis.status || '',
    analysis: truncateText(analysis.analysis || '', maxAnalysis),
    createdAt: analysis.createdAt || null,
  };
}

function shouldUpdateAssetAnalysisStatus(asset, tool, status) {
  const cleanTool = String(tool || '');
  const cleanStatus = String(status || '');
  if (cleanTool.startsWith('ingest_')) return true;
  if (DESIGN_READY_STATUSES.has(cleanStatus) || DESIGN_BLOCKING_STATUSES.has(cleanStatus)) return true;
  return !asset?.metadata?.ingestion?.status;
}

function recordAssetAnalysis(api, slug, asset, entry = {}) {
  if (!asset?.id) return null;
  const createdAt = nowIso();
  const tool = String(entry.tool || 'unknown');
  const analysisMaxChars = boundedInt(entry.maxAnalysisChars, 1000, 64000) ||
    (['ingest_visual_summary', 'analyze_image', 'analyze_media', 'extract_page_reference'].includes(tool)
      ? 16000
      : 4000);
  const analysis = truncateText(entry.analysis || '', analysisMaxChars);
  const cleanStatus = String(entry.status || (analysis ? 'analyzed' : 'recorded'));
  const id = entry.id || `analysis-${hash(`${asset.id}:${tool}:${createdAt}:${crypto.randomUUID()}`)}`;
  const metadata = plainObject(entry.metadata);
  const updateMainStatus = shouldUpdateAssetAnalysisStatus(asset, tool, cleanStatus);
  withDesignDb(api, slug, (db) => {
    db.prepare(`
      INSERT INTO design_asset_analysis (id, asset_id, tool, status, analysis, created_at, metadata_json)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(id, asset.id, tool, cleanStatus, analysis, createdAt, safeJsonForDb(metadata));
    if (updateMainStatus) {
      db.prepare('UPDATE design_assets SET analysis_status = ? WHERE id = ?').run(cleanStatus, asset.id);
    }
  });
  if (updateMainStatus) asset.analysisStatus = cleanStatus;

  const handle = openGraphDb(api, slug);
  if (handle?.db) {
    try {
      const aspectName = entry.aspectName || (tool === 'inspect_design_asset' ? 'inspection' : 'analysis');
      const attrs = [
        `Status: ${cleanStatus}`,
        `Tool: ${tool}`,
        entry.path ? `Path: ${entry.path}` : '',
        analysis ? `Analysis: ${analysis}` : '',
        entry.inspection ? summarizeInspection(entry.inspection) : '',
      ];
      replaceAspectAttributes(handle.db, asset.id, aspectName, attrs, cleanStatus === 'analyzed' ? 8 : 6);
    } finally {
      handle.close();
    }
  }
  getRegistry(api)?.refreshStats?.(slug);
  return { id, assetId: asset.id, tool, status: cleanStatus, analysis, createdAt, metadata };
}

function extractAnalysisText(result) {
  if (typeof result === 'string') return result.trim();
  if (!result || typeof result !== 'object') return '';
  if (typeof result.analysis === 'string') return result.analysis.trim();
  if (typeof result.text === 'string') return result.text.trim();
  if (typeof result.summary === 'string') return result.summary.trim();
  return '';
}

function analysisDesignSystemPatch(asset, analysis) {
  const key = String(asset?.id || 'asset').replace(/[^a-zA-Z0-9_]/g, '_');
  const hexColors = Array.from(new Set((analysis.match(/#[0-9a-f]{3,8}\b/ig) || []).map(c => c.toLowerCase()))).slice(0, 12);
  const colorWords = [
    'black', 'white', 'cream', 'ivory', 'beige', 'gray', 'grey', 'slate', 'charcoal',
    'red', 'orange', 'amber', 'yellow', 'green', 'mint', 'blue', 'cyan', 'purple',
    'pink', 'magenta', 'brown', 'gold', 'silver',
  ].filter(word => new RegExp(`\\b${word}\\b`, 'i').test(analysis)).slice(0, 12);
  const tokens = {
    [`${key}_analysis_summary`]: truncateText(analysis.replace(/\s+/g, ' '), 500),
  };
  if (hexColors.length) tokens[`${key}_hex_palette`] = hexColors;
  if (colorWords.length) tokens[`${key}_color_language`] = colorWords;
  return {
    tokens,
    rules: [
      `Use ${asset?.name || asset?.id || 'the analyzed asset'} as project-specific visual evidence for future Spore Design artifacts.`,
      `Reference analysis for ${asset?.name || asset?.id || 'asset'}: ${truncateText(analysis.replace(/\s+/g, ' '), 300)}`,
    ],
  };
}

function inspectionDesignSystemPatch(asset, inspection) {
  const colors = (inspection?.image?.dominantColors || []).map(c => c.hex).filter(Boolean).slice(0, 8);
  if (!colors.length) return null;
  const key = String(asset?.id || 'asset').replace(/[^a-zA-Z0-9_]/g, '_');
  return {
    tokens: { [`${key}_inspected_palette`]: colors },
    rules: [`Palette sampled from ${asset?.name || asset?.id || 'inspected asset'}: ${colors.join(', ')}`],
  };
}

function decodeHtmlEntities(value) {
  const named = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    nbsp: ' ',
  };
  return String(value || '').replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z][a-z0-9]+);/gi, (match, entity) => {
    const clean = String(entity || '').toLowerCase();
    if (clean.startsWith('#x')) {
      const code = Number.parseInt(clean.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    if (clean.startsWith('#')) {
      const code = Number.parseInt(clean.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    return Object.prototype.hasOwnProperty.call(named, clean) ? named[clean] : match;
  });
}

function readTextFileLimited(filePath, maxBytes = MAX_DESIGN_TEXT_ANALYSIS_BYTES) {
  const stat = fs.statSync(filePath);
  const bytes = Math.min(stat.size, maxBytes);
  const fd = fs.openSync(filePath, 'r');
  try {
    const buffer = Buffer.alloc(bytes);
    fs.readSync(fd, buffer, 0, bytes, 0);
    return buffer.toString('utf8').replace(/\u0000/g, '');
  } finally {
    fs.closeSync(fd);
  }
}

function decodeQuotedPrintable(value) {
  return String(value || '')
    .replace(/=\r?\n/g, '')
    .replace(/=([0-9a-f]{2})/gi, (_match, hex) => String.fromCharCode(Number.parseInt(hex, 16)));
}

function decodeMimeBody(body, encoding = '') {
  const cleanEncoding = String(encoding || '').toLowerCase();
  if (cleanEncoding.includes('base64')) {
    try {
      return Buffer.from(String(body || '').replace(/\s+/g, ''), 'base64').toString('utf8');
    } catch {
      return String(body || '');
    }
  }
  if (cleanEncoding.includes('quoted-printable')) return decodeQuotedPrintable(body);
  return String(body || '');
}

function htmlSliceFromText(text) {
  const source = String(text || '');
  const start = source.search(/<html[\s>]/i);
  if (start >= 0) {
    const end = source.search(/<\/html\s*>/i);
    return end > start ? source.slice(start, end + source.slice(end).match(/<\/html\s*>/i)[0].length) : source.slice(start);
  }
  const body = source.search(/<body[\s>]/i);
  if (body >= 0) return source.slice(body);
  return source;
}

function extractHtmlFromMhtml(text) {
  const source = String(text || '');
  const match = source.match(/((?:content-type:\s*text\/html[\s\S]*?)(?:\r?\n\r?\n))([\s\S]*?)(?:\r?\n--[^\r\n]+|$)/i);
  if (!match) return htmlSliceFromText(source);
  const headers = match[1] || '';
  const body = match[2] || '';
  const encoding = headers.match(/content-transfer-encoding:\s*([^\r\n]+)/i)?.[1] || '';
  return htmlSliceFromText(decodeMimeBody(body, encoding));
}

function extractHtmlFromWebarchive(text) {
  return htmlSliceFromText(text);
}

function assetLooksLikeSavedPage(asset = {}, filePath = '') {
  const ext = path.extname(filePath || asset?.name || '').toLowerCase();
  const mime = String(asset?.mimeType || mimeTypeForFile(filePath || asset?.name || '') || '').toLowerCase();
  return ['.html', '.htm', '.mhtml', '.mht', '.webarchive'].includes(ext) ||
    mime === 'text/html' ||
    mime === 'application/xhtml+xml' ||
    mime === 'multipart/related' ||
    mime === 'application/x-webarchive';
}

function htmlForSavedPageAnalysis(filePath, mimeType = '') {
  const ext = path.extname(filePath || '').toLowerCase();
  const text = readTextFileLimited(filePath);
  if (ext === '.mhtml' || ext === '.mht' || String(mimeType || '').toLowerCase() === 'multipart/related') {
    return extractHtmlFromMhtml(text);
  }
  if (ext === '.webarchive') return extractHtmlFromWebarchive(text);
  return htmlSliceFromText(text);
}

function stripHtmlToText(html) {
  return decodeHtmlEntities(String(html || '')
    .replace(/<script\b[\s\S]*?<\/script\s*>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style\s*>/gi, ' ')
    .replace(/<svg\b[\s\S]*?<\/svg\s*>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim());
}

function htmlTagAttr(tag, name) {
  const pattern = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i');
  const match = String(tag || '').match(pattern);
  return decodeHtmlEntities(match?.[1] || match?.[2] || match?.[3] || '');
}

function collectTagText(html, tag, limit = 12) {
  const out = [];
  const re = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}\\s*>`, 'gi');
  for (const match of String(html || '').matchAll(re)) {
    const text = stripHtmlToText(match[1]);
    if (text) out.push(text.slice(0, 180));
    if (out.length >= limit) break;
  }
  return Array.from(new Set(out));
}

function extractHtmlTitle(html) {
  return collectTagText(html, 'title', 1)[0] ||
    htmlTagAttr(String(html || '').match(/<meta\b[^>]*property=["']og:title["'][^>]*>/i)?.[0] || '', 'content') ||
    htmlTagAttr(String(html || '').match(/<meta\b[^>]*name=["']title["'][^>]*>/i)?.[0] || '', 'content') ||
    '';
}

function cssRgbToHex(value) {
  const match = String(value || '').match(/rgba?\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)/i);
  if (!match) return null;
  const parts = match.slice(1, 4).map(n => Math.max(0, Math.min(255, Math.round(Number(n)))));
  if (parts.some(n => !Number.isFinite(n))) return null;
  return `#${parts.map(n => n.toString(16).padStart(2, '0')).join('')}`;
}

function extractCssTokenFacts(text) {
  const source = String(text || '');
  const colors = new Set((source.match(/#[0-9a-f]{3,8}\b/ig) || []).map(c => c.toLowerCase()));
  for (const match of source.matchAll(/rgba?\([^)]+\)/gi)) {
    const hex = cssRgbToHex(match[0]);
    if (hex) colors.add(hex);
  }
  const cssVariables = {};
  for (const match of source.matchAll(/(--[a-zA-Z0-9_-]+)\s*:\s*([^;}{]{1,160})/g)) {
    if (Object.keys(cssVariables).length >= 32) break;
    cssVariables[match[1]] = match[2].trim();
  }
  const fonts = new Set();
  for (const match of source.matchAll(/font-family\s*:\s*([^;}{]+)/gi)) {
    fonts.add(match[1].replace(/["']/g, '').replace(/\s+/g, ' ').trim().slice(0, 120));
  }
  const radii = new Set();
  for (const match of source.matchAll(/border-radius\s*:\s*([^;}{]+)/gi)) {
    radii.add(match[1].trim().slice(0, 80));
  }
  const layoutHints = [];
  if (/display\s*:\s*grid/i.test(source)) layoutHints.push('CSS grid layout');
  if (/display\s*:\s*flex/i.test(source)) layoutHints.push('Flexbox layout');
  if (/position\s*:\s*fixed/i.test(source)) layoutHints.push('Fixed positioned UI');
  if (/position\s*:\s*sticky/i.test(source)) layoutHints.push('Sticky positioned UI');
  if (/backdrop-filter|filter\s*:\s*blur/i.test(source)) layoutHints.push('Blur/backdrop effects');
  if (/box-shadow\s*:/i.test(source)) layoutHints.push('Shadow depth/elevation');
  const selectors = new Set();
  for (const match of source.matchAll(/([.#][a-zA-Z0-9_-]{2,})[\s,{.#:>\[]/g)) {
    selectors.add(match[1]);
    if (selectors.size >= 40) break;
  }
  return {
    colors: [...colors].slice(0, 32),
    cssVariables,
    fonts: [...fonts].filter(Boolean).slice(0, 16),
    radii: [...radii].slice(0, 12),
    layoutHints: Array.from(new Set(layoutHints)),
    selectors: [...selectors],
  };
}

function resolveProjectLocalRef(api, slug, baseFilePath, ref) {
  const raw = decodeHtmlEntities(String(ref || '')).trim();
  if (!raw || raw.startsWith('#') || /^(?:https?:|data:|blob:|mailto:|tel:|javascript:)/i.test(raw)) return null;
  let clean = raw.split('#')[0].split('?')[0];
  try { clean = decodeURIComponent(clean); } catch {}
  const root = projectDir(api, slug);
  const baseDir = path.dirname(baseFilePath);
  const candidates = [];
  const seen = new Set();
  const addCandidate = (candidate) => {
    if (!candidate) return;
    const fullPath = path.resolve(candidate);
    if (!isInsidePath(root, fullPath)) return;
    if (seen.has(fullPath)) return;
    seen.add(fullPath);
    candidates.push(fullPath);
  };
  addCandidate(path.resolve(baseDir, clean));
  const safeClean = safeUploadRelativePath(clean);
  if (safeClean && safeClean !== clean) addCandidate(path.resolve(baseDir, safeClean));
  const refBase = safeFileName(path.basename(clean), path.basename(clean) || 'asset');
  const baseStem = path.basename(baseFilePath, path.extname(baseFilePath));
  if (refBase) addCandidate(path.join(baseDir, `${baseStem}_files`, refBase));
  try {
    for (const dirent of fs.readdirSync(baseDir, { withFileTypes: true })) {
      if (!dirent.isDirectory() || !/_files$/i.test(dirent.name)) continue;
      addCandidate(path.join(baseDir, dirent.name, refBase));
    }
  } catch {}
  const fullPath = candidates.find(candidate => {
    try { return fs.existsSync(candidate); } catch { return false; }
  }) || candidates[0];
  if (!fullPath) return null;
  return {
    ref: raw,
    fullPath,
    exists: fs.existsSync(fullPath),
    relPath: projectRelativePath(api, slug, fullPath),
  };
}

function publicUrlForProjectRel(slug, relPath = '') {
  return `/files/design/projects/${encodeURIComponent(slug)}/${encodeUrlPath(relPath)}`;
}

function savedPageLinkedResources(api, slug, html, filePath) {
  const out = [];
  const seen = new Set();
  for (const match of String(html || '').matchAll(/\b(?:src|href|poster)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) {
    const ref = match[1] || match[2] || match[3] || '';
    const resolved = resolveProjectLocalRef(api, slug, filePath, ref);
    if (!resolved || seen.has(resolved.relPath)) continue;
    seen.add(resolved.relPath);
    const ext = path.extname(resolved.fullPath).toLowerCase();
    const kind = ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg', '.avif', '.bmp'].includes(ext)
      ? 'image'
      : (ext === '.css' ? 'stylesheet' : (['.js', '.mjs'].includes(ext) ? 'script' : 'resource'));
    out.push({
      ref: resolved.ref,
      path: resolved.relPath,
      exists: resolved.exists,
      kind,
      url: resolved.exists ? publicUrlForProjectRel(slug, resolved.relPath) : '',
    });
    if (out.length >= 80) break;
  }
  return out;
}

function savedPageCssSources(api, slug, html, filePath) {
  const sources = [];
  for (const match of String(html || '').matchAll(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi)) {
    sources.push({ kind: 'inline_style', text: match[1] || '' });
  }
  for (const match of String(html || '').matchAll(/\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) {
    sources.push({ kind: 'style_attr', text: match[1] || match[2] || match[3] || '' });
    if (sources.length >= 200) break;
  }
  for (const match of String(html || '').matchAll(/<link\b[^>]*>/gi)) {
    const tag = match[0];
    const rel = htmlTagAttr(tag, 'rel').toLowerCase();
    const href = htmlTagAttr(tag, 'href');
    if (!href || (rel && !rel.includes('stylesheet') && !/\.css(?:[?#]|$)/i.test(href))) continue;
    const resolved = resolveProjectLocalRef(api, slug, filePath, href);
    if (!resolved?.exists) continue;
    try {
      const stat = fs.statSync(resolved.fullPath);
      if (!stat.isFile() || stat.size > 512 * 1024) continue;
      sources.push({ kind: 'linked_stylesheet', href, path: resolved.relPath, text: fs.readFileSync(resolved.fullPath, 'utf8') });
    } catch {}
    if (sources.length >= 24) break;
  }
  return sources;
}

function compactPromptText(value = '', maxChars = MAX_DESIGN_ASSET_CONTENT_CHARS) {
  return truncateText(String(value || '')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/\s+/g, ' ')
    .trim(), maxChars);
}

function directTextAfterTag(source, index) {
  const nextTag = source.indexOf('<', index);
  const text = source.slice(index, nextTag < 0 ? Math.min(source.length, index + 220) : nextTag);
  return decodeHtmlEntities(text).replace(/\s+/g, ' ').trim().slice(0, 120);
}

function savedPageDomOutline(html, limit = 140) {
  const source = String(html || '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<script\b[\s\S]*?<\/script\s*>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style\s*>/gi, ' ');
  const interestingTags = new Set([
    'html', 'body', 'main', 'section', 'article', 'aside', 'header', 'footer', 'nav',
    'div', 'form', 'button', 'input', 'textarea', 'select', 'label', 'a',
    'h1', 'h2', 'h3', 'h4', 'p', 'ul', 'ol', 'li', 'img', 'svg', 'canvas', 'video',
  ]);
  const voidTags = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
  const lines = [];
  let depth = 0;
  const re = /<\/?([a-zA-Z0-9-]+)\b([^>]*)>/g;
  for (const match of source.matchAll(re)) {
    const raw = match[0] || '';
    const tag = String(match[1] || '').toLowerCase();
    const attrs = match[2] || '';
    const closing = raw.startsWith('</');
    if (closing) {
      depth = Math.max(0, depth - 1);
      continue;
    }
    const id = htmlTagAttr(raw, 'id');
    const cls = htmlTagAttr(raw, 'class');
    const role = htmlTagAttr(raw, 'role');
    const aria = htmlTagAttr(raw, 'aria-label');
    const type = htmlTagAttr(raw, 'type');
    const href = htmlTagAttr(raw, 'href');
    const src = htmlTagAttr(raw, 'src');
    const hasIdentity = id || cls || role || aria || type || href || src || /\bdata-|aria-/i.test(attrs);
    const include = interestingTags.has(tag) || hasIdentity;
    if (include && lines.length < limit) {
      const attrParts = [];
      if (id) attrParts.push(`#${id}`);
      if (cls) attrParts.push(`.${cls.split(/\s+/).filter(Boolean).slice(0, 6).join('.')}`);
      if (role) attrParts.push(`role=${role}`);
      if (aria) attrParts.push(`aria="${aria.slice(0, 80)}"`);
      if (type && tag === 'input') attrParts.push(`type=${type}`);
      if (href && tag === 'a') attrParts.push(`href=${href.slice(0, 80)}`);
      if (src && ['img', 'video'].includes(tag)) attrParts.push(`src=${src.slice(0, 80)}`);
      const text = ['h1', 'h2', 'h3', 'h4', 'button', 'label', 'a', 'p', 'li'].includes(tag)
        ? directTextAfterTag(source, re.lastIndex)
        : '';
      lines.push(`${'  '.repeat(Math.min(depth, 6))}<${tag}${attrParts.length ? ' ' + attrParts.join(' ') : ''}>${text ? ` "${text}"` : ''}`);
    }
    if (!raw.endsWith('/>') && !voidTags.has(tag)) depth += 1;
    if (lines.length >= limit) break;
  }
  return lines.join('\n');
}

function savedPageCssPacketFromSources(sources = [], maxChars = 8000) {
  let remaining = Math.max(1200, maxChars);
  return sources.map((src, index) => {
    const label = src.kind === 'linked_stylesheet'
      ? `${src.kind}:${src.path || src.href || index}`
      : `${src.kind}:${index + 1}`;
    const preview = compactPromptText(src.text || '', Math.min(remaining, 2200));
    remaining = Math.max(0, remaining - preview.length);
    return {
      kind: src.kind,
      href: src.href || '',
      path: src.path || '',
      label,
      chars: String(src.text || '').length,
      preview,
    };
  }).filter(src => src.preview || src.path || src.href).slice(0, 24);
}

function savedPageCssPacket(api, slug, html, filePath, maxChars = 8000) {
  return savedPageCssPacketFromSources(savedPageCssSources(api, slug, html, filePath), maxChars);
}

function savedPageKeySelectorTokens(html, cssText = '', limit = 72) {
  const source = String(html || '');
  const css = String(cssText || '');
  const priority = new Set([
    '#app', '#desktop-dock', '#desktop-dock-row', '#canvas', '#graph-svg', '#graph-webgl',
    '#chat-panel', '#chat-header', '#chat-messages', '#chat-input-area', '#right-panel',
    '#panel-body', '#event-log', '#event-log-panel', '#view-mode-bar', '#view-list',
    '#view-typemap', '#view-work', '#code-viewer', '#settings-pane', '#settings-tabs',
    '#settings-panes', '#browser-preview', '.desktop-dock-btn', '.chat-floating',
    '.window-open', '.floating-pane-head', '.settings-section', '.canvas-tab',
  ]);
  const scores = new Map();
  const add = (token, score = 1) => {
    const clean = String(token || '').trim();
    if (!/^[.#][A-Za-z0-9_-]{2,}$/.test(clean)) return;
    scores.set(clean, Math.max(scores.get(clean) || 0, score + (priority.has(clean) ? 100 : 0)));
  };
  for (const match of source.matchAll(/<([a-zA-Z0-9-]+)\b([^>]*)>/g)) {
    const raw = match[0] || '';
    const tag = String(match[1] || '').toLowerCase();
    const id = htmlTagAttr(raw, 'id');
    const cls = htmlTagAttr(raw, 'class');
    if (id) add(`#${id}`, 12);
    for (const item of cls.split(/\s+/).filter(Boolean)) add(`.${item}`, 5);
    if (['body', 'main', 'nav', 'aside', 'section'].includes(tag) && cls) {
      for (const item of cls.split(/\s+/).filter(Boolean).slice(0, 3)) add(`.${item}`, 8);
    }
  }
  for (const match of css.matchAll(/([.#][A-Za-z0-9_-]{2,})(?=[\s,{.#:>\[])/g)) add(match[1], 2);
  return [...scores.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([token]) => token);
}

function cssRuleMatchesSelector(selector = '', tokens = []) {
  const clean = String(selector || '').toLowerCase();
  if (!clean) return false;
  if (clean.includes(':root') || /\bbody\b/.test(clean) || /\bhtml\b/.test(clean)) return true;
  return tokens.some(token => clean.includes(String(token || '').toLowerCase()));
}

function savedPageCssRuleSnippets(sources = [], selectors = [], maxChars = 7000) {
  const tokens = selectors.slice(0, 80);
  const snippets = [];
  let remaining = Math.max(1200, maxChars);
  for (const src of sources) {
    if (remaining <= 0) break;
    const text = String(src.text || '').replace(/\/\*[\s\S]*?\*\//g, ' ');
    const label = src.kind === 'linked_stylesheet'
      ? `${src.path || src.href || 'stylesheet'}`
      : `${src.kind || 'style'}:${snippets.length + 1}`;
    const matches = [];
    for (const match of text.matchAll(/([^{}]+)\{([^{}]{0,2600})\}/g)) {
      const selector = String(match[1] || '').replace(/\s+/g, ' ').trim();
      const body = String(match[2] || '').replace(/\s+/g, ' ').trim();
      if (!selector || selector.startsWith('@') || !body) continue;
      if (!cssRuleMatchesSelector(selector, tokens)) continue;
      matches.push(`${selector} { ${body} }`);
      if (matches.join('\n').length > Math.min(remaining, 3200)) break;
    }
    if (!matches.length) continue;
    const snippet = truncateText(matches.join('\n'), Math.min(remaining, 3200));
    snippets.push({
      label,
      selectors: tokens.filter(token => snippet.toLowerCase().includes(token.toLowerCase())).slice(0, 16),
      text: snippet,
    });
    remaining -= snippet.length;
    if (snippets.length >= 10) break;
  }
  return snippets;
}

function savedPageRecreationTarget(html, cssSources = [], pageReference = null, maxChars = 7000) {
  const cssText = cssSources.map(src => src.text || '').join('\n');
  const selectors = savedPageKeySelectorTokens(html, cssText, 72);
  const present = token => selectors.includes(token) || new RegExp(`(?:id|class)\\s*=\\s*["'][^"']*${token.replace(/^[.#]/, '')}`, 'i').test(String(html || ''));
  const requiredElements = [
    ['#app', 'root app shell'],
    ['#desktop-dock', 'vertical desktop launcher dock'],
    ['#desktop-dock-row', 'dock icon row'],
    ['#canvas', 'central graph canvas'],
    ['#graph-svg', 'graph SVG/WebGL drawing surface'],
    ['#chat-panel', 'floating chat window'],
    ['#right-panel', 'right-side panel/window'],
    ['#event-log', 'event log ticker/panel'],
    ['#settings-pane', 'settings floating window'],
    ['#code-viewer', 'code/file viewer window'],
    ['#view-mode-bar', 'graph/list/type/work view mode control'],
  ].filter(([token]) => present(token)).map(([selector, role]) => ({ selector, role }));
  const cssRuleSnippets = savedPageCssRuleSnippets(cssSources, selectors, Math.max(2200, Math.floor(maxChars * 0.45)));
  return {
    role: 'faithful_app_ui_recreation_target',
    instructions: [
      'Recreate the app shell as observed, not a generic dashboard.',
      'Preserve the relationship of surfaces: left vertical dock, central graph canvas, floating chat, right panel, event log, and settings/modal surfaces when present.',
      'Use the exact IDs/classes below as reconstruction anchors and translate the CSS rules into the generated board when full source cannot be reused.',
    ],
    requiredElements,
    keySelectors: selectors,
    domOutline: truncateText(savedPageDomOutline(html, 180), Math.max(1000, Math.floor(maxChars * 0.28))),
    cssRuleSnippets,
    fidelityChecklist: [
      'No top marketing header if the source is a full-screen app shell.',
      'No metric/KPI/revenue cards unless they are visible in the source.',
      'Use the source theme colors, radii, spacing, and floating pane style.',
      'Show actual UI panels and controls, not just a textual summary of them.',
    ],
    visualBlueprint: truncateText(pageReference?.visualBlueprint || '', Math.max(800, Math.floor(maxChars * 0.20))),
  };
}

function savedPageContentPacket(api, slug, asset, filePath, options = {}) {
  const maxChars = Math.max(3000, boundedInt(options.maxChars, 1000, 64000) || MAX_DESIGN_ASSET_CONTENT_CHARS);
  const blueprintMax = Math.min(3500, Math.max(800, Math.floor(maxChars * 0.30)));
  const domMax = Math.min(2200, Math.max(600, Math.floor(maxChars * 0.20)));
  const htmlMax = Math.min(5000, Math.max(1200, Math.floor(maxChars * 0.30)));
  const cssMax = Math.min(4000, Math.max(800, Math.floor(maxChars * 0.25)));
  const readableMax = Math.min(1600, Math.max(500, Math.floor(maxChars * 0.15)));
  const mimeType = asset?.mimeType || mimeTypeForFile(filePath);
  const html = htmlForSavedPageAnalysis(filePath, mimeType);
  const rawCssSources = savedPageCssSources(api, slug, html, filePath);
  const cssSources = savedPageCssPacketFromSources(rawCssSources, cssMax)
    .slice(0, 8)
    .map(src => ({
      ...src,
      preview: truncateText(src.preview, Math.min(900, Math.max(300, Math.floor(cssMax / 3)))),
    }));
  const cssText = rawCssSources.map(src => src.text || '').join('\n');
  const ingestion = asset?.metadata?.ingestion || {};
  const pageReference = ingestion.pageReference ||
    extractSavedPageDesignReference(api, slug, asset || { name: path.basename(filePath), mimeType }, filePath, { analysisTarget: ingestion });
  const visualBlueprint = ingestion.pageBlueprint || pageReference?.visualBlueprint || ingestion.visualSummary || '';
  const linkedResources = pageReference?.linkedResources || savedPageLinkedResources(api, slug, html, filePath).slice(0, 40);
  const unresolved = linkedResources.filter(r => !r.exists);
  const cssFacts = extractCssTokenFacts(`${html}\n${cssText}`);
  const recreationTarget = savedPageRecreationTarget(html, rawCssSources, pageReference, Math.min(9000, Math.max(3200, Math.floor(maxChars * 0.65))));
  return {
    type: 'saved_page_content',
    guidance: [
      'Use this as a current-design reference for faithful UI recreation.',
      'Preserve observed layout, hierarchy, floating panels, spacing, colors, typography, and visible controls before inventing new structure.',
      'This page asset is reference evidence. Do not include it in sourceAssetIds unless the generated artboard renders the page asset URL itself.',
    ],
    previewUrl: pageReference?.previewUrl || ingestion.analysisPublicUrl || assetPublicUrl(slug, asset),
    sourceUrl: assetPublicUrl(slug, asset),
    pageReference: compactPageReferenceForResult(pageReference, { blueprintMax: Math.min(900, blueprintMax) }),
    pageReferenceSummary: savedPageReferenceSummary(pageReference),
    visualBlueprint: truncateText(visualBlueprint, blueprintMax),
    recreationTarget,
    domOutline: truncateText(savedPageDomOutline(html, 120), domMax),
    readableText: truncateText(stripHtmlToText(html), readableMax),
    htmlPreview: compactPromptText(html.replace(/<script\b[\s\S]*?<\/script\s*>/gi, ' '), htmlMax),
    cssFacts: {
      colors: (cssFacts.colors || []).slice(0, 32),
      fonts: (cssFacts.fonts || []).slice(0, 16),
      cssVariables: Object.fromEntries(Object.entries(cssFacts.cssVariables || {}).slice(0, 40)),
      radii: (cssFacts.radii || []).slice(0, 16),
      layoutHints: (cssFacts.layoutHints || []).slice(0, 12),
    },
    cssSources,
    linkedResources: linkedResources.slice(0, 24).map(resource => ({
      kind: resource.kind || '',
      path: resource.path || '',
      href: resource.href || '',
      publicUrl: resource.publicUrl || resource.url || '',
      exists: resource.exists === true,
    })),
    budget: {
      maxChars,
      htmlMax,
      cssMax,
      blueprintMax,
      derivedFrom: options.derivedFrom || 'fixed_limit',
    },
    warnings: [
      ...(pageReference?.warnings || []),
      unresolved.length ? `${unresolved.length} linked local resource${unresolved.length === 1 ? '' : 's'} were missing from the upload; visual recreation may be incomplete without them.` : '',
    ].filter(Boolean),
  };
}

function savedPageReferenceContextText(api, slug, asset, maxChars = 9000) {
  const filePath = assetAnalyzerPath(api, slug, asset);
  if (!filePath || !fs.existsSync(filePath)) return '';
  let packet;
  try {
    packet = savedPageContentPacket(api, slug, asset, filePath, { maxChars });
  } catch (e) {
    return `Saved page reconstruction packet unavailable for ${asset?.name || asset?.id}: ${e.message}`;
  }
  const ref = packet.pageReference || {};
  const cssFacts = packet.cssFacts || {};
  const cssSnippets = (packet.cssSources || []).slice(0, 4)
    .map(src => `- ${src.label}: ${truncateText(src.preview, 900)}`)
    .filter(Boolean)
    .join('\n');
  const target = packet.recreationTarget || {};
  const targetSelectors = (target.keySelectors || []).slice(0, 36).join(', ');
  const targetElements = (target.requiredElements || [])
    .slice(0, 14)
    .map(item => `${item.selector}=${item.role}`)
    .join(' | ');
  const targetCss = (target.cssRuleSnippets || [])
    .slice(0, 4)
    .map(src => `- ${src.label}: ${truncateText(src.text, 1100)}`)
    .join('\n');
  const resources = (packet.linkedResources || []).slice(0, 16)
    .map(r => `${r.kind}:${r.path}${r.exists ? '' : ' (missing)'}`)
    .join(' | ');
  return truncateText([
    `Saved page reconstruction packet for ${asset?.name || asset?.id}:`,
    'Reference role: existing/current UI evidence. Recreate the observed UI first; do not convert it into a generic dashboard or unrelated concept.',
    packet.previewUrl ? `Rendered preview URL: ${packet.previewUrl}` : '',
    ref.title ? `Page title: ${ref.title}` : '',
    ref.headings?.length ? `Headings: ${ref.headings.join(' | ')}` : '',
    ref.components?.length ? `Visible controls/labels: ${ref.components.slice(0, 24).join(' | ')}` : '',
    cssFacts.colors?.length ? `Colors: ${cssFacts.colors.slice(0, 24).join(', ')}` : '',
    cssFacts.fonts?.length ? `Fonts: ${cssFacts.fonts.slice(0, 12).join(' | ')}` : '',
    Object.keys(cssFacts.cssVariables || {}).length ? `CSS variables: ${JSON.stringify(Object.fromEntries(Object.entries(cssFacts.cssVariables).slice(0, 24)))}` : '',
    cssFacts.radii?.length ? `Border radii: ${cssFacts.radii.join(', ')}` : '',
    cssFacts.layoutHints?.length ? `Layout cues: ${cssFacts.layoutHints.join(', ')}` : '',
    targetElements ? `Required faithful recreation anchors: ${targetElements}` : '',
    targetSelectors ? `Required selector names: ${targetSelectors}. Preserve these names directly as ids/classes or data-source-selector attributes when recreating this UI.` : '',
    target.fidelityChecklist?.length ? `Fidelity checklist: ${target.fidelityChecklist.join(' ')}` : '',
    packet.visualBlueprint ? `Visual reconstruction blueprint:\n${truncateText(packet.visualBlueprint, 3600)}` : '',
    target.domOutline ? `Target DOM outline:\n${truncateText(target.domOutline, 2800)}` : (packet.domOutline ? `DOM outline:\n${truncateText(packet.domOutline, 2600)}` : ''),
    targetCss ? `Target CSS rules:\n${targetCss}` : '',
    cssSnippets ? `CSS excerpts:\n${cssSnippets}` : '',
    resources ? `Linked resources: ${resources}` : '',
    packet.warnings?.length ? `Warnings: ${packet.warnings.join(' ')}` : '',
    'If exact DOM/CSS is needed, call inspect_design_asset with detail:"page_content" for this asset before drafting.',
  ].filter(Boolean).join('\n'), maxChars);
}

function savedPageClassNames(html) {
  const names = new Set();
  for (const match of String(html || '').matchAll(/\bclass\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) {
    for (const cls of String(match[1] || match[2] || match[3] || '').split(/\s+/)) {
      const clean = cls.trim();
      if (clean) names.add(clean);
      if (names.size >= 60) break;
    }
    if (names.size >= 60) break;
  }
  return [...names];
}

function savedPageReferenceSummary(ref = {}) {
  const parts = [
    `Saved page design reference: ${ref.title || ref.assetName || ref.assetId || 'uploaded page'}.`,
    ref.headings?.length ? `Headings: ${ref.headings.slice(0, 8).join(' | ')}.` : '',
    ref.colors?.length ? `Colors: ${ref.colors.slice(0, 12).join(', ')}.` : '',
    ref.fonts?.length ? `Fonts: ${ref.fonts.slice(0, 8).join(' | ')}.` : '',
    ref.layoutHints?.length ? `Layout cues: ${ref.layoutHints.join(', ')}.` : '',
    ref.components?.length ? `Visible controls/labels: ${ref.components.slice(0, 12).join(' | ')}.` : '',
    ref.visualBlueprint ? `Visual blueprint: ${truncateText(ref.visualBlueprint, 420)}` : '',
    ref.linkedResources?.length ? `Local resources resolved: ${ref.linkedResources.filter(r => r.exists).length}/${ref.linkedResources.length}.` : '',
    ref.previewUrl ? `Rendered preview: ${ref.previewUrl}.` : '',
    ref.warnings?.length ? `Warnings: ${ref.warnings.join(' ')}` : '',
  ];
  return truncateText(parts.filter(Boolean).join(' '), 1800);
}

function extractSavedPageDesignReference(api, slug, asset, filePath, options = {}) {
  const mimeType = asset?.mimeType || mimeTypeForFile(filePath);
  const html = htmlForSavedPageAnalysis(filePath, mimeType);
  const cssSources = savedPageCssSources(api, slug, html, filePath);
  const cssText = cssSources.map(src => src.text || '').join('\n');
  const cssFacts = extractCssTokenFacts(`${html}\n${cssText}`);
  const linkedResources = savedPageLinkedResources(api, slug, html, filePath);
  const headings = [
    ...collectTagText(html, 'h1', 8),
    ...collectTagText(html, 'h2', 12),
  ].slice(0, 16);
  const components = [
    ...collectTagText(html, 'button', 16),
    ...collectTagText(html, 'a', 16),
    ...collectTagText(html, 'label', 12),
  ].map(x => x.slice(0, 80)).filter(Boolean).slice(0, 24);
  const textSample = stripHtmlToText(html).slice(0, 900);
  const classNames = savedPageClassNames(html);
  const stat = fs.existsSync(filePath) ? fs.statSync(filePath) : null;
  const analysisTarget = options.analysisTarget || {};
  const previewUrl = analysisTarget.path && !analysisTarget.error
    ? ingestionAnalysisPublicUrl(api, slug, asset, analysisTarget)
    : '';
  const warnings = [];
  if (!/<html[\s>]|<body[\s>]/i.test(html)) warnings.push('HTML shell was not clearly detected; extraction used best-effort text scanning.');
  const missingResources = linkedResources.filter(r => !r.exists).length;
  if (missingResources) warnings.push(`${missingResources} linked local resource${missingResources === 1 ? '' : 's'} could not be resolved from the upload batch.`);
  if (analysisTarget.error) warnings.push(`Rendered preview failed: ${analysisTarget.error}`);
  return {
    kind: 'saved_page_design_reference',
    assetId: asset?.id || null,
    assetName: asset?.name || path.basename(filePath || ''),
    assetUrl: asset ? assetPublicUrl(slug, asset) : '',
    title: extractHtmlTitle(html),
    headings,
    components: Array.from(new Set(components)),
    textSample,
    colors: cssFacts.colors,
    fonts: cssFacts.fonts,
    cssVariables: cssFacts.cssVariables,
    radii: cssFacts.radii,
    layoutHints: cssFacts.layoutHints,
    selectors: cssFacts.selectors,
    classNames,
    linkedResources: linkedResources.slice(0, 40),
    linkedStylesheets: cssSources.filter(src => src.kind === 'linked_stylesheet').map(src => ({ href: src.href, path: src.path })).slice(0, 16),
    previewPath: analysisTarget.path || '',
    previewUrl,
    sourceStats: {
      bytes: stat?.size || 0,
      htmlChars: html.length,
      cssChars: cssText.length,
      inlineStyleBlocks: cssSources.filter(src => src.kind === 'inline_style').length,
      linkedStylesheetCount: cssSources.filter(src => src.kind === 'linked_stylesheet').length,
    },
    warnings,
  };
}

function decodeJsStringEscapes(value = '') {
  return String(value || '')
    .replace(/\\u\{([0-9a-f]+)\}/gi, (_match, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : _match;
    })
    .replace(/\\u([0-9a-f]{4})/gi, (_match, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : _match;
    })
    .replace(/\\x([0-9a-f]{2})/gi, (_match, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCharCode(code) : _match;
    })
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r')
    .replace(/\\t/g, '\t')
    .replace(/\\`/g, '`')
    .replace(/\\"/g, '"')
    .replace(/\\'/g, "'")
    .replace(/\\\\/g, '\\');
}

function sanitizeExtractedSvg(svg = '') {
  return String(svg || '')
    .replace(/<script\b[\s\S]*?<\/script\s*>/gi, '')
    .replace(/<foreignObject\b[\s\S]*?<\/foreignObject\s*>/gi, '')
    .replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/\s+(?:href|xlink:href)\s*=\s*(["'])\s*javascript:[\s\S]*?\1/gi, '')
    .trim();
}

function extractFirstSvgBlock(value = '') {
  const decoded = decodeHtmlEntities(decodeJsStringEscapes(value));
  const match = decoded.match(/<svg\b[\s\S]*?<\/svg\s*>/i);
  const svg = match ? sanitizeExtractedSvg(match[0]) : '';
  if (!svg || !/<svg\b/i.test(svg) || !/<\/svg\s*>/i.test(svg)) return '';
  return svg;
}

function savedPageInlineSvgBrandCandidates(html = '') {
  const source = String(html || '');
  const candidates = [];
  const seen = new Set();
  const pushCandidate = (key, svg, score = 0, context = '') => {
    const cleanSvg = extractFirstSvgBlock(svg);
    if (!cleanSvg) return;
    const svgHash = hash(cleanSvg, 12);
    if (seen.has(svgHash)) return;
    seen.add(svgHash);
    const label = String(key || 'brand-logo').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').trim();
    const lower = `${label} ${context || ''}`.toLowerCase();
    let finalScore = score;
    if (/\bchat\s*logo|chatlogo\b/.test(lower)) finalScore += 45;
    if (/\bbrand\s*(logo|mark|symbol)|brandlogo|brandmark\b/.test(lower)) finalScore += 36;
    if (/\blogo|wordmark|logotype\b/.test(lower)) finalScore += 30;
    if (/\bmark|symbol|glyph\b/.test(lower)) finalScore += 18;
    if (/\bviewbox\b/i.test(cleanSvg)) finalScore += 6;
    if (cleanSvg.length <= 16000) finalScore += 4;
    candidates.push({
      key: String(key || 'brand-logo').replace(/[^a-zA-Z0-9_-]/g, '-').toLowerCase(),
      title: label || 'Brand logo',
      svg: cleanSvg,
      score: finalScore,
      svgHash,
      context: truncateText(String(context || '').replace(/\s+/g, ' '), 500),
    });
  };

  const propertyPattern = /\b(chatLogo|brandLogo|logoSvg|markSvg|brandMark|brandSymbol|logo|mark)\b\s*[:=]\s*(`[\s\S]*?`|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*")/gi;
  for (const match of source.matchAll(propertyPattern)) {
    const raw = String(match[2] || '');
    pushCandidate(match[1], raw.slice(1, -1), 80, source.slice(Math.max(0, match.index - 260), Math.min(source.length, match.index + raw.length + 260)));
  }

  for (const match of source.matchAll(/<svg\b[\s\S]{0,18000}?<\/svg\s*>/gi)) {
    const context = source.slice(Math.max(0, match.index - 420), Math.min(source.length, match.index + match[0].length + 420));
    if (!/\b(chat\s*logo|chatlogo|brand\s*(logo|mark|symbol)|brandlogo|brandmark|logo|wordmark|logotype|mark|symbol)\b/i.test(context)) continue;
    pushCandidate('inline-brand-svg', match[0], 20, context);
  }

  return candidates
    .filter(item => item.score >= 45)
    .sort((a, b) => b.score - a.score || a.svg.length - b.svg.length)
    .slice(0, 3);
}

function ensureSavedPageDerivedSvgAssets(api, slug, asset, filePath, ref = {}) {
  if (!asset?.id || !filePath || !fs.existsSync(filePath)) return [];
  let html = '';
  try {
    html = htmlForSavedPageAnalysis(filePath, asset.mimeType || mimeTypeForFile(filePath));
  } catch {
    return [];
  }
  const candidates = savedPageInlineSvgBrandCandidates(html);
  if (!candidates.length) return [];
  const created = [];
  for (const candidate of candidates) {
    const id = `asset-${hash(`saved-page-svg:${asset.id}:${candidate.key}:${candidate.svgHash}`, 12)}`;
    const existing = readDesignAsset(api, slug, id);
    if (existing) {
      created.push(existing);
      continue;
    }
    const baseName = path.basename(asset.name || 'saved-page', path.extname(asset.name || ''));
    const cleanName = safeFileName(`${baseName}-${candidate.key.includes('logo') ? 'logo' : 'brand-mark'}.svg`, 'brand-logo.svg');
    const summary = [
      `Exact inline SVG brand/logo asset extracted from saved page ${asset.name || asset.id}.`,
      `Use this project asset URL directly when the user refers to our/current/uploaded/existing logo, mark, symbol, or wordmark.`,
      ref?.title ? `Source page: ${ref.title}.` : '',
      candidate.context ? `Nearby source context: ${candidate.context}` : '',
    ].filter(Boolean).join(' ');
    const derived = storeAssetBuffer(api, slug, {
      id,
      name: cleanName,
      mimeType: 'image/svg+xml',
      kind: 'image',
      buffer: Buffer.from(candidate.svg, 'utf8'),
      notes: summary,
      relativePath: `assets/derived/${asset.id}/${id}-${cleanName}`,
      analysisStatus: 'visual_ready',
      metadata: {
        derived: true,
        derivedKind: 'brand_logo',
        derivedFromAssetId: asset.id,
        sourcePageAssetId: asset.id,
        sourcePageName: asset.name || '',
        sourcePageTitle: ref?.title || '',
        semanticTags: ['logo', 'brand logo', 'brand mark', 'mark', 'symbol', 'wordmark'],
        ingestion: {
          status: 'visual_ready',
          classification: { kind: 'svg', visualRequired: true, proxy: 'svg_preview' },
          requiredVision: false,
          visualSummaryRequired: false,
          visualSummary: summary,
          analysisPublicUrl: `/files/design/projects/${encodeURIComponent(slug)}/${encodeUrlPath(`assets/derived/${asset.id}/${id}-${cleanName}`)}`,
          extractedFromSavedPage: true,
          extractedAt: nowIso(),
        },
      },
    });
    recordAssetAnalysis(api, slug, derived, {
      tool: 'extract_page_brand_asset',
      status: 'visual_ready',
      analysis: summary,
      path: assetAnalyzerPath(api, slug, derived),
      metadata: { derivedFromAssetId: asset.id, pageReference: ref, svgHash: candidate.svgHash },
      aspectName: 'brand_identity',
      maxAnalysisChars: 16000,
    });
    const url = assetPublicUrl(slug, derived);
    writeDesignSystem(api, slug, {
      tokens: {
        [`${String(asset.id).replace(/[^a-zA-Z0-9_]/g, '_')}_derived_brand_logo_asset_id`]: derived.id,
        [`${String(asset.id).replace(/[^a-zA-Z0-9_]/g, '_')}_derived_brand_logo_url`]: url,
        project_brand_logo_asset_id: derived.id,
        project_brand_logo_url: url,
      },
      rules: [
        `Exact brand/logo asset extracted from ${asset.name || asset.id}: assetId ${derived.id}, URL ${url}.`,
        'When a request references our/current/uploaded/existing logo or brand mark, render the extracted asset URL exactly before inventing or redrawing a substitute.',
      ],
    });
    const handle = openGraphDb(api, slug);
    if (handle?.db) {
      try {
        replaceAspectAttributes(handle.db, derived.id, 'brand_identity', [
          `Exact brand/logo asset URL: ${url}`,
          `Derived from saved page asset: ${asset.id} (${asset.name || ''})`,
          'Usage rule: render this exact asset for our/current/uploaded/existing logo, mark, symbol, or wordmark requests.',
          summary,
        ], 9);
        ensureEdge(handle.db, derived.id, asset.id, 'extracted_from_saved_page', 0.96);
      } finally {
        handle.close();
      }
    }
    created.push(derived);
  }
  return created;
}

function ensureProjectDerivedReferenceAssets(api, slug) {
  const assets = withDesignDb(api, slug, readAssetsDb, { allowMissing: true }) || [];
  const derived = [];
  for (const asset of assets) {
    const ingestion = asset.metadata?.ingestion || {};
    if (!ingestion.pageReference && !assetLooksLikeSavedPage(asset, assetAnalyzerPath(api, slug, asset))) continue;
    const filePath = assetAnalyzerPath(api, slug, asset);
    if (!filePath || !fs.existsSync(filePath)) continue;
    const ref = ingestion.pageReference || extractSavedPageDesignReference(api, slug, asset, filePath, { analysisTarget: ingestion });
    derived.push(...ensureSavedPageDerivedSvgAssets(api, slug, asset, filePath, ref));
  }
  return derived;
}

function pageReferenceDesignSystemPatch(asset, ref = {}) {
  const key = String(asset?.id || 'page').replace(/[^a-zA-Z0-9_]/g, '_');
  const tokens = {
    [`${key}_page_reference_summary`]: savedPageReferenceSummary(ref),
  };
  if (ref.title) tokens[`${key}_page_title`] = ref.title;
  if (ref.colors?.length) tokens[`${key}_page_palette`] = ref.colors.slice(0, 16);
  if (ref.fonts?.length) tokens[`${key}_page_fonts`] = ref.fonts.slice(0, 12);
  if (Object.keys(ref.cssVariables || {}).length) tokens[`${key}_page_css_variables`] = Object.fromEntries(Object.entries(ref.cssVariables).slice(0, 20));
  if (ref.visualBlueprint) tokens[`${key}_page_visual_blueprint`] = truncateText(ref.visualBlueprint, 1200);
  return {
    tokens,
    rules: [
      `Treat ${asset?.name || ref.assetName || 'the uploaded saved page'} as a project-specific current-design reference when the user asks to extract, continue, preserve, or revamp the existing design.`,
      `Saved page cues for ${asset?.name || ref.assetName || 'reference'}: ${truncateText(savedPageReferenceSummary(ref), 420)}`,
      'For faithful recreation from a saved page, inspect the page content packet and preserve the observed layout before inventing new design structure.',
    ],
  };
}

function upsertSavedPageReferenceNode(api, slug, asset, ref = {}) {
  const project = fallbackProjectManifest(api, slug);
  const handle = openGraphDb(api, slug);
  if (!handle?.db || !asset?.id) return;
  try {
    const projectNodeId = ensureProjectNode(handle.db, project);
    const nodeId = `page-reference-${asset.id}`;
    ensureNode(handle.db, {
      id: nodeId,
      label: ref.title || `${asset.name} page reference`,
      type: 'design_page_reference',
      description: 'Extracted design reference from an uploaded saved web page.',
      importance: 8,
      extra: { designPageReference: true, assetId: asset.id, pageReference: ref },
    });
    replaceAspectAttributes(handle.db, nodeId, 'summary', [savedPageReferenceSummary(ref)], 8);
    replaceAspectAttributes(handle.db, nodeId, 'structure', [
      ref.title ? `Title: ${ref.title}` : '',
      ref.headings?.length ? `Headings: ${ref.headings.join(' | ')}` : '',
      ref.components?.length ? `Controls/labels: ${ref.components.slice(0, 16).join(' | ')}` : '',
      ref.textSample ? `Text sample: ${truncateText(ref.textSample, 500)}` : '',
    ], 7);
    replaceAspectAttributes(handle.db, nodeId, 'design_tokens', [
      ref.colors?.length ? `Colors: ${ref.colors.join(', ')}` : '',
      ref.fonts?.length ? `Fonts: ${ref.fonts.join(' | ')}` : '',
      Object.keys(ref.cssVariables || {}).length ? `CSS variables: ${JSON.stringify(Object.fromEntries(Object.entries(ref.cssVariables).slice(0, 16)))}` : '',
      ref.layoutHints?.length ? `Layout hints: ${ref.layoutHints.join(', ')}` : '',
      ref.radii?.length ? `Border radii: ${ref.radii.join(', ')}` : '',
    ], 8);
    replaceAspectAttributes(handle.db, nodeId, 'visual_reconstruction', [
      ref.visualBlueprint ? `Blueprint: ${truncateText(ref.visualBlueprint, 2400)}` : '',
      'Faithful recreation rule: preserve the rendered page layout, panel placement, visible copy, spacing, palette, type scale, and chrome before adding new ideas.',
    ], 8);
    replaceAspectAttributes(handle.db, nodeId, 'resources', [
      ref.assetUrl ? `Source asset URL: ${ref.assetUrl}` : '',
      ref.previewUrl ? `Rendered preview URL: ${ref.previewUrl}` : '',
      ref.linkedResources?.length ? `Linked local resources: ${ref.linkedResources.slice(0, 20).map(r => `${r.kind}:${r.path}${r.exists ? '' : ' (missing)'}`).join(' | ')}` : '',
      ref.warnings?.length ? `Warnings: ${ref.warnings.join(' ')}` : '',
    ], 7);
    replaceAspectAttributes(handle.db, nodeId, 'usage', [
      'Use this node when the user references the uploaded page, current design, existing site, saved page, revamp target, or visual extraction from a browser save.',
      'Use the extracted page tokens and rendered preview as evidence; do not hallucinate missing page structure or brand details.',
    ], 8);
    ensureEdge(handle.db, projectNodeId, nodeId, 'uses_reference', 0.9);
    ensureEdge(handle.db, nodeId, asset.id, 'derived_from_asset', 0.95);
  } finally {
    handle.close();
  }
}

function recordSavedPageReference(api, slug, asset, filePath, classification = {}, analysisTarget = {}) {
  try {
    const ref = extractSavedPageDesignReference(api, slug, asset, filePath, { classification, analysisTarget });
    const analysis = savedPageReferenceSummary(ref);
    const recorded = recordAssetAnalysis(api, slug, asset, {
      tool: 'extract_page_reference',
      status: 'analyzed',
      analysis,
      path: filePath,
      metadata: { classification, pageReference: ref },
      aspectName: 'page_reference',
    });
    const existingIngestion = asset.metadata?.ingestion || {};
    mergeAssetMetadata(api, slug, asset, {
      ingestion: {
        ...existingIngestion,
        pageReference: ref,
        pageSummary: analysis,
        pageReferenceAnalysisId: recorded?.id || null,
        pageReferencePublicUrl: ref.previewUrl || '',
        updatedAt: nowIso(),
      },
    });
    writeDesignSystem(api, slug, pageReferenceDesignSystemPatch(asset, ref));
    upsertSavedPageReferenceNode(api, slug, asset, ref);
    ensureSavedPageDerivedSvgAssets(api, slug, asset, filePath, ref);
    return ref;
  } catch (e) {
    recordAssetAnalysis(api, slug, asset, {
      tool: 'extract_page_reference',
      status: 'analysis_error',
      analysis: `Saved page design extraction failed: ${e.message}`,
      path: filePath,
      metadata: { classification, error: e.message },
      aspectName: 'page_reference',
    });
    return null;
  }
}

function localNonvisualSummary(asset, filePath, classification = {}) {
  let text = '';
  try {
    text = readTextFileLimited(filePath, 768 * 1024);
  } catch (e) {
    return `${classification.reason || 'Nonvisual asset'} Local text/code analysis failed: ${e.message}`;
  }
  const ext = path.extname(filePath || asset?.name || '').toLowerCase();
  const facts = extractCssTokenFacts(text);
  const parts = [
    `${asset?.name || 'Uploaded asset'} is a ${classification.kind || 'nonvisual'} asset; it is not sent to image analysis.`,
    `File size: ${fs.existsSync(filePath) ? fs.statSync(filePath).size : 0} bytes.`,
  ];
  if (ext === '.css' || asset?.mimeType === 'text/css') {
    parts.push('CSS/design-token extraction completed.');
    if (facts.colors.length) parts.push(`Colors: ${facts.colors.slice(0, 16).join(', ')}.`);
    if (facts.fonts.length) parts.push(`Fonts: ${facts.fonts.slice(0, 8).join(' | ')}.`);
    if (Object.keys(facts.cssVariables).length) parts.push(`CSS variables: ${Object.entries(facts.cssVariables).slice(0, 16).map(([k, v]) => `${k}=${v}`).join(', ')}.`);
    if (facts.layoutHints.length) parts.push(`Layout cues: ${facts.layoutHints.join(', ')}.`);
  } else if (ext === '.json') {
    try {
      const parsed = JSON.parse(text);
      const keys = parsed && typeof parsed === 'object' ? Object.keys(parsed).slice(0, 40) : [];
      parts.push(keys.length ? `JSON top-level keys: ${keys.join(', ')}.` : 'JSON parsed but no object keys were found.');
    } catch {
      parts.push('JSON parse failed; stored as text preview only.');
    }
  } else if (['.js', '.jsx', '.ts', '.tsx'].includes(ext)) {
    const imports = Array.from(new Set([...text.matchAll(/import\s+[^'"]*['"]([^'"]+)['"]/g)].map(m => m[1]))).slice(0, 16);
    const functions = Array.from(new Set([...text.matchAll(/\b(?:function\s+([a-zA-Z0-9_$]+)|const\s+([a-zA-Z0-9_$]+)\s*=\s*(?:async\s*)?\()/g)].map(m => m[1] || m[2]).filter(Boolean))).slice(0, 24);
    parts.push('Code summary extracted locally.');
    if (imports.length) parts.push(`Imports: ${imports.join(', ')}.`);
    if (functions.length) parts.push(`Named functions/components: ${functions.join(', ')}.`);
  } else {
    const headings = Array.from(new Set([...text.matchAll(/^\s{0,3}#{1,4}\s+(.+)$/gm)].map(m => m[1].trim()).filter(Boolean))).slice(0, 16);
    if (headings.length) parts.push(`Document headings: ${headings.join(' | ')}.`);
    const sample = text.replace(/\s+/g, ' ').trim().slice(0, 420);
    if (sample) parts.push(`Text sample: ${sample}`);
  }
  return truncateText(parts.filter(Boolean).join(' '), 1800);
}

function nonvisualDesignSystemPatch(asset, summary) {
  const key = String(asset?.id || 'asset').replace(/[^a-zA-Z0-9_]/g, '_');
  const facts = extractCssTokenFacts(summary);
  const hasDesignCues = facts.colors.length || facts.fonts.length || /CSS\/design-token extraction/i.test(summary);
  if (!hasDesignCues) return null;
  const tokens = {
    [`${key}_nonvisual_summary`]: truncateText(summary.replace(/\s+/g, ' '), 500),
  };
  if (facts.colors.length) tokens[`${key}_local_palette`] = facts.colors.slice(0, 16);
  if (facts.fonts.length) tokens[`${key}_local_fonts`] = facts.fonts.slice(0, 12);
  return {
    tokens,
    rules: [`Use local extraction from ${asset?.name || asset?.id || 'uploaded text/code asset'} as supporting project evidence; inspect the asset for full content before relying on omitted details.`],
  };
}

const DESIGN_CODE_LANGUAGE_BY_EXT = Object.freeze({
  '.js': 'js',
  '.jsx': 'jsx',
  '.mjs': 'js',
  '.cjs': 'js',
  '.ts': 'ts',
  '.tsx': 'tsx',
  '.css': 'css',
  '.scss': 'css',
  '.sass': 'css',
  '.less': 'css',
  '.html': 'html',
  '.htm': 'html',
  '.mhtml': 'html',
  '.mht': 'html',
  '.webarchive': 'html',
  '.vue': 'vue',
  '.svelte': 'svelte',
  '.py': 'py',
  '.go': 'go',
  '.rs': 'rs',
});
const DESIGN_CODE_SKIP_RE = /(^|\/)(node_modules|vendor|dist|build|coverage|\.next|\.nuxt|\.git|target|__pycache__)(\/|$)|(?:package-lock|yarn\.lock|pnpm-lock|bun\.lockb)$|\.min\.(?:js|css)$/i;
const DESIGN_CODE_CALL_KEYWORDS = new Set([
  'if', 'for', 'while', 'switch', 'catch', 'function', 'return', 'typeof', 'sizeof',
  'class', 'new', 'await', 'import', 'require', 'console', 'setTimeout', 'setInterval',
]);

function designCodeAssetPath(asset = {}) {
  return String(asset.metadata?.archivePath || asset.path || asset.name || '').replace(/\\/g, '/');
}

function normalizedDesignCodeRef(ref = '') {
  const clean = String(ref || '').replace(/\\/g, '/');
  return /\.download$/i.test(clean) ? clean.replace(/\.download$/i, '') : clean;
}

function designAssetExt(ref = '') {
  const clean = normalizedDesignCodeRef(ref);
  return path.extname(clean).toLowerCase();
}

function designCodeLanguageForAsset(asset = {}, filePath = '') {
  const ref = designCodeAssetPath(asset) || filePath || asset.name || '';
  const ext = designAssetExt(ref || filePath);
  if (DESIGN_CODE_LANGUAGE_BY_EXT[ext]) return DESIGN_CODE_LANGUAGE_BY_EXT[ext];
  const mime = String(asset.mimeType || mimeTypeForFile(filePath || ref) || '').toLowerCase();
  if (mime === 'text/html') return 'html';
  if (mime === 'text/css') return 'css';
  if (/javascript/.test(mime)) return 'js';
  if (/typescript/.test(mime)) return ext === '.tsx' ? 'tsx' : 'ts';
  if (mime.startsWith('text/') && /\.(jsx?|tsx?|css|html?|py|go|rs)$/i.test(normalizedDesignCodeRef(ref))) return DESIGN_CODE_LANGUAGE_BY_EXT[ext] || 'text';
  return '';
}

function designCodeIndexableAsset(asset = {}, filePath = '') {
  const rel = designCodeAssetPath(asset) || filePath || asset.name || '';
  if (!rel || DESIGN_CODE_SKIP_RE.test(rel)) return false;
  if (asset.bytes && Number(asset.bytes) > MAX_DESIGN_TEXT_ANALYSIS_BYTES) return false;
  return !!designCodeLanguageForAsset(asset, filePath);
}

function designCodeTextForAsset(asset = {}, filePath = '') {
  const classification = classifyDesignAsset(asset, filePath);
  if (classification.kind === 'saved_page') {
    return htmlForSavedPageAnalysis(filePath, asset.mimeType || mimeTypeForFile(filePath));
  }
  return readTextFileLimited(filePath, MAX_DESIGN_TEXT_ANALYSIS_BYTES);
}

function lineStartsForText(text = '') {
  const starts = [0];
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10) starts.push(index + 1);
  }
  return starts;
}

function lineNumberForIndex(starts = [], index = 0) {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (starts[mid] <= index) lo = mid + 1;
    else hi = mid - 1;
  }
  return Math.max(1, hi + 1);
}

function sourceLineAt(text = '', starts = [], line = 1) {
  const start = starts[Math.max(0, line - 1)] ?? 0;
  const end = starts[line] != null ? starts[line] - 1 : text.length;
  return text.slice(start, end).trim();
}

function codeSymbolId(assetId, name, kind, line) {
  return `sym-${hash(`${assetId}:${kind}:${name}:${line}`, 16)}`;
}

function importId(fileId, source, imported, line) {
  return `imp-${hash(`${fileId}:${source}:${imported}:${line}`, 16)}`;
}

function callId(fileId, caller, callee, line) {
  return `call-${hash(`${fileId}:${caller}:${callee}:${line}`, 16)}`;
}

function normalizeCodeSymbolName(name = '', fallback = '') {
  return String(name || fallback || '').trim().replace(/^default$/, '').trim();
}

function classifyJsSymbolKind(language, name, suggested = 'function') {
  if (suggested !== 'function') return suggested;
  if (/^[A-Z]/.test(String(name || '')) && ['jsx', 'tsx', 'vue', 'svelte'].includes(language)) return 'component';
  return 'function';
}

function extractDesignCodeSymbols(text = '', language = '', filePath = '', assetId = '') {
  const starts = lineStartsForText(text);
  const totalLines = starts.length;
  const symbols = [];
  const imports = [];
  const seen = new Set();
  const addSymbol = (match, name, kind, opts = {}) => {
    const clean = normalizeCodeSymbolName(name, opts.fallbackName);
    if (!clean) return;
    const index = match.index || 0;
    const startLine = lineNumberForIndex(starts, index);
    const signature = sourceLineAt(text, starts, startLine).slice(0, 300);
    const container = opts.container || '';
    const qname = `${filePath}::${container ? `${container}.` : ''}${clean}`;
    const key = `${qname}:${kind}:${startLine}`;
    if (seen.has(key)) return;
    seen.add(key);
    symbols.push({
      id: codeSymbolId(assetId, qname, kind, startLine),
      name: clean,
      qname,
      kind,
      language,
      filePath,
      startLine,
      endLine: startLine,
      signature,
      container,
      exported: !!opts.exported,
      index,
      metadata: opts.metadata || {},
    });
  };
  const addImport = (source, imported, index) => {
    const cleanSource = String(source || '').trim();
    if (!cleanSource) return;
    imports.push({
      source: cleanSource,
      imported: truncateText(String(imported || '').replace(/\s+/g, ' '), 240),
      line: lineNumberForIndex(starts, index || 0),
    });
  };

  if (['js', 'jsx', 'ts', 'tsx', 'vue', 'svelte'].includes(language)) {
    for (const match of text.matchAll(/^\s*import\s+(?:type\s+)?(?:(.*?)\s+from\s+)?['"]([^'"]+)['"]/gm)) {
      addImport(match[2], match[1] || '', match.index);
    }
    for (const match of text.matchAll(/\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) addImport(match[1], 'require()', match.index);
    for (const match of text.matchAll(/^\s*(export\s+)?(?:default\s+)?(?:async\s+)?function\s*([A-Za-z_$][\w$]*)?\s*\(/gm)) {
      const fallback = /default/.test(match[0]) ? path.basename(filePath, path.extname(filePath)) : '';
      addSymbol(match, match[2], classifyJsSymbolKind(language, match[2] || fallback, 'function'), { exported: !!match[1] || /default/.test(match[0]), fallbackName: fallback });
    }
    for (const match of text.matchAll(/^\s*(export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/gm)) {
      addSymbol(match, match[2], classifyJsSymbolKind(language, match[2], 'function'), { exported: !!match[1] });
    }
    for (const match of text.matchAll(/^\s*(export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:React\.)?(memo|forwardRef|createContext|lazy)\s*\(/gm)) {
      addSymbol(match, match[2], classifyJsSymbolKind(language, match[2], match[3] === 'createContext' ? 'context' : 'component'), { exported: !!match[1], metadata: { wrapper: match[3] } });
    }
    for (const match of text.matchAll(/^\s*(export\s+)?(?:default\s+)?class\s+([A-Za-z_$][\w$]*)/gm)) {
      addSymbol(match, match[2], 'class', { exported: !!match[1] || /default/.test(match[0]) });
    }
    for (const match of text.matchAll(/^\s*(export\s+)?interface\s+([A-Za-z_$][\w$]*)/gm)) addSymbol(match, match[2], 'interface', { exported: !!match[1] });
    for (const match of text.matchAll(/^\s*(export\s+)?type\s+([A-Za-z_$][\w$]*)\s*=/gm)) addSymbol(match, match[2], 'type', { exported: !!match[1] });
    for (const match of text.matchAll(/^\s*(export\s+)?enum\s+([A-Za-z_$][\w$]*)/gm)) addSymbol(match, match[2], 'enum', { exported: !!match[1] });
  } else if (language === 'py') {
    for (const match of text.matchAll(/^\s*(?:from\s+([.\w]+)\s+import\s+([^\n#]+)|import\s+([^\n#]+))/gm)) addImport(match[1] || match[3], match[2] || '', match.index);
    for (const match of text.matchAll(/^(\s*)def\s+([A-Za-z_]\w*)\s*\(/gm)) addSymbol(match, match[2], 'function', { exported: !match[2].startsWith('_') });
    for (const match of text.matchAll(/^(\s*)class\s+([A-Za-z_]\w*)/gm)) addSymbol(match, match[2], 'class', { exported: !match[2].startsWith('_') });
  } else if (language === 'go') {
    for (const match of text.matchAll(/^\s*import\s+(?:\(\s*([\s\S]*?)\s*\)|(?:(?:[.\w]+\s+)?["']([^"']+)["']))/gm)) {
      const block = match[1] || match[2] || '';
      if (match[2]) addImport(match[2], '', match.index);
      else for (const imp of block.matchAll(/(?:(\w+)\s+)?["']([^"']+)["']/g)) addImport(imp[2], imp[1] || '', match.index + imp.index);
    }
    for (const match of text.matchAll(/^\s*func\s+(?:\([^)]+\)\s*)?([A-Za-z_]\w*)\s*\(/gm)) addSymbol(match, match[1], 'function', { exported: /^[A-Z]/.test(match[1]) });
    for (const match of text.matchAll(/^\s*type\s+([A-Za-z_]\w*)\s+(struct|interface)\b/gm)) addSymbol(match, match[1], match[2], { exported: /^[A-Z]/.test(match[1]) });
  } else if (language === 'rs') {
    for (const match of text.matchAll(/^\s*use\s+([^;]+);/gm)) addImport(match[1], '', match.index);
    for (const match of text.matchAll(/^\s*(?:pub\s+)?fn\s+([A-Za-z_]\w*)\s*\(/gm)) addSymbol(match, match[1], 'function', { exported: /\bpub\s+/.test(match[0]) });
    for (const match of text.matchAll(/^\s*(?:pub\s+)?(?:struct|enum|trait)\s+([A-Za-z_]\w*)/gm)) {
      const kind = /\bstruct\b/.test(match[0]) ? 'struct' : (/\benum\b/.test(match[0]) ? 'enum' : 'trait');
      addSymbol(match, match[1], kind, { exported: /\bpub\s+/.test(match[0]) });
    }
  } else if (language === 'css') {
    for (const match of text.matchAll(/(^|[{};\n])\s*(--[a-zA-Z0-9_-]+)\s*:/g)) addSymbol(match, match[2], 'css_var', { exported: true });
    for (const match of text.matchAll(/([^{}]+)\{/g)) {
      const selector = String(match[1] || '').split(',')[0].trim();
      if (!selector || selector.startsWith('@') || selector.length > 90) continue;
      addSymbol(match, selector, 'selector', { exported: true });
    }
  } else if (language === 'html') {
    for (const match of text.matchAll(/\bid\s*=\s*(["'])([^"']+)\1/gi)) addSymbol(match, `#${match[2]}`, 'dom_id', { exported: true });
    for (const match of text.matchAll(/\bclass\s*=\s*(["'])([^"']+)\1/gi)) {
      for (const cls of String(match[2] || '').split(/\s+/).slice(0, 8)) {
        if (cls.trim()) addSymbol(match, `.${cls.trim()}`, 'dom_class', { exported: true });
      }
    }
    for (const match of text.matchAll(/<([a-z]+-[a-z0-9-]+|[A-Z][A-Za-z0-9]*)\b/g)) addSymbol(match, match[1], 'component', { exported: true });
  }

  symbols.sort((a, b) => a.startLine - b.startLine || a.name.localeCompare(b.name));
  for (let index = 0; index < symbols.length; index += 1) {
    const nextStart = symbols[index + 1]?.startLine || totalLines + 1;
    symbols[index].endLine = Math.max(symbols[index].startLine, Math.min(totalLines, nextStart - 1, symbols[index].startLine + 140));
  }
  const calls = [];
  for (const symbol of symbols.filter(s => ['function', 'component', 'method'].includes(s.kind))) {
    const start = starts[Math.max(0, symbol.startLine - 1)] || 0;
    const end = starts[Math.min(starts.length - 1, symbol.endLine)] || text.length;
    const body = text.slice(start, end);
    const seenCalls = new Set();
    for (const match of body.matchAll(/\b([A-Za-z_$][\w$]*)\s*\(/g)) {
      const callee = match[1];
      if (!callee || DESIGN_CODE_CALL_KEYWORDS.has(callee) || callee === symbol.name || seenCalls.has(callee)) continue;
      seenCalls.add(callee);
      calls.push({
        callerQname: symbol.qname,
        calleeName: callee,
        line: symbol.startLine + lineNumberForIndex(lineStartsForText(body), match.index || 0) - 1,
      });
      if (seenCalls.size >= 60) break;
    }
  }
  return { symbols, imports, calls, lineCount: totalLines };
}

function codeIndexSummaryForFile(asset = {}, filePath = '', parsed = {}) {
  const symbolKinds = {};
  for (const symbol of parsed.symbols || []) symbolKinds[symbol.kind] = (symbolKinds[symbol.kind] || 0) + 1;
  const topSymbols = (parsed.symbols || []).slice(0, 16).map(symbol => `${symbol.kind}:${symbol.name}@${symbol.startLine}`);
  return [
    `${designCodeAssetPath(asset) || asset.name || 'code asset'} indexed for Spore Design.`,
    `Language: ${designCodeLanguageForAsset(asset, filePath) || 'unknown'}.`,
    `Symbols: ${(parsed.symbols || []).length}. Imports: ${(parsed.imports || []).length}. Calls: ${(parsed.calls || []).length}.`,
    Object.keys(symbolKinds).length ? `Kinds: ${Object.entries(symbolKinds).map(([k, v]) => `${k}=${v}`).join(', ')}.` : '',
    topSymbols.length ? `Top symbols: ${topSymbols.join(', ')}.` : '',
  ].filter(Boolean).join(' ');
}

function clearDesignCodeAssetIndex(db, assetId) {
  const fileRows = db.prepare('SELECT id FROM design_code_index_files WHERE asset_id = ?').all(assetId);
  for (const row of fileRows) {
    db.prepare('DELETE FROM design_code_index_calls WHERE file_id = ?').run(row.id);
    db.prepare('DELETE FROM design_code_index_imports WHERE file_id = ?').run(row.id);
    db.prepare('DELETE FROM design_code_index_symbols WHERE file_id = ?').run(row.id);
  }
  db.prepare('DELETE FROM design_code_index_files WHERE asset_id = ?').run(assetId);
}

function indexDesignCodeAsset(api, slug, asset, opts = {}) {
  if (!asset?.id) return { ok: false, skipped: true, reason: 'missing asset' };
  const filePath = assetAnalyzerPath(api, slug, asset);
  if (!filePath || !fs.existsSync(filePath)) return { ok: false, skipped: true, assetId: asset.id, reason: 'file missing' };
  if (!designCodeIndexableAsset(asset, filePath)) return { ok: true, skipped: true, assetId: asset.id, reason: 'not indexable code' };
  const text = designCodeTextForAsset(asset, filePath);
  const language = designCodeLanguageForAsset(asset, filePath);
  const relPath = designCodeAssetPath(asset) || asset.path || asset.name || path.basename(filePath);
  const contentHash = hash(text, 16);
  const existing = withDesignDb(api, slug, (db) => db.prepare('SELECT content_hash FROM design_code_index_files WHERE asset_id = ? ORDER BY indexed_at DESC LIMIT 1').get(asset.id), { allowMissing: true });
  if (!opts.force && existing?.content_hash === contentHash) {
    return { ok: true, skipped: true, assetId: asset.id, reason: 'unchanged', language };
  }
  const parsed = extractDesignCodeSymbols(text, language, relPath, asset.id);
  const fileId = `codefile-${hash(`${asset.id}:${relPath}`, 16)}`;
  const now = nowIso();
  const summary = codeIndexSummaryForFile(asset, filePath, parsed);
  withDesignDb(api, slug, (db) => {
    clearDesignCodeAssetIndex(db, asset.id);
    db.prepare(`
      INSERT INTO design_code_index_files (id, asset_id, path, language, bytes, content_hash, indexed_at, summary, metadata_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(fileId, asset.id, relPath, language, Number(asset.bytes || Buffer.byteLength(text)), contentHash, now, summary, JSON.stringify({
      version: DESIGN_CODE_INDEX_VERSION,
      lineCount: parsed.lineCount,
      archivePath: asset.metadata?.archivePath || null,
    }));
    for (const symbol of parsed.symbols.slice(0, 1200)) {
      db.prepare(`
        INSERT INTO design_code_index_symbols
          (id, file_id, asset_id, name, qname, kind, language, file_path, start_line, end_line, signature, container, exported, metadata_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(symbol.id, fileId, asset.id, symbol.name, symbol.qname, symbol.kind, language, relPath, symbol.startLine, symbol.endLine, symbol.signature, symbol.container || '', symbol.exported ? 1 : 0, JSON.stringify(symbol.metadata || {}));
    }
    for (const imp of parsed.imports.slice(0, 800)) {
      db.prepare(`
        INSERT INTO design_code_index_imports (id, file_id, asset_id, source, imported, line)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(importId(fileId, imp.source, imp.imported, imp.line), fileId, asset.id, imp.source, imp.imported || '', imp.line || 0);
    }
    for (const call of parsed.calls.slice(0, 1600)) {
      db.prepare(`
        INSERT INTO design_code_index_calls (id, file_id, asset_id, caller_qname, callee_name, line)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(callId(fileId, call.callerQname, call.calleeName, call.line), fileId, asset.id, call.callerQname, call.calleeName, call.line || 0);
    }
  });
  const updated = mergeAssetMetadata(api, slug, asset, {
    codeIndex: {
      indexedAt: now,
      language,
      fileId,
      contentHash,
      symbolCount: parsed.symbols.length,
      importCount: parsed.imports.length,
      callCount: parsed.calls.length,
    },
  });
  recordAssetAnalysis(api, slug, updated, {
    tool: 'index_design_code_assets',
    status: 'indexed',
    analysis: summary,
    path: filePath,
    metadata: { fileId, language, relPath, symbolCount: parsed.symbols.length, importCount: parsed.imports.length, callCount: parsed.calls.length },
    aspectName: 'code_index',
  });
  return { ok: true, assetId: asset.id, fileId, path: relPath, language, symbols: parsed.symbols.length, imports: parsed.imports.length, calls: parsed.calls.length };
}

function codeIndexOverviewFromDb(db, opts = {}) {
  const fileRows = db.prepare('SELECT * FROM design_code_index_files ORDER BY path ASC').all();
  const symbolRows = db.prepare('SELECT * FROM design_code_index_symbols ORDER BY file_path ASC, start_line ASC LIMIT 5000').all();
  const importRows = db.prepare('SELECT source, COUNT(*) AS count FROM design_code_index_imports GROUP BY source ORDER BY count DESC, source ASC LIMIT 20').all();
  const callRows = db.prepare('SELECT callee_name, COUNT(*) AS count FROM design_code_index_calls GROUP BY callee_name ORDER BY count DESC, callee_name ASC LIMIT 20').all();
  const languages = {};
  const directories = {};
  for (const file of fileRows) {
    languages[file.language || 'unknown'] = (languages[file.language || 'unknown'] || 0) + 1;
    const dir = String(file.path || '').split('/').slice(0, 2).join('/') || '.';
    directories[dir] = (directories[dir] || 0) + 1;
  }
  const kindCounts = {};
  for (const symbol of symbolRows) kindCounts[symbol.kind || 'symbol'] = (kindCounts[symbol.kind || 'symbol'] || 0) + 1;
  const entryPoints = symbolRows
    .filter(symbol => /\b(App|Root|main|index|layout|page|router|handler|server|bootstrap)\b/i.test(symbol.name || symbol.file_path || ''))
    .slice(0, 16)
    .map(symbol => ({ name: symbol.name, qname: symbol.qname, kind: symbol.kind, file: symbol.file_path, line: symbol.start_line }));
  const components = symbolRows
    .filter(symbol => symbol.kind === 'component' || (symbol.kind === 'function' && /^[A-Z]/.test(symbol.name || '')))
    .slice(0, boundedInt(opts.topN, 1, 30) || 16)
    .map(symbol => ({ name: symbol.name, qname: symbol.qname, file: symbol.file_path, line: symbol.start_line }));
  const fileLimit = boundedInt(opts.fileLimit, 0, 80);
  return {
    ok: true,
    indexed: fileRows.length > 0,
    stats: {
      files: fileRows.length,
      symbols: symbolRows.length,
      imports: db.prepare('SELECT COUNT(*) AS count FROM design_code_index_imports').get().count || 0,
      calls: db.prepare('SELECT COUNT(*) AS count FROM design_code_index_calls').get().count || 0,
    },
    languages,
    symbolKinds: kindCounts,
    directories: Object.entries(directories).sort((a, b) => b[1] - a[1]).slice(0, 20).map(([dir, count]) => ({ dir, count })),
    entryPoints,
    components,
    topImports: importRows.map(row => ({ source: row.source, count: row.count })),
    hotCallees: callRows.map(row => ({ name: row.callee_name, count: row.count })),
    files: fileRows.slice(0, fileLimit == null ? 30 : fileLimit).map(row => ({
      assetId: row.asset_id,
      path: row.path,
      language: row.language,
      summary: row.summary,
      indexedAt: row.indexed_at,
    })),
  };
}

function codeIndexFileContextsFromDb(db, opts = {}) {
  const limit = boundedInt(opts.limit, 1, 120) || 80;
  const files = db.prepare('SELECT * FROM design_code_index_files ORDER BY path ASC LIMIT ?').all(limit);
  return files.map(file => {
    const symbols = db.prepare(`
      SELECT name, qname, kind, start_line, end_line, signature, exported
      FROM design_code_index_symbols
      WHERE file_id = ?
      ORDER BY start_line ASC
      LIMIT 48
    `).all(file.id);
    const imports = db.prepare(`
      SELECT source, imported, line
      FROM design_code_index_imports
      WHERE file_id = ?
      ORDER BY line ASC
      LIMIT 24
    `).all(file.id);
    const calls = db.prepare(`
      SELECT caller_qname, callee_name, line
      FROM design_code_index_calls
      WHERE file_id = ?
      ORDER BY line ASC
      LIMIT 36
    `).all(file.id);
    return { file, symbols, imports, calls };
  });
}

function upsertDesignCodeFileNodes(graphDb, projectNodeId, indexNodeId, fileContexts = []) {
  for (const item of fileContexts) {
    const file = item.file || {};
    if (!file.id) continue;
    const fileNodeId = `design-code-file-${hash(file.id, 16)}`;
    const labelPath = file.path || file.id;
    ensureNode(graphDb, {
      id: fileNodeId,
      label: `Code: ${path.basename(labelPath) || labelPath}`,
      type: 'design_code_file',
      description: file.summary || `Indexed uploaded source file ${labelPath}.`,
      importance: 7,
      extra: {
        designCodeFile: true,
        fileId: file.id,
        assetId: file.asset_id,
        path: labelPath,
        language: file.language || '',
        contentHash: file.content_hash || '',
        indexedAt: file.indexed_at || '',
      },
    });
    replaceAspectAttributes(graphDb, fileNodeId, 'summary', [
      `Path: ${labelPath}`,
      `Language: ${file.language || 'unknown'}`,
      file.asset_id ? `Source asset: ${file.asset_id}` : '',
      file.summary || '',
      'Use search_design_symbols/get_design_code_snippet for exact source; this node is a compact recall pointer.',
    ], 8);
    replaceAspectAttributes(graphDb, fileNodeId, 'symbols', (item.symbols || []).map(symbol => [
      `${symbol.kind || 'symbol'}:${symbol.qname || symbol.name}`,
      symbol.start_line ? `line ${symbol.start_line}` : '',
      symbol.exported ? 'exported' : '',
      symbol.signature ? `signature: ${truncateText(symbol.signature, 180)}` : '',
    ].filter(Boolean).join(' | ')), 8);
    replaceAspectAttributes(graphDb, fileNodeId, 'imports', (item.imports || []).map(imp => [
      imp.source || '',
      imp.imported ? `imports ${truncateText(imp.imported, 120)}` : '',
      imp.line ? `line ${imp.line}` : '',
    ].filter(Boolean).join(' | ')), 6);
    replaceAspectAttributes(graphDb, fileNodeId, 'calls', (item.calls || []).map(call => [
      call.caller_qname ? `${call.caller_qname} -> ${call.callee_name}` : call.callee_name,
      call.line ? `line ${call.line}` : '',
    ].filter(Boolean).join(' | ')), 5);
    ensureEdge(graphDb, projectNodeId, fileNodeId, 'has_indexed_code_file', 0.75);
    ensureEdge(graphDb, indexNodeId, fileNodeId, 'indexes_code_file', 0.9);
    if (file.asset_id) ensureEdge(graphDb, file.asset_id, fileNodeId, 'has_code_index_file', 0.9);
  }
}

function upsertDesignCodeIndexNode(api, slug, overview = null) {
  const handle = openGraphDb(api, slug);
  if (!handle?.db) return;
  try {
    const project = fallbackProjectManifest(api, slug);
    const projectNodeId = ensureProjectNode(handle.db, project);
    const data = overview || withDesignDb(api, slug, db => codeIndexOverviewFromDb(db), { allowMissing: true });
    const fileContexts = withDesignDb(api, slug, db => codeIndexFileContextsFromDb(db), { allowMissing: true }) || [];
    const nodeId = `design-code-index-${hash(slug)}`;
    ensureNode(handle.db, {
      id: nodeId,
      label: 'Design Code Asset Index',
      type: 'design_code_index',
      description: 'Structural index of code assets uploaded to this Spore Design project.',
      importance: 8,
      extra: { designCodeIndex: true, stats: data?.stats || {} },
    });
    replaceAspectAttributes(handle.db, nodeId, 'summary', [
      data?.stats ? `Files: ${data.stats.files}; symbols: ${data.stats.symbols}; imports: ${data.stats.imports}; calls: ${data.stats.calls}` : '',
      Object.keys(data?.languages || {}).length ? `Languages: ${Object.entries(data.languages).map(([k, v]) => `${k}=${v}`).join(', ')}` : '',
      data?.directories?.length ? `Directories: ${data.directories.map(item => `${item.dir}=${item.count}`).join(', ')}` : '',
    ], 8);
    replaceAspectAttributes(handle.db, nodeId, 'entry_points', (data?.entryPoints || []).map(item => `${item.kind}:${item.qname} (${item.file}:${item.line})`), 8);
    replaceAspectAttributes(handle.db, nodeId, 'components', (data?.components || []).map(item => `${item.name}: ${item.qname} (${item.file}:${item.line})`), 8);
    replaceAspectAttributes(handle.db, nodeId, 'usage', [
      'Use search_design_symbols and get_design_code_snippet when the user asks to recreate, revamp, preserve, or inspect an uploaded app/codebase.',
      'Treat code index results as structure/source evidence; pair with saved-page visual analysis for actual layout and styling.',
      'Graph recall may return indexed file nodes as pointers; use the code tools to pull exact snippets before designing from source.',
    ], 8);
    ensureEdge(handle.db, projectNodeId, nodeId, 'has_code_index', 0.9);
    upsertDesignCodeFileNodes(handle.db, projectNodeId, nodeId, fileContexts);
  } finally {
    handle.close();
  }
}

function indexDesignCodeAssets(api, slug, input = {}) {
  const requested = new Set(normalizeStringList(input.assetIds || input.assetId));
  const limit = boundedInt(input.limit, 1, 1000) || 300;
  const assets = withDesignDb(api, slug, readAssetsDb, { allowMissing: true }) || [];
  const candidates = assets
    .filter(asset => !requested.size || requested.has(asset.id))
    .filter(asset => designCodeIndexableAsset(asset, assetAnalyzerPath(api, slug, asset)))
    .slice(0, limit);
  const results = candidates.map(asset => {
    try {
      return indexDesignCodeAsset(api, slug, asset, { force: input.force === true });
    } catch (e) {
      return { ok: false, assetId: asset.id, error: e.message || String(e) };
    }
  });
  const overview = withDesignDb(api, slug, db => codeIndexOverviewFromDb(db, { topN: input.topN }), { allowMissing: true }) || { indexed: false, stats: {} };
  upsertDesignCodeIndexNode(api, slug, overview);
  return {
    ok: results.every(result => result.ok !== false),
    indexed: results.filter(result => result.ok && !result.skipped).length,
    skipped: results.filter(result => result.skipped).length,
    failed: results.filter(result => result.ok === false).length,
    results,
    overview,
  };
}

function designSymbolSearchTerms(input = {}) {
  const values = [
    input.query,
    input.search,
    input.selector,
    input.name,
    input.qname,
    ...(Array.isArray(input.selectors) ? input.selectors : []),
  ];
  const terms = [];
  const add = (value) => {
    const raw = String(value || '').trim();
    if (!raw) return;
    const split = /[|,\n]/.test(raw)
      ? raw.split(/[|,\n]/)
      : (/^[.#][A-Za-z0-9_-]+(?:\s+[.#][A-Za-z0-9_-]+)+$/.test(raw) ? raw.split(/\s+/) : [raw]);
    for (const item of split) {
      const clean = String(item || '').trim().replace(/^["'`]+|["'`]+$/g, '');
      if (clean && !terms.includes(clean)) terms.push(clean);
    }
  };
  for (const value of values) add(value);
  return terms.slice(0, 40);
}

function searchDesignSymbols(api, slug, input = {}) {
  const limit = Math.min(200, boundedInt(input.limit, 1, 500) || 80);
  const maxChars = Math.min(16000, boundedInt(input.maxChars || input.max_chars, 1000, 30000) || 7000);
  const clauses = [];
  const params = [];
  const addLike = (field, value) => {
    const text = String(value || '').trim();
    if (!text) return;
    clauses.push(`LOWER(${field}) LIKE ?`);
    params.push(`%${text.toLowerCase()}%`);
  };
  addLike('file_path', input.file || input.path);
  const searchTerms = designSymbolSearchTerms({
    query: input.query,
    search: input.search,
    selector: input.selector,
    selectors: input.selectors,
    name: input.name,
    qname: input.qname,
  });
  if (searchTerms.length) {
    const termClauses = [];
    for (const term of searchTerms) {
      termClauses.push('(LOWER(name) LIKE ? OR LOWER(qname) LIKE ? OR LOWER(file_path) LIKE ? OR LOWER(signature) LIKE ?)');
      const needle = `%${term.toLowerCase()}%`;
      params.push(needle, needle, needle, needle);
    }
    clauses.push(`(${termClauses.join(' OR ')})`);
  }
  if (input.kind) {
    clauses.push('kind = ?');
    params.push(String(input.kind));
  }
  if (input.language) {
    clauses.push('language = ?');
    params.push(String(input.language));
  }
  if (typeof input.exported === 'boolean') {
    clauses.push('exported = ?');
    params.push(input.exported ? 1 : 0);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = withDesignDb(api, slug, (db) => db.prepare(`
    SELECT * FROM design_code_index_symbols
    ${where}
    ORDER BY file_path ASC, start_line ASC
    LIMIT ?
  `).all(...params, limit), { allowMissing: true }) || [];
  const symbols = rows.map(row => ({
    assetId: row.asset_id,
    name: row.name,
    qname: row.qname,
    kind: row.kind,
    language: row.language,
    file: row.file_path,
    line: row.start_line,
    endLine: row.end_line,
    signature: truncateText(row.signature || '', 220),
    container: row.container || '',
    exported: !!row.exported,
  }));
  const out = {
    ok: true,
    count: rows.length,
    symbols,
    truncated: false,
    maxChars,
  };
  while (out.symbols.length > 1 && JSON.stringify(out).length > maxChars) {
    out.symbols.pop();
    out.truncated = true;
  }
  if (JSON.stringify(out).length > maxChars) {
    out.symbols = out.symbols.slice(0, 1).map(symbol => ({
      ...symbol,
      signature: truncateText(symbol.signature || '', 100),
    }));
    out.truncated = true;
  }
  return out;
}

function getDesignCodeSnippet(api, slug, input = {}) {
  const qname = String(input.qname || '').trim();
  let symbol = null;
  if (qname) {
    symbol = withDesignDb(api, slug, db => db.prepare('SELECT * FROM design_code_index_symbols WHERE qname = ? LIMIT 1').get(qname), { allowMissing: true });
    if (!symbol) throw new Error(`No indexed design symbol found for qname ${qname}`);
  }
  let asset = null;
  if (symbol?.asset_id) asset = readDesignAsset(api, slug, symbol.asset_id);
  if (!asset && input.assetId) asset = readDesignAsset(api, slug, input.assetId);
  if (!asset && (input.file || input.path)) {
    const fileRef = String(input.file || input.path).replace(/\\/g, '/');
    const matchesFileRef = (candidate) => {
      const refs = [
        designCodeAssetPath(candidate),
        candidate.path,
        candidate.name,
        candidate.metadata?.uploadRelativePath,
        candidate.metadata?.archivePath,
      ].map(value => String(value || '').replace(/\\/g, '/')).filter(Boolean);
      return refs.some(ref => ref === fileRef || ref.endsWith(`/${fileRef}`) || fileRef.endsWith(`/${ref}`));
    };
    asset = (withDesignDb(api, slug, readAssetsDb, { allowMissing: true }) || [])
      .find(matchesFileRef);
  }
  if (!asset) throw new Error('assetId, qname, or file is required for get_design_code_snippet');
  const filePath = assetAnalyzerPath(api, slug, asset);
  const text = designCodeTextForAsset(asset, filePath);
  const lines = text.split(/\r?\n/);
  const startLine = Math.max(1, boundedInt(input.startLine || input.start_line, 1, lines.length) || symbol?.start_line || 1);
  const requestedEnd = boundedInt(input.endLine || input.end_line, 1, lines.length);
  const maxLines = Math.min(260, boundedInt(input.maxLines, 1, 500) || 140);
  const endLine = Math.min(lines.length, requestedEnd || symbol?.end_line || (startLine + maxLines - 1), startLine + maxLines - 1);
  const maxChars = Math.min(20000, boundedInt(input.maxChars || input.max_chars, 1000, 50000) || 12000);
  const maxLineChars = Math.min(2400, boundedInt(input.maxLineChars || input.max_line_chars, 300, 8000) || 1600);
  let lineTruncated = false;
  const numberedLines = lines.slice(startLine - 1, endLine).map((line, index) => {
    const text = String(line || '');
    if (text.length <= maxLineChars) return `${startLine + index}: ${text}`;
    lineTruncated = true;
    return `${startLine + index}: ${text.slice(0, maxLineChars)} ... [line truncated; request a narrower range if needed]`;
  });
  let numbered = numberedLines.join('\n');
  let charTruncated = false;
  if (numbered.length > maxChars) {
    charTruncated = true;
    numbered = truncateText(numbered, maxChars);
    if (numbered.length > maxChars) numbered = numbered.slice(0, maxChars);
  }
  return {
    ok: true,
    assetId: asset.id,
    file: designCodeAssetPath(asset) || asset.path || asset.name,
    language: designCodeLanguageForAsset(asset, filePath),
    qname: symbol?.qname || null,
    name: symbol?.name || null,
    kind: symbol?.kind || null,
    startLine,
    endLine,
    text: numbered,
    charsReturned: numbered.length,
    maxChars,
    lineTruncated,
    charTruncated,
    truncated: charTruncated || lineTruncated || endLine < (requestedEnd || symbol?.end_line || lines.length),
  };
}

function designCodeOverview(api, slug, input = {}) {
  const overview = withDesignDb(api, slug, db => codeIndexOverviewFromDb(db, {
    topN: input.topN || input.top_n,
    fileLimit: input.fileLimit,
  }), { allowMissing: true }) || { ok: true, indexed: false, stats: { files: 0, symbols: 0, imports: 0, calls: 0 } };
  return overview;
}

function designCodeIndexContext(api, slug) {
  const overview = designCodeOverview(api, slug, { topN: 8, fileLimit: 0 });
  if (!overview?.indexed || !overview.stats?.files) return '';
  return [
    'Uploaded code index:',
    `- files=${overview.stats.files}, symbols=${overview.stats.symbols}, imports=${overview.stats.imports}, calls=${overview.stats.calls}`,
    Object.keys(overview.languages || {}).length ? `- languages: ${Object.entries(overview.languages).map(([k, v]) => `${k}=${v}`).join(', ')}` : '',
    overview.entryPoints?.length ? `- entry points: ${overview.entryPoints.slice(0, 6).map(item => `${item.name} (${item.file}:${item.line})`).join('; ')}` : '',
    overview.components?.length ? `- components/surfaces: ${overview.components.slice(0, 8).map(item => `${item.name} (${item.file}:${item.line})`).join('; ')}` : '',
    '- Use search_design_symbols and get_design_code_snippet before recreating or revamping uploaded app code. Use visual/page asset summaries for how it looks.',
  ].filter(Boolean).join('\n');
}

function recordDesignToolOutcome(api, evt = {}) {
  const name = String(evt.name || '');
  if (!['analyze_media', 'analyze_image', 'analyze_video', 'analyze_audio'].includes(name)) return;
  const slug = projectSlugFromInput(evt.input || {}, evt.ctx || {});
  if (!slug || !designToolAvailable(evt.ctx || {})) return;
  const result = evt.result || {};
  const resolved = resolveDesignAsset(api, slug, {
    assetId: evt.input?.assetId,
    path: result.path || evt.input?.path || result.requestedPath,
    requestedPath: result.requestedPath,
  }, { latest: false });
  if (!resolved.asset) return;
  const analysis = extractAnalysisText(result);
  const status = result?.error ? 'analysis_error' : (analysis ? 'analyzed' : 'analysis_blank');
  recordAssetAnalysis(api, slug, resolved.asset, {
    tool: name,
    status,
    analysis: analysis || result?.error || '',
    path: result.path || evt.input?.path || '',
    metadata: {
      model: result.model || null,
      mediaType: result.mediaType || null,
      pathSource: result.pathSource || null,
      requestedPath: result.requestedPath || evt.input?.path || null,
      tokensUsed: result.tokens_used || null,
      blank: !analysis && !result?.error,
      error: result?.error || null,
    },
  });
  if (analysis) {
    const patch = analysisDesignSystemPatch(resolved.asset, analysis);
    writeDesignSystem(api, slug, patch);
  }
}

function inspectDesignAsset(api, slug, input = {}, ctx = {}) {
  const resolved = resolveDesignAsset(api, slug, input);
  const filePath = resolved.filePath;
  if (!filePath) throw new Error('Could not resolve a design asset to inspect');
  const exists = fs.existsSync(filePath);
  const stat = exists ? fs.statSync(filePath) : null;
  const mimeType = resolved.asset?.mimeType || mimeTypeForFile(filePath);
  const kind = resolved.asset?.kind || inferAssetKind(filePath, mimeType);
  const normalizedExt = designAssetExt(filePath || resolved.asset?.name || '');
  const detail = String(input.detail || input.mode || '').trim().toLowerCase();
  const wantsRawSource = input.includeContent === true || ['content', 'source', 'full'].includes(detail);
  const wantsPagePacket = ['page_content', 'page_blueprint', 'blueprint'].includes(detail);
  const budget = routedDesignModelBudget(api, ctx, input, {
    minChars: detail === 'summary' || !detail ? 2500 : 4000,
    maxChars: wantsPagePacket ? 16000 : 24000,
  });
  const maxChars = budget.maxChars;
  const inspection = {
    projectSlug: slug,
    asset: assetSummaryForResult(api, slug, resolved.asset, filePath),
    exists,
    path: filePath,
    url: resolved.publicUrl,
    relativePath: resolved.relPath,
    bytes: stat?.size || 0,
    mimeType,
    kind,
    extension: path.extname(filePath).toLowerCase(),
    image: null,
    textPreview: '',
    content: null,
    pageReference: null,
    pageContent: null,
    ingestion: compactIngestionForResult(resolved.asset?.metadata?.ingestion || null, {
      blueprintMax: Math.min(2000, Math.max(600, Math.floor(maxChars * 0.25))),
    }),
    visualSummary: resolved.asset ? compactAssetAnalysisForResult(latestAssetAnalysis(api, slug, resolved.asset.id, 'ingest_visual_summary')) : null,
    budget,
    warnings: [],
  };
  if (!exists || !stat?.isFile()) {
    inspection.warnings.push(exists ? 'Resolved path is not a file.' : 'Resolved file does not exist.');
  } else if (stat.size > 50 * 1024 * 1024) {
    inspection.warnings.push('Asset is too large for full local inspection.');
  } else {
    const buffer = fs.readFileSync(filePath);
    if (kind === 'image' || mimeType.startsWith('image/')) {
      inspection.image = inspectImageFile(filePath, buffer);
      if (!inspection.image) inspection.warnings.push('Image dimensions could not be read locally.');
    } else if (/^(text\/|application\/json)/i.test(mimeType) || kind === 'code' || ['.html', '.htm', '.css', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.md', '.txt'].includes(normalizedExt)) {
      inspection.textPreview = buffer.toString('utf8', 0, Math.min(buffer.length, wantsRawSource ? Math.min(maxChars, 1200) : 1200));
      if (wantsRawSource) {
        const text = buffer.toString('utf8', 0, Math.min(buffer.length, maxChars));
        inspection.content = {
          encoding: 'utf8',
          charsReturned: text.length,
          truncated: buffer.length > Buffer.byteLength(text),
          text,
        };
      }
      if (assetLooksLikeSavedPage(resolved.asset || { name: filePath, mimeType }, filePath)) {
        const pageReference = resolved.asset?.metadata?.ingestion?.pageReference ||
          extractSavedPageDesignReference(api, slug, resolved.asset || { name: path.basename(filePath), mimeType }, filePath, { analysisTarget: resolved.asset?.metadata?.ingestion || {} });
        if (resolved.asset) ensureSavedPageDerivedSvgAssets(api, slug, resolved.asset, filePath, pageReference);
        inspection.pageReference = compactPageReferenceForResult(pageReference, {
          blueprintMax: wantsPagePacket ? 1600 : 900,
        });
        if (wantsPagePacket) {
          inspection.pageContent = savedPageContentPacket(api, slug, resolved.asset || { name: path.basename(filePath), mimeType }, filePath, {
            maxChars,
            derivedFrom: budget.derivedFrom,
          });
        }
      }
    }
  }
  if (resolved.asset) {
    const recordedInspection = {
      ...inspection,
      content: inspection.content ? {
        ...inspection.content,
        text: truncateText(inspection.content.text, 1200),
      } : null,
      pageContent: inspection.pageContent ? {
        ...inspection.pageContent,
        visualBlueprint: truncateText(inspection.pageContent.visualBlueprint, 1200),
        domOutline: truncateText(inspection.pageContent.domOutline, 900),
        readableText: truncateText(inspection.pageContent.readableText, 900),
        htmlPreview: truncateText(inspection.pageContent.htmlPreview, 1200),
        cssSources: (inspection.pageContent.cssSources || []).slice(0, 4).map(src => ({
          ...src,
          preview: truncateText(src.preview, 500),
        })),
      } : null,
    };
    recordAssetAnalysis(api, slug, resolved.asset, {
      tool: 'inspect_design_asset',
      status: inspection.exists ? 'inspected' : 'missing',
      analysis: summarizeInspection(inspection),
      path: filePath,
      inspection: recordedInspection,
      metadata: { inspection: recordedInspection },
      aspectName: 'inspection',
    });
    const patch = inspectionDesignSystemPatch(resolved.asset, inspection);
    if (patch) writeDesignSystem(api, slug, patch);
  }
  return compactInspectionForToolResult(inspection, {
    wantsPagePacket,
    maxChars,
  });
}

function toolkitRecipeCards() {
  return {
    slot_canvas: {
      id: 'slot_canvas',
      title: 'GrapesJS Board Artboards',
      toolkitLibraries: [],
      when: 'Use for option boards, multi-state flows, storyboards, and large batches of variations.',
      pattern: 'Call draft_design_board for generated options/states, or patch_design_board with artboards for targeted mutations. Put only the designed SVG/HTML fragment or object specs inside each artboard; Spore provides labels, transparent board background, scaling, and responsive frames.',
      example: {
        artifactType: 'board',
        layoutMode: 'options',
        canvasTitle: 'Logo Direction Sheet',
        artboardAspectRatio: '1 / 1',
        artboards: [
          { id: 'A1', title: 'Geometric', html: '<svg viewBox="0 0 120 120">...</svg>' },
          { id: 'A2', title: 'Wordmark', html: '<div class="wordmark">...</div>' },
        ],
      },
    },
    svg_vector: {
      id: 'svg_vector',
      title: 'Inline SVG Vector Craft',
      toolkitLibraries: [],
      when: 'Use for new logos, icons, wordmarks, vector illustrations, diagrams, data marks, and precise scalable visual assets.',
      pattern: 'Create standalone inline SVG or an SVG artboard fragment. Keep it scalable with a numeric viewBox, width:100%, height:100%, display:block, preserveAspectRatio, accessible title/desc or aria-label, and prefixed defs ids. Use <symbol>/<use> for repeated parts. Do not redraw uploaded brand marks; render their project asset URL unless explicitly asked to reinterpret.',
      quickReference: {
        template: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 240" width="100%" height="100%" role="img" aria-labelledby="title desc" preserveAspectRatio="xMidYMid meet"><title id="title">Accessible title</title><desc id="desc">Short visual description</desc></svg>',
        shapes: ['rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'path', 'text', 'defs', 'symbol', 'use'],
        pathCommands: ['M/m move', 'L/l line', 'H/V axis line', 'C/S cubic curve', 'Q/T quadratic curve', 'A arc', 'Z close'],
        slotRules: SVG_TOOLKIT_RULES,
      },
      example: {
        artifactType: 'asset',
        layoutMode: 'single',
        html: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 240" width="100%" height="100%" role="img" aria-labelledby="a1-title a1-desc" preserveAspectRatio="xMidYMid meet"><title id="a1-title">Geometric mark</title><desc id="a1-desc">Layered circular vector mark with a precise monoline cut.</desc><defs><linearGradient id="a1-grad-main" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#f8f3e7"/><stop offset="100%" stop-color="#243d30"/></linearGradient></defs><rect width="320" height="240" rx="28" fill="#151714"/><circle cx="160" cy="120" r="68" fill="url(#a1-grad-main)"/><path d="M116 120h88M160 76v88" fill="none" stroke="#151714" stroke-width="14" stroke-linecap="round"/></svg>',
      },
    },
    animation_gsap: {
      id: 'animation_gsap',
      title: 'GSAP Motion',
      toolkitLibraries: ['gsap'],
      when: 'Use when an artifact needs sequenced animation, timeline scrubbing, enter/exit choreography, or polished microinteractions.',
      pattern: 'Set toolkitLibraries:["gsap"]. In js, wait for SporeToolkit.when("gsap"), then create a scoped timeline from elements inside the artifact. Animate the actual parts named in the concept; dot/stroke/letter sequences require separate target elements and staggered selectors. Always honor prefers-reduced-motion and guard optional selectors before passing them to GSAP so the renderer has no missing-target warnings.',
      js: `SporeToolkit.when('gsap').then((gsap) => {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  gsap.timeline({ defaults: { duration: .55, ease: 'power3.out' } })
    .from('.option-card', { opacity: 0, y: 18, stagger: .08 });
});`,
    },
    chart_chartjs: {
      id: 'chart_chartjs',
      title: 'Chart.js Data Visuals',
      toolkitLibraries: ['chartjs'],
      when: 'Use for dashboards, metric panels, visual reports, and design briefs that need credible chart shapes.',
      pattern: 'Set toolkitLibraries:["chartjs"]. Render a <canvas>, then initialize Chart after SporeToolkit.when("chartjs"). Keep charts visual and compact in design boards.',
      js: `SporeToolkit.when('chartjs').then((Chart) => {
  new Chart(document.querySelector('#metric-chart'), {
    type: 'line',
    data: { labels: ['Mon','Tue','Wed'], datasets: [{ data: [18, 26, 22], borderColor: '#243d30' }] },
    options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { display: false } } }
  });
});`,
    },
    drag_sortable: {
      id: 'drag_sortable',
      title: 'SortableJS Interaction',
      toolkitLibraries: ['sortable'],
      when: 'Use when ranking, reordering, kanban movement, or draggable option comparison is the requested deliverable.',
      pattern: 'Set toolkitLibraries:["sortable"]. Initialize Sortable on the list that needs interaction. Keep the static visual state polished even before drag starts.',
      js: `SporeToolkit.when('sortable').then((Sortable) => {
  Sortable.create(document.querySelector('.rank-list'), { animation: 160, ghostClass: 'is-dragging' });
});`,
    },
    canvas_vanilla: {
      id: 'canvas_vanilla',
      title: 'Vanilla Canvas/SVG',
      toolkitLibraries: [],
      when: 'Use for procedural marks, generative explorations, particle-free drawing, and precise vector output when no library is needed.',
      pattern: 'Prefer inline SVG for logos/icons and <canvas> for generative animation. Keep dimensions responsive and expose the finished visual inside an artboard or preview-fit container.',
    },
    image_flux: {
      id: 'image_flux',
      title: 'Generated Raster Asset',
      toolkitLibraries: [],
      when: 'Use only when the user asks for a generated image/photo/texture, or when a raster support asset is clearly appropriate.',
      pattern: 'Call generate_design_image. The tool stores the image as a project asset and returns a permanent /files URL plus an artboard-ready snippet. Use that asset inside an HTML/SVG/CSS board; do not make the generated raster the entire design response unless the user asked for an image.',
    },
    trace_autotrace: {
      id: 'trace_autotrace',
      title: 'Image To SVG Trace',
      toolkitLibraries: [],
      when: 'Use only when the user asks to vectorize or trace a raster image. Do not trace uploaded brand marks unless explicitly requested.',
      pattern: 'Call trace_design_image with an assetId/path. It stores an SVG project asset. Inspect or render that asset in the next artifact.',
    },
    three_cdn_recipe: {
      id: 'three_cdn_recipe',
      title: 'Three.js Module Scene',
      toolkitLibraries: ['three'],
      when: 'Use only for explicitly 3D, spatial, or WebGL design requests.',
      pattern: 'Set toolkitLibraries:["three"]. Use SporeToolkit.when("three") to import the module. Create a responsive canvas that fills the artifact or artboard stage and keeps object framing visible.',
      js: `SporeToolkit.when('three').then((THREE) => {
  const canvas = document.querySelector('#scene');
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
  // Size renderer from canvas.getBoundingClientRect(), then render an animation loop.
});`,
    },
  };
}

function inferToolkitCard(input = {}) {
  const library = normalizeToolkitId(input.library || input.toolkit || '');
  if (library === 'gsap') return 'animation_gsap';
  if (library === 'chartjs') return 'chart_chartjs';
  if (library === 'sortable') return 'drag_sortable';
  if (library === 'three') return 'three_cdn_recipe';
  if (library === 'svg' || library === 'vector') return 'svg_vector';
  const text = [
    input.intent,
    input.artifactType,
    input.layoutMode,
    input.request,
    input.description,
  ].map(v => String(v || '').toLowerCase()).join(' ');
  if (/\b(animat|motion|timeline|transition|microinteraction|sequence)\b/.test(text)) return 'animation_gsap';
  if (/\b(chart|graph|metric|data|dashboard|plot)\b/.test(text)) return 'chart_chartjs';
  if (/\bdrag|drop|sortable|reorder|kanban|rank\b/.test(text)) return 'drag_sortable';
  if (/\b3d|three|webgl|spatial\b/.test(text)) return 'three_cdn_recipe';
  if (/\bimage generation|photo|texture|raster|generated image\b/.test(text)) return 'image_flux';
  if (/\btrace|vectorize|autotrace|raster to svg\b/.test(text)) return 'trace_autotrace';
  if (/\bslot|option|variant|state|storyboard|flow|logo variation|variations\b/.test(text)) return 'slot_canvas';
  if (/\b(svg|vector|icon|icons|logo|logos|wordmark|mark|symbol|glyph|diagram|illustration|badge|sticker)\b/.test(text)) return 'svg_vector';
  return 'canvas_vanilla';
}

function readDesignReferenceNode(api, slug, nodeId) {
  const handle = openGraphDb(api, slug);
  if (!handle?.db || !nodeId) return null;
  try {
    const row = handle.db.prepare('SELECT * FROM nodes WHERE id = ? AND type = ?').get(nodeId, 'reference');
    if (!row) return null;
    const aspects = handle.db.prepare('SELECT * FROM aspects WHERE node_id = ? ORDER BY weight DESC, name ASC').all(nodeId)
      .map(aspect => ({
        name: aspect.name,
        weight: aspect.weight || 0,
        attributes: handle.db.prepare('SELECT content, importance FROM attributes WHERE aspect_id = ? ORDER BY importance DESC, id ASC').all(aspect.id),
      }));
    return {
      id: row.id,
      label: row.label || row.id,
      description: row.description || '',
      importance: row.importance || 0,
      aspects,
    };
  } finally {
    handle.close();
  }
}

function aspectContents(ref, names = []) {
  const wanted = new Set(names.map(name => String(name).toLowerCase()));
  return (ref?.aspects || [])
    .filter(aspect => wanted.has(String(aspect.name || '').toLowerCase()))
    .flatMap(aspect => (aspect.attributes || []).map(attr => String(attr.content || '').trim()).filter(Boolean));
}

function graphBackedToolkitCard(api, cardId, fallback) {
  const designKbSlug = ensureDesignKb(api);
  const refId = TOOLKIT_REF_BY_CARD[cardId];
  const ref = designKbSlug && refId ? readDesignReferenceNode(api, designKbSlug, refId) : null;
  if (!ref) return fallback;
  const workflow = aspectContents(ref, ['workflow', 'slot_contract', 'root_contract', 'quick_reference', 'libraries', 'generated_assets']);
  const when = workflow[0] || fallback.when || ref.description;
  const pattern = workflow.slice(1).join(' ') || fallback.pattern || ref.description;
  return {
    ...fallback,
    title: fallback.title || ref.label,
    when,
    pattern,
    refNodeId: ref.id,
    graphBacked: true,
    reference: {
      id: ref.id,
      label: ref.label,
      description: ref.description,
      aspects: Object.fromEntries((ref.aspects || []).map(aspect => [
        aspect.name,
        (aspect.attributes || []).map(attr => attr.content),
      ])),
    },
  };
}

function inspectDesignToolkit(input = {}, api = null) {
  const cards = toolkitRecipeCards();
  const cardId = cards[input.card] ? input.card : inferToolkitCard(input);
  const fallback = cards[cardId] || cards.canvas_vanilla;
  const card = api ? graphBackedToolkitCard(api, cardId, fallback) : fallback;
  const allowed = toolkitLibrarySummaries();
  return {
    ok: true,
    card,
    libraries: allowed,
    libraryIds: allowed.map(lib => lib.id),
    usage: {
      createOrRevise: 'Pass toolkitLibraries on patch_design_board or draft_design_board. The preview injects only those requested libraries.',
      loader: 'Use window.SporeToolkit.when("gsap"|"chartjs"|"sortable"|"three") in artifact JS; for global libraries it resolves the loaded global, and for three it dynamic-imports the module.',
      defaultPath: 'Use artboards first for comparative design boards; add toolkit libraries only when they materially improve the artifact.',
    },
  };
}

function designVisionReadiness(api) {
  const config = getConfig(api);
  const tools = api?._appContext?.tools || {};
  const model = config.imageVlmModel || config.imageVLMModel || config.imageVlm || config.visionModel || '';
  const ready = !!(tools?.executeTool && model);
  return {
    ready,
    model: model || null,
    reason: ready
      ? ''
      : (!tools?.executeTool ? 'Vision analysis tool runtime is unavailable.' : 'No image VLM model is configured for Persona Design ingestion.'),
  };
}

function designIngestionVisionTimeoutMs(api) {
  const pluginCfg = getConfig(api)?.plugins?.[PLUGIN_ID] || {};
  const raw = pluginCfg.ingestionVisionTimeoutMs || process.env.PERSONA_DESIGN_INGESTION_VISION_TIMEOUT_MS || process.env.SPORE_DESIGN_INGESTION_VISION_TIMEOUT_MS;
  const value = Number(raw || DEFAULT_DESIGN_INGESTION_VISION_TIMEOUT_MS);
  return Math.max(5_000, Math.min(10 * 60_000, Number.isFinite(value) ? value : DEFAULT_DESIGN_INGESTION_VISION_TIMEOUT_MS));
}

function promiseWithTimeout(promise, timeoutMs, message = 'Timed out') {
  let timer = null;
  return new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    Promise.resolve(promise).then(
      value => {
        if (timer) clearTimeout(timer);
        resolve(value);
      },
      error => {
        if (timer) clearTimeout(timer);
        reject(error);
      },
    );
  });
}

async function closePlaywrightBrowser(browser, timeoutMs = 2500) {
  if (!browser) return;
  const proc = typeof browser.process === 'function' ? browser.process() : null;
  try {
    await promiseWithTimeout(browser.close(), timeoutMs, `Timed out closing Chromium after ${timeoutMs}ms`);
  } catch {
    try { proc?.kill?.('SIGKILL'); } catch {}
  }
}

function classifyDesignAsset(asset, filePath = '') {
  const ext = designAssetExt(filePath || asset?.name || asset?.path || '');
  const mime = String(asset?.mimeType || mimeTypeForFile(filePath || asset?.name || '') || '').toLowerCase();
  const kind = String(asset?.kind || inferAssetKind(filePath || asset?.name || '', mime)).toLowerCase();
  const codeExts = new Set(['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.css', '.scss', '.sass', '.less', '.json', '.md', '.txt', '.csv', '.xml', '.yaml', '.yml']);
  const imageExts = new Set(['.png', '.jpg', '.jpeg', '.webp', '.avif', '.bmp', '.heic']);
  const svgExts = new Set(['.svg']);
  const animatedExts = new Set(['.gif']);
  const videoExts = new Set(['.mp4', '.mov', '.webm', '.mkv', '.avi']);
  const documentVisualExts = new Set(['.pdf', '.ppt', '.pptx', '.key']);

  if (kind === 'archive' || isZipAsset(asset?.name || asset?.path || '', mime)) {
    return { visualRequired: false, status: 'nonvisual_ready', kind: 'archive', reason: 'Archive stored as source container; extracted child assets are ingested separately.' };
  }
  if (assetLooksLikeSavedPage(asset, filePath)) {
    return { visualRequired: true, status: 'visual_pending', kind: 'saved_page', mediaKind: 'image', proxy: 'saved_page_preview', reason: 'Saved web page assets are rendered and extracted as design references.' };
  }
  if ((imageExts.has(ext) || mime.startsWith('image/')) && mime !== 'image/svg+xml' && !svgExts.has(ext) && !animatedExts.has(ext)) {
    return { visualRequired: true, status: 'visual_pending', kind: 'image', mediaKind: 'image', proxy: 'original' };
  }
  if (svgExts.has(ext) || mime === 'image/svg+xml') {
    return { visualRequired: true, status: 'visual_pending', kind: 'svg', mediaKind: 'image', proxy: 'svg_preview' };
  }
  if (animatedExts.has(ext)) {
    return { visualRequired: true, status: 'visual_pending', kind: 'animation', mediaKind: 'image', proxy: 'contact_sheet' };
  }
  if (videoExts.has(ext) || mime.startsWith('video/')) {
    return { visualRequired: true, status: 'visual_pending', kind: 'video', mediaKind: 'image', proxy: 'contact_sheet' };
  }
  if (documentVisualExts.has(ext) || mime === 'application/pdf') {
    return { visualRequired: true, status: 'visual_pending', kind: 'document_visual', mediaKind: 'image', proxy: 'document_preview' };
  }
  if (codeExts.has(ext) || kind === 'code' || mime.startsWith('text/') || mime.includes('json')) {
    return { visualRequired: false, status: 'nonvisual_ready', kind: 'code_or_text', reason: 'Code or text asset; no image VLM summary required.' };
  }
  return { visualRequired: false, status: 'nonvisual_ready', kind: kind || 'document', reason: 'Nonvisual or unsupported visual asset; marked usable by metadata only.' };
}

function ingestionDir(api, slug) {
  const dir = path.join(projectDir(api, slug), 'renders', 'ingestion');
  ensureDir(dir);
  return dir;
}

function visualPreviewHtml(filePath, asset, options = {}) {
  const src = fileImageDataUri(filePath);
  const name = escapeHtml(asset?.name || path.basename(filePath || 'visual asset'));
  const kind = escapeHtml(options.kind || 'visual');
  return `<!doctype html><html><head><meta charset="utf-8"><style>
    *{box-sizing:border-box}
    body{margin:0;width:1400px;height:1000px;padding:28px;background:#141410;color:#f6f1e7;font-family:Inter,Arial,sans-serif}
    main{width:100%;height:100%;display:grid;grid-template-rows:auto 1fr;gap:18px}
    header{display:flex;align-items:flex-end;justify-content:space-between;gap:18px}
    h1{margin:0;font-size:30px;line-height:1.05;font-weight:760;letter-spacing:0}
    p{margin:0;color:#cfc8ba;font-size:15px;line-height:1.35;max-width:820px}
    .grid{min-height:0;display:grid;grid-template-columns:repeat(2,1fr);gap:16px}
    .tile{position:relative;min-width:0;min-height:0;display:grid;place-items:center;overflow:hidden;border:1px solid rgba(255,255,255,.16);border-radius:22px;padding:58px}
    .tile.paper{background:#f4f1ea}
    .tile.dark{background:#0e0e0e}
    .tile.lime{background:#d8ff3d}
    .tile.checker{
      background-color:#f4f1ea;
      background-image:linear-gradient(45deg,#cbc5b9 25%,transparent 25%),linear-gradient(-45deg,#cbc5b9 25%,transparent 25%),linear-gradient(45deg,transparent 75%,#cbc5b9 75%),linear-gradient(-45deg,transparent 75%,#cbc5b9 75%);
      background-size:34px 34px;
      background-position:0 0,0 17px,17px -17px,-17px 0;
    }
    .label{position:absolute;left:16px;top:14px;padding:5px 9px;border-radius:999px;background:rgba(20,20,16,.72);color:#f6f1e7;font-size:12px;font-weight:720;text-transform:uppercase;letter-spacing:.06em}
    img{width:100%;height:100%;max-width:500px;max-height:360px;display:block;object-fit:contain;image-rendering:auto;filter:drop-shadow(0 12px 30px rgba(0,0,0,.18))}
    .dark img{filter:drop-shadow(0 12px 30px rgba(255,255,255,.08))}
  </style></head><body><main>
    <header><div><h1>${name}</h1><p>Ingestion contrast preview for ${kind} assets. The same source is shown on paper, dark, lime, and transparency backgrounds so transparent or low-contrast marks remain visible.</p></div></header>
    <section class="grid">
      <figure class="tile paper"><span class="label">paper</span><img src="${src}" alt=""></figure>
      <figure class="tile dark"><span class="label">dark</span><img src="${src}" alt=""></figure>
      <figure class="tile lime"><span class="label">lime</span><img src="${src}" alt=""></figure>
      <figure class="tile checker"><span class="label">alpha</span><img src="${src}" alt=""></figure>
    </section>
  </main></body></html>`;
}

async function renderVisualPreviewBoard(api, slug, filePath, asset, suffix, kind) {
  const chromiumPath = findChromiumExecutable();
  if (!chromiumPath) throw new Error('Chromium executable not found for visual preview rendering');
  const outPath = path.join(ingestionDir(api, slug), `${safeFileName(asset.id || asset.name, 'asset')}-${suffix}-${Date.now()}.png`);
  const html = visualPreviewHtml(filePath, asset, { kind });
  const { chromium } = require('playwright-core');
  const browser = await chromium.launch({
    headless: true,
    executablePath: chromiumPath,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 1000 }, deviceScaleFactor: 1 });
    await page.setContent(html, { waitUntil: 'load', timeout: 20000 });
    await page.waitForFunction(
      () => Array.from(document.images).every(img => img.complete && img.naturalWidth > 0),
      null,
      { timeout: 10000 },
    ).catch(() => {});
    await page.screenshot({ path: outPath, fullPage: false, type: 'png' });
    return outPath;
  } finally {
    await browser.close().catch(() => {});
  }
}

function renderSvgPreview(api, slug, filePath, asset) {
  return renderVisualPreviewBoard(api, slug, filePath, asset, 'svg-preview', 'SVG');
}

function renderRasterPreview(api, slug, filePath, asset) {
  return renderVisualPreviewBoard(api, slug, filePath, asset, 'image-preview', 'transparent raster');
}

function renderVideoContactSheet(api, slug, filePath, asset) {
  const outPath = path.join(ingestionDir(api, slug), `${safeFileName(asset.id || asset.name, 'asset')}-frames-${Date.now()}.png`);
  childProcess.execFileSync('ffmpeg', [
    '-hide_banner',
    '-loglevel', 'error',
    '-y',
    '-i', filePath,
    '-vf', 'fps=1/2,scale=360:-1:force_original_aspect_ratio=decrease,tile=3x2',
    '-frames:v', '1',
    outPath,
  ], { timeout: 45000 });
  return outPath;
}

function renderDocumentPreview(api, slug, filePath, asset) {
  const outPath = path.join(ingestionDir(api, slug), `${safeFileName(asset.id || asset.name, 'asset')}-page-${Date.now()}.png`);
  const input = `${filePath}[0]`;
  childProcess.execFileSync('convert', [input, '-thumbnail', '1400x1000>', '-background', 'white', '-alpha', 'remove', outPath], { timeout: 45000 });
  return outPath;
}

async function renderSavedPagePreview(api, slug, filePath, asset) {
  const chromiumPath = findChromiumExecutable();
  if (!chromiumPath) throw new Error('Chromium executable not found for saved page rendering');
  const outPath = path.join(ingestionDir(api, slug), `${safeFileName(asset.id || asset.name, 'asset')}-saved-page-${Date.now()}.png`);
  const renderPath = savedPageRenderSourcePath(api, slug, filePath, asset);
  const { chromium } = require('playwright-core');
  const browser = await chromium.launch({
    headless: true,
    executablePath: chromiumPath,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--allow-file-access-from-files'],
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 1 });
    await page.route('**/*', route => {
      const url = route.request().url();
      if (/^https?:/i.test(url)) return route.abort().catch(() => {});
      return route.continue().catch(() => {});
    }).catch(() => {});
    const url = pathToFileURL(renderPath).href;
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 15000 })
      .catch(() => page.goto(url, { waitUntil: 'load', timeout: 10000 }));
    await page.waitForLoadState('domcontentloaded', { timeout: 10000 }).catch(() => {});
    await page.waitForTimeout(750).catch(() => {});
    await page.screenshot({ path: outPath, fullPage: false, type: 'png' });
    return outPath;
  } finally {
    await closePlaywrightBrowser(browser);
  }
}

function rewriteSavedPageHtmlLocalRefs(api, slug, html = '', filePath = '') {
  return String(html || '')
    .replace(/<script\b[\s\S]*?<\/script\s*>/gi, '')
    .replace(
    /\b(src|href|poster)\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/gi,
    (match, attr, rawValue, doubleValue, singleValue, bareValue) => {
      const value = doubleValue || singleValue || bareValue || '';
      const resolved = resolveProjectLocalRef(api, slug, filePath, value);
      if (!resolved?.exists) return match;
      const quote = String(rawValue || '').startsWith("'") ? "'" : '"';
      return `${attr}=${quote}${pathToFileURL(resolved.fullPath).href}${quote}`;
    },
  );
}

function savedPageRenderSourcePath(api, slug, filePath, asset) {
  const html = rewriteSavedPageHtmlLocalRefs(api, slug, htmlForSavedPageAnalysis(filePath, asset?.mimeType || mimeTypeForFile(filePath)), filePath);
  if (!html.trim()) throw new Error('Saved page did not contain renderable HTML');
  const renderDir = filePath ? path.dirname(filePath) : ingestionDir(api, slug);
  const renderPath = path.join(renderDir, `${safeFileName(asset.id || asset.name, 'asset')}-saved-page-render-${Date.now()}.html`);
  fs.writeFileSync(renderPath, html);
  return renderPath;
}

function publicUrlForProjectFile(api, slug, filePath = '') {
  if (!filePath) return '';
  const root = projectDir(api, slug);
  if (!isInsidePath(root, filePath)) return '';
  const rel = path.relative(root, filePath).split(path.sep).join('/');
  return `/files/design/projects/${encodeURIComponent(slug)}/${encodeUrlPath(rel)}`;
}

function rewriteSavedPageSnapshotUrls(api, slug, value = '') {
  return String(value || '').replace(/file:\/\/\/[^\s"'()<>]+/g, (match) => {
    try {
      const filePath = fileURLToPath(match);
      return publicUrlForProjectFile(api, slug, filePath) || '';
    } catch {
      return '';
    }
  });
}

function savedPageImportViewport(input = {}) {
  const width = boundedInt(input.viewportWidth || input.width || input.designWidth, 320, 4096) || 1440;
  const height = boundedInt(input.viewportHeight || input.height || input.designHeight, 240, 4096) || 1000;
  return { width, height };
}

function normalizedSavedPageRenderViewport(viewport, input = {}) {
  const normalizeScale = input.normalizeScale !== false;
  const targetWidth = normalizeScale ? (boundedInt(input.targetWidth || input.canvasWidth || input.importWidth, 320, 4096) || 1440) : null;
  const targetHeight = normalizeScale ? boundedInt(input.targetHeight || input.canvasHeight || input.importHeight, 240, 4096) : null;
  const requestedViewport = { ...viewport };
  if (!normalizeScale) return { viewport, requestedViewport, targetWidth, targetHeight, renderViewportScale: 1, normalizeScale };
  const candidates = [];
  if (targetWidth && viewport.width > targetWidth) candidates.push(targetWidth / viewport.width);
  if (targetHeight && viewport.height > targetHeight) candidates.push(targetHeight / viewport.height);
  if (!candidates.length) return { viewport, requestedViewport, targetWidth, targetHeight, renderViewportScale: 1, normalizeScale };
  const renderViewportScale = Math.max(0.05, Math.min(1, ...candidates));
  return {
    viewport: {
      width: Math.max(320, Math.round(viewport.width * renderViewportScale)),
      height: Math.max(240, Math.round(viewport.height * renderViewportScale)),
    },
    requestedViewport,
    targetWidth,
    targetHeight,
    renderViewportScale: Number(renderViewportScale.toFixed(6)),
    normalizeScale,
  };
}

async function snapshotSavedPageForGrapes(api, slug, filePath, asset, input = {}) {
  const chromiumPath = findChromiumExecutable();
  if (!chromiumPath) throw new Error('Chromium executable not found for saved page import');
  const requestedViewport = savedPageImportViewport(input);
  const viewportPlan = normalizedSavedPageRenderViewport(requestedViewport, input);
  const viewport = viewportPlan.viewport;
  const maxElements = boundedInt(input.maxElements, 100, 1800) || 900;
  const fullPage = input.fullPage === true;
  const includeDormantSurfaces = input.includeDormantSurfaces === true || fullPage;
  const { normalizeScale, targetWidth, targetHeight, renderViewportScale } = viewportPlan;
  const renderPath = savedPageRenderSourcePath(api, slug, filePath, asset);
  const screenshotPath = path.join(ingestionDir(api, slug), `${safeFileName(asset.id || asset.name, 'asset')}-saved-page-import-${Date.now()}.png`);
  const { chromium } = require('playwright-core');
  const browser = await chromium.launch({
    headless: true,
    executablePath: chromiumPath,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--allow-file-access-from-files'],
  });
  try {
    const page = await browser.newPage({ viewport, deviceScaleFactor: 1 });
    await page.route('**/*', route => {
      const url = route.request().url();
      if (/^https?:/i.test(url)) return route.abort().catch(() => {});
      return route.continue().catch(() => {});
    }).catch(() => {});
    const url = pathToFileURL(renderPath).href;
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 15000 })
      .catch(() => page.goto(url, { waitUntil: 'load', timeout: 10000 }));
    await page.waitForLoadState('domcontentloaded', { timeout: 10000 }).catch(() => {});
    await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
    await page.waitForTimeout(750).catch(() => {});
    await page.screenshot({ path: screenshotPath, fullPage, type: 'png' }).catch(() => {});
    const snapshot = await page.evaluate(({ maxElements, fullPage, includeDormantSurfaces, viewportWidth, viewportHeight, targetWidth, targetHeight, normalizeScale, assetId, assetName }) => {
      const esc = (value) => String(value ?? '').replace(/[&<>"']/g, ch => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
      }[ch]));
      const ident = (value) => {
        const raw = String(value || '').trim();
        if (!raw) return '';
        try {
          if (window.CSS?.escape) return window.CSS.escape(raw);
        } catch {}
        return raw.replace(/[^a-zA-Z0-9_-]/g, '\\$&');
      };
      const px = value => `${Math.max(-20000, Math.min(20000, Number(value) || 0)).toFixed(2).replace(/\.00$/, '')}px`;
      const cleanText = value => String(value || '').replace(/\s+/g, ' ').trim();
      const isTransparent = value => !value || value === 'transparent' || /^rgba\(\s*0\s*,\s*0\s*,\s*0\s*,\s*0\s*\)$/i.test(value);
      const rootSource = document.body || document.documentElement;
      const htmlStyle = getComputedStyle(document.documentElement);
      const bodyStyle = getComputedStyle(document.body || document.documentElement);
      const extentElements = Array.from(rootSource.querySelectorAll('*')).slice(0, Math.max(2000, maxElements * 4));
      let contentRight = 0;
      let contentBottom = 0;
      for (const el of extentElements) {
        try {
          const cs = getComputedStyle(el);
          if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) continue;
          const rect = el.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) continue;
          contentRight = Math.max(contentRight, rect.left + window.scrollX + rect.width);
          contentBottom = Math.max(contentBottom, rect.top + window.scrollY + rect.height);
        } catch {}
      }
      const docWidth = Math.max(
        viewportWidth,
        document.documentElement?.scrollWidth || 0,
        document.body?.scrollWidth || 0,
        Math.ceil(contentRight),
      );
      const docHeight = Math.max(
        viewportHeight,
        document.documentElement?.scrollHeight || 0,
        document.body?.scrollHeight || 0,
        Math.ceil(contentBottom),
      );
      const sourceBoardWidth = fullPage ? docWidth : viewportWidth;
      let sourceBoardHeight = fullPage ? docHeight : viewportHeight;
      const scaleCandidates = [];
      if (normalizeScale !== false) {
        const desiredWidth = Number(targetWidth) || 0;
        const desiredHeight = Number(targetHeight) || 0;
        if (desiredWidth > 0 && sourceBoardWidth > desiredWidth) scaleCandidates.push(desiredWidth / sourceBoardWidth);
        if (desiredHeight > 0 && sourceBoardHeight > desiredHeight) scaleCandidates.push(desiredHeight / sourceBoardHeight);
      }
      const normalizedScale = scaleCandidates.length ? Math.max(0.05, Math.min(1, ...scaleCandidates)) : 1;
      const scaledBoardWidth = () => Math.max(1, Math.round(sourceBoardWidth * normalizedScale));
      const scaledBoardHeight = () => Math.max(1, Math.round(sourceBoardHeight * normalizedScale));
      let boardWidth = scaledBoardWidth();
      let boardHeight = scaledBoardHeight();
      const bodyBg = !isTransparent(bodyStyle.backgroundColor) || bodyStyle.backgroundImage !== 'none' ? bodyStyle : htmlStyle;
      const rootBackground = [
        `background-color:${bodyBg.backgroundColor || '#fff'}`,
        bodyBg.backgroundImage && bodyBg.backgroundImage !== 'none' ? `background-image:${bodyBg.backgroundImage}` : '',
        bodyBg.backgroundSize && bodyBg.backgroundSize !== 'auto' ? `background-size:${bodyBg.backgroundSize}` : '',
        bodyBg.backgroundPosition && bodyBg.backgroundPosition !== '0% 0%' ? `background-position:${bodyBg.backgroundPosition}` : '',
        bodyBg.backgroundRepeat && bodyBg.backgroundRepeat !== 'repeat' ? `background-repeat:${bodyBg.backgroundRepeat}` : '',
      ].filter(Boolean).join(';');
      const pathFor = (el) => {
        const parts = [];
        let cur = el;
        while (cur && cur.nodeType === 1 && cur !== document.documentElement) {
          const tag = cur.tagName.toLowerCase();
          if (cur.id) {
            parts.unshift(`#${ident(cur.id)}`);
            break;
          }
          const parent = cur.parentElement;
          const same = parent ? Array.from(parent.children).filter(child => child.tagName === cur.tagName) : [];
          const index = same.length > 1 ? `:nth-of-type(${same.indexOf(cur) + 1})` : '';
          parts.unshift(`${tag}${index}`);
          cur = parent;
        }
        return parts.join(' > ');
      };
      const selectorFor = (el) => {
        if (el.id) return `#${ident(el.id)}`;
        const classes = Array.from(el.classList || []).map(ident).filter(Boolean).slice(0, 4);
        if (classes.length) return `${el.tagName.toLowerCase()}.${classes.join('.')}`;
        return pathFor(el) || el.tagName.toLowerCase();
      };
      const rectFor = (el) => {
        const rect = el.getBoundingClientRect();
        const left = fullPage ? rect.left + window.scrollX : rect.left;
        const top = fullPage ? rect.top + window.scrollY : rect.top;
        return { left, top, width: rect.width, height: rect.height, right: left + rect.width, bottom: top + rect.height };
      };
      const inFrame = (rect) => rect.width > 0.5 && rect.height > 0.5 &&
        rect.right > 0 && rect.bottom > 0 && rect.left < sourceBoardWidth && rect.top < sourceBoardHeight;
      const styleAttr = (pairs) => esc(pairs.filter(Boolean).join(';'));
      const attrsFor = (el, suffix = '') => {
        const selector = selectorFor(el);
        const classes = Array.from(el.classList || []).filter(Boolean).slice(0, 10).join(' ');
        const id = el.id ? ` id="${esc(el.id)}"` : '';
        return `${id} data-source-selector="${esc(selector)}" data-source-path="${esc(pathFor(el))}" data-source-tag="${esc(el.tagName.toLowerCase())}" data-source-asset-id="${esc(assetId)}"${classes ? ` data-source-classes="${esc(classes)}"` : ''}${suffix}`;
      };
      const surfaceToken = (el) => [
        el.id || '',
        el.getAttribute('role') || '',
        el.getAttribute('aria-label') || '',
        Array.from(el.classList || []).join(' '),
      ].join(' ');
      const isStructuralSurface = (el) => {
        if (!el || !el.tagName || ['HTML', 'BODY'].includes(el.tagName)) return false;
        const token = surfaceToken(el);
        if (!token) return false;
        if (!/(app|artboard|asset|brief|canvas|chat|code|command|dock|drawer|editor|file|graph|inspector|layer|log|modal|pane|panel|picker|preview|project|setting|sheet|sidebar|surface|toolbar|upload|viewer|window)/i.test(token)) return false;
        return !!(el.id || el.getAttribute('role') || el.getAttribute('aria-label') || el.children.length >= 2 || cleanText(el.textContent).length >= 12);
      };
      const hiddenByStyle = (cs) => cs.display === 'none' || cs.visibility === 'hidden' || cs.contentVisibility === 'hidden' || Number(cs.opacity) === 0;
      const commonStyle = (rect, cs) => {
        const out = [
          'position:absolute',
          `left:${px(rect.left)}`,
          `top:${px(rect.top)}`,
          `width:${px(rect.width)}`,
          `height:${px(rect.height)}`,
          'box-sizing:border-box',
          'margin:0',
        ];
        if (cs.zIndex && cs.zIndex !== 'auto') out.push(`z-index:${cs.zIndex}`);
        if (cs.opacity && cs.opacity !== '1') out.push(`opacity:${cs.opacity}`);
        return out;
      };
      const boxStyle = (el, rect, cs) => {
        const out = commonStyle(rect, cs);
        out.push('overflow:hidden');
        if (!isTransparent(cs.backgroundColor)) out.push(`background-color:${cs.backgroundColor}`);
        if (cs.backgroundImage && cs.backgroundImage !== 'none') out.push(`background-image:${cs.backgroundImage}`);
        if (cs.backgroundSize && cs.backgroundSize !== 'auto') out.push(`background-size:${cs.backgroundSize}`);
        if (cs.backgroundPosition && cs.backgroundPosition !== '0% 0%') out.push(`background-position:${cs.backgroundPosition}`);
        if (cs.backgroundRepeat && cs.backgroundRepeat !== 'repeat') out.push(`background-repeat:${cs.backgroundRepeat}`);
        const border = ['Top', 'Right', 'Bottom', 'Left'].some(side => {
          const width = parseFloat(cs[`border${side}Width`]) || 0;
          const style = cs[`border${side}Style`];
          return width > 0 && style && style !== 'none';
        });
        if (border) {
          out.push(`border-top:${cs.borderTopWidth} ${cs.borderTopStyle} ${cs.borderTopColor}`);
          out.push(`border-right:${cs.borderRightWidth} ${cs.borderRightStyle} ${cs.borderRightColor}`);
          out.push(`border-bottom:${cs.borderBottomWidth} ${cs.borderBottomStyle} ${cs.borderBottomColor}`);
          out.push(`border-left:${cs.borderLeftWidth} ${cs.borderLeftStyle} ${cs.borderLeftColor}`);
        }
        if (cs.borderRadius && cs.borderRadius !== '0px') out.push(`border-radius:${cs.borderRadius}`);
        if (cs.boxShadow && cs.boxShadow !== 'none') out.push(`box-shadow:${cs.boxShadow}`);
        if (cs.filter && cs.filter !== 'none') out.push(`filter:${cs.filter}`);
        if (cs.backdropFilter && cs.backdropFilter !== 'none') out.push(`backdrop-filter:${cs.backdropFilter}`);
        return out;
      };
      const textStyle = (rect, cs) => [
        ...commonStyle(rect, cs),
        'overflow:hidden',
        'white-space:pre-wrap',
        `font-family:${cs.fontFamily}`,
        `font-size:${cs.fontSize}`,
        `font-weight:${cs.fontWeight}`,
        `font-style:${cs.fontStyle}`,
        `line-height:${cs.lineHeight}`,
        `letter-spacing:${cs.letterSpacing}`,
        `color:${cs.color}`,
        `text-align:${cs.textAlign}`,
        cs.textTransform && cs.textTransform !== 'none' ? `text-transform:${cs.textTransform}` : '',
        cs.textDecorationLine && cs.textDecorationLine !== 'none' ? `text-decoration:${cs.textDecorationLine}` : '',
      ].filter(Boolean);
      const textEntries = (el, cs) => {
        const out = [];
        if (/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) {
          const value = cleanText(el.value || el.getAttribute('value') || el.getAttribute('placeholder') || '');
          if (value) {
            const rect = rectFor(el);
            out.push({ text: value, rect: { ...rect, left: rect.left + (parseFloat(cs.paddingLeft) || 0), top: rect.top + (parseFloat(cs.paddingTop) || 0) } });
          }
          return out;
        }
        for (const node of Array.from(el.childNodes || [])) {
          if (node.nodeType !== Node.TEXT_NODE) continue;
          const text = cleanText(node.nodeValue);
          if (!text) continue;
          const range = document.createRange();
          try {
            range.selectNodeContents(node);
            const rect = range.getBoundingClientRect();
            const itemRect = {
              left: fullPage ? rect.left + window.scrollX : rect.left,
              top: fullPage ? rect.top + window.scrollY : rect.top,
              width: Math.max(rect.width, 2),
              height: Math.max(rect.height, parseFloat(cs.fontSize) || 12),
              right: (fullPage ? rect.left + window.scrollX : rect.left) + Math.max(rect.width, 2),
              bottom: (fullPage ? rect.top + window.scrollY : rect.top) + Math.max(rect.height, parseFloat(cs.fontSize) || 12),
            };
            if (inFrame(itemRect)) out.push({ text, rect: itemRect });
          } catch {}
          try { range.detach?.(); } catch {}
        }
        return out;
      };
      const hasBoxPaint = (cs) => {
        if (!isTransparent(cs.backgroundColor)) return true;
        if (cs.backgroundImage && cs.backgroundImage !== 'none') return true;
        if (cs.boxShadow && cs.boxShadow !== 'none') return true;
        return ['Top', 'Right', 'Bottom', 'Left'].some(side => {
          const width = parseFloat(cs[`border${side}Width`]) || 0;
          const style = cs[`border${side}Style`];
          return width > 0 && style && style !== 'none';
        });
      };
      const sanitizeSvg = (el) => {
        const clone = el.cloneNode(true);
        clone.querySelectorAll('script,noscript,style,link').forEach(node => node.remove());
        clone.querySelectorAll('*').forEach(node => {
          for (const attr of Array.from(node.attributes || [])) {
            const name = attr.name.toLowerCase();
            const value = String(attr.value || '');
            if (name.startsWith('on') || /^javascript:/i.test(value)) node.removeAttribute(attr.name);
          }
          if (node instanceof SVGImageElement) {
            try {
              const href = node.href?.baseVal || node.getAttribute('href') || node.getAttribute('xlink:href') || '';
              if (href) node.setAttribute('href', new URL(href, document.baseURI).href);
            } catch {}
          }
        });
        clone.setAttribute('width', '100%');
        clone.setAttribute('height', '100%');
        clone.setAttribute('preserveAspectRatio', clone.getAttribute('preserveAspectRatio') || 'xMidYMid meet');
        clone.setAttribute('style', 'display:block;width:100%;height:100%;');
        return clone.outerHTML;
      };
      const items = [];
      const elements = Array.from(rootSource.querySelectorAll('*'));
      const importedSurfaceIds = new Set();
      let truncated = false;
      for (const el of elements) {
        if (items.length >= maxElements) {
          truncated = true;
          break;
        }
        if (['SCRIPT', 'STYLE', 'LINK', 'NOSCRIPT', 'TEMPLATE', 'META', 'TITLE'].includes(el.tagName)) continue;
        const cs = getComputedStyle(el);
        if (hiddenByStyle(cs)) continue;
        const rect = rectFor(el);
        if (!inFrame(rect)) continue;
        const tag = el.tagName;
        const media = ['IMG', 'SVG', 'CANVAS', 'VIDEO'].includes(tag);
        const interactive = ['BUTTON', 'INPUT', 'TEXTAREA', 'SELECT'].includes(tag);
        const painted = hasBoxPaint(cs) || media || interactive;
        const preserveStructural = !painted && isStructuralSurface(el);
        if (painted || preserveStructural) {
          if (el.id) importedSurfaceIds.add(el.id);
          if (tag === 'IMG') {
            const src = el.currentSrc || el.src || el.getAttribute('src') || '';
            items.push(`<img${attrsFor(el, ` alt="${esc(el.getAttribute('alt') || '')}"`)} src="${esc(src)}" style="${styleAttr([...boxStyle(el, rect, cs), `object-fit:${cs.objectFit || 'contain'}`, 'display:block'])}">`);
          } else if (tag === 'SVG') {
            items.push(`<div${attrsFor(el)} style="${styleAttr(boxStyle(el, rect, cs))}">${sanitizeSvg(el)}</div>`);
          } else if (preserveStructural) {
            items.push(`<div${attrsFor(el, ' data-spore-preserved-structural-surface="true"')} style="${styleAttr([...commonStyle(rect, cs), 'overflow:hidden', 'background-color:rgba(0,0,0,0.001)'])}"></div>`);
          } else {
            items.push(`<div${attrsFor(el)} style="${styleAttr(boxStyle(el, rect, cs))}"></div>`);
          }
        }
        for (const entry of textEntries(el, cs)) {
          if (items.length >= maxElements) {
            truncated = true;
            break;
          }
          items.push(`<div data-source-selector="${esc(selectorFor(el))}" data-source-path="${esc(pathFor(el))}" data-source-tag="text" data-source-asset-id="${esc(assetId)}" style="${styleAttr(textStyle(entry.rect, cs))}">${esc(entry.text)}</div>`);
        }
      }
      const hiddenSurfaceAncestors = (el) => {
        let cur = el.parentElement;
        while (cur && cur !== rootSource && cur !== document.documentElement) {
          if (isStructuralSurface(cur)) {
            const cs = getComputedStyle(cur);
            if (hiddenByStyle(cs)) return true;
          }
          cur = cur.parentElement;
        }
        return false;
      };
      const dormantSurfaceScore = (el) => {
        const token = surfaceToken(el);
        const textLength = cleanText(el.textContent).length;
        const childCount = el.children?.length || 0;
        let score = childCount * 8 + Math.min(80, textLength / 4);
        if (/(settings|code|viewer|pane|panel|modal|dialog|drawer|sidebar|window|editor|inspector)/i.test(token)) score += 120;
        if (/(chat|dock|canvas|graph|files?|logs?)/i.test(token)) score += 35;
        if (/^(BUTTON|INPUT|TEXTAREA|SELECT)$/i.test(el.tagName)) score -= 120;
        if (/(button|btn|clear|close|collapse|handle|input|tab|toggle)$/i.test(token)) score -= 70;
        if (childCount < 2 && textLength < 24) score -= 80;
        return score;
      };
      const dormantSurfaces = includeDormantSurfaces ? elements
        .filter(el => isStructuralSurface(el) && el.id && !importedSurfaceIds.has(el.id))
        .filter(el => {
          const cs = getComputedStyle(el);
          return hiddenByStyle(cs) && !hiddenSurfaceAncestors(el);
        })
        .map(el => ({ el, score: dormantSurfaceScore(el) }))
        .filter(item => item.score > 0)
        .sort((a, b) => b.score - a.score)
        .map(item => item.el)
        .slice(0, 12) : [];
      if (dormantSurfaces.length) {
        const appendixWidth = Math.max(320, Math.min(860, sourceBoardWidth - 48));
        let appendixTop = sourceBoardHeight + 24;
        items.push(`<div data-spore-surface-appendix="true" style="${styleAttr([
          'position:absolute',
          'left:24px',
          `top:${px(appendixTop)}`,
          `width:${px(appendixWidth)}`,
          'height:20px',
          'box-sizing:border-box',
          'margin:0',
          'font-family:system-ui,-apple-system,Segoe UI,sans-serif',
          'font-size:11px',
          'line-height:20px',
          'letter-spacing:0.08em',
          'text-transform:uppercase',
          'color:rgba(236,231,213,0.62)',
        ])}">Dormant source surfaces preserved for editing</div>`);
        appendixTop += 28;
        for (const el of dormantSurfaces) {
          const cs = getComputedStyle(el);
          const title = cleanText(el.getAttribute('aria-label') || el.id || selectorFor(el));
          const text = cleanText(el.textContent).slice(0, 180);
          const rect = {
            left: 24,
            top: appendixTop,
            width: appendixWidth,
            height: 92,
            right: 24 + appendixWidth,
            bottom: appendixTop + 92,
          };
          const surfaceStyles = [
            ...commonStyle(rect, cs),
            'overflow:hidden',
            !isTransparent(cs.backgroundColor) ? `background-color:${cs.backgroundColor}` : 'background-color:rgba(26,29,23,0.92)',
            'border:1px solid rgba(236,231,213,0.16)',
            cs.borderRadius && cs.borderRadius !== '0px' ? `border-radius:${cs.borderRadius}` : 'border-radius:14px',
            cs.boxShadow && cs.boxShadow !== 'none' ? `box-shadow:${cs.boxShadow}` : '',
            'padding:14px 16px',
            'color:rgb(236,231,213)',
            'font-family:system-ui,-apple-system,Segoe UI,sans-serif',
          ].filter(Boolean);
          items.push(`<div${attrsFor(el, ' data-spore-preserved-dormant-surface="true"')} style="${styleAttr(surfaceStyles)}"><strong style="display:block;font-size:13px;line-height:18px;margin:0 0 8px 0">${esc(title)}</strong><span style="display:block;font-size:12px;line-height:16px;color:rgba(236,231,213,0.68)">${esc(text || 'Hidden surface from the saved page DOM.')}</span></div>`);
          appendixTop += 108;
        }
        sourceBoardHeight = Math.max(sourceBoardHeight, appendixTop + 16);
        boardHeight = scaledBoardHeight();
      }
      const rootAttrs = [
        'data-spore-saved-page-import="true"',
        `data-source-asset-id="${esc(assetId)}"`,
        `data-source-name="${esc(assetName)}"`,
        `data-source-url="${esc(location.href)}"`,
        `data-source-width="${Math.round(sourceBoardWidth)}"`,
        `data-source-height="${Math.round(sourceBoardHeight)}"`,
        `data-normalized-scale="${Number(normalizedScale.toFixed(6))}"`,
      ].join(' ');
      const rootStyle = [
        'position:relative',
        `width:${px(boardWidth)}`,
        `height:${px(boardHeight)}`,
        `min-height:${px(boardHeight)}`,
        'overflow:hidden',
        'box-sizing:border-box',
        rootBackground,
      ].filter(Boolean).join(';');
      const contentHtml = normalizedScale < 0.999
        ? `<div data-spore-import-scale-wrapper="true" style="${styleAttr([
          'position:absolute',
          'left:0',
          'top:0',
          `width:${px(sourceBoardWidth)}`,
          `height:${px(sourceBoardHeight)}`,
          `transform:scale(${Number(normalizedScale.toFixed(6))})`,
          'transform-origin:top left',
        ])}">\n${items.join('\n')}\n</div>`
        : items.join('\n');
      return {
        html: `<section id="imported-page-root" ${rootAttrs} style="${esc(rootStyle)}">\n${contentHtml}\n</section>`,
        width: Math.round(boardWidth),
        height: Math.round(boardHeight),
        sourceWidth: Math.round(sourceBoardWidth),
        sourceHeight: Math.round(sourceBoardHeight),
        normalizedScale: Number(normalizedScale.toFixed(6)),
        elementCount: items.length,
        truncated,
        title: document.title || assetName || 'Imported saved page',
        sourceUrl: location.href,
      };
    }, {
      maxElements,
      fullPage,
      includeDormantSurfaces,
      viewportWidth: viewport.width,
      viewportHeight: viewport.height,
      targetWidth,
      targetHeight,
      normalizeScale,
      assetId: asset?.id || '',
      assetName: asset?.name || path.basename(filePath || ''),
    });
    return {
      ...snapshot,
      html: rewriteSavedPageSnapshotUrls(api, slug, snapshot.html),
      screenshotPath: fs.existsSync(screenshotPath) ? screenshotPath : '',
      screenshotUrl: fs.existsSync(screenshotPath) ? publicUrlForProjectFile(api, slug, screenshotPath) : '',
      renderPath,
      viewport,
      requestedViewport: viewportPlan.requestedViewport,
      renderViewportScale,
      fullPage,
      maxElements,
      targetWidth,
      targetHeight,
      normalizeScale,
    };
  } finally {
    await closePlaywrightBrowser(browser);
  }
}

async function importSavedPageToBoard(api, slug, input = {}, ctx = {}) {
  const hasExplicitAssetRef = [
    input.assetId,
    input.path,
    input.file,
    input.filePath,
    input.fileName,
    input.filename,
    input.name,
    input.requestedPath,
  ].some(value => String(value || '').trim());
  const resolved = resolveDesignAsset(api, slug, input, { latest: hasExplicitAssetRef && input.latest !== false });
  let { asset, filePath } = resolved;
  if (!hasExplicitAssetRef && !assetLooksLikeSavedPage(asset, filePath)) {
    const savedPages = projectSavedPageReferenceAssets(api, slug)
      .slice()
      .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    if (savedPages.length) {
      const savedAsset = savedPages[0];
      asset = savedAsset;
      filePath = assetAnalyzerPath(api, slug, savedAsset);
    }
  }
  if (!asset || !filePath || !fs.existsSync(filePath)) throw new Error('Saved-page asset not found');
  if (!assetLooksLikeSavedPage(asset, filePath)) throw new Error('import_saved_page_to_board requires an uploaded HTML/MHTML/WebArchive saved-page asset');
  const snapshot = await snapshotSavedPageForGrapes(api, slug, filePath, asset, input);
  const title = String(input.title || input.canvasTitle || snapshot.title || asset.name || 'Imported saved page').trim().slice(0, 160) || 'Imported saved page';
  const artboardId = normalizeArtboardId(input.artboardId || input.slotId || 'A1', 0, { slotPrefix: 'A' });
  const artboard = {
    id: artboardId,
    title: String(input.artboardTitle || input.slotTitle || 'Imported page').trim().slice(0, 120) || 'Imported page',
    summary: `Editable static import of ${asset.name || 'saved page'} at ${snapshot.width}x${snapshot.height}${snapshot.sourceWidth ? ` scaled from ${snapshot.sourceWidth}x${snapshot.sourceHeight}` : ''}.`,
    width: snapshot.width,
    height: snapshot.height,
    aspectRatio: `${snapshot.width} / ${snapshot.height}`,
    fit: 'contain',
    mode: 'absolute',
    objects: [{
      id: `${artboardId}-saved-page-import`,
      type: 'html',
      label: 'Imported saved page',
      html: snapshot.html,
      style: { left: 0, top: 0, width: snapshot.width, height: snapshot.height },
      attributes: {
        'data-source-asset-id': asset.id,
        'data-spore-import-kind': 'saved_page',
      },
    }],
  };
  const saved = saveArtifact(api, slug, {
    title,
    canvasTitle: title,
    summary: String(input.summary || `Imported ${asset.name || 'saved page'} as an editable GrapesJS board.`).trim(),
    artifactType: 'board',
    layoutMode: 'single',
    artboardWidth: snapshot.width,
    artboardHeight: snapshot.height,
    artboards: [artboard],
    sourceAssetIds: [],
    metadata: {
      importKind: 'saved_page',
      importedSavedPageAssetId: asset.id,
      referenceAssetIds: [asset.id],
      sourcePageName: asset.name || '',
      sourcePagePath: asset.path || '',
      sourcePagePublicUrl: assetPublicUrl(slug, asset),
      sourcePageScreenshotUrl: snapshot.screenshotUrl || '',
      importedElementCount: snapshot.elementCount,
      importedElementLimit: snapshot.maxElements,
      importedElementTruncated: snapshot.truncated,
      importedViewport: snapshot.viewport,
      importedRequestedViewport: snapshot.requestedViewport || snapshot.viewport,
      importedRenderViewportScale: snapshot.renderViewportScale || 1,
      importedFullPage: snapshot.fullPage,
      importedDormantSurfaces: input.includeDormantSurfaces === true || snapshot.fullPage,
      importedSourceWidth: snapshot.sourceWidth || snapshot.width,
      importedSourceHeight: snapshot.sourceHeight || snapshot.height,
      importedNormalizedScale: snapshot.normalizedScale || 1,
      importedCanvasTargetWidth: snapshot.targetWidth || null,
      importedCanvasTargetHeight: snapshot.targetHeight || null,
      importedBy: ctx?.userId || ctx?.userName || 'designer',
    },
  }, { changeSummary: `Imported saved page ${asset.name || asset.id} into an editable GrapesJS board.` });
  return {
    ...slimArtifactToolResult(saved),
    import: {
      assetId: asset.id,
      assetName: asset.name || '',
      artboardId,
      width: snapshot.width,
      height: snapshot.height,
      sourceWidth: snapshot.sourceWidth || snapshot.width,
      sourceHeight: snapshot.sourceHeight || snapshot.height,
      requestedViewport: snapshot.requestedViewport || snapshot.viewport,
      renderViewportScale: snapshot.renderViewportScale || 1,
      normalizedScale: snapshot.normalizedScale || 1,
      elementCount: snapshot.elementCount,
      truncated: snapshot.truncated,
      screenshotUrl: snapshot.screenshotUrl || '',
      mode: 'deterministic_saved_page_import',
    },
    note: 'Saved page was imported deterministically into an editable GrapesJS board. Use inspect_design_board or full view to edit objects; use draft_design_board only for reinterpretations or new designs based on this board.',
  };
}

async function visualAnalysisPath(api, slug, asset, filePath, classification) {
  if (classification.proxy === 'original') {
    try {
      const buffer = fs.readFileSync(filePath);
      const inspection = inspectImageFile(filePath, buffer);
      if (inspection?.hasAlpha) {
        const rendered = await renderRasterPreview(api, slug, filePath, asset);
        return { path: rendered, generated: true, kind: 'raster_preview' };
      }
    } catch (e) {
      return { path: filePath, generated: false, warning: `Raster contrast preview failed; falling back to original asset: ${e.message}` };
    }
    return { path: filePath, generated: false };
  }
  try {
    if (classification.proxy === 'svg_preview') {
      const rendered = await renderSvgPreview(api, slug, filePath, asset);
      return { path: rendered, generated: true, kind: 'svg_preview' };
    }
    if (classification.proxy === 'contact_sheet') {
      const rendered = renderVideoContactSheet(api, slug, filePath, asset);
      return { path: rendered, generated: true, kind: 'contact_sheet' };
    }
    if (classification.proxy === 'document_preview') {
      const rendered = renderDocumentPreview(api, slug, filePath, asset);
      return { path: rendered, generated: true, kind: 'document_preview' };
    }
    if (classification.proxy === 'saved_page_preview') {
      const rendered = await renderSavedPagePreview(api, slug, filePath, asset);
      return { path: rendered, generated: true, kind: 'saved_page_preview' };
    }
  } catch (e) {
    if (classification.kind === 'svg' || classification.kind === 'animation') {
      return { path: filePath, generated: false, warning: `Preview rendering failed; falling back to original asset: ${e.message}` };
    }
    return { error: e.message };
  }
  return { path: filePath, generated: false };
}

function needsVisualIngestionRefresh(asset) {
  const ingestion = asset?.metadata?.ingestion || {};
  if (!ingestion.requiredVision) return false;
  if (ingestion.status !== 'visual_ready') return false;
  const classificationKind = ingestion.classification?.kind || asset?.kind || '';
  if ((classificationKind === 'saved_page' || asset?.kind === 'page') && !ingestion.pageBlueprint) return true;
  if (!ingestion.analysisPathGenerated) return false;
  return Number(ingestion.rendererVersion || 0) < DESIGN_INGESTION_RENDERER_VERSION;
}

function localVisualFallbackSummary(asset, classification, filePath, analysisTarget, message = '') {
  let inspection = null;
  let bytes = 0;
  let mimeType = asset?.mimeType || mimeTypeForFile(filePath);
  try {
    const stat = fs.statSync(filePath);
    bytes = stat.size || 0;
    const buffer = fs.readFileSync(filePath);
    inspection = inspectImageFile(filePath, buffer);
    mimeType = mimeType || mimeTypeForFile(filePath);
  } catch {
    // The caller already checked existence; keep fallback summary usable if inspection fails.
  }
  const lowerName = String(asset?.name || '').toLowerCase();
  const colors = (inspection?.dominantColors || inspection?.colorHints || []).map(c => c.hex || c).filter(Boolean).slice(0, 8);
  const likelyExactMark = /\b(logo|logotype|wordmark|symbol|mark|lockup|brand)\b/i.test(lowerName);
  const likelyPartnership = /partner|partnership|co-?brand|lockup/i.test(lowerName);
  const parts = [
    `Visual summary: ${asset?.name || 'uploaded asset'} is a ${classification?.kind || 'visual'} reference.`,
    'The image analysis model was called for ingestion but returned no usable text, so this summary is limited to local file facts and filename evidence.',
    message ? `Analyzer note: ${message}` : '',
    bytes ? `File size: ${bytes} bytes.` : '',
    mimeType ? `MIME type: ${mimeType}.` : '',
    inspection?.format ? `Format: ${inspection.format}.` : '',
    inspection?.width && inspection?.height ? `Dimensions: ${inspection.width} x ${inspection.height}.` : '',
    inspection?.viewBox ? `SVG viewBox: ${inspection.viewBox.join(' ')}.` : '',
    inspection?.hasAlpha ? 'Transparency/alpha is present; preview against a contrast background before judging visible color.' : '',
    colors.length ? `Local color hints: ${colors.join(', ')}.` : '',
    likelyExactMark ? 'Treat this as an exact brand/logo asset: use the uploaded asset URL directly instead of redrawing it.' : '',
    likelyPartnership ? 'Filename indicates partnership/co-branding guidance; preserve lockup alignment, spacing, and relative logo treatment when designing.' : '',
    analysisTarget?.path ? `Analyzer path checked: ${analysisTarget.path}.` : '',
  ];
  return parts.filter(Boolean).join(' ');
}

function visualIngestionPrompt(asset, classification, pageReference = null) {
  if (classification?.kind === 'saved_page') {
    return [
      'You are ingesting a rendered browser-saved page for a Spore Design project.',
      `Asset name: ${asset.name}`,
      'Create a reconstruction-grade UI blueprint, not a generic summary.',
      pageReference ? `Local HTML/CSS extraction: ${savedPageReferenceSummary(pageReference)}` : '',
      'Describe only visible facts from the rendered screenshot. If a detail is cropped, unreadable, missing, or uncertain, say so.',
      'Return structured sections:',
      '1. Viewport and background: apparent viewport/aspect, canvas/background treatment, grid/vignette/texture, light/dark mode.',
      '2. Layout map: major regions with approximate positions and sizes in percentages or pixel-like proportions.',
      '3. Panels/windows: each floating panel, modal, dock, toolbar, card, header, and sidebar with placement, radius, border, shadow, blur, padding, and z-order.',
      '4. Components and copy: visible labels, buttons, fields, tabs, chips, lists, empty states, metrics, thumbnails, and icons.',
      '5. Visual system: colors, typography, density, spacing, corner radii, borders, shadows, and contrast notes.',
      '6. Recreation instructions: what must be preserved for faithful recreation, and what must not be invented or simplified.',
      'This blueprint will be handed to code-generating design workers. Be specific enough that they can rebuild the UI as it appears rather than making a different dashboard.',
    ].filter(Boolean).join('\n');
  }
  return [
    'You are ingesting a visual reference for a Spore Design project.',
    `Asset name: ${asset.name}`,
    `Asset type: ${classification.kind}`,
    'Create a concise but complete design-planning summary. Focus on visible facts only.',
    'If the image is a contrast preview board, ignore the repeated preview labels/background panels and summarize the repeated foreground asset itself.',
    'If the image is a rendered saved web page, summarize the visible page design: layout, hierarchy, navigation, components, colors, typography, spacing, imagery, and what should be preserved or changed in a redesign.',
    'Use the paper/dark/lime/alpha views only to infer transparent, white, black, or low-contrast details that may vanish on one background.',
    'Include: what is visibly present, brand/logos/wordmarks, colors, typography, layout/composition, visual tone, UI states if any, motion/sequence if the image is a contact sheet, and exact-asset usage guidance.',
    'If this is a logo, wordmark, product image, or exact brand mark, say that it should be rendered from the uploaded asset URL rather than redrawn.',
    'Do not invent unavailable details. If text is unreadable, say so.',
  ].join('\n');
}

function updateAssetIngestion(api, slug, asset, ingestion, status) {
  const updated = mergeAssetMetadata(api, slug, asset, {
    ingestion: {
      ...(asset.metadata?.ingestion || {}),
      ...ingestion,
      status,
      updatedAt: nowIso(),
    },
  }, status);
  asset.metadata = updated.metadata;
  asset.analysisStatus = updated.analysisStatus;
  return updated;
}

function assetIngestionStatus(asset) {
  return String(asset?.metadata?.ingestion?.status || '').trim();
}

function tryIndexDesignCodeAsset(api, slug, asset, filePath = '', classification = {}, opts = {}) {
  if (!designCodeIndexableAsset(asset, filePath || assetAnalyzerPath(api, slug, asset))) return null;
  try {
    const result = indexDesignCodeAsset(api, slug, asset, opts);
    upsertDesignCodeIndexNode(api, slug);
    return result;
  } catch (e) {
    recordAssetAnalysis(api, slug, asset, {
      tool: 'index_design_code_assets',
      status: 'index_error',
      analysis: e.message || String(e),
      path: filePath || assetAnalyzerPath(api, slug, asset),
      metadata: { classification },
      aspectName: 'code_index',
    });
    return { ok: false, error: e.message || String(e) };
  }
}

function readDesignAsset(api, slug, assetId) {
  if (!assetId) return null;
  return withDesignDb(api, slug, readAssetsDb, { allowMissing: true })?.find(asset => asset.id === assetId) || null;
}

function ingestionAnalysisPublicUrl(api, slug, asset, analysisTarget) {
  if (analysisTarget?.generated && analysisTarget.path) {
    return `/files/design/projects/${encodeURIComponent(slug)}/${encodeUrlPath(path.relative(projectDir(api, slug), analysisTarget.path).split(path.sep).join('/'))}`;
  }
  return assetPublicUrl(slug, asset);
}

function recordVisualFallbackAsReady(api, slug, asset, input = {}) {
  const classification = input.classification || classifyDesignAsset(asset, input.filePath);
  const analysisTarget = input.analysisTarget || { path: input.filePath, generated: false };
  const vision = input.vision || designVisionReadiness(api);
  const message = input.message || 'Image analysis returned no usable visual summary.';
  const fallback = localVisualFallbackSummary(asset, classification, input.filePath, analysisTarget, message);
  const savedPageFallback = classification.kind === 'saved_page'
    ? truncateText(savedPageReferenceContextText(api, slug, asset, 6000) || fallback, MAX_SAVED_PAGE_BLUEPRINT_CHARS)
    : '';
  const recorded = recordAssetAnalysis(api, slug, asset, {
    tool: 'ingest_visual_summary',
    status: 'visual_ready',
    analysis: fallback,
    path: analysisTarget.path || input.filePath,
    metadata: {
      classification,
      analysisTarget,
      sourceTool: 'analyze_image',
      model: input.result?.model || vision.model || null,
      mediaType: input.result?.mediaType || null,
      tokensUsed: input.result?.tokens_used || null,
      warning: message,
      fallback: 'local_visual_facts',
    },
    aspectName: 'visual_summary',
  });
  updateAssetIngestion(api, slug, asset, {
    classification,
    requiredVision: true,
    summaryAnalysisId: recorded?.id || null,
    visualSummary: truncateText(savedPageFallback || fallback, classification.kind === 'saved_page' ? 6000 : 1600),
    ...(savedPageFallback ? {
      pageBlueprint: savedPageFallback,
      pageBlueprintAnalysisId: recorded?.id || null,
      pageReference: {
        ...(asset.metadata?.ingestion?.pageReference || {}),
        visualBlueprint: savedPageFallback,
        visualBlueprintAnalysisId: recorded?.id || null,
        visualBlueprintUpdatedAt: nowIso(),
      },
    } : {}),
    analysisPath: analysisTarget.path || input.filePath,
    analysisPublicUrl: ingestionAnalysisPublicUrl(api, slug, asset, analysisTarget),
    analysisPathGenerated: !!analysisTarget.generated,
    rendererVersion: analysisTarget.generated ? DESIGN_INGESTION_RENDERER_VERSION : null,
    model: input.result?.model || vision.model || null,
    tokensUsed: input.result?.tokens_used || null,
    warning: message,
    fallback: 'local_visual_facts',
  }, 'visual_ready');
  const patch = analysisDesignSystemPatch(asset, fallback);
  writeDesignSystem(api, slug, patch);
  return asset;
}

function prepareDesignAssetIngestion(api, slug, asset, opts = {}) {
  const filePath = assetAnalyzerPath(api, slug, asset);
  const classification = classifyDesignAsset(asset, filePath);
  const existingStatus = assetIngestionStatus(asset);
  const vision = designVisionReadiness(api);

  if (existingStatus && !opts.force && !needsVisualIngestionRefresh(asset)) {
    if (opts.indexCode !== false && !asset.metadata?.codeIndex && filePath && fs.existsSync(filePath)) {
      tryIndexDesignCodeAsset(api, slug, asset, filePath, classification);
    }
    if (existingStatus === 'visual_pending') {
      if (!vision.ready) {
        updateAssetIngestion(api, slug, asset, {
          classification,
          requiredVision: true,
          error: vision.reason,
        }, 'visual_blocked');
        recordAssetAnalysis(api, slug, asset, {
          tool: 'ingest_visual_summary',
          status: 'visual_blocked',
          analysis: vision.reason,
          path: filePath,
          metadata: { classification, vision },
          aspectName: 'visual_summary',
        });
        return { asset, filePath, classification, vision, final: true, status: 'visual_blocked' };
      }
      return { asset, filePath, classification, vision, pending: true, status: existingStatus };
    }
    return { asset, filePath, classification, vision, final: true, status: existingStatus };
  }

  if (!filePath || !fs.existsSync(filePath)) {
    updateAssetIngestion(api, slug, asset, { classification, requiredVision: classification.visualRequired, error: 'Asset file missing' }, 'visual_failed');
    recordAssetAnalysis(api, slug, asset, {
      tool: 'ingest_visual_summary',
      status: 'visual_failed',
      analysis: 'Asset file missing during ingestion.',
      path: filePath,
      metadata: { classification },
      aspectName: 'visual_summary',
    });
    return { asset, filePath, classification, vision, final: true, status: 'visual_failed' };
  }

  if (!classification.visualRequired) {
    const summary = localNonvisualSummary(asset, filePath, classification);
    updateAssetIngestion(api, slug, asset, {
      classification,
      requiredVision: false,
      visualSummaryRequired: false,
      summary,
      reason: classification.reason || '',
    }, 'nonvisual_ready');
    recordAssetAnalysis(api, slug, asset, {
      tool: 'ingest_nonvisual_summary',
      status: 'nonvisual_ready',
      analysis: summary || classification.reason || 'Nonvisual asset marked usable without image analysis.',
      path: filePath,
      metadata: { classification },
      aspectName: 'ingestion',
    });
    const patch = summary ? nonvisualDesignSystemPatch(asset, summary) : null;
    if (patch) writeDesignSystem(api, slug, patch);
    if (opts.indexCode !== false) tryIndexDesignCodeAsset(api, slug, asset, filePath, classification);
    return { asset, filePath, classification, vision, final: true, status: 'nonvisual_ready' };
  }

  if (!vision.ready) {
    if (opts.indexCode !== false) tryIndexDesignCodeAsset(api, slug, asset, filePath, classification);
    updateAssetIngestion(api, slug, asset, {
      classification,
      requiredVision: true,
      error: vision.reason,
    }, 'visual_blocked');
    recordAssetAnalysis(api, slug, asset, {
      tool: 'ingest_visual_summary',
      status: 'visual_blocked',
      analysis: vision.reason,
      path: filePath,
      metadata: { classification, vision },
      aspectName: 'visual_summary',
    });
    return { asset, filePath, classification, vision, final: true, status: 'visual_blocked' };
  }

  updateAssetIngestion(api, slug, asset, { classification, requiredVision: true }, 'visual_pending');
  return { asset, filePath, classification, vision, pending: true, status: 'visual_pending' };
}

async function ingestDesignAsset(api, slug, asset, opts = {}) {
  const prepared = prepareDesignAssetIngestion(api, slug, asset, opts);
  if (!prepared.pending) return prepared.asset;
  const { filePath, classification, vision } = prepared;
  let pageReference = null;
  if (classification.kind === 'saved_page') {
    const analysisTarget = {
      path: filePath,
      generated: false,
      kind: 'saved_page_source',
      warning: 'Saved-page preview rendering is deferred until import_saved_page_to_board so upload ingestion stays nonblocking.',
    };
    pageReference = recordSavedPageReference(api, slug, asset, filePath, classification, analysisTarget);
    if (opts.indexCode !== false) tryIndexDesignCodeAsset(api, slug, asset, filePath, classification);
    return recordVisualFallbackAsReady(api, slug, asset, {
      classification,
      filePath,
      analysisTarget,
      vision,
      message: 'Saved page extracted into a deterministic page reference; preview rendering and inline image VLM analysis are deferred so upload ingestion stays nonblocking.',
      result: {
        skipped: true,
        pageReference: compactPageReferenceForResult(pageReference, { blueprintMax: 1200 }),
      },
    });
  }
  const analysisTarget = await visualAnalysisPath(api, slug, asset, filePath, classification);
  if (analysisTarget.error) {
    return recordVisualFallbackAsReady(api, slug, asset, {
      classification,
      filePath,
      analysisTarget: { ...analysisTarget, path: filePath, generated: false },
      vision,
      message: `Preview rendering failed during ingestion: ${analysisTarget.error}`,
    });
  }

  const tools = api._appContext?.tools;
  let result;
  try {
    const timeoutMs = designIngestionVisionTimeoutMs(api);
    result = await promiseWithTimeout(Promise.resolve().then(() => tools.executeTool('analyze_image', {
      path: analysisTarget.path,
      prompt: visualIngestionPrompt(asset, classification, pageReference),
      maxTokens: 16000,
    }, {
      platform: 'web',
      memoryEnvelope: { mode: DESIGN_MODE, designProjectSlug: slug },
      designContext: { projectSlug: slug },
    })), timeoutMs, `Image analysis timed out after ${timeoutMs}ms during ingestion.`);
  } catch (e) {
    return recordVisualFallbackAsReady(api, slug, asset, {
      classification,
      filePath,
      analysisTarget,
      vision,
      message: `Image analysis failed during ingestion: ${e.message}`,
      result: { error: e.message },
    });
  }
  const analysis = extractAnalysisText(result);
  if (result?.error || !analysis) {
    const message = result?.error || 'Image analysis returned no visual summary.';
    return recordVisualFallbackAsReady(api, slug, asset, {
      classification,
      filePath,
      analysisTarget,
      vision,
      message,
      result,
    });
  }

  const recorded = recordAssetAnalysis(api, slug, asset, {
    tool: 'ingest_visual_summary',
    status: 'visual_ready',
    analysis,
    path: analysisTarget.path,
    metadata: {
      classification,
      analysisTarget,
      sourceTool: 'analyze_image',
      model: result.model || vision.model || null,
      mediaType: result.mediaType || null,
      tokensUsed: result.tokens_used || null,
      warning: analysisTarget.warning || null,
    },
    aspectName: 'visual_summary',
  });
  const pageBlueprint = classification.kind === 'saved_page'
    ? truncateText(analysis, MAX_SAVED_PAGE_BLUEPRINT_CHARS)
    : '';
  const updatedAsset = updateAssetIngestion(api, slug, asset, {
    classification,
    requiredVision: true,
    summaryAnalysisId: recorded?.id || null,
    visualSummary: truncateText(analysis, classification.kind === 'saved_page' ? 6000 : 1600),
    ...(pageBlueprint ? {
      pageBlueprint,
      pageBlueprintAnalysisId: recorded?.id || null,
      pageReference: {
        ...(asset.metadata?.ingestion?.pageReference || pageReference || {}),
        visualBlueprint: pageBlueprint,
        visualBlueprintAnalysisId: recorded?.id || null,
        visualBlueprintUpdatedAt: nowIso(),
      },
    } : {}),
    analysisPath: analysisTarget.path,
    analysisPublicUrl: ingestionAnalysisPublicUrl(api, slug, asset, analysisTarget),
    analysisPathGenerated: !!analysisTarget.generated,
    rendererVersion: analysisTarget.generated ? DESIGN_INGESTION_RENDERER_VERSION : null,
    model: result.model || vision.model || null,
    tokensUsed: result.tokens_used || null,
    warning: analysisTarget.warning || null,
  }, 'visual_ready');
  const patch = analysisDesignSystemPatch(asset, analysis);
  writeDesignSystem(api, slug, patch);
  if (classification.kind === 'saved_page') {
    const refWithBlueprint = updatedAsset.metadata?.ingestion?.pageReference;
    if (refWithBlueprint) {
      writeDesignSystem(api, slug, pageReferenceDesignSystemPatch(updatedAsset, refWithBlueprint));
      upsertSavedPageReferenceNode(api, slug, updatedAsset, refWithBlueprint);
      ensureSavedPageDerivedSvgAssets(api, slug, updatedAsset, filePath, refWithBlueprint);
    }
  }
  return updatedAsset;
}

function designIngestionConcurrency(api) {
  const pluginCfg = getConfig(api)?.plugins?.[PLUGIN_ID] || {};
  return Math.max(1, Math.min(8, Number(pluginCfg.ingestionConcurrency || DESIGN_INGESTION_CONCURRENCY) || DESIGN_INGESTION_CONCURRENCY));
}

async function ingestDesignAssets(api, slug, assets = [], opts = {}) {
  const concurrency = opts.concurrency || designIngestionConcurrency(api);
  return mapWithConcurrency(assets, concurrency, asset => ingestDesignAsset(api, slug, asset, opts));
}

function prepareDesignAssetsForIngestion(api, slug, assets = [], opts = {}) {
  return assets.map(asset => prepareDesignAssetIngestion(api, slug, asset, opts).asset);
}

function designIngestionQueueStats(slug = '') {
  const projectPending = DESIGN_INGESTION_QUEUE.pending.filter(task => !slug || task.slug === slug).length;
  const projectRunning = Array.from(DESIGN_INGESTION_QUEUE.queuedKeys).filter(key => !slug || key.startsWith(`${slug}:`)).length - projectPending;
  return {
    queued: projectPending,
    running: Math.max(0, projectRunning),
    active: DESIGN_INGESTION_QUEUE.running,
    concurrency: DESIGN_INGESTION_CONCURRENCY,
  };
}

function enqueueDesignAssetIngestion(api, slug, assets = [], opts = {}) {
  const pendingAssets = assets.filter(asset => assetIngestionStatus(asset) === 'visual_pending');
  const project = projectManifest(api, slug) || fallbackProjectManifest(api, slug);
  let queued = 0;
  for (const asset of pendingAssets) {
    const key = `${slug}:${asset.id}`;
    if (DESIGN_INGESTION_QUEUE.queuedKeys.has(key)) continue;
    DESIGN_INGESTION_QUEUE.queuedKeys.add(key);
    DESIGN_INGESTION_QUEUE.pending.push({
      key,
      api,
      slug,
      assetId: asset.id,
      batchId: opts.batchId || asset.metadata?.uploadBatchId || null,
    });
    queued += 1;
  }
  if (queued) {
    emitDesignEvent(slug, project, {
      op: 'design:asset_ingest_queued',
      type: 'asset_ingest_queued',
      detail: `${queued} visual asset${queued === 1 ? '' : 's'} queued for ingestion`,
      count: queued,
    });
    pumpDesignIngestionQueue();
  }
  return { ...designIngestionQueueStats(slug), queued };
}

function resumePendingDesignIngestion(api, slug) {
  const assets = withDesignDb(api, slug, readAssetsDb, { allowMissing: true }) || [];
  const prepared = assets.map(asset => {
    if (needsVisualIngestionRefresh(asset)) {
      return prepareDesignAssetIngestion(api, slug, asset, { force: true }).asset;
    }
    return asset;
  });
  const pending = prepared.filter(asset => assetIngestionStatus(asset) === 'visual_pending');
  if (!pending.length) return { queued: 0, ...designIngestionQueueStats(slug) };
  return enqueueDesignAssetIngestion(api, slug, pending);
}

function pumpDesignIngestionQueue() {
  const limit = DESIGN_INGESTION_CONCURRENCY;
  while (DESIGN_INGESTION_QUEUE.running < limit && DESIGN_INGESTION_QUEUE.pending.length) {
    const task = DESIGN_INGESTION_QUEUE.pending.shift();
    DESIGN_INGESTION_QUEUE.running += 1;
    runDesignIngestionTask(task)
      .catch(() => {})
      .finally(() => {
        DESIGN_INGESTION_QUEUE.running = Math.max(0, DESIGN_INGESTION_QUEUE.running - 1);
        DESIGN_INGESTION_QUEUE.queuedKeys.delete(task.key);
        pumpDesignIngestionQueue();
      });
  }
}

async function runDesignIngestionTask(task) {
  const project = projectManifest(task.api, task.slug) || fallbackProjectManifest(task.api, task.slug);
  const asset = readDesignAsset(task.api, task.slug, task.assetId);
  if (!asset || assetIngestionStatus(asset) !== 'visual_pending') return;
  emitDesignEvent(task.slug, project, {
    op: 'design:asset_ingest_start',
    type: 'asset_ingest_start',
    detail: `Analyzing ${asset.name}`,
  });
  const started = Date.now();
  try {
    await ingestDesignAsset(task.api, task.slug, asset);
    const updated = readDesignAsset(task.api, task.slug, task.assetId) || asset;
    emitDesignEvent(task.slug, project, {
      op: 'design:asset_ingest_done',
      type: 'asset_ingest_done',
      detail: `${updated.name} ${assetIngestionStatus(updated) || updated.analysisStatus || 'analyzed'}`,
      durationMs: Date.now() - started,
    });
  } catch (e) {
    const fallback = readDesignAsset(task.api, task.slug, task.assetId) || asset;
    recordVisualFallbackAsReady(task.api, task.slug, fallback, {
      classification: classifyDesignAsset(fallback, assetAnalyzerPath(task.api, task.slug, fallback)),
      filePath: assetAnalyzerPath(task.api, task.slug, fallback),
      analysisTarget: { path: assetAnalyzerPath(task.api, task.slug, fallback), generated: false },
      message: `Ingestion failed and was reduced to local file facts: ${e.message}`,
      result: { error: e.message },
    });
    emitDesignEvent(task.slug, project, {
      op: 'design:asset_ingest_error',
      type: 'asset_ingest_error',
      detail: `${asset.name} fell back to local file facts`,
      error: e.message,
      durationMs: Date.now() - started,
    });
  } finally {
    getRegistry(task.api)?.refreshStats?.(task.slug);
  }
}

function projectAssetReadiness(api, slug) {
  const project = projectManifest(api, slug);
  const vision = designVisionReadiness(api);
  const assets = project
    ? (withDesignDb(api, slug, readAssetsDb, { allowMissing: true }) || readProjectBundle(api, slug)?.assets || [])
    : [];
  const blockers = [];
  const counts = {
    total: assets.length,
    visual: 0,
    visualReady: 0,
    nonvisualReady: 0,
    pending: 0,
    blocked: 0,
    failed: 0,
    legacy: 0,
  };

  for (const asset of assets) {
    const ingestion = asset.metadata?.ingestion || null;
    if (!ingestion) {
      counts.legacy += 1;
      const classification = classifyDesignAsset(asset, assetAnalyzerPath(api, slug, asset));
      if (classification.visualRequired) {
        counts.visual += 1;
        counts.pending += 1;
        blockers.push({
          assetId: asset.id,
          name: asset.name,
          status: 'visual_pending',
          requiredVision: true,
          reason: 'Visual asset has not completed Persona Design ingestion yet.',
        });
      } else {
        counts.nonvisualReady += 1;
      }
      continue;
    }
    const status = ingestion.status || asset.analysisStatus || 'recorded';
    if (ingestion.requiredVision) counts.visual += 1;
    if (status === 'visual_ready') counts.visualReady += 1;
    if (status === 'nonvisual_ready') counts.nonvisualReady += 1;
    if (status === 'visual_pending') counts.pending += 1;
    if (status === 'visual_blocked') counts.blocked += 1;
    if (status === 'visual_failed' || status === 'needs_review') counts.failed += 1;
    if (!DESIGN_READY_STATUSES.has(status)) {
      blockers.push({
        assetId: asset.id,
        name: asset.name,
        status,
        requiredVision: !!ingestion.requiredVision,
        reason: ingestion.error || ingestion.reason || 'Asset ingestion is not ready.',
      });
    }
  }

  if (!vision.ready) {
    blockers.unshift({
      assetId: null,
      name: 'Vision model',
      status: 'visual_blocked',
      requiredVision: true,
      reason: vision.reason,
    });
  }

  const canChat = !!(project && vision.ready && blockers.length === 0);
  return {
    ok: canChat,
    canChat,
    projectSlug: slug || null,
    vision,
    counts,
    blockers,
    message: canChat
      ? 'Design ingestion is ready.'
      : (blockers[0]?.reason || 'Design ingestion is not ready yet.'),
    ingestionQueue: designIngestionQueueStats(slug),
  };
}

function designRuntimeReadiness(api) {
  const vision = designVisionReadiness(api);
  return {
    ok: vision.ready,
    canUseDesign: vision.ready,
    vision,
    message: vision.ready ? 'Persona Design vision ingestion is configured.' : vision.reason,
  };
}

function upsertAssetNode(api, slug, asset) {
  if (!asset?.id) return;
  const project = fallbackProjectManifest(api, slug);
  const handle = openGraphDb(api, slug);
  if (!handle?.db) return;
  const analyzerPath = assetAnalyzerPath(api, slug, asset);
  const publicUrl = assetPublicUrl(slug, asset);
  try {
    const projectNodeId = ensureProjectNode(handle.db, project);
    ensureNode(handle.db, {
      id: asset.id,
      label: asset.name,
      type: 'design_asset',
      description: asset.notes || `${asset.kind} reference asset`,
      importance: 7,
      extra: { designAsset: true, ...asset, analyzerPath, publicUrl },
    });
    replaceAspectAttributes(handle.db, asset.id, 'metadata', [
      `Kind: ${asset.kind}`,
      `MIME type: ${asset.mimeType || 'unknown'}`,
      `Stored path: ${asset.path}`,
      analyzerPath ? `Analyzer path: ${analyzerPath}` : '',
      publicUrl ? `Preview URL: ${publicUrl}` : '',
      asset.notes ? `Notes: ${asset.notes}` : '',
      asset.metadata?.uploadBatchId ? `Upload batch: ${asset.metadata.uploadBatchId}` : '',
      asset.metadata?.sourceArchiveAssetId ? `Source archive: ${asset.metadata.sourceArchiveAssetId}` : '',
      asset.metadata?.archivePath ? `Archive path: ${asset.metadata.archivePath}` : '',
      asset.metadata?.codeIndex ? `Code index file: ${asset.metadata.codeIndex.fileId || ''}` : '',
      asset.metadata?.codeIndex ? `Code index language: ${asset.metadata.codeIndex.language || 'unknown'}` : '',
      asset.metadata?.codeIndex ? `Indexed symbols/imports/calls: ${asset.metadata.codeIndex.symbolCount || 0}/${asset.metadata.codeIndex.importCount || 0}/${asset.metadata.codeIndex.callCount || 0}` : '',
    ], 7);
    ensureEdge(handle.db, projectNodeId, asset.id, 'uses_reference', 0.7);
  } finally {
    handle.close();
  }
}

function syncProjectAssetNodes(api, slug) {
  const assets = withDesignDb(api, slug, readAssetsDb, { allowMissing: true }) || [];
  for (const asset of assets) upsertAssetNode(api, slug, asset);
}

function inferAssetKind(name, mimeType) {
  const m = String(mimeType || '').toLowerCase();
  const normalizedName = normalizedDesignCodeRef(name || '');
  const ext = path.extname(normalizedName).toLowerCase();
  if (['.html', '.htm', '.mhtml', '.mht', '.webarchive'].includes(ext) || m === 'text/html' || m === 'multipart/related' || m === 'application/x-webarchive') return 'page';
  if (m.startsWith('image/') || ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg'].includes(ext)) return 'image';
  if (m.startsWith('video/') || ['.mp4', '.mov', '.webm'].includes(ext)) return 'video';
  if (m.startsWith('audio/') || ['.mp3', '.wav', '.m4a'].includes(ext)) return 'audio';
  if (['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.css', '.scss', '.sass', '.less', '.json', '.md'].includes(ext)) return 'code';
  return 'document';
}

function stripDataUrl(data) {
  const s = String(data || '');
  const idx = s.indexOf(',');
  return s.startsWith('data:') && idx >= 0 ? s.slice(idx + 1) : s;
}

function projectRelativePath(api, slug, fullPath) {
  return path.relative(projectDir(api, slug), fullPath).split(path.sep).join('/');
}

function uniqueRelativeAssetPath(api, slug, relPath) {
  const root = projectDir(api, slug);
  const clean = String(relPath || '')
    .split('/')
    .map(part => safeFileName(part, 'asset'))
    .filter(Boolean)
    .join('/');
  if (!clean) throw new Error('Invalid asset path');
  const parsed = path.parse(clean);
  let candidate = clean;
  let fullPath = path.join(root, candidate);
  let n = 1;
  while (fs.existsSync(fullPath)) {
    const suffix = `-${n}-${hash(`${candidate}:${Date.now()}`, 4)}`;
    candidate = path.join(parsed.dir, `${parsed.name}${suffix}${parsed.ext}`).split(path.sep).join('/');
    fullPath = path.join(root, candidate);
    n += 1;
  }
  if (!isInsidePath(root, fullPath)) throw new Error('Invalid asset path');
  return { relPath: candidate, fullPath };
}

function insertAssetRecord(api, slug, asset) {
  withDesignDb(api, slug, (db) => {
    db.prepare(`
      INSERT INTO design_assets
        (id, name, mime_type, kind, path, bytes, notes, analysis_status, created_at, metadata_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      asset.id,
      asset.name,
      asset.mimeType,
      asset.kind,
      asset.path,
      asset.bytes,
      asset.notes,
      asset.analysisStatus,
      asset.createdAt,
      JSON.stringify(asset.metadata || {}),
    );
  });
  upsertAssetNode(api, slug, asset);
  return asset;
}

function updateAssetRecordMetadata(api, slug, assetId, metadata = {}, analysisStatus = null) {
  withDesignDb(api, slug, (db) => {
    if (analysisStatus) {
      db.prepare('UPDATE design_assets SET metadata_json = ?, analysis_status = ? WHERE id = ?')
        .run(JSON.stringify(metadata || {}), analysisStatus, assetId);
    } else {
      db.prepare('UPDATE design_assets SET metadata_json = ? WHERE id = ?')
        .run(JSON.stringify(metadata || {}), assetId);
    }
  });
}

function storeAssetBuffer(api, slug, input = {}) {
  const project = projectManifest(api, slug);
  if (!project) throw new Error('Project not found');
  const buffer = Buffer.isBuffer(input.buffer) ? input.buffer : Buffer.from(input.buffer || '');
  if (buffer.length > MAX_DESIGN_FILE_BYTES && input.kind !== 'archive') {
    throw new Error(`File "${input.name || 'asset'}" exceeds size limit`);
  }
  if (buffer.length > MAX_DESIGN_ARCHIVE_BYTES && input.kind === 'archive') {
    throw new Error(`Archive "${input.name || 'archive'}" exceeds size limit`);
  }
  const id = input.id || `asset-${hash(`${input.name || 'asset'}:${Date.now()}:${crypto.randomUUID()}`)}`;
  const name = safeFileName(input.name || `asset-${Date.now()}`, 'asset');
  const rel = input.relativePath || `assets/${input.uploadBatchId || ''}/${id}-${name}`.replace(/\/+/g, '/');
  const target = uniqueRelativeAssetPath(api, slug, rel);
  ensureDir(path.dirname(target.fullPath));
  fs.writeFileSync(target.fullPath, buffer);
  const mimeType = input.mimeType || mimeTypeForFile(name);
  const asset = {
    id,
    name,
    mimeType,
    kind: input.kind || inferAssetKind(name, mimeType),
    path: target.relPath,
    bytes: buffer.length,
    notes: String(input.notes || '').trim(),
    createdAt: nowIso(),
    analysisStatus: input.analysisStatus || 'recorded',
    metadata: input.metadata || {},
  };
  return insertAssetRecord(api, slug, asset);
}

function archiveEntryRelPath(entry) {
  const raw = String(entry || '').replace(/\\/g, '/').trim();
  if (!raw || raw.endsWith('/')) return { skip: true, reason: 'directory' };
  if (raw.startsWith('/') || /^[a-zA-Z]:\//.test(raw)) return { skip: true, reason: 'unsafe absolute path' };
  const parts = raw.split('/').filter(Boolean);
  if (parts.some(part => part === '..')) return { skip: true, reason: 'unsafe parent path' };
  if (parts.includes('__MACOSX') || path.basename(raw) === '.DS_Store') return { skip: true, reason: 'system archive entry' };
  const safeParts = parts.map(part => safeFileName(part, 'asset')).filter(Boolean);
  if (!safeParts.length) return { skip: true, reason: 'empty path' };
  return { relPath: safeParts.join('/'), archivePath: raw };
}

function isZipAsset(name, mimeType) {
  return /\.zip$/i.test(String(name || '')) ||
    ['application/zip', 'application/x-zip-compressed', 'multipart/x-zip'].includes(String(mimeType || '').toLowerCase());
}

function listZipEntries(zipPath) {
  try {
    const stdout = childProcess.execFileSync('unzip', ['-Z1', zipPath], {
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024,
      timeout: 30000,
    });
    return stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  } catch (e) {
    throw new Error(`Could not inspect zip archive: ${e.message}`);
  }
}

function readZipEntry(zipPath, entry) {
  try {
    return childProcess.execFileSync('unzip', ['-p', zipPath, entry], {
      maxBuffer: MAX_DESIGN_FILE_BYTES + 1024,
      timeout: 30000,
    });
  } catch (e) {
    throw new Error(`Could not extract "${entry}": ${e.message}`);
  }
}

function extractZipAsset(api, slug, archiveAsset, archivePath, batch, notes) {
  const entries = listZipEntries(archivePath);
  const extracted = [];
  const skipped = [];
  let totalBytes = 0;
  for (const entry of entries) {
    const clean = archiveEntryRelPath(entry);
    if (clean.skip) {
      if (clean.reason === 'directory') continue;
      skipped.push({ name: entry, reason: clean.reason });
      continue;
    }
    if (extracted.length >= MAX_DESIGN_EXTRACTED_FILES) {
      skipped.push({ name: entry, reason: 'file count limit' });
      continue;
    }
    let bytes;
    try {
      bytes = readZipEntry(archivePath, entry);
    } catch (e) {
      skipped.push({ name: entry, reason: e.message });
      continue;
    }
    if (bytes.length > MAX_DESIGN_FILE_BYTES) {
      skipped.push({ name: entry, reason: 'file size limit' });
      continue;
    }
    if (totalBytes + bytes.length > MAX_DESIGN_EXTRACTED_BYTES) {
      skipped.push({ name: entry, reason: 'extracted byte limit' });
      continue;
    }
    totalBytes += bytes.length;
    const asset = storeAssetBuffer(api, slug, {
      name: path.basename(clean.relPath),
      mimeType: mimeTypeForFile(clean.relPath),
      buffer: bytes,
      notes,
      relativePath: `assets/${batch.id}/${clean.relPath}`,
      uploadBatchId: batch.id,
      metadata: {
        uploadBatchId: batch.id,
        sourceArchiveAssetId: archiveAsset.id,
        sourceArchiveName: archiveAsset.name,
        archivePath: clean.archivePath,
        extracted: true,
        folderPath: path.dirname(clean.relPath) === '.' ? '' : path.dirname(clean.relPath),
      },
    });
    extracted.push(asset);
  }
  return { extracted, skipped, totalBytes };
}

function addAssets(api, slug, body = {}) {
  const project = projectManifest(api, slug);
  if (!project) throw new Error('Project not found');
  const files = Array.isArray(body.files) ? body.files : (body.file ? [body.file] : []);
  if (!files.length) throw new Error('At least one file is required');
  const dir = path.join(projectDir(api, slug), 'assets');
  ensureDir(dir);
  const created = [];
  for (const file of files) {
    const name = safeFileName(file.name || `asset-${Date.now()}`);
    const bytes = Buffer.from(stripDataUrl(file.data), 'base64');
    const id = file.id || `asset-${hash(`${name}:${Date.now()}:${crypto.randomUUID()}`)}`;
    const storedName = `${id}-${name}`;
    const fullPath = path.join(dir, storedName);
    fs.writeFileSync(fullPath, bytes);
    const mimeType = file.mimeType || file.mediaType || 'application/octet-stream';
    const asset = {
      id,
      name,
      mimeType,
      kind: inferAssetKind(name, mimeType),
      path: projectRelativePath(api, slug, fullPath),
      bytes: bytes.length,
      notes: String(file.notes || body.notes || '').trim(),
      createdAt: nowIso(),
      analysisStatus: 'recorded',
      metadata: file.metadata || body.metadata || {},
    };
    insertAssetRecord(api, slug, asset);
    created.push(asset);
  }
  getRegistry(api)?.refreshStats?.(slug);
  return created;
}

async function addMultipartAssets(api, slug, input = {}) {
  const project = projectManifest(api, slug);
  if (!project) throw new Error('Project not found');
  const files = Array.isArray(input.files) ? input.files : [];
  if (!files.length) throw new Error('At least one file is required');
  const notes = String(input.fields?.notes || '').trim();
  const extractArchives = !['false', '0', 'no'].includes(String(input.fields?.extractArchives ?? 'true').toLowerCase());
  const waitForIngestion = ['true', '1', 'yes'].includes(String(input.fields?.waitForIngestion || '').toLowerCase());
  const uploadBatchId = `batch-${hash(`${Date.now()}:${crypto.randomUUID()}`)}`;
  const created = [];
  const skipped = [];
  const batches = [];
  const batch = {
    id: uploadBatchId,
    name: files.length === 1 ? files[0].name : `${files.length} files`,
    extractedCount: 0,
    skippedCount: 0,
    totalBytes: 0,
    archiveAssetId: null,
  };

  for (const file of files) {
    if (!Buffer.isBuffer(file.buffer)) continue;
    if (file.buffer.length > MAX_DESIGN_ARCHIVE_BYTES && isZipAsset(file.name, file.mimeType)) {
      skipped.push({ name: file.name, reason: 'archive size limit' });
      batch.skippedCount += 1;
      continue;
    }
    if (file.buffer.length > MAX_DESIGN_FILE_BYTES && !isZipAsset(file.name, file.mimeType)) {
      skipped.push({ name: file.name, reason: 'file size limit' });
      batch.skippedCount += 1;
      continue;
    }
    const isZip = isZipAsset(file.name, file.mimeType);
    const uploadRelPath = file.relativePath && file.relativePath !== file.name ? safeUploadRelativePath(file.relativePath) : '';
    const asset = storeAssetBuffer(api, slug, {
      name: file.name,
      mimeType: file.mimeType,
      buffer: file.buffer,
      notes,
      kind: isZip ? 'archive' : undefined,
      analysisStatus: isZip && extractArchives ? 'extracted' : 'recorded',
      relativePath: uploadRelPath && !isZip ? `assets/${uploadBatchId}/${uploadRelPath}` : undefined,
      uploadBatchId,
      metadata: {
        uploadBatchId,
        extracted: false,
        archive: isZip,
        originalName: file.name,
        uploadRelativePath: uploadRelPath || '',
        folderPath: uploadRelPath ? path.dirname(uploadRelPath) === '.' ? '' : path.dirname(uploadRelPath) : '',
      },
    });
    created.push(asset);
    batch.totalBytes += asset.bytes;
    if (isZip && extractArchives) {
      batch.archiveAssetId = asset.id;
      const archiveFullPath = assetAnalyzerPath(api, slug, asset);
      const result = extractZipAsset(api, slug, asset, archiveFullPath, batch, notes);
      batch.extractedCount += result.extracted.length;
      batch.skippedCount += result.skipped.length;
      batch.totalBytes += result.totalBytes;
      created.push(...result.extracted);
      skipped.push(...result.skipped);
      const archiveMetadata = {
        ...(asset.metadata || {}),
        extracted: true,
        extractedCount: result.extracted.length,
        skippedCount: result.skipped.length,
        totalExtractedBytes: result.totalBytes,
      };
      asset.metadata = archiveMetadata;
      updateAssetRecordMetadata(api, slug, asset.id, archiveMetadata, 'extracted');
      upsertAssetNode(api, slug, asset);
    }
  }
  if (created.length || skipped.length) batches.push(batch);
  let ingested = prepareDesignAssetsForIngestion(api, slug, created, { indexCode: false });
  const visualPending = ingested.filter(asset => assetIngestionStatus(asset) === 'visual_pending');
  const ingestionQueue = waitForIngestion
    ? { queued: 0, mode: 'inline', running: visualPending.length }
    : enqueueDesignAssetIngestion(api, slug, visualPending, { batchId: uploadBatchId });
  if (waitForIngestion && visualPending.length) {
    const visualResults = await ingestDesignAssets(api, slug, visualPending, { indexCode: false });
    const visualById = new Map(visualResults.map(asset => [asset.id, asset]));
    ingested = ingested.map(asset => visualById.get(asset.id) || readDesignAsset(api, slug, asset.id) || asset);
  } else if (visualPending.length) {
    ingested = ingested.map(asset => readDesignAsset(api, slug, asset.id) || asset);
  }
  getRegistry(api)?.refreshStats?.(slug);
  return { assets: ingested, batches, skipped, project, readiness: projectAssetReadiness(api, slug), ingestionQueue };
}

function rewriteWorkspaceMediaRefs(value) {
  return String(value || '').replace(
    /(?:https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]|::1)(?::\d+)?)?\/workspace\/([^\s"'()<>]+)/gi,
    (_match, rel) => `/files/${rel}`,
  );
}

function normalizePreviewTheme(value = '') {
  return String(value || '').toLowerCase() === 'dark' ? 'dark' : (String(value || '').toLowerCase() === 'light' ? 'light' : '');
}

function buildArtifactPreview(version, title = 'Persona Design Artifact', opts = {}) {
  const previewTheme = normalizePreviewTheme(opts.theme);
  if (version.projectJson || version.metadata?.engine === DESIGN_ENGINE_GRAPES) {
    const projectJson = version.projectJson || { spore: { board: { title }, artboards: version.metadata?.artboards || [] } };
    const rendered = renderGrapesBoardProject(projectJson, {
      title,
      theme: previewTheme,
      layoutMode: version.metadata?.layoutMode,
    });
    let toolkit = '';
    try {
      toolkit = toolkitScriptTags(version.metadata?.toolkitLibraries || []);
    } catch {}
    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)}</title>
  ${toolkit}
  <style>
    :root { color-scheme: ${previewTheme === 'dark' ? 'dark' : 'light'}; }
    body { margin: 0; min-height: 100vh; background: transparent; }
    ${rendered.css.replace(/<\/style/gi, '<\\/style')}
  </style>
</head>
<body>
${rendered.html}
<script>
${rendered.js.replace(/<\/script/gi, '<\\/script')}
</script>
</body>
</html>`;
  }
  const html = enhanceSlotCanvasHtml(
    rewriteWorkspaceMediaRefs(String(version.html || '').trim() || '<main class="empty-artifact">Empty artifact</main>'),
    version.metadata || {},
  );
  const css = rewriteWorkspaceMediaRefs(String(version.css || ''));
  const js = rewriteWorkspaceMediaRefs(String(version.js || ''));
  let toolkit = '';
  try {
    toolkit = toolkitScriptTags(version.metadata?.toolkitLibraries || []);
  } catch {}
  if (/<!doctype html/i.test(html) || /<html[\s>]/i.test(html)) {
    let out = injectIntoHtmlHead(html, toolkit);
    const hasSlotCanvas = /spore-design-slot-canvas/i.test(out);
    if (css.trim()) {
      const style = `\n<style data-spore-design-artifact-css>\n${css.replace(/<\/style/gi, '<\\/style')}\n</style>\n`;
      out = /<\/head>/i.test(out) ? out.replace(/<\/head>/i, `${style}</head>`) : `${style}${out}`;
    }
    if (hasSlotCanvas) {
      const style = `\n<style data-spore-design-slot-preview-css>\n${slotPreviewRuntimeCss({ theme: previewTheme }).replace(/<\/style/gi, '<\\/style')}\n</style>\n`;
      out = /<\/head>/i.test(out) ? out.replace(/<\/head>/i, `${style}</head>`) : `${style}${out}`;
    }
    if (hasSlotCanvas) {
      const script = `\n<script data-spore-design-slot-preview-js>\n${slotPreviewRuntimeJs().replace(/<\/script/gi, '<\\/script')}\n</script>\n`;
      out = /<\/body>/i.test(out) ? out.replace(/<\/body>/i, `${script}</body>`) : `${out}${script}`;
    }
    if (js.trim()) {
      const script = `\n<script data-spore-design-artifact-js>\n${js.replace(/<\/script/gi, '<\\/script')}\n</script>\n`;
      out = /<\/body>/i.test(out) ? out.replace(/<\/body>/i, `${script}</body>`) : `${out}${script}`;
    }
    return out;
  }
  const hasSlotCanvas = /spore-design-slot-canvas/i.test(html);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)}</title>
  ${toolkit}
  <style>
    :root { color-scheme: ${previewTheme === 'dark' ? 'dark' : 'light'}; font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
    body { margin: 0; min-height: 100vh; background: ${hasSlotCanvas ? 'transparent' : '#f7f5ef'}; color: #25231f; }
    .empty-artifact { min-height: 100vh; display: grid; place-items: center; color: #777166; }
    ${css}
    ${hasSlotCanvas ? slotPreviewRuntimeCss({ theme: previewTheme }) : ''}
  </style>
</head>
<body>
${html}
<script>
${hasSlotCanvas ? slotPreviewRuntimeJs() : ''}
${js}
</script>
</body>
</html>`;
}

function escapeHtml(value) {
  return String(value || '').replace(/[&<>"']/g, ch => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[ch]));
}

const MEDIA_EXTS = {
  image: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'avif', 'bmp'],
  video: ['mp4', 'webm', 'mov', 'avi', 'mkv'],
  audio: ['mp3', 'wav', 'ogg', 'flac', 'm4a', 'aac'],
};

function mediaKindFromUrl(url) {
  const raw = String(url || '').trim();
  if (/^data:image\//i.test(raw)) return 'image';
  if (/^data:video\//i.test(raw)) return 'video';
  if (/^data:audio\//i.test(raw)) return 'audio';
  const pathOnly = raw.split(/[?#]/)[0].toLowerCase();
  const ext = pathOnly.includes('.') ? pathOnly.split('.').pop() : '';
  if (MEDIA_EXTS.image.includes(ext)) return 'image';
  if (MEDIA_EXTS.video.includes(ext)) return 'video';
  if (MEDIA_EXTS.audio.includes(ext)) return 'audio';
  return null;
}

function extractMediaUrlsFromText(text) {
  const found = [];
  const seen = new Set();
  const add = (url) => {
    const clean = String(url || '').trim().replace(/^<|>$/g, '');
    if (!clean || seen.has(clean)) return;
    const kind = mediaKindFromUrl(clean);
    if (!kind) return;
    seen.add(clean);
    found.push({ url: clean, kind });
  };
  const raw = String(text || '');
  for (const regex of [
    /!\[[^\]]*]\(([^)\s]+)(?:\s+"[^"]*")?\)/g,
    /(?:https?:\/\/|\/(?:workspace|files|api)\/)[^\s"'<>`)]+/g,
    /data:(?:image|video|audio)\/[a-z0-9.+-]+;base64,[a-z0-9+/=]+/gi,
  ]) {
    let match;
    while ((match = regex.exec(raw)) !== null) add(match[1] || match[0]);
  }
  return found;
}

function stripMarkdownImagesForDesignChat(text = '') {
  return String(text || '')
    .replace(/^[ \t]*!\[[^\]]*]\([^)\n]+\)[ \t]*$/gm, '')
    .replace(/!\[[^\]]*]\([^)\n]+\)/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function isRenderExportUrl(url, slug) {
  const raw = rewriteWorkspaceMediaRefs(String(url || ''));
  const safe = encodeURIComponent(slug);
  return raw.includes(`/files/design/projects/${safe}/renders/`) ||
    raw.includes(`/files/design/projects/${slug}/renders/`);
}

function buildMediaArtifact(media = []) {
  const slots = media.map((m, idx) => {
    const src = escapeHtml(rewriteWorkspaceMediaRefs(m.url));
    const label = `A${idx + 1}`;
    if (m.kind === 'video') {
      return { id: label, title: `Video ${idx + 1}`, html: `<video class="generated-media" src="${src}" controls preload="metadata"></video>`, aspectRatio: '16 / 9' };
    }
    if (m.kind === 'audio') {
      return { id: label, title: `Audio ${idx + 1}`, html: `<audio class="generated-audio" src="${src}" controls></audio>`, aspectRatio: '4 / 1' };
    }
    return { id: label, title: `Image ${idx + 1}`, html: `<img class="generated-media" src="${src}" alt="Generated design reference ${idx + 1}" loading="lazy">`, aspectRatio: '4 / 3' };
  });
  return {
    canvasTitle: 'Generated media board',
    slots,
    css: `
      .generated-media{display:block;max-width:100%;max-height:100%;border-radius:6px;background:#f4f2ea}
      .generated-audio{width:min(420px,100%)}
    `,
    js: '',
  };
}

function mediaPreviewToolWasUsed(toolUsage = null) {
  const usage = plainObject(toolUsage);
  return [
    'generate_design_image',
    'generate_image',
    'edit_design_image',
    'render_design_image',
    'render_image',
  ].some(tool => Number(usage[tool] || 0) > 0);
}

function artifactVersionKeySet(bundle) {
  const keys = new Set();
  for (const artifact of bundle?.artifacts || []) {
    for (const version of artifact.versions || []) keys.add(`${artifact.id}:${version.id}`);
  }
  return keys;
}

function hasNewArtifactVersion(bundle, beforeKeys) {
  for (const artifact of bundle?.artifacts || []) {
    for (const version of artifact.versions || []) {
      if (!beforeKeys.has(`${artifact.id}:${version.id}`)) return true;
    }
  }
  return false;
}

function maybeCreateMediaArtifact(api, slug, text, beforeKeys, opts = {}) {
  if (!opts.mediaToolUsed) return null;
  const bundle = readProjectBundle(api, slug);
  if (hasNewArtifactVersion(bundle, beforeKeys)) return null;
  let media = extractMediaUrlsFromText(text);
  if (opts.skipRenderExports) {
    media = media.filter(m => !isRenderExportUrl(m.url, slug));
  }
  if (!media.length) return null;
  return saveArtifact(api, slug, {
    title: media.length === 1 ? 'Generated media preview' : 'Generated media board',
    summary: 'Media returned during the design turn, wrapped as a previewable HTML artifact.',
    artifactType: 'board',
    layoutMode: media.length > 1 ? 'options' : 'single',
    variantCount: media.length,
    ...buildMediaArtifact(media),
  });
}

function publicStatusEvent(evt = {}) {
  const out = { type: evt.type || evt.status || 'status' };
  for (const key of [
    'tool', 'detail', 'durationMs', 'resultChars', 'error', 'exitCode', 'reason',
    'blocked', 'pending', 'backgrounded', 'count', 'tools', 'bytes', 'tokens',
    'snippet', 'elapsed', 'phase', 'toolName', 'status', 'schemaCount',
    'runId', 'slotId', 'title', 'index', 'total', 'completed', 'failed',
    'workerTimeoutMs', 'workerMaxIterations', 'workerMaxToolCalls',
    'artifactId', 'versionId', 'previewUrl', 'targetArtifactId',
  ]) {
    if (evt[key] == null) continue;
    if (key === 'snippet' && (out.type === 'thinking' || out.type === 'thinking_start' || out.type === 'thinking_done')) continue;
    out[key] = typeof evt[key] === 'string' ? evt[key].slice(0, 500) : evt[key];
  }
  return out;
}

function designEventOp(type) {
  return `design:${String(type || 'status').replace(/[^a-zA-Z0-9:_-]+/g, '-').slice(0, 80) || 'status'}`;
}

function emitDesignEvent(slug, project, event = {}) {
  try {
    graphEvents.emit('change', {
      op: event.op || designEventOp(event.type || event.status),
      source: SOURCE,
      graph: slug,
      graphSlug: slug,
      graphName: project?.name || slug,
      sessionKey: event.sessionKey,
      tool: event.tool || event.toolName,
      detail: event.detail || event.reason || event.phase || event.status || event.type || '',
      durationMs: event.durationMs,
      error: event.error,
    });
  } catch {}
}

function createDesignStatusFilter(opts = {}) {
  const minMs = boundedInt(opts.minMs, 1000, 60000) || 5000;
  const lastByKey = new Map();
  return function shouldEmitStatus(evt = {}) {
    const type = evt.type || evt.status;
    if (!['design_slot_worker_progress', 'design_artboard_worker_progress', 'tool_progress', 'heartbeat', 'thinking'].includes(type)) return true;
    const slotKey = evt.artboardId || evt.slotId || (Array.isArray(evt.artboardIds) && evt.artboardIds.length ? evt.artboardIds.join(',') : '') || (Array.isArray(evt.slotIds) && evt.slotIds.length ? evt.slotIds.join(',') : '');
    const key = [
      type,
      evt.runId || '',
      slotKey || evt.tool || evt.toolName || evt.phase || 'global',
    ].join(':');
    const now = Date.now();
    const last = lastByKey.get(key) || 0;
    if (last && now - last < minMs) return false;
    lastByKey.set(key, now);
    return true;
  };
}

function writeNdjson(res, payload) {
  res.write(`${JSON.stringify(payload)}\n`);
}

function plainObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function enumValue(value, allowed, fallback) {
  const clean = String(value || '').trim().toLowerCase();
  return allowed.has(clean) ? clean : fallback;
}

function boundedInt(value, min = 1, max = 99) {
  if (value == null || value === '') return null;
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return null;
  return Math.max(min, Math.min(max, n));
}

function normalizeStringList(value) {
  const arr = Array.isArray(value) ? value : (typeof value === 'string' ? value.split(',') : []);
  return Array.from(new Set(arr.map(v => String(v || '').trim()).filter(Boolean))).slice(0, 50);
}

function defaultSlotLabel(index, input = {}) {
  const explicit = String(input.slotPrefix || input.metadata?.slotPrefix || '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 2);
  const mode = String(input.layoutMode || input.metadata?.layoutMode || '').toLowerCase();
  const prefix = explicit || (mode === 'states' || mode === 'storyboard' ? 'S' : 'A');
  return `${prefix}${index + 1}`;
}

function normalizeSlotFit(value) {
  const fit = String(value || '').trim().toLowerCase();
  return DESIGN_SLOT_FITS.has(fit) ? fit : 'contain';
}

function normalizeSlotAspect(value, fallback = '4 / 3') {
  const raw = String(value || '').trim();
  const slash = raw.match(/^([0-9]+(?:\.[0-9]+)?)\s*\/\s*([0-9]+(?:\.[0-9]+)?)$/);
  if (slash) return `${slash[1]} / ${slash[2]}`;
  const colon = raw.match(/^([0-9]+(?:\.[0-9]+)?):([0-9]+(?:\.[0-9]+)?)$/);
  if (colon) return `${colon[1]} / ${colon[2]}`;
  return fallback;
}

function slotAspectRatioValue(value) {
  const match = String(value || '').match(/([0-9]+(?:\.[0-9]+)?)\s*(?:\/|:)\s*([0-9]+(?:\.[0-9]+)?)/);
  if (!match) return null;
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
  return width / height;
}

function presentationFrameSize(aspectRatio) {
  const ratio = slotAspectRatioValue(aspectRatio);
  if (!ratio) return null;
  if (ratio >= 1.45) return { width: 1280, height: Math.round(1280 / ratio) };
  if (ratio <= 0.8) return { width: Math.round(1280 * ratio), height: 1280 };
  if (ratio >= 1.2) return { width: 1024, height: Math.round(1024 / ratio) };
  return null;
}

function designFrameSize(aspectRatio) {
  const ratio = slotAspectRatioValue(aspectRatio) || (4 / 3);
  if (ratio >= 1.45) return { width: 1280, height: Math.round(1280 / ratio) };
  if (ratio >= 1.2) return { width: 1120, height: Math.round(1120 / ratio) };
  if (ratio <= 0.8) return { width: Math.round(1080 * ratio), height: 1080 };
  return { width: 1080, height: Math.round(1080 / ratio) };
}

function slotFrameMode(slot = {}, input = {}) {
  if (slot.fit === 'none') return 'standard';
  const mode = String(input.layoutMode || input.metadata?.layoutMode || '').toLowerCase();
  const ratio = slotAspectRatioValue(slot.aspectRatio);
  const text = `${input.title || ''} ${input.canvasTitle || ''} ${input.summary || ''} ${slot.title || ''} ${slot.summary || ''}`.toLowerCase();
  if ((mode === 'storyboard' || /\b(slide|slides|deck|presentation|storyboard)\b/.test(text)) && ratio && ratio >= 1.2) {
    return 'presentation';
  }
  if (/^s\d+/i.test(String(slot.label || slot.id || '')) && ratio && ratio >= 1.45) return 'presentation';
  return 'design';
}

function slotFrameStyleVars(slot = {}, frame = 'standard') {
  if (frame === 'standard') return '';
  const size = frame === 'presentation'
    ? presentationFrameSize(slot.aspectRatio)
    : designFrameSize(slot.aspectRatio);
  if (!size) return '';
  return `--slot-design-width:${size.width}px;--slot-design-height:${size.height}px;`;
}

function slotGridMinWidth(slots = [], canvasFrame = 'standard') {
  if (canvasFrame === 'presentation') return 560;
  const ratios = slots.map(slot => slotAspectRatioValue(slot.aspectRatio)).filter(Boolean);
  if (!ratios.length) return 320;
  const wide = ratios.filter(ratio => ratio >= 1.35).length;
  const tall = ratios.filter(ratio => ratio <= 0.85).length;
  if (wide >= Math.ceil(ratios.length / 2)) return 520;
  if (tall >= Math.ceil(ratios.length / 2)) return 280;
  return 320;
}

function ensureHtmlAttr(attrs, name, value) {
  if (new RegExp(`\\s${name}=`, 'i').test(attrs)) return attrs;
  return `${attrs} ${name}="${escapeHtml(value)}"`;
}

function appendHtmlStyle(attrs, styleText) {
  if (!styleText) return attrs;
  const clean = String(styleText).trim();
  if (!clean) return attrs;
  if (/\sstyle=/i.test(attrs)) {
    return attrs.replace(/\sstyle=(["'])(.*?)\1/i, (match, quote, existing) => {
      const sep = existing.trim().endsWith(';') || !existing.trim() ? '' : ';';
      return ` style=${quote}${existing}${sep}${clean}${quote}`;
    });
  }
  return `${attrs} style="${escapeHtml(clean)}"`;
}

function enhanceSlotCanvasHtml(html, metadata = {}) {
  if (!/spore-design-slot-canvas/i.test(html)) return html;
  const slots = Array.isArray(metadata?.slots) ? metadata.slots : [];
  const input = { ...plainObject(metadata), metadata };
  const hasPresentation = slots.some(slot => slotFrameMode(slot, input) === 'presentation');
  const hasDesign = slots.some(slot => slotFrameMode(slot, input) === 'design');
  const canvasFrame = hasPresentation ? 'presentation' : (hasDesign ? 'design' : 'standard');
  let out = String(html || '').replace(/<main([^>]*class=(["'])[^"']*\bspore-design-slot-canvas\b[^"']*\2[^>]*)>/i, (_match, attrs) => {
    let next = attrs;
    if (metadata.layoutMode) next = ensureHtmlAttr(next, 'data-layout', metadata.layoutMode);
    next = ensureHtmlAttr(next, 'data-slot-frame', canvasFrame);
    return `<main${next}>`;
  });
  const gridMin = slotGridMinWidth(slots, canvasFrame);
  out = out.replace(/<section([^>]*class=(["'])[^"']*\bspore-slot-grid\b[^"']*\2[^>]*)>/i, (_match, attrs) => {
    const next = appendHtmlStyle(attrs, `--slot-grid-min:${gridMin}px`);
    return `<section${next}>`;
  });
  let stageIndex = 0;
  out = out.replace(/<div([^>]*class=(["'])[^"']*\bspore-slot-stage\b[^"']*\2[^>]*)>/gi, (match, attrs) => {
    const slot = slots[stageIndex++] || {};
    const frame = slotFrameMode(slot, input);
    if (frame !== 'presentation') return match;
    let next = ensureHtmlAttr(attrs, 'data-frame', frame);
    next = appendHtmlStyle(next, slotFrameStyleVars(slot, frame));
    return `<div${next}>`;
  });
  return out;
}

function normalizeDesignSlots(slots, input = {}) {
  const raw = Array.isArray(slots) ? slots : [];
  return raw.slice(0, 60).map((slot, idx) => {
    const source = plainObject(slot);
    const label = String(source.label || source.id || defaultSlotLabel(idx, input)).replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 12) || defaultSlotLabel(idx, input);
    return {
      id: label,
      label,
      title: String(source.title || source.name || '').trim().slice(0, 120),
      summary: String(source.summary || source.notes || '').trim().slice(0, 360),
      html: String(source.html || source.content || '').trim(),
      aspectRatio: normalizeSlotAspect(source.aspectRatio || source.ratio || input.slotAspectRatio || input.metadata?.slotAspectRatio),
      fit: normalizeSlotFit(source.fit || input.slotFit || input.metadata?.slotFit),
      sourceAssetIds: normalizeStringList(source.sourceAssetIds || source.source_asset_ids),
      requiredAssetIds: normalizeStringList(source.requiredAssetIds || source.required_asset_ids),
      toolkitLibraries: Array.from(new Set([
        ...normalizeStringList(source.toolkitLibraries || source.toolkit_libraries),
        ...inferToolkitLibrariesFromCode({ html: source.html || source.content || '', css: source.css || '', js: source.js || '' }),
      ])).filter(id => DESIGN_TOOLKIT_LIBRARIES[id]),
    };
  }).filter(slot => slot.html || slot.title || slot.summary);
}

function normalizeArtboardId(id = '', index = 0, input = {}) {
  const clean = String(id || '').trim().replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 16);
  return clean || defaultSlotLabel(index, input);
}

function normalizeBoardObject(object = {}, artboardId = '', index = 0) {
  const source = plainObject(object);
  const type = String(source.type || source.kind || (source.svg ? 'svg' : (source.imageUrl || source.src ? 'image' : 'html')) || 'html').trim().toLowerCase();
  const cleanType = ['text', 'image', 'svg', 'html', 'shape', 'button', 'group', 'frame'].includes(type) ? type : 'html';
  const style = {
    left: source.left ?? source.x ?? source.style?.left ?? 0,
    top: source.top ?? source.y ?? source.style?.top ?? 0,
    width: source.width ?? source.w ?? source.style?.width ?? '100%',
    height: source.height ?? source.h ?? source.style?.height ?? '100%',
    ...(plainObject(source.style)),
  };
  return {
    id: String(source.id || `${artboardId || 'artboard'}-object-${index + 1}`).replace(/[^a-zA-Z0-9._:-]/g, '').slice(0, 64),
    type: cleanType,
    label: String(source.label || source.name || cleanType).trim().slice(0, 80),
    text: String(source.text || source.contentText || '').trim(),
    html: String(source.html || source.markup || source.content || '').trim(),
    svg: String(source.svg || '').trim(),
    src: String(source.src || source.imageUrl || source.assetUrl || '').trim(),
    alt: String(source.alt || source.label || '').trim().slice(0, 160),
    css: String(source.css || '').trim(),
    js: String(source.js || '').trim(),
    style,
    attributes: plainObject(source.attributes),
    components: Array.isArray(source.components)
      ? source.components.map((child, childIndex) => normalizeBoardObject(child, artboardId, childIndex))
      : [],
  };
}

function normalizeDesignArtboards(artboards, input = {}) {
  const raw = Array.isArray(artboards) ? artboards : [];
  return raw.slice(0, 60).map((artboard, index) => {
    const source = plainObject(artboard);
    const id = normalizeArtboardId(source.id || source.artboardId || source.label || source.slotId, index, input);
    const html = String(source.html || source.markup || source.content || '').trim();
    const css = String(source.css || '').trim();
    const js = String(source.js || '').trim();
    const sourceObjects = Array.isArray(source.objects)
      ? source.objects
      : (Array.isArray(source.components) ? source.components : []);
    const objects = sourceObjects.length
      ? sourceObjects.map((object, objectIndex) => normalizeBoardObject(object, id, objectIndex))
      : (html || css || js ? [normalizeBoardObject({
        id: `${id}-html`,
        type: 'html',
        label: source.title || id,
        html,
        css,
        js,
        style: { left: 0, top: 0, width: '100%', height: '100%' },
      }, id, 0)] : []);
    return {
      id,
      label: id,
      title: String(source.title || source.name || id).trim().slice(0, 120),
      summary: String(source.summary || source.notes || source.rationale || '').trim().slice(0, 500),
      aspectRatio: normalizeSlotAspect(source.aspectRatio || source.ratio || input.artboardAspectRatio || input.slotAspectRatio || input.metadata?.artboardAspectRatio || input.metadata?.slotAspectRatio),
      fit: normalizeSlotFit(source.fit || input.artboardFit || input.slotFit || input.metadata?.artboardFit || input.metadata?.slotFit),
      width: boundedInt(source.width || source.designWidth || input.artboardWidth, 160, 4096) || designFrameSize(source.aspectRatio || input.artboardAspectRatio || input.slotAspectRatio).width,
      height: boundedInt(source.height || source.designHeight || input.artboardHeight, 160, 4096) || designFrameSize(source.aspectRatio || input.artboardAspectRatio || input.slotAspectRatio).height,
      mode: String(source.mode || input.artboardMode || 'absolute').trim().toLowerCase() === 'flow' ? 'flow' : 'absolute',
      sourceAssetIds: normalizeStringList(source.sourceAssetIds || source.source_asset_ids),
      requiredAssetIds: normalizeStringList(source.requiredAssetIds || source.required_asset_ids),
      toolkitLibraries: Array.from(new Set([
        ...normalizeStringList(source.toolkitLibraries || source.toolkit_libraries),
        ...inferToolkitLibrariesFromCode({ html, css, js }),
        ...objects.flatMap(object => inferToolkitLibrariesFromCode(object)),
      ])).filter(id => DESIGN_TOOLKIT_LIBRARIES[id]),
      objects,
      html,
      css,
      js,
    };
  }).filter(artboard => artboard.objects.length || artboard.title || artboard.summary);
}

function boardPageComponent(input = {}, artboards = []) {
  const title = String(input.canvasTitle || input.title || input.metadata?.canvasTitle || 'Design board').trim() || 'Design board';
  const summary = String(input.summary || input.canvasSummary || input.metadata?.canvasSummary || '').trim();
  const layoutMode = enumValue(input.layoutMode || input.metadata?.layoutMode, DESIGN_LAYOUT_MODES, 'options');
  return {
    type: 'spore-board',
    attributes: {
      id: 'spore-board',
      'data-spore-engine': DESIGN_ENGINE_GRAPES,
      'data-spore-layout': layoutMode,
    },
    title,
    summary,
    layoutMode,
    components: artboards.map(artboard => ({
      type: 'spore-artboard',
      attributes: {
        id: `artboard-${artboard.id}`,
        'data-spore-artboard-id': artboard.id,
        'data-spore-artboard-mode': artboard.mode || 'absolute',
      },
      artboard,
      components: artboard.objects || [],
    })),
  };
}

function normalizeGrapesProjectData(input = {}, artboards = null) {
  const source = typeof input.projectJson === 'string'
    ? parseJson(input.projectJson, {})
    : plainObject(input.projectJson || input.projectData || input.grapesProject);
  const normalizedArtboards = Array.isArray(artboards)
    ? normalizeDesignArtboards(artboards, input)
    : normalizeDesignArtboards(input.artboards || input.slots || source.spore?.artboards || source.artboards, input);
  const pageComponent = source.pages?.[0]?.component || source.component || boardPageComponent(input, normalizedArtboards);
  const project = {
    ...source,
    schemaVersion: DESIGN_BOARD_SCHEMA_VERSION,
    engine: DESIGN_ENGINE_GRAPES,
    assets: Array.isArray(source.assets) ? source.assets : [],
    styles: Array.isArray(source.styles) ? source.styles : [],
    pages: Array.isArray(source.pages) && source.pages.length
      ? source.pages
      : [{
        id: 'main',
        name: String(input.canvasTitle || input.title || 'Board').trim() || 'Board',
        component: pageComponent,
      }],
    spore: {
      ...(plainObject(source.spore)),
      engine: DESIGN_ENGINE_GRAPES,
      schemaVersion: DESIGN_BOARD_SCHEMA_VERSION,
      board: {
        id: 'board',
        title: String(input.canvasTitle || input.title || source.spore?.board?.title || 'Design board').trim() || 'Design board',
        summary: String(input.summary || source.spore?.board?.summary || '').trim(),
        layoutMode: enumValue(input.layoutMode || source.spore?.board?.layoutMode, DESIGN_LAYOUT_MODES, 'options'),
      },
      artboards: normalizedArtboards,
    },
  };
  project.pages[0] = {
    ...project.pages[0],
    component: boardPageComponent({
      ...input,
      title: project.spore.board.title,
      summary: project.spore.board.summary,
      layoutMode: project.spore.board.layoutMode,
    }, normalizedArtboards),
  };
  return project;
}

function artboardsFromProjectData(projectJson = {}) {
  const project = typeof projectJson === 'string' ? parseJson(projectJson, {}) : plainObject(projectJson);
  const direct = normalizeDesignArtboards(project.spore?.artboards || project.artboards || [], {
    title: project.spore?.board?.title,
    layoutMode: project.spore?.board?.layoutMode,
  });
  if (direct.length) return direct;
  const components = project.pages?.[0]?.component?.components || project.component?.components || [];
  return normalizeDesignArtboards(components.map(component => component.artboard || {
    ...(component.attributes || {}),
    id: component.attributes?.['data-spore-artboard-id'] || component.id,
    objects: component.components || [],
  }), {
    title: project.spore?.board?.title,
    layoutMode: project.spore?.board?.layoutMode,
  });
}

function cssSize(value) {
  if (value == null || value === '') return 'auto';
  if (typeof value === 'number') return `${value}px`;
  const text = String(value).trim();
  if (/^-?[0-9.]+$/.test(text)) return `${text}px`;
  return text || 'auto';
}

function styleObjectToCss(style = {}) {
  return Object.entries(plainObject(style)).map(([key, value]) => {
    const prop = key.replace(/[A-Z]/g, ch => `-${ch.toLowerCase()}`);
    const cssValue = ['left', 'top', 'right', 'bottom', 'width', 'height', 'font-size', 'border-radius', 'padding', 'margin', 'gap'].includes(prop)
      ? cssSize(value)
      : String(value);
    return `${prop}:${cssValue}`;
  }).join(';');
}

function renderBoardObject(object = {}) {
  const style = `position:absolute;${styleObjectToCss(object.style)}`;
  const attrs = `class="spore-object spore-object-${escapeHtml(object.type || 'html')}" data-spore-object-id="${escapeHtml(object.id || '')}" style="${escapeHtml(style)}"`;
  if (object.type === 'text') return `<div ${attrs}>${escapeHtml(object.text || object.html || '')}</div>`;
  if (object.type === 'image') return `<img ${attrs} src="${escapeHtml(object.src || '')}" alt="${escapeHtml(object.alt || object.label || '')}">`;
  if (object.type === 'svg') return `<div ${attrs}>${object.svg || object.html || ''}</div>`;
  if (object.type === 'button') return `<button ${attrs}>${escapeHtml(object.text || object.label || 'Button')}</button>`;
  if (object.type === 'shape') return `<div ${attrs} aria-hidden="true"></div>`;
  if (object.type === 'group' || object.type === 'frame') {
    return `<div ${attrs}>${(object.components || []).map(renderBoardObject).join('\n')}${object.html || ''}</div>`;
  }
  return `<div ${attrs}>${object.html || ''}</div>`;
}

function inlineArtboardCss(id, css = '') {
  const text = String(css || '').trim();
  if (!text) return '';
  return `<style data-spore-artboard-css="${escapeHtml(id || 'artboard')}">${text.replace(/<\/style/gi, '<\\/style')}</style>`;
}

function inlineArtboardJs(id, js = '') {
  const text = String(js || '').trim();
  if (!text) return '';
  return `<script type="application/spore-design-artboard-js" data-spore-artboard-js="${escapeHtml(id || 'artboard')}">${text.replace(/<\/script/gi, '<\\/script')}</script>`;
}

function grapesBoardRuntimeCss(opts = {}) {
  const theme = normalizePreviewTheme(opts.theme);
  const dark = theme === 'dark';
  return `
    .spore-grapes-board{box-sizing:border-box;min-height:100vh;width:100%;padding:clamp(54px,4.6vw,76px) clamp(18px,3vw,42px) clamp(18px,3vw,42px);background:transparent;color:${dark ? '#f1ead9' : '#25231f'};font-family:Inter,ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
    .spore-grapes-header{max-width:1380px;margin:0 auto clamp(14px,2vw,24px);display:grid;gap:6px}
    .spore-grapes-kicker{margin:0;color:${dark ? '#b8a285' : '#67675f'};font-size:12px;line-height:1.35;text-transform:uppercase;font-weight:700}
    .spore-grapes-header h1{margin:0;max-width:980px;font-size:42px;line-height:1;font-weight:720}
    .spore-grapes-summary{margin:0;max-width:860px;color:${dark ? '#b8a285' : '#67675f'};font-size:15px;line-height:1.45}
    .spore-artboard-grid{max-width:1380px;margin:0 auto;display:grid;grid-template-columns:repeat(auto-fit,minmax(min(var(--artboard-grid-min,320px),100%),1fr));gap:clamp(12px,1.6vw,20px);align-items:start}
    .spore-grapes-board[data-layout="storyboard"] .spore-artboard-grid{max-width:1500px;--artboard-grid-min:560px}
    .spore-artboard{min-width:0;border:1px solid ${dark ? 'rgba(241,234,217,.18)' : 'rgba(40,45,36,.16)'};border-radius:8px;background:${dark ? 'rgba(54,50,44,.74)' : 'rgba(255,255,252,.82)'};overflow:hidden}
    .spore-artboard-bar{display:grid;grid-template-columns:auto minmax(0,1fr) auto;gap:8px;align-items:center;padding:9px 10px;border-bottom:1px solid ${dark ? 'rgba(241,234,217,.1)' : 'rgba(40,45,36,.09)'};background:${dark ? 'rgba(42,39,35,.78)' : 'rgba(255,255,252,.42)'}}
    .spore-artboard-code{display:inline-grid;place-items:center;min-width:34px;min-height:24px;padding:0 7px;border-radius:5px;background:${dark ? '#f1ead9' : '#25231f'};color:${dark ? '#25231f' : '#f7f5ef'};font-size:12px;font-weight:750;line-height:1}
    .spore-artboard-title{margin:0;min-width:0;font-size:13px;line-height:1.25;font-weight:700;overflow-wrap:anywhere}
    .spore-artboard-actions{display:flex;align-items:center;justify-content:flex-end;gap:5px;min-width:0}
    .spore-artboard-action{appearance:none;border:1px solid ${dark ? 'rgba(241,234,217,.18)' : 'rgba(40,45,36,.16)'};border-radius:5px;background:transparent;color:${dark ? '#8f8677' : '#6f7068'};cursor:pointer;font:700 11px/1 Inter,ui-sans-serif,system-ui,sans-serif;min-height:24px;padding:0 8px;white-space:nowrap}
    .spore-artboard-action:hover,.spore-artboard-action:focus-visible{background:${dark ? '#f1ead9' : '#25231f'};color:${dark ? '#25231f' : '#f7f5ef'};outline:none}
    .spore-artboard-stage{position:relative;display:block;min-height:180px;aspect-ratio:var(--artboard-aspect,4 / 3);padding:18px;overflow:hidden;background:${dark ? 'linear-gradient(180deg,rgba(44,41,37,.8),rgba(35,33,30,.84))' : 'linear-gradient(180deg,rgba(255,255,255,.76),rgba(238,241,232,.78))'};isolation:isolate}
    .spore-artboard-stage-actions{position:absolute;top:8px;right:8px;z-index:30;display:flex;align-items:center;gap:6px;transform:translateY(-4px);pointer-events:auto}
    .spore-artboard-full-action{border-color:${dark ? 'rgba(241,234,217,.24)' : 'rgba(40,45,36,.2)'};background:${dark ? 'rgba(22,21,19,.72)' : 'rgba(255,255,252,.86)'};box-shadow:0 12px 30px ${dark ? 'rgba(0,0,0,.22)' : 'rgba(40,45,36,.12)'};backdrop-filter:blur(10px)}
    .spore-artboard-fit{position:absolute;left:18px;top:18px;width:var(--artboard-design-width,1080px);height:var(--artboard-design-height,810px);max-width:none;max-height:none;transform-origin:top left;background:transparent;overflow:hidden}
    .spore-artboard-note{margin:0;min-height:34px;padding:9px 10px 10px;color:${dark ? '#8f8677' : '#6f7068'};font-size:12px;line-height:1.4;border-top:1px solid ${dark ? 'rgba(241,234,217,.1)' : 'rgba(40,45,36,.09)'};background:${dark ? 'rgba(42,39,35,.58)' : 'rgba(255,255,252,.32)'}}
    .spore-object{box-sizing:border-box;min-width:0;min-height:0}
    .spore-object-html,.spore-object-svg,.spore-object-frame,.spore-object-group{overflow:hidden}
    .spore-object-image{object-fit:contain;display:block}
    .spore-artboard-fullscreen[hidden]{display:none!important}
    .spore-artboard-fullscreen{position:fixed;top:44px;right:0;bottom:0;left:0;z-index:2147483000;display:grid;grid-template-rows:auto minmax(0,1fr);background:${dark ? 'rgba(20,19,17,.95)' : 'rgba(247,245,239,.96)'};color:${dark ? '#f1ead9' : '#25231f'};font-family:Inter,ui-sans-serif,system-ui,sans-serif}
    .spore-artboard-fullbar{display:grid;grid-template-columns:auto minmax(0,1fr) auto auto auto auto;gap:10px;align-items:center;padding:12px 14px;border-bottom:1px solid ${dark ? 'rgba(241,234,217,.1)' : 'rgba(40,45,36,.09)'};background:${dark ? 'rgba(42,39,35,.88)' : 'rgba(255,255,252,.72)'};backdrop-filter:blur(12px)}
    .spore-artboard-fullstatus{min-width:0;color:${dark ? '#b8a285' : '#67675f'};font-size:12px;line-height:1.25;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .spore-artboard-fullbody{min-width:0;min-height:0;display:grid;grid-template-columns:190px minmax(0,1fr);gap:12px;padding:12px;overflow:hidden}
    .spore-artboard-toolbox{min-width:0;min-height:0;display:grid;grid-template-rows:auto auto minmax(0,1fr) auto;gap:10px;border:1px solid ${dark ? 'rgba(241,234,217,.14)' : 'rgba(40,45,36,.12)'};border-radius:10px;background:${dark ? 'rgba(42,39,35,.78)' : 'rgba(255,255,252,.68)'};padding:10px;overflow:hidden}
    .spore-artboard-toolbox-title{margin:0;color:${dark ? '#f1ead9' : '#25231f'};font-size:12px;line-height:1.2;font-weight:760;text-transform:uppercase}
    .spore-artboard-toolgrid{display:grid;grid-template-columns:1fr;gap:7px;align-content:start;overflow:auto;padding-right:2px}
    .spore-artboard-tool{appearance:none;width:100%;min-height:34px;display:flex;align-items:center;justify-content:flex-start;gap:8px;border:1px solid ${dark ? 'rgba(241,234,217,.14)' : 'rgba(40,45,36,.12)'};border-radius:8px;background:${dark ? 'rgba(22,21,19,.28)' : 'rgba(253,251,244,.66)'};color:${dark ? '#b8a285' : '#67675f'};cursor:pointer;font:700 12px/1 Inter,ui-sans-serif,system-ui,sans-serif;padding:0 10px;text-align:left}
    .spore-artboard-tool:hover,.spore-artboard-tool:focus-visible{background:${dark ? '#f1ead9' : '#25231f'};color:${dark ? '#25231f' : '#f7f5ef'};outline:none}
    .spore-artboard-layer-panel{min-height:0;display:grid;grid-template-rows:auto minmax(0,1fr);gap:7px;overflow:hidden}
    .spore-artboard-layer-list{min-height:0;display:grid;align-content:start;gap:5px;overflow:auto;padding-right:2px}
    .spore-artboard-layer{appearance:none;width:100%;min-height:30px;display:grid;grid-template-columns:auto minmax(0,1fr);align-items:center;gap:7px;border:1px solid ${dark ? 'rgba(241,234,217,.12)' : 'rgba(40,45,36,.1)'};border-radius:7px;background:transparent;color:${dark ? '#b8a285' : '#67675f'};cursor:pointer;font:650 11px/1.15 Inter,ui-sans-serif,system-ui,sans-serif;padding:0 8px;text-align:left}
    .spore-artboard-layer:hover,.spore-artboard-layer:focus-visible,.spore-artboard-layer.active{background:${dark ? 'rgba(241,234,217,.12)' : 'rgba(37,35,31,.08)'};color:${dark ? '#f1ead9' : '#25231f'};outline:none}
    .spore-artboard-layer-index{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;color:${dark ? '#8f8677' : '#8a867e'};font-size:10px}
    .spore-artboard-layer-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .spore-artboard-selection-note{min-height:34px;margin:0;color:${dark ? '#8f8677' : '#6f7068'};font-size:11px;line-height:1.35}
    .spore-artboard-editor-host{min-width:0;min-height:0;border:1px solid ${dark ? 'rgba(241,234,217,.16)' : 'rgba(40,45,36,.14)'};border-radius:10px;overflow:auto;background:${dark ? 'linear-gradient(180deg,rgba(44,41,37,.94),rgba(24,23,21,.96))' : 'linear-gradient(180deg,rgba(255,255,252,.82),rgba(238,241,232,.9))'}}
    .spore-artboard-editor-host .gjs-editor,.spore-artboard-editor-host .gjs-editor-cont{height:100%!important;--gjs-canvas-top:0px;--gjs-left-width:0%}
    .spore-artboard-editor-host .gjs-cv-canvas{background:transparent!important;overflow:auto!important}
    .spore-artboard-editor-host .gjs-cv-canvas__frames{transform-origin:top left!important}
    .spore-artboard-editor-host .gjs-cv-canvas,.spore-artboard-editor-host .gjs-cv-canvas-bg,.spore-artboard-editor-host .gjs-cv-canvas__frames,.spore-artboard-editor-host .gjs-frame-wrapper,.spore-artboard-editor-host .gjs-frame,.spore-artboard-editor-host iframe,.spore-artboard-editor-host .gjs-one-bg,.spore-artboard-editor-host .gjs-two-bg{background:transparent!important;background-color:transparent!important}
    .spore-artboard-editor-host .gjs-frame,.spore-artboard-editor-host .gjs-frame-wrapper{transition:none!important}
    body.spore-artboard-modal-open{overflow:hidden}
    @media (max-width:720px){.spore-grapes-board{padding:58px 14px 14px}.spore-grapes-header h1{font-size:30px}.spore-artboard-grid{grid-template-columns:1fr}.spore-artboard-stage{min-height:160px;padding:12px}.spore-artboard-fullbody{grid-template-columns:1fr;grid-template-rows:auto minmax(0,1fr)}.spore-artboard-toolbox{max-height:176px}.spore-artboard-toolgrid{grid-template-columns:repeat(2,minmax(0,1fr))}}
  `;
}

function grapesBoardRuntimeJs() {
  return `
    (() => {
      if (window.__sporeGrapesBoardRuntimeInstalled) return;
      window.__sporeGrapesBoardRuntimeInstalled = true;
      let active = null;
      let grapesLoader = null;
      let workingCopyTimer = null;
      const objectLabels={heading:'Heading',text:'Text',button:'Button',card:'Card',rect:'Rectangle',circle:'Circle',image:'Image box',svg:'SVG mark'};
      function ratio(stage){const raw=stage.getAttribute('data-artboard-ratio')||stage.style.getPropertyValue('--artboard-aspect')||'4 / 3';const m=String(raw).match(/([0-9.]+)\\s*\\/\\s*([0-9.]+)/);return m?Math.max(.1,Number(m[1])/Number(m[2])):4/3}
      function fit(){document.querySelectorAll('.spore-artboard-stage').forEach(stage=>{const fit=stage.querySelector(':scope > .spore-artboard-fit');if(!fit)return;fit.style.transform='none';const cs=getComputedStyle(stage);const pl=parseFloat(cs.paddingLeft)||0;const pr=parseFloat(cs.paddingRight)||0;const pt=parseFloat(cs.paddingTop)||0;const pb=parseFloat(cs.paddingBottom)||0;const sw=Math.max(1,stage.clientWidth-pl-pr);const sh=Math.max(1,stage.clientHeight-pt-pb);const bw=parseFloat(fit.style.getPropertyValue('--artboard-design-width'))||fit.offsetWidth||1080;const bh=parseFloat(fit.style.getPropertyValue('--artboard-design-height'))||fit.offsetHeight||810;const s=Math.max(.05,Math.min(sw/bw,sh/bh));const left=pl+Math.max(0,(sw-bw*s)/2);const top=pt+Math.max(0,(sh-bh*s)/2);fit.style.position='absolute';fit.style.left=left.toFixed(2)+'px';fit.style.top=top.toFixed(2)+'px';fit.style.width=bw+'px';fit.style.height=bh+'px';fit.style.transform='scale('+s.toFixed(4)+')';})}
      function payload(artboard, action){const id=artboard.getAttribute('data-spore-artboard-id')||artboard.querySelector('.spore-artboard-code')?.textContent?.trim()||'artboard';const fit=artboard.querySelector(':scope > .spore-artboard-stage > .spore-artboard-fit');const width=fit?Math.max(120,parseFloat(fit.style.getPropertyValue('--artboard-design-width'))||fit.offsetWidth||0):null;const height=fit?Math.max(120,parseFloat(fit.style.getPropertyValue('--artboard-design-height'))||fit.offsetHeight||0):null;return{action,artboardId:id,slotId:id,title:artboard.querySelector('.spore-artboard-title')?.textContent?.trim()||id,summary:artboard.querySelector('.spore-artboard-note')?.textContent?.trim()||'',artboardHtml:fit?String(fit.innerHTML||'').slice(0,60000):'',width,height,location:window.location.pathname+window.location.search}}
      function notify(artboard, action){if(!window.parent||window.parent===window)return;const message={type:'spore-design-artboard-action',source:'spore-design-grapes-board-runtime',artboard:payload(artboard,action),slot:payload(artboard,action)};try{window.parent.postMessage(message,window.location.origin)}catch{window.parent.postMessage(message,'*')}}
      function loadGrapes(){if(window.grapesjs)return Promise.resolve(window.grapesjs);if(grapesLoader)return grapesLoader;grapesLoader=new Promise((resolve,reject)=>{if(!document.querySelector('link[data-spore-grapes-css]')){const link=document.createElement('link');link.rel='stylesheet';link.href='/api/design/grapesjs/grapes.min.css';link.dataset.sporeGrapesCss='true';document.head.appendChild(link)}const script=document.createElement('script');script.src='/api/design/grapesjs/grapes.min.js';script.async=true;script.onload=()=>window.grapesjs?resolve(window.grapesjs):reject(new Error('GrapesJS did not initialize'));script.onerror=()=>reject(new Error('Could not load GrapesJS editor assets'));document.head.appendChild(script)});return grapesLoader}
      function overlay(){let el=document.querySelector('.spore-artboard-fullscreen');if(el)return el;el=document.createElement('div');el.className='spore-artboard-fullscreen';el.hidden=true;el.innerHTML='<div class="spore-artboard-fullbar"><span class="spore-artboard-code" data-full-code></span><div class="spore-artboard-title" data-full-title></div><div class="spore-artboard-fullstatus" data-full-status>Loading editor...</div><button class="spore-artboard-action" type="button" data-full-send-object disabled>Send selected to AI</button><button class="spore-artboard-action" type="button" data-full-apply>Apply</button><button class="spore-artboard-action" type="button" data-full-save>Save</button><button class="spore-artboard-action" type="button" data-full-close>Close</button></div><div class="spore-artboard-fullbody"><aside class="spore-artboard-toolbox" aria-label="Artboard objects and layers"><p class="spore-artboard-toolbox-title">Add Objects</p><div class="spore-artboard-toolgrid"><button class="spore-artboard-tool" type="button" data-add-object="heading">Heading</button><button class="spore-artboard-tool" type="button" data-add-object="text">Text</button><button class="spore-artboard-tool" type="button" data-add-object="button">Button</button><button class="spore-artboard-tool" type="button" data-add-object="card">Card</button><button class="spore-artboard-tool" type="button" data-add-object="rect">Rectangle</button><button class="spore-artboard-tool" type="button" data-add-object="circle">Circle</button><button class="spore-artboard-tool" type="button" data-add-object="image">Image box</button><button class="spore-artboard-tool" type="button" data-add-object="svg">SVG mark</button></div><div class="spore-artboard-layer-panel"><p class="spore-artboard-toolbox-title">Layers</p><div class="spore-artboard-layer-list" data-layer-list></div></div><p class="spore-artboard-selection-note" data-selection-note>Select an object on the canvas or in Layers.</p></aside><div class="spore-artboard-editor-host" data-full-editor></div></div>';document.body.appendChild(el);el.addEventListener('wheel',e=>e.stopPropagation(),{passive:false});el.addEventListener('touchmove',e=>e.stopPropagation(),{passive:false});el.querySelector('[data-full-close]').addEventListener('click',close);el.querySelector('[data-full-apply]').addEventListener('click',()=>applyEdit(false));el.querySelector('[data-full-save]').addEventListener('click',()=>applyEdit(true));el.querySelector('[data-full-send-object]').addEventListener('click',sendSelectedObject);el.querySelectorAll('[data-add-object]').forEach(btn=>btn.addEventListener('click',()=>addObject(btn.getAttribute('data-add-object'))));el.querySelector('[data-layer-list]').addEventListener('click',e=>{const btn=e.target.closest('[data-layer-key]');if(!btn||!active?.editor)return;const cmp=active.layerMap?.get(btn.getAttribute('data-layer-key'));if(cmp){active.editor.select(cmp);updateSelection()}});return el}
      function status(text, bad){if(!active?.ov)return;const el=active.ov.querySelector('[data-full-status]');if(el){el.textContent=text||'';el.style.color=bad?'#dc665f':''}}
      function cleanForEditor(html){const scripts=[];const styles=[];const clean=String(html||'').replace(/<style\\b[^>]*>[\\s\\S]*?<\\/style>/gi,m=>{styles.push(m);return''}).replace(/<script\\b[^>]*>[\\s\\S]*?<\\/script>/gi,m=>{scripts.push(m);return''});return{html:clean,scripts,styles,css:styles.map(styleInner).join('\\n')}}
      function canvasDoc(){try{return active?.editor?.Canvas?.getDocument?.()||null}catch{return null}}
      function scriptInner(raw){const m=String(raw||'').match(/<script\\b[^>]*>([\\s\\S]*?)<\\/script>/i);return m?m[1]:String(raw||'')}
      function scriptSrc(raw){const m=String(raw||'').match(/<script\\b[^>]*\\bsrc\\s*=\\s*(["'])(.*?)\\1/i);return m?m[2]:''}
      function styleInner(raw){const m=String(raw||'').match(/<style\\b[^>]*>([\\s\\S]*?)<\\/style>/i);return m?m[1]:String(raw||'')}
      const toolkitLibs={gsap:{global:'gsap',file:'gsap-3.15.0.min.js'},chartjs:{global:'Chart',file:'chart-4.5.1.umd.min.js'},sortable:{global:'Sortable',file:'sortable-1.15.7.min.js'}};
      function neededToolkitIds(){const code=(active?.scripts||[]).join('\\n').toLowerCase();const ids=[];if(/sporetoolkit\\.when\\s*\\(\\s*['"]gsap['"]|\\bgsap\\b/.test(code))ids.push('gsap');if(/sporetoolkit\\.when\\s*\\(\\s*['"]chartjs['"]|\\bchart\\b|new\\s+chart\\b/.test(code))ids.push('chartjs');if(/sporetoolkit\\.when\\s*\\(\\s*['"]sortable['"]|\\bsortable\\b/.test(code))ids.push('sortable');return Array.from(new Set(ids))}
      function installCanvasToolkit(doc){const win=doc?.defaultView;if(!win)return Promise.resolve(null);const load=(id)=>new Promise((resolve,reject)=>{const lib=toolkitLibs[id];if(!lib)return reject(new Error('Unsupported full-view toolkit: '+id));if(win[lib.global])return resolve(win[lib.global]);if(window[lib.global]){try{win[lib.global]=window[lib.global]}catch{}return resolve(win[lib.global]||window[lib.global])}const existing=doc.querySelector('script[data-spore-fullview-toolkit="'+id+'"]');if(existing){existing.addEventListener('load',()=>resolve(win[lib.global]||window[lib.global]),{once:true});existing.addEventListener('error',()=>reject(new Error('Could not load '+id)),{once:true});return}const s=doc.createElement('script');s.dataset.sporeFullviewToolkit=id;s.src='/api/design/toolkit/'+lib.file;s.onload=()=>resolve(win[lib.global]||window[lib.global]);s.onerror=()=>reject(new Error('Could not load '+id));(doc.head||doc.documentElement).appendChild(s)});const api={libraries:toolkitLibs,get:id=>{const lib=toolkitLibs[id];return lib?(win[lib.global]||window[lib.global]||null):null},when:(id,onReady,onError)=>{const p=load(id);if(typeof onReady==='function')return p.then(onReady,typeof onError==='function'?onError:undefined);return p}};try{win.SporeToolkit=api}catch{}return Promise.all(neededToolkitIds().map(load)).then(()=>api)}
      function canvasFrameStyle(){return'html{margin:0!important;width:100%!important;min-width:100%!important;height:100%!important;min-height:100%!important;overflow:auto!important;}body{margin:0!important;width:100%!important;min-width:100%!important;min-height:100%!important;position:relative!important;overflow:auto!important;}[data-spore-edit-surface]{position:relative!important;box-sizing:border-box!important;margin:0!important;min-height:100%!important;overflow:auto!important;}[data-spore-edit-surface] *{box-sizing:border-box;}svg,img,video,canvas{max-width:100%;}'}
      function fitCanvasZoom(width,height){const host=active?.ov?.querySelector('[data-full-editor]');if(!host||!width||!height)return 100;const pad=36;const fit=Math.min((host.clientWidth-pad)/width,(host.clientHeight-pad)/height,1);return Math.max(8,Math.min(100,Math.floor(Math.max(.05,fit)*100)))}
      function stabilizeCanvasGeometry(){if(!active?.editor)return;const width=Math.max(120,Number(active.width)||1080);const height=Math.max(120,Number(active.height)||810);const zoom=fitCanvasZoom(width,height);try{active.editor.setDevice?.('Spore Artboard')}catch{}try{active.editor.Canvas.setZoom?.(zoom)}catch{}try{active.editor.Canvas.setCoords?.(0,0)}catch{}try{const canvas=active.editor.Canvas.getElement?.();if(canvas){canvas.style.background='transparent';canvas.style.backgroundColor='transparent';canvas.style.overflow='auto'}}catch{}try{const frames=active.editor.Canvas.getFramesEl?.();if(frames){frames.style.background='transparent';frames.style.backgroundColor='transparent';frames.style.transformOrigin='top left';frames.style.minWidth=width+'px';frames.style.minHeight=height+'px'}}catch{}try{const frame=active.editor.Canvas.getFrameEl?.();if(frame){frame.setAttribute('allowtransparency','true');frame.style.width=width+'px';frame.style.height=height+'px';frame.style.minWidth=width+'px';frame.style.minHeight=height+'px';frame.style.background='transparent';frame.style.backgroundColor='transparent';frame.style.transition='none';const wrap=frame.parentElement;if(wrap){wrap.style.width=width+'px';wrap.style.height=height+'px';wrap.style.background='transparent';wrap.style.backgroundColor='transparent';wrap.style.transition='none'}}}catch{}try{const body=active.editor.Canvas.getBody?.();if(body){body.style.margin='0';body.style.width=width+'px';body.style.minWidth=width+'px';body.style.minHeight=height+'px';body.style.height=height+'px';body.style.overflow='auto';body.style.position='relative'}}catch{}try{const doc=canvasDoc();const surface=doc?.querySelector?.('[data-spore-edit-surface]');if(surface){surface.style.width=width+'px';surface.style.minHeight=height+'px';surface.style.height=height+'px';surface.style.margin='0';surface.style.position='relative';surface.style.overflow='auto'}}catch{}return zoom}
      function ensureCanvasChrome(){const doc=canvasDoc();if(!doc)return;let style=doc.getElementById('spore-fullview-canvas-chrome');if(!style){style=doc.createElement('style');style.id='spore-fullview-canvas-chrome';(doc.head||doc.documentElement).appendChild(style)}style.textContent=canvasFrameStyle();let artifactStyle=doc.getElementById('spore-fullview-artboard-css');if(active?.css){if(!artifactStyle){artifactStyle=doc.createElement('style');artifactStyle.id='spore-fullview-artboard-css';(doc.head||doc.documentElement).appendChild(artifactStyle)}artifactStyle.textContent=active.css}stabilizeCanvasGeometry()}
      function replayCssAnimations(doc,root){const base=root&&root.querySelectorAll?root:doc.querySelector('[data-spore-edit-surface]')||doc.body;if(!base)return;const win=doc.defaultView||window;const nodes=[base,...Array.from(base.querySelectorAll('*')).slice(0,700)];for(const el of nodes){let cs;try{cs=win.getComputedStyle(el)}catch{continue}const hasAnim=cs.animationName&&cs.animationName!=='none';if(hasAnim){const prev=el.style.animation;el.style.animation='none';void el.offsetWidth;el.style.animation=prev}}base.querySelectorAll('animate,animateTransform,animateMotion').forEach(el=>{try{el.beginElement?.()}catch{}})}
      function selectedComponentElement(component){try{return component?.view?.el||null}catch{return null}}
      function runPreviewScripts(){const doc=canvasDoc();if(!doc)return Promise.resolve();ensureCanvasChrome();return installCanvasToolkit(doc).then(()=>{replayCssAnimations(doc);doc.querySelectorAll('script[data-spore-fullview-script]').forEach(s=>s.remove());(active?.scripts||[]).forEach((raw,index)=>{const s=doc.createElement('script');s.dataset.sporeFullviewScript=String(index);const src=scriptSrc(raw);if(src){s.src=src;s.async=false}else{s.textContent=scriptInner(raw)};(doc.body||doc.documentElement).appendChild(s)});requestAnimationFrame(()=>replayCssAnimations(doc))}).catch(e=>status('Animation preview warning: '+(e.message||e),true))}
      function replayFullViewAnimation(component){const doc=canvasDoc();if(!doc)return;replayCssAnimations(doc,selectedComponentElement(component));if((active?.scripts||[]).length)runPreviewScripts()}
      function notifyFullState(open){if(!window.parent||window.parent===window||!active)return;const base=payload(active.artboard,open?'full-open':'full-close');const message={type:'spore-design-artboard-full-state',source:'spore-design-grapes-board-runtime',open:!!open,artboard:base,slot:base};try{window.parent.postMessage(message,window.location.origin)}catch{window.parent.postMessage(message,'*')}}
      function sizeFor(fit){return{width:Math.max(120,parseFloat(fit.style.getPropertyValue('--artboard-design-width'))||fit.offsetWidth||1080),height:Math.max(120,parseFloat(fit.style.getPropertyValue('--artboard-design-height'))||fit.offsetHeight||810)}}
      function attr(value){return String(value||'').replace(/[&"'<>]/g,ch=>({'&':'&amp;','"':'&quot;',"'":'&#39;','<':'&lt;','>':'&gt;'}[ch]))}
      function uid(prefix){return prefix+'-'+Math.random().toString(36).slice(2,8)}
      function objectTemplate(kind){const id=uid('spore-object');if(kind==='heading')return'<h1 id="'+id+'" data-spore-object-kind="heading" style="position:absolute;left:80px;top:80px;width:520px;margin:0;color:#1f1d19;font:760 58px/1 Inter,ui-sans-serif,system-ui,sans-serif;letter-spacing:0">New heading</h1>';if(kind==='text')return'<p id="'+id+'" data-spore-object-kind="text" style="position:absolute;left:86px;top:170px;width:440px;margin:0;color:#4d4a43;font:500 24px/1.35 Inter,ui-sans-serif,system-ui,sans-serif">Add supporting copy or notes here.</p>';if(kind==='button')return'<button id="'+id+'" data-spore-object-kind="button" style="position:absolute;left:86px;top:270px;min-width:180px;height:58px;border:0;border-radius:14px;background:#25231f;color:#f7f5ef;font:740 19px/1 Inter,ui-sans-serif,system-ui,sans-serif">Action</button>';if(kind==='card')return'<section id="'+id+'" data-spore-object-kind="card" style="position:absolute;left:80px;top:80px;width:380px;height:230px;padding:28px;border:1px solid rgba(37,35,31,.16);border-radius:24px;background:rgba(255,255,252,.84);box-shadow:0 24px 60px rgba(37,35,31,.12);color:#25231f;font-family:Inter,ui-sans-serif,system-ui,sans-serif"><h2 style="margin:0 0 12px;font-size:30px;line-height:1.05">Card title</h2><p style="margin:0;color:#67675f;font-size:18px;line-height:1.35">Card content or object notes.</p></section>';if(kind==='rect')return'<div id="'+id+'" data-spore-object-kind="rect" style="position:absolute;left:90px;top:90px;width:260px;height:160px;border-radius:22px;background:#d4a574"></div>';if(kind==='circle')return'<div id="'+id+'" data-spore-object-kind="circle" style="position:absolute;left:120px;top:100px;width:180px;height:180px;border-radius:999px;background:#7f9b68"></div>';if(kind==='image')return'<figure id="'+id+'" data-spore-object-kind="image" style="position:absolute;left:90px;top:90px;width:360px;height:240px;margin:0;display:grid;place-items:center;border:2px dashed rgba(37,35,31,.24);border-radius:22px;background:rgba(255,255,252,.46);color:#67675f;font:740 18px/1 Inter,ui-sans-serif,system-ui,sans-serif">Image</figure>';if(kind==='svg')return'<svg id="'+id+'" data-spore-object-kind="svg" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 240" width="100%" height="100%" role="img" aria-label="Vector mark" preserveAspectRatio="xMidYMid meet" style="position:absolute;left:100px;top:90px;width:220px;height:220px;display:block"><circle cx="120" cy="120" r="92" fill="#25231f"/><path d="M78 125h84M120 82v84" fill="none" stroke="#f7f5ef" stroke-width="22" stroke-linecap="round"/></svg>';return objectTemplate('text')}
      function editSurfaceComponent(){if(!active?.editor)return null;const found=active.editor.getWrapper?.().find?.('[data-spore-edit-surface]')||[];return found[0]||active.editor.getWrapper?.()||null}
      function prepareSurfaceComponent(){const surface=editSurfaceComponent();try{surface?.set?.({selectable:false,hoverable:false,draggable:false,droppable:true,copyable:false,removable:false})}catch{}}
      function postParent(message){if(!window.parent||window.parent===window)return;try{window.parent.postMessage(message,window.location.origin)}catch{window.parent.postMessage(message,'*')}}
      function broadcastWorkingCopy(){if(!active?.editor)return;const html=editorOutput();const base=payload(active.artboard,'working-copy');base.html=html;base.artboardHtml=html;base.width=active.width;base.height=active.height;base.engine='grapesjs';postParent({type:'spore-design-artboard-working-copy',source:'spore-design-grapes-board-runtime',artboard:base,slot:base})}
      function queueWorkingCopyBroadcast(){if(workingCopyTimer)clearTimeout(workingCopyTimer);workingCopyTimer=setTimeout(()=>{workingCopyTimer=null;broadcastWorkingCopy()},250)}
      function publishWorkingCopy(){if(!active?.editor)return'';const html=editorOutput();active.fit.innerHTML=html;requestAnimationFrame(fit);broadcastWorkingCopy();return html}
      function addObject(kind){if(!active?.editor)return status('Editor is still loading.',true);const surface=editSurfaceComponent();const html=objectTemplate(kind);let added=[];try{added=surface?.append?surface.append(html):active.editor.addComponents(html)}catch{added=active.editor.addComponents(html)}const cmp=Array.isArray(added)?added[0]:added;if(cmp)active.editor.select(cmp);status('Added '+(objectLabels[kind]||'object')+'.',false);renderLayers();updateSelection()}
      function componentId(component){const attrs=component?.getAttributes?.()||{};return attrs.id||attrs['data-spore-object-id']||component?.getId?.()||component?.ccid||component?.cid||''}
      function componentKind(component){const attrs=component?.getAttributes?.()||{};return attrs['data-spore-object-kind']||component?.get?.('type')||component?.get?.('tagName')||'object'}
      function componentName(component,index){const kind=componentKind(component);const attrs=component?.getAttributes?.()||{};const html=String(component?.toHTML?.()||'').replace(/<[^>]+>/g,' ').replace(/\\s+/g,' ').trim();return String(attrs['aria-label']||attrs.title||attrs.id||objectLabels[kind]||kind||('Layer '+(index+1)))+(html&&!attrs.id?' - '+html.slice(0,34):'')}
      function editableComponents(){if(!active?.editor)return[];const surface=editSurfaceComponent();const out=[];function walk(component,depth){if(!component)return;if(component!==surface)out.push({component,depth});const children=component.components?.().models||[];children.forEach(child=>walk(child,depth+1))}const roots=surface?.components?.().models||[];roots.forEach(child=>walk(child,0));return out.slice(0,120)}
      function selectedEditableComponents(){if(!active?.editor)return[];const raw=typeof active.editor.getSelectedAll==='function'?active.editor.getSelectedAll():(active.editor.getSelected?.()?[active.editor.getSelected()]:[]);const seen=new Set();return raw.filter(component=>{if(!component)return false;const attrs=component.getAttributes?.()||{};if(attrs['data-spore-edit-surface'])return false;const key=component.cid||componentId(component)||String(seen.size);if(seen.has(key))return false;seen.add(key);return true})}
      function renderLayers(){if(!active?.layerList)return;const items=editableComponents();const selectedSet=new Set(selectedEditableComponents());active.layerMap=new Map();if(!items.length){active.layerList.innerHTML='<div class="spore-artboard-selection-note">No editable layers yet.</div>';return}active.layerList.innerHTML=items.map((item,index)=>{const key='layer-'+index+'-'+(item.component.cid||componentId(item.component)||index);active.layerMap.set(key,item.component);const activeClass=selectedSet.has(item.component)?' active':'';const pad=Math.min(18,item.depth*10);return'<button class="spore-artboard-layer'+activeClass+'" type="button" data-layer-key="'+attr(key)+'" style="padding-left:'+(8+pad)+'px"><span class="spore-artboard-layer-index">'+String(index+1).padStart(2,'0')+'</span><span class="spore-artboard-layer-name">'+attr(componentName(item.component,index))+'</span></button>'}).join('')}
      function selectedEditableComponent(){return selectedEditableComponents()[0]||null}
      function selectedObjectPayload(component){const attrs=component.getAttributes?.()||{};const classes=component.getClasses?.()||[];return{objectId:componentId(component),kind:componentKind(component),label:componentName(component,0).slice(0,160),tagName:String(component.get?.('tagName')||''),classes:classes.map(item=>String(item)).slice(0,20),style:component.getStyle?.()||{},attributes:attrs,html:String(component.toHTML?.()||'').slice(0,20000)}}
      function multiObjectPayload(components){const objects=components.map(selectedObjectPayload);if(objects.length<=1)return objects[0]||null;return{objectId:'multi:'+objects.map(o=>o.objectId).filter(Boolean).join(','),kind:'multi-selection',label:objects.length+' selected objects',tagName:'multi-selection',classes:[],attributes:{'data-spore-selected-object-ids':objects.map(o=>o.objectId).filter(Boolean).join(',')},html:objects.map(o=>o.html).join('\\n'),selectedObjects:objects,objectIds:objects.map(o=>o.objectId).filter(Boolean)}}
      function updateSelection(){if(!active?.ov)return;const components=selectedEditableComponents();const component=components[0]||null;const send=active.ov.querySelector('[data-full-send-object]');const note=active.ov.querySelector('[data-selection-note]');if(send)send.disabled=!component;if(note)note.textContent=components.length>1?('Selected: '+components.length+' objects'):component?'Selected: '+componentName(component,0).slice(0,80):'Select an object on the canvas or in Layers.';renderLayers();components.forEach(cmp=>replayFullViewAnimation(cmp))}
      function editorOutput(){if(!active?.editor)return'';const html=String(active.editor.getHtml?.()||'').trim();let css=String(active.editor.getCss?.()||'').trim();if(!css&&active.css)css=active.css;const style=css?'<style data-spore-grapes-edit-css="'+attr(active.id)+'">'+css.replace(/<\\/style/gi,'<\\\\/style')+'</style>\\n':'';return (style+html+(active.scripts.length?'\\n'+active.scripts.join('\\n'):'')).trim()}
      function applyEdit(save){if(!active?.editor)return;const html=publishWorkingCopy();if(!html.trim())return status('Editor returned an empty artboard.',true);status(save?'Saving changes...':'Applied to preview. Save to persist.',false);if(save)notifyEdit(html)}
      function notifyEdit(html){if(!window.parent||window.parent===window)return;const base=payload(active.artboard,'edit-save');base.html=html;base.width=active.width;base.height=active.height;base.engine='grapesjs';const message={type:'spore-design-artboard-edit',source:'spore-design-grapes-board-runtime',artboard:base,slot:base};try{window.parent.postMessage(message,window.location.origin)}catch{window.parent.postMessage(message,'*')}}
      function sendSelectedObject(){const components=selectedEditableComponents();if(!components.length)return status('Select an object first.',true);const currentHtml=publishWorkingCopy();const objects=components.map(selectedObjectPayload);const object=multiObjectPayload(components);const base=payload(active.artboard,'object-edit');base.selectedObject=object;base.object=object;base.selectedObjects=objects;base.objects=objects;base.artboardHtml=currentHtml.slice(0,60000);base.width=active.width;base.height=active.height;base.engine='grapesjs';const message={type:'spore-design-artboard-object-action',source:'spore-design-grapes-board-runtime',artboard:base,slot:base};postParent(message);status((objects.length>1?objects.length+' objects':'Selected object')+' sent to chat context.',false)}
      async function open(artboard){const stage=artboard.querySelector(':scope > .spore-artboard-stage');const fitEl=stage?.querySelector(':scope > .spore-artboard-fit');if(!stage||!fitEl)return;if(active)close();const ov=overlay();const editorHost=ov.querySelector('[data-full-editor]');editorHost.innerHTML='';const info=payload(artboard,'full');const size=sizeFor(fitEl);const source=cleanForEditor(fitEl.innerHTML);active={ov,artboard,stage,fit:fitEl,editor:null,scripts:source.scripts,styles:source.styles,css:source.css,width:size.width,height:size.height,id:info.artboardId,focus:document.activeElement,layerList:ov.querySelector('[data-layer-list]'),layerMap:new Map()};ov.querySelector('[data-full-code]').textContent=info.artboardId;ov.querySelector('[data-full-title]').textContent=info.title;ov.hidden=false;document.body.classList.add('spore-artboard-modal-open');notifyFullState(true);status('Loading GrapesJS editor...',false);try{const grapes=await loadGrapes();if(!active||active.artboard!==artboard)return;const surface='<main data-spore-edit-surface="'+attr(info.artboardId)+'" data-gjs-draggable="false" data-gjs-selectable="false" data-gjs-hoverable="false" style="position:relative;width:'+size.width+'px;min-height:'+size.height+'px;height:'+size.height+'px;overflow:auto;background:inherit;margin:0">'+source.html+'</main>';active.editor=grapes.init({container:editorHost,height:'100%',width:'100%',storageManager:false,fromElement:false,components:surface,style:source.css||'',dragMode:'absolute',selectorManager:{componentFirst:true},panels:{defaults:[]},deviceManager:{default:'spore-artboard',devices:[{id:'spore-artboard',name:'Spore Artboard',width:size.width+'px',height:size.height+'px'}]},canvas:{styles:[],scripts:[],frameStyle:canvasFrameStyle()}});try{if(source.css)active.editor.setStyle?.(source.css)}catch{}try{active.editor.setDragMode?.('absolute')}catch{}try{active.editor.setDevice?.('Spore Artboard')}catch{}active.editor.on?.('component:selected',updateSelection);active.editor.on?.('component:deselected',updateSelection);active.editor.on?.('component:add',()=>{prepareSurfaceComponent();renderLayers();updateSelection();queueWorkingCopyBroadcast()});active.editor.on?.('component:remove',()=>{renderLayers();updateSelection();queueWorkingCopyBroadcast()});active.editor.on?.('component:update',()=>{renderLayers();updateSelection();queueWorkingCopyBroadcast()});active.editor.on?.('load',()=>{ensureCanvasChrome();prepareSurfaceComponent();runPreviewScripts();renderLayers();updateSelection();broadcastWorkingCopy();status('Editing '+info.artboardId+'. Add objects, select layers, then Apply or Save.',false);setTimeout(()=>{ensureCanvasChrome();broadcastWorkingCopy()},80)});renderLayers();updateSelection();runPreviewScripts();ensureCanvasChrome();prepareSurfaceComponent();broadcastWorkingCopy();status('Editing '+info.artboardId+'. Add objects, select layers, then Apply or Save.',false)}catch(e){status(e.message||'Could not start editor.',true)}}
      function close(){if(!active)return;const cur=active;if(workingCopyTimer){clearTimeout(workingCopyTimer);workingCopyTimer=null}notifyFullState(false);active=null;document.body.classList.remove('spore-artboard-modal-open');try{cur.editor?.destroy?.()}catch{}cur.ov.hidden=true;const host=cur.ov.querySelector('[data-full-editor]');if(host)host.innerHTML='';try{cur.focus?.focus?.({preventScroll:true})}catch{}requestAnimationFrame(fit)}
      document.addEventListener('click',e=>{const btn=e.target.closest('[data-spore-artboard-action]');if(!btn)return;const artboard=btn.closest('.spore-artboard');if(!artboard)return;e.preventDefault();e.stopPropagation();const action=btn.getAttribute('data-spore-artboard-action');if(action==='full')open(artboard);else notify(artboard,action)});
      function openById(id,attempt){const artboard=Array.from(document.querySelectorAll('.spore-artboard')).find(el=>String(el.getAttribute('data-spore-artboard-id')||'').trim()===id);if(artboard)return open(artboard);if((attempt||0)<12)setTimeout(()=>openById(id,(attempt||0)+1),80)}
      window.addEventListener('message',e=>{if(e.origin&&e.origin!==window.location.origin)return;const data=e.data||{};if(data.type!=='spore-design-open-artboard-full')return;const id=String(data.artboardId||data.slotId||'').trim();if(!id)return;openById(id,0)});
      window.__sporeFitArtboards=fit;requestAnimationFrame(fit);window.addEventListener('resize',()=>requestAnimationFrame(fit));window.addEventListener('keydown',e=>{if(e.key==='Escape'&&active)close()});
    })();
  `;
}

function renderGrapesBoardProject(projectJson = {}, opts = {}) {
  const project = typeof projectJson === 'string' ? parseJson(projectJson, {}) : plainObject(projectJson);
  const board = plainObject(project.spore?.board);
  const artboards = artboardsFromProjectData(project);
  const title = String(board.title || opts.title || 'Design board').trim() || 'Design board';
  const summary = String(board.summary || opts.summary || '').trim();
  const layoutMode = enumValue(board.layoutMode || opts.layoutMode, DESIGN_LAYOUT_MODES, 'options');
  const artboardHtml = artboards.map(artboard => {
    const ratioValue = slotAspectRatioValue(artboard.aspectRatio) || 4 / 3;
    const gridWidth = ratioValue >= 1.35 ? 520 : (ratioValue <= .85 ? 280 : 320);
    const artboardCss = Array.from(new Set([
      artboard.css,
      ...(artboard.objects || []).map(object => object.css),
    ].map(value => String(value || '').trim()).filter(Boolean))).join('\n');
    const artboardJs = Array.from(new Set([
      artboard.js,
      ...(artboard.objects || []).map(object => object.js),
    ].map(value => String(value || '').trim()).filter(Boolean))).join('\n');
    const objects = (artboard.objects || []).map(renderBoardObject).join('\n');
    const artboardAssets = [
      inlineArtboardCss(artboard.id, artboardCss),
      objects || '<div class="spore-object spore-object-html" style="position:absolute;inset:24px;display:grid;place-items:center;border:1px dashed currentColor;opacity:.65">Empty artboard</div>',
      inlineArtboardJs(artboard.id, artboardJs),
    ].filter(Boolean).join('\n');
    return `<article class="spore-artboard" data-spore-artboard-id="${escapeHtml(artboard.id)}" style="--artboard-grid-min:${gridWidth}px">
      <div class="spore-artboard-bar"><span class="spore-artboard-code">${escapeHtml(artboard.id)}</span><h2 class="spore-artboard-title">${escapeHtml(artboard.title || artboard.id)}</h2><div class="spore-artboard-actions"><button class="spore-artboard-action" type="button" data-spore-artboard-action="select">Select</button><button class="spore-artboard-action" type="button" data-spore-artboard-action="requeue">Requeue</button></div></div>
      <div class="spore-artboard-stage" data-artboard-ratio="${escapeHtml(ratioValue.toFixed(6))}" style="--artboard-aspect:${escapeHtml(artboard.aspectRatio)}"><div class="spore-artboard-stage-actions"><button class="spore-artboard-action spore-artboard-full-action" type="button" data-spore-artboard-action="full">Full view</button></div><div class="spore-artboard-fit" style="--artboard-design-width:${Number(artboard.width) || 1080}px;--artboard-design-height:${Number(artboard.height) || 810}px">${artboardAssets}</div></div>
      <p class="spore-artboard-note">${artboard.summary ? escapeHtml(artboard.summary) : '&nbsp;'}</p>
    </article>`;
  }).join('\n');
  const html = `<main class="spore-grapes-board" data-spore-engine="${DESIGN_ENGINE_GRAPES}" data-layout="${escapeHtml(layoutMode)}" data-artboard-count="${artboards.length}">
    <header class="spore-grapes-header"><p class="spore-grapes-kicker">Persona Design Board</p><h1>${escapeHtml(title)}</h1>${summary ? `<p class="spore-grapes-summary">${escapeHtml(summary)}</p>` : ''}</header>
    <section class="spore-artboard-grid" aria-label="${escapeHtml(title)} artboards">${artboardHtml}</section>
  </main>`;
  const css = [
    grapesBoardRuntimeCss(opts),
    ...(Array.isArray(project.styles) ? project.styles.map(style => typeof style === 'string' ? style : '').filter(Boolean) : []),
    ...artboards.map(artboard => artboard.css).filter(Boolean),
    ...artboards.flatMap(artboard => (artboard.objects || []).map(object => object.css).filter(Boolean)),
  ].join('\n');
  const js = [
    grapesBoardRuntimeJs(),
    ...artboards.map(artboard => artboard.js).filter(Boolean),
    ...artboards.flatMap(artboard => (artboard.objects || []).map(object => object.js).filter(Boolean)),
  ].join('\n');
  return { html, css, js, artboards };
}

function buildGrapesBoardArtifact(input = {}, artboards = null) {
  const projectJson = normalizeGrapesProjectData(input, artboards);
  const rendered = renderGrapesBoardProject(projectJson);
  const normalizedArtboards = rendered.artboards;
  return {
    ...input,
    projectJson,
    html: rendered.html,
    css: `${rendered.css}\n${String(input.css || '')}`.trim(),
    js: `${rendered.js}\n${String(input.js || '')}`.trim(),
    canvasTitle: projectJson.spore?.board?.title || input.canvasTitle || input.title,
    metadata: {
      ...plainObject(input.metadata),
      engine: DESIGN_ENGINE_GRAPES,
      boardSchemaVersion: DESIGN_BOARD_SCHEMA_VERSION,
      canvasTitle: projectJson.spore?.board?.title || input.canvasTitle || input.title || 'Design board',
      artboardCount: normalizedArtboards.length,
      artboardIds: normalizedArtboards.map(artboard => artboard.id),
      artboards: normalizedArtboards,
      layoutMode: projectJson.spore?.board?.layoutMode || input.layoutMode || 'options',
    },
  };
}

function normalizeArtifactToolInput(input = {}) {
  const next = { ...plainObject(input) };

  if (next.title == null && next.artifactTitle != null) next.title = next.artifactTitle;
  if (next.title == null && next.artifact_title != null) next.title = next.artifact_title;
  if (next.canvasTitle == null && next.canvasName != null) next.canvasTitle = next.canvasName;
  if (next.canvasTitle == null && next.canvas_title != null) next.canvasTitle = next.canvas_title;

  const artifactType = String(next.artifactType || next.artifact_type || '').trim();
  if (artifactType.includes('/')) {
    const parts = artifactType.split('/').map(part => part.trim()).filter(Boolean);
    const type = parts.find(part => DESIGN_ARTIFACT_TYPES.has(part));
    const mode = parts.find(part => DESIGN_LAYOUT_MODES.has(part));
    if (type) next.artifactType = type;
    if (mode && !next.layoutMode) next.layoutMode = mode;
  } else if (next.artifactType == null && next.artifact_type != null) {
    next.artifactType = next.artifact_type;
  }

  const layoutMode = String(next.layoutMode || next.layout_mode || '').trim();
  if (layoutMode === 'board') {
    next.layoutMode = 'options';
  } else if (layoutMode.includes('/')) {
    const mode = layoutMode.split('/').map(part => part.trim()).find(part => DESIGN_LAYOUT_MODES.has(part));
    if (mode) next.layoutMode = mode;
  } else if (next.layoutMode == null && next.layout_mode != null) {
    next.layoutMode = next.layout_mode;
  }

  if (!Array.isArray(next.slots) && next.slots && typeof next.slots === 'object') {
    const entries = Object.entries(plainObject(next.slots));
    if (entries.length && entries.every(([, value]) => value && typeof value === 'object' && !Array.isArray(value))) {
      next.slots = entries.map(([label, value]) => ({ id: label, label, ...plainObject(value) }));
    } else if (entries.length) {
      next.__invalidDesignSlots = true;
    }
  }

  return next;
}

function assertArtifactSlotsHaveHtml(slots) {
  if (!Array.isArray(slots) || !slots.length) return;
  const missing = slots
    .map((slot, idx) => {
      const source = plainObject(slot);
      const label = String(source.label || source.id || source.title || `slot ${idx + 1}`).trim();
      const html = String(source.html || source.content || '').trim();
      return html ? null : label;
    })
    .filter(Boolean)
    .slice(0, 8);
  if (missing.length) {
    throw new Error(`create_design_artifact/revise_design_artifact stores supplied preview code only. Every slot must include slot.html; missing HTML for ${missing.join(', ')}. For option-heavy work, call draft_design_slots first, review its returned slot fragments, then pass those slots to create_design_artifact or revise_design_artifact.`);
  }
}

function looksLikeComparativeDesignBoard(input = {}) {
  const metadata = plainObject(input.metadata);
  const artifactType = enumValue(input.artifactType || metadata.artifactType, DESIGN_ARTIFACT_TYPES, 'board');
  if (artifactType !== 'board') return false;
  const defaultLayout = artifactType === 'prototype' || artifactType === 'brief' ? 'single' : 'options';
  const layoutMode = enumValue(input.layoutMode || metadata.layoutMode, DESIGN_LAYOUT_MODES, defaultLayout);
  if (['single', 'options'].includes(layoutMode) && (boundedInt(input.variantCount ?? metadata.variantCount) || 0) > 1) return true;
  if (layoutMode === 'single' && (boundedInt(input.stateCount ?? metadata.stateCount) || 0) > 1) return true;

  const haystack = [
    input.title,
    input.canvasTitle,
    input.summary,
    input.changeSummary,
    metadata.canvasTitle,
    input.html,
  ].map(value => String(value || '').toLowerCase()).join(' ');

  if (/\b(single|one)\s+(?:finished|final|focused|bespoke|custom)\s+(?:page|surface|prototype|composition|screen)\b/.test(haystack)) return false;
  if (/\b(?:one-off|working prototype|interactive demo|focused asset|single asset)\b/.test(haystack)) return false;

  return ['single', 'options'].includes(layoutMode) &&
    /\b(?:option|options|variant|variants|direction|directions|concept|concepts|state|states|step|steps|flow|storyboard|slide|slides|deck|screen|screens|artboard|artboards|compare|comparison|pricing|price|tier|tiers|plan|plans|estimator|capability|matrix|decision path)\b/.test(haystack);
}

function mergeDesignSlots(existingSlots, nextSlots, input = {}) {
  const existing = normalizeDesignSlots(existingSlots, input);
  const updates = normalizeDesignSlots(nextSlots, input);
  const byId = new Map(existing.map(slot => [slot.id.toLowerCase(), slot]));
  const order = existing.map(slot => slot.id.toLowerCase());
  for (const update of updates) {
    const key = update.id.toLowerCase();
    if (!byId.has(key)) order.push(key);
    byId.set(key, { ...(byId.get(key) || {}), ...update });
  }
  return order.map(key => byId.get(key)).filter(Boolean).slice(0, 60);
}

function standardSlotCanvasCss() {
  return `
    .spore-design-slot-canvas {
      --spore-slot-ink: #25231f;
      --spore-slot-soft: #67675f;
      --spore-slot-muted: #6f7068;
      --spore-slot-border: rgba(40, 45, 36, .16);
      --spore-slot-border-soft: rgba(40, 45, 36, .09);
      --spore-slot-inverse-bg: #25231f;
      --spore-slot-inverse-ink: #f7f5ef;
      --spore-slot-card-bg: rgba(255, 255, 252, .82);
      --spore-slot-stage-bg: linear-gradient(180deg, rgba(255,255,255,.76), rgba(238,241,232,.78)), radial-gradient(circle at 18% 20%, rgba(133, 162, 116, .12), transparent 38%);
      --spore-slot-bar-bg: rgba(255, 255, 252, .42);
      --spore-slot-note-bg: rgba(255, 255, 252, .32);
      box-sizing: border-box;
      min-height: 100vh;
      width: 100%;
      padding: clamp(18px, 3vw, 42px);
      background: transparent;
      background-color: transparent;
      color: var(--spore-slot-ink);
      font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    }
    @media (prefers-color-scheme: dark) {
      .spore-design-slot-canvas {
        --spore-slot-ink: #f1ead9;
        --spore-slot-soft: #b8a285;
        --spore-slot-muted: #8f8677;
        --spore-slot-border: rgba(241, 234, 217, .18);
        --spore-slot-border-soft: rgba(241, 234, 217, .1);
        --spore-slot-inverse-bg: #f1ead9;
        --spore-slot-inverse-ink: #25231f;
        --spore-slot-card-bg: rgba(54, 50, 44, .74);
        --spore-slot-stage-bg: linear-gradient(180deg, rgba(44, 41, 37, .8), rgba(35, 33, 30, .84)), radial-gradient(circle at 18% 20%, rgba(212, 165, 116, .12), transparent 42%);
        --spore-slot-bar-bg: rgba(42, 39, 35, .78);
        --spore-slot-note-bg: rgba(42, 39, 35, .58);
      }
    }
    .spore-canvas-header {
      max-width: 1380px;
      margin: 0 auto clamp(14px, 2vw, 24px);
      display: grid;
      gap: 6px;
    }
    .spore-canvas-kicker {
      margin: 0;
      color: var(--spore-slot-soft);
      font-size: 12px;
      line-height: 1.35;
      text-transform: uppercase;
      letter-spacing: 0;
      font-weight: 700;
    }
    .spore-canvas-header h1 {
      margin: 0;
      max-width: 980px;
      color: var(--spore-slot-ink);
      font-size: 42px;
      line-height: 1;
      letter-spacing: 0;
      font-weight: 720;
    }
    .spore-canvas-summary {
      margin: 0;
      max-width: 860px;
      color: var(--spore-slot-soft);
      font-size: 15px;
      line-height: 1.45;
    }
    .spore-slot-grid {
      max-width: 1380px;
      margin: 0 auto;
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(min(var(--slot-grid-min, 320px), 100%), 1fr));
      gap: clamp(12px, 1.6vw, 20px);
      align-items: start;
    }
    .spore-design-slot-canvas[data-slot-frame="presentation"] .spore-slot-grid {
      max-width: 1500px;
    }
    .spore-slot {
      min-width: 0;
      border: 1px solid var(--spore-slot-border);
      border-radius: 8px;
      background: var(--spore-slot-card-bg);
      box-shadow: none;
      overflow: hidden;
    }
    .spore-slot-bar {
      display: grid;
      grid-template-columns: auto minmax(0, 1fr) auto;
      gap: 8px;
      align-items: center;
      padding: 9px 10px;
      border-bottom: 1px solid var(--spore-slot-border-soft);
      background: var(--spore-slot-bar-bg);
    }
    .spore-slot-actions {
      display: flex;
      align-items: center;
      justify-content: flex-end;
      gap: 5px;
      min-width: 0;
    }
    .spore-slot-code {
      display: inline-grid;
      place-items: center;
      min-width: 34px;
      min-height: 24px;
      padding: 0 7px;
      border-radius: 5px;
      background: var(--spore-slot-inverse-bg);
      color: var(--spore-slot-inverse-ink);
      font-size: 12px;
      font-weight: 750;
      line-height: 1;
    }
    .spore-slot-title {
      margin: 0;
      min-width: 0;
      color: var(--spore-slot-ink);
      font-size: 13px;
      line-height: 1.25;
      font-weight: 700;
      overflow-wrap: anywhere;
    }
    .spore-slot-action,
    .spore-slot-enlarge {
      appearance: none;
      border: 1px solid var(--spore-slot-border);
      border-radius: 5px;
      background: transparent;
      background-color: transparent;
      color: var(--spore-slot-muted);
      cursor: pointer;
      font: 700 11px/1 Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      min-height: 24px;
      padding: 0 8px;
      white-space: nowrap;
    }
    .spore-slot-action[data-spore-slot-action="select"] {
      border-color: color-mix(in srgb, var(--spore-slot-border) 70%, var(--spore-slot-inverse-bg));
      color: var(--spore-slot-ink);
    }
    .spore-slot-enlarge:hover,
    .spore-slot-enlarge:focus-visible,
    .spore-slot-action:hover,
    .spore-slot-action:focus-visible {
      border-color: var(--spore-slot-border);
      background: var(--spore-slot-inverse-bg);
      color: var(--spore-slot-inverse-ink);
      outline: none;
    }
    .spore-slot-stage {
      position: relative;
      display: grid;
      place-items: center;
      min-height: 180px;
      aspect-ratio: var(--slot-aspect, 4 / 3);
      padding: 18px;
      overflow: hidden;
      background: var(--spore-slot-stage-bg);
      isolation: isolate;
    }
    .spore-slot-stage[data-fit="cover"] { padding: 0; }
    .spore-slot-stage[data-fit="none"] { overflow: auto; place-items: start; }
    .spore-slot-fit {
      width: 100%;
      height: 100%;
      max-width: 100%;
      max-height: 100%;
      min-width: 0;
      min-height: 0;
      display: grid;
      place-items: center;
      transform-origin: center center;
    }
    .spore-slot-stage[data-fit="none"] .spore-slot-fit {
      max-width: none;
      max-height: none;
      transform: none !important;
    }
    .spore-slot-stage[data-frame="presentation"] .spore-slot-fit,
    .spore-slot-stage[data-frame="design"] .spore-slot-fit {
      width: var(--slot-design-width, 1280px);
      height: var(--slot-design-height, 720px);
      max-width: none;
      max-height: none;
      justify-self: start;
      align-self: start;
      transform-origin: top left;
    }
    .spore-slot-stage[data-frame="presentation"] .spore-slot-fit > *,
    .spore-slot-stage[data-frame="design"] .spore-slot-fit > * {
      box-sizing: border-box;
      width: 100% !important;
      height: 100% !important;
      max-width: none !important;
      max-height: none !important;
    }
    .spore-slot-fit > svg,
    .spore-slot-fit > img,
    .spore-slot-fit > canvas,
    .spore-slot-fit > video {
      display: block;
      max-width: 100%;
      max-height: 100%;
      width: auto;
      height: auto;
    }
    .spore-slot-stage[data-frame="presentation"] .spore-slot-fit > *,
    .spore-slot-stage[data-frame="design"] .spore-slot-fit > * {
      box-sizing: border-box;
      width: 100% !important;
      height: 100% !important;
      max-width: none !important;
      max-height: none !important;
    }
    .spore-slot-note {
      margin: 0;
      min-height: 34px;
      padding: 9px 10px 10px;
      color: var(--spore-slot-muted);
      font-size: 12px;
      line-height: 1.4;
      border-top: 1px solid var(--spore-slot-border-soft);
      background: var(--spore-slot-note-bg);
    }
    .spore-slot-empty {
      color: var(--spore-slot-muted);
      font-size: 13px;
      border: 1px dashed var(--spore-slot-border);
      border-radius: 8px;
      padding: 14px 16px;
    }
    .spore-slot-fullscreen[hidden] {
      display: none !important;
    }
    .spore-slot-fullscreen {
      position: fixed;
      inset: 0;
      z-index: 2147483000;
      display: grid;
      grid-template-rows: auto minmax(0, 1fr);
      background: transparent;
      background-color: transparent;
      color: var(--spore-slot-ink);
      font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    }
    .spore-slot-fullbar {
      min-width: 0;
      display: grid;
      grid-template-columns: auto minmax(0, 1fr) auto;
      gap: 10px;
      align-items: center;
      padding: 12px 14px;
      border-bottom: 1px solid var(--spore-slot-border-soft);
      background: transparent;
      background-color: transparent;
    }
    .spore-slot-fulltitle {
      min-width: 0;
      color: var(--spore-slot-ink);
      font-size: 14px;
      font-weight: 750;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .spore-slot-close {
      appearance: none;
      border: 1px solid var(--spore-slot-border);
      border-radius: 6px;
      background: var(--spore-slot-inverse-bg);
      color: var(--spore-slot-inverse-ink);
      cursor: pointer;
      font: 750 12px/1 Inter, ui-sans-serif, system-ui, sans-serif;
      min-height: 30px;
      padding: 0 11px;
    }
    .spore-slot-fullbody {
      min-width: 0;
      min-height: 0;
      display: grid;
      place-items: center;
      padding: 18px;
      overflow: auto;
    }
    .spore-slot-fullbody > .spore-slot-stage {
      box-shadow: none;
      border: 1px solid var(--spore-slot-border);
      border-radius: 10px;
    }
    body.spore-slot-modal-open {
      overflow: hidden;
    }
    @media (max-width: 720px) {
      .spore-design-slot-canvas { padding: 14px; }
      .spore-canvas-header h1 { font-size: 30px; }
      .spore-canvas-summary { font-size: 13px; }
      .spore-slot-grid { grid-template-columns: 1fr; }
      .spore-slot-stage { min-height: 160px; padding: 12px; }
    }
  `;
}

function standardSlotCanvasJs() {
  return slotPreviewRuntimeJs();
}

function slotPreviewRuntimeJs() {
  return `
    (() => {
      if (window.__sporeSlotPreviewRuntimeInstalled) {
        requestAnimationFrame(() => {
          if (typeof window.__sporeFitSlots === 'function') window.__sporeFitSlots();
        });
        return;
      }
      window.__sporeSlotPreviewRuntimeInstalled = true;
      let activeSlotView = null;

      function parseSlotRatio(stage) {
        const attr = stage.getAttribute('data-slot-ratio');
        const raw = attr || stage.style.getPropertyValue('--slot-aspect') || getComputedStyle(stage).getPropertyValue('--slot-aspect') || '4 / 3';
        const text = String(raw || '').trim();
        if (/^[0-9.]+\\s*\\/\\s*[0-9.]+$/.test(text)) {
          const parts = text.split('/').map(part => parseFloat(part));
          if (parts[0] > 0 && parts[1] > 0) return parts[0] / parts[1];
        }
        const numeric = parseFloat(text);
        return Number.isFinite(numeric) && numeric > 0 ? numeric : 4 / 3;
      }

      function ensureSlotOverlay() {
        let overlay = document.querySelector('.spore-slot-fullscreen');
        if (overlay) return overlay;
        overlay = document.createElement('div');
        overlay.className = 'spore-slot-fullscreen';
        overlay.hidden = true;
        overlay.setAttribute('role', 'dialog');
        overlay.setAttribute('aria-modal', 'true');
        overlay.innerHTML = '<div class="spore-slot-fullbar"><span class="spore-slot-code" data-slot-full-code></span><div class="spore-slot-fulltitle" data-slot-full-title></div><button class="spore-slot-close" type="button" data-slot-close>Close</button></div><div class="spore-slot-fullbody" data-slot-fullbody></div>';
        document.body.appendChild(overlay);
        overlay.querySelector('[data-slot-close]').addEventListener('click', closeSlotView);
        overlay.addEventListener('click', event => {
          if (event.target === overlay) closeSlotView();
        });
        return overlay;
      }

      function sizeActiveSlotView() {
        if (!activeSlotView) return;
        const body = activeSlotView.overlay.querySelector('[data-slot-fullbody]');
        const stage = activeSlotView.stage;
        const bodyRect = body.getBoundingClientRect();
        const availableWidth = Math.max(240, bodyRect.width - 28);
        const availableHeight = Math.max(180, bodyRect.height - 28);
        const ratio = parseSlotRatio(stage);
        const width = Math.min(availableWidth, availableHeight * ratio);
        const height = Math.min(availableHeight, width / ratio);
        stage.style.width = width.toFixed(2) + 'px';
        stage.style.height = height.toFixed(2) + 'px';
        stage.style.maxWidth = '100%';
        stage.style.maxHeight = '100%';
        stage.style.minHeight = '0';
        stage.style.aspectRatio = ratio.toFixed(6) + ' / 1';
        requestAnimationFrame(fitSporeSlots);
      }

      function openSlotView(slot) {
        const stage = slot.querySelector(':scope > .spore-slot-stage');
        if (!stage) return;
        if (activeSlotView) closeSlotView();
        const overlay = ensureSlotOverlay();
        const body = overlay.querySelector('[data-slot-fullbody]');
        const code = slot.querySelector('.spore-slot-code')?.textContent?.trim() || slot.getAttribute('data-slot') || 'Slot';
        const title = slot.querySelector('.spore-slot-title')?.textContent?.trim() || 'Full view';
        overlay.querySelector('[data-slot-full-code]').textContent = code;
        overlay.querySelector('[data-slot-full-title]').textContent = title;
        activeSlotView = {
          overlay,
          stage,
          parent: stage.parentNode,
          nextSibling: stage.nextSibling,
          cssText: stage.style.cssText,
          focus: document.activeElement,
        };
        stage.setAttribute('data-spore-expanded', 'true');
        body.appendChild(stage);
        overlay.hidden = false;
        document.body.classList.add('spore-slot-modal-open');
        sizeActiveSlotView();
        overlay.querySelector('[data-slot-close]').focus({ preventScroll: true });
      }

      function closeSlotView() {
        if (!activeSlotView) return;
        const current = activeSlotView;
        activeSlotView = null;
        current.stage.removeAttribute('data-spore-expanded');
        current.stage.style.cssText = current.cssText;
        if (current.nextSibling && current.nextSibling.parentNode === current.parent) {
          current.parent.insertBefore(current.stage, current.nextSibling);
        } else {
          current.parent.appendChild(current.stage);
        }
        current.overlay.hidden = true;
        document.body.classList.remove('spore-slot-modal-open');
        if (current.focus && typeof current.focus.focus === 'function') {
          try { current.focus.focus({ preventScroll: true }); } catch {}
        }
        requestAnimationFrame(fitSporeSlots);
      }

      function slotText(slot, selector, fallback) {
        return slot.querySelector(selector)?.textContent?.replace(/\\s+/g, ' ')?.trim() || fallback || '';
      }

      function slotPayload(slot, action) {
        const slotId = slotText(slot, '.spore-slot-code', slot.getAttribute('data-slot') || 'slot');
        return {
          action,
          slotId,
          title: slotText(slot, '.spore-slot-title', slotId),
          summary: slotText(slot, '.spore-slot-note', ''),
          location: window.location.pathname + window.location.search,
        };
      }

      function notifySlotAction(slot, action) {
        if (!window.parent || window.parent === window) return;
        const message = {
          type: 'spore-design-slot-action',
          source: 'spore-design-slot-runtime',
          slot: slotPayload(slot, action),
        };
        try {
          window.parent.postMessage(message, window.location.origin);
        } catch {
          window.parent.postMessage(message, '*');
        }
      }

      function ensureActionButton(actions, action, label, extraClass) {
        let button = actions.querySelector('[data-spore-slot-action="' + action + '"]');
        if (!button && action === 'full') button = actions.querySelector('.spore-slot-enlarge');
        if (!button) {
          button = document.createElement('button');
          button.type = 'button';
          button.textContent = label;
          actions.appendChild(button);
        }
        button.type = 'button';
        button.textContent = button.textContent?.trim() || label;
        button.dataset.sporeSlotAction = action;
        button.classList.add('spore-slot-action');
        if (extraClass) button.classList.add(extraClass);
        return button;
      }

      function installSlotButtons() {
        document.querySelectorAll('.spore-slot').forEach(slot => {
          const bar = slot.querySelector(':scope > .spore-slot-bar');
          const stage = slot.querySelector(':scope > .spore-slot-stage');
          if (!bar || !stage) return;
          const code = slot.querySelector('.spore-slot-code')?.textContent?.trim() || slot.getAttribute('data-slot') || 'slot';
          let actions = bar.querySelector(':scope > .spore-slot-actions');
          if (!actions) {
            actions = document.createElement('div');
            actions.className = 'spore-slot-actions';
            Array.from(bar.querySelectorAll(':scope > button')).forEach(button => actions.appendChild(button));
            bar.appendChild(actions);
          }
          const fullButton = ensureActionButton(actions, 'full', 'Full view', 'spore-slot-enlarge');
          const selectButton = ensureActionButton(actions, 'select', 'Select');
          const requeueButton = ensureActionButton(actions, 'requeue', 'Requeue');
          fullButton.setAttribute('aria-label', 'Open ' + code + ' in full view');
          selectButton.setAttribute('aria-label', 'Select ' + code + ' for chat');
          requeueButton.setAttribute('aria-label', 'Requeue ' + code + ' through the design agent');
          [
            [fullButton, 'full'],
            [selectButton, 'select'],
            [requeueButton, 'requeue'],
          ].forEach(([button, action]) => {
            if (button.dataset.sporeSlotBound === 'true') return;
            button.dataset.sporeSlotBound = 'true';
            button.addEventListener('click', event => {
              event.preventDefault();
              event.stopPropagation();
              if (action === 'full') openSlotView(slot);
              else notifySlotAction(slot, action);
            });
          });
        });
      }

      function fitSporeSlots() {
        installSlotButtons();
        document.querySelectorAll('.spore-slot-stage[data-fit="contain"], .spore-slot-stage:not([data-fit])').forEach(stage => {
          const fit = stage.querySelector(':scope > .spore-slot-fit');
          if (!fit) return;
          fit.style.transform = 'none';
          const child = fit.firstElementChild;
          if (!child) return;
          const stageStyle = getComputedStyle(stage);
          const padX = (parseFloat(stageStyle.paddingLeft) || 0) + (parseFloat(stageStyle.paddingRight) || 0);
          const padY = (parseFloat(stageStyle.paddingTop) || 0) + (parseFloat(stageStyle.paddingBottom) || 0);
          const availableWidth = Math.max(1, stage.clientWidth - padX);
          const availableHeight = Math.max(1, stage.clientHeight - padY);
          const frameRect = (stage.dataset.frame === 'presentation' || stage.dataset.frame === 'design' ? fit : child).getBoundingClientRect();
          if (!availableWidth || !availableHeight || !frameRect.width || !frameRect.height) return;
          const scale = Math.min(1, availableWidth / frameRect.width, availableHeight / frameRect.height);
          const safeScale = Math.max(.05, scale);
          if (stage.dataset.frame === 'presentation' || stage.dataset.frame === 'design') {
            const tx = Math.max(0, (availableWidth - frameRect.width * safeScale) / 2);
            const ty = Math.max(0, (availableHeight - frameRect.height * safeScale) / 2);
            fit.style.transformOrigin = 'top left';
            fit.style.transform = 'translate(' + tx.toFixed(2) + 'px, ' + ty.toFixed(2) + 'px) scale(' + safeScale.toFixed(4) + ')';
          } else {
            fit.style.transformOrigin = 'center center';
            fit.style.transform = 'scale(' + safeScale.toFixed(4) + ')';
          }
        });
      }
      window.__sporeFitSlots = fitSporeSlots;
      requestAnimationFrame(fitSporeSlots);
      window.addEventListener('resize', () => {
        sizeActiveSlotView();
        requestAnimationFrame(fitSporeSlots);
      });
      window.addEventListener('keydown', event => {
        if (event.key === 'Escape' && activeSlotView) closeSlotView();
      });
    })();
  `;
}

function buildSlotCanvasArtifact(input = {}, slots = []) {
  const title = String(input.canvasTitle || input.title || 'Design options').trim() || 'Design options';
  const summary = String(input.summary || input.canvasSummary || '').trim();
  const kicker = String(input.kicker || 'Persona Design Canvas').trim();
  const hasPresentationSlots = slots.some(slot => slotFrameMode(slot, input) === 'presentation');
  const hasDesignSlots = slots.some(slot => slotFrameMode(slot, input) === 'design');
  const canvasFrame = hasPresentationSlots ? 'presentation' : (hasDesignSlots ? 'design' : 'standard');
  const layoutMode = String(input.layoutMode || input.metadata?.layoutMode || '').trim();
  const gridMin = slotGridMinWidth(slots, canvasFrame);
  const slotHtml = slots.map(slot => {
    const body = slot.html || '<div class="spore-slot-empty">Slot ready</div>';
    const titleHtml = slot.title ? escapeHtml(slot.title) : '&nbsp;';
    const note = slot.summary ? escapeHtml(slot.summary) : '&nbsp;';
    const frame = slotFrameMode(slot, input);
    const frameAttr = frame !== 'standard' ? ` data-frame="${escapeHtml(frame)}"` : '';
    const frameStyle = slotFrameStyleVars(slot, frame);
    const ratioValue = slotAspectRatioValue(slot.aspectRatio) || (4 / 3);
    return `<article class="spore-slot" data-slot="${escapeHtml(slot.label)}">
      <div class="spore-slot-bar"><span class="spore-slot-code">${escapeHtml(slot.label)}</span><h2 class="spore-slot-title">${titleHtml}</h2><div class="spore-slot-actions"><button class="spore-slot-action" type="button" data-spore-slot-action="select" aria-label="Select ${escapeHtml(slot.label)} for chat">Select</button><button class="spore-slot-action" type="button" data-spore-slot-action="requeue" aria-label="Requeue ${escapeHtml(slot.label)} through the design agent">Requeue</button><button class="spore-slot-action spore-slot-enlarge" type="button" data-spore-slot-action="full" aria-label="Open ${escapeHtml(slot.label)} in full view">Full view</button></div></div>
      <div class="spore-slot-stage"${frameAttr} data-fit="${escapeHtml(slot.fit)}" data-slot-ratio="${escapeHtml(ratioValue.toFixed(6))}" style="--slot-aspect:${escapeHtml(slot.aspectRatio)};${escapeHtml(frameStyle)}"><div class="spore-slot-fit">${body}</div></div>
      <p class="spore-slot-note">${note}</p>
    </article>`;
  }).join('\n');
  return {
    ...input,
    canvasTitle: title,
    slotCount: slots.length,
    slots,
    html: `<main class="spore-design-slot-canvas" data-slot-count="${slots.length}" data-slot-frame="${escapeHtml(canvasFrame)}"${layoutMode ? ` data-layout="${escapeHtml(layoutMode)}"` : ''}>
      <header class="spore-canvas-header">
        <p class="spore-canvas-kicker">${escapeHtml(kicker)}</p>
        <h1>${escapeHtml(title)}</h1>
        ${summary ? `<p class="spore-canvas-summary">${escapeHtml(summary)}</p>` : ''}
      </header>
      <section class="spore-slot-grid" style="--slot-grid-min:${gridMin}px" aria-label="${escapeHtml(title)} slots">
        ${slotHtml}
      </section>
    </main>`,
    css: `${standardSlotCanvasCss()}\n${String(input.css || '')}`,
    js: `${standardSlotCanvasJs()}\n${String(input.js || '')}`,
    metadata: {
      ...plainObject(input.metadata),
      slotCanvas: true,
      canvasTitle: title,
      slotCount: slots.length,
      slotIds: slots.map(slot => slot.label),
      slots,
    },
  };
}

function prepareArtifactInput(input = {}, existingMetadata = null) {
  const normalizedInput = normalizeArtifactToolInput(input);
  const metadata = plainObject(normalizedInput.metadata);
  if (normalizedInput.projectJson || normalizedInput.projectData || normalizedInput.grapesProject || Array.isArray(normalizedInput.artboards)) {
    return buildGrapesBoardArtifact({ ...normalizedInput, metadata }, normalizedInput.artboards || null);
  }
  const suppliedSlots = Array.isArray(normalizedInput.slots) ? normalizedInput.slots : (Array.isArray(metadata.slots) ? metadata.slots : null);
  if (normalizedInput.__invalidDesignSlots) {
    throw new Error('slots must be an array of slot objects with html, or an object whose values include html. This tool does not generate designs from an instructions-only slots map; call draft_design_slots first and pass its returned slots.');
  }
  if (!suppliedSlots && normalizedInput.artifactId && existingMetadata?.slotCanvas && String(normalizedInput.html || '').trim() && !/spore-design-slot-canvas/i.test(String(normalizedInput.html || ''))) {
    throw new Error('This artifact is a standardized slot canvas. Revise it by passing slots with the existing labels, or return a complete spore-design-slot-canvas HTML wrapper. Do not replace it with a bespoke raw board.');
  }
  if (!suppliedSlots && !/spore-design-slot-canvas/i.test(String(normalizedInput.html || '')) && looksLikeComparativeDesignBoard(normalizedInput)) {
    throw new Error('Comparative board requests such as options, states, steps, pricing tiers, model comparisons, estimators, decks, and decision paths must use the standardized slot canvas. Call draft_design_slots first, or pass a slots array with designed slot.html fragments to create_design_artifact/revise_design_artifact. Do not save this as board/single raw HTML.');
  }
  if (!suppliedSlots) return normalizedInput;
  assertArtifactSlotsHaveHtml(suppliedSlots);
  const existingSlots = Array.isArray(existingMetadata?.slots) ? existingMetadata.slots : [];
  const replaceSlots = normalizedInput.replaceSlots === true || !normalizedInput.artifactId || !existingSlots.length;
  const slots = replaceSlots
    ? normalizeDesignSlots(suppliedSlots, normalizedInput)
    : mergeDesignSlots(existingSlots, suppliedSlots, normalizedInput);
  return buildSlotCanvasArtifact({ ...normalizedInput, metadata }, slots);
}

const LIVE_DRAFT_METADATA_KEYS = [
  'liveDraft',
  'draftEphemeral',
  'draftRunId',
  'draftStatus',
  'draftCompletedAt',
  'draftInterruptedAt',
  'draftInterruptReason',
  'completedSlotCount',
  'failedSlotCount',
  'updatedSlotId',
  'completedArtboardCount',
  'failedArtboardCount',
  'updatedArtboardId',
];

function shouldPreserveLiveDraftMetadata(input = {}, opts = {}) {
  if (opts.updateLatestLiveDraft || opts.preserveLiveDraftMetadata) return true;
  const metadata = plainObject(input.metadata);
  return metadata.liveDraft === true ||
    metadata.draftEphemeral === true ||
    String(metadata.draftRunId || '').trim() ||
    String(metadata.draftStatus || '').trim() === 'running';
}

function stripLiveDraftMetadata(metadata = {}) {
  const next = { ...plainObject(metadata) };
  for (const key of LIVE_DRAFT_METADATA_KEYS) delete next[key];
  return next;
}

function artifactMetadataFromInput(input = {}, existing = {}) {
  const metadata = {
    ...plainObject(existing),
    ...plainObject(input.metadata),
  };
  const artifactType = enumValue(input.artifactType || metadata.artifactType, DESIGN_ARTIFACT_TYPES, 'board');
  const defaultLayout = artifactType === 'prototype' || artifactType === 'brief' ? 'single' : 'options';
  metadata.artifactType = artifactType;
  metadata.layoutMode = enumValue(input.layoutMode || metadata.layoutMode, DESIGN_LAYOUT_MODES, defaultLayout);
  const rawSlots = Array.isArray(input.slots) ? input.slots : (Array.isArray(metadata.slots) ? metadata.slots : []);
  const slots = normalizeDesignSlots(rawSlots, input);
  const suppliedSlots = Array.isArray(input.slots);

  const stateCount = suppliedSlots
    ? (['states', 'storyboard'].includes(metadata.layoutMode) && slots.length ? slots.length : null)
    : boundedInt(input.stateCount ?? metadata.stateCount);
  if (stateCount) metadata.stateCount = stateCount;
  else delete metadata.stateCount;

  const variantCount = suppliedSlots
    ? (metadata.layoutMode === 'options' && slots.length > 1 ? slots.length : null)
    : boundedInt(input.variantCount ?? metadata.variantCount);
  if (variantCount) metadata.variantCount = variantCount;
  else delete metadata.variantCount;

  const sourceAssetIds = normalizeStringList(input.sourceAssetIds ?? metadata.sourceAssetIds);
  if (sourceAssetIds.length) metadata.sourceAssetIds = sourceAssetIds;
  else delete metadata.sourceAssetIds;

  let toolkitLibraries = [];
  try {
    toolkitLibraries = normalizeToolkitLibraries([
      ...normalizeStringList(input.toolkitLibraries ?? metadata.toolkitLibraries),
      ...inferToolkitLibrariesFromCode(input),
      ...slots.flatMap(slot => [
        ...normalizeStringList(slot.toolkitLibraries),
        ...inferToolkitLibrariesFromCode(slot),
      ]),
    ]);
  } catch (e) {
    if (input.toolkitLibraries != null) throw e;
  }
  if (toolkitLibraries.length) metadata.toolkitLibraries = toolkitLibraries;
  else delete metadata.toolkitLibraries;

  const projectJson = input.projectJson || metadata.projectJson || null;
  const artboards = normalizeDesignArtboards(
    Array.isArray(input.artboards) ? input.artboards : (Array.isArray(metadata.artboards) ? metadata.artboards : (projectJson ? artboardsFromProjectData(projectJson) : [])),
    input,
  );
  const isGrapesBoard = projectJson || artboards.length || metadata.engine === DESIGN_ENGINE_GRAPES;
  if (isGrapesBoard) {
    const explicitStateCount = boundedInt(input.stateCount);
    const explicitVariantCount = boundedInt(input.variantCount);
    metadata.engine = DESIGN_ENGINE_GRAPES;
    metadata.boardSchemaVersion = DESIGN_BOARD_SCHEMA_VERSION;
    metadata.artboards = artboards;
    metadata.artboardCount = artboards.length;
    metadata.artboardIds = artboards.map(artboard => artboard.id);
    if (['states', 'storyboard'].includes(metadata.layoutMode) && (explicitStateCount || artboards.length)) metadata.stateCount = explicitStateCount || artboards.length;
    else delete metadata.stateCount;
    if (metadata.layoutMode === 'options' && (explicitVariantCount || artboards.length > 1)) metadata.variantCount = explicitVariantCount || artboards.length;
    else delete metadata.variantCount;
    metadata.slotCanvas = false;
    metadata.slots = artboards;
    metadata.slotCount = artboards.length;
    metadata.slotIds = artboards.map(artboard => artboard.id);
  }

  if (!isGrapesBoard && slots.length) {
    metadata.slotCanvas = true;
    metadata.slots = slots;
    metadata.slotCount = slots.length;
    metadata.slotIds = slots.map(slot => slot.label);
  } else if (!isGrapesBoard && metadata.slotCanvas && metadata.slotCount) {
    metadata.slotCount = boundedInt(metadata.slotCount, 1, 99);
  } else if (!isGrapesBoard) {
    delete metadata.slots;
    delete metadata.slotCount;
    delete metadata.slotIds;
  }

  const canvasTitle = String(input.canvasTitle || metadata.canvasTitle || '').trim().slice(0, 160);
  if (canvasTitle) metadata.canvasTitle = canvasTitle;
  else delete metadata.canvasTitle;

  return metadata;
}

function compactArtifactMetadata(metadata = {}) {
  const source = plainObject(metadata);
  const out = {};
  for (const key of ['artifactType', 'layoutMode', 'stateCount', 'variantCount', 'sourceAssetIds', 'toolkitLibraries', 'engine', 'boardSchemaVersion', 'artboardCount', 'artboardIds', 'slotCanvas', 'slotCount', 'slotIds', 'canvasTitle']) {
    if (source[key] != null) out[key] = source[key];
  }
  if (Array.isArray(source.renderWarnings) && source.renderWarnings.length) {
    out.renderWarnings = source.renderWarnings.map(v => String(v || '').slice(0, 180)).filter(Boolean).slice(0, 4);
  }
  for (const [key, value] of Object.entries(source)) {
    if (Object.prototype.hasOwnProperty.call(out, key)) continue;
    if (['string', 'number', 'boolean'].includes(typeof value)) out[key] = String(value).slice(0, 200);
    if (Object.keys(out).length >= 8) break;
  }
  return out;
}

function validateArtifactContent(input = {}) {
  const html = String(input.html || '').trim();
  if (!html) throw new Error('html is required for design artifacts');
  if (!/(<html[\s>]|<body[\s>]|<(main|section|div|article|svg|canvas)\b)/i.test(html)) {
    throw new Error('design artifact html must contain previewable HTML, SVG, or canvas markup');
  }
}

function embeddedCssFromHtml(html) {
  return Array.from(String(html || '').matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi))
    .map(match => match[1] || '')
    .join('\n');
}

function cssRules(css) {
  const rules = [];
  const withoutComments = String(css || '').replace(/\/\*[\s\S]*?\*\//g, '');
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let match;
  while ((match = re.exec(withoutComments)) !== null) {
    rules.push({ selector: match[1].trim(), body: match[2].trim() });
  }
  return rules;
}

function cssPxValue(body, prop) {
  const re = new RegExp(`(?:^|;)\\s*${prop.replace('-', '\\-')}\\s*:\\s*([0-9]+(?:\\.[0-9]+)?)px\\b`, 'i');
  const match = re.exec(String(body || ''));
  return match ? Number(match[1]) : null;
}

function hasResponsiveSizing(body) {
  return /\b(?:max-width|min\(|max\(|clamp\(|calc\(|100%|100vw|fit-content|auto)\b/i.test(String(body || '')) ||
    /\b(?:transform\s*:\s*scale|zoom\s*:)\b/i.test(String(body || ''));
}

function isOuterCanvasSelector(selector) {
  const s = String(selector || '').toLowerCase();
  return /(^|[,\s>+~])(?:html|body|main|#app|#root|\.app|\.root|\.board|\.canvas|\.design-canvas|\.storyboard|\.workspace|\.surface)(?=$|[,\s>+~.#[:])/i.test(s);
}

function svgTagAttributes(tag = '') {
  const attrs = {};
  for (const match of String(tag || '').matchAll(/\b([:\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)) {
    attrs[match[1].toLowerCase()] = match[2] ?? match[3] ?? match[4] ?? '';
  }
  return attrs;
}

function validSvgViewBox(value = '') {
  const nums = String(value || '').trim().split(/[\s,]+/).filter(Boolean).map(Number);
  return nums.length === 4 && nums.every(Number.isFinite) && nums[2] > 0 && nums[3] > 0;
}

function svgRenderabilityDiagnostics(html = '', css = '') {
  const code = String(html || '');
  const svgBlocks = Array.from(code.matchAll(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi)).map(match => match[0]);
  const svgTags = svgBlocks.map(block => block.match(/<svg\b[^>]*>/i)?.[0] || '').filter(Boolean);
  if (!svgTags.length) return { errors: [], warnings: [] };

  const errors = [];
  const warnings = [];
  const ids = new Set();
  const duplicates = new Set();
  for (const match of code.matchAll(/\bid\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/gi)) {
    const id = match[1] || match[2] || match[3] || '';
    if (!id) continue;
    if (ids.has(id)) duplicates.add(id);
    ids.add(id);
  }

  svgBlocks.forEach((block, index) => {
    const tag = svgTags[index];
    const attrs = svgTagAttributes(tag);
    const viewBox = attrs.viewbox;
    const standaloneSvg = index === 0 && /^\s*<svg\b/i.test(code.trim());
    if (!viewBox) {
      const msg = 'SVG root is missing viewBox; add a numeric viewBox so the design scales reliably in slots and exports.';
      if (standaloneSvg) errors.push(msg);
      else warnings.push(msg);
    } else if (!validSvgViewBox(viewBox)) {
      errors.push(`SVG root has invalid viewBox "${viewBox}". Use four finite numbers such as "0 0 320 240".`);
    }

    const width = String(attrs.width || '');
    const height = String(attrs.height || '');
    if ((/^\d+(?:\.\d+)?$/.test(width) || /^\d+(?:\.\d+)?px$/i.test(width)) && !viewBox) {
      warnings.push('SVG uses fixed width without a viewBox; prefer viewBox plus width="100%" for responsive preview scaling.');
    }
    if ((/^\d+(?:\.\d+)?$/.test(height) || /^\d+(?:\.\d+)?px$/i.test(height)) && !viewBox) {
      warnings.push('SVG uses fixed height without a viewBox; prefer viewBox plus height="100%" for responsive preview scaling.');
    }

    const decorative = /\baria-hidden\s*=\s*["']true["']/i.test(tag);
    const hasAccessibleName = /\b(?:aria-label|aria-labelledby)\s*=/i.test(tag) || /<title\b/i.test(block);
    if (!decorative && !hasAccessibleName) {
      warnings.push('Meaningful SVG should include role="img" with title/desc or aria-label; decorative SVG should be aria-hidden="true".');
    }

    for (const match of block.matchAll(/\b(?:href|xlink:href)\s*=\s*["']#([^"']+)["']/gi)) {
      const ref = match[1];
      if (ref && !ids.has(ref)) errors.push(`SVG href reference "#${ref}" has no matching id.`);
    }
    for (const element of block.matchAll(/<([a-zA-Z][\w:-]*)\b([^>]*)>/g)) {
      const elementName = String(element[1] || '').toLowerCase();
      if (elementName === 'svg' || elementName === 'defs' || elementName === 'title' || elementName === 'desc') continue;
      for (const attr of ['x', 'y', 'x1', 'y1', 'x2', 'y2', 'width', 'height', 'rx', 'ry', 'cx', 'cy', 'r']) {
        const attrRe = new RegExp(`\\b${attr}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i');
        const attrMatch = attrRe.exec(element[2] || '');
        if (!attrMatch) continue;
        const value = String(attrMatch[1] ?? attrMatch[2] ?? attrMatch[3] ?? '').trim();
        if (!value || /[{}]/.test(value)) {
          errors.push(`SVG <${elementName}> ${attr} has invalid value "${value || '(empty)'}". Use a concrete number or valid SVG length.`);
        }
      }
    }
  });

  const refCode = `${code}\n${css}`;
  for (const match of refCode.matchAll(/url\(\s*["']?#([^)'" \t]+)["']?\s*\)/gi)) {
    const ref = match[1];
    if (ref && !ids.has(ref)) errors.push(`SVG/CSS url(#${ref}) reference has no matching id.`);
  }
  for (const id of duplicates) {
    warnings.push(`Duplicate SVG id "${id}" can make gradients, filters, masks, or symbols collide across slots. Prefix ids per slot/artifact.`);
  }

  return {
    errors: Array.from(new Set(errors)),
    warnings: Array.from(new Set(warnings)),
  };
}

function slotRenderabilityDiagnostics(metadata = {}) {
  const slots = Array.isArray(metadata?.slots) ? metadata.slots : [];
  return slots.map((slot, index) => {
    const slotId = String(slot.id || slot.label || slot.slotId || defaultSlotLabel(index, metadata)).trim();
    const diagnostics = artifactRenderabilityDiagnostics({
      html: slotHtmlWithInlineCode(slot),
      css: '',
      js: '',
    });
    return {
      slotId,
      title: String(slot.title || '').trim(),
      errors: diagnostics.errors || [],
      warnings: diagnostics.warnings || [],
    };
  }).filter(item => item.slotId && (item.errors.length || item.warnings.length));
}

function affectedSlotIdsFromDiagnostics(slotDiagnostics = []) {
  return Array.from(new Set(slotDiagnostics
    .filter(item => Array.isArray(item.errors) && item.errors.length)
    .map(item => normalizeSlotId(item.slotId))
    .filter(Boolean)));
}

function repairSlotSpecsForAffectedSlots(slotDiagnostics = [], request = '') {
  return slotDiagnostics
    .filter(item => Array.isArray(item.errors) && item.errors.length)
    .map(item => ({
      id: item.slotId,
      title: item.title || `${item.slotId} repair`,
      direction: [
        `Repair only slot ${item.slotId}.`,
        `Deterministic render issues: ${item.errors.join(' ')}`,
        request ? `Original user request: ${truncateText(request, 300)}` : '',
        'Preserve the existing visual direction; change only the smallest code needed for renderability.',
      ].filter(Boolean).join(' '),
    }));
}

function boardRenderabilityDiagnostics(metadata = {}) {
  const artboards = normalizeDesignArtboards(metadata?.artboards || [], metadata);
  const sharedCss = String(metadata?.css || '');
  const sharedJs = String(metadata?.js || '');
  return artboards.map((artboard) => {
    const objectCode = (artboard.objects || []).map(object => [
      object.html,
      object.svg,
      object.css ? `<style>${object.css}</style>` : '',
      object.js ? `<script>${object.js}</script>` : '',
    ].filter(Boolean).join('\n')).join('\n');
    const diagnostics = artifactRenderabilityDiagnostics({
      html: objectCode || '<section></section>',
      css: sharedCss,
      js: sharedJs,
    });
    const errors = [...(diagnostics.errors || [])];
    const warnings = [...(diagnostics.warnings || [])];
    if (!artboard.id) errors.push('Artboard is missing a stable id.');
    if (!artboard.objects?.length) errors.push(`Artboard ${artboard.id || '(unknown)'} is empty.`);
    if (!slotAspectRatioValue(artboard.aspectRatio)) warnings.push(`Artboard ${artboard.id || '(unknown)'} has an invalid aspect ratio; default preview ratio will be used.`);
    const objectIds = (artboard.objects || []).map(object => object.id).filter(Boolean);
    const duplicates = objectIds.filter((id, index) => objectIds.indexOf(id) !== index);
    if (duplicates.length) errors.push(`Duplicate object ids in artboard ${artboard.id}: ${Array.from(new Set(duplicates)).join(', ')}.`);
    return {
      artboardId: artboard.id,
      slotId: artboard.id,
      title: artboard.title || '',
      errors: Array.from(new Set(errors)).slice(0, 8),
      warnings: Array.from(new Set(warnings)).slice(0, 8),
    };
  }).filter(item => item.artboardId && (item.errors.length || item.warnings.length));
}

function affectedArtboardIdsFromDiagnostics(diagnostics = []) {
  return Array.from(new Set(diagnostics
    .filter(item => Array.isArray(item.errors) && item.errors.length)
    .map(item => normalizeSlotId(item.artboardId || item.slotId))
    .filter(Boolean)));
}

function repairArtboardSpecsForAffected(diagnostics = [], request = '') {
  return diagnostics
    .filter(item => Array.isArray(item.errors) && item.errors.length)
    .map(item => ({
      id: item.artboardId || item.slotId,
      title: item.title || `${item.artboardId || item.slotId} repair`,
      direction: [
        `Repair only artboard ${item.artboardId || item.slotId}.`,
        `Deterministic render issues: ${item.errors.join(' ')}`,
        request ? `Original user request: ${truncateText(request, 300)}` : '',
        'Preserve the existing visual direction; change only the smallest board/component data needed for renderability.',
      ].filter(Boolean).join(' '),
    }));
}

function cssLastPropertyValue(body = '', prop = '') {
  const name = String(prop || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?:^|;)\\s*${name}\\s*:\\s*([^;]+)`, 'gi');
  let value = null;
  let match;
  while ((match = re.exec(String(body || ''))) !== null) {
    value = String(match[1] || '').trim().toLowerCase();
  }
  return value;
}

function cssSelectorMatchesSurfaceToken(selector = '', token = '') {
  const clean = String(selector || '');
  const rawToken = String(token || '').trim();
  if (!clean || !/^[.#][A-Za-z0-9_-]+$/.test(rawToken)) return false;
  for (const part of clean.split(',')) {
    let index = -1;
    while ((index = part.indexOf(rawToken, index + 1)) >= 0) {
      const before = part[index - 1] || '';
      const after = part.slice(index + rawToken.length);
      if (before && !/[\s>+~:]/.test(before)) continue;
      if (!after.trim()) return true;
      if (/^[.#:[(]/.test(after) && !/^[\s>+~]/.test(after)) return true;
    }
  }
  return false;
}

function surfaceTokenPresentInMarkup(html = '', token = '') {
  const source = String(html || '');
  const rawToken = String(token || '').trim();
  if (!/^[.#][A-Za-z0-9_-]+$/.test(rawToken)) return false;
  const name = rawToken.slice(1).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const sourceSelector = rawToken.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (new RegExp(`\\bdata-source-selector\\s*=\\s*["']${sourceSelector}["']`, 'i').test(source)) return true;
  if (rawToken.startsWith('#')) return new RegExp(`\\bid\\s*=\\s*["']${name}["']`, 'i').test(source);
  return new RegExp(`\\bclass\\s*=\\s*["'][^"']*(?:^|\\s)${name}(?:\\s|$)[^"']*["']`, 'i').test(source);
}

function surfaceTokenHasInlineHiddenStyle(html = '', token = '') {
  const source = String(html || '');
  const rawToken = String(token || '').trim();
  if (!/^[.#][A-Za-z0-9_-]+$/.test(rawToken)) return false;
  const tagRe = /<([a-zA-Z][\w:-]*)\b([^>]*)>/g;
  let match;
  while ((match = tagRe.exec(source)) !== null) {
    const tag = match[0] || '';
    if (!surfaceTokenPresentInMarkup(tag, rawToken)) continue;
    const style = htmlTagAttr(tag, 'style');
    if (/\bdisplay\s*:\s*none\b/i.test(style) || /\bvisibility\s*:\s*(?:hidden|collapse)\b/i.test(style) || /\bopacity\s*:\s*0(?:\.0+)?\b/i.test(style)) return true;
  }
  return false;
}

function htmlTagOpeningMatches(html = '') {
  const matches = [];
  const tagRe = /<([a-zA-Z][\w:-]*)\b([^>]*)>/g;
  let match;
  while ((match = tagRe.exec(String(html || ''))) !== null) {
    const tagName = String(match[1] || '').toLowerCase();
    if (tagName === 'style' || tagName === 'script' || tagName === 'meta' || tagName === 'link') continue;
    matches.push({
      start: match.index,
      end: match.index + match[0].length,
      tag: match[0],
      tagName,
    });
  }
  return matches;
}

function savedPageSurfaceMatchTerms(selector = '', role = '') {
  const name = String(selector || '').replace(/^[.#]/, '').toLowerCase();
  const terms = new Set(name.split(/[-_\s]+/).filter(Boolean));
  const roleText = String(role || '').toLowerCase();
  for (const term of roleText.match(/[a-z0-9]{3,}/g) || []) terms.add(term);
  if (name.includes('desktop-dock')) terms.add('dock');
  if (name.includes('chat-panel')) terms.add('chat');
  if (name.includes('right-panel')) terms.add('right');
  if (name.includes('settings-pane')) terms.add('settings');
  if (name.includes('code-viewer')) {
    terms.add('code');
    terms.add('viewer');
    terms.add('file');
  }
  if (name.includes('event-log')) terms.add('event');
  return Array.from(terms).filter(term => !['surface', 'source', 'required', 'page', 'panel', 'pane', 'viewer', 'desktop'].includes(term));
}

function scoreSavedPageSurfaceTag(tag = '', selector = '', role = '') {
  const haystack = [
    htmlTagAttr(tag, 'id'),
    htmlTagAttr(tag, 'class'),
    htmlTagAttr(tag, 'aria-label'),
    htmlTagAttr(tag, 'title'),
    htmlTagAttr(tag, 'data-source-selector'),
  ].join(' ').toLowerCase();
  if (!haystack.trim()) return 0;
  const selectorName = String(selector || '').replace(/^[.#]/, '').toLowerCase();
  let score = haystack.includes(selectorName) ? 80 : 0;
  for (const term of savedPageSurfaceMatchTerms(selector, role)) {
    if (term && haystack.includes(term)) score += 15;
  }
  return score;
}

function addHtmlAttributeToTag(tag = '', name = '', value = '') {
  if (!tag || !name) return tag;
  const escaped = escapeHtml(value);
  if (name === 'class') {
    const existing = htmlTagAttr(tag, 'class');
    if (existing.split(/\s+/).includes(value)) return tag;
    if (existing) return tag.replace(/\bclass\s*=\s*(["'])(.*?)\1/i, (_m, quote, classes) => `class=${quote}${classes} ${escaped}${quote}`);
  }
  if (new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*=`, 'i').test(tag)) return tag;
  return tag.replace(/\/?>$/, end => ` ${name}="${escaped}"${end}`);
}

function addSavedPageSurfaceAlias(html = '', selector = '', role = '') {
  const matches = htmlTagOpeningMatches(html);
  let best = null;
  for (const item of matches) {
    const score = scoreSavedPageSurfaceTag(item.tag, selector, role);
    if (score < 15) continue;
    if (!best || score > best.score) best = { ...item, score };
  }
  if (!best) return html;
  const attr = selector.startsWith('.') ? 'class' : 'data-source-selector';
  const value = selector.startsWith('.') ? selector.slice(1) : selector;
  const nextTag = addHtmlAttributeToTag(best.tag, attr, value);
  if (nextTag === best.tag) return html;
  return `${html.slice(0, best.start)}${nextTag}${html.slice(best.end)}`;
}

function addSavedPageFallbackSurface(html = '', selector = '', role = '') {
  const name = String(selector || '').replace(/^[.#]/, '').trim();
  if (!name || surfaceTokenPresentInMarkup(html, selector)) return html;
  const label = String(role || name.replace(/[-_]+/g, ' ')).replace(/\s+/g, ' ').trim();
  const idAttr = selector.startsWith('#') ? ` id="${escapeHtml(name)}"` : '';
  const classAttr = selector.startsWith('.') ? ` ${escapeHtml(name)}` : '';
  const fallback = [
    `<aside${idAttr} data-source-selector="${escapeHtml(selector)}" class="spore-source-surface-fallback${classAttr}" style="position:absolute;left:72px;bottom:18px;width:260px;height:92px;border:1px solid rgba(236,231,213,.18);border-radius:14px;background:rgba(26,29,23,.92);color:#ece7d5;padding:12px;box-shadow:0 12px 40px rgba(0,0,0,.32);font:12px/1.35 Space Grotesk,Inter,sans-serif;z-index:28;overflow:hidden;">`,
    `<strong style="display:block;color:#c8762c;margin-bottom:6px;">${escapeHtml(label)}</strong>`,
    '<div style="color:#b5b0a0;">Representative saved-page surface kept visible for recreation fidelity.</div>',
    '</aside>',
  ].join('');
  const close = html.lastIndexOf('</div>');
  if (close > 0) return `${html.slice(0, close)}${fallback}${html.slice(close)}`;
  return `${html}\n${fallback}`;
}

function repairSavedPageSurfaceAliases(api, slug, bundle = {}, slot = {}, input = {}) {
  let html = String(slot?.html || '');
  if (!html.trim()) return slot;
  const required = savedPageRequiredSurfaceSelectors(api, slug, bundle, input);
  if (!required.length) return slot;
  for (const item of required.slice(0, 16)) {
    const selector = String(item.selector || '').trim();
    if (!/^[.#][A-Za-z0-9_-]+$/.test(selector)) continue;
    if (!surfaceTokenPresentInMarkup(html, selector)) {
      html = addSavedPageSurfaceAlias(html, selector, item.role || '');
    }
    if (!surfaceTokenPresentInMarkup(html, selector) && /(?:code|file|viewer|settings|event|dock|chat|canvas|right)/i.test(`${selector} ${item.role || ''}`)) {
      html = addSavedPageFallbackSurface(html, selector, item.role || '');
    }
  }
  if (!/\bdesktop-dock-btn\b/.test(html) && /(?:#desktop-dock|#desktop-dock-row)/i.test(required.map(item => item.selector).join(' '))) {
    html = html.replace(/\bclass\s*=\s*(["'])([^"']*\bdock-btn\b[^"']*)\1/gi, (_m, quote, classes) => {
      const list = String(classes || '').split(/\s+/);
      return list.includes('desktop-dock-btn') ? `class=${quote}${classes}${quote}` : `class=${quote}${classes} desktop-dock-btn${quote}`;
    });
  }
  return html === slot.html ? slot : { ...slot, html };
}

function surfaceTokenHiddenByCss(css = '', token = '') {
  const state = { display: null, visibility: null, opacity: null, width: null, height: null };
  for (const rule of cssRules(css)) {
    if (!cssSelectorMatchesSurfaceToken(rule.selector, token)) continue;
    for (const prop of Object.keys(state)) {
      const value = cssLastPropertyValue(rule.body, prop);
      if (value != null) state[prop] = value;
    }
  }
  if (state.display && /^none\b/.test(state.display)) return true;
  if (state.visibility && /^(hidden|collapse)\b/.test(state.visibility)) return true;
  if (state.opacity && /^0(?:\.0+)?(?:\s*!important)?$/.test(state.opacity)) return true;
  if (state.width && /^0(?:px|rem|em|%)?\b/.test(state.width) && state.height && /^0(?:px|rem|em|%)?\b/.test(state.height)) return true;
  return false;
}

function savedPageSurfaceReferenceAssets(bundle = {}, input = {}, limit = 2) {
  const requested = new Set(normalizeStringList(input.referenceAssetIds || input.sourceAssetIds || input.requiredSourceAssetIds));
  return (bundle.assets || [])
    .filter(asset => asset.kind === 'page' || asset.metadata?.ingestion?.pageReference)
    .filter(asset => !requested.size || requested.has(asset.id) || requested.has(asset.name))
    .slice(0, Math.max(1, limit));
}

function savedPageRequiredSurfaceSelectors(api, slug, bundle = {}, input = {}) {
  const requestText = [
    input.request,
    input.userRequest,
    input.sharedBrief,
    input.canvasTitle,
    input.title,
    input.summary,
    bundle?.project?.brief,
  ].filter(Boolean).join('\n');
  if (!/\b(recreate|rebuild|remake|match|faithful|source of truth|saved page|uploaded app|current ui|app ui|interface)\b/i.test(requestText)) return [];
  const out = new Map();
  for (const asset of savedPageSurfaceReferenceAssets(bundle, input, 2)) {
    const filePath = assetAnalyzerPath(api, slug, asset);
    if (!filePath || !fs.existsSync(filePath)) continue;
    try {
      const target = savedPageContentPacket(api, slug, asset, filePath, { maxChars: 6000, derivedFrom: 'saved_page_surface_diagnostics' }).recreationTarget;
      for (const item of target?.requiredElements || []) {
        if (item?.selector) out.set(item.selector, item.role || 'required source surface');
      }
    } catch {}
  }
  return [...out.entries()].map(([selector, role]) => ({ selector, role }));
}

function savedPageSurfaceVisibilityDiagnostics(api, slug, bundle = {}, metadata = {}, input = {}) {
  const required = savedPageRequiredSurfaceSelectors(api, slug, bundle, input);
  if (!required.length) return [];
  const artboards = normalizeDesignArtboards(metadata?.artboards || [], metadata);
  const sharedCss = String(metadata?.css || '');
  return artboards.map((artboard) => {
    const html = (artboard.objects || []).map(object => [object.html, object.svg].filter(Boolean).join('\n')).join('\n');
    const css = [
      sharedCss,
      (artboard.objects || []).map(object => object.css || '').filter(Boolean).join('\n'),
      embeddedCssFromHtml(html),
    ].filter(Boolean).join('\n');
    const errors = [];
    for (const item of required.slice(0, 16)) {
      const selector = String(item.selector || '').trim();
      if (!/^[.#][A-Za-z0-9_-]+$/.test(selector)) continue;
      if (!surfaceTokenPresentInMarkup(html, selector)) {
        errors.push(`Missing required saved-page surface ${selector} (${item.role}). Include it visibly with the source id/class or data-source-selector.`);
        continue;
      }
      if (surfaceTokenHasInlineHiddenStyle(html, selector) || surfaceTokenHiddenByCss(css, selector)) {
        errors.push(`Required saved-page surface ${selector} (${item.role}) is hidden. It must be visibly represented in the static design board, not display:none/visibility:hidden/opacity:0.`);
      }
    }
    if (!errors.length) return null;
    return {
      artboardId: artboard.id,
      slotId: artboard.id,
      title: artboard.title || '',
      errors: Array.from(new Set(errors)).slice(0, 8),
      warnings: [],
    };
  }).filter(Boolean);
}

function artifactRenderabilityDiagnostics(input = {}) {
  const html = String(input.html || '');
  const css = `${String(input.css || '')}\n${embeddedCssFromHtml(html)}`;
  const errors = [];
  const warnings = [];
  const isSvgOnly = /^\s*<svg\b/i.test(html);
  const isCanvasOnly = /^\s*<canvas\b/i.test(html);
  const classNames = Array.from(html.matchAll(/\bclass\s*=\s*["']([^"']+)["']/gi))
    .flatMap(match => String(match[1] || '').split(/\s+/))
    .map(name => name.trim())
    .filter(Boolean);

  if (classNames.length >= 2 && !css.trim() && !/\bstyle\s*=/i.test(html) && !isSvgOnly && !isCanvasOnly) {
    errors.push('Artifact has classed HTML but no rendering CSS. Put the layout and visual CSS in the css field or an embedded <style> block.');
  }

  if (classNames.length >= 5 && css.trim() && !/\.[_a-zA-Z-][\w-]*/.test(css)) {
    warnings.push('Artifact uses several class names but CSS has no class selectors; verify the layout is actually styled.');
  }

  if (/\b(?:src|href)\s*=\s*["']\.\/assets\//i.test(html) || /url\(\s*["']?\.\/assets\//i.test(`${html}\n${css}`)) {
    errors.push('Artifact uses relative ./assets paths, which do not resolve in the design preview. Use the project /files/design/projects/... asset URL returned by inspect_design_asset.');
  }
  if (/@import\s+(?:url\(\s*)?["']?https?:\/\//i.test(css)) {
    errors.push('Artifact uses an external CSS @import. Use inline CSS or approved SporeToolkit libraries instead of remote stylesheets.');
  }
  if (/<script\b[^>]*\bsrc\s*=\s*["']https?:\/\//i.test(html)) {
    errors.push('Artifact uses an external script URL. Use SporeToolkit.when(...) for approved toolkit libraries instead of CDN scripts.');
  }
  if (/<link\b[^>]*\brel\s*=\s*["']stylesheet["'][^>]*\bhref\s*=\s*["']https?:\/\//i.test(html) || /<link\b[^>]*\bhref\s*=\s*["']https?:\/\/[^"']+["'][^>]*\brel\s*=\s*["']stylesheet["']/i.test(html)) {
    errors.push('Artifact uses an external stylesheet URL. Use inline CSS or approved SporeToolkit libraries instead of CDN stylesheets.');
  }

  const svgDiagnostics = svgRenderabilityDiagnostics(html, css);
  errors.push(...svgDiagnostics.errors);
  warnings.push(...svgDiagnostics.warnings);

  for (const rule of cssRules(css)) {
    const selector = rule.selector;
    const width = cssPxValue(rule.body, 'width');
    const minWidth = cssPxValue(rule.body, 'min-width');
    const outer = isOuterCanvasSelector(selector);
    if (outer && width && width > 1600 && !hasResponsiveSizing(rule.body)) {
      errors.push(`Outer artifact selector "${selector}" uses fixed width ${width}px. Use width:100%, max-width, aspect-ratio, or a responsive scaling wrapper so the preview does not crop horizontally.`);
    }
    if (outer && minWidth && minWidth > 1400 && !hasResponsiveSizing(rule.body)) {
      errors.push(`Outer artifact selector "${selector}" uses fixed min-width ${minWidth}px. Remove the large min-width or make the board responsive.`);
    }
    if (/body/i.test(selector) && width && width > 1200 && !hasResponsiveSizing(rule.body)) {
      errors.push(`Body uses fixed width ${width}px, which will crop inside the Spore Design preview.`);
    }
  }

  return {
    errors: Array.from(new Set(errors)).slice(0, 6),
    warnings: Array.from(new Set(warnings)).slice(0, 6),
  };
}

function sourceAssetIsReferenceOnly(asset = {}) {
  const classification = classifyDesignAsset(asset);
  return asset?.kind === 'page' ||
    classification.kind === 'saved_page' ||
    !!asset?.metadata?.ingestion?.pageReference;
}

function sourceAssetRequiresRenderedUrl(asset = {}) {
  if (sourceAssetIsReferenceOnly(asset)) return false;
  const classification = classifyDesignAsset(asset);
  return !!classification.visualRequired;
}

function requestRequiresExactSourceAsset(text = '') {
  const t = String(text || '').toLowerCase();
  if (!t.trim()) return false;
  const subject = '(?:brand\\s+)?(?:logo|logos|mark|marks|brand\\s*mark|brand\\s*marks|symbol|symbols|wordmark|wordmarks)';
  const exactOwner = '(?:our|the|this|that|existing|uploaded|provided|attached|current|source|original)';
  const exactRef = new RegExp(`\\b${exactOwner}\\s+${subject}\\b`, 'i').test(t) ||
    new RegExp(`\\b(?:uploaded|provided|attached|existing|source|original)\\s+(?:brand\\s+)?${subject}\\b`, 'i').test(t) ||
    new RegExp(`\\busing\\s+(?:the\\s+)?(?:uploaded|provided|attached|existing|our)\\s+${subject}\\b`, 'i').test(t);
  const animationRef = new RegExp(`\\b(?:animate|animated|animation|motion|motions|morph|loop|loops|variations?\\s+(?:for|of))\\b[^.\\n]{0,90}\\b(?:the|our|this|that|uploaded|existing)?\\s*${subject}\\b`, 'i').test(t);
  const standaloneBrandMark = /\b(?:brand\s+(?:mark|symbol|logo)|logo\s+animation|animated\s+logo|animation\s+variations?\s+for\s+the\s+logo)\b/i.test(t);
  const fromScratch = new RegExp(`\\b(?:new|fresh|from\\s+scratch|invent|create|design|generate)\\s+(?:a\\s+)?${subject}\\b`, 'i').test(t) &&
    !/\b(?:our|the|existing|uploaded|provided|attached|source|original|current)\b/i.test(t);
  return (exactRef || animationRef || standaloneBrandMark) && !fromScratch;
}

function textLooksLikeLogoMotionExploration(text = '') {
  const t = String(text || '').toLowerCase();
  if (!t.trim()) return false;
  const logoSubject = /\b(?:logos?|marks?|brand\s*marks?|symbols?|wordmarks?)\b/.test(t);
  if (!logoSubject) return false;
  return /\b(?:animations?|motions?|animated|loops?|transitions?|reveals?|intros?)\s+(?:options?|variants?|variations?|directions?|explorations?|concepts?)\b/.test(t) ||
    /\b(?:options?|variants?|variations?|directions?|explorations?|concepts?)\s+(?:for|of|on|around)\s+(?:animations?|motions?|animated|loops?|transitions?|reveals?|intros?)\b/.test(t) ||
    /\b(?:explore|compare|create|make|deliver)\b[^.\n]{0,90}\b(?:animations?|motions?|animated|loops?|transitions?|reveals?|intros?)\b[^.\n]{0,90}\b(?:logos?|marks?|brand\s*marks?|symbols?|wordmarks?)\b/.test(t);
}

function textForSourceAssetInference(input = {}) {
  return [
    input.request,
    input.userRequest,
    input.sharedBrief,
    input.canvasTitle,
    input.title,
    input.summary,
    input.intent,
    ...(Array.isArray(input.slots)
      ? input.slots.map(slot => [
        slot?.id,
        slot?.title,
        slot?.direction,
        slot?.instructions,
        slot?.summary,
      ].filter(Boolean).join(' '))
      : []),
  ].filter(Boolean).join('\n');
}

function sourceAssetNameScore(asset = {}, requestText = '') {
  const metadata = plainObject(asset.metadata);
  const name = String(asset.name || asset.path || '').toLowerCase();
  const haystack = [
    asset.name,
    asset.path,
    asset.notes,
    metadata.derivedKind,
    ...(Array.isArray(metadata.semanticTags) ? metadata.semanticTags : []),
    metadata.ingestion?.classification?.kind,
    metadata.ingestion?.visualSummary,
    metadata.ingestion?.summary,
    metadata.ingestion?.pageSummary,
  ].filter(Boolean).join(' ').toLowerCase();
  const base = path.basename(name);
  const ext = path.extname(base);
  const text = String(requestText || '').toLowerCase();
  let score = 0;
  if (!sourceAssetRequiresRenderedUrl(asset)) return -Infinity;
  if (metadata.derivedKind === 'brand_logo' || metadata.derived === true) score += 36;
  if (/\bwordmarks?\b/.test(text) && /wordmark|logotype/.test(haystack)) score += 50;
  if (/\bsymbols?\b/.test(text) && /symbol|mark|logo/.test(haystack)) score += 42;
  if (/\bmarks?\b|\bbrand\s*marks?\b/.test(text) && /mark|symbol|logo/.test(haystack)) score += 40;
  if (/\blogos?\b/.test(text) && /logo|mark|symbol|wordmark|logotype/.test(haystack)) score += 38;
  if (/logo/.test(haystack)) score += 22;
  if (/wordmark|logotype/.test(haystack)) score += 20;
  if (/symbol/.test(haystack)) score += 18;
  if (/mark/.test(haystack)) score += 16;
  if (ext === '.svg') score += 12;
  else if (['.png', '.webp', '.jpg', '.jpeg'].includes(ext)) score += 4;
  if (/favicon/.test(haystack)) score -= 40;
  if (/\b(?:inverse|compact|no-ghost|on-lime|on-paper|paper|lime|dark|light)\b/.test(base.replace(/[-_.]/g, ' '))) score -= 7;
  if (/\b(?:128|256|512|1024|2048)\b/.test(base.replace(/[-_.]/g, ' '))) score -= 5;
  const tokens = Array.from(new Set(text.match(/[a-z0-9][a-z0-9-]{2,}/g) || []))
    .filter(token => !['logo', 'logos', 'mark', 'marks', 'brand', 'symbol', 'symbols', 'the', 'our', 'using', 'animated', 'animation', 'variation', 'variations'].includes(token));
  for (const token of tokens) {
    if (haystack.includes(token)) score += token.length > 4 ? 10 : 5;
  }
  if (/^[a-z0-9]+-?mark\.svg$/.test(base) || /^[a-z0-9]+-?logo\.svg$/.test(base) || /^[a-z0-9]+-?symbol\.svg$/.test(base)) score += 10;
  return score;
}

function inferRequiredSourceAssets(bundle = {}, input = {}, opts = {}) {
  const requestText = textForSourceAssetInference(input);
  const assets = Array.isArray(bundle.assets) ? bundle.assets : [];
  const explicitIds = normalizeStringList(input.requiredSourceAssetIds || input.exactSourceAssetIds);
  const explicitSourceIds = normalizeStringList(input.sourceAssetIds);
  const byId = new Map(assets.map(asset => [asset.id, asset]));
  const limit = Math.max(1, Math.min(8, Number(opts.limit || 1) || 1));
  if (explicitIds.length) return explicitIds.map(id => byId.get(id)).filter(sourceAssetRequiresRenderedUrl);
  if (!requestRequiresExactSourceAsset(requestText)) return [];
  const candidates = explicitSourceIds.length
    ? explicitSourceIds.map(id => byId.get(id)).filter(Boolean)
    : assets;
  return candidates
    .map(asset => ({ asset, score: sourceAssetNameScore(asset, requestText) }))
    .filter(item => Number.isFinite(item.score) && item.score > (explicitSourceIds.length ? -Infinity : 0))
    .sort((a, b) => b.score - a.score || String(a.asset.name || '').localeCompare(String(b.asset.name || '')))
    .slice(0, limit)
    .map(item => item.asset);
}

function inferRequiredSourceAssetIds(bundle = {}, input = {}, opts = {}) {
  return inferRequiredSourceAssets(bundle, input, opts).map(asset => asset.id).filter(Boolean);
}

function requestMentionsSavedPageReference(input = {}) {
  const text = textForSourceAssetInference(input);
  return /\b(?:browser[-\s]?saved|saved\s+page|saved\s+html|uploaded\s+html|html\s+file|current\s+(?:ui|page|site|design|app)|existing\s+(?:ui|page|site|design|app)|recreate(?:\s+\w+){0,4}\s+(?:ui|page|site|design|app)|based\s+on(?:\s+\w+){0,4}\s+html|from(?:\s+\w+){0,4}\s+html|as\s+it\s+is\s+right\s+now)\b/i.test(text);
}

function inferSavedPageReferenceAssetIds(bundle = {}, input = {}, opts = {}) {
  if (!requestMentionsSavedPageReference(input)) return [];
  const explicit = new Set(normalizeStringList(input.sourceAssetIds));
  const candidates = (Array.isArray(bundle.assets) ? bundle.assets : [])
    .filter(asset => asset && (asset.kind === 'page' || asset.metadata?.ingestion?.pageReference))
    .filter(asset => !explicit.size || explicit.has(asset.id))
    .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  const limit = Math.max(1, Math.min(4, Number(opts.limit || 2) || 2));
  return candidates.slice(0, limit).map(asset => asset.id).filter(Boolean);
}

function artifactCodeContainsAssetUrl(slug, asset = {}, input = {}) {
  const code = [
    String(input.html || ''),
    String(input.css || ''),
    String(input.js || ''),
  ].join('\n');
  const assetId = String(asset?.id || '').trim();
  if (assetId) {
    const escapedId = escapeHtml(assetId);
    if (
      code.includes(`data-spore-source-asset-id="${escapedId}"`) ||
      code.includes(`data-spore-source-asset-id='${escapedId}'`) ||
      code.includes(`data-source-asset-id="${escapedId}"`) ||
      code.includes(`data-source-asset-id='${escapedId}'`)
    ) return true;
  }
  const publicUrl = assetPublicUrl(slug, asset);
  const rawUrl = asset?.path
    ? `/files/design/projects/${slug}/${String(asset.path || '').replace(/^\/+/, '')}`
    : '';
  const variants = new Set([publicUrl, rawUrl].filter(Boolean));
  for (const value of Array.from(variants)) {
    variants.add(value.replace(/&/g, '&amp;'));
    try { variants.add(decodeURIComponent(value)); } catch {}
  }
  return Array.from(variants).some(value => value && code.includes(value));
}

function renderedAssetIdsFromCode(api, slug, input = {}, candidateIds = []) {
  return withDesignDb(api, slug, (db) => {
    const assets = readAssetsDb(db);
    const candidateSet = new Set(normalizeStringList(candidateIds));
    const candidates = candidateSet.size ? assets.filter(asset => candidateSet.has(asset.id)) : assets;
    return candidates
      .filter(asset => artifactCodeContainsAssetUrl(slug, asset, input))
      .map(asset => asset.id);
  }, { allowMissing: true }) || [];
}

function artifactSourceAssetDiagnostics(slug, input = {}, sourceAssets = []) {
  const missing = sourceAssets
    .filter(asset => sourceAssetRequiresRenderedUrl(asset))
    .filter(asset => !artifactCodeContainsAssetUrl(slug, asset, input));
  if (!missing.length) return { errors: [] };
  return {
    errors: missing.slice(0, 6).map(asset => {
      const url = assetPublicUrl(slug, asset);
      return `sourceAssetIds includes visual asset ${asset.id}${asset.name ? ` (${asset.name})` : ''}, but the artifact code does not render its project asset URL${url ? ` ${url}` : ''}. Render the exact uploaded asset URL or remove the id from sourceAssetIds.`;
    }),
  };
}

function renderedSourceAssetIds(api, slug, assetIds = [], input = {}) {
  const ids = Array.from(new Set([
    ...normalizeStringList(assetIds),
    ...normalizeStringList(input.requiredAssetIds),
    ...normalizeStringList(input.detectAssetIds),
  ]));
  if (!ids.length) return [];
  return withDesignDb(api, slug, (db) => {
    const assetsById = new Map(readAssetsDb(db).map(asset => [asset.id, asset]));
    return ids.filter(assetId => {
      const asset = assetsById.get(assetId);
      if (!asset) return false;
      if (sourceAssetIsReferenceOnly(asset)) return false;
      if (!sourceAssetRequiresRenderedUrl(asset)) return true;
      return artifactCodeContainsAssetUrl(slug, asset, input);
    });
  }, { allowMissing: true }) || [];
}

function cleanReferenceOnlySourceRefs(value = {}, assetIds = new Set(), referenceOnlyAssetIds = new Set()) {
  const cleanIds = ids => normalizeStringList(ids)
    .filter(id => assetIds.has(id) && !referenceOnlyAssetIds.has(id));
  const cleanItem = item => {
    if (!item || typeof item !== 'object') return item;
    const next = { ...item };
    const sourceIds = cleanIds(next.sourceAssetIds || next.source_asset_ids);
    if (sourceIds.length) next.sourceAssetIds = sourceIds;
    else {
      delete next.sourceAssetIds;
      delete next.source_asset_ids;
    }
    return next;
  };
  const next = cleanItem(value);
  if (!next || typeof next !== 'object') return next;
  if (Array.isArray(next.artboards)) next.artboards = next.artboards.map(cleanItem);
  if (Array.isArray(next.slots)) next.slots = next.slots.map(cleanItem);
  if (next.metadata && typeof next.metadata === 'object') next.metadata = cleanReferenceOnlySourceRefs(next.metadata, assetIds, referenceOnlyAssetIds);
  if (next.versionMetadata && typeof next.versionMetadata === 'object') next.versionMetadata = cleanReferenceOnlySourceRefs(next.versionMetadata, assetIds, referenceOnlyAssetIds);
  return next;
}

function slotRequiredSourceAssetDiagnostics(slug, metadata = {}, requiredAssets = []) {
  const slots = Array.isArray(metadata?.slots) ? metadata.slots : [];
  const visualAssets = requiredAssets.filter(sourceAssetRequiresRenderedUrl);
  if (!slots.length || !visualAssets.length) return [];
  return slots.map((slot, index) => {
    const slotId = String(slot.id || slot.label || slot.slotId || defaultSlotLabel(index, metadata)).trim();
    if (!slotId || slotLooksLikePlaceholder(slot)) return null;
    const code = { html: slotHtmlWithInlineCode(slot), css: '', js: '' };
    const rendersAny = visualAssets.some(asset => artifactCodeContainsAssetUrl(slug, asset, code));
    if (rendersAny) return null;
    const labels = visualAssets.slice(0, 3).map(asset => `${asset.id}${asset.name ? ` (${asset.name})` : ''}`).join(', ');
    return {
      slotId,
      title: String(slot.title || '').trim(),
      errors: [`Does not render the required exact source asset ${labels}. Use the project Preview URL returned by inspect_design_asset instead of redrawing or reconstructing it.`],
      warnings: [],
    };
  }).filter(Boolean);
}

function boardRequiredSourceAssetDiagnostics(slug, metadata = {}, requiredAssets = []) {
  const artboards = normalizeDesignArtboards(metadata?.artboards || [], metadata);
  const visualAssets = requiredAssets.filter(sourceAssetRequiresRenderedUrl);
  if (!artboards.length || !visualAssets.length) return [];
  return artboards.map((artboard) => {
    const code = {
      html: (artboard.objects || []).map(object => [object.html, object.svg, object.src].filter(Boolean).join('\n')).join('\n'),
      css: (artboard.objects || []).map(object => object.css).filter(Boolean).join('\n'),
      js: (artboard.objects || []).map(object => object.js).filter(Boolean).join('\n'),
    };
    const rendersAny = visualAssets.some(asset => artifactCodeContainsAssetUrl(slug, asset, code));
    if (rendersAny) return null;
    const labels = visualAssets.slice(0, 3).map(asset => `${asset.id}${asset.name ? ` (${asset.name})` : ''}`).join(', ');
    return {
      artboardId: artboard.id,
      slotId: artboard.id,
      title: artboard.title || '',
      errors: [`Does not render the required exact source asset ${labels}. Use the project Preview URL returned by inspect_design_asset instead of redrawing or reconstructing it.`],
      warnings: [],
    };
  }).filter(Boolean);
}

function artifactRequiredSourceAssetDiagnostics(slug, input = {}, requiredAssets = []) {
  const visualAssets = requiredAssets.filter(sourceAssetRequiresRenderedUrl);
  if (!visualAssets.length) return { errors: [] };
  const rendersAny = visualAssets.some(asset => artifactCodeContainsAssetUrl(slug, asset, input));
  if (rendersAny) return { errors: [] };
  const labels = visualAssets.slice(0, 3).map(asset => `${asset.id}${asset.name ? ` (${asset.name})` : ''}`).join(', ');
  return {
    errors: [`Artifact does not render the required exact source asset ${labels}. Use the project Preview URL returned by inspect_design_asset instead of redrawing or reconstructing it.`],
  };
}

function requestRequiresVisibleMotion(text = '') {
  return /\b(?:animate|animated|animation|motion|moving|morph|loop|loops|kinetic|keyframes|timeline|microinteraction|transition)\b/i.test(String(text || ''));
}

function artifactMotionDiagnostics(input = {}, metadata = {}, requestText = '') {
  if (!requestRequiresVisibleMotion(requestText)) return { errors: [], warnings: [] };
  const slotCode = Array.isArray(metadata?.slots)
    ? metadata.slots.map(slot => slotHtmlWithInlineCode(slot)).join('\n')
    : '';
  const artboardCode = Array.isArray(metadata?.artboards)
    ? metadata.artboards.flatMap(artboard => (artboard.objects || []).map(object => [
      object.html,
      object.svg,
      object.css ? `<style>${object.css}</style>` : '',
      object.js ? `<script>${object.js}</script>` : '',
    ].filter(Boolean).join('\n'))).join('\n')
    : '';
  const code = [
    String(input.html || ''),
    String(input.css || ''),
    String(input.js || ''),
    slotCode,
    artboardCode,
  ].join('\n');
  const lower = code.toLowerCase();
  const libs = normalizeStringList(metadata.toolkitLibraries);
  const usesGasp = /\bsporetoolkit\.when\s*\(\s*['"]gsap['"]|\bgsap\./i.test(code);
  const hasCssAnimation = /@keyframes\b|\banimation(?:-[a-z-]+)?\s*:/i.test(code);
  const hasJsAnimation = usesGasp || /\brequestanimationframe\s*\(|\bsetinterval\s*\(|\banimate\s*\(/i.test(lower);
  const errors = [];
  const warnings = [];
  if (!hasCssAnimation && !hasJsAnimation) {
    errors.push('The request asks for animation/motion, but the artifact has no detectable CSS keyframes, animation declarations, GSAP usage, Web Animations API, requestAnimationFrame, or interval-driven motion.');
  }
  if (usesGasp && !libs.includes('gsap')) {
    errors.push('The artifact uses GSAP but metadata.toolkitLibraries does not include "gsap", so the preview will not inject the animation runtime.');
  }
  const needsPartSequencing = /\b(?:dot|dots|stroke|strokes|letter|letters|piece|pieces|segment|segments)\b/i.test(requestText) &&
    /\b(?:one[-\s]?by[-\s]?one|stagger|sequence|sequenced|sequential|each|individually|reveal)\b/i.test(requestText);
  const hasPartSequencing = /\bstagger\b|querySelectorAll\s*\(|\.forEach\s*\(|nth-child\s*\(|animation-delay\s*:|data-[\w-]*part|class\s*=\s*["'][^"']*(?:dot|stroke|letter|piece|segment)/i.test(code);
  if (needsPartSequencing && !hasPartSequencing) {
    errors.push('The request asks for piece-by-piece motion, but the artifact does not expose or target individual parts with a stagger/sequence.');
  }
  if (/\bsporetoolkit\.when\s*\(\s*['"]gsap['"]\s*,/i.test(code)) {
    warnings.push('The artifact uses callback-style SporeToolkit.when("gsap", fn). The preview runtime supports this for compatibility, but new artifacts should prefer SporeToolkit.when("gsap").then((gsap) => ...).');
  }
  return { errors, warnings };
}

function liveDraftVersionRowForUpdate(db, artifactId = '', opts = {}) {
  if (!artifactId) return null;
  const rows = db.prepare('SELECT * FROM design_artifact_versions WHERE artifact_id = ? ORDER BY created_at DESC').all(artifactId);
  if (opts.updateVersionId) {
    const explicit = rows.find(row => row.id === opts.updateVersionId);
    if (explicit) return explicit;
  }
  if (!opts.updateLatestLiveDraft) return null;
  const runId = String(opts.draftRunId || '').trim();
  return rows.find(row => {
    const meta = parseJson(row.metadata_json, {});
    if (!meta.liveDraft) return false;
    if (runId && meta.draftRunId !== runId) return false;
    return meta.draftEphemeral !== false || meta.draftStatus === 'running';
  }) || null;
}

function saveArtifact(api, slug, input = {}, opts = {}) {
  const project = projectManifest(api, slug);
  if (!project) throw new Error('Project not found');
  const existingMetadata = input.artifactId
    ? withDesignDb(api, slug, (db) => {
      const artifactMeta = parseJson(db.prepare('SELECT metadata_json FROM design_artifacts WHERE id = ?').get(input.artifactId)?.metadata_json, null);
      if (Array.isArray(artifactMeta?.slots) && artifactMeta.slots.length) return artifactMeta;
      const versionMeta = parseJson(db.prepare('SELECT metadata_json FROM design_artifact_versions WHERE artifact_id = ? ORDER BY created_at DESC LIMIT 1').get(input.artifactId)?.metadata_json, null);
      return Array.isArray(versionMeta?.slots) && versionMeta.slots.length ? versionMeta : artifactMeta;
    }, { allowMissing: true })
    : null;
  const prepared = prepareArtifactInput(input, existingMetadata);
  if (!opts.allowEmpty) validateArtifactContent(prepared);
  const renderability = (opts.allowEmpty || opts.skipRenderabilityCheck)
    ? { errors: [], warnings: [] }
    : artifactRenderabilityDiagnostics(prepared);
  if (renderability.errors.length) {
    throw new Error(`design artifact renderability check failed: ${renderability.errors.join(' ')}`);
  }
  const preserveLiveDraftMetadata = shouldPreserveLiveDraftMetadata(prepared, opts);
  const artifactId = prepared.artifactId || `artifact-${hash(`${prepared.title || 'artifact'}:${Date.now()}:${crypto.randomUUID()}`)}`;
  const now = nowIso();
  let artifact = null;
  let artifactMetadata = artifactMetadataFromInput(prepared, {});
  if (!preserveLiveDraftMetadata) artifactMetadata = stripLiveDraftMetadata(artifactMetadata);
  if (renderability.warnings.length) artifactMetadata.renderWarnings = renderability.warnings;
  const version = {
    id: `v-${Date.now()}-${hash(crypto.randomUUID(), 6)}`,
    html: String(prepared.html || ''),
    css: String(prepared.css || ''),
    js: String(prepared.js || ''),
    projectJson: prepared.projectJson || null,
    summary: String(prepared.summary || opts.changeSummary || '').trim(),
    changeSummary: String(opts.changeSummary || prepared.changeSummary || '').trim(),
    metadata: artifactMetadataFromInput({ ...prepared, metadata: prepared.versionMetadata || prepared.metadata }, artifactMetadata),
    createdAt: now,
  };
  if (!preserveLiveDraftMetadata) version.metadata = stripLiveDraftMetadata(version.metadata);
  withDesignDb(api, slug, (db) => {
    const existing = db.prepare('SELECT * FROM design_artifacts WHERE id = ?').get(artifactId);
    const updateVersionRow = existing ? liveDraftVersionRowForUpdate(db, artifactId, opts) : null;
    if (updateVersionRow) {
      version.id = updateVersionRow.id;
      version.createdAt = updateVersionRow.created_at || version.createdAt;
    }
    artifactMetadata = artifactMetadataFromInput(prepared, parseJson(existing?.metadata_json, artifactMetadata));
    if (!preserveLiveDraftMetadata) artifactMetadata = stripLiveDraftMetadata(artifactMetadata);
    if (renderability.warnings.length) artifactMetadata.renderWarnings = renderability.warnings;
    const projectAssets = readAssetsDb(db);
    const assetsById = new Map(projectAssets.map(asset => [asset.id, asset]));
    const assetIds = new Set(projectAssets.map(asset => asset.id));
    const referenceOnlyAssetIds = new Set(projectAssets.filter(sourceAssetIsReferenceOnly).map(asset => asset.id));
    const preparedForMetadata = cleanReferenceOnlySourceRefs(prepared, assetIds, referenceOnlyAssetIds);
    artifactMetadata = cleanReferenceOnlySourceRefs(artifactMetadata, assetIds, referenceOnlyAssetIds);
    const detectedSourceAssetIds = projectAssets
      .filter(asset => !sourceAssetIsReferenceOnly(asset))
      .filter(asset => artifactCodeContainsAssetUrl(slug, asset, prepared))
      .map(asset => asset.id);
    artifactMetadata.sourceAssetIds = Array.from(new Set([
      ...(artifactMetadata.sourceAssetIds || []),
      ...detectedSourceAssetIds,
    ])).filter(assetId => assetIds.has(assetId));
    const sourceAssetDiagnostics = artifactSourceAssetDiagnostics(
      slug,
      prepared,
      artifactMetadata.sourceAssetIds.map(assetId => assetsById.get(assetId)).filter(Boolean),
    );
    if (sourceAssetDiagnostics.errors.length) {
      throw new Error(`design artifact source asset check failed: ${sourceAssetDiagnostics.errors.join(' ')}`);
    }
    version.metadata = artifactMetadataFromInput({ ...preparedForMetadata, metadata: preparedForMetadata.versionMetadata || preparedForMetadata.metadata }, artifactMetadata);
    version.metadata = cleanReferenceOnlySourceRefs(version.metadata, assetIds, referenceOnlyAssetIds);
    if (!preserveLiveDraftMetadata) version.metadata = stripLiveDraftMetadata(version.metadata);
    if (renderability.warnings.length) version.metadata.renderWarnings = renderability.warnings;
    const title = String(prepared.title || existing?.title || 'Untitled artifact').trim();
    const summary = String(prepared.summary || existing?.summary || '').trim();
    if (!existing) {
      db.prepare(`
        INSERT INTO design_artifacts
          (id, title, summary, status, accepted_version_id, artifact_type, layout_mode, state_count, variant_count, metadata_json, created_at, updated_at)
        VALUES (?, ?, ?, 'draft', NULL, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        artifactId,
        title,
        summary,
        artifactMetadata.artifactType || 'board',
        artifactMetadata.layoutMode || 'options',
        artifactMetadata.stateCount || null,
        artifactMetadata.variantCount || null,
        JSON.stringify(artifactMetadata),
        now,
        now,
      );
    } else {
      db.prepare(`
        UPDATE design_artifacts
        SET title = ?, summary = ?, artifact_type = ?, layout_mode = ?, state_count = ?, variant_count = ?, metadata_json = ?, updated_at = ?
        WHERE id = ?
      `).run(
        title,
        summary,
        artifactMetadata.artifactType || 'board',
        artifactMetadata.layoutMode || 'options',
        artifactMetadata.stateCount || null,
        artifactMetadata.variantCount || null,
        JSON.stringify(artifactMetadata),
        now,
        artifactId,
      );
    }
    db.prepare('DELETE FROM design_artifact_sources WHERE artifact_id = ?').run(artifactId);
    const sourceStmt = db.prepare('INSERT OR IGNORE INTO design_artifact_sources (artifact_id, asset_id) VALUES (?, ?)');
    for (const assetId of artifactMetadata.sourceAssetIds || []) sourceStmt.run(artifactId, assetId);
    if (updateVersionRow) {
      db.prepare(`
        UPDATE design_artifact_versions
        SET html = ?, css = ?, js = ?, project_json = ?, summary = ?, change_summary = ?, metadata_json = ?
        WHERE id = ? AND artifact_id = ?
      `).run(version.html, version.css, version.js, version.projectJson ? JSON.stringify(version.projectJson) : '', version.summary, version.changeSummary, JSON.stringify(version.metadata), version.id, artifactId);
    } else {
      db.prepare(`
        INSERT INTO design_artifact_versions
          (id, artifact_id, html, css, js, project_json, summary, change_summary, metadata_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(version.id, artifactId, version.html, version.css, version.js, version.projectJson ? JSON.stringify(version.projectJson) : '', version.summary, version.changeSummary, JSON.stringify(version.metadata), version.createdAt);
    }
    artifact = readArtifactsDb(db).find(a => a.id === artifactId);
  });
  upsertArtifactNode(api, slug, artifact, version);
  return {
    artifact,
    version,
    previewUrl: `/api/design/projects/${encodeURIComponent(slug)}/artifacts/${encodeURIComponent(artifact.id)}/versions/${encodeURIComponent(version.id)}/preview`,
  };
}

function slimArtifactToolResult(saved) {
  const artifact = saved?.artifact || {};
  const version = saved?.version || {};
  return {
    artifact: {
      id: artifact.id || null,
      title: artifact.title || '',
      summary: artifact.summary || '',
      status: artifact.status || 'draft',
      acceptedVersionId: artifact.acceptedVersionId || null,
      artifactType: artifact.artifactType || artifact.metadata?.artifactType || 'board',
      layoutMode: artifact.layoutMode || artifact.metadata?.layoutMode || 'options',
      stateCount: artifact.stateCount || artifact.metadata?.stateCount || null,
      variantCount: artifact.variantCount || artifact.metadata?.variantCount || null,
      sourceAssetIds: artifact.sourceAssetIds || artifact.metadata?.sourceAssetIds || [],
      metadata: compactArtifactMetadata(artifact.metadata || {}),
      versionCount: Array.isArray(artifact.versions) ? artifact.versions.length : null,
    },
    version: {
      id: version.id || null,
      summary: version.summary || '',
      changeSummary: version.changeSummary || '',
      metadata: compactArtifactMetadata(version.metadata || artifact.metadata || {}),
      createdAt: version.createdAt || null,
      htmlChars: String(version.html || '').length,
      cssChars: String(version.css || '').length,
      jsChars: String(version.js || '').length,
      projectJsonChars: version.projectJson ? JSON.stringify(version.projectJson).length : 0,
    },
    previewUrl: saved?.previewUrl || null,
    verification: { required: true, tool: 'verify_design_board', status: 'pending' },
    note: 'Board project data was stored in the project database and is available in the canvas preview. Run verify_design_board before final delivery. Do not repeat the full HTML/CSS/JS in chat.',
  };
}

function upsertArtifactNode(api, slug, artifact, version = null) {
  const handle = openGraphDb(api, slug);
  if (!handle?.db) return;
  try {
    ensureNode(handle.db, {
      id: artifact.id,
      label: artifact.title,
      type: 'design_artifact',
      description: artifact.summary || 'Versioned Persona Design artifact',
      importance: artifact.status === 'accepted' ? 9 : 7,
      extra: {
        designArtifact: true,
        artifactId: artifact.id,
        artifactType: artifact.artifactType || artifact.metadata?.artifactType || 'board',
        layoutMode: artifact.layoutMode || artifact.metadata?.layoutMode || 'options',
        engine: artifact.metadata?.engine || '',
        stateCount: artifact.stateCount || artifact.metadata?.stateCount || null,
        variantCount: artifact.variantCount || artifact.metadata?.variantCount || null,
        artboardIds: artifact.metadata?.artboardIds || [],
        sourceAssetIds: artifact.sourceAssetIds || artifact.metadata?.sourceAssetIds || [],
        toolkitLibraries: artifact.metadata?.toolkitLibraries || [],
        acceptedVersionId: artifact.acceptedVersionId || null,
        versionCount: artifact.versions?.length || 0,
      },
    });
    replaceAspectAttributes(handle.db, artifact.id, 'versions', [
      `Status: ${artifact.status || 'draft'}`,
      `Artifact type: ${artifact.artifactType || artifact.metadata?.artifactType || 'board'}`,
      `Layout mode: ${artifact.layoutMode || artifact.metadata?.layoutMode || 'options'}`,
      artifact.metadata?.engine ? `Engine: ${artifact.metadata.engine}` : '',
      `Versions: ${artifact.versions?.length || 0}`,
      artifact.metadata?.artboardIds?.length ? `Artboards: ${artifact.metadata.artboardIds.join(', ')}` : '',
      artifact.stateCount || artifact.metadata?.stateCount ? `States shown: ${artifact.stateCount || artifact.metadata?.stateCount}` : '',
      artifact.variantCount || artifact.metadata?.variantCount ? `Variants shown: ${artifact.variantCount || artifact.metadata?.variantCount}` : '',
      artifact.metadata?.slotCanvas ? `Slot canvas: ${(artifact.metadata?.slotIds || []).join(', ') || artifact.metadata?.slotCount || 'yes'}` : '',
      artifact.metadata?.toolkitLibraries?.length ? `Toolkit libraries: ${artifact.metadata.toolkitLibraries.join(', ')}` : '',
      (artifact.sourceAssetIds || artifact.metadata?.sourceAssetIds || []).length ? `Source assets: ${(artifact.sourceAssetIds || artifact.metadata?.sourceAssetIds || []).join(', ')}` : '',
      artifact.acceptedVersionId ? `Accepted version: ${artifact.acceptedVersionId}` : '',
      version?.summary ? `Latest change: ${version.summary}` : '',
    ], artifact.status === 'accepted' ? 9 : 7);
    ensureEdge(handle.db, `design-project-${hash(slug)}`, artifact.id, 'produces_artifact', 0.9);
  } finally {
    handle.close();
  }
  getRegistry(api)?.refreshStats?.(slug);
}

function upsertDecisionNode(api, slug, entry) {
  const handle = openGraphDb(api, slug);
  if (!handle?.db) return;
  try {
    ensureNode(handle.db, {
      id: entry.id,
      label: entry.title,
      type: 'design_decision',
      description: entry.summary || entry.rationale,
      importance: entry.status === 'accepted' ? 8 : 6,
      extra: { designDecision: true, ...entry },
    });
    replaceAspectAttributes(handle.db, entry.id, 'decision', [
      `Status: ${entry.status}`,
      entry.summary,
      entry.rationale ? `Rationale: ${entry.rationale}` : '',
    ], entry.status === 'accepted' ? 8 : 6);
    if (entry.artifactId) {
      const artifact = handle.db.prepare('SELECT id FROM nodes WHERE id = ?').get(entry.artifactId);
      if (artifact) ensureEdge(handle.db, entry.id, entry.artifactId, 'applies_to', 0.8);
    }
    const projectNode = `design-project-${hash(slug)}`;
    const anchor = handle.db.prepare('SELECT id FROM nodes WHERE id = ?').get(projectNode);
    if (anchor) ensureEdge(handle.db, projectNode, entry.id, 'records_decision', 0.8);
  } finally {
    handle.close();
  }
  getRegistry(api)?.refreshStats?.(slug);
}

function syncProjectGraphNodes(api, slug) {
  const project = fallbackProjectManifest(api, slug);
  seedDesignReferences(api, slug, 'project');
  writeProjectNode(api, project);
  syncProjectAssetNodes(api, slug);
  upsertDesignCodeIndexNode(api, slug);
  const bundle = readProjectBundle(api, slug);
  for (const artifact of bundle?.artifacts || []) {
    const latest = (artifact.versions || [])[artifact.versions.length - 1] || null;
    upsertArtifactNode(api, slug, artifact, latest);
  }
  for (const decision of bundle?.decisions || []) {
    upsertDecisionNode(api, slug, decision);
  }
}

function interruptStaleLiveDrafts(api, slug, reason = 'startup') {
  const candidates = withDesignDb(api, slug, (db) => readArtifactsDb(db)
    .filter(artifact => {
      const metadata = artifact.metadata || {};
      return metadata.liveDraft === true &&
        (metadata.draftStatus === 'running' || metadata.draftEphemeral === true);
    })
    .map(artifact => ({
      id: artifact.id,
      title: artifact.title,
      summary: artifact.summary,
      artifactType: artifact.artifactType,
      layoutMode: artifact.layoutMode,
      stateCount: artifact.stateCount,
      variantCount: artifact.variantCount,
      sourceAssetIds: artifact.sourceAssetIds || [],
      metadata: artifact.metadata || {},
    })), { allowMissing: true }) || [];

  let interrupted = 0;
  for (const artifact of candidates) {
    const metadata = plainObject(artifact.metadata);
    const rawItems = Array.isArray(metadata.artboards) && metadata.artboards.length
      ? metadata.artboards
      : (Array.isArray(metadata.slots) ? metadata.slots : []);
    const useArtboards = Array.isArray(metadata.artboards) && metadata.artboards.length;
    if (!rawItems.length) continue;
    let failedSlotCount = 0;
    const nextItems = rawItems.map((slot, index) => {
      if (!slotLooksLikePlaceholder(slot)) return slot;
      failedSlotCount += 1;
      return useArtboards
        ? liveDraftFailedArtboard(slot, index, metadata, 'Draft interrupted by restart before this artboard returned.')
        : liveDraftFailedSlot(slot, index, metadata, 'Draft interrupted by restart before this slot returned.');
    });
    const completedSlotCount = Math.max(0, nextItems.length - failedSlotCount);
    const interruptedAt = nowIso();
    try {
      saveArtifact(api, slug, {
        artifactId: artifact.id,
        title: artifact.title,
        summary: artifact.summary,
        artifactType: artifact.artifactType,
        layoutMode: artifact.layoutMode,
        stateCount: artifact.stateCount,
        variantCount: artifact.variantCount,
        sourceAssetIds: artifact.sourceAssetIds,
        toolkitLibraries: metadata.toolkitLibraries || [],
        canvasTitle: metadata.canvasTitle || artifact.title,
        replaceArtboards: useArtboards,
        replaceSlots: !useArtboards,
        ...(useArtboards ? { artboards: nextItems } : { slots: nextItems }),
        metadata: {
          ...metadata,
          liveDraft: true,
          draftEphemeral: false,
          draftStatus: 'interrupted',
          draftInterruptedAt: interruptedAt,
          draftInterruptReason: reason,
          completedArtboardCount: completedSlotCount,
          failedArtboardCount: failedSlotCount,
          completedSlotCount,
          failedSlotCount,
        },
      }, {
        allowEmpty: true,
        updateLatestLiveDraft: true,
        draftRunId: metadata.draftRunId || '',
        changeSummary: `Marked live draft interrupted after ${reason}.`,
      });
      interrupted += 1;
    } catch (e) {
      api.getLogger?.().warn?.(`Could not interrupt stale live draft ${artifact.id} in ${slug}: ${e.message}`);
    }
  }
  return interrupted;
}

function recordDecision(api, slug, decision = {}) {
  const project = projectManifest(api, slug);
  if (!project) throw new Error('Project not found');
  const entry = {
    id: decision.id || `decision-${hash(`${decision.title || decision.summary || 'decision'}:${Date.now()}:${crypto.randomUUID()}`)}`,
    title: String(decision.title || 'Design decision').trim(),
    summary: String(decision.summary || decision.content || '').trim(),
    rationale: String(decision.rationale || '').trim(),
    status: String(decision.status || 'accepted').trim(),
    artifactId: decision.artifactId || null,
    versionId: decision.versionId || null,
    sourceAssetIds: Array.isArray(decision.sourceAssetIds) ? decision.sourceAssetIds : [],
    createdAt: nowIso(),
  };
  withDesignDb(api, slug, (db) => {
    db.prepare(`
      INSERT INTO design_decisions
        (id, title, summary, rationale, status, artifact_id, version_id, source_asset_ids_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      entry.id,
      entry.title,
      entry.summary,
      entry.rationale,
      entry.status,
      entry.artifactId,
      entry.versionId,
      JSON.stringify(entry.sourceAssetIds || []),
      entry.createdAt,
    );
  });
  upsertDecisionNode(api, slug, entry);
  return entry;
}

function normalizedTags(tags) {
  if (!Array.isArray(tags)) return [];
  return [...new Set(tags
    .map(tag => String(tag || '').trim().toLowerCase())
    .filter(Boolean)
    .slice(0, 12))];
}

function recordLearning(api, slug, learning = {}) {
  const project = projectManifest(api, slug);
  if (!project) throw new Error('Project not found');
  const lesson = String(learning.lesson || learning.summary || '').trim();
  if (!lesson) throw new Error('lesson is required');
  const scope = learning.scope === 'shared' ? 'shared' : 'project';
  const entry = {
    id: learning.id || `learning-${hash(`${learning.title || lesson}:${Date.now()}:${crypto.randomUUID()}`)}`,
    title: String(learning.title || 'Design learning').trim().slice(0, 160),
    summary: String(learning.summary || lesson).trim().slice(0, 1200),
    lesson,
    failure: String(learning.failure || '').trim(),
    repair: String(learning.repair || '').trim(),
    status: String(learning.status || 'active').trim().slice(0, 40),
    scope,
    artifactId: learning.artifactId || null,
    versionId: learning.versionId || null,
    tags: normalizedTags(learning.tags),
    createdAt: nowIso(),
  };

  const savedGraphs = [];
  const writeLearning = (graphSlug, shared = false) => {
    if (!graphSlug) return;
    const handle = openGraphDb(api, graphSlug);
    if (!handle?.db) return;
    try {
      ensureNode(handle.db, {
        id: entry.id,
        label: entry.title,
        type: 'design_learning',
        description: entry.summary,
        importance: shared ? 8 : 7,
        extra: { designLearning: true, projectSlug: slug, shared, ...entry },
      });
      replaceAspectAttributes(handle.db, entry.id, 'lesson', [
        `Scope: ${entry.scope}`,
        entry.lesson,
        entry.summary && entry.summary !== entry.lesson ? `Summary: ${entry.summary}` : '',
        entry.tags.length ? `Tags: ${entry.tags.join(', ')}` : '',
      ], shared ? 8 : 7);
      replaceAspectAttributes(handle.db, entry.id, 'failure_repair', [
        entry.failure ? `Failure: ${entry.failure}` : '',
        entry.repair ? `Repair: ${entry.repair}` : '',
        entry.artifactId ? `Artifact: ${entry.artifactId}` : '',
        entry.versionId ? `Version: ${entry.versionId}` : '',
      ], shared ? 8 : 7);
      if (shared) {
        const anchor = handle.db.prepare('SELECT id FROM nodes WHERE id = ?').get('ref-spore-design-pattern-quality');
        if (anchor) ensureEdge(handle.db, 'ref-spore-design-pattern-quality', entry.id, 'captures_learning', 0.75);
      } else {
        const projectNode = `design-project-${hash(slug)}`;
        const anchor = handle.db.prepare('SELECT id FROM nodes WHERE id = ?').get(projectNode);
        if (anchor) ensureEdge(handle.db, projectNode, entry.id, 'records_learning', 0.85);
        if (entry.artifactId) {
          const artifact = handle.db.prepare('SELECT id FROM nodes WHERE id = ?').get(entry.artifactId);
          if (artifact) ensureEdge(handle.db, entry.id, entry.artifactId, 'learned_from', 0.7);
        }
      }
      savedGraphs.push(graphSlug);
    } finally {
      handle.close();
    }
  };

  writeLearning(slug, false);
  if (scope === 'shared') writeLearning(ensureDesignKb(api), true);
  const registry = getRegistry(api);
  for (const graphSlug of savedGraphs) registry?.refreshStats?.(graphSlug);
  return { ...entry, savedGraphs };
}

function requestDesignBrief(api, slug, input = {}) {
  const questions = Array.isArray(input.questions) ? input.questions : [];
  const normalized = questions.map((q, index) => ({
    id: safeSlug(q.id || q.label || `brief-question-${index + 1}`, `brief-question-${index + 1}`),
    label: String(q.label || q.id || `Question ${index + 1}`).trim().slice(0, 80),
    question: String(q.question || q.prompt || q.label || '').trim().slice(0, 800),
    required: q.required !== false,
    placeholder: String(q.placeholder || '').trim().slice(0, 160),
  })).filter(q => q.question).slice(0, 6);
  if (!normalized.length) throw new Error('At least one brief question is required');
  const reason = String(input.reason || 'Additional brief information is needed.').trim();
  const suggestions = normalizeStringList(input.suggestions).slice(0, 8);
  const decisions = normalized.map(q => recordDecision(api, slug, {
    title: `Brief question: ${q.label || q.id}`,
    summary: q.question,
    rationale: reason,
    status: 'open',
  }));
  return {
    briefIntake: {
      reason,
      questions: normalized,
      suggestions,
      decisionIds: decisions.map(d => d.id),
    },
    note: 'Ask these focused questions in chat now. Once the user answers, update the project brief or design system as needed.',
  };
}

function promoteAcceptedPattern(api, slug, artifact, version, decision) {
  const kbSlug = ensureDesignKb(api);
  if (!kbSlug) return null;
  const handle = openGraphDb(api, kbSlug);
  if (!handle?.db) return null;
  const patternId = `design-pattern-${hash(`${slug}:${artifact.id}:${version.id}`)}`;
  try {
    ensureNode(handle.db, {
      id: patternId,
      label: artifact.title,
      type: 'design_pattern',
      description: artifact.summary || version.summary || 'Accepted Persona Design artifact pattern',
      importance: 8,
      extra: {
        designPattern: true,
        sourceProjectSlug: slug,
        artifactId: artifact.id,
        versionId: version.id,
      },
    });
    replaceAspectAttributes(handle.db, patternId, 'accepted_pattern', [
      artifact.summary || version.summary,
      decision?.summary ? `Accepted because: ${decision.summary}` : '',
      `Source project: ${slug}`,
      `Artifact version: ${artifact.id}/${version.id}`,
    ], 8);
  } finally {
    handle.close();
  }
  getRegistry(api)?.refreshStats?.(kbSlug);
  return patternId;
}

function acceptArtifactVersion(api, slug, artifactId, versionId, body = {}) {
  let artifact = null;
  let version = null;
  withDesignDb(api, slug, (db) => {
    const artifactRow = db.prepare('SELECT * FROM design_artifacts WHERE id = ?').get(artifactId);
    if (!artifactRow) throw new Error('Artifact not found');
    const versionRow = db.prepare('SELECT * FROM design_artifact_versions WHERE artifact_id = ? AND id = ?').get(artifactId, versionId);
    if (!versionRow) throw new Error('Artifact version not found');
    db.prepare('UPDATE design_artifacts SET status = ?, accepted_version_id = ?, updated_at = ? WHERE id = ?')
      .run('accepted', versionId, nowIso(), artifactId);
    artifact = readArtifactsDb(db).find(a => a.id === artifactId);
    version = artifact?.versions?.find(v => v.id === versionId) || null;
  });
  upsertArtifactNode(api, slug, artifact, version);
  const decision = recordDecision(api, slug, {
    title: body.title || `Accepted ${artifact.title}`,
    summary: body.notes || body.summary || version.summary || 'Accepted artifact version',
    rationale: body.rationale || '',
    status: 'accepted',
    artifactId,
    versionId,
  });
  const promotedPatternId = promoteAcceptedPattern(api, slug, artifact, version, decision);
  return { artifact, version, decision, promotedPatternId };
}

function artifactPreview(api, slug, artifactId, versionId, opts = {}) {
  const found = withDesignDb(api, slug, (db) => {
    const artifact = readArtifactsDb(db).find(a => a.id === artifactId);
    const version = artifact?.versions?.find(v => v.id === versionId) || null;
    return { artifact, version };
  });
  const artifact = found?.artifact;
  const version = found?.version;
  if (!artifact) throw new Error('Artifact not found');
  if (!version) throw new Error('Artifact version not found');
  return buildArtifactPreview(version, artifact.title, opts);
}

let ZIP_CRC_TABLE = null;

function zipCrc32(buffer) {
  if (!ZIP_CRC_TABLE) {
    ZIP_CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      return c >>> 0;
    });
  }
  let crc = 0xffffffff;
  for (const byte of buffer) crc = ZIP_CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function zipDosTime(date = new Date()) {
  const year = Math.max(1980, date.getFullYear());
  const dosTime = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
  const dosDate = ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  return { dosTime, dosDate };
}

function listFilesRecursive(rootDir) {
  const out = [];
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out.push(full);
    }
  };
  walk(rootDir);
  return out.sort();
}

function writeZipFromDirectory(rootDir, outPath) {
  const files = listFilesRecursive(rootDir);
  const chunks = [];
  const central = [];
  let offset = 0;
  const { dosTime, dosDate } = zipDosTime();
  for (const file of files) {
    const rel = path.relative(rootDir, file).split(path.sep).join('/');
    if (!rel || rel.startsWith('..')) continue;
    const name = Buffer.from(rel);
    const raw = fs.readFileSync(file);
    const compressedCandidate = zlib.deflateRawSync(raw);
    const useCompressed = compressedCandidate.length < raw.length;
    const data = useCompressed ? compressedCandidate : raw;
    const method = useCompressed ? 8 : 0;
    const crc = zipCrc32(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, name, data);

    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50, 0);
    dir.writeUInt16LE(20, 4);
    dir.writeUInt16LE(20, 6);
    dir.writeUInt16LE(0, 8);
    dir.writeUInt16LE(method, 10);
    dir.writeUInt16LE(dosTime, 12);
    dir.writeUInt16LE(dosDate, 14);
    dir.writeUInt32LE(crc, 16);
    dir.writeUInt32LE(data.length, 20);
    dir.writeUInt32LE(raw.length, 24);
    dir.writeUInt16LE(name.length, 28);
    dir.writeUInt16LE(0, 30);
    dir.writeUInt16LE(0, 32);
    dir.writeUInt16LE(0, 34);
    dir.writeUInt16LE(0, 36);
    dir.writeUInt32LE(0, 38);
    dir.writeUInt32LE(offset, 42);
    central.push(dir, name);
    offset += local.length + name.length + data.length;
  }
  const centralSize = central.reduce((sum, chunk) => sum + chunk.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  ensureDir(path.dirname(outPath));
  fs.writeFileSync(outPath, Buffer.concat([...chunks, ...central, end]));
}

function projectFileUrl(slug, relPath) {
  return `/files/design/projects/${encodeURIComponent(slug)}/${encodeUrlPath(relPath)}`;
}

function normalizedAssetRel(value) {
  const clean = String(value || '').split(/[?#]/)[0].replace(/^\/+/, '');
  try {
    return decodeURIComponent(clean).split('/').filter(Boolean).join('/');
  } catch {
    return clean.split('/').filter(Boolean).join('/');
  }
}

function relativePrefix(fromDir, rootDir) {
  const rel = path.relative(fromDir, rootDir).split(path.sep).filter(Boolean).join('/');
  return rel ? `${rel}/` : '';
}

function copyHandoffAssets(api, slug, bundle, packageDir) {
  const root = projectDir(api, slug);
  const assetsDir = path.join(packageDir, 'assets');
  ensureDir(assetsDir);
  const refs = new Map();
  const exported = [];
  for (const asset of bundle.assets || []) {
    const src = assetAnalyzerPath(api, slug, asset);
    const exists = src && fs.existsSync(src) && isInsidePath(root, src);
    const fileName = `${safeFileName(asset.id || 'asset')}-${safeFileName(asset.name || path.basename(asset.path || ''), 'asset')}`;
    const exportRel = `assets/${fileName}`;
    if (exists) fs.copyFileSync(src, path.join(packageDir, exportRel));
    const sourceRel = normalizedAssetRel(asset.path);
    if (sourceRel) refs.set(sourceRel, exportRel);
    exported.push({
      id: asset.id,
      name: asset.name,
      kind: asset.kind,
      mimeType: asset.mimeType,
      bytes: asset.bytes,
      originalPath: asset.path,
      exportPath: exists ? exportRel : null,
      copied: !!exists,
      previewUrl: assetPublicUrl(slug, asset),
      analysisStatus: asset.analysisStatus,
      ingestion: asset.metadata?.ingestion || null,
      notes: asset.notes || '',
    });
  }
  return { refs, assets: exported };
}

function handoffToolkitFileNames(artifact, version) {
  const names = new Set();
  for (const id of [
    ...(artifact?.metadata?.toolkitLibraries || []),
    ...(version?.metadata?.toolkitLibraries || []),
  ]) {
    const def = DESIGN_TOOLKIT_LIBRARIES[id];
    if (def?.file) names.add(def.file);
  }
  for (const text of [version?.html, version?.css, version?.js]) {
    for (const match of String(text || '').matchAll(/\/api\/design\/toolkit\/([^"'()\s<>]+)/g)) {
      const clean = safeFileName(path.basename(match[1] || ''), '');
      if (DESIGN_TOOLKIT_ASSET_NAMES.has(clean)) names.add(clean);
    }
  }
  return [...names];
}

function copyHandoffToolkit(files, packageDir) {
  const exported = [];
  if (!files.length) return exported;
  ensureDir(path.join(packageDir, 'toolkit'));
  for (const fileName of files) {
    const asset = resolveToolkitRenderAsset(fileName);
    if (!asset) continue;
    const rel = `toolkit/${asset.clean}`;
    fs.copyFileSync(asset.filePath, path.join(packageDir, rel));
    exported.push({ fileName: asset.clean, path: rel });
  }
  return exported;
}

function rewriteHandoffRefs(text, slug, assetRefs, toolkitFiles, prefix) {
  const toolkit = new Set(toolkitFiles);
  return String(text || '')
    .replace(/\/files\/design\/projects\/([^\/"'()\s<>]+)\/([^"'()\s<>]+)/g, (match, encodedSlug, rel) => {
      let decodedSlug = encodedSlug;
      try { decodedSlug = decodeURIComponent(encodedSlug); } catch {}
      if (decodedSlug !== slug) return match;
      const exportRel = assetRefs.get(normalizedAssetRel(rel));
      return exportRel ? `${prefix}${exportRel}` : match;
    })
    .replace(/\/api\/design\/toolkit\/([^"'()\s<>]+)/g, (match, fileName) => {
      const clean = safeFileName(path.basename(String(fileName || '').split(/[?#]/)[0]), '');
      return toolkit.has(clean) ? `${prefix}toolkit/${clean}` : match;
    });
}

function selectedArtifactVersions(bundle, input = {}) {
  const out = [];
  const acceptedOnly = input.acceptedOnly === true;
  for (const artifact of bundle.artifacts || []) {
    const versions = artifact.versions || [];
    if (!versions.length) continue;
    const accepted = artifact.acceptedVersionId
      ? versions.find(v => v.id === artifact.acceptedVersionId)
      : null;
    if (input.includeAllVersions === true) {
      for (const version of versions) out.push({ artifact, version, accepted: artifact.acceptedVersionId === version.id });
      continue;
    }
    if (accepted) out.push({ artifact, version: accepted, accepted: true });
    else if (!acceptedOnly) out.push({ artifact, version: versions[versions.length - 1], accepted: false });
  }
  return out;
}

function collectHandoffColors(bundle, selected) {
  const values = new Set();
  const addFrom = text => {
    for (const match of String(text || '').matchAll(/#[0-9a-fA-F]{3,8}\b/g)) values.add(match[0].toLowerCase());
  };
  addFrom(JSON.stringify(bundle.designSystem?.tokens || {}));
  addFrom((bundle.designSystem?.rules || []).join('\n'));
  for (const { version } of selected) addFrom(`${version.html}\n${version.css}\n${version.js}`);
  for (const asset of bundle.assets || []) {
    addFrom(JSON.stringify(asset.metadata || {}));
  }
  return [...values].sort().slice(0, 48);
}

function collectHandoffFonts(selected, bundle) {
  const fonts = new Set();
  const add = text => {
    for (const match of String(text || '').matchAll(/font-family\s*:\s*([^;}{]+)/gi)) {
      fonts.add(match[1].replace(/["']/g, '').trim().slice(0, 120));
    }
  };
  add(JSON.stringify(bundle.designSystem?.tokens || {}));
  for (const { version } of selected) add(`${version.html}\n${version.css}`);
  return [...fonts].filter(Boolean).slice(0, 24);
}

function latestAnalysisForAsset(bundle, assetId) {
  return (bundle.assetAnalyses || [])
    .filter(a => a.assetId === assetId && a.analysis)
    .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))[0] || null;
}

function handoffReadme(bundle, selected, exportedAssets, manifest, input = {}) {
  const colors = collectHandoffColors(bundle, selected);
  const fonts = collectHandoffFonts(selected, bundle);
  const rules = bundle.designSystem?.rules || [];
  const accepted = bundle.decisions?.filter(d => d.status === 'accepted') || [];
  const open = bundle.decisions?.filter(d => d.status === 'open') || [];
  const lines = [
    `# ${bundle.project.name} - Persona Design Handoff`,
    '',
    `Generated: ${manifest.exportedAt}`,
    '',
    '## Purpose',
    'This package is intended for a coding agent or implementation engineer. Use the included artifact previews and source files as the source of truth for reproducing the redesign. Assets have been copied into this package and Persona asset URLs inside artifact files have been rewritten to local relative paths.',
    input.notes ? `\nExporter notes: ${input.notes}` : '',
    '',
    '## Project Brief',
    bundle.project.brief || bundle.project.description || 'No brief recorded.',
    bundle.project.aspirations ? `\nAspirations / constraints: ${bundle.project.aspirations}` : '',
    '',
    '## Design Cues',
    colors.length ? `Colors observed: ${colors.join(', ')}` : 'Colors observed: none extracted.',
    fonts.length ? `Typography observed: ${fonts.join(' | ')}` : 'Typography observed: none extracted.',
    rules.length ? `Rules/cues:\n${rules.map(rule => `- ${rule}`).join('\n')}` : 'Rules/cues: none recorded.',
    '',
    '## Included Artifacts',
    selected.length ? selected.map(({ artifact, version, accepted }) => {
      const entry = manifest.artifacts.find(a => a.artifactId === artifact.id && a.versionId === version.id);
      return [
        `- ${artifact.title} (${artifact.artifactType}/${artifact.layoutMode}${accepted ? ', accepted' : ''})`,
        `  - Preview: ${entry?.previewPath || 'n/a'}`,
        `  - Source: ${entry?.sourceHtmlPath || 'n/a'}, ${entry?.cssPath || 'no css'}, ${entry?.jsPath || 'no js'}`,
        artifact.summary ? `  - Summary: ${artifact.summary}` : '',
        version.summary ? `  - Version summary: ${version.summary}` : '',
        (artifact.sourceAssetIds || []).length ? `  - Source asset IDs: ${(artifact.sourceAssetIds || []).join(', ')}` : '',
      ].filter(Boolean).join('\n');
    }).join('\n') : 'No artifacts were available.',
    '',
    '## Assets',
    exportedAssets.length ? exportedAssets.map(asset => {
      const analysis = latestAnalysisForAsset(bundle, asset.id);
      const visual = asset.ingestion?.visualSummary || analysis?.analysis || '';
      return [
        `- ${asset.name} (${asset.id})`,
        `  - Package path: ${asset.exportPath || 'not copied'}`,
        `  - Type/status: ${asset.kind || 'asset'} / ${asset.mimeType || 'unknown'} / ${asset.analysisStatus || 'recorded'}`,
        visual ? `  - Visual/analysis summary: ${truncateText(visual, 500)}` : '',
      ].filter(Boolean).join('\n');
    }).join('\n') : 'No uploaded assets were available.',
    '',
    '## Accepted Decisions',
    accepted.length ? accepted.map(d => `- ${d.title}: ${d.summary}${d.rationale ? ` (${d.rationale})` : ''}`).join('\n') : 'No accepted decisions recorded.',
    '',
    '## Open Questions',
    open.length ? open.map(d => `- ${d.title}: ${d.summary}`).join('\n') : 'No open questions recorded.',
    '',
    '## Implementation Notes',
    '- Start from `manifest.json` to locate every artifact preview/source file and copied asset.',
    '- Treat `preview.html` files as visual references and `source.html`, `styles.css`, and `behavior.js` as reusable implementation source.',
    '- Preserve labeled slots/state names from the artifacts when converting designs into app components.',
    '- If an uploaded logo or brand mark appears in an artifact, use the copied asset file instead of redrawing it.',
  ].filter(line => line !== '').join('\n');
  return `${lines}\n`;
}

function latestHandoffSummary(api, slug) {
  return readJsonFile(path.join(projectDir(api, slug), 'handoffs', 'latest.json'), null);
}

function exportProject(api, slug, input = {}) {
  const bundle = readProjectBundle(api, slug);
  if (!bundle) throw new Error('Project not found');
  const stamp = nowIso().replace(/[:.]/g, '-');
  const baseName = `handoff-${safeSlug(bundle.project.name || slug)}-${stamp}`;
  const handoffsDir = path.join(projectDir(api, slug), 'handoffs');
  const packageDir = path.join(handoffsDir, baseName);
  ensureDir(packageDir);
  const selected = selectedArtifactVersions(bundle, input);
  const { refs: assetRefs, assets: exportedAssets } = copyHandoffAssets(api, slug, bundle, packageDir);
  const toolkitFiles = new Set();
  for (const { artifact, version } of selected) {
    for (const fileName of handoffToolkitFileNames(artifact, version)) toolkitFiles.add(fileName);
  }
  const exportedToolkit = copyHandoffToolkit([...toolkitFiles], packageDir);
  const manifest = {
    format: 'spore-design-export',
    version: 2,
    exportedAt: nowIso(),
    project: bundle.project,
    notes: input.notes || '',
    designSystem: bundle.designSystem,
    assets: exportedAssets,
    toolkit: exportedToolkit,
    artifacts: [],
    decisions: bundle.decisions || [],
    acceptedDecisions: (bundle.decisions || []).filter(d => d.status === 'accepted'),
    openQuestions: (bundle.decisions || []).filter(d => d.status === 'open'),
  };
  for (const [index, item] of selected.entries()) {
    const { artifact, version, accepted } = item;
    const artifactSlug = `${String(index + 1).padStart(2, '0')}-${safeSlug(artifact.title || artifact.id, artifact.id)}`;
    const versionSlug = safeSlug(version.id || 'version', 'version');
    const versionDir = path.join(packageDir, 'artifacts', artifactSlug, versionSlug);
    ensureDir(versionDir);
    const prefix = relativePrefix(versionDir, packageDir);
    const preview = rewriteHandoffRefs(buildArtifactPreview(version, artifact.title), slug, assetRefs, toolkitFiles, prefix);
    const html = rewriteHandoffRefs(version.html || '', slug, assetRefs, toolkitFiles, prefix);
    const css = rewriteHandoffRefs(version.css || '', slug, assetRefs, toolkitFiles, prefix);
    const js = rewriteHandoffRefs(version.js || '', slug, assetRefs, toolkitFiles, prefix);
    fs.writeFileSync(path.join(versionDir, 'preview.html'), preview);
    fs.writeFileSync(path.join(versionDir, 'source.html'), html);
    if (version.projectJson) writeJsonFile(path.join(versionDir, 'project.json'), version.projectJson);
    if (css.trim()) fs.writeFileSync(path.join(versionDir, 'styles.css'), css);
    if (js.trim()) fs.writeFileSync(path.join(versionDir, 'behavior.js'), js);
    const metadata = {
      artifact: {
        id: artifact.id,
        title: artifact.title,
        summary: artifact.summary,
        status: artifact.status,
        artifactType: artifact.artifactType,
        layoutMode: artifact.layoutMode,
        stateCount: artifact.stateCount,
        variantCount: artifact.variantCount,
        sourceAssetIds: artifact.sourceAssetIds || [],
        metadata: artifact.metadata || {},
      },
      version: {
        id: version.id,
        summary: version.summary,
        changeSummary: version.changeSummary,
        metadata: version.metadata || {},
        createdAt: version.createdAt,
      },
      accepted,
    };
    writeJsonFile(path.join(versionDir, 'metadata.json'), metadata);
    manifest.artifacts.push({
      artifactId: artifact.id,
      versionId: version.id,
      title: artifact.title,
      summary: artifact.summary || version.summary || '',
      artifactType: artifact.artifactType,
      layoutMode: artifact.layoutMode,
      accepted,
      previewPath: `artifacts/${artifactSlug}/${versionSlug}/preview.html`,
      sourceHtmlPath: `artifacts/${artifactSlug}/${versionSlug}/source.html`,
      projectJsonPath: version.projectJson ? `artifacts/${artifactSlug}/${versionSlug}/project.json` : null,
      cssPath: css.trim() ? `artifacts/${artifactSlug}/${versionSlug}/styles.css` : null,
      jsPath: js.trim() ? `artifacts/${artifactSlug}/${versionSlug}/behavior.js` : null,
      metadataPath: `artifacts/${artifactSlug}/${versionSlug}/metadata.json`,
      sourceAssetIds: artifact.sourceAssetIds || [],
    });
  }
  writeJsonFile(path.join(packageDir, 'manifest.json'), manifest);
  fs.writeFileSync(path.join(packageDir, 'README.md'), handoffReadme(bundle, selected, exportedAssets, manifest, input));
  const archiveRel = `handoffs/${baseName}.zip`;
  const archivePath = path.join(projectDir(api, slug), archiveRel);
  writeZipFromDirectory(packageDir, archivePath);
  const summary = {
    format: manifest.format,
    version: manifest.version,
    exportedAt: manifest.exportedAt,
    project: manifest.project,
    artifactCount: manifest.artifacts.length,
    assetCount: manifest.assets.length,
    packagePath: packageDir,
    archivePath,
    readmeUrl: projectFileUrl(slug, `handoffs/${baseName}/README.md`),
    manifestUrl: projectFileUrl(slug, `handoffs/${baseName}/manifest.json`),
    downloadUrl: projectFileUrl(slug, archiveRel),
    files: {
      readme: 'README.md',
      manifest: 'manifest.json',
      archive: `${baseName}.zip`,
    },
    artifacts: manifest.artifacts.map(a => ({
      title: a.title,
      artifactId: a.artifactId,
      versionId: a.versionId,
      accepted: a.accepted,
      previewPath: a.previewPath,
    })),
  };
  writeJsonFile(path.join(handoffsDir, 'latest.json'), summary);
  writeJsonFile(path.join(projectDir(api, slug), 'export.json'), { ...summary, legacyBundleUrl: summary.manifestUrl });
  return summary;
}

function findChromiumExecutable() {
  const candidates = [
    process.env.CHROME_BIN,
    process.env.CHROMIUM_PATH,
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {}
  }
  try {
    const { chromium } = require('playwright-core');
    const candidate = chromium.executablePath();
    if (candidate && fs.existsSync(candidate)) return candidate;
  } catch {}
  const root = process.env.PLAYWRIGHT_BROWSERS_PATH || '/opt/pw-browsers';
  try {
    for (const dir of fs.readdirSync(root)) {
      for (const rel of ['chrome-linux64/chrome', 'chrome-linux/chrome']) {
        const candidate = path.join(root, dir, rel);
        if (fs.existsSync(candidate)) return candidate;
      }
    }
  } catch {}
  return null;
}

function resolveToolkitRenderAsset(fileName) {
  const clean = safeFileName(path.basename(String(fileName || '').split(/[?#]/)[0]), '');
  if (!DESIGN_TOOLKIT_ASSET_NAMES.has(clean)) return null;
  const filePath = path.join(DESIGN_TOOLKIT_ASSET_DIR, clean);
  if (!fs.existsSync(filePath)) return null;
  return { clean, filePath };
}

function toolkitScriptDataUrl(filePath) {
  const body = fs.readFileSync(filePath);
  return `data:text/javascript;base64,${body.toString('base64')}`;
}

function inlineToolkitScriptsForLocalRender(html) {
  return String(html || '').replace(
    /<script\b([^>]*)\bsrc=(["'])\/api\/design\/toolkit\/([^"']+)\2([^>]*)>\s*<\/script>/gi,
    (match, before, _quote, fileName, after) => {
      const asset = resolveToolkitRenderAsset(fileName);
      if (!asset) return match;
      const body = fs.readFileSync(asset.filePath, 'utf8').replace(/<\/script/gi, '<\\/script');
      return `<script${before}${after} data-spore-design-toolkit-inline="${escapeHtml(asset.clean)}">\n${body}\n</script>`;
    },
  );
}

function projectFileRenderUrl(workspace, rel) {
  const clean = decodeURIComponent(String(rel || '').replace(/^\/+/, '').split(/[?#]/)[0]);
  const filePath = path.join(workspace, clean);
  if (fs.existsSync(filePath)) {
    try {
      const stat = fs.statSync(filePath);
      const mime = mimeTypeForFile(filePath, '');
      if (stat.isFile() && stat.size <= MAX_DESIGN_FILE_BYTES && (/^image\//i.test(mime) || mime === 'image/svg+xml')) {
        return fileImageDataUri(filePath);
      }
    } catch {}
  }
  return pathToFileURL(filePath).href;
}

function rewriteFilesToLocalUrls(api, html) {
  const workspace = getConfig(api).workspacePath || process.cwd();
  return inlineToolkitScriptsForLocalRender(html).replace(/(["'(])\/api\/design\/toolkit\/([^"'()\s<>]+)/g, (_match, prefix, fileName) => {
    const asset = resolveToolkitRenderAsset(fileName);
    if (!asset) return `${prefix}/api/design/toolkit/${fileName}`;
    return `${prefix}${toolkitScriptDataUrl(asset.filePath)}`;
  }).replace(/(["'(])\/files\/([^"'()\s<>]+)/g, (_match, prefix, rel) => {
    return `${prefix}${projectFileRenderUrl(workspace, rel)}`;
  });
}

async function renderDesignImage(api, slug, input = {}) {
  const bundle = readProjectBundle(api, slug);
  if (!bundle) throw new Error('Project not found');
  let artifactId = input.artifactId || null;
  let versionId = input.versionId || null;
  if (!artifactId || !versionId) {
    const latest = bundle.artifacts.flatMap(artifact => (artifact.versions || []).map(version => ({
      artifactId: artifact.id,
      versionId: version.id,
      createdAt: version.createdAt || artifact.updatedAt || artifact.createdAt || '',
    }))).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0];
    artifactId = artifactId || latest?.artifactId;
    versionId = versionId || latest?.versionId;
  }
  if (!artifactId || !versionId) throw new Error('artifactId and versionId are required when no artifact exists');
  const width = Math.max(320, Math.min(4096, Number(input.width || 1440)));
  const height = Math.max(320, Math.min(4096, Number(input.height || 1024)));
  const html = rewriteFilesToLocalUrls(api, artifactPreview(api, slug, artifactId, versionId));
  const chromiumPath = findChromiumExecutable();
  if (!chromiumPath) throw new Error('Chromium executable not found for render_design_image');

  const rendersDir = path.join(projectDir(api, slug), 'renders');
  ensureDir(rendersDir);
  const fileName = `${safeFileName(input.fileName || `render-${artifactId}-${versionId}`, 'render')}-${Date.now()}.png`;
  const outPath = path.join(rendersDir, fileName);
  const { chromium } = require('playwright-core');
  const browser = await chromium.launch({
    headless: true,
    executablePath: chromiumPath,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  try {
    const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: Number(input.deviceScaleFactor || 1) || 1 });
    const consoleMessages = [];
    const pageErrors = [];
    page.on('console', msg => {
      if (!['error', 'warning'].includes(msg.type())) return;
      consoleMessages.push({ type: msg.type(), text: truncateText(msg.text(), 400) });
    });
    page.on('pageerror', error => {
      pageErrors.push(truncateText(error?.message || String(error), 400));
    });
    await page.setContent(html, { waitUntil: 'networkidle', timeout: 30000 });
    const waitMs = Math.max(0, Math.min(5000, Number(input.waitMs || input.delayMs || 0) || 0));
    if (waitMs) await page.waitForTimeout(waitMs);
    await page.screenshot({
      path: outPath,
      fullPage: input.fullPage !== false,
      type: 'png',
    });
    return {
      url: `/files/design/projects/${encodeURIComponent(slug)}/renders/${encodeURIComponent(fileName)}`,
      artifactId,
      versionId,
      width,
      height,
      path: outPath,
      consoleMessages: consoleMessages.slice(0, 12),
      pageErrors: pageErrors.slice(0, 8),
    };
  } finally {
    await browser.close().catch(() => {});
  }
}

function mimeExtension(mimeType, fallback = 'png') {
  const m = String(mimeType || '').toLowerCase();
  if (m.includes('jpeg') || m.includes('jpg')) return 'jpg';
  if (m.includes('png')) return 'png';
  if (m.includes('webp')) return 'webp';
  if (m.includes('gif')) return 'gif';
  if (m.includes('svg')) return 'svg';
  return fallback;
}

function assetDataUri(api, slug, input = {}) {
  const resolved = resolveDesignAsset(api, slug, {
    assetId: input.inputAssetId || input.sourceAssetId || input.assetId,
    path: input.inputPath || input.path,
    fileName: input.inputFileName || input.fileName,
    name: input.inputName || input.name,
  }, { latest: false });
  if (!resolved.filePath || !fs.existsSync(resolved.filePath)) return null;
  const buffer = fs.readFileSync(resolved.filePath);
  if (buffer.length > MAX_DESIGN_FILE_BYTES) throw new Error('Source image is too large for image editing input');
  const mimeType = resolved.asset?.mimeType || mimeTypeForFile(resolved.filePath);
  return {
    asset: resolved.asset,
    filePath: resolved.filePath,
    publicUrl: resolved.publicUrl,
    dataUri: `data:${mimeType};base64,${buffer.toString('base64')}`,
  };
}

async function downloadDesignImageResult(url) {
  const raw = String(url || '').trim();
  if (!raw) throw new Error('Image generation did not return a URL');
  const dataMatch = raw.match(/^data:([^;,]+)?(;base64)?,([\s\S]*)$/i);
  if (dataMatch) {
    const mimeType = dataMatch[1] || 'application/octet-stream';
    const buffer = dataMatch[2]
      ? Buffer.from(dataMatch[3], 'base64')
      : Buffer.from(decodeURIComponent(dataMatch[3]), 'utf8');
    if (buffer.length > MAX_DESIGN_FILE_BYTES) throw new Error('Generated image exceeds Persona Design file size limit');
    return { buffer, mimeType, source: 'data-uri' };
  }
  if (typeof fetch !== 'function') throw new Error('Cannot download generated image: fetch is unavailable in this runtime');
  const response = await fetch(raw);
  if (!response.ok) throw new Error(`Could not download generated image: HTTP ${response.status}`);
  const arrayBuffer = await response.arrayBuffer();
  const buffer = Buffer.from(arrayBuffer);
  if (buffer.length > MAX_DESIGN_FILE_BYTES) throw new Error('Generated image exceeds Persona Design file size limit');
  return {
    buffer,
    mimeType: response.headers.get('content-type')?.split(';')[0] || mimeTypeForFile(raw, 'image/png'),
    source: 'url',
  };
}

function compactGeneratedSourceUrl(url, downloaded = null) {
  const raw = String(url || '').trim();
  if (!raw) return '';
  if (/^data:/i.test(raw)) {
    return `data-uri:${downloaded?.mimeType || 'application/octet-stream'};bytes=${downloaded?.buffer?.length || 0}`;
  }
  return raw.length > 2000 ? `${raw.slice(0, 2000)}...` : raw;
}

async function generateDesignImage(api, slug, input = {}, ctx = {}) {
  const manager = api?._manager;
  if (!manager?.executePluginTool) {
    return { error: 'Flux image generation is unavailable in this Persona Core runtime.' };
  }
  const prompt = String(input.prompt || '').trim();
  if (!prompt) return { error: 'prompt is required' };

  let source = null;
  try {
    if (!input.input_image && (input.inputAssetId || input.sourceAssetId || input.assetId || input.inputPath)) {
      source = assetDataUri(api, slug, input);
    }
  } catch (e) {
    return { error: e.message };
  }

  const fluxInput = {
    prompt,
    ...(input.model ? { model: input.model } : {}),
    ...(input.width ? { width: input.width } : {}),
    ...(input.height ? { height: input.height } : {}),
    ...(input.output_format ? { output_format: input.output_format } : {}),
    ...(input.seed != null ? { seed: input.seed } : {}),
    ...(input.input_image ? { input_image: input.input_image } : (source?.dataUri ? { input_image: source.dataUri } : {})),
  };
  const result = await manager.executePluginTool('generate_image', fluxInput, {
    ...ctx,
    platform: ctx.platform || 'web',
  });
  if (!result) {
    return { error: 'Flux image generation is unavailable. Install and configure the Flux plugin before using generate_design_image.' };
  }
  if (result.error) return { error: result.error };
  const sourceUrl = result.url || result.sample || result.result?.sample || result.result?.url;
  let downloaded;
  try {
    downloaded = await downloadDesignImageResult(sourceUrl);
  } catch (e) {
    return { error: e.message, sourceUrl: compactGeneratedSourceUrl(sourceUrl) };
  }
  const ext = mimeExtension(downloaded.mimeType, String(input.output_format || 'png').toLowerCase() === 'jpeg' ? 'jpg' : 'png');
  const name = safeFileName(input.fileName || input.name || `generated-design-image-${Date.now()}.${ext}`, `generated-design-image.${ext}`);
  const compactSourceUrl = compactGeneratedSourceUrl(sourceUrl, downloaded);
  let asset = storeAssetBuffer(api, slug, {
    name,
    mimeType: downloaded.mimeType || mimeTypeForFile(name, `image/${ext}`),
    buffer: downloaded.buffer,
    kind: 'image',
    notes: input.notes || prompt,
    metadata: {
      generated: true,
      generatedBy: 'generate_design_image',
      sourceTool: 'generate_image',
      prompt,
      sourceUrl: compactSourceUrl,
      sourceAssetId: source?.asset?.id || input.inputAssetId || input.sourceAssetId || input.assetId || null,
      flux: {
        model: result.model || input.model || null,
        id: result.id || null,
        ms: result.ms || null,
        seed: result.seed ?? input.seed ?? null,
      },
    },
  });
  try {
    asset = await ingestDesignAsset(api, slug, asset);
  } catch (e) {
    recordAssetAnalysis(api, slug, asset, {
      tool: 'generate_design_image',
      status: 'generated',
      analysis: `Generated image stored, but visual ingestion failed: ${e.message}`,
      path: assetAnalyzerPath(api, slug, asset),
      metadata: { sourceUrl: compactSourceUrl, error: e.message },
    });
  }
  const publicUrl = assetPublicUrl(slug, asset);
  return {
    ok: true,
    asset: assetSummaryForResult(api, slug, asset, assetAnalyzerPath(api, slug, asset)),
    url: publicUrl,
    sourceUrl: compactSourceUrl,
    model: result.model || input.model || null,
    id: result.id || null,
    ms: result.ms || null,
    slot: {
      id: String(input.slotId || 'A1'),
      title: input.slotTitle || 'Generated image',
      html: `<img src="${escapeHtml(publicUrl)}" alt="${escapeHtml(input.alt || prompt.slice(0, 120) || 'Generated design image')}" class="generated-design-image">`,
      aspectRatio: input.aspectRatio || '4 / 3',
      fit: 'contain',
      sourceAssetIds: [asset.id],
    },
    note: 'Generated raster media was stored as a project asset. Use its /files URL inside a code artifact; do not leave it as a loose chat image.',
  };
}

function findAutotraceBinary(api) {
  const config = getConfig(api);
  const pluginCfg = config.plugins?.[PLUGIN_ID] || {};
  const explicit = pluginCfg.autotracePath || config.autotracePath || process.env.AUTOTRACE_BIN || '';
  const candidates = explicit ? [explicit] : ['autotrace'];
  for (const candidate of candidates) {
    try {
      childProcess.execFileSync(candidate, ['--version'], { stdio: 'ignore', timeout: 5000 });
      return candidate;
    } catch {}
  }
  return null;
}

async function traceDesignImage(api, slug, input = {}) {
  const bin = findAutotraceBinary(api);
  if (!bin) {
    return { error: 'AutoTrace is unavailable. Install autotrace or configure plugins.spore-design.autotracePath before using trace_design_image.' };
  }
  const resolved = resolveDesignAsset(api, slug, input, { latest: false });
  if (!resolved.asset || !resolved.filePath || !fs.existsSync(resolved.filePath)) {
    return { error: 'Could not resolve an image asset to trace' };
  }
  const mime = resolved.asset.mimeType || mimeTypeForFile(resolved.filePath);
  if (!String(mime).startsWith('image/')) return { error: 'trace_design_image only accepts image assets' };

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spore-design-trace-'));
  const outPath = path.join(tmpDir, `${safeFileName(path.parse(resolved.asset.name).name, 'trace')}.svg`);
  const args = [
    resolved.filePath,
    '-output-format', 'svg',
    '-output-file', outPath,
  ];
  const colorCount = boundedInt(input.colorCount, 2, 256);
  if (colorCount) args.push('-color-count', String(colorCount));
  if (input.centerline === true) args.push('-centerline');
  try {
    childProcess.execFileSync(bin, args, { stdio: 'pipe', timeout: 60000, maxBuffer: 4 * 1024 * 1024 });
    if (!fs.existsSync(outPath)) throw new Error('AutoTrace did not write an SVG output');
    const buffer = fs.readFileSync(outPath);
    let asset = storeAssetBuffer(api, slug, {
      name: safeFileName(input.outputName || `traced-${path.parse(resolved.asset.name).name}.svg`, 'traced.svg'),
      mimeType: 'image/svg+xml',
      buffer,
      kind: 'image',
      notes: input.notes || `Vector trace of ${resolved.asset.name}`,
      analysisStatus: 'visual_ready',
      metadata: {
        generated: true,
        generatedBy: 'trace_design_image',
        sourceAssetId: resolved.asset.id,
        autotrace: { colorCount: colorCount || null, centerline: input.centerline === true },
      },
    });
    const summary = `Generated SVG trace from ${resolved.asset.name}. Treat this as a derived vector asset, not as an exact reconstruction unless the user explicitly approved tracing.`;
    asset = mergeAssetMetadata(api, slug, asset, {
      ingestion: {
        status: 'visual_ready',
        requiredVision: false,
        visualSummaryRequired: false,
        visualSummary: summary,
        sourceAssetId: resolved.asset.id,
        updatedAt: nowIso(),
      },
    }, 'visual_ready');
    recordAssetAnalysis(api, slug, asset, {
      tool: 'trace_design_image',
      status: 'visual_ready',
      analysis: summary,
      path: assetAnalyzerPath(api, slug, asset),
      metadata: { sourceAssetId: resolved.asset.id, args: args.slice(1) },
      aspectName: 'visual_summary',
    });
    const publicUrl = assetPublicUrl(slug, asset);
    return {
      ok: true,
      asset: assetSummaryForResult(api, slug, asset, assetAnalyzerPath(api, slug, asset)),
      url: publicUrl,
      sourceAssetId: resolved.asset.id,
      slot: {
        id: String(input.slotId || 'A1'),
        title: input.slotTitle || 'SVG trace',
        html: `<img src="${escapeHtml(publicUrl)}" alt="${escapeHtml(input.alt || `SVG trace of ${resolved.asset.name}`)}">`,
        aspectRatio: input.aspectRatio || '1 / 1',
        fit: 'contain',
        sourceAssetIds: [asset.id],
      },
    };
  } catch (e) {
    return { error: `AutoTrace failed: ${e.message}` };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

function normalizeBackgroundRemovalModel(input = {}, config = {}) {
  const raw = String(input.model || input.backendModel || config.defaultBackgroundRemovalModel || 'u2netp').trim().toLowerCase();
  if (/\b(?:bria|rmbg)\b/.test(raw)) {
    throw new Error('BRIA/RMBG background-removal models are not enabled here because the self-hosted model license is non-commercial by default. Use u2net or u2netp, or configure a licensed commercial provider separately.');
  }
  return DESIGN_BACKGROUND_REMOVAL_MODELS.has(raw) ? raw : 'u2netp';
}

function rembgModelDir(api) {
  const config = getConfig(api);
  const pluginCfg = config.plugins?.[PLUGIN_ID] || {};
  const dir = pluginCfg.rembgModelDir || config.rembgModelDir || process.env.U2NET_HOME ||
    path.join(config.dataDir || path.dirname(config.graphDbPath || process.cwd()), 'models', 'rembg');
  ensureDir(dir);
  return dir;
}

function rembgCommandCandidates(api) {
  const config = getConfig(api);
  const pluginCfg = config.plugins?.[PLUGIN_ID] || {};
  const explicit = pluginCfg.rembgPath || config.rembgPath || process.env.REMBG_BIN || '';
  if (explicit) return [{ cmd: explicit, args: [], explicit: true }];
  return [
    { cmd: 'rembg', args: [] },
    { cmd: 'python3', args: ['-m', 'rembg'] },
  ];
}

function executableCommandAvailable(candidate = {}) {
  const cmd = String(candidate.cmd || '').trim();
  if (!cmd) return false;
  if (cmd.includes('/') || path.isAbsolute(cmd)) {
    try {
      fs.accessSync(cmd, fs.constants.X_OK);
    } catch {
      return false;
    }
  } else {
    try {
      childProcess.execFileSync('/bin/sh', ['-lc', 'command -v "$1" >/dev/null 2>&1', 'sh', cmd], {
        stdio: 'ignore',
        timeout: 2000,
      });
    } catch {
      return false;
    }
  }
  if (cmd === 'python3' && candidate.args?.[0] === '-m' && candidate.args?.[1]) {
    const moduleName = String(candidate.args[1]);
    try {
      childProcess.execFileSync(cmd, [
        '-c',
        `import importlib.util, sys; sys.exit(0 if importlib.util.find_spec(${JSON.stringify(moduleName)}) else 1)`,
      ], {
        stdio: 'ignore',
        timeout: 3000,
      });
    } catch {
      return false;
    }
  }
  return true;
}

function findRembgCommand(api) {
  const candidates = rembgCommandCandidates(api);
  const explicit = candidates.some(candidate => candidate.explicit);
  for (const candidate of candidates) {
    if (executableCommandAvailable(candidate)) {
      return candidate;
    }
    if (explicit) return null;
  }
  return null;
}

function backgroundRemovalInputKind(asset, filePath = '') {
  const ext = path.extname(filePath || asset?.name || asset?.path || '').toLowerCase();
  const mime = String(asset?.mimeType || mimeTypeForFile(filePath || asset?.name || '') || '').toLowerCase();
  if (mime === 'image/svg+xml' || ext === '.svg') return { ok: false, reason: 'remove_design_background only accepts raster image assets; SVGs should be edited as vectors.' };
  if (ext === '.gif' || mime === 'image/gif') return { ok: false, reason: 'remove_design_background only accepts static raster images; animated GIF/video background removal is not supported yet.' };
  if (!mime.startsWith('image/')) return { ok: false, reason: 'remove_design_background only accepts image assets.' };
  return { ok: true };
}

async function removeDesignBackground(api, slug, input = {}) {
  const config = getConfig(api);
  const pluginCfg = config.plugins?.[PLUGIN_ID] || {};
  let model;
  try {
    model = normalizeBackgroundRemovalModel(input, pluginCfg);
  } catch (e) {
    return { error: e.message };
  }
  const command = findRembgCommand(api);
  if (!command) {
    return {
      error: 'rembg is unavailable. Install rembg[cpu,cli] or configure plugins.spore-design.rembgPath before using remove_design_background.',
      setup: 'pip install "rembg[cpu,cli]"',
      allowedModels: Array.from(DESIGN_BACKGROUND_REMOVAL_MODELS),
      blockedModels: ['bria-rmbg', 'RMBG-1.4', 'RMBG-2.0'],
    };
  }

  const resolved = resolveDesignAsset(api, slug, input, { latest: false });
  if (!resolved.asset || !resolved.filePath || !fs.existsSync(resolved.filePath)) {
    return { error: 'Could not resolve a raster image asset for background removal' };
  }
  const kind = backgroundRemovalInputKind(resolved.asset, resolved.filePath);
  if (!kind.ok) return { error: kind.reason };

  const startedAt = Date.now();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spore-design-bg-'));
  const baseName = path.parse(resolved.asset.name || path.basename(resolved.filePath)).name;
  const outPath = path.join(tmpDir, `${safeFileName(input.outputName || `${baseName}-no-bg`, 'no-bg')}.png`);
  const args = [
    ...command.args,
    'i',
    '-m', model,
  ];
  if (input.alphaMatting === true) args.push('-a');
  if (input.postProcessMask === true) args.push('-ppm');
  if (input.onlyMask === true) args.push('-om');
  args.push(resolved.filePath, outPath);

  try {
    const timeoutMs = boundedInt(input.timeoutMs, 30000, 600000) || 180000;
    const modelHome = rembgModelDir(api);
    childProcess.execFileSync(command.cmd, args, {
      stdio: 'pipe',
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      env: {
        ...process.env,
        U2NET_HOME: modelHome,
        XDG_DATA_HOME: path.dirname(modelHome),
        OMP_NUM_THREADS: String(boundedInt(input.threads, 1, 16) || pluginCfg.rembgThreads || 2),
      },
    });
    if (!fs.existsSync(outPath)) throw new Error('rembg did not write a PNG output');
    const buffer = fs.readFileSync(outPath);
    if (!buffer.length) throw new Error('rembg wrote an empty output');
    const suffix = input.onlyMask === true ? 'mask' : 'no-bg';
    let asset = storeAssetBuffer(api, slug, {
      name: safeFileName(input.fileName || `${baseName}-${suffix}.png`, `${suffix}.png`),
      mimeType: 'image/png',
      buffer,
      kind: 'image',
      notes: input.notes || `Background removed from ${resolved.asset.name}`,
      analysisStatus: 'visual_ready',
      metadata: {
        generated: true,
        generatedBy: 'remove_design_background',
        sourceAssetId: resolved.asset.id,
        sourceAssetName: resolved.asset.name,
        model,
        backend: 'rembg',
        alphaMatting: input.alphaMatting === true,
        postProcessMask: input.postProcessMask === true,
        onlyMask: input.onlyMask === true,
        license: {
          wrapper: 'rembg MIT',
          model: 'U2-Net family',
          blocked: 'BRIA/RMBG models are not used by this tool by default.',
        },
      },
    });
    const publicUrl = assetPublicUrl(slug, asset);
    const inspection = inspectImageFile(assetAnalyzerPath(api, slug, asset), buffer) || {};
    const summary = [
      `${asset.name} is a generated ${input.onlyMask === true ? 'foreground mask' : 'transparent PNG foreground asset'} derived from ${resolved.asset.name}.`,
      `Created with rembg ${model} on CPU-compatible ONNX Runtime.`,
      inspection.width && inspection.height ? `Dimensions: ${inspection.width} x ${inspection.height}.` : '',
      inspection.hasAlpha || input.onlyMask === true ? 'Alpha/mask output is present and should be previewed on contrasting backgrounds.' : '',
      'Use the generated /files URL directly in Spore Design artifacts instead of re-running background removal.',
    ].filter(Boolean).join(' ');
    asset = mergeAssetMetadata(api, slug, asset, {
      ingestion: {
        status: 'visual_ready',
        requiredVision: false,
        visualSummaryRequired: false,
        visualSummary: summary,
        sourceAssetId: resolved.asset.id,
        updatedAt: nowIso(),
      },
    }, 'visual_ready');
    recordAssetAnalysis(api, slug, asset, {
      tool: 'remove_design_background',
      status: 'visual_ready',
      analysis: summary,
      path: assetAnalyzerPath(api, slug, asset),
      metadata: {
        sourceAssetId: resolved.asset.id,
        model,
        backend: 'rembg',
        args: args.slice(command.args.length),
        durationMs: Date.now() - startedAt,
        inspection,
      },
      aspectName: 'visual_summary',
    });
    return {
      ok: true,
      asset: assetSummaryForResult(api, slug, asset, assetAnalyzerPath(api, slug, asset)),
      url: publicUrl,
      sourceAssetId: resolved.asset.id,
      model,
      backend: 'rembg',
      durationMs: Date.now() - startedAt,
      slot: {
        id: String(input.slotId || 'A1'),
        title: input.slotTitle || (input.onlyMask === true ? 'Background mask' : 'Background removed asset'),
        html: `<img src="${escapeHtml(publicUrl)}" alt="${escapeHtml(input.alt || `${resolved.asset.name} without background`)}" class="background-removed-asset">`,
        aspectRatio: input.aspectRatio || '1 / 1',
        fit: 'contain',
        sourceAssetIds: [asset.id],
      },
      note: 'Background removal output was stored as a project asset. Render its /files URL inside an HTML/SVG/CSS artifact; do not leave it as a loose chat image.',
    };
  } catch (e) {
    return { error: `Background removal failed: ${e.message}`, model, backend: 'rembg' };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

function backgroundRemovalChatIntent(text = '') {
  const raw = String(text || '').toLowerCase();
  if (!raw.trim()) return false;
  if (/\b(?:remove|delete|strip|erase|knock\s*out|cut\s*out|isolate|make)\b[\s\S]{0,80}\b(?:background|bg)\b/.test(raw)) return true;
  if (/\b(?:background|bg)\b[\s\S]{0,80}\b(?:remove|delete|strip|erase|transparent|cutout|cut\s*out)\b/.test(raw)) return true;
  return /\btransparent\s+png\b|\bno[-\s]?bg\b|\bcutout\b/.test(raw);
}

function selectedObjectMutationIntent(text = '') {
  const raw = String(text || '').toLowerCase();
  if (!raw.trim()) return false;
  if (
    /^\s*(?:what|which|who|why|where|when|how|are|is|was|were|do|does|did|should|would|will|can|could|has|have)\b/.test(raw) &&
    /\b(?:supposed to|meant to|intended to|already|currently|actually|working|showing|visible|render(?:ing)?|animated|animation|motion)\b/.test(raw) &&
    !/\b(?:please|can you|could you|make|turn|change|edit|revise|update|replace|swap|convert|redesign|restyle|style|polish|fix|repair|add|remove|delete|set|apply|implement|create|draft)\b/.test(raw)
  ) {
    return false;
  }
  if (/^\s*(?:what|which|who|why|where|when|how)\b/.test(raw) && !/\b(?:change|edit|make|turn|animate|animated|animation|motion|replace|resize|move|style|restyle|redesign|fix|update|convert)\b/.test(raw)) {
    return false;
  }
  return /\b(?:make|turn|change|edit|revise|update|replace|swap|convert|redesign|restyle|style|polish|fix|repair|animate|animated|animation|motion|move|resize|scale|larger|smaller|color|colour|rework|transform|morph)\b/.test(raw);
}

function objectEditNeedsAssetLookup(text = '', slotContext = null) {
  const raw = String(text || '').toLowerCase();
  const selected = slotContext?.selectedObject || {};
  const src = String(selected.attributes?.src || selected.src || '').toLowerCase();
  if (/\b(?:uploaded|provided|source|exact|asset|file|svg\s+version|original|our\s+(?:svg|logo|mark|brand|asset)|brand\s+mark)\b/.test(raw)) return true;
  if (src.includes('/files/design/projects/') && /\.(?:svg|png|webp|jpe?g)(?:[?#]|$)/i.test(src)) {
    if (/\b(?:replace|swap|convert|svg|inline|dots?|logo|mark|animate|animated|animation|reveal)\b/.test(raw)) return true;
  }
  return false;
}

function selectedArtboardExpansionIntent(text = '') {
  const raw = String(text || '').toLowerCase();
  if (!raw.trim()) return false;
  if (textNegatesSelectedSlotExpansion(raw)) return false;
  const explicitMultiCount = /\b(?:two|three|four|five|six|seven|eight|nine|ten|\d+|a\s+few|few|several|multiple|set of|range of)\s+(?:variations?|variants?|options?|alternatives?|directions?|concepts?|versions?|states?|screens?|steps?|slides?|storyboards?|flows?)\b/.test(raw);
  const expansionVerb = /\b(?:expand|explore|show|give|generate|draft|create|make|develop|branch|spin|turn)\b/.test(raw);
  const expansionNoun = /\b(?:variations?|variants?|options?|alternatives?|directions?|concepts?|versions?|states?|screens?|steps?|slides?|storyboards?|flows?)\b/.test(raw);
  const intoFlow = /\b(?:into|as|for)\s+(?:a\s+)?(?:flow|storyboard|deck|sequence|states?|screens?|steps?|slides?)\b/.test(raw);
  return explicitMultiCount || (expansionVerb && (expansionNoun || intoFlow));
}

function selectedArtboardDirectEditIntent(text = '', slotContext = null) {
  if (!slotContext?.slotId || slotContext.selectedObject || slotContext.action === 'requeue') return false;
  if (!selectedObjectMutationIntent(text)) return false;
  return !selectedArtboardExpansionIntent(text);
}

function selectedArtboardSurgicalPatchIntent(text = '', slotContext = null) {
  if (!selectedArtboardDirectEditIntent(text, slotContext)) return false;
  const raw = String(text || '').toLowerCase();
  if (/\b(?:redesign|rework|remake|rebuild|recompose|layout|grid|columns?|rows?|structure|composition|flow|storyboard|states?|screens?|steps?|slides?|variations?|variants?|options?)\b/.test(raw)) return false;
  return /\b(?:text|copy|wording|headline|title|label|caption|body|cta|button|rename|say|says|spelling|typo|border|stroke|outline|color|colour|font|type|background|spacing|padding|margin|radius|opacity|animate|animated|animation|motion|transition|stagger|pulse|reveal)\b/.test(raw);
}

function designChatForcedToolName(text = '', selectedArtifact = null) {
  const raw = String(text || '').toLowerCase();
  void selectedArtifact;
  if (!raw.trim()) return null;
  const handoffAsDesignedState =
    /\b(?:state|states|screen|screens|step|steps|flow|storyboard|view|views)\b[\s\S]{0,160}\bhandoff(?:\s*\/\s*export)?\b/.test(raw) &&
    !/\b(?:package|download|zip|send|extract|implementation|coding agent|developer|engineer)\b/.test(raw);
  if (handoffAsDesignedState) return null;
  const handoffIntent =
    /\b(?:handoff|implementation package|package up|download\s+(?:zip|package|handoff)|zip\s+(?:handoff|package|project))\b/.test(raw) ||
    /\bexport\s+(?:this|the|a|an|current)?\s*(?:design|project|handoff|package|assets?|artifacts?|zip)\b/.test(raw) ||
    /\bextract\s+(?:this|the|a|an|current)?\s*(?:handoff|implementation|package|zip|assets?|artifacts?)\b/.test(raw) ||
    /\b(?:send|prepare|package)\b[\s\S]{0,100}\b(?:coding agent|implementation agent|developer|engineer)\b/.test(raw);
  if (handoffIntent) {
    return 'export_design_project';
  }
  return null;
}

function explicitDesignDeliverableIntent(text = '') {
  const raw = String(text || '').toLowerCase();
  if (!raw.trim()) return false;
  if (/\b(?:what|why|how|explain|summari[sz]e|review|inspect|show me|tell me)\b/.test(raw) && !/\b(?:design|create|make|draft|build|generate|explore|produce|develop)\b/.test(raw)) {
    return false;
  }
  const createVerb = /\b(?:design|create|recreate|remake|rebuild|replicate|match|import|convert|make|draft|build|generate|explore|produce|develop)\b/.test(raw);
  const deliverable = /\b(?:surface|dashboard|ui|interface|app|screen|screens|flow|states?|storyboard|deck|slides?|campaign|system|page|landing|poster|badge|email|logo|brand kit|pricing|monitor|command center|product|experience|onboarding|prototype|layout|options?|variants?|directions?)\b/.test(raw);
  return createVerb && deliverable;
}

function projectSavedPageReferenceAssets(api, slug) {
  return withDesignDb(api, slug, (db) => readAssetsDb(db)
    .filter(asset => assetLooksLikeSavedPage(asset, assetAnalyzerPath(api, slug, asset)) || asset.kind === 'page' || asset.metadata?.ingestion?.pageReference), { allowMissing: true }) || [];
}

function savedPageImportDeliverableIntent(text = '') {
  const raw = String(text || '').toLowerCase();
  if (!requestMentionsSavedPageReference({ request: raw })) return false;
  if (/\b(?:what|why|how|explain|summari[sz]e|review|inspect|show me|tell me)\b/.test(raw) && !/\b(?:import|convert|recreate|rebuild|remake|replicate|match|faithful|editable|edit|use|design|create)\b/.test(raw)) {
    return false;
  }
  return /\b(?:import|convert|editable|1:1|faithful|recreate|rebuild|remake|replicate|match|use|start(?:ing)? point|current ui|existing ui|saved page|uploaded html)\b/.test(raw);
}

function directSavedPageImportIntent(text = '') {
  const raw = String(text || '').toLowerCase();
  if (!savedPageImportDeliverableIntent(raw)) return false;
  const asksForExactBase = /\b(?:import|convert|editable|1:1|faithful|exact|static|recreate|rebuild|remake|replicate|match)\b/.test(raw);
  const namesSavedPageOrUi = /\b(?:saved page|uploaded html|html file|current ui|existing ui|app ui|web page|browser-saved|saved webpage)\b/.test(raw);
  if (!asksForExactBase || !namesSavedPageOrUi) return false;
  const reinterpretation = /\b(?:redesign|reimagine|moderni[sz]e|improve|new direction|fresh direction|inspired by|take inspiration|options?|variants?|explore)\b/.test(raw);
  const exactOverride = /\b(?:1:1|faithful|exact|replicate|match|static|editable|import|convert)\b/.test(raw);
  return !reinterpretation || exactOverride;
}

function designTurnRetryToolName(api, slug, text = '', result = null, beforeKeys = new Set(), opts = {}) {
  if (opts.objectEditIntent || opts.slotAction === 'requeue') return null;
  if (!explicitDesignDeliverableIntent(text) && !savedPageImportDeliverableIntent(text)) return null;
  const usage = plainObject(result?.toolUsage);
  if (
    Number(usage.request_design_brief || 0) > 0 ||
    Number(usage.export_design_project || 0) > 0 ||
    Number(usage.import_saved_page_to_board || 0) > 0 ||
    Number(usage.draft_design_board || 0) > 0 ||
    Number(usage.patch_design_board || 0) > 0
  ) return null;
  if (hasNewArtifactVersion(readProjectBundle(api, slug), beforeKeys)) return null;
  if (savedPageImportDeliverableIntent(text) && projectSavedPageReferenceAssets(api, slug).length) return 'import_saved_page_to_board';
  return 'draft_design_board';
}

function designTurnNeedsDraftRetry(api, slug, text = '', result = null, beforeKeys = new Set(), opts = {}) {
  return designTurnRetryToolName(api, slug, text, result, beforeKeys, opts) === 'draft_design_board';
}

function firstBackgroundRemovalAsset(api, slug, assetIds = []) {
  const assets = withDesignDb(api, slug, readAssetsDb, { allowMissing: true }) || [];
  const requested = new Set(normalizeStringList(assetIds));
  const candidates = requested.size
    ? assets.filter(asset => requested.has(asset.id))
    : assets.slice().sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || ''))).slice(0, 6);
  for (const asset of candidates) {
    const filePath = assetAnalyzerPath(api, slug, asset);
    if (backgroundRemovalInputKind(asset, filePath).ok) return asset;
  }
  return null;
}

function buildBackgroundRemovalCanvas(api, slug, sourceAsset, result) {
  const sourceUrl = assetPublicUrl(slug, sourceAsset);
  const outputUrl = result?.url || result?.asset?.publicUrl || '';
  const outputAssetId = result?.asset?.id || null;
  const sourceName = sourceAsset?.name || 'source image';
  const outputName = result?.asset?.name || 'transparent PNG';
  const sourceArtboard = {
    id: 'A1',
    title: 'Original',
    summary: sourceName,
    html: `<section class="bg-removal-card"><div class="bg-removal-checker"><img src="${escapeHtml(sourceUrl)}" alt="${escapeHtml(sourceName)}"></div><p>${escapeHtml(sourceName)}</p></section>`,
    aspectRatio: '1 / 1',
    fit: 'contain',
  };
  const outputArtboard = {
    id: 'A2',
    title: 'Transparent cutout',
    summary: outputName,
    html: `<section class="bg-removal-card"><div class="bg-removal-checker"><img src="${escapeHtml(outputUrl)}" alt="${escapeHtml(outputName)}"></div><p>${escapeHtml(outputName)}</p></section>`,
    aspectRatio: '1 / 1',
    fit: 'contain',
  };
  return saveArtifact(api, slug, {
    title: 'Background removal',
    canvasTitle: 'Background removal',
    summary: `Removed the background from ${sourceName} and stored ${outputName} as a reusable transparent project asset.`,
    artifactType: 'asset',
    layoutMode: 'options',
    variantCount: 2,
    sourceAssetIds: [sourceAsset?.id, outputAssetId].filter(Boolean),
    artboards: [sourceArtboard, outputArtboard],
    css: `
      .bg-removal-card {
        width: min(520px, 100%);
        display: grid;
        gap: 10px;
        justify-items: center;
        color: #25231f;
        font: 600 15px/1.35 Inter, ui-sans-serif, system-ui, sans-serif;
      }
      .bg-removal-checker {
        width: min(420px, 100%);
        aspect-ratio: 1 / 1;
        display: grid;
        place-items: center;
        padding: 22px;
        border: 1px solid rgba(37,35,31,.16);
        border-radius: 10px;
        background-color: #f7f5ef;
        background-image:
          linear-gradient(45deg, rgba(37,35,31,.10) 25%, transparent 25%),
          linear-gradient(-45deg, rgba(37,35,31,.10) 25%, transparent 25%),
          linear-gradient(45deg, transparent 75%, rgba(37,35,31,.10) 75%),
          linear-gradient(-45deg, transparent 75%, rgba(37,35,31,.10) 75%);
        background-size: 24px 24px;
        background-position: 0 0, 0 12px, 12px -12px, -12px 0;
      }
      .bg-removal-card img {
        max-width: 100%;
        max-height: 100%;
        display: block;
        object-fit: contain;
      }
      .bg-removal-card p {
        margin: 0;
        max-width: 100%;
        color: #6f7068;
        overflow-wrap: anywhere;
        text-align: center;
      }
    `,
    js: '',
  });
}

function latestArtifactVersionRef(bundle, artifactId = null, versionId = null) {
  const artifacts = artifactId
    ? (bundle?.artifacts || []).filter(artifact => artifact.id === artifactId)
    : (bundle?.artifacts || []);
  const refs = artifacts.flatMap(artifact => (artifact.versions || []).map(version => ({
    artifact,
    version,
    artifactId: artifact.id,
    versionId: version.id,
    createdAt: version.createdAt || artifact.updatedAt || artifact.createdAt || '',
  })));
  if (versionId) return refs.find(ref => ref.versionId === versionId) || null;
  return refs.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0] || null;
}

function previousArtifactVersionRef(artifact, currentVersionId, explicitPreviousVersionId = null) {
  const refs = (artifact?.versions || [])
    .map(version => ({ artifact, version, artifactId: artifact.id, versionId: version.id, createdAt: version.createdAt || '' }))
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  if (explicitPreviousVersionId) return refs.find(ref => ref.versionId === explicitPreviousVersionId) || null;
  const idx = refs.findIndex(ref => ref.versionId === currentVersionId);
  return idx > 0 ? refs[idx - 1] : null;
}

function fileImageDataUri(filePath) {
  const buffer = fs.readFileSync(filePath);
  const mimeType = mimeTypeForFile(filePath, 'image/png');
  return `data:${mimeType};base64,${buffer.toString('base64')}`;
}

async function renderVerificationContactSheet(api, slug, shots = [], input = {}) {
  if (shots.length <= 1) return shots[0] || null;
  const chromiumPath = findChromiumExecutable();
  if (!chromiumPath) throw new Error('Chromium executable not found for design verification contact sheet');
  const rendersDir = path.join(projectDir(api, slug), 'renders');
  ensureDir(rendersDir);
  const fileName = `${safeFileName(input.fileName || 'verification-sheet', 'verification-sheet')}-${Date.now()}.png`;
  const outPath = path.join(rendersDir, fileName);
  const cells = shots.map(shot => `
    <figure>
      <figcaption>${escapeHtml(shot.label || shot.versionId || 'Artifact')}</figcaption>
      <img src="${fileImageDataUri(shot.path)}" alt="${escapeHtml(shot.label || 'Artifact screenshot')}">
    </figure>
  `).join('\n');
  const html = `<!doctype html>
<html><head><meta charset="utf-8"><style>
  *{box-sizing:border-box} body{margin:0;background:#111;color:#f5f2e8;font-family:Inter,Arial,sans-serif}
  main{width:1600px;min-height:900px;padding:24px;display:grid;grid-template-columns:repeat(${shots.length},1fr);gap:18px}
  figure{margin:0;min-width:0;border:1px solid rgba(255,255,255,.22);background:#1b1b18;border-radius:8px;overflow:hidden}
  figcaption{padding:12px 14px;font-weight:700;font-size:18px;border-bottom:1px solid rgba(255,255,255,.18)}
  img{display:block;width:100%;height:auto;background:#fff}
</style></head><body><main>${cells}</main></body></html>`;
  const { chromium } = require('playwright-core');
  const browser = await chromium.launch({
    headless: true,
    executablePath: chromiumPath,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1600, height: 900 }, deviceScaleFactor: 1 });
    await page.setContent(html, { waitUntil: 'networkidle', timeout: 30000 });
    await page.screenshot({ path: outPath, fullPage: true, type: 'png' });
  } finally {
    await browser.close().catch(() => {});
  }
  return {
    label: 'Previous/current comparison',
    path: outPath,
    url: `/files/design/projects/${encodeURIComponent(slug)}/renders/${encodeURIComponent(fileName)}`,
    width: 1600,
    height: 900,
    contactSheet: true,
  };
}

function parseVerificationAnalysis(analysis) {
  const text = String(analysis || '').trim();
  const passYes = /\bPASS\s*:\s*(yes|true|pass)\b/i.test(text);
  const passNo = /\bPASS\s*:\s*(no|false|fail)\b/i.test(text);
  const instructionsMatch = text.match(/\bINSTRUCTIONS\s*:\s*([\s\S]*)$/i);
  return {
    verified: passYes && !passNo,
    needsRevision: passNo,
    instructions: String(instructionsMatch?.[1] || '').trim(),
  };
}

function isBlockingRenderDiagnostic(item = {}) {
  const type = String(item.type || '').toLowerCase();
  const text = String(item.text || '');
  if (type === 'pageerror') return true;
  if (type !== 'error') return false;
  return /\b(?:uncaught|referenceerror|typeerror|syntaxerror|not defined|is not a function|cannot read properties|failed to load resource|net::err_|404|file not found|module script)\b/i.test(text);
}

async function verifyDesignArtifact(api, slug, input = {}, ctx = {}) {
  const bundle = readProjectBundle(api, slug);
  if (!bundle) throw new Error('Project not found');
  const current = latestArtifactVersionRef(bundle, input.artifactId, input.versionId);
  if (!current) throw new Error('No design artifact version found to verify');
  const previous = previousArtifactVersionRef(current.artifact, current.versionId, input.previousVersionId);
  const includePrevious = input.comparePrevious !== false && !!previous;
  const currentMetadata = { ...(current.artifact?.metadata || {}), ...(current.version?.metadata || {}) };
  const requestText = String(input.request || input.userRequest || current.version?.summary || current.artifact?.summary || '').trim();
  const metadataRequiredSourceIds = normalizeStringList(currentMetadata.requiredSourceAssetIds || currentMetadata.exactSourceAssetIds);
  const assetsById = new Map((bundle.assets || []).map(asset => [asset.id, asset]));
  const requiredSourceAssets = metadataRequiredSourceIds.length
    ? metadataRequiredSourceIds.map(id => assetsById.get(id)).filter(Boolean)
    : inferRequiredSourceAssets(bundle, { ...input, request: requestText }, { limit: DESIGN_REQUIRED_SOURCE_ASSET_LIMIT });
  const isGrapesBoard = currentMetadata.engine === DESIGN_ENGINE_GRAPES || current.version?.projectJson;
  const currentSavedPageSurfaceDiagnostics = isGrapesBoard
    ? savedPageSurfaceVisibilityDiagnostics(api, slug, bundle, currentMetadata, { ...input, request: requestText })
    : [];
  const currentBoardDiagnostics = isGrapesBoard
    ? [
      ...boardRenderabilityDiagnostics(currentMetadata),
      ...boardRequiredSourceAssetDiagnostics(slug, currentMetadata, requiredSourceAssets),
      ...currentSavedPageSurfaceDiagnostics,
    ]
    : [];
  const currentSlotDiagnostics = isGrapesBoard
    ? currentBoardDiagnostics
    : [
      ...slotRenderabilityDiagnostics(currentMetadata),
      ...slotRequiredSourceAssetDiagnostics(slug, currentMetadata, requiredSourceAssets),
    ];
  const currentRequiredSourceDiagnostics = (currentMetadata.slotCanvas || isGrapesBoard)
    ? { errors: [] }
    : artifactRequiredSourceAssetDiagnostics(slug, current.version || {}, requiredSourceAssets);
  const currentMotionDiagnostics = artifactMotionDiagnostics(current.version || {}, currentMetadata, requestText);
  const affectedSlotIds = isGrapesBoard
    ? affectedArtboardIdsFromDiagnostics(currentBoardDiagnostics)
    : affectedSlotIdsFromDiagnostics(currentSlotDiagnostics);
  const repairSlots = isGrapesBoard
    ? repairArtboardSpecsForAffected(currentBoardDiagnostics, input.request || input.userRequest || '')
    : repairSlotSpecsForAffectedSlots(currentSlotDiagnostics, input.request || input.userRequest || '');
  const artboardCount = Number(currentMetadata.artboardCount || currentMetadata.artboards?.length || 0);
  const shouldFullPage = input.fullPage === true || (input.fullPage !== false && ((currentMetadata.slotCanvas && Number(currentMetadata.slotCount || 0) > 4) || (isGrapesBoard && artboardCount > 4)));
  const renderBase = {
    width: Math.max(640, Math.min(2400, Number(input.width || 1440))),
    height: Math.max(480, Math.min(1800, Number(input.height || 900))),
    fullPage: shouldFullPage,
    deviceScaleFactor: Number(input.deviceScaleFactor || 1) || 1,
  };
  const refs = [
    { ...current, label: `Current version ${current.versionId}`, current: true },
    ...(includePrevious ? [{ ...previous, label: `Previous version ${previous.versionId}`, current: false }] : []),
  ];
  const shots = [];
  const optionalRenderDiagnostics = [];
  for (const ref of refs) {
    try {
      const shot = await renderDesignImage(api, slug, {
        ...renderBase,
        artifactId: ref.artifactId,
        versionId: ref.versionId,
        fileName: `verify-${ref.versionId}`,
        waitMs: requestRequiresVisibleMotion(requestText) ? 300 : 0,
      });
      shots.push({ ...shot, label: ref.label, artifactId: ref.artifactId, versionId: ref.versionId, current: ref.current });
    } catch (e) {
      if (ref.current) {
        const currentStaticDiagnostics = artifactRenderabilityDiagnostics(current.version || {});
        const slotBlockingIssues = currentSlotDiagnostics
          .flatMap(item => (item.errors || []).map(text => `Slot ${item.slotId}: ${text}`));
        const blockingIssues = Array.from(new Set([
          ...currentStaticDiagnostics.errors.map(text => `Artifact renderability: ${text}`),
          ...currentRequiredSourceDiagnostics.errors.map(text => `Source asset: ${text}`),
          ...currentMotionDiagnostics.errors.map(text => `Motion: ${text}`),
          ...slotBlockingIssues,
          `Render verification failed: ${e.message}`,
        ])).slice(0, 12);
        const repairInstruction = affectedSlotIds.length
          ? `Affected artboard ids: ${affectedSlotIds.join(', ')}. Use patch_design_board for only those ids; do not restart unaffected artboards.`
          : 'Affected artboard id could not be isolated. Inspect the board and patch the specific component path; do not restart the board.';
        const instructions = `Fix deterministic render issues before final delivery: ${blockingIssues.join(' ')} ${repairInstruction} Do not create a new artifact for verification repairs; patch artifactId ${current.artifactId}.`;
        return {
          verified: false,
          needsRevision: true,
          error: `Render verification failed: ${e.message}`,
          instructions,
          artifactId: current.artifactId,
          versionId: current.versionId,
          comparedVersionId: includePrevious ? previous.versionId : null,
          affectedSlots: affectedSlotIds,
          affectedArtboards: affectedSlotIds,
          repairSlots,
          repairArtboards: repairSlots,
          screenshots: shots.map(shot => ({ label: shot.label, url: shot.url, path: shot.path, artifactId: shot.artifactId, versionId: shot.versionId })),
          renderDiagnostics: [],
          staticDiagnostics: { current: currentStaticDiagnostics, sourceAssets: currentRequiredSourceDiagnostics, motion: currentMotionDiagnostics },
          slotDiagnostics: { current: currentSlotDiagnostics },
          analysis: [
            'PASS: no',
            `ISSUES: ${blockingIssues.join(' ')}`,
            `AFFECTED_ARTBOARDS: ${affectedSlotIds.length ? affectedSlotIds.join(', ') : 'unknown'}`,
            `INSTRUCTIONS: ${instructions}`,
          ].join('\n'),
          checks: { rendered: false, vlm: 'disabled' },
        };
      }
      optionalRenderDiagnostics.push({
        label: ref.label,
        type: 'warning',
        text: `Optional previous-version render skipped: ${truncateText(e.message, 220)}`,
      });
    }
  }
  const orderedShots = [
    ...(includePrevious ? shots.filter(shot => !shot.current) : []),
    ...shots.filter(shot => shot.current),
  ];
  const analysisShot = await renderVerificationContactSheet(api, slug, orderedShots, input);
  const renderDiagnostics = [
    ...orderedShots.flatMap(shot => [
    ...(shot.pageErrors || []).map(text => ({ label: shot.label, type: 'pageerror', text })),
    ...(shot.consoleMessages || []).map(msg => ({ label: shot.label, type: msg.type || 'console', text: msg.text || '' })),
    ]),
    ...optionalRenderDiagnostics,
  ].filter(item => item.text).slice(0, 12);
  const currentStaticDiagnostics = artifactRenderabilityDiagnostics(current.version || {});
  const previousStaticDiagnostics = includePrevious ? artifactRenderabilityDiagnostics(previous.version || {}) : null;
  const blockingRenderDiagnostics = renderDiagnostics
    .filter(item => /^Current version\b/.test(String(item.label || '')) && isBlockingRenderDiagnostic(item))
    .map(item => `${item.label || 'artifact'} ${item.type}: ${truncateText(item.text, 180)}`);
  const slotBlockingIssues = currentSlotDiagnostics
    .flatMap(item => (item.errors || []).map(text => `Slot ${item.slotId}: ${text}`));
  const blockingIssues = Array.from(new Set([
    ...currentStaticDiagnostics.errors.map(text => `Artifact renderability: ${text}`),
    ...currentRequiredSourceDiagnostics.errors.map(text => `Source asset: ${text}`),
    ...currentMotionDiagnostics.errors.map(text => `Motion: ${text}`),
    ...slotBlockingIssues,
    ...blockingRenderDiagnostics,
  ])).slice(0, 12);
  const warnings = [
    ...currentStaticDiagnostics.warnings.map(text => `Artifact warning: ${text}`),
    ...currentMotionDiagnostics.warnings.map(text => `Motion warning: ${text}`),
    ...currentSlotDiagnostics.flatMap(item => (item.warnings || []).map(text => `Slot ${item.slotId} warning: ${text}`)),
    ...renderDiagnostics
      .filter(item => !isBlockingRenderDiagnostic(item))
      .map(item => `${item.label || 'artifact'} ${item.type}: ${truncateText(item.text, 180)}`),
  ].slice(0, 12);
  const verified = blockingIssues.length === 0;
  const repairInstruction = affectedSlotIds.length
    ? `Affected artboard ids: ${affectedSlotIds.join(', ')}. Use patch_design_board for only those ids; do not restart unaffected artboards.`
    : 'Affected artboard id could not be isolated. Inspect the board and patch the specific component path; do not restart the board.';
  const instructions = verified
    ? 'none'
    : `Fix deterministic render issues before final delivery: ${blockingIssues.join(' ')} ${repairInstruction} Do not create a new artifact for verification repairs; patch artifactId ${current.artifactId}.`;
  const analysis = [
    `PASS: ${verified ? 'yes' : 'no'}`,
    `ISSUES: ${blockingIssues.length ? blockingIssues.join(' ') : 'none'}`,
    `AFFECTED_ARTBOARDS: ${affectedSlotIds.length ? affectedSlotIds.join(', ') : 'unknown'}`,
    `WARNINGS: ${warnings.length ? warnings.join(' ') : 'none'}`,
    `INSTRUCTIONS: ${instructions}`,
  ].join('\n');
  return {
    verified,
    needsRevision: !verified,
    instructions,
    artifactId: current.artifactId,
    versionId: current.versionId,
    comparedVersionId: includePrevious ? previous.versionId : null,
    affectedSlots: affectedSlotIds,
    affectedArtboards: affectedSlotIds,
    repairSlots,
    repairArtboards: repairSlots,
    screenshots: orderedShots.map(shot => ({ label: shot.label, url: shot.url, path: shot.path, artifactId: shot.artifactId, versionId: shot.versionId })),
    renderDiagnostics,
    staticDiagnostics: { current: currentStaticDiagnostics, previous: previousStaticDiagnostics, sourceAssets: currentRequiredSourceDiagnostics, motion: currentMotionDiagnostics },
    slotDiagnostics: { current: currentSlotDiagnostics },
    analysisImage: analysisShot ? { label: analysisShot.label, url: analysisShot.url, path: analysisShot.path, contactSheet: !!analysisShot.contactSheet } : null,
    verificationImage: analysisShot ? { label: analysisShot.label, url: analysisShot.url, path: analysisShot.path, contactSheet: !!analysisShot.contactSheet } : null,
    analysis,
    tokensUsed: null,
    checks: {
      rendered: true,
      vlm: 'disabled',
      comparedPrevious: includePrevious,
      blockingIssueCount: blockingIssues.length,
      warningCount: warnings.length,
    },
    note: verified
      ? 'Deterministic verification passed. No image VLM review was run.'
      : 'Deterministic verification found renderability issues. Make one targeted structural/rendering fix on the same board, preserving unaffected artboards.',
  };
}

function writeDesignSystem(api, slug, body = {}) {
  const current = withDesignDb(api, slug, readDesignSystemDb) || { tokens: {}, rules: [] };
  const next = {
    tokens: { ...(current.tokens || {}), ...(body.tokens || {}) },
    rules: Array.from(new Set([...(current.rules || []), ...(body.rules || [])].map(x => String(x).trim()).filter(Boolean))),
    updatedAt: nowIso(),
  };
  withDesignDb(api, slug, (db) => {
    db.prepare(`
      INSERT INTO design_system (id, tokens_json, rules_json, updated_at)
      VALUES ('current', ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        tokens_json = excluded.tokens_json,
        rules_json = excluded.rules_json,
        updated_at = excluded.updated_at
    `).run(JSON.stringify(next.tokens || {}), JSON.stringify(next.rules || []), next.updatedAt);
  });
  const handle = openGraphDb(api, slug);
  if (handle?.db) {
    try {
      const nodeId = `design-system-${hash(slug)}`;
      ensureNode(handle.db, {
        id: nodeId,
        label: 'Project Design System',
        type: 'design_system',
        description: 'Extracted and applied design tokens and rules for this project.',
        importance: 8,
        extra: { designSystem: true, tokens: next.tokens },
      });
      replaceAspectAttributes(handle.db, nodeId, 'rules', next.rules, 8);
      replaceAspectAttributes(handle.db, nodeId, 'tokens', Object.entries(next.tokens).map(([k, v]) => `${k}: ${v}`), 8);
      ensureEdge(handle.db, `design-project-${hash(slug)}`, nodeId, 'uses_design_system', 0.9);
    } finally {
      handle.close();
    }
  }
  getRegistry(api)?.refreshStats?.(slug);
  return next;
}

async function handleProjectGet(api, req, res, parsed) {
  const parts = routeParts(parsed);
  const slug = parts[1];
  if (!slug) return json(res, 400, { error: 'Project slug is required' });
  if (parts.length === 2) {
    resumePendingDesignIngestion(api, slug);
    const bundle = readProjectBundle(api, slug);
    if (!bundle) return json(res, 404, { error: 'Project not found' });
    return json(res, 200, { ...bundle, readiness: projectAssetReadiness(api, slug) });
  }
  if (parts[2] === 'readiness') {
    const project = projectManifest(api, slug);
    if (!project) return json(res, 404, { error: 'Project not found' });
    resumePendingDesignIngestion(api, slug);
    return json(res, 200, { readiness: projectAssetReadiness(api, slug) });
  }
  if (parts[2] === 'artifacts' && parts[4] === 'versions' && parts[6] === 'preview') {
    try {
      const query = (() => {
        try { return new URL(req.url || '', 'http://localhost').searchParams; } catch { return new URLSearchParams(); }
      })();
      const html = artifactPreview(api, slug, parts[3], parts[5], {
        theme: query.get('theme') || '',
      });
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(html);
    } catch (e) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(e.message);
    }
    return;
  }
  return json(res, 404, { error: 'Unknown design project route' });
}

async function handleProjectPost(api, req, res, parsed) {
  const parts = routeParts(parsed);
  const slug = parts[1];
  if (!slug) return json(res, 400, { error: 'Project slug is required' });
  if (parts[2] === 'assets' && parts[3] === 'upload') {
    return handleAssetUpload(api, slug, req, res);
  }
  let body = {};
  try {
    body = await readJsonBody(req);
  } catch (e) {
    return json(res, 400, { error: e.message });
  }
  try {
    if (parts[2] === 'assets') {
      if (parts[3] && parts[4] === 'import-board') {
        const assetId = decodeURIComponent(parts[3]);
        const imported = await importSavedPageToBoard(api, slug, {
          ...body,
          assetId,
          artboardId: body.artboardId || 'A1',
        }, {
          userId: parsed?.user || body.userName || 'designer',
          userName: body.userName || parsed?.user || 'Designer',
        });
        appendProjectMessage(api, slug, {
          role: 'assistant',
          text: `Imported ${imported.import?.assetName || 'the saved page'} as an editable GrapesJS board.`,
          metadata: {
            source: 'asset_import_button',
            assetId,
            artifactId: imported.artifact?.id || null,
            versionId: imported.version?.id || null,
            previewUrl: imported.previewUrl || null,
            toolUsage: { import_saved_page_to_board: 1 },
          },
        });
        return json(res, 200, {
          ok: true,
          ...imported,
          project: {
            ...readProjectBundle(api, slug),
            readiness: projectAssetReadiness(api, slug),
          },
        });
      }
      const assets = addAssets(api, slug, body);
      const ingested = await ingestDesignAssets(api, slug, assets);
      return json(res, 200, {
        ok: true,
        assets: ingested,
        project: projectManifest(api, slug),
        readiness: projectAssetReadiness(api, slug),
      });
    }
    if (parts[2] === 'artifacts' && parts.length === 3) {
      return json(res, 200, { ok: true, ...saveArtifact(api, slug, body) });
    }
    if (parts[2] === 'artifacts' && parts[4] === 'artboards' && parts[6] === 'edit') {
      const artifactId = parts[3];
      const artboardId = parts[5];
      const current = latestBoardVersion(api, slug, artifactId);
      const existingArtboard = (current?.version?.projectJson
        ? artboardsFromProjectData(current.version.projectJson)
        : normalizeDesignArtboards(current?.artifact?.metadata?.artboards || [], body))
        .find(artboard => normalizeSlotId(artboard.id) === normalizeSlotId(artboardId));
      const patched = patchDesignBoard(api, slug, {
        artifactId,
        artboards: [{
          id: artboardId,
          title: body.title || existingArtboard?.title || artboardId,
          summary: body.summary || existingArtboard?.summary || '',
          html: body.html,
          css: body.css,
          js: body.js,
          width: body.width || existingArtboard?.width,
          height: body.height || existingArtboard?.height,
          aspectRatio: body.aspectRatio || existingArtboard?.aspectRatio,
          sourceAssetIds: body.sourceAssetIds || existingArtboard?.sourceAssetIds || [],
          toolkitLibraries: body.toolkitLibraries || existingArtboard?.toolkitLibraries || [],
        }],
        sourceAssetIds: body.sourceAssetIds || current?.artifact?.metadata?.sourceAssetIds || [],
        toolkitLibraries: body.toolkitLibraries || current?.artifact?.metadata?.toolkitLibraries || [],
        changeSummary: body.changeSummary || `Manual GrapesJS edit to artboard ${artboardId}`,
      }, {
        designContext: {
          currentArtifactId: artifactId,
          currentVersionId: body.versionId || null,
        },
      });
      return json(res, 200, {
        ok: true,
        project: {
          ...readProjectBundle(api, slug),
          readiness: projectAssetReadiness(api, slug),
        },
        edit: patched,
      });
    }
    if (parts[2] === 'artifacts' && parts[4] === 'artboards' && parts[6] === 'requeue') {
      const payload = await requeueDesignSlot(api, slug, {
        ...body,
        artifactId: parts[3],
        artboardId: parts[5],
        slotId: parts[5],
      }, parsed);
      return json(res, 200, payload);
    }
    if (parts[2] === 'artifacts' && parts[4] === 'slots' && parts[6] === 'requeue') {
      const payload = await requeueDesignSlot(api, slug, {
        ...body,
        artifactId: parts[3],
        slotId: parts[5],
      }, parsed);
      return json(res, 200, payload);
    }
    if (parts[2] === 'artifacts' && parts[4] === 'versions' && parts[6] === 'accept') {
      return json(res, 200, { ok: true, ...acceptArtifactVersion(api, slug, parts[3], parts[5], body) });
    }
    if (parts[2] === 'decisions') {
      return json(res, 200, { ok: true, decision: recordDecision(api, slug, body) });
    }
    if (parts[2] === 'design-system') {
      return json(res, 200, { ok: true, designSystem: writeDesignSystem(api, slug, body) });
    }
    if (parts[2] === 'export') {
      return json(res, 200, { ok: true, export: exportProject(api, slug) });
    }
    if (parts[2] === 'chat') {
      return handleChat(api, slug, body, res, parsed);
    }
    return json(res, 404, { error: 'Unknown design project action' });
  } catch (e) {
    return json(res, e.status || 400, { error: e.message, readiness: e.readiness || undefined });
  }
}

async function handleAssetUpload(api, slug, req, res) {
  try {
    const contentType = req.headers?.['content-type'] || req.headers?.['Content-Type'] || '';
    if (!String(contentType).includes('multipart/form-data')) {
      return json(res, 400, { error: 'Expected multipart/form-data' });
    }
    const boundary = String(contentType).match(/boundary=(.+?)(?:;|$)/)?.[1]?.trim();
    if (!boundary) return json(res, 400, { error: 'Missing multipart boundary' });
    const body = await readRawBody(req, MAX_DESIGN_UPLOAD_BYTES);
    const parsed = parseMultipartBody(body, boundary);
    const payload = await addMultipartAssets(api, slug, parsed);
    return json(res, 200, { ok: true, ...payload });
  } catch (e) {
    return json(res, 400, { error: e.message });
  }
}

function attachmentTextSnippet(api, slug, asset) {
  const mime = String(asset?.mimeType || '').toLowerCase();
  const name = normalizedDesignCodeRef(String(asset?.name || '')).toLowerCase();
  const textLike = mime.startsWith('text/') ||
    /\/(json|javascript|xml|yaml|csv|markdown)\b/.test(mime) ||
    /\.(txt|md|json|csv|css|html|js|jsx|ts|tsx|yml|yaml|svg)$/.test(name);
  if (!textLike) return '';
  const filePath = assetAnalyzerPath(api, slug, asset);
  try {
    const stat = fs.statSync(filePath);
    if (stat.size > 512 * 1024) return `Text/code asset is ${stat.size} bytes; inspect_design_asset can retrieve its stored path if needed.`;
    return truncateText(fs.readFileSync(filePath, 'utf8'), 5000);
  } catch {
    return '';
  }
}

function chatAttachmentContext(api, slug, assetIds = []) {
  const ids = normalizeStringList(assetIds).slice(0, 24);
  if (!ids.length) return '';
  const assets = withDesignDb(api, slug, readAssetsDb, { allowMissing: true }) || [];
  const byId = new Map(assets.map(asset => [asset.id, asset]));
  const lines = [];
  for (const id of ids) {
    const asset = byId.get(id);
    if (!asset) continue;
    const publicUrl = assetPublicUrl(slug, asset);
    const ingestion = asset.metadata?.ingestion || {};
    const latest = latestAssetAnalysis(api, slug, asset.id);
    const snippet = attachmentTextSnippet(api, slug, asset);
    lines.push([
      `Attachment: ${asset.name} (${asset.id})`,
      `Kind/MIME/status: ${asset.kind || 'asset'} / ${asset.mimeType || 'unknown'} / ${ingestion.status || asset.analysisStatus || 'recorded'}`,
      publicUrl ? `Preview URL: ${publicUrl}` : '',
      asset.metadata?.codeIndex ? `Code index: ${asset.metadata.codeIndex.language || 'source'} ${asset.metadata.codeIndex.symbolCount || 0} symbols, ${asset.metadata.codeIndex.importCount || 0} imports, ${asset.metadata.codeIndex.callCount || 0} calls. Use search_design_symbols/get_design_code_snippet for exact source.` : '',
      asset.kind === 'page' || ingestion.pageReference ? savedPageReferenceContextText(api, slug, asset, 5000) : '',
      ingestion.pageSummary && asset.kind !== 'page' ? `Saved page/design reference: ${truncateText(ingestion.pageSummary, 1200)}` : '',
      ingestion.visualSummary && asset.kind !== 'page' ? `Visual summary: ${truncateText(ingestion.visualSummary, 900)}` : '',
      !ingestion.visualSummary && latest?.analysis ? `Analysis: ${truncateText(latest.analysis, 900)}` : '',
      snippet ? `Text/code content snippet:\n${snippet}` : '',
    ].filter(Boolean).join('\n'));
  }
  if (!lines.length) return '';
  return [
    'Attached context for this user request:',
    lines.join('\n\n'),
    'Use these attachments as request-specific context. If the design intentionally uses an exact uploaded logo, symbol, wordmark, product image, or brand mark, render the Preview URL directly instead of redrawing it.',
  ].join('\n\n');
}

function assetContextForWorker(api, slug, bundle, assetIds = []) {
  const requested = new Set(normalizeStringList(assetIds));
  const assets = (bundle.assets || [])
    .filter(asset => !requested.size || requested.has(asset.id))
    .sort((a, b) => {
      if (requested.size) return 0;
      const score = asset => {
        const ingestion = asset.metadata?.ingestion || {};
        let value = 0;
        if (asset.metadata?.derivedKind === 'brand_logo') value += 80;
        if (/\b(logo|wordmark|brand|mark|symbol)\b/i.test([asset.name, asset.notes, ingestion.visualSummary].filter(Boolean).join(' '))) value += 35;
        if (ingestion.status === 'visual_ready') value += 15;
        if (asset.kind === 'page' || ingestion.pageReference) value += 10;
        return value;
      };
      return score(b) - score(a) || String(a.createdAt || '').localeCompare(String(b.createdAt || ''));
    })
    .slice(0, requested.size ? 20 : 8);
  if (!assets.length) return 'No specific assets were assigned to this worker.';
  return assets.map(asset => {
    const ingestion = asset.metadata?.ingestion || {};
    const latest = latestAssetAnalysis(api, slug, asset.id);
    return [
      `Asset ${asset.id}: ${asset.name}`,
      `Kind/MIME/status: ${asset.kind || 'asset'} / ${asset.mimeType || 'unknown'} / ${ingestion.status || asset.analysisStatus || 'recorded'}`,
      assetPublicUrl(slug, asset) ? `Preview URL: ${assetPublicUrl(slug, asset)}` : '',
      asset.metadata?.codeIndex ? `Code index: ${asset.metadata.codeIndex.language || 'source'} ${asset.metadata.codeIndex.symbolCount || 0} symbols, ${asset.metadata.codeIndex.importCount || 0} imports, ${asset.metadata.codeIndex.callCount || 0} calls. Use search_design_symbols/get_design_code_snippet for exact source.` : '',
      asset.kind === 'page' || ingestion.pageReference ? savedPageReferenceContextText(api, slug, asset, 8000) : '',
      ingestion.pageSummary && asset.kind !== 'page' ? `Saved page/design reference: ${truncateText(ingestion.pageSummary, 900)}` : '',
      ingestion.visualSummary && asset.kind !== 'page' ? `Visual summary: ${truncateText(ingestion.visualSummary, 700)}` : '',
      !ingestion.visualSummary && latest?.analysis ? `Analysis: ${truncateText(latest.analysis, 700)}` : '',
    ].filter(Boolean).join('\n');
  }).join('\n\n');
}

function savedPageRecreationContract(api, slug, bundle, input = {}, maxChars = 3200) {
  const requestText = [
    input.request,
    input.sharedBrief,
    input.canvasTitle,
    input.title,
    input.summary,
    bundle?.project?.brief,
  ].filter(Boolean).join('\n');
  if (!/\b(recreate|rebuild|remake|match|faithful|source of truth|saved page|uploaded app|current ui|app ui|interface)\b/i.test(requestText)) return '';
  const requested = new Set(normalizeStringList(input.referenceAssetIds || input.sourceAssetIds || input.requiredSourceAssetIds));
  const assets = (bundle.assets || [])
    .filter(asset => asset.kind === 'page' || asset.metadata?.ingestion?.pageReference)
    .filter(asset => !requested.size || requested.has(asset.id) || requested.has(asset.name))
    .slice(0, 2);
  if (!assets.length) return '';
  const sections = [];
  for (const asset of assets) {
    const filePath = assetAnalyzerPath(api, slug, asset);
    if (!filePath || !fs.existsSync(filePath)) continue;
    let target = null;
    try {
      target = savedPageContentPacket(api, slug, asset, filePath, { maxChars: 9000, derivedFrom: 'saved_page_recreation_contract' }).recreationTarget;
    } catch {}
    if (!target) continue;
    const required = (target.requiredElements || [])
      .slice(0, 16)
      .map(item => `${item.selector} (${item.role})`);
    const selectors = (target.keySelectors || []).slice(0, 36);
    const css = (target.cssRuleSnippets || [])
      .slice(0, 3)
      .map(item => `${item.label}: ${truncateText(item.text || '', 520)}`);
    sections.push([
      `Source page asset: ${asset.name} (${asset.id})`,
      required.length ? `Required source surfaces/selectors: ${required.join(' | ')}` : '',
      selectors.length ? `Selector names to preserve in generated id/class/data-source-selector attributes: ${selectors.join(', ')}` : '',
      css.length ? `Source CSS rules to translate:\n- ${css.join('\n- ')}` : '',
    ].filter(Boolean).join('\n'));
  }
  if (!sections.length) return '';
  return truncateText([
    'SAVED-PAGE RECREATION CONTRACT:',
    'This request is a faithful recreation of uploaded/current UI. The source selectors below are not optional labels; they are layout anchors.',
    'Generated artboards must visibly include each required surface. Preserve source selector names directly as ids/classes or data-source-selector attributes inside the artboard so follow-up editing, evaluation, and graph recall can identify them.',
    'Visibility rule: do not copy display:none/visibility:hidden/opacity:0 for required surfaces. If a source panel/modal exists but is closed in the captured page and the user asks to preserve that surface, show it as an open, ghosted, inset, or representative surface in the static board.',
    'Do not collapse these surfaces into generic panels, sidebar/navigation labels, or a generic dashboard. If the source has #desktop-dock, #chat-panel, #right-panel, #settings-pane, #code-viewer, or #event-log, include those names and visible surfaces.',
    'Source translation rule: do not paste full source files, exhaustive DOM, or large app CSS into the artboard. Rebuild a concise static representation with one scoped root, one scoped <style> block, visible required surfaces, and representative controls/content that captures layout, theme, spacing, and state.',
    sections.join('\n\n'),
  ].join('\n'), maxChars);
}

function projectContextForSlotWorker(api, slug, bundle, slot, input = {}) {
  const accepted = (bundle.decisions || []).filter(d => d.status === 'accepted').slice(-8);
  const open = (bundle.decisions || []).filter(d => d.status === 'open').slice(-4);
  const tokens = bundle.designSystem?.tokens || {};
  const rules = bundle.designSystem?.rules || [];
  const assetsById = new Map((bundle.assets || []).map(asset => [asset.id, asset]));
  const exactSourceAssetIds = Array.from(new Set([
    ...normalizeStringList(input.requiredSourceAssetIds || input.exactSourceAssetIds),
    ...normalizeStringList(slot.requiredAssetIds).filter(id => normalizeStringList(input.sourceAssetIds).includes(id)),
  ])).filter(id => sourceAssetRequiresRenderedUrl(assetsById.get(id)));
  return [
    `Project: ${bundle.project.name} (${slug})`,
    `Brief: ${truncateText(input.sharedBrief || bundle.project.brief || bundle.project.description || 'No brief recorded.', 1400)}`,
    bundle.project.aspirations ? `Aspirations/constraints: ${truncateText(bundle.project.aspirations, 900)}` : '',
    input.canvasTitle ? `Target canvas title: ${input.canvasTitle}` : '',
    input.layoutMode ? `Target layout mode: ${input.layoutMode}` : '',
    (input.artboardAspectRatio || input.slotAspectRatio) ? `Default artboard aspect ratio: ${input.artboardAspectRatio || input.slotAspectRatio}` : '',
    draftContinuityContext(input.continuityReference, input),
    Object.keys(tokens).length ? `Design tokens: ${truncateText(JSON.stringify(tokens), 1800)}` : '',
    rules.length ? `Design rules/cues:\n${rules.slice(0, 12).map(rule => `- ${rule}`).join('\n')}` : '',
    `Project slug for tool calls: ${slug}. Use this exact slug as projectSlug; do not use the project name.`,
    accepted.length ? `Accepted decisions:\n${accepted.map(d => `- ${d.title}: ${d.summary}`).join('\n')}` : '',
    open.length ? `Open questions to avoid assuming:\n${open.map(d => `- ${d.title}: ${d.summary}`).join('\n')}` : '',
    exactSourceAssetIds.length ? `Exact source asset requirement: this request depends on uploaded asset id(s) ${exactSourceAssetIds.join(', ')}. Each relevant artboard must visibly render the exact project Preview URL for one of these assets and include that id in sourceAssetIds. Animate or compose around the asset; do not redraw, trace, reconstruct, or approximate it unless the artboard explicitly asks for reinterpretation. If the artboard brief says to build, draw, construct, assemble, or recreate the logo/mark from dots or shapes, treat that as motion direction around the exact uploaded asset, not permission to replace the asset with a redraw.` : '',
    savedPageRecreationContract(api, slug, bundle, input),
    designCodeIndexContext(api, slug),
    `Assigned assets:\n${assetContextForWorker(api, slug, bundle, slot.requiredAssetIds || slot.sourceAssetIds || input.sourceAssetIds || input.referenceAssetIds || [])}`,
  ].filter(Boolean).join('\n\n');
}

function slotWorkerRecallQuery(slug, bundle, slot = {}, input = {}) {
  const slotId = String(slot.id || slot.artboardId || slot.slotId || slot.label || '').trim() || 'assigned artboard';
  const assetIds = normalizeStringList(slot.requiredAssetIds || slot.sourceAssetIds || input.sourceAssetIds || input.referenceAssetIds);
  return [
    'Spore Design artboard worker graph recall.',
    `Project: ${bundle.project.name} (${slug})`,
    `Request: ${truncateText(input.request || input.sharedBrief || bundle.project.brief || bundle.project.description || '', 900)}`,
    input.canvasTitle ? `Canvas: ${input.canvasTitle}` : '',
    `Assigned artboard: ${slotId}`,
    slot.direction || slot.title || slot.summary ? `Artboard direction: ${slot.direction || slot.title || slot.summary}` : '',
    slot.instructions ? `Artboard instructions: ${slot.instructions}` : '',
    input.continuityReference?.sourceSlotId ? `Continuity source artboard: ${input.continuityReference.sourceSlotId}` : '',
    assetIds.length ? `Assigned assets: ${assetIds.join(', ')}` : '',
    'Retrieve only relevant project facts, accepted decisions, durable design learnings, artifact/artboard history, asset visual summaries, and Spore Design playbooks for this artboard.',
  ].filter(Boolean).join('\n');
}

function slotBatchWorkerRecallQuery(slug, bundle, slots = [], input = {}) {
  const slotLines = slots.map((slot, index) => {
    const slotId = String(slot.id || slot.slotId || defaultSlotLabel(index, input)).trim();
    return `${slotId}: ${slot.direction || slot.title || slot.summary || slot.instructions || 'assigned state'}`;
  }).join('\n');
  const assetIds = Array.from(new Set([
    ...normalizeStringList(input.sourceAssetIds),
    ...normalizeStringList(input.referenceAssetIds),
    ...slots.flatMap(slot => normalizeStringList(slot.requiredAssetIds || slot.sourceAssetIds)),
  ]));
  return [
    'Spore Design dependent artboard-set worker graph recall.',
    `Project: ${bundle.project.name} (${slug})`,
    `Request: ${truncateText(input.request || input.sharedBrief || bundle.project.brief || bundle.project.description || '', 900)}`,
    input.canvasTitle ? `Canvas: ${input.canvasTitle}` : '',
    `Execution mode: ${input.executionMode || input.resolvedExecutionMode || 'serial'}`,
    slotLines ? `Assigned artboards:\n${slotLines}` : '',
    input.continuityReference?.sourceSlotId ? `Continuity source artboard: ${input.continuityReference.sourceSlotId}` : '',
    assetIds.length ? `Assigned assets: ${assetIds.join(', ')}` : '',
    'Retrieve only relevant project facts, accepted decisions, durable design learnings, artifact/artboard history, asset visual summaries, and Spore Design playbooks needed to keep this artboard set coherent.',
  ].filter(Boolean).join('\n');
}

function slotWorkerToolGuide(slot = {}, input = {}) {
  const allowImage = !!(slot.allowImageGeneration || input.allowImageGeneration);
  const allowTrace = !!(slot.allowTracing || input.allowTracing);
  return [
    'Available tool guidance:',
    `- graph_query: use only for scoped design recall. Omit graph for the project graph; use graph:"${DESIGN_KB_SLUG}" for shared Spore Design playbooks when needed.`,
    '- inspect_design_asset: use only for assigned asset facts, dimensions, visual summaries, palette facts, exact /files URLs, or detail:"page_content" for uploaded HTML/saved-page UI reconstruction packets.',
    '- design_code_overview/search_design_symbols/get_design_code_snippet: use for assigned uploaded source-code or saved-page source when preserving app structure, components, selectors, routes, or implementation cues.',
    '- inspect_design_toolkit: use when the artboard needs GSAP motion, charts, drag/reorder, 3D, generated raster support imagery, SVG tracing, or when unsure which built-in creation path fits.',
    allowImage ? '- generate_design_image: enabled for this worker only if a raster support image is explicitly needed. The primary output still must be a code artboard.' : '- generate_design_image is not enabled for this worker; use code-native SVG/HTML/CSS.',
    allowTrace ? '- trace_design_image: enabled only for explicit vector tracing instructions.' : '- trace_design_image is not enabled for this worker.',
    '- Artifact mutation, verification, handoff/export, acceptance, decision-recording, shell, file, web-automation, and server tools are not part of worker scope.',
  ].join('\n');
}

function slotWorkerBudgetGuide(slotCount = 1) {
  void slotCount;
  return [
    'Output reliability guidance:',
    '- Make the artboard as complete as the request requires; do not omit required CSS, SVG structure, JS, or brand details just to be short.',
    '- Avoid unnecessary repetition and exhaustive placeholder data. Dense dashboards should show the decisive metrics/state, not every possible panel.',
    '- For source UI recreation, translate the decisive layout/theme/components into compact scoped HTML/CSS. Do not dump the source DOM/CSS or keep adding implementation details until output truncates.',
    '- Keep JSON valid above all: escape strings correctly, return complete objects, and stop once the assigned artboards are done.',
    '- If the assignment feels too dense, prioritize a correct, presentable artboard over broad coverage. Do not continue expanding until the model output limit truncates the JSON.',
  ].join('\n');
}

function slotWorkerPrompt(api, slug, bundle, slot, input = {}) {
  const slotId = String(slot.id || slot.slotId || defaultSlotLabel(Number(slot.index || 0), input)).trim();
  const workerMaxIterations = boundedInt(input.workerMaxIterations, 2, 30) || 30;
  const workerMaxToolCalls = boundedInt(input.workerMaxToolCalls, 0, 8);
  const toolBudget = workerMaxToolCalls == null ? 3 : workerMaxToolCalls;
  const exactSourceAssetIds = Array.from(new Set([
    ...normalizeStringList(input.requiredSourceAssetIds || input.exactSourceAssetIds),
    ...normalizeStringList(slot.requiredAssetIds).filter(id => normalizeStringList(input.sourceAssetIds).includes(id)),
  ]));
  return [
    'You are a Spore Design artboard worker. You create exactly one artboard payload for the orchestrator.',
    '',
    'Hard contract:',
    '- Return only valid JSON. Start with "{" and end with "}". No markdown fences, no prose before or after.',
    '- Never output <tool_call>, <tool_calls>, <function>, <parameter>, raw XML tool markup, or raw HTML outside a JSON string.',
    '- Do not create or revise a full artifact. Do not make a full board. Do not verify or export.',
    '- The orchestrator will merge your payload into a standardized GrapesJS-backed Spore board.',
    '- Put only this designed option/state inside the assigned artboard. Use a visible normal-scale artboard fragment, not a tiny thumbnail.',
    '- Build the artboard root as a real design surface: width:100%; height:100%; box-sizing:border-box; readable UI text at normal scale; no compressed full-app screenshot inside a small card.',
    '- Prefer inline SVG/HTML/CSS/JS for new design elements that are previewable and reusable. Do not use external CDNs or packages.',
    '- Exact uploaded logos, wordmarks, symbols, product images, and brand marks are exceptions to the inline-vector preference: render the assigned asset Preview URL, or inspect/derive exact geometry only when explicitly asked for vector-level reinterpretation.',
    '- If you claim a logo/mark animation affects individual dots, strokes, letters, or pieces, build those parts as separate SVG/HTML elements and target them individually. Do not describe whole-image fades or hover motion as a sequenced reveal.',
    '- For SVG artboards, use xmlns, numeric viewBox, width:100%, height:100%, display:block, preserveAspectRatio, and role/title/desc or aria-label unless decorative.',
    '- Prefix SVG <defs> ids per artboard, and make every url(#id), href="#id", gradient, mask, clipPath, filter, marker, symbol, and use reference resolve locally.',
    '- Use <symbol>/<use> for repeated vector parts and keep generated vector assets clean, scalable, and editable.',
    '- If you use CSS, keep it scoped inside the artboard HTML with a unique wrapper class or inline SVG styles.',
    '- Assigned assets are scoped design inputs. If this artboard uses or is about an exact uploaded logo, "our logo", wordmark, symbol, product image, or brand mark, render the assigned asset Preview URL instead of redrawing it unless explicitly asked for reinterpretation.',
    '- If an assigned asset is a saved-page/current-UI reference, the saved-page recreation contract is mandatory. Preserve required source surfaces and selector names as visible ids/classes or data-source-selector attributes; do not hide required surfaces with display:none/visibility:hidden/opacity:0. Call inspect_design_asset with detail:"page_content" only if the contract is not already present.',
    '- For saved-page/current-UI reconstruction, return a compact JSON artboard: one scoped <section> root, one scoped <style> block, visible required surfaces, concise representative controls/content, and no exhaustive source dump.',
    '- Put an asset id in sourceAssetIds only when that asset Preview URL appears in your html/css/js. Reference-only assets stay out of sourceAssetIds. If the artboard needs an exact asset that was not assigned, state that in notes instead of inventing or approximating it.',
    '- Avoid body/html/root selectors, fixed giant boards, relative ./assets paths, and missing CSS.',
    '- If you write inline SVG, every viewBox must be a complete numeric value like "0 0 320 240"; invalid SVG parser notices waste the orchestrator repair pass.',
    '- If a STYLE CONTINUITY CONTRACT is present, it is mandatory: make this artboard a different state/content moment of the same selected design, not a new visual direction.',
    '- For state/storyboard follow-ups with a STYLE CONTINUITY CONTRACT, do not invent a new composition. Start from the reference shell/scaffold and mutate only state-specific content.',
    '- S1/S2/S3/S4 in the same request must read as sibling screens of one product: same artboard coordinate system, app chrome, layout zones, palette, type, radii, shadows, and density.',
    `- You have at most ${workerMaxIterations} total reasoning turns and ${toolBudget} total tool calls. Inspect only what you need, then return JSON immediately.`,
    '- Never re-inspect the same asset or toolkit card. If an asset/tool result is already present in the conversation, use it and finish the artboard.',
    slotWorkerBudgetGuide(1),
    '',
    'Output JSON schema:',
    '{"artboardId":"A1","slotId":"A1","title":"Short title","summary":"One sentence rationale","html":"self-contained SVG/HTML/CSS fragment","css":"","js":"","sourceAssetIds":[],"toolkitLibraries":[],"notes":"optional implementation note"}',
    '',
    `Assigned artboard: ${slotId}`,
    `Assigned slot: ${slotId} (legacy alias for this artboard id)`,
    exactSourceAssetIds.length ? `Exact asset override for this artboard: render one of these uploaded asset ids via its Preview URL and animate/compose around it: ${exactSourceAssetIds.join(', ')}. Do not rebuild the mark from SVG circles, paths, or text unless the user explicitly asked for reinterpretation.` : '',
    `Assigned direction: ${slot.direction || slot.title || slot.summary || 'Create a distinct useful design direction.'}`,
    slot.instructions ? `Worker-specific instructions: ${slot.instructions}` : '',
    slot.aspectRatio ? `Artboard aspect ratio: ${slot.aspectRatio}` : '',
    slot.avoid ? `Avoid: ${Array.isArray(slot.avoid) ? slot.avoid.join(', ') : slot.avoid}` : '',
    '',
    projectContextForSlotWorker(api, slug, bundle, slot, input),
    '',
    slotWorkerToolGuide(slot, input),
  ].filter(Boolean).join('\n');
}

function projectContextForSlotBatchWorker(api, slug, bundle, slots = [], input = {}) {
  const assetIds = Array.from(new Set([
    ...normalizeStringList(input.sourceAssetIds),
    ...normalizeStringList(input.referenceAssetIds),
    ...slots.flatMap(slot => normalizeStringList(slot.requiredAssetIds || slot.sourceAssetIds)),
  ]));
  return projectContextForSlotWorker(api, slug, bundle, {
    id: 'ALL',
    title: 'All assigned artboards',
    requiredAssetIds: assetIds,
  }, input);
}

function slotBatchWorkerPrompt(api, slug, bundle, slots = [], input = {}) {
  const workerMaxIterations = boundedInt(input.workerMaxIterations, 2, 30) || 30;
  const workerMaxToolCalls = boundedInt(input.workerMaxToolCalls, 0, 8);
  const toolBudget = workerMaxToolCalls == null ? 3 : workerMaxToolCalls;
  const executionMode = normalizeDraftExecutionMode(input.executionMode || input.resolvedExecutionMode || 'serial');
  const modeLabel = executionMode === 'hybrid' ? 'hybrid state-family' : 'serial flow';
  const slotList = slots.map((slot, index) => {
    const slotId = String(slot.id || slot.slotId || defaultSlotLabel(index, input)).trim();
    return [
      `${index + 1}. ${slotId}: ${slot.direction || slot.title || slot.summary || 'Create this designed state.'}`,
      slot.instructions ? `   Instructions: ${slot.instructions}` : '',
      slot.aspectRatio ? `   Aspect ratio: ${slot.aspectRatio}` : '',
      slot.avoid ? `   Avoid: ${Array.isArray(slot.avoid) ? slot.avoid.join(', ') : slot.avoid}` : '',
    ].filter(Boolean).join('\n');
  }).join('\n');
  return [
    `You are a Spore Design ${modeLabel} worker. You create the complete assigned artboard set for the orchestrator in one coherent pass.`,
    '',
    'Hard contract:',
    '- Return only valid JSON. Start with "{" and end with "}". No markdown fences, no prose before or after.',
    '- Never output <tool_call>, <tool_calls>, <function>, <parameter>, raw XML tool markup, or raw HTML outside JSON strings.',
    '- Do not create or revise a full artifact. Do not make a full board. Do not verify or export.',
    '- The orchestrator will merge your artboards into a standardized GrapesJS-backed Spore board.',
    '- Return every assigned artboard exactly once. Preserve each artboard id exactly.',
    '- Build every artboard root as a real design surface: width:100%; height:100%; box-sizing:border-box; readable UI text at normal scale; no compressed full-app screenshots inside small cards.',
    '- Prefer inline SVG/HTML/CSS/JS for new design elements that are previewable and reusable. Do not use external CDNs or packages.',
    '- Exact uploaded logos, wordmarks, symbols, product images, and brand marks are exceptions to the inline-vector preference: render the assigned asset Preview URL, or inspect/derive exact geometry only when explicitly asked for vector-level reinterpretation.',
    '- If you claim a logo/mark animation affects individual dots, strokes, letters, or pieces, build those parts as separate SVG/HTML elements and target them individually. Do not describe whole-image fades or hover motion as a sequenced reveal.',
    '- For SVG artboards, use xmlns, numeric viewBox, width:100%, height:100%, display:block, preserveAspectRatio, and role/title/desc or aria-label unless decorative.',
    '- Prefix SVG <defs> ids per artboard, and make every url(#id), href="#id", gradient, mask, clipPath, filter, marker, symbol, and use reference resolve locally.',
    '- Use <symbol>/<use> for repeated vector parts and keep generated vector assets clean, scalable, and editable.',
    '- If you use CSS, keep it scoped inside each artboard HTML with a unique wrapper class or inline SVG styles.',
    '- Avoid body/html/root selectors, fixed giant boards, relative ./assets paths, and missing CSS.',
    '- Assigned assets are scoped design inputs. If an artboard uses or is about an exact uploaded logo, "our logo", wordmark, symbol, product image, or brand mark, render the assigned asset Preview URL instead of redrawing it unless explicitly asked for reinterpretation.',
    '- If an assigned asset is a saved-page/current-UI reference, the saved-page recreation contract is mandatory. Preserve required source surfaces and selector names as visible ids/classes or data-source-selector attributes; do not hide required surfaces with display:none/visibility:hidden/opacity:0. Call inspect_design_asset with detail:"page_content" only if the contract is not already present.',
    '- For saved-page/current-UI reconstruction, return compact JSON artboards: one scoped <section> root and one scoped <style> block per artboard, visible required surfaces, concise representative controls/content, and no exhaustive source dump.',
    '- Put an asset id in sourceAssetIds only when that asset Preview URL appears in that artboard html/css/js. Reference-only assets stay out of sourceAssetIds. If an artboard needs an exact asset that was not assigned, state that in notes instead of inventing or approximating it.',
    '- If you write inline SVG, every viewBox must be a complete numeric value like "0 0 320 240".',
    '- Own the continuity across the whole set: progression, story rhythm, shared shell, spacing, type, palette, controls, and state transitions must be decided together.',
    executionMode === 'hybrid'
      ? '- Hybrid mode: first establish one shared shell/scaffold/design system, then create each artboard as a different state inside that exact family. Do not make separate visual options.'
      : '- Serial mode: treat the artboards as one cohesive deliverable or dependent sequence. Do not make independent visual options unless an artboard explicitly asks for a divergent branch.',
    '- If a STYLE CONTINUITY CONTRACT is present, it is mandatory: copy the reference shell/scaffold and mutate only state-specific content.',
    `- You have at most ${workerMaxIterations} total reasoning turns and ${toolBudget} total tool calls. Inspect only what you need, then return JSON immediately.`,
    '- Never re-inspect the same asset or toolkit card. If an asset/tool result is already present in the conversation, use it and finish the artboard set.',
    slotWorkerBudgetGuide(slots.length),
    '',
    'Output JSON schema:',
    '{"artboards":[{"artboardId":"S1","slotId":"S1","title":"Short title","summary":"One sentence rationale","html":"self-contained SVG/HTML/CSS fragment","css":"","js":"","sourceAssetIds":[],"toolkitLibraries":[],"notes":"optional implementation note"}],"notes":"optional batch note"}',
    '',
    `Execution mode: ${executionMode}`,
    'Assigned artboards:',
    slotList,
    '',
    projectContextForSlotBatchWorker(api, slug, bundle, slots, input),
    '',
    slotWorkerToolGuide({}, input),
  ].filter(Boolean).join('\n');
}

function extractBalancedJsonSlice(text = '', openChar = '{', closeChar = '}') {
  const source = String(text || '');
  const start = source.indexOf(openChar);
  if (start < 0) return '';
  let depth = 0;
  let inString = false;
  let quote = '';
  let escaped = false;
  for (let i = start; i < source.length; i += 1) {
    const ch = source[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === quote) {
        inString = false;
        quote = '';
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      inString = true;
      quote = ch;
      continue;
    }
    if (ch === openChar) depth += 1;
    if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  return source.slice(start);
}

function escapeRawJsonStringControls(text = '') {
  let out = '';
  let inString = false;
  let escaped = false;
  for (const ch of String(text || '')) {
    if (!inString) {
      out += ch;
      if (ch === '"') inString = true;
      continue;
    }
    if (escaped) {
      out += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      out += ch;
      escaped = true;
      continue;
    }
    if (ch === '"') {
      out += ch;
      inString = false;
      continue;
    }
    if (ch === '\n') {
      out += '\\n';
    } else if (ch === '\r') {
      out += '\\r';
    } else if (ch === '\t') {
      out += '\\t';
    } else {
      out += ch;
    }
  }
  return out;
}

function escapeInvalidJsonStringBackslashes(text = '') {
  let out = '';
  let inString = false;
  let escaped = false;
  const source = String(text || '');
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (!inString) {
      out += ch;
      if (ch === '"') inString = true;
      continue;
    }
    if (escaped) {
      if (/["\\/bfnrtu]/.test(ch)) out += ch;
      else out += `\\${ch}`;
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      out += ch;
      escaped = true;
      continue;
    }
    if (ch === '"') {
      out += ch;
      inString = false;
      continue;
    }
    out += ch;
  }
  if (escaped) out += '\\';
  return out;
}

function removeTrailingJsonCommas(text = '') {
  let out = '';
  let inString = false;
  let escaped = false;
  const source = String(text || '');
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (/\s/.test(source[j] || '')) j += 1;
      if (source[j] === '}' || source[j] === ']') continue;
    }
    out += ch;
  }
  return out;
}

function quoteBareJsonKeys(text = '') {
  const source = String(text || '');
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === '{' || ch === ',') {
      out += ch;
      let j = i + 1;
      let ws = '';
      while (/\s/.test(source[j] || '')) {
        ws += source[j];
        j += 1;
      }
      const match = source.slice(j).match(/^([A-Za-z_$][A-Za-z0-9_$-]*)\s*:/);
      if (match) {
        out += `${ws}"${match[1]}":`;
        i = j + match[0].length - 1;
      } else {
        out += ws;
        i = j - 1;
      }
      continue;
    }
    out += ch;
  }
  return out;
}

function balanceJsonDelimiters(text = '') {
  const source = String(text || '').trim();
  const stack = [];
  let inString = false;
  let escaped = false;
  for (const ch of source) {
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') stack.push('}');
    else if (ch === '[') stack.push(']');
    else if ((ch === '}' || ch === ']') && stack[stack.length - 1] === ch) stack.pop();
  }
  return `${source}${stack.reverse().join('')}`;
}

function jsonPayloadCandidates(raw = '') {
  const source = String(raw || '').trim().replace(/^\uFEFF/, '');
  const candidates = [];
  const push = value => {
    const clean = String(value || '').trim();
    if (clean && !candidates.includes(clean)) candidates.push(clean);
  };
  const fenced = source.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) push(fenced[1]);
  push(source);
  push(extractBalancedJsonSlice(source, '{', '}'));
  push(extractBalancedJsonSlice(source, '[', ']'));
  const start = source.indexOf('{');
  const end = source.lastIndexOf('}');
  if (start >= 0 && end > start) push(source.slice(start, end + 1));
  return candidates;
}

function parseJsonWithLocalRepair(candidate = '') {
  const base = String(candidate || '').trim()
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'");
  const variants = [];
  const push = value => {
    const clean = String(value || '').trim();
    if (clean && !variants.includes(clean)) variants.push(clean);
  };
  push(base);
  push(escapeRawJsonStringControls(base));
  for (const value of variants.slice()) {
    push(removeTrailingJsonCommas(value));
    push(quoteBareJsonKeys(removeTrailingJsonCommas(value)));
    push(balanceJsonDelimiters(removeTrailingJsonCommas(value)));
    push(balanceJsonDelimiters(quoteBareJsonKeys(removeTrailingJsonCommas(value))));
    push(escapeInvalidJsonStringBackslashes(value));
    push(removeTrailingJsonCommas(escapeInvalidJsonStringBackslashes(value)));
    push(balanceJsonDelimiters(removeTrailingJsonCommas(escapeInvalidJsonStringBackslashes(value))));
  }
  let lastError = null;
  for (const value of variants) {
    try {
      return JSON.parse(value);
    } catch (e) {
      lastError = e;
    }
  }
  throw lastError || new Error('invalid JSON');
}

function extractJsonPayload(text) {
  const raw = String(text || '').trim();
  if (!raw) throw new Error('empty worker response');
  let lastError = null;
  for (const candidate of jsonPayloadCandidates(raw)) {
    try {
      return parseJsonWithLocalRepair(candidate);
    } catch (e) {
      lastError = e;
    }
  }
  throw new Error(`worker response did not contain repairable JSON${lastError?.message ? `: ${lastError.message}` : ''}`);
}

function extractBalancedJsonObjects(text = '') {
  const source = String(text || '');
  const objects = [];
  let start = -1;
  let depth = 0;
  let inString = false;
  let quote = '';
  let escaped = false;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) {
        inString = false;
        quote = '';
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      inString = true;
      quote = ch;
      continue;
    }
    if (ch === '{') {
      if (depth === 0) start = i;
      depth += 1;
      continue;
    }
    if (ch === '}' && depth > 0) {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        objects.push(source.slice(start, i + 1));
        start = -1;
      }
    }
  }
  return objects;
}

function stripExternalCssReferences(css = '') {
  return String(css || '')
    .replace(/@import\s+(?:url\(\s*)?["']?https?:\/\/[^;]+;\s*/gi, '')
    .replace(/@import\s+url\(\s*["']?https?:\/\/[^)]+?\)\s*;?\s*/gi, '');
}

function stripExternalStylesheetLinks(html = '') {
  return String(html || '')
    .replace(/<link\b(?=[^>]*\brel\s*=\s*["']stylesheet["'])(?=[^>]*\bhref\s*=\s*["']https?:\/\/)[^>]*>\s*/gi, '')
    .replace(/<link\b(?=[^>]*\bhref\s*=\s*["']https?:\/\/)(?=[^>]*\brel\s*=\s*["']stylesheet["'])[^>]*>\s*/gi, '')
    .replace(/<style\b([^>]*)>([\s\S]*?)<\/style\s*>/gi, (_match, attrs, body) => {
      const cleanBody = stripExternalCssReferences(body);
      return cleanBody.trim() ? `<style${attrs || ''}>${cleanBody}</style>` : '';
    });
}

function stripRawToolMarkupForDesignPayload(text = '') {
  return String(text || '')
    .replace(/<\/?(?:tool_calls|tool_invoke|tool_call|function|parameter)(?:\b[^>]*)?>/gi, '')
    .replace(/<[\|｜]{2}DSML[\|｜]{2}(?:tool_calls|invoke|parameter)\b[^>]*>/gi, '')
    .replace(/<\/[\|｜]{2}DSML[\|｜]{2}(?:tool_calls|invoke|parameter)>/gi, '')
    .trim();
}

function extractHtmlFragmentFromRawWorkerText(text = '') {
  let source = stripRawToolMarkupForDesignPayload(text)
    .replace(/^```(?:html|xml|svg)?\s*/i, '')
    .replace(/\s*```\s*$/i, '')
    .trim();
  if (!source) return '';
  const bodyMatch = source.match(/<body\b[^>]*>([\s\S]*?)<\/body\s*>/i);
  if (bodyMatch) {
    const headStyles = Array.from(source.matchAll(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi), match => match[0]);
    source = [...headStyles, bodyMatch[1]].join('\n').trim();
  }
  const first = source.search(/<(?:style|section|main|article|aside|nav|div|svg|canvas)\b/i);
  if (first < 0) return '';
  source = source.slice(first).trim();
  const lastClosing = Math.max(
    source.toLowerCase().lastIndexOf('</section>'),
    source.toLowerCase().lastIndexOf('</main>'),
    source.toLowerCase().lastIndexOf('</article>'),
    source.toLowerCase().lastIndexOf('</aside>'),
    source.toLowerCase().lastIndexOf('</nav>'),
    source.toLowerCase().lastIndexOf('</div>'),
    source.toLowerCase().lastIndexOf('</svg>'),
    source.toLowerCase().lastIndexOf('</style>'),
  );
  if (lastClosing >= 0) {
    const close = source.slice(lastClosing).match(/^<\/([a-z0-9:-]+)>/i);
    if (close) source = source.slice(0, lastClosing + close[0].length);
  }
  if (!/<(?:section|main|article|aside|nav|div|svg|canvas)\b/i.test(source)) return '';
  return source.trim();
}

function fallbackSlotPayloadFromRawHtml(rawText = '', requestedSlot = {}, index = 0) {
  const html = extractHtmlFragmentFromRawWorkerText(rawText);
  if (!html || html.length < 80) return null;
  return {
    artboardId: requestedSlot.id || requestedSlot.slotId || defaultSlotLabel(index, {}),
    slotId: requestedSlot.id || requestedSlot.slotId || defaultSlotLabel(index, {}),
    title: String(requestedSlot.title || requestedSlot.direction || requestedSlot.id || defaultSlotLabel(index, {})).slice(0, 120),
    summary: 'Recovered from a raw HTML worker response.',
    html,
    css: '',
    js: '',
    sourceAssetIds: normalizeStringList(requestedSlot.requiredAssetIds || requestedSlot.sourceAssetIds),
    notes: 'Worker emitted HTML instead of JSON; Persona Design recovered it into the assigned artboard.',
  };
}

function sanitizeDraftSlotCode(html = '', css = '', js = '') {
  return {
    html: stripExternalStylesheetLinks(html).trim(),
    css: stripExternalCssReferences(css).trim(),
    js: String(js || '').trim(),
  };
}

function normalizeDraftSlotPayload(payload, requestedSlot = {}, index = 0) {
  const obj = plainObject(payload);
  const slotId = String(obj.artboardId || obj.artboard_id || obj.slotId || obj.slot_id || obj.id || requestedSlot.id || requestedSlot.slotId || defaultSlotLabel(index, {})).trim();
  const rawHtml = String(obj.html || obj.HTML || obj.markup || '').trim();
  const rawCss = String(obj.css || obj.CSS || '').trim();
  const rawJs = String(obj.js || obj.JS || '').trim();
  const sanitized = sanitizeDraftSlotCode(rawHtml, rawCss, rawJs);
  const html = sanitized.html;
  if (!slotId) throw new Error('slotId is required');
  validateArtifactContent({ html: html || '<section></section>' });
  if (!html) throw new Error(`worker ${slotId} returned empty html`);
  const sourceAssetIds = normalizeStringList(obj.sourceAssetIds || obj.source_asset_ids);
  const css = sanitized.css;
  const js = sanitized.js;
  return {
    id: slotId,
    slotId,
    title: String(obj.title || requestedSlot.title || requestedSlot.direction || slotId).trim().slice(0, 120),
    summary: String(obj.summary || obj.rationale || requestedSlot.summary || '').trim().slice(0, 500),
    html,
    css,
    js,
    aspectRatio: String(obj.aspectRatio || requestedSlot.aspectRatio || '').trim(),
    fit: normalizeSlotFit(obj.fit || requestedSlot.fit || 'contain'),
    sourceAssetIds,
    toolkitLibraries: Array.from(new Set([
      ...normalizeStringList(obj.toolkitLibraries || obj.toolkit_libraries || requestedSlot.toolkitLibraries),
      ...inferToolkitLibrariesFromCode({ html, css, js }),
    ])).filter(id => DESIGN_TOOLKIT_LIBRARIES[id]),
    notes: String(obj.notes || '').trim().slice(0, 500),
  };
}

function collectSlotPayloadCandidatesFromRaw(text = '') {
  const payloads = [];
  const seen = new Set();
  const pushSlot = slot => {
    const obj = plainObject(slot);
    const id = normalizeSlotId(obj.slotId || obj.slot_id || obj.id);
    const html = String(obj.html || obj.HTML || obj.markup || '').trim();
    if (!id || !html) return;
    const key = `${id}:${html.length}:${String(obj.title || '').slice(0, 32)}`;
    if (seen.has(key)) return;
    seen.add(key);
    payloads.push(obj);
  };
  for (const candidate of jsonPayloadCandidates(text)) {
    try {
      const parsed = parseJsonWithLocalRepair(candidate);
      const slots = Array.isArray(parsed?.slots) ? parsed.slots : (Array.isArray(parsed) ? parsed : [parsed]);
      slots.forEach(pushSlot);
    } catch {}
  }
  for (const objectText of extractBalancedJsonObjects(text)) {
    try {
      const parsed = parseJsonWithLocalRepair(objectText);
      const slots = Array.isArray(parsed?.slots) ? parsed.slots : [parsed];
      slots.forEach(pushSlot);
    } catch {}
  }
  return payloads;
}

function normalizeBatchSlotPayloadsDetailed(payload, requestedSlots = [], input = {}, opts = {}) {
  const rawSlots = Array.isArray(payload?.artboards) ? payload.artboards : (Array.isArray(payload?.slots) ? payload.slots : (Array.isArray(payload) ? payload : []));
  const byId = new Map();
  rawSlots.forEach((slot, index) => {
    const id = normalizeSlotId(slot?.artboardId || slot?.artboard_id || slot?.slotId || slot?.slot_id || slot?.id || requestedSlots[index]?.id);
    if (id && !byId.has(id)) byId.set(id, slot);
  });
  const slots = [];
  const failedSlots = [];
  requestedSlots.forEach((requestedSlot, index) => {
    const requestedId = normalizeSlotId(requestedSlot.id || requestedSlot.slotId || defaultSlotLabel(index, input));
    const payloadSlot = byId.get(requestedId) || rawSlots[index];
    if (!payloadSlot) {
      failedSlots.push({
        slotId: requestedId || defaultSlotLabel(index, input),
        title: requestedSlot.title || requestedSlot.direction || requestedId || defaultSlotLabel(index, input),
        error: opts.parseError
          ? `worker output was malformed and no complete payload for ${requestedId || index + 1} could be salvaged: ${opts.parseError}`
          : `batch worker omitted slot ${requestedId || index + 1}`,
      });
      return;
    }
    try {
      slots.push(normalizeDraftSlotPayload(payloadSlot, requestedSlot, index));
    } catch (e) {
      failedSlots.push({
        slotId: requestedId || normalizeSlotId(payloadSlot.slotId || payloadSlot.id) || defaultSlotLabel(index, input),
        title: requestedSlot.title || requestedSlot.direction || requestedId || defaultSlotLabel(index, input),
        error: e.message || String(e),
      });
    }
  });
  return {
    slots,
    failedSlots,
    salvagedSlotIds: normalizeStringList(opts.salvagedSlotIds),
  };
}

function draftSlotToolResult(slot = {}, input = {}, includeCode = false, sourceAssetIds = null) {
  const out = {
    id: slot.id,
    title: slot.title,
    summary: slot.summary,
    aspectRatio: slot.aspectRatio || input.slotAspectRatio || '',
    fit: slot.fit || 'contain',
    sourceAssetIds: normalizeStringList(sourceAssetIds || slot.sourceAssetIds),
    toolkitLibraries: normalizeStringList(slot.toolkitLibraries),
    htmlChars: String(slot.html || '').length,
    cssChars: String(slot.css || '').length,
    jsChars: String(slot.js || '').length,
  };
  if (slot.notes) out.notes = slot.notes;
  if (includeCode) {
    out.html = slot.html;
    if (slot.css) out.css = slot.css;
    if (slot.js) out.js = slot.js;
  } else {
    out.htmlPreview = truncateText(String(slot.html || '').replace(/\s+/g, ' ').trim(), 360);
  }
  return out;
}

async function mapWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(runners);
  return results;
}

function normalizeSlotWorkerBudget(input = {}) {
  const workerMaxToolCalls = boundedInt(input.workerMaxToolCalls, 0, 8);
  return {
    timeoutMs: boundedInt(input.workerTimeoutMs, 50, 900000) || 180000,
    maxIterations: boundedInt(input.workerMaxIterations, 2, 30) || 30,
    maxToolCalls: workerMaxToolCalls == null ? 3 : workerMaxToolCalls,
  };
}

/**
 * A batch worker writes every slot in one response, so its wall-clock limit
 * grows with the number of slots instead of being the single-slot limit.
 */
function batchWorkerTimeoutMs(perSlotMs, slotCount = 1) {
  const extra = Math.max(0, (Number(slotCount) || 1) - 1);
  return Math.min(900000, Math.round(perSlotMs * (1 + extra * 0.75)));
}

async function runSlotWorker(agent, opts, timeoutMs) {
  const ac = new AbortController();
  const timeoutError = new Error(`slot worker timed out after ${timeoutMs}ms`);
  let timeoutId = null;
  const timeout = new Promise((_, reject) => {
    timeoutId = setTimeout(() => {
      try { ac.abort(timeoutError); } catch { ac.abort(); }
      reject(timeoutError);
    }, timeoutMs);
  });
  const queueJob = {
    ...(opts.queueJob || {}),
    signal: ac.signal,
    shouldYield: () => ac.signal.aborted || !!opts.queueJob?.shouldYield?.(),
  };
  try {
    return await Promise.race([
      agent.processMessage({ ...opts, queueJob }),
      timeout,
    ]);
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

function normalizeBatchSlotPayloads(payload, requestedSlots = [], input = {}) {
  const rawSlots = Array.isArray(payload?.slots) ? payload.slots : [];
  if (!rawSlots.length) throw new Error('batch worker response did not contain slots[]');
  const byId = new Map();
  rawSlots.forEach((slot, index) => {
    const id = normalizeSlotId(slot?.slotId || slot?.id || requestedSlots[index]?.id);
    if (id) byId.set(id, slot);
  });
  return requestedSlots.map((requestedSlot, index) => {
    const requestedId = normalizeSlotId(requestedSlot.id || requestedSlot.slotId || defaultSlotLabel(index, input));
    const payloadSlot = byId.get(requestedId) || rawSlots[index];
    if (!payloadSlot) throw new Error(`batch worker omitted slot ${requestedId || index + 1}`);
    return normalizeDraftSlotPayload(payloadSlot, requestedSlot, index);
  });
}

async function runSlotBatchWorker(agent, api, slug, bundle, slots = [], input = {}, opts = {}) {
  const workerBudget = opts.workerBudget || normalizeSlotWorkerBudget(input);
  const emitStatus = opts.emitStatus || null;
  const runId = opts.runId || hash(`${slug}:${Date.now()}`, 10);
  const startedAt = Date.now();
  const workerTools = new Set(['graph_query', 'inspect_design_asset', 'inspect_design_toolkit', 'design_code_overview', 'search_design_symbols', 'get_design_code_snippet']);
  if (slots.some(slot => slot.allowImageGeneration) || input.allowImageGeneration) workerTools.add('generate_design_image');
  if (slots.some(slot => slot.allowTracing) || input.allowTracing) workerTools.add('trace_design_image');
  const slotIds = slots.map(slot => slot.id || slot.slotId).filter(Boolean);
  const executionMode = normalizeDraftExecutionMode(input.executionMode || input.resolvedExecutionMode || 'serial');
  emitStatus?.({
    type: 'design_slot_batch_worker_start',
    executionMode,
    slotIds,
    completed: 0,
    failed: 0,
    detail: executionMode === 'hybrid'
      ? `One state-family worker started for ${slots.length} dependent slot${slots.length === 1 ? '' : 's'}.`
      : `One serial worker started for ${slots.length} dependent slot${slots.length === 1 ? '' : 's'}.`,
  });
  for (const [index, slot] of slots.entries()) {
    emitStatus?.({
      type: 'design_slot_worker_start',
      slotId: slot.id,
      index: index + 1,
      title: slot.title || slot.direction || slot.id,
      executionMode,
      completed: 0,
      failed: 0,
      detail: `Slot ${slot.id} queued inside the ${executionMode} worker.`,
    });
  }
  const result = await runSlotWorker(agent, {
    content: slotBatchWorkerPrompt(api, slug, bundle, slots, {
      ...input,
      executionMode,
      workerMaxIterations: workerBudget.maxIterations,
      workerMaxToolCalls: workerBudget.maxToolCalls,
    }),
    messageContent: slotBatchWorkerRecallQuery(slug, bundle, slots, {
      ...input,
      executionMode,
    }),
    channelId: `design-worker:${slug}`,
    channelName: `design worker:${bundle.project.name}`,
    sessionKey: `design-worker:${slug}:${runId}:${executionMode}:batch`,
    userId: 'spore-design-worker',
    userName: 'Persona Design Worker',
    userRole: 'worker',
    trigger: 'dm',
    platform: 'web',
    isDm: true,
    promptMode: 'design_worker',
    allowedTools: [...workerTools],
    maxIterations: workerBudget.maxIterations,
    rawToolMarkupRepairLimit: 0,
    suppressLearning: true,
    onStatus: event => {
      if (!emitStatus) return;
      const type = event?.type || event?.status || 'status';
      if (![
        'heartbeat',
        'thinking',
        'thinking_start',
        'thinking_done',
        'tool_exec_start',
        'tool_exec_done',
        'api_retry',
        'tool_turn_limit_reached',
      ].includes(type)) return;
      emitStatus({
        ...publicStatusEvent(event),
        type: 'design_slot_worker_progress',
        executionMode,
        slotIds,
        completed: 0,
        failed: 0,
      });
    },
    memoryEnvelope: designMemoryEnvelope(api, bundle.project),
    designContext: {
      projectSlug: slug,
      projectName: bundle.project.name,
      designKbSlug: DESIGN_KB_SLUG,
      workerRole: 'slot-drafter',
      assignedSlotId: 'ALL',
      assignedSlotIds: slotIds,
      executionMode,
      workerMaxToolCalls: workerBudget.maxToolCalls,
    },
    modelRoutingOverride: opts.modelRoutingOverride || null,
  }, batchWorkerTimeoutMs(workerBudget.timeoutMs, slots.length));
  if (result?.skipped) throw new Error('batch worker session was skipped');
  const rawText = result?.text || '';
  let payload;
  let parseError = null;
  let salvaged = false;
  let salvagedSlotIds = [];
  try {
    payload = extractJsonPayload(rawText);
  } catch (e) {
    parseError = e;
    const rawHtmlSlot = slots.length === 1 ? fallbackSlotPayloadFromRawHtml(rawText, slots[0], 0) : null;
    const salvagedSlots = rawHtmlSlot
      ? [rawHtmlSlot]
      : collectSlotPayloadCandidatesFromRaw(rawText);
    if (!salvagedSlots.length) throw e;
    payload = { slots: salvagedSlots };
    salvaged = true;
    salvagedSlotIds = salvagedSlots.map(slot => slot.slotId || slot.id).filter(Boolean);
  }
  const normalized = normalizeBatchSlotPayloadsDetailed(Array.isArray(payload) ? { slots: payload } : payload, slots, input, {
    parseError: parseError?.message || '',
    salvagedSlotIds: salvaged ? salvagedSlotIds : [],
  });
  if (!normalized.slots.length && normalized.failedSlots.length) {
    const detail = normalized.failedSlots.map(slot => `${slot.slotId}: ${slot.error}`).join('; ');
    throw new Error(detail || parseError?.message || 'batch worker response did not contain usable slots');
  }
  return {
    ok: normalized.failedSlots.length === 0,
    slots: normalized.slots,
    failedSlots: normalized.failedSlots,
    salvagedSlotIds: normalized.salvagedSlotIds,
    usage: result?.usage || null,
    toolUsage: result?.toolUsage || null,
    durationMs: Date.now() - startedAt,
  };
}

function draftSlotInferenceText(input = {}) {
  return [
    input.request,
    input.sharedBrief,
    input.canvasTitle,
    input.title,
    input.summary,
    input.intent,
  ].filter(Boolean).join('\n');
}

function directSourceSlotId(input = {}) {
  return normalizeSlotId(
    input.sourceSlotId ||
    input.referenceSlotId ||
    input.styleSourceSlotId ||
    input.baseSlotId ||
    input.selectedSlotId ||
    '',
  );
}

function selectedSlotExpansionText(input = {}) {
  return [
    input.request,
    input.sharedBrief,
    input.canvasTitle,
    input.title,
    input.summary,
    input.intent,
    input.layoutMode,
    ...(Array.isArray(input.slots)
      ? input.slots.map(slot => [
        slot?.id,
        slot?.title,
        slot?.direction,
        slot?.instructions,
        slot?.summary,
      ].filter(Boolean).join(' '))
      : []),
  ].filter(Boolean).join('\n');
}

function sourceSlotIdForExpansion(input = {}, existingMetadata = null) {
  const direct = directSourceSlotId(input);
  if (direct) return direct;
  const existingSlots = Array.isArray(existingMetadata?.slots) ? existingMetadata.slots : [];
  const existingIds = new Set(existingSlots
    .map(slot => normalizeSlotId(slot.id || slot.label || slot.slotId))
    .filter(Boolean));
  const mentions = extractSlotIdMentions(selectedSlotExpansionText(input))
    .filter(id => !existingIds.size || existingIds.has(id));
  return mentions.length === 1 ? mentions[0] : '';
}

function requestLooksLikeSelectedSlotExpansion(input = {}, sourceSlotId = '') {
  if (!sourceSlotId) return false;
  const text = selectedSlotExpansionText(input).toLowerCase();
  if (!text.trim()) return false;
  if (textNegatesSelectedSlotExpansion(text)) return false;
  const explicitCount = Number(input.count);
  const explicitMultiCount = Number.isFinite(explicitCount) && explicitCount > 1;
  const layoutMode = String(input.layoutMode || input.metadata?.layoutMode || '').toLowerCase();
  const stateLayout = ['states', 'storyboard'].includes(layoutMode);
  const expansionVerb = /\b(?:expand|explore|show|make|create|generate|draft|give|try|develop|spin|branch)\b/.test(text);
  const expansionNoun = /\b(?:variation|variations|variant|variants|option|options|alternative|alternatives|direction|directions|concept|concepts|version|versions|state|states|screen|screens|step|steps|storyboard|slide|slides|flow)\b/.test(text);
  const multiWord = /\b(?:a\s+few|few|several|multiple|some|set of|range of)\b/.test(text);
  const moreLikeSelected = /\b(?:more|another|alternate|alternative|alternatives)\b/.test(text) &&
    /\b(?:like|from|based on|around|derived|off|on it|of it)\b/.test(text);
  return explicitMultiCount ||
    (stateLayout && (expansionNoun || expansionVerb || multiWord)) ||
    (expansionVerb && (expansionNoun || multiWord || moreLikeSelected));
}

function textNegatesSelectedSlotExpansion(text = '') {
  return /\b(?:do not|don't|dont|not|no|avoid|without)\s+(?:(?:expand|turn|make|create|split|branch|use|using|into)\s+)?[^.\n]{0,90}\b(?:states?|screens?|options?|variations?|variants?|alternatives?|directions?|storyboards?|flows?)\b/i
    .test(String(text || ''));
}

function countWordToNumber(value = '') {
  const words = {
    one: 1,
    two: 2,
    three: 3,
    four: 4,
    five: 5,
    six: 6,
    seven: 7,
    eight: 8,
    nine: 9,
    ten: 10,
  };
  const clean = String(value || '').toLowerCase();
  return words[clean] || boundedInt(clean, 1, 10) || null;
}

function inferredSelectedSlotExpansionCount(input = {}) {
  const explicit = boundedInt(input.count, 1, 10);
  if (explicit) return explicit;
  const text = selectedSlotExpansionText(input).toLowerCase();
  const counted = text.match(/\b(one|two|three|four|five|six|seven|eight|nine|ten|\d+)\s+(?:variations?|variants?|options?|alternatives?|directions?|concepts?|versions?|states?|screens?|steps?|slides?)\b/i);
  const countedNumber = counted ? countWordToNumber(counted[1]) : null;
  if (countedNumber) return countedNumber;
  if (/\b(?:couple|pair)\b/.test(text)) return 2;
  if (/\b(?:a\s+few|few)\b/.test(text)) return 4;
  if (/\b(?:several|multiple|some|set of|range of)\b/.test(text)) return 4;
  return 4;
}

function selectedSlotExpansionKind(input = {}) {
  const text = selectedSlotExpansionText(input).toLowerCase();
  const layoutMode = String(input.layoutMode || input.metadata?.layoutMode || '').toLowerCase();
  if (layoutMode === 'storyboard' || /\b(storyboard|slide|slides|deck|sequence|flow)\b/.test(text)) return 'state';
  if (layoutMode === 'states' || /\b(state|states|screen|screens|step|steps|mode|modes)\b/.test(text)) return 'state';
  return 'variation';
}

function selectedSlotExpansionSpecs(input = {}, existingMetadata = null) {
  const sourceSlotId = sourceSlotIdForExpansion(input, existingMetadata);
  if (!requestLooksLikeSelectedSlotExpansion(input, sourceSlotId)) return [];
  const existingSlots = Array.isArray(existingMetadata?.slots) ? existingMetadata.slots : [];
  const sourceSlot = existingSlots.find(slot => normalizeSlotId(slot.id || slot.label || slot.slotId) === sourceSlotId) || {};
  const count = inferredSelectedSlotExpansionCount(input);
  const kind = selectedSlotExpansionKind(input);
  const sourceTitle = String(sourceSlot.title || '').trim();
  const sourceLabel = sourceTitle ? `${sourceSlotId} (${sourceTitle})` : sourceSlotId;
  const request = truncateText(input.request || input.sharedBrief || 'the current follow-up request', 500);
  const labelInput = {
    ...input,
    slotPrefix: input.slotPrefix || 'S',
    layoutMode: input.layoutMode || 'states',
    metadata: {
      ...plainObject(input.metadata),
      slotPrefix: input.slotPrefix || input.metadata?.slotPrefix || 'S',
      layoutMode: input.layoutMode || input.metadata?.layoutMode || 'states',
    },
  };
  return Array.from({ length: count }, (_, index) => {
    const id = defaultSlotLabel(index, labelInput);
    const titleKind = kind === 'state' ? 'State' : 'Variation';
    return {
      id,
      title: `${titleKind} ${index + 1} from ${sourceSlotId}`,
      summary: `${id} derives from selected reference ${sourceLabel}.`,
      direction: [
        `Create ${kind} ${index + 1} as output slot ${id}, derived from selected reference slot ${sourceLabel}.`,
        `Treat ${sourceSlotId} as the source/reference only; do not overwrite ${sourceSlotId} or return ${sourceSlotId} as the slot id.`,
        'Preserve the selected visual DNA: shell, palette, typography, spacing, artboard treatment, density, and interaction tone.',
        kind === 'state'
          ? 'Vary only the state-specific content needed for this slot.'
          : 'Explore a distinct same-family variation without changing to a different product or visual system.',
        `Current request: ${request}`,
      ].join(' '),
      aspectRatio: sourceSlot.aspectRatio || input.slotAspectRatio || input.metadata?.slotAspectRatio,
      fit: sourceSlot.fit || input.slotFit || input.metadata?.slotFit,
    };
  });
}

function cleanInferredStateTitle(value = '') {
  return String(value || '')
    .replace(/\([^)]{0,120}\)/g, ' ')
    .replace(/\b(?:and|or)\b$/i, '')
    .replace(/^(?:a|an|the)\s+/i, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[,:;.\-]+$/g, '')
    .slice(0, 80);
}

function inferEnumeratedStateSpecs(input = {}) {
  const explicitCount = boundedInt(input.count, 1, 10);
  if (explicitCount) return [];
  const text = [
    input.request,
    input.sharedBrief,
    input.summary,
    input.intent,
  ].filter(Boolean).join('\n');
  if (!text.trim()) return [];
  const layoutMode = String(input.layoutMode || input.metadata?.layoutMode || '').toLowerCase();
  const stateLike = ['states', 'storyboard'].includes(layoutMode) ||
    /\b(?:states?|screens?|steps?|situations?|moments?|phases?|stages?)\b/i.test(text);
  if (!stateLike) return [];
  const match = text.match(/\b(?:including|include|includes|such as|situations?|states?|screens?|steps?|moments?)\s*:?\s+([^.\n;]{24,260})/i);
  if (!match) return [];
  const pieces = match[1]
    .replace(/\s+(?:while|but|with|using|use|in)\s+.*$/i, '')
    .split(/\s*,\s*|\s+\band\b\s+/i)
    .map(cleanInferredStateTitle)
    .filter(Boolean)
    .filter(item => !/^(?:set|group|range|series|reviewable|visual|design|surface)$/i.test(item));
  const unique = Array.from(new Set(pieces));
  if (unique.length < 2 || unique.length > 6) return [];
  const prefix = String(input.slotPrefix || input.metadata?.slotPrefix || 'S').trim() || 'S';
  const request = truncateText(input.request || input.sharedBrief || 'the current state design request', 700);
  return unique.map((title, index) => {
    const id = `${prefix}${index + 1}`;
    return {
      id,
      title: title.replace(/\b\w/g, ch => ch.toUpperCase()),
      summary: `${id} covers ${title}.`,
      direction: [
        `Create ${id} for this state/situation: ${title}.`,
        'Keep it as one sibling of the same cohesive product surface, not a separate visual direction.',
        `Current request: ${request}`,
      ].join(' '),
      aspectRatio: input.slotAspectRatio || input.artboardAspectRatio || input.metadata?.slotAspectRatio,
      fit: input.slotFit || input.artboardFit || input.metadata?.slotFit,
    };
  });
}

function directSelectedSlotRevisionSpec(input = {}, existingMetadata = null) {
  const sourceSlotId = sourceSlotIdForExpansion(input, existingMetadata);
  if (!sourceSlotId) return null;
  const text = selectedSlotExpansionText(input).toLowerCase();
  const explicitCount = boundedInt(input.count, 1, 10);
  if (explicitCount && explicitCount > 1) return null;
  if (input.createNewArtifact === true || input.newArtifact === true) return null;
  const hasRevisionTarget = input.reviseCurrent === true ||
    !!String(input.artifactId || input.targetArtifactId || input.currentArtifactId || '').trim();
  if (!hasRevisionTarget) return null;
  const layoutMode = String(input.layoutMode || input.metadata?.layoutMode || '').toLowerCase();
  if (['states', 'storyboard'].includes(layoutMode)) return null;
  const explicitExpansion = /\b(?:expand|explore|show|give|generate|draft|branch|spin)\b/.test(text) &&
    /\b(?:variations?|variants?|options?|alternatives?|directions?|concepts?|versions?|states?|screens?|steps?|slides?|storyboards?|flows?)\b/.test(text);
  const multiExpansionNoun = /\b(?:a\s+few|few|several|multiple|set of|range of|variations?|variants?|options?|alternatives?|directions?|concepts?|states?|screens?|steps?|slides?|storyboards?|flows?)\b/.test(text);
  const negatedExpansion = textNegatesSelectedSlotExpansion(text);
  if (!negatedExpansion && (explicitExpansion || multiExpansionNoun)) return null;
  const existingSlots = Array.isArray(existingMetadata?.slots) ? existingMetadata.slots : [];
  const sourceSlot = existingSlots.find(slot => normalizeSlotId(slot.id || slot.label || slot.slotId) === sourceSlotId) || {};
  return {
    id: sourceSlotId,
    title: sourceSlot.title || sourceSlotId,
    summary: sourceSlot.summary || '',
    direction: `Revise existing ${sourceSlotId} for the current request: ${truncateText(input.request || input.sharedBrief || 'selected design revision', 700)}`,
    aspectRatio: sourceSlot.aspectRatio || input.slotAspectRatio || input.metadata?.slotAspectRatio,
    fit: sourceSlot.fit || input.slotFit || input.metadata?.slotFit,
  };
}

function draftTargetSlotSpecsFromMetadata(input = {}, existingMetadata = null) {
  const existingSlots = Array.isArray(existingMetadata?.slots) ? existingMetadata.slots : [];
  if (!existingSlots.length) return [];
  const text = draftSlotInferenceText(input);
  const mentionedIds = extractSlotIdMentions(text);
  const repairSlotIds = repairSlotIdsFromInput(input);
  const existingById = new Map(existingSlots.map(slot => [
    normalizeSlotId(slot.id || slot.label || slot.slotId),
    slot,
  ]).filter(([id]) => id));
  const selectedIds = repairSlotIds.length ? repairSlotIds : mentionedIds;
  const selected = selectedIds.length
    ? selectedIds.map(id => existingById.get(normalizeSlotId(id))).filter(Boolean)
    : [];
  const t = text.toLowerCase();
  const allSlotsIntent = /\b(all|each|every|whole|entire|across)\b/.test(t) ||
    /\b(?:all\s+)?(?:states|screens|steps|slides|slots)\b/.test(t) ||
    /\b(?:two|three|four|five|six|seven|eight|nine|ten|\d+)\s+(?:states|screens|steps|slides|slots)\b/.test(t);
  const revisionIntent = requestLooksLikeRevision(text) ||
    input.replaceSlots === true ||
    input.appendSlots === true ||
    !!String(input.artifactId || input.targetArtifactId || input.currentArtifactId || '').trim();
  if (!selected.length && revisionIntent && draftInputLooksLikeVerificationRepair(input)) return [];
  const shouldUseAll = !selected.length && revisionIntent && (allSlotsIntent || existingSlots.length > 1);
  const source = selected.length ? selected : (shouldUseAll ? existingSlots : []);
  return source.map((slot, index) => {
    const id = String(slot.id || slot.label || slot.slotId || defaultSlotLabel(index, input)).trim();
    return {
      id,
      title: slot.title || id,
      summary: slot.summary || '',
      direction: `Revise existing ${id} for the current request: ${truncateText(text || input.sharedBrief || input.request || 'current selected design', 700)}`,
      aspectRatio: slot.aspectRatio || input.slotAspectRatio || input.metadata?.slotAspectRatio,
      fit: slot.fit || input.slotFit || input.metadata?.slotFit,
    };
  });
}

function normalizeSlotWorkerSpecs(input = {}, existingMetadata = null) {
  if (looksLikeSummarizedDraftSlotsInput(input)) {
    throw new Error('draft_design_slots received summarized/truncated tool input instead of explicit slot specs. Call draft_design_slots again with a concrete slots array, count, request, canvasTitle, and layoutMode; do not pass only _summary.');
  }
  const rawSlots = Array.isArray(input.slots) ? input.slots : (Array.isArray(input.repairSlots) ? input.repairSlots : []);
  const directRevisionSlot = rawSlots.length ? null : directSelectedSlotRevisionSpec(input, existingMetadata);
  const expansionSlots = rawSlots.length || directRevisionSlot ? [] : selectedSlotExpansionSpecs(input, existingMetadata);
  const enumeratedStateSlots = rawSlots.length || directRevisionSlot || expansionSlots.length ? [] : inferEnumeratedStateSpecs(input);
  const inferredSlots = rawSlots.length || directRevisionSlot || expansionSlots.length || enumeratedStateSlots.length ? [] : draftTargetSlotSpecsFromMetadata(input, existingMetadata);
  const count = boundedInt(input.count, 1, 10) || rawSlots.length || 1;
  let slots = rawSlots.slice(0, 10);
  if (!slots.length && directRevisionSlot) slots = [directRevisionSlot];
  if (!slots.length) slots = expansionSlots.slice(0, 10);
  if (!slots.length) slots = enumeratedStateSlots.slice(0, 10);
  if (!slots.length) slots = inferredSlots.slice(0, 10);
  const hasExistingBoardItems = existingMetadata?.slotCanvas ||
    (Array.isArray(existingMetadata?.slots) && existingMetadata.slots.length) ||
    (Array.isArray(existingMetadata?.artboards) && existingMetadata.artboards.length);
  if (!slots.length && hasExistingBoardItems && draftInputLooksLikeVerificationRepair(input)) {
    throw new Error('draft_design_board will not infer all artboards for a verification/render repair. Pass explicit artboards or repairArtboards for only the affected artboard ids returned by verify_design_board, or use patch_design_board for a targeted code patch.');
  }
  if (!slots.length) {
    slots = Array.from({ length: count }, (_, index) => ({
      id: defaultSlotLabel(index, input),
      direction: `Create distinct option ${index + 1} for: ${input.request || input.sharedBrief || 'the current design request'}`,
    }));
  }
  return slots.slice(0, 10).map((slot, index) => ({
    ...plainObject(slot),
    id: String(slot.id || slot.slotId || defaultSlotLabel(index, input)).trim(),
    index,
  }));
}

function looksLikeSummarizedDraftSlotsInput(input = {}) {
  const obj = plainObject(input);
  if (!Object.prototype.hasOwnProperty.call(obj, '_summary')) return false;
  return !Array.isArray(obj.slots) &&
    !boundedInt(obj.count, 1, 10) &&
    !String(obj.request || '').trim() &&
    !String(obj.sharedBrief || '').trim() &&
    !String(obj.canvasTitle || obj.title || '').trim() &&
    !String(obj.layoutMode || '').trim();
}

function slotHtmlWithInlineCode(slot = {}) {
  const css = String(slot.css || '').trim();
  const js = String(slot.js || '').trim();
  const html = String(slot.html || '').trim();
  return [
    css ? `<style data-spore-slot-css="${escapeHtml(slot.id || slot.slotId || 'slot')}">${css.replace(/<\/style/gi, '<\\/style')}</style>` : '',
    html,
    js ? `<script data-spore-slot-js="${escapeHtml(slot.id || slot.slotId || 'slot')}">${js.replace(/<\/script/gi, '<\\/script')}</script>` : '',
  ].filter(Boolean).join('\n');
}

function liveDraftCanvasTitle(bundle, input = {}) {
  return String(input.canvasTitle || input.title || `${bundle?.project?.name || 'Design'} draft board`).trim().slice(0, 160) || 'Design draft board';
}

function liveDraftSlotPlaceholder(slot = {}, index = 0, input = {}) {
  const id = String(slot.id || slot.slotId || defaultSlotLabel(index, input)).trim();
  const direction = String(slot.direction || slot.title || slot.summary || `Option ${index + 1}`).trim();
  const executionMode = normalizeDraftExecutionMode(input.resolvedExecutionMode || input.executionMode);
  const summary = executionMode === 'serial'
    ? 'Drafting as part of one dependent sequence. This slot will fill when the sequence worker returns.'
    : executionMode === 'hybrid'
      ? 'Drafting as part of one shared design family. This slot will fill when the family worker returns.'
      : 'Drafting in parallel. This slot will fill as soon as its worker returns.';
  return {
    id,
    label: id,
    title: String(slot.title || direction || id).slice(0, 120),
    summary,
    aspectRatio: normalizeSlotAspect(slot.aspectRatio || input.slotAspectRatio || input.metadata?.slotAspectRatio),
    fit: normalizeSlotFit(slot.fit || input.slotFit || input.metadata?.slotFit),
    html: `<div class="spore-slot-empty" data-live-draft="pending"><strong>${escapeHtml(id)} drafting...</strong><br><span>${escapeHtml(truncateText(direction, 180))}</span></div>`,
  };
}

function liveDraftFailedSlot(slot = {}, index = 0, input = {}, error = '') {
  const base = liveDraftSlotPlaceholder(slot, index, input);
  const message = truncateText(error || 'Worker failed before returning a slot.', 220);
  return {
    ...base,
    title: `${base.label} failed`,
    summary: message,
    html: `<div class="spore-slot-empty" data-live-draft="failed" style="border-color:rgba(190,62,44,.45);color:#be3e2c;background:transparent"><strong>${escapeHtml(base.label)} failed</strong><br><span>${escapeHtml(message)}</span></div>`,
  };
}

function liveDraftInitialSlots(api, slug, targetArtifactId = '', slots = [], input = {}) {
  const placeholders = slots.map((slot, index) => liveDraftSlotPlaceholder(slot, index, input));
  if (!targetArtifactId) return placeholders;
  const metadata = latestArtifactMetadata(api, slug, targetArtifactId);
  const existingSlots = Array.isArray(metadata?.slots) ? metadata.slots : [];
  if (!existingSlots.length) return placeholders;
  const existingById = new Map(existingSlots.map(slot => [
    normalizeSlotId(slot.id || slot.label || slot.slotId),
    slot,
  ]).filter(([id]) => id));
  return placeholders.map(placeholder => {
    const existing = existingById.get(normalizeSlotId(placeholder.id || placeholder.label));
    if (!existing || slotLooksLikePlaceholder(existing)) return placeholder;
    return {
      ...existing,
      id: placeholder.id,
      label: placeholder.label,
      title: existing.title || placeholder.title,
      summary: existing.summary || placeholder.summary,
      aspectRatio: placeholder.aspectRatio || existing.aspectRatio,
      fit: placeholder.fit || existing.fit,
      html: existing.html,
    };
  });
}

function liveDraftBaseInput(bundle, slots = [], input = {}, runId = '') {
  const title = liveDraftCanvasTitle(bundle, input);
  const layoutMode = String(input.layoutMode || 'options').toLowerCase();
  const stateLike = ['states', 'storyboard'].includes(layoutMode);
  const stateCount = stateLike ? (slots.length || undefined) : undefined;
  const variantCount = stateLike ? undefined : (slots.length || undefined);
  return {
    title,
    canvasTitle: title,
    summary: String(input.request || input.sharedBrief || bundle?.project?.brief || 'Live draft board.').trim().slice(0, 500),
    canvasSummary: String(input.sharedBrief || input.request || '').trim().slice(0, 500),
    artifactType: input.artifactType || 'board',
    layoutMode,
    slotAspectRatio: input.slotAspectRatio,
    stateCount,
    variantCount,
    metadata: {
      ...plainObject(input.metadata),
      stateCount,
      variantCount,
      liveDraft: true,
      draftEphemeral: true,
      draftRunId: runId,
      draftStatus: 'running',
      updatedSlotId: undefined,
      continuityReference: input.continuityReference || input.metadata?.continuityReference || undefined,
    },
  };
}

function liveArtifactStatus(saved = {}) {
  return {
    artifactId: saved?.artifact?.id || null,
    versionId: saved?.version?.id || null,
    previewUrl: saved?.previewUrl || null,
    title: saved?.artifact?.title || '',
  };
}

function liveDraftSlotCompletionCounts(slots = [], fallback = {}) {
  const list = Array.isArray(slots) ? slots : [];
  if (!list.length) {
    return {
      completed: Number(fallback.completed || 0),
      failed: Number(fallback.failed || 0),
      pending: Number(fallback.pending || 0),
    };
  }
  let failed = 0;
  let pending = 0;
  let empty = 0;
  for (const slot of list) {
    const html = String(slot?.html || '');
    const title = String(slot?.title || '');
    const summary = String(slot?.summary || '');
    if (/data-live-draft=["']failed["']/i.test(html) || /^\s*[A-Z]{1,3}\d{1,2}\s+failed\b/i.test(title)) {
      failed += 1;
      continue;
    }
    if (/data-live-draft=["']pending["']/i.test(html) || /drafting as part of|drafting in parallel|this slot will fill/i.test(summary)) {
      pending += 1;
      continue;
    }
    if (!html.trim()) empty += 1;
  }
  failed = Math.max(failed, Number(fallback.failed || 0));
  pending = Math.max(pending, Number(fallback.pending || 0));
  const incomplete = failed + pending + empty;
  return {
    completed: Math.max(0, list.length - Math.min(list.length, incomplete)),
    failed,
    pending,
  };
}

function effectiveLiveDraftStatus(requested = 'complete', counts = {}) {
  const status = String(requested || '').toLowerCase();
  const completed = Math.max(0, Number(counts.completed || 0));
  const failed = Math.max(0, Number(counts.failed || 0));
  const pending = Math.max(0, Number(counts.pending || 0));
  if (status === 'interrupted') return 'interrupted';
  if (status === 'failed' && failed > 0) return 'failed';
  if (failed > 0) return completed > 0 || pending > 0 ? 'partial' : 'failed';
  if (pending > 0) return 'running';
  if (status === 'failed') return 'failed';
  if (status === 'partial') return completed > 0 ? 'partial' : 'failed';
  return 'complete';
}

function finalizeLiveDraftArtifactStatus(api, slug, artifactId, status = 'complete', details = {}) {
  if (!artifactId) return null;
  const now = nowIso();
  let finalMetadata = null;
  let finalVersionMetadata = null;
  withDesignDb(api, slug, (db) => {
    const artifactRow = db.prepare('SELECT metadata_json FROM design_artifacts WHERE id = ?').get(artifactId);
    if (!artifactRow) return;
    const metadata = parseJson(artifactRow.metadata_json, {});
    const artifactDraftItems = Array.isArray(metadata.artboards)
      ? metadata.artboards.map(artboard => ({ ...artboard, html: (artboard.objects || []).map(object => object.html || object.svg || '').join('\n') }))
      : metadata.slots;
    const artifactCounts = liveDraftSlotCompletionCounts(artifactDraftItems, details);
    const artifactStatus = effectiveLiveDraftStatus(status, artifactCounts);
    finalMetadata = {
      ...metadata,
      liveDraft: true,
      draftEphemeral: false,
      draftStatus: artifactStatus,
      draftCompletedAt: now,
      completedSlotCount: artifactCounts.completed,
      failedSlotCount: artifactCounts.failed,
      completedArtboardCount: artifactCounts.completed,
      failedArtboardCount: artifactCounts.failed,
    };
    db.prepare('UPDATE design_artifacts SET metadata_json = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(finalMetadata), now, artifactId);

    const versionRow = db.prepare('SELECT id, metadata_json FROM design_artifact_versions WHERE artifact_id = ? ORDER BY created_at DESC LIMIT 1').get(artifactId);
    if (versionRow) {
      const versionMetadata = parseJson(versionRow.metadata_json, {});
      const versionDraftItems = Array.isArray(versionMetadata.artboards)
        ? versionMetadata.artboards.map(artboard => ({ ...artboard, html: (artboard.objects || []).map(object => object.html || object.svg || '').join('\n') }))
        : versionMetadata.slots;
      const versionCounts = liveDraftSlotCompletionCounts(versionDraftItems, artifactCounts);
      const versionStatus = effectiveLiveDraftStatus(status, versionCounts);
      finalVersionMetadata = {
        ...versionMetadata,
        liveDraft: true,
        draftEphemeral: false,
        draftStatus: versionStatus,
        draftCompletedAt: now,
        completedSlotCount: versionCounts.completed,
        failedSlotCount: versionCounts.failed,
        completedArtboardCount: versionCounts.completed,
        failedArtboardCount: versionCounts.failed,
      };
      db.prepare('UPDATE design_artifact_versions SET metadata_json = ? WHERE id = ?')
        .run(JSON.stringify(finalVersionMetadata), versionRow.id);
    }
  }, { allowMissing: true });
  return finalMetadata ? { metadata: finalMetadata, versionMetadata: finalVersionMetadata } : null;
}

function liveDraftItemsFromMetadata(metadata = {}) {
  if (Array.isArray(metadata.artboards)) {
    return metadata.artboards.map(artboard => ({
      ...artboard,
      html: (artboard.objects || []).map(object => [object.html, object.svg, object.text].filter(Boolean).join('\n')).join('\n'),
    }));
  }
  if (Array.isArray(metadata.slots)) return metadata.slots;
  return [];
}

function reconcileLiveDraftArtifactStatuses(api, slug) {
  try {
    const now = nowIso();
    withDesignDb(api, slug, (db) => {
      const rows = db.prepare('SELECT id, metadata_json FROM design_artifacts ORDER BY created_at ASC').all();
      for (const row of rows) {
        const metadata = parseJson(row.metadata_json, {});
        if (!metadata.liveDraft && !metadata.draftStatus) continue;
        const versionRow = db.prepare('SELECT id, metadata_json FROM design_artifact_versions WHERE artifact_id = ? ORDER BY created_at DESC LIMIT 1').get(row.id);
        const versionMetadata = parseJson(versionRow?.metadata_json, {});
        const versionCounts = liveDraftSlotCompletionCounts(liveDraftItemsFromMetadata(versionMetadata), {});
        const artifactCounts = liveDraftSlotCompletionCounts(liveDraftItemsFromMetadata(metadata), versionCounts);
        const artifactStatus = effectiveLiveDraftStatus(metadata.draftStatus || versionMetadata.draftStatus || 'complete', artifactCounts);
        const nextMetadata = {
          ...metadata,
          draftStatus: artifactStatus,
          completedSlotCount: artifactCounts.completed,
          failedSlotCount: artifactCounts.failed,
          completedArtboardCount: artifactCounts.completed,
          failedArtboardCount: artifactCounts.failed,
        };
        const metadataChanged =
          nextMetadata.draftStatus !== metadata.draftStatus ||
          Number(metadata.completedArtboardCount || metadata.completedSlotCount || 0) !== artifactCounts.completed ||
          Number(metadata.failedArtboardCount || metadata.failedSlotCount || 0) !== artifactCounts.failed;
        if (metadataChanged) {
          db.prepare('UPDATE design_artifacts SET metadata_json = ?, updated_at = ? WHERE id = ?')
            .run(JSON.stringify(nextMetadata), now, row.id);
        }
        if (versionRow && (versionMetadata.liveDraft || versionMetadata.draftStatus)) {
          const versionStatus = effectiveLiveDraftStatus(versionMetadata.draftStatus || artifactStatus, versionCounts);
          const nextVersionMetadata = {
            ...versionMetadata,
            draftStatus: versionStatus,
            completedSlotCount: versionCounts.completed,
            failedSlotCount: versionCounts.failed,
            completedArtboardCount: versionCounts.completed,
            failedArtboardCount: versionCounts.failed,
          };
          const versionChanged =
            nextVersionMetadata.draftStatus !== versionMetadata.draftStatus ||
            Number(versionMetadata.completedArtboardCount || versionMetadata.completedSlotCount || 0) !== versionCounts.completed ||
            Number(versionMetadata.failedArtboardCount || versionMetadata.failedSlotCount || 0) !== versionCounts.failed;
          if (versionChanged) {
            db.prepare('UPDATE design_artifact_versions SET metadata_json = ? WHERE id = ?')
              .run(JSON.stringify(nextVersionMetadata), versionRow.id);
          }
        }
      }
    }, { allowMissing: true });
  } catch {
    // Best-effort compatibility repair; never block project reads.
  }
}

function latestArtifactMetadata(api, slug, artifactId) {
  if (!artifactId) return {};
  return withDesignDb(api, slug, (db) => {
    const row = db.prepare('SELECT metadata_json FROM design_artifacts WHERE id = ?').get(artifactId);
    return parseJson(row?.metadata_json, {});
  }, { allowMissing: true }) || {};
}

function normalizeSlotId(id = '') {
  return String(id || '').trim().toUpperCase();
}

function extractSlotIdMentions(text = '') {
  const out = [];
  const seen = new Set();
  for (const match of String(text || '').matchAll(/\b(?:option|slot|state|step|screen)?\s*([A-Z]{1,3}\d{1,2})\b/gi)) {
    const id = normalizeSlotId(match[1]);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function draftContinuityRequestText(input = {}) {
  return [
    input.sourceSlotId,
    input.referenceSlotId,
    input.styleSourceSlotId,
    input.baseSlotId,
    input.selectedSlotId,
    input.request,
    input.sharedBrief,
    input.canvasTitle,
    input.title,
    input.intent,
    ...(Array.isArray(input.slots)
      ? input.slots.map(slot => [
        slot?.title,
        slot?.direction,
        slot?.instructions,
        slot?.summary,
      ].filter(Boolean).join(' '))
      : []),
  ].filter(Boolean).join('\n');
}

function directContinuityRequestText(input = {}) {
  return [
    input.sourceSlotId,
    input.referenceSlotId,
    input.styleSourceSlotId,
    input.baseSlotId,
    input.selectedSlotId,
    input.request,
    input.sharedBrief,
    input.intent,
    input.userInstruction,
  ].filter(Boolean).join('\n');
}

function requestLooksLikeFreshExploration(text = '') {
  const t = String(text || '').toLowerCase();
  if (!t.trim()) return false;
  const asksFresh = /\b(?:new|fresh|different|distinct|divergent|separate|alternative|radical|experimental|wild|bold|more)\b/.test(t);
  const asksOptions = /\b(?:options?|directions?|concepts?|variants?|variations?|explorations?|routes?|territories?|style\s*tiles?|mood\s*boards?)\b/.test(t);
  const anchoredToExisting = /\b(?:same|selected|chosen|current|existing|this\s+(?:option|slot|state|screen|design|board)|that\s+(?:option|slot|state|screen|design|board)|based\s+on|build\s+on|from\s+(?:option|slot|state|screen)|derived\s+from|keep|preserve|consistent|coherent|cohesive|family)\b/.test(t) ||
    /\b(?:option|slot|state|screen|artboard)\s+[a-z]\d+\b/i.test(t) ||
    /\b[a-z]\d+\b/i.test(t);
  return asksFresh && asksOptions && !anchoredToExisting;
}

function inferDraftLayoutMode(input = {}, slots = []) {
  const explicit = String(input.layoutMode || input.metadata?.layoutMode || '').trim().toLowerCase();
  const slotIds = slots.map(slot => normalizeSlotId(slot.id || slot.slotId || slot.label)).filter(Boolean);
  const allStateSlots = slotIds.length > 0 && slotIds.every(id => /^S\d+$/i.test(id));
  const allOptionSlots = slotIds.length > 0 && slotIds.every(id => /^A\d+$/i.test(id));
  const text = [
    input.request,
    input.sharedBrief,
    input.canvasTitle,
    input.title,
    input.summary,
    input.intent,
    ...(Array.isArray(input.slots)
      ? input.slots.map(slot => [
        slot?.id,
        slot?.title,
        slot?.direction,
        slot?.instructions,
        slot?.summary,
      ].filter(Boolean).join(' '))
      : []),
  ].filter(Boolean).join('\n').toLowerCase();
  const negatedExpansion = textNegatesSelectedSlotExpansion(text);
  const storyboardWords = !negatedExpansion && /\b(storyboard|slide|slides|deck|presentation|step-by-step|sequence|flow)\b/.test(text);
  const stateWords = !negatedExpansion && /\b(state|states|screen|screens|mode|modes|welcome|empty|loading|error|success|active|upload|review|handoff|export|onboarding)\b/.test(text);
  const comparativeWords = !negatedExpansion && /\b(option|options|variant|variants|direction|directions|concept|concepts|compare|comparison|pricing|price|tier|tiers|plan|plans|estimator|capability|matrix|decision path|model comparison|commercial decision)\b/.test(text);
  const inferred = storyboardWords ? 'storyboard' : ((allStateSlots || stateWords) ? 'states' : (allOptionSlots ? 'options' : 'options'));
  if (!explicit) return inferred;
  if (explicit === 'single' && (slots.length > 1 || comparativeWords || inferred !== 'options')) return inferred;
  if (explicit === 'options' && inferred !== 'options' && allStateSlots) return inferred;
  return DESIGN_LAYOUT_MODES.has(explicit) ? explicit : inferred;
}

function normalizeDraftDesignSlotsInput(input = {}, slots = []) {
  const layoutMode = inferDraftLayoutMode(input, slots);
  return {
    ...input,
    layoutMode,
    metadata: {
      ...plainObject(input.metadata),
      layoutMode,
    },
  };
}

function normalizeDraftExecutionMode(mode = '') {
  const normalized = String(mode || '').trim().toLowerCase();
  return DESIGN_SLOT_EXECUTION_MODES.has(normalized) ? normalized : 'auto';
}

function draftExecutionRequestText(input = {}, slots = []) {
  return [
    input.executionMode,
    input.request,
    input.sharedBrief,
    input.canvasTitle,
    input.title,
    input.summary,
    input.intent,
    input.sourceSlotId,
    input.referenceSlotId,
    input.styleSourceSlotId,
    ...(Array.isArray(slots) ? slots.map(slot => [
      slot?.id,
      slot?.title,
      slot?.direction,
      slot?.instructions,
      slot?.summary,
      Array.isArray(slot?.dependsOn) ? slot.dependsOn.join(' ') : slot?.dependsOn,
      slot?.previousSlotId,
      slot?.nextSlotId,
    ].filter(Boolean).join(' ')) : []),
  ].filter(Boolean).join('\n').toLowerCase();
}

function slotSetLooksDependent(slots = []) {
  return slots.some(slot => {
    const obj = plainObject(slot);
    return !!(
      obj.dependsOn ||
      obj.previousSlotId ||
      obj.nextSlotId ||
      obj.sequence ||
      obj.step ||
      obj.order ||
      obj.transitionFrom ||
      obj.transitionTo
    );
  });
}

function textLooksLikeConcreteDesignSurface(text = '') {
  const t = String(text || '').toLowerCase();
  return /\b(?:web\s*site|website|site|landing\s+page|home\s*page|homepage|page|pages|web\s+app|app|application|dashboard|screen|screens|flow|journey|storyboard|deck|slides?|presentation|name\s*tags?|nametags?|badges?|conference\s+(?:tags?|badges?)|poster|flyer|brochure|one[-\s]?pager|email|newsletter|social\s+posts?|ads?|advertisements?|banners?|hero|pricing|checkout|onboarding|signup|sign\s+up|login|sign\s+in|profile|settings|kiosk|booth|signage|packaging|labels?|cards?)\b/.test(t);
}

function textLooksLikeAbstractParallelExploration(text = '') {
  const t = String(text || '').toLowerCase();
  if (textLooksLikeLogoMotionExploration(t)) return true;
  if (/\b(?:radical|experimental|wild|bold|fresh|alternative|divergent|different|distinct)\b[\s\S]{0,80}\b(?:options?|directions?|concepts?|variants?|variations?|explorations?|routes?|territories?|style\s*tiles?|mood\s*boards?)\b/.test(t)) return true;
  if (/\b(?:options?|directions?|concepts?|variants?|variations?|explorations?|routes?|territories?|style\s*tiles?|mood\s*boards?)\b[\s\S]{0,80}\b(?:radical|experimental|wild|bold|fresh|alternative|divergent|different|distinct)\b/.test(t)) return true;
  if (/\b(?:independent|divergent|separate|different|distinct|unrelated)\s+(?:(?:visual|interface|brand|design|creative|stylistic|conceptual|compact)\s+){0,3}(?:directions?|routes?|concepts?|options?|explorations?|styles?)\b/.test(t)) return true;
  if (/\b(?:explore|compare|contrast)\s+(?:independent|divergent|separate|different|distinct)\b/.test(t)) return true;
  return /\b(?:visual\s+directions?|style\s+directions?|mood\s*boards?|mood\s*tiles?|style\s*tiles?|brand\s+(?:directions?|routes?|territories?)|logo\s+(?:options?|variants?|variations?|explorations?|directions?)|logos?|icon\s+(?:sets?|options?|variants?|explorations?)|glyph\s+(?:sets?|options?|variants?)|mark\s+(?:options?|variants?|explorations?))\b/.test(t);
}

function inferDraftExecutionMode(input = {}, slots = [], continuityReference = null) {
  const explicit = normalizeDraftExecutionMode(input.executionMode || input.mode || input.workerMode || input.orchestrationMode);
  if (slots.length <= 1) return explicit === 'auto' ? 'parallel' : explicit;

  const layoutMode = String(input.layoutMode || input.metadata?.layoutMode || '').toLowerCase();
  const text = draftExecutionRequestText(input, slots);
  const slotIds = slots.map(slot => normalizeSlotId(slot.id || slot.slotId || slot.label)).filter(Boolean);
  const allStateSlots = slotIds.length > 0 && slotIds.every(id => /^S\d+$/i.test(id));
  const allOptionSlots = slotIds.length > 0 && slotIds.every(id => /^A\d+$/i.test(id));
  const dependentSlots = slotSetLooksDependent(slots);
  const progressive = dependentSlots ||
    /\b(flow|flows|journey|sequence|sequential|progression|funnel|wizard|step|steps|screen flow|storyboard|story board|deck|presentation|walkthrough|walk-through)\b/.test(text) ||
    /\b(login|log in|sign in|signin|signup|sign up|registration|register|onboarding|checkout|password reset|forgot password|recovery|2fa|mfa|verification|upload review|handoff|export flow|empty state|loading state|error state|success state)\b/.test(text);
  const continuity = !!continuityReference?.slotId ||
    !!String(input.sourceSlotId || input.referenceSlotId || input.styleSourceSlotId || input.baseSlotId || input.selectedSlotId || '').trim() ||
    /\b(same|selected|chosen|keep|preserve|consistent|coherent|cohesive|family|system|shell|scaffold|visual language)\b/.test(text);
  const exploratory = /\b(option|options|variation|variations|variant|variants|direction|directions|explore|exploration|alternatives|concepts|logo|logos|icon|icons|marks|tiles|moodboard|mood board)\b/.test(text);
  const abstractExploration = textLooksLikeAbstractParallelExploration(text);
  const concreteSurface = textLooksLikeConcreteDesignSurface(text);
  const selectedStateFamily = continuity && (allStateSlots || ['states', 'storyboard'].includes(layoutMode));
  const optionBoard = layoutMode === 'options' || allOptionSlots;
  const technicalRepair = draftInputLooksLikeVerificationRepair(input);
  const independentRepairBoard = technicalRepair && optionBoard && allOptionSlots && !dependentSlots && !selectedStateFamily;
  const cohesiveOptionBoard = optionBoard && !abstractExploration && (concreteSurface || continuity || exploratory);
  const independentOptionBoard = (layoutMode === 'options' || allOptionSlots) &&
    exploratory &&
    abstractExploration &&
    !dependentSlots &&
    !selectedStateFamily &&
    !cohesiveOptionBoard;

  if (explicit === 'parallel' && selectedStateFamily) return 'hybrid';
  if (explicit === 'parallel' && independentRepairBoard) return 'parallel';
  if (explicit === 'parallel' && (progressive || cohesiveOptionBoard || (concreteSurface && !abstractExploration))) return 'serial';
  if (independentOptionBoard) return 'parallel';
  if (explicit !== 'auto') return explicit;
  if (progressive) return 'serial';
  if (selectedStateFamily) return 'hybrid';
  if (layoutMode === 'storyboard') return 'serial';
  if (layoutMode === 'states' && !exploratory) return continuity ? 'hybrid' : 'serial';
  if (cohesiveOptionBoard) return 'serial';
  if ((layoutMode === 'options' || allOptionSlots || exploratory) && abstractExploration) return 'parallel';
  return 'serial';
}

function slotLooksLikePlaceholder(slot = {}) {
  return /data-live-draft=["'](?:pending|failed)["']|drafting in parallel|worker response did not contain|failed/i.test([
    slot.title,
    slot.summary,
    slot.html,
  ].filter(Boolean).join(' '));
}

function tokenizeForContinuity(text = '') {
  const stop = new Set([
    'the', 'and', 'for', 'with', 'into', 'that', 'this', 'from', 'slot', 'state', 'states', 'option',
    'design', 'interface', 'show', 'make', 'create', 'current', 'selected', 'expand', 'expanded',
  ]);
  return new Set(String(text || '').toLowerCase()
    .replace(/#[0-9a-f]{3,8}\b/g, ' ')
    .match(/[a-z0-9][a-z0-9-]{2,}/g)
    ?.filter(token => !stop.has(token)) || []);
}

function continuitySlotScore(slot = {}, requestText = '', explicitIds = []) {
  const id = normalizeSlotId(slot.id || slot.label || slot.slotId);
  if (!id) return -1;
  if (explicitIds.includes(id)) return slotLooksLikePlaceholder(slot) ? 20 : 100;
  if (slotLooksLikePlaceholder(slot)) return -1;
  const requestTokens = tokenizeForContinuity(requestText);
  if (!requestTokens.size) return 0;
  const slotTokens = tokenizeForContinuity([
    slot.id,
    slot.label,
    slot.title,
    slot.summary,
  ].filter(Boolean).join(' '));
  let score = 0;
  for (const token of requestTokens) if (slotTokens.has(token)) score += 3;
  const title = String(slot.title || '').toLowerCase();
  if (title && String(requestText || '').toLowerCase().includes(title)) score += 15;
  return score;
}

function extractFirstMatch(code = '', pattern, transform = value => value) {
  const match = String(code || '').match(pattern);
  if (!match) return '';
  return transform(match[1] || match[0] || '');
}

function extractSvgViewBox(code = '') {
  return extractFirstMatch(code, /<svg\b[^>]*\bviewBox\s*=\s*["']([^"']+)["']/i, value => value.replace(/\s+/g, ' ').trim());
}

function extractSvgRoot(code = '') {
  return extractFirstMatch(code, /(<svg\b[^>]*>)/i, value => truncateText(value.replace(/\s+/g, ' ').trim(), 1200));
}

function extractCssVariables(code = '') {
  return Array.from(new Set(Array.from(String(code || '').matchAll(/--[_a-zA-Z][\w-]*\s*:\s*([^;}{]+)/g), match => {
    const name = match[0].split(':')[0].trim();
    const value = String(match[1] || '').replace(/\s+/g, ' ').trim();
    return `${name}: ${truncateText(value, 120)}`;
  }))).slice(0, 28);
}

function extractLayoutDeclarations(code = '') {
  const out = [];
  const seen = new Set();
  const patterns = [
    /\bdisplay\s*:\s*(grid|flex|inline-grid|inline-flex)\b/gi,
    /\bgrid-template-(?:columns|rows|areas)\s*:\s*([^;}{]+)/gi,
    /\b(?:gap|row-gap|column-gap)\s*:\s*([^;}{]+)/gi,
    /\b(?:padding|margin)\s*:\s*([^;}{]+)/gi,
    /\b(?:width|height|min-width|min-height|max-width|max-height)\s*:\s*([^;}{]+)/gi,
    /\baspect-ratio\s*:\s*([^;}{]+)/gi,
    /\bborder(?:-radius)?\s*:\s*([^;}{]+)/gi,
  ];
  for (const pattern of patterns) {
    for (const match of String(code || '').matchAll(pattern)) {
      const raw = match[0].replace(/\s+/g, ' ').trim();
      const normalized = truncateText(raw, 180);
      if (!normalized || seen.has(normalized)) continue;
      seen.add(normalized);
      out.push(normalized);
      if (out.length >= 36) return out;
    }
  }
  return out;
}

function extractSvgGeometry(code = '') {
  const out = [];
  const seen = new Set();
  for (const match of String(code || '').matchAll(/<(rect|circle|ellipse|line)\b([^>]*)>/gi)) {
    const tag = String(match[1] || '').toLowerCase();
    const attrs = [];
    for (const name of ['x', 'y', 'width', 'height', 'rx', 'ry', 'cx', 'cy', 'r', 'x1', 'y1', 'x2', 'y2']) {
      const attr = match[2].match(new RegExp(`\\b${name}\\s*=\\s*["']([^"']+)["']`, 'i'));
      if (attr) attrs.push(`${name}=${String(attr[1] || '').replace(/\s+/g, ' ').trim()}`);
    }
    if (attrs.length < 2) continue;
    const token = `${tag} ${attrs.join(' ')}`;
    if (seen.has(token)) continue;
    seen.add(token);
    out.push(token);
    if (out.length >= 36) return out;
  }
  return out;
}

function extractSlotStyleSignature(slot = {}) {
  const code = slotHtmlWithInlineCode(slot);
  const compactCode = code.replace(/\s+/g, ' ').trim();
  const colors = Array.from(new Set(Array.from(code.matchAll(/#[0-9a-fA-F]{3,8}\b/g), match => match[0].toLowerCase()))).slice(0, 24);
  const fonts = Array.from(new Set(Array.from(code.matchAll(/font-family\s*:\s*([^;}{]+)/gi), match => match[1].replace(/["']/g, '').trim()))).slice(0, 12);
  const classNames = Array.from(new Set(Array.from(code.matchAll(/\bclass=["']([^"']+)["']/gi))
    .flatMap(match => String(match[1] || '').split(/\s+/))
    .filter(Boolean))).slice(0, 32);
  const radii = Array.from(new Set(Array.from(code.matchAll(/border-radius\s*:\s*([^;}{]+)/gi), match => match[1].trim()))).slice(0, 10);
  const shadows = Array.from(new Set(Array.from(code.matchAll(/box-shadow\s*:\s*([^;}{]+)/gi), match => truncateText(match[1].trim(), 140)))).slice(0, 8);
  return {
    colors,
    fonts,
    classNames,
    radii,
    shadows,
    svgViewBox: extractSvgViewBox(code),
    svgRoot: extractSvgRoot(code),
    cssVariables: extractCssVariables(code),
    layoutDeclarations: extractLayoutDeclarations(code),
    svgGeometry: extractSvgGeometry(code),
    fullCodeChars: code.length,
    htmlExcerpt: truncateText(compactCode, 12000),
  };
}

function compactContinuityReference(ref = {}) {
  if (!ref?.slot) return null;
  const slot = ref.slot;
  const signature = ref.signature || extractSlotStyleSignature(slot);
  return {
    artifactId: ref.artifactId || '',
    slotId: String(slot.id || slot.label || slot.slotId || '').trim(),
    title: String(slot.title || '').trim().slice(0, 160),
    summary: String(slot.summary || '').trim().slice(0, 600),
    aspectRatio: String(slot.aspectRatio || '').trim(),
    fit: String(slot.fit || '').trim(),
    reason: String(ref.reason || '').trim().slice(0, 240),
    signature,
  };
}

function designContinuityReference(api, slug, targetArtifactId = '', input = {}, ctx = {}) {
  const explicitIds = normalizeStringList([
    input.sourceSlotId,
    input.referenceSlotId,
    input.styleSourceSlotId,
    input.baseSlotId,
    input.selectedSlotId,
  ]).map(normalizeSlotId);
  const requestText = draftContinuityRequestText(input);
  const directRequestText = directContinuityRequestText(input);
  for (const id of extractSlotIdMentions(directRequestText)) {
    if (!explicitIds.includes(id)) explicitIds.push(id);
  }
  const hasExplicitSlotReference = explicitIds.length > 0;
  const directArtifactId = String(targetArtifactId || input.artifactId || input.targetArtifactId || input.currentArtifactId || '').trim();
  const selectedArtifactId = String(ctx.designContext?.currentArtifactId || ctx.designContext?.selectedArtifactId || '').trim();
  const createsNewArtifact = input.createNewArtifact === true || input.newArtifact === true;
  const freshExploration = requestLooksLikeFreshExploration(directRequestText);
  const revisionLike = requestLooksLikeRevision(directRequestText) && !freshExploration;
  const artifactId = directArtifactId || ((hasExplicitSlotReference || revisionLike) ? selectedArtifactId : '');
  if (!artifactId) return null;
  if (createsNewArtifact && !hasExplicitSlotReference) return null;
  const metadata = latestArtifactMetadata(api, slug, artifactId);
  const existingSlots = Array.isArray(metadata.slots) ? metadata.slots : [];
  const previousContinuity = metadata.continuityReference?.slotId ? metadata.continuityReference : null;
  const previousId = normalizeSlotId(previousContinuity?.slotId);
  const existingIds = existingSlots.map(slot => normalizeSlotId(slot.id || slot.label || slot.slotId)).filter(Boolean);
  const existingAreStateSlots = existingIds.length > 0 && existingIds.every(id => /^S\d+$/i.test(id));
  const directStyleSourceIds = normalizeStringList([
    input.sourceSlotId,
    input.referenceSlotId,
    input.styleSourceSlotId,
    input.baseSlotId,
    input.selectedSlotId,
  ]).map(normalizeSlotId);
  if (previousContinuity?.slotId && /^A\d+$/i.test(previousId) && existingAreStateSlots && revisionLike) {
    const directStateOverride = directStyleSourceIds.some(id => /^S\d+$/i.test(id));
    if (!directStateOverride) return previousContinuity;
  }
  if (previousContinuity?.slotId && explicitIds.includes(normalizeSlotId(previousContinuity.slotId))) {
    const hasExplicitSlot = existingSlots.some(slot => explicitIds.includes(normalizeSlotId(slot.id || slot.label || slot.slotId)));
    if (!hasExplicitSlot) return previousContinuity;
  }

  let selected = null;
  let reason = '';
  if (existingSlots.length) {
    const ranked = existingSlots
      .map(slot => ({ slot, score: continuitySlotScore(slot, requestText, explicitIds) }))
      .sort((a, b) => b.score - a.score);
    const best = ranked[0];
    if (best && best.score > 0 && (hasExplicitSlotReference || revisionLike)) {
      selected = best.slot;
      reason = explicitIds.includes(normalizeSlotId(best.slot.id || best.slot.label || best.slot.slotId))
        ? 'explicit slot reference'
        : 'best textual match to the revision brief';
    } else if (revisionLike && existingSlots.filter(slot => !slotLooksLikePlaceholder(slot)).length === 1) {
      selected = existingSlots.find(slot => !slotLooksLikePlaceholder(slot));
      reason = 'only completed slot available for revision continuity';
    }
  }

  if (selected) {
    return compactContinuityReference({ artifactId, slot: selected, reason });
  }
  if (previousContinuity?.slotId && (hasExplicitSlotReference || revisionLike)) {
    return previousContinuity;
  }
  return null;
}

function draftContinuityContext(reference = null, input = {}) {
  if (!reference?.slotId) return '';
  const sig = reference.signature || {};
  const slotIds = Array.isArray(input.artboards || input.slots)
    ? (input.artboards || input.slots).map(slot => normalizeSlotId(slot?.id || slot?.artboardId || slot?.slotId || slot?.label)).filter(Boolean)
    : [];
  const layoutMode = String(input.layoutMode || input.metadata?.layoutMode || '').toLowerCase();
  const isStateFamily = ['states', 'storyboard'].includes(layoutMode) || slotIds.some(id => /^S\d+$/i.test(id));
  return [
    '[STYLE CONTINUITY CONTRACT]',
    `Reference artboard: ${reference.slotId}${reference.title ? ` - ${reference.title}` : ''}${reference.reason ? ` (${reference.reason})` : ''}.`,
    reference.summary ? `Reference summary: ${reference.summary}` : '',
    reference.aspectRatio ? `Reference aspect ratio: ${reference.aspectRatio}` : '',
    'This is an expansion/revision of the selected design. The worker must preserve the reference visual DNA and show only a different state/content moment.',
    'Preserve: app shell composition, panel positions, topbar treatment, canvas/artboard treatment, spacing rhythm, palette, typography, border radii, shadow depth, icon language, interaction tone, and overall density.',
    'Allowed changes: state-specific copy, local data/content, active/empty/loading/error emphasis, small motion details, and details needed by the assigned state.',
    'Do not introduce a different layout system, different palette, different type personality, different brand concept, or a fresh option direction.',
    isStateFamily ? '[STATE FAMILY LOCK]' : '',
    isStateFamily ? 'This request is a multi-state board. Every assigned S artboard must look like a sibling screen of one product, not a separate option.' : '',
    isStateFamily ? 'Copy the reference shell/scaffold before changing content: same artboard coordinate system, outer wrapper/SVG viewBox, background, app chrome, nav/sidebar/header, primary panel grid, panel sizes/positions, spacing, palette, type, radius, shadows, icon/stroke language, and density.' : '',
    isStateFamily ? 'Change only the state-specific content inside existing zones: text, selected tab, cards/data, status/empty/loading/error content, upload/handoff indicators, and small motion details.' : '',
    isStateFamily ? 'For SVG references: keep the exact <svg> viewBox/width/height, <defs>, background, sidebar/topbar/header, main panel and right panel geometry. Do not redraw a new composition.' : '',
    isStateFamily ? 'For HTML/CSS references: keep the root wrapper class, CSS variables/classes, grid/flex layout, panel dimensions, spacing, and chrome. Do not rename the style family except for an artboard-specific suffix.' : '',
    isStateFamily ? 'If your assigned state seems to require a different layout, create the closest same-shell version instead and note the constraint in summary.' : '',
    sig.colors?.length ? `Reference colors: ${sig.colors.join(', ')}` : '',
    sig.fonts?.length ? `Reference fonts: ${sig.fonts.join(' | ')}` : '',
    sig.classNames?.length ? `Reference class names/signals: ${sig.classNames.join(', ')}` : '',
    sig.radii?.length ? `Reference radii: ${sig.radii.join(', ')}` : '',
    sig.shadows?.length ? `Reference shadows: ${sig.shadows.join(' | ')}` : '',
    sig.svgViewBox ? `Reference SVG viewBox: ${sig.svgViewBox}` : '',
    sig.svgRoot ? `Reference SVG root: ${sig.svgRoot}` : '',
    sig.cssVariables?.length ? `Reference CSS variables: ${sig.cssVariables.join(' | ')}` : '',
    sig.layoutDeclarations?.length ? `Reference layout declarations: ${sig.layoutDeclarations.join(' | ')}` : '',
    sig.svgGeometry?.length ? `Reference SVG shell geometry: ${sig.svgGeometry.join(' | ')}` : '',
    sig.htmlExcerpt ? `Reference source excerpt${sig.fullCodeChars ? ` (${sig.htmlExcerpt.length}/${sig.fullCodeChars} chars)` : ''}. Copy the shell/scaffold from this and then replace only assigned state content:\n${sig.htmlExcerpt}` : '',
  ].filter(Boolean).join('\n');
}

function shouldReplaceLiveDraftSlots(api, slug, targetArtifactId = '', slots = [], input = {}, continuityReference = null) {
  if (!targetArtifactId) return true;
  const metadata = latestArtifactMetadata(api, slug, targetArtifactId);
  const existingSlots = Array.isArray(metadata.slots) ? metadata.slots : [];
  if (input.replaceSlots === false || input.appendSlots === true) return false;
  if (input.replaceSlots === true) {
    const existingIds = existingSlots.map(slot => normalizeSlotId(slot.id || slot.label || slot.slotId)).filter(Boolean);
    const nextIds = slots.map(slot => normalizeSlotId(slot.id || slot.label || slot.slotId)).filter(Boolean);
    const nextIsExistingSubset = existingIds.length > nextIds.length &&
      nextIds.length > 0 &&
      nextIds.every(id => existingIds.includes(id));
    const previousLayout = String(metadata.layoutMode || '').toLowerCase();
    const nextLayout = String(input.layoutMode || '').toLowerCase();
    if (nextIsExistingSubset && (!nextLayout || !previousLayout || nextLayout === previousLayout)) return false;
    return true;
  }
  if (!existingSlots.length) return true;
  const nextLayout = String(input.layoutMode || '').toLowerCase();
  const previousLayout = String(metadata.layoutMode || '').toLowerCase();
  const existingIds = existingSlots.map(slot => normalizeSlotId(slot.id || slot.label || slot.slotId)).filter(Boolean);
  const nextIds = slots.map(slot => normalizeSlotId(slot.id || slot.label || slot.slotId)).filter(Boolean);
  const expandingOptionToStates = !!continuityReference?.slotId &&
    ['states', 'storyboard'].includes(nextLayout) &&
    previousLayout === 'options' &&
    existingIds.some(id => /^A\d+$/i.test(id)) &&
    nextIds.length &&
    nextIds.every(id => /^S\d+$/i.test(id));
  return expandingOptionToStates;
}

function createLiveDraftArtifact(api, slug, bundle, slots = [], input = {}, runId = '', targetArtifactId = null) {
  const replaceSlots = input.replaceSlotsOnLiveDraft === true ||
    shouldReplaceLiveDraftSlots(api, slug, targetArtifactId || '', slots, input, input.continuityReference);
  return saveArtifact(api, slug, {
    ...liveDraftBaseInput(bundle, slots, input, runId),
    artifactId: targetArtifactId || null,
    slots: liveDraftInitialSlots(api, slug, targetArtifactId || '', slots, input),
    replaceSlots,
    changeSummary: targetArtifactId ? 'Prepared selected artifact for live slot drafting.' : 'Created live draft slot board.',
  });
}

function requestLooksLikeRevision(text = '') {
  const t = String(text || '').toLowerCase();
  if (!t.trim()) return false;
  const newArtifactNoun = '(?:artifact|board|canvas|concept|direction|project|design)';
  const newArtifactAdjective = '(?:new|fresh|separate|different|another)';
  const negatedNewArtifact = new RegExp(`\\b(?:without|avoid(?:ing)?|do not|dont|don't|not|no)\\s+(?:(?:create|creating|make|making|start|starting|generate|generating|explore|exploring|use|using)\\s+)?(?:a\\s+)?${newArtifactAdjective}\\s+${newArtifactNoun}\\b`).test(t);
  const explicitNewArtifact = new RegExp(`\\b${newArtifactAdjective}\\s+${newArtifactNoun}\\b`).test(t) ||
    new RegExp(`\\b(?:create|make|start|generate|explore)\\s+(?:a\\s+)?${newArtifactAdjective}\\b`).test(t);
  if (explicitNewArtifact && !negatedNewArtifact) return false;
  return /\b(edit|revise|revision|iterate|iteration|refine|polish|adjust|update|change|fix|repair|continue|build on|go deeper|deeper|expand|extend|improve|same|current|selected|existing|this|that)\b/.test(t) ||
    /\b(?:option|slot|state|version)\s+[a-z]\d+\b/.test(t) ||
    /\b[a-z]\d+\b/.test(t);
}

function currentArtifactTargetForDraft(input = {}, ctx = {}) {
  const explicit = String(input.artifactId || input.targetArtifactId || input.currentArtifactId || '').trim();
  if (explicit) return explicit;
  if (input.createNewArtifact === true || input.newArtifact === true || input.liveArtifact === false || input.liveDraft === false) return '';
  if (input.reviseCurrent === true) return String(ctx.designContext?.currentArtifactId || ctx.designContext?.selectedArtifactId || '').trim();
  const current = String(ctx.designContext?.currentArtifactId || ctx.designContext?.selectedArtifactId || '').trim();
  if (!current) return '';
  const requestText = directContinuityRequestText(input);
  if (requestLooksLikeFreshExploration(requestText)) return '';
  return requestLooksLikeRevision(requestText) ? current : '';
}

function draftTargetRequestText(input = {}) {
  return [
    input.request,
    input.sharedBrief,
    input.canvasTitle,
    input.title,
    input.intent,
    ...(Array.isArray(input.slots) ? input.slots.map(slot => `${slot?.title || ''} ${slot?.direction || ''} ${slot?.instructions || ''}`) : []),
  ].filter(Boolean).join('\n');
}

function draftUserRequestText(input = {}) {
  return [
    input.request,
    input.sharedBrief,
    input.canvasTitle,
    input.title,
    input.intent,
  ].filter(Boolean).join('\n');
}

function draftInputLooksLikeVerificationRepair(input = {}) {
  const text = draftTargetRequestText(input);
  return /\b(?:verify|verification|verified|renderability|render\s+issue|rendering\s+issue|deterministic\s+render|svg\s+(?:parser|render|rendering)|browser\s+error|pageerror|console\s+error|missing\s+css|broken\s+(?:asset|path|url)|preview-fit|repair)\b/i.test(text);
}

function repairSlotIdsFromInput(input = {}) {
  const values = [];
  const pushValue = (value) => {
    if (Array.isArray(value)) {
      for (const item of value) pushValue(item);
      return;
    }
    if (value && typeof value === 'object') {
      values.push(value.slotId || value.id || value.label);
      return;
    }
    const text = String(value || '').trim();
    if (!text) return;
    if (/^\s*[\[{]/.test(text)) {
      try {
        pushValue(JSON.parse(text));
        return;
      } catch {}
    }
    const matches = text.match(/\b[A-Z]{1,3}\d{1,2}\b/gi);
    if (matches?.length) {
      for (const match of matches) values.push(match);
      return;
    }
    values.push(...text.split(','));
  };
  for (const key of ['repairSlotIds', 'affectedSlotIds', 'affectedSlots']) {
    pushValue(input[key]);
  }
  return Array.from(new Set(values.map(value => normalizeSlotId(value)).filter(Boolean))).slice(0, 10);
}

function shouldDetachDraftTarget(input = {}) {
  if (input.createNewArtifact === true || input.newArtifact === true) return true;
  if (input.reviseCurrent === true || input.appendSlots === true || input.replaceSlots === false) return false;
  if (draftInputLooksLikeVerificationRepair(input)) return false;
  if (String(input.sourceSlotId || input.referenceSlotId || input.styleSourceSlotId || input.baseSlotId || input.selectedSlotId || '').trim()) return false;
  const userRequestText = draftUserRequestText(input);
  const requestText = userRequestText || draftTargetRequestText(input);
  if (extractSlotIdMentions(userRequestText || requestText).length) return false;
  return !requestLooksLikeRevision(requestText);
}

function resolvedArtifactTargetForDraft(input = {}, ctx = {}) {
  const target = currentArtifactTargetForDraft(input, ctx);
  if (!target) return '';
  return shouldDetachDraftTarget(input) ? '' : target;
}

function patchLiveDraftArtifactSlot(api, slug, bundle, liveArtifactId, slots = [], input = {}, runId = '', slot = {}, index = 0) {
  if (!liveArtifactId) return null;
  const currentMetadata = latestArtifactMetadata(api, slug, liveArtifactId);
  const baseInput = liveDraftBaseInput(bundle, slots, input, runId);
  const slotHtml = slotHtmlWithInlineCode(slot);
  const slotSourceAssetIds = renderedSourceAssetIds(api, slug, slot.sourceAssetIds, {
    html: slotHtml,
    css: '',
    js: '',
    requiredAssetIds: [
      ...normalizeStringList(slot.requiredAssetIds),
      ...normalizeStringList(input.requiredSourceAssetIds || input.exactSourceAssetIds),
      ...normalizeStringList(input.sourceAssetIds),
    ],
  });
  const sourceAssetIds = Array.from(new Set([
    ...normalizeStringList(currentMetadata.sourceAssetIds),
    ...slotSourceAssetIds,
  ]));
  const toolkitLibraries = Array.from(new Set([
    ...normalizeToolkitLibraries(currentMetadata.toolkitLibraries || []),
    ...normalizeToolkitLibraries(slot.toolkitLibraries || []),
  ]));
  return saveArtifact(api, slug, {
    ...baseInput,
    artifactId: liveArtifactId,
    replaceSlots: false,
    sourceAssetIds,
    toolkitLibraries,
    slots: [{ ...slot, html: slotHtml }],
    metadata: {
      ...baseInput.metadata,
      liveDraft: true,
      draftRunId: runId,
      draftStatus: 'running',
      updatedSlotId: slot.id || slot.slotId || slot.label,
    },
    changeSummary: `Updated live draft slot ${slot.id || slot.slotId || slot.label || index + 1}.`,
  }, {
    updateLatestLiveDraft: true,
    draftRunId: runId,
    changeSummary: `Updated live draft slot ${slot.id || slot.slotId || slot.label || index + 1}.`,
  });
}

function draftSlotAsArtboard(slot = {}, input = {}) {
  const id = normalizeArtboardId(slot.id || slot.slotId || slot.label || slot.artboardId, 0, input);
  const html = slotHtmlWithInlineCode(slot);
  return normalizeDesignArtboards([{
    id,
    title: slot.title || id,
    summary: slot.summary || '',
    html,
    aspectRatio: slot.aspectRatio || input.artboardAspectRatio || input.slotAspectRatio,
    fit: slot.fit || input.artboardFit || input.slotFit,
    sourceAssetIds: slot.sourceAssetIds,
    requiredAssetIds: slot.requiredAssetIds,
    toolkitLibraries: slot.toolkitLibraries,
  }], input)[0];
}

function liveDraftArtboardPlaceholder(spec = {}, index = 0, input = {}) {
  const slot = liveDraftSlotPlaceholder(spec, index, input);
  return draftSlotAsArtboard(slot, input);
}

function liveDraftFailedArtboard(spec = {}, index = 0, input = {}, error = '') {
  const slot = liveDraftFailedSlot(spec, index, input, error);
  return draftSlotAsArtboard(slot, input);
}

function liveDraftInitialArtboards(existingArtboards = [], specs = [], input = {}, targetArtifactId = '') {
  const placeholders = specs.map((spec, index) => liveDraftArtboardPlaceholder(spec, index, input));
  if (!targetArtifactId) return placeholders;
  const existing = normalizeDesignArtboards(existingArtboards, input);
  if (!existing.length) return placeholders;
  const existingById = new Map(existing.map(artboard => [
    normalizeSlotId(artboard.id || artboard.artboardId || artboard.slotId),
    artboard,
  ]).filter(([id]) => id));
  return placeholders.map(placeholder => {
    const found = existingById.get(normalizeSlotId(placeholder.id || placeholder.artboardId));
    const foundLooksPending = !found || !Array.isArray(found.objects) || found.objects.some(object => /\bdata-live-draft=["']pending["']|drafting\.\.\./i.test(String(object.html || object.svg || '')));
    if (foundLooksPending) return placeholder;
    return {
      ...found,
      id: placeholder.id,
      title: found.title || placeholder.title,
      summary: found.summary || placeholder.summary,
      aspectRatio: placeholder.aspectRatio || found.aspectRatio,
      fit: placeholder.fit || found.fit,
    };
  });
}

function liveBoardBaseInput(bundle, input = {}, runId = '') {
  const title = liveDraftCanvasTitle(bundle, input);
  const layoutMode = String(input.layoutMode || 'options').toLowerCase();
  return {
    title,
    canvasTitle: title,
    summary: String(input.request || input.sharedBrief || bundle?.project?.brief || 'Live design board.').trim().slice(0, 500),
    artifactType: input.artifactType || 'board',
    layoutMode,
    artboardAspectRatio: input.artboardAspectRatio || input.slotAspectRatio,
    metadata: {
      ...plainObject(input.metadata),
      engine: DESIGN_ENGINE_GRAPES,
      liveDraft: true,
      draftEphemeral: true,
      draftRunId: runId,
      draftStatus: 'running',
      updatedSlotId: undefined,
      updatedArtboardId: undefined,
      continuityReference: input.continuityReference || input.metadata?.continuityReference || undefined,
    },
  };
}

function mergeDesignArtboards(existingArtboards = [], nextArtboards = [], input = {}) {
  const existing = normalizeDesignArtboards(existingArtboards, input);
  const rawNext = Array.isArray(nextArtboards) ? nextArtboards.map(item => plainObject(item)) : [];
  const updates = normalizeDesignArtboards(nextArtboards, input);
  const explicitById = new Map(rawNext.map((source, index) => {
    const id = normalizeSlotId(source.id || source.artboardId || source.label || source.slotId || defaultSlotLabel(index, input));
    return [id, {
      aspectRatio: !!(source.aspectRatio || source.ratio || input.artboardAspectRatio || input.slotAspectRatio || input.metadata?.artboardAspectRatio || input.metadata?.slotAspectRatio),
      fit: !!(source.fit || input.artboardFit || input.slotFit || input.metadata?.artboardFit || input.metadata?.slotFit),
      width: !!(source.width || source.designWidth || input.artboardWidth),
      height: !!(source.height || source.designHeight || input.artboardHeight),
      mode: !!(source.mode || input.artboardMode),
    }];
  }).filter(([id]) => id));
  const byId = new Map(existing.map(artboard => [normalizeSlotId(artboard.id), artboard]));
  const order = existing.map(artboard => normalizeSlotId(artboard.id));
  for (const update of updates) {
    const key = normalizeSlotId(update.id);
    if (!key) continue;
    const previous = byId.get(key) || null;
    const explicit = explicitById.get(key) || {};
    const mergedUpdate = previous ? {
      ...update,
      aspectRatio: explicit.aspectRatio ? update.aspectRatio : (previous.aspectRatio || update.aspectRatio),
      fit: explicit.fit ? update.fit : (previous.fit || update.fit),
      width: explicit.width ? update.width : (previous.width || update.width),
      height: explicit.height ? update.height : (previous.height || update.height),
      mode: explicit.mode ? update.mode : (previous.mode || update.mode),
    } : update;
    if (!byId.has(key)) order.push(key);
    byId.set(key, { ...(previous || {}), ...mergedUpdate });
  }
  return order.map(key => byId.get(key)).filter(Boolean);
}

function latestBoardVersion(api, slug, artifactId = '') {
  if (!artifactId) return null;
  const bundle = readProjectBundle(api, slug);
  const artifact = (bundle?.artifacts || []).find(item => item.id === artifactId);
  if (!artifact) return null;
  const version = (artifact.versions || [])[artifact.versions.length - 1] || null;
  return { artifact, version };
}

function escapeRegExpLiteral(value = '') {
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const VOID_HTML_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);

function selectedObjectContext(input = {}, ctx = {}) {
  const slot = plainObject(ctx.designContext?.selectedSlot);
  const selected = normalizeSelectedDesignObject(input.selectedObject || input.object || slot.selectedObject || ctx.designContext?.selectedObject);
  const objectId = String(input.objectId || input.componentId || selected?.objectId || '').trim();
  const selectedObjects = Array.isArray(input.selectedObjects || slot.selectedObjects || selected?.selectedObjects || ctx.designContext?.selectedObjects)
    ? (input.selectedObjects || slot.selectedObjects || selected?.selectedObjects || ctx.designContext?.selectedObjects)
      .map(item => normalizeSelectedDesignObject(item))
      .filter(Boolean)
      .slice(0, 20)
    : [];
  if (!selected && !objectId && !selectedObjects.length) return null;
  return {
    ...(selected || normalizeSelectedDesignObject({ objectId, kind: input.kind || 'object' })),
    objectId: objectId || selected?.objectId || '',
    selectedObjects,
  };
}

function replaceSelectedObjectHtml(baseHtml = '', selectedObject = {}, replacementHtml = '') {
  const base = String(baseHtml || '');
  const replacement = String(replacementHtml || '');
  if (!base.trim()) return { ok: false, html: base, reason: 'current artboard HTML is empty' };
  const selectedHtml = String(selectedObject?.html || '').trim();
  if (selectedHtml && base.includes(selectedHtml)) {
    return { ok: true, html: base.replace(selectedHtml, replacement), method: 'exact-selected-html' };
  }
  const objectId = String(selectedObject?.objectId || selectedObject?.attributes?.id || '').trim();
  if (!objectId) return { ok: false, html: base, reason: 'selected object id is missing and exact HTML was not found' };
  const idLookahead = `(?=[^>]*\\bid\\s*=\\s*["']${escapeRegExpLiteral(objectId)}["'])`;
  const preferredTag = String(selectedObject?.tagName || '').trim().toLowerCase().replace(/[^a-z0-9:-]/g, '');
  const tagCandidates = preferredTag ? [preferredTag, ''] : [''];
  for (const candidate of tagCandidates) {
    const tagSource = candidate ? escapeRegExpLiteral(candidate) : '[a-zA-Z][\\w:-]*';
    const openRe = new RegExp(`<(${tagSource})\\b${idLookahead}[^>]*>`, 'i');
    const open = openRe.exec(base);
    if (!open) continue;
    const tag = String(open[1] || candidate || '').toLowerCase();
    const openEnd = open.index + open[0].length;
    if (VOID_HTML_TAGS.has(tag) || /\/>\s*$/.test(open[0])) {
      return {
        ok: true,
        html: `${base.slice(0, open.index)}${replacement}${base.slice(openEnd)}`,
        method: 'element-id-void',
      };
    }
    const closeRe = new RegExp(`</${escapeRegExpLiteral(tag)}\\s*>`, 'i');
    const close = closeRe.exec(base.slice(openEnd));
    if (close) {
      const closeEnd = openEnd + close.index + close[0].length;
      return {
        ok: true,
        html: `${base.slice(0, open.index)}${replacement}${base.slice(closeEnd)}`,
        method: 'element-id-pair',
      };
    }
  }
  return { ok: false, html: base, reason: `selected object ${objectId} was not found in the current artboard HTML` };
}

function normalizeObjectPatchCollection(value = null) {
  if (!Array.isArray(value)) return [];
  return value.map(item => plainObject(item)).filter(item => Object.keys(item).length);
}

function replaceSelectedObjectsHtml(baseHtml = '', selectedObjects = [], objectPatches = []) {
  let html = String(baseHtml || '');
  const selectedById = new Map(selectedObjects.map(object => [
    String(object.objectId || object.attributes?.id || '').trim(),
    object,
  ]).filter(([id]) => id));
  const methods = [];
  for (const patch of normalizeObjectPatchCollection(objectPatches)) {
    const replacement = String(patch.replacementHtml || patch.objectHtml || patch.html || '').trim();
    if (!replacement) continue;
    const patchId = String(patch.objectId || patch.id || patch.componentId || patch.targetObjectId || '').trim();
    const selected = selectedById.get(patchId) ||
      normalizeSelectedDesignObject(patch.selectedObject || patch.object) ||
      (patchId ? normalizeSelectedDesignObject({ objectId: patchId, kind: 'object' }) : null);
    if (!selected?.objectId && !selected?.html) {
      return { ok: false, html, reason: 'objectPatches entries require objectId or selectedObject HTML' };
    }
    const replaced = replaceSelectedObjectHtml(html, selected, replacement);
    if (!replaced.ok) return replaced;
    html = replaced.html;
    methods.push(`${selected.objectId || patchId || 'object'}:${replaced.method}`);
  }
  return { ok: true, html, method: methods.length ? `multi-object-patches(${methods.join(',')})` : 'multi-object-noop' };
}

function normalizeFullViewArtboardHtml(html = '') {
  const raw = String(html || '').trim();
  if (!raw) return '';
  const styleBlocks = Array.from(raw.matchAll(/<style\b[^>]*data-spore-grapes-edit-css=["'][^"']*["'][^>]*>[\s\S]*?<\/style>/gi))
    .map(match => match[0]);
  const scriptBlocks = Array.from(raw.matchAll(/<script\b[^>]*data-spore-slot-js=["'][^"']*["'][^>]*>[\s\S]*?<\/script>/gi))
    .map(match => match[0]);
  const mainMatch = raw.match(/<main\b[^>]*data-spore-edit-surface=["'][^"']*["'][^>]*>([\s\S]*?)<\/main>/i);
  if (mainMatch) {
    return [
      ...styleBlocks,
      String(mainMatch[1] || '').trim(),
      ...scriptBlocks,
    ].filter(Boolean).join('\n').trim();
  }
  return raw.replace(/^\s*<body\b[^>]*>/i, '').replace(/<\/body>\s*$/i, '').trim();
}

function appendObjectPatchCode(html = '', input = {}, artboardId = '', objectId = '') {
  const css = String(input.css || input.objectCss || '').trim();
  const js = String(input.js || input.objectJs || '').trim();
  const label = [artboardId || 'artboard', objectId || 'object'].filter(Boolean).join('-').replace(/[^a-zA-Z0-9._:-]/g, '-');
  return [
    css ? `<style data-spore-object-css="${escapeHtml(label)}">${css.replace(/<\/style/gi, '<\\/style')}</style>` : '',
    String(html || '').trim(),
    js ? `<script data-spore-object-js="${escapeHtml(label)}">${js.replace(/<\/script/gi, '<\\/script')}</script>` : '',
  ].filter(Boolean).join('\n').trim();
}

function cssPropName(name = '') {
  return String(name || '')
    .trim()
    .replace(/[A-Z]/g, ch => `-${ch.toLowerCase()}`)
    .replace(/[^a-z0-9_-]/gi, '')
    .toLowerCase();
}

function inlineStyleMap(style = '') {
  const out = new Map();
  for (const part of String(style || '').split(';')) {
    const idx = part.indexOf(':');
    if (idx <= 0) continue;
    const key = cssPropName(part.slice(0, idx));
    const value = part.slice(idx + 1).trim();
    if (key && value) out.set(key, value);
  }
  return out;
}

function normalizedStylePatch(value = {}) {
  const raw = plainObject(value);
  const out = {};
  for (const [key, val] of Object.entries(raw)) {
    const prop = cssPropName(key);
    if (!prop) continue;
    out[prop] = val == null ? '' : String(val).trim();
  }
  return out;
}

function mergeInlineStyle(style = '', patch = {}) {
  const map = inlineStyleMap(style);
  for (const [key, value] of Object.entries(normalizedStylePatch(patch))) {
    if (!value || value === 'null' || value === 'undefined') map.delete(key);
    else map.set(key, value);
  }
  return Array.from(map.entries()).map(([key, value]) => `${key}:${value}`).join(';');
}

function patchFirstTagStyle(html = '', stylePatch = {}) {
  const patch = normalizedStylePatch(stylePatch);
  if (!Object.keys(patch).length) return String(html || '');
  return String(html || '').replace(/<([a-zA-Z][\w:-]*)(\s[^>]*)?>/, (match, tag, attrs = '') => {
    if (/\bstyle\s*=/.test(attrs)) {
      const nextAttrs = attrs.replace(/\bstyle\s*=\s*(["'])(.*?)\1/i, (_styleMatch, quote, value) => `style=${quote}${escapeHtml(mergeInlineStyle(value, patch))}${quote}`);
      return `<${tag}${nextAttrs}>`;
    }
    return `<${tag}${attrs || ''} style="${escapeHtml(mergeInlineStyle('', patch))}">`;
  });
}

function applySelectedObjectStylePatch(baseHtml = '', selectedObject = {}, stylePatch = {}) {
  const patch = normalizedStylePatch(stylePatch);
  if (!Object.keys(patch).length) return { ok: true, html: String(baseHtml || ''), method: 'style-patch-empty' };
  const selectedHtml = String(selectedObject?.html || '').trim();
  if (selectedHtml && String(baseHtml || '').includes(selectedHtml)) {
    return {
      ok: true,
      html: String(baseHtml || '').replace(selectedHtml, patchFirstTagStyle(selectedHtml, patch)),
      method: 'exact-selected-style-patch',
    };
  }
  const objectId = String(selectedObject?.objectId || selectedObject?.attributes?.id || '').trim();
  if (!objectId) return { ok: false, html: String(baseHtml || ''), reason: 'selected object id is missing for stylePatch' };
  const idLookahead = `(?=[^>]*\\bid\\s*=\\s*["']${escapeRegExpLiteral(objectId)}["'])`;
  const openRe = new RegExp(`<([a-zA-Z][\\w:-]*)\\b${idLookahead}[^>]*>`, 'i');
  const match = openRe.exec(String(baseHtml || ''));
  if (!match) return { ok: false, html: String(baseHtml || ''), reason: `selected object ${objectId} was not found for stylePatch` };
  const patchedOpen = patchFirstTagStyle(match[0], patch);
  return {
    ok: true,
    html: `${String(baseHtml || '').slice(0, match.index)}${patchedOpen}${String(baseHtml || '').slice(match.index + match[0].length)}`,
    method: 'element-id-style-patch',
  };
}

function selectedObjectAssetRef(input = {}, selectedObject = {}) {
  return String(
    input.assetId ||
    input.sourceAssetId ||
    input.assetUrl ||
    input.sourceAssetUrl ||
    input.selectedAssetUrl ||
    input.selectedObjectAssetUrl ||
    selectedObject?.attributes?.src ||
    selectedObject?.src ||
    '',
  ).trim();
}

function sanitizeInlineSvg(svg = '') {
  return String(svg || '')
    .replace(/<\?xml[\s\S]*?\?>/gi, '')
    .replace(/<!doctype[\s\S]*?>/gi, '')
    .replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/\s(?:href|xlink:href)\s*=\s*(["'])\s*javascript:[\s\S]*?\1/gi, '')
    .trim();
}

function addClassTokensToSvgTag(tag = '', classes = []) {
  const tokens = Array.from(new Set(classes.map(item => String(item || '').trim()).filter(Boolean)));
  if (!tokens.length) return tag;
  if (/\bclass\s*=/.test(tag)) {
    return tag.replace(/\bclass\s*=\s*(["'])(.*?)\1/i, (_match, quote, value) => {
      const merged = Array.from(new Set([...String(value || '').split(/\s+/).filter(Boolean), ...tokens])).join(' ');
      return `class=${quote}${merged}${quote}`;
    });
  }
  return tag.replace(/<svg\b/i, `<svg class="${escapeHtml(tokens.join(' '))}"`);
}

function setSvgRootAttribute(tag = '', name = '', value = '') {
  const cleanName = String(name || '').trim();
  if (!cleanName) return tag;
  const cleanValue = escapeHtml(value);
  const re = new RegExp(`\\s${escapeRegExpLiteral(cleanName)}\\s*=\\s*(["']).*?\\1`, 'i');
  if (re.test(tag)) return tag.replace(re, ` ${cleanName}="${cleanValue}"`);
  return tag.replace(/<svg\b/i, `<svg ${cleanName}="${cleanValue}"`);
}

function markInlineSvgDots(svg = '', dotClass = 'a3-vdot') {
  let index = 0;
  return String(svg || '').replace(/<circle\b([^>]*)>/gi, (match, attrs) => {
    const currentClass = /\bclass\s*=/.test(attrs)
      ? attrs.replace(/\bclass\s*=\s*(["'])(.*?)\1/i, (_m, quote, value) => {
        const merged = Array.from(new Set([
          ...String(value || '').split(/\s+/).filter(Boolean),
          'spore-svg-dot',
          dotClass,
        ].filter(Boolean))).join(' ');
        return `class=${quote}${merged}${quote}`;
      })
      : `${attrs} class="spore-svg-dot ${escapeHtml(dotClass)}"`;
    const withIndex = /\bdata-dot-index\s*=/.test(currentClass)
      ? currentClass
      : `${currentClass} data-dot-index="${index}"`;
    index += 1;
    return `<circle${withIndex}>`;
  });
}

function inlineSelectedSvgAsset(api, slug, input = {}, selectedObject = {}) {
  const ref = selectedObjectAssetRef(input, selectedObject);
  if (!ref) return null;
  const resolved = resolveDesignAsset(api, slug, {
    assetId: input.assetId || input.sourceAssetId,
    path: ref,
    requestedPath: ref,
  }, { latest: false });
  const filePath = resolved.filePath || '';
  if (!filePath || !/\.svg$/i.test(filePath) || !fs.existsSync(filePath)) return null;
  const rawSvg = sanitizeInlineSvg(fs.readFileSync(filePath, 'utf8'));
  if (!/^<svg\b/i.test(rawSvg)) return null;
  const objectId = String(input.objectId || selectedObject?.objectId || selectedObject?.attributes?.id || '').trim();
  const selectedClasses = [
    ...(Array.isArray(selectedObject?.classes) ? selectedObject.classes : []),
    ...String(selectedObject?.attributes?.class || '').split(/\s+/),
  ];
  const dotClass = String(input.dotClass || 'a3-vdot').replace(/[^a-zA-Z0-9_-]/g, '') || 'a3-vdot';
  let svg = rawSvg.replace(/<svg\b[^>]*>/i, tag => {
    let next = tag;
    if (objectId) next = setSvgRootAttribute(next, 'id', objectId);
    next = addClassTokensToSvgTag(next, Array.from(new Set([...selectedClasses, 'spore-inline-source-svg'])));
    if (resolved.asset?.id) next = setSvgRootAttribute(next, 'data-spore-source-asset-id', resolved.asset.id);
    if (resolved.publicUrl) next = setSvgRootAttribute(next, 'data-spore-source-asset-url', resolved.publicUrl);
    next = setSvgRootAttribute(next, 'width', '100%');
    next = setSvgRootAttribute(next, 'height', '100%');
    next = setSvgRootAttribute(next, 'preserveAspectRatio', 'xMidYMid meet');
    next = setSvgRootAttribute(next, 'role', 'img');
    if (!/\baria-label\s*=/.test(next)) next = setSvgRootAttribute(next, 'aria-label', selectedObject?.attributes?.alt || selectedObject?.label || resolved.asset?.name || 'Selected SVG asset');
    return next;
  });
  svg = markInlineSvgDots(svg, dotClass);
  return {
    html: svg,
    asset: resolved.asset || null,
    publicUrl: resolved.publicUrl || '',
    filePath,
    dotClass,
  };
}

function patchDesignObject(api, slug, input = {}, ctx = {}) {
  const normalizedInput = normalizeArtifactToolInput(input);
  const slot = plainObject(ctx.designContext?.selectedSlot);
  const artifactId = String(
    normalizedInput.artifactId ||
    normalizedInput.targetArtifactId ||
    normalizedInput.currentArtifactId ||
    slot.artifactId ||
    ctx.designContext?.currentArtifactId ||
    '',
  ).trim();
  const artboardId = normalizeSlotId(
    normalizedInput.artboardId ||
    normalizedInput.slotId ||
    normalizedInput.id ||
    slot.slotId ||
    ctx.designContext?.selectedSlotId,
  );
  if (!artifactId) throw new Error('patch_design_object requires artifactId from the selected object context');
  if (!artboardId) throw new Error('patch_design_object requires artboardId from the selected object context');
  const current = latestBoardVersion(api, slug, artifactId);
  if (!current) throw new Error(`Board artifact ${artifactId} was not found`);
  const existingArtboards = current?.version?.projectJson
    ? artboardsFromProjectData(current.version.projectJson)
    : normalizeDesignArtboards(current?.artifact?.metadata?.artboards || [], normalizedInput);
  const existingArtboard = existingArtboards.find(artboard => normalizeSlotId(artboard.id) === artboardId);
  if (!existingArtboard) throw new Error(`Artboard ${artboardId} was not found on artifact ${artifactId}`);
  const selectedObject = selectedObjectContext(normalizedInput, ctx);
  const selectedObjects = Array.isArray(selectedObject?.selectedObjects) && selectedObject.selectedObjects.length
    ? selectedObject.selectedObjects
    : [];
  const objectPatches = normalizeObjectPatchCollection(normalizedInput.objectPatches || normalizedInput.patches);
  const stylePatch = normalizedStylePatch(normalizedInput.stylePatch || normalizedInput.objectStyle || normalizedInput.styles);
  const hasStylePatch = Object.keys(stylePatch).length > 0;
  const replacementHtml = String(normalizedInput.replacementHtml || normalizedInput.objectHtml || normalizedInput.html || '').trim();
  const hasCodeOnlyPatch = String(normalizedInput.css || normalizedInput.objectCss || normalizedInput.js || normalizedInput.objectJs || '').trim();
  if (!selectedObject?.objectId && !selectedObject?.html && !selectedObjects.length) throw new Error('patch_design_object requires the selected object id or selected object HTML');
  const sourceInline = normalizedInput.reinterpretAsset === true || normalizedInput.redrawAsset === true
    ? null
    : inlineSelectedSvgAsset(api, slug, normalizedInput, selectedObject);
  const useInlineSource = !!sourceInline && normalizedInput.useSelectedSvgAsset !== false && (
    ctx.designContext?.selectedObjectNeedsAssetLookup === true ||
    normalizedInput.useSelectedSvgAsset === true ||
    normalizedInput.inlineSelectedSvg === true ||
    !!normalizedInput.assetId ||
    !!normalizedInput.sourceAssetId ||
    /^<svg\b/i.test(replacementHtml) ||
    (String(selectedObject.tagName || '').toLowerCase() === 'img' && /\.svg(?:[?#]|$)/i.test(selectedObjectAssetRef(normalizedInput, selectedObject)))
  );
  const effectiveReplacementHtml = hasStylePatch && (useInlineSource || replacementHtml)
    ? patchFirstTagStyle(useInlineSource ? sourceInline.html : replacementHtml, stylePatch)
    : (useInlineSource ? sourceInline.html : replacementHtml);
  if (!effectiveReplacementHtml && !hasCodeOnlyPatch && !objectPatches.length && !hasStylePatch) throw new Error('patch_design_object requires replacementHtml, objectPatches, stylePatch, or css/js for the selected object');
  if (selectedObjects.length > 1 && effectiveReplacementHtml && !objectPatches.length) {
    throw new Error('patch_design_object received multiple selected objects with one replacementHtml. Use objectPatches for per-object replacements, or provide css/js that targets the selected object ids/classes.');
  }
  if (!useInlineSource && replacementHtml && /<\s*(?:html|body)\b|data-spore-artboard-id|spore-grapes-board/i.test(replacementHtml)) {
    throw new Error('patch_design_object replacementHtml must be one selected object fragment, not a full board or full document');
  }
  const baseHtml = String(normalizedInput.artboardHtml || slot.artboardHtml || existingArtboard.html || '').trim();
  const replacement = effectiveReplacementHtml || String(selectedObject.html || '').trim();
  const replaced = objectPatches.length
    ? replaceSelectedObjectsHtml(baseHtml, selectedObjects.length ? selectedObjects : [selectedObject].filter(Boolean), objectPatches)
    : (effectiveReplacementHtml
      ? replaceSelectedObjectHtml(baseHtml, selectedObject, replacement)
      : (hasStylePatch
        ? applySelectedObjectStylePatch(baseHtml, selectedObject, stylePatch)
        : { ok: true, html: baseHtml, method: selectedObjects.length > 1 ? 'append-multi-object-code' : 'append-object-code' }));
  if (!replaced.ok) throw new Error(`patch_design_object could not target the selected object: ${replaced.reason}`);
  const patchedHtml = appendObjectPatchCode(normalizeFullViewArtboardHtml(replaced.html), normalizedInput, artboardId, selectedObject.objectId);
  const inlineSourceAssetId = useInlineSource ? sourceInline?.asset?.id : null;
  const inlineSourceAssetUrl = useInlineSource ? sourceInline?.publicUrl : '';
  const objectSourceAssetIds = Array.from(new Set([
    ...normalizeStringList(existingArtboard.sourceAssetIds),
    ...normalizeStringList(normalizedInput.sourceAssetIds),
    inlineSourceAssetId,
  ].filter(Boolean)));
  const artifactSourceAssetIds = Array.from(new Set([
    ...normalizeStringList(current?.artifact?.metadata?.sourceAssetIds),
    ...normalizeStringList(normalizedInput.sourceAssetIds),
    inlineSourceAssetId,
  ].filter(Boolean)));
  const objectPatchMetadata = {
    artboardId,
    objectId: selectedObject.objectId || null,
    objectIds: selectedObjects.map(object => object.objectId || object.attributes?.id).filter(Boolean),
    method: replaced.method,
    inlinedSourceSvg: !!useInlineSource,
    sourceAssetId: inlineSourceAssetId || null,
    sourceAssetUrl: inlineSourceAssetUrl || '',
    dotClass: useInlineSource ? (sourceInline?.dotClass || '') : '',
  };
  return {
    ...patchDesignBoard(api, slug, {
      artifactId,
      artboards: [{
        id: artboardId,
        title: normalizedInput.title || existingArtboard.title || artboardId,
        summary: normalizedInput.summary || existingArtboard.summary || '',
        html: patchedHtml,
        width: normalizedInput.width || slot.width || existingArtboard.width,
        height: normalizedInput.height || slot.height || existingArtboard.height,
        aspectRatio: normalizedInput.aspectRatio || normalizedInput.artboardAspectRatio || existingArtboard.aspectRatio,
        sourceAssetIds: objectSourceAssetIds,
        toolkitLibraries: normalizedInput.toolkitLibraries || existingArtboard.toolkitLibraries || [],
      }],
      sourceAssetIds: artifactSourceAssetIds,
      toolkitLibraries: normalizedInput.toolkitLibraries || current?.artifact?.metadata?.toolkitLibraries || [],
      metadata: {
        ...plainObject(normalizedInput.metadata),
        objectPatch: objectPatchMetadata,
      },
      changeSummary: normalizedInput.changeSummary || `Patched object ${selectedObject.objectId || selectedObject.label || 'selection'} in artboard ${artboardId}`,
    }, {
      ...ctx,
      designContext: {
        ...(ctx.designContext || {}),
        selectedSlotAction: 'object-edit',
        selectedObject,
      },
    }),
    objectPatch: {
      ...objectPatchMetadata,
    },
    instructions: 'Object patch saved. Verify the same artifact/version before final delivery; do not redraft the full board for this object edit.',
  };
}

function createLiveDraftBoard(api, slug, bundle, specs = [], input = {}, runId = '', targetArtifactId = '') {
  const existing = targetArtifactId ? latestBoardVersion(api, slug, targetArtifactId) : null;
  const existingArtboards = existing?.version?.projectJson
    ? artboardsFromProjectData(existing.version.projectJson)
    : normalizeDesignArtboards(existing?.artifact?.metadata?.artboards || [], input);
  const initialArtboards = liveDraftInitialArtboards(existingArtboards, specs, input, targetArtifactId);
  const replaceArtboards = input.replaceArtboards === true ||
    shouldReplaceLiveDraftSlots(api, slug, targetArtifactId || '', specs, input, input.continuityReference) ||
    !targetArtifactId ||
    !existingArtboards.length;
  const artboards = replaceArtboards ? initialArtboards : mergeDesignArtboards(existingArtboards, initialArtboards, input);
  return saveArtifact(api, slug, {
    ...liveBoardBaseInput(bundle, input, runId),
    artifactId: targetArtifactId || undefined,
    artboards,
    sourceAssetIds: [],
    toolkitLibraries: input.toolkitLibraries || [],
    changeSummary: targetArtifactId ? 'Prepared selected board for live artboard drafting.' : 'Created live design board.',
  }, {
    updateLatestLiveDraft: !!targetArtifactId,
    draftRunId: runId,
    changeSummary: targetArtifactId ? 'Prepared selected board for live artboard drafting.' : 'Created live design board.',
  });
}

function patchLiveDraftBoardArtboard(api, slug, bundle, liveArtifactId, specs = [], input = {}, runId = '', draftedSlot = {}, index = 0) {
  const current = latestBoardVersion(api, slug, liveArtifactId);
  const currentArtboards = current?.version?.projectJson
    ? artboardsFromProjectData(current.version.projectJson)
    : normalizeDesignArtboards(current?.artifact?.metadata?.artboards || [], input);
  const artboard = draftSlotAsArtboard(draftedSlot, input);
  const sourceAssetIds = Array.from(new Set([
    ...normalizeStringList(current?.artifact?.metadata?.sourceAssetIds),
    ...renderedSourceAssetIds(api, slug, draftedSlot.sourceAssetIds, {
      html: slotHtmlWithInlineCode(draftedSlot),
      css: '',
      js: '',
      requiredAssetIds: [
        ...normalizeStringList(draftedSlot.requiredAssetIds),
        ...normalizeStringList(input.requiredSourceAssetIds || input.exactSourceAssetIds),
        ...normalizeStringList(input.sourceAssetIds),
      ],
    }),
  ]));
  const toolkitLibraries = Array.from(new Set([
    ...normalizeToolkitLibraries(current?.artifact?.metadata?.toolkitLibraries || []),
    ...normalizeToolkitLibraries(draftedSlot.toolkitLibraries || []),
  ]));
  return saveArtifact(api, slug, {
    ...liveBoardBaseInput(bundle, input, runId),
    artifactId: liveArtifactId,
    artboards: mergeDesignArtboards(currentArtboards, [artboard], input),
    sourceAssetIds,
    toolkitLibraries,
    metadata: {
      ...liveBoardBaseInput(bundle, input, runId).metadata,
      liveDraft: true,
      draftRunId: runId,
      draftStatus: 'running',
      updatedSlotId: artboard.id,
      updatedArtboardId: artboard.id,
    },
    changeSummary: `Updated live draft artboard ${artboard.id || index + 1}.`,
  }, {
    updateLatestLiveDraft: true,
    draftRunId: runId,
    changeSummary: `Updated live draft artboard ${artboard.id || index + 1}.`,
  });
}

function finalizeLiveDraftBoardStatus(api, slug, artifactId, status = 'complete', details = {}) {
  return finalizeLiveDraftArtifactStatus(api, slug, artifactId, status, details);
}

function artboardDraftInspectionState(artboard = {}) {
  const html = [
    artboard.html,
    artboard.svg,
    ...(Array.isArray(artboard.objects) ? artboard.objects.map(object => [object.html, object.svg, object.text].filter(Boolean).join(' ')) : []),
  ].filter(Boolean).join('\n');
  const title = String(artboard.title || '');
  const summary = String(artboard.summary || '');
  if (/data-live-draft=["']failed["']/i.test(html) || /^\s*[A-Z]{1,3}\d{1,2}\s+failed\b/i.test(title)) return 'failed';
  if (/data-live-draft=["']pending["']/i.test(html) || /drafting as part of|drafting in parallel|this slot will fill/i.test(summary)) return 'pending';
  return 'complete';
}

function boardObjectInspectionSummary(object = {}, index = 0, opts = {}) {
  const includeCode = opts.includeCode === true;
  const maxPreview = boundedInt(opts.maxPreview, 120, 2000) || 520;
  const html = String(object.html || object.svg || object.text || '').trim();
  const summary = {
    id: object.id || `object-${index + 1}`,
    type: object.type || 'html',
    label: object.label || object.alt || object.id || '',
    style: {
      left: object.style?.left ?? null,
      top: object.style?.top ?? null,
      width: object.style?.width ?? null,
      height: object.style?.height ?? null,
    },
    src: object.src || '',
    htmlChars: html.length,
    cssChars: String(object.css || '').length,
    jsChars: String(object.js || '').length,
    preview: truncateText(html.replace(/\s+/g, ' '), maxPreview),
  };
  if (includeCode) {
    summary.html = truncateText(String(object.html || object.svg || object.text || ''), Math.max(1000, maxPreview * 3));
    if (object.css) summary.css = truncateText(object.css, Math.max(600, maxPreview * 2));
    if (object.js) summary.js = truncateText(object.js, Math.max(600, maxPreview * 2));
  }
  return summary;
}

function compactArtboardInspection(artboard = {}, opts = {}) {
  const includeObjects = opts.includeObjects !== false;
  const includeCode = opts.includeCode === true;
  const objectLimit = boundedInt(opts.objectLimit, 1, 40) || (includeCode ? 12 : 8);
  const html = String(artboard.html || '').trim();
  const css = String(artboard.css || '').trim();
  const js = String(artboard.js || '').trim();
  const out = {
    id: artboard.id,
    title: artboard.title,
    summary: artboard.summary,
    status: artboardDraftInspectionState(artboard),
    aspectRatio: artboard.aspectRatio,
    fit: artboard.fit,
    width: artboard.width,
    height: artboard.height,
    mode: artboard.mode,
    objectCount: artboard.objects?.length || 0,
    sourceAssetIds: artboard.sourceAssetIds || [],
    requiredAssetIds: artboard.requiredAssetIds || [],
    toolkitLibraries: artboard.toolkitLibraries || [],
    htmlChars: html.length,
    cssChars: css.length,
    jsChars: js.length,
  };
  if (html && !includeCode) out.htmlPreview = truncateText(html.replace(/\s+/g, ' '), 520);
  if (includeObjects) {
    out.objects = (artboard.objects || []).slice(0, objectLimit).map((object, index) => boardObjectInspectionSummary(object, index, {
      includeCode,
      maxPreview: includeCode ? 1200 : 520,
    }));
    out.objectsTruncated = (artboard.objects || []).length > objectLimit;
  }
  if (includeCode) {
    out.html = truncateText(html, opts.codeMax || 8000);
    if (css) out.css = truncateText(css, Math.max(2000, Math.floor((opts.codeMax || 8000) * 0.35)));
    if (js) out.js = truncateText(js, Math.max(2000, Math.floor((opts.codeMax || 8000) * 0.35)));
  }
  return out;
}

function inspectDesignBoard(api, slug, input = {}, ctx = {}) {
  const bundle = readProjectBundle(api, slug);
  if (!bundle) throw new Error('Project not found');
  const ref = latestArtifactVersionRef(bundle, input.artifactId, input.versionId);
  if (!ref) throw new Error('No design board found');
  const metadata = { ...(ref.artifact.metadata || {}), ...(ref.version?.metadata || {}) };
  const projectJson = ref.version?.projectJson || normalizeGrapesProjectData({
    title: ref.artifact.title,
    summary: ref.artifact.summary || ref.version.summary,
    layoutMode: ref.artifact.layoutMode,
    artboards: metadata.artboards || metadata.slots || [],
  });
  const artboards = artboardsFromProjectData(projectJson);
  const detail = String(input.detail || '').trim().toLowerCase();
  const selectedArtboardId = normalizeSlotId(input.artboardId || input.slotId || input.selectedArtboardId || '');
  const wantsProjectJson = input.includeProjectJson === true || detail === 'project_json' || detail === 'full';
  const wantsArtboard = !!selectedArtboardId || detail === 'artboard' || detail === 'full';
  const budget = routedDesignModelBudget(api, ctx, input, {
    minChars: wantsArtboard ? 5000 : 2500,
    maxChars: wantsProjectJson ? 20000 : (wantsArtboard ? 14000 : 9000),
  });
  const selectedArtboard = selectedArtboardId
    ? artboards.find(artboard => normalizeSlotId(artboard.id) === selectedArtboardId)
    : (wantsArtboard && artboards.length === 1 ? artboards[0] : null);
  const counts = {
    complete: artboards.filter(artboard => artboardDraftInspectionState(artboard) === 'complete').length,
    pending: artboards.filter(artboard => artboardDraftInspectionState(artboard) === 'pending').length,
    failed: artboards.filter(artboard => artboardDraftInspectionState(artboard) === 'failed').length,
  };
  const result = {
    ok: true,
    artifactId: ref.artifactId,
    versionId: ref.versionId,
    title: ref.artifact.title,
    summary: ref.artifact.summary || ref.version.summary || '',
    engine: DESIGN_ENGINE_GRAPES,
    layoutMode: ref.artifact.layoutMode || projectJson.spore?.board?.layoutMode || 'options',
    draftStatus: metadata.draftStatus || '',
    artboardCount: artboards.length,
    counts,
    artboards: artboards.map(artboard => compactArtboardInspection(artboard, {
      includeObjects: false,
    })),
    selectedArtboard: selectedArtboard ? compactArtboardInspection(selectedArtboard, {
      includeObjects: true,
      includeCode: input.includeHtml === true || detail === 'artboard' || detail === 'full',
      codeMax: Math.max(3000, Math.floor(budget.maxChars * 0.55)),
    }) : null,
    projectJsonAvailable: true,
    projectJsonIncluded: false,
    budget,
    usage: {
      focusedRepair: 'For a repair or selected edit, inspect one artboard with detail:"artboard" and artboardId, then call draft_design_board or patch_design_board for only that artboard id.',
      projectJson: 'Project JSON is omitted by default to keep repair context small. Request includeProjectJson:true only for debugging, not ordinary design edits.',
    },
  };
  const projectJsonText = JSON.stringify(projectJson);
  if (wantsProjectJson || projectJsonText.length <= budget.maxChars) {
    if (projectJsonText.length <= budget.maxChars) {
      result.projectJson = projectJson;
      result.projectJsonIncluded = true;
    } else if (wantsProjectJson) {
      result.projectJsonPreview = truncateText(projectJsonText, budget.maxChars);
      result.projectJsonTruncated = true;
    }
  }
  if (!result.projectJson && !wantsProjectJson) {
    const compactProjectJson = {
      schemaVersion: projectJson.schemaVersion || DESIGN_BOARD_SCHEMA_VERSION,
      engine: DESIGN_ENGINE_GRAPES,
      spore: {
        engine: DESIGN_ENGINE_GRAPES,
        schemaVersion: DESIGN_BOARD_SCHEMA_VERSION,
        board: projectJson.spore?.board || {
          id: 'board',
          title: ref.artifact.title,
          summary: ref.artifact.summary || ref.version.summary || '',
          layoutMode: ref.artifact.layoutMode || 'options',
        },
        artboards,
      },
    };
    const compactText = JSON.stringify(compactProjectJson);
    if (compactText.length <= Math.max(24000, budget.maxChars * 3)) {
      result.projectJson = compactProjectJson;
      result.projectJsonIncluded = true;
      result.projectJsonCompact = true;
    }
  }
  return {
    ...result,
  };
}

function selectedArtboardScopeId(ctx = {}) {
  const designContext = plainObject(ctx.designContext);
  if (designContext.selectedObjectEdit === true || designContext.selectedSlotAction === 'object-edit') return '';
  if (designContext.selectedArtboardEdit !== true) return '';
  return normalizeSlotId(
    designContext.selectedArtboardId ||
    designContext.selectedSlotId ||
    designContext.selectedSlot?.artboardId ||
    designContext.selectedSlot?.slotId,
  );
}

function selectedArtboardScopeFallback(input = {}, ctx = {}, artboardId = '') {
  const slot = plainObject(ctx.designContext?.selectedSlot);
  const request = truncateText(
    input.request ||
    input.sharedBrief ||
    input.intent ||
    input.instructions ||
    input.changeSummary ||
    'the current selected-artboard edit',
    700,
  );
  return {
    id: artboardId,
    artboardId,
    slotId: artboardId,
    title: slot.title || input.title || artboardId,
    summary: slot.summary || '',
    direction: `Revise only selected artboard ${artboardId} for this direct edit: ${request}. Do not change sibling artboards.`,
    aspectRatio: input.artboardAspectRatio || input.slotAspectRatio || slot.aspectRatio,
    fit: input.artboardFit || input.slotFit || slot.fit,
  };
}

function normalizeScopedArtboardItemId(item = '') {
  if (typeof item === 'string') return normalizeSlotId(item);
  return normalizeSlotId(item.id || item.artboardId || item.slotId || item.label);
}

function filterSelectedArtboardItems(value = null, artboardId = '', fallback = null, opts = {}) {
  const items = normalizeArtboardInputCollection(value);
  if (!items.length) return { used: false, items: [] };
  const scoped = items
    .filter(item => normalizeScopedArtboardItemId(item) === artboardId)
    .map(item => ({ ...item, id: artboardId, artboardId, slotId: artboardId }));
  if (scoped.length) return { used: true, items: scoped };
  if (opts.throwOnMismatch) {
    const ids = items.map(item => normalizeScopedArtboardItemId(item) || '(unlabeled)').join(', ');
    throw new Error(`Selected artboard edit is scoped to ${artboardId}; refusing to update sibling artboards ${ids}.`);
  }
  return { used: true, items: fallback ? [fallback] : [] };
}

function applySelectedArtboardDraftScope(input = {}, ctx = {}) {
  const artboardId = selectedArtboardScopeId(ctx);
  if (!artboardId) return input;
  const slot = plainObject(ctx.designContext?.selectedSlot);
  const artifactId = String(input.artifactId || input.targetArtifactId || input.currentArtifactId || slot.artifactId || ctx.designContext?.currentArtifactId || '').trim();
  const fallback = selectedArtboardScopeFallback(input, ctx, artboardId);
  const next = {
    ...input,
    artifactId: artifactId || input.artifactId,
    targetArtifactId: input.targetArtifactId || artifactId || undefined,
    currentArtifactId: input.currentArtifactId || artifactId || undefined,
    selectedSlotId: artboardId,
    selectedArtboardId: artboardId,
    sourceArtboardId: input.sourceArtboardId || input.sourceSlotId || artboardId,
    referenceArtboardId: input.referenceArtboardId || input.referenceSlotId || artboardId,
    styleSourceArtboardId: input.styleSourceArtboardId || input.styleSourceSlotId || artboardId,
    sourceSlotId: input.sourceSlotId || input.sourceArtboardId || artboardId,
    referenceSlotId: input.referenceSlotId || input.referenceArtboardId || artboardId,
    styleSourceSlotId: input.styleSourceSlotId || input.styleSourceArtboardId || artboardId,
    repairArtboardIds: [artboardId],
    affectedArtboardIds: [artboardId],
    repairSlotIds: [artboardId],
    affectedSlotIds: [artboardId],
    count: 1,
    createNewArtifact: false,
    newArtifact: false,
    replaceArtboards: false,
    replaceSlots: false,
    metadata: {
      ...plainObject(input.metadata),
      selectedArtboardScopedEdit: true,
      scopedArtboardId: artboardId,
    },
  };
  let usedStructuredInput = false;
  for (const key of ['artboards', 'repairArtboards', 'slots', 'repairSlots']) {
    const filtered = filterSelectedArtboardItems(input[key], artboardId, fallback);
    if (filtered.used) {
      next[key] = filtered.items;
      usedStructuredInput = true;
    }
  }
  if (!usedStructuredInput) {
    next.repairArtboards = [fallback];
    next.slots = [fallback];
  }
  return next;
}

function applySelectedArtboardPatchScope(input = {}, ctx = {}) {
  const artboardId = selectedArtboardScopeId(ctx);
  if (!artboardId) return input;
  const slot = plainObject(ctx.designContext?.selectedSlot);
  const artifactId = String(input.artifactId || input.targetArtifactId || input.currentArtifactId || slot.artifactId || ctx.designContext?.currentArtifactId || '').trim();
  const next = {
    ...input,
    artifactId: artifactId || input.artifactId,
    targetArtifactId: input.targetArtifactId || artifactId || undefined,
    currentArtifactId: input.currentArtifactId || artifactId || undefined,
    createNewArtifact: false,
    newArtifact: false,
    replaceArtboards: false,
    replaceSlots: false,
    metadata: {
      ...plainObject(input.metadata),
      selectedArtboardScopedEdit: true,
      scopedArtboardId: artboardId,
    },
  };
  let usedStructuredInput = false;
  for (const key of ['artboards', 'repairArtboards', 'slots', 'repairSlots']) {
    const filtered = filterSelectedArtboardItems(input[key], artboardId, null, { throwOnMismatch: true });
    if (filtered.used) {
      next[key] = filtered.items;
      usedStructuredInput = true;
    }
  }
  if (!usedStructuredInput && String(input.html || input.svg || '').trim() && !input.artboardId && !input.slotId) {
    next.artboardId = artboardId;
    next.slotId = artboardId;
  }
  if (input.artboardId && normalizeSlotId(input.artboardId) !== artboardId) {
    throw new Error(`Selected artboard edit is scoped to ${artboardId}; refusing to patch ${input.artboardId}.`);
  }
  if (input.slotId && normalizeSlotId(input.slotId) !== artboardId) {
    throw new Error(`Selected artboard edit is scoped to ${artboardId}; refusing to patch ${input.slotId}.`);
  }
  return next;
}

function normalizeArtboardInputCollection(value = null) {
  if (Array.isArray(value)) return value;
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).map(([id, raw]) => {
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) return { id, label: id, ...raw };
    return { id, label: id, instructions: String(raw || '') };
  });
}

function normalizeDraftArtboardSpecs(input = {}, existingMetadata = null) {
  const normalized = normalizeSlotWorkerSpecs({
    ...input,
    slots: input.artboards || input.repairArtboards || input.slots || input.repairSlots,
    slotAspectRatio: input.artboardAspectRatio || input.slotAspectRatio,
    slotFit: input.artboardFit || input.slotFit,
    repairSlotIds: input.repairArtboardIds || input.repairSlotIds,
    affectedSlotIds: input.affectedArtboardIds || input.affectedSlotIds,
    sourceSlotId: input.sourceArtboardId || input.sourceSlotId,
    referenceSlotId: input.referenceArtboardId || input.referenceSlotId,
    styleSourceSlotId: input.styleSourceArtboardId || input.styleSourceSlotId,
  }, existingMetadata);
  return normalized.map((spec, index) => ({
    ...spec,
    id: normalizeArtboardId(spec.id || spec.artboardId || spec.slotId, index, input),
  }));
}

async function draftDesignBoard(api, slug, input = {}, ctx = {}) {
  input = {
    ...input,
    slotAspectRatio: input.artboardAspectRatio || input.slotAspectRatio,
    slotFit: input.artboardFit || input.slotFit,
    sourceSlotId: input.sourceArtboardId || input.sourceSlotId,
    referenceSlotId: input.referenceArtboardId || input.referenceSlotId,
    styleSourceSlotId: input.styleSourceArtboardId || input.styleSourceSlotId,
    repairSlotIds: input.repairArtboardIds || input.repairSlotIds,
    affectedSlotIds: input.affectedArtboardIds || input.affectedSlotIds,
    repairSlots: input.repairArtboards || input.repairSlots,
    slots: input.artboards || input.repairArtboards || input.slots || input.repairSlots,
  };
  input = applySelectedArtboardDraftScope(input, ctx);
  ensureProjectDerivedReferenceAssets(api, slug);
  const bundle = readProjectBundle(api, slug);
  if (!bundle) throw new Error('Project not found');
  const app = api._appContext || {};
  const tools = app.tools || {};
  const agent = app.agent || tools._agent || null;
  if (!agent?.processMessage) throw new Error('Agent runtime unavailable for draft_design_board');
  const liveDraftEnabledRaw = input.liveArtifact !== false && input.liveDraft !== false;
  const preliminaryTargetArtifactId = liveDraftEnabledRaw ? resolvedArtifactTargetForDraft(input, ctx) : '';
  const preliminaryTargetMetadata = preliminaryTargetArtifactId ? latestArtifactMetadata(api, slug, preliminaryTargetArtifactId) : null;
  let specs = normalizeDraftArtboardSpecs(input, preliminaryTargetMetadata);
  let normalizedInput = normalizeDraftDesignSlotsInput(input, specs);
  const requiredSourceAssetIds = inferRequiredSourceAssetIds(bundle, normalizedInput, { limit: DESIGN_REQUIRED_SOURCE_ASSET_LIMIT });
  if (requiredSourceAssetIds.length) {
    normalizedInput = {
      ...normalizedInput,
      sourceAssetIds: Array.from(new Set([...normalizeStringList(normalizedInput.sourceAssetIds), ...requiredSourceAssetIds])),
      requiredSourceAssetIds,
      metadata: { ...plainObject(normalizedInput.metadata), requiredSourceAssetIds },
    };
    specs = specs.map(spec => ({
      ...spec,
      requiredAssetIds: Array.from(new Set([...normalizeStringList(spec.requiredAssetIds), ...requiredSourceAssetIds])),
    }));
  }
  const savedPageReferenceAssetIds = inferSavedPageReferenceAssetIds(bundle, normalizedInput, { limit: 2 });
  if (savedPageReferenceAssetIds.length) {
    normalizedInput = {
      ...normalizedInput,
      referenceAssetIds: Array.from(new Set([...normalizeStringList(normalizedInput.referenceAssetIds), ...savedPageReferenceAssetIds])),
      metadata: {
        ...plainObject(normalizedInput.metadata),
        referenceAssetIds: Array.from(new Set([...normalizeStringList(normalizedInput.referenceAssetIds), ...savedPageReferenceAssetIds])),
      },
    };
    specs = specs.map(spec => ({
      ...spec,
      requiredAssetIds: Array.from(new Set([...normalizeStringList(spec.requiredAssetIds), ...savedPageReferenceAssetIds])),
    }));
  }
  if (savedPageReferenceAssetIds.length && requestMentionsSavedPageReference(normalizedInput)) {
    const hasWorkerMaxToolCalls = Object.prototype.hasOwnProperty.call(normalizedInput, 'workerMaxToolCalls');
    const hasWorkerMaxIterations = Object.prototype.hasOwnProperty.call(normalizedInput, 'workerMaxIterations');
    const hasWorkerTimeoutMs = Object.prototype.hasOwnProperty.call(normalizedInput, 'workerTimeoutMs');
    normalizedInput = {
      ...normalizedInput,
      workerMaxToolCalls: hasWorkerMaxToolCalls ? normalizedInput.workerMaxToolCalls : 2,
      workerMaxIterations: hasWorkerMaxIterations ? normalizedInput.workerMaxIterations : 8,
      workerTimeoutMs: hasWorkerTimeoutMs ? normalizedInput.workerTimeoutMs : 240000,
      metadata: {
        ...plainObject(normalizedInput.metadata),
        savedPageRecreation: true,
        workerMaxToolCalls: hasWorkerMaxToolCalls ? normalizedInput.workerMaxToolCalls : 2,
        workerMaxIterations: hasWorkerMaxIterations ? normalizedInput.workerMaxIterations : 8,
      },
    };
  }
  const runId = hash(`${slug}:${Date.now()}:${crypto.randomUUID()}`, 10);
  const workerBudget = normalizeSlotWorkerBudget(normalizedInput);
  const liveDraftEnabled = normalizedInput.liveArtifact !== false && normalizedInput.liveDraft !== false;
  const targetArtifactId = liveDraftEnabled ? resolvedArtifactTargetForDraft(normalizedInput, ctx) : '';
  const preserveExistingOnWorkerFailure = !!targetArtifactId;
  const continuityReference = liveDraftEnabled ? designContinuityReference(api, slug, targetArtifactId, normalizedInput, ctx) : null;
  const executionMode = inferDraftExecutionMode(normalizedInput, specs, continuityReference);
  const maxConcurrency = executionMode === 'parallel'
    ? Math.max(1, Math.min(boundedInt(normalizedInput.maxConcurrency, 1, 8) || 5, specs.length))
    : 1;
  const draftInput = {
    ...normalizedInput,
    ...(continuityReference ? { continuityReference } : {}),
    executionMode,
    resolvedExecutionMode: executionMode,
  };
  const shouldEmitStatus = createDesignStatusFilter({ minMs: 5000 });
  const emitStatus = typeof ctx.onStatus === 'function'
    ? (event) => {
      try {
        const safe = {
          tool: 'draft_design_board',
          runId,
          total: specs.length,
          executionMode,
          workerTimeoutMs: workerBudget.timeoutMs,
          workerMaxIterations: workerBudget.maxIterations,
          workerMaxToolCalls: workerBudget.maxToolCalls,
          ...event,
        };
        if (!shouldEmitStatus(safe)) return;
        ctx.onStatus(safe);
      } catch {}
    }
    : null;
  let completedWorkers = 0;
  let failedWorkers = 0;
  let liveSaved = null;
  emitStatus?.({
    type: 'design_board_start',
    executionMode,
    count: specs.length,
    completed: completedWorkers,
    failed: failedWorkers,
    detail: executionMode === 'parallel'
      ? `Drafting ${specs.length} artboard${specs.length === 1 ? '' : 's'} with up to ${maxConcurrency} workers.`
      : `Drafting ${specs.length} dependent artboard${specs.length === 1 ? '' : 's'} with one ${executionMode} worker.`,
  });
  if (liveDraftEnabled) {
    try {
      liveSaved = createLiveDraftBoard(api, slug, bundle, specs, draftInput, runId, targetArtifactId);
      emitStatus?.({
        type: targetArtifactId ? 'design_live_board_attached' : 'design_live_board_created',
        ...liveArtifactStatus(liveSaved),
        completed: completedWorkers,
        failed: failedWorkers,
        detail: targetArtifactId
          ? `Selected board is being updated live with ${specs.length} artboard${specs.length === 1 ? '' : 's'}.`
          : `Live Grapes board created with ${specs.length} placeholder artboard${specs.length === 1 ? '' : 's'}.`,
      });
    } catch (e) {
      emitStatus?.({
        type: 'design_live_board_failed',
        completed: completedWorkers,
        failed: failedWorkers,
        error: e.message || String(e),
        detail: 'Could not create the live Grapes board; workers will still return artboard JSON.',
      });
    }
  }
  const baseWorkerTools = ['graph_query', 'inspect_design_asset', 'inspect_design_toolkit', 'design_code_overview', 'search_design_symbols', 'get_design_code_snippet'];
  const runOne = async (spec, index) => {
    const workerTools = new Set(baseWorkerTools);
    if (spec.allowImageGeneration || draftInput.allowImageGeneration) workerTools.add('generate_design_image');
    if (spec.allowTracing || draftInput.allowTracing) workerTools.add('trace_design_image');
    const title = spec.title || spec.direction || spec.id;
    const startedAt = Date.now();
    try {
      emitStatus?.({
        type: 'design_artboard_worker_start',
        artboardId: spec.id,
        slotId: spec.id,
        index: index + 1,
        title,
        completed: completedWorkers,
        failed: failedWorkers,
        detail: `Worker ${spec.id} started: ${String(title || '').slice(0, 120)}`,
      });
      const result = await runSlotWorker(agent, {
        content: slotWorkerPrompt(api, slug, bundle, spec, {
          ...draftInput,
          workerMaxIterations: workerBudget.maxIterations,
          workerMaxToolCalls: workerBudget.maxToolCalls,
        }),
        messageContent: slotWorkerRecallQuery(slug, bundle, spec, draftInput),
        channelId: `design-worker:${slug}`,
        channelName: `design worker:${bundle.project.name}`,
        sessionKey: `design-worker:${slug}:${runId}:${spec.id}`,
        userId: 'spore-design-worker',
        userName: 'Persona Design Worker',
        userRole: 'worker',
        trigger: 'dm',
        platform: 'web',
        isDm: true,
        promptMode: 'design_worker',
        allowedTools: [...workerTools],
        maxIterations: workerBudget.maxIterations,
        rawToolMarkupRepairLimit: 0,
        suppressLearning: true,
        onStatus: event => {
          if (!emitStatus) return;
          const type = event?.type || event?.status || 'status';
          if (!['heartbeat', 'thinking', 'thinking_start', 'thinking_done', 'tool_exec_start', 'tool_exec_done', 'api_retry', 'tool_turn_limit_reached'].includes(type)) return;
          emitStatus({
            ...publicStatusEvent(event),
            type: 'design_artboard_worker_progress',
            artboardId: spec.id,
            slotId: spec.id,
            index: index + 1,
            title,
            completed: completedWorkers,
            failed: failedWorkers,
          });
        },
        memoryEnvelope: designMemoryEnvelope(api, bundle.project),
        designContext: {
          projectSlug: slug,
          projectName: bundle.project.name,
          designKbSlug: DESIGN_KB_SLUG,
          workerRole: 'artboard-drafter',
          assignedArtboardId: spec.id,
          assignedSlotId: spec.id,
          workerMaxToolCalls: workerBudget.maxToolCalls,
        },
        modelRoutingOverride: ctx.modelRoutingOverride || null,
      }, workerBudget.timeoutMs);
      if (result?.skipped) throw new Error('worker session was skipped');
      const rawWorkerText = result?.text || '';
      let payload;
      try {
        payload = extractJsonPayload(rawWorkerText);
      } catch (parseError) {
        payload = fallbackSlotPayloadFromRawHtml(rawWorkerText, spec, index);
        if (!payload) throw parseError;
      }
      const payloadItems = Array.isArray(payload?.artboards) ? payload.artboards : (Array.isArray(payload?.slots) ? payload.slots : (Array.isArray(payload) ? payload : []));
      const payloadItem = payloadItems.length
        ? (payloadItems.find(item => normalizeSlotId(item?.artboardId || item?.slotId || item?.id) === normalizeSlotId(spec.id)) || payloadItems[0])
        : payload;
      let draftedSlot = normalizeDraftSlotPayload(payloadItem, spec, index);
      draftedSlot = repairSavedPageSurfaceAliases(api, slug, bundle, draftedSlot, draftInput);
      if (liveSaved?.artifact?.id) {
        liveSaved = patchLiveDraftBoardArtboard(api, slug, bundle, liveSaved.artifact.id, specs, draftInput, runId, draftedSlot, index);
        emitStatus?.({
          type: 'design_artboard_updated',
          artboardId: draftedSlot.id,
          slotId: draftedSlot.id,
          index: index + 1,
          ...liveArtifactStatus(liveSaved),
          completed: completedWorkers,
          failed: failedWorkers,
          detail: `Board updated with artboard ${draftedSlot.id}.`,
        });
      }
      completedWorkers += 1;
      emitStatus?.({
        type: 'design_artboard_worker_done',
        artboardId: draftedSlot.id,
        slotId: draftedSlot.id,
        index: index + 1,
        title,
        durationMs: Date.now() - startedAt,
        completed: completedWorkers,
        failed: failedWorkers,
        detail: `Worker returned artboard draft ${draftedSlot.id}.`,
      });
      return { ok: true, slot: draftedSlot, usage: result?.usage || null, toolUsage: result?.toolUsage || null };
    } catch (e) {
      const failureMessage = e.message || String(e);
      if (liveSaved?.artifact?.id && !preserveExistingOnWorkerFailure) {
        try {
          liveSaved = patchLiveDraftBoardArtboard(api, slug, bundle, liveSaved.artifact.id, specs, draftInput, runId, liveDraftFailedSlot(spec, index, draftInput, failureMessage), index);
        } catch {}
      }
      failedWorkers += 1;
      emitStatus?.({
        type: 'design_artboard_worker_failed',
        artboardId: spec.id,
        slotId: spec.id,
        index: index + 1,
        title,
        durationMs: Date.now() - startedAt,
        completed: completedWorkers,
        failed: failedWorkers,
        error: failureMessage,
        detail: `Worker ${spec.id} failed.`,
      });
      return { ok: false, slotId: spec.id, title, error: failureMessage };
    }
  };

  let results;
  if (executionMode === 'parallel') {
    results = await mapWithConcurrency(specs, maxConcurrency, runOne);
  } else {
    try {
      const batch = await runSlotBatchWorker(agent, api, slug, bundle, specs, draftInput, {
        workerBudget,
        emitStatus,
        runId,
        modelRoutingOverride: ctx.modelRoutingOverride || null,
      });
      results = [];
      const returned = new Set();
      for (const [index, rawDraftedSlot] of batch.slots.entries()) {
        const draftedSlot = repairSavedPageSurfaceAliases(api, slug, bundle, rawDraftedSlot, draftInput);
        returned.add(normalizeSlotId(draftedSlot.id || draftedSlot.slotId));
        if (liveSaved?.artifact?.id) {
          liveSaved = patchLiveDraftBoardArtboard(api, slug, bundle, liveSaved.artifact.id, specs, draftInput, runId, draftedSlot, index);
          emitStatus?.({
            type: 'design_artboard_updated',
            artboardId: draftedSlot.id,
            slotId: draftedSlot.id,
            index: index + 1,
            executionMode,
            ...liveArtifactStatus(liveSaved),
            completed: completedWorkers,
            failed: failedWorkers,
            detail: `Board updated with artboard ${draftedSlot.id}.`,
          });
        }
        completedWorkers += 1;
        emitStatus?.({
          type: 'design_artboard_worker_done',
          artboardId: draftedSlot.id,
          slotId: draftedSlot.id,
          index: index + 1,
          executionMode,
          durationMs: batch.durationMs,
          completed: completedWorkers,
          failed: failedWorkers,
          detail: `Worker returned artboard draft ${draftedSlot.id}.`,
        });
        results.push({ ok: true, slot: draftedSlot, usage: batch.usage || null, toolUsage: batch.toolUsage || null });
      }
      for (const failed of batch.failedSlots || []) {
        const id = normalizeSlotId(failed.slotId || failed.id);
        if (id && returned.has(id)) continue;
        failedWorkers += 1;
        results.push({ ok: false, slotId: id || failed.id, title: failed.title || id, error: failed.error || 'batch worker did not return a usable artboard' });
      }
    } catch (e) {
      results = specs.map((spec, index) => {
        const failureMessage = e.message || String(e);
        if (liveSaved?.artifact?.id && !preserveExistingOnWorkerFailure) {
          try {
            liveSaved = patchLiveDraftBoardArtboard(api, slug, bundle, liveSaved.artifact.id, specs, draftInput, runId, liveDraftFailedSlot(spec, index, draftInput, failureMessage), index);
          } catch {}
        }
        failedWorkers += 1;
        return { ok: false, slotId: spec.id, title: spec.title || spec.direction || spec.id, error: failureMessage };
      });
    }
  }
  const draftedSlots = results.filter(r => r?.ok).map(r => r.slot);
  const failedSlots = results.filter(r => !r?.ok).map(r => ({ slotId: r.slotId, artboardId: r.slotId, title: r.title, error: r.error }));
  if (liveSaved?.artifact?.id) {
    const status = failedSlots.length ? (draftedSlots.length ? 'partial' : 'failed') : 'complete';
    const finalized = finalizeLiveDraftBoardStatus(api, slug, liveSaved.artifact.id, status, {
      completed: draftedSlots.length,
      failed: failedSlots.length,
    });
    if (finalized?.metadata) {
      liveSaved = {
        ...liveSaved,
        artifact: { ...liveSaved.artifact, metadata: finalized.metadata },
        version: liveSaved.version ? { ...liveSaved.version, metadata: finalized.versionMetadata || finalized.metadata } : liveSaved.version,
      };
    }
  }
  emitStatus?.({
    type: 'design_board_done',
    count: specs.length,
    completed: draftedSlots.length,
    failed: failedSlots.length,
    ...liveArtifactStatus(liveSaved),
    detail: `Board drafting finished: ${draftedSlots.length}/${specs.length} complete.`,
  });
  const failedIds = failedSlots.map(slot => slot.slotId).filter(Boolean);
  const includeCode = !liveSaved?.artifact || draftInput.returnArtboardCode === true || draftInput.returnSlotCode === true;
  return {
    ok: failedSlots.length === 0,
    status: failedSlots.length ? (draftedSlots.length ? 'partial' : 'failed') : 'complete',
    runId,
    executionMode,
    requested: specs.length,
    completed: draftedSlots.length,
    failed: failedSlots.length,
    failedArtboardIds: failedIds,
    failedSlotIds: failedIds,
    retryRecommended: failedSlots.length > 0 && draftedSlots.length > 0,
    maxConcurrency,
    workerTimeoutMs: workerBudget.timeoutMs,
    workerMaxIterations: workerBudget.maxIterations,
    workerMaxToolCalls: workerBudget.maxToolCalls,
    targetArtifactId: targetArtifactId || null,
    liveArtifact: liveSaved?.artifact ? {
      artifactId: liveSaved.artifact.id,
      versionId: liveSaved.version?.id || null,
      previewUrl: liveSaved.previewUrl || null,
      title: liveSaved.artifact.title || '',
      status: failedSlots.length ? (draftedSlots.length ? 'partial' : 'failed') : 'complete',
    } : null,
    artboards: draftedSlots.map(slot => draftSlotToolResult(slot, draftInput, includeCode)),
    slots: draftedSlots.map(slot => draftSlotToolResult(slot, draftInput, includeCode)),
    sourceAssetIds: normalizeStringList(liveSaved?.artifact?.metadata?.sourceAssetIds || draftedSlots.flatMap(slot => slot.sourceAssetIds || [])),
    toolkitLibraries: normalizeToolkitLibraries(liveSaved?.artifact?.metadata?.toolkitLibraries || draftedSlots.flatMap(slot => slot.toolkitLibraries || [])),
    failedArtboards: failedSlots,
    failedSlots,
    instructions: [
      liveSaved?.artifact ? `The live Grapes board at artifactId ${liveSaved.artifact.id} already contains the full projectJson; do not call patch_design_board just to copy these artboards into a duplicate board.` : 'Persist successful artboards with patch_design_board if liveArtifact is missing.',
      liveSaved?.artifact ? 'Run verify_design_board on liveArtifact.versionId before final delivery. If it needs revision, patch only affectedArtboards.' : 'Keep board mutation centralized in the orchestrator and run verify_design_board after saving.',
      failedSlots.length ? `failedArtboardIds: ${failedIds.join(', ') || '(unknown)'}. Retry only those artboards through patch_design_board or draft_design_board with repairArtboards against the same artifact.` : '',
    ].filter(Boolean),
  };
}

function patchDesignBoard(api, slug, input = {}, ctx = {}) {
  input = normalizeArtifactToolInput(input);
  input = applySelectedArtboardPatchScope(input, ctx);
  const artifactId = String(input.artifactId || input.targetArtifactId || input.currentArtifactId || ctx.designContext?.currentArtifactId || '').trim();
  const current = artifactId ? latestBoardVersion(api, slug, artifactId) : null;
  if (artifactId && !current) throw new Error(`Board artifact ${artifactId} was not found`);
  const existingArtboards = current?.version?.projectJson
    ? artboardsFromProjectData(current.version.projectJson)
    : normalizeDesignArtboards(current?.artifact?.metadata?.artboards || [], input);
  const artboardInput = normalizeArtboardInputCollection(input.artboards);
  const repairArtboardInput = normalizeArtboardInputCollection(input.repairArtboards);
  const slotInput = normalizeArtboardInputCollection(input.slots);
  const repairSlotInput = normalizeArtboardInputCollection(input.repairSlots);
  const hasStructuredArtboardInput = artboardInput.length || repairArtboardInput.length || slotInput.length || repairSlotInput.length;
  const hasObjectArtboardInput = input.artboards && typeof input.artboards === 'object' && !Array.isArray(input.artboards);
  const hasObjectSlotInput = input.slots && typeof input.slots === 'object' && !Array.isArray(input.slots);
  const structuredItems = [...artboardInput, ...repairArtboardInput, ...slotInput, ...repairSlotInput];
  const instructionsOnlyItems = structuredItems.filter(item => item.instructions && !item.html && !item.svg && !Array.isArray(item.objects));
  if (instructionsOnlyItems.length) {
    throw new Error(`patch_design_board stores supplied preview code only. Every artboard must include html/svg or objects; missing preview code for ${instructionsOnlyItems.map(item => item.id || item.label).join(', ')}. Use draft_design_board for instruction-only artboard requests.`);
  }
  if (!hasStructuredArtboardInput && !hasObjectArtboardInput && !hasObjectSlotInput && String(input.html || '').trim() && looksLikeComparativeDesignBoard(input)) {
    throw new Error('patch_design_board stores supplied board/artboard code only. Comparative, option, state, storyboard, pricing, and flow work must use structured artboards or draft_design_board, not one raw bespoke board.');
  }
  if (artifactId && existingArtboards.length > 1 && String(input.html || '').trim() && !input.artboardId && !input.slotId && !hasStructuredArtboardInput && input.replaceArtboards !== true && input.replaceSlots !== true) {
    throw new Error('patch_design_board cannot replace a multi-artboard Grapes board with an unlabeled raw board. Pass artboardId for a targeted patch, artboards for structured updates, or replaceArtboards:true for an explicit full-board replacement.');
  }
  let rawUpdateItems = [
    ...artboardInput,
    ...repairArtboardInput,
    ...slotInput,
    ...repairSlotInput,
  ];
  const updates = normalizeDesignArtboards(rawUpdateItems, input);
  if (!updates.length && (input.artboardId || input.slotId || input.html || input.objects)) {
    const singleUpdate = {
      id: input.artboardId || input.slotId,
      title: input.title,
      summary: input.summary,
      html: input.html,
      css: input.css,
      js: input.js,
      objects: input.objects,
      aspectRatio: input.aspectRatio || input.artboardAspectRatio,
    };
    rawUpdateItems = [singleUpdate];
    updates.push(...normalizeDesignArtboards([singleUpdate], input));
  }
  if (!updates.length) throw new Error('patch_design_board requires artboards, repairArtboards, or a single artboardId/html/object update');
  for (const artboard of updates) {
    for (const object of artboard.objects || []) {
      const previewHtml = object.html || object.svg || (object.src ? `<img src="${escapeHtml(object.src)}" alt="">` : '');
      validateArtifactContent({ html: previewHtml });
    }
  }
  const replace = input.replaceArtboards === true || input.replaceSlots === true || input.createNewArtifact === true || !existingArtboards.length;
  const artboards = replace ? updates : mergeDesignArtboards(existingArtboards, rawUpdateItems, input);
  const boardDiagnostics = boardRenderabilityDiagnostics({ artboards, css: input.css, js: input.js });
  const scopedPatch = ctx.designContext?.selectedSlotAction === 'object-edit' || ctx.designContext?.selectedObjectEdit === true;
  const updateIds = new Set(updates.map(artboard => normalizeSlotId(artboard.id)).filter(Boolean));
  const boardErrorItems = boardDiagnostics.flatMap(item => (item.errors || []).map(error => ({
    id: normalizeSlotId(item.artboardId || item.slotId),
    error,
  })));
  const boardErrors = (scopedPatch && updateIds.size
    ? boardErrorItems.filter(item => updateIds.has(item.id))
    : boardErrorItems)
    .map(item => `${item.id || 'artboard'}: ${item.error}`);
  if (boardErrors.length) {
    throw new Error(`design board renderability check failed: ${boardErrors.join(' ')}`);
  }
  return slimArtifactToolResult(saveArtifact(api, slug, {
    artifactId: input.createNewArtifact === true ? undefined : artifactId,
    title: input.title || current?.artifact?.title || 'Design board',
    summary: input.summary || current?.artifact?.summary || input.request || '',
    artifactType: input.artifactType || current?.artifact?.artifactType || 'board',
    layoutMode: input.layoutMode || current?.artifact?.layoutMode || input.metadata?.layoutMode || 'options',
    stateCount: input.stateCount ?? current?.artifact?.metadata?.stateCount,
    variantCount: input.variantCount ?? current?.artifact?.metadata?.variantCount,
    canvasTitle: input.canvasTitle || input.title || current?.artifact?.metadata?.canvasTitle || current?.artifact?.title || 'Design board',
    sourceAssetIds: input.sourceAssetIds || current?.artifact?.metadata?.sourceAssetIds || [],
    toolkitLibraries: input.toolkitLibraries || current?.artifact?.metadata?.toolkitLibraries || [],
    artboards,
    metadata: {
      ...stripLiveDraftMetadata(current?.artifact?.metadata || {}),
      ...plainObject(input.metadata),
      engine: DESIGN_ENGINE_GRAPES,
    },
    changeSummary: input.changeSummary || (updates.length === 1 ? `Updated artboard ${updates[0].id}` : `Updated ${updates.length} artboards`),
  }, {
    changeSummary: input.changeSummary || (updates.length === 1 ? `Updated artboard ${updates[0].id}` : `Updated ${updates.length} artboards`),
    skipRenderabilityCheck: scopedPatch,
  }));
}

async function draftDesignSlots(api, slug, input = {}, ctx = {}) {
  const bundle = readProjectBundle(api, slug);
  if (!bundle) throw new Error('Project not found');
  const app = api._appContext || {};
  const tools = app.tools || {};
  const agent = app.agent || tools._agent || null;
  if (!agent?.processMessage) throw new Error('Agent runtime unavailable for draft_design_slots');
  const liveDraftEnabledRaw = input.liveArtifact !== false && input.liveDraft !== false;
  const preliminaryTargetArtifactId = liveDraftEnabledRaw ? resolvedArtifactTargetForDraft(input, ctx) : '';
  const preliminaryTargetMetadata = preliminaryTargetArtifactId ? latestArtifactMetadata(api, slug, preliminaryTargetArtifactId) : null;
  let slots = normalizeSlotWorkerSpecs(input, preliminaryTargetMetadata);
  let normalizedInput = normalizeDraftDesignSlotsInput(input, slots);
  const requiredSourceAssetIds = inferRequiredSourceAssetIds(bundle, normalizedInput, { limit: DESIGN_REQUIRED_SOURCE_ASSET_LIMIT });
  if (requiredSourceAssetIds.length) {
    normalizedInput = {
      ...normalizedInput,
      sourceAssetIds: Array.from(new Set([
        ...normalizeStringList(normalizedInput.sourceAssetIds),
        ...requiredSourceAssetIds,
      ])),
      requiredSourceAssetIds,
      metadata: {
        ...plainObject(normalizedInput.metadata),
        requiredSourceAssetIds,
      },
    };
    slots = slots.map(slot => ({
      ...slot,
      requiredAssetIds: Array.from(new Set([
        ...normalizeStringList(slot.requiredAssetIds),
        ...requiredSourceAssetIds,
      ])),
    }));
  }
  const savedPageReferenceAssetIds = inferSavedPageReferenceAssetIds(bundle, normalizedInput, { limit: 2 });
  if (savedPageReferenceAssetIds.length) {
    normalizedInput = {
      ...normalizedInput,
      referenceAssetIds: Array.from(new Set([
        ...normalizeStringList(normalizedInput.referenceAssetIds),
        ...savedPageReferenceAssetIds,
      ])),
      metadata: {
        ...plainObject(normalizedInput.metadata),
        referenceAssetIds: Array.from(new Set([
          ...normalizeStringList(normalizedInput.referenceAssetIds),
          ...savedPageReferenceAssetIds,
        ])),
      },
    };
    slots = slots.map(slot => ({
      ...slot,
      requiredAssetIds: Array.from(new Set([
        ...normalizeStringList(slot.requiredAssetIds),
        ...savedPageReferenceAssetIds,
      ])),
    }));
  }
  if (savedPageReferenceAssetIds.length && requestMentionsSavedPageReference(normalizedInput)) {
    const hasWorkerMaxToolCalls = Object.prototype.hasOwnProperty.call(normalizedInput, 'workerMaxToolCalls');
    const hasWorkerMaxIterations = Object.prototype.hasOwnProperty.call(normalizedInput, 'workerMaxIterations');
    const hasWorkerTimeoutMs = Object.prototype.hasOwnProperty.call(normalizedInput, 'workerTimeoutMs');
    normalizedInput = {
      ...normalizedInput,
      workerMaxToolCalls: hasWorkerMaxToolCalls ? normalizedInput.workerMaxToolCalls : 2,
      workerMaxIterations: hasWorkerMaxIterations ? normalizedInput.workerMaxIterations : 8,
      workerTimeoutMs: hasWorkerTimeoutMs ? normalizedInput.workerTimeoutMs : 240000,
      metadata: {
        ...plainObject(normalizedInput.metadata),
        savedPageRecreation: true,
        workerMaxToolCalls: hasWorkerMaxToolCalls ? normalizedInput.workerMaxToolCalls : 2,
        workerMaxIterations: hasWorkerMaxIterations ? normalizedInput.workerMaxIterations : 8,
      },
    };
  }
  const runId = hash(`${slug}:${Date.now()}:${crypto.randomUUID()}`, 10);
  const workerBudget = normalizeSlotWorkerBudget(normalizedInput);
  const liveDraftEnabled = normalizedInput.liveArtifact !== false && normalizedInput.liveDraft !== false;
  const targetArtifactId = liveDraftEnabled ? resolvedArtifactTargetForDraft(normalizedInput, ctx) : '';
  const continuityReference = liveDraftEnabled
    ? designContinuityReference(api, slug, targetArtifactId, normalizedInput, ctx)
    : null;
  const executionMode = inferDraftExecutionMode(normalizedInput, slots, continuityReference);
  const maxConcurrency = executionMode === 'parallel'
    ? Math.max(1, Math.min(boundedInt(normalizedInput.maxConcurrency, 1, 8) || 5, slots.length))
    : 1;
  const draftInput = {
    ...normalizedInput,
    ...(continuityReference ? { continuityReference } : {}),
    executionMode,
    resolvedExecutionMode: executionMode,
  };
  const shouldEmitStatus = createDesignStatusFilter({ minMs: 5000 });
  const emitStatus = typeof ctx.onStatus === 'function'
    ? (event) => {
      try {
        const safe = {
          tool: 'draft_design_slots',
          runId,
          total: slots.length,
          executionMode,
          workerTimeoutMs: workerBudget.timeoutMs,
          workerMaxIterations: workerBudget.maxIterations,
          workerMaxToolCalls: workerBudget.maxToolCalls,
          ...event,
        };
        if (!shouldEmitStatus(safe)) return;
        ctx.onStatus(safe);
      } catch {}
    }
    : null;
  let completedWorkers = 0;
  let failedWorkers = 0;
  let liveSaved = null;
  emitStatus?.({
    type: 'design_slots_start',
    executionMode,
    count: slots.length,
    completed: completedWorkers,
    failed: failedWorkers,
    detail: executionMode === 'parallel'
      ? `Drafting ${slots.length} design slot${slots.length === 1 ? '' : 's'} with up to ${maxConcurrency} workers.`
      : `Drafting ${slots.length} dependent slot${slots.length === 1 ? '' : 's'} with one ${executionMode} worker.`,
  });
  if (liveDraftEnabled) {
    try {
      liveSaved = createLiveDraftArtifact(api, slug, bundle, slots, draftInput, runId, targetArtifactId);
      emitStatus?.({
        type: targetArtifactId ? 'design_live_canvas_attached' : 'design_live_canvas_created',
        ...liveArtifactStatus(liveSaved),
        completed: completedWorkers,
        failed: failedWorkers,
        detail: targetArtifactId
          ? `Selected artifact is being updated live with ${slots.length} slot${slots.length === 1 ? '' : 's'}.`
          : `Live draft board created with ${slots.length} placeholder slot${slots.length === 1 ? '' : 's'}.`,
      });
    } catch (e) {
      emitStatus?.({
        type: 'design_live_canvas_failed',
        completed: completedWorkers,
        failed: failedWorkers,
        error: e.message || String(e),
        detail: 'Could not create the live draft board; workers will still return slot JSON.',
      });
    }
  }
  const baseWorkerTools = ['graph_query', 'inspect_design_asset', 'inspect_design_toolkit', 'design_code_overview', 'search_design_symbols', 'get_design_code_snippet'];
  let results;
  if (executionMode === 'parallel') {
    results = await mapWithConcurrency(slots, maxConcurrency, async (slot, index) => {
    const workerTools = new Set(baseWorkerTools);
    if (slot.allowImageGeneration || draftInput.allowImageGeneration) workerTools.add('generate_design_image');
    if (slot.allowTracing || draftInput.allowTracing) workerTools.add('trace_design_image');
    const slotTitle = slot.title || slot.direction || slot.id;
    const startedAt = Date.now();
    try {
      emitStatus?.({
        type: 'design_slot_worker_start',
        slotId: slot.id,
        index: index + 1,
        title: slotTitle,
        completed: completedWorkers,
        failed: failedWorkers,
        detail: `Worker ${slot.id} started: ${String(slotTitle || '').slice(0, 120)}`,
      });
      const prompt = slotWorkerPrompt(api, slug, bundle, slot, {
        ...draftInput,
        workerMaxIterations: workerBudget.maxIterations,
        workerMaxToolCalls: workerBudget.maxToolCalls,
      });
      const recallQuery = slotWorkerRecallQuery(slug, bundle, slot, draftInput);
      const result = await runSlotWorker(agent, {
        content: prompt,
        messageContent: recallQuery,
        channelId: `design-worker:${slug}`,
        channelName: `design worker:${bundle.project.name}`,
        sessionKey: `design-worker:${slug}:${runId}:${slot.id}`,
        userId: 'spore-design-worker',
        userName: 'Persona Design Worker',
        userRole: 'worker',
        trigger: 'dm',
        platform: 'web',
        isDm: true,
        promptMode: 'design_worker',
        allowedTools: [...workerTools],
        maxIterations: workerBudget.maxIterations,
        rawToolMarkupRepairLimit: 0,
        suppressLearning: true,
        onStatus: event => {
          if (!emitStatus) return;
          const type = event?.type || event?.status || 'status';
          if (![
            'heartbeat',
            'thinking',
            'thinking_start',
            'thinking_done',
            'tool_exec_start',
            'tool_exec_done',
            'api_retry',
            'tool_turn_limit_reached',
          ].includes(type)) return;
          emitStatus({
            ...publicStatusEvent(event),
            type: 'design_slot_worker_progress',
            slotId: slot.id,
            index: index + 1,
            title: slotTitle,
            completed: completedWorkers,
            failed: failedWorkers,
          });
        },
        memoryEnvelope: designMemoryEnvelope(api, bundle.project),
        designContext: {
          projectSlug: slug,
          projectName: bundle.project.name,
          designKbSlug: DESIGN_KB_SLUG,
          workerRole: 'slot-drafter',
          assignedSlotId: slot.id,
          workerMaxToolCalls: workerBudget.maxToolCalls,
        },
        modelRoutingOverride: ctx.modelRoutingOverride || null,
      }, workerBudget.timeoutMs);
      if (result?.skipped) throw new Error('worker session was skipped');
      const rawWorkerText = result?.text || '';
      let payload;
      try {
        payload = extractJsonPayload(rawWorkerText);
      } catch (parseError) {
        payload = fallbackSlotPayloadFromRawHtml(rawWorkerText, slot, index);
        if (!payload) throw parseError;
      }
      const payloadSlots = Array.isArray(payload)
        ? payload
        : (Array.isArray(payload?.slots) ? payload.slots : []);
      const payloadSlot = payloadSlots.length
        ? (payloadSlots.find(item => normalizeSlotId(item?.slotId || item?.slot_id || item?.id) === normalizeSlotId(slot.id || slot.slotId)) || payloadSlots[0])
        : payload;
      let draftedSlot = normalizeDraftSlotPayload(payloadSlot, slot, index);
      draftedSlot = repairSavedPageSurfaceAliases(api, slug, bundle, draftedSlot, draftInput);
      if (liveSaved?.artifact?.id) {
        try {
          liveSaved = patchLiveDraftArtifactSlot(api, slug, bundle, liveSaved.artifact.id, slots, draftInput, runId, draftedSlot, index);
          emitStatus?.({
            type: 'design_slot_artifact_updated',
            slotId: slot.id,
            index: index + 1,
            ...liveArtifactStatus(liveSaved),
            completed: completedWorkers,
            failed: failedWorkers,
            detail: `Canvas updated with slot ${slot.id}.`,
          });
        } catch (e) {
          emitStatus?.({
            type: 'design_slot_artifact_update_failed',
            slotId: slot.id,
            index: index + 1,
            completed: completedWorkers,
            failed: failedWorkers,
            error: e.message || String(e),
            detail: `Slot ${slot.id} returned but could not be injected into the live canvas.`,
          });
        }
      }
      completedWorkers += 1;
      emitStatus?.({
        type: 'design_slot_worker_done',
        slotId: slot.id,
        index: index + 1,
        title: slotTitle,
        durationMs: Date.now() - startedAt,
        completed: completedWorkers,
        failed: failedWorkers,
        detail: `Worker ${slot.id} returned a slot draft.`,
      });
      return {
        ok: true,
        slot: draftedSlot,
        usage: result?.usage || null,
        toolUsage: result?.toolUsage || null,
      };
    } catch (e) {
      const failureMessage = e.message || String(e);
      if (liveSaved?.artifact?.id) {
        try {
          liveSaved = patchLiveDraftArtifactSlot(api, slug, bundle, liveSaved.artifact.id, slots, draftInput, runId, liveDraftFailedSlot(slot, index, draftInput, failureMessage), index);
          emitStatus?.({
            type: 'design_slot_artifact_updated',
            slotId: slot.id,
            index: index + 1,
            ...liveArtifactStatus(liveSaved),
            completed: completedWorkers,
            failed: failedWorkers,
            error: failureMessage,
            detail: `Canvas marked slot ${slot.id} as failed.`,
          });
        } catch (patchError) {
          emitStatus?.({
            type: 'design_slot_artifact_update_failed',
            slotId: slot.id,
            index: index + 1,
            completed: completedWorkers,
            failed: failedWorkers,
            error: patchError.message || String(patchError),
            detail: `Could not mark slot ${slot.id} as failed on the live canvas.`,
          });
        }
      }
      failedWorkers += 1;
      emitStatus?.({
        type: 'design_slot_worker_failed',
        slotId: slot.id,
        index: index + 1,
        title: slotTitle,
        durationMs: Date.now() - startedAt,
        completed: completedWorkers,
        failed: failedWorkers,
        error: failureMessage,
        detail: `Worker ${slot.id} failed.`,
      });
      return {
        ok: false,
        slotId: slot.id,
        title: slot.title || slot.direction || slot.id,
        error: failureMessage,
      };
    }
    });
  } else {
    try {
      const batch = await runSlotBatchWorker(agent, api, slug, bundle, slots, draftInput, {
        workerBudget,
        emitStatus,
        runId,
        modelRoutingOverride: ctx.modelRoutingOverride || null,
      });
      results = [];
      const returnedSlotIds = new Set();
      for (const [index, rawDraftedSlot] of batch.slots.entries()) {
        const slot = slots[index] || {};
        const draftedSlot = repairSavedPageSurfaceAliases(api, slug, bundle, rawDraftedSlot, draftInput);
        returnedSlotIds.add(normalizeSlotId(draftedSlot.id || draftedSlot.slotId));
        if (liveSaved?.artifact?.id) {
          try {
            liveSaved = patchLiveDraftArtifactSlot(api, slug, bundle, liveSaved.artifact.id, slots, draftInput, runId, draftedSlot, index);
            emitStatus?.({
              type: 'design_slot_artifact_updated',
              slotId: draftedSlot.id,
              index: index + 1,
              executionMode,
              ...liveArtifactStatus(liveSaved),
              completed: completedWorkers,
              failed: failedWorkers,
              detail: `Canvas updated with slot ${draftedSlot.id}.`,
            });
          } catch (e) {
            emitStatus?.({
              type: 'design_slot_artifact_update_failed',
              slotId: draftedSlot.id,
              index: index + 1,
              executionMode,
              completed: completedWorkers,
              failed: failedWorkers,
              error: e.message || String(e),
              detail: `Slot ${draftedSlot.id} returned but could not be injected into the live canvas.`,
            });
          }
        }
        completedWorkers += 1;
        emitStatus?.({
          type: 'design_slot_worker_done',
          slotId: draftedSlot.id,
          index: index + 1,
          title: slot.title || slot.direction || draftedSlot.title || draftedSlot.id,
          executionMode,
          durationMs: batch.durationMs,
          completed: completedWorkers,
          failed: failedWorkers,
          detail: `Worker returned slot draft ${draftedSlot.id}.`,
        });
        results.push({
          ok: true,
          slot: draftedSlot,
          usage: batch.usage || null,
          toolUsage: batch.toolUsage || null,
        });
      }
      for (const failed of batch.failedSlots || []) {
        const slotId = normalizeSlotId(failed.slotId || failed.id);
        if (slotId && returnedSlotIds.has(slotId)) continue;
        const index = Math.max(0, slots.findIndex(slot => normalizeSlotId(slot.id || slot.slotId) === slotId));
        const slot = slots[index] || { id: slotId || defaultSlotLabel(results.length, draftInput) };
        const failureMessage = failed.error || 'batch worker did not return a usable slot';
        if (liveSaved?.artifact?.id) {
          try {
            liveSaved = patchLiveDraftArtifactSlot(api, slug, bundle, liveSaved.artifact.id, slots, draftInput, runId, liveDraftFailedSlot(slot, index, draftInput, failureMessage), index);
            emitStatus?.({
              type: 'design_slot_artifact_updated',
              slotId: slot.id || slotId,
              index: index + 1,
              executionMode,
              ...liveArtifactStatus(liveSaved),
              completed: completedWorkers,
              failed: failedWorkers,
              error: failureMessage,
              detail: `Canvas marked slot ${slot.id || slotId} as failed.`,
            });
          } catch {}
        }
        failedWorkers += 1;
        emitStatus?.({
          type: 'design_slot_worker_failed',
          slotId: slot.id || slotId,
          index: index + 1,
          title: failed.title || slot.title || slot.direction || slot.id || slotId,
          executionMode,
          durationMs: batch.durationMs,
          completed: completedWorkers,
          failed: failedWorkers,
          error: failureMessage,
          detail: `Worker did not return usable slot ${slot.id || slotId}.`,
        });
        results.push({
          ok: false,
          slotId: slot.id || slotId,
          title: failed.title || slot.title || slot.direction || slot.id || slotId,
          error: failureMessage,
        });
      }
    } catch (e) {
      const failureMessage = e.message || String(e);
      results = slots.map((slot, index) => {
        if (liveSaved?.artifact?.id) {
          try {
            liveSaved = patchLiveDraftArtifactSlot(api, slug, bundle, liveSaved.artifact.id, slots, draftInput, runId, liveDraftFailedSlot(slot, index, draftInput, failureMessage), index);
            emitStatus?.({
              type: 'design_slot_artifact_updated',
              slotId: slot.id,
              index: index + 1,
              executionMode,
              ...liveArtifactStatus(liveSaved),
              completed: completedWorkers,
              failed: failedWorkers,
              error: failureMessage,
              detail: `Canvas marked slot ${slot.id} as failed.`,
            });
          } catch {}
        }
        failedWorkers += 1;
        emitStatus?.({
          type: 'design_slot_worker_failed',
          slotId: slot.id,
          index: index + 1,
          title: slot.title || slot.direction || slot.id,
          executionMode,
          completed: completedWorkers,
          failed: failedWorkers,
          error: failureMessage,
          detail: `Batch worker failed before returning slot ${slot.id}.`,
        });
        return {
          ok: false,
          slotId: slot.id,
          title: slot.title || slot.direction || slot.id,
          error: failureMessage,
        };
      });
    }
  }
  const draftedSlots = results.filter(r => r?.ok).map(r => r.slot);
  const failedSlots = results.filter(r => !r?.ok).map(r => ({
    slotId: r.slotId,
    title: r.title,
    error: r.error,
  }));
  if (liveSaved?.artifact?.id) {
    const draftStatus = failedSlots.length
      ? (draftedSlots.length ? 'partial' : 'failed')
      : 'complete';
    const finalized = finalizeLiveDraftArtifactStatus(api, slug, liveSaved.artifact.id, draftStatus, {
      completed: draftedSlots.length,
      failed: failedSlots.length,
    });
    if (finalized?.metadata) {
      liveSaved = {
        ...liveSaved,
        artifact: {
          ...liveSaved.artifact,
          metadata: finalized.metadata,
        },
        version: liveSaved.version ? {
          ...liveSaved.version,
          metadata: finalized.versionMetadata || finalized.metadata,
        } : liveSaved.version,
      };
    }
  }
  emitStatus?.({
    type: 'design_slots_done',
    count: slots.length,
    completed: draftedSlots.length,
    failed: failedSlots.length,
    ...liveArtifactStatus(liveSaved),
    detail: `Slot drafting finished: ${draftedSlots.length}/${slots.length} complete.`,
  });
  const sourceAssetIdsBySlot = new Map(draftedSlots.map(slot => [
    slot.id,
    renderedSourceAssetIds(api, slug, slot.sourceAssetIds, {
      html: slotHtmlWithInlineCode(slot),
      css: '',
      js: '',
      requiredAssetIds: [
        ...normalizeStringList(slot.requiredAssetIds),
        ...normalizeStringList(draftInput.requiredSourceAssetIds || draftInput.exactSourceAssetIds),
        ...normalizeStringList(draftInput.sourceAssetIds),
      ],
    }),
  ]));
  const sourceAssetIds = Array.from(new Set(Array.from(sourceAssetIdsBySlot.values()).flat()));
  const toolkitLibraries = Array.from(new Set(draftedSlots.flatMap(slot => slot.toolkitLibraries || [])));
  const slotCss = draftedSlots.map(slot => slot.css).filter(Boolean).join('\n\n');
  const slotJs = draftedSlots.map(slot => slot.js).filter(Boolean).join('\n\n');
  const includeSlotCode = !liveSaved?.artifact || draftInput.returnSlotCode === true;
  const status = failedSlots.length
    ? (draftedSlots.length ? 'partial' : 'failed')
    : 'complete';
  const failedSlotIds = failedSlots.map(slot => slot.slotId).filter(Boolean);
  return {
    ok: failedSlots.length === 0,
    status,
    runId,
    executionMode,
    requested: slots.length,
    completed: draftedSlots.length,
    failed: failedSlots.length,
    failedSlotIds,
    retryRecommended: failedSlots.length > 0 && draftedSlots.length > 0,
    maxConcurrency,
    workerTimeoutMs: workerBudget.timeoutMs,
    workerMaxIterations: workerBudget.maxIterations,
    workerMaxToolCalls: workerBudget.maxToolCalls,
    targetArtifactId: targetArtifactId || null,
    liveArtifact: liveSaved?.artifact ? {
      artifactId: liveSaved.artifact.id,
      versionId: liveSaved.version?.id || null,
      previewUrl: liveSaved.previewUrl || null,
      title: liveSaved.artifact.title || '',
      status,
    } : null,
    slots: draftedSlots.map(slot => draftSlotToolResult(slot, draftInput, includeSlotCode, sourceAssetIdsBySlot.get(slot.id))),
    css: includeSlotCode ? slotCss : '',
    js: includeSlotCode ? slotJs : '',
    sourceAssetIds,
    toolkitLibraries,
    failedSlots,
    instructions: [
      liveSaved?.artifact ? `The live draft canvas at artifactId ${liveSaved.artifact.id} already contains the full slot code; do not call create_design_artifact or revise_design_artifact just to copy these slots into a duplicate board.` : 'Merge successful slots with create_design_artifact or revise_design_artifact.',
      includeSlotCode ? 'Use the returned slots array directly; append returned css/js to artifact-level css/js if non-empty.' : 'Returned slots are compact summaries because the full code has already been stored in the live artifact.',
      liveSaved?.artifact ? 'Run verify_design_artifact on liveArtifact.versionId before final delivery; revise only if verification returns needsRevision:true. Treat verified:true warnings as informational.' : 'Keep artifact mutation centralized in the orchestrator and run verify_design_artifact after saving.',
      failedSlots.length ? `failedSlotIds: ${failedSlotIds.join(', ') || '(unknown)'}. Retry only those slots through draft_design_slots with repairSlotIds/affectedSlotIds and the existing artifactId; do not restart the whole board, and do not recover by hand-building a duplicate multi-slot board with create_design_artifact/revise_design_artifact.` : '',
    ].filter(Boolean),
  };
}

function designArtifactSelection(api, slug, artifactId = '', versionId = '') {
  const cleanArtifactId = String(artifactId || '').trim();
  if (!cleanArtifactId) return null;
  const bundle = readProjectBundle(api, slug);
  const artifact = (bundle?.artifacts || []).find(a => a.id === cleanArtifactId);
  if (!artifact) return null;
  const versions = artifact.versions || [];
  const version = String(versionId || '').trim()
    ? versions.find(v => v.id === String(versionId).trim())
    : versions[versions.length - 1];
  const metadata = { ...(artifact.metadata || {}), ...(version?.metadata || {}) };
  const artboardSource = version?.projectJson
    ? artboardsFromProjectData(version.projectJson)
    : (Array.isArray(metadata.artboards) ? metadata.artboards : metadata.slots);
  const artboards = Array.isArray(artboardSource) ? artboardSource.map(artboard => ({
    id: String(artboard.id || artboard.label || artboard.artboardId || artboard.slotId || '').trim(),
    title: String(artboard.title || '').trim().slice(0, 120),
    summary: String(artboard.summary || '').trim().slice(0, 240),
  })).filter(artboard => artboard.id || artboard.title || artboard.summary).slice(0, 16) : [];
  return {
    artifactId: artifact.id,
    versionId: version?.id || null,
    title: artifact.title || '',
    summary: artifact.summary || version?.summary || '',
    artifactType: artifact.artifactType || metadata.artifactType || 'board',
    layoutMode: artifact.layoutMode || metadata.layoutMode || 'options',
    engine: metadata.engine || (version?.projectJson ? DESIGN_ENGINE_GRAPES : ''),
    boardSchemaVersion: metadata.boardSchemaVersion || null,
    artboardIds: Array.isArray(metadata.artboardIds) ? metadata.artboardIds : artboards.map(artboard => artboard.id).filter(Boolean),
    artboardCount: metadata.artboardCount || artboards.length || null,
    artboards,
    slotCanvas: !!metadata.slotCanvas,
    slotIds: Array.isArray(metadata.artboardIds) ? metadata.artboardIds : (Array.isArray(metadata.slotIds) ? metadata.slotIds : []),
    slotCount: metadata.artboardCount || metadata.slotCount || null,
    slots: artboards,
  };
}

function designArtifactSelectionContext(selection = {}) {
  if (!selection?.artifactId) return '';
  return [
    '[CURRENT SELECTED DESIGN ARTIFACT]',
    `artifactId: ${selection.artifactId}`,
    selection.versionId ? `versionId: ${selection.versionId}` : '',
    selection.title ? `title: ${selection.title}` : '',
    selection.summary ? `summary: ${truncateText(selection.summary, 300)}` : '',
    `type/layout: ${selection.artifactType || 'board'} / ${selection.layoutMode || 'options'}`,
    selection.artboardIds?.length ? `artboard IDs: ${selection.artboardIds.join(', ')}` : '',
    selection.artboards?.length ? `artboard summaries:\n${selection.artboards.map(artboard => `- ${artboard.id}${artboard.title ? `: ${artboard.title}` : ''}${artboard.summary ? ` - ${truncateText(artboard.summary, 180)}` : ''}`).join('\n')}` : '',
    'If the user asks to edit, revise, continue, go deeper on, build on, refine, polish, update, or names an artboard/option from this artifact, target this artifact with patch_design_board or pass this artifactId to draft_design_board. If the user chooses an artboard such as A1 and asks to expand it into states/storyboards or a related deliverable, call draft_design_board directly with sourceArtboardId/referenceArtboardId (or sourceSlotId/referenceSlotId aliases) for that artboard; the tool resolves stored code and continuity. Do not answer that you need to read or inspect the artboard first unless a concrete required field is missing. Create a new artifact only when the user explicitly asks for a new/separate direction or changes product/surface/domain.',
  ].filter(Boolean).join('\n');
}

function isPlaceholderArtboardId(id = '') {
  return /^(?:slot|artboard|selected|current)$/i.test(String(id || '').trim());
}

function selectedArtifactHasArtboard(selection = null, artboardId = '') {
  const clean = normalizeSlotId(artboardId);
  if (!clean || isPlaceholderArtboardId(clean)) return false;
  const ids = new Set([
    ...(Array.isArray(selection?.artboardIds) ? selection.artboardIds : []),
    ...(Array.isArray(selection?.slotIds) ? selection.slotIds : []),
    ...(Array.isArray(selection?.artboards) ? selection.artboards.map(item => item.id || item.artboardId || item.slotId || item.label) : []),
    ...(Array.isArray(selection?.slots) ? selection.slots.map(item => item.id || item.artboardId || item.slotId || item.label) : []),
  ].map(normalizeSlotId).filter(Boolean));
  return ids.size ? ids.has(clean) : true;
}

function normalizeSelectedDesignObject(raw = {}) {
  const source = plainObject(raw);
  if (!Object.keys(source).length) return null;
  const html = String(source.html || source.objectHtml || '').trim();
  const selectedObjects = Array.isArray(source.selectedObjects)
    ? source.selectedObjects.map(item => normalizeSelectedDesignObject(item)).filter(Boolean).slice(0, 20)
    : [];
  return {
    objectId: String(source.objectId || source.id || source.componentId || '').trim().slice(0, 160),
    kind: String(source.kind || source.type || source.tagName || 'object').trim().slice(0, 80),
    label: String(source.label || source.name || source.kind || source.objectId || 'Selected object').trim().slice(0, 180),
    tagName: String(source.tagName || '').trim().slice(0, 40),
    classes: normalizeStringList(source.classes).slice(0, 20),
    style: plainObject(source.style),
    attributes: plainObject(source.attributes),
    html: html.slice(0, 20000),
    selectedObjects,
  };
}

function designSlotContextFromBody(body = {}, selectedArtifact = null) {
  const raw = plainObject(body.artboardAction || body.selectedArtboard || body.artboardContext || body.slotAction || body.selectedSlot || body.slotContext);
  if (!Object.keys(raw).length) return null;
  const action = String(raw.action || (body.slotAction ? 'action' : 'selected')).trim().toLowerCase() || 'selected';
  const slotId = normalizeSlotId(raw.artboardId || raw.slotId || raw.id || raw.label || raw.sourceArtboardId || raw.referenceArtboardId || raw.sourceSlotId || raw.referenceSlotId);
  if (!slotId) return null;
  if (!selectedArtifactHasArtboard(selectedArtifact, slotId)) return null;
  const artifactId = String(raw.artifactId || selectedArtifact?.artifactId || '').trim();
  const versionId = String(raw.versionId || selectedArtifact?.versionId || '').trim();
  const matchedSlot = (selectedArtifact?.artboards || selectedArtifact?.slots || []).find(slot => normalizeSlotId(slot.id) === slotId) || {};
  return {
    action,
    slotId,
    artifactId,
    versionId,
    artifactTitle: String(raw.artifactTitle || selectedArtifact?.title || '').trim().slice(0, 160),
    layoutMode: String(raw.layoutMode || selectedArtifact?.layoutMode || '').trim(),
    title: String(raw.title || matchedSlot.title || '').trim().slice(0, 160),
    summary: String(raw.summary || matchedSlot.summary || '').trim().slice(0, 500),
    userInstruction: String(raw.instruction || raw.userInstruction || '').trim().slice(0, 800),
    selectedObject: normalizeSelectedDesignObject(raw.selectedObject || raw.object),
    selectedObjects: Array.isArray(raw.selectedObjects || raw.objects)
      ? (raw.selectedObjects || raw.objects).map(item => normalizeSelectedDesignObject(item)).filter(Boolean).slice(0, 20)
      : [],
    artboardHtml: String(raw.artboardHtml || raw.html || matchedSlot.html || '').slice(0, 60000),
    width: boundedInt(raw.width, 160, 4096) || null,
    height: boundedInt(raw.height, 160, 4096) || null,
  };
}

function designSlotActionContext(slotContext = null, opts = {}) {
  if (!slotContext?.slotId) return '';
  const isRequeue = slotContext.action === 'requeue';
  const selectedObject = slotContext.selectedObject;
  const lines = [
    isRequeue ? '[STRUCTURED ARTBOARD REQUEUE REQUEST]' : (selectedObject ? '[CURRENT SELECTED DESIGN OBJECT]' : '[CURRENT SELECTED DESIGN ARTBOARD]'),
    `artboardId: ${slotContext.slotId}`,
    slotContext.title ? `artboard title: ${slotContext.title}` : '',
    slotContext.summary ? `artboard summary: ${slotContext.summary}` : '',
    slotContext.artifactId ? `artifactId: ${slotContext.artifactId}` : '',
    slotContext.versionId ? `versionId: ${slotContext.versionId}` : '',
    slotContext.artifactTitle ? `artifact title: ${slotContext.artifactTitle}` : '',
    slotContext.layoutMode ? `artifact layout: ${slotContext.layoutMode}` : '',
  ];
  if (selectedObject) {
    const selectedObjectSrc = String(selectedObject.attributes?.src || selectedObject.src || '').trim();
    const selectedObjects = Array.isArray(slotContext.selectedObjects) && slotContext.selectedObjects.length
      ? slotContext.selectedObjects
      : (Array.isArray(selectedObject.selectedObjects) ? selectedObject.selectedObjects : []);
    const selectedObjectIds = selectedObjects.map(object => object.objectId || object.attributes?.id).filter(Boolean);
    lines.push(
      `selected object: ${selectedObject.label || selectedObject.kind || selectedObject.objectId || 'object'}`,
      selectedObject.objectId ? `selected object id: ${selectedObject.objectId}` : '',
      selectedObjects.length > 1 ? `selected object count: ${selectedObjects.length}` : '',
      selectedObjectIds.length ? `selected object ids: ${selectedObjectIds.join(', ')}` : '',
      selectedObject.kind ? `selected object kind: ${selectedObject.kind}` : '',
      selectedObject.tagName ? `selected object tag: ${selectedObject.tagName}` : '',
      selectedObjectSrc ? `selected object source asset/url: ${selectedObjectSrc}` : '',
      selectedObject.classes?.length ? `selected object classes: ${selectedObject.classes.join(', ')}` : '',
      selectedObject.html ? `selected object HTML excerpt:\n${selectedObject.html}` : '',
      selectedObjects.length > 1 ? `selected object excerpts:\n${selectedObjects.map(object => `- ${object.objectId || object.label || 'object'}: ${truncateText(object.html || '', 1200)}`).join('\n')}` : '',
      slotContext.artboardHtml ? `current artboard HTML excerpt:\n${truncateText(slotContext.artboardHtml, 6000)}` : '',
      'When the user asks to redesign, edit, restyle, replace, move, resize, or animate this object, preserve the surrounding artboard and patch only the selected object region unless the user explicitly expands the scope.',
      `Use patch_design_object against artifactId ${slotContext.artifactId || '(current artifact)'} and artboard ${slotContext.slotId}; do not call draft_design_board and do not create or replace the full board for an object-level edit.`,
      'For simple inline style edits such as removing a border, changing fill/color, position, width, height, radius, or opacity, use patch_design_object stylePatch instead of adding CSS that might not beat existing inline styles.',
      selectedObjects.length > 1 ? 'For multiple selected objects, still use patch_design_object. Prefer css/js targeting the listed selected object ids/classes, or pass objectPatches with one replacementHtml per selected object. Do not call patch_design_board for multi-object edits.' : '',
      'If replacing an uploaded image/logo with editable SVG, inspect and reuse the exact selected/uploaded asset. Do not invent, redraw, approximate, or simplify the mark unless the user explicitly asks for a reinterpretation.',
      'When the selected object source is an uploaded SVG and the user asks for the SVG version, original logo, brand mark, dots, or animation, patch only the selected object by inlining that exact SVG asset plus the minimal CSS/JS needed for the requested motion.',
    );
  }
  if (isRequeue) {
    lines.push(
      'This is not free-form chat text; it is a structured UI action for exactly one artboard.',
      `Call draft_design_board for only ${slotContext.slotId}: pass artifactId, repairArtboardIds/affectedArtboardIds containing exactly ["${slotContext.slotId}"], and sourceArtboardId/referenceArtboardId "${slotContext.slotId}" when useful for continuity.`,
      'Patch the existing artifact. Do not create a duplicate artifact. Do not restart or replace other artboards.',
    );
  } else if (selectedObject) {
    lines.push(
      `Treat the user's current message as applying to the selected object inside artboard ${slotContext.slotId} unless they explicitly ask for a separate new artifact or whole-board redesign.`,
      `For object-level edits, call patch_design_object with artifactId "${slotContext.artifactId || ''}", artboardId "${slotContext.slotId}", and replacementHtml/css/js for only that object.`,
      'Keep the selected object id/classes on the replacement when possible so existing CSS, JS, layers, and follow-up selections still target it.',
      'For exact asset substitutions, inspect_design_asset can be used before patch_design_object to confirm the project asset id and Preview URL.',
      'If the user asks a question about the object instead of requesting a change, answer from the selected object context and do not mutate the board.',
    );
  } else {
    lines.push(
      `Treat the user's current message as applying to selected artboard ${slotContext.slotId} unless they explicitly ask for a separate new artifact.`,
      slotContext.artboardHtml ? `current artboard HTML excerpt:\n${truncateText(slotContext.artboardHtml, 6000)}` : '',
      opts.selectedArtboardPatchIntent
        ? `This is a surgical selected-artboard patch. Call patch_design_board with artifactId "${slotContext.artifactId || ''}", artboardId "${slotContext.slotId}", and revised html for only this artboard. Start from the current artboard HTML and preserve the existing root, grid, columns, rows, object positions, object sizes, source assets, CSS classes, and scripts unless the user explicitly asks to change them. For copy/text requests, change only the relevant text nodes. Do not call draft_design_board.`
        : `For direct edits, call draft_design_board with artifactId and repairArtboardIds/affectedArtboardIds containing exactly ["${slotContext.slotId}"].`,
      `For expanding this option into related states/storyboards, call draft_design_board with sourceArtboardId/referenceArtboardId "${slotContext.slotId}" and create new S-labeled artboards while preserving this visual system.`,
    );
  }
  if (slotContext.userInstruction) lines.push(`user instruction: ${slotContext.userInstruction}`);
  return lines.filter(Boolean).join('\n');
}

function designArtifactSlotDetails(api, slug, artifactId = '', versionId = '', slotId = '') {
  const cleanArtifactId = String(artifactId || '').trim();
  const cleanSlotId = normalizeSlotId(slotId);
  if (!cleanArtifactId || !cleanSlotId) return null;
  const bundle = readProjectBundle(api, slug);
  const artifact = (bundle?.artifacts || []).find(item => item.id === cleanArtifactId);
  if (!artifact) return null;
  const versions = artifact.versions || [];
  const version = String(versionId || '').trim()
    ? versions.find(item => item.id === String(versionId).trim())
    : versions[versions.length - 1];
  const metadata = { ...(artifact.metadata || {}), ...(version?.metadata || {}) };
  const artboards = version?.projectJson
    ? artboardsFromProjectData(version.projectJson)
    : (Array.isArray(metadata.artboards) ? metadata.artboards : (Array.isArray(metadata.slots) ? metadata.slots : []));
  const slot = artboards.find(item => normalizeSlotId(item.id || item.label || item.artboardId || item.slotId) === cleanSlotId);
  if (!slot) return null;
  return {
    artifact,
    version,
    slot: plainObject(slot),
  };
}

async function requeueDesignSlot(api, slug, body = {}, parsed = {}) {
  const project = projectManifest(api, slug);
  if (!project) throw new Error('Project not found');
  resumePendingDesignIngestion(api, slug);
  const readiness = projectAssetReadiness(api, slug);
  if (!readiness.canChat) {
    const error = new Error(readiness.message || 'Design ingestion is not ready for artboard requeue.');
    error.status = 409;
    error.readiness = readiness;
    throw error;
  }
  const artifactId = String(body.artifactId || body.selectedArtifactId || '').trim();
  const versionId = String(body.versionId || body.selectedVersionId || '').trim();
  const slotId = normalizeSlotId(body.artboardId || body.slotId || body.id || body.label || body.selectedArtboardId || body.selectedSlotId);
  if (!artifactId) throw new Error('artifactId is required');
  if (!slotId) throw new Error('artboardId is required');
  const details = designArtifactSlotDetails(api, slug, artifactId, versionId, slotId);
  if (!details) throw new Error(`Artboard ${slotId} was not found on artifact ${artifactId}`);
  const slot = details.slot;
  const artifact = details.artifact;
  const version = details.version;
  const instruction = String(body.instruction || body.userInstruction || '').trim();
  const request = instruction || [
    `Requeue only artboard ${slotId} in the existing design board.`,
    'Replace this one artboard with a stronger, renderable version that preserves the surrounding artifact style and intent.',
    'Keep every other artboard unchanged.',
  ].join(' ');
  const statuses = [];
  const userKey = safeSlug(parsed?.user || body.userName || 'designer', 'designer');
  const sessionKey = `design:${slug}:${userKey}:artboard-requeue`;
  appendProjectMessage(api, slug, {
    role: 'user',
    text: `Requeue artboard ${slotId}${slot.title ? ` (${slot.title})` : ''}`,
    metadata: {
      source: 'design-artboard-requeue',
      selectedArtifact: designArtifactSelection(api, slug, artifactId, versionId),
      selectedArtboard: {
        action: 'requeue',
        artboardId: slotId,
        slotId,
        title: slot.title || '',
        summary: slot.summary || '',
        artifactId,
        versionId: version?.id || null,
      },
    },
  });
  const result = await draftDesignBoard(api, slug, {
    artifactId,
    targetArtifactId: artifactId,
    currentArtifactId: artifactId,
    reviseCurrent: true,
    replaceArtboards: false,
    replaceSlots: false,
    appendArtboards: true,
    appendSlots: true,
    liveArtifact: true,
    returnArtboardCode: false,
    returnSlotCode: false,
    repairArtboardIds: [slotId],
    affectedArtboardIds: [slotId],
    repairSlotIds: [slotId],
    affectedSlotIds: [slotId],
    sourceArtboardId: slotId,
    referenceArtboardId: slotId,
    sourceSlotId: slotId,
    referenceSlotId: slotId,
    styleSourceSlotId: slotId,
    request,
    sharedBrief: [
      artifact.summary || version?.summary || '',
      slot.summary ? `Existing artboard summary: ${slot.summary}` : '',
      instruction ? `User instruction: ${instruction}` : '',
    ].filter(Boolean).join('\n'),
    canvasTitle: artifact.title || 'Design canvas',
    layoutMode: artifact.layoutMode || 'options',
    executionMode: 'serial',
    maxConcurrency: 1,
    artboards: [{
      id: slotId,
      title: slot.title || slotId,
      summary: slot.summary || '',
      direction: request,
      aspectRatio: slot.aspectRatio || body.aspectRatio || '',
      fit: slot.fit || body.fit || 'contain',
      sourceAssetIds: normalizeStringList(slot.sourceAssetIds),
      requiredAssetIds: normalizeStringList(slot.requiredAssetIds),
      toolkitLibraries: normalizeToolkitLibraries(slot.toolkitLibraries || []),
    }],
  }, {
    sessionKey,
    memoryEnvelope: designMemoryEnvelope(api, project),
    designContext: {
      projectSlug: slug,
      projectName: project.name,
      designKbSlug: DESIGN_KB_SLUG,
      currentArtifactId: artifactId,
      currentVersionId: version?.id || null,
      selectedSlotId: slotId,
      selectedSlotAction: 'requeue',
    },
    onStatus: evt => {
      const safe = publicStatusEvent(evt);
      statuses.push(safe);
      emitDesignEvent(slug, project, { ...safe, sessionKey });
    },
  });
  const text = result?.ok
    ? `Requeued artboard ${slotId} and patched the current board.`
    : `Artboard ${slotId} requeue completed with issues.`;
  const assistantMessage = appendProjectMessage(api, slug, {
    role: 'assistant',
    text,
    metadata: {
      source: 'design-artboard-requeue',
      toolUsage: { draft_design_board: 1 },
      artboardAction: { action: 'requeue', artboardId: slotId, slotId, artifactId, versionId: version?.id || null },
      draftResult: {
        ok: result?.ok === true,
        status: result?.status || '',
        liveArtifact: result?.liveArtifact || null,
        failedArtboardIds: result?.failedArtboardIds || result?.failedSlotIds || [],
      },
    },
  });
  return {
    ok: result?.ok === true,
    result,
    statuses,
    message: assistantMessage,
    text,
    project: { ...readProjectBundle(api, slug), readiness: projectAssetReadiness(api, slug) },
  };
}

async function handleChat(api, slug, body, res, parsed) {
  const project = projectManifest(api, slug);
  if (!project) return json(res, 404, { error: 'Project not found' });
  syncProjectGraphNodes(api, slug);
  const selectedArtifact = designArtifactSelection(api, slug, body.selectedArtifactId || body.artifactId, body.selectedVersionId || body.versionId);
  let slotContext = designSlotContextFromBody(body, selectedArtifact);
  if (slotContext?.slotId && !slotContext.artboardHtml) {
    const details = designArtifactSlotDetails(api, slug, slotContext.artifactId || selectedArtifact?.artifactId, slotContext.versionId || selectedArtifact?.versionId, slotContext.slotId);
    if (details?.slot) {
      slotContext = {
        ...slotContext,
        title: slotContext.title || details.slot.title || '',
        summary: slotContext.summary || details.slot.summary || '',
        artboardHtml: String(details.slot.html || '').slice(0, 60000),
        width: slotContext.width || boundedInt(details.slot.width, 160, 4096) || null,
        height: slotContext.height || boundedInt(details.slot.height, 160, 4096) || null,
      };
    }
  }
  const fallbackContent = slotContext?.action === 'requeue'
    ? `Requeue artboard ${slotContext.slotId}${slotContext.title ? ` (${slotContext.title})` : ''}`
    : '';
  const content = String(body.content || body.message || fallbackContent).trim();
  if (!content) return json(res, 400, { error: 'Message content is required' });
  resumePendingDesignIngestion(api, slug);
  const readiness = projectAssetReadiness(api, slug);
  if (!readiness.canChat) {
    return json(res, 409, {
      error: readiness.message || 'Design ingestion is not ready for chat.',
      readiness,
    });
  }
  const stream = body.stream === true || body.stream === 'true';
  const app = api._appContext || {};
  const tools = app.tools || {};
  const agent = app.agent || tools._agent || null;
  const userKey = safeSlug(parsed?.user || body.userName || 'designer', 'designer');
  const sessionKey = `design:${slug}:${userKey}`;
  const submit = tools._jobQueue?.submitAgentTurn
    ? (opts, meta) => tools._jobQueue.submitAgentTurn(opts, meta)
    : (agent?.processMessage ? (opts) => agent.processMessage(opts) : null);
  const statuses = [];
  const shouldEmitChatStatus = createDesignStatusFilter({ minMs: 5000 });
  const beforeKeys = artifactVersionKeySet(readProjectBundle(api, slug));
  const attachmentAssetIds = normalizeStringList(body.attachmentAssetIds || body.contextAssetIds || body.assetIds);
  const attachmentContext = chatAttachmentContext(api, slug, attachmentAssetIds);
  const selectionContext = designArtifactSelectionContext(selectedArtifact);
  const objectEditIntent = !!(slotContext?.selectedObject && selectedObjectMutationIntent(content));
  const selectedArtboardPatchIntent = !objectEditIntent && selectedArtboardSurgicalPatchIntent(content, slotContext);
  const selectedArtboardEditIntent = !objectEditIntent && selectedArtboardDirectEditIntent(content, slotContext);
  const slotActionContext = designSlotActionContext(slotContext, { selectedArtboardPatchIntent });
  const objectEditNeedsLookup = objectEditIntent && objectEditNeedsAssetLookup(content, slotContext);
  const forcedDesignToolName = slotContext?.action === 'requeue'
    ? 'draft_design_board'
    : (objectEditIntent && !objectEditNeedsLookup
      ? 'patch_design_object'
      : (selectedArtboardPatchIntent ? 'patch_design_board' : (selectedArtboardEditIntent ? 'draft_design_board' : designChatForcedToolName(content, selectedArtifact))));
  const allowedDesignTools = objectEditIntent
    ? DESIGN_CHAT_TOOLS.filter(tool => !['draft_design_board', 'patch_design_board'].includes(tool))
    : DESIGN_CHAT_TOOLS;
  const agentContent = [content, selectionContext, slotActionContext, attachmentContext].filter(Boolean).join('\n\n');
  const memoryEnvelope = designMemoryEnvelope(api, project);
  const userMessage = appendProjectMessage(api, slug, {
    role: 'user',
    text: content,
    metadata: { source: 'design-chat', attachmentAssetIds, selectedArtifact, selectedSlot: slotContext },
  });
  if (stream) {
    res.writeHead(200, {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
    });
    writeNdjson(res, { type: 'started', message: userMessage });
    const contextStatus = { type: 'context', detail: `Loaded project graph ${slug} and ${DESIGN_KB_SLUG}` };
    writeNdjson(res, { type: 'status', event: contextStatus });
    emitDesignEvent(slug, project, { op: 'design:started', type: 'started', detail: content.slice(0, 140), sessionKey });
    emitDesignEvent(slug, project, { ...contextStatus, sessionKey });
  }
  const sendStatus = (evt = {}) => {
    const safe = publicStatusEvent(evt);
    statuses.push(safe);
    emitDesignEvent(slug, project, { ...safe, sessionKey });
    if (stream) writeNdjson(res, { type: 'status', event: safe });
    return safe;
  };

  const directBackgroundRemoval = backgroundRemovalChatIntent(content);
  const directBackgroundAsset = directBackgroundRemoval ? firstBackgroundRemovalAsset(api, slug, attachmentAssetIds) : null;
  if (directBackgroundRemoval && directBackgroundAsset) {
    try {
      sendStatus({ type: 'tool_exec_start', tool: 'remove_design_background', detail: `Removing background from ${directBackgroundAsset.name}` });
      const removed = await removeDesignBackground(api, slug, {
        assetId: directBackgroundAsset.id,
        model: body.backgroundRemovalModel || 'u2netp',
        fileName: `${path.parse(directBackgroundAsset.name || 'asset').name || 'asset'}-no-bg.png`,
        alphaMatting: body.alphaMatting === true,
      });
      if (removed?.error) throw new Error(removed.error);
      sendStatus({
        type: 'tool_exec_done',
        tool: 'remove_design_background',
        durationMs: removed.durationMs || 0,
        detail: `Stored ${removed.asset?.name || 'transparent PNG'}`,
      });
      sendStatus({ type: 'tool_exec_start', tool: 'patch_design_board', detail: 'Creating background removal preview board' });
      const saved = buildBackgroundRemovalCanvas(api, slug, directBackgroundAsset, removed);
      sendStatus({
        type: 'tool_exec_done',
        tool: 'patch_design_board',
        durationMs: 0,
        artifactId: saved.artifact.id,
        versionId: saved.version.id,
        previewUrl: saved.previewUrl,
      });
      const text = [
        `Removed the background from ${directBackgroundAsset.name}.`,
        `I stored the transparent PNG as project asset ${removed.asset?.id || 'asset'} and put a before/after canvas in the preview panel.`,
        `Asset URL: ${removed.url}`,
      ].join('\n\n');
      const assistantMessage = appendProjectMessage(api, slug, {
        role: 'assistant',
        text,
        metadata: {
          toolUsage: { remove_design_background: 1, patch_design_board: 1 },
          backgroundRemoval: {
            sourceAssetId: directBackgroundAsset.id,
            assetId: removed.asset?.id || null,
            url: removed.url || '',
            model: removed.model || '',
          },
          autoArtifact: {
            artifactId: saved.artifact.id,
            versionId: saved.version.id,
          },
        },
      });
      const payload = {
        ok: true,
        text,
        usage: null,
        toolUsage: { remove_design_background: 1, patch_design_board: 1 },
        handoff: null,
        statuses,
        message: assistantMessage,
        autoArtifact: saved,
        project: { ...readProjectBundle(api, slug), readiness: projectAssetReadiness(api, slug) },
      };
      emitDesignEvent(slug, project, {
        op: 'design:done',
        type: 'done',
        detail: 'Background removal completed',
        sessionKey,
      });
      if (stream) {
        writeNdjson(res, { type: 'done', ...payload });
        res.end();
        return;
      }
      return json(res, 200, payload);
    } catch (e) {
      emitDesignEvent(slug, project, {
        op: 'design:error',
        type: 'error',
        detail: e.message || 'Background removal failed',
        error: e.message || 'Background removal failed',
        sessionKey,
      });
      if (stream) {
        writeNdjson(res, { type: 'error', error: e.message || 'Background removal failed' });
        res.end();
        return;
      }
      return json(res, 500, { error: e.message || 'Background removal failed' });
    }
  }

  const canRenderSavedPageImport = !!findChromiumExecutable();
  const savedPageImportAssets = (canRenderSavedPageImport && !selectedArtifact && !slotContext?.slotId && directSavedPageImportIntent(content))
    ? projectSavedPageReferenceAssets(api, slug)
      .slice()
      .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
    : [];
  if (savedPageImportAssets.length) {
    const importAsset = savedPageImportAssets[0];
    try {
      sendStatus({
        type: 'tool_exec_start',
        tool: 'import_saved_page_to_board',
        detail: `Importing saved page ${importAsset.name || importAsset.id} as an editable GrapesJS board`,
      });
      const imported = await importSavedPageToBoard(api, slug, {
        assetId: importAsset.id,
        artboardId: 'A1',
      }, {
        userId: parsed?.user || body.userName || 'designer',
        userName: body.userName || parsed?.user || 'Designer',
      });
      sendStatus({
        type: 'tool_exec_done',
        tool: 'import_saved_page_to_board',
        detail: `Imported ${imported.import?.elementCount || 0} editable page elements`,
        artifactId: imported.artifact?.id || null,
        versionId: imported.version?.id || null,
        previewUrl: imported.previewUrl || null,
      });
      const verification = {
        verified: true,
        skipped: true,
        reason: 'direct_saved_page_import',
        note: 'The saved page was converted deterministically; full render verification can be run manually with verify_design_board.',
      };
      const text = [
        `Imported ${importAsset.name || 'the saved page'} as an editable GrapesJS board.`,
        imported.previewUrl ? `Preview: ${imported.previewUrl}` : '',
        'Created from the saved page DOM and computed layout.',
      ].filter(Boolean).join('\n\n');
      const toolUsage = {
        import_saved_page_to_board: 1,
      };
      const assistantMessage = appendProjectMessage(api, slug, {
        role: 'assistant',
        text,
        metadata: {
          usage: null,
          toolUsage,
          importedSavedPage: {
            assetId: importAsset.id,
            artifactId: imported.artifact?.id || null,
            versionId: imported.version?.id || null,
            previewUrl: imported.previewUrl || '',
            verification,
          },
        },
      });
      const payload = {
        ok: true,
        text,
        usage: null,
        toolUsage,
        handoff: null,
        statuses,
        message: assistantMessage,
        autoArtifact: null,
        project: { ...readProjectBundle(api, slug), readiness: projectAssetReadiness(api, slug) },
      };
      emitDesignEvent(slug, project, {
        op: 'design:done',
        type: 'done',
        detail: 'Saved page imported as an editable board',
        sessionKey,
      });
      if (stream) {
        writeNdjson(res, { type: 'done', ...payload });
        res.end();
        return;
      }
      return json(res, 200, payload);
    } catch (e) {
      emitDesignEvent(slug, project, {
        op: 'design:error',
        type: 'error',
        detail: e.message || 'Saved page import failed',
        error: e.message || 'Saved page import failed',
        sessionKey,
      });
      if (stream) {
        writeNdjson(res, { type: 'error', error: e.message || 'Saved page import failed' });
        res.end();
        return;
      }
      return json(res, 500, { error: e.message || 'Saved page import failed' });
    }
  }

  if (!submit) return json(res, 503, { error: 'Agent runtime unavailable' });
  try {
    const submitOptions = {
      content: agentContent,
      channelId: `design:${slug}`,
      channelName: `design:${project.name}`,
      sessionKey,
      userId: parsed?.user || body.userName || 'designer',
      userName: body.userName || parsed?.user || 'Designer',
      userRole: parsed?.auth?.role || 'creator',
      trigger: 'dm',
      platform: 'web',
      isDm: true,
      promptMode: 'design',
      allowedTools: allowedDesignTools,
      forceToolName: forcedDesignToolName,
      toolIntentContent: content,
      memoryEnvelope,
      designContext: {
        projectSlug: slug,
        projectName: project.name,
        designKbSlug: memoryEnvelope.designKbSlug,
        currentArtifactId: selectedArtifact?.artifactId || null,
        currentVersionId: selectedArtifact?.versionId || null,
        currentArtifactTitle: selectedArtifact?.title || '',
        currentArtifactLayoutMode: selectedArtifact?.layoutMode || '',
        currentArtifactSlotIds: selectedArtifact?.slotIds || [],
        selectedSlot: slotContext || null,
        selectedSlotId: slotContext?.slotId || null,
        selectedSlotAction: slotContext?.action || null,
        selectedObjectEdit: objectEditIntent,
        selectedObjectNeedsAssetLookup: objectEditNeedsLookup,
        selectedObject: slotContext?.selectedObject || null,
        selectedObjects: slotContext?.selectedObjects || slotContext?.selectedObject?.selectedObjects || [],
        selectedArtboardEdit: selectedArtboardEditIntent || selectedArtboardPatchIntent,
        selectedArtboardPatch: selectedArtboardPatchIntent,
        selectedArtboardId: (selectedArtboardEditIntent || selectedArtboardPatchIntent) ? slotContext?.slotId || null : null,
      },
      onStatus: evt => {
        const safe = publicStatusEvent(evt);
        if (!shouldEmitChatStatus(safe)) return;
        statuses.push(safe);
        emitDesignEvent(slug, project, { ...safe, sessionKey });
        if (stream) writeNdjson(res, { type: 'status', event: safe });
      },
    };
    const submitMeta = {
      lane: 'interactive',
      priority: 95,
      route: 'design.chat',
      graph: slug,
      allowInterjection: true,
    };
    let activeForcedDesignToolName = forcedDesignToolName;
    let result = await submit(submitOptions, submitMeta);
    const retryToolName = designTurnRetryToolName(api, slug, content, result, beforeKeys, {
      objectEditIntent,
      slotAction: slotContext?.action || '',
    });
    if (retryToolName) {
      sendStatus({
        type: 'tool_retry',
        tool: retryToolName,
        detail: retryToolName === 'import_saved_page_to_board'
          ? 'The design turn ended without creating an artifact; retrying as a saved-page import.'
          : 'The design turn ended without creating an artifact; retrying as a board draft.',
      });
      activeForcedDesignToolName = retryToolName;
      result = await submit({
        ...submitOptions,
        content: [
          agentContent,
          retryToolName === 'import_saved_page_to_board'
            ? '[SYSTEM: The previous response ended without creating or updating a design artifact. This request is about an uploaded saved page/current UI. Call `import_saved_page_to_board` now to create an editable faithful GrapesJS board from the page asset.]'
            : '[SYSTEM: The previous response ended without creating or updating a design artifact. This is an explicit visual deliverable request. Call `draft_design_board` now with concrete board/artboard assignments, then verify the created board.]',
        ].join('\n\n'),
        forceToolName: activeForcedDesignToolName,
      }, submitMeta);
    }
    const requiredToolFailure = result?.forcedToolFailure || (
      activeForcedDesignToolName && !result?.toolUsage?.[activeForcedDesignToolName]
        ? {
          tool: activeForcedDesignToolName,
          attempts: null,
          reason: 'required_design_tool_not_called',
          textPreview: String(result?.text || '').trim().slice(0, 500),
        }
        : null
    );
    if (requiredToolFailure) {
      const failureStatus = sendStatus({
        type: 'forced_tool_failed',
        tool: requiredToolFailure.tool,
        attempts: requiredToolFailure.attempts || undefined,
        detail: `Required design tool ${requiredToolFailure.tool} was not called by the model.`,
      });
      const error = `Required design tool ${requiredToolFailure.tool} was not called by the model.`;
      emitDesignEvent(slug, project, {
        op: 'design:error',
        type: 'error',
        detail: error,
        error,
        sessionKey,
      });
      const payload = {
        ok: false,
        error,
        forcedToolFailure: requiredToolFailure,
        statuses: [...statuses, failureStatus].filter((event, index, arr) => event && arr.indexOf(event) === index),
        usage: result?.usage || null,
        toolUsage: result?.toolUsage || null,
        project: { ...readProjectBundle(api, slug), readiness: projectAssetReadiness(api, slug) },
      };
      if (stream) {
        writeNdjson(res, { type: 'error', ...payload });
        res.end();
        return;
      }
      return json(res, 502, payload);
    }
    let text = result?.text || '';
    const handoff = result?.toolUsage?.export_design_project ? latestHandoffSummary(api, slug) : null;
    if (handoff?.downloadUrl && !text.includes(handoff.downloadUrl)) {
      text = `${text.trim() || 'The design handoff package is ready.'}\n\n[Download handoff ZIP](${handoff.downloadUrl})`;
    }
    const autoArtifact = maybeCreateMediaArtifact(api, slug, text, beforeKeys, {
      mediaToolUsed: mediaPreviewToolWasUsed(result?.toolUsage),
      skipRenderExports: !!result?.toolUsage?.render_design_image,
    });
    text = stripMarkdownImagesForDesignChat(text);
    if (autoArtifact && stream) {
      const autoArtifactStatus = {
        type: 'tool_exec_done',
        tool: 'patch_design_board',
        detail: 'Wrapped returned media in a preview artifact',
        durationMs: 0,
      };
      emitDesignEvent(slug, project, { ...autoArtifactStatus, sessionKey });
      writeNdjson(res, { type: 'status', event: autoArtifactStatus });
    }
    if (!text.trim() && autoArtifact) text = 'I created a preview artifact for the generated media.';
    const assistantMessage = appendProjectMessage(api, slug, {
      role: 'assistant',
      text,
      metadata: {
        usage: result?.usage || null,
        toolUsage: result?.toolUsage || null,
        handoff: handoff || null,
        autoArtifact: autoArtifact ? {
          artifactId: autoArtifact.artifact.id,
          versionId: autoArtifact.version.id,
        } : null,
      },
    });
    const payload = {
      ok: true,
      text,
      usage: result?.usage || null,
      toolUsage: result?.toolUsage || null,
      handoff: handoff || null,
      statuses,
      message: assistantMessage,
      autoArtifact,
      project: { ...readProjectBundle(api, slug), readiness: projectAssetReadiness(api, slug) },
    };
    if (stream) {
      emitDesignEvent(slug, project, {
        op: 'design:done',
        type: 'done',
        detail: text.trim() ? text.trim().slice(0, 140) : 'Completed design turn',
        sessionKey,
      });
      writeNdjson(res, { type: 'done', ...payload });
      res.end();
      return;
    }
    emitDesignEvent(slug, project, {
      op: 'design:done',
      type: 'done',
      detail: text.trim() ? text.trim().slice(0, 140) : 'Completed design turn',
      sessionKey,
    });
    return json(res, 200, payload);
  } catch (e) {
    emitDesignEvent(slug, project, {
      op: 'design:error',
      type: 'error',
      detail: e.message || 'Design chat failed',
      error: e.message || 'Design chat failed',
      sessionKey,
    });
    if (stream) {
      writeNdjson(res, { type: 'error', error: e.message || 'Design chat failed' });
      res.end();
      return;
    }
    return json(res, 500, { error: e.message || 'Design chat failed' });
  }
}

function appHtml(api) {
  const file = path.join(__dirname, 'static', 'app.html');
  let html = fs.readFileSync(file, 'utf8');
  const config = getConfig(api);
  const brand = {
    app: 'Persona Design',
    coreUrl: config.publicUrl || '',
  };
  html = html.replace('</head>', `<script>window.__PERSONA_DESIGN__=window.__SPORE_DESIGN__=${JSON.stringify(brand)};</script></head>`);
  return html;
}

function designPromptSection(api, opts = {}) {
  if (opts.memoryEnvelope?.mode !== DESIGN_MODE) return null;
  const project = opts.designContext || {};
  const projectName = project.projectName || opts.memoryEnvelope.designProjectSlug || 'current design project';
  const projectSlug = project.projectSlug || opts.memoryEnvelope.designProjectSlug || opts.memoryEnvelope.primarySlug || '';
  const isSlotWorker = ['slot-drafter', 'artboard-drafter'].includes(project.workerRole);
  const operatingRefs = renderDesignOperatingReferences(api, opts, { worker: isSlotWorker });
  const codeIndexContext = projectSlug ? designCodeIndexContext(api, projectSlug) : '';
  if (isSlotWorker) {
    return [
      '## Spore Design Artboard Worker',
      designBaseContextDirections('worker', opts),
      codeIndexContext,
      operatingRefs,
    ].filter(Boolean).join('\n');
  }
  const selectedArtifact = project.currentArtifactId
    ? String(project.currentArtifactId)
      + (project.currentVersionId ? ' / ' + project.currentVersionId : '')
      + (project.currentArtifactTitle ? ' (' + project.currentArtifactTitle + ')' : '')
    : 'none';
  const selectedSlots = Array.isArray(project.currentArtifactSlotIds) && project.currentArtifactSlotIds.length
    ? project.currentArtifactSlotIds.join(', ')
    : 'none';
  return [
    '## Spore Design Workspace',
    'Selected artifact: ' + selectedArtifact,
    'Selected artboard IDs: ' + selectedSlots,
    '',
    designBaseContextDirections('orchestrator', opts),
    'When the user asks you to make, create, design, revise, fix, expand, or animate a visual deliverable, call the relevant design tool in that same turn. Do not answer with only "I will", "let me", "now drafting", or other future-tense progress text.',
    'When the user references a selected artboard such as A2/S3, do not say you need to read the artboard code first. Call draft_design_board with currentArtifactId/currentVersionId plus sourceArtboardId/referenceArtboardId; the tool resolves stored code, style signature, and continuity from the selected artifact.',
    'For a materially new deliverable based on a selected artboard, such as a brand kit using A2 as the logo/inspiration, call draft_design_board in the same turn with createNewArtifact:true, sourceArtboardId/referenceArtboardId, canvasTitle, layoutMode, request/sharedBrief, and concrete artboard assignments.',
    'For edits, refinements, selected artboards, or follow-ups, preserve the selected/current artifact unless the user asks for a materially different surface, flow, product, platform, or deliverable.',
    `Use inspect_design_toolkit and graph_query when you need the relevant design playbook instead of relying on memorized prompt text. For graph_query, omit graph for the project graph and use graph:"${DESIGN_KB_SLUG}" for shared Spore Design Knowledge Base playbooks.`,
    'For uploaded app/source-code references, call design_code_overview, search_design_symbols, and get_design_code_snippet instead of guessing project structure from filenames or generic summaries. If the code index is empty but code assets exist, call index_design_code_assets first.',
    'For uploaded browser-saved pages/current UI snapshots where the user wants an editable faithful base, call import_saved_page_to_board. Do not ask artboard workers to approximate or redraw the page first.',
    'Use request_design_brief only when major design intent is contradictory or too underspecified to draft useful options. For explicit exploratory deliverables like "design conference badge options", "make poster options", "create logo variations", or "draft landing page directions", call draft_design_board in the same turn using reasonable assumptions; ask follow-up questions after or alongside the artifact, not instead of creating it.',
    'Before final delivery after creating or revising visual boards, run verify_design_board. If it returns verified:true or needsRevision:false, do not mutate the artifact again for warnings. Repair only when needsRevision:true; pass verify_design_board.repairArtboards or affectedArtboardIds so only broken artboards are reworked.',
    'When a user correction, eval failure, or repair teaches a durable lesson, call record_design_learning so future turns can recall it from the graph.',
    codeIndexContext,
    operatingRefs,
  ].filter(Boolean).join('\n');
}

function designToolAvailable(ctx = {}) {
  return !!(ctx.memoryEnvelope?.mode === DESIGN_MODE || ctx.designContext?.projectSlug);
}

function projectSlugFromInput(input = {}, ctx = {}) {
  return input.projectSlug || ctx.designContext?.projectSlug || ctx.memoryEnvelope?.designProjectSlug || ctx.memoryEnvelope?.primarySlug;
}

function registerTools(api) {
  api.registerTool('inspect_design_asset', {
    namespaced: false,
    platforms: ['web'],
    available: designToolAvailable,
    description: 'Safely inspect an uploaded Persona Design project asset without shell commands. Use this when image analysis returns blank/error, when you need dimensions, alpha/transparency, dominant local colors, SVG color hints, saved-page pageReference/pageSummary/page_content reconstruction packets, byte size, exact Preview URLs, or bounded source text before designing from a reference.',
    inputSchema: {
      type: 'object',
      properties: {
        projectSlug: { type: 'string' },
        assetId: { type: 'string' },
        path: { type: 'string' },
        fileName: { type: 'string' },
        name: { type: 'string' },
        detail: { type: 'string', enum: ['summary', 'content', 'source', 'full', 'page_content', 'page_blueprint', 'blueprint'], description: 'Use page_content for uploaded HTML/saved-page UI references; use content/source/full for bounded text/code content.' },
        includeContent: { type: 'boolean', description: 'Return bounded source text/content when true.' },
        maxChars: { type: 'number', description: 'Maximum text/source characters to return, clamped by the routed model context window and tool-result cap.' },
      },
    },
    execute: async (input, ctx) => {
      const slug = projectSlugFromInput(input, ctx);
      if (!slug) return { error: 'projectSlug is required' };
      return inspectDesignAsset(api, slug, input, ctx);
    },
  });

  api.registerTool('inspect_design_toolkit', {
    namespaced: false,
    platforms: ['web'],
    available: designToolAvailable,
    description: 'Return a focused Persona Design toolkit recipe for standardized canvases, inline SVG/vector craft, GSAP animation, Chart.js charts, SortableJS drag/reorder interactions, vanilla canvas, Three.js modules, generated raster assets, or AutoTrace SVG tracing. Use this before choosing a library or built-in skill so artifacts stay consistent and reusable.',
    inputSchema: {
      type: 'object',
      properties: {
        projectSlug: { type: 'string' },
        intent: { type: 'string' },
        request: { type: 'string' },
        artifactType: { type: 'string' },
        layoutMode: { type: 'string' },
        library: { type: 'string', enum: ['gsap', 'chartjs', 'sortable', 'three', 'svg', 'vector'] },
        card: { type: 'string', enum: ['slot_canvas', 'svg_vector', 'animation_gsap', 'chart_chartjs', 'drag_sortable', 'canvas_vanilla', 'image_flux', 'trace_autotrace', 'three_cdn_recipe'] },
        needsInteraction: { type: 'boolean' },
        needsExternalAssets: { type: 'boolean' },
      },
    },
    execute: async (input) => inspectDesignToolkit(input, api),
  });

  api.registerTool('import_saved_page_to_board', {
    namespaced: false,
    platforms: ['web'],
    mutating: true,
    available: designToolAvailable,
    description: 'Deterministically import an uploaded browser-saved HTML/MHTML/WebArchive/current UI asset into a GrapesJS-backed editable board. Use this when the user wants a faithful 1:1 starting point from an existing page or saved UI; it renders the page in Chromium, converts the visible viewport into positioned editable objects, rewrites local project file URLs, and saves one board artifact. Do not use this for creative reinterpretations, options, or new designs; use draft_design_board after the import when designing changes from the imported board.',
    inputSchema: {
      type: 'object',
      properties: {
        projectSlug: { type: 'string' },
        assetId: { type: 'string', description: 'Uploaded saved-page asset id. If omitted, the latest page-like asset is used.' },
        path: { type: 'string' },
        fileName: { type: 'string' },
        name: { type: 'string' },
        title: { type: 'string', description: 'Board title. Defaults to the saved page title or asset name.' },
        summary: { type: 'string' },
        artboardId: { type: 'string', description: 'Imported artboard id. Defaults to A1.' },
        artboardTitle: { type: 'string' },
        viewportWidth: { type: 'number', description: 'Render viewport width, default 1440.' },
        viewportHeight: { type: 'number', description: 'Render viewport height, default 1000.' },
        targetWidth: { type: 'number', description: 'Maximum CSS render/edit board width after import normalization. Default 1440; set normalizeScale false to keep raw requested viewport dimensions.' },
        targetHeight: { type: 'number', description: 'Optional maximum CSS render/edit board height after import normalization.' },
        normalizeScale: { type: 'boolean', description: 'When true/default, render oversized requested viewports at a practical CSS canvas size instead of shrinking a 4K page after capture.' },
        fullPage: { type: 'boolean', description: 'When true, import the full captured page surface. Default false imports the visible viewport for faithful current-UI reconstruction.' },
        includeDormantSurfaces: { type: 'boolean', description: 'When true, append hidden/dormant source panels below the viewport as editable references. Default follows fullPage.' },
        maxElements: { type: 'number', description: 'Maximum visible boxes/text layers to import. Default 900, max 1800.' },
        latest: { type: 'boolean', description: 'When true/default, fall back to the newest uploaded asset if no assetId/path/name is supplied.' },
      },
    },
    execute: async (input, ctx) => {
      const slug = projectSlugFromInput(input, ctx);
      if (!slug) return { error: 'projectSlug is required' };
      try {
        return await importSavedPageToBoard(api, slug, input, ctx);
      } catch (e) {
        return { error: e.message || String(e) };
      }
    },
  });

  api.registerTool('index_design_code_assets', {
    namespaced: false,
    platforms: ['web'],
    available: designToolAvailable,
    description: 'Build or refresh the structural Persona Design code index for uploaded project source assets and saved-page HTML. Use this when design_code_overview is empty or stale before recreating, revamping, or preserving an uploaded app/codebase.',
    inputSchema: {
      type: 'object',
      properties: {
        projectSlug: { type: 'string' },
        assetId: { type: 'string' },
        assetIds: { type: 'array', items: { type: 'string' } },
        force: { type: 'boolean', description: 'Re-index even when content hash is unchanged.' },
        limit: { type: 'number', description: 'Maximum code assets to index; default 300.' },
        topN: { type: 'number', description: 'Number of top components/surfaces to include in overview.' },
      },
    },
    execute: async (input, ctx) => {
      const slug = projectSlugFromInput(input, ctx);
      if (!slug) return { error: 'projectSlug is required' };
      return indexDesignCodeAssets(api, slug, input);
    },
  });

  api.registerTool('design_code_overview', {
    namespaced: false,
    platforms: ['web'],
    available: designToolAvailable,
    description: 'Return a compact overview of indexed uploaded source assets: files, languages, entry points, component-like symbols, imports, and hot callees. Use before searching snippets when the user references an uploaded codebase or saved page source.',
    inputSchema: {
      type: 'object',
      properties: {
        projectSlug: { type: 'string' },
        topN: { type: 'number' },
        top_n: { type: 'number' },
        fileLimit: { type: 'number' },
      },
    },
    execute: async (input, ctx) => {
      const slug = projectSlugFromInput(input, ctx);
      if (!slug) return { error: 'projectSlug is required' };
      return designCodeOverview(api, slug, input);
    },
  });

  api.registerTool('search_design_symbols', {
    namespaced: false,
    platforms: ['web'],
    available: designToolAvailable,
    description: 'Search indexed uploaded design source by symbol name, qname, kind, file, path, language, or export status. Use this to locate components, routes, selectors, DOM ids/classes, functions, and entry points before asking for snippets.',
    inputSchema: {
      type: 'object',
      properties: {
        projectSlug: { type: 'string' },
        query: { type: 'string', description: 'General symbol/selector search. Supports pipe- or comma-separated selectors such as #app|#canvas|.chat-panel.' },
        selector: { type: 'string', description: 'A CSS/DOM selector to locate in indexed source.' },
        selectors: { type: 'array', items: { type: 'string' }, description: 'Multiple CSS/DOM selectors to locate.' },
        name: { type: 'string' },
        qname: { type: 'string' },
        kind: { type: 'string' },
        file: { type: 'string' },
        path: { type: 'string' },
        language: { type: 'string' },
        exported: { type: 'boolean' },
        limit: { type: 'number' },
        maxChars: { type: 'number', description: 'Maximum returned characters; default 7000.' },
      },
    },
    execute: async (input, ctx) => {
      const slug = projectSlugFromInput(input, ctx);
      if (!slug) return { error: 'projectSlug is required' };
      return searchDesignSymbols(api, slug, input);
    },
  });

  api.registerTool('get_design_code_snippet', {
    namespaced: false,
    platforms: ['web'],
    available: designToolAvailable,
    description: 'Read a bounded line-numbered source snippet from an indexed uploaded design code asset by qname, assetId, or file path. Use after design_code_overview/search_design_symbols to inspect exact implementation details without shell/file tools.',
    inputSchema: {
      type: 'object',
      properties: {
        projectSlug: { type: 'string' },
        qname: { type: 'string' },
        assetId: { type: 'string' },
        file: { type: 'string' },
        path: { type: 'string' },
        startLine: { type: 'number' },
        start_line: { type: 'number' },
        endLine: { type: 'number' },
        end_line: { type: 'number' },
        maxLines: { type: 'number' },
        maxChars: { type: 'number', description: 'Maximum returned characters, default 12000 and hard-capped at 20000.' },
        maxLineChars: { type: 'number', description: 'Maximum characters per source line, default 1600.' },
      },
    },
    execute: async (input, ctx) => {
      const slug = projectSlugFromInput(input, ctx);
      if (!slug) return { error: 'projectSlug is required' };
      try {
        return getDesignCodeSnippet(api, slug, input);
      } catch (e) {
        return { error: e.message || String(e) };
      }
    },
  });

  api.registerTool('inspect_design_board', {
    namespaced: false,
    platforms: ['web'],
    available: designToolAvailable,
    description: 'Inspect the current GrapesJS-backed Persona Design board. Returns a compact artboard/status summary by default; request a specific artboard for bounded code/object details. Full projectJson is intentionally omitted unless explicitly requested for debugging.',
    inputSchema: {
      type: 'object',
      properties: {
        projectSlug: { type: 'string' },
        artifactId: { type: 'string' },
        versionId: { type: 'string' },
        artboardId: { type: 'string', description: 'Optional artboard/slot id such as A1 or S2 for focused inspection.' },
        slotId: { type: 'string' },
        detail: { type: 'string', enum: ['summary', 'artboard', 'project_json', 'full'], description: 'Default summary is compact. Use artboard with artboardId for targeted repairs. Use project_json/full only for debugging.' },
        includeHtml: { type: 'boolean', description: 'Include bounded selected-artboard HTML/CSS/JS snippets when inspecting one artboard.' },
        includeProjectJson: { type: 'boolean', description: 'Include or preview projectJson only when debugging board serialization.' },
        maxChars: { type: 'number', description: 'Maximum result/source characters, clamped by routed model limits.' },
      },
    },
    execute: async (input, ctx) => {
      const slug = projectSlugFromInput(input, ctx);
      if (!slug) return { error: 'projectSlug is required' };
      return inspectDesignBoard(api, slug, input, ctx);
    },
  });

  api.registerTool('draft_design_board', {
    namespaced: false,
    platforms: ['web'],
    available: designToolAvailable,
    description: 'Draft a GrapesJS-backed Persona Design board and fill it with labeled artboards such as A1/A2 or S1/S2. Execution mode choices are auto, parallel workers for independent abstract explorations, one serial worker for cohesive surfaces/flows/websites/decks/storyboards, and one hybrid worker for multiple states of one selected design family. Workers receive only their assigned artboard brief/assets and return structured artboard JSON; they must not mutate artifacts, verify, export, record decisions, message the user, run shell commands, or write files. The tool creates or patches one live board version and injects completed artboards as workers return, then commits one final version when the run completes. For revisions, selected artboards, UI requeue, and verification repairs, pass artifactId plus repairArtboardIds/affectedArtboardIds or repairArtboards so only targeted artboards change. Do not restart unaffected artboards. When expanding a chosen option such as A2 into states, pass sourceArtboardId/referenceArtboardId and make new S-labeled artboards unless the user asked for a direct edit. If liveArtifact is returned, verify that version with verify_design_board; do not copy the same artboards into a duplicate patch_design_board call.',
    inputSchema: {
      type: 'object',
      properties: {
        projectSlug: { type: 'string' },
        artifactId: { type: 'string', description: 'Existing artifact to patch when the user is editing, revising, continuing, or building on the selected/current design. Omit only for a genuinely new board.' },
        targetArtifactId: { type: 'string', description: 'Alias for artifactId when the orchestrator is explicitly targeting an existing live canvas.' },
        currentArtifactId: { type: 'string', description: 'Alias for the selected/current artifact id supplied by the UI context.' },
        reviseCurrent: { type: 'boolean', description: 'Set true when this draft is a revision of the current selected artifact.' },
        sourceArtboardId: { type: 'string', description: 'Chosen artboard whose visual system should be preserved when expanding into states or follow-up variants, e.g. A1.' },
        referenceArtboardId: { type: 'string', description: 'Alias for sourceArtboardId.' },
        styleSourceArtboardId: { type: 'string', description: 'Alias for sourceArtboardId when the selected artboard should define palette/layout/style continuity.' },
        sourceSlotId: { type: 'string', description: 'Chosen option/slot whose visual DNA should be preserved when expanding into states or follow-up variants, e.g. A1.' },
        referenceSlotId: { type: 'string', description: 'Alias for sourceSlotId.' },
        styleSourceSlotId: { type: 'string', description: 'Alias for sourceSlotId when the selected slot should define palette/layout/style continuity.' },
        createNewArtifact: { type: 'boolean', description: 'Set true only when the user explicitly asks for a new/separate board or artifact.' },
        replaceSlots: { type: 'boolean', description: 'When true, replace the existing slot set on the target artifact. Defaults to true for expanding an option board into S-state/storyboard slots.' },
        appendSlots: { type: 'boolean', description: 'When true, append/update slots on the target artifact instead of replacing them.' },
        request: { type: 'string', description: 'The current user request being decomposed.' },
        sharedBrief: { type: 'string', description: 'Distilled shared brief/brand constraints all workers should obey.' },
        canvasTitle: { type: 'string' },
        layoutMode: { type: 'string', enum: ['options', 'states', 'storyboard', 'single'] },
        executionMode: { type: 'string', enum: ['auto', 'parallel', 'serial', 'hybrid'], description: 'How to draft slots. auto/default infers from the brief. parallel is only for explicit independent abstract/directional exploration. serial uses one worker for concrete cohesive deliverables and dependent flows, storyboards, login/signup/onboarding/checkout progressions. hybrid uses one worker for multiple states that must share one selected shell/design family. Selected-design S-state/screens/storyboard requests are forced to hybrid even if parallel is supplied.' },
        artboardAspectRatio: { type: 'string' },
        slotAspectRatio: { type: 'string' },
        artboardPrefix: { type: 'string' },
        slotPrefix: { type: 'string' },
        count: { type: 'number', description: 'Number of workers/options to create when slots is omitted. Max 10.' },
        maxConcurrency: { type: 'number', description: 'Parallel worker limit. Defaults to 5, max 8.' },
        workerTimeoutMs: { type: 'number', description: 'Wall-clock timeout per slot. Defaults to 180000ms (max 900000); a worker that drafts several slots in one pass gets proportionally longer. Timed-out workers return in failedSlots while successful slots continue.' },
        workerMaxIterations: { type: 'number', description: 'Per-worker agent iteration cap. Defaults to 30, max 30.' },
        workerMaxToolCalls: { type: 'number', description: 'Per-worker total tool-call budget. Defaults to 3, max 8. Workers should inspect once, then return slot JSON.' },
        liveArtifact: { type: 'boolean', description: 'When true/default, create a live placeholder board immediately and patch artboards into it as workers return.' },
        returnSlotCode: { type: 'boolean', description: 'Return full slot html/css/js in the tool result. Defaults to false when liveArtifact succeeds to avoid forcing the orchestrator to emit giant follow-up tool calls.' },
        sourceAssetIds: { type: 'array', items: { type: 'string' }, description: 'Shared relevant project asset IDs. Workers receive only these assets unless a slot overrides them.' },
        referenceAssetIds: { type: 'array', items: { type: 'string' }, description: 'Project assets used as reference evidence only, such as saved-page/current-UI HTML. These help worker context but should not be reported as rendered source assets unless their Preview URL appears in the output.' },
        repairArtboardIds: { type: 'array', items: { type: 'string' }, description: 'Affected artboard ids from verify_design_board. Use this or repairArtboards for targeted repairs.' },
        affectedArtboardIds: { type: 'array', items: { type: 'string' }, description: 'Alias for repairArtboardIds.' },
        repairSlotIds: { type: 'array', items: { type: 'string' }, description: 'Legacy alias for repairArtboardIds.' },
        affectedSlotIds: { type: 'array', items: { type: 'string' }, description: 'Alias for repairSlotIds.' },
        allowImageGeneration: { type: 'boolean', description: 'Enable generate_design_image for all workers only when raster support imagery is explicitly desired.' },
        allowTracing: { type: 'boolean', description: 'Enable trace_design_image for all workers only when explicit vector tracing is desired.' },
        repairArtboards: {
          type: 'array',
          description: 'Artboard repair assignments returned by verify_design_board. Pass these through directly when needsRevision is true.',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              title: { type: 'string' },
              direction: { type: 'string' },
              aspectRatio: { type: 'string' },
              fit: { type: 'string', enum: ['contain', 'cover', 'none'] },
            },
          },
        },
        repairSlots: {
          type: 'array',
          description: 'Legacy alias for repairArtboards.',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              title: { type: 'string' },
              direction: { type: 'string' },
              aspectRatio: { type: 'string' },
              fit: { type: 'string', enum: ['contain', 'cover', 'none'] },
            },
          },
        },
        slots: {
          type: 'array',
          description: 'Worker assignments. Each worker should be narrowly scoped to one slot direction.',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Slot moniker such as A1, A2, S1.' },
              title: { type: 'string' },
              direction: { type: 'string', description: 'Distinct creative/design direction for this worker.' },
              instructions: { type: 'string', description: 'Relevant per-worker instructions only.' },
              aspectRatio: { type: 'string' },
              fit: { type: 'string', enum: ['contain', 'cover', 'none'] },
              requiredAssetIds: { type: 'array', items: { type: 'string' } },
              sourceAssetIds: { type: 'array', items: { type: 'string' } },
              avoid: { type: ['string', 'array'], items: { type: 'string' } },
              allowImageGeneration: { type: 'boolean' },
              allowTracing: { type: 'boolean' },
            },
          },
        },
        artboards: {
          type: 'array',
          description: 'Worker assignments. Each worker should be narrowly scoped to one artboard direction.',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Artboard moniker such as A1, A2, S1.' },
              title: { type: 'string' },
              direction: { type: 'string', description: 'Distinct creative/design direction for this worker.' },
              instructions: { type: 'string', description: 'Relevant per-worker instructions only.' },
              aspectRatio: { type: 'string' },
              fit: { type: 'string', enum: ['contain', 'cover', 'none'] },
              requiredAssetIds: { type: 'array', items: { type: 'string' } },
              sourceAssetIds: { type: 'array', items: { type: 'string' } },
              avoid: { type: ['string', 'array'], items: { type: 'string' } },
              allowImageGeneration: { type: 'boolean' },
              allowTracing: { type: 'boolean' },
            },
          },
        },
      },
    },
    execute: async (input, ctx) => {
      const slug = projectSlugFromInput(input, ctx);
      if (!slug) return { error: 'projectSlug is required' };
      return draftDesignBoard(api, slug, input, ctx);
    },
  });

  api.registerTool('patch_design_board', {
    namespaced: false,
    platforms: ['web'],
    mutating: true,
    available: designToolAvailable,
    description: 'Create or patch a GrapesJS-backed Persona Design board. This is a storage/mutation tool, not an instruction generator: provide completed artboards, repairArtboards, a projectJson, or a single targeted artboardId/html/objects patch. Use artifactId to revise the current board; omit artifactId only for a materially new deliverable. Existing artboards are preserved unless replaceArtboards is true. For generated option/state/storyboard batches prefer draft_design_board because it can orchestrate workers and patch the live board incrementally. Keep SVG/logo/icon artboards scalable with numeric viewBox, responsive width/height, preserveAspectRatio, accessible title/desc or aria-label, prefixed defs ids, and valid url(#id)/href references. Use toolkitLibraries only for approved runtime libraries such as gsap, chartjs, sortable, or three. After saving, run verify_design_board before final delivery. When using exact uploaded logos, wordmarks, product images, or brand marks, render the project asset URL and include matching sourceAssetIds.',
    inputSchema: {
      type: 'object',
      properties: {
        projectSlug: { type: 'string' },
        artifactId: { type: 'string', description: 'Existing board artifact to patch. Omit only for a materially new board.' },
        targetArtifactId: { type: 'string', description: 'Alias for artifactId.' },
        currentArtifactId: { type: 'string', description: 'Alias for artifactId from selected UI context.' },
        createNewArtifact: { type: 'boolean', description: 'Force a separate new artifact even when a current artifact exists.' },
        title: { type: 'string' },
        summary: { type: 'string' },
        artifactType: { type: 'string', enum: ['board', 'prototype', 'asset', 'brief'], description: 'Use board for design canvases, prototype only when explicitly interactive, asset for focused SVG/icon/logo output, brief for handoff documents.' },
        layoutMode: { type: 'string', enum: ['options', 'states', 'storyboard', 'single'], description: 'How the artifact is arranged. For flows, prefer states or storyboard; for exploration, prefer options.' },
        stateCount: { type: 'number', description: 'Number of visible flow states/artboards, when applicable.' },
        variantCount: { type: 'number', description: 'Number of visible design variants/options, when applicable.' },
        canvasTitle: { type: 'string', description: 'Human title displayed on the standardized board. The design agent decides this title.' },
        slotPrefix: { type: 'string', description: 'Short prefix for generated slot labels. Defaults to A for options and S for states/storyboards.' },
        slotAspectRatio: { type: 'string', description: 'Default slot aspect ratio, such as 1 / 1, 4 / 3, 16 / 9, or 9 / 16.' },
        slotFit: { type: 'string', enum: ['contain', 'cover', 'none'], description: 'Default slot fit behavior. contain scales oversized slot content into the visible frame.' },
        replaceArtboards: { type: 'boolean', description: 'When true, replace the whole artboard set. Otherwise matching artboard ids update in place and omitted existing artboards remain visible.' },
        artboardId: { type: 'string', description: 'Single artboard id to update when passing html/css/js/objects directly.' },
        artboardAspectRatio: { type: 'string' },
        projectJson: { type: 'object', description: 'Complete GrapesJS-compatible Spore board project data.' },
        artboards: {
          type: 'array',
          description: 'Preferred structured mutation path. Each artboard becomes a labeled board surface such as A1, A2, or S1.',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Stable artboard moniker such as A1, A2, B4, or S1.' },
              label: { type: 'string', description: 'Visible artboard label. Defaults from id.' },
              title: { type: 'string' },
              summary: { type: 'string' },
              html: { type: 'string', description: 'Self-contained SVG/HTML/CSS fragment for this artboard.' },
              css: { type: 'string' },
              js: { type: 'string' },
              objects: { type: 'array', items: { type: 'object' } },
              aspectRatio: { type: 'string' },
              fit: { type: 'string', enum: ['contain', 'cover', 'none'] },
            },
          },
        },
        repairArtboards: {
          type: 'array',
          description: 'Targeted artboard patches, usually from verify_design_board.',
          items: { type: 'object' },
        },
        slots: {
          type: 'array',
          description: 'Preferred structured creation path. Each slot becomes a labeled canvas cell such as A1, A2, or S1. Put the designed SVG/HTML fragment for that option/state in slot.html.',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Stable slot moniker such as A1, A2, B4, or S1.' },
              label: { type: 'string', description: 'Visible slot label. Defaults from id or slotPrefix.' },
              title: { type: 'string' },
              summary: { type: 'string' },
              html: { type: 'string', description: 'Self-contained SVG/HTML/CSS fragment for this slot. Use SVG for logos/icons and fluid HTML for UI states.' },
              aspectRatio: { type: 'string' },
              fit: { type: 'string', enum: ['contain', 'cover', 'none'] },
            },
          },
        },
        sourceAssetIds: { type: 'array', items: { type: 'string' }, description: 'Uploaded design asset IDs whose exact /files/design/projects/... URLs are rendered in this artifact. Reference-only assets should stay in the brief/context, not sourceAssetIds. Visual source assets are rejected unless their project asset URL appears in the HTML/CSS/JS.' },
        toolkitLibraries: { type: 'array', items: { type: 'string', enum: ['gsap', 'chartjs', 'sortable', 'three'] }, description: 'Approved Spore Design runtime libraries to inject into the preview only for this artifact version. Use SporeToolkit.when(id) in js.' },
        metadata: { type: 'object' },
        html: { type: 'string' },
        css: { type: 'string' },
        js: { type: 'string' },
      },
      required: [],
    },
    execute: async (input, ctx) => {
      const slug = projectSlugFromInput(input, ctx);
      if (!slug) return { error: 'projectSlug is required' };
      return patchDesignBoard(api, slug, input, ctx);
    },
  });

  api.registerTool('patch_design_object', {
    namespaced: false,
    platforms: ['web'],
    mutating: true,
    available: designToolAvailable,
    description: 'Patch only the selected object from the GrapesJS full-view editor inside the selected artboard. Use this for selected-object AI edits such as animate this logo, restyle this button, replace this image with inline SVG, resize/move this layer, or change one component. It uses the selected object/artboard context supplied by the UI and must not draft, replace, or requeue the whole board. If the selected object is an uploaded/project SVG image, this tool defaults to inlining that exact SVG asset so it can be animated; set reinterpretAsset:true only when the user explicitly asked for a redesigned/reinterpreted mark. For simple inline style changes such as removing a border or changing color/position/size, prefer stylePatch. Provide replacementHtml only when the selected object fragment itself must change, and optional css/js for scoped behavior; keep the selected object id/classes when possible so existing CSS/JS and layers still target it. Surrounding artboard layout and other artboards are preserved.',
    inputSchema: {
      type: 'object',
      properties: {
        projectSlug: { type: 'string' },
        artifactId: { type: 'string', description: 'Existing board artifact from the selected object context.' },
        targetArtifactId: { type: 'string', description: 'Alias for artifactId.' },
        currentArtifactId: { type: 'string', description: 'Alias for artifactId.' },
        artboardId: { type: 'string', description: 'Selected artboard id such as A3.' },
        slotId: { type: 'string', description: 'Alias for artboardId.' },
        objectId: { type: 'string', description: 'Selected GrapesJS/component id. Defaults from selected object context.' },
        selectedObject: { type: 'object', description: 'Selected object payload from the full-view editor. Defaults from designContext.' },
        selectedObjects: { type: 'array', items: { type: 'object' }, description: 'Multiple selected object payloads from the full-view editor. For multi-object edits, prefer css/js targeting these ids/classes, or provide objectPatches.' },
        artboardHtml: { type: 'string', description: 'Current full-view artboard HTML. Defaults from designContext.' },
        replacementHtml: { type: 'string', description: 'Replacement HTML/SVG for just the selected object. Do not include a full board, body, or document.' },
        objectHtml: { type: 'string', description: 'Alias for replacementHtml.' },
        stylePatch: { type: 'object', description: 'Inline CSS property patch for the selected object, for example {"border":"0","outline":"none"}. Use this for simple object style changes instead of CSS that might lose to existing inline styles.' },
        objectStyle: { type: 'object', description: 'Alias for stylePatch.' },
        objectPatches: {
          type: 'array',
          description: 'Per-object replacements for multi-selection edits. Each item targets one selected object by objectId and supplies replacementHtml/objectHtml/html for that object only.',
          items: {
            type: 'object',
            properties: {
              objectId: { type: 'string' },
              replacementHtml: { type: 'string' },
              objectHtml: { type: 'string' },
              html: { type: 'string' },
            },
          },
        },
        assetId: { type: 'string', description: 'Exact source project asset id to inline when replacing an uploaded SVG object.' },
        sourceAssetId: { type: 'string', description: 'Alias for assetId.' },
        assetUrl: { type: 'string', description: 'Exact source project asset Preview URL to inline when replacing an uploaded SVG object.' },
        sourceAssetUrl: { type: 'string', description: 'Alias for assetUrl.' },
        inlineSelectedSvg: { type: 'boolean', description: 'True to inline the selected/uploaded SVG asset exactly before applying css/js animation.' },
        useSelectedSvgAsset: { type: 'boolean', description: 'Defaults true for selected uploaded SVG images. Set false only when replacementHtml is intentionally not based on the selected asset.' },
        reinterpretAsset: { type: 'boolean', description: 'Set true only when the user explicitly asked to redraw/reinterpret the asset instead of using the exact uploaded SVG.' },
        dotClass: { type: 'string', description: 'Class to add to SVG circle elements for dot animation. Defaults to a3-vdot.' },
        css: { type: 'string', description: 'Optional CSS scoped to the replacement object/artboard.' },
        js: { type: 'string', description: 'Optional JS scoped to the replacement object/artboard. Use SporeToolkit.when("gsap", fn) when GSAP is actually used.' },
        title: { type: 'string' },
        summary: { type: 'string' },
        width: { type: 'number' },
        height: { type: 'number' },
        aspectRatio: { type: 'string' },
        sourceAssetIds: { type: 'array', items: { type: 'string' } },
        toolkitLibraries: { type: 'array', items: { type: 'string', enum: ['gsap', 'chartjs', 'sortable', 'three'] } },
        metadata: { type: 'object' },
        changeSummary: { type: 'string' },
      },
    },
    execute: async (input, ctx) => {
      const slug = projectSlugFromInput(input, ctx);
      if (!slug) return { error: 'projectSlug is required' };
      return patchDesignObject(api, slug, input, ctx);
    },
  });

  api.registerTool('revise_design_artifact', {
    namespaced: false,
    platforms: ['web'],
    mutating: true,
    available: () => false,
    description: 'Add a new version to an existing standalone HTML/SVG/CSS/JS Persona Design artifact. This is a storage tool, not an instruction-to-design generator: do not call it with only instructions, a label map, or empty slots. It must receive previewable html/css/js or slots whose html already contains the revised fragments. Use this only for iterations of the same artifact/workstream; if the user asks for a materially different deliverable, flow, platform, or surface, create a separate artifact instead of folding it into this artifact as another version. Preserve or improve the unified design-board structure when the artifact compares multiple options, states, slides, or storyboard steps. For standardized slot canvases, pass slots with stable labels such as A2 or S3 to update those cells; existing slots are preserved by default unless replaceSlots is true, and the tool rejects replacing a slot canvas with an unrelated raw board. If draft_design_slots just returned liveArtifact for the same artifact/version, do not call this tool just to copy compact slot summaries back into the artifact; verify the liveArtifact instead, and use this only for targeted technical fixes or explicit user revisions. Keep SVG/logo/icon revisions scalable: numeric viewBox, responsive width/height, preserveAspectRatio, accessible title/desc or aria-label, prefixed defs ids, and valid url(#id)/href references. Keep toolkitLibraries aligned with actual JS usage; use inspect_design_toolkit before adding GSAP, Chart.js, SortableJS, or Three.js. Keep artifactType/layoutMode metadata aligned with the revised canvas. For "rendering is broken" requests, first fix preview-fit structure: no body-level fixed oversized board widths like 1920px or 2400px unless responsively scaled; use width:100%, max-width, aspect-ratio, and responsive layouts so the primary design is visible without horizontal cropping. After saving, run verify_design_artifact for deterministic renderability checks before final delivery. When using uploaded logos, symbols, wordmarks, product images, or exact brand marks, render the exact /files/design/projects/... asset URL inside the HTML/CSS and include the matching IDs in sourceAssetIds.',
    inputSchema: {
      type: 'object',
      properties: {
        projectSlug: { type: 'string' },
        artifactId: { type: 'string' },
        title: { type: 'string' },
        summary: { type: 'string' },
        changeSummary: { type: 'string' },
        artifactType: { type: 'string', enum: ['board', 'prototype', 'asset', 'brief'] },
        layoutMode: { type: 'string', enum: ['options', 'states', 'storyboard', 'single'] },
        stateCount: { type: 'number' },
        variantCount: { type: 'number' },
        canvasTitle: { type: 'string' },
        slotPrefix: { type: 'string' },
        slotAspectRatio: { type: 'string' },
        slotFit: { type: 'string', enum: ['contain', 'cover', 'none'] },
        replaceSlots: { type: 'boolean', description: 'When true, replace the whole standardized slot set. Otherwise slots with matching labels update in place and omitted existing slots remain visible.' },
        slots: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              label: { type: 'string' },
              title: { type: 'string' },
              summary: { type: 'string' },
              html: { type: 'string' },
              aspectRatio: { type: 'string' },
              fit: { type: 'string', enum: ['contain', 'cover', 'none'] },
            },
          },
        },
        sourceAssetIds: { type: 'array', items: { type: 'string' }, description: 'Uploaded design asset IDs whose exact /files/design/projects/... URLs are rendered in this revision. Reference-only assets should stay in the brief/context, not sourceAssetIds. Visual source assets are rejected unless their project asset URL appears in the HTML/CSS/JS.' },
        toolkitLibraries: { type: 'array', items: { type: 'string', enum: ['gsap', 'chartjs', 'sortable', 'three'] }, description: 'Approved Spore Design runtime libraries to inject into the preview only for this artifact version. Use SporeToolkit.when(id) in js.' },
        metadata: { type: 'object' },
        versionMetadata: { type: 'object' },
        html: { type: 'string' },
        css: { type: 'string' },
        js: { type: 'string' },
      },
      required: ['artifactId'],
    },
    execute: async (input, ctx) => {
      const slug = projectSlugFromInput(input, ctx);
      if (!slug) return { error: 'projectSlug is required' };
      return slimArtifactToolResult(saveArtifact(api, slug, input, { changeSummary: input.changeSummary || 'Revision' }));
    },
  });

  api.registerTool('record_design_decision', {
    namespaced: false,
    platforms: ['web'],
    mutating: true,
    available: designToolAvailable,
    description: 'Record a design decision, rationale, and status in the current design project graph.',
    inputSchema: {
      type: 'object',
      properties: {
        projectSlug: { type: 'string' },
        title: { type: 'string' },
        summary: { type: 'string' },
        rationale: { type: 'string' },
        status: { type: 'string', enum: ['accepted', 'rejected', 'open'] },
        artifactId: { type: 'string' },
        versionId: { type: 'string' },
      },
      required: ['title', 'summary'],
    },
    execute: async (input, ctx) => {
      const slug = projectSlugFromInput(input, ctx);
      if (!slug) return { error: 'projectSlug is required' };
      return { decision: recordDecision(api, slug, input) };
    },
  });

  api.registerTool('record_design_learning', {
    namespaced: false,
    platforms: ['web'],
    mutating: true,
    available: designToolAvailable,
    description: 'Record a durable design lesson from a user correction, eval miss, or render repair into the current project graph, optionally promoting a generalized lesson to the Persona Design Knowledge Base. Use this for mistakes and reusable repairs, not ordinary design choices.',
    inputSchema: {
      type: 'object',
      properties: {
        projectSlug: { type: 'string' },
        title: { type: 'string' },
        summary: { type: 'string' },
        lesson: { type: 'string' },
        failure: { type: 'string' },
        repair: { type: 'string' },
        status: { type: 'string' },
        scope: { type: 'string', enum: ['project', 'shared'] },
        artifactId: { type: 'string' },
        versionId: { type: 'string' },
        tags: { type: 'array', items: { type: 'string' } },
      },
      required: ['lesson'],
    },
    execute: async (input, ctx) => {
      const slug = projectSlugFromInput(input, ctx);
      if (!slug) return { error: 'projectSlug is required' };
      return { learning: recordLearning(api, slug, input) };
    },
  });

  api.registerTool('accept_design_artifact', {
    namespaced: false,
    platforms: ['web'],
    mutating: true,
    available: designToolAvailable,
    description: 'Accept a design artifact version and promote its reusable pattern into the Persona Design Knowledge Base.',
    inputSchema: {
      type: 'object',
      properties: {
        projectSlug: { type: 'string' },
        artifactId: { type: 'string' },
        versionId: { type: 'string' },
        notes: { type: 'string' },
      },
      required: ['artifactId', 'versionId'],
    },
    execute: async (input, ctx) => {
      const slug = projectSlugFromInput(input, ctx);
      if (!slug) return { error: 'projectSlug is required' };
      return acceptArtifactVersion(api, slug, input.artifactId, input.versionId, input);
    },
  });

  api.registerTool('extract_design_system', {
    namespaced: false,
    platforms: ['web'],
    mutating: true,
    available: designToolAvailable,
    description: 'Save extracted design tokens and rules for the current design project.',
    inputSchema: {
      type: 'object',
      properties: {
        projectSlug: { type: 'string' },
        tokens: { type: 'object' },
        rules: { type: 'array', items: { type: 'string' } },
      },
    },
    execute: async (input, ctx) => {
      const slug = projectSlugFromInput(input, ctx);
      if (!slug) return { error: 'projectSlug is required' };
      return { designSystem: writeDesignSystem(api, slug, input) };
    },
  });

  api.registerTool('request_design_brief', {
    namespaced: false,
    platforms: ['web'],
    mutating: true,
    available: designToolAvailable,
    description: 'Create a focused brief-intake question set for the current Persona Design project when the request is contradictory or too underspecified to draft useful options. Do not use this for concrete exploratory option requests such as badges, posters, slides, logos, landing pages, cards, or screens when brand/project context exists; draft reasonable options first and ask follow-ups after or alongside the artifact. Ask 1-3 focused questions with concrete suggestions instead of exposing raw system fields or guessing major product/design intent.',
    inputSchema: {
      type: 'object',
      properties: {
        projectSlug: { type: 'string' },
        reason: { type: 'string' },
        questions: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              label: { type: 'string' },
              question: { type: 'string' },
              placeholder: { type: 'string' },
              required: { type: 'boolean' },
            },
            required: ['question'],
          },
        },
        suggestions: { type: 'array', items: { type: 'string' } },
      },
      required: ['questions'],
    },
    execute: async (input, ctx) => {
      const slug = projectSlugFromInput(input, ctx);
      if (!slug) return { error: 'projectSlug is required' };
      return requestDesignBrief(api, slug, input);
    },
  });

  api.registerTool('generate_design_image', {
    namespaced: false,
    platforms: ['web'],
    mutating: true,
    available: designToolAvailable,
    description: 'Generate or edit a raster support image through the Flux plugin, immediately store it as a permanent Spore Design project asset, run visual ingestion, and return a /files URL plus a slot snippet. Use only when the user asks for generated imagery/photo/texture or when a raster support asset is clearly needed. The primary design response should still be an HTML/SVG/CSS/JS artifact in the canvas.',
    inputSchema: {
      type: 'object',
      properties: {
        projectSlug: { type: 'string' },
        prompt: { type: 'string' },
        model: { type: 'string' },
        width: { type: 'number' },
        height: { type: 'number' },
        output_format: { type: 'string', enum: ['jpeg', 'png'] },
        seed: { type: 'number' },
        input_image: { type: 'string', description: 'Optional URL/base64/data URI for image editing. Prefer inputAssetId for project assets so Spore can resolve and store provenance.' },
        inputAssetId: { type: 'string' },
        sourceAssetId: { type: 'string' },
        inputPath: { type: 'string' },
        fileName: { type: 'string' },
        notes: { type: 'string' },
        slotId: { type: 'string' },
        slotTitle: { type: 'string' },
        aspectRatio: { type: 'string' },
        alt: { type: 'string' },
      },
      required: ['prompt'],
    },
    execute: async (input, ctx) => {
      const slug = projectSlugFromInput(input, ctx);
      if (!slug) return { error: 'projectSlug is required' };
      return generateDesignImage(api, slug, input, ctx);
    },
  });

  api.registerTool('trace_design_image', {
    namespaced: false,
    platforms: ['web'],
    mutating: true,
    available: designToolAvailable,
    description: 'Trace an existing project image asset to SVG with AutoTrace and store the SVG as a new Persona Design asset. Use only when the user explicitly asks to vectorize/trace a raster image. Do not trace uploaded logos, symbols, wordmarks, product images, or exact brand marks unless the user explicitly asks for a trace.',
    inputSchema: {
      type: 'object',
      properties: {
        projectSlug: { type: 'string' },
        assetId: { type: 'string' },
        path: { type: 'string' },
        fileName: { type: 'string' },
        name: { type: 'string' },
        outputName: { type: 'string' },
        colorCount: { type: 'number' },
        centerline: { type: 'boolean' },
        notes: { type: 'string' },
        slotId: { type: 'string' },
        slotTitle: { type: 'string' },
        aspectRatio: { type: 'string' },
        alt: { type: 'string' },
      },
    },
    execute: async (input, ctx) => {
      const slug = projectSlugFromInput(input, ctx);
      if (!slug) return { error: 'projectSlug is required' };
      return traceDesignImage(api, slug, input);
    },
  });

  api.registerTool('remove_design_background', {
    namespaced: false,
    platforms: ['web'],
    mutating: true,
    available: designToolAvailable,
    description: 'Remove the background from an existing raster project image and store the result as a reusable transparent PNG Persona Design asset. The default backend is local CPU rembg with commercial-safe U2-Net/U2-NetP models; BRIA/RMBG model names are rejected unless a separate licensed provider is added later. Use this to prepare foreground/product/person/support imagery for HTML/SVG/CSS artifacts, then render the returned /files URL inside the canvas.',
    inputSchema: {
      type: 'object',
      properties: {
        projectSlug: { type: 'string' },
        assetId: { type: 'string' },
        path: { type: 'string' },
        fileName: { type: 'string' },
        name: { type: 'string' },
        outputName: { type: 'string' },
        model: { type: 'string', enum: ['u2netp', 'u2net'], description: 'u2netp is faster/lighter for CPU; u2net is higher quality but downloads/runs a larger model.' },
        alphaMatting: { type: 'boolean', description: 'Enable rembg alpha matting for smoother edges when useful.' },
        postProcessMask: { type: 'boolean', description: 'Ask rembg to post-process the mask before compositing.' },
        onlyMask: { type: 'boolean', description: 'Return a grayscale mask PNG instead of a transparent foreground PNG.' },
        threads: { type: 'number' },
        timeoutMs: { type: 'number' },
        notes: { type: 'string' },
        slotId: { type: 'string' },
        slotTitle: { type: 'string' },
        aspectRatio: { type: 'string' },
        alt: { type: 'string' },
      },
    },
    execute: async (input, ctx) => {
      const slug = projectSlugFromInput(input, ctx);
      if (!slug) return { error: 'projectSlug is required' };
      return removeDesignBackground(api, slug, input);
    },
  });

  api.registerTool('render_design_image', {
    namespaced: false,
    platforms: ['web'],
    mutating: true,
    available: designToolAvailable,
    description: 'Render an existing Persona Design HTML/SVG/CSS/JS artifact version to a PNG for export, sharing, verification support, or static brief handoff. Do not use this as the primary creation path; create or revise the code artifact first.',
    inputSchema: {
      type: 'object',
      properties: {
        projectSlug: { type: 'string' },
        artifactId: { type: 'string' },
        versionId: { type: 'string' },
        width: { type: 'number' },
        height: { type: 'number' },
        deviceScaleFactor: { type: 'number' },
        fullPage: { type: 'boolean' },
        fileName: { type: 'string' },
      },
    },
    execute: async (input, ctx) => {
      const slug = projectSlugFromInput(input, ctx);
      if (!slug) return { error: 'projectSlug is required' };
      return renderDesignImage(api, slug, input);
    },
  });

  api.registerTool('verify_design_board', {
    namespaced: false,
    platforms: ['web'],
    mutating: true,
    available: designToolAvailable,
    description: 'Before final delivery, render the current GrapesJS-backed design board and run deterministic renderability checks. This does not call the image VLM. It checks browser page errors, blocking runtime errors, missing CSS, broken local asset paths, SVG reference issues, missing required source assets, artboard scaling, and preview-fit risks; non-fatal SVG/CSS parser console notices are warnings, not a reason to redesign. For revisions, it can compare previous and current artifact versions without making subjective design judgments. Boards with more than four artboards render full-page by default so all artboards are captured. If verified is true or needsRevision is false, do not call mutation tools for warnings. If needsRevision is true, use affectedArtboards/repairArtboards for one targeted structural/rendering fix on the same artifact with patch_design_board or draft_design_board; never restart unaffected artboards and never create a new artifact for a verification repair. Verify again only when that fix could affect renderability. Do not loop on subjective styling preferences; reruns are for technical checks only.',
    inputSchema: {
      type: 'object',
      properties: {
        projectSlug: { type: 'string' },
        artifactId: { type: 'string' },
        versionId: { type: 'string' },
        previousVersionId: { type: 'string' },
        request: { type: 'string', description: 'The current user request or revision ask to verify against.' },
        comparePrevious: { type: 'boolean', description: 'Whether to compare the previous version when one exists. Defaults to true.' },
        width: { type: 'number' },
        height: { type: 'number' },
        fullPage: { type: 'boolean', description: 'Defaults to full-page for boards with more than four artboards, otherwise false so the renderer checks the preview viewport.' },
        maxTokens: { type: 'number' },
      },
    },
    execute: async (input, ctx) => {
      const slug = projectSlugFromInput(input, ctx);
      if (!slug) return { error: 'projectSlug is required' };
      return verifyDesignArtifact(api, slug, input, ctx);
    },
  });

  api.registerTool('export_design_project', {
    namespaced: false,
    platforms: ['web'],
    available: designToolAvailable,
    description: 'Create a downloadable ZIP implementation handoff for the current Persona Design project. Use when the user asks for handoff, extract, export, package, implementation package, or to send the design to a coding agent. The ZIP includes README.md, manifest.json, copied assets, artifact preview HTML, raw HTML/CSS/JS, metadata, design cues, colors, decisions, and source mappings so a coding agent can reproduce the redesign.',
    inputSchema: {
      type: 'object',
      properties: {
        projectSlug: { type: 'string' },
        includeAllVersions: { type: 'boolean', description: 'When true, include every version of every artifact. Defaults to latest/accepted implementation versions only.' },
        acceptedOnly: { type: 'boolean', description: 'When true, only include accepted artifact versions.' },
        notes: { type: 'string', description: 'Optional handoff notes to include in README.md for the coding agent.' },
      },
    },
    execute: async (input, ctx) => {
      const slug = projectSlugFromInput(input, ctx);
      if (!slug) return { error: 'projectSlug is required' };
      return { handoff: exportProject(api, slug, input) };
    },
  });
}

function syncExistingDesignProjectsOnStartup(api) {
  for (const project of listProjects(api)) {
    try {
      const interrupted = interruptStaleLiveDrafts(api, project.slug, 'startup');
      if (interrupted) api.getLogger?.().info?.(`[spore-design] Marked ${interrupted} stale live draft artifact(s) interrupted for ${project.slug}`);
      syncProjectGraphNodes(api, project.slug);
    } catch (e) {
      api.getLogger?.().warn?.(`Skipped design graph sync for ${project.slug}: ${e.message}`);
    }
  }
}

function scheduleExistingDesignProjectSync(api) {
  const runOne = (project) => {
    try {
      const interrupted = interruptStaleLiveDrafts(api, project.slug, 'startup');
      if (interrupted) api.getLogger?.().info?.(`[spore-design] Marked ${interrupted} stale live draft artifact(s) interrupted for ${project.slug}`);
      syncProjectGraphNodes(api, project.slug);
    } catch (e) {
      api.getLogger?.().warn?.(`Skipped design graph sync for ${project.slug}: ${e.message}`);
    }
  };
  const start = () => {
    let projects = [];
    try {
      projects = listProjects(api);
    } catch (e) {
      api.getLogger?.().warn?.(`Skipped design startup graph sync: ${e.message}`);
      return;
    }
    let index = 0;
    const step = () => {
      const chunkStarted = Date.now();
      while (index < projects.length && Date.now() - chunkStarted < 250) {
        runOne(projects[index]);
        index += 1;
      }
      if (index < projects.length) {
        const timer = setTimeout(step, 50);
        timer.unref?.();
      }
    };
    step();
  };
  const timer = setTimeout(start, 10000);
  timer.unref?.();
}

async function register(api) {
  pruneGeneralDesignReferenceNodes(api);
  ensureDesignKb(api);
  scheduleExistingDesignProjectSync(api);

  api.registerApp({
    id: PLUGIN_ID,
    linkId: 'design',
    label: 'Design',
    mountPath: '/design',
    apiPrefix: '/api/design',
    sharedGraphRole: 'design_kb',
    projectGraphRole: DESIGN_PROJECT_ROLE,
    extensionPoints: ['design-tool', 'canvas-template', 'asset-processor', 'exporter', 'eval-pack'],
    icon: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" width="14" height="14"><path d="M3 11.5 11.5 3a2 2 0 0 1 1.5 1.5L4.5 13H3v-1.5z"/><path d="M9.8 4.7 11.3 6.2"/><path d="M2.5 3.5h3M4 2v3"/></svg>',
  });

  api.registerAppRoute('GET', '/design*', { public: true, handler: (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.end(appHtml(api));
  } });

  api.registerPathAlias('design', { notFoundCode: 'DESIGN_ROUTE_NOT_FOUND' });

  api.registerWebRoute('GET', '/projects', (_req, res) => {
    json(res, 200, { projects: listProjects(api), designKbSlug: ensureDesignKb(api) });
  });
  api.registerWebRoute('GET', '/readiness', (_req, res) => {
    json(res, 200, { readiness: designRuntimeReadiness(api) });
  });
  api.registerWebRoute('GET', '/toolkit*', (_req, res, parsed) => {
    serveToolkitAsset(res, parsed);
  });
  api.registerWebRoute('GET', '/grapesjs*', (_req, res, parsed) => {
    serveGrapesAsset(res, parsed);
  });
  api.registerWebRoute('POST', '/projects', async (req, res, parsed) => {
    try {
      const body = await readJsonBody(req);
      const bundle = createProject(api, body, parsed?.user || body.userName || 'designer');
      json(res, 200, { ok: true, ...bundle });
    } catch (e) {
      json(res, 400, { error: e.message });
    }
  });
  api.registerWebRoute('GET', '/projects*', (req, res, parsed) => handleProjectGet(api, req, res, parsed));
  api.registerWebRoute('POST', '/projects*', (req, res, parsed) => handleProjectPost(api, req, res, parsed));

  api.registerMiddleware('afterToolExec', async evt => recordDesignToolOutcome(api, evt));
  api.registerPromptSection('*', 'Persona Design', ({ opts }) => designPromptSection(api, opts));
  registerTools(api);
}

module.exports = register;
module.exports._internals = {
  batchWorkerTimeoutMs,
  DESIGN_KB_SLUG,
  DESIGN_PROJECT_ROLE,
  DESIGN_MODE,
  DESIGN_CHAT_TOOLS,
  DESIGN_INGESTION_RENDERER_VERSION,
  designReferenceBlueprints,
  pruneGeneralDesignReferenceNodes,
  pruneNonDesignReferenceNodes,
  ensureDesignKb,
  createProject,
  designPromptSection,
  renderDesignOperatingReferences,
  designMemoryEnvelope,
  saveArtifact,
  slotPreviewRuntimeCss,
  slotPreviewRuntimeJs,
  grapesBoardRuntimeCss,
  grapesBoardRuntimeJs,
  enhanceSlotCanvasHtml,
  buildArtifactPreview,
  artifactRenderabilityDiagnostics,
  artifactMotionDiagnostics,
  savedPageRequiredSurfaceSelectors,
  savedPageSurfaceVisibilityDiagnostics,
  inferToolkitLibrariesFromCode,
  requestRequiresExactSourceAsset,
  sourceAssetIsReferenceOnly,
  sourceAssetRequiresRenderedUrl,
  textLooksLikeLogoMotionExploration,
  textLooksLikeAbstractParallelExploration,
  inferDraftExecutionMode,
  shouldDetachDraftTarget,
  repairSlotIdsFromInput,
  inferRequiredSourceAssets,
  inferRequiredSourceAssetIds,
  slotRequiredSourceAssetDiagnostics,
  artifactRequiredSourceAssetDiagnostics,
  mediaPreviewToolWasUsed,
  stripMarkdownImagesForDesignChat,
  explicitDesignDeliverableIntent,
  designTurnNeedsDraftRetry,
  inspectDesignAsset,
  savedPageReferenceContextText,
  inspectDesignToolkit,
  importSavedPageToBoard,
  snapshotSavedPageForGrapes,
  extractDesignCodeSymbols,
  designCodeIndexableAsset,
  indexDesignCodeAssets,
  searchDesignSymbols,
  getDesignCodeSnippet,
  designCodeOverview,
  designCodeIndexContext,
  draftDesignBoard,
  patchDesignBoard,
  patchDesignObject,
  replaceSelectedObjectHtml,
  selectedObjectMutationIntent,
  objectEditNeedsAssetLookup,
  inlineSelectedSvgAsset,
  inspectDesignBoard,
  draftDesignSlots,
  requeueDesignSlot,
  liveDraftSlotCompletionCounts,
  escapeInvalidJsonStringBackslashes,
  inferEnumeratedStateSpecs,
  collectSlotPayloadCandidatesFromRaw,
  normalizeBatchSlotPayloadsDetailed,
  projectAssetReadiness,
  designRuntimeReadiness,
  verifyDesignArtifact,
  isBlockingRenderDiagnostic,
  looksLikeSummarizedDraftSlotsInput,
  designContinuityReference,
  draftContinuityContext,
  shouldReplaceLiveDraftSlots,
  rewriteFilesToLocalUrls,
  fileImageDataUri,
  visualPreviewHtml,
  needsVisualIngestionRefresh,
  generateDesignImage,
  traceDesignImage,
  recordLearning,
  syncProjectGraphNodes,
  recordDesignToolOutcome,
  resolveDesignAsset,
  requestDesignBrief,
  designChatForcedToolName,
  designTurnRetryToolName,
  savedPageImportDeliverableIntent,
  directSavedPageImportIntent,
  syncExistingDesignProjectsOnStartup,
  interruptStaleLiveDrafts,
  addMultipartAssets,
  parseMultipartBody,
  acceptArtifactVersion,
  exportProject,
};
