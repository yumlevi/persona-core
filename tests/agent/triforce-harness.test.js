'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// Resolve modules whether run from repo root (`tests/agent/...` -> `../../src/...`)
// or directly inside container (`/app/tests/agent/...` -> `../../...`).
function loadAppModule(relPath) {
  const fromSrc = path.resolve(__dirname, '../../src', relPath);
  if (fs.existsSync(fromSrc) || fs.existsSync(`${fromSrc}.js`)) {
    return require(fromSrc);
  }
  return require(path.resolve(__dirname, '../..', relPath));
}

const harness = loadAppModule('agent/harness-profile');
const triforce = loadAppModule('agent/triforce-harness');
const { applyPromptSectionsMixin } = loadAppModule('graph/prompt-sections');
const { createChatFlowHarness, textResponse, toolResponse } = require('../support/chat-flow');

// ------------------------------------------------------------------ 1. harness-profile

test('harnessProfile recognizes triforce alongside default and lean', () => {
  const savedSpore = process.env.SPORE_HARNESS;
  const savedPersona = process.env.PERSONA_HARNESS;
  delete process.env.SPORE_HARNESS;
  delete process.env.PERSONA_HARNESS;
  try {
    assert.equal(harness.harnessProfile({}), 'default');
    assert.equal(harness.isLean({}), false);
    assert.equal(harness.isTriforce({}), false);

    assert.equal(harness.harnessProfile({ harnessProfile: 'lean' }), 'lean');
    assert.equal(harness.isLean({ harnessProfile: 'lean' }), true);
    assert.equal(harness.isTriforce({ harnessProfile: 'lean' }), false);

    assert.equal(harness.harnessProfile({ harnessProfile: 'triforce' }), 'triforce');
    assert.equal(harness.harnessProfile({ harnessProfile: '  TRIFORCE ' }), 'triforce');
    assert.equal(harness.isTriforce({ harnessProfile: 'triforce' }), true);
    assert.equal(harness.isLean({ harnessProfile: 'triforce' }), false);

    process.env.SPORE_HARNESS = 'triforce';
    assert.equal(harness.harnessProfile({}), 'triforce');
    assert.equal(harness.isTriforce({}), true);
    assert.equal(harness.isLean({}), false);
  } finally {
    if (savedSpore === undefined) delete process.env.SPORE_HARNESS; else process.env.SPORE_HARNESS = savedSpore;
    if (savedPersona === undefined) delete process.env.PERSONA_HARNESS; else process.env.PERSONA_HARNESS = savedPersona;
  }
});

// ------------------------------------------------------------------ 2. fast-path bypass (read-only / scratch)

test('fast-path bypasses pure read-only, lookup, and scratch-only turns', () => {
  const state = triforce.createTurnState();
  triforce.recordToolCall(state, { name: 'read_file', input: { path: '/app/agent/loop.js' } }, { content: 'ok' });
  triforce.recordToolCall(state, { name: 'exec', input: { command: 'git status' } }, { content: 'clean' });
  triforce.recordToolCall(state, { name: 'write_file', input: { path: '/tmp/notes.md' } }, { content: 'written' });

  assert.equal(state.lastEditStep, -1);
  assert.deepEqual(state.touchedPaths, []);

  const gate = triforce.evaluateFinal({ state, text: 'All good, checked the repo.', sessionKey: 'web:dm:1' });
  assert.equal(gate.action, 'allow');
  assert.equal(gate.reason, 'no_edits');
  assert.equal(state.fixRound, 0);
});

// ------------------------------------------------------------------ 3. domain classification

test('classifyDomain identifies code, web_ui, infra, data, cli, device, and db', () => {
  assert.ok(triforce.classifyDomain(['/app/agent/loop.js']).includes('code'));
  assert.ok(triforce.classifyDomain(['/workspace/web/app/index.html', '/workspace/web/app/styles.css']).includes('web_ui'));
  assert.ok(triforce.classifyDomain(['/etc/nginx/nginx.conf', 'docker-compose.yml']).includes('infra'));
  assert.ok(triforce.classifyDomain(['/workspace/output/metrics.csv']).includes('data'));
  assert.ok(triforce.classifyDomain(['/workspace/tools/deploy.sh']).includes('cli'));
  assert.ok(triforce.classifyDomain(['/app/migrations/001_init.sql', '/data/app.sqlite']).includes('db'));
  assert.ok(triforce.classifyDomain(['device:light.kitchen'], [{ name: 'ha_call_service' }]).includes('device'));
});

// ------------------------------------------------------------------ 4. weak vs strong check classification

