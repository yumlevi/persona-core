'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const plugin = require('../../plugins/claude-code-provider');
const clientMod = require('../../plugins/claude-code-provider/lib/claude-code-client');
const relayMod = require('../../plugins/claude-code-provider/lib/admission-relay');

test('resolveNativeModel maps aliases and 1M context models cleanly', () => {
  assert.equal(clientMod.resolveNativeModel('claude-sub/sonnet'), 'claude-sonnet-5-5[1m]');
  assert.equal(clientMod.resolveNativeModel('claude-sub/opus'), 'claude-opus-5-5[1m]');
  assert.equal(clientMod.resolveNativeModel('claude-sub/haiku'), 'claude-haiku-5-5[1m]');
  assert.equal(clientMod.resolveNativeModel('claude-sub/fable'), 'claude-fable-5-2[1m]');
  assert.equal(clientMod.resolveNativeModel('claude-sub/claude-haiku-4-5'), 'claude-haiku-4-5-20251001');
  assert.equal(clientMod.resolveNativeModel('claude-sub/claude-opus-4-7'), 'claude-opus-4-7[1m]');
  assert.equal(clientMod.resolveNativeModel('claude-sub/claude-sonnet-4-6'), 'claude-sonnet-4-6');
});

test('applyClaudeSubReasoningEffort respects mandatory-thinking models', () => {
  const offOpus = plugin._test.applyClaudeSubReasoningEffort({ model: 'claude-sub/opus' }, 'claude-sub/opus', 'off');
  assert.equal(offOpus.thinking, undefined);
  assert.equal(offOpus.output_config?.effort, 'low');

  const offHaiku45 = plugin._test.applyClaudeSubReasoningEffort({ model: 'claude-sub/claude-haiku-4-5' }, 'claude-sub/claude-haiku-4-5', 'off');
  assert.deepEqual(offHaiku45.thinking, { type: 'disabled' });

  const highSonnet = plugin._test.applyClaudeSubReasoningEffort({ model: 'claude-sub/sonnet' }, 'claude-sub/sonnet', 'high');
  assert.deepEqual(highSonnet.thinking, { type: 'adaptive' });
  assert.equal(highSonnet.output_config?.effort, 'high');
});

test('buildChildEnv strips API credentials and CLAUDE_CODE_ENTRYPOINT', () => {
  const prevApi = process.env.ANTHROPIC_API_KEY;
  const prevEp = process.env.CLAUDE_CODE_ENTRYPOINT;
  process.env.ANTHROPIC_API_KEY = 'sk-ant-api03-test';
  process.env.CLAUDE_CODE_ENTRYPOINT = 'hermes-agent';
  try {
    const env = clientMod.buildChildEnv({ configDir: '/tmp/test-cc-dir', setupToken: 'sk-ant-oat01-abc' });
    assert.equal(env.ANTHROPIC_API_KEY, undefined);
    assert.equal(env.CLAUDE_CODE_ENTRYPOINT, undefined);
    assert.equal(env.CLAUDE_CONFIG_DIR, '/tmp/test-cc-dir');
    assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, 'sk-ant-oat01-abc');
    assert.equal(env.CLAUDE_CODE_MAX_RETRIES, '0');
    assert.equal(env.CLAUDE_CODE_DISABLE_CLAUDE_MDS, '1');
  } finally {
    if (prevApi === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = prevApi;
    if (prevEp === undefined) delete process.env.CLAUDE_CODE_ENTRYPOINT; else process.env.CLAUDE_CODE_ENTRYPOINT = prevEp;
  }
});

