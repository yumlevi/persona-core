'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');

// Exercise the actual settings markup and composer, entirely offline. No boot,
// account, network connection, credentials or running Persona instance required.
const repoRoot = path.resolve(__dirname, '../..');
const staticRoot = fs.existsSync(path.join(repoRoot, 'src/static/graph-viewer.html'))
  ? path.join(repoRoot, 'src/static')
  : path.join(repoRoot, 'static');
const shell = fs.readFileSync(path.join(staticRoot, 'graph-viewer.html'), 'utf8').replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
const MAIN = 'web:control-panel', OTHER = 'web:chat:abcdef';
const SUB_USER = 'alice';
let browser;
before(async () => { browser = await chromium.launch(); });
after(async () => { await browser?.close(); });

async function fixture(t, user = SUB_USER) {
  const page = await browser.newPage({ reducedMotion: 'reduce' });
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  t.after(async () => { await page.close(); assert.deepEqual(errors, []); });
  const state = { installed: true, signedIn: false, pending: false, models: [], limits: [] };
  const approval = { url: 'https://auth.openai.com/codex/device', userCode: 'TEST-1234' };
  const requests = [];
  const registered = [{ name: 'vendor', configuredInWork: true }];
  // The subscription is private; a saved ref may not be in registered providers.
  const settings = { models: { normal: { raw: 'vendor/personal-model' } }, providers: { registered } };
  const work = { models: { normal: 'vendor/work-model' } };
  const presets = new Map();
  await page.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin !== 'https://persona.test') return route.abort();
    const p = url.pathname;
    if (p === '/graph') return route.fulfill({ body: shell, contentType: 'text/html' });
    if (/^\/styles\/[\w-]+\.css$/.test(p)) return route.fulfill({ path: path.join(staticRoot, p) });
    if (!p.startsWith('/api/')) return route.abort();
    requests.push([req.method(), p, req.postData()]);
    let json = {};
    if (p === '/api/settings') {
      json = settings;
      if (req.method() === 'PATCH') {
        for (const [key, raw] of Object.entries(req.postDataJSON().patch)) {
          if (key.startsWith('models.')) settings.models[key.slice(7)] = { raw };
        }
        json = { ok: true, settings };
      }
    }
    if (p === '/api/profiles/work') {
      if (req.method() === 'PUT') Object.assign(work, req.postDataJSON());
      json = { ok: true, profile: work, registeredProviders: registered,
        availableModels: [{ provider: 'vendor', modelId: 'work-model' }], routingPresets: [...presets.values()] };
    }
    if (p === '/api/models/library') json = { entries: [] };
    if (p === '/api/models/routing-presets') json = { presets: [...presets.keys()].map(name => ({ name })) };
    if (p.startsWith('/api/models/routing-presets/')) {
      const name = decodeURIComponent(p.split('/')[4]);
      if (req.method() === 'PUT') presets.set(name, { name, ...req.postDataJSON() });
      json = presets.get(name);
      if (p.endsWith('/apply')) {
        if (req.postData() && req.postDataJSON().profile === 'work') Object.assign(work, { routingPreset: name, models: {} });
        else settings.models = json.config.models;
        json = { ok: true };
      }
    }
    if (p.startsWith('/api/plugins/codex-sub/')) {
      switch (p.split('/').pop()) {
        case 'status': json = state; break;
        case 'login': state.pending = true; json = approval; break;
        case 'cancel': state.pending = false; break;
        case 'logout': state.signedIn = false; break;
      }
    }
    return route.fulfill({ json });
  });
  const reload = async () => {
    await page.goto('https://persona.test/graph');
    await page.evaluate(({ name, allowed }) => {
      Object.assign(window, { _authenticated: true, _userRole: 'creator', _currentUserName: name, _chatgptSubAllowed: allowed, framesSent: [],
        authHeaders: () => ({}), closeToolsSubmenus() {}, updateErBadge() {}, toast() {} });
      window.WebSocket = class { readyState = 1; send(data) { framesSent.push(JSON.parse(data)); } };
      window._ws = new WebSocket();
    }, { name: user, allowed: user === SUB_USER });
    for (const script of ['model-library', 'core', 'settings', 'lumina', 'work-profile', 'routing-presets']) {
      await page.addScriptTag({ path: path.join(staticRoot, `scripts/${script}.js`) });
    }
    await page.addScriptTag({ path: path.join(repoRoot, 'plugins/codex-sub/static/panel.js') });
    await page.evaluate(() => document.getElementById('app').classList.remove('hidden'));
  };
  await reload();
  const open = async () => {
    await page.locator('.lu-nav-btn[data-nav=settings]').click();
    await page.locator('#lu-settings-rail [data-cat=models]').click();
  };
  const close = () => page.evaluate(() => closeSettingsPanel());
  const card = page.locator('#chatgpt-sub-card');
  const click = text => card.getByRole('button', { name: text, exact: true }).click();
  // Nothing in this flow may ever persist a chatgpt-sub entry to the model library.
  const libraryWrites = () => requests.filter(([method, p]) => p.startsWith('/api/models/library') && method !== 'GET');
  const extras = () => page.evaluate(() => window.ModelLibrary.getExtraEntries());
  return { page, state, approval, requests, open, close, card, click, libraryWrites, extras,
    reload, work, settings, registered, presets };
}

