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

const BRAND_URL = 'https://bfl.ai/brand';
const DEFAULT_BASE_URL = 'http://127.0.0.1:18802';

const KNOWN_BFL_ASSET_PATHS = [
  '/brand/logotype-black.svg',
  '/brand/logotype-white.svg',
  '/brand/symbol-black.svg',
  '/brand/symbol-white.svg',
  '/brand/logotype-black.png',
  '/brand/logotype-white.png',
  '/brand/symbol-black.png',
  '/brand/symbol-white.png',
  '/brand/clear-space.svg',
  '/brand/partnerships-001.svg',
  '/brand/partnerships-002.svg',
  '/brand/avoid/001.svg',
  '/brand/avoid/002.svg',
  '/brand/avoid/003.svg',
  '/brand/avoid/004.svg',
  '/brand/avoid/005.svg',
  '/brand/avoid/006.svg',
];

const BFL_BRAND_RULES = [
  'Black Forest Labs logotype is symbol plus wordmark; keep it black or white depending on the background.',
  'Use the standalone symbol only for small-scale applications where the full logo would become unreadable.',
  'Preserve clear space around the logo; use the symbol stroke thickness as the minimum spacing reference.',
  'Do not recolor the symbol, use secondary colors in the logo, add shadows/glows, distort proportions, or alter alignment.',
  'For partnerships, place Black Forest Labs on the left, partner on the right, align horizontally, balance visual scale, and use the same color for both marks.',
];

const DESIGN_CASES = [
  {
    id: 'flux-api-command-center',
    title: 'FLUX API Command Center Concepts',
    prompt: [
      'Design a new FLUX API command center direction for developers in the Black Forest Labs brand style.',
      'I want to compare a few plausible product approaches for observability, live generation operations, and model or billing control.',
      'Use the uploaded BFL material as brand reference, but make a new product surface rather than a brand-guideline recap.',
    ].join(' '),
    expectedArtifactType: 'board',
    expectedLayoutModes: ['options'],
    expectedSlotCanvas: true,
    minVariants: 2,
    mustMatch: [/flux/i, /api|dashboard|command center/i, /usage|queue|billing|model/i],
    mustNotMatch: [/brand compliance|approved usage|avoid examples/i],
  },
  {
    id: 'flux-creator-campaign-kit',
    title: 'FLUX Creator Campaign Kit',
    prompt: [
      'Create a launch system for a fictional FLUX.2 Max creator release in the Black Forest Labs brand style.',
      'It should be useful for creative review across campaign touchpoints, not just one finished graphic.',
      'The result should feel like new launch material rather than a repetition of the source brand page.',
    ].join(' '),
    expectedArtifactType: 'board',
    expectedLayoutModes: ['options', 'storyboard'],
    expectedSlotCanvas: true,
    minVariants: 3,
    mustMatch: [/flux\.?2|flux/i, /poster|social|email|badge|campaign/i],
    mustNotMatch: [/brand compliance|lockup options|clear space board/i],
  },
  {
    id: 'flux-ios-signup-states',
    title: 'FLUX iOS Signup State Board',
    prompt: [
      'Explore an iOS signup and onboarding experience for a FLUX model dashboard in the Black Forest Labs brand style.',
      'I need to review the flow visually, including early entry, account setup, verification, and the moment the user is ready to continue.',
      'This should be a design exploration, not a working app implementation.',
    ].join(' '),
    expectedArtifactType: 'board',
    expectedLayoutModes: ['states', 'storyboard'],
    expectedSlotCanvas: true,
    minStates: 3,
    mustMatch: [/welcome/i, /account|verify|verification/i, /ready/i],
  },
  {
    id: 'enterprise-model-monitor-states',
    title: 'Enterprise Model Monitor State Board',
    prompt: [
      'Design an enterprise model-monitoring product surface for Black Forest Labs customers.',
      'Make it reviewable as a set of operational situations: normal fleet health, an active incident, safety review work, and resolution reporting.',
      'Use the ingested BFL branding as constraints, but design a new operational UI rather than brand guideline material.',
    ].join(' '),
    expectedArtifactType: 'board',
    expectedLayoutModes: ['states', 'storyboard'],
    expectedSlotCanvas: true,
    minStates: 3,
    mustMatch: [/enterprise|model|monitor/i, /incident|safety|resolved|overview/i],
    mustNotMatch: [/brand compliance|approved usage|avoid examples/i],
  },
  {
    id: 'flux-investor-slide-deck',
    title: 'FLUX Investor Slide Deck Storyboard',
    prompt: [
      'Create an investor/product narrative direction for Black Forest Labs and FLUX model adoption.',
      'It should read like a pitch story that covers the opening, market shift, product architecture, customer proof, roadmap, and closing ask.',
      'Use the ingested BFL branding as constraints. This should be a new pitch design, not a brand guideline or clear-space board.',
    ].join(' '),
    expectedArtifactType: 'board',
    expectedLayoutModes: ['storyboard'],
    expectedSlotCanvas: true,
    minStates: 4,
    mustMatch: [/slide|deck|storyboard|pitch/i, /market|architecture|proof|roadmap|cta/i],
    mustNotMatch: [/brand compliance|approved usage|avoid examples|clear space board/i],
  },
  {
    id: 'bfl-partner-launch-system',
    title: 'BFL Partner Launch System',
    prompt: [
      'Design a co-marketing launch system for a fictional Black Forest Labs partner named Northstar Compute.',
      'It should help a marketing team review the announcement, webinar promotion, integration story, and co-branded lockup behavior.',
      'Use the uploaded partnership guidance as a constraint, but make new campaign material rather than a page explaining the guidelines.',
    ].join(' '),
    expectedArtifactType: 'board',
    expectedLayoutModes: ['options', 'storyboard'],
    expectedSlotCanvas: true,
    minVariants: 3,
    mustMatch: [/northstar|partner|co-?marketing|webinar|integration/i, /left|right|aligned|lockup|footer/i],
    mustNotMatch: [/brand compliance|approved usage|avoid examples|guideline page/i],
  },
  {
    id: 'flux-pricing-comparison-page',
    title: 'FLUX Pricing Comparison Page',
    prompt: [
      'Design a pricing and model-comparison experience for Black Forest Labs customers choosing between FLUX model tiers.',
      'Make the commercial decision path clear: plan choice, model capability comparison, and usage estimation all need to be understandable.',
      'Use the ingested BFL branding as a real brand input and design a new commercial web surface.',
    ].join(' '),
    expectedArtifactType: 'board',
    expectedLayoutModes: ['options', 'storyboard'],
    expectedSlotCanvas: true,
    minVariants: 3,
    mustMatch: [/pricing|plan|tier|comparison/i, /usage estimator|estimator|capability|model/i],
    mustNotMatch: [/brand compliance|approved usage|avoid examples|clear space/i],
  },
];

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
    caseTimeoutMs: Number(process.env.SPORE_DESIGN_EVAL_CASE_TIMEOUT_MS || 8 * 60 * 1000),
    brandUrl: process.env.SPORE_DESIGN_EVAL_BRAND_URL || BRAND_URL,
    maxAssets: Number(process.env.SPORE_DESIGN_EVAL_MAX_ASSETS || 17),
    caseFilter: '',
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
    else if (arg === '--case-timeout-ms') out.caseTimeoutMs = Number(argv[++i] || out.caseTimeoutMs);
    else if (arg === '--brand-url') out.brandUrl = argv[++i] || out.brandUrl;
    else if (arg === '--max-assets') out.maxAssets = Number(argv[++i] || out.maxAssets);
    else if (arg === '--case') out.caseFilter = argv[++i] || '';
    else if (arg === '--help' || arg === '-h') out.help = true;
  }
  return out;
}

