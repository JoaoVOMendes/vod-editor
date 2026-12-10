import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { detectPythonWithWhisper } from '../config.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const TRANSCRIBE_SCRIPT = path.resolve(__dirname, '../../scripts/transcribe.py');

function parseTimestamp(ts) {
  const clean = ts.trim().replace(',', '.');
  const parts = clean.split(':').map(Number);
  if (parts.some((n) => !Number.isFinite(n))) return 0;
  if (parts.length === 3) {
    return parts[0] * 3600 + parts[1] * 60 + parts[2];
  }
  if (parts.length === 2) {
    return parts[0] * 60 + parts[1];
  }
  return parts[0] || 0;
}

function cleanCueText(lines) {
  return lines
    .join(' ')
    .replace(/<[^>]+>/g, '')
    .replace(/\{\\[^}]+\}/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export async function parseSubtitleFile(subPath) {
  const raw = await fsp.readFile(subPath, 'utf8');
  const normalized = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const blocks = normalized.split(/\n{2,}/);
  const segments = [];

  for (const block of blocks) {
    const lines = block.split('\n').map((l) => l.trimEnd()).filter(Boolean);
    if (lines.length === 0) continue;

    // Skip WEBVTT header / NOTE / STYLE blocks.
    if (
      lines[0].startsWith('WEBVTT') ||
      lines[0].startsWith('NOTE') ||
      lines[0].startsWith('STYLE') ||
      lines[0].startsWith('REGION')
    ) {
      continue;
    }

    const timingIdx = lines.findIndex((line) => line.includes('-->'));
    if (timingIdx === -1) continue;

    const timingLine = lines[timingIdx];
    const [rawStart, rawEndPart] = timingLine.split('-->');
    if (!rawStart || !rawEndPart) continue;

    const rawEnd = rawEndPart.trim().split(/\s+/)[0];
    const start = Number(parseTimestamp(rawStart).toFixed(3));
    const end = Number(parseTimestamp(rawEnd).toFixed(3));
    const text = cleanCueText(lines.slice(timingIdx + 1));

    if (text && end >= start) {
      segments.push({ start, end, text, words: [] });
    }
  }

  segments.sort((a, b) => a.start - b.start);
  return segments;
}

export async function transcribeAudio({
  videoPath,
  projectDir,
  model = 'small',
  language = 'pt',
  pythonPath,
  onProgress,
} = {}) {
  if (!videoPath || !fs.existsSync(videoPath)) {
    return {
      segments: [],
      language,
      usedWhisper: false,
      warning: `Arquivo de vídeo não encontrado: ${videoPath}`,
    };
  }

  let resolvedPython = pythonPath;
  if (!resolvedPython) {
    const detected = await detectPythonWithWhisper();
    resolvedPython = detected.pythonPath;
  }

  if (!resolvedPython) {
    return {
      segments: [],
      language,
      usedWhisper: false,
      warning: 'Python com faster-whisper não encontrado; continuando sem transcrição automática.',
    };
  }

  const outJsonPath = projectDir ? path.join(projectDir, 'transcript.json') : '';
  const args = [
    TRANSCRIBE_SCRIPT,
    '--input', videoPath,
    '--model', model || 'small',
    '--language', language || 'pt',
  ];
  if (outJsonPath) {
    args.push('--output', outJsonPath);
  }

  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(resolvedPython, args, {
        windowsHide: true,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
      });
    } catch (err) {
      resolve({
        segments: [],
        language,
        usedWhisper: false,
        warning: `Falha ao iniciar transcrição: ${err.message}`,
      });
      return;
    }

    let lineBuf = '';
    let stderr = '';
    const collectedSegments = [];
    let finalResult = null;
    let errorMsg = null;

    const handleLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const msg = JSON.parse(trimmed);
        if (msg.type === 'segment' && msg.segment) {
          collectedSegments.push(msg.segment);
          onProgress?.({
            stage: 'transcribing',
            percent: msg.progress ?? 0,
            segment: msg.segment,
          });
        } else if (msg.type === 'done') {
          finalResult = msg;
        } else if (msg.type === 'error') {
          errorMsg = msg.error;
        }
      } catch {
        // Ignore non-JSON diagnostic lines from underlying libraries.
      }
    };

    child.stdout?.on('data', (chunk) => {
      lineBuf += chunk.toString('utf8');
      const lines = lineBuf.split(/\r?\n/);
      lineBuf = lines.pop() ?? '';
      for (const line of lines) handleLine(line);
    });

    child.stderr?.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });

    child.on('error', (err) => {
      resolve({
        segments: [],
        language,
        usedWhisper: false,
        warning: `Erro no processo Whisper: ${err.message}`,
      });
    });

    child.on('close', (code) => {
      if (lineBuf.trim()) handleLine(lineBuf);

      if (code === 0 && finalResult) {
        onProgress?.({ stage: 'transcribing', percent: 100 });
        resolve({
          segments: Array.isArray(finalResult.segments) ? finalResult.segments : collectedSegments,
          language: finalResult.language || language,
          duration: finalResult.duration || 0,
          usedWhisper: true,
        });
        return;
      }

      resolve({
        segments: collectedSegments,
        language,
        usedWhisper: false,
        warning: errorMsg || stderr.trim() || `Whisper encerrou com código ${code}`,
      });
    });
  });
}
