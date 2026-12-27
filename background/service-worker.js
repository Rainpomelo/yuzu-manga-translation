import { FREE_TIER_MODEL_QUOTAS, GEMINI_FALLBACK_SEED_MODELS, buildVisionPrompt, getActiveGeminiKeys, getFreeQuotaMeta, sortGeminiModels } from '../shared/constants.js';
import { bumpDailyCounter, getKeyPoolState, getRuntimeState, getSettings, patchKeyState, patchRuntimeState, resetKeyPoolStates, saveKeyPoolState, updateSettings } from '../shared/storage.js';
import { buildCacheKey, clearCache, getCacheStats, getCachedBatch, setCachedBatch } from '../shared/cache.js';

const SW_BUILD_VERSION = '1.3.3';
const EXTRA_SCRIPT_PREFIX = 'mct-extra-';
let creatingOffscreenPromise = null;
let cloudQueueChain = Promise.resolve();
let scriptSyncChain = Promise.resolve();

function safeHash(str) {
  const s = String(str || '');
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= c + i;
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

function normalizeOriginPattern(raw) {
  const p = String(raw || '').trim();
  if (!p || !/^https?:\/\/[^/]+\/.*/i.test(p)) return '';
  return p;
}

function isBuiltInMiwuPattern(pattern) {
  const m = String(pattern || '').trim().match(/^https:\/\/([^/]+)(\/.*)?$/i);
  if (!m) return false;
  const host = m[1].toLowerCase().replace(/:\d+$/, '');
  return host === 'miwumh.com' || host === '*.miwumh.com' || host.endsWith('.miwumh.com');
}

function getExtraScriptId(originPattern) {
  return `${EXTRA_SCRIPT_PREFIX}${safeHash(normalizeOriginPattern(originPattern))}`;
}

function runScriptSync(fn) {
  const job = scriptSyncChain.then(fn, fn);
  scriptSyncChain = job.catch(() => {});
  return job;
}

async function syncExtraHostScripts(extraHosts) {
  return runScriptSync(async () => {
    if (!chrome.scripting?.registerContentScripts || !chrome.scripting?.getRegisteredContentScripts) {
      return;
    }
    const list = Array.isArray(extraHosts) ? extraHosts : ((await getSettings()).extraHosts || []);
    const desired = new Map();
    for (const raw of list) {
      const pattern = normalizeOriginPattern(raw);
      if (!pattern || isBuiltInMiwuPattern(pattern)) continue;
      let granted = true;
      if (chrome.permissions?.contains) {
        try {
          granted = await chrome.permissions.contains({ origins: [pattern] });
        } catch {
          granted = false;
        }
      }
      if (!granted) continue;
      desired.set(getExtraScriptId(pattern), pattern);
    }

    let existing = [];
    try {
      existing = await chrome.scripting.getRegisteredContentScripts();
    } catch {
      existing = [];
    }

    const existingMap = new Map();
    const toUnregister = [];
    for (const item of existing) {
      if (!item?.id?.startsWith(EXTRA_SCRIPT_PREFIX)) continue;
      existingMap.set(item.id, item);
      const desiredPattern = desired.get(item.id);
      const sameMatches = desiredPattern
        && Array.isArray(item.matches)
        && item.matches.length === 1
        && item.matches[0] === desiredPattern;
      const sameFiles = Array.isArray(item.js) && item.js.includes('content/content.js')
        && Array.isArray(item.css) && item.css.includes('content/content.css')
        && item.persistAcrossSessions === true
        && item.runAt === 'document_idle';
      if (!sameMatches || !sameFiles) {
        toUnregister.push(item.id);
      }
    }

    if (toUnregister.length) {
      await chrome.scripting.unregisterContentScripts({ ids: toUnregister }).catch(() => {});
    }

    const toRegister = [];
    for (const [id, pattern] of desired.entries()) {
      if (!existingMap.has(id) || toUnregister.includes(id)) {
        toRegister.push({
          id,
          matches: [pattern],
          js: ['content/content.js'],
          css: ['content/content.css'],
          runAt: 'document_idle',
          persistAcrossSessions: true
        });
      }
    }

    if (toRegister.length) {
      try {
        await chrome.scripting.registerContentScripts(toRegister);
      } catch {
        for (const entry of toRegister) {
          await chrome.scripting.registerContentScripts([entry]).catch(() => {});
        }
      }
    }
  });
}

async function unregisterExtraHostScript(originPattern) {
  return runScriptSync(async () => {
    if (!chrome.scripting?.unregisterContentScripts) return;
    const pattern = normalizeOriginPattern(originPattern);
    if (!pattern) return;
    const ids = new Set([getExtraScriptId(pattern)]);
    if (chrome.scripting.getRegisteredContentScripts) {
      const existing = await chrome.scripting.getRegisteredContentScripts().catch(() => []);
      for (const item of existing) {
        if (item?.id?.startsWith(EXTRA_SCRIPT_PREFIX) && Array.isArray(item.matches) && item.matches.includes(pattern)) {
          ids.add(item.id);
        }
      }
    }
    if (ids.size) {
      await chrome.scripting.unregisterContentScripts({ ids: Array.from(ids) }).catch(() => {});
    }
  });
}

function makeTypedError(code, message, retryAfterMs = 0) {
  const err = new Error(message);
  err.code = code;
  err.retryAfterMs = retryAfterMs;
  return err;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 25000) {
  const ctrl = new AbortController();
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      ctrl.abort();
      reject(makeTypedError('TIMEOUT', `请求超时 (${Math.round(timeoutMs / 1000)}s)`));
    }, timeoutMs);
  });
  try {
    return await Promise.race([
      fetch(url, { ...options, signal: ctrl.signal }),
      timeoutPromise
    ]);
  } catch (err) {
    if (err?.code === 'TIMEOUT' || err?.name === 'AbortError') {
      throw makeTypedError('TIMEOUT', `请求超时 (${Math.round(timeoutMs / 1000)}s)`);
    }
    throw makeTypedError('NETWORK', err?.message || '网络请求失败');
  } finally {
    clearTimeout(timer);
  }
}

