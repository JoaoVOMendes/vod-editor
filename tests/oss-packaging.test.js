import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function readRoot(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

describe('OSS Packaging & Container Configuration', () => {
  it('provides MIT LICENSE and OSS-ready package.json metadata', () => {
    const license = readRoot('LICENSE');
    assert.match(license, /MIT License/);
    assert.match(license, /Permission is hereby granted, free of charge/);

    const pkg = JSON.parse(readRoot('package.json'));
    assert.equal(pkg.name, 'vod-editor');
    assert.equal(pkg.license, 'MIT');
    assert.equal(pkg.private, undefined);
    assert.ok(pkg.engines?.node?.includes('20'));
    assert.equal(pkg.scripts?.test, 'node --test tests/*.test.js');
  });

  it('keeps .env.example aligned with config.js environment variables', () => {
    const envExample = readRoot('.env.example');
    const expectedVars = [
      'PORT',
      'VOD_DATA_DIR',
      'VOD_DIR',
      'VOD_PYTHON',
      'OLLAMA_URL',
      'GEMINI_API_KEY',
      'WHISPER_MODEL',
      'WHISPER_LANGUAGE',
    ];
    for (const key of expectedVars) {
      assert.match(envExample, new RegExp(`^${key}=`, 'm'), `Missing ${key} in .env.example`);
    }
  });

  it('defines Dockerfile, docker-compose profiles, and GitHub Actions CI', () => {
    const dockerfile = readRoot('Dockerfile');
    assert.match(dockerfile, /EXPOSE 3470/);
    assert.match(dockerfile, /VOD_PYTHON=\/opt\/venv\/bin\/python/);
    assert.match(dockerfile, /\/api\/health/);
    assert.match(dockerfile, /faster-whisper/);

    const compose = readRoot('docker-compose.yml');
    assert.match(compose, /profiles:\s*\["cpu"\]/);
    assert.match(compose, /profiles:\s*\["gpu"\]/);
    assert.match(compose, /profiles:\s*\["local-ai"\]/);
    assert.match(compose, /\$\{PORT:-3470\}:3470/);

    const ci = readRoot('.github/workflows/ci.yml');
    assert.match(ci, /ubuntu-latest/);
    assert.match(ci, /windows-latest/);
    assert.match(ci, /npm test/);
  });

  it('links English and PT-BR READMEs with OSS governance docs', () => {
    const readmeEn = readRoot('README.md');
    const readmePt = readRoot('README.pt-BR.md');
    assert.match(readmeEn, /README\.pt-BR\.md/);
    assert.match(readmeEn, /CONTRIBUTING\.md/);
    assert.match(readmeEn, /SECURITY\.md/);
    assert.match(readmePt, /README\.md/);
    assert.match(readmePt, /LICENSE/);
  });
});
