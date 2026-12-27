(() => {
  if (window.__MCT_LOADED__) {
    if (typeof window.__MCT_FORCE_SCAN__ === 'function') {
      window.__MCT_FORCE_SCAN__();
    }
    return;
  }
  window.__MCT_LOADED__ = true;

  const state = {
    settings: null,
    activeModelLabel: '',
    lastError: '',
    paused: false,
    peekHold: false,
    peekToggle: false,
    minibarDismissed: false,
    allImgs: [],
    batches: [],
    observer: null,
    resizeObserver: null,
    mutObserver: null,
    overlayRoot: null,
    miniBar: null,
    activeCount: 0,
    maxConcurrent: 2, // 允许提前拉取并拼接下一批图片（云端 AI 请求仍由后台队列严格单并发排队）
    layoutRaf: 0,
    rescanTimer: 0,
    scrollTimer: 0,
    lastPageSignature: ''
  };

  const IS_MIWU = /(^|\.)miwumh\.com$/i.test(location.hostname);

  function sendBgWithTimeout(type, payload, timeoutMs = 65000) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error(`后台响应超时 (${Math.round(timeoutMs / 1000)}s)`));
        }
      }, timeoutMs);

      try {
        chrome.runtime.sendMessage({ target: 'background', type, payload }, (res) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (chrome.runtime.lastError) {
            reject(new Error(chrome.runtime.lastError.message || '扩展连接断开，请刷新页面'));
            return;
          }
          resolve(res);
        });
      } catch (err) {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      }
    });
  }

  const STRINGS = {
    zh: {
      brand: 'Yuzu',
      errNoKey: '未填 API 密钥',
      errAuth: '密钥无效',
      errSafety: '安全拦截',
      errRateLimit: '限流/繁忙(429)',
      errTimeout: '请求超时',
      errModelNotFound: '模型不可用',
      errFallback: '失败',
      loading: '翻译中…',
      failedPrefix: '失败：',
      idle: '待翻译',
      offline: '离线',
      cache: '缓存',
      pause: '暂停',
      resume: '继续',
      original: '原图',
      translated: '译文',
      scan: '重扫',
      peekTip: '按住 Alt 临时查看原图',
      peekBtnTip: '切换显示原图（按住 Alt 临时查看）',
      scanTip: '重新扫描当前页图片',
      closeTip: '暂时收起悬浮条（可在右上角扩展弹窗重新开启）',
      barOff: 'Yuzu · 已关闭',
      barNoImages: 'Yuzu · 无漫画图',
      barPaused: 'Yuzu · 已暂停 {done}/{total}{err}',
      barLoading: 'Yuzu · 翻译中 {done}/{total}{err}',
      barProgress: 'Yuzu · {done}/{total}{err}{model}',
      errCount: ' · 失败{n}',
      lastError: '最近错误：{msg}',
      retry: '重试',
      retranslate: '重译',
      offlineSwitch: '离线重译',
      aiSwitch: 'AI重译',
      hide: '隐藏',
      show: '显示',
      modelLabel: '模型',
      detailLabel: '详情',
      sourceLabel: '原文',
      reasons: {
        '免Key': '免Key',
        '限流': '限流',
        '拦截': '拦截',
        '拒翻': '拦截',
        '鉴权失败': '鉴权失败',
        '超时': '超时',
        '手动': '手动',
        '异常': '异常'
      }
    },
    en: {
      brand: 'Yuzu',
      errNoKey: 'No API key',
      errAuth: 'Invalid key',
      errSafety: 'Blocked',
      errRateLimit: 'Rate limited (429)',
      errTimeout: 'Timeout',
      errModelNotFound: 'Model unavailable',
      errFallback: 'Error',
      loading: 'Loading…',
      failedPrefix: 'Error: ',
      idle: 'Pending',
      offline: 'Offline',
      cache: 'Cache',
      pause: 'Pause',
      resume: 'Resume',
      original: 'Original',
      translated: 'Translated',
      scan: 'Scan',
      peekTip: 'Alt to peek original',
      peekBtnTip: 'Toggle original image (Alt to peek original)',
      scanTip: 'Rescan images on this page',
      closeTip: 'Hide toolbar (reopen from extension popup)',
      barOff: 'Yuzu · Off',
      barNoImages: 'Yuzu · No images',
      barPaused: 'Yuzu · Paused {done}/{total}{err}',
      barLoading: 'Yuzu · Loading {done}/{total}{err}',
      barProgress: 'Yuzu · {done}/{total}{err}{model}',
      errCount: ' · Err {n}',
      lastError: 'Last error: {msg}',
      retry: 'Retry',
      retranslate: 'Retry',
      offlineSwitch: 'Offline',
      aiSwitch: 'AI',
      hide: 'Hide',
      show: 'Show',
      modelLabel: 'Model',
      detailLabel: 'Detail',
      sourceLabel: 'Source',
      reasons: {
        '免Key': 'No key',
        '限流': 'Rate limit',
        '拦截': 'Blocked',
        '拒翻': 'Blocked',
        '鉴权失败': 'Auth failed',
        '超时': 'Timeout',
        '手动': 'Manual',
        '异常': 'Error'
      }
    }
  };

  function getUiDict() {
    return state.settings?.uiLang === 'en' ? STRINGS.en : STRINGS.zh;
  }

  function tr(key, vars = {}) {
    const dict = getUiDict();
    let tpl = dict[key] ?? STRINGS.zh[key] ?? key;
    for (const [k, v] of Object.entries(vars)) {
      tpl = tpl.replaceAll(`{${k}}`, String(v));
    }
    return tpl;
  }

  function summarizeError(errMsg, code) {
    if (code === 'NO_KEY') return tr('errNoKey');
    if (code === 'AUTH') return tr('errAuth');
    if (code === 'SAFETY') return tr('errSafety');
    if (code === 'RATE_LIMIT') return tr('errRateLimit');
    if (code === 'TIMEOUT') return tr('errTimeout');
    if (code === 'MODEL_NOT_FOUND') return tr('errModelNotFound');
    const s = String(errMsg || tr('errFallback'));
    return s.length > 26 ? `${s.slice(0, 26)}…` : s;
  }

  function getEngineBadgeLabel(batch) {
    if (batch.status === 'loading') return tr('loading');
    if (batch.status === 'error') return `${tr('failedPrefix')}${summarizeError(batch.error, batch.errorCode)}`;
    if (batch.status !== 'done') return tr('idle');
    const parts = [];
    if (batch.engineUsed === 'gemini') parts.push(batch.modelUsed || 'Gemini');
    else if (batch.engineUsed === 'openai') parts.push(batch.modelUsed || 'OpenAI');
    else {
      const r = batch.reason ? (getUiDict().reasons[batch.reason] || batch.reason) : '';
      parts.push(r ? `${tr('offline')}·${r}` : tr('offline'));
    }
    if (batch.fromCache) parts.push(tr('cache'));
    return parts.join(' ');
  }

  function ensureOverlayRoot() {
    if (!state.overlayRoot || !state.overlayRoot.isConnected) {
      // 清理旧版本残留的孤立角标或覆盖层
      document.querySelectorAll('.mct-overlay-root').forEach(el => el.remove());
      const root = document.createElement('div');
      root.className = 'mct-overlay-root';
      document.body.appendChild(root);
      state.overlayRoot = root;
    }
    syncOverlayVisibility();
    return state.overlayRoot;
  }

  function syncOverlayVisibility() {
    if (!state.overlayRoot) return;
    const hideAll = !state.settings?.enabled;
    const peek = state.peekHold || state.peekToggle;
    state.overlayRoot.classList.toggle('mct-hidden', hideAll);
    state.overlayRoot.classList.toggle('mct-peek', peek);
  }

  function ensureMiniBar() {
    if (!state.settings?.showMiniBar || state.minibarDismissed) {
      if (state.miniBar) {
        state.miniBar.remove();
        state.miniBar = null;
      }
      return;
    }
    if (state.miniBar && state.miniBar.isConnected) {
      updateMiniBar();
      return;
    }
    const bar = document.createElement('div');
    bar.className = 'mct-minibar';

    const dot = document.createElement('span');
    dot.className = 'mct-minibar-dot';
    const label = document.createElement('span');
    label.className = 'mct-minibar-label';

    const btnPause = document.createElement('button');
    btnPause.type = 'button';
    btnPause.className = 'mct-minibar-btn mct-btn-pause';
    btnPause.addEventListener('click', () => {
      state.paused = !state.paused;
      updateMiniBar();
      if (!state.paused) kickVisibleBatches();
    });

    const btnPeek = document.createElement('button');
    btnPeek.type = 'button';
    btnPeek.className = 'mct-minibar-btn mct-btn-peek';
    btnPeek.textContent = tr('original');
    btnPeek.title = tr('peekBtnTip');
    btnPeek.addEventListener('click', () => {
      state.peekToggle = !state.peekToggle;
      btnPeek.textContent = state.peekToggle ? tr('translated') : tr('original');
      syncOverlayVisibility();
    });

    const btnScan = document.createElement('button');
    btnScan.type = 'button';
    btnScan.className = 'mct-minibar-btn mct-btn-scan';
    btnScan.textContent = tr('scan');
    btnScan.title = tr('scanTip');
    btnScan.addEventListener('click', () => {
      buildBatches(true);
      kickVisibleBatches();
    });

    const btnClose = document.createElement('button');
    btnClose.type = 'button';
    btnClose.className = 'mct-minibar-btn mct-minibar-close';
    btnClose.textContent = '×';
    btnClose.title = tr('closeTip');
    btnClose.addEventListener('click', () => {
      state.minibarDismissed = true;
      bar.remove();
      state.miniBar = null;
    });

    bar.append(dot, label, btnPause, btnPeek, btnScan, btnClose);
    document.body.appendChild(bar);
    state.miniBar = bar;
    updateMiniBar();
  }

  function updateMiniBar() {
    if (!state.miniBar) return;
    const total = state.batches.length;
    const done = state.batches.filter(b => b.status === 'done').length;
    const errs = state.batches.filter(b => b.status === 'error').length;
    const label = state.miniBar.querySelector('.mct-minibar-label');
    const btnPause = state.miniBar.querySelector('.mct-btn-pause');
    const btnPeek = state.miniBar.querySelector('.mct-btn-peek');
    const btnScan = state.miniBar.querySelector('.mct-btn-scan');
    const btnClose = state.miniBar.querySelector('.mct-minibar-close');
    state.miniBar.classList.toggle('mct-paused', state.paused || !state.settings?.enabled);
    state.miniBar.classList.toggle('mct-busy', state.activeCount > 0);

    const modelPart = state.activeModelLabel ? ` · ${state.activeModelLabel}` : '';
    const errPart = errs > 0 ? tr('errCount', { n: errs }) : '';

    if (!state.settings?.enabled) {
      label.textContent = tr('barOff');
    } else if (total === 0) {
      label.textContent = tr('barNoImages');
    } else if (state.activeCount > 0) {
      label.textContent = tr('barLoading', { done, total, err: errPart });
    } else if (state.paused) {
      label.textContent = tr('barPaused', { done, total, err: errPart });
    } else {
      label.textContent = tr('barProgress', { done, total, err: errPart, model: modelPart });
    }
    state.miniBar.title = state.lastError ? tr('lastError', { msg: state.lastError }) : tr('peekTip');
    btnPause.textContent = state.paused ? tr('resume') : tr('pause');
    if (btnPeek) {
      btnPeek.textContent = state.peekToggle ? tr('translated') : tr('original');
      btnPeek.title = tr('peekBtnTip');
    }
    if (btnScan) {
      btnScan.textContent = tr('scan');
      btnScan.title = tr('scanTip');
    }
    if (btnClose) btnClose.title = tr('closeTip');
  }

  function getImageUrl(img) {
    const raw = img.currentSrc || img.src || '';
    if (raw && /^https?:/i.test(raw)) return raw;
    return img.getAttribute('data-src') || img.getAttribute('data-original') || img.getAttribute('data-lazy-src') || raw;
  }

  function getAnchorEl(img) {
    return img.closest('.page-break.mkjp-slot, .page-break') || img;
  }

  function getRenderRect(img) {
    const ir = img.getBoundingClientRect();
    if (ir.width >= 40 && ir.height >= 40) return ir;
    return getAnchorEl(img).getBoundingClientRect();
  }

  function isSlotTimedOutOrBroken(img) {
    const slot = img.closest('.mkjp-slot, .page-break');
    if (slot?.classList.contains('is-failed')) return true;
    const rawSrc = img.currentSrc || img.src || '';
    if (rawSrc.startsWith('data:image/')) return false; // 已经被补图过
    const hasDataSrc = /^https?:/i.test(img.getAttribute('data-src') || img.getAttribute('data-original') || '');
    if (img.complete && img.naturalWidth === 0 && hasDataSrc) return true;
    if (slot && /加载超时|加载失败/.test(slot.innerText || '')) return true;
    return false;
  }

  function applyImageRepairs(batch, repairDataUrls) {
    if (!repairDataUrls || typeof repairDataUrls !== 'object') return;
    for (const [idxStr, dataUrl] of Object.entries(repairDataUrls)) {
      const idx = Number(idxStr);
      const im = batch.imgs[idx];
      if (!im || !dataUrl || !dataUrl.startsWith('data:image/')) continue;
      // 绝不覆盖网页已经正常加载出来的原图
      if (im.complete && im.naturalWidth > 0) continue;
      if (im.dataset.mctRepaired === '1') continue;

      im.dataset.mctRepaired = '1';
      im.src = dataUrl;
      im.style.display = 'block';
      im.style.opacity = '1';
      im.style.visibility = 'visible';
      im.style.maxWidth = '100%';
      im.style.margin = '0 auto';

      const slot = im.closest('.mkjp-slot, .page-break');
      if (slot) {
        slot.classList.remove('is-failed', 'is-loading');
        slot.classList.add('is-loaded');
        // 仅隐藏 slot 内“加载超时 / 重新加载”错误提示层，保留 img
        Array.from(slot.children).forEach(child => {
          if (child === im || child.contains(im)) return;
          if (/加载超时|加载失败|重新加载|加载中/.test(child.textContent || '')) {
            child.style.display = 'none';
          }
        });
      }
    }
    scheduleLayout();
  }

  function findComicImages() {
    if (IS_MIWU) {
      const miwuImgs = Array.from(document.querySelectorAll('.reading-content img.wp-manga-chapter-img, .reading-content .page-break img'));
      if (miwuImgs.length > 0) {
        return miwuImgs.filter(im => {
          const url = getImageUrl(im);
          return url && !url.startsWith('data:image/svg');
        });
      }
    }
    return Array.from(document.querySelectorAll('img')).filter(im => {
      const url = getImageUrl(im);
      if (!url || url.startsWith('data:image/svg')) return false;
      const r = im.getBoundingClientRect();
      const nw = im.naturalWidth || 0;
      const nh = im.naturalHeight || 0;
      if (nw >= 420 && nh >= 180) return true;
      if (r.width >= 420 && r.height >= 180) return true;
      return false;
    });
  }

  function clearAllOverlays() {
    if (state.overlayRoot) state.overlayRoot.textContent = '';
    for (const b of state.batches) {
      b.badgeEl = null;
      b.bubbleEls = [];
    }
  }

  function buildBatches(forceRebuild = false) {
    const imgs = findComicImages();
    const signature = imgs.map(im => getImageUrl(im)).join('|');
    if (!forceRebuild && signature === state.lastPageSignature && state.batches.length > 0) {
      return;
    }
    state.lastPageSignature = signature;

    if (state.observer) {
      state.observer.disconnect();
      state.observer = null;
    }
    if (state.resizeObserver) {
      state.resizeObserver.disconnect();
      state.resizeObserver = null;
    }
    clearAllOverlays();
    state.allImgs = imgs;
    state.batches = [];

    if (!imgs.length) {
      updateMiniBar();
      return;
    }

    const batchSize = Math.max(1, Math.min(6, Number(state.settings?.batchSize || 4)));
    for (let i = 0; i < imgs.length; i += batchSize) {
      const sliceImgs = imgs.slice(i, i + batchSize);
      const urls = sliceImgs.map(getImageUrl);
      state.batches.push({
        id: `b_${i}_${sliceImgs.length}`,
        startIdx: i,
        endIdx: i + sliceImgs.length - 1,
        imgs: sliceImgs,
        urls,
        status: 'idle',
        engineUsed: '',
        lastAttemptedEngine: '',
        modelUsed: '',
        reason: '',
        fromCache: false,
        error: '',
        errorCode: '',
        items: [],
        hidden: false,
        skipCacheOnce: false,
        sliceOffsets: [],
        badgeEl: null,
        bubbleEls: []
      });
    }

    ensureOverlayRoot();
    setupObservers();
    updateMiniBar();
  }

  function setupObservers() {
    state.observer = new IntersectionObserver((entries) => {
      if (!state.settings?.enabled || !state.settings?.autoTranslateOnScroll || state.paused) return;
      if (entries.some(e => e.isIntersecting && e.boundingClientRect.width >= 40 && e.boundingClientRect.height >= 40)) {
        kickVisibleBatches();
      }
    }, { rootMargin: '120px 0px 120px 0px' });

    state.resizeObserver = new ResizeObserver(() => scheduleLayout());
    for (const batch of state.batches) {
      batch.imgs.forEach((im) => {
        const anchor = getAnchorEl(im);
        state.observer.observe(anchor);
        state.resizeObserver.observe(anchor);
        if (anchor !== im) state.resizeObserver.observe(im);
        im.addEventListener('load', scheduleLayout, { once: false });
      });
    }
  }

  /**
   * 严格计算“当前屏幕可见页 + 往下 preloadPages 页”窗口，绝不偷跑整话
   */
  function getEligibleWindow() {
    const vh = window.innerHeight || 800;
    const total = state.allImgs.length;
    if (!total) return null;

    let firstVis = -1;
    let lastVis = -1;
    for (let i = 0; i < total; i++) {
      const r = getRenderRect(state.allImgs[i]);
      if (r.width < 40 || r.height < 40) continue;
      if (r.bottom > 0 && r.top < vh) {
        if (firstVis === -1) firstVis = i;
        lastVis = i;
      }
    }
    if (firstVis === -1) {
      // 页面停在页头/页尾时选最近一张图
      let bestIdx = 0;
      let bestDist = Infinity;
      for (let i = 0; i < total; i++) {
        const r = getRenderRect(state.allImgs[i]);
        if (r.width < 40 || r.height < 40) continue;
        const dist = Math.abs((r.top + r.bottom) / 2 - vh / 2);
        if (dist < bestDist) {
          bestDist = dist;
          bestIdx = i;
        }
      }
      firstVis = bestIdx;
      lastVis = bestIdx;
    }

    const preload = Math.max(0, Math.min(24, Number(state.settings?.preloadPages ?? 4)));
    return {
      minIdx: firstVis,
      maxIdx: Math.min(total - 1, lastVis + preload)
    };
  }

  function kickVisibleBatches(opts = {}) {
    if (!state.settings?.enabled || state.paused) return;
    if (state.activeCount >= state.maxConcurrent) return;
    const win = getEligibleWindow();
    if (!win) return;

    const candidates = state.batches.filter(b =>
      b.status === 'idle' && b.endIdx >= win.minIdx && b.startIdx <= win.maxIdx
    );
    if (!candidates.length) return;

    // 从当前屏开始按顺序翻（同时最多推进 2 批，隐藏下一批拉图/拼图耗时）
    candidates.sort((a, b) => a.startIdx - b.startIdx);
    while (state.activeCount < state.maxConcurrent && candidates.length) {
      const next = candidates.shift();
      translateBatch(next, { skipCache: !!(opts.skipCache || next.skipCacheOnce) });
    }
  }

  async function ensureBatchImagesReady(batch) {
    const waits = [];
    for (const im of batch.imgs) {
      if (im.loading === 'lazy') im.loading = 'eager';
      if (isSlotTimedOutOrBroken(im)) continue;
      const hasHttpSrc = /^https?:/i.test(im.currentSrc || im.src || '');
      const hasDataSrc = /^https?:/i.test(im.getAttribute('data-src') || im.getAttribute('data-original') || '');
      // 已经有 HTTP URL 的图片交由后台 offscreen 并发拉取，不再阻塞干等 2.5s
      if (hasHttpSrc || hasDataSrc) continue;
      if (im.complete && im.naturalWidth > 0) continue;
      waits.push(new Promise((resolve) => {
        const timer = setTimeout(resolve, 400);
        const done = () => {
          clearTimeout(timer);
          im.removeEventListener('load', done);
          im.removeEventListener('error', done);
          resolve();
        };
        im.addEventListener('load', done);
        im.addEventListener('error', done);
      }));
    }
    if (waits.length) await Promise.all(waits);
    batch.urls = batch.imgs.map(getImageUrl);
  }

  function renderBatchBadge(batch) {
    const root = ensureOverlayRoot();
    const forceShowError = batch.status === 'error';
    if (!state.settings?.showBatchBadges && !forceShowError) {
      if (batch.badgeEl) {
        batch.badgeEl.remove();
        batch.badgeEl = null;
      }
      return;
    }
    if (!batch.badgeEl || !batch.badgeEl.isConnected) {
      const el = document.createElement('div');
      el.className = 'mct-badge';
      const dot = document.createElement('span');
      dot.className = 'mct-badge-dot';
      const text = document.createElement('span');
      text.className = 'mct-badge-text';
      const actions = document.createElement('span');
      actions.className = 'mct-badge-actions';

      const btnRetry = document.createElement('button');
      btnRetry.type = 'button';
      btnRetry.className = 'mct-badge-btn mct-act-retry';
      btnRetry.textContent = tr('retry');
      btnRetry.addEventListener('click', (e) => {
        e.stopPropagation();
        // 失败重试时记住上次真正点过的引擎（例如 AI重译 失败后点重试，继续试 Gemini 而非滑回离线 OCR）
        const retryEngine = batch.status === 'error' ? (batch.lastAttemptedEngine || '') : '';
        translateBatch(batch, { forceEngine: retryEngine, skipCache: true });
      });

      const btnSwitch = document.createElement('button');
      btnSwitch.type = 'button';
      btnSwitch.className = 'mct-badge-btn mct-act-switch';
      btnSwitch.addEventListener('click', (e) => {
        e.stopPropagation();
        const refEngine = batch.status === 'error' ? (batch.lastAttemptedEngine || batch.engineUsed) : batch.engineUsed;
        const nextEngine = refEngine === 'fallback'
          ? (state.settings?.provider === 'openai' ? 'openai' : 'gemini')
          : 'fallback';
        translateBatch(batch, { forceEngine: nextEngine, skipCache: true });
      });

      const btnToggle = document.createElement('button');
      btnToggle.type = 'button';
      btnToggle.className = 'mct-badge-btn mct-act-toggle';
      btnToggle.addEventListener('click', (e) => {
        e.stopPropagation();
        batch.hidden = !batch.hidden;
        batch.bubbleEls.forEach(bEl => bEl.classList.toggle('mct-batch-hidden', batch.hidden));
        btnToggle.textContent = batch.hidden ? tr('show') : tr('hide');
      });

      actions.append(btnRetry, btnSwitch, btnToggle);
      el.append(dot, text, actions);
      root.appendChild(el);
      batch.badgeEl = el;
    }

    const el = batch.badgeEl;
    el.classList.remove('mct-status-ok', 'mct-status-fallback', 'mct-status-error', 'mct-status-loading');
    if (batch.status === 'loading') el.classList.add('mct-status-loading');
    else if (batch.status === 'error') el.classList.add('mct-status-error');
    else if (batch.status === 'done' && batch.engineUsed === 'fallback') el.classList.add('mct-status-fallback');
    else if (batch.status === 'done') el.classList.add('mct-status-ok');

    el.querySelector('.mct-badge-text').textContent = getEngineBadgeLabel(batch);
    const tipParts = [getEngineBadgeLabel(batch)];
    if (batch.modelUsed) tipParts.push(`${tr('modelLabel')}: ${batch.modelUsed}`);
    if (batch.error) tipParts.push(`${tr('detailLabel')}: ${batch.error}`);
    el.title = tipParts.join(' | ');

    const refEngine = batch.status === 'error' ? (batch.lastAttemptedEngine || batch.engineUsed) : batch.engineUsed;
    const btnSwitch = el.querySelector('.mct-act-switch');
    btnSwitch.textContent = refEngine === 'fallback' ? tr('aiSwitch') : tr('offlineSwitch');
    const btnRetry = el.querySelector('.mct-act-retry');
    btnRetry.textContent = batch.status === 'error' ? tr('retry') : tr('retranslate');
    const btnToggle = el.querySelector('.mct-act-toggle');
    btnToggle.style.display = batch.status === 'error' ? 'none' : '';
    btnToggle.textContent = batch.hidden ? tr('show') : tr('hide');
    layoutAll();
  }

  function hexToRgba(hex, alpha) {
    const m = /^#([0-9a-f]{6})$/i.exec(hex || '');
    if (!m) return `rgba(255,255,255,${alpha})`;
    const n = parseInt(m[1], 16);
    return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${alpha})`;
  }

  function fitBubbleFontSize(el, textEl, maxBoxW, maxBoxH, type) {
    const scale = Math.max(0.7, Math.min(1.5, Number(state.settings?.fontScale || 100) / 100));
    const maxFont = Math.round((type === 'sfx' ? 20 : 22) * scale);
    const minFont = Math.max(10, Math.round(11 * scale));
    const len = Math.max(1, textEl.textContent.length);
    const est = Math.sqrt((maxBoxW * maxBoxH * 0.45) / len);
    let size = Math.max(minFont, Math.min(maxFont, Math.round(est)));
    el.style.fontSize = `${size}px`;

    while (size > minFont && (el.scrollHeight > maxBoxH + 2 || el.scrollWidth > el.clientWidth + 2)) {
      size -= 1;
      el.style.fontSize = `${size}px`;
    }
  }

  function renderBatchBubbles(batch) {
    const root = ensureOverlayRoot();
    batch.bubbleEls.forEach(el => el.remove());
    batch.bubbleEls = [];

    const opacity = Math.max(0.65, Math.min(1, Number(state.settings?.bubbleOpacity ?? 0.99)));
    for (const item of (batch.items || [])) {
      const el = document.createElement('div');
      el.className = 'mct-bubble';
      if (item.type === 'narration') el.classList.add('mct-narration');
      if (item.type === 'sfx') el.classList.add('mct-sfx');
      else if (item.isNoisyBg) el.classList.add('mct-noisy');
      if (batch.hidden) el.classList.add('mct-batch-hidden');

      if (item.type !== 'sfx') {
        // 对话/旁白框保持足够不透明度，避免原英文笔画透出来
        const bgAlpha = Math.max(0.95, opacity);
        el.style.backgroundColor = hexToRgba(item.bgColor || '#ffffff', bgAlpha);
        el.style.color = item.textColor || '#111827';
        el.style.border = `1px solid ${item.borderColor || 'rgba(17,24,39,0.16)'}`;
      }
      if (item.source) {
        el.title = `${tr('sourceLabel')}: ${item.source}`;
      }

      const span = document.createElement('span');
      span.className = 'mct-bubble-text';
      span.textContent = item.translation;
      el.appendChild(span);
      el._mctItem = item;
      el._mctText = span;

      root.appendChild(el);
      batch.bubbleEls.push(el);
    }
    layoutAll();
  }

  function mapNormYToRelY(normY, batch, rects, originTop) {
    const offsets = batch.sliceOffsets;
    if (!offsets || !offsets.length) {
      const first = rects[0];
      const last = rects[rects.length - 1];
      const top = first.top - originTop;
      const bottom = last.bottom - originTop;
      return top + normY * Math.max(1, bottom - top);
    }
    for (let i = 0; i < offsets.length; i++) {
      const off = offsets[i];
      if (normY <= off.normY1 || i === offsets.length - 1) {
        const span = Math.max(0.0001, off.normY1 - off.normY0);
        const frac = Math.max(0, Math.min(1, (normY - off.normY0) / span));
        const rIdx = typeof off.index === 'number' && rects[off.index] ? off.index : i;
        const r = rects[rIdx] || rects[rects.length - 1];
        return (r.top - originTop) + frac * r.height;
      }
    }
    return rects[0].top - originTop;
  }

  function layoutAll() {
    state.layoutRaf = 0;
    if (!state.overlayRoot) return;
    const origin = state.overlayRoot.getBoundingClientRect();
    const originLeft = origin.left;
    const originTop = origin.top;
    const vh = window.innerHeight || 800;
    const placedBadgeBottoms = [];

    for (const batch of state.batches) {
      const rects = batch.imgs.map(getRenderRect);
      if (!rects.length || rects[0].width < 40 || rects[0].height < 40) continue;

      if (batch.badgeEl) {
        const r0 = rects[0];
        const rLast = rects[rects.length - 1];
        let badgeTopViewport = r0.top + 8;
        if (r0.top < 0 && rLast.bottom > 56) {
          badgeTopViewport = Math.min(rLast.bottom - 44, Math.max(8, Math.min(vh - 60, 12)));
        }
        let absTop = Math.round(badgeTopViewport - originTop);
        // 避免多个批次的角标在屏幕顶部互相叠在一起
        for (const prevBottom of placedBadgeBottoms) {
          if (Math.abs(absTop - (prevBottom - 28)) < 32 || (absTop >= prevBottom - 32 && absTop < prevBottom + 6)) {
            absTop = prevBottom + 6;
          }
        }
        batch.badgeEl.style.left = `${Math.round(r0.right - originLeft - 8)}px`;
        batch.badgeEl.style.top = `${absTop}px`;
        placedBadgeBottoms.push(absTop + 28);
      }

      if (!batch.bubbleEls.length) continue;
      const baseLeft = rects[0].left - originLeft;
      const batchWidth = rects[0].width;
      for (const el of batch.bubbleEls) {
        const item = el._mctItem;
        const [ymin, xmin, ymax, xmax] = item.box_2d;
        const y0 = mapNormYToRelY(ymin / 1000, batch, rects, originTop);
        const y1 = mapNormYToRelY(ymax / 1000, batch, rects, originTop);
        const x0 = baseLeft + (xmin / 1000) * batchWidth;
        const x1 = baseLeft + (xmax / 1000) * batchWidth;

        const padX = item.type === 'sfx' ? 4 : 8;
        const padY = item.type === 'sfx' ? 3 : 6;
        const left = Math.max(baseLeft + 2, x0 - padX);
        const top = y0 - padY;
        const minW = item.type === 'sfx' ? 36 : 58;
        const minH = item.type === 'sfx' ? 22 : 28;
        const width = Math.min(batchWidth - 4, Math.max(minW, (x1 - x0) + padX * 2));
        const height = Math.max(minH, (y1 - y0) + padY * 2);

        el.style.left = `${Math.round(left)}px`;
        el.style.top = `${Math.round(top)}px`;
        el.style.width = `${Math.round(width)}px`;
        el.style.minHeight = `${Math.round(height)}px`;
        el.style.maxHeight = `${Math.round(height * (item.type === 'sfx' ? 1.5 : 1.38))}px`;

        fitBubbleFontSize(el, el._mctText, width, height * (item.type === 'sfx' ? 1.5 : 1.38), item.type);
      }
    }
  }

  function scheduleLayout() {
    if (document.hidden) {
      layoutAll();
      return;
    }
    if (state.layoutRaf) return;
    state.layoutRaf = requestAnimationFrame(layoutAll);
  }

  async function translateBatch(batch, opts = {}) {
    if (batch.status === 'loading') return;
    batch.status = 'loading';
    batch.error = '';
    batch.errorCode = '';
    batch.lastAttemptedEngine = opts.forceEngine || state.settings?.provider || 'gemini';
    state.activeCount += 1;
    renderBatchBadge(batch);
    updateMiniBar();

    try {
      await ensureBatchImagesReady(batch);
      const validUrls = batch.urls.filter(Boolean);
      if (!validUrls.length) throw new Error('图片地址为空');

      const needRepairIndices = [];
      if (state.settings?.repairTimedOutImages !== false) {
        batch.imgs.forEach((im, idx) => {
          if (isSlotTimedOutOrBroken(im)) needRepairIndices.push(idx);
        });
      }

      const res = await sendBgWithTimeout('TRANSLATE_BATCH', {
        batchId: batch.id,
        urls: validUrls,
        needRepairIndices,
        forceEngine: opts.forceEngine || '',
        skipCache: !!(opts.skipCache || batch.skipCacheOnce),
        pageUrl: location.href
      }, 65000);
      batch.skipCacheOnce = false;

      if (res?.repairDataUrls) {
        applyImageRepairs(batch, res.repairDataUrls);
      } else if (res?.data?.repairDataUrls) {
        applyImageRepairs(batch, res.data.repairDataUrls);
      }

      if (!res?.ok) {
        const err = new Error(res?.error || '翻译失败');
        err.code = res?.code || 'ERROR';
        throw err;
      }
      const d = res.data;
      batch.status = 'done';
      batch.items = d.items || [];
      batch.engineUsed = d.engineUsed || 'gemini';
      batch.modelUsed = d.modelUsed || '';
      batch.reason = d.reason || '';
      batch.fromCache = !!d.fromCache;
      batch.sliceOffsets = d.sliceOffsets || [];
      if (batch.engineUsed === 'gemini' && batch.modelUsed) {
        state.activeModelLabel = batch.modelUsed;
      } else if (batch.engineUsed === 'openai' && batch.modelUsed) {
        state.activeModelLabel = batch.modelUsed;
      }
      state.lastError = '';
      renderBatchBadge(batch);
      renderBatchBubbles(batch);
    } catch (err) {
      batch.status = 'error';
      batch.error = err?.message || String(err);
      batch.errorCode = err?.code || 'ERROR';
      state.lastError = batch.error;
      renderBatchBadge(batch);
      layoutAll();
    } finally {
      state.activeCount = Math.max(0, state.activeCount - 1);
      updateMiniBar();
      if (state.settings?.enabled && state.settings?.autoTranslateOnScroll && !state.paused) {
        kickVisibleBatches();
      }
    }
  }

  async function translateAllBatches() {
    if (!state.batches.length) buildBatches(true);
    for (const b of state.batches) {
      if (state.paused) break;
      if (b.status === 'idle' || b.status === 'error') {
        await translateBatch(b);
      }
    }
  }

  function applySettings(next) {
    const prevBatchSize = state.settings?.batchSize;
    const prevLang = `${state.settings?.sourceLang}|${state.settings?.targetLang}|${state.settings?.translateSfx}`;
    state.settings = next;
    syncOverlayVisibility();
    ensureMiniBar();

    if (prevBatchSize && prevBatchSize !== next.batchSize) {
      buildBatches(true);
    } else if (prevLang && prevLang !== `${next.sourceLang}|${next.targetLang}|${next.translateSfx}`) {
      buildBatches(true);
    } else {
      for (const b of state.batches) {
        renderBatchBadge(b);
        if (b.items.length) renderBatchBubbles(b);
      }
    }

    if (next.enabled && next.autoTranslateOnScroll && !state.paused) {
      kickVisibleBatches();
    }
    updateMiniBar();
  }

  // 被动滚屏监听：确保往下翻到哪都精确触发“当前屏 + preloadPages”并把角标保持在可见位置
  window.addEventListener('scroll', () => {
    scheduleLayout();
    clearTimeout(state.scrollTimer);
    state.scrollTimer = setTimeout(() => {
      if (state.settings?.enabled && state.settings?.autoTranslateOnScroll && !state.paused) {
        kickVisibleBatches();
      }
    }, 150);
  }, { passive: true });

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Alt' && !state.peekHold) {
      state.peekHold = true;
      syncOverlayVisibility();
    }
  });
  window.addEventListener('keyup', (e) => {
    if (e.key === 'Alt' && state.peekHold) {
      state.peekHold = false;
      syncOverlayVisibility();
    }
  });
  window.addEventListener('blur', () => {
    if (state.peekHold) {
      state.peekHold = false;
      syncOverlayVisibility();
    }
  });
  window.addEventListener('resize', scheduleLayout);

  state.mutObserver = new MutationObserver(() => {
    clearTimeout(state.rescanTimer);
    state.rescanTimer = setTimeout(() => {
      buildBatches(false);
    }, 600);
  });

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.target !== 'content') return;
    (async () => {
      try {
        if (msg.type === 'SETTINGS_CHANGED') {
          applySettings(msg.payload);
          sendResponse({ ok: true });
        } else if (msg.type === 'FORCE_SCAN') {
          state.minibarDismissed = false;
          state.paused = false;
          buildBatches(true);
          ensureMiniBar();
          kickVisibleBatches();
          sendResponse({ ok: true, count: state.batches.length });
        } else if (msg.type === 'TRANSLATE_ALL') {
          state.paused = false;
          translateAllBatches();
          sendResponse({ ok: true, count: state.batches.length });
        } else if (msg.type === 'RETRANSLATE_ALL') {
          state.paused = false;
          for (const b of state.batches) {
            if (b.status === 'done' || b.status === 'error') {
              b.status = 'idle';
              b.skipCacheOnce = true;
            }
          }
          kickVisibleBatches({ skipCache: true });
          sendResponse({ ok: true });
        } else if (msg.type === 'GET_PAGE_STATUS') {
          sendResponse({
            ok: true,
            data: {
              totalBatches: state.batches.length,
              doneBatches: state.batches.filter(b => b.status === 'done').length,
              errorBatches: state.batches.filter(b => b.status === 'error').length,
              activeCount: state.activeCount,
              paused: state.paused,
              totalImages: state.allImgs.length
            }
          });
        } else if (msg.type === 'TOGGLE_MINIBAR') {
          state.minibarDismissed = false;
          ensureMiniBar();
          sendResponse({ ok: true });
        }
      } catch (err) {
        sendResponse({ ok: false, error: err?.message || String(err) });
      }
    })();
    return true;
  });

  window.__MCT_FORCE_SCAN__ = () => {
    state.minibarDismissed = false;
    state.paused = false;
    buildBatches(true);
    ensureMiniBar();
    kickVisibleBatches();
  };

  async function init() {
    const res = await sendBgWithTimeout('GET_RUNTIME_STATUS', null, 10000);
    if (!res?.ok) return;
    state.settings = res.data.settings;
    state.activeModelLabel = res.data.runtime?.resolvedGeminiModel || '';
    state.lastError = res.data.runtime?.lastError || '';
    ensureOverlayRoot();
    ensureMiniBar();
    buildBatches(true);
    if (state.settings.enabled && state.settings.autoTranslateOnScroll) {
      kickVisibleBatches();
    }
    state.mutObserver.observe(document.body, { childList: true, subtree: true });
  }

  init().catch(() => {});
})();