test('Providers: private device approval, refresh, limits and explicit logout', async t => {
  const { page, state, approval, requests, open, card, click, libraryWrites, registered } = await fixture(t);
  registered.push({ name: 'chatgpt-sub' });
  await open();
  await click('Sign in with ChatGPT');
  await card.getByText(approval.userCode).waitFor();
  const link = card.locator('a');
  assert.equal(await link.getAttribute('href'), approval.url);
  assert.equal(await link.getAttribute('rel'), 'noopener noreferrer');
  assert.equal(await link.getAttribute('target'), '_blank');
  assert.equal(await card.locator('input,textarea').count(), 0);
  await page.locator('[data-wp-provider="vendor"]').waitFor({ state: 'attached' });
  assert.equal(await page.locator('[data-wp-provider="chatgpt-sub"],[data-provider-form="chatgpt-sub"]').count(), 0);
  await click('Refresh status');
  await card.getByText('Waiting for approval').waitFor();
  assert.equal(await card.locator('code').count(), 1);
  Object.assign(state, { signedIn: true, pending: false, models: [{ id: 'gpt-1', label: '<img src=x>' }],
    limits: [{ label: '<b>Weekly</b>', remainingPercent: 0, resetAt: '2026-12-15T11:00:00Z' }] });
  await click('Refresh status');
  await card.getByText('Signed in', { exact: true }).waitFor();
  assert.match(await card.innerText(), /<b>Weekly<\/b>: 0% remaining · resets/);
  assert.equal(await card.locator('a,code,img,b').count(), 0);
  assert.doesNotMatch(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage])), /TEST-1234|auth.openai.com/);
  await click('Sign out');
  await card.getByText('Not signed in').waitFor();
  assert.deepEqual(requests.filter(([method]) => method !== 'GET'), [
    ['POST', '/api/plugins/codex-sub/login', '{}'], ['POST', '/api/plugins/codex-sub/logout', '{}'],
  ]);
  assert.deepEqual(libraryWrites(), []);
});

test('Rejects unsafe approval destinations, cancels, and forgets the code when dismissed', async t => {
  const { page, state, approval, open, card, click } = await fixture(t);
  await open();
  const valid = approval.url;
  for (const url of ['https://auth.openai.com@evil.test/device', 'javascript:alert(1)', valid + '?next=evil']) {
    approval.url = url;
    await click('Sign in with ChatGPT');
    await card.getByText(/Invalid approval/).waitFor();
    assert.equal(await card.locator('a,code').count(), 0);
    await click('Cancel sign-in');
  }
  approval.url = valid;
  await click('Sign in with ChatGPT');
  await card.getByText(approval.userCode).waitFor();
  await page.locator('#lu-settings-rail [data-cat=general]').click();
  assert.equal(await card.count(), 0);
  await page.locator('#lu-settings-rail [data-cat=models]').click();
  await card.getByText('Waiting for approval').waitFor();
  assert.equal(await card.locator('a,code').count(), 0);
  state.installed = false;
  await click('Cancel sign-in');
  await card.getByText(/unavailable on this server/).waitFor();
});

