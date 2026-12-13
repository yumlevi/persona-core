'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const dns = require('node:dns');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const root = fs.existsSync(path.join(__dirname, '../../src/tools')) ? '../../src' : '../..';
const { ToolSystem } = require(`${root}/tools`);
const { openVault } = require(`${root}/vault`);

const key = 'DUMMY_TOKEN';
const secret = 'dummy+token/with=punctuation';
const origin = 'https://api.example.test';
const input = { url: `${origin}/resource`, credential: key };
const owner = { userRole: 'creator', platform: 'web', sessionKey: 'dm:creator' };
const admin = { ...owner, userRole: 'admin' };

function setup(t, config = {}) {
  for (const prefix of ['', 'PERSONA_', 'SPORE_']) {
    for (const name of ['MANAGER_URL', 'MANAGER_SERVICE_KEY']) delete process.env[prefix + name];
  }
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'persona-vault-tools-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const tools = Object.create(ToolSystem.prototype);
  tools.config = { dataDir, workspacePath: path.join(dataDir, 'workspace'), ...config };
  tools.log = { debug() {}, warn() {}, error() {}, info() {} };
  const requests = [];
  const reply = { statusCode: 200, chunks: ['{"ok":true}'], contentType: 'application/json' };
  function mockRequest(target, opts, callback) {
    const req = new EventEmitter();
    req.write = body => { req.payload = body; };
    req.end = body => {
      requests.push({ target: String(target), opts, body: body || req.payload });
      if (reply.error) return req.emit('error', reply.error);
      const res = Readable.from(reply.chunks.map(s => Buffer.isBuffer(s) ? s : Buffer.from(s)));
      res.headers = { 'content-type': reply.contentType, 'x-secret': secret, location: `${origin}/redirect` };
      res.statusCode = reply.statusCode;
      callback(res);
    };
    return req;
  }
  t.mock.method(https, 'request', mockRequest);
  t.mock.method(https, 'get', (...args) => { const req = mockRequest(...args); req.end(); return req; });
  const run = (name, params, ctx) => tools.executeTool(name, params, ctx);
  const fetch = (params = {}, ctx = owner) => run('web_fetch', { ...input, ...params }, ctx);
  const list = (ctx = owner) => run('env_manage', { action: 'vault_list' }, ctx);
  return { tools, requests, reply, run, fetch, list };
}

test('standalone list is metadata only; admin and creator can perform an origin-bound server-side request', async t => {
  const { tools, list, fetch, run, requests } = setup(t);
  const meta = openVault(tools.config).put(key, secret, origin);
  assert.deepEqual((await list(admin)).keys, [meta]);
  assert.deepEqual(Object.keys(meta).sort(), ['authHeader', 'authPrefix', 'name', 'origin', 'updatedAt']);
  for (const action of ['get_raw', 'vault_get']) {
    assert.match((await run('env_manage', { action, key }, owner)).error, /disabled/i);
  }
  const result = await fetch({ method: 'POST', body: { data: 1 }, headers: { Accept: 'application/json' } });
  assert.deepEqual(result, { content: '{"ok":true}', type: 'json', url: input.url, proxied: true });
  assert.equal(requests.length, 1);
  const { target, opts, body } = requests[0];
  assert.equal(target, input.url);
  assert.equal(opts.headers.authorization, `Bearer ${secret}`);
  assert.equal(opts.headers.accept, 'application/json');
  assert.equal(opts.rejectUnauthorized, true);
  assert.equal(opts.agent, false);
  assert.equal(body, '{"data":1}');
  t.mock.method(dns, 'lookup', (_, options, cb) => cb(null, [{ address: '127.0.0.1', family: 4 }]));
  opts.lookup('api.example.test', { all: true }, err => assert.ok(err));
});

test('no implicit operator from session fallback, no user-supplied role, no member access', async t => {
  const { tools, list, fetch, requests } = setup(t, { memberTools: ['env_manage', 'web_fetch'] });
  tools._sessionContexts = new Map([['creator', owner]]);
  for (const ctx of [null, {}, { userRole: 'webapp' }, { userRole: 'cli' }]) {
    assert.ok((await list(ctx)).blocked);
    assert.ok((await fetch({ userRole: 'admin' }, ctx)).blocked);
  }
  assert.equal(requests.length, 0);
  assert.equal(fs.existsSync(path.join(tools.config.dataDir, 'vault')), false);
});

