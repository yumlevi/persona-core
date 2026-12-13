'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomBytes, createCipheriv } = require('node:crypto');
const root = fs.existsSync(path.join(__dirname, '../../src/vault.js')) ? '../../src' : '../..';
const { standalone, openVault } = require(`${root}/vault`);

// node --test isolates this file in its own process. No live config or keys.
const managerEnv = ['', 'PERSONA_', 'SPORE_'].flatMap(prefix =>
  ['MANAGER_URL', 'MANAGER_SERVICE_KEY'].map(name => prefix + name));
for (const name of managerEnv) delete process.env[name];
const origin = 'https://api.example.test';
const name = 'API_KEY_1';
const fake = 'only a test fixture ☀';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'persona-vault-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = { dataDir: path.join(dir, 'data'), workspacePath: path.join(dir, 'workspace') };
  const root = path.join(config.dataDir, 'vault');
  return { config, root, db: path.join(root, 'db/credentials.enc'), key: path.join(root, 'keys/installation.key') };
}

test('omitted and blank origins allow any valid HTTPS origin while still rejecting non-HTTPS origins', t => {
  const { config } = fixture(t);
  const vault = openVault(config);
  vault.put(name, fake, origin);
  for (const blank of ['', undefined, '   ']) {
    vault.put(name, fake, blank);
    const reopened = openVault(config);
    assert.equal(reopened.list()[0].origin, '');
    for (const target of [origin, 'https://elsewhere.test', 'https://queue.fal.run']) {
      assert.equal(reopened.get(name, target), fake);
      assert.deepEqual(reopened.getRecord(name, target), {
        value: fake,
        authHeader: 'authorization',
        authPrefix: 'Bearer',
        origin: '',
        name,
      });
    }
    for (const invalid of ['', undefined, 'http://api.example.test', 'https://elsewhere.test/path']) {
      assert.equal(reopened.get(name, invalid), null);
      assert.equal(reopened.getRecord(name, invalid), null);
    }
  }
});

test('synchronous metadata-only API, canonical roundtrip, live handles, rotation and deletion', t => {
  const { config, db } = fixture(t);
  const first = openVault(config);
  assert.deepEqual(first.list(), []);
  const before = Date.now();
  const entry = first.put(name, fake, 'HTTPS://API.example.test:443');
  assert.deepEqual(entry, { name, origin, authHeader: 'authorization', authPrefix: 'Bearer', updatedAt: entry.updatedAt });
  assert.ok(Number.isSafeInteger(entry.updatedAt) && entry.updatedAt >= before && entry.updatedAt <= Date.now());
  const encrypted = fs.readFileSync(db);
  for (const text of [name, fake, origin]) assert.equal(encrypted.includes(text), false);
  const second = openVault(config);
  assert.deepEqual(second.list(), [entry]);
  assert.equal(second.get(name, origin), fake);
  assert.equal(second.get(name, 'https://API.example.test:443'), fake);
  for (const other of [origin + ':8443', origin + '.other.test', 'https://example.test', 'https://sub.api.example.test']) {
    assert.equal(first.get(name, other), null);
  }
  second.put(name, fake, origin);
  assert.ok(!fs.readFileSync(db).subarray(0, 12).equals(encrypted.subarray(0, 12)));
  const next = second.put(name, 'replacement', origin + ':8443');
  assert.deepEqual(first.list(), [next]);
  assert.equal(first.get(name, origin), null);
  assert.equal(first.get(name, next.origin), 'replacement');
  first.put('_OTHER2', 'another fixture', origin);
  assert.equal(second.remove(name), true);
  assert.equal(second.remove(name), false);
  assert.equal(openVault(config).get(name, next.origin), null);
  assert.equal(first.get('_OTHER2', origin), 'another fixture');
  assert.equal(first.remove('_OTHER2'), true);
  assert.deepEqual(openVault(config).list(), []);
});

test('reject invalid names, values, and non-origin URLs even before URL normalization', t => {
  const vault = openVault(fixture(t).config);
  vault.put(name, fake, origin);
  for (const invalid of ['', 'lower', '9NUMBER', 'A=B', 'ABC-D', 'A\n', null, [name]]) {
    assert.throws(() => vault.put(invalid, fake, origin), TypeError);
    assert.throws(() => vault.remove(invalid), TypeError);
    assert.equal(vault.get(invalid, origin), null);
  }
  for (const value of ['', null, 10, {}]) assert.throws(() => vault.put(name, value, origin), TypeError);
  for (const invalid of [{}, 'http://api.example.test', 'https://', 'https://@api.example.test',
    'https://user:pass@api.example.test', 'https:///api.example.test', 'https://api.\nexample.test',
    ...['/', '/v1', '/..', '/%2e', '?', '#', '?query', '#frag', '\\', ':', ':99999', ' '].map(s => origin + s)]) {
    assert.throws(() => vault.put(name, fake, invalid), TypeError);
    assert.equal(vault.get(name, invalid), null);
  }
  assert.equal(vault.get(name, origin), fake);
});