// The subscription is an ordinary Settings model: it is offered in the model
// comboboxes while signed in, a pick saves as models.<tier> = chatgpt-sub/<slug>,
// a routing preset captures provider + slug, and nothing reaches the library.
test('Settings model selector offers the signed-in ChatGPT models and saves them as an ordinary model', async t => {
  const { page, state, requests, open, card, click, libraryWrites, extras } = await fixture(t);
  Object.assign(state, { signedIn: true, models: [{ id: 'gpt-1', label: 'Example GPT' },
    { id: 'other/bad' }, { id: 'gpt-2', label: '<img src=x>' }] });
  await open();
  // Only the two well-formed ids are offered, in memory.
  await page.waitForFunction(() => window.ModelLibrary.getExtraEntries().length === 2);
  assert.deepEqual((await extras()).map(e => [e.provider, e.modelId, e.enabled]),
    [['chatgpt-sub', 'gpt-1', true], ['chatgpt-sub', 'gpt-2', true]]);

  // Full per-tier rows live behind the Advanced switch.
  await page.locator('#lu-settings-adv-toggle').click();
  const row = page.locator('.settings-model-row:has(#settings-model-normal-provider)');
  const trigger = row.locator('.ml-combobox-trigger');
  await trigger.waitFor();
  await trigger.click();
  await row.locator('.ml-combobox-item').first().waitFor();
  assert.equal(await row.locator('.ml-combobox-group-head', { hasText: 'chatgpt-sub' }).count(), 1);
  const offered = (await row.locator('.ml-combobox-item').allInnerTexts()).join('|');
  assert.match(offered, /gpt-1/);
  assert.match(offered, /gpt-2/);
  assert.doesNotMatch(offered, /other\/bad/);

  await row.locator('.ml-combobox-item', { hasText: 'gpt-1' }).first().click();
  assert.equal(await page.locator('#settings-model-normal-provider').inputValue(), 'chatgpt-sub');
  assert.equal(await page.locator('#settings-model-normal-name').inputValue(), 'gpt-1');

  // Save: the tier becomes an ordinary model string.
  await page.evaluate(() => saveSettingsPanel());
  const saved = requests.filter(([method, p]) => method === 'PATCH' && p === '/api/settings');
  assert.equal(saved.length, 1);
  assert.equal(JSON.parse(saved[0][2]).patch['models.normal'], 'chatgpt-sub/gpt-1');

  // A routing preset captures the provider and the slug.
  const config = await page.evaluate(() => _collectCurrentConfig());
  assert.equal(config.models.normal.provider, 'chatgpt-sub');
  assert.equal(config.models.normal.model, 'gpt-1');

  // The generic API-key form is still never rendered.
  assert.equal(await page.locator('[data-provider-form="chatgpt-sub"],[data-wp-provider="chatgpt-sub"]').count(), 0);
  // Injected entries are memory only.
  assert.deepEqual(libraryWrites(), []);

  // Signing out removes them from the selector without rewriting the saved tier.
  await click('Sign out');
  await page.waitForFunction(() => window.ModelLibrary.getExtraEntries().length === 0);
  await trigger.click();
  assert.doesNotMatch((await row.locator('.ml-combobox-item').allInnerTexts()).join('|'), /gpt-1|gpt-2/);
  assert.equal(await page.locator('#settings-model-normal-provider').inputValue(), 'chatgpt-sub');
  assert.deepEqual(libraryWrites(), []);
});

// The composer holds what Settings picked: no per-chat ChatGPT section, no pin
// frame, and nothing a server frame says about a chat's model changes the chip.
test('Composer offers presets only: no per-chat ChatGPT picker and no model on any frame', async t => {
  const { page, state } = await fixture(t);
  Object.assign(state, { signedIn: true, models: [{ id: 'gpt-1', label: 'Example GPT' }] });
  const chip = page.locator('#lu-model'), menu = page.locator('#lu-model-menu');
  const reply = frame => page.evaluate(f => window._onWsMessage(f), frame);
  const frames = () => page.evaluate(() => framesSent);

  await page.evaluate(id => Lumina.openChat(id), MAIN);
  await chip.click();
  await menu.locator('[data-settings]').waitFor();
  assert.doesNotMatch(await menu.innerText(), /ChatGPT|Example GPT/);
  await chip.click();

  // A chat list that still carries per-chat model fields changes nothing here.
  await reply({ type: 'webchat:list', mainModel: 'chatgpt-sub/gpt-1',
    chats: [{ sessionId: OTHER, title: 'Other chat', messages: 3, model: 'chatgpt-sub/gpt-1' }] });
  await page.evaluate(id => Lumina.openChat(id), OTHER);
  assert.doesNotMatch(await chip.innerText(), /ChatGPT|Example GPT/);
  await reply({ type: 'webchat:model', sessionId: OTHER, model: 'chatgpt-sub/gpt-1' });
  assert.doesNotMatch(await chip.innerText(), /ChatGPT|Example GPT/);
  assert.match(await chip.innerText(), /personal-model/);

  // Chat frames carry the open chat's id and no model override.
  await page.evaluate(() => _ws.send(JSON.stringify({ type: 'chat', content: 'fixture only' })));
  await page.evaluate(id => Lumina.openChat(id), MAIN);
  await page.evaluate(() => _ws.send(JSON.stringify({ type: 'chat', content: 'fixture only' })));
  const sent = await frames();
  assert.deepEqual(sent.filter(f => f.type === 'chat').map(f => f.sessionId), [OTHER, undefined]);
  assert.equal(sent.some(f => f.type === 'webchat:model'), false);
  assert.equal(sent.some(f => 'model' in f), false);
});

test('Other creators see neither the card nor model choices and make no account requests', async t => {
  const { page, requests, open, close, card, extras } = await fixture(t, 'another');
  await open();
  assert.equal(await card.count(), 0);
  await close();
  await page.locator('#lu-model').click();
  await page.locator('#lu-model-menu [data-settings]').waitFor();
  assert.doesNotMatch(await page.locator('#lu-model-menu').innerText(), /ChatGPT/);
  assert.deepEqual(await extras(), []);
  assert.equal(requests.some(([, p]) => p.includes('codex-sub')), false);
});
