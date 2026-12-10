const CATEGORY_COLORS = {
  kill: '#fb923c',
  death: '#ef4444',
  funny: '#eab308',
  clutch: '#10b981',
  suggestion: '#38bdf8',
  hype: '#2dd4bf'
};

export function formatTimeShort(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) {
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
  }
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

export class TimelineCanvas {
  constructor({ canvas, container, onSeek, onTrimChange, onSelectClip }) {
    this.canvas = canvas;
    this.container = container;
    this.ctx = canvas.getContext('2d');
    this.onSeek = onSeek || (() => {});
    this.onTrimChange = onTrimChange || (() => {});
    this.onSelectClip = onSelectClip || (() => {});

    this.duration = 0;
    this.signals = null;
    this.clips = [];
    this.selectedClipId = null;
    this.currentTime = 0;
    this.zoom = 1;
    this.viewStart = 0;

    this.dragMode = null; // 'seek' | 'trim-start' | 'trim-end' | 'pan'
    this.dragClipId = null;
    this.panAnchorX = 0;
    this.panAnchorViewStart = 0;
    this.rafPending = false;

    this._bindEvents();
    this._resize();
  }

  setState({ duration, signals, clips, selectedClipId, currentTime }) {
    if (duration !== undefined) this.duration = Math.max(0, Number(duration) || 0);
    if (signals !== undefined) this.signals = signals;
    if (clips !== undefined) this.clips = Array.isArray(clips) ? clips : [];
    if (selectedClipId !== undefined) this.selectedClipId = selectedClipId;
    if (currentTime !== undefined) this.currentTime = Math.max(0, Number(currentTime) || 0);

    this._clampView();
    this.requestRender();
  }

  setCurrentTime(timeSec) {
    this.currentTime = Math.max(0, Math.min(this.duration || 0, Number(timeSec) || 0));
    const span = this._visibleSpan();
    if (this.zoom > 1 && this.duration > 0) {
      if (this.currentTime < this.viewStart || this.currentTime > this.viewStart + span) {
        this.viewStart = Math.max(0, Math.min(this.duration - span, this.currentTime - span * 0.25));
      }
    }
    this.requestRender();
  }

  setZoom(zoom) {
    const nextZoom = Math.max(1, Math.min(12, Number(zoom) || 1));
    const anchorTime = this.currentTime || (this.viewStart + this._visibleSpan() / 2);
    this.zoom = nextZoom;
    const newSpan = this._visibleSpan();
    this.viewStart = anchorTime - newSpan / 2;
    this._clampView();
    this.requestRender();
  }

  _visibleSpan() {
    if (!this.duration) return 60;
    return this.duration / Math.max(1, this.zoom);
  }

  _clampView() {
    if (!this.duration || this.zoom <= 1) {
      this.viewStart = 0;
      return;
    }
    const maxStart = Math.max(0, this.duration - this._visibleSpan());
    this.viewStart = Math.max(0, Math.min(maxStart, this.viewStart));
  }

  _timeToX(timeSec, width) {
    const span = this._visibleSpan();
    if (span <= 0) return 0;
    return ((timeSec - this.viewStart) / span) * width;
  }

  _xToTime(x, width) {
    const span = this._visibleSpan();
    if (width <= 0) return 0;
    const t = this.viewStart + (x / width) * span;
    return Math.max(0, Math.min(this.duration || 0, t));
  }

  _getSelectedClip() {
    return this.clips.find((c) => c.id === this.selectedClipId) || null;
  }

  _hitTest(x, y, width, height) {
    const selected = this._getSelectedClip();
    if (selected && y >= 24) {
      const startX = this._timeToX(selected.start, width);
      const endX = this._timeToX(selected.end, width);
      if (Math.abs(x - startX) <= 8) return { type: 'trim-start', clip: selected };
      if (Math.abs(x - endX) <= 8) return { type: 'trim-end', clip: selected };
    }

    if (y >= 24 && y <= 54) {
      const time = this._xToTime(x, width);
      const hitClip = this.clips.find((c) => time >= c.start && time <= c.end);
      if (hitClip && hitClip.id !== this.selectedClipId) {
        return { type: 'clip-select', clip: hitClip };
      }
    }

    return { type: 'seek' };
  }

