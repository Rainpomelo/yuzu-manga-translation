import { DEFAULT_SETTINGS, SETTINGS_VERSION } from './constants.js';

const STORAGE_KEY = 'mct_settings';
const MODELS_KEY = 'mct_gemini_models';
const RESOLVED_MODEL_KEY = 'mct_resolved_model';
const USAGE_KEY = 'mct_usage';
const THROTTLE_KEY = 'mct_throttle';
const KEY_STATES_KEY = 'mct_key_states';
const LEGACY_RUNTIME_KEY = 'mct_runtime';

export async function getSettings() {
  const data = await chrome.storage.local.get(STORAGE_KEY);
  const saved = data[STORAGE_KEY] || {};
  const merged = { ...DEFAULT_SETTINGS, ...saved };

  const prevVer = saved.settingsVersion || 1;
  if (prevVer < SETTINGS_VERSION) {
    if (prevVer < 2) {
      merged.autoFallback = false;
      if (merged.repairTimedOutImages === undefined) merged.repairTimedOutImages = true;
    }
    // v2 -> v3：仅把仍处于旧默认值的节流/合批参数平滑升到推荐甜点
    if (prevVer < 3) {
      if (saved.batchSize === undefined || saved.batchSize === 4) merged.batchSize = 5;
      if (saved.preloadPages === undefined || saved.preloadPages === 4) merged.preloadPages = 5;
      if (saved.maxImageWidth === undefined || saved.maxImageWidth === 960) merged.maxImageWidth = 880;
      if (saved.jpegQuality === undefined || saved.jpegQuality === 0.86) merged.jpegQuality = 0.82;
    }
    // v3 -> v4：Gemini 免费层已有自动 RPM 间隔保护，把仍停在旧默认 4500ms 的通用间隔降到 800ms，避免拖慢高速/OpenAI 兼容接口
    if (prevVer < 4) {
      if (saved.minIntervalMs === undefined || saved.minIntervalMs === 3500 || saved.minIntervalMs === 4500) {
        merged.minIntervalMs = 800;
      }
    }
    merged.settingsVersion = SETTINGS_VERSION;
    await chrome.storage.local.set({ [STORAGE_KEY]: merged });
  }
  if (!Array.isArray(merged.geminiApiKeys) || (!merged.geminiApiKeys.length && merged.geminiApiKey?.trim())) {
    const legacyKey = String(merged.geminiApiKey || '').trim();
    merged.geminiApiKeys = legacyKey ? [{ id: 'k_default', label: 'Key 1', key: legacyKey }] : [];
    await chrome.storage.local.set({ [STORAGE_KEY]: merged });
  }
  return merged;
}

export async function updateSettings(patch) {
  const current = await getSettings();
  const next = { ...current, ...patch, settingsVersion: SETTINGS_VERSION };
  if (patch.geminiApiKeys !== undefined) {
    const cleaned = (Array.isArray(patch.geminiApiKeys) ? patch.geminiApiKeys : [])
      .map((item, idx) => ({
        id: String(item?.id || `k_${Date.now().toString(36)}_${idx}`),
        label: String(item?.label || '').trim(),
        key: String(item?.key || '').trim()
      }));
    next.geminiApiKeys = cleaned;
    const firstValid = cleaned.find(x => x.key);
    next.geminiApiKey = firstValid ? firstValid.key : '';
  } else if (patch.geminiApiKey !== undefined && !Array.isArray(current.geminiApiKeys)) {
    const k = String(patch.geminiApiKey || '').trim();
    next.geminiApiKeys = k ? [{ id: 'k_default', label: 'Key 1', key: k }] : [];
  }
  await chrome.storage.local.set({ [STORAGE_KEY]: next });
  return next;
}

export async function getKeyPoolState() {
  const data = await chrome.storage.local.get(KEY_STATES_KEY);
  const raw = data[KEY_STATES_KEY] || {};
  return {
    rrIndex: Number.isInteger(raw.rrIndex) ? raw.rrIndex : 0,
    keys: (raw.keys && typeof raw.keys === 'object') ? raw.keys : {}
  };
}

export async function saveKeyPoolState(state) {
  await chrome.storage.local.set({
    [KEY_STATES_KEY]: {
      rrIndex: Number.isInteger(state?.rrIndex) ? state.rrIndex : 0,
      keys: (state?.keys && typeof state.keys === 'object') ? state.keys : {}
    }
  });
}

