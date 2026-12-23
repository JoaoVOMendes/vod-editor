import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { config, resolveVideoEncoder, SUPPORTED_VIDEO_ENCODERS } from '../config.js';
import { writeAssFile, writeSrtFile } from './subtitle-builder.js';
import { probeVideo } from './vod-ingestor.js';

const VIDEO_ENCODER_ARGS = {
  libx264: ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-pix_fmt', 'yuv420p'],
  h264_nvenc: ['-c:v', 'h264_nvenc', '-preset', 'p4', '-rc', 'vbr', '-cq', '21', '-pix_fmt', 'yuv420p'],
  h264_amf: ['-c:v', 'h264_amf', '-quality', 'balanced', '-rc', 'cqp', '-qp_i', '21', '-qp_p', '21', '-pix_fmt', 'yuv420p'],
  av1_nvenc: ['-c:v', 'av1_nvenc', '-preset', 'p4', '-rc', 'vbr', '-cq', '28', '-pix_fmt', 'yuv420p'],
  av1_amf: ['-c:v', 'av1_amf', '-quality', 'balanced', '-rc', 'cqp', '-qp_i', '28', '-qp_p', '28', '-pix_fmt', 'yuv420p'],
  libsvtav1: ['-c:v', 'libsvtav1', '-preset', '6', '-crf', '30', '-pix_fmt', 'yuv420p'],
};

export const EBU_R128_LOUDNORM_FILTER = 'loudnorm=I=-14:TP=-1.5:LRA=11';

export function buildVideoEncoderArgs(encoder) {
  const resolved = resolveVideoEncoder(encoder);
  return [...VIDEO_ENCODER_ARGS[resolved]];
}

function appendAudioFilter(args, filter) {
  const afIndex = args.indexOf('-af');
  if (afIndex !== -1 && args[afIndex + 1]) {
    args[afIndex + 1] = `${args[afIndex + 1]},${filter}`;
    return;
  }
  args.push('-af', filter);
}

export function buildFfmpegExportArgs({
  videoPath,
  start,
  clipDuration,
  filterConfig,
  hasAudio,
  fileName,
  videoEncoder,
  normalizeAudio = false,
}) {
  const resolvedEncoder = resolveVideoEncoder(
    videoEncoder ?? process.env.VOD_VIDEO_ENCODER ?? config.VIDEO_ENCODER
  );

  const args = [
    '-y',
    '-ss', String(start),
    '-i', path.resolve(videoPath),
    '-t', String(clipDuration),
  ];

  if (filterConfig.isComplex) {
    args.push('-filter_complex', filterConfig.filter, '-map', '[vout]');
    if (hasAudio) {
      args.push('-map', '0:a:0?');
    }
  } else {
    args.push('-vf', filterConfig.filter);
  }

  args.push(...buildVideoEncoderArgs(resolvedEncoder));

  if (hasAudio) {
    if (normalizeAudio) {
      appendAudioFilter(args, EBU_R128_LOUDNORM_FILTER);
    }
    args.push('-c:a', 'aac', '-b:a', '160k');
  } else {
    args.push('-an');
  }

  args.push(
    '-movflags', '+faststart',
    '-progress', 'pipe:1',
    '-nostats',
    fileName
  );

  return { args, videoEncoder: resolvedEncoder };
}

const ENCODER_METADATA = {
  libx264: { kind: 'cpu', vendor: 'cpu', label: 'x264 (CPU)' },
  h264_nvenc: { kind: 'gpu', vendor: 'nvidia', label: 'NVIDIA NVENC' },
  h264_amf: { kind: 'gpu', vendor: 'amd', label: 'AMD AMF' },
  av1_nvenc: { kind: 'gpu', vendor: 'nvidia', label: 'NVIDIA AV1 NVENC' },
  av1_amf: { kind: 'gpu', vendor: 'amd', label: 'AMD AV1 AMF' },
  libsvtav1: { kind: 'cpu', vendor: 'cpu', label: 'SVT-AV1 (CPU)' },
};

function parseAvailableEncoders(availableEncoders) {
  if (availableEncoders === undefined || availableEncoders === null) {
    return null;
  }
  if (typeof availableEncoders === 'string') {
    const lower = availableEncoders.toLowerCase();
    return SUPPORTED_VIDEO_ENCODERS.filter((enc) => new RegExp(`\\b${enc}\\b`).test(lower));
  }
  const items = availableEncoders instanceof Set
    ? Array.from(availableEncoders)
    : Array.isArray(availableEncoders)
      ? availableEncoders
      : [];
  const normalized = new Set(
    items.map((item) => String(item ?? '').trim().toLowerCase()).filter(Boolean)
  );
  return SUPPORTED_VIDEO_ENCODERS.filter((enc) => normalized.has(enc));
}

