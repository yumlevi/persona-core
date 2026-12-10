'use strict';
/**
 * Per-call concurrency-safe classification for the agent loop's tool batches.
 *
 * A call is "concurrency-safe" when it only reads state, so running it
 * alongside other safe calls cannot change any result. Consecutive safe calls
 * run concurrently; an unsafe call waits for everything before it and blocks
 * everything after it. When in doubt: unsafe (serial).
 */

// Tools that are read-only regardless of input.
const ALWAYS_SAFE = new Set([
  'web_search', 'read_file', 'read_many_files', 'graph_query', 'graph_diff', 'query_about',
  'message_read', 'conversation_search', 'memory_history', 'memory_doctor', 'task_status', 'task_get', 'task_list', 'list_wakeups',
  'grep', 'glob', 'list_dir', 'git_status', 'git_diff', 'bg_list', 'bg_tail',
  'settings_read', 'list_project_scripts', 'decisions_list', 'decisions_get',
]);

// First tokens allowed in a read-only shell command segment.
const SHELL_READONLY = new Set([
  'ls', 'cat', 'head', 'tail', 'wc', 'stat', 'grep', 'egrep', 'fgrep', 'rg',
  'find', 'git', 'ps', 'df', 'du', 'sqlite3',
  'pwd', 'echo', 'cd', 'true', 'which', 'date', 'basename', 'dirname',
 
  'sed', 'awk', 'cut', 'tr', 'sort', 'uniq', 'jq', 'nl', 'tac', 'rev', 'column',
  'printf', 'md5sum', 'sha256sum', 'sha1sum', 'readlink', 'realpath', 'file',
  'diff', 'cmp', 'comm', 'od', 'strings', 'pgrep', 'id', 'whoami', 'hostname',
  'uname', 'nproc', 'free', 'uptime', 'seq', 'test', '[',
  'timeout', 'nice', 'ionice',
]);
// cd into the runtime's own trees keeps the call serial.
const PROTECTED_CD = /^(?:\/app(?:\/|$)|\/data(?:\/|$))/;
const GIT_READONLY = new Set(['log', 'show', 'diff', 'status', 'rev-parse', 'ls-files', 'ls-tree', 'blame', 'show-ref', 'cat-file', 'describe']);

