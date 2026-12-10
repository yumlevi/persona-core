// voice.js — Chat input handling: file attachments, clipboard paste, mic push-to-talk,
// voice call, interrupt listener, sendChat / _dispatchChat / busy follow-up send.
// Extracted from src/static/scripts/app.js (was lines 7296-8083 of the post-Phase-2 monolith).

// ── File Attachments ──
let pendingFiles = [];
let _uploadingFolder = false;

function _inferFileMime(file) {
  if (file?.type) return file.type;
  const name = String(file?.name || '').toLowerCase();
  if (name.endsWith('.pdf')) return 'application/pdf';
  if (name.endsWith('.docx')) return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  if (name.endsWith('.xlsx')) return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  if (name.endsWith('.pptx')) return 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
  if (name.endsWith('.csv')) return 'text/csv';
  if (name.endsWith('.json')) return 'application/json';
  if (name.endsWith('.md') || name.endsWith('.txt')) return 'text/plain';
  return 'application/octet-stream';
}

function updateAttachmentUI() {
  const container = document.getElementById('chat-attachments');
  container.innerHTML = '';
  container.className = pendingFiles.length ? 'has-files' : '';
  pendingFiles.forEach((f, i) => {
    const thumb = document.createElement('div');
    thumb.className = 'attachment-thumb';
    if (f.kind === 'folder') {
      thumb.classList.add('attachment-folder');
      thumb.title = `${f.name} (${f.fileCount} files) → /workspace/${f.workspacePath}`;
      const icon = document.createElement('div');
      icon.className = 'file-icon';
      icon.innerHTML = '<div style="font-size:15px;line-height:1;margin-bottom:3px">&#128193;</div>'
        + '<div style="font-size:10px;font-weight:600;max-width:56px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(f.name) + '</div>'
        + '<div style="font-size:9px;opacity:0.7">' + esc(String(f.fileCount)) + ' files</div>';
      thumb.appendChild(icon);
    } else if ((f.type || '').startsWith('image/')) {
      const img = document.createElement('img');
      img.src = f.dataUrl;
      thumb.appendChild(img);
    } else if ((f.type || '').startsWith('video/')) {
      const vid = document.createElement('video');
      vid.src = f.dataUrl;
      vid.muted = true;
      vid.style.cssText = 'width:60px;height:60px;object-fit:cover;display:block';
      vid.addEventListener('loadeddata', () => { try { vid.currentTime = 0.5; } catch {} });
      thumb.appendChild(vid);
      const badge = document.createElement('span');
      badge.style.cssText = 'position:absolute;bottom:2px;left:2px;font-size:9px;background:rgba(0,0,0,0.7);color:#fff;padding:1px 4px;border-radius:3px';
      badge.textContent = '▶';
      thumb.appendChild(badge);
    } else if ((f.type || '').startsWith('audio/')) {
      const icon = document.createElement('div');
      icon.className = 'file-icon';
      icon.innerHTML = '<div style="font-size:20px;margin-bottom:2px">♪</div><div>' + esc(f.name.length > 12 ? f.name.slice(0,9) + '…' : f.name) + '</div>';
      thumb.appendChild(icon);
    } else {
      const ext = f.name.split('.').pop()?.toUpperCase() || '?';
      const icon = document.createElement('div');
      icon.className = 'file-icon';
      icon.innerHTML = '<div style="font-size:11px;font-weight:bold;opacity:0.7;margin-bottom:2px">' + esc(ext) + '</div><div>' + esc(f.name.length > 12 ? f.name.slice(0,9) + '…' : f.name) + '</div>';
      thumb.appendChild(icon);
    }
    const btn = document.createElement('button');
    btn.className = 'remove-attach';
    btn.textContent = '×';
    btn.onclick = () => { pendingFiles.splice(i, 1); updateAttachmentUI(); };
    thumb.appendChild(btn);
    container.appendChild(thumb);
  });
}

// Helper: recursively collect { file, relPath } from dropped directory entries
async function _collectEntriesFromDataTransfer(dt) {
  const items = dt?.items ? [...dt.items] : [];
  const entries = items
    .map((it) => (typeof it.webkitGetAsEntry === 'function' ? it.webkitGetAsEntry() : null))
    .filter(Boolean);
  const hasDir = entries.some((e) => e.isDirectory);
  if (!hasDir) return { isFolder: false, files: [...(dt?.files || [])] };

  const out = [];
  async function walk(entry, prefix) {
    if (entry.isFile) {
      await new Promise((resolve) => {
        entry.file((file) => {
          out.push({ file, relPath: prefix ? `${prefix}/${entry.name}` : entry.name });
          resolve();
        }, () => resolve());
      });
    } else if (entry.isDirectory) {
      const reader = entry.createReader();
      const dirPrefix = prefix ? `${prefix}/${entry.name}` : entry.name;
      while (true) {
        const batch = await new Promise((resolve) => reader.readEntries(resolve, () => resolve([])));
        if (!batch || !batch.length) break;
        for (const child of batch) await walk(child, dirPrefix);
      }
    }
  }
  for (const entry of entries) await walk(entry, '');
  const rootName = entries.length === 1 && entries[0].isDirectory ? entries[0].name : 'folder';
  return { isFolder: true, rootName, items: out };
}
window._collectDroppedEntries = _collectEntriesFromDataTransfer;

// Upload a folder batch to /api/workspace/upload-batch (chunked under 40MB per request)
async function _uploadFolderBatch(items, basePath, onProgress) {
  const MAX_CHUNK_BYTES = 40 * 1024 * 1024;
  const MAX_SINGLE_FILE = 45 * 1024 * 1024;
  const batches = [];
  let cur = [];
  let curBytes = 0;
  let skipped = 0;

  for (const item of items) {
    if (!item?.file) continue;
    if (item.file.size > MAX_SINGLE_FILE) { skipped++; continue; }
    if (cur.length && curBytes + item.file.size > MAX_CHUNK_BYTES) {
      batches.push(cur);
      cur = [];
      curBytes = 0;
    }
    cur.push(item);
    curBytes += item.file.size;
  }
  if (cur.length) batches.push(cur);

  const saved = [];
  for (let i = 0; i < batches.length; i++) {
    const batch = batches[i];
    if (typeof onProgress === 'function') onProgress(i + 1, batches.length, saved.length, items.length);
    const fd = new FormData();
    for (const { file, relPath } of batch) {
      const safeRel = String(relPath || file.webkitRelativePath || file.name).replace(/\\/g, '/').replace(/^\/+/, '');
      fd.append(safeRel, file, file.name);
    }
    const headers = typeof authHeaders === 'function' ? authHeaders() : {};
    delete headers['Content-Type'];
    const url = `${API}/api/workspace/upload-batch?path=${encodeURIComponent(basePath || '')}`;
    const res = await fetch(url, { method: 'POST', headers, body: fd });
    if (!res.ok) {
      const errText = await res.text().catch(() => `HTTP ${res.status}`);
      throw new Error(errText || `Upload failed (${res.status})`);
    }
    const data = await res.json().catch(() => ({}));
    if (Array.isArray(data.files)) saved.push(...data.files);
  }
  return { saved, skipped };
}
window._uploadFolderBatch = _uploadFolderBatch;