/**
 * Summarizes configured, available, and recommended CPU/GPU video encoders.
 */
export function getEncoderCapabilities({
  availableEncoders,
  configuredEncoder,
  env = process.env,
} = {}) {
  const resolvedConfigured = resolveVideoEncoder(
    configuredEncoder ?? env?.VOD_VIDEO_ENCODER ?? config.VIDEO_ENCODER
  );
  const parsed = parseAvailableEncoders(availableEncoders);
  const available = parsed === null ? ['libx264'] : parsed;
  const gpuEncoders = available.filter((enc) => ENCODER_METADATA[enc]?.kind === 'gpu');
  const configuredIsGpu = ENCODER_METADATA[resolvedConfigured]?.kind === 'gpu';

  const recommendedEncoder =
    configuredIsGpu && available.includes(resolvedConfigured)
      ? resolvedConfigured
      : gpuEncoders[0]
        || (available.includes(resolvedConfigured) ? resolvedConfigured : null)
        || (available.includes('libx264') ? 'libx264' : available[0] || 'libx264');

  return {
    configuredEncoder: resolvedConfigured,
    configuredAvailable: available.includes(resolvedConfigured),
    recommendedEncoder,
    gpuAvailable: gpuEncoders.length > 0,
    gpuEncoders,
    availableEncoders: available,
    supportedEncoders: [...SUPPORTED_VIDEO_ENCODERS],
    encoders: SUPPORTED_VIDEO_ENCODERS.map((name) => ({
      name,
      ...ENCODER_METADATA[name],
      available: available.includes(name),
      ffmpegArgs: buildVideoEncoderArgs(name),
    })),
  };
}

/**
 * Probes FFmpeg for compiled H.264 encoders, returning stdout or null on failure.
 */
export function probeAvailableEncoders(timeoutMs = 3000) {
  return new Promise((resolve) => {
    let stdout = '';
    let settled = false;
    const finish = (val) => { if (!settled) { settled = true; clearTimeout(timer); resolve(val); } };
    let child;
    try {
      child = spawn('ffmpeg', ['-hide_banner', '-encoders'], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch { resolve(null); return; }
    const timer = setTimeout(() => { try { child.kill(); } catch {} finish(null); }, timeoutMs);
    child.stdout?.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.on('error', () => finish(null));
    child.on('close', (code) => finish(code === 0 ? stdout : null));
  });
}

const CAM_REGION_BOXES = {
  'top-left': { x: 0.02, y: 0.02, w: 0.25, h: 0.26 },
  'top-right': { x: 0.73, y: 0.02, w: 0.25, h: 0.26 },
  'bottom-left': { x: 0.02, y: 0.72, w: 0.25, h: 0.26 },
  'bottom-right': { x: 0.73, y: 0.72, w: 0.25, h: 0.26 },
};

function sanitizeSlug(value, fallback = 'clip') {
  const cleaned = String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40);
  return cleaned || fallback;
}

function resolveCamBox(camRegion, customCamBox) {
  if (camRegion === 'custom' && customCamBox && typeof customCamBox === 'object') {
    const x = Math.min(0.95, Math.max(0, Number(customCamBox.x) || 0));
    const y = Math.min(0.95, Math.max(0, Number(customCamBox.y) || 0));
    const w = Math.min(1 - x, Math.max(0.05, Number(customCamBox.w) || 0.25));
    const h = Math.min(1 - y, Math.max(0.05, Number(customCamBox.h) || 0.25));
    return { x, y, w, h };
  }
  return CAM_REGION_BOXES[camRegion] || CAM_REGION_BOXES['top-right'];
}

function makeEven(n, min = 2) {
  const rounded = Math.floor(n / 2) * 2;
  return Math.max(min, rounded);
}

function computeTargetDimensions(preset, srcWidth, srcHeight) {
  if (preset === 'original-16x9') {
    if (srcWidth > 0 && srcHeight > 0) {
      const scale = Math.min(1920 / srcWidth, 1080 / srcHeight, 1);
      return {
        width: makeEven(srcWidth * scale, 320),
        height: makeEven(srcHeight * scale, 180),
      };
    }
    return { width: 1280, height: 720 };
  }
  return { width: 1080, height: 1920 };
}

function resolveCropZoom(preset, cropZoom) {
  const parsed = Number(cropZoom);
  if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 3.5) {
    return Number(parsed.toFixed(2));
  }
  if (preset === 'split-cam') return 1.2;
  if (preset === 'crop-center') return 1.6;
  return 1.0;
}

