'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createChatFlowHarness, textResponse, toolResponse } = require('../support/chat-flow');
const { ToolSystem } = require('../../src/tools/tools');
const { toOAIRequest } = require('../../plugins/local-oai-provider/lib/oai-compat-client');

// 1x1 red PNG
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==', 'base64');

function tmpImage(t, name = 'shot.png') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spore-view-image-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, name);
  fs.writeFileSync(file, PNG);
  return { dir, file };
}

test('view_image validates the file and hands its path to the loop', (t) => {
  const { dir, file } = tmpImage(t);
  const tools = new ToolSystem({ dataDir: dir, workspacePath: dir, sharedSkillsDir: path.join(dir, 'skills') }, { info() {}, warn() {}, error() {}, debug() {} }, null, null, null);
  const ok = tools._viewImageTool({ path: file });
  assert.equal(ok.ok, true);
  assert.equal(ok.mediaType, 'image/png');
  assert.deepEqual(ok._inlineImagePaths, [file]);

  fs.writeFileSync(path.join(dir, 'notes.txt'), 'x');
  assert.match(tools._viewImageTool({ path: path.join(dir, 'notes.txt') }).error, /Not a supported image type/);
  assert.match(tools._viewImageTool({ path: path.join(dir, 'missing.png') }).error, /Cannot read/);
  assert.match(tools._viewImageTool({ path: '/etc/shadow.png' }).error, /outside allowed paths|Access denied/);
});

test('a viewed image reaches the model next to the tool result, for this turn only', async (t) => {
  const { file } = tmpImage(t);
  const harness = createChatFlowHarness({
    tools: ['view_image'],
    toolResults: { view_image: { ok: true, path: file, note: 'attached', _inlineImagePaths: [file] } },
    script: [toolResponse('view_image', { path: file }), textResponse('It is a single red pixel.')],
  });

  const turn = await harness.send('what is in the screenshot?', { platform: 'web', trigger: 'dm' });
  assert.equal(turn.text, 'It is a single red pixel.');

  const lastMessages = turn.modelRequests[turn.modelRequests.length - 1].messages;
  const withResult = lastMessages[lastMessages.length - 1];
  assert.equal(withResult.role, 'user');
  assert.deepEqual(withResult.content.map(b => b.type), ['tool_result', 'image']);
  assert.equal(withResult.content[1].source.data, PNG.toString('base64'));
  // The path list is internal and stays out of the text the model reads.
  assert.equal(withResult.content[0].content.includes('_inlineImagePaths'), false);
  // Image bytes are never stored.
  assert.equal(JSON.stringify(turn.history).includes(PNG.toString('base64')), false);
});

test('an image does not count as its base64 length when estimating context', () => {
  const harness = createChatFlowHarness({ tools: ['view_image'], script: [textResponse('ok')] });
  const big = 'A'.repeat(1400000);
  const tokens = harness.agent._estimateMessageTokens([
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: '{"ok":true}' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: big } }] },
  ]);
  assert.ok(tokens > 500 && tokens < 5000, `expected a flat image estimate, got ${tokens}`);
});

test('for OpenAI-style providers the image follows the tool message as a user message', () => {
  const body = toOAIRequest({
    model: 'anthropic/claude-opus-5.5',
    messages: [
      { role: 'user', content: 'look at it' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'view_image', input: { path: '/x.png' } }] },
      { role: 'user', content: [
        { type: 'tool_result', tool_use_id: 't1', content: '{"ok":true}' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } },
      ] },
    ],
  });
  assert.deepEqual(body.messages.map(m => m.role), ['user', 'assistant', 'tool', 'user']);
  assert.equal(body.messages[3].content[1].image_url.url, 'data:image/png;base64,QUJD');
});

test('CLI worker _runWorkerTool runs view_image on server for workspace uploads and forwards client paths to CLI bridge', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spore-worker-viewimg-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const uploadsDir = path.join(dir, 'uploads');
  fs.mkdirSync(uploadsDir, { recursive: true });
  const uploadFile = path.join(uploadsDir, 'quickbar.png');
  fs.writeFileSync(uploadFile, PNG);

  const tools = new ToolSystem(
    { dataDir: dir, workspacePath: dir, sharedSkillsDir: path.join(dir, 'skills') },
    { info() {}, warn() {}, error() {}, debug() {} },
    null,
    null,
    null
  );

  const bridgeCalls = [];
  tools._cliToolBridge = async (channelId, name, input) => {
    bridgeCalls.push({ channelId, name, input });
    return { ok: true, fromClientBridge: true, path: input.path };
  };

  const taskEntry = { taskId: 't1', status: 'running', platform: 'cli', channelId: 'cli:devuser@proj', projectContext: { localTools: ['view_image'] } };

  // Absolute server upload path runs locally on server
  const absRes = await tools._runWorkerTool(taskEntry, { id: 'b1', name: 'view_image', input: { path: uploadFile } }, {});
  assert.equal(absRes.ok, true);
  assert.deepEqual(absRes._inlineImagePaths, [uploadFile]);
  assert.equal(bridgeCalls.length, 0);

  // Relative uploads/... path runs locally on server
  const relRes = await tools._runWorkerTool(taskEntry, { id: 'b2', name: 'view_image', input: { path: 'uploads/quickbar.png' } }, {});
  assert.equal(relRes.ok, true);
  assert.deepEqual(relRes._inlineImagePaths, [uploadFile]);
  assert.equal(bridgeCalls.length, 0);

  // Arbitrary client-local path still forwards through CLI bridge
  const localRes = await tools._runWorkerTool(taskEntry, { id: 'b3', name: 'view_image', input: { path: 'C:\\Code\\proj\\shot.png' } }, {});
  assert.equal(localRes.fromClientBridge, true);
  assert.equal(bridgeCalls.length, 1);
  assert.equal(bridgeCalls[0].input.path, 'C:\\Code\\proj\\shot.png');
});

test('loop loads _inlineImagePaths when onToolExecute returns null fallback in a CLI session', async (t) => {
  const { file } = tmpImage(t, 'server-upload.png');
  const harness = createChatFlowHarness({
    tools: ['view_image'],
    toolResults: { view_image: { ok: true, path: file, note: 'attached', _inlineImagePaths: [file] } },
    script: [toolResponse('view_image', { path: file }), textResponse('Saw the server upload image in CLI.')],
  });

  const turn = await harness.send('inspect upload', {
    platform: 'cli',
    trigger: 'dm',
    onToolExecute: async () => null,
  });
  assert.equal(turn.text, 'Saw the server upload image in CLI.');
  const lastMessages = turn.modelRequests[turn.modelRequests.length - 1].messages;
  const withResult = lastMessages[lastMessages.length - 1];
  assert.deepEqual(withResult.content.map(b => b.type), ['tool_result', 'image']);
  assert.equal(withResult.content[1].source.data, PNG.toString('base64'));
});
