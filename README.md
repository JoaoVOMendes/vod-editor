# VOD Editor Studio

> [English](README.md) | [Português (BR)](README.pt-BR.md)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/Node.js-%3E%3D20-339933.svg)](package.json)
[![Docker Ready](https://img.shields.io/badge/Docker-CPU%20%26%20GPU-2496ED.svg)](docker-compose.yml)

**100% open-source, local-first AI VOD clipping studio.** Turn long Twitch, YouTube, or local recordings into vertical `9:16` clips (`1080×1920`) with audiovisual peak detection, word-level local Whisper transcription, and burned-in `.ass` dynamic captions — with **zero watermarks**, **zero per-minute credits**, and **full BYOK / offline support**.

---

## Quickstart (3 Commands)

### Option 1: Docker Compose (Recommended — includes Node.js, FFmpeg, yt-dlp & faster-whisper)

```bash
cp .env.example .env
docker compose --profile cpu up -d --build
# Open http://localhost:3470
```

Want a local GPU or bundled Ollama LLM? Use the `gpu` or `local-ai` profiles:

```bash
docker compose --profile gpu --profile local-ai up -d --build
```

### Option 2: Bare-Metal Local Setup

Requirements: **Node.js 20+** and **FFmpeg / FFprobe** on `PATH` (optional: Python + `faster-whisper`, `yt-dlp`, Ollama, or Gemini API key).

```bash
npm install
npm start
# Open http://localhost:3470
```

On Windows, you can also run `iniciar.bat`.

---

## Why Self-Hosted VOD Editor vs. Paid SaaS Clippers?

| Capability | Self-Hosted OSS (Free + BYOK) | Paid SaaS Clippers (e.g., Opus Clip / Descript) |
| :--- | :--- | :--- |
| **Core clipping, 9:16 framing & `.ass` captions** | Unlimited, free forever (MIT) | Monthly credit / minute caps |
| **Offline Demo & heuristic scoring** | Works 100% offline with zero API keys | Cloud-only |
| **AI Ranking (BYOK)** | Ollama (local) or Gemini API key | Proprietary black-box billing |
| **Local Whisper transcription** | `faster-whisper` (`int8` CPU, VAD filter) | Cloud upload required |
| **Media privacy** | Files stay on your machine / volume | Uploaded to third-party servers |
| **Export presets** | `split-cam`, `blur-bg`, `crop-center`, `original-16x9` | Watermarked on free tiers |

---

## Key Features

- **Flexible VOD Ingestion**: Local file picker (`/api/fs/browse`), streaming HTTP uploads, direct Twitch/YouTube downloads via `yt-dlp`, or instant **Demo VOD (2m30s)** generation (`POST /api/projects/demo`) for zero-setup testing.
- **Multimodal Signal & Highlight Engine**:
  - Streaming `8 kHz` PCM audio RMS baseline (`60s` sliding window) + FFmpeg scene-cut density (`fps=2,gt(scene,0.22)`).
  - Speech-boundary window snapping (`60s–120s` default) and IoU deduplication (`> 0.40`).
  - Weighted PT-BR / EN dictionaries + free-form prompt targeting (`"moments I died laughing"`) + optional Ollama / Gemini Vision keyframe scoring.
- **Word-Level Subtitles & 9:16 Rendering**:
  - Parses `.srt` / `.vtt` or runs `scripts/transcribe.py` (`faster-whisper` CPU `int8` with `word_timestamps=True`).
  - Dynamic `.ass` caption presets (`reels-pop`, `tiktok-karaoke` with `\kf`, `clean-minimal`) and inline subtitle editing.
  - Batch export (`1080×1920`, `libx264` + `aac`) with HTTP `206 Partial Content` playback and WebSocket `/ws` progress updates.

---

## Architecture

- `src/server.js`: Express REST API, HTTP `206` range streaming, upload pipeline, and WebSocket `/ws`.
- `src/store/project-store.js`: Atomic JSON persistence (`.tmp` + rename) under `VOD_DATA_DIR/projects/<id>/project.json`.
- `src/engines/vod-ingestor.js`: `ffprobe`, JPEG thumbnails, zero-copy local ingest, `yt-dlp`, directory browser, and synthetic Demo VOD generator.
- `src/engines/transcriber.js` + `scripts/transcribe.py`: `.srt`/`.vtt` parser and `faster-whisper` worker.
- `src/engines/signal-analyzer.js` + `src/engines/window-builder.js`: Streaming PCM/scene analysis and IoU-deduped candidate windows.
- `src/engines/highlight-engine.js` + `src/engines/llm-providers.js`: Heuristic + Ollama / Gemini Vision highlight ranking.
- `src/engines/subtitle-builder.js` + `src/engines/clip-exporter.js`: `.ass` builder and FFmpeg `9:16` renderer.
- `public/`: Vanilla ESM studio UI (`timeline-canvas.js`, `clip-inspector.js`, `vod-loader.js`, `settings-modal.js`).

---

## Environment Variables

See [`.env.example`](.env.example) for all supported variables:

| Variable | Default | Description |
| :--- | :--- | :--- |
| `PORT` | `3470` | HTTP & WebSocket server port |
| `VOD_DATA_DIR` | `./data` | Project metadata and settings directory |
| `VOD_DIR` | `D:\VODS` (if `D:\` exists) or `<dataDir>/vods` | Root folder for `baixados/` and `clipes/` |
| `VOD_PYTHON` | Auto-detected | Explicit Python executable with `faster-whisper` |
| `OLLAMA_URL` | `http://127.0.0.1:11434` | Local Ollama endpoint |
| `GEMINI_API_KEY` | Empty | Optional Google Gemini BYOK key |
| `WHISPER_MODEL` | `small` | `tiny`, `base`, `small`, or `medium` |
| `WHISPER_LANGUAGE` | `pt` | Language code (`pt`, `en`, `auto`) |

---

## Testing

```bash
npm test
```

Runs `node --test tests/*.test.js` covering project storage, subtitle parsing, Demo VOD generation, signal analysis, highlight ranking, real FFmpeg `.ass` + `9:16` rendering, full REST API E2E + HTTP `206` streaming, and OSS packaging checks.

## Contributing & Security

- Read [CONTRIBUTING.md](CONTRIBUTING.md) before submitting PRs.
- Report security issues privately per [SECURITY.md](SECURITY.md).
- Licensed under the [MIT License](LICENSE).
