// usage: node shot.js <outPrefix> [evalFile]
const { chromium } = require('/app/node_modules/playwright-core');
const fs = require('fs');
(async () => {
  const b = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium-1255/chrome-linux64/chrome', args: ['--no-sandbox', '--use-gl=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
  const p = await b.newPage({ viewport: { width: +(process.env.VW || 1680), height: +(process.env.VH || 1000) } });
  const logs = [];
  p.on('console', m => { if (['error', 'warning'].includes(m.type())) logs.push(m.type() + ': ' + m.text().slice(0, 300)); });
  p.on('pageerror', e => logs.push('PAGEERROR: ' + String(e.stack || e).slice(0, 500)));
  await p.goto('http://127.0.0.1:18801/login', { waitUntil: 'domcontentloaded' });
  if (!process.env.NOLOGIN) console.log('login', await p.evaluate(() => fetch('/api/webapp/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'tester', password: 'uitest-pass-1' }) }).then(r => r.status)));
  await p.goto(process.env.URL || 'http://127.0.0.1:18801/graph', { waitUntil: 'domcontentloaded' });
  await p.waitForTimeout(5000);
  const steps = process.argv[3] ? require(process.argv[3]) : [{ name: 'default' }];
  for (const s of steps) {
    if (s.run) { try { const r = await p.evaluate(s.run); if (r !== undefined) console.log(s.name, '=>', JSON.stringify(r).slice(0, 3000)); } catch (e) { console.log('EVAL FAIL', s.name, e.message.slice(0, 400)); } }
    await p.waitForTimeout(s.wait || 800);
    if (!s.noshot) await p.screenshot({ path: `${process.argv[2]}-${s.name}.png` });
  }
  console.log(logs.slice(0, 25).join('\n'));
  await b.close();
})();
