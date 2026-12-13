'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const { coreRequire } = require('../../plugins/core-require');
const { WebGateway } = coreRequire('gateways/web');
const { PluginManager } = require('../../src/plugins/manager');
const { PluginAPI } = require('../../src/plugins/api');
const { register } = require('../../plugins/codex-sub');
const manifest = require('../../plugins/codex-sub/spore.plugin.json');
const log = { info(){}, warn(){}, error(){}, debug(){} };
const origin = 'https://persona.test';
const SUB_USER = 'alice';
const valid = { user: SUB_USER, auth: { user: SUB_USER, username: SUB_USER, type: 'creator', role: 'creator', creator: true, sessionId: 'mock' } };
const routes = ['status', 'login', 'cancel', 'logout'];
const status = { installed: true, signedIn: true, pending: false,
  models: [{ id:'gpt-test', label:'Test' }], limits: [{ label:'Weekly', remainingPercent:30, resetAt:null }] };
const challenge = { url:'https://auth.openai.com/codex/device', userCode:'MOCK-CODE' };

function fixture(t, appContext = {}, { chatgptSubUser = SUB_USER } = {}) {
  const config = { publicUrl: origin, chatgptSubUser };
  const api = new PluginAPI(manifest.id, manifest, { config, ...appContext }, log);
  const order = [];
  const account = {
    status: t.mock.fn(async () => ({ ...status, extra:'private', models:[{...status.models[0], extra:'private'}],
      limits:[{...status.limits[0], extra:'private'}] })),
    login: t.mock.fn(async () => ({ ...challenge, loginId:'private' })),
    cancel: t.mock.fn(async () => ({ extra:'private' })), logout: t.mock.fn(),
    shutdown: t.mock.fn(async () => { order.push('account'); }),
  };
  const abortProvider = t.mock.fn(() => { order.push('provider'); });
  const registerProvider = t.mock.fn(() => abortProvider);
  const Module = require('node:module');
  const load = Module._load;
  const mock = t.mock.method(Module, '_load', function (id, ...args) {
    return id === './lib/provider' ? { registerProvider } : load.call(this, id, ...args);
  });
  try { register(api, account); } finally { mock.mock.restore(); }
  assert.deepEqual(registerProvider.mock.calls[0].arguments, [api]);
  function request(action, { headers, ctx = valid } = {}) {
    const method = action === 'status' ? 'GET' : 'POST';
    const req = Object.assign(Readable.from(method === 'POST' ? ['{"user":"other"}'] : []), {
      url: `/api/plugins/codex-sub/${action}`, method,
      headers: { origin, host: 'persona.test', 'sec-fetch-site':'same-origin', ...headers },
      socket: { remoteAddress: '127.0.0.1' },
    });
    const res = new http.ServerResponse(req);
    res.setHeader('Date', new Date().toUTCString());
    res.end = text => { res.text = text; };
    return { req, res, ctx };
  }
  async function call(action, opts) {
    const { req, res, ctx } = request(action, opts);
    await api.getWebRoutes().find(r => r.path === '/' + action).handler(req, res, ctx);
    return res;
  }
  return { api, config, account, call, request, registerProvider, abortProvider, order };
}

test('real gateway passes only the configured creator cookie through on each private route (no listener)', async t => {
  const { api, config, request, account, abortProvider } = fixture(t);
  const fs = require('node:fs');
  const dir = fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'codex-account-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  Object.assign(config, { dataDir: dir, workspacePath: dir, webPort: 19081, agentId: 'test-persona' });
  const manager = new PluginManager(config, log);
  const gateway = new WebGateway({ config, log, _pluginManager: manager });
  let dispatch;
  const server = Object.assign(new EventEmitter(), { listen() {}, close() {} });
  t.mock.method(http, 'createServer', (...args) => { dispatch = args.at(-1); return server; });
  gateway._currentWebPort = () => config.webPort;
  gateway._setupWebSocket = () => {};
  manager.plugins.set('codex-sub', { instance: api, manifest });
  assert.equal(gateway._start(dir + '/web')?.error, undefined);
  assert.deepEqual(api.getWebRoutes().map(r => [r.method, r.path, r.public]), routes.map((a,i) => [i ? 'POST' : 'GET', '/' + a, false]));
  assert.equal(api.getRegisteredTools().length, 0);
  assert.equal(api.getSettingsPane(), null);
  assert.deepEqual(api.getFrontendAssets(), ['panel.js']);
  for (const [user, type, code] of [[SUB_USER,'creator',200], ['other','creator',403], [SUB_USER,'admin',403], [SUB_USER,'webapp',403]]) {
    gateway._webSessions.set('mock', { user, type, created: Date.now() });
    for (const action of routes) {
      const { req, res } = request(action, { headers: { cookie: 'spore_session=mock' } });
      await dispatch(req,res);
      assert.equal(res.statusCode, code, `${action} ${user} ${type}`);
    }
  }
  for (const action of routes) assert.equal(account[action].mock.callCount(), 1);
  await api.shutdown();
  assert.equal(account.shutdown.mock.callCount(), 1);
  assert.equal(abortProvider.mock.callCount(), 1);
});

