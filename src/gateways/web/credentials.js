'use strict';

const MAX_BYTES = 32 * 1024;
const privateHeaders = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

function reply(res, status, body) {
  res.writeHead(status, privateHeaders);
  res.end(JSON.stringify(body));
}

function sameOrigin(req) {
  const h = req.headers || {};
  if (h['sec-fetch-site'] && h['sec-fetch-site'] !== 'same-origin') return false;
  if (!h.host || /[\s,\\/?#@]/.test(h.host)) return false;
  const scheme = req.socket?.encrypted ? 'https' : (h['x-forwarded-proto'] || 'http');
  if (!['http', 'https'].includes(scheme)) return false;
  try {
    const expected = new URL(`${scheme}://${h.host}`).origin;
    if (h.origin !== undefined && h.origin !== expected) return false;
    if (h.referer !== undefined && new URL(h.referer).origin !== expected) return false;
    // Same-origin GETs usually omit Origin; state changes must carry it.
    return !!h.origin || (['GET', 'HEAD'].includes(req.method) &&
      (h['sec-fetch-site'] === 'same-origin' || !!h.referer));
  } catch { return false; }
}

async function readJson(req) {
  if (Number(req.headers['content-length']) > MAX_BYTES) return { status: 413 };
  const chunks = [];
  let size = 0;
  try {
    // Don't destroy the socket on early return: send the client a 413.
    const stream = req.iterator ? req.iterator({ destroyOnReturn: false }) : req;
    for await (const chunk of stream) {
      size += Buffer.byteLength(chunk);
      if (size > MAX_BYTES) {
        req.resume?.();
        return { status: 413 };
      }
      chunks.push(Buffer.from(chunk));
    }
    return { body: JSON.parse(Buffer.concat(chunks).toString('utf8')) };
  } catch { return { status: 400 }; }
}

function createCredentialHandlers(config, authContextFromReq, vault = require('../../vault')) {
  const standalone = () => vault.standalone(config);
  function authorize(req, res) {
    const ctx = authContextFromReq(req);
    if (!ctx) {
      reply(res, 401, { ok: false, error: 'Authentication required' });
      return false;
    }
    if (!ctx.sessionId || ctx.viaServiceKey || ctx.viaBasic ||
        !['creator', 'admin'].includes(ctx.role) || !sameOrigin(req)) {
      reply(res, 403, { ok: false, error: 'Forbidden' });
      return false;
    }
    return true;
  }

  async function handle(req, res) {
    try {
      if (!authorize(req, res)) return;
      if (!standalone()) {
        if (req.method === 'GET') return reply(res, 200, { ok: true, standalone: false, entries: [] });
        return reply(res, 403, { ok: false, error: 'Credentials are managed externally' });
      }
      if (req.method === 'GET') {
        const entries = vault.openVault(config).list().map(e => ({
          name: e.name,
          origin: e.origin,
          authHeader: e.authHeader ?? 'authorization',
          authPrefix: e.authPrefix ?? 'Bearer',
          updatedAt: e.updatedAt,
        }));
        return reply(res, 200, { ok: true, standalone: true, entries });
      }
      if (!['PUT', 'PATCH', 'DELETE'].includes(req.method)) return reply(res, 405, { ok: false, error: 'Method not allowed' });
      if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) {
        return reply(res, 415, { ok: false, error: 'JSON required' });
      }
      const { body, status } = await readJson(req);
      if (status) return reply(res, status, { ok: false, error: status === 413 ? 'Body too large' : 'Invalid JSON' });
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return reply(res, 400, { ok: false, error: 'Invalid credential' });
      }
      const { name } = body;
      if (typeof name !== 'string' || !/^[A-Z_][A-Z0-9_]*$/.test(name)) {
        return reply(res, 400, { ok: false, error: 'Invalid credential' });
      }
      const store = vault.openVault(config);
      if (req.method === 'PUT') {
        const { origin = '', value, authHeader, authPrefix } = body;
        if (typeof value !== 'string' || !value.trim() || typeof origin !== 'string' ||
            (authHeader !== undefined && typeof authHeader !== 'string') ||
            (authPrefix !== undefined && typeof authPrefix !== 'string')) {
          return reply(res, 400, { ok: false, error: 'Invalid credential' });
        }
        const authOpts = {};
        if (authHeader !== undefined) authOpts.authHeader = authHeader;
        if (authPrefix !== undefined) authOpts.authPrefix = authPrefix;
        if (Object.keys(authOpts).length) store.put(name, value, origin, authOpts);
        else store.put(name, value, origin);
      } else if (req.method === 'PATCH') {
        if (Object.prototype.hasOwnProperty.call(body, 'value')) {
          return reply(res, 400, { ok: false, error: 'Invalid credential' });
        }
        const meta = {};
        for (const key of ['origin', 'authHeader', 'authPrefix']) {
          if (Object.prototype.hasOwnProperty.call(body, key) && body[key] !== undefined) {
            if (typeof body[key] !== 'string') {
              return reply(res, 400, { ok: false, error: 'Invalid credential' });
            }
            meta[key] = body[key];
          }
        }
        if (!Object.keys(meta).length) {
          return reply(res, 400, { ok: false, error: 'Invalid credential' });
        }
        if (!store.updateMeta(name, meta)) {
          return reply(res, 404, { ok: false, error: 'Credential not found' });
        }
      } else if (!store.remove(name)) {
        return reply(res, 404, { ok: false, error: 'Credential not found' });
      }
      return reply(res, 200, { ok: true });
    } catch {
      // Never log or relay parser, validation or storage messages containing input.
      return reply(res, 400, { ok: false, error: 'Credential operation failed' });
    }
  }
  return {
    handle,
    authorize,
    standalone,
    get: (name, origin) => vault.openVault(config).get(name, origin),
    getRecord: (name, origin) => vault.openVault(config).getRecord(name, origin),
  };
}

module.exports = { createCredentialHandlers, privateHeaders };