function buildZoomedBoxFilter({ srcLabel, bgLabel, fgLabel, outLabel, targetW, targetH, zoom }) {
  const scaledW = makeEven(targetW * zoom, targetW);
  return [
    `[${srcLabel}]split=2[${bgLabel}_raw][${fgLabel}_raw]`,
    `[${bgLabel}_raw]scale=${targetW}:${targetH}:force_original_aspect_ratio=increase,crop=${targetW}:${targetH},boxblur=20:2,setsar=1[${bgLabel}]`,
    `[${fgLabel}_raw]scale=${scaledW}:-2,crop='min(iw,${targetW})':'min(ih,${targetH})':'(iw-min(iw,${targetW}))/2':'(ih-min(ih,${targetH}))/2',scale=trunc(iw/2)*2:trunc(ih/2)*2,setsar=1[${fgLabel}]`,
    `[${bgLabel}][${fgLabel}]overlay=(W-w)/2:(H-h)/2,setsar=1[${outLabel}]`,
  ];
}

function buildFilterConfig({ preset, camRegion, customCamBox, cropZoom, srcWidth, srcHeight, assFileName }) {
  const assSuffix = assFileName ? `,ass=${assFileName}` : '';
  const zoom = resolveCropZoom(preset, cropZoom);

  if (preset === 'split-cam') {
    const box = resolveCamBox(camRegion, customCamBox);
    let camCrop;
    if (srcWidth > 0 && srcHeight > 0) {
      const cw = makeEven(Math.min(srcWidth, Math.max(32, Math.round(srcWidth * box.w))));
      const ch = makeEven(Math.min(srcHeight, Math.max(32, Math.round(srcHeight * box.h))));
      const cx = Math.min(srcWidth - cw, Math.max(0, Math.round(srcWidth * box.x)));
      const cy = Math.min(srcHeight - ch, Math.max(0, Math.round(srcHeight * box.y)));
      camCrop = `crop=${cw}:${ch}:${cx}:${cy}`;
    } else {
      camCrop = `crop='max(32,trunc(iw*${box.w}/2)*2)':'max(32,trunc(ih*${box.h}/2)*2)':'trunc(iw*${box.x})':'trunc(ih*${box.y})'`;
    }

    const filterComplex = [
      `[0:v]split=2[cam_src][game_src]`,
      `[cam_src]${camCrop},scale=1080:720:force_original_aspect_ratio=increase,crop=1080:720,setsar=1[cam]`,
      ...buildZoomedBoxFilter({
        srcLabel: 'game_src',
        bgLabel: 'gbg',
        fgLabel: 'gfg',
        outLabel: 'game',
        targetW: 1080,
        targetH: 1200,
        zoom,
      }),
      `[cam][game]vstack=inputs=2${assSuffix}[vout]`,
    ].join(';');

    return { isComplex: true, filter: filterComplex };
  }

  if (preset === 'blur-bg') {
    const filterComplex = [
      `[0:v]split=2[bg_src][fg_src]`,
      `[bg_src]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,boxblur=20:2,setsar=1[bg]`,
      `[fg_src]scale=1080:1920:force_original_aspect_ratio=decrease,scale=trunc(iw/2)*2:trunc(ih/2)*2,setsar=1[fg]`,
      `[bg][fg]overlay=(W-w)/2:(H-h)/2${assSuffix}[vout]`,
    ].join(';');

    return { isComplex: true, filter: filterComplex };
  }

  if (preset === 'original-16x9') {
    const vf = `scale='min(1920,iw)':'min(1080,ih)':force_original_aspect_ratio=decrease,scale=trunc(iw/2)*2:trunc(ih/2)*2,setsar=1${assSuffix}`;
    return { isComplex: false, filter: vf };
  }

  // 'crop-center' (9:16 with configurable zoom, avoiding excessive forced 3.16x zoom)
  const filterComplex = [
    ...buildZoomedBoxFilter({
      srcLabel: '0:v',
      bgLabel: 'bg',
      fgLabel: 'fg',
      outLabel: 'cropped',
      targetW: 1080,
      targetH: 1920,
      zoom,
    }),
    `[cropped]null${assSuffix}[vout]`,
  ].join(';');
  return { isComplex: true, filter: filterComplex };
}