async function ensureOffscreen() {
  const existing = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [chrome.runtime.getURL('offscreen/offscreen.html')]
  });
  if (existing.length > 0) return;

  if (!creatingOffscreenPromise) {
    creatingOffscreenPromise = chrome.offscreen.createDocument({
      url: 'offscreen/offscreen.html',
      reasons: ['DOM_PARSER'],
      justification: '拼接漫画切片、采样气泡底色并运行内置离线 OCR'
    });
  }
  try {
    await creatingOffscreenPromise;
  } catch (err) {
    if (!String(err?.message || '').includes('single offscreen document')) {
      throw err;
    }
  } finally {
    creatingOffscreenPromise = null;
  }
}

async function callOffscreen(type, payload) {
  await ensureOffscreen();
  const res = await chrome.runtime.sendMessage({ target: 'offscreen', type, payload });
  if (!res?.ok) throw new Error(res?.error || `后台处理失败 (${type})`);
  return res.data;
}

function buildGeminiThinkingConfig(model) {
  const low = String(model || '').toLowerCase();
  if (/^gemini-2\.5-pro/.test(low)) return null;
  if (/^gemini-2\.5-/.test(low)) return { thinkingBudget: 0 };
  if (/^gemini-[34]|^gemma-4/.test(low)) return { thinkingLevel: 'MINIMAL' };
  return null;
}

function isThinkingParamError(status, detail) {
  return status === 400 && /thinking|reasoning|unknown|unsupported|invalid.*field|extra.*field|unrecognized/i.test(String(detail || ''));
}

async function fetchOpenAIChatWithNoThinking(url, headers, bodyObj, timeoutMs) {
  // 默认对所有 OpenAI 兼容模型尝试关闭思考链（DeepSeek / 智谱等官方均支持 thinking.type = 'disabled'）
  const withThinkingOff = { ...bodyObj, thinking: { type: 'disabled' } };
  const res = await fetchWithTimeout(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(withThinkingOff)
  }, timeoutMs);
  if (res.status === 400) {
    const errText = await res.clone().text().catch(() => '');
    const detail = extractApiErrorDetail(errText);
    if (isThinkingParamError(400, detail || errText)) {
      return await fetchWithTimeout(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(bodyObj)
      }, timeoutMs);
    }
  }
  return res;
}

function extractJsonText(rawText) {
  const cleaned = String(rawText || '').trim();
  if (!cleaned) return '';
  const fenced = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) return fenced[1].trim();
  return cleaned;
}

function normalizeItems(parsed, imgW, imgH, translateSfx) {
  const arr = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.items) ? parsed.items : []);
  const out = [];
  for (const item of arr) {
    if (!item || !item.translation || !Array.isArray(item.box_2d) || item.box_2d.length !== 4) continue;
    let [y0, x0, y1, x1] = item.box_2d.map(Number);
    if ([y0, x0, y1, x1].some(n => !Number.isFinite(n))) continue;
    const maxVal = Math.max(y0, x0, y1, x1);
    if (maxVal <= 1.5) {
      y0 *= 1000; y1 *= 1000; x0 *= 1000; x1 *= 1000;
    } else if (maxVal > 1000) {
      y0 = (y0 / imgH) * 1000;
      y1 = (y1 / imgH) * 1000;
      x0 = (x0 / imgW) * 1000;
      x1 = (x1 / imgW) * 1000;
    }
    if (y1 < y0) [y0, y1] = [y1, y0];
    if (x1 < x0) [x0, x1] = [x1, x0];
    y0 = Math.max(0, Math.min(998, Math.round(y0)));
    x0 = Math.max(0, Math.min(998, Math.round(x0)));
    y1 = Math.max(y0 + 1, Math.min(1000, Math.round(y1)));
    x1 = Math.max(x0 + 1, Math.min(1000, Math.round(x1)));
    const type = ['dialogue', 'narration', 'sfx'].includes(item.type) ? item.type : 'dialogue';
    if (type === 'sfx' && !translateSfx) continue;
    out.push({
      box_2d: [y0, x0, y1, x1],
      type,
      source: String(item.source || '').trim(),
      translation: String(item.translation || '').trim()
    });
  }
  return out;
}

