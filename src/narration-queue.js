/**
 * NarrationQueue — per-client debounced narration pipeline
 *
 * Replaces the global isNarrating mutex in narrator.js with a per-client queue
 * that: debounces rapid keystrokes, consolidates changes per file, deduplicates
 * identical states, and streams LLM tokens → TTS audio chunks to the frontend
 * as they arrive instead of waiting for a full response.
 */

const crypto = require('crypto');
const { createPatch } = require('diff');
const { getPersona, getTone } = require('./personas');
const infra = require('./infrastructure');

class NarrationQueue {
  /**
   * @param {import('./streaming-llm-router').StreamingLLMRouter} streamingLlm
   * @param {import('./sovereign-tts-router').SovereignTTSRouter} ttsRouter
   * @param {(msg: object) => void} sendFn - sends a message to the owning client
   * @param {import('./narrator')} narratorRef - read-only reference for current persona/tone state
   */
  constructor(streamingLlm, ttsRouter, sendFn, narratorRef) {
    this.streamingLlm = streamingLlm;
    this.ttsRouter = ttsRouter;
    this.sendFn = sendFn;
    this.narratorRef = narratorRef;

    this._queue = [];
    this._isProcessing = false;
    this._debounceTimer = null;
    this._seenHashes = [];   // LRU cap of 100
    this._destroyed = false;
  }

  /**
   * Enqueue a code change. Debounces 800ms; consolidates same-file changes.
   * @param {{ filePath: string, before: string, after: string, language?: string, tone?: string }} change
   */
  enqueue(change) {
    if (this._destroyed) return;
    if (this._debounceTimer) clearTimeout(this._debounceTimer);
    // Cap queue size: keep last 20 entries per file by keeping only the latest change
    // per filePath in the queue — the consolidation in _processQueue handles the rest.
    if (this._queue.length >= 20) {
      this._queue = this._queue.slice(-10);
    }
    this._queue.push(change);
    this._debounceTimer = setTimeout(() => this._processQueue(), 800);
  }

  /** Cancel pending work and prevent future processing. */
  destroy() {
    this._destroyed = true;
    if (this._debounceTimer) clearTimeout(this._debounceTimer);
  }

  async _processQueue() {
    if (this._isProcessing || this._queue.length === 0 || this._destroyed) return;
    this._isProcessing = true;

    // Consolidate: keep only the last change per file path
    const consolidated = new Map();
    while (this._queue.length > 0) {
      const c = this._queue.shift();
      consolidated.set(c.filePath, c);
    }

    for (const [, change] of consolidated) {
      if (this._destroyed) break;

      const hash = crypto.createHash('sha256').update(change.after || '').digest('hex');
      if (this._seenHashes.includes(hash)) continue;

      this._seenHashes.push(hash);
      if (this._seenHashes.length > 100) this._seenHashes.shift();

      await this._narrate(change);
    }

    this._isProcessing = false;

    // If new changes arrived while we were processing, run again
    if (this._queue.length > 0 && !this._destroyed) this._processQueue();
  }

  async _narrate(change) {
    const language = change.language || this.narratorRef.currentLanguage;
    const tone = change.tone || this.narratorRef.currentTone;
    const persona = getPersona(language);

    const cacheKey = crypto.createHash('sha256')
      .update(`${change.after || ''}|${language}|${tone}`)
      .digest('hex');

    // Check narration cache before hitting the LLM
    const cached = await infra.cacheGet(cacheKey);
    if (cached) {
      this.sendFn({ type: 'narration-token', content: cached });
      try {
        const cachedStream = (async function* () { yield cached; })();
        const audioStream = this.ttsRouter.synthesizeStream(cachedStream, 'edge');
        for await (const audioChunk of audioStream) {
          if (this._destroyed) break;
          this.sendFn({ type: 'narration', data: { text: cached, language, tone, persona, audio: audioChunk.toString('base64'), timestamp: new Date() } });
        }
      } catch (err) {
        console.warn('[NarrationQueue] cache-hit TTS error:', err.message);
      }
      return;
    }

    const systemPrompt = this._buildSystem(persona, tone);
    const userPrompt = this._buildPrompt(change);
    const provider = process.env.LLM_PROVIDER || 'claude';

    if (!infra.isProviderOpen(provider)) {
      console.warn(`[NarrationQueue] Circuit open for ${provider}, skipping narration`);
      return;
    }

    try {
      let capturedText = '';
      const self = this;

      const teedStream = (async function* () {
        try {
          for await (const token of self.streamingLlm.stream(provider, userPrompt, systemPrompt)) {
            if (self._destroyed) break;
            capturedText += token;
            self.sendFn({ type: 'narration-token', content: token });
            yield token;
          }
          infra.recordSuccess(provider);
        } catch (err) {
          infra.recordFailure(provider);
          throw err;
        }
      })();

      const audioStream = this.ttsRouter.synthesizeStream(teedStream, 'edge');

      for await (const audioChunk of audioStream) {
        if (this._destroyed) break;
        this.sendFn({
          type: 'narration',
          data: { text: null, language, tone, persona, audio: audioChunk.toString('base64'), timestamp: new Date() },
        });
      }

      // Send final full-text message and populate cache
      if (capturedText) {
        this.sendFn({
          type: 'narration',
          data: { text: capturedText, language, tone, persona, audio: null, timestamp: new Date() },
        });
        await infra.cacheSet(cacheKey, capturedText);
      }
    } catch (err) {
      console.error('[NarrationQueue] pipeline error:', err.message);
    }
  }

  _buildSystem(persona, tone) {
    const toneConfig = getTone(tone);
    return `${persona.systemPrompt}

Additional tone direction: ${toneConfig ? toneConfig.styleGuide : ''}

You are narrating code changes as they happen. Keep narrations to 1-3 sentences, punchy and engaging.
Focus on WHAT changed and WHY it matters. Stay in character.`;
  }

  _buildPrompt(change) {
    const { filePath, before, after } = change;
    if (before && before !== after) {
      // Use unified diff for a precise, token-efficient change description
      const patch = createPatch(filePath || 'file', before, after, '', '');
      // Keep only the hunk lines (strip the header boilerplate)
      const diff = patch.split('\n').slice(4).join('\n').trim();
      return `Narrate this code change in ${filePath || 'the file'}:\n\n${diff}`;
    }
    return `Narrate the current code in ${filePath || 'the file'}:\n\n${(after || '').substring(0, 800)}`;
  }
}

module.exports = { NarrationQueue };
