function escapeHtml(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export class SettingsModal {
  constructor({ mountEl, onSettingsSaved, onToast }) {
    this.mountEl = mountEl;
    this.onSettingsSaved = onSettingsSaved || (() => {});
    this.onToast = onToast || (() => {});
    this.settings = {};
    this.ollamaModels = [];
    this.isOpen = false;
  }

  async open(currentSettings = {}) {
    this.settings = { ...currentSettings };
    this.isOpen = true;
    this.render();
    await this._refreshSettingsAndOllama();
  }

  close() {
    this.isOpen = false;
    this.mountEl.innerHTML = '';
  }

  async _refreshSettingsAndOllama() {
    try {
      const res = await fetch('/api/settings');
      if (res.ok) {
        const data = await res.json();
        this.settings = data.settings || data;
      }
    } catch {
      // keep existing settings
    }
    await this._loadOllamaModels();
    if (this.isOpen) this.render();
  }

  async _loadOllamaModels() {
    try {
      const urlParam = this.settings.ollamaUrl
        ? `?url=${encodeURIComponent(this.settings.ollamaUrl)}`
        : '';
      const res = await fetch(`/api/providers/ollama/models${urlParam}`);
      if (res.ok) {
        const data = await res.json();
        this.ollamaModels = Array.isArray(data) ? data : data.models || [];
      }
    } catch {
      this.ollamaModels = [];
    }
  }

  render() {
    if (!this.isOpen) return;
    const s = this.settings || {};
    const provider = s.aiProvider || s.provider || 'heuristic';
    const ollamaUrl = s.ollamaUrl || 'http://127.0.0.1:11434';
    const ollamaModel = s.ollamaModel || this.ollamaModels[0] || '';
    const geminiModel = s.geminiModel || 'gemini-2.0-flash';
    const whisperModel = s.whisperModel || 'small';
    const whisperLanguage = s.whisperLanguage || 'pt';
    const useVision = Boolean(s.geminiUseVision ?? s.useVision);
    const hasGeminiKey = Boolean(s.hasGeminiKey || s.geminiApiKey);
    const maskedKey = typeof s.geminiApiKey === 'string' && s.geminiApiKey.startsWith('*')
      ? s.geminiApiKey
      : hasGeminiKey
        ? 'Configurada'
        : 'Não configurada';

    const modelOptions = Array.from(
      new Set([ollamaModel, ...this.ollamaModels].filter(Boolean))
    );

    this.mountEl.innerHTML = `
      <div class="modal-backdrop" id="settings-modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="settings-modal-title">
        <div class="modal-dialog" style="max-width:560px;">
          <div class="modal-header">
            <h2 id="settings-modal-title" class="modal-title">Configurar IA e Transcrição</h2>
            <button type="button" class="btn btn-ghost btn-sm" id="settings-close-btn" aria-label="Fechar">✕</button>
          </div>

          <div class="modal-body">
            <div class="inspector-section">
              <h3 class="inspector-section-title">Motor de Análise de Highlights</h3>
              <div class="form-field">
                <label for="set-provider">Provedor Principal</label>
                <select id="set-provider" class="select-input">
                  <option value="heuristic" ${provider === 'heuristic' ? 'selected' : ''}>Heurístico Local (Rápido, sem API externa)</option>
                  <option value="ollama" ${provider === 'ollama' ? 'selected' : ''}>Ollama Local (LLM na máquina)</option>
                  <option value="gemini" ${provider === 'gemini' ? 'selected' : ''}>Google Gemini API</option>
                </select>
              </div>
            </div>

            <div class="inspector-section" id="set-ollama-section">
              <div style="display:flex; align-items:center; justify-content:space-between;">
                <h3 class="inspector-section-title">Ollama Local</h3>
                <button type="button" id="set-refresh-ollama" class="btn btn-ghost btn-xs">Atualizar Modelos</button>
              </div>
              <div class="form-field">
                <label for="set-ollama-url">URL do Ollama</label>
                <input id="set-ollama-url" type="text" class="text-input mono-text" value="${escapeHtml(ollamaUrl)}" />
              </div>
              <div class="form-field">
                <label for="set-ollama-model">Modelo Ollama (${this.ollamaModels.length} encontrados)</label>
                <select id="set-ollama-model" class="select-input">
                  ${
                    modelOptions.length
                      ? modelOptions
                          .map(
                            (m) =>
                              `<option value="${escapeHtml(m)}" ${m === ollamaModel ? 'selected' : ''}>${escapeHtml(m)}</option>`
                          )
                          .join('')
                      : '<option value="">Nenhum modelo Ollama detectado</option>'
                  }
                </select>
              </div>
            </div>

            <div class="inspector-section" id="set-gemini-section">
              <h3 class="inspector-section-title">Google Gemini</h3>
              <div class="form-field">
                <label for="set-gemini-key">API Key do Gemini (Status: ${escapeHtml(maskedKey)})</label>
                <input id="set-gemini-key" type="password" class="text-input mono-text" placeholder="Cole sua chave AIza... (deixe vazio para manter a atual)" />
              </div>
              <div class="form-grid-2">
                <div class="form-field">
                  <label for="set-gemini-model">Modelo Gemini</label>
                  <select id="set-gemini-model" class="select-input">
                    <option value="gemini-2.0-flash" ${geminiModel === 'gemini-2.0-flash' ? 'selected' : ''}>gemini-2.0-flash</option>
                    <option value="gemini-2.5-flash" ${geminiModel === 'gemini-2.5-flash' ? 'selected' : ''}>gemini-2.5-flash</option>
                    <option value="gemini-1.5-flash" ${geminiModel === 'gemini-1.5-flash' ? 'selected' : ''}>gemini-1.5-flash</option>
                    <option value="gemini-1.5-pro" ${geminiModel === 'gemini-1.5-pro' ? 'selected' : ''}>gemini-1.5-pro</option>
                  </select>
                </div>
                <div class="form-field" style="justify-content:flex-end;">
                  <label class="checkbox-inline" style="height:32px;">
                    <input id="set-use-vision" type="checkbox" ${useVision ? 'checked' : ''} />
                    <span>Usar Visão (Keyframes)</span>
                  </label>
                </div>
              </div>
            </div>

            <div class="inspector-section">
              <h3 class="inspector-section-title">Transcrição (Faster-Whisper CPU int8)</h3>
              <div class="form-grid-2">
                <div class="form-field">
                  <label for="set-whisper-model">Modelo Whisper</label>
                  <select id="set-whisper-model" class="select-input">
                    <option value="tiny" ${whisperModel === 'tiny' ? 'selected' : ''}>tiny (mais rápido)</option>
                    <option value="base" ${whisperModel === 'base' ? 'selected' : ''}>base (equilibrado)</option>
                    <option value="small" ${whisperModel === 'small' ? 'selected' : ''}>small (melhor PT-BR)</option>
                    <option value="medium" ${whisperModel === 'medium' ? 'selected' : ''}>medium (alta precisão)</option>
                  </select>
                </div>
                <div class="form-field">
                  <label for="set-whisper-lang">Idioma</label>
                  <select id="set-whisper-lang" class="select-input">
                    <option value="pt" ${whisperLanguage === 'pt' ? 'selected' : ''}>Português (pt)</option>
                    <option value="en" ${whisperLanguage === 'en' ? 'selected' : ''}>Inglês (en)</option>
                  </select>
                </div>
              </div>
            </div>
          </div>

          <div class="modal-footer">
            <button type="button" class="btn btn-secondary" id="settings-cancel-btn">Cancelar</button>
            <button type="button" class="btn btn-primary" id="settings-save-btn">Salvar Configurações</button>
          </div>
        </div>
      </div>
    `;

    this.mountEl.querySelector('#settings-close-btn')?.addEventListener('click', () => this.close());
    this.mountEl.querySelector('#settings-cancel-btn')?.addEventListener('click', () => this.close());
    this.mountEl.querySelector('#settings-modal-backdrop')?.addEventListener('click', (e) => {
      if (e.target.id === 'settings-modal-backdrop') this.close();
    });

    this.mountEl.querySelector('#set-refresh-ollama')?.addEventListener('click', async () => {
      this.settings.ollamaUrl =
        this.mountEl.querySelector('#set-ollama-url')?.value.trim() || 'http://127.0.0.1:11434';
      await this._loadOllamaModels();
      this.render();
      this.onToast(`Modelos Ollama atualizados (${this.ollamaModels.length}).`, 'info');
    });

    this.mountEl.querySelector('#settings-save-btn')?.addEventListener('click', () => this._save());
  }

  async _save() {
    const provider = this.mountEl.querySelector('#set-provider')?.value || 'heuristic';
    const ollamaUrl =
      this.mountEl.querySelector('#set-ollama-url')?.value.trim() || 'http://127.0.0.1:11434';
    const ollamaModel = this.mountEl.querySelector('#set-ollama-model')?.value || '';
    const geminiKeyInput = this.mountEl.querySelector('#set-gemini-key')?.value.trim() || '';
    const geminiModel = this.mountEl.querySelector('#set-gemini-model')?.value || 'gemini-2.0-flash';
    const useVision = Boolean(this.mountEl.querySelector('#set-use-vision')?.checked);
    const whisperModel = this.mountEl.querySelector('#set-whisper-model')?.value || 'small';
    const whisperLanguage = this.mountEl.querySelector('#set-whisper-lang')?.value || 'pt';

    const payload = {
      aiProvider: provider,
      ollamaUrl,
      ollamaModel,
      geminiModel,
      geminiUseVision: useVision,
      whisperModel,
      whisperLanguage
    };
    if (geminiKeyInput) {
      payload.geminiApiKey = geminiKeyInput;
    }

    const saveBtn = this.mountEl.querySelector('#settings-save-btn');
    if (saveBtn) saveBtn.disabled = true;

    try {
      const res = await fetch('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Erro ao salvar configurações');
      const saved = data.settings || data;
      this.settings = saved;
      this.onToast('Configurações de IA salvas.', 'success');
      this.close();
      this.onSettingsSaved(saved);
    } catch (err) {
      this.onToast(err.message, 'error');
    } finally {
      if (saveBtn) saveBtn.disabled = false;
    }
  }
}