test('prepareTools and prepareHistory prefix/unprefix tool names and normalize foreign IDs', () => {
  const { manifest, wireTools, origToNative, nativeToOrig } = clientMod._prepareTools([
    { name: 'read_file', description: 'Read a file', input_schema: { type: 'object', properties: { path: { type: 'string' } }, anyOf: [] } },
  ]);
  assert.equal(manifest.length, 1);
  assert.equal(manifest[0].name, 'read_file');
  assert.equal(manifest[0].inputSchema.anyOf, undefined);
  assert.equal(wireTools[0].name, 'mcp__persona__read_file');

  const frames = clientMod._prepareHistory([
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'call:123', name: 'read_file', input: { path: '/a' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call:123', content: 'ok' }] },
  ], origToNative);

  assert.equal(frames.length, 3);
  const tu = frames[1].message.content[0];
  const tr = frames[2].message.content[0];
  assert.equal(tu.name, 'mcp__persona__read_file');
  assert.match(tu.id, /^toolu_persona_/);
  assert.equal(tr.tool_use_id, tu.id);
  assert.equal(clientMod._unprefixToolName('mcp__persona__read_file', nativeToOrig), 'read_file');
});

test('validateCredentialsPayload accepts full Windows file or bare OAuth object', () => {
  const full = plugin._test._validateCredentialsPayload(JSON.stringify({
    claudeAiOauth: { accessToken: 'sk-ant-oat01-x', refreshToken: 'sk-ant-ort01-y', expiresAt: 9999999999999 },
  }));
  assert.equal(full.claudeAiOauth.accessToken, 'sk-ant-oat01-x');

  const bare = plugin._test._validateCredentialsPayload({ accessToken: 'sk-ant-oat01-z' });
  assert.equal(bare.claudeAiOauth.accessToken, 'sk-ant-oat01-z');

  assert.throws(() => plugin._test._validateCredentialsPayload('{}'));
});

test('AdmissionRelay enforces single-request admission and captures SSE stream', async () => {
  let upstreamHits = 0;
  const fakeUpstream = http.createServer((req, res) => {
    upstreamHits += 1;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'request-id': 'req_test123',
      'anthropic-ratelimit-unified-status': 'allowed',
    });
    const events = [
      { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-sonnet-5-5', content: [], usage: { input_tokens: 10, output_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hello' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } },
      { type: 'message_stop' },
    ];
    for (const ev of events) {
      res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
    }
    res.end();
  });

  await new Promise((resolve) => fakeUpstream.listen(0, '127.0.0.1', resolve));
  const upPort = fakeUpstream.address().port;
  const relay = new relayMod.AdmissionRelay({ upstream: `http://127.0.0.1:${upPort}`, timeoutMs: 5000 });
  const relayUrl = await relay.start();

  try {
    const r1 = await fetch(relayUrl + '/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'claude-sonnet-5-5', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(r1.status, 200);
    await r1.text();
    assert.equal(relay.capture.complete, true);
    assert.equal(relay.capture.message.content[0].text, 'hello');
    assert.equal(relay.requestId, 'req_test123');

    // Second request must be denied locally without hitting upstream
    const r2 = await fetch(relayUrl + '/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'claude-sonnet-5-5', messages: [{ role: 'user', content: 'again' }] }),
    });
    assert.equal(r2.status, 400);
    const body2 = await r2.json();
    assert.equal(body2.error.message, 'PERSONA_MODEL_ADMISSION_CONSUMED');
    assert.equal(upstreamHits, 1);
    assert.equal(relay.denied, 1);
  } finally {
    await relay.close();
    await new Promise((resolve) => fakeUpstream.close(resolve));
  }
});