async function _attachFolderItems(items, rootNameHint) {
  if (!items || !items.length) return;
  if (_uploadingFolder) {
    if (typeof toast === 'function') toast('Folder upload already in progress…');
    return;
  }
  _uploadingFolder = true;
  const firstRel = String(items[0].relPath || items[0].file?.webkitRelativePath || '').replace(/\\/g, '/');
  const rootName = rootNameHint || (firstRel.includes('/') ? firstRel.split('/')[0] : 'folder');
  const stamp = Date.now();
  const basePath = `uploads/folder-${stamp}`;
  if (typeof toast === 'function') toast(`Uploading folder “${rootName}” (${items.length} files)…`);
  try {
    const { saved, skipped } = await _uploadFolderBatch(items, basePath);
    if (!saved.length) {
      if (typeof toast === 'function') toast('No files uploaded from folder', true);
      return;
    }
    const topFolder = saved.every((p) => p.startsWith(rootName + '/')) ? `${basePath}/${rootName}` : basePath;
    pendingFiles.push({
      kind: 'folder',
      name: rootName,
      type: 'inode/directory',
      workspacePath: topFolder,
      fileCount: saved.length,
      files: saved,
    });
    updateAttachmentUI();
    if (typeof toast === 'function') {
      const skipNote = skipped ? ` (${skipped} >45MB skipped)` : '';
      toast(`Attached folder “${rootName}” (${saved.length} files)${skipNote}`);
    }
  } catch (err) {
    if (typeof toast === 'function') toast('Folder upload failed: ' + err.message, true);
    else alert('Folder upload failed: ' + err.message);
  } finally {
    _uploadingFolder = false;
  }
}

// ── Clipboard paste support ──
document.getElementById('chat-input').addEventListener('paste', (e) => {
  const items = e.clipboardData?.items;
  if (!items) return;
  let handled = false;
  for (const item of items) {
    if (item.kind !== 'file') continue;
    const file = item.getAsFile();
    if (!file) continue;
    if (file.size > 20 * 1024 * 1024) { toast('Pasted file too large (max 20MB)', true); continue; }
    handled = true;
    const reader = new FileReader();
    reader.onload = () => {
      const mime = _inferFileMime(file);
      const name = file.name || ('pasted-' + Date.now() + '.' + (mime.split('/')[1] || 'bin'));
      pendingFiles.push({ name, type: mime, dataUrl: reader.result, data: reader.result.split(',')[1] });
      updateAttachmentUI();
    };
    reader.readAsDataURL(file);
  }
  if (handled) e.preventDefault();
});

// Fallback click handler when Lumina submenu isn't active
document.getElementById('btn-attach').addEventListener('click', (e) => {
  if (window._luAttachMenuActive) return;
  document.getElementById('file-input').click();
});

document.getElementById('btn-clear-chat').addEventListener('click', () => {
  if (!confirm('Clear chat history? This clears the conversation for this Persona instance.')) return;
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: 'chat:clear', sessionId: window._chatSessionId || undefined }));
  }
});

document.getElementById('file-input').addEventListener('change', (e) => {
  for (const file of e.target.files) {
    if (file.size > 20 * 1024 * 1024) { toast('File too large (max 20MB)', true); continue; }
    const reader = new FileReader();
    reader.onload = () => {
      pendingFiles.push({ name: file.name, type: _inferFileMime(file), dataUrl: reader.result, data: reader.result.split(',')[1] });
      updateAttachmentUI();
    };
    reader.readAsDataURL(file);
  }
  e.target.value = '';
});

const folderInputEl = document.getElementById('folder-input');
if (folderInputEl) {
  folderInputEl.addEventListener('change', async (e) => {
    const rawFiles = [...(e.target.files || [])];
    e.target.value = '';
    if (!rawFiles.length) return;
    const items = rawFiles.map((file) => ({
      file,
      relPath: file.webkitRelativePath || file.name,
    }));
    await _attachFolderItems(items);
  });
}

function _clearChatStopTimer() {
  if (window._chatStopTimer) {
    clearTimeout(window._chatStopTimer);
    window._chatStopTimer = null;
  }
}
window._clearChatStopTimer = _clearChatStopTimer;

function sendChat() {
  const input = document.getElementById('chat-input');
  const text = input.value.trim();
  if ((!text && !pendingFiles.length) || !ws || ws.readyState !== 1) return;

  _clearChatStopTimer();
  _chatStopped = false;

  if (chatBusy) {
    _sendFollowupWhileBusy(text);
    return;
  }

  _dispatchChat(text);
}

function _restoreChatDraft(text, attachments = []) {
  const input = document.getElementById('chat-input');
  input.value = text || '';
  input.style.height = 'auto';
  input.style.height = Math.min(input.scrollHeight, 120) + 'px';
  pendingFiles = [...attachments];
  updateAttachmentUI();
}

