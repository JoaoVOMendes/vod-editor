# VOD Editor Studio

Estúdio local em PT-BR para transformar VODs longas (Twitch, YouTube, gravações locais ou VOD Demo) em clipes verticais 9:16 com detecção de momentos por sinais audiovisuais, transcrição local e legendas dinâmicas queimadas no vídeo.

## Requisitos

- **Node.js** >= 20 (ESM)
- **FFmpeg** e **FFprobe** no `PATH`
- **Python + faster-whisper** (opcional para transcrição local em CPU `int8` com VAD)
- **yt-dlp** (opcional para download direto de URLs Twitch/YouTube)
- **Ollama** local ou **Gemini API Key** (opcional; modo heurístico funciona 100% offline)

## Como iniciar

```bash
npm install
npm start
```

Ou execute `iniciar.bat` no Windows. A interface abre em `http://localhost:3470`.

## Variáveis de ambiente (`.env`) e Armazenamento

Veja [.env.example](.env.example): `PORT` (padrão `3470`), `VOD_DATA_DIR`, `VOD_DIR` (padrão `D:\VODS` quando `D:\` existe, ou `data/vods` em fallback), `VOD_PYTHON`, `OLLAMA_URL`, `GEMINI_API_KEY`, `WHISPER_MODEL` e `WHISPER_LANGUAGE`.

- **Metadados dos projetos (`project.json`)**: `data/projects/<id>/project.json`.
- **Mídias e exports (`D:\VODS`)**:
  - `D:\VODS\baixados\<slug>_<id>\`: VODs baixados via URL, uploads diretos e VODs demo.
  - `D:\VODS\clipes\<slug>_<id>\`: clipes MP4 9:16/16:9 exportados.

## Fluxo de uso

1. Clique em **+ Novo VOD** para selecionar arquivo local (com navegador de pastas), colar link Twitch/YouTube, enviar via upload direto ou gerar o **VOD Demo (2m30s)**.
2. Informe um pedido livre na barra de análise (ex.: `"momentos que morri rindo"`), escolha categorias, duração (`60s–120s`) e clique em **Analisar VOD**.
3. Ajuste `Início [I]` / `Fim [O]` na timeline `<canvas>`, escolha o enquadramento (`split-cam`, `blur-bg`, `crop-center`, `original-16x9`), posicione a webcam e edite as legendas (`reels-pop`, `tiktok-karaoke`, `clean-minimal`).
4. Exporte um clipe individualmente ou use **Exportar Selecionados em Lote**.

## Arquitetura

- `src/server.js`: API REST Express, streaming HTTP `206 Partial Content`, upload em stream (`pipeline`) e WebSocket `/ws`.
- `src/store/project-store.js`: persistência JSON atômica (`.tmp` + rename) por projeto em `data/projects/<id>/project.json`.
- `src/engines/vod-ingestor.js`: `ffprobe`, thumbnails JPEG, ingestão local sem cópia, `yt-dlp`, navegador de diretórios e gerador de VOD Demo.
- `src/engines/transcriber.js` + `scripts/transcribe.py`: parser `.srt`/`.vtt` e transcrição local com `faster-whisper` (`device="cpu"`, `compute_type="int8"`, `vad_filter=True`).
- `src/engines/signal-analyzer.js` + `src/engines/window-builder.js`: análise RMS em stream 8 kHz + baseline móvel de 60s, detecção de cortes visuais, snapping em fronteiras de fala e deduplicação por IoU.
- `src/engines/highlight-engine.js` + `src/engines/llm-providers.js`: pontuação heurística PT-BR/EN com suporte a `userPrompt` (`suggestion`) e integração opcional com Ollama e Gemini (texto + keyframes).
- `src/engines/subtitle-builder.js` + `src/engines/clip-exporter.js`: geração de legendas `.ass` e renderização FFmpeg 1080×1920 (`cwd: outDir` para filtro `ass=` seguro no Windows).
- `public/`: interface *Dark Broadcast Editorial* em Vanilla ESM (`app.js` e componentes `vod-loader.js`, `timeline-canvas.js`, `clip-inspector.js`, `settings-modal.js`).

## Testes

```bash
npm test
```
