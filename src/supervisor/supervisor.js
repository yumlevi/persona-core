'use strict';

/**
 * Self-edit supervisor.
 *
 * Runs as PID 1 (root) when SPORE_SRC_EDITABLE=true and keeps the agent
 * runtime as a child process running as the unprivileged spore user. It gives
 * the agent a way to change its own code without being able to brick itself:
 *
 *  - Every state of /app that is ever started is committed to a git repository
 *    the agent cannot write to (git dir on the data volume, root-only).
 *  - A start whose code differs from the last known-good state is a TRIAL: if
 *    the runtime exits or never reports healthy, the supervisor restores the
 *    known-good state and starts that instead. The failed state is kept under a
 *    `failed/…` tag so the agent can read what it got wrong.
 *  - Edits survive a container rebuild: on a fresh container the image's code
 *    is recorded as the new baseline and the agent's edits are merged on top;
 *    a merge conflict archives the edits and starts from the image.
 *
 * This file lives outside /app on purpose, so a self-edit cannot break it.
 */

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { execFileSync, spawn } = require('node:child_process');

const env = process.env;
const WORK = env.SPORE_SELF_WORK_TREE || '/app';
const SELF_DIR = env.SPORE_SELF_DIR || '/data/self';
const GIT_DIR = path.join(SELF_DIR, 'git');
const STATUS_FILE = path.join(SELF_DIR, 'status.json');
const MARKER = env.SPORE_SELF_MARKER || '/var/lib/spore-supervisor/applied';
const SOCKET = env.SPORE_SELF_SOCKET || '/run/spore-supervisor/control.sock';
const CHILD_UID = Number(env.SPORE_SELF_UID || 2000);
const CHILD_GID = Number(env.SPORE_SELF_GID || 2000);
const NO_DROP = env.SPORE_SELF_NO_DROP === '1';
const CHILD_CMD = env.SPORE_SELF_CHILD_CMD ? JSON.parse(env.SPORE_SELF_CHILD_CMD) : ['node', 'index.js'];
const HEALTH_URL = env.SPORE_SELF_HEALTH_URL || `http://127.0.0.1:${env.SPORE_HEALTH_PORT || 18790}/health`;
const TRIAL_MS = Number(env.SPORE_SELF_TRIAL_SECONDS || 180) * 1000;
const SETTLE_MS = Number(env.SPORE_SELF_SETTLE_SECONDS || 15) * 1000;
const STOP_GRACE_MS = Number(env.SPORE_SELF_STOP_GRACE_SECONDS || 15) * 1000;
const RAPID_EXIT_MS = 120000;
const MAX_DIFF_CHARS = 60000;

const EXCLUDES = ['node_modules/', '__pycache__/', '*.pyc', '.env', '.env.*', 'tools-default/', '*.db', '*.db-shm', '*.db-wal', '*.log'];

function log(message) {
  process.stdout.write(`[supervisor] ${message}\n`);
}

function git(args, options = {}) {
  const full = [
    '--git-dir', GIT_DIR, '--work-tree', WORK,
    '-c', 'safe.directory=*', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fileMode=false',
    '-c', 'user.name=spore-supervisor', '-c', 'user.email=supervisor@spore.invalid',
    '-c', 'gc.auto=0', '-c', 'advice.detachedHead=false',
    ...args,
  ];
  return execFileSync('git', full, {
    cwd: WORK,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: env.PATH, HOME: '/root', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', ...(options.env || {}) },
  }).trim();
}

function gitOk(args, options) {
  try { git(args, options); return true; } catch { return false; }
}

const rev = ref => git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
const tree = ref => git(['rev-parse', '--verify', '--quiet', `${ref}^{tree}`]);
const revOrNull = ref => { try { return rev(ref); } catch { return null; } };
const short = sha => (sha ? sha.slice(0, 10) : null);
const stamp = () => new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');

function fixOwnership() {
  if (NO_DROP) return;
  try {
    execFileSync('find', [WORK, '-path', path.join(WORK, 'node_modules'), '-prune', '-o', '!', '-user', String(CHILD_UID), '-exec', 'chown', '-h', `${CHILD_UID}:${CHILD_GID}`, '{}', '+'], { stdio: 'ignore' });
  } catch (e) { log(`ownership fix failed: ${e.message}`); }
}

