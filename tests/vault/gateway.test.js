'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const base = require('node:fs').existsSync(`${__dirname}/../../src/gateways/web.js`) ? '../../src' : '../..';
const { WebGateway } = require(`${base}/gateways/web`);
const fs = require('node:fs');
const http = require('node:http');
const { once } = require('node:events');
const { Readable } = require('node:stream');
function startGateway(t) {
 const dataDir = fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'gateway-vault-'));
 t.after(() => fs.rmSync(dataDir, {recursive: true, force: true}));
 const gateway = new WebGateway({ config: { dataDir, workspacePath:dataDir + '/workspace', webPort: 3219, agentId:'test' }, log: { warn(){}, error(){}, info(){}, debug(){} }, graph: null, skills:null });
 t.mock.method(http.Server.prototype, 'listen', function() { return this; });
 gateway._setupWebSocket = () => {};
 gateway._currentWebPort = () => 3219;
 const result = gateway._start(dataDir + '/web');
 assert.equal(result?.error, undefined);
 for (const type of ['creator', 'admin', 'webapp']) gateway._webSessions.set(type, { type, user: type, created: Date.now() });
 return gateway;
}

const { createApiProxyHandler } = require(`${base}/gateways/web/api-proxy`);
const { createCredentialHandlers } = require(`${base}/gateways/web/credentials`);
const url = '/api/settings/credentials';
const browser = { host: 'local.test', origin: 'https://local.test', 'sec-fetch-site': 'same-origin',
  'content-type': 'application/json', cookie: 'spore_session=creator' };
const fixture = { name: 'TEST_VAULT_DEMO', value: 'demo-\x24&-token', origin: 'https://example.test:9443' };
const route = { name: 'demo', route: { target: fixture.origin, headers: { Authorization: `Bearer $VAULT:${fixture.name}` } }, remainder: '/run' };

function request(method, data, headers = {}) {
  const chunks = data === undefined ? [] : [typeof data === 'string' ? data : JSON.stringify(data)];
  return Object.assign(Readable.from(chunks), { method, url, headers: { ...browser, ...headers }, socket: { encrypted: true, remoteAddress: '127.0.0.1' } });
}
function response() {
  return {
    writeHead(status, headers) { this.status = status; this.headers = headers; this.headersSent = true; },
    end(body) { this.text = String(body); },
  };
}
async function api(gateway, method, data, headers, status = 200) {
  const res = response();
  await gateway.server.listeners('request')[0](request(method, data, headers), res);
  assert.equal(res.status, status, res.text);
  assert.equal(res.headers['Cache-Control'], 'no-store');
  assert.ok(!res.text.includes(fixture.value));
  return JSON.parse(res.text);
}

