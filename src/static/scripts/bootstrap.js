// bootstrap.js — small inline-bootstrap block from graph-viewer.html (lines
// 743-789 in the pre-split monolith). Loaded BEFORE app.js.

// ── Plugin frontend-asset loader ──
// Plugins declare browser JS via api.registerFrontendAsset(filename).
// Core serves the file at /api/plugins/<id>/static/<filename> and
// exposes the registry at /api/plugins/frontend-assets. We fetch the
// list synchronously-ish (fire-and-forget; assets attach to globals
// like window.WhisperSTT and the rest of the app reads those globals
// lazily). When a plugin is uninstalled the entry disappears from the
// list; on next page load no <script> is created.
(function loadPluginFrontendAssets() {
  const loaded = new Set();
  function loadAssets(assets) {
    for (const a of (assets || [])) {
      const key = (a.pluginId || a.appId || 'asset') + '/' + a.filename;
      if (loaded.has(key)) continue;
      loaded.add(key);
      const s = document.createElement('script');
      s.src = a.url;
      s.async = false; // Preserve declared order; later assets may depend on earlier ones.
      s.dataset.pluginAsset = key;
      document.head.appendChild(s);
    }
  }
  try {
    const base = (window.location.pathname.replace(/\/(graph|mobile)\/?$/, '') || '');
    fetch(base + '/api/plugins/frontend-assets')
      .then(r => r.ok ? r.json() : { assets: [] })
      .then(({ assets }) => loadAssets(assets))
      .catch(() => { /* silent: best-effort; missing assets just mean missing features */ });
    fetch(base + '/api/apps/frontend-assets')
      .then(r => r.ok ? r.json() : { assets: [] })
      .then(({ assets }) => loadAssets(assets))
      .catch(() => { /* silent: best-effort; missing assets just mean missing features */ });
  } catch { /* silent: best-effort */ }
})();

(function loadPluginAppLinks() {
  function ready(fn) {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', fn, { once: true });
    else fn();
  }
  function render(links) {
    const row = document.getElementById('desktop-dock-row');
    if (!row || !Array.isArray(links) || links.length === 0) return;
    const settings = document.getElementById('dock-settings');
    for (const link of links) {
      if (!link?.id || !link?.path || document.getElementById(`dock-plugin-${link.pluginId}-${link.id}`)) continue;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'desktop-dock-btn dock-plugin-app';
      btn.id = `dock-plugin-${link.pluginId}-${link.id}`;
      btn.title = link.label || link.id;
      const icon = document.createElement('span');
      icon.className = 'dock-icon';
      icon.setAttribute('aria-hidden', 'true');
      if (typeof link.icon === 'string' && link.icon.trim()) icon.innerHTML = link.icon;
      else icon.textContent = '*';
      const tip = document.createElement('span');
      tip.className = 'dock-tooltip';
      tip.textContent = link.label || link.id;
      btn.appendChild(icon);
      btn.appendChild(tip);
      btn.addEventListener('click', () => { window.location.href = link.path; });
      row.insertBefore(btn, settings || null);
    }
  }
  try {
    const base = (window.location.pathname.replace(/\/(graph|mobile)\/?$/, '') || '');
    fetch(base + '/api/apps/app-links')
      .then(r => r.ok ? r.json() : fetch(base + '/api/plugins/app-links').then(pr => pr.ok ? pr.json() : { links: [] }))
      .then(({ links }) => ready(() => render(links || [])))
      .catch(() => { /* silent: app links are optional */ });
  } catch { /* silent: app links are optional */ }
})();

// ── Browser-side Whisper STT ──
// Lives in plugins/whisper/static/whisper-stt.js and is loaded at boot
// by the plugin frontend-asset loader above when the whisper plugin is
// installed. Attaches to `window.WhisperSTT`.
//
// We seed `window.WhisperSTT` with a noop placeholder on script-parse
// so existing call sites that reference the bare `WhisperSTT`
// identifier (which resolves to `window.WhisperSTT` in browser scope)
// don't throw before the async plugin script finishes loading. The
// plugin script overwrites `window.WhisperSTT` with the real impl
// when it loads. If the plugin isn't installed, the noop stays put
// and `WhisperSTT.isReady()` returns false — no Whisper code runs.
if (typeof window !== 'undefined' && !window.WhisperSTT) {
  window.WhisperSTT = {
    init: async () => {},
    transcribe: async () => null,
    isReady: () => false,
    isLoading: () => false,
  };
}
