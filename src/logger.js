/**
 * Structured logger (pino) + rich /api/health check.
 * Dev: pretty-printed colour output. Prod: JSON lines for log aggregators.
 */

const pino = require('pino');

const logger = pino({
  level: process.env.LOG_LEVEL || 'info',
  base: { service: 'narrator-ide' },
  transport: process.env.NODE_ENV !== 'production'
    ? { target: 'pino-pretty', options: { colorize: true, translateTime: 'HH:MM:ss', ignore: 'pid,hostname,service' } }
    : undefined,
});

/**
 * Returns a health object suitable for the /api/health response.
 * Checks the active LLM provider, TTS reachability, and circuit states.
 */
async function getHealth(wsHandler, narrator, tts, infra) {
  const provider = process.env.LLM_PROVIDER || 'claude';
  const health = {
    status: 'ok',
    version: '2.0.0',
    timestamp: new Date().toISOString(),
    uptime: Math.round(process.uptime()),
    memory: {
      heapUsedMB: Math.round(process.memoryUsage().heapUsed / 1024 / 1024),
      rssMB: Math.round(process.memoryUsage().rss / 1024 / 1024),
    },
    clients: wsHandler ? wsHandler.clients.size : 0,
    narrator: {
      language: narrator ? narrator.currentLanguage : null,
      tone: narrator ? narrator.currentTone : null,
    },
    tts: tts && typeof tts._resolveProvider === 'function'
      ? tts._resolveProvider()
      : (tts && tts.apiKey ? 'elevenlabs' : 'sovereign-tts'),
    llm: { provider, circuits: infra ? infra.circuitStatus() : {} },
    services: {},
  };

  // Check active LLM provider reachability
  if (provider === 'ollama' || provider === 'kimi') {
    const ollamaUrl = process.env.OLLAMA_URL || 'http://localhost:11434';
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 2000);
      const res = await fetch(`${ollamaUrl}/api/tags`, { signal: ctrl.signal });
      clearTimeout(t);
      health.services.ollama = res.ok ? 'connected' : 'degraded';
    } catch (_) {
      health.services.ollama = 'disconnected';
      health.status = 'degraded';
    }
  } else if (provider === 'claude') {
    health.services.claude = process.env.ANTHROPIC_API_KEY ? 'key-present' : 'no-key';
    if (!process.env.ANTHROPIC_API_KEY) health.status = 'degraded';
  }

  // Check Edge-TTS reachability (requires internet) — only relevant when no
  // ElevenLabs key and no Kokoro service are configured.
  const resolvedTts = tts && typeof tts._resolveProvider === 'function' ? tts._resolveProvider() : null;
  if (!tts || (!tts.apiKey && resolvedTts !== 'kokoro')) {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 2000);
      await fetch('https://speech.platform.bing.com', { method: 'HEAD', signal: ctrl.signal });
      clearTimeout(t);
      health.services.edgeTTS = 'reachable';
    } catch (_) {
      health.services.edgeTTS = 'unreachable';
      // Not fatal — browser SpeechSynthesis is the fallback
    }
  }

  return health;
}

module.exports = { logger, getHealth };
