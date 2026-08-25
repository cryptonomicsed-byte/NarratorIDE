# 🎙️ NarratorIDE ⇄ pi Integration

Streams pi's live **thinking** (e.g. DeepSeek `deepseek-v4-pro` chain-of-thought at
`PI_REASONING_LEVEL=high`) into NarratorIDE, which translates each reasoning token
into **persona-voiced narration** and broadcasts it to the NarratorIDE UI (and, via
`PI_BRIDGE_ENABLE_AUDIO=true`, as speech).

## How it works

```
pi (deepseek reasoning stream)
   │  extension ~/.pi/agent/extensions/narrator-bridge.ts
   │  - pi.on("message_update") → maps deltas → chunks
   │  - WebSocket (Node 22 built-in) → ws://localhost:3000
   ▼
NarratorIDE
   │  websocket-handler.js  (pi-session-start / pi-event / pi-session-end)
   │  src/pi-bridge.js      (persona auto-detect + session mgmt)
   ▼
src/thinking-narrator.js
   - buffers "thinking" chunks, translateThought() → persona voice
   - narrateAction / narrateOutput, optional TTS
   ▼
Browser UI  (broadcast: thinking-chunk, thinking-narration, action-narration, …)
```

## Chunk mapping

| pi `message_update` delta | NarratorIDE chunk |
|---------------------------|-------------------|
| `thinking_delta`          | `{ type: "thinking", content }` |
| `text_delta`              | `{ type: "content", content }` |
| `toolcall_end`            | `{ type: "action", content: toolCall }` |
| `done` / `error`          | `{ type: "done" }` |

## Setup

### 1. NarratorIDE (server)

```bash
cd /Users/bino/NarratorIDE
npm install
cp .env.example .env
```

Set the narration LLM (optional but recommended — make it the same model that's
thinking, for a self-consistent loop):

```env
LLM_PROVIDER=deepseek
DEEPSEEK_API_KEY=sk-your_key_here
DEEPSEEK_MODEL=deepseek-chat
```

Bridge defaults (all optional):

```env
PI_BRIDGE_PERSONA=javascript   # fallback persona when file language can't be detected
PI_BRIDGE_TONE=casual
PI_BRIDGE_ENABLE_AUDIO=false
```

Start:

```bash
npm start   # http://localhost:3000
```

### 2. pi (extension)

The extension at `~/.pi/agent/extensions/narrator-bridge.ts` is auto-discovered.
Reload pi (`/reload`) or restart, then just use pi normally — every prompt's
reasoning is narrated into NarratorIDE.

Optional env overrides (set in your shell before launching pi):

```bash
export NARRATOR_BRIDGE_URL=ws://localhost:3000   # default
export NARRATOR_BRIDGE_API_KEY=...               # only if APP_API_KEY is set on the server
export NARRATOR_BRIDGE_PERSONA=rust              # force a persona
export NARRATOR_BRIDGE_TONE=brutal               # force a tone
export NARRATOR_BRIDGE_ENABLE_AUDIO=true         # TTS
export NARRATOR_BRIDGE_ENABLED=false             # master switch
```

In-session control:

```
/narrator         # status (on/off, connected, persona)
/narrator off     # disable the bridge
/narrator on      # re-enable
```

## Transports

- **WebSocket** (primary): the extension connects to `ws://localhost:3000`.
- **HTTP** (fallback): `POST /api/pi/ingest` accepts one message or a batch:

```bash
curl -X POST http://localhost:3000/api/pi/ingest \
  -H 'Content-Type: application/json' \
  -d '[
    {"type":"pi-session-start","meta":{"filename":"src/main.rs"}},
    {"type":"pi-event","chunk":{"type":"thinking","content":"the borrow checker..."}},
    {"type":"pi-event","chunk":{"type":"done"}},
    {"type":"pi-session-end"}
  ]'
```

## Status

`GET /api/providers` now reports the bridge state:

```json
{
  "current": "deepseek",
  "available": ["claude","ollama","hf","grok","deepseek","kimi"],
  "piBridge": { "active": false, "persona": "javascript", "tone": "casual" }
}
```

## Voice

### TTS (narration → speech)

Two providers, selected via `TTS_PROVIDER`:

| Provider | Where | Cost | Notes |
|----------|-------|------|-------|
| **Kokoro** *(default)* | Contabo VPS (`kokoro.89-117-74-224.sslip.io`) | free, unlimited | Open-source 82M model via Kokoro-FastAPI. Persona→voice map in `src/kokoro-tts.js`. |
| **ElevenLabs** | `api.elevenlabs.io` | free-tier quota | Reuses Vantage Voice's key (`~/.vv-cascade-keys.env`). Persona→voice map in `src/tts.js`. |
| `auto` | — | — | ElevenLabs if key present, else Kokoro. |

Enable audio for pi narrations with `PI_BRIDGE_ENABLE_AUDIO=true`.

### STT (voice input → pi)

1. NarratorIDE UI mic button records audio (MediaRecorder).
2. `POST /api/voice/transcribe` forwards the audio to **Whisper** on the VPS
   (`whisper.89-117-74-224.sslip.io`, faster-whisper, OpenAI-compatible).
3. The transcript is POSTed to the pi **voice injector**
   (`http://127.0.0.1:8643/prompt`), which the `narrator-bridge` extension runs
   inside the pi process.
4. The extension calls `pi.sendUserMessage(text)` — pi treats it as a typed
   prompt, and its DeepSeek reasoning is narrated back (closing the loop).

## Files changed

- `src/thinking-narrator.js` — added external-session API (`beginExternalSession`,
  `ingestChunk`, `endExternalSession`); Clawbot path unchanged.
- `src/pi-bridge.js` — new: maps pi chunks + language→persona auto-detection.
- `src/websocket-handler.js` — new WS messages `pi-session-start/pi-event/pi-session-end`.
- `src/server.js` — instantiates `PiBridge`, adds `POST /api/pi/ingest`, exposes state.
- `src/llm-provider.js` — added `deepseek` provider (`DEEPSEEK_API_KEY`/`DEEPSEEK_MODEL`).
- `.env.example` — added DeepSeek + `PI_BRIDGE_*` config.
- `~/.pi/agent/extensions/narrator-bridge.ts` — the pi-side extension.