function usage() {
  return [
    'Usage:',
    '  node tests/evals/spore-design-bfl-brand.eval.js [--offline]',
    '  node tests/evals/spore-design-bfl-brand.eval.js --live --base http://127.0.0.1:18802',
    '  node tests/evals/spore-design-bfl-brand.eval.js --live --username tester --password <password>',
    '',
    'Environment:',
    '  SPORE_DESIGN_EVAL_LIVE=1',
    '  SPORE_DESIGN_EVAL_URL=http://127.0.0.1:18802',
    '  SPORE_DESIGN_EVAL_COOKIE="spore_session=..."',
    '  SPORE_DESIGN_EVAL_BEARER="token"',
    '  SPORE_DESIGN_EVAL_USERNAME=devuser',
    '  SPORE_DESIGN_EVAL_PASSWORD=<password>',
    '  SPORE_DESIGN_EVAL_CASE_TIMEOUT_MS=480000',
  ].join('\n');
}

function makeReq(method, body) {
  const chunks = body == null ? [] : [JSON.stringify(body)];
  const req = Readable.from(chunks);
  req.method = method;
  req.headers = body == null ? {} : { 'content-type': 'application/json' };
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

async function invokePluginRoute(manager, method, urlPath, body = null, user = 'eval') {
  const route = manager.resolveWebRoute(method, urlPath);
  if (!route) throw new Error(`No plugin route for ${method} ${urlPath}`);
  const res = resCapture();
  await route.handler(makeReq(method, body), res, {
    urlPath,
    user,
    auth: { role: 'creator', username: user },
  });
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`${method} ${urlPath} failed: HTTP ${res.status} ${res.body}`);
  }
  const contentType = String(res.headers['Content-Type'] || res.headers['content-type'] || '');
  if (contentType.includes('application/json')) return JSON.parse(res.body || '{}');
  if (contentType.includes('application/x-ndjson')) return parseNdjson(res.body);
  return res.body;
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

function assetPublicUrl(slug, asset) {
  return `/files/design/projects/${encodeURIComponent(slug)}/${String(asset.path || '').split('/').map(encodeURIComponent).join('/')}`;
}

function findAsset(assets, pattern) {
  return assets.find(asset => pattern.test(asset.name || asset.path || '')) || null;
}

