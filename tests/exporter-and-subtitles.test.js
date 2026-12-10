import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { generateDemoVod, probeVideo } from '../src/engines/vod-ingestor.js';
import {
  sliceCaptionsForClip,
  buildAssSubtitles,
} from '../src/engines/subtitle-builder.js';
import { exportClip } from '../src/engines/clip-exporter.js';

describe('Subtitle slicing & ASS generation', () => {
  const sampleTranscript = [
    {
      start: 8,
      end: 14,
      text: 'Antes do clipe começar.',
      words: [],
    },
    {
      start: 15,
      end: 23,
      text: 'Olha esse capa insano {teste} matei tres na sequência agora!',
      words: [
        { start: 15.0, end: 15.6, word: 'Olha' },
        { start: 15.6, end: 16.2, word: 'esse' },
        { start: 16.2, end: 17.0, word: 'capa' },
        { start: 17.0, end: 18.0, word: 'insano' },
        { start: 18.0, end: 19.0, word: '{teste}' },
        { start: 19.0, end: 19.8, word: 'matei' },
        { start: 19.8, end: 20.6, word: 'tres' },
        { start: 20.6, end: 21.4, word: 'na' },
        { start: 21.4, end: 22.2, word: 'sequência' },
        { start: 22.2, end: 23.0, word: 'agora!' },
      ],
    },
    {
      start: 24,
      end: 30,
      text: 'Kkkkk morri rindo muito dessa jogada absurda mano do céu',
      words: [],
    },
  ];

  it('sliceCaptionsForClip converts timestamps to relative [0, duration] and splits 4-6 word lines', () => {
    const captions = sliceCaptionsForClip(sampleTranscript, 15, 30);
    assert.ok(captions.length >= 3);

    for (const cap of captions) {
      assert.ok(cap.start >= 0);
      assert.ok(cap.end <= 15);
      assert.ok(cap.end > cap.start);
      const wordCount = cap.text.split(/\s+/).filter(Boolean).length;
      assert.ok(wordCount >= 1 && wordCount <= 6, `Expected <=6 words per line, got ${wordCount}: "${cap.text}"`);
    }
    assert.equal(captions[0].start, 0);
  });

  it('buildAssSubtitles generates valid ASS for reels-pop, tiktok-karaoke, and clean-minimal', () => {
    const captions = sliceCaptionsForClip(sampleTranscript, 15, 30);

    const reelsAss = buildAssSubtitles(captions, { style: 'reels-pop', width: 1080, height: 1920 });
    assert.ok(reelsAss.includes('PlayResX: 1080'));
    assert.ok(reelsAss.includes('PlayResY: 1920'));
    assert.ok(reelsAss.includes('Style: ReelsPop'));
    assert.ok(reelsAss.includes(',260,1'));
    assert.ok(reelsAss.includes('\\{TESTE\\}'));
    assert.ok(reelsAss.includes('Dialogue:'));

    const karaokeAss = buildAssSubtitles(captions, { style: 'tiktok-karaoke', width: 1080, height: 1920 });
    assert.ok(karaokeAss.includes('Style: TikTokKaraoke'));
    assert.ok(karaokeAss.includes('{\\kf'));

    const minimalAss = buildAssSubtitles(captions, { style: 'clean-minimal', width: 1080, height: 1920 });
    assert.ok(minimalAss.includes('Style: CleanMinimal'));
    assert.ok(minimalAss.includes('Dialogue:'));
  });
});

describe('FFmpeg clip-exporter (split-cam + ASS burn-in & blur-bg)', () => {
  let tmpDir;
  let videoPath;
  let transcript;

  before(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'vod-export-test-'));
    const demo = await generateDemoVod(path.join(tmpDir, 'demo'), { durationSec: 20 });
    videoPath = demo.source.filePath;
    transcript = demo.transcript;
  });

  after(async () => {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  it('renders split-cam 1080x1920 MP4 with burnCaptions: true (Windows ass= filter)', async () => {
    const outDir = path.join(tmpDir, 'exports_split');
    const captions = sliceCaptionsForClip(transcript, 2, 10);
    assert.ok(captions.length >= 1);

    const record = await exportClip({
      videoPath,
      outDir,
      clip: {
        id: 'clip_split_1',
        title: 'Split Cam Teste',
        start: 2,
        end: 7,
        exportPreset: 'split-cam',
        camRegion: 'top-right',
        captionStyle: 'reels-pop',
        burnCaptions: true,
        captions,
      },
    });

    assert.ok(fs.existsSync(record.filePath));
    assert.equal(record.preset, 'split-cam');
    assert.equal(record.burnCaptions, true);

    const probed = await probeVideo(record.filePath);
    assert.equal(probed.width, 1080);
    assert.equal(probed.height, 1920);
    assert.equal(probed.videoCodec, 'h264');
    assert.ok(probed.duration > 0);
    assert.ok(probed.fileSize > 10240);

    // Ensure temporary .ass file was cleaned up from outDir
    const leftoverAss = (await fsp.readdir(outDir)).filter((f) => f.endsWith('.ass'));
    assert.equal(leftoverAss.length, 0);
  });

  it('renders blur-bg 1080x1920 MP4 cleanly', async () => {
    const outDir = path.join(tmpDir, 'exports_blur');
    const record = await exportClip({
      videoPath,
      outDir,
      clip: {
        id: 'clip_blur_1',
        title: 'Blur Bg Teste',
        start: 8,
        end: 13,
        exportPreset: 'blur-bg',
        burnCaptions: false,
        captions: [],
      },
    });

    assert.ok(fs.existsSync(record.filePath));
    const probed = await probeVideo(record.filePath);
    assert.equal(probed.width, 1080);
    assert.equal(probed.height, 1920);
    assert.equal(probed.videoCodec, 'h264');
    assert.ok(probed.duration > 0);
    assert.ok(probed.fileSize > 10240);
  });
});
