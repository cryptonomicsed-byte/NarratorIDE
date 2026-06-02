/**
 * Infrastructure — resilient cache, per-endpoint WS rate limiting, LLM circuit breakers.
 *
 * Auto-detects Redis from REDIS_URL. If absent or unreachable, every component silently
 * falls back to in-process memory without requiring any config change.
 */

const NodeCache = require('node-cache');
const { RateLimiterMemory, RateLimiterRedis } = require('rate-limiter-flexible');

// Lazy Redis import — only attempted when REDIS_URL is set
let redisClient = null;
let redisReady = false;

function getRedis() {
  if (!process.env.REDIS_URL) return null;
  if (redisClient) return redisClient;
  try {
    const Redis = require('ioredis');
    redisClient = new Redis(process.env.REDIS_URL, {
      maxRetriesPerRequest: 1,
      lazyConnect: true,
      connectTimeout: 2000,
    });
    redisClient.connect()
      .then(() => { redisReady = true; })
      .catch((err) => {
        console.warn('[Infra] Redis unavailable, using in-memory fallback:', err.message);
        redisClient = null;
      });
    return redisClient;
  } catch (err) {
    console.warn('[Infra] ioredis load failed:', err.message);
    return null;
  }
}

// ─── Narration Cache ───────────────────────────────────────────────────────

const memCache = new NodeCache({ stdTTL: 3600, checkperiod: 600 });

async function cacheGet(key) {
  const redis = getRedis();
  if (redis && redisReady) {
    try { return await redis.get(key); } catch (_) {}
  }
  const v = memCache.get(key);
  return v === undefined ? null : v;
}

async function cacheSet(key, value, ttl = 3600) {
  const redis = getRedis();
  if (redis && redisReady) {
    try { await redis.set(key, value, 'EX', ttl); return; } catch (_) {}
  }
  memCache.set(key, value, ttl);
}

// ─── Per-Endpoint WS Rate Limiters ─────────────────────────────────────────
// Separate budgets for cheap events vs. expensive LLM-triggering events.

function makeLimiter(prefix, points, duration) {
  const redis = getRedis();
  if (redis) {
    try {
      return new RateLimiterRedis({ storeClient: redis, points, duration, keyPrefix: `ws:${prefix}` });
    } catch (_) {}
  }
  return new RateLimiterMemory({ points, duration });
}

const wsLimiters = {
  'code-change': makeLimiter('code_change', 20, 10),    // 20/10s — cheap, debounced upstream
  narrate:       makeLimiter('narrate', 5, 60),          // 5/60s — each triggers LLM call
  'terminal-input': makeLimiter('terminal_input', 100, 10), // 100/10s — local pty write
  _default:      makeLimiter('default', 60, 10),         // 60/10s catch-all
};

async function checkWsLimit(ip, msgType) {
  const limiter = wsLimiters[msgType] || wsLimiters._default;
  try {
    await limiter.consume(ip || 'unknown');
    return true;
  } catch (_) {
    return false;
  }
}

// ─── LLM Circuit Breaker ───────────────────────────────────────────────────
// Tracks failure counts per provider. Opens circuit after 5 failures in a
// rolling window; auto-closes after 60s to allow a retry.

const circuits = new Map();

function _circuit(provider) {
  if (!circuits.has(provider)) {
    circuits.set(provider, { failures: 0, state: 'closed', openedAt: 0 });
  }
  const c = circuits.get(provider);
  if (c.state === 'open' && Date.now() - c.openedAt > 60_000) {
    c.state = 'half-open';
    c.failures = 0;
  }
  return c;
}

function isProviderOpen(provider) {
  return _circuit(provider).state !== 'open';
}

function recordSuccess(provider) {
  const c = _circuit(provider);
  c.failures = 0;
  c.state = 'closed';
}

function recordFailure(provider) {
  const c = _circuit(provider);
  c.failures++;
  if (c.failures >= 5) {
    c.state = 'open';
    c.openedAt = Date.now();
    console.warn(`[Circuit] ${provider} OPEN — skipping for 60s`);
  }
}

function circuitStatus() {
  const out = {};
  for (const [provider, c] of circuits) out[provider] = c.state;
  return out;
}

module.exports = { cacheGet, cacheSet, checkWsLimit, isProviderOpen, recordSuccess, recordFailure, circuitStatus };
