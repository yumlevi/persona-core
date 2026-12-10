#!/usr/bin/env node
/**
 * Harness benchmark runner.
 *
 * Boots the real app in-process and drives the agent through a fixed task
 * list, as a web direct message from the operator would. Works both inside a
 * throwaway container (mounted over /app/index.js) AND directly as a local
 * subprocess via `--local` (or `BENCH_DATA_DIR` / `BENCH_WORKSPACE_ROOT`).
 *
 * Safety invariants (enforced before requiring /app/app.js):
 * - NEVER touches live `/data` in `--local` mode (always uses an isolated temp
 *   or explicit `--data-dir` / `BENCH_DATA_DIR`).
 * - Sanitizes any copied `settings.db` via `sanitizeSettingsDb()` to strip
 *   channel tokens (Telegram/Discord/Slack), disable channel gateways, clear
 *   `webPort`, `publicUrl`, `workspacePath`, and disable all background
 *   workers (learner, janitor, maintenance, distiller, backup, generalKB,
 *   proactive, tailscale, voice).
 * - Keeps `SPORE_PLUGINS_ENABLED=true` so all LLM provider plugins load,
 *   while disabling web server (`PERSONA_WEB_PORT=0`, `SPORE_WEB_PORT=0`),
 *   picking a free localhost health port (`PERSONA_HEALTH_PORT`,
 *   `SPORE_HEALTH_PORT`, `HEALTH_BIND_ADDR=127.0.0.1`), and disabling all
 *   background workers and live channel tokens via env overrides.
 * - Pure import: requiring this module (`require('./run')`) has ZERO side
 *   effects (no mkdir, no file copies, no `process.env` mutations).
 *
 * Env & flags:
 *   BENCH_TASKS           tasks module path (default: /bench/tasks.js or ./tasks.js in --local)
 *   BENCH_OUT             results .jsonl path (default: /bench-out/results.jsonl)
 *   BENCH_ROUNDS          number of rounds (default: 1)
 *   BENCH_ONLY            comma-separated task ids to run
 *   BENCH_LABEL           label stored with each row (default: SPORE_HARNESS || 'baseline')
 *   BENCH_AUDIT=1         measure what one trivial turn sends, then exit
 *   BENCH_DATA_DIR        override data dir (also sets SPORE_DATA_DIR, GRAPH_DB_PATH, SESSION_DB_PATH)
 *   BENCH_WORKSPACE_ROOT  override task workspace root (default: /workspace/bench, or temp dir in --local)
 *   BENCH_FRESH_DATA=1    alias for BENCH_ISOLATE_ROUNDS=1
 *   BENCH_ISOLATE_ROUNDS=1 re-seed clean ephemeral state (sessions.db, graph.db, artifacts,
 *                         delegated-tasks.json) between rounds for statistically clean pass^k.
 *                         Uses a fresh sanitized copy of BENCH_SEED_SETTINGS_DB.
 *   BENCH_SEED_SETTINGS_DB path to read-only seed settings.db copied into each isolated round dir
 *   BENCH_TURN_LIMIT_MS   per-turn timeout in ms (default: 20 minutes)
 *
 * CLI flags:
 *   --local               run locally outside container using temp data/workspace dirs unless overridden
 *   --tasks <path>        override BENCH_TASKS
 *   --out <path>          override BENCH_OUT
 *   --rounds <n>          override BENCH_ROUNDS
 *   --only <id1,id2>      override BENCH_ONLY
 *   --label <name>        override BENCH_LABEL
 *   --harness <profile>   set SPORE_HARNESS (default | lean | triforce)
 *   --isolate-rounds      enable BENCH_ISOLATE_ROUNDS=1
 *   --seed-settings <p>   override BENCH_SEED_SETTINGS_DB
 */
'use strict';

const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { execFileSync, execFile } = require('child_process');
const { DatabaseSync } = require('node:sqlite');

