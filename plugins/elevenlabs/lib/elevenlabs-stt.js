// ElevenLabs Scribe STT — speech-to-text via POST https://api.elevenlabs.io/v1/speech-to-text.
// Shares the same API key as ElevenLabs TTS (plugins.elevenlabs.apiKey or XI_API_KEY).
// Same contract as DeepgramSTT / OpenAIWhisperSTT: transcribe(audioBuffer, mimeType) → {text, confidence}.

const https = require('https');

function _extFromMime(mimeType) {
  const m = String(mimeType || '').toLowerCase();
  if (m.includes('ogg') || m.includes('opus')) return 'ogg';
  if (m.includes('wav')) return 'wav';
  if (m.includes('webm')) return 'webm';
  if (m.includes('mpeg') || m.includes('mp3')) return 'mp3';
  if (m.includes('mp4') || m.includes('m4a')) return 'm4a';
  if (m.includes('flac')) return 'flac';
  return 'webm';
}

class ElevenLabsSTT {
  constructor(config) {
    const slot = config?.plugins?.elevenlabs || {};
    this.apiKey = slot.apiKey || process.env.XI_API_KEY || null;
    if (!this.apiKey) throw new Error('ElevenLabs STT: no API key (set plugins.elevenlabs.apiKey or XI_API_KEY)');
    this.modelId = slot.sttModelId || config?.voice?.elevenlabsSttModel || 'scribe_v2';
    this.languageCode = String(slot.sttLanguage || '').trim() || null;
  }

  /**
   * Batch transcription via ElevenLabs Scribe API.
   * Accepts ogg/opus (Telegram voice notes), webm (browser MediaRecorder), wav, mp3, m4a, flac, etc.
   * @param {Buffer} audioBuffer
   * @param {string} mimeType
   * @returns {Promise<{text: string, confidence: number}>}
   */
  async transcribe(audioBuffer, mimeType = 'audio/ogg') {
    const ext = _extFromMime(mimeType);
    const filename = `audio.${ext}`;
    const boundary = '----ElevenScribeBoundary' + Date.now() + Math.random().toString(16).slice(2, 8);
    const parts = [];

    const addField = (name, value) => {
      parts.push(Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`
      ));
    };

    addField('model_id', this.modelId);
    addField('tag_audio_events', 'false');
    if (this.languageCode) addField('language_code', this.languageCode);

    const contentType = String(mimeType || 'audio/ogg').split(';')[0].trim() || 'audio/ogg';
    parts.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${contentType}\r\n\r\n`
    ));
    parts.push(Buffer.isBuffer(audioBuffer) ? audioBuffer : Buffer.from(audioBuffer));
    parts.push(Buffer.from(`\r\n--${boundary}--\r\n`));

    const body = Buffer.concat(parts);

    return new Promise((resolve, reject) => {
      const req = https.request({
        hostname: 'api.elevenlabs.io',
        path: '/v1/speech-to-text',
        method: 'POST',
        headers: {
          'xi-api-key': this.apiKey,
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          'Content-Length': body.length,
          'Accept': 'application/json',
        },
        timeout: 60000,
      }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let parsed = null;
          try { parsed = raw ? JSON.parse(raw) : null; } catch {}
          if (res.statusCode >= 400) {
            const detail = parsed?.detail?.message || parsed?.detail?.status || parsed?.message || raw.slice(0, 200) || `HTTP ${res.statusCode}`;
            return reject(new Error(`ElevenLabs Scribe ${res.statusCode}: ${detail}`));
          }
          const text = typeof parsed?.text === 'string' ? parsed.text : '';
          const confidence = typeof parsed?.language_probability === 'number' ? parsed.language_probability : 1.0;
          resolve({ text, confidence });
        });
      });
      req.on('timeout', () => {
        req.destroy(new Error('ElevenLabs Scribe request timed out'));
      });
      req.on('error', reject);
      req.write(body);
      req.end();
    });
  }
}

module.exports = { ElevenLabsSTT };