function runFfmpeg({ args, cwd, clipDuration, onProgress }) {
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', args, {
      cwd,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdoutBuffer = '';
    let stderrTail = '';
    let lastPercent = -1;

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdoutBuffer += chunk;
      const lines = stdoutBuffer.split(/\r?\n/);
      stdoutBuffer = lines.pop() ?? '';

      for (const line of lines) {
        const match = /^out_time_us=(\d+)/.exec(line.trim());
        if (match && clipDuration > 0) {
          const outTimeUs = Number(match[1]);
          const pct = Math.min(99, Math.max(0, Math.round((outTimeUs / (clipDuration * 1_000_000)) * 100)));
          if (pct !== lastPercent) {
            lastPercent = pct;
            onProgress?.(pct);
          }
        }
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderrTail = (stderrTail + chunk).slice(-4000);
    });

    child.on('error', (err) => {
      reject(new Error(`Falha ao iniciar FFmpeg: ${err.message}`));
    });

    child.on('close', (code) => {
      if (code === 0) {
        onProgress?.(100);
        resolve();
      } else {
        reject(new Error(`FFmpeg encerrou com código ${code}: ${stderrTail.trim().slice(-600)}`));
      }
    });
  });
}

/**
 * Exports a single clip to MP4 using FFmpeg with framing preset, optional ASS burn-in, and optional SRT sidecar.
 */
export async function exportClip({
  videoPath,
  clip,
  outDir,
  exportSrt: exportSrtOption,
  normalizeAudio: normalizeAudioOption,
  onProgress,
}) {
  if (!videoPath) throw new Error('videoPath é obrigatório para exportClip.');
  if (!clip || typeof clip !== 'object') throw new Error('clip é obrigatório para exportClip.');
  if (!outDir) throw new Error('outDir é obrigatório para exportClip.');

  const start = Math.max(0, Number(clip.start) || 0);
  const end = Number(clip.end);
  const clipDuration = end > start ? Number((end - start).toFixed(3)) : 0;
  if (clipDuration <= 0) {
    throw new Error(`Intervalo inválido para o clipe ${clip.id || ''}: start=${start}, end=${end}`);
  }

  await fs.mkdir(outDir, { recursive: true });

  const probe = await probeVideo(videoPath);
  const preset = clip.exportPreset || 'split-cam';
  const captionStyle = clip.captionStyle || 'reels-pop';
  const hasCaptions = Array.isArray(clip.captions) && clip.captions.length > 0;
  const burnCaptions = Boolean(clip.burnCaptions && hasCaptions);
  const exportSrt = Boolean((clip.exportSrt ?? exportSrtOption) && hasCaptions);
  const normalizeAudio = Boolean((clip.normalizeAudio ?? normalizeAudioOption) && probe.hasAudio);
  const targetDims = computeTargetDimensions(preset, probe.width, probe.height);

  const ts = Date.now();
  const safeId = sanitizeSlug(clip.id || 'clip', 'clip');
  const safeTitle = sanitizeSlug(clip.title || '', '');
  const exportId = `exp_${crypto.randomUUID().slice(0, 8)}`;
  const fileName = safeTitle
    ? `${safeTitle}_${preset}_${ts}.mp4`
    : `${safeId}_${preset}_${ts}.mp4`;
  const outPath = path.join(outDir, fileName);
  const srtFileName = exportSrt ? fileName.replace(/\.mp4$/i, '.srt') : null;
  const srtPath = srtFileName ? path.join(outDir, srtFileName) : null;

  // CRITICAL WINDOWS GOTCHA: write .ass inside outDir and pass bare filename to ass= filter with cwd: outDir.
  const assFileName = burnCaptions ? `sub_${safeId}_${ts}.ass` : null;
  const assPath = assFileName ? path.join(outDir, assFileName) : null;

  try {
    if (burnCaptions && assPath) {
      await writeAssFile(clip.captions, assPath, {
        style: captionStyle,
        width: targetDims.width,
        height: targetDims.height,
        safeZone: clip.safeZone,
      });
    }

    const filterConfig = buildFilterConfig({
      preset,
      camRegion: clip.camRegion || 'top-right',
      customCamBox: clip.customCamBox || null,
      cropZoom: clip.cropZoom,
      srcWidth: probe.width || 0,
      srcHeight: probe.height || 0,
      assFileName,
    });

    const { args, videoEncoder } = buildFfmpegExportArgs({
      videoPath,
      start,
      clipDuration,
      filterConfig,
      hasAudio: probe.hasAudio,
      fileName,
      videoEncoder: clip.videoEncoder,
      normalizeAudio,
    });

    onProgress?.(0);
    await runFfmpeg({ args, cwd: outDir, clipDuration, onProgress });

    if (exportSrt && srtPath) {
      await writeSrtFile(clip.captions, srtPath);
    }

    const stat = await fs.stat(outPath);
    let outProbe = targetDims;
    let outDuration = clipDuration;
    try {
      const probed = await probeVideo(outPath);
      if (probed.width > 0 && probed.height > 0) {
        outProbe = { width: probed.width, height: probed.height };
      }
      if (probed.duration > 0) {
        outDuration = Number(probed.duration.toFixed(3));
      }
    } catch {
      // Keep expected dimensions/duration if re-probe fails
    }

    return {
      id: exportId,
      filePath: outPath,
      fileName,
      preset,
      videoEncoder,
      captionStyle,
      burnCaptions,
      exportSrt,
      normalizeAudio,
      srtPath: srtPath ?? null,
      srtFileName: srtFileName ?? null,
      duration: outDuration,
      width: outProbe.width,
      height: outProbe.height,
      fileSize: stat.size,
      createdAt: new Date().toISOString(),
    };
  } finally {
    if (assPath) {
      await fs.unlink(assPath).catch(() => {});
    }
  }
}

