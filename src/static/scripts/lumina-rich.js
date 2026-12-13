/* Rich output in the web panel: chat widgets and artifacts.
   - Widgets: chat.js leaves a .w-slot for every ```widget block; this file
     draws it with widgets.js and turns clicks on switches and confirm buttons
     into ordinary chat turns for the agent.
   - Artifacts: cards in replies, the side panel (preview, code, versions) and
     the gallery view. Content always runs in a sandboxed frame.
   Loaded after lumina.js and widgets.js. */
(() => {
  'use strict';
  const L = window.Lumina;
  const W = window.SporeWidgets;
  if (!L || !W || !document.documentElement.classList.contains('lumina-on')) return;
  const { $, el, esc } = L;
  const BASE = (typeof API !== 'undefined' ? API : '') + '/api/plugins/lumina-artifacts';
  const messages = $('chat-messages');
  if (!messages) return;

  // ═══ Widgets in messages ═════════════════════════════════════════════════
  const decodeSpec = (b64) => { try { return decodeURIComponent(escape(atob(b64))); } catch { return ''; } };

  function describeAction(a) {
    if (a.kind === 'confirm') return `You approved: ${a.label.replace(/^Approved:\s*/, '')}`;
    return `You asked Persona to ${a.label.charAt(0).toLowerCase()}${a.label.slice(1)}`;
  }

  /** Draw every placeholder under `root`, restyle action messages, settle answered widgets. */
  function process(root) {
    if (!root || root.nodeType !== 1 || !root.isConnected) return false;
    let touchedArtifacts = false;
    let hydrated = false;

    // 1. Messages that are widget actions are shown as a quiet line, and remembered.
    const userBubbles = [];
    if (root.matches?.('.chat-msg.user:not([data-wchecked])')) userBubbles.push(root);
    for (const bubble of root.querySelectorAll('.chat-msg.user:not([data-wchecked])')) userBubbles.push(bubble);
    for (const bubble of userBubbles) {
      bubble.dataset.wchecked = '1';
      const action = W.parseAction(bubble.textContent);
      if (!action) continue;
      W.noteAction(action);
      bubble.textContent = describeAction(action);
      bubble.classList.add('w-action');
      bubble.closest('.chat-row')?.classList.add('w-action-row');
    }

    // 2. Widget placeholders.
    const widgetSlots = [];
    if (root.matches?.('.w-slot')) widgetSlots.push(root);
    else for (const slot of root.querySelectorAll('.w-slot')) widgetSlots.push(slot);
    for (const slot of widgetSlots) {
      const parent = slot.parentNode;
      const tpl = document.createElement('template');
      tpl.innerHTML = W.render(decodeSpec(slot.dataset.wspec || '')).trim();
      slot.replaceWith(tpl.content);
      if (parent && parent.nodeType === 1 && parent !== root) {
        W.hydrate(parent);
        hydrated = true;
      }
    }
    if (!hydrated && (widgetSlots.length || root.matches?.('.w, .w-chart') || root.querySelector('.w, .w-chart'))) {
      W.hydrate(root);
    }
    if (userBubbles.length) {
      W.hydrate(messages);
    }

    // 3. Artifact placeholders.
    const artSlots = [];
    if (root.matches?.('.art-slot')) artSlots.push(root);
    else for (const slot of root.querySelectorAll('.art-slot')) artSlots.push(slot);
    for (const slot of artSlots) {
      const id = slot.dataset.art;
      const v = Number(slot.dataset.v) || 0;
      const card = el('button', { class: 'art-card', type: 'button' });
      card.dataset.artifactOpen = id;
      if (v) card.dataset.v = String(v);
      slot.replaceWith(card);
      fillCard(card);
      touchedArtifacts = true;
    }
    if (touchedArtifacts || root === messages) syncCards();
    return touchedArtifacts;
  }

  function shouldIgnoreAddedNode(node) {
    if (!node || node.nodeType !== 1) return true;
    if (node.id === 'lu-working' || node.id === 'lu-waiting' || node.id === 'chat-welcome') return true;
    if (node.classList.contains('chat-tool-run')
        || node.classList.contains('chat-tool-event')
        || node.classList.contains('w-skel')
        || node.classList.contains('chat-typing')) return true;
    if (node.closest('#lu-working, #lu-waiting, .chat-tool-run')) return true;
    return false;
  }

  const pendingRoots = new Set();
  let queued = false;
  let dirtyTimer = null;
  function flushPendingRoots() {
    queued = false;
    if (!pendingRoots.size) return;
    const roots = Array.from(pendingRoots);
    pendingRoots.clear();
    if (roots.includes(messages)) {
      process(messages);
      return;
    }
    const filtered = [];
    for (const node of roots) {
      if (!node || !node.isConnected) continue;
      let ancestorQueued = false;
      for (const other of roots) {
        if (other !== node && other.isConnected && other.contains(node)) {
          ancestorQueued = true;
          break;
        }
      }
      if (!ancestorQueued) filtered.push(node);
    }
    for (const node of filtered) process(node);
  }
  const scheduleProcess = (node) => {
    if (node && node.nodeType === 1) pendingRoots.add(node);
    if (!pendingRoots.size || queued) return;
    queued = true;
    // Coalesce rapid mutations into a single RAF pass; if the tab is hidden,
    // wait briefly so we don't spin synchronously on every update.
    if (document.hidden) {
      if (!dirtyTimer) dirtyTimer = setTimeout(() => { dirtyTimer = null; flushPendingRoots(); }, 250);
      return;
    }
    requestAnimationFrame(flushPendingRoots);
  };
  new MutationObserver((records) => {
    // Only process added element subtrees that can contain user actions, widgets, or artifacts —
    // skip pure text-node streaming ticks and working/tool-run DOM churn.
    let added = false;
    for (const r of records) {
      for (const n of r.addedNodes) {
        if (shouldIgnoreAddedNode(n)) continue;
        pendingRoots.add(n);
        added = true;
      }
    }
    if (added) scheduleProcess();
  }).observe(messages, { childList: true, subtree: true });

  // A click on a switch or "Do it" is sent to the agent as a chat turn. The
  // browser never calls a device or an API itself.
  W.onAction = (action, text) => {
    if (typeof ws === 'undefined' || !ws || ws.readyState !== 1 || typeof _dispatchChat !== 'function') {
      if (typeof toast === 'function') toast('Not connected. Try again in a moment.', true);
      return false;
    }
    const input = $('chat-input');
    const draft = input ? input.value : '';
    const sent = _dispatchChat(text) !== false;
    if (input && draft) { input.value = draft; input.dispatchEvent(new Event('input', { bubbles: true })); }
    return sent;
  };

  // ═══ Artifacts ═══════════════════════════════════════════════════════════
  const ICONS = {
    app: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="4"/><path d="M3 9h18M9 21V9"/></svg>',
    doc: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5M9 13h6M9 17h4"/></svg>',
    svg: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="6" r="2.5"/><circle cx="18" cy="18" r="2.5"/><path d="M8.5 6H14a4 4 0 0 1 4 4v5.5M6 8.5V18h9.5"/></svg>',
  };
  const ARTS = new Map();          // id → summary from the server
  const content = new Map();       // `${id}@${v}` → { content, page }
  const missing = new Set();       // ids the server says we cannot open
  let cur = null, curV = 0, tab = 'preview', building = false, listLoaded = false;

  const get = async (path) => {
    const res = await fetch(BASE + path, { headers: typeof authHeaders === 'function' ? authHeaders() : {}, cache: 'no-store' });
    if (!res.ok) throw new Error(res.status === 404 ? 'not found' : `Server returned ${res.status}`);
    return res.json();
  };
  const latest = (a) => a.versions[a.versions.length - 1].v;
  const ver = (a, v) => a.versions.find((x) => x.v === v) || a.versions[a.versions.length - 1];
  const when = (iso) => {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })} · ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })}`;
  };
  const graphName = (slug) => (L.state?.graphs || []).find((g) => g.slug === slug)?.name || (slug === 'default' ? 'Default' : slug);

  async function loadList() {
    try {
      const data = await get('/list');
      ARTS.clear();
      for (const a of data.artifacts || []) ARTS.set(a.id, a);
      listLoaded = true;
      missing.clear();
    } catch (e) { console.warn('[artifacts] list', e); }
    $('art-count').textContent = ARTS.size ? String(ARTS.size) : '';
    for (const card of document.querySelectorAll('.art-card')) fillCard(card);
    if (document.body.dataset.view === 'artifacts') renderGallery();
    if (cur && ARTS.has(cur) && !building) renderHeader();
    return ARTS;
  }

  function fillCard(card) {
    const id = card.dataset.artifactOpen;
    const a = ARTS.get(id);
    const reqV = Number(card.dataset.v) || 0;
    if (!a || (reqV && !a.versions.some((x) => x.v === reqV))) {
      const fetchKey = reqV ? `${id}@${reqV}` : id;
      if (!a) {
        card.classList.toggle('missing', listLoaded);
        card.innerHTML = `<span class="art-card-ic" data-type="app">${ICONS.app}</span><span class="art-card-meta"><b>${listLoaded ? 'Artifact not available' : 'Artifact'}</b><span class="art-card-sub">${esc(id)}</span></span>`;
      }
      if (listLoaded && !missing.has(fetchKey)) {
        missing.add(fetchKey);
        get(`/meta?id=${encodeURIComponent(id)}`).then((meta) => {
          ARTS.set(meta.id, meta);
          if (cur === meta.id && !building) renderHeader();
          if (document.body.dataset.view === 'artifacts') renderGallery();
          for (const c of document.querySelectorAll(`.art-card[data-artifact-open="${CSS.escape(meta.id)}"]`)) fillCard(c);
        }, () => {});
      }
      if (!a) return;
    }
    card.classList.remove('missing');
    const v = reqV || latest(a);
    card.dataset.v = String(v);
    card.innerHTML = `<span class="art-card-ic" data-type="${a.kind}">${ICONS[a.kind] || ICONS.app}</span>
      <span class="art-card-meta"><b>${esc(a.title)}</b><span class="art-card-sub">${esc(a.kindLabel)} · v${v}</span></span>
      <span class="art-card-go">Open<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="m9 6 6 6-6 6"/></svg></span>`;
  }

  // ── Panel ────────────────────────────────────────────────────────────────
  const panel = el('aside', { class: 'art-panel', id: 'art-panel', 'aria-hidden': 'true', 'aria-label': 'Artifact' }, `
    <div class="art-resize" id="art-resize" title="Drag to resize"></div>
    <header class="art-head">
      <div class="art-head-l"><div class="art-title" id="art-title">Artifact</div><div class="art-sub" id="art-sub"></div></div>
      <div class="art-head-r">
        <button class="art-ibtn" id="art-copy" title="Copy source" aria-label="Copy source" type="button">
          <svg class="i-copy" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="12" height="12" rx="2.5"/><path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1"/></svg>
          <svg class="i-done" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12 5 5 9-10"/></svg>
        </button>
        <button class="art-ibtn" id="art-newtab" title="Open in new tab" aria-label="Open in new tab" type="button"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/></svg></button>
        <button class="art-ibtn" id="art-close" title="Close (Esc)" aria-label="Close" type="button"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M6 6l12 12M18 6 6 18"/></svg></button>
      </div>
    </header>
    <div class="art-bar">
      <div class="art-tabs" role="tablist"><button class="art-tab active" data-tab="preview" type="button">Preview</button><button class="art-tab" data-tab="code" type="button">Code</button></div>
      <div class="art-versions">
        <button class="art-ibtn sm" id="art-prev" title="Previous version" aria-label="Previous version" type="button"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="m15 6-6 6 6 6"/></svg></button>
        <div class="art-ver-wrap"><button class="art-ver-btn" id="art-ver-btn" type="button">v1</button><div class="art-ver-menu" id="art-ver-menu" hidden></div></div>
        <button class="art-ibtn sm" id="art-next" title="Next version" aria-label="Next version" type="button"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="m9 6 6 6-6 6"/></svg></button>
      </div>
    </div>
    <div class="art-stage">
      <iframe class="art-frame" id="art-frame" sandbox="allow-scripts" referrerpolicy="no-referrer" title="Artifact preview"></iframe>
      <pre class="art-code" id="art-code" hidden></pre>
      <div class="art-stage-note" id="art-stage-note" hidden></div>
      <div class="art-building" aria-hidden="true"></div>
    </div>
    <footer class="art-foot">
      <span class="art-note" id="art-note"></span>
      <button class="art-memory" id="art-memory" type="button" title="Show in memory graph"><i></i><span id="art-memory-label">In memory</span></button>
    </footer>`);
  L.main.after(panel);
  const frame = $('art-frame'), codeEl = $('art-code'), stageNote = $('art-stage-note');
  const verBtn = $('art-ver-btn'), verMenu = $('art-ver-menu'), prevBtn = $('art-prev'), nextBtn = $('art-next');

  function renderCode(text) {
    codeEl.textContent = '';
    const lines = String(text).replace(/\n$/, '').split('\n');
    const frag = document.createDocumentFragment();
    lines.forEach((line, i) => {
      const row = document.createElement('span');
      row.className = 'ln';
      const no = document.createElement('i');
      no.textContent = String(i + 1);
      row.append(no, document.createTextNode(line || ' '));
      frag.appendChild(row);
    });
    codeEl.appendChild(frag);
  }

  async function getContent(id, v) {
    const key = `${id}@${v}`;
    if (!content.has(key)) {
      const data = await get(`/content?id=${encodeURIComponent(id)}&v=${v}`);
      content.set(key, { content: data.content, page: data.page });
    }
    return content.get(key);
  }

  function setTab(next) {
    tab = next === 'code' ? 'code' : 'preview';
    for (const b of panel.querySelectorAll('.art-tab')) b.classList.toggle('active', b.dataset.tab === tab);
    frame.hidden = tab !== 'preview' || !stageNote.hidden;
    codeEl.hidden = tab !== 'code' || !stageNote.hidden;
  }

  function note(text) {
    stageNote.hidden = !text;
    stageNote.textContent = text || '';
    setTab(tab);
  }

  const isPhone = () => document.documentElement.classList.contains('lumina-mobile');

  function syncMemoryButton() {
    const btn = $('art-memory');
    if (btn) btn.hidden = isPhone();
  }

  function renderHeader() {
    const a = ARTS.get(cur);
    if (!a) return;
    const v = ver(a, curV), n = latest(a);
    $('art-title').textContent = a.title;
    $('art-sub').textContent = `${a.kindLabel} · ${when(v.when)}`;
    verBtn.innerHTML = `v${curV}<span> of ${n}</span>`;
    prevBtn.disabled = curV <= a.versions[0].v;
    nextBtn.disabled = curV >= n;
    $('art-note').textContent = v.note;
    $('art-memory-label').textContent = `In memory · ${graphName(a.graph)}`;
    syncMemoryButton();
    verMenu.innerHTML = a.versions.slice().reverse().map((x) => `
      <button class="art-ver-item ${x.v === curV ? 'active' : ''}" data-v="${x.v}" type="button"><b>v${x.v}</b><span>${esc(x.note)}</span><em>${esc(when(x.when))}</em></button>`).join('');
    panel.dataset.type = a.kind;
    syncCards();
  }

  let showToken = 0;
  async function show(id, v, opts = {}) {
    const reqV = Number(v) || 0;
    let a = ARTS.get(id);
    if (!a || (reqV && !a.versions.some((x) => x.v === reqV))) {
      try {
        const meta = await get(`/meta?id=${encodeURIComponent(id)}`);
        ARTS.set(meta.id, meta);
        a = meta;
        $('art-count').textContent = ARTS.size ? String(ARTS.size) : '';
        for (const c of document.querySelectorAll(`.art-card[data-artifact-open="${CSS.escape(id)}"]`)) fillCard(c);
        if (document.body.dataset.view === 'artifacts') renderGallery();
      } catch {
        if (!a) { await loadList(); a = ARTS.get(id); }
      }
    }
    if (!a) { if (typeof toast === 'function') toast('That artifact is not available.', true); return; }
    building = false;
    panel.classList.remove('is-building');
    cur = id;
    curV = ver(a, reqV || latest(a)).v;
    renderHeader();
    open();
    const token = ++showToken;
    note('');
    setTab(opts.tab || tab);
    try {
      const data = await getContent(id, curV);
      if (token !== showToken) return;
      frame.srcdoc = data.page;
      renderCode(data.content);
    } catch (e) {
      if (token !== showToken) return;
      frame.srcdoc = '';
      note(`This version could not be loaded (${e.message}).`);
    }
    // Refresh metadata in the background so version switcher stays current
    // even when opening an older version card (e.g. clicking a v1 card after v2 exists).
    get(`/meta?id=${encodeURIComponent(id)}`).then((meta) => {
      const prev = ARTS.get(id);
      if (!prev || prev.versions.length !== meta.versions.length || prev.updated !== meta.updated) {
        ARTS.set(meta.id, meta);
        if (cur === id && !building) renderHeader();
        if (document.body.dataset.view === 'artifacts') renderGallery();
      }
    }, () => {});
  }

  function open() {
    if (document.body.classList.contains('art-open')) return;
    document.body.classList.add('art-open');
    panel.setAttribute('aria-hidden', 'false');
    afterLayout();
  }
  function close() {
    document.body.classList.remove('art-open');
    panel.setAttribute('aria-hidden', 'true');
    panel.classList.remove('is-building');
    verMenu.hidden = true;
    building = false;
    cur = null;
    showToken++;
    syncCards();
    afterLayout();
  }
  const afterLayout = () => setTimeout(() => window.dispatchEvent(new Event('resize')), 340);

  function syncCards() {
    for (const c of document.querySelectorAll('[data-artifact-open]')) {
      c.classList.toggle('active', !building && c.dataset.artifactOpen === cur && Number(c.dataset.v || 0) === curV);
    }
  }

  for (const b of panel.querySelectorAll('.art-tab')) b.addEventListener('click', () => setTab(b.dataset.tab));
  $('art-close').addEventListener('click', close);
  prevBtn.addEventListener('click', () => { if (cur) show(cur, curV - 1); });
  nextBtn.addEventListener('click', () => { if (cur) show(cur, curV + 1); });
  verBtn.addEventListener('click', (e) => { e.stopPropagation(); if (!building && cur) verMenu.hidden = !verMenu.hidden; });
  verMenu.addEventListener('click', (e) => {
    const item = e.target.closest('[data-v]');
    if (!item) return;
    verMenu.hidden = true;
    show(cur, Number(item.dataset.v));
  });
  document.addEventListener('click', (e) => { if (!verMenu.hidden && !e.target.closest('.art-ver-wrap')) verMenu.hidden = true; });
  $('art-newtab').addEventListener('click', async () => {
    if (!cur || building) return;
    const a = ARTS.get(cur);
    try {
      const data = await getContent(cur, curV);
      // The new tab holds only a sandboxed frame: the artifact gets the same
      // locked-down origin there as in the panel, never this site's own.
      const attr = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;');
      const shell = `<!doctype html><html><head><meta charset="utf-8"><title>${esc(a.title)}</title><style>html,body{height:100%;margin:0;background:#0e0e13}iframe{display:block;width:100%;height:100%;border:0}</style></head><body><iframe sandbox="allow-scripts" referrerpolicy="no-referrer" srcdoc="${attr(data.page)}"></iframe></body></html>`;
      const url = URL.createObjectURL(new Blob([shell], { type: 'text/html' }));
      window.open(url, '_blank', 'noopener');
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    } catch (e) { if (typeof toast === 'function') toast('Could not open the artifact.', true); }
  });
  const copyBtn = $('art-copy');
  copyBtn.addEventListener('click', async () => {
    if (!cur || building) return;
    try {
      const data = await getContent(cur, curV);
      await navigator.clipboard.writeText(data.content);
      copyBtn.classList.add('done');
      setTimeout(() => copyBtn.classList.remove('done'), 1200);
    } catch { if (typeof toast === 'function') toast('Could not copy.', true); }
  });
  $('art-memory').addEventListener('click', () => {
    if (!cur || building) return;
    if (isPhone()) {
      if (typeof toast === 'function') toast('Memory Graph is available on tablet and desktop.');
      return;
    }
    const a = ARTS.get(cur);
    L.showSection('graphs');
    L.setGraphMode('inspect');
    Promise.resolve(L.views.explorer?.focus?.(a.graph, a.node)).catch(() => {});
  });
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && document.body.classList.contains('art-open') && !document.querySelector('dialog[open]')) close();
  });

  const NARROW_OVERLAY_MQ = window.matchMedia('(max-width: 1100px)');
  const clearInlineArtWidthIfNarrow = () => {
    if (NARROW_OVERLAY_MQ.matches) {
      document.body.style.removeProperty('--art-w');
    }
    syncMemoryButton();
  };
  NARROW_OVERLAY_MQ.addEventListener('change', clearInlineArtWidthIfNarrow);
  window.addEventListener('resize', clearInlineArtWidthIfNarrow, { passive: true });
  clearInlineArtWidthIfNarrow();

  const handle = $('art-resize');
  handle.addEventListener('pointerdown', (e) => {
    if (NARROW_OVERLAY_MQ.matches) return;
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    document.body.classList.add('art-resizing');
    const move = (ev) => {
      if (NARROW_OVERLAY_MQ.matches) {
        document.body.style.removeProperty('--art-w');
        return;
      }
      const w = Math.min(Math.max(window.innerWidth - ev.clientX, 380), Math.max(380, window.innerWidth - 520));
      document.body.style.setProperty('--art-w', w + 'px');
    };
    const up = () => { handle.removeEventListener('pointermove', move); document.body.classList.remove('art-resizing'); afterLayout(); };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up, { once: true });
    handle.addEventListener('pointercancel', up, { once: true });
  });

  document.addEventListener('click', (e) => {
    const c = e.target.closest('[data-artifact-open]');
    if (!c || c.classList.contains('missing')) return;
    const id = c.dataset.artifactOpen;
    const v = Number(c.dataset.v || 0);
    if (!building && cur === id && (!v || curV === v) && document.body.classList.contains('art-open')) { close(); return; }
    show(id, v);
  });

  // ── Gallery ──────────────────────────────────────────────────────────────
  const navBtn = el('button', { class: 'lu-nav-btn', type: 'button' }, `${L.svg('<rect x="3" y="3" width="18" height="18" rx="4"/><path d="M3 9h18M9 21V9"/>')}<span>Artifacts</span><span class="lu-count" id="art-count"></span>`);
  navBtn.dataset.nav = 'artifacts';
  document.querySelector('#lu-sidebar .lu-nav-btn[data-nav="graphs"]')?.after(navBtn);
  navBtn.addEventListener('click', () => { L.showSection('artifacts'); loadList(); });
  const view = el('section', { class: 'art-view', id: 'art-view' }, `
    <div class="art-view-head"><h2>Artifacts</h2><p>Things Persona has made. Each one is versioned and stored as a node in memory.</p></div>
    <div class="art-view-body"><div class="art-gallery" id="art-gallery"></div></div>`);
  L.main.append(view);

  function renderGallery() {
    const grid = $('art-gallery');
    if (!ARTS.size) {
      grid.innerHTML = `<div class="art-empty" style="grid-column:1/-1">${listLoaded ? 'Nothing here yet. Ask Persona to make something you would want to keep, like a small control panel, a written plan or a diagram.' : 'Loading…'}</div>`;
      return;
    }
    grid.innerHTML = [...ARTS.values()].map((a) => {
      const v = ver(a, latest(a));
      return `
        <button class="art-tile" data-artifact-open="${esc(a.id)}" data-v="${v.v}" type="button">
          <div class="art-thumb" data-type="${a.kind}"><iframe data-thumb="${esc(a.id)}" sandbox="allow-scripts" referrerpolicy="no-referrer" tabindex="-1" title="" loading="lazy"></iframe><span class="art-thumb-type">${ICONS[a.kind] || ICONS.app}${esc(a.kindLabel)}</span></div>
          <div class="art-tile-meta"><b>${esc(a.title)}</b><span>${esc(a.kindLabel)} · ${a.versions.length} version${a.versions.length > 1 ? 's' : ''} · ${esc(when(v.when))}</span></div>
          <div class="art-tile-mem"><i></i>${esc(graphName(a.graph))} graph</div>
        </button>`;
    }).join('');
    for (const f of grid.querySelectorAll('iframe[data-thumb]')) {
      const a = ARTS.get(f.dataset.thumb);
      getContent(a.id, latest(a)).then((data) => { f.srcdoc = data.page; }, () => {});
    }
    syncCards();
  }

  // ── Live: a turn that makes or changes an artifact ───────────────────────
  // The panel waits for as long as the turn runs: a model can take minutes to write a large page.
  // Only once the turn is over, and a few more looks find nothing, does the waiting state give up.
  let before = null, pollTimer = null, turnOver = false;
  const fresh = new Map();   // artifacts made or changed in the running turn: id → version

  function startBuilding() {
    if (before) return;
    before = new Map([...ARTS.values()].map((a) => [a.id, latest(a)]));
    const autoOpenPanel = !isPhone();
    building = autoOpenPanel;
    if (autoOpenPanel) {
      cur = null;
      panel.classList.add('is-building');
      $('art-title').textContent = 'New artifact';
      $('art-sub').textContent = 'Persona is writing…';
      verBtn.textContent = '…';
      prevBtn.disabled = nextBtn.disabled = true;
      $('art-note').textContent = '';
      $('art-memory-label').textContent = 'Saving to memory…';
      syncMemoryButton();
      frame.srcdoc = '';
      codeEl.textContent = '';
      note('Persona is writing this now. It opens here as soon as it is saved.');
      open();
      syncCards();
    }
    let tries = 0, after = 0, busy = false;
    turnOver = false;
    clearInterval(pollTimer);
    const timer = pollTimer = setInterval(async () => {
      if (busy) return;
      busy = true;
      try { await loadList(); } finally { busy = false; }
      if (pollTimer !== timer) return;
      const changed = [...ARTS.values()].filter((a) => (before?.get(a.id) || 0) < latest(a));
      if (!changed.length) {
        if ((turnOver && ++after > 3) || ++tries > 2600) stopBuilding();
        return;
      }
      for (const a of changed) fresh.set(a.id, latest(a));
      const a = changed[0];
      const watching = building && !isPhone();   // false on phones or when closed by hand while waiting
      stopBuilding();
      if (watching) show(a.id, latest(a), { tab: 'preview' });
    }, 700);
  }
  function stopBuilding() {
    clearInterval(pollTimer);
    pollTimer = null;
    before = null;
    if (building) { building = false; panel.classList.remove('is-building'); if (!cur) close(); }
  }

  /** At the end of a turn: a new artifact the reply did not point to still gets its card. */
  function finishTurn() {
    W.settle(messages);
    if (pollTimer) { turnOver = true; return setTimeout(finishTurn, 900); }
    if (!fresh.size) return;
    const bubbles = messages.querySelectorAll('.chat-msg.assistant');
    const last = bubbles[bubbles.length - 1];
    for (const [id, v] of fresh) {
      const shown = [...messages.querySelectorAll('.art-card')].some((c) => c.dataset.artifactOpen === id && Number(c.dataset.v) === v);
      if (shown || !last) continue;
      const card = el('button', { class: 'art-card', type: 'button' });
      card.dataset.artifactOpen = id;
      card.dataset.v = String(v);
      last.appendChild(card);
      fillCard(card);
    }
    fresh.clear();
    syncCards();
  }

  L.onFrame((msg) => {
    if (!msg || typeof msg.type !== 'string') return;
    // Background chats can create/update artifacts too — keep the local list
    // in sync when any chat finishes or runs an artifact tool.
    if (!L.isOnScreen(msg)) {
      if (msg.type === 'chat:done') loadList();
      return;
    }
    if (msg.type === 'chat:tool' && (msg.tool === 'artifact_create' || msg.tool === 'artifact_update')) startBuilding();
    else if (msg.type === 'chat:done' || msg.type === 'chat:error') finishTurn();
    else if (msg.type === 'chat:history') {
      scheduleProcess(messages);
      loadList();
    }
  });

  window.SporeArtifacts = { show, close, reload: loadList };
  process(messages);
  loadList();
})();