test('classifyCheckStrength distinguishes weak checks from strong behavioral checks', () => {
  const written = ['/app/server.js', '/app/script.py', '/etc/nginx/nginx.conf'];

  // Weak checks
  assert.equal(triforce.classifyCheckStrength({ name: 'exec', input: { command: 'node --check /app/server.js' } }, { content: '' }, written).strength, 'weak');
  assert.equal(triforce.classifyCheckStrength({ name: 'exec', input: { command: 'python3 -m py_compile /app/script.py' } }, { content: '' }, written).strength, 'weak');
  assert.equal(triforce.classifyCheckStrength({ name: 'read_file', input: { path: '/app/server.js' } }, { content: 'code' }, written).strength, 'weak');
  assert.equal(triforce.classifyCheckStrength({ name: 'exec', input: { command: 'cat /app/server.js' } }, { content: 'code' }, written).strength, 'weak');
  assert.equal(triforce.classifyCheckStrength({ name: 'exec', input: { command: 'ls -la /app' } }, { content: 'server.js' }, written).strength, 'weak');
  assert.equal(triforce.classifyCheckStrength({ name: 'exec', input: { command: 'git diff' } }, { content: 'diff' }, written).strength, 'weak');
  assert.equal(triforce.classifyCheckStrength({ name: 'exec', input: { command: 'nginx -t' } }, { content: 'syntax ok' }, written).strength, 'weak');

  // Strong behavioral checks
  assert.equal(triforce.classifyCheckStrength({ name: 'exec', input: { command: 'node --test tests/server.test.js' } }, { content: '# pass 3\n# fail 0' }, written).strength, 'strong');
  assert.equal(triforce.classifyCheckStrength({ name: 'exec', input: { command: 'pytest -q tests/' } }, { content: '3 passed' }, written).strength, 'strong');
  assert.equal(triforce.classifyCheckStrength({ name: 'exec', input: { command: 'go test ./...' } }, { content: 'ok' }, written).strength, 'strong');
  assert.equal(triforce.classifyCheckStrength({ name: 'exec', input: { command: 'cargo test' } }, { content: 'test result: ok.' }, written).strength, 'strong');
  assert.equal(triforce.classifyCheckStrength({ name: 'exec', input: { command: 'python3 /app/script.py --input foo' } }, { content: 'output: bar' }, written).strength, 'strong');
  assert.equal(triforce.classifyCheckStrength({ name: 'exec', input: { command: 'curl -fsS http://127.0.0.1:8080/health' } }, { content: '{"ok":true}' }, written).strength, 'strong');
  assert.equal(triforce.classifyCheckStrength({ name: 'webapp_request', input: { url: '/serve/app/' } }, { content: '{"status":200}' }, written).strength, 'strong');
  assert.equal(triforce.classifyCheckStrength({ name: 'web_fetch', input: { url: 'https://example.com' } }, { content: 'ok' }, written).strength, 'strong');
  assert.equal(triforce.classifyCheckStrength({ name: 'browser', input: { action: 'snapshot' } }, { content: '{"title":"Home"}' }, written).strength, 'strong');
  assert.equal(triforce.classifyCheckStrength({ name: 'browser', input: { action: 'screenshot' } }, { content: '{"filePath":"/tmp/a.jpg"}' }, written).strength, 'strong');
  assert.equal(triforce.classifyCheckStrength({ name: 'browser', input: { action: 'evaluate', expression: 'document.title' } }, { content: '"Home"' }, written).strength, 'strong');
  assert.equal(triforce.classifyCheckStrength({ name: 'exec', input: { command: 'sqlite3 /data/app.db "SELECT count(*) FROM users;"' } }, { content: '42' }, written).strength, 'strong');
  assert.equal(triforce.classifyCheckStrength({ name: 'ha_get_state', input: { entity_id: 'light.kitchen' } }, { content: '{"state":"on"}' }, written).strength, 'strong');

  // Compound weak + strong command counts as strong
  assert.equal(
    triforce.classifyCheckStrength({ name: 'exec', input: { command: 'node --check /app/server.js && node --test tests/server.test.js' } }, { content: '# pass 2\n# fail 0' }, written).strength,
    'strong'
  );

  // Compilers, TeX builds, and CLI verification tools count as strong behavioral checks
  assert.equal(
    triforce.classifyCheckStrength({ name: 'exec', input: { command: 'pdflatex -interaction=nonstopmode main.tex && ! grep -i "Overfull" main.log' } }, { content: 'Output written on main.pdf' }, written).strength,
    'strong'
  );
  assert.equal(
    triforce.classifyCheckStrength({ name: 'exec', input: { command: 'gcc -O2 -o /tmp/a /app/main.c && /tmp/a' } }, { content: 'ok' }, written).strength,
    'strong'
  );
  assert.equal(
    triforce.classifyCheckStrength({ name: 'exec', input: { command: 'openssl verify -CAfile ca.pem cert.pem' } }, { content: 'cert.pem: OK' }, written).strength,
    'strong'
  );
});

