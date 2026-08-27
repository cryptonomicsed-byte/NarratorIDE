/**
 * Text-to-Speech integration with ElevenLabs
 * Converts narrations to audio with persona-specific voices
 */

const axios = require('axios');
const { EventEmitter } = require('events');
const { getPersona } = require('./personas');

class TTSEngine extends EventEmitter {
  constructor(options = {}) {
    super();
    this.apiKey = options.apiKey || process.env.ELEVENLABS_API_KEY;
    this.baseUrl = 'https://api.elevenlabs.io/v1';
    this.modelId = options.modelId || process.env.ELEVENLABS_MODEL || 'eleven_flash_v2_5';
    this.currentVoice = 'onyx'; // default voice
    // TTS provider: 'elevenlabs' | 'kokoro' | 'auto' (ElevenLabs if key present, else Kokoro)
    this.provider = options.provider || process.env.TTS_PROVIDER || 'auto';
    this.kokoro = options.kokoro || null; // lazy KokoroTTS instance
    this.isAudioPlaying = false;

    // Backpressure: serialize TTS requests and drop new ones when a backlog
    // forms, so a burst of narration events (e.g. pi's thinking stream) can't
    // pile up concurrent synthesis calls until they all time out.
    this._ttsChain = Promise.resolve();
    this._ttsPending = 0;
    this._ttsMaxPending = 4;

    // Voice stability settings
    this.voiceSettings = {
      stability: 0.5,
      similarity_boost: 0.75
    };
  }

  /**
   * Get voice ID for a persona
   */
  getVoiceForPersona(language) {
    const persona = getPersona(language);
    return this.getVoiceId(persona.voice);
  }

  /**
   * Map voice names to ElevenLabs voice IDs
   */
  getVoiceId(voiceName) {
    // Current ElevenLabs premade voices (verified on the free tier, 2026)
    const voices = {
      onyx: 'nPczCjzI2devNBz1zQrb',     // Brian — deep, resonant (Rust)
      eric: 'iP95p4xoKVk53GoZ742B',     // Chris — casual, down-to-earth (Go)
      alloy: 'EXAVITQu4vr4xnSDxMaL',    // Sarah — young, professional (Python)
      shimmer: 'IKne3meq5aSn9XLyUdCD',  // Charlie — deep, energetic (JavaScript/Lisp)
      sage: 'pqHfZKP75CvOlQylNhV4',     // Bill — wise, mature (C)
      nova: 'cjVigY5qzO86Huf0OWal',     // Eric — smooth, trustworthy (Java)
      echo: 'Xb7hH8MSUJpSbSDYk0k2',     // Alice — clear, educator (TypeScript)
    };

    return voices[voiceName] || voices.alloy;
  }

  /**
   * Resolve which provider to use for this call.
   * @returns {'elevenlabs'|'kokoro'}
   */
  _resolveProvider() {
    if (this.provider === 'kokoro') return 'kokoro';
    if (this.provider === 'elevenlabs') return 'elevenlabs';
    // 'auto': prefer ElevenLabs when a key is present, otherwise Kokoro
    return this.apiKey ? 'elevenlabs' : 'kokoro';
  }

  /**
   * Convert text to speech using the selected provider.
   * @param {string} text
   * @param {string} [language]
   * @returns {Promise<Buffer|null>}
   */
  async synthesize(text, language = 'javascript') {
    const provider = this._resolveProvider();

    // Skip instead of queueing indefinitely: if too many requests are already
    // waiting, drop this one so the queue drains instead of timing out.
    if (this._ttsPending >= this._ttsMaxPending) {
      this.emit('skip', { reason: 'tts-backlog' });
      return null;
    }

    this._ttsPending++;
    const run = () => {
      try {
        return provider === 'kokoro'
          ? this._synthesizeKokoro(text, language)
          : this._synthesizeElevenLabs(text, language);
      } finally {
        this._ttsPending--;
      }
    };

    const result = this._ttsChain.then(run, run);
    // Keep the chain alive even if this request throws.
    this._ttsChain = result.catch(() => {});
    return result;
  }

