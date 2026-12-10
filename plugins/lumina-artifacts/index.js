// Chat widgets and artifacts for the web panel and Persona Desktop.
//
// Widgets need nothing on the server except the prompt section: the agent
// writes a ```widget block and the client draws it. Artifacts are stored here
// (lib/store.js), recorded in the graph (lib/graph.js), and served to the
// client as sandbox-ready pages (lib/render.js).

const path = require('path');
const { ArtifactStore, ArtifactError, KINDS } = require('./lib/store');
const { renderPage, CSP } = require('./lib/render');
const { recordArtifact } = require('./lib/graph');
const prompt = require('./lib/prompt');

let store = null;

function getStore(api) {
  if (store) return store;
  const cfg = api._appContext?.config || {};
  const dataDir = cfg.dataDir || process.env.PERSONA_DATA_DIR || process.env.SPORE_DATA_DIR || (cfg.graphDbPath ? path.dirname(cfg.graphDbPath) : path.join(process.cwd(), 'data'));
  store = new ArtifactStore(path.join(dataDir, 'artifacts', 'lumina'));
  return store;
}

/** What a client needs to list or open an artifact. No content. */
function summary(meta) {
  return {
    id: meta.id, title: meta.title, kind: meta.kind, kindLabel: KINDS[meta.kind].label, graph: meta.graph, node: meta.id,
    created: meta.created, updated: meta.updated,
    versions: meta.versions.map(v => ({ v: v.v, note: v.note, when: v.when })),
  };
}

/** Operators see everything; anyone else sees only what was made in their own conversations. */
function canRead(meta, viewer) {
  if (!meta || !viewer) return false;
  if (viewer.creator) return true;
  return !!viewer.user && meta.owner === viewer.user;
}

function viewerFromAuth(parsed) {
  const auth = parsed?.auth || {};
  const role = String(auth.role || auth.type || '');
  return { user: parsed?.user || auth.username || auth.user || null, creator: auth.creator === true || role === 'creator' || role === 'admin' };
}

// ── Reads, shared by the web routes and the device-token routes spore-code adds ──
function listFor(api, viewer) {
  return getStore(api).list().filter(meta => canRead(meta, viewer)).map(summary);
}
function metaFor(api, viewer, id) {
  const meta = getStore(api).get(id);
  return canRead(meta, viewer) ? summary(meta) : null;
}
function contentFor(api, viewer, id, v) {
  const found = getStore(api).read(id, v);
  if (!found || !canRead(found.meta, viewer)) return null;
  return { meta: summary(found.meta), version: found.version.v, content: found.content, page: renderPage(found.meta.kind, found.content, found.meta.title) };
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

/** One handler per read, usable behind either kind of login. `viewerOf(req, parsed)` returns a viewer or null. */
function readHandlers(api, viewerOf) {
  const guard = fn => async (req, res, parsed) => {
    const viewer = viewerOf(req, parsed);
    if (!viewer) return sendJson(res, 401, { error: 'Authentication required' });
    try { await fn(req, res, parsed, viewer); } catch (e) { sendJson(res, e instanceof ArtifactError ? e.status : 500, { error: e.message }); }
  };
  const one = (res, parsed, viewer) => {
    const found = contentFor(api, viewer, parsed.query.get('id'), parsed.query.get('v'));
    // The same answer for "does not exist" and "not yours", so ids cannot be probed.
    if (!found) { sendJson(res, 404, { error: 'Artifact not found' }); return null; }
    return found;
  };
  return {
    list: guard((req, res, parsed, viewer) => sendJson(res, 200, { artifacts: listFor(api, viewer) })),
    meta: guard((req, res, parsed, viewer) => {
      const meta = metaFor(api, viewer, parsed.query.get('id'));
      return meta ? sendJson(res, 200, meta) : sendJson(res, 404, { error: 'Artifact not found' });
    }),
    // Source text, for the Code tab and the copy button. Never served as something a browser would run.
    raw: guard((req, res, parsed, viewer) => {
      const found = one(res, parsed, viewer);
      if (!found) return;
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' });
      res.end(found.content);
    }),
    // Both the source and the sandbox-ready page in one answer, for clients that fill the frame themselves.
    content: guard((req, res, parsed, viewer) => {
      const found = one(res, parsed, viewer);
      if (found) sendJson(res, 200, found);
    }),
    // The page itself. The `sandbox` directive keeps it in an opaque origin even when opened in its own tab,
    // so it cannot read this site's cookies or call its API.
    render: guard((req, res, parsed, viewer) => {
      const found = one(res, parsed, viewer);
      if (!found) return;
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy': `sandbox allow-scripts; ${CSP}`,
      });
      res.end(found.page);
    }),
  };
}

function ownerFromCtx(ctx) {
  return String(ctx?.userId || ctx?.userName || '').trim();
}

