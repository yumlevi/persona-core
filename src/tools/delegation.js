'use strict';
/**
 * Delegated-task helpers: the brief a worker receives, how its outcome is
 * graded, what the parent is told, and the on-disk task registry.
 * Everything here is pure or touches only the registry file, so it can be
 * tested without a model.
 */

const fs = require('fs');
const path = require('path');

const RESULT_CAP = 12000;
const REPORT_HEADING = 'DONE-WHEN REPORT';
const TERMINAL = new Set(['done', 'error', 'timeout', 'cancelled', 'aborted_restart']);

function cleanList(value, max = 20, itemCap = 400) {
  const list = Array.isArray(value) ? value : (typeof value === 'string' && value.trim() ? [value] : []);
  return list.map(v => String(v || '').trim()).filter(Boolean).slice(0, max).map(v => v.slice(0, itemCap));
}

/** The single message a worker starts from. */
function buildBrief({ task, plan, doneWhen, files, originalMessage }) {
  const parts = [`TASK\n${String(task || '').trim()}`];
  const steps = cleanList(plan);
  const criteria = cleanList(doneWhen);
  const scope = cleanList(files, 50);
  if (steps.length) parts.push(`PLAN\n${steps.map((s, i) => `${i + 1}. ${s}`).join('\n')}`);
  if (criteria.length) parts.push(`DONE WHEN\n${criteria.map((s, i) => `${i + 1}. ${s}`).join('\n')}`);
  if (scope.length) parts.push(`FILES IN SCOPE\n${scope.map(s => `- ${s}`).join('\n')}`);
  const original = String(originalMessage || '').trim();
  if (original && original !== String(task || '').trim() && original.length < 2000) {
    parts.push(`---\nOriginal user request for reference:\n"${original}"`);
  }
  return parts.join('\n\n');
}

/** Prompt lines telling a worker how to close out its done-when list. */
function reportInstructions(doneWhen) {
  const criteria = cleanList(doneWhen);
  if (!criteria.length) return '';
  return [
    `FINAL REPORT: your brief has a DONE WHEN list. End your final answer with a section headed exactly "${REPORT_HEADING}" with one line per item, in order:`,
    '  <number>. PASS — <the evidence: the command you ran and what it showed, or the file you wrote>',
    '  <number>. FAIL — <what is missing and why>',
    'Mark an item PASS only when you checked it yourself. An honest FAIL is useful; a PASS you did not check is not.',
  ].join('\n');
}

/** Read the worker's PASS/FAIL lines back out of its final text. */
function parseWorkerReport(finalText, doneWhen) {
  const criteria = cleanList(doneWhen);
  if (!criteria.length) return [];
  const text = String(finalText || '');
  const at = text.toUpperCase().lastIndexOf(REPORT_HEADING);
  const body = at >= 0 ? text.slice(at + REPORT_HEADING.length) : text.split('\n').slice(-40).join('\n');
  const found = new Map();
  for (const line of body.split('\n')) {
    const m = /^\s*(?:[-*]\s*)?(\d+)\s*[.):]\s*\**\s*(PASS|FAIL)\b\**\s*[—–:-]*\s*(.*)$/i.exec(line);
    if (!m) continue;
    const n = Number(m[1]);
    if (n >= 1 && n <= criteria.length && !found.has(n)) {
      found.set(n, { verdict: m[2].toUpperCase(), evidence: m[3].trim().slice(0, 400) });
    }
  }
  return criteria.map((item, i) => ({
    item,
    verdict: found.get(i + 1)?.verdict || 'NOT REPORTED',
    evidence: found.get(i + 1)?.evidence || '',
  }));
}

/**
 * One word for how a task ended, plus why.
 * succeeded | degraded | failed | timed_out | cancelled | aborted_restart
 */
