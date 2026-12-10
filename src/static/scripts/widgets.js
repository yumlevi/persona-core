/* ═══════════════════════════════════════════════════════════
   PERSONA CHAT WIDGETS
   Small, data-driven blocks that render inline in a reply.
   The agent writes a JSON spec in a ```widget fence; this file checks the
   spec and draws it. Nothing in a spec reaches the page as markup: every
   string is escaped, every colour and number is checked first.
   No iframes, no versions: widgets answer in place. Bigger things are artifacts.

   Types: stats · line · bar · donut · timeline · table · entities · confirm

   The same file is used by the web panel and by Persona Desktop
   (acorn-cli/desktop/src/renderer/widgets.js is a copy; keep them in step).
   ═══════════════════════════════════════════════════════════ */
(() => {
  'use strict';

  const PALETTE = ['#6ee7ff', '#c084fc', '#ffb86b', '#34d399', '#f472b6', '#fde047'];
  const LIMITS = { points: 500, series: 8, items: 24, stats: 8, rows: 200, columns: 12, segments: 200, ticks: 24, text: 400, cell: 200, spec: 200000 };
  const TONES = new Set(['ok', 'warn', 'bad', 'cool', 'warm']);
  const esc = s => String(s ?? '').replace(/[&<>"']/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
  const fmt = (v, unit = '') => (v == null || Number.isNaN(v) ? '–' : `${+(+v).toFixed(1)}${unit}`);
  let uid = 0;

  // ── Checking a spec before it is drawn ──────────────────────
  class SpecError extends Error {}
  const fail = msg => { throw new SpecError(msg); };
  const str = (v, max = LIMITS.text) => (v == null ? '' : String(v).slice(0, max));
  const num = (v, what) => { const n = typeof v === 'number' ? v : Number(v); if (v === '' || v == null || !Number.isFinite(n)) fail(`${what} must be a number`); return n; };
  const color = (v, fallback) => (typeof v === 'string' && /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(v.trim()) ? v.trim() : fallback);
  const list = (v, what, max) => { if (!Array.isArray(v) || !v.length) fail(`${what} must be a non-empty list`); if (v.length > max) fail(`${what} has more than ${max} entries`); return v; };
  const time = (v, what) => { const t = Date.parse(v); if (!Number.isFinite(t)) fail(`${what} must be a date and time`); return t; };

  function hashId(text) {
    let h = 5381;
    for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) >>> 0;
    return 'w' + h.toString(36);
  }

  const CHECK = {
    stats(s) {
      return { items: list(s.items, 'items', LIMITS.stats).map(it => ({
        label: str(it?.label, 80), value: str(it?.value, 40), unit: str(it?.unit, 16), sub: str(it?.sub, 120),
        tone: TONES.has(it?.tone) ? it.tone : '', color: color(it?.color, PALETTE[0]),
        spark: Array.isArray(it?.spark) && it.spark.length > 1 ? it.spark.slice(0, LIMITS.points).map(v => num(v, 'spark value')) : null,
      })) };
    },
    line(s) {
      const labels = list(s.labels, 'labels', LIMITS.points).map(l => str(l, 40));
      if (labels.length < 2) fail('a line chart needs at least two points');
      const series = list(s.series, 'series', LIMITS.series).map((se, i) => {
        const data = list(se?.data, 'series data', LIMITS.points).map(v => num(v, 'series value'));
        if (data.length !== labels.length) fail('each series needs one value per label');
        return { name: str(se?.name, 60), data, color: color(se?.color, PALETTE[i % PALETTE.length]) };
      });
      return { labels, series, unit: str(s.unit, 12) };
    },
    bar(s) {
      const items = list(s.items, 'items', LIMITS.items).map(it => ({ label: str(it?.label, 80), value: num(it?.value, 'bar value'), color: color(it?.color, PALETTE[0]) }));
      if (items.some(it => it.value < 0)) fail('bar values cannot be negative');
      return { items, total: str(s.total, 120) };
    },
    donut(s) {
      const items = list(s.items, 'items', LIMITS.items).map((it, i) => ({ label: str(it?.label, 80), value: num(it?.value, 'donut value'), color: color(it?.color, PALETTE[i % PALETTE.length]) }));
      if (items.some(it => it.value < 0) || !items.some(it => it.value > 0)) fail('donut values must be positive');
      return { items, centerLabel: str(s.centerLabel, 24) };
    },
    timeline(s) {
      const start = time(s.start, 'start'), end = time(s.end, 'end');
      if (end <= start) fail('end must be after start');
      const colors = {};
      if (s.colors && typeof s.colors === 'object') for (const [k, v] of Object.entries(s.colors).slice(0, LIMITS.items)) { const c = color(v, ''); if (c) colors[str(k, 40)] = c; }
      let tz = '';
      if (typeof s.tz === 'string' && s.tz) { try { new Intl.DateTimeFormat([], { timeZone: s.tz }); tz = s.tz; } catch (_) { tz = ''; } }
      return {
        start, end, tz, colors,
        segments: list(s.segments, 'segments', LIMITS.segments).map(g => ({ state: str(g?.state, 40), from: time(g?.from, 'segment start'), to: g?.to ? time(g.to, 'segment end') : end })),
        ticks: (Array.isArray(s.ticks) ? s.ticks.slice(0, LIMITS.ticks) : []).map(t => ({ at: time(t?.at, 'tick time'), label: str(t?.label, 24) })),
      };
    },
    table(s) {
      const columns = list(s.columns, 'columns', LIMITS.columns).map(c => str(c, 60));
      const rows = list(s.rows, 'rows', LIMITS.rows).map(r => {
        if (!Array.isArray(r)) fail('each row must be a list');
        return columns.map((_, i) => str(r[i], LIMITS.cell));
      });
      return { columns, rows };
    },
    entities(s) {
      return { note: str(s.note, 200), items: list(s.items, 'items', LIMITS.items).map(it => ({
        name: str(it?.name, 80), entity: str(it?.entity, 120), state: it?.state === 'on' ? 'on' : 'off', kind: it?.kind === 'fan' ? 'fan' : 'light', sub: str(it?.sub, 80),
      })) };
    },
    confirm(s) {
      if (!str(s.text).trim()) fail('text is required');
      return { text: str(s.text), items: (Array.isArray(s.items) ? s.items.slice(0, LIMITS.items) : []).map(i => str(i, 200)), ok: str(s.ok, 24), cancel: str(s.cancel, 24) };
    },
  };

  /** A checked copy of a spec, or a SpecError saying what is wrong with it. */
  function normalize(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('a widget spec must be an object');
    const type = String(raw.type || '');
    if (!Object.prototype.hasOwnProperty.call(CHECK, type)) fail(`unknown widget type "${type.slice(0, 30)}"`);
    const given = typeof raw.id === 'string' && /^[A-Za-z0-9_-]{1,48}$/.test(raw.id) ? raw.id : '';
    return { type, id: given || hashId(JSON.stringify(raw)), title: str(raw.title, 140), source: str(raw.source, 140), ...CHECK[type](raw) };
  }

  // ── Frame shared by every widget ────────────────────────────
  function frame(spec, body, rawText, extraCls = '') {
    const src = spec.source ? `<span class="w-src" title="Data source">${esc(spec.source)}</span>` : '';
    return `
      <figure class="w ${extraCls}" data-wid="${esc(spec.id)}" data-wtype="${esc(spec.type)}">
        <figcaption class="w-head"><span class="w-title">${esc(spec.title)}</span>${src}
          <button class="w-data-btn" type="button" title="Show the spec behind this widget" data-w-spec>{ }</button></figcaption>
        <div class="w-body">${body}</div>
        <pre class="w-spec" hidden>${esc(rawText)}</pre>
      </figure>`;
  }

  function errorCard(message, rawText) {
    return `
      <figure class="w w-err" data-wtype="error">
        <figcaption class="w-head"><span class="w-title">This widget could not be drawn: ${esc(message)}</span>
          <button class="w-data-btn" type="button" title="Show what Persona wrote" data-w-spec>{ }</button></figcaption>
        <pre class="w-spec" hidden>${esc(String(rawText ?? '').slice(0, 20000))}</pre>
      </figure>`;
  }

  // ── stats: a row of headline numbers, optional sparkline ────
  function stats(spec, raw) {
    const items = spec.items.map(it => `<div class="w-stat"${it.tone ? ` data-tone="${it.tone}"` : ''}>
        <span class="w-stat-label">${esc(it.label)}</span>
        <span class="w-stat-value">${esc(it.value)}${it.unit ? `<small>${esc(it.unit)}</small>` : ''}</span>
        ${it.sub ? `<span class="w-stat-sub">${esc(it.sub)}</span>` : ''}
        ${it.spark ? sparkline(it.spark, it.color) : ''}
      </div>`).join('');
    return frame(spec, `<div class="w-stats" style="--n:${Math.min(spec.items.length, 4)}">${items}</div>`, raw, 'w-flat');
  }

  function sparkline(data, c) {
    const w = 120, h = 26;
    const min = Math.min(...data), max = Math.max(...data), r = max - min || 1;
    const pts = data.map((v, i) => `${((i / (data.length - 1)) * w).toFixed(1)},${(h - 2 - ((v - min) / r) * (h - 4)).toFixed(1)}`).join(' ');
    return `<svg class="w-spark" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none"><polyline points="${pts}" fill="none" stroke="${c}" stroke-width="1.6" vector-effect="non-scaling-stroke" stroke-linejoin="round"/></svg>`;
  }

  // ── line: multi-series over a shared x axis, hover + legend ─
  function line(spec, raw) {
    const gid = ++uid;
    const W = 640, H = 210, P = { l: 34, r: 12, t: 12, b: 26 };
    const all = spec.series.flatMap(s => s.data);
    let min = Math.min(...all), max = Math.max(...all);
    const pad = (max - min) * 0.15 || 1;
    const rawStep = (max - min + 2 * pad) / 4;
    const step = [0.25, 0.5, 1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 5000, 10000, 100000, 1000000].find(st => st >= rawStep) || rawStep;
    min = Math.floor((min - pad) / step) * step; max = Math.ceil((max + pad) / step) * step;
    const n = spec.labels.length;
    const x = i => P.l + (i / (n - 1)) * (W - P.l - P.r);
    const y = v => P.t + (1 - (v - min) / (max - min)) * (H - P.t - P.b);
    const ticks = Math.min(12, Math.round((max - min) / step));
    const grid = Array.from({ length: ticks + 1 }, (_, i) => {
      const v = min + step * i;
      return `<line x1="${P.l}" x2="${W - P.r}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}" class="w-grid"/><text x="${P.l - 6}" y="${(y(v) + 3).toFixed(1)}" class="w-axis" text-anchor="end">${+v.toFixed(2)}</text>`;
    }).join('');
    const every = Math.ceil(n / 6);
    const xl = spec.labels.map((l, i) => (i % every === 0 || i === n - 1) ? `<text x="${x(i).toFixed(1)}" y="${H - 8}" class="w-axis" text-anchor="middle">${esc(l)}</text>` : '').join('');
    const paths = spec.series.map((s, si) => {
      const d = s.data.map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join('');
      const area = `${d}L${x(n - 1).toFixed(1)},${H - P.b}L${x(0).toFixed(1)},${H - P.b}Z`;
      return `<g class="w-series" data-si="${si}">
        <path d="${area}" fill="url(#wg-${gid}-${si})" opacity=".55"/>
        <path d="${d}" fill="none" stroke="${s.color}" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"/>
        <circle class="w-dot" r="3.4" fill="${s.color}" cx="-10" cy="-10"/>
      </g>`;
    }).join('');
    const defs = spec.series.map((s, si) => `<linearGradient id="wg-${gid}-${si}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${s.color}" stop-opacity=".28"/><stop offset="1" stop-color="${s.color}" stop-opacity="0"/></linearGradient>`).join('');
    const legend = spec.series.map((s, si) => `<button class="w-leg" data-si="${si}" type="button"><i style="background:${s.color}"></i>${esc(s.name)}<b>${esc(fmt(s.data[s.data.length - 1], spec.unit))}</b></button>`).join('');
    const cfg = { labels: spec.labels, series: spec.series.map(s => ({ name: s.name, data: s.data, color: s.color })), unit: spec.unit, geo: { W, H, P, min, max, n } };
    const body = `
      <div class="w-legend">${legend}</div>
      <div class="w-chart" data-line="${esc(JSON.stringify(cfg))}">
        <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" class="w-svg">
          <defs>${defs}</defs>${grid}${xl}${paths}
          <line class="w-cross" x1="-10" x2="-10" y1="${P.t}" y2="${H - P.b}"/>
          <rect class="w-hit" x="${P.l}" y="0" width="${W - P.l - P.r}" height="${H}" fill="transparent"/>
        </svg>
        <div class="w-tip" hidden></div>
      </div>`;
    return frame(spec, body, raw);
  }

  // ── bar: horizontal bars, value labels ──────────────────────
  function bar(spec, raw) {
    const max = Math.max(...spec.items.map(i => i.value)) || 1;
    const rows = spec.items.map((it, i) => `
      <div class="w-bar-row" style="--i:${i}">
        <span class="w-bar-label">${esc(it.label)}</span>
        <span class="w-bar-track"><span class="w-bar-fill" style="--p:${((it.value / max) * 100).toFixed(2)}%;--c:${it.color}"></span></span>
        <span class="w-bar-val">${esc(+it.value.toFixed(2))}</span>
      </div>`).join('');
    const foot = spec.total ? `<div class="w-foot">${esc(spec.total)}</div>` : '';
    return frame(spec, `<div class="w-bars">${rows}</div>${foot}`, raw);
  }

  // ── donut: parts of a whole ─────────────────────────────────
  function donut(spec, raw) {
    const total = spec.items.reduce((a, b) => a + b.value, 0);
    const R = 42, C = 2 * Math.PI * R;
    let off = 0;
    const arcs = spec.items.map((it, i) => {
      const len = (it.value / total) * C;
      const s = `<circle r="${R}" cx="56" cy="56" fill="none" stroke="${it.color}" stroke-width="13" stroke-dasharray="${Math.max(len - 2, 0).toFixed(2)} ${(C - len + 2).toFixed(2)}" stroke-dashoffset="${(-off).toFixed(2)}" transform="rotate(-90 56 56)" class="w-arc" style="--i:${i}"/>`;
      off += len;
      return s;
    }).join('');
    const legend = spec.items.map(it => `
      <div class="w-don-row"><i style="background:${it.color}"></i><span>${esc(it.label)}</span><b>${esc(+it.value.toFixed(2))}</b><em>${Math.round((it.value / total) * 100)}%</em></div>`).join('');
    return frame(spec, `
      <div class="w-donut">
        <svg viewBox="0 0 112 112" class="w-don-svg"><circle r="${R}" cx="56" cy="56" fill="none" stroke="rgba(255,255,255,.05)" stroke-width="13"/>${arcs}
          <text x="56" y="54" text-anchor="middle" class="w-don-num">${esc(+total.toFixed(2))}</text>
          <text x="56" y="69" text-anchor="middle" class="w-don-cap">${esc(spec.centerLabel || 'total')}</text></svg>
        <div class="w-don-legend">${legend}</div>
      </div>`, raw);
  }

  // ── timeline: state over a time window ──────────────────────
  function timeline(spec, raw) {
    const t0 = spec.start, t1 = spec.end, span = t1 - t0;
    const clock = d => new Date(d).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', timeZone: spec.tz || undefined });
    const pct = v => Math.min(100, Math.max(0, v)).toFixed(3);
    const segs = spec.segments.map((s, i) => {
      const a = Math.max(s.from, t0), b = Math.min(s.to, t1);
      if (b <= a) return '';
      const c = spec.colors[s.state] || PALETTE[i % PALETTE.length];
      return `<span class="w-seg" style="left:${pct(((a - t0) / span) * 100)}%;width:${pct(((b - a) / span) * 100)}%;--c:${c}" title="${esc(s.state)} · ${esc(clock(a))}–${esc(clock(b))}"><em>${esc(s.state)}</em></span>`;
    }).join('');
    const ticks = spec.ticks.map(tk => `<span style="left:${pct(((tk.at - t0) / span) * 100)}%">${esc(tk.label)}</span>`).join('');
    const keys = Object.entries(spec.colors).map(([k, c]) => `<span><i style="background:${c}"></i>${esc(k)}</span>`).join('');
    return frame(spec, `<div class="w-tl"><div class="w-tl-track">${segs}</div><div class="w-tl-ticks">${ticks}</div></div><div class="w-tl-keys">${keys}</div>`, raw);
  }

  // ── table: compact, sortable ────────────────────────────────
  function table(spec, raw) {
    const head = spec.columns.map((c, i) => `<th data-col="${i}">${esc(c)}<i></i></th>`).join('');
    const rows = spec.rows.map(r => `<tr>${r.map((v, i) => `<td${i === 0 ? ' class="w-td-key"' : ''}>${esc(v)}</td>`).join('')}</tr>`).join('');
    return frame(spec, `<div class="w-table-wrap"><table class="w-table"><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table></div>`, raw);
  }

  // ── entities: device rows with switches ─────────────────────
  function entities(spec, raw) {
    const rows = spec.items.map((it, i) => `
      <div class="w-ent" data-on="${it.state === 'on'}">
        <span class="w-ent-ic">${it.kind === 'fan' ? '✣' : '◐'}</span>
        <span class="w-ent-meta"><b>${esc(it.name)}</b><code>${esc(it.entity)}</code></span>
        <span class="w-ent-sub">${esc(it.sub)}</span>
        <button class="w-switch" type="button" role="switch" aria-checked="${it.state === 'on'}" aria-label="${esc(it.name)}" data-ent="${i}" data-entity="${esc(it.entity)}" data-name="${esc(it.name)}"><i></i></button>
      </div>`).join('');
    const note = spec.note ? `<div class="w-foot">${esc(spec.note)}</div>` : '';
    return frame(spec, `<div class="w-ents">${rows}</div>${note}<div class="w-foot w-ent-status" hidden></div>`, raw);
  }

  // ── confirm: the agent asks before acting ───────────────────
  function confirm(spec, raw) {
    const items = spec.items.map(i => `<li><code>${esc(i)}</code></li>`).join('');
    return frame(spec, `
      <div class="w-confirm" data-text="${esc(spec.text)}" data-items="${esc(JSON.stringify(spec.items))}">
        <p>${esc(spec.text)}</p>
        ${items ? `<ul>${items}</ul>` : ''}
        <div class="w-confirm-actions">
          <button class="w-btn ghost" type="button" data-confirm="no">${esc(spec.cancel || 'Cancel')}</button>
          <button class="w-btn" type="button" data-confirm="yes">${esc(spec.ok || 'Do it')}</button>
        </div>
        <div class="w-confirm-result" hidden></div>
      </div>`, raw, 'w-ask');
  }

  const RENDER = { stats, line, bar, donut, timeline, table, entities, confirm };

  /** Draw one widget from the text of a ```widget fence (or an already parsed spec). Never throws. */
  function render(input) {
    let rawText = typeof input === 'string' ? input : '';
    try {
      if (typeof input === 'string' && input.length > LIMITS.spec) fail('the spec is too large');
      const raw = typeof input === 'string' ? JSON.parse(input) : input;
      if (!rawText) rawText = JSON.stringify(raw, null, 2);
      const spec = normalize(raw);
      return RENDER[spec.type](spec, rawText);
    } catch (e) {
      if (!rawText) { try { rawText = JSON.stringify(input, null, 2); } catch (_) { rawText = ''; } }
      return errorCard(e instanceof SpecError ? e.message : e instanceof SyntaxError ? 'the spec is not valid JSON' : 'the spec could not be read', rawText);
    }
  }

  // ── Plain-text form, for places that cannot draw (other chat apps, logs) ──
  function toText(input) {
    let spec;
    try { spec = normalize(typeof input === 'string' ? JSON.parse(input) : input); } catch (_) { return '[chart could not be shown]'; }
    const head = spec.title ? `${spec.title}\n` : '';
    const row = cells => `| ${cells.map(c => String(c).replace(/\|/g, '/')).join(' | ')} |`;
    switch (spec.type) {
      case 'stats': return head + spec.items.map(i => `- ${i.label}: ${i.value}${i.unit}${i.sub ? ` (${i.sub})` : ''}`).join('\n');
      case 'line': return head + spec.series.map(s => `- ${s.name}: now ${fmt(s.data[s.data.length - 1], spec.unit)}, low ${fmt(Math.min(...s.data), spec.unit)}, high ${fmt(Math.max(...s.data), spec.unit)}`).join('\n');
      case 'bar': return head + spec.items.map(i => `- ${i.label}: ${+i.value.toFixed(2)}`).join('\n') + (spec.total ? `\n${spec.total}` : '');
      case 'donut': { const t = spec.items.reduce((a, b) => a + b.value, 0); return head + spec.items.map(i => `- ${i.label}: ${+i.value.toFixed(2)} (${Math.round((i.value / t) * 100)}%)`).join('\n'); }
      case 'timeline': return head + spec.segments.map(s => `- ${s.state}: ${new Date(s.from).toISOString().slice(0, 16).replace('T', ' ')} to ${new Date(s.to).toISOString().slice(11, 16)}`).join('\n');
      case 'table': return head + [row(spec.columns), row(spec.columns.map(() => '---')), ...spec.rows.slice(0, 30).map(row)].join('\n');
      case 'entities': return head + spec.items.map(i => `- ${i.name} (${i.entity}): ${i.state}${i.sub ? `, ${i.sub}` : ''}`).join('\n');
      case 'confirm': return head + spec.text + (spec.items.length ? '\n' + spec.items.map(i => `- ${i}`).join('\n') : '') + '\nReply yes to go ahead.';
      default: return head;
    }
  }

  /** Every ```widget fence in a text replaced by its plain-text form. */
  function fencesToText(text) {
    return String(text || '').replace(/```widget[^\n]*\n([\s\S]*?)```/g, (_, json) => toText(json));
  }

  // ── Actions: a click becomes a message to the agent, never a direct call ──
  const decisions = new Map();           // widget id → 'yes' | 'no'
  const toggles = new Map();             // `${widget id}|${entity}` → 'on' | 'off'
  const store = (() => { try { return window.localStorage; } catch (_) { return null; } })();
  const remember = (k, v) => { try { store && store.setItem('spore.widget.' + k, v); } catch (_) { /* storage is optional */ } };
  const recall = k => { try { return store ? store.getItem('spore.widget.' + k) : null; } catch (_) { return null; } };

  /** The message sent to the agent for an action. parseAction reads it back from history. */
  function actionText(a) {
    if (a.kind === 'confirm') {
      const items = a.items && a.items.length ? ` Go ahead with: ${a.items.join('; ')}` : '';
      return `[widget:confirm#${a.id}] Approved: ${a.text}${items}`;
    }
    return `[widget:entity#${a.id}] Turn ${a.to} ${a.name || a.entity} (${a.entity})`;
  }
  function parseAction(text) {
    const m = /^\[widget:(confirm|entity)#([A-Za-z0-9_-]{1,48})\]\s*([\s\S]*)$/.exec(String(text || '').trim());
    if (!m) return null;
    const out = { kind: m[1], id: m[2], label: m[3].trim() };
    if (out.kind === 'entity') {
      const e = /^Turn (on|off) [\s\S]*\(([^()]+)\)$/.exec(out.label);
      if (e) { out.to = e[1]; out.entity = e[2]; }
    }
    return out;
  }
  /** Record an action seen in the conversation so its widget stays settled after a reload. */
  function noteAction(parsed) {
    if (!parsed) return;
    if (parsed.kind === 'confirm') decisions.set(parsed.id, 'yes');
    else if (parsed.entity && parsed.to) toggles.set(`${parsed.id}|${parsed.entity}`, parsed.to);
  }

  function lockConfirm(fig, decision, waiting) {
    const box = fig.querySelector('.w-confirm');
    if (!box) return;
    const res = box.querySelector('.w-confirm-result');
    box.querySelector('.w-confirm-actions').hidden = true;
    res.hidden = false;
    res.dataset.ok = String(decision === 'yes');
    res.textContent = decision === 'yes' ? (waiting ? 'Approved. Waiting for Persona…' : 'Approved.') : 'Cancelled. Nothing changed.';
    fig.dataset.decided = decision;
  }

  /** Called when a turn ends: anything still marked as waiting is settled. */
  function settle(root = document) {
    root.querySelectorAll('.w-confirm-result[data-ok="true"]').forEach(res => { if (/Waiting/.test(res.textContent)) res.textContent = 'Approved.'; });
    root.querySelectorAll('.w-ent[data-pending]').forEach(row => { delete row.dataset.pending; });
    root.querySelectorAll('.w-ent-status:not([hidden])').forEach(s => { s.hidden = true; });
  }

  // ── Interactivity ───────────────────────────────────────────
  function hydrate(root = document) {
    root.querySelectorAll('.w-chart[data-line]:not([data-ready])').forEach(el => {
      el.dataset.ready = '1';
      let cfg;
      try { cfg = JSON.parse(el.dataset.line); } catch (_) { return; }
      const { W, H, P, min, max, n } = cfg.geo;
      const svg = el.querySelector('svg');
      const tip = el.querySelector('.w-tip');
      const cross = el.querySelector('.w-cross');
      const dots = el.querySelectorAll('.w-dot');
      const hidden = new Set();
      const fig = el.closest('.w');
      const move = ev => {
        const r = svg.getBoundingClientRect();
        if (!r.width) return;
        const sx = ((ev.clientX - r.left) / r.width) * W;
        const i = Math.max(0, Math.min(n - 1, Math.round(((sx - P.l) / (W - P.l - P.r)) * (n - 1))));
        const px = P.l + (i / (n - 1)) * (W - P.l - P.r);
        cross.setAttribute('x1', px); cross.setAttribute('x2', px);
        cfg.series.forEach((s, si) => {
          dots[si].setAttribute('cx', px);
          dots[si].setAttribute('cy', P.t + (1 - (s.data[i] - min) / (max - min)) * (H - P.t - P.b));
        });
        tip.hidden = false;
        tip.textContent = '';
        const head = document.createElement('b');
        head.textContent = cfg.labels[i];
        tip.appendChild(head);
        cfg.series.forEach((s, si) => {
          if (hidden.has(si)) return;
          const rowEl = document.createElement('span');
          const sw = document.createElement('i');
          sw.style.background = s.color;
          const val = document.createElement('em');
          val.textContent = fmt(s.data[i], cfg.unit);
          rowEl.append(sw, document.createTextNode(s.name), val);
          tip.appendChild(rowEl);
        });
        const left = (px / W) * r.width;
        tip.style.left = Math.min(Math.max(left, 70), Math.max(70, r.width - 70)) + 'px';
        el.classList.add('hover');
      };
      const leave = () => { tip.hidden = true; el.classList.remove('hover'); cross.setAttribute('x1', -10); cross.setAttribute('x2', -10); dots.forEach(d => d.setAttribute('cx', -10)); };
      svg.addEventListener('pointermove', move);
      svg.addEventListener('pointerleave', leave);
      fig.querySelectorAll('.w-leg').forEach(b => b.addEventListener('click', () => {
        const si = Number(b.dataset.si);
        hidden.has(si) ? hidden.delete(si) : hidden.add(si);
        b.classList.toggle('off', hidden.has(si));
        el.querySelector(`.w-series[data-si="${si}"]`).classList.toggle('off', hidden.has(si));
      }));
    });
    // Widgets that were already answered stay answered.
    root.querySelectorAll('.w[data-wtype="confirm"]:not([data-decided])').forEach(fig => {
      const d = decisions.get(fig.dataset.wid) || recall(fig.dataset.wid);
      if (d === 'yes' || d === 'no') lockConfirm(fig, d, false);
    });
    root.querySelectorAll('.w[data-wtype="entities"] .w-switch').forEach(sw => {
      const to = toggles.get(`${sw.closest('.w').dataset.wid}|${sw.dataset.entity}`);
      if (!to) return;
      sw.closest('.w-ent').dataset.on = String(to === 'on');
      sw.setAttribute('aria-checked', String(to === 'on'));
    });
  }

  function onClick(e) {
    const target = e.target instanceof Element ? e.target : null;
    if (!target) return;
    const specBtn = target.closest('[data-w-spec]');
    if (specBtn) {
      const pre = specBtn.closest('.w').querySelector('.w-spec');
      pre.hidden = !pre.hidden;
      specBtn.classList.toggle('on', !pre.hidden);
      return;
    }
    const sw = target.closest('.w-switch');
    if (sw) {
      const row = sw.closest('.w-ent');
      const fig = sw.closest('.w');
      if (row.dataset.pending) return;
      if (typeof api.onAction !== 'function') return;
      const to = row.dataset.on === 'true' ? 'off' : 'on';
      const action = { kind: 'entity', id: fig.dataset.wid, entity: sw.dataset.entity, name: sw.dataset.name, to };
      if (api.onAction(action, actionText(action)) === false) return;
      row.dataset.on = String(to === 'on');
      row.dataset.pending = '1';
      sw.setAttribute('aria-checked', String(to === 'on'));
      toggles.set(`${action.id}|${action.entity}`, to);
      const status = fig.querySelector('.w-ent-status');
      if (status) { status.hidden = false; status.textContent = `Asked Persona to turn ${to} ${action.name || action.entity}…`; }
      return;
    }
    const th = target.closest('.w-table th');
    if (th) {
      const tbl = th.closest('table');
      const col = Number(th.dataset.col);
      const dir = th.dataset.dir === 'asc' ? 'desc' : 'asc';
      tbl.querySelectorAll('th').forEach(h => delete h.dataset.dir);
      th.dataset.dir = dir;
      const body = tbl.tBodies[0];
      const rows = [...body.rows];
      const numeric = rows.every(r => !isNaN(parseFloat(r.cells[col].textContent)));
      rows.sort((a, b) => {
        const x = a.cells[col].textContent, y = b.cells[col].textContent;
        const c = numeric ? parseFloat(x) - parseFloat(y) : x.localeCompare(y);
        return dir === 'asc' ? c : -c;
      });
      rows.forEach(r => body.appendChild(r));
      return;
    }
    const cf = target.closest('[data-confirm]');
    if (cf) {
      const fig = cf.closest('.w');
      const box = cf.closest('.w-confirm');
      const decision = cf.dataset.confirm === 'yes' ? 'yes' : 'no';
      if (decision === 'yes') {
        if (typeof api.onAction !== 'function') return;
        let items = [];
        try { items = JSON.parse(box.dataset.items || '[]'); } catch (_) { items = []; }
        const action = { kind: 'confirm', id: fig.dataset.wid, decision: 'yes', text: box.dataset.text || '', items };
        if (api.onAction(action, actionText(action)) === false) return;
      }
      decisions.set(fig.dataset.wid, decision);
      remember(fig.dataset.wid, decision);
      lockConfirm(fig, decision, decision === 'yes');
    }
  }
  if (typeof document !== 'undefined') document.addEventListener('click', onClick);

  const api = {
    render, hydrate, normalize, toText, fencesToText, actionText, parseAction, noteAction, settle,
    types: Object.keys(RENDER), limits: LIMITS,
    /** Set by the host: (action, text) => send `text` to the agent as a chat turn. Return false if it could not be sent. */
    onAction: null,
  };
  if (typeof window !== 'undefined') window.SporeWidgets = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
