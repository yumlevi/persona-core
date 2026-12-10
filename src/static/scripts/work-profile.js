'use strict';

/**
 * work-profile.js — Dynamic multi-provider Work Profile Settings UI.
 *
 * Manages the dedicated "Work Profile" card inside the Settings → Models / Providers tab:
 *   - Fetches GET /api/profiles/work (redacted status, registeredProviders, routingPresets,
 *     routingTiers, claudeCodeStatus)
 *   - Dynamically renders every registered vendor provider (OpenRouter, Anthropic, OpenAI,
 *     Gemini, Z.ai, Claude Code Subscription, plus any third-party provider plugin)
 *   - Supports secret masking ("Saved — leave blank to keep"), per-secret Clear (sends null),
 *     optional Base URL, and per-provider Test via POST /api/profiles/work/test
 *   - Supports Claude Code Subscription setupToken, configDir, live auth status badge, Test,
 *     and .credentials.json paste/file import via POST /api/profiles/work/claude-code/import-credentials
 *   - Supports Custom OAI-compatible Work endpoints (add/remove/test per prefix)
 *   - Supports Work Model Routing (preset selector + collapsible per-tier overrides)
 *   - Saves via explicit "Save Work Profile" button -> PUT /api/profiles/work (never interferes
 *     with Personal PUT /api/settings)
 */