function readStatus() {
  try { return JSON.parse(fs.readFileSync(STATUS_FILE, 'utf8')); } catch { return {}; }
}

function writeStatus(patch) {
  const next = { ...readStatus(), ...patch, updatedAt: new Date().toISOString() };
  fs.writeFileSync(STATUS_FILE, JSON.stringify(next, null, 2));
  try { fs.chmodSync(STATUS_FILE, 0o644); } catch {}
  return next;
}

/** Commit whatever is in the work tree. Returns the commit that now holds it. */
function snapshot(message) {
  git(['add', '-A']);
  if (!gitOk(['diff', '--cached', '--quiet'])) {
    git(['commit', '-q', '-m', message]);
    log(`checkpoint ${short(rev('HEAD'))}: ${message}`);
  }
  return rev('HEAD');
}

/** Make the work tree identical to `ref`, removing files `ref` does not have. */
function resetTo(ref) {
  git(['reset', '-q', '--hard', ref]);
  git(['clean', '-qfd']);
  fixOwnership();
}

function initRepository() {
  fs.mkdirSync(SELF_DIR, { recursive: true });
  fs.mkdirSync(GIT_DIR, { recursive: true, mode: 0o700 });
  fs.chmodSync(GIT_DIR, 0o700);
  if (fs.existsSync(path.join(GIT_DIR, 'HEAD'))) return false;
  git(['init', '-q', '-b', 'self']);
  fs.mkdirSync(path.join(GIT_DIR, 'info'), { recursive: true });
  fs.writeFileSync(path.join(GIT_DIR, 'info', 'exclude'), EXCLUDES.join('\n') + '\n');
  git(['add', '-A']);
  git(['commit', '-q', '--allow-empty', '-m', 'image baseline']);
  git(['tag', '-f', 'image']);
  git(['tag', '-f', 'good']);
  log(`initialised restore history at ${GIT_DIR}`);
  return true;
}

/**
 * A fresh container holds the image's code, not the agent's edits. Record the
 * image as the baseline and put the edits back on top of it.
 */
function applyToFreshContainer() {
  const tmpIndex = path.join(GIT_DIR, `index.image.${process.pid}`);
  let imageTree;
  try {
    git(['add', '-A'], { env: { GIT_INDEX_FILE: tmpIndex } });
    imageTree = git(['write-tree'], { env: { GIT_INDEX_FILE: tmpIndex } });
  } finally {
    try { fs.unlinkSync(tmpIndex); } catch {}
  }
  const oldImage = rev('image');
  const oldImageTree = tree('image');
  const imageChanged = imageTree !== oldImageTree;
  if (imageChanged) {
    const commit = git(['commit-tree', imageTree, '-p', oldImage, '-m', `image ${new Date().toISOString()}`]);
    git(['tag', '-f', 'image', commit]);
    log(`new image code recorded as ${short(commit)}`);
  }
  const hasEdits = tree('HEAD') !== oldImageTree;
  if (!hasEdits) {
    resetTo('image');
    git(['tag', '-f', 'good', 'image']);
    return;
  }
  if (!imageChanged) {
    resetTo('HEAD');
    log(`re-applied self-edits (${short(rev('HEAD'))}) to the fresh container`);
    return;
  }
  // Both moved: merge the new image into the agent's edits.
  resetTo('HEAD');
  const before = rev('HEAD');
  if (gitOk(['merge', '-q', '--no-edit', '-m', 'merge new image into self-edits', 'image'])) {
    fixOwnership();
    git(['tag', '-f', 'good', 'image']);
    log('merged self-edits onto the new image; starting them as a trial');
    writeStatus({ merge: { at: new Date().toISOString(), result: 'merged', edits: short(before) } });
    return;
  }
  gitOk(['merge', '--abort']);
  const archive = `archived/${stamp()}`;
  git(['tag', '-f', archive, before]);
  resetTo('image');
  git(['tag', '-f', 'good', 'image']);
  log(`self-edits conflict with the new image; archived as ${archive} and starting from the image`);
  writeStatus({ merge: { at: new Date().toISOString(), result: 'conflict', archivedAs: archive, edits: short(before) } });
}

