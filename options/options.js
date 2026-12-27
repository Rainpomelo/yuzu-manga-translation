import { GEMINI_FALLBACK_SEED_MODELS, getFreeQuotaMeta } from '../shared/constants.js';
import { DEFAULT_UI_LANG, normalizeUiLang, t } from '../shared/i18n.js';

const EXPECTED_SW_VERSION = '1.3.3';

function clampInterval(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return 800;
  return Math.max(0, Math.min(30000, Math.round(n)));
}
const $ = id => document.getElementById(id);

let currentUiLang = DEFAULT_UI_LANG;
let latestRuntime = null;
let latestCacheCount = 0;
let latestHosts = [];
let geminiKeys = [];
let keyPoolState = { rrIndex: 0, keys: {} };
let keyRowUiState = {}; // { [id]: { show: boolean, tempStatus?: { cls, text } } }
let keyCountdownTimer = 0;
let swMismatchVersion = null;
let lastAutoSaveState = { kind: 'idle' };
let lastGeminiMetaOverride = null;
let lastGeminiTestState = null;
let lastOpenaiTestState = null;

let toastTimer = 0;
let autoSaveTimer = 0;
let autoFetchTimer = 0;
let lastFetchedKey = '';
let isFetchingModels = false;
let pendingPatch = {};

function tr(key, vars) {
  return t(currentUiLang, key, vars);
}

function showToast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2200);
}

async function sendBg(type, payload) {
  const res = await chrome.runtime.sendMessage({ target: 'background', type, payload });
  if (!res?.ok) throw new Error(res?.error || tr('commonError'));
  return res.data;
}

function renderTestResult(elId, state) {
  const el = $(elId);
  if (!el) return;
  if (!state) {
    el.className = 'test-result';
    el.textContent = '';
    return;
  }
  const cls = state.kind === 'pending' ? 'pending' : (state.kind === 'ok' ? 'ok' : 'err');
  el.className = `test-result ${cls}`;
  el.textContent = tr(state.key, state.vars);
}

function setGeminiTest(kind, key, vars) {
  lastGeminiTestState = { kind, key, vars };
  renderTestResult('geminiTestResult', lastGeminiTestState);
}

function setOpenaiTest(kind, key, vars) {
  lastOpenaiTestState = { kind, key, vars };
  renderTestResult('openaiTestResult', lastOpenaiTestState);
}

function renderAutoSaveStatus() {
  const el = $('autoSaveStatus');
  if (!el) return;
  if (lastAutoSaveState.kind === 'saving') {
    el.className = 'save-hint';
    el.textContent = tr('optAutoSaveSaving');
  } else if (lastAutoSaveState.kind === 'saved') {
    el.className = 'save-hint';
    el.textContent = tr('optAutoSaveSaved', { time: formatTime(lastAutoSaveState.ts) });
  } else if (lastAutoSaveState.kind === 'failed') {
    el.className = 'save-hint err';
    el.textContent = tr('optAutoSaveFailed', { error: lastAutoSaveState.error });
  } else {
    el.className = 'save-hint';
    el.textContent = tr('optAutoSaveIdle');
  }
}

function renderCacheStats(count) {
  latestCacheCount = count || 0;
  $('headStats').textContent = tr('optionsHeadCache', { count: latestCacheCount });
  $('cacheDetail').textContent = tr('optCacheDetail', { count: latestCacheCount });
}

function renderSwMismatchBanner() {
  const banner = $('swMismatchBanner');
  if (swMismatchVersion === null) {
    banner.classList.add('hidden');
    return;
  }
  banner.classList.remove('hidden');
  $('swMismatchText').textContent = tr('optionsSwMismatch', {
    current: swMismatchVersion || (currentUiLang === 'en' ? 'legacy' : '旧版'),
    expected: EXPECTED_SW_VERSION
  });
}

function formatTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const p = n => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function formatQuotaLabel(rawLabel) {
  if (!rawLabel) return '';
  return currentUiLang === 'en' ? rawLabel.replace(/、/g, ', ') : rawLabel;
}

function updateKeyToggleLabel(btnId, inputId) {
  const showing = $(inputId).type === 'text';
  $(btnId).textContent = tr(showing ? 'commonHide' : 'commonShow');
}

function getFirstValidGeminiKey() {
  const found = geminiKeys.find(k => (k.key || '').trim());
  return found ? found.key.trim() : '';
}

function getNormalizedKeysForSave() {
  return geminiKeys.map((item, idx) => ({
    id: item.id || `k_${Date.now().toString(36)}_${idx}`,
    label: String(item.label || '').trim(),
    key: String(item.key || '').trim()
  }));
}