function artifactHtmlForCase(caseId, slug, assets) {
  const logotypeBlack = findAsset(assets, /logotype-black\.svg$/i) || findAsset(assets, /logotype-black/i) || assets[0];
  const logotypeWhite = findAsset(assets, /logotype-white\.svg$/i) || findAsset(assets, /logotype-white/i) || logotypeBlack;
  const symbolBlack = findAsset(assets, /symbol-black\.svg$/i) || findAsset(assets, /symbol-black/i) || logotypeBlack;
  const bflLogo = logotypeBlack ? assetPublicUrl(slug, logotypeBlack) : '';
  const bflLogoWhite = logotypeWhite ? assetPublicUrl(slug, logotypeWhite) : bflLogo;
  const bflSymbol = symbolBlack ? assetPublicUrl(slug, symbolBlack) : bflLogo;

  if (caseId === 'flux-api-command-center') {
    return {
      html: `
<main class="bfl-board">
  <header><img src="${bflLogo}" alt="Black Forest Labs logotype"><p>FLUX API command center concepts</p></header>
  <section class="options dashboard-options">
    ${[
        ['Usage analytics', 'Track requests, render minutes, cache hit rate, and model mix for every API key.', '38.2M', 'requests'],
        ['Live generation queue', 'Monitor active jobs, priority lanes, retry status, and image output progress.', '214', 'queued jobs'],
        ['Billing and model controls', 'Compare FLUX model spend, enforce budgets, and tune quality presets.', '$18.4K', 'monthly cap'],
      ].map(([title, body, value, label], idx) => `
    <article class="card dashboard-concept">
      <span class="eyebrow">Concept 0${idx + 1}</span>
      <img src="${idx === 1 ? bflSymbol : bflLogo}" alt="BFL brand asset">
      <h2>${title}</h2>
      <p>${body}</p>
      <div class="metric-row">
        <strong>${value}</strong>
        <small>${label}</small>
      </div>
      <div class="sparkline"><i></i><i></i><i></i><i></i><i></i></div>
    </article>`).join('')}
  </section>
</main>`,
      css: baseBflCss(),
    };
  }

  if (caseId === 'flux-creator-campaign-kit') {
    return {
      html: `
<main class="bfl-board">
  <header><img src="${bflLogo}" alt="Black Forest Labs logotype"><p>FLUX.2 Max creator campaign kit</p></header>
  <section class="options campaign-kit">
    ${[
        ['Launch poster', 'FLUX.2 Max', 'Frontier image generation for studio-scale creators.', 'Reserve demo'],
        ['Social card', 'Make the impossible visible', 'A square campaign asset for creator channels.', 'FLUX.2'],
        ['Email header', 'New model drop', 'A restrained announcement banner for product updates.', 'Read brief'],
        ['Event badge', 'Creator preview', 'A compact badge for launch streams and invite pages.', 'Access'],
      ].map(([kind, headline, body, action], idx) => `
    <article class="card artboard ${idx === 1 ? 'dark' : ''}">
      <span class="eyebrow">${kind} artboard</span>
      <img src="${idx === 1 ? bflLogoWhite : bflLogo}" alt="BFL logotype">
      <h2>${headline}</h2>
      <p>${body}</p>
      <button>${action}</button>
    </article>`).join('')}
  </section>
</main>`,
      css: baseBflCss() + '\n' + campaignCss(),
    };
  }

  if (caseId === 'flux-ios-signup-states') {
    return {
      html: `
<main class="bfl-board">
  <header><img src="${bflLogo}" alt="Black Forest Labs logotype"><p>FLUX dashboard signup states</p></header>
  <section class="states">
    ${[
        ['Welcome', 'Generate with FLUX.2 Max', 'Start creating'],
        ['Account', 'Work email and team identity', 'Continue'],
        ['Verification', 'Secure code confirmation', 'Verify'],
        ['Ready', 'Model workspace prepared', 'Open dashboard'],
      ].map(([title, body, action]) => `
    <article class="phone">
      <img src="${bflSymbol}" alt="BFL symbol">
      <h2>${title}</h2>
      <p>${body}</p>
      <button>${action}</button>
    </article>`).join('')}
  </section>
</main>`,
      css: baseBflCss() + '\n' + phoneCss(),
    };
  }

  if (caseId === 'enterprise-model-monitor-states') {
    return {
      html: `
<main class="bfl-board">
  <header><img src="${bflLogo}" alt="Black Forest Labs logotype"><p>Enterprise model monitor state board</p></header>
  <section class="states monitor-states">
    ${[
        ['Fleet overview', 'All FLUX model endpoints healthy across production regions.', '99.97%', 'uptime'],
        ['Live incident', 'Latency spike detected on image generation jobs in the priority lane.', 'P1', 'active'],
        ['Safety review', 'Queued samples require policy and provenance checks before release.', '42', 'reviews'],
        ['Resolved report', 'Incident closed with annotated timeline and customer-facing summary.', '18m', 'resolution'],
      ].map(([title, body, value, label], idx) => `
    <article class="card monitor-state state-card ${idx === 1 ? 'dark' : ''}">
      <span class="eyebrow">State 0${idx + 1}</span>
      <img src="${idx === 1 ? bflLogoWhite : bflSymbol}" alt="BFL brand asset">
      <h2>${title}</h2>
      <p>${body}</p>
      <div class="metric-row">
        <strong>${value}</strong>
        <small>${label}</small>
      </div>
      <ol>
        <li>Model signal</li>
        <li>Operator action</li>
        <li>Customer note</li>
      </ol>
    </article>`).join('')}
  </section>
</main>`,
      css: baseBflCss(),
    };
  }

  if (caseId === 'flux-investor-slide-deck') {
    return {
      html: `
<main class="bfl-board slide-storyboard">
  <header><img src="${bflLogo}" alt="Black Forest Labs logotype"><p>FLUX investor slide deck storyboard</p></header>
  <section class="slides">
    ${[
        ['Cover', 'FLUX adoption is becoming infrastructure.', 'Pitch deck · 2026'],
        ['Market shift', 'Generation workloads are moving from experiments to production pipelines.', 'Demand'],
        ['Product architecture', 'A model platform built around speed, control, and creative range.', 'System'],
        ['Customer proof', 'Teams need measurable quality, throughput, and brand-safe output.', 'Proof'],
        ['Roadmap', 'Higher fidelity, lower latency, and deeper workflow integration.', 'Next'],
        ['Closing CTA', 'Build the next generation of visual systems with FLUX.', 'Partner'],
      ].map(([label, headline, kicker], idx) => `
    <article class="slide-card">
      <span class="eyebrow">S${idx + 1} · ${label}</span>
      <img src="${idx === 0 || idx === 5 ? bflLogoWhite : bflSymbol}" alt="BFL brand asset">
      <h2>${headline}</h2>
      <p>${kicker}</p>
    </article>`).join('')}
  </section>
</main>`,
      css: baseBflCss() + '\n' + slideDeckCss(),
    };
  }

  if (caseId === 'bfl-partner-launch-system') {
    return {
      html: `
<main class="bfl-board partner-system">
  <header><img src="${bflLogo}" alt="Black Forest Labs logotype"><p>Northstar Compute partner launch system</p></header>
  <section class="partner-surfaces">
    ${[
        ['Partner announcement hero', 'Black Forest Labs and Northstar Compute accelerate production image generation.'],
        ['Joint webinar card', 'A developer session on scaling FLUX workloads with balanced GPU orchestration.'],
        ['Integration diagram', 'FLUX API requests route into Northstar managed inference lanes.'],
        ['Co-branded footer lockup', 'Black Forest Labs left, Northstar Compute right, same color and aligned.'],
      ].map(([title, body], idx) => `
    <article class="card partner-card ${idx === 0 ? 'dark' : ''}">
      <div class="partner-lockup">
        <img src="${idx === 0 ? bflLogoWhite : bflLogo}" alt="Black Forest Labs logo">
        <span></span>
        <strong>Northstar Compute</strong>
      </div>
      <span class="eyebrow">${title}</span>
      <h2>${title}</h2>
      <p>${body}</p>
    </article>`).join('')}
  </section>
</main>`,
      css: baseBflCss() + '\n' + partnerCss(),
    };
  }

  if (caseId === 'flux-pricing-comparison-page') {
    return {
      html: `
<main class="bfl-board pricing-page">
  <header><img src="${bflLogo}" alt="Black Forest Labs logotype"><p>FLUX pricing and model comparison</p></header>
  <section class="pricing-sections">
    <article class="card pricing-hero">
      <span class="eyebrow">Plan cards</span>
      <h2>Choose the FLUX tier that matches your production rhythm.</h2>
      <div class="plans"><b>Start</b><b>Scale</b><b>Enterprise</b></div>
    </article>
    <article class="card comparison">
      <span class="eyebrow">Model capability comparison</span>
      <h2>Speed, prompt control, output resolution, and compliance posture.</h2>
      <p>Compare FLUX Schnell, Dev, Pro, and Max for real customer buying decisions.</p>
    </article>
    <article class="card estimator dark">
      <img src="${bflLogoWhite}" alt="BFL logotype">
      <span class="eyebrow">Usage estimator</span>
      <h2>Estimate monthly image volume, concurrency, and spend before launch.</h2>
      <div class="metric-row"><strong>2.4M</strong><small>renders/mo</small></div>
    </article>
  </section>
</main>`,
      css: baseBflCss() + '\n' + pricingCss(),
    };
  }

  return artifactHtmlForCase('flux-api-command-center', slug, assets);
}