// ── child process ────────────────────────────────────────────────────

let child = null;
let stopping = false;
let restartRequested = null;
const logTail = [];

function remember(chunk) {
  for (const line of String(chunk).split('\n')) {
    if (!line) continue;
    logTail.push(line.length > 400 ? `${line.slice(0, 400)}…` : line);
    if (logTail.length > 80) logTail.shift();
  }
}

function startChild() {
  const [cmd, ...args] = NO_DROP ? CHILD_CMD : ['setpriv', `--reuid=${CHILD_UID}`, `--regid=${CHILD_GID}`, '--init-groups', ...CHILD_CMD];
  process.umask(0o002);
  const proc = spawn(cmd, args, { cwd: WORK, env: { ...env, SPORE_SELF_SOCKET: SOCKET, SPORE_SELF_STATUS_FILE: STATUS_FILE }, stdio: ['ignore', 'pipe', 'pipe'] });
  proc.stdout.on('data', d => { process.stdout.write(d); remember(d); });
  proc.stderr.on('data', d => { process.stderr.write(d); remember(d); });
  return proc;
}

function waitExit(proc) {
  return new Promise(resolve => {
    if (proc.exitCode !== null || proc.signalCode !== null) return resolve({ code: proc.exitCode, signal: proc.signalCode });
    proc.once('exit', (code, signal) => resolve({ code, signal }));
    proc.once('error', error => { remember(`spawn error: ${error.message}`); resolve({ code: 127, signal: null }); });
  });
}

async function stopChild(proc) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  try { proc.kill('SIGTERM'); } catch {}
  const timer = setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} }, STOP_GRACE_MS);
  await waitExit(proc);
  clearTimeout(timer);
}

function healthy() {
  return new Promise(resolve => {
    const req = http.get(HEALTH_URL, { timeout: 3000 }, res => { res.resume(); resolve(res.statusCode === 200); });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
  });
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** Resolves 'healthy', 'exited' or 'timeout' for a trial start. */
async function watchTrial(proc) {
  const deadline = Date.now() + TRIAL_MS;
  const exited = () => proc.exitCode !== null || proc.signalCode !== null;
  while (Date.now() < deadline) {
    if (exited()) return 'exited';
    if (stopping || restartRequested) return 'interrupted';
    if (await healthy()) {
      // Healthy once is not enough: a boot that dies seconds later is still broken.
      const settleUntil = Date.now() + SETTLE_MS;
      while (Date.now() < settleUntil) {
        if (exited()) return 'exited';
        await sleep(500);
      }
      return (await healthy()) ? 'healthy' : 'exited';
    }
    await sleep(1500);
  }
  return 'timeout';
}

async function run() {
  let rapidExits = [];
  let backoff = 1000;
  while (!stopping) {
    const head = snapshot('edits present at start');
    const trial = tree('HEAD') !== tree('good');
    const reason = restartRequested;
    restartRequested = null;
    logTail.length = 0;
    log(`starting runtime at ${short(head)}${trial ? ' (trial: code differs from last known-good)' : ''}`);
    child = startChild();
    const startedAt = Date.now();

    if (trial) {
      let outcome = await watchTrial(child);
      // Being told to stop or restart mid-trial says nothing about the code.
      if (stopping || restartRequested) outcome = 'interrupted';
      if (outcome === 'healthy') {
        git(['tag', '-f', 'good', 'HEAD']);
        log(`trial passed; ${short(head)} is now the known-good state`);
        writeStatus({ boot: { at: new Date().toISOString(), result: 'ok', trial: true, head: short(head), reason: reason || null } });
      } else if (outcome === 'exited' || outcome === 'timeout') {
        await stopChild(child);
        const failed = `failed/${stamp()}`;
        git(['tag', '-f', failed, head]);
        const tail = logTail.slice(-40);
        resetTo('good');
        log(`trial failed (${outcome}); restored known-good ${short(rev('good'))}, failed state kept as ${failed}`);
        writeStatus({ boot: { at: new Date().toISOString(), result: 'rolled_back', why: outcome === 'timeout' ? 'never became healthy' : 'exited during start', failedRef: failed, restoredTo: short(rev('good')), reason: reason || null, logTail: tail } });
        continue;
      }
    } else {
      writeStatus({ boot: { ...(readStatus().boot || {}), lastStart: new Date().toISOString() } });
    }

    const exit = await waitExit(child);
    child = null;
    if (stopping) return exit.code ?? 0;
    const lived = Date.now() - startedAt;
    log(`runtime exited (code ${exit.code}, signal ${exit.signal}) after ${Math.round(lived / 1000)}s`);

    if (restartRequested) { backoff = 1000; continue; }

    // A known-good state that keeps dying: fall back to the image's own code.
    const now = Date.now();
    rapidExits = rapidExits.filter(t => now - t < RAPID_EXIT_MS);
    if (lived < 60000) rapidExits.push(now);
    if (rapidExits.length >= 3 && tree('HEAD') !== tree('image')) {
      const failed = `failed/${stamp()}`;
      git(['tag', '-f', failed, 'HEAD']);
      resetTo('image');
      git(['tag', '-f', 'good', 'image']);
      rapidExits = [];
      log(`runtime keeps exiting; restored the image's code, previous state kept as ${failed}`);
      writeStatus({ boot: { at: new Date().toISOString(), result: 'rolled_back', why: 'crash loop', failedRef: failed, restoredTo: 'image', logTail: logTail.slice(-40) } });
      continue;
    }
    backoff = lived > 60000 ? 1000 : Math.min(backoff * 2, 30000);
    await sleep(backoff);
  }
  return 0;
}

// ── control socket ───────────────────────────────────────────────────

const REF = /^(?!-)[A-Za-z0-9_./~^-]{1,100}$/;
const slug = text => String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);

