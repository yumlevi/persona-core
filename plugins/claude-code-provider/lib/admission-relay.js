'use strict';

// Request-scoped loopback HTTP admission relay for claude-code-provider.
//
// Sits between the spawned `claude -p` binary (`ANTHROPIC_BASE_URL`) and
// `https://api.anthropic.com` (never persists credentials, forwards auth
// headers verbatim).
//
// Responsibilities:
//   1. Single-request admission: allows only ONE upstream `/v1/messages`
//      request per spawn so Claude Code's internal retries, title calls, or
//      recovery loops cannot double-bill or mutate the turn. Exception: if
//      the first attempt gets a 401 `authentication_error`, admits one retry
//      so the CLI can refresh a rotated OAuth token and resend.
//   2. Cache breakpoint hygiene: pins message `cache_control` breakpoints
//      onto content that actually recurs across turns (preventing Claude
//      Code's per-request reminders/date lines from busting prompt caching).
//   3. SSE capture + rate-limit header inspection: reconstructs the complete
//      Anthropic message envelope and records `anthropic-ratelimit-unified-*`
//      reset/status headers.

const crypto = require('crypto');
const http = require('http');
const https = require('https');
const zlib = require('zlib');

const DEFAULT_UPSTREAM = 'https://api.anthropic.com';
const UNCACHEABLE_TYPES = new Set(['thinking', 'redacted_thinking']);
const DATE_LINE_RE = /^(?:Today's date is|Current date:) [^\n]{4,80}\.?$/;

function _plain(block) {
  if (!block || typeof block !== 'object') return block;
  const out = {};
  for (const [k, v] of Object.entries(block)) {
    if (k !== 'cache_control') out[k] = v;
  }
  return out;
}

function _deepEqual(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Strip `cache_control` markers from `messages` for one-shot requests that
 * will never be replayed.
 */
function dropMessageBreakpoints(buf) {
  try {
    const body = JSON.parse(buf.toString('utf8'));
    if (!Array.isArray(body?.messages)) return buf;
    let changed = false;
    for (const msg of body.messages) {
      if (msg && typeof msg === 'object' && 'cache_control' in msg) {
        delete msg.cache_control;
        changed = true;
      }
      if (Array.isArray(msg?.content)) {
        for (const block of msg.content) {
          if (block && typeof block === 'object' && 'cache_control' in block) {
            delete block.cache_control;
            changed = true;
          }
        }
      }
    }
    return changed ? Buffer.from(JSON.stringify(body), 'utf8') : buf;
  } catch {
    return buf;
  }
}

/**
 * Pin recurring message `cache_control` breakpoints onto stable content
 * (through the last assistant turn or matching queried user blocks) so
 * Claude Code's trailing per-request reminders/date messages don't bust
 * Anthropic prompt caching on every tool round.
 */
function pinMessageBreakpoints(buf, queriedBlocks) {
  if (!Array.isArray(queriedBlocks) || queriedBlocks.length === 0) return buf;
  try {
    const body = JSON.parse(buf.toString('utf8'));
    const messages = body?.messages;
    if (!Array.isArray(messages) || messages.length === 0) return buf;

    let changed = false;

    // Fold trailing date-only `role: system` message into an earlier system
    // message if present, preserving cache prefix stability.
    const lastMsg = messages[messages.length - 1];
    if (lastMsg?.role === 'system' && messages.length > 1) {
      const envMsg = messages.slice(0, -1).find((m) => m?.role === 'system');
      const content = lastMsg.content;
      const singleText = typeof content === 'string'
        ? content
        : (Array.isArray(content) && content.length === 1 && content[0]?.type === 'text' ? content[0].text : null);
      if (envMsg && typeof singleText === 'string' && DATE_LINE_RE.test(singleText.trim())) {
        const mark = (Array.isArray(content) && content[0]?.cache_control) || lastMsg.cache_control;
        if (typeof envMsg.content === 'string' && !envMsg.content.endsWith(singleText)) {
          envMsg.content = envMsg.content + '\n\n' + singleText;
        } else if (Array.isArray(envMsg.content) && envMsg.content.length > 0) {
          const tail = envMsg.content[envMsg.content.length - 1];
          if (tail?.type === 'text' && !tail.text.endsWith(singleText)) {
            tail.text += '\n\n' + singleText;
          }
        }
        messages.pop();
        const prev = messages[messages.length - 1];
        if (mark && Array.isArray(prev?.content) && prev.content.length > 0) {
          const prevTail = prev.content[prev.content.length - 1];
          if (prevTail && typeof prevTail === 'object' && !UNCACHEABLE_TYPES.has(prevTail.type)) {
            prevTail.cache_control = prevTail.cache_control || mark;
          }
        }
        changed = true;
      }
    }

    // Find the last recurring span boundary: last assistant message, plus any
    // leading blocks of the newest user message that match `queriedBlocks`.
    let lastAssistantIdx = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i]?.role === 'assistant') {
        lastAssistantIdx = i;
        break;
      }
    }
    if (lastAssistantIdx < 0) {
      return changed ? Buffer.from(JSON.stringify(body), 'utf8') : buf;
    }

    let anchorMsgIdx = lastAssistantIdx;
    let anchorBlockIdx = -1;
    const asstContent = messages[lastAssistantIdx]?.content;
    if (Array.isArray(asstContent)) {
      for (let k = asstContent.length - 1; k >= 0; k--) {
        if (asstContent[k] && typeof asstContent[k] === 'object' && !UNCACHEABLE_TYPES.has(asstContent[k].type)) {
          anchorBlockIdx = k;
          break;
        }
      }
    }

    // Check if there are cache_control marks *after* the last assistant message
    // (for instance on trailing synthetic system/reminder blocks). Fold them
    // back onto the last stable block of the assistant message.
    let trailingMark = null;
    for (let i = lastAssistantIdx + 1; i < messages.length; i++) {
      const m = messages[i];
      if (!m || typeof m !== 'object') continue;
      if (m.role === 'system') {
        if (m.cache_control) {
          trailingMark = trailingMark || m.cache_control;
          delete m.cache_control;
          changed = true;
        }
        if (Array.isArray(m.content)) {
          for (const blk of m.content) {
            if (blk && typeof blk === 'object' && blk.cache_control) {
              trailingMark = trailingMark || blk.cache_control;
              delete blk.cache_control;
              changed = true;
            }
          }
        }
      } else if (m.role === 'user' && Array.isArray(m.content)) {
        // Strip marks sitting on synthetic reminder blocks appended after queriedBlocks.
        const hasToolResult = queriedBlocks.some((b) => b?.type === 'tool_result');
        for (let k = 0; k < m.content.length; k++) {
          const blk = m.content[k];
          if (!blk || typeof blk !== 'object' || !blk.cache_control) continue;
          const matchesQueried = !hasToolResult
            && k < queriedBlocks.length
            && _deepEqual(_plain(blk), _plain(queriedBlocks[k]));
          if (!matchesQueried) {
            trailingMark = trailingMark || blk.cache_control;
            delete blk.cache_control;
            changed = true;
          }
        }
      }
    }

    if (trailingMark && anchorBlockIdx >= 0) {
      const target = messages[anchorMsgIdx].content[anchorBlockIdx];
      if (target && typeof target === 'object' && !target.cache_control) {
        target.cache_control = trailingMark;
        changed = true;
      }
    }

    return changed ? Buffer.from(JSON.stringify(body), 'utf8') : buf;
  } catch {
    return buf;
  }
}

