'use strict';

/**
 * crash-recorder.js: why did the process die?
 *
 * Every exit path normally logs only to container stdout, which is gone once
 * the container is recreated. This appends one JSON line per event to
 * <dataDir>/crash-recorder/events.jsonl, on the volume that survives:
 *
 *   boot                first start in a process. Carries the previous
 *                       process's last heartbeat and whether it ended with a
 *                       recorded exit. previousUnclean:true means nothing
 *                       could run in-process: SIGKILL, an out-of-memory kill,
 *                       a host or docker kill, or a native abort.
 *   uncaughtException   message + stack (rate limited)
 *   unhandledRejection  reason (rate limited)
 *   signal              SIGTERM / SIGINT / SIGHUP received
 *   exit                the process 'exit' event with its exit code
 *
 * Every record carries pid, uptime, memory use, the V8 heap limit and the
 * number of running turns. A heartbeat file is rewritten every 15 s so an
 * unclean death can be dated. Fatal V8/native errors write a Node report to
 * <dir>/reports.
 *
 * It only records. No exits, no memory caps, no behaviour change.
 * Off: config.crashRecorder === false, or env SPORE_CRASH_RECORDER=off.
 */

const fs = require('fs');
const path = require('path');

const MAX_BYTES = 5 * 1024 * 1024;
const HEARTBEAT_MS = 15000;

let state = null;

function isOff() {
  return /^(off|0|false)$/i.test(String(process.env.SPORE_CRASH_RECORDER || '').trim());
}

function snapshot() {
  const out = { pid: process.pid, uptimeSec: Math.round(process.uptime()) };
  try {
    const mu = process.memoryUsage();
    const mb = (x) => Math.round(x / 1048576);
    Object.assign(out, { rssMb: mb(mu.rss), heapUsedMb: mb(mu.heapUsed), heapTotalMb: mb(mu.heapTotal), externalMb: mb(mu.external) });
  } catch { /* best effort */ }
  try { out.heapLimitMb = Math.round(require('v8').getHeapStatistics().heap_size_limit / 1048576); } catch { /* best effort */ }
  try { out.activeRuns = typeof state?.getActiveRuns === 'function' ? state.getActiveRuns() : null; } catch { out.activeRuns = null; }
  return out;
}

function append(dir, record) {
  if (isOff()) return false;
  try {
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'events.jsonl');
    try { if (fs.statSync(file).size > MAX_BYTES) fs.renameSync(file, file + '.1'); } catch { /* no file yet */ }
    fs.appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), ...record, ...snapshot() }) + '\n');
    return true;
  } catch {
    return false;
  }
}

function errorInfo(e) {
  if (e instanceof Error) {
    return { name: e.name, message: String(e.message).slice(0, 1000), stack: String(e.stack || '').slice(0, 4000) };
  }
  let text;
  try { text = typeof e === 'string' ? e : JSON.stringify(e); } catch { text = String(e); }
  return { message: String(text).slice(0, 1000) };
}

// The same message at most once a minute, and at most 120 error records an hour.
function allow(st, kind, message) {
  const now = Date.now();
  if (now - st.hourStart > 3600e3) { st.hourStart = now; st.hourCount = 0; }
  const key = kind + '|' + String(message).slice(0, 200);
  if (now - (st.lastByMessage.get(key) || 0) < 60e3 || st.hourCount >= 120) { st.suppressed += 1; return false; }
  st.lastByMessage.set(key, now);
  if (st.lastByMessage.size > 500) st.lastByMessage.delete(st.lastByMessage.keys().next().value);
  st.hourCount += 1;
  return true;
}

function writeHeartbeat(dir) {
  if (isOff()) return;
  try {
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'heartbeat.json');
    fs.writeFileSync(file + '.tmp', JSON.stringify({ ts: new Date().toISOString(), ...snapshot() }));
    fs.renameSync(file + '.tmp', file);
  } catch { /* best effort */ }
}

