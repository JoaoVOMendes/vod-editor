import { config } from '../config.js';
import { detectSilenceIntervals } from './signal-analyzer.js';

const TRANSCRIPT_INTEREST_TERMS = [
  'matei', 'abate', 'kill', 'triple', 'quadra', 'penta', 'ace', 'headshot', 'hs', 'capa',
  'deitei', 'levei', 'eliminei', 'morri', 'matou', 'tomei', 'fui de base', 'rip', 'roubado',
  'kkkk', 'haha', 'rsrs', 'engracado', 'rindo', 'socorro', 'bugou', 'trollei', 'absurdo',
  'clutch', '1v', 'ultimo', 'ganhei', 'vencemos', 'virada', 'defuse', 'plant', 'ranked',
  'caralho', 'nossa', 'mds', 'wtf', 'omg', 'insano', 'clipa', 'clip'
];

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
 * Computes Intersection-over-Union (IoU) between two [start, end] intervals.
 */
function computeIoU(a, b) {
  const interStart = Math.max(a.start, b.start);
  const interEnd = Math.min(a.end, b.end);
  const intersection = Math.max(0, interEnd - interStart);
  if (intersection <= 0) return 0;
  const union = (a.end - a.start) + (b.end - b.start) - intersection;
  return union > 0 ? intersection / union : 0;
}

/**
 * Scores a transcript segment for conversational excitement or gaming action cues.
 */
function scoreTranscriptSegment(seg) {
  const raw = String(seg?.text || '');
  if (!raw.trim()) return 0;
  const norm = stripAccents(raw);

  let hits = 0;
  for (const term of TRANSCRIPT_INTEREST_TERMS) {
    if (norm.includes(term)) hits += 1;
  }

  const exclamations = (raw.match(/!/g) || []).length;
  const laughs = (norm.match(/(k{3,}|ha{2,}|rs{2,})/g) || []).length;
  const capsWords = (raw.match(/\b[A-ZÁÉÍÓÚÃÕÇ]{3,}\b/g) || []).length;

  return hits * 0.35 + Math.min(3, exclamations) * 0.12 + laughs * 0.3 + Math.min(2, capsWords) * 0.1;
}

/**
 * Collects combined peak anchors from audio/scene signals and interesting transcript segments.
 */
function collectAnchors(duration, signals, transcript, maxClips) {
  const anchors = [];
  const audioRms = Array.isArray(signals?.audioRms) ? signals.audioRms : [];
  const sceneScore = Array.isArray(signals?.sceneScore) ? signals.sceneScore : [];
  const combined = Array.isArray(signals?.combinedEnergy) ? signals.combinedEnergy : [];

  const getSignalAt = (t) => {
    const idx = clamp(Math.floor(t), 0, Math.max(0, combined.length - 1));
    return {
      audio: audioRms[idx] ?? 0,
      scene: sceneScore[idx] ?? 0,
      score: combined[idx] ?? 0,
    };
  };

  if (Array.isArray(signals?.peaks) && signals.peaks.length > 0) {
    for (const peak of signals.peaks.slice(0, maxClips * 2)) {
      const t = clamp(Number(peak.time) || 0, 0, duration);
      anchors.push({
        time: t,
        priority: Number(peak.score) || getSignalAt(t).score || 0.5,
        source: 'signal',
      });
    }
  } else if (combined.length > 0) {
    for (let i = 0; i < combined.length; i += 1) {
      const val = combined[i];
      const left = i > 0 ? combined[i - 1] : -1;
      const right = i + 1 < combined.length ? combined[i + 1] : -1;
      if (val >= 0.25 && val >= left && val >= right) {
        anchors.push({ time: i, priority: val, source: 'signal' });
      }
    }
  }

  if (Array.isArray(transcript) && transcript.length > 0) {
    for (const seg of transcript) {
      const textScore = scoreTranscriptSegment(seg);
      if (textScore >= 0.24) {
        const mid = clamp(((Number(seg.start) || 0) + (Number(seg.end) || 0)) / 2, 0, duration);
        const sig = getSignalAt(mid);
        anchors.push({
          time: mid,
          priority: Math.min(1.5, sig.score * 0.6 + textScore),
          source: 'transcript',
        });
      }
    }
  }

  // Fallback coverage anchors when signals and transcript produce too few candidates.
  if (anchors.length === 0 && duration > 0) {
    const step = Math.max(30, duration / Math.min(maxClips, 4));
    for (let t = step / 2; t < duration; t += step) {
      anchors.push({ time: t, priority: 0.1, source: 'fallback' });
    }
  }

  anchors.sort((a, b) => b.priority - a.priority);
  return anchors;
}

