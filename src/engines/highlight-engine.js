import { randomUUID } from 'node:crypto';
import { buildCandidateWindows } from './window-builder.js';
import {
  analyzeWithGemini,
  analyzeWithOllama,
  extractKeyframesForWindow,
} from './llm-providers.js';

const CATEGORY_DICTIONARIES = {
  kill: [
    { term: 'matei', weight: 18 },
    { term: 'abate', weight: 16 },
    { term: 'kill', weight: 15 },
    { term: 'triple', weight: 22 },
    { term: 'quadra', weight: 25 },
    { term: 'penta', weight: 28 },
    { term: 'ace', weight: 26, exactWord: true },
    { term: 'hs', weight: 18, exactWord: true },
    { term: 'headshot', weight: 20 },
    { term: 'capa', weight: 16, exactWord: true },
    { term: 'deitei', weight: 16 },
    { term: 'levei', weight: 14 },
    { term: 'eliminei', weight: 16 },
    { term: 'double', weight: 16 },
    { term: 'multi', weight: 15 },
  ],
  death: [
    { term: 'morri', weight: 18 },
    { term: 'me matou', weight: 19 },
    { term: 'tomei', weight: 14 },
    { term: 'fui de base', weight: 22 },
    { term: 'rip', weight: 15, exactWord: true },
    { term: 'morrendo', weight: 14 },
    { term: 'roubado', weight: 16 },
    { term: 'cai', weight: 13, exactWord: true },
    { term: 'f', weight: 12, exactWord: true },
  ],
  funny: [
    { term: 'kkkk', weight: 20 },
    { term: 'haha', weight: 18 },
    { term: 'rsrs', weight: 16 },
    { term: 'engracado', weight: 16 },
    { term: 'rindo', weight: 16 },
    { term: 'chorando', weight: 15 },
    { term: 'mano', weight: 8 },
    { term: 'que isso', weight: 15 },
    { term: 'socorro', weight: 16 },
    { term: 'bugou', weight: 18 },
    { term: 'trollei', weight: 18 },
    { term: 'ksks', weight: 16 },
    { term: 'absurdo', weight: 15 },
  ],
  clutch: [
    { term: 'clutch', weight: 26 },
    { term: '1v', weight: 24 },
    { term: 'ultimo', weight: 14 },
    { term: 'ganhei', weight: 16 },
    { term: 'vencemos', weight: 18 },
    { term: 'virada', weight: 20 },
    { term: 'defuse', weight: 18 },
    { term: 'plant', weight: 14 },
  ],
};

const PTBR_STOPWORDS = new Set([
  'a', 'o', 'os', 'as', 'um', 'uma', 'uns', 'umas', 'de', 'da', 'do', 'das', 'dos',
  'em', 'no', 'na', 'nos', 'nas', 'por', 'para', 'pra', 'com', 'sem', 'sob', 'entre',
  'e', 'ou', 'mas', 'que', 'se', 'como', 'quando', 'onde', 'quem', 'qual', 'quais',
  'eu', 'tu', 'ele', 'ela', 'nos', 'eles', 'elas', 'me', 'te', 'lhe', 'meu', 'minha',
  'seu', 'sua', 'esse', 'essa', 'isso', 'este', 'esta', 'isto', 'aquele', 'aquela',
  'muito', 'muita', 'mais', 'menos', 'bem', 'mal', 'ja', 'ainda', 'aqui', 'ali', 'la',
  'foi', 'ser', 'esta', 'estao', 'tem', 'ter', 'vai', 'vao', 'faz', 'fazer', 'deu',
  'momento', 'momentos', 'clipe', 'clipes', 'clip', 'clips', 'video', 'parte', 'partes',
  'separe', 'separar', 'pegue', 'pegar', 'ache', 'achar', 'mostre', 'mostrar', 'gere',
  'gerar', 'corte', 'cortes', 'falando', 'sobre', 'melhores', 'melhor', 'bom', 'bons',
  'the', 'and', 'or', 'of', 'in', 'on', 'for', 'with', 'about', 'from', 'to', 'find',
  'show', 'get', 'best', 'moments', 'where', 'when', 'talking',
]);

const CATEGORY_TITLES = {
  kill: 'Jogada / Abate Insano',
  death: 'Morte Inesperada',
  funny: 'Momento Engraçado',
  clutch: 'Clutch Decisivo',
  suggestion: 'Momento Sugerido',
  hype: 'Pico de Hype',
};