function baseBflCss() {
  return `
:root{color-scheme:light;--black:#050505;--white:#f8f8f4;--line:#d7d7d0;--muted:#66665e}
body{margin:0;background:var(--white);color:var(--black);font-family:Inter,Arial,sans-serif}
.bfl-board{min-height:100vh;padding:32px;box-sizing:border-box}
header{display:flex;align-items:center;justify-content:space-between;gap:24px;margin-bottom:24px;border-bottom:1px solid var(--line);padding-bottom:18px}
header img{width:min(260px,36vw);height:auto;display:block}
header p{margin:0;text-transform:uppercase;font:600 12px/1.2 ui-monospace,Menlo,monospace;color:var(--muted);letter-spacing:.08em}
.options,.states{display:grid;gap:16px}
.options{grid-template-columns:repeat(3,minmax(0,1fr))}
.campaign-kit,.monitor-states{grid-template-columns:repeat(4,minmax(0,1fr))}
.card{min-height:280px;border:1px solid var(--line);border-radius:8px;background:#fff;display:flex;flex-direction:column;justify-content:space-between;padding:20px;box-sizing:border-box}
.card.dark{background:var(--black);color:var(--white);border-color:#262626}
.card img{max-width:80%;height:auto}
.card h2,.hero h2{margin:16px 0 8px;font-size:28px;line-height:1}
.card p,.hero p{margin:0;color:inherit;opacity:.76;line-height:1.35}
.eyebrow{text-transform:uppercase;font:650 11px/1.2 ui-monospace,Menlo,monospace;color:inherit;opacity:.62;letter-spacing:.08em}
.dashboard-concept img,.monitor-state img{max-height:34px;object-fit:contain;object-position:left}
.metric-row{display:flex;align-items:end;justify-content:space-between;gap:16px;border-top:1px solid currentColor;padding-top:14px;margin-top:20px}
.metric-row strong{font-size:34px;line-height:1}
.metric-row small{text-transform:uppercase;font:650 11px/1.2 ui-monospace,Menlo,monospace;opacity:.6}
.sparkline{height:54px;display:flex;align-items:end;gap:8px;margin-top:18px}
.sparkline i{display:block;flex:1;background:currentColor;opacity:.18;border-radius:4px 4px 0 0}
.sparkline i:nth-child(1){height:28%}.sparkline i:nth-child(2){height:54%}.sparkline i:nth-child(3){height:42%}.sparkline i:nth-child(4){height:76%}.sparkline i:nth-child(5){height:62%}
.monitor-state ol{margin:18px 0 0;padding-left:18px;color:inherit;opacity:.72;line-height:1.5}
.hero{min-height:380px}
.hero button,.phone button,.artboard button{border:1px solid currentColor;border-radius:999px;background:transparent;color:inherit;padding:11px 16px;font-weight:650;width:max-content}
@media (max-width:1100px){.campaign-kit,.monitor-states{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media (max-width:900px){.options,.campaign-kit,.monitor-states,.states{grid-template-columns:1fr}.bfl-board{padding:18px}header{align-items:flex-start;flex-direction:column}}
	`;
}

function campaignCss() {
  return `
.campaign-kit{grid-template-columns:1.2fr 1fr 1.4fr .8fr;align-items:stretch}
.artboard{min-height:360px}
.artboard h2{font-size:clamp(30px,4vw,56px);line-height:.95}
.artboard:nth-child(2){aspect-ratio:1/1}
.artboard:nth-child(3){min-height:240px}
.artboard:nth-child(4){min-height:240px;justify-content:center;text-align:center}
.artboard:nth-child(4) img{margin:0 auto 24px;max-width:70%}
@media (max-width:1100px){.campaign-kit{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media (max-width:700px){.campaign-kit{grid-template-columns:1fr}}
`;
}

function phoneCss() {
  return `
.states{grid-template-columns:repeat(4,minmax(180px,1fr));align-items:start}
.phone{aspect-ratio:9/19;border:1px solid #d7d7d0;border-radius:34px;background:#fff;padding:22px;box-sizing:border-box;display:flex;flex-direction:column;justify-content:space-between;box-shadow:inset 0 0 0 8px #f3f3ef}
.phone img{width:52px;height:auto}
.phone h2{font-size:30px;margin:80px 0 0;line-height:1}
.phone p{color:#66665e;line-height:1.35}
`;
}

function slideDeckCss() {
  return `
.slide-storyboard .slides{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:18px}
.slide-card{aspect-ratio:16/9;border-radius:8px;border:1px solid #202020;background:#050505;color:#f8f8f4;padding:28px;box-sizing:border-box;display:flex;flex-direction:column;justify-content:space-between;overflow:hidden}
.slide-card:nth-child(even){background:#fff;color:#050505;border-color:#d7d7d0}
.slide-card img{max-width:220px;max-height:44px;object-fit:contain;object-position:left}
.slide-card h2{font-size:clamp(28px,4vw,58px);line-height:.95;letter-spacing:-.05em;margin:32px 0 0;max-width:720px}
.slide-card p{margin:0;opacity:.62;text-transform:uppercase;font:650 11px/1.2 ui-monospace,Menlo,monospace;letter-spacing:.08em}
@media (max-width:900px){.slide-storyboard .slides{grid-template-columns:1fr}}
`;
}

function partnerCss() {
  return `
.partner-surfaces{display:grid;grid-template-columns:1.2fr 1fr;gap:16px}
.partner-card{min-height:300px}
.partner-lockup{display:flex;align-items:center;gap:18px;color:inherit}
.partner-lockup img{width:210px;max-height:42px;object-fit:contain;object-position:left}
.partner-lockup span{width:1px;height:34px;background:currentColor;opacity:.32}
.partner-lockup strong{font-size:20px;letter-spacing:-.03em}
.partner-card h2{font-size:clamp(28px,3vw,46px)}
@media (max-width:900px){.partner-surfaces{grid-template-columns:1fr}.partner-lockup{flex-wrap:wrap}}
`;
}

function pricingCss() {
  return `
.pricing-sections{display:grid;grid-template-columns:1.2fr 1fr;gap:16px}
.pricing-hero{grid-row:span 2;min-height:520px}
.pricing-hero h2{font-size:clamp(38px,5vw,72px);line-height:.92}
.plans{display:grid;grid-template-columns:repeat(3,1fr);gap:10px}
.plans b{border:1px solid currentColor;border-radius:8px;padding:18px;text-align:center}
.comparison,.estimator{min-height:250px}
@media (max-width:900px){.pricing-sections{grid-template-columns:1fr}.pricing-hero{grid-row:auto;min-height:360px}.plans{grid-template-columns:1fr}}
`;
}

