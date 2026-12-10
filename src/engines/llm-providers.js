import { spawn } from 'node:child_process';
import { mkdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';

const ALLOWED_CATEGORIES = new Set(['kill', 'death', 'funny', 'clutch', 'suggestion', 'hype']);

function normalizeBaseUrl(url, fallback) {
  return String(url || fallback).trim().replace(/\/+$/, '');
}

/**
 * Strips markdown code fences and extracts a JSON array or object from raw LLM text.
 */
function parseLlmJsonResponse(rawText) {
  let cleaned = String(rawText || '').trim();
  if (!cleaned) {
    throw new Error('Empty response from LLM provider');
  }

  cleaned = cleaned
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  let parsed = null;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    const arrStart = cleaned.indexOf('[');
    const arrEnd = cleaned.lastIndexOf(']');
    const objStart = cleaned.indexOf('{');
    const objEnd = cleaned.lastIndexOf('}');

    if (arrStart !== -1 && arrEnd > arrStart && (objStart === -1 || arrStart < objStart)) {
      parsed = JSON.parse(cleaned.slice(arrStart, arrEnd + 1));
    } else if (objStart !== -1 && objEnd > objStart) {
      parsed = JSON.parse(cleaned.slice(objStart, objEnd + 1));
    } else {
      throw new Error('Could not parse JSON from LLM output');
    }
  }

  const list = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.clips)
      ? parsed.clips
      : Array.isArray(parsed?.results)
        ? parsed.results
        : Array.isArray(parsed?.windows)
          ? parsed.windows
          : parsed && typeof parsed === 'object' && Number.isFinite(Number(parsed.windowIndex))
            ? [parsed]
            : null;

  if (!list) {
    throw new Error('LLM JSON does not contain a clip array');
  }

  return list.map((item) => {
    const rawCat = String(item.category || 'hype').toLowerCase().trim();
    const category = ALLOWED_CATEGORIES.has(rawCat) ? rawCat : 'hype';
    return {
      windowIndex: Number.isFinite(Number(item.windowIndex)) ? Number(item.windowIndex) : 0,
      title: String(item.title || '').trim(),
      category,
      score: Math.max(0, Math.min(100, Number(item.score) || 50)),
      reason: String(item.reason || '').trim(),
      start: Number.isFinite(Number(item.start)) ? Number(item.start) : null,
      end: Number.isFinite(Number(item.end)) ? Number(item.end) : null,
      tags: Array.isArray(item.tags) ? item.tags.map((t) => String(t).trim()).filter(Boolean) : [],
    };
  });
}

/**
 * Builds the structured prompt describing candidate windows, target categories, and user instructions.
 */
function buildAnalysisPrompt({ windows, userPrompt, categories }) {
  const catList = Array.isArray(categories) && categories.length > 0
    ? categories.join(', ')
    : 'kill, death, funny, clutch, suggestion, hype';

  const windowSummaries = windows.map((w, idx) => {
    const winIdx = Number.isFinite(w.windowIndex) ? w.windowIndex : idx;
    const text = (w.transcriptText || '').slice(0, 900) || '(sem transcrição / áudio apenas)';
    return [
      `[Janela ${winIdx}] start=${w.start}s, end=${w.end}s, duration=${w.duration}s`,
      `Sinais: audioPeak=${w.audioPeak ?? 0}, scenePeak=${w.scenePeak ?? 0}, signalScore=${w.signalScore ?? 0}`,
      `Transcrição: "${text}"`,
    ].join('\n');
  }).join('\n\n');

  return [
    'Você é um editor especialista em cortes virais (Reels/TikTok/Shorts) para VODs de gaming e lives em PT-BR e EN.',
    `Categorias permitidas: ${catList}.`,
    userPrompt ? `Pedido específico do usuário (prioridade máxima -> use category "suggestion" quando atender diretamente): "${userPrompt}"` : '',
    'Para cada janela relevante, retorne um objeto JSON dentro de {"clips": [...]} com exatamente os campos:',
    '- windowIndex (number): índice da janela analisada',
    '- title (string): título curto e chamativo em PT-BR (máx 60 chars)',
    '- category (string): uma de kill | death | funny | clutch | suggestion | hype',
    '- score (number): 0 a 100',
    '- reason (string): justificativa curta em PT-BR explicando por que o momento é bom',
    '- start (number): início ajustado em segundos dentro ou próximo da janela',
    '- end (number): fim ajustado em segundos dentro ou próximo da janela',
    '- tags (string[]): 2 a 5 tags curtas',
    'Responda SOMENTE com JSON válido, sem texto extra.',
    '',
    'JANELAS CANDIDATAS:',
    windowSummaries,
  ].filter(Boolean).join('\n');
}

/**
 * Lists locally installed Ollama model names via GET /api/tags with a 3-second timeout.
 */
