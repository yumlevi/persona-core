'use strict';

const crypto = require('node:crypto');
const dns = require('node:dns');
const fs = require('node:fs');
const https = require('node:https');
const net = require('node:net');
const path = require('node:path');
const { openVault } = require('../vault');

const MAX_INLINE_RESPONSE_BYTES = 1024 * 1024;
const MAX_SAVETO_RESPONSE_BYTES = 128 * 1024 * 1024;
const MAX_BODY_FILE_BYTES = 16 * 1024 * 1024;
const MAX_FILE_FIELDS_RAW_BYTES = 12 * 1024 * 1024;
const MAX_FILE_FIELDS_JSON_BYTES = 18 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 20000;
const FILE_IO_TIMEOUT_MS = 120000;

const VALID_MIME_RE = /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/i;
const MIME_BY_EXT = Object.freeze({
  '.mp4': 'video/mp4',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.pdf': 'application/pdf',
});

function allowed(ctx) {
  return ctx?.userRole === 'creator' || ctx?.userRole === 'admin';
}

function forbidden() {
  return { blocked: true, error: 'Vault access requires a creator or admin.' };
}

function listCredentials(tools, ctx) {
  if (!allowed(ctx)) return forbidden();
  try {
    return {
      keys: openVault(tools.config).list(),
      note: 'Standalone vault metadata only. Use web_fetch with credential at its listed HTTPS origin (or any public HTTPS origin when origin is blank); each key injects its configured auth header and prefix server-side.',
    };
  } catch {
    return { error: 'Standalone vault unavailable' };
  }
}

// Check both URL literals and the actual socket lookup. Never resolve the name
// again between the check and connect. Limit IPv6 to global unicast, excluding
// transition and special-purpose ranges (including IPv4-mapped addresses).
const nonPublic = new net.BlockList();
for (const cidr of [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16',
  '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24', '192.88.99.0/24', '192.168.0.0/16',
  '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/3',
  '2001::/23', '2001:db8::/32', '2002::/16', '3fff::/20',
]) {
  const [ip, prefix] = cidr.split('/');
  nonPublic.addSubnet(ip, Number(prefix), ip.includes(':') ? 'ipv6' : 'ipv4');
}

function publicAddress(ip) {
  const family = net.isIP(ip);
  if (family === 6) return /^[23][a-f0-9]{3}:/i.test(ip) && !nonPublic.check(ip, 'ipv6');
  return family === 4 && !nonPublic.check(ip, 'ipv4');
}

function publicLookup(host, options, callback) {
  dns.lookup(host, { ...options, all: true }, (err, addresses) => {
    if (err || !addresses?.length || addresses.some(a => !publicAddress(a.address))) {
      return callback(new Error('Destination unavailable'));
    }
    if (options.all) return callback(null, addresses);
    callback(null, addresses[0].address, addresses[0].family);
  });
}

function checkedHeaders(extra = {}) {
  const headers = Object.create(null);
  if (!extra || typeof extra !== 'object' || Array.isArray(extra)) return null;
  for (const [name, value] of Object.entries(extra)) {
    // Never accept caller-controlled routing, framing or auth headers.
    if (!/^(accept|content-type|idempotency-key|prefer|openai-(organization|project|beta)|x-github-api-version)$/i.test(name)
        || typeof value !== 'string' || /[^\x20-\x7e]/.test(value)) return null;
    headers[name.toLowerCase()] = value;
  }
  return headers;
}

function secretVariants(secret, authPrefix = 'Bearer') {
  const variants = new Set([
    secret,
    encodeURIComponent(secret),
    JSON.stringify(secret).slice(1, -1),
  ]);
  const authForms = new Set([secret, `Bearer ${secret}`]);
  if (typeof authPrefix === 'string' && authPrefix.length > 0) {
    authForms.add(`${authPrefix} ${secret}`);
  }
  for (const value of authForms) {
    variants.add(Buffer.from(value).toString('base64'));
    variants.add(Buffer.from(value).toString('base64url'));
  }
  return [...variants];
}

