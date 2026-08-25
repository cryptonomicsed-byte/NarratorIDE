/**
 * Kokoro TTS — self-hosted, keyless, open-source text-to-speech.
 * Runs the Kokoro-82M model on the Contabo VPS (Kokoro-FastAPI, OpenAI-compatible).
 * Maps each language persona to a distinct Kokoro voice.
 */

const axios = require('axios');

const KOKORO_VOICES = {
  rust: 'am_onyx',        // deep, deliberate (The Meticulous Engineer)
  go: 'am_adam',          // direct, no-nonsense (The Pragmatist)
  python: 'af_sky',       // young, expressive (The Gen-Z Creative)
  javascript: 'am_liam',  // energetic, fast (The Chaos Agent)
  typescript: 'af_nicole',// calm, reassuring (The Careful Editor)
  c: 'bm_george',         // wise, grave (The Elder Craftsman)
  java: 'bm_lewis',       // formal, corporate (The Corporate Consultant)
  lisp: 'bf_emma',        // meditative, abstract (The Philosopher)
};

class KokoroTTS {
  /**
   * @param {object} [options]
   * @param {string} [options.baseUrl]
   */
  constructor(options = {}) {
    this.baseUrl = (options.baseUrl || process.env.KOKORO_TTS_URL || 'https://kokoro.89-117-74-224.sslip.io').replace(/\/$/, '');
  }

  /**
   * Map a language/persona key to a Kokoro voice id.
   * @param {string} language
   * @returns {string}
   */
  getVoiceForLanguage(language) {
    return KOKORO_VOICES[language] || KOKORO_VOICES.javascript;
  }

  /**
   * Synthesize speech as MP3 bytes.
   * @param {string} text
   * @param {string} [language]
   * @returns {Promise<Buffer|null>}
   */
  async synthesize(text, language = 'javascript') {
    if (!text || !text.trim()) return null;
    const voice = this.getVoiceForLanguage(language);
    try {
      const response = await axios.post(
        `${this.baseUrl}/v1/audio/speech`,
        { input: text, voice, response_format: 'mp3' },
        { headers: { 'Content-Type': 'application/json' }, responseType: 'arraybuffer', timeout: 60_000 }
      );
      return Buffer.from(response.data);
    } catch (err) {
      console.warn('[KokoroTTS] synthesis error:', err.message);
      return null;
    }
  }
}

module.exports = KokoroTTS;