export async function listOllamaModels(ollamaUrl = 'http://127.0.0.1:11434') {
  const base = normalizeBaseUrl(ollamaUrl, 'http://127.0.0.1:11434');
  try {
    const res = await fetch(`${base}/api/tags`, {
      method: 'GET',
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return [];
    const data = await res.json();
    if (!Array.isArray(data?.models)) return [];
    return data.models.map((m) => String(m?.name || m?.model || '').trim()).filter(Boolean);
  } catch {
    return [];
  }
}

function runFfmpegFrame(videoPath, timestampSec, outFile) {
  return new Promise((resolve) => {
    const proc = spawn(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-ss',
        String(Math.max(0, timestampSec)),
        '-i',
        videoPath,
        '-frames:v',
        '1',
        '-vf',
        'scale=480:-1',
        '-q:v',
        '4',
        outFile,
      ],
      { windowsHide: true }
    );
    proc.on('error', () => resolve(false));
    proc.on('close', async (code) => {
      if (code !== 0) {
        resolve(false);
        return;
      }
      try {
        const info = await stat(outFile);
        resolve(info.size > 0);
      } catch {
        resolve(false);
      }
    });
  });
}

/**
 * Extracts 3 480px-wide JPEG keyframes (at 20%, 50%, 80% of [start, end]) for optional Vision analysis.
 */
export async function extractKeyframesForWindow(videoPath, start, end, outDir) {
  if (!videoPath || !outDir) return [];
  const s = Number(start) || 0;
  const e = Math.max(s + 1, Number(end) || s + 1);
  const span = e - s;
  const fractions = [0.2, 0.5, 0.8];

  await mkdir(outDir, { recursive: true });
  const tag = `${Math.round(s)}_${Math.round(e)}`;
  const results = [];

  for (let i = 0; i < fractions.length; i += 1) {
    const ts = Math.round((s + span * fractions[i]) * 100) / 100;
    const outFile = path.join(outDir, `kf_${tag}_${i + 1}.jpg`);
    const ok = await runFfmpegFrame(videoPath, ts, outFile);
    if (ok) results.push(outFile);
  }

  return results;
}

/**
 * Scores and labels candidate windows using a local Ollama model via /api/chat.
 */
export async function analyzeWithOllama({
  ollamaUrl = 'http://127.0.0.1:11434',
  model,
  windows,
  userPrompt = '',
  categories = [],
}) {
  if (!Array.isArray(windows) || windows.length === 0) return [];
  if (!model) throw new Error('Ollama model is required');

  const base = normalizeBaseUrl(ollamaUrl, 'http://127.0.0.1:11434');
  const prompt = buildAnalysisPrompt({ windows, userPrompt, categories });

  const res = await fetch(`${base}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      stream: false,
      format: 'json',
      options: { temperature: 0.25 },
      messages: [
        { role: 'system', content: 'Você responde apenas em JSON válido seguindo exatamente o schema pedido.' },
        { role: 'user', content: prompt },
      ],
    }),
    signal: AbortSignal.timeout(90000),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Ollama HTTP ${res.status}: ${body.slice(0, 200)}`);
  }

  const data = await res.json();
  const content = data?.message?.content ?? data?.response ?? '';
  return parseLlmJsonResponse(content);
}

/**
 * Scores and labels candidate windows via Gemini REST API, attaching base64 JPEG keyframes when available.
 */
export async function analyzeWithGemini({
  apiKey,
  model = 'gemini-2.5-flash',
  windows,
  userPrompt = '',
  categories = [],
  keyframesByWindow = null,
}) {
  if (!Array.isArray(windows) || windows.length === 0) return [];
  if (!apiKey || !String(apiKey).trim()) {
    throw new Error('Gemini API key is missing');
  }

  const cleanModel = String(model || 'gemini-2.5-flash').trim();
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cleanModel)}:generateContent`;

  const parts = [{ text: buildAnalysisPrompt({ windows, userPrompt, categories }) }];

  if (keyframesByWindow && typeof keyframesByWindow === 'object') {
    for (let idx = 0; idx < windows.length; idx += 1) {
      const win = windows[idx];
      const winIdx = Number.isFinite(win.windowIndex) ? win.windowIndex : idx;
      const frames = keyframesByWindow[winIdx] || keyframesByWindow[idx];
      if (!Array.isArray(frames) || frames.length === 0) continue;

      parts.push({ text: `Frames visuais da Janela ${winIdx}:` });
      for (const filePath of frames.slice(0, 3)) {
        try {
          const bytes = await readFile(filePath);
          parts.push({
            inline_data: {
              mime_type: 'image/jpeg',
              data: bytes.toString('base64'),
            },
          });
        } catch {
          // Skip missing or unreadable keyframe without aborting analysis.
        }
      }
    }
  }

  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': String(apiKey).trim(),
    },
    body: JSON.stringify({
      contents: [{ role: 'user', parts }],
      generationConfig: {
        temperature: 0.25,
        responseMimeType: 'application/json',
      },
    }),
    signal: AbortSignal.timeout(90000),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Gemini HTTP ${res.status}: ${body.slice(0, 240)}`);
  }

  const data = await res.json();
  const textParts = (data?.candidates?.[0]?.content?.parts || [])
    .map((p) => p?.text)
    .filter(Boolean);
  const rawText = textParts.join('\n');
  return parseLlmJsonResponse(rawText);
}
