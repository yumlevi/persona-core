const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const { ToolSystem } = require('../../src/tools');
const { WebGateway } = require('../../src/gateways/web');

function logger() {
  return {
    debug() {},
    info() {},
    warn() {},
    error() {},
  };
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

function getText(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: data, headers: res.headers }));
    }).on('error', reject);
  });
}

test('web_serve returns and serves a named mounted app endpoint instead of bare root', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spore-web-serve-'));
  const webDir = path.join(dir, 'web');
  fs.mkdirSync(webDir, { recursive: true });
  fs.writeFileSync(path.join(webDir, 'index.html'), '<!doctype html><h1>Mounted hello</h1>');

  const port = await freePort();
  const tools = new ToolSystem({
    dataDir: dir,
    workspacePath: dir,
    sharedSkillsDir: path.join(dir, 'skills'),
    sessionDbPath: path.join(dir, 'sessions.db'),
    webPort: port,
  }, logger(), null, null, null);
  tools.gateway = new WebGateway(tools);
  tools.gateway._setupWebSocket = () => {};

  t.after(() => {
    try { tools.gateway?._stop(); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  });

  const started = tools._webServeTool({ action: 'start', dir: webDir });
  assert.equal(started.started, true);
  assert.equal(started.mount, 'website_1');
  assert.equal(started.url, '/serve/website_1/');
  assert.equal(started.serveUrl, '/serve/website_1/');
  assert.equal(started.rootUrl, '/');
  assert.equal(started.localUrl, undefined);
  assert.match(started.note, /\/serve\/website_1\//);

  const served = await getText(`http://127.0.0.1:${port}/serve/website_1/`);
  assert.equal(served.status, 200);
  assert.match(served.body, /Mounted hello/);

  const status = tools._webServeTool({ action: 'status' });
  assert.equal(status.running, true);
  assert.equal(status.mount, 'website_1');
  assert.equal(status.url, '/serve/website_1/');
  assert.equal(status.serveUrl, '/serve/website_1/');
  assert.equal(status.localUrl, undefined);

  const otherDir = path.join(dir, 'web', 'hello-card');
  fs.mkdirSync(otherDir, { recursive: true });
  fs.writeFileSync(path.join(otherDir, 'index.html'), '<!doctype html><h1>Hello card</h1>');
  const named = tools._webServeTool({ action: 'start', dir: otherDir, name: 'hello-card' });
  assert.equal(named.mount, 'hello-card');
  assert.equal(named.url, '/serve/hello-card/');
  const namedServed = await getText(`http://127.0.0.1:${port}/serve/hello-card/`);
  assert.equal(namedServed.status, 200);
  assert.match(namedServed.body, /Hello card/);
});

function backendSource(label) {
  return [
    "const http = require('http');",
    `http.createServer((req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ app: '${label}', url: req.url })); })`,
    "  .listen(parseInt(process.env.APP_PORT, 10), '127.0.0.1');",
  ].join('\n');
}

test('web_serve runs one backend per app; a new app does not evict another', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spore-web-apps-'));
  for (const name of ['alpha', 'beta']) {
    const appDir = path.join(dir, 'web', name);
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(path.join(appDir, 'index.html'), `<!doctype html><h1>${name} static</h1>`);
    fs.writeFileSync(path.join(appDir, 'server.js'), backendSource(name));
  }

  const port = await freePort();
  const tools = new ToolSystem({
    dataDir: dir,
    workspacePath: dir,
    sharedSkillsDir: path.join(dir, 'skills'),
    sessionDbPath: path.join(dir, 'sessions.db'),
    webPort: port,
  }, logger(), null, null, null);
  tools.gateway = new WebGateway(tools);
  tools.gateway._setupWebSocket = () => {};
  tools.gateway._fetchVaultKeys = () => ({});
  // The settings store is a process-wide singleton booted by the first test.
  tools.gateway._currentSettingValue = () => undefined;
  tools.config.webPort = port;

  t.after(() => {
    try { tools.gateway?._stop(); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  });

  const alpha = await tools._webServeTool({ action: 'backend', dir: path.join(dir, 'web', 'alpha'), name: 'alpha', command: 'node server.js' });
  assert.equal(alpha.started, true);
  const beta = await tools._webServeTool({ action: 'backend', dir: path.join(dir, 'web', 'beta'), name: 'beta', command: 'node server.js' });
  assert.equal(beta.started, true);
  assert.notEqual(alpha.backendPort, beta.backendPort);
  assert.deepEqual(beta.backends.map(b => b.app).sort(), ['alpha', 'beta']);

  // Static files come from each app's own dir; anything else reaches that
  // app's own backend with the /serve/<app> prefix stripped.
  assert.match((await getText(`http://127.0.0.1:${port}/serve/alpha/`)).body, /alpha static/);
  assert.match((await getText(`http://127.0.0.1:${port}/serve/beta/`)).body, /beta static/);
  const alphaApi = JSON.parse((await getText(`http://127.0.0.1:${port}/serve/alpha/api/ping?x=1`)).body);
  const betaApi = JSON.parse((await getText(`http://127.0.0.1:${port}/serve/beta/api/ping`)).body);
  assert.deepEqual(alphaApi, { app: 'alpha', url: '/api/ping?x=1' });
  assert.deepEqual(betaApi, { app: 'beta', url: '/api/ping' });

  // Redeploying one app swaps in the new backend and leaves the other running.
  const alphaAgain = await tools._webServeTool({ action: 'backend', dir: path.join(dir, 'web', 'alpha'), name: 'alpha', command: 'node server.js' });
  assert.equal(alphaAgain.started, true);
  assert.equal(alphaAgain.replacedPreviousVersion, true);
  assert.notEqual(alphaAgain.backendPort, beta.backendPort);
  assert.equal(JSON.parse((await getText(`http://127.0.0.1:${port}/serve/alpha/api/ping`)).body).app, 'alpha');

  // A broken redeploy is discarded and the running version keeps serving.
  fs.writeFileSync(path.join(dir, 'web', 'alpha', 'broken.js'), "console.error('boom: bad deploy'); process.exit(2);");
  const alphaBroken = await tools._webServeTool({ action: 'backend', dir: path.join(dir, 'web', 'alpha'), name: 'alpha', command: 'node broken.js' });
  assert.equal(alphaBroken.started, false);
  assert.equal(alphaBroken.previousVersionStillServing, true);
  assert.match(alphaBroken.stderr, /boom: bad deploy/);
  assert.equal(JSON.parse((await getText(`http://127.0.0.1:${port}/serve/alpha/api/ping`)).body).app, 'alpha');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, '.web-serve-mounts.json'), 'utf8')).mounts.alpha.backend.command, 'node server.js');
  assert.equal(JSON.parse((await getText(`http://127.0.0.1:${port}/serve/beta/api/ping`)).body).app, 'beta');

  const status = tools._webServeTool({ action: 'status' });
  assert.equal(status.backendCount, 2);
  assert.equal(status.mounts.find(m => m.name === 'beta').backend.port, beta.backendPort);

  // Stopping by name only touches that app's backend.
  const stopped = tools._webServeTool({ action: 'stop', name: 'alpha' });
  assert.equal(stopped.stopped, true);
  assert.equal(tools._webServeTool({ action: 'status' }).backendCount, 1);
  assert.equal((await getText(`http://127.0.0.1:${port}/serve/alpha/api/ping`)).status, 404);
  assert.equal(JSON.parse((await getText(`http://127.0.0.1:${port}/serve/beta/api/ping`)).body).app, 'beta');

  // Persisted config brings the remaining backend back after a restart.
  const saved = JSON.parse(fs.readFileSync(path.join(dir, '.web-serve-mounts.json'), 'utf8'));
  assert.equal(saved.mounts.alpha.backend, undefined);
  assert.equal(saved.mounts.beta.backend.command, 'node server.js');
  tools.gateway._stopAppBackend('beta');
  const restored = await tools.gateway.restoreAppBackends();
  assert.deepEqual(restored.restored, ['beta']);
  assert.equal(JSON.parse((await getText(`http://127.0.0.1:${port}/serve/beta/api/ping`)).body).app, 'beta');
});