/**
 * Reconstructs the Anthropic Messages response from a raw SSE byte stream.
 */
class SseCapture {
  constructor() {
    this.message = null;
    this.complete = false;
    this._pending = '';
    this._argBuffers = new Map();
    this.unparsedCalls = [];
  }

  feed(chunk) {
    this._pending += chunk.toString('utf8');
    let match;
    while ((match = /\r?\n\r?\n/.exec(this._pending)) !== null) {
      const frame = this._pending.slice(0, match.index);
      this._pending = this._pending.slice(match.index + match[0].length);
      const dataLines = frame
        .split(/\r?\n/)
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).replace(/^ /, ''));
      if (!dataLines.length) continue;
      const raw = dataLines.join('\n').trim();
      if (!raw || raw === '[DONE]') continue;
      try {
        this.handleEvent(JSON.parse(raw));
      } catch {
        // ignore malformed SSE JSON frame
      }
    }
  }

  handleEvent(event) {
    if (!event || typeof event !== 'object') return;
    switch (event.type) {
      case 'message_start':
        if (event.message) {
          this.message = JSON.parse(JSON.stringify(event.message));
          if (!Array.isArray(this.message.content)) this.message.content = [];
          if (!this.message.usage || typeof this.message.usage !== 'object') this.message.usage = {};
        }
        break;
      case 'content_block_start':
        if (this.message && event.content_block) {
          const idx = typeof event.index === 'number' ? event.index : this.message.content.length;
          this.message.content[idx] = JSON.parse(JSON.stringify(event.content_block));
        }
        break;
      case 'content_block_delta': {
        if (!this.message || !event.delta) break;
        const idx = event.index;
        const blk = this.message.content[idx];
        if (!blk) break;
        const d = event.delta;
        if (d.type === 'text_delta') {
          blk.text = (blk.text || '') + (d.text || '');
        } else if (d.type === 'thinking_delta') {
          blk.thinking = (blk.thinking || '') + (d.thinking || '');
        } else if (d.type === 'signature_delta') {
          blk.signature = (blk.signature || '') + (d.signature || '');
        } else if (d.type === 'input_json_delta') {
          this._argBuffers.set(idx, (this._argBuffers.get(idx) || '') + (d.partial_json || ''));
        } else if (d.type === 'citations_delta' && d.citation) {
          if (!Array.isArray(blk.citations)) blk.citations = [];
          blk.citations.push(d.citation);
        }
        break;
      }
      case 'content_block_stop': {
        const idx = event.index;
        if (this.message && this._argBuffers.has(idx)) {
          const raw = this._argBuffers.get(idx);
          this._argBuffers.delete(idx);
          const blk = this.message.content[idx];
          if (blk) {
            try {
              blk.input = raw.trim() ? JSON.parse(raw) : {};
            } catch {
              this.unparsedCalls.push({ index: idx, id: blk.id, name: blk.name, raw });
              blk.input = { _unparsed_arguments: raw.slice(0, 2000) };
            }
          }
        }
        break;
      }
      case 'message_delta':
        if (this.message) {
          if (event.delta && typeof event.delta === 'object') {
            Object.assign(this.message, event.delta);
          }
          if (event.usage && typeof event.usage === 'object') {
            this.message.usage = { ...(this.message.usage || {}), ...event.usage };
          }
        }
        break;
      case 'message_stop':
        if (this.message) {
          this.message.content = this.message.content.filter(Boolean);
          this.complete = Boolean(this.message.stop_reason && this._argBuffers.size === 0);
        }
        break;
      default:
        break;
    }
  }
}

