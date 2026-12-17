import fs from 'node:fs/promises';
import path from 'node:path';

const MIN_WORDS_PER_LINE = 4;
const TARGET_WORDS_PER_LINE = 5;
const MAX_WORDS_PER_LINE = 6;

function round3(n) {
  return Math.round(n * 1000) / 1000;
}

/**
 * Formats seconds into ASS timestamp format H:MM:SS.cc.
 */
export function formatAssTime(seconds) {
  const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const totalCs = Math.round(safe * 100);
  const cs = totalCs % 100;
  const totalSec = Math.floor(totalCs / 100);
  const sec = totalSec % 60;
  const totalMin = Math.floor(totalSec / 60);
  const min = totalMin % 60;
  const hours = Math.floor(totalMin / 60);

  return `${hours}:${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

/**
 * Escapes ASS control characters ({, }) and converts line breaks to \N.
 */
export function escapeAssText(text) {
  return String(text ?? '')
    .replace(/\r\n|\r|\n/g, '\\N')
    .replace(/\{/g, '\\{')
    .replace(/\}/g, '\\}');
}

/**
 * Splits a token list into balanced chunks of 4-6 words for vertical captions.
 */
function splitWordsIntoLines(items) {
  if (items.length <= MAX_WORDS_PER_LINE) {
    return [items];
  }

  const lines = [];
  let idx = 0;

  while (idx < items.length) {
    const remaining = items.length - idx;
    if (remaining <= MAX_WORDS_PER_LINE) {
      lines.push(items.slice(idx));
      break;
    }

    let size = TARGET_WORDS_PER_LINE;
    // Avoid leaving a short 1-3 word orphan at the end.
    if (remaining - size < MIN_WORDS_PER_LINE && remaining <= MAX_WORDS_PER_LINE * 2) {
      size = Math.ceil(remaining / 2);
    } else {
      // Prefer breaking right after punctuation at word 4 or 5.
      for (let probe = MIN_WORDS_PER_LINE; probe <= MAX_WORDS_PER_LINE && idx + probe < items.length; probe++) {
        const wText = typeof items[idx + probe - 1] === 'string'
          ? items[idx + probe - 1]
          : items[idx + probe - 1].word;
        if (/[,.!?;:]$/.test(wText) && remaining - probe >= MIN_WORDS_PER_LINE) {
          size = probe;
          break;
        }
      }
    }

    lines.push(items.slice(idx, idx + size));
    idx += size;
  }

  return lines;
}

/**
 * Slices a VOD transcript into [0, clipEnd - clipStart] relative caption lines
 * of 4-6 words suitable for Reels/TikTok vertical video.
 */
export function sliceCaptionsForClip(transcript, clipStart, clipEnd) {
  if (!Array.isArray(transcript) || transcript.length === 0) {
    return [];
  }
  const startBound = Number(clipStart);
  const endBound = Number(clipEnd);
  if (!Number.isFinite(startBound) || !Number.isFinite(endBound) || endBound <= startBound) {
    return [];
  }

  const clipDuration = round3(endBound - startBound);
  const captions = [];

  for (const seg of transcript) {
    if (!seg || typeof seg.text !== 'string') continue;
    const segRawStart = Number(seg.start);
    const segRawEnd = Number(seg.end);
    if (!Number.isFinite(segRawStart) || !Number.isFinite(segRawEnd)) continue;
    if (segRawEnd <= startBound || segRawStart >= endBound) continue;

    const cleanText = seg.text.replace(/\s+/g, ' ').trim();
    if (!cleanText) continue;

    const hasWords = Array.isArray(seg.words) && seg.words.length > 0;

    if (hasWords) {
      const clippedWords = [];
      for (const w of seg.words) {
        if (!w || typeof w.word !== 'string') continue;
        const wordText = w.word.trim();
        if (!wordText) continue;
        const wStart = Number(w.start);
        const wEnd = Number(w.end);
        if (!Number.isFinite(wStart) || !Number.isFinite(wEnd)) continue;
        if (wEnd <= startBound || wStart >= endBound) continue;

        const relStart = Math.max(0, round3(wStart - startBound));
        let relEnd = Math.min(clipDuration, round3(wEnd - startBound));
        if (relEnd <= relStart) {
          relEnd = Math.min(clipDuration, round3(relStart + 0.05));
        }
        if (relEnd > relStart) {
          clippedWords.push({ start: relStart, end: relEnd, word: wordText });
        }
      }

      if (clippedWords.length > 0) {
        const chunks = splitWordsIntoLines(clippedWords);
        for (const chunk of chunks) {
          const lineStart = chunk[0].start;
          const lineEnd = Math.max(lineStart + 0.05, chunk[chunk.length - 1].end);
          captions.push({
            start: round3(lineStart),
            end: Math.min(clipDuration, round3(lineEnd)),
            text: chunk.map((w) => w.word).join(' '),
            words: chunk,
          });
        }
        continue;
      }
    }

    const relStart = Math.max(0, round3(segRawStart - startBound));
    const relEnd = Math.min(clipDuration, round3(segRawEnd - startBound));
    if (relEnd <= relStart) continue;

    const tokens = cleanText.split(/\s+/).filter(Boolean);
    if (tokens.length === 0) continue;

    const chunks = splitWordsIntoLines(tokens);
    if (chunks.length === 1) {
      captions.push({
        start: relStart,
        end: relEnd,
        text: chunks[0].join(' '),
        words: [],
      });
      continue;
    }

    const totalWeight = chunks.reduce(
      (sum, chunk) => sum + chunk.reduce((wSum, t) => wSum + t.length + 1, 0),
      0
    );
    const segSpan = relEnd - relStart;
    let cursor = relStart;

    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i];
      const weight = chunk.reduce((wSum, t) => wSum + t.length + 1, 0);
      const isLast = i === chunks.length - 1;
      const chunkEnd = isLast
        ? relEnd
        : Math.min(relEnd, round3(cursor + (segSpan * weight) / totalWeight));
      const safeEnd = Math.max(round3(cursor + 0.05), chunkEnd);

      captions.push({
        start: round3(cursor),
        end: Math.min(clipDuration, safeEnd),
        text: chunk.join(' '),
        words: [],
      });
      cursor = safeEnd;
    }
  }

  captions.sort((a, b) => a.start - b.start || a.end - b.end);
  return captions;
}

const STYLE_PRESETS = {
  'reels-pop': {
    name: 'ReelsPop',
    font: 'Arial Black',
    baseFontSize: 74,
    primaryColour: '&H0000EAFF', // Vivid gold/amber in ASS BGR
    secondaryColour: '&H00FFFFFF',
    outlineColour: '&H00000000',
    backColour: '&H80000000',
    bold: -1,
    borderStyle: 1,
    outline: 6,
    shadow: 3,
    marginV: 260,
    marginLR: 72,
    uppercase: true,
  },
  'tiktok-karaoke': {
    name: 'TikTokKaraoke',
    font: 'Arial Black',
    baseFontSize: 72,
    primaryColour: '&H0000D4FF', // Highlight sweep color (amber)
    secondaryColour: '&H00FFFFFF', // Unhighlighted text color (white)
    outlineColour: '&H00000000',
    backColour: '&H80000000',
    bold: -1,
    borderStyle: 1,
    outline: 6,
    shadow: 2,
    marginV: 260,
    marginLR: 72,
    uppercase: false,
  },
  'clean-minimal': {
    name: 'CleanMinimal',
    font: 'Arial',
    baseFontSize: 54,
    primaryColour: '&H00F8FAFC',
    secondaryColour: '&H00F8FAFC',
    outlineColour: '&H990D1015',
    backColour: '&H990D1015',
    bold: 0,
    borderStyle: 3,
    outline: 12,
    shadow: 1,
    marginV: 180,
    marginLR: 80,
    uppercase: false,
  },
};

function buildKaraokeDialogueText(caption) {
  const rawText = String(caption.text ?? '').replace(/[ \t]+/g, ' ').trim();
  if (!rawText) return '';

  const lineDurCs = Math.max(10, Math.round((caption.end - caption.start) * 100));
  const words = Array.isArray(caption.words) && caption.words.length > 0
    ? caption.words
    : null;

  if (words) {
    const tokens = words.filter((w) => w && String(w.word ?? '').trim());
    if (tokens.length > 0) {
      const parts = [];
      for (let i = 0; i < tokens.length; i++) {
        const w = tokens[i];
        const durCs = Math.max(4, Math.round((Number(w.end) - Number(w.start)) * 100) || 10);
        const escaped = escapeAssText(String(w.word).trim());
        parts.push(`{\\kf${durCs}}${escaped}`);
      }
      return parts.join(' ');
    }
  }

  const tokens = rawText.split(/[ \t]+/).filter(Boolean);
  const totalChars = tokens.reduce((acc, t) => acc + Math.max(1, t.length), 0) || 1;
  let remainingCs = lineDurCs;
  const parts = [];

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    const isLast = i === tokens.length - 1;
    const cs = isLast
      ? Math.max(1, remainingCs)
      : Math.max(1, Math.round((lineDurCs * Math.max(1, token.length)) / totalChars));
    remainingCs = Math.max(1, remainingCs - cs);
    parts.push(`{\\kf${cs}}${escapeAssText(token)}`);
  }

  return parts.join(' ');
}

export const SAFE_ZONE_PRESETS = {
  tiktok: { marginV: 460, marginLR: 120 },
  shorts: { marginV: 380, marginLR: 100 },
  reels: { marginV: 340, marginLR: 96 },
};

export function resolveSafeZone(safeZone) {
  if (typeof safeZone !== 'string') return null;
  const key = safeZone.trim().toLowerCase();
  return SAFE_ZONE_PRESETS[key] || null;
}

/**
 * Formats seconds into SRT timestamp format HH:MM:SS,mmm.
 */
export function formatSrtTime(seconds) {
  const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const totalMs = Math.round(safe * 1000);
  const ms = totalMs % 1000;
  const totalSec = Math.floor(totalMs / 1000);
  const sec = totalSec % 60;
  const totalMin = Math.floor(totalSec / 60);
  const min = totalMin % 60;
  const hours = Math.floor(totalMin / 60);

  return `${String(hours).padStart(2, '0')}:${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
}

/**
 * Generates a SubRip (.srt) subtitle document from clip-relative captions.
 */
export function buildSrtSubtitles(captions) {
  const list = Array.isArray(captions) ? captions : [];
  const blocks = [];
  let index = 1;

  for (const cap of list) {
    if (!cap || typeof cap.text !== 'string') continue;
    const rawStart = Number(cap.start);
    const rawEnd = Number(cap.end);
    if (!Number.isFinite(rawStart) || !Number.isFinite(rawEnd)) continue;

    const text = cap.text.replace(/\r\n|\r/g, '\n').replace(/[ \t]+/g, ' ').trim();
    if (!text) continue;

    const start = Math.max(0, rawStart);
    const end = Math.max(start + 0.05, rawEnd);
    blocks.push(`${index}\n${formatSrtTime(start)} --> ${formatSrtTime(end)}\n${text}`);
    index += 1;
  }

  return blocks.length > 0 ? `${blocks.join('\n\n')}\n` : '';
}

/**
 * Writes UTF-8 .srt subtitle sidecar file to disk.
 */
export async function writeSrtFile(captions, outPath) {
  const content = buildSrtSubtitles(captions);
  await fs.mkdir(path.dirname(outPath), { recursive: true });
  await fs.writeFile(outPath, content, 'utf8');
  return outPath;
}

/**
 * Generates an Advanced SubStation Alpha (.ass) subtitle document.
 */
export function buildAssSubtitles(captions, { style = 'reels-pop', width = 1080, height = 1920, safeZone = null } = {}) {
  const preset = STYLE_PRESETS[style] || STYLE_PRESETS['reels-pop'];
  const zone = resolveSafeZone(safeZone);
  const scaleY = height / 1920;
  const scaleX = width / 1080;

  const fontSize = Math.max(28, Math.round(preset.baseFontSize * scaleY));
  const baseMarginV = zone ? Math.max(preset.marginV, zone.marginV) : preset.marginV;
  const baseMarginLR = zone ? Math.max(preset.marginLR, zone.marginLR) : preset.marginLR;
  const marginV = Math.max(48, Math.round(baseMarginV * scaleY));
  const marginLR = Math.max(36, Math.round(baseMarginLR * scaleX));
  const outline = Math.max(2, Math.round(preset.outline * Math.min(scaleX, scaleY, 1.2)));

  const header = [
    '[Script Info]',
    'Title: VOD Editor Subtitles',
    'ScriptType: v4.00+',
    `PlayResX: ${width}`,
    `PlayResY: ${height}`,
    'WrapStyle: 2',
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: ${preset.name},${preset.font},${fontSize},${preset.primaryColour},${preset.secondaryColour},${preset.outlineColour},${preset.backColour},${preset.bold},0,0,0,100,100,0,0,${preset.borderStyle},${outline},${preset.shadow},2,${marginLR},${marginLR},${marginV},1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ];

  const events = [];
  const list = Array.isArray(captions) ? captions : [];

  for (const cap of list) {
    if (!cap || typeof cap.text !== 'string') continue;
    const rawStart = Number(cap.start);
    const rawEnd = Number(cap.end);
    if (!Number.isFinite(rawStart) || !Number.isFinite(rawEnd)) continue;

    const start = Math.max(0, rawStart);
    const end = Math.max(start + 0.05, rawEnd);

    let dialogueText = '';
    if (style === 'tiktok-karaoke') {
      dialogueText = buildKaraokeDialogueText({ ...cap, start, end });
    } else {
      const content = preset.uppercase ? cap.text.toUpperCase() : cap.text;
      const escaped = escapeAssText(content.trim());
      if (style === 'reels-pop') {
        dialogueText = `{\\fscx108\\fscy108\\t(0,90,\\fscx100\\fscy100)}${escaped}`;
      } else {
        dialogueText = escaped;
      }
    }

    if (!dialogueText) continue;
    events.push(
      `Dialogue: 0,${formatAssTime(start)},${formatAssTime(end)},${preset.name},,0,0,0,,${dialogueText}`
    );
  }

  return `${header.join('\n')}\n${events.join('\n')}\n`;
}

/**
 * Writes UTF-8 (with BOM) .ass subtitle file to disk.
 */
export async function writeAssFile(captions, outPath, options = {}) {
  const content = buildAssSubtitles(captions, options);
  await fs.mkdir(path.dirname(outPath), { recursive: true });
  await fs.writeFile(outPath, `\uFEFF${content}`, 'utf8');
  return outPath;
}
