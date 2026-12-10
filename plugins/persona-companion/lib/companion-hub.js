'use strict';

/**
 * persona-companion/lib/companion-hub.js
 *
 * Tracks live desktop companion WebSocket nodes per user and routes
 * `pc_*` tool requests over Persona's WebSocket wire protocol:
 *   server → companion: { type: 'tool:request', id, name, input, origin: 'companion', sessionKey }
 *   companion → server: { type: 'companion:tool_ack', id }
 *   companion → server: { type: 'companion:tool_result', id, result }
 */

const crypto = require('crypto');

const DEFAULT_TOOL_TIMEOUT_MS = 180000;
const MAX_EXEC_TIMEOUT_MS = 20 * 60 * 1000;

function timeoutForTool(toolName, input = {}) {
  const requested = Number(input?.timeout);
  if (toolName === 'pc_exec' || toolName === 'pc_powershell') {
    if (input?.background === true) return DEFAULT_TOOL_TIMEOUT_MS;
    const ms = Number.isFinite(requested) && requested > 0 ? requested : 120000;
    return Math.min(MAX_EXEC_TIMEOUT_MS, Math.max(DEFAULT_TOOL_TIMEOUT_MS, ms + 30000));
  }
  return DEFAULT_TOOL_TIMEOUT_MS;
}

class CompanionHub {
  constructor(log, opts = {}) {
    this.log = log;
    /** Optional `(userId, ws) => string` hook that resolves effective role (e.g. 'creator' / 'admin' / 'webapp' / 'cli') for CLI-role sockets. */
    this.resolveUserRole = typeof opts?.resolveUserRole === 'function' ? opts.resolveUserRole : null;
    /** @type {Map<string, object>} nodeId -> node record */
    this.nodes = new Map();
    /** @type {WeakMap<object, string>} ws -> nodeId */
    this.wsToNodeId = new WeakMap();
    /** @type {Map<string, object>} toolId -> pending call */
    this.pending = new Map();
    /** @type {Map<string, string>} userId -> preferred nodeId */
    this.preferredNodeByUser = new Map();
  }

  _resolveNodeRole(ws, userId) {
    const rawRole = String(ws?._role || '').trim().toLowerCase();
    if (rawRole === 'creator' || rawRole === 'admin') return rawRole;
    if (rawRole === 'cli') {
      if (this.resolveUserRole) {
        try {
          const resolved = String(this.resolveUserRole(userId, ws) || '').trim().toLowerCase();
          if (resolved) return resolved;
        } catch {}
      }
      return 'cli';
    }
    return rawRole || 'creator';
  }

  register(ws, msg = {}) {
    if (!ws) return null;
    const userId = String(ws._user || msg.userId || '').trim();
    if (!userId) return null;

    const existingId = this.wsToNodeId.get(ws);
    const nodeId = existingId || String(msg.nodeId || msg.deviceId || `comp-${crypto.randomBytes(6).toString('hex')}`);

    const prev = this.nodes.get(nodeId);
    if (prev && prev.ws !== ws) {
      this._failPendingForNode(nodeId, 'Companion reconnected on a new socket; retry the tool call.');
      this.wsToNodeId.delete(prev.ws);
    }

    const advertised = Array.isArray(msg.tools)
      ? msg.tools.map(t => String(t || '').trim()).filter(Boolean)
      : [];

    const rawOs = String(msg.os || 'windows').toLowerCase();
    const defaultHost = (rawOs === 'darwin' || rawOs === 'macos') ? 'Mac' : (rawOs === 'linux' ? 'Linux PC' : 'Windows PC');
    const resolvedRole = this._resolveNodeRole(ws, userId);

    const now = Date.now();
    const record = {
      nodeId,
      userId,
      userRole: resolvedRole,
      wsRole: String(ws._role || 'creator').toLowerCase(),
      ws,
      hostname: String(msg.hostname || msg.name || defaultHost).slice(0, 80),
      os: rawOs,
      osVersion: String(msg.osVersion || '').slice(0, 80),
      arch: String(msg.arch || 'x64').slice(0, 32),
      username: String(msg.osUser || msg.username || '').slice(0, 64),
      homeDir: String(msg.homeDir || '').slice(0, 260),
      clientName: String(msg.clientName || msg.client || '').slice(0, 64),
      appVersion: String(msg.appVersion || '0.1.0').slice(0, 32),
      agentDesktop: !!msg.agentDesktop,
      paused: !!msg.paused,
      autoAllow: msg.autoAllow !== false,
      tools: new Set(advertised),
      connectedAt: prev?.connectedAt || now,
      lastSeenAt: now,
    };

    this.nodes.set(nodeId, record);
    this.wsToNodeId.set(ws, nodeId);
    ws._companion = true;
    ws._companionNodeId = nodeId;
    this.preferredNodeByUser.set(userId, nodeId);

    this.log?.info?.(
      `[persona-companion] Registered node ${nodeId} (${record.hostname} / ${record.os} ${record.arch}) ` +
      `for user=${userId} role=${record.userRole}${record.wsRole !== record.userRole ? ` (ws=${record.wsRole})` : ''}` +
      `${record.clientName ? ` client=${record.clientName}` : ''} tools=${record.tools.size} agentDesktop=${record.agentDesktop} paused=${record.paused}`
    );
    return record;
  }

