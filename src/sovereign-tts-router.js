/**
 * Sovereign TTS Router
 * Eliminates the hard ElevenLabs dependency by providing server-side alternatives.
 * Priority: Edge TTS (free, cloud) → OpenAI TTS (cheap) → null (triggers browser SpeechSynthesis fallback)
 *
 * Consumes a text token stream, buffers to sentence boundaries, and yields MP3 audio Buffer chunks.
 * First audio chunk arrives in ~500ms instead of 3–5s with the full-response approach.
 */

let MsEdgeTTS, OUTPUT_FORMAT;
try {
  ({ MsEdgeTTS, OUTPUT_FORMAT } = require('msedge-tts'));
} catch (_) {
  console.warn('[SovereignTTS] msedge-tts not available; Edge TTS disabled');
}

let OpenAI;
try {
  OpenAI = require('openai');
} catch (_) {}

// Matches sentence endings followed by whitespace
const SENTENCE_END_RE = /(?<=[.!?])\s+/;

class SovereignTTSRouter {
  constructor(config = {}) {
    this.openaiApiKey = config.openaiApiKey || process.env.OPENAI_API_KEY;
    this._edgeTTS = null;
    this._edgeVoice = null;
    this._openai = null;
  }

  /**
   * Consume a text token async generator, synthesize audio sentence by sentence.
   * Yields raw MP3 Buffer chunks as they become available.
   * engine: 'edge' | 'openai' | auto-select based on available keys
   */
  async *synthesizeStream(textStream, engine) {
    const eng = engine || this._selectEngine();
    let buffer = '';

    for await (const token of textStream) {
      buffer += token;
      // Flush ALL complete sentences available — not just the first one
      const parts = buffer.split(SENTENCE_END_RE);
      // The last element is either an incomplete sentence or empty — keep as buffer
      buffer = parts.pop() ?? '';
      for (const sentence of parts) {
        const s = sentence.trim();
        if (s) yield* this._generate(s, eng);
      }
    }

    if (buffer.trim()) yield* this._generate(buffer.trim(), eng);
  }

  _selectEngine() {
    if (MsEdgeTTS) return 'edge';
    if (this.openaiApiKey && OpenAI) return 'openai';
    return 'none';
  }

  async *_generate(text, engine) {
    if (engine === 'edge') yield* this._generateEdge(text);
    else if (engine === 'openai') yield* this._generateOpenAI(text);
    // 'none': yield nothing — browser SpeechSynthesis handles it client-side
  }

  async *_generateEdge(text, voice = 'en-US-AndrewNeural') {
    try {
      if (!this._edgeTTS || this._edgeVoice !== voice) {
        this._edgeTTS = new MsEdgeTTS();
        await this._edgeTTS.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_96KBITRATE_MONO_MP3);
        this._edgeVoice = voice;
      }
      const { audioStream } = await this._edgeTTS.toStream(text);
      for await (const chunk of audioStream) {
        yield chunk;
      }
    } catch (err) {
      // Reset cached instance so the next call re-initialises from scratch
      this._edgeTTS = null;
      this._edgeVoice = null;
      console.warn('[SovereignTTS] Edge TTS error:', err.message);
    }
  }

  async *_generateOpenAI(text) {
    try {
      if (!this._openai) {
        this._openai = new OpenAI({ apiKey: this.openaiApiKey });
      }
      const response = await this._openai.audio.speech.create({
        model: 'tts-1',
        voice: 'onyx',
        input: text,
        response_format: 'mp3',
      });
      const buf = Buffer.from(await response.arrayBuffer());
      yield buf;
    } catch (err) {
      console.warn('[SovereignTTS] OpenAI TTS error:', err.message);
    }
  }

  /**
   * Get the Edge TTS voice mapped to a persona language.
   * Mirrors the voice mapping in tts.js for consistency.
   */
  getVoiceForLanguage(language) {
    const map = {
      rust: 'en-US-GuyNeural',
      go: 'en-US-ChristopherNeural',
      python: 'en-US-JennyNeural',
      javascript: 'en-US-AndrewNeural',
      typescript: 'en-US-EricNeural',
      c: 'en-GB-RyanNeural',
      java: 'en-US-BrianNeural',
      lisp: 'en-GB-SoniaNeural',
    };
    return map[language] || 'en-US-AndrewNeural';
  }
}

module.exports = { SovereignTTSRouter };