function resolveRef(ref) {
  if (!REF.test(String(ref || ''))) throw new Error('invalid checkpoint reference');
  const sha = revOrNull(ref);
  if (!sha) throw new Error(`unknown checkpoint: ${ref}`);
  return sha;
}

function changedFiles(from, to) {
  const args = ['diff', '--name-status', from];
  if (to) args.push(to);
  const out = git(args);
  return out ? out.split('\n').map(line => { const [status, ...rest] = line.split('\t'); return { status, path: rest.join(' -> ') }; }) : [];
}

const actions = {
  status() {
    git(['add', '-A', '--intent-to-add']);
    const uncommitted = changedFiles('HEAD');
    const vsGood = changedFiles('good');
    const vsImage = changedFiles('image');
    const state = readStatus();
    return {
      head: short(rev('HEAD')),
      knownGood: short(rev('good')),
      image: short(rev('image')),
      running: Boolean(child),
      uncommitted,
      pendingRestart: vsGood.length > 0,
      changedSinceKnownGood: vsGood,
      changedSinceImage: vsImage.length > 60 ? { count: vsImage.length, first: vsImage.slice(0, 60) } : vsImage,
      lastBoot: state.boot || null,
      lastMerge: state.merge || null,
    };
  },
  history({ limit } = {}) {
    const n = Math.max(1, Math.min(Number(limit) || 25, 100));
    const out = git(['log', `-${n}`, '--format=%h%x09%cI%x09%D%x09%s']);
    const checkpoints = out ? out.split('\n').map(line => { const [id, at, refs, ...subject] = line.split('\t'); return { id, at, refs: refs || undefined, message: subject.join('\t') }; }) : [];
    const tags = git(['tag', '--list', 'failed/*', 'archived/*', '--sort=-creatordate', '--format=%(refname:short)%09%(objectname:short)']);
    return { checkpoints, setAside: tags ? tags.split('\n').slice(0, 20).map(line => { const [ref, id] = line.split('\t'); return { ref, id }; }) : [] };
  },
  checkpoint({ label } = {}) {
    const name = slug(label) || 'manual';
    const head = snapshot(`checkpoint: ${String(label || 'manual').slice(0, 120)}`);
    const tag = `cp/${stamp()}-${name}`;
    git(['tag', '-f', tag, head]);
    return { id: short(head), ref: tag };
  },
  diff({ from, to, path: file, stat } = {}) {
    git(['add', '-A', '--intent-to-add']);
    const args = ['diff', '--no-color'];
    if (stat) args.push('--stat');
    args.push(resolveRef(from || 'good'));
    if (to) args.push(resolveRef(to));
    if (file) {
      const rel = path.relative(WORK, path.resolve(WORK, String(file)));
      if (rel.startsWith('..')) throw new Error('path is outside the source tree');
      args.push('--', rel);
    }
    const out = git(args);
    return out.length > MAX_DIFF_CHARS
      ? { diff: out.slice(0, MAX_DIFF_CHARS), truncated: true, hint: 'Pass `path` to see one file, or `stat: true` for a summary.' }
      : { diff: out || '(no differences)' };
  },
  restore({ ref } = {}) {
    const target = resolveRef(ref || 'good');
    const before = snapshot('state before restore');
    git(['tag', '-f', `before-restore/${stamp()}`, before]);
    git(['read-tree', '-u', '--reset', target]);
    git(['clean', '-qfd']);
    if (!gitOk(['diff', '--cached', '--quiet'])) git(['commit', '-q', '-m', `restore to ${ref || 'good'} (${short(target)})`]);
    fixOwnership();
    return { restoredTo: short(target), previousStateKeptAs: short(before), restartRequired: tree('HEAD') !== tree('good') || Boolean(child), note: 'Files are restored on disk. The running process still has the old code loaded until it restarts.' };
  },
  restart({ reason } = {}) {
    const head = snapshot(`before restart: ${String(reason || 'self-edit').slice(0, 120)}`);
    restartRequested = String(reason || 'self-edit').slice(0, 200);
    const proc = child;
    setTimeout(() => { void stopChild(proc); }, 250);
    return { restarting: true, head: short(head), trial: tree('HEAD') !== tree('good') };
  },
};