function _dispatchChat(text) {
  const input = document.getElementById('chat-input');
  const attachments = [...pendingFiles];
  const userBubble = addChatMessage('user', text || '(attached files)', attachments.length ? attachments : undefined);

  const images = attachments
    .filter(f => f.kind !== 'folder' && (f.type || '').startsWith('image/'))
    .map(f => ({ data: f.data, mediaType: f.type }));
  const files = attachments
    .filter(f => f.kind !== 'folder' && !(f.type || '').startsWith('image/'))
    .map(f => ({ name: f.name, data: f.data, mediaType: f.type }));
  const folders = attachments
    .filter(f => f.kind === 'folder')
    .map(f => ({ name: f.name, path: f.workspacePath, fileCount: f.fileCount, files: f.files }));

  try {
    ws.send(JSON.stringify({
      type: 'chat',
      // Set by the Lumina shell when a separate web chat is open; absent for the main thread.
      sessionId: window._chatSessionId || undefined,
      content: text || (folders.length && !images.length && !files.length ? 'I\'ve uploaded a folder of files. Please look at them.' : 'I\'ve attached some files. Please look at them.'),
      userName: _currentUserDisplayName || _currentUserName,
      userId: _currentUserName,
      images: images.length ? images : undefined,
      files: files.length ? files : undefined,
      folders: folders.length ? folders : undefined,
    }));
  } catch (e) {
    if (typeof _removeChatBubble === 'function') _removeChatBubble(userBubble);
    _restoreChatDraft(text, attachments);
    addChatMessage('system', 'Message was not sent — connection lost. Your draft was restored.');
    return false;
  }
  input.value = '';
  input.style.height = 'auto';
  pendingFiles = [];
  updateAttachmentUI();
  return true;
}

function _sendFollowupWhileBusy(newText) {
  // Do not abort the active run. The server queues this as an
  // interjection and folds it into the in-flight turn at the next safe
  // iteration boundary. Failed WebSocket delivery restores the draft.
  _dispatchChat(newText);
}

document.getElementById('chat-send').addEventListener('click', sendChat);
document.getElementById('chat-stop').addEventListener('click', () => {
  _clearChatStopTimer();
  const stopSessionId = window._chatSessionId || null;
  _chatStopped = true;
  if (ws && ws.readyState === 1) {
    ws.send(JSON.stringify({ type: 'chat:stop', sessionId: window._chatSessionId || undefined }));
  }
  finalizeStreamingMsg();
  setActivity('stopping...');
  addChatMessage('system', 'Stopping...');
  // Brief delay to let abort propagate, then reset if still stopping this same turn
  window._chatStopTimer = setTimeout(() => {
    window._chatStopTimer = null;
    if (!_chatStopped || (window._chatSessionId || null) !== stopSessionId) return;
    _chatStopped = false;
    setChatBusy(false);
    setActivity(null);
    // Replace "Stopping..." with "Stopped."
    const msgs = document.getElementById('chat-messages');
    const systemMsgs = msgs?.querySelectorAll('.chat-msg.system');
    if (systemMsgs?.length) {
      const last = systemMsgs[systemMsgs.length - 1];
      if (last.textContent === 'Stopping...') last.textContent = 'Stopped.';
    }
  }, 1500);
});
document.getElementById('chat-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendChat(); }
});
document.getElementById('chat-input').addEventListener('input', function() {
  this.style.height = 'auto';
  this.style.height = Math.min(this.scrollHeight, 120) + 'px';
});

// Drag-and-drop onto chat panel (supports both individual files and nested folders)
document.getElementById('chat-panel').addEventListener('dragover', (e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; });
document.getElementById('chat-panel').addEventListener('drop', async (e) => {
  e.preventDefault();
  const dropped = await _collectEntriesFromDataTransfer(e.dataTransfer);
  if (dropped.isFolder) {
    await _attachFolderItems(dropped.items, dropped.rootName);
    return;
  }
  for (const file of dropped.files) {
    if (file.size > 20 * 1024 * 1024) { toast('File too large (max 20MB)', true); continue; }
    const reader = new FileReader();
    reader.onload = () => {
      pendingFiles.push({ name: file.name, type: _inferFileMime(file), dataUrl: reader.result, data: reader.result.split(',')[1] });
      updateAttachmentUI();
    };
    reader.readAsDataURL(file);
  }
});

// ── Mic button: push-to-talk (no call) or mute/unmute (during call) ──
let micRecorder = null;
let micStream = null;
let micChunks = [];
let callMuted = false;
const btnMic = document.getElementById('btn-mic');

function updateMicButton() {
  if (voiceCallActive) {
    if (callMuted) {
      btnMic.classList.add('muted');
      btnMic.classList.remove('recording');
      btnMic.innerHTML = 'muted';
    } else {
      btnMic.classList.remove('muted', 'recording');
      btnMic.innerHTML = 'mic on';
    }
  } else {
    btnMic.classList.remove('muted', 'recording');
    btnMic.innerHTML = 'mic';
  }
}

// ── Click-to-toggle mic (tap to start, tap again to stop and send) ──
// Was push-to-talk (hold-to-record); switched because pointer-capture
// edge cases (mouse leaving button, touch cancel, etc.) could leave
// the recording stuck on with no obvious way for the user to stop it.

function _checkMicAvailable() {
  if (navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === 'function') {
    return null;
  }
  const proto = window.location?.protocol || '';
  const host = window.location?.hostname || '';
  if (!window.isSecureContext || (proto !== 'https:' && host !== 'localhost' && host !== '127.0.0.1')) {
    return 'Microphone requires HTTPS (browsers block mic access on plain http:// addresses). Open Persona over HTTPS (or localhost) to use voice input or calls.';
  }
  return 'Microphone API is unavailable in this browser.';
}

function _emitVoiceState(extra = {}) {
  try {
    window.dispatchEvent(new CustomEvent('spore:voice-state', {
      detail: {
        active: voiceCallActive,
        muted: callMuted,
        recording: !!(micRecorder && micRecorder.state === 'recording'),
        speaking: !!currentTtsAudio,
        ...extra,
      },
    }));
  } catch {}
}

function _resolveRecordedMimeType(recorder, chunks) {
  const recMime = recorder && recorder.mimeType ? String(recorder.mimeType).trim() : '';
  if (recMime) return recMime;
  if (Array.isArray(chunks)) {
    const chunkWithType = chunks.find(c => c && c.type);
    if (chunkWithType) return chunkWithType.type;
  }
  if (typeof MediaRecorder !== 'undefined' && typeof MediaRecorder.isTypeSupported === 'function') {
    for (const candidate of ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus']) {
      if (MediaRecorder.isTypeSupported(candidate)) return candidate;
    }
  }
  return 'audio/mp4';
}

function _sendVoiceWs(payload, onOffline) {
  if (!ws || ws.readyState !== 1) {
    if (typeof onOffline === 'function') onOffline();
    return false;
  }
  try {
    ws.send(JSON.stringify(payload));
    return true;
  } catch (err) {
    console.warn('[voice] ws.send failed:', err);
    if (typeof onOffline === 'function') onOffline();
    return false;
  }
}

