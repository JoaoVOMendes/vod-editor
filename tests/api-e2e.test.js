import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createServer } from '../src/server.js';

describe('API E2E (Express + FFmpeg + Static Assets)', () => {
  let tmpDir;
  let server;
  let wss;
  let baseUrl;

  before(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'vod-e2e-test-'));
    const created = createServer({ port: 0, dataDir: tmpDir });
    server = created.server;
    wss = created.wss;

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    wss?.close();
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  it('runs complete E2E workflow: health -> demo -> analyze -> patch -> export -> download -> range -> static', async () => {
    // 1. GET /api/health
    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.capabilities?.ffmpeg?.available, true);
    assert.equal(health.capabilities?.ffprobe?.available, true);
    const expectedVodsDir = path.join(tmpDir, 'vods');
    const expectedDownloadsDir = path.join(expectedVodsDir, 'baixados');
    const expectedClipsDir = path.join(expectedVodsDir, 'clipes');
    assert.equal(health.storage?.vodsDir, expectedVodsDir);
    assert.equal(health.storage?.downloadsDir, expectedDownloadsDir);
    assert.equal(health.storage?.clipsDir, expectedClipsDir);

    // 2. POST /api/projects/demo
    const demoRes = await fetch(`${baseUrl}/api/projects/demo`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'VOD E2E Demo', durationSec: 150 }),
    });
    assert.equal(demoRes.status, 201);
    const createdProj = await demoRes.json();
    assert.ok(createdProj.id);
    assert.equal(createdProj.status, 'ready');
    assert.equal(createdProj.source?.type, 'demo');
    assert.ok(
      path.resolve(createdProj.source.filePath).startsWith(path.resolve(expectedDownloadsDir) + path.sep),
      `Expected demo VOD inside ${expectedDownloadsDir}, got ${createdProj.source.filePath}`
    );

    const projectId = createdProj.id;

    // 3. POST /api/projects/:id/analyze -> poll until status === 'ready'
    const analyzeRes = await fetch(`${baseUrl}/api/projects/${projectId}/analyze`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userPrompt: 'momentos que morri rindo',
        categories: ['kill', 'death', 'funny', 'clutch'],
        minDuration: 60,
        maxDuration: 120,
        maxClips: 5,
        provider: 'heuristic',
        runTranscription: false,
      }),
    });
    assert.ok(analyzeRes.status === 202 || analyzeRes.status === 200);

    let analyzedProj = null;
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
      const pollRes = await fetch(`${baseUrl}/api/projects/${projectId}`);
      assert.equal(pollRes.status, 200);
      const data = await pollRes.json();
      if (data.status === 'ready') {
        analyzedProj = data;
        break;
      }
      if (data.status === 'error') {
        assert.fail(`Analysis failed: ${data.error}`);
      }
      await new Promise((r) => setTimeout(r, 250));
    }

    assert.ok(analyzedProj, 'Expected project analysis to reach ready status');
    assert.ok(Array.isArray(analyzedProj.clips) && analyzedProj.clips.length >= 1);

    const targetClip = analyzedProj.clips[0];
    assert.ok(targetClip.id);

    // 4. PATCH /api/projects/:id/clips/:clipId (trim to 5s for fast render + edit caption + split-cam)
    const patchRes = await fetch(`${baseUrl}/api/projects/${projectId}/clips/${targetClip.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Clipe E2E Editado',
        start: 82,
        end: 87,
        exportPreset: 'split-cam',
        camRegion: 'top-right',
        captionStyle: 'reels-pop',
        burnCaptions: true,
        captions: [
          { start: 0.2, end: 2.5, text: 'Kkkkk morri de novo!', words: [] },
          { start: 2.6, end: 4.8, text: 'Que jogo bugado mano!', words: [] },
        ],
      }),
    });
    assert.equal(patchRes.status, 200);
    const patchedClip = await patchRes.json();
    assert.equal(patchedClip.title, 'Clipe E2E Editado');
    assert.equal(patchedClip.duration, 5);
    assert.equal(patchedClip.exportPreset, 'split-cam');
    assert.equal(patchedClip.captions.length, 2);

    // 5. POST /api/projects/:id/clips/:clipId/export
    const exportRes = await fetch(`${baseUrl}/api/projects/${projectId}/clips/${targetClip.id}/export`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(exportRes.status, 200);
    const exported = await exportRes.json();
    const exportId = exported.id || exported.export?.id;
    assert.ok(exportId, 'Expected export id in response');
    assert.equal(exported.width, 1080);
    assert.equal(exported.height, 1920);
    assert.ok(exported.fileSize > 10240);
    assert.ok(
      path.resolve(exported.filePath).startsWith(path.resolve(expectedClipsDir) + path.sep),
      `Expected exported clip inside ${expectedClipsDir}, got ${exported.filePath}`
    );

    // 6. GET /api/projects/:id/exports/:exportId/download
    const dlRes = await fetch(`${baseUrl}/api/projects/${projectId}/exports/${exportId}/download`);
    assert.equal(dlRes.status, 200);
    const mp4Buf = Buffer.from(await dlRes.arrayBuffer());
    assert.ok(mp4Buf.length > 10240);
    // Standard ISO BMFF / MP4 'ftyp' box header at byte offset 4..8
    assert.equal(mp4Buf.subarray(4, 8).toString('ascii'), 'ftyp');

    // 7. GET /api/projects/:id/video with Range: bytes=0-1023 -> HTTP 206
    const rangeRes = await fetch(`${baseUrl}/api/projects/${projectId}/video`, {
      headers: { Range: 'bytes=0-1023' },
    });
    assert.equal(rangeRes.status, 206);
    const contentRange = rangeRes.headers.get('content-range');
    assert.ok(contentRange && contentRange.startsWith('bytes 0-1023/'));
    const chunk = Buffer.from(await rangeRes.arrayBuffer());
    assert.equal(chunk.length, 1024);

    // 8. Static assets: GET /, /app.js, /styles.css
    const indexRes = await fetch(`${baseUrl}/`);
    assert.equal(indexRes.status, 200);
    const indexHtml = await indexRes.text();
    assert.ok(indexHtml.includes('<html') && indexHtml.includes('app.js'));

    const appJsRes = await fetch(`${baseUrl}/app.js`);
    assert.equal(appJsRes.status, 200);
    const appJs = await appJsRes.text();
    assert.ok(appJs.length > 100);

    const cssRes = await fetch(`${baseUrl}/styles.css`);
    assert.equal(cssRes.status, 200);
    const cssText = await cssRes.text();
    assert.ok(cssText.length > 100);
  });

  it('POST /api/projects/:id/markers imports OBS and Twitch JSON markers as candidate clips', async () => {
    const missingRes = await fetch(`${baseUrl}/api/projects/non_existent_id/markers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ markers: [{ time: 10, label: 'Test' }] }),
    });
    assert.equal(missingRes.status, 404);

    const demoRes = await fetch(`${baseUrl}/api/projects/demo`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'VOD Markers E2E', durationSec: 150 }),
    });
    assert.equal(demoRes.status, 201);
    const proj = await demoRes.json();

    const invalidRes = await fetch(`${baseUrl}/api/projects/${proj.id}/markers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ markers: [{ label: 'Missing timestamp' }] }),
    });
    assert.equal(invalidRes.status, 400);

    const obsRes = await fetch(`${baseUrl}/api/projects/${proj.id}/markers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        minDuration: 30,
        maxDuration: 60,
        markers: [
          { timestamp: '00:00:35', label: 'Triple Kill OBS' },
          { time: 95, title: 'Clutch 1v3', category: 'clutch' },
        ],
      }),
    });
    assert.equal(obsRes.status, 201);
    const obsBody = await obsRes.json();
    assert.equal(obsBody.importedCount, 2);
    assert.equal(obsBody.clips[0].title, 'Triple Kill OBS');
    assert.equal(obsBody.clips[1].title, 'Clutch 1v3');
    assert.equal(obsBody.clips[1].category, 'clutch');
    assert.ok(obsBody.clips[0].duration >= 30 && obsBody.clips[0].duration <= 60);
    assert.ok(obsBody.clips[0].tags.includes('marker'));

    const twitchRes = await fetch(`${baseUrl}/api/projects/${proj.id}/markers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        data: [
          {
            user_id: '12345',
            videos: [
              {
                video_id: 'v99',
                markers: [{ position_seconds: 130, description: 'Twitch Boss Win' }],
              },
            ],
          },
        ],
      }),
    });
    assert.equal(twitchRes.status, 201);
    const twitchBody = await twitchRes.json();
    assert.equal(twitchBody.importedCount, 1);
    assert.equal(twitchBody.clips[0].title, 'Twitch Boss Win');
    assert.ok(twitchBody.clips[0].tags.includes('twitch'));

    const getRes = await fetch(`${baseUrl}/api/projects/${proj.id}`);
    assert.equal(getRes.status, 200);
    const persisted = await getRes.json();
    assert.equal(persisted.clips.length, 3);
  });

  it('GET /api/encoders and POST /export validate encoder with safe libx264 fallback', async () => {
    const encRes = await fetch(`${baseUrl}/api/encoders`);
    assert.equal(encRes.status, 200);
    const caps = await encRes.json();
    assert.equal(caps.configuredEncoder, 'libx264');
    assert.ok(caps.availableEncoders?.includes('libx264'));
    assert.ok(caps.supportedEncoders?.includes('h264_nvenc'));
    assert.ok(Array.isArray(caps.encoders) && caps.encoders.length >= 3);

    const demoRes = await fetch(`${baseUrl}/api/projects/demo`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Encoder Fallback E2E', durationSec: 20 }),
    });
    assert.equal(demoRes.status, 201);
    const proj = await demoRes.json();

    const clipRes = await fetch(`${baseUrl}/api/projects/${proj.id}/clips`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Fallback Clip', start: 2, end: 5, exportPreset: 'blur-bg', burnCaptions: false }),
    });
    assert.equal(clipRes.status, 201);
    const clip = await clipRes.json();

    const invalidRes = await fetch(`${baseUrl}/api/projects/${proj.id}/clips/${clip.id}/export`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ videoEncoder: 'invalid_encoder; rm -rf /' }),
    });
    assert.equal(invalidRes.status, 200);
    assert.equal((await invalidRes.json()).videoEncoder, 'libx264');

    const aliasRes = await fetch(`${baseUrl}/api/projects/${proj.id}/clips/${clip.id}/export`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ encoder: 'h264_nvenc' }),
    });
    assert.equal(aliasRes.status, 200);
    assert.ok(['libx264', 'h264_nvenc'].includes((await aliasRes.json()).videoEncoder));
  });
});
