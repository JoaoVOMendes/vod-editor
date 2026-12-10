function escapeHtml(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export class VodLoaderModal {
  constructor({ mountEl, onProjectCreated, onToast }) {
    this.mountEl = mountEl;
    this.onProjectCreated = onProjectCreated;
    this.onToast = onToast || (() => {});
    this.activeTab = 'local';
    this.browsePath = '';
    this.browseData = null;
    this.isOpen = false;
  }

  open(defaultTab = 'local') {
    this.activeTab = defaultTab;
    this.isOpen = true;
    this.render();
    if (this.activeTab === 'local') {
      this._loadBrowse(this.browsePath);
    }
  }

  close() {
    this.isOpen = false;
    this.mountEl.innerHTML = '';
  }

  render() {
    if (!this.isOpen) return;
    this.mountEl.innerHTML = `
      <div class="modal-backdrop" id="vod-loader-backdrop" role="dialog" aria-modal="true" aria-labelledby="vod-loader-title">
        <div class="modal-dialog">
          <div class="modal-header">
            <h2 id="vod-loader-title" class="modal-title">Carregar Novo VOD</h2>
            <button type="button" class="btn btn-ghost btn-sm" id="vod-loader-close" aria-label="Fechar">✕</button>
          </div>

          <div class="modal-body">
            <div class="modal-tabs" role="tablist">
              <button type="button" class="modal-tab ${this.activeTab === 'local' ? 'active' : ''}" data-tab="local">Arquivo Local</button>
              <button type="button" class="modal-tab ${this.activeTab === 'url' ? 'active' : ''}" data-tab="url">Link Twitch / YouTube</button>
              <button type="button" class="modal-tab ${this.activeTab === 'upload' ? 'active' : ''}" data-tab="upload">Upload Direto</button>
              <button type="button" class="modal-tab ${this.activeTab === 'demo' ? 'active' : ''}" data-tab="demo">VOD Demo 2m30s</button>
            </div>

            <div id="vod-loader-tab-body"></div>
            <div id="vod-loader-feedback" class="mono-muted hidden"></div>
          </div>
        </div>
      </div>
    `;

    this.mountEl.querySelector('#vod-loader-close')?.addEventListener('click', () => this.close());
    this.mountEl.querySelector('#vod-loader-backdrop')?.addEventListener('click', (e) => {
      if (e.target.id === 'vod-loader-backdrop') this.close();
    });

    this.mountEl.querySelectorAll('.modal-tab').forEach((tabBtn) => {
      tabBtn.addEventListener('click', () => {
        this.activeTab = tabBtn.dataset.tab;
        this.render();
        if (this.activeTab === 'local') {
          this._loadBrowse(this.browsePath);
        }
      });
    });

    this._renderTabBody();
  }

  _setFeedback(msg, isError = false) {
    const el = this.mountEl.querySelector('#vod-loader-feedback');
    if (!el) return;
    el.textContent = msg || '';
    el.style.color = isError ? 'var(--accent-red)' : 'var(--accent-cyan)';
    el.classList.toggle('hidden', !msg);
  }

  _renderTabBody() {
    const body = this.mountEl.querySelector('#vod-loader-tab-body');
    if (!body) return;

    if (this.activeTab === 'local') {
      body.innerHTML = `
        <div class="form-field">
          <label for="local-title-input">Título do Projeto (opcional)</label>
          <input id="local-title-input" type="text" class="text-input" placeholder="Ex: Live Ranked #42" />
        </div>

        <div class="form-field">
          <label for="local-file-input">Caminho do Vídeo no Servidor / Disco</label>
          <input id="local-file-input" type="text" class="text-input mono-text" placeholder="E:\\Videos\\stream.mp4" />
        </div>

        <div class="form-field">
          <label for="local-sub-input">Arquivo de Legenda .srt / .vtt (opcional)</label>
          <input id="local-sub-input" type="text" class="text-input mono-text" placeholder="E:\\Videos\\stream.srt" />
        </div>

        <div class="fs-browser">
          <div class="fs-browser-bar">
            <button type="button" class="btn btn-secondary btn-xs" id="fs-up-btn">↑ Subir</button>
            <button type="button" class="btn btn-secondary btn-xs" id="fs-roots-btn">Unidades</button>
            <input id="fs-path-input" type="text" class="text-input mono-text" style="flex:1; height:26px;" value="${escapeHtml(this.browsePath)}" placeholder="Navegar pasta..." />
            <button type="button" class="btn btn-secondary btn-xs" id="fs-go-btn">Abrir</button>
          </div>
          <div id="fs-list" class="fs-browser-list">
            <div class="empty-state" style="padding:12px;">Carregando pastas...</div>
          </div>
        </div>

        <div style="display:flex; justify-content:flex-end; gap:8px; margin-top:4px;">
          <button type="button" class="btn btn-primary" id="btn-submit-local">Abrir VOD Local</button>
        </div>
      `;

      body.querySelector('#fs-roots-btn')?.addEventListener('click', () => this._loadBrowse(''));
      body.querySelector('#fs-go-btn')?.addEventListener('click', () => {
        const val = body.querySelector('#fs-path-input')?.value.trim() || '';
        this._loadBrowse(val);
      });
      body.querySelector('#fs-up-btn')?.addEventListener('click', () => {
        const parent = this.browseData?.parent ?? this.browseData?.parentPath ?? '';
        this._loadBrowse(parent);
      });
      body.querySelector('#btn-submit-local')?.addEventListener('click', () => this._submitLocal());
      return;
    }

    if (this.activeTab === 'url') {
      body.innerHTML = `
        <div class="form-field">
          <label for="url-title-input">Título do Projeto (opcional)</label>
          <input id="url-title-input" type="text" class="text-input" placeholder="Ex: VOD Campeonato" />
        </div>
        <div class="form-field">
          <label for="url-vod-input">Link da Twitch, YouTube ou URL de Vídeo</label>
          <input id="url-vod-input" type="url" class="text-input" placeholder="https://www.twitch.tv/videos/... ou https://youtube.com/watch?v=..." />
        </div>
        <p class="mono-muted" style="margin:0;">O download via yt-dlp captura vídeo e legendas automáticas quando disponíveis.</p>
        <div style="display:flex; justify-content:flex-end; margin-top:4px;">
          <button type="button" class="btn btn-primary" id="btn-submit-url">Baixar e Criar Projeto</button>
        </div>
      `;
      body.querySelector('#btn-submit-url')?.addEventListener('click', () => this._submitUrl());
      return;
    }

    if (this.activeTab === 'upload') {
      body.innerHTML = `
        <div class="form-field">
          <label for="upload-title-input">Título do Projeto (opcional)</label>
          <input id="upload-title-input" type="text" class="text-input" placeholder="Ex: Highlight Gameplay" />
        </div>
        <div class="form-field">
          <label for="upload-file-input">Selecionar Arquivo de Vídeo (.mp4, .mkv, .mov, .webm)</label>
          <input id="upload-file-input" type="file" accept="video/*,.mkv,.mp4,.mov,.webm,.flv,.ts" class="text-input" style="padding-top:5px;" />
        </div>
        <div id="upload-progress-wrap" class="batch-progress-wrap hidden">
          <div class="progress-track" style="flex:1;">
            <div id="upload-progress-bar" class="progress-fill progress-cyan" style="width:0%"></div>
          </div>
          <span id="upload-progress-pct" class="mono-text">0%</span>
        </div>
        <div style="display:flex; justify-content:flex-end; margin-top:4px;">
          <button type="button" class="btn btn-primary" id="btn-submit-upload">Enviar Vídeo</button>
        </div>
      `;
      body.querySelector('#btn-submit-upload')?.addEventListener('click', () => this._submitUpload());
      return;
    }

    if (this.activeTab === 'demo') {
      body.innerHTML = `
        <div class="demo-card">
          <h3 style="margin:0 0 8px 0; font-size:14px;">Gerar VOD Demo Sintético (2m30s)</h3>
          <p style="margin:0 0 12px 0; color:var(--text-secondary); font-size:12px;">
            Gera um MP4 1280x720@30fps com picos de áudio em ~35s, ~85s e ~125s e transcrição em PT-BR pronta para testar detecção de kills, mortes, falas engraçadas e exportação 9:16.
          </p>
          <div class="form-field" style="margin-bottom:12px;">
            <label for="demo-title-input">Título do Projeto Demo</label>
            <input id="demo-title-input" type="text" class="text-input" value="VOD Demo Studio (2m30s)" />
          </div>
          <button type="button" class="btn btn-amber" id="btn-submit-demo">Gerar VOD Demo Agora</button>
        </div>
      `;
      body.querySelector('#btn-submit-demo')?.addEventListener('click', () => this._submitDemo());
    }
  }

  async _loadBrowse(dirPath = '') {
    const listEl = this.mountEl.querySelector('#fs-list');
    const pathEl = this.mountEl.querySelector('#fs-path-input');
    if (!listEl) return;
    listEl.innerHTML = '<div class="empty-state" style="padding:12px;">Listando diretório...</div>';

    try {
      const qs = dirPath ? `?path=${encodeURIComponent(dirPath)}` : '';
      const res = await fetch(`/api/fs/browse${qs}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Falha ao navegar diretório');

      this.browseData = data;
      this.browsePath = data.currentPath ?? data.path ?? dirPath;
      if (pathEl) pathEl.value = this.browsePath;

      const entries = data.entries || data.items || [];
      if (!entries.length) {
        listEl.innerHTML = '<div class="empty-state" style="padding:12px;">Pasta vazia ou sem vídeos compatíveis.</div>';
        return;
      }

      listEl.innerHTML = entries
        .map((item) => {
          const isDir = item.type === 'dir' || item.type === 'directory' || item.type === 'drive' || item.isDirectory;
          const isSub = item.type === 'subtitle' || /\.(srt|vtt)$/i.test(item.name || item.path || '');
          const badge = isDir ? 'PASTA' : isSub ? 'LEGENDA' : 'VÍDEO';
          const icon = isDir ? '📁' : isSub ? '💬' : '🎬';
          return `
            <div class="fs-entry" data-path="${escapeHtml(item.path)}" data-kind="${isDir ? 'dir' : isSub ? 'sub' : 'video'}">
              <span class="fs-entry-name">${icon} ${escapeHtml(item.name || item.path)}</span>
              <span class="fs-entry-badge">${badge}</span>
            </div>
          `;
        })
        .join('');

      listEl.querySelectorAll('.fs-entry').forEach((row) => {
        row.addEventListener('click', () => {
          const p = row.dataset.path;
          const kind = row.dataset.kind;
          if (kind === 'dir') {
            this._loadBrowse(p);
          } else if (kind === 'sub') {
            const subInput = this.mountEl.querySelector('#local-sub-input');
            if (subInput) subInput.value = p;
          } else {
            const fileInput = this.mountEl.querySelector('#local-file-input');
            if (fileInput) fileInput.value = p;
          }
        });
      });
    } catch (err) {
      listEl.innerHTML = `<div class="empty-state" style="padding:12px; color:var(--accent-red);">${escapeHtml(err.message)}</div>`;
    }
  }

  async _submitLocal() {
    const filePath = this.mountEl.querySelector('#local-file-input')?.value.trim();
    const subtitlePath = this.mountEl.querySelector('#local-sub-input')?.value.trim() || undefined;
    const title = this.mountEl.querySelector('#local-title-input')?.value.trim() || undefined;
    if (!filePath) {
      this._setFeedback('Informe o caminho do arquivo de vídeo local.', true);
      return;
    }

    const btn = this.mountEl.querySelector('#btn-submit-local');
    if (btn) btn.disabled = true;
    this._setFeedback('Analisando metadados do arquivo local via FFprobe...');

    try {
      const res = await fetch('/api/projects/local', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filePath, title, subtitlePath })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Erro ao carregar arquivo local');
      const project = data.project || data;
      this.onToast('VOD local carregado com sucesso.', 'success');
      this.close();
      await this.onProjectCreated(project);
    } catch (err) {
      this._setFeedback(err.message, true);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async _submitUrl() {
    const url = this.mountEl.querySelector('#url-vod-input')?.value.trim();
    const title = this.mountEl.querySelector('#url-title-input')?.value.trim() || undefined;
    if (!url) {
      this._setFeedback('Cole uma URL válida da Twitch ou YouTube.', true);
      return;
    }

    const btn = this.mountEl.querySelector('#btn-submit-url');
    if (btn) btn.disabled = true;
    this._setFeedback('Iniciando download do VOD via yt-dlp...');

    try {
      const res = await fetch('/api/projects/url', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url, title })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Falha ao iniciar download por URL');
      const project = data.project || data;
      this.onToast('Projeto criado. Acompanhe o progresso do download.', 'info');
      this.close();
      await this.onProjectCreated(project);
    } catch (err) {
      this._setFeedback(err.message, true);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  _submitUpload() {
    const fileInput = this.mountEl.querySelector('#upload-file-input');
    const file = fileInput?.files?.[0];
    const title = this.mountEl.querySelector('#upload-title-input')?.value.trim() || '';
    if (!file) {
      this._setFeedback('Selecione um arquivo de vídeo para enviar.', true);
      return;
    }

    const btn = this.mountEl.querySelector('#btn-submit-upload');
    const progWrap = this.mountEl.querySelector('#upload-progress-wrap');
    const progBar = this.mountEl.querySelector('#upload-progress-bar');
    const progPct = this.mountEl.querySelector('#upload-progress-pct');

    if (btn) btn.disabled = true;
    progWrap?.classList.remove('hidden');
    this._setFeedback('Enviando arquivo em fluxo direto para o servidor...');

    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/projects/upload', true);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.setRequestHeader('x-filename', encodeURIComponent(file.name));
    if (title) xhr.setRequestHeader('x-title', encodeURIComponent(title));

    xhr.upload.addEventListener('progress', (e) => {
      if (!e.lengthComputable) return;
      const pct = Math.round((e.loaded / e.total) * 100);
      if (progBar) progBar.style.width = `${pct}%`;
      if (progPct) progPct.textContent = `${pct}%`;
    });

    xhr.onload = async () => {
      if (btn) btn.disabled = false;
      try {
        const data = JSON.parse(xhr.responseText || '{}');
        if (xhr.status < 200 || xhr.status >= 300) {
          throw new Error(data.error || `Falha no upload (${xhr.status})`);
        }
        const project = data.project || data;
        this.onToast('Upload concluído com sucesso.', 'success');
        this.close();
        await this.onProjectCreated(project);
      } catch (err) {
        this._setFeedback(err.message, true);
      }
    };

    xhr.onerror = () => {
      if (btn) btn.disabled = false;
      this._setFeedback('Erro de rede durante o upload.', true);
    };

    xhr.send(file);
  }

  async _submitDemo() {
    const title = this.mountEl.querySelector('#demo-title-input')?.value.trim() || 'VOD Demo Studio';
    const btn = this.mountEl.querySelector('#btn-submit-demo');
    if (btn) btn.disabled = true;
    this._setFeedback('Gerando vídeo sintético 1280x720 + áudio + transcrição PT-BR...');

    try {
      const res = await fetch('/api/projects/demo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title, durationSec: 150 })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Erro ao gerar VOD Demo');
      const project = data.project || data;
      this.onToast('VOD Demo gerado com sucesso.', 'success');
      this.close();
      await this.onProjectCreated(project);
    } catch (err) {
      this._setFeedback(err.message, true);
    } finally {
      if (btn) btn.disabled = false;
    }
  }
}
