/**
 * voice/spoken.js — Extract and strip <spoken>...</spoken> blocks from replies.
 *
 * When Speak mode is enabled in web chat, the model writes its normal rich
 * reply (markdown, code, paths, widgets) and appends a concise, conversational
 * <spoken>...</spoken> block meant for TTS playback. This helper separates the
 * two cleanly for both streaming and final rendering.
 */

'use strict';

/**
 * Scan text while respecting markdown fenced code blocks (```...```) and inline
 * code spans (`...`). Non-code regions are tagged with `code: false` so tag
 * stripping never corrupts code examples or inline backtick mentions.
 */
function _walkOutsideCode(text) {
  const parts = [];
  let i = 0;
  let plainStart = 0;
  const n = text.length;

  while (i < n) {
    if (text[i] === '`') {
      let ticks = 0;
      while (i + ticks < n && text[i + ticks] === '`') ticks++;

      // Fenced code block (3+ backticks at start of string or line)
      const atLineStart = i === 0 || text[i - 1] === '\n';
      if (ticks >= 3 && atLineStart) {
        const fence = '`'.repeat(ticks);
        const closeRe = new RegExp(`\\n${fence}[ \\t]*(?=\\n|$)`, 'g');
        closeRe.lastIndex = i + ticks;
        const m = closeRe.exec(text);
        if (i > plainStart) parts.push({ code: false, text: text.slice(plainStart, i) });
        const end = m ? m.index + m[0].length : n;
        parts.push({ code: true, text: text.slice(i, end) });
        i = end;
        plainStart = i;
        continue;
      }

      // Inline code span (matching run of backticks within the same paragraph)
      const delim = '`'.repeat(ticks);
      let closeIdx = text.indexOf(delim, i + ticks);
      while (closeIdx !== -1 && (text[closeIdx - 1] === '`' || text[closeIdx + ticks] === '`')) {
        closeIdx = text.indexOf(delim, closeIdx + 1);
      }
      if (closeIdx !== -1 && !text.slice(i + ticks, closeIdx).includes('\n\n')) {
        if (i > plainStart) parts.push({ code: false, text: text.slice(plainStart, i) });
        const end = closeIdx + ticks;
        parts.push({ code: true, text: text.slice(i, end) });
        i = end;
        plainStart = i;
        continue;
      }

      i += ticks;
      continue;
    }
    i++;
  }

  if (plainStart < n) parts.push({ code: false, text: text.slice(plainStart) });
  return parts;
}

const SPOKEN_BLOCK_RE = /<spoken\b[^>]*>([\s\S]*?)<\/spoken>/gi;
const UNCLOSED_SPOKEN_RE = /<spoken\b[^>]*>[\s\S]*$/i;

/**
 * Strip complete <spoken>...</spoken> blocks outside markdown code spans/fences.
 * When `streaming: true`, also hides an unclosed trailing <spoken>... block
 * outside code so partial TTS blocks don't flash while streaming.
 */
function stripSpokenTags(text, { streaming = false } = {}) {
  if (!text || typeof text !== 'string') return '';
  if (!text.toLowerCase().includes('<spoken')) return text;

  const segments = _walkOutsideCode(text);
  let cutRest = false;
  let out = '';

  for (const seg of segments) {
    if (cutRest) break;
    if (seg.code) {
      out += seg.text;
      continue;
    }
    let chunk = seg.text.replace(SPOKEN_BLOCK_RE, '');
    if (streaming && UNCLOSED_SPOKEN_RE.test(chunk)) {
      chunk = chunk.replace(UNCLOSED_SPOKEN_RE, '');
      cutRest = true;
    }
    out += chunk;
  }

  return out.replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Extract spoken text from complete <spoken>...</spoken> tags outside markdown
 * code and return both the cleaned display text and the spoken text (null when
 * no tag was emitted).
 *
 * If the entire reply was inside <spoken>...</spoken> (displayText ends up
 * empty), falls back to showing the spoken text so chat never renders blank.
 */
function extractSpokenReply(text) {
  const raw = typeof text === 'string' ? text : '';
  if (!raw) return { displayText: '', spokenText: null, hasSpokenTag: false };
  if (!raw.toLowerCase().includes('<spoken')) {
    return { displayText: raw, spokenText: null, hasSpokenTag: false };
  }

  const segments = _walkOutsideCode(raw);
  const spokenParts = [];
  let display = '';

  for (const seg of segments) {
    if (seg.code) {
      display += seg.text;
      continue;
    }
    SPOKEN_BLOCK_RE.lastIndex = 0;
    let match;
    while ((match = SPOKEN_BLOCK_RE.exec(seg.text)) !== null) {
      const chunk = match[1].trim();
      if (chunk) spokenParts.push(chunk);
    }
    display += seg.text.replace(SPOKEN_BLOCK_RE, '');
  }

  if (spokenParts.length === 0) {
    return { displayText: raw, spokenText: null, hasSpokenTag: false };
  }

  const spokenText = spokenParts.join(' ').replace(/\s+/g, ' ').trim();
  const displayText = display.replace(/\n{3,}/g, '\n\n').trim() || spokenText;
  return { displayText, spokenText, hasSpokenTag: true };
}

module.exports = { stripSpokenTags, extractSpokenReply };
