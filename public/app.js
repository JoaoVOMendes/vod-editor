import { TimelineCanvas, formatTimeShort } from './components/timeline-canvas.js';
import { ClipInspector, secondsToMmSs } from './components/clip-inspector.js';
import { VodLoaderModal } from './components/vod-loader.js';
import { SettingsModal } from './components/settings-modal.js';

const CATEGORY_LABELS = {
  kill: 'Kill / Abate',
  death: 'Morte',
  funny: 'Fala Engraçada',
  clutch: 'Clutch',
  suggestion: 'Sugestão IA',
  hype: 'Hype'
};

const CATEGORY_COLORS = {
  kill: '#fb923c',
  death: '#ef4444',
  funny: '#eab308',
  clutch: '#10b981',
  suggestion: '#38bdf8',
  hype: '#2dd4bf'
};

function escapeHtml(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function formatHms(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

class VodStudioApp {
  constructor() {
    this.projects = [];
    this.activeProject = null;
    this.selectedClipId = null;
    this.sortBy = 'score';
    this.preview916 = false;
    this.loopClip = false;
    this.settings = {};
    this.capabilities = {};
    this.activeCategories = new Set(['kill', 'death', 'funny', 'clutch', 'hype']);
    this.ws = null;
    this.wsReconnectTimer = null;
    this.pollTimer = null;

    this._cacheDom();
    this._initComponents();
    this._bindEvents();
  }

  _cacheDom() {
    this.elProjectSelect = document.getElementById('project-select');
    this.elDeleteProject = document.getElementById('btn-delete-project');
    this.elNewVod = document.getElementById('btn-new-vod');
    this.elPlaceholderNewVod = document.getElementById('btn-placeholder-new-vod');
    this.elOpenSettings = document.getElementById('btn-open-settings');
    this.elCapBadges = document.getElementById('capability-badges');
    this.elWsIndicator = document.getElementById('ws-indicator');

    this.elPrompt = document.getElementById('analysis-prompt');
    this.elMinDuration = document.getElementById('min-duration-input');
    this.elMaxDuration = document.getElementById('max-duration-input');
    this.elRunTranscription = document.getElementById('run-transcription-check');
    this.elAnalyzeBtn = document.getElementById('btn-analyze-vod');
    this.elAnalysisProgWrap = document.getElementById('analysis-progress-wrap');
    this.elAnalysisProgBar = document.getElementById('analysis-progress-bar');
    this.elAnalysisProgText = document.getElementById('analysis-progress-text');

    this.elClipsCount = document.getElementById('clips-count-badge');
    this.elClipsSort = document.getElementById('clips-sort-select');
    this.elToggleAllClips = document.getElementById('btn-toggle-all-clips');
    this.elClipList = document.getElementById('clip-list');

    this.elMetaBadge = document.getElementById('project-meta-badge');
    this.elTimecode = document.getElementById('player-timecode');
    this.elTogglePreview916 = document.getElementById('btn-toggle-preview-916');
    this.elToggleLoop = document.getElementById('btn-toggle-loop');
    this.elMarkIn = document.getElementById('btn-mark-in');
    this.elMarkOut = document.getElementById('btn-mark-out');
    this.elNewManualClip = document.getElementById('btn-new-manual-clip');

    this.elVideoPlaceholder = document.getElementById('video-placeholder');
    this.elVideoStageInner = document.getElementById('video-stage-inner');
    this.elVideo = document.getElementById('vod-video');
    this.elFramingOverlay = document.getElementById('framing-overlay');
    this.elOverlayGameplay = document.getElementById('overlay-gameplay-frame');
    this.elOverlayCam = document.getElementById('overlay-cam-box');

    this.elZoomSlider = document.getElementById('timeline-zoom-slider');
    this.elZoomValue = document.getElementById('timeline-zoom-value');

    this.elBatchCount = document.getElementById('batch-selected-count');
    this.elBatchStatus = document.getElementById('batch-status-text');
    this.elBatchProgWrap = document.getElementById('batch-progress-wrap');
    this.elBatchProgBar = document.getElementById('batch-progress-bar');
    this.elBatchProgPct = document.getElementById('batch-progress-pct');
    this.elExportBatchBtn = document.getElementById('btn-export-batch');

    this.elToastContainer = document.getElementById('toast-container');
    this.elExportPreviewRoot = document.getElementById('export-preview-modal-root');
  }

  _initComponents() {
    this.timeline = new TimelineCanvas({
      canvas: document.getElementById('timeline-canvas'),
      container: document.getElementById('timeline-container'),
      onSeek: (timeSec) => this.seekTo(timeSec),
      onSelectClip: (clipId) => this.selectClip(clipId),
      onTrimChange: (clipId, start, end, commit) => {
        const clip = this._findClip(clipId);
        if (!clip) return;
        clip.start = start;
        clip.end = end;
        clip.duration = Number((end - start).toFixed(2));
        this.renderClipList();
        if (commit) {
          this.patchClip(clipId, { start, end, duration: clip.duration }, { silent: true });
        } else if (clipId === this.selectedClipId) {
          this.inspector.setClip({
            projectId: this.activeProject?.id,
            vodDuration: this.activeProject?.source?.duration || this.elVideo.duration || 0,
            clip
          });
        }
      }
    });

    this.inspector = new ClipInspector({
      container: document.getElementById('clip-inspector-body'),
      idBadge: document.getElementById('inspector-clip-id'),
      onPatchClip: (clipId, patch, opts) => this.patchClip(clipId, patch, opts),
      onExportClip: (clipId) => this.exportClip(clipId),
      onDeleteClip: (clipId) => this.deleteClip(clipId),
      onPreviewExport: (projectId, exp) => this.openExportPreview(projectId, exp),
      onSeek: (timeSec) => this.seekTo(timeSec),
      onFramingChange: (patch) => {
        const clip = this._findClip(this.selectedClipId);
        if (clip) {
          Object.assign(clip, patch);
          this._updateFramingOverlay();
        }
      }
    });

    this.vodLoader = new VodLoaderModal({
      mountEl: document.getElementById('vod-loader-modal-root'),
      onToast: (msg, type) => this.toast(msg, type),
      onProjectCreated: async (project) => {
        await this.loadProjects(project?.id);
      }
    });

    this.settingsModal = new SettingsModal({
      mountEl: document.getElementById('settings-modal-root'),
      onToast: (msg, type) => this.toast(msg, type),
      onSettingsSaved: (saved) => {
        this.settings = saved;
        this._updateCapabilitiesBadges();
      }
    });
  }

  _bindEvents() {
    this.elProjectSelect.addEventListener('change', async () => {
      const id = this.elProjectSelect.value;
      if (id) await this.loadProject(id);
    });

    this.elDeleteProject.addEventListener('click', () => this.deleteActiveProject());
    this.elNewVod.addEventListener('click', () => this.vodLoader.open('local'));
    this.elPlaceholderNewVod.addEventListener('click', () => this.vodLoader.open('local'));
    this.elOpenSettings.addEventListener('click', () => this.settingsModal.open(this.settings));

    document.querySelectorAll('.chip-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const cat = btn.dataset.category;
        if (!cat) return;
        if (this.activeCategories.has(cat)) {
          this.activeCategories.delete(cat);
          btn.classList.remove('active');
        } else {
          this.activeCategories.add(cat);
          btn.classList.add('active');
        }
      });
    });

    this.elAnalyzeBtn.addEventListener('click', () => this.analyzeActiveProject());

    this.elClipsSort.addEventListener('change', () => {
      this.sortBy = this.elClipsSort.value;
      this.renderClipList();
    });

    this.elToggleAllClips.addEventListener('click', () => this.toggleSelectAllClips());

    this.elTogglePreview916.addEventListener('click', () => {
      this.preview916 = !this.preview916;
      this.elTogglePreview916.setAttribute('aria-pressed', String(this.preview916));
      this._updateFramingOverlay();
    });

    this.elToggleLoop.addEventListener('click', () => {
      this.loopClip = !this.loopClip;
      this.elToggleLoop.setAttribute('aria-pressed', String(this.loopClip));
    });

    this.elMarkIn.addEventListener('click', () => this.markInAtPlayhead());
    this.elMarkOut.addEventListener('click', () => this.markOutAtPlayhead());
    this.elNewManualClip.addEventListener('click', () => this.createManualClip());

    this.elZoomSlider.addEventListener('input', () => {
      const z = Number(this.elZoomSlider.value) || 1;
      this.elZoomValue.textContent = `${z.toFixed(1)}x`;
      this.timeline.setZoom(z);
    });

    this.elExportBatchBtn.addEventListener('click', () => this.exportBatch());

    // Video synchronization
    this.elVideo.addEventListener('timeupdate', () => {
      const t = this.elVideo.currentTime || 0;
      const dur = this._getVodDuration();
      this.elTimecode.textContent = `${formatHms(t)} / ${formatHms(dur)}`;
      this.timeline.setCurrentTime(t);

      if (this.loopClip && this.selectedClipId) {
        const clip = this._findClip(this.selectedClipId);
        if (clip && t >= clip.end) {
          this.elVideo.currentTime = clip.start;
        }
      }
    });

    this.elVideo.addEventListener('loadedmetadata', () => {
      const dur = this._getVodDuration();
      this.elTimecode.textContent = `${formatHms(this.elVideo.currentTime || 0)} / ${formatHms(dur)}`;
      this.timeline.setState({ duration: dur });
      this._updateFramingOverlay();
    });

    window.addEventListener('resize', () => this._updateFramingOverlay());

    // Keyboard shortcuts (I, O, Space)
    window.addEventListener('keydown', (e) => {
      const tag = document.activeElement?.tagName?.toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
      if (this.vodLoader.isOpen || this.settingsModal.isOpen) return;

      if (e.key === 'i' || e.key === 'I') {
        e.preventDefault();
        this.markInAtPlayhead();
      } else if (e.key === 'o' || e.key === 'O') {
        e.preventDefault();
        this.markOutAtPlayhead();
      } else if (e.code === 'Space' && this.activeProject?.source?.filePath) {
        e.preventDefault();
        if (this.elVideo.paused) this.elVideo.play().catch(() => {});
        else this.elVideo.pause();
      }
    });
  }

  async init() {
    this._connectWebSocket();
    await this.loadHealth();
    await this.loadProjects();
  }

  _connectWebSocket() {
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = `${proto}//${window.location.host}/ws`;
    const ws = new WebSocket(url);
    this.ws = ws;

    ws.addEventListener('open', () => {
      this.elWsIndicator.classList.remove('disconnected');
      this.elWsIndicator.classList.add('connected');
      this.elWsIndicator.title = 'WebSocket conectado em tempo real';
    });

    ws.addEventListener('close', () => {
      this.elWsIndicator.classList.remove('connected');
      this.elWsIndicator.classList.add('disconnected');
      this.elWsIndicator.title = 'WebSocket desconectado — reconectando...';
      clearTimeout(this.wsReconnectTimer);
      this.wsReconnectTimer = setTimeout(() => this._connectWebSocket(), 2500);
    });

    ws.addEventListener('message', (event) => {
      try {
        const msg = JSON.parse(event.data);
        this._handleWsEvent(msg);
      } catch {
        // ignore malformed frames
      }
    });
  }

  async _handleWsEvent(msg) {
    if (!msg || !msg.type) return;

    if (msg.type === 'job:progress') {
      if (this.activeProject && msg.projectId && msg.projectId !== this.activeProject.id) return;
      const pct = Math.max(0, Math.min(100, Math.round(msg.progress ?? msg.percent ?? 0)));
      const text = msg.message || msg.stage || `Processando (${pct}%)...`;
      this._setAnalysisProgress(true, pct, text);
      return;
    }

    if (msg.type === 'project:updated') {
      await this._refreshProjectListOnly();
      if (this.activeProject && msg.projectId === this.activeProject.id) {
        if (msg.project) {
          this._applyProject(msg.project);
        } else {
          await this.loadProject(msg.projectId);
        }
      }
      return;
    }

    if (msg.type === 'export:progress') {
      if (this.activeProject && msg.projectId && msg.projectId !== this.activeProject.id) return;
      const pct = Math.max(0, Math.min(100, Math.round(msg.progress ?? msg.percent ?? 0)));
      if (msg.batch || msg.total !== undefined || msg.clipIndex !== undefined) {
        this.elBatchProgWrap.classList.remove('hidden');
        this.elBatchProgBar.style.width = `${pct}%`;
        this.elBatchProgPct.textContent = `${pct}%`;
        const idxText = msg.total ? ` (${(msg.clipIndex ?? 0) + 1}/${msg.total})` : '';
        this.elBatchStatus.textContent = msg.message || `Exportando lote${idxText} — ${pct}%`;
      } else if (msg.clipId && msg.clipId === this.selectedClipId) {
        this.inspector.setExportProgress(msg.message || `Renderizando MP4... ${pct}%`);
      }
      return;
    }

    if (msg.type === 'export:done') {
      if (this.activeProject && msg.projectId === this.activeProject.id) {
        await this.loadProject(msg.projectId);
      }
      this.elBatchProgWrap.classList.add('hidden');
      this.elBatchStatus.textContent = msg.message || 'Exportação finalizada.';
      this.inspector.setExportProgress('');
      this.toast(msg.message || 'Exportação concluída com sucesso!', 'success');
    }
  }

  async loadHealth() {
    try {
      const res = await fetch('/api/health');
      if (!res.ok) return;
      const data = await res.json();
      this.capabilities = data.capabilities || {};
      this.settings = data.settings || {};
      this._updateCapabilitiesBadges();
    } catch {
      // ignore initial health failure
    }
  }

  _updateCapabilitiesBadges() {
    const cap = this.capabilities || {};
    const provider = this.settings?.aiProvider || this.settings?.provider || 'heuristic';

    const setBadge = (key, ok, label, title) => {
      const el = this.elCapBadges.querySelector(`[data-cap="${key}"]`);
      if (!el) return;
      el.textContent = label;
      el.title = title;
      el.classList.remove('ok', 'warn', 'off');
      el.classList.add(ok ? 'ok' : 'off');
    };

    const hasFfmpeg = Boolean(cap.ffmpeg?.available ?? (cap.ffmpeg === true));
    const hasWhisper = Boolean(cap.pythonWhisper?.available ?? cap.whisper?.available ?? (cap.pythonWhisper === true));
    const hasYtdlp = Boolean(cap.ytdlp?.available ?? cap['yt-dlp']?.available ?? cap.ytDlp?.available);

    setBadge('ffmpeg', hasFfmpeg, 'FFmpeg', hasFfmpeg ? 'FFmpeg disponível' : 'FFmpeg não encontrado');
    setBadge('whisper', hasWhisper, 'Whisper', hasWhisper ? 'Faster-Whisper CPU pronto' : 'Whisper indisponível (usará fallback)');
    setBadge('ytdlp', hasYtdlp, 'yt-dlp', hasYtdlp ? 'yt-dlp disponível' : 'yt-dlp não instalado');

    const aiEl = this.elCapBadges.querySelector('[data-cap="ai"]');
    if (aiEl) {
      const aiLabel = provider === 'gemini' ? 'IA: Gemini' : provider === 'ollama' ? 'IA: Ollama' : 'IA: Heurística';
      aiEl.textContent = aiLabel;
      aiEl.classList.remove('ok', 'warn', 'off');
      aiEl.classList.add('ok');
      aiEl.title = `Motor de análise ativo: ${provider}`;
    }
  }

  async _refreshProjectListOnly() {
    const res = await fetch('/api/projects');
    if (!res.ok) return;
    const data = await res.json();
    this.projects = Array.isArray(data) ? data : data.projects || [];
    this._renderProjectSelect();
  }

  async loadProjects(selectId = null) {
    try {
      await this._refreshProjectListOnly();
      const targetId = selectId || (this.activeProject && this.projects.some((p) => p.id === this.activeProject.id)
        ? this.activeProject.id
        : this.projects[0]?.id);

      if (targetId) {
        await this.loadProject(targetId);
      } else {
        this._applyProject(null);
      }
    } catch (err) {
      this.toast(`Erro ao listar projetos: ${err.message}`, 'error');
    }
  }

  _renderProjectSelect() {
    const currentId = this.activeProject?.id || '';
    if (!this.projects.length) {
      this.elProjectSelect.innerHTML = '<option value="">Nenhum projeto carregado</option>';
      this.elDeleteProject.disabled = true;
      return;
    }

    this.elProjectSelect.innerHTML = this.projects
      .map((p) => {
        const dur = p.source?.duration ? ` (${formatTimeShort(p.source.duration)})` : '';
        return `<option value="${escapeHtml(p.id)}" ${p.id === currentId ? 'selected' : ''}>${escapeHtml(p.title || p.id)}${dur}</option>`;
      })
      .join('');
    this.elDeleteProject.disabled = false;
  }

  async loadProject(projectId) {
    try {
      const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Projeto não encontrado');
      const project = data.project || data;
      this._applyProject(project);
    } catch (err) {
      this.toast(err.message, 'error');
    }
  }

  _applyProject(project) {
    const prevId = this.activeProject?.id;
    this.activeProject = project;
    this._renderProjectSelect();

    const hasVideo = Boolean(project?.source?.filePath);
    const isBusy = project?.status === 'analyzing' || project?.status === 'downloading';

    this.elAnalyzeBtn.disabled = !hasVideo || isBusy;
    this.elMarkIn.disabled = !hasVideo;
    this.elMarkOut.disabled = !hasVideo;
    this.elNewManualClip.disabled = !hasVideo;

    if (!project) {
      this.selectedClipId = null;
      this.elVideoPlaceholder.classList.remove('hidden');
      this.elVideoStageInner.classList.add('hidden');
      this.elVideo.removeAttribute('src');
      this.elMetaBadge.textContent = 'Sem vídeo';
      this.elTimecode.textContent = '00:00:00 / 00:00:00';
      this._setAnalysisProgress(false);
      this.timeline.setState({ duration: 0, signals: null, clips: [], selectedClipId: null, currentTime: 0 });
      this.renderClipList();
      this.inspector.setClip({ projectId: null, vodDuration: 0, clip: null });
      this._updateBatchBar();
      return;
    }

    if (project.analysisPrompt && !this.elPrompt.value.trim()) {
      this.elPrompt.value = project.analysisPrompt;
    }

    const dur = this._getVodDuration();
    const resText = project.source?.width && project.source?.height
      ? `${project.source.width}x${project.source.height}`
      : 'VOD';
    this.elMetaBadge.textContent = `${resText} · ${formatHms(dur)} · ${project.status || 'pronto'}`;

    if (hasVideo) {
      this.elVideoPlaceholder.classList.add('hidden');
      this.elVideoStageInner.classList.remove('hidden');
      const targetSrc = `/api/projects/${encodeURIComponent(project.id)}/video`;
      if (prevId !== project.id || !this.elVideo.getAttribute('src')?.includes(project.id)) {
        this.elVideo.src = targetSrc;
        this.elVideo.load();
      }
    } else {
      this.elVideoPlaceholder.classList.remove('hidden');
      this.elVideoStageInner.classList.add('hidden');
    }

    if (isBusy) {
      const msg = project.status === 'downloading' ? 'Baixando VOD...' : 'Analisando sinais e highlights...';
      this._setAnalysisProgress(true, 35, msg);
      this._startPollingStatus(project.id);
    } else {
      this._stopPollingStatus();
      this._setAnalysisProgress(false);
      if (project.status === 'error' && project.error) {
        this.toast(project.error, 'error');
      }
    }

    const clips = project.clips || [];
    if (!clips.some((c) => c.id === this.selectedClipId)) {
      this.selectedClipId = clips[0]?.id || null;
    }

    this.timeline.setState({
      duration: dur,
      signals: project.signals || null,
      clips,
      selectedClipId: this.selectedClipId
    });

    this.renderClipList();
    this.inspector.setClip({
      projectId: project.id,
      vodDuration: dur,
      clip: this._findClip(this.selectedClipId)
    });
    this._updateFramingOverlay();
    this._updateBatchBar();
  }

  _startPollingStatus(projectId) {
    if (this.pollTimer) return;
    this.pollTimer = setInterval(async () => {
      if (!this.activeProject || this.activeProject.id !== projectId) {
        this._stopPollingStatus();
        return;
      }
      try {
        const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}`);
        if (!res.ok) return;
        const data = await res.json();
        const project = data.project || data;
        if (project.status !== 'analyzing' && project.status !== 'downloading') {
          this._stopPollingStatus();
          this._applyProject(project);
        }
      } catch {
        // ignore transient poll errors
      }
    }, 2500);
  }

  _stopPollingStatus() {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  _setAnalysisProgress(visible, pct = 0, text = '') {
    this.elAnalysisProgWrap.classList.toggle('hidden', !visible);
    if (visible) {
      this.elAnalysisProgBar.style.width = `${pct}%`;
      this.elAnalysisProgText.textContent = text;
    }
  }

  _getVodDuration() {
    return Number(this.activeProject?.source?.duration || this.elVideo?.duration || 0);
  }

  _findClip(clipId) {
    return (this.activeProject?.clips || []).find((c) => c.id === clipId) || null;
  }

  async deleteActiveProject() {
    if (!this.activeProject) return;
    if (!confirm(`Excluir o projeto "${this.activeProject.title}" e todos os clipes?`)) return;

    try {
      const res = await fetch(`/api/projects/${encodeURIComponent(this.activeProject.id)}`, {
        method: 'DELETE'
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        throw new Error(d.error || 'Erro ao excluir projeto');
      }
      this.toast('Projeto excluído.', 'info');
      this.activeProject = null;
      await this.loadProjects();
    } catch (err) {
      this.toast(err.message, 'error');
    }
  }

  async analyzeActiveProject() {
    if (!this.activeProject) return;
    const minDuration = Math.max(10, Number(this.elMinDuration.value) || 60);
    const maxDuration = Math.max(minDuration + 5, Number(this.elMaxDuration.value) || 120);
    const userPrompt = this.elPrompt.value.trim();
    const categories = Array.from(this.activeCategories);
    const runTranscription = Boolean(this.elRunTranscription.checked);

    this.elAnalyzeBtn.disabled = true;
    this._setAnalysisProgress(true, 10, 'Iniciando análise do VOD...');

    try {
      const res = await fetch(`/api/projects/${encodeURIComponent(this.activeProject.id)}/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          userPrompt,
          categories,
          minDuration,
          maxDuration,
          maxClips: 12,
          provider: this.settings?.aiProvider || this.settings?.provider || 'heuristic',
          runTranscription,
          whisperModel: this.settings?.whisperModel || 'small',
          useVision: Boolean(this.settings?.geminiUseVision ?? this.settings?.useVision)
        })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Erro ao iniciar análise');

      if (data.project) {
        this._applyProject(data.project);
      } else {
        this._startPollingStatus(this.activeProject.id);
      }
      this.toast('Análise iniciada.', 'info');
    } catch (err) {
      this._setAnalysisProgress(false);
      this.elAnalyzeBtn.disabled = false;
      this.toast(err.message, 'error');
    }
  }

  renderClipList() {
    const clips = [...(this.activeProject?.clips || [])];
    this.elClipsCount.textContent = String(clips.length);

    if (!clips.length) {
      this.elClipList.innerHTML = `
        <div class="empty-state">
          <p class="empty-title">Nenhum clipe detectado</p>
          <p class="empty-desc">Use <strong>Analisar VOD</strong> ou clique em <strong>+ Novo Clipe Manual</strong>.</p>
        </div>
      `;
      return;
    }

    clips.sort((a, b) => {
      if (this.sortBy === 'time') return (a.start || 0) - (b.start || 0);
      return (b.score || 0) - (a.score || 0);
    });

    this.elClipList.innerHTML = clips
      .map((clip) => {
        const isActive = clip.id === this.selectedClipId;
        const cat = clip.category || 'hype';
        const borderColor = CATEGORY_COLORS[cat] || '#38bdf8';
        const dur = Math.max(0, (clip.end || 0) - (clip.start || 0));
        const exportsCount = clip.exports?.length || 0;

        return `
          <article class="clip-card ${isActive ? 'active' : ''}" data-clip-id="${escapeHtml(clip.id)}" style="border-left-color:${borderColor}" role="listitem">
            <div class="clip-card-top">
              <div class="clip-card-check-title">
                <input type="checkbox" class="clip-select-check" data-clip-id="${escapeHtml(clip.id)}" ${clip.selected ? 'checked' : ''} aria-label="Selecionar clipe para lote" />
                <span class="clip-card-title">${escapeHtml(clip.title || 'Clipe sem título')}</span>
              </div>
              <span class="clip-score-pill">${Math.round(clip.score ?? 0)}</span>
            </div>

            <div class="clip-card-meta">
              <span class="cat-badge cat-${escapeHtml(cat)}">${escapeHtml(CATEGORY_LABELS[cat] || cat)}</span>
              <span class="clip-time-meta">${secondsToMmSs(clip.start)} → ${secondsToMmSs(clip.end)} (${secondsToMmSs(dur)})</span>
            </div>

            ${clip.reason ? `<p class="clip-card-reason">${escapeHtml(clip.reason)}</p>` : ''}

            <div class="clip-card-actions">
              <span class="clip-exports-count">${exportsCount ? `${exportsCount} MP4` : 'Sem exportação'}</span>
              <button type="button" class="btn btn-secondary btn-xs clip-quick-export" data-clip-id="${escapeHtml(clip.id)}">Exportar</button>
            </div>
          </article>
        `;
      })
      .join('');

    this.elClipList.querySelectorAll('.clip-card').forEach((card) => {
      card.addEventListener('click', (e) => {
        if (e.target.closest('.clip-select-check') || e.target.closest('.clip-quick-export')) return;
        const id = card.dataset.clipId;
        this.selectClip(id);
        const clip = this._findClip(id);
        if (clip) this.seekTo(clip.start);
      });
    });

    this.elClipList.querySelectorAll('.clip-select-check').forEach((chk) => {
      chk.addEventListener('change', async () => {
        const id = chk.dataset.clipId;
        await this.patchClip(id, { selected: chk.checked }, { silent: true });
      });
    });

    this.elClipList.querySelectorAll('.clip-quick-export').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.clipId;
        this.selectClip(id);
        await this.exportClip(id);
      });
    });
  }

  selectClip(clipId) {
    this.selectedClipId = clipId;
    const clip = this._findClip(clipId);
    this.timeline.setState({ selectedClipId: clipId });
    this.renderClipList();
    this.inspector.setClip({
      projectId: this.activeProject?.id,
      vodDuration: this._getVodDuration(),
      clip
    });
    this._updateFramingOverlay();
  }

  seekTo(timeSec) {
    if (!this.activeProject?.source?.filePath) return;
    const dur = this._getVodDuration();
    const clamped = Math.max(0, Math.min(dur || timeSec, Number(timeSec) || 0));
    this.elVideo.currentTime = clamped;
    this.timeline.setCurrentTime(clamped);
    this.elTimecode.textContent = `${formatHms(clamped)} / ${formatHms(dur)}`;
  }

  async markInAtPlayhead() {
    const clip = this._findClip(this.selectedClipId);
    if (!clip) {
      this.toast('Selecione um clipe antes de marcar o início [I].', 'warn');
      return;
    }
    const t = Number((this.elVideo.currentTime || 0).toFixed(2));
    if (t >= clip.end - 1) {
      this.toast('O ponto inicial deve ser menor que o fim do clipe.', 'warn');
      return;
    }
    await this.patchClip(clip.id, { start: t, duration: Number((clip.end - t).toFixed(2)) });
  }

  async markOutAtPlayhead() {
    const clip = this._findClip(this.selectedClipId);
    if (!clip) {
      this.toast('Selecione um clipe antes de marcar o fim [O].', 'warn');
      return;
    }
    const t = Number((this.elVideo.currentTime || 0).toFixed(2));
    if (t <= clip.start + 1) {
      this.toast('O ponto final deve ser maior que o início do clipe.', 'warn');
      return;
    }
    await this.patchClip(clip.id, { end: t, duration: Number((t - clip.start).toFixed(2)) });
  }

  async createManualClip() {
    if (!this.activeProject) return;
    const dur = this._getVodDuration();
    const cur = this.elVideo.currentTime || 0;
    const minLen = Number(this.elMinDuration.value) || 60;
    const start = Math.max(0, Number(cur.toFixed(1)));
    const end = Math.min(dur || start + minLen, Number((start + minLen).toFixed(1)));

    try {
      const res = await fetch(`/api/projects/${encodeURIComponent(this.activeProject.id)}/clips`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: `Clipe Manual (${secondsToMmSs(start)})`,
          category: 'hype',
          start,
          end: Math.max(start + 2, end),
          selected: true,
          exportPreset: 'split-cam',
          camRegion: 'top-right',
          captionStyle: 'reels-pop',
          burnCaptions: true
        })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Erro ao criar clipe manual');
      const created = data.clip || data;
      await this.loadProject(this.activeProject.id);
      if (created?.id) this.selectClip(created.id);
      this.toast('Clipe manual criado.', 'success');
    } catch (err) {
      this.toast(err.message, 'error');
    }
  }

  async patchClip(clipId, patch, { silent = false } = {}) {
    if (!this.activeProject || !clipId) return;
    try {
      const res = await fetch(
        `/api/projects/${encodeURIComponent(this.activeProject.id)}/clips/${encodeURIComponent(clipId)}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(patch)
        }
      );
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Falha ao atualizar clipe');

      const updated = data.clip || data;
      const idx = (this.activeProject.clips || []).findIndex((c) => c.id === clipId);
      if (idx >= 0 && updated?.id) {
        this.activeProject.clips[idx] = updated;
      }
      this.timeline.setState({ clips: this.activeProject.clips || [] });
      this.renderClipList();
      if (clipId === this.selectedClipId) {
        this.inspector.setClip({
          projectId: this.activeProject.id,
          vodDuration: this._getVodDuration(),
          clip: this._findClip(clipId)
        });
        this._updateFramingOverlay();
      }
      this._updateBatchBar();
      if (!silent) this.toast('Alterações do clipe salvas.', 'success');
    } catch (err) {
      this.toast(err.message, 'error');
    }
  }

  async deleteClip(clipId) {
    if (!this.activeProject || !clipId) return;
    try {
      const res = await fetch(
        `/api/projects/${encodeURIComponent(this.activeProject.id)}/clips/${encodeURIComponent(clipId)}`,
        { method: 'DELETE' }
      );
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        throw new Error(d.error || 'Erro ao excluir clipe');
      }
      this.toast('Clipe removido.', 'info');
      await this.loadProject(this.activeProject.id);
    } catch (err) {
      this.toast(err.message, 'error');
    }
  }

  async exportClip(clipId) {
    if (!this.activeProject || !clipId) return;
    this.inspector.setExportProgress('Iniciando renderização FFmpeg...');
    this.toast('Exportando clipe para MP4...', 'info');

    try {
      const res = await fetch(
        `/api/projects/${encodeURIComponent(this.activeProject.id)}/clips/${encodeURIComponent(clipId)}/export`,
        { method: 'POST' }
      );
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Falha na exportação do clipe');
      this.inspector.setExportProgress('');
      await this.loadProject(this.activeProject.id);
      this.toast('MP4 exportado e pronto para download.', 'success');
    } catch (err) {
      this.inspector.setExportProgress('');
      this.toast(err.message, 'error');
    }
  }

  async toggleSelectAllClips() {
    const clips = this.activeProject?.clips || [];
    if (!clips.length) return;
    const allSelected = clips.every((c) => c.selected);
    const nextVal = !allSelected;
    await Promise.all(
      clips.map((c) => this.patchClip(c.id, { selected: nextVal }, { silent: true }))
    );
    this._updateBatchBar();
  }

  _updateBatchBar() {
    const clips = this.activeProject?.clips || [];
    const selected = clips.filter((c) => c.selected);
    this.elBatchCount.textContent = `${selected.length} ${selected.length === 1 ? 'clipe selecionado' : 'clipes selecionados'}`;
    this.elExportBatchBtn.disabled = selected.length === 0;
  }

  async exportBatch() {
    if (!this.activeProject) return;
    const selectedIds = (this.activeProject.clips || []).filter((c) => c.selected).map((c) => c.id);
    if (!selectedIds.length) return;

    this.elExportBatchBtn.disabled = true;
    this.elBatchProgWrap.classList.remove('hidden');
    this.elBatchProgBar.style.width = '5%';
    this.elBatchProgPct.textContent = '5%';
    this.elBatchStatus.textContent = `Exportando ${selectedIds.length} clipes em lote...`;

    try {
      const res = await fetch(
        `/api/projects/${encodeURIComponent(this.activeProject.id)}/export-batch`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ clipIds: selectedIds })
        }
      );
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Erro na exportação em lote');
      this.elBatchProgBar.style.width = '100%';
      this.elBatchProgPct.textContent = '100%';
      this.elBatchStatus.textContent = `Lote concluído: ${(data.exports || []).length} arquivos gerados.`;
      await this.loadProject(this.activeProject.id);
      this.toast('Exportação em lote concluída!', 'success');
    } catch (err) {
      this.elBatchStatus.textContent = err.message;
      this.toast(err.message, 'error');
    } finally {
      this._updateBatchBar();
      setTimeout(() => this.elBatchProgWrap.classList.add('hidden'), 2500);
    }
  }

  _updateFramingOverlay() {
    const show = this.preview916 && Boolean(this.activeProject?.source?.filePath);
    this.elFramingOverlay.classList.toggle('hidden', !show);
    if (!show) return;

    const clip = this._findClip(this.selectedClipId);
    const preset = clip?.exportPreset || 'split-cam';
    const camRegion = clip?.camRegion || 'top-right';
    const customBox = clip?.customCamBox || { x: 0.72, y: 0.04, w: 0.24, h: 0.24 };

    // Gameplay framing preview reflecting cropZoom (1.0x = 100% width, higher = narrower center crop)
    if (preset === 'original-16x9' || preset === 'blur-bg') {
      this.elOverlayGameplay.style.left = '0%';
      this.elOverlayGameplay.style.top = '0%';
      this.elOverlayGameplay.style.width = '100%';
      this.elOverlayGameplay.style.height = '100%';
      this.elOverlayCam.classList.add('hidden');
      return;
    }

    const defaultZoom = preset === 'crop-center' ? 1.6 : 1.2;
    const zoom = Math.min(3.5, Math.max(1.0, Number(clip?.cropZoom) || defaultZoom));
    const widthPct = Math.min(100, 100 / zoom);
    const leftPct = (100 - widthPct) / 2;

    this.elOverlayGameplay.style.left = `${leftPct.toFixed(1)}%`;
    this.elOverlayGameplay.style.top = '0%';
    this.elOverlayGameplay.style.width = `${widthPct.toFixed(1)}%`;
    this.elOverlayGameplay.style.height = '100%';

    if (preset !== 'split-cam') {
      this.elOverlayCam.classList.add('hidden');
      return;
    }

    this.elOverlayCam.classList.remove('hidden');
    let box = { x: 0.73, y: 0.04, w: 0.24, h: 0.27 };
    if (camRegion === 'top-left') box = { x: 0.03, y: 0.04, w: 0.24, h: 0.27 };
    else if (camRegion === 'bottom-left') box = { x: 0.03, y: 0.69, w: 0.24, h: 0.27 };
    else if (camRegion === 'bottom-right') box = { x: 0.73, y: 0.69, w: 0.24, h: 0.27 };
    else if (camRegion === 'custom') box = customBox;

    this.elOverlayCam.style.left = `${(box.x * 100).toFixed(1)}%`;
    this.elOverlayCam.style.top = `${(box.y * 100).toFixed(1)}%`;
    this.elOverlayCam.style.width = `${(box.w * 100).toFixed(1)}%`;
    this.elOverlayCam.style.height = `${(box.h * 100).toFixed(1)}%`;
  }

  openExportPreview(projectId, exp) {
    const src = `/api/projects/${encodeURIComponent(projectId)}/exports/${encodeURIComponent(exp.id)}/download`;
    this.elExportPreviewRoot.innerHTML = `
      <div class="modal-backdrop" id="exp-preview-backdrop" role="dialog" aria-modal="true">
        <div class="modal-dialog" style="max-width:480px;">
          <div class="modal-header">
            <h2 class="modal-title">${escapeHtml(exp.fileName || 'Prévia do MP4')}</h2>
            <button type="button" class="btn btn-ghost btn-sm" id="exp-preview-close">✕</button>
          </div>
          <div class="modal-body" style="align-items:center;">
            <video class="export-preview-video" src="${src}?inline=1" controls autoplay playsinline></video>
          </div>
          <div class="modal-footer">
            <a class="btn btn-cyan" href="${src}" download>Baixar MP4</a>
            <button type="button" class="btn btn-secondary" id="exp-preview-done">Fechar</button>
          </div>
        </div>
      </div>
    `;
    const close = () => {
      this.elExportPreviewRoot.innerHTML = '';
    };
    this.elExportPreviewRoot.querySelector('#exp-preview-close')?.addEventListener('click', close);
    this.elExportPreviewRoot.querySelector('#exp-preview-done')?.addEventListener('click', close);
    this.elExportPreviewRoot.querySelector('#exp-preview-backdrop')?.addEventListener('click', (e) => {
      if (e.target.id === 'exp-preview-backdrop') close();
    });
  }

  toast(message, type = 'info') {
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.textContent = message;
    this.elToastContainer.appendChild(el);
    setTimeout(() => {
      el.remove();
    }, 4500);
  }
}

const app = new VodStudioApp();
app.init();