/** What the previous process left behind: its last heartbeat and last recorded event. */
function readPrevious(dir) {
  let heartbeat = null;
  let last = null;
  try { heartbeat = JSON.parse(fs.readFileSync(path.join(dir, 'heartbeat.json'), 'utf8')); } catch { /* first run */ }
  try {
    const file = path.join(dir, 'events.jsonl');
    const size = fs.statSync(file).size;
    const fd = fs.openSync(file, 'r');
    const n = Math.min(size, 65536);
    const buf = Buffer.alloc(n);
    fs.readSync(fd, buf, 0, n, size - n);
    fs.closeSync(fd);
    const lines = buf.toString('utf8').trim().split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      try { last = JSON.parse(lines[i]); break; } catch { /* partial line */ }
    }
  } catch { /* no events yet */ }
  const exitedCleanly = !!(last && last.event === 'exit' && heartbeat && last.ts >= heartbeat.ts);
  return {
    previousHeartbeat: heartbeat,
    previousLastEvent: last
      ? { ts: last.ts, event: last.event, code: last.code ?? null, signal: last.signal ?? last.afterSignal ?? null, message: last.message ?? null }
      : null,
    previousUnclean: heartbeat ? !exitedCleanly : null,
  };
}

/**
 * Start recording. Call once, after the app has installed its own signal
 * handlers. Returns { dir, previous } so the caller can log an unclean exit.
 */
function start({ dataDir = '/data', getActiveRuns = null, enabled = true } = {}) {
  if (state) return state.result;
  const dir = path.join(dataDir, 'crash-recorder');
  if (!enabled || isOff()) {
    state = { result: { dir, previous: null, enabled: false } };
    return state.result;
  }
  const st = {
    dir, getActiveRuns,
    lastByMessage: new Map(), hourStart: Date.now(), hourCount: 0, suppressed: 0,
    signal: null, timer: null, result: null,
  };
  state = st;
  const previous = readPrevious(dir);
  append(dir, { event: 'boot', ...previous });

  process.on('uncaughtException', (e, origin) => {
    try {
      const info = errorInfo(e);
      if (allow(st, 'uncaught', info.message)) append(dir, { event: 'uncaughtException', origin: origin || null, ...info, suppressedBefore: st.suppressed });
    } catch { /* never throw here */ }
  });
  process.on('unhandledRejection', (reason) => {
    try {
      const info = errorInfo(reason);
      if (allow(st, 'rejection', info.message)) append(dir, { event: 'unhandledRejection', ...info, suppressedBefore: st.suppressed });
    } catch { /* never throw here */ }
  });
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    // Only observe signals something already handles: a lone listener would
    // replace Node's default terminate-on-signal and change behaviour.
    if (process.listenerCount(sig) === 0) continue;
    process.on(sig, () => { try { st.signal = sig; append(dir, { event: 'signal', signal: sig }); } catch { /* silent */ } });
  }
  process.on('exit', (code) => { try { append(dir, { event: 'exit', code, afterSignal: st.signal || null }); } catch { /* silent */ } });

  try {
    if (process.report) {
      process.report.reportOnFatalError = true;
      process.report.directory = path.join(dir, 'reports');
      fs.mkdirSync(process.report.directory, { recursive: true });
    }
  } catch { /* best effort */ }

  st.timer = setInterval(() => writeHeartbeat(dir), HEARTBEAT_MS);
  st.timer.unref?.();
  writeHeartbeat(dir);
  st.result = { dir, previous, enabled: true };
  return st.result;
}

/** One line describing how the previous process ended, or null on a first run. */
function describePrevious(previous) {
  if (!previous || previous.previousUnclean === null) return null;
  const hb = previous.previousHeartbeat;
  if (previous.previousUnclean) {
    return `previous process ended WITHOUT a recorded exit (killed, out of memory, or host restart). Last heartbeat ${hb?.ts || 'unknown'}, `
      + `uptime ${hb?.uptimeSec ?? '?'}s, rss ${hb?.rssMb ?? '?'} MB of a ${hb?.heapLimitMb ?? '?'} MB heap limit, ${hb?.activeRuns ?? '?'} turn(s) running`;
  }
  const last = previous.previousLastEvent;
  return `previous process exited cleanly (code ${last?.code ?? '?'}${last?.signal ? ', after ' + last.signal : ''}) at ${last?.ts || 'unknown'}`;
}

module.exports = { start, readPrevious, describePrevious, snapshot, _reset: () => { if (state?.timer) clearInterval(state.timer); state = null; } };