async function fetchGeminiModels(apiKey) {
  if (!apiKey) throw makeTypedError('AUTH', '请先填写 Gemini API 密钥');
  const allRaw = [];
  let pageToken = '';
  for (let page = 0; page < 5; page++) {
    const qs = pageToken
      ? `pageSize=100&pageToken=${encodeURIComponent(pageToken)}`
      : 'pageSize=100';
    const res = await fetchWithTimeout(`https://generativelanguage.googleapis.com/v1beta/models?${qs}`, {
      headers: { 'x-goog-api-key': apiKey }
    }, 12000);
    if (res.status === 401 || res.status === 403) {
      throw makeTypedError('AUTH', 'Gemini API 密钥无效或无权访问');
    }
    if (!res.ok) {
      throw makeTypedError('NETWORK', `拉取模型列表失败 HTTP ${res.status}`);
    }
    const data = await res.json();
    if (Array.isArray(data.models)) allRaw.push(...data.models);
    if (!data.nextPageToken) break;
    pageToken = data.nextPageToken;
  }

  // 只按官方 supportedGenerationMethods.includes('generateContent') 筛选，不做任何名字黑名单/白名单截断
  const rawModels = allRaw
    .filter(m => (m.supportedGenerationMethods || []).includes('generateContent'))
    .map(m => m.name.replace(/^models\//, ''));

  const sorted = sortGeminiModels(rawModels);
  await patchRuntimeState({
    geminiModelsList: sorted,
    geminiModelsFetchedAt: Date.now(),
    geminiModelsFilterVer: 4
  });
  return sorted;
}

async function getGeminiCandidateChain(settings, forceRefresh = false) {
  let rt = await getRuntimeState();
  const stale = !rt.geminiModelsList?.length || (Date.now() - (rt.geminiModelsFetchedAt || 0) > 24 * 3600 * 1000);
  let pool = rt.geminiModelsList || [];

  if ((forceRefresh || stale) && settings.geminiApiKey?.trim()) {
    try {
      pool = await fetchGeminiModels(settings.geminiApiKey.trim());
    } catch {
      // 网络暂不可用时继续用已有列表或种子列表
    }
  }
  if (!pool.length) pool = GEMINI_FALLBACK_SEED_MODELS;

  // 自动轮询优先按高免费额度的模型顺序（500/天 Lite -> 1.44万/天 Gemma 4 -> 20/天 Flash）
  const freeHigh = [];
  const freeLimited = [];
  for (const q of FREE_TIER_MODEL_QUOTAS) {
    const match = pool.find(id => id.toLowerCase() === q.id || (id.toLowerCase().startsWith(q.id + '-') && !/tts|audio|live|image/i.test(id)));
    if (!match) continue;
    if (q.group === 'high') freeHigh.push(match);
    else freeLimited.push(match);
  }
  const fallbackFlash = sortGeminiModels(pool.filter(m => /flash/i.test(m) && /^gemini/i.test(m) && !/tts|audio|live|image/i.test(m)));
  const rotationPool = Array.from(new Set([...freeHigh, ...freeLimited, ...fallbackFlash]));

  const candidates = [];
  if (settings.geminiModel && settings.geminiModel !== 'auto') {
    candidates.push(settings.geminiModel);
  } else if (rt.resolvedGeminiModel && rotationPool.includes(rt.resolvedGeminiModel)) {
    const meta = getFreeQuotaMeta(rt.resolvedGeminiModel);
    // 只有高额度免费模型才粘性复用，避免被 20/天 的模型卡死
    if (meta?.group === 'high') candidates.push(rt.resolvedGeminiModel);
  }

  for (const m of rotationPool) {
    if (!candidates.includes(m)) candidates.push(m);
    if (candidates.length >= 3) break;
  }
  if (!candidates.length) candidates.push(pool[0] || GEMINI_FALLBACK_SEED_MODELS[0]);
  return candidates;
}

function extractApiErrorDetail(rawText) {
  try {
    const j = JSON.parse(rawText);
    const msg = j?.error?.message || j?.message || '';
    return String(msg).replace(/\s+/g, ' ').trim().slice(0, 120);
  } catch {
    return String(rawText || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  }
}

function formatWaitBrief(ms) {
  const sec = Math.max(1, Math.ceil(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.ceil(sec / 60);
  if (min < 60) return `${min}m`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m ? `${h}h${m}m` : `${h}h`;
}

function getNextPacificMidnightMs(nowMs = Date.now()) {
  // Gemini RPD 按美西时间 (America/Los_Angeles) 午夜重置，自动兼容 PST (UTC-8) 与 PDT (UTC-7)
  const partsOf = (ms) => {
    const fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Los_Angeles',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false
    });
    const map = {};
    for (const p of fmt.formatToParts(new Date(ms))) {
      map[p.type] = p.value;
    }
    return {
      y: Number(map.year),
      m: Number(map.month),
      d: Number(map.day),
      h: Number(map.hour === '24' ? '0' : map.hour),
      min: Number(map.minute),
      s: Number(map.second)
    };
  };
  const nowPt = partsOf(nowMs);
  const nextUtcGuess = Date.UTC(nowPt.y, nowPt.m - 1, nowPt.d + 1, 8, 0, 5);
  // 校准夏令时偏差：检查猜测时刻在美西的小时数，若为 01:xx 则回退 1 小时至 00:xx
  const guessPt = partsOf(nextUtcGuess);
  let target = nextUtcGuess;
  if (guessPt.h === 1) target -= 3600 * 1000;
  else if (guessPt.h === 23) target += 3600 * 1000;
  if (target <= nowMs) target += 24 * 3600 * 1000;
  return target;
}

// 按 Google 官方 google.rpc.Status / QuotaFailure / RetryInfo 精准判定 RPM / TPM / RPD 冷却
function computeGeminiKeyCooldown(status, rawText, retryAfterHeader, prevHits = 0, model = '') {
  const now = Date.now();
  const detail = extractApiErrorDetail(rawText);
  const modelTag = model ? `[${model}] ` : '';
  if (status === 401 || status === 403) {
    return {
      cooldownKind: 'auth',
      cooldownUntil: 0,
      cooldownHits: 0,
      cooldownReason: `${modelTag}${detail || `HTTP ${status}`}`
    };
  }

  let quotaId = '';
  let quotaValue = '';
  let retryDelayMs = 0;
  let parsedMsg = detail;
  let quotaModel = model;

  try {
    const j = JSON.parse(rawText);
    const errObj = j?.error || {};
    if (errObj.message) parsedMsg = String(errObj.message).replace(/\s+/g, ' ').trim().slice(0, 140);
    const details = Array.isArray(errObj.details) ? errObj.details : [];
    for (const d of details) {
      if (d?.['@type']?.includes('QuotaFailure') && Array.isArray(d.violations)) {
        for (const v of d.violations) {
          if (v?.quotaId && !quotaId) quotaId = String(v.quotaId);
          if (v?.quotaValue !== undefined && !quotaValue) quotaValue = String(v.quotaValue);
          if (v?.quotaDimensions?.model && !quotaModel) quotaModel = String(v.quotaDimensions.model);
        }
      }
      if (d?.['@type']?.includes('RetryInfo') && d?.retryDelay) {
        const dm = String(d.retryDelay).match(/(\d+(?:\.\d+)?)s/i);
        if (dm) retryDelayMs = Math.ceil(parseFloat(dm[1]) * 1000);
      }
    }
  } catch {
    // 非 JSON 响应继续走正则兜底
  }

  const finalTag = quotaModel ? `[${quotaModel}] ` : modelTag;
  const combinedText = `${quotaId} ${parsedMsg}`;

  // 1) 优先判 RPD 日限额或 quotaValue=0（Google 在 RPD 429 里也会附带短 retryDelay，不能先信 retryDelay）
  if (/PerDay|Daily|per\s*day|rpd/i.test(quotaId || '') || /per\s*day|daily\s*limit|requests\s*per\s*day/i.test(parsedMsg)) {
    return {
      cooldownKind: 'rpd',
      cooldownUntil: getNextPacificMidnightMs(now),
      cooldownHits: 0,
      cooldownReason: `${finalTag}${parsedMsg || quotaId || 'RPD daily limit'}`
    };
  }
  if (quotaValue === '0' || /limit:\s*0\b/i.test(combinedText)) {
    return {
      cooldownKind: 'rpd',
      cooldownUntil: getNextPacificMidnightMs(now),
      cooldownHits: 0,
      cooldownReason: `${finalTag}该密钥当前层级无此模型额度 (limit: 0)`
    };
  }

  // 2) 短限流（RPM / TPM / 503）：优先用 RetryInfo.retryDelay，其次 Retry-After 头，再其次错误文案里的秒数
  if (!retryDelayMs) {
    const raSec = Number(retryAfterHeader || 0);
    if (raSec > 0) retryDelayMs = Math.ceil(raSec * 1000);
  }
  if (!retryDelayMs) {
    const msgMatch = `${parsedMsg} ${rawText || ''}`.match(/retry\s+in\s+(\d+(?:\.\d+)?)s/i)
      || String(rawText || '').match(/"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/i);
    if (msgMatch) retryDelayMs = Math.ceil(parseFloat(msgMatch[1]) * 1000);
  }

  const nextHits = (Number(prevHits) || 0) + 1;
  const kind = /InputTokens|TokensPerMinute|TPM/i.test(combinedText) ? 'tpm' : 'rpm';
  let waitMs;
  if (retryDelayMs > 0) {
    waitMs = retryDelayMs + 1500 + Math.floor(Math.random() * 500);
  } else {
    waitMs = Math.min(60000, 5000 * Math.pow(2, Math.max(0, nextHits - 1))) + Math.floor(Math.random() * 1000);
  }
  return {
    cooldownKind: kind,
    cooldownUntil: now + waitMs,
    cooldownHits: nextHits,
    cooldownReason: `${finalTag}${parsedMsg || quotaId || `HTTP ${status}`}`
  };
}

async function callGeminiVision(settings, stitched, perKeyMinInterval = 0) {
  const keys = getActiveGeminiKeys(settings);
  if (!keys.length) {
    throw makeTypedError('NO_KEY', '未配置 Gemini API 密钥');
  }
  const prompt = buildVisionPrompt(
    settings.sourceLang,
    settings.targetLang,
    settings.translateSfx,
    stitched.width,
    stitched.height
  );

  let poolState = await getKeyPoolState();
  const nowStart = Date.now();
  const total = keys.length;
  const startIdx = ((poolState.rrIndex % total) + total) % total;

  // 按轮询顺序挑出当前可用的 Key
  const readyOrder = [];
  let earliestWait = Infinity;
  let allAuthBad = true;
  for (let offset = 0; offset < total; offset++) {
    const idx = (startIdx + offset) % total;
    const entry = keys[idx];
    const st = poolState.keys[entry.id];
    if (st?.cooldownKind === 'auth') {
      continue;
    }
    allAuthBad = false;
    const remain = (st?.cooldownUntil || 0) - nowStart;
    if (remain > 0) {
      if (remain < earliestWait) earliestWait = remain;
      continue;
    }
    readyOrder.push({ idx, entry });
  }

  if (!readyOrder.length) {
    if (allAuthBad) {
      throw makeTypedError('AUTH', '所有 Gemini 密钥均无效或被拒绝，请检查设置');
    }
    throw makeTypedError('RATE_LIMIT', `所有 Gemini 密钥当前均受限（最早约 ${formatWaitBrief(earliestWait)} 后恢复）`);
  }

  // 立即推进轮询游标，确保下一批默认先走下一条 Key
  poolState.rrIndex = (readyOrder[0].idx + 1) % total;
  await saveKeyPoolState(poolState);

  const deadline = Date.now() + 42000;
  let modelChain = await getGeminiCandidateChain(settings, false);
  let activeModel = modelChain[0];
  let refreshedModels = false;

  const attemptSingle = async (entry, model) => {
    const remaining = deadline - Date.now();
    if (remaining < 3000) {
      throw makeTypedError('TIMEOUT', `${model}: 总耗时已达上限`);
    }
    // 单 Key 独立节奏控制（切到另一条空闲 Key 时无需干等上一条 Key 的冷却）
    const st = poolState.keys[entry.id] || {};
    const qMeta = getFreeQuotaMeta(model);
    const modelMin = qMeta?.rpm > 0 ? Math.ceil(60000 / qMeta.rpm) + 200 : 0;
    const minGap = Math.max(perKeyMinInterval, modelMin);
    const gapWait = (st.lastRequestAt || 0) + minGap - Date.now();
    if (gapWait > 0) {
      await sleep(Math.min(gapWait, Math.max(0, remaining - 4000)));
    }
    poolState = await patchKeyState(entry.id, { lastRequestAt: Date.now() });

    const callLeft = deadline - Date.now();
    const perCallTimeout = Math.min(18000, Math.max(3000, callLeft));
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    const body = {
      contents: [
        {
          parts: [
            { text: prompt },
            {
              inlineData: {
                mimeType: stitched.mimeType,
                data: stitched.base64
              }
            }
          ]
        }
      ],
      generationConfig: {
        temperature: 0.2,
        responseMimeType: 'application/json',
        responseSchema: {
          type: 'OBJECT',
          properties: {
            items: {
              type: 'ARRAY',
              items: {
                type: 'OBJECT',
                properties: {
                  box_2d: { type: 'ARRAY', items: { type: 'INTEGER' } },
                  type: { type: 'STRING', enum: ['dialogue', 'narration', 'sfx'] },
                  translation: { type: 'STRING' }
                },
                required: ['box_2d', 'type', 'translation']
              }
            }
          },
          required: ['items']
        }
      }
    };

    const thinkingConfig = buildGeminiThinkingConfig(model);
    if (thinkingConfig) {
      body.generationConfig.thinkingConfig = thinkingConfig;
    }

    let res = await fetchWithTimeout(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': entry.key
      },
      body: JSON.stringify(body)
    }, perCallTimeout);

    if (thinkingConfig && res.status === 400) {
      const errText = await res.clone().text().catch(() => '');
      const detail = extractApiErrorDetail(errText);
      if (isThinkingParamError(400, detail || errText)) {
        delete body.generationConfig.thinkingConfig;
        res = await fetchWithTimeout(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': entry.key
          },
          body: JSON.stringify(body)
        }, perCallTimeout);
      }
    }

    if (res.status === 404) {
      throw makeTypedError('MODEL_NOT_FOUND', `模型 ${model} 不存在或已下线`);
    }
    if (res.status === 401 || res.status === 403) {
      const errText = await res.text().catch(() => '');
      const cool = computeGeminiKeyCooldown(res.status, errText, res.headers.get('retry-after'), st.cooldownHits, model);
      poolState = await patchKeyState(entry.id, cool);
      throw makeTypedError('AUTH', `${entry.label}: 密钥无效 (HTTP ${res.status})`);
    }
    if (res.status === 429 || res.status === 503) {
      const errText = await res.text().catch(() => '');
      const cool = computeGeminiKeyCooldown(res.status, errText, res.headers.get('retry-after'), st.cooldownHits, model);
      poolState = await patchKeyState(entry.id, cool);
      const waitBrief = formatWaitBrief(Math.max(1000, cool.cooldownUntil - Date.now()));
      const kindLabel = cool.cooldownKind === 'rpd' ? '日限额已满' : (cool.cooldownKind === 'tpm' ? 'TPM 限流' : 'RPM 限流/繁忙');
      throw makeTypedError('RATE_LIMIT', `${entry.label}: ${kindLabel} (HTTP ${res.status}, 冷却 ${waitBrief})`);
    }
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      const detail = extractApiErrorDetail(errText);
      if (/SAFETY|PROHIBITED|BLOCK/i.test(detail || errText)) {
        throw makeTypedError('SAFETY', `触发安全拦截${detail ? `：${detail}` : ''}`);
      }
      throw makeTypedError('NETWORK', `${entry.label}/${model} HTTP ${res.status}${detail ? `：${detail}` : ''}`);
    }

    const data = await res.json();
    if (data?.promptFeedback?.blockReason) {
      throw makeTypedError('SAFETY', `内容被 Gemini 拦截 (${data.promptFeedback.blockReason})`);
    }
    const candidate = data?.candidates?.[0];
    if (!candidate) {
      throw makeTypedError('SAFETY', 'Gemini 未返回结果（可能触发内容策略）');
    }
    if (['SAFETY', 'RECITATION', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII'].includes(candidate.finishReason)) {
      throw makeTypedError('SAFETY', `触发安全拦截 (${candidate.finishReason})`);
    }
    const textPart = (candidate.content?.parts || []).filter(p => !p.thought && typeof p.text === 'string').map(p => p.text).join('\n');
    const jsonStr = extractJsonText(textPart);
    let parsed;
    try {
      parsed = JSON.parse(jsonStr);
    } catch {
      throw makeTypedError('NETWORK', `${model} 返回了无效 JSON`);
    }
    // 成功后清理该 Key 的旧冷却标记
    poolState = await patchKeyState(entry.id, { cooldownUntil: 0, cooldownKind: '', cooldownHits: 0, cooldownReason: '' });
    return {
      model,
      items: normalizeItems(parsed, stitched.width, stitched.height, settings.translateSfx)
    };
  };

  let lastErr = null;
  for (let i = 0; i < readyOrder.length; i++) {
    const { entry } = readyOrder[i];
    try {
      const res = await attemptSingle(entry, activeModel);
      await patchRuntimeState({ resolvedGeminiModel: activeModel, lastError: '' });
      return res;
    } catch (err) {
      lastErr = err;
      if (err.code === 'SAFETY' || err.code === 'NO_KEY') {
        throw err;
      }
      // 仅当模型 404 时才顺延刷新一次模型（不因单个 Key 限流而在同 Key 上乱换模型）
      if (err.code === 'MODEL_NOT_FOUND' && !refreshedModels && settings.geminiModel === 'auto') {
        refreshedModels = true;
        modelChain = (await getGeminiCandidateChain({ ...settings, geminiApiKey: entry.key }, true)).filter(m => m !== activeModel);
        if (modelChain.length) {
          activeModel = modelChain[0];
          i -= 1;
          continue;
        }
      }
      // 429 / 503 / 401 / 403 / 超时：立刻切下一条可用密钥；全部受限则直接报错提示
      if (i < readyOrder.length - 1 && (deadline - Date.now()) > 4000) {
        continue;
      }
      break;
    }
  }

  if (readyOrder.length > 1 && lastErr && (lastErr.code === 'RATE_LIMIT' || lastErr.code === 'AUTH')) {
    throw makeTypedError(lastErr.code, `所有可用 Gemini 密钥均受限或失效（最后：${lastErr.message}）`);
  }
  throw lastErr || makeTypedError('NETWORK', '所有 Gemini 密钥均请求失败');
}