test('reject wrong origin, internal addresses, invalid credentials and header overrides without fallback', async t => {
  const { fetch, tools, requests } = setup(t);
  const vault = openVault(tools.config);
  vault.put(key, secret, origin);
  for (const url of ['https://api.example.test:9443', 'http://api.example.test', 'https://other.example.test', 'https://foo@api.example.test', 'https://api.example.test.evil.test']) {
    assert.ok((await fetch({ url })).error, url);
  }
  for (const headers of [{ Host: 'elsewhere' }, { AUTHORIZATION: 'other' }, { Accept: 'foo\r\nbar' }, { 'Transfer-Encoding': 'chunked' }]) {
    assert.ok((await fetch({ headers })).error);
  }
  for (const credential of ['OTHER', '', null]) assert.ok((await fetch({ credential })).error);
  for (const url of ['https://127.0.0.1', 'https://[::1]', 'https://[::ffff:10.0.0.1]', 'https://metadata.google.internal']) {
    vault.put(key, secret, url);
    assert.ok((await fetch({ url })).error);
  }
  assert.equal(requests.length, 0);
});

test('no redirects, echoes (even across chunks/truncation), upstream or transport error leaks', async t => {
  const { tools, fetch, requests, reply } = setup(t);
  openVault(tools.config).put(key, secret, origin);
  for (const [statusCode, chunks] of [[302, ['redirect']], [401, [secret]], [200, [secret.slice(0, 4), secret.slice(4)]], [200, [encodeURIComponent(secret)]], [200, [Buffer.from(secret).toString('base64')]]]) {
    Object.assign(reply, { statusCode, chunks });
    const result = await fetch({ maxLength: 8 });
    assert.ok(result.error);
    assert.equal(JSON.stringify(result).includes(secret.slice(0, 4)), false);
  }
  assert.equal(requests.length, 5);
  reply.error = new Error(`bad ${secret}`);
  assert.deepEqual(await fetch(), { error: 'Standalone vault request failed' });
});

test('managed list and proxy retain Manager protocol, partial Manager configuration never opens local vault', async t => {
  const managerUrl = 'https://manager.example.test';
  const { tools, list, fetch, requests, reply } = setup(t, { managerUrl, managerServiceKey: 'test-service' });
  reply.chunks = [JSON.stringify({ keys: [{ name: key, value: secret, scope: 'global' }] })];
  const listed = await list();
  assert.equal(listed.keys[0].name, key);
  assert.ok(!JSON.stringify(listed).includes(secret));
  reply.chunks = ['ok'];
  assert.equal((await fetch()).content, 'ok');
  assert.equal(requests[0].target, `${managerUrl}/api/vault/list`);
  assert.equal(requests[1].target, `${managerUrl}/api/vault/proxy`);
  assert.equal(requests[1].opts.headers['X-Service-Key'], 'test-service');
  assert.equal(JSON.parse(requests[1].body).keyName, key);
  delete tools.config.managerServiceKey;
  assert.ok((await list()).error);
  assert.ok((await fetch()).error);
  assert.equal(requests.length, 2);
  assert.equal(fs.existsSync(path.join(tools.config.dataDir, 'vault')), false);
});

test('blank origin allows any public HTTPS origin while still blocking private/non-HTTPS hosts', async t => {
  const { tools, fetch, requests } = setup(t);
  openVault(tools.config).put(key, secret, '', { authHeader: 'authorization', authPrefix: 'Key' });
  const r1 = await fetch({ url: 'https://queue.fal.run/mirelo-ai/sfx2.0/video-to-audio', method: 'POST', body: { ok: 1 } });
  const r2 = await fetch({ url: 'https://other.example.test/v1/items', method: 'GET' });
  assert.equal(r1.proxied, true);
  assert.equal(r2.proxied, true);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].opts.headers.authorization, `Key ${secret}`);
  assert.equal(requests[1].opts.headers.authorization, `Key ${secret}`);
  for (const blocked of ['http://queue.fal.run/test', 'https://127.0.0.1/test', 'https://169.254.169.254/latest', 'https://metadata.google.internal/']) {
    assert.ok((await fetch({ url: blocked })).error, blocked);
  }
  assert.equal(requests.length, 2);
});