function formatCooldownShort(ms) {
  const sec = Math.max(1, Math.ceil(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.ceil(sec / 60);
  if (min < 60) return `${min}m`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m ? `${h}h${m}m` : `${h}h`;
}

function computeKeyBadge(item) {
  const ui = keyRowUiState[item.id];
  if (ui?.tempStatus) return ui.tempStatus;
  if (!(item.key || '').trim()) {
    return { cls: '', text: tr('optGeminiKeyStatusEmpty'), title: '' };
  }
  const st = keyPoolState?.keys?.[item.id];
  if (!st) return { cls: 'ok', text: tr('optGeminiKeyStatusReady'), title: '' };
  if (st.cooldownKind === 'auth') {
    return { cls: 'err', text: tr('optGeminiKeyStatusAuth'), title: st.cooldownReason || '' };
  }
  const remain = (st.cooldownUntil || 0) - Date.now();
  if (remain > 0) {
    const tStr = formatCooldownShort(remain);
    const label = st.cooldownKind === 'rpd'
      ? tr('optGeminiKeyStatusRpd', { time: tStr })
      : tr('optGeminiKeyStatusCooldown', { time: tStr });
    return { cls: 'warn', text: label, title: st.cooldownReason || '' };
  }
  return { cls: 'ok', text: tr('optGeminiKeyStatusReady'), title: '' };
}

function syncKeyCountdownTimer() {
  const now = Date.now();
  const hasCooling = geminiKeys.some(item => {
    const st = keyPoolState?.keys?.[item.id];
    return st && st.cooldownKind !== 'auth' && (st.cooldownUntil || 0) > now;
  });
  if (hasCooling && !keyCountdownTimer) {
    keyCountdownTimer = setInterval(() => {
      updateKeyStatusBadges();
    }, 1000);
  } else if (!hasCooling && keyCountdownTimer) {
    clearInterval(keyCountdownTimer);
    keyCountdownTimer = 0;
  }
}

function updateKeyStatusBadges() {
  const box = $('geminiKeysList');
  if (!box) return;
  for (const item of geminiKeys) {
    const el = box.querySelector(`[data-key-status="${item.id}"]`);
    if (!el) continue;
    const badge = computeKeyBadge(item);
    el.className = `key-status${badge.cls ? ` ${badge.cls}` : ''}`;
    el.textContent = badge.text;
    el.title = badge.title || '';
  }
  syncKeyCountdownTimer();
}

function renderGeminiKeysList() {
  const box = $('geminiKeysList');
  if (!box) return;
  box.textContent = '';

  if (!geminiKeys.length) {
    const empty = document.createElement('div');
    empty.className = 'keys-empty';
    empty.textContent = tr('optGeminiKeysEmpty');
    box.appendChild(empty);
    syncKeyCountdownTimer();
    return;
  }

  geminiKeys.forEach((item, idx) => {
    if (!item.id) item.id = `k_${Date.now().toString(36)}_${idx}`;
    const ui = keyRowUiState[item.id] || (keyRowUiState[item.id] = { show: false });

    const row = document.createElement('div');
    row.className = 'key-row';

    const labelInput = document.createElement('input');
    labelInput.type = 'text';
    labelInput.className = 'key-label-input';
    labelInput.value = item.label || '';
    labelInput.placeholder = tr('optGeminiKeyLabelPlaceholder');
    labelInput.addEventListener('input', () => {
      item.label = labelInput.value;
      queueAutoSave({ geminiApiKeys: getNormalizedKeysForSave() }, false);
    });

    const keyInput = document.createElement('input');
    keyInput.type = ui.show ? 'text' : 'password';
    keyInput.className = 'key-secret-input';
    keyInput.value = item.key || '';
    keyInput.placeholder = tr('optGeminiKeyPlaceholder');
    keyInput.autocomplete = 'off';
    keyInput.spellcheck = false;
    const handleKeyEdit = (immediate) => {
      item.key = keyInput.value.trim();
      delete ui.tempStatus;
      // 改密钥时清空本地旧失效提示
      if (keyPoolState?.keys?.[item.id]) {
        delete keyPoolState.keys[item.id];
      }
      updateSwitchToGeminiTip();
      updateKeyStatusBadges();
      queueAutoSave({ geminiApiKeys: getNormalizedKeysForSave() }, immediate);
      if (item.key) scheduleAutoFetchModels(item.key);
    };
    keyInput.addEventListener('input', () => handleKeyEdit(false));
    keyInput.addEventListener('change', () => handleKeyEdit(true));
    keyInput.addEventListener('paste', () => {
      setTimeout(() => {
        item.key = keyInput.value.trim();
        delete ui.tempStatus;
        if (keyPoolState?.keys?.[item.id]) delete keyPoolState.keys[item.id];
        updateSwitchToGeminiTip();
        updateKeyStatusBadges();
        queueAutoSave({ geminiApiKeys: getNormalizedKeysForSave() }, true);
        if (item.key) autoFetchModelsForKey(item.key, true).catch(() => {});
      }, 30);
    });

    const status = document.createElement('span');
    status.dataset.keyStatus = item.id;
    const badge = computeKeyBadge(item);
    status.className = `key-status${badge.cls ? ` ${badge.cls}` : ''}`;
    status.textContent = badge.text;
    status.title = badge.title || '';

    const actions = document.createElement('div');
    actions.className = 'key-row-actions';

    const btnToggle = document.createElement('button');
    btnToggle.type = 'button';
    btnToggle.className = 'btn btn-secondary btn-xs';
    btnToggle.textContent = tr(ui.show ? 'commonHide' : 'commonShow');
    btnToggle.addEventListener('click', () => {
      ui.show = !ui.show;
      keyInput.type = ui.show ? 'text' : 'password';
      btnToggle.textContent = tr(ui.show ? 'commonHide' : 'commonShow');
    });

    const btnTest = document.createElement('button');
    btnTest.type = 'button';
    btnTest.className = 'btn btn-secondary btn-xs';
    btnTest.textContent = tr('optBtnTest');
    btnTest.addEventListener('click', async () => {
      const apiKey = (item.key || '').trim();
      if (!apiKey) {
        setGeminiTest('err', 'optGeminiTestNeedKey');
        return;
      }
      const keepCustomOpen = $('geminiModelSelect').value === '__custom__';
      const selected = getSelectedGeminiModel();
      if (/\s/.test(selected)) {
        setGeminiTest('err', 'optGeminiTestSpaceErr', { model: selected });
        return;
      }
      await queueAutoSave({ geminiApiKeys: getNormalizedKeysForSave(), geminiModel: selected }, true);
      btnTest.disabled = true;
      ui.tempStatus = { cls: 'warn', text: tr('optGeminiKeyStatusTesting'), title: '' };
      updateKeyStatusBadges();
      try {
        const res = await sendBg('TEST_CONNECTION', {
          provider: 'gemini',
          geminiApiKey: apiKey,
          geminiKeyId: item.id,
          geminiModel: selected
        });
        ui.tempStatus = { cls: 'ok', text: tr('optGeminiKeyStatusOk', { ms: res.latencyMs }), title: res.model };
        const st = await sendBg('GET_RUNTIME_STATUS');
        latestRuntime = { ...st.runtime, resolvedGeminiModel: res.model };
        keyPoolState = st.keyPool || keyPoolState;
        lastGeminiMetaOverride = null;
        renderGeminiModelDropdown(latestRuntime.geminiModelsList, selected, latestRuntime, keepCustomOpen);
        const key = !/flash/i.test(res.model) ? 'optGeminiTestOkSlow' : 'optGeminiTestOk';
        setGeminiTest('ok', key, { model: `${item.label || `Key ${idx + 1}`} / ${res.model}`, ms: res.latencyMs });
      } catch (err) {
        delete ui.tempStatus;
        const st = await sendBg('GET_RUNTIME_STATUS').catch(() => null);
        if (st?.keyPool) keyPoolState = st.keyPool;
        setGeminiTest('err', 'optGeminiTestFail', { error: `${item.label || `Key ${idx + 1}`}: ${err.message}` });
      } finally {
        btnTest.disabled = false;
        updateKeyStatusBadges();
      }
    });

    const btnDel = document.createElement('button');
    btnDel.type = 'button';
    btnDel.className = 'btn btn-secondary btn-xs';
    btnDel.textContent = tr('commonRemove');
    btnDel.addEventListener('click', () => {
      geminiKeys = geminiKeys.filter(x => x.id !== item.id);
      delete keyRowUiState[item.id];
      renderGeminiKeysList();
      updateSwitchToGeminiTip();
      queueAutoSave({ geminiApiKeys: getNormalizedKeysForSave() }, true);
    });

    actions.append(btnToggle, btnTest, btnDel);
    row.append(labelInput, keyInput, status, actions);
    box.appendChild(row);
  });

  syncKeyCountdownTimer();
}

function updateSwitchToGeminiTip() {
  const hasKey = !!getFirstValidGeminiKey();
  const isFallback = $('provider').value === 'fallback';
  $('switchToGeminiTip').classList.toggle('hidden', !(hasKey && isFallback));
}

function queueAutoSave(patch, immediate = false) {
  pendingPatch = { ...pendingPatch, ...patch };
  lastAutoSaveState = { kind: 'saving' };
  renderAutoSaveStatus();
  clearTimeout(autoSaveTimer);
  if (immediate) {
    return flushAutoSave();
  }
  autoSaveTimer = setTimeout(() => {
    flushAutoSave().catch(() => {});
  }, 250);
  return Promise.resolve();
}

async function flushAutoSave() {
  clearTimeout(autoSaveTimer);
  if (!Object.keys(pendingPatch).length) return;
  const patch = pendingPatch;
  pendingPatch = {};
  try {
    await sendBg('UPDATE_SETTINGS', patch);
    lastAutoSaveState = { kind: 'saved', ts: Date.now() };
    renderAutoSaveStatus();
    updateSwitchToGeminiTip();
  } catch (err) {
    lastAutoSaveState = { kind: 'failed', error: err.message };
    renderAutoSaveStatus();
  }
}

function renderGeminiMeta(selectedModel, runtime) {
  if (lastGeminiMetaOverride?.kind === 'fetching') {
    $('geminiModelMeta').textContent = tr('optGeminiMetaFetching');
    return;
  }
  if (lastGeminiMetaOverride?.kind === 'error') {
    $('geminiModelMeta').textContent = tr('optGeminiMetaFetchFail', { error: lastGeminiMetaOverride.error });
    return;
  }
  const parts = [];
  if (runtime?.resolvedGeminiModel) {
    parts.push(tr('optGeminiMetaActive', { model: runtime.resolvedGeminiModel }));
  }
  if (runtime?.geminiModelsList?.length) {
    parts.push(tr('optGeminiMetaCached', {
      count: runtime.geminiModelsList.length,
      time: formatTime(runtime.geminiModelsFetchedAt)
    }));
  } else {
    parts.push(tr('optGeminiMetaEmpty'));
  }
  if (selectedModel && !/flash/i.test(selectedModel) && selectedModel !== 'auto') {
    parts.push(tr('optGeminiMetaSlow'));
  }
  $('geminiModelMeta').textContent = parts.join(' · ');
}

function renderGeminiModelDropdown(modelsList, selectedModel, runtime, keepCustomOpen = false) {
  const sel = $('geminiModelSelect');
  sel.textContent = '';

  const optAuto = document.createElement('option');
  optAuto.value = 'auto';
  optAuto.textContent = runtime?.resolvedGeminiModel
    ? tr('optGeminiModelAutoActive', { model: runtime.resolvedGeminiModel })
    : tr('optGeminiModelAuto');
  sel.appendChild(optAuto);

  const list = modelsList?.length ? modelsList : GEMINI_FALLBACK_SEED_MODELS;
  const freeHigh = list.filter(m => getFreeQuotaMeta(m)?.group === 'high');
  const freeLimited = list.filter(m => getFreeQuotaMeta(m)?.group === 'limited');
  const used = new Set([...freeHigh, ...freeLimited]);
  const gemmaOther = list.filter(m => !used.has(m) && /gemma/i.test(m));
  const otherModels = list.filter(m => !used.has(m) && !/gemma/i.test(m));

  const addGroup = (labelKey, items) => {
    if (!items.length) return;
    const grp = document.createElement('optgroup');
    const label = tr(labelKey);
    grp.label = currentUiLang === 'en' ? `${label} (${items.length})` : `${label}（${items.length}）`;
    for (const m of items) {
      const opt = document.createElement('option');
      opt.value = m;
      const meta = getFreeQuotaMeta(m);
      opt.textContent = meta ? `${m} · ${formatQuotaLabel(meta.label)}` : m;
      grp.appendChild(opt);
    }
    sel.appendChild(grp);
  };

  addGroup('optGeminiGroupHigh', freeHigh);
  addGroup('optGeminiGroupLimited', freeLimited);
  addGroup('optGeminiGroupGemma', gemmaOther);
  addGroup('optGeminiGroupOther', otherModels);

  const optCustom = document.createElement('option');
  optCustom.value = '__custom__';
  optCustom.textContent = tr('optGeminiModelCustom');
  sel.appendChild(optCustom);

  const customWrap = $('geminiCustomModelWrap');
  const customInput = $('geminiCustomModel');

  if (keepCustomOpen) {
    sel.value = '__custom__';
    customWrap.classList.remove('hidden');
  } else if (!selectedModel || selectedModel === 'auto') {
    sel.value = 'auto';
    customWrap.classList.add('hidden');
  } else if (list.includes(selectedModel)) {
    sel.value = selectedModel;
    customWrap.classList.add('hidden');
  } else {
    sel.value = '__custom__';
    customInput.value = selectedModel;
    customWrap.classList.remove('hidden');
  }

  renderGeminiMeta(selectedModel, runtime);
}

function getSelectedGeminiModel() {
  const v = $('geminiModelSelect').value;
  if (v === '__custom__') return $('geminiCustomModel').value.trim() || 'auto';
  return v || 'auto';
}

function renderHosts(hosts) {
  latestHosts = Array.isArray(hosts) ? hosts : [];
  const box = $('extraHostsList');
  box.textContent = '';
  if (!latestHosts.length) {
    const empty = document.createElement('div');
    empty.className = 'hosts-empty';
    empty.textContent = tr('optHostsEmpty');
    box.appendChild(empty);
    return;
  }
  for (const h of latestHosts) {
    const row = document.createElement('div');
    row.className = 'host-item';

    const span = document.createElement('span');
    span.textContent = h;

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-secondary btn-xs';
    btn.textContent = tr('commonRemove');
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      await chrome.permissions.remove({ origins: [h] }).catch(() => {});
      await chrome.runtime.sendMessage({
        target: 'background',
        type: 'UNREGISTER_HOST_SCRIPT',
        payload: { originPattern: h }
      }).catch(() => {});
      try {
        const settings = await sendBg('GET_SETTINGS');
        const next = (settings.extraHosts || []).filter(x => x !== h);
        await sendBg('UPDATE_SETTINGS', { extraHosts: next });
        renderHosts(next);
        showToast(tr('optToastHostRemoved', { host: h }));
      } catch (err) {
        btn.disabled = false;
        showToast(err.message);
      }
    });

    row.append(span, btn);
    box.appendChild(row);
  }
}

