#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');

const { GraphRegistry } = require('../../src/graph/multi');
const { PluginManager } = require('../../src/plugins');
const registerSporeDesign = require('../../plugins/spore-design');

const DEFAULT_BASE_URL = 'http://127.0.0.1:18802';
const REPO_ROOT = path.resolve(__dirname, '..', '..');

function logger() {
  return {
    debug() {},
    info() {},
    warn(...args) { if (process.env.SPORE_DESIGN_EVAL_DEBUG) console.warn(...args); },
    error(...args) { if (process.env.SPORE_DESIGN_EVAL_DEBUG) console.error(...args); },
  };
}

function parseArgs(argv) {
  const out = {
    live: process.env.SPORE_DESIGN_EVAL_LIVE === '1',
    baseUrl: process.env.SPORE_DESIGN_EVAL_URL || DEFAULT_BASE_URL,
    cookie: process.env.SPORE_DESIGN_EVAL_COOKIE || '',
    bearer: process.env.SPORE_DESIGN_EVAL_BEARER || '',
    username: process.env.PERSONA_DESIGN_EVAL_USERNAME || process.env.SPORE_DESIGN_EVAL_USERNAME || 'tester',
    password: process.env.PERSONA_DESIGN_EVAL_PASSWORD || process.env.SPORE_DESIGN_EVAL_PASSWORD || '',
    fixture: process.env.SPORE_DESIGN_UI_FIXTURE || '',
    turnTimeoutMs: Number(process.env.SPORE_DESIGN_EVAL_TURN_TIMEOUT_MS || 12 * 60 * 1000),
    threshold: Number(process.env.SPORE_DESIGN_UI_SCORE_THRESHOLD || 0.84),
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--live') out.live = true;
    else if (arg === '--offline') out.live = false;
    else if (arg === '--base') out.baseUrl = argv[++i] || out.baseUrl;
    else if (arg === '--cookie') out.cookie = argv[++i] || '';
    else if (arg === '--bearer') out.bearer = argv[++i] || '';
    else if (arg === '--username') out.username = argv[++i] || '';
    else if (arg === '--password') out.password = argv[++i] || '';
    else if (arg === '--fixture') out.fixture = argv[++i] || '';
    else if (arg === '--turn-timeout-ms') out.turnTimeoutMs = Number(argv[++i] || out.turnTimeoutMs);
    else if (arg === '--threshold') out.threshold = Number(argv[++i] || out.threshold);
    else if (arg === '--help' || arg === '-h') out.help = true;
  }
  return out;
}

function usage() {
  return [
    'Usage:',
    '  node tests/evals/spore-design-ui-recreation.eval.js [--offline]',
    '  node tests/evals/spore-design-ui-recreation.eval.js --live --base http://127.0.0.1:18802',
    '  node tests/evals/spore-design-ui-recreation.eval.js --live --fixture /path/to/saved-page-or-folder',
    '',
    'The eval uploads a saved Spore Core app page, asks Spore Design to recreate the UI,',
    'then scores the artifact for app-shell fidelity: dock, canvas, chat, right panel, event log, settings, source theme, and anti-generic-dashboard regressions.',
  ].join('\n');
}

function makeReq(method, body) {
  const chunks = body == null ? [] : [JSON.stringify(body)];
  const req = Readable.from(chunks);
  req.method = method;
  req.headers = body == null ? {} : { 'content-type': 'application/json' };
  return req;
}

