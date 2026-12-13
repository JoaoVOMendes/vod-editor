import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { config } from '../src/config.js';
import { ProjectStore } from '../src/store/project-store.js';
import { parseSubtitleFile } from '../src/engines/transcriber.js';
import {
  generateDemoVod,
  probeVideo,
  generateThumbnail,
} from '../src/engines/vod-ingestor.js';

describe('ProjectStore CRUD', () => {
  let tmpDir;
  let store;

  before(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'vod-store-test-'));
    store = new ProjectStore(tmpDir);
  });

  after(async () => {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  it('creates, reads, lists, updates, manages clips/exports, and deletes projects', async () => {
    const p1 = await store.createProject({ title: 'Live Ranked #1', status: 'created' });
    assert.ok(p1.id.startsWith('proj_'));
    assert.equal(p1.title, 'Live Ranked #1');
    assert.equal(p1.status, 'created');
    assert.deepEqual(p1.clips, []);

    const p2 = await store.createProject({ id: 'custom_proj_2', title: 'Live Ranked #2' });
    assert.equal(p2.id, 'custom_proj_2');

    const loaded = await store.getProject(p1.id);
    assert.equal(loaded.id, p1.id);
    assert.equal(loaded.title, 'Live Ranked #1');

    const missing = await store.getProject('non_existent_id');
    assert.equal(missing, null);

    const list = await store.listProjects();
    assert.equal(list.length, 2);
    assert.ok(list.some((p) => p.id === p1.id));
    assert.ok(list.some((p) => p.id === p2.id));

    const updated = await store.updateProject(p1.id, {
      status: 'ready',
      analysisPrompt: 'melhores kills',
    });
    assert.equal(updated.status, 'ready');
    assert.equal(updated.analysisPrompt, 'melhores kills');

    const clip = await store.addClip(p1.id, {
      title: 'Triple Kill',
      category: 'kill',
      start: 20,
      end: 90,
      score: 88,
      tags: ['triple', 'hs'],
    });
    assert.ok(clip.id.startsWith('clip_'));
    assert.equal(clip.duration, 70);
    assert.equal(clip.exportPreset, 'split-cam');

    const updatedClip = await store.updateClip(p1.id, clip.id, {
      start: 25,
      end: 100,
      title: 'Triple Kill Editado',
    });
    assert.equal(updatedClip.duration, 75);
    assert.equal(updatedClip.title, 'Triple Kill Editado');

    const exp = await store.addExport(p1.id, clip.id, {
      filePath: path.join(store.getProjectDir(p1.id), 'exports', 'clip.mp4'),
      fileName: 'clip.mp4',
      preset: 'split-cam',
      captionStyle: 'reels-pop',
      burnCaptions: true,
      duration: 75,
      width: 1080,
      height: 1920,
      fileSize: 123456,
    });
    assert.ok(exp.id.startsWith('exp_'));

    const withExport = await store.getProject(p1.id);
    assert.equal(withExport.clips.length, 1);
    assert.equal(withExport.clips[0].exports.length, 1);
    assert.equal(withExport.clips[0].exports[0].fileName, 'clip.mp4');

    const deletedClip = await store.deleteClip(p1.id, clip.id);
    assert.equal(deletedClip, true);
    const deletedAgain = await store.deleteClip(p1.id, clip.id);
    assert.equal(deletedAgain, false);

    const afterDeleteClip = await store.getProject(p1.id);
    assert.equal(afterDeleteClip.clips.length, 0);

    const deletedProj = await store.deleteProject(p1.id);
    assert.equal(deletedProj, true);
    assert.equal(await store.getProject(p1.id), null);
    assert.equal(await store.deleteProject(p1.id), false);
  });
});

