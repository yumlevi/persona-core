'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { ArtifactStore, ArtifactError } = require('../../plugins/lumina-artifacts/lib/store');
const { renderPage, markdown, CSP } = require('../../plugins/lumina-artifacts/lib/render');
const prompt = require('../../plugins/lumina-artifacts/lib/prompt');
const plugin = require('../../plugins/lumina-artifacts');

function tmpStore() {
  return new ArtifactStore(fs.mkdtempSync(path.join(os.tmpdir(), 'artifacts-')));
}

test('create then update keeps every version and never overwrites one', () => {
  const store = tmpStore();
  const a = store.create({ title: 'Garage Office light panel', kind: 'app', content: '<p>v1</p>', note: 'Three toggles', owner: 'devuser', graph: 'default' });
  assert.equal(a.id, 'art-garage-office-light-panel');
  const b = store.update({ id: a.id, content: '<p>v2</p>', note: 'Sliders' });
  assert.deepEqual(b.versions.map(v => v.v), [1, 2]);
  assert.equal(store.read(a.id, 1).content, '<p>v1</p>');
  assert.equal(store.read(a.id).content, '<p>v2</p>');
  assert.equal(store.read(a.id, 9), null);
  // Same title again gets its own id instead of replacing the first.
  assert.equal(store.create({ title: 'Garage Office light panel', kind: 'doc', content: '# x', owner: 'devuser', graph: 'default' }).id, 'art-garage-office-light-panel-2');
  assert.equal(store.list().length, 2);
});

test('bad input is refused', () => {
  const store = tmpStore();
  assert.throws(() => store.create({ title: '', kind: 'app', content: 'x' }), ArtifactError);
  assert.throws(() => store.create({ title: 'x', kind: 'exe', content: 'x' }), ArtifactError);
  assert.throws(() => store.create({ title: 'x', kind: 'app', content: '   ' }), ArtifactError);
  assert.throws(() => store.create({ title: 'x', kind: 'app', content: 'a'.repeat(2 * 1024 * 1024 + 1) }), ArtifactError);
  assert.throws(() => store.create({ title: 'x', kind: 'app', content: 'x', graph: '../etc' }), ArtifactError);
  assert.throws(() => store.update({ id: 'art-nope', content: 'x', note: 'n' }), ArtifactError);
  assert.equal(store.get('../../etc/passwd'), null);
  assert.equal(store.read('art-../x'), null);
});

test('every rendered page carries the no-network policy before any artifact content', () => {
  for (const [kind, content] of [['app', '<!DOCTYPE html><html><script>fetch("/api/x")</script></html>'], ['app', '<script>1</script>'], ['doc', '# Title'], ['svg', '<svg viewBox="0 0 1 1"><script>1</script></svg>']]) {
    const page = renderPage(kind, content, 'T');
    const policy = page.indexOf('Content-Security-Policy');
    assert.ok(policy > 0, `${kind} page has no policy`);
    const firstScript = page.indexOf('<script');
    assert.ok(firstScript === -1 || policy < firstScript, `${kind}: content comes before the policy`);
  }
  assert.match(CSP, /connect-src 'none'/);
  assert.match(CSP, /default-src 'none'/);
});

test('documents are rendered from escaped text only', () => {
  const html = markdown('# Plan <img src=x onerror=alert(1)>\n\n- **one** `code`\n- two\n\n| a | b |\n|---|---|\n| 1 | <script>x</script> |\n\n```\n<b>raw</b>\n```\n\n1. first\n2. second');
  assert.ok(!/<img|<script|<b>/.test(html));
  assert.match(html, /<h1>Plan &lt;img/);
  assert.match(html, /<li><strong>one<\/strong> <code>code<\/code><\/li>/);
  assert.match(html, /<table><thead>/);
  assert.match(html, /<ol><li>first<\/li><li>second<\/li><\/ol>/);
});

test('only clients that can draw are told about widgets and artifacts', () => {
  assert.ok(prompt.section({ platform: 'web' }).includes('```widget'));
  assert.ok(prompt.section({ platform: 'cli', projectContext: { display: { widgets: true } } }));
  assert.equal(prompt.section({ platform: 'cli', projectContext: {} }), null);
  assert.equal(prompt.section({ platform: 'telegram' }), null);
  assert.equal(prompt.section(null), null);
});