function multipartReq(parts) {
  const boundary = `----spore-design-ui-eval-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const chunks = [];
  for (const part of parts) {
    chunks.push(Buffer.from(`--${boundary}\r\n`));
    if (part.filename) {
      chunks.push(Buffer.from(`Content-Disposition: form-data; name="${part.name || 'files'}"; filename="${part.filename}"\r\n`));
      chunks.push(Buffer.from(`Content-Type: ${part.contentType || 'application/octet-stream'}\r\n\r\n`));
      chunks.push(Buffer.isBuffer(part.data) ? part.data : Buffer.from(String(part.data || '')));
      chunks.push(Buffer.from('\r\n'));
    } else {
      chunks.push(Buffer.from(`Content-Disposition: form-data; name="${part.name}"\r\n\r\n${part.value || ''}\r\n`));
    }
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  const req = Readable.from([Buffer.concat(chunks)]);
  req.method = 'POST';
  req.headers = { 'content-type': `multipart/form-data; boundary=${boundary}` };
  return req;
}

function resCapture() {
  return {
    status: null,
    headers: {},
    body: '',
    headersSent: false,
    writeHead(status, headers = {}) {
      this.status = status;
      this.headers = headers;
      this.headersSent = true;
    },
    write(chunk) {
      if (chunk) this.body += chunk;
    },
    end(chunk) {
      if (chunk) this.body += chunk;
    },
  };
}

function parseNdjson(text) {
  return String(text || '')
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
    .map(line => JSON.parse(line));
}

function routePath(pathname) {
  return `/api/plugins/spore-design${pathname}`;
}

async function invokePluginRoute(manager, method, urlPath, body = null, user = 'eval') {
  const route = manager.resolveWebRoute(method, urlPath);
  if (!route) throw new Error(`No plugin route for ${method} ${urlPath}`);
  const res = resCapture();
  await route.handler(makeReq(method, body), res, {
    urlPath,
    user,
    auth: { role: 'creator', username: user },
  });
  if (res.status < 200 || res.status >= 300) throw new Error(`${method} ${urlPath} failed: HTTP ${res.status} ${res.body}`);
  const contentType = String(res.headers['Content-Type'] || res.headers['content-type'] || '');
  if (contentType.includes('application/json')) return JSON.parse(res.body || '{}');
  if (contentType.includes('application/x-ndjson')) return parseNdjson(res.body);
  return res.body;
}

async function invokeMultipartRoute(manager, method, urlPath, parts, user = 'eval') {
  const route = manager.resolveWebRoute(method, urlPath);
  if (!route) throw new Error(`No plugin route for ${method} ${urlPath}`);
  const res = resCapture();
  await route.handler(multipartReq(parts), res, {
    urlPath,
    user,
    auth: { role: 'creator', username: user },
  });
  if (res.status < 200 || res.status >= 300) throw new Error(`${method} ${urlPath} failed: HTTP ${res.status} ${res.body}`);
  return JSON.parse(res.body || '{}');
}

function artifactVersionKeys(bundle) {
  const keys = new Set();
  for (const artifact of bundle?.artifacts || []) {
    for (const version of artifact.versions || []) keys.add(`${artifact.id}:${version.id}`);
  }
  return keys;
}

function newestArtifactVersion(bundle, beforeKeys = new Set()) {
  const versions = [];
  for (const artifact of bundle?.artifacts || []) {
    for (const version of artifact.versions || []) {
      const key = `${artifact.id}:${version.id}`;
      versions.push({ artifact, version, key, createdAt: version.createdAt || artifact.updatedAt || artifact.createdAt || '' });
    }
  }
  return versions
    .filter(item => !beforeKeys.has(item.key))
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0] ||
    versions.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0] ||
    null;
}

function combinedArtifactCode(item) {
  const version = item?.version || {};
  return `${version.html || ''}\n${version.css || ''}\n${version.js || ''}\n${version.project_json || version.projectJson || ''}`;
}

function embeddedCssFromHtml(html) {
  return Array.from(String(html || '').matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi))
    .map(match => match[1] || '')
    .join('\n');
}

function cssRules(css) {
  const rules = [];
  const withoutComments = String(css || '').replace(/\/\*[\s\S]*?\*\//g, '');
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let match;
  while ((match = re.exec(withoutComments)) !== null) {
    rules.push({ selector: match[1].trim(), body: match[2].trim() });
  }
  return rules;
}

function cssLastPropertyValue(body = '', prop = '') {
  const name = String(prop || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?:^|;)\\s*${name}\\s*:\\s*([^;]+)`, 'gi');
  let value = null;
  let match;
  while ((match = re.exec(String(body || ''))) !== null) {
    value = String(match[1] || '').trim().toLowerCase();
  }
  return value;
}