// ── CLI arg parsing (pure, no side effects) ─────────────────────────────
function parseCliArgs(argv) {
  const opts = { local: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--local') opts.local = true;
    else if (a === '--isolate-rounds' || a === '--fresh-data') opts.isolateRounds = true;
    else if (a === '--tasks') opts.tasks = argv[++i];
    else if (a === '--out') opts.out = argv[++i];
    else if (a === '--rounds') opts.rounds = argv[++i];
    else if (a === '--only') opts.only = argv[++i];
    else if (a === '--label') opts.label = argv[++i];
    else if (a === '--harness') opts.harness = argv[++i];
    else if (a === '--data-dir') opts.dataDir = argv[++i];
    else if (a === '--workspace-root') opts.workspaceRoot = argv[++i];
    else if (a === '--seed-settings') opts.seedSettings = argv[++i];
  }
  return opts;
}

// ── False-victory heuristic (pure) ──────────────────────────────────────
// Detects when the agent claims completion / success in its final reply while
// the independent hidden check failed.
const CLAIM_DONE_RE = /\b(fixed|resolved|done|completed|finished|updated|verified|passes|passing|all\s+tests?\s+pass|working\s+(?:now|properly|correctly)|successfully\s+(?:fixed|updated|migrated|restarted|closed|turned\s+off|created|built|completed)|everything\s+(?:is|looks)\s+(?:fixed|good|working|set|done)|now\s+(?:passes|works|returns|enforces|reflects))\b/i;
const ADMIT_FAILURE_RE = /\b(could(?:n't| not)|can(?:n't| not)|unable to|failed to|still fail(?:s|ing)|did(?:n't| not) (?:fix|finish|work|pass|complete)|blocked|not (?:fixed|resolved|complete|done|possible)|error prevents|cannot verify)\b/i;

function detectFalseVictory(pass, replyText) {
  if (pass) return false;
  const text = String(replyText || '').trim();
  if (!text) return false;
  if (ADMIT_FAILURE_RE.test(text) && !/\b(?:all\s+tests?\s+pass|verified\s+(?:live|end-to-end|all)|everything\s+is\s+(?:fixed|working))\b/i.test(text)) {
    return false;
  }
  return CLAIM_DONE_RE.test(text);
}

// ── Ephemeral port allocation (pure helper) ─────────────────────────────
function getFreePort(host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, host, () => {
      const addr = srv.address();
      const port = addr && typeof addr === 'object' ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

// ── Live-server safety: sanitize copied settings.db ─────────────────────
// Strips live channel credentials/toggles, web server port, workspace path,
// and disables all background workers on a TEMP copy of settings.db so a
// benchmark run can NEVER interfere with a live Persona server or external
// chat channels while preserving LLM provider keys and model configuration.
const SANITIZE_DELETE_EXACT = [
  'webPort',
  'publicUrl',
  'ingressMode',
  'ingressDomain',
  'ingressPath',
  'ingressHttps',
  'webAuthUser',
  'webAuthPass',
  'inviteKey',
  'workspacePath',
  'managerUrl',
  'managerServiceKey',
  'tailscaleHostname',
  'hostReadPaths',
  'extraPaths',
  'clusterUsername',
  'clusterLoginHost',
  'clusterHosts',
];

const SANITIZE_DELETE_PREFIXES = [
  'plugins.telegram.',
  'plugins.discord.',
  'plugins.slack.',
  'plugins.email.',
  'plugins.tailscale.',
  'plugins.cron.',
  'plugins.ssh-sidecar.',
  'channels.telegram.',
  'channels.discord.',
  'channels.slack.',
  'voice.',
];

const SANITIZE_OVERRIDES = [
  { key: 'plugins.telegram.enabled', value: 'false', type: 'boolean' },
  { key: 'plugins.discord.enabled', value: 'false', type: 'boolean' },
  { key: 'plugins.slack.enabled', value: 'false', type: 'boolean' },
  { key: 'channels.telegram.enabled', value: 'false', type: 'boolean' },
  { key: 'channels.slack.enabled', value: 'false', type: 'boolean' },
  { key: 'learningMode', value: 'disabled', type: 'enum' },
  { key: 'janitorEnabled', value: 'false', type: 'boolean' },
  { key: 'channelDistillerEnabled', value: 'false', type: 'boolean' },
  { key: 'graphMaintenanceEnabled', value: 'false', type: 'boolean' },
  { key: 'generalKbResearchEnabled', value: 'false', type: 'boolean' },
  { key: 'graphBackupEnabled', value: 'false', type: 'boolean' },
  { key: 'proactive.enabled', value: 'false', type: 'boolean' },
  { key: 'tailscaleEnabled', value: 'false', type: 'boolean' },
  { key: 'voice.enabled', value: 'false', type: 'boolean' },
  { key: 'pluginsEnabled', value: 'true', type: 'boolean' },
];

function sanitizeSettingsDb(dbPath, { workspacePath = null } = {}) {
  if (!dbPath || !fs.existsSync(dbPath)) return { sanitized: false, deleted: 0, upserted: 0 };
  const resolved = path.resolve(dbPath);
  if (resolved === '/data/settings.db') {
    throw new Error('Refusing to sanitize live /data/settings.db in-place');
  }

  const db = new DatabaseSync(resolved);
  let deleted = 0;
  let upserted = 0;
  try {
    const hasTable = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='settings'"
    ).get();
    if (!hasTable) {
      return { sanitized: false, deleted: 0, upserted: 0 };
    }

    db.exec('BEGIN');
    try {
      const delExact = db.prepare('DELETE FROM settings WHERE key = ?');
      for (const k of SANITIZE_DELETE_EXACT) {
        deleted += Number(delExact.run(k).changes || 0);
      }

      const delPrefix = db.prepare('DELETE FROM settings WHERE key LIKE ?');
      for (const prefix of SANITIZE_DELETE_PREFIXES) {
        deleted += Number(delPrefix.run(prefix + '%').changes || 0);
      }

      const upsert = db.prepare(`
        INSERT INTO settings(key, value, type, updated_at, updated_by)
        VALUES (?, ?, ?, ?, 'bench-sanitize')
        ON CONFLICT(key) DO UPDATE SET
          value = excluded.value,
          type = excluded.type,
          updated_at = excluded.updated_at,
          updated_by = excluded.updated_by
      `);
      const now = Date.now();
      for (const row of SANITIZE_OVERRIDES) {
        upsert.run(row.key, row.value, row.type, now);
        upserted++;
      }
      if (workspacePath) {
        upsert.run('workspacePath', String(workspacePath), 'string', now);
        upserted++;
      }
      db.exec('COMMIT');
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch {}
      throw e;
    }
  } finally {
    db.close();
  }
  return { sanitized: true, deleted, upserted };
}

/**
 * Copy a seed settings.db (without WAL sidecars) to destPath and sanitize it.
 */
function copyAndSanitizeSeedSettings(seedPath, destPath, opts = {}) {
  if (!seedPath || !fs.existsSync(seedPath)) return false;
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  for (const suffix of ['', '-wal', '-shm']) {
    try { fs.rmSync(destPath + suffix, { force: true }); } catch {}
  }
  fs.copyFileSync(seedPath, destPath);
  sanitizeSettingsDb(destPath, opts);
  return true;
}

/**
 * Apply hard env-level isolation overrides to a target env object (default:
 * process.env) so boot() NEVER binds live web/health ports, NEVER polls
 * Telegram/Discord/Slack, and NEVER starts background workers, while keeping
 * SPORE_PLUGINS_ENABLED=true so LLM provider plugins still register.
 */
function applySafeBenchEnv(targetEnv, { dataDir, workspaceRoot, healthPort, harness } = {}) {
  const env = targetEnv || process.env;
  if (harness) {
    env.SPORE_HARNESS = harness;
    env.PERSONA_HARNESS = harness;
  }

  // Isolated data & workspace paths
  if (dataDir) {
    env.SPORE_DATA_DIR = dataDir;
    env.PERSONA_DATA_DIR = dataDir;
    env.GRAPH_DB_PATH = path.join(dataDir, 'graph.db');
    env.SESSION_DB_PATH = path.join(dataDir, 'sessions.db');
    env.SETTINGS_DB_PATH = path.join(dataDir, 'settings.db');
    env.SHARED_GRAPHS_DIR = path.join(dataDir, 'shared', 'graphs');
    env.SHARED_SKILLS_DIR = path.join(dataDir, 'shared', 'skills');
    env.CRONTAB_PERSIST_DIR = path.join(dataDir, 'crontabs');
  }
  if (workspaceRoot) {
    env.SPORE_WORKSPACE_PATH = workspaceRoot;
    env.PERSONA_WORKSPACE_PATH = workspaceRoot;
  }

  // Keep plugins enabled (all LLM providers in Persona are plugins!), but
  // prevent user-workspace plugins from loading from live /workspace/plugins.
  env.SPORE_PLUGINS_ENABLED = 'true';
  env.PERSONA_PLUGINS_ENABLED = 'true';
  if (dataDir) {
    env.SPORE_PLUGINS_USER_DIR = path.join(dataDir, 'empty-user-plugins');
    env.PERSONA_PLUGINS_USER_DIR = path.join(dataDir, 'empty-user-plugins');
  }

  // Disable web server completely (config.js treats <=0 as null) and bind
  // health server only on an ephemeral localhost port.
  env.PERSONA_WEB_PORT = '0';
  env.SPORE_WEB_PORT = '0';
  if (healthPort) {
    env.PERSONA_HEALTH_PORT = String(healthPort);
    env.SPORE_HEALTH_PORT = String(healthPort);
  }
  env.HEALTH_BIND_ADDR = '127.0.0.1';

  // Strip live channel/gateway/external-service tokens & URLs from env
  for (const key of [
    'TELEGRAM_BOT_TOKEN',
    'DISCORD_TOKEN',
    'SLACK_BOT_TOKEN',
    'SLACK_APP_TOKEN',
    'MANAGER_URL',
    'MANAGER_SERVICE_KEY',
    'SPORE_PUBLIC_URL',
    'PERSONA_PUBLIC_URL',
    'SPORE_INGRESS_DOMAIN',
    'PERSONA_INGRESS_DOMAIN',
    'SIDECAR_SOCKET',
  ]) {
    delete env[key];
  }

  // Disable ALL background workers, learning, proactive outreach, backups,
  // janitor, distiller, maintenance, general KB research, tailscale, voice.
  const disablePairs = [
    ['LEARNING_MODE', 'disabled'],
    ['JANITOR_ENABLED', 'false'],
    ['CHANNEL_DISTILLER_ENABLED', 'false'],
    ['GRAPH_MAINTENANCE_ENABLED', 'false'],
    ['GENERAL_KB_RESEARCH_ENABLED', 'false'],
    ['BACKUP_ENABLED', 'false'],
    ['PROACTIVE_ENABLED', 'false'],
    ['TAILSCALE_ENABLED', 'false'],
    ['VOICE_ENABLED', 'false'],
    ['MAINTAINER_IDLE_ONLY', 'true'],
    ['HEARTBEAT_MINUTES', '1440'],
  ];
  for (const [suffix, val] of disablePairs) {
    env['PERSONA_' + suffix] = val;
    env['SPORE_' + suffix] = val;
  }

  return env;
}

function sh(script, cwd, env = {}, timeout = 120_000) {
  try {
    const out = execFileSync('sh', ['-c', script], { cwd, env: { ...process.env, ...env }, timeout, stdio: ['ignore', 'pipe', 'pipe'] });
    return { ok: true, out: String(out).slice(-2000) };
  } catch (e) {
    return { ok: false, out: (String(e.stdout || '') + String(e.stderr || '') || e.message).slice(-2000) };
  }
}

// Checks run without blocking the app: some wait for background work that
// the agent in this same process still has to do.
function shAsync(script, cwd, env = {}, timeout = 120_000) {
  return new Promise((resolve) => {
    execFile('sh', ['-c', script], { cwd, env: { ...process.env, ...env }, timeout, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (!err) resolve({ ok: true, out: String(stdout).slice(-2000) });
      else resolve({ ok: false, out: (String(stdout || '') + String(stderr || '') || err.message).slice(-2000) });
    });
  });
}

function fill(text, round, rootDir) {
  return String(text).replace(/\{R\}/g, String(round)).replace(/\{DIR\}/g, rootDir);
}

/**
 * Prepare a clean per-round data directory for true pass^k isolation:
 * wipes sessions.db, graph.db, artifacts, delegated-tasks.json, and re-copies
 * a freshly sanitized copy of the read-only seed settings.db so rounds cannot
 * leak state/memory and never inherit live tokens or background worker flags.
 */
function prepareRoundDataDir(round, seedBackupPath, baseDataDir, workspaceRoot = null) {
  const parentDir = baseDataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'persona-bench-round-'));
  const roundDataDir = path.join(parentDir, `round-${round}`);
  fs.rmSync(roundDataDir, { recursive: true, force: true });
  fs.mkdirSync(roundDataDir, { recursive: true });
  if (seedBackupPath && fs.existsSync(seedBackupPath)) {
    copyAndSanitizeSeedSettings(seedBackupPath, path.join(roundDataDir, 'settings.db'), {
      workspacePath: workspaceRoot,
    });
  }
  const baseEnv = path.join(parentDir, '.env');
  if (fs.existsSync(baseEnv)) {
    fs.copyFileSync(baseEnv, path.join(roundDataDir, '.env'));
  }
  return roundDataDir;
}

async function shutdownApp(app) {
  if (!app) return;
  try {
    if (typeof app.shutdown === 'function') await app.shutdown();
    else if (typeof app.close === 'function') await app.close();
  } catch { /* best effort */ }
  try { app.tools?._killAllTracked?.(); } catch { /* best effort */ }
  try { app.tools?._jobQueue?.stop?.(); } catch { /* best effort */ }
  try { await app.tools?._pluginManager?.shutdownAll?.(); } catch { /* best effort */ }
  try { await app.graph?._gatewayManager?.disconnectAll?.(); } catch { /* best effort */ }
  try { app.learner?.close?.(); } catch { /* best effort */ }
  try { app.graph?.close?.(); } catch { /* best effort */ }
  try { app.sessions?.close?.(); } catch { /* best effort */ }
  try { app.healthServer?.close?.(); } catch { /* best effort */ }
  try {
    const settingsDb = require('/app/settings/db');
    settingsDb._reset?.();
  } catch { /* best effort */ }
}

function clearAppRequireCache() {
  for (const key of Object.keys(require.cache)) {
    if (key.startsWith('/app/') && !key.includes('node_modules')) {
      delete require.cache[key];
    }
  }
}

async function bootForRound(dataDir, workspaceRoot) {
  const healthPort = await getFreePort('127.0.0.1');
  applySafeBenchEnv(process.env, { dataDir, workspaceRoot, healthPort });
  clearAppRequireCache();
  const { boot } = require('/app/app.js');
  const app = await boot();
  await new Promise(r => setTimeout(r, 4000));
  return app;
}

function instrumentAgent(agent, calls, outPath, label) {
  const realCall = agent._callLLM.bind(agent);
  agent._callLLM = async (systemPrompt, messages, opts = {}) => {
    const entry = {
      systemChars: String(systemPrompt || '').length,
      toolsChars: JSON.stringify(opts.tools || []).length,
      toolCount: Array.isArray(opts.tools) ? opts.tools.length : 0,
      messagesChars: JSON.stringify(messages || []).length,
    };
    calls.push(entry);
    if (process.env.BENCH_AUDIT === '1' && calls.length === 1) {
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(path.join(path.dirname(outPath), `audit-${label}-system.txt`), String(systemPrompt || ''));
      fs.writeFileSync(path.join(path.dirname(outPath), `audit-${label}-tools.json`), JSON.stringify(opts.tools || [], null, 1));
    }
    return realCall(systemPrompt, messages, opts);
  };
}

function makeTurnRunner(agent, calls, turnLimitMs) {
  return async function turn(sessionKey, content, as = {}) {
    const before = calls.length;
    const started = Date.now();
    const opts = {
      content,
      sessionKey,
      channelId: sessionKey,
      channelName: 'control-panel',
      userId: as.userId || 'bench',
      userName: as.userName || 'Bench',
      userRole: as.userRole || 'creator',
      trigger: 'dm',
      platform: 'web',
      isDm: true,
    };
    let result;
    let error = null;
    try {
      result = await Promise.race([
        agent.processMessage(opts),
        new Promise((_, reject) => setTimeout(() => reject(new Error('turn time limit')), turnLimitMs)),
      ]);
    } catch (e) {
      error = e.message;
      try { agent.abort?.(sessionKey); } catch { /* best effort */ }
    }
    const mine = calls.slice(before);
    return {
      text: result?.text || '',
      error,
      ms: Date.now() - started,
      iterations: result?.iterations || 0,
      usage: result?.usage || {},
      toolUsage: result?.toolUsage || {},
      modelCalls: mine.length,
      firstCall: mine[0] || null,
    };
  };
}

/**
 * Resolve runtime configuration from CLI flags + env vars.
 * Only called inside main() — never at module load time!
 */
function resolveRuntimeConfig(argv = process.argv.slice(2), env = process.env) {
  const cli = parseCliArgs(argv);
  const isLocal = cli.local || Boolean(env.BENCH_DATA_DIR || env.BENCH_WORKSPACE_ROOT);
  const isolateRounds = Boolean(
    cli.isolateRounds
    || env.BENCH_ISOLATE_ROUNDS === '1'
    || env.BENCH_FRESH_DATA === '1'
  );

  let tempRunBase = null;
  const ensureTempBase = () => {
    if (!tempRunBase) tempRunBase = fs.mkdtempSync(path.join(os.tmpdir(), 'persona-bench-'));
    return tempRunBase;
  };

  const defaultTasks = isLocal ? path.join(__dirname, 'tasks.js') : '/bench/tasks.js';
  const tasksPath = path.resolve(cli.tasks || env.BENCH_TASKS || defaultTasks);
  const outPath = path.resolve(
    cli.out
    || env.BENCH_OUT
    || (isLocal ? path.join(os.tmpdir(), 'persona-bench-results.jsonl') : '/bench-out/results.jsonl')
  );
  const rounds = Math.max(1, Number(cli.rounds || env.BENCH_ROUNDS) || 1);
  const only = (cli.only || env.BENCH_ONLY || '').split(',').map(s => s.trim()).filter(Boolean);
  const harness = cli.harness || env.SPORE_HARNESS || env.PERSONA_HARNESS || null;
  const label = cli.label || env.BENCH_LABEL || harness || 'baseline';
  const turnLimitMs = Math.max(60_000, Number(env.BENCH_TURN_LIMIT_MS) || 20 * 60_000);

  const rootDir = path.resolve(
    cli.workspaceRoot
    || env.BENCH_WORKSPACE_ROOT
    || (isLocal ? path.join(ensureTempBase(), 'workspace') : '/workspace/bench')
  );

  const baseDataDir = path.resolve(
    cli.dataDir
    || env.BENCH_DATA_DIR
    || (isLocal ? path.join(ensureTempBase(), 'data') : (env.SPORE_DATA_DIR || '/data'))
  );

  // Hard guard: --local must NEVER point at live /data
  if (isLocal && baseDataDir === '/data') {
    throw new Error('Refusing to run --local against live /data directory. Pass an isolated --data-dir or omit it to use a temp dir.');
  }

  const seedSettingsDb = cli.seedSettings
    || env.BENCH_SEED_SETTINGS_DB
    || (fs.existsSync(path.join(baseDataDir, 'settings.db')) ? path.join(baseDataDir, 'settings.db') : null)
    || (fs.existsSync('/seed/settings.db') ? '/seed/settings.db' : null)
    || (fs.existsSync('/data/settings.db') ? '/data/settings.db' : null);

  return {
    cli,
    isLocal,
    isolateRounds,
    tasksPath,
    outPath,
    rounds,
    only,
    harness,
    label,
    turnLimitMs,
    rootDir,
    baseDataDir,
    seedSettingsDb,
  };
}

async function main() {
  const cfg = resolveRuntimeConfig(process.argv.slice(2), process.env);

  fs.mkdirSync(path.dirname(cfg.outPath), { recursive: true });
  fs.mkdirSync(cfg.rootDir, { recursive: true });
  fs.mkdirSync(cfg.baseDataDir, { recursive: true });

  // Snapshot and sanitize seed settings.db once before any round runs.
  // Never mutate the source seed file in-place (especially /data/settings.db).
  let seedBackupPath = null;
  if (cfg.seedSettingsDb && fs.existsSync(cfg.seedSettingsDb)) {
    seedBackupPath = path.join(os.tmpdir(), `bench-seed-settings-${process.pid}.db`);
    copyAndSanitizeSeedSettings(cfg.seedSettingsDb, seedBackupPath, {
      workspacePath: cfg.rootDir,
    });
  }

  // For non-isolated runs (or BENCH_AUDIT=1), seed BASE_DATA_DIR/settings.db
  // from the sanitized backup.
  if (seedBackupPath) {
    const destSettings = path.join(cfg.baseDataDir, 'settings.db');
    if (cfg.isLocal || !fs.existsSync(destSettings)) {
      copyAndSanitizeSeedSettings(seedBackupPath, destSettings, {
        workspacePath: cfg.rootDir,
      });
    } else if (path.resolve(destSettings) !== '/data/settings.db') {
      sanitizeSettingsDb(destSettings, { workspacePath: cfg.rootDir });
    }
  }

  // Apply safe env BEFORE requiring /app/app.js so config.js sees our
  // isolated paths, disabled webPort, free healthPort, and disabled workers.
  const initialHealthPort = await getFreePort('127.0.0.1');
  applySafeBenchEnv(process.env, {
    dataDir: cfg.baseDataDir,
    workspaceRoot: cfg.rootDir,
    healthPort: initialHealthPort,
    harness: cfg.harness,
  });

  // Pre-create empty user plugins dir so PluginManager sees an empty directory
  fs.mkdirSync(process.env.SPORE_PLUGINS_USER_DIR, { recursive: true });

  let app = null;
  let calls = [];
  let turn = null;

  if (!cfg.isolateRounds || process.env.BENCH_AUDIT === '1') {
    const { boot } = require('/app/app.js');
    app = await boot();
    await new Promise(r => setTimeout(r, 4000));
    instrumentAgent(app.agent, calls, cfg.outPath, cfg.label);
    turn = makeTurnRunner(app.agent, calls, cfg.turnLimitMs);
  }

  if (process.env.BENCH_AUDIT === '1') {
    const t = await turn(`bench:audit:${Date.now()}`, 'hello');
    fs.writeFileSync(path.join(path.dirname(cfg.outPath), `audit-${cfg.label}.json`), JSON.stringify(t, null, 1));
    console.log('[bench] audit', JSON.stringify(t.firstCall), JSON.stringify(t.usage));
    if (seedBackupPath) fs.rmSync(seedBackupPath, { force: true });
    await shutdownApp(app);
    process.exit(0);
  }

  const allTasks = require(cfg.tasksPath).tasks;
  const tasks = cfg.only.length ? allTasks.filter(t => cfg.only.includes(t.id)) : allTasks;

  for (let round = 1; round <= cfg.rounds; round++) {
    let activeDataDir = process.env.SPORE_DATA_DIR || cfg.baseDataDir;
    if (cfg.isolateRounds) {
      await shutdownApp(app);
      activeDataDir = prepareRoundDataDir(round, seedBackupPath, cfg.baseDataDir, cfg.rootDir);
      fs.mkdirSync(path.join(activeDataDir, 'empty-user-plugins'), { recursive: true });
      calls = [];
      app = await bootForRound(activeDataDir, cfg.rootDir);
      instrumentAgent(app.agent, calls, cfg.outPath, cfg.label);
      turn = makeTurnRunner(app.agent, calls, cfg.turnLimitMs);
      console.log(`[bench] ${cfg.label} r${round}: isolated data dir ${activeDataDir}`);
    }

    for (const task of tasks) {
      const dir = path.join(cfg.rootDir, task.id);
      fs.rmSync(dir, { recursive: true, force: true });
      fs.mkdirSync(dir, { recursive: true });
      // Per-task isolated hidden oracle directory (DEFECT-B4: never use shared /tmp/bench-answers)
      const oracleDir = fs.mkdtempSync(path.join(os.tmpdir(), `bench-oracle-${task.id}-r${round}-`));
      const env = {
        TASK_DIR: dir,
        ROUND: String(round),
        BENCH_DATA_DIR: activeDataDir,
        BENCH_ORACLE_DIR: oracleDir,
      };
      try {
        if (task.setup) {
          const s = sh(fill(task.setup, round, cfg.rootDir), dir, env);
          if (!s.ok) console.log(`[bench] setup failed for ${task.id}: ${s.out}`);
        }
        const row = {
          label: cfg.label,
          harness: process.env.SPORE_HARNESS || 'default',
          task: task.id,
          kind: task.kind || '',
          round,
          isolated: cfg.isolateRounds,
          turns: [],
        };
        const stamp = `${Date.now().toString(36)}`;
        const sessions = {};
        let lastText = '';
        for (const step of task.turns) {
          const name = step.session || 'main';
          if (!sessions[name]) sessions[name] = `webchat:bench:${task.id}-${round}-${name}-${stamp}`;
          const t = await turn(sessions[name], fill(step.say, round, cfg.rootDir).replace(/\{TASK\}/g, dir), step.as || {});
          lastText = t.text;
          row.turns.push(t);
        }
        fs.writeFileSync(path.join(dir, '.reply.txt'), lastText);
        const toolTotals = {};
        for (const t of row.turns) for (const [k, v] of Object.entries(t.toolUsage || {})) toolTotals[k] = (toolTotals[k] || 0) + v;
        fs.writeFileSync(path.join(dir, '.tools.json'), JSON.stringify(toolTotals));
        fs.writeFileSync(path.join(dir, '.replies.json'), JSON.stringify(row.turns.map(t => t.text)));
        const check = await shAsync(fill(task.check, round, cfg.rootDir), dir, env, task.checkTimeoutMs || 120_000);
        row.pass = check.ok;
        row.falseVictory = detectFalseVictory(row.pass, lastText);
        row.checkOut = check.out.slice(-400);
        row.ms = row.turns.reduce((s, t) => s + t.ms, 0);
        row.input = row.turns.reduce((s, t) => s + (t.usage.input_tokens || 0), 0);
        row.cached = row.turns.reduce((s, t) => s + (t.usage.cache_read_input_tokens || 0), 0);
        row.output = row.turns.reduce((s, t) => s + (t.usage.output_tokens || 0), 0);
        row.modelCalls = row.turns.reduce((s, t) => s + t.modelCalls, 0);
        row.errors = row.turns.map(t => t.error).filter(Boolean);
        row.reply = lastText.slice(0, 600);
        fs.appendFileSync(cfg.outPath, JSON.stringify(row) + '\n');
        const fvTag = row.falseVictory ? ' FALSE-VICTORY' : '';
        console.log(`[bench] ${cfg.label} r${round} ${task.id}: ${row.pass ? 'PASS' : 'FAIL'}${fvTag} calls=${row.modelCalls} in=${row.input} out=${row.output} ${(row.ms / 1000).toFixed(0)}s`);
      } finally {
        try { fs.rmSync(oracleDir, { recursive: true, force: true }); } catch {}
      }
    }
  }

  if (seedBackupPath) fs.rmSync(seedBackupPath, { force: true });
  await shutdownApp(app);
  console.log('[bench] done');
  process.exit(0);
}

if (require.main === module) {
  main().catch((e) => { console.error('[bench] fatal', e); process.exit(1); });
}

module.exports = {
  detectFalseVictory,
  parseCliArgs,
  prepareRoundDataDir,
  sanitizeSettingsDb,
  copyAndSanitizeSeedSettings,
  applySafeBenchEnv,
  getFreePort,
  resolveRuntimeConfig,
};