function register(api) {
  const log = api.getLogger();
  const shownOn = { platforms: ['web', 'cli'], available: ctx => prompt.canDraw(ctx) };
  const marker = (id, v) => `[[artifact:${id}@${v}]]`;
  const done = (api_, meta, relatedTo) => {
    let graph = null;
    try { graph = recordArtifact(api_, meta, { relatedTo }); } catch (e) { log.warn(`graph record failed for ${meta.id}: ${e.message}`); }
    const v = meta.versions[meta.versions.length - 1].v;
    return {
      ok: true, id: meta.id, version: v, title: meta.title, kind: meta.kind, marker: marker(meta.id, v),
      inMemory: graph?.ok ? `node ${meta.id} in the ${graph.graph} graph` : 'not recorded in the graph',
      next: `Put ${marker(meta.id, v)} on its own line in your reply so the user gets a card that opens it. Do not paste the content into the chat.`,
    };
  };
  const guard = fn => async (input, ctx) => {
    try { return await fn(input || {}, ctx || {}); } catch (e) {
      if (!(e instanceof ArtifactError)) log.warn(`artifact tool failed: ${e.message}`);
      return { ok: false, error: e.message };
    }
  };
  const viewerFromCtx = ctx => ({ user: ownerFromCtx(ctx), creator: ctx?.userRole === 'creator' || ctx?.userRole === 'admin' });

  api.registerTool('artifact_create', {
    namespaced: false, ...shownOn, mutating: true,
    description: 'Create an artifact: standalone work the user can open in a panel next to the chat, keep, and ask you to change later. Kinds: "app" (one self-contained HTML file, inline CSS/JS, no network), "doc" (markdown), "svg" (one <svg> element). Use a chat widget instead for a small chart or table that just answers the question. Returns a marker to put in your reply.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Short name shown on the card and in the gallery, e.g. "Garage Office light panel".' },
        kind: { type: 'string', enum: ['app', 'doc', 'svg'] },
        content: { type: 'string', description: 'The complete file: HTML for app, markdown for doc, SVG markup for svg.' },
        note: { type: 'string', description: 'One line on what this version is, e.g. "Three toggles, one per light".' },
        relatedTo: { type: 'array', items: { type: 'string' }, description: 'Ids of graph nodes this artifact is about.' },
      },
      required: ['title', 'kind', 'content'],
    },
    execute: guard((input, ctx) => {
      const learner = api._appContext?.learner;
      const meta = getStore(api).create({
        title: input.title, kind: input.kind, content: input.content, note: input.note,
        owner: ownerFromCtx(ctx), graph: learner?._graphSlug || 'default', session: ctx.sessionKey || '',
      });
      return done(api, meta, input.relatedTo);
    }),
  });

  api.registerTool('artifact_update', {
    namespaced: false, ...shownOn, mutating: true,
    description: 'Add a new version to an existing artifact. Send the complete new content, not a diff; earlier versions stay available in the version switcher. Read the current version with artifact_get first unless you wrote it in this conversation.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'The artifact id, e.g. "art-garage-office-light-panel".' },
        content: { type: 'string', description: 'The complete new file.' },
        note: { type: 'string', description: 'One line on what changed, e.g. "Adds brightness sliders".' },
      },
      required: ['id', 'content', 'note'],
    },
    execute: guard((input, ctx) => {
      const current = getStore(api).get(input.id);
      if (!canRead(current, viewerFromCtx(ctx))) throw new ArtifactError(`No artifact with id ${String(input.id).slice(0, 80)}`, 404);
      return done(api, getStore(api).update({ id: input.id, content: input.content, note: input.note }));
    }),
  });

  api.registerTool('artifact_get', {
    namespaced: false, ...shownOn,
    description: 'Read an artifact: its title, kind, version history and the content of one version (the latest unless you ask for another).',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, version: { type: 'number', description: 'Version number. Defaults to the latest.' } },
      required: ['id'],
    },
    execute: guard((input, ctx) => {
      const found = getStore(api).read(input.id, input.version);
      if (!found || !canRead(found.meta, viewerFromCtx(ctx))) throw new ArtifactError(`No artifact with id ${String(input.id).slice(0, 80)}`, 404);
      return { ok: true, ...summary(found.meta), version: found.version.v, content: found.content };
    }),
  });

  api.registerTool('artifact_list', {
    namespaced: false, ...shownOn,
    description: 'List the artifacts you have made for this user: id, title, kind and versions.',
    inputSchema: { type: 'object', properties: {} },
    execute: guard((input, ctx) => ({ ok: true, artifacts: listFor(api, viewerFromCtx(ctx)) })),
  });

  // Signed-in web users. spore-code registers the same reads behind device tokens for Spore Desktop.
  const web = readHandlers(api, (req, parsed) => viewerFromAuth(parsed));
  api.registerWebRoute('GET', '/list', web.list);
  api.registerWebRoute('GET', '/meta', web.meta);
  api.registerWebRoute('GET', '/raw', web.raw);
  api.registerWebRoute('GET', '/content', web.content);
  api.registerWebRoute('GET', '/render', web.render);

  api.registerPromptSection('*', 'Showing rich output: widgets and artifacts', ({ opts }) => prompt.section(opts));
}

module.exports = register;
Object.assign(module.exports, { readHandlers, listFor, metaFor, contentFor, canRead, summary, getStore, _resetStore: () => { store = null; } });