test('managed or partially configured manager disables access before filesystem initialization', t => {
  const { config } = fixture(t);
  assert.equal(standalone(config), true);
  for (const field of ['managerUrl', 'managerServiceKey']) {
    const managed = { ...config, [field]: 'fixture' };
    assert.equal(standalone(managed), false);
    assert.throws(() => openVault(managed), /managed/);
  }
  for (const field of managerEnv) {
    process.env[field] = 'fixture';
    try {
      assert.equal(standalone(config), false);
      assert.throws(() => openVault(config), /managed/);
    } finally { delete process.env[field]; }
  }
  assert.equal(fs.existsSync(config.dataDir), false);
  const vault = openVault(config);
  vault.put(name, fake, origin);
  config.managerUrl = 'fixture';
  assert.throws(() => vault.get(name, origin), /managed/);
});

test('private permissions, separate key, workspace and symlink rejection', t => {
  const { config, root, key, db } = fixture(t);
  assert.throws(() => openVault({ ...config, dataDir: path.join(config.workspacePath, 'data') }), /workspace/);
  assert.equal(fs.existsSync(config.workspacePath), false);
  const actualWorkspace = config.workspacePath + '-target';
  fs.mkdirSync(actualWorkspace);
  fs.symlinkSync(actualWorkspace, config.workspacePath);
  assert.throws(() => openVault({ ...config, dataDir: actualWorkspace }), /workspace/);
  const vault = openVault(config);
  vault.put(name, fake, origin);
  assert.notEqual(path.dirname(db), path.dirname(key));
  assert.equal(fs.statSync(key).size, 32);
  for (const dir of [root, path.dirname(db), path.dirname(key)]) assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  for (const file of [key, db]) {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    fs.chmodSync(file, 0o644);
    assert.throws(() => openVault(config), /permissions/);
    fs.chmodSync(file, 0o600);
  }
  fs.renameSync(key, key + '.moved');
  fs.symlinkSync(key + '.moved', key);
  assert.throws(() => vault.list(), /permissions/);
});

test('modified IV, tag, ciphertext, or truncated store blocks reads, writes, and reopen', t => {
  const { config, db } = fixture(t);
  const vault = openVault(config);
  vault.put(name, fake, origin);
  const original = fs.readFileSync(db);
  for (const i of [0, 12, 28, original.length - 1, -1]) {
    const damaged = i < 0 ? Buffer.alloc(0) : Buffer.from(original);
    if (i >= 0) damaged[i] ^= 1;
    fs.writeFileSync(db, damaged);
    assert.throws(() => vault.get(name, origin), /authentication/);
    assert.throws(() => vault.list(), /authentication/);
    assert.throws(() => vault.put(name, fake, origin), /authentication/);
    assert.throws(() => vault.remove(name), /authentication/);
    assert.throws(() => openVault(config), /authentication/);
    assert.ok(fs.readFileSync(db).equals(damaged));
  }
});

test('missing or wrong key and missing database are never silently replaced', t => {
  const { config, key, db } = fixture(t);
  const vault = openVault(config);
  vault.put(name, fake, origin);
  const bytes = fs.readFileSync(db);
  fs.renameSync(key, key + '.saved');
  assert.throws(() => openVault(config));
  assert.throws(() => vault.get(name, origin));
  assert.equal(fs.existsSync(key), false);
  for (const size of [32, 31, 0]) {
    fs.writeFileSync(key, randomBytes(size), { mode: 0o600 });
    assert.throws(() => openVault(config), /authentication/);
    assert.throws(() => vault.put(name, fake, origin), /authentication/);
    assert.ok(fs.readFileSync(db).equals(bytes));
  }
  fs.renameSync(key + '.saved', key);
  assert.equal(openVault(config).get(name, origin), fake);
  fs.unlinkSync(db);
  assert.throws(() => openVault(config));
  assert.equal(fs.existsSync(db), false);
});

function sealRaw(keyBytes, entries) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', keyBytes, iv);
  cipher.setAAD(Buffer.from('persona:standalone-vault:v1'));
  const data = cipher.update(JSON.stringify(entries), 'utf8');
  const tail = cipher.final();
  return Buffer.concat([iv, cipher.getAuthTag(), data, tail]);
}