function selectorMatchesSurfaceToken(selector = '', token = '') {
  const rawToken = String(token || '').trim();
  if (!/^[.#][A-Za-z0-9_-]+$/.test(rawToken)) return false;
  for (const part of String(selector || '').split(',')) {
    let index = -1;
    while ((index = part.indexOf(rawToken, index + 1)) >= 0) {
      const before = part[index - 1] || '';
      const after = part.slice(index + rawToken.length);
      if (before && !/[\s>+~:]/.test(before)) continue;
      if (!after.trim()) return true;
      if (/^[.#:[(]/.test(after) && !/^[\s>+~]/.test(after)) return true;
    }
  }
  return false;
}

function surfaceTokenPresent(code = '', token = '') {
  const source = String(code || '');
  const rawToken = String(token || '').trim();
  if (!/^[.#][A-Za-z0-9_-]+$/.test(rawToken)) return false;
  const name = rawToken.slice(1).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const sourceSelector = rawToken.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (new RegExp(`\\bdata-source-selector\\s*=\\s*["']${sourceSelector}["']`, 'i').test(source)) return true;
  if (rawToken.startsWith('#')) return new RegExp(`\\bid\\s*=\\s*["']${name}["']`, 'i').test(source);
  return new RegExp(`\\bclass\\s*=\\s*["'][^"']*(?:^|\\s)${name}(?:\\s|$)[^"']*["']`, 'i').test(source);
}

function surfaceTokenHiddenByCss(css = '', token = '') {
  const state = { display: null, visibility: null, opacity: null, width: null, height: null };
  for (const rule of cssRules(css)) {
    if (!selectorMatchesSurfaceToken(rule.selector, token)) continue;
    for (const prop of Object.keys(state)) {
      const value = cssLastPropertyValue(rule.body, prop);
      if (value != null) state[prop] = value;
    }
  }
  return (state.display && /^none\b/.test(state.display)) ||
    (state.visibility && /^(hidden|collapse)\b/.test(state.visibility)) ||
    (state.opacity && /^0(?:\.0+)?(?:\s*!important)?$/.test(state.opacity)) ||
    (state.width && /^0(?:px|rem|em|%)?\b/.test(state.width) && state.height && /^0(?:px|rem|em|%)?\b/.test(state.height));
}

function visibleSurfaceIssues(code = '') {
  const html = String(code || '');
  const css = `${html}\n${embeddedCssFromHtml(html)}`;
  const required = [
    ['#desktop-dock', 'desktop dock'],
    ['#canvas', 'graph canvas'],
    ['#chat-panel', 'floating chat'],
    ['#right-panel', 'right panel'],
    ['#event-log', 'event log'],
    ['#settings-pane', 'settings surface'],
    ['#code-viewer', 'code/file viewer'],
  ];
  const missing = [];
  const hidden = [];
  for (const [selector, name] of required) {
    if (!surfaceTokenPresent(html, selector)) missing.push(name);
    else if (surfaceTokenHiddenByCss(css, selector)) hidden.push(name);
  }
  return { missing, hidden };
}

function mimeTypeForFixture(filePath) {
  const lower = String(filePath || '').toLowerCase().replace(/\.download$/, '');
  if (lower.endsWith('.html') || lower.endsWith('.htm')) return 'text/html';
  if (lower.endsWith('.css')) return 'text/css';
  if (lower.endsWith('.js') || lower.endsWith('.mjs')) return 'application/javascript';
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  return 'application/octet-stream';
}

function fileMtime(filePath) {
  try { return fs.statSync(filePath).mtimeMs; } catch { return 0; }
}

function savedPageFilesDirForHtml(htmlPath) {
  const baseDir = path.dirname(htmlPath);
  const stem = path.basename(htmlPath, path.extname(htmlPath));
  const direct = path.join(baseDir, `${stem}_files`);
  if (fs.existsSync(direct)) return direct;
  const stripped = stem.replace(/^asset-[a-f0-9]+-/i, '');
  const strippedDir = path.join(baseDir, `${stripped}_files`);
  if (stripped !== stem && fs.existsSync(strippedDir)) return strippedDir;
  try {
    return fs.readdirSync(baseDir, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && /Spore_Design_Test_U00b7_Spore_Core_files$/i.test(entry.name))
      .map(entry => path.join(baseDir, entry.name))[0] || direct;
  } catch {
    return direct;
  }
}

function defaultSavedPageFixture() {
  const root = path.join(REPO_ROOT, 'spores', 'sporedesign', 'workspace', 'design', 'projects');
  if (!fs.existsSync(root)) return '';
  const matches = [];
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!/(node_modules|renders)$/i.test(entry.name)) stack.push(full);
      } else if (/Spore_Design_Test_U00b7_Spore_Core\.html$/i.test(entry.name)) {
        matches.push(full);
      }
    }
  }
  return matches.sort((a, b) => {
    const aFiles = fs.existsSync(savedPageFilesDirForHtml(a)) ? 1 : 0;
    const bFiles = fs.existsSync(savedPageFilesDirForHtml(b)) ? 1 : 0;
    return bFiles - aFiles || fileMtime(b) - fileMtime(a);
  })[0] || '';
}

function embeddedFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spore-design-ui-fixture-'));
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Spore Design Test · Spore Core</title><link rel="stylesheet" href="./Spore_Design_Test_U00b7_Spore_Core_files/base.css"><link rel="stylesheet" href="./Spore_Design_Test_U00b7_Spore_Core_files/layout.css"><link rel="stylesheet" href="./Spore_Design_Test_U00b7_Spore_Core_files/graph.css"><link rel="stylesheet" href="./Spore_Design_Test_U00b7_Spore_Core_files/chat.css"><link rel="stylesheet" href="./Spore_Design_Test_U00b7_Spore_Core_files/settings.css"></head><body class="chat-is-floating"><div class="right"><div id="app"><div id="chat-panel" class="mobile-active chat-floating window-open"><div id="chat-header"><button id="chat-collapse">Close</button><button id="chat-window-maximize">Maximize</button></div><div id="chat-messages"><div class="chat-msg system" id="chat-welcome">Welcome to Spore</div></div><div id="chat-input-area"><button id="chat-send">Send</button></div></div><div id="desktop-dock"><div id="event-log"><div id="event-log-stack"><div class="event-log-row">idle</div></div><div id="event-log-panel"></div></div><div id="desktop-dock-row"><button class="desktop-dock-btn dock-active" id="dock-chat">Chat</button><button class="desktop-dock-btn dock-active" id="dock-node">Node</button><button class="desktop-dock-btn dock-graphs-btn" id="dock-graphs">Graphs</button><button class="desktop-dock-btn dock-plugin-app" id="dock-plugin-spore-design-design">Design</button><button class="desktop-dock-btn dock-settings" id="dock-settings">Settings</button></div></div><div id="canvas" class="view-graph"><div id="canvas-tabs"><div class="canvas-tab active">Graph</div><div class="canvas-tab">Code</div></div><div id="view-mode-bar"><button class="active">Graph</button><button>List</button><button>Types</button><button>Work</button></div><svg id="graph-svg"></svg><div id="view-list"><div id="view-list-tree"></div><div id="view-list-detail"></div></div><div id="code-viewer" class="cv-docked"></div></div><div id="right-panel"><div id="panel-body"><div id="fp-viewer"></div><div id="logs-view-switcher"></div></div></div><div id="settings-pane"><div class="floating-pane-head" id="settings-pane-head">Settings</div><div class="settings-body"><div class="settings-tabs" id="settings-tabs"></div><div class="settings-panes" id="settings-panes"></div></div></div></div></div></body></html>`;
  const base = `:root{--bg:#151712;--surface:#22251d;--surface-strong:#2b2f25;--text:#f4f0e6;--text-dim:#bab3a3;--accent:#b7ef79;--accent2:#d7f6a3;--border:rgba(247,244,232,.16);--font-body:'Space Grotesk',Inter,sans-serif}body{margin:0;background:var(--bg);color:var(--text);font-family:var(--font-body)}#chat-panel,#right-panel,#settings-pane,#desktop-dock,#event-log{box-shadow:0 24px 70px rgba(0,0,0,.36);border:1px solid var(--border)}`;
  const layout = `#app{width:100vw;height:100vh;overflow:hidden;background:radial-gradient(circle at 48% 40%,rgba(183,239,121,.12),transparent 32%),#11130f}#desktop-dock{position:fixed;left:18px;top:84px;bottom:84px;width:58px;border-radius:28px;background:rgba(34,37,29,.82);backdrop-filter:blur(22px);z-index:50}#desktop-dock-row{height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px}.desktop-dock-btn{width:44px;height:44px;border-radius:16px;background:var(--surface-strong);color:var(--text);border:1px solid var(--border)}#right-panel{position:fixed;right:22px;top:82px;bottom:82px;width:360px;border-radius:24px;background:rgba(32,35,28,.9);backdrop-filter:blur(24px)}#settings-pane{position:fixed;left:220px;top:80px;width:760px;height:720px;border-radius:28px;background:rgba(35,39,31,.94);display:none}`;
  const graph = `#canvas{position:absolute;inset:0;background:radial-gradient(circle at center,rgba(183,239,121,.16),transparent 44%),#11130f;display:flex;flex-direction:column}#graph-svg{flex:1;min-height:0}#canvas-tabs{position:absolute;top:18px;left:96px;display:flex;gap:8px}.canvas-tab,#view-mode-bar button{border-radius:999px;border:1px solid var(--border);background:var(--surface);color:var(--text)}#view-mode-bar{position:absolute;top:18px;right:410px;display:flex;gap:6px}#event-log{position:fixed;left:94px;bottom:22px;min-width:280px;border-radius:999px;background:rgba(34,37,29,.9);color:var(--accent2);z-index:60}`;
  const chat = `#chat-panel{position:fixed;right:410px;top:128px;width:380px;height:760px;border-radius:24px;background:rgba(30,33,26,.86);backdrop-filter:blur(22px);z-index:63;display:flex;flex-direction:column}#chat-header{height:52px;display:flex;align-items:center;justify-content:space-between;border-bottom:1px solid var(--border)}#chat-messages{flex:1;overflow:auto;padding:16px}.chat-msg{border-radius:18px;background:rgba(247,244,232,.06);padding:12px}#chat-input-area{padding:12px;border-top:1px solid var(--border)}`;
  fs.mkdirSync(path.join(dir, 'Spore_Design_Test_U00b7_Spore_Core_files'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'Spore_Design_Test_U00b7_Spore_Core.html'), html);
  fs.writeFileSync(path.join(dir, 'Spore_Design_Test_U00b7_Spore_Core_files', 'base.css'), base);
  fs.writeFileSync(path.join(dir, 'Spore_Design_Test_U00b7_Spore_Core_files', 'layout.css'), layout);
  fs.writeFileSync(path.join(dir, 'Spore_Design_Test_U00b7_Spore_Core_files', 'graph.css'), graph);
  fs.writeFileSync(path.join(dir, 'Spore_Design_Test_U00b7_Spore_Core_files', 'chat.css'), chat);
  fs.writeFileSync(path.join(dir, 'Spore_Design_Test_U00b7_Spore_Core_files', 'settings.css'), '.settings-tabs{display:flex;gap:8px}.settings-panes{display:grid;grid-template-columns:240px 1fr;gap:14px}');
  fs.writeFileSync(path.join(dir, 'Spore_Design_Test_U00b7_Spore_Core_files', 'boot.js.download'), 'function boot(){return document.getElementById("app")}');
  return path.join(dir, 'Spore_Design_Test_U00b7_Spore_Core.html');
}

function collectFixtureFiles(fixtureArg = '') {
  let htmlPath = fixtureArg || defaultSavedPageFixture();
  if (htmlPath && fs.existsSync(htmlPath) && fs.statSync(htmlPath).isDirectory()) {
    const htmls = fs.readdirSync(htmlPath).filter(name => /\.html?$/i.test(name));
    htmlPath = htmls.find(name => /Spore.*Core/i.test(name)) || htmls[0] || '';
    htmlPath = htmlPath ? path.join(fixtureArg, htmlPath) : '';
  }
  if (!htmlPath || !fs.existsSync(htmlPath)) htmlPath = embeddedFixture();
  const baseDir = path.dirname(htmlPath);
  const filesDir = savedPageFilesDirForHtml(htmlPath);
  const files = [{ path: htmlPath, relativePath: path.basename(htmlPath) }];
  const wantedCss = new Set(['base.css', 'layout.css', 'panes.css', 'settings.css', 'chat.css', 'graph.css', 'misc.css', 'mobile.css', 'onboarding.css']);
  const wantedJs = new Set(['boot.js.download', 'bootstrap.js.download', 'core.js.download', 'chat.js.download', 'graph.js.download', 'graph-picker.js.download', 'right-panel.js.download', 'settings.js.download', 'settings-widgets.js.download', 'panels.js.download']);
  if (fs.existsSync(filesDir)) {
    for (const name of fs.readdirSync(filesDir).sort()) {
      if (!wantedCss.has(name) && !wantedJs.has(name)) continue;
      const full = path.join(filesDir, name);
      if (!fs.statSync(full).isFile()) continue;
      files.push({ path: full, relativePath: `${path.basename(filesDir)}/${name}` });
    }
  }
  return {
    htmlPath,
    files: files.map(file => ({
      ...file,
      name: path.basename(file.relativePath),
      mimeType: mimeTypeForFixture(file.relativePath),
      buffer: fs.readFileSync(file.path),
    })),
  };
}

function scoreUiRecreation(item, sourceHtml = '') {
  const code = combinedArtifactCode(item);
  const haystack = `${code}\n${sourceHtml}`.toLowerCase();
  const artifact = code.toLowerCase();
  const checks = [
    ['standard board', /spore-grapes-board|data-spore-engine=["']grapesjs/i, 6],
    ['root app shell', /\bapp\b|#app|spore core app/i, 5],
    ['desktop dock', /desktop-dock|dock-chat|dock-settings|left\s+(?:vertical\s+)?dock/i, 10],
    ['dock icons/buttons', /desktop-dock-btn|dock-graphs|dock-plugin|launcher/i, 5],
    ['central graph canvas', /#canvas|view-graph|graph canvas|graph-svg|graph-webgl/i, 10],
    ['view mode controls', /view-mode-bar|canvas-tab|graph.+list.+type|typemap|work view/i, 5],
    ['floating chat panel', /chat-panel|chat-floating|chat-header|chat-messages|floating chat/i, 10],
    ['right panel', /right-panel|panel-body|fp-viewer|right.+panel/i, 8],
    ['event log', /event-log|event log|event-log-stack/i, 6],
    ['settings surface', /settings-pane|settings-tabs|settings-panes|settings window/i, 5],
    ['code/file viewer surface', /code-viewer|fp-viewer|file viewer|logs-view-switcher/i, 4],
    ['dark earth theme', /#1[0-9a-f]{5}|#2[0-9a-f]{5}|rgba\(|radial-gradient|dark earth|graph-bg/i, 5],
    ['green accent', /#b7ef79|#d7f6a3|#9fb86a|accent2?|lime|moss/i, 5],
    ['floating pane styling', /backdrop-filter|blur\(|border-radius:\s*(?:1[6-9]|2[0-9])px|box-shadow/i, 5],
    ['fullscreen app not landing', /100vw|100vh|fixed|absolute|full-screen|fullscreen/i, 5],
  ];
  let earned = 0;
  let total = 0;
  const missing = [];
  for (const [name, re, weight] of checks) {
    total += weight;
    if (re.test(artifact)) earned += weight;
    else missing.push(name);
  }
  const genericPatterns = [
    /\b(hero|landing page|pricing|testimonial|marketing site)\b/i,
    /\b(revenue|kpi|sales pipeline|conversion rate|analytics dashboard|metric cards?)\b/i,
    /\bsidebar navigation\b/i,
  ];
  const penalties = genericPatterns
    .filter(re => re.test(artifact) && !re.test(haystack))
    .map(re => String(re));
  const penalty = Math.min(0.22, penalties.length * 0.08);
  const rawScore = total ? earned / total : 0;
  const score = Math.max(0, rawScore - penalty);
  const hardRequired = [
    ['desktop dock', /desktop-dock|data-source-selector=["']#desktop-dock/i],
    ['dock buttons', /desktop-dock-btn|dock-chat|dock-settings|data-source-selector=["']#desktop-dock-row/i],
    ['graph canvas', /#canvas|id=["']canvas|data-source-selector=["']#canvas|graph-svg/i],
    ['floating chat', /chat-panel|id=["']chat-panel|data-source-selector=["']#chat-panel/i],
    ['right panel', /right-panel|id=["']right-panel|data-source-selector=["']#right-panel/i],
    ['event log', /event-log|id=["']event-log|data-source-selector=["']#event-log/i],
    ['settings surface', /settings-pane|settings-tabs|id=["']settings-pane|data-source-selector=["']#settings-pane/i],
    ['code/file viewer', /code-viewer|id=["']code-viewer|data-source-selector=["']#code-viewer|fp-viewer/i],
  ];
  const surfaceIssues = visibleSurfaceIssues(code);
  const hardMissing = [
    ...hardRequired.filter(([, re]) => !re.test(artifact)).map(([name]) => name),
    ...surfaceIssues.missing.map(name => `visible ${name}`),
    ...surfaceIssues.hidden.map(name => `hidden ${name}`),
  ];
  return {
    score: Number(score.toFixed(3)),
    rawScore: Number(rawScore.toFixed(3)),
    earned,
    total,
    missing,
    hardMissing,
    penalties,
    surfaceIssues,
    codeLength: code.length,
  };
}

async function scriptedUiRecreationTurn(manager, opts) {
  const slug = opts.designContext?.projectSlug;
  if (!slug) throw new Error('scripted UI eval missing project slug');
  const ctx = {
    platform: 'web',
    memoryEnvelope: opts.memoryEnvelope,
    designContext: opts.designContext,
  };
  await manager.executePluginTool('design_code_overview', { projectSlug: slug }, ctx);
  await manager.executePluginTool('patch_design_board', {
    projectSlug: slug,
    title: 'Spore Core UI Recreation',
    canvasTitle: 'Spore Core UI Recreation',
    artifactType: 'board',
    layoutMode: 'states',
    artboardAspectRatio: '16 / 9',
    css: '.spore-core-recreation{position:relative;width:100%;height:100%;overflow:hidden;background:radial-gradient(circle at 48% 38%,rgba(183,239,121,.16),transparent 38%),#11130f;color:#f4f0e6;font-family:Space Grotesk,Inter,sans-serif}.spore-core-recreation *{box-sizing:border-box}.desktop-dock{position:absolute;left:18px;top:82px;bottom:82px;width:58px;border:1px solid rgba(247,244,232,.14);border-radius:28px;background:rgba(34,37,29,.84);backdrop-filter:blur(18px);display:flex;align-items:center;justify-content:center}.desktop-dock-row{display:flex;flex-direction:column;gap:10px}.desktop-dock-btn{width:42px;height:42px;border-radius:15px;background:#2b3025;border:1px solid rgba(247,244,232,.16);color:#d7f6a3}.canvas{position:absolute;inset:0;padding:18px 410px 24px 96px}.canvas-tab,.view-mode-bar button{border:1px solid rgba(247,244,232,.15);border-radius:999px;background:#22251d;color:#f4f0e6}.view-mode-bar{position:absolute;right:410px;top:18px;display:flex;gap:6px}.graph-svg{position:absolute;left:120px;right:440px;top:100px;bottom:90px}.chat-panel{position:absolute;right:410px;top:128px;width:380px;height:70%;border-radius:24px;border:1px solid rgba(247,244,232,.16);background:rgba(30,33,26,.88);backdrop-filter:blur(22px);box-shadow:0 24px 70px rgba(0,0,0,.36);display:flex;flex-direction:column}.chat-header{height:52px;border-bottom:1px solid rgba(247,244,232,.14);display:flex;align-items:center;padding:0 16px}.chat-messages{padding:16px;display:grid;gap:10px}.right-panel{position:absolute;right:22px;top:82px;bottom:82px;width:360px;border-radius:24px;border:1px solid rgba(247,244,232,.14);background:rgba(32,35,28,.92);backdrop-filter:blur(24px)}.event-log{position:absolute;left:96px;bottom:22px;min-width:280px;border-radius:999px;padding:10px 14px;background:#22251d;color:#d7f6a3}.settings-pane{position:absolute;left:220px;top:78px;width:38%;height:64%;border-radius:28px;border:1px solid rgba(247,244,232,.14);background:rgba(35,39,31,.9);opacity:.24}.code-viewer{position:absolute;right:792px;bottom:96px;width:260px;height:96px;border-radius:18px;border:1px solid rgba(247,244,232,.12);background:rgba(20,22,17,.72)}',
    artboards: [{
      id: 'A1',
      title: 'Faithful App Shell',
      summary: 'Left desktop dock, central graph canvas, floating chat panel, right panel, event log, settings surface, code viewer.',
      html: '<section class="spore-core-recreation chat-is-floating" id="app"><main class="canvas view-graph" id="canvas"><div id="canvas-tabs"><button class="canvas-tab active">Graph</button><button class="canvas-tab">Code</button></div><div class="view-mode-bar" id="view-mode-bar"><button>Graph</button><button>List</button><button>Types</button><button>Work</button></div><svg class="graph-svg" id="graph-svg" viewBox="0 0 800 520"><g fill="none" stroke="#b7ef79" opacity=".28"><path d="M160 170 C260 80 430 84 548 178"/><path d="M260 360 C330 260 500 260 624 354"/></g><g fill="#d7f6a3"><circle cx="160" cy="170" r="18"/><circle cx="548" cy="178" r="22"/><circle cx="260" cy="360" r="16"/><circle cx="624" cy="354" r="20"/></g></svg><div class="code-viewer" id="code-viewer">code-viewer</div></main><nav class="desktop-dock" id="desktop-dock"><div class="desktop-dock-row" id="desktop-dock-row"><button class="desktop-dock-btn dock-active" id="dock-chat">C</button><button class="desktop-dock-btn dock-active" id="dock-node">N</button><button class="desktop-dock-btn dock-graphs-btn" id="dock-graphs">G</button><button class="desktop-dock-btn dock-plugin-app" id="dock-plugin-spore-design-design">D</button><button class="desktop-dock-btn dock-settings" id="dock-settings">S</button></div></nav><aside class="chat-panel chat-floating window-open" id="chat-panel"><div class="chat-header" id="chat-header">Spore chat</div><div class="chat-messages" id="chat-messages"><div class="chat-msg system" id="chat-welcome">Graph-aware assistant</div><div class="chat-msg">Message stream</div></div><div id="chat-input-area">Ask Spore</div></aside><aside class="right-panel" id="right-panel"><div id="panel-body"><div id="fp-viewer">Files</div><div id="logs-view-switcher">Logs</div></div></aside><div class="event-log" id="event-log"><div id="event-log-stack">event-log active</div><div id="event-log-panel"></div></div><section class="settings-pane" id="settings-pane"><div class="settings-tabs" id="settings-tabs">Profile Providers Agent Graph Memory</div><div class="settings-panes" id="settings-panes"></div></section></section>',
    }],
  }, ctx);
  return { text: 'Created a faithful Spore Core UI recreation board.', usage: { input_tokens: 1, output_tokens: 1 }, toolUsage: { patch_design_board: 1 } };
}

async function createInProcessClient() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spore-design-ui-recreation-eval-'));
  const config = {
    dataDir: dir,
    workspacePath: path.join(dir, 'workspace'),
    graphDbPath: path.join(dir, 'graph.db'),
    agentId: 'spore',
    displayName: 'Spore',
    imageVlmModel: 'eval-image-vlm',
  };
  const registry = new GraphRegistry(dir, config, logger());
  registry.init();
  const manager = new PluginManager(config, logger());
  manager.plugins.set('spore-design', {
    manifest: { id: 'spore-design', version: '0.1.0', kind: 'app' },
    path: path.join(REPO_ROOT, 'plugins', 'spore-design'),
    registerFn: registerSporeDesign,
    instance: null,
  });
  const tools = {
    _graphRegistry: registry,
    async executeTool() { return { error: 'offline eval image tools disabled' }; },
    _jobQueue: {
      async submitAgentTurn(opts) {
        return scriptedUiRecreationTurn(manager, opts);
      },
    },
  };
  await manager.initAll({ config, log: logger(), graph: { _graphRegistry: registry }, tools });
  return {
    kind: 'offline',
    dir,
    manager,
    async json(method, pathname, body) {
      return invokePluginRoute(manager, method, routePath(pathname), body);
    },
    async uploadFiles(slug, files) {
      return invokeMultipartRoute(manager, 'POST', routePath(`/projects/${slug}/assets/upload`), [
        { name: 'waitForIngestion', value: 'true' },
        ...files.map(file => ({ name: 'files', filename: file.relativePath, contentType: file.mimeType, data: file.buffer })),
      ]);
    },
    createProject(body) { return this.json('POST', '/projects', body); },
    getProject(slug) { return this.json('GET', `/projects/${slug}`); },
    preview(slug, artifactId, versionId) {
      return this.json('GET', `/projects/${slug}/artifacts/${artifactId}/versions/${versionId}/preview`);
    },
    async chat(slug, content, opts = {}) {
      const events = await invokePluginRoute(manager, 'POST', routePath(`/projects/${slug}/chat`), {
        content,
        stream: true,
        selectedArtifactId: opts.selectedArtifactId,
        selectedVersionId: opts.selectedVersionId,
      });
      this.lastEvents = events;
      return events.find(e => e.type === 'done');
    },
  };
}

class LiveDesignClient {
  constructor({ baseUrl, cookie, bearer, username, password }) {
    this.kind = 'live';
    this.baseUrl = String(baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.cookie = cookie || '';
    this.bearer = bearer || '';
    this.username = username || '';
    this.password = password || '';
    this._loginPromise = null;
  }

  headers(json = true) {
    const headers = {};
    if (json) headers['content-type'] = 'application/json';
    if (this.cookie) headers.cookie = this.cookie;
    if (this.bearer) headers.authorization = `Bearer ${this.bearer}`;
    return headers;
  }

  async ensureAuth() {
    if (this.cookie || this.bearer) return;
    if (!this.username || !this.password) return;
    if (!this._loginPromise) this._loginPromise = this.login();
    await this._loginPromise;
  }

  async login() {
    const res = await fetch(`${this.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: this.username, password: this.password }),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`Login failed for ${this.username}: HTTP ${res.status} ${text}`);
    let setCookies = [];
    if (typeof res.headers.getSetCookie === 'function') setCookies = res.headers.getSetCookie();
    const combined = res.headers.get('set-cookie');
    if (!setCookies.length && combined) setCookies = combined.split(/,(?=\s*[^;,=]+=[^;,]+)/g);
    const pairs = setCookies
      .map(cookie => String(cookie || '').split(';')[0].trim())
      .filter(cookie => /^(spore_session|spore_webapp)=/.test(cookie) && !/=$/.test(cookie));
    if (!pairs.length) throw new Error(`Login succeeded but no Spore session cookie was returned: ${text}`);
    this.cookie = pairs.join('; ');
  }

  async request(method, pathname, body = null, opts = {}) {
    await this.ensureAuth();
    const timeoutMs = Number(opts.timeoutMs || 0);
    const controller = timeoutMs > 0 ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(new Error(`Timed out after ${timeoutMs}ms`)), timeoutMs) : null;
    let res;
    let text = '';
    try {
      res = await fetch(`${this.baseUrl}${routePath(pathname)}`, {
        method,
        headers: this.headers(body != null),
        body: body == null ? undefined : JSON.stringify(body),
        signal: controller?.signal,
      });
      text = await res.text();
    } catch (e) {
      if (controller?.signal?.aborted) throw new Error(`${method} ${pathname} timed out after ${timeoutMs}ms`);
      throw e;
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (!res.ok) throw new Error(`${method} ${pathname} failed: HTTP ${res.status} ${text}`);
    const contentType = res.headers.get('content-type') || '';
    if (contentType.includes('application/json')) return JSON.parse(text || '{}');
    if (contentType.includes('application/x-ndjson')) return parseNdjson(text);
    return text;
  }

  async uploadFiles(slug, files) {
    await this.ensureAuth();
    const form = new FormData();
    form.append('waitForIngestion', 'true');
    for (const file of files) {
      form.append('files', new Blob([file.buffer], { type: file.mimeType }), file.relativePath);
    }
    const headers = this.headers(false);
    const res = await fetch(`${this.baseUrl}${routePath(`/projects/${slug}/assets/upload`)}`, {
      method: 'POST',
      headers,
      body: form,
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`Upload failed: HTTP ${res.status} ${text}`);
    return JSON.parse(text || '{}');
  }

  createProject(body) { return this.request('POST', '/projects', body); }
  getProject(slug) { return this.request('GET', `/projects/${slug}`); }
  preview(slug, artifactId, versionId) {
    return this.request('GET', `/projects/${slug}/artifacts/${artifactId}/versions/${versionId}/preview`);
  }
  async chat(slug, content, opts = {}) {
    const events = await this.request('POST', `/projects/${slug}/chat`, {
      content,
      stream: true,
      selectedArtifactId: opts.selectedArtifactId,
      selectedVersionId: opts.selectedVersionId,
    }, { timeoutMs: opts.timeoutMs });
    this.lastEvents = events;
    return events.find(e => e.type === 'done');
  }
}

async function runEval(args) {
  const client = args.live
    ? new LiveDesignClient(args)
    : await createInProcessClient();
  const fixture = collectFixtureFiles(args.fixture);
  const sourceHtml = fs.readFileSync(fixture.htmlPath, 'utf8');

  const created = await client.createProject({
    name: `UI Recreation Eval ${new Date().toISOString()}`,
    brief: 'Evaluate whether Spore Design can faithfully recreate an uploaded Spore Core app UI from saved page/source context.',
    aspirations: 'The output should preserve the actual shell layout, not invent a generic dashboard.',
  });
  const slug = created.project.slug;
  const uploaded = await client.uploadFiles(slug, fixture.files);
  const page = uploaded.assets.find(asset => /\.html?$/i.test(asset.name));
  assert.ok(page, 'fixture upload did not include an HTML page asset');
  assert.equal(page.metadata?.ingestion?.pageReference ? true : false, true, 'saved page ingestion did not produce a page reference');

  const beforeKeys = artifactVersionKeys(await client.getProject(slug));
  const prompt = [
    'Recreate the uploaded Spore Core app UI as a faithful static design board.',
    'Use the saved page and indexed source as the source of truth. Preserve the left vertical desktop dock, central graph canvas, view controls, event log, floating chat window, right-side panel, settings surface, and dark earth/green visual system.',
    'Do not make a generic SaaS dashboard, landing page, KPI screen, or marketing concept. The goal is visual fidelity to the app shell.',
  ].join(' ');
  const done = await client.chat(slug, prompt, { timeoutMs: args.turnTimeoutMs });
  assert.ok(done?.project, `design turn did not return a project bundle: ${JSON.stringify((client.lastEvents || []).slice(-8)).slice(0, 1600)}`);
  if (client.kind === 'live') {
    assert.equal(
      Number(done.toolUsage?.import_saved_page_to_board || 0),
      1,
      `live saved-page recreation must use import_saved_page_to_board, toolUsage=${JSON.stringify(done.toolUsage || {})}`,
    );
  }
  const item = newestArtifactVersion(done.project, beforeKeys);
  assert.ok(item, 'design turn did not create an artifact version');
  if (client.kind === 'live') {
    const metadata = { ...(item.artifact.metadata || {}), ...(item.version.metadata || {}) };
    assert.equal(metadata.importKind, 'saved_page', 'live saved-page recreation must store imported saved-page metadata');
    assert.match(combinedArtifactCode(item), /data-spore-saved-page-import=["']true["']/, 'live saved-page recreation must render a deterministic saved-page import');
  }
  const preview = await client.preview(slug, item.artifact.id, item.version.id);
  assert.match(String(preview || ''), /spore-grapes-board|Spore Core/i, 'preview did not render the expected board/artifact shell');
  const score = scoreUiRecreation(item, sourceHtml);
  assert.deepEqual(score.hardMissing, [], `UI recreation missed required source surfaces: ${score.hardMissing.join(', ')}`);
  assert.ok(score.score >= args.threshold, `UI recreation fidelity score ${score.score} below ${args.threshold}; missing=${score.missing.join(', ')} penalties=${score.penalties.join(', ')}`);

  return {
    mode: client.kind,
    projectSlug: slug,
    fixture: fixture.htmlPath,
    uploadedFiles: fixture.files.map(file => file.relativePath),
    artifactId: item.artifact.id,
    versionId: item.version.id,
    title: item.artifact.title,
    score,
    offlineDataDir: client.dir || null,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(usage());
    return;
  }
  const summary = await runEval(args);
  console.log(JSON.stringify(summary, null, 2));
}

if (require.main === module) {
  main().catch(err => {
    console.error(err.stack || err.message || String(err));
    process.exitCode = 1;
  });
}

module.exports = {
  runEval,
  scoreUiRecreation,
  collectFixtureFiles,
};