function applyI18n(modelOverride = null) {
  document.documentElement.lang = currentUiLang === 'en' ? 'en' : 'zh-CN';
  document.title = tr('optionsTitle');
  $('uiLang').value = currentUiLang;

  for (const el of document.querySelectorAll('[data-i18n]')) {
    el.textContent = tr(el.dataset.i18n);
  }
  for (const el of document.querySelectorAll('[data-i18n-placeholder]')) {
    el.placeholder = tr(el.dataset.i18nPlaceholder);
  }

  updateKeyToggleLabel('btnToggleOpenaiKey', 'openaiApiKey');
  renderGeminiKeysList();
  renderCacheStats(latestCacheCount);
  renderSwMismatchBanner();

  const keepCustomOpen = modelOverride === null && $('geminiModelSelect').value === '__custom__';
  const selectedModel = modelOverride !== null ? modelOverride : getSelectedGeminiModel();
  renderGeminiModelDropdown(latestRuntime?.geminiModelsList, selectedModel, latestRuntime, keepCustomOpen);

  renderHosts(latestHosts);
  renderAutoSaveStatus();
  renderTestResult('geminiTestResult', lastGeminiTestState);
  renderTestResult('openaiTestResult', lastOpenaiTestState);
}

function populate(settings, runtime, cache, keyPool) {
  currentUiLang = normalizeUiLang(settings.uiLang);
  latestRuntime = runtime || null;
  keyPoolState = keyPool || { rrIndex: 0, keys: {} };

  if (Array.isArray(settings.geminiApiKeys) && settings.geminiApiKeys.length) {
    let renamedDefault = false;
    geminiKeys = settings.geminiApiKeys.map((item, idx) => {
      let label = item?.label || '';
      if (/^账号\s*(\d+)$/.test(label.trim())) {
        label = `Key ${RegExp.$1}`;
        renamedDefault = true;
      }
      return {
        id: item?.id || `k_${Date.now().toString(36)}_${idx}`,
        label,
        key: item?.key || ''
      };
    });
    if (renamedDefault) {
      queueAutoSave({ geminiApiKeys: getNormalizedKeysForSave() }, true).catch(() => {});
    }
  } else if (settings.geminiApiKey?.trim()) {
    geminiKeys = [{ id: 'k_default', label: tr('optGeminiKeyDefaultName', { n: 1 }), key: settings.geminiApiKey.trim() }];
  } else {
    geminiKeys = [{ id: `k_${Date.now().toString(36)}_0`, label: tr('optGeminiKeyDefaultName', { n: 1 }), key: '' }];
  }

  $('openaiBaseUrl').value = settings.openaiBaseUrl || 'https://api.openai.com/v1';
  $('openaiApiKey').value = settings.openaiApiKey || '';
  $('openaiModel').value = settings.openaiModel || '';

  $('provider').value = settings.provider || 'gemini';
  $('sourceLang').value = settings.sourceLang || 'auto';
  $('targetLang').value = settings.targetLang || 'zh-CN';
  $('batchSize').value = settings.batchSize ?? 4;
  $('preloadPages').value = settings.preloadPages ?? 4;
  $('minIntervalMs').value = settings.minIntervalMs ?? 800;
  $('maxImageWidth').value = settings.maxImageWidth ?? 960;
  $('jpegQuality').value = settings.jpegQuality ?? 0.86;

  $('autoTranslateOnScroll').checked = !!settings.autoTranslateOnScroll;
  $('repairTimedOutImages').checked = settings.repairTimedOutImages !== false;
  $('autoFallback').checked = !!settings.autoFallback;
  $('translateSfx').checked = !!settings.translateSfx;
  $('enableCache').checked = !!settings.enableCache;

  $('fontScale').value = settings.fontScale ?? 100;
  $('fontScaleVal').textContent = `${$('fontScale').value}%`;
  $('bubbleOpacity').value = settings.bubbleOpacity ?? 0.99;
  $('bubbleOpacityVal').textContent = `${Math.round(Number($('bubbleOpacity').value) * 100)}%`;
  $('showBatchBadges').checked = !!settings.showBatchBadges;
  $('showMiniBar').checked = !!settings.showMiniBar;

  latestCacheCount = cache?.count || 0;
  latestHosts = settings.extraHosts || [];
  applyI18n(settings.geminiModel || 'auto');
  updateSwitchToGeminiTip();
}