/**
 * Snaps a boundary timestamp to the nearest natural speech segment edge within `toleranceSec`.
 */
function snapToSpeechBoundary(targetTime, transcript, edge, minBound, maxBound, toleranceSec = 8) {
  if (!Array.isArray(transcript) || transcript.length === 0) {
    return clamp(targetTime, minBound, maxBound);
  }

  let bestTime = targetTime;
  let bestDist = toleranceSec + 0.001;

  for (const seg of transcript) {
    const candidate = edge === 'start' ? Number(seg.start) : Number(seg.end);
    if (!Number.isFinite(candidate)) continue;
    if (candidate < minBound || candidate > maxBound) continue;
    const dist = Math.abs(candidate - targetTime);
    if (dist < bestDist) {
      bestDist = dist;
      bestTime = candidate;
    }
  }

  return clamp(bestTime, minBound, maxBound);
}

/**
 * Builds a single bounded [start, end] window around `peakTime` with pre/post-roll and speech snapping.
 */
function buildWindowAroundPeak(peakTime, duration, transcript, minDuration, maxDuration) {
  const effectiveMin = Math.min(minDuration, duration);
  const effectiveMax = Math.min(maxDuration, duration);

  if (duration <= effectiveMin) {
    return { start: 0, end: round2(duration) };
  }

  const targetLen = clamp(
    effectiveMin + Math.min(15, (effectiveMax - effectiveMin) * 0.25),
    effectiveMin,
    effectiveMax
  );

  // Preserve 12-20s pre-roll and 10-15s post-roll around the main peak, then fill targetLen.
  const preRoll = clamp(targetLen * 0.56, 16, Math.max(16, targetLen - 13));
  const postRoll = Math.max(13, targetLen - preRoll);

  let start = peakTime - preRoll;
  let end = peakTime + postRoll;

  if (start < 0) {
    end = Math.min(duration, end + Math.abs(start));
    start = 0;
  }
  if (end > duration) {
    start = Math.max(0, start - (end - duration));
    end = duration;
  }

  // Snap start/end to nearby speech boundaries without violating [effectiveMin, effectiveMax] or pre/post-roll.
  const maxStart = Math.max(0, Math.min(peakTime - Math.min(12, peakTime), end - effectiveMin));
  const minStart = Math.max(0, end - effectiveMax);
  start = snapToSpeechBoundary(start, transcript, 'start', minStart, maxStart, 8);

  const minEnd = Math.min(duration, Math.max(peakTime + Math.min(10, duration - peakTime), start + effectiveMin));
  const maxEnd = Math.min(duration, start + effectiveMax);
  end = snapToSpeechBoundary(end, transcript, 'end', minEnd, maxEnd, 8);

  // Final strict bounds clamp.
  start = clamp(start, 0, Math.max(0, duration - effectiveMin));
  end = clamp(end, Math.min(duration, start + effectiveMin), Math.min(duration, start + effectiveMax));

  return {
    start: round2(start),
    end: round2(end),
  };
}

/**
 * Computes window signal summary and extracts overlapping transcript segments.
 */
function enrichWindow(bounds, anchor, signals, transcript) {
  const { start, end } = bounds;
  const audioRms = Array.isArray(signals?.audioRms) ? signals.audioRms : [];
  const sceneScore = Array.isArray(signals?.sceneScore) ? signals.sceneScore : [];
  const combined = Array.isArray(signals?.combinedEnergy) ? signals.combinedEnergy : [];

  const sIdx = Math.max(0, Math.floor(start));
  const eIdx = Math.max(sIdx + 1, Math.ceil(end));

  let audioPeak = 0;
  let scenePeak = 0;
  let energySum = 0;
  let energyMax = 0;
  let count = 0;

  for (let i = sIdx; i < eIdx && i < combined.length; i += 1) {
    const a = audioRms[i] ?? 0;
    const sc = sceneScore[i] ?? 0;
    const c = combined[i] ?? 0;
    if (a > audioPeak) audioPeak = a;
    if (sc > scenePeak) scenePeak = sc;
    if (c > energyMax) energyMax = c;
    energySum += c;
    count += 1;
  }

  const meanEnergy = count > 0 ? energySum / count : 0;
  const signalScore = round2(Math.min(1, 0.65 * energyMax + 0.35 * meanEnergy));

  const segments = Array.isArray(transcript)
    ? transcript.filter((seg) => Number(seg.end) > start && Number(seg.start) < end)
    : [];

  const transcriptText = segments.map((s) => String(s.text || '').trim()).filter(Boolean).join(' ');

  return {
    start,
    end,
    duration: round2(end - start),
    peakTime: round2(anchor.time),
    signalScore,
    audioPeak: round2(audioPeak),
    scenePeak: round2(scenePeak),
    priority: anchor.priority,
    source: anchor.source,
    segments,
    transcriptText,
  };
}

