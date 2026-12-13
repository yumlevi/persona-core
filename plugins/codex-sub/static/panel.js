(() => {
  'use strict';
  if (window.top !== window.self) return;
  const base = () => (typeof API === 'string' ? API : '') + '/api/plugins/codex-sub/';
  // Presentation only. The private plugin routes authorize every request.
  const allowed = () => typeof _authenticated !== 'undefined' && _authenticated === true &&
    typeof _userRole !== 'undefined' && _userRole === 'creator' &&
    window._chatgptSubAllowed === true;

  async function request(action, signal) {
    if (!allowed()) throw new Error('Unauthorized');
    const res = await fetch(base() + action, {
      credentials: 'same-origin', mode: 'same-origin', redirect: 'error', cache: 'no-store', signal,
      ...(action === 'status' ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }),
    });
    if (!res.ok) throw new Error('Unavailable');
    if (action === 'login' || action === 'status') return res.json();
  }

  function models(state) {
    if (state?.installed !== true || state.signedIn !== true || !Array.isArray(state.models)) return [];
    const result = new Map();
    for (const m of state.models) {
      if (typeof m?.id !== 'string') continue;
      const id = m.id.replace(/^chatgpt-sub\//, '');
      if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/.test(id)) continue;
      const label = typeof m.label === 'string' ? m.label.trim().slice(0, 100) : '';
      result.set(id, { spec: 'chatgpt-sub/' + id, label: label || id });
    }
    return [...result.values()];
  }

  // Never populate the instance-wide model library, routing presets or settings payload.
  window.ChatGPTSubscription = {
    allowed,
    async list() {
      const state = await request('status', AbortSignal.timeout(15000));
      return allowed() ? models(state) : [];
    },
  };

  // ── Settings model selectors ─────────────────────────────────────────────
  // While signed in, the account's models are offered in EVERY model
  // combobox (Settings tiers, Work profile, simple card, wizard) as an
  // in-memory overlay. They are never written to /api/models/library and
  // never rendered in the library pane, so nothing persists by accident.
  const PROVIDER = 'chatgpt-sub';
  let lastState = null;
  let inflight = null;

  function applyModels(state) {
    lastState = state || null;
    const library = window.ModelLibrary;
    if (typeof library?.setExtraEntries !== 'function') return;
    const entries = state ? models(state).map(m => ({
      provider: PROVIDER,
      modelId: m.spec.slice(PROVIDER.length + 1),
      label: m.label,
      enabled: true,
      capabilities: { tools: true, vision: true },
    })) : [];
    library.setExtraEntries(entries);
  }

  function syncModels() {
    if (!allowed()) return Promise.resolve(null);
    if (!inflight) {
      inflight = request('status', AbortSignal.timeout(15000))
        .then(state => { if (allowed()) applyModels(state); return state; })
        .catch(() => null)
        .finally(() => { inflight = null; });
    }
    return inflight;
  }

  function watchSettingsOpen() {
    const overlay = document.getElementById('settings-pane');
    if (!overlay) return;
    new MutationObserver(() => {
      if (overlay.classList.contains('settings-pane-open')) syncModels();
    }).observe(overlay, { attributes: true, attributeFilter: ['class'] });
  }

  function limitText(limit) {
    const n = limit?.remainingPercent;
    if (!Number.isFinite(n) || n < 0 || n > 100) return '';
    const label = typeof limit.label === 'string' && limit.label.trim() || 'Usage';
    const reset = typeof limit.resetAt === 'string' && Date.parse(limit.resetAt);
    return `${label}: ${n}% remaining` + (Number.isFinite(reset) ? ` · resets ${new Date(reset).toLocaleString()}` : '');
  }

  function showApproval(target, { url, userCode }) {
    // Match the device pages allowed by account.js. No queries, arbitrary redirects or credentials.
    if (typeof url !== 'string' || !/^https:\/\/auth\.openai\.com\/(?:codex\/)?device\/?$/.test(url) ||
        (userCode != null && (typeof userCode !== 'string' || !/^[A-Za-z0-9-]{4,32}$/.test(userCode)))) return false;
    const link = document.createElement('a');
    link.href = url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = 'Open OpenAI sign-in ↗';
    target.append(link);
    if (userCode) {
      const code = document.createElement('code');
      code.textContent = userCode;
      target.append(' and enter ', code, '. Keep this code private.');
    }
    return true;
  }

  function mount() {
    const host = document.getElementById('settings-providers-dynamic');
    const overlay = document.getElementById('settings-pane');
    const pane = document.querySelector('#settings-panes .settings-tab-pane[data-tab="providers"]');
    if (!host || !overlay || !pane) return;
    // Some host versions expose all provider registrations. Don't let their generic
    // renderers invent an API-key form or environment hint for this provider. The
    // tier provider <select>, on the other hand, must keep its chatgpt-sub option:
    // dropping it would silently pair the saved model id with another provider.
    function removeGenericForms() {
      for (const node of overlay.querySelectorAll('[data-provider-form="chatgpt-sub"], [data-wp-provider="chatgpt-sub"]')) {
        node.remove();
      }
    }
    const forms = new MutationObserver(removeGenericForms);
    for (const root of [host, document.getElementById('settings-work-profile-body')]) {
      if (root) forms.observe(root, { childList: true, subtree: true });
    }
    removeGenericForms();
    // Sibling, not part of the dynamically replaced API key forms.
    const card = document.createElement('div');
    card.className = 'settings-provider-group';
    card.id = 'chatgpt-sub-card';
    card.innerHTML = `
      <div class="settings-provider-head"><strong>ChatGPT subscription</strong><span class="settings-note" role="status"></span></div>
      <div class="settings-note">Pick a ChatGPT model in <strong>Settings → Models</strong> (a tier row or a preset) to use this subscription. It runs in your live web chats only, and their context goes to OpenAI and counts toward your Codex limits. Signing in does not change your defaults.</div>
      <div class="settings-note" data-details></div>
      <div class="settings-note" data-approval></div>
      <div class="settings-row wrap"></div>`;
    const status = card.querySelector('[role=status]');
    const details = card.querySelector('[data-details]');
    const approval = card.querySelector('[data-approval]');
    const actions = card.querySelector('.settings-row');
    let controller, expiry;
    const visible = () => allowed() && overlay.classList.contains('settings-pane-open') && pane.classList.contains('active') &&
      pane.contains(host) && !host.closest('.lu-sec-hidden, .settings-search-hidden');
    function clearApproval() {
      clearTimeout(expiry);
      approval.replaceChildren();
    }
    function close() {
      controller?.abort();
      controller = null;
      clearApproval();
      actions.replaceChildren();
      status.textContent = details.textContent = '';
      card.remove();
    }
    function button(text, action) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'settings-btn-secondary';
      b.textContent = text;
      b.onclick = event => { if (event.isTrusted && b.isConnected && visible()) run(action); };
      actions.append(b);
    }
    function pending(message) {
      status.textContent = message;
      details.textContent = 'After approval, refresh here. To start over, cancel this sign-in.';
      button('Cancel sign-in', 'cancel');
    }
    function render(state) {
      if (typeof state?.installed !== 'boolean' || typeof state.signedIn !== 'boolean') throw new Error('Invalid status');
      if (!state.pending || state.signedIn || !state.installed) clearApproval();
      if (!state.installed) {
        status.textContent = 'Codex is unavailable on this server.';
      } else if (state.signedIn) {
        status.textContent = 'Signed in';
        const limits = Array.isArray(state.limits) ? state.limits.map(limitText).filter(Boolean) : [];
        const available = models(state);
        for (const text of [available.length ? `Models: ${available.map(m => m.label).join(', ')}` : 'Models unavailable. Try refreshing.',
          ...(limits.length ? limits : ['Usage limits unavailable.']), 'To switch accounts, sign out and sign in again.']) {
          const line = document.createElement('div');
          line.textContent = text;
          details.append(line);
        }
        button('Sign out', 'logout');
      } else if (state.pending) {
        pending('Waiting for approval');
      } else {
        status.textContent = 'Not signed in';
        button('Sign in with ChatGPT', 'login');
      }
    }
    async function run(action) {
      const signal = controller.signal;
      actions.replaceChildren();
      details.replaceChildren();
      if (action !== 'status') clearApproval();
      status.textContent = action === 'login' ? 'Starting sign-in…' : 'Checking ChatGPT…';
      try {
        if (action === 'logout') {
          // Sign-out removes the models from every selector at once.
          applyModels(null);
          document.dispatchEvent(new Event('chatgpt-sub-signed-out'));
        }
        const data = await request(action, signal);
        if (signal.aborted || !visible()) return;
        if (action === 'login') {
          if (!data || !showApproval(approval, data)) {
            pending('Invalid approval link. Cancel and try again.');
          } else {
            pending('Waiting for approval');
            expiry = setTimeout(clearApproval, 15 * 60 * 1000);
          }
        } else {
          const state = action === 'status' ? data : await request('status', signal);
          applyModels(state);
          if (!signal.aborted && visible()) render(state);
        }
      } catch {
        if (signal.aborted) return;
        clearApproval();
        status.textContent = 'Could not reach ChatGPT. Refresh to check the connection.';
      } finally {
        if (!signal.aborted && visible()) button('Refresh status', 'status');
      }
    }
    function sync() {
      if (!visible()) return close();
      if (controller) return;
      host.before(card);
      controller = new AbortController();
      run('status');
    }
    const observer = new MutationObserver(sync);
    for (const el of [overlay, pane, host.closest('.settings-section')]) {
      if (el) observer.observe(el, { attributes: true, attributeFilter: ['class'] });
    }
    document.addEventListener('spore-settings-populated', sync);
    window.addEventListener('pagehide', close);
    window.addEventListener('pageshow', sync);
    sync();
  }
  function start() {
    mount();
    if (!allowed()) return;
    syncModels();
    watchSettingsOpen();
    // Settings (re)populated: the tier rows remount, so re-apply.
    document.addEventListener('spore-settings-populated', () => { if (lastState) applyModels(lastState); syncModels(); });
    // The library module may load after this script; re-apply once it has.
    document.addEventListener('spore-model-library-loaded', () => { if (lastState) applyModels(lastState); });
    window.addEventListener('pageshow', () => { if (lastState) applyModels(lastState); syncModels(); });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
})();