test('backward-compatible unseal of legacy v1 entries and strict validation on corrupt auth fields', t => {
  const { config, key, db } = fixture(t);
  openVault(config);
  const keyBytes = fs.readFileSync(key);
  const legacyEntry = { name: 'FAL_KEY', origin: 'https://fal.run', updatedAt: 1700000000000, value: 'fal-secret-123' };
  fs.writeFileSync(db, sealRaw(keyBytes, [legacyEntry]), { mode: 0o600 });

  const vault = openVault(config);
  assert.deepEqual(vault.list(), [{
    name: 'FAL_KEY',
    origin: 'https://fal.run',
    authHeader: 'authorization',
    authPrefix: 'Bearer',
    updatedAt: 1700000000000,
  }]);
  assert.equal(vault.get('FAL_KEY', 'https://fal.run'), 'fal-secret-123');
  assert.deepEqual(vault.getRecord('FAL_KEY', 'https://fal.run'), {
    value: 'fal-secret-123',
    authHeader: 'authorization',
    authPrefix: 'Bearer',
    origin: 'https://fal.run',
    name: 'FAL_KEY',
  });

  // Corrupt/invalid authHeader or authPrefix in sealed DB must fail closed.
  for (const bad of [
    { ...legacyEntry, authHeader: 'host', authPrefix: '' },
    { ...legacyEntry, authHeader: 'X-Api-Key', authPrefix: '' },
    { ...legacyEntry, authHeader: 'bad header', authPrefix: '' },
    { ...legacyEntry, authHeader: 123, authPrefix: '' },
    { ...legacyEntry, authHeader: 'authorization', authPrefix: 'Bearer ' },
    { ...legacyEntry, authHeader: 'authorization', authPrefix: 'a'.repeat(33) },
    { ...legacyEntry, authHeader: 'authorization', authPrefix: 'bad prefix' },
    { ...legacyEntry, authHeader: 'authorization', authPrefix: null },
  ]) {
    fs.writeFileSync(db, sealRaw(keyBytes, [bad]), { mode: 0o600 });
    assert.throws(() => openVault(config), /authentication/);
  }
});

test('put supports custom authHeader/authPrefix and rejects invalid or forbidden values', t => {
  const { config } = fixture(t);
  const vault = openVault(config);

  const fal = vault.put('FAL_KEY', 'fal-secret', 'https://fal.run', { authHeader: 'Authorization', authPrefix: 'Key' });
  assert.deepEqual(fal, {
    name: 'FAL_KEY',
    origin: 'https://fal.run',
    authHeader: 'authorization',
    authPrefix: 'Key',
    updatedAt: fal.updatedAt,
  });

  // Custom header with omitted authPrefix defaults to '' (raw value).
  const xi = vault.put('ELEVEN_KEY', 'xi-secret', 'https://api.elevenlabs.io', { authHeader: '  XI-API-Key  ' });
  assert.deepEqual(xi, {
    name: 'ELEVEN_KEY',
    origin: 'https://api.elevenlabs.io',
    authHeader: 'xi-api-key',
    authPrefix: '',
    updatedAt: xi.updatedAt,
  });

  // Authorization header with explicit empty prefix.
  const rawAuth = vault.put('RAW_AUTH', 'raw-secret', origin, { authPrefix: '' });
  assert.equal(rawAuth.authHeader, 'authorization');
  assert.equal(rawAuth.authPrefix, '');

  // Null/undefined authOpts defaults to authorization/Bearer.
  const defNull = vault.put('DEF_NULL', 'secret', origin, null);
  assert.equal(defNull.authHeader, 'authorization');
  assert.equal(defNull.authPrefix, 'Bearer');

  // Reopen and verify persistence.
  const reopened = openVault(config);
  assert.deepEqual(reopened.getRecord('FAL_KEY', 'HTTPS://FAL.RUN:443'), {
    value: 'fal-secret',
    authHeader: 'authorization',
    authPrefix: 'Key',
    origin: 'https://fal.run',
    name: 'FAL_KEY',
  });
  assert.deepEqual(reopened.getRecord('ELEVEN_KEY', 'https://api.elevenlabs.io'), {
    value: 'xi-secret',
    authHeader: 'xi-api-key',
    authPrefix: '',
    origin: 'https://api.elevenlabs.io',
    name: 'ELEVEN_KEY',
  });

  // Forbidden headers.
  for (const forbidden of [
    'host', 'HOST', 'content-length', 'transfer-encoding', 'connection', 'upgrade',
    'te', 'trailer', 'keep-alive', 'proxy-connection', 'content-type', 'cookie',
    'origin', 'referer', 'accept', 'accept-encoding', 'user-agent', 'forwarded',
    'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto',
  ]) {
    assert.throws(() => vault.put(name, fake, origin, { authHeader: forbidden }), TypeError);
  }

  // Invalid headers.
  for (const invalidHeader of ['', '   ', '-x-key', 'x_api_key', 'x api key', 'x-key\r\n', 'a'.repeat(65), 123, null]) {
    assert.throws(() => vault.put(name, fake, origin, { authHeader: invalidHeader }), TypeError);
  }

  // Invalid prefixes.
  for (const invalidPrefix of ['Bearer Token', 'Bearer\n', 'a'.repeat(33), 'bad:prefix', 'bad/prefix', 123, null]) {
    assert.throws(() => vault.put(name, fake, origin, { authPrefix: invalidPrefix }), TypeError);
  }

  // Invalid authOpts containers.
  for (const badOpts of ['authorization', 42, []]) {
    assert.throws(() => vault.put(name, fake, origin, badOpts), TypeError);
  }
});

