import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { config, resolveVideoEncoder, SUPPORTED_VIDEO_ENCODERS } from '../src/config.js';
import { generateDemoVod, probeVideo } from '../src/engines/vod-ingestor.js';
import {
  sliceCaptionsForClip,
  buildAssSubtitles,
  buildSrtSubtitles,
  formatSrtTime,
  SAFE_ZONE_PRESETS,
} from '../src/engines/subtitle-builder.js';
import {
  EBU_R128_LOUDNORM_FILTER,
  buildFfmpegChapterMetadata,
  buildFfmpegExportArgs,
  buildTwitchClipperManifest,
  buildVideoEncoderArgs,
  exportClip,
  exportTwitchClipperManifest,
  getEncoderCapabilities,
} from '../src/engines/clip-exporter.js';
import { createServer } from '../src/server.js';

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

  it('buildAssSubtitles applies safeZone presets (tiktok, shorts, reels) and ignores unknown values', () => {
    const captions = [{ start: 0, end: 2, text: 'Safe zone test caption' }];

    const tiktokAss = buildAssSubtitles(captions, { style: 'reels-pop', safeZone: 'tiktok' });
    assert.ok(tiktokAss.includes(`,2,${SAFE_ZONE_PRESETS.tiktok.marginLR},${SAFE_ZONE_PRESETS.tiktok.marginLR},${SAFE_ZONE_PRESETS.tiktok.marginV},1`));

    const shortsAss = buildAssSubtitles(captions, { style: 'reels-pop', safeZone: 'SHORTS' });
    assert.ok(shortsAss.includes(`,2,${SAFE_ZONE_PRESETS.shorts.marginLR},${SAFE_ZONE_PRESETS.shorts.marginLR},${SAFE_ZONE_PRESETS.shorts.marginV},1`));

    const reelsAss = buildAssSubtitles(captions, { style: 'clean-minimal', safeZone: 'reels' });
    assert.ok(reelsAss.includes(`,2,${SAFE_ZONE_PRESETS.reels.marginLR},${SAFE_ZONE_PRESETS.reels.marginLR},${SAFE_ZONE_PRESETS.reels.marginV},1`));

    const unknownAss = buildAssSubtitles(captions, { style: 'reels-pop', safeZone: 'unknown-platform' });
    assert.ok(unknownAss.includes(',2,72,72,260,1'));
  });

  it('buildSrtSubtitles formats deterministic SRT cues and timestamps', () => {
    assert.equal(formatSrtTime(0), '00:00:00,000');
    assert.equal(formatSrtTime(65.432), '00:01:05,432');

    const srt = buildSrtSubtitles([
      { start: 0, end: 1.5, text: 'First   line' },
      { start: 1.5, end: 3.25, text: 'Second line' },
      { start: 4, end: 5, text: '   ' },
    ]);
    assert.equal(
      srt,
      '1\n00:00:00,000 --> 00:00:01,500\nFirst line\n\n2\n00:00:01,500 --> 00:00:03,250\nSecond line\n'
    );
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
    assert.equal(record.exportSrt, false);
    assert.equal(record.srtPath, null);
    assert.equal(record.srtFileName, null);
    const probed = await probeVideo(record.filePath);
    assert.equal(probed.width, 1080);
    assert.equal(probed.height, 1920);
    assert.equal(probed.videoCodec, 'h264');
    assert.ok(probed.duration > 0);
    assert.ok(probed.fileSize > 10240);
  });

  it('exports optional .srt sidecar subtitle file when exportSrt: true', async () => {
    const outDir = path.join(tmpDir, 'exports_srt');
    const captions = sliceCaptionsForClip(transcript, 2, 7);
    assert.ok(captions.length >= 1);

    const record = await exportClip({
      videoPath,
      outDir,
      clip: {
        id: 'clip_srt_1',
        title: 'Sidecar SRT Teste',
        start: 2,
        end: 7,
        exportPreset: 'blur-bg',
        burnCaptions: false,
        exportSrt: true,
        captions,
      },
    });

    assert.ok(fs.existsSync(record.filePath));
    assert.equal(record.exportSrt, true);
    assert.ok(record.srtPath && fs.existsSync(record.srtPath));
    assert.equal(record.srtFileName, record.fileName.replace(/\.mp4$/i, '.srt'));
    const srtContent = await fsp.readFile(record.srtPath, 'utf8');
    assert.equal(srtContent, buildSrtSubtitles(captions));
  });

  it('normalizes audio with EBU R128 loudnorm when normalizeAudio: true', async () => {
    const outDir = path.join(tmpDir, 'exports_loudnorm');
    const record = await exportClip({
      videoPath,
      outDir,
      clip: {
        id: 'clip_loudnorm_1',
        title: 'Loudnorm Teste',
        start: 2,
        end: 6,
        exportPreset: 'blur-bg',
        burnCaptions: false,
        normalizeAudio: true,
        captions: [],
      },
    });

    assert.ok(fs.existsSync(record.filePath));
    assert.equal(record.normalizeAudio, true);
    const probed = await probeVideo(record.filePath);
    assert.equal(probed.hasAudio, true);
    assert.ok(probed.duration > 0);
  });
});