export async function patchKeyState(keyId, patch) {
  if (!keyId) return getKeyPoolState();
  const pool = await getKeyPoolState();
  const prev = pool.keys[keyId] || {};
  pool.keys[keyId] = { ...prev, ...patch };
  await saveKeyPoolState(pool);
  return pool;
}

export async function resetKeyPoolStates() {
  const pool = await getKeyPoolState();
  await saveKeyPoolState({ rrIndex: pool.rrIndex, keys: {} });
  return { rrIndex: pool.rrIndex, keys: {} };
}

/**
 * 分键原子存储，彻底杜绝并发 read-modify-write 冲掉模型列表或当前模型
 */
export async function getRuntimeState() {
  const data = await chrome.storage.local.get([
    MODELS_KEY,
    RESOLVED_MODEL_KEY,
    USAGE_KEY,
    THROTTLE_KEY,
    LEGACY_RUNTIME_KEY
  ]);
  const legacy = data[LEGACY_RUNTIME_KEY] || {};
  const modelsObj = data[MODELS_KEY] || {};
  const usageObj = data[USAGE_KEY] || {};
  const throttleObj = data[THROTTLE_KEY] || {};

  return {
    resolvedGeminiModel: data[RESOLVED_MODEL_KEY] ?? legacy.resolvedGeminiModel ?? '',
    geminiModelsList: Array.isArray(modelsObj.list) ? modelsObj.list : (legacy.geminiModelsList || []),
    geminiModelsFetchedAt: modelsObj.fetchedAt || legacy.geminiModelsFetchedAt || 0,
    geminiModelsFilterVer: modelsObj.filterVer || 0,
    lastRequestAt: throttleObj.lastRequestAt ?? legacy.lastRequestAt ?? 0,
    cooldownUntil: throttleObj.cooldownUntil ?? legacy.cooldownUntil ?? 0,
    lastError: throttleObj.lastError ?? legacy.lastError ?? '',
    dailyDate: usageObj.dailyDate ?? legacy.dailyDate ?? '',
    dailyGeminiCalls: usageObj.dailyGeminiCalls ?? legacy.dailyGeminiCalls ?? 0,
    dailyFallbackCalls: usageObj.dailyFallbackCalls ?? legacy.dailyFallbackCalls ?? 0
  };
}

export async function saveGeminiModels(list) {
  const safeList = Array.isArray(list) ? list : [];
  await chrome.storage.local.set({
    [MODELS_KEY]: { list: safeList, fetchedAt: Date.now(), filterVer: 4 }
  });
}

export async function setResolvedGeminiModel(model) {
  await chrome.storage.local.set({
    [RESOLVED_MODEL_KEY]: String(model || '')
  });
}

export async function patchThrottleState(patch) {
  const data = await chrome.storage.local.get(THROTTLE_KEY);
  const current = data[THROTTLE_KEY] || {};
  await chrome.storage.local.set({
    [THROTTLE_KEY]: { ...current, ...patch }
  });
}

export async function patchRuntimeState(patch) {
  const ops = [];
  if (patch.geminiModelsList !== undefined) {
    ops.push(chrome.storage.local.set({
      [MODELS_KEY]: {
        list: Array.isArray(patch.geminiModelsList) ? patch.geminiModelsList : [],
        fetchedAt: patch.geminiModelsFetchedAt || Date.now(),
        filterVer: patch.geminiModelsFilterVer || 4
      }
    }));
  }
  if (patch.resolvedGeminiModel !== undefined) {
    ops.push(setResolvedGeminiModel(patch.resolvedGeminiModel));
  }
  const throttlePatch = {};
  for (const k of ['lastRequestAt', 'cooldownUntil', 'lastError']) {
    if (patch[k] !== undefined) throttlePatch[k] = patch[k];
  }
  if (Object.keys(throttlePatch).length) {
    ops.push(patchThrottleState(throttlePatch));
  }
  await Promise.all(ops);
  return getRuntimeState();
}

export async function bumpDailyCounter(kind) {
  const today = new Date().toISOString().slice(0, 10);
  const data = await chrome.storage.local.get(USAGE_KEY);
  const state = data[USAGE_KEY] || { dailyDate: '', dailyGeminiCalls: 0, dailyFallbackCalls: 0 };
  if (state.dailyDate !== today) {
    state.dailyDate = today;
    state.dailyGeminiCalls = 0;
    state.dailyFallbackCalls = 0;
  }
  if (kind === 'gemini' || kind === 'openai') {
    state.dailyGeminiCalls += 1;
  } else {
    state.dailyFallbackCalls += 1;
  }
  await chrome.storage.local.set({ [USAGE_KEY]: state });
  return state;
}
