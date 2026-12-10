'use strict';

const fs = require('fs');
const path = require('path');

const SESSION_TTL = 7 * 24 * 60 * 60 * 1000; // 7 days (default / non-remembered)
const REMEMBER_SESSION_TTL = 30 * 24 * 60 * 60 * 1000; // 30 days ("Remember me")

function resolveSessionExpiresAt(sess, defaultTtl = SESSION_TTL) {
  if (!sess || typeof sess !== 'object') return 0;
  if (Number.isFinite(sess.expiresAt) && sess.expiresAt > 0) return sess.expiresAt;
  const created = Number(sess.created || 0);
  if (!Number.isFinite(created) || created <= 0) return 0;
  return created + defaultTtl;
}

function isSessionExpired(sess, now = Date.now(), defaultTtl = SESSION_TTL) {
  if (!sess || typeof sess !== 'object') return true;
  return now >= resolveSessionExpiresAt(sess, defaultTtl);
}

function createSessionStore(opts = {}) {
  const filePath = opts.filePath || null;
  const defaultTtl = Number(opts.defaultTtl) > 0 ? Number(opts.defaultTtl) : SESSION_TTL;
  const rememberTtl = Number(opts.rememberTtl) > 0 ? Number(opts.rememberTtl) : REMEMBER_SESSION_TTL;
  const nowFn = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const log = opts.log || { warn() {}, info() {}, debug() {} };
  const map = opts.map instanceof Map ? opts.map : new Map();

  function _shouldPersistEntry(sess) {
    if (!sess || typeof sess !== 'object') return false;
    if (sess.wsTicket || sess.singleUse) return false;
    if (sess.viaSSO) return false;
    return sess.rememberMe === true;
  }

  function _serializePersistable(now = nowFn()) {
    const out = {};
    for (const [sid, sess] of map) {
      if (!_shouldPersistEntry(sess)) continue;
      if (isSessionExpired(sess, now, defaultTtl)) continue;
      out[sid] = {
        user: sess.user || null,
        type: sess.type || 'webapp',
        created: Number(sess.created || now),
        expiresAt: resolveSessionExpiresAt(sess, defaultTtl),
        rememberMe: true,
      };
    }
    return out;
  }

  function persist() {
    if (!filePath) return false;
    try {
      const dir = path.dirname(filePath);
      fs.mkdirSync(dir, { recursive: true });
      const payload = { version: 1, sessions: _serializePersistable() };
      const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), { mode: 0o600 });
      try { fs.chmodSync(tmp, 0o600); } catch { /* ignore on platforms without chmod */ }
      fs.renameSync(tmp, filePath);
      return true;
    } catch (err) {
      log.warn?.(`[web] Failed to persist sessions: ${err.message}`);
      return false;
    }
  }

  function load() {
    if (!filePath) return 0;
    let raw;
    try {
      raw = fs.readFileSync(filePath, 'utf8');
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        log.warn?.(`[web] Failed to load persisted sessions: ${err.message}`);
      }
      return 0;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      log.warn?.(`[web] Ignoring malformed persisted sessions file: ${err.message}`);
      return 0;
    }
    const entries = parsed && typeof parsed === 'object' && parsed.sessions && typeof parsed.sessions === 'object'
      ? parsed.sessions
      : {};
    const now = nowFn();
    let loaded = 0;
    let pruned = false;
    for (const [sid, entry] of Object.entries(entries)) {
      if (!sid || !entry || typeof entry !== 'object') { pruned = true; continue; }
      const sess = {
        user: entry.user || null,
        type: entry.type || 'webapp',
        created: Number(entry.created || 0),
        expiresAt: Number(entry.expiresAt || 0),
        rememberMe: entry.rememberMe === true,
      };
      if (!sess.user || !sess.rememberMe || isSessionExpired(sess, now, defaultTtl)) {
        pruned = true;
        continue;
      }
      map.set(sid, sess);
      loaded++;
    }
    if (pruned) persist();
    return loaded;
  }

  function createSessionRecord({ user, type, rememberMe = false, viaSSO = false, created = nowFn(), ttlMs = null } = {}) {
    const isRemembered = rememberMe === true && !viaSSO;
    const effectiveTtl = Number(ttlMs) > 0
      ? Number(ttlMs)
      : (isRemembered ? rememberTtl : defaultTtl);
    const rec = {
      user,
      type,
      created,
      expiresAt: created + effectiveTtl,
      rememberMe: isRemembered,
    };
    if (viaSSO) rec.viaSSO = true;
    return rec;
  }

  function setSession(sid, sess) {
    if (!sid || !sess) return false;
    map.set(sid, sess);
    if (_shouldPersistEntry(sess)) persist();
    return true;
  }

  function deleteSession(sid) {
    if (!sid || !map.has(sid)) return false;
    const prev = map.get(sid);
    map.delete(sid);
    if (_shouldPersistEntry(prev)) persist();
    return true;
  }

  function deleteSessionsForUser(username, { exceptSid = null, onDelete = null } = {}) {
    if (!username) return 0;
    let removed = 0;
    let touchedPersisted = false;
    for (const [sid, sess] of Array.from(map.entries())) {
      if (exceptSid && sid === exceptSid) continue;
      if (sess?.user !== username) continue;
      if (_shouldPersistEntry(sess)) touchedPersisted = true;
      map.delete(sid);
      removed++;
      if (typeof onDelete === 'function') onDelete(sid, sess);
    }
    if (touchedPersisted) persist();
    return removed;
  }

  function sweep(onDelete = null) {
    const now = nowFn();
    let removed = 0;
    let touchedPersisted = false;
    for (const [sid, sess] of Array.from(map.entries())) {
      if (!isSessionExpired(sess, now, defaultTtl)) continue;
      if (_shouldPersistEntry(sess)) touchedPersisted = true;
      map.delete(sid);
      removed++;
      if (typeof onDelete === 'function') onDelete(sid, sess);
    }
    if (touchedPersisted) persist();
    return removed;
  }

  function buildSessionCookie(cookieName, sid, { rememberMe = false, secureAttr = '', ttlMs = null } = {}) {
    const base = `${cookieName}=${sid}; Path=/; HttpOnly; SameSite=Lax`;
    if (rememberMe) {
      const maxAge = Math.max(1, Math.floor((Number(ttlMs) > 0 ? Number(ttlMs) : rememberTtl) / 1000));
      return `${base}; Max-Age=${maxAge}${secureAttr}`;
    }
    return `${base}${secureAttr}`;
  }

  return {
    map,
    defaultTtl,
    rememberTtl,
    load,
    persist,
    createSessionRecord,
    setSession,
    deleteSession,
    deleteSessionsForUser,
    sweep,
    buildSessionCookie,
  };
}

module.exports = {
  SESSION_TTL,
  REMEMBER_SESSION_TTL,
  resolveSessionExpiresAt,
  isSessionExpired,
  createSessionStore,
};