// ------------------------------------------------------------------ 5. weak check rejected, strong check accepted

test('weak check alone triggers retry; subsequent strong behavioral check allows completion', () => {
  const state = triforce.createTurnState();
  triforce.recordToolCall(state, { name: 'edit_file', input: { path: '/app/agent/foo.js' } }, { content: '{"success":true}' });
  triforce.recordToolCall(state, { name: 'exec', input: { command: 'node --check /app/agent/foo.js' } }, { content: '' });

  assert.equal(state.lastEditStep, 0);
  assert.equal(state.lastWeakCheckStep, 1);
  assert.equal(state.lastStrongCheckStep, -1);

  const firstGate = triforce.evaluateFinal({ state, text: 'Updated foo.js and it works.', sessionKey: 'web:dm:1' });
  assert.equal(firstGate.action, 'retry');
  assert.equal(firstGate.reason, 'weak_check_only');
  assert.equal(firstGate.fixRound, 1);
  assert.match(firstGate.prompt, /\[SYSTEM: Triforce Verify→Fix gate \(round 1\/2\)\]/);
  assert.match(firstGate.prompt, /not behavioral proof/i);

  // Now run a real test suite
  triforce.recordToolCall(state, { name: 'exec', input: { command: 'node --test tests/foo.test.js' } }, { content: '# pass 4\n# fail 0' });
  assert.equal(state.lastStrongCheckStep, 2);

  const secondGate = triforce.evaluateFinal({ state, text: 'Updated foo.js; node --test passed 4/4.', sessionKey: 'web:dm:1' });
  assert.equal(secondGate.action, 'allow');
  assert.equal(secondGate.reason, 'verified');
});

// ------------------------------------------------------------------ 6. edit-after-verify invalidation

test('an edit after a passing strong check invalidates verification', () => {
  const state = triforce.createTurnState();
  triforce.recordToolCall(state, { name: 'write_file', input: { path: '/app/index.js' } }, { content: 'ok' });
  triforce.recordToolCall(state, { name: 'exec', input: { command: 'node --test' } }, { content: '# pass 2\n# fail 0' });
  assert.equal(triforce.evaluateFinal({ state, text: 'Done.', sessionKey: 'web:dm:1' }).action, 'allow');

  // Edit again without re-verifying
  triforce.recordToolCall(state, { name: 'edit_file', input: { path: '/app/index.js' } }, { content: 'ok' });
  assert.ok(state.lastEditStep > state.lastStrongCheckStep);

  const gate = triforce.evaluateFinal({ state, text: 'Tweaked index.js, all set.', sessionKey: 'web:dm:1' });
  assert.equal(gate.action, 'retry');
  assert.equal(gate.reason, 'unverified');
});

// ------------------------------------------------------------------ 7. failed checks do NOT count as passing verification

test('failed checks (non-zero exit code, AssertionError, Traceback, FAIL) are recorded as failures, never passing', () => {
  const state = triforce.createTurnState();
  triforce.recordToolCall(state, { name: 'write_file', input: { path: '/app/calc.py' } }, { content: 'ok' });
  triforce.recordToolCall(
    state,
    { name: 'exec', input: { command: 'pytest tests/test_calc.py' } },
    { content: JSON.stringify({ exitCode: 1, stderr: 'AssertionError: assert 3 == 4\n1 failed' }) }
  );

  assert.equal(state.lastStrongCheckStep, -1);
  assert.equal(state.failedChecks.length, 1);
  assert.equal(state.stuckTriggered, false);

  const gate = triforce.evaluateFinal({ state, text: 'Fixed calc.py.', sessionKey: 'web:dm:1' });
  assert.equal(gate.action, 'retry');
  assert.equal(gate.reason, 'failed_check');
  assert.match(gate.prompt, /last verification check failed/i);
});

// ------------------------------------------------------------------ 8. stuck-failure root-cause breakout