async function startMicRecording() {
  const micErr = _checkMicAvailable();
  if (micErr) {
    addChatMessage('system', micErr);
    if (typeof toast === 'function') toast('Mic requires HTTPS', 'error');
    return;
  }
  // Defensive cleanup — if a previous recording is still wired,
  // detach its onstop callback and stop the tracks before starting
  // fresh. Prevents stale recorders from firing late callbacks.
  if (micRecorder && micRecorder.state === 'recording') {
    try { micRecorder.onstop = null; micRecorder.stop(); } catch (_) {}
  }
  if (micStream) { micStream.getTracks().forEach(t => t.stop()); micStream = null; }
  try {
    micStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    micChunks = [];
    const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
      ? 'audio/webm;codecs=opus'
      : MediaRecorder.isTypeSupported('audio/webm')
        ? 'audio/webm'
        : MediaRecorder.isTypeSupported('audio/mp4') ? 'audio/mp4' : '';
    const rec = mimeType
      ? new MediaRecorder(micStream, { mimeType })
      : new MediaRecorder(micStream);
    micRecorder = rec;
    rec.ondataavailable = (e) => { if (e.data.size > 0) micChunks.push(e.data); };
    rec.onstop = async () => {
      if (micStream) { micStream.getTracks().forEach(t => t.stop()); micStream = null; }
      btnMic.classList.remove('recording');
      btnMic.innerHTML = 'mic';
      _emitVoiceState({ recording: false });
      if (!micChunks.length || window._micDiscard) { micChunks = []; window._micDiscard = false; return; }
      const blobType = _resolveRecordedMimeType(rec, micChunks);
      const blob = new Blob(micChunks, { type: blobType });
      micChunks = [];
      console.log('[mic] Recorded blob:', blob.size, 'bytes,', blobType);

      if (window._sttEnabled) {
        if (!ws || ws.readyState !== 1) {
          addChatMessage('system', 'Voice message could not be sent — connection offline. Try again once reconnected.');
          return;
        }
        // Server STT (ElevenLabs Scribe / Deepgram / OpenAI) — transcription comes back via voice:transcription
        window._micAutoSend = true;
        const reader = new FileReader();
        reader.onload = () => {
          const base64 = reader.result.split(',')[1];
          const ok = _sendVoiceWs({ type: 'voice', audio: base64, mimeType: blobType, mode: 'transcribe' }, () => {
            window._micAutoSend = false;
            addChatMessage('system', 'Voice message could not be sent — connection offline.');
          });
          if (!ok) window._micAutoSend = false;
        };
        reader.readAsDataURL(blob);
      } else if (WhisperSTT.isReady()) {
        let text = '';
        try {
          text = await Promise.race([
            WhisperSTT.transcribe(blob),
            new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 15000))
          ]);
        } catch (err) {
          console.error('[mic] whisper failed:', err);
        }
        if (text && text.trim()) {
          const input = document.getElementById('chat-input');
          input.value = text.trim();
          sendChat();
        }
      } else {
        addChatMessage('system', 'No STT available — configure ElevenLabs, Whisper, or Deepgram under Settings → Plugins to enable voice input.');
      }
    };
    micRecorder.start(250);
    btnMic.classList.add('recording');
    btnMic.innerHTML = 'rec';
    _emitVoiceState({ recording: true });
  } catch (e) {
    addChatMessage('system', 'Mic access denied: ' + e.message);
  }
}

function stopMicRecording(discard) {
  if (discard) window._micDiscard = true;
  if (micRecorder && micRecorder.state === 'recording') {
    try { micRecorder.stop(); } catch (_) {}
  }
}

btnMic.addEventListener('click', async (e) => {
  e.preventDefault();
  // During a voice call: single-tap mutes (call is the only "modal" path)
  if (voiceCallActive) {
    callMuted = !callMuted;
    if (voiceCallStream) {
      voiceCallStream.getAudioTracks().forEach(t => { t.enabled = !callMuted; });
    }
    updateMicButton();
    voiceStatusText.textContent = callMuted ? 'muted' : 'listening...';
    return;
  }
  // Otherwise: toggle. If currently recording, stop and send. If idle,
  // start recording. Stop is recognised either by the button class or
  // by the underlying recorder state (whichever is true catches a stuck
  // state from a previous failed cycle).
  const recording = btnMic.classList.contains('recording')
    || (micRecorder && micRecorder.state === 'recording');
  if (recording) {
    stopMicRecording(false);
  } else {
    await startMicRecording();
  }
});
btnMic.addEventListener('contextmenu', (e) => e.preventDefault());

// ── Voice Call ──
let voiceCallActive = false;
let voiceCallRecorder = null;
let voiceCallStream = null;
let agentNames = []; // populated from /api/identity
let currentTtsAudio = null; // reference to playing TTS so we can interrupt
let interruptRecorder = null;
let interruptStream = null;
let _voiceStreamEl = null;
let _voiceStreamText = '';
let _voiceGreetingTimer = null;
let _voiceListenTimer = null;
let _silenceMaxTimer = null;
let _silenceAudioCtx = null;
let _interruptMaxTimer = null;
let _interruptAudioCtx = null;
const btnVoiceCall = document.getElementById('btn-voice-call');
const voiceIndicator = document.getElementById('voice-indicator');
const voiceStatusText = document.getElementById('voice-status-text');

function _closeAudioCtxSafe(ctx) {
  if (!ctx) return;
  try {
    if (ctx.state !== 'closed') ctx.close().catch(() => {});
  } catch {}
}

function _clearVoiceCallTimers() {
  if (_voiceGreetingTimer) { clearTimeout(_voiceGreetingTimer); _voiceGreetingTimer = null; }
  if (_voiceListenTimer) { clearTimeout(_voiceListenTimer); _voiceListenTimer = null; }
  if (_silenceMaxTimer) { clearTimeout(_silenceMaxTimer); _silenceMaxTimer = null; }
  if (_silenceAudioCtx) { const ctx = _silenceAudioCtx; _silenceAudioCtx = null; _closeAudioCtxSafe(ctx); }
}

function _scheduleVoiceCallListen(delayMs) {
  if (_voiceListenTimer) { clearTimeout(_voiceListenTimer); _voiceListenTimer = null; }
  if (!voiceCallActive) return;
  _voiceListenTimer = setTimeout(() => {
    _voiceListenTimer = null;
    if (voiceCallActive) voiceCallListen();
  }, delayMs);
}

