# narrator-bridge (pi extension)

Streams pi's live thinking (e.g. DeepSeek chain-of-thought) into NarratorIDE for
persona-voiced narration.

This is the vendored copy of the extension for versioning alongside NarratorIDE.

## Install

Copy (or symlink) it into pi's global extension directory so it's auto-discovered:

```bash
mkdir -p ~/.pi/agent/extensions
cp narrator-bridge.ts ~/.pi/agent/extensions/narrator-bridge.ts
```

Then restart pi, or in a running session run `/reload`. Use `/narrator` in pi to
check status or toggle the bridge.

## Config (optional env vars)

| Var | Default | Purpose |
|-----|---------|---------|
| `NARRATOR_BRIDGE_URL` | `ws://localhost:3000` | NarratorIDE WebSocket |
| `NARRATOR_BRIDGE_API_KEY` | *(empty)* | matches server `APP_API_KEY`, if set |
| `NARRATOR_BRIDGE_PERSONA` | auto-detect | force a persona (rust/go/python/…) |
| `NARRATOR_BRIDGE_TONE` | `casual` | tone override |
| `NARRATOR_BRIDGE_ENABLE_AUDIO` | `false` | TTS audio |
| `NARRATOR_BRIDGE_ENABLED` | `true` | master switch |
