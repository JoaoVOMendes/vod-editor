import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { generateDemoVod } from '../src/engines/vod-ingestor.js';
import { analyzeVideoSignals } from '../src/engines/signal-analyzer.js';
import { buildCandidateWindows } from '../src/engines/window-builder.js';
import { detectHighlights } from '../src/engines/highlight-engine.js';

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
});