// Fetch agent identity (names/nicknames for interrupt detection)
async function loadAgentIdentity() {
  try {
    const resp = await fetch(API + '/api/identity');
    const data = await resp.json();
    agentNames = (data.names || [data.name]).map(n => n.toLowerCase());
    if (data.name) {
      // Chat header no longer shows the agent name; the document title still
      // surfaces it for the browser tab.
      document.title = data.name + ' · ' + (VB.name || 'Graph Viewer');
    }
    if (!data.voiceEnabled) {
      btnVoiceCall.title = 'Voice not configured (need TTS/STT keys)';
      btnVoiceCall.style.opacity = '0.3';
    } else {
      btnVoiceCall.title = 'Voice call';
      btnVoiceCall.style.opacity = '';
    }
    window._voiceEnabled = !!data.voiceEnabled;
    window._ttsEnabled = !!(data.ttsEnabled ?? data.voiceEnabled);
    // Server STT (ElevenLabs Scribe / Deepgram / OpenAI) takes priority. Only load local WebGPU Whisper when no server STT.
    window._sttEnabled = !!data.sttEnabled;
    if (!window._sttEnabled) {
      initWhisperSTT();
    } else {
      try { addEventToFeed({ op: 'whisper', source: 'STT: server provider active' }); } catch {}
    }
    try { window.dispatchEvent(new CustomEvent('spore:voice-capabilities', { detail: data })); } catch {}
  } catch {}
}

btnVoiceCall.addEventListener('click', async () => {
  if (voiceCallActive) {
    stopVoiceCall();
  } else {
    startVoiceCall();
  }
});

function playCallTone(type) {
  const ctx = new AudioContext();
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.connect(gain);
  gain.connect(ctx.destination);
  gain.gain.value = 0.15;

  if (type === 'start') {
    // Rising two-tone chime
    osc.frequency.setValueAtTime(440, ctx.currentTime);
    osc.frequency.setValueAtTime(587, ctx.currentTime + 0.15);
    osc.frequency.setValueAtTime(698, ctx.currentTime + 0.3);
    gain.gain.setValueAtTime(0.15, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.5);
    osc.start(ctx.currentTime);
    osc.stop(ctx.currentTime + 0.5);
  } else {
    // Falling two-tone
    osc.frequency.setValueAtTime(587, ctx.currentTime);
    osc.frequency.setValueAtTime(440, ctx.currentTime + 0.15);
    osc.frequency.setValueAtTime(330, ctx.currentTime + 0.3);
    gain.gain.setValueAtTime(0.12, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.45);
    osc.start(ctx.currentTime);
    osc.stop(ctx.currentTime + 0.45);
  }
  osc.onended = () => _closeAudioCtxSafe(ctx);
}

function requestGreeting() {
  if (ws && ws.readyState === 1) {
    ws.send(JSON.stringify({ type: 'voice:tts', text: 'Hey! I\'m here.' }));
  }
}

function requestGoodbye() {
  if (ws && ws.readyState === 1) {
    ws.send(JSON.stringify({ type: 'voice:tts', text: 'Talk to you later.' }));
  }
}

async function startVoiceCall() {
  const micErr = _checkMicAvailable();
  if (micErr) {
    addChatMessage('system', micErr);
    if (typeof toast === 'function') toast('Mic requires HTTPS', 'error');
    return;
  }
  try {
    voiceCallStream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
    });
  } catch (e) {
    addChatMessage('system', 'Mic access denied: ' + e.message);
    return;
  }
  voiceCallActive = true;
  callMuted = false;
  btnVoiceCall.classList.add('in-call');
  btnVoiceCall.innerHTML = 'end call';
  voiceIndicator.classList.add('active');
  voiceStatusText.textContent = 'connecting...';
  updateMicButton();
  try { window.dispatchEvent(new CustomEvent('spore:voice-state', { detail: { active: true, status: 'connecting…' } })); } catch {}
  const nameStr = agentNames.length ? '"' + agentNames[0] + '"' : 'their name';
  addChatMessage('system', 'Voice call started. Say ' + nameStr + ' to interrupt.');
  playCallTone('start');
  // Small delay for tone to play, then request TTS greeting
  _clearVoiceCallTimers();
  _voiceGreetingTimer = setTimeout(() => {
    _voiceGreetingTimer = null;
    if (!voiceCallActive) return;
    requestGreeting();
    voiceStatusText.textContent = 'call active — listening...';
  }, 600);
  // Start listening after greeting plays (handled in voice:audio handler)
  _scheduleVoiceCallListen(2500);
}

function stopVoiceCall() {
  voiceCallActive = false;
  callMuted = false;
  _clearVoiceCallTimers();
  btnVoiceCall.classList.remove('in-call');
  btnVoiceCall.innerHTML = 'call';
  voiceIndicator.classList.remove('active');
  if (voiceCallRecorder && voiceCallRecorder.state === 'recording') {
    try { voiceCallRecorder.onstop = null; voiceCallRecorder.stop(); } catch {}
  }
  voiceCallRecorder = null;
  if (voiceCallStream) { voiceCallStream.getTracks().forEach(t => t.stop()); voiceCallStream = null; }
  stopInterruptListener();
  if (currentTtsAudio) { currentTtsAudio.pause(); currentTtsAudio = null; }
  updateMicButton();
  try { window.dispatchEvent(new CustomEvent('spore:voice-state', { detail: { active: false, status: '' } })); } catch {}
  playCallTone('end');
  requestGoodbye();
  addChatMessage('system', 'Voice call ended.');
}

function makeSafeRecorder(stream) {
  const types = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus', ''];
  for (const t of types) {
    if (!t || MediaRecorder.isTypeSupported(t)) {
      return t ? new MediaRecorder(stream, { mimeType: t }) : new MediaRecorder(stream);
    }
  }
  return new MediaRecorder(stream);
}

function voiceCallListen() {
  if (!voiceCallActive || !voiceCallStream) return;
  if (_voiceListenTimer) { clearTimeout(_voiceListenTimer); _voiceListenTimer = null; }
  if (voiceCallRecorder && voiceCallRecorder.state === 'recording') return;
  stopInterruptListener();
  const chunks = [];
  const rec = makeSafeRecorder(voiceCallStream);
  voiceCallRecorder = rec;
  rec.ondataavailable = (e) => { if (e.data.size > 0) chunks.push(e.data); };
  rec.onstop = async () => {
    if (voiceCallRecorder === rec) voiceCallRecorder = null;
    if (!voiceCallActive) return;
    if (!chunks.length) { _scheduleVoiceCallListen(150); return; }
    const blobType = _resolveRecordedMimeType(rec, chunks);
    const blob = new Blob(chunks, { type: blobType });
    sendVoiceBlob(blob, 'call');
  };
  rec.start(250);
  voiceStatusText.textContent = 'listening...';

  startSilenceDetector(voiceCallStream, rec);
}