test('two identical failure signatures trigger stuckTriggered and root-cause breakout prompt', () => {
  const state = triforce.createTurnState();
  triforce.recordToolCall(state, { name: 'edit_file', input: { path: '/app/calc.js' } }, { content: 'ok' });
  triforce.recordToolCall(
    state,
    { name: 'exec', input: { command: 'node --test tests/calc.test.js' } },
    { content: 'AssertionError: expected 42 to equal 43 at /app/calc.js:12:4\nExit code 1' }
  );
  assert.equal(state.stuckTriggered, false);

  // Symptom patch + second identical failure (even with different line number)
  triforce.recordToolCall(state, { name: 'edit_file', input: { path: '/app/calc.js' } }, { content: 'ok' });
  triforce.recordToolCall(
    state,
    { name: 'exec', input: { command: 'node --test tests/calc.test.js' } },
    { content: 'AssertionError: expected 42 to equal 43 at /app/calc.js:19:8\nExit code 1' }
  );

  assert.equal(state.failedChecks.length, 2);
  assert.equal(state.failedChecks[0].signature, state.failedChecks[1].signature);
  assert.equal(state.stuckTriggered, true);

  const gate = triforce.evaluateFinal({ state, text: 'Updated calc.js.', sessionKey: 'web:dm:1' });
  assert.equal(gate.action, 'retry');
  assert.equal(gate.reason, 'stuck_root_cause');
  assert.equal(gate.stuckTriggered, true);
  assert.match(gate.prompt, /ROOT-CAUSE BREAKOUT/);
  assert.match(gate.prompt, /STOP symptom-patching/);
});

// ------------------------------------------------------------------ 9. bounded fix rounds & explicit unverified bypass

test('fix rounds are strictly capped at maxFixRounds (default 2) and never loop infinitely', () => {
  const state = triforce.createTurnState();
  triforce.recordToolCall(state, { name: 'write_file', input: { path: '/app/foo.js' } }, { content: 'ok' });

  const g1 = triforce.evaluateFinal({ state, text: 'Done.', sessionKey: 'web:dm:1' });
  assert.equal(g1.action, 'retry');
  assert.equal(g1.fixRound, 1);

  const g2 = triforce.evaluateFinal({ state, text: 'Still done.', sessionKey: 'web:dm:1' });
  assert.equal(g2.action, 'retry');
  assert.equal(g2.fixRound, 2);

  const g3 = triforce.evaluateFinal({ state, text: 'Really done.', sessionKey: 'web:dm:1' });
  assert.equal(g3.action, 'allow');
  assert.equal(g3.reason, 'max_fix_rounds_reached');
  assert.ok(g3.warning && /cap reached/i.test(g3.warning));
  assert.equal(state.fixRound, 2);
});

test('explicitly unverified or blocked replies are allowed without retrying', () => {
  const state = triforce.createTurnState();
  triforce.recordToolCall(state, { name: 'write_file', input: { path: '/app/deploy.sh' } }, { content: 'ok' });

  const g = triforce.evaluateFinal({
    state,
    text: 'I updated deploy.sh, but I could not verify it because production credentials are missing — it remains unverified.',
    sessionKey: 'web:dm:1',
  });
  assert.equal(g.action, 'allow');
  assert.equal(g.reason, 'explicitly_unverified');
  assert.equal(state.fixRound, 0);
});

// ------------------------------------------------------------------ 10. prompt-sections integration

test('graph/prompt-sections adds TRIFORCE_PROMPT_SECTION ONLY when isTriforce is true', () => {
  class FakeGraph {
    constructor(config) { this.config = config; }
    getNode() {
      return {
        id: 'spore',
        aspects: [
          { name: 'working_method', attributes: [{ content: 'Be concise.', importance: 5 }] },
        ],
      };
    }
    getNodesByType() { return []; }
  }
  applyPromptSectionsMixin(FakeGraph);

  const defaultRules = new FakeGraph({ harnessProfile: 'default' })._buildRulesSection();
  const leanRules = new FakeGraph({ harnessProfile: 'lean' })._buildRulesSection();
  const triforceRules = new FakeGraph({ harnessProfile: 'triforce' })._buildRulesSection();

  assert.doesNotMatch(defaultRules || '', /Triforce Operating Protocol/);
  assert.match(defaultRules || '', /How You Work/);

  assert.doesNotMatch(leanRules || '', /Triforce Operating Protocol/);
  assert.doesNotMatch(leanRules || '', /How You Work/);

  assert.match(triforceRules || '', /Triforce Operating Protocol/);
  assert.match(triforceRules || '', /black-box verification oracle/);
  assert.match(triforceRules || '', /How You Work/);
});

// ------------------------------------------------------------------ 11. end-to-end loop.js wiring & non-regression

