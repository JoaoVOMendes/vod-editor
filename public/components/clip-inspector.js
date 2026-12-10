export function secondsToMmSs(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = Math.floor(s % 60);
  if (h > 0) {
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
  }
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

export function parseTimecode(input) {
  if (typeof input === 'number' && Number.isFinite(input)) return Math.max(0, input);
  const str = String(input || '').trim();
  if (!str) return null;
  if (/^\d+(\.\d+)?$/.test(str)) return Math.max(0, Number(str));
  const parts = str.split(':').map((p) => Number(p.trim()));
  if (parts.some((n) => !Number.isFinite(n) || n < 0)) return null;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return null;
}

function escapeHtml(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export class ClipInspector {
  constructor({
    container,
    idBadge,
    onPatchClip,
    onExportClip,
    onDeleteClip,
    onPreviewExport,
    onSeek,
    onFramingChange
  }) {
    this.container = container;
    this.idBadge = idBadge;
    this.onPatchClip = onPatchClip;
    this.onExportClip = onExportClip;
    this.onDeleteClip = onDeleteClip;
    this.onPreviewExport = onPreviewExport;
    this.onSeek = onSeek;
    this.onFramingChange = onFramingChange || (() => {});

    this.projectId = null;
    this.vodDuration = 0;
    this.clip = null;
    this.exportProgress = null;
    this.captionsDirty = false;
  }

  setClip({ projectId, vodDuration, clip, exportProgress = null }) {
    this.projectId = projectId;
    this.vodDuration = Number(vodDuration) || 0;
    this.clip = clip ? structuredClone(clip) : null;
    this.exportProgress = exportProgress;
    this.captionsDirty = false;
    this.render();
  }

  setExportProgress(progressText) {
    this.exportProgress = progressText;
    const el = this.container.querySelector('#inspector-export-status');
    if (el) {
      el.textContent = progressText || '';
      el.classList.toggle('hidden', !progressText);
    }
  }

  render() {
    if (!this.clip) {
      this.idBadge.textContent = '';
      this.container.innerHTML = `
        <div class="empty-state">
          <p class="empty-title">Nenhum clipe selecionado</p>
          <p class="empty-desc">Selecione um clipe à esquerda ou crie um corte manual no reprodutor.</p>
        </div>
      `;
      return;
    }

    const c = this.clip;
    this.idBadge.textContent = c.id;
    const duration = Math.max(0, (Number(c.end) || 0) - (Number(c.start) || 0));
    const customBox = c.customCamBox || { x: 0.72, y: 0.04, w: 0.24, h: 0.24 };
    const defaultZoom = c.exportPreset === 'crop-center' ? 1.6 : 1.2;
    const cropZoom = Number.isFinite(Number(c.cropZoom)) && Number(c.cropZoom) >= 1 ? Number(c.cropZoom) : defaultZoom;
    const showZoomControl = !c.exportPreset || c.exportPreset === 'split-cam' || c.exportPreset === 'crop-center';
    const captions = Array.isArray(c.captions) ? c.captions : [];
    const exportsList = Array.isArray(c.exports) ? c.exports : [];

    this.container.innerHTML = `
      <div class="inspector-section">
        <h3 class="inspector-section-title">Metadados e Tempo</h3>
        <div class="form-field">
          <label for="insp-title">Título do Clipe</label>
          <input id="insp-title" type="text" class="text-input" value="${escapeHtml(c.title || '')}" />
        </div>

        <div class="form-grid-2">
          <div class="form-field">
            <label for="insp-category">Categoria</label>
            <select id="insp-category" class="select-input">
              <option value="kill" ${c.category === 'kill' ? 'selected' : ''}>Kill / Abate</option>
              <option value="death" ${c.category === 'death' ? 'selected' : ''}>Morte</option>
              <option value="funny" ${c.category === 'funny' ? 'selected' : ''}>Engraçado</option>
              <option value="clutch" ${c.category === 'clutch' ? 'selected' : ''}>Clutch</option>
              <option value="suggestion" ${c.category === 'suggestion' ? 'selected' : ''}>Sugestão IA</option>
              <option value="hype" ${c.category === 'hype' ? 'selected' : ''}>Hype</option>
            </select>
          </div>
          <div class="form-field">
            <label>Duração</label>
            <div class="duration-readout">
              <span>Total</span>
              <strong id="insp-duration-val" class="mono-text">${secondsToMmSs(duration)} (${duration.toFixed(1)}s)</strong>
            </div>
          </div>
        </div>

        <div class="form-grid-2">
          <div class="form-field">
            <label for="insp-start">Início (MM:SS)</label>
            <input id="insp-start" type="text" class="text-input mono-text" value="${secondsToMmSs(c.start)}" />
          </div>
          <div class="form-field">
            <label for="insp-end">Fim (MM:SS)</label>
            <input id="insp-end" type="text" class="text-input mono-text" value="${secondsToMmSs(c.end)}" />
          </div>
        </div>
      </div>

      <div class="inspector-section">
        <h3 class="inspector-section-title">Enquadramento &amp; Webcam</h3>
        <div class="form-field">
          <label for="insp-preset">Formato de Saída</label>
          <select id="insp-preset" class="select-input">
            <option value="split-cam" ${c.exportPreset === 'split-cam' ? 'selected' : ''}>9:16 Split-Cam</option>
            <option value="blur-bg" ${c.exportPreset === 'blur-bg' ? 'selected' : ''}>9:16 Fundo Borrado</option>
            <option value="crop-center" ${c.exportPreset === 'crop-center' ? 'selected' : ''}>9:16 Crop Central</option>
            <option value="original-16x9" ${c.exportPreset === 'original-16x9' ? 'selected' : ''}>16:9 Original</option>
          </select>
        </div>

        <div id="insp-zoom-wrap" class="form-field ${showZoomControl ? '' : 'hidden'}">
          <div style="display:flex; justify-content:space-between; align-items:center;">
            <label for="insp-crop-zoom">Zoom da Gameplay (9:16)</label>
            <span id="insp-crop-zoom-val" class="mono-muted">${cropZoom.toFixed(1)}x</span>
          </div>
          <input id="insp-crop-zoom" type="range" min="1.0" max="3.2" step="0.1" value="${cropZoom.toFixed(1)}" style="width:100%;" />
        </div>

        <div class="form-field">
          <label for="insp-cam-region">Posição da Webcam</label>
          <select id="insp-cam-region" class="select-input">
            <option value="top-left" ${c.camRegion === 'top-left' ? 'selected' : ''}>Superior Esquerda</option>
            <option value="top-right" ${(c.camRegion || 'top-right') === 'top-right' ? 'selected' : ''}>Superior Direita</option>
            <option value="bottom-left" ${c.camRegion === 'bottom-left' ? 'selected' : ''}>Inferior Esquerda</option>
            <option value="bottom-right" ${c.camRegion === 'bottom-right' ? 'selected' : ''}>Inferior Direita</option>
            <option value="custom" ${c.camRegion === 'custom' ? 'selected' : ''}>Personalizada (x, y, w, h)</option>
          </select>
        </div>

        <div id="insp-custom-cam-wrap" class="form-grid-4 ${c.camRegion === 'custom' ? '' : 'hidden'}">
          <div class="form-field">
            <label for="insp-cam-x">X</label>
            <input id="insp-cam-x" type="number" step="0.01" min="0" max="1" class="text-input mono-text" value="${customBox.x}" />
          </div>
          <div class="form-field">
            <label for="insp-cam-y">Y</label>
            <input id="insp-cam-y" type="number" step="0.01" min="0" max="1" class="text-input mono-text" value="${customBox.y}" />
          </div>
          <div class="form-field">
            <label for="insp-cam-w">W</label>
            <input id="insp-cam-w" type="number" step="0.01" min="0.05" max="1" class="text-input mono-text" value="${customBox.w}" />
          </div>
          <div class="form-field">
            <label for="insp-cam-h">H</label>
            <input id="insp-cam-h" type="number" step="0.01" min="0.05" max="1" class="text-input mono-text" value="${customBox.h}" />
          </div>
        </div>
      </div>

      <div class="inspector-section">
        <div class="panel-title-group" style="justify-content: space-between;">
          <h3 class="inspector-section-title">Legendas Queimadas</h3>
          <label class="checkbox-inline">
            <input id="insp-burn-captions" type="checkbox" ${c.burnCaptions !== false ? 'checked' : ''} />
            <span>Ativar</span>
          </label>
        </div>

        <div class="form-field">
          <label for="insp-caption-style">Estilo da Legenda</label>
          <select id="insp-caption-style" class="select-input">
            <option value="reels-pop" ${(c.captionStyle || 'reels-pop') === 'reels-pop' ? 'selected' : ''}>Reels Pop</option>
            <option value="tiktok-karaoke" ${c.captionStyle === 'tiktok-karaoke' ? 'selected' : ''}>TikTok Karaokê</option>
            <option value="clean-minimal" ${c.captionStyle === 'clean-minimal' ? 'selected' : ''}>Minimal Clean</option>
          </select>
        </div>

        <div style="display:flex; align-items:center; justify-content:space-between; margin-top:4px;">
          <span class="mono-muted">Editor de Linhas (${captions.length})</span>
          <button id="insp-add-caption-btn" type="button" class="btn btn-ghost btn-xs">+ Linha</button>
        </div>

        <div id="insp-caption-list" class="caption-editor-list">
          ${captions.length === 0 ? '<p class="mono-muted" style="margin:4px 0;">Sem legendas neste clipe. Clique em + Linha para adicionar.</p>' : ''}
          ${captions
            .map(
              (line, idx) => `
            <div class="caption-row" data-cap-idx="${idx}">
              <div class="caption-row-times">
                <input type="number" step="0.1" min="0" class="caption-time-input cap-start" value="${Number(line.start || 0).toFixed(1)}" title="Início relativo (s)" />
                <span class="mono-muted">→</span>
                <input type="number" step="0.1" min="0" class="caption-time-input cap-end" value="${Number(line.end || 0).toFixed(1)}" title="Fim relativo (s)" />
                <button type="button" class="btn btn-ghost btn-xs cap-jump" title="Ir para este momento no vídeo">Ir</button>
                <button type="button" class="btn btn-danger-ghost btn-xs cap-del" title="Remover linha" style="margin-left:auto;">×</button>
              </div>
              <input type="text" class="caption-text-input cap-text" value="${escapeHtml(line.text || '')}" placeholder="Texto da legenda..." />
            </div>
          `
            )
            .join('')}
        </div>
      </div>

      <div class="inspector-section">
        <div style="display:flex; gap:8px;">
          <button id="insp-save-btn" type="button" class="btn btn-secondary" style="flex:1;">Salvar Alterações</button>
          <button id="insp-export-btn" type="button" class="btn btn-emerald" style="flex:1;">Exportar Clipe</button>
        </div>
        <div id="inspector-export-status" class="mono-muted ${this.exportProgress ? '' : 'hidden'}">${escapeHtml(this.exportProgress || '')}</div>
        <button id="insp-delete-btn" type="button" class="btn btn-danger btn-sm">Excluir Clipe</button>
      </div>

      <div class="inspector-section">
        <h3 class="inspector-section-title">Arquivos Exportados (${exportsList.length})</h3>
        ${
          exportsList.length === 0
            ? '<p class="mono-muted" style="margin:0;">Nenhum MP4 exportado para este clipe ainda.</p>'
            : exportsList
                .map(
                  (exp) => `
              <div class="export-item">
                <div class="export-item-info">
                  <div class="export-item-name" title="${escapeHtml(exp.fileName || exp.id)}">${escapeHtml(exp.fileName || `${exp.id}.mp4`)}</div>
                  <div class="export-item-meta">${escapeHtml(exp.preset || '')} · ${exp.width || 1080}x${exp.height || 1920} · ${((exp.fileSize || 0) / (1024 * 1024)).toFixed(1)} MB</div>
                </div>
                <div class="export-item-actions">
                  <button type="button" class="btn btn-secondary btn-xs exp-preview-btn" data-exp-id="${escapeHtml(exp.id)}">Ver</button>
                  <a class="btn btn-cyan btn-xs" href="/api/projects/${encodeURIComponent(this.projectId)}/exports/${encodeURIComponent(exp.id)}/download" download>Baixar</a>
                </div>
              </div>
            `
                )
                .join('')
        }
      </div>
    `;

    this._wireEvents();
  }

  _collectPatchFromDom() {
    const c = this.clip;
    if (!c) return null;

    const title = this.container.querySelector('#insp-title')?.value.trim() || c.title;
    const category = this.container.querySelector('#insp-category')?.value || c.category;
    const parsedStart = parseTimecode(this.container.querySelector('#insp-start')?.value);
    const parsedEnd = parseTimecode(this.container.querySelector('#insp-end')?.value);

    const start = parsedStart !== null ? parsedStart : c.start;
    const maxBound = this.vodDuration > 0 ? this.vodDuration : Math.max(start + 1, parsedEnd ?? c.end);
    const end = parsedEnd !== null ? Math.min(maxBound, Math.max(start + 1, parsedEnd)) : c.end;

    const exportPreset = this.container.querySelector('#insp-preset')?.value || 'split-cam';
    const cropZoomEl = this.container.querySelector('#insp-crop-zoom');
    const cropZoom = cropZoomEl ? Number(cropZoomEl.value) : (exportPreset === 'crop-center' ? 1.6 : 1.2);
    const camRegion = this.container.querySelector('#insp-cam-region')?.value || 'top-right';
    const customCamBox =
      camRegion === 'custom'
        ? {
            x: Number(this.container.querySelector('#insp-cam-x')?.value) || 0,
            y: Number(this.container.querySelector('#insp-cam-y')?.value) || 0,
            w: Number(this.container.querySelector('#insp-cam-w')?.value) || 0.25,
            h: Number(this.container.querySelector('#insp-cam-h')?.value) || 0.25
          }
        : null;

    const burnCaptions = Boolean(this.container.querySelector('#insp-burn-captions')?.checked);
    const captionStyle = this.container.querySelector('#insp-caption-style')?.value || 'reels-pop';

    const captionRows = Array.from(this.container.querySelectorAll('#insp-caption-list .caption-row'));
    const captions = captionRows
      .map((row) => {
        const s = Number(row.querySelector('.cap-start')?.value) || 0;
        const e = Math.max(s + 0.2, Number(row.querySelector('.cap-end')?.value) || s + 1);
        const text = row.querySelector('.cap-text')?.value.trim() || '';
        return { start: Number(s.toFixed(2)), end: Number(e.toFixed(2)), text };
      })
      .filter((line) => line.text.length > 0);

    const timeChanged =
      Math.abs(start - (Number(c.start) || 0)) > 0.05 ||
      Math.abs(end - (Number(c.end) || 0)) > 0.05;

    const patch = {
      title,
      category,
      start: Number(start.toFixed(2)),
      end: Number(end.toFixed(2)),
      duration: Number((end - start).toFixed(2)),
      exportPreset,
      cropZoom,
      camRegion,
      customCamBox,
      burnCaptions,
      captionStyle
    };
    if (this.captionsDirty || !timeChanged) {
      patch.captions = captions;
    }
    return patch;
  }

  _wireEvents() {
    const startEl = this.container.querySelector('#insp-start');
    const endEl = this.container.querySelector('#insp-end');
    const durEl = this.container.querySelector('#insp-duration-val');

    const refreshDur = () => {
      const s = parseTimecode(startEl?.value);
      const e = parseTimecode(endEl?.value);
      if (s !== null && e !== null && e > s && durEl) {
        const d = e - s;
        durEl.textContent = `${secondsToMmSs(d)} (${d.toFixed(1)}s)`;
      }
    };

    startEl?.addEventListener('input', refreshDur);
    endEl?.addEventListener('input', refreshDur);

    const camSelect = this.container.querySelector('#insp-cam-region');
    const customWrap = this.container.querySelector('#insp-custom-cam-wrap');
    const presetSelect = this.container.querySelector('#insp-preset');
    const zoomWrap = this.container.querySelector('#insp-zoom-wrap');
    const zoomInput = this.container.querySelector('#insp-crop-zoom');
    const zoomVal = this.container.querySelector('#insp-crop-zoom-val');

    const emitFraming = () => {
      const patch = this._collectPatchFromDom();
      if (patch) this.onFramingChange(patch);
    };

    camSelect?.addEventListener('change', () => {
      customWrap?.classList.toggle('hidden', camSelect.value !== 'custom');
      emitFraming();
    });

    presetSelect?.addEventListener('change', () => {
      const p = presetSelect.value;
      zoomWrap?.classList.toggle('hidden', p !== 'split-cam' && p !== 'crop-center');
      if (zoomInput && zoomVal) {
        const defZ = p === 'crop-center' ? 1.6 : 1.2;
        zoomInput.value = defZ.toFixed(1);
        zoomVal.textContent = `${defZ.toFixed(1)}x`;
      }
      emitFraming();
    });

    zoomInput?.addEventListener('input', () => {
      const z = Number(zoomInput.value) || 1.2;
      if (zoomVal) zoomVal.textContent = `${z.toFixed(1)}x`;
      emitFraming();
    });
    ['#insp-cam-x', '#insp-cam-y', '#insp-cam-w', '#insp-cam-h'].forEach((sel) => {
      this.container.querySelector(sel)?.addEventListener('input', emitFraming);
    });

    this.container.querySelector('#insp-add-caption-btn')?.addEventListener('click', () => {
      const current = this._collectPatchFromDom();
      if (!current) return;
      const lastEnd = current.captions.length ? current.captions[current.captions.length - 1].end : 0;
      const nextStart = Number(lastEnd.toFixed(1));
      const nextEnd = Number((nextStart + 2.5).toFixed(1));
      this.captionsDirty = true;
      this.clip = {
        ...this.clip,
        ...current,
        captions: [...current.captions, { start: nextStart, end: nextEnd, text: 'Nova legenda' }]
      };
      this.render();
    });

    this.container.querySelectorAll('.cap-start, .cap-end, .cap-text').forEach((inp) => {
      inp.addEventListener('input', () => {
        this.captionsDirty = true;
      });
    });

    this.container.querySelectorAll('.cap-del').forEach((btn) => {
      btn.addEventListener('click', () => {
        const row = btn.closest('.caption-row');
        const idx = Number(row?.dataset.capIdx);
        const current = this._collectPatchFromDom();
        if (!current) return;
        this.captionsDirty = true;
        current.captions.splice(idx, 1);
        this.clip = { ...this.clip, ...current };
        this.render();
      });
    });

    this.container.querySelectorAll('.cap-jump').forEach((btn) => {
      btn.addEventListener('click', () => {
        const row = btn.closest('.caption-row');
        const relStart = Number(row?.querySelector('.cap-start')?.value) || 0;
        this.onSeek((Number(this.clip.start) || 0) + relStart);
      });
    });

    this.container.querySelector('#insp-save-btn')?.addEventListener('click', async () => {
      const patch = this._collectPatchFromDom();
      if (patch) await this.onPatchClip(this.clip.id, patch);
    });

    this.container.querySelector('#insp-export-btn')?.addEventListener('click', async () => {
      const patch = this._collectPatchFromDom();
      if (patch) await this.onPatchClip(this.clip.id, patch, { silent: true });
      await this.onExportClip(this.clip.id);
    });

    this.container.querySelector('#insp-delete-btn')?.addEventListener('click', async () => {
      await this.onDeleteClip(this.clip.id);
    });

    this.container.querySelectorAll('.exp-preview-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const expId = btn.dataset.expId;
        const exp = (this.clip.exports || []).find((x) => x.id === expId);
        if (exp) this.onPreviewExport(this.projectId, exp);
      });
    });
  }
}
