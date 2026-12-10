import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { config } from '../config.js';

function spawnProcess(command, args, { onStdoutLine, onStderrLine } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true });
    let stdout = '';
    let stderr = '';
    let outBuf = '';
    let errBuf = '';

    child.stdout?.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      stdout += text;
      if (onStdoutLine) {
        outBuf += text;
        const lines = outBuf.split(/\r?\n/);
        outBuf = lines.pop() ?? '';
        for (const line of lines) {
          if (line.trim()) onStdoutLine(line);
        }
      }
    });

    child.stderr?.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      stderr += text;
      if (onStderrLine) {
        errBuf += text;
        const lines = errBuf.split(/\r?\n/);
        errBuf = lines.pop() ?? '';
        for (const line of lines) {
          if (line.trim()) onStderrLine(line);
        }
      }
    });

    child.on('error', reject);
    child.on('close', (code) => {
      if (onStdoutLine && outBuf.trim()) onStdoutLine(outBuf.trim());
      if (onStderrLine && errBuf.trim()) onStderrLine(errBuf.trim());
      resolve({ code, stdout, stderr });
    });
  });
}

function parseFrameRate(rateStr) {
  if (!rateStr || typeof rateStr !== 'string') return 0;
  const parts = rateStr.split('/');
  if (parts.length === 2) {
    const num = Number(parts[0]);
    const den = Number(parts[1]);
    if (den > 0 && Number.isFinite(num)) {
      return Math.round((num / den) * 100) / 100;
    }
  }
  const parsed = Number(rateStr);
  return Number.isFinite(parsed) ? parsed : 0;
}

export async function probeVideo(filePath) {
  const resolved = path.resolve(filePath);
  const res = await spawnProcess('ffprobe', [
    '-v', 'quiet',
    '-print_format', 'json',
    '-show_format',
    '-show_streams',
    resolved,
  ]);

  if (res.code !== 0) {
    throw new Error(`ffprobe failed (${res.code}) for ${resolved}: ${res.stderr}`);
  }

  const parsed = JSON.parse(res.stdout || '{}');
  const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
  const format = parsed.format || {};

  const videoStream = streams.find((s) => s.codec_type === 'video');
  const audioStream = streams.find((s) => s.codec_type === 'audio');

  let fileSize = Number(format.size) || 0;
  if (!fileSize && fs.existsSync(resolved)) {
    fileSize = fs.statSync(resolved).size;
  }

  const duration = Number(format.duration) || Number(videoStream?.duration) || 0;

  return {
    duration,
    width: Number(videoStream?.width) || 0,
    height: Number(videoStream?.height) || 0,
    fps: parseFrameRate(videoStream?.r_frame_rate || videoStream?.avg_frame_rate),
    hasAudio: Boolean(audioStream),
    fileSize,
    formatName: format.format_name || '',
    videoCodec: videoStream?.codec_name || null,
    audioCodec: audioStream?.codec_name || null,
  };
}

export async function generateThumbnail(filePath, outPath, timestampSec = 5) {
  await fsp.mkdir(path.dirname(outPath), { recursive: true });
  const ts = Math.max(0, Number(timestampSec) || 0);

  const attempt = async (seekSec) => {
    const res = await spawnProcess('ffmpeg', [
      '-y',
      '-ss', String(seekSec),
      '-i', filePath,
      '-frames:v', '1',
      '-q:v', '3',
      outPath,
    ]);
    return res.code === 0 && fs.existsSync(outPath) && fs.statSync(outPath).size > 0;
  };

  let ok = await attempt(ts);
  if (!ok && ts > 0) {
    ok = await attempt(0);
  }
  if (!ok) {
    throw new Error(`Failed to generate thumbnail for ${filePath}`);
  }
  return outPath;
}

