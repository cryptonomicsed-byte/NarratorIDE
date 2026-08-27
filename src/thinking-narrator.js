/**
 * Thinking Narrator for NarratorIDE
 * Intercepts LLM reasoning tokens and converts them to persona-voiced narration.
 *
 * Two supported chunk sources:
 *   1. Internal — ClawbotService (Kimi/Moonshot reasoning_content)
 *   2. External — PiBridge (pi coding agent's live thinking stream, e.g. DeepSeek)
 */

const { EventEmitter } = require('events');
const { generateRaw } = require('./llm-provider');
const { getPersona } = require('./personas');

// Truncate tool arguments/results into a compact, narration-safe summary.
function summarizeArgs(args) {
  try {
    const s = JSON.stringify(args ?? {});
    return s.length > 300 ? s.slice(0, 300) + '…' : s;
  } catch {
    return '';
  }
}

function summarizeResult(result) {
  try {
    if (result == null) return '';
    if (typeof result === 'string') return result.length > 300 ? result.slice(0, 300) + '…' : result;
    const s = JSON.stringify(result);
    return s.length > 300 ? s.slice(0, 300) + '…' : s;
  } catch {
    return '';
  }
}

class ThinkingNarrator extends EventEmitter {
  /**
   * @param {import('./clawbot-service')} clawbotService
   * @param {import('./tts')} ttsEngine
   * @param {import('./personas')} personaEngine - the personas module (getPersona, getTone)
   */
  constructor(clawbotService, ttsEngine, personaEngine) {
    super();
    this.clawbot = clawbotService;
    this.tts = ttsEngine;
    this.personaEngine = personaEngine;

    /** @type {string[]} */
    this.thoughtBuffer = [];
    this.thoughtTimeout = null;
    /** @type {string[]} */
    this.outputBuffer = [];
    this.outputTimeout = null;
    this.isActive = false;
    this.currentPersona = 'javascript';
    this.currentTone = 'casual';

    /** Audio enabled for the active external session */
    this.externalEnableAudio = false;

    /** Milliseconds to wait before flushing buffered thoughts */
    this.batchInterval = 2000;
  }

  // ─── Internal session (Clawbot) ─────────────────────────────────────

  /**
   * Start a thinking-narration session driven by Clawbot
   * @param {string} prompt
   * @param {object} [codeContext] - { filename, content, language }
   * @param {object} [options]
   * @param {string} [options.persona]
   * @param {string} [options.tone]
   * @param {boolean} [options.enableAudio=false]
   */
  async startSession(prompt, codeContext, options = {}) {
    this.beginExternalSession(options);
    const enableAudio = options.enableAudio || false;

    try {
      for await (const chunk of this.clawbot.agenticCodeEdit(prompt, codeContext)) {
        if (!this.isActive) break;
        await this.ingestChunk(chunk, enableAudio);
      }
    } catch (err) {
      console.error('[ThinkingNarrator] session error:', err.message);
      this.emit('error', err);
    } finally {
      await this._finalizeSession(enableAudio);
    }
  }

  // ─── External session (PI bridge, HTTP, other feeds) ─────────────────

  /**
   * Begin a session whose chunks are pushed in externally via ingestChunk().
   * @param {object} [options]
   * @param {string} [options.persona]
   * @param {string} [options.tone]
   * @param {boolean} [options.enableAudio]
   */
  beginExternalSession(options = {}) {
    if (this.isActive) this.stopSession();

    this.isActive = true;
    if (options.persona) this.currentPersona = options.persona;
    if (options.tone) this.currentTone = options.tone;
    this.externalEnableAudio = !!options.enableAudio;

    this.emit('session-start', {
      persona: this.currentPersona,
      tone: this.currentTone,
      timestamp: new Date().toISOString(),
    });
  }

