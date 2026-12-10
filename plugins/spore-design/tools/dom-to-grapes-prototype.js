#!/usr/bin/env node
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL, fileURLToPath } = require('url');

function usage() {
  return [
    'Usage:',
    '  node plugins/spore-design/tools/dom-to-grapes-prototype.js --input page.html --out out/dom-import',
    '',
    'Options:',
    '  --input <path-or-url>       Saved HTML/page URL to import.',
    '  --out <dir>                Output directory.',
    '  --width <px>               Render viewport width. Default 1440.',
    '  --height <px>              Render viewport height. Default 1000.',
    '  --target-width <px>        Normalize oversized render/edit canvases to this CSS width. Default 1440.',
    '  --target-height <px>       Optional max render/edit canvas height.',
    '  --no-normalize             Keep the editable canvas at the raw captured pixel size.',
    '  --full-page                Capture full page extents.',
    '  --viewport-only            Use only the viewport extent. Default on.',
    '  --keep-scripts             Let source scripts run before capture; scripts are still removed from output.',
    '  --wait-ms <ms>             Extra settle delay after DOMContentLoaded. Default 750.',
    '  --no-assets                Do not copy local file:// assets into the output directory.',
    '  --help                     Show this help.',
  ].join('\n');
}

function parseArgs(argv) {
  const out = {
    input: '',
    outDir: '',
    width: 1440,
    height: 1000,
    targetWidth: 1440,
    targetHeight: 0,
    normalizeCanvas: true,
    fullPage: false,
    keepScripts: false,
    waitMs: 750,
    copyAssets: true,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') out.help = true;
    else if (arg === '--input' || arg === '-i') out.input = argv[++i] || '';
    else if (arg === '--out' || arg === '-o') out.outDir = argv[++i] || '';
    else if (arg === '--width') out.width = Number(argv[++i] || out.width);
    else if (arg === '--height') out.height = Number(argv[++i] || out.height);
    else if (arg === '--target-width') out.targetWidth = Number(argv[++i] || out.targetWidth);
    else if (arg === '--target-height') out.targetHeight = Number(argv[++i] || out.targetHeight);
    else if (arg === '--no-normalize') out.normalizeCanvas = false;
    else if (arg === '--full-page') out.fullPage = true;
    else if (arg === '--viewport-only') out.fullPage = false;
    else if (arg === '--keep-scripts') out.keepScripts = true;
    else if (arg === '--wait-ms') out.waitMs = Number(argv[++i] || out.waitMs);
    else if (arg === '--no-assets') out.copyAssets = false;
    else if (!out.input) out.input = arg;
    else if (!out.outDir) out.outDir = arg;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return out;
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, ch => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[ch]));
}