export async function ingestLocalPath(filePath, projectDir) {
  if (!filePath || typeof filePath !== 'string') {
    throw new Error('Caminho do arquivo inválido.');
  }

  const resolvedPath = path.resolve(filePath);
  if (!fs.existsSync(resolvedPath)) {
    throw new Error(`Arquivo não encontrado: ${resolvedPath}`);
  }
  const stat = await fsp.stat(resolvedPath);
  if (!stat.isFile()) {
    throw new Error(`O caminho não é um arquivo: ${resolvedPath}`);
  }

  const ext = path.extname(resolvedPath).toLowerCase();
  if (!config.ALLOWED_VIDEO_EXTS.includes(ext)) {
    throw new Error(`Extensão não suportada (${ext}). Permitidas: ${config.ALLOWED_VIDEO_EXTS.join(', ')}`);
  }

  await fsp.mkdir(projectDir, { recursive: true });
  const probe = await probeVideo(resolvedPath);
  const thumbTs = probe.duration > 0 ? Math.min(5, Math.max(0, probe.duration * 0.1)) : 0;
  const thumbnailPath = path.join(projectDir, 'thumbnail.jpg');
  await generateThumbnail(resolvedPath, thumbnailPath, thumbTs);

  return {
    type: 'local',
    originalInput: filePath,
    filePath: resolvedPath,
    ...probe,
    thumbnailPath,
    subtitlePath: null,
  };
}

function findDownloadedMedia(projectDir) {
  const files = fs.readdirSync(projectDir);
  let videoFile = null;
  let subFile = null;

  for (const name of files) {
    const ext = path.extname(name).toLowerCase();
    const full = path.join(projectDir, name);
    if (!fs.statSync(full).isFile()) continue;

    if (!videoFile && name.startsWith('vod') && config.ALLOWED_VIDEO_EXTS.includes(ext)) {
      videoFile = full;
    }
    if (!subFile && config.ALLOWED_SUB_EXTS.includes(ext)) {
      subFile = full;
    }
  }

  if (!videoFile) {
    for (const name of files) {
      const ext = path.extname(name).toLowerCase();
      const full = path.join(projectDir, name);
      if (fs.statSync(full).isFile() && config.ALLOWED_VIDEO_EXTS.includes(ext)) {
        videoFile = full;
        break;
      }
    }
  }

  return { videoFile, subFile };
}

export async function downloadVodUrl(url, projectDir, onProgress) {
  let parsedUrl;
  try {
    parsedUrl = new URL(url);
  } catch {
    throw new Error('URL inválida.');
  }
  if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
    throw new Error('Somente URLs HTTP/HTTPS são suportadas.');
  }

  await fsp.mkdir(projectDir, { recursive: true });
  const outTemplate = path.join(projectDir, 'vod.%(ext)s');

  const handleProgressLine = (line) => {
    if (!onProgress) return;
    const pctMatch = line.match(/\[download\]\s+(\d+(?:\.\d+)?)%/i);
    if (pctMatch) {
      onProgress({
        stage: 'downloading',
        percent: Math.min(100, Number(pctMatch[1])),
        message: line.trim(),
      });
    } else if (line.includes('[Merger]') || line.includes('Merging')) {
      onProgress({ stage: 'merging', percent: 95, message: 'Mesclando áudio e vídeo...' });
    }
  };

  const baseArgs = [
    '--newline',
    '--progress',
    '--no-playlist',
    '--merge-output-format', 'mp4',
  ];

  const subArgs = [
    '--write-auto-subs',
    '--sub-langs', 'pt,pt-BR,en',
    '--convert-subs', 'srt',
  ];

  onProgress?.({ stage: 'downloading', percent: 0, message: 'Iniciando download via yt-dlp...' });

  let res = await spawnProcess(
    'yt-dlp',
    [...baseArgs, ...subArgs, '-o', outTemplate, url],
    { onStdoutLine: handleProgressLine, onStderrLine: handleProgressLine }
  );

  // Fallback without subtitles if subtitle extraction/conversion fails.
  if (res.code !== 0) {
    onProgress?.({ stage: 'downloading', percent: 5, message: 'Tentando download sem legendas automáticas...' });
    res = await spawnProcess(
      'yt-dlp',
      [...baseArgs, '-o', outTemplate, url],
      { onStdoutLine: handleProgressLine, onStderrLine: handleProgressLine }
    );
  }

  if (res.code !== 0) {
    throw new Error(`yt-dlp falhou (código ${res.code}): ${res.stderr || res.stdout}`);
  }

  const { videoFile, subFile } = findDownloadedMedia(projectDir);
  if (!videoFile) {
    throw new Error('Download concluído, mas nenhum arquivo de vídeo foi encontrado.');
  }

  const probe = await probeVideo(videoFile);
  const thumbTs = probe.duration > 0 ? Math.min(5, Math.max(0, probe.duration * 0.1)) : 0;
  const thumbnailPath = path.join(projectDir, 'thumbnail.jpg');
  await generateThumbnail(videoFile, thumbnailPath, thumbTs);

  onProgress?.({ stage: 'downloading', percent: 100, message: 'Download concluído.' });

  return {
    type: 'url',
    originalInput: url,
    filePath: videoFile,
    ...probe,
    thumbnailPath,
    subtitlePath: subFile,
  };
}

