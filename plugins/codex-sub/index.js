'use strict';

const { createAccount } = require('./lib/account');
const { resolveSubUser } = require('./lib/account');

// The host supplies this identity from the private cookie session. Neither a
// selected chat/profile nor any client-provided user identifier grants access.
function allowed(api, ctx) {
  const targetUser = resolveSubUser(api?.getHostConfig?.());
  if (!targetUser) return false;
  const auth = ctx?.auth;
  return ctx?.user === targetUser && auth?.username === targetUser && auth.user === ctx.user &&
    auth.creator === true && auth.role === 'creator' && auth.type === 'creator' &&
    !!auth.sessionId && !auth.viaServiceKey && !auth.viaBasic && !auth.userRecord?.blocked;
}

function sameOrigin(api, req) {
  try {
    const url = new URL(api.getHostConfig().publicUrl);
    const site = req.headers['sec-fetch-site'];
    if (url.protocol !== 'https:' || (site !== undefined && site !== 'same-origin')) return false;
    const origin = req.headers.origin;
    // Browsers normally omit Origin on same-origin GET. Never infer the
    // expected origin from the request's Host or forwarding headers.
    return origin === url.origin || (req.method === 'GET' && origin === undefined && site === 'same-origin');
  } catch { return false; }
}

function reply(res, status, body) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin',
  });
  res.end(JSON.stringify(body));
}

function project(action, data) {
  if (action === 'login') return { url: data.url, userCode: data.userCode };
  if (action !== 'status') return { ok: true };
  const installed = data.installed === true;
  const signedIn = installed && data.signedIn === true;
  return {
    installed, signedIn,
    models: signedIn ? data.models.map(({ id, label }) => ({ id, label })) : [],
    limits: signedIn ? data.limits.map(({ label, remainingPercent, resetAt }) => ({ label, remainingPercent, resetAt })) : [],
    pending: installed && !signedIn && data.pending === true,
  };
}

function register(api, account) {
  const acct = account ?? createAccount({ getConfig: () => api?.getHostConfig?.() });
  const abortProvider = require('./lib/provider').registerProvider(api);
  api.registerFrontendAsset('panel.js');
  // PluginAPI.onShutdown is a single slot, so both cleanups must share one
  // hook: abort in-flight provider turns, then stop the account app-server.
  api.onShutdown(async () => {
    if (typeof abortProvider === 'function') abortProvider();
    await acct.shutdown();
  });
  for (const action of ['status', 'login', 'cancel', 'logout']) {
    const method = action === 'status' ? 'GET' : 'POST';
    api.registerWebRoute(method, `/${action}`, async (req, res, ctx) => {
      const deny = () => reply(res, 403, { error: 'Access denied.' });
      if (req.method !== method || !allowed(api, ctx) || !sameOrigin(api, req)) return deny();
      // Zero-argument operations: ignore all request parameters and bodies.
      req.resume();
      try {
        const data = await acct[action]();
        if (!allowed(api, ctx)) return deny();
        return reply(res, 200, project(action, data));
      } catch (error) {
        return error?.code === 'busy'
          ? reply(res, 409, { error: 'Account request already in progress.' })
          : reply(res, 503, { error: 'ChatGPT account unavailable.' });
      }
    });
  }
}

module.exports = { register };