function collectPayload() {
  return {
    uiLang: currentUiLang,
    geminiApiKeys: getNormalizedKeysForSave(),
    geminiModel: getSelectedGeminiModel(),
    openaiBaseUrl: $('openaiBaseUrl').value.trim(),
    openaiApiKey: $('openaiApiKey').value.trim(),
    openaiModel: $('openaiModel').value.trim(),
    provider: $('provider').value,
    sourceLang: $('sourceLang').value,
    targetLang: $('targetLang').value,
    batchSize: Math.max(1, Math.min(6, Number($('batchSize').value) || 4)),
    preloadPages: Math.max(0, Math.min(24, Number($('preloadPages').value) || 0)),
    minIntervalMs: clampInterval($('minIntervalMs').value),
    maxImageWidth: Math.max(640, Math.min(1280, Number($('maxImageWidth').value) || 960)),
    jpegQuality: Math.max(0.6, Math.min(0.95, Number($('jpegQuality').value) || 0.86)),
    autoTranslateOnScroll: $('autoTranslateOnScroll').checked,
    repairTimedOutImages: $('repairTimedOutImages').checked,
    autoFallback: $('autoFallback').checked,
    translateSfx: $('translateSfx').checked,
    enableCache: $('enableCache').checked,
    fontScale: Number($('fontScale').value) || 100,
    bubbleOpacity: Number($('bubbleOpacity').value) || 0.99,
    showBatchBadges: $('showBatchBadges').checked,
    showMiniBar: $('showMiniBar').checked
  };
}

