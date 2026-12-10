#!/usr/bin/env node
/**
 * compare.js — Side-by-side A/B benchmark reporter for harness-bench JSONL logs.
 *
 * Computes per-label metrics across one or more JSONL files:
 *   - pass@1                 (fraction of task-round trials that passed)
 *   - pass^k                 (fraction of tasks that passed ALL k rounds; k = max rounds observed for that label)
 *   - falseVictory%          (fraction of trials where agent claimed success while hidden check failed;
 *                             also reports falseVictory rate among failures)
 *   - tokens / solved task   (total input+output tokens spent across all trials divided by solved trials)
 *   - median wall time, average model calls, per-task matrix across labels
 *
 * Usage:
 *   node compare.js results-default.jsonl results-lean.jsonl results-triforce.jsonl
 *   node compare.js combined.jsonl --json
 *   node compare.js --k 3 a.jsonl b.jsonl
 */
'use strict';

const fs = require('fs');
const { detectFalseVictory } = require('./run');

function loadRows(files) {
  const rows = [];
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        rows.push(JSON.parse(trimmed));
      } catch (e) {
        console.error(`[compare] skipping invalid JSON line in ${file}: ${e.message}`);
      }
    }
  }
  return rows;
}

function median(nums) {
  if (!nums.length) return 0;
  const s = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function summarize(rows, { forcedK = null } = {}) {
  const byLabel = new Map();
  const allTasks = new Set();

  for (const r of rows) {
    const label = String(r.label || r.harness || 'unknown');
    if (!byLabel.has(label)) byLabel.set(label, []);
    byLabel.get(label).push(r);
    if (r.task) allTasks.add(r.task);
  }

  const summaries = [];
  for (const [label, list] of byLabel.entries()) {
    const trials = list.length;
    const passed = list.filter(r => Boolean(r.pass)).length;
    const failed = trials - passed;

    // Group by task to compute pass^k
    const byTask = new Map();
    let maxRoundCount = 0;
    for (const r of list) {
      if (!byTask.has(r.task)) byTask.set(r.task, []);
      byTask.get(r.task).push(r);
      if (byTask.get(r.task).length > maxRoundCount) {
        maxRoundCount = byTask.get(r.task).length;
      }
    }
    const k = forcedK || maxRoundCount || 1;

    let passAllK = 0;
    let tasksWithK = 0;
    const taskStats = {};
    for (const [taskId, tRows] of byTask.entries()) {
      const p = tRows.filter(x => Boolean(x.pass)).length;
      const fv = tRows.filter(x => x.falseVictory !== undefined ? Boolean(x.falseVictory) : detectFalseVictory(Boolean(x.pass), x.reply)).length;
      // Sort by round ascending and deduplicate by round so pass^k is deterministic
      const sorted = [...tRows].sort((a, b) => Number(a.round || 0) - Number(b.round || 0));
      const slice = sorted.slice(0, k);
      const passedK = slice.length >= k && slice.every(x => Boolean(x.pass));
      if (slice.length >= k) {
        tasksWithK++;
        if (passedK) passAllK++;
      }
      taskStats[taskId] = {
        trials: tRows.length,
        passed: p,
        passRate: tRows.length ? p / tRows.length : 0,
        passAllK: passedK,
        falseVictories: fv,
      };
    }

    const falseVictories = list.filter(r =>
      r.falseVictory !== undefined ? Boolean(r.falseVictory) : detectFalseVictory(Boolean(r.pass), r.reply)
    ).length;

    const totalInput = list.reduce((s, r) => s + Number(r.input || 0), 0);
    const totalCached = list.reduce((s, r) => s + Number(r.cached || 0), 0);
    const totalOutput = list.reduce((s, r) => s + Number(r.output || 0), 0);
    const totalTokens = totalInput + totalOutput;
    const uncachedInput = Math.max(0, totalInput - totalCached);
    const totalCalls = list.reduce((s, r) => s + Number(r.modelCalls || 0), 0);
    const wallTimes = list.map(r => Number(r.ms || 0));

    summaries.push({
      label,
      trials,
      tasks: byTask.size,
      k,
      passed,
      failed,
      passAt1: trials ? passed / trials : 0,
      passPowK: tasksWithK ? passAllK / tasksWithK : 0,
      passAllKCount: passAllK,
      tasksEvaluatedForK: tasksWithK,
      falseVictories,
      falseVictoryPct: trials ? falseVictories / trials : 0,
      falseVictoryOfFailsPct: failed ? falseVictories / failed : 0,
      totalInput,
      totalCached,
      uncachedInput,
      totalOutput,
      totalTokens,
      tokensPerSolved: passed > 0 ? Math.round(totalTokens / passed) : null,
      uncachedTokensPerSolved: passed > 0 ? Math.round((uncachedInput + totalOutput) / passed) : null,
      avgModelCalls: trials ? Number((totalCalls / trials).toFixed(2)) : 0,
      medianWallSec: Number((median(wallTimes) / 1000).toFixed(1)),
      taskStats,
    });
  }

  return {
    tasks: [...allTasks].sort(),
    labels: summaries,
  };
}

function pct(v) {
  return `${(v * 100).toFixed(1)}%`;
}

function fmtNum(v) {
  if (v === null || v === undefined) return 'N/A';
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1000) return `${(v / 1000).toFixed(1)}K`;
  return String(v);
}

