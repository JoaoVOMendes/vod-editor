import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  DEFAULT_OLLAMA_TIMEOUT_MS,
  resolveOllamaTimeoutMs,
  resolveTrimSilence,
} from '../src/config.js';
import { generateDemoVod } from '../src/engines/vod-ingestor.js';
import { analyzeVideoSignals, detectSilenceIntervals } from '../src/engines/signal-analyzer.js';
import { buildCandidateWindows, trimWindowSilence } from '../src/engines/window-builder.js';
import { detectHighlights } from '../src/engines/highlight-engine.js';
import { analyzeWithOllama, parseLlmJsonResponse } from '../src/engines/llm-providers.js';

describe('Signal analysis, candidate windows & highlight detection', () => {
  let tmpDir;
  let demoSource;
  let demoTranscript;
  let demoSignals;

  before(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'vod-highlight-test-'));
    const demo = await generateDemoVod(path.join(tmpDir, 'demo'), { durationSec: 150 });
    demoSource = demo.source;
    demoTranscript = demo.transcript;
    demoSignals = await analyzeVideoSignals(demoSource.filePath, demoSource.duration);
  });

  after(async () => {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  it('analyzeVideoSignals detects audio and scene peaks on real demo MP4', () => {
    assert.equal(demoSignals.stepSec, 1);
    assert.ok(demoSignals.audioRms.length >= 149);
    assert.ok(demoSignals.sceneScore.length >= 149);
    assert.ok(demoSignals.combinedEnergy.length >= 149);
    assert.ok(demoSignals.peaks.length >= 2);

    // Demo VOD generates audio + visual bursts around 35s, 85s, and 125s.
    const nearPeak35 = demoSignals.peaks.some((p) => p.time >= 30 && p.time <= 42);
    const nearPeak85 = demoSignals.peaks.some((p) => p.time >= 80 && p.time <= 92);
    const nearPeak125 = demoSignals.peaks.some((p) => p.time >= 120 && p.time <= 132);
    assert.ok(nearPeak35 || nearPeak85 || nearPeak125, 'Expected peaks near demo burst timestamps');
  });

  it('buildCandidateWindows enforces [minDuration, maxDuration], speech boundary snapping, and IoU dedup', () => {
    const minDuration = 60;
    const maxDuration = 120;
    const windows = buildCandidateWindows({
      duration: demoSource.duration,
      signals: demoSignals,
      transcript: demoTranscript,
      minDuration,
      maxDuration,
      maxClips: 10,
    });

    assert.ok(windows.length >= 1);
    for (const w of windows) {
      assert.ok(w.start >= 0);
      assert.ok(w.end <= demoSource.duration);
      assert.ok(
        w.duration >= minDuration && w.duration <= maxDuration,
        `Expected duration in [${minDuration}, ${maxDuration}], got ${w.duration}`
      );
    }

    // Check pairwise IoU <= 0.40
    for (let i = 0; i < windows.length; i += 1) {
      for (let j = i + 1; j < windows.length; j += 1) {
        const a = windows[i];
        const b = windows[j];
        const inter = Math.max(0, Math.min(a.end, b.end) - Math.max(a.start, b.start));
        const union = (a.end - a.start) + (b.end - b.start) - inter;
        const iou = union > 0 ? inter / union : 0;
        assert.ok(iou <= 0.4001, `Expected IoU <= 0.4, got ${iou}`);
      }
    }

    // Verify speech boundary snapping using controlled transcript edges near target start/end.
    const syntheticTranscript = [
      { start: 21, end: 25, text: 'introducao da partida' },
      { start: 58, end: 64, text: 'momento neutro aqui' },
      { start: 94, end: 99, text: 'fechando o segmento' },
    ];
    const syntheticCombined = new Array(160).fill(0.05);
    syntheticCombined[60] = 0.95;
    const snapped = buildCandidateWindows({
      duration: 160,
      signals: {
        stepSec: 1,
        audioRms: syntheticCombined,
        sceneScore: new Array(160).fill(0),
        combinedEnergy: syntheticCombined,
        peaks: [{ time: 60, audio: 0.95, scene: 0, score: 0.95 }],
      },
      transcript: syntheticTranscript,
      minDuration: 60,
      maxDuration: 120,
      maxClips: 5,
    });

    assert.equal(snapped.length, 1);
    const hasStartSnap = syntheticTranscript.some((s) => Math.abs(snapped[0].start - s.start) < 0.01);
    const hasEndSnap = syntheticTranscript.some((s) => Math.abs(snapped[0].end - s.end) < 0.01);
    assert.ok(hasStartSnap || hasEndSnap, 'Expected start or end to snap to a transcript boundary');
  });

  it('detectHighlights ranks userPrompt matches with category "suggestion" at the top', async () => {
    const result = await detectHighlights({
      videoPath: demoSource.filePath,
      duration: demoSource.duration,
      signals: demoSignals,
      transcript: demoTranscript,
      userPrompt: 'momentos que morri rindo',
      categories: ['kill', 'death', 'funny', 'clutch'],
      minDuration: 60,
      maxDuration: 120,
      maxClips: 6,
      provider: 'heuristic',
    });

    assert.equal(result.providerUsed, 'heuristic');
    assert.ok(result.clips.length >= 1);

    const topClip = result.clips[0];
    assert.equal(topClip.category, 'suggestion');
    assert.ok(topClip.id.startsWith('clip_'));
    assert.equal(topClip.selected, true);
    assert.ok(
      topClip.start <= 87 && topClip.end >= 82,
      `Expected top suggestion clip [${topClip.start}, ${topClip.end}] to cover the "morri" / "rindo" segment (~82-94s)`
    );
  });

  it('detectSilenceIntervals and resolveTrimSilence detect pauses and --trim-silence option', () => {
    assert.equal(resolveTrimSilence(['node', 'cli.js', '--trim-silence'], {}), true);
    assert.equal(resolveTrimSilence(['node', 'cli.js'], { VOD_TRIM_SILENCE: 'true' }), true);
    assert.equal(resolveTrimSilence(['node', 'cli.js'], {}), false);

    assert.ok(Array.isArray(demoSignals.silenceIntervals));

    const rms = [
      0.002, 0.003, 0.001, 0.004, // 0..4 (4s silence)
      0.2, 0.3, 0.01, 0.25,       // 4..8 (1s dip at 6 ignored)
      0.005, 0.005, 0.005,        // 8..11 (3s silence)
      0.4,
    ];
    const intervals = detectSilenceIntervals(rms, { rmsThreshold: 0.015, minSilenceSec: 2 });
    assert.deepEqual(intervals, [
      { start: 0, end: 4, duration: 4 },
      { start: 8, end: 11, duration: 3 },
    ]);
  });

  it('buildCandidateWindows with trimSilence trims edge silence and marks internal pauses', () => {
    const audioRms = new Array(120).fill(0.4);
    // Leading silence [0..32], internal pause [62..70], trailing silence [80..120]
    for (let i = 0; i < 32; i += 1) audioRms[i] = 0.005;
    for (let i = 62; i < 70; i += 1) audioRms[i] = 0.005;
    for (let i = 80; i < 120; i += 1) audioRms[i] = 0.005;
    audioRms[56] = 0.95;

    const signals = {
      stepSec: 1,
      audioRms,
      sceneScore: new Array(120).fill(0),
      combinedEnergy: audioRms,
      peaks: [{ time: 56, audio: 0.95, scene: 0, score: 0.95 }],
    };

    const untrimmed = buildCandidateWindows({
      duration: 120,
      signals,
      minDuration: 60,
      maxDuration: 120,
      maxClips: 5,
      trimSilence: false,
    });
    assert.equal(untrimmed.length, 1);
    assert.equal(untrimmed[0].trimSilence, undefined);

    const trimmed = buildCandidateWindows({
      duration: 120,
      signals,
      minDuration: 60,
      maxDuration: 120,
      maxClips: 5,
      trimSilence: true,
    });
    assert.equal(trimmed.length, 1);
    assert.equal(trimmed[0].trimSilence, true);
    assert.ok(trimmed[0].start >= 30 && trimmed[0].start <= 32, `Expected trimmed start near 31, got ${trimmed[0].start}`);
    assert.ok(trimmed[0].end >= 80 && trimmed[0].end <= 82, `Expected trimmed end near 81, got ${trimmed[0].end}`);
    assert.ok(trimmed[0].duration < untrimmed[0].duration);
    assert.ok(trimmed[0].trimmedSilenceSec > 20);
    assert.equal(trimmed[0].activeSegments.length, 2);
    assert.ok(trimmed[0].activeSegments[0].end <= 64);
    assert.ok(trimmed[0].activeSegments[1].start >= 68);

    // Direct helper check with empty silence intervals returns intact bounds
    const intact = trimWindowSilence({ start: 10, end: 40, peakTime: 25, silenceIntervals: [] });
    assert.equal(intact.trimmedSilenceSec, 0);
    assert.deepEqual(intact.activeSegments, [{ start: 10, end: 40 }]);
  });

  it('resolveOllamaTimeoutMs and parseLlmJsonResponse handle defaults and noisy markdown', () => {
    assert.equal(resolveOllamaTimeoutMs(undefined), DEFAULT_OLLAMA_TIMEOUT_MS);
    assert.equal(resolveOllamaTimeoutMs('bad'), DEFAULT_OLLAMA_TIMEOUT_MS);
    assert.equal(resolveOllamaTimeoutMs('0'), DEFAULT_OLLAMA_TIMEOUT_MS);
    assert.equal(resolveOllamaTimeoutMs('-10'), DEFAULT_OLLAMA_TIMEOUT_MS);
    assert.equal(resolveOllamaTimeoutMs('12500'), 12500);

    const noisy = 'Analise [Janela 0]:\n```json\n{"clips":[{"windowIndex":0,"title":"Clutch \\"final\\"","category":"clutch","score":91,"tags":["clutch"]}]}\n```\nObs [fim].';
    const parsed = parseLlmJsonResponse(noisy);
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].title, 'Clutch "final"');
    assert.equal(parsed[0].category, 'clutch');
    assert.throws(() => parseLlmJsonResponse('{"clips":[{"windowIndex":0'), /Could not parse JSON/);
    assert.throws(() => parseLlmJsonResponse('{"clips":[null]}'), /valid clip objects/);
  });

  it('detectHighlights with Ollama uses noisy JSON and falls back deterministically on malformed JSON or timeout', async () => {
    const origFetch = globalThis.fetch;
    const origEnv = process.env.VOD_OLLAMA_TIMEOUT_MS;
    try {
      globalThis.fetch = async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          message: { content: 'Notas [Janela 0]\n```json\n{"clips":[{"windowIndex":0,"title":"Jogada Ollama","category":"hype","score":88}]}\n```\nFim.' },
        }),
      });
      const okRes = await detectHighlights({
        videoPath: demoSource.filePath,
        duration: demoSource.duration,
        signals: demoSignals,
        transcript: demoTranscript,
        provider: 'ollama',
        settings: { ollamaModel: 'llama3.1:8b' },
      });
      assert.equal(okRes.providerUsed, 'ollama');
      assert.equal(okRes.fallbackReason, null);
      assert.ok(okRes.clips.some((c) => c.title === 'Jogada Ollama'));

      globalThis.fetch = async () => ({
        ok: true,
        status: 200,
        json: async () => ({ message: { content: 'Texto livre {"clips":[{"windowIndex":0,' } }),
      });
      const badRes = await detectHighlights({
        videoPath: demoSource.filePath,
        duration: demoSource.duration,
        signals: demoSignals,
        transcript: demoTranscript,
        userPrompt: 'momentos que morri rindo',
        provider: 'ollama',
        settings: { ollamaModel: 'llama3.1:8b' },
      });
      assert.equal(badRes.providerUsed, 'heuristic');
      assert.match(badRes.fallbackReason, /Ollama fallback:/);
      assert.equal(badRes.clips[0].category, 'suggestion');

      process.env.VOD_OLLAMA_TIMEOUT_MS = '25';
      let aborted = false;
      globalThis.fetch = (_url, opts) => new Promise((_res, rej) => {
        opts.signal.addEventListener('abort', () => {
          aborted = true;
          rej(opts.signal.reason || new Error('aborted'));
        });
      });
      await assert.rejects(
        () => analyzeWithOllama({ model: 'llama3.1:8b', windows: [{ windowIndex: 0, start: 0, end: 60, duration: 60 }] }),
        /timed out after 25ms/
      );
      assert.equal(aborted, true);

      const timeoutRes = await detectHighlights({
        videoPath: demoSource.filePath,
        duration: demoSource.duration,
        signals: demoSignals,
        transcript: demoTranscript,
        provider: 'ollama',
        settings: { ollamaModel: 'llama3.1:8b' },
      });
      assert.equal(timeoutRes.providerUsed, 'heuristic');
      assert.match(timeoutRes.fallbackReason, /Ollama fallback:.*25ms/);
      assert.ok(timeoutRes.clips.length >= 1);
    } finally {
      globalThis.fetch = origFetch;
      if (origEnv === undefined) delete process.env.VOD_OLLAMA_TIMEOUT_MS;
      else process.env.VOD_OLLAMA_TIMEOUT_MS = origEnv;
    }
  });
});
