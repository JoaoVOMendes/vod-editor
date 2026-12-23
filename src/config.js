import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const ROOT_DIR = path.resolve(__dirname, '..');
const DATA_DIR = process.env.VOD_DATA_DIR
  ? path.resolve(process.env.VOD_DATA_DIR)
  : path.join(ROOT_DIR, 'data');
const VODS_DIR = process.env.VOD_DIR
  ? path.resolve(process.env.VOD_DIR)
  : (fs.existsSync('D:\\') ? 'D:\\VODS' : path.join(DATA_DIR, 'vods'));

export const SUPPORTED_VIDEO_ENCODERS = [
  'libx264',
  'h264_nvenc',
  'h264_amf',
  'av1_nvenc',
  'av1_amf',
  'libsvtav1',
];

export function resolveVideoEncoder(value = process.env.VOD_VIDEO_ENCODER) {
  const normalized = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return SUPPORTED_VIDEO_ENCODERS.includes(normalized) ? normalized : 'libx264';
}

export function resolveTrimSilence(argv = process.argv, env = process.env) {
  if (Array.isArray(argv) && argv.includes('--trim-silence')) {
    return true;
  }
  const raw = typeof env?.VOD_TRIM_SILENCE === 'string' ? env.VOD_TRIM_SILENCE.trim().toLowerCase() : '';
  return raw === 'true' || raw === '1' || raw === 'yes';
}

export const DEFAULT_OLLAMA_TIMEOUT_MS = 90000;

export function resolveOllamaTimeoutMs(value = process.env.VOD_OLLAMA_TIMEOUT_MS) {
  if (value === undefined || value === null || String(value).trim() === '') {
    return DEFAULT_OLLAMA_TIMEOUT_MS;
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_OLLAMA_TIMEOUT_MS;
  }
  return Math.min(Math.max(1, Math.round(parsed)), 600000);
}

export const config = {
  PORT: Number(process.env.PORT) || 3470,
  ROOT_DIR,
  DATA_DIR,
  PROJECTS_DIR: path.join(DATA_DIR, 'projects'),
  UPLOADS_DIR: path.join(DATA_DIR, 'uploads'),
  SETTINGS_FILE: path.join(DATA_DIR, 'settings.json'),
  VODS_DIR,
  VODS_DOWNLOADS_DIR: path.join(VODS_DIR, 'baixados'),
  VODS_CLIPS_DIR: path.join(VODS_DIR, 'clipes'),
  VIDEO_ENCODER: resolveVideoEncoder(process.env.VOD_VIDEO_ENCODER),
  DEFAULT_TRIM_SILENCE: resolveTrimSilence(),
  OLLAMA_TIMEOUT_MS: resolveOllamaTimeoutMs(process.env.VOD_OLLAMA_TIMEOUT_MS),
  SILENCE_RMS_THRESHOLD: 0.015,
  MIN_SILENCE_SEC: 2,
  DEFAULT_MIN_CLIP_SEC: 60,
  DEFAULT_MAX_CLIP_SEC: 120,
  ALLOWED_VIDEO_EXTS: ['.mp4', '.mkv', '.mov', '.webm', '.avi', '.flv', '.ts', '.m4v'],
  ALLOWED_SUB_EXTS: ['.srt', '.vtt'],
};

export function ensureVodsDirs(vodsDir = config.VODS_DIR) {
  const downloadsDir = path.join(vodsDir, 'baixados');
  const clipsDir = path.join(vodsDir, 'clipes');
  fs.mkdirSync(vodsDir, { recursive: true });
  fs.mkdirSync(downloadsDir, { recursive: true });
  fs.mkdirSync(clipsDir, { recursive: true });
  return { vodsDir, downloadsDir, clipsDir };
}

ensureVodsDirs();

const DEFAULT_SETTINGS = {
  aiProvider: 'heuristic',
  ollamaUrl: process.env.OLLAMA_URL || 'http://127.0.0.1:11434',
  ollamaModel: '',
  geminiApiKey: process.env.GEMINI_API_KEY || '',
  geminiModel: 'gemini-2.0-flash',
  geminiUseVision: false,
  whisperModel: process.env.WHISPER_MODEL || 'small',
  whisperLanguage: process.env.WHISPER_LANGUAGE || 'pt',
  minClipSec: config.DEFAULT_MIN_CLIP_SEC,
  maxClipSec: config.DEFAULT_MAX_CLIP_SEC,
  defaultExportPreset: 'split-cam',
  defaultCamRegion: 'top-right',
  defaultCaptionStyle: 'reels-pop',
  defaultBurnCaptions: true,
  trimSilence: config.DEFAULT_TRIM_SILENCE,
};

const KNOWN_WHISPER_VENVS = [
  'E:\\IdeaForge\\_lab\\.venv\\Scripts\\python.exe',
  'E:\\IdeaForge\\projects\\asr-bench\\.venv\\Scripts\\python.exe',
  'E:\\IdeaForge\\projects\\autoedit-studio-ai-video-editor-auto-clipper\\code_workspace\\.venv\\Scripts\\python.exe',
];

