'use strict';

// Browser-only test. All requests are intercepted, including static assets.
// Run with Playwright's Chromium installed: node --test tests/vault/ui.test.js
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { chromium } = require('playwright-core');
const staticDir = path.resolve(__dirname, '../../static');
const appRoot = fs.existsSync(staticDir) ? staticDir : path.resolve(__dirname, '../../src/static');
const endpoint = '/persona/api/settings/credentials';
const service = 'https://example.test';
const dummy = 'dummy-value-not-for-output';
const name = 'EXAMPLE_KEY';

test('native Settings → Credentials', { skip: !fs.existsSync(chromium.executablePath()) && 'Chromium not installed' }, async t => {
  const browser = await chromium.launch({ args: ['--disable-webgl'] });
  t.after(() => browser.close());

  async function open(role = 'creator', phone = false, standalone = true, viaMobile = false) {
    const page = await browser.newPage({ viewport: phone ? { width: 390, height: 844 } : { width: 1330, height: 880 }, reducedMotion: 'reduce' });
    page.setDefaultTimeout(3000);
    const state = { page, writes: [], reads: 0, entries: [], fail: false, leaked: false };
    page.on('console', msg => { if (msg.text().includes(dummy)) state.leaked = true; });
    const errors = [];
    page.on('pageerror', error => errors.push(error.name));
    t.after(() => assert.deepEqual(errors, []));
    const versions = [];
    await page.route('**/*', async route => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.origin !== 'https://persona.test') return route.abort();
      const p = url.pathname;
      if (p === '/persona/graph') return route.fulfill({ path: path.join(appRoot, 'graph-viewer.html') });
      if (p === '/persona/mobile') return route.fulfill({ path: path.join(appRoot, 'mobile-viewer.html') });
      if (p === '/persona/scripts/settings-credentials.js') versions.push(url.searchParams.get('v'));
      if (p === endpoint) {
        if (req.method() === 'GET') {
          state.reads++;
          if (state.denyRead) return route.fulfill({ status: 403, json: { ok: false } });
          return route.fulfill({ json: { ok: true, standalone, entries: state.entries } });
        }
        const data = req.postDataJSON();
        state.writes.push({ method: req.method(), data });
        if (state.fail) return route.fulfill({ status: 400, json: { ok: false, error: dummy } });
        if (req.method() === 'DELETE') {
          state.entries = state.entries.filter(e => e.name !== data.name);
        } else if (req.method() === 'PATCH') {
          state.entries = state.entries.map(e => e.name === data.name
            ? {
                ...e,
                origin: data.origin ?? e.origin,
                authHeader: data.authHeader ?? e.authHeader,
                authPrefix: data.authPrefix ?? e.authPrefix,
                updatedAt: 1720000001000,
              }
            : e);
        } else {
          const entry = {
            name: data.name,
            origin: data.origin,
            authHeader: data.authHeader,
            authPrefix: data.authPrefix,
            updatedAt: 1720000000000,
            value: dummy,
          };
          const idx = state.entries.findIndex(e => e.name === data.name);
          if (idx >= 0) state.entries[idx] = entry;
          else state.entries.push(entry);
        }
        return route.fulfill({ json: { ok: true } });
      }
      if (req.postData()?.includes(dummy)) state.leaked = true;
      if (p.startsWith('/persona/api/')) return route.fulfill({ json: {} });
      // No boot, remote plugins, WebSockets or third-party dependencies.
      if (/^\/persona\/(styles|fonts)\/[\w.-]+$/.test(p) || /^\/persona\/scripts\/(core|auth|tools-menu|graph-picker|settings|settings-credentials|lumina|mobile-shell|model-library)\.js$/.test(p)) {
        return route.fulfill({ path: path.join(appRoot, p.slice('/persona/'.length)) });
      }
      return route.fulfill({ body: '' });
    });
    if (viaMobile) {
      await page.goto('https://persona.test/persona/mobile');
      await page.click('#m-tab-bar [data-m-view="settings"]');
      await page.click('#m-settings-view .m-cta-link');
      await page.waitForURL('https://persona.test/persona/graph');
      assert.equal(versions.length, 2);
      assert.equal(versions[0], '261213-any-origin');
      assert.equal(versions[1], '261213-any-origin');
    } else {
      await page.goto('https://persona.test/persona/graph');
      assert.equal(versions.length, 1);
      assert.equal(versions[0], '261213-any-origin');
    }
    await page.evaluate(role => {
      _userRole = role;
      window.authHeaders = () => ({});
      window.toast = () => {};
      document.getElementById('app').classList.remove('hidden');
    }, role);
    if (phone) await page.click('#lu-expand');
    await page.click(phone ? '#lu-mob-sb-user' : '.lu-nav-btn[data-nav="settings"]');
    await page.waitForSelector('#lu-settings-rail .lu-sr-btn');
    return state;
  }
  const category = '#lu-settings-rail [data-cat="credentials"]';
  const checkPrivate = async (state, expected = '') => {
    const { page } = state;
    assert.ok(await page.inputValue('#credential-value') === expected, 'unexpected masked field state');
    assert.equal((await page.content()).includes(dummy), false);
    assert.equal(await page.evaluate(v => JSON.stringify([localStorage, sessionStorage]).includes(v), dummy), false);
    assert.equal(state.leaked, false);
  };
  for (const phone of [false, true]) {
    await t.test(`${phone ? 'mobile link to phone' : 'desktop'}: correct the name and save with no origin`, async () => {
      const state = await open('creator', phone, true, phone);
      const { page, writes } = state;
      await page.click(category);
      await page.click('#credential-add');
      assert.equal(await page.isVisible('#settings-save-btn'), false);
      await page.fill('#credential-name', 'lowercase');
      await page.fill('#credential-value', dummy);
      const save = page.getByRole('button', { name: 'Save credential', exact: true });
      await save.click();
      await page.getByText(/Use uppercase letters/).waitFor();
      assert.equal(writes.length, 0);
      await checkPrivate(state, dummy);
      await page.fill('#credential-name', name);
      assert.ok(await save.evaluate(button => {
        const form = document.getElementById('credential-form');
        const origin = document.getElementById('credential-origin');
        return button.form === form && button.type === 'submit' && !button.disabled &&
          !form.parentElement.closest('form') && !form.querySelector('form') &&
          !origin.required && origin.value === '' && form.checkValidity();
      }));
      await save.click();
      await page.getByText('Any HTTPS origin', { exact: true }).waitFor();
      assert.equal(writes.length, 1);
      assert.equal(writes[0].method, 'PUT');
      assert.equal(writes[0].data.name, name);
      assert.equal(writes[0].data.origin, '');
      assert.equal(writes[0].data.authHeader, 'authorization');
      assert.equal(writes[0].data.authPrefix, 'Bearer');
      assert.ok(writes[0].data.value === dummy);
      await checkPrivate(state);
      await page.close();
    });
  }
  await t.test('desktop Simple and Advanced: add, replace, delete, no secret readback', async () => {
    const state = await open();
    const { page, writes } = state;
    assert.equal(state.reads, 0);
    await page.click(category);
    await page.click('#credential-add');
    assert.equal(await page.getAttribute('#credential-value', 'type'), 'password');
    await page.fill('#credential-name', name);
    await page.fill('#credential-origin', service);
    await page.fill('#credential-value', dummy);
    await page.click('#credential-submit');
    await page.waitForSelector('.credential-row');
    assert.deepEqual(writes, [{
      method: 'PUT',
      data: { name, value: dummy, origin: service, authHeader: 'authorization', authPrefix: 'Bearer' },
    }]);
    await checkPrivate(state);
    await page.click('#lu-settings-adv-toggle');
    await page.click(category);
    await page.getByRole('button', { name: 'Replace ' + name }).click();
    await checkPrivate(state);
    await page.fill('#credential-value', dummy);
    page.once('dialog', d => d.dismiss());
    await page.click('#credential-submit');
    await checkPrivate(state);
    assert.equal(writes.length, 1);
    await page.fill('#credential-value', 'second-dummy');
    page.once('dialog', d => d.accept());
    await page.click('#credential-submit');
    const del = page.getByRole('button', { name: 'Delete ' + name });
    await del.waitFor();
    assert.deepEqual(writes[1], {
      method: 'PUT',
      data: { name, origin: service, authHeader: 'authorization', authPrefix: 'Bearer', value: 'second-dummy' },
    });
    page.once('dialog', d => d.dismiss());
    await del.click();
    assert.equal(writes.length, 2);
    page.once('dialog', d => d.accept());
    await del.click();
    await page.getByText('No credentials saved yet.').waitFor();
    assert.deepEqual(writes[2], { method: 'DELETE', data: { name } });
    assert.equal(state.reads, 4);
    await page.click('#credential-add');
    await page.fill('#credential-name', name);
    await page.fill('#credential-value', dummy);
    await page.click('#credential-submit');
    await page.getByText('Any HTTPS origin', { exact: true }).waitFor();
    assert.equal(writes[3].data.origin, '');
    await page.click('#credential-add');
    await page.fill('#credential-value', dummy);
    await page.click('[data-cat="models"]');
    await checkPrivate(state);
    await page.fill('#settings-search', 'credentials');
    await page.click('#credential-add');
    await page.fill('#credential-value', dummy);
    await page.click('.lu-nav-btn[data-nav="chat"]');
    await checkPrivate(state);
    await page.close();
  });
  await t.test('auth schemes (Key, Custom header) and metadata-only Edit (PATCH without re-entering secret)', async () => {
    const state = await open();
    const { page, writes } = state;
    await page.click(category);

    // 1. Add credential with Key scheme (e.g. fal.ai)
    await page.click('#credential-add');
    assert.equal(await page.isVisible('#credential-auth-custom'), false);
    await page.fill('#credential-name', 'FAL_KEY');
    await page.fill('#credential-origin', 'https://queue.fal.run');
    await page.selectOption('#credential-auth-mode', 'key');
    assert.equal(await page.isVisible('#credential-auth-custom'), false);
    await page.fill('#credential-value', dummy);
    await page.click('#credential-submit');
    await page.getByText('Authorization: Key', { exact: true }).waitFor();
    assert.deepEqual(writes[0], {
      method: 'PUT',
      data: {
        name: 'FAL_KEY',
        origin: 'https://queue.fal.run',
        authHeader: 'authorization',
        authPrefix: 'Key',
        value: dummy,
      },
    });
    await checkPrivate(state);

    // 2. Add credential with Custom header (xi-api-key, blank prefix) + client-side validation
    await page.click('#credential-add');
    await page.fill('#credential-name', 'ELEVENLABS_KEY');
    await page.fill('#credential-origin', 'https://api.elevenlabs.io');
    await page.selectOption('#credential-auth-mode', 'custom');
    assert.equal(await page.isVisible('#credential-auth-custom'), true);
    await page.fill('#credential-value', dummy);

    // Invalid header name
    await page.fill('#credential-auth-header', 'bad header!');
    await page.click('#credential-submit');
    await page.getByText(/valid HTTP header name/i).waitFor();
    assert.equal(writes.length, 1);
    await checkPrivate(state, dummy);

    // Forbidden header name
    await page.fill('#credential-auth-header', 'Host');
    await page.click('#credential-submit');
    await page.getByText(/reserved/i).waitFor();
    assert.equal(writes.length, 1);
    await checkPrivate(state, dummy);

    // Invalid prefix
    await page.fill('#credential-auth-header', 'xi-api-key');
    await page.fill('#credential-auth-prefix', 'bad prefix!');
    await page.click('#credential-submit');
    await page.getByText(/Header prefix may only contain/i).waitFor();
    assert.equal(writes.length, 1);
    await checkPrivate(state, dummy);

    // Valid custom header with blank prefix
    await page.fill('#credential-auth-prefix', '');
    await page.click('#credential-submit');
    await page.getByText('xi-api-key (raw)', { exact: true }).waitFor();
    assert.deepEqual(writes[1], {
      method: 'PUT',
      data: {
        name: 'ELEVENLABS_KEY',
        origin: 'https://api.elevenlabs.io',
        authHeader: 'xi-api-key',
        authPrefix: '',
        value: dummy,
      },
    });
    await checkPrivate(state);

    // 3. Add a storage-only credential, then click Edit (PATCH without re-entering secret)
    await page.click('#credential-add');
    await page.fill('#credential-name', 'STORAGE_KEY');
    await page.fill('#credential-value', dummy);
    await page.click('#credential-submit');
    await page.getByText('Any HTTPS origin', { exact: true }).waitFor();
    assert.equal(writes.length, 3);

    await page.getByRole('button', { name: 'Edit STORAGE_KEY' }).click();
    assert.equal(await page.isVisible('#credential-secret-group'), false);
    assert.equal(await page.locator('#credential-value').evaluate(el => el.required), false);
    assert.equal(await page.locator('#credential-name').evaluate(el => el.readOnly), true);
    assert.equal(await page.textContent('#credential-submit'), 'Save settings');
    await page.fill('#credential-origin', 'https://fal.run');
    await page.selectOption('#credential-auth-mode', 'key');
    // No confirm dialog should be triggered for metadata-only Edit
    let sawDialog = false;
    const onDialog = d => { sawDialog = true; d.dismiss(); };
    page.on('dialog', onDialog);
    await page.click('#credential-submit');
    await page.getByText('https://fal.run', { exact: true }).waitFor();
    page.off('dialog', onDialog);
    assert.equal(sawDialog, false);
    assert.equal(writes.length, 4);
    assert.equal(writes[3].method, 'PATCH');
    assert.deepEqual(writes[3].data, {
      name: 'STORAGE_KEY',
      origin: 'https://fal.run',
      authHeader: 'authorization',
      authPrefix: 'Key',
    });
    assert.equal('value' in writes[3].data, false);
    await checkPrivate(state);

    // Verify Edit prefills custom header properly
    await page.getByRole('button', { name: 'Edit ELEVENLABS_KEY' }).click();
    assert.equal(await page.inputValue('#credential-auth-mode'), 'custom');
    assert.equal(await page.isVisible('#credential-auth-custom'), true);
    assert.equal(await page.inputValue('#credential-auth-header'), 'xi-api-key');
    assert.equal(await page.inputValue('#credential-auth-prefix'), '');
    await page.click('#credential-cancel');
    await page.close();
  });
  await t.test('phone admin: validation, back, errors, and safe metadata rendering', async () => {
    const state = await open('admin', true);
    const { page } = state;
    state.entries = [{ name, origin: '<b>not markup</b>', updatedAt: 1720000000000 }];
    await page.click(category);
    await page.getByText('<b>not markup</b>').waitFor();
    await page.click('#credential-add');
    assert.equal(await page.isVisible('#settings-save-btn'), false);
    assert.equal(await page.locator('#credential-form').evaluate(el => el.scrollWidth <= el.clientWidth), true);
    await page.fill('#credential-name', 'OTHER_KEY');
    await page.fill('#credential-origin', 'http://example.test');
    await page.fill('#credential-value', dummy);
    await page.click('#credential-submit');
    await checkPrivate(state, dummy);
    assert.equal(await page.locator('#credential-origin:focus').count(), 1);
    assert.equal(state.writes.length, 0);
    await page.click('#lu-mob-set-back');
    await checkPrivate(state);
    await page.click(category);
    await page.click('#credential-add');
    await page.fill('#credential-name', 'OTHER_KEY');
    await page.fill('#credential-origin', service);
    await page.fill('#credential-value', dummy);
    state.fail = true;
    await page.click('#credential-submit');
    await page.waitForSelector('#credential-retry');
    await checkPrivate(state);
    state.fail = false;
    await page.click('#credential-retry');
    await page.click('#credential-add');
    await page.fill('#credential-name', 'lowercase');
    await page.fill('#credential-origin', service);
    await page.fill('#credential-value', dummy);
    await page.click('#credential-submit');
    await checkPrivate(state, dummy);
    assert.equal(await page.locator('#credential-name:focus').count(), 1);
    assert.equal(state.writes.length, 1);
    await page.fill('#credential-name', 'OTHER_KEY');
    state.denyRead = true;
    await page.click('#credential-submit');
    await page.getByText('Credential saved. List request denied (403)').waitFor();
    state.denyRead = false;
    await page.click('#credential-retry');
    await page.waitForSelector('.credential-row');
    assert.equal(state.writes.length, 2);
    await checkPrivate(state);
    await page.close();
  });
  await t.test('managed instance and ordinary user cannot edit', async () => {
    const managed = await open('creator', false, false);
    await managed.page.click(category);
    await managed.page.getByText(/This instance is managed/).waitFor();
    assert.equal(await managed.page.isVisible('#credential-add'), false);
    await managed.page.close();
    const guest = await open('webapp');
    assert.equal(await guest.page.locator(category).count(), 0);
    assert.equal(guest.reads, 0);
    await guest.page.close();
  });
});