test('updateMeta updates origin and auth without changing secret and returns null for missing key', t => {
  const { config, db } = fixture(t);
  const vault = openVault(config);
  vault.put(name, fake, origin);

  // Missing key returns null and does NOT rewrite DB.
  const beforeMissing = fs.readFileSync(db);
  assert.equal(vault.updateMeta('MISSING_KEY', { authHeader: 'x-api-key', authPrefix: '' }), null);
  assert.ok(fs.readFileSync(db).equals(beforeMissing));

  // Invalid name throws TypeError.
  for (const invalid of ['', 'lower', '9BAD', null]) {
    assert.throws(() => vault.updateMeta(invalid, { authPrefix: 'Token' }), TypeError);
  }

  // Invalid patch fields throw TypeError without mutating existing entry.
  assert.throws(() => vault.updateMeta(name, null), TypeError);
  assert.throws(() => vault.updateMeta(name, []), TypeError);
  assert.throws(() => vault.updateMeta(name, { origin: 'http://insecure.test' }), TypeError);
  assert.throws(() => vault.updateMeta(name, { authHeader: 'cookie' }), TypeError);
  assert.throws(() => vault.updateMeta(name, { authPrefix: 'bad prefix' }), TypeError);

  // Update only authPrefix, preserving origin, authHeader, and secret.
  const m1 = vault.updateMeta(name, { authPrefix: 'Key' });
  assert.equal('value' in m1, false);
  assert.deepEqual(m1, {
    name,
    origin,
    authHeader: 'authorization',
    authPrefix: 'Key',
    updatedAt: m1.updatedAt,
  });
  assert.equal(vault.get(name, origin), fake);

  // Update origin and authHeader + authPrefix.
  const nextOrigin = 'https://new.example.test:8443';
  const m2 = vault.updateMeta(name, { origin: 'HTTPS://NEW.EXAMPLE.TEST:8443', authHeader: 'X-API-Key', authPrefix: '' });
  assert.deepEqual(m2, {
    name,
    origin: nextOrigin,
    authHeader: 'x-api-key',
    authPrefix: '',
    updatedAt: m2.updatedAt,
  });
  assert.equal(vault.get(name, origin), null);
  assert.equal(vault.get(name, nextOrigin), fake);
  assert.deepEqual(openVault(config).getRecord(name, nextOrigin), {
    value: fake,
    authHeader: 'x-api-key',
    authPrefix: '',
    origin: nextOrigin,
    name,
  });

  // Clearing origin to blank allows any valid HTTPS origin without altering secret or auth fields.
  const m3 = vault.updateMeta(name, { origin: '   ' });
  assert.equal(m3.origin, '');
  assert.equal(m3.authHeader, 'x-api-key');
  assert.equal(m3.authPrefix, '');
  assert.equal(vault.get(name, nextOrigin), fake);
  assert.equal(vault.get(name, 'https://another.example.test'), fake);
  assert.deepEqual(vault.getRecord(name, nextOrigin), {
    value: fake,
    authHeader: 'x-api-key',
    authPrefix: '',
    origin: '',
    name,
  });
  assert.equal(vault.get(name, 'http://insecure.example.test'), null);
});

test('getRecord enforces exact canonical HTTPS origin matching and valid inputs', t => {
  const { config } = fixture(t);
  const vault = openVault(config);
  vault.put(name, fake, 'HTTPS://API.example.test:443', { authHeader: 'x-api-key', authPrefix: 'Token' });

  assert.deepEqual(vault.getRecord(name, origin), {
    value: fake,
    authHeader: 'x-api-key',
    authPrefix: 'Token',
    origin,
    name,
  });
  assert.deepEqual(vault.getRecord(name, 'HTTPS://API.EXAMPLE.TEST:443'), {
    value: fake,
    authHeader: 'x-api-key',
    authPrefix: 'Token',
    origin,
    name,
  });

  // Non-matching origins, non-HTTPS, paths, invalid names return null.
  for (const badOrigin of [
    '', undefined, null, 'http://api.example.test', origin + ':8443',
    origin + '/v1', origin + '/', 'https://sub.api.example.test', 'https://other.test',
  ]) {
    assert.equal(vault.getRecord(name, badOrigin), null);
  }
  for (const badName of ['', 'lower', 'MISSING', null]) {
    assert.equal(vault.getRecord(badName, origin), null);
  }
});