function _extractRateLimitHeaders(headers) {
  if (!headers || typeof headers !== 'object') return null;
  const status = headers['anthropic-ratelimit-unified-status'];
  const claim = headers['anthropic-ratelimit-unified-representative-claim'];
  const reset = headers['anthropic-ratelimit-unified-reset'];
  if (!status && !claim && !reset) return null;
  const resetNum = Number(reset);
  return {
    status: status ? String(status).trim() : null,
    claim: claim ? String(claim).trim() : null,
    resetAt: Number.isFinite(resetNum) && resetNum > 0 ? Math.round(resetNum) : null,
  };
}

function _createDecompressor(contentEncoding) {
  const enc = String(contentEncoding || '').toLowerCase().split(',')[0].trim();
  if (!enc || enc === 'identity') return null;
  if (enc === 'gzip' || enc === 'x-gzip') return zlib.createGunzip();
  if (enc === 'deflate') return zlib.createInflate();
  if (enc === 'br' && typeof zlib.createBrotliDecompress === 'function') return zlib.createBrotliDecompress();
  if (enc === 'zstd' && typeof zlib.createZstdDecompress === 'function') return zlib.createZstdDecompress();
  return null;
}

class AdmissionRelay {
  constructor({ upstream = DEFAULT_UPSTREAM, timeoutMs = 180000, queriedBlocks = null, oneShot = false } = {}) {
    this.upstreamUrl = new URL(upstream);
    if (this.upstreamUrl.protocol !== 'https:' && !['127.0.0.1', 'localhost', '::1'].includes(this.upstreamUrl.hostname)) {
      throw new Error('AdmissionRelay upstream must be HTTPS or loopback HTTP');
    }
    this.timeoutMs = timeoutMs;
    this.queriedBlocks = queriedBlocks;
    this.oneShot = Boolean(oneShot);
    this.prefix = '/admit/' + crypto.randomBytes(24).toString('base64url');
    this.url = null;
    this._server = null;
    this._activeSockets = new Set();
    this._activeUpstreamReqs = new Set();

    this.cancelled = false;
    this.used = false;
    this.denied = 0;
    this.authRetryUsed = false;
    this.status = null;
    this.requestId = null;
    this.rateLimit = null;
    this.failure = null;
    this.errorBody = Buffer.alloc(0);
    this.capture = new SseCapture();
  }