/**
 * Exports selected clips sequentially and returns all produced export records.
 */
export async function exportBatch({ videoPath, clips, outDir, onProgress }) {
  const list = Array.isArray(clips)
    ? clips.filter((c) => c && c.selected !== false)
    : [];

  const results = [];
  const total = list.length;

  for (let i = 0; i < total; i++) {
    const clip = list[i];
    const record = await exportClip({
      videoPath,
      clip,
      outDir,
      onProgress: (clipPercent) => {
        const overallPercent = Math.round(((i + clipPercent / 100) / total) * 100);
        onProgress?.({
          clipIndex: i,
          total,
          clipId: clip.id,
          clipPercent,
          overallPercent,
        });
      },
    });
    results.push(record);
  }

  return results;
}

/**
 * Builds a twitch-clipper compatible JSON manifest from project clips and export records.
 */
export function buildTwitchClipperManifest({
  project = null,
  clips,
  exports: exportRecords,
  includeUnselected = false,
  generatedAt = new Date().toISOString(),
} = {}) {
  const sourceClips = Array.isArray(clips)
    ? clips
    : Array.isArray(project?.clips)
      ? project.clips
      : [];
  const selectedClips = sourceClips.filter(
    (clip) => clip && typeof clip === 'object' && (includeUnselected || clip.selected !== false)
  );

  const exportsList = Array.isArray(exportRecords)
    ? exportRecords
    : Array.isArray(project?.exports)
      ? project.exports
      : [];
  const exportsByClipId = new Map();
  for (const exp of exportsList) {
    if (!exp || typeof exp !== 'object') continue;
    const key = exp.clipId || exp.id;
    if (!key) continue;
    const list = exportsByClipId.get(key) || [];
    list.push(exp);
    exportsByClipId.set(key, list);
  }

  const mappedClips = selectedClips.map((clip, index) => {
    const id = String(clip.id || `clip_${index + 1}`);
    const matchedExports = exportsByClipId.get(id) || [];
    const primaryExport = matchedExports[0] || null;
    const preset = primaryExport?.preset || clip.exportPreset || 'split-cam';
    const start = Math.max(0, Number(clip.start) || 0);
    const end = Math.max(start, Number(clip.end) || start);
    const parsedDuration = Number(clip.duration);
    const duration = primaryExport?.duration
      ?? (Number.isFinite(parsedDuration) && parsedDuration > 0
        ? Number(parsedDuration.toFixed(3))
        : Number((end - start).toFixed(3)));
    const dims = computeTargetDimensions(preset, 0, 0);
    const width = primaryExport?.width || Number(clip.width) || dims.width;
    const height = primaryExport?.height || Number(clip.height) || dims.height;
    const fallbackName = `${sanitizeSlug(clip.title || id, id)}_${preset}.mp4`;
    const filename = primaryExport?.fileName
      || (primaryExport?.filePath ? path.basename(primaryExport.filePath) : null)
      || clip.fileName
      || fallbackName;

    const verticalExports = matchedExports.map((exp) => {
      const expFilename = exp.fileName
        || (exp.filePath ? path.basename(exp.filePath) : filename);
      return {
        id: exp.id || id,
        preset: exp.preset || preset,
        filename: expFilename,
        url: `/api/media/${expFilename}`,
        videoEncoder: exp.videoEncoder || 'libx264',
        captionStyle: exp.captionStyle || clip.captionStyle || 'reels-pop',
        burnCaptions: Boolean(exp.burnCaptions ?? clip.burnCaptions),
      };
    });

    return {
      id,
      title: String(clip.title || id),
      filename,
      url: `/api/media/${filename}`,
      createdAt: primaryExport?.createdAt || clip.createdAt || generatedAt,
      source: 'vod-editor',
      triggerType: String(clip.category || clip.triggerType || 'vod-highlight'),
      score: Math.round(Number(clip.score) || 0),
      start,
      end,
      duration,
      width,
      height,
      sizeBytes: Number(primaryExport?.fileSize ?? clip.sizeBytes ?? 0) || 0,
      verticalExports,
    };
  });

  return {
    schema: 'twitch-clipper.manifest.v1',
    schemaVersion: 1,
    sourceApp: 'vod-editor',
    generatedAt,
    projectId: project?.id ?? null,
    projectTitle: project?.title ?? project?.source?.title ?? null,
    sourceVideo: project?.source?.filePath ?? null,
    clipCount: mappedClips.length,
    clips: mappedClips,
  };
}

