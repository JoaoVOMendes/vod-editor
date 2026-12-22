import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import express from 'express';
import { WebSocketServer } from 'ws';
import {
  config,
  ensureVodsDirs,
  loadSettings,
  saveSettings,
  getPublicSettings,
  detectPythonWithWhisper,
  checkSystemCapabilities,
  resolveVideoEncoder,
} from './config.js';
import { ProjectStore } from './store/project-store.js';
import {
  probeVideo,
  generateThumbnail,
  ingestLocalPath,
  downloadVodUrl,
  generateDemoVod,
  browseLocalDirectory,
} from './engines/vod-ingestor.js';
import { parseSubtitleFile, transcribeAudio } from './engines/transcriber.js';
import { analyzeVideoSignals } from './engines/signal-analyzer.js';
import { detectHighlights } from './engines/highlight-engine.js';
import { buildWindowsFromMarkers } from './engines/window-builder.js';
import { listOllamaModels } from './engines/llm-providers.js';
import { sliceCaptionsForClip } from './engines/subtitle-builder.js';
import {
  exportClip,
  exportBatch,
  buildFfmpegChapterMetadata,
  getEncoderCapabilities,
  probeAvailableEncoders,
} from './engines/clip-exporter.js';

const VIDEO_MIME_TYPES = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.flv': 'video/x-flv',
  '.ts': 'video/mp2t',
};

function getVideoMimeType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return VIDEO_MIME_TYPES[ext] || 'application/octet-stream';
}

function makeJobId(prefix = 'job') {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
}

function getProjectMediaDir(vodsDir, subfolder, project) {
  const slug = String(project?.title || 'vod')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, 48) || 'vod';
  const shortId = String(project?.id || 'proj')
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .slice(-8) || 'proj';
  const folderName = `${slug}_${shortId}`;
  const mediaDir = path.join(vodsDir, subfolder, folderName);
  fs.mkdirSync(mediaDir, { recursive: true });
  return mediaDir;
}

function sanitizeFilename(name, fallback = 'upload.mp4') {
  const base = path.basename(String(name || fallback)).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_');
  return base || fallback;
}

function decodeHeaderValue(val, fallback = '') {
  if (!val) return fallback;
  const str = String(val);
  try {
    return decodeURIComponent(str);
  } catch {
    return str;
  }
}

function parseRangeHeader(rangeHeader, fileSize) {
  if (!rangeHeader || !rangeHeader.startsWith('bytes=')) {
    return null;
  }
  const spec = rangeHeader.slice(6).split(',')[0].trim();
  const [rawStart, rawEnd] = spec.split('-');

  if (rawStart === '' && rawEnd !== '') {
    const suffix = Number(rawEnd);
    if (!Number.isFinite(suffix) || suffix <= 0) return { invalid: true };
    const start = Math.max(0, fileSize - suffix);
    return { start, end: fileSize - 1 };
  }

  const start = Number(rawStart);
  const end = rawEnd === '' ? fileSize - 1 : Number(rawEnd);
  if (
    !Number.isFinite(start) ||
    !Number.isFinite(end) ||
    start < 0 ||
    end < start ||
    start >= fileSize
  ) {
    return { invalid: true };
  }

  return { start, end: Math.min(end, fileSize - 1) };
}

async function streamVideoFile(req, res, filePath, { downloadName = null } = {}) {
  let stat;
  try {
    stat = await fsp.stat(filePath);
  } catch {
    res.status(404).json({ error: 'Arquivo de vídeo não encontrado.' });
    return;
  }

  if (!stat.isFile()) {
    res.status(404).json({ error: 'Caminho não é um arquivo válido.' });
    return;
  }

  const fileSize = stat.size;
  const mimeType = getVideoMimeType(filePath);

  if (downloadName) {
    const safeName = sanitizeFilename(downloadName, 'clipe.mp4');
    res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
  }

  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Type', mimeType);

  const range = parseRangeHeader(req.headers.range, fileSize);
  if (range?.invalid) {
    res.status(416).setHeader('Content-Range', `bytes */${fileSize}`).end();
    return;
  }

  if (range) {
    const { start, end } = range;
    const chunkSize = end - start + 1;
    res.status(206);
    res.setHeader('Content-Range', `bytes ${start}-${end}/${fileSize}`);
    res.setHeader('Content-Length', chunkSize);

    const stream = fs.createReadStream(filePath, { start, end });
    res.on('close', () => stream.destroy());
    stream.on('error', () => {
      if (!res.headersSent) res.status(500).end();
      else res.end();
    });
    stream.pipe(res);
    return;
  }

  res.status(200);
  res.setHeader('Content-Length', fileSize);
  const stream = fs.createReadStream(filePath);
  res.on('close', () => stream.destroy());
  stream.on('error', () => {
    if (!res.headersSent) res.status(500).end();
    else res.end();
  });
  stream.pipe(res);
}