/**
 * Trims leading/trailing silence and marks internal long pauses for a candidate [start, end] window.
 */
export function trimWindowSilence({
  start,
  end,
  peakTime,
  minDuration = 60,
  silenceIntervals = [],
  padSec = 1,
  minPauseSec = 2,
}) {
  const origStart = Number(start) || 0;
  const origEnd = Math.max(origStart, Number(end) || 0);
  const safePad = Math.max(0, Number(padSec) || 0);
  const safeMinPause = Math.max(1, Number(minPauseSec) || 2);
  const safePeak = clamp(Number.isFinite(peakTime) ? peakTime : (origStart + origEnd) / 2, origStart, origEnd);
  const minFloor = Math.min(Math.max(5, Number(minDuration) || 10), 10);

  if (!Array.isArray(silenceIntervals) || silenceIntervals.length === 0 || origEnd - origStart <= minFloor) {
    return {
      start: round2(origStart),
      end: round2(origEnd),
      trimmedSilenceSec: 0,
      activeSegments: [{ start: round2(origStart), end: round2(origEnd) }],
    };
  }

  let newStart = origStart;
  let newEnd = origEnd;

  const sorted = silenceIntervals
    .map((s) => ({ start: Number(s.start) || 0, end: Number(s.end) || 0 }))
    .filter((s) => s.end > origStart && s.start < origEnd && s.end - s.start >= safeMinPause)
    .sort((a, b) => a.start - b.start);

  // Trim leading silence overlapping window start without crossing peakTime or minFloor.
  for (const s of sorted) {
    if (s.start <= newStart + 0.5 && s.end > newStart && s.end <= safePeak - safePad) {
      const candidate = Math.min(s.end - safePad, newEnd - minFloor, safePeak - safePad);
      if (candidate - newStart >= safeMinPause) {
        newStart = candidate;
      }
    }
  }

  // Trim trailing silence overlapping window end without crossing peakTime or minFloor.
  for (let i = sorted.length - 1; i >= 0; i -= 1) {
    const s = sorted[i];
    if (s.end >= newEnd - 0.5 && s.start < newEnd && s.start >= safePeak + safePad) {
      const candidate = Math.max(s.start + safePad, newStart + minFloor, safePeak + safePad);
      if (newEnd - candidate >= safeMinPause) {
        newEnd = candidate;
      }
    }
  }

  // Build activeSegments by splitting out remaining internal pauses inside (newStart, newEnd).
  const activeSegments = [];
  let cursor = newStart;
  let internalTrimmed = 0;

  for (const s of sorted) {
    const cutStart = Math.max(cursor, s.start + safePad);
    const cutEnd = Math.min(newEnd, s.end - safePad);
    if (cutEnd - cutStart >= safeMinPause) {
      if (cutStart > cursor) {
        activeSegments.push({ start: round2(cursor), end: round2(cutStart) });
      }
      internalTrimmed += cutEnd - cutStart;
      cursor = cutEnd;
    }
  }
  if (cursor < newEnd) {
    activeSegments.push({ start: round2(cursor), end: round2(newEnd) });
  }
  if (activeSegments.length === 0) {
    activeSegments.push({ start: round2(newStart), end: round2(newEnd) });
  }

  const edgeTrimmed = Math.max(0, newStart - origStart) + Math.max(0, origEnd - newEnd);
  return {
    start: round2(newStart),
    end: round2(newEnd),
    trimmedSilenceSec: round2(edgeTrimmed + internalTrimmed),
    activeSegments,
  };
}