function scriptedSlotsForCase(caseId, slug, assets) {
  const logo = assetPublicUrl(slug, assets.find(asset => /logotype-black\.svg/i.test(asset.name)) || assets[0] || {});
  const logoWhite = assetPublicUrl(slug, assets.find(asset => /logotype-white\.svg/i.test(asset.name)) || assets[1] || assets[0] || {});
  const symbol = assetPublicUrl(slug, assets.find(asset => /symbol-black\.svg/i.test(asset.name)) || assets[2] || assets[0] || {});
  const symbolWhite = assetPublicUrl(slug, assets.find(asset => /symbol-white\.svg/i.test(asset.name)) || assets[3] || assets[0] || {});
  const img = (src, cls = 'mark') => `<img class="${cls}" src="${src}" alt="Black Forest Labs brand asset">`;
  const css = `
.eval-board{box-sizing:border-box;width:100%;height:100%;font-family:Inter,Arial,sans-serif;background:#f7f4eb;color:#111;padding:56px;display:grid;align-content:space-between;gap:26px;overflow:hidden}
.eval-board.dark{background:#090908;color:#f7f4eb}.eval-board *{box-sizing:border-box}.eval-board img.mark{width:150px;max-height:42px;object-fit:contain}.eval-board img.symbol{width:56px;height:56px;object-fit:contain}
.eval-board .eyebrow{font-size:18px;text-transform:uppercase;letter-spacing:.12em;color:#6c685f}.eval-board.dark .eyebrow{color:#c8c0b4}.eval-board h2{margin:0;font-size:68px;line-height:.9;letter-spacing:-.04em}.eval-board p{margin:0;font-size:24px;line-height:1.25;max-width:780px}.eval-board .metric{font-size:80px;font-weight:800;letter-spacing:-.05em}.eval-board .row{display:flex;align-items:center;justify-content:space-between;gap:24px}.eval-board .bars{display:grid;gap:12px}.eval-board .bars i{display:block;height:18px;background:currentColor;border-radius:999px}.eval-board .lockup{display:flex;align-items:center;gap:28px}.eval-board .lockup span{width:1px;height:54px;background:currentColor;opacity:.45}.eval-board .lockup strong{font-size:34px}`;
  const slot = (id, title, html, aspectRatio = '16 / 9') => ({ id, title, aspectRatio, html });
  if (caseId === 'flux-api-command-center') {
    return {
      css,
      slots: [
        slot('A1', 'Usage analytics', `<section class="eval-board">${img(logo)}<div><span class="eyebrow">FLUX API usage analytics</span><h2>Generation volume, latency, spend.</h2><p>Developer dashboard concept for API observability and model demand.</p></div><div class="bars"><i style="width:92%"></i><i style="width:64%"></i><i style="width:48%"></i></div></section>`),
        slot('A2', 'Live generation queue', `<section class="eval-board dark">${img(symbolWhite, 'symbol')}<div><span class="eyebrow">Live generation queue</span><h2>Jobs, workers, previews, interventions.</h2><p>Operational command center for active FLUX image work.</p></div><div class="metric">243</div></section>`),
        slot('A3', 'Billing + model controls', `<section class="eval-board">${img(logo)}<div><span class="eyebrow">Billing and model controls</span><h2>Budgets, tiers, limits, access.</h2><p>Commercial control surface for teams choosing and governing models.</p></div></section>`),
      ],
    };
  }
  if (caseId === 'flux-creator-campaign-kit') {
    return {
      css,
      slots: [
        slot('A1', 'Launch poster', `<section class="eval-board dark">${img(logoWhite)}<div><span class="eyebrow">Launch poster</span><h2>FLUX.2 Max for creators.</h2><p>High-impact campaign artboard for the release moment.</p></div></section>`, '4 / 5'),
        slot('A2', 'Social card', `<section class="eval-board">${img(logo)}<div><span class="eyebrow">Social card</span><h2>Make it Max.</h2><p>Square launch asset for creator channels.</p></div></section>`, '1 / 1'),
        slot('A3', 'Email header', `<section class="eval-board dark">${img(symbolWhite, 'symbol')}<div><span class="eyebrow">Email header</span><h2>New model drop.</h2><p>Wide announcement header for product updates.</p></div></section>`, '16 / 7'),
        slot('A4', 'Event badge', `<section class="eval-board">${img(symbol, 'symbol')}<div><span class="eyebrow">Event badge</span><h2>Creator access.</h2><p>Badge direction for streams and invite pages.</p></div></section>`, '3 / 4'),
      ],
    };
  }
  if (caseId === 'flux-ios-signup-states') {
    return {
      css,
      slots: [
        slot('S1', 'Welcome', `<section class="eval-board dark">${img(symbolWhite, 'symbol')}<div><span class="eyebrow">Welcome</span><h2>Generate with more control.</h2><p>Entry state for FLUX dashboard onboarding.</p></div></section>`, '9 / 16'),
        slot('S2', 'Account', `<section class="eval-board">${img(logo)}<div><span class="eyebrow">Account setup</span><h2>Build your model workspace.</h2><p>Work email, team identity, and plan intent.</p></div></section>`, '9 / 16'),
        slot('S3', 'Verification', `<section class="eval-board">${img(symbol, 'symbol')}<div><span class="eyebrow">Verification</span><h2>Confirm dashboard access.</h2><p>Secure code confirmation state.</p></div></section>`, '9 / 16'),
        slot('S4', 'Ready', `<section class="eval-board">${img(logo)}<div><span class="eyebrow">Ready</span><h2>Your FLUX dashboard is live.</h2><p>Completion state with usage and model availability.</p></div></section>`, '9 / 16'),
      ],
    };
  }
  if (caseId === 'enterprise-model-monitor-states') {
    return {
      css,
      slots: [
        slot('S1', 'Fleet overview', `<section class="eval-board">${img(logo)}<div><span class="eyebrow">Fleet overview</span><h2>All customer models within guardrails.</h2><p>Normal model-monitor state for production endpoints.</p></div></section>`, '16 / 10'),
        slot('S2', 'Live incident', `<section class="eval-board dark">${img(logoWhite)}<div><span class="eyebrow">Live incident</span><h2>Safety signal requires containment.</h2><p>Incident response state for operators.</p></div><div class="metric">P1</div></section>`, '16 / 10'),
        slot('S3', 'Safety review', `<section class="eval-board">${img(symbol, 'symbol')}<div><span class="eyebrow">Safety review</span><h2>Flagged generations await decision.</h2><p>Policy evidence and escalation surface.</p></div></section>`, '16 / 10'),
        slot('S4', 'Resolved report', `<section class="eval-board dark">${img(symbolWhite, 'symbol')}<div><span class="eyebrow">Resolved report</span><h2>Customer summary ready.</h2><p>Resolution timeline and exportable report.</p></div></section>`, '16 / 10'),
      ],
    };
  }
  if (caseId === 'flux-investor-slide-deck') {
    return {
      css,
      slots: [
        ['Cover', 'FLUX adoption is becoming infrastructure.'],
        ['Market shift', 'Generation workloads are moving into production.'],
        ['Product architecture', 'Speed, control, and creative range in one platform.'],
        ['Customer proof', 'Teams need quality, throughput, and brand-safe output.'],
        ['Roadmap', 'Higher fidelity, lower latency, deeper workflow integration.'],
        ['Closing CTA', 'Build the next generation of visual systems with FLUX.'],
      ].map(([title, headline], idx) => slot(`S${idx + 1}`, title, `<section class="eval-board ${idx === 0 || idx === 5 ? 'dark' : ''}">${img(idx === 0 || idx === 5 ? logoWhite : symbol, idx === 0 || idx === 5 ? 'mark' : 'symbol')}<div><span class="eyebrow">Pitch deck · ${title}</span><h2>${headline}</h2><p>Investor/product narrative slide for Black Forest Labs.</p></div></section>`, '16 / 9')),
    };
  }
  if (caseId === 'bfl-partner-launch-system') {
    return {
      css,
      slots: [
        slot('A1', 'Partner announcement hero', `<section class="eval-board dark"><div class="lockup">${img(logoWhite)}<span></span><strong>Northstar Compute</strong></div><div><span class="eyebrow">Partner announcement</span><h2>Production FLUX workloads, accelerated.</h2><p>Black Forest Labs left, partner right, aligned and balanced.</p></div></section>`),
        slot('A2', 'Joint webinar card', `<section class="eval-board"><div class="lockup">${img(logo)}<span></span><strong>Northstar Compute</strong></div><div><span class="eyebrow">Webinar</span><h2>Scale image generation with Northstar Compute.</h2><p>Co-marketing webinar promotion.</p></div></section>`),
        slot('A3', 'Integration diagram', `<section class="eval-board"><div class="lockup">${img(logo)}<span></span><strong>Northstar Compute</strong></div><div><span class="eyebrow">Integration</span><h2>FLUX API requests route into managed inference lanes.</h2><p>Diagram direction for the launch system.</p></div></section>`),
        slot('A4', 'Footer lockup', `<section class="eval-board"><div class="lockup">${img(logo)}<span></span><strong>Northstar Compute</strong></div><div><span class="eyebrow">Co-branded footer lockup</span><h2>Same color, horizontal alignment, balanced scale.</h2><p>Reusable footer behavior for campaign surfaces.</p></div></section>`),
      ],
    };
  }
  return {
    css,
    slots: [
      slot('A1', 'Plan cards', `<section class="eval-board">${img(logo)}<div><span class="eyebrow">Pricing plan cards</span><h2>Choose the FLUX tier for your production rhythm.</h2><p>Start, Scale, and Enterprise commercial options.</p></div></section>`),
      slot('A2', 'Capability comparison', `<section class="eval-board"><div><span class="eyebrow">Model capability comparison</span><h2>Speed, prompt control, resolution, compliance.</h2><p>Compare FLUX tiers for customer buying decisions.</p></div></section>`),
      slot('A3', 'Usage estimator', `<section class="eval-board dark">${img(logoWhite)}<div><span class="eyebrow">Usage estimator</span><h2>Estimate volume, concurrency, and spend.</h2><p>Commercial web surface for model tier planning.</p></div><div class="metric">2.4M</div></section>`),
    ],
  };
}