test('fails closed on every route when chatgptSubUser is unset', async t => {
  const { call, account } = fixture(t, {}, { chatgptSubUser: null });
  for (const action of routes) {
    assert.equal((await call(action)).statusCode, 403);
    assert.equal(account[action].mock.callCount(), 0);
  }
});

test('one shutdown hook aborts in-flight provider turns and then stops the account server', async t => {
  const { api, account, abortProvider, order } = fixture(t);
  // PluginAPI.onShutdown is a single slot: a second registration would drop one.
  assert.equal(typeof api._shutdownFn, 'function');
  assert.equal(abortProvider.mock.callCount(), 0);
  assert.equal(account.shutdown.mock.callCount(), 0);
  await api.shutdown();
  assert.deepEqual(order, ['provider', 'account']);
  assert.equal(abortProvider.mock.callCount(), 1);
  assert.equal(account.shutdown.mock.callCount(), 1);
});

test('Personal, Work and no selected chat all use the same account; only projected fields returned', async t => {
  const { call, account } = fixture(t);
  for (const authProfile of ['personal', 'work', undefined]) {
    for (const action of routes) {
      const res = await call(action, { ctx: { ...valid, authProfile }, headers: action === 'status' ? {origin:undefined} : {} });
      assert.equal(res.statusCode, 200);
      assert.match(res.getHeader('Cache-Control'), /no-store/);
      assert.equal(res.getHeader('Cross-Origin-Resource-Policy'), 'same-origin');
      assert.deepEqual(JSON.parse(res.text), action === 'status' ? status : action === 'login' ? challenge : { ok:true });
      assert.deepEqual(account[action].mock.calls.at(-1).arguments, []);
    }
  }
});

test('reject missing/conflicting identity and untrusted origins before touching account', async t => {
  const { call, account, config } = fixture(t);
  const denied = [null, {}, { user: SUB_USER }, { ...valid, user:'other' },
    ...[{viaServiceKey:true}, {viaBasic:true}, {sessionId:null}, {userRecord:{blocked:true}},
      {creator:false}, {user:'other'}, {username:'other'}].map(patch => ({ ...valid, auth:{ ...valid.auth,...patch } }))];
  for (const action of routes) {
    for (const ctx of denied) {
      assert.equal((await call(action, { ctx, headers:{ 'x-codex-chat':'web:chat:abc123', 'x-user': SUB_USER } })).statusCode, 403);
    }
    for (const headers of [{ origin:undefined, 'sec-fetch-site':undefined }, { origin:'null' },
      { origin:'https://other.test', host:'other.test' }, { 'sec-fetch-site':'same-site' }, { 'sec-fetch-site':'cross-site' }]) {
      assert.equal((await call(action, { headers })).statusCode, 403);
    }
    if (action !== 'status') assert.equal((await call(action, { headers:{origin:undefined} })).statusCode, 403);
    assert.equal(account[action].mock.callCount(), 0);
  }
  delete config.publicUrl;
  assert.equal((await call('login')).statusCode, 403);
});

test('error responses redact account data and distinguish request conflicts', async t => {
  const { call, account } = fixture(t);
  for (const action of routes) {
    for (const code of ['busy','other']) {
      account[action].mock.mockImplementationOnce(async () => { throw Object.assign(Error('private'), { code }); });
      const res = await call(action);
      assert.equal(res.statusCode, code === 'busy' ? 409 : 503);
      assert.doesNotMatch(res.text, /private/);
    }
  }
});

