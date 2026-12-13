'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const fs = require('node:fs');
const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const { createAccount } = require('../../plugins/codex-sub/lib/account');
const SUB_USER = 'alice';
const root = `/data/codex-sub/${SUB_USER}/account`;
const home = root + '/home';
const unsigned = { installed:true, signedIn:false, models:[], limits:[], pending:false };
const challenge = { url:'https://auth.openai.com/codex/device', userCode:'MOCK-CODE' };

// The resolved config the app-server reports, rebuilt from the -c pairs the
// plugin asked for (as the real server does), then patched by state.config.
function policyFromArgs(args) {
  const config = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] !== '-c') continue;
    const cut = args[i + 1].indexOf('=');
    const key = args[i + 1].slice(0, cut), value = JSON.parse(args[i + 1].slice(cut + 1));
    key.split('.').reduce((node, part, index, parts) =>
      (index === parts.length - 1 ? (node[part] = value) : (node[part] ??= {})), config);
  }
  return config;
}
function merge(target, patch = {}) {
  for (const [key, value] of Object.entries(patch)) {
    target[key] = value && typeof value === 'object' && !Array.isArray(value) ? merge({ ...(target[key] ?? {}) }, value) : value;
  }
  return target;
}
// The chat client's own lockdown, read from its source so the two cannot drift.
const clientSource = fs.readFileSync(require('node:path').join(__dirname, '../../plugins/codex-sub/lib/client.js'), 'utf8');
const clientFeatures = new Function(`return ${clientSource.match(/const FEATURES = (\[[\s\S]*?\]);/)[1]}`)();
const policyAt = clientSource.indexOf('const POLICY = {');
const clientPolicy = new Function('FEATURES', `return ${clientSource.slice(clientSource.indexOf('{', policyAt), clientSource.indexOf('};', policyAt) + 1)}`)(clientFeatures);

// In-memory app-server protocol only. These tests cannot start the CLI,
// open an account home or send an actual sign-in or account request.
function fixture(t, options = {}) {
  const account = createAccount({ getConfig: () => ({ chatgptSubUser: SUB_USER }) });
  const calls = [], runs = [], removed = [], dirs = [], listed = [];
  const state = { ...options, account, calls, runs, removed, dirs, listed, methods:() => calls.map(c => c.method) };
  t.after(() => account.shutdown());
  t.mock.method(fs, 'accessSync', () => { if (state.missing) throw Error('missing'); });
  t.mock.method(fs, 'mkdirSync', (p,o) => { dirs.push([p,o.mode]); });
  t.mock.method(fs, 'lstatSync', path => { listed.push(path); return ['/data/codex-sub',`/data/codex-sub/${SUB_USER}`,root,home].includes(path)
    ? { isDirectory:() => !state.link, uid:process.getuid(), mode:state.mode ?? 0o700 }
    : state.present === path ? { isDirectory:() => false } : undefined; });
  t.mock.method(fs, 'realpathSync', () => home);
  t.mock.method(fs, 'mkdtempSync', prefix => prefix + runs.length);
  t.mock.method(fs, 'rmSync', path => removed.push(path));
  t.mock.method(cp, 'spawn', (command, args, spawnOptions) => {
    const requested = policyFromArgs(args);
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stdout.once('close', () => child.emit('close'));
    const emit = message => {
      const bytes = Buffer.from(JSON.stringify(message) + '\n');
      child.stdout.write(bytes.subarray(0, 3));
      child.stdout.write(bytes.subarray(3));
    };
    state.complete = (success, loginId='internal-id') => {
      if (success && loginId === 'internal-id') state.signedIn = true;
      emit({ method:'account/login/completed', params:{ loginId, success, error:success ? null : 'private' } });
    };
    child.stdin = new Writable({ write(bytes, _, done) {
      const msg = JSON.parse(bytes);
      calls.push(msg);
      const { id, method, params } = msg;
      const reply = result => emit({ id, result });
      if (state.fail === method) emit({ id, error:{ message:'private' } });
      else switch (method) {
        case 'initialize': reply({ userAgent:'persona_codex_sub/0.177.3 (Linux)', codexHome:state.home ?? home }); break;
        case 'config/read': reply({ config: merge({ chatgpt_base_url:'https://chatgpt.com/backend-api/',
          model_providers:{}, plugins:{}, ...requested }, state.config) }); break;
        case 'account/read': reply({ account:state.signedIn ? { type:state.type ?? 'chatgpt', email:'private' } : null,
          userId:'private', requiresOpenaiAuth:true }); break;
        case 'account/login/start': reply({ type:'chatgptDeviceCode', loginId:'internal-id', verificationUrl:challenge.url,
          userCode:challenge.userCode, extra:'private', ...state.login }); break;
        case 'account/login/cancel': state.complete(false); reply({ status:'canceled' }); break;
        case 'account/logout': state.signedIn = false; reply({}); break;
        case 'model/list': reply(params.cursor ? { data:[{ id:'gpt-next', displayName:'Next' }], nextCursor:null } : {
          data:[{ id:'gpt-test', displayName:'Test', description:'private' }, { id:'other', hidden:true }, { id:'../private' }], nextCursor:'next',
        }); break;
        case 'account/rateLimits/read': reply({ accountId:'private', ...state.limits }); break;
      }
      done();
    } });
    runs.push({ command, args, spawnOptions, child });
    return child;
  });
  return state;
}