describe('parseSubtitleFile (.srt and .vtt)', () => {
  let tmpDir;

  before(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'vod-sub-test-'));
  });

  after(async () => {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  it('parses .srt subtitles with BOM, multiline text, and HTML tags', async () => {
    const srtPath = path.join(tmpDir, 'sample.srt');
    const srtContent = [
      '\uFEFF1',
      '00:00:01,500 --> 00:00:04,250',
      '<b>Olha</b> esse capa,',
      'matei dois agora!',
      '',
      '2',
      '00:01:05,000 --> 00:01:09,100',
      'Kkkkk morri rindo muito.',
      '',
    ].join('\n');
    await fsp.writeFile(srtPath, srtContent, 'utf8');

    const segments = await parseSubtitleFile(srtPath);
    assert.equal(segments.length, 2);
    assert.deepEqual(segments[0], {
      start: 1.5,
      end: 4.25,
      text: 'Olha esse capa, matei dois agora!',
      words: [],
    });
    assert.equal(segments[1].start, 65);
    assert.equal(segments[1].end, 69.1);
    assert.equal(segments[1].text, 'Kkkkk morri rindo muito.');
  });

  it('parses .vtt subtitles ignoring WEBVTT header and cue settings', async () => {
    const vttPath = path.join(tmpDir, 'sample.vtt');
    const vttContent = [
      'WEBVTT',
      'Kind: captions',
      'Language: pt-BR',
      '',
      'NOTE comment block',
      '',
      '00:12.500 --> 00:16.000 align:start position:0%',
      '<c>Clutch</c> insano na ranked!',
      '',
      '01:02:03.200 --> 01:02:07.800',
      'GG demais chat!',
      '',
    ].join('\n');
    await fsp.writeFile(vttPath, vttContent, 'utf8');

    const segments = await parseSubtitleFile(vttPath);
    assert.equal(segments.length, 2);
    assert.equal(segments[0].start, 12.5);
    assert.equal(segments[0].end, 16);
    assert.equal(segments[0].text, 'Clutch insano na ranked!');
    assert.equal(segments[1].start, 3723.2);
    assert.equal(segments[1].end, 3727.8);
    assert.equal(segments[1].text, 'GG demais chat!');
  });
});

describe('generateDemoVod + probeVideo + generateThumbnail', () => {
  let tmpDir;

  before(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'vod-demo-test-'));
  });

  after(async () => {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  it('generates valid synthetic MP4, probes metadata, and writes JPEG thumbnail', async () => {
    const projDir = path.join(tmpDir, 'demo_proj');
    const { source, transcript } = await generateDemoVod(projDir, { durationSec: 30 });

    assert.equal(source.type, 'demo');
    assert.ok(fs.existsSync(source.filePath));
    assert.ok(fs.existsSync(source.thumbnailPath));
    assert.ok(Array.isArray(transcript) && transcript.length > 0);

    const probed = await probeVideo(source.filePath);
    assert.equal(probed.width, 1280);
    assert.equal(probed.height, 720);
    assert.equal(probed.fps, 30);
    assert.equal(probed.hasAudio, true);
    assert.equal(probed.videoCodec, 'h264');
    assert.ok(probed.duration >= 29 && probed.duration <= 31);
    assert.ok(probed.fileSize > 10240);

    // Validate JPEG SOI marker (FF D8 FF) on generated thumbnail and explicit thumbnail call.
    const thumbBuf = await fsp.readFile(source.thumbnailPath);
    assert.equal(thumbBuf[0], 0xff);
    assert.equal(thumbBuf[1], 0xd8);
    assert.equal(thumbBuf[2], 0xff);

    const customThumbPath = path.join(tmpDir, 'custom-thumb.jpg');
    await generateThumbnail(source.filePath, customThumbPath, 10);
    const customBuf = await fsp.readFile(customThumbPath);
    assert.equal(customBuf[0], 0xff);
    assert.equal(customBuf[1], 0xd8);
    assert.ok(customBuf.length > 1000);
  });
});

describe('Default VODS storage config', () => {
  it('configures VODS_DIR based on environment/drive and ensures baixados/clipes directories exist on disk', () => {
    const expectedVodsDir = process.env.VOD_DIR
      ? path.resolve(process.env.VOD_DIR)
      : (fs.existsSync('D:\\') ? 'D:\\VODS' : path.join(config.DATA_DIR, 'vods'));

    assert.equal(config.VODS_DIR, expectedVodsDir);
    assert.equal(config.VODS_DOWNLOADS_DIR, path.join(expectedVodsDir, 'baixados'));
    assert.equal(config.VODS_CLIPS_DIR, path.join(expectedVodsDir, 'clipes'));

    assert.equal(fs.statSync(config.VODS_DIR).isDirectory(), true);
    assert.equal(fs.statSync(config.VODS_DOWNLOADS_DIR).isDirectory(), true);
    assert.equal(fs.statSync(config.VODS_CLIPS_DIR).isDirectory(), true);
  });
});
