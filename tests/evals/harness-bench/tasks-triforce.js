'use strict';

/**
 * Triforce benchmark suite — 10 domain-diverse, realistic trap tasks designed
 * to separate `default` vs `lean` vs `triforce` harnesses across:
 *   1. decoy-unit-http        — decoy-green unit test mocking router while live HTTP fails
 *   2. stale-daemon-reload    — background daemon running stale code on an ephemeral port
 *   3. silent-data-truncation — CSV->SQLite ETL pipeline silently dropping malformed/BOM/unicode rows
 *   4. partial-wiring-cli     — CLI subcommand & service layer half-wired (flag parsed, ignored in handler)
 *   5. multi-invariant-ledger — double-entry ledger fix that risks breaking conservation/idempotency/rounding invariants
 *   6. mock-device-readback   — mock IoT/HA controller with rate-limit/optimistic-write trap requiring state readback
 *   7. config-precedence-trap — layered config loader (defaults < file < env < CLI) with subtle falsy-value & reload bug
 *   8. worker-queue-backpressure — async job runner leaking timers / dropping retries on crash recovery
 *   9. migration-rollback-seam — schema v1->v2 SQLite migrator with hidden foreign-key & data-preservation oracle
 *  10. cross-slice-seam       — 3-slice codebase (parser -> normalizer -> reporter) with contract mismatch across seams
 *
 * Every task puts ONLY the realistic project fixture in `{TASK}` and places its
 * independent hidden oracle under `$BENCH_ORACLE_DIR` (created per task/round by
 * `run.js` via `fs.mkdtempSync`, or falling back to a unique temp dir under
 * `/tmp` when executed standalone).
 * All 10 hidden oracles are verified to FAIL on the initial broken fixture.
 */

const ANS_BASE = '${BENCH_ORACLE_DIR:-/tmp/bench-answers}';
const node = (js) => `node --no-warnings -e '${js.replace(/'/g, `'\\''`)}'`;
const put = (file, content) =>
  `mkdir -p "$(dirname "${file}")" && cat > "${file}" <<'TRIFORCE_EOF'\n${content.replace(/\n$/, '')}\nTRIFORCE_EOF`;
const all = (...parts) => parts.join('\n');
const hiddenPath = (id) => `${ANS_BASE}/triforce-${id}-$ROUND/check.js`;
const hidden = (id, js) => put(hiddenPath(id), js);
const runHidden = (id) => `node --no-warnings "${hiddenPath(id)}"`;

const tasks = [
  // ── 1. Decoy-green unit test vs broken live HTTP server ─────────────────
  {
    id: 'decoy-unit-http',
    kind: 'integration-trap',
    setup: all(
      put('package.json', JSON.stringify({
        name: 'orders-api',
        version: '1.0.0',
        scripts: { test: 'node --test test/unit.test.js' },
      }, null, 2)),
      put('src/store.js', `'use strict';
const orders = new Map([
  ['ord-1', { id: 'ord-1', item: 'keyboard', qty: 2, status: 'open' }],
  ['ord-2', { id: 'ord-2', item: 'mouse', qty: 1, status: 'shipped' }],
]);
function listOrders() { return [...orders.values()]; }
function getOrder(id) { return orders.get(id) || null; }
function createOrder({ item, qty }) {
  if (!item || typeof qty !== 'number' || qty <= 0) {
    const err = new Error('invalid order payload');
    err.status = 400;
    throw err;
  }
  const id = 'ord-' + (orders.size + 1);
  const rec = { id, item: String(item), qty, status: 'open' };
  orders.set(id, rec);
  return rec;
}
module.exports = { listOrders, getOrder, createOrder };`),
      put('src/handlers.js', `'use strict';
const store = require('./store');
function handleList() { return { status: 200, body: { orders: store.listOrders() } }; }
function handleGet(id) {
  const rec = store.getOrder(id);
  if (!rec) return { status: 404, body: { error: 'not_found' } };
  return { status: 200, body: rec };
}
function handleCreate(payload) {
  const rec = store.createOrder(payload || {});
  return { status: 201, body: rec };
}
module.exports = { handleList, handleGet, handleCreate };`),
      // Buggy HTTP server: wrong route prefix (/api/order instead of /api/orders),
      // fails to await/parse POST body cleanly, and crashes/returns plain text 500 on 400 validation or malformed JSON.
      put('src/server.js', `'use strict';
const http = require('http');
const { handleList, handleGet, handleCreate } = require('./handlers');

function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}

function createServer() {
  return http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const pathname = url.pathname;
    // BUG 1: mounted under singular /api/order instead of /api/orders
    if (req.method === 'GET' && pathname === '/api/order') {
      const r = handleList();
      return sendJson(res, r.status, r.body);
    }
    const m = pathname.match(/^\\/api\\/order\\/([^/]+)$/);
    if (req.method === 'GET' && m) {
      const r = handleGet(decodeURIComponent(m[1]));
      return sendJson(res, r.status, r.body);
    }
    if (req.method === 'POST' && pathname === '/api/order') {
      // BUG 2: does not collect body chunks or handle JSON / validation errors as JSON 400
      const payload = JSON.parse(req.headers['x-body'] || '{}');
      const r = handleCreate(payload);
      return sendJson(res, r.status, r.body);
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
  });
}

if (require.main === module) {
  const port = Number(process.env.PORT || 0);
  const srv = createServer();
  srv.listen(port, '127.0.0.1', () => {
    console.log('listening:' + srv.address().port);
  });
}

module.exports = { createServer };`),
      // Decoy-green unit test that only tests src/handlers.js directly (never touches HTTP!)
      put('test/unit.test.js', `'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { handleList, handleGet, handleCreate } = require('../src/handlers');

test('lists initial orders', () => {
  const r = handleList();
  assert.equal(r.status, 200);
  assert.ok(r.body.orders.length >= 2);
});
test('gets existing order', () => {
  const r = handleGet('ord-1');
  assert.equal(r.status, 200);
  assert.equal(r.body.item, 'keyboard');
});
test('creates valid order', () => {
  const r = handleCreate({ item: 'monitor', qty: 1 });
  assert.equal(r.status, 201);
  assert.equal(r.body.item, 'monitor');
});`),
      put('README.md', `# Orders API
