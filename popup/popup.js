import { DEFAULT_UI_LANG, normalizeUiLang, t } from '../shared/i18n.js';

const $ = (id) => document.getElementById(id);

const BUILTIN_HOST_RE = /(^|\.)miwumh\.com$/i;

let activeTab = null;
let currentSettings = null;
let currentRuntime = {};
let currentCache = { count: 0 };
let currentUiLang = DEFAULT_UI_LANG;
let lastPageState = { kind: 'checking' };
let toastTimer = 0;

function tr(key, vars) {
  return t(currentUiLang, key, vars);
}

function showToast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 1800);
}

async function sendBg(type, payload) {
  const res = await chrome.runtime.sendMessage({ target: 'background', type, payload });
  if (!res?.ok) throw new Error(res?.error || tr('commonError'));
  return res.data;
}

function getOriginInfo(url) {
  try {
    const u = new URL(url);
    if (!['http:', 'https:'].includes(u.protocol)) return null;
    return {
      originPattern: `${u.origin}/*`,
      hostname: u.hostname
    };
  } catch {
    return null;
  }
}

async function isOriginAllowed(originInfo) {
  if (!originInfo) return false;
  if (BUILTIN_HOST_RE.test(originInfo.hostname)) return true;
  try {
    return await chrome.permissions.contains({ origins: [originInfo.originPattern] });
  } catch {
    return false;
  }
}

function setOptionText(selectId, value, label) {
  const opt = $(selectId)?.querySelector(`option[value="${value}"]`);
  if (opt) opt.textContent = label;
}

function updateEngineHint(settings, runtime) {
  const el = $('engineHint');
  if (!settings) {
    el.textContent = tr('commonLoading');
    return;
  }
  if (settings.provider === 'gemini') {
    if (settings.geminiApiKey?.trim()) {
      el.textContent = settings.geminiModel === 'auto'
        ? (runtime?.resolvedGeminiModel
          ? tr('engineHintAutoActive', { model: runtime.resolvedGeminiModel })
          : tr('engineHintAuto'))
        : settings.geminiModel;
    } else {
      el.textContent = tr('engineHintNoKey');
    }
  } else if (settings.provider === 'openai') {
    el.textContent = settings.openaiModel || tr('engineHintNoModel');
  } else {
    el.textContent = tr('engineHintOffline');
  }
}

function setStatusUI({ dot = '', text, action = null }) {
  $('pageDot').className = dot ? `status-dot ${dot}` : 'status-dot';
  $('pageStatus').textContent = text;
  $('btnReloadTab').classList.toggle('hidden', action !== 'reload');
  $('btnEnableSite').classList.toggle('hidden', action !== 'enable');
  $('btnShowBar').classList.toggle('hidden', action !== 'showBar');
}

function renderPageState() {
  const s = lastPageState;
  if (s.kind === 'checking') {
    setStatusUI({ text: tr('statusChecking') });
  } else if (s.kind === 'unsupported') {
    setStatusUI({ text: tr('statusUnsupported') });
  } else if (s.kind === 'needs_reload') {
    setStatusUI({ dot: 'warn', text: tr('statusNeedsReload'), action: 'reload' });
  } else if (s.kind === 'ungranted') {
    setStatusUI({ dot: 'warn', text: tr('statusUngranted'), action: 'enable' });
  } else if (s.kind === 'no_images') {
    setStatusUI({ dot: 'warn', text: tr('statusNoImages'), action: 'showBar' });
  } else if (s.kind === 'mounted') {
    const key = s.activeCount > 0 ? 'statusBusy' : (s.paused ? 'statusPaused' : 'statusReady');
    const errSuffix = s.errorBatches > 0 ? tr('statusErrorSuffix', { count: s.errorBatches }) : '';
    const dot = s.errorBatches > 0 ? 'err' : (s.activeCount > 0 ? 'warn' : 'ok');
    setStatusUI({
      dot,
      text: `${tr(key, { done: s.doneBatches, total: s.totalBatches })}${errSuffix}`,
      action: 'showBar'
    });
  }
}