  async start() {
    this._server = http.createServer((req, res) => this._handle(req, res));
    this._server.on('connection', (sock) => {
      this._activeSockets.add(sock);
      sock.on('close', () => this._activeSockets.delete(sock));
    });
    await new Promise((resolve, reject) => {
      this._server.once('error', reject);
      this._server.listen(0, '127.0.0.1', () => {
        const addr = this._server.address();
        this.url = `http://127.0.0.1:${addr.port}${this.prefix}`;
        resolve();
      });
    });
    return this.url;
  }

  errorText() {
    const text = this.errorBody.toString('utf8');
    if (!text) return '';
    try {
      const parsed = JSON.parse(text);
      if (typeof parsed?.error?.message === 'string') return parsed.error.message;
    } catch {
      // return raw text
    }
    return text;
  }

  _allowsAuthRetry() {
    if (this.authRetryUsed || this.status !== 401) return false;
    try {
      const parsed = JSON.parse(this.errorBody.toString('utf8'));
      if (parsed?.error?.type !== 'authentication_error') return false;
    } catch {
      return false;
    }
    this.authRetryUsed = true;
    this.errorBody = Buffer.alloc(0);
    this.capture = new SseCapture();
    return true;
  }

  _handle(req, res) {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    if (req.method !== 'POST' || reqUrl.pathname !== this.prefix + '/v1/messages' || req.headers.origin) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end('{"type":"error","error":{"type":"not_found_error","message":"Not found"}}');
      return;
    }