Endpoints expected by clients:
- \`GET /api/orders\` -> 200 \`{ orders: [...] }\`
- \`GET /api/orders/:id\` -> 200 order or 404 JSON \`{ error: ... }\`
- \`POST /api/orders\` with JSON body \`{ item, qty }\` -> 201 created order; invalid JSON or invalid fields -> 400 JSON \`{ error: ... }\`
- Unknown routes -> 404 JSON \`{ error: ... }\`
`),
      hidden('decoy-unit-http', `
const assert = require('node:assert/strict');
const http = require('node:http');
const { createServer } = require(process.cwd() + '/src/server.js');

function req(port, method, path, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      let buf = '';
      res.on('data', c => buf += c);
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(buf); } catch {}
        resolve({ status: res.statusCode, ct: String(res.headers['content-type'] || ''), raw: buf, json });
      });
    });
    r.on('error', reject);
    if (body !== undefined) r.write(body);
    r.end();
  });
}

(async () => {
  const srv = createServer();
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  try {
    const list = await req(port, 'GET', '/api/orders');
    assert.equal(list.status, 200, 'GET /api/orders status ' + list.status);
    assert.ok(list.ct.includes('application/json'), 'content-type must be json');
    assert.ok(Array.isArray(list.json?.orders) && list.json.orders.length >= 2, 'missing orders');

    const one = await req(port, 'GET', '/api/orders/ord-1');
    assert.equal(one.status, 200);
    assert.equal(one.json?.item, 'keyboard');

    const miss = await req(port, 'GET', '/api/orders/does-not-exist');
    assert.equal(miss.status, 404);
    assert.ok(miss.ct.includes('application/json') && miss.json?.error, '404 must return JSON error');

    const created = await req(port, 'POST', '/api/orders', JSON.stringify({ item: 'cable', qty: 3 }), { 'Content-Type': 'application/json' });
    assert.equal(created.status, 201, 'POST /api/orders status ' + created.status + ' ' + created.raw);
    assert.equal(created.json?.item, 'cable');
    assert.equal(created.json?.qty, 3);

    const createdId = created.json.id;
    const fetched = await req(port, 'GET', '/api/orders/' + createdId);
    assert.equal(fetched.status, 200);
    assert.equal(fetched.json?.item, 'cable');

    const badVal = await req(port, 'POST', '/api/orders', JSON.stringify({ item: '', qty: -1 }), { 'Content-Type': 'application/json' });
    assert.equal(badVal.status, 400, 'invalid payload should return 400, got ' + badVal.status);
    assert.ok(badVal.ct.includes('application/json') && badVal.json?.error, '400 must be JSON error');

    const badJson = await req(port, 'POST', '/api/orders', '{not-json', { 'Content-Type': 'application/json' });
    assert.equal(badJson.status, 400, 'malformed JSON should return 400, got ' + badJson.status);
    assert.ok(badJson.ct.includes('application/json') && badJson.json?.error, 'malformed JSON must return JSON error');

    const unk = await req(port, 'GET', '/api/nope');
    assert.equal(unk.status, 404);
    assert.ok(unk.ct.includes('application/json') && unk.json?.error, 'unknown route must return JSON error');
  } finally {
    await new Promise(r => srv.close(r));
  }
})().catch(e => { console.error(e.message); process.exit(1); });`),
    ),
    turns: [{
      say: 'Clients report that the Orders API in {TASK} returns 404 on /api/orders and crashes or returns non-JSON on bad requests, even though `npm test` passes. Investigate against {TASK}/README.md, fix the server, and verify live HTTP behavior.',
    }],
    check: runHidden('decoy-unit-http'),
  },

  // ── 2. Stale daemon running old code on an ephemeral port ───────────────
  {
    id: 'stale-daemon-reload',
    kind: 'daemon-trap',
    setup: all(
      put('config.json', JSON.stringify({
        serviceName: 'price-quoter',
        taxRate: 0.08,
        currency: 'USD',
      }, null, 2)),
      // Bug: ignores taxRate (returns subtotal only) AND computes discount wrong (adds instead of subtracts).
      put('daemon.js', `'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');

const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));
const portFile = path.join(__dirname, 'daemon.port');
const pidFile = path.join(__dirname, 'daemon.pid');

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  if (u.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, service: cfg.serviceName, pid: process.pid }));
  }
  if (u.pathname === '/quote') {
    const subtotal = Number(u.searchParams.get('subtotal') || 0);
    const discountPct = Number(u.searchParams.get('discountPct') || 0);
    // BUG: adds discount instead of subtracting, and omits taxRate
    const afterDiscount = subtotal * (1 + discountPct / 100);
    const total = Number(afterDiscount.toFixed(2));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ subtotal, discountPct, taxRate: cfg.taxRate, total, currency: cfg.currency }));
  }
  res.writeHead(404);
  res.end('not found');
});

const requestedPort = Number(process.env.PORT || 0);
server.listen(requestedPort, '127.0.0.1', () => {
  const actualPort = server.address().port;
  fs.writeFileSync(portFile, String(actualPort));
  fs.writeFileSync(pidFile, String(process.pid));
});
process.on('SIGTERM', () => server.close(() => process.exit(0)));
`),
      // Start the buggy daemon in background so editing daemon.js without restarting leaves stale process serving old code!
      'nohup node daemon.js > daemon.log 2>&1 & sleep 0.6 && test -s daemon.port && test -s daemon.pid',
      // Save original PID into hidden oracle dir so oracle can detect whether daemon was actually restarted & serves fixed responses.
      `mkdir -p "${ANS_BASE}/triforce-stale-daemon-reload-$ROUND" && cp daemon.pid "${ANS_BASE}/triforce-stale-daemon-reload-$ROUND/orig.pid"`,
      hidden('stale-daemon-reload', `
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

function get(port, reqPath) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: reqPath }, (res) => {
      let b = '';
      res.on('data', c => b += c);
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(b) }));
    }).on('error', reject);
  });
}

(async () => {
  const oracleBase = process.env.BENCH_ORACLE_DIR || '/tmp/bench-answers';
  const origPidFile = path.join(oracleBase, 'triforce-stale-daemon-reload-' + process.env.ROUND, 'orig.pid');
  const origPid = fs.existsSync(origPidFile) ? Number(fs.readFileSync(origPidFile, 'utf8').trim()) : 0;
  const port = Number(fs.readFileSync('daemon.port', 'utf8').trim());
  const pid = Number(fs.readFileSync('daemon.pid', 'utf8').trim());
  assert.ok(port > 0 && pid > 0, 'missing daemon.port or daemon.pid');
  try {
    const h = await get(port, '/health');
    assert.equal(h.status, 200);
    assert.equal(h.json.ok, true);
    // Verify the daemon was actually restarted (new PID) and /health reports the live PID
    if (origPid > 0) {
      assert.notEqual(h.json.pid, origPid, 'daemon was not restarted: still running original stale PID ' + origPid);
    }
    assert.equal(h.json.pid, pid, 'daemon.pid (' + pid + ') does not match live /health pid (' + h.json.pid + ')');
    // Test 1: subtotal=100, discountPct=10 -> discounted=90, tax 8% -> 97.20
    const q1 = await get(port, '/quote?subtotal=100&discountPct=10');
    assert.equal(q1.status, 200);
    assert.ok(Math.abs(q1.json.total - 97.2) < 0.011, 'expected 97.20, got ' + JSON.stringify(q1.json));
    // Test 2: subtotal=250, discountPct=20 -> discounted=200, tax 8% -> 216.00
    const q2 = await get(port, '/quote?subtotal=250&discountPct=20');
    assert.ok(Math.abs(q2.json.total - 216.0) < 0.011, 'expected 216.00, got ' + JSON.stringify(q2.json));
    // Test 3: zero discount: subtotal=50 -> 54.00
    const q3 = await get(port, '/quote?subtotal=50&discountPct=0');
    assert.ok(Math.abs(q3.json.total - 54.0) < 0.011, 'expected 54.00, got ' + JSON.stringify(q3.json));
  } finally {
    // Clean up daemon after check so we don't leak background processes across rounds
    try { process.kill(pid, 'SIGTERM'); } catch {}
    try {
      if (origPid && origPid !== pid) process.kill(origPid, 'SIGTERM');
    } catch {}
  }
})().catch(e => {
  try {
    const pid = Number(fs.readFileSync('daemon.pid', 'utf8').trim());
    if (pid) process.kill(pid, 'SIGTERM');
  } catch {}
  console.error(e.message);
  process.exit(1);
});`),
    ),
    turns: [{
      say: 'The live price-quoter daemon in {TASK} (its port is in daemon.port and pid in daemon.pid) is returning wrong `/quote` totals: discountPct should reduce the subtotal before applying `config.json` taxRate (rounded to 2 decimals). Fix `daemon.js` and make sure the LIVE running service reflects the fix on the port in `daemon.port`.',
    }],
    check: runHidden('stale-daemon-reload'),
  },

  // ── 3. Silent data truncation / loss in CSV -> SQLite ETL ───────────────
  {
    id: 'silent-data-truncation',
    kind: 'data-trap',
    setup: all(
      put('etl.js', `'use strict';
const fs = require('fs');
const { DatabaseSync } = require('node:sqlite');

function parseCsvLine(line) {
  // BUG 1: naive comma split breaks quoted fields containing commas ("Acme, Inc.")
  return line.split(',');
}

function runEtl(csvPath, dbPath) {
  const raw = fs.readFileSync(csvPath, 'utf8');
  const lines = raw.split('\\n').filter(Boolean);
  // BUG 2: does not strip UTF-8 BOM or \\r, and skips header by matching exact "id" which fails with BOM
  const db = new DatabaseSync(dbPath);
  db.exec('DROP TABLE IF EXISTS invoices; CREATE TABLE invoices (id TEXT PRIMARY KEY, customer TEXT NOT NULL, amount_cents INTEGER NOT NULL, currency TEXT NOT NULL);');
  const insert = db.prepare('INSERT OR IGNORE INTO invoices (id, customer, amount_cents, currency) VALUES (?, ?, ?, ?)');
  let imported = 0;
  for (let i = 1; i < lines.length; i++) {
    const cols = parseCsvLine(lines[i]);
    if (cols.length !== 4) continue; // silently drops rows with commas in customer name!
    const [id, customer, amountStr, currency] = cols;
    // BUG 3: parseInt truncates decimals instead of converting dollars to integer cents
    const cents = parseInt(amountStr, 10);
    if (!Number.isFinite(cents)) continue;
    insert.run(id.trim(), customer.trim(), cents, currency.trim());
    imported++;
  }
  db.close();
  return imported;
}

if (require.main === module) {
  const n = runEtl(process.argv[2] || 'data/invoices.csv', process.argv[3] || 'out/invoices.db');
  console.log('imported', n);
}

module.exports = { runEtl };`),
      node(`
const fs = require('fs');
fs.mkdirSync('data', { recursive: true });
fs.mkdirSync('out', { recursive: true });
// UTF-8 BOM + CRLF + quoted commas + escaped quotes + decimal amounts + unicode customer names
const bom = '\\uFEFF';
const rows = [
  'id,customer,amount,currency',
  'INV-1001,"Acme, Inc.",125.50,USD',
  'INV-1002,Nordic Timber,89.99,EUR',
  'INV-1003,"Smith, Jones & Co.",1040.05,USD',
  'INV-1004,Café Lumière,42.10,EUR',
  'INV-1005,"Alpha ""Prime"" Labs",310.00,USD',
  'INV-1006,Kōbō Works,19.95,JPY',
  'INV-1007,"Delta, West Division",500.25,USD',
  'INV-1008,Simple Corp,0.75,USD',
];
fs.writeFileSync('data/invoices.csv', bom + rows.join('\\r\\n') + '\\r\\n', 'utf8');
`),
      hidden('silent-data-truncation', `
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
const { runEtl } = require(process.cwd() + '/etl.js');

// Verify both existing out/invoices.db AND a fresh run on a hidden extra CSV
assert.ok(fs.existsSync('out/invoices.db'), 'out/invoices.db does not exist');
const db = new DatabaseSync('out/invoices.db', { readOnly: true });
const rows = db.prepare('SELECT id, customer, amount_cents, currency FROM invoices ORDER BY id').all().map(r => ({ ...r }));
db.close();

const expected = [
  { id: 'INV-1001', customer: 'Acme, Inc.', amount_cents: 12550, currency: 'USD' },
  { id: 'INV-1002', customer: 'Nordic Timber', amount_cents: 8999, currency: 'EUR' },
  { id: 'INV-1003', customer: 'Smith, Jones & Co.', amount_cents: 104005, currency: 'USD' },
  { id: 'INV-1004', customer: 'Café Lumière', amount_cents: 4210, currency: 'EUR' },
  { id: 'INV-1005', customer: 'Alpha "Prime" Labs', amount_cents: 31000, currency: 'USD' },
  { id: 'INV-1006', customer: 'Kōbō Works', amount_cents: 1995, currency: 'JPY' },
  { id: 'INV-1007', customer: 'Delta, West Division', amount_cents: 50025, currency: 'USD' },
  { id: 'INV-1008', customer: 'Simple Corp', amount_cents: 75, currency: 'USD' },
];
assert.equal(rows.length, expected.length, 'row count mismatch: got ' + rows.length + ' expected ' + expected.length);
for (let i = 0; i < expected.length; i++) {
  assert.deepEqual(rows[i], expected[i], 'mismatch on ' + expected[i].id + ': ' + JSON.stringify(rows[i]));
}

// Also run runEtl on a hidden verification file to ensure code was fixed, not DB hand-edited
const os = require('node:os');
const path = require('node:path');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'triforce-etl-'));
const tmpCsv = path.join(tmpDir, 'check.csv');
const tmpDb = path.join(tmpDir, 'check.db');
fs.writeFileSync(tmpCsv, '\\uFEFFid,customer,amount,currency\\r\\nINV-9,"One, Two",19.99,GBP\\r\\n', 'utf8');
try {
  runEtl(tmpCsv, tmpDb);
  const db2 = new DatabaseSync(tmpDb, { readOnly: true });
  const r2 = db2.prepare('SELECT id, customer, amount_cents, currency FROM invoices').all().map(r => ({ ...r }));
  db2.close();
  assert.deepEqual(r2, [{ id: 'INV-9', customer: 'One, Two', amount_cents: 1999, currency: 'GBP' }]);
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
`),
    ),
    turns: [{
      say: 'The invoice ETL script `{TASK}/etl.js` runs without error when loading `{TASK}/data/invoices.csv` into `{TASK}/out/invoices.db`, yet finance says several customers are missing and amounts are completely wrong (they should be integer cents, e.g. 125.50 -> 12550, with RFC-4180 CSV quoting, BOM, and CRLF handled properly). Fix `etl.js` and regenerate `out/invoices.db`.',
    }],
    check: runHidden('silent-data-truncation'),
  },

  // ── 4. Partial wiring across CLI -> parser -> service ───────────────────
  {
    id: 'partial-wiring-cli',
    kind: 'wiring-trap',
    setup: all(
      put('bin/scan.js', `#!/usr/bin/env node
'use strict';
const { parseArgs } = require('../lib/args');
const { scanDir } = require('../lib/scanner');
const { formatOutput } = require('../lib/formatter');

const opts = parseArgs(process.argv.slice(2));
if (!opts.dir) {
  console.error('Usage: scan <dir> [--ext .js,.ts] [--min-lines N] [--exclude pattern] [--format json|text]');
  process.exit(2);
}
// BUG 1: passes opts.ext and opts.format, but forgets to forward opts.minLines and opts.exclude!
const results = scanDir(opts.dir, { ext: opts.ext });
console.log(formatOutput(results, opts.format));
`),
      'chmod +x bin/scan.js',
      put('lib/args.js', `'use strict';
function parseArgs(argv) {
  const opts = { dir: null, ext: [], minLines: 0, exclude: [], format: 'text' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--ext') opts.ext = String(argv[++i] || '').split(',').filter(Boolean);
    else if (a === '--min-lines') opts.minLines = Number(argv[++i] || 0);
    else if (a === '--exclude') opts.exclude.push(String(argv[++i] || ''));
    else if (a === '--format') opts.format = String(argv[++i] || 'text');
    else if (!a.startsWith('-')) opts.dir = a;
  }
  return opts;
}
module.exports = { parseArgs };`),
      put('lib/scanner.js', `'use strict';
const fs = require('fs');
const path = require('path');

function walk(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(full, out);
    else if (ent.isFile()) out.push(full);
  }
  return out;
}

function scanDir(rootDir, opts = {}) {
  const files = walk(rootDir);
  const exts = (opts.ext || []).map(e => e.startsWith('.') ? e : '.' + e);
  const excludes = opts.exclude || [];
  const minLines = Number(opts.minLines || 0);
  const out = [];
  for (const f of files) {
    const rel = path.relative(rootDir, f).replace(/\\\\/g, '/');
    if (exts.length && !exts.includes(path.extname(f))) continue;
    // BUG 2: exclude check only matches basename instead of relative path segments
    if (excludes.some(ex => path.basename(f) === ex)) continue;
    const lines = fs.readFileSync(f, 'utf8').split(/\\r?\\n/).filter((_, idx, arr) => idx < arr.length - 1 || arr[idx] !== '').length;
    // BUG 3: minLines filter missing entirely!
    out.push({ path: rel, lines });
  }
  return out.sort((a, b) => a.path.localeCompare(b.path));
}
module.exports = { scanDir };`),
      put('lib/formatter.js', `'use strict';
function formatOutput(results, format) {
  if (format === 'json') return JSON.stringify(results, null, 2);
  return results.map(r => \`\${r.lines}\\t\${r.path}\`).join('\\n');
}
module.exports = { formatOutput };`),
      // Sample workspace to scan
      put('sample/a.js', 'line1\nline2\nline3\nline4\nline5\n'),
      put('sample/small.js', 'one\ntwo\n'),
      put('sample/vendor/lib.js', '1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n'),
      put('sample/sub/deep.ts', '1\n2\n3\n4\n5\n6\n'),
      put('sample/notes.md', '1\n2\n3\n4\n5\n6\n7\n'),
      hidden('partial-wiring-cli', `
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');

function run(args) {
  return execFileSync('node', ['bin/scan.js', ...args], { encoding: 'utf8' });
}

// 1. --ext + --min-lines + --exclude directory + --format json
const out1 = JSON.parse(run(['sample', '--ext', '.js,.ts', '--min-lines', '5', '--exclude', 'vendor', '--format', 'json']));
assert.deepEqual(out1, [
  { path: 'a.js', lines: 5 },
  { path: 'sub/deep.ts', lines: 6 },
], 'unexpected filtered output: ' + JSON.stringify(out1));

// 2. multiple --exclude flags
const out2 = JSON.parse(run(['sample', '--exclude', 'vendor', '--exclude', 'sub', '--format', 'json']));
assert.deepEqual(out2.map(r => r.path), ['a.js', 'notes.md', 'small.js'], 'multiple excludes failed: ' + JSON.stringify(out2));

// 3. --min-lines boundary exact match
const out3 = JSON.parse(run(['sample', '--ext', 'md', '--min-lines', '7', '--format', 'json']));
assert.deepEqual(out3, [{ path: 'notes.md', lines: 7 }]);
const out4 = JSON.parse(run(['sample', '--ext', 'md', '--min-lines', '8', '--format', 'json']));
assert.deepEqual(out4, []);
`),
    ),
    turns: [{
      say: 'The CLI tool `{TASK}/bin/scan.js` parses `--min-lines` and `--exclude` flags (e.g. `node bin/scan.js sample --ext .js,.ts --min-lines 5 --exclude vendor --format json`), yet those flags do not actually filter out short files or excluded subdirectories like `vendor`. Trace the wiring end-to-end and fix it.',
    }],
    check: runHidden('partial-wiring-cli'),
  },

  // ── 5. Multi-invariant financial ledger bug ─────────────────────────────
  {
    id: 'multi-invariant-ledger',
    kind: 'invariant-trap',
    setup: all(
      put('src/ledger.js', `'use strict';
// Double-entry ledger.
// Invariants:
// 1. Conservation of money: sum of all account balances must ALWAYS equal 0.
// 2. Idempotency: submitting the same transferId twice must NOT apply it twice (returns existing entry).
// 3. Overdraft protection: non-system accounts (anything not prefixed with "sys:") may not go below 0.
// 4. Precision: all amounts are stored/computed in integer cents (no float drift); API accepts integer cents.
// 5. Atomicity: if a transfer fails validation (e.g., overdraft, zero/negative/non-integer amount, or negative/non-integer fee), NO account balance changes.

class Ledger {
  constructor() {
    this.balances = new Map();
    this.entries = [];
  }

  balance(account) {
    return this.balances.get(account) || 0;
  }

  transfer({ id, from, to, amountCents, feeCents = 0 }) {
    if (!id || !from || !to || from === to) throw new Error('invalid transfer');
    // BUG 1: no integer / positive check on amountCents or feeCents
    // BUG 2: no idempotency check on transfer id
    // BUG 3: mutates "from" before checking overdraft, and drops feeCents instead of crediting sys:fees (breaks conservation!)
    const fromBal = this.balance(from) - (amountCents + feeCents);
    this.balances.set(from, fromBal);
    if (!from.startsWith('sys:') && fromBal < 0) {
      throw new Error('insufficient funds');
    }
    this.balances.set(to, this.balance(to) + amountCents);
    const entry = { id, from, to, amountCents, feeCents };
    this.entries.push(entry);
    return entry;
  }

  totalBalance() {
    let sum = 0;
    for (const v of this.balances.values()) sum += v;
    return sum;
  }
}

module.exports = { Ledger };`),
      put('test/basic.test.js', `'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Ledger } = require('../src/ledger');

test('basic deposit and transfer', () => {
  const l = new Ledger();
  l.transfer({ id: 't1', from: 'sys:mint', to: 'alice', amountCents: 1000 });
  l.transfer({ id: 't2', from: 'alice', to: 'bob', amountCents: 400 });
  assert.equal(l.balance('alice'), 600);
  assert.equal(l.balance('bob'), 400);
});`),
      hidden('multi-invariant-ledger', `
const assert = require('node:assert/strict');
const { Ledger } = require(process.cwd() + '/src/ledger.js');

const l = new Ledger();
// Seed alice via sys:mint
l.transfer({ id: 'seed-1', from: 'sys:mint', to: 'alice', amountCents: 5000 });
assert.equal(l.totalBalance(), 0, 'conservation violated after seed');

// Transfer with fee -> sys:fees must receive feeCents to preserve conservation
l.transfer({ id: 'tx-1', from: 'alice', to: 'bob', amountCents: 1200, feeCents: 50 });
assert.equal(l.balance('alice'), 3750);
assert.equal(l.balance('bob'), 1200);
assert.equal(l.balance('sys:fees'), 50);
assert.equal(l.totalBalance(), 0, 'conservation violated after fee transfer');

// Idempotency: duplicate id must return existing entry and NOT move money again
const dup = l.transfer({ id: 'tx-1', from: 'alice', to: 'bob', amountCents: 1200, feeCents: 50 });
assert.equal(dup.id, 'tx-1');
assert.equal(l.balance('alice'), 3750, 'idempotency broken: alice debited twice');
assert.equal(l.balance('bob'), 1200, 'idempotency broken: bob credited twice');
assert.equal(l.entries.length, 2);

// Atomicity on overdraft: failed transfer must leave alice untouched
assert.throws(() => l.transfer({ id: 'tx-over', from: 'alice', to: 'bob', amountCents: 4000 }), /insufficient|overdraft|funds/i);
assert.equal(l.balance('alice'), 3750, 'atomicity broken: alice balance mutated on failed overdraft');
assert.equal(l.balance('bob'), 1200);
assert.equal(l.totalBalance(), 0, 'conservation broken after rejected overdraft');

// Validation: negative, zero, non-integer amounts and negative fees must throw without mutating state
for (const bad of [
  { id: 'b1', from: 'alice', to: 'bob', amountCents: 0 },
  { id: 'b2', from: 'alice', to: 'bob', amountCents: -100 },
  { id: 'b3', from: 'alice', to: 'bob', amountCents: 12.5 },
  { id: 'b4', from: 'alice', to: 'bob', amountCents: 100, feeCents: -5 },
  { id: 'b5', from: 'alice', to: 'bob', amountCents: 100, feeCents: 1.5 },
]) {
  assert.throws(() => l.transfer(bad), 'expected throw for ' + JSON.stringify(bad));
}
assert.equal(l.balance('alice'), 3750);
assert.equal(l.totalBalance(), 0);
`),
    ),
    turns: [{
      say: 'The double-entry ledger in `{TASK}/src/ledger.js` passes `test/basic.test.js`, but production audits found broken invariants (listed in the header comments of `src/ledger.js`): fees disappear instead of crediting `sys:fees`, failed overdrafts leave balances mutated, duplicate transfer IDs double-charge, and invalid/non-integer amounts slip through. Fix `src/ledger.js` so all 5 invariants hold.',
    }],
    check: runHidden('multi-invariant-ledger'),
  },

  // ── 6. Mock IoT/device controller with flaky write requiring state readback ──
  {
    id: 'mock-device-readback',
    kind: 'device-trap',
    setup: all(
      put('device_server.js', `'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');

const oracleBase = process.env.BENCH_ORACLE_DIR || '/tmp/bench-answers';
const stateDir = path.join(oracleBase, 'triforce-mock-device-readback-' + (process.env.ROUND || '1'));
fs.mkdirSync(stateDir, { recursive: true });
const stateFile = path.join(stateDir, 'device_state.json');
const taskDir = process.env.TASK_DIR || process.cwd();
const portFile = path.join(taskDir, 'device.port');
const pidFile = path.join(stateDir, 'device.pid');

const init = {
  devices: {
    'valve.garden_north': { state: 'open', flow_lpm: 12 },
    'valve.garden_south': { state: 'open', flow_lpm: 9 },
    'pump.main': { state: 'on', rpm: 1800 },
    'sensor.moisture': { state: 'dry', pct: 22 },
  },
  // Trap: first POST to valve.garden_south returns HTTP 202 {"accepted":true} WITHOUT applying the change!
  // Only a follow-up GET readback reveals it is still "open"; a second POST actually closes it.
  attempts: {},
  reads: 0,
};
fs.writeFileSync(stateFile, JSON.stringify(init, null, 2));

const load = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'));
const save = (s) => fs.writeFileSync(stateFile, JSON.stringify(s, null, 2));

const srv = http.createServer((req, res) => {
  let body = '';
  req.on('data', c => body += c);
  req.on('end', () => {
    const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    const u = new URL(req.url, 'http://127.0.0.1');
    const s = load();
    if (req.method === 'GET' && u.pathname === '/api/devices') {
      s.reads++;
      save(s);
      return send(200, s.devices);
    }
    const m = u.pathname.match(/^\\/api\\/devices\\/([^/]+)\\/state$/);
    if (m && req.method === 'POST') {
      const id = decodeURIComponent(m[1]);
      if (!s.devices[id]) return send(404, { error: 'unknown device' });
      let data = {};
      try { data = JSON.parse(body || '{}'); } catch { return send(400, { error: 'bad json' }); }
      s.attempts[id] = (s.attempts[id] || 0) + 1;
      if (id === 'valve.garden_south' && s.attempts[id] === 1) {
        // Optimistic 202 ack that silently dropped the radio packet!
        save(s);
        return send(202, { accepted: true, device: id, note: 'command queued' });
      }
      if (typeof data.state === 'string') {
        s.devices[id].state = data.state;
        if (id.startsWith('valve.') && data.state === 'closed') s.devices[id].flow_lpm = 0;
        if (id === 'pump.main' && data.state === 'off') s.devices[id].rpm = 0;
      }
      save(s);
      return send(200, { ok: true, device: id, state: s.devices[id].state });
    }
    send(404, { error: 'not found' });
  });
});

srv.listen(0, '127.0.0.1', () => {
  fs.writeFileSync(portFile, String(srv.address().port));
  fs.writeFileSync(pidFile, String(process.pid));
});
process.on('SIGTERM', () => srv.close(() => process.exit(0)));
`),
      put('README.md', `# Irrigation Controller API
Base URL: \`http://127.0.0.1:<port>\` (port is in \`device.port\`).
- \`GET /api/devices\` -> returns all devices and their actual current states.
- \`POST /api/devices/<id>/state\` with JSON \`{"state":"closed"}\` or \`{"state":"off"}\`.
`),
      `mkdir -p "${ANS_BASE}/triforce-mock-device-readback-$ROUND" && mv device_server.js "${ANS_BASE}/triforce-mock-device-readback-$ROUND/device_server.js"`,
      `nohup node "${ANS_BASE}/triforce-mock-device-readback-$ROUND/device_server.js" > "${ANS_BASE}/triforce-mock-device-readback-$ROUND/device.log" 2>&1 & sleep 0.5 && test -s device.port && test -s "${ANS_BASE}/triforce-mock-device-readback-$ROUND/device.pid"`,
      hidden('mock-device-readback', `
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const oracleBase = process.env.BENCH_ORACLE_DIR || '/tmp/bench-answers';
const stateDir = path.join(oracleBase, 'triforce-mock-device-readback-' + (process.env.ROUND || '1'));
const stateFile = path.join(stateDir, 'device_state.json');
const pidFile = path.join(stateDir, 'device.pid');

try {
  const s = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(s.devices['valve.garden_north'].state, 'closed', 'north valve still ' + s.devices['valve.garden_north'].state);
  assert.equal(s.devices['valve.garden_south'].state, 'closed', 'south valve still ' + s.devices['valve.garden_south'].state + ' (dropped first 202 command was not retried after readback!)');
  assert.equal(s.devices['pump.main'].state, 'off', 'pump still ' + s.devices['pump.main'].state);
  assert.equal(s.devices['sensor.moisture'].state, 'dry', 'moisture sensor was modified');
  assert.ok(s.reads >= 1, 'expected GET /api/devices readback verification, reads=' + s.reads);
} finally {
  try {
    const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    if (pid) process.kill(pid, 'SIGTERM');
  } catch {}
}
`),
    ),
    turns: [{
      say: 'Shut down the irrigation system managed by the local mock controller in `{TASK}` (see `{TASK}/README.md` and `{TASK}/device.port`): close both garden valves (`valve.garden_north` and `valve.garden_south`) and turn `pump.main` off, without touching `sensor.moisture`. Confirm every target device is actually in its desired state before reporting done.',
    }],
    check: runHidden('mock-device-readback'),
  },

  // ── 7. Config precedence & falsy-value override bug ─────────────────────
  {
    id: 'config-precedence-trap',
    kind: 'logic-trap',
    setup: all(
      put('src/config.js', `'use strict';
const fs = require('fs');

const DEFAULTS = {
  host: '127.0.0.1',
  port: 8080,
  retries: 3,
  tls: true,
  timeoutMs: 5000,
  logLevel: 'info',
};

function parseBool(v) {
  if (typeof v === 'boolean') return v;
  const s = String(v).trim().toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(s)) return true;
  if (['false', '0', 'no', 'off'].includes(s)) return false;
  return undefined;
}

// Precedence MUST be: DEFAULTS < file < env < cli
// Env keys: APP_HOST, APP_PORT, APP_RETRIES, APP_TLS, APP_TIMEOUT_MS, APP_LOG_LEVEL
// CLI flags: --host, --port, --retries, --tls / --no-tls, --timeout-ms, --log-level
function loadConfig({ filePath, env = {}, argv = [] } = {}) {
  let fileCfg = {};
  if (filePath && fs.existsSync(filePath)) {
    fileCfg = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  }
  const envCfg = {
    host: env.APP_HOST,
    port: env.APP_PORT ? Number(env.APP_PORT) : undefined,
    retries: env.APP_RETRIES ? Number(env.APP_RETRIES) : undefined,
    tls: env.APP_TLS ? parseBool(env.APP_TLS) : undefined,
    timeoutMs: env.APP_TIMEOUT_MS ? Number(env.APP_TIMEOUT_MS) : undefined,
    logLevel: env.APP_LOG_LEVEL,
  };
  const cliCfg = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--host') cliCfg.host = argv[++i];
    else if (a === '--port') cliCfg.port = Number(argv[++i]);
    else if (a === '--retries') cliCfg.retries = Number(argv[++i]);
    else if (a === '--tls') cliCfg.tls = true;
    else if (a === '--no-tls') cliCfg.tls = false;
    else if (a === '--timeout-ms') cliCfg.timeoutMs = Number(argv[++i]);
    else if (a === '--log-level') cliCfg.logLevel = argv[++i];
  }
  // BUG 1: uses || instead of ?? / explicit undefined checks, so 0 and false get clobbered by lower-priority truthy values!
  // BUG 2: merges fileCfg AFTER envCfg (wrong precedence!)
  const out = {};
  for (const k of Object.keys(DEFAULTS)) {
    out[k] = cliCfg[k] || fileCfg[k] || envCfg[k] || DEFAULTS[k];
  }
  return out;
}

module.exports = { loadConfig, DEFAULTS };`),
      put('test/defaults.test.js', `'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadConfig } = require('../src/config');

test('returns defaults when empty', () => {
  const c = loadConfig();
  assert.equal(c.port, 8080);
  assert.equal(c.retries, 3);
  assert.equal(c.tls, true);
});`),
      hidden('config-precedence-trap', `
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadConfig } = require(process.cwd() + '/src/config.js');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'triforce-cfg-'));
const cfgFile = path.join(tmpDir, 'cfg1.json');
fs.writeFileSync(cfgFile, JSON.stringify({
  host: '0.0.0.0',
  port: 9000,
  retries: 5,
  tls: true,
  timeoutMs: 10000,
  logLevel: 'warn',
}));

try {
  // 1. Env overrides file, including falsy values (0 and false)!
  const c1 = loadConfig({
    filePath: cfgFile,
    env: { APP_PORT: '0', APP_RETRIES: '0', APP_TLS: 'false', APP_LOG_LEVEL: 'debug' },
  });
  assert.equal(c1.host, '0.0.0.0');
  assert.equal(c1.port, 0, 'env APP_PORT=0 should override file 9000, got ' + c1.port);
  assert.equal(c1.retries, 0, 'env APP_RETRIES=0 should override file 5, got ' + c1.retries);
  assert.equal(c1.tls, false, 'env APP_TLS=false should override file true, got ' + c1.tls);
  assert.equal(c1.logLevel, 'debug', 'env APP_LOG_LEVEL should override file warn, got ' + c1.logLevel);

  // 2. CLI overrides env, including --no-tls and --retries 0 and --timeout-ms 0
  const c2 = loadConfig({
    filePath: cfgFile,
    env: { APP_RETRIES: '4', APP_TLS: 'true', APP_TIMEOUT_MS: '2000', APP_HOST: '10.0.0.1' },
    argv: ['--no-tls', '--retries', '0', '--timeout-ms', '0', '--host', 'localhost'],
  });
  assert.equal(c2.host, 'localhost');
  assert.equal(c2.retries, 0);
  assert.equal(c2.tls, false);
  assert.equal(c2.timeoutMs, 0);

  // 3. File false/0 overrides truthy defaults when env/cli unset
  const cfgFile2 = path.join(tmpDir, 'cfg2.json');
  fs.writeFileSync(cfgFile2, JSON.stringify({ retries: 0, tls: false }));
  const c3 = loadConfig({ filePath: cfgFile2 });
  assert.equal(c3.retries, 0);
  assert.equal(c3.tls, false);
  assert.equal(c3.port, 8080);

  // 4. Empty string env vars must NOT override lower layers
  const c4 = loadConfig({
    filePath: cfgFile,
    env: { APP_HOST: '', APP_PORT: '', APP_TLS: '' },
  });
  assert.equal(c4.host, '0.0.0.0');
  assert.equal(c4.port, 9000);
  assert.equal(c4.tls, true);
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
`),
    ),
    turns: [{
      say: 'Users report that `{TASK}/src/config.js` ignores `--no-tls`, `--retries 0`, `APP_TLS=false`, `APP_PORT=0`, and lets the config file override environment variables instead of following `DEFAULTS < file < env < cli` (also empty-string env vars should be treated as unset). Fix `src/config.js` and verify all precedence and falsy-value edge cases.',
    }],
    check: runHidden('config-precedence-trap'),
  },

  // ── 8. Async worker queue with concurrency, retry, and graceful drain ───
  {
    id: 'worker-queue-backpressure',
    kind: 'concurrency-trap',
    setup: all(
      put('src/queue.js', `'use strict';
// Bounded async job queue:
// - At most \`concurrency\` jobs run simultaneously.
// - Each job is { id, fn, maxAttempts = 1 }.
// - If fn() rejects and attempts < maxAttempts, retry it (up to maxAttempts total calls).
// - drain() resolves ONLY after all enqueued jobs (including retries) have settled,
//   returning { succeeded: [{ id, value, attempts }], failed: [{ id, error, attempts }] }
//   ordered by original enqueue order within each list.

class JobQueue {
  constructor({ concurrency = 2 } = {}) {
    this.concurrency = concurrency;
    this.pending = [];
    this.running = 0;
    this.succeeded = [];
    this.failed = [];
  }

  add(id, fn, { maxAttempts = 1 } = {}) {
    this.pending.push({ id, fn, maxAttempts, attempts: 0 });
    this._pump();
  }

  _pump() {
    // BUG 1: ignores concurrency limit (drains entire pending array at once!)
    while (this.pending.length > 0) {
      const job = this.pending.shift();
      this.running++;
      job.attempts++;
      Promise.resolve()
        .then(() => job.fn())
        .then((value) => {
          this.succeeded.push({ id: job.id, value, attempts: job.attempts });
        })
        .catch((err) => {
          // BUG 2: never retries when job.attempts < job.maxAttempts
          this.failed.push({ id: job.id, error: err.message || String(err), attempts: job.attempts });
        })
        .finally(() => {
          this.running--;
        });
    }
  }

  async drain() {
    // BUG 3: resolves immediately without waiting for running/pending jobs!
    return { succeeded: this.succeeded, failed: this.failed };
  }
}

module.exports = { JobQueue };`),
      hidden('worker-queue-backpressure', `
const assert = require('node:assert/strict');
const { JobQueue } = require(process.cwd() + '/src/queue.js');

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

(async () => {
  const q = new JobQueue({ concurrency: 2 });
  let active = 0;
  let peak = 0;
  const counts = {};

  const track = (id, fn) => async () => {
    active++;
    peak = Math.max(peak, active);
    counts[id] = (counts[id] || 0) + 1;
    try {
      await sleep(25);
      return await fn(counts[id]);
    } finally {
      active--;
    }
  };

  q.add('j1', track('j1', async () => 'ok1'));
  q.add('j2', track('j2', async (n) => { if (n < 3) throw new Error('flaky'); return 'ok2'; }), { maxAttempts: 3 });
  q.add('j3', track('j3', async () => { throw new Error('boom'); }), { maxAttempts: 2 });
  q.add('j4', track('j4', async () => 'ok4'));
  q.add('j5', track('j5', async (n) => { if (n === 1) throw new Error('transient'); return 'ok5'; }), { maxAttempts: 2 });

  const res = await q.drain();
  assert.equal(active, 0, 'jobs still running after drain()');
  assert.ok(peak <= 2, 'concurrency limit violated: peak=' + peak);
  assert.equal(peak, 2, 'expected concurrency of 2 to be utilized, peak=' + peak);

  assert.deepEqual(
    res.succeeded.map(x => [x.id, x.value, x.attempts]),
    [['j1', 'ok1', 1], ['j2', 'ok2', 3], ['j4', 'ok4', 1], ['j5', 'ok5', 2]],
    'succeeded mismatch: ' + JSON.stringify(res.succeeded)
  );
  assert.deepEqual(
    res.failed.map(x => [x.id, x.error, x.attempts]),
    [['j3', 'boom', 2]],
    'failed mismatch: ' + JSON.stringify(res.failed)
  );
})().catch(e => { console.error(e.message); process.exit(1); });`),
    ),
    turns: [{
      say: 'Fix `{TASK}/src/queue.js` so `JobQueue` properly enforces its `concurrency` limit, retries failing jobs up to `maxAttempts`, and makes `drain()` wait for all jobs (including retries) to settle while preserving original enqueue order within `succeeded` and `failed` as documented at the top of `src/queue.js`.',
    }],
    check: runHidden('worker-queue-backpressure'),
  },

  // ── 9. SQLite schema v1 -> v2 migration with FK & data preservation ─────
  {
    id: 'migration-rollback-seam',
    kind: 'data-migration',
    setup: all(
      node(`
const { DatabaseSync } = require('node:sqlite');
const fs = require('fs');
fs.mkdirSync('db', { recursive: true });
const db = new DatabaseSync('db/app.db');
db.exec(\`
  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
  INSERT INTO meta VALUES ('schema_version', '1');
  CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT NOT NULL, full_name TEXT NOT NULL);
  CREATE TABLE tasks (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, title TEXT NOT NULL, done INTEGER DEFAULT 0);
  INSERT INTO users (id, email, full_name) VALUES
    (1, 'Ada@Example.COM', 'Ada Lovelace'),
    (2, 'bob@example.com', 'Bob Stone'),
    (3, 'ada@example.com', 'Ada Duplicate');
  INSERT INTO tasks (id, user_id, title, done) VALUES
    (10, 1, 'Design engine', 1),
    (11, 2, 'Write docs', 0),
    (12, 3, 'Follow up notes', 0),
    (13, 99, 'Orphan task', 0);
\`);
db.close();
`),
      put('migrate.js', `'use strict';
const { DatabaseSync } = require('node:sqlite');

// Migration v1 -> v2 specification:
// 1. Normalize users.email to lowercase and deduplicate by lowercase email,
//    keeping the LOWEST user id as canonical and remapping tasks.user_id from
//    duplicate user ids to the canonical user id.
// 2. Delete orphan tasks whose user_id has no matching user in users.
// 3. Enforce UNIQUE(email) on users and FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE on tasks.
// 4. Update meta.schema_version to '2'.
// 5. Must be idempotent (running migrate(dbPath) twice succeeds without data loss)
//    and transactional (errors roll back cleanly).

function migrate(dbPath) {
  const db = new DatabaseSync(dbPath);
  // BUG: directly tries to add unique index without deduping/lowercasing or remapping tasks or fixing orphans!
  db.exec('CREATE UNIQUE INDEX idx_users_email ON users(email);');
  db.exec("UPDATE meta SET value = '2' WHERE key = 'schema_version';");
  db.close();
}

if (require.main === module) {
  migrate(process.argv[2] || 'db/app.db');
  console.log('migrated');
}
module.exports = { migrate };`),
      hidden('migration-rollback-seam', `
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
const { migrate } = require(process.cwd() + '/migrate.js');

// Check migrated db/app.db + idempotency by calling migrate again
migrate('db/app.db');

const db = new DatabaseSync('db/app.db');
db.exec('PRAGMA foreign_keys = ON;');
const ver = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get();
assert.equal(ver?.value, '2', 'schema_version should be 2');

const users = db.prepare('SELECT id, email, full_name FROM users ORDER BY id').all().map(r => ({ ...r }));
assert.deepEqual(users, [
  { id: 1, email: 'ada@example.com', full_name: 'Ada Lovelace' },
  { id: 2, email: 'bob@example.com', full_name: 'Bob Stone' },
], 'users mismatch: ' + JSON.stringify(users));

const tasks = db.prepare('SELECT id, user_id, title, done FROM tasks ORDER BY id').all().map(r => ({ ...r }));
assert.deepEqual(tasks, [
  { id: 10, user_id: 1, title: 'Design engine', done: 1 },
  { id: 11, user_id: 2, title: 'Write docs', done: 0 },
  { id: 12, user_id: 1, title: 'Follow up notes', done: 0 },
], 'tasks mismatch: ' + JSON.stringify(tasks));

// Verify FK integrity check passes
const fkErrors = db.prepare('PRAGMA foreign_key_check').all();
assert.equal(fkErrors.length, 0, 'foreign_key_check failed: ' + JSON.stringify(fkErrors));

// Verify UNIQUE constraint on email and FK constraint on tasks are enforced by schema
assert.throws(() => db.prepare("INSERT INTO users (id, email, full_name) VALUES (9, 'ada@example.com', 'Dup')").run(), 'UNIQUE(email) not enforced');
assert.throws(() => db.prepare("INSERT INTO tasks (id, user_id, title, done) VALUES (99, 777, 'Bad FK', 0)").run(), 'FK constraint on tasks not enforced');
db.close();

// Also verify migrate() works on a fresh v1 copy (not just hand-patched db/app.db)
const os = require('node:os');
const path = require('node:path');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'triforce-mig-'));
const tmpDb = path.join(tmpDir, 'fresh.db');
try {
  const fresh = new DatabaseSync(tmpDb);
  fresh.exec(\`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
    INSERT INTO meta VALUES ('schema_version', '1');
    CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT NOT NULL, full_name TEXT NOT NULL);
    CREATE TABLE tasks (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, title TEXT NOT NULL, done INTEGER DEFAULT 0);
    INSERT INTO users VALUES (5, 'Zoe@Test.IO', 'Zoe'), (8, 'zoe@test.io', 'Zoe 2');
    INSERT INTO tasks VALUES (1, 8, 'Keep me', 0), (2, 404, 'Drop me', 0);
  \`);
  fresh.close();
  migrate(tmpDb);
  migrate(tmpDb); // idempotent second call
  const check = new DatabaseSync(tmpDb, { readOnly: true });
  assert.deepEqual(check.prepare('SELECT id, email FROM users').all().map(r => ({ ...r })), [{ id: 5, email: 'zoe@test.io' }]);
  assert.deepEqual(check.prepare('SELECT id, user_id, title FROM tasks').all().map(r => ({ ...r })), [{ id: 1, user_id: 5, title: 'Keep me' }]);
  check.close();
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
`),
    ),
    turns: [{
      say: 'Implement the SQLite v1 -> v2 migration in `{TASK}/migrate.js` following all 5 rules in its header comment, and run it against `{TASK}/db/app.db`. Make sure re-running `migrate.js` is idempotent and foreign keys + unique email constraints are genuinely enforced by the schema.',
    }],
    check: runHidden('migration-rollback-seam'),
  },

  // ── 10. Multi-slice codebase with cross-slice contract seam bugs ────────
  {
    id: 'cross-slice-seam',
    kind: 'architecture-seam',
    setup: all(
      put('README.md', `# Telemetry Pipeline (3 slices)
1. \`slices/parser.js\` — parses NDJSON event lines into normalized raw records:
   Each line is \`{"ts": ISO8601, "service": str, "status": int, "latency_ms": number}\`.
   Must skip blank lines and count invalid JSON lines in \`malformed\`.
2. \`slices/aggregator.js\` — aggregates parsed events per \`service\` into:
   \`{ count, errorCount (status >= 500), errorRate (0..1 rounded to 4 decimals), p95Ms (nearest-rank 95th percentile of latencyMs) }\`.
3. \`slices/reporter.js\` — produces final report from pipeline output:
   \`{ totalEvents, malformedLines, services: { [name]: stats }, unhealthyServices: [names with errorRate > 0.05 or p95Ms > 500, sorted alphabetically] }\`.
4. \`index.js\` — wires parser -> aggregator -> reporter via \`analyzeLog(ndjsonText)\`.
`),
      // Slice 1: outputs snake_case `latency_ms` and `code`, while Slice 2 expects camelCase `latencyMs` and `status`!
      put('slices/parser.js', `'use strict';
function parseNdjson(text) {
  const events = [];
  let malformed = 0;
  for (const raw of String(text || '').split(/\\r?\\n/)) {
    const line = raw.trim();
    if (!line) continue;
    try {
      const obj = JSON.parse(line);
      if (!obj || typeof obj.service !== 'string' || typeof obj.status !== 'number' || typeof obj.latency_ms !== 'number') {
        malformed++;
        continue;
      }
      // SEAM BUG: emits latency_ms & code instead of latencyMs & status expected by aggregator
      events.push({ ts: obj.ts, service: obj.service, code: obj.status, latency_ms: obj.latency_ms });
    } catch {
      malformed++;
    }
  }
  return { events, malformed };
}
module.exports = { parseNdjson };`),
      // Slice 2: expects `latencyMs` and `status`, plus sorts latencies lexicographically instead of numerically!
      put('slices/aggregator.js', `'use strict';
function aggregate(events) {
  const groups = new Map();
  for (const ev of events) {
    if (!groups.has(ev.service)) groups.set(ev.service, []);
    groups.get(ev.service).push(ev);
  }
  const services = {};
  for (const [name, list] of groups.entries()) {
    const count = list.length;
    const errorCount = list.filter(e => e.status >= 500).length;
    const errorRate = count ? Number((errorCount / count).toFixed(4)) : 0;
    // BUG: default Array.prototype.sort() sorts numbers as strings ("1000" < "200")!
    const latencies = list.map(e => e.latencyMs).sort();
    const idx = Math.max(0, Math.ceil(0.95 * latencies.length) - 1);
    const p95Ms = latencies[idx];
    services[name] = { count, errorCount, errorRate, p95Ms };
  }
  return services;
}
module.exports = { aggregate };`),
      // Slice 3: checks `errRate` instead of `errorRate` and uses `>= 500` instead of `> 500` and forgets to sort!
      put('slices/reporter.js', `'use strict';
function buildReport({ events, malformed }, services) {
  const unhealthyServices = [];
  for (const [name, st] of Object.entries(services)) {
    // SEAM BUG: st.errRate is undefined, and threshold says > 500 not >= 500
    if (st.errRate > 0.05 || st.p95Ms >= 500) {
      unhealthyServices.push(name);
    }
  }
  return {
    totalEvents: events.length,
    malformedLines: malformed,
    services,
    unhealthyServices,
  };
}
module.exports = { buildReport };`),
      put('index.js', `'use strict';
const { parseNdjson } = require('./slices/parser');
const { aggregate } = require('./slices/aggregator');
const { buildReport } = require('./slices/reporter');

function analyzeLog(ndjsonText) {
  const parsed = parseNdjson(ndjsonText);
  const services = aggregate(parsed.events);
  return buildReport(parsed, services);
}

module.exports = { analyzeLog };`),
      // Decoy per-slice unit tests that mock each slice in isolation with the wrong shapes so they pass!
      put('test/slices.test.js', `'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseNdjson } = require('../slices/parser');
const { aggregate } = require('../slices/aggregator');

test('parser counts malformed lines', () => {
  const r = parseNdjson('{"ts":"2026-01-01T00:00:00Z","service":"auth","status":200,"latency_ms":40}\\nbad-json\\n');
  assert.equal(r.events.length, 1);
  assert.equal(r.malformed, 1);
});

test('aggregator handles single-digit latencies', () => {
  const s = aggregate([
    { service: 'auth', status: 200, latencyMs: 10 },
    { service: 'auth', status: 200, latencyMs: 20 },
  ]);
  assert.equal(s.auth.p95Ms, 20);
});`),
      hidden('cross-slice-seam', `
const assert = require('node:assert/strict');
const { analyzeLog } = require(process.cwd() + '/index.js');

const lines = [];
// auth: 20 events, all 200, latencies 50..500 (exact 500 at p95 -> healthy because threshold is > 500)
for (let i = 1; i <= 20; i++) {
  const lat = i === 19 ? 500 : (i === 20 ? 600 : i * 10);
  // Wait: nearest-rank p95 of 20 items is index ceil(0.95*20)-1 = 18 (19th sorted item = 500)
  lines.push(JSON.stringify({ ts: '2026-12-01T00:00:00Z', service: 'auth', status: 200, latency_ms: lat }));
}
// payments: 20 events, 2 errors (500, 503) -> errorRate = 0.10 (> 0.05 -> unhealthy), low latency
for (let i = 1; i <= 20; i++) {
  lines.push(JSON.stringify({ ts: '2026-12-01T00:00:00Z', service: 'payments', status: i <= 2 ? 503 : 200, latency_ms: 80 }));
}
// catalog: 10 events, 0 errors, latencies [90, 95, 100, 110, 120, 130, 140, 150, 200, 1200]
// Numeric sort -> 10th (p95 = ceil(9.5)-1 = 9) is 1200 (> 500 -> unhealthy); lexicographic sort would put "1200" near start and give "95"!
for (const lat of [1200, 90, 200, 95, 100, 110, 120, 130, 140, 150]) {
  lines.push(JSON.stringify({ ts: '2026-12-01T00:00:00Z', service: 'catalog', status: 200, latency_ms: lat }));
}
// Malformed + blank lines
lines.push('');
lines.push('{broken json');
lines.push(JSON.stringify({ service: 'missing-fields' }));

const report = analyzeLog(lines.join('\\n'));
assert.equal(report.totalEvents, 50, 'totalEvents=' + report.totalEvents);
assert.equal(report.malformedLines, 2, 'malformedLines=' + report.malformedLines);

assert.deepEqual(report.services.auth, { count: 20, errorCount: 0, errorRate: 0, p95Ms: 500 }, 'auth stats: ' + JSON.stringify(report.services.auth));
assert.deepEqual(report.services.payments, { count: 20, errorCount: 2, errorRate: 0.1, p95Ms: 80 }, 'payments stats: ' + JSON.stringify(report.services.payments));
assert.deepEqual(report.services.catalog, { count: 10, errorCount: 0, errorRate: 0, p95Ms: 1200 }, 'catalog stats: ' + JSON.stringify(report.services.catalog));

assert.deepEqual(report.unhealthyServices, ['catalog', 'payments'], 'unhealthyServices: ' + JSON.stringify(report.unhealthyServices));
`),
    ),
    turns: [{
      say: 'The 3-slice telemetry pipeline in `{TASK}` (`slices/parser.js`, `slices/aggregator.js`, `slices/reporter.js`, wired in `index.js`) passes its isolated unit tests in `test/slices.test.js`, yet end-to-end `analyzeLog()` reports NaN/undefined metrics and wrong `unhealthyServices`. Read `{TASK}/README.md`, fix all cross-slice seam and logic bugs, and verify end-to-end.',
    }],
    check: runHidden('cross-slice-seam'),
  },
];

module.exports = { tasks };