function buildWords(start, end, text) {
  const tokens = text.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return [];
  const step = (end - start) / tokens.length;
  return tokens.map((word, idx) => ({
    start: Number((start + idx * step).toFixed(3)),
    end: Number((start + (idx + 1) * step).toFixed(3)),
    word,
  }));
}

function buildDemoTranscript(durationSec) {
  const baseSegments = [
    { start: 2, end: 8, text: 'Salve chat! Começando mais uma partida na ranked hoje.' },
    { start: 10, end: 17, text: 'Vamos cair no meio do mapa para buscar trocação rápida.' },
    { start: 20, end: 27, text: 'Escutei passos na direita, prepara a mira que vem gente.' },
    { start: 30, end: 34, text: 'Avancei pelo corredor, olha o posicionamento deles!' },
    { start: 34, end: 40, text: 'Olha esse capa! Matei três em sequência, triple kill absurdo!' },
    { start: 41, end: 47, text: 'Que headshot limpo mano, levei o squad inteiro quase sozinho!' },
    { start: 50, end: 57, text: 'Agora vamos lootear rápido antes da zona fechar na gente.' },
    { start: 60, end: 68, text: 'Galera perguntando da sensibilidade no chat, depois eu passo certinho.' },
    { start: 72, end: 79, text: 'Tem um cara camperando ali na janela, vou tentar flanquear.' },
    { start: 82, end: 87, text: 'Kkkkk morri de novo, fui de base muito rápido, que jogo bugado!' },
    { start: 87, end: 94, text: 'Mano não é possível, tô chorando de rir com essa trolada absurda!' },
    { start: 96, end: 104, text: 'Beleza, próximo round a gente recupera a economia e compra rifle.' },
    { start: 108, end: 116, text: 'Sobrou só eu contra três agora, silêncio total na call.' },
    { start: 121, end: 126, text: 'Clutch 1v3! Último vivo, defusei na raça, vencemos a ranked!' },
    { start: 127, end: 134, text: 'Virada épica chat! GG demais, clipe isso aí agora!' },
    { start: 138, end: 147, text: 'Valeu por acompanhar a live, deixa o like e bora pra próxima.' },
  ];

  return baseSegments
    .filter((seg) => seg.start < durationSec)
    .map((seg) => {
      const clippedEnd = Math.min(durationSec, seg.end);
      return {
        start: seg.start,
        end: clippedEnd,
        text: seg.text,
        words: buildWords(seg.start, clippedEnd, seg.text),
      };
    });
}