test('custom authHeader and authPrefix (Key auth and xi-api-key) plus Key base64 echo blocking', async t => {
  const { tools, fetch, requests, reply } = setup(t);
  const vault = openVault(tools.config);
  const falKey = 'FAL_KEY';
  const falVal = 'dummy-key-val:12345';
  const xiKey = 'XI_API_KEY';
  const xiVal = 'dummy-xi-val-67890';
  vault.put(falKey, falVal, origin, { authHeader: 'authorization', authPrefix: 'Key' });
  vault.put(xiKey, xiVal, origin, { authHeader: 'xi-api-key', authPrefix: '' });

  const falRes = await fetch({ credential: falKey, method: 'POST', body: { prompt: 'sfx' } });
  assert.equal(falRes.proxied, true);
  assert.equal(requests[0].opts.headers.authorization, `Key ${falVal}`);

  const xiRes = await fetch({ credential: xiKey, method: 'GET' });
  assert.equal(xiRes.proxied, true);
  assert.equal(requests[1].opts.headers['xi-api-key'], xiVal);
  assert.equal(requests[1].opts.headers.authorization, undefined);

  // Echoing base64 or base64url of "Key <secret>" must be withheld.
  for (const enc of ['base64', 'base64url']) {
    reply.chunks = [JSON.stringify({ leaked: Buffer.from(`Key ${falVal}`).toString(enc) })];
    const blocked = await fetch({ credential: falKey });
    assert.equal(blocked.error, 'Vault response withheld');
  }
});

test('fileFields data_uri encodes workspace file into JSON POST body without mutating input', async t => {
  const { tools, fetch, requests } = setup(t);
  openVault(tools.config).put(key, secret, origin);
  fs.mkdirSync(tools.config.workspacePath, { recursive: true });
  const videoPath = path.join(tools.config.workspacePath, 'clip.mp4');
  const videoBytes = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]);
  fs.writeFileSync(videoPath, videoBytes);

  const originalBody = { duration: 6.12, prompt: 'whoosh' };
  const result = await fetch({
    method: 'POST',
    body: originalBody,
    fileFields: { video_url: { path: videoPath, format: 'data_uri' } },
  });
  assert.equal(result.proxied, true);
  assert.equal('video_url' in originalBody, false);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].opts.headers['content-type'], 'application/json');
  const sent = JSON.parse(requests[0].body);
  assert.equal(sent.duration, 6.12);
  assert.equal(sent.prompt, 'whoosh');
  assert.equal(sent.video_url, `data:video/mp4;base64,${videoBytes.toString('base64')}`);
  assert.equal(requests[0].opts.headers['content-length'], Buffer.byteLength(requests[0].body));
});

test('bodyFile uploads raw bytes with Content-Type and Content-Length', async t => {
  const { tools, fetch, requests } = setup(t);
  openVault(tools.config).put(key, secret, origin);
  fs.mkdirSync(tools.config.workspacePath, { recursive: true });

  const binPath = path.join(tools.config.workspacePath, 'audio.wav');
  const binBytes = Buffer.from([0x52, 0x49, 0x46, 0x46, 0x01, 0x02, 0x03, 0x04]);
  fs.writeFileSync(binPath, binBytes);

  const res1 = await fetch({ method: 'PUT', bodyFile: binPath });
  assert.equal(res1.proxied, true);
  assert.equal(requests[0].opts.headers['content-type'], 'application/octet-stream');
  assert.equal(requests[0].opts.headers['content-length'], binBytes.length);
  assert.ok(Buffer.isBuffer(requests[0].body));
  assert.deepEqual(requests[0].body, binBytes);

  const jsonPath = path.join(tools.config.workspacePath, 'payload.json');
  const jsonBytes = Buffer.from('{"hello":"world"}');
  fs.writeFileSync(jsonPath, jsonBytes);

  const res2 = await fetch({ method: 'POST', bodyFile: jsonPath });
  assert.equal(res2.proxied, true);
  assert.equal(requests[1].opts.headers['content-type'], 'application/json');
  assert.equal(requests[1].opts.headers['content-length'], jsonBytes.length);
  assert.deepEqual(requests[1].body, jsonBytes);

  // Reject combining body + bodyFile, or using GET with bodyFile.
  assert.ok((await fetch({ method: 'POST', body: { a: 1 }, bodyFile: binPath })).error);
  assert.ok((await fetch({ method: 'GET', bodyFile: binPath })).error);
});

