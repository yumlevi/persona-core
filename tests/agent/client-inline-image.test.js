'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { AgentLoop } = require('../../src/agent/loop');

// 1x1 transparent PNG.
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

function loader() {
  const self = { log: { warn() {}, info() {} } };
  self._loadInlineImageBlocks = AgentLoop.prototype._loadInlineImageBlocks.bind(self);
  self._shrinkInlineImage = AgentLoop.prototype._shrinkInlineImage?.bind(self);
  return AgentLoop.prototype._loadInlineImageData.bind(self);
}

test('image bytes from a client become an image block', async () => {
  const blocks = await loader()([{ mediaType: 'image/png', data: PNG }]);
  assert.strictEqual(blocks.length, 1);
  assert.strictEqual(blocks[0].type, 'image');
  assert.strictEqual(blocks[0].source.media_type, 'image/png');
  assert.strictEqual(blocks[0].source.data, PNG);
});

test('unsupported types and malformed data are dropped', async () => {
  const load = loader();
  assert.deepStrictEqual(await load([{ mediaType: 'image/svg+xml', data: PNG }]), []);
  assert.deepStrictEqual(await load([{ mediaType: 'image/png', data: '<not base64>' }]), []);
  assert.deepStrictEqual(await load([{ mediaType: 'image/png', data: '' }]), []);
  assert.deepStrictEqual(await load('nope'), []);
});

test('at most two images are attached', async () => {
  const one = { mediaType: 'image/png', data: PNG };
  assert.strictEqual((await loader()([one, one, one])).length, 2);
});