async function sendVoiceBlob(blob, mode) {
  if (mode === 'call' && !window._sttEnabled && WhisperSTT.isReady()) {
    // No server STT — use local WebGPU/WASM Whisper, then send text to server for agent + TTS
    voiceStatusText.textContent = 'transcribing locally...';
    const text = await WhisperSTT.transcribe(blob);
    if (!text || !text.trim()) {
      voiceStatusText.textContent = 'no speech detected';
      if (voiceCallActive) _scheduleVoiceCallListen(500);
      return;
    }
    voiceStatusText.textContent = 'thinking...';
    _sendVoiceWs({ type: 'voice-chat', content: text.trim(), userName: _currentUserDisplayName || _currentUserName, userId: _currentUserName }, () => {
      voiceStatusText.textContent = 'disconnected';
      addChatMessage('system', 'Voice message could not be sent — connection offline.');
      if (voiceCallActive) _scheduleVoiceCallListen(1500);
    });
  } else {
    // Deepgram (server STT) — send raw audio; server handles STT + agent + TTS
    const reader = new FileReader();
    reader.onload = () => {
      const base64 = reader.result.split(',')[1];
      voiceStatusText.textContent = 'processing...';
      _sendVoiceWs({ type: 'voice', audio: base64, mimeType: blob.type || 'audio/mp4', mode, userName: _currentUserDisplayName || _currentUserName, userId: _currentUserName }, () => {
        voiceStatusText.textContent = 'disconnected';
        addChatMessage('system', 'Voice audio could not be sent — connection offline.');
        if (voiceCallActive) _scheduleVoiceCallListen(1500);
      });
    };
    reader.readAsDataURL(blob);
  }
}

function startSilenceDetector(stream, recorder) {
  if (_silenceMaxTimer) { clearTimeout(_silenceMaxTimer); _silenceMaxTimer = null; }
  if (_silenceAudioCtx) { const prev = _silenceAudioCtx; _silenceAudioCtx = null; _closeAudioCtxSafe(prev); }
  const audioCtx = new AudioContext();
  _silenceAudioCtx = audioCtx;
  const closeSilenceCtx = () => {
    if (_silenceMaxTimer) { clearTimeout(_silenceMaxTimer); _silenceMaxTimer = null; }
    if (_silenceAudioCtx === audioCtx) _silenceAudioCtx = null;
    _closeAudioCtxSafe(audioCtx);
  };
  const source = audioCtx.createMediaStreamSource(stream);
  const analyser = audioCtx.createAnalyser();
  analyser.fftSize = 512;
  source.connect(analyser);
  const data = new Uint8Array(analyser.frequencyBinCount);
  let silenceStart = null;
  let speaking = false;
  const SILENCE_THRESHOLD = 15;
  const SILENCE_DURATION = 1800;
  const MIN_RECORD_MS = 600;
  const startTime = Date.now();

  function check() {
    if (!voiceCallActive || recorder.state !== 'recording' || _silenceAudioCtx !== audioCtx) { closeSilenceCtx(); return; }
    analyser.getByteFrequencyData(data);
    const avg = data.reduce((a, b) => a + b, 0) / data.length;
    if (avg > SILENCE_THRESHOLD) {
      speaking = true;
      silenceStart = null;
    } else if (speaking) {
      if (!silenceStart) silenceStart = Date.now();
      if (Date.now() - silenceStart > SILENCE_DURATION && Date.now() - startTime > MIN_RECORD_MS) {
        closeSilenceCtx();
        if (recorder.state === 'recording') { try { recorder.stop(); } catch {} }
        return;
      }
    }
    requestAnimationFrame(check);
  }
  requestAnimationFrame(check);

  _silenceMaxTimer = setTimeout(() => {
    _silenceMaxTimer = null;
    closeSilenceCtx();
    if (recorder.state === 'recording') { try { recorder.stop(); } catch {} }
  }, 30000);
}