test('loop.js enforces Triforce Verify->Fix gate on triforce profile and emits triforce_gate telemetry', async () => {
  const statuses = [];
  const h = createChatFlowHarness({
    config: { harnessProfile: 'triforce' },
    tools: ['write_file', 'exec'],
    toolResults: {
      write_file: { success: true },
      exec: (input) => {
        if (/--check/.test(input.command)) return { exitCode: 0, stdout: '' };
        return { exitCode: 0, stdout: '# pass 2\n# fail 0' };
      },
    },
    script: [
      toolResponse('write_file', { path: '/workspace/app.js', content: 'console.log(1)' }, { id: 't1' }),
      toolResponse('exec', { command: 'node --check /workspace/app.js' }, { id: 't2' }),
      textResponse('All fixed and ready!'),
      toolResponse('exec', { command: 'node --test /workspace/app.test.js' }, { id: 't3' }),
      textResponse('Verified with node --test (2 passed, 0 failed).'),
    ],
  });

  const turn = await h.send('fix app.js', {
    platform: 'web',
    trigger: 'dm',
    onStatus: (ev) => statuses.push(ev),
  });

  assert.equal(turn.text, 'Verified with node --test (2 passed, 0 failed).');
  assert.equal(turn.modelRequests.length, 5);
  const gateEvents = statuses.filter(e => e.type === 'triforce_gate');
  assert.equal(gateEvents.length, 1);
  assert.equal(gateEvents[0].action, 'retry');
  assert.equal(gateEvents[0].reason, 'weak_check_only');
  assert.equal(gateEvents[0].fixRound, 1);
});

test('default and lean profiles are completely unaffected by Triforce gate', async () => {
  const savedSpore = process.env.SPORE_HARNESS;
  const savedPersona = process.env.PERSONA_HARNESS;
  delete process.env.SPORE_HARNESS;
  delete process.env.PERSONA_HARNESS;
  try {
    // On default profile, verify-nudge accepts `node --check` as a check and does not fire triforce_gate
    const defaultStatuses = [];
    const hDefault = createChatFlowHarness({
      config: { harnessProfile: 'default' },
      tools: ['write_file', 'exec'],
      toolResults: { write_file: { success: true }, exec: { exitCode: 0, stdout: '' } },
      script: [
        toolResponse('write_file', { path: '/workspace/app.js', content: 'x' }, { id: 'd1' }),
        toolResponse('exec', { command: 'node --check /workspace/app.js' }, { id: 'd2' }),
        textResponse('All fixed and ready!'),
      ],
    });
    const dTurn = await hDefault.send('fix app.js', {
      platform: 'web',
      trigger: 'dm',
      onStatus: (ev) => defaultStatuses.push(ev),
    });
    assert.equal(dTurn.text, 'All fixed and ready!');
    assert.equal(dTurn.modelRequests.length, 3);
    assert.equal(defaultStatuses.filter(e => e.type === 'triforce_gate').length, 0);

    // On lean profile, no end-of-turn gate fires even with no check at all
    const leanStatuses = [];
    const hLean = createChatFlowHarness({
      config: { harnessProfile: 'lean' },
      tools: ['write_file', 'exec'],
      toolResults: { write_file: { success: true } },
      script: [
        toolResponse('write_file', { path: '/workspace/app.js', content: 'x' }, { id: 'l1' }),
        textResponse('All fixed and ready!'),
      ],
    });
    const lTurn = await hLean.send('fix app.js', {
      platform: 'web',
      trigger: 'dm',
      onStatus: (ev) => leanStatuses.push(ev),
    });
    assert.equal(lTurn.text, 'All fixed and ready!');
    assert.equal(lTurn.modelRequests.length, 2);
    assert.equal(leanStatuses.filter(e => e.type === 'triforce_gate').length, 0);
  } finally {
    if (savedSpore === undefined) delete process.env.SPORE_HARNESS; else process.env.SPORE_HARNESS = savedSpore;
    if (savedPersona === undefined) delete process.env.PERSONA_HARNESS; else process.env.PERSONA_HARNESS = savedPersona;
  }
});

// ------------------------------------------------------------------ 12. Regression tests for verifier defects (R1, T1-T7)

test('DEFECT-R1: null, undefined, and empty string maxFixRounds default to 2 (not 0)', () => {
  for (const unset of [null, undefined, '', '   ']) {
    const state = triforce.createTurnState({ maxFixRounds: unset });
    assert.equal(state.maxFixRounds, 2, `createTurnState should default for ${JSON.stringify(unset)}`);

    triforce.recordToolCall(state, { name: 'write_file', input: { path: '/app/a.js' } }, { content: 'ok' });
    const gate = triforce.evaluateFinal({
      state,
      text: 'All done!',
      sessionKey: 'web:dm:1',
      config: { triforceMaxFixRounds: unset },
    });
    assert.equal(gate.action, 'retry', `evaluateFinal should still retry when config.triforceMaxFixRounds=${JSON.stringify(unset)}`);
    assert.equal(gate.maxFixRounds, 2);
    assert.equal(gate.fixRound, 1);
  }

  // Explicit 0 still disables retries cleanly
  const s0 = triforce.createTurnState({ maxFixRounds: 0 });
  assert.equal(s0.maxFixRounds, 0);
  triforce.recordToolCall(s0, { name: 'write_file', input: { path: '/app/a.js' } }, { content: 'ok' });
  const g0 = triforce.evaluateFinal({
    state: s0,
    text: 'Done.',
    sessionKey: 'web:dm:1',
    config: { triforceMaxFixRounds: 0 },
  });
  assert.equal(g0.action, 'allow');
  assert.equal(g0.reason, 'max_fix_rounds_reached');
});

