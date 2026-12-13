// Credentials have a dedicated API. Never bind the secret to the general
// Settings model, its save action, search metadata or persisted UI state.
(() => {
  'use strict';
  const settings = document.getElementById('settings-pane');
  const tab = settings?.querySelector('.settings-tab-pane[data-tab="credentials"]');
  if (!tab) return;

  const AUTH_PRESETS = {
    bearer: { authHeader: 'authorization', authPrefix: 'Bearer' },
    key: { authHeader: 'authorization', authPrefix: 'Key' },
    token: { authHeader: 'authorization', authPrefix: 'Token' },
    raw: { authHeader: 'authorization', authPrefix: '' },
  };
  const FORBIDDEN_HEADERS = new Set([
    'host', 'content-length', 'transfer-encoding', 'connection', 'upgrade', 'te',
    'trailer', 'keep-alive', 'proxy-connection', 'content-type', 'cookie', 'origin',
    'referer', 'accept', 'accept-encoding', 'user-agent', 'forwarded',
    'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto',
  ]);

  tab.innerHTML = `
    <div class="settings-section wide" id="settings-credentials" data-target-tab="credentials" data-search-terms="vault API keys secrets tokens">
      <h4>Credentials</h4>
      <div class="settings-note">Use a credential by name. Values can be replaced, but cannot be viewed after saving. Changes here are saved separately from other settings.</div>
      <div id="credential-status" class="settings-note" role="status"></div>
      <button type="button" class="settings-btn-secondary" id="credential-retry" hidden>Retry</button>
      <div id="credential-content" hidden>
        <form id="credential-form" autocomplete="off" novalidate hidden>
          <label for="credential-name">Name (uppercase letters, numbers and underscores)</label>
          <input type="text" id="credential-name" placeholder="EXAMPLE_API_KEY" autocapitalize="characters" spellcheck="false" required>
          <label for="credential-origin">Allowed HTTPS origin (optional)</label>
          <input type="text" id="credential-origin" placeholder="https://api.openai.com" inputmode="url" autocapitalize="none" spellcheck="false">
          <div class="settings-note">Leave blank to allow any public HTTPS origin, or enter an HTTPS origin without a path to restrict this key.</div>
          <label for="credential-auth-mode">Authentication scheme</label>
          <select id="credential-auth-mode">
            <option value="bearer">Authorization: Bearer &lt;key&gt;</option>
            <option value="key">Authorization: Key &lt;key&gt; (e.g. fal.ai)</option>
            <option value="token">Authorization: Token &lt;key&gt;</option>
            <option value="raw">Authorization: &lt;key&gt; (no prefix)</option>
            <option value="custom">Custom header (e.g. xi-api-key, x-api-key)</option>
          </select>
          <div id="credential-auth-custom" hidden>
            <label for="credential-auth-header">Header name</label>
            <input type="text" id="credential-auth-header" placeholder="x-api-key" autocapitalize="none" spellcheck="false">
            <label for="credential-auth-prefix">Header prefix (optional)</label>
            <input type="text" id="credential-auth-prefix" placeholder="Leave blank for raw key" autocapitalize="none" spellcheck="false">
          </div>
          <div id="credential-secret-group">
            <label for="credential-value">New secret value</label>
            <input type="password" id="credential-value" autocomplete="off" spellcheck="false" autocapitalize="none" required>
          </div>
          <div class="settings-row wrap">
            <button type="submit" class="settings-btn-secondary" id="credential-submit">Save credential</button>
            <button type="button" class="settings-btn-secondary" id="credential-cancel">Cancel</button>
          </div>
        </form>
        <button type="button" class="settings-btn-secondary" id="credential-add">Add credential</button>
        <div id="credential-list"></div>
      </div>
    </div>`;
  const field = id => tab.querySelector('#credential-' + id);
  const form = field('form'), secret = field('value'), secretGroup = field('secret-group');
  const name = field('name'), origin = field('origin');
  const authMode = field('auth-mode'), authCustom = field('auth-custom');
  const authHeaderInput = field('auth-header'), authPrefixInput = field('auth-prefix');
  const status = field('status'), content = field('content'), list = field('list');
  const add = field('add'), retry = field('retry');
  let active = false, revision = 0, busy = false, editorMode = 'add';
  const names = new Set();

  function normalizeAuth(entry) {
    const authHeader = (typeof entry?.authHeader === 'string' && entry.authHeader.trim())
      ? entry.authHeader.trim().toLowerCase()
      : 'authorization';
    const authPrefix = typeof entry?.authPrefix === 'string'
      ? entry.authPrefix
      : 'Bearer';
    return { authHeader, authPrefix };
  }

  function authToMode(entry) {
    const { authHeader, authPrefix } = normalizeAuth(entry);
    if (authHeader === 'authorization') {
      for (const [mode, preset] of Object.entries(AUTH_PRESETS)) {
        if (preset.authPrefix === authPrefix) return { mode, authHeader, authPrefix };
      }
    }
    return { mode: 'custom', authHeader, authPrefix };
  }

  function formatAuthLabel(entry) {
    const { authHeader, authPrefix } = normalizeAuth(entry);
    const headerLabel = authHeader === 'authorization' ? 'Authorization' : authHeader;
    return authPrefix ? `${headerLabel}: ${authPrefix}` : `${headerLabel} (raw)`;
  }

  function syncAuthVisibility() {
    const isCustom = authMode.value === 'custom';
    authCustom.hidden = !isCustom;
    authHeaderInput.required = isCustom;
  }

  function applyAuthFields(entry) {
    const { mode, authHeader, authPrefix } = authToMode(entry);
    authMode.value = mode;
    authHeaderInput.value = mode === 'custom' ? authHeader : '';
    authPrefixInput.value = mode === 'custom' ? authPrefix : '';
    syncAuthVisibility();
  }

  function message(text, error = false) {
    status.classList.toggle('settings-status-danger', error);
    status.textContent = text;
  }
  function closeEditor() {
    secret.value = '';
    editorMode = 'add';
    form.reset();
    authCustom.hidden = true;
    authHeaderInput.required = false;
    secretGroup.hidden = false;
    secret.required = true;
    form.hidden = true;
    list.hidden = add.hidden = false;
  }
  function openEditor(mode, entry) {
    if (!active || busy || !_isCreatorRole()) return;
    editorMode = mode;
    message('');
    const isExisting = mode === 'meta' || mode === 'replace';
    const showSecret = mode !== 'meta';
    name.readOnly = isExisting;
    name.value = entry?.name || '';
    origin.value = entry?.origin || '';
    applyAuthFields(entry);
    secret.value = '';
    secretGroup.hidden = !showSecret;
    secret.required = showSecret;
    field('submit').textContent = mode === 'meta'
      ? 'Save settings'
      : mode === 'replace'
        ? 'Replace credential'
        : 'Save credential';
    list.hidden = add.hidden = true;
    form.hidden = false;
    (mode === 'meta' ? origin : mode === 'replace' ? secret : name).focus();
  }
  function render(entries) {
    names.clear();
    list.replaceChildren();
    for (const entry of entries) {
      const { name: key, origin: siteOrigin, updatedAt } = entry;
      names.add(key);
      const row = document.createElement('div');
      row.className = 'credential-row';
      const meta = document.createElement('div');
      const title = document.createElement('strong');
      title.textContent = key;
      const site = document.createElement('div');
      site.textContent = siteOrigin || 'Any HTTPS origin';
      const authLine = document.createElement('div');
      authLine.className = 'settings-note credential-auth';
      authLine.textContent = formatAuthLabel(entry);
      const date = document.createElement('div');
      date.className = 'settings-note';
      date.textContent = 'Updated ' + new Date(updatedAt).toLocaleString();
      meta.append(title, site, authLine, date);
      const actions = document.createElement('div');
      actions.className = 'settings-row wrap';
      for (const action of ['Edit', 'Replace', 'Delete']) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'settings-btn-secondary';
        button.textContent = action;
        button.setAttribute('aria-label', `${action} ${key}`);
        button.onclick = () => {
          if (action === 'Edit') openEditor('meta', entry);
          else if (action === 'Replace') openEditor('replace', entry);
          else if (confirm(`Delete ${key} (${siteOrigin || 'any HTTPS origin'})? This cannot be undone.`)) {
            request('DELETE', JSON.stringify({ name: key }));
          }
        };
        actions.append(button);
      }
      row.append(meta, actions);
      list.append(row);
    }
    if (!entries.length) list.textContent = 'No credentials saved yet.';
  }

  async function request(method, body, success = '') {
    if (!active || busy || !_isCreatorRole()) return;
    const current = ++revision;
    busy = true;
    content.hidden = retry.hidden = true;
    message(method === 'GET' ? 'Loading credentials…' : method === 'DELETE' ? 'Deleting…' : 'Saving…');
    let response;
    try {
      response = await fetch(API + '/api/settings/credentials', {
        method, body, cache: 'no-store', redirect: 'error',
        headers: { ...authHeaders(), ...(body ? { 'Content-Type': 'application/json' } : {}) },
      });
      const data = await response.json();
      if (current !== revision || !_isCreatorRole()) return;
      if (!response.ok || data.ok !== true) throw new Error();
      if (method !== 'GET') {
        busy = false;
        return request('GET', undefined, method === 'DELETE' ? 'Credential deleted.' : 'Credential saved.');
      }
      if (data.standalone === false) {
        message('This instance is managed. Manage credentials in the instance manager.');
        return;
      }
      if (data.standalone !== true || !Array.isArray(data.entries)) throw new Error();
      render(data.entries);
      message(success);
      content.hidden = false;
    } catch {
      if (current !== revision) return;
      // Never reflect server error text; it may contain submitted data.
      const denied = [401, 403].includes(response?.status);
      let error = 'Could not confirm the change. Refresh the list before trying again.';
      if (denied) error = `${success} ${method === 'GET' ? 'List request' : 'Change'} denied (${response.status}). Check your sign-in and the Persona site address.`.trim();
      else if (method === 'GET') error = `${success} Could not load credentials.`.trim();
      else if ((method === 'PUT' || method === 'PATCH') && response?.status === 400) {
        error = 'Credential rejected. Check the name, HTTPS origin, authentication scheme and secret value.';
      }
      message(error, true);
      retry.textContent = method === 'GET' ? 'Retry' : 'Refresh list';
      retry.hidden = false;
    } finally {
      if (current === revision) busy = false;
    }
  }

  function invalid(input, text) {
    message(text, true);
    input.focus();
  }
  authMode.onchange = syncAuthVisibility;
  form.onsubmit = event => {
    event.preventDefault();
    // Keep the masked value only in the open editor during local corrections.
    // closeEditor clears it before the request, on cancel and on navigation.
    const key = name.value.trim();
    if (!/^[A-Z_][A-Z0-9_]*$/.test(key)) return invalid(name, 'Use uppercase letters, numbers and underscores. Do not start with a number.');
    if (editorMode === 'add' && names.has(key)) return invalid(name, 'That name already exists. Cancel and choose Edit or Replace instead.');
    const raw = origin.value.trim();
    let site;
    try { site = new URL(raw); } catch {}
    if (raw && (!site || !/^https:\/\/[^\s@/?#\\]+\/?$/i.test(raw) || site.protocol !== 'https:')) {
      return invalid(origin, 'Enter an HTTPS origin such as https://api.openai.com, or leave it blank.');
    }
    let authHeader, authPrefix;
    if (authMode.value === 'custom') {
      authHeader = authHeaderInput.value.trim().toLowerCase();
      if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(authHeader)) {
        return invalid(authHeaderInput, 'Enter a valid HTTP header name (letters, numbers and hyphens, max 64 characters).');
      }
      if (FORBIDDEN_HEADERS.has(authHeader)) {
        return invalid(authHeaderInput, `Header "${authHeader}" is reserved and cannot be used for authentication.`);
      }
      authPrefix = authPrefixInput.value.trim();
      if (!/^[A-Za-z0-9._-]{0,32}$/.test(authPrefix)) {
        return invalid(authPrefixInput, 'Header prefix may only contain letters, numbers, dots, underscores and hyphens (max 32 characters).');
      }
    } else {
      const preset = AUTH_PRESETS[authMode.value] || AUTH_PRESETS.bearer;
      authHeader = preset.authHeader;
      authPrefix = preset.authPrefix;
    }
    if (editorMode === 'meta') {
      closeEditor();
      request('PATCH', JSON.stringify({ name: key, origin: site?.origin || '', authHeader, authPrefix }));
      return;
    }
    const value = secret.value;
    if (!value.trim()) return invalid(secret, 'Enter a new secret value.');
    if (editorMode === 'replace' && !confirm(`Replace ${key} (${site?.origin || 'any HTTPS origin'})? The previous value cannot be recovered.`)) {
      secret.value = '';
      return;
    }
    closeEditor();
    request('PUT', JSON.stringify({ name: key, origin: site?.origin || '', authHeader, authPrefix, value }));
  };
  add.onclick = () => openEditor('add');
  retry.onclick = () => request('GET');
  field('cancel').onclick = () => { closeEditor(); message(''); add.focus(); };

  // Lumina owns its own active categories and phone back stack. Watch the
  // shared pane so classic tabs, search results and both rails behave alike.
  function sync() {
    const shown = _isCreatorRole() && settings.classList.contains('settings-pane-open') &&
      (!document.documentElement.classList.contains('lumina-on') || document.body.dataset.view === 'settings') &&
      tab.querySelector('.settings-section').getClientRects().length > 0;
    if (shown === active) return;
    active = shown;
    if (active) return request('GET');
    revision++;
    busy = false;
    closeEditor();
    names.clear();
    list.replaceChildren();
    content.hidden = retry.hidden = true;
    message('');
  }
  const observer = new MutationObserver(sync);
  for (const node of [settings, tab.parentElement, tab, tab.firstElementChild, document.body, document.documentElement]) {
    observer.observe(node, { attributes: true, attributeFilter: ['class', 'data-search-visible', 'data-view'] });
  }
  window.addEventListener('pagehide', closeEditor);
})();