test('HTTPS reverse proxy: storage-only save over HTTP, metadata, access checks and removal', async t => {
  // Use the real Node HTTP parser on a private Unix socket. No TCP port or live gateway.
  const g = startGateway(t);
  const socketPath = g.config.dataDir + '/gateway.sock';
  http.Server.prototype.listen.mock.restore();
  g.server.listen(socketPath);
  await once(g.server, 'listening');
  t.after(() => new Promise(resolve => g.server.close(resolve)));

  const { openVault } = require(`${base}/vault`);
  const storageOnly = { ...fixture, origin: '' };
  async function send(method, data, overrides = {}, expected = 200) {
    const headers = { ...browser, 'x-forwarded-proto': 'https', referer: browser.origin + '/settings', ...overrides };
    if (method === 'GET') {
      delete headers.origin;
      delete headers['content-type'];
    }
    const body = data === undefined ? '' : JSON.stringify(data);
    if (body) headers['content-length'] = Buffer.byteLength(body);
    const req = http.request({ socketPath, path: url, method, headers, agent: false });
    const response = once(req, 'response');
    req.end(body);
    const [res] = await response;
    let text = '';
    for await (const chunk of res) text += chunk;
    assert.equal(res.statusCode, expected);
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.ok(!text.includes(fixture.value));
    return JSON.parse(text);
  }

  assert.deepEqual((await send('GET')).entries, []);
  await send('PUT', storageOnly, { cookie: '' }, 401);
  await send('PUT', storageOnly, { cookie: 'spore_webapp=webapp' }, 403);
  await send('PUT', storageOnly, { origin: 'https://other.test' }, 403);
  await send('PUT', storageOnly, { host: '127.0.0.1:3219', 'x-forwarded-host': browser.host }, 403);
  assert.deepEqual((await send('GET')).entries, []);
  assert.deepEqual(await send('PUT', storageOnly), { ok: true });
  const list = await send('GET', undefined, { cookie: 'spore_webapp=admin' });
  const store = openVault(g.config);
  const entries = store.list();
  const expectedEntries = entries.map(e => ({
    name: e.name,
    origin: e.origin,
    authHeader: e.authHeader ?? 'authorization',
    authPrefix: e.authPrefix ?? 'Bearer',
    updatedAt: e.updatedAt,
  }));
  assert.deepEqual(expectedEntries, [{
    name: fixture.name,
    origin: '',
    authHeader: 'authorization',
    authPrefix: 'Bearer',
    updatedAt: entries[0].updatedAt,
  }]);
  assert.deepEqual(list, { ok: true, standalone: true, entries: expectedEntries });
  assert.equal(store.get(fixture.name, fixture.origin), fixture.value);
  assert.equal(store.get(fixture.name, 'http://example.test'), null);
  assert.deepEqual(await send('DELETE', { name: fixture.name }), { ok: true });
  assert.deepEqual(openVault(g.config).list(), []);
});

test('real gateway with mock listener: create, list metadata only, replace and remove', async t => {
  const g = startGateway(t);
  assert.deepEqual(await api(g, 'PUT', fixture), { ok: true });
  const list = await api(g, 'GET', undefined, { cookie: 'spore_session=admin', origin: undefined });
  assert.equal(list.entries.length, 1);
  assert.deepEqual(list, {
    ok: true,
    standalone: true,
    entries: [{
      name: fixture.name,
      origin: fixture.origin,
      authHeader: 'authorization',
      authPrefix: 'Bearer',
      updatedAt: list.entries[0].updatedAt,
    }],
  });
  assert.ok(list.entries[0].updatedAt);
  await api(g, 'PUT', { ...fixture, value: 'replacement' });
  assert.equal((await api(g, 'GET')).entries.length, 1);
  assert.deepEqual(await api(g, 'DELETE', { name: fixture.name }), { ok: true });
  assert.deepEqual((await api(g, 'GET')).entries, []);
});

test('real gateway: browser session, role, same-origin, input and size checks', async t => {
  const g = startGateway(t);
  for (const method of ['PUT', 'PATCH', 'GET', 'DELETE']) {
    await api(g, method, fixture, { cookie: '' }, 401);
    await api(g, method, fixture, { cookie: 'spore_session=webapp' }, 403);
    await api(g, method, fixture, { origin: 'https://other.test' }, 403);
    await api(g, method, fixture, { origin: 'http://local.test' }, 403);
    await api(g, method, fixture, { 'sec-fetch-site': 'same-site' }, 403);
  }
  await api(g, 'PUT', fixture, { origin: undefined }, 403);
  await api(g, 'PATCH', { name: fixture.name, origin: fixture.origin }, { origin: undefined }, 403);
  await api(g, 'POST', fixture, {}, 405);
  await api(g, 'PUT', fixture, { 'content-type': 'text/plain' }, 415);
  await api(g, 'PATCH', { name: fixture.name, origin: fixture.origin }, { 'content-type': 'text/plain' }, 415);
  await api(g, 'PUT', { ...fixture, origin: 'http://example.test' }, {}, 400);
  await api(g, 'PUT', { ...fixture, authHeader: 123 }, {}, 400);
  await api(g, 'PUT', { ...fixture, authPrefix: 123 }, {}, 400);
  await api(g, 'PUT', fixture.value + '{', {}, 400);
  await api(g, 'PUT', 'x'.repeat(33000), {}, 413);
  await api(g, 'PATCH', 'x'.repeat(33000), {}, 413);
  assert.deepEqual((await api(g, 'GET')).entries, []);
});