test('AdmissionRelay allows one 401 authentication_error retry', async () => {
  let hits = 0;
  const fakeUpstream = http.createServer((req, res) => {
    hits += 1;
    if (hits === 1) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'Token expired' } }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_2', content: [], usage: { input_tokens: 5 } } })}\n\n`);
    res.write(`data: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`);
    res.write(`data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'refreshed' } })}\n\n`);
    res.write(`data: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`);
    res.write(`data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } })}\n\n`);
    res.write(`data: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
    res.end();
  });

  await new Promise((resolve) => fakeUpstream.listen(0, '127.0.0.1', resolve));
  const relay = new relayMod.AdmissionRelay({ upstream: `http://127.0.0.1:${fakeUpstream.address().port}`, timeoutMs: 5000 });
  const relayUrl = await relay.start();

  try {
    const r1 = await fetch(relayUrl + '/v1/messages', { method: 'POST', body: '{}' });
    assert.equal(r1.status, 401);
    await r1.text();

    const r2 = await fetch(relayUrl + '/v1/messages', { method: 'POST', body: '{}' });
    assert.equal(r2.status, 200);
    await r2.text();
    assert.equal(relay.capture.complete, true);
    assert.equal(relay.capture.message.content[0].text, 'refreshed');
    assert.equal(hits, 2);
  } finally {
    await relay.close();
    await new Promise((resolve) => fakeUpstream.close(resolve));
  }
});

test('ClaudeCodeClient streams end-to-end against a mock claude binary and unprefixes tool_use', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-mock-'));
  const mockBin = path.join(tmp, 'mock-claude');
  fs.writeFileSync(mockBin, `#!/usr/bin/env node
const readline = require('readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'assistant') return;
  if (msg.shouldQuery === false) {
    process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', num_turns: 0, is_error: false }) + '\\n');
    return;
  }
  const baseUrl = process.env.ANTHROPIC_BASE_URL;
  fetch(baseUrl + '/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'claude-sonnet-5-5', messages: [msg.message] }),
  }).then(async (r) => {
    await r.text();
    process.stdout.write(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Working...' } } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_1', name: 'mcp__persona__read_file', input: {} } } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'stream_event', event: { type: 'message_stop' } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', num_turns: 1, is_error: false }) + '\\n');
  });
});
`, { mode: 0o755 });

  const fakeUpstream = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const events = [
      { type: 'message_start', message: { id: 'msg_e2e', model: 'claude-sonnet-5-5', content: [], usage: { input_tokens: 42, output_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Working...' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_1', name: 'mcp__persona__read_file', input: {} } },
      { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"path":"/tmp/x"}' } },
      { type: 'content_block_stop', index: 1 },
      { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 18 } },
      { type: 'message_stop' },
    ];
    for (const ev of events) res.write(`data: ${JSON.stringify(ev)}\n\n`);
    res.end();
  });

  await new Promise((resolve) => fakeUpstream.listen(0, '127.0.0.1', resolve));

  try {
    const client = new clientMod.ClaudeCodeClient({
      cliPath: mockBin,
      configDir: path.join(tmp, 'cfg'),
      upstream: `http://127.0.0.1:${fakeUpstream.address().port}`,
      timeoutMs: 10000,
    });

    const streamedText = [];
    const streamedTools = [];
    const stream = client.messages.stream({
      model: 'claude-sub/sonnet',
      system: 'You are helpful.',
      tools: [{ name: 'read_file', description: 'Read file', input_schema: { type: 'object', properties: { path: { type: 'string' } } } }],
      messages: [
        { role: 'user', content: 'first turn' },
        { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
        { role: 'user', content: 'read /tmp/x' },
      ],
    });
    stream.on('text', (t) => streamedText.push(t));
    stream.on('event', (ev) => {
      if (ev.type === 'content_block_start' && ev.content_block?.type === 'tool_use') {
        streamedTools.push(ev.content_block.name);
      }
    });
    const finalMsg = await stream.finalMessage();

    assert.equal(streamedText.join(''), 'Working...');
    assert.deepEqual(streamedTools, ['read_file']);
    assert.equal(finalMsg.stop_reason, 'tool_use');
    assert.equal(finalMsg.content[1].name, 'read_file');
    assert.deepEqual(finalMsg.content[1].input, { path: '/tmp/x' });
    assert.equal(finalMsg.usage.input_tokens, 42);
    assert.equal(finalMsg.usage.output_tokens, 18);
  } finally {
    await new Promise((resolve) => fakeUpstream.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('AdmissionRelay decompresses gzip-encoded SSE streams for capture while forwarding raw bytes', async () => {
  const zlib = require('zlib');
  const sseBody = [
    'event: message_start',
    'data: {"type":"message_start","message":{"id":"msg_gz","type":"message","role":"assistant","model":"claude-haiku-5-5","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":5,"output_tokens":0}}}',
    '',
    'event: content_block_start',
    'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
    '',
    'event: content_block_delta',
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}',
    '',
    'event: content_block_stop',
    'data: {"type":"content_block_stop","index":0}',
    '',
    'event: message_delta',
    'data: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":1}}',
    '',
    'event: message_stop',
    'data: {"type":"message_stop"}',
    '',
    '',
  ].join('\n');
  const gzipped = zlib.gzipSync(Buffer.from(sseBody, 'utf8'));

  const fakeUpstream = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'content-encoding': 'gzip',
        'request-id': 'req_gzip_test',
      });
      res.end(gzipped);
    });
  });
  await new Promise((resolve) => fakeUpstream.listen(0, '127.0.0.1', resolve));
  const upPort = fakeUpstream.address().port;

  const relay = new relayMod.AdmissionRelay({
    upstream: `http://127.0.0.1:${upPort}`,
    oneShot: true,
    timeoutMs: 5000,
  });
  try {
    const relayUrl = await relay.start();
    const res = await new Promise((resolve, reject) => {
      const r = http.request(`${relayUrl}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'accept-encoding': 'gzip' },
      }, (resp) => {
        const chunks = [];
        resp.on('data', (c) => chunks.push(c));
        resp.on('end', () => resolve({ status: resp.statusCode, headers: resp.headers, body: Buffer.concat(chunks) }));
      });
      r.on('error', reject);
      r.end(JSON.stringify({ model: 'claude-haiku-5-5', messages: [{ role: 'user', content: 'hi' }] }));
    });

    assert.equal(res.status, 200);
    assert.equal(res.headers['content-encoding'], 'gzip');
    assert.equal(zlib.gunzipSync(res.body).toString('utf8'), sseBody);
    assert.equal(relay.capture.complete, true);
    assert.equal(relay.capture.message.id, 'msg_gz');
    assert.equal(relay.capture.message.content[0].text, 'ok');
    assert.equal(relay.capture.message.stop_reason, 'end_turn');
  } finally {
    await relay.close();
    await new Promise((resolve) => fakeUpstream.close(resolve));
  }
});