  _bindEvents() {
    this._ro = new ResizeObserver(() => this._resize());
    this._ro.observe(this.container);

    this.canvas.addEventListener('pointerdown', (e) => {
      if (!this.duration) return;
      const rect = this.canvas.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;

      if (e.button === 1 || (e.button === 0 && e.altKey)) {
        this.dragMode = 'pan';
        this.panAnchorX = x;
        this.panAnchorViewStart = this.viewStart;
        this.canvas.setPointerCapture(e.pointerId);
        return;
      }

      const hit = this._hitTest(x, y, rect.width, rect.height);
      if (hit.type === 'trim-start' || hit.type === 'trim-end') {
        this.dragMode = hit.type;
        this.dragClipId = hit.clip.id;
        this.canvas.setPointerCapture(e.pointerId);
        return;
      }

      if (hit.type === 'clip-select') {
        this.onSelectClip(hit.clip.id);
        this.onSeek(hit.clip.start);
        return;
      }

      this.dragMode = 'seek';
      this.canvas.setPointerCapture(e.pointerId);
      const t = this._xToTime(x, rect.width);
      this.currentTime = t;
      this.onSeek(t);
      this.requestRender();
    });

    this.canvas.addEventListener('pointermove', (e) => {
      const rect = this.canvas.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;

      if (!this.dragMode) {
        const hit = this._hitTest(x, y, rect.width, rect.height);
        this.canvas.style.cursor =
          hit.type === 'trim-start' || hit.type === 'trim-end'
            ? 'ew-resize'
            : hit.type === 'clip-select'
              ? 'pointer'
              : 'crosshair';
        return;
      }

      if (this.dragMode === 'pan') {
        const dx = x - this.panAnchorX;
        const deltaSec = (dx / Math.max(1, rect.width)) * this._visibleSpan();
        this.viewStart = this.panAnchorViewStart - deltaSec;
        this._clampView();
        this.requestRender();
        return;
      }

      const t = this._xToTime(x, rect.width);
      if (this.dragMode === 'seek') {
        this.currentTime = t;
        this.onSeek(t);
        this.requestRender();
        return;
      }

      const clip = this.clips.find((c) => c.id === this.dragClipId);
      if (!clip) return;
      if (this.dragMode === 'trim-start') {
        const nextStart = Math.max(0, Math.min(clip.end - 2, Number(t.toFixed(1))));
        clip.start = nextStart;
        clip.duration = Number((clip.end - clip.start).toFixed(1));
        this.onTrimChange(clip.id, clip.start, clip.end, false);
        this.requestRender();
      } else if (this.dragMode === 'trim-end') {
        const nextEnd = Math.min(this.duration, Math.max(clip.start + 2, Number(t.toFixed(1))));
        clip.end = nextEnd;
        clip.duration = Number((clip.end - clip.start).toFixed(1));
        this.onTrimChange(clip.id, clip.start, clip.end, false);
        this.requestRender();
      }
    });

    const endDrag = (e) => {
      if (!this.dragMode) return;
      const mode = this.dragMode;
      const clipId = this.dragClipId;
      this.dragMode = null;
      this.dragClipId = null;
      try {
        this.canvas.releasePointerCapture(e.pointerId);
      } catch {
        // ignore if not captured
      }
      if ((mode === 'trim-start' || mode === 'trim-end') && clipId) {
        const clip = this.clips.find((c) => c.id === clipId);
        if (clip) {
          this.onTrimChange(clip.id, clip.start, clip.end, true);
        }
      }
    };

    this.canvas.addEventListener('pointerup', endDrag);
    this.canvas.addEventListener('pointercancel', endDrag);

    this.canvas.addEventListener(
      'wheel',
      (e) => {
        if (!this.duration || this.zoom <= 1) return;
        e.preventDefault();
        const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
        const step = this._visibleSpan() * 0.12 * (delta > 0 ? 1 : -1);
        this.viewStart += step;
        this._clampView();
        this.requestRender();
      },
      { passive: false }
    );
  }

  _resize() {
    const rect = this.container.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const width = Math.max(300, Math.floor(rect.width));
    const height = Math.max(120, Math.floor(rect.height));
    this.canvas.width = Math.floor(width * dpr);
    this.canvas.height = Math.floor(height * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.requestRender();
  }

  requestRender() {
    if (this.rafPending) return;
    this.rafPending = true;
    requestAnimationFrame(() => {
      this.rafPending = false;
      this.render();
    });
  }

  render() {
    const rect = this.container.getBoundingClientRect();
    const width = Math.max(300, rect.width);
    const height = Math.max(120, rect.height);
    const ctx = this.ctx;

    ctx.clearRect(0, 0, width, height);
    ctx.fillStyle = '#0d1015';
    ctx.fillRect(0, 0, width, height);

    const rulerH = 22;
    const clipsTop = 26;
    const clipsH = 26;
    const waveTop = 58;
    const waveH = Math.max(40, height - waveTop - 8);

    // Ruler background
    ctx.fillStyle = '#151a22';
    ctx.fillRect(0, 0, width, rulerH);
    ctx.strokeStyle = '#263041';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, rulerH + 0.5);
    ctx.lineTo(width, rulerH + 0.5);
    ctx.stroke();

    if (!this.duration) {
      ctx.fillStyle = '#94a3b8';
      ctx.font = '12px Inter, Segoe UI, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('Carregue um VOD para visualizar a forma de onda e os clipes.', width / 2, height / 2 + 8);
      return;
    }

    this._renderRuler(ctx, width, rulerH);
    this._renderSignals(ctx, width, waveTop, waveH);
    this._renderClips(ctx, width, clipsTop, clipsH, waveTop, waveH);
    this._renderPlayhead(ctx, width, height);
  }

  _renderRuler(ctx, width, rulerH) {
    const span = this._visibleSpan();
    const targets = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1200];
    const step = targets.find((t) => span / t <= 12) || 1200;
    const startTick = Math.floor(this.viewStart / step) * step;