// The settings panel is presentation only, but a removed tier provider option
// silently rewrites the profile default on Save: the browser falls back to the
// first provider and Settings > Save then persists {provider: <first provider>,
// model: <Codex slug>}. Offline synthetic markup: no boot, no account, no network.
test('panel keeps the chatgpt-sub tier option and still removes the generic API-key forms', async t => {
  const { chromium } = require('playwright-core');
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  const shell = `<div id="settings-pane" class="settings-pane-open"><div id="settings-panes">
    <div class="settings-tab-pane active" data-tab="providers">
      <div id="settings-work-profile-body">
        <div class="settings-model-row"><select id="tier-selected">
          <option value="anthropic">Anthropic</option><option value="chatgpt-sub" selected>ChatGPT</option>
        </select></div>
        <div class="settings-model-row"><select id="tier-plain">
          <option value="anthropic">Anthropic</option><option value="chatgpt-sub">ChatGPT</option>
        </select></div>
        <div data-provider-form="chatgpt-sub"></div><div data-wp-provider="chatgpt-sub"></div>
      </div>
      <div id="settings-providers-dynamic"></div>
    </div></div></div>`;
  const libraryWrites = [];
  await page.route('**/*', async route => {
    const req = route.request();
    const p = new URL(req.url()).pathname;
    if (p === '/graph') return route.fulfill({ contentType: 'text/html', body: shell });
    if (p === '/api/plugins/codex-sub/status') {
      return route.fulfill({ json: { installed:true, signedIn:true, pending:false,
        models:[{ id:'gpt-test', label:'Test' }], limits:[] } });
    }
    if (p.startsWith('/api/models/library')) { libraryWrites.push([req.method(), p]); return route.fulfill({ json: { entries: [] } }); }
    return route.abort();
  });
  await page.goto('https://persona.test/graph');
  await page.evaluate(() => {
    Object.assign(window, { _authenticated: true, _userRole: 'creator', _currentUserName: 'alice', _chatgptSubAllowed: true });
    window.ModelLibrary = { __cache: [], entries: null,
      setExtraEntries(list) { this.entries = list; },
      getExtraEntries() { return this.entries || []; },
      refreshAll() {} };
  });
  await page.addScriptTag({ path: require('node:path').join(__dirname, '../../plugins/codex-sub/static/panel.js') });
  const settled = () => page.evaluate(() => new Promise(resolve => setTimeout(resolve, 0)));
  await page.waitForFunction(() => window.ModelLibrary.getExtraEntries().length === 1);
  // The signed-in models are offered to the comboboxes, shaped like library
  // entries but held in memory only.
  assert.deepEqual(await page.evaluate(() => window.ModelLibrary.getExtraEntries()),
    [{ provider:'chatgpt-sub', modelId:'gpt-test', label:'Test', enabled:true,
       capabilities:{ tools:true, vision:true } }]);
  // Every chatgpt-sub tier option survives, so Save cannot pair another
  // provider with the Codex slug.
  assert.equal(await page.locator('.settings-model-row option[value="chatgpt-sub"]').count(), 2);
  assert.equal(await page.evaluate(() => document.getElementById('tier-selected').value), 'chatgpt-sub');
  // The generic API-key forms are still pruned.
  assert.equal(await page.locator('[data-provider-form="chatgpt-sub"],[data-wp-provider="chatgpt-sub"]').count(), 0);
  // A host re-render inside an observed root: the forms go, the options stay.
  await page.evaluate(() => {
    document.getElementById('settings-work-profile-body').insertAdjacentHTML('beforeend', '<div data-wp-provider="chatgpt-sub"></div>');
    document.getElementById('settings-work-profile-body').insertAdjacentHTML('beforeend', '<div data-provider-form="chatgpt-sub"></div>');
  });
  await settled();
  assert.equal(await page.locator('.settings-model-row option[value="chatgpt-sub"]').count(), 2);
  assert.equal(await page.locator('[data-provider-form="chatgpt-sub"],[data-wp-provider="chatgpt-sub"]').count(), 0);
  // Nothing was ever written to the model library.
  assert.deepEqual(libraryWrites, []);
  assert.deepEqual(errors, []);
});