test('saveTo writes binary response atomically into workspace and withholds secret echoes', async t => {
  const { tools, fetch, reply } = setup(t);
  openVault(tools.config).put(key, secret, origin);
  fs.mkdirSync(tools.config.workspacePath, { recursive: true });

  const wavBytes = Buffer.from([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45]);
  reply.contentType = 'audio/wav';
  reply.chunks = [wavBytes.subarray(0, 5), wavBytes.subarray(5)];

  const dest = path.join(tools.config.workspacePath, 'nested', 'out.wav');
  const saved = await fetch({ saveTo: dest });
  const expectedPath = path.join(fs.realpathSync(tools.config.workspacePath), 'nested', 'out.wav');
  assert.deepEqual(saved, {
    savedTo: expectedPath,
    bytes: wavBytes.length,
    contentType: 'audio/wav',
    url: input.url,
    proxied: true,
  });
  assert.deepEqual(fs.readFileSync(expectedPath), wavBytes);
  // No temp files left behind.
  const entries = fs.readdirSync(path.dirname(expectedPath));
  assert.deepEqual(entries, ['out.wav']);

  // Response echoing secret must NOT publish file to disk.
  const leakedDest = path.join(tools.config.workspacePath, 'nested', 'leaked.bin');
  reply.chunks = [Buffer.from('prefix-'), Buffer.from(secret), Buffer.from('-suffix')];
  const withheld = await fetch({ saveTo: leakedDest });
  assert.equal(withheld.error, 'Vault response withheld');
  assert.equal(fs.existsSync(leakedDest), false);
});

test('rejects path traversal and symlink escapes for bodyFile, fileFields, and saveTo', async t => {
  const { tools, fetch, requests } = setup(t);
  openVault(tools.config).put(key, secret, origin);
  fs.mkdirSync(tools.config.workspacePath, { recursive: true });

  const outsideFile = path.join(tools.config.dataDir, 'secret-outside.txt');
  fs.writeFileSync(outsideFile, 'do-not-read');
  const outsideDir = path.join(tools.config.dataDir, 'outside-dir');
  fs.mkdirSync(outsideDir, { recursive: true });

  const fileLink = path.join(tools.config.workspacePath, 'escape-file.txt');
  fs.symlinkSync(outsideFile, fileLink);
  const dirLink = path.join(tools.config.workspacePath, 'escape-dir');
  fs.symlinkSync(outsideDir, dirLink);

  const traversalRead = path.join(tools.config.workspacePath, '..', 'secret-outside.txt');
  const vaultKeyPath = path.join(tools.config.dataDir, 'vault', 'keys', 'installation.key');

  for (const badPath of [vaultKeyPath, '/data/vault/keys/installation.key', traversalRead, fileLink, path.join(dirLink, 'a.txt')]) {
    assert.ok((await fetch({ method: 'POST', bodyFile: badPath })).error, `bodyFile should reject ${badPath}`);
    assert.ok((await fetch({
      method: 'POST',
      fileFields: { f: { path: badPath, format: 'utf8' } },
    })).error, `fileFields should reject ${badPath}`);
  }

  const traversalWrite = path.join(tools.config.workspacePath, '..', 'pwned.bin');
  const symlinkDest = path.join(tools.config.workspacePath, 'link-dest.bin');
  fs.symlinkSync(path.join(outsideDir, 'target.bin'), symlinkDest);

  for (const badDest of [
    '/data/vault/keys/installation.key',
    traversalWrite,
    path.join(dirLink, 'escaped.bin'),
    symlinkDest,
    tools.config.workspacePath,
  ]) {
    assert.ok((await fetch({ saveTo: badDest })).error, `saveTo should reject ${badDest}`);
  }
  assert.equal(requests.length, 0);
  assert.equal(fs.existsSync(traversalWrite), false);
  assert.equal(fs.existsSync(path.join(outsideDir, 'escaped.bin')), false);
});