function gradeOutcome(entry) {
  const status = entry?.status;
  const text = String(entry?.result?.result || '');
  if (status === 'cancelled') return { outcome: 'cancelled', reason: 'Cancelled before it finished.' };
  if (status === 'aborted_restart') return { outcome: 'aborted_restart', reason: 'The server restarted while this task was running. It was not run again; some of its work may already be done.' };
  if (status === 'timeout') return { outcome: 'timed_out', reason: entry.result?.error || 'Ran out of time.' };
  if (status === 'error') return { outcome: 'failed', reason: entry.result?.error || 'unknown error' };
  const criteria = entry?.criteria || [];
  const audit = entry?.traceAudit || null;
  const auditProblems = [];

  if (audit) {
    if (audit.verifyCmd && audit.verifyCmd.ok === false && !audit.verifyCmd.aborted) {
      if (audit.verifyCmd.skipped) {
        auditProblems.push('runtime verify_cmd could not run (CLI client unavailable)');
      } else if (audit.verifyCmd.timedOut) {
        auditProblems.push('runtime verify_cmd timed out');
      } else {
        const code = audit.verifyCmd.exitCode;
        auditProblems.push(`runtime verify_cmd failed${code != null ? ` (exit ${code})` : ''}`);
      }
    }
    if (Array.isArray(audit.outOfScopeFiles) && audit.outOfScopeFiles.length > 0) {
      auditProblems.push(`edited ${audit.outOfScopeFiles.length} out-of-scope file(s): ${audit.outOfScopeFiles.slice(0, 5).join(', ')}`);
    }
    if (audit.strictTrace && audit.wroteFiles && audit.checkedAfterLastWrite === false) {
      auditProblems.push('wrote files without running a post-edit check');
    }
  }

  if (criteria.length) {
    const failed = criteria.filter(c => c.verdict === 'FAIL').length;
    const missing = criteria.filter(c => c.verdict === 'NOT REPORTED').length;
    if (failed || missing || auditProblems.length) {
      const bits = [];
      if (failed) bits.push(`${failed} of ${criteria.length} done-when items failed`);
      if (missing) bits.push(`${missing} not reported`);
      bits.push(...auditProblems);
      return { outcome: 'degraded', reason: bits.join('; ') + '.' };
    }
    return { outcome: 'succeeded', reason: `All ${criteria.length} done-when items passed.` };
  }
  if (auditProblems.length) {
    return { outcome: 'degraded', reason: auditProblems.join('; ') + '.' };
  }
  if (!text.trim()) return { outcome: 'degraded', reason: 'The worker finished without returning any text.' };
  return { outcome: 'succeeded', reason: '' };
}

function outcomeLabel(outcome) {
  return {
    succeeded: 'completed successfully',
    degraded: 'finished with problems',
    failed: 'failed',
    timed_out: 'timed out',
    cancelled: 'cancelled',
    aborted_restart: 'interrupted by a server restart',
  }[outcome] || String(outcome || 'finished');
}

function taskBlock(entry, cap) {
  const elapsed = Math.max(0, Math.round(((entry.completedAt || Date.now()) - (entry.startedAt || Date.now())) / 1000));
  const usage = entry.result?.usage;
  const usageStr = usage ? ` (${usage.input_tokens || 0}/${usage.output_tokens || 0} tokens)` : '';
  const lines = [`Task ID: ${entry.taskId}`];
  if (entry.task) lines.push(`Task: ${String(entry.task).replace(/\s+/g, ' ').slice(0, 300)}`);
  lines.push(`Duration: ${elapsed}s${usageStr}`, `Outcome: ${entry.outcome || 'unknown'}`);
  if (entry.outcomeReason) lines.push(`Reason: ${entry.outcomeReason}`);
  if (entry.criteria?.length) {
    lines.push('Done-when:');
    for (const c of entry.criteria) lines.push(`- ${c.verdict}: ${c.item}${c.evidence ? ` — ${c.evidence}` : ''}`);
  }
  const audit = entry.traceAudit;
  if (audit && (audit.verifyCmd || audit.wroteFiles || (audit.outOfScopeFiles && audit.outOfScopeFiles.length))) {
    lines.push('Trace audit:');
    if (audit.wroteFiles) {
      const touched = Array.isArray(audit.filesTouched) && audit.filesTouched.length ? ` (${audit.filesTouched.slice(0, 10).join(', ')})` : '';
      lines.push(`- Writes: yes${touched}; checked after last write: ${audit.checkedAfterLastWrite ? 'yes' : 'NO'}`);
    }
    if (Array.isArray(audit.outOfScopeFiles) && audit.outOfScopeFiles.length) {
      lines.push(`- Out-of-scope edits: ${audit.outOfScopeFiles.join(', ')}`);
    }
    if (audit.verifyCmd) {
      const vc = audit.verifyCmd;
      const statusStr = vc.ok
        ? 'PASS (exit 0)'
        : vc.aborted
          ? 'ABORTED'
          : vc.skipped
            ? 'SKIPPED (CLI unavailable)'
            : vc.timedOut
              ? 'TIMEOUT'
              : `FAIL (exit ${vc.exitCode ?? 'error'})`;
      lines.push(`- Runtime verify_cmd [${statusStr}]: ${String(vc.command || '').slice(0, 200)}`);
      if (!vc.ok && vc.output) {
        lines.push(`  Output: ${String(vc.output).replace(/\s+/g, ' ').slice(0, 600)}`);
      }
    }
  }
  const text = String(entry.result?.result || '');
  if (text.trim()) {
    lines.push('', entry.status === 'done' ? 'Result:' : 'Partial output before it stopped:');
    lines.push(text.length > cap
      ? `${text.slice(0, cap)}\n[RESULT TRUNCATED: ${cap} of ${text.length} characters shown. task_status("${entry.taskId}") returns all of it.]`
      : text);
  }
  return lines.join('\n');
}

const CLOSING = 'Tell the user this outcome as it is. Do not present a task that finished with problems, failed, timed out or was interrupted as a success. If the task produced files, mention their paths.';