test('managed mode reports no local entries; service/basic principals denied', async () => {
  for (const auth of [{sessionId:'demo'}, {viaBasic:true}, {viaServiceKey:true}]) {
    const handler = createCredentialHandlers({managerUrl:'https://manager.test'}, () => ({ role:'creator', ...auth }));
    const res = response();
    await handler.handle(request('GET'), res);
    if (auth.sessionId) assert.deepEqual(JSON.parse(res.text), {ok:true, standalone:false, entries:[]});
    else assert.equal(res.status, 403);
    await handler.handle(request('PUT', fixture), res);
    assert.equal(res.status, 403);
    await handler.handle(request('PATCH', { name: fixture.name, origin: fixture.origin }), res);
    assert.equal(res.status, 403);
  }
});

test('credentials handler: PUT custom authHeader/authPrefix, PATCH metadata-only, GET readback and errors', async () => {
  const rows = new Map();
  function normalizeHeader(h) {
    if (h === undefined) return 'authorization';
    const lower = h.trim().toLowerCase();
    if (!lower || !/^[a-z0-9-]+$/.test(lower) || ['host', 'cookie', 'content-length', 'transfer-encoding'].includes(lower)) {
      throw new TypeError('Invalid authHeader');
    }
    return lower;
  }
  function normalizePrefix(p, header) {
    if (p === undefined) return header === 'authorization' ? 'Bearer' : '';
    if (!/^[A-Za-z0-9._-]{0,32}$/.test(p)) throw new TypeError('Invalid authPrefix');
    return p;
  }
  function normalizeOrigin(origin) {
    if (origin === undefined || origin === '') return '';
    if (!/^https:\/\/[^/@?#\\\s]+$/i.test(origin)) throw new TypeError('Invalid origin');
    return new URL(origin).origin;
  }
  const mockVault = {
    standalone: () => true,
    openVault: () => ({
      list() {
        return [...rows.values()].map(({ name, origin, authHeader, authPrefix, updatedAt }) => ({
          name, origin, authHeader, authPrefix, updatedAt,
        }));
      },
      put(name, value, origin, opts = {}) {
        const canonicalOrigin = normalizeOrigin(origin);
        const authHeader = normalizeHeader(opts.authHeader);
        const authPrefix = normalizePrefix(opts.authPrefix, authHeader);
        const entry = { name, origin: canonicalOrigin, authHeader, authPrefix, updatedAt: Date.now(), value };
        rows.set(name, entry);
        return { name, origin: canonicalOrigin, authHeader, authPrefix, updatedAt: entry.updatedAt };
      },
      updateMeta(name, meta = {}) {
        const existing = rows.get(name);
        if (!existing) return null;
        const origin = meta.origin !== undefined ? normalizeOrigin(meta.origin) : existing.origin;
        const authHeader = meta.authHeader !== undefined ? normalizeHeader(meta.authHeader) : existing.authHeader;
        const authPrefix = meta.authPrefix !== undefined
          ? normalizePrefix(meta.authPrefix, authHeader)
          : (meta.authHeader !== undefined ? normalizePrefix(undefined, authHeader) : existing.authPrefix);
        const updated = { ...existing, origin, authHeader, authPrefix, updatedAt: Date.now() };
        rows.set(name, updated);
        return { name: updated.name, origin, authHeader, authPrefix, updatedAt: updated.updatedAt };
      },
      remove(name) { return rows.delete(name); },
      get(name, origin) {
        const row = rows.get(name);
        return row && row.origin === origin ? row.value : null;
      },
      getRecord(name, origin) {
        const row = rows.get(name);
        if (!row || row.origin !== origin) return null;
        const { authHeader, authPrefix, value } = row;
        return { name, origin: row.origin, authHeader, authPrefix, value };
      },
    }),
  };

  let authCtx = { sessionId: 'creator', role: 'creator' };
  const handlers = createCredentialHandlers({}, () => authCtx, mockVault);
  async function call(method, data, headers = {}, expected = 200) {
    const res = response();
    await handlers.handle(request(method, data, headers), res);
    assert.equal(res.status, expected, res.text);
    assert.equal(res.headers['Cache-Control'], 'no-store');
    assert.ok(!res.text.includes(fixture.value));
    return JSON.parse(res.text);
  }

  // PUT with custom authHeader and authPrefix
  assert.deepEqual(await call('PUT', {
    ...fixture,
    authHeader: 'X-Api-Key',
    authPrefix: '',
  }), { ok: true });

  // GET returns metadata with authHeader & authPrefix, never value
  const initial = await call('GET', undefined, { origin: undefined });
  assert.equal(initial.ok, true);
  assert.equal(initial.standalone, true);
  assert.equal(initial.entries.length, 1);
  assert.deepEqual(initial.entries[0], {
    name: fixture.name,
    origin: fixture.origin,
    authHeader: 'x-api-key',
    authPrefix: '',
    updatedAt: initial.entries[0].updatedAt,
  });
  assert.equal('value' in initial.entries[0], false);

  // getRecord returns full record including secret
  assert.deepEqual(handlers.getRecord(fixture.name, fixture.origin), {
    name: fixture.name,
    origin: fixture.origin,
    authHeader: 'x-api-key',
    authPrefix: '',
    value: fixture.value,
  });

  // PATCH updates origin, authHeader, authPrefix without touching stored secret
  const newOrigin = 'https://api.updated.test';
  assert.deepEqual(await call('PATCH', {
    name: fixture.name,
    origin: newOrigin,
    authHeader: 'authorization',
    authPrefix: 'Token',
  }), { ok: true });

  const afterPatch = await call('GET', undefined, { origin: undefined });
  assert.deepEqual(afterPatch.entries[0], {
    name: fixture.name,
    origin: newOrigin,
    authHeader: 'authorization',
    authPrefix: 'Token',
    updatedAt: afterPatch.entries[0].updatedAt,
  });
  assert.equal(handlers.get(fixture.name, newOrigin), fixture.value);
  assert.deepEqual(handlers.getRecord(fixture.name, newOrigin), {
    name: fixture.name,
    origin: newOrigin,
    authHeader: 'authorization',
    authPrefix: 'Token',
    value: fixture.value,
  });

  // PATCH partial update (authPrefix only) keeps origin & secret intact
  assert.deepEqual(await call('PATCH', {
    name: fixture.name,
    authPrefix: 'Bearer',
  }), { ok: true });
  assert.equal((await call('GET', undefined, { origin: undefined })).entries[0].authPrefix, 'Bearer');
  assert.equal(handlers.get(fixture.name, newOrigin), fixture.value);

  // PATCH validation errors (400): value passed, no metadata fields, non-string fields, bad origin/header, invalid name
  await call('PATCH', { name: fixture.name, value: 'nope', origin: newOrigin }, {}, 400);
  await call('PATCH', { name: fixture.name, value: '', origin: newOrigin }, {}, 400);
  await call('PATCH', { name: fixture.name, value: null, origin: newOrigin }, {}, 400);
  await call('PATCH', { name: fixture.name }, {}, 400);
  await call('PATCH', { name: fixture.name, origin: 123 }, {}, 400);
  await call('PATCH', { name: fixture.name, authHeader: null }, {}, 400);
  await call('PATCH', { name: fixture.name, authPrefix: [] }, {}, 400);
  await call('PATCH', { name: fixture.name, origin: 'http://insecure.test' }, {}, 400);
  await call('PATCH', { name: fixture.name, authHeader: 'host' }, {}, 400);
  await call('PATCH', { name: 'bad-name', origin: newOrigin }, {}, 400);

  // PATCH missing credential returns 404
  assert.deepEqual(
    await call('PATCH', { name: 'MISSING_KEY', origin: newOrigin }, {}, 404),
    { ok: false, error: 'Credential not found' },
  );

  // PATCH auth & same-origin checks (401 / 403)
  authCtx = null;
  await call('PATCH', { name: fixture.name, origin: newOrigin }, {}, 401);
  authCtx = { sessionId: 'webapp', role: 'webapp' };
  await call('PATCH', { name: fixture.name, origin: newOrigin }, {}, 403);
  authCtx = { sessionId: 'creator', role: 'creator', viaServiceKey: true };
  await call('PATCH', { name: fixture.name, origin: newOrigin }, {}, 403);
  authCtx = { sessionId: 'creator', role: 'creator' };
  await call('PATCH', { name: fixture.name, origin: newOrigin }, { origin: 'https://evil.test' }, 403);
  await call('PATCH', { name: fixture.name, origin: newOrigin }, { origin: undefined }, 403);

  // Legacy vault mock omitting authHeader/authPrefix still gets safe defaults on GET
  const legacyHandlers = createCredentialHandlers({}, () => ({ sessionId: 'creator', role: 'creator' }), {
    standalone: () => true,
    openVault: () => ({
      list: () => [{ name: 'LEGACY_KEY', origin: fixture.origin, updatedAt: 12345 }],
    }),
  });
  const legacyRes = response();
  await legacyHandlers.handle(request('GET', undefined, { origin: undefined }), legacyRes);
  assert.equal(legacyRes.status, 200);
  assert.deepEqual(JSON.parse(legacyRes.text), {
    ok: true,
    standalone: true,
    entries: [{
      name: 'LEGACY_KEY',
      origin: fixture.origin,
      authHeader: 'authorization',
      authPrefix: 'Bearer',
      updatedAt: 12345,
    }],
  });
});

test('real gateway: PUT custom authHeader/authPrefix and PATCH metadata-only end-to-end', async t => {
  const g = startGateway(t);
  const { openVault } = require(`${base}/vault`);
  const probeStore = openVault(g.config);
  if (typeof probeStore.updateMeta !== 'function' || typeof probeStore.getRecord !== 'function') {
    t.skip('vault.js updateMeta/getRecord not landed yet (parallel worker in flight)');
    return;
  }

  assert.deepEqual(await api(g, 'PUT', {
    ...fixture,
    authHeader: 'X-Api-Key',
    authPrefix: '',
  }), { ok: true });

  const listed = await api(g, 'GET', undefined, { cookie: 'spore_session=admin', origin: undefined });
  assert.deepEqual(listed.entries, [{
    name: fixture.name,
    origin: fixture.origin,
    authHeader: 'x-api-key',
    authPrefix: '',
    updatedAt: listed.entries[0].updatedAt,
  }]);
  assert.equal('value' in listed.entries[0], false);

  const newOrigin = 'https://patched.example.test';
  assert.deepEqual(await api(g, 'PATCH', {
    name: fixture.name,
    origin: newOrigin,
    authHeader: 'authorization',
    authPrefix: 'Token',
  }), { ok: true });

  const afterPatch = await api(g, 'GET', undefined, { origin: undefined });
  assert.deepEqual(afterPatch.entries, [{
    name: fixture.name,
    origin: newOrigin,
    authHeader: 'authorization',
    authPrefix: 'Token',
    updatedAt: afterPatch.entries[0].updatedAt,
  }]);
  assert.deepEqual(g._credentialHandlers.getRecord(fixture.name, newOrigin), {
    name: fixture.name,
    origin: newOrigin,
    authHeader: 'authorization',
    authPrefix: 'Token',
    value: fixture.value,
  });

  // Error cases via real gateway
  await api(g, 'PATCH', { name: fixture.name, value: 'secret', origin: newOrigin }, {}, 400);
  await api(g, 'PATCH', { name: fixture.name }, {}, 400);
  await api(g, 'PATCH', { name: 'DOES_NOT_EXIST', origin: newOrigin }, {}, 404);
  await api(g, 'PATCH', { name: fixture.name, authHeader: 'host' }, {}, 400);
});

test('manager-configured proxy keeps its existing resolver and response handling', async () => {
  const credentials = createCredentialHandlers({managerUrl:'https://manager.test'}, () => null);
  let header;
  const handler = createApiProxyHandler({
    credentials,
    fetchVaultKey: async name => name === fixture.name ? 'managed-demo' : null,
    fetchImpl: async (_, init) => {
      header = init.headers.Authorization;
      return new Response('ok', { headers: { 'X-Upstream': 'kept' } });
    },
  });
  const res = response();
  await handler(request('GET', undefined, {cookie:''}), res, route);
  assert.equal(res.status, 200);
  assert.equal(res.headers['x-upstream'], 'kept');
  assert.equal(header, 'Bearer managed-demo');
});

test('real gateway proxy: privileged HTTPS origin only and literal server-side injection', async t => {
  const g = startGateway(t);
  await api(g, 'PUT', fixture);
  const calls = [];
  t.mock.method(global, 'fetch', async (target, init) => {
    calls.push({ target: String(target), init });
    return new Response('{"ok":true}', { headers: { 'Content-Type': 'application/json', 'X-Secret': fixture.value } });
  });
  async function proxy(match, headers = {}) {
    const req = request('GET', undefined, headers);
    req.url = '/api/proxy/demo/run?x=1';
    const res = response();
    await g._handleApiProxy(req, res, match, 'demo/run');
    assert.ok(!JSON.stringify(res).includes(fixture.value));
    return res;
  }
  assert.equal((await proxy(route, {cookie:''})).status, 401);
  assert.equal((await proxy(route, {cookie:'spore_session=webapp'})).status, 403);
  assert.equal((await proxy(route, {origin:'https://wrong.test'})).status, 403);
  for (const target of ['https://example.test', 'http://example.test:9443', 'https://different.test']) {
    assert.equal((await proxy({...route, route:{...route.route, target}})).status, 403);
  }
  assert.equal((await proxy({...route, remainder:'//different.test/foo'})).status, 403);
  assert.equal(calls.length, 0);
  const res = await proxy(route);
  assert.equal(res.status, 200);
  assert.equal(res.headers['Cache-Control'], 'no-store');
  assert.equal(res.headers['access-control-allow-origin'], undefined);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].target, fixture.origin + '/run?x=1');
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${fixture.value}`);
  assert.equal(calls[0].init.redirect, 'error');
});

test('no credential reflection in upstream redirects, split response bodies, thrown errors or logs', async t => {
  const g = startGateway(t);
  await api(g, 'PUT', fixture);
  for (const fetchImpl of [
    async () => new Response(null, { status: 302, headers: { Location: 'https://other.test/' } }),
    async () => new Response(Readable.toWeb(Readable.from([fixture.value.slice(0, 3), fixture.value.slice(3)]))),
    async () => { throw new Error(fixture.value); },
  ]) {
    const logs = [];
    const handler = createApiProxyHandler({ credentials: g._credentialHandlers, fetchImpl, log: {warn: msg => logs.push(msg)} });
    const res = response();
    await handler(request('GET'), res, route);
    assert.equal(res.status, 502);
    assert.ok(!JSON.stringify([res, logs]).includes(fixture.value));
  }
});