  updateStatus(ws, msg = {}) {
    const nodeId = this.wsToNodeId.get(ws);
    if (!nodeId) return null;
    const node = this.nodes.get(nodeId);
    if (!node) return null;
    if (typeof msg.paused === 'boolean') node.paused = msg.paused;
    if (typeof msg.autoAllow === 'boolean') node.autoAllow = msg.autoAllow;
    if (typeof msg.agentDesktop === 'boolean') node.agentDesktop = msg.agentDesktop;
    if (Array.isArray(msg.tools)) {
      node.tools = new Set(msg.tools.map(t => String(t || '').trim()).filter(Boolean));
    }
    node.lastSeenAt = Date.now();
    return node;
  }

  unregisterWs(ws, reason = null) {
    const nodeId = this.wsToNodeId.get(ws);
    if (!nodeId) return false;
    this.wsToNodeId.delete(ws);
    const node = this.nodes.get(nodeId);
    if (node && node.ws === ws) {
      this.nodes.delete(nodeId);
      try {
        ws._companion = false;
        ws._companionNodeId = null;
      } catch {}
      this._failPendingForNode(
        nodeId,
        reason || `Companion "${node.hostname}" disconnected while running the tool.`
      );
      if (this.preferredNodeByUser.get(node.userId) === nodeId) {
        const next = this.listForUser(node.userId)[0];
        if (next) this.preferredNodeByUser.set(node.userId, next.nodeId);
        else this.preferredNodeByUser.delete(node.userId);
      }
      this.log?.info?.(`[persona-companion] Node disconnected: ${nodeId} (${node.hostname}) user=${node.userId}`);
      return true;
    }
    return false;
  }

  _isSocketOpen(ws) {
    return !!ws && ws.readyState === 1;
  }

  listForContext(ctx = {}) {
    const userId = String(ctx?.userId || '').trim();
    const role = String(ctx?.userRole || '').toLowerCase();
    const isOperator = role === 'creator' || role === 'admin' || !role;
    const out = [];
    for (const node of this.nodes.values()) {
      if (!this._isSocketOpen(node.ws)) continue;
      if (userId && node.userId === userId) {
        out.push(node);
      } else if (
        isOperator &&
        (node.userRole === 'creator' || node.userRole === 'admin' || (!this.resolveUserRole && node.userRole === 'cli'))
      ) {
        out.push(node);
      }
    }
    return out;
  }

  listForUser(userId) {
    const uid = String(userId || '').trim();
    const out = [];
    for (const node of this.nodes.values()) {
      if (!this._isSocketOpen(node.ws)) continue;
      if (!uid || node.userId === uid) out.push(node);
    }
    return out;
  }

  pickNode(ctx = {}, requestedNodeId = null) {
    const candidates = this.listForContext(ctx);
    if (!candidates.length) return null;
    if (requestedNodeId) {
      const want = String(requestedNodeId).trim().toLowerCase();
      const exact = candidates.find(
        n => n.nodeId.toLowerCase() === want || n.hostname.toLowerCase() === want
      );
      if (exact) return exact;
    }
    const active = candidates.filter(n => !n.paused);
    const pool = active.length ? active : candidates;
    const uid = String(ctx?.userId || '').trim();
    const pref = uid ? this.preferredNodeByUser.get(uid) : null;
    if (pref) {
      const hit = pool.find(n => n.nodeId === pref);
      if (hit) return hit;
    }
    return pool.sort((a, b) => b.lastSeenAt - a.lastSeenAt)[0];
  }

  hasToolAvailable(toolName, ctx = {}) {
    const candidates = this.listForContext(ctx);
    if (!candidates.length) return false;
    return candidates.some(n => n.tools.size === 0 || n.tools.has(toolName));
  }

  handleAck(ws, msg = {}) {
    const id = String(msg.id || '').trim();
    if (!id) return false;
    const entry = this.pending.get(id);
    if (!entry || entry.ws !== ws) return false;
    entry.acked = true;
    if (entry.ackTimer) {
      clearTimeout(entry.ackTimer);
      entry.ackTimer = null;
    }
    const node = this.nodes.get(entry.nodeId);
    if (node) node.lastSeenAt = Date.now();
    return true;
  }

