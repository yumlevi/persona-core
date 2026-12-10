// Artifact storage: one folder per artifact with a meta.json and one immutable
// file per version. Content never goes into the graph; the graph node only
// records that the artifact exists (see graph.js).

const fs = require('fs');
const path = require('path');

const KINDS = { app: { ext: 'html', label: 'HTML app' }, doc: { ext: 'md', label: 'Document' }, svg: { ext: 'svg', label: 'Diagram' } };
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_VERSIONS = 200;
const ID_RE = /^art-[a-z0-9][a-z0-9-]{0,62}$/;
const GRAPH_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

class ArtifactError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

function slugify(title) {
  return String(title || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'untitled';
}

class ArtifactStore {
  constructor(root) { this.root = root; }

  _graphDir(graph) {
    if (!GRAPH_RE.test(String(graph || ''))) throw new ArtifactError('Invalid graph name');
    return path.join(this.root, String(graph));
  }

  /** Every artifact folder, as { graph, id, dir }. */
  _folders() {
    const out = [];
    let graphs = [];
    try { graphs = fs.readdirSync(this.root, { withFileTypes: true }); } catch { return out; }
    for (const g of graphs) {
      if (!g.isDirectory() || !GRAPH_RE.test(g.name)) continue;
      let ids = [];
      try { ids = fs.readdirSync(path.join(this.root, g.name), { withFileTypes: true }); } catch { continue; }
      for (const a of ids) if (a.isDirectory() && ID_RE.test(a.name)) out.push({ graph: g.name, id: a.name, dir: path.join(this.root, g.name, a.name) });
    }
    return out;
  }

  _readMeta(dir) {
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
      return meta && typeof meta === 'object' && ID_RE.test(meta.id) && KINDS[meta.kind] && Array.isArray(meta.versions) ? meta : null;
    } catch { return null; }
  }

  _writeMeta(dir, meta) {
    const tmp = path.join(dir, `meta.json.${process.pid}.tmp`);
    fs.writeFileSync(tmp, JSON.stringify(meta, null, 2));
    fs.renameSync(tmp, path.join(dir, 'meta.json'));
  }

  _find(id) {
    if (!ID_RE.test(String(id || ''))) return null;
    for (const f of this._folders()) {
      if (f.id !== id) continue;
      const meta = this._readMeta(f.dir);
      if (meta) return { dir: f.dir, meta };
    }
    return null;
  }

  _checkContent(content) {
    if (typeof content !== 'string' || !content.trim()) throw new ArtifactError('content is required');
    if (Buffer.byteLength(content, 'utf8') > MAX_BYTES) throw new ArtifactError(`content is larger than ${MAX_BYTES / 1024 / 1024} MB`);
    return content;
  }

  create({ title, kind, content, note, owner, graph, session }) {
    const cleanTitle = String(title || '').trim().slice(0, 120);
    if (!cleanTitle) throw new ArtifactError('title is required');
    if (!KINDS[kind]) throw new ArtifactError('kind must be one of: app, doc, svg');
    this._checkContent(content);
    const graphDir = this._graphDir(graph || 'default');
    const base = `art-${slugify(cleanTitle)}`;
    let id = base;
    for (let n = 2; this._find(id); n++) {
      if (n > 500) throw new ArtifactError('could not find a free id for this title');
      id = `${base.slice(0, 58)}-${n}`;
    }
    const dir = path.join(graphDir, id);
    fs.mkdirSync(dir, { recursive: true });
    const when = new Date().toISOString();
    const meta = {
      id, title: cleanTitle, kind, graph: graph || 'default', owner: String(owner || ''), session: String(session || ''), created: when, updated: when,
      versions: [{ v: 1, note: String(note || 'First version').trim().slice(0, 200), when, bytes: Buffer.byteLength(content, 'utf8') }],
    };
    fs.writeFileSync(path.join(dir, `v1.${KINDS[kind].ext}`), content);
    this._writeMeta(dir, meta);
    return meta;
  }

  update({ id, content, note }) {
    const found = this._find(id);
    if (!found) throw new ArtifactError(`No artifact with id ${String(id).slice(0, 80)}`, 404);
    this._checkContent(content);
    const { dir, meta } = found;
    if (meta.versions.length >= MAX_VERSIONS) throw new ArtifactError(`This artifact already has ${MAX_VERSIONS} versions`);
    const v = meta.versions[meta.versions.length - 1].v + 1;
    const when = new Date().toISOString();
    // Versions are immutable: 'wx' refuses to overwrite an existing file.
    fs.writeFileSync(path.join(dir, `v${v}.${KINDS[meta.kind].ext}`), content, { flag: 'wx' });
    meta.versions.push({ v, note: String(note || `Version ${v}`).trim().slice(0, 200), when, bytes: Buffer.byteLength(content, 'utf8') });
    meta.updated = when;
    this._writeMeta(dir, meta);
    return meta;
  }

  get(id) { return this._find(id)?.meta || null; }

  /** The text of one version (the latest when `v` is not given). */
  read(id, v) {
    const found = this._find(id);
    if (!found) return null;
    const { dir, meta } = found;
    const want = v == null || v === '' ? meta.versions[meta.versions.length - 1].v : Number(v);
    const version = meta.versions.find(x => x.v === want);
    if (!version) return null;
    try {
      return { meta, version, content: fs.readFileSync(path.join(dir, `v${version.v}.${KINDS[meta.kind].ext}`), 'utf8') };
    } catch { return null; }
  }

  list() {
    return this._folders().map(f => this._readMeta(f.dir)).filter(Boolean).sort((a, b) => String(b.updated).localeCompare(String(a.updated)));
  }
}

module.exports = { ArtifactStore, ArtifactError, KINDS, MAX_BYTES, ID_RE };