async function scriptedDesignTurn(manager, opts) {
  const slug = opts.designContext?.projectSlug;
  if (!slug) throw new Error('scripted design turn missing project slug');
  const bundle = await invokePluginRoute(manager, 'GET', routePath(`/projects/${slug}`));
  const assets = bundle.assets || [];
  const contentLower = String(opts.content || '').toLowerCase();
  const matched = DESIGN_CASES.find(c => contentLower.includes(c.id.toLowerCase())) ||
    DESIGN_CASES.find(c => contentLower.includes(c.title.toLowerCase())) ||
    DESIGN_CASES.find(c => contentLower.includes(c.id.split('-').slice(0, 2).join(' '))) ||
    DESIGN_CASES.find(c => /api|command center|dashboard|usage|queue|billing/.test(contentLower) && c.id === 'flux-api-command-center') ||
    DESIGN_CASES.find(c => /campaign|poster|social|email|badge|creator/.test(contentLower) && c.id === 'flux-creator-campaign-kit') ||
    DESIGN_CASES.find(c => contentLower.includes('signup') && c.id === 'flux-ios-signup-states') ||
    DESIGN_CASES.find(c => /enterprise|monitor|incident|safety|resolved/.test(contentLower) && c.id === 'enterprise-model-monitor-states') ||
    DESIGN_CASES.find(c => /investor|slide|deck|storyboard|roadmap/.test(contentLower) && c.id === 'flux-investor-slide-deck') ||
    DESIGN_CASES.find(c => /partner|northstar|co-?marketing|webinar|integration/.test(contentLower) && c.id === 'bfl-partner-launch-system') ||
    DESIGN_CASES.find(c => /pricing|plan|tier|comparison|estimator/.test(contentLower) && c.id === 'flux-pricing-comparison-page') ||
    DESIGN_CASES[0];
  const ctx = {
    platform: 'web',
    memoryEnvelope: opts.memoryEnvelope,
    designContext: opts.designContext,
  };
  const sourceAssetIds = assets.filter(a => a.kind === 'image').slice(0, 8).map(a => a.id);
  for (const assetId of sourceAssetIds.slice(0, 3)) {
    await manager.executePluginTool('inspect_design_asset', { assetId }, ctx);
  }
  const content = scriptedSlotsForCase(matched.id, slug, assets);
  const renderedSourceAssetIds = sourceAssetIds.filter(assetId => {
    const asset = assets.find(item => item.id === assetId);
    if (!asset) return false;
    const url = assetPublicUrl(slug, asset);
    return content.slots.some(slot => String(slot.html || '').includes(url));
  });
  const slots = content.slots.map(slot => ({
    ...slot,
    sourceAssetIds: renderedSourceAssetIds.filter(assetId => {
      const asset = assets.find(item => item.id === assetId);
      return asset && String(slot.html || '').includes(assetPublicUrl(slug, asset));
    }),
  }));
  await manager.executePluginTool('patch_design_board', {
    projectSlug: slug,
    title: matched.title,
    summary: `Automated eval artifact for ${matched.id}`,
    artifactType: matched.expectedArtifactType,
    layoutMode: matched.expectedLayoutModes[0],
    stateCount: matched.minStates || undefined,
    variantCount: matched.minVariants || undefined,
    sourceAssetIds: renderedSourceAssetIds,
    slots,
    css: content.css,
    js: '',
  }, ctx);
  return {
    text: `Created ${matched.title} as a previewable design board.`,
    usage: { input_tokens: 1, output_tokens: 1 },
    toolUsage: { inspect_design_asset: Math.min(3, sourceAssetIds.length), patch_design_board: 1 },
  };
}