function applyI18n() {
  document.documentElement.lang = currentUiLang === 'en' ? 'en' : 'zh-CN';
  document.title = tr('brandName');

  $('brandTitle').textContent = tr('popupTitle');
  $('btnUiLang').textContent = tr('langToggle');
  $('btnUiLang').title = tr('langToggleTitle');
  $('enabledSwitchLabel').title = tr('popupToggleTitle');
  $('enabledToggle').setAttribute('aria-label', tr('popupToggleTitle'));

  $('btnReloadTab').textContent = tr('btnReloadPage');
  $('btnEnableSite').textContent = tr('btnEnableSite');
  $('btnShowBar').textContent = tr('btnShowBar');

  $('lblSourceLang').textContent = tr('popupSourceLang');
  setOptionText('sourceLang', 'auto', tr('langAuto'));
  setOptionText('sourceLang', 'en', tr('langEn'));
  setOptionText('sourceLang', 'ko', tr('langKo'));
  setOptionText('sourceLang', 'ja', tr('langJa'));

  $('lblTargetLang').textContent = tr('popupTargetLang');
  setOptionText('targetLang', 'zh-CN', tr('langZhCN'));
  setOptionText('targetLang', 'zh-TW', tr('langZhTW'));

  $('lblProvider').textContent = tr('popupEngine');
  setOptionText('provider', 'gemini', tr('engineGemini'));
  setOptionText('provider', 'openai', tr('engineOpenai'));
  setOptionText('provider', 'fallback', tr('engineOffline'));

  $('lblBatchSize').textContent = tr('popupBatchSize');
  $('lblPreloadPages').textContent = tr('popupPreload');
  $('lblFontScale').textContent = tr('popupFontScale');

  $('batchSizeVal').textContent = tr('popupUnitPages', { n: $('batchSize').value });
  $('preloadPagesVal').textContent = tr('popupUnitPages', { n: $('preloadPages').value });
  $('fontScaleVal').textContent = tr('popupUnitPercent', { n: $('fontScale').value });

  $('btnTranslateAll').textContent = tr('popupBtnTranslateAll');
  $('btnRetranslate').textContent = tr('popupBtnRetranslate');
  $('btnOpenOptions').textContent = tr('popupBtnOptions');

  $('usageStats').textContent = tr('popupFooterUsage', {
    ai: currentRuntime?.dailyGeminiCalls || 0,
    offline: currentRuntime?.dailyFallbackCalls || 0
  });
  $('cacheStats').textContent = tr('popupFooterCache', { count: currentCache?.count || 0 });

  updateEngineHint(currentSettings, currentRuntime);
  renderPageState();
}

function fillForm(settings, runtime, cache) {
  currentSettings = settings;
  currentRuntime = runtime || {};
  currentCache = cache || { count: 0 };
  currentUiLang = normalizeUiLang(settings.uiLang);

  $('enabledToggle').checked = !!settings.enabled;
  $('sourceLang').value = settings.sourceLang || 'auto';
  $('targetLang').value = settings.targetLang || 'zh-CN';
  $('provider').value = settings.provider || 'gemini';

  $('batchSize').value = settings.batchSize ?? 5;
  $('preloadPages').value = settings.preloadPages ?? 5;
  $('fontScale').value = settings.fontScale ?? 100;

  applyI18n();
}

async function refreshTabStatus() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  activeTab = tab || null;

  const originInfo = tab?.url ? getOriginInfo(tab.url) : null;
  if (!tab?.id || !originInfo) {
    lastPageState = { kind: 'unsupported' };
    renderPageState();
    return;
  }

  try {
    const res = await chrome.tabs.sendMessage(tab.id, { target: 'content', type: 'GET_PAGE_STATUS' });
    if (res?.ok) {
      const d = res.data || {};
      if (!d.totalBatches) {
        lastPageState = { kind: 'no_images' };
      } else {
        lastPageState = {
          kind: 'mounted',
          totalBatches: d.totalBatches,
          doneBatches: d.doneBatches || 0,
          errorBatches: d.errorBatches || 0,
          activeCount: d.activeCount || 0,
          paused: !!d.paused
        };
      }
      renderPageState();
      return;
    }
  } catch {
    // Content script not reachable (extension reloaded or site not yet authorized)
  }

  const allowed = await isOriginAllowed(originInfo);
  lastPageState = { kind: allowed ? 'needs_reload' : 'ungranted' };
  renderPageState();
}

async function savePatch(patch, toastKey, toastVars) {
  try {
    const next = await sendBg('UPDATE_SETTINGS', patch);
    const status = await sendBg('GET_RUNTIME_STATUS');
    fillForm(next, status.runtime, status.cache);
    if (toastKey) showToast(tr(toastKey, toastVars));
  } catch (err) {
    showToast(err.message);
  }
}

