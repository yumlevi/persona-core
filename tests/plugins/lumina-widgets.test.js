'use strict';
// The widget renderer is browser code that also loads in node (no DOM needed
// for checking and drawing: it only builds strings).
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const W = require(path.join(__dirname, '..', '..', 'src', 'static', 'scripts', 'widgets.js'));
const fixtures = require('../fixtures/widget-specs.json');

test('every handoff fixture draws as its own widget type', () => {
  for (const [name, spec] of Object.entries(fixtures)) {
    const html = W.render(JSON.stringify(spec));
    assert.ok(html.includes(`data-wtype="${spec.type}"`), `${name} did not draw as ${spec.type}`);
    assert.ok(!html.includes('w-err'), `${name} drew an error card`);
  }
});

test('bad JSON, unknown types and wrong shapes give an error card and never throw', () => {
  for (const input of ['{not json', '[]', '{"type":"gauge"}', '{"type":"line","labels":["a","b"],"series":[{"name":"x","data":[1]}]}', '{"type":"bar","items":[{"label":"a","value":"abc"}]}', '{"type":"table","columns":["a"],"rows":"no"}', '']) {
    const html = W.render(input);
    assert.ok(html.includes('w-err'), `expected an error card for ${input}`);
  }
  assert.ok(W.render(null).includes('w-err'));
});

test('markup and attribute breakouts in a spec stay inert', () => {
  const html = W.render(JSON.stringify({
    type: 'bar', title: '<img src=x onerror=alert(1)>', source: '"><script>alert(2)</script>',
    items: [{ label: '<b>x</b>', value: 3, color: 'red" onload="alert(1)' }, { label: 'y', value: 1, color: 'url(javascript:alert(1))' }],
  }));
  assert.ok(!/<img|<script|<b>/.test(html.replace(/<pre class="w-spec"[\s\S]*<\/pre>/, '')), 'raw markup reached the output');
  assert.ok(!html.includes('onload="alert'), 'an attribute was injected through a colour');
  assert.ok(!html.includes('javascript:'.concat('alert(1))"')), 'a url() colour was kept');
  assert.ok(html.includes('--c:#6ee7ff'), 'a bad colour should fall back to the palette');
  // The spec viewer shows the text escaped too.
  assert.ok(!/<pre class="w-spec"[^>]*>[\s\S]*<script/.test(html));
});

test('numbers are checked and sizes are capped', () => {
  const big = { type: 'line', labels: Array.from({ length: 501 }, (_, i) => String(i)), series: [{ name: 'a', data: Array.from({ length: 501 }, () => 1) }] };
  assert.ok(W.render(JSON.stringify(big)).includes('w-err'));
  const rows = { type: 'table', columns: ['a'], rows: Array.from({ length: 201 }, () => [1]) };
  assert.ok(W.render(JSON.stringify(rows)).includes('w-err'));
  assert.ok(W.render(JSON.stringify({ type: 'donut', items: [{ label: 'a', value: 0 }] })).includes('w-err'));
  assert.ok(W.render(JSON.stringify({ type: 'stats', items: [{ label: 'a', value: '1', spark: [1, 'x'] }] })).includes('w-err'));
});

test('a widget keeps the same id across renders, and uses the one the agent gave', () => {
  const spec = { type: 'confirm', text: 'Turn the heat up?' };
  const id = /data-wid="([^"]+)"/.exec(W.render(JSON.stringify(spec)))[1];
  assert.equal(/data-wid="([^"]+)"/.exec(W.render(JSON.stringify(spec)))[1], id);
  assert.ok(W.render(JSON.stringify({ ...spec, id: 'heat-1' })).includes('data-wid="heat-1"'));
  assert.ok(!W.render(JSON.stringify({ ...spec, id: 'a b"c' })).includes('data-wid="a b'));
});

test('an action round-trips through the message the agent receives', () => {
  const confirm = W.actionText({ kind: 'confirm', id: 'heat-1', text: 'Turn the heat up?', items: ['climate.set 22'] });
  assert.match(confirm, /^\[widget:confirm#heat-1\] Approved: Turn the heat up\? Go ahead with: climate\.set 22$/);
  assert.deepEqual(W.parseAction(confirm).kind, 'confirm');
  const entity = W.parseAction(W.actionText({ kind: 'entity', id: 'w1', entity: 'light.tv', name: 'TV backlight', to: 'off' }));
  assert.deepEqual({ kind: entity.kind, id: entity.id, entity: entity.entity, to: entity.to }, { kind: 'entity', id: 'w1', entity: 'light.tv', to: 'off' });
  assert.equal(W.parseAction('just a normal message'), null);
  assert.equal(W.parseAction('[widget:other#x] nope'), null);
});

test('plain-text form for clients that cannot draw', () => {
  const text = W.fencesToText('Before\n```widget\n' + JSON.stringify(fixtures['tower-table']) + '\n```\nAfter');
  assert.ok(!text.includes('```widget'));
  assert.ok(text.startsWith('Before\n') && text.endsWith('\nAfter'));
  assert.match(text, /\| --- \|/);
  assert.equal(W.fencesToText('```widget\n{oops\n```'), '[chart could not be shown]');
});

test('a reloaded chat gets whole widget blocks back, never half of one', () => {
  const { historyText, buildWebHistory } = require('../../src/gateways/web/chat-sessions');
  const block = '```widget\n' + JSON.stringify(fixtures['temps-line']) + '\n```';
  const reply = 'Intro\n\n' + Array(6).fill(block).join('\n\nNext:\n\n') + '\n\nEnd';
  assert.ok(reply.length > 2000, 'the fixture reply should be longer than the old cap');
  assert.equal(buildWebHistory([{ role: 'assistant', content: reply, created: 1 }])[0].text, reply);
  const cut = historyText(reply, reply.indexOf(block, 20) + 40);
  assert.equal((cut.match(/```widget/g) || []).length, 1, 'the block the cut lands in is dropped');
  assert.ok(cut.endsWith('…'));
});