describe('Video encoder selection & FFmpeg args generation', () => {
  it('resolves supported encoders and safely falls back to libx264 on invalid values', () => {
    assert.deepEqual(SUPPORTED_VIDEO_ENCODERS, [
      'libx264', 'h264_nvenc', 'h264_amf', 'av1_nvenc', 'av1_amf', 'libsvtav1',
    ]);
    assert.equal(config.VIDEO_ENCODER, resolveVideoEncoder(process.env.VOD_VIDEO_ENCODER));

    assert.equal(resolveVideoEncoder('libx264'), 'libx264');
    assert.equal(resolveVideoEncoder(' h264_nvenc '), 'h264_nvenc');
    assert.equal(resolveVideoEncoder('H264_AMF'), 'h264_amf');
    assert.equal(resolveVideoEncoder('av1_nvenc'), 'av1_nvenc');
    assert.equal(resolveVideoEncoder(' AV1_AMF '), 'av1_amf');
    assert.equal(resolveVideoEncoder('LibSvtAv1'), 'libsvtav1');

    assert.equal(resolveVideoEncoder(undefined), 'libx264');
    assert.equal(resolveVideoEncoder(''), 'libx264');
    assert.equal(resolveVideoEncoder('h264_qsv'), 'libx264');
    assert.equal(resolveVideoEncoder('libx265; rm -rf /'), 'libx264');
  });

  it('generates encoder-specific FFmpeg video args for libx264, h264_nvenc, and h264_amf', () => {
    assert.deepEqual(buildVideoEncoderArgs('libx264'), [
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-pix_fmt', 'yuv420p',
    ]);
    assert.deepEqual(buildVideoEncoderArgs('h264_nvenc'), [
      '-c:v', 'h264_nvenc', '-preset', 'p4', '-rc', 'vbr', '-cq', '21', '-pix_fmt', 'yuv420p',
    ]);
    assert.deepEqual(buildVideoEncoderArgs('h264_amf'), [
      '-c:v', 'h264_amf', '-quality', 'balanced', '-rc', 'cqp', '-qp_i', '21', '-qp_p', '21', '-pix_fmt', 'yuv420p',
    ]);
    assert.deepEqual(buildVideoEncoderArgs('av1_nvenc'), [
      '-c:v', 'av1_nvenc', '-preset', 'p4', '-rc', 'vbr', '-cq', '28', '-pix_fmt', 'yuv420p',
    ]);
    assert.deepEqual(buildVideoEncoderArgs('av1_amf'), [
      '-c:v', 'av1_amf', '-quality', 'balanced', '-rc', 'cqp', '-qp_i', '28', '-qp_p', '28', '-pix_fmt', 'yuv420p',
    ]);
    assert.deepEqual(buildVideoEncoderArgs('libsvtav1'), [
      '-c:v', 'libsvtav1', '-preset', '6', '-crf', '30', '-pix_fmt', 'yuv420p',
    ]);
    assert.deepEqual(buildVideoEncoderArgs('invalid_codec'), buildVideoEncoderArgs('libx264'));
  });

  it('builds deterministic FFmpeg export args from VOD_VIDEO_ENCODER with safe fallback', () => {
    const prevEncoder = process.env.VOD_VIDEO_ENCODER;
    try {
      process.env.VOD_VIDEO_ENCODER = 'h264_nvenc';
      const nvencResult = buildFfmpegExportArgs({
        videoPath: 'demo.mp4',
        start: 5,
        clipDuration: 12,
        filterConfig: { isComplex: true, filter: '[0:v]null[vout]' },
        hasAudio: true,
        fileName: 'out.mp4',
      });
      assert.equal(nvencResult.videoEncoder, 'h264_nvenc');
      assert.ok(nvencResult.args.includes('-filter_complex'));
      assert.ok(nvencResult.args.includes('h264_nvenc'));
      assert.ok(!nvencResult.args.includes('-crf'));
      assert.ok(nvencResult.args.includes('-c:a'));

      process.env.VOD_VIDEO_ENCODER = 'bogus_encoder';
      const fallbackResult = buildFfmpegExportArgs({
        videoPath: 'demo.mp4',
        start: 0,
        clipDuration: 8,
        filterConfig: { isComplex: false, filter: 'scale=1280:720' },
        hasAudio: false,
        fileName: 'out_fallback.mp4',
      });
      assert.equal(fallbackResult.videoEncoder, 'libx264');
      assert.ok(fallbackResult.args.includes('-vf'));
      assert.ok(fallbackResult.args.includes('libx264'));
      assert.ok(fallbackResult.args.includes('-crf'));
      assert.ok(fallbackResult.args.includes('-an'));
    } finally {
      if (prevEncoder === undefined) {
        delete process.env.VOD_VIDEO_ENCODER;
      } else {
        process.env.VOD_VIDEO_ENCODER = prevEncoder;
      }
    }
  });

  it('summarizes GPU/CPU encoder capabilities deterministically', () => {
    const cpuOnly = getEncoderCapabilities({ availableEncoders: ['libx264'], configuredEncoder: 'h264_nvenc' });
    assert.equal(cpuOnly.configuredEncoder, 'h264_nvenc');
    assert.equal(cpuOnly.configuredAvailable, false);
    assert.equal(cpuOnly.gpuAvailable, false);
    assert.equal(cpuOnly.recommendedEncoder, 'libx264');

    const withNvenc = getEncoderCapabilities({
      availableEncoders: ' V..... libx264 \n V....D h264_nvenc \n',
      configuredEncoder: 'libx264',
    });
    assert.equal(withNvenc.gpuAvailable, true);
    assert.deepEqual(withNvenc.gpuEncoders, ['h264_nvenc']);
    assert.equal(withNvenc.recommendedEncoder, 'h264_nvenc');

    const withAmf = getEncoderCapabilities({
      availableEncoders: ['libx264', 'h264_nvenc', 'h264_amf'],
      configuredEncoder: 'h264_amf',
    });
    assert.equal(withAmf.configuredAvailable, true);
    assert.equal(withAmf.recommendedEncoder, 'h264_amf');
    assert.equal(withAmf.encoders.find((e) => e.name === 'h264_amf')?.vendor, 'amd');

    const withSvtAv1Only = getEncoderCapabilities({
      availableEncoders: ['libx264', 'libsvtav1'],
      configuredEncoder: 'libx264',
    });
    assert.equal(withSvtAv1Only.gpuAvailable, false);
    assert.deepEqual(withSvtAv1Only.gpuEncoders, []);
    assert.equal(withSvtAv1Only.recommendedEncoder, 'libx264');
    assert.equal(withSvtAv1Only.encoders.find((e) => e.name === 'libsvtav1')?.kind, 'cpu');

    const withAv1Gpu = getEncoderCapabilities({
      availableEncoders: ['libx264', 'av1_nvenc', 'av1_amf', 'libsvtav1'],
      configuredEncoder: 'av1_amf',
    });
    assert.equal(withAv1Gpu.gpuAvailable, true);
    assert.deepEqual(withAv1Gpu.gpuEncoders, ['av1_nvenc', 'av1_amf']);
    assert.equal(withAv1Gpu.recommendedEncoder, 'av1_amf');
    assert.equal(withAv1Gpu.encoders.find((e) => e.name === 'av1_nvenc')?.vendor, 'nvidia');
  });

  it('includes EBU R128 loudnorm -af filter only when normalizeAudio: true and hasAudio: true', () => {
    assert.equal(EBU_R128_LOUDNORM_FILTER, 'loudnorm=I=-14:TP=-1.5:LRA=11');

    const defaultResult = buildFfmpegExportArgs({
      videoPath: 'demo.mp4',
      start: 0,
      clipDuration: 10,
      filterConfig: { isComplex: false, filter: 'scale=1280:720' },
      hasAudio: true,
      fileName: 'out_default.mp4',
    });
    assert.ok(!defaultResult.args.includes('-af'));

    const disabledResult = buildFfmpegExportArgs({
      videoPath: 'demo.mp4',
      start: 0,
      clipDuration: 10,
      filterConfig: { isComplex: false, filter: 'scale=1280:720' },
      hasAudio: true,
      fileName: 'out_disabled.mp4',
      normalizeAudio: false,
    });
    assert.ok(!disabledResult.args.includes('-af'));

    const normalizedResult = buildFfmpegExportArgs({
      videoPath: 'demo.mp4',
      start: 0,
      clipDuration: 10,
      filterConfig: { isComplex: true, filter: '[0:v]null[vout]' },
      hasAudio: true,
      fileName: 'out_norm.mp4',
      normalizeAudio: true,
    });
    const afIdx = normalizedResult.args.indexOf('-af');
    assert.notEqual(afIdx, -1);
    assert.equal(normalizedResult.args[afIdx + 1], 'loudnorm=I=-14:TP=-1.5:LRA=11');

    const noAudioResult = buildFfmpegExportArgs({
      videoPath: 'demo.mp4',
      start: 0,
      clipDuration: 10,
      filterConfig: { isComplex: false, filter: 'scale=1280:720' },
      hasAudio: false,
      fileName: 'out_muted.mp4',
      normalizeAudio: true,
    });
    assert.ok(!noAudioResult.args.includes('-af'));
    assert.ok(noAudioResult.args.includes('-an'));
  });

  it('builds and exports deterministic twitch-clipper compatible manifests', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'vod-manifest-test-'));
    try {
      const project = {
        id: 'proj_1',
        title: 'Ranked Stream',
        source: { filePath: 'vod.mp4' },
        clips: [
          { id: 'c1', title: 'Ace Clutch!', start: 10, end: 32.5, score: 91.6, category: 'clutch', exportPreset: 'split-cam' },
          { id: 'c2', title: 'Skipped', start: 40, end: 50, selected: false },
        ],
        exports: [
          { id: 'exp_1', clipId: 'c1', fileName: 'ace_clutch.mp4', preset: 'split-cam', videoEncoder: 'h264_nvenc', duration: 22.5, width: 1080, height: 1920, fileSize: 4096 },
        ],
      };
      const { filePath, manifest } = await exportTwitchClipperManifest({
        outDir: tmpDir,
        project,
        generatedAt: '2026-12-15T00:00:00.000Z',
      });
      assert.equal(manifest.schema, 'twitch-clipper.manifest.v1');
      assert.equal(manifest.clipCount, 1);
      assert.equal(manifest.clips[0].filename, 'ace_clutch.mp4');
      assert.equal(manifest.clips[0].score, 92);
      assert.equal(manifest.clips[0].triggerType, 'clutch');
      assert.equal(manifest.clips[0].verticalExports[0].videoEncoder, 'h264_nvenc');
      const disk = JSON.parse(await fsp.readFile(filePath, 'utf8'));
      assert.deepEqual(disk, buildTwitchClipperManifest({ project, generatedAt: '2026-12-15T00:00:00.000Z' }));
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('builds deterministic ;FFMETADATA1 chapters and serves GET /api/projects/:id/chapters', async () => {
    const project = {
      id: 'proj_chap',
      title: 'Ranked; #1 = VOD',
      clips: [
        { id: 'c2', title: 'Final Clutch', start: 42.5, end: 55.25, selected: true },
        { id: 'c1', title: 'Opening = Ace; #1', start: 10.0, end: 22.5, selected: true },
        { id: 'c3', title: 'Hidden Clip', start: 60.0, end: 70.0, selected: false },
      ],
    };

    const selectedOnly = buildFfmpegChapterMetadata({ project });
    assert.equal(
      selectedOnly,
      [
        ';FFMETADATA1',
        'title=Ranked\\; \\#1 \\= VOD',
        '',
        '[CHAPTER]',
        'TIMEBASE=1/1000',
        'START=10000',
        'END=22500',
        'title=Opening \\= Ace\\; \\#1',
        '',
        '[CHAPTER]',
        'TIMEBASE=1/1000',
        'START=42500',
        'END=55250',
        'title=Final Clutch',
        '',
      ].join('\n')
    );

    const withUnselected = buildFfmpegChapterMetadata({ project, includeUnselected: true });
    assert.ok(withUnselected.includes('START=60000\nEND=70000\ntitle=Hidden Clip'));

    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'vod-chapters-test-'));
    const { server, wss, store } = createServer({ port: 0, dataDir: tmpDir });
    try {
      await store.createProject(project);
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const baseUrl = `http://127.0.0.1:${server.address().port}`;

      const missingRes = await fetch(`${baseUrl}/api/projects/nonexistent/chapters`);
      assert.equal(missingRes.status, 404);

      const res = await fetch(`${baseUrl}/api/projects/${project.id}/chapters`);
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type') || '', /text\/plain/);
      assert.equal(await res.text(), selectedOnly);

      const resAll = await fetch(`${baseUrl}/api/projects/${project.id}/chapters?includeUnselected=true`);
      assert.equal(resAll.status, 200);
      assert.equal(await resAll.text(), withUnselected);
    } finally {
      wss?.close();
      await new Promise((resolve) => server.close(resolve));
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
