'use strict';

// Server-only standalone credential store. Back up the installation key
// separately from db/. A copy of the entire data volume contains both.
const fs = require('node:fs');
const path = require('node:path');
const { createCipheriv, createDecipheriv, randomBytes } = require('node:crypto');

const KEY = 'keys/installation.key';
const DB = 'db/credentials.enc';
const AAD = Buffer.from('persona:standalone-vault:v1');

const FORBIDDEN_AUTH_HEADERS = new Set([
  'host', 'content-length', 'transfer-encoding', 'connection', 'upgrade', 'te',
  'trailer', 'keep-alive', 'proxy-connection', 'content-type', 'cookie', 'origin',
  'referer', 'accept', 'accept-encoding', 'user-agent', 'forwarded',
  'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto',
]);

function standalone(config = {}) {
  return !(config.managerUrl || config.managerServiceKey ||
    process.env.MANAGER_URL || process.env.MANAGER_SERVICE_KEY ||
    process.env.PERSONA_MANAGER_URL || process.env.PERSONA_MANAGER_SERVICE_KEY ||
    process.env.SPORE_MANAGER_URL || process.env.SPORE_MANAGER_SERVICE_KEY);
}

function requireStandalone(config) {
  if (!standalone(config)) throw new Error('Local vault disabled in managed mode');
}

function validName(name) {
  return typeof name === 'string' && /^[A-Z_][A-Z0-9_]*$/.test(name);
}

function normalizeAuthHeader(input) {
  if (typeof input !== 'string' || /[\x00-\x1f\x7f]/.test(input)) return null;
  const normalized = input.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(normalized)) return null;
  if (FORBIDDEN_AUTH_HEADERS.has(normalized)) return null;
  return normalized;
}

function normalizeAuthPrefix(input) {
  if (typeof input !== 'string' || /[\x00-\x1f\x7f]/.test(input)) return null;
  const normalized = input.trim();
  if (!/^[A-Za-z0-9._-]{0,32}$/.test(normalized)) return null;
  return normalized;
}

function resolvePutAuth(authOpts) {
  if (authOpts !== undefined && authOpts !== null && (typeof authOpts !== 'object' || Array.isArray(authOpts))) {
    throw new TypeError('Invalid auth options');
  }
  const opts = authOpts || {};
  let authHeader = 'authorization';
  if (opts.authHeader !== undefined) {
    authHeader = normalizeAuthHeader(opts.authHeader);
    if (!authHeader) throw new TypeError('Invalid or forbidden auth header');
  }
  let authPrefix;
  if (opts.authPrefix !== undefined) {
    authPrefix = normalizeAuthPrefix(opts.authPrefix);
    if (authPrefix === null) throw new TypeError('Invalid auth prefix');
  } else {
    authPrefix = authHeader === 'authorization' ? 'Bearer' : '';
  }
  return { authHeader, authPrefix };
}

function httpsOrigin(input) {
  // Validate the raw authority first: URL alone normalizes away dot paths,
  // empty userinfo, empty query/fragment delimiters, and some whitespace.
  if (typeof input !== 'string' || !/^https:\/\/[^/@?#\\\s\x00-\x1f\x7f]+$/i.test(input) || input.endsWith(':')) return null;
  try { return new URL(input).origin; } catch { return null; }
}

function metadata({ name, origin, authHeader, authPrefix, updatedAt }) {
  return { name, origin, authHeader, authPrefix, updatedAt };
}

// Seal the entire small collection, including metadata and membership, under
// one GCM tag. Layout: 12-byte random IV | 16-byte tag | encrypted JSON.
function seal(key, entries) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(AAD);
  const data = cipher.update(JSON.stringify(entries), 'utf8');
  const tail = cipher.final();
  return Buffer.concat([iv, cipher.getAuthTag(), data, tail]);
}

function unseal(key, bytes) {
  try {
    const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12), { authTagLength: 16 });
    cipher.setAAD(AAD);
    cipher.setAuthTag(bytes.subarray(12, 28));
    const plaintext = Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]);
    const entries = JSON.parse(plaintext.toString('utf8'));
    if (!Array.isArray(entries)) throw new Error();
    const names = new Set();
    const normalized = [];
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error();
      const { name, origin, updatedAt, value } = entry;
      if (!validName(name) || names.has(name) || (origin !== '' && (!origin || httpsOrigin(origin) !== origin)) ||
          !Number.isSafeInteger(updatedAt) || typeof value !== 'string' || !value) throw new Error();
      let authHeader;
      if (entry.authHeader === undefined) {
        authHeader = 'authorization';
      } else {
        authHeader = normalizeAuthHeader(entry.authHeader);
        if (!authHeader || authHeader !== entry.authHeader) throw new Error();
      }
      let authPrefix;
      if (entry.authPrefix === undefined) {
        authPrefix = authHeader === 'authorization' ? 'Bearer' : '';
      } else {
        authPrefix = normalizeAuthPrefix(entry.authPrefix);
        if (authPrefix === null || authPrefix !== entry.authPrefix) throw new Error();
      }
      names.add(name);
      normalized.push({ name, origin, authHeader, authPrefix, updatedAt, value });
    }
    return normalized;
  } catch { /* Do not expose input or a JSON parser's plaintext excerpt. */ }
  throw new Error('Vault authentication failed or storage is corrupt');
}