  /**
   * Ingest a single chunk from an external source.
   * @param {{type:'thinking'|'work'|'work_done'|'content'|'done', content?:*}} chunk
   * @param {boolean} [enableAudio] - if omitted, uses the value set at session start
   */
  async ingestChunk(chunk, enableAudio) {
    if (!this.isActive) return;

    const audio = enableAudio === undefined ? this.externalEnableAudio : !!enableAudio;

    switch (chunk.type) {
      case 'thinking':
        this.thoughtBuffer.push(chunk.content);
        this.emit('thinking-chunk', {
          content: chunk.content,
          persona: this.currentPersona,
          timestamp: new Date().toISOString(),
        });
        this.scheduleThoughtFlush(audio);
        break;

      case 'work':
        this.emit('work-start', {
          toolName: chunk.content?.toolName || chunk.content?.name || 'unknown',
          args: chunk.content?.args ?? chunk.content?.input,
          persona: this.currentPersona,
          timestamp: new Date().toISOString(),
        });
        await this.narrateWorkStart(chunk.content, audio);
        break;

      case 'work_done':
        this.emit('work-end', {
          toolName: chunk.content?.toolName || chunk.content?.name || 'unknown',
          result: chunk.content?.result,
          isError: !!chunk.content?.isError,
          persona: this.currentPersona,
          timestamp: new Date().toISOString(),
        });
        await this.narrateWorkDone(chunk.content, audio);
        break;

      case 'content':
        // Buffer content deltas (a single model answer arrives token-by-token)
        // and narrate them as one output instead of firing a narration + TTS
        // call per token.
        this.outputBuffer.push(String(chunk.content ?? ''));
        this.scheduleOutputFlush(audio);
        break;

      case 'done':
        await this._finalizeSession(audio);
        break;

      default:
        // Unknown chunk type — ignore gracefully
        break;
    }
  }

  /**
   * Explicitly end an external session (idempotent).
   * @returns {Promise<void>}
   */
  endExternalSession() {
    return this._finalizeSession(this.externalEnableAudio);
  }

  /**
   * Flush buffered thoughts, clear state, and mark the session complete.
   * Idempotent — safe to call after an explicit 'done' chunk.
   * @param {boolean} enableAudio
   */
  async _finalizeSession(enableAudio) {
    if (!this.isActive) return;

    this.isActive = false;
    this._clearTimeout();

    try {
      if (this.thoughtBuffer.length > 0) {
        await this.flushThoughtBuffer(enableAudio);
      }
      if (this.outputBuffer.length > 0) {
        await this.flushOutputBuffer(enableAudio);
      }
    } catch (err) {
      console.error('[ThinkingNarrator] finalize error:', err.message);
    }

    this.emit('session-complete', {
      persona: this.currentPersona,
      timestamp: new Date().toISOString(),
    });
  }

  // ─── Thought buffering ──────────────────────────────────────────────

  /**
   * Schedule a flush of the thought buffer after batchInterval
   * @param {boolean} enableAudio
   */
  scheduleThoughtFlush(enableAudio) {
    this._clearTimeout();
    this.thoughtTimeout = setTimeout(() => {
      this.flushThoughtBuffer(enableAudio).catch((err) => {
        console.error('[ThinkingNarrator] flush error:', err.message);
      });
    }, this.batchInterval);
  }

  /**
   * Schedule a flush of the output buffer after batchInterval.
   * @param {boolean} enableAudio
   */
  scheduleOutputFlush(enableAudio) {
    this._clearOutputTimeout();
    this.outputTimeout = setTimeout(() => {
      this.flushOutputBuffer(enableAudio).catch((err) => {
        console.error('[ThinkingNarrator] output flush error:', err.message);
      });
    }, this.batchInterval);
  }

  /**
   * Flush buffered content deltas — narrate the accumulated output once.
   * @param {boolean} [enableAudio=false]
   */
  async flushOutputBuffer(enableAudio = false) {
    if (this.outputBuffer.length === 0) return;
    const content = this.outputBuffer.join('');
    this.outputBuffer = [];
    this._clearOutputTimeout();
    await this.narrateOutput(content, enableAudio);
  }

  /**
   * Flush buffered thoughts — translate to persona voice and emit
   * @param {boolean} [enableAudio=false]
   */
  async flushThoughtBuffer(enableAudio = false) {
    if (this.thoughtBuffer.length === 0) return;

    const raw = this.thoughtBuffer.join(' ');
    this.thoughtBuffer = [];
    this._clearTimeout();

    const text = await this.translateThought(raw);

    const event = {
      text,
      persona: this.currentPersona,
      timestamp: new Date().toISOString(),
    };

    if (enableAudio) {
      const audio = await this.tts.synthesize(text, this.currentPersona);
      if (audio) event.audio = audio.toString('base64');
    }

    this.emit('thinking-narration', event);
  }

