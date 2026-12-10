// ElevenLabs plugin settings UI helper — loaded dynamically when the
// elevenlabs plugin is installed (via api.registerFrontendAsset).
// Mounts inside `[data-plugin-mount="elevenlabs"]` under Settings → Plugins
// to provide "Test key & fetch voices" + one-click voice picker + preview.

(function () {
  'use strict';
  if (window.__ElevenLabsSettings) return;
  window.__ElevenLabsSettings = true;

  const apiBase = () => (typeof window.API === 'string'
    ? window.API
    : (window.location.pathname.replace(/\/(?:graph|mobile)(?:\/.*)?$/, '').replace(/\/+$/, '') || ''));
  const authHeaders = () => (typeof window.authHeaders === 'function' ? window.authHeaders() : {});

  let _audio = null;

  function esc(s) {
    return String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function applyLiveModels(models) {
    if (!Array.isArray(models) || !models.length) return;
    const modelSelect = document.getElementById('settings-plugin-elevenlabs-modelId');
    if (!modelSelect) return;
    const current = modelSelect.value || 'eleven_v4_turbo';
    const seen = new Set();
    const opts = [];
    for (const m of models) {
      if (!m?.model_id || seen.has(m.model_id)) continue;
      seen.add(m.model_id);
      const name = m.name && m.name !== m.model_id ? `${m.name} (${m.model_id})` : m.model_id;
      const sel = m.model_id === current ? ' selected' : '';
      opts.push(`<option value="${esc(m.model_id)}"${sel}>${esc(name)}</option>`);
    }
    if (current && !seen.has(current)) {
      opts.unshift(`<option value="${esc(current)}" selected>${esc(current)}</option>`);
    }
    if (opts.length) modelSelect.innerHTML = opts.join('');
  }

  function renderMount(el) {
    if (!el || el.dataset.elBound === '1') return;
    el.dataset.elBound = '1';
    el.innerHTML = `
      <div class="settings-subsection">
        <div class="settings-plugin-actions">
          <button class="settings-btn-secondary settings-compact-btn" type="button" data-el-test>Test key &amp; fetch voices / models</button>
          <span class="settings-status-muted" data-el-status></span>
        </div>
        <div data-el-picker hidden style="margin-top:8px;">
          <div class="settings-plugin-actions" style="align-items:center; gap:8px;">
            <select data-el-voice-select style="flex:1; min-width:200px;"></select>
            <button class="settings-btn-secondary settings-compact-btn" type="button" data-el-preview hidden>Preview</button>
          </div>
          <div class="settings-note settings-muted-soft">Picking a voice fills the Voice ID field above. Click Save settings to persist.</div>
        </div>
      </div>
    `;

    // Silently hydrate the TTS Model dropdown from ElevenLabs /v1/models when a key is saved.
    fetch(apiBase() + '/api/plugins/elevenlabs/models', {
      method: 'GET',
      headers: { ...authHeaders() },
    })
      .then((r) => r.json().catch(() => null))
      .then((d) => { if (d?.ok && Array.isArray(d.models)) applyLiveModels(d.models); })
      .catch(() => {});

    const testBtn = el.querySelector('[data-el-test]');
    const statusEl = el.querySelector('[data-el-status]');
    const pickerWrap = el.querySelector('[data-el-picker]');
    const voiceSelect = el.querySelector('[data-el-voice-select]');
    const previewBtn = el.querySelector('[data-el-preview]');
    let loadedVoices = [];

    function setStatus(text, kind = '') {
      statusEl.textContent = text || '';
      statusEl.dataset.kind = kind;
    }

    function updatePreviewVisibility() {
      const selected = loadedVoices.find((v) => v.voice_id === voiceSelect.value);
      previewBtn.hidden = !(selected && selected.preview_url);
    }

    voiceSelect.addEventListener('change', () => {
      const voiceInput = document.getElementById('settings-plugin-elevenlabs-voiceId');
      if (voiceInput && voiceSelect.value) {
        voiceInput.value = voiceSelect.value;
        voiceInput.dispatchEvent(new Event('input', { bubbles: true }));
        voiceInput.dispatchEvent(new Event('change', { bubbles: true }));
      }
      updatePreviewVisibility();
    });

    previewBtn.addEventListener('click', () => {
      const selected = loadedVoices.find((v) => v.voice_id === voiceSelect.value);
      if (!selected?.preview_url) return;
      try {
        if (_audio) { _audio.pause(); _audio = null; }
        _audio = new Audio(selected.preview_url);
        _audio.play().catch((err) => setStatus(`preview blocked: ${err.message}`, 'err'));
      } catch (err) {
        setStatus(`preview failed: ${err.message}`, 'err');
      }
    });

    testBtn.addEventListener('click', async () => {
      const keyInput = document.getElementById('settings-plugin-elevenlabs-apiKey');
      const voiceInput = document.getElementById('settings-plugin-elevenlabs-voiceId');
      const apiKey = (keyInput?.value || '').trim();
      testBtn.disabled = true;
      setStatus('testing…');
      try {
        const res = await fetch(apiBase() + '/api/plugins/elevenlabs/test', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...authHeaders() },
          body: JSON.stringify(apiKey ? { apiKey } : {}),
        });
        const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
        if (!data.ok) {
          setStatus(data.error || 'test failed', 'err');
          pickerWrap.hidden = true;
          return;
        }
        loadedVoices = Array.isArray(data.voices) ? data.voices : [];
        if (Array.isArray(data.models) && data.models.length) {
          applyLiveModels(data.models);
        }
        const modelInfo = Array.isArray(data.models) && data.models.length
          ? ` · ${data.models.length} model${data.models.length === 1 ? '' : 's'}`
          : '';
        const ms = typeof data.latency_ms === 'number' ? ` · ${data.latency_ms}ms` : '';
        setStatus(`connected · ${loadedVoices.length} voice${loadedVoices.length === 1 ? '' : 's'}${modelInfo}${ms}`, 'ok');
        if (loadedVoices.length) {
          const currentVoice = (voiceInput?.value || '').trim();
          const hasCurrent = loadedVoices.some((v) => v.voice_id === currentVoice);
          const opts = [];
          if (!hasCurrent) {
            opts.push(`<option value="">Select a voice (${loadedVoices.length} available)…</option>`);
          }
          for (const v of loadedVoices) {
            const meta = [v.category, v.accent, v.gender].filter(Boolean).join(', ');
            const label = meta ? `${v.name} (${meta})` : v.name;
            const sel = v.voice_id === currentVoice ? ' selected' : '';
            opts.push(`<option value="${esc(v.voice_id)}"${sel}>${esc(label)}</option>`);
          }
          voiceSelect.innerHTML = opts.join('');
          pickerWrap.hidden = false;
          updatePreviewVisibility();
        } else {
          pickerWrap.hidden = true;
        }
      } catch (err) {
        setStatus(err?.message || 'request failed', 'err');
        pickerWrap.hidden = true;
      } finally {
        testBtn.disabled = false;
      }
    });
  }

  function mountAll() {
    document.querySelectorAll('[data-plugin-mount="elevenlabs"]').forEach(renderMount);
  }

  document.addEventListener('spore-plugin-panes-rendered', mountAll);
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mountAll);
  } else {
    mountAll();
  }
})();
