// lumina-backdrop.js — the Lumina optics for pages that do not load the full shell
// (sign-in, first-run setup): the fluted-glass prism backdrop on <canvas data-lumina-prism>
// and the refracted six-stem crystal mark on every <canvas data-lumina-mark>, the same
// mark the new-chat screen shows. Needs lumina-shaders.js. Without WebGL the prism is
// hidden and each mark canvas is left to its flat SVG fallback (data-lumina-mark-fallback).
(() => {
  'use strict';
  const S = window.LUMINA_SHADERS || {};
  const VERT = 'attribute vec2 a_pos; void main() { gl_Position = vec4(a_pos, 0.0, 1.0); }';
  const mobileMQ = window.matchMedia('(max-width: 639px), (max-width: 768px) and (max-aspect-ratio: 3/4)');

  function buildProgram(canvas, frag, names) {
    if (!canvas || !frag) return null;
    let gl = null;
    try { gl = canvas.getContext('webgl', { alpha: true, premultipliedAlpha: false, antialias: true, powerPreference: 'low-power' }); } catch { gl = null; }
    if (!gl || gl.isContextLost()) return null;
    const compile = (type, src) => { const sh = gl.createShader(type); gl.shaderSource(sh, src); gl.compileShader(sh); return gl.getShaderParameter(sh, gl.COMPILE_STATUS) ? sh : null; };
    const vs = compile(gl.VERTEX_SHADER, VERT), fs = compile(gl.FRAGMENT_SHADER, frag);
    if (!vs || !fs) return null;
    const prog = gl.createProgram();
    gl.attachShader(prog, vs); gl.attachShader(prog, fs); gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) return null;
    gl.useProgram(prog);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(prog, 'a_pos');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    const u = {};
    for (const n of names) u[n] = gl.getUniformLocation(prog, n);
    return { gl, u, canvas, lost: false };
  }
  const fit = (p, maxDpr) => {
    const dpr = Math.min(devicePixelRatio || 1, maxDpr);
    const w = Math.max(1, Math.round(p.canvas.clientWidth * dpr)), h = Math.max(1, Math.round(p.canvas.clientHeight * dpr));
    if (p.canvas.width !== w || p.canvas.height !== h) { p.canvas.width = w; p.canvas.height = h; p.gl.viewport(0, 0, w, h); }
    return [w, h];
  };
  const visible = (canvas) => canvas && canvas.isConnected && canvas.getClientRects().length > 0;
  const inHiddenOnboarding = (canvas) => {
    const ob = canvas?.closest?.('#onboarding-overlay');
    return !!(ob && ob.classList.contains('hidden'));
  };
  const disposeProgram = (p) => {
    if (!p?.gl) return;
    try { p.gl.getExtension('WEBGL_lose_context')?.loseContext(); } catch {}
  };

  const PRISM_UNIFORMS = ['u_res', 'u_phase', 'u_wavePhase', 'u_intensity', 'u_dispersion', 'u_w1', 'u_wLearn', 'u_mouse', 'u_mobile'];
  const LOGO_UNIFORMS = ['u_res', 'u_phase', 'u_wavePhase', 'u_rot', 'u_pulse', 'u_w1', 'u_wLearn', 'u_hover', 'u_hoverAmt'];

  const prismCanvas = document.querySelector('canvas[data-lumina-prism]');
  const markCanvases = [...document.querySelectorAll('canvas[data-lumina-mark]')];
  if (!prismCanvas && !markCanvases.length) return;

  let prism = null;
  let prismFailed = false;
  const marks = markCanvases.map((canvas) => {
    const fallback = canvas.parentElement?.querySelector('[data-lumina-mark-fallback]') || null;
    const m = { canvas, fallback, p: null, failed: false, hx: 0, hy: 0, tx: 0, ty: 0, amt: 0, tAmt: 0, pulse: 0, bound: false };
    const host = canvas.parentElement || canvas;
    host.addEventListener('pointermove', (e) => { const r = canvas.getBoundingClientRect(); m.tx = ((e.clientX - r.left) / Math.max(1, r.width)) * 2 - 1; m.ty = -(((e.clientY - r.top) / Math.max(1, r.height)) * 2 - 1); m.tAmt = 1; });
    host.addEventListener('pointerleave', () => { m.tx = 0; m.ty = 0; m.tAmt = 0; });
    host.addEventListener('click', () => { m.pulse = 1; });
    return m;
  });

  function bindContextEvents(canvas, onLost, onRestored) {
    if (!canvas || canvas.dataset.luGlBound) return;
    canvas.dataset.luGlBound = '1';
    canvas.addEventListener('webglcontextlost', (e) => {
      e.preventDefault();
      onLost();
    });
    canvas.addEventListener('webglcontextrestored', () => {
      onRestored();
    });
  }

  function ensurePrism() {
    if (!prismCanvas || prismFailed || inHiddenOnboarding(prismCanvas)) return prism;
    if (prism && !prism.lost) return prism;
    bindContextEvents(
      prismCanvas,
      () => { if (prism) prism.lost = true; },
      () => {
        if (inHiddenOnboarding(prismCanvas)) { prism = null; return; }
        prism = buildProgram(prismCanvas, S.prism, PRISM_UNIFORMS);
        if (!prism) { prismFailed = true; prismCanvas.style.display = 'none'; }
      }
    );
    prism = buildProgram(prismCanvas, S.prism, PRISM_UNIFORMS);
    if (!prism) { prismFailed = true; prismCanvas.style.display = 'none'; }
    else prismCanvas.style.display = '';
    return prism;
  }

  function ensureMark(m) {
    if (m.failed || inHiddenOnboarding(m.canvas)) return m.p;
    if (m.p && !m.p.lost) return m.p;
    bindContextEvents(
      m.canvas,
      () => { if (m.p) m.p.lost = true; },
      () => {
        if (inHiddenOnboarding(m.canvas)) { m.p = null; return; }
        m.p = buildProgram(m.canvas, S.logo, LOGO_UNIFORMS);
        if (!m.p) {
          m.failed = true;
          m.canvas.style.display = 'none';
          if (m.fallback) m.fallback.style.display = '';
        } else {
          m.canvas.style.display = '';
          if (m.fallback) m.fallback.style.display = 'none';
        }
      }
    );
    m.p = buildProgram(m.canvas, S.logo, LOGO_UNIFORMS);
    if (!m.p) {
      m.failed = true;
      m.canvas.style.display = 'none';
      if (m.fallback) m.fallback.style.display = '';
    } else {
      m.canvas.style.display = '';
      if (m.fallback) m.fallback.style.display = 'none';
    }
    return m.p;
  }

  const still = window.matchMedia('(prefers-reduced-motion: reduce)');
  const mouse = { x: 0.7, y: 0.6, tx: 0.7, ty: 0.6 };
  window.addEventListener('pointermove', (e) => { mouse.tx = e.clientX / Math.max(1, innerWidth); mouse.ty = 1 - e.clientY / Math.max(1, innerHeight); }, { passive: true });
  let phase = 1.4, wave = 0, rot = 0, last = performance.now();
  let rafId = null;

  function hasActiveSurface() {
    if (prismCanvas && !prismFailed && !inHiddenOnboarding(prismCanvas)) return true;
    return marks.some((m) => !m.failed && !inHiddenOnboarding(m.canvas));
  }

  function startLoop() {
    if (rafId != null) return;
    if (!hasActiveSurface()) return;
    last = performance.now();
    rafId = requestAnimationFrame(frame);
  }

  function stopLoop() {
    if (rafId != null) { cancelAnimationFrame(rafId); rafId = null; }
  }

  function syncOnboardingVisibility() {
    if (prism && inHiddenOnboarding(prism.canvas)) {
      disposeProgram(prism);
      prism = null;
    }
    for (const m of marks) {
      if (m.p && inHiddenOnboarding(m.canvas)) {
        disposeProgram(m.p);
        m.p = null;
        if (m.fallback) m.fallback.style.display = '';
      }
    }
    if (hasActiveSurface()) {
      ensurePrism();
      for (const m of marks) ensureMark(m);
      startLoop();
    } else {
      stopLoop();
    }
  }

  const obOverlay = document.getElementById('onboarding-overlay');
  if (obOverlay) {
    new MutationObserver(syncOnboardingVisibility).observe(obOverlay, { attributes: true, attributeFilter: ['class', 'style'] });
  }

  function frame(now) {
    rafId = null;
    if (!hasActiveSurface()) return;
    rafId = requestAnimationFrame(frame);
    if (document.hidden) { last = now; return; }
    const dt = Math.min(0.05, Math.max(0.001, (now - last) * 0.001)); last = now;
    const motion = still.matches ? 0.15 : 1;
    phase += dt * 0.44 * motion; wave += dt * 0.65 * motion; rot += dt * 0.03 * (still.matches ? 0 : 1);
    mouse.x += (mouse.tx - mouse.x) * (1 - Math.exp(-dt * 2.5)); mouse.y += (mouse.ty - mouse.y) * (1 - Math.exp(-dt * 2.5));
    const p = ensurePrism();
    if (p && !p.lost && visible(p.canvas)) {
      const { gl, u } = p;
      const [w, h] = fit(p, 1.5);
      gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
      gl.uniform2f(u.u_res, w, h); gl.uniform1f(u.u_phase, phase); gl.uniform1f(u.u_wavePhase, wave);
      gl.uniform1f(u.u_intensity, 1.12); gl.uniform1f(u.u_dispersion, 1.05);
      gl.uniform4f(u.u_w1, 1, 0, 0, 0); gl.uniform1f(u.u_wLearn, 0); gl.uniform2f(u.u_mouse, mouse.x, mouse.y);
      if (u.u_mobile) gl.uniform1f(u.u_mobile, mobileMQ.matches ? 1 : 0);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
    }
    for (const m of marks) {
      const mp = ensureMark(m);
      if (!mp || mp.lost || !visible(mp.canvas)) continue;
      const { gl, u } = mp;
      const hk = 1 - Math.exp(-dt * 6);
      m.hx += (m.tx - m.hx) * hk; m.hy += (m.ty - m.hy) * hk; m.amt += (m.tAmt - m.amt) * hk; m.pulse *= Math.exp(-dt * 3.2);
      const [w, h] = fit(mp, 2);
      gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
      gl.uniform2f(u.u_res, w, h); gl.uniform1f(u.u_phase, phase); gl.uniform1f(u.u_wavePhase, wave);
      gl.uniform1f(u.u_rot, rot); gl.uniform1f(u.u_pulse, m.pulse);
      gl.uniform4f(u.u_w1, 1, 0, 0, 0); gl.uniform1f(u.u_wLearn, 0);
      gl.uniform2f(u.u_hover, m.hx, m.hy); gl.uniform1f(u.u_hoverAmt, m.amt);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
    }
  }
  syncOnboardingVisibility();
})();