    ctx.fillStyle = '#94a3b8';
    ctx.strokeStyle = '#263041';
    ctx.font = '10px JetBrains Mono, Consolas, monospace';
    ctx.textAlign = 'left';

    for (let t = startTick; t <= this.viewStart + span + step; t += step) {
      if (t < 0 || t > this.duration) continue;
      const x = Math.round(this._timeToX(t, width)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(x, rulerH - 6);
      ctx.lineTo(x, rulerH);
      ctx.stroke();
      ctx.fillText(formatTimeShort(t), x + 4, 14);
    }
  }

  _renderSignals(ctx, width, top, areaH) {
    const audio = this.signals?.audioRms || [];
    const scene = this.signals?.sceneScore || [];
    const stepSec = this.signals?.stepSec || 1;
    const span = this._visibleSpan();

    // Baseline
    ctx.strokeStyle = '#1d2430';
    ctx.beginPath();
    ctx.moveTo(0, top + areaH);
    ctx.lineTo(width, top + areaH);
    ctx.stroke();

    if (!audio.length && !scene.length) {
      ctx.fillStyle = '#64748b';
      ctx.font = '11px Inter, Segoe UI, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('Execute "Analisar VOD" para extrair picos de áudio e cortes visuais.', width / 2, top + areaH / 2);
      return;
    }

    const startIdx = Math.max(0, Math.floor(this.viewStart / stepSec));
    const endIdx = Math.min(
      Math.max(audio.length, scene.length) - 1,
      Math.ceil((this.viewStart + span) / stepSec)
    );
    const barW = Math.max(1.5, (stepSec / span) * width);

    // Audio RMS bars (cyan)
    ctx.fillStyle = 'rgba(56, 189, 248, 0.55)';
    for (let i = startIdx; i <= endIdx; i++) {
      const val = Math.max(0, Math.min(1, Number(audio[i]) || 0));
      if (val <= 0) continue;
      const x = this._timeToX(i * stepSec, width);
      const h = Math.max(2, val * (areaH - 6));
      ctx.fillRect(x, top + areaH - h, Math.max(1, barW - 0.5), h);
    }

    // Scene spikes (amber)
    ctx.fillStyle = 'rgba(245, 158, 11, 0.78)';
    for (let i = startIdx; i <= endIdx; i++) {
      const val = Math.max(0, Math.min(1, Number(scene[i]) || 0));
      if (val <= 0.08) continue;
      const x = this._timeToX(i * stepSec, width);
      const h = Math.max(2, val * (areaH * 0.65));
      ctx.fillRect(x, top + areaH - h, Math.max(1.5, barW * 0.55), h);
    }
  }

  _renderClips(ctx, width, clipsTop, clipsH, waveTop, waveH) {
    for (const clip of this.clips) {
      const x1 = this._timeToX(clip.start, width);
      const x2 = this._timeToX(clip.end, width);
      if (x2 < 0 || x1 > width) continue;

      const drawX = Math.max(0, x1);
      const drawW = Math.max(3, Math.min(width, x2) - drawX);
      const color = CATEGORY_COLORS[clip.category] || '#38bdf8';
      const isSelected = clip.id === this.selectedClipId;

      // Range overlay over waveform for active clip
      if (isSelected) {
        ctx.fillStyle = 'rgba(56, 189, 248, 0.12)';
        ctx.fillRect(drawX, waveTop, drawW, waveH);
      }

      // Clip pill in clip track
      ctx.fillStyle = isSelected ? `${color}44` : `${color}28`;
      ctx.fillRect(drawX, clipsTop, drawW, clipsH);

      ctx.strokeStyle = isSelected ? '#f1f5f9' : color;
      ctx.lineWidth = isSelected ? 2 : 1;
      ctx.strokeRect(drawX + 0.5, clipsTop + 0.5, Math.max(2, drawW - 1), clipsH - 1);

      if (drawW > 46) {
        ctx.fillStyle = '#f1f5f9';
        ctx.font = '600 10px Inter, Segoe UI, sans-serif';
        ctx.textAlign = 'left';
        const label = clip.title || 'Clipe';
        ctx.save();
        ctx.beginPath();
        ctx.rect(drawX + 4, clipsTop, drawW - 8, clipsH);
        ctx.clip();
        ctx.fillText(label, drawX + 6, clipsTop + 16);
        ctx.restore();
      }

      // Trim handles for selected clip
      if (isSelected) {
        ctx.fillStyle = '#f59e0b';
        ctx.fillRect(x1 - 3, clipsTop - 2, 6, clipsH + waveH + 8);
        ctx.fillRect(x2 - 3, clipsTop - 2, 6, clipsH + waveH + 8);
      }
    }
  }

  _renderPlayhead(ctx, width, height) {
    const x = this._timeToX(this.currentTime, width);
    if (x < -2 || x > width + 2) return;

    ctx.strokeStyle = '#ef4444';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, height);
    ctx.stroke();

    ctx.fillStyle = '#ef4444';
    ctx.beginPath();
    ctx.moveTo(x - 6, 0);
    ctx.lineTo(x + 6, 0);
    ctx.lineTo(x, 9);
    ctx.closePath();
    ctx.fill();
  }
}
