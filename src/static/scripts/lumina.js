// lumina.js — the Persona Lumina shell (design export v1.0.0).
//
// Builds the left rail and the main stage around the existing panels, draws the
// fluted-glass prism and the six-stem mark, and adds separate web chats: each
// chat has its own history on the server (`web:chat:<id>`). The one continuous
// conversation the app always had is not listed here. A connection with no
// signed-in user still chats in it, because web chats are stored per user.
//
// Loaded after the other scripts and before boot.js. It reaches into chat.js
// state (chatBusy, streamingMsgEl, ...) by name on purpose: those are the same
// globals every other script here shares.
(() => {
  'use strict';
  if (!document.documentElement.classList.contains('lumina')) return;
  // Lumina is dark only, so first-run setup has no "pick a theme" step. Steps that were
  // marked optional by position are re-keyed first, because removing a step shifts positions.
  try {
    for (const mode of Object.keys(OB_STEP_MAP)) {
      for (const n of OB_OPTIONAL_BY_MODE[mode] || []) { const key = OB_STEP_MAP[mode][n - 1]; if (key) OB_OPTIONAL_KEYS_BY_MODE[mode].add(key); }
      OB_OPTIONAL_BY_MODE[mode]?.clear();
      OB_STEP_MAP[mode] = OB_STEP_MAP[mode].filter((key) => key !== '2');
    }
  } catch { /* onboarding.js not on this page */ }

  // Lumina runs at all viewport widths (desktop + responsive mobile).
  // Phone mode = narrow viewports (< 640px) that are NOT tablet/foldable-wide.
  // Unfolded foldables (~690–840px, ~square/tablet AR) and tablets get the full workspace
  // (Memory Graphs, Workspace, Activity) with an overlay sidebar; regular phones stay focused
  // on Chat, Artifacts, and Settings.
  document.documentElement.classList.add('lumina-on');
  const mobileMQ = window.matchMedia('(max-width: 639px), (max-width: 768px) and (max-aspect-ratio: 3/4)');
  const isPhone = () => mobileMQ.matches;
  const PHONE_HIDDEN_SECTIONS = new Set(['graphs', 'files', 'activity']);
  const syncMobileClass = () => document.documentElement.classList.toggle('lumina-mobile', isPhone());
  syncMobileClass();

  const MAIN = 'web:control-panel';
  const WEB_CHAT_RE = /^web:chat:[a-z0-9][a-z0-9-]{5,39}$/;
  const CLI_SESSION_RE = /^cli:[^@\s]+@.+$/;
  const isCliSessionId = (sid) => CLI_SESSION_RE.test(String(sid || ''));
  const sessionIdFromMsg = (msg) => {
    const raw = String(msg?.sessionId || '');
    if (WEB_CHAT_RE.test(raw) || CLI_SESSION_RE.test(raw)) return raw;
    return MAIN;
  };
  const $ = (id) => document.getElementById(id);
  const el = (tag, attrs = {}, html = '') => {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v === false || v == null) continue;
      if (k === 'class') node.className = v; else node.setAttribute(k, v === true ? '' : v);
    }
    if (html) node.innerHTML = html;
    return node;
  };
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const store = {
    get(key, fallback = null) { try { const v = localStorage.getItem('lumina:' + key); return v == null ? fallback : JSON.parse(v); } catch { return fallback; } },
    set(key, value) { try { localStorage.setItem('lumina:' + key, JSON.stringify(value)); } catch { /* private mode */ } },
  };

  // ── Icons ───────────────────────────────────────────────────────────────
  const svg = (paths, size = 15, sw = 1.7) => `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
  const IC = {
    lock: '<rect x="4" y="10" width="16" height="11" rx="2"/><path d="M7 10V7a5 5 0 0 1 10 0v3M12 15v2"/>',
    search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
    rail: '<rect x="3" y="4" width="18" height="16" rx="3"/><path d="M9 4v16"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    chat: '<path d="M21 12a8.5 8.5 0 0 1-12.5 7.5L4 20l1.2-4A8.5 8.5 0 1 1 21 12Z"/>',
    graphs: '<circle cx="12" cy="5" r="2.2"/><circle cx="5.5" cy="17.5" r="2.2"/><circle cx="18.5" cy="17.5" r="2.2"/><path d="M10.8 7 6.7 15.5M13.2 7l4.1 8.5M7.7 17.5h8.6"/>',
    files: '<path d="M3 7a2 2 0 0 1 2-2h4.5l2 2H19a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/>',
    activity: '<path d="M3 12h4l2.5-6 4 12 2.5-6H21"/>',
    settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z"/>',
    chev: '<path d="m8 9 4-4 4 4M8 15l4 4 4-4"/>',
    pencil: '<path d="M4 20h4L19 9l-4-4L4 16v4ZM13.5 6.5l4 4"/>',
    bookmark: '<path d="M6 4.5A1.5 1.5 0 0 1 7.5 3h9A1.5 1.5 0 0 1 18 4.5V21l-6-3.8L6 21V4.5Z"/>',
    bookmarkSolid: '<path d="M6 4.5A1.5 1.5 0 0 1 7.5 3h9A1.5 1.5 0 0 1 18 4.5V21l-6-3.8L6 21V4.5Z" fill="currentColor"/>',
    trash: '<path d="M4 7h16M9 7V4h6v3M6.5 7l1 13h9l1-13M10 11v5M14 11v5"/>',
    terminal: '<path d="m5 8 4 4-4 4M12 16h7"/><rect x="2.5" y="3.5" width="19" height="17" rx="3"/>',
    desktop: '<rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 20h8M12 17v3"/>',
    contrast: '<circle cx="12" cy="12" r="9"/><path d="M12 3a9 9 0 0 0 0 18Z" fill="currentColor" stroke="none"/>',
    menu: '<path d="M5 9h14M5 15h9"/>',
    compose: '<path d="M12 5H6a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-6"/><path d="M18.5 3.5a2.1 2.1 0 0 1 3 3L12 16l-4 1 1-4 9.5-9.5Z"/>',
    back: '<path d="m15 18-6-6 6-6"/>',
    chevR: '<path d="m9 6 6 6-6 6"/>',
    model: '<path d="M12 3l1.9 5.3L19 10l-5.1 1.7L12 17l-1.9-5.3L5 10l5.1-1.7L12 3Z"/>',
    link: '<path d="M10 13a5 5 0 0 0 7.07 0l2.83-2.83a5 5 0 0 0-7.07-7.07L11 4.93"/><path d="M14 11a5 5 0 0 0-7.07 0L4.1 13.83a5 5 0 0 0 7.07 7.07L13 19.07"/>',
    user: '<circle cx="12" cy="8" r="4"/><path d="M5 20a7 7 0 0 1 14 0"/>',
    sliders: '<path d="M4 6h16M4 12h16M4 18h16"/><circle cx="9" cy="6" r="2" fill="currentColor"/><circle cx="15" cy="12" r="2" fill="currentColor"/><circle cx="11" cy="18" r="2" fill="currentColor"/>',
    backup: '<path d="M12 3v12m0 0-4-4m4 4 4-4"/><path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/>',
    volume: '<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M18.8 5.5a9 9 0 0 1 0 13"/>',
    phone: '<path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6A19.79 19.79 0 0 1 2.12 4.18 2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z"/>',
    mic: '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21"/>',
    micOff: '<line x1="2" y1="2" x2="22" y2="22"/><path d="M18.89 13.23A7.12 7.12 0 0 0 19 12v-1"/><path d="M5 11v1a7 7 0 0 0 12 4.95"/><path d="M15 9.34V5a3 3 0 0 0-5.68-1.33"/><path d="M9 9v3a3 3 0 0 0 5.12 2.12"/><line x1="12" y1="19" x2="12" y2="22"/>',
    waveform: '<path d="M4 10v4M8 7v10M12 4v16M16 7v10M20 10v4"/>',
    stopSq: '<rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor"/>',
    file: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/>',
    folder: '<path d="M3 6a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6z"/>',
  };
  let markSeq = 0;
  // Chromatic Meniscus Orb SVG fallback (used when WebGL is unavailable and for static chat avatars).
  function markSvg(size = 20) {
    const id = 'lu-orb-' + (++markSeq);
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-1 -1 2 2" width="${size}" height="${size}" aria-hidden="true" style="overflow:visible;display:block">`
      + `<defs>`
      + `<radialGradient id="${id}-r" cx="0" cy="0" r="1" gradientUnits="userSpaceOnUse">`
      + `<stop offset="0%" stop-color="#000000"/><stop offset="56%" stop-color="#000000"/><stop offset="65%" stop-color="#850608"/>`
      + `<stop offset="71%" stop-color="#ff3608"/><stop offset="77%" stop-color="#ffc012"/><stop offset="82%" stop-color="#22f568"/>`
      + `<stop offset="88%" stop-color="#0ce6ff"/><stop offset="94%" stop-color="#1545ff"/><stop offset="99%" stop-color="#5a1ef0"/><stop offset="100%" stop-color="#10183a"/>`
      + `</radialGradient>`
      + `<radialGradient id="${id}-f1" cx="0.58" cy="-0.48" r="0.34" gradientUnits="userSpaceOnUse">`
      + `<stop offset="0%" stop-color="#fffaf0" stop-opacity="0.95"/><stop offset="48%" stop-color="#ffd26a" stop-opacity="0.45"/><stop offset="100%" stop-color="#ff5500" stop-opacity="0"/>`
      + `</radialGradient>`
      + `<radialGradient id="${id}-f2" cx="-0.56" cy="0.50" r="0.36" gradientUnits="userSpaceOnUse">`
      + `<stop offset="0%" stop-color="#dcfbff" stop-opacity="0.9"/><stop offset="48%" stop-color="#16dcff" stop-opacity="0.42"/><stop offset="100%" stop-color="#2240ff" stop-opacity="0"/>`
      + `</radialGradient>`
      + `<clipPath id="${id}-c"><circle cx="0" cy="0" r="0.96"/></clipPath>`
      + `</defs>`
      + `<g clip-path="url(#${id}-c)"><circle cx="0" cy="0" r="0.96" fill="url(#${id}-r)"/>`
      + `<circle cx="0" cy="0" r="0.96" fill="url(#${id}-f1)"/><circle cx="0" cy="0" r="0.96" fill="url(#${id}-f2)"/>`
      + `<ellipse cx="-0.025" cy="0.02" rx="0.63" ry="0.60" transform="rotate(-18)" fill="#000000"/></g>`
      + `<circle cx="0" cy="0" r="0.95" fill="none" stroke="#8cb6ff" stroke-opacity="0.55" stroke-width="0.045"/></svg>`;
  }
  if (window.BRAND) {
    window.BRAND.chatLogo = markSvg(18);
    window.BRAND.name = 'Persona';
  }
  // Node colours from the design tokens. core.js keeps six families; map each to its token.
  const family = (name, hex) => {
    const n = parseInt(hex.slice(1), 16);
    return { name, stroke: hex, fill: `rgba(${n >> 16}, ${(n >> 8) & 255}, ${n & 255}, 0.14)`, glyph: hex };
  };
  window._buildFAM = () => ({
    meta: family('Meta', '#34d399'),
    people: family('People', '#fbbf24'),
    mind: family('Mind', '#c084fc'),
    event: family('Events', '#60a5fa'),
    thing: family('Things', '#2dd4bf'),
    affect: family('Affect', '#f472b6'),
  });
  try { FAM = window._buildFAM(); } catch { /* core.js not loaded: nothing to recolour */ }
  // The guided tour points at the old dock, which this shell replaces.
  window.maybeStartFirstRunTour = () => {};

  // Shared with lumina-views.js, which loads next and registers the Graphs, Workspace and Activity views.
  window.Lumina = { MAIN, $, el, esc, svg, IC, store, views: {}, isOnScreen: (msg) => sessionIdFromMsg(msg) === S.current, onFrame: (fn) => frameListeners.push(fn), main: null, graphColor: (i) => graphColor(i), isCreator: () => isCreator() };

  // ── State ───────────────────────────────────────────────────────────────
  const S = {
    view: 'home',            // home | chat | graphs | files | activity | settings
    section: 'chat',         // which nav item is lit
    gmode: store.get('gmode', 'overview'),   // overview | inspect | legacy (the older full graph editor)
    fmode: 'browse',         // browse | manage (the older file manager)
    amode: 'feed',           // feed | system | tokens
    current: MAIN,           // session id shown in the chat column
    loadingChat: null,       // session id waiting for its chat:history frame (keeps home screen hidden)
    loadingRetries: 0,       // retry counter while waiting for chat:history
    chats: [],               // from the server: [{sessionId,title,updated,messages,busy}]
    cliSessions: [],         // live Persona Code / Desktop sessions: [{sessionId,project,cwd,branch,mode,clientKind,online,busy,pendingApprovals}]
    cliOnline: new Map(),    // sessionId -> boolean for currently/previously observed CLI sessions
    observedCli: null,       // CLI sessionId currently observed on this socket
    pendingApprovals: new Map(), // toolId -> { sessionId, id, name, summary, dangerous }
    busy: new Map(),         // sessionId -> true while a turn runs
    wakeups: new Map(),      // sessionId -> [{ id, fireAt, reason, created }] pending follow-up checks
    ultra: new Set(),        // sessionIds with ultra mode on
    authProfiles: new Map(), // sessionId -> 'personal' | 'work'
    unread: new Set(),
    pendingAsk: new Map(),   // sessionId -> ask_user frame that arrived while away
    solo: false,             // no signed-in user: one conversation, no web chats
    graphs: [],
    optical: 'idle',
    started: false,
  };
  const saved = store.get('chat', null);
  if (saved && (saved === MAIN || WEB_CHAT_RE.test(saved) || isCliSessionId(saved))) S.current = saved;
  else S.current = newChatId();
  syncSessionGlobal();

  function newChatId() {
    const bytes = new Uint8Array(9);
    (window.crypto || window.msCrypto).getRandomValues(bytes);
    return 'web:chat:' + Array.from(bytes, (b) => (b % 36).toString(36)).join('') + Date.now().toString(36).slice(-3);
  }
  function syncSessionGlobal() {
    window._chatSessionId = S.current === MAIN ? undefined : S.current;
  }
  // Outgoing chat and voice frames get the open chat's id (and speakReply flag when Speak is on)
  // here, so this does not depend on which copy of the older scripts is cached.
  const STAMPED = new Set(['chat', 'chat:message', 'chat:stop', 'chat:clear', 'chat:delete-message', 'chat:rewind', 'ask_user_answer', 'voice', 'voice-chat', 'voice:tts']);
  const rawSend = WebSocket.prototype.send;
  WebSocket.prototype.send = function (data) {
    if (typeof data === 'string' && data.startsWith('{"type":"')) {
      try {
        const frame = JSON.parse(data);
        let mutated = false;
        if (S.current !== MAIN && STAMPED.has(frame.type) && !frame.sessionId) {
          frame.sessionId = S.current;
          mutated = true;
        }
        if ((frame.type === 'chat' || frame.type === 'chat:message') && window._speakRepliesEnabled && !frame.speakReply) {
          frame.speakReply = true;
          mutated = true;
        }
        if (mutated) data = JSON.stringify(frame);
      } catch { /* not ours */ }
    }
    return rawSend.call(this, data);
  };
  const wsSend = (payload) => {
    try { if (window._ws && window._ws.readyState === 1) { window._ws.send(JSON.stringify(payload)); return true; } } catch { /* reconnect will retry */ }
    return false;
  };

  // ── DOM ─────────────────────────────────────────────────────────────────
  const app = $('app');
  const sidebar = el('aside', { id: 'lu-sidebar', 'aria-label': 'Navigation' }, `
    <div class="lu-sb-header">
      <button class="lu-brand" id="lu-home-btn" type="button" title="New chat">
        <span class="lu-mark"><canvas id="lu-brand-canvas" width="48" height="48" aria-hidden="true"></canvas></span><span class="lu-brand-name">Persona</span>
      </button>
      <div class="lu-head-actions">
        <button class="lu-icon-btn" id="lu-cmd-btn" type="button" title="Search (Ctrl+K)" aria-label="Search">${svg(IC.search, 15, 1.8)}</button>
        <button class="lu-icon-btn" id="lu-collapse" type="button" title="Hide sidebar" aria-label="Hide sidebar">${svg(IC.rail, 15, 1.8)}</button>
      </div>
    </div>
    <button class="lu-new-chat" id="lu-new-chat" type="button">${svg(IC.plus, 14, 2)}<span>New Chat</span></button>
    <nav class="lu-nav" aria-label="Primary">
      <button class="lu-nav-btn" data-nav="chat" type="button">${svg(IC.chat)}<span>Chat</span></button>
      <button class="lu-nav-btn" data-nav="graphs" type="button">${svg(IC.graphs)}<span>Memory Graphs</span><span class="lu-count" id="lu-graph-count"></span></button>
      <button class="lu-nav-btn" data-nav="files" type="button">${svg(IC.files)}<span>Workspace</span></button>
      <button class="lu-nav-btn" data-nav="activity" type="button">${svg(IC.activity)}<span>Activity</span></button>
      <button class="lu-nav-btn" data-nav="settings" type="button">${svg(IC.settings)}<span>Settings</span></button>
    </nav>
    <div class="lu-divider"></div>
    <div class="lu-scroll">
      <div id="lu-g-chats"></div>
    </div>
    <div class="lu-footer">
      <div class="lu-status-card">
        <div class="lu-ssc-top"><span class="lu-dot"></span><span class="lu-ssc-title" id="lu-ssc-title">Persona Prism · Idle</span></div>
        <p class="lu-ssc-sub" id="lu-ssc-sub"></p>
      </div>
      <div class="lu-user-row">
        <button class="lu-user" id="lu-user" type="button" title="Profile settings">
          <div class="lu-avatar" id="lu-avatar">··</div>
          <div class="lu-user-meta"><strong id="lu-user-name">…</strong><span id="lu-user-role"></span></div>
          <span style="color:var(--lu-muted)">${svg(IC.chev, 14, 1.8)}</span>
        </button>
        <button class="lu-icon-btn lu-oled-btn" id="lu-oled" type="button" role="switch" aria-checked="false" aria-label="OLED black">${svg(IC.contrast, 15, 1.8)}</button>
      </div>
      <div class="lu-mob-sb-dock">
        <button class="lu-mob-sb-avatar" id="lu-mob-sb-user" type="button" title="Settings" aria-label="Settings"><span id="lu-mob-avatar">··</span></button>
        <button class="lu-mob-sb-search" id="lu-mob-sb-search" type="button">${svg(IC.search, 16, 1.8)}<span>Search</span></button>
        <button class="lu-mob-sb-compose" id="lu-mob-sb-new" type="button" title="New chat" aria-label="New chat">${svg(IC.compose, 18, 1.9)}</button>
      </div>
    </div>`);

  const main = el('main', { id: 'lu-main' });
  const scrim = el('div', { id: 'lu-scrim', 'aria-hidden': 'true' });
  const prism = el('canvas', { id: 'lu-prism', 'aria-hidden': 'true' });
  const top = el('div', { id: 'lu-top' }, `
    <div class="lu-top-left">
      <button class="lu-btn lu-expand" id="lu-expand" type="button" title="Show sidebar" aria-label="Show sidebar" hidden><span class="lu-ic-desk">${svg(IC.rail, 16, 1.8)}</span><span class="lu-ic-mob">${svg(IC.menu, 18, 2)}</span></button>
      <button class="lu-btn lu-mob-title" id="lu-mob-title" type="button" title="Switch thread" hidden><span class="lu-mob-title-txt" id="lu-mob-title-txt">Persona</span></button>
      <div class="lu-cli-pill" id="lu-cli-pill" hidden>
        <span class="lu-cli-pill-dot" aria-hidden="true"></span>
        <span class="lu-cli-pill-kind" id="lu-cli-pill-kind">Code</span>
        <span class="lu-cli-pill-name" id="lu-cli-pill-name"></span>
        <span class="lu-cli-pill-meta" id="lu-cli-pill-meta"></span>
      </div>
    </div>
    <div class="lu-top-right">
      <div class="lu-auth-profile" id="lu-auth-profile" role="radiogroup" aria-label="Auth profile" hidden>
        <button class="lu-ap-seg" type="button" role="radio" data-profile="personal" aria-checked="true" title="Use Personal credentials &amp; model routing">Personal</button>
        <button class="lu-ap-seg" type="button" role="radio" data-profile="work" aria-checked="false" title="Use isolated Work credentials &amp; model routing">Work</button>
      </div>
      <button class="lu-btn lu-top-bookmark" id="lu-bookmark" type="button" title="Bookmark thread" aria-label="Bookmark thread" aria-pressed="false" hidden>${svg(IC.bookmark, 15, 1.8)}</button>
      <button class="lu-btn lu-mob-search" id="lu-mob-search" type="button" title="Search" aria-label="Search" hidden>${svg(IC.search, 17, 1.9)}</button>
      <button class="lu-btn lu-mob-new" id="lu-mob-new" type="button" title="New chat" aria-label="New chat" hidden>${svg(IC.compose, 17, 1.9)}</button>
      <button class="lu-btn lu-ghost" id="lu-clear" type="button" hidden>Clear thread</button>
      <button class="lu-btn lu-ghost" id="lu-terminal" type="button" hidden>Terminal</button>
    </div>`);
  const home = el('section', { id: 'lu-home' }, `
    <div class="lu-home-center">
      <div class="lu-hero" id="lu-hero" title="Persona"><canvas id="lu-hero-canvas" width="220" height="220" aria-label="Persona emblem"></canvas></div>
      <div class="lu-eyebrow" id="lu-eyebrow">Welcome back</div>
      <h1 class="lu-heading">What are we working on?</h1>
      <div class="lu-cards" id="lu-cards"></div>
    </div>`);
  const head = (id, title, sub, extra = '') => el('div', { class: 'lu-view-head', id }, `<div class="lu-view-head-inner"><div><h2>${title}</h2><p id="${id}-sub">${sub}</p></div>${extra}</div>`);
  const headGraphs = head('lu-head-graphs', 'Memory Graphs', '', `<div class="lu-tabs" role="tablist"><button class="lu-btn lu-tab" data-gmode="overview" type="button" id="lu-tab-overview">All Graphs</button><button class="lu-btn lu-tab" data-gmode="inspect" type="button">Graph Explorer</button></div>`);
  const headFiles = head('lu-head-files', 'Workspace', '/workspace · persistent tools, maps, and project archives', `<div class="lu-tabs" role="tablist"><button class="lu-btn lu-tab" data-fmode="browse" type="button">Browse</button><button class="lu-btn lu-tab" data-fmode="manage" type="button">File manager</button></div>`);
  const headActivity = head('lu-head-activity', 'Activity', 'Recent tool calls, memory mutations, and runtime signals', `<div class="lu-tabs" role="tablist"><button class="lu-btn lu-tab" data-amode="feed" type="button">Activity</button><button class="lu-btn lu-tab" data-amode="system" type="button">System log</button><button class="lu-btn lu-tab" data-amode="tokens" type="button">Tokens</button></div>`);
  const headSettings = head('lu-head-settings', 'Settings', 'Instance configuration · <code>settings.db</code> canonical runtime registry', '<div class="lu-settings-actions" id="lu-settings-actions"></div>');
  const overview = el('section', { id: 'lu-graphs-overview' }, '<div class="lu-graph-grid" id="lu-graph-grid"></div>');
  const cmd = el('dialog', { id: 'lu-cmd' }, `
    <div class="lu-cmd-head">${svg(IC.search, 15, 1.8)}<input id="lu-cmd-input" type="text" placeholder="Search conversations, titles, graphs, or views…" autocomplete="off" aria-label="Search"><kbd>ESC</kbd></div>
    <div class="lu-cmd-results" id="lu-cmd-results"></div>`);

  app.prepend(sidebar);
  sidebar.after(scrim, main);
  main.append(prism, $('canvas'), overview, home, $('chat-panel'), $('right-panel'), headGraphs, headFiles, headActivity, headSettings, top);
  const settingsPane = $('settings-pane');
  if (settingsPane) main.append(settingsPane);
  document.body.append(cmd);
  window.Lumina.main = main;

  // Composer: same controls, laid out as the brief's two-row box.
  const row = $('chat-text-row');
  const input = $('chat-input');
  const sendBtn = $('chat-send');
  const stopBtn = $('chat-stop');
  const syncMobilePlaceholder = () => {
    input.placeholder = isPhone() ? 'Chat with Persona' : 'Ask Persona anything or write your request…';
  };
  syncMobilePlaceholder();
  const inputArea = $('chat-input-area');
  const voiceInd = $('voice-indicator');
  if (inputArea && voiceInd) inputArea.prepend(voiceInd);
  row.prepend(el('span', { class: 'lu-spark', 'aria-hidden': 'true' }, '✦'));
  const ctools = el('div', { class: 'lu-ctools' }, `
    <button class="lu-ctool" type="button" id="lu-scope" title="Open Memory Graphs">${svg(IC.graphs, 14)}<span class="lu-scope-name" id="lu-scope-name">Default</span></button>
    <button class="lu-ctool" type="button" data-nav="files" title="Workspace files" aria-label="Workspace files">${svg(IC.files)}</button>
    <button class="lu-ctool lu-ultra" type="button" id="lu-ultra" aria-pressed="false" hidden title="Ultra mode: split bigger requests across several background workers. Uses more tokens.">Ultra</button>`);
  const modelChip = el('button', { class: 'lu-btn lu-model', id: 'lu-model', type: 'button', 'aria-haspopup': 'menu', 'aria-expanded': 'false', title: 'Model routing', hidden: true });
  const modelMenu = el('div', { class: 'lu-model-menu', id: 'lu-model-menu', role: 'menu', hidden: true });
  const voiceBtn = el('button', {
    class: 'lu-voice-btn', id: 'lu-voice-btn', type: 'button',
    'aria-haspopup': 'menu', 'aria-expanded': 'false', 'aria-label': 'Voice options',
    title: 'Voice: send voice note, speak replies, or start a call',
  }, `${svg(IC.waveform, 15)}<span class="lu-voice-dot" aria-hidden="true"></span>`);
  const voiceMenu = el('div', { class: 'lu-voice-menu', id: 'lu-voice-menu', role: 'menu', hidden: true });
  const attachMenu = el('div', { class: 'lu-attach-menu', id: 'lu-attach-menu', role: 'menu', hidden: true }, `
    <div class="lu-voice-head">Upload</div>
    <button class="lu-btn lu-voice-item" type="button" role="menuitem" data-attach-action="files">
      <span class="lu-voice-item-ic">${svg(IC.file, 14)}</span>
      <span class="lu-voice-item-copy">
        <strong>Upload files</strong>
        <small>PDFs, docs, images, audio, code…</small>
      </span>
    </button>
    <button class="lu-btn lu-voice-item" type="button" role="menuitem" data-attach-action="folder">
      <span class="lu-voice-item-ic">${svg(IC.folder, 14)}</span>
      <span class="lu-voice-item-copy">
        <strong>Upload folder</strong>
        <small>Uploads folder &amp; subfolders to workspace</small>
      </span>
    </button>`);
  row.append(ctools, modelChip, modelMenu, voiceBtn, voiceMenu, attachMenu);
  $('lu-ultra').addEventListener('click', () => toggleUltra());

  // Unified Attach button submenu (Upload files / Upload folder)
  const attachBtn = $('btn-attach');
  window._luAttachMenuActive = true;
  function closeAttachMenu() {
    attachMenu.hidden = true;
    attachBtn?.setAttribute('aria-expanded', 'false');
    if (typeof syncMobileComposerExpand === 'function') syncMobileComposerExpand();
  }
  function positionAttachMenu() {
    if (!attachBtn || isPhone()) {
      attachMenu.style.left = '';
      attachMenu.style.right = '';
      attachMenu.style.bottom = '';
      return;
    }
    const rowRect = row.getBoundingClientRect();
    const btnRect = attachBtn.getBoundingClientRect();
    const menuW = attachMenu.offsetWidth || 256;
    const btnCenter = (btnRect.left - rowRect.left) + (btnRect.width / 2);
    const left = Math.max(8, Math.min(rowRect.width - menuW - 8, Math.round(btnCenter - menuW / 2)));
    attachMenu.style.left = left + 'px';
    attachMenu.style.right = 'auto';
  }
  function openAttachMenu() {
    closeModelMenu();
    closeVoiceMenu();
    attachMenu.hidden = false;
    positionAttachMenu();
    attachBtn?.setAttribute('aria-expanded', 'true');
    if (typeof syncMobileComposerExpand === 'function') syncMobileComposerExpand();
    attachMenu.querySelector('button')?.focus();
  }
  attachBtn?.addEventListener('click', (e) => {
    e.preventDefault();
    if (attachMenu.hidden) openAttachMenu();
    else closeAttachMenu();
  });
  attachMenu.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-attach-action]');
    if (!btn) return;
    const action = btn.dataset.attachAction;
    closeAttachMenu();
    if (action === 'files') {
      $('file-input')?.click();
    } else if (action === 'folder') {
      $('folder-input')?.click();
    }
  });
  document.addEventListener('pointerdown', (e) => {
    if (!attachMenu.hidden && !(e.target instanceof Element && e.target.closest('#lu-attach-menu, #btn-attach'))) closeAttachMenu();
  });
  attachMenu.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { closeAttachMenu(); attachBtn?.focus(); }
  });

  // Unified Voice button + submenu (Voice Send / Speak Replies / Voice Call).
  let speakReplies = Boolean(store.get('speakReplies', false));
  window._speakRepliesEnabled = speakReplies;
  let voiceCaps = null;
  let voiceSpeaking = false;

  function voiceCapsState() {
    const capsKnown = typeof window._ttsEnabled === 'boolean' || !!voiceCaps;
    const ttsReady = voiceCaps ? Boolean(voiceCaps.ttsEnabled ?? voiceCaps.voiceEnabled) : Boolean(window._ttsEnabled);
    const sttReady = voiceCaps ? Boolean(voiceCaps.sttEnabled) : Boolean(window._sttEnabled);
    const callReady = voiceCaps ? Boolean(voiceCaps.voiceEnabled) : Boolean(window._voiceEnabled);
    return { capsKnown, ttsReady, sttReady, callReady };
  }

  function closeVoiceMenu() {
    voiceMenu.hidden = true;
    voiceBtn.setAttribute('aria-expanded', 'false');
    if (typeof syncMobileComposerExpand === 'function') syncMobileComposerExpand();
  }

  function renderVoiceMenu() {
    const { capsKnown, ttsReady, callReady } = voiceCapsState();
    const inCall = typeof window._isVoiceCallActive === 'function' && window._isVoiceCallActive();
    const recording = typeof window._isMicRecording === 'function' && window._isMicRecording();
    const muted = typeof window._isCallMuted === 'function' && window._isCallMuted();
    const secureOk = !!(navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === 'function');

    const items = [];
    items.push(`<div class="lu-voice-head">Voice</div>`);

    // 1. Voice message (dictate & send)
    if (!inCall) {
      items.push(`
        <button class="lu-btn lu-voice-item${recording ? ' recording' : ''}" type="button" role="menuitem" data-voice-action="mic">
          <span class="lu-voice-item-ic">${svg(recording ? IC.stopSq : IC.mic, 14)}</span>
          <span class="lu-voice-item-copy">
            <strong>${recording ? 'Stop & send recording' : 'Voice message'}</strong>
            <small>${recording ? 'Tap to transcribe & send now' : (secureOk ? 'Dictate and send via mic' : 'Requires HTTPS for mic')}</small>
          </span>
          ${recording ? '<span class="lu-voice-pill live">REC</span>' : ''}
        </button>`);
    }

    // 2. Speak replies (tag-based conversational summary aloud)
    items.push(`
      <button class="lu-btn lu-voice-item${speakReplies ? ' active' : ''}" type="button" role="menuitemcheckbox" aria-checked="${speakReplies}" data-voice-action="speak">
        <span class="lu-voice-item-ic">${svg(IC.volume, 14)}</span>
        <span class="lu-voice-item-copy">
          <strong>Speak replies</strong>
          <small>${capsKnown && !ttsReady ? 'Enable TTS in Settings → Voice' : (voiceSpeaking && !inCall ? 'Speaking… click to stop' : 'Conversational voice summary')}</small>
        </span>
        <span class="lu-voice-switch${speakReplies ? ' on' : ''}" aria-hidden="true"></span>
      </button>`);

    // 3. Stop audio playback shortcut if currently speaking outside a call
    if (voiceSpeaking && !inCall) {
      items.push(`
        <button class="lu-btn lu-voice-item" type="button" role="menuitem" data-voice-action="stop-audio">
          <span class="lu-voice-item-ic">${svg(IC.stopSq, 13)}</span>
          <span class="lu-voice-item-copy">
            <strong>Stop speaking</strong>
            <small>Silence current reply</small>
          </span>
        </button>`);
    }

    items.push('<div class="lu-model-sep"></div>');

    // 4. Hands-free voice call (plus mute toggle while in a call)
    if (inCall) {
      items.push(`
        <button class="lu-btn lu-voice-item${muted ? ' warn' : ''}" type="button" role="menuitem" data-voice-action="mute">
          <span class="lu-voice-item-ic">${svg(muted ? IC.micOff : IC.mic, 14)}</span>
          <span class="lu-voice-item-copy">
            <strong>${muted ? 'Unmute microphone' : 'Mute microphone'}</strong>
            <small>${muted ? 'Mic is muted' : 'Mic is live'}</small>
          </span>
        </button>`);
    }
    items.push(`
      <button class="lu-btn lu-voice-item${inCall ? ' danger' : ''}" type="button" role="menuitem" data-voice-action="call">
        <span class="lu-voice-item-ic">${svg(IC.phone, 14)}</span>
        <span class="lu-voice-item-copy">
          <strong>${inCall ? 'End voice call' : 'Start voice call'}</strong>
          <small>${inCall ? 'Hang up hands-free call' : (capsKnown && !callReady ? 'Enable Voice + STT/TTS in Settings' : (secureOk ? 'Hands-free spoken conversation' : 'Requires HTTPS for mic'))}</small>
        </span>
        ${inCall ? '<span class="lu-voice-pill live">LIVE</span>' : ''}
      </button>`);

    voiceMenu.innerHTML = items.join('');
    for (const b of voiceMenu.querySelectorAll('[data-voice-action]')) {
      b.addEventListener('click', () => handleVoiceAction(b.dataset.voiceAction));
    }
  }

  function openVoiceMenu() {
    closeModelMenu();
    closeAttachMenu();
    renderVoiceMenu();
    voiceMenu.hidden = false;
    voiceBtn.setAttribute('aria-expanded', 'true');
    if (typeof syncMobileComposerExpand === 'function') syncMobileComposerExpand();
    voiceMenu.querySelector('button')?.focus();
  }

  async function handleVoiceAction(action) {
    const { capsKnown, ttsReady, callReady } = voiceCapsState();
    if (action === 'mic') {
      closeVoiceMenu();
      if (typeof window._toggleMicSend === 'function') await window._toggleMicSend();
      syncVoiceControls();
    } else if (action === 'speak') {
      if (capsKnown && !ttsReady) {
        if (typeof toast === 'function') toast('Enable Voice + TTS in Settings → Agent → Voice first', true);
        return;
      }
      speakReplies = !speakReplies;
      window._speakRepliesEnabled = speakReplies;
      store.set('speakReplies', speakReplies);
      if (!speakReplies && typeof window._stopSpokenReply === 'function') window._stopSpokenReply();
      syncVoiceControls();
      renderVoiceMenu();
    } else if (action === 'stop-audio') {
      if (typeof window._stopSpokenReply === 'function') window._stopSpokenReply();
      syncVoiceControls();
      closeVoiceMenu();
    } else if (action === 'mute') {
      if (typeof window._toggleCallMute === 'function') window._toggleCallMute();
      syncVoiceControls();
      renderVoiceMenu();
    } else if (action === 'call') {
      const inCall = typeof window._isVoiceCallActive === 'function' && window._isVoiceCallActive();
      if (!inCall && capsKnown && !callReady) {
        if (typeof toast === 'function') toast('Enable Voice in Settings → Agent → Voice first', true);
        return;
      }
      closeVoiceMenu();
      if (typeof window._toggleVoiceCall === 'function') window._toggleVoiceCall();
      requestAnimationFrame(() => syncVoiceControls());
    }
  }

  function syncVoiceControls(detail) {
    if (detail) voiceCaps = detail;
    const inCall = typeof window._isVoiceCallActive === 'function' && window._isVoiceCallActive();
    const recording = typeof window._isMicRecording === 'function' && window._isMicRecording();
    const muted = typeof window._isCallMuted === 'function' && window._isCallMuted();
    voiceBtn.classList.toggle('in-call', inCall);
    voiceBtn.classList.toggle('recording', recording);
    voiceBtn.classList.toggle('speak-on', speakReplies && !inCall && !recording);
    voiceBtn.classList.toggle('speaking', voiceSpeaking && !inCall);
    voiceBtn.classList.toggle('muted', inCall && muted);

    const icon = recording ? IC.stopSq : inCall ? IC.phone : speakReplies ? IC.volume : IC.waveform;
    const svgEl = voiceBtn.querySelector('svg');
    if (svgEl) svgEl.outerHTML = svg(icon, 15);
    voiceBtn.title = recording
      ? 'Recording voice message — click to stop & send'
      : inCall
        ? 'Voice call active — click for call controls'
        : speakReplies
          ? 'Spoken replies ON — click for voice options'
          : 'Voice: send voice note, speak replies, or start a call';
    if (!voiceMenu.hidden) renderVoiceMenu();
  }

  voiceBtn.addEventListener('click', () => {
    const recording = typeof window._isMicRecording === 'function' && window._isMicRecording();
    // Single-tap stops an active voice recording immediately (no extra menu click needed).
    if (recording) {
      if (typeof window._toggleMicSend === 'function') window._toggleMicSend();
      requestAnimationFrame(() => syncVoiceControls());
      return;
    }
    if (voiceMenu.hidden) openVoiceMenu();
    else closeVoiceMenu();
  });
  document.addEventListener('pointerdown', (e) => {
    if (!voiceMenu.hidden && !(e.target instanceof Element && e.target.closest('#lu-voice-menu, #lu-voice-btn'))) closeVoiceMenu();
  });
  voiceMenu.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { closeVoiceMenu(); voiceBtn.focus(); }
  });
  window.addEventListener('spore:voice-capabilities', (ev) => syncVoiceControls(ev.detail));
  window.addEventListener('spore:voice-state', (ev) => {
    const d = ev.detail || {};
    if (typeof d.speaking === 'boolean') voiceSpeaking = d.speaking;
    syncVoiceControls();
  });
  syncVoiceControls();
  $('btn-attach').setAttribute('aria-label', 'Attach file');
  sendBtn.setAttribute('aria-label', 'Send');
  stopBtn.setAttribute('aria-label', 'Stop');

  // Concept B · Meniscus Capsule Pill on #chat-send and #chat-stop (live 22px WebGL orb + label + glyph).
  const SEND_ARROW_SVG = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 19V5M5.5 11.5 12 5l6.5 6.5"/></svg>';
  const STOP_SQ_SVG = '<svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="5" y="5" width="14" height="14" rx="3"/></svg>';
  let sendOrbCtx = null, stopOrbCtx = null;
  if (sendBtn) {
    sendBtn.dataset.luOrb = '1';
    sendBtn.innerHTML = `<span class="lu-cap-orb"><canvas class="lu-cap-canvas" id="lu-send-orb-canvas" width="48" height="48" aria-hidden="true"></canvas></span><span class="lu-cap-label">Send</span><span class="lu-cap-ic" aria-hidden="true">${SEND_ARROW_SVG}</span>`;
    sendOrbCtx = sendBtn.querySelector('#lu-send-orb-canvas')?.getContext('2d') || null;
  }
  if (stopBtn) {
    stopBtn.dataset.luOrb = '1';
    stopBtn.innerHTML = `<span class="lu-cap-orb"><canvas class="lu-cap-canvas" id="lu-stop-orb-canvas" width="48" height="48" aria-hidden="true"></canvas></span><span class="lu-cap-label">Stop</span><span class="lu-cap-ic" aria-hidden="true">${STOP_SQ_SVG}</span>`;
    stopOrbCtx = stopBtn.querySelector('#lu-stop-orb-canvas')?.getContext('2d') || null;
  }

  // Keep composer send/stop visual states accurately synced with draft text, attachments, and busy state.
  const attachBox = $('chat-attachments');
  let composerHasDraft = false;
  let composerBusy = false;
  let prismDirty = true;
  let orbDirty = true;
  let rafId = null;
  function syncComposerState() {
    const hasDraft = Boolean(input.value.trim()) || Boolean(attachBox && attachBox.children.length > 0);
    const stopVisible = stopBtn && stopBtn.style.display !== 'none';
    const busy = stopVisible || (typeof chatBusy !== 'undefined' && Boolean(chatBusy));
    const stateChanged = hasDraft !== composerHasDraft || busy !== composerBusy;
    composerHasDraft = hasDraft;
    composerBusy = busy;
    row.classList.toggle('lu-has-draft', hasDraft);
    row.classList.toggle('lu-busy', busy);
    if (sendBtn) {
      const offline = sendBtn.disabled;
      sendBtn.title = offline
        ? 'Connecting…'
        : (busy && hasDraft ? 'Queue follow-up (Enter)' : (hasDraft ? 'Send message (Enter)' : 'Type a message to send'));
    }
    if (!busy && stopBtn) stopBtn.classList.remove('lu-stopping');
    if (stateChanged) {
      orbDirty = true;
      if (typeof wakeRenderLoop === 'function') wakeRenderLoop();
    }
  }
  input.addEventListener('input', syncComposerState);
  input.addEventListener('change', syncComposerState);
  if (attachBox) new MutationObserver(syncComposerState).observe(attachBox, { childList: true });
  if (stopBtn) {
    new MutationObserver(syncComposerState).observe(stopBtn, { attributes: true, attributeFilter: ['style'] });
    stopBtn.addEventListener('click', () => {
      stopBtn.classList.add('lu-stopping');
      heroPulse = Math.max(heroPulse, 0.85);
      orbDirty = true;
      wakeRenderLoop();
    });
  }
  if (sendBtn) {
    new MutationObserver(syncComposerState).observe(sendBtn, { attributes: true, attributeFilter: ['disabled'] });
  }
  // Intercept send/clear events where input.value is mutated programmatically without firing input.
  sendBtn.addEventListener('click', () => {
    if (!sendBtn.disabled && row.classList.contains('lu-has-draft')) {
      heroPulse = Math.max(heroPulse, 1.0);
      orbDirty = true;
      wakeRenderLoop();
    }
    requestAnimationFrame(syncComposerState);
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      if (!sendBtn.disabled && row.classList.contains('lu-has-draft')) {
        heroPulse = Math.max(heroPulse, 1.0);
        orbDirty = true;
        wakeRenderLoop();
      }
      requestAnimationFrame(syncComposerState);
    }
  });
  syncComposerState();

  // Start from a known layout: the chat column is always docked and open here.
  try {
    $('chat-panel').classList.remove('collapsed', 'chat-floating', 'window-maximized');
    document.body.classList.remove('chat-is-floating');
  } catch { /* panel state is restored later; the CSS pins it either way */ }

  // ── Optical state: one integrator drives the prism, the mark and the CSS glow ──
  const STATE_META = {
    idle: { label: 'Standby', short: 'Idle', speed: 0.44, waveSpeed: 0.65, intensity: 1.12, dispersion: 1.05 },
    thinking: { label: 'Thinking', short: 'Thinking', speed: 0.86, waveSpeed: 1.55, intensity: 1.24, dispersion: 1.26 },
    tool: { label: 'Running tool', short: 'Tool', speed: 1.05, waveSpeed: 1.95, intensity: 1.30, dispersion: 1.36 },
    generating: { label: 'Generating', short: 'Streaming', speed: 1.42, waveSpeed: 2.85, intensity: 1.36, dispersion: 1.48 },
    learning: { label: 'Learning', short: 'Learning', speed: 0.64, waveSpeed: 1.15, intensity: 1.18, dispersion: 1.18 },
  };
  const GLOW = {
    idle: { c1: [158, 102, 255], c2: [88, 212, 255], c3: [255, 118, 72] },
    thinking: { c1: [116, 92, 255], c2: [52, 226, 255], c3: [196, 86, 255] },
    tool: { c1: [255, 134, 58], c2: [248, 74, 156], c3: [255, 192, 68] },
    generating: { c1: [64, 228, 255], c2: [198, 92, 255], c3: [54, 238, 176] },
    learning: { c1: [42, 226, 168], c2: [96, 196, 255], c3: [168, 112, 255] },
  };
  const w = { idle: 1, thinking: 0, tool: 0, generating: 0, learning: 0 };
  let curSpeed = STATE_META.idle.speed, curWave = STATE_META.idle.waveSpeed;
  let curIntensity = STATE_META.idle.intensity, curDispersion = STATE_META.idle.dispersion;
  let phase = 1.4, wavePhase = 0, glowSig = '', lastGlowWriteAt = 0, learnTimer = null;
  const GLOW_WRITE_INTERVAL_MS = 85; // ~12 Hz cap on :root CSS custom property writes
  const PRISM_FRAME_MS = 1000 / 24;  // ~24 fps cap for prism & orb shaders
  const ORB_IDLE_FRAME_MS = 1000 / 12; // gentler ~12 fps for tiny chrome orbs when idle
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

  function isOpticalSettled() {
    for (const key of Object.keys(w)) {
      const targetW = key === S.optical ? 1 : 0;
      if (Math.abs(w[key] - targetW) > 0.004) return false;
    }
    const target = STATE_META[S.optical];
    return Math.abs(curSpeed - target.speed) <= 0.004
      && Math.abs(curWave - target.waveSpeed) <= 0.004
      && Math.abs(curIntensity - target.intensity) <= 0.004
      && Math.abs(curDispersion - target.dispersion) <= 0.004;
  }

  function flushGlowVars(now, force = false) {
    if (!force && (now - lastGlowWriteAt) < GLOW_WRITE_INTERVAL_MS) return;
    const blend = (ch) => {
      let r = 0, g = 0, b = 0;
      for (const st of Object.keys(GLOW)) { const p = GLOW[st][ch], x = w[st]; r += p[0] * x; g += p[1] * x; b += p[2] * x; }
      return `${Math.round(r)}, ${Math.round(g)}, ${Math.round(b)}`;
    };
    const g1 = blend('c1'), g2 = blend('c2'), g3 = blend('c3');
    const sig = g1 + g2 + g3;
    if (sig !== glowSig) {
      glowSig = sig;
      lastGlowWriteAt = now;
      const rs = document.documentElement.style;
      rs.setProperty('--glow-rgb', g1); rs.setProperty('--glow-rgb-2', g2); rs.setProperty('--glow-rgb-3', g3);
    }
  }

  function setOptical(next) {
    if (!STATE_META[next] || S.optical === next) return;
    S.optical = next;
    document.body.dataset.state = next;
    if (learnTimer && next !== 'learning') { clearTimeout(learnTimer); learnTimer = null; }
    prismDirty = true;
    orbDirty = true;
    renderStatus();
    wakeRenderLoop();
  }
  function turnEnded() {
    setOptical('learning');
    if (learnTimer) clearTimeout(learnTimer);
    learnTimer = setTimeout(() => { learnTimer = null; if (S.optical === 'learning') setOptical('idle'); }, 2500);
  }
  function stepOptical(dt, now) {
    const target = STATE_META[S.optical];
    const k = 1 - Math.exp(-dt * 2.2); // about a 1.2 s glide at any frame rate
    for (const key of Object.keys(w)) {
      const tw = key === S.optical ? 1 : 0;
      w[key] += (tw - w[key]) * k;
      if (Math.abs(tw - w[key]) < 0.001) w[key] = tw;
    }
    curSpeed += (target.speed - curSpeed) * k;
    curWave += (target.waveSpeed - curWave) * k;
    curIntensity += (target.intensity - curIntensity) * k;
    curDispersion += (target.dispersion - curDispersion) * k;
    if (Math.abs(target.speed - curSpeed) < 0.001) curSpeed = target.speed;
    if (Math.abs(target.waveSpeed - curWave) < 0.001) curWave = target.waveSpeed;
    if (Math.abs(target.intensity - curIntensity) < 0.001) curIntensity = target.intensity;
    if (Math.abs(target.dispersion - curDispersion) < 0.001) curDispersion = target.dispersion;
    // Integrate the phases; never multiply elapsed time by speed, or a state change jumps.
    const motion = reduceMotion.matches ? 0.15 : 1;
    phase += dt * curSpeed * motion;
    wavePhase += dt * curWave * motion;
    flushGlowVars(now, isOpticalSettled());
  }

  // ── WebGL: prism backdrop + hero mark ───────────────────────────────────
  const VERT = 'attribute vec2 a_pos; void main() { gl_Position = vec4(a_pos, 0.0, 1.0); }';
  function program(canvas, frag, names, { preserveDrawingBuffer = false } = {}) {
    const gl = canvas.getContext('webgl', { alpha: true, premultipliedAlpha: false, antialias: true, preserveDrawingBuffer, powerPreference: 'low-power' });
    if (!gl || !frag) return null;
    const compile = (type, src) => {
      const sh = gl.createShader(type);
      gl.shaderSource(sh, src); gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) { console.warn('[lumina] shader', gl.getShaderInfoLog(sh)); return null; }
      return sh;
    };
    const vs = compile(gl.VERTEX_SHADER, VERT), fs = compile(gl.FRAGMENT_SHADER, frag);
    if (!vs || !fs) return null;
    const prog = gl.createProgram();
    gl.attachShader(prog, vs); gl.attachShader(prog, fs); gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) { console.warn('[lumina] link', gl.getProgramInfoLog(prog)); return null; }
    gl.useProgram(prog);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(prog, 'a_pos');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    const u = {};
    for (const n of names) u[n] = gl.getUniformLocation(prog, n);
    return { gl, u };
  }
  const shaders = window.LUMINA_SHADERS || {};
  const heroCanvas = $('lu-hero-canvas');
  const brandCanvas = $('lu-brand-canvas');
  const PRISM_UNIFORMS = ['u_res', 'u_phase', 'u_wavePhase', 'u_intensity', 'u_dispersion', 'u_w1', 'u_wLearn', 'u_mouse', 'u_mobile'];
  const LOGO_UNIFORMS = ['u_res', 'u_phase', 'u_wavePhase', 'u_rot', 'u_pulse', 'u_w1', 'u_wLearn', 'u_hover', 'u_hoverAmt'];
  let P = null, H = null, pLost = false, hLost = false;
  const brandCtx = brandCanvas?.getContext('2d') || null;
  let workingCtx = null;
  const initPrism = () => {
    try { P = program(prism, shaders.prism, PRISM_UNIFORMS, { preserveDrawingBuffer: false }); } catch (e) { console.warn('[lumina] prism unavailable', e); P = null; }
    pLost = false;
    prismDirty = true;
    prism.style.display = P ? '' : 'none';
  };
  const initHero = () => {
    // Hero canvas is blitted into 2D orb canvases (brand, working, send/stop) in the same frame,
    // and can keep preserveDrawingBuffer: true only on this tiny (<= 156px) canvas so blits stay clean.
    try { H = program(heroCanvas, shaders.logo, LOGO_UNIFORMS, { preserveDrawingBuffer: true }); } catch (e) { console.warn('[lumina] mark unavailable', e); H = null; }
    hLost = false;
    orbDirty = true;
  };
  initPrism();
  initHero();
  if (prism) {
    prism.addEventListener('webglcontextlost', (e) => { e.preventDefault(); pLost = true; });
    prism.addEventListener('webglcontextrestored', () => { initPrism(); wakeRenderLoop(); });
  }
  if (heroCanvas) {
    heroCanvas.addEventListener('webglcontextlost', (e) => { e.preventDefault(); hLost = true; });
    heroCanvas.addEventListener('webglcontextrestored', () => { initHero(); wakeRenderLoop(); });
  }
  if (!H) {
    $('lu-hero').innerHTML = markSvg(78);
    if (brandCanvas?.parentElement) brandCanvas.parentElement.innerHTML = markSvg(20);
    const sWrap = sendBtn?.querySelector('.lu-cap-orb');
    if (sWrap) sWrap.innerHTML = markSvg(22);
    const stWrap = stopBtn?.querySelector('.lu-cap-orb');
    if (stWrap) stWrap.innerHTML = markSvg(22);
  }

  // Cached layout dimensions updated by ResizeObserver (zero per-frame layout reads).
  let cachedMainW = main.clientWidth || window.innerWidth || 1;
  let cachedMainH = main.clientHeight || window.innerHeight || 1;
  let cachedHeroW = heroCanvas?.clientWidth || 78;
  let cachedBrandVisible = !document.body.classList.contains('lu-sidebar-collapsed');
  if (typeof ResizeObserver === 'function') {
    const dimObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const cr = entry.contentRect;
        if (entry.target === main) {
          const nw = Math.max(1, Math.round(cr.width));
          const nh = Math.max(1, Math.round(cr.height));
          if (nw !== cachedMainW || nh !== cachedMainH) {
            cachedMainW = nw;
            cachedMainH = nh;
            prismDirty = true;
            wakeRenderLoop();
          }
        } else if (entry.target === heroCanvas) {
          const hw = Math.round(cr.width);
          if (hw > 0 && hw !== cachedHeroW) {
            cachedHeroW = hw;
            orbDirty = true;
            wakeRenderLoop();
          }
        } else if (entry.target === sidebar) {
          const vis = cr.width > 8;
          if (vis !== cachedBrandVisible) {
            cachedBrandVisible = vis;
            if (vis) { orbDirty = true; wakeRenderLoop(); }
          }
        }
      }
    });
    dimObserver.observe(main);
    if (heroCanvas) dimObserver.observe(heroCanvas);
    if (sidebar) dimObserver.observe(sidebar);
  } else {
    window.addEventListener('resize', () => {
      cachedMainW = Math.max(1, main.clientWidth || window.innerWidth);
      cachedMainH = Math.max(1, main.clientHeight || window.innerHeight);
      if (heroCanvas && heroCanvas.clientWidth > 0) cachedHeroW = heroCanvas.clientWidth;
      cachedBrandVisible = !document.body.classList.contains('lu-sidebar-collapsed');
      prismDirty = true;
      orbDirty = true;
      wakeRenderLoop();
    }, { passive: true });
  }

  const mouse = { x: 0.7, y: 0.6, tx: 0.7, ty: 0.6 };
  const hover = { x: 0, y: 0, tx: 0, ty: 0, amt: 0, tAmt: 0 };
  let heroRot = 0, heroPulse = 0, lastNow = performance.now();
  let lastPrismRenderAt = 0, lastOrbRenderAt = 0;
  window.addEventListener('pointermove', (e) => {
    mouse.tx = e.clientX / Math.max(1, window.innerWidth);
    mouse.ty = 1 - e.clientY / Math.max(1, window.innerHeight);
    if (S.view === 'home' || S.optical !== 'idle') wakeRenderLoop();
  }, { passive: true });
  const heroEl = $('lu-hero');
  heroEl.addEventListener('pointermove', (e) => {
    const r = heroEl.getBoundingClientRect();
    hover.tx = ((e.clientX - r.left) / Math.max(1, r.width)) * 2 - 1;
    hover.ty = -(((e.clientY - r.top) / Math.max(1, r.height)) * 2 - 1);
    hover.tAmt = 1;
    wakeRenderLoop();
  });
  heroEl.addEventListener('pointerleave', () => { hover.tx = 0; hover.ty = 0; hover.tAmt = 0; wakeRenderLoop(); });
  heroEl.addEventListener('click', () => { heroPulse = 1; orbDirty = true; wakeRenderLoop(); });
  const brandBtn = $('lu-home-btn');
  if (brandBtn) brandBtn.addEventListener('click', () => { heroPulse = Math.max(heroPulse, 0.85); orbDirty = true; wakeRenderLoop(); });

  function blitOrbTo2d(ctx, src, cssPx) {
    if (!ctx || !src || !src.width || !src.height) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const sz = Math.max(16, Math.round(cssPx * dpr));
    if (ctx.canvas.width !== sz || ctx.canvas.height !== sz) { ctx.canvas.width = sz; ctx.canvas.height = sz; }
    ctx.clearRect(0, 0, sz, sz);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(src, 0, 0, sz, sz);
  }

  function isChatSettledIdle() {
    return S.view !== 'home'
      && S.optical === 'idle'
      && isOpticalSettled()
      && heroPulse < 0.01
      && hover.amt < 0.005;
  }

  function shouldRunContinuousLoop() {
    if (document.hidden) return false;
    if (prismDirty || orbDirty) return true;
    if (S.view === 'home') return true;
    if (S.optical !== 'idle' || !isOpticalSettled()) return true;
    if (heroPulse >= 0.01 || hover.amt >= 0.005) return true;
    if (workingCtx && workingCtx.canvas.isConnected) return true;
    return false;
  }

  function wakeRenderLoop() {
    if (document.hidden || rafId != null) return;
    lastNow = performance.now();
    rafId = requestAnimationFrame(frame);
  }

  function frame(now) {
    rafId = null;
    if (document.hidden) { lastNow = now; return; }
    const dt = Math.min(0.05, Math.max(0.001, (now - lastNow) * 0.001));
    lastNow = now;
    stepOptical(dt, now);
    mouse.x += (mouse.tx - mouse.x) * (1 - Math.exp(-dt * 2.5));
    mouse.y += (mouse.ty - mouse.y) * (1 - Math.exp(-dt * 2.5));

    const settledIdle = isChatSettledIdle();
    const prismActive = !settledIdle || prismDirty;
    if (P && !pLost && !P.gl.isContextLost() && prismActive && (prismDirty || (now - lastPrismRenderAt) >= PRISM_FRAME_MS)) {
      lastPrismRenderAt = now;
      prismDirty = false;
      const { gl, u } = P;
      const dpr = Math.min(window.devicePixelRatio || 1, 1.25);
      const cw = Math.max(1, Math.round(cachedMainW * dpr));
      const ch = Math.max(1, Math.round(cachedMainH * dpr));
      if (prism.width !== cw || prism.height !== ch) { prism.width = cw; prism.height = ch; gl.viewport(0, 0, cw, ch); }
      gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
      gl.uniform2f(u.u_res, cw, ch);
      gl.uniform1f(u.u_phase, phase); gl.uniform1f(u.u_wavePhase, wavePhase);
      gl.uniform1f(u.u_intensity, curIntensity); gl.uniform1f(u.u_dispersion, curDispersion);
      gl.uniform4f(u.u_w1, w.idle, w.thinking, w.tool, w.generating); gl.uniform1f(u.u_wLearn, w.learning);
      gl.uniform2f(u.u_mouse, mouse.x, mouse.y);
      if (u.u_mobile) gl.uniform1f(u.u_mobile, isPhone() ? 1 : 0);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
    }

    const inChatSurface = S.view === 'home' || S.view === 'chat';
    const heroVisible = S.view === 'home';
    const brandVisible = !!(brandCtx && cachedBrandVisible);
    const workingVisible = !!(workingCtx && workingCtx.canvas.isConnected && S.view === 'chat');
    const sendVisible = !!(sendOrbCtx && inChatSurface && sendBtn && sendBtn.style.display !== 'none');
    const stopVisibleOrb = !!(stopOrbCtx && inChatSurface && stopBtn && stopBtn.style.display !== 'none');
    const anyOrbVisible = heroVisible || brandVisible || workingVisible || sendVisible || stopVisibleOrb;
    const orbInterval = (heroVisible || S.optical !== 'idle' || heroPulse >= 0.01 || hover.amt >= 0.005 || workingVisible)
      ? PRISM_FRAME_MS
      : ORB_IDLE_FRAME_MS;
    const orbActive = !settledIdle || orbDirty;

    if (H && !hLost && !H.gl.isContextLost() && anyOrbVisible && orbActive && (orbDirty || (now - lastOrbRenderAt) >= orbInterval)) {
      const orbDt = lastOrbRenderAt ? Math.min(0.1, Math.max(0.001, (now - lastOrbRenderAt) * 0.001)) : dt;
      lastOrbRenderAt = now;
      orbDirty = false;
      const { gl, u } = H;
      const motion = reduceMotion.matches ? 0 : 1;
      heroRot += orbDt * motion * (0.03 * w.idle + 0.14 * w.thinking + 0.18 * w.tool + 0.26 * w.generating + 0.09 * w.learning);
      heroPulse *= Math.exp(-orbDt * 3.2);
      if (heroPulse < 0.002) heroPulse = 0;
      const hk = 1 - Math.exp(-orbDt * 6);
      hover.x += (hover.tx - hover.x) * hk; hover.y += (hover.ty - hover.y) * hk; hover.amt += (hover.tAmt - hover.amt) * hk;
      if (hover.tAmt === 0 && hover.amt < 0.002) hover.amt = 0;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const cssSide = heroVisible ? (cachedHeroW || 78) : 34;
      const size = Math.max(48, Math.round(cssSide * dpr));
      if (heroCanvas.width !== size || heroCanvas.height !== size) { heroCanvas.width = size; heroCanvas.height = size; gl.viewport(0, 0, size, size); }
      gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
      gl.uniform2f(u.u_res, size, size);
      gl.uniform1f(u.u_phase, phase); gl.uniform1f(u.u_wavePhase, wavePhase);
      gl.uniform1f(u.u_rot, heroRot); gl.uniform1f(u.u_pulse, heroPulse);
      gl.uniform4f(u.u_w1, w.idle, w.thinking, w.tool, w.generating); gl.uniform1f(u.u_wLearn, w.learning);
      gl.uniform2f(u.u_hover, hover.x, hover.y); gl.uniform1f(u.u_hoverAmt, hover.amt);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
      if (brandVisible) blitOrbTo2d(brandCtx, heroCanvas, 22);
      if (workingVisible) blitOrbTo2d(workingCtx, heroCanvas, 20);
      if (sendVisible) blitOrbTo2d(sendOrbCtx, heroCanvas, 22);
      if (stopVisibleOrb) blitOrbTo2d(stopOrbCtx, heroCanvas, 22);
    }

    if (shouldRunContinuousLoop()) {
      rafId = requestAnimationFrame(frame);
    }
  }
  wakeRenderLoop();

  // ── Views & smooth menu transitions ─────────────────────────────────────
  const chatMessages = $('chat-messages');
  const SECTION_ORDER = { home: 0, chat: 0, graphs: 1, artifacts: 2, files: 3, activity: 4, settings: 5 };
  const reducedMotion = () => window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  // Sliding active pills for the sidebar nav and header segmented tabs
  const navWrap = sidebar.querySelector('.lu-nav');
  let navPill = null;
  if (navWrap) {
    navPill = el('div', { class: 'lu-nav-pill', 'aria-hidden': 'true' });
    navWrap.prepend(navPill);
    navWrap.classList.add('has-pill');
  }
  function syncNavPill(instant = false) {
    if (!navPill || !navWrap) return;
    const active = navWrap.querySelector('.lu-nav-btn.active');
    if (!active || active.offsetHeight === 0) { navPill.classList.remove('ready'); return; }
    const y = active.offsetTop;
    const h = active.offsetHeight;
    if (instant || !navPill.classList.contains('ready')) {
      navPill.style.transition = 'none';
      navPill.style.transform = `translate3d(0, ${y}px, 0)`;
      navPill.style.height = `${h}px`;
      void navPill.offsetWidth;
      navPill.style.transition = '';
      navPill.classList.add('ready');
    } else {
      navPill.style.transform = `translate3d(0, ${y}px, 0)`;
      navPill.style.height = `${h}px`;
    }
  }

  function ensureTabPill(headEl) {
    const bar = headEl?.querySelector('.lu-tabs');
    if (!bar) return null;
    let pill = bar.querySelector('.lu-tab-pill');
    if (!pill) {
      pill = el('div', { class: 'lu-tab-pill', 'aria-hidden': 'true' });
      bar.prepend(pill);
      bar.classList.add('has-pill');
    }
    return { bar, pill };
  }
  function syncTabPill(headEl, instant = false) {
    const pair = ensureTabPill(headEl);
    if (!pair) return;
    const { bar, pill } = pair;
    const active = bar.querySelector('.lu-tab.active');
    if (!active || active.offsetWidth === 0) { pill.classList.remove('ready'); return; }
    const x = active.offsetLeft;
    const w = active.offsetWidth;
    if (instant || !pill.classList.contains('ready')) {
      pill.style.transition = 'none';
      pill.style.transform = `translate3d(${x}px, 0, 0)`;
      pill.style.width = `${w}px`;
      void pill.offsetWidth;
      pill.style.transition = '';
      pill.classList.add('ready');
    } else {
      pill.style.transform = `translate3d(${x}px, 0, 0)`;
      pill.style.width = `${w}px`;
    }
  }
  function syncAllTabPills(instant = false) {
    syncTabPill(headGraphs, instant);
    syncTabPill(headFiles, instant);
    syncTabPill(headActivity, instant);
  }
  window.addEventListener('resize', () => { syncNavPill(true); syncAllTabPills(true); }, { passive: true });

  // Active-layer helpers for cross-fade + directional glide between sections
  const leaveTimers = new WeakMap();
  const enterTimers = new WeakMap();
  function clearAnim(node) {
    if (!node) return;
    clearTimeout(leaveTimers.get(node));
    clearTimeout(enterTimers.get(node));
    node.classList.remove('lu-leaving', 'lu-entering', 'lu-head-entering', 'lu-sub-entering', 'lu-thread-entering');
  }
  function viewLayers(view) {
    const body = [];
    let headEl = null;
    if (view === 'home') { body.push($('chat-panel'), $('lu-home')); }
    else if (view === 'chat') { body.push($('chat-panel')); }
    else if (view === 'graphs') {
      headEl = headGraphs;
      body.push(S.gmode === 'overview' ? $('lu-graphs-overview') : (S.gmode === 'inspect' ? $('lu-explorer') : $('canvas')));
    } else if (view === 'artifacts') {
      body.push($('art-view'));
    } else if (view === 'files') {
      headEl = headFiles;
      body.push(S.fmode === 'manage' ? $('files-pane') : $('lu-files'));
    } else if (view === 'activity') {
      headEl = headActivity;
      body.push(S.amode === 'feed' ? $('lu-activity') : $('logs-pane'));
    } else if (view === 'settings') {
      headEl = headSettings;
      body.push($('settings-pane'));
    }
    return { body: body.filter(Boolean), head: headEl };
  }
  function markLeaving(elNode, dirPx, ms) {
    if (!elNode) return;
    clearAnim(elNode);
    elNode.style.setProperty('--lu-dir', `${dirPx}px`);
    elNode.classList.add('lu-leaving');
    leaveTimers.set(elNode, setTimeout(() => {
      elNode.classList.remove('lu-leaving');
    }, ms));
  }
  function markEntering(elNode, cls, dirPx, ms) {
    if (!elNode) return;
    clearAnim(elNode);
    elNode.style.setProperty('--lu-dir', `${dirPx}px`);
    void elNode.offsetWidth;
    elNode.classList.add(cls);
    enterTimers.set(elNode, setTimeout(() => {
      elNode.classList.remove(cls);
    }, ms));
  }
  function animateSubSwap(outEl, inEl) {
    if (reducedMotion() || !inEl || outEl === inEl) return;
    if (outEl) markLeaving(outEl, 10, 220);
    markEntering(inEl, 'lu-sub-entering', 10, 270);
  }

  let loadingTimer = null;
  let threadSwitchDir = 12;
  let threadGhost = null;
  let threadGhostTimer = null;
  function clearThreadGhost() {
    clearTimeout(threadGhostTimer);
    if (threadGhost) { threadGhost.remove(); threadGhost = null; }
  }
  function spawnThreadGhost(dirPx) {
    clearThreadGhost();
    if (reducedMotion() || !chatHasContent()) return;
    const panel = $('chat-panel');
    if (!panel) return;
    const box = chatMessages.getBoundingClientRect();
    const panelBox = panel.getBoundingClientRect();
    const ghost = document.createElement('div');
    ghost.className = 'lu-thread-ghost';
    ghost.setAttribute('aria-hidden', 'true');
    ghost.style.setProperty('--lu-dir', `${dirPx}px`);
    // Match exact clientWidth (excludes scrollbar) & viewport rect so nothing reflows or shifts horizontally.
    ghost.style.top = `${box.top - panelBox.top}px`;
    ghost.style.left = `${box.left - panelBox.left}px`;
    ghost.style.width = `${chatMessages.clientWidth}px`;
    ghost.style.height = `${box.height}px`;

    const inner = document.createElement('div');
    inner.className = 'lu-thread-ghost-inner';
    // Clone children in exact flow order and shift by the exact scrollTop — pixel-identical frame 0.
    const visibleTop = box.top - 120;
    const visibleBottom = box.bottom + 120;
    let firstTop = null;
    for (const child of chatMessages.children) {
      if (child.id === 'chat-welcome' || child.id === 'lu-working') continue;
      const r = child.getBoundingClientRect();
      if (r.bottom < visibleTop || r.top > visibleBottom) continue;
      if (firstTop === null) firstTop = r.top - box.top;
      const clone = child.cloneNode(true);
      // Avoid duplicate IDs inside the transient ghost layer.
      clone.removeAttribute('id');
      for (const withId of clone.querySelectorAll('[id]')) withId.removeAttribute('id');
      inner.append(clone);
    }
    if (!inner.children.length) return;
    // Place the first cloned child at its exact current y-offset (can be negative if scrolled mid-message).
    inner.style.paddingTop = '0px';
    inner.style.transform = `translate3d(0, ${firstTop}px, 0)`;
    ghost.append(inner);
    panel.append(ghost);
    threadGhost = ghost;
    threadGhostTimer = setTimeout(clearThreadGhost, 210);
  }
  function animateThreadEnter() {
    chatMessages.classList.remove('lu-thread-loading');
    if (reducedMotion()) return;
    markEntering(chatMessages, 'lu-thread-entering', threadSwitchDir, 320);
  }
  function setLoadingChat(sessionId, { animate = false } = {}) {
    clearTimeout(loadingTimer);
    S.loadingChat = sessionId || null;
    S.loadingRetries = 0;
    if (S.loadingChat) {
      if (animate && !reducedMotion()) {
        clearAnim(chatMessages);
        chatMessages.style.setProperty('--lu-dir', `${threadSwitchDir}px`);
        chatMessages.classList.add('lu-thread-loading');
      }
      // Retry chat:history-request if the socket was mid-reconnect or the first
      // request was slow/dropped, instead of prematurely kicking the user to Home.
      const scheduleRetry = () => {
        loadingTimer = setTimeout(() => {
          if (S.loadingChat !== sessionId) return;
          if (S.loadingRetries < 2) {
            S.loadingRetries += 1;
            wsSend({ type: 'chat:history-request', sessionId });
            scheduleRetry();
            return;
          }
          // After retries (~12s total), clear the loading animation; keep the
          // conversation view open if this is a known server chat (so we never
          // bounce a real thread to the empty Home hero on a slow/dropped socket).
          S.loadingChat = null;
          chatMessages.classList.remove('lu-thread-loading');
          refreshChatView();
        }, 4000);
      };
      scheduleRetry();
    } else {
      chatMessages.classList.remove('lu-thread-loading');
    }
  }
  function chatHasContent() {
    for (const child of chatMessages.children) if (child.id !== 'chat-welcome' && child.id !== 'lu-working') return true;
    return false;
  }
  function chatShouldShowConversation() {
    const busy = typeof chatBusy !== 'undefined' && chatBusy;
    if (chatHasContent() || busy || S.loadingChat === S.current || isCliSessionId(S.current)) return true;
    // Never bounce a known non-empty server chat back to the Home hero just
    // because its history frame was delayed or dropped while reconnecting.
    const meta = S.chats.find((c) => c.sessionId === S.current);
    if (meta && (meta.messages == null || meta.messages > 0)) return true;
    return false;
  }
  function refreshChatView() {
    if (S.section !== 'chat') return;
    const target = chatShouldShowConversation() ? 'chat' : 'home';
    if (target === S.view) return;
    applyView(target);
  }
  function applyView(view) {
    const prevView = S.view;
    const changed = prevView !== view;
    const shouldAnimate = changed && S.started && !reducedMotion();
    const prevLayers = shouldAnimate ? viewLayers(prevView) : null;

    if (changed) {
      S.view = view;
      document.body.dataset.view = view;
      prismDirty = true;
      orbDirty = true;
      wakeRenderLoop();
    }
    document.body.dataset.gmode = S.gmode;
    document.body.dataset.fmode = S.fmode;
    document.body.dataset.amode = S.amode;
    for (const btn of sidebar.querySelectorAll('.lu-nav-btn')) btn.classList.toggle('active', btn.dataset.nav === S.section);
    for (const tab of headGraphs.querySelectorAll('.lu-tab')) tab.classList.toggle('active', tab.dataset.gmode === S.gmode);
    for (const tab of headFiles.querySelectorAll('.lu-tab')) tab.classList.toggle('active', tab.dataset.fmode === S.fmode);
    for (const tab of headActivity.querySelectorAll('.lu-tab')) tab.classList.toggle('active', tab.dataset.amode === S.amode);
    syncNavPill(!S.started);
    requestAnimationFrame(() => syncAllTabPills(!S.started || changed));

    if (shouldAnimate) {
      const nextLayers = viewLayers(view);
      const fromIdx = SECTION_ORDER[prevView] ?? 0;
      const toIdx = SECTION_ORDER[view] ?? 0;
      const dir = toIdx >= fromIdx ? 14 : -14;
      const nextBodySet = new Set(nextLayers.body);
      for (const elOut of prevLayers.body) {
        if (!nextBodySet.has(elOut)) markLeaving(elOut, dir, 230);
      }
      if (prevLayers.head && prevLayers.head !== nextLayers.head) {
        markLeaving(prevLayers.head, dir, 200);
      }
      for (const elIn of nextLayers.body) {
        if (!prevLayers.body.includes(elIn)) markEntering(elIn, 'lu-entering', dir, 350);
      }
      if (nextLayers.head && nextLayers.head !== prevLayers.head) {
        markEntering(nextLayers.head, 'lu-head-entering', dir, 310);
      }
    }
    renderTop();
  }
  function isCreator() {
    return typeof _userRole === 'undefined' || _userRole === 'creator' || _userRole === 'admin' || _userRole == null;
  }
  const views = () => window.Lumina?.views || {};
  function syncLegacyPanes() {
    // The older panes only open in the modes that still use them.
    try {
      const wantFiles = S.section === 'files' && S.fmode === 'manage';
      const wantLogs = S.section === 'activity' && S.amode !== 'feed';
      if (typeof openRightPanel === 'function' && typeof closeRightPanel === 'function') {
        if (wantFiles) openRightPanel('files-pane', true); else closeRightPanel('files-pane');
        if (wantLogs) { openRightPanel('logs-pane', true); if (typeof setLogView === 'function') setLogView(S.amode === 'tokens' ? 'tokens' : 'system'); } else closeRightPanel('logs-pane');
      }
    } catch (e) { console.warn('[lumina] legacy pane', e); }
  }
  function showSection(section) {
    if ((section === 'files' || section === 'activity') && !isCreator()) section = 'chat';
    if (isPhone() && PHONE_HIDDEN_SECTIONS.has(section)) section = 'chat';
    const prev = S.section;
    const leavingSettings = prev === 'settings' && section !== 'settings';
    S.section = section;
    syncLegacyPanes();
    if (section === 'chat') {
      const targetView = chatShouldShowConversation() ? 'chat' : 'home';
      applyView(targetView);
      if (leavingSettings) setTimeout(() => { try { if (S.section !== 'settings' && typeof closeSettingsPanel === 'function') closeSettingsPanel(); } catch {} }, 230);
      if (prev !== 'chat') refreshModel();
      if (!isPhone()) setTimeout(() => input.focus(), 0);
      return;
    }
    applyView(section);
    if (leavingSettings) setTimeout(() => { try { if (S.section !== 'settings' && typeof closeSettingsPanel === 'function') closeSettingsPanel(); } catch {} }, 230);
    try {
      if (section === 'files') views().files?.show();
      if (section === 'activity') views().activity?.show();
      if (section === 'settings' && typeof openSettingsPanel === 'function') {
        if (isPhone() && !pendingSettingsCat) setSettingsMobDetail(false);
        settingsPane?.classList.add('lu-settings-loading');
        Promise.resolve(openSettingsPanel()).then(() => {
          dressSettings();
          settingsPane?.classList.remove('lu-settings-loading');
        }, () => {
          settingsPane?.classList.remove('lu-settings-loading');
        });
      }
      if (section === 'graphs') { loadGraphs(); setGraphMode(S.gmode, { animate: false }); }
    } catch (e) { console.warn('[lumina] open view', e); }
  }
  function setGraphMode(mode, { animate = true } = {}) {
    const prevMode = S.gmode;
    const nextMode = ['inspect', 'legacy'].includes(mode) ? mode : 'overview';
    const outEl = animate && prevMode !== nextMode ? (prevMode === 'overview' ? $('lu-graphs-overview') : $('lu-explorer')) : null;
    S.gmode = nextMode;
    store.set('gmode', S.gmode === 'legacy' ? 'inspect' : S.gmode);
    applyView(S.view);
    if (animate && prevMode !== nextMode && S.view === 'graphs') {
      const inEl = nextMode === 'overview' ? $('lu-graphs-overview') : (nextMode === 'inspect' ? $('lu-explorer') : $('canvas'));
      animateSubSwap(outEl, inEl);
    }
    if (S.gmode === 'inspect') views().explorer?.show();
    if (S.gmode === 'legacy') requestAnimationFrame(() => window.dispatchEvent(new Event('resize')));
  }
  function setFileMode(mode) {
    const prevMode = S.fmode;
    const nextMode = mode === 'manage' ? 'manage' : 'browse';
    const outEl = prevMode !== nextMode ? (prevMode === 'manage' ? $('files-pane') : $('lu-files')) : null;
    S.fmode = nextMode;
    applyView(S.view);
    syncLegacyPanes();
    if (prevMode !== nextMode && S.view === 'files') {
      animateSubSwap(outEl, nextMode === 'manage' ? $('files-pane') : $('lu-files'));
    }
    if (S.fmode === 'browse') views().files?.show();
  }
  function setActivityMode(mode) {
    const prevMode = S.amode;
    const nextMode = ['system', 'tokens'].includes(mode) ? mode : 'feed';
    const outEl = prevMode !== nextMode ? (prevMode === 'feed' ? $('lu-activity') : $('logs-pane')) : null;
    S.amode = nextMode;
    applyView(S.view);
    syncLegacyPanes();
    if (prevMode !== nextMode && S.view === 'activity') {
      animateSubSwap(outEl, nextMode === 'feed' ? $('lu-activity') : $('logs-pane'));
    }
    if (S.amode === 'feed') views().activity?.show();
  }
  /** Put a draft in the composer of the open chat and take the person there. */
  function ask(text) {
    showSection('chat');
    input.value = text;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    setTimeout(() => { input.focus(); input.setSelectionRange(input.value.length, input.value.length); }, 30);
  }

  function cliSessionById(sessionId) {
    return S.cliSessions.find((s) => s.sessionId === sessionId) || null;
  }
  function cliFallbackTitle(sessionId) {
    const raw = String(sessionId || '').replace(/^cli:/, '');
    const rest = raw.includes('@') ? raw.slice(raw.indexOf('@') + 1) : raw;
    const parts = rest.split('-');
    return parts.length >= 3 ? parts.slice(0, parts.length - 2).join('-') : (rest || 'Code session');
  }
  function cliDisplayTitle(sessOrId) {
    const sess = typeof sessOrId === 'string' ? cliSessionById(sessOrId) : sessOrId;
    if (sess) return sess.title || sess.project || cliFallbackTitle(sess.sessionId);
    return cliFallbackTitle(sessOrId);
  }
  function cliIsOnline(sessionId) {
    if (!isCliSessionId(sessionId)) return false;
    if (cliSessionById(sessionId)?.online) return true;
    return S.cliOnline.get(sessionId) === true;
  }
  function syncCliComposerState() {
    const isCli = isCliSessionId(S.current);
    const online = isCli ? cliIsOnline(S.current) : true;
    const offlineBannerId = 'lu-cli-offline-note';
    let banner = $(offlineBannerId);
    if (isCli && !online) {
      if (!banner) {
        banner = el('div', { id: offlineBannerId, class: 'lu-cli-offline-note', role: 'status' },
          `<span>This Persona Code / Desktop session is offline. Reconnect it to keep chatting.</span>`);
        inputArea?.prepend(banner);
      }
      banner.hidden = false;
      input.disabled = true;
      sendBtn.disabled = true;
      input.placeholder = 'Session offline — waiting for reconnect…';
    } else {
      if (banner) banner.hidden = true;
      if (input.disabled) input.disabled = false;
      const wsConnected = $('ws-status')?.classList.contains('connected');
      if (wsConnected) sendBtn.disabled = false;
      if (isCli) {
        const s = cliSessionById(S.current);
        const label = s?.clientKind === 'desktop' ? 'Persona Desktop' : 'Persona Code';
        const name = cliDisplayTitle(s || S.current);
        input.placeholder = isPhone() ? `Message ${name}` : `Message ${name} (${label})…`;
      } else {
        syncMobilePlaceholder();
      }
    }
  }

  // ── Top bar + status card ───────────────────────────────────────────────
  function getAuthProfile(sessionId) {
    if (!sessionId) return 'personal';
    const mapped = S.authProfiles.get(sessionId);
    if (mapped === 'work' || mapped === 'personal') return mapped;
    const chat = S.chats.find((c) => c.sessionId === sessionId);
    if (chat?.authProfile === 'work') return 'work';
    const cli = S.cliSessions.find((s) => s.sessionId === sessionId);
    if (cli?.authProfile === 'work') return 'work';
    return 'personal';
  }
  function setLocalAuthProfile(sessionId, profile) {
    if (!sessionId) return;
    const norm = profile === 'work' ? 'work' : 'personal';
    S.authProfiles.set(sessionId, norm);
    const chat = S.chats.find((c) => c.sessionId === sessionId);
    if (chat) chat.authProfile = norm;
    const cli = S.cliSessions.find((s) => s.sessionId === sessionId);
    if (cli) cli.authProfile = norm;
  }
  function canSwitchAuthProfile() {
    if (S.solo) return false;
    if (isCliSessionId(S.current)) return true;
    return isCreator();
  }
  function renderAuthProfileToggle() {
    const pill = $('lu-auth-profile');
    if (!pill) return;
    const inChatSurface = S.view === 'chat' || S.view === 'home';
    const visible = inChatSurface && canSwitchAuthProfile();
    pill.hidden = !visible;
    if (!visible) return;
    const cur = getAuthProfile(S.current);
    const isWork = cur === 'work';
    pill.classList.toggle('is-work', isWork);
    pill.dataset.activeProfile = cur;
    for (const btn of pill.querySelectorAll('.lu-ap-seg')) {
      const on = btn.dataset.profile === cur;
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-checked', on ? 'true' : 'false');
    }
  }
  function requestAuthProfile(profile) {
    const next = profile === 'work' ? 'work' : 'personal';
    if (!S.current || getAuthProfile(S.current) === next) return;
    setLocalAuthProfile(S.current, next);
    renderAuthProfileToggle();
    renderModelChip();
    refreshModel();
    renderChats();
    wsSend({ type: 'auth_profile:set', sessionId: S.current, profile: next });
  }
  function chatTitle(sessionId) {
    if (sessionId === MAIN) return 'Main chat';
    if (isCliSessionId(sessionId)) return cliDisplayTitle(sessionId);
    return S.chats.find((c) => c.sessionId === sessionId)?.title || 'New chat';
  }
  function activeGraph() { return S.graphs.find((g) => g.active) || S.graphs[0] || null; }
  function renderTop() {
    const inChat = S.view === 'chat';
    const phone = isPhone();
    const viewingCli = inChat && isCliSessionId(S.current);
    $('lu-clear').hidden = !(inChat && S.current === MAIN);
    $('lu-terminal').hidden = !(S.view === 'activity' && isCreator() && !phone);
    $('lu-expand').hidden = !phone && !document.body.classList.contains('lu-sidebar-collapsed');
    const cliPill = $('lu-cli-pill');
    if (cliPill) {
      cliPill.hidden = !viewingCli || phone;
      if (viewingCli) {
        const info = cliSessionById(S.current);
        const online = cliIsOnline(S.current);
        const isDesktop = info?.clientKind === 'desktop';
        cliPill.classList.toggle('offline', !online);
        cliPill.classList.toggle('is-desktop', isDesktop);
        cliPill.classList.toggle('is-code', !isDesktop);
        cliPill.title = [cliDisplayTitle(info || S.current), info?.cwd, info?.clientVersion].filter(Boolean).join('\n') || S.current;
        const kindLabel = isDesktop ? 'Desktop' : 'Code';
        $('lu-cli-pill-kind').textContent = kindLabel;
        $('lu-cli-pill-name').textContent = cliDisplayTitle(info || S.current);
        const bits = [];
        if (info?.project && info.project !== cliDisplayTitle(info)) bits.push(info.project);
        if (info?.branch) bits.push(info.branch);
        else if (info?.os) bits.push(info.os);
        if (info?.mode) bits.push(info.mode);
        bits.push(online ? 'online' : 'offline');
        $('lu-cli-pill-meta').textContent = bits.join(' · ');
      }
    }
    const bmBtn = $('lu-bookmark');
    if (bmBtn) {
      const activeChat = (!S.solo && inChat && S.current !== MAIN && !isCliSessionId(S.current)) ? S.chats.find((c) => c.sessionId === S.current) : null;
      bmBtn.hidden = !activeChat;
      const on = !!activeChat?.bookmarked;
      bmBtn.classList.toggle('is-bookmarked', on);
      bmBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
      bmBtn.title = on ? 'Remove bookmark' : 'Bookmark thread';
      bmBtn.setAttribute('aria-label', on ? 'Remove bookmark' : 'Bookmark thread');
      bmBtn.innerHTML = svg(on ? IC.bookmarkSolid : IC.bookmark, phone ? 16 : 15, 1.8);
    }
    renderAuthProfileToggle();
    syncCliComposerState();
    const mobTitle = $('lu-mob-title');
    const mobSearch = $('lu-mob-search');
    const mobNew = $('lu-mob-new');
    if (mobTitle) {
      // On home view, keep the header airy like Claude (just menu button on left, search + compose on right).
      mobTitle.hidden = !phone || S.view === 'home';
      const sectionNames = { graphs: 'Memory Graphs', artifacts: 'Artifacts', files: 'Workspace', activity: 'Activity', settings: 'Settings' };
      const label = S.view === 'chat' ? chatTitle(S.current) : (sectionNames[S.view] || 'Persona');
      const txt = $('lu-mob-title-txt');
      if (txt) txt.textContent = label;
    }
    if (mobSearch) mobSearch.hidden = !phone || S.view === 'settings';
    if (mobNew) mobNew.hidden = !phone || S.solo || S.view === 'home' || S.view === 'settings';
  }
  function renderStatus() {
    const meta = STATE_META[S.optical];
    const offline = $('ws-status') && !$('ws-status').classList.contains('connected');
    $('lu-ssc-title').textContent = offline ? 'Offline' : meta.label;
    const nodes = S.graphs.reduce((sum, g) => sum + (Number(g.nodeCount) || 0), 0);
    $('lu-ssc-sub').textContent = S.graphs.length
      ? `${S.graphs.length} graph${S.graphs.length === 1 ? '' : 's'} mounted · ${nodes} node${nodes === 1 ? '' : 's'} live`
      : '';
  }

  // ── Graphs: sidebar pins, overview cards ────────────────────────────────
  const GRAPH_COLORS = ['#6ee7ff', '#a855f7', '#f472b6', '#34d399', '#fb923c', '#60a5fa', '#fbbf24', '#c084fc', '#2dd4bf', '#a3e635'];
  const graphColor = (i) => GRAPH_COLORS[i % GRAPH_COLORS.length];
  function graphKind(g) {
    if (g.active) return 'Active Graph';
    const role = String(g.role || '').toLowerCase();
    if (role === 'general_kb') return 'Protected KB';
    if (role.includes('design') && role.includes('kb')) return 'Design KB';
    if (role.includes('design')) return 'Design Project';
    if (role.includes('project') || g.appScope) return 'Project Graph';
    if (g.platform || role.includes('channel')) return 'Channel Graph';
    if (g.webappUser || g.username || role.includes('user')) return 'User Graph';
    if (g.protected) return 'Protected Graph';
    return 'Graph';
  }
  async function loadGraphs() {
    try {
      const res = await fetch(API + '/api/graphs', { headers: typeof authHeaders === 'function' ? authHeaders() : {} });
      const data = await res.json();
      if (Array.isArray(data.graphs)) S.graphs = data.graphs;
    } catch { /* keep the last list */ }
    renderGraphs();
    renderStatus();
    renderTop();
    renderCards();
    views().explorer?.graphsChanged();
  }
  function openGraph(slug) {
    S.section = 'graphs';
    showSection('graphs');
    setGraphMode('inspect');
    views().explorer?.open(slug);
  }
  function renderGraphs() {
    const index = new Map(S.graphs.map((g, i) => [g.slug, i]));
    $('lu-graph-count').textContent = S.graphs.length ? String(S.graphs.length) : '';
    const nodes = S.graphs.reduce((sum, g) => sum + (Number(g.nodeCount) || 0), 0);
    $('lu-head-graphs-sub').textContent = `${S.graphs.length} scoped SQLite graph${S.graphs.length === 1 ? '' : 's'} · ${nodes} nodes across local, project, channel, and shared knowledge bases`;
    $('lu-tab-overview').textContent = S.graphs.length ? `All ${S.graphs.length} Graphs` : 'All Graphs';
    const grid = $('lu-graph-grid');
    grid.innerHTML = '';
    S.graphs.forEach((g, i) => {
      const tags = [];
      if (g.edgeCount != null) tags.push(`${g.edgeCount} edges`);
      if (g.communityCount) tags.push(`${g.communityCount} communities`);
      if (g.protected) tags.push('Protected');
      if (g.inspectOnly) tags.push('Read only');
      const card = el('div', { class: 'lu-gcard', role: 'button', tabindex: '0' }, `
        <div class="lu-gcard-top"><span class="lu-gcard-kind"><i style="--c:${graphColor(i)}"></i>${esc(graphKind(g))}</span><span class="lu-gcard-count">${Number(g.nodeCount) || 0} nodes</span></div>
        <h3>${esc(g.name || g.slug)}</h3>
        <p>${esc(g.description || 'No description yet.')}</p>
        <div class="lu-gcard-foot">${tags.map((t) => `<span class="lu-tag">${esc(t)}</span>`).join('')}</div>`);
      card.addEventListener('click', () => openGraph(g.slug));
      card.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target === card) openGraph(g.slug); });
      grid.append(card);
    });
    $('lu-scope-name').textContent = activeGraph()?.name || 'Default';
  }

  // ── Home cards ──────────────────────────────────────────────────────────
  function renderCards() {
    const cards = [];
    const liveCli = S.cliSessions[0];
    if (liveCli) {
      const isDesktop = liveCli.clientKind === 'desktop';
      const kind = isDesktop ? 'Persona Desktop' : 'Persona Code';
      cards.push({ text: `Jump into “${cliDisplayTitle(liveCli)}”`, meta: `${kind} · online`, icon: isDesktop ? IC.desktop : IC.terminal, run: () => openChat(liveCli.sessionId) });
    }
    const recent = S.chats[0];
    if (recent) cards.push({ text: `Continue “${recent.title}”`, meta: 'Recent chat', icon: IC.chat, run: () => openChat(recent.sessionId) });
    const nodes = S.graphs.reduce((sum, g) => sum + (Number(g.nodeCount) || 0), 0);
    cards.push({ text: S.graphs.length > 1 ? `Explore all ${S.graphs.length} memory graphs and the shared knowledge base` : 'Explore the memory graph', meta: `${S.graphs.length} graph${S.graphs.length === 1 ? '' : 's'} · ${nodes} nodes`, icon: IC.graphs, run: () => showSection('graphs') });
    if (isCreator()) cards.push({ text: 'Browse workspace files, tools, and project archives', meta: 'Workspace', icon: IC.files, run: () => showSection('files') });
    const wrap = $('lu-cards');
    wrap.innerHTML = '';
    wrap.style.gridTemplateColumns = `repeat(${Math.min(3, cards.length)}, 1fr)`;
    for (const c of cards.slice(0, 3)) {
      const b = el('button', { class: 'lu-btn lu-card', type: 'button' }, `<p>${esc(c.text)}</p><span class="lu-card-meta">${svg(c.icon)}<span>${esc(c.meta)}</span></span>`);
      b.addEventListener('click', c.run);
      wrap.append(b);
    }
  }

  // ── Chats ───────────────────────────────────────────────────────────────
  function parseTs(ts) {
    if (!ts) return new Date();
    const d = new Date(String(ts).includes('T') ? ts : String(ts).replace(' ', 'T') + 'Z');
    return Number.isNaN(d.getTime()) ? new Date() : d;
  }
  function dayBucket(date) {
    const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    const diff = Math.round((startOfDay(new Date()) - startOfDay(date)) / 86400000);
    if (diff <= 0) return 'Today';
    if (diff === 1) return 'Yesterday';
    if (diff < 7) return 'This week';
    return 'Earlier';
  }
  function statusDot(sessionId) {
    if (S.busy.get(sessionId)) return '<span class="lu-item-dot busy" title="Working"></span>';
    const w = S.wakeups.get(sessionId);
    if (Array.isArray(w) && w.length) {
      const next = w[0];
      const title = next?.reason ? `Waiting for follow-up: ${next.reason}` : 'Waiting for scheduled follow-up';
      return `<span class="lu-item-dot waiting" title="${esc(title)}"></span>`;
    }
    if (S.unread.has(sessionId)) return '<span class="lu-item-dot unread" title="New reply"></span>';
    return '<span class="lu-item-ic">◦</span>';
  }
  function toggleBookmark(sessionId) {
    if (!sessionId || sessionId === MAIN || S.solo) return;
    const chat = S.chats.find((c) => c.sessionId === sessionId);
    if (!chat) return;
    const next = !chat.bookmarked;
    chat.bookmarked = next;
    if (next) chat.bookmarkedAt = chat.bookmarkedAt || new Date().toISOString();
    else delete chat.bookmarkedAt;
    wsSend({ type: 'webchat:bookmark', sessionId, bookmarked: next });
    renderChats();
  }
  function chatItem(chat) {
    const isMain = chat.sessionId === MAIN;
    const bm = !isMain && !!chat.bookmarked;
    const isWork = (chat.authProfile || S.authProfiles.get(chat.sessionId)) === 'work';
    const label = isMain ? (chat.title || 'Main chat') : chat.title;
    const item = el('div', { class: 'lu-item' + (chat.sessionId === S.current && S.section === 'chat' ? ' active' : '') + (bm ? ' is-bookmarked' : '') + (isMain ? ' is-main' : '') + (isWork ? ' is-work' : '') });
    item.dataset.chat = chat.sessionId;
    item.innerHTML = `<button class="lu-item-main" type="button" title="${esc(label)}">${statusDot(chat.sessionId)}<span class="lu-item-txt">${esc(label)}</span>${isWork ? '<span class="lu-work-badge" title="Work profile">WORK</span>' : ''}</button>`
      + (isMain ? '' : `<span class="lu-item-actions"><button class="lu-item-act${bm ? ' is-bookmarked' : ''}" type="button" data-act="bookmark" title="${bm ? 'Remove bookmark' : 'Bookmark'}" aria-label="${bm ? 'Remove bookmark' : 'Bookmark chat'}" aria-pressed="${bm ? 'true' : 'false'}">${svg(bm ? IC.bookmarkSolid : IC.bookmark, 13)}</button><button class="lu-item-act" type="button" data-act="rename" title="Rename" aria-label="Rename chat">${svg(IC.pencil, 13)}</button><button class="lu-item-act" type="button" data-act="delete" title="Delete" aria-label="Delete chat">${svg(IC.trash, 13)}</button></span>`);
    item.querySelector('.lu-item-main').addEventListener('click', () => openChat(chat.sessionId));
    if (!isMain) {
      item.querySelector('[data-act="bookmark"]')?.addEventListener('click', () => toggleBookmark(chat.sessionId));
      item.querySelector('[data-act="rename"]')?.addEventListener('click', () => startRename(item, chat));
      item.querySelector('[data-act="delete"]')?.addEventListener('click', () => {
        if (!confirm(`Delete “${chat.title}”? Its messages are removed for good.`)) return;
        wsSend({ type: 'webchat:delete', sessionId: chat.sessionId });
      });
    }
    return item;
  }
  function startRename(item, chat) {
    const field = el('input', { class: 'lu-item-rename', type: 'text', maxlength: '80', 'aria-label': 'Chat title' });
    field.value = chat.title;
    item.innerHTML = '';
    item.append(field);
    field.focus(); field.select();
    let done = false;
    const finish = (save) => {
      if (done) return; done = true;
      const title = field.value.trim();
      if (save && title && title !== chat.title) { chat.title = title; wsSend({ type: 'webchat:rename', sessionId: chat.sessionId, title }); }
      renderChats();
    };
    field.addEventListener('keydown', (e) => { if (e.key === 'Enter') finish(true); else if (e.key === 'Escape') finish(false); e.stopPropagation(); });
    field.addEventListener('blur', () => finish(true));
  }
  function startCliRename(item, sess) {
    const currentTitle = cliDisplayTitle(sess);
    const field = el('input', { class: 'lu-item-rename', type: 'text', maxlength: '80', 'aria-label': 'Session title' });
    field.value = currentTitle;
    item.innerHTML = '';
    item.append(field);
    field.focus(); field.select();
    let done = false;
    const finish = (save) => {
      if (done) return; done = true;
      const title = field.value.trim();
      if (save && title && title !== currentTitle) {
        sess.title = title;
        sess.titleSource = 'user';
        wsSend({ type: 'cli:rename', sessionId: sess.sessionId, title });
      }
      renderChats();
    };
    field.addEventListener('keydown', (e) => { if (e.key === 'Enter') finish(true); else if (e.key === 'Escape') finish(false); e.stopPropagation(); });
    field.addEventListener('blur', () => finish(true));
  }
  function cliSessionItem(sess) {
    const active = sess.sessionId === S.current && S.section === 'chat';
    const isBusy = !!S.busy.get(sess.sessionId) || !!sess.busy;
    const hasApproval = Array.isArray(sess.pendingApprovals) && sess.pendingApprovals.length > 0;
    const unread = S.unread.has(sess.sessionId);
    const isDesktop = sess.clientKind === 'desktop';
    const isWork = (sess.authProfile || S.authProfiles.get(sess.sessionId)) === 'work';
    const item = el('div', {
      class: 'lu-item lu-cli-item'
        + (isDesktop ? ' is-desktop' : ' is-code')
        + (active ? ' active' : '')
        + (hasApproval ? ' needs-approval' : '')
        + (isWork ? ' is-work' : ''),
    });
    item.dataset.chat = sess.sessionId;
    const dotClass = hasApproval ? 'lu-item-dot approval' : (isBusy ? 'lu-item-dot busy' : (unread ? 'lu-item-dot unread' : (isDesktop ? 'lu-item-dot desktop-online' : 'lu-item-dot online')));
    const dotTitle = hasApproval ? 'Waiting for tool approval' : (isBusy ? 'Working' : (unread ? 'New reply' : 'Online'));
    const title = cliDisplayTitle(sess);
    const subParts = [];
    if (sess.project && sess.project !== title) subParts.push(sess.project);
    if (sess.hostname) subParts.push(sess.hostname);
    if (sess.os) subParts.push(sess.os);
    if (sess.branch) subParts.push(sess.branch);
    if (sess.mode && sess.mode !== 'execute') subParts.push(sess.mode);
    if (!subParts.length) subParts.push(isDesktop ? 'Desktop app' : 'CLI');
    const tip = [title, sess.hostname ? `host: ${sess.hostname}` : '', sess.cwd, sess.branch ? `branch: ${sess.branch}` : '', sess.os, sess.clientVersion].filter(Boolean).join('\n');
    item.innerHTML = `<button class="lu-item-main" type="button" title="${esc(tip)}">`
      + `<span class="${dotClass}" title="${dotTitle}"></span>`
      + `<span class="lu-cli-copy"><span class="lu-item-txt">${esc(title)}</span><span class="lu-cli-sub">${esc(subParts.join(' · '))}</span></span>`
      + (isWork ? `<span class="lu-work-badge" title="Work profile">WORK</span>` : '')
      + `</button>`
      + `<span class="lu-item-actions"><button class="lu-item-act" type="button" data-act="rename" title="Rename session" aria-label="Rename session">${svg(IC.pencil, 13)}</button></span>`
      + (hasApproval ? `<span class="lu-cli-tag warn">Approve</span>` : '');
    item.querySelector('.lu-item-main').addEventListener('click', () => openChat(sess.sessionId));
    item.querySelector('[data-act="rename"]')?.addEventListener('click', () => startCliRename(item, sess));
    return item;
  }

  function renderChats() {
    $('lu-new-chat').style.display = S.solo ? 'none' : '';
    const wrap = $('lu-g-chats');
    wrap.innerHTML = '';
    if (!S.solo && S.cliSessions.length) {
      const desktopSessions = S.cliSessions.filter((s) => s.clientKind === 'desktop');
      const codeSessions = S.cliSessions.filter((s) => s.clientKind !== 'desktop');
      if (desktopSessions.length) {
        const group = el('div', { class: 'lu-group lu-group-cli lu-group-desktop' },
          `<div class="lu-group-head lu-group-head-desktop">${svg(IC.desktop, 11, 1.9)}<span>Persona Desktop</span><span class="lu-group-count">${desktopSessions.length}</span></div><div class="lu-list"></div>`);
        for (const sess of desktopSessions) group.querySelector('.lu-list').append(cliSessionItem(sess));
        wrap.append(group);
      }
      if (codeSessions.length) {
        const group = el('div', { class: 'lu-group lu-group-cli lu-group-code' },
          `<div class="lu-group-head lu-group-head-cli">${svg(IC.terminal, 11, 1.9)}<span>Persona Code</span><span class="lu-group-count">${codeSessions.length}</span></div><div class="lu-list"></div>`);
        for (const sess of codeSessions) group.querySelector('.lu-list').append(cliSessionItem(sess));
        wrap.append(group);
      }
    }
    const bookmarked = [];
    const buckets = new Map();
    for (const chat of S.chats) {
      if (chat.bookmarked) {
        bookmarked.push(chat);
        continue;
      }
      const bucket = dayBucket(parseTs(chat.updated));
      if (!buckets.has(bucket)) buckets.set(bucket, []);
      buckets.get(bucket).push(chat);
    }
    if (bookmarked.length) {
      const group = el('div', { class: 'lu-group lu-group-bookmarked' }, `<div class="lu-group-head lu-group-head-bm">${svg(IC.bookmarkSolid, 10, 1.8)}<span>Bookmarked</span></div><div class="lu-list"></div>`);
      for (const chat of bookmarked) group.querySelector('.lu-list').append(chatItem(chat));
      wrap.append(group);
    }
    for (const name of ['Today', 'Yesterday', 'This week', 'Earlier']) {
      const chats = buckets.get(name);
      if (!chats?.length) continue;
      const group = el('div', { class: 'lu-group' }, `<div class="lu-group-head">${name}</div><div class="lu-list"></div>`);
      for (const chat of chats) group.querySelector('.lu-list').append(chatItem(chat));
      wrap.append(group);
    }
    if (!S.chats.length && !S.cliSessions.length) wrap.append(el('div', { class: 'lu-group' }, `<div class="lu-group-head">Chats</div><div class="lu-empty">${S.solo ? 'Nobody is signed in, so there is one conversation.' : 'New chats appear here. Each one starts with a clean slate.'}</div>`));
    renderTop();
  }

  /** Forget the stream state of the chat being left, so the next one starts clean. */
  function resetChatColumn() {
    try {
      if (typeof window._clearChatStopTimer === 'function') window._clearChatStopTimer();
      if (typeof finalizeStreamingMsg === 'function') finalizeStreamingMsg();
      streamingMsgEl = null; _streamDelta = ''; _thinkingDelta = ''; streamChunks = []; _chatStopped = false;
      if (typeof _resetToolRunGroup === 'function') _resetToolRunGroup();
      if (typeof setActivity === 'function') setActivity(null);
      if (typeof setChatBusy === 'function') setChatBusy(false);
    } catch (e) { console.warn('[lumina] reset chat', e); }
    const welcome = $('chat-welcome');
    chatMessages.innerHTML = '';
    if (welcome) chatMessages.append(welcome);
    // Worker panels and the stop button follow the open chat, not the one just left.
    if (typeof _saRestoreTasks === 'function') _saRestoreTasks([]);
    else $('subagent-container').innerHTML = '';
  }
  // Ultra mode belongs to one chat; the button shows and switches the open chat's.
  function syncUltra() {
    const btn = $('lu-ultra');
    if (!btn) return;
    const usable = S.current !== MAIN && isCreator();
    btn.hidden = !usable;
    const on = usable && S.ultra.has(S.current);
    btn.classList.toggle('on', on);
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  }
  function toggleUltra() {
    if (S.current === MAIN) return;
    const next = !S.ultra.has(S.current);
    if (next) S.ultra.add(S.current); else S.ultra.delete(S.current);
    syncUltra();
    wsSend({ type: isCliSessionId(S.current) ? 'session:ultra' : 'webchat:ultra', sessionId: S.current, enabled: next });
    if (typeof toast === 'function') toast(next ? 'Ultra mode on for this chat: bigger requests go to several workers' : 'Ultra mode off for this chat');
  }

  function renderToolApprovalCard(approval) {
    if (!approval || !approval.id) return;
    const id = String(approval.id);
    S.pendingApprovals.set(id, approval);
    if (approval.sessionId && approval.sessionId !== S.current) return;
    const existing = [...chatMessages.querySelectorAll('.lu-tool-approval')].find((n) => n.dataset.toolId === id);
    if (existing) return;
    const welcome = $('chat-welcome');
    if (welcome) welcome.style.display = 'none';
    const card = el('div', { class: 'chat-msg agent lu-tool-approval' + (approval.dangerous ? ' dangerous' : '') }, `
      <div class="lu-ta-head">
        <span class="lu-ta-badge">${approval.dangerous ? 'Dangerous tool' : 'Tool approval'}</span>
        <strong>${esc(approval.name || 'tool')}</strong>
      </div>
      ${approval.summary ? `<div class="lu-ta-summary"><code>${esc(approval.summary)}</code></div>` : ''}
      <div class="lu-ta-actions">
        <button class="lu-btn lu-ta-btn allow" type="button" data-allow="1">Allow</button>
        <button class="lu-btn lu-ta-btn deny" type="button" data-allow="0">Deny</button>
        <span class="lu-ta-status"></span>
      </div>`);
    card.dataset.toolId = id;
    const respond = (allowed) => {
      card.querySelectorAll('button').forEach((b) => { b.disabled = true; });
      const status = card.querySelector('.lu-ta-status');
      if (status) status.textContent = allowed ? 'Sent: Allow' : 'Sent: Deny';
      wsSend({ type: 'tool:approve', sessionId: approval.sessionId || S.current, id, allowed });
    };
    card.querySelector('[data-allow="1"]')?.addEventListener('click', () => respond(true));
    card.querySelector('[data-allow="0"]')?.addEventListener('click', () => respond(false));
    chatMessages.append(card);
    chatMessages.scrollTop = chatMessages.scrollHeight;
    refreshChatView();
  }

  function resolveToolApprovalCard(toolId, allowed) {
    if (!toolId) return;
    const id = String(toolId);
    S.pendingApprovals.delete(id);
    const card = [...chatMessages.querySelectorAll('.lu-tool-approval')].find((n) => n.dataset.toolId === id);
    if (!card) return;
    card.classList.add('resolved');
    card.querySelectorAll('button').forEach((b) => { b.disabled = true; });
    const status = card.querySelector('.lu-ta-status');
    if (status) status.textContent = allowed ? 'Allowed' : 'Denied';
  }

  function syncObservedCli(nextSessionId) {
    const nextCli = isCliSessionId(nextSessionId) ? nextSessionId : null;
    if (S.observedCli && S.observedCli !== nextCli) {
      wsSend({ type: 'session:unobserve', sessionId: S.observedCli });
      S.observedCli = null;
    }
    if (nextCli && S.observedCli !== nextCli) {
      S.observedCli = nextCli;
      wsSend({ type: 'session:observe', sessionId: nextCli });
    }
  }

  function knownOnServer(sessionId) {
    return sessionId === MAIN || isCliSessionId(sessionId) || S.chats.some((c) => c.sessionId === sessionId);
  }
  // Web chats are stored per signed-in user. A connection with no user (sign-in is
  // off on this install) has only the one conversation, so the shell stays in it.
  function syncSolo() {
    const solo = !window._wsAuth;
    if (solo === S.solo) return;
    S.solo = solo;
    if (solo) S.current = MAIN;
    else if (S.current === MAIN) S.current = newChatId();
    syncSessionGlobal();
    renderChats();
  }
  let pendingJump = null;
  function clearJumpFlash(node) {
    setTimeout(() => node?.classList?.remove('lu-search-hit'), 2600);
  }
  function applyPendingJump(sessionId) {
    if (!pendingJump || pendingJump.sessionId !== sessionId) return;
    const target = pendingJump;
    pendingJump = null;
    requestAnimationFrame(() => {
      let elTarget = null;
      if (target.messageId != null) {
        elTarget = chatMessages.querySelector(`.chat-msg[data-msg-id="${CSS.escape(String(target.messageId))}"]`);
      }
      if (!elTarget && target.query) {
        const terms = target.query.toLowerCase().split(/\s+/).filter((t) => t.length >= 2);
        const msgs = [...chatMessages.querySelectorAll('.chat-msg')];
        for (let i = msgs.length - 1; i >= 0; i--) {
          const txt = (msgs[i].textContent || '').toLowerCase();
          if (terms.length && terms.every((t) => txt.includes(t))) { elTarget = msgs[i]; break; }
        }
      }
      if (elTarget) {
        elTarget.scrollIntoView({ behavior: 'smooth', block: 'center' });
        elTarget.classList.remove('lu-search-hit');
        void elTarget.offsetWidth;
        elTarget.classList.add('lu-search-hit');
        clearJumpFlash(elTarget);
      }
    });
  }

  function openChat(sessionId, { force = false, messageId = null, highlightQuery = '' } = {}) {
    if (S.solo) sessionId = MAIN;
    const changed = sessionId !== S.current;
    if (messageId != null || highlightQuery) {
      pendingJump = { sessionId, messageId, query: highlightQuery };
    } else {
      pendingJump = null;
    }
    if (changed || force) {
      const expectsHistory = knownOnServer(sessionId);
      const prevIdx = S.chats.findIndex((c) => c.sessionId === S.current);
      const nextIdx = S.chats.findIndex((c) => c.sessionId === sessionId);
      threadSwitchDir = (prevIdx >= 0 && nextIdx >= 0 && nextIdx < prevIdx) ? -12 : 12;
      if (changed && S.section === 'chat' && S.view === 'chat') spawnThreadGhost(threadSwitchDir);
      // Set loading flag before clearing #chat-messages so its MutationObserver
      // does not flash the Home view while waiting for chat:history.
      setLoadingChat(expectsHistory ? sessionId : null, { animate: changed && S.section === 'chat' });
      S.current = sessionId;
      syncUltra();
      renderAuthProfileToggle();
      renderModelChip();
      store.set('chat', sessionId);
      syncSessionGlobal();
      resetChatColumn();
      S.unread.delete(sessionId);
      syncObservedCli(sessionId);
      if (expectsHistory) {
        const sent = wsSend({ type: 'chat:history-request', sessionId });
        if (!sent && typeof connectWs === 'function') {
          try { connectWs(); } catch {}
        }
      }
      setOptical(S.busy.get(sessionId) ? 'thinking' : 'idle');
      syncWaiting();
    } else if (pendingJump) {
      applyPendingJump(sessionId);
    }
    showSection('chat');
    renderChats();
  }
  function newChat() {
    if (S.solo) { showSection('chat'); input.focus(); return; }
    // An unused new chat is reused rather than piling up empty ones.
    if (S.section === 'chat' && !knownOnServer(S.current) && !chatHasContent()) { showSection('chat'); input.focus(); return; }
    openChat(newChatId());
  }
  function userSent(text) {
    try { if (typeof chatBusy !== 'undefined' && !chatBusy) { setChatBusy(true); setActivity('sending...'); } } catch { /* chat.js not ready */ }
    setOptical('thinking');
    if (isCliSessionId(S.current)) {
      S.busy.set(S.current, true);
    } else if (S.current !== MAIN && !knownOnServer(S.current)) {
      // The server proposes a title from the discussion and pushes it in a webchat:list frame.
      S.chats.unshift({ sessionId: S.current, title: 'New chat', updated: new Date().toISOString(), messages: 1, busy: true, authProfile: getAuthProfile(S.current) });
    } else {
      const chat = S.chats.find((c) => c.sessionId === S.current);
      if (chat) { chat.updated = new Date().toISOString(); S.chats.sort((a, b) => parseTs(b.updated) - parseTs(a.updated)); }
    }
    renderChats();
    refreshChatView();
  }
  // sendChat() resolves _dispatchChat at call time, so wrapping the global is enough.
  if (typeof window._dispatchChat === 'function') {
    const dispatch = window._dispatchChat;
    window._dispatchChat = function (text) {
      if (isCliSessionId(S.current) && !cliIsOnline(S.current)) {
        if (typeof toast === 'function') toast('That Persona Code / Desktop session is offline.', true);
        return false;
      }
      const ok = dispatch.apply(this, arguments);
      if (ok !== false) userSent(text);
      return ok;
    };
  }

  // ── WebSocket frames ────────────────────────────────────────────────────
  const SESSION_SCOPED = (type) => type.startsWith('chat:') || type.startsWith('ask_user') || type.startsWith('subagent:')
    || type === 'session:wakeups'
    || type === 'plan_proposal' || type === 'plan_applied' || type === 'plan_rejected' || type === 'plan_mode';
  const LIVE_STREAM_TYPES = new Set(['chat:start', 'chat:busy', 'chat:delta', 'chat:thinking', 'chat:tool', 'chat:chunk', 'chat:status']);
  const BUSY_RECONCILE_GRACE_MS = 3000;
  const frameListeners = [];
  let listTimer = null;
  let lastLiveFrameAt = 0;
  let lastMainActivity = null; // { updated, messages, busy } when web:control-panel has activity while signed in
  const requestList = (delay = 0) => { clearTimeout(listTimer); listTimer = setTimeout(() => wsSend({ type: 'webchat:list' }), delay); };

  function ensureMainChatEntry(patch = {}) {
    if (S.solo) return null;
    const nowIso = patch.updated || new Date().toISOString();
    let entry = S.chats.find((c) => c.sessionId === MAIN);
    if (!entry) {
      entry = {
        sessionId: MAIN,
        title: 'Main chat',
        updated: nowIso,
        messages: patch.messages ?? 1,
        busy: !!patch.busy,
      };
      S.chats.unshift(entry);
    } else {
      entry.title = entry.title || 'Main chat';
      if (patch.updated) entry.updated = patch.updated;
      if (patch.messages != null) entry.messages = patch.messages;
      if (patch.busy != null) entry.busy = !!patch.busy;
    }
    lastMainActivity = { updated: entry.updated, messages: entry.messages, busy: entry.busy };
    S.chats.sort((a, b) => parseTs(b.updated) - parseTs(a.updated));
    return entry;
  }

  function reconcileCurrentBusy(serverSaysBusy) {
    if (serverSaysBusy) {
      S.busy.set(S.current, true);
      return;
    }
    if (Date.now() - lastLiveFrameAt < BUSY_RECONCILE_GRACE_MS) return;
    S.busy.delete(S.current);
    try {
      if (typeof chatBusy !== 'undefined' && chatBusy) {
        if (typeof setChatBusy === 'function') setChatBusy(false);
        if (typeof setActivity === 'function') setActivity(null);
      }
    } catch { /* chat.js not ready */ }
    if (S.optical !== 'learning') setOptical('idle');
  }

  function onFrame(msg) {
    const type = typeof msg?.type === 'string' ? msg.type : '';
    if (!type) return false;
    if (type === 'capabilities') {           // first frame of every connection
      syncSolo();
      S.observedCli = null;
      requestList();
      if (!S.solo) wsSend({ type: 'cli:sessions' });
      const activelyStreaming = typeof streamingMsgEl !== 'undefined' && streamingMsgEl && streamingMsgEl.isConnected
        && (Date.now() - lastLiveFrameAt < BUSY_RECONCILE_GRACE_MS);
      if (isCliSessionId(S.current) && !S.solo) {
        syncObservedCli(S.current);
        if (!activelyStreaming) {
          setLoadingChat(S.current);
          wsSend({ type: 'chat:history-request', sessionId: S.current });
        }
      } else if (S.listLoaded && !activelyStreaming && (S.current === MAIN || knownOnServer(S.current))) {
        // Resync the active chat on reconnect (initial load fetches once webchat:list arrives so we don't double-fetch).
        setLoadingChat(S.current);
        wsSend({ type: 'chat:history-request', sessionId: S.current });
      }
      loadGraphs();
      return false;
    }
    if (type === 'cli:sessions') {
      const prevIds = new Set(S.cliSessions.map((s) => s.sessionId));
      const nextList = Array.isArray(msg.sessions) ? msg.sessions : [];
      S.cliSessions = nextList;
      const nextIds = new Set(nextList.map((s) => s.sessionId));
      for (const s of nextList) {
        S.cliOnline.set(s.sessionId, s.online !== false);
        if (s.ultra) S.ultra.add(s.sessionId); else S.ultra.delete(s.sessionId);
        if (s.authProfile === 'work' || s.authProfile === 'personal') S.authProfiles.set(s.sessionId, s.authProfile);
        if (s.sessionId === S.current) reconcileCurrentBusy(!!s.busy);
        else if (s.busy) S.busy.set(s.sessionId, true);
        else S.busy.delete(s.sessionId);
      }
      if (Array.isArray(msg.offlineSessions)) {
        for (const s of msg.offlineSessions) {
          if (s?.sessionId && (s.authProfile === 'work' || s.authProfile === 'personal')) {
            S.authProfiles.set(s.sessionId, s.authProfile);
          }
        }
      }
      for (const oldId of prevIds) {
        if (!nextIds.has(oldId)) S.cliOnline.set(oldId, false);
      }
      if (isCliSessionId(S.current)) {
        S.cliOnline.set(S.current, nextIds.has(S.current));
        const curInfo = nextList.find((s) => s.sessionId === S.current);
        if (!curInfo) reconcileCurrentBusy(false);
        if (curInfo && Array.isArray(curInfo.pendingApprovals)) {
          for (const ap of curInfo.pendingApprovals) renderToolApprovalCard({ ...ap, sessionId: S.current });
        }
      }
      syncUltra();
      renderChats(); renderCards();
      return true;
    }
    if (type === 'cli:status') {
      const sid = String(msg.sessionId || '');
      if (isCliSessionId(sid)) {
        const online = !!msg.cliConnected;
        S.cliOnline.set(sid, online);
        if (sid === S.current && !online && typeof toast === 'function') {
          toast(`“${chatTitle(sid)}” went offline`);
        }
        renderChats(); renderTop();
      }
      return true;
    }
    if (type === 'session:observe:ok') {
      const sid = String(msg.sessionId || '');
      if (isCliSessionId(sid)) {
        S.cliOnline.set(sid, !!msg.cliConnected);
        if (msg.active) S.busy.set(sid, true);
        if (Array.isArray(msg.pendingApprovals) && sid === S.current) {
          for (const ap of msg.pendingApprovals) renderToolApprovalCard({ ...ap, sessionId: sid });
        }
        renderTop();
      }
      return true;
    }
    if (type === 'session:observe:error') {
      if (msg.error && typeof toast === 'function') toast(msg.error, true);
      return true;
    }
    if (type === 'tool:awaiting-approval') {
      const sid = String(msg.sessionId || S.observedCli || S.current);
      if (sid === S.current) {
        renderToolApprovalCard({
          sessionId: sid,
          id: msg.id,
          name: msg.name,
          summary: msg.summary,
          dangerous: !!msg.dangerous,
        });
      } else if (isCliSessionId(sid)) {
        S.unread.add(sid);
        if (typeof toast === 'function') toast(`“${chatTitle(sid)}” needs approval for ${msg.name || 'a tool'}`);
        renderChats();
      }
      return true;
    }
    if (type === 'tool:approval-resolved') {
      resolveToolApprovalCard(msg.id, msg.allowed !== false);
      return true;
    }
    if (type === 'tool:resolved') {
      resolveToolApprovalCard(msg.id, !msg.denied);
      return true;
    }
    if (type === 'ultra_mode') {
      const sid = sessionIdFromMsg(msg);
      if (sid !== MAIN) { if (msg.enabled) S.ultra.add(sid); else S.ultra.delete(sid); }
      if (msg.error && typeof toast === 'function') toast(msg.error, true);
      syncUltra();
      return true;
    }
    if (type === 'auth_profile') {
      const sid = sessionIdFromMsg(msg);
      setLocalAuthProfile(sid, msg.profile === 'work' ? 'work' : 'personal');
      if (msg.error && typeof toast === 'function') toast(msg.error, true);
      renderAuthProfileToggle();
      renderModelChip();
      renderChats();
      return true;
    }
    if (type === 'webchat:list') {
      const incoming = Array.isArray(msg.chats) ? msg.chats.map((c) => (
        c.sessionId === MAIN ? { ...c, title: c.title || 'Main chat' } : c
      )) : [];
      S.chats = incoming;
      // Preserve Main chat entry in the sidebar if it had live activity or is currently open,
      // even when the server's webchat:list only includes web:chat:* rows.
      if (!S.solo && !S.chats.some((c) => c.sessionId === MAIN) && (lastMainActivity || S.current === MAIN)) {
        ensureMainChatEntry(lastMainActivity || { updated: new Date().toISOString(), messages: 0, busy: !!S.busy.get(MAIN) });
      }
      for (const c of S.chats) {
        if (c.ultra) S.ultra.add(c.sessionId); else S.ultra.delete(c.sessionId);
        if (c.authProfile === 'work' || c.authProfile === 'personal') S.authProfiles.set(c.sessionId, c.authProfile);
      }
      syncUltra();
      renderAuthProfileToggle();
      renderModelChip();
      let sawCurrentInList = false;
      for (const c of S.chats) {
        if (c.sessionId === S.current) {
          sawCurrentInList = true;
          reconcileCurrentBusy(!!c.busy);
        } else if (c.busy) {
          S.busy.set(c.sessionId, true);
        } else {
          S.busy.delete(c.sessionId);
        }
      }
      if (!sawCurrentInList && !isCliSessionId(S.current) && S.current !== MAIN && S.busy.get(S.current)) {
        reconcileCurrentBusy(false);
      }
      for (const c of S.chats) {
        if (Array.isArray(c.wakeups) && c.wakeups.length) S.wakeups.set(c.sessionId, c.wakeups);
        else S.wakeups.delete(c.sessionId);
      }
      if (msg.error && typeof toast === 'function') toast(msg.error, true);
      if (msg.deleted) {
        S.unread.delete(msg.deleted); S.busy.delete(msg.deleted); S.wakeups.delete(msg.deleted); S.pendingAsk.delete(msg.deleted); S.authProfiles.delete(msg.deleted);
        if (msg.deleted === S.current) openChat(newChatId());
      }
      syncWaiting();
      if (!S.listLoaded) {
        S.listLoaded = true;
        // A stored chat that exists on the server gets its history on initial load.
        if ((S.current === MAIN || knownOnServer(S.current)) && !isCliSessionId(S.current)) {
          setLoadingChat(S.current);
          wsSend({ type: 'chat:history-request', sessionId: S.current });
        }
      } else if (
        !isCliSessionId(S.current)
        && S.current !== MAIN
        && knownOnServer(S.current)
        && !document.querySelector('#chat-messages .chat-msg')
        && !S.busy.get(S.current)
      ) {
        // A chat created on another client while disconnected now appears in webchat:list — fetch its history.
        wsSend({ type: 'chat:history-request', sessionId: S.current });
      }
      renderChats(); renderCards();
      return true;
    }
    if (type === 'webchat:search-results') {
      if (typeof handleCmdSearchResults === 'function') handleCmdSearchResults(msg);
      return true;
    }
    for (const fn of frameListeners) { try { fn(msg); } catch (e) { console.warn('[lumina] listener', e); } }
    if (type === 'graph:event') {
      // A memory write while nothing else is going on shows as the learning state.
      const op = String(msg.op || '');
      if (S.optical === 'idle' && /^(node|edge|aspect|attribute|hyperedge):(create|update|delete)|^memory:/.test(op)) turnEnded();
      return false;
    }
    if (!SESSION_SCOPED(type)) return false;

    const sid = sessionIdFromMsg(msg);
    if (type === 'chat:start' || type === 'chat:busy') S.busy.set(sid, true);
    if (type === 'chat:done' || type === 'chat:error') S.busy.delete(sid);
    if (type === 'session:wakeups') {
      const list = Array.isArray(msg.wakeups) ? msg.wakeups : [];
      if (list.length) S.wakeups.set(sid, list);
      else S.wakeups.delete(sid);
      renderChats();
      if (sid === S.current) syncWaiting();
      return true;
    }

    if (sid !== S.current) {
      // A reply or user message for a chat that is not on screen: note it, do not draw it here.
      if (type === 'chat:user-message') {
        if (sid === MAIN) {
          ensureMainChatEntry({ updated: new Date().toISOString(), busy: true });
          S.unread.add(MAIN);
        } else if (!isCliSessionId(sid)) {
          const chat = S.chats.find((c) => c.sessionId === sid);
          if (chat) {
            chat.updated = new Date().toISOString();
            S.chats.sort((a, b) => parseTs(b.updated) - parseTs(a.updated));
          } else {
            requestList(200);
          }
        }
        renderChats();
        return true;
      }
      if (type === 'chat:done') {
        S.unread.add(sid);
        if (sid === MAIN) ensureMainChatEntry({ updated: new Date().toISOString(), busy: false });
        else if (!isCliSessionId(sid)) requestList(300);
      }
      if (type === 'chat:start') {
        if (sid === MAIN) ensureMainChatEntry({ updated: new Date().toISOString(), busy: true });
        else if (!isCliSessionId(sid)) requestList(600);
      }
      if (type === 'ask_user') {
        S.pendingAsk.set(sid, msg); S.unread.add(sid);
        if (typeof toast === 'function') toast(`“${chatTitle(sid)}” is asking a question`);
      }
      if (type === 'ask_user_answer_ack' && msg.ok) {
        const pending = S.pendingAsk.get(sid);
        if (pending && (!msg.qid || pending.qid === msg.qid)) S.pendingAsk.delete(sid);
      }
      if (type === 'chat:start' || type === 'chat:done' || type === 'chat:error' || type === 'chat:busy' || type === 'ask_user') renderChats();
      return true;
    }

    // The chat on screen: chat.js draws it; we follow along for state and layout.
    if (LIVE_STREAM_TYPES.has(type)) lastLiveFrameAt = Date.now();
    if (type === 'chat:user-message') {
      if (sid === MAIN) {
        ensureMainChatEntry({ updated: new Date().toISOString(), busy: true });
      } else if (!isCliSessionId(sid)) {
        const chat = S.chats.find((c) => c.sessionId === sid);
        if (chat) {
          chat.updated = new Date().toISOString();
          S.chats.sort((a, b) => parseTs(b.updated) - parseTs(a.updated));
        } else {
          S.chats.unshift({ sessionId: sid, title: 'New chat', updated: new Date().toISOString(), messages: 1, busy: true });
          requestList(200);
        }
      }
      setOptical('thinking');
      queueMicrotask(() => { renderChats(); renderCards(); refreshChatView(); });
      return false;
    }
    if (type === 'chat:start' || type === 'chat:busy' || type === 'chat:thinking') setOptical('thinking');
    else if (type === 'chat:tool') setOptical('tool');
    else if (type === 'chat:delta' || type === 'chat:chunk') setOptical('generating');
    else if (type === 'chat:done') {
      if (typeof window._clearChatStopTimer === 'function') window._clearChatStopTimer();
      turnEnded();
      requestList(400);
      const inCall = typeof window._isVoiceCallActive === 'function' && window._isVoiceCallActive();
      if (speakReplies && !inCall && !msg.fromPeer) {
        if (typeof msg.audioStreamUrl === 'string' && msg.audioStreamUrl && typeof window._playTtsStreamUrl === 'function') {
          window._playTtsStreamUrl(msg.audioStreamUrl);
        } else {
          const speechSource = (typeof msg.spokenText === 'string' && msg.spokenText.trim())
            ? msg.spokenText
            : msg.text;
          if (typeof speechSource === 'string' && speechSource.trim() && speechSource.trim() !== 'NO_REPLY'
              && typeof window._speakReplyText === 'function') {
            window._speakReplyText(speechSource);
          }
        }
      }
    }
    else if (type === 'chat:error') setOptical('idle');
    else if (type === 'chat:status') {
      const s = msg.status;
      if (s === 'tool_exec_start' || s === 'tool_progress' || s === 'parallel_exec') setOptical('tool');
      else if (s === 'tool_exec_done' || s === 'thinking_start' || s === 'thinking') setOptical('thinking');
      else if (s === 'heartbeat') setOptical(msg.phase === 'generating' ? 'generating' : msg.phase === 'tool_call' ? 'tool' : 'thinking');
    }
    if (type === 'chat:start') requestList(600);
    if (type === 'chat:history' || type === 'chat:cleared' || type === 'chat:start' || type === 'chat:done' || type === 'chat:error') {
      const busy = !!msg.busy;
      if (type === 'chat:history' && sid === MAIN && Array.isArray(msg.messages) && msg.messages.length) {
        const lastMsg = msg.messages[msg.messages.length - 1];
        const derivedUpdated = (lastMsg && (lastMsg.ts || lastMsg.created)) || undefined;
        ensureMainChatEntry({ ...(derivedUpdated ? { updated: derivedUpdated } : {}), messages: msg.messages.length, busy });
      }
      queueMicrotask(() => {
        const wasLoading = S.loadingChat === sid;
        if (type === 'chat:history' || type === 'chat:cleared' || type === 'chat:error') {
          if (wasLoading) setLoadingChat(null);
        }
        if (type === 'chat:cleared') {
          const chatMeta = S.chats.find((c) => c.sessionId === sid);
          if (chatMeta) chatMeta.messages = 0;
        }
        if (type === 'chat:history') {
          if (Array.isArray(msg.messages)) {
            const chatMeta = S.chats.find((c) => c.sessionId === sid);
            if (chatMeta) chatMeta.messages = msg.messages.length;
          }
          if (msg.authProfile === 'work' || msg.authProfile === 'personal') {
            setLocalAuthProfile(sid, msg.authProfile);
            renderAuthProfileToggle();
            renderModelChip();
          }
          if (isCliSessionId(sid) && typeof msg.cliConnected === 'boolean') {
            S.cliOnline.set(sid, msg.cliConnected);
          }
          if (busy) {
            S.busy.set(sid, true);
            try { setChatBusy(true); setActivity('working…'); } catch { /* chat.js not ready */ }
            setOptical('thinking');
          } else if (typeof msg.busy === 'boolean') {
            reconcileCurrentBusy(false);
          }
          if (typeof _saRestoreTasks === 'function') { try { _saRestoreTasks(msg.tasks); } catch (e) { console.warn('[lumina] restore tasks', e); } }
          if (Array.isArray(msg.tasks) && msg.tasks.length) S.busy.set(sid, true);
          if (Array.isArray(msg.wakeups)) {
            if (msg.wakeups.length) S.wakeups.set(sid, msg.wakeups);
            else S.wakeups.delete(sid);
          }
          syncWaiting();
          const ask = S.pendingAsk.get(sid);
          if (ask) { S.pendingAsk.delete(sid); try { handleWsMessage(ask); } catch { /* card is optional */ } }
          if (isCliSessionId(sid)) {
            const curInfo = cliSessionById(sid);
            if (curInfo && Array.isArray(curInfo.pendingApprovals)) {
              for (const ap of curInfo.pendingApprovals) renderToolApprovalCard({ ...ap, sessionId: sid });
            }
          }
          if (wasLoading && S.section === 'chat' && chatHasContent()) animateThreadEnter();
          applyPendingJump(sid);
        }
        renderChats(); renderCards(); refreshChatView();
      });
    }
    return false;
  }
  // terminal.js installed its own hook earlier in the load order; ours runs first, then its.
  const prevHook = window._onWsMessage;
  const hook = function (msg) {
    let swallowed = false;
    try { swallowed = onFrame(msg); } catch (e) { console.warn('[lumina] frame', e); }
    if (swallowed) return true;
    return typeof prevHook === 'function' ? prevHook(msg) : false;
  };
  window._onWsMessage = hook;
  // Keep the stage in step with what chat.js draws, and stop a stale state lingering.
  // A visible "working" line at the end of the conversation from the moment a message is
  // sent until the turn ends. (The old shell showed this in its dock, which is gone.)
  const working = el('div', { id: 'lu-working', role: 'status', 'aria-live': 'polite' }, `<span class="lu-working-mark">${H ? '<canvas id="lu-working-canvas" width="44" height="44" aria-hidden="true"></canvas>' : markSvg(20)}</span><span class="lu-working-name">Persona</span><span class="lu-working-text" id="lu-working-text">thinking</span><span class="lu-working-dots" aria-hidden="true"><i></i><i></i><i></i></span>`);
  workingCtx = working.querySelector('#lu-working-canvas')?.getContext('2d') || null;
  const waiting = el('div', { id: 'lu-waiting', role: 'status', 'aria-live': 'polite' }, `<span class="lu-waiting-dot" aria-hidden="true"></span><span class="lu-waiting-copy"><span class="lu-waiting-title">Waiting for follow-up</span><span class="lu-waiting-meta"></span></span><button class="lu-waiting-cancel" type="button" title="Cancel scheduled follow-up">Cancel</button>`);
  waiting.querySelector('.lu-waiting-cancel')?.addEventListener('click', () => {
    const list = S.wakeups.get(S.current);
    const next = Array.isArray(list) ? list[0] : null;
    if (!next?.id) return;
    wsSend({ type: 'wakeup:cancel', sessionId: S.current, wakeupId: next.id });
  });
  function formatWakeupEta(fireAt) {
    const ms = Number(fireAt || 0) - Date.now();
    if (!Number.isFinite(ms)) return '';
    if (ms <= 5000) return 'checking shortly';
    const sec = Math.ceil(ms / 1000);
    if (sec < 60) return `checking in ${sec}s`;
    const mins = Math.floor(sec / 60);
    const remSec = sec % 60;
    if (mins < 60) return remSec >= 10 && mins < 5 ? `checking in ${mins}m ${remSec}s` : `checking in ${mins}m`;
    const hrs = Math.floor(mins / 60);
    const remMin = mins % 60;
    return remMin ? `checking in ${hrs}h ${remMin}m` : `checking in ${hrs}h`;
  }
  function syncWaiting() {
    const busy = typeof chatBusy !== 'undefined' && chatBusy;
    const list = S.wakeups.get(S.current);
    const next = Array.isArray(list) && list.length ? list[0] : null;
    if (busy || !next) {
      if (waiting.isConnected) waiting.remove();
      return;
    }
    const titleEl = waiting.querySelector('.lu-waiting-title');
    const metaEl = waiting.querySelector('.lu-waiting-meta');
    const eta = formatWakeupEta(next.fireAt);
    const extra = list.length > 1 ? ` · +${list.length - 1} more` : '';
    const titleText = `Waiting · ${eta}${extra}`;
    if (titleEl && titleEl.textContent !== titleText) titleEl.textContent = titleText;
    const reason = String(next.reason || '').trim();
    if (metaEl) {
      metaEl.textContent = reason;
      metaEl.hidden = !reason;
    }
    if (chatMessages.lastElementChild !== waiting) {
      const atBottom = chatMessages.scrollHeight - chatMessages.scrollTop - chatMessages.clientHeight < 140;
      chatMessages.append(waiting);
      if (atBottom) chatMessages.scrollTop = chatMessages.scrollHeight;
    }
  }
  const activityText = $('activity-text');
  function syncWorking() {
    const busy = typeof chatBusy !== 'undefined' && chatBusy;
    if (!busy) {
      if (working.isConnected) working.remove();
      syncWaiting();
      return;
    }
    if (waiting.isConnected) waiting.remove();
    const raw = (activityText?.textContent || '').replace(/\.{2,}\s*$/, '').replace(/\.\.\./g, '').trim();
    const streaming = typeof streamingMsgEl !== 'undefined' && streamingMsgEl && streamingMsgEl.isConnected && streamingMsgEl.textContent;
    // While text is streaming the growing message is the indicator.
    if (streaming) { if (working.isConnected) working.remove(); return; }
    const text = raw || 'thinking';
    const label = working.querySelector('.lu-working-text');
    if (label.textContent !== text) label.textContent = text;
    if (chatMessages.lastElementChild !== working) {
      const atBottom = chatMessages.scrollHeight - chatMessages.scrollTop - chatMessages.clientHeight < 140;
      chatMessages.append(working);
      if (atBottom) chatMessages.scrollTop = chatMessages.scrollHeight;
      orbDirty = true;
      wakeRenderLoop();
    }
  }
  let workingRaf = null;
  const scheduleSyncWorking = () => {
    if (workingRaf != null) return;
    workingRaf = requestAnimationFrame(() => {
      workingRaf = null;
      syncWorking();
    });
  };
  let chatViewRaf = null;
  const scheduleChatDomSync = () => {
    if (chatViewRaf != null) return;
    chatViewRaf = requestAnimationFrame(() => {
      chatViewRaf = null;
      syncWorking();
      refreshChatView();
    });
  };
  if (activityText) new MutationObserver(scheduleSyncWorking).observe(activityText, { childList: true, characterData: true, subtree: true });
  setInterval(() => {
    if (document.hidden) return;
    const busy = typeof chatBusy !== 'undefined' && chatBusy;
    if (!busy && !working.isConnected) return;
    syncWorking();
  }, 400);
  new MutationObserver(scheduleChatDomSync).observe(chatMessages, { childList: true });
  setInterval(() => {
    if (document.hidden) return;
    const busy = typeof chatBusy !== 'undefined' && chatBusy;
    if (!busy && S.optical !== 'idle' && S.optical !== 'learning') setOptical('idle');
    if (busy && S.optical === 'idle') setOptical('thinking');
    if (!busy && (S.wakeups.has(S.current) || waiting.isConnected)) syncWaiting();
  }, 1200);
  let hiddenAt = document.hidden ? Date.now() : 0;
  let lastResyncAt = 0;
  let lastHistoryResyncAt = 0;
  const RESYNC_DEBOUNCE_MS = 2000;
  const HISTORY_RESYNC_MIN_HIDDEN_MS = 30000; // avoid full chat DOM rebuild on brief alt-tab / focus changes
  const HISTORY_RESYNC_COOLDOWN_MS = 30000;
  function resyncOnForeground({ hiddenMs = 0, reason = 'visibility' } = {}) {
    if (document.hidden) return;
    const now = Date.now();
    if (now - lastResyncAt < RESYNC_DEBOUNCE_MS) return;
    lastResyncAt = now;
    if (!window._ws || window._ws.readyState !== 1) return;
    wsSend({ type: 'ping' });
    // Brief window focus changes (e.g. clicking back from DevTools or another window) don't need
    // a full sidebar/history refresh; only refetch lists when returning from a hidden tab or after cooldown.
    const shouldRefreshLists = reason === 'visibility' && hiddenMs >= 5000;
    if (shouldRefreshLists) {
      wsSend({ type: 'webchat:list' });
      if (!S.solo) wsSend({ type: 'cli:sessions' });
    }
    const isBusyNow = Boolean(S.busy.get(S.current)) || (typeof chatBusy !== 'undefined' && !!chatBusy);
    const hasConnectedStream = typeof streamingMsgEl !== 'undefined' && streamingMsgEl && streamingMsgEl.isConnected;
    const liveRecently = (now - lastLiveFrameAt) < 10000;
    const activelyStreaming = (hasConnectedStream && liveRecently) || (isBusyNow && liveRecently && hiddenMs < 15000);
    // Only request full chat:history (which tears down & rebuilds every message DOM node) when the tab
    // was hidden long enough to plausibly miss frames, or when the current known chat has no messages rendered yet.
    const needsInitialMessages = (S.current === MAIN || knownOnServer(S.current)) && !chatHasContent();
    const longAbsence = reason === 'visibility' && hiddenMs >= HISTORY_RESYNC_MIN_HIDDEN_MS && (now - lastHistoryResyncAt) >= HISTORY_RESYNC_COOLDOWN_MS;
    if (!activelyStreaming && (needsInitialMessages || longAbsence)) {
      if (S.current === MAIN || knownOnServer(S.current)) {
        lastHistoryResyncAt = now;
        wsSend({ type: 'chat:history-request', sessionId: S.current });
      }
    }
  }
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      hiddenAt = Date.now();
      return;
    }
    const hiddenMs = hiddenAt ? (Date.now() - hiddenAt) : 0;
    hiddenAt = 0;
    prismDirty = true;
    orbDirty = true;
    wakeRenderLoop();
    scheduleChatDomSync();
    resyncOnForeground({ hiddenMs, reason: 'visibility' });
  });
  window.addEventListener('focus', () => {
    wakeRenderLoop();
    resyncOnForeground({ hiddenMs: 0, reason: 'focus' });
  });
  const wsStatus = $('ws-status');
  if (wsStatus) new MutationObserver(renderStatus).observe(wsStatus, { attributes: true, attributeFilter: ['class'] });
  // ── Settings: Simple mode (default) + Advanced toggle in rail ───────────
  // Simple mode surfaces the everyday controls, plus a quick
  // single-model + preset card on Models. Advanced mode unlocks every operator
  // section and category in-place without losing a single control.
  //
  // One source of truth controls which sections are shown so opening Settings
  // never races with settings.js's old localStorage tab or jumps between pages.
  const credentialsCategory = { id: 'credentials', label: 'Credentials', icon: 'lock', tabs: ['credentials'] };
  const SIMPLE_SECTIONS = {
    credentials: ['#settings-credentials'],
    general: ['#settings-display-name', '#settings-effort-buttons', '#settings-enhanced-recall', '#lu-simple-appearance'],
    models: ['#lu-simple-models', '#settings-providers-dynamic', '#settings-work-profile-section'],
    connections: ['#settings-channels-list', '#settings-channels-panes', '#settings-websearch-searxng-url', '#settings-voice-enabled'],
    memory: ['#settings-graphs-list', '#settings-backup-list', '#settings-graph-export'],
    account: ['#settings-profile-section', '#lu-simple-appearance', '#settings-users-section'],
  };
  const SIMPLE_RAIL = [
    ['Settings', [
      { id: 'general', label: 'General', icon: 'sliders', tabs: ['agent', 'graph-memory'] },
      { id: 'models', label: 'Models', icon: 'model', tabs: ['providers'] },
      { id: 'connections', label: 'Connections', icon: 'link', tabs: ['channels', 'tools', 'agent'] },
      { id: 'memory', label: 'Memory & Backups', icon: 'graphs', tabs: ['graph-memory', 'backups'] },
      credentialsCategory,
      { id: 'account', label: 'Account', icon: 'user', tabs: ['profile', 'users'] },
    ]],
  ];
  const ADVANCED_RAIL = [
    ['Core', [
      { id: 'models', label: 'Models & Providers', icon: 'model', tabs: ['providers'] },
      { id: 'agent', label: 'Agent & Voice', icon: 'sliders', tabs: ['agent'] },
      { id: 'graph-memory', label: 'Graph & Memory', icon: 'graphs', tabs: ['graph-memory'] },
      { id: 'tools', label: 'Tools & Browser', icon: 'activity', tabs: ['tools'] },
    ]],
    ['Extensions', [
      { id: 'channels', label: 'Channels', icon: 'link', tabs: ['channels'] },
      { id: 'plugins', label: 'Plugins & Apps', icon: 'files', tabs: ['plugins', 'apps'] },
    ]],
    ['Instance', [
      { id: 'backups', label: 'Backups & Export', icon: 'backup', tabs: ['backups'] },
      credentialsCategory,
      { id: 'account', label: 'Profile & Users', icon: 'user', tabs: ['profile', 'users'] },
      { id: 'advanced', label: 'Runtime & Budgets', icon: 'settings', tabs: ['advanced'] },
    ]],
  ];
  const CHAT_TIERS = ['casual', 'normal', 'planner', 'subagent', 'learner', 'recall'];
  let settingsMode = store.get('settingsMode', 'simple') === 'advanced' ? 'advanced' : 'simple';
  let settingsCat = null;
  let pendingSettingsCat = null;
  let simpleModelCombo = null;
  let settingsOpening = false;
  let settingsMobDetail = false;

  const setSettingsMobDetail = (detail) => {
    settingsMobDetail = !!detail;
    if (settingsPane) settingsPane.classList.toggle('lu-mob-detail', settingsMobDetail);
    const headEl = $('lu-head-settings');
    if (headEl) headEl.classList.toggle('lu-mob-detail', settingsMobDetail);
  };

  const tabFor = (id) => document.querySelector(`#settings-tabs .settings-tab[data-tab="${id}"]`);
  const tabUsable = (id) => { const t = tabFor(id); return !!t && t.style.display !== 'none' && !t.hidden; };
  const allRailCats = () => (settingsMode === 'advanced' ? ADVANCED_RAIL : SIMPLE_RAIL).flatMap(([, cats]) => cats);

  function ensureSimpleCards() {
    // 1) Appearance card (OLED black toggle synced with the sidebar button).
    // Mount inside the `profile` pane (forAll: true) so non-creator webapp users
    // can always reach and search the OLED toggle as well as creators.
    const profilePane = document.querySelector('#settings-panes .settings-tab-pane[data-tab="profile"]');
    const appearanceHost = profilePane || document.querySelector('#settings-panes .settings-tab-pane[data-tab="agent"]');
    const hostTab = profilePane ? 'profile' : 'agent';
    if (appearanceHost && !$('lu-simple-appearance')) {
      const card = el('div', { class: 'settings-section', id: 'lu-simple-appearance', 'data-target-tab': hostTab, 'data-search-terms': 'oled black dark appearance theme display' }, `
        <h4>Appearance</h4>
        <div class="settings-check">
          <input id="lu-settings-oled" type="checkbox">
          <label for="lu-settings-oled">OLED black mode</label>
        </div>
        <div class="settings-note">Switches surfaces to pure black (#000) while keeping the prism backdrop intact. Saved per browser.</div>
      `);
      card.querySelector('#lu-settings-oled').addEventListener('change', (e) => setOled(e.target.checked));
      appearanceHost.append(card);
    } else if (appearanceHost && $('lu-simple-appearance') && $('lu-simple-appearance').parentElement !== appearanceHost) {
      $('lu-simple-appearance').setAttribute('data-target-tab', hostTab);
      appearanceHost.append($('lu-simple-appearance'));
    }
    const oledChk = $('lu-settings-oled');
    if (oledChk) oledChk.checked = oledOn();

    // Keep settings search accurate in Lumina: CSS hides `.lu-simple-only` during search,
    // so exclude `.lu-simple-only` sections from `_settingsSearchBaseHidden` (and clear hidden
    // match counts) rather than reporting matches on invisible cards.
    if (!window._luSettingsSearchWrapped && typeof window._settingsSearchBaseHidden === 'function') {
      window._luSettingsSearchWrapped = true;
      const origBaseHidden = window._settingsSearchBaseHidden;
      window._settingsSearchBaseHidden = function (section, allowedTabs) {
        if (section?.classList?.contains('lu-simple-only')) return true;
        return origBaseHidden.apply(this, arguments);
      };
    }

    // 2) Simple Models card (Preset picker + single Primary Model selector)
    const provPane = document.querySelector('#settings-panes .settings-tab-pane[data-tab="providers"]');
    if (provPane && !$('lu-simple-models')) {
      const card = el('div', { class: 'settings-section wide lu-simple-only', id: 'lu-simple-models', 'data-target-tab': 'providers', 'data-search-terms': 'model preset primary routing ai llm personal work' }, `
        <h4>Personal Models</h4>
        <div class="settings-note">Pick a saved preset or choose one primary model for <strong>Personal</strong> threads. Configure separate <strong>Work</strong> models and credentials in the Work Profile card below, or turn on <strong>Advanced</strong> in the left rail for full per-tier controls.</div>
        <div class="lu-sm-grid">
          <div class="lu-sm-block">
            <label for="lu-sm-preset">Saved preset</label>
            <div class="lu-sm-row">
              <select id="lu-sm-preset"><option value="">— select preset —</option></select>
            </div>
            <div class="settings-note">Applies immediately using your saved routing preset.</div>
          </div>
          <div class="lu-sm-block">
            <label>Primary model</label>
            <div id="lu-sm-model-slot" class="settings-model-combobox"></div>
            <div class="settings-note" id="lu-sm-model-note">Sets Casual, Normal, Planner, Subagent, Learner, and Recall together. Click <strong>Save changes</strong> to apply.</div>
          </div>
        </div>
      `);
      const sel = card.querySelector('#lu-sm-preset');
      sel.addEventListener('change', async () => {
        const name = sel.value;
        if (!name) return;
        const orig = $('routing-preset-select');
        if (orig) orig.value = name;
        if (window.RoutingPresets?.applyPreset) {
          await window.RoutingPresets.applyPreset();
          refreshModel();
        }
      });
      provPane.prepend(card);
    }
    syncSimpleModelsCard();
  }

  function currentPrimaryModel() {
    const prov = $('settings-model-normal-provider')?.value || $('settings-model-planner-provider')?.value || 'openrouter';
    const modelId = $('settings-model-normal-name')?.value?.trim() || $('settings-model-planner-name')?.value?.trim() || '';
    return { provider: prov, modelId };
  }

  function applySimpleModelToTiers({ provider, modelId, libraryEntry }) {
    if (!modelId) return;
    for (const key of CHAT_TIERS) {
      const provSel = $(`settings-model-${key}-provider`);
      const modelInp = $(`settings-model-${key}-name`);
      if (provSel) {
        if (![...provSel.options].some((o) => o.value === provider)) {
          const opt = document.createElement('option');
          opt.value = provider; opt.textContent = provider;
          provSel.appendChild(opt);
        }
        provSel.value = provider;
        provSel.dataset.currentValue = provider;
      }
      if (modelInp) modelInp.value = modelId;
      const tierRow = provSel?.closest('.settings-model-row');
      if (tierRow?._comboInstance) {
        tierRow._comboInstance.setValue({ provider, modelId });
      }
      if (libraryEntry) {
        const ctxInp = $(`settings-model-${key}-ctx`);
        const cmpInp = $(`settings-model-${key}-compact`);
        const moInp = $(`settings-model-${key}-maxout`);
        const efInp = $(`settings-model-${key}-effort`);
        if (ctxInp) ctxInp.value = libraryEntry.contextWindow || '';
        if (cmpInp) cmpInp.value = libraryEntry.compactAt || '';
        if (moInp) moInp.value = libraryEntry.maxOutput || '';
        if (efInp) efInp.value = libraryEntry.reasoningEffortDefault || 'auto';
      }
      try { if (typeof _settingsOnTierModelChange === 'function') _settingsOnTierModelChange(key); } catch {}
    }
    const note = $('lu-sm-model-note');
    if (note) note.innerHTML = `Ready to switch chat tiers to <code>${esc(provider)}/${esc(modelId)}</code> — click <strong>Save changes</strong> to apply.`;
  }

  function syncSimpleModelsCard() {
    const slot = $('lu-sm-model-slot');
    const cur = currentPrimaryModel();
    if (slot && window.ModelLibrary?.attachTierCombobox) {
      if (!simpleModelCombo) {
        simpleModelCombo = window.ModelLibrary.attachTierCombobox(slot, {
          value: cur,
          placeholder: 'Pick a primary model',
          onChange: applySimpleModelToTiers,
        });
      } else {
        simpleModelCombo.setValue(cur);
        simpleModelCombo.refresh?.();
      }
    }
    const sel = $('lu-sm-preset');
    if (sel && window.RoutingPresets?.loadPresets) {
      window.RoutingPresets.loadPresets().then((presets) => {
        const activeOrig = $('routing-preset-select')?.value || '';
        sel.innerHTML = '<option value="">— select preset —</option>';
        for (const p of presets) {
          const opt = document.createElement('option');
          opt.value = p.name; opt.textContent = p.name;
          sel.appendChild(opt);
        }
        if (activeOrig && presets.some((p) => p.name === activeOrig)) sel.value = activeOrig;
      }).catch(() => {});
    }
    // Note if tiers currently differ from the primary model
    const note = $('lu-sm-model-note');
    if (note && cur.modelId) {
      const distinct = new Set(CHAT_TIERS.map((k) => $(`settings-model-${k}-name`)?.value?.trim()).filter(Boolean));
      note.innerHTML = distinct.size > 1
        ? `Currently using custom per-tier models (normal: <code>${esc(shortModel(cur.modelId))}</code>). Picking a model here sets all 6 chat tiers together.`
        : `Applies to Casual, Normal, Planner, Subagent, Learner, and Recall. Click <strong>Save changes</strong> to apply.`;
    }
  }

  function resolveSimpleSections(catId) {
    const selectors = SIMPLE_SECTIONS[catId] || [];
    const out = new Set();
    for (const sel of selectors) {
      const elNode = document.querySelector(sel);
      const sec = elNode?.closest('.settings-section');
      if (sec) out.add(sec);
    }
    return out;
  }

  function refreshTabsFor(tabs) {
    for (const id of tabs) {
      try { if (typeof _SETTINGS_TAB_REFRESHERS !== 'undefined' && _SETTINGS_TAB_REFRESHERS?.[id]) _SETTINGS_TAB_REFRESHERS[id](); } catch {}
      if (id === 'providers') {
        try { window.WorkProfileSettings?.load?.(); } catch {}
      }
    }
  }

  function applySettingsCategory(catId, { scrollTop = true } = {}) {
    const cats = allRailCats();
    const usableCats = cats.filter((c) => c.tabs.some(tabUsable));
    const picked = usableCats.find((c) => c.id === catId) || usableCats[0];
    if (!picked) return;
    settingsCat = picked.id;
    store.set('settingsCat:' + settingsMode, picked.id);

    // Clear any active search when switching rail categories.
    if ($('settings-search')?.value && typeof _settingsClearSearch === 'function') _settingsClearSearch();

    const panesWrap = $('settings-panes');
    const panes = panesWrap ? [...panesWrap.querySelectorAll('.settings-tab-pane')] : [];
    const sections = panesWrap ? [...panesWrap.querySelectorAll('.settings-section')] : [];
    const usableTabs = picked.tabs.filter(tabUsable);

    if (settingsMode === 'simple') {
      const keep = resolveSimpleSections(picked.id);
      const activeTabs = new Set();
      for (const sec of sections) {
        const show = keep.has(sec);
        sec.classList.toggle('lu-sec-hidden', !show);
        if (show) {
          const t = sec.closest('.settings-tab-pane')?.getAttribute('data-tab');
          if (t) activeTabs.add(t);
        }
      }
      for (const p of panes) p.classList.toggle('active', activeTabs.has(p.getAttribute('data-tab')));
      refreshTabsFor([...activeTabs]);
    } else {
      for (const sec of sections) sec.classList.toggle('lu-sec-hidden', sec.classList.contains('lu-simple-only'));
      const tabSet = new Set(usableTabs);
      for (const p of panes) p.classList.toggle('active', tabSet.has(p.getAttribute('data-tab')));
      refreshTabsFor(usableTabs);
    }

    for (const b of document.querySelectorAll('#lu-settings-rail .lu-sr-btn')) {
      const on = b.dataset.cat === picked.id;
      b.classList.toggle('active', on);
      b.setAttribute('aria-current', on ? 'page' : 'false');
    }
    const backLabel = $('lu-mob-set-back-label');
    if (backLabel) backLabel.textContent = picked.label;
    if (panesWrap && scrollTop && !reducedMotion()) {
      panesWrap.classList.remove('lu-cat-entering');
      void panesWrap.offsetWidth;
      panesWrap.classList.add('lu-cat-entering');
    }
    if (scrollTop && panesWrap) panesWrap.scrollTop = 0;
  }

  function setSettingsMode(mode) {
    const next = mode === 'advanced' ? 'advanced' : 'simple';
    if (next === settingsMode) return;
    // Map current category to the closest counterpart across Simple <-> Advanced.
    const mapToAdv = { general: 'agent', models: 'models', connections: 'channels', memory: 'graph-memory', account: 'account' };
    const mapToSimple = { models: 'models', agent: 'general', 'graph-memory': 'memory', tools: 'connections', channels: 'connections', plugins: 'connections', backups: 'memory', account: 'account', advanced: 'general' };
    const mapped = next === 'advanced' ? mapToAdv[settingsCat] : mapToSimple[settingsCat];
    settingsMode = next;
    store.set('settingsMode', settingsMode);
    if (mapped) pendingSettingsCat = mapped;
    dressSettings({ forceRebuild: true });
  }

  function updateSettingsHeader() {
    const sub = $('lu-head-settings-sub');
    if (!sub) return;
    sub.innerHTML = settingsMode === 'advanced'
      ? 'Advanced mode · full runtime, routing, plugins, and budgets'
      : 'Everyday preferences · switch to Advanced in the sidebar for full operator controls';
  }

  function dressSettings({ forceRebuild = false } = {}) {
    const body = settingsPane?.querySelector('.settings-body');
    if (!body || !$('settings-tabs')) return;
    const slot = $('lu-settings-actions');
    const search = document.querySelector('.settings-searchbar');
    const actions = document.querySelector('.settings-actions');
    if (slot && search && search.parentElement !== slot) { slot.append(search); $('settings-search')?.setAttribute('placeholder', 'Filter settings…'); }
    if (slot && actions && actions.parentElement !== slot) {
      slot.append(actions);
      const save = $('settings-save-btn');
      if (save && /^save$/i.test(save.textContent.trim())) save.textContent = 'Save changes';
    }
    ensureSimpleCards();
    if (settingsPane) settingsPane.dataset.luMode = settingsMode;
    updateSettingsHeader();

    let rail = $('lu-settings-rail');
    if (!rail) { rail = el('nav', { id: 'lu-settings-rail', 'aria-label': 'Settings categories' }); body.prepend(rail); }
    const panesWrap = $('settings-panes');
    if (panesWrap && !$('lu-mob-set-bar')) {
      const bar = el('div', { class: 'lu-mob-set-bar', id: 'lu-mob-set-bar' }, `
        <button class="lu-btn lu-mob-set-back" id="lu-mob-set-back" type="button">${svg(IC.back, 16, 2)}<span>Settings</span></button>
        <span class="lu-mob-set-cur" id="lu-mob-set-back-label"></span>`);
      bar.querySelector('#lu-mob-set-back').addEventListener('click', () => {
        if ($('settings-search')?.value && typeof _settingsClearSearch === 'function') _settingsClearSearch();
        setSettingsMobDetail(false);
      });
      panesWrap.prepend(bar);
    }

    const groups = settingsMode === 'advanced' ? ADVANCED_RAIL : SIMPLE_RAIL;
    const sig = settingsMode + '||' + groups.flatMap(([, cats]) => cats.map((c) => c.id + ':' + c.tabs.filter(tabUsable).join(','))).join('|');
    if (forceRebuild || rail.dataset.sig !== sig) {
      rail.dataset.sig = sig;
      rail.innerHTML = '';
      // Mobile-only account summary card at the top of the Settings list (like Claude's Settings menu).
      const loginName = (typeof _currentUserName !== 'undefined' && _currentUserName) || 'Operator';
      const roleLabel = (typeof _userRole !== 'undefined' && _userRole) ? String(_userRole) : 'user';
      const accCard = el('button', { class: 'lu-btn lu-mob-acc-card', type: 'button' }, `
        <div class="lu-mob-acc-meta"><strong>${esc(loginName)}</strong><span>${svg(IC.user, 13, 1.8)} Persona Instance</span></div>
        <span class="lu-mob-acc-badge">${esc(roleLabel)}</span>`);
      accCard.addEventListener('click', () => { applySettingsCategory('account'); setSettingsMobDetail(true); });
      rail.append(accCard);

      const navWrap = el('div', { class: 'lu-sr-list' });
      let firstId = null;
      for (const [group, cats] of groups) {
        const usable = cats.filter((c) => c.tabs.some(tabUsable));
        if (!usable.length) continue;
        navWrap.append(el('div', { class: 'lu-sr-label' }, group));
        const grpBox = el('div', { class: 'lu-sr-group' });
        for (const cat of usable) {
          const ic = IC[cat.icon] || IC.settings;
          const b = el('button', { class: 'lu-btn lu-sr-btn', type: 'button' }, `<span class="lu-sr-ic">${svg(ic, 17, 1.7)}</span><span class="lu-sr-txt">${esc(cat.label)}</span><span class="lu-sr-chev">${svg(IC.chevR, 15, 1.8)}</span>`);
          b.dataset.cat = cat.id;
          b.addEventListener('click', () => { applySettingsCategory(cat.id); if (isPhone()) setSettingsMobDetail(true); });
          grpBox.append(b);
          if (!firstId) firstId = cat.id;
        }
        navWrap.append(grpBox);
      }
      rail.append(navWrap);

      // Side switch at the bottom of the settings rail (only shown to creators who actually have advanced tabs).
      if (isCreator()) {
        const advWrap = el('div', { class: 'lu-sr-foot' }, `
          <button class="lu-btn lu-sr-adv" id="lu-settings-adv-toggle" type="button" role="switch" aria-checked="${settingsMode === 'advanced' ? 'true' : 'false'}">
            <span class="lu-sr-adv-text">
              <strong>Advanced</strong>
              <small>${settingsMode === 'advanced' ? 'All operator controls' : 'Show power settings'}</small>
            </span>
            <span class="lu-sr-switch" aria-hidden="true"><i></i></span>
          </button>
        `);
        advWrap.querySelector('#lu-settings-adv-toggle').addEventListener('click', () => {
          setSettingsMode(settingsMode === 'advanced' ? 'simple' : 'advanced');
        });
        rail.append(advWrap);
      }

      const storedCat = store.get('settingsCat:' + settingsMode, null);
      const target = pendingSettingsCat || storedCat || settingsCat || firstId;
      const hadExplicitTarget = !!pendingSettingsCat;
      pendingSettingsCat = null;
      if (target) applySettingsCategory(target, { scrollTop: false });
      if (isPhone()) setSettingsMobDetail(hadExplicitTarget);
    } else if (pendingSettingsCat) {
      const target = pendingSettingsCat;
      pendingSettingsCat = null;
      applySettingsCategory(target, { scrollTop: true });
      if (isPhone()) setSettingsMobDetail(true);
    }
  }

  function openSettingsSection(catId = null) {
    if (catId) pendingSettingsCat = catId;
    if (S.section === 'settings') {
      if (catId) { pendingSettingsCat = null; applySettingsCategory(catId); if (isPhone()) setSettingsMobDetail(true); }
      return;
    }
    if (!catId && isPhone()) setSettingsMobDetail(false);
    showSection('settings');
  }

  document.addEventListener('spore-settings-populated', () => {
    ensureSimpleCards();
    refreshModel();
    if (S.section === 'settings') {
      dressSettings();
    }
  });
  document.addEventListener('spore-work-profile-saved', () => {
    refreshModel();
  });
  document.addEventListener('spore-model-library-loaded', () => {
    if (simpleModelCombo) simpleModelCombo.refresh?.();
    if ($('lu-simple-models')) syncSimpleModelsCard();
  });

  if (settingsPane) {
    new MutationObserver(() => {
      if (S.section === 'settings' && !settingsPane.classList.contains('settings-pane-open')) showSection('chat');
    }).observe(settingsPane, { attributes: true, attributeFilter: ['class'] });
  }

  // ── OLED black ──────────────────────────────────────────────────────────
  // True-black surfaces for OLED panels (styles/lumina-oled.css). The prism is unchanged.
  // Switched from the button beside the profile button or from the command palette.
  const oledOn = () => document.documentElement.classList.contains('lumina-oled');
  function renderOled() {
    const on = oledOn();
    $('lu-oled').setAttribute('aria-checked', on ? 'true' : 'false');
    $('lu-oled').title = on ? 'OLED black: on' : 'OLED black: off';
    const chk = $('lu-settings-oled');
    if (chk) chk.checked = on;
  }
  function setOled(on) {
    store.set('oled', !!on);
    document.documentElement.classList.toggle('lumina-oled', !!on);
    renderOled();
  }
  $('lu-oled').addEventListener('click', () => setOled(!oledOn()));
  renderOled();

  // ── Command palette + full-text conversation search ─────────────────────
  let cmdItems = [], cmdSel = 0;
  let cmdSearchReqId = 0, cmdSearchTimer = null, cmdSearchQuery = '', cmdSearchPending = false, cmdSearchHits = [];

  function highlightMatch(text, query) {
    const raw = String(text || '');
    const terms = String(query || '').trim().split(/\s+/).filter((t) => t.length >= 2).slice(0, 8);
    if (!terms.length) return esc(raw);
    const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, (ch) => '\\' + ch);
    const re = new RegExp(`(${terms.map(escRe).join('|')})`, 'ig');
    let out = '', last = 0, m;
    while ((m = re.exec(raw)) !== null) {
      if (m.index > last) out += esc(raw.slice(last, m.index));
      out += `<mark>${esc(m[0])}</mark>`;
      last = m.index + m[0].length;
      if (re.lastIndex === m.index) re.lastIndex++;
    }
    if (last < raw.length) out += esc(raw.slice(last));
    return out;
  }

  function handleCmdSearchResults(msg) {
    if (!cmd.open) return;
    if (msg.reqId !== cmdSearchReqId) return;
    cmdSearchPending = false;
    cmdSearchHits = Array.isArray(msg.results) ? msg.results : [];
    renderCmd();
  }

  function scheduleCmdSearch(rawQuery) {
    clearTimeout(cmdSearchTimer);
    const q = String(rawQuery || '').trim();
    cmdSearchQuery = q;
    if (q.length < 2 || S.solo) {
      cmdSearchReqId++;
      cmdSearchPending = false;
      cmdSearchHits = [];
      return;
    }
    const reqId = ++cmdSearchReqId;
    cmdSearchPending = true;
    cmdSearchTimer = setTimeout(() => {
      if (!cmd.open || reqId !== cmdSearchReqId) return;
      wsSend({ type: 'webchat:search', query: q, reqId, limit: 25 });
    }, 140);
  }

  function cmdEntries() {
    const phone = isPhone();
    const out = [
      { group: 'Go to', label: 'New chat', hint: '', run: newChat },
      { group: 'Go to', label: 'Chat', hint: 'view', run: () => showSection('chat') },
    ];
    if (!phone) out.push({ group: 'Go to', label: 'Memory Graphs', hint: 'view', run: () => showSection('graphs') });
    out.push({ group: 'Go to', label: 'Artifacts', hint: 'view', run: () => showSection('artifacts') });
    out.push({ group: 'Go to', label: 'Settings', hint: 'view', run: () => showSection('settings') });
    if (isCreator() && !phone) {
      out.push({ group: 'Go to', label: 'Workspace', hint: 'view', run: () => showSection('files') });
      out.push({ group: 'Go to', label: 'Activity', hint: 'view', run: () => showSection('activity') });
      out.push({ group: 'Go to', label: 'Terminal', hint: 'window', run: () => $('dock-terminal')?.click() });
    }
    if (S.view === 'chat' && !S.solo && S.current !== MAIN && !isCliSessionId(S.current) && knownOnServer(S.current)) {
      const cur = S.chats.find((c) => c.sessionId === S.current);
      if (cur) out.push({ group: 'This chat', label: cur.bookmarked ? 'Remove bookmark' : 'Bookmark this thread', hint: '', run: () => toggleBookmark(cur.sessionId) });
    }
    for (const s of S.cliSessions) {
      const isDesktop = s.clientKind === 'desktop';
      const groupName = isDesktop ? 'Persona Desktop' : 'Persona Code';
      const hintBits = [];
      if (s.project && s.project !== cliDisplayTitle(s)) hintBits.push(s.project);
      if (s.branch) hintBits.push(s.branch);
      hintBits.push('online');
      out.push({ group: groupName, label: cliDisplayTitle(s), hint: hintBits.join(' · '), sessionId: s.sessionId, run: () => openChat(s.sessionId) });
    }
    for (const c of S.chats) if (c.bookmarked) out.push({ group: 'Bookmarked', label: c.title, hint: dayBucket(parseTs(c.updated)).toLowerCase(), sessionId: c.sessionId, run: () => openChat(c.sessionId) });
    for (const c of S.chats) if (!c.bookmarked) out.push({ group: 'Chats', label: c.title, hint: dayBucket(parseTs(c.updated)).toLowerCase(), sessionId: c.sessionId, run: () => openChat(c.sessionId) });
    if (!phone) {
      for (const g of S.graphs) out.push({ group: 'Graphs', label: g.name || g.slug, hint: `${Number(g.nodeCount) || 0} nodes`, run: () => openGraph(g.slug) });
    }
    out.push({ group: 'Display', label: 'OLED black', hint: oledOn() ? 'on' : 'off', run: () => setOled(!oledOn()) });
    return out;
  }

  function renderCmd() {
    const rawQ = $('lu-cmd-input').value.trim();
    const q = rawQ.toLowerCase();
    const terms = q.split(/\s+/).filter(Boolean);
    const matchesAll = (text) => terms.every((t) => String(text || '').toLowerCase().includes(t));

    if (q.length >= 2 && !S.solo) {
      const msgHits = cmdSearchHits.map((hit) => {
        const countTag = hit.matchCount > 1 ? `${hit.matchCount} matches · ` : '';
        const when = dayBucket(parseTs(hit.at || hit.updated)).toLowerCase();
        return {
          group: 'Conversations',
          label: hit.title || 'New chat',
          snippet: hit.snippet || '',
          role: hit.role || null,
          bookmarked: !!hit.bookmarked,
          hint: `${countTag}${when}`,
          sessionId: hit.sessionId,
          run: () => openChat(hit.sessionId, { messageId: hit.messageId, highlightQuery: rawQ }),
        };
      });
      const hitIds = new Set(msgHits.map((h) => h.sessionId));
      const localMatches = cmdEntries().filter((e) => {
        if (e.sessionId && hitIds.has(e.sessionId)) return false;
        return matchesAll(`${e.label} ${e.group}`);
      });
      cmdItems = [...msgHits, ...localMatches].slice(0, 60);
    } else {
      cmdItems = cmdEntries().filter((e) => !q || matchesAll(`${e.label} ${e.group}`)).slice(0, 60);
    }

    cmdSel = Math.min(cmdSel, Math.max(0, cmdItems.length - 1));
    const box = $('lu-cmd-results');
    box.innerHTML = '';
    if (cmdSearchPending && q.length >= 2 && !cmdSearchHits.length) {
      box.append(el('div', { class: 'lu-cmd-status' }, 'Searching conversations…'));
    }
    if (!cmdItems.length) {
      if (!cmdSearchPending) box.innerHTML = '<div class="lu-cmd-empty">Nothing matches.</div>';
      return;
    }
    let group = '';
    cmdItems.forEach((item, i) => {
      if (item.group !== group) { group = item.group; box.append(el('div', { class: 'lu-cmd-group' }, esc(group))); }
      const cls = 'lu-btn lu-cmd-item' + (item.snippet ? ' lu-cmd-hit' : '') + (i === cmdSel ? ' sel' : '');
      const bm = item.bookmarked ? `<span class="lu-cmd-bm" aria-label="Bookmarked">${svg(IC.bookmarkSolid, 11, 1.8)}</span>` : '';
      const labelHtml = q.length >= 2 ? highlightMatch(item.label, rawQ) : esc(item.label);
      const bodyHtml = item.snippet
        ? `<div class="lu-cmd-hit-top"><span class="lu-cmd-hit-title">${bm}<span>${labelHtml}</span></span><small>${esc(item.hint)}</small></div>`
          + `<div class="lu-cmd-hit-snip">${item.role ? `<em>${item.role === 'user' ? 'You' : 'Persona'}:</em> ` : ''}${highlightMatch(item.snippet, rawQ)}</div>`
        : `<span>${labelHtml}</span><small>${esc(item.hint)}</small>`;
      const b = el('button', { class: cls, type: 'button' }, bodyHtml);
      b.addEventListener('click', () => runCmd(i));
      box.append(b);
    });
    box.querySelector('.sel')?.scrollIntoView({ block: 'nearest' });
  }
  function runCmd(i) { const item = cmdItems[i]; cmd.close(); if (item) item.run(); }
  function openCmd() {
    if (cmd.open) return;
    $('lu-cmd-input').value = '';
    cmdSel = 0;
    cmdSearchReqId++;
    cmdSearchQuery = '';
    cmdSearchPending = false;
    cmdSearchHits = [];
    cmd.showModal();
    renderCmd();
    $('lu-cmd-input').focus();
  }
  $('lu-cmd-input').addEventListener('input', () => {
    cmdSel = 0;
    scheduleCmdSearch($('lu-cmd-input').value);
    renderCmd();
  });
  $('lu-cmd-input').addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { cmdSel = Math.min(cmdItems.length - 1, cmdSel + 1); renderCmd(); e.preventDefault(); }
    else if (e.key === 'ArrowUp') { cmdSel = Math.max(0, cmdSel - 1); renderCmd(); e.preventDefault(); }
    else if (e.key === 'Enter') { runCmd(cmdSel); e.preventDefault(); }
  });
  cmd.addEventListener('close', () => { clearTimeout(cmdSearchTimer); cmdSearchPending = false; });
  cmd.addEventListener('click', (e) => { if (e.target === cmd) cmd.close(); });
  document.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'k') { e.preventDefault(); openCmd(); }
  });

    // ── Model selector in the composer ──────────────────────────────────────
  const jsonFetch = async (path, opts = {}) => {
    const res = await fetch(API + path, { headers: typeof authHeaders === 'function' ? authHeaders() : {}, ...opts });
    if (!res.ok) throw new Error((await res.text().catch(() => '')) || `Server returned ${res.status}`);
    return res.json();
  };
  const shortModel = (spec) => String(spec || '').split('/').pop().replace(/^~/, '');
  const M = {
    raw: '',
    personalRaw: '',
    workRaw: '',
    workPreset: '',
    workModels: {},
    workAvailableModels: [],
    workConfiguredProviders: [],
    presets: [],
    loaded: false,
  };
  const presetModel = (p) => {
    const c = p?.config || p || {};
    const pick = c.models?.normal || c.normalModel || c.normal || c.tiers?.normal;
    if (typeof pick === 'string') return pick;
    if (pick && typeof pick === 'object') {
      if (pick.raw) return String(pick.raw);
      if (pick.provider && pick.model) return pick.provider === 'anthropic' ? String(pick.model) : `${pick.provider}/${pick.model}`;
      if (pick.model) return String(pick.model);
    }
    return '';
  };
  function activeProfileForComposer() {
    return getAuthProfile(S.current) === 'work' ? 'work' : 'personal';
  }
  function resolveWorkEffectiveModel() {
    const direct = M.workModels?.normal || M.workModels?.planner || M.workModels?.casual || '';
    if (direct) return direct;
    if (M.workPreset) {
      const hit = M.presets.find((p) => p.name === M.workPreset);
      const pm = hit ? presetModel(hit) : '';
      if (pm) return pm;
    }
    return M.workRaw || M.personalRaw || '';
  }
  function renderModelChip() {
    if (!isCreator()) return;
    const prof = activeProfileForComposer();
    const isWork = prof === 'work';
    const raw = isWork ? resolveWorkEffectiveModel() : M.personalRaw;
    M.raw = raw;
    modelChip.hidden = false;
    modelChip.classList.toggle('is-work', isWork);
    modelChip.innerHTML = `<i></i><span>${esc(shortModel(raw) || 'Choose model')}</span>${svg('<path d="m7 10 5 5 5-5"/>', 12, 2)}`;
    const inherits = isWork && !M.workModels?.normal && !M.workModels?.planner && !M.workPreset;
    modelChip.title = raw
      ? `${isWork ? 'Work' : 'Personal'} model: ${raw}${inherits ? ' (inheriting Personal)' : ''}`
      : `No ${isWork ? 'Work' : 'Personal'} model is set`;
  }
  async function loadPresetsFull() {
    try {
      const names = (await jsonFetch('/api/models/routing-presets')).presets || [];
      M.presets = await Promise.all(names.map((p) => jsonFetch(`/api/models/routing-presets/${encodeURIComponent(p.name)}`).then((full) => ({ ...p, ...full }), () => p)));
    } catch { M.presets = []; }
    return M.presets;
  }
  async function refreshModel() {
    if (!isCreator()) return;
    try {
      const [settingsData, workData] = await Promise.all([
        jsonFetch('/api/settings').catch(() => null),
        jsonFetch('/api/profiles/work').catch(() => null),
      ]);
      if (settingsData) {
        const m = settingsData?.models?.normal || settingsData?.models?.planner;
        M.personalRaw = String(m?.raw || m?.model || '');
      }
      if (workData?.ok && workData.profile) {
        M.workPreset = String(workData.profile.routingPreset || '').trim();
        M.workModels = (workData.profile.models && typeof workData.profile.models === 'object') ? { ...workData.profile.models } : {};
        M.workAvailableModels = Array.isArray(workData.availableModels) ? workData.availableModels : [];
        M.workConfiguredProviders = Array.isArray(workData.registeredProviders)
          ? workData.registeredProviders.filter((p) => p.configuredInWork).map((p) => p.name)
          : [];
        // If Work uses a preset with no explicit normal override, resolve preset model
        if (!M.workModels.normal && !M.workModels.planner && M.workPreset) {
          const hit = M.presets.find((p) => p.name === M.workPreset)
            || await jsonFetch(`/api/models/routing-presets/${encodeURIComponent(M.workPreset)}`).catch(() => null);
          M.workRaw = hit ? presetModel(hit) : '';
        } else {
          M.workRaw = M.workModels.normal || M.workModels.planner || M.workModels.casual || '';
        }
      }
      M.loaded = true;
      renderModelChip();
    } catch { /* the selector is optional */ }
  }
  async function applyWorkModelQuick(modelSpec) {
    if (!modelSpec) return;
    closeModelMenu();
    try {
      const modelsPatch = {};
      for (const tier of CHAT_TIERS) modelsPatch[tier] = modelSpec;
      const res = await jsonFetch('/api/profiles/work', {
        method: 'PUT',
        headers: { ...(typeof authHeaders === 'function' ? authHeaders() : {}), 'Content-Type': 'application/json' },
        body: JSON.stringify({ routingPreset: null, models: modelsPatch }),
      });
      if (!res?.ok) throw new Error(res?.error || 'Could not update Work model');
      M.workPreset = '';
      M.workModels = { ...(res.profile?.models || modelsPatch) };
      M.workRaw = modelSpec;
      renderModelChip();
      if (typeof toast === 'function') toast(`Work model set to ${shortModel(modelSpec)}`);
      try { window.WorkProfileSettings?.refresh?.(); } catch {}
    } catch (e) {
      if (typeof toast === 'function') toast(e.message || 'Could not update Work model', true);
    }
  }
  async function openModelMenu() {
    const sid = S.current;
    const prof = activeProfileForComposer();
    const isWork = prof === 'work';
    modelMenu.innerHTML = '<div class="lu-model-note">Loading…</div>';
    modelMenu.hidden = false;
    modelChip.setAttribute('aria-expanded', 'true');
    await Promise.all([
      loadPresetsFull(),
      isWork ? refreshModel() : Promise.resolve(),
    ]);
    if (modelMenu.hidden || sid !== S.current || activeProfileForComposer() !== prof) return;
    const activeRaw = isWork ? resolveWorkEffectiveModel() : M.personalRaw;
    let html = `<div class="lu-model-head">${isWork ? 'Work model' : 'Personal model'}</div>`;

    if (isWork) {
      // Quick Work models (prioritize Work-configured providers like claude-sub)
      const workProvSet = new Set(M.workConfiguredProviders);
      const quickModels = M.workAvailableModels.filter((m) => m.provider !== 'chatgpt-sub' && workProvSet.has(m.provider)).slice(0, 12);
      if (quickModels.length) {
        html += quickModels.map((m, i) => {
          const spec = m.provider === 'anthropic' ? m.modelId : `${m.provider}/${m.modelId}`;
          const on = activeRaw && (activeRaw === spec || shortModel(activeRaw) === shortModel(spec) && activeRaw.startsWith(m.provider + '/'));
          return `<button class="lu-btn lu-model-item${on ? ' active' : ''}" type="button" role="menuitem" data-wm="${i}"><span>${esc(m.modelId)}</span><small>${esc(m.provider)}</small></button>`;
        }).join('');
        if (M.presets.length) html += '<div class="lu-model-sep"></div><div class="lu-model-head">Work presets</div>';
      }
      if (M.presets.length) {
        html += M.presets.map((p, i) => {
          const pm = presetModel(p);
          const on = M.workPreset ? M.workPreset === p.name : (pm && shortModel(pm) === shortModel(activeRaw));
          return `<button class="lu-btn lu-model-item${on ? ' active' : ''}" type="button" role="menuitem" data-i="${i}"><span>${esc(p.name)}</span><small>${esc(shortModel(pm))}</small></button>`;
        }).join('');
      } else if (!quickModels.length) {
        html += '<div class="lu-model-note">No Work models configured yet. Configure in Settings → Models.</div>';
      }
      html += `<div class="lu-model-sep"></div><button class="lu-btn lu-model-item" type="button" role="menuitem" data-settings><span>Work model settings…</span></button>`;
      modelMenu.innerHTML = html;
      for (const b of modelMenu.querySelectorAll('[data-wm]')) {
        const m = quickModels[Number(b.dataset.wm)];
        const spec = m.provider === 'anthropic' ? m.modelId : `${m.provider}/${m.modelId}`;
        b.addEventListener('click', () => applyWorkModelQuick(spec));
      }
    } else {
      html += (M.presets.length
        ? M.presets.map((p, i) => {
            const pm = presetModel(p);
            const on = pm && shortModel(pm) === shortModel(activeRaw);
            return `<button class="lu-btn lu-model-item${on ? ' active' : ''}" type="button" role="menuitem" data-i="${i}"><span>${esc(p.name)}</span><small>${esc(shortModel(pm))}</small></button>`;
          }).join('')
        : '<div class="lu-model-note">No routing presets saved yet. Save one in Settings → Models.</div>')
        + `<div class="lu-model-sep"></div><button class="lu-btn lu-model-item" type="button" role="menuitem" data-settings><span>Model settings…</span></button>`;
      modelMenu.innerHTML = html;
    }

    for (const b of modelMenu.querySelectorAll('[data-i]')) b.addEventListener('click', () => applyPreset(M.presets[Number(b.dataset.i)], prof));
    modelMenu.querySelector('[data-settings]').addEventListener('click', () => {
      closeModelMenu(); openSettingsSection('models');
    });
    modelMenu.querySelector('button')?.focus();
  }
  function closeModelMenu() { modelMenu.hidden = true; modelChip.setAttribute('aria-expanded', 'false'); if (typeof syncMobileComposerExpand === 'function') syncMobileComposerExpand(); }
  async function applyPreset(preset, profile = activeProfileForComposer()) {
    if (!preset) return;
    closeModelMenu();
    const isWork = profile === 'work';
    try {
      await jsonFetch(`/api/models/routing-presets/${encodeURIComponent(preset.name)}/apply`, {
        method: 'POST',
        headers: { ...(typeof authHeaders === 'function' ? authHeaders() : {}), 'Content-Type': 'application/json' },
        body: JSON.stringify({ profile: isWork ? 'work' : 'personal' }),
      });
      if (typeof toast === 'function') toast(`${isWork ? 'Work' : 'Personal'} preset “${preset.name}” applied`);
      if (isWork) { try { window.WorkProfileSettings?.refresh?.(); } catch {} }
    } catch (e) { if (typeof toast === 'function') toast(e.message || 'Could not apply the preset', true); }
    refreshModel();
  }
  modelChip.addEventListener('click', () => { closeVoiceMenu(); closeAttachMenu(); modelMenu.hidden ? openModelMenu() : closeModelMenu(); });
  document.addEventListener('pointerdown', (e) => { if (!modelMenu.hidden && !(e.target instanceof Element && e.target.closest('#lu-model-menu, #lu-model'))) closeModelMenu(); });
  modelMenu.addEventListener('keydown', (e) => { if (e.key === 'Escape') { closeModelMenu(); modelChip.focus(); } });

  // ── Wiring ──────────────────────────────────────────────────────────────
  for (const btn of document.querySelectorAll('[data-nav]')) btn.addEventListener('click', () => showSection(btn.dataset.nav));
  for (const tab of headGraphs.querySelectorAll('.lu-tab')) tab.addEventListener('click', () => setGraphMode(tab.dataset.gmode));
  for (const tab of headFiles.querySelectorAll('.lu-tab')) tab.addEventListener('click', () => setFileMode(tab.dataset.fmode));
  for (const tab of headActivity.querySelectorAll('.lu-tab')) tab.addEventListener('click', () => setActivityMode(tab.dataset.amode));
  $('lu-new-chat').addEventListener('click', newChat);
  $('lu-home-btn').addEventListener('click', newChat);
  $('lu-cmd-btn').addEventListener('click', openCmd);
  $('lu-scope').addEventListener('click', () => showSection('graphs'));
  $('lu-clear').addEventListener('click', () => $('btn-clear-chat')?.click());
  $('lu-bookmark')?.addEventListener('click', () => toggleBookmark(S.current));
  $('lu-auth-profile')?.addEventListener('click', (e) => {
    const seg = e.target instanceof Element ? e.target.closest('.lu-ap-seg[data-profile]') : null;
    if (seg) requestAuthProfile(seg.dataset.profile);
  });
  $('lu-terminal').addEventListener('click', () => $('dock-terminal')?.click());
  $('lu-user').addEventListener('click', () => openSettingsSection('account'));
  const narrowDrawerMQ = window.matchMedia('(max-width: 900px)');
  const setCollapsed = (collapsed, { persist = true, restoreFocus = false } = {}) => {
    const wasCollapsed = document.body.classList.contains('lu-sidebar-collapsed');
    document.body.classList.toggle('lu-sidebar-collapsed', collapsed);
    cachedBrandVisible = !collapsed;
    if (!collapsed) { orbDirty = true; wakeRenderLoop(); }
    if (persist && !narrowDrawerMQ.matches && !isPhone()) store.set('sidebarCollapsed', collapsed);
    renderTop();
    if (narrowDrawerMQ.matches && wasCollapsed !== collapsed) {
      if (!collapsed) {
        requestAnimationFrame(() => {
          (sidebar.querySelector('.lu-new-chat:not([style*="display: none"]), .lu-nav-btn, #lu-collapse, button'))?.focus?.();
        });
      } else if (restoreFocus) {
        const trigger = $('lu-expand');
        if (trigger && !trigger.hidden) trigger.focus();
      }
    }
    setTimeout(() => window.dispatchEvent(new Event('resize')), 280);
  };
  const openDrawer = () => setCollapsed(false, { persist: false });
  const closeDrawer = ({ restoreFocus = false } = {}) => setCollapsed(true, { persist: false, restoreFocus });
  $('lu-collapse').addEventListener('click', () => setCollapsed(true, { restoreFocus: narrowDrawerMQ.matches }));
  $('lu-expand').addEventListener('click', () => setCollapsed(false));
  $('lu-mob-title')?.addEventListener('click', () => setCollapsed(!document.body.classList.contains('lu-sidebar-collapsed'), { persist: false }));
  $('lu-mob-search')?.addEventListener('click', () => openCmd());
  $('lu-mob-new')?.addEventListener('click', () => { closeDrawer(); newChat(); });
  $('lu-mob-sb-user')?.addEventListener('click', () => { closeDrawer(); openSettingsSection(); });
  $('lu-mob-sb-search')?.addEventListener('click', () => { closeDrawer(); openCmd(); });
  $('lu-mob-sb-new')?.addEventListener('click', () => { closeDrawer(); newChat(); });
  scrim.addEventListener('click', () => closeDrawer({ restoreFocus: true }));
  if (store.get('sidebarCollapsed', false) || narrowDrawerMQ.matches) document.body.classList.add('lu-sidebar-collapsed');
  narrowDrawerMQ.addEventListener('change', (e) => {
    if (e.matches) {
      document.body.classList.add('lu-sidebar-collapsed');
      renderTop();
    } else if (!store.get('sidebarCollapsed', false)) {
      document.body.classList.remove('lu-sidebar-collapsed');
      renderTop();
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!narrowDrawerMQ.matches) return;
    if (document.body.classList.contains('lu-sidebar-collapsed')) return;
    if (document.querySelector('dialog[open]')) return;
    e.preventDefault();
    closeDrawer({ restoreFocus: true });
  });
  // In a narrow window / phone drawer, picking any nav item or thread closes the drawer cleanly.
  sidebar.addEventListener('click', (e) => {
    if (narrowDrawerMQ.matches && e.target instanceof Element && e.target.closest('.lu-nav-btn, .lu-item-main, .lu-new-chat, .lu-brand, .lu-user')) setTimeout(() => { document.body.classList.add('lu-sidebar-collapsed'); renderTop(); }, 0);
  });
  // Mobile pill composer expands cleanly into the 2-row card when focused or holding a draft (Claude mobile pattern).
  const syncMobileComposerExpand = () => {
    if (!isPhone()) { row.classList.remove('lu-mob-expanded'); return; }
    const expanded = document.activeElement === input || row.classList.contains('lu-has-draft') || !modelMenu.hidden || !voiceMenu.hidden || !attachMenu.hidden;
    row.classList.toggle('lu-mob-expanded', expanded);
  };
  input.addEventListener('focus', syncMobileComposerExpand);
  input.addEventListener('blur', () => setTimeout(syncMobileComposerExpand, 140));
  input.addEventListener('input', syncMobileComposerExpand);
  if (attachBox) new MutationObserver(syncMobileComposerExpand).observe(attachBox, { childList: true });
  mobileMQ.addEventListener('change', () => {
    syncMobileClass();
    syncMobilePlaceholder();
    if (isPhone()) {
      document.body.classList.add('lu-sidebar-collapsed');
      cachedBrandVisible = false;
      if (PHONE_HIDDEN_SECTIONS.has(S.section)) showSection('chat');
    }
    syncMobileComposerExpand();
    renderTop();
    prismDirty = true;
    orbDirty = true;
    wakeRenderLoop();
  });
  // Edge swipe on phones: swipe right from left edge to open the thread drawer, swipe left to close it.
  let swipe = null;
  document.addEventListener('touchstart', (e) => {
    if (!isPhone() || e.touches.length !== 1) return;
    const t = e.touches[0];
    const open = !document.body.classList.contains('lu-sidebar-collapsed');
    if (!open && t.clientX > 28) return;
    if (open && t.clientX > 320 && !(e.target instanceof Element && e.target.closest('#lu-sidebar, #lu-scrim'))) return;
    swipe = { x: t.clientX, y: t.clientY, open, t: performance.now() };
  }, { passive: true });
  document.addEventListener('touchend', (e) => {
    if (!swipe || !isPhone()) { swipe = null; return; }
    const t = e.changedTouches[0];
    const dx = t.clientX - swipe.x;
    const dy = Math.abs(t.clientY - swipe.y);
    const fast = performance.now() - swipe.t < 450;
    if (Math.abs(dx) > 48 && Math.abs(dx) > dy * 1.35 && fast) {
      if (!swipe.open && dx > 48) openDrawer();
      else if (swipe.open && dx < -48) closeDrawer();
    }
    swipe = null;
  }, { passive: true });
  // Track mobile virtual keyboard via visualViewport so the composer stays above the keyboard.
  if (window.visualViewport) {
    const syncVV = () => {
      if (!isPhone()) { document.documentElement.style.removeProperty('--lu-vvh'); return; }
      const h = Math.round(window.visualViewport.height);
      if (h > 160) document.documentElement.style.setProperty('--lu-vvh', `${h}px`);
    };
    window.visualViewport.addEventListener('resize', syncVV);
    window.visualViewport.addEventListener('scroll', syncVV);
    syncVV();
  }

  // ── Start once the person is signed in (the app loses its `hidden` class) ──
  async function start() {
    if (S.started) return;
    S.started = true;
    const name = (typeof _currentUserDisplayName !== 'undefined' && _currentUserDisplayName) || (typeof _currentUserName !== 'undefined' && _currentUserName) || 'there';
    const login = (typeof _currentUserName !== 'undefined' && _currentUserName) || name;
    $('lu-eyebrow').textContent = `Welcome back, ${name}`;
    $('lu-user-name').textContent = login;
    $('lu-avatar').textContent = String(login).slice(0, 2);
    const mobAv = $('lu-mob-avatar');
    if (mobAv) mobAv.textContent = String(login).slice(0, 1).toUpperCase();
    $('lu-user-role').textContent = (typeof _userRole !== 'undefined' && _userRole) || '';
    if (!isCreator()) for (const nav of ['files', 'activity']) for (const b of document.querySelectorAll(`[data-nav="${nav}"]`)) b.style.display = 'none';
    try { if (typeof closeRightPanel === 'function') { closeRightPanel('files-pane'); closeRightPanel('logs-pane'); } } catch { /* panes not ready */ }
    renderChats(); renderGraphs(); renderCards(); renderStatus();
    showSection('chat');
    requestAnimationFrame(() => syncNavPill(true));
    loadGraphs();
    requestList();
    refreshModel();
    // The display name loads a moment after sign-in.
    setTimeout(() => {
      const later = (typeof _currentUserDisplayName !== 'undefined' && _currentUserDisplayName) || '';
      if (later) $('lu-eyebrow').textContent = `Welcome back, ${later}`;
    }, 1500);
  }
  document.body.dataset.view = 'home';
  document.body.dataset.state = 'idle';
  document.body.dataset.gmode = S.gmode;
  if (!app.classList.contains('hidden')) start();
  else new MutationObserver((_, obs) => { if (!app.classList.contains('hidden')) { obs.disconnect(); start(); } }).observe(app, { attributes: true, attributeFilter: ['class'] });

  Object.assign(window.Lumina, { state: S, openChat, newChat, showSection, setOptical, setGraphMode, setFileMode, setActivityMode, ask, loadGraphs });
})();
