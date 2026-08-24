/**
 * PI Bridge — connects the pi coding agent's live thinking stream
 * (e.g. DeepSeek chain-of-thought) into the ThinkingNarrator.
 *
 * pi sends mapped chunks over WebSocket or REST; this service turns them
 * into persona-voiced narration. It auto-detects the persona from the
 * language of the file being worked on, or falls back to env config.
 */

const path = require('path');

const EXT_TO_LANGUAGE = {
  '.js': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript', '.jsx': 'javascript',
  '.ts': 'typescript', '.tsx': 'typescript',
  '.rs': 'rust',
  '.go': 'go',
  '.py': 'python',
  '.c': 'c', '.h': 'c',
  '.java': 'java',
  '.lisp': 'lisp', '.clj': 'lisp', '.cljs': 'lisp', '.el': 'lisp', '.scm': 'lisp',
  '.rb': 'ruby',
  '.swift': 'swift',
  '.php': 'php',
  '.sh': 'javascript', '.bash': 'javascript', '.zsh': 'javascript',
  '.css': 'javascript', '.html': 'javascript', '.json': 'javascript',
  '.md': 'typescript', '.yml': 'typescript', '.yaml': 'typescript',
};

class PiBridge {
  /**
   * @param {import('./thinking-narrator')} thinkingNarrator
   * @param {object} [options]
   * @param {string} [options.defaultPersona]
   * @param {string} [options.defaultTone]
   * @param {boolean} [options.enableAudio]
   */
  constructor(thinkingNarrator, options = {}) {
    this.thinkingNarrator = thinkingNarrator;
    this.defaultPersona = options.defaultPersona || process.env.PI_BRIDGE_PERSONA || 'javascript';
    this.defaultTone = options.defaultTone || process.env.PI_BRIDGE_TONE || 'casual';
    this.enableAudio = options.enableAudio !== undefined
      ? !!options.enableAudio
      : process.env.PI_BRIDGE_ENABLE_AUDIO === 'true';

    this.currentLanguage = null;
    this.sessionEnableAudio = this.enableAudio;
    this.sessionActive = false;
  }

  /**
   * Map a filename to a NarratorIDE language key (persona), if known.
   * @param {string} [filename]
   * @returns {string|null}
   */
  detectLanguage(filename) {
    if (!filename) return null;
    const ext = path.extname(String(filename)).toLowerCase();
    return EXT_TO_LANGUAGE[ext] || null;
  }

  /**
   * Begin a narration session for an incoming pi agent run.
   * @param {object} [meta] - { prompt, model, cwd, filename, language, persona, tone, enableAudio }
   * @returns {{persona:string, tone:string, language:string|null}}
   */
  handleSessionStart(meta = {}) {
    const language = meta.language
      || this.detectLanguage(meta.filename)
      || this.currentLanguage;

    const persona = meta.persona || (language ? language : this.defaultPersona);
    const tone = meta.tone || this.defaultTone;
    const enableAudio = meta.enableAudio !== undefined ? !!meta.enableAudio : this.enableAudio;

    this.currentLanguage = language;
    this.sessionEnableAudio = enableAudio;
    this.sessionActive = true;

    this.thinkingNarrator.beginExternalSession({ persona, tone, enableAudio });

    return { persona, tone, language };
  }

  /**
   * Feed a mapped chunk into the narrator. Chunks:
   *   { type: 'thinking'|'action'|'content'|'done', content? }
   * @param {object} chunk
   * @param {string} [language] - update persona on the fly when the file language changes
   * @returns {Promise<void>}
   */
  async handleEvent(chunk, language) {
    if (!this.sessionActive) {
      // Implicit session start if the peer skipped session-start
      this.handleSessionStart({ language });
    }

    if (language && language !== this.currentLanguage) {
      this.currentLanguage = language;
      this.thinkingNarrator.setPersona(language);
    }

    await this.thinkingNarrator.ingestChunk(chunk, this.sessionEnableAudio);
  }

  /**
   * End the current narration session (idempotent).
   * @returns {Promise<void>}
   */
  handleSessionEnd() {
    if (!this.sessionActive) return Promise.resolve();
    this.sessionActive = false;
    return this.thinkingNarrator.endExternalSession();
  }

  /** @returns {boolean} */
  isActive() {
    return this.sessionActive;
  }
}

module.exports = PiBridge;
