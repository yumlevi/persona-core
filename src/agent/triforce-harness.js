'use strict';

/**
 * Triforce Harness (`SPORE_HARNESS=triforce`)
 *
 * Turn-scoped Execute -> Verify -> Fix state machine:
 * - Detects real state mutations (reusing verify-nudge.js writeOf/execWrites/isScratch
 *   plus service/DB/device mutation detection) while bypassing read-only turns with zero overhead.
 * - Distinguishes weak checks (syntax checks, file reads, diffs, `ls`, `nginx -t`) from
 *   strong/behavioral checks (running tests, executing scripts/CLIs, live HTTP/browser checks,
 *   SQLite/DB verification queries, device state readback).
 * - Counts errored check outputs as failed checks (never passing verification) and normalizes
 *   failure signatures so two identical failures trigger a root-cause breakout.
 * - Enforces a bounded Verify -> Fix gate (default cap: 2 fix rounds) before final turn
 *   completion, never looping infinitely.
 */

const verifyNudge = require('./verify-nudge');
const { writeOf, execWrites } = verifyNudge;
const { splitHeredocs, isScratch } = verifyNudge._internal;

const DEFAULT_MAX_FIX_ROUNDS = 2;
const _s = (v) => (v == null ? '' : String(v));
const _cmd = (call) => {
  const input = (call && call.input) || {};
  return _s(input.command || input.cmd || input.script || '');
};
const _base = (p) => _s(p).replace(/["'`\\]/g, '').replace(/\/+$/, '').split('/').pop();

function resolveMaxFixRounds(value, fallback = DEFAULT_MAX_FIX_ROUNDS) {
  if (value === null || value === undefined || value === '') return fallback;
  if (typeof value === 'string' && value.trim() === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

/**
 * Concise operating protocol injected into system prompt ONLY when isTriforce(config) is true.
 */
const TRIFORCE_PROMPT_SECTION = [
  '### Triforce Operating Protocol',
  '- Before non-trivial edits, define the goal, 1-2 key gotchas, and a concrete black-box verification oracle.',
  '- For bug fixes, reproduce the failing state first so you can prove the fix resolves the actual failure.',
  '- Keep changes scoped and atomic; avoid speculative edits outside the failing boundary.',
  '- After your last edit, verify at the real behavioral boundary (tests, CLI run, live HTTP/browser, DB query, or device readback) — syntax checks or re-reading files are not proof.',
  '- Treat any non-zero exit code, traceback, or assertion failure as an unverified state and fix before finishing.',
  '- If the same check fails twice with the same error, stop symptom-patching and diagnose the underlying root cause or invariant.',
  '- If an environment or access blocker prevents live verification, state plainly what remains unverified and why.',
].join('\n');

// ------------------------------------------------------------------ mutation detection

const SHELL_EXEC_TOOLS = new Set(['exec', 'remote_exec', 'powershell_exec']);

const RX_SERVICE_MUTATE = /\b(?:systemctl|service)\s+(?:restart|reload|start|stop|enable|disable)\b|\bdocker(?:\s+compose)?\s+(?:up|down|restart|build|run|rm|stop|start)\b|\bkubectl\s+(?:apply|patch|delete|rollout|scale)\b|\bnginx\s+-s\s+(?:reload|stop)\b|\bsupervisorctl\s+(?:restart|reload|start|stop|update)\b/i;

// DB shell mutation: only match write statements in statement-start position (not string literals inside SELECT ... WHERE status = 'delete')
const RX_SQL_CLI = /\b(?:sqlite3|psql|mysql|duckdb)\b/i;
const RX_SQL_WRITE_STMT = /(?:^|[;"'(\n]\s*)(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|UPDATE\s+\S+\s+SET|DELETE\s+FROM|CREATE\s+(?:TEMP(?:ORARY)?\s+)?(?:TABLE|INDEX|VIEW|TRIGGER|DATABASE|SCHEMA)|ALTER\s+(?:TABLE|DATABASE|INDEX|VIEW)|DROP\s+(?:TABLE|INDEX|VIEW|TRIGGER|DATABASE|SCHEMA)|REPLACE\s+INTO|TRUNCATE(?:\s+TABLE)?|VACUUM\b|ATTACH\s+DATABASE|DETACH\s+DATABASE|MIGRATE\b)/i;
const RX_REDIS_CLI = /\bredis-cli\b/i;
const RX_REDIS_WRITE_CMD = /\bredis-cli\b(?:[^;|&]*?)(?:^|\s)(?:SET|MSET|SETEX|PSETEX|SETNX|DEL|UNLINK|HSET|HDEL|LPUSH|RPUSH|LPOP|RPOP|SADD|SREM|ZADD|ZREM|INCR|DECR|EXPIRE|FLUSHDB|FLUSHALL|RENAME)\b/i;
const RX_MONGO_CLI = /\bmongosh\b/i;
const RX_MONGO_WRITE_CMD = /\.(?:insertOne|insertMany|updateOne|updateMany|replaceOne|deleteOne|deleteMany|findOneAndUpdate|findOneAndDelete|drop|createCollection|bulkWrite)\s*\(/;

// Device & HTTP mutation detection
const RX_DEVICE_CLI_MUTATE = /\b(?:ha-cli|hass-cli|mosquitto_pub)\b/i;
const RX_CURL_OR_HTTP = /\b(?:curl|http|xh)\b/i;
const RX_HTTP_MUTATE_METHOD = /(?:-X\s*|--request(?:=|\s+))(?:['"]?)(?:POST|PUT|PATCH|DELETE)\b/i;
const RX_HTTP_DATA_FLAG = /(?:^|\s)(?:-d|--data(?:-raw|-binary|-urlencode|-ascii)?|-F|--form|--json|-T|--upload-file)(?:=|\s)/;
const RX_HTTP_EXPLICIT_GET = /(?:-X\s*|--request(?:=|\s+))(?:['"]?)(?:GET|HEAD|OPTIONS)\b|\s(?:-G|--get)\b/i;
const RX_HTTP_DEVICE_URL = /\/api\/(?:services|devices|states)\b/i;

// PowerShell file-write cmdlets / .NET write calls
const RX_PWSH_WRITE = /\b(?:Set-Content|Add-Content|Out-File|New-Item|Remove-Item|Move-Item|Copy-Item|Rename-Item|Clear-Content)\b|\[(?:System\.)?IO\.File\]::(?:WriteAllText|WriteAllLines|WriteAllBytes|AppendAllText)\b/i;

const DEVICE_MUTATE_TOOL_RE = /(?:^|_)(?:call_service|turn_on|turn_off|toggle|set_state|device_control|ha_call|hass_call|home_assistant_call|mqtt_publish|send_command)(?:$|_)/i;
const DB_MUTATE_TOOL_RE = /(?:^|_)(?:db_exec|sql_exec|db_write|sql_write|db_mutate|migrate)(?:$|_)/i;
const WEB_SERVE_MUTATE_ACTIONS = new Set(['start', 'backend', 'stop']);

function stripSqlStringLiterals(sql) {
  return _s(sql).replace(/'(?:''|\\'|[^'])*'/g, "''");
}

function isDbShellMutation(cmd) {
  const text = _s(cmd);
  if (RX_SQL_CLI.test(text)) {
    // Strip SQL single-quoted string literals before checking write statement keywords,
    // so `sqlite3 app.db "SELECT * FROM data WHERE status = 'delete'"` is NOT misclassified as a write.
    const clauses = text.split(/[;&|\n]+/);
    for (const clause of clauses) {
      if (!RX_SQL_CLI.test(clause)) continue;
      // Extract the command portion after the sqlite3/psql/mysql/duckdb binary
      const afterBin = clause.replace(/^[\s\S]*?\b(?:sqlite3|psql|mysql|duckdb)\b/i, '');
      // Unwrap outer shell double-quotes so inner SQL single-quoted literals can be stripped cleanly
      const unwrapped = afterBin.replace(/"([^"]*)"/g, (_, inner) => `"${stripSqlStringLiterals(inner)}"`);
      if (RX_SQL_WRITE_STMT.test(unwrapped)) return true;
    }
  }
  if (RX_REDIS_CLI.test(text) && RX_REDIS_WRITE_CMD.test(text)) return true;
  if (RX_MONGO_CLI.test(text) && RX_MONGO_WRITE_CMD.test(text)) return true;
  return false;
}

function isHttpShellMutation(cmd) {
  const text = _s(cmd);
  if (!RX_CURL_OR_HTTP.test(text)) return false;
  const clauses = text.split(/(?:&&|\|\||;|\n)/);
  for (const clause of clauses) {
    if (!RX_CURL_OR_HTTP.test(clause)) continue;
    if (RX_HTTP_EXPLICIT_GET.test(clause)) continue;
    if (RX_HTTP_MUTATE_METHOD.test(clause) || RX_HTTP_DATA_FLAG.test(clause)) {
      return true;
    }
    // httpie / xh positional verb: `http POST ...` / `xh PUT ...`
    if (/\b(?:http|xh)\s+(?:-\S+\s+)*(?:POST|PUT|PATCH|DELETE)\b/i.test(clause)) {
      return true;
    }
  }
  return false;
}

function extractPatchPaths(input) {
  const paths = [];
  const direct = _s(input.path || input.file_path).trim();
  if (direct && !isScratch(direct)) paths.push(direct);

  const patchText = _s(input.patch || input.diff || '');
  if (patchText) {
    const rxHeader = /^\+\+\+\s+(?:b\/)?([^\t\r\n]+)/gm;
    let m;
    while ((m = rxHeader.exec(patchText))) {
      const p = _s(m[1]).trim().replace(/^["']|["']$/g, '');
      if (p && p !== '/dev/null' && !isScratch(p) && !paths.includes(p)) {
        paths.push(p);
      }
    }
  }
  return paths;
}

function detectMutation(call) {
  if (!call || !call.name) return null;
  const name = _s(call.name);
  const input = call.input || {};

  // 1. patch_file (unified diff or direct path)
  if (name === 'patch_file') {
    const paths = extractPatchPaths(input);
    // If patch_file targets only scratch files (explicit path or headers all scratch), skip
    const hadExplicitTargets = Boolean(_s(input.path || input.file_path).trim()) || /^\+\+\+\s+/m.test(_s(input.patch || input.diff || ''));
    if (paths.length === 0 && hadExplicitTargets) return null;
    return {
      paths: paths.length ? paths : ['(patch)'],
      commit: false,
      pos: -1,
      cmd: '',
      kind: 'file',
    };
  }

  // 2. Standard file/script/git writes via verify-nudge.js
  const standard = writeOf(call);
  if (standard) {
    return {
      paths: Array.isArray(standard.paths) ? standard.paths.slice() : [],
      commit: Boolean(standard.commit),
      pos: typeof standard.pos === 'number' ? standard.pos : -1,
      cmd: _s(standard.cmd),
      kind: 'file',
    };
  }

  // 3. web_serve starting/stopping/redeploying a service
  if (name === 'web_serve' && WEB_SERVE_MUTATE_ACTIONS.has(_s(input.action).toLowerCase())) {
    const target = _s(input.dir || input.name || 'web_serve');
    return { paths: [target], commit: false, pos: -1, cmd: '', kind: 'web_ui' };
  }

  // 4. Device or DB specific MCP/plugin tools
  if (DEVICE_MUTATE_TOOL_RE.test(name)) {
    const entity = _s(input.entity_id || input.device_id || input.domain || name);
    return { paths: [`device:${entity}`], commit: false, pos: -1, cmd: '', kind: 'device' };
  }
  if (DB_MUTATE_TOOL_RE.test(name)) {
    const dbTarget = _s(input.database || input.db || input.path || name);
    return { paths: [`db:${dbTarget}`], commit: false, pos: -1, cmd: '', kind: 'db' };
  }

  // 5. Shell mutations (exec, remote_exec, powershell_exec)
  if (SHELL_EXEC_TOOLS.has(name)) {
    const rawCmd = _cmd(call);
    if (name === 'powershell_exec') {
      const ew = execWrites(rawCmd);
      if (ew) {
        return {
          paths: Array.isArray(ew.paths) ? ew.paths.slice() : [],
          commit: Boolean(ew.commit),
          pos: typeof ew.pos === 'number' ? ew.pos : -1,
          cmd: _s(ew.cmd),
          kind: 'file',
        };
      }
      const mPwsh = RX_PWSH_WRITE.exec(rawCmd);
      if (mPwsh) {
        return { paths: ['(powershell write)'], commit: false, pos: mPwsh.index, cmd: rawCmd, kind: 'file' };
      }
    }

    const { cmd } = splitHeredocs(rawCmd);
    const mService = RX_SERVICE_MUTATE.exec(cmd);
    if (mService) {
      return { paths: ['(service)'], commit: false, pos: mService.index, cmd, kind: 'infra' };
    }
    if (isDbShellMutation(cmd)) {
      const mDb = /(?:sqlite3|psql|mysql|duckdb|mongosh|redis-cli)/i.exec(cmd);
      return { paths: ['(db)'], commit: false, pos: mDb ? mDb.index : 0, cmd, kind: 'db' };
    }
    const mDevCli = RX_DEVICE_CLI_MUTATE.exec(cmd);
    if (mDevCli) {
      return { paths: ['(device)'], commit: false, pos: mDevCli.index, cmd, kind: 'device' };
    }
    if (isHttpShellMutation(cmd)) {
      const mCurl = RX_CURL_OR_HTTP.exec(cmd);
      const isDevice = RX_HTTP_DEVICE_URL.test(cmd);
      return {
        paths: [isDevice ? '(device)' : '(http-mutate)'],
        commit: false,
        pos: mCurl ? mCurl.index : 0,
        cmd,
        kind: isDevice ? 'device' : 'web_ui',
      };
    }
  }

  return null;
}

// ------------------------------------------------------------------ domain classification

const RX_WEB_UI_PATH = /\.(?:html?|css|scss|sass|less|jsx|tsx|vue|svelte)$|\/(?:static|public|web|frontend|components|pages|views|templates)\//i;
const RX_INFRA_PATH = /(?:^|\/)(?:Dockerfile|docker-compose[\w.-]*\.ya?ml|Makefile|nginx\.conf|caddyfile|Procfile|entrypoint\.sh|systemd|crontab|\.github\/workflows\/)|\.(?:service|timer|conf|ini|env|tf|hcl|nix)$/i;
const RX_DATA_PATH = /\.(?:csv|tsv|parquet|ndjson|jsonl|xlsx?|xml|ya?ml|toml|json)$/i;
const RX_DB_PATH = /\.(?:sql|sqlite3?|db|duckdb|mdb)$|\/(?:migrations?|schema)\//i;
const RX_CLI_PATH = /\.(?:sh|bash|zsh|fish)$|\/(?:bin|scripts|cli|tools)\//i;
const RX_CODE_PATH = /\.(?:[cm]?[jt]s|py|go|rs|rb|java|kt|swift|c|cc|cpp|h|hpp|cs|php|lua|ex|exs|zig)$/i;

/**
 * Classify touched paths and tool calls into one or more domains:
 * `code`, `web_ui`, `infra`, `data`, `cli`, `device`, `db`.
 */
function classifyDomain(paths = [], tools = []) {
  const domains = new Set();
  const pathList = Array.isArray(paths) ? paths : [paths];
  const toolList = Array.isArray(tools) ? tools : [tools];

  for (const raw of pathList) {
    const p = _s(raw).trim();
    if (!p) continue;
    if (p === '(device)' || p.startsWith('device:')) { domains.add('device'); continue; }
    if (p === '(db)' || p.startsWith('db:')) { domains.add('db'); continue; }
    if (p === '(service)') { domains.add('infra'); continue; }
    if (p === '(http-mutate)') { domains.add('web_ui'); continue; }

    if (RX_DB_PATH.test(p)) domains.add('db');
    if (RX_WEB_UI_PATH.test(p)) domains.add('web_ui');
    if (RX_INFRA_PATH.test(p)) domains.add('infra');
    if (RX_CLI_PATH.test(p)) domains.add('cli');
    if (RX_CODE_PATH.test(p)) domains.add('code');
    if (RX_DATA_PATH.test(p) && !RX_INFRA_PATH.test(p) && !/(?:^|\/)(?:package|package-lock|tsconfig|jsconfig)\.json$/i.test(p)) {
      domains.add('data');
    }
  }

  for (const t of toolList) {
    const name = typeof t === 'string' ? t : _s(t && t.name);
    const cmd = typeof t === 'object' ? _cmd(t) : '';
    if (!name) continue;
    if (name === 'web_serve' || name === 'browser' || name === 'webapp_request') domains.add('web_ui');
    if (name === 'save_tool') domains.add('cli');
    if (DEVICE_MUTATE_TOOL_RE.test(name) || /home_assistant|hass|ha_/.test(name)) domains.add('device');
    if (DB_MUTATE_TOOL_RE.test(name)) domains.add('db');
    if (cmd) {
      if (RX_SERVICE_MUTATE.test(cmd)) domains.add('infra');
      if (isDbShellMutation(cmd)) domains.add('db');
      if (RX_DEVICE_CLI_MUTATE.test(cmd) || (isHttpShellMutation(cmd) && RX_HTTP_DEVICE_URL.test(cmd))) domains.add('device');
      else if (isHttpShellMutation(cmd)) domains.add('web_ui');
    }
  }

  if (domains.size === 0 && (pathList.some(Boolean) || toolList.some(Boolean))) {
    domains.add('code');
  }

  return [...domains];
}

// ------------------------------------------------------------------ result / error parsing

function extractResultText(result) {
  if (result == null) return '';
  if (typeof result === 'string') return result;
  if (typeof result.content === 'string') return result.content;
  if (Array.isArray(result.content)) {
    return result.content.map(c => (typeof c === 'string' ? c : _s(c && (c.text || c.content)))).join('\n');
  }
  const pieces = [];
  for (const key of ['stdout', 'stderr', 'output', 'error', 'message', 'text', 'body']) {
    if (result[key] != null) pieces.push(_s(result[key]));
  }
  if (pieces.length) return pieces.join('\n');
  try { return JSON.stringify(result); } catch { return _s(result); }
}

function tryParseJson(text) {
  const s = _s(text).trim();
  if (!s || (s[0] !== '{' && s[0] !== '[')) return null;
  try { return JSON.parse(s); } catch { return null; }
}

const RX_EXIT_CODE_NONZERO = /\bexit(?:\s+code|ed\s+with\s+(?:code|status))?[\s:=]+([1-9]\d*)\b/i;
const RX_HARD_ERROR_SIGNALS = [
  /\bAssertionError\b/,
  /\bTraceback \(most recent call last\)/,
  /\b(?:SyntaxError|ReferenceError|TypeError|RangeError|ModuleNotFoundError|ImportError|NameError|ValueError|KeyError|AttributeError|RuntimeError)\s*:/,
  /\bERR_ASSERTION\b|\bERR_TEST_FAILURE\b|\bERR_MODULE_NOT_FOUND\b/,
  /^\s*(?:FAIL|FAILED|not ok\s+\d+)\b/m,
  /^\s*#\s*fail\s+[1-9]\d*\b/m,
];
const RX_SOFT_ERROR_SIGNALS = [
  /^\s*error(?:\[[^\]]+\])?\s*:/im,
  /\b(?:^|\s)(?:fail|failed)\s+[1-9]\d*\b/i,
  /(?:^|[,;\n]\s*)[1-9]\d*\s+(?:failed|failing|errors?)\b/i,
  /\bHTTP\/[\d.]+\s+[45]\d\d\b/,
  /\bstatus(?:Code|_code)?["']?\s*[:=]\s*[45]\d\d\b/i,
  /\bECONNREFUSED\b|\bENOTFOUND\b|\bETIMEDOUT\b/,
  /\bcommand not found\b|\bNo such file or directory\b|\bPermission denied\b/i,
];
const RX_PASS_SUMMARY_LINES = /^\s*(?:#\s*(?:fail|cancelled|skipped|todo)\s+0\b|✔|✓|ok\s+\d+\b|PASS\b|passed\b|.*\b0\s+failed\b).*$/gm;

function stripPassingTestTitleLines(text) {
  return _s(text).replace(RX_PASS_SUMMARY_LINES, '');
}

function detectCheckFailure(result) {
  if (result == null) return { failed: false, reason: '', raw: '' };

  let obj = (typeof result === 'object' && !Array.isArray(result)) ? result : null;
  let text = extractResultText(result);
  const parsed = tryParseJson(text);
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    obj = obj ? { ...parsed, ...obj } : parsed;
    const innerPieces = [];
    for (const key of ['error', 'stderr', 'stdout', 'output', 'message', 'text', 'body']) {
      if (parsed[key] != null && typeof parsed[key] !== 'object') innerPieces.push(_s(parsed[key]));
    }
    if (innerPieces.length) text = innerPieces.join('\n');
  }

  let explicitZeroExit = false;
  if (obj) {
    if (obj.is_error === true || obj.isError === true || obj.ok === false || obj.succeeded === false || obj.passed === false || obj.timeout === true || obj.interrupted === true) {
      const reason = _s(obj.error || obj.stderr || obj.message || text).trim() || 'tool returned error';
      return { failed: true, reason, raw: text };
    }
    const exitCode = obj.exitCode ?? obj.exit_code ?? obj.code;
    if (typeof exitCode === 'number') {
      if (exitCode !== 0) {
        const reason = _s(obj.error || obj.stderr || obj.stdout || text).trim() || `exit code ${exitCode}`;
        return { failed: true, reason, raw: text };
      }
      explicitZeroExit = true;
    }
    if (typeof obj.error === 'string' && obj.error.trim()) {
      return { failed: true, reason: obj.error.trim(), raw: text };
    }
    const status = obj.status ?? obj.statusCode ?? obj.httpStatus;
    if (typeof status === 'number' && status >= 400) {
      return { failed: true, reason: `HTTP ${status}`, raw: text };
    }
    if (typeof obj.failed === 'number' && obj.failed > 0) {
      return { failed: true, reason: `${obj.failed} failed`, raw: text };
    }
    if (obj.passed === true || (obj.ok === true && (typeof obj.failed !== 'number' || obj.failed === 0))) {
      explicitZeroExit = true;
    }
  }

  // When a command explicitly returned exitCode === 0 (or ok === true with no non-zero exit),
  // trust exitCode === 0 unless unambiguous hard failure markers (AssertionError, Traceback,
  // FAIL/not ok lines, TAP `# fail N`) appear outside passing test-title lines.
  const cleanedText = stripPassingTestTitleLines(text);

  if (explicitZeroExit) {
    // Only fail on unambiguous execution errors in stderr/output — never on HTTP 4xx/5xx or test titles
    for (const re of RX_HARD_ERROR_SIGNALS) {
      const m = re.exec(cleanedText);
      if (m) {
        return { failed: true, reason: firstMeaningfulLine(cleanedText, m[0]), raw: text };
      }
    }
    return { failed: false, reason: '', raw: text };
  }

  const exitMatch = RX_EXIT_CODE_NONZERO.exec(text);
  if (exitMatch) {
    return { failed: true, reason: `exit code ${exitMatch[1]}: ${firstMeaningfulLine(text)}`, raw: text };
  }

  for (const re of RX_HARD_ERROR_SIGNALS) {
    const m = re.exec(cleanedText);
    if (m) {
      return { failed: true, reason: firstMeaningfulLine(cleanedText, m[0]), raw: text };
    }
  }

  for (const re of RX_SOFT_ERROR_SIGNALS) {
    const m = re.exec(cleanedText);
    if (m) {
      return { failed: true, reason: firstMeaningfulLine(cleanedText, m[0]), raw: text };
    }
  }

  return { failed: false, reason: '', raw: text };
}

function firstMeaningfulLine(text, fallback = '') {
  const lines = _s(text).split('\n').map(l => l.trim()).filter(Boolean);
  const priority = lines.find(l => /(?:AssertionError|Error:|FAIL|not ok|Traceback|exit code|HTTP\/|ECONNREFUSED|status)/i.test(l));
  return (priority || lines[0] || _s(fallback)).slice(0, 200);
}

/**
 * Normalize a failure reason into a stable signature for stuck-failure detection.
 * Strips volatile numbers (timestamps, line/col numbers, PIDs, durations, hex IDs, temp paths).
 */
function normalizeFailureSignature(call, failureReason, rawText = '') {
  const toolName = _s(call && call.name).toLowerCase();
  const baseLine = firstMeaningfulLine(failureReason || rawText || '');
  const normalized = baseLine
    .toLowerCase()
    .replace(/\/tmp\/[^\s:'"]+/g, '<tmp>')
    .replace(/\b0x[0-9a-f]+\b/g, '<hex>')
    .replace(/\b\d{4}-\d{2}-\d{2}[t ]\d{2}:\d{2}:\d{2}(?:\.\d+)?z?\b/g, '<ts>')
    .replace(/:\d+(?::\d+)?\b/g, ':<line>')
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s|sec|seconds|bytes|kb|mb)\b/g, '<dur>')
    .replace(/\b\d{3,}\b/g, '<num>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 140);
  return `${toolName}|${normalized || 'unknown-error'}`;
}

// ------------------------------------------------------------------ weak vs strong check classification

const WEAK_READ_TOOLS = new Set(['read_file', 'remote_read_file', 'grep', 'glob', 'ls', 'list_dir']);
const STRONG_TEST_TOOLS = new Set(['run_tests', 'verify_implementation']);
const STRONG_WEB_TOOLS = new Set(['webapp_request', 'web_fetch']);
const STRONG_MEDIA_TOOLS = new Set(['view_image', 'analyze_image', 'analyze_media', 'analyze_video', 'analyze_audio']);
// Observational browser actions only — navigate/click/type alone do not inspect rendered output
const STRONG_BROWSER_ACTIONS = new Set(['snapshot', 'screenshot', 'evaluate']);
const STRONG_DEVICE_READ_RE = /(?:^|_)(?:get_state|read_state|device_state|list_entities|ha_get|hass_get|get_entity|inspect_device)(?:$|_)/i;
const STRONG_DB_READ_RE = /(?:^|_)(?:db_query|sql_query|db_read|sql_read)(?:$|_)/i;

// Weak shell checks: syntax-only, pure file inspection, directory listing, diffing, config syntax test
const RX_WEAK_SHELL = new RegExp([
  String.raw`\bnode\s+(?:--check|-c)\b`,
  String.raw`\bpython3?(?:\.\d+)?\s+-m\s+py_compile\b`,
  String.raw`\bpy_compile\b`,
  String.raw`\b(?:ba|z)?sh\s+-n\b`,
  String.raw`\bnginx\s+-t\b`,
  String.raw`\bgit\s+(?:-C\s+\S+\s+)?(?:diff|status|show|log)\b`,
  String.raw`\b(?:cat|head|tail|less|more|ls|ll|stat|wc|file|find|tree|grep|rg|diff|cmp|md5sum|sha256sum|shasum|xxd)\b`,
  String.raw`\b(?:Get-Content|Get-ChildItem|Select-String|Get-Item)\b`,
  String.raw`\bsed\s+-n\b`,
  String.raw`\b(?:tsc\s+--noEmit|eslint|ruff|shellcheck|flake8|mypy|pyright|basedpyright|go\s+vet|cargo\s+check)\b`,
].join('|'), 'i');

// Strong behavioral shell checks (excluding curl/http/db which are evaluated via read-only helpers below)
const RX_STRONG_SHELL_CORE = new RegExp([
  // Test runners
  String.raw`\bnode\s+(?:--[\w-]+\s+)*--test\b`,
  String.raw`\b(?:pytest|vitest|jest|mocha|ava|tap|unittest|rspec|phpunit|ctest|dotnet\s+test|Invoke-Pester)\b`,
  String.raw`\bpython3?(?:\.\d+)?\s+-m\s+(?:pytest|unittest)\b`,
  String.raw`\b(?:go|cargo|bun|deno)\s+test\b`,
  String.raw`\b(?:npm|pnpm|yarn)\s+(?:run\s+)?(?:test|e2e|integration|verify|smoke)\b`,
  String.raw`\b(?:npx|bunx)\s+(?:vitest|jest|mocha|playwright|cypress)\b`,
  String.raw`\bmake\s+(?:test|check|verify)\b`,
  String.raw`\b(?:selftest|--self-?test)\b`,
  // Direct runtime execution of scripts / CLIs / compilers / build tools (NOT syntax-only --check / -c / -n / py_compile)
  String.raw`\bnode\s+(?:-(?!-?c(?:heck)?\b)\S+\s+)*(?:-(?:e|p)\s+\S+|\S+\.[cm]?[jt]s\b)`,
  String.raw`\bpython3?(?:\.\d+)?\s+(?:-u\s+)?(?:-c\s+\S+|(?!-m\s+py_compile\b)-m\s+\w+|\S+\.py\b)`,
  String.raw`\b(?:ba|z)?sh\s+(?!-n\b)(?:-\w+\s+)*\S+\.sh\b`,
  String.raw`\b(?:go|cargo|bun|deno|uv)\s+run\b`,
  String.raw`\b(?:pdflatex|xelatex|lualatex|latexmk|latex|bibtex|biber|pandoc|typst)\b`,
  String.raw`\b(?:gcc|g\+\+|clang|clang\+\+|rustc|javac|go\s+build|cargo\s+build|cmake\s+--build|ninja|make(?:\s+(?!clean\b)\S+)?)\b`,
  String.raw`\b(?:openssl\s+(?:verify|x509|s_client|req|dgst)|ffmpeg|ffprobe|qemu-system-\S+|povray)\b`,
  String.raw`(?:^|[;&|(]\s*|\btimeout\s+\d+\w?\s+|\b[A-Z_][A-Z0-9_]*=\S*\s+)\.{1,2}\/[\w.-]+(?:\/[\w.-]+)*`,
  String.raw`(?:^|[;&|(]\s*|\btimeout\s+\d+\w?\s+|\b[A-Z_][A-Z0-9_]*=\S*\s+)\/\S+\.(?:sh|py|js|mjs|cjs)\b`,
  // Live read-only HTTP probe (wget, PowerShell Invoke-RestMethod / Invoke-WebRequest GET)
  String.raw`\bwget\b`,
  String.raw`\b(?:Invoke-RestMethod|Invoke-WebRequest)\b(?![\s\S]*-Method\s+(?:Post|Put|Patch|Delete)\b)`,
  // Live service/process/device status readback
  String.raw`\b(?:systemctl|service)\s+(?:status|is-active)\b`,
  String.raw`\bdocker(?:\s+compose)?\s+(?:ps|logs|inspect)\b`,
  String.raw`\bkubectl\s+(?:get|describe|logs|rollout\s+status)\b`,
  String.raw`\b(?:ha-cli|hass-cli|mosquitto_sub)\b`,
  // Data validation / parsing via jq/yq on files
  String.raw`\b(?:jq|yq)\s+(?:-[a-zA-Z]+\s+)*['"][^'"]+['"]`,
].join('|'));

// Read-only DB query check (excludes mutating DB statements)
const RX_DB_READ_STMT = /\b(?:SELECT|SHOW|DESCRIBE|DESC|EXPLAIN|PRAGMA\s+\w+(?:\([^)]*\))?(?!\s*=)|GET|MGET|HGET|HGETALL|LRANGE|SMEMBERS|ZRANGE|KEYS|EXISTS|TTL|DBSIZE|INFO)\b|(?:^|[\s"'])\.(?:tables|schema|dump)\b|\.(?:find|findOne|countDocuments|aggregate)\s*\(/i;

function isStrongShellCommand(cmd) {
  const stripped = stripWeakOnlyFlags(cmd);
  if (RX_STRONG_SHELL_CORE.test(stripped)) return true;

  // Check clause-by-clause for read-only HTTP probes (curl/http/xh GET/HEAD)
  // and read-only DB queries (sqlite3/psql/mysql/duckdb/mongosh/redis-cli).
  const clauses = stripped.split(/(?:&&|\|\||;|\n)/);
  for (const rawClause of clauses) {
    const clause = rawClause.trim();
    if (!clause) continue;
    if (RX_CURL_OR_HTTP.test(clause)) {
      if (!isHttpShellMutation(clause)) return true;
    }
    if (RX_SQL_CLI.test(clause) || RX_REDIS_CLI.test(clause) || RX_MONGO_CLI.test(clause)) {
      if (!isDbShellMutation(clause) && (RX_DB_READ_STMT.test(clause) || /\.(?:tables|schema|dump)\b/i.test(clause))) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Strip out any command clauses that are purely weak (like `node --check f.js`)
 * before testing for strong behavioral commands, so compound commands like
 * `node --check f.js && node --test f.test.js` still classify as strong,
 * while `node --check f.js` alone classifies as weak.
 */
function stripWeakOnlyFlags(cmd) {
  return _s(cmd)
    .replace(/\bnode\s+(?:--check|-c)\s+\S+/g, ' ')
    .replace(/\bpython3?(?:\.\d+)?\s+-m\s+py_compile\s+\S+/g, ' ')
    .replace(/\b(?:ba|z)?sh\s+-n\s+\S+/g, ' ');
}

function referencesWritten(cmdOrPath, writtenPaths) {
  if (!writtenPaths || writtenPaths.length === 0) return true;
  const text = _s(cmdOrPath);
  if (!text) return false;
  return writtenPaths.some(p => {
    const b = _base(p);
    return b && b.length > 1 && text.includes(b);
  });
}

/**
 * Classify a tool call + result into:
 *   { strength: 'none' | 'weak' | 'strong', failed: boolean, reason: string, signature: string | null, summary: string }
 *
 * `afterCmd` is optional command text occurring strictly after a write token in the same exec call.
 */
function classifyCheckStrength(call, result, writtenPaths = [], afterCmd = null) {
  if (!call || !call.name) {
    return { strength: 'none', failed: false, reason: '', signature: null, summary: '' };
  }
  const name = _s(call.name);
  const input = call.input || {};
  const failure = detectCheckFailure(result);

  let strength = 'none';
  let summary = name;

  if (STRONG_TEST_TOOLS.has(name)) {
    strength = 'strong';
    summary = `${name} ${_s(input.command || input.target || input.path || '')}`.trim();
  } else if (STRONG_WEB_TOOLS.has(name)) {
    strength = 'strong';
    summary = `${name} ${_s(input.url || input.path || '')}`.trim();
  } else if (name === 'browser') {
    const action = _s(input.action).toLowerCase();
    if (STRONG_BROWSER_ACTIONS.has(action)) {
      strength = 'strong';
      summary = `browser:${action}`;
    }
  } else if (STRONG_MEDIA_TOOLS.has(name)) {
    strength = 'strong';
    summary = `${name} ${_s(input.path || '')}`.trim();
  } else if (STRONG_DEVICE_READ_RE.test(name) || STRONG_DB_READ_RE.test(name)) {
    strength = 'strong';
    summary = name;
  } else if (WEAK_READ_TOOLS.has(name)) {
    const p = _s(input.path || input.file_path || '');
    if (!writtenPaths.length || !p || referencesWritten(p, writtenPaths)) {
      strength = 'weak';
      summary = `${name} ${p}`.trim();
    }
  } else if (SHELL_EXEC_TOOLS.has(name)) {
    const rawCmd = afterCmd != null ? _s(afterCmd) : splitHeredocs(_cmd(call)).cmd;
    const trimmed = rawCmd.trim();
    if (trimmed) {
      if (isStrongShellCommand(trimmed)) {
        strength = 'strong';
        summary = `${name}: ${trimmed.replace(/\s+/g, ' ').slice(0, 100)}`;
      } else if (RX_WEAK_SHELL.test(trimmed)) {
        strength = 'weak';
        summary = `${name}: ${trimmed.replace(/\s+/g, ' ').slice(0, 100)}`;
      }
    }
  }

  if (strength === 'none') {
    return { strength: 'none', failed: failure.failed, reason: failure.reason, signature: null, summary: '' };
  }

  const signature = failure.failed ? normalizeFailureSignature(call, failure.reason, failure.raw) : null;
  return {
    strength,
    failed: failure.failed,
    reason: failure.reason,
    signature,
    summary: summary.slice(0, 120),
  };
}

// ------------------------------------------------------------------ turn state machine

function createTurnState(opts = {}) {
  const maxFixRounds = resolveMaxFixRounds(opts.maxFixRounds, DEFAULT_MAX_FIX_ROUNDS);
  return {
    step: 0,
    lastEditStep: -1,
    lastWeakCheckStep: -1,
    lastStrongCheckStep: -1,
    lastStrongCheckSummary: '',
    lastWeakCheckSummary: '',
    touchedPaths: [],
    domains: [],
    failedChecks: [],
    fixRound: 0,
    maxFixRounds,
    stuckTriggered: false,
    stuckSignature: null,
    history: [],
  };
}

/**
 * Record one completed tool call and its result into the turn state.
 */
function recordToolCall(state, call, result) {
  if (!state || !call || !call.name) return state;
  const idx = state.step;
  state.step += 1;

  const mutation = detectMutation(call);
  let mutated = false;
  let afterCmd = null;

  if (mutation) {
    // Same convention as verify-nudge: a bare `git commit` after earlier writes doesn't invalidate checks on its own
    const isBareCommitAfterWrite = !mutation.paths.length && mutation.commit && state.lastEditStep >= 0;
    if (!isBareCommitAfterWrite) {
      mutated = true;
      state.lastEditStep = idx;
      for (const p of mutation.paths) {
        if (p && !state.touchedPaths.includes(p)) state.touchedPaths.push(p);
      }
      const nextDomains = classifyDomain(state.touchedPaths, [call]);
      for (const d of nextDomains) {
        if (!state.domains.includes(d)) state.domains.push(d);
      }
    }
    if (SHELL_EXEC_TOOLS.has(call.name) && mutation.cmd && mutation.pos >= 0) {
      afterCmd = mutation.cmd.slice(mutation.pos).replace(/^[^;&|\n]*/, '');
    }
  } else {
    // Still collect domain hints from non-mutating tools only if an edit already occurred
    if (state.lastEditStep >= 0) {
      const extraDomains = classifyDomain([], [call]);
      for (const d of extraDomains) {
        if (!state.domains.includes(d) && d !== 'code') state.domains.push(d);
      }
    }
  }

  // Classify check strength: if this call mutated files via exec, only the clause after the write counts
  const shouldCheck = !mutated || (afterCmd != null && afterCmd.trim().length > 0);
  let checkInfo = { strength: 'none', failed: false, reason: '', signature: null, summary: '' };
  if (shouldCheck) {
    checkInfo = classifyCheckStrength(call, result, state.touchedPaths, afterCmd);
    if (checkInfo.strength !== 'none') {
      if (checkInfo.failed) {
        const entry = {
          step: idx,
          tool: _s(call.name),
          strength: checkInfo.strength,
          summary: checkInfo.summary,
          reason: checkInfo.reason,
          signature: checkInfo.signature,
        };
        state.failedChecks.push(entry);
        // Check whether THIS failure's signature has occurred 2+ times since the last strong pass.
        // If a different failure signature occurs, clear stale stuckTriggered from an earlier signature.
        const matchingCount = state.failedChecks.filter(
          f => f.step > state.lastStrongCheckStep && f.signature === checkInfo.signature
        ).length;
        if (matchingCount >= 2) {
          state.stuckTriggered = true;
          state.stuckSignature = checkInfo.signature;
        } else {
          state.stuckTriggered = false;
          state.stuckSignature = null;
        }
      } else if (checkInfo.strength === 'strong') {
        state.lastStrongCheckStep = idx;
        state.lastStrongCheckSummary = checkInfo.summary;
        // A passing strong check clears any prior stuck flag
        state.stuckTriggered = false;
        state.stuckSignature = null;
      } else if (checkInfo.strength === 'weak') {
        state.lastWeakCheckStep = idx;
        state.lastWeakCheckSummary = checkInfo.summary;
      }
    }
  }

  state.history.push({
    step: idx,
    tool: _s(call.name),
    mutated,
    checkStrength: checkInfo.strength,
    checkFailed: checkInfo.failed,
    signature: checkInfo.signature,
  });

  return state;
}

// ------------------------------------------------------------------ final gate & prompt builder

// Strict explicit-unverified / blocked disclaimer matching:
// Must declare the change/verification itself unverified/untested/blocked — NOT casual negated verbs
// like "I didn't check the unrelated config file, everything works!".
const RX_EXPLICIT_UNVERIFIED = new RegExp([
  String.raw`\b(?:remains?\s+(?:unverified|untested|unchecked)|left\s+(?:unverified|untested|unchecked)|still\s+(?:unverified|untested|unchecked))\b`,
  String.raw`\b(?:is|are|was|were|be)\s+(?:still\s+|currently\s+)?(?:unverified|untested|unchecked)\b`,
  String.raw`\b(?:unverified|untested)\s*(?:$|[:.,;—–\-)]|\b(?:because|since|due\s+to|as\b))`,
  String.raw`\bnot\s+(?:yet\s+)?(?:verified|tested|checked)\s*(?:yet\b|$|[.,;—–\-)]|\b(?:because|since|due\s+to|live\b))`,
  String.raw`\b(?:haven['’]t|have\s+not|hasn['’]t|has\s+not|couldn['’]t|could\s+not|cannot|can['’]t|unable\s+to)\s+(?:yet\s+|actually\s+|personally\s+|live-?)?(?:verified|tested|verify|test)\b`,
  String.raw`\b(?:couldn['’]t|could\s+not|cannot|can['’]t|unable\s+to)\s+(?:run|execute)\s+(?:the\s+|live\s+|any\s+)?(?:tests?|checks?|verification|suite|script|command|oracle|probe)\b`,
  String.raw`\b(?:blocked\s+(?:on|by)\s+(?:missing|lack\s+of|no\s+|access|permissions?|credentials?|environment|network|service|hardware|live)|verification\s+(?:is\s+)?blocked)\b`,
  String.raw`\b(?:skipping|skipped)\s+(?:live\s+)?verification\b`,
  String.raw`\brolled\s+(?:it\s+)?back\b`,
].join('|'), 'i');

function explicitlyUnverifiedOrBlocked(text) {
  const cleaned = _s(text).replace(/```[\s\S]*?```/g, ' ').trim();
  if (!cleaned || /NO_REPLY/.test(cleaned)) return true;
  return RX_EXPLICIT_UNVERIFIED.test(cleaned);
}

const DOMAIN_ORACLES = {
  code: 'run the relevant unit/integration tests (`node --test`, `pytest`, `go test`, `cargo test`) or execute the changed code with real inputs',
  web_ui: 'verify the live rendered page/endpoint (`webapp_request`, `curl`, or `browser` snapshot/screenshot/evaluate) and confirm no runtime/HTTP errors',
  infra: 'verify the live service/container/config behavior (`systemctl status`/`is-active`, `docker ps`/`logs`, or a live endpoint probe — not just syntax validation)',
  data: 'run a script or query (`jq`, python/node check) that parses the output file and validates schema/row counts/values',
  cli: 'execute the script/CLI directly with real inputs/flags and verify its stdout, exit code, and side effects',
  device: 'read back the actual device/entity state after the command and confirm it reflects the requested change',
  db: 'run a readback query (`SELECT ...`) against the database to confirm the schema/rows match expectations',
};

function buildOracleHint(domains) {
  const list = (Array.isArray(domains) && domains.length ? domains : ['code'])
    .filter(d => DOMAIN_ORACLES[d]);
  const unique = [...new Set(list)];
  if (unique.length === 1) {
    return `${unique[0]}: ${DOMAIN_ORACLES[unique[0]]}`;
  }
  return unique.map(d => `${d} (${DOMAIN_ORACLES[d]})`).join('; ');
}

function buildGatePrompt({ state, reason, round, maxRounds, lastFailure }) {
  const targets = state.touchedPaths.length
    ? state.touchedPaths.slice(-4).join(', ')
    : '(recent edit)';
  const domains = state.domains.length ? state.domains : ['code'];
  const oracle = buildOracleHint(domains);

  if (reason === 'stuck_root_cause') {
    const failDesc = lastFailure ? `${lastFailure.summary} -> ${lastFailure.reason}` : 'repeated identical failure';
    return `[SYSTEM: Triforce Verify→Fix gate (round ${round}/${maxRounds}) — ROOT-CAUSE BREAKOUT] The same verification check failed twice with the same signature (${failDesc}). STOP symptom-patching. Inspect the underlying invariant, assumptions, inputs, or environment causing this error, fix the root cause on [${targets}], then re-run a real behavioral check (${oracle}). If genuinely blocked, state plainly what is failing and unverified.`;
  }

  if (reason === 'failed_check') {
    const failDesc = lastFailure ? `${lastFailure.summary} -> ${lastFailure.reason}` : 'the last verification check failed';
    return `[SYSTEM: Triforce Verify→Fix gate (round ${round}/${maxRounds})] The last verification check failed (${failDesc}) after editing [${targets}]. Diagnose and fix the failure, then re-run a real behavioral check (${oracle}) and confirm it passes. If blocked, state plainly what failed and remains unverified.`;
  }

  if (reason === 'weak_check_only') {
    const weakDesc = state.lastWeakCheckSummary ? ` (only saw weak check: ${state.lastWeakCheckSummary})` : '';
    return `[SYSTEM: Triforce Verify→Fix gate (round ${round}/${maxRounds})] You modified [${targets}] and have not run a behavioral check since the last edit${weakDesc}. Syntax checks, diffs, or file reads are not behavioral proof. Run a real boundary check for ${oracle}, and report the observed result — or state plainly that it is unverified/blocked.`;
  }

  return `[SYSTEM: Triforce Verify→Fix gate (round ${round}/${maxRounds})] You modified [${targets}] after the last passing behavioral check. Before finishing, verify at the real boundary for ${oracle} and report what it showed — or state plainly that it is unverified/blocked.`;
}

function isEnabledForSession(sessionKey) {
  const k = _s(sessionKey);
  return !(k.startsWith('subagent:') || k.startsWith('design-worker:'));
}

/**
 * Evaluate a candidate final reply against the turn's Triforce state.
 *
 * Returns:
 *   {
 *     action: 'allow' | 'retry',
 *     reason: string,
 *     prompt: string | null,
 *     warning: string | null,
 *     fixRound: number,
 *     maxFixRounds: number,
 *     domains: string[],
 *     touchedPaths: string[],
 *     stuckTriggered: boolean,
 *   }
 */
function evaluateFinal({ state, text, sessionKey, config } = {}) {
  const stateMax = state ? resolveMaxFixRounds(state.maxFixRounds, DEFAULT_MAX_FIX_ROUNDS) : DEFAULT_MAX_FIX_ROUNDS;
  const maxFixRounds = resolveMaxFixRounds(config?.triforceMaxFixRounds, stateMax);

  const baseResult = {
    action: 'allow',
    reason: 'bypass',
    prompt: null,
    warning: null,
    fixRound: state?.fixRound || 0,
    maxFixRounds,
    domains: state?.domains ? state.domains.slice() : [],
    touchedPaths: state?.touchedPaths ? state.touchedPaths.slice() : [],
    stuckTriggered: Boolean(state?.stuckTriggered),
  };

  if (!state || !isEnabledForSession(sessionKey)) {
    return { ...baseResult, reason: 'disabled' };
  }

  // Zero-overhead fast path for pure read-only / lookup / conversation turns
  if (state.lastEditStep < 0) {
    return { ...baseResult, reason: 'no_edits' };
  }

  // Already behaviorally verified after the last edit with no subsequent failure
  const latestFailure = state.failedChecks.length ? state.failedChecks[state.failedChecks.length - 1] : null;
  const hasFailureAfterStrong = Boolean(latestFailure && latestFailure.step > state.lastStrongCheckStep);
  const verifiedAfterLastEdit = state.lastStrongCheckStep >= state.lastEditStep && !hasFailureAfterStrong;

  if (verifiedAfterLastEdit) {
    return { ...baseResult, reason: 'verified' };
  }

  // Respect explicit honesty when the model states the change is unverified or blocked
  if (explicitlyUnverifiedOrBlocked(text)) {
    return { ...baseResult, reason: 'explicitly_unverified' };
  }

  // Never loop infinitely: cap retries at maxFixRounds
  if (state.fixRound >= maxFixRounds) {
    return {
      ...baseResult,
      action: 'allow',
      reason: 'max_fix_rounds_reached',
      warning: `Triforce gate cap reached (${state.fixRound}/${maxFixRounds}) with unverified edits on [${state.touchedPaths.join(', ')}]`,
    };
  }

  // Determine exact gate reason
  // Only trigger stuck_root_cause when the LATEST failure itself is the repeated stuck signature
  const latestIsStuck = Boolean(
    state.stuckTriggered
    && hasFailureAfterStrong
    && latestFailure
    && latestFailure.step >= state.lastEditStep
    && state.stuckSignature
    && latestFailure.signature === state.stuckSignature
  );

  let reason = 'unverified';
  if (latestIsStuck) {
    reason = 'stuck_root_cause';
  } else if (hasFailureAfterStrong && latestFailure.step >= state.lastEditStep) {
    reason = 'failed_check';
  } else if (state.lastWeakCheckStep >= state.lastEditStep) {
    reason = 'weak_check_only';
  }

  state.fixRound += 1;
  const prompt = buildGatePrompt({
    state,
    reason,
    round: state.fixRound,
    maxRounds: maxFixRounds,
    lastFailure: latestFailure,
  });

  return {
    ...baseResult,
    action: 'retry',
    reason,
    prompt,
    fixRound: state.fixRound,
    maxFixRounds,
    stuckTriggered: latestIsStuck,
  };
}

module.exports = {
  DEFAULT_MAX_FIX_ROUNDS,
  TRIFORCE_PROMPT_SECTION,
  createTurnState,
  recordToolCall,
  evaluateFinal,
  classifyDomain,
  classifyCheckStrength,
  detectMutation,
  detectCheckFailure,
  normalizeFailureSignature,
  explicitlyUnverifiedOrBlocked,
  // Re-export verify-nudge helpers used under the hood for transparency/testing
  writeOf,
  execWrites,
  isScratch,
};