  /**
   * Self-hosted Kokoro TTS (open-source, keyless, runs on the Contabo VPS).
   */
  async _synthesizeKokoro(text, language) {
    if (!this.kokoro) {
      const KokoroTTS = require('./kokoro-tts');
      this.kokoro = new KokoroTTS();
    }
    const audioBuffer = await this.kokoro.synthesize(text, language);
    if (audioBuffer) {
      this.emit('synthesis-complete', { text, language, audioBuffer, provider: 'kokoro' });
    } else {
      this.emit('skip', { reason: 'kokoro-unavailable' });
    }
    return audioBuffer;
  }

  /**
   * Convert text to speech using ElevenLabs.
   */
  async _synthesizeElevenLabs(text, language) {
    if (!this.apiKey) {
      console.warn('ElevenLabs API key not configured. Skipping TTS.');
      this.emit('skip', { reason: 'no-api-key' });
      return null;
    }

    try {
      const voiceId = this.getVoiceForPersona(language);

      const response = await axios.post(
        `${this.baseUrl}/text-to-speech/${voiceId}/stream`,
        {
          text,
          model_id: this.modelId,
          voice_settings: this.voiceSettings
        },
        {
          headers: {
            'xi-api-key': this.apiKey,
            'Content-Type': 'application/json'
          },
          responseType: 'arraybuffer'
        }
      );

      this.emit('synthesis-complete', {
        text,
        language,
        audioBuffer: response.data,
        provider: 'elevenlabs'
      });

      return response.data;
    } catch (error) {
      console.error('TTS synthesis error:', error.message);
      this.emit('error', error);
      return null;
    }
  }

  /**
   * Play audio (in browser environment)
   */
  playAudio(audioBuffer) {
    if (typeof window === 'undefined') {
      console.log('TTS playback only works in browser environment');
      return;
    }

    try {
      const audioContext = new (window.AudioContext || window.webkitAudioContext)();
      audioContext.decodeAudioData(audioBuffer, (audioBuffer) => {
        const source = audioContext.createBufferSource();
        source.buffer = audioBuffer;
        source.connect(audioContext.destination);
        source.start(0);
        
        this.isAudioPlaying = true;
        source.onended = () => {
          this.isAudioPlaying = false;
          this.emit('playback-complete');
        };
      });
    } catch (error) {
      console.error('Audio playback error:', error);
      this.emit('error', error);
    }
  }

  /**
   * Synthesize and store audio for later playback
   */
  async generateAudioFile(text, language = 'javascript') {
    const audioBuffer = await this.synthesize(text, language);
    
    if (!audioBuffer) {
      return null;
    }

    // Create a blob (for browser) or buffer (for Node.js)
    if (typeof Blob !== 'undefined') {
      return new Blob([audioBuffer], { type: 'audio/mpeg' });
    }
    
    return Buffer.from(audioBuffer);
  }

  /**
   * Change voice style (affects all future TTS)
   */
  setVoiceSettings(settings) {
    this.voiceSettings = {
      ...this.voiceSettings,
      ...settings
    };
    this.emit('voice-settings-changed', this.voiceSettings);
  }

  /**
   * Get list of available voices
   */
  getAvailableVoices() {
    return [
      { name: 'onyx', description: 'Brian — deep, resonant (Rust)' },
      { name: 'eric', description: 'Chris — casual, direct (Go)' },
      { name: 'alloy', description: 'Sarah — young, energetic (Python)' },
      { name: 'shimmer', description: 'Charlie — deep, energetic (JavaScript/Lisp)' },
      { name: 'sage', description: 'Bill — wise, contemplative (C)' },
      { name: 'nova', description: 'Eric — smooth, corporate (Java)' },
      { name: 'echo', description: 'Alice — clear, reassuring (TypeScript)' }
    ];
  }
}

module.exports = TTSEngine;