function sendError(res, err) {
  const msg = err?.message || 'Erro interno no servidor.';
  if (/not found|não encontrado/i.test(msg)) {
    return res.status(404).json({ error: msg });
  }
  if (/invalid|inválid|obrigatório|extensão/i.test(msg)) {
    return res.status(400).json({ error: msg });
  }
  return res.status(500).json({ error: msg });
}

function asyncHandler(fn) {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

/**
 * Creates the Express app, HTTP server, WebSocket server, and ProjectStore.
 * Does NOT call server.listen() so tests can bind to port 0 cleanly.
 */
export function createServer(options = {}) {
  const dataDir = options.dataDir ? path.resolve(options.dataDir) : config.DATA_DIR;
  const vodsDir = options.vodsDir
    ? path.resolve(options.vodsDir)
    : (options.dataDir ? path.join(dataDir, 'vods') : config.VODS_DIR);
  const storage = ensureVodsDirs(vodsDir);
  const store = new ProjectStore(dataDir);
  const app = express();
  const server = http.createServer(app);
  const wss = new WebSocketServer({ server, path: '/ws' });

  const broadcast = (payload) => {
    const message = JSON.stringify(payload);
    for (const client of wss.clients) {
      if (client.readyState === 1) {
        client.send(message);
      }
    }
  };

  // Skip JSON parsing on raw binary upload endpoint to avoid RAM buffering.
  app.use((req, res, next) => {
    if (req.path === '/api/projects/upload' && req.method === 'POST') {
      return next();
    }
    return express.json({ limit: '15mb' })(req, res, next);
  });

  app.use(express.static(path.join(config.ROOT_DIR, 'public')));

  // --- Health & Settings ---

  app.get('/api/health', asyncHandler(async (req, res) => {
    const capabilities = await checkSystemCapabilities();
    const settings = getPublicSettings();
    res.json({ ok: true, capabilities, settings, storage });
  }));

  app.get('/api/encoders', asyncHandler(async (req, res) => {
    const availableEncoders = await probeAvailableEncoders();
    res.json(getEncoderCapabilities({ availableEncoders }));
  }));

  app.get('/api/settings', (req, res) => {
    res.json(getPublicSettings());
  });

  app.put('/api/settings', (req, res) => {
    const patch = req.body?.settings && typeof req.body.settings === 'object'
      ? req.body.settings
      : (req.body || {});
    saveSettings(patch);
    res.json(getPublicSettings());
  });

  app.get('/api/providers/ollama/models', asyncHandler(async (req, res) => {
    const settings = loadSettings();
    const ollamaUrl = typeof req.query.url === 'string' && req.query.url.trim()
      ? req.query.url.trim()
      : settings.ollamaUrl;
    const models = await listOllamaModels(ollamaUrl);
    res.json({ models });
  }));

  app.get('/api/fs/browse', asyncHandler(async (req, res) => {
    const targetPath = typeof req.query.path === 'string' ? req.query.path : '';
    const listing = await browseLocalDirectory(targetPath);
    res.json(listing);
  }));

  // --- Projects CRUD & Ingestion ---

  app.get('/api/projects', asyncHandler(async (req, res) => {
    const projects = await store.listProjects();
    res.json({ projects });
  }));

  app.get('/api/projects/:id', asyncHandler(async (req, res) => {
    const project = await store.getProject(req.params.id);
    if (!project) {
      return res.status(404).json({ error: `Projeto não encontrado: ${req.params.id}` });
    }
    res.json(project);
  }));

  app.delete('/api/projects/:id', asyncHandler(async (req, res) => {
    const deleted = await store.deleteProject(req.params.id);
    if (!deleted) {
      return res.status(404).json({ error: `Projeto não encontrado: ${req.params.id}` });
    }
    res.json({ ok: true, id: req.params.id });
  }));

  app.post('/api/projects/local', asyncHandler(async (req, res) => {
    const { filePath, title, subtitlePath } = req.body || {};
    if (!filePath || typeof filePath !== 'string') {
      return res.status(400).json({ error: 'filePath é obrigatório.' });
    }

    const derivedTitle = (title && String(title).trim()) || path.basename(filePath, path.extname(filePath));
    const project = await store.createProject({ title: derivedTitle, status: 'ingesting' });

    try {
      const projectDir = store.getProjectDir(project.id);
      const source = await ingestLocalPath(filePath, projectDir);

      let transcript = [];
      if (subtitlePath && typeof subtitlePath === 'string' && subtitlePath.trim()) {
        transcript = await parseSubtitleFile(subtitlePath.trim());
        source.subtitlePath = path.resolve(subtitlePath.trim());
      }

      const updated = await store.updateProject(project.id, {
        status: 'ready',
        source,
        transcript,
      });
      broadcast({ type: 'project:updated', projectId: updated.id, project: updated });
      res.status(201).json(updated);
    } catch (err) {
      await store.deleteProject(project.id).catch(() => {});
      throw err;
    }
  }));

  app.post('/api/projects/upload', asyncHandler(async (req, res) => {
    const rawFilename = decodeHeaderValue(req.headers['x-filename'], 'upload.mp4');
    const safeName = sanitizeFilename(rawFilename, 'upload.mp4');
    const ext = path.extname(safeName).toLowerCase() || '.mp4';

    if (!config.ALLOWED_VIDEO_EXTS.includes(ext)) {
      return res.status(400).json({
        error: `Extensão não suportada (${ext}). Permitidas: ${config.ALLOWED_VIDEO_EXTS.join(', ')}`,
      });
    }

    const rawTitle = decodeHeaderValue(req.headers['x-title'], '');
    const derivedTitle = rawTitle.trim() || path.basename(safeName, ext) || 'Upload VOD';

    const project = await store.createProject({ title: derivedTitle, status: 'uploading' });
    const mediaDir = getProjectMediaDir(vodsDir, 'baixados', project);
    const destPath = path.join(mediaDir, `source_${Date.now()}${ext}`);

    try {
      // Stream request body directly to disk with backpressure (zero full-file RAM buffer).
      await pipeline(req, fs.createWriteStream(destPath));

      const probe = await probeVideo(destPath);
      const thumbTs = probe.duration > 0 ? Math.min(5, Math.max(0, probe.duration * 0.1)) : 0;
      const thumbnailPath = path.join(mediaDir, 'thumbnail.jpg');
      await generateThumbnail(destPath, thumbnailPath, thumbTs).catch(() => {});

      const source = {
        type: 'upload',
        originalInput: rawFilename,
        filePath: destPath,
        ...probe,
        thumbnailPath: fs.existsSync(thumbnailPath) ? thumbnailPath : null,
        subtitlePath: null,
      };

      const updated = await store.updateProject(project.id, {
        status: 'ready',
        source,
      });
      broadcast({ type: 'project:updated', projectId: updated.id, project: updated });
      res.status(201).json(updated);
    } catch (err) {
      await store.deleteProject(project.id).catch(() => {});
      throw err;
    }
  }));

  app.post('/api/projects/url', asyncHandler(async (req, res) => {
    const { url, title } = req.body || {};
    if (!url || typeof url !== 'string') {
      return res.status(400).json({ error: 'url é obrigatória.' });
    }

    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      return res.status(400).json({ error: 'URL inválida.' });
    }
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      return res.status(400).json({ error: 'Somente URLs HTTP/HTTPS são suportadas.' });
    }

    const derivedTitle = (title && String(title).trim()) || parsed.hostname || 'VOD Online';
    const jobId = makeJobId('dl');
    const project = await store.createProject({
      title: derivedTitle,
      status: 'downloading',
      source: {
        type: 'url',
        originalInput: url,
        filePath: null,
      },
    });

    const mediaDir = getProjectMediaDir(vodsDir, 'baixados', project);
    broadcast({ type: 'project:updated', projectId: project.id, project });

    (async () => {
      try {
        const source = await downloadVodUrl(url, mediaDir, (progressInfo) => {
          broadcast({
            type: 'job:progress',
            jobId,
            projectId: project.id,
            stage: progressInfo?.stage || 'downloading',
            percent: progressInfo?.percent ?? 0,
            message: progressInfo?.message || '',
          });
        });

        let transcript = [];
        if (source.subtitlePath) {
          transcript = await parseSubtitleFile(source.subtitlePath).catch(() => []);
        }

        const ready = await store.updateProject(project.id, {
          status: 'ready',
          error: null,
          source,
          transcript,
        });
        broadcast({ type: 'project:updated', projectId: ready.id, project: ready });
      } catch (err) {
        const failed = await store.updateProject(project.id, {
          status: 'error',
          error: err?.message || 'Falha no download do VOD.',
        }).catch(() => null);
        if (failed) {
          broadcast({ type: 'project:updated', projectId: failed.id, project: failed });
        }
      }
    })();

    res.status(202).json({ ...project, jobId });
  }));

  app.post('/api/projects/demo', asyncHandler(async (req, res) => {
    const { title, durationSec } = req.body || {};
    const project = await store.createProject({
      title: (title && String(title).trim()) || 'VOD Demo (Ranked PT-BR)',
      status: 'generating',
    });

    try {
      const mediaDir = getProjectMediaDir(vodsDir, 'baixados', project);
      const { source, transcript } = await generateDemoVod(mediaDir, {
        durationSec: durationSec ? Number(durationSec) : 150,
      });

      const updated = await store.updateProject(project.id, {
        status: 'ready',
        source,
        transcript,
      });
      broadcast({ type: 'project:updated', projectId: updated.id, project: updated });
      res.status(201).json(updated);
    } catch (err) {
      await store.deleteProject(project.id).catch(() => {});
      throw err;
    }
  }));

  // --- Video & Thumbnail Streaming ---

  app.get('/api/projects/:id/video', asyncHandler(async (req, res) => {
    const project = await store.getProject(req.params.id);
    if (!project || !project.source?.filePath) {
      return res.status(404).json({ error: 'Vídeo do projeto não encontrado.' });
    }
    await streamVideoFile(req, res, project.source.filePath);
  }));

  app.get('/api/projects/:id/thumbnail', asyncHandler(async (req, res) => {
    const project = await store.getProject(req.params.id);
    const thumbPath = project?.source?.thumbnailPath;
    if (!thumbPath || !fs.existsSync(thumbPath)) {
      return res.status(404).json({ error: 'Thumbnail não encontrada.' });
    }
    res.sendFile(path.resolve(thumbPath));
  }));

  // --- AI Analysis ---

  app.post('/api/projects/:id/analyze', asyncHandler(async (req, res) => {
    const project = await store.getProject(req.params.id);
    if (!project) {
      return res.status(404).json({ error: `Projeto não encontrado: ${req.params.id}` });
    }
    if (!project.source?.filePath) {
      return res.status(400).json({ error: 'Projeto não possui arquivo de vídeo carregado.' });
    }

    const body = req.body || {};
    const settings = loadSettings();
    const provider = body.provider || settings.aiProvider || 'heuristic';
    const userPrompt = typeof body.userPrompt === 'string' ? body.userPrompt : '';
    const categories = Array.isArray(body.categories) ? body.categories : undefined;
    const minDuration = Number(body.minDuration ?? settings.minClipSec ?? config.DEFAULT_MIN_CLIP_SEC);
    const maxDuration = Number(body.maxDuration ?? settings.maxClipSec ?? config.DEFAULT_MAX_CLIP_SEC);
    const maxClips = Number(body.maxClips ?? 10);
    const runTranscription = Boolean(body.runTranscription);
    const whisperModel = body.whisperModel || settings.whisperModel || 'small';
    const whisperLanguage = body.whisperLanguage || settings.whisperLanguage || 'pt';
    const useVision = body.useVision !== undefined ? Boolean(body.useVision) : Boolean(settings.geminiUseVision);
    const sync = Boolean(body.sync);

    const jobId = makeJobId('anl');
    const analyzingProject = await store.updateProject(project.id, {
      status: 'analyzing',
      error: null,
      analysisPrompt: userPrompt,
      analysisProvider: provider,
    });
    broadcast({ type: 'project:updated', projectId: project.id, project: analyzingProject });

    const runAnalysisJob = async () => {
      const projectDir = store.getProjectDir(project.id);
      const videoPath = project.source.filePath;
      const duration = Number(project.source.duration) || 0;
      const tempDir = path.join(projectDir, 'tmp_keyframes');

      try {
        let transcript = Array.isArray(project.transcript) ? project.transcript : [];
        if (transcript.length === 0 && project.source.subtitlePath && fs.existsSync(project.source.subtitlePath)) {
          transcript = await parseSubtitleFile(project.source.subtitlePath).catch(() => []);
        }

        if (runTranscription) {
          broadcast({
            type: 'job:progress',
            jobId,
            projectId: project.id,
            stage: 'transcribing',
            percent: 5,
            message: 'Transcrevendo áudio com Whisper...',
          });
          const whisperInfo = await detectPythonWithWhisper();
          if (whisperInfo.available) {
            const trRes = await transcribeAudio({
              videoPath,
              projectDir,
              model: whisperModel,
              language: whisperLanguage,
              pythonPath: whisperInfo.pythonPath,
              onProgress: (p) => {
                broadcast({
                  type: 'job:progress',
                  jobId,
                  projectId: project.id,
                  stage: 'transcribing',
                  percent: Math.min(35, 5 + Math.round((p?.percent || 0) * 0.3)),
                  message: 'Transcrevendo áudio...',
                });
              },
            });
            if (Array.isArray(trRes.segments) && trRes.segments.length > 0) {
              transcript = trRes.segments;
            }
          }
        }

        broadcast({
          type: 'job:progress',
          jobId,
          projectId: project.id,
          stage: 'signals',
          percent: 40,
          message: 'Analisando energia de áudio e trocas de cena...',
        });

        const signals = await analyzeVideoSignals(videoPath, duration, {
          onProgress: (p) => {
            const pct = typeof p === 'number' ? p : (p?.percent ?? 0);
            broadcast({
              type: 'job:progress',
              jobId,
              projectId: project.id,
              stage: 'signals',
              percent: Math.min(70, 40 + Math.round(pct * 0.3)),
              message: 'Extraindo picos audiovisuais...',
            });
          },
        });

        broadcast({
          type: 'job:progress',
          jobId,
          projectId: project.id,
          stage: 'highlights',
          percent: 75,
          message: 'Detectando melhores clipes...',
        });

        const runtimeSettings = { ...settings, useVision, geminiUseVision: useVision };
        const result = await detectHighlights({
          videoPath,
          duration,
          signals,
          transcript,
          userPrompt,
          categories,
          minDuration,
          maxDuration,
          maxClips,
          provider,
          settings: runtimeSettings,
          tempDir,
          onProgress: (p) => {
            const pct = typeof p === 'number' ? p : (p?.percent ?? 0);
            broadcast({
              type: 'job:progress',
              jobId,
              projectId: project.id,
              stage: p?.stage || 'highlights',
              percent: Math.min(95, 75 + Math.round(pct * 0.2)),
              message: 'Pontuando momentos...',
            });
          },
        });

        const clips = (result.clips || []).map((clip) => ({
          ...clip,
          exportPreset: clip.exportPreset || settings.defaultExportPreset || 'split-cam',
          camRegion: clip.camRegion || settings.defaultCamRegion || 'top-right',
          captionStyle: clip.captionStyle || settings.defaultCaptionStyle || 'reels-pop',
          burnCaptions: clip.burnCaptions ?? settings.defaultBurnCaptions ?? true,
          captions: Array.isArray(clip.captions) && clip.captions.length > 0
            ? clip.captions
            : sliceCaptionsForClip(transcript, clip.start, clip.end),
          exports: Array.isArray(clip.exports) ? clip.exports : [],
        }));

        const ready = await store.updateProject(project.id, {
          status: 'ready',
          error: null,
          transcript,
          signals,
          clips,
          analysisPrompt: userPrompt,
          analysisProvider: result.providerUsed || provider,
          fallbackReason: result.fallbackReason ?? null,
        });

        broadcast({
          type: 'job:progress',
          jobId,
          projectId: project.id,
          stage: 'done',
          percent: 100,
          message: `${clips.length} clipes detectados.`,
        });
        broadcast({ type: 'project:updated', projectId: ready.id, project: ready });

        return { project: ready, result };
      } finally {
        await fsp.rm(tempDir, { recursive: true, force: true }).catch(() => {});
      }
    };

    if (sync) {
      const { project: ready, result } = await runAnalysisJob();
      return res.json({
        ...ready,
        jobId,
        providerUsed: result.providerUsed,
        fallbackReason: result.fallbackReason ?? null,
      });
    }

    runAnalysisJob().catch(async (err) => {
      const failed = await store.updateProject(project.id, {
        status: 'error',
        error: err?.message || 'Falha durante análise do VOD.',
      }).catch(() => null);
      if (failed) {
        broadcast({ type: 'project:updated', projectId: failed.id, project: failed });
      }
    });

    res.status(202).json({ ...analyzingProject, jobId });
  }));

  // --- Clip Management ---

  app.post('/api/projects/:id/markers', asyncHandler(async (req, res) => {
    const project = await store.getProject(req.params.id);
    if (!project) {
      return res.status(404).json({ error: `Projeto não encontrado: ${req.params.id}` });
    }

    const body = req.body;
    if (!body || (typeof body !== 'object' && !Array.isArray(body))) {
      return res.status(400).json({ error: 'Payload JSON de marcadores inválido.' });
    }

    const duration = Number(project.source?.duration ?? (!Array.isArray(body) ? body.duration : 0) ?? 0);
    if (!Number.isFinite(duration) || duration <= 0) {
      return res.status(400).json({ error: 'Projeto não possui duração de vídeo válida.' });
    }

    const settings = loadSettings();
    const opts = Array.isArray(body) ? {} : body;
    const minDuration = Number(opts.minDuration ?? 30);
    const maxDuration = Number(opts.maxDuration ?? settings.maxClipSec ?? config.DEFAULT_MAX_CLIP_SEC);
    const maxClips = Number(opts.maxClips ?? 20);

    const windows = buildWindowsFromMarkers({
      markers: body,
      duration,
      signals: project.signals ?? null,
      transcript: project.transcript || [],
      minDuration,
      maxDuration,
      maxClips,
    });

    if (windows.length === 0) {
      return res.status(400).json({ error: 'Nenhum marcador OBS/Twitch válido encontrado no JSON.' });
    }

    const createdClips = [];
    for (const win of windows) {
      const captions = sliceCaptionsForClip(project.transcript || [], win.start, win.end);
      const created = await store.addClip(project.id, {
        title: (win.markerLabel || `Marcador @ ${Math.round(win.markerTime)}s`).slice(0, 80),
        category: win.markerCategory || 'hype',
        start: win.start,
        end: win.end,
        duration: win.duration,
        score: Math.round(Math.min(100, 65 + (win.signalScore || 0) * 35)),
        reason: `Marcador importado (${win.markerFormat}) @ ${win.markerTime}s`,
        tags: ['marker', win.markerFormat].filter(Boolean),
        selected: true,
        captions,
        exportPreset: opts.exportPreset || settings.defaultExportPreset || 'split-cam',
        camRegion: opts.camRegion || settings.defaultCamRegion || 'top-right',
        captionStyle: opts.captionStyle || settings.defaultCaptionStyle || 'reels-pop',
        burnCaptions: opts.burnCaptions ?? settings.defaultBurnCaptions ?? true,
      });
      createdClips.push(created);
    }

    const updatedProject = await store.getProject(project.id);
    broadcast({ type: 'project:updated', projectId: project.id, project: updatedProject });
    res.status(201).json({
      importedCount: createdClips.length,
      clips: createdClips,
      project: updatedProject,
    });
  }));

  app.post('/api/projects/:id/clips', asyncHandler(async (req, res) => {
    const project = await store.getProject(req.params.id);
    if (!project) {
      return res.status(404).json({ error: `Projeto não encontrado: ${req.params.id}` });
    }

    const body = req.body || {};
    const settings = loadSettings();
    const start = Math.max(0, Number(body.start ?? 0));
    const maxEnd = Number(project.source?.duration) || start + 60;
    const end = Math.min(maxEnd, Math.max(start + 1, Number(body.end ?? start + 60)));

    const captions = Array.isArray(body.captions)
      ? body.captions
      : sliceCaptionsForClip(project.transcript || [], start, end);

    const newClip = await store.addClip(project.id, {
      ...body,
      start,
      end,
      duration: Number((end - start).toFixed(3)),
      captions,
      exportPreset: body.exportPreset || settings.defaultExportPreset || 'split-cam',
      camRegion: body.camRegion || settings.defaultCamRegion || 'top-right',
      captionStyle: body.captionStyle || settings.defaultCaptionStyle || 'reels-pop',
      burnCaptions: body.burnCaptions ?? settings.defaultBurnCaptions ?? true,
    });

    const updatedProject = await store.getProject(project.id);
    broadcast({ type: 'project:updated', projectId: project.id, project: updatedProject });
    res.status(201).json(newClip);
  }));

  app.patch('/api/projects/:id/clips/:clipId', asyncHandler(async (req, res) => {
    const project = await store.getProject(req.params.id);
    if (!project) {
      return res.status(404).json({ error: `Projeto não encontrado: ${req.params.id}` });
    }
    const existing = (project.clips || []).find((c) => c.id === req.params.clipId);
    if (!existing) {
      return res.status(404).json({ error: `Clipe não encontrado: ${req.params.clipId}` });
    }

    const patch = { ...(req.body || {}) };
    const startChanged = patch.start !== undefined && Number(patch.start) !== existing.start;
    const endChanged = patch.end !== undefined && Number(patch.end) !== existing.end;
    const nextStart = patch.start !== undefined ? Math.max(0, Number(patch.start)) : existing.start;
    const nextEnd = patch.end !== undefined ? Math.max(nextStart + 0.5, Number(patch.end)) : existing.end;

    if (patch.start !== undefined) patch.start = nextStart;
    if (patch.end !== undefined) patch.end = nextEnd;

    if ((patch.resliceCaptions || ((startChanged || endChanged) && patch.captions === undefined)) &&
      Array.isArray(project.transcript) &&
      project.transcript.length > 0
    ) {
      patch.captions = sliceCaptionsForClip(project.transcript, nextStart, nextEnd);
    }
    delete patch.resliceCaptions;

    const updatedClip = await store.updateClip(project.id, req.params.clipId, patch);
    const updatedProject = await store.getProject(project.id);
    broadcast({ type: 'project:updated', projectId: project.id, project: updatedProject });
    res.json(updatedClip);
  }));

  app.delete('/api/projects/:id/clips/:clipId', asyncHandler(async (req, res) => {
    const removed = await store.deleteClip(req.params.id, req.params.clipId);
    if (!removed) {
      return res.status(404).json({ error: `Clipe não encontrado: ${req.params.clipId}` });
    }
    const updatedProject = await store.getProject(req.params.id);
    broadcast({ type: 'project:updated', projectId: req.params.id, project: updatedProject });
    res.json({ ok: true, id: req.params.clipId });
  }));

  // --- Clip Export & Download ---

  app.post('/api/projects/:id/clips/:clipId/export', asyncHandler(async (req, res) => {
    const project = await store.getProject(req.params.id);
    if (!project) {
      return res.status(404).json({ error: `Projeto não encontrado: ${req.params.id}` });
    }
    if (!project.source?.filePath) {
      return res.status(400).json({ error: 'Projeto sem arquivo de vídeo para exportar.' });
    }

    const clip = (project.clips || []).find((c) => c.id === req.params.clipId);
    if (!clip) {
      return res.status(404).json({ error: `Clipe não encontrado: ${req.params.clipId}` });
    }

    const outDir = getProjectMediaDir(vodsDir, 'clipes', project);
    const requestedRaw = req.body?.videoEncoder ?? req.body?.encoder ?? clip.videoEncoder;
    const requestedEncoder = resolveVideoEncoder(requestedRaw);
    const overrideClip = req.body && Object.keys(req.body).length > 0
      ? { ...clip, ...req.body, id: clip.id, videoEncoder: requestedEncoder }
      : { ...clip, videoEncoder: requestedEncoder };

    const onProgress = (percent) => {
      broadcast({
        type: 'export:progress',
        projectId: project.id,
        clipId: clip.id,
        percent,
      });
    };

    const runExport = (videoEncoder) => exportClip({
      videoPath: project.source.filePath,
      clip: { ...overrideClip, videoEncoder },
      outDir,
      onProgress,
    });

    let exportRecord;
    try {
      exportRecord = await runExport(requestedEncoder);
    } catch (err) {
      if (requestedEncoder === 'libx264') {
        throw err;
      }
      exportRecord = await runExport('libx264');
    }

    await store.addExport(project.id, clip.id, exportRecord);
    const updatedProject = await store.getProject(project.id);

    broadcast({
      type: 'export:done',
      projectId: project.id,
      clipId: clip.id,
      export: exportRecord,
    });
    broadcast({ type: 'project:updated', projectId: project.id, project: updatedProject });

    res.json({ ...exportRecord, export: exportRecord });
  }));

  app.post('/api/projects/:id/export-batch', asyncHandler(async (req, res) => {
    const project = await store.getProject(req.params.id);
    if (!project) {
      return res.status(404).json({ error: `Projeto não encontrado: ${req.params.id}` });
    }
    if (!project.source?.filePath) {
      return res.status(400).json({ error: 'Projeto sem arquivo de vídeo para exportar.' });
    }

    const { clipIds } = req.body || {};
    const allClips = project.clips || [];
    const targetClips = Array.isArray(clipIds) && clipIds.length > 0
      ? allClips.filter((c) => clipIds.includes(c.id)).map((c) => ({ ...c, selected: true }))
      : allClips.filter((c) => c.selected !== false);

    if (targetClips.length === 0) {
      return res.status(400).json({ error: 'Nenhum clipe selecionado para exportação em lote.' });
    }

    const outDir = getProjectMediaDir(vodsDir, 'clipes', project);
    const records = await exportBatch({
      videoPath: project.source.filePath,
      clips: targetClips,
      outDir,
      onProgress: (info) => {
        broadcast({
          type: 'export:progress',
          projectId: project.id,
          clipId: info.clipId,
          clipIndex: info.clipIndex,
          total: info.total,
          clipPercent: info.clipPercent,
          percent: info.overallPercent,
        });
      },
    });

    for (let i = 0; i < targetClips.length; i++) {
      if (records[i]) {
        await store.addExport(project.id, targetClips[i].id, records[i]);
      }
    }

    const updatedProject = await store.getProject(project.id);
    broadcast({
      type: 'export:done',
      projectId: project.id,
      batch: true,
      exports: records,
    });
    broadcast({ type: 'project:updated', projectId: project.id, project: updatedProject });

    res.json({ exports: records, count: records.length });
  }));

  app.get('/api/projects/:id/exports/:exportId/download', asyncHandler(async (req, res) => {
    const project = await store.getProject(req.params.id);
    if (!project) {
      return res.status(404).json({ error: `Projeto não encontrado: ${req.params.id}` });
    }

    let found = null;
    for (const clip of project.clips || []) {
      const match = (clip.exports || []).find((e) => e.id === req.params.exportId);
      if (match) {
        found = match;
        break;
      }
    }

    if (!found || !found.filePath) {
      return res.status(404).json({ error: `Exportação não encontrada: ${req.params.exportId}` });
    }

    const inline = req.query.inline === '1' || req.query.inline === 'true';
    await streamVideoFile(req, res, found.filePath, {
      downloadName: inline ? null : (found.fileName || path.basename(found.filePath)),
    });
  }));

  app.get('/api/projects/:id/chapters', asyncHandler(async (req, res) => {
    const project = await store.getProject(req.params.id);
    if (!project) {
      return res.status(404).json({ error: `Projeto não encontrado: ${req.params.id}` });
    }
    const includeUnselected = req.query.includeUnselected === '1' || req.query.includeUnselected === 'true';
    const metadata = buildFfmpegChapterMetadata({ project, includeUnselected });
    const fileName = sanitizeFilename(`${project.id}-chapters.ffmetadata`, 'chapters.ffmetadata');
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.send(metadata);
  }));

  // Global error handler
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    return sendError(res, err);
  });

  return { app, server, wss, store };
}

const isEntrypoint = process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isEntrypoint) {
  const port = Number(process.env.PORT) || config.PORT || 3470;
  const { server } = createServer({ port });
  server.listen(port, () => {
    console.log(`VOD Editor Studio rodando em http://localhost:${port}`);
  });
}