// ── Interrupt listener: runs while TTS is playing ──
// Uses voice-activity detection: only transcribes when actual speech is detected
// above the echo-cancelled noise floor.
function startInterruptListener() {
  if (!voiceCallActive || !voiceCallStream) return;
  stopInterruptListener();
  const chunks = [];
  let rec;
  try {
    rec = makeSafeRecorder(voiceCallStream);
  } catch { return; }
  interruptRecorder = rec;

  rec.ondataavailable = (e) => { if (e.data.size > 0) chunks.push(e.data); };
  rec.onstop = async () => {
    if (interruptRecorder === rec) interruptRecorder = null;
    if (!voiceCallActive) return;

    // Only transcribe if we detected real speech above the noise floor
    if (!chunks.length || !_interruptHadSpeech) {
      if (currentTtsAudio && !currentTtsAudio.paused && voiceCallActive) {
        startInterruptListener();
      }
      return;
    }

    const blobType = _resolveRecordedMimeType(rec, chunks);
    const blob = new Blob(chunks, { type: blobType });

    if (!window._sttEnabled && WhisperSTT.isReady()) {
      const text = await WhisperSTT.transcribe(blob);
      console.log('[interrupt] Whisper heard:', JSON.stringify(text));
      if (text && checkInterruptMatch(text)) {
        if (currentTtsAudio) { currentTtsAudio.pause(); currentTtsAudio = null; }
        voiceStatusText.textContent = 'interrupted — processing...';
        addChatMessage('system', 'Interrupted: "' + text + '"');
        _sendVoiceWs({ type: 'voice-chat', content: text, userName: _currentUserDisplayName || _currentUserName, userId: _currentUserName }, () => {
          voiceStatusText.textContent = 'disconnected';
        });
      } else if (currentTtsAudio && !currentTtsAudio.paused) {
        startInterruptListener();
      }
    } else {
      // Deepgram (server-side) interrupt check — restart listener immediately
      // so we don't miss speech during the server round-trip
      const reader = new FileReader();
      reader.onload = () => {
        const base64 = reader.result.split(',')[1];
        _sendVoiceWs({ type: 'voice', audio: base64, mimeType: blob.type || blobType, mode: 'interrupt-check' });
      };
      reader.readAsDataURL(blob);
      if (currentTtsAudio && !currentTtsAudio.paused && voiceCallActive) {
        startInterruptListener();
      }
    }
  };
  rec.start();

  // Voice-activity detection with higher threshold to ignore TTS echo bleed
  const audioCtx = new AudioContext();
  _interruptAudioCtx = audioCtx;
  const closeInterruptCtx = () => {
    if (_interruptMaxTimer) { clearTimeout(_interruptMaxTimer); _interruptMaxTimer = null; }
    if (_interruptAudioCtx === audioCtx) _interruptAudioCtx = null;
    _closeAudioCtxSafe(audioCtx);
  };
  const source = audioCtx.createMediaStreamSource(voiceCallStream);
  const analyser = audioCtx.createAnalyser();
  analyser.fftSize = 512;
  source.connect(analyser);
  const buf = new Uint8Array(analyser.frequencyBinCount);
  _interruptHadSpeech = false;
  let speaking = false;
  let silStart = null;
  const startTime = Date.now();
  const SPEECH_THRESHOLD = 35; // higher than default to filter echo bleed past AEC

  function checkVAD() {
    if (!voiceCallActive || interruptRecorder !== rec || rec.state !== 'recording' || _interruptAudioCtx !== audioCtx) { closeInterruptCtx(); return; }
    analyser.getByteFrequencyData(buf);
    const avg = buf.reduce((a, b) => a + b, 0) / buf.length;

    if (avg > SPEECH_THRESHOLD) {
      speaking = true;
      _interruptHadSpeech = true;
      silStart = null;
    } else if (speaking) {
      if (!silStart) silStart = Date.now();
      if (Date.now() - silStart > 800 && Date.now() - startTime > 300) {
        closeInterruptCtx();
        if (rec.state === 'recording') { try { rec.stop(); } catch {} }
        return;
      }
    }
    requestAnimationFrame(checkVAD);
  }
  requestAnimationFrame(checkVAD);

  // Fixed 3s segments — stop and process even without silence gap
  _interruptMaxTimer = setTimeout(() => {
    _interruptMaxTimer = null;
    closeInterruptCtx();
    if (interruptRecorder === rec && rec.state === 'recording') {
      try { rec.stop(); } catch {}
    }
  }, 3000);
}
let _interruptHadSpeech = false;

function stopInterruptListener() {
  if (_interruptMaxTimer) { clearTimeout(_interruptMaxTimer); _interruptMaxTimer = null; }
  if (_interruptAudioCtx) { const ctx = _interruptAudioCtx; _interruptAudioCtx = null; _closeAudioCtxSafe(ctx); }
  if (interruptRecorder) {
    const rec = interruptRecorder;
    interruptRecorder = null;
    try { rec.onstop = null; if (rec.state === 'recording') rec.stop(); } catch {}
  }
}

function checkInterruptMatch(text) {
  if (!text || !agentNames.length) return false;
  const lower = text.toLowerCase().replace(/[^a-z\s]/g, '');
  const words = lower.split(/\s+/);
  return agentNames.some(name => {
    if (lower.includes(name)) return true;
    return words.some(w => fuzzyNameMatch(w, name));
  });
}

function fuzzyNameMatch(word, name) {
  if (word.length < 3 || name.length < 3) return word === name;
  // Phonetic normalization: collapse common Whisper misspellings
  const norm = (s) => s
    .replace(/ph/g, 'f').replace(/ey$/, 'y').replace(/ie$/, 'y')
    .replace(/ee$/, 'y').replace(/ia$/, 'a').replace(/ck/g, 'k')
    .replace(/(.)\1+/g, '$1');
  if (norm(word) === norm(name)) return true;
  // Levenshtein distance — allow 1 edit for short names, 2 for longer
  const maxDist = name.length <= 5 ? 1 : 2;
  return levenshtein(word, name) <= maxDist;
}

function levenshtein(a, b) {
  const m = a.length, n = b.length;
  const dp = Array.from({ length: m + 1 }, (_, i) => i);
  for (let j = 1; j <= n; j++) {
    let prev = dp[0]; dp[0] = j;
    for (let i = 1; i <= m; i++) {
      const tmp = dp[i];
      dp[i] = a[i-1] === b[j-1] ? prev : 1 + Math.min(prev, dp[i], dp[i-1]);
      prev = tmp;
    }
  }
  return dp[m];
}

  function _playTtsAudioUrl(url, { revoke = false, isCall = false } = {}) {
    if (currentTtsAudio) {
      try { currentTtsAudio.pause(); currentTtsAudio.src = ''; } catch {}
      currentTtsAudio = null;
    }
    const audio = new Audio(url);
    audio.preload = 'auto';
    currentTtsAudio = audio;
    const cleanup = (stoppedByError = false) => {
      if (revoke) { try { URL.revokeObjectURL(url); } catch {} }
      if (currentTtsAudio === audio) currentTtsAudio = null;
      if (isCall) stopInterruptListener();
      try {
        window.dispatchEvent(new CustomEvent('spore:voice-state', {
          detail: { active: voiceCallActive, speaking: false, status: (!stoppedByError && voiceCallActive) ? 'listening…' : '' },
        }));
      } catch {}
      if (isCall && voiceCallActive) _scheduleVoiceCallListen(300);
    };
    audio.onended = () => cleanup(false);
    audio.onerror = () => cleanup(true);
    try {
      window.dispatchEvent(new CustomEvent('spore:voice-state', {
        detail: { active: voiceCallActive, speaking: true, status: 'speaking…' },
      }));
    } catch {}
    if (isCall) {
      voiceStatusText.textContent = 'speaking...';
      if (voiceCallActive && agentNames.length) startInterruptListener();
    }
    audio.play().catch(() => cleanup(true));
    return audio;
  }

  window._playTtsStreamUrl = (streamUrl) => {
    if (!streamUrl) return false;
    const fullUrl = streamUrl.startsWith('http') ? streamUrl : (API + streamUrl);
    _playTtsAudioUrl(fullUrl, { revoke: false, isCall: false });
    return true;
  };
  window._stopSpokenReply = () => {
    if (currentTtsAudio) {
      try { currentTtsAudio.pause(); currentTtsAudio.src = ''; } catch {}
      currentTtsAudio = null;
      try { window.dispatchEvent(new CustomEvent('spore:voice-state', { detail: { active: voiceCallActive, speaking: false, status: '' } })); } catch {}
    }
  };
  window._speakReplyText = (text) => {
    const clean = String(text || '').trim();
    if (!clean || clean === 'NO_REPLY') return false;
    if (!ws || ws.readyState !== 1) return false;
    ws.send(JSON.stringify({ type: 'voice:tts', text: clean }));
    return true;
  };
  window._toggleVoiceCall = () => {
    if (voiceCallActive) stopVoiceCall();
    else startVoiceCall();
  };
  window._isVoiceCallActive = () => !!voiceCallActive;
  window._toggleMicSend = async () => {
    const recording = btnMic.classList.contains('recording')
      || (micRecorder && micRecorder.state === 'recording');
    if (recording) stopMicRecording(false);
    else await startMicRecording();
  };
  window._toggleCallMute = () => {
    if (!voiceCallActive) return false;
    callMuted = !callMuted;
    if (voiceCallStream) {
      voiceCallStream.getAudioTracks().forEach(t => { t.enabled = !callMuted; });
    }
    updateMicButton();
    voiceStatusText.textContent = callMuted ? 'muted' : 'listening...';
    _emitVoiceState({ muted: callMuted, status: callMuted ? 'muted' : 'listening…' });
    return callMuted;
  };
  window._isMicRecording = () => !!(micRecorder && micRecorder.state === 'recording');
  window._isCallMuted = () => !!callMuted;
  window._isSpeakingReply = () => !!currentTtsAudio;

  // Handle voice WS messages
