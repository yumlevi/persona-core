'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { extractSpokenReply, stripSpokenTags } = require('../../src/voice/spoken');

test('extractSpokenReply separates display markdown and conversational <spoken> tag', () => {
  const raw = [
    '### Updated config',
    '- Edited `/app/plugins/elevenlabs/index.js`',
    '- Ran `node --test` (12/12 passing)',
    '',
    '<spoken>Done — I updated the ElevenLabs config and all twelve tests passed.</spoken>',
  ].join('\n');

  const out = extractSpokenReply(raw);
  assert.equal(out.hasSpokenTag, true);
  assert.equal(out.spokenText, 'Done — I updated the ElevenLabs config and all twelve tests passed.');
  assert.ok(out.displayText.includes('### Updated config'));
  assert.ok(!out.displayText.includes('<spoken>'));
  assert.ok(!out.displayText.includes('</spoken>'));
});

test('stripSpokenTags hides incomplete trailing <spoken> tags only while streaming', () => {
  const partial = 'All set.\n\n<spoken>Everything is updated and';
  assert.equal(stripSpokenTags(partial, { streaming: true }), 'All set.');
  // Completed messages with an unclosed literal mention must not truncate the rest
  assert.equal(stripSpokenTags(partial), partial);
});

test('inline code and fenced code mentions of <spoken> are never stripped or truncated', () => {
  const prose = [
    '- Append a concise, natural `<spoken>...</spoken>` block at the end.',
    '- `<spoken>` tags are stripped during streaming and history reload.',
    '',
    '```xml',
    '<spoken>Example inside a code fence</spoken>',
    '```',
    '',
    '<spoken>Done — fixed the spoken tag parser so code mentions stay intact.</spoken>',
  ].join('\n');

  const out = extractSpokenReply(prose);
  assert.equal(out.hasSpokenTag, true);
  assert.equal(out.spokenText, 'Done — fixed the spoken tag parser so code mentions stay intact.');
  assert.ok(out.displayText.includes('`<spoken>...</spoken>`'));
  assert.ok(out.displayText.includes('`<spoken>` tags are stripped'));
  assert.ok(out.displayText.includes('<spoken>Example inside a code fence</spoken>'));
  assert.ok(!out.displayText.includes('Done — fixed the spoken tag parser'));
});

test('extractSpokenReply falls back safely when no tag or only a tag is present', () => {
  const plain = extractSpokenReply('Just a normal reply.');
  assert.equal(plain.hasSpokenTag, false);
  assert.equal(plain.spokenText, null);
  assert.equal(plain.displayText, 'Just a normal reply.');

  const onlyTag = extractSpokenReply('<spoken>Only spoken text here.</spoken>');
  assert.equal(onlyTag.hasSpokenTag, true);
  assert.equal(onlyTag.spokenText, 'Only spoken text here.');
  assert.equal(onlyTag.displayText, 'Only spoken text here.');
});
