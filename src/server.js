/**
 * Narrator IDE Server v2.0
 * Full browser IDE with Monaco, Terminal, Narration, Clawbot, and Thinking
 */

const express = require('express');
const WebSocket = require('ws');
const http = require('http');
const path = require('path');
require('dotenv').config();

const { rateLimit } = require('express-rate-limit');
const { logger, getHealth } = require('./logger');
const infra = require('./infrastructure');
const SandboxManager = require('./sandbox-manager');

const Narrator = require('./narrator');
const TTSEngine = require('./tts');
const FileSystemManager = require('./file-system');
const TerminalManager = require('./terminal-manager');
const GitManager = require('./git-manager');
const AnalyticsService = require('./analytics-service');
const ClawbotService = require('./clawbot-service');
const ThinkingNarrator = require('./thinking-narrator');
const PiBridge = require('./pi-bridge');
const WebSocketHandler = require('./websocket-handler');
const { VibeOrchestrator, AGENT_PERSONAS } = require('./vibe-orchestrator');
const VibeWebSocketHandler = require('./websocket-vibe-handler');
const { PERSONAS, TONES, getPersona, getTone } = require('./personas');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

// Middleware
app.use(express.json());

// REST rate limiting: 100 requests / 15 min per IP
app.use(rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 100,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Please try again later.' },
  skip: (req) => req.path === '/api/health',  // Health checks are never rate-limited
}));

// Determine workspace root (configurable via env)
const WORKSPACE_ROOT = process.env.WORKSPACE_ROOT || process.cwd();

// Auth Middleware (Phase 4)
const authMiddleware = (req, res, next) => {
  const apiKey = process.env.APP_API_KEY;
  if (!apiKey) return next(); // No key set, allow all

  const providedKey = req.headers['x-api-key'] || req.query.api_key;
  if (providedKey !== apiKey) {
    return res.status(401).json({ error: 'Unauthorized: Invalid API Key' });
  }
  next();
};

app.use('/api', authMiddleware);

// Initialize services
const narrator = new Narrator();
const tts = new TTSEngine();
const fileSystem = new FileSystemManager(WORKSPACE_ROOT);
const terminalManager = new TerminalManager(WORKSPACE_ROOT);
const gitManager = new GitManager(WORKSPACE_ROOT);
const analytics = new AnalyticsService();
const clawbotService = new ClawbotService();
const personaEngine = { getPersona, getTone };
const thinkingNarrator = new ThinkingNarrator(clawbotService, tts, personaEngine);
const piBridge = new PiBridge(thinkingNarrator);

// Initialize centralized WebSocket handler
const wsHandler = new WebSocketHandler(
  wss, narrator, tts, fileSystem, terminalManager, gitManager, analytics, clawbotService, thinkingNarrator, piBridge
);

// Initialize Vibe Coder (dual-model orchestrator)
const vibeOrchestrator = new VibeOrchestrator({ tts });
const vibeHandler = new VibeWebSocketHandler(wsHandler, vibeOrchestrator, fileSystem);

// Inject vibe handler into the main WS router
wsHandler.vibeHandler = vibeHandler;

// Initialize sandbox pool (gracefully no-ops if Docker unavailable)
const sandboxManager = new SandboxManager();
sandboxManager.initialize().catch(() => {});

// Start file watching
fileSystem.startWatching();

// Serve React app (production build) at /app/*
app.use('/app', express.static(path.join(__dirname, '../web/app/dist')));
app.get('/app', (req, res) => {
  res.sendFile(path.join(__dirname, '../web/app/dist/index.html'));
});
// SPA fallback: any /app/* that isn't a static asset gets index.html
app.get('/app/*', (req, res) => {
  res.sendFile(path.join(__dirname, '../web/app/dist/index.html'));
});

// Serve React app as new default
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, '../web/app/dist/index.html'));
});

// Serve Vibe Coder
app.get('/vibe', (req, res) => {
  res.sendFile(path.join(__dirname, '../web/vibe.html'));
});

// Serve original IDE
app.get('/ide', (req, res) => {
  res.sendFile(path.join(__dirname, '../web/ide.html'));
});