/**
 * Builds deduplicated candidate clip windows around signal peaks and transcript highlights.
 */
export function buildCandidateWindows({
  duration,
  signals,
  transcript = [],
  minDuration = 60,
  maxDuration = 120,
  maxClips = 12,
  trimSilence = config.DEFAULT_TRIM_SILENCE,
  silenceRmsThreshold = config.SILENCE_RMS_THRESHOLD,
  minSilenceSec = config.MIN_SILENCE_SEC,
}) {
  const totalDuration = Number(duration);
  if (!Number.isFinite(totalDuration) || totalDuration <= 0) {
    return [];
  }

  const safeMin = Math.max(5, Number(minDuration) || 60);
  const safeMax = Math.max(safeMin, Number(maxDuration) || 120);
  const limit = Math.max(1, Number(maxClips) || 12);
  const shouldTrim = Boolean(trimSilence);
  const silenceIntervals = shouldTrim
    ? (Array.isArray(signals?.silenceIntervals)
        ? signals.silenceIntervals
        : detectSilenceIntervals(signals?.audioRms || [], {
            rmsThreshold: silenceRmsThreshold,
            minSilenceSec,
          }))
    : [];

  const anchors = collectAnchors(totalDuration, signals, transcript, limit);
  const rawWindows = [];

  for (const anchor of anchors) {
    const baseBounds = buildWindowAroundPeak(anchor.time, totalDuration, transcript, safeMin, safeMax);
    if (baseBounds.end - baseBounds.start <= 0) continue;

    if (shouldTrim) {
      const trimmed = trimWindowSilence({
        start: baseBounds.start,
        end: baseBounds.end,
        peakTime: anchor.time,
        minDuration: safeMin,
        silenceIntervals,
        minPauseSec: minSilenceSec,
      });
      const win = enrichWindow({ start: trimmed.start, end: trimmed.end }, anchor, signals, transcript);
      win.trimSilence = true;
      win.trimmedSilenceSec = trimmed.trimmedSilenceSec;
      win.activeSegments = trimmed.activeSegments;
      rawWindows.push(win);
    } else {
      rawWindows.push(enrichWindow(baseBounds, anchor, signals, transcript));
    }
  }

  // Greedy NMS deduplication by priority descending, rejecting > 40% IoU overlaps.
  rawWindows.sort((a, b) => b.priority - a.priority);
  const kept = [];
  for (const win of rawWindows) {
    const overlaps = kept.some((existing) => computeIoU(existing, win) > 0.4);
    if (!overlaps) {
      kept.push(win);
      if (kept.length >= limit) break;
    }
  }

  kept.sort((a, b) => a.start - b.start);
  return kept.map((win, idx) => ({
    windowIndex: idx,
    ...win,
  }));
}

function parseMarkerTimestamp(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) && raw >= 0 ? raw : null;
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s) return null;
  if (/^\d+(?:\.\d+)?$/.test(s)) return Number(s);
  const m = s.match(/^(\d+):(\d{1,2})(?::(\d{1,2}(?:\.\d+)?))?$/);
  if (!m) return null;
  if (m[3] !== undefined) {
    return Number(m[2]) < 60 && Number(m[3]) < 60 ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : null;
  }
  return Number(m[2]) < 60 ? Number(m[1]) * 60 + Number(m[2]) : null;
}

function extractRawMarkers(payload) {
  if (Array.isArray(payload)) return { format: 'json', items: payload };
  if (!payload || typeof payload !== 'object') return { format: 'json', items: [] };
  if (Array.isArray(payload.data)) {
    const items = payload.data.flatMap((e) => (
      Array.isArray(e?.videos) ? e.videos.flatMap((v) => v?.markers || [])
        : (Array.isArray(e?.markers) ? e.markers : (e && typeof e === 'object' ? [e] : []))
    ));
    return { format: 'twitch', items };
  }
  if (Array.isArray(payload.videos)) {
    return { format: 'twitch', items: payload.videos.flatMap((v) => v?.markers || []) };
  }
  const list = payload.markers || payload.chapters || payload.events;
  if (!Array.isArray(list)) return { format: 'json', items: [] };
  const format = typeof payload.format === 'string' && payload.format.trim() ? payload.format.trim().toLowerCase() : 'obs';
  return { format, items: list };
}

