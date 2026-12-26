(() => {
  const STREAM_POLL_MS = 250;
  const IDLE_POLL_MS = 1500;
  const HIDDEN_POLL_MS = 8000;
  const HEALTH_MS = 15000;
  const HEALTH_STARTING_MS = 1200;

  const $ = (id) => document.getElementById(id);
  const rawSearch =
    (typeof window.__ANTIGRAVITY_SIDECAR_SEARCH__ === 'string' &&
      window.__ANTIGRAVITY_SIDECAR_SEARCH__) ||
    location.search;
  const params = new URLSearchParams(rawSearch);

  const currentConv = () =>
    window.sidecar?.conversationId || params.get('conversationId') || '';

  const sidecarFetch = (url, init) => {
    const f = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
    return f(url, init);
  };

  // ---------- theme sync ----------
  function syncScheme() {
    const probe = document.createElement('span');
    probe.style.cssText = 'position:absolute;visibility:hidden;color:var(--background, #141517)';
    document.documentElement.appendChild(probe);
    const c = getComputedStyle(probe).color;
    probe.remove();
    const nums = (c.match(/[\d.]+/g) || []).map(Number);
    if (nums.length < 3) return;
    const scale = c.startsWith('color(') ? 1 : 255;
    const [r, g, b] = nums.slice(0, 3).map((v) => v / scale);
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const theme = lum < 0.5 ? 'dark' : 'light';
    if (document.documentElement.dataset.theme !== theme) {
      document.documentElement.dataset.theme = theme;
    }
  }
  syncScheme();
  new MutationObserver(syncScheme).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['style'],
  });

  // ---------- state ----------
  const state = {
    etag: '',
    steps: [],
    config: null,
    health: null,
    inFlight: false,
    queueSize: 0,
    newestFirst: true,
    expandedOriginal: new Set(),
    settingsOpen: false,
    localDirty: false,
    apiDirty: false,
    glossaryDirty: false,
    defaultArgsEditing: false,
    pollTimer: null,
    healthTimer: null,
  };

  // ---------- safe formatting ----------
  const esc = (s) =>
    String(s ?? '').replace(/[&<>"']/g, (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
    );

  function renderRichText(text) {
    const safe = esc(text);
    const paragraphs = safe.split(/\n{2,}/);
    return paragraphs
      .map((para) => {
        const withInlineCode = para.replace(/`([^`\n]+)`/g, '<code>$1</code>');
        const withBreaks = withInlineCode.replace(/\n/g, '<br>');
        return `<p>${withBreaks}</p>`;
      })
      .join('');
  }

  function shortModelName(model) {
    if (!model) return '';
    const part = model.includes('/') ? model.split('/').pop() : model;
    return part.length > 20 ? `${part.slice(0, 18)}…` : part;
  }

  const timeFmt = new Intl.DateTimeFormat(undefined, {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });

  function fmtTime(iso) {
    if (!iso) return '';
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return '';
    return timeFmt.format(new Date(ms));
  }

  function setMsg(el, text, cls = '') {
    el.className = `settings-msg${cls ? ` ${cls}` : ''}`;
    el.textContent = text;
  }

  function pathBasename(p) {
    if (!p) return '';
    const trimmed = String(p).replace(/[\\/]+$/, '');
    const idx = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
    return idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
  }

  // ---------- dual-mode UI rendering ----------
  function renderModeTabs(mode) {
    const isLocal = mode !== 'api';
    $('tab-local').setAttribute('aria-selected', String(isLocal));
    $('tab-api').setAttribute('aria-selected', String(!isLocal));
    $('panel-local').classList.toggle('hidden', !isLocal);
    $('panel-api').classList.toggle('hidden', isLocal);
    $('btn-server-toggle').classList.toggle('hidden', !isLocal);
  }

  function renderStatusBadge(health) {
    state.health = health;
    const providerMode = health.providerMode || state.config?.providerMode || 'local';
    renderModeTabs(providerMode);

    const badge = $('status-badge');
    const text = $('status-text');
    const btn = $('btn-server-toggle');
    const localApply = $('btn-local-apply');
    const localMsg = $('local-msg');
    const managed = health.managed || {};
    const localRunning = managed.state === 'running' || managed.state === 'starting';

    // Show background local server warning in API mode
    $('local-bg-notice').classList.toggle('hidden', !(providerMode === 'api' && localRunning));

    if (providerMode === 'api') {
      if (health.serverMode === 'api_online') {
        badge.className = 'badge badge-api';
        badge.title = `外部/云端 API · ${health.activeApiBase}\n模型: ${health.activeModel}`;
        text.textContent = `API · ${shortModelName(health.activeModel) || 'Online'}`;
      } else {
        badge.className = 'badge badge-offline';
        badge.title = `外部/云端 API · ${health.activeApiBase}\n${health.error || '离线'}`;
        text.textContent = 'API · 离线';
      }
    } else {
      const mode = health.serverMode || (health.online ? 'external' : 'offline');
      if (mode === 'starting') {
        badge.className = 'badge badge-starting';
        badge.title = `正在启动: ${managed.modelFile || ''}`;
        text.textContent = '本地 · 启动中…';
        btn.textContent = '启动中…';
        btn.disabled = true;
        btn.className = 'btn btn-sm btn-server is-starting';
        localApply.textContent = '启动中…';
        localApply.disabled = true;
        setMsg(localMsg, `正在加载 ${shortModelName(managed.modelFile)}…`);
      } else if (mode === 'managed') {
        const accelLabel = managed.actualBackend === 'gpu' ? 'GPU' : 'CPU';
        const noteSuffix = managed.fallbackNote ? ` · ${managed.fallbackNote}` : '';
        badge.className = 'badge badge-online';
        badge.title = `本地托管 (${accelLabel}${noteSuffix}) · ${health.activeApiBase}\nPID: ${managed.pid || '-'}\n模型: ${health.activeModel}`;
        text.textContent = `本地 · ${shortModelName(health.activeModel) || 'Online'}`;
        btn.textContent = '停止模型';
        btn.disabled = false;
        btn.title = '停止插件托管的 llama-server 并释放内存';
        btn.className = 'btn btn-sm btn-server is-running';
        localApply.textContent = '应用并切换模型';
        localApply.disabled = false;
        if (!state.localDirty) {
          setMsg(
            localMsg,
            managed.fallbackNote
              ? `运行中 (${accelLabel}) · ${managed.fallbackNote}`
              : `托管运行中 (${accelLabel}) · 127.0.0.1:${managed.port || health.activeApiBase.split(':').pop()}`,
            'is-ok',
          );
        }
      } else if (mode === 'external') {
        badge.className = 'badge badge-online';
        badge.title = `本地外部服务 · ${health.activeApiBase}\n模型: ${health.activeModel}`;
        text.textContent = `外部 · ${shortModelName(health.activeModel) || 'Online'}`;
        btn.textContent = '外部服务';
        btn.disabled = true;
        btn.title = '端口由外部服务提供（插件不会主动关闭外部进程）';
        btn.className = 'btn btn-sm btn-server';
        localApply.textContent = '保存设置';
        localApply.disabled = false;
        if (!state.localDirty) {
          setMsg(localMsg, `检测到外部服务 · ${health.activeApiBase}`, 'is-ok');
        }
      } else {
        badge.className = 'badge badge-offline';
        badge.title = `${health.activeApiBase}\n${health.error || '离线'}`;
        text.textContent = '本地 · 已停止';
        btn.textContent = '启动模型';
        btn.disabled = false;
        btn.title = `启动本地 llama-server (${state.config?.local?.modelFile || '默认模型'})`;
        btn.className = 'btn btn-sm btn-server is-offline';
        localApply.textContent = '保存并启动';
        localApply.disabled = false;
        if (!state.localDirty) {
          setMsg(localMsg, health.error && managed.state === 'error' ? health.error : '未运行（点击启动即可加载）', managed.state === 'error' ? 'is-err' : '');
        }
      }
    }

    // Update OS-aware placeholders & local path verification badges
    const isWin = health.platform === 'win32';
    $('local-llama-dir').placeholder = isWin
      ? '例如 D:\\llama.cpp'
      : '例如 ~/llama.cpp';
    $('local-models-dir').placeholder = isWin
      ? '例如 D:\\llama.cpp\\models'
      : '例如 ~/llama.cpp/models';

    const gpuHint = $('local-gpu-hint');
    const gpus = Array.isArray(health.gpuDevices) ? health.gpuDevices : [];
    if (gpus.length > 0) {
      const top = gpus[0];
      const freeText = Number.isFinite(top.freeMiB) ? ` (${top.freeMiB} MiB 可用)` : '';
      gpuHint.textContent = `GPU: ${top.id}${freeText}`;
      gpuHint.title = gpus.map((d) => `${d.id}: ${d.name}`).join('\n');
      gpuHint.className = 'path-status is-ok';
    } else if (health.localPaths?.llamaBinFound) {
      gpuHint.textContent = '未检测到 GPU（CPU）';
      gpuHint.title = '当前构建为纯 CPU 或未检测到可用 GPU，将自动使用 CPU 模式';
      gpuHint.className = 'path-status';
    } else {
      gpuHint.textContent = '';
      gpuHint.title = '';
      gpuHint.className = 'path-status';
    }

    const ggufs = Array.isArray(health.localGgufs) ? health.localGgufs : [];
    const lp = health.localPaths || null;
    const llamaStatus = $('llama-dir-status');
    const modelsStatus = $('models-dir-status');
    if (lp) {
      if (lp.llamaBinFound) {
        llamaStatus.textContent = `✓ ${pathBasename(lp.llamaBinPath) || 'llama-server'}`;
        llamaStatus.title = lp.llamaBinPath || '';
        llamaStatus.className = 'path-status is-ok';
      } else {
        llamaStatus.textContent = `✕ ${lp.llamaBinError || '未找到'}`;
        llamaStatus.title = lp.llamaDir || '';
        llamaStatus.className = 'path-status is-err';
      }

      if (lp.modelsDirExists && ggufs.length > 0) {
        modelsStatus.textContent = `✓ ${ggufs.length} 个 GGUF`;
        modelsStatus.title = lp.modelsDir || '';
        modelsStatus.className = 'path-status is-ok';
      } else if (lp.modelsDirExists) {
        modelsStatus.textContent = '0 个 GGUF';
        modelsStatus.title = lp.modelsDir || '';
        modelsStatus.className = 'path-status is-err';
      } else {
        modelsStatus.textContent = '✕ 目录不存在';
        modelsStatus.title = lp.modelsDir || '';
        modelsStatus.className = 'path-status is-err';
      }
    }

    // Populate local GGUF dropdown
    const select = $('local-model-file');
    const currentSel = state.localDirty ? select.value : state.config?.local?.modelFile || select.value;
    if (ggufs.length > 0) {
      const optionsHtml = ggufs
        .map(
          (g) =>
            `<option value="${esc(g.file)}">${esc(g.file)} (${g.sizeGiB.toFixed(2)} GiB)</option>`,
        )
        .join('');
      if (select.dataset.sig !== optionsHtml) {
        select.innerHTML = optionsHtml;
        select.dataset.sig = optionsHtml;
      }
      if (currentSel && ggufs.some((g) => g.file === currentSel)) {
        select.value = currentSel;
      }
    } else {
      select.innerHTML = '<option value="">未找到本地 .gguf 模型</option>';
      select.dataset.sig = '';
    }
  }

  function populateProbedModels(models) {
    const datalist = $('api-model-options');
    const select = $('select-probed-model');
    const list = Array.isArray(models) ? models : [];
    datalist.innerHTML = list.map((m) => `<option value="${esc(m)}"></option>`).join('');
    if (list.length > 0) {
      const current = $('input-api-model').value.trim();
      select.innerHTML =
        `<option value="">— 选择探测到的模型 (${list.length}) —</option>` +
        list.map((m) => `<option value="${esc(m)}">${esc(m)}</option>`).join('');
      if (current && list.includes(current)) {
        select.value = current;
      }
      select.classList.remove('hidden');
    } else {
      select.classList.add('hidden');
    }
  }

  function setDefaultArgsEditing(editing) {
    state.defaultArgsEditing = Boolean(editing);
    const editor = $('local-default-args-editor');
    const codeEl = $('local-default-args-code');
    const editBtn = $('btn-edit-default-args');
    const msgEl = $('default-args-msg');
    if (editor) editor.classList.toggle('hidden', !state.defaultArgsEditing);
    if (codeEl) codeEl.classList.toggle('hidden', state.defaultArgsEditing);
    if (editBtn) editBtn.classList.toggle('hidden', state.defaultArgsEditing);
    if (msgEl) setMsg(msgEl, '');
  }

  function updateDefaultArgsTip() {
    const btn = $('btn-toggle-default-args');
    const labelEl = $('local-default-args-label');
    const codeEl = $('local-default-args-code');
    const previews = state.config?.local?.defaultArgsPreview;
    if (!previews) return;
    const mode = $('local-accel-mode').value || state.config?.local?.accelMode || 'auto';
    const customMap = state.config?.local?.customDefaultArgs || {};
    const isCustom = Boolean(customMap[mode]);
    const suffix = isCustom ? '（已自定义）' : '';
    let label;
    let text;
    if (mode === 'gpu') {
      label = `强制 GPU 默认参数${suffix}：`;
      text = previews.gpu || '';
    } else if (mode === 'cpu') {
      label = `仅 CPU 默认参数${suffix}：`;
      text = previews.cpu || '';
    } else {
      label = `自动（GPU 优先）默认参数${suffix}：`;
      if (isCustom) {
        text = customMap.auto;
      } else {
        const lines = [`[全量 GPU] ${previews.auto || ''}`];
        if (previews.autoFit) {
          lines.push(`[GPU+CPU 自动适配] ${previews.autoFit}`);
        }
        text = lines.join('\n');
      }
    }
    if (labelEl) labelEl.textContent = label;
    if (codeEl) codeEl.textContent = text;
    if (btn) btn.title = `${label}\n${text}`;
  }

  function syncSettingsFromConfig(cfg) {
    if (!cfg) return;
    $('toggle-auto').checked = Boolean(cfg.autoTranslate);
    $('check-persist-cache').checked = Boolean(cfg.persistCache);
    renderModeTabs(cfg.providerMode);

    if (!state.localDirty && cfg.local) {
      $('local-llama-dir').value = cfg.local.llamaDir || '';
      $('local-models-dir').value = cfg.local.modelsDir || '';
      $('local-port').value = String(cfg.local.port || 9000);
      $('local-accel-mode').value = cfg.local.accelMode || 'auto';
      $('local-extra-args').value = cfg.local.extraArgs || '';
      $('check-auto-start').checked = Boolean(cfg.local.autoStart);
      if (cfg.local.modelFile) {
        const select = $('local-model-file');
        if ([...select.options].some((o) => o.value === cfg.local.modelFile)) {
          select.value = cfg.local.modelFile;
        }
      }
    }
    updateDefaultArgsTip();

    if (!state.apiDirty && cfg.api) {
      $('input-api-base').value = cfg.api.apiBase || '';
      $('input-api-model').value = cfg.api.model || '';
      $('input-api-key').value = '';
      $('input-api-key').placeholder = cfg.api.hasApiKey
        ? '已保存（留空保持不变）'
        : '可选';
    }
    $('btn-clear-key').classList.toggle('hidden', !cfg.api?.hasApiKey);

    const glossaryList = Array.isArray(cfg.glossary) ? cfg.glossary : [];
    $('glossary-count').textContent = glossaryList.length > 0 ? `${glossaryList.length} 词` : '已关闭';
    if (!state.glossaryDirty) {
      $('input-glossary').value = glossaryList.join(', ');
    }
  }

  function statusLabel(step) {
    if (step.status === 'translating') {
      return { text: step.translation ? '流式输出…' : '翻译中…', cls: 'status-translating' };
    }
    if (step.status === 'queued') return { text: '排队中…', cls: 'status-queued' };
    if (step.status === 'error') return { text: '失败', cls: 'status-error' };
    if (step.status === 'done') {
      const sec = Number.isFinite(step.latencyMs)
        ? `${(step.latencyMs / 1000).toFixed(1)}s`
        : '已译';
      return { text: sec, cls: 'status-done' };
    }
    return { text: '未译', cls: '' };
  }

  function renderCards() {
    const empty = $('empty-state');
    const container = $('cards');

    if (!state.steps.length) {
      empty.classList.remove('hidden');
      container.innerHTML = '';
      return;
    }
    empty.classList.add('hidden');

    const ordered = state.newestFirst ? [...state.steps].reverse() : state.steps;
    container.innerHTML = ordered
      .map((step) => {
        const st = statusLabel(step);
        const origOpen = state.expandedOriginal.has(step.hash);
        const modelHtml = step.model
          ? `<span class="model-tag" title="${esc(step.model)}">${esc(step.model)}</span>`
          : '';
        const timeHtml = step.createdAt ? `<span>${esc(fmtTime(step.createdAt))}</span>` : '';

        let bodyHtml = '';
        if (step.translation) {
          const streamCls = step.status === 'translating' ? ' is-streaming' : '';
          bodyHtml = `<div class="translation${streamCls}">${renderRichText(step.translation)}</div>`;
        } else if (step.status === 'translating') {
          bodyHtml = `<div class="placeholder">正在请求模型生成译文…</div>`;
        } else if (step.status === 'queued') {
          bodyHtml = `<div class="placeholder">已加入翻译队列，等待前序任务完成…</div>`;
        } else if (step.status === 'error') {
          bodyHtml = `<div class="error-box">${esc(step.error || '翻译失败')}</div>`;
        } else {
          bodyHtml = `<div class="placeholder">点击下方「翻译」或顶部「全部翻译」生成中文译文。</div>`;
        }

        const origHtml = origOpen
          ? `<pre class="original-block">${esc(step.thinking)}</pre>`
          : '';

        const busy = step.status === 'translating' || step.status === 'queued';
        const translateLabel = step.translation ? '重译' : '翻译';

        return `
          <article class="card" data-step="${step.stepIndex}" data-hash="${esc(step.hash)}">
            <div class="card-header">
              <div class="card-meta">
                <span class="step-tag">Step #${step.stepIndex}</span>
                ${modelHtml}
                ${timeHtml}
              </div>
              <span class="card-status ${st.cls}">${esc(st.text)}</span>
            </div>
            <div class="card-body">
              ${bodyHtml}
              ${origHtml}
            </div>
            <div class="card-footer">
              <button type="button" class="btn btn-ghost btn-sm" data-action="toggle-orig" data-hash="${esc(step.hash)}">
                ${origOpen ? '隐藏原文' : '查看原文'}
              </button>
              <button type="button" class="btn btn-sm" data-action="translate" data-step="${step.stepIndex}" data-force="${step.translation ? '1' : '0'}" ${busy ? 'disabled' : ''}>
                ${busy ? '处理中' : translateLabel}
              </button>
            </div>
          </article>
        `;
      })
      .join('');
  }

  function updateQueueInfo(queueSize, inFlight) {
    state.queueSize = queueSize;
    const active = Boolean(inFlight || queueSize > 0);
    const el = $('queue-info');
    if (active) {
      el.classList.remove('hidden');
      el.textContent = inFlight
        ? queueSize > 0
          ? `流式翻译 · 队列 ${queueSize}`
          : '流式翻译…'
        : `队列 ${queueSize}`;
    } else {
      el.classList.add('hidden');
      el.textContent = '';
    }

    const btn = $('btn-translate-all');
    const playIcon = $('icon-translate-play');
    const stopIcon = $('icon-translate-stop');
    const label = $('label-translate-all');
    if (btn && playIcon && stopIcon && label) {
      if (active) {
        btn.className = 'btn btn-stop btn-sm btn-play-toggle';
        btn.title = '中止当前翻译并清空队列';
        playIcon.classList.add('hidden');
        stopIcon.classList.remove('hidden');
        label.textContent = '中止翻译';
      } else {
        btn.className = 'btn btn-primary btn-sm btn-play-toggle';
        btn.title = '翻译当前会话全部未译思考步骤';
        playIcon.classList.remove('hidden');
        stopIcon.classList.add('hidden');
        label.textContent = '全部翻译';
      }
    }
  }

  // ---------- API ----------
  async function pollThinking() {
    clearTimeout(state.pollTimer);
    try {
      const convId = currentConv();
      const qs = new URLSearchParams();
      if (convId) qs.set('conversationId', convId);
      if (state.etag) qs.set('etag', state.etag);
      const res = await sidecarFetch(`/api/thinking?${qs.toString()}`, {
        method: 'GET',
        headers: { 'X-Sidecar-Background-Poll': '1' },
      });
      if (res.ok) {
        const data = await res.json();
        if (data.etag) state.etag = data.etag;
        if (!data.unchanged) {
          state.steps = Array.isArray(data.steps) ? data.steps : [];
          state.config = data.config || state.config;
          state.inFlight = Boolean(data.inFlight);
          syncSettingsFromConfig(state.config);
          updateQueueInfo(data.queueSize || 0, state.inFlight);
          renderCards();
        }
      }
    } catch {
      // ignore transient poll failures
    } finally {
      const nextMs = document.hidden
        ? HIDDEN_POLL_MS
        : state.inFlight
          ? STREAM_POLL_MS
          : IDLE_POLL_MS;
      state.pollTimer = setTimeout(pollThinking, nextMs);
    }
  }

  async function checkHealth() {
    clearTimeout(state.healthTimer);
    let nextMs = HEALTH_MS;
    try {
      const res = await sidecarFetch('/api/health', {
        method: 'GET',
        headers: { 'X-Sidecar-Background-Poll': '1' },
      });
      if (res.ok) {
        const health = await res.json();
        renderStatusBadge(health);
        if (health.serverMode === 'starting') nextMs = HEALTH_STARTING_MS;
        return health;
      }
    } catch (err) {
      renderStatusBadge({
        providerMode: state.config?.providerMode || 'local',
        online: false,
        models: [],
        activeApiBase: '',
        activeModel: '',
        managed: { state: 'stopped' },
        serverMode: state.config?.providerMode === 'api' ? 'api_offline' : 'offline',
        error: String(err),
      });
    } finally {
      state.healthTimer = setTimeout(checkHealth, nextMs);
    }
    return null;
  }

  async function saveConfig(patch) {
    const res = await sidecarFetch('/api/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      throw new Error(data.error || '保存失败');
    }
    state.config = data.config;
    state.etag = '';
    syncSettingsFromConfig(state.config);
    return data.config;
  }

  async function startLocalServer(modelFile, port, llamaDir, modelsDir, accelMode, extraArgs) {
    const msgEl = $('local-msg');
    setMsg(msgEl, '正在启动本地模型…');
    try {
      const payload = { modelFile, port };
      if (typeof llamaDir === 'string') payload.llamaDir = llamaDir;
      if (typeof modelsDir === 'string') payload.modelsDir = modelsDir;
      if (typeof accelMode === 'string') payload.accelMode = accelMode;
      if (typeof extraArgs === 'string') payload.extraArgs = extraArgs;
      const res = await sidecarFetch('/api/server/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        setMsg(msgEl, data.error || '启动失败', 'is-err');
      } else {
        state.localDirty = false;
        setMsg(msgEl, `启动中: ${data.modelFile || modelFile}`, 'is-ok');
        state.etag = '';
      }
      await checkHealth();
      pollThinking();
    } catch (err) {
      setMsg(msgEl, String(err?.message || err), 'is-err');
    }
  }

  async function pickLocalFolder(kind) {
    const isLlama = kind === 'llama';
    const btn = $(isLlama ? 'btn-pick-llama-dir' : 'btn-pick-models-dir');
    const input = $(isLlama ? 'local-llama-dir' : 'local-models-dir');
    const msgEl = $('local-msg');
    const origText = btn.textContent;
    btn.disabled = true;
    btn.textContent = '选择中…';
    try {
      const res = await sidecarFetch('/api/pick-folder', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: isLlama ? '选择 llama.cpp 文件夹' : '选择 GGUF 模型文件夹',
          initialDir: input.value.trim(),
        }),
      });
      const data = await res.json();
      if (data.cancelled) return;
      if (!res.ok || !data.ok) {
        setMsg(msgEl, data.error || '无法打开文件夹选择框', 'is-err');
        return;
      }
      input.value = data.path;
      const localPatch = {
        llamaDir: $('local-llama-dir').value.trim(),
        modelsDir: $('local-models-dir').value.trim(),
      };
      if (isLlama) localPatch.autoDetectModelsDir = true;
      await saveConfig({ local: localPatch });
      state.localDirty = false;
      const health = await checkHealth();
      const lp = health?.localPaths;
      if (isLlama) {
        if (lp?.llamaBinFound) {
          setMsg(msgEl, `已选择并检测到 ${pathBasename(lp.llamaBinPath)}`, 'is-ok');
        } else {
          setMsg(msgEl, lp?.llamaBinError || '已保存路径，但未找到 llama-server', 'is-err');
        }
      } else if (lp?.modelsDirExists) {
        setMsg(msgEl, `已扫描：找到 ${lp.modelsDirCount} 个 GGUF 模型`, lp.modelsDirCount > 0 ? 'is-ok' : 'is-err');
      } else {
        setMsg(msgEl, '所选模型目录不可用', 'is-err');
      }
      pollThinking();
    } catch (err) {
      setMsg(msgEl, String(err?.message || err), 'is-err');
    } finally {
      btn.disabled = false;
      btn.textContent = origText;
    }
  }

  async function stopLocalServer() {
    try {
      await sidecarFetch('/api/server/stop', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      await checkHealth();
    } catch {
      // ignore
    }
  }

  async function probeApiModels() {
    const msgEl = $('api-msg');
    const apiBase = $('input-api-base').value.trim();
    const apiKey = $('input-api-key').value.trim();
    if (!apiBase) {
      setMsg(msgEl, '请先填写 API Base URL', 'is-err');
      return;
    }
    setMsg(msgEl, '正在探测模型列表…');
    try {
      const res = await sidecarFetch('/api/probe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          apiBase,
          apiKey: apiKey || undefined,
          useSavedKey: !apiKey,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.online) {
        populateProbedModels([]);
        setMsg(msgEl, `探测失败: ${data.error || '无法连接'}`, 'is-err');
        return;
      }
      populateProbedModels(data.models);
      setMsg(msgEl, `探测成功：共 ${data.models.length} 个可用模型`, 'is-ok');
    } catch (err) {
      setMsg(msgEl, `探测出错: ${err?.message || err}`, 'is-err');
    }
  }

  async function triggerTranslate(payload) {
    const convId = currentConv();
    if (!convId) return;
    try {
      const res = await sidecarFetch('/api/translate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ conversationId: convId, ...payload }),
      });
      if (res.ok) {
        const data = await res.json().catch(() => ({}));
        state.etag = '';
        const active = Boolean(data.inFlight || data.queued > 0 || data.queueSize > 0);
        state.inFlight = active;
        updateQueueInfo(data.queueSize || 0, active);
        pollThinking();
      }
    } catch {
      // surfaced on next poll
    }
  }

  async function cancelTranslate() {
    try {
      await sidecarFetch('/api/translate/cancel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
    } catch {
      // refresh state regardless
    } finally {
      state.etag = '';
      state.inFlight = false;
      updateQueueInfo(0, false);
      pollThinking();
    }
  }

  // ---------- events ----------
  $('tab-local').addEventListener('click', async () => {
    try {
      await saveConfig({ providerMode: 'local' });
      await checkHealth();
      pollThinking();
    } catch (err) {
      setMsg($('local-msg'), String(err.message || err), 'is-err');
    }
  });

  $('tab-api').addEventListener('click', async () => {
    try {
      await saveConfig({ providerMode: 'api' });
      const health = await checkHealth();
      if (health?.online && health.models?.length) {
        populateProbedModels(health.models);
      }
      pollThinking();
    } catch (err) {
      setMsg($('api-msg'), String(err.message || err), 'is-err');
    }
  });

  $('btn-server-toggle').addEventListener('click', () => {
    const mode = state.health?.serverMode;
    if (mode === 'managed') {
      stopLocalServer();
    } else if (mode === 'offline') {
      const modelFile = $('local-model-file').value || state.config?.local?.modelFile || '';
      const port = Number($('local-port').value) || state.config?.local?.port || 9000;
      const llamaDir = $('local-llama-dir').value.trim();
      const modelsDir = $('local-models-dir').value.trim();
      const accelMode = $('local-accel-mode').value || 'auto';
      const extraArgs = $('local-extra-args').value.trim();
      startLocalServer(modelFile, port, llamaDir, modelsDir, accelMode, extraArgs);
    }
  });

  $('btn-stop-bg-local').addEventListener('click', stopLocalServer);

  for (const id of ['local-llama-dir', 'local-models-dir', 'local-model-file', 'local-port', 'local-accel-mode', 'local-extra-args', 'check-auto-start']) {
    $(id).addEventListener('input', () => { state.localDirty = true; });
    $(id).addEventListener('change', () => { state.localDirty = true; });
  }
  $('local-accel-mode').addEventListener('change', () => {
    setDefaultArgsEditing(false);
    updateDefaultArgsTip();
  });

  $('btn-toggle-default-args').addEventListener('click', () => {
    const box = $('local-default-args-box');
    const btn = $('btn-toggle-default-args');
    const willOpen = box.classList.contains('hidden');
    box.classList.toggle('hidden', !willOpen);
    btn.setAttribute('aria-expanded', String(willOpen));
    btn.textContent = willOpen ? '收起默认参数' : '查看默认参数';
    if (willOpen) {
      updateDefaultArgsTip();
    } else {
      setDefaultArgsEditing(false);
    }
  });

  $('btn-edit-default-args').addEventListener('click', () => {
    const previews = state.config?.local?.defaultArgsPreview || {};
    const customMap = state.config?.local?.customDefaultArgs || {};
    const mode = $('local-accel-mode').value || state.config?.local?.accelMode || 'auto';
    const initial =
      customMap[mode] ||
      (mode === 'auto' ? (previews.autoFit || previews.auto) : previews[mode]) ||
      '';
    const input = $('input-default-args');
    input.value = initial;
    setDefaultArgsEditing(true);
    input.focus();
  });

  $('btn-cancel-default-args').addEventListener('click', () => {
    setDefaultArgsEditing(false);
  });

  $('btn-save-default-args').addEventListener('click', async () => {
    const msgEl = $('default-args-msg');
    const localMsgEl = $('local-msg');
    const mode = $('local-accel-mode').value || state.config?.local?.accelMode || 'auto';
    const value = $('input-default-args').value.replace(/[\r\n]+/g, ' ').trim();
    if (!value) {
      setMsg(msgEl, '默认参数不能为空（如需恢复请点“恢复默认”）', 'is-err');
      return;
    }
    try {
      await saveConfig({ local: { customDefaultArgs: { [mode]: value } } });
      setDefaultArgsEditing(false);
      updateDefaultArgsTip();
      setMsg(localMsgEl, '已保存默认参数（重启或切换模型后生效）', 'is-ok');
    } catch (err) {
      setMsg(msgEl, String(err?.message || err), 'is-err');
    }
  });

  $('btn-reset-default-args').addEventListener('click', async () => {
    const localMsgEl = $('local-msg');
    const mode = $('local-accel-mode').value || state.config?.local?.accelMode || 'auto';
    try {
      await saveConfig({ local: { resetDefaultArgs: mode } });
      setDefaultArgsEditing(false);
      updateDefaultArgsTip();
      setMsg(localMsgEl, '已恢复默认参数', 'is-ok');
    } catch (err) {
      setMsg(localMsgEl, String(err?.message || err), 'is-err');
    }
  });

  $('btn-pick-llama-dir').addEventListener('click', () => pickLocalFolder('llama'));
  $('btn-pick-models-dir').addEventListener('click', () => pickLocalFolder('models'));

  $('btn-rescan-local').addEventListener('click', async () => {
    const msgEl = $('local-msg');
    const llamaDir = $('local-llama-dir').value.trim();
    const modelsDir = $('local-models-dir').value.trim();
    setMsg(msgEl, '正在保存并扫描目录…');
    try {
      await saveConfig({
        local: {
          llamaDir,
          modelsDir,
          autoDetectModelsDir: !modelsDir,
        },
      });
      state.localDirty = false;
      const health = await checkHealth();
      const lp = health?.localPaths;
      if (lp) {
        const binText = lp.llamaBinFound ? pathBasename(lp.llamaBinPath) : (lp.llamaBinError || '未找到 llama-server');
        const ok = lp.llamaBinFound && lp.modelsDirExists && lp.modelsDirCount > 0;
        setMsg(
          msgEl,
          `${binText} · ${lp.modelsDirExists ? `${lp.modelsDirCount} 个 GGUF` : '模型目录不存在'}`,
          ok ? 'is-ok' : 'is-err',
        );
      }
      pollThinking();
    } catch (err) {
      setMsg(msgEl, String(err?.message || err), 'is-err');
    }
  });

  $('btn-local-apply').addEventListener('click', async () => {
    const llamaDir = $('local-llama-dir').value.trim();
    const modelsDir = $('local-models-dir').value.trim();
    const modelFile = $('local-model-file').value;
    const port = Number($('local-port').value) || 9000;
    const accelMode = $('local-accel-mode').value || 'auto';
    const extraArgs = $('local-extra-args').value.trim();
    const autoStart = Boolean($('check-auto-start').checked);
    try {
      await saveConfig({
        providerMode: 'local',
        local: { llamaDir, modelsDir, modelFile, port, accelMode, extraArgs, autoStart },
        glossary: $('input-glossary').value,
      });
      state.localDirty = false;
      state.glossaryDirty = false;
      if (state.health?.serverMode === 'external') {
        await checkHealth();
        pollThinking();
      } else {
        await startLocalServer(modelFile, port, llamaDir, modelsDir, accelMode, extraArgs);
      }
    } catch (err) {
      setMsg($('local-msg'), String(err.message || err), 'is-err');
    }
  });

  for (const id of ['input-api-base', 'input-api-key', 'input-api-model']) {
    $(id).addEventListener('input', () => { state.apiDirty = true; });
  }

  $('select-probed-model').addEventListener('change', (e) => {
    if (e.target.value) {
      $('input-api-model').value = e.target.value;
      state.apiDirty = true;
    }
  });

  $('btn-probe').addEventListener('click', probeApiModels);

  $('btn-api-save').addEventListener('click', async () => {
    const msgEl = $('api-msg');
    const apiBase = $('input-api-base').value.trim();
    const model = $('input-api-model').value.trim();
    const apiKey = $('input-api-key').value.trim();
    const apiPatch = { apiBase, model };
    if (apiKey) apiPatch.apiKey = apiKey;

    setMsg(msgEl, '保存并检测中…');
    try {
      await saveConfig({
        providerMode: 'api',
        api: apiPatch,
        glossary: $('input-glossary').value,
      });
      state.apiDirty = false;
      state.glossaryDirty = false;
      const health = await checkHealth();
      if (health?.online) {
        populateProbedModels(health.models);
        setMsg(msgEl, `已连接，检测到 ${health.models.length} 个可用模型`, 'is-ok');
      } else {
        setMsg(msgEl, `已保存，但连接失败: ${health?.error || '无法连接'}`, 'is-err');
      }
      pollThinking();
    } catch (err) {
      setMsg(msgEl, String(err.message || err), 'is-err');
    }
  });

  $('btn-clear-key').addEventListener('click', async () => {
    try {
      await saveConfig({ api: { clearApiKey: true } });
      setMsg($('api-msg'), '已清除 API Key', 'is-ok');
    } catch (err) {
      setMsg($('api-msg'), String(err.message || err), 'is-err');
    }
  });

  $('input-glossary').addEventListener('input', () => { state.glossaryDirty = true; });

  $('btn-glossary-save').addEventListener('click', async () => {
    const msgEl = $('glossary-msg');
    try {
      const cfg = await saveConfig({ glossary: $('input-glossary').value });
      state.glossaryDirty = false;
      setMsg(msgEl, `已保存（${cfg.glossary.length} 词）`, 'is-ok');
      pollThinking();
    } catch (err) {
      setMsg(msgEl, String(err.message || err), 'is-err');
    }
  });

  $('btn-glossary-reset').addEventListener('click', async () => {
    const msgEl = $('glossary-msg');
    try {
      const cfg = await saveConfig({ resetGlossary: true });
      state.glossaryDirty = false;
      setMsg(msgEl, `已恢复默认（${cfg.glossary.length} 词）`, 'is-ok');
      pollThinking();
    } catch (err) {
      setMsg(msgEl, String(err.message || err), 'is-err');
    }
  });

  $('toggle-auto').addEventListener('change', (e) => {
    saveConfig({ autoTranslate: Boolean(e.target.checked) }).catch(() => {});
  });

  $('check-persist-cache').addEventListener('change', (e) => {
    saveConfig({ persistCache: Boolean(e.target.checked) }).catch(() => {});
  });

  $('btn-order').addEventListener('click', () => {
    state.newestFirst = !state.newestFirst;
    $('btn-order').textContent = state.newestFirst ? '最新优先' : '时间正序';
    renderCards();
  });

  $('btn-settings').addEventListener('click', () => {
    state.settingsOpen = !state.settingsOpen;
    $('settings-panel').classList.toggle('hidden', !state.settingsOpen);
    $('btn-settings').setAttribute('aria-expanded', String(state.settingsOpen));
    if (state.settingsOpen) checkHealth();
  });

  $('btn-translate-all').addEventListener('click', () => {
    if (state.inFlight || state.queueSize > 0) {
      cancelTranslate();
    } else {
      triggerTranslate({ all: true, force: false });
    }
  });

  $('cards').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-action]');
    if (!btn) return;
    const action = btn.dataset.action;
    if (action === 'toggle-orig') {
      const hash = btn.dataset.hash;
      if (state.expandedOriginal.has(hash)) {
        state.expandedOriginal.delete(hash);
      } else {
        state.expandedOriginal.add(hash);
      }
      renderCards();
    } else if (action === 'translate') {
      const stepIndex = Number(btn.dataset.step);
      const force = btn.dataset.force === '1';
      triggerTranslate({ stepIndex, force });
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      pollThinking();
      checkHealth();
    }
  });

  // Start
  checkHealth();
  pollThinking();
})();
