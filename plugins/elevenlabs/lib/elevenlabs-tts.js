// ElevenLabs TTS — extracted from src/voice/tts.js. Same shape as the
// in-tree class was: synthesize(text, opts) → Buffer, synthesizeOgg(text)
// alias. Reads the API key + voice/model overrides from the plugin
// slot (config.plugins.elevenlabs.*) first, then falls back to
// process.env.XI_API_KEY (and host-level voice settings like
// config.voice.ttsVoice) so existing .env files keep working without
// re-entering credentials.

const https = require('https');

class ElevenLabsTTS {
  constructor(config) {
    const slot = config?.plugins?.elevenlabs || {};
    const voice = config?.voice || {};
    this.apiKey = slot.apiKey || process.env.XI_API_KEY || null;
    if (!this.apiKey) throw new Error('ElevenLabs TTS: no API key (set plugins.elevenlabs.apiKey or XI_API_KEY)');
    this.voiceId = slot.voiceId || voice.ttsVoice || 'JBFqnCBsd6RMkjVDRZzb'; // 'George' — warm male
    this.modelId = slot.modelId || voice.ttsModel || 'eleven_v4_turbo';
    this.stability = slot.stability ?? voice.stability ?? 0.5;
    this.similarityBoost = slot.similarityBoost ?? voice.similarityBoost ?? 0.75;
    this.speed = slot.speed ?? voice.ttsSpeed ?? 1.0;
  }

  /**
   * Synthesize text to audio, returning a full Buffer (used for Telegram, etc.).
   * @param {string} text
   * @param {object} opts — { format: 'mp3_44100_128' | 'pcm_16000' | 'opus' }
   * @returns {Promise<Buffer>}
   */
  async synthesize(text, opts = {}) {
    const { stream } = await this.synthesizeStream(text, opts);
    return new Promise((resolve, reject) => {
      const chunks = [];
      stream.on('data', (chunk) => chunks.push(chunk));
      stream.on('end', () => resolve(Buffer.concat(chunks)));
      stream.on('error', reject);
    });
  }

  /**
   * Stream synthesized audio directly from ElevenLabs' low-latency /stream endpoint.
   * Resolves as soon as response headers arrive (first audio bytes follow in ~200ms).
   * @param {string} text
   * @param {object} opts — { format?: string, abortSignal?: AbortSignal }
   * @returns {Promise<{ stream: import('http').IncomingMessage, contentType: string, abort: () => void }>}
   */
  async synthesizeStream(text, opts = {}) {
    const format = opts.format || 'mp3_44100_128';
    const body = JSON.stringify({
      text,
      model_id: this.modelId,
      voice_settings: {
        stability: this.stability,
        similarity_boost: this.similarityBoost,
        speed: this.speed,
      },
    });
    const path = `/v1/text-to-speech/${this.voiceId}/stream?output_format=${encodeURIComponent(format)}`;

    return new Promise((resolve, reject) => {
      const req = https.request({
        hostname: 'api.elevenlabs.io',
        path,
        method: 'POST',
        headers: {
          'xi-api-key': this.apiKey,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          'Accept': 'audio/mpeg',
        },
        timeout: 30000,
      }, (res) => {
        if (res.statusCode >= 400) {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const buf = Buffer.concat(chunks);
            try {
              const err = JSON.parse(buf.toString());
              return reject(new Error(err.detail?.message || err.message || `ElevenLabs ${res.statusCode}`));
            } catch {
              return reject(new Error(`ElevenLabs ${res.statusCode}: ${buf.toString().slice(0, 200)}`));
            }
          });
          return;
        }
        resolve({
          stream: res,
          contentType: res.headers['content-type'] || 'audio/mpeg',
          abort: () => { try { req.destroy(); } catch {} },
        });
      });
      req.on('timeout', () => req.destroy(new Error('ElevenLabs TTS stream timed out')));
      req.on('error', reject);
      if (opts.abortSignal) {
        if (opts.abortSignal.aborted) {
          req.destroy();
          return reject(new Error('TTS stream aborted'));
        }
        opts.abortSignal.addEventListener('abort', () => { try { req.destroy(); } catch {} }, { once: true });
      }
      req.write(body);
      req.end();
    });
  }

  /** Telegram-friendly alias. Telegram accepts mp3 in send_voice fine. */
  async synthesizeOgg(text) {
    return this.synthesize(text, { format: 'mp3_44100_128' });
  }
}

module.exports = { ElevenLabsTTS };