function echoesSecret(text, secret, authPrefix = 'Bearer') {
  const variants = secretVariants(secret, authPrefix);
  if (variants.some(v => text.includes(v))) return true;
  // Also check JSON unicode escapes and escaped slashes before truncation.
  return text.replace(/\\u([0-9a-f]{4})|\\\//gi, (_, hex) => hex ? String.fromCharCode(parseInt(hex, 16)) : '/').includes(secret);
}

function bufferEchoesSecret(buf, secret, authPrefix = 'Bearer') {
  const variants = secretVariants(secret, authPrefix);
  for (const v of variants) {
    if (buf.includes(Buffer.from(v, 'utf8'))) return true;
  }
  // Check JSON unicode / escaped-slash forms only if escape sequences appear.
  if (buf.includes(Buffer.from('\\u')) || buf.includes(Buffer.from('\\/'))) {
    const chunkSize = 1024 * 1024;
    const overlap = Math.max(secret.length * 6, 256);
    for (let offset = 0; offset < buf.length; offset += chunkSize) {
      const end = Math.min(buf.length, offset + chunkSize + overlap);
      const slice = buf.subarray(offset, end).toString('latin1');
      if (slice.replace(/\\u([0-9a-f]{4})|\\\//gi, (_, hex) => hex ? String.fromCharCode(parseInt(hex, 16)) : '/').includes(secret)) {
        return true;
      }
      if (end >= buf.length) break;
    }
  }
  return false;
}

function resolveWorkspaceRoot(tools, { createIfMissing = false } = {}) {
  const configured = tools?.config?.workspacePath || '/workspace';
  const resolved = path.resolve(configured);
  if (resolved === path.parse(resolved).root) return null;
  try {
    if (createIfMissing && !fs.lstatSync(resolved, { throwIfNoEntry: false })) {
      fs.mkdirSync(resolved, { recursive: true });
    }
    const real = fs.realpathSync(resolved);
    if (real === path.parse(real).root) return null;
    if (!fs.statSync(real).isDirectory()) return null;
    return real;
  } catch {
    return null;
  }
}

function isInsideWorkspace(targetReal, wsReal) {
  if (!wsReal || wsReal === path.parse(wsReal).root) return false;
  return targetReal === wsReal || targetReal.startsWith(wsReal + path.sep);
}

function resolveWorkspaceReadFile(tools, filePath) {
  if (typeof filePath !== 'string' || !filePath || filePath.includes('\0') || !path.isAbsolute(filePath)) {
    return null;
  }
  const wsReal = resolveWorkspaceRoot(tools);
  if (!wsReal) return null;
  try {
    const real = fs.realpathSync(filePath);
    if (!real.startsWith(wsReal + path.sep)) return null;
    const st = fs.statSync(real);
    if (!st.isFile()) return null;
    return { realPath: real, size: st.size };
  } catch {
    return null;
  }
}

function resolveWorkspaceWriteTarget(tools, filePath) {
  if (typeof filePath !== 'string' || !filePath || filePath.includes('\0') || !path.isAbsolute(filePath)) {
    return null;
  }
  const wsReal = resolveWorkspaceRoot(tools, { createIfMissing: true });
  if (!wsReal) return null;
  const absTarget = path.resolve(filePath);
  const parts = [];
  let cur = absTarget;
  try {
    while (!fs.lstatSync(cur, { throwIfNoEntry: false })) {
      const parent = path.dirname(cur);
      if (parent === cur) return null;
      parts.unshift(path.basename(cur));
      cur = parent;
    }
    if (parts.length === 0) {
      const st = fs.lstatSync(absTarget);
      if (st.isSymbolicLink() || st.isDirectory() || !st.isFile()) return null;
      const parentReal = fs.realpathSync(path.dirname(absTarget));
      if (!isInsideWorkspace(parentReal, wsReal)) return null;
      const finalPath = path.join(parentReal, path.basename(absTarget));
      if (!finalPath.startsWith(wsReal + path.sep)) return null;
      return { wsReal, dir: parentReal, path: finalPath };
    }
    const existingReal = fs.realpathSync(cur);
    if (!isInsideWorkspace(existingReal, wsReal)) return null;
    if (!fs.statSync(existingReal).isDirectory()) return null;
    if (parts.some(p => !p || p === '.' || p === '..')) return null;
    const dir = path.join(existingReal, ...parts.slice(0, -1));
    const finalPath = path.join(existingReal, ...parts);
    if (!isInsideWorkspace(dir, wsReal) || !finalPath.startsWith(wsReal + path.sep)) return null;
    return { wsReal, dir, path: finalPath };
  } catch {
    return null;
  }
}

function writeAtomicWorkspaceFile(saveTarget, buf) {
  fs.mkdirSync(saveTarget.dir, { recursive: true });
  const realDir = fs.realpathSync(saveTarget.dir);
  if (!isInsideWorkspace(realDir, saveTarget.wsReal)) {
    throw new Error('Save path escaped workspace');
  }
  const finalPath = path.join(realDir, path.basename(saveTarget.path));
  if (!finalPath.startsWith(saveTarget.wsReal + path.sep)) {
    throw new Error('Save path escaped workspace');
  }
  const existing = fs.lstatSync(finalPath, { throwIfNoEntry: false });
  if (existing && (existing.isSymbolicLink() || existing.isDirectory() || !existing.isFile())) {
    throw new Error('Unsafe save destination');
  }
  const tmpPath = path.join(realDir, `.vault-fetch-${crypto.randomBytes(12).toString('hex')}.tmp`);
  let renamed = false;
  try {
    fs.writeFileSync(tmpPath, buf, { flag: 'wx', mode: 0o600, flush: true });
    fs.renameSync(tmpPath, finalPath);
    renamed = true;
    return finalPath;
  } finally {
    if (!renamed) {
      try { fs.rmSync(tmpPath, { force: true }); } catch {}
    }
  }
}

function buildRequestPayload(tools, method, body, bodyFile, fileFields, headers) {
  if (body != null && bodyFile != null) {
    return { error: 'Cannot combine body and bodyFile' };
  }
  if (bodyFile != null && fileFields != null) {
    return { error: 'Cannot combine bodyFile and fileFields' };
  }
  if (bodyFile != null) {
    if (method === 'GET') return { error: 'GET does not accept a body' };
    const resolved = resolveWorkspaceReadFile(tools, bodyFile);
    if (!resolved) return { error: 'Invalid workspace file path for bodyFile' };
    if (resolved.size > MAX_BODY_FILE_BYTES) return { error: 'bodyFile exceeds 16 MB limit' };
    const buf = fs.readFileSync(resolved.realPath);
    if (buf.length > MAX_BODY_FILE_BYTES) return { error: 'bodyFile exceeds 16 MB limit' };
    headers['content-type'] ??= resolved.realPath.toLowerCase().endsWith('.json')
      ? 'application/json'
      : 'application/octet-stream';
    headers['content-length'] = buf.length;
    return { payload: buf };
  }
  if (fileFields != null) {
    if (method === 'GET') return { error: 'GET does not accept a body' };
    if (typeof fileFields !== 'object' || Array.isArray(fileFields)) {
      return { error: 'Unsupported vault request options' };
    }
    if (body != null && (typeof body !== 'object' || Array.isArray(body))) {
      return { error: 'fileFields requires body to be an object' };
    }
    const payloadObj = body ? { ...body } : {};
    let totalRawBytes = 0;
    for (const [field, spec] of Object.entries(fileFields)) {
      if (!field || field === '__proto__' || field === 'constructor' || field === 'prototype') {
        return { error: 'Invalid fileFields key' };
      }
      if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
        return { error: 'Invalid fileFields entry' };
      }
      if (!['data_uri', 'base64', 'utf8'].includes(spec.format)) {
        return { error: 'Unsupported fileFields format' };
      }
      const resolved = resolveWorkspaceReadFile(tools, spec.path);
      if (!resolved) return { error: 'Invalid workspace file path for fileFields' };
      if (totalRawBytes + resolved.size > MAX_FILE_FIELDS_RAW_BYTES) {
        return { error: 'fileFields exceed 12 MB raw size limit' };
      }
      const buf = fs.readFileSync(resolved.realPath);
      totalRawBytes += buf.length;
      if (totalRawBytes > MAX_FILE_FIELDS_RAW_BYTES) {
        return { error: 'fileFields exceed 12 MB raw size limit' };
      }
      if (spec.format === 'data_uri') {
        let mime;
        if (spec.mimeType !== undefined) {
          if (typeof spec.mimeType !== 'string' || !VALID_MIME_RE.test(spec.mimeType)) {
            return { error: 'Invalid mimeType for data_uri fileField' };
          }
          mime = spec.mimeType;
        } else {
          mime = MIME_BY_EXT[path.extname(resolved.realPath).toLowerCase()];
          if (!mime) return { error: 'mimeType required for unknown file extension' };
        }
        payloadObj[field] = `data:${mime};base64,${buf.toString('base64')}`;
      } else if (spec.format === 'base64') {
        payloadObj[field] = buf.toString('base64');
      } else {
        payloadObj[field] = buf.toString('utf8');
      }
    }
    const jsonPayload = JSON.stringify(payloadObj);
    const byteLength = Buffer.byteLength(jsonPayload);
    if (byteLength > MAX_FILE_FIELDS_JSON_BYTES) {
      return { error: 'Serialized payload exceeds 18 MB limit' };
    }
    headers['content-type'] ??= 'application/json';
    headers['content-length'] = byteLength;
    return { payload: jsonPayload };
  }
  if (body != null) {
    if (method === 'GET') return { error: 'GET does not accept a body' };
    const jsonPayload = JSON.stringify(body);
    headers['content-type'] ??= 'application/json';
    headers['content-length'] = Buffer.byteLength(jsonPayload);
    return { payload: jsonPayload };
  }
  return { payload: null };
}

function loadCredentialRecord(tools, credential, origin) {
  const vault = openVault(tools.config);
  if (typeof vault.getRecord === 'function') {
    return vault.getRecord(credential, origin);
  }
  const value = vault.get(credential, origin);
  if (!value) return null;
  return { name: credential, origin, authHeader: 'authorization', authPrefix: 'Bearer', value };
}

async function fetchCredential(tools, ctx, input) {
  if (!allowed(ctx)) return forbidden();
  try {
    const {
      url,
      credential,
      method = 'GET',
      body,
      bodyFile,
      fileFields,
      saveTo,
      maxLength = 8000,
    } = input;
    if (typeof url !== 'string' || !/^https:\/\/[^@/?#\\\s]+(?:[/?]|$)/i.test(url) || /[\\\s\x00-\x1f\x7f]/.test(url)) {
      return { error: 'Expected an HTTPS URL without user information' };
    }
    const target = new URL(url);
    const host = target.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
    if (target.protocol !== 'https:' || target.username || target.password || tools._isBlockedHost(host)
        || (net.isIP(host) ? !publicAddress(host) : !host.includes('.') || /\.(local|localhost)$/i.test(host))) {
      return { error: 'Blocked vault destination' };
    }
    const headers = checkedHeaders(input.headers);
    if (!headers || !['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)
        || !Number.isSafeInteger(maxLength) || maxLength < 1) {
      return { error: 'Unsupported vault request options' };
    }

    let saveTarget = null;
    if (saveTo !== undefined) {
      saveTarget = resolveWorkspaceWriteTarget(tools, saveTo);
      if (!saveTarget) return { error: 'Invalid workspace path for saveTo' };
    }

    const built = buildRequestPayload(tools, method, body, bodyFile, fileFields, headers);
    if (built.error) return { error: built.error };
    const { payload } = built;

    const abort = tools._currentAbortSignal();
    if (abort?.aborted) return { error: 'Aborted' };
    const hasFileIo = bodyFile != null || fileFields != null || saveTo != null;
    const timeout = AbortSignal.timeout(hasFileIo ? FILE_IO_TIMEOUT_MS : DEFAULT_TIMEOUT_MS);
    const signal = abort ? AbortSignal.any([timeout, abort]) : timeout;

    const record = loadCredentialRecord(tools, credential, target.origin);
    const secret = record?.value;
    const authHeader = typeof record?.authHeader === 'string' && record.authHeader
      ? record.authHeader.toLowerCase()
      : 'authorization';
    const authPrefix = typeof record?.authPrefix === 'string' ? record.authPrefix : 'Bearer';
    if (!secret || /[^\x21-\x7e]/.test(secret)
        || !/^[a-z0-9-]+$/.test(authHeader)
        || /[^\x21-\x7e]/.test(authPrefix)
        || echoesSecret(url, secret, authPrefix)) {
      return { error: 'No usable vault credential for this HTTPS origin' };
    }
    if (authHeader in headers) {
      return { error: 'Unsupported vault request options' };
    }
    if (payload != null) {
      const payloadLeaks = Buffer.isBuffer(payload)
        ? bufferEchoesSecret(payload, secret, authPrefix)
        : echoesSecret(payload, secret, authPrefix);
      if (payloadLeaks) return { error: 'Vault request refused' };
    }
    const authValue = authPrefix ? `${authPrefix} ${secret}` : secret;
    headers[authHeader] = authValue;

    const maxResponseBytes = saveTarget ? MAX_SAVETO_RESPONSE_BYTES : MAX_INLINE_RESPONSE_BYTES;

    // Native HTTPS, no pooled connections or redirects. Never return upstream
    // error text, response headers, transport diagnostics or a partial echo.
    return await new Promise((resolve, reject) => {
      const req = https.request(target, {
        method, headers, lookup: publicLookup, agent: false, rejectUnauthorized: true,
        signal,
      }, async res => {
        try {
          if (res.statusCode < 200 || res.statusCode >= 300) {
            res.destroy();
            return resolve({ error: `Vault request refused: HTTP ${res.statusCode}` });
          }
          const chunks = [];
          let size = 0;
          for await (const chunk of res) {
            size += chunk.length;
            if (size > maxResponseBytes) {
              res.destroy();
              return resolve({ error: 'Vault response too large' });
            }
            chunks.push(chunk);
          }
          const buf = Buffer.concat(chunks);
          if (saveTarget) {
            if (bufferEchoesSecret(buf, secret, authPrefix)) {
              return resolve({ error: 'Vault response withheld' });
            }
            const savedTo = writeAtomicWorkspaceFile(saveTarget, buf);
            const contentType = typeof res.headers['content-type'] === 'string' && res.headers['content-type']
              ? res.headers['content-type']
              : 'application/octet-stream';
            return resolve({ savedTo, bytes: buf.length, contentType, url, proxied: true });
          }
          const text = buf.toString('utf8');
          if (echoesSecret(text, secret, authPrefix)) return resolve({ error: 'Vault response withheld' });
          const type = /application\/json/i.test(res.headers['content-type']) ? 'json' : 'text';
          resolve({ content: text.slice(0, maxLength), type, url, proxied: true });
        } catch (err) { reject(err); }
      });
      req.on('error', reject);
      req.end(payload);
    });
  } catch {
    return { error: 'Standalone vault request failed' };
  }
}

module.exports = { listCredentials, fetchCredential };