async function callOpenAIVision(settings, stitched) {
  const baseUrl = (settings.openaiBaseUrl || '').trim().replace(/\/+$/, '');
  if (!baseUrl) throw makeTypedError('NO_KEY', '未填写 OpenAI 兼容接口地址');
  const model = (settings.openaiModel || '').trim();
  if (!model) throw makeTypedError('NO_KEY', '未填写 OpenAI 兼容模型名称');

  const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(baseUrl);
  if (!settings.openaiApiKey?.trim() && !isLocal) {
    throw makeTypedError('NO_KEY', '未配置 OpenAI 兼容 API 密钥');
  }

  const prompt = buildVisionPrompt(
    settings.sourceLang,
    settings.targetLang,
    settings.translateSfx,
    stitched.width,
    stitched.height
  );

  const headers = { 'Content-Type': 'application/json' };
  if (settings.openaiApiKey?.trim()) {
    headers.Authorization = `Bearer ${settings.openaiApiKey.trim()}`;
  }

  const res = await fetchOpenAIChatWithNoThinking(`${baseUrl}/chat/completions`, headers, {
    model,
    temperature: 0.2,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: prompt },
          {
            type: 'image_url',
            image_url: { url: `data:${stitched.mimeType};base64,${stitched.base64}` }
          }
        ]
      }
    ]
  }, 30000);

  if (res.status === 401 || res.status === 403) {
    throw makeTypedError('AUTH', `接口鉴权失败 (HTTP ${res.status})`);
  }
  if (res.status === 429) {
    throw makeTypedError('RATE_LIMIT', 'OpenAI 兼容接口限流 (429)', 3000);
  }
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    const detail = extractApiErrorDetail(errText);
    throw makeTypedError('NETWORK', `OpenAI 兼容接口 HTTP ${res.status}${detail ? `：${detail}` : ''}`);
  }
  const data = await res.json();
  const choice = data?.choices?.[0];
  if (choice?.finish_reason === 'content_filter') {
    throw makeTypedError('SAFETY', '内容被接口审查拦截');
  }
  const content = choice?.message?.content;
  const rawText = Array.isArray(content) ? content.map(c => c.text || '').join('\n') : String(content || '');
  const parsed = JSON.parse(extractJsonText(rawText));
  return {
    model,
    items: normalizeItems(parsed, stitched.width, stitched.height, settings.translateSfx)
  };
}