(function () {
  const ROOT_ID = 'settings-work-profile-body';
  const STATUS_ID = 'settings-work-profile-status';
  const SECTION_ID = 'settings-work-profile-section';

  const TIER_LABELS = {
    casual: 'Casual',
    normal: 'Normal',
    planner: 'Planner',
    subagent: 'Subagent',
    learner: 'Learner',
    recall: 'Recall',
    imageVlm: 'Image VLM',
    videoVlm: 'Video VLM',
    audioVlm: 'Audio VLM',
  };

  const CHAT_TIERS = ['casual', 'normal', 'planner', 'subagent', 'learner', 'recall'];

  let state = {
    loaded: false,
    loading: false,
    saving: false,
    profile: null,
    registeredProviders: [],
    routingPresets: [],
    routingTiers: [],
    claudeCodeStatus: null,
    availableModels: [],
    // Track explicit null-clears per provider secret field and custom endpoint
    clearedSecrets: new Set(), // `${provider}.${field}`
    clearedCustomKeys: new Set(), // prefix
    customRows: [], // [{ id, prefix, url, key, keySet, authHeader, isNew }]
    removedCustomPrefixes: new Set(),
    nextRowId: 1,
    primaryCombo: null,
    tierCombos: new Map(), // tier -> combobox instance
  };

  function apiRoot() {
    return typeof API !== 'undefined' ? API : (window._settingsApiRoot || '');
  }

  function reqHeaders(json = true) {
    const base = typeof authHeaders === 'function'
      ? authHeaders()
      : (typeof window._authHeaders === 'function' ? window._authHeaders() : {});
    return json ? { ...base, 'Content-Type': 'application/json' } : { ...base };
  }

  function isCreatorUser() {
    if (typeof _isCreatorRole === 'function') return _isCreatorRole();
    if (typeof window.Lumina?.isCreator === 'function') return window.Lumina.isCreator();
    if (typeof _userRole !== 'undefined' && _userRole != null) {
      return _userRole === 'creator' || _userRole === 'admin';
    }
    return true;
  }

  function escHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function setStatus(text, kind = '') {
    const el = document.getElementById(STATUS_ID);
    if (!el) return;
    el.textContent = text || '';
    el.className = 'wp-status-msg' + (kind ? ` is-${kind}` : '');
  }

  async function apiJson(url, opts = {}) {
    const r = await fetch(apiRoot() + url, {
      ...opts,
      headers: { ...reqHeaders(opts.body != null), ...(opts.headers || {}) },
    });
    const data = await r.json().catch(() => ({ ok: false, error: `HTTP ${r.status}` }));
    if (!r.ok && data && data.ok !== false) {
      return { ok: false, error: data.error || `HTTP ${r.status}` };
    }
    return data;
  }

  function buildCustomRows(customProviders) {
    const rows = [];
    const entries = Object.entries(customProviders || {});
    for (const [prefix, ep] of entries) {
      if (!ep || typeof ep !== 'object') continue;
      rows.push({
        id: state.nextRowId++,
        prefix: String(prefix || ep.name || '').trim().toLowerCase(),
        originalPrefix: String(prefix || ep.name || '').trim().toLowerCase(),
        url: ep.url || ep.baseUrl || '',
        key: '',
        keySet: Boolean(ep.keySet || (ep.key && ep.key !== '')),
        authHeader: ep.authHeader || 'bearer',
        isNew: false,
      });
    }
    return rows;
  }

  function renderClaudeStatusBadge(ccStatus, provData) {
    if (ccStatus && ccStatus.loggedIn) {
      const bits = ['Authenticated'];
      if (ccStatus.subscriptionType) bits.push(ccStatus.subscriptionType);
      if (ccStatus.email) bits.push(ccStatus.email);
      return `<span class="wp-pill is-ok" title="${escHtml(ccStatus.configDir || '')}">${escHtml(bits.join(' · '))}</span>`;
    }
    if (provData?.setupTokenSet) {
      return `<span class="wp-pill is-ok">Setup token saved</span>`;
    }
    if (provData?.hasCredentialsFile) {
      return `<span class="wp-pill is-warn">Credentials file present</span>`;
    }
    return `<span class="wp-pill">Not configured</span>`;
  }

  function renderVendorCard(rp) {
    const name = rp.name;
    const prov = state.profile?.providers?.[name] || {};
    const isClaudeSub = Boolean(rp.isClaudeSub || name === 'claude-sub');
    const configured = Boolean(prov.configured);
    const hasBaseUrl = Boolean(rp.hasBaseUrl || (Array.isArray(rp.plainFields) && rp.plainFields.includes('baseUrl')));
    const prefixes = Array.isArray(rp.prefixes) && rp.prefixes.length ? rp.prefixes.map(p => `<code>${escHtml(p)}/*</code>`).join(' ') : '';

    if (isClaudeSub) {
      const tokenKey = `${name}.setupToken`;
      const tokenCleared = state.clearedSecrets.has(tokenKey);
      const tokenSaved = Boolean(prov.setupTokenSet) && !tokenCleared;
      const configDirVal = prov.configDir || '/workspace/.claude-code-work';
      const extraPolicy = prov.extraUsagePolicy || 'notify';
      return `
        <div class="wp-card wp-card-claude" data-wp-provider="${escHtml(name)}">
          <div class="wp-card-head">
            <div class="wp-card-title">
              <strong>${escHtml(rp.label || 'Claude Code (Subscription)')}</strong>
              ${prefixes ? `<span class="wp-prefixes">${prefixes}</span>` : ''}
            </div>
            <div class="wp-card-head-right">
              <span class="wp-cc-status-slot">${renderClaudeStatusBadge(state.claudeCodeStatus, prov)}</span>
              <button type="button" class="settings-test-btn wp-test-btn" data-wp-test="${escHtml(name)}">Test</button>
            </div>
          </div>
          <div class="wp-grid">
            <div class="wp-field">
              <label>Setup / OAuth Token</label>
              <div class="wp-secret-row">
                <input type="password" class="wp-input" data-wp-field="setupToken" autocomplete="off"
                  placeholder="${tokenSaved ? 'Saved — leave blank to keep' : (tokenCleared ? 'Will be cleared on Save' : 'sk-ant-oat… (optional if using .credentials.json)')}">
                ${tokenSaved ? `<button type="button" class="settings-test-btn wp-clear-secret" data-wp-clear="${escHtml(tokenKey)}" title="Clear saved token on Save">Clear</button>` : ''}
                ${tokenCleared ? `<button type="button" class="settings-test-btn wp-undo-clear" data-wp-undo="${escHtml(tokenKey)}">Undo</button>` : ''}
              </div>
            </div>
            <div class="wp-field">
              <label>Isolated Config Dir</label>
              <input type="text" class="wp-input" data-wp-field="configDir" value="${escHtml(configDirVal)}" placeholder="/workspace/.claude-code-work" autocomplete="off">
            </div>
            <div class="wp-field wp-field-compact">
              <label>Extra Usage Policy</label>
              <select class="wp-input" data-wp-field="extraUsagePolicy">
                <option value="notify"${extraPolicy === 'notify' ? ' selected' : ''}>Notify</option>
                <option value="allow"${extraPolicy === 'allow' ? ' selected' : ''}>Allow</option>
                <option value="stop"${extraPolicy === 'stop' ? ' selected' : ''}>Stop</option>
              </select>
            </div>
          </div>
          <details class="wp-subdetails">
            <summary>Import Work <code>.credentials.json</code>${prov.hasCredentialsFile ? ' <span class="wp-mini-ok">(file present)</span>' : ''}</summary>
            <div class="wp-cc-import">
              <div class="settings-note">Paste contents of a Work Claude Code <code>.credentials.json</code> (or pick a file) to write directly into the isolated Work config dir with <code>0600</code> permissions. Never touches Personal credentials.</div>
              <textarea class="wp-textarea" data-wp-cc-json rows="3" placeholder='{"claudeAiOauth":{"accessToken":"...","refreshToken":"...","expiresAt":...}}'></textarea>
              <div class="wp-cc-import-actions">
                <label class="settings-test-btn wp-file-label">
                  Choose file
                  <input type="file" accept=".json,application/json" data-wp-cc-file hidden>
                </label>
                <button type="button" class="settings-test-btn wp-cc-import-btn" data-wp-cc-import>Import credentials</button>
                <span class="wp-inline-result" data-wp-cc-result></span>
              </div>
            </div>
          </details>
          <div class="wp-inline-result" data-wp-result="${escHtml(name)}"></div>
        </div>
      `;
    }

    const secretField = (Array.isArray(rp.secretFields) && rp.secretFields[0]) || 'apiKey';
    const secretKey = `${name}.${secretField}`;
    const cleared = state.clearedSecrets.has(secretKey);
    const saved = Boolean(prov[`${secretField}Set`]) && !cleared;
    const baseUrl = prov.baseUrl || '';

    return `
      <div class="wp-card" data-wp-provider="${escHtml(name)}">
        <div class="wp-card-head">
          <div class="wp-card-title">
            <strong>${escHtml(rp.label || name)}</strong>
            ${prefixes ? `<span class="wp-prefixes">${prefixes}</span>` : ''}
          </div>
          <div class="wp-card-head-right">
            <span class="wp-pill${configured && !cleared ? ' is-ok' : ''}">${configured && !cleared ? 'Configured' : (cleared ? 'Clearing…' : 'Not configured')}</span>
            <button type="button" class="settings-test-btn wp-test-btn" data-wp-test="${escHtml(name)}">Test</button>
          </div>
        </div>
        <div class="wp-grid">
          <div class="wp-field">
            <label>API Key</label>
            <div class="wp-secret-row">
              <input type="password" class="wp-input" data-wp-field="${escHtml(secretField)}" autocomplete="off"
                placeholder="${saved ? 'Saved — leave blank to keep' : (cleared ? 'Will be cleared on Save' : 'Enter Work API key')}">
              ${saved ? `<button type="button" class="settings-test-btn wp-clear-secret" data-wp-clear="${escHtml(secretKey)}" title="Clear saved key on Save">Clear</button>` : ''}
              ${cleared ? `<button type="button" class="settings-test-btn wp-undo-clear" data-wp-undo="${escHtml(secretKey)}">Undo</button>` : ''}
            </div>
          </div>
          ${hasBaseUrl ? `
            <div class="wp-field">
              <label>Base URL <span class="wp-opt">(optional)</span></label>
              <input type="text" class="wp-input" data-wp-field="baseUrl" value="${escHtml(baseUrl)}" placeholder="${escHtml(rp.defaultBaseUrl || 'Default endpoint')}" autocomplete="off">
            </div>
          ` : ''}
        </div>
        <div class="wp-inline-result" data-wp-result="${escHtml(name)}"></div>
      </div>
    `;
  }

  function renderCustomRow(row) {
    const keyCleared = state.clearedCustomKeys.has(row.originalPrefix || row.prefix);
    const keySaved = Boolean(row.keySet) && !keyCleared;
    return `
      <div class="wp-custom-row" data-wp-custom-id="${row.id}">
        <div class="wp-custom-grid">
          <div class="wp-field">
            <label>Prefix</label>
            <input type="text" class="wp-input" data-wp-cfield="prefix" value="${escHtml(row.prefix)}" placeholder="e.g. corp" autocomplete="off">
          </div>
          <div class="wp-field">
            <label>Base URL</label>
            <input type="text" class="wp-input" data-wp-cfield="url" value="${escHtml(row.url)}" placeholder="https://llm.corp.local/v1" autocomplete="off">
          </div>
          <div class="wp-field">
            <label>API Key</label>
            <div class="wp-secret-row">
              <input type="password" class="wp-input" data-wp-cfield="key" value="${escHtml(row.key)}" autocomplete="off"
                placeholder="${keySaved ? 'Saved — leave blank to keep' : (keyCleared ? 'Will clear on Save' : 'Optional key')}">
              ${keySaved ? `<button type="button" class="settings-test-btn" data-wp-clear-custom="${row.id}">Clear</button>` : ''}
            </div>
          </div>
          <div class="wp-field wp-field-compact">
            <label>Auth Header</label>
            <select class="wp-input" data-wp-cfield="authHeader">
              <option value="bearer"${(row.authHeader || 'bearer') === 'bearer' ? ' selected' : ''}>Bearer</option>
              <option value="x-api-key"${row.authHeader === 'x-api-key' ? ' selected' : ''}>x-api-key</option>
              <option value="none"${row.authHeader === 'none' ? ' selected' : ''}>None</option>
            </select>
          </div>
        </div>
        <div class="wp-custom-actions">
          <button type="button" class="settings-test-btn" data-wp-test-custom="${row.id}">Test</button>
          <button type="button" class="settings-test-btn wp-remove-btn" data-wp-remove-custom="${row.id}">Remove</button>
          <span class="wp-inline-result" data-wp-custom-result="${row.id}"></span>
        </div>
      </div>
    `;
  }

  function parseModelRef(raw) {
    const val = String(raw || '').trim();
    if (!val) return null;
    const slash = val.indexOf('/');
    if (slash > 0) {
      return { provider: val.slice(0, slash).toLowerCase(), modelId: val.slice(slash + 1) };
    }
    return { provider: 'anthropic', modelId: val };
  }

  function formatModelRef(provider, modelId) {
    const prov = String(provider || '').trim().toLowerCase();
    const mid = String(modelId || '').trim();
    if (!mid) return '';
    if (!prov || prov === 'anthropic' || mid.startsWith(`${prov}/`)) return mid;
    return `${prov}/${mid}`;
  }

  function getWorkModelEntries() {
    const byKey = new Map();
    const add = (e) => {
      if (!e || e.enabled === false || !e.provider || !e.modelId) return;
      const k = `${e.provider}/${e.modelId}`;
      if (!byKey.has(k)) byKey.set(k, e);
    };
    for (const e of state.availableModels || []) add(e);
    for (const e of window.ModelLibrary?.__cache || []) add(e);
    return [...byKey.values()];
  }

  function renderRoutingSection() {
    const profile = state.profile || {};
    const presets = Array.isArray(state.routingPresets) ? state.routingPresets : [];
    const tiers = Array.isArray(state.routingTiers) && state.routingTiers.length
      ? state.routingTiers
      : Object.keys(TIER_LABELS);
    const savedPreset = profile.routingPreset || '';
    const savedModels = profile.models || {};
    const activeOverridesCount = tiers.filter(t => Boolean(savedModels[t])).length;

    const presetOpts = [
      `<option value=""${!savedPreset ? ' selected' : ''}>Same models as Personal (keys only)</option>`,
      ...presets.map(p => `<option value="${escHtml(p.name)}"${savedPreset === p.name ? ' selected' : ''}>${escHtml(p.name)}</option>`),
    ];
    if (savedPreset && !presets.some(p => p.name === savedPreset)) {
      presetOpts.push(`<option value="${escHtml(savedPreset)}" selected>${escHtml(savedPreset)} (saved)</option>`);
    }

    const tierInputs = tiers.map(tier => `
      <div class="wp-field wp-tier-field" data-wp-tier-wrap="${escHtml(tier)}">
        <div class="wp-tier-label-row">
          <label>${escHtml(TIER_LABELS[tier] || tier)}</label>
          <button type="button" class="wp-tier-clear" data-wp-tier-clear="${escHtml(tier)}" title="Clear override (inherit from preset / Personal)"${savedModels[tier] ? '' : ' hidden'}>Clear</button>
        </div>
        <div class="wp-tier-combo settings-model-combobox" data-wp-tier-combo="${escHtml(tier)}"></div>
        <input type="hidden" data-wp-tier="${escHtml(tier)}" value="${escHtml(savedModels[tier] || '')}">
      </div>
    `).join('');

    const hasPrimary = CHAT_TIERS.some(t => Boolean(savedModels[t]));
    const workConfiguredNames = (state.registeredProviders || [])
      .filter(rp => rp.configuredInWork && rp.name !== 'custom' && rp.name !== 'local');

    return `
      <div class="wp-subblock">
        <div class="wp-subhead">
          <h5>Work Model Routing</h5>
          ${workConfiguredNames.length ? `
            <div class="wp-discover-actions">
              ${workConfiguredNames.map(rp => `<button type="button" class="settings-test-btn wp-discover-btn" data-wp-discover="${escHtml(rp.name)}" title="Discover models using your Work ${escHtml(rp.label || rp.name)} credentials">+ Discover ${escHtml(rp.label || rp.name)}</button>`).join('')}
            </div>
          ` : ''}
        </div>
        <div class="settings-note">Choose a primary Work model (sets all 6 chat tiers), pick a saved preset, or override individual tiers. Includes Work-only providers such as Claude Code (<code>claude-sub/*</code>) even when not linked in Personal.</div>
        <div class="wp-routing-top-grid">
          <div class="wp-field">
            <div class="wp-tier-label-row">
              <label>Primary Work Model</label>
              <button type="button" class="wp-tier-clear" id="wp-primary-clear" title="Clear all 6 chat tier overrides"${hasPrimary ? '' : ' hidden'}>Clear</button>
            </div>
            <div id="wp-primary-model-slot" class="settings-model-combobox"></div>
            <div class="settings-note" id="wp-primary-model-note">Sets Casual, Normal, Planner, Subagent, Learner, and Recall together for Work threads.</div>
          </div>
          <div class="wp-field wp-preset-field">
            <label for="wp-routing-preset">Routing Preset</label>
            <select id="wp-routing-preset" class="wp-input">${presetOpts.join('')}</select>
            <div class="settings-note">Optional fallback preset for any tier left blank below.</div>
          </div>
        </div>
        <details class="wp-subdetails"${activeOverridesCount > 0 ? ' open' : ''}>
          <summary>Per-tier model overrides${activeOverridesCount ? ` <span class="wp-mini-ok">(${activeOverridesCount} set)</span>` : ' (optional)'}</summary>
          <div class="wp-tier-grid">${tierInputs}</div>
        </details>
      </div>
    `;
  }

  function mountRoutingComboboxes(root) {
    state.primaryCombo = null;
    state.tierCombos.clear();
    if (!window.ModelLibrary?.attachTierCombobox) {
      // Fallback to visible text inputs if ModelLibrary script hasn't loaded
      for (const hidden of root.querySelectorAll('input[data-wp-tier]')) {
        hidden.type = 'text';
        hidden.className = 'wp-input';
        hidden.placeholder = 'provider/model-id';
      }
      return;
    }

    const updateTierSummary = () => {
      const hiddenInputs = [...root.querySelectorAll('input[data-wp-tier]')];
      const setCount = hiddenInputs.filter(i => (i.value || '').trim()).length;
      const summary = root.querySelector('.wp-subblock .wp-subdetails > summary');
      if (summary) {
        summary.innerHTML = setCount
          ? `Per-tier model overrides <span class="wp-mini-ok">(${setCount} set)</span>`
          : 'Per-tier model overrides (optional)';
      }
      const chatVals = CHAT_TIERS.map(t => (root.querySelector(`input[data-wp-tier="${CSS.escape(t)}"]`)?.value || '').trim()).filter(Boolean);
      const clearPrimaryBtn = root.querySelector('#wp-primary-clear');
      if (clearPrimaryBtn) clearPrimaryBtn.hidden = chatVals.length === 0;
      const primaryRef = parseModelRef(
        (root.querySelector('input[data-wp-tier="normal"]')?.value || '').trim()
        || (root.querySelector('input[data-wp-tier="planner"]')?.value || '').trim()
        || chatVals[0]
        || ''
      );
      if (state.primaryCombo) state.primaryCombo.setValue(primaryRef);
      const note = root.querySelector('#wp-primary-model-note');
      if (note) {
        const distinct = new Set(chatVals);
        if (distinct.size > 1) {
          note.innerHTML = `Custom per-tier Work models set (normal: <code>${escHtml(primaryRef ? formatModelRef(primaryRef.provider, primaryRef.modelId) : 'inherited')}</code>). Picking a model here sets all 6 chat tiers together.`;
        } else if (distinct.size === 1) {
          note.innerHTML = `Work chat tiers set to <code>${escHtml([...distinct][0])}</code>. Click <strong>Save Work Profile</strong> to apply.`;
        } else {
          note.textContent = 'Sets Casual, Normal, Planner, Subagent, Learner, and Recall together for Work threads.';
        }
      }
    };

    const setTierVal = (tier, formatted) => {
      const hidden = root.querySelector(`input[data-wp-tier="${CSS.escape(tier)}"]`);
      if (hidden) hidden.value = formatted;
      const combo = state.tierCombos.get(tier);
      if (combo) combo.setValue(parseModelRef(formatted));
      const clr = root.querySelector(`[data-wp-tier-clear="${CSS.escape(tier)}"]`);
      if (clr) clr.hidden = !formatted;
    };

    for (const slot of root.querySelectorAll('[data-wp-tier-combo]')) {
      const tier = slot.dataset.wpTierCombo;
      const hidden = root.querySelector(`input[data-wp-tier="${CSS.escape(tier)}"]`);
      const combo = window.ModelLibrary.attachTierCombobox(slot, {
        value: parseModelRef(hidden?.value || ''),
        placeholder: 'Inherit from preset / Personal',
        getEntries: getWorkModelEntries,
        onChange: ({ provider, modelId }) => {
          const formatted = formatModelRef(provider, modelId);
          setTierVal(tier, formatted);
          updateTierSummary();
        },
      });
      if (combo) state.tierCombos.set(tier, combo);
    }

    root.querySelectorAll('[data-wp-tier-clear]').forEach(btn => {
      btn.addEventListener('click', () => {
        setTierVal(btn.dataset.wpTierClear, '');
        updateTierSummary();
      });
    });

    const primarySlot = root.querySelector('#wp-primary-model-slot');
    if (primarySlot) {
      const initial = parseModelRef(
        (root.querySelector('input[data-wp-tier="normal"]')?.value || '').trim()
        || (root.querySelector('input[data-wp-tier="planner"]')?.value || '').trim()
        || ''
      );
      state.primaryCombo = window.ModelLibrary.attachTierCombobox(primarySlot, {
        value: initial,
        placeholder: 'Pick a primary Work model (or inherit Personal)',
        getEntries: getWorkModelEntries,
        onChange: ({ provider, modelId }) => {
          const formatted = formatModelRef(provider, modelId);
          for (const tier of CHAT_TIERS) setTierVal(tier, formatted);
          updateTierSummary();
        },
      });
    }

    root.querySelector('#wp-primary-clear')?.addEventListener('click', () => {
      for (const tier of CHAT_TIERS) setTierVal(tier, '');
      updateTierSummary();
    });

    root.querySelectorAll('[data-wp-discover]').forEach(btn => {
      btn.addEventListener('click', () => {
        if (window.ModelLibrary?.openDiscoverModal) {
          window.ModelLibrary.openDiscoverModal(btn.dataset.wpDiscover, 'work');
        }
      });
    });

    updateTierSummary();
  }

  function render() {
    const root = document.getElementById(ROOT_ID);
    if (!root) return;

    if (!isCreatorUser()) {
      const sec = document.getElementById(SECTION_ID);
      if (sec) sec.style.display = 'none';
      return;
    }

    if (state.loading && !state.loaded) {
      root.innerHTML = '<div class="settings-note">Loading Work profile…</div>';
      return;
    }

    const vendors = (state.registeredProviders || []).filter(rp => rp.name !== 'custom' && rp.name !== 'local');
    const configuredCount = vendors.filter(rp => Boolean(state.profile?.providers?.[rp.name]?.configured)).length
      + state.customRows.filter(r => Boolean(r.url)).length;

    root.innerHTML = `
      <div class="wp-summary-bar">
        <span class="wp-summary-pill${configuredCount > 0 ? ' is-ok' : ''}">
          ${configuredCount > 0 ? `${configuredCount} Work provider${configuredCount === 1 ? '' : 's'} configured` : 'No Work credentials saved yet'}
        </span>
        <span class="wp-summary-hint">Strictly isolated from Personal keys &amp; <code>process.env</code></span>
      </div>

      <div class="wp-vendor-list">
        ${vendors.length
          ? vendors.map(renderVendorCard).join('')
          : '<div class="settings-note">No provider plugins registered on this instance.</div>'}
      </div>

      <div class="wp-subblock">
        <div class="wp-subhead">
          <h5>Custom OAI-compatible Work Endpoints</h5>
          <button type="button" class="settings-ghost-btn" id="wp-add-custom">+ Add endpoint</button>
        </div>
        <div class="settings-note">Endpoints configured here are only reachable in Work threads (using <code>prefix/model-id</code>).</div>
        <div class="wp-custom-list" id="wp-custom-list">
          ${state.customRows.length
            ? state.customRows.map(renderCustomRow).join('')
            : '<div class="wp-empty-custom">No Work custom endpoints configured.</div>'}
        </div>
      </div>

      ${renderRoutingSection()}

      <div class="wp-footer">
        <button type="button" class="settings-btn-primary wp-save-btn" id="wp-save-btn"${state.saving ? ' disabled' : ''}>
          ${state.saving ? 'Saving…' : 'Save Work Profile'}
        </button>
        <button type="button" class="settings-test-btn" id="wp-refresh-btn">Reload</button>
        <span class="wp-status-msg" id="${STATUS_ID}"></span>
      </div>
    `;

    bindEvents(root);
    mountRoutingComboboxes(root);
  }

  function snapshotFormIntoState(root) {
    if (!root) return;
    for (const rowEl of root.querySelectorAll('.wp-custom-row')) {
      const id = Number(rowEl.dataset.wpCustomId);
      const row = state.customRows.find(r => r.id === id);
      if (!row) continue;
      row.prefix = (rowEl.querySelector('[data-wp-cfield="prefix"]')?.value || '').trim().toLowerCase();
      row.url = (rowEl.querySelector('[data-wp-cfield="url"]')?.value || '').trim();
      row.key = rowEl.querySelector('[data-wp-cfield="key"]')?.value || '';
      row.authHeader = rowEl.querySelector('[data-wp-cfield="authHeader"]')?.value || 'bearer';
    }
  }

  function readProviderInputs(root, providerName) {
    const card = root.querySelector(`.wp-card[data-wp-provider="${CSS.escape(providerName)}"]`);
    if (!card) return {};
    const out = {};
    for (const inp of card.querySelectorAll('[data-wp-field]')) {
      const field = inp.dataset.wpField;
      out[field] = inp.value;
    }
    return out;
  }

  async function handleTestProvider(root, providerName, btn) {
    const resEl = root.querySelector(`[data-wp-result="${CSS.escape(providerName)}"]`);
    if (resEl) { resEl.textContent = 'Testing…'; resEl.className = 'wp-inline-result'; }
    if (btn) btn.disabled = true;
    try {
      const inputs = readProviderInputs(root, providerName);
      const body = {};
      for (const [k, v] of Object.entries(inputs)) {
        const clearKey = `${providerName}.${k}`;
        if (state.clearedSecrets.has(clearKey)) body[k] = null;
        else if (typeof v === 'string' && v.trim()) body[k] = v.trim();
      }
      const res = await apiJson('/api/profiles/work/test', {
        method: 'POST',
        body: JSON.stringify({ provider: providerName, body }),
      });
      if (resEl) {
        if (res.ok) {
          const count = Array.isArray(res.models) ? res.models.length : (typeof res.modelCount === 'number' ? res.modelCount : null);
          const extra = res.email || res.subscriptionType || (count != null ? `${count} models` : '');
          resEl.textContent = `Connected${extra ? ` — ${extra}` : ''}`;
          resEl.className = 'wp-inline-result is-ok';
        } else {
          resEl.textContent = res.error || 'Probe failed';
          resEl.className = 'wp-inline-result is-err';
        }
      }
    } catch (e) {
      if (resEl) {
        resEl.textContent = e?.message || 'Test failed';
        resEl.className = 'wp-inline-result is-err';
      }
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function handleTestCustom(root, rowId, btn) {
    snapshotFormIntoState(root);
    const row = state.customRows.find(r => r.id === rowId);
    const resEl = root.querySelector(`[data-wp-custom-result="${rowId}"]`);
    if (!row) return;
    if (!row.url) {
      if (resEl) { resEl.textContent = 'Enter a Base URL first.'; resEl.className = 'wp-inline-result is-err'; }
      return;
    }
    if (resEl) { resEl.textContent = 'Testing…'; resEl.className = 'wp-inline-result'; }
    if (btn) btn.disabled = true;
    try {
      const prefix = row.prefix || row.originalPrefix || 'custom';
      const body = {
        customPrefix: prefix,
        customBaseUrl: row.url,
        customAuthHeader: row.authHeader || 'bearer',
      };
      if (state.clearedCustomKeys.has(row.originalPrefix || row.prefix)) body.customKey = null;
      else if (row.key && row.key.trim()) body.customKey = row.key.trim();

      const res = await apiJson('/api/profiles/work/test', {
        method: 'POST',
        body: JSON.stringify({ provider: 'custom', body }),
      });
      if (resEl) {
        if (res.ok) {
          const count = Array.isArray(res.models) ? res.models.length : (typeof res.modelCount === 'number' ? res.modelCount : null);
          resEl.textContent = `Connected${count != null ? ` (${count} models)` : ''}`;
          resEl.className = 'wp-inline-result is-ok';
        } else {
          resEl.textContent = res.error || 'Probe failed';
          resEl.className = 'wp-inline-result is-err';
        }
      }
    } catch (e) {
      if (resEl) { resEl.textContent = e?.message || 'Test failed'; resEl.className = 'wp-inline-result is-err'; }
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function handleImportClaudeCreds(root, btn) {
    const card = root.querySelector('.wp-card[data-wp-provider="claude-sub"]');
    if (!card) return;
    const ta = card.querySelector('[data-wp-cc-json]');
    const dirInput = card.querySelector('[data-wp-field="configDir"]');
    const resEl = card.querySelector('[data-wp-cc-result]');
    const raw = (ta?.value || '').trim();
    if (!raw) {
      if (resEl) { resEl.textContent = 'Paste .credentials.json contents or pick a file first.'; resEl.className = 'wp-inline-result is-err'; }
      return;
    }
    if (resEl) { resEl.textContent = 'Importing…'; resEl.className = 'wp-inline-result'; }
    if (btn) btn.disabled = true;
    try {
      const res = await apiJson('/api/profiles/work/claude-code/import-credentials', {
        method: 'POST',
        body: JSON.stringify({
          credentialsJson: raw,
          configDir: (dirInput?.value || '').trim() || undefined,
        }),
      });
      if (res.ok) {
        if (ta) ta.value = '';
        if (resEl) {
          resEl.textContent = res.loggedIn
            ? `Imported & authenticated (${res.subscriptionType || res.email || 'Claude Code'})`
            : (res.warning || 'Imported credentials file.');
          resEl.className = 'wp-inline-result ' + (res.loggedIn ? 'is-ok' : 'is-warn');
        }
        await loadWorkProfile({ preserveMessage: true });
      } else {
        if (resEl) {
          resEl.textContent = res.error || 'Import failed';
          resEl.className = 'wp-inline-result is-err';
        }
      }
    } catch (e) {
      if (resEl) { resEl.textContent = e?.message || 'Import failed'; resEl.className = 'wp-inline-result is-err'; }
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function handleSave(root) {
    snapshotFormIntoState(root);
    state.saving = true;
    const saveBtn = document.getElementById('wp-save-btn');
    if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = 'Saving…'; }
    setStatus('Saving Work profile…');

    try {
      const providersPatch = {};
      const vendors = (state.registeredProviders || []).filter(rp => rp.name !== 'custom' && rp.name !== 'local');
      for (const rp of vendors) {
        const name = rp.name;
        const inputs = readProviderInputs(root, name);
        const pPatch = {};
        const secretFields = Array.isArray(rp.secretFields) && rp.secretFields.length
          ? rp.secretFields
          : (rp.isClaudeSub || name === 'claude-sub' ? ['setupToken'] : ['apiKey']);
        for (const sf of secretFields) {
          const clearKey = `${name}.${sf}`;
          if (state.clearedSecrets.has(clearKey)) {
            pPatch[sf] = null;
          } else if (typeof inputs[sf] === 'string' && inputs[sf].trim()) {
            pPatch[sf] = inputs[sf].trim();
          }
          // Empty string is omitted so existing saved secrets remain untouched.
        }
        for (const [k, v] of Object.entries(inputs)) {
          if (secretFields.includes(k)) continue;
          pPatch[k] = typeof v === 'string' ? v.trim() : v;
        }
        if (Object.keys(pPatch).length) providersPatch[name] = pPatch;
      }

      const customPatch = {};
      for (const removed of state.removedCustomPrefixes) {
        customPatch[removed] = null;
      }
      for (const row of state.customRows) {
        const prefix = (row.prefix || '').trim().toLowerCase();
        if (!prefix || !row.url) continue;
        if (row.originalPrefix && row.originalPrefix !== prefix) {
          customPatch[row.originalPrefix] = null;
        }
        const entry = {
          url: row.url.trim(),
          authHeader: row.authHeader || 'bearer',
        };
        if (state.clearedCustomKeys.has(row.originalPrefix || prefix)) {
          entry.key = null;
        } else if (row.key && row.key.trim()) {
          entry.key = row.key.trim();
        }
        customPatch[prefix] = entry;
      }

      const routingPreset = (root.querySelector('#wp-routing-preset')?.value || '').trim();
      const modelsPatch = {};
      for (const inp of root.querySelectorAll('[data-wp-tier]')) {
        const tier = inp.dataset.wpTier;
        const val = (inp.value || '').trim();
        modelsPatch[tier] = val || null;
      }

      const res = await apiJson('/api/profiles/work', {
        method: 'PUT',
        body: JSON.stringify({
          providers: providersPatch,
          customProviders: customPatch,
          routingPreset: routingPreset || null,
          models: modelsPatch,
        }),
      });

      if (!res.ok) {
        setStatus(res.error || 'Failed to save Work profile', 'err');
        if (typeof toast === 'function') toast(res.error || 'Failed to save Work profile', true);
        return;
      }

      state.clearedSecrets.clear();
      state.clearedCustomKeys.clear();
      state.removedCustomPrefixes.clear();
      state.profile = res.profile;
      state.customRows = buildCustomRows(res.profile?.customProviders);
      await loadWorkProfile({ preserveMessage: true });
      try { document.dispatchEvent(new CustomEvent('spore-work-profile-saved', { detail: { profile: state.profile } })); } catch {}
      setStatus('Work profile saved.', 'ok');
      if (typeof toast === 'function') toast('Work profile saved');
    } catch (e) {
      setStatus(e?.message || 'Save failed', 'err');
      if (typeof toast === 'function') toast(e?.message || 'Save failed', true);
    } finally {
      state.saving = false;
      const btn = document.getElementById('wp-save-btn');
      if (btn) { btn.disabled = false; btn.textContent = 'Save Work Profile'; }
    }
  }

  function bindEvents(root) {
    root.querySelectorAll('[data-wp-test]').forEach(btn => {
      btn.addEventListener('click', () => handleTestProvider(root, btn.dataset.wpTest, btn));
    });

    root.querySelectorAll('[data-wp-clear]').forEach(btn => {
      btn.addEventListener('click', () => {
        snapshotFormIntoState(root);
        state.clearedSecrets.add(btn.dataset.wpClear);
        render();
      });
    });

    root.querySelectorAll('[data-wp-undo]').forEach(btn => {
      btn.addEventListener('click', () => {
        snapshotFormIntoState(root);
        state.clearedSecrets.delete(btn.dataset.wpUndo);
        render();
      });
    });

    root.querySelector('[data-wp-cc-file]')?.addEventListener('change', (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        const ta = root.querySelector('[data-wp-cc-json]');
        if (ta) ta.value = String(reader.result || '');
      };
      reader.readAsText(file);
    });

    root.querySelector('[data-wp-cc-import]')?.addEventListener('click', (e) => {
      handleImportClaudeCreds(root, e.currentTarget);
    });

    root.querySelector('#wp-add-custom')?.addEventListener('click', () => {
      snapshotFormIntoState(root);
      state.customRows.push({
        id: state.nextRowId++,
        prefix: '',
        originalPrefix: '',
        url: '',
        key: '',
        keySet: false,
        authHeader: 'bearer',
        isNew: true,
      });
      render();
    });

    root.querySelectorAll('[data-wp-remove-custom]').forEach(btn => {
      btn.addEventListener('click', () => {
        snapshotFormIntoState(root);
        const id = Number(btn.dataset.wpRemoveCustom);
        const row = state.customRows.find(r => r.id === id);
        if (row?.originalPrefix) state.removedCustomPrefixes.add(row.originalPrefix);
        state.customRows = state.customRows.filter(r => r.id !== id);
        render();
      });
    });

    root.querySelectorAll('[data-wp-clear-custom]').forEach(btn => {
      btn.addEventListener('click', () => {
        snapshotFormIntoState(root);
        const id = Number(btn.dataset.wpClearCustom);
        const row = state.customRows.find(r => r.id === id);
        if (row) {
          state.clearedCustomKeys.add(row.originalPrefix || row.prefix);
          row.key = '';
        }
        render();
      });
    });

    root.querySelectorAll('[data-wp-test-custom]').forEach(btn => {
      btn.addEventListener('click', () => handleTestCustom(root, Number(btn.dataset.wpTestCustom), btn));
    });

    root.querySelector('#wp-save-btn')?.addEventListener('click', () => handleSave(root));
    root.querySelector('#wp-refresh-btn')?.addEventListener('click', () => loadWorkProfile());
  }

  async function loadWorkProfile({ preserveMessage = false } = {}) {
    if (!isCreatorUser()) return;
    const root = document.getElementById(ROOT_ID);
    if (!root) return;
    if (state.loading) return;
    state.loading = true;
    if (!state.loaded) render();
    try {
      const data = await apiJson('/api/profiles/work', { method: 'GET' });
      if (!data.ok) {
        root.innerHTML = `<div class="settings-note wp-err">Failed to load Work profile: ${escHtml(data.error || 'unknown error')}</div>`;
        return;
      }
      state.loaded = true;
      state.profile = data.profile || {};
      state.registeredProviders = Array.isArray(data.registeredProviders) ? data.registeredProviders : [];
      state.routingPresets = Array.isArray(data.routingPresets) ? data.routingPresets : [];
      state.routingTiers = Array.isArray(data.routingTiers) ? data.routingTiers : [];
      state.claudeCodeStatus = data.claudeCodeStatus || null;
      state.availableModels = Array.isArray(data.availableModels) ? data.availableModels : [];
      state.customRows = buildCustomRows(state.profile.customProviders);
      state.clearedSecrets.clear();
      state.clearedCustomKeys.clear();
      state.removedCustomPrefixes.clear();
      const prevMsg = preserveMessage ? document.getElementById(STATUS_ID)?.textContent : '';
      const prevCls = preserveMessage ? document.getElementById(STATUS_ID)?.className : '';
      render();
      if (preserveMessage && prevMsg) {
        const el = document.getElementById(STATUS_ID);
        if (el) { el.textContent = prevMsg; el.className = prevCls; }
      }
    } catch (e) {
      root.innerHTML = `<div class="settings-note wp-err">Failed to load Work profile: ${escHtml(e?.message || e)}</div>`;
    } finally {
      state.loading = false;
    }
  }

  // Register tab refresher if settings.js already defined _SETTINGS_TAB_REFRESHERS
  function attachTabRefresher() {
    if (typeof _SETTINGS_TAB_REFRESHERS === 'object' && _SETTINGS_TAB_REFRESHERS) {
      const prev = _SETTINGS_TAB_REFRESHERS.providers;
      _SETTINGS_TAB_REFRESHERS.providers = function () {
        if (typeof prev === 'function') { try { prev(); } catch {} }
        loadWorkProfile();
      };
    }
  }

  document.addEventListener('spore-settings-populated', () => {
    attachTabRefresher();
    loadWorkProfile();
  });

  document.addEventListener('spore-model-library-loaded', () => {
    state.primaryCombo?.refresh?.();
    for (const combo of state.tierCombos.values()) combo?.refresh?.();
  });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', attachTabRefresher);
  } else {
    attachTabRefresher();
  }

  window.WorkProfileSettings = {
    load: loadWorkProfile,
    refresh: () => loadWorkProfile(),
  };
})();
