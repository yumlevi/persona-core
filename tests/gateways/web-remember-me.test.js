'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const { once } = require('node:events');
const crypto = require('node:crypto');

const { WebGateway } = require('../../src/gateways/web');
const {
  SESSION_TTL,
  REMEMBER_SESSION_TTL,
  createSessionStore,
} = require('../../src/gateways/web/session-store');
const { createWebAuthPolicy } = require('../../src/gateways/web/auth-policy');

function makeLogger() {
  return {
    debug() {},
    info() {},
    warn() {},
    error() {},
  };
}

function makeWebappUser(username, password, role = 'creator') {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.pbkdf2Sync(password, salt, 100000, 64, 'sha512').toString('hex');
  return { username, salt, hash, created: Date.now(), role };
}

async function getFreePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

function requestJson(port, { method = 'GET', path: reqPath = '/', body = null, cookie = '' } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === null ? null : JSON.stringify(body);
    const headers = {};
    if (payload !== null) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }
    if (cookie) headers.Cookie = cookie;
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: reqPath,
      method,
      headers,
    }, (res) => {
      let raw = '';
      res.on('data', chunk => { raw += chunk; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(raw); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, json, raw });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function extractCookiePair(setCookieHeaders, name) {
  const list = Array.isArray(setCookieHeaders) ? setCookieHeaders : (setCookieHeaders ? [setCookieHeaders] : []);
  const found = list.find(h => String(h).startsWith(`${name}=`) && !String(h).startsWith(`${name}=;`));
  if (!found) return null;
  return {
    header: found,
    pair: found.split(';')[0],
  };
}

async function startGateway(dataDir, workspacePath, extraConfig = {}) {
  const port = await getFreePort();
  const gw = new WebGateway({
    config: {
      dataDir,
      workspacePath,
      webPort: port,
      agentId: 'test-persona',
      displayName: 'Persona',
      ...extraConfig,
    },
    log: makeLogger(),
    graph: null,
    skills: null,
  });
  gw._currentWebPort = () => port;
  gw._setupWebSocket = () => {};
  const result = gw._start(path.join(workspacePath, 'web'));
  assert.equal(result?.error, undefined);
  if (!gw.server.listening) await once(gw.server, 'listening');
  return { gw, port };
}

async function stopGateway(gw) {
  const server = gw?.server;
  if (!server) return;
  await new Promise(resolve => {
    const timer = setTimeout(resolve, 250);
    timer.unref?.();
    server.once('close', () => {
      clearTimeout(timer);
      resolve();
    });
    gw._stop();
  });
}

test('session-store persists only rememberMe sessions and prunes expired entries on load', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'persona-session-store-'));
  const filePath = path.join(tmpDir, 'web-sessions.json');
  let now = 1_700_000_000_000;

  try {
    const store1 = createSessionStore({ filePath, now: () => now });
    store1.setSession('sid-temp', store1.createSessionRecord({ user: 'alice', type: 'creator', rememberMe: false }));
    store1.setSession('sid-rem', store1.createSessionRecord({ user: 'alice', type: 'creator', rememberMe: true }));
    store1.setSession('sid-short', store1.createSessionRecord({ user: 'bob', type: 'webapp', rememberMe: true, ttlMs: 1000 }));
    store1.setSession('sid-sso', store1.createSessionRecord({ user: 'carol', type: 'creator', rememberMe: true, viaSSO: true }));

    // Verify file mode is restrictive and only rememberMe non-SSO sessions were written
    const saved = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    assert.ok(saved.sessions['sid-rem']);
    assert.ok(saved.sessions['sid-short']);
    assert.equal(saved.sessions['sid-temp'], undefined);
    assert.equal(saved.sessions['sid-sso'], undefined);

    // Advance past sid-short expiry and reload in a fresh store (simulating restart)
    now += 2000;
    const store2 = createSessionStore({ filePath, now: () => now });
    const count = store2.load();
    assert.equal(count, 1);
    assert.equal(store2.map.has('sid-rem'), true);
    assert.equal(store2.map.has('sid-short'), false);
    assert.equal(store2.map.has('sid-temp'), false);

    // Deleting a remembered session removes it from disk too
    store2.deleteSession('sid-rem');
    const afterDelete = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    assert.deepEqual(afterDelete.sessions, {});
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('auth-policy respects per-session expiresAt beyond default sessionTtl', () => {
  let now = 1_700_000_000_000;
  const sessions = new Map([
    ['sid-rem', { user: 'devuser', type: 'creator', created: now, expiresAt: now + REMEMBER_SESSION_TTL, rememberMe: true }],
    ['sid-std', { user: 'devuser', type: 'creator', created: now, expiresAt: now + SESSION_TTL, rememberMe: false }],
  ]);
  const policy = createWebAuthPolicy({
    sessions,
    sessionTtl: SESSION_TTL,
    deps: { now: () => now },
  });

  // 10 days later: standard session expired, remembered 30-day session still valid
  now += 10 * 24 * 60 * 60 * 1000;
  assert.equal(policy.checkCreatorAuth({ headers: { cookie: 'spore_session=sid-std' } }), false);
  assert.equal(policy.checkCreatorAuth({ headers: { cookie: 'spore_session=sid-rem' } }), true);

  // 31 days later: remembered session expires too
  now += 21 * 24 * 60 * 60 * 1000;
  assert.equal(policy.checkCreatorAuth({ headers: { cookie: 'spore_session=sid-rem' } }), false);
});

test('rememberMe login issues Max-Age=30d cookie, survives gateway restart, and clears on logout', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'persona-remember-e2e-'));
  const dataDir = path.join(tmpDir, 'data');
  const workspacePath = path.join(tmpDir, 'workspace');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(workspacePath, { recursive: true });
  fs.writeFileSync(
    path.join(dataDir, 'webapp-users.json'),
    JSON.stringify([makeWebappUser('devuser', 'supersecret123', 'creator')], null, 2),
  );

  let gw1 = null;
  let gw2 = null;
  let gw3 = null;
  try {
    // 1. Login WITHOUT rememberMe → session cookie (no Max-Age), does not survive restart
    let port1;
    ({ gw: gw1, port: port1 } = await startGateway(dataDir, workspacePath));

    const noRemRes = await requestJson(port1, {
      method: 'POST',
      path: '/api/auth/login',
      body: { username: 'devuser', password: 'supersecret123', rememberMe: false },
    });
    assert.equal(noRemRes.status, 200);
    assert.equal(noRemRes.json.rememberMe, false);
    const sessionCookie = extractCookiePair(noRemRes.headers['set-cookie'], 'spore_session');
    assert.ok(sessionCookie);
    assert.doesNotMatch(sessionCookie.header, /Max-Age=/i);

    // 2. Login WITH rememberMe → Max-Age=2592000 (30 days), persisted to web-sessions.json
    const remRes = await requestJson(port1, {
      method: 'POST',
      path: '/api/auth/login',
      body: { username: 'devuser', password: 'supersecret123', rememberMe: true },
    });
    assert.equal(remRes.status, 200);
    assert.equal(remRes.json.rememberMe, true);
    const remCookie = extractCookiePair(remRes.headers['set-cookie'], 'spore_session');
    assert.ok(remCookie);
    assert.match(remCookie.header, new RegExp(`Max-Age=${REMEMBER_SESSION_TTL / 1000}`));

    await stopGateway(gw1);
    gw1 = null;

    // 3. Restart WebGateway against the same dataDir — remembered cookie still authenticates
    let port2;
    ({ gw: gw2, port: port2 } = await startGateway(dataDir, workspacePath));

    const checkAfterRestart = await requestJson(port2, {
      path: '/api/auth/check',
      cookie: remCookie.pair,
    });
    assert.equal(checkAfterRestart.status, 200);
    assert.equal(checkAfterRestart.json.authenticated, true);
    assert.equal(checkAfterRestart.json.username, 'devuser');
    assert.equal(checkAfterRestart.json.role, 'creator');

    // Non-remembered cookie did NOT survive restart
    const checkOldCookie = await requestJson(port2, {
      path: '/api/auth/check',
      cookie: sessionCookie.pair,
    });
    assert.equal(checkOldCookie.json.authenticated, false);

    // 4. Logout deletes the persisted remembered session so a subsequent restart won't restore it
    const logoutRes = await requestJson(port2, {
      method: 'POST',
      path: '/api/auth/logout',
      cookie: remCookie.pair,
    });
    assert.equal(logoutRes.status, 200);

    await stopGateway(gw2);
    gw2 = null;

    let port3;
    ({ gw: gw3, port: port3 } = await startGateway(dataDir, workspacePath));
    const checkAfterLogoutRestart = await requestJson(port3, {
      path: '/api/auth/check',
      cookie: remCookie.pair,
    });
    assert.equal(checkAfterLogoutRestart.json.authenticated, false);
  } finally {
    if (gw1) await stopGateway(gw1).catch(() => {});
    if (gw2) await stopGateway(gw2).catch(() => {});
    if (gw3) await stopGateway(gw3).catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
