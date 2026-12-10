'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { buildProjectContextSection } = require('../../plugins/spore-code/index.js')._test;

const base = { cwd: 'C:\\work\\app', project: 'app', os: 'windows', arch: 'x64' };

test('a client that renders images is told how to show one', () => {
  const text = buildProjectContextSection({}, { platform: 'cli', projectContext: { ...base, display: { inlineImages: true } } });
  assert.match(String(text), /Showing images/);
  assert.match(String(text), /Do not open a browser/);
});

test('a text-only client gets no image instructions', () => {
  const text = buildProjectContextSection({}, { platform: 'cli', projectContext: base });
  assert.doesNotMatch(String(text), /Showing images/);
});