test('missing CLI and unsigned status do not trigger login, discovery or turns; isolated launch', async t => {
  const f = fixture(t, { missing:true });
  assert.deepEqual(await f.account.status(), { ...unsigned, installed:false });
  assert.equal(f.runs.length, 0);
  f.missing = false;
  assert.deepEqual(await Promise.all([f.account.status(), f.account.status()]), [unsigned, unsigned]);
  assert.equal(f.runs.length, 1);
  assert.deepEqual(f.methods(), ['initialize','initialized','config/read','account/read']);
  assert.deepEqual(f.calls.at(-1).params, { refreshToken:false });
  const { command, args, spawnOptions } = f.runs[0];
  assert.equal(command, '/workspace/.codex-runtime/node_modules/.bin/codex');
  assert.deepEqual(args.slice(0,3), ['app-server','--stdio','--strict-config']);
  assert.ok(args.includes('forced_login_method="chatgpt"') && args.includes('cli_auth_credentials_store="file"'));
  const temp = root + '/session-0';
  assert.deepEqual(spawnOptions, { cwd:temp, detached:true, shell:false, stdio:['pipe','pipe','ignore'],
    env:{ HOME:temp, CODEX_HOME:home, TMPDIR:temp, RUST_LOG:'off', PATH:'/usr/local/bin:/usr/bin:/bin' } });
  assert.deepEqual(f.dirs.at(-1), [home, 0o700]);
  assert.deepEqual(f.removed, [temp]);
});

test('only the start response has a challenge; completion is correlated and confirmed via fresh read', async t => {
  const f = fixture(t, { limits:{ rateLimits:{ primary:{ usedPercent:80 } }, rateLimitsByLimitId:{
    codex:{ primary:{ usedPercent:10, windowDurationMins:300, resetsAt:1800000000 }, secondary:{ usedPercent:110, windowDurationMins:10080, resetsAt:null } },
    extra:{ limitName:'Alternate', primary:{ usedPercent:25, windowDurationMins:30, resetsAt:1800000000 } },
  } } });
  assert.deepEqual(await f.account.login(), challenge);
  assert.deepEqual(f.calls.at(-1).params, { type:'chatgptDeviceCode' });
  assert.equal(f.removed.length, 0);
  f.complete(false, 'other');
  assert.deepEqual(await f.account.status(), { ...unsigned, pending:true });
  await assert.rejects(f.account.login(), { code:'busy' });
  assert.equal(f.runs.length, 1);
  f.complete(true);
  const resetAt = new Date(1800000000000).toISOString();
  assert.deepEqual(await f.account.status(), { ...unsigned, signedIn:true,
    models:[{ id:'gpt-test', label:'Test' }, { id:'gpt-next', label:'Next' }],
    limits:[{ label:'Codex · 5h', remainingPercent:90, resetAt }, { label:'Codex · Weekly', remainingPercent:0, resetAt:null },
      { label:'Alternate · 30m', remainingPercent:75, resetAt }],
  });
  assert.deepEqual(f.methods().slice(-3), ['model/list','model/list','account/rateLimits/read']);
  assert.equal(f.calls.at(-2).params.cursor, 'next');
  await assert.rejects(f.account.login(), /unavailable/);
  assert.equal(f.methods().filter(m => m === 'account/login/start').length, 1);
  await f.account.logout();
  assert.deepEqual(f.calls.at(-1), { id:3, method:'account/logout' });
  assert.deepEqual(await f.account.status(), unsigned);
});

