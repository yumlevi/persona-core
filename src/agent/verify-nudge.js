'use strict';
// Check before saying done.
//
// When a turn wrote files after its last test or run, and the final reply
// claims the change is done / fixed / live / working, the model gets ONE note:
// run a check on the change, or say plainly that it is not checked yet. Never
// a second note in the same turn, never on a turn without writes.
//
// write  = write_file / edit_file / remote_write_file / save_tool, or a shell
//          command that writes: sed -i, perl -pi, tee FILE, > / >> FILE, git
//          apply/am/cherry-pick/merge/rebase/stash pop, patch -p, a python/node
//          heredoc that writes a real file. Scratch paths, notes, logs, media
//          and status/plan files are the agent's own records, not product writes.
// check  = after the last write: a command that runs a test, build or script,
//          or reads back a written file; a web request, browser look or log tail.
// claim  = a sentence with done/fixed/shipped/deployed/resolved, "is live/
//          working/in place/ready", "works", "should work now"; not negated,
//          conditional, future or a question. A reply that already says it is
//          untested or unverified is exempt.
// Every error fails open (the draft ships unchanged).

const VERSION = 1;
const RULE = 'verify-nudge';
const _s = (v) => (v == null ? '' : String(v));

function on(sessionKey) {
  const k = _s(sessionKey);
  return !(k.startsWith('subagent:') || k.startsWith('design-worker:'));
}