test('web_serve reports a backend that never listens instead of claiming success', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spore-web-badapp-'));
  const appDir = path.join(dir, 'web', 'broken');
  fs.mkdirSync(appDir, { recursive: true });
  fs.writeFileSync(path.join(appDir, 'server.js'), "console.error('boom: missing config'); process.exit(3);");

  const port = await freePort();
  const tools = new ToolSystem({
    dataDir: dir,
    workspacePath: dir,
    sharedSkillsDir: path.join(dir, 'skills'),
    sessionDbPath: path.join(dir, 'sessions.db'),
    webPort: port,
  }, logger(), null, null, null);
  tools.gateway = new WebGateway(tools);
  tools.gateway._setupWebSocket = () => {};
  tools.gateway._fetchVaultKeys = () => ({});
  // The settings store is a process-wide singleton booted by the first test.
  tools.gateway._currentSettingValue = () => undefined;
  tools.config.webPort = port;

  t.after(() => {
    try { tools.gateway?._stop(); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  });

  const result = await tools._webServeTool({ action: 'backend', dir: appDir, name: 'broken', command: 'node server.js' });
  assert.equal(result.started, false);
  assert.match(result.error, /exited before listening/);
  assert.match(result.stderr, /boom: missing config/);
  assert.equal(tools._webServeTool({ action: 'status' }).backendCount, 0);
});

