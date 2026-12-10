'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { ToolSystem } = require('../../src/tools/tools');

function logger() {
  return {
    debug() {},
    info() {},
    warn() {},
    error() {},
  };
}

function makePng(filePath) {
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64',
  );
  fs.writeFileSync(filePath, png);
}

test('analyze_image defaults and clamps VLM output to 16k tokens', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spore-analyze-media-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const imagePath = path.join(dir, 'logo.png');
  makePng(imagePath);

  const calls = [];
  const llmClient = {
    messages: {
      async create(params) {
        calls.push(params);
        return {
          content: [{ type: 'text', text: 'visible logo facts' }],
          usage: { input_tokens: 10, output_tokens: 20 },
          stop_reason: 'end_turn',
        };
      },
    },
  };
  const tools = new ToolSystem(
    { workspacePath: dir, dataDir: dir, imageVlmModel: 'test-image-vlm' },
    logger(),
    null,
    null,
    llmClient,
  );

  const defaultResult = await tools._analyzeMediaTool('image', { path: imagePath });
  assert.equal(defaultResult.analysis, 'visible logo facts');
  assert.equal(calls[0].max_tokens, 16000);

  await tools._analyzeMediaTool('image', { path: imagePath, maxTokens: 99999 });
  assert.equal(calls[1].max_tokens, 16000);
});