// ------------------------------------------------------------------ writes
const SCRATCH = /^(?:["']?)(?:\/tmp\/|\/workspace\/tmp\/|\/dev\/|\/private\/tmp\/|\/var\/folders\/|\/workspace\/logs\/|\/workspace\/\.cache\/)/;
// notes and bookkeeping (status/plan/handoff notes, logs, watcher state): the agent's own records, not product writes.
// Media outputs (screenshots, renders) and bare upper-case marker files (LIVE, DONE) are records too.
const NOTES = /\.(?:md|txt|log|jsonl|out|err|nohup|pid|tmp|lock|jpe?g|png|gif|webp|mp4|webm|mov|wav|mp3)$|(?:^|[-_.\/])(?:state|status|handoff|plan|notes?|progress|watch|cursor|seen|heartbeat|changelog)[-_.\w]*\.json$|\.worker\.json$/i;
const MARKER = /(?:^|\/)[A-Z][A-Z0-9_]+$/;   // case-sensitive: LIVE, DONE, APPLIED
const isScratch = (p) => { const s = _s(p).trim().replace(/^["']|["']$/g, ''); return !s || !/[^\/.\s]/.test(s) || SCRATCH.test(s) || NOTES.test(s) || MARKER.test(s); };
const WRITE_TOOLS = { write_file: 'path', edit_file: 'path', remote_write_file: 'path', save_tool: 'name' };
function _cmd(t) { const i = (t && t.input) || {}; return _s(i.command || i.cmd || ''); }
const base = (p) => _s(p).replace(/["'`\\]/g, '').replace(/\/+$/, '').split('/').pop();

// heredoc bodies are data, not commands: blank them before scanning (kept separately for python/node write detection)
function splitHeredocs(c) {
  const bodies = [];
  const out = c.replace(/<<-?\s*(['"]?)(\w+)\1([^\n]*)\n([\s\S]*?)\n\s*\2\b/g, (all, q, tag, rest, body) => { bodies.push({ body, at: all }); return `<<${tag}${rest}\n__HEREDOC__\n${tag}`; });
  return { cmd: out, bodies };
}
const RX_REDIR = /(?:^|[^<>&\d=-])(>{1,2})\s*(["']?)((?:~|\/|\.\/|\$\{?\w+\}?\/)[^\s"';|&)]*|[\w][\w.-]*\.[A-Za-z0-9]{1,6})\2(?=[\s;|&)]|$)/g;
const RX_SED_I = /\b(?:sed\s+(?:-[a-zA-Z]*\s+)*-i|perl\s+-[a-z]*p[a-z]*i|perl\s+-[a-z]*i[a-z]*p)\S*\s+[\s\S]*?(\S+)\s*(?=$|[;&|\n])/g;
const RX_TEE = /\btee\s+(?:-a\s+)?((?!-)[^\s;|&]+)/g;
const RX_GIT_W = /\bgit\s+(?:-C\s+\S+\s+)?(apply|am|cherry-pick|merge(?!-)|rebase|stash\s+pop|commit)\b/g;
const RX_PATCH = /\bpatch\s+-p\d/;
const RX_HD_WRITE = /open\([^)]*['"][wa]b?\+?['"]|write_text\(|write_bytes\(|writeFileSync|appendFileSync|shutil\.(?:copy\w*|move)\(|os\.replace\(|\.to_csv\(|json\.dump\(/;

/** {paths:[...], commit:boolean} for one exec command, or null when it writes nothing outside scratch */
// inline programs (python -c, node -e, awk, jq) are code, not shell: their '>' is a comparison
const RX_INLINE = /\b(python3?(?:\.\d+)?|node|awk|gawk|jq|bc)(\s+(?:-[a-zA-Z]+\s+)*)(["'])(?:\\.|(?!\3)[\s\S])*\3/g;   // -> 'python3 -c __CODE__' (the run stays visible)
const BACKUP = /\.bak\b|\.orig\b|\.pre[-_.]|_pre_|[-_.]backup|\/backups?\//i;
const PATHLIKE = /^(?:~|\.{0,2}\/|\$\{?\w+\}?\/)?[\w.~${}\/@+:=-]+$/;
/** normalise a captured write target: '' = not a file, '(var write)' = file behind a shell variable */
function target(p) {
  const s = _s(p).trim().replace(/\\+(?=[$"'])/g, '').replace(/^["']+|["'),]+$/g, '');
  if (!s || !PATHLIKE.test(s) || /^\d/.test(s) || /^[-+=]/.test(s)) return '';
  if (/^\$\{?\w+\}?$/.test(s)) return '(var write)';
  if (s.includes('/')) return s.split('/').some(seg => seg.length >= 2 && /[A-Za-z]/.test(seg)) ? s : '';
  return /\.[A-Za-z][A-Za-z0-9]{0,5}$/.test(s) && /^[A-Za-z_$]/.test(s) ? s : '';
}
// the files an inline python/node script writes: the target argument of open(X,'w'), X.write_text(), writeFileSync(X),
// os.replace(_, X), shutil.copy/move(_, X), df.to_csv(X); a variable is resolved from `X = '...'` in the same script
// ('' when it cannot be resolved). Paths the script only reads are not writes.
const HD_TARGET = [
  /open\(\s*([^,()]+?)\s*,\s*['"][wax]b?\+?['"]/g, /(?:Path\(\s*([^()]+?)\s*\)|\b([A-Za-z_]\w*))\.write_(?:text|bytes)\(/g, /writeFileSync\(\s*([^,]+?)\s*,/g,
  /os\.replace\([^,]+,\s*([^)]+?)\s*\)/g, /shutil\.(?:copy\w*|move)\([^,]+,\s*([^)]+?)\s*\)/g, /\.to_csv\(\s*([^,)]+?)\s*[,)]/g,
];
function hdTargets(body) {
  const out = [];
  const resolve = (arg) => {
    let a = _s(arg).trim().replace(/^f(?=['"])/, '');
    const q = /^(['"])([^'"]+)\1/.exec(a); if (q) return q[2];
    const id = /^([A-Za-z_]\w*)/.exec(a); if (!id) return '';
    const as = new RegExp(`\\b${id[1]}\\s*=\\s*(?:Path\\()?f?(['"])([^'"]+)\\1`).exec(body);
    return as ? as[2] : '';
  };
  for (const re of HD_TARGET) { re.lastIndex = 0; let m; while ((m = re.exec(body))) out.push(resolve(m[1] || m[2])); }
  return out;
}
function execWrites(cmdRaw) {
  const { cmd: cmd0, bodies } = splitHeredocs(_s(cmdRaw));
  const cmd = cmd0.replace(RX_INLINE, '$1$2__CODE__ ');
  const paths = []; let pos = -1; let commit = false; let m;
  const cwd = (cmd.match(/^\s*cd\s+(["']?)([^\s"';&]+)\1\s*(?:&&|;|\n)/) || [])[2] || '';
  const cwdScratch = !!cwd && isScratch(cwd.replace(/\/?$/, '/'));   // `cd /workspace/tmp && ... > out.json`: relative targets are scratch
  const rel = (q) => !/^(?:\/|~|\$)/.test(q);
  const hit = (p, at) => { const q = /^\(/.test(_s(p)) ? _s(p) : target(p); if (q && !isScratch(q) && !BACKUP.test(q) && !(cwdScratch && (rel(q) || /^\(script/.test(q)))) { paths.push(q); pos = Math.max(pos, at); } };
  RX_REDIR.lastIndex = 0; while ((m = RX_REDIR.exec(cmd))) hit(m[3], m.index);
  RX_SED_I.lastIndex = 0; while ((m = RX_SED_I.exec(cmd))) hit(m[1], m.index);
  RX_TEE.lastIndex = 0; while ((m = RX_TEE.exec(cmd))) hit(m[1], m.index);
  // a commit right after a check in the same command (`build --check && git commit`) is the checked state being recorded
  RX_GIT_W.lastIndex = 0; while ((m = RX_GIT_W.exec(cmd))) { if (m[1] === 'commit') { if (!RX_RUN.test(cmd.slice(0, m.index))) { commit = true; pos = Math.max(pos, m.index); } } else hit('(git ' + m[1] + ')', m.index); }
  if ((m = RX_PATCH.exec(cmd))) hit('(patch)', m.index);
  for (const b of bodies) {
    if (!/\b(?:python3?|node)\b/.test(cmd) || !RX_HD_WRITE.test(b.body)) continue;
    const at = cmd.indexOf('__HEREDOC__');
    const ts = hdTargets(b.body);
    if (!ts.length) { hit('(script write)', at); continue; }
    for (const p of ts) if (p) hit(p, at); else hit('(script write)', at);   // '' = target not resolvable
  }
  if (!paths.length && !commit) return null;
  return { paths, commit, pos, cmd };
}

/** write descriptor for a tool call, or null */
function writeOf(t) {
  if (!t || !t.name) return null;
  const i = t.input || {};
  if (WRITE_TOOLS[t.name]) {
    const p = _s(t.name === 'save_tool' ? `/workspace/tools/${i.name || ''}` : (i.path || i.file_path));
    return isScratch(p) ? null : { paths: [p], commit: false, pos: -1, cmd: '' };
  }
  if (t.name === 'exec' || t.name === 'remote_exec') return execWrites(_cmd(t));
  return null;
}

// ------------------------------------------------------------------ checks
const RX_RUN = new RegExp([
  String.raw`\bnode\s+(?:--check|-c|--test|-e|-p)\b`, String.raw`\bnode\s+(?:-\S+\s+)*\S+\.[cm]?[jt]s\b`, String.raw`\bnpx\s+\S+`, String.raw`\bbun\s+(?:test|run)\b`,
  String.raw`\bpy_compile\b`, String.raw`\bpytest\b`, String.raw`\bpython3?(?:\.\d+)?\s+(?:-u\s+)?(?:-m\s+\w|-c\s|\S+\.py\b)`, String.raw`\buv\s+run\b`,
  String.raw`\b(?:ba|z)?sh\s+(?:-\w+\s+)*\S+\.sh\b`, String.raw`(?:^|[;&|(]\s*|\btimeout\s+\d+\w?\s+|\b[A-Z_][A-Z0-9_]*=\S*\s+)\.{1,2}\/[\w.-]+(?:\/[\w.-]+)*`, String.raw`(?:^|[;&|(]\s*|\btimeout\s+\d+\w?\s+|\b[A-Z_][A-Z0-9_]*=\S*\s+)\/\S+\.(?:sh|py)\b`,
  String.raw`\bnpm\s+(?:run\s+)?(?:test|build|lint|check)\b`, String.raw`\bmake\b`, String.raw`\b(?:go|cargo)\s+(?:test|build|vet|check|run)\b`, String.raw`\b(?:tsc|eslint|ruff|mypy|basedpyright|pyright|shellcheck|swift\s+build|xcodebuild|gradle\w*)\b`,
  String.raw`\bbuild\.sh\b`, String.raw`\bselftest\b|--self-?test\b|--dry-run\b|--check\b`, String.raw`\bcurl\b`, String.raw`\bwget\b`, String.raw`\bjq\b\s+\S*\s*\S+\.json`,
  String.raw`\bgit\s+(?:-C\s+\S+\s+)?(?:diff|show)\b`,
].join('|'));
const RX_READ = /\b(?:cat|head|tail|less|sed\s+-n|awk|grep|rg|diff|cmp|md5sum|sha256sum|shasum|wc|stat|ls|file|xxd|jq|yq|sqlite3)\b/;
const CHECK_TOOLS = new Set(['webapp_request', 'web_fetch', 'remote_tail', 'web_serve', 'analyze_media', 'analyze_video', 'analyze_audio']);
const READ_TOOLS = new Set(['read_file', 'remote_read_file', 'view_image', 'analyze_image', 'grep', 'glob']);

/** does call t (at or after the last write) check the written paths? `after` = command text after the write token */
function checks(t, writtenBases, after) {
  if (!t || !t.name) return false;
  const i = t.input || {};
  if (CHECK_TOOLS.has(t.name)) return true;
  if (t.name === 'browser') return /navigate|screenshot|evaluate|launch/.test(_s(i.action));
  if (READ_TOOLS.has(t.name)) {
    const p = _s(i.path || i.file_path);
    if (!writtenBases.size) return true;
    if (t.name === 'grep' || t.name === 'glob') return [...writtenBases].some(b => p === '' || b.dir.startsWith(p.replace(/\/+$/, '')) || p.endsWith(b.name));
    return [...writtenBases].some(b => base(p) === b.name);
  }
  if (t.name === 'exec' || t.name === 'remote_exec') {
    const c = after != null ? after : splitHeredocs(_cmd(t)).cmd;
    if (RX_RUN.test(c)) return true;
    if (RX_READ.test(c)) return !writtenBases.size || [...writtenBases].some(b => b.name.length > 2 && c.includes(b.name));
  }
  return false;
}

/** {at, tool, what, checked} for the turn's tool calls; at = index of the last write (-1 none) */
function lastWrite(tools) {
  const arr = Array.isArray(tools) ? tools.filter(Boolean) : [];
  let at = -1, w = null; let anyWrite = false;
  arr.forEach((t, idx) => {
    const x = writeOf(t); if (!x) return;
    if (!x.paths.length && x.commit && anyWrite) return;   // commit after earlier writes: the content check is what counts
    anyWrite = true; at = idx; w = x;
  });
  if (at < 0) return { at: -1, checked: true };
  const bases = new Set();
  for (const x of arr.slice(0, at + 1).map(writeOf).filter(Boolean)) for (const p of x.paths) if (!/^\(/.test(p)) bases.add(p);
  const wb = new Set([...bases].map(p => ({ name: base(p), dir: _s(p).replace(/\/[^/]*$/, '') })));
  // the write call itself: only the part after its last write token counts (`sed -i ... && node --check f`)
  const self = arr[at];
  if ((self.name === 'exec' || self.name === 'remote_exec') && w && w.cmd) {
    const after = w.cmd.slice(w.pos).replace(/^[^;&|\n]*/, '');   // drop the write clause itself
    if (checks(self, wb, after)) return { at, tool: self.name, what: whatOf(self, w), checked: true };
  }
  for (let j = at + 1; j < arr.length; j++) if (checks(arr[j], wb)) return { at, tool: self.name, what: whatOf(self, w), checked: true, by: `${arr[j].name} ${(_cmd(arr[j]) || _s((arr[j].input || {}).path || (arr[j].input || {}).url)).replace(/\s+/g, ' ').slice(0, 100)}`.trim() };
  return { at, tool: self.name, what: whatOf(self, w), checked: false };
}
function whatOf(t, w) {
  const p = (w && w.paths && w.paths[0]) || '';
  if (p && !/^\(/.test(p)) return `${t.name} ${p}`.slice(0, 120);
  return `${t.name}: ${_cmd(t).replace(/\s+/g, ' ')}`.slice(0, 120);
}

// ------------------------------------------------------------------ done claims
function units(text) {
  let inCode = false; const out = [];
  for (const line of _s(text).split('\n')) { if (/^\s*(?:```|~~~)/.test(line)) { inCode = !inCode; continue; } if (!inCode && line.trim() && !/^\s*[|>]/.test(line)) out.push(line); }
  return out;
}
const SENT_SPLIT = /(?<=[a-z0-9)\]"”*%`][.!?])\s+(?=[A-Z*(\["`-])|;\s+/;
const RX_CLAIM = /\b(?:done|fixed|shipped|deployed|resolved)\b|\b(?:is|are|now|it['’]?s|that['’]?s|all|both|everything|they['’]re)\s+(?:now\s+|all\s+|fully\s+)?(?:live|working|in place|ready|good to go)\b|\b(?:live|working|in place)\s+now\b|\bworks(?:\s+now)?\b|\bshould\s+(?:now\s+)?(?:work|be\s+(?:fixed|live|working|good|ok|fine))\b/i;
// negation/condition/future right before the claim word
const NEG_BEFORE = /\b(?:not|never|no|isn['’]t|aren['’]t|wasn['’]t|weren['’]t|won['’]t|wouldn['’]t|hasn['’]t|haven['’]t|nothing|nor|neither)\s+(?:\w+\s+){0,2}$/i;
const COND_BEFORE = /\b(?:if|once|when|whenever|unless|until|after|whether|before|as soon as|since)\b/i;
const REL_PRE = /\b(?:that|which|who|whose\s+\w+)\s+(?:is|are|was|were)\s+(?:now\s+|already\s+|both\s+|all\s+)?$/i;   // 'the rows that are done'
const ITEM_PRE = /\*\*[^*\n]+:\s*\*\*\s*$|\*\*[^*\n]+\*\*\s*:\s*$/;   // '- **Fitting under the cap:** done' (status list item)
const WORKS_DESC = /^\s*(?:as|like|by|for|with|on|in|when|if|across|the same|out|through)\b/i;   // 'works as one more data source'
const FUT_BEFORE = /\b(?:will|i['’]ll|we['’]ll|it['’]ll|going to|plan to|about to|to be|needs? to|has to|have to|yet to|can be|could be|would be|can['’]t be|cannot be|couldn['’]t be|must be|may be|might be|will be|won['’]t be|left to|still to)\s+(?:\w+\s+){0,2}$/i;
const NOT_CLAIM_AFTER = /^\s*(?:by|at|before|in\s+~?\d|within|around|tomorrow|tonight|soon|later|next|for\s+(?:the\s+)?(?:day|night|now)|with\s+(?:my|the|this)\s+(?:review|look))/i;
const NEG_PRE = /\b(?:not|never|no|none|nothing|neither|nor|isn['’]t|aren['’]t|wasn['’]t|weren['’]t|won['’]t|hasn['’]t|haven['’]t|without)\b(?:\W+\w+){0,5}\W*$/i;
const POST_NOT = /^\W*(?:yet|but\s+(?:not|off|unused|disabled)|except|apart from|or (?:checked|tested|verified))\b/i;
const PARTIAL = /\b(?:partly|partially|mostly|almost|nearly|half|not fully|only part)\b/i;
// run/job/eval state and progress counts are not claims about a file change
const RUN_DOMAIN = /\b(?:jobs?|runs?|sweeps?|evals?|evaluations?|training|sampling|samples?|units?|tasks?|videos?|clips?|sets?|pilot|backfill|cleanup|steps?|checkpoints?|ckpts?|nodes?|gpus?|pods?|workers?|queue[ds]?|batch(?:es)?|launch\w*|relaunch\w*|resume[ds]?|scores?|scoring|hill-?climb|round|export|downloads?|uploads?|generation|backfills?|merge-line)\b/i;
const COUNT_PRE = /(?<![\w.])\d[\d,.]*\s*k?\b(?:\W+\w+){0,3}\W*$/i;
// the sentence carries its own evidence (a check result, a read time)
const EVIDENCE = /\b(?:checked|verified|confirmed|tested|passe[sd]|passing|pass\b|shows?|showed|matches|exit(?:ed)?\s+0|as of|read at|live read|byte-for-byte|re-?ran)\b|\b\d+\s*\/\s*\d+\b|\b\d+\s+of\s+\d+\b/i;   // a clock time alone ('live at 13:34') is not evidence of a check
const BOLD_LABEL = /^\s*(?:[-*#>]\s*)*\*\*\s*(?:done|fixed|live)\b[^*]{0,30}\*\*/i;   // '**Done:**' status-section label
const ESTIMATE = /\b(?:around|about|by|at|until|before)\s+~?\d|\bestimate[ds]?\b|\beta\b|\bETA\b/i;
// the claim is about a change the agent made: an own-action verb form ('I fixed', 'fixed the'), a sentence that opens with
// the word ('Done.', 'Fixed:'), or a change/artifact noun before it in the sentence ('the script is now fixed')
const OWN_PRE = /\b(?:i|we)(?:['’]ve|\s+have|\s+just|\s+also|\s+now)*\s*$/i;
const OPENER_PRE = /^\W*(?:all\s+|both\s+|everything\s+|it['’]?s\s+|that['’]?s\s+|now\s+)?$/i;
const CHANGE_SUBJ = /\b(?:scripts?|code|fix(?:es|ed)?|patch(?:es|ed)?|changes?|edits?|pages?|viewers?|boards?|dashboards?|links?|apps?|features?|configs?|settings?|files?|bugs?|issues?|errors?|crash(?:es)?|problems?|tests?|tools?|buttons?|panels?|views?|ui|layouts?|guards?|checkers?|rules?|hooks?|wrappers?|modules?|functions?|endpoints?|api|servers?|backend|frontend|templates?|reports?|tables?|plots?|charts?|sections?|columns?|rows?|filters?|parsers?|loaders?|pipelines?|cap|cutoffs?|limits?|cron|watch(?:er)?s?|alerts?|workflows?|logbook|appendix|readme|docs?|site|html|css|yaml|it|this|that|both|everything)\b/i;
const STRONG_SUBJ = /\b(?:the|this|that|my|our|your|both)\s+(?:\w+[\s-]+){0,3}(?:fix(?:es)?|scripts?|code|configs?|patch(?:es)?|pages?|viewers?|guards?|checkers?|bugs?|crash(?:es)?|errors?|hooks?|wrappers?|templates?)\s+(?:\w+\s+){0,2}$/i;
const NOT_STATE = /^\s*(?:to|at|on|for|with|before|after|in)\b/i;   // 'ready to start', 'fixed to us7', 'fixed at 0.5', 'fixed before the result'
const LABEL_WORD = /\b(?:to|as|from|into|the|a|an|under|in|than)\s+$/;   // 'next to Done', 'the Done column'
const THIRD = /\bon (?:its|their) own\b|\b(?:user|you|he|she|they)\s+(?:has\s+|have\s+|already\s+)?(?:fixed|shipped|deployed|resolved|done)\b/i;
const META = /\b(?:market|feature|nudge|spec|rule)\b[^.]{0,40}\b(?:says?|claims?)\b|["“'‘](?:done|fixed|live|works)["”'’]/i;   // quoting the words, not claiming
// the reply already says plainly that it is not checked
const UNCHECKED = /\b(?:not|haven['’]t|have not|hasn['’]t|has not|didn['’]t|did not|couldn['’]t|could not|wasn['’]t|was not|unable to)\s+(?:yet\s+|been\s+|actually\s+|personally\s+|re-?)?(?:verified|tested|checked|confirmed|run|tried|re-?read|verify|test|check|confirm|run|try)\b|\b(?:unverified|untested|unchecked|(?:not|isn['’]t|aren['’]t) (?:yet )?(?:live|deployed|applied|verified|tested|checked))\b|\bnot checked yet\b|\brolled (?:it )?back\b/i;

/** first done-claim in the reply -> {word, sentence} or null */
function doneClaim(text, trace) {
  const t = _s(text);
  const skip = (s, why) => { if (trace) trace.push({ s: _s(s).trim(), why }); };
  if (!t.trim() || /NO_REPLY/.test(t)) return null;
  if (UNCHECKED.test(t.replace(/```[\s\S]*?```/g, ' '))) { skip((t.match(UNCHECKED) || [''])[0], 'says-unchecked'); return null; }
  for (const line of units(t)) {
    if (BOLD_LABEL.test(line)) { skip(line, 'bold-label'); continue; }
    const l = line.replace(/`[^`\n]*`/g, ' x ');
    for (const s of l.split(SENT_SPLIT)) {
      const re = new RegExp(RX_CLAIM.source, 'gi'); let m;
      while ((m = re.exec(s))) {
        const pre = s.slice(0, m.index), post = s.slice(m.index + m[0].length);
        if (/\?\s*$/.test(s) || /\?/.test(post.split(/[.!]/)[0] || '')) { skip(s, 'question'); break; }
        const ownFix = OWN_PRE.test(pre) || STRONG_SUBJ.test(pre);   // 'I fixed the error that stopped this job' is about a change, not run state
        const whole = EVIDENCE.test(s) ? 'evidence' : (RUN_DOMAIN.test(s) && !ownFix) ? 'run-domain' : PARTIAL.test(s) ? 'partial' : META.test(s) ? 'meta' : THIRD.test(s) ? 'third-party' : '';
        if (whole) { skip(s, whole); break; }   // whole sentence out
        const part = (NEG_BEFORE.test(pre) || NEG_PRE.test(pre)) ? 'negated' : COND_BEFORE.test(pre) ? 'conditional' : FUT_BEFORE.test(pre) ? 'future'
          : POST_NOT.test(post) ? 'not-yet' : COUNT_PRE.test(pre) ? 'count' : /\bbeing\s+$|\bgets?\s+$|\bgot\s+$/i.test(pre) ? 'progressive'   // 'is being fixed', 'gets fixed in the same pass'
            : (/^should/i.test(m[0]) && ESTIMATE.test(s)) ? 'estimate'   // 'should be live around 14:00 CET (estimate)'
              : (/^done$/i.test(m[0]) && NOT_CLAIM_AFTER.test(post)) ? 'done-by' : /\b(?:what|which|how much|how)\b[^.]{0,30}$/i.test(pre) ? 'wh-clause'
                : REL_PRE.test(pre) ? 'relative' : ITEM_PRE.test(pre) ? 'status-item' : (/^works/i.test(m[0]) && WORKS_DESC.test(post)) ? 'descriptive' : '';
        if (part) { skip(s, part); continue; }
        if (/^(?:fixed|ready|done|live|working|in place)$/i.test(m[0].split(/\s+/).pop()) && NOT_STATE.test(post) && !/^\s*in\s+(?:place|the\s+(?:live|app|code))/i.test(post)) { skip(s, 'not-state'); continue; }
        if (LABEL_WORD.test(pre) && /^[A-Z]/.test(m[0]) && pre.trim()) { skip(s, 'label'); continue; }
        if (!(OWN_PRE.test(pre) || OPENER_PRE.test(pre) || CHANGE_SUBJ.test(pre) || /^\s*(?:it|this|that|everything)\b/i.test(post))) { skip(s, 'no-change-subject'); continue; }
        return { word: m[0], sentence: s.trim().slice(0, 160) };
      }
    }
  }
  return null;
}
/** debugging/replay aid: every claim-word sentence that was exempt and why */
function explain(text) { const tr = []; const c = doneClaim(text, tr); return c ? [...tr, { s: c.sentence, why: 'CLAIM' }] : tr; }

// ------------------------------------------------------------------ entry point
function note(claim, lw) {
  return `[SYSTEM: check before saying done (one time this turn). Files were written after the last test or run in this turn (last write: ${lw.what}), and your reply says "${claim.word}". Before it goes out, run one check on what you changed (its test, node --check / py_compile, the script, a curl/GET of the page, or re-read the written file) and report what it showed, or say plainly in the reply that it is not checked yet. If that claim is not about this turn's change, send the reply unchanged.]`;
}

/**
 * Pure decision for one final draft.
 * @param {{sessionKey:string, text:string, turnTools:Array<{name:string,input?:object}>, fired?:Set<string>}} a
 * @returns {null | {rule:string, note:string, claim:object, write:object, shadow:boolean}}
 */
function checkFinal(a = {}) {
  try {
    if (!on(a.sessionKey)) return null;
    const fired = a.fired instanceof Set ? a.fired : null;
    if (fired && fired.has(RULE)) return null;   // one nudge per turn
    const lw = lastWrite(a.turnTools);
    if (lw.at < 0 || lw.checked) return null;
    const claim = doneClaim(a.text);
    if (!claim) return null;
    const sh = a.shadow === true;   // shadow: report what would fire, send no note
    if (fired) fired.add(RULE);
    return { rule: RULE, note: note(claim, lw), claim, write: lw, shadow: sh };
  } catch { return null; }
}

module.exports = { VERSION, RULE, on, checkFinal, doneClaim, explain, lastWrite, writeOf, execWrites, checks, note, _internal: { splitHeredocs, isScratch, RX_CLAIM, UNCHECKED } };