function stripAccents(str) {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

function round2(val) {
  return Math.round(val * 100) / 100;
}

/**
 * Tokenizes a free-form user prompt into meaningful normalized search terms.
 */
function tokenizeUserPrompt(userPrompt) {
  const norm = stripAccents(userPrompt);
  const rawTokens = norm.split(/[^a-z0-9]+/).filter(Boolean);
  const filtered = [];
  for (const tok of rawTokens) {
    if (tok.length < 2) continue;
    if (PTBR_STOPWORDS.has(tok)) continue;
    if (!filtered.includes(tok)) filtered.push(tok);
  }
  return filtered;
}

/**
 * Performs accent-normalized partial matching of prompt tokens against text.
 */
function matchPromptTokens(text, promptTokens) {
  if (!text || promptTokens.length === 0) return [];
  const normText = stripAccents(text);
  const words = normText.split(/[^a-z0-9]+/).filter(Boolean);
  const matched = [];

  for (const tok of promptTokens) {
    const stem = tok.length >= 5 ? tok.slice(0, tok.length - 1) : tok;
    const hit =
      normText.includes(tok) ||
      (stem.length >= 4 && words.some((w) => w.startsWith(stem) || stem.startsWith(w) && w.length >= 4));
    if (hit) matched.push(tok);
  }
  return matched;
}

function matchesDictionaryEntry(normText, wordsSet, entry) {
  if (entry.exactWord) {
    return wordsSet.has(entry.term);
  }
  return normText.includes(entry.term);
}

/**
 * Creates a default Clip object adhering to the shared project schema.
 */
function createClipRecord({
  title,
  category,
  start,
  end,
  score,
  reason,
  tags,
  selected = false,
}) {
  const s = round2(Math.max(0, start));
  const e = round2(Math.max(s + 0.5, end));
  return {
    id: `clip_${randomUUID().slice(0, 8)}`,
    title: String(title || CATEGORY_TITLES[category] || 'Destaque').slice(0, 80),
    category,
    start: s,
    end: e,
    duration: round2(e - s),
    score: Math.round(clamp(score, 0, 100)),
    reason: String(reason || ''),
    tags: Array.from(new Set((tags || []).filter(Boolean))).slice(0, 6),
    selected: Boolean(selected),
    exportPreset: 'split-cam',
    camRegion: 'top-right',
    customCamBox: null,
    captionStyle: 'reels-pop',
    burnCaptions: true,
    exports: [],
  };
}

/**
 * Ensures transcript segments matching userPrompt are represented as candidate windows.
 */
function appendPromptWindows(windows, { duration, signals, transcript, promptTokens, minDuration, maxDuration, maxClips }) {
  if (promptTokens.length === 0 || !Array.isArray(transcript) || transcript.length === 0 || !duration) {
    return windows;
  }

  const extraTranscript = [];
  for (const seg of transcript) {
    const hits = matchPromptTokens(seg.text, promptTokens);
    if (hits.length > 0) {
      extraTranscript.push(seg);
    }
  }
  if (extraTranscript.length === 0) return windows;

  // Build windows specifically around prompt-matched transcript segments and merge non-overlapping ones.
  const promptWindows = buildCandidateWindows({
    duration,
    signals,
    transcript: extraTranscript,
    minDuration,
    maxDuration,
    maxClips,
  });

  const merged = [...windows];
  for (const pw of promptWindows) {
    const alreadyCovered = merged.some((w) => {
      const inter = Math.max(0, Math.min(w.end, pw.end) - Math.max(w.start, pw.start));
      const union = (w.end - w.start) + (pw.end - pw.start) - inter;
      return union > 0 && inter / union > 0.4;
    });
    if (!alreadyCovered) {
      merged.push({ ...pw, windowIndex: merged.length });
    }
  }

  merged.sort((a, b) => a.start - b.start);
  return merged.map((w, i) => ({ ...w, windowIndex: i }));
}

/**
 * Scores a single candidate window using PT-BR/EN weighted dictionaries, audio/scene energy, and userPrompt matching.
 */
function scoreWindowHeuristically(win, promptTokens, requestedCategories) {
  const rawText = win.transcriptText || '';
  const normText = stripAccents(rawText);
  const wordsSet = new Set(normText.split(/[^a-z0-9]+/).filter(Boolean));

  const categoryScores = {
    kill: 0,
    death: 0,
    funny: 0,
    clutch: 0,
  };
  const matchedTerms = [];

  for (const [cat, entries] of Object.entries(CATEGORY_DICTIONARIES)) {
    for (const entry of entries) {
      if (matchesDictionaryEntry(normText, wordsSet, entry)) {
        categoryScores[cat] += entry.weight;
        matchedTerms.push(entry.term);
      }
    }
    if (requestedCategories.size > 0 && requestedCategories.has(cat) && categoryScores[cat] > 0) {
      categoryScores[cat] += 10;
    }
  }

  // Detect extra laugh patterns like "kkkkk" or "hahaha".
  const extraLaughs = (normText.match(/\b(k{3,}|ha(?:ha)+|rs(?:rs)+)\b/g) || []).length;
  if (extraLaughs > 0 && categoryScores.funny === 0) {
    categoryScores.funny += Math.min(30, extraLaughs * 14);
    matchedTerms.push('risada');
  }

  let bestCat = 'hype';
  let bestDictScore = 0;
  for (const [cat, val] of Object.entries(categoryScores)) {
    if (val > bestDictScore) {
      bestDictScore = val;
      bestCat = cat;
    }
  }

  const promptMatches = matchPromptTokens(rawText, promptTokens);
  const baseSignalPoints = (win.signalScore || 0) * 42 + (win.audioPeak || 0) * 14 + (win.scenePeak || 0) * 8;
  const dictPoints = Math.min(36, bestDictScore);
  const promptBoost = promptMatches.length > 0 ? Math.min(42, 24 + promptMatches.length * 10) : 0;

  let finalCategory = bestCat;
  if (promptMatches.length > 0) {
    finalCategory = 'suggestion';
  } else if (requestedCategories.size > 0 && !requestedCategories.has(finalCategory) && bestDictScore === 0) {
    finalCategory = 'hype';
  }

  const totalScore = clamp(baseSignalPoints + dictPoints + promptBoost, 10, 100);

  const reasons = [];
  if (promptMatches.length > 0) {
    reasons.push(`Atende ao pedido ("${promptMatches.join(', ')}")`);
  }
  if (matchedTerms.length > 0) {
    reasons.push(`Palavras-chave: ${matchedTerms.slice(0, 4).join(', ')}`);
  }
  if ((win.audioPeak || 0) >= 0.55) {
    reasons.push('pico forte de áudio');
  }
  if ((win.scenePeak || 0) >= 0.5) {
    reasons.push('alta ação visual');
  }
  if (reasons.length === 0) {
    reasons.push('Pico combinado de energia no VOD');
  }

  const snippet = rawText.trim().slice(0, 46);
  const titleBase = CATEGORY_TITLES[finalCategory] || 'Destaque';
  const title = promptMatches.length > 0
    ? `${titleBase}: ${promptMatches.slice(0, 2).join(' ')}`
    : snippet
      ? `${titleBase} — "${snippet}${rawText.length > 46 ? '...' : ''}"`
      : `${titleBase} (${Math.round(win.start)}s)`;

  const tags = [
    finalCategory,
    ...promptMatches.slice(0, 3),
    ...matchedTerms.slice(0, 3),
  ];

  return createClipRecord({
    title,
    category: finalCategory,
    start: win.start,
    end: win.end,
    score: totalScore,
    reason: reasons.join(' · '),
    tags,
  });
}

function mapLlmResultsToClips(llmResults, windows, duration, promptTokens) {
  const byIndex = new Map(windows.map((w, idx) => [Number.isFinite(w.windowIndex) ? w.windowIndex : idx, w]));
  const clips = [];

  for (const item of llmResults) {
    const win = byIndex.get(item.windowIndex) || windows[item.windowIndex] || windows[0];
    if (!win) continue;

    const maxDur = Number(duration) || win.end;
    const start = item.start !== null ? clamp(item.start, 0, Math.max(0, maxDur - 5)) : win.start;
    const end = item.end !== null ? clamp(item.end, start + 5, maxDur) : win.end;
    const promptMatches = matchPromptTokens(win.transcriptText, promptTokens);
    const category = promptMatches.length > 0 && item.category === 'hype' ? 'suggestion' : item.category;

    clips.push(
      createClipRecord({
        title: item.title || CATEGORY_TITLES[category],
        category,
        start,
        end,
        score: promptMatches.length > 0 ? Math.min(100, item.score + 12) : item.score,
        reason: item.reason || 'Selecionado por análise de IA',
        tags: [...(item.tags || []), ...promptMatches],
      })
    );
  }

  return clips;
}

/**
 * Marks top-ranked clips as selected for quick batch export.
 */
function markTopSelected(clips, maxSelected = 5) {
  const sorted = [...clips].sort((a, b) => b.score - a.score);
  const targetCount = Math.min(sorted.length, Math.max(1, Math.min(maxSelected, Math.ceil(sorted.length * 0.6))));
  for (let i = 0; i < sorted.length; i += 1) {
    sorted[i].selected = i < targetCount && (sorted[i].score >= 45 || i === 0);
  }
  return sorted;
}

/**
 * Detects highlight clips using signal windows + heuristic/Ollama/Gemini scoring with automatic fallback.
 */
export async function detectHighlights({
  videoPath,
  duration,
  signals,
  transcript = [],
  userPrompt = '',
  categories = [],
  minDuration = 60,
  maxDuration = 120,
  maxClips = 10,
  provider = 'heuristic',
  settings = {},
  tempDir,
  onProgress,
}) {
  const safeMaxClips = Math.max(1, Number(maxClips) || 10);
  const promptTokens = tokenizeUserPrompt(userPrompt);
  const requestedCategories = new Set(
    Array.isArray(categories) ? categories.map((c) => String(c).toLowerCase().trim()).filter(Boolean) : []
  );

  onProgress?.({ stage: 'windows', percent: 15 });
  let windows = buildCandidateWindows({
    duration,
    signals,
    transcript,
    minDuration,
    maxDuration,
    maxClips: Math.max(safeMaxClips, 12),
  });

  windows = appendPromptWindows(windows, {
    duration,
    signals,
    transcript,
    promptTokens,
    minDuration,
    maxDuration,
    maxClips: safeMaxClips,
  });

  if (windows.length === 0) {
    return { clips: [], providerUsed: 'heuristic', fallbackReason: null };
  }

  let providerUsed = String(provider || 'heuristic').toLowerCase().trim();
  let fallbackReason = null;
  let clips = [];

  if (providerUsed === 'ollama') {
    try {
      onProgress?.({ stage: 'llm-ollama', percent: 55 });
      const llmItems = await analyzeWithOllama({
        ollamaUrl: settings?.ollamaUrl || 'http://127.0.0.1:11434',
        model: settings?.ollamaModel || 'llama3.1:8b',
        windows,
        userPrompt,
        categories: Array.from(requestedCategories),
      });
      clips = mapLlmResultsToClips(llmItems, windows, duration, promptTokens);
    } catch (err) {
      fallbackReason = `Ollama fallback: ${err?.message || 'unknown error'}`;
      providerUsed = 'heuristic';
    }
  } else if (providerUsed === 'gemini') {
    try {
      onProgress?.({ stage: 'llm-gemini', percent: 45 });
      let keyframesByWindow = null;
      const useVision = Boolean(settings?.useVision || settings?.geminiUseVision);
      if (useVision && videoPath && tempDir) {
        keyframesByWindow = {};
        for (const win of windows.slice(0, 8)) {
          keyframesByWindow[win.windowIndex] = await extractKeyframesForWindow(
            videoPath,
            win.start,
            win.end,
            tempDir
          );
        }
      }
      onProgress?.({ stage: 'llm-gemini', percent: 70 });
      const llmItems = await analyzeWithGemini({
        apiKey: settings?.geminiApiKey || process.env.GEMINI_API_KEY,
        model: settings?.geminiModel || 'gemini-2.5-flash',
        windows,
        userPrompt,
        categories: Array.from(requestedCategories),
        keyframesByWindow,
      });
      clips = mapLlmResultsToClips(llmItems, windows, duration, promptTokens);
    } catch (err) {
      fallbackReason = `Gemini fallback: ${err?.message || 'unknown error'}`;
      providerUsed = 'heuristic';
    }
  } else {
    providerUsed = 'heuristic';
  }

  if (providerUsed === 'heuristic' || clips.length === 0) {
    if (providerUsed !== 'heuristic' && clips.length === 0 && !fallbackReason) {
      fallbackReason = `${providerUsed} returned no clips; used heuristic scoring`;
      providerUsed = 'heuristic';
    }
    onProgress?.({ stage: 'heuristic', percent: 80 });
    clips = windows.map((win) => scoreWindowHeuristically(win, promptTokens, requestedCategories));
  }

  const finalClips = markTopSelected(clips).slice(0, safeMaxClips);
  onProgress?.({ stage: 'highlights-done', percent: 100 });

  return {
    clips: finalClips,
    providerUsed,
    fallbackReason,
  };
}
