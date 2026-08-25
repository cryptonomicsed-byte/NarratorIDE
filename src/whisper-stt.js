/**
 * Whisper STT — self-hosted speech-to-text on the Contabo VPS
 * (faster-whisper via openai-whisper-asr-webservice, OpenAI-compatible).
 * Accepts an audio Buffer and returns the transcript string.
 */

class WhisperSTT {
  /**
   * @param {object} [options]
   * @param {string} [options.baseUrl]
   * @param {string} [options.language]
   */
  constructor(options = {}) {
    this.baseUrl = (options.baseUrl || process.env.WHISPER_STT_URL || 'https://whisper.89-117-74-224.sslip.io').replace(/\/$/, '');
    this.language = options.language || process.env.WHISPER_LANGUAGE || 'en';
  }

  /**
   * Transcribe an audio buffer.
   * @param {Buffer} audioBuffer
   * @param {object} [opts]
   * @param {string} [opts.mimeType] - e.g. 'audio/webm', 'audio/mp3', 'audio/wav'
   * @param {string} [opts.filename]
   * @param {string} [opts.language] - override the default language
   * @returns {Promise<string>} transcript text ('' on failure)
   */
  async transcribe(audioBuffer, opts = {}) {
    if (!audioBuffer || audioBuffer.length === 0) return '';
    const mimeType = opts.mimeType || 'audio/webm';
    const filename = opts.filename || `audio.${(mimeType.split('/')[1] || 'webm').split(';')[0]}`;
    const language = opts.language || this.language;

    const form = new FormData();
    form.append('audio_file', new Blob([audioBuffer], { type: mimeType }), filename);

    try {
      const res = await fetch(
        `${this.baseUrl}/asr?task=transcribe&language=${encodeURIComponent(language)}&output=json`,
        { method: 'POST', body: form }
      );
      if (!res.ok) {
        console.warn('[WhisperSTT] upstream error:', res.status, await res.text().catch(() => ''));
        return '';
      }
      const data = await res.json();
      return (data.text || '').trim();
    } catch (err) {
      console.warn('[WhisperSTT] transcription error:', err.message);
      return '';
    }
  }
}

module.exports = WhisperSTT;