function bindToggleKey(btnId, inputId) {
  $(btnId).addEventListener('click', () => {
    const inp = $(inputId);
    inp.type = inp.type === 'text' ? 'password' : 'text';
    updateKeyToggleLabel(btnId, inputId);
  });
}

function bindAutoSaveField(id, eventName, getPatch) {
  $(id).addEventListener(eventName, () => {
    queueAutoSave(getPatch(), eventName === 'change');
  });
}

async function autoFetchModelsForKey(apiKey, silent = false) {
  const key = (apiKey || '').trim();
  if (!/^AIza[0-9A-Za-z\-_]{20,}$/.test(key)) return;
  if (isFetchingModels) return;
  if (silent && key === lastFetchedKey) return;

  isFetchingModels = true;
  if (!silent) {
    setGeminiTest('pending', 'optGeminiMetaFetching');
  } else {
    lastGeminiMetaOverride = { kind: 'fetching' };
    renderGeminiMeta(getSelectedGeminiModel(), latestRuntime);
  }
  try {
    const keepCustomOpen = $('geminiModelSelect').value === '__custom__';
    const prevSelected = getSelectedGeminiModel();
    const models = await sendBg('FETCH_GEMINI_MODELS', { apiKey: key });
    lastFetchedKey = key;
    lastGeminiMetaOverride = null;
    const status = await sendBg('GET_RUNTIME_STATUS');
    latestRuntime = {
      ...status.runtime,
      geminiModelsList: Array.isArray(models) && models.length ? models : status.runtime?.geminiModelsList,
      geminiModelsFetchedAt: Date.now()
    };
    renderGeminiModelDropdown(latestRuntime.geminiModelsList, prevSelected, latestRuntime, keepCustomOpen);
    if (!silent) {
      setGeminiTest('ok', 'optGeminiTestFetched', {
        count: models.length,
        first: models[0] || (currentUiLang === 'en' ? 'none' : '无')
      });
    }
  } catch (err) {
    if (!silent) {
      setGeminiTest('err', 'optGeminiMetaFetchFail', { error: err.message });
    } else {
      lastGeminiMetaOverride = { kind: 'error', error: err.message };
      renderGeminiMeta(getSelectedGeminiModel(), latestRuntime);
    }
  } finally {
    isFetchingModels = false;
  }
}