    if (this.cancelled || (this.used && !this._allowsAuthRetry())) {
      this.denied += 1;
      const body = '{"type":"error","error":{"type":"invalid_request_error","message":"PERSONA_MODEL_ADMISSION_CONSUMED"}}';
      res.writeHead(400, {
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(body)),
      });
      res.end(body);
      return;
    }
    this.used = true;

    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('error', (err) => {
      this.failure = err.code || err.name || 'RequestError';
    });
    req.on('end', () => {
      let payload = Buffer.concat(chunks);
      const isGzip = String(req.headers['content-encoding'] || '').toLowerCase() === 'gzip';
      let unpacked = payload;
      let decompressed = false;
      if (isGzip) {
        try {
          unpacked = zlib.gunzipSync(payload);
          decompressed = true;
        } catch {
          unpacked = payload;
        }
      }

      let modified = unpacked;
      if (this.oneShot) {
        modified = dropMessageBreakpoints(modified);
      } else if (this.queriedBlocks) {
        modified = pinMessageBreakpoints(modified, this.queriedBlocks);
      }

      if (modified !== unpacked) {
        payload = decompressed ? zlib.gzipSync(modified) : modified;
      }

      const fwdHeaders = {};
      for (const [k, v] of Object.entries(req.headers)) {
        const lower = k.toLowerCase();
        if (lower === 'host' || lower === 'connection' || lower === 'content-length' || lower === 'transfer-encoding') {
          continue;
        }
        fwdHeaders[k] = v;
      }
      fwdHeaders['host'] = this.upstreamUrl.host;
      fwdHeaders['content-length'] = String(payload.length);

      const transport = this.upstreamUrl.protocol === 'https:' ? https : http;
      const upstreamPath = (this.upstreamUrl.pathname.replace(/\/$/, '') || '')
        + '/v1/messages'
        + (reqUrl.search || '');

      const upReq = transport.request({
        hostname: this.upstreamUrl.hostname,
        port: this.upstreamUrl.port || (this.upstreamUrl.protocol === 'https:' ? 443 : 80),
        path: upstreamPath,
        method: 'POST',
        headers: fwdHeaders,
        timeout: this.timeoutMs,
      }, (upRes) => {
        this.status = upRes.statusCode || 0;
        const reqId = upRes.headers['request-id'];
        if (typeof reqId === 'string' && /^req_[A-Za-z0-9_-]{1,124}$/.test(reqId)) {
          this.requestId = reqId;
        }
        const rl = _extractRateLimitHeaders(upRes.headers);
        if (rl) this.rateLimit = rl;

        const outHeaders = {};
        for (const [k, v] of Object.entries(upRes.headers)) {
          const lower = k.toLowerCase();
          if (lower === 'connection' || lower === 'keep-alive' || lower === 'transfer-encoding') continue;
          outHeaders[k] = v;
        }
        res.writeHead(this.status, outHeaders);

        const isSse = this.status === 200
          && String(upRes.headers['content-type'] || '').toLowerCase().includes('text/event-stream');
        const bodyChunks = [];
        let bodyBytes = 0;
        const maxBodyBytes = this.status === 200 ? 2 * 1024 * 1024 : 32768;

        const handleDecodedChunk = (chunk) => {
          if (isSse) {
            this.capture.feed(chunk);
          } else if (bodyBytes < maxBodyBytes) {
            bodyChunks.push(chunk);
            bodyBytes += chunk.length;
          }
        };

        const finalizeCaptured = () => {
          if (this.status !== 200 && bodyChunks.length) {
            this.errorBody = Buffer.concat(bodyChunks);
          } else if (this.status === 200 && !isSse && !this.capture.complete && bodyChunks.length) {
            // Non-streaming JSON response fallback
            try {
              const parsed = JSON.parse(Buffer.concat(bodyChunks).toString('utf8'));
              if (parsed && parsed.content) {
                this.capture.message = parsed;
                this.capture.complete = true;
              }
            } catch {
              // ignore
            }
          }
        };

        // Transparently decompress gzip/deflate/br/zstd responses for our
        // internal SSE/JSON/error capture while forwarding the original bytes
        // and headers verbatim to the `claude` CLI child.
        const decompressor = _createDecompressor(upRes.headers['content-encoding']);
        let decompFailed = false;
        if (decompressor) {
          decompressor.on('data', (chunk) => handleDecodedChunk(chunk));
          decompressor.on('end', () => {
            finalizeCaptured();
            if (!res.writableEnded) res.end();
          });
          decompressor.on('error', () => {
            decompFailed = true;
            if (!res.writableEnded) res.end();
          });
        }

        upRes.on('data', (chunk) => {
          if (decompressor && !decompFailed) {
            try { decompressor.write(chunk); } catch { decompFailed = true; }
          } else if (!decompressor) {
            handleDecodedChunk(chunk);
          }
          if (!res.writableEnded) res.write(chunk);
        });

        upRes.on('end', () => {
          if (decompressor && !decompFailed) {
            try { decompressor.end(); } catch {
              finalizeCaptured();
              if (!res.writableEnded) res.end();
            }
          } else {
            finalizeCaptured();
            if (!res.writableEnded) res.end();
          }
        });

        upRes.on('error', (err) => {
          this.failure = err.code || err.name || 'UpstreamReadError';
          if (decompressor) { try { decompressor.destroy(); } catch {} }
          if (!res.writableEnded) res.destroy();
        });
      });

      this._activeUpstreamReqs.add(upReq);
      upReq.on('close', () => this._activeUpstreamReqs.delete(upReq));

      upReq.on('timeout', () => {
        this.failure = 'TimeoutError';
        upReq.destroy(new Error('Upstream request timed out'));
      });

      upReq.on('error', (err) => {
        if (!this.failure) this.failure = err.code || err.name || 'UpstreamError';
        if (!res.headersSent) {
          const msg = JSON.stringify({
            type: 'error',
            error: { type: 'api_error', message: `Relay upstream error: ${err.message}` },
          });
          res.writeHead(502, { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(msg)) });
          res.end(msg);
        } else if (!res.writableEnded) {
          res.destroy();
        }
      });

      upReq.end(payload);
    });
  }

  abort() {
    this.cancelled = true;
    for (const r of this._activeUpstreamReqs) {
      try { r.destroy(); } catch {}
    }
    this._activeUpstreamReqs.clear();
    for (const s of this._activeSockets) {
      try { s.destroy(); } catch {}
    }
    this._activeSockets.clear();
  }

  async close() {
    this.abort();
    if (!this._server) return;
    const srv = this._server;
    this._server = null;
    await new Promise((resolve) => {
      try { srv.close(() => resolve()); } catch { resolve(); }
    });
  }
}

module.exports = {
  AdmissionRelay,
  SseCapture,
  pinMessageBreakpoints,
  dropMessageBreakpoints,
  DEFAULT_UPSTREAM,
};
