import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { config } from '../config.js';

function assertValidId(id, label = 'id') {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(id)) {
    throw new Error(`Invalid ${label}: ${String(id)}`);
  }
}

async function writeJsonAtomic(filePath, data) {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(2).toString('hex')}.tmp`;
  const payload = JSON.stringify(data, null, 2);
  await fsp.writeFile(tmpPath, payload, 'utf8');

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await fsp.rename(tmpPath, filePath);
      return;
    } catch (err) {
      if ((err.code === 'EPERM' || err.code === 'EBUSY') && attempt < 2) {
        await new Promise((r) => setTimeout(r, 30 * (attempt + 1)));
        continue;
      }
      await fsp.unlink(tmpPath).catch(() => {});
      throw err;
    }
  }
}

export class ProjectStore {
  constructor(dataDir = config.DATA_DIR) {
    this.dataDir = path.resolve(dataDir);
    this.projectsDir = path.join(this.dataDir, 'projects');
    fs.mkdirSync(this.projectsDir, { recursive: true });
    this._locks = new Map();
  }

  getProjectDir(id) {
    assertValidId(id, 'projectId');
    return path.join(this.projectsDir, id);
  }

  _getProjectFilePath(id) {
    return path.join(this.getProjectDir(id), 'project.json');
  }

  async _withLock(id, fn) {
    const prev = this._locks.get(id) || Promise.resolve();
    const run = prev.then(fn, fn);
    const settled = run.catch(() => {});
    this._locks.set(id, settled);
    try {
      return await run;
    } finally {
      if (this._locks.get(id) === settled) {
        this._locks.delete(id);
      }
    }
  }

  async listProjects() {
    await fsp.mkdir(this.projectsDir, { recursive: true });
    const entries = await fsp.readdir(this.projectsDir, { withFileTypes: true });
    const projects = [];

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const jsonPath = path.join(this.projectsDir, entry.name, 'project.json');
      try {
        const raw = await fsp.readFile(jsonPath, 'utf8');
        projects.push(JSON.parse(raw));
      } catch {
        // Skip incomplete or corrupted project folders.
      }
    }

    projects.sort((a, b) => {
      const ta = new Date(a.updatedAt || a.createdAt || 0).getTime();
      const tb = new Date(b.updatedAt || b.createdAt || 0).getTime();
      return tb - ta;
    });

    return projects;
  }

  async getProject(id) {
    assertValidId(id, 'projectId');
    try {
      const raw = await fsp.readFile(this._getProjectFilePath(id), 'utf8');
      return JSON.parse(raw);
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw err;
    }
  }

  async createProject(initialData = {}) {
    const id = initialData.id
      ? String(initialData.id)
      : `proj_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    assertValidId(id, 'projectId');

    return this._withLock(id, async () => {
      const dir = this.getProjectDir(id);
      await fsp.mkdir(dir, { recursive: true });

      const now = new Date().toISOString();
      const project = {
        id,
        title: initialData.title || 'Novo Projeto VOD',
        createdAt: initialData.createdAt || now,
        updatedAt: now,
        status: initialData.status || 'created',
        error: initialData.error ?? null,
        source: initialData.source ?? null,
        transcript: Array.isArray(initialData.transcript) ? initialData.transcript : [],
        signals: initialData.signals ?? null,
        analysisPrompt: initialData.analysisPrompt ?? '',
        analysisProvider: initialData.analysisProvider ?? 'heuristic',
        clips: Array.isArray(initialData.clips) ? initialData.clips : [],
      };

      await writeJsonAtomic(this._getProjectFilePath(id), project);
      return project;
    });
  }

  async updateProject(id, patch = {}) {
    assertValidId(id, 'projectId');
    return this._withLock(id, async () => {
      const current = await this.getProject(id);
      if (!current) {
        throw new Error(`Project not found: ${id}`);
      }

      const updated = {
        ...current,
        ...patch,
        id: current.id,
        createdAt: current.createdAt,
        updatedAt: new Date().toISOString(),
      };

      await writeJsonAtomic(this._getProjectFilePath(id), updated);
      return updated;
    });
  }

  async deleteProject(id) {
    assertValidId(id, 'projectId');
    return this._withLock(id, async () => {
      const dir = this.getProjectDir(id);
      const existed = fs.existsSync(dir);
      await fsp.rm(dir, { recursive: true, force: true });
      return existed;
    });
  }

  async addClip(projectId, clip = {}) {
    assertValidId(projectId, 'projectId');
    return this._withLock(projectId, async () => {
      const project = await this.getProject(projectId);
      if (!project) {
        throw new Error(`Project not found: ${projectId}`);
      }

      const start = Number(clip.start ?? 0);
      const end = Number(clip.end ?? start);
      const duration = clip.duration != null
        ? Number(clip.duration)
        : Math.max(0, Number((end - start).toFixed(3)));

      const newClip = {
        id: clip.id || `clip_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
        title: clip.title || 'Novo Clipe',
        category: clip.category || 'hype',
        start,
        end,
        duration,
        score: Number(clip.score ?? 0.5),
        reason: clip.reason || '',
        tags: Array.isArray(clip.tags) ? clip.tags : [],
        selected: clip.selected ?? true,
        captions: Array.isArray(clip.captions) ? clip.captions : [],
        exportPreset: clip.exportPreset || 'split-cam',
        camRegion: clip.camRegion || 'top-right',
        customCamBox: clip.customCamBox ?? null,
        captionStyle: clip.captionStyle || 'reels-pop',
        burnCaptions: clip.burnCaptions ?? true,
        exports: Array.isArray(clip.exports) ? clip.exports : [],
      };

      project.clips = [...(project.clips || []), newClip];
      project.updatedAt = new Date().toISOString();
      await writeJsonAtomic(this._getProjectFilePath(projectId), project);
      return newClip;
    });
  }

  async updateClip(projectId, clipId, patch = {}) {
    assertValidId(projectId, 'projectId');
    return this._withLock(projectId, async () => {
      const project = await this.getProject(projectId);
      if (!project) {
        throw new Error(`Project not found: ${projectId}`);
      }

      const idx = (project.clips || []).findIndex((c) => c.id === clipId);
      if (idx === -1) {
        throw new Error(`Clip not found: ${clipId}`);
      }

      const existing = project.clips[idx];
      const merged = {
        ...existing,
        ...patch,
        id: existing.id,
      };

      if ((patch.start !== undefined || patch.end !== undefined) && patch.duration === undefined) {
        merged.duration = Math.max(0, Number((Number(merged.end) - Number(merged.start)).toFixed(3)));
      }

      project.clips[idx] = merged;
      project.updatedAt = new Date().toISOString();
      await writeJsonAtomic(this._getProjectFilePath(projectId), project);
      return merged;
    });
  }

  async deleteClip(projectId, clipId) {
    assertValidId(projectId, 'projectId');
    return this._withLock(projectId, async () => {
      const project = await this.getProject(projectId);
      if (!project) {
        throw new Error(`Project not found: ${projectId}`);
      }

      const before = (project.clips || []).length;
      project.clips = (project.clips || []).filter((c) => c.id !== clipId);
      if (project.clips.length === before) {
        return false;
      }

      project.updatedAt = new Date().toISOString();
      await writeJsonAtomic(this._getProjectFilePath(projectId), project);
      return true;
    });
  }

  async addExport(projectId, clipId, exportRecord = {}) {
    assertValidId(projectId, 'projectId');
    return this._withLock(projectId, async () => {
      const project = await this.getProject(projectId);
      if (!project) {
        throw new Error(`Project not found: ${projectId}`);
      }

      const idx = (project.clips || []).findIndex((c) => c.id === clipId);
      if (idx === -1) {
        throw new Error(`Clip not found: ${clipId}`);
      }

      const record = {
        id: exportRecord.id || `exp_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
        createdAt: exportRecord.createdAt || new Date().toISOString(),
        ...exportRecord,
      };

      const clip = project.clips[idx];
      clip.exports = [...(clip.exports || []), record];
      project.updatedAt = new Date().toISOString();
      await writeJsonAtomic(this._getProjectFilePath(projectId), project);
      return record;
    });
  }
}