/**
 * Writes a twitch-clipper compatible JSON manifest file to disk.
 */
export async function exportTwitchClipperManifest({
  outPath,
  outDir,
  fileName = 'twitch-clipper-manifest.json',
  ...manifestOptions
} = {}) {
  const resolvedPath = outPath
    ? path.resolve(outPath)
    : outDir
      ? path.resolve(outDir, fileName)
      : null;
  if (!resolvedPath) {
    throw new Error('outPath ou outDir é obrigatório para exportTwitchClipperManifest.');
  }

  const manifest = buildTwitchClipperManifest(manifestOptions);
  await fs.mkdir(path.dirname(resolvedPath), { recursive: true });
  await fs.writeFile(resolvedPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return { filePath: resolvedPath, manifest };
}

function escapeFfmpegMetadataValue(value) {
  return String(value ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/=/g, '\\=')
    .replace(/;/g, '\\;')
    .replace(/#/g, '\\#')
    .replace(/\r?\n/g, '\\\n');
}

/**
 * Builds FFmpeg ;FFMETADATA1 chapter markers from project clips for YouTube/MKV export.
 */
export function buildFfmpegChapterMetadata(options = {}) {
  const {
    project = null,
    clips,
    includeUnselected = false,
  } = Array.isArray(options) ? { clips: options } : (options || {});

  const sourceClips = Array.isArray(clips)
    ? clips
    : Array.isArray(project?.clips)
      ? project.clips
      : [];

  const chapters = sourceClips
    .filter((clip) => clip && typeof clip === 'object' && (includeUnselected || clip.selected !== false))
    .map((clip, index) => {
      const startSec = Math.max(0, Number(clip.start) || 0);
      const rawEnd = Number(clip.end);
      const rawDuration = Number(clip.duration);
      const endSec = Number.isFinite(rawEnd) && rawEnd > startSec
        ? rawEnd
        : (Number.isFinite(rawDuration) && rawDuration > 0 ? startSec + rawDuration : startSec);
      return {
        startMs: Math.round(startSec * 1000),
        endMs: Math.max(Math.round(startSec * 1000), Math.round(endSec * 1000)),
        title: String(clip.title || clip.id || `Chapter ${index + 1}`),
      };
    })
    .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);

  const lines = [';FFMETADATA1'];
  const projectTitle = project?.title ?? project?.source?.title;
  if (projectTitle) {
    lines.push(`title=${escapeFfmpegMetadataValue(projectTitle)}`);
  }

  for (const ch of chapters) {
    lines.push(
      '',
      '[CHAPTER]',
      'TIMEBASE=1/1000',
      `START=${ch.startMs}`,
      `END=${ch.endMs}`,
      `title=${escapeFfmpegMetadataValue(ch.title)}`
    );
  }

  return `${lines.join('\n')}\n`;
}