test('DEFECT-T1: patch_file mutations are detected via input.path and unified diff headers', () => {
  // 1) Direct path
  const m1 = triforce.detectMutation({ name: 'patch_file', input: { path: '/app/server.js', patch: '@@ -1 +1 @@\n-a\n+b\n' } });
  assert.ok(m1);
  assert.deepEqual(m1.paths, ['/app/server.js']);

  // 2) Unified diff `+++ b/...` without input.path
  const diff = [
    '--- a/src/orders.js',
    '+++ b/src/orders.js',
    '@@ -1,2 +1,2 @@',
    '-old',
    '+new',
    '--- a/src/routes.js',
    '+++ b/src/routes.js',
    '@@ -5 +5 @@',
    '-x',
    '+y',
  ].join('\n');
  const m2 = triforce.detectMutation({ name: 'patch_file', input: { patch: diff } });
  assert.ok(m2);
  assert.deepEqual(m2.paths, ['src/orders.js', 'src/routes.js']);

  // 3) Scratch-only patch_file still bypasses
  assert.equal(triforce.detectMutation({ name: 'patch_file', input: { path: '/tmp/notes.md', patch: '...' } }), null);

  // 4) Full turn flow: patch_file triggers gate instead of no_edits bypass
  const state = triforce.createTurnState();
  triforce.recordToolCall(state, { name: 'patch_file', input: { patch: diff } }, { content: '{"ok":true}' });
  assert.equal(state.lastEditStep, 0);
  assert.ok(state.touchedPaths.includes('src/orders.js'));
  const gate = triforce.evaluateFinal({ state, text: 'Patched orders and routes.', sessionKey: 'web:dm:1' });
  assert.equal(gate.action, 'retry');
  assert.equal(gate.reason, 'unverified');
});

test('DEFECT-T2: run_tests, verify_implementation, and powershell_exec are properly classified', () => {
  // run_tests & verify_implementation count as strong checks
  const rtPass = triforce.classifyCheckStrength({ name: 'run_tests', input: { command: 'npm test' } }, { exitCode: 0, stdout: '5 passed' });
  assert.equal(rtPass.strength, 'strong');
  assert.equal(rtPass.failed, false);

  const viPass = triforce.classifyCheckStrength({ name: 'verify_implementation', input: { paths: ['src/a.js'] } }, { ok: true, failed: 0 });
  assert.equal(viPass.strength, 'strong');
  assert.equal(viPass.failed, false);

  const rtFail = triforce.classifyCheckStrength({ name: 'run_tests', input: { command: 'npm test' } }, { exitCode: 1, stderr: 'AssertionError: boom' });
  assert.equal(rtFail.strength, 'strong');
  assert.equal(rtFail.failed, true);

  // Turn with edit_file + passing run_tests should allow without false-blocking
  const state = triforce.createTurnState();
  triforce.recordToolCall(state, { name: 'edit_file', input: { path: '/app/foo.js' } }, { content: 'ok' });
  triforce.recordToolCall(state, { name: 'run_tests', input: { command: 'node --test' } }, { exitCode: 0, stdout: '# pass 3\n# fail 0' });
  const gate = triforce.evaluateFinal({ state, text: 'Fixed and verified with run_tests.', sessionKey: 'web:dm:1' });
  assert.equal(gate.action, 'allow');
  assert.equal(gate.reason, 'verified');

  // powershell_exec mutations (Set-Content / > redirect) and checks (node --test / Get-Content)
  assert.ok(triforce.detectMutation({ name: 'powershell_exec', input: { command: "Set-Content -Path C:\\app\\foo.js -Value 'ok'" } }));
  assert.ok(triforce.detectMutation({ name: 'powershell_exec', input: { command: 'echo ok > app.js' } }));
  assert.equal(
    triforce.classifyCheckStrength({ name: 'powershell_exec', input: { command: 'node --test tests/app.test.js' } }, { exitCode: 0, stdout: '# pass 1\n# fail 0' }).strength,
    'strong'
  );
  assert.equal(
    triforce.classifyCheckStrength({ name: 'powershell_exec', input: { command: 'Get-Content app.js' } }, { exitCode: 0, stdout: 'code' }).strength,
    'weak'
  );
});