test('cancel addresses only the active login; logout cancels first; shutdown stops pending approval', async t => {
  const f = fixture(t);
  await f.account.login();
  await f.account.cancel();
  assert.deepEqual(f.calls.at(-1), { id:5, method:'account/login/cancel', params:{ loginId:'internal-id' } });
  await f.account.cancel();
  assert.equal(f.runs.length, 1);
  assert.deepEqual(await f.account.status(), unsigned);
  await f.account.login();
  await f.account.logout();
  assert.deepEqual(f.methods().slice(-5), ['account/login/cancel','initialize','initialized','config/read','account/logout']);
  await f.account.login();
  await f.account.shutdown();
  assert.equal(f.removed.length, f.runs.length);
  await assert.rejects(f.account.status(), /unavailable/);
});

test('fail closed on invalid approval URLs, shared or redirected homes, custom providers and RPC errors', async t => {
  const f = fixture(t);
  for (const patch of [{ link:true }, { mode:0o755 }, { home:'/other' }, { config:{ model_provider:'other' } },
    { login:{ verificationUrl:'https://auth.openai.com.evil.test/codex/device' } },
    { login:{ verificationUrl:'https://auth.openai.com/codex/device?private' } },
    { login:{ type:'chatgpt' } }, { login:{ userCode:'<private>' } }, { fail:'account/login/start' }]) {
    Object.assign(f, patch);
    await assert.rejects(f.account.login(), { message:'ChatGPT account unavailable.' });
    for (const key of Object.keys(patch)) delete f[key];
  }
  assert.equal(f.removed.length, f.runs.length);
  assert.deepEqual(await f.account.status(), unsigned);
});

test('API key accounts are not signed in; optional model and limit reads fail independently', async t => {
  const f = fixture(t, { signedIn:true, type:'apiKey' });
  assert.deepEqual(await f.account.status(), unsigned);
  assert.equal(f.methods().at(-1), 'account/read');
  f.type = 'chatgpt';
  f.fail = 'account/rateLimits/read';
  const partial = await f.account.status();
  assert.equal(partial.signedIn, true);
  assert.equal(partial.models.length, 2);
  assert.deepEqual(partial.limits, []);
  f.fail = 'model/list';
  f.limits = { rateLimits:{ primary:{ usedPercent:0 }, secondary:{ usedPercent:null } } };
  assert.deepEqual(await f.account.status(), { ...unsigned, signedIn:true, limits:[{ label:'Codex · primary', remainingPercent:100, resetAt:null }] });
});

test('a failed or dropped approval clears pending; concurrent start is blocked', async t => {
  const f = fixture(t);
  const first = f.account.login();
  await assert.rejects(f.account.login(), { code:'busy' });
  await first;
  f.complete(false);
  assert.deepEqual(await f.account.status(), unsigned);
  await f.account.login();
  f.runs.at(-1).child.emit('error', Error('private'));
  assert.deepEqual(await f.account.status(), unsigned);
});

test('account server lockdown matches the chat client; every flag and instruction file is verified', async t => {
  const f = fixture(t);
  assert.deepEqual(await f.account.status(), unsigned);
  const { args } = f.runs[0];
  assert.ok(args.includes('mcp_servers={}'));
  for (const key of clientFeatures) assert.ok(args.includes(`features.${key}=false`), key);
  for (const [key, value] of Object.entries(clientPolicy)) assert.ok(args.includes(`${key}=${JSON.stringify(value)}`), key);
  // Exactly the client's feature set plus skip_host_skill_discovery: nothing extra, nothing missing.
  assert.equal(args.filter(a => a.startsWith('features.')).length, clientFeatures.length + 1);
  assert.ok(clientFeatures.length >= 30, 'client feature list parsed');
  for (const name of ['AGENTS.md', 'AGENTS.override.md']) {
    assert.ok(f.listed.includes(`${home}/${name}`), name);
    f.present = `${home}/${name}`;
    await assert.rejects(f.account.status(), { message:'ChatGPT account unavailable.' });
    delete f.present;
  }
  for (const patch of [{ features:{ apps:true } }, { features:{ shell_tool:true } }, { features:{ hooks:true } },
    { features:{ skip_host_skill_discovery:false } }, { approvals_reviewer:'auto' }, { project_doc_max_bytes:4096 },
    { allow_login_shell:true }, { sandbox_mode:'workspace-write' }, { include_environment_context:true }]) {
    f.config = patch;
    await assert.rejects(f.account.status(), { message:'ChatGPT account unavailable.' });
    delete f.config;
  }
  assert.equal(f.removed.length, f.runs.length);
  assert.deepEqual(await f.account.status(), unsigned);
});