test('unauthenticated HTML navigation to /serve/* redirects to /login with returnTo while API requests stay 401', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spore-web-serve-auth-'));
  const appDir = path.join(dir, 'web', 'demo');
  fs.mkdirSync(appDir, { recursive: true });
  fs.writeFileSync(path.join(appDir, 'index.html'), '<!doctype html><h1>Demo</h1>');
  fs.writeFileSync(path.join(dir, 'webapp-users.json'), JSON.stringify([
    { username: 'alice', salt: 's', hash: 'h', role: 'creator', created: Date.now() },
  ]));

  const port = await freePort();
  const tools = new ToolSystem({
    dataDir: dir,
    workspacePath: dir,
    sharedSkillsDir: path.join(dir, 'skills'),
    sessionDbPath: path.join(dir, 'sessions.db'),
    webPort: port,
  }, logger(), null, null, null);
  tools.gateway = new WebGateway(tools);
  tools.gateway._setupWebSocket = () => {};
  tools.gateway._currentSettingValue = () => undefined;
  tools.config.webPort = port;

  t.after(() => {
    try { tools.gateway?._stop(); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  });

  tools._webServeTool({ action: 'start', dir: appDir, name: 'demo' });

  const browserNav = await new Promise((resolve, reject) => {
    http.get({
      hostname: '127.0.0.1',
      port,
      path: '/serve/demo/?tab=2',
      headers: { Accept: 'text/html,application/xhtml+xml' },
    }, (res) => {
      res.resume();
      resolve({ status: res.statusCode, location: res.headers.location });
    }).on('error', reject);
  });
  assert.equal(browserNav.status, 302);
  assert.equal(browserNav.location, '/login?returnTo=%2Fserve%2Fdemo%2F%3Ftab%3D2');

  const apiReq = await new Promise((resolve, reject) => {
    http.get({
      hostname: '127.0.0.1',
      port,
      path: '/serve/demo/api/ping',
      headers: { Accept: 'application/json' },
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', c => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    }).on('error', reject);
  });
  assert.equal(apiReq.status, 401);
  assert.match(apiReq.body, /Authentication required/);
});