// Serve legacy UI at /classic
app.get('/classic', (req, res) => {
  res.sendFile(path.join(__dirname, '../web/index-modern.html'));
});

// Static files (legacy)
app.use(express.static(path.join(__dirname, '../web')));

// ── REST API ────────────────────────────────────────────────

app.get('/api/health', async (req, res) => {
  const health = await getHealth(wsHandler, narrator, tts, infra);
  health.workspace = WORKSPACE_ROOT;
  res.status(health.status === 'ok' ? 200 : 503).json(health);
});

app.get('/api/personas', (req, res) => {
  res.json(Object.entries(PERSONAS).map(([key, persona]) => ({
    id: key,
    name: persona.name,
    language: persona.language,
    voice: persona.voice
  })));
});

app.get('/api/tones', (req, res) => {
  res.json(Object.entries(TONES).map(([key, tone]) => ({
    id: key,
    name: tone.name,
    description: tone.description
  })));
});

app.get('/api/state', (req, res) => {
  res.json(narrator.getState());
});

app.get('/api/providers', (req, res) => {
  res.json({
    current: process.env.LLM_PROVIDER || 'claude',
    available: ['claude', 'ollama', 'hf', 'grok', 'deepseek', 'kimi'],
    clawbot: !!clawbotService.apiKey,
    piBridge: {
      active: piBridge.isActive(),
      persona: thinkingNarrator.currentPersona,
      tone: thinkingNarrator.currentTone,
    }
  });
});

app.get('/api/analytics', (req, res) => {
  res.json(analytics.getStats());
});

app.post('/api/narrate', async (req, res) => {
  const { text, language } = req.body;
  if (!text) return res.status(400).json({ error: 'text required' });

  try {
    const audioBuffer = await tts.synthesize(text, language || narrator.currentLanguage);
    if (audioBuffer) {
      res.set('Content-Type', 'audio/mpeg');
      res.send(audioBuffer);
    } else {
      res.json({ message: 'TTS not configured, text-only mode' });
    }
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ── PI Bridge (HTTP fallback for the pi extension) ─────────────
// Accepts a single message or a batch of messages:
//   { type: 'pi-session-start', meta: {...} }
//   { type: 'pi-event', chunk: {...}, language?: 'javascript' }
//   { type: 'pi-session-end' }
app.post('/api/pi/ingest', async (req, res) => {
  try {
    const messages = Array.isArray(req.body) ? req.body : [req.body];
    for (const m of messages) {
      if (!m || typeof m !== 'object') continue;
      switch (m.type) {
        case 'pi-session-start':
          piBridge.handleSessionStart(m.meta);
          break;
        case 'pi-event':
          await piBridge.handleEvent(m.chunk, m.language);
          break;
        case 'pi-session-end':
          await piBridge.handleSessionEnd();
          break;
      }
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// File system REST endpoints
app.get('/api/files', async (req, res) => {
  try {
    const tree = await fileSystem.getTree(req.query.path || '.');
    res.json(tree);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/files/read', async (req, res) => {
  try {
    const result = await fileSystem.readFile(req.query.path);
    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 404
app.use((req, res) => {
  res.status(404).json({ error: 'Not found' });
});

// ── Cleanup ─────────────────────────────────────────────────

function cleanup() {
  logger.info('Shutting down...');
  fileSystem.stopWatching();
  terminalManager.destroyAll();
  sandboxManager.destroyAll().finally(() => {
    server.close(() => process.exit(0));
  });
}

process.on('SIGINT', cleanup);
process.on('SIGTERM', cleanup);

// ── Start ───────────────────────────────────────────────────

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  logger.info({
    port: PORT,
    workspace: WORKSPACE_ROOT,
    tts: tts.apiKey ? 'elevenlabs' : 'sovereign-tts',
    llmProvider: process.env.LLM_PROVIDER || 'claude',
    clawbot: !!clawbotService.apiKey,
    vibeCoderModel: vibeOrchestrator.coderModel,
    vibeNarratorModel: vibeOrchestrator.narratorModel,
  }, `NarratorIDE v2.0 running on http://localhost:${PORT}`);
});