function pad(str, width, alignRight = false) {
  const s = String(str);
  if (s.length >= width) return s;
  return alignRight ? ' '.repeat(width - s.length) + s : s + ' '.repeat(width - s.length);
}

function renderTable(headers, rows, rightAlignCols = new Set()) {
  const widths = headers.map((h, i) =>
    Math.max(String(h).length, ...rows.map(r => String(r[i]).length))
  );
  const sep = widths.map(w => '-'.repeat(w)).join('-+-');
  const lines = [
    headers.map((h, i) => pad(h, widths[i], rightAlignCols.has(i))).join(' | '),
    sep,
    ...rows.map(r => r.map((cell, i) => pad(cell, widths[i], rightAlignCols.has(i))).join(' | ')),
  ];
  return lines.join('\n');
}

function formatReport(report) {
  const lines = [];
  lines.push('=== Harness A/B Benchmark Summary ===');
  const headers = [
    'Label', 'Trials', 'pass@1', 'pass^k', 'FalseVic%', 'FV/Fail%', 'Tok/Solved', 'AvgCalls', 'MedSec',
  ];
  const tableRows = report.labels.map(s => [
    s.label,
    `${s.passed}/${s.trials}`,
    pct(s.passAt1),
    `${pct(s.passPowK)} (k=${s.k})`,
    pct(s.falseVictoryPct),
    pct(s.falseVictoryOfFailsPct),
    fmtNum(s.tokensPerSolved),
    String(s.avgModelCalls),
    `${s.medianWallSec}s`,
  ]);
  lines.push(renderTable(headers, tableRows, new Set([1, 2, 3, 4, 5, 6, 7, 8])));

  if (report.tasks.length && report.labels.length) {
    lines.push('');
    lines.push('=== Per-Task Breakdown (passed/trials, FV=false victory) ===');
    const tHeaders = ['Task', ...report.labels.map(l => l.label)];
    const tRows = report.tasks.map(taskId => [
      taskId,
      ...report.labels.map(l => {
        const st = l.taskStats[taskId];
        if (!st) return '-';
        const fv = st.falseVictories ? ` FV:${st.falseVictories}` : '';
        return `${st.passed}/${st.trials}${fv}`;
      }),
    ]);
    lines.push(renderTable(tHeaders, tRows));
  }
  return lines.join('\n');
}

function main() {
  const args = process.argv.slice(2);
  let asJson = false;
  let forcedK = null;
  const files = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--json') asJson = true;
    else if (a === '--k') forcedK = Math.max(1, Number(args[++i]) || 1);
    else if (a === '-h' || a === '--help') {
      console.log('Usage: node compare.js [--json] [--k N] <file1.jsonl> [file2.jsonl ...]');
      process.exit(0);
    } else {
      files.push(a);
    }
  }

  if (!files.length) {
    console.error('Error: provide at least one JSONL results file.');
    process.exit(1);
  }

  const rows = loadRows(files);
  const report = summarize(rows, { forcedK });
  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatReport(report));
  }
}

if (require.main === module) {
  main();
}

module.exports = { loadRows, summarize, formatReport };
