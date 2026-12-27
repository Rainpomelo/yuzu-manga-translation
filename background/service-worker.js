import { FREE_TIER_MODEL_QUOTAS, GEMINI_FALLBACK_SEED_MODELS, buildVisionPrompt, getFreeQuotaMeta, sortGeminiModels } from '../shared/constants.js';
import { bumpDailyCounter, getRuntimeState, getSettings, patchRuntimeState, updateSettings } from '../shared/storage.js';
import { buildCacheKey, clearCache, getCacheStats, getCachedBatch, setCachedBatch } from '../shared/cache.js';

const SW_BUILD_VERSION = '1.3.1';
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

async function callGeminiVision(settings, stitched) {
  const apiKey = settings.geminiApiKey?.trim();
  if (!apiKey) {
    throw makeTypedError('NO_KEY', '未配置 Gemini API 密钥');
  }
  const prompt = buildVisionPrompt(
    settings.sourceLang,
    settings.targetLang,
    settings.translateSfx,
    stitched.width,
    stitched.height
  );

  const deadline = Date.now() + 42000;

  const attempt = async (model) => {
    const remaining = deadline - Date.now();
    if (remaining < 3000) {
      throw makeTypedError('TIMEOUT', `${model}: 总耗时已达上限`);
    }
    const perCallTimeout = Math.min(18000, remaining);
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
                  source: { type: 'STRING' },
                  translation: { type: 'STRING' }
                },
                required: ['box_2d', 'type', 'source', 'translation']
              }
            }
          },
          required: ['items']
        }
      }
    };

    const res = await fetchWithTimeout(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey
      },
      body: JSON.stringify(body)
    }, perCallTimeout);

    if (res.status === 404) {
      throw makeTypedError('MODEL_NOT_FOUND', `模型 ${model} 不存在或已下线`);
    }
    if (res.status === 401 || res.status === 403) {
      throw makeTypedError('AUTH', `Gemini 密钥无效 (HTTP ${res.status})`);
    }
    if (res.status === 429 || res.status === 503) {
      const ra = Number(res.headers.get('retry-after') || 0);
      const waitMs = ra > 0 ? Math.min(8000, ra * 1000) : 2500;
      throw makeTypedError('RATE_LIMIT', `${model} 限流/繁忙 (HTTP ${res.status})`, waitMs);
    }
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      const detail = extractApiErrorDetail(errText);
      if (/SAFETY|PROHIBITED|BLOCK/i.test(detail || errText)) {
        throw makeTypedError('SAFETY', `触发安全拦截${detail ? `：${detail}` : ''}`);
      }
      throw makeTypedError('NETWORK', `${model} HTTP ${res.status}${detail ? `：${detail}` : ''}`);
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
    return {
      model,
      items: normalizeItems(parsed, stitched.width, stitched.height, settings.translateSfx)
    };
  };

  let chain = await getGeminiCandidateChain(settings, false);
  let lastErr = null;
  let refreshedOnce = false;

  for (let i = 0; i < chain.length; i++) {
    const model = chain[i];
    try {
      const res = await attempt(model);
      await patchRuntimeState({ resolvedGeminiModel: model, lastError: '' });
      return res;
    } catch (err) {
      lastErr = err;
      // 密钥错误或安全拦截不换模型盲试
      if (err.code === 'AUTH' || err.code === 'SAFETY' || err.code === 'NO_KEY') {
        throw err;
      }
      // 模型 404 时尝试刷新一次官方模型列表
      if (err.code === 'MODEL_NOT_FOUND' && !refreshedOnce && settings.geminiModel === 'auto') {
        refreshedOnce = true;
        chain = (await getGeminiCandidateChain(settings, true)).filter(m => m !== model);
        i = -1;
        continue;
      }
      // 429 / 503 / 超时 / 404 顺延试下一个可用模型（总预算 <= 42s）
      if (i < chain.length - 1 && (deadline - Date.now()) > 4000) {
        await sleep(Math.min(1200, err.retryAfterMs || 500));
        continue;
      }
      break;
    }
  }

  if (lastErr?.code === 'RATE_LIMIT') {
    await patchRuntimeState({ cooldownUntil: Date.now() + 8000, lastError: lastErr.message });
  }
  throw lastErr || makeTypedError('NETWORK', '所有可用 Flash 模型均请求失败');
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

  const res = await fetchWithTimeout(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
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
    })
  }, 20000);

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
    if (Date.now() - enqueuedAt > 20000) {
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
        // 根据当前模型实际免费 RPM 自动抬高最小间隔（例如 5 RPM 模型至少 12.2s，15 RPM 不低于用户设置）
        let effectiveInterval = settings.minIntervalMs;
        if (primaryEngine === 'gemini') {
          const rtNow = await getRuntimeState();
          const activeId = (settings.geminiModel && settings.geminiModel !== 'auto')
            ? settings.geminiModel
            : (rtNow.resolvedGeminiModel || '');
          const qMeta = getFreeQuotaMeta(activeId);
          if (qMeta?.rpm > 0) {
            effectiveInterval = Math.max(effectiveInterval, Math.ceil(60000 / qMeta.rpm) + 200);
          }
        }
        const cloudRes = await runCloudQueued(effectiveInterval, async () => {
          return primaryEngine === 'openai'
            ? await callOpenAIVision(settings, stitched)
            : await callGeminiVision(settings, stitched);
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
  const { provider, geminiApiKey, geminiModel, openaiBaseUrl, openaiApiKey, openaiModel } = payload;
  const started = Date.now();
  if (provider === 'openai') {
    const baseUrl = (openaiBaseUrl || '').trim().replace(/\/+$/, '');
    if (!baseUrl) throw new Error('请先填写接口地址');
    const headers = { 'Content-Type': 'application/json' };
    if (openaiApiKey?.trim()) headers.Authorization = `Bearer ${openaiApiKey.trim()}`;
    const res = await fetchWithTimeout(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: (openaiModel || '').trim(),
        max_tokens: 16,
        messages: [{ role: 'user', content: 'Reply OK' }]
      })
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
    const res = await fetchWithTimeout(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({
        contents: [{ parts: [{ text: 'Reply OK' }] }],
        generationConfig: { maxOutputTokens: 16, temperature: 0 }
      })
    }, 8000);
    if (!res.ok) {
      const detail = extractApiErrorDetail(await res.text().catch(() => ''));
      throw new Error(`${model}: HTTP ${res.status}${detail ? `：${detail}` : ''}`);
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
          const modelChanged = patch.geminiModel !== undefined && patch.geminiModel !== prev.geminiModel;
          const keyChanged = patch.geminiApiKey !== undefined && patch.geminiApiKey.trim() !== (prev.geminiApiKey || '').trim();
          if (modelChanged || keyChanged) {
            await patchRuntimeState({ resolvedGeminiModel: '' });
          }
          const tabs = await chrome.tabs.query({});
          for (const t of tabs) {
            if (t.id) chrome.tabs.sendMessage(t.id, { target: 'content', type: 'SETTINGS_CHANGED', payload: next }).catch(() => {});
          }
          sendResponse({ ok: true, data: next });
          break;
        }
        case 'GET_RUNTIME_STATUS': {
          const [settings, runtime, cache] = await Promise.all([
            getSettings(),
            getRuntimeState(),
            getCacheStats()
          ]);
          sendResponse({ ok: true, data: { swVersion: SW_BUILD_VERSION, settings, runtime, cache } });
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