export async function generateDemoVod(projectDir, { durationSec = 150 } = {}) {
  const duration = Math.max(10, Number(durationSec) || 150);
  await fsp.mkdir(projectDir, { recursive: true });
  const filePath = path.join(projectDir, 'demo-vod.mp4');
  const thumbnailPath = path.join(projectDir, 'thumbnail.jpg');

  // Visual: testsrc2 + webcam corner overlay + high-contrast scene flashes around 35s, 85s, 125s.
  const vf = [
    `testsrc2=size=1280x720:rate=30:duration=${duration}`,
    `drawbox=x=0:y=0:w=1280:h=720:color=red@0.85:t=fill:enable='between(t,34,35.5)+between(t,84,85.5)+between(t,124,125.5)'`,
    `drawbox=x=0:y=0:w=1280:h=720:color=cyan@0.85:t=fill:enable='between(t,36,37)+between(t,86,87)+between(t,126,127)'`,
    `drawbox=x=920:y=20:w=340:h=190:color=0x1e293b@0.9:t=fill`,
  ].join(',');

  // Audio: quiet baseline with distinct high-amplitude peaks around 35s, 85s, and 125s.
  const af = `aevalsrc='(0.06+0.78*(between(t,32,39)+between(t,82,89)+between(t,122,129)))*sin(2*PI*(220+180*between(t,32,39)+240*between(t,82,89)+300*between(t,122,129))*t)':s=44100:d=${duration}`;

  const res = await spawnProcess('ffmpeg', [
    '-y',
    '-f', 'lavfi', '-i', vf,
    '-f', 'lavfi', '-i', af,
    '-c:v', 'libx264',
    '-preset', 'ultrafast',
    '-crf', '34',
    '-maxrate', '900k',
    '-bufsize', '1800k',
    '-g', '60',
    '-pix_fmt', 'yuv420p',
    '-c:a', 'aac',
    '-b:a', '96k',
    '-shortest',
    '-movflags', '+faststart',
    filePath,
  ]);

  if (res.code !== 0) {
    throw new Error(`Falha ao gerar VOD demo (${res.code}): ${res.stderr}`);
  }

  const probe = await probeVideo(filePath);
  const thumbTs = Math.min(5, Math.max(0, duration * 0.1));
  await generateThumbnail(filePath, thumbnailPath, thumbTs);

  const source = {
    type: 'demo',
    originalInput: 'demo-vod',
    filePath,
    ...probe,
    thumbnailPath,
    subtitlePath: null,
  };

  const transcript = buildDemoTranscript(duration);
  return { source, transcript };
}

export async function browseLocalDirectory(dirPath = '') {
  const input = typeof dirPath === 'string' ? dirPath.trim() : '';

  if (!input && process.platform === 'win32') {
    const letters = 'CDEFGHIJKLMNOPQRSTUVWXYZAB'.split('');
    const checks = await Promise.all(
      letters.map(async (letter) => {
        const root = `${letter}:\\`;
        try {
          await fsp.access(root);
          return { name: root, path: root, type: 'drive' };
        } catch {
          return null;
        }
      })
    );
    return {
      currentPath: '',
      parentPath: null,
      entries: checks.filter(Boolean),
    };
  }

  const target = input ? path.resolve(input) : path.parse(process.cwd()).root;
  const stat = await fsp.stat(target);
  if (!stat.isDirectory()) {
    throw new Error(`Não é um diretório: ${target}`);
  }

  const dirents = await fsp.readdir(target, { withFileTypes: true });
  const entries = [];

  for (const d of dirents) {
    if (d.name.startsWith('$') || d.name === 'System Volume Information') continue;
    const fullPath = path.join(target, d.name);

    try {
      if (d.isDirectory()) {
        entries.push({ name: d.name, path: fullPath, type: 'dir' });
      } else if (d.isFile()) {
        const ext = path.extname(d.name).toLowerCase();
        if (config.ALLOWED_VIDEO_EXTS.includes(ext)) {
          const fStat = await fsp.stat(fullPath);
          entries.push({ name: d.name, path: fullPath, type: 'video', ext, size: fStat.size });
        } else if (config.ALLOWED_SUB_EXTS.includes(ext)) {
          const fStat = await fsp.stat(fullPath);
          entries.push({ name: d.name, path: fullPath, type: 'subtitle', ext, size: fStat.size });
        }
      }
    } catch {
      // Skip inaccessible system files/folders.
    }
  }

  entries.sort((a, b) => {
    const aIsDir = a.type === 'dir' ? 0 : 1;
    const bIsDir = b.type === 'dir' ? 0 : 1;
    if (aIsDir !== bIsDir) return aIsDir - bIsDir;
    return a.name.localeCompare(b.name, 'pt-BR', { sensitivity: 'base' });
  });

  const parsed = path.parse(target);
  const isRoot = target === parsed.root;
  const parentPath = isRoot ? (process.platform === 'win32' ? '' : null) : path.dirname(target);

  return {
    currentPath: target,
    parentPath,
    entries,
  };
}