// ranges, +N) plus p, q, d, = or s/re/repl/ with flags g, p, I or a number.
// No w, W, e, r, R, s///w, s///e, braces or labels.
const SED_CMD = /^\s*(?:(?:\d+|\$|\/[^\/]*\/)(?:,(?:\d+|\$|\/[^\/]*\/|\+\d+))?)?\s*(?:!\s*)?(?:[pqd=]|s([\/|#,:])(?:(?!\1)[^\\]|\\.)*\1(?:(?!\1)[^\\]|\\.)*\1[gpI0-9]*)?\s*$/;
function sedScriptIsReadonly(script) {
  // A ';' inside a substitution splits it into halves that fail SED_CMD: refused (serial).
  return String(script).split(';').every(p => SED_CMD.test(p));
}

const AWK_UNSAFE = /system|getline|[>|]|close|fflush|@include|@load|ENVIRON/;
const FIND_MUTATING = new Set(['-delete', '-exec', '-execdir', '-ok', '-okdir', '-fprint', '-fprint0', '-fprintf', '-fls']);

/**
 * Quote-aware tokenizer. Returns array of {t, op} or null if the string uses
 * something we refuse to reason about (command substitution, process
 * substitution, unterminated quotes, escapes we don't model).
 */
function tokenize(cmd) {
  // Command/process substitution can run anything, even inside double quotes.
  // Refuse them anywhere (also inside single quotes: conservative).
  if (/`|\$\(|<\(|>\(/.test(cmd)) return null;
  const out = [];
  let cur = '';
  let has = false;
  let q = null;
  const push = () => { if (has) out.push({ t: cur }); cur = ''; has = false; };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (q) {
      if (c === q) { q = null; continue; }
      if (q === '"' && c === '\\' && i + 1 < cmd.length) { cur += cmd[++i]; continue; }
      cur += c; continue;
    }
    if (c === "'" || c === '"') { q = c; has = true; continue; }
    if (c === '\\') { if (i + 1 < cmd.length) { cur += cmd[++i]; has = true; } continue; }
    if (c === ' ' || c === '\t') { push(); continue; }
    if (c === '\n' || c === ';') { push(); out.push({ op: ';' }); continue; }
    if (c === '|' || c === '&') {
      push();
      if (cmd[i + 1] === c) { out.push({ op: c + c }); i++; }
      else out.push({ op: c });
      continue;
    }
    if (c === '>' || c === '<') {
      push();
      out.push({ op: c });
      continue;
    }
    cur += c; has = true;
  }
  if (q) return null;
  push();
  return out;
}

// Harmless redirects: stderr/stdout to /dev/null, and 2>&1. Removed before
// tokenizing so they don't count as writes.
function stripHarmlessRedirects(cmd) {
  return cmd
    .replace(/(^|[\s;|&])(?:[0-9]|&)?>>?\s*\/dev\/null(?=$|[\s;|&])/g, '$1')
    .replace(/(^|[\s;|&])[0-9]>&[0-9](?=$|[\s;|&])/g, '$1');
}

// Pragmas that write without '=' (wal_checkpoint, incremental_vacuum, optimize).
const WRITE_PRAGMA = /^pragma\s+(?:[\w"`\[\]]+\s*\.\s*)?["`\[]?(wal_checkpoint|incremental_vacuum|optimize)\b/i;
function p9WritePragma(st) { return WRITE_PRAGMA.test(st); }
function sqlIsReadonly(sql) {
  const s = String(sql).trim();
 
  if (/^\.(?:tables|schema|indexes|indices|fullschema)(?:\s+[\w%*.]+)?$/.test(s)) return true;
  if (!s || s.startsWith('.')) return false;
  if (/writefile|load_extension|readfile|\bedit\s*\(|\battach\b/i.test(s)) return false;
  const stmts = s.split(';').map(x => x.trim()).filter(Boolean);
  if (!stmts.length) return false;
  return stmts.every(st => {
    if (/^select\b/i.test(st)) return true;
    if (/^pragma\b/i.test(st)) return !st.includes('=') && !p9WritePragma(st); // PRAGMA x=y writes; so does wal_checkpoint
    return false;
  });
}

function segmentIsReadonly(words) {
  if (!words.length) return true; // empty segment (e.g. trailing ;)
  const [cmd, ...args] = words;
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(cmd)) return false; // env prefix / assignment
  if (!SHELL_READONLY.has(cmd)) return false;
  // Writes via long options (git diff --output=f, git log --output, rg --pre cmd)
  if (args.some(a => /^--output\b/.test(a) || /^--pre\b/.test(a))) return false;
  switch (cmd) {
    case 'find':
      return !args.some(a => FIND_MUTATING.has(a));
    case 'git': {
      let i = 0;
      while (i < args.length && args[i].startsWith('-')) {
        if (args[i] === '-C') { i += 2; continue; }
        if (args[i] === '--no-pager' || args[i] === '--no-optional-locks') { i++; continue; }
        return false; // -c key=val, --exec-path, --git-dir etc.: refuse
      }
      if (!GIT_READONLY.has(args[i])) return false;
      // git diff/log --ext-diff / --textconv can run configured programs; still
      // read-only in practice, but be conservative.
      return !args.some(a => a === '--ext-diff');
    }
    case 'sqlite3': {
      const pos = [];
      for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (a === '-cmd' || a === '-init') return false;
        if (a === '-separator' || a === '-newline' || a === '-nullvalue') { i++; continue; }
        if (a.startsWith('-')) continue;
        pos.push(a);
      }
      // pos[0] = db file; need >=1 SQL arg (without it sqlite3 reads stdin).
      if (pos.length < 2) return false;
      return pos.slice(1).every(sqlIsReadonly);
    }
    case 'cd':
      return !(args[0] && PROTECTED_CD.test(args[0]));
    case 'date':
      return !args.some(a => a === '-s' || /^--set\b/.test(a));
    case 'sort':
      return !args.some(a => /^-[A-Za-z]*o/.test(a) || /^--compress-program\b/.test(a));
    case 'uniq':
      return args.filter(a => !a.startsWith('-')).length <= 1; // 2nd positional = output file
    case 'file':
      return !args.some(a => /^-[A-Za-z]*C/.test(a) || a === '--compile');
    case 'hostname':
      return args.every(a => a.startsWith('-') && !/^-[A-Za-z]*[bF]/.test(a) && a !== '--file' && a !== '--boot');
    case 'ionice':
      if (args.some(a => /^-[A-Za-z]*[pPu]/.test(a) || /^--(?:pid|pgid|uid)\b/.test(a))) return false;
      // falls through
    case 'nice':
    case 'timeout': {
      // Wrapper: skip its own options (and their values), then check the wrapped command.
      const withVal = { timeout: ['-s', '-k', '--signal', '--kill-after'], nice: ['-n', '--adjustment'], ionice: ['-c', '-n', '--class', '--classdata'] }[cmd];
      let i = 0;
      while (i < args.length && args[i].startsWith('-')) i += withVal.includes(args[i]) ? 2 : 1;
      if (cmd === 'timeout') i++; // duration
      const inner = args.slice(i);
      if (!inner.length) return cmd !== 'timeout';
      return segmentIsReadonly(inner);
    }
    case 'sed': {
      const scripts = [];
      const pos = [];
      let sawE = false;
      for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (a === '-e' || a === '--expression') { scripts.push(args[++i]); sawE = true; continue; }
        if (a.startsWith('--expression=')) { scripts.push(a.slice(13)); sawE = true; continue; }
        if (/^-[nErsuz]+$/.test(a) || a === '--quiet' || a === '--silent' || a === '--posix' || a === '--regexp-extended') continue;
        if (a.startsWith('-') && a !== '-') return false; // -i, --in-place, -f, unknown flags
        pos.push(a);
      }
      if (!sawE) { if (!pos.length) return false; scripts.push(pos[0]); }
      return scripts.every(s => s != null && sedScriptIsReadonly(s));
    }
    case 'awk': {
      let prog = null;
      for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (a === '-F' || a === '-v') { i++; continue; }
        if (/^-[Fv]./.test(a)) continue;
        if (a.startsWith('-')) return false; // -f progfile, -i/--include, -l/--load, -E, unknown
        prog = a;
        break;
      }
      return prog != null && !AWK_UNSAFE.test(prog);
    }
    default:
      return true;
  }
}

/** True only when a shell command string is confidently read-only. */
function shellIsReadonly(command) {
  if (typeof command !== 'string' || !command.trim()) return false;
  const toks = tokenize(stripHarmlessRedirects(command));
  if (!toks) return false;
  let words = [];
  for (const tk of toks) {
    if (tk.op) {
      // Any remaining redirect is a write (>) or something we don't model (<).
      if (tk.op === '>' || tk.op === '<') return false;
      if (tk.op === '&') return false; // background job outlives the call
      if (!segmentIsReadonly(words)) return false;
      words = [];
      continue;
    }
    words.push(tk.t);
  }
  return segmentIsReadonly(words);
}

/**
 * isConcurrencySafe(toolBlock, ctx): toolBlock is a tool_use block {name, input}.
 * ctx.localExec is false when shell tools are executed by a connected client
 * (Spore Code CLI); those always run serially.
 */
function isConcurrencySafe(call, ctx = {}) {
  if (!call || typeof call.name !== 'string') return false;
  const name = call.name;
  const input = (call.input && typeof call.input === 'object') ? call.input : {};
  if (ALWAYS_SAFE.has(name)) return true;
  switch (name) {
    case 'web_fetch': {
      const m = input.method == null ? 'GET' : String(input.method).toUpperCase();
      return m === 'GET';
    }
    case 'exec':
      if (ctx.localExec === false) return false;
      if (input.background || input.run_in_background) return false;
      return shellIsReadonly(input.command);
    default:
      return false;
  }
}

module.exports = {
  isConcurrencySafe,
  shellIsReadonly,
  _internal: { tokenize, sqlIsReadonly, stripHarmlessRedirects },
};