function requirePrivate(file, directory = false) {
  const s = fs.lstatSync(file);
  if ((directory ? !s.isDirectory() : !s.isFile() || s.nlink !== 1) ||
      (s.mode & 0o777) !== (directory ? 0o700 : 0o600) ||
      (process.geteuid && s.uid !== process.geteuid())) {
    throw new Error('Unsafe vault path or permissions');
  }
}

function syncDir(dir) {
  const fd = fs.openSync(dir, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function createPrivate(file, bytes) {
  fs.writeFileSync(file, bytes, { flag: 'wx', mode: 0o600, flush: true });
}

function initialize(root) {
  // Publish a complete, nonempty directory in one rename. Never generate a
  // replacement key (or an empty database) for an existing installation.
  if (fs.lstatSync(root, { throwIfNoEntry: false })) return;
  const stage = fs.mkdtempSync(root + '.init-');
  const key = randomBytes(32);
  try {
    for (const dir of ['keys', 'db']) fs.mkdirSync(path.join(stage, dir), { mode: 0o700 });
    createPrivate(path.join(stage, KEY), key);
    createPrivate(path.join(stage, DB), seal(key, []));
    syncDir(path.join(stage, 'keys'));
    syncDir(path.join(stage, 'db'));
    syncDir(stage);
    try {
      fs.renameSync(stage, root);
    } catch (error) {
      // Another process may have initialized first. Verify its files below.
      if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error;
    }
    syncDir(path.dirname(root));
  } finally {
    key.fill(0);
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

function replaceDatabase(file, bytes) {
  const tmp = file + '.' + randomBytes(16).toString('hex');
  try {
    createPrivate(tmp, bytes);
    fs.renameSync(tmp, file);
    syncDir(path.dirname(file));
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function vaultRoot(config) {
  const data = path.resolve(config.dataDir || '/data');
  const workspaces = new Set(['/workspace', path.resolve(config.workspacePath || path.join(__dirname, 'workspace'))]);
  for (const base of [...workspaces]) {
    if (fs.lstatSync(base, { throwIfNoEntry: false })) workspaces.add(fs.realpathSync(base));
  }
  function check(dir) {
    for (const base of workspaces) {
      if (base === path.parse(base).root || dir === base || dir.startsWith(base + path.sep)) {
        throw new Error('Vault must be outside workspace');
      }
    }
  }
  check(path.join(data, 'vault'));
  fs.mkdirSync(data, { recursive: true, mode: 0o700 });
  const root = path.join(fs.realpathSync(data), 'vault');
  check(root);
  return root;
}

function openVault(config = {}) {
  requireStandalone(config);
  const root = vaultRoot(config);
  initialize(root);
  const keyFile = path.join(root, KEY);
  const dbFile = path.join(root, DB);
  const lock = path.join(root, 'writing');

  // No cached secrets or stale snapshots, even with multiple server handles.
  // An interrupted writer leaves a fail-closed lock; remove it only offline.
  function access(operation, write = false) {
    requireStandalone(config);
    requirePrivate(root, true);
    requirePrivate(path.dirname(keyFile), true);
    requirePrivate(path.dirname(dbFile), true);
    if (write) fs.mkdirSync(lock, { mode: 0o700 });
    let key;
    try {
      requirePrivate(keyFile);
      requirePrivate(dbFile);
      key = fs.readFileSync(keyFile);
      const entries = unseal(key, fs.readFileSync(dbFile));
      const result = operation(entries);
      if (write && result !== false && result !== null) replaceDatabase(dbFile, seal(key, entries));
      return result;
    } finally {
      key?.fill(0);
      if (write) fs.rmdirSync(lock);
    }
  }

  access(() => {}); // Authenticate before handing out a handle, even if empty.
  return {
    list() { return access(entries => entries.map(metadata)); },
    put(name, value, origin, authOpts) {
      if (!validName(name)) throw new TypeError('Invalid credential name');
      if (typeof value !== 'string' || !value) throw new TypeError('Credential value required');
      const unrestricted = origin === undefined || (typeof origin === 'string' && !origin.trim());
      const canonical = unrestricted ? '' : httpsOrigin(origin);
      if (!unrestricted && !canonical) throw new TypeError('Expected an HTTPS origin only');
      const { authHeader, authPrefix } = resolvePutAuth(authOpts);
      return access(entries => {
        const entry = { name, origin: canonical, authHeader, authPrefix, updatedAt: Date.now(), value };
        const i = entries.findIndex(row => row.name === name);
        if (i === -1) entries.push(entry);
        else entries[i] = entry;
        return metadata(entry);
      }, true);
    },
    updateMeta(name, patch = {}) {
      if (!validName(name)) throw new TypeError('Invalid credential name');
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
        throw new TypeError('Invalid metadata update');
      }
      let canonicalOrigin;
      if (patch.origin !== undefined) {
        const unrestricted = typeof patch.origin === 'string' && !patch.origin.trim();
        canonicalOrigin = unrestricted ? '' : httpsOrigin(patch.origin);
        if (!unrestricted && !canonicalOrigin) throw new TypeError('Expected an HTTPS origin only');
      }
      let authHeader;
      if (patch.authHeader !== undefined) {
        authHeader = normalizeAuthHeader(patch.authHeader);
        if (!authHeader) throw new TypeError('Invalid or forbidden auth header');
      }
      let authPrefix;
      if (patch.authPrefix !== undefined) {
        authPrefix = normalizeAuthPrefix(patch.authPrefix);
        if (authPrefix === null) throw new TypeError('Invalid auth prefix');
      }
      return access(entries => {
        const i = entries.findIndex(row => row.name === name);
        if (i === -1) return null;
        const existing = entries[i];
        const next = {
          ...existing,
          origin: canonicalOrigin !== undefined ? canonicalOrigin : existing.origin,
          authHeader: authHeader !== undefined ? authHeader : existing.authHeader,
          authPrefix: authPrefix !== undefined ? authPrefix : existing.authPrefix,
          updatedAt: Date.now(),
        };
        entries[i] = next;
        return metadata(next);
      }, true);
    },
    remove(name) {
      if (!validName(name)) throw new TypeError('Invalid credential name');
      return access(entries => {
        const i = entries.findIndex(row => row.name === name);
        if (i === -1) return false;
        entries.splice(i, 1);
        return true;
      }, true);
    },
    get(name, origin) {
      const canonical = httpsOrigin(origin);
      if (!validName(name) || !canonical) return null;
      return access(entries => entries.find(row => row.name === name && (row.origin === '' || row.origin === canonical))?.value ?? null);
    },
    getRecord(name, origin) {
      const canonical = httpsOrigin(origin);
      if (!validName(name) || !canonical) return null;
      return access(entries => {
        const row = entries.find(item => item.name === name && (item.origin === '' || item.origin === canonical));
        if (!row) return null;
        return {
          value: row.value,
          authHeader: row.authHeader,
          authPrefix: row.authPrefix,
          origin: row.origin,
          name: row.name,
        };
      });
    },
  };
}

module.exports = { standalone, openVault };