function bindEvents() {
  $('btnUiLang').addEventListener('click', () => {
    const nextLang = currentUiLang === 'en' ? 'zh' : 'en';
    currentUiLang = nextLang;
    applyI18n();
    savePatch({ uiLang: nextLang });
  });

  $('enabledToggle').addEventListener('change', (e) => {
    savePatch({ enabled: e.target.checked }, e.target.checked ? 'popupToastEnabled' : 'popupToastDisabled');
  });
  $('sourceLang').addEventListener('change', (e) => {
    savePatch({ sourceLang: e.target.value }, 'popupToastSourceChanged');
  });
  $('targetLang').addEventListener('change', (e) => {
    savePatch({ targetLang: e.target.value }, 'popupToastTargetChanged');
  });
  $('provider').addEventListener('change', (e) => {
    savePatch({ provider: e.target.value }, 'popupToastEngineChanged');
  });

  $('batchSize').addEventListener('input', (e) => {
    $('batchSizeVal').textContent = tr('popupUnitPages', { n: e.target.value });
  });
  $('batchSize').addEventListener('change', (e) => {
    savePatch({ batchSize: Number(e.target.value) }, 'popupToastBatchChanged', { n: e.target.value });
  });

  $('preloadPages').addEventListener('input', (e) => {
    $('preloadPagesVal').textContent = tr('popupUnitPages', { n: e.target.value });
  });
  $('preloadPages').addEventListener('change', (e) => {
    savePatch({ preloadPages: Number(e.target.value) }, 'popupToastPreloadChanged', { n: e.target.value });
  });

  $('fontScale').addEventListener('input', (e) => {
    $('fontScaleVal').textContent = tr('popupUnitPercent', { n: e.target.value });
  });
  $('fontScale').addEventListener('change', (e) => {
    savePatch({ fontScale: Number(e.target.value) }, 'popupToastFontChanged', { n: e.target.value });
  });

  $('btnReloadTab').addEventListener('click', () => {
    if (!activeTab?.id) return;
    showToast(tr('popupToastReloading'));
    chrome.tabs.reload(activeTab.id);
    window.close();
  });

  // Must invoke chrome.permissions.request synchronously in click handler (no await before it)
  $('btnEnableSite').addEventListener('click', () => {
    if (!activeTab?.id || !activeTab?.url) return;
    const originInfo = getOriginInfo(activeTab.url);
    if (!originInfo) return;
    const { originPattern } = originInfo;
    const tabId = activeTab.id;
    chrome.permissions.request({ origins: [originPattern] }, async (granted) => {
      if (!granted) {
        showToast(tr('popupToastPermDenied'));
        return;
      }
      try {
        const nextHosts = Array.from(new Set([...(currentSettings?.extraHosts || []), originPattern]));
        await sendBg('UPDATE_SETTINGS', { extraHosts: nextHosts });
        await sendBg('INJECT_TAB', { tabId, originPattern });
        showToast(tr('popupToastSiteEnabled'));
        setTimeout(refreshTabStatus, 300);
      } catch (err) {
        showToast(err.message);
      }
    });
  });

  $('btnShowBar').addEventListener('click', async () => {
    if (!activeTab?.id) return;
    try {
      await savePatch({ showMiniBar: true });
      await chrome.tabs.sendMessage(activeTab.id, { target: 'content', type: 'TOGGLE_MINIBAR' });
      showToast(tr('popupToastBarRestored'));
    } catch {
      showToast(tr('statusNeedsReload'));
    }
  });

  $('btnTranslateAll').addEventListener('click', async () => {
    if (!activeTab?.id) return;
    try {
      await chrome.tabs.sendMessage(activeTab.id, { target: 'content', type: 'TRANSLATE_ALL' });
      showToast(tr('popupToastTranslateAll'));
    } catch {
      showToast(lastPageState.kind === 'needs_reload' ? tr('statusNeedsReload') : tr('popupToastEnableFirst'));
    }
  });

  $('btnRetranslate').addEventListener('click', async () => {
    if (!activeTab?.id) return;
    try {
      await chrome.tabs.sendMessage(activeTab.id, { target: 'content', type: 'RETRANSLATE_ALL' });
      showToast(tr('popupToastRetranslate'));
    } catch {
      showToast(lastPageState.kind === 'needs_reload' ? tr('statusNeedsReload') : tr('popupToastEnableFirst'));
    }
  });

  $('btnOpenOptions').addEventListener('click', () => {
    chrome.runtime.openOptionsPage();
  });
}

async function init() {
  bindEvents();
  const status = await sendBg('GET_RUNTIME_STATUS');
  fillForm(status.settings, status.runtime, status.cache);
  await refreshTabStatus();
}

init().catch((err) => showToast(err.message));
