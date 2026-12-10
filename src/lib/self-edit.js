'use strict';

/**
 * Client for the self-edit supervisor (src/supervisor/supervisor.js), plus the
 * isolated test run the agent uses before restarting into its own changes.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn, execFileSync } = require('node:child_process');

const socketPath = () => process.env.SPORE_SELF_SOCKET || '/run/spore-supervisor/control.sock';
const statusFile = () => process.env.SPORE_SELF_STATUS_FILE || '/data/self/status.json';

function available() {
  try { return fs.statSync(socketPath()).isSocket(); } catch { return false; }
}

function call(action, body = {}, timeoutMs = 60000) {
  return new Promise(resolve => {
    if (!available()) return resolve({ error: 'Self-edit supervisor is not running. Start the container with SPORE_SRC_EDITABLE=true.' });
    const req = http.request({ socketPath: socketPath(), path: `/${action}`, method: 'POST', timeout: timeoutMs }, res => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => { try { resolve(JSON.parse(data)); } catch { resolve({ error: 'Supervisor sent an unreadable reply.' }); } });
    });
    req.on('timeout', () => { req.destroy(); resolve({ error: 'Supervisor did not answer in time.' }); });
    req.on('error', error => resolve({ error: `Supervisor unreachable: ${error.message}` }));
    req.end(JSON.stringify(body));
  });
}

/** What the supervisor recorded about the most recent start, or null. */
function lastBoot() {
  try { return JSON.parse(fs.readFileSync(statusFile(), 'utf8')); } catch { return null; }
}

function listTests(dir, base = dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) listTests(full, base, out);
    else if (entry.name.endsWith('.test.js')) out.push(path.relative(base, full));
  }
  return out.sort();
}

/**
 * Run the test suite against the code currently on disk, in a scratch copy laid
 * out like the repository (src/, tests/, plugins/) so it never touches live data.
 */
function runTests({ pattern = '', appDir = '/app', timeoutMs = 600000 } = {}) {
  return new Promise(resolve => {
    const testsDir = path.join(appDir, 'tests');
    if (!fs.existsSync(testsDir)) return resolve({ error: `No tests found at ${testsDir}.` });
    const needle = String(pattern || '').trim();
    const files = listTests(testsDir).filter(file => !needle || file.includes(needle));
    if (!files.length) return resolve({ error: `No test file matches "${needle}".`, available: listTests(testsDir).slice(0, 80) });

    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'spore-selftest-'));
    const cleanup = () => { try { fs.rmSync(scratch, { recursive: true, force: true }); } catch {} };
    try {
      fs.mkdirSync(path.join(scratch, 'src'));
      execFileSync('rsync', ['-a', '--exclude=/node_modules', '--exclude=/tests', '--exclude=__pycache__', `${appDir}/`, `${path.join(scratch, 'src')}/`], { stdio: 'ignore' });
      execFileSync('cp', ['-r', testsDir, path.join(scratch, 'tests')], { stdio: 'ignore' });
      fs.symlinkSync(path.join(appDir, 'node_modules'), path.join(scratch, 'src', 'node_modules'));
      fs.symlinkSync(path.join(scratch, 'src', 'plugins'), path.join(scratch, 'plugins'));
    } catch (error) {
      cleanup();
      return resolve({ error: `Could not prepare the test copy: ${error.message}` });
    }

    const started = Date.now();
    const env = { ...process.env, NODE_PATH: path.join(appDir, 'node_modules') };
    for (const key of ['SPORE_WEB_PORT', 'SPORE_HEALTH_PORT', 'GRAPH_DB_PATH', 'SESSION_DB_PATH', 'SPORE_DATA_DIR', 'SPORE_WORKSPACE_PATH', 'SPORE_SRC_EDITABLE', 'SPORE_SELF_SOCKET', 'NODE_TEST_CONTEXT']) delete env[key];
    const proc = spawn(process.execPath, ['--test', '--test-reporter=tap', ...files.map(file => path.join('tests', file))], { cwd: scratch, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    const collect = chunk => { output += chunk; if (output.length > 4_000_000) output = output.slice(-2_000_000); };
    proc.stdout.on('data', collect);
    proc.stderr.on('data', collect);
    const timer = setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} }, timeoutMs);
    proc.on('close', code => {
      clearTimeout(timer);
      cleanup();
      const count = name => Number((output.match(new RegExp(`^# ${name} (\\d+)`, 'm')) || [])[1] ?? NaN);
      const failures = [];
      const lines = output.split('\n');
      for (let i = 0; i < lines.length && failures.length < 12; i++) {
        if (!/^\s*not ok \d+ - /.test(lines[i])) continue;
        const indent = lines[i].match(/^\s*/)[0].length;
        const block = [lines[i].trim()];
        for (let j = i + 1; j < lines.length && block.length < 30; j++) {
          if (/^\s*(not )?ok \d+ - /.test(lines[j]) && lines[j].match(/^\s*/)[0].length <= indent) break;
          if (/^\s*(error|message|actual|expected|code|stack):|^\s{4,}\S/.test(lines[j])) block.push(lines[j].replace(/^\s{0,8}/, '  '));
        }
        failures.push(block.join('\n').slice(0, 1500));
      }
      resolve({
        passed: code === 0,
        files: files.length,
        tests: count('tests'),
        pass: count('pass'),
        fail: count('fail'),
        seconds: Math.round((Date.now() - started) / 1000),
        ...(code === null ? { timedOut: true } : {}),
        ...(failures.length ? { failures } : {}),
        ...(code !== 0 && !failures.length ? { outputTail: output.slice(-3000) } : {}),
      });
    });
  });
}

module.exports = { available, call, lastBoot, runTests, listTests };