function runCloudQueued(minIntervalMs, task) {
  const enqueuedAt = Date.now();
  const job = cloudQueueChain.then(async () => {
    if (Date.now() - enqueuedAt > 35000) {
      throw makeTypedError('RATE_LIMIT', '前序请求排队过久，已跳过本批避免卡死');
    }
    const rt = await getRuntimeState();
    const now = Date.now();
    const waitUntil = Math.max(rt.lastRequestAt + minIntervalMs, Math.min(rt.cooldownUntil || 0, now + 8000));
    if (waitUntil > now) {
      await sleep(Math.min(waitUntil - now, 12500));
    }
    await patchRuntimeState({ lastRequestAt: Date.now() });
    return await task();
  });
  cloudQueueChain = job.catch(() => {});
  return job;
}

async function handleTranslateBatch(payload) {
  const settings = await getSettings();
  const { urls, dataUrls = [], needRepairIndices = [], forceEngine = '', skipCache = false } = payload;
  const primaryEngine = forceEngine || settings.provider || 'gemini';

  // 先查缓存（未强制重译且无需补原图时直接秒回）
  let cachedHit = null;
  if (settings.enableCache && !skipCache) {
    const preferredKey = buildCacheKey({
      urls,
      sourceLang: settings.sourceLang,
      targetLang: settings.targetLang,
      engine: primaryEngine,
      translateSfx: settings.translateSfx
    });
    cachedHit = await getCachedBatch(preferredKey);
    if (cachedHit && !needRepairIndices.length) {
      return {
        items: cachedHit.items,
        engineUsed: cachedHit.engineUsed,
        modelUsed: cachedHit.modelUsed || '',
        reason: cachedHit.reason || '',
        fromCache: true,
        sliceOffsets: cachedHit.sliceOffsets,
        repairDataUrls: {}
      };
    }
  }

  // 温和串行拼图（即使命中缓存，只要原网页槽位“加载超时”需要补图，也会顺手把原图补回）
  const stitched = await callOffscreen('STITCH_BATCH', {
    urls,
    dataUrls,
    needRepairIndices: settings.repairTimedOutImages ? needRepairIndices : [],
    maxImageWidth: settings.maxImageWidth,
    jpegQuality: settings.jpegQuality
  });

  try {
    if (cachedHit) {
      return {
        items: cachedHit.items,
        engineUsed: cachedHit.engineUsed,
        modelUsed: cachedHit.modelUsed || '',
        reason: cachedHit.reason || '',
        fromCache: true,
        sliceOffsets: cachedHit.sliceOffsets,
        repairDataUrls: stitched.repairDataUrls || {}
      };
    }

    let items = [];
    let engineUsed = primaryEngine;
    let modelUsed = '';
    let reason = '';

    const runFallback = async (fbReason) => {
      const fbItems = await callOffscreen('FALLBACK_OCR', {
        stitchId: stitched.stitchId,
        sourceLang: settings.sourceLang,
        targetLang: settings.targetLang,
        translateSfx: settings.translateSfx
      });
      await bumpDailyCounter('fallback');
      return { items: fbItems, engineUsed: 'fallback', modelUsed: 'Tesseract+GTX', reason: fbReason };
    };

    if (primaryEngine === 'fallback') {
      ({ items, engineUsed, modelUsed, reason } = await runFallback('手动'));
    } else {
      try {
        // 通用间隔允许设为 0；Gemini 由 callGeminiVision 按每条 Key 独立计时，避免切号被全局等待拖慢
        const configured = Number(settings.minIntervalMs);
        const effectiveInterval = Number.isFinite(configured) ? Math.max(0, configured) : 800;
        const cloudRes = await runCloudQueued(primaryEngine === 'gemini' ? 0 : effectiveInterval, async () => {
          return primaryEngine === 'openai'
            ? await callOpenAIVision(settings, stitched)
            : await callGeminiVision(settings, stitched, effectiveInterval);
        });
        items = await callOffscreen('SAMPLE_STYLES', {
          stitchId: stitched.stitchId,
          items: cloudRes.items
        });
        engineUsed = primaryEngine;
        modelUsed = cloudRes.model;
        await bumpDailyCounter(primaryEngine);
        await patchRuntimeState({ lastError: '' });
      } catch (err) {
        const errMsg = err?.message || String(err);
        await patchRuntimeState({ lastError: errMsg });
        const allowFallback = !forceEngine && settings.autoFallback;
        if (!allowFallback) {
          // 返回补图结果 + 显式错误，绝不静默瞎翻成乱码
          return {
            failed: true,
            error: errMsg,
            code: err?.code || 'ERROR',
            repairDataUrls: stitched.repairDataUrls || {}
          };
        }
        const tagMap = {
          NO_KEY: '免Key',
          RATE_LIMIT: '限流',
          SAFETY: '拦截',
          AUTH: '鉴权失败',
          TIMEOUT: '超时'
        };
        ({ items, engineUsed, modelUsed, reason } = await runFallback(tagMap[err?.code] || '异常'));
      }
    }

    if (settings.enableCache) {
      const cacheKey = buildCacheKey({
        urls,
        sourceLang: settings.sourceLang,
        targetLang: settings.targetLang,
        engine: engineUsed,
        translateSfx: settings.translateSfx
      });
      await setCachedBatch({
        key: cacheKey,
        items,
        engineUsed,
        modelUsed,
        reason,
        sliceOffsets: stitched.sliceOffsets
      });
    }

    return {
      items,
      engineUsed,
      modelUsed,
      reason,
      fromCache: false,
      sliceOffsets: stitched.sliceOffsets,
      repairDataUrls: stitched.repairDataUrls || {}
    };
  } finally {
    callOffscreen('RELEASE_STITCH', { stitchId: stitched.stitchId }).catch(() => {});
  }
}