function fakeApi(dataDir) {
  const tools = new Map(), routes = new Map();
  const api = {
    _appContext: { config: { dataDir }, learner: null },
    getLogger: () => ({ warn() {}, info() {}, debug() {}, error() {} }),
    registerTool: (name, def) => tools.set(name, def),
    registerWebRoute: (method, route, handler) => routes.set(route, handler),
    registerPromptSection: () => {},
  };
  return { api, tools, routes };
}
function call(handler, query, parsed) {
  return new Promise((resolve) => {
    const res = { headers: {}, writeHead(status, headers) { this.status = status; this.headers = headers || {}; }, end(body) { resolve({ status: this.status, headers: this.headers, body: String(body ?? '') }); } };
    handler({ headers: {} }, res, { query: new URLSearchParams(query), ...parsed });
  });
}

test('tools create and update; routes serve them only to their owner or an operator', async () => {
  plugin._resetStore();
  const { api, tools, routes } = fakeApi(fs.mkdtempSync(path.join(os.tmpdir(), 'artifacts-plugin-')));
  plugin(api);
  const ctx = { platform: 'web', userId: 'devuser', userRole: 'creator', sessionKey: 's1' };
  const made = await tools.get('artifact_create').execute({ title: 'House map', kind: 'app', content: '<h1>map</h1>', note: 'first' }, ctx);
  assert.equal(made.ok, true);
  assert.equal(made.marker, '[[artifact:art-house-map@1]]');
  const next = await tools.get('artifact_update').execute({ id: made.id, content: '<h1>map 2</h1>', note: 'filter' }, ctx);
  assert.equal(next.version, 2);
  assert.equal((await tools.get('artifact_get').execute({ id: made.id, version: 1 }, ctx)).content, '<h1>map</h1>');
  assert.equal((await tools.get('artifact_create').execute({ title: 'x', kind: 'nope', content: 'x' }, ctx)).ok, false);

  const owner = { user: 'devuser', auth: { role: 'creator', creator: true } };
  const other = { user: 'guest', auth: { role: 'webapp', creator: false } };
  const operator = { user: 'admin2', auth: { role: 'admin' } };
  assert.equal(JSON.parse((await call(routes.get('/list'), '', owner)).body).artifacts.length, 1);
  assert.equal(JSON.parse((await call(routes.get('/list'), '', operator)).body).artifacts.length, 1);
  assert.equal(JSON.parse((await call(routes.get('/list'), '', other)).body).artifacts.length, 0);
  assert.equal((await call(routes.get('/content'), `id=${made.id}`, other)).status, 404);
  assert.equal((await call(routes.get('/raw'), `id=${made.id}&v=1`, other)).status, 404);
  assert.equal((await call(routes.get('/render'), `id=${made.id}`, other)).status, 404);
  // Another user's agent cannot change it either.
  assert.equal((await tools.get('artifact_update').execute({ id: made.id, content: 'x', note: 'n' }, { platform: 'web', userId: 'guest', userRole: 'webapp' })).ok, false);

  const page = await call(routes.get('/render'), `id=${made.id}&v=2`, owner);
  assert.equal(page.status, 200);
  assert.match(page.headers['Content-Security-Policy'], /^sandbox allow-scripts; default-src 'none'/);
  assert.ok(!/allow-same-origin/.test(page.headers['Content-Security-Policy']));
  assert.ok(page.body.includes('<h1>map 2</h1>'));
  const raw = await call(routes.get('/raw'), `id=${made.id}&v=1`, owner);
  assert.match(raw.headers['Content-Type'], /^text\/plain/);
  assert.equal(raw.headers['X-Content-Type-Options'], 'nosniff');
  const content = JSON.parse((await call(routes.get('/content'), `id=${made.id}`, owner)).body);
  assert.equal(content.version, 2);
  assert.ok(content.page.includes('Content-Security-Policy'));
  plugin._resetStore();
});

test('tools are offered only where the client can draw the result', () => {
  plugin._resetStore();
  const { api, tools } = fakeApi(fs.mkdtempSync(path.join(os.tmpdir(), 'artifacts-plugin-')));
  plugin(api);
  const def = tools.get('artifact_create');
  assert.deepEqual(def.platforms, ['web', 'cli']);
  assert.equal(def.available({ platform: 'web' }), true);
  assert.equal(def.available({ platform: 'cli', projectContext: { cwd: 'C:/x' } }), false);
  assert.equal(def.available({ platform: 'cli', projectContext: { display: { widgets: true } } }), true);
  plugin._resetStore();
});
