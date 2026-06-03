/**
 * Streaming LLM Router
 * Async generators that yield tokens in real-time from Claude or Ollama.
 * Replaces the blocking await pattern in llm-provider.js for the WebSocket path.
 */

const Anthropic = require('@anthropic-ai/sdk');
const axios = require('axios');

class StreamingLLMRouter {
  constructor(config = {}) {
    this.anthropicApiKey = config.anthropicApiKey || process.env.ANTHROPIC_API_KEY;
    this.ollamaUrl = config.ollamaUrl || process.env.OLLAMA_URL || 'http://localhost:11434';
    this.ollamaModel = config.ollamaModel || process.env.VIBE_NARRATOR_MODEL || process.env.OLLAMA_MODEL || 'qwen2.5:7b';
    this._anthropic = null;
  }

  _getAnthropic() {
    if (!this._anthropic) {
      this._anthropic = new Anthropic({ apiKey: this.anthropicApiKey });
    }
    return this._anthropic;
  }

  /**
   * Yield text tokens from the given provider as they arrive.
   * Falls back to Claude if provider is unknown or Ollama is unreachable.
   */
  async *stream(provider, prompt, systemPrompt) {
    const p = provider || process.env.LLM_PROVIDER || 'claude';
    if (p === 'ollama') {
      try {
        yield* this._streamOllama(prompt, systemPrompt);
        return;
      } catch (err) {
        console.warn('[StreamingLLM] Ollama failed, falling back to Claude:', err.message);
      }
    }
    yield* this._streamClaude(prompt, systemPrompt);
  }

  async *_streamClaude(prompt, systemPrompt) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30_000);

    const params = {
      model: process.env.CLAUDE_MODEL || 'claude-3-5-sonnet-20241022',
      max_tokens: 300,
      messages: [{ role: 'user', content: prompt }],
      stream: true,
    };
    if (systemPrompt) params.system = systemPrompt;

    try {
      const response = await this._getAnthropic().messages.create(params, { signal: controller.signal });
      for await (const event of response) {
        if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta') {
          yield event.delta.text;
        }
      }
    } finally {
      clearTimeout(timeout);
    }
  }

  // Reuses the NDJSON streaming pattern from vibe-orchestrator.js
  async *_streamOllama(prompt, systemPrompt) {
    const body = { model: this.ollamaModel, prompt, stream: true };
    if (systemPrompt) body.system = systemPrompt;

    const response = await axios({
      method: 'post',
      url: `${this.ollamaUrl}/api/generate`,
      data: body,
      responseType: 'stream',
      timeout: 30000,
    });

    let buf = '';
    for await (const raw of response.data) {
      buf += raw.toString();
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line);
          if (parsed.response) yield parsed.response;
        } catch (_) {}
      }
    }
    if (buf.trim()) {
      try {
        const parsed = JSON.parse(buf);
        if (parsed.response) yield parsed.response;
      } catch (_) {}
    }
  }
}

module.exports = { StreamingLLMRouter };