function ensureDirSync(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

export function loadSettings() {
  ensureDirSync(config.DATA_DIR);
  try {
    if (fs.existsSync(config.SETTINGS_FILE)) {
      const raw = fs.readFileSync(config.SETTINGS_FILE, 'utf8');
      const parsed = JSON.parse(raw);
      return { ...DEFAULT_SETTINGS, ...parsed };
    }
  } catch {
    // Fall back to defaults if settings file is corrupted or unreadable.
  }
  return { ...DEFAULT_SETTINGS };
}

export function saveSettings(patch = {}) {
  ensureDirSync(config.DATA_DIR);
  const current = loadSettings();
  const nextPatch = { ...patch };

  // Preserve existing API key if caller sends back the masked representation.
  if (typeof nextPatch.geminiApiKey === 'string' && nextPatch.geminiApiKey.startsWith('***')) {
    delete nextPatch.geminiApiKey;
  }

  const updated = { ...current, ...nextPatch };
  const tmpPath = `${config.SETTINGS_FILE}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(updated, null, 2), 'utf8');
  fs.renameSync(tmpPath, config.SETTINGS_FILE);
  return updated;
}

export function getPublicSettings() {
  const settings = loadSettings();
  const rawKey = typeof settings.geminiApiKey === 'string' ? settings.geminiApiKey.trim() : '';
  const hasGeminiKey = rawKey.length > 0;
  const maskedKey = hasGeminiKey
    ? (rawKey.length > 4 ? `***${rawKey.slice(-4)}` : '****')
    : '';

  return {
    ...settings,
    geminiApiKey: maskedKey,
    hasGeminiKey,
  };
}

function runProbeCommand(command, args, timeoutMs = 5000) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;

    let child;
    try {
      child = spawn(command, args, { windowsHide: true });
    } catch (err) {
      resolve({ ok: false, stdout: '', stderr: err.message });
      return;
    }

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try {
          child.kill();
        } catch {
          // Ignore kill failures.
        }
        resolve({ ok: false, stdout, stderr: 'timeout' });
      }
    }, timeoutMs);

    child.stdout?.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });

    child.on('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ ok: false, stdout, stderr: err.message });
      }
    });

    child.on('close', (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ ok: code === 0, stdout: stdout.trim(), stderr: stderr.trim() });
      }
    });
  });
}

export async function detectPythonWithWhisper() {
  const candidates = [];
  if (process.env.VOD_PYTHON) {
    candidates.push(process.env.VOD_PYTHON);
  }
  for (const venvPath of KNOWN_WHISPER_VENVS) {
    if (!candidates.includes(venvPath)) {
      candidates.push(venvPath);
    }
  }
  candidates.push('python', 'python3');

  for (const candidate of candidates) {
    const looksLikePath = candidate.includes('\\') || candidate.includes('/') || candidate.endsWith('.exe');
    if (looksLikePath && !fs.existsSync(candidate)) {
      continue;
    }
    const res = await runProbeCommand(
      candidate,
      ['-c', 'import faster_whisper; print("WHISPER_OK")'],
      6000
    );
    if (res.ok && res.stdout.includes('WHISPER_OK')) {
      return { available: true, pythonPath: candidate };
    }
  }

  return { available: false, pythonPath: null };
}

async function checkOllama(ollamaUrl) {
  try {
    const baseUrl = (ollamaUrl || 'http://127.0.0.1:11434').replace(/\/+$/, '');
    const resp = await fetch(`${baseUrl}/api/tags`, {
      signal: AbortSignal.timeout(2500),
    });
    if (!resp.ok) {
      return { available: false, models: [] };
    }
    const data = await resp.json();
    const models = Array.isArray(data?.models)
      ? data.models.map((m) => m.name || m.model).filter(Boolean)
      : [];
    return { available: true, models };
  } catch {
    return { available: false, models: [] };
  }
}

export async function checkSystemCapabilities() {
  const settings = loadSettings();

  const [ffmpegRes, ffprobeRes, ytdlpRes, ollamaRes, whisperRes] = await Promise.all([
    runProbeCommand('ffmpeg', ['-version'], 4000),
    runProbeCommand('ffprobe', ['-version'], 4000),
    runProbeCommand('yt-dlp', ['--version'], 4000),
    checkOllama(settings.ollamaUrl),
    detectPythonWithWhisper(),
  ]);

  const ffmpegVersion = ffmpegRes.ok ? ffmpegRes.stdout.split(/\r?\n/)[0] : null;
  const ffprobeVersion = ffprobeRes.ok ? ffprobeRes.stdout.split(/\r?\n/)[0] : null;
  const ytdlpVersion = ytdlpRes.ok ? ytdlpRes.stdout.split(/\r?\n/)[0] : null;

  const ytDlpInfo = { available: ytdlpRes.ok, version: ytdlpVersion };

  return {
    ffmpeg: { available: ffmpegRes.ok, version: ffmpegVersion },
    ffprobe: { available: ffprobeRes.ok, version: ffprobeVersion },
    ytdlp: ytDlpInfo,
    'yt-dlp': ytDlpInfo,
    ollama: ollamaRes,
    pythonWhisper: whisperRes,
  };
}