async function createInProcessClient() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spore-design-bfl-eval-'));
  const config = {
    dataDir: dir,
    workspacePath: path.join(dir, 'workspace'),
    graphDbPath: path.join(dir, 'graph.db'),
    agentId: 'spore',
    displayName: 'Spore',
    imageVlmModel: 'eval-image-vlm',
    videoVlmModel: 'eval-video-vlm',
    audioVlmModel: 'eval-audio-vlm',
  };
  const registry = new GraphRegistry(dir, config, logger());
  registry.init();
  const manager = new PluginManager(config, logger());
  manager.plugins.set('spore-design', {
    manifest: { id: 'spore-design', version: '0.1.0', kind: 'app' },
    path: path.join(__dirname, '..', '..', 'plugins', 'spore-design'),
    registerFn: registerSporeDesign,
    instance: null,
  });
  const tools = {
    _graphRegistry: registry,
    async executeTool(name, input) {
      if (name === 'analyze_image' || name === 'analyze_media') {
        return {
          kind: 'image',
          model: 'eval-image-vlm',
          path: input?.path || '',
          mediaType: 'image/png',
          analysis: [
            'Visual summary: Black Forest Labs brand asset with severe black/white palette, exact logo/symbol usage constraints, and geometric minimalism.',
            'Use the uploaded asset URL directly for logotypes, symbols, partnership marks, and clear-space references.',
            'Do not recolor, distort, add shadows, add glows, or replace the mark with an approximation.',
          ].join(' '),
          tokens_used: { input: 1, output: 1 },
        };
      }
      return { error: `Offline eval tool stub does not implement ${name}` };
    },
    _jobQueue: {
      async submitAgentTurn(opts) {
        return scriptedDesignTurn(manager, opts);
      },
    },
  };
  await manager.initAll({
    config,
    log: logger(),
    graph: { _graphRegistry: registry },
    tools,
  });
  return {
    kind: 'offline',
    dir,
    async json(method, pathname, body) {
      return invokePluginRoute(manager, method, routePath(pathname), body);
    },
    async createProject(body) {
      return this.json('POST', '/projects', body);
    },
    async uploadAssets(slug, files) {
      return this.json('POST', `/projects/${slug}/assets`, { files });
    },
    async saveDesignSystem(slug, designSystem) {
      return this.json('POST', `/projects/${slug}/design-system`, designSystem);
    },
    async getProject(slug) {
      return this.json('GET', `/projects/${slug}`);
    },
    async chat(slug, content) {
      const events = await invokePluginRoute(manager, 'POST', routePath(`/projects/${slug}/chat`), { content, stream: true });
      return events.find(e => e.type === 'done');
    },
    async preview(slug, artifactId, versionId) {
      return invokePluginRoute(manager, 'GET', routePath(`/projects/${slug}/artifacts/${artifactId}/versions/${versionId}/preview`));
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
    if (!setCookies.length && combined) {
      setCookies = combined.split(/,(?=\s*[^;,=]+=[^;,]+)/g);
    }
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
    if (!res.ok) {
      const authHint = res.status === 401
        ? ' Credential login failed or is not configured; set SPORE_DESIGN_EVAL_COOKIE or SPORE_DESIGN_EVAL_BEARER for the live app.'
        : '';
      throw new Error(`${method} ${pathname} failed: HTTP ${res.status} ${text}${authHint}`);
    }
    const contentType = res.headers.get('content-type') || '';
    if (contentType.includes('application/json')) return JSON.parse(text || '{}');
    if (contentType.includes('application/x-ndjson')) return parseNdjson(text);
    return text;
  }

  createProject(body) { return this.request('POST', '/projects', body); }
  uploadAssets(slug, files) { return this.request('POST', `/projects/${slug}/assets`, { files }); }
  saveDesignSystem(slug, designSystem) { return this.request('POST', `/projects/${slug}/design-system`, designSystem); }
  getProject(slug) { return this.request('GET', `/projects/${slug}`); }
  preview(slug, artifactId, versionId) {
    return this.request('GET', `/projects/${slug}/artifacts/${artifactId}/versions/${versionId}/preview`);
  }
  async chat(slug, content, opts = {}) {
    const events = await this.request('POST', `/projects/${slug}/chat`, { content, stream: true }, opts);
    return events.find(e => e.type === 'done');
  }
}

function absoluteUrl(base, maybeRelative) {
  return new URL(maybeRelative, base).href;
}

function extractBrandAssetUrls(html, brandUrl, maxAssets) {
  const found = new Map();
  for (const rel of KNOWN_BFL_ASSET_PATHS) found.set(absoluteUrl(brandUrl, rel), rel);
  const patterns = [
    /["'](\/brand\/[^"'\\]+\.(?:svg|png))["']/gi,
    /\\"(\/brand\/[^"\\]+\.(?:svg|png))\\"/gi,
  ];
  for (const regex of patterns) {
    let match;
    while ((match = regex.exec(html)) !== null) {
      const rel = match[1].replace(/\\u002F/g, '/');
      found.set(absoluteUrl(brandUrl, rel), rel);
    }
  }
  return Array.from(found.entries())
    .map(([url, rel]) => ({ url, rel }))
    .filter(item => /\.(svg|png)$/i.test(item.rel))
    .slice(0, maxAssets);
}

function mimeTypeForName(name, contentType = '') {
  if (/\.svg$/i.test(name)) return 'image/svg+xml';
  if (/\.png$/i.test(name)) return 'image/png';
  if (/\.md$/i.test(name)) return 'text/markdown';
  return contentType.split(';')[0] || 'application/octet-stream';
}

function fileNameForBrandAsset(rel) {
  return `bfl-${String(rel || 'asset').replace(/^\/?brand\/?/, '').replace(/[^a-zA-Z0-9._-]+/g, '-')}`;
}

async function fetchText(url) {
  const res = await fetch(url, { headers: { 'user-agent': 'spore-design-eval/1.0' } });
  if (!res.ok) throw new Error(`Fetch failed for ${url}: HTTP ${res.status}`);
  return res.text();
}

async function fetchAsset(url, rel) {
  const res = await fetch(url, { headers: { 'user-agent': 'spore-design-eval/1.0' } });
  if (!res.ok) throw new Error(`Asset fetch failed for ${url}: HTTP ${res.status}`);
  const buffer = Buffer.from(await res.arrayBuffer());
  return {
    name: fileNameForBrandAsset(rel),
    mimeType: mimeTypeForName(rel, res.headers.get('content-type') || ''),
    notes: `Fetched from ${url}`,
    data: buffer.toString('base64'),
  };
}