  handleResult(ws, msg = {}) {
    const id = String(msg.id || '').trim();
    if (!id) return false;
    const entry = this.pending.get(id);
    if (!entry || entry.ws !== ws) return false;
    this._clearTimers(entry);
    this.pending.delete(id);
    const node = this.nodes.get(entry.nodeId);
    if (node) node.lastSeenAt = Date.now();
    entry.resolve(msg.result ?? { ok: true });
    return true;
  }

  abortAllForWs(ws, reason = 'Aborted by user via panic stop.') {
    const nodeId = this.wsToNodeId.get(ws);
    if (!nodeId) return 0;
    return this._failPendingForNode(nodeId, reason);
  }

  _clearTimers(entry) {
    if (entry.ackTimer) { clearTimeout(entry.ackTimer); entry.ackTimer = null; }
    if (entry.execTimer) { clearTimeout(entry.execTimer); entry.execTimer = null; }
  }

  _failPendingForNode(nodeId, message) {
    let count = 0;
    for (const [id, entry] of this.pending) {
      if (entry.nodeId !== nodeId) continue;
      this._clearTimers(entry);
      this.pending.delete(id);
      entry.resolve({ ok: false, error: message, companionDisconnected: true });
      count++;
    }
    return count;
  }

  executeTool(toolName, input = {}, ctx = {}) {
    const requestedNode = input?.node || input?.machine || null;
    const node = this.pickNode(ctx, requestedNode);
    if (!node) {
      return Promise.resolve({
        ok: false,
        error: 'No desktop companion is currently connected. Enable Computer Use in Persona Desktop or launch Persona Companion on your computer.',
        companionOffline: true,
      });
    }
    if (node.paused) {
      const hostClient = node.clientName || 'Persona Companion';
      return Promise.resolve({
        ok: false,
        error: `${hostClient} on "${node.hostname}" is currently paused. Unpause Computer Use on that machine to run ${toolName}.`,
        companionPaused: true,
      });
    }
    if (!this._isSocketOpen(node.ws)) {
      this.unregisterWs(node.ws);
      return Promise.resolve({
        ok: false,
        error: `Desktop companion on "${node.hostname}" lost its connection.`,
        companionOffline: true,
      });
    }

    const toolId = `pc_${crypto.randomBytes(8).toString('hex')}`;
    const timeoutMs = timeoutForTool(toolName, input);

    return new Promise((resolve) => {
      const entry = {
        id: toolId,
        nodeId: node.nodeId,
        ws: node.ws,
        toolName,
        acked: false,
        ackTimer: null,
        execTimer: null,
        resolve,
      };

      const finish = (payload) => {
        if (!this.pending.has(toolId)) return;
        this._clearTimers(entry);
        this.pending.delete(toolId);
        resolve(payload);
      };

      if (ctx?.abortSignal) {
        if (ctx.abortSignal.aborted) {
          resolve({ ok: false, error: 'Aborted before sending to companion.' });
          return;
        }
        ctx.abortSignal.addEventListener('abort', () => {
          try {
            if (this._isSocketOpen(node.ws)) {
              node.ws.send(JSON.stringify({ type: 'tool:cancel', id: toolId }));
            }
          } catch {}
          finish({ ok: false, error: 'Aborted by user.' });
        }, { once: true });
      }

      entry.ackTimer = setTimeout(() => {
        if (!entry.acked && this.pending.has(toolId)) {
          this.log?.warn?.(`[persona-companion] No ack within 10s for ${toolName} (${toolId}) on ${node.hostname}`);
        }
      }, 10000);

      entry.execTimer = setTimeout(() => {
        finish({
          ok: false,
          error: `Timed out after ${Math.round(timeoutMs / 1000)}s waiting for ${toolName} on "${node.hostname}".`,
          timedOut: true,
        });
      }, timeoutMs);

      this.pending.set(toolId, entry);

      const frame = {
        type: 'tool:request',
        id: toolId,
        name: toolName,
        input: input || {},
        origin: 'companion',
        sessionKey: ctx?.sessionKey || null,
        platform: ctx?.platform || 'web',
      };

      try {
        node.ws.send(JSON.stringify(frame));
      } catch (err) {
        finish({ ok: false, error: `Failed to send ${toolName} to "${node.hostname}": ${err.message}` });
      }
    });
  }

  publicSummary(ctx = {}) {
    return this.listForContext(ctx).map(n => ({
      nodeId: n.nodeId,
      hostname: n.hostname,
      os: n.os,
      osVersion: n.osVersion,
      arch: n.arch,
      username: n.username,
      homeDir: n.homeDir,
      clientName: n.clientName || null,
      appVersion: n.appVersion,
      userRole: n.userRole,
      agentDesktop: n.agentDesktop,
      paused: n.paused,
      autoAllow: n.autoAllow,
      tools: [...n.tools],
      connectedAt: n.connectedAt,
      lastSeenAt: n.lastSeenAt,
    }));
  }
}

module.exports = { CompanionHub, timeoutForTool };