function normalizeMarkerItem(item, format) {
  if (!item || typeof item !== 'object') return null;
  const rawTime = item.position_seconds ?? item.timestamp ?? item.time ?? item.offset ?? item.start ?? item.sec ?? item.seconds;
  let time = parseMarkerTimestamp(rawTime);
  if (time === null) {
    const ms = Number(item.offset_ms ?? item.time_ms ?? item.ms);
    if (Number.isFinite(ms) && ms >= 0) time = ms / 1000;
  }
  if (time === null) return null;

  const endVal = parseMarkerTimestamp(item.end);
  const durVal = Number(item.duration ?? item.length);
  const end = (endVal !== null && endVal > time)
    ? endVal
    : (Number.isFinite(durVal) && durVal > 0 ? time + durVal : null);

  return {
    time,
    end,
    label: String(item.description || item.label || item.title || item.name || item.note || item.text || item.comment || '').trim(),
    category: String(item.category || item.type || item.kind || '').trim().toLowerCase(),
    format: item.position_seconds !== undefined ? 'twitch' : format,
  };
}

/**
 * Converts OBS/Twitch JSON recording markers into bounded, enriched candidate clip windows.
 */
export function buildWindowsFromMarkers({
  markers,
  duration,
  signals = null,
  transcript = [],
  minDuration = 30,
  maxDuration = 120,
  maxClips = 20,
  trimSilence = config.DEFAULT_TRIM_SILENCE,
  silenceRmsThreshold = config.SILENCE_RMS_THRESHOLD,
  minSilenceSec = config.MIN_SILENCE_SEC,
}) {
  const totalDuration = Number(duration);
  if (!Number.isFinite(totalDuration) || totalDuration <= 0) return [];

  const { format, items } = extractRawMarkers(markers);
  const normalized = items
    .map((item) => normalizeMarkerItem(item, format))
    .filter((m) => m !== null && m.time <= totalDuration + 5)
    .map((m) => ({ ...m, time: clamp(m.time, 0, totalDuration) }));
  if (normalized.length === 0) return [];

  const safeMin = Math.max(5, Number(minDuration) || 30);
  const safeMax = Math.max(safeMin, Number(maxDuration) || 120);
  const limit = Math.max(1, Number(maxClips) || 20);
  const shouldTrim = Boolean(trimSilence);
  const silenceIntervals = shouldTrim
    ? (Array.isArray(signals?.silenceIntervals)
        ? signals.silenceIntervals
        : (Array.isArray(signals?.audioRms)
            ? detectSilenceIntervals(signals.audioRms, { rmsThreshold: silenceRmsThreshold, minSilenceSec })
            : []))
    : [];

  const rawWindows = [];
  for (const marker of normalized) {
    let bounds = marker.end !== null && marker.end > marker.time + 1
      ? {
          start: round2(clamp(marker.time, 0, Math.max(0, totalDuration - 1))),
          end: round2(clamp(marker.end, Math.min(totalDuration, marker.time + Math.min(5, totalDuration)), Math.min(totalDuration, marker.time + safeMax))),
        }
      : buildWindowAroundPeak(marker.time, totalDuration, transcript, safeMin, safeMax);
    if (bounds.end - bounds.start <= 0) continue;

    let trimInfo = null;
    if (shouldTrim && silenceIntervals.length > 0) {
      trimInfo = trimWindowSilence({
        start: bounds.start,
        end: bounds.end,
        peakTime: marker.time,
        minDuration: safeMin,
        silenceIntervals,
        minPauseSec: minSilenceSec,
      });
      bounds = { start: trimInfo.start, end: trimInfo.end };
    }

    const win = enrichWindow(bounds, { time: marker.time, priority: 1.0, source: 'marker' }, signals, transcript);
    if (trimInfo) {
      Object.assign(win, { trimSilence: true, trimmedSilenceSec: trimInfo.trimmedSilenceSec, activeSegments: trimInfo.activeSegments });
    }
    Object.assign(win, { markerLabel: marker.label, markerCategory: marker.category, markerFormat: marker.format, markerTime: round2(marker.time) });
    rawWindows.push(win);
  }

  const kept = [];
  for (const win of rawWindows) {
    if (!kept.some((existing) => computeIoU(existing, win) > 0.5)) {
      kept.push(win);
      if (kept.length >= limit) break;
    }
  }
  kept.sort((a, b) => a.start - b.start);
  return kept.map((win, idx) => ({ windowIndex: idx, ...win }));
}