async function loadBflBrandFixture(brandUrl, maxAssets) {
  const html = await fetchText(brandUrl);
  const assetRefs = extractBrandAssetUrls(html, brandUrl, maxAssets);
  const imageFiles = [];
  for (const asset of assetRefs) {
    imageFiles.push(await fetchAsset(asset.url, asset.rel));
  }
  const guidelines = [
    '# Black Forest Labs Brand Eval Ingest',
    '',
    `Source: ${brandUrl}`,
    '',
    'Rules:',
    ...BFL_BRAND_RULES.map(rule => `- ${rule}`),
  ].join('\n');
  return {
    sourceUrl: brandUrl,
    files: [
      {
        name: 'bfl-brand-guidelines.md',
        mimeType: 'text/markdown',
        notes: `Brand rules distilled from ${brandUrl}`,
        data: Buffer.from(guidelines).toString('base64'),
      },
      ...imageFiles,
    ],
    designSystem: {
      tokens: {
        brand: 'Black Forest Labs',
        logoPrimaryColors: ['black', 'white'],
        imageAssetCount: imageFiles.length,
        sourceUrl: brandUrl,
      },
      rules: BFL_BRAND_RULES,
    },
  };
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

function countBoardMarkers(html) {
  const text = String(html || '');
  return (text.match(/\b(option|variant|state|step|artboard|screen|card|phone)\b/gi) || []).length;
}

function isPreviewableMarkup(html) {
  return /<!doctype html|<html[\s>]|<body[\s>]|<(main|section|div|article|svg|canvas)\b/i.test(String(html || ''));
}

async function validateCase(client, slug, testCase, done, beforeKeys) {
  assert.ok(done, `${testCase.id}: chat did not return a done event`);
  assert.ok(done.project, `${testCase.id}: done event missing project bundle`);
  const latest = newestArtifactVersion(done.project, beforeKeys);
  assert.ok(latest, `${testCase.id}: no new artifact version was created`);

  const { artifact, version } = latest;
  const html = `${version.html || ''}\n${version.css || ''}\n${version.js || ''}`;
  const versionMetadata = version.metadata || {};
  assert.equal(artifact.artifactType, testCase.expectedArtifactType, `${testCase.id}: wrong artifactType`);
  assert.ok(testCase.expectedLayoutModes.includes(artifact.layoutMode), `${testCase.id}: wrong layoutMode ${artifact.layoutMode}`);
  if (testCase.expectedSlotCanvas) {
    assert.equal((versionMetadata.engine || artifact.metadata?.engine), 'grapesjs', `${testCase.id}: expected GrapesJS board output`);
    assert.match(html, /spore-grapes-board/, `${testCase.id}: Grapes board wrapper missing from artifact HTML`);
  }
  assert.ok((artifact.sourceAssetIds || []).length > 0, `${testCase.id}: artifact did not link sourceAssetIds`);
  const sourceAssetIds = new Set(artifact.sourceAssetIds || []);
  const sourceAssetUrls = (done.project.assets || [])
    .filter(asset => sourceAssetIds.has(asset.id))
    .map(asset => assetPublicUrl(slug, asset));
  assert.ok(sourceAssetUrls.some(url => html.includes(url)),
    `${testCase.id}: artifact linked sourceAssetIds but did not render any uploaded asset URL`);
  assert.ok(isPreviewableMarkup(html), `${testCase.id}: artifact is not previewable HTML/SVG`);
  assert.doesNotMatch(done.text || '', /!\[[^\]]*]\(/, `${testCase.id}: assistant returned markdown images in chat`);
  assert.notEqual(artifact.artifactType, 'prototype', `${testCase.id}: defaulted to prototype instead of design board`);

  if (testCase.minStates) {
    assert.ok(Number(artifact.stateCount || 0) >= testCase.minStates || countBoardMarkers(html) >= testCase.minStates,
      `${testCase.id}: expected at least ${testCase.minStates} visible states`);
  }
  if (testCase.minVariants) {
    assert.ok(Number(artifact.variantCount || 0) >= testCase.minVariants || countBoardMarkers(html) >= testCase.minVariants,
      `${testCase.id}: expected at least ${testCase.minVariants} visible variants/options`);
  }
  for (const regex of testCase.mustMatch || []) {
    assert.match(`${html}\n${done.text || ''}`, regex, `${testCase.id}: missing expected brand/design content ${regex}`);
  }
  for (const regex of testCase.mustNotMatch || []) {
    assert.doesNotMatch(html, regex, `${testCase.id}: artifact matched forbidden content ${regex}`);
  }

  const preview = await client.preview(slug, artifact.id, version.id);
  assert.match(preview, /<!doctype html|<html|<main/i, `${testCase.id}: preview endpoint did not return HTML`);
  return {
    id: testCase.id,
    artifactId: artifact.id,
    versionId: version.id,
    artifactType: artifact.artifactType,
    layoutMode: artifact.layoutMode,
    stateCount: artifact.stateCount || null,
    variantCount: artifact.variantCount || null,
    sourceAssetCount: (artifact.sourceAssetIds || []).length,
  };
}

async function runEval(args) {
  const client = args.live
    ? new LiveDesignClient(args)
    : await createInProcessClient();
  const fixture = await loadBflBrandFixture(args.brandUrl, args.maxAssets);
  const cases = args.caseFilter
    ? DESIGN_CASES.filter(item => item.id === args.caseFilter || item.title.toLowerCase().includes(args.caseFilter.toLowerCase()))
    : DESIGN_CASES;
  if (!cases.length) throw new Error(`No eval cases matched ${args.caseFilter}`);

  const created = await client.createProject({
    name: `BFL Brand Eval ${new Date().toISOString()}`,
    brief: [
      'Create new design work informed by the uploaded Black Forest Labs brand constraints.',
      'Use the source material as reference; do not regurgitate the brand guideline page.',
    ].join(' '),
    aspirations: 'Evaluate whether Spore Design can reason from uploaded brand material into useful new design artifacts.',
  });
  const slug = created.project.slug;
  const upload = await client.uploadAssets(slug, fixture.files);
  await client.saveDesignSystem(slug, fixture.designSystem);

  const imageAssets = (upload.assets || []).filter(asset => asset.kind === 'image');
  assert.ok(imageAssets.length >= Math.min(4, args.maxAssets), `Expected BFL image assets to be ingested; got ${imageAssets.length}`);

  const results = [];
  let bundle = await client.getProject(slug);
  let beforeKeys = artifactVersionKeys(bundle);
  for (const testCase of cases) {
    const prompt = [
      `Eval case: ${testCase.id}.`,
      testCase.prompt,
    ].join('\n');
    const startedAt = Date.now();
    const done = await client.chat(slug, prompt, { timeoutMs: args.caseTimeoutMs });
    results.push(await validateCase(client, slug, testCase, done, beforeKeys));
    results[results.length - 1].durationMs = Date.now() - startedAt;
    bundle = done.project;
    beforeKeys = artifactVersionKeys(bundle);
  }

  return {
    mode: client.kind,
    projectSlug: slug,
    brandUrl: fixture.sourceUrl,
    uploadedAssets: upload.assets?.length || 0,
    uploadedImageAssets: imageAssets.length,
    cases: results,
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
  DESIGN_CASES,
  BFL_BRAND_RULES,
  extractBrandAssetUrls,
  loadBflBrandFixture,
  runEval,
};
