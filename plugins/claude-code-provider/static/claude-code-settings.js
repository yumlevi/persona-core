// Frontend settings helper for claude-code-provider.
// Mounts inside `[data-plugin-mount="claude-code-provider"]` under
// Settings → Providers → Claude Code (Subscription).
// Provides:
//   - Live CLI & subscription login status check (`claude auth status`)
//   - Live round-trip test (`claude -p`)
//   - One-step Windows `.credentials.json` import (paste or drop file)

(function () {
  'use strict';
  if (window.__ClaudeCodeProviderSettings) return;
  window.__ClaudeCodeProviderSettings = true;

  const apiBase = () => (typeof window.API === 'string'
    ? window.API
    : (window.location.pathname.replace(/\/(?:graph|mobile)(?:\/.*)?$/, '').replace(/\/+$/, '') || ''));
  const authHeaders = () => (typeof window.authHeaders === 'function' ? window.authHeaders() : {});

  function renderMount(el) {
    if (!el || el.dataset.ccBound === '1') return;
    el.dataset.ccBound = '1';

    el.innerHTML = `
      <div class="settings-subsection" style="margin-top:10px;">
        <div class="settings-plugin-actions" style="display:flex; flex-wrap:wrap; align-items:center; gap:8px;">
          <button class="settings-btn-secondary settings-compact-btn" type="button" data-cc-status-btn>Check CLI &amp; Login</button>
          <button class="settings-btn-secondary settings-compact-btn" type="button" data-cc-test-btn>Run live test</button>
          <span class="settings-status-muted" data-cc-status></span>
        </div>

        <details style="margin-top:10px;">
          <summary style="cursor:pointer; font-size:13px; font-weight:500;">Import Windows / Linux <code>.credentials.json</code></summary>
          <div style="margin-top:8px; display:flex; flex-direction:column; gap:8px;">
            <div class="settings-note settings-muted-soft">
              On Windows, open <code>%USERPROFILE%\\.claude\\.credentials.json</code> and paste its JSON below (or choose the file). Written directly to <code>CLAUDE_CONFIG_DIR/.credentials.json</code> with mode <code>0600</code> and never stored in settings DB.
            </div>
            <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
              <input type="file" accept=".json,application/json" data-cc-file style="font-size:12px;" />
            </div>
            <textarea rows="4" data-cc-json placeholder='{"claudeAiOauth":{"accessToken":"sk-ant-oat01-...","refreshToken":"sk-ant-ort01-...","expiresAt":...}}' style="font-family:monospace; font-size:12px; width:100%;"></textarea>
            <div class="settings-plugin-actions" style="display:flex; align-items:center; gap:8px;">
              <button class="settings-btn-secondary settings-compact-btn" type="button" data-cc-import-btn>Import credentials</button>
              <span class="settings-status-muted" data-cc-import-status></span>
            </div>
          </div>
        </details>
      </div>
    `;

    const statusBtn = el.querySelector('[data-cc-status-btn]');
    const testBtn = el.querySelector('[data-cc-test-btn]');
    const statusEl = el.querySelector('[data-cc-status]');
    const fileInput = el.querySelector('[data-cc-file]');
    const jsonArea = el.querySelector('[data-cc-json]');
    const importBtn = el.querySelector('[data-cc-import-btn]');
    const importStatusEl = el.querySelector('[data-cc-import-status]');

    function setStatus(target, text, kind) {
      target.textContent = text || '';
      target.dataset.kind = kind || '';
    }

    async function refreshStatus() {
      statusBtn.disabled = true;
      setStatus(statusEl, 'checking…');
      try {
        const res = await fetch(apiBase() + '/api/plugins/claude-code-provider/status', {
          headers: { ...authHeaders() },
        });
        const d = await res.json();
        if (d.loggedIn) {
          const bits = [
            d.version ? `CLI ${d.version}` : 'CLI ready',
            d.subscriptionType ? `plan: ${d.subscriptionType}` : (d.authMethod || 'logged in'),
            d.email || '',
          ].filter(Boolean);
          setStatus(statusEl, `Ready — ${bits.join(' · ')}`, 'ok');
        } else {
          setStatus(statusEl, d.error || 'Not logged in', 'err');
        }
      } catch (err) {
        setStatus(statusEl, `Status check failed: ${err.message}`, 'err');
      } finally {
        statusBtn.disabled = false;
      }
    }

    statusBtn.addEventListener('click', refreshStatus);

    testBtn.addEventListener('click', async () => {
      testBtn.disabled = true;
      setStatus(statusEl, 'running claude -p test…');
      try {
        const tokenInput = document.getElementById('settings-plugin-claude-code-provider-setupToken');
        const dirInput = document.getElementById('settings-plugin-claude-code-provider-configDir');
        const body = {};
        if (tokenInput?.value?.trim() && tokenInput.value !== '***hidden***') body.setupToken = tokenInput.value.trim();
        if (dirInput?.value?.trim()) body.configDir = dirInput.value.trim();
        const res = await fetch(apiBase() + '/api/plugins/claude-code-provider/test', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...authHeaders() },
          body: JSON.stringify(body),
        });
        const d = await res.json();
        if (d.ok) {
          setStatus(statusEl, `OK (${d.latency_ms}ms, ${d.model || 'haiku'}): "${d.excerpt || 'ok'}"`, 'ok');
        } else {
          setStatus(statusEl, d.error || 'Test failed', 'err');
        }
      } catch (err) {
        setStatus(statusEl, `Test error: ${err.message}`, 'err');
      } finally {
        testBtn.disabled = false;
      }
    });

    fileInput.addEventListener('change', () => {
      const f = fileInput.files?.[0];
      if (!f) return;
      const reader = new FileReader();
      reader.onload = () => {
        jsonArea.value = String(reader.result || '');
      };
      reader.readAsText(f);
    });

    importBtn.addEventListener('click', async () => {
      const raw = (jsonArea.value || '').trim();
      if (!raw) {
        setStatus(importStatusEl, 'Paste .credentials.json content or pick a file first.', 'err');
        return;
      }
      importBtn.disabled = true;
      setStatus(importStatusEl, 'importing…');
      try {
        const dirInput = document.getElementById('settings-plugin-claude-code-provider-configDir');
        const payload = { raw };
        if (dirInput?.value?.trim()) payload.configDir = dirInput.value.trim();
        const res = await fetch(apiBase() + '/api/plugins/claude-code-provider/import-credentials', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...authHeaders() },
          body: JSON.stringify(payload),
        });
        const d = await res.json();
        if (d.ok) {
          jsonArea.value = '';
          fileInput.value = '';
          const tag = d.loggedIn
            ? `Imported & verified (${d.subscriptionType || d.authMethod || 'logged in'}).`
            : `Written to ${d.path}, but login check reported not logged in.`;
          setStatus(importStatusEl, tag, d.loggedIn ? 'ok' : 'err');
          refreshStatus();
        } else {
          setStatus(importStatusEl, d.error || 'Import failed', 'err');
        }
      } catch (err) {
        setStatus(importStatusEl, `Import error: ${err.message}`, 'err');
      } finally {
        importBtn.disabled = false;
      }
    });

    // Auto-check status when the pane mounts
    refreshStatus();
  }

  function scan() {
    document.querySelectorAll('[data-plugin-mount="claude-code-provider"]').forEach(renderMount);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', scan);
  } else {
    scan();
  }

  const mo = new MutationObserver(scan);
  mo.observe(document.documentElement, { childList: true, subtree: true });
})();