function safeJsonForScript(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function safeFileName(value, fallback = 'asset') {
  const name = String(value || '').trim()
    .replace(/[\x00-\x1f<>:"/\\|?*]+/g, '_')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');
  return (name || fallback).slice(0, 180);
}

function comparableName(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/_u[0-9a-f]{4}_/g, '')
    .replace(/[^a-z0-9]+/g, '');
}

function decodeRef(value) {
  try {
    return decodeURIComponent(String(value || ''));
  } catch {
    return String(value || '');
  }
}

function isLikelyExternalRef(value) {
  return /^(?:[a-z][a-z0-9+.-]*:|#|data:|javascript:|mailto:|tel:)/i.test(String(value || '').trim());
}

function resolveLocalRef(baseFile, rawRef) {
  const ref = decodeRef(rawRef).trim();
  if (!ref || isLikelyExternalRef(ref)) return null;
  const clean = ref.split(/[?#]/)[0];
  if (!clean) return null;
  const baseDir = path.dirname(baseFile);
  const direct = path.resolve(baseDir, clean);
  if (fs.existsSync(direct)) return direct;
  const normalizedClean = clean.replace(/^(?:\.[\\/])+/, '');
  const parts = normalizedClean.split(/[\\/]+/).filter(Boolean);
  if (parts.length > 1) {
    let entries = [];
    try {
      entries = fs.readdirSync(baseDir, { withFileTypes: true });
    } catch {}
    const wanted = comparableName(parts[0]);
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const candidateName = comparableName(entry.name);
      const bothFilesDirs = /files$/i.test(entry.name) && /files$/i.test(parts[0]);
      if (candidateName !== wanted && !bothFilesDirs) continue;
      const candidate = path.join(baseDir, entry.name, ...parts.slice(1));
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return null;
}

function rewriteHtmlLocalRefs(html, baseFile, opts = {}) {
  let out = String(html || '');
  if (!opts.keepScripts) out = out.replace(/<script\b[\s\S]*?<\/script\s*>/gi, '');
  return out.replace(
    /\b(src|href|poster)\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/gi,
    (match, attr, rawValue, doubleValue, singleValue, bareValue) => {
      const value = doubleValue || singleValue || bareValue || '';
      const resolved = resolveLocalRef(baseFile, value);
      if (!resolved) return match;
      const quote = String(rawValue || '').startsWith("'") ? "'" : '"';
      return `${attr}=${quote}${pathToFileURL(resolved).href}${quote}`;
    },
  );
}

function attrFromTag(tag, name) {
  const re = new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i');
  const match = String(tag || '').match(re);
  return match ? (match[2] || match[3] || match[4] || '') : '';
}

function rewriteCssLocalUrls(css, cssFile) {
  return String(css || '').replace(/url\(\s*("([^"]*)"|'([^']*)'|([^)"']+))\s*\)/gi, (match, raw, doubleValue, singleValue, bareValue) => {
    const value = String(doubleValue || singleValue || bareValue || '').trim();
    if (!value || isLikelyExternalRef(value)) return match;
    const resolved = resolveLocalRef(cssFile, value);
    if (!resolved) return match;
    return `url("${pathToFileURL(resolved).href}")`;
  });
}

function collectLinkedCss(html, baseFile) {
  const chunks = [];
  for (const match of String(html || '').matchAll(/<link\b[^>]*>/gi)) {
    const tag = match[0];
    const rel = attrFromTag(tag, 'rel');
    const href = attrFromTag(tag, 'href');
    if (!/\bstylesheet\b/i.test(rel) || !href) continue;
    let filePath = '';
    if (/^file:/i.test(href)) {
      try { filePath = fileURLToPath(href); } catch {}
    } else {
      filePath = resolveLocalRef(baseFile, href) || '';
    }
    if (!filePath || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) continue;
    try {
      chunks.push(`/* ${path.basename(filePath)} */\n${rewriteCssLocalUrls(fs.readFileSync(filePath, 'utf8'), filePath)}`);
    } catch {}
  }
  for (const match of String(html || '').matchAll(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi)) {
    if (String(match[1] || '').trim()) chunks.push(String(match[1]));
  }
  return chunks.join('\n\n');
}

function readInputHtml(input, opts = {}) {
  if (/^https?:\/\//i.test(input)) return { url: input, renderPath: '', cleanup: () => {} };
  const inputPath = path.resolve(input);
  if (!fs.existsSync(inputPath)) throw new Error(`Input not found: ${inputPath}`);
  const source = fs.readFileSync(inputPath, 'utf8');
  const html = rewriteHtmlLocalRefs(source, inputPath, opts);
  const sourceCss = collectLinkedCss(html, inputPath);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spore-dom-import-'));
  const renderPath = path.join(tmpDir, `${safeFileName(path.basename(inputPath, path.extname(inputPath)), 'page')}.html`);
  fs.writeFileSync(renderPath, html);
  return {
    url: pathToFileURL(renderPath).href,
    renderPath,
    sourcePath: inputPath,
    sourceCss,
    cleanup: () => {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    },
  };
}

function loadPlaywright() {
  const candidates = [
    'playwright-core',
    '/app/node_modules/playwright-core',
    path.resolve(__dirname, '../../../src/node_modules/playwright-core'),
  ];
  for (const candidate of candidates) {
    try {
      return require(candidate);
    } catch {}
  }
  throw new Error('playwright-core is required. Run this inside the Spore Docker image or install src dependencies.');
}

function findChromiumExecutable() {
  const explicit = [
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    process.env.CHROMIUM_PATH,
  ].filter(Boolean);
  const common = [
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
    '/opt/google/chrome/chrome',
  ];
  for (const file of [...explicit, ...common]) {
    if (file && fs.existsSync(file)) return file;
  }
  const roots = ['/opt/pw-browsers', path.join(os.homedir(), '.cache/ms-playwright')];
  for (const root of roots) {
    const found = findExecutableUnder(root, file => /\/chrome(?:\.exe)?$/i.test(file) || /\/chromium(?:\.exe)?$/i.test(file));
    if (found) return found;
  }
  return '';
}

function findExecutableUnder(root, predicate) {
  if (!root || !fs.existsSync(root)) return '';
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile() && predicate(full)) return full;
    }
  }
  return '';
}

function assetMime(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const map = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.svg': 'image/svg+xml',
    '.avif': 'image/avif',
    '.bmp': 'image/bmp',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf',
    '.otf': 'font/otf',
    '.css': 'text/css',
    '.js': 'text/javascript',
    '.mp4': 'video/mp4',
    '.webm': 'video/webm',
  };
  return map[ext] || 'application/octet-stream';
}

function copyReferencedAssets(value, outDir, copied) {
  return String(value || '').replace(/file:\/\/\/[^\s"'()<>\\]+/g, match => {
    let filePath = '';
    try {
      filePath = fileURLToPath(match);
    } catch {
      return match;
    }
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return match;
    if (copied.has(filePath)) return copied.get(filePath);
    const assetsDir = path.join(outDir, 'assets');
    ensureDir(assetsDir);
    const ext = path.extname(filePath);
    const base = safeFileName(path.basename(filePath, ext), 'asset');
    let name = `${base}${ext}`;
    let dest = path.join(assetsDir, name);
    let index = 2;
    while (fs.existsSync(dest)) {
      name = `${base}-${index}${ext}`;
      dest = path.join(assetsDir, name);
      index += 1;
    }
    fs.copyFileSync(filePath, dest);
    const rel = `assets/${name}`;
    copied.set(filePath, rel);
    return rel;
  });
}

async function captureDom(input) {
  const chromiumPath = findChromiumExecutable();
  if (!chromiumPath) throw new Error('Chromium executable not found');
  const { chromium } = loadPlaywright();
  const browser = await chromium.launch({
    headless: true,
    executablePath: chromiumPath,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--allow-file-access-from-files'],
  });
  try {
    const page = await browser.newPage({
      viewport: { width: input.width, height: input.height },
      deviceScaleFactor: 1,
    });
    if (!input.keepScripts) {
      await page.route('**/*', route => {
        const req = route.request();
        if (req.resourceType() === 'script') return route.abort().catch(() => {});
        return route.continue().catch(() => {});
      }).catch(() => {});
    }
    await page.goto(input.url, { waitUntil: 'domcontentloaded', timeout: 30000 })
      .catch(() => page.goto(input.url, { waitUntil: 'load', timeout: 15000 }));
    await page.waitForLoadState('domcontentloaded', { timeout: 10000 }).catch(() => {});
    await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
    await page.waitForTimeout(Math.max(0, Number(input.waitMs) || 0)).catch(() => {});
    const metrics = await page.evaluate(({ viewportWidth, viewportHeight, fullPage }) => {
      const visible = el => {
        try {
          const cs = getComputedStyle(el);
          if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        } catch {
          return false;
        }
      };
      let right = 0;
      let bottom = 0;
      for (const el of Array.from(document.querySelectorAll('*')).slice(0, 10000)) {
        if (!visible(el)) continue;
        const r = el.getBoundingClientRect();
        right = Math.max(right, r.left + window.scrollX + r.width);
        bottom = Math.max(bottom, r.top + window.scrollY + r.height);
      }
      const width = fullPage ? Math.max(
        viewportWidth,
        document.documentElement.scrollWidth || 0,
        document.body?.scrollWidth || 0,
        Math.ceil(right),
      ) : viewportWidth;
      const height = fullPage ? Math.max(
        viewportHeight,
        document.documentElement.scrollHeight || 0,
        document.body?.scrollHeight || 0,
        Math.ceil(bottom),
      ) : viewportHeight;
      return {
        width,
        height,
        viewportWidth,
        viewportHeight,
        fullPage,
        scrollWidth: document.documentElement.scrollWidth || document.body?.scrollWidth || width,
        scrollHeight: document.documentElement.scrollHeight || document.body?.scrollHeight || height,
        title: document.title || 'Imported page',
      };
    }, { viewportWidth: input.width, viewportHeight: input.height, fullPage: input.fullPage });
    const screenshotPath = path.join(input.outDir, 'source-screenshot.png');
    await page.screenshot({
      path: screenshotPath,
      fullPage: !!input.fullPage,
      type: 'png',
    }).catch(() => {});
    const capture = await page.evaluate(({ width, height }) => {
      const escAttr = value => String(value ?? '').replace(/[&<>"']/g, ch => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
      }[ch]));
      const cleanText = value => String(value || '').replace(/\s+/g, ' ').trim();
      const friendlyClass = value => String(value || '')
        .split(/\s+/)
        .filter(Boolean)
        .filter(name => !/^(active|hidden|open|closed|selected|disabled|primary|secondary|mobile-active|window-open)$/i.test(name))
        .slice(0, 2)
        .join('.');
      const componentName = node => {
        if (!node || node.nodeType !== Node.ELEMENT_NODE) return '';
        const tag = String(node.tagName || '').toLowerCase();
        const id = node.id ? `#${node.id}` : '';
        const aria = cleanText(node.getAttribute('aria-label') || node.getAttribute('title') || '');
        const dataPane = cleanText(node.getAttribute('data-pane') || node.getAttribute('data-view') || '');
        const placeholder = cleanText(node.getAttribute('placeholder') || '');
        const role = cleanText(node.getAttribute('role') || '');
        const className = node.getAttribute('class') || '';
        let heading = '';
        try {
          heading = cleanText(node.querySelector(':scope > h1, :scope > h2, :scope > h3, :scope > h4, :scope > [aria-label], :scope > .title, :scope > .floating-pane-title')?.textContent || '');
        } catch {}
        const text = cleanText(node.textContent || '').slice(0, 48);
        const cls = friendlyClass(className);
        if (id) return `${tag}${id}`;
        if (aria) return `${tag} "${aria.slice(0, 52)}"`;
        if (dataPane) return `${tag} [${dataPane.slice(0, 36)}]`;
        if (role) return `${tag} (${role.slice(0, 32)})${text ? ` "${text}"` : ''}`.slice(0, 72);
        if ((tag === 'button' || tag === 'a' || tag === 'label') && text) return `${tag} "${text}"`;
        if ((tag === 'input' || tag === 'textarea' || tag === 'select') && placeholder) return `${tag} "${placeholder.slice(0, 44)}"`;
        if (cls) return `${tag}.${cls}`;
        if (/^(div|section|main|aside|article|nav|header|footer|form|ul|ol|li|fieldset)$/i.test(tag) && heading) return `${tag} "${heading.slice(0, 52)}"`;
        if (/^(section|article|aside|nav|form|fieldset)$/i.test(tag) && text) return `${tag} "${text.slice(0, 52)}"`;
        return tag;
      };
      const visibleBox = el => {
        try {
          const cs = getComputedStyle(el);
          if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return null;
          const r = el.getBoundingClientRect();
          if (r.width < 1 || r.height < 1) return null;
          return { cs, r };
        } catch {
          return null;
        }
      };
      const shouldFreezeElement = (el, cs) => {
        const marker = `${el.id || ''} ${el.className || ''} ${el.getAttribute?.('aria-label') || ''}`;
        if (cs.position === 'fixed' || cs.position === 'sticky') return true;
        if (cs.position !== 'absolute') return false;
        const z = Number.parseInt(cs.zIndex, 10);
        if (Number.isFinite(z) && z >= 10) return true;
        return /\b(floating|window|dock|pane|toolbar|mode|menu|toast)\b/i.test(marker);
      };
      const freezeReference = el => {
        if (!el) return null;
        const pos = getComputedStyle(el).position;
        if (pos === 'fixed') {
          let node = el.parentElement;
          while (node && node !== document.documentElement) {
            const cs = getComputedStyle(node);
            if (cs.transform && cs.transform !== 'none') return node;
            node = node.parentElement;
          }
          return null;
        }
        return el.offsetParent || null;
      };
      const freezeStyle = (el, box) => {
        const { cs, r } = box;
        const ref = freezeReference(el);
        const refRect = ref ? ref.getBoundingClientRect() : null;
        const scaleX = ref && ref.offsetWidth ? (refRect.width / ref.offsetWidth) || 1 : 1;
        const scaleY = ref && ref.offsetHeight ? (refRect.height / ref.offsetHeight) || 1 : 1;
        const leftBase = refRect ? refRect.left : -window.scrollX;
        const topBase = refRect ? refRect.top : -window.scrollY;
        const left = Math.round(((r.left - leftBase) / scaleX) * 100) / 100;
        const top = Math.round(((r.top - topBase) / scaleY) * 100) / 100;
        const widthPx = Math.round((r.width / scaleX) * 100) / 100;
        const heightPx = Math.round((r.height / scaleY) * 100) / 100;
        const z = cs.zIndex && cs.zIndex !== 'auto' ? `z-index:${cs.zIndex};` : '';
        return [
          `position:absolute`,
          `left:${left}px`,
          `top:${top}px`,
          `right:auto`,
          `bottom:auto`,
          `width:${widthPx}px`,
          `height:${heightPx}px`,
          `transform:none`,
          z,
        ].filter(Boolean).join(';');
      };
      const absoluteUrl = value => {
        const raw = String(value || '').trim();
        if (!raw || raw.startsWith('#') || /^data:/i.test(raw)) return raw;
        try { return new URL(raw, document.baseURI).href; } catch { return raw; }
      };
      const clone = document.body ? document.body.cloneNode(true) : document.documentElement.cloneNode(true);
      const liveCanvases = Array.from(document.querySelectorAll('canvas'));
      const clonedCanvases = Array.from(clone.querySelectorAll('canvas'));
      clonedCanvases.forEach((canvas, index) => {
        const live = liveCanvases[index];
        if (!live) return;
        try {
          const img = document.createElement('img');
          img.setAttribute('src', live.toDataURL('image/png'));
          img.setAttribute('data-spore-canvas-snapshot', 'true');
          for (const attr of Array.from(canvas.attributes || [])) img.setAttribute(attr.name, attr.value);
          canvas.replaceWith(img);
        } catch {}
      });
      const liveNodes = Array.from(document.body ? document.body.querySelectorAll('*') : document.documentElement.querySelectorAll('*'));
      const clonedNodes = Array.from(clone.querySelectorAll('*'));
      const frozenLive = new WeakSet();
      clonedNodes.forEach((node, index) => {
        const live = liveNodes[index];
        if (!live) return;
        const name = componentName(live);
        if (name) {
          node.setAttribute('data-gjs-name', name);
          node.setAttribute('data-spore-dom-label', name);
        }
        const box = visibleBox(live);
        if (!box) {
          node.setAttribute('data-spore-import-hidden', 'true');
          return;
        }
        let ancestor = live.parentElement;
        while (ancestor) {
          if (frozenLive.has(ancestor)) return;
          ancestor = ancestor.parentElement;
        }
        if (!shouldFreezeElement(live, box.cs)) return;
        frozenLive.add(live);
        const priorStyle = node.getAttribute('style') || '';
        node.setAttribute('style', `${priorStyle ? `${priorStyle};` : ''}${freezeStyle(live, box)}`);
        node.setAttribute('data-spore-import-frozen', 'true');
      });
      clone.querySelectorAll('script,noscript,template').forEach(node => node.remove());
      clone.querySelectorAll('*').forEach(node => {
        for (const attr of Array.from(node.attributes || [])) {
          const name = attr.name.toLowerCase();
          const value = String(attr.value || '');
          if (name.startsWith('on') || /^javascript:/i.test(value)) {
            node.removeAttribute(attr.name);
            continue;
          }
          if (['src', 'href', 'poster'].includes(name)) node.setAttribute(attr.name, absoluteUrl(value));
          if (name === 'srcset') node.removeAttribute(attr.name);
        }
        if (node.tagName === 'INPUT' || node.tagName === 'TEXTAREA') {
          const value = node.value || node.getAttribute('value') || '';
          if (value) node.setAttribute('value', value);
          if (node.tagName === 'TEXTAREA') node.textContent = value;
        }
        if (node.tagName === 'SELECT') {
          Array.from(node.options || []).forEach(option => {
            if (option.selected) option.setAttribute('selected', 'selected');
          });
        }
      });
      const css = [];
      for (const sheet of Array.from(document.styleSheets || [])) {
        try {
          const rules = Array.from(sheet.cssRules || []).map(rule => rule.cssText).filter(Boolean);
          if (rules.length) css.push(rules.join('\n'));
        } catch {}
      }
      const htmlAttrs = Array.from(document.documentElement.attributes || [])
        .filter(attr => !/^on/i.test(attr.name))
        .map(attr => `${attr.name}="${escAttr(attr.value)}"`)
        .join(' ');
      const bodyAttrs = Array.from((document.body || document.documentElement).attributes || [])
        .filter(attr => !/^on/i.test(attr.name))
        .map(attr => `${attr.name}="${escAttr(attr.value)}"`)
        .join(' ');
      return {
        title: document.title || 'Imported page',
        htmlAttrs,
        bodyAttrs,
        bodyHtml: clone.innerHTML,
        css: css.join('\n\n'),
        width,
        height,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        url: location.href,
      };
    }, metrics);
    return {
      ...metrics,
      ...capture,
      css: [input.sourceCss, capture.css].filter(Boolean).join('\n\n'),
      screenshotPath: fs.existsSync(screenshotPath) ? screenshotPath : '',
    };
  } finally {
    await browser.close().catch(() => {});
  }
}

function importedDocumentHtml(capture) {
  const bodyAttrs = capture.bodyAttrs ? ` ${capture.bodyAttrs}` : '';
  const htmlAttrs = capture.htmlAttrs ? ` ${capture.htmlAttrs}` : '';
  const canvasWidth = Math.round(capture.canvasWidth || (capture.fullPage ? (capture.width || capture.viewportWidth) : (capture.viewportWidth || capture.width)));
  const canvasHeight = Math.round(capture.canvasHeight || (capture.fullPage ? (capture.height || capture.viewportHeight) : (capture.viewportHeight || capture.height)));
  const sourceWidth = Math.round(capture.sourceWidth || (capture.fullPage ? (capture.width || capture.viewportWidth) : (capture.viewportWidth || capture.width)));
  const sourceHeight = Math.round(capture.sourceHeight || (capture.fullPage ? (capture.height || capture.viewportHeight) : (capture.viewportHeight || capture.height)));
  const scale = Number(capture.normalizedScale || 1);
  const overflow = 'hidden';
  const bodyTransform = scale > 0 && scale < 0.999
    ? `transform: scale(${scale.toFixed(6)}); transform-origin: top left;`
    : '';
  return `<!doctype html>
<html${htmlAttrs}>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=${canvasWidth}, initial-scale=1">
  <title>${escapeHtml(capture.title)}</title>
  <style data-spore-dom-import-css>
${String(capture.css || '').replace(/<\/style/gi, '<\\/style')}
  </style>
  <style data-spore-dom-import-shell>
    html { margin: 0; width: ${canvasWidth}px; min-width: ${canvasWidth}px; height: ${canvasHeight}px; min-height: ${canvasHeight}px; overflow: ${overflow}; }
    body { margin: 0; width: ${sourceWidth}px; min-width: ${sourceWidth}px; height: ${sourceHeight}px; min-height: ${sourceHeight}px; overflow: ${overflow}; ${bodyTransform} }
  </style>
</head>
<body${bodyAttrs}>
${capture.bodyHtml}
</body>
</html>`;
}

function previewHtml(capture) {
  const srcdoc = importedDocumentHtml(capture);
  const canvasWidth = Math.round(capture.canvasWidth || (capture.fullPage ? (capture.width || capture.viewportWidth) : (capture.viewportWidth || capture.width)));
  const canvasHeight = Math.round(capture.canvasHeight || (capture.fullPage ? (capture.height || capture.viewportHeight) : (capture.viewportHeight || capture.height)));
  const sourceWidth = Math.round(capture.sourceWidth || capture.width || canvasWidth);
  const sourceHeight = Math.round(capture.sourceHeight || capture.height || canvasHeight);
  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(capture.title)} - DOM import preview</title>
  <style>
    body { margin: 0; min-height: 100vh; background: #171814; color: #eee8da; font-family: Inter, ui-sans-serif, system-ui, sans-serif; }
    .bar { position: sticky; top: 0; z-index: 10; display: flex; gap: 12px; align-items: center; padding: 10px 14px; background: rgba(24,25,21,.92); border-bottom: 1px solid rgba(255,255,255,.12); }
    .bar strong { font-size: 13px; }
    .bar span { color: #a9a294; font-size: 12px; }
    .grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; padding: 12px; }
    .pane { min-width: 0; border: 1px solid rgba(255,255,255,.12); border-radius: 10px; overflow: auto; background: #0e0f0d; }
    .pane h2 { position: sticky; top: 0; margin: 0; padding: 8px 10px; background: rgba(24,25,21,.92); border-bottom: 1px solid rgba(255,255,255,.1); font-size: 12px; }
    iframe { display: block; width: ${canvasWidth}px; height: ${canvasHeight}px; border: 0; max-width: none; }
    img { display: block; width: ${canvasWidth}px; height: ${canvasHeight}px; border: 0; max-width: none; }
    img { object-fit: contain; background: #111; }
    @media (max-width: 1100px) { .grid { grid-template-columns: 1fr; } }
  </style>
</head>
<body>
  <div class="bar"><strong>DOM to Grapes prototype</strong><span>${escapeHtml(capture.title)} (canvas ${canvasWidth}x${canvasHeight}; source ${sourceWidth}x${sourceHeight})</span></div>
  <main class="grid">
    <section class="pane"><h2>Imported DOM/CSS</h2><iframe sandbox="allow-same-origin" srcdoc="${escapeHtml(srcdoc)}"></iframe></section>
    <section class="pane"><h2>Source Screenshot Baseline</h2><img src="source-screenshot.png" alt="Source screenshot baseline"></section>
  </main>
</body>
</html>`;
}

function grapesEditorHtml(importData, hasVendor) {
  const grapesCss = hasVendor ? 'vendor/grapes.min.css' : 'https://unpkg.com/grapesjs/dist/css/grapes.min.css';
  const grapesJs = hasVendor ? 'vendor/grapes.min.js' : 'https://unpkg.com/grapesjs';
  const viewportWidth = Math.round(importData.canvasWidth || importData.viewportWidth || importData.width);
  const viewportHeight = Math.round(importData.canvasHeight || importData.viewportHeight || importData.height);
  const frameOverflow = 'hidden';
  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(importData.title)} - GrapesJS editor</title>
  <link rel="stylesheet" href="${grapesCss}">
  <style>
    html, body { height: 100%; margin: 0; overflow: hidden; background: #11130f; }
    #gjs { height: 100%; }
    .gjs-editor { background: #11130f; }
    .gjs-pn-panels, .gjs-pn-panel, .gjs-pn-views-container { display: none !important; }
    .gjs-cv-canvas {
      inset: 0 !important;
      top: 0 !important;
      left: 0 !important;
      width: 100% !important;
      height: 100% !important;
      background: #11130f;
    }
    .gjs-cv-canvas__frames { transform-origin: top left !important; }
    .gjs-frame-wrapper { box-shadow: none; background: transparent; }
    .spore-import-controls {
      position: fixed;
      left: 12px;
      bottom: 12px;
      z-index: 1000;
      display: flex;
      align-items: center;
      gap: 6px;
      height: 30px;
      padding: 0 8px;
      border: 1px solid rgba(255,255,255,.14);
      border-radius: 10px;
      background: rgba(24, 25, 21, .76);
      color: #ddd;
      font: 12px/1.2 system-ui, -apple-system, Segoe UI, sans-serif;
      backdrop-filter: blur(8px);
      opacity: .22;
      transition: opacity .12s ease;
    }
    .spore-import-controls:hover,
    .spore-import-controls:focus-within { opacity: 1; }
    .spore-import-controls button {
      height: 20px;
      min-width: 34px;
      border: 1px solid rgba(255,255,255,.16);
      border-radius: 4px;
      background: rgba(255,255,255,.08);
      color: #eee;
      font: inherit;
      cursor: pointer;
    }
    .spore-import-controls button:hover { background: rgba(255,255,255,.15); }
    .spore-import-controls span { min-width: 38px; text-align: right; color: #bdbdbd; }
  </style>
</head>
<body>
  <div class="spore-import-controls" aria-label="Imported page zoom controls">
    <button type="button" id="spore-import-fit">fit</button>
    <button type="button" id="spore-import-actual">1:1</button>
    <span id="spore-import-zoom">100%</span>
  </div>
  <div id="gjs"></div>
  <script src="${grapesJs}"></script>
  <script>
    const importData = ${safeJsonForScript(importData)};
    function attrsFromString(value) {
      const out = {};
      const source = String(value || '');
      source.replace(/\\b([^\\s=]+)\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))/g, (_match, name, _raw, doubleValue, singleValue, bareValue) => {
        if (/^on/i.test(name)) return '';
        out[name] = doubleValue || singleValue || bareValue || '';
        return '';
      });
      return out;
    }
    function canvasSize() {
      const width = Number(importData.canvasWidth || importData.viewportWidth || importData.width || 0);
      const height = Number(importData.canvasHeight || importData.viewportHeight || importData.height || 0);
      const sourceWidth = Number(importData.sourceWidth || importData.width || importData.viewportWidth || width);
      const sourceHeight = Number(importData.sourceHeight || importData.height || importData.viewportHeight || height);
      const scale = Number(importData.normalizedScale || (sourceWidth ? width / sourceWidth : 1) || 1);
      return {
        width,
        height,
        sourceWidth,
        sourceHeight,
        scale,
        overflow: 'hidden',
      };
    }
    function applyAttrs(el, attrs) {
      if (!el || !attrs) return;
      for (const [name, value] of Object.entries(attrs)) {
        try { el.setAttribute(name, value); } catch {}
      }
    }
    function syncCanvasState(editor) {
      const size = canvasSize();
      const doc = editor.Canvas.getDocument();
      if (!doc) return;
      applyAttrs(doc.documentElement, attrsFromString(importData.htmlAttrs));
      applyAttrs(doc.body, attrsFromString(importData.bodyAttrs));
      doc.documentElement.style.width = size.width + 'px';
      doc.documentElement.style.minWidth = size.width + 'px';
      doc.documentElement.style.height = size.height + 'px';
      doc.documentElement.style.minHeight = size.height + 'px';
      doc.documentElement.style.overflow = size.overflow;
      doc.body.style.width = size.sourceWidth + 'px';
      doc.body.style.minWidth = size.sourceWidth + 'px';
      doc.body.style.height = size.sourceHeight + 'px';
      doc.body.style.minHeight = size.sourceHeight + 'px';
      doc.body.style.margin = '0';
      doc.body.style.overflow = size.overflow;
      doc.body.style.transform = size.scale > 0 && size.scale < 0.999 ? 'scale(' + size.scale.toFixed(6) + ')' : '';
      doc.body.style.transformOrigin = 'top left';
      let style = doc.getElementById('spore-raw-import-css');
      if (!style) {
        style = doc.createElement('style');
        style.id = 'spore-raw-import-css';
        doc.head.appendChild(style);
      }
      style.textContent = String(importData.css || '');
    }
    function setZoomLabel(editor) {
      const label = document.getElementById('spore-import-zoom');
      if (!label) return;
      let zoom = 100;
      try { zoom = editor.Canvas.getZoom(); } catch {}
      label.textContent = Math.round(Number(zoom) || 100) + '%';
    }
    function fitCanvasToImportedPage(editor) {
      const size = canvasSize();
      const canvas = document.querySelector('.gjs-cv-canvas');
      if (!canvas || !size.width || !size.height) return;
      const pad = 36;
      let fit = Math.min(
        (canvas.clientWidth - pad) / size.width,
        (canvas.clientHeight - pad) / size.height,
        1,
      );
      if (fit >= 0.96) fit = 1;
      const zoom = Math.max(8, Math.min(100, Math.floor(fit * 100)));
      try { editor.Canvas.setZoom(zoom); } catch {}
      setZoomLabel(editor);
    }
    const editor = grapesjs.init({
      container: '#gjs',
      height: '100%',
      width: '100%',
      storageManager: false,
      fromElement: false,
      components: importData.html,
      style: '',
      avoidInlineStyle: false,
      dragMode: 'absolute',
      panels: { defaults: [] },
      showDevices: false,
      selectorManager: { componentFirst: true },
      deviceManager: {
        default: 'imported',
        devices: [{ id: 'imported', name: 'Imported page', width: '${viewportWidth}px', height: '${viewportHeight}px' }],
      },
      canvas: {
        frameStyle: 'html,body{margin:0;width:${viewportWidth}px;min-width:${viewportWidth}px;height:${viewportHeight}px;min-height:${viewportHeight}px;overflow:${frameOverflow};}',
      },
    });
    editor.on('load', () => {
      syncCanvasState(editor);
      try { editor.setDevice('imported'); } catch {}
      fitCanvasToImportedPage(editor);
      setTimeout(() => syncCanvasState(editor), 120);
      setTimeout(() => fitCanvasToImportedPage(editor), 180);
    });
    setTimeout(() => syncCanvasState(editor), 400);
    setTimeout(() => fitCanvasToImportedPage(editor), 500);
    window.addEventListener('resize', () => setTimeout(() => fitCanvasToImportedPage(editor), 80));
    document.getElementById('spore-import-fit')?.addEventListener('click', () => fitCanvasToImportedPage(editor));
    document.getElementById('spore-import-actual')?.addEventListener('click', () => {
      try { editor.Canvas.setZoom(100); } catch {}
      setZoomLabel(editor);
    });
    editor.on('canvas:zoom', () => setZoomLabel(editor));
    window.editor = editor;
    window.fitImportedPage = () => fitCanvasToImportedPage(editor);
    window.actualSizeImportedPage = () => {
      try { editor.Canvas.setZoom(100); } catch {}
      setZoomLabel(editor);
    };
    window.exportGrapesProject = () => editor.getProjectData();
  </script>
</body>
</html>`;
}

function tryCopyGrapesVendor(outDir) {
  let base = '';
  try {
    base = path.dirname(require.resolve('/app/node_modules/grapesjs'));
  } catch {
    try { base = path.dirname(require.resolve('grapesjs')); } catch {}
  }
  if (!base) return false;
  const root = base.includes(`${path.sep}dist`) ? base : path.join(base, 'dist');
  const js = path.join(root, 'grapes.min.js');
  const css = path.join(root, 'css', 'grapes.min.css');
  if (!fs.existsSync(js) || !fs.existsSync(css)) return false;
  const vendor = path.join(outDir, 'vendor');
  ensureDir(vendor);
  fs.copyFileSync(js, path.join(vendor, 'grapes.min.js'));
  fs.copyFileSync(css, path.join(vendor, 'grapes.min.css'));
  return true;
}

function normalizedCanvasForCapture(capture, args) {
  const sourceWidth = Math.max(1, Math.round(capture.fullPage ? (capture.width || capture.viewportWidth) : (capture.viewportWidth || capture.width)));
  const sourceHeight = Math.max(1, Math.round(capture.fullPage ? (capture.height || capture.viewportHeight) : (capture.viewportHeight || capture.height)));
  let scale = 1;
  if (args.normalizeCanvas !== false) {
    const candidates = [];
    const targetWidth = Number(args.targetWidth || 0);
    const targetHeight = Number(args.targetHeight || 0);
    if (Number.isFinite(targetWidth) && targetWidth > 0 && sourceWidth > targetWidth) candidates.push(targetWidth / sourceWidth);
    if (Number.isFinite(targetHeight) && targetHeight > 0 && sourceHeight > targetHeight) candidates.push(targetHeight / sourceHeight);
    if (candidates.length) scale = Math.max(0.05, Math.min(1, ...candidates));
  }
  return {
    sourceWidth,
    sourceHeight,
    canvasWidth: Math.max(1, Math.round(sourceWidth * scale)),
    canvasHeight: Math.max(1, Math.round(sourceHeight * scale)),
    normalizedScale: scale,
  };
}

function normalizedRenderArgs(args) {
  const out = { ...args };
  out.requestedWidth = Math.max(1, Math.round(Number(args.width) || 1440));
  out.requestedHeight = Math.max(1, Math.round(Number(args.height) || 1000));
  if (args.normalizeCanvas === false) return out;
  const targetWidth = Number(args.targetWidth || 0);
  const targetHeight = Number(args.targetHeight || 0);
  const candidates = [];
  if (Number.isFinite(targetWidth) && targetWidth > 0 && out.requestedWidth > targetWidth) candidates.push(targetWidth / out.requestedWidth);
  if (Number.isFinite(targetHeight) && targetHeight > 0 && out.requestedHeight > targetHeight) candidates.push(targetHeight / out.requestedHeight);
  if (!candidates.length) return out;
  const scale = Math.max(0.05, Math.min(1, ...candidates));
  out.width = Math.max(1, Math.round(out.requestedWidth * scale));
  out.height = Math.max(1, Math.round(out.requestedHeight * scale));
  out.renderViewportScale = Number(scale.toFixed(6));
  return out;
}

function writeOutputs(capture, args) {
  ensureDir(args.outDir);
  const copied = new Map();
  const sizing = normalizedCanvasForCapture(capture, args);
  const normalized = {
    ...capture,
    ...sizing,
    bodyHtml: args.copyAssets ? copyReferencedAssets(capture.bodyHtml, args.outDir, copied) : capture.bodyHtml,
    css: args.copyAssets ? copyReferencedAssets(capture.css, args.outDir, copied) : capture.css,
  };
  const doc = importedDocumentHtml(normalized);
  fs.writeFileSync(path.join(args.outDir, 'imported-document.html'), doc);
  fs.writeFileSync(path.join(args.outDir, 'preview.html'), previewHtml(normalized));
  const importData = {
    title: normalized.title,
    width: Math.round(normalized.canvasWidth),
    height: Math.round(normalized.canvasHeight),
    viewportWidth: Math.round(normalized.viewportWidth || normalized.width),
    viewportHeight: Math.round(normalized.viewportHeight || normalized.height),
    canvasWidth: Math.round(normalized.canvasWidth),
    canvasHeight: Math.round(normalized.canvasHeight),
    sourceWidth: Math.round(normalized.sourceWidth),
    sourceHeight: Math.round(normalized.sourceHeight),
    requestedWidth: Math.round(args.requestedWidth || normalized.sourceWidth),
    requestedHeight: Math.round(args.requestedHeight || normalized.sourceHeight),
    renderViewportScale: Number(args.renderViewportScale || 1),
    normalizedScale: Number(normalized.normalizedScale.toFixed(6)),
    fullPage: !!normalized.fullPage,
    htmlAttrs: normalized.htmlAttrs || '',
    bodyAttrs: normalized.bodyAttrs || '',
    html: normalized.bodyHtml,
    css: normalized.css,
    sourceUrl: normalized.url,
    sourceScreenshot: normalized.screenshotPath ? 'source-screenshot.png' : '',
    copiedAssets: Array.from(copied.values()),
    notes: [
      'Prototype import: preserved sanitized DOM and source CSS instead of flattening computed boxes.',
      'Open grapes-editor.html to inspect/edit with GrapesJS.',
      'Open preview.html to compare imported DOM/CSS against the source screenshot.',
    ],
  };
  fs.writeFileSync(path.join(args.outDir, 'grapes-import.json'), JSON.stringify(importData, null, 2));
  const hasVendor = tryCopyGrapesVendor(args.outDir);
  fs.writeFileSync(path.join(args.outDir, 'grapes-editor.html'), grapesEditorHtml(importData, hasVendor));
  fs.writeFileSync(path.join(args.outDir, 'README.md'), [
    '# DOM to Grapes Prototype',
    '',
    `Source: ${normalized.url}`,
    `Canvas: ${Math.round(normalized.canvasWidth)} x ${Math.round(normalized.canvasHeight)}`,
    `Source capture: ${Math.round(normalized.sourceWidth)} x ${Math.round(normalized.sourceHeight)}`,
    args.renderViewportScale ? `Requested viewport: ${Math.round(args.requestedWidth)} x ${Math.round(args.requestedHeight)}` : '',
    args.renderViewportScale ? `Render viewport scale: ${Number(args.renderViewportScale)}` : '',
    `Scale: ${Number(normalized.normalizedScale.toFixed(6))}`,
    '',
    'Files:',
    '- `preview.html`: side-by-side imported DOM/CSS and source screenshot.',
    '- `imported-document.html`: the sanitized full document.',
    '- `grapes-editor.html`: GrapesJS editor booting from the imported DOM/CSS.',
    '- `grapes-import.json`: JSON payload with `{ html, css, width, height }`.',
    '- `source-screenshot.png`: source render baseline.',
    '',
    'This intentionally avoids the design agent. It is a fidelity prototype for deciding what should replace the current computed-box importer.',
  ].join('\n'));
  return importData;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(usage());
    return;
  }
  if (!args.input) throw new Error('--input is required');
  args.outDir = path.resolve(args.outDir || path.join(process.cwd(), 'dom-to-grapes-out'));
  ensureDir(args.outDir);
  const input = readInputHtml(args.input, { keepScripts: args.keepScripts });
  try {
    const renderArgs = normalizedRenderArgs(args);
    const capture = await captureDom({
      ...renderArgs,
      url: input.url,
      sourcePath: input.sourcePath || '',
      sourceCss: input.sourceCss || '',
    });
    if (capture.screenshotPath && path.dirname(capture.screenshotPath) !== args.outDir) {
      fs.copyFileSync(capture.screenshotPath, path.join(args.outDir, 'source-screenshot.png'));
      capture.screenshotPath = path.join(args.outDir, 'source-screenshot.png');
    }
    const result = writeOutputs(capture, renderArgs);
    console.log(JSON.stringify({
      ok: true,
      outDir: args.outDir,
      title: result.title,
      width: result.width,
      height: result.height,
      sourceWidth: result.sourceWidth,
      sourceHeight: result.sourceHeight,
      normalizedScale: result.normalizedScale,
      htmlBytes: Buffer.byteLength(result.html || ''),
      cssBytes: Buffer.byteLength(result.css || ''),
      copiedAssets: result.copiedAssets.length,
      files: ['preview.html', 'imported-document.html', 'grapes-editor.html', 'grapes-import.json', 'source-screenshot.png'],
    }, null, 2));
  } finally {
    input.cleanup?.();
  }
}

if (require.main === module) {
  main().catch(err => {
    console.error(err.stack || err.message || String(err));
    process.exit(1);
  });
}