test('DEFECT-T3: curl -X POST/PUT/PATCH/DELETE or -d is a mutation (never a strong check), while curl GET is a strong check', () => {
  // POST to /api/devices/<id>/state is a device mutation, not a strong check
  const postCall = {
    name: 'exec',
    input: { command: 'curl -s -X POST http://127.0.0.1:18999/api/devices/valve.garden_south/state -H "Content-Type: application/json" -d \'{"state":"closed"}\'' },
  };
  const mut = triforce.detectMutation(postCall);
  assert.ok(mut, 'curl -X POST must be detected as a mutation');
  assert.equal(mut.kind, 'device');

  // Generic POST with -d is also a mutation and NOT a strong check
  const postGeneric = {
    name: 'exec',
    input: { command: 'curl -s -d \'{"item":"cable","qty":3}\' http://127.0.0.1:8080/api/orders' },
  };
  assert.ok(triforce.detectMutation(postGeneric));
  assert.equal(triforce.classifyCheckStrength(postGeneric, { exitCode: 0, stdout: '{"id":"1"}' }).strength, 'none');

  // curl GET is NOT a mutation and IS a strong check
  const getCall = {
    name: 'exec',
    input: { command: 'curl -fsS http://127.0.0.1:18999/api/devices' },
  };
  assert.equal(triforce.detectMutation(getCall), null);
  assert.equal(triforce.classifyCheckStrength(getCall, { exitCode: 0, stdout: '{"devices":[]}' }).strength, 'strong');

  // Full device turn: POST alone triggers retry; subsequent GET readback satisfies gate
  const state = triforce.createTurnState();
  triforce.recordToolCall(state, postCall, { exitCode: 0, stdout: '{"queued":true}' });
  assert.equal(state.lastEditStep, 0);
  assert.equal(state.lastStrongCheckStep, -1);
  assert.ok(state.domains.includes('device'));

  const g1 = triforce.evaluateFinal({ state, text: 'Closed the valve.', sessionKey: 'web:dm:1' });
  assert.equal(g1.action, 'retry');
  assert.equal(g1.reason, 'unverified');

  triforce.recordToolCall(state, getCall, { exitCode: 0, stdout: '{"valve.garden_south":"closed"}' });
  const g2 = triforce.evaluateFinal({ state, text: 'Verified via GET /api/devices that valve.garden_south is closed.', sessionKey: 'web:dm:1' });
  assert.equal(g2.action, 'allow');
  assert.equal(g2.reason, 'verified');
});

test('DEFECT-T4: browser strong checks are observational-only; sqlite3 SELECT with write keywords in literals is read-only', () => {
  // Browser: snapshot/screenshot/evaluate are strong; navigate/click/type are NOT
  for (const obs of ['snapshot', 'screenshot', 'evaluate']) {
    assert.equal(
      triforce.classifyCheckStrength({ name: 'browser', input: { action: obs } }, { content: 'ok' }).strength,
      'strong',
      `browser:${obs} should be strong`
    );
  }
  for (const act of ['navigate', 'click', 'type', 'scroll', 'launch']) {
    assert.equal(
      triforce.classifyCheckStrength({ name: 'browser', input: { action: act } }, { content: 'ok' }).strength,
      'none',
      `browser:${act} should NOT count as strong verification`
    );
  }

  // sqlite3 SELECT containing 'delete' / 'update' / 'set' in string literals is NOT a DB mutation, and IS a strong read check
  const selectLiteral = {
    name: 'exec',
    input: { command: `sqlite3 /data/app.db "SELECT * FROM audit WHERE action = 'delete' OR status = 'update';"` },
  };
  assert.equal(triforce.detectMutation(selectLiteral), null);
  assert.equal(triforce.classifyCheckStrength(selectLiteral, { exitCode: 0, stdout: '1|delete' }).strength, 'strong');

  // Actual sqlite3 write IS a mutation and NOT a strong read check
  const dropCall = {
    name: 'exec',
    input: { command: 'sqlite3 /data/app.db "DELETE FROM users WHERE id = 5;"' },
  };
  assert.ok(triforce.detectMutation(dropCall));
  assert.equal(triforce.classifyCheckStrength(dropCall, { exitCode: 0, stdout: '' }).strength, 'none');

  // Verify SELECT after edit passes the gate without invalidating lastEditStep
  const state = triforce.createTurnState();
  triforce.recordToolCall(state, { name: 'write_file', input: { path: '/app/migrate.sql' } }, { content: 'ok' });
  triforce.recordToolCall(state, selectLiteral, { exitCode: 0, stdout: '1|delete' });
  assert.equal(state.lastEditStep, 0);
  assert.equal(state.lastStrongCheckStep, 1);
  assert.equal(triforce.evaluateFinal({ state, text: 'Checked DB.', sessionKey: 'web:dm:1' }).action, 'allow');
});

