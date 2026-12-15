import { spawn } from 'node:child_process';

const AUDIO_SAMPLE_RATE = 8000;
const BYTES_PER_SAMPLE = 2;
const BYTES_PER_SECOND = AUDIO_SAMPLE_RATE * BYTES_PER_SAMPLE;
const ROLLING_WINDOW_SEC = 60;

function clamp01(value) {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function round4(value) {
  return Math.round(value * 10000) / 10000;
}

/**
 * Probes media duration in seconds using ffprobe when duration is not supplied.
 */
async function probeDurationFallback(videoPath) {
  return new Promise((resolve) => {
    const proc = spawn(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', videoPath],
      { windowsHide: true }
    );
    let out = '';
    proc.stdout.on('data', (chunk) => {
      out += chunk.toString('utf8');
    });
    proc.on('error', () => resolve(0));
    proc.on('close', () => {
      const parsed = Number.parseFloat(out.trim());
      resolve(Number.isFinite(parsed) && parsed > 0 ? parsed : 0);
    });
  });
}

/**
 * Streams 8kHz mono s16le PCM via ffmpeg and computes RMS per 1-second bucket without buffering audio in RAM.
 */
function extractAudioRms(videoPath, totalSeconds, onProgress) {
  return new Promise((resolve) => {
    const rms = new Array(totalSeconds).fill(0);
    let secondIndex = 0;
    let sumSquares = 0;
    let sampleCount = 0;
    let trailingByte = null;
    let lastReportedPct = -1;

    const proc = spawn(
      'ffmpeg',
      ['-hide_banner', '-loglevel', 'error', '-i', videoPath, '-vn', '-ac', '1', '-ar', String(AUDIO_SAMPLE_RATE), '-f', 's16le', 'pipe:1'],
      { windowsHide: true }
    );

    const pushSample = (int16Val) => {
      const normalized = int16Val / 32768;
      sumSquares += normalized * normalized;
      sampleCount += 1;
      if (sampleCount >= AUDIO_SAMPLE_RATE) {
        if (secondIndex < totalSeconds) {
          rms[secondIndex] = Math.sqrt(sumSquares / AUDIO_SAMPLE_RATE);
        }
        secondIndex += 1;
        sumSquares = 0;
        sampleCount = 0;

        if (onProgress) {
          const pct = Math.min(50, Math.round((secondIndex / totalSeconds) * 50));
          if (pct !== lastReportedPct) {
            lastReportedPct = pct;
            onProgress({ stage: 'signals-audio', percent: pct });
          }
        }
      }
    };

    proc.stdout.on('data', (chunk) => {
      let buf = chunk;
      if (trailingByte !== null) {
        buf = Buffer.concat([Buffer.from([trailingByte]), chunk]);
        trailingByte = null;
      }
      const evenLen = buf.length - (buf.length % BYTES_PER_SAMPLE);
      if (evenLen < buf.length) {
        trailingByte = buf[buf.length - 1];
      }
      for (let i = 0; i < evenLen; i += BYTES_PER_SAMPLE) {
        pushSample(buf.readInt16LE(i));
      }
    });

    proc.stderr.on('data', () => {
      // Drain stderr so ffmpeg never blocks on pipe buffer.
    });

    const finalize = () => {
      if (sampleCount > 0 && secondIndex < totalSeconds) {
        rms[secondIndex] = Math.sqrt(sumSquares / sampleCount);
      }
      resolve(rms);
    };

    proc.on('error', () => resolve(new Array(totalSeconds).fill(0)));
    proc.on('close', (code) => {
      if (code !== 0 && secondIndex === 0 && sampleCount === 0) {
        resolve(new Array(totalSeconds).fill(0));
        return;
      }
      finalize();
    });
  });
}

/**
 * Normalizes raw RMS using a 60s centered rolling baseline + global peak to highlight screams, laughs, and explosions.
 */
function normalizeAudioRms(rawRms) {
  const n = rawRms.length;
  if (n === 0) return [];

  let globalPeak = 0;
  const prefix = new Float64Array(n + 1);
  for (let i = 0; i < n; i += 1) {
    if (rawRms[i] > globalPeak) globalPeak = rawRms[i];
    prefix[i + 1] = prefix[i] + rawRms[i];
  }

  if (globalPeak <= 1e-6) {
    return new Array(n).fill(0);
  }

  const halfWin = Math.floor(ROLLING_WINDOW_SEC / 2);
  const deltas = new Float64Array(n);
  let maxDelta = 0;

  for (let i = 0; i < n; i += 1) {
    const start = Math.max(0, i - halfWin);
    const end = Math.min(n, i + halfWin + 1);
    const baseline = (prefix[end] - prefix[start]) / (end - start);
    const delta = Math.max(0, rawRms[i] - baseline);
    deltas[i] = delta;
    if (delta > maxDelta) maxDelta = delta;
  }

  const deltaScale = Math.max(maxDelta, globalPeak * 0.15);
  const out = new Array(n);
  for (let i = 0; i < n; i += 1) {
    const peakNorm = rawRms[i] / globalPeak;
    const burstNorm = deltaScale > 1e-6 ? deltas[i] / deltaScale : 0;
    out[i] = round4(clamp01(0.35 * peakNorm + 0.65 * burstNorm));
  }
  return out;
}

/**
 * Parses `pts_time` from ffmpeg showinfo filter stderr to count visual scene cuts per second.
 */
function extractSceneCounts(videoPath, totalSeconds, sceneThreshold, onProgress) {
  return new Promise((resolve) => {
    const counts = new Array(totalSeconds).fill(0);
    let lineBuffer = '';
    let lastReportedPct = 50;

    const filter = `fps=2,scale=320:-1,select='gt(scene,${sceneThreshold})',showinfo`;
    const proc = spawn(
      'ffmpeg',
      ['-hide_banner', '-i', videoPath, '-vf', filter, '-f', 'null', '-'],
      { windowsHide: true }
    );

    const parseLine = (line) => {
      const ptsMatch = line.match(/pts_time:(\d+(?:\.\d+)?)/);
      if (ptsMatch) {
        const sec = Math.floor(Number.parseFloat(ptsMatch[1]));
        if (sec >= 0 && sec < totalSeconds) {
          counts[sec] += 1;
        }
      }
      if (onProgress) {
        const timeMatch = line.match(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/);
        if (timeMatch) {
          const curSec =
            Number.parseInt(timeMatch[1], 10) * 3600 +
            Number.parseInt(timeMatch[2], 10) * 60 +
            Number.parseFloat(timeMatch[3]);
          const pct = Math.min(98, 50 + Math.round((curSec / totalSeconds) * 48));
          if (pct > lastReportedPct) {
            lastReportedPct = pct;
            onProgress({ stage: 'signals-scene', percent: pct });
          }
        }
      }
    };

    proc.stderr.on('data', (chunk) => {
      lineBuffer += chunk.toString('utf8');
      const parts = lineBuffer.split(/\r?\n|\r/);
      lineBuffer = parts.pop() || '';
      for (const part of parts) {
        if (part) parseLine(part);
      }
    });

    proc.stdout.on('data', () => {});
    proc.on('error', () => resolve(new Array(totalSeconds).fill(0)));
    proc.on('close', () => {
      if (lineBuffer) parseLine(lineBuffer);
      resolve(counts);
    });
  });
}

/**
 * Normalizes per-second scene cut counts with light temporal smoothing into [0, 1].
 */
function normalizeSceneCounts(counts) {
  const n = counts.length;
  if (n === 0) return [];

  const smoothed = new Array(n).fill(0);
  let maxVal = 0;
  for (let i = 0; i < n; i += 1) {
    const prev = i > 0 ? counts[i - 1] * 0.35 : 0;
    const curr = counts[i];
    const next = i + 1 < n ? counts[i + 1] * 0.35 : 0;
    const val = prev + curr + next;
    smoothed[i] = val;
    if (val > maxVal) maxVal = val;
  }

  if (maxVal <= 0) {
    return new Array(n).fill(0);
  }

  const denom = Math.max(1, maxVal);
  return smoothed.map((v) => round4(clamp01(v / denom)));
}

/**
 * Extracts local peak moments separated by at least `minDistanceSec`.
 */
function detectSignalPeaks(audioRms, sceneScore, combinedEnergy, minDistanceSec = 15) {
  const n = combinedEnergy.length;
  if (n === 0) return [];

  let sum = 0;
  for (let i = 0; i < n; i += 1) sum += combinedEnergy[i];
  const mean = sum / n;

  let varSum = 0;
  for (let i = 0; i < n; i += 1) {
    const d = combinedEnergy[i] - mean;
    varSum += d * d;
  }
  const std = Math.sqrt(varSum / n);
  const threshold = Math.max(0.2, mean + 0.35 * std);

  const candidates = [];
  for (let i = 0; i < n; i += 1) {
    const score = combinedEnergy[i];
    if (score < threshold) continue;
    const left = i > 0 ? combinedEnergy[i - 1] : -1;
    const right = i + 1 < n ? combinedEnergy[i + 1] : -1;
    if (score >= left && score >= right) {
      candidates.push({
        time: i,
        audio: audioRms[i],
        scene: sceneScore[i],
        score,
      });
    }
  }

  candidates.sort((a, b) => b.score - a.score);

  const selected = [];
  for (const cand of candidates) {
    const tooClose = selected.some((p) => Math.abs(p.time - cand.time) < minDistanceSec);
    if (!tooClose) {
      selected.push(cand);
    }
  }
  return selected;
}

/**
 * Detects contiguous low-energy silence intervals (>= minSilenceSec) from per-second audio RMS values.
 */
export function detectSilenceIntervals(audioRms, { rmsThreshold = 0.015, minSilenceSec = 2 } = {}) {
  if (!Array.isArray(audioRms) || audioRms.length === 0) return [];
  const safeThreshold = Number.isFinite(rmsThreshold) ? rmsThreshold : 0.015;
  const safeMinSec = Math.max(1, Number(minSilenceSec) || 2);
  const intervals = [];
  let runStart = null;

  for (let i = 0; i <= audioRms.length; i += 1) {
    const isSilent = i < audioRms.length && (Number(audioRms[i]) || 0) <= safeThreshold;
    if (isSilent && runStart === null) {
      runStart = i;
    } else if (!isSilent && runStart !== null) {
      const duration = i - runStart;
      if (duration >= safeMinSec) {
        intervals.push({ start: runStart, end: i, duration });
      }
      runStart = null;
    }
  }

  return intervals;
}

/**
 * Analyzes audio RMS bursts and visual scene transitions per second across a VOD.
 */
export async function analyzeVideoSignals(
  videoPath,
  durationSec,
  { onProgress, sceneThreshold = 0.22, silenceThreshold = 0.015, minSilenceSec = 2 } = {}
) {
  let effectiveDuration = Number(durationSec);
  if (!Number.isFinite(effectiveDuration) || effectiveDuration <= 0) {
    effectiveDuration = await probeDurationFallback(videoPath);
  }
  const totalSeconds = Math.max(1, Math.ceil(effectiveDuration || 1));

  onProgress?.({ stage: 'signals-audio', percent: 0 });
  const rawAudio = await extractAudioRms(videoPath, totalSeconds, onProgress);
  const audioRms = normalizeAudioRms(rawAudio);

  onProgress?.({ stage: 'signals-scene', percent: 50 });
  const rawScene = await extractSceneCounts(videoPath, totalSeconds, sceneThreshold, onProgress);
  const sceneScore = normalizeSceneCounts(rawScene);

  const hasAudioSignal = audioRms.some((v) => v > 0);
  const hasSceneSignal = sceneScore.some((v) => v > 0);

  const combinedEnergy = new Array(totalSeconds);
  for (let i = 0; i < totalSeconds; i += 1) {
    let val = 0;
    if (hasAudioSignal && hasSceneSignal) {
      val = 0.65 * audioRms[i] + 0.35 * sceneScore[i];
    } else if (hasAudioSignal) {
      val = audioRms[i];
    } else if (hasSceneSignal) {
      val = sceneScore[i];
    }
    combinedEnergy[i] = round4(clamp01(val));
  }

  const peaks = detectSignalPeaks(audioRms, sceneScore, combinedEnergy);
  const silenceIntervals = detectSilenceIntervals(rawAudio, {
    rmsThreshold: silenceThreshold,
    minSilenceSec,
  });
  onProgress?.({ stage: 'signals-done', percent: 100 });

  return {
    stepSec: 1,
    audioRms,
    sceneScore,
    combinedEnergy,
    peaks,
    silenceIntervals,
  };
}