async function handleTestConnection(payload) {
  const { provider, geminiApiKey, geminiKeyId, geminiModel, openaiBaseUrl, openaiApiKey, openaiModel } = payload;
  const started = Date.now();
  if (provider === 'openai') {
    const baseUrl = (openaiBaseUrl || '').trim().replace(/\/+$/, '');
    if (!baseUrl) throw new Error('请先填写接口地址');
    const headers = { 'Content-Type': 'application/json' };
    if (openaiApiKey?.trim()) headers.Authorization = `Bearer ${openaiApiKey.trim()}`;
    const res = await fetchOpenAIChatWithNoThinking(`${baseUrl}/chat/completions`, headers, {
      model: (openaiModel || '').trim(),
      max_tokens: 16,
      messages: [{ role: 'user', content: 'Reply OK' }]
    }, 15000);
    if (!res.ok) {
      const detail = extractApiErrorDetail(await res.text().catch(() => ''));
      throw new Error(`HTTP ${res.status}${detail ? `：${detail}` : ''}`);
    }
    return { model: openaiModel, latencyMs: Date.now() - started };
  }

  const key = (geminiApiKey || '').trim();
  if (!key) throw new Error('请先填写 Gemini API 密钥');
  let model = (geminiModel || 'auto').trim();
  if (model === 'auto') {
    const rt = await getRuntimeState();
    const pool = rt.geminiModelsList?.length
      ? rt.geminiModelsList
      : await fetchGeminiModels(key).catch(() => GEMINI_FALLBACK_SEED_MODELS);
    model = (rt.resolvedGeminiModel && pool.includes(rt.resolvedGeminiModel))
      ? rt.resolvedGeminiModel
      : (pool.find(m => /flash/i.test(m)) || pool[0] || GEMINI_FALLBACK_SEED_MODELS[0]);
  }

  // 只测当前选中的这 1 个模型，8 秒超时，立即返回明确结果
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const testWork = async () => {
    const genConfig = { maxOutputTokens: 16, temperature: 0 };
    const thinkingConfig = buildGeminiThinkingConfig(model);
    if (thinkingConfig) genConfig.thinkingConfig = thinkingConfig;
    const reqBody = {
      contents: [{ parts: [{ text: 'Reply OK' }] }],
      generationConfig: genConfig
    };
    let res = await fetchWithTimeout(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify(reqBody)
    }, 8000);
    if (thinkingConfig && res.status === 400) {
      const errText = await res.clone().text().catch(() => '');
      if (isThinkingParamError(400, extractApiErrorDetail(errText) || errText)) {
        delete reqBody.generationConfig.thinkingConfig;
        res = await fetchWithTimeout(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
          body: JSON.stringify(reqBody)
        }, 8000);
      }
    }
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      const detail = extractApiErrorDetail(errText);
      if (geminiKeyId && (res.status === 401 || res.status === 403 || res.status === 429 || res.status === 503)) {
        const curPool = await getKeyPoolState();
        const prevHits = curPool.keys[geminiKeyId]?.cooldownHits || 0;
        await patchKeyState(geminiKeyId, computeGeminiKeyCooldown(res.status, errText, res.headers.get('retry-after'), prevHits, model));
      }
      throw new Error(`${model}: HTTP ${res.status}${detail ? `：${detail}` : ''}`);
    }
    if (geminiKeyId) {
      await patchKeyState(geminiKeyId, { cooldownUntil: 0, cooldownKind: '', cooldownHits: 0, cooldownReason: '' });
    }
    await patchRuntimeState({ resolvedGeminiModel: model, lastError: '' });
    return { model, latencyMs: Date.now() - started };
  };

  return await Promise.race([
    testWork(),
    new Promise((_, reject) => setTimeout(() => reject(new Error(`${model}: 请求超时 (8s)`)), 8000))
  ]);
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.target !== 'background') return;
  (async () => {
    try {
      switch (msg.type) {
        case 'GET_SETTINGS':
          sendResponse({ ok: true, data: await getSettings() });
          break;
        case 'UPDATE_SETTINGS': {
          const prev = await getSettings();
          const patch = msg.payload || {};
          const next = await updateSettings(patch);
          const prevKeysSig = JSON.stringify(getActiveGeminiKeys(prev).map(x => [x.id, x.key]));
          const nextKeysSig = JSON.stringify(getActiveGeminiKeys(next).map(x => [x.id, x.key]));
          const modelChanged = patch.geminiModel !== undefined && patch.geminiModel !== prev.geminiModel;
          const keyChanged = prevKeysSig !== nextKeysSig;
          if (modelChanged || keyChanged) {
            await patchRuntimeState({ resolvedGeminiModel: '' });
          }
          if (keyChanged) {
            const pool = await getKeyPoolState();
            const prevById = new Map((prev.geminiApiKeys || []).map(x => [x.id, String(x.key || '').trim()]));
            const nextIds = new Set(getActiveGeminiKeys(next).map(x => x.id));
            let changed = false;
            for (const id of Object.keys(pool.keys)) {
              const newEntry = (next.geminiApiKeys || []).find(x => x.id === id);
              if (!nextIds.has(id) || (prevById.has(id) && prevById.get(id) !== String(newEntry?.key || '').trim())) {
                delete pool.keys[id];
                changed = true;
              }
            }
            if (changed) await saveKeyPoolState(pool);
          }
          const tabs = await chrome.tabs.query({});
          for (const t of tabs) {
            if (t.id) chrome.tabs.sendMessage(t.id, { target: 'content', type: 'SETTINGS_CHANGED', payload: next }).catch(() => {});
          }
          sendResponse({ ok: true, data: next });
          break;
        }
        case 'GET_RUNTIME_STATUS': {
          const [settings, runtime, cache, keyPool] = await Promise.all([
            getSettings(),
            getRuntimeState(),
            getCacheStats(),
            getKeyPoolState()
          ]);
          sendResponse({ ok: true, data: { swVersion: SW_BUILD_VERSION, settings, runtime, cache, keyPool } });
          break;
        }
        case 'RESET_GEMINI_KEY_STATES': {
          const keyPool = await resetKeyPoolStates();
          sendResponse({ ok: true, data: keyPool });
          break;
        }
        case 'GET_CACHE_STATS':
          sendResponse({ ok: true, data: await getCacheStats() });
          break;
        case 'CLEAR_CACHE':
          await clearCache();
          sendResponse({ ok: true, data: { count: 0 } });
          break;
        case 'FETCH_GEMINI_MODELS': {
          const settings = await getSettings();
          const key = (msg.payload?.apiKey || settings.geminiApiKey || '').trim();
          const models = await fetchGeminiModels(key);
          sendResponse({ ok: true, data: models });
          break;
        }
        case 'TEST_CONNECTION':
          sendResponse({ ok: true, data: await handleTestConnection(msg.payload || {}) });
          break;
        case 'TRANSLATE_BATCH': {
          const out = await Promise.race([
            handleTranslateBatch(msg.payload || {}),
            new Promise((_, reject) => setTimeout(() => reject(makeTypedError('TIMEOUT', '本批处理超过 52 秒，已主动中止以防卡死')), 52000))
          ]);
          if (out?.failed) {
            sendResponse({ ok: false, error: out.error, code: out.code, repairDataUrls: out.repairDataUrls });
          } else {
            sendResponse({ ok: true, data: out });
          }
          break;
        }
        case 'INJECT_TAB': {
          const tabId = msg.payload?.tabId || sender.tab?.id;
          if (!tabId) throw new Error('无效标签页');
          const originPattern = normalizeOriginPattern(msg.payload?.originPattern);
          if (originPattern && !isBuiltInMiwuPattern(originPattern)) {
            const settings = await getSettings();
            const curHosts = Array.isArray(settings.extraHosts) ? settings.extraHosts : [];
            const nextHosts = curHosts.includes(originPattern) ? curHosts : [...curHosts, originPattern];
            if (nextHosts !== curHosts) {
              await updateSettings({ extraHosts: nextHosts });
            }
            await syncExtraHostScripts(nextHosts);
          }
          await chrome.scripting.insertCSS({ target: { tabId }, files: ['content/content.css'] });
          await chrome.scripting.executeScript({ target: { tabId }, files: ['content/content.js'] });
          await chrome.tabs.sendMessage(tabId, { target: 'content', type: 'FORCE_SCAN' }).catch(() => {});
          sendResponse({ ok: true });
          break;
        }
        case 'UNREGISTER_HOST_SCRIPT': {
          const originPattern = normalizeOriginPattern(msg.payload?.originPattern);
          if (originPattern) {
            await unregisterExtraHostScript(originPattern);
            const settings = await getSettings();
            const curHosts = Array.isArray(settings.extraHosts) ? settings.extraHosts : [];
            if (curHosts.includes(originPattern)) {
              await updateSettings({ extraHosts: curHosts.filter(h => h !== originPattern) });
            }
          }
          sendResponse({ ok: true });
          break;
        }
        default:
          sendResponse({ ok: false, error: `未知指令: ${msg.type}` });
      }
    } catch (err) {
      sendResponse({ ok: false, error: err?.message || String(err), code: err?.code || 'ERROR' });
    }
  })();
  return true;
});

chrome.runtime.onInstalled.addListener(async () => {
  const current = await getSettings();
  await updateSettings(current);
  await syncExtraHostScripts(current.extraHosts || []);
});

chrome.runtime.onStartup.addListener(async () => {
  const current = await getSettings();
  await syncExtraHostScripts(current.extraHosts || []);
});