function serveControl() {
  fs.mkdirSync(path.dirname(SOCKET), { recursive: true });
  try { fs.unlinkSync(SOCKET); } catch {}
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; if (body.length > 65536) req.destroy(); });
    req.on('end', () => {
      const name = (req.url || '').replace(/^\/+/, '').split('?')[0];
      let payload;
      let code = 200;
      try {
        if (!Object.prototype.hasOwnProperty.call(actions, name)) throw Object.assign(new Error(`unknown action: ${name}`), { status: 404 });
        payload = actions[name](body ? JSON.parse(body) : {});
      } catch (e) {
        code = e.status || 400;
        payload = { error: String(e.stderr || e.message || e).trim().slice(0, 600) };
      }
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
    });
  });
  server.listen(SOCKET, () => {
    try {
      if (!NO_DROP) { fs.chownSync(path.dirname(SOCKET), 0, CHILD_GID); fs.chownSync(SOCKET, 0, CHILD_GID); }
      fs.chmodSync(path.dirname(SOCKET), 0o750);
      fs.chmodSync(SOCKET, 0o660);
    } catch (e) { log(`socket permissions: ${e.message}`); }
  });
  return server;
}

async function main() {
  const created = initRepository();
  if (!fs.existsSync(MARKER)) {
    if (!created) applyToFreshContainer();
    fs.mkdirSync(path.dirname(MARKER), { recursive: true });
    fs.writeFileSync(MARKER, new Date().toISOString());
  }
  fixOwnership();
  const server = serveControl();
  const shutdown = signal => {
    if (stopping) return;
    stopping = true;
    log(`${signal} received; stopping runtime`);
    void stopChild(child);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  const code = await run();
  server.close();
  try { fs.unlinkSync(SOCKET); } catch {}
  process.exit(code);
}

main().catch(error => {
  // The supervisor must never be the reason the agent is down: run it unsupervised.
  log(`fatal: ${error.stack || error.message}; starting runtime without self-edit protection`);
  const proc = startChild();
  process.on('SIGTERM', () => { try { proc.kill('SIGTERM'); } catch {} });
  proc.on('exit', code => process.exit(code ?? 1));
});
