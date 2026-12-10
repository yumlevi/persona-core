// lumina-views.js — the Lumina views that have their own design in the brief:
// Graph Explorer (canvas + node inspector), Workspace (file list + preview) and
// Activity (event rows). Loaded right after lumina.js, which owns the shell and
// calls into `Lumina.views`.
(() => {
  'use strict';
  const L = window.Lumina;
  if (!L || !L.main) return;
  const { $, el, esc, store } = L;
  const api = (path, opts = {}) => fetch(API + path, { headers: typeof authHeaders === 'function' ? authHeaders() : {}, ...opts });

  // Node type colours from the design tokens; types the brief does not name borrow the nearest one.
  const TYPE_COLOR = {
    self: '#ffffff', person: '#fbbf24', group: '#fbbf24', project: '#34d399', reference: '#60a5fa', system: '#f87171',
    concept: '#c084fc', topic: '#c084fc', belief: '#c084fc', memory: '#c084fc', device: '#2dd4bf', capability: '#2dd4bf',
    tool: '#fb923c', product: '#fb923c', organization: '#fb923c', channel: '#f472b6', preference: '#f472b6',
    relationship: '#f472b6', place: '#a3e635', location: '#a3e635', skill: '#a3e635', rule: '#f87171', event: '#60a5fa',
  };
  const typeColor = (type) => TYPE_COLOR[String(type || '').toLowerCase()] || '#8b8fa3';
  const clip = (text, n) => { const t = String(text || '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1).trimEnd() + '…' : t; };

  // ═══ Graph Explorer ══════════════════════════════════════════════════════
  const explorerEl = el('section', { id: 'lu-explorer' }, `
    <div class="lu-ge-inner">
      <div class="lu-ge-bar">
        <div class="lu-ge-switcher" id="lu-ge-switcher"></div>
        <div class="lu-ge-search" id="lu-ge-search">
          <input id="lu-ge-q" type="text" role="combobox" aria-expanded="false" aria-controls="lu-ge-results" aria-autocomplete="list" aria-label="Search nodes in all graphs" placeholder="Search memory" autocomplete="off" spellcheck="false">
          <kbd class="lu-ge-key" id="lu-ge-key" aria-hidden="true">/</kbd>
          <button class="lu-btn lu-ge-clear" id="lu-ge-clear" type="button" aria-label="Clear search" hidden>&times;</button>
          <div class="lu-ge-results" id="lu-ge-results" role="listbox" aria-label="Search results" hidden></div>
        </div>
        <div class="lu-ge-tools">
          <button class="lu-btn lu-ge-btn" id="lu-ge-whole" type="button" hidden>Whole graph</button>
          <button class="lu-btn lu-ge-btn" id="lu-ge-fit" type="button">Center</button>
          <button class="lu-btn lu-ge-btn" id="lu-ge-edit" type="button" title="Open the full graph editor: list, type map, timeline, node editing">Edit graph</button>
        </div>
      </div>
      <div class="lu-ge-split">
        <div class="lu-ge-canvas-wrap" id="lu-ge-wrap"><canvas id="lu-ge-canvas" aria-label="Memory graph"></canvas><div class="lu-ge-note" id="lu-ge-note" hidden></div></div>
        <aside class="lu-ge-inspector" id="lu-ge-inspector" aria-label="Node details"></aside>
      </div>
    </div>`);
  L.main.append(explorerEl);

  const G = { slug: null, name: '', nodes: [], edges: [], byId: new Map(), adj: new Map(), selected: null, hover: null, k: 1, tx: 0, ty: 0, loading: false, loadedSlug: null, token: 0, root: null, match: null };
  const canvas = $('lu-ge-canvas');
  const ctx = canvas.getContext('2d');
  const wrap = $('lu-ge-wrap');

  function renderSwitcher() {
    const box = $('lu-ge-switcher');
    box.innerHTML = '';
    L.state.graphs.forEach((g, i) => {
      const pill = el('button', { class: 'lu-btn lu-ge-pill' + (g.slug === G.slug ? ' active' : ''), type: 'button' }, `<i style="--c:${L.graphColor(i)}"></i><span>${esc(g.name || g.slug)}</span>`);
      pill.addEventListener('click', () => openGraph(g.slug));
      box.append(pill);
    });
  }

  // `root` loads just that node and its neighbours: used when a search hit is not in the loaded part of a big graph.
  async function openGraph(slug, { root = null } = {}) {
    if (!slug) return;
    G.slug = slug;
    store.set('explorerGraph', slug);
    renderSwitcher();
    if (G.loadedSlug === slug && G.root === root && G.nodes.length) { draw(); return; }
    const token = ++G.token;
    note('Loading graph…');
    try {
      const res = await api(`/api/graphs/${encodeURIComponent(slug)}/data?` + (root ? `mode=slice&root=${encodeURIComponent(root)}&nodeLimit=120&edgeLimit=600` : 'mode=auto&details=full&nodeLimit=400&edgeLimit=1600'));
      const data = await res.json();
      if (token !== G.token) return;
      if (data.error) throw new Error(data.error);
      G.name = data.graph?.name || slug;
      layout(Array.isArray(data.nodes) ? data.nodes : [], Array.isArray(data.edges) ? data.edges : []);
      G.loadedSlug = slug;
      G.root = root && G.byId.has(root) ? root : null;
      $('lu-ge-whole').hidden = !G.root;
      applyMatch();
      const self = G.byId.get(G.root) || G.nodes.find((n) => n.type === 'self') || [...G.nodes].sort((a, b) => (b.degree || 0) - (a.degree || 0))[0] || null;
      G.selected = self ? self.id : null;
      note(G.root ? `Showing ${G.nodes.length} nodes around “${clip(self.label, 40)}”` : G.nodes.length ? (data.meta?.truncated ? `Showing ${G.nodes.length} of ${data.meta.nodeCount} nodes` : '') : 'This graph has no nodes yet.');
      fit();
      renderInspector();
    } catch (e) {
      if (token !== G.token) return;
      G.nodes = []; G.edges = []; G.byId = new Map(); G.adj = new Map(); G.loadedSlug = null; G.root = null; G.match = null;
      $('lu-ge-whole').hidden = true;
      note('Could not load this graph: ' + e.message);
      draw(); renderInspector();
    }
  }
  function note(text) { const n = $('lu-ge-note'); n.textContent = text || ''; n.hidden = !text; }

  function layout(rawNodes, rawEdges) {
    const nodes = rawNodes.map((n) => ({ id: String(n.id), label: n.label || n.name || String(n.id), type: n.type || '', description: n.description || '', aspects: Array.isArray(n.aspects) ? n.aspects : [], importance: Number(n.importance) || 0, attributeCount: Number(n.attributeCount) || 0, degree: 0 }));
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const seen = new Set();
    const edges = [];
    for (const e of rawEdges) {
      const s = String(e.source?.id ?? e.source), t = String(e.target?.id ?? e.target);
      if (s === t || !byId.has(s) || !byId.has(t)) continue;
      const key = s < t ? `${s}|${t}|${e.type}` : `${t}|${s}|${e.type}`;
      if (seen.has(key)) continue;
      seen.add(key);
      edges.push({ source: s, target: t, type: e.type || 'related' });
      byId.get(s).degree++; byId.get(t).degree++;
    }
    const adj = new Map(nodes.map((n) => [n.id, []]));
    for (const e of edges) { adj.get(e.source).push({ other: e.target, type: e.type, out: true }); adj.get(e.target).push({ other: e.source, type: e.type, out: false }); }

    // Seed positions on rings by distance from the centre node, then let d3-force settle them.
    const centre = nodes.find((n) => n.type === 'self') || [...nodes].sort((a, b) => b.degree - a.degree)[0];
    for (const n of nodes) n.hay = haystack(n);
    const depth = new Map();
    if (centre) {
      depth.set(centre.id, 0);
      const queue = [centre.id];
      while (queue.length) { const id = queue.shift(); for (const link of adj.get(id)) if (!depth.has(link.other)) { depth.set(link.other, depth.get(id) + 1); queue.push(link.other); } }
    }
    const rings = new Map();
    for (const n of nodes) { const d = depth.has(n.id) ? Math.min(depth.get(n.id), 4) : 5; if (!rings.has(d)) rings.set(d, []); rings.get(d).push(n); }
    for (const [d, list] of rings) list.forEach((n, i) => { const a = (i / list.length) * Math.PI * 2 + d * 0.7; n.x = Math.cos(a) * d * 150; n.y = Math.sin(a) * d * 120; });
    if (window.d3?.forceSimulation && nodes.length > 1) {
      const links = edges.map((e) => ({ source: e.source, target: e.target }));
      const sim = d3.forceSimulation(nodes)
        .force('link', d3.forceLink(links).id((n) => n.id).distance(120).strength(0.5))
        .force('charge', d3.forceManyBody().strength(-520).distanceMax(700))
        .force('collide', d3.forceCollide(46))
        .force('x', d3.forceX(0).strength(0.035)).force('y', d3.forceY(0).strength(0.05))
        .stop();
      if (centre) { centre.fx = 0; centre.fy = 0; }
      const ticks = Math.min(320, 120 + nodes.length);
      for (let i = 0; i < ticks; i++) sim.tick();
      if (centre) { centre.fx = null; centre.fy = null; }
    }
    G.nodes = nodes; G.edges = edges; G.byId = byId; G.adj = adj;
  }

  function size() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(1, wrap.clientWidth), h = Math.max(1, wrap.clientHeight);
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) { canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr); }
    return { w, h, dpr };
  }
  function fit() {
    const { w, h } = size();
    if (!G.nodes.length) { G.k = 1; G.tx = w / 2; G.ty = h / 2; draw(); return; }
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (const n of G.nodes) { x0 = Math.min(x0, n.x); x1 = Math.max(x1, n.x); y0 = Math.min(y0, n.y); y1 = Math.max(y1, n.y); }
    const pad = 90;
    G.k = Math.max(0.15, Math.min(1.25, Math.min((w - pad * 2) / Math.max(1, x1 - x0), (h - pad * 2) / Math.max(1, y1 - y0))));
    G.tx = w / 2 - ((x0 + x1) / 2) * G.k;
    G.ty = h / 2 - ((y0 + y1) / 2) * G.k;
    draw();
  }
  const glow = () => getComputedStyle(document.documentElement).getPropertyValue('--glow-rgb').trim() || '158, 102, 255';
  function draw() {
    const { w, h, dpr } = size();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    if (!G.nodes.length) return;
    const X = (n) => n.x * G.k + G.tx, Y = (n) => n.y * G.k + G.ty;
    const centre = G.byId.get(G.selected) || G.nodes.find((n) => n.type === 'self') || G.nodes[0];
    // Faint orbit rings around the centre of the graph.
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.035)'; ctx.lineWidth = 1;
    const home = G.nodes.find((n) => n.type === 'self') || centre;
    for (const r of [150, 310]) { ctx.beginPath(); ctx.ellipse(X(home), Y(home), r * G.k * 1.25, r * G.k, 0, 0, Math.PI * 2); ctx.stroke(); }
    const sel = G.selected;
    ctx.lineWidth = 1; ctx.strokeStyle = 'rgba(255, 255, 255, 0.10)';
    ctx.beginPath();
    for (const e of G.edges) { if (e.source === sel || e.target === sel) continue; const a = G.byId.get(e.source), b = G.byId.get(e.target); ctx.moveTo(X(a), Y(a)); ctx.lineTo(X(b), Y(b)); }
    ctx.stroke();
    if (sel) {
      ctx.lineWidth = 1.6; ctx.strokeStyle = `rgba(${glow()}, 0.78)`;
      ctx.beginPath();
      for (const e of G.edges) { if (e.source !== sel && e.target !== sel) continue; const a = G.byId.get(e.source), b = G.byId.get(e.target); ctx.moveTo(X(a), Y(a)); ctx.lineTo(X(b), Y(b)); }
      ctx.stroke();
    }
    const near = new Set(sel ? (G.adj.get(sel) || []).map((l) => l.other) : []);
    const showAll = (G.k > 0.55 || G.nodes.length <= 40) && !G.match;
    ctx.textAlign = 'center'; ctx.textBaseline = 'top';
    for (const n of G.nodes) {
      const x = X(n), y = Y(n), isSel = n.id === sel, isSelf = n.type === 'self';
      const r = isSelf ? 10 : 7;
      const hit = G.match ? G.match.has(n.id) : false;
      ctx.globalAlpha = G.match && !hit && !isSel ? 0.2 : 1;
      if (hit && !isSel) { ctx.beginPath(); ctx.arc(x, y, r + 4.5, 0, Math.PI * 2); ctx.lineWidth = 1.5; ctx.strokeStyle = `rgba(${glow()}, 0.9)`; ctx.stroke(); }
      if (isSel || isSelf) { ctx.beginPath(); ctx.arc(x, y, r + 6, 0, Math.PI * 2); ctx.fillStyle = 'rgba(255, 255, 255, 0.10)'; ctx.fill(); }
      ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fillStyle = typeColor(n.type); ctx.fill();
      if (n.id === G.hover && !isSel) { ctx.lineWidth = 1.5; ctx.strokeStyle = 'rgba(255, 255, 255, 0.7)'; ctx.stroke(); }
      if (!(showAll || hit || isSel || (!G.match && (isSelf || near.has(n.id))) || n.id === G.hover)) continue;
      const label = clip(n.label, 28);
      ctx.font = `${isSel ? 600 : 500} 12px Inter, sans-serif`;
      if (isSel) {
        const tw = ctx.measureText(label).width, bw = tw + 16, bh = 20, bx = x - bw / 2, by = y + r + 9;
        ctx.fillStyle = 'rgba(12, 12, 17, 0.9)'; ctx.strokeStyle = 'rgba(255, 255, 255, 0.32)'; ctx.lineWidth = 1;
        ctx.beginPath(); ctx.roundRect ? ctx.roundRect(bx, by, bw, bh, 6) : ctx.rect(bx, by, bw, bh); ctx.fill(); ctx.stroke();
        ctx.fillStyle = '#ffffff'; ctx.fillText(label, x, by + 4);
      } else {
        ctx.fillStyle = 'rgba(243, 243, 247, 0.88)'; ctx.fillText(label, x, y + r + 9);
      }
    }
    ctx.globalAlpha = 1;
  }
  function nodeAt(px, py) {
    let best = null, bestD = 18 * 18;
    for (const n of G.nodes) { const dx = n.x * G.k + G.tx - px, dy = n.y * G.k + G.ty - py, d = dx * dx + dy * dy; if (d < bestD) { best = n; bestD = d; } }
    return best;
  }
  const local = (e) => { const r = canvas.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
  let drag = null;
  canvas.addEventListener('pointerdown', (e) => { const [x, y] = local(e); drag = { x, y, tx: G.tx, ty: G.ty, moved: false }; canvas.setPointerCapture(e.pointerId); });
  canvas.addEventListener('pointermove', (e) => {
    const [x, y] = local(e);
    if (drag) {
      if (Math.abs(x - drag.x) + Math.abs(y - drag.y) > 3) drag.moved = true;
      if (drag.moved) { G.tx = drag.tx + (x - drag.x); G.ty = drag.ty + (y - drag.y); draw(); }
      return;
    }
    const hit = nodeAt(x, y);
    const id = hit ? hit.id : null;
    if (id !== G.hover) { G.hover = id; canvas.style.cursor = id ? 'pointer' : 'grab'; draw(); }
  });
  canvas.addEventListener('pointerup', (e) => {
    const [x, y] = local(e);
    if (drag && !drag.moved) { const hit = nodeAt(x, y); if (hit) select(hit.id); }
    drag = null;
  });
  canvas.addEventListener('pointerleave', () => { if (G.hover) { G.hover = null; draw(); } });
  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    const [x, y] = local(e);
    const k = Math.max(0.12, Math.min(3, G.k * Math.exp(-e.deltaY * 0.0015)));
    G.tx = x - ((x - G.tx) / G.k) * k; G.ty = y - ((y - G.ty) / G.k) * k; G.k = k;
    draw();
  }, { passive: false });
  canvas.tabIndex = 0;
  canvas.addEventListener('keydown', (e) => {
    // Arrow keys walk the selected node's connections, so the graph is usable without a mouse.
    const links = G.adj.get(G.selected) || [];
    if (!links.length || !['ArrowRight', 'ArrowLeft', 'ArrowDown', 'ArrowUp'].includes(e.key)) return;
    e.preventDefault();
    G.walk = ((G.walk || 0) + (e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : -1) + links.length) % links.length;
    select(links[G.walk].other);
  });
  function select(id) { if (!G.byId.has(id)) return; G.selected = id; draw(); renderInspector(); }

  function renderInspector() {
    const box = $('lu-ge-inspector');
    const n = G.byId.get(G.selected);
    if (n && !n.aspects.length && n.attributeCount > 0 && !n.detailsAsked) loadDetails(n);
    if (!n) { box.innerHTML = `<p class="lu-gi-desc">${G.nodes.length ? 'Select a node to see what Persona knows about it.' : 'Nothing to show for this graph yet.'}</p>`; return; }
    const facts = [];
    for (const a of n.aspects) for (const at of (a.attributes || [])) facts.push({ text: at.content, importance: Number(at.importance) || 0 });
    facts.sort((a, b) => b.importance - a.importance);
    const links = G.adj.get(n.id) || [];
    box.innerHTML = `
      <span class="lu-gi-tag"><i style="background:${typeColor(n.type)}"></i>${esc(n.type || 'node')} · ${esc(G.name)}</span>
      <h3>${esc(n.label)}</h3>
      ${n.description ? `<p class="lu-gi-desc">${esc(clip(n.description, 420))}</p>` : ''}
      ${facts.length ? `<div><div class="lu-gi-title">Stored facts${facts.length > 6 ? ` (${facts.length})` : ''}</div><div class="lu-gi-list">${facts.slice(0, 6).map((f) => `<div class="lu-gi-fact">${esc(clip(f.text, 240))}</div>`).join('')}</div></div>` : ''}
      ${links.length ? `<div><div class="lu-gi-title">Connections (${links.length})</div><div class="lu-gi-list">${links.slice(0, 12).map((l) => `<button class="lu-btn lu-gi-fact lu-gi-link" type="button" data-id="${esc(l.other)}"><strong>${esc(String(l.type).replace(/_/g, ' '))}</strong> ${l.out ? '→' : '←'} ${esc(clip(G.byId.get(l.other)?.label || l.other, 40))}</button>`).join('')}</div></div>` : ''}
      <button class="lu-btn lu-gi-btn" type="button" id="lu-gi-ask">Ask Persona about ${esc(clip(n.label, 26))}</button>`;
    for (const b of box.querySelectorAll('.lu-gi-link')) b.addEventListener('click', () => select(b.dataset.id));
    $('lu-gi-ask').addEventListener('click', () => L.ask(`Tell me what you know about “${n.label}”.`));
    box.scrollTop = 0;
  }
  async function loadDetails(n) {
    n.detailsAsked = true;
    const slug = G.slug;
    try {
      const res = await api(`/api/graph/node/${encodeURIComponent(n.id)}?scopeGraph=${encodeURIComponent(slug)}`);
      const data = await res.json();
      if (!res.ok || !Array.isArray(data.node?.aspects)) return;
      n.aspects = data.node.aspects;
      n.hay = haystack(n);
      if (G.slug === slug && G.selected === n.id) renderInspector();
    } catch { /* the inspector still shows the description and connections */ }
  }

  // ── Search ───────────────────────────────────────────────────────────────
  // Typing does two things: nodes in view that match stay lit while the rest dim, and the
  // server looks through every graph the user can open (labels, descriptions, stored facts).
  const Q = { text: '', hits: [], active: -1, seq: 0, timer: null, open: false, state: 'idle' };
  const qInput = $('lu-ge-q'), qBox = $('lu-ge-results');
  function haystack(n) {
    const parts = [n.label, n.id, n.type, n.description];
    for (const a of n.aspects) { parts.push(a.name); for (const at of (a.attributes || [])) parts.push(at.content); }
    return parts.filter(Boolean).join('\n').toLowerCase();
  }
  function applyMatch() {
    const q = Q.text.toLowerCase();
    G.match = q.length >= 2 ? new Set(G.nodes.filter((n) => n.hay.includes(q)).map((n) => n.id)) : null;
  }
  const marked = (text, q) => {
    const t = String(text || ''), i = q ? t.toLowerCase().indexOf(q.toLowerCase()) : -1;
    return i < 0 ? esc(t) : esc(t.slice(0, i)) + '<mark>' + esc(t.slice(i, i + q.length)) + '</mark>' + esc(t.slice(i + q.length));
  };
  function setOpen(open) {
    Q.open = open;
    qBox.hidden = !open;
    qInput.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (!open) qInput.removeAttribute('aria-activedescendant');
  }
  function renderResults() {
    const q = Q.text;
    $('lu-ge-clear').hidden = !q;
    $('lu-ge-key').hidden = !!q;
    if (q.length < 2) { setOpen(false); qBox.innerHTML = ''; return; }
    let html = '';
    if (Q.state === 'error') html = '<div class="lu-gs-note">Search did not work. Try again.</div>';
    else if (!Q.hits.length) html = `<div class="lu-gs-note">${Q.state === 'loading' ? 'Searching…' : 'Nothing in memory matches “' + esc(clip(q, 40)) + '”.'}</div>`;
    else {
      const here = Q.hits.filter((h) => h.graph.slug === G.slug), other = Q.hits.filter((h) => h.graph.slug !== G.slug);
      const row = (h) => {
        const i = Q.hits.indexOf(h), n = h.node;
        const where = h.matched === 'label' || h.matched === 'node' ? '' : h.matched === 'id' ? n.id : h.snippet;
        return `<button class="lu-btn lu-gs-item${i === Q.active ? ' active' : ''}" type="button" role="option" id="lu-gs-${i}" data-i="${i}" aria-selected="${i === Q.active}">
          <i style="background:${typeColor(n.type)}"></i>
          <span class="lu-gs-main"><span class="lu-gs-label">${marked(clip(n.label || n.id, 70), q)}</span>${where ? `<span class="lu-gs-snip">${marked(clip(where, 150), q)}</span>` : ''}</span>
          <span class="lu-gs-meta">${esc(n.type || 'node')}${h.graph.slug !== G.slug ? ' · ' + esc(clip(h.graph.name || h.graph.slug, 22)) : ''}</span>
        </button>`;
      };
      const name = L.state.graphs.find((g) => g.slug === G.slug)?.name || G.name || 'this graph';
      if (here.length) html += `<div class="lu-gs-head">In ${esc(name)}</div>` + here.map(row).join('');
      if (other.length) html += `<div class="lu-gs-head">Other graphs</div>` + other.map(row).join('');
    }
    qBox.innerHTML = html;
    setOpen(true);
    if (Q.active >= 0) { qInput.setAttribute('aria-activedescendant', 'lu-gs-' + Q.active); $('lu-gs-' + Q.active)?.scrollIntoView({ block: 'nearest' }); }
  }
  async function runSearch() {
    const q = Q.text, seq = ++Q.seq;
    if (q.length < 2) return;
    try {
      const res = await api(`/api/graphs/search?q=${encodeURIComponent(q)}&limit=40&perGraphLimit=15`);
      const data = await res.json().catch(() => ({}));
      if (seq !== Q.seq) return;
      if (!res.ok || data.error) throw new Error(data.error || 'failed');
      const hits = (Array.isArray(data.results) ? data.results : []).filter((h) => h?.node?.id && h.graph?.slug);
      // The graph on screen first, the server's ranking inside each group.
      Q.hits = [...hits.filter((h) => h.graph.slug === G.slug), ...hits.filter((h) => h.graph.slug !== G.slug)];
      Q.state = 'done';
      Q.active = Q.hits.length ? 0 : -1;
    } catch { if (seq !== Q.seq) return; Q.hits = []; Q.active = -1; Q.state = 'error'; }
    if (document.activeElement === qInput) renderResults();
  }
  function setQuery(text) {
    Q.text = String(text || '').trim();
    clearTimeout(Q.timer);
    Q.seq++;
    Q.hits = []; Q.active = -1; Q.state = Q.text.length >= 2 ? 'loading' : 'idle';
    applyMatch(); draw();
    renderResults();
    if (Q.text.length >= 2) Q.timer = setTimeout(runSearch, 160);
  }
  function centreOn(id) {
    const n = G.byId.get(id);
    if (!n) return;
    const { w, h } = size();
    G.k = Math.max(G.k, 0.9);
    G.tx = w / 2 - n.x * G.k; G.ty = h / 2 - n.y * G.k;
    select(id);
  }
  /** Show one node, switching graph or loading its neighbourhood when it is not on screen yet. */
  async function reveal(slug, id) {
    if (slug !== G.slug) await openGraph(slug);
    if (G.slug === slug && !G.byId.has(id)) await openGraph(slug, { root: id });
    if (G.slug !== slug) return false;
    if (!G.byId.has(id)) { note('That node could not be loaded.'); return false; }
    centreOn(id);
    return true;
  }
  function pick(i) {
    const h = Q.hits[i];
    if (!h) return;
    setOpen(false);
    reveal(h.graph.slug, String(h.node.id));
  }
  qInput.addEventListener('input', () => setQuery(qInput.value));
  qInput.addEventListener('focus', () => { if (Q.text.length >= 2) renderResults(); });
  qInput.addEventListener('blur', () => setOpen(false));
  qInput.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!Q.open) { renderResults(); return; }
      if (!Q.hits.length) return;
      Q.active = (Q.active + (e.key === 'ArrowDown' ? 1 : -1) + Q.hits.length) % Q.hits.length;
      renderResults();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (Q.active >= 0) pick(Q.active);
    } else if (e.key === 'Escape') {
      e.preventDefault(); e.stopPropagation();
      if (Q.open) setOpen(false);
      else if (qInput.value) { qInput.value = ''; setQuery(''); }
      else qInput.blur();
    }
  });
  qBox.addEventListener('mousedown', (e) => {
    e.preventDefault(); // keep focus in the field so the list does not close before the click lands
    const item = e.target.closest('.lu-gs-item');
    if (item) pick(Number(item.dataset.i));
  });
  $('lu-ge-clear').addEventListener('click', () => { qInput.value = ''; setQuery(''); qInput.focus(); });
  $('lu-ge-whole').addEventListener('click', async () => { const keep = G.selected; await openGraph(G.slug); if (G.byId.has(keep)) centreOn(keep); });
  document.addEventListener('keydown', (e) => {
    // "/" jumps to Graph Explorer search while the explorer is on screen.
    // Ctrl/Cmd+K is reserved globally for the Command Palette in lumina.js.
    const slash = e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey;
    if (!slash || !explorerEl.offsetParent) return;
    const t = e.target;
    if (t instanceof Element && (t.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"]'))) return;
    e.preventDefault();
    qInput.focus(); qInput.select();
  });

  $('lu-ge-fit').addEventListener('click', fit);
  $('lu-ge-edit').addEventListener('click', async () => {
    L.setGraphMode('legacy');
    const g = L.state.graphs.find((x) => x.slug === G.slug);
    try {
      if (g && !g.active && typeof inspectGraph === 'function') await inspectGraph(G.slug);
      else if (typeof viewActiveGraph === 'function') await viewActiveGraph();
    } catch (e) { console.warn('[lumina] edit graph', e); }
    window.dispatchEvent(new Event('resize'));
  });
  new ResizeObserver(() => { if (explorerEl.offsetParent) draw(); }).observe(wrap);

  L.views.explorer = {
    show() {
      renderSwitcher();
      const slug = G.slug || store.get('explorerGraph', null);
      const known = L.state.graphs.find((g) => g.slug === slug) || L.state.graphs.find((g) => g.active) || L.state.graphs[0];
      if (known) openGraph(known.slug);
      requestAnimationFrame(() => (G.nodes.length && G.k === 1 && G.tx === 0 ? fit() : draw()));
    },
    open(slug) { G.loadedSlug = G.loadedSlug === slug ? G.loadedSlug : null; openGraph(slug); },
    /** Open a graph with one node selected (used by an artifact's "In memory" button). */
    async focus(slug, id) { G.loadedSlug = null; return reveal(slug, String(id)); },
    graphsChanged() { if (document.body.dataset.view === 'graphs' && L.state.gmode === 'inspect') { renderSwitcher(); if (!G.slug) this.show(); } },
  };

  // ═══ Workspace ═══════════════════════════════════════════════════════════
  const filesEl = el('section', { id: 'lu-files' }, `
    <div class="lu-files-split">
      <div class="lu-files-list" id="lu-files-list" role="listbox" aria-label="Files"></div>
      <div class="lu-files-preview">
        <div class="lu-fp-head"><span id="lu-fp-name">/workspace</span><button class="lu-btn lu-fp-ask" id="lu-fp-ask" type="button" hidden>Ask Persona about file</button></div>
        <div class="lu-fp-body" id="lu-fp-body"><p class="lu-fp-empty">Pick a file to preview it.</p></div>
      </div>
    </div>`);
  L.main.append(filesEl);
  const W = { path: '', entries: [], file: null, token: 0 };
  const TEXT_EXT = /\.(md|markdown|txt|json|jsonl|js|mjs|cjs|ts|tsx|jsx|py|sh|bash|zsh|yml|yaml|toml|ini|cfg|conf|env|css|scss|html|htm|xml|svg|csv|tsv|log|sql|go|rs|java|c|h|cpp|hpp|cs|rb|php|lua|glsl|dockerfile|gitignore|lock)$/i;
  const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp|ico|avif)$/i;
  const fmtSize = (b) => (b < 1024 ? `${b} B` : b < 1048576 ? `${(b / 1024).toFixed(b < 10240 ? 1 : 0)} KB` : `${(b / 1048576).toFixed(1)} MB`);
  const joinPath = (dir, name) => (dir ? `${dir.replace(/\/+$/, '')}/${name}` : name);
  const fileUrl = (rel) => `${API}/files/${rel.split('/').map(encodeURIComponent).join('/')}`;

  async function loadDir(path, { selectFirst = false } = {}) {
    const token = ++W.token;
    W.path = path;
    const list = $('lu-files-list');
    list.innerHTML = '<div class="lu-files-note">Loading…</div>';
    try {
      const res = await api(`/api/workspace?path=${encodeURIComponent(path)}`);
      if (!res.ok) throw new Error((await res.text()) || `Server returned ${res.status}`);
      const data = await res.json();
      if (token !== W.token) return;
      if (data.error) throw new Error(data.error);
      W.entries = (data.entries || []).slice().sort((a, b) => (b.isDir ? 1 : 0) - (a.isDir ? 1 : 0) || a.name.localeCompare(b.name));
      renderList();
      if (selectFirst && !W.file) { const first = W.entries.find((e) => !e.isDir && (TEXT_EXT.test(e.name) || IMAGE_EXT.test(e.name))); if (first) openFile(first); }
    } catch (e) {
      if (token !== W.token) return;
      list.innerHTML = `<div class="lu-files-note">Could not list this folder: ${esc(e.message)}</div>`;
    }
  }
  function renderList() {
    const list = $('lu-files-list');
    list.innerHTML = '';
    const row = (strong, sub, onClick, active = false) => {
      const b = el('button', { class: 'lu-btn lu-file-row' + (active ? ' active' : ''), type: 'button', role: 'option', 'aria-selected': active ? 'true' : 'false' }, `<strong>${esc(strong)}</strong><span>${esc(sub)}</span>`);
      b.addEventListener('click', onClick);
      list.append(b);
    };
    if (W.path) row('..', `/workspace/${W.path.split('/').slice(0, -1).join('/')}`.replace(/\/$/, '') || '/workspace', () => loadDir(W.path.split('/').slice(0, -1).join('/')));
    for (const entry of W.entries) {
      const rel = joinPath(W.path, entry.name);
      if (entry.isDir) row(entry.name + '/', `/workspace/${rel} · folder`, () => loadDir(rel));
      else row(entry.name, `/workspace/${rel} · ${fmtSize(Number(entry.size) || 0)}`, () => openFile(entry), W.file === rel);
    }
    if (!W.entries.length) list.append(el('div', { class: 'lu-files-note' }, 'This folder is empty.'));
  }
  async function openFile(entry) {
    const rel = joinPath(W.path, entry.name);
    W.file = rel;
    renderList();
    $('lu-fp-name').textContent = `/workspace/${rel}`;
    $('lu-fp-ask').hidden = false;
    const body = $('lu-fp-body');
    const token = ++W.token;
    if (IMAGE_EXT.test(entry.name)) { body.innerHTML = `<div class="lu-fp-image"><img alt="${esc(entry.name)}" src="${fileUrl(rel)}?_t=${Date.now()}"></div>`; return; }
    if (!TEXT_EXT.test(entry.name) && !/^[^.]+$/.test(entry.name) && !/^\.[a-z-]+$/i.test(entry.name)) {
      body.innerHTML = `<p class="lu-fp-empty">No preview for this kind of file (${esc(fmtSize(Number(entry.size) || 0))}). <a href="${fileUrl(rel)}" target="_blank" rel="noopener">Open it</a> or use the File manager tab.</p>`;
      return;
    }
    body.innerHTML = '<p class="lu-fp-empty">Loading…</p>';
    try {
      const res = await fetch(fileUrl(rel), { headers: typeof authHeaders === 'function' ? authHeaders() : {} });
      if (!res.ok) throw new Error(`Server returned ${res.status}`);
      const text = await res.text();
      if (token !== W.token) return;
      const max = 200000;
      const pre = el('pre', { class: 'lu-fp-code' });
      pre.textContent = text.length > max ? text.slice(0, max) : text;
      body.innerHTML = '';
      body.append(pre);
      if (text.length > max) body.append(el('p', { class: 'lu-fp-empty' }, `Showing the first ${fmtSize(max)} of ${fmtSize(text.length)}.`));
    } catch (e) {
      if (token !== W.token) return;
      body.innerHTML = `<p class="lu-fp-empty">Could not read this file: ${esc(e.message)}</p>`;
    }
  }
  $('lu-fp-ask').addEventListener('click', () => { if (W.file) L.ask(`Look at /workspace/${W.file} and `); });
  L.views.files = { show() { loadDir(W.path, { selectFirst: true }); } };

  // ═══ Activity ════════════════════════════════════════════════════════════
  const activityEl = el('section', { id: 'lu-activity' }, '<div class="lu-act-list" id="lu-act-list" role="log" aria-label="Activity"></div>');
  L.main.append(activityEl);
  const A = { stored: [], live: [], loaded: false };
  const COLORS = { chat: '#6ee7ff', tool: '#fb923c', memory: '#34d399', recall: '#a855f7', error: '#f87171', task: '#fbbf24' };
  const hhmm = (d) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  const dayLabel = (d) => { const today = new Date(); const y = new Date(Date.now() - 86400000); return d.toDateString() === today.toDateString() ? 'Today' : d.toDateString() === y.toDateString() ? 'Yesterday' : d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }); };

  function parseStored(entry) {
    const text = String(entry || '');
    const m = text.match(/^\[([^\]]+)\]\s*([\s\S]*)$/);
    const at = m ? new Date(m[1]) : null;
    const body = m ? m[2] : text;
    const chat = body.match(/^#(\S+)\s*\|\s*([^:]+):\s*"([\s\S]*?)"\s*→\s*[^:]+:\s*"?([\s\S]*?)"?$/);
    if (chat) return { at, kind: 'chat', title: `${chat[2].trim()} asked`, detail: `${clip(chat[3], 110)} → ${clip(chat[4].replace(/[*`_#>]/g, ''), 150)}`, tag: chat[1] };
    const parts = body.split(/\s*[|—]\s*/);
    return { at, kind: /error|fail/i.test(body) ? 'error' : 'task', title: clip(parts[0], 70), detail: clip(parts.slice(1).join(' — '), 200), tag: '' };
  }
  function pushLive(item) {
    A.live.unshift({ at: new Date(), ...item });
    if (A.live.length > 120) A.live.length = 120;
    if (document.body.dataset.view === 'activity' && L.state.amode === 'feed') renderActivity();
  }
  function renderActivity() {
    const list = $('lu-act-list');
    const rows = [...A.live, ...A.stored].filter((r) => r.at && !Number.isNaN(r.at.getTime())).sort((a, b) => b.at - a.at).slice(0, 250);
    if (!rows.length) { list.innerHTML = `<div class="lu-act-empty">${A.loaded ? 'Nothing has happened yet. Tool calls, memory changes and conversations show up here.' : 'Loading activity…'}</div>`; return; }
    let day = '';
    const html = [];
    for (const r of rows) {
      const d = dayLabel(r.at);
      if (d !== day) { day = d; html.push(`<div class="lu-act-day">${esc(d)}</div>`); }
      html.push(`<div class="lu-act-row"><span class="lu-act-dot" style="background:${COLORS[r.kind] || '#8b8fa3'}"></span><span class="lu-act-time">${hhmm(r.at)}</span><span class="lu-act-main"><strong>${esc(r.title)}</strong>${r.detail ? ` — ${esc(r.detail)}` : ''}</span>${r.tag ? `<span class="lu-act-tag">${esc(r.tag)}</span>` : ''}</div>`);
    }
    list.innerHTML = html.join('');
  }
  async function loadActivity() {
    try {
      const res = await api('/api/activity-log?lines=200');
      const data = await res.json();
      A.stored = (Array.isArray(data.entries) ? data.entries : []).map(parseStored);
    } catch { /* keep what we have */ }
    A.loaded = true;
    renderActivity();
  }
  // Live rows from the same frames the chat uses: tool calls and memory changes as they happen.
  L.onFrame((msg) => {
    const type = msg?.type || '';
    if (type === 'chat:status' && msg.status === 'tool_exec_done' && msg.tool) {
      const sec = msg.durationMs >= 1000 ? `${(msg.durationMs / 1000).toFixed(1)} s` : `${msg.durationMs || 0} ms`;
      pushLive({ kind: 'tool', title: `${msg.tool} finished`, detail: [clip(msg.detail, 120), sec].filter(Boolean).join(' · '), tag: msg.tool });
    } else if (type === 'graph:event') {
      const op = String(msg.op || '');
      const name = msg.label || msg.name || msg.nodeId || msg.id || '';
      if (/^(node|edge|aspect|attribute|hyperedge):(create|update|delete)/.test(op)) pushLive({ kind: 'memory', title: `Memory ${op.replace(':', ' ').replace(/e$/, 'ed').replace('created', 'created').replace('deleteed', 'deleted')}`, detail: clip(name, 120), tag: 'memory' });
      else if (op === 'recall:start') pushLive({ kind: 'recall', title: 'Memory recalled', detail: clip(msg.query || msg.detail || '', 120), tag: 'recall' });
    } else if (type === 'chat:error') {
      pushLive({ kind: 'error', title: 'Turn failed', detail: clip(msg.error, 160), tag: 'chat' });
    }
  });
  L.views.activity = { show() { renderActivity(); loadActivity(); } };
})();