function handleVoiceMessage(msg) {
  if (msg.type === 'voice:transcription') {
    const input = document.getElementById('chat-input');
    const text = (msg.text || '').trim();
    if (window._micAutoSend) {
      window._micAutoSend = false;
      if (text) {
        input.value = text;
        sendChat();
      }
    } else {
      input.value = text;
      input.style.height = 'auto';
      input.style.height = Math.min(input.scrollHeight, 120) + 'px';
      addChatMessage('system', 'Transcribed: "' + text + '" — edit or press send');
    }
  } else if (msg.type === 'voice:transcribing') {
    voiceStatusText.textContent = 'transcribing...';
  } else if (msg.type === 'voice:interrupt-result') {
    const text = msg.text || '';
    console.log('[interrupt] Deepgram heard:', JSON.stringify(text));
    if (checkInterruptMatch(text)) {
      stopInterruptListener();
      if (currentTtsAudio) { currentTtsAudio.pause(); currentTtsAudio = null; }
      voiceStatusText.textContent = 'interrupted — processing...';
      addChatMessage('system', 'Interrupted: "' + text + '"');
      _sendVoiceWs({ type: 'voice-chat', content: text, userName: _currentUserDisplayName || _currentUserName, userId: _currentUserName }, () => {
        voiceStatusText.textContent = 'disconnected';
      });
    }
  } else if (msg.type === 'voice:user-text') {
    addChatMessage('user', msg.text);
  } else if (msg.type === 'voice:thinking') {
    voiceStatusText.textContent = 'thinking...';
    _voiceStreamText = '';
    _voiceStreamEl = addChatMessage('assistant', '');
    _voiceStreamEl.classList.add('streaming');
  } else if (msg.type === 'voice:delta') {
    _voiceStreamText += msg.text;
    if (_voiceStreamEl) {
      _voiceStreamEl.textContent = _voiceStreamText;
      if (typeof _syncAssistantRowVisibility === 'function') _syncAssistantRowVisibility(_voiceStreamEl);
    }
    voiceStatusText.textContent = 'responding...';
  } else if (msg.type === 'voice:tool') {
    addChatMessage('system', '\u2699 ' + msg.tool);
    voiceStatusText.textContent = 'using ' + msg.tool + '...';
  } else if (msg.type === 'voice:response') {
    if (_voiceStreamEl) {
      _voiceStreamEl.classList.remove('streaming');
      if (msg.text) {
        _voiceStreamEl.innerHTML = formatAssistantMsg(msg.text, msg);
        if (typeof _syncAssistantRowVisibility === 'function') _syncAssistantRowVisibility(_voiceStreamEl);
      } else if (typeof _removeChatBubble === 'function') {
        _removeChatBubble(_voiceStreamEl);
      }
      _voiceStreamEl = null; _voiceStreamText = '';
    } else if (msg.text) {
      const el = addChatMessage('assistant', '');
      el.innerHTML = formatAssistantMsg(msg.text, msg);
      if (typeof _syncAssistantRowVisibility === 'function') _syncAssistantRowVisibility(el);
    }
    if (msg.audioStreamUrl) {
      const fullUrl = msg.audioStreamUrl.startsWith('http') ? msg.audioStreamUrl : (API + msg.audioStreamUrl);
      _playTtsAudioUrl(fullUrl, { revoke: false, isCall: true });
    } else if (msg.audio) {
      const audioBlob = base64ToBlob(msg.audio, msg.audioMime || 'audio/mp3');
      const url = URL.createObjectURL(audioBlob);
      _playTtsAudioUrl(url, { revoke: true, isCall: true });
    } else {
      if (voiceCallActive) _scheduleVoiceCallListen(300);
    }
    if (msg.error) addChatMessage('system', 'Voice error: ' + msg.error);
  } else if (msg.type === 'voice:audio_stream' && msg.streamUrl) {
    const fullUrl = msg.audioStreamUrl ? (msg.audioStreamUrl.startsWith('http') ? msg.audioStreamUrl : (API + msg.audioStreamUrl)) : (msg.streamUrl.startsWith('http') ? msg.streamUrl : (API + msg.streamUrl));
    _playTtsAudioUrl(fullUrl, { revoke: false, isCall: false });
  } else if (msg.type === 'voice:audio') {
    const audioBlob = base64ToBlob(msg.audio, msg.audioMime || 'audio/mp3');
    const url = URL.createObjectURL(audioBlob);
    _playTtsAudioUrl(url, { revoke: true, isCall: false });
  } else if (msg.type === 'voice:error') {
    window._micAutoSend = false;
    addChatMessage('system', 'Voice error: ' + msg.error);
    voiceStatusText.textContent = 'error';
    if (voiceCallActive) _scheduleVoiceCallListen(2000);
  }
}

function base64ToBlob(b64, mime) {
  const bytes = atob(b64);
  const arr = new Uint8Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) arr[i] = bytes.charCodeAt(i);
  return new Blob([arr], { type: mime });
}