  /**
   * Summarize context into a first-person "as pi" narration line.
   * @param {string} context - what to summarize
   * @param {string} fallbackText - used if the LLM fails
   * @returns {Promise<string>}
   */
  async _summarize(context, fallbackText) {
    const persona = getPersona(this.currentPersona);
    const prompt = `You are pi, an autonomous coding agent, narrating your own work live in first person, as if thinking out loud to a colleague. Summarize WHAT you are doing or did and WHY — the reasoning behind it. Do not repeat raw text, code, or file contents.

${context}

Flavor (${persona.name}): ${persona.systemPrompt}

Respond with ONLY the spoken narration: first person ("I..."), 1-2 short sentences, no quotes, no markdown, no preamble, no code.`;

    try {
      const text = await generateRaw(prompt);
      const clean = String(text || '').trim().slice(0, 400);
      return clean || String(fallbackText || '').trim().slice(0, 400);
    } catch (err) {
      console.error('[ThinkingNarrator] summarize error:', err.message);
      return String(fallbackText || '').trim().slice(0, 400);
    }
  }

  /**
   * Summarize pi's line of thinking into a first-person narration.
   * @param {string} rawThought
   * @returns {Promise<string>}
   */
  async translateThought(rawThought) {
    return this._summarize(
      `Your current line of thinking:\n${String(rawThought).slice(0, 1000)}`,
      rawThought
    );
  }

  /**
   * Narrate the start of a tool call as pi explaining what it's doing.
   * @param {object} info - { toolName, args }
   * @param {boolean} [enableAudio=false]
   */
  async narrateWorkStart(info, enableAudio = false) {
    const toolName = info?.toolName || info?.name || 'a tool';
    const argsText = summarizeArgs(info?.args ?? info?.input);

    const text = await this._summarize(
      `You just started a tool call.\nTool: ${toolName}\nInput: ${argsText}`,
      `I'm running ${toolName}.`
    );

    const event = {
      text,
      toolName,
      args: info?.args ?? info?.input,
      persona: this.currentPersona,
      timestamp: new Date().toISOString(),
    };

    if (enableAudio) {
      const audio = await this.tts.synthesize(text, this.currentPersona);
      if (audio) event.audio = audio.toString('base64');
    }

    this.emit('action-narration', event);
  }

  /**
   * Narrate the completion of a tool call as pi explaining the outcome.
   * @param {object} info - { toolName, result, isError }
   * @param {boolean} [enableAudio=false]
   */
  async narrateWorkDone(info, enableAudio = false) {
    const toolName = info?.toolName || info?.name || 'a tool';
    const isError = !!info?.isError;
    const resultText = summarizeResult(info?.result);

    const text = await this._summarize(
      `You just finished the tool call "${toolName}".\nOutcome: ${isError ? 'error' : 'success'}\nResult: ${resultText}`,
      isError ? `${toolName} hit an error.` : `${toolName} finished.`
    );

    const event = {
      text,
      toolName,
      isError,
      persona: this.currentPersona,
      timestamp: new Date().toISOString(),
    };

    if (enableAudio) {
      const audio = await this.tts.synthesize(text, this.currentPersona);
      if (audio) event.audio = audio.toString('base64');
    }

    this.emit('output-narration', event);
  }

  /**
   * Narrate the final output in persona voice
   * @param {string} content
   * @param {boolean} [enableAudio=false]
   */
  async narrateOutput(content, enableAudio = false) {
    const text = await this._summarize(
      `You just produced this output or conclusion:\n${String(content).slice(0, 1000)}`,
      content
    );

    const event = {
      text,
      persona: this.currentPersona,
      timestamp: new Date().toISOString(),
    };

    if (enableAudio) {
      const audio = await this.tts.synthesize(text, this.currentPersona);
      if (audio) event.audio = audio.toString('base64');
    }

    this.emit('output-narration', event);
  }

  // ─── Control ────────────────────────────────────────────────────────

  /**
   * Stop the current session
   */
  stopSession() {
    this.isActive = false;
    this.thoughtBuffer = [];
    this.outputBuffer = [];
    this._clearTimeout();
    this._clearOutputTimeout();
  }

  /**
   * Change the active persona
   * @param {string} persona - language key (e.g. 'rust', 'javascript')
   */
  setPersona(persona) {
    this.currentPersona = persona;
  }

  /**
   * Change the active tone
   * @param {string} tone
   */
  setTone(tone) {
    this.currentTone = tone;
  }

  /**
   * Set the batch interval for thought flushing
   * @param {number} ms
   */
  setBatchInterval(ms) {
    this.batchInterval = ms;
  }

  /** @private */
  _clearTimeout() {
    if (this.thoughtTimeout) {
      clearTimeout(this.thoughtTimeout);
      this.thoughtTimeout = null;
    }
  }

  /** @private */
  _clearOutputTimeout() {
    if (this.outputTimeout) {
      clearTimeout(this.outputTimeout);
      this.outputTimeout = null;
    }
  }
}

module.exports = ThinkingNarrator;
