# Voice services on the Contabo VPS

Self-hosted Kokoro TTS + Whisper STT, exposed over HTTPS via Caddy.

## Containers (running now)

```bash
# Kokoro TTS (Kokoro-FastAPI, OpenAI-compatible) — port 8880
docker run -d --name kokoro-tts --restart unless-stopped \
  -p 127.0.0.1:8880:8880 \
  ghcr.io/remsky/kokoro-fastapi-cpu:latest

# Whisper STT (faster-whisper, OpenAI-compatible) — port 9000
docker run -d --name whisper-stt --restart unless-stopped \
  -p 127.0.0.1:9000:9000 \
  -e ASR_MODEL=base -e ASR_ENGINE=faster_whisper \
  onerahmet/openai-whisper-asr-webservice:latest
```

## Endpoints

| Service | Endpoint | Notes |
|---------|----------|-------|
| Kokoro TTS | `POST /v1/audio/speech` `{input, voice, response_format:"mp3"}` | `GET /v1/audio/voices` lists voices |
| Whisper STT | `POST /asr?task=transcribe&language=en&output=json` (multipart `audio_file`) | returns `{text}` |

## Caddy (HTTPS)

Appended to `/etc/caddy/Caddyfile` (backup made before editing):

```
kokoro.89-117-74-224.sslip.io {
    reverse_proxy 127.0.0.1:8880
    encode gzip
}

whisper.89-117-74-224.sslip.io {
    reverse_proxy 127.0.0.1:9000
    request_body { max_size 25MB }
    encode gzip
}
```

Reload with `caddy validate --config /etc/caddy/Caddyfile && systemctl reload caddy`.

## Public URLs (used by NarratorIDE `.env`)

- `https://kokoro.89-117-74-224.sslip.io`
- `https://whisper.89-117-74-224.sslip.io`

## Troubleshooting

```bash
docker logs -f kokoro-tts     # model download happens on first boot
docker logs -f whisper-stt
curl https://kokoro.89-117-74-224.sslip.io/v1/audio/voices
```
