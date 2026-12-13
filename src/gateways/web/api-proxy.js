'use strict';

const { privateHeaders } = require('./credentials');

function matchProxyRoute(proxyRoute, config, req = {}) {
  for (const [name, route] of Object.entries(config?.routes || {})) {
    if (proxyRoute === name || proxyRoute.startsWith(name + '/')) {
      if (route.methods && !route.methods.includes(req.method)) continue;
      return { name, route, remainder: proxyRoute.slice(name.length) };
    }
  }
  return null;
}

function writeJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function readRequestBody(req, maxBytes = 5_000_000) {
  if (typeof req.body === 'string' || Buffer.isBuffer(req.body)) {
    if (Buffer.byteLength(req.body) > maxBytes) return Promise.reject(new Error('Body too large'));
    return Promise.resolve(req.body);
  }
  if (!req.on) return Promise.resolve(undefined);
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let failed = false;
    req.on('data', chunk => {
      if (failed) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      total += buf.length;
      if (total > maxBytes) {
        failed = true;
        if (typeof req.destroy === 'function') {
          try { req.destroy(); } catch { /* ignore */ }
        }
        reject(new Error('Body too large'));
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function defaultRedactSecrets(value) {
  return String(value ?? '')
    .replace(/(sk-[A-Za-z0-9_-]{8})[A-Za-z0-9_-]+/g, '$1…')
    .replace(/([A-Za-z0-9_]*key[A-Za-z0-9_]*\s*[=:]\s*)[^\s,"']+/gi, '$1[redacted]')
    .replace(/([A-Za-z0-9_]*token[A-Za-z0-9_]*\s*[=:]\s*)[^\s,"']+/gi, '$1[redacted]');
}

async function resolveHeaderValue(value, routeName, fetchVaultKey, local = false) {
  if (typeof value !== 'string') return value;

  if (value.includes('$VAULT:')) {
    const vaultRefs = [...value.matchAll(/\$VAULT:([A-Z_][A-Z0-9_]*)/g)];
    if (vaultRefs.length === 0) {
      throw Object.assign(new Error(`Invalid $VAULT reference in proxy route "${routeName}"`), { status: 500 });
    }
    if (local) {
      // Resolve only original placeholders; never expand $-sequences in a secret,
      // or fall back to an env var when the vault rejects a destination.
      return value.replace(/\$VAULT:([A-Z_][A-Z0-9_]*)/g, (_, name) => fetchVaultKey(name));
    }
    let resolved = value;
    for (const match of vaultRefs) {
      const keyName = match[1];
      const vaultVal = await fetchVaultKey(keyName);
      const replacement = vaultVal || process.env[keyName];
      if (!replacement) {
        throw Object.assign(new Error(`Required vault key not found for proxy route "${routeName}"`), { status: 500 });
      }
      resolved = resolved.replaceAll(match[0], replacement);
    }
    return resolved;
  }

  if (/^\$[A-Z_][A-Z0-9_]*$/.test(value)) {
    const envKey = value.slice(1);
    const envVal = process.env[envKey];
    if (!envVal) {
      throw Object.assign(new Error(`Required env credential not set for proxy route "${routeName}"`), { status: 500 });
    }
    return envVal;
  }

  return value;
}

async function buildProxyHeaders(req, route, routeName, fetchVaultKey, local = false) {
  const headers = {};
  const forwardHeaders = ['content-type', 'content-length', 'accept', 'accept-encoding'];
  for (const header of forwardHeaders) {
    if (req.headers?.[header]) headers[header] = req.headers[header];
  }

  for (const [key, value] of Object.entries(route.headers || {})) {
    if (local && (/^host$/i.test(key) || typeof value !== 'string')) throw new Error('Invalid proxy header');
    headers[key] = await resolveHeaderValue(value, routeName, fetchVaultKey, local);
  }

  return headers;
}

function responseHeaders(upstream) {
  const headers = {};
  const upstreamHeaders = upstream?.headers;
  if (upstreamHeaders && typeof upstreamHeaders[Symbol.iterator] === 'function') {
    for (const [key, value] of upstreamHeaders) {
      if (String(key).toLowerCase() !== 'access-control-allow-origin') headers[key] = value;
    }
  } else {
    const contentType = upstreamHeaders?.get?.('content-type');
    if (contentType) headers['content-type'] = contentType;
  }
  headers['access-control-allow-origin'] = '*';
  return headers;
}

async function writeUpstreamBody(upstream, res) {
  if (upstream?.body?.getReader) {
    const reader = upstream.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (typeof res.write === 'function') res.write(value);
    }
    res.end();
    return;
  }
  if (upstream?.body && typeof upstream.body[Symbol.asyncIterator] === 'function') {
    for await (const chunk of upstream.body) {
      if (typeof res.write === 'function') res.write(chunk);
    }
    res.end();
    return;
  }
  const body = Buffer.from(await upstream.arrayBuffer());
  res.end(body);
}

// Standalone requests never relay arbitrary upstream headers, redirects, or
// unchecked streaming chunks: even an upstream error can echo Authorization.
async function writePrivateResponse(upstream, res, secrets) {
  const limit = 16 * 1024 * 1024;
  if ((upstream.status >= 300 && upstream.status < 400) || Number(upstream.headers?.get('content-length')) > limit) {
    await upstream.body?.cancel?.();
    throw new Error('Invalid upstream response');
  }
  const chunks = [];
  let size = 0;
  const append = chunk => {
    size += Buffer.byteLength(chunk);
    if (size > limit) throw new Error('Response too large');
    chunks.push(Buffer.from(chunk));
  };
  if (upstream.body?.[Symbol.asyncIterator]) {
    for await (const chunk of upstream.body) append(chunk);
  } else {
    append(await upstream.arrayBuffer());
  }
  const body = Buffer.concat(chunks);
  for (const value of secrets.values()) {
    if (body.includes(value) || body.includes(JSON.stringify(value).slice(1, -1)) || body.includes(encodeURIComponent(value))) {
      throw new Error('Unsafe upstream response');
    }
  }
  const type = upstream.headers?.get('content-type')?.split(';')[0].trim().toLowerCase();
  const contentType = ['application/json', 'text/plain', 'text/event-stream'].includes(type) ? type : 'application/octet-stream';
  res.writeHead(upstream.status, {
    ...privateHeaders,
    'Content-Type': contentType,
    'Content-Security-Policy': "default-src 'none'; sandbox",
  });
  res.end(body);
}

function createApiProxyHandler(opts = {}) {
  const fetchImpl = opts.fetchImpl || opts.fetch || global.fetch;
  const fetchVaultKey = opts.fetchVaultKey || (() => null);
  const redactSecrets = opts.redactSecrets || defaultRedactSecrets;
  const log = opts.log || console;

  if (!fetchImpl) throw new Error('API proxy requires fetch');

  return async function handleApiProxy(req, res, matched, proxyRoute) {
    const { name, route, remainder } = matched || {};
    if (!route?.target) {
      writeJson(res, 500, { error: `Proxy route "${name}" has no target URL` });
      return;
    }

    const { credentials } = opts;
    const local = Object.values(route.headers || {}).some(value => typeof value === 'string' && value.includes('$VAULT:')) &&
      credentials?.standalone();
    const secrets = new Map();
    const privateError = status => {
      res.writeHead(status, privateHeaders);
      res.end(JSON.stringify({ error: 'Credential proxy request denied' }));
    };
    try {
      if (local && !credentials.authorize(req, res)) return;
      const targetUrl = new URL(remainder || '/', route.target);
      const origUrl = new URL(req.url, 'http://localhost');
      for (const [k, v] of origUrl.searchParams) targetUrl.searchParams.append(k, v);

      let lookup = fetchVaultKey;
      if (local) {
        if (targetUrl.protocol !== 'https:' || targetUrl.username || targetUrl.password ||
            targetUrl.origin !== new URL(route.target).origin) return privateError(403);
        lookup = key => {
          if (!secrets.has(key)) {
            const value = credentials.get(key, targetUrl.origin);
            if (!value || value !== value.trim() || /[^\x20-\x7e]/.test(value)) throw new Error('Credential unavailable');
            secrets.set(key, value);
          }
          return secrets.get(key);
        };
      }
      const headers = await buildProxyHeaders(req, route, name, lookup, local);
      const init = { method: req.method, headers };
      if (local) init.redirect = 'error';
      if (!['GET', 'HEAD'].includes(req.method)) init.body = await readRequestBody(req, route.maxBodyBytes || 5_000_000);
      if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
        init.signal = AbortSignal.timeout(route.timeout || 30_000);
      }

      const upstream = await fetchImpl(targetUrl, init);
      if (local) return await writePrivateResponse(upstream, res, secrets);
      res.writeHead(upstream.status, responseHeaders(upstream));
      await writeUpstreamBody(upstream, res);
    } catch (err) {
      if (local) {
        if (res.headersSent) return res.end();
        return privateError(secrets.size ? 502 : 403);
      }
      const safe = redactSecrets(err?.message || err);
      log.warn?.(`[web] API proxy failed for ${name || proxyRoute}: ${safe}`);
      if (!res.headersSent) {
        writeJson(res, err?.status || 502, { error: err?.status ? safe : 'Proxy request failed', detail: safe });
      } else if (typeof res.end === 'function') {
        res.end();
      }
    }
  };
}

module.exports = {
  matchProxyRoute,
  createApiProxyHandler,
  defaultRedactSecrets,
  resolveHeaderValue,
  buildProxyHeaders,
};