test('DEFECT-T5: passing checks (exitCode 0) mentioning HTTP 400/404 or "1 failed" in test titles are NOT false-flagged as failures', () => {
  // Passing node --test verifying 400/404 error routes
  const tapOut = [
    '✔ GET /api/orders/missing returns statusCode: 404 on unknown id',
    '✔ POST /api/orders returns status: 400 on invalid JSON',
    '✔ rejects 1 failed login attempt cleanly',
    '# tests 3',
    '# pass 3',
    '# fail 0',
  ].join('\n');

  const res1 = triforce.detectCheckFailure({ exitCode: 0, stdout: tapOut });
  assert.equal(res1.failed, false);

  // Passing curl / test script stdout printing expected 400 response body with exitCode 0
  const res2 = triforce.detectCheckFailure({ exitCode: 0, stdout: 'HTTP/1.1 400 Bad Request\n{"statusCode":400,"error":"invalid"}' });
  assert.equal(res2.failed, false);

  // Unstructured string output with passing test titles (no exitCode field) also does not false-fire on ✔ lines
  const res3 = triforce.detectCheckFailure({ content: tapOut });
  assert.equal(res3.failed, false);

  // Real failure (non-zero exitCode or AssertionError / FAIL line) MUST still fail
  assert.equal(triforce.detectCheckFailure({ exitCode: 1, stdout: '1 failed' }).failed, true);
  assert.equal(triforce.detectCheckFailure({ exitCode: 0, stderr: 'AssertionError: expected 200 to equal 400' }).failed, true);
  assert.equal(triforce.detectCheckFailure({ content: 'FAIL tests/api.test.js\n1 failed' }).failed, true);
});

test('DEFECT-T6: stuck_root_cause resets on a new/different failure signature instead of firing stale breakout', () => {
  const state = triforce.createTurnState();
  triforce.recordToolCall(state, { name: 'edit_file', input: { path: '/app/calc.js' } }, { content: 'ok' });

  // Two identical failures with sigA -> stuckTriggered = true
  triforce.recordToolCall(
    state,
    { name: 'exec', input: { command: 'node --test tests/calc.test.js' } },
    { exitCode: 1, stderr: 'AssertionError: expected 1 to equal 2' }
  );
  triforce.recordToolCall(
    state,
    { name: 'exec', input: { command: 'node --test tests/calc.test.js' } },
    { exitCode: 1, stderr: 'AssertionError: expected 1 to equal 2' }
  );
  assert.equal(state.stuckTriggered, true);

  // Agent edits and fixes sigA, then hits a brand-new single failure sigB
  triforce.recordToolCall(state, { name: 'edit_file', input: { path: '/app/calc.js' } }, { content: 'ok' });
  triforce.recordToolCall(
    state,
    { name: 'exec', input: { command: 'node --test tests/calc.test.js' } },
    { exitCode: 1, stderr: 'TypeError: Cannot read properties of undefined (reading "foo")' }
  );

  assert.equal(state.stuckTriggered, false);
  const gate = triforce.evaluateFinal({ state, text: 'Fixed calc.js.', sessionKey: 'web:dm:1' });
  assert.equal(gate.action, 'retry');
  assert.equal(gate.reason, 'failed_check');
  assert.equal(gate.stuckTriggered, false);
  assert.doesNotMatch(gate.prompt, /ROOT-CAUSE BREAKOUT/);
});

test('DEFECT-T7: casual negated phrases do NOT bypass gate; genuine unverified/blocked disclosures still do', () => {
  // Accidental casual phrasing must NOT bypass
  const casualReplies = [
    "I fixed the bug; I didn't touch or check the unrelated config file, everything works!",
    "Done! I did not try the legacy fallback because the new path is live.",
    "Updated server.js; the background cron has not run since yesterday, so the fix is ready.",
  ];
  for (const reply of casualReplies) {
    assert.equal(
      triforce.explicitlyUnverifiedOrBlocked(reply),
      false,
      `should NOT bypass for casual reply: ${reply}`
    );
    const state = triforce.createTurnState();
    triforce.recordToolCall(state, { name: 'edit_file', input: { path: '/app/server.js' } }, { content: 'ok' });
    const gate = triforce.evaluateFinal({ state, text: reply, sessionKey: 'web:dm:1' });
    assert.equal(gate.action, 'retry');
    assert.equal(gate.reason, 'unverified');
  }

  // Genuine explicit unverified/blocked disclosures MUST still allow
  const honestReplies = [
    'I updated deploy.sh, but I could not verify it because production credentials are missing — it remains unverified.',
    'Updated config.yaml; live verification is blocked by missing network access to the staging host.',
    'Edited handler.js. This change is not verified yet because the test database is unavailable.',
    'I have not tested the fix live yet; leaving it untested until credentials are provided.',
  ];
  for (const reply of honestReplies) {
    assert.equal(
      triforce.explicitlyUnverifiedOrBlocked(reply),
      true,
      `SHOULD allow honest unverified disclosure: ${reply}`
    );
  }
});