/** What the parent is told when one task ends. */
function buildDeliveryContent(entry, { cap = RESULT_CAP } = {}) {
  const original = String(entry.originalUserMessage || '');
  const parts = [`[BACKGROUND TASK ${outcomeLabel(entry.outcome)}]`];
  if (original) parts.push(`Original request: ${original.slice(0, 500)}`);
  parts.push(taskBlock(entry, cap), '', CLOSING);
  return parts.join('\n');
}

/** What the parent is told when a whole join group has ended. */
function buildJoinedDeliveryContent(entries, { cap = RESULT_CAP, join = '' } = {}) {
  const each = Math.max(1500, Math.floor(cap / Math.max(1, entries.length)));
  const counts = {};
  for (const e of entries) counts[e.outcome] = (counts[e.outcome] || 0) + 1;
  const tally = Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(', ');
  const original = String(entries[0]?.originalUserMessage || '');
  const parts = [
    `[BACKGROUND TASK GROUP "${join}" finished: ${entries.length} tasks — ${tally}]`,
    original ? `Original request: ${original.slice(0, 500)}` : '',
  ].filter(Boolean);
  entries.forEach((e, i) => parts.push(`\n--- Task ${i + 1} of ${entries.length} ---\n${taskBlock(e, each)}`));
  parts.push('', 'These tasks were started together; combine their results into one answer. ' + CLOSING);
  return parts.join('\n');
}

// ── Registry file ─────────────────────────────────────────────────────

const KEEP_FIELDS = [
  'taskId', 'status', 'outcome', 'outcomeReason', 'criteria', 'traceAudit', 'startedAt', 'completedAt',
  'sessionKey', 'channelId', 'channelName', 'platform', 'platformMeta', 'isDm',
  'userId', 'userRole', 'originalUserName', 'channelOwnerUser', 'channelOwnerRole',
  'channelOwnerGraphSlug', 'channelBinding', 'memoryEnvelope',
  'task', 'doneWhen', 'files', 'persona', 'verifyCmd', 'join', 'joinDelivered', 'model', 'delivered',
];

function serializable(entry) {
  const out = {};
  for (const k of KEEP_FIELDS) if (entry[k] !== undefined) out[k] = entry[k];
  out.originalUserMessage = String(entry.originalUserMessage || '').slice(0, 2000);
  if (entry.task) out.task = String(entry.task).slice(0, 2000);
  if (entry.projectContext) {
    try {
      const pc = JSON.stringify(entry.projectContext);
      if (pc.length <= 20000) out.projectContext = entry.projectContext;
    } catch { /* not serialisable: the delivery turn goes without it */ }
  }
  if (entry.result) {
    out.result = {
      ...(entry.result.error ? { error: String(entry.result.error).slice(0, 500) } : {}),
      ...(entry.result.result ? { result: String(entry.result.result).slice(0, 20000) } : {}),
      ...(entry.result.usage ? { usage: entry.result.usage } : {}),
      ...(entry.result.model ? { model: entry.result.model } : {}),
    };
  }
  return out;
}

function saveRegistry(file, tasks, { keepMs = 24 * 3600 * 1000, now = Date.now() } = {}) {
  if (!file) return false;
  const rows = [];
  for (const entry of tasks.values ? tasks.values() : tasks) {
    if (TERMINAL.has(entry.status) && entry.completedAt && now - entry.completedAt > keepMs) continue;
    rows.push(serializable(entry));
  }
  const tmp = `${file}.tmp`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, savedAt: now, tasks: rows }));
  fs.renameSync(tmp, file);
  return true;
}

/**
 * Load the registry after a start. A task still marked running belonged to
 * the previous process and is gone: it becomes aborted_restart and is listed
 * in `interrupted` so the parent can be told. Nothing is run again.
 */
function loadRegistry(file, { now = Date.now() } = {}) {
  const tasks = new Map();
  const interrupted = [];
  if (!file || !fs.existsSync(file)) return { tasks, interrupted };
  let data;
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return { tasks, interrupted }; }
  for (const row of Array.isArray(data?.tasks) ? data.tasks : []) {
    if (!row?.taskId) continue;
    if (row.status === 'running') {
      row.status = 'aborted_restart';
      row.completedAt = now;
      row.result = { ...(row.result || {}), error: 'The server restarted while this task was running.' };
      Object.assign(row, (({ outcome, reason }) => ({ outcome, outcomeReason: reason }))(gradeOutcome(row)));
      if (!row.delivered) interrupted.push(row);
    }
    tasks.set(row.taskId, row);
  }
  return { tasks, interrupted };
}

module.exports = {
  RESULT_CAP, REPORT_HEADING, TERMINAL,
  cleanList, buildBrief, reportInstructions, parseWorkerReport, gradeOutcome, outcomeLabel,
  buildDeliveryContent, buildJoinedDeliveryContent,
  saveRegistry, loadRegistry, serializable,
};