function scheduleAutoFetchModels(apiKey) {
  clearTimeout(autoFetchTimer);
  const key = (apiKey || '').trim();
  if (!/^AIza[0-9A-Za-z\-_]{20,}$/.test(key)) return;
  autoFetchTimer = setTimeout(() => {
    autoFetchModelsForKey(key, true).catch(() => {});
  }, 450);
}

function bindEvents() {
  bindToggleKey('btnToggleOpenaiKey', 'openaiApiKey');

  $('uiLang').addEventListener('change', (e) => {
    currentUiLang = normalizeUiLang(e.target.value);
    applyI18n();
    queueAutoSave({ uiLang: currentUiLang }, true);
  });

  $('btnAddGeminiKey').addEventListener('click', () => {
    const nextIdx = geminiKeys.length + 1;
    const id = `k_${Date.now().toString(36)}_${nextIdx}`;
    geminiKeys.push({ id, label: tr('optGeminiKeyDefaultName', { n: nextIdx }), key: '' });
    renderGeminiKeysList();
    const box = $('geminiKeysList');
    const inputs = box.querySelectorAll('.key-secret-input');
    if (inputs.length) inputs[inputs.length - 1].focus();
  });

  $('btnResetGeminiKeys').addEventListener('click', async () => {
    try {
      await sendBg('RESET_GEMINI_KEY_STATES');
      keyPoolState = { rrIndex: keyPoolState.rrIndex || 0, keys: {} };
      for (const id of Object.keys(keyRowUiState)) {
        delete keyRowUiState[id].tempStatus;
      }
      updateKeyStatusBadges();
      showToast(tr('optGeminiKeysResetDone'));
    } catch (err) {
      showToast(err.message);
    }
  });

  $('geminiModelSelect').addEventListener('change', (e) => {
    const isCustom = e.target.value === '__custom__';
    $('geminiCustomModelWrap').classList.toggle('hidden', !isCustom);
    renderGeminiMeta(isCustom ? getSelectedGeminiModel() : (e.target.value || 'auto'), latestRuntime);
    if (!isCustom) {
      queueAutoSave({ geminiModel: e.target.value || 'auto' }, true);
    }
  });
  bindAutoSaveField('geminiCustomModel', 'input', () => ({ geminiModel: getSelectedGeminiModel() }));

  bindAutoSaveField('openaiBaseUrl', 'input', () => ({ openaiBaseUrl: $('openaiBaseUrl').value.trim() }));
  bindAutoSaveField('openaiApiKey', 'input', () => ({ openaiApiKey: $('openaiApiKey').value.trim() }));
  bindAutoSaveField('openaiModel', 'input', () => ({ openaiModel: $('openaiModel').value.trim() }));

  bindAutoSaveField('provider', 'change', () => ({ provider: $('provider').value }));
  bindAutoSaveField('sourceLang', 'change', () => ({ sourceLang: $('sourceLang').value }));
  bindAutoSaveField('targetLang', 'change', () => ({ targetLang: $('targetLang').value }));
  bindAutoSaveField('batchSize', 'change', () => ({ batchSize: Math.max(1, Math.min(6, Number($('batchSize').value) || 4)) }));
  bindAutoSaveField('preloadPages', 'change', () => ({ preloadPages: Math.max(0, Math.min(24, Number($('preloadPages').value) || 0)) }));
  bindAutoSaveField('minIntervalMs', 'change', () => ({ minIntervalMs: clampInterval($('minIntervalMs').value) }));
  bindAutoSaveField('maxImageWidth', 'change', () => ({ maxImageWidth: Math.max(640, Math.min(1280, Number($('maxImageWidth').value) || 960)) }));
  bindAutoSaveField('jpegQuality', 'change', () => ({ jpegQuality: Math.max(0.6, Math.min(0.95, Number($('jpegQuality').value) || 0.86)) }));

  bindAutoSaveField('autoTranslateOnScroll', 'change', () => ({ autoTranslateOnScroll: $('autoTranslateOnScroll').checked }));
  bindAutoSaveField('repairTimedOutImages', 'change', () => ({ repairTimedOutImages: $('repairTimedOutImages').checked }));
  bindAutoSaveField('autoFallback', 'change', () => ({ autoFallback: $('autoFallback').checked }));
  bindAutoSaveField('translateSfx', 'change', () => ({ translateSfx: $('translateSfx').checked }));
  bindAutoSaveField('enableCache', 'change', () => ({ enableCache: $('enableCache').checked }));
  bindAutoSaveField('showBatchBadges', 'change', () => ({ showBatchBadges: $('showBatchBadges').checked }));
  bindAutoSaveField('showMiniBar', 'change', () => ({ showMiniBar: $('showMiniBar').checked }));

  $('fontScale').addEventListener('input', (e) => {
    $('fontScaleVal').textContent = `${e.target.value}%`;
  });
  bindAutoSaveField('fontScale', 'change', () => ({ fontScale: Number($('fontScale').value) || 100 }));

  $('bubbleOpacity').addEventListener('input', (e) => {
    $('bubbleOpacityVal').textContent = `${Math.round(Number(e.target.value) * 100)}%`;
  });
  bindAutoSaveField('bubbleOpacity', 'change', () => ({ bubbleOpacity: Number($('bubbleOpacity').value) || 0.99 }));

  $('btnSwitchToGemini').addEventListener('click', async () => {
    $('provider').value = 'gemini';
    await queueAutoSave({ provider: 'gemini', geminiApiKeys: getNormalizedKeysForSave() }, true);
    showToast(tr('optToastSwitchedGemini'));
  });

  $('btnFetchModels').addEventListener('click', async () => {
    const apiKey = getFirstValidGeminiKey();
    await queueAutoSave({ geminiApiKeys: getNormalizedKeysForSave() }, true);
    if (!apiKey) {
      setGeminiTest('err', 'optGeminiTestNeedKey');
      return;
    }
    lastFetchedKey = '';
    const btn = $('btnFetchModels');
    btn.disabled = true;
    try {
      await autoFetchModelsForKey(apiKey, false);
    } finally {
      btn.disabled = false;
    }
  });

  $('btnTestGemini').addEventListener('click', async () => {
    const firstItem = geminiKeys.find(k => (k.key || '').trim());
    const apiKey = firstItem ? firstItem.key.trim() : '';
    const keepCustomOpen = $('geminiModelSelect').value === '__custom__';
    const selected = getSelectedGeminiModel();
    if (!apiKey) {
      setGeminiTest('err', 'optGeminiTestNeedKey');
      return;
    }
    if (/\s/.test(selected)) {
      setGeminiTest('err', 'optGeminiTestSpaceErr', { model: selected });
      return;
    }
    await queueAutoSave({ geminiApiKeys: getNormalizedKeysForSave(), geminiModel: selected }, true);
    const labelModel = selected === 'auto' ? tr('optGeminiTestAutoLabel') : selected;
    setGeminiTest('pending', 'optGeminiTestRunning', { model: labelModel });
    const btn = $('btnTestGemini');
    btn.disabled = true;
    try {
      const res = await sendBg('TEST_CONNECTION', {
        provider: 'gemini',
        geminiApiKey: apiKey,
        geminiKeyId: firstItem?.id || '',
        geminiModel: selected
      });
      const status = await sendBg('GET_RUNTIME_STATUS');
      latestRuntime = { ...status.runtime, resolvedGeminiModel: res.model };
      keyPoolState = status.keyPool || keyPoolState;
      lastGeminiMetaOverride = null;
      renderGeminiModelDropdown(latestRuntime.geminiModelsList, selected, latestRuntime, keepCustomOpen);
      updateKeyStatusBadges();
      const key = !/flash/i.test(res.model) ? 'optGeminiTestOkSlow' : 'optGeminiTestOk';
      setGeminiTest('ok', key, { model: res.model, ms: res.latencyMs });
    } catch (err) {
      const status = await sendBg('GET_RUNTIME_STATUS').catch(() => null);
      if (status?.keyPool) {
        keyPoolState = status.keyPool;
        updateKeyStatusBadges();
      }
      setGeminiTest('err', 'optGeminiTestFail', { error: err.message });
    } finally {
      btn.disabled = false;
    }
  });

  $('btnGrantOpenaiHost').addEventListener('click', () => {
    let originPattern = '';
    try {
      originPattern = `${new URL($('openaiBaseUrl').value.trim()).origin}/*`;
    } catch {
      setOpenaiTest('err', 'optOpenaiInvalidUrl');
      return;
    }
    chrome.permissions.request({ origins: [originPattern] }, async (granted) => {
      if (!granted) {
        setOpenaiTest('err', 'optOpenaiPermDenied');
        return;
      }
      const settings = await sendBg('GET_SETTINGS');
      const next = Array.from(new Set([...(settings.extraHosts || []), originPattern]));
      await sendBg('UPDATE_SETTINGS', { extraHosts: next });
      renderHosts(next);
      setOpenaiTest('ok', 'optOpenaiGranted', { origin: originPattern });
    });
  });

  $('btnTestOpenai').addEventListener('click', async () => {
    await queueAutoSave({
      openaiBaseUrl: $('openaiBaseUrl').value.trim(),
      openaiApiKey: $('openaiApiKey').value.trim(),
      openaiModel: $('openaiModel').value.trim()
    }, true);
    setOpenaiTest('pending', 'optOpenaiTesting');
    const btn = $('btnTestOpenai');
    btn.disabled = true;
    try {
      const res = await sendBg('TEST_CONNECTION', {
        provider: 'openai',
        openaiBaseUrl: $('openaiBaseUrl').value.trim(),
        openaiApiKey: $('openaiApiKey').value.trim(),
        openaiModel: $('openaiModel').value.trim()
      });
      setOpenaiTest('ok', 'optOpenaiTestOk', { model: res.model, ms: res.latencyMs });
    } catch (err) {
      setOpenaiTest('err', 'optOpenaiTestFail', { error: err.message });
    } finally {
      btn.disabled = false;
    }
  });

  $('btnClearCache').addEventListener('click', async () => {
    await sendBg('CLEAR_CACHE');
    renderCacheStats(0);
    showToast(tr('optToastCacheCleared'));
  });

  $('btnSave').addEventListener('click', async () => {
    try {
      clearTimeout(autoSaveTimer);
      pendingPatch = {};
      await sendBg('UPDATE_SETTINGS', collectPayload());
      lastAutoSaveState = { kind: 'saved', ts: Date.now() };
      renderAutoSaveStatus();
      updateSwitchToGeminiTip();
      showToast(tr('optToastSaved'));
    } catch (err) {
      showToast(err.message);
    }
  });

  window.addEventListener('beforeunload', () => {
    if (Object.keys(pendingPatch).length) {
      sendBg('UPDATE_SETTINGS', pendingPatch).catch(() => {});
    }
  });
}

async function init() {
  bindEvents();
  const status = await sendBg('GET_RUNTIME_STATUS');
  swMismatchVersion = status.swVersion !== EXPECTED_SW_VERSION ? (status.swVersion || '') : null;
  populate(status.settings, status.runtime, status.cache, status.keyPool);

  const stale = !status.runtime?.geminiModelsList?.length
    || (status.runtime?.geminiModelsFilterVer || 0) < 4
    || (Date.now() - (status.runtime?.geminiModelsFetchedAt || 0) > 24 * 3600 * 1000);
  const firstKey = getFirstValidGeminiKey();
  if (firstKey) {
    if (stale) {
      await autoFetchModelsForKey(firstKey, true);
    } else {
      lastFetchedKey = firstKey;
    }
  }
}

init().catch(err => showToast(err.message));
