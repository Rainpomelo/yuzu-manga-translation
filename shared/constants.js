export const SETTINGS_VERSION = 4;

export const DEFAULT_SETTINGS = {
  settingsVersion: SETTINGS_VERSION,
  uiLang: 'zh',
  enabled: true,
  autoTranslateOnScroll: true,
  sourceLang: 'auto', // 'auto' | 'en' | 'ko' | 'ja'
  targetLang: 'zh-CN', // 'zh-CN' | 'zh-TW'
  provider: 'gemini', // 'gemini' | 'openai' | 'fallback'
  // 默认关闭静默离线 OCR，防止把杂噪误翻污染画面；失败时角标提供一键“离线重译”
  autoFallback: false,
  translateSfx: true,

  // 批处理、预加载与限流（Gemini 免费层自动按模型 RPM 抬高间隔，高速/OpenAI 兼容接口不再被 4.5s 硬拖）
  batchSize: 5, // 连续 5 张切片拼接（109 页约 22 次请求，框准度与省额度平衡）
  preloadPages: 5, // 对齐 1 批预加载（严格只往当前屏幕下方预加载 N 页，0~24）
  minIntervalMs: 800, // 通用最小间隔（Gemini 免费模型会自动按 RPM 拉高；0 表示不额外等待）
  maxImageWidth: 880, // miwumh 720px 原宽不压缩，超大通用图适度缩宽省 token
  jpegQuality: 0.82, // 保持漫画字体锐利同时减小约 20% 上传体积
  repairTimedOutImages: true, // 原网页槽位“加载超时”时顺手把后台已下到的原图补回显示

  // 外观
  fontScale: 100, // 70~150 (%)
  showBatchBadges: true,
  showMiniBar: true,
  bubbleOpacity: 0.99,

  // Gemini（用户自行填写，绝不内置密钥；支持多 Key 轮询平摊）
  geminiApiKey: '',
  geminiApiKeys: [], // [{ id, label, key }]
  geminiModel: 'auto', // 'auto' 或具体模型名

  // 自定义 OpenAI 兼容视觉接口（如 DeepSeek / SiliconFlow / OpenRouter / Ollama）
  openaiBaseUrl: 'https://api.openai.com/v1',
  openaiApiKey: '',
  openaiModel: 'gpt-4o-mini',

  // 缓存
  enableCache: true,

  // 已手动授权启用的额外域名列表
  extraHosts: []
};

// AI Studio 免费层级常用文本/视觉模型参考额度表
export const FREE_TIER_MODEL_QUOTAS = [
  { id: 'gemini-3.5-flash-lite', rpm: 15, tpm: '250K', rpd: '500', group: 'high', label: '15 RPM、250K TPM、500 RPD' },
  { id: 'gemini-3.1-flash-lite', rpm: 15, tpm: '250K', rpd: '500', group: 'high', label: '15 RPM、250K TPM、500 RPD' },
  { id: 'gemma-4-31b-it', rpm: 30, tpm: '16K', rpd: '14.4K', group: 'high', label: '30 RPM、16K TPM、14.4K RPD' },
  { id: 'gemma-4-26b-a4b-it', rpm: 30, tpm: '16K', rpd: '14.4K', group: 'high', label: '30 RPM、16K TPM、14.4K RPD' },
  { id: 'gemini-3.8-flash', rpm: 5, tpm: '250K', rpd: '20', group: 'limited', label: '5 RPM、250K TPM、20 RPD' },
  { id: 'gemini-3.6-flash', rpm: 5, tpm: '250K', rpd: '20', group: 'limited', label: '5 RPM、250K TPM、20 RPD' },
  { id: 'gemini-3-flash', rpm: 5, tpm: '250K', rpd: '20', group: 'limited', label: '5 RPM、250K TPM、20 RPD' },
  { id: 'gemini-4-hydrogen', rpm: 5, tpm: '250K', rpd: '20', group: 'limited', label: '5 RPM、250K TPM、20 RPD' },
  { id: 'gemini-4-helium', rpm: 5, tpm: '250K', rpd: '20', group: 'limited', label: '5 RPM、250K TPM、20 RPD' },
  { id: 'gemini-2.5-flash-lite', rpm: 10, tpm: '250K', rpd: '20', group: 'limited', label: '10 RPM、250K TPM、20 RPD' }
];

export const GEMINI_FALLBACK_SEED_MODELS = FREE_TIER_MODEL_QUOTAS.map(m => m.id);

export function getFreeQuotaMeta(modelId) {
  const low = String(modelId || '').toLowerCase();
  if (/tts|audio|live|embedding|transcribe|robotics|image/i.test(low)) return null;
  const exact = FREE_TIER_MODEL_QUOTAS.find(m => m.id === low);
  if (exact) return exact;
  return FREE_TIER_MODEL_QUOTAS.find(m => low.startsWith(m.id + '-') || low.startsWith(m.id + '_')) || null;
}

export const SOURCE_LANG_LABELS = {
  auto: '自动检测',
  en: '英语',
  ko: '韩语',
  ja: '日语'
};

export const TARGET_LANG_LABELS = {
  'zh-CN': '简体中文',
  'zh-TW': '繁体中文'
};

export const PROVIDER_LABELS = {
  gemini: 'Gemini 视觉',
  openai: 'OpenAI 兼容',
  fallback: '离线 OCR'
};

export function getActiveGeminiKeys(settings) {
  const list = Array.isArray(settings?.geminiApiKeys) ? settings.geminiApiKeys : [];
  const normalized = [];
  const seen = new Set();
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    const key = String(item?.key || '').trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    normalized.push({
      id: String(item?.id || `k_${i + 1}`),
      label: String(item?.label || `Key ${normalized.length + 1}`).trim(),
      key
    });
  }
  if (!normalized.length) {
    const single = String(settings?.geminiApiKey || '').trim();
    if (single) {
      normalized.push({ id: 'k_default', label: 'Key 1', key: single });
    }
  }
  return normalized;
}

export const TESS_LANG_MAP = {
  auto: 'eng',
  en: 'eng',
  ko: 'kor',
  ja: 'jpn'
};

export const GOOGLE_SL_MAP = {
  auto: 'auto',
  en: 'en',
  ko: 'ko',
  ja: 'ja'
};

/**
 * 动态给 Gemini 模型排序：优先最新版本号的 Flash（不含 lite 优先），兼容未来 4.x / 5.x 更新
 */
export function sortGeminiModels(models) {
  const unique = Array.from(new Set(models.filter(Boolean)));
  const score = (id) => {
    const low = id.toLowerCase();
    const meta = getFreeQuotaMeta(low);
    const metaIdx = meta ? FREE_TIER_MODEL_QUOTAS.indexOf(meta) : -1;
    if (meta?.group === 'high') {
      return { tier: 0, metaIdx, ver: 0, isPreview: /preview|exp/.test(low) ? 1 : 0 };
    }
    if (meta?.group === 'limited') {
      return { tier: 1, metaIdx, ver: 0, isPreview: /preview|exp/.test(low) ? 1 : 0 };
    }
    const verMatch = low.match(/(?:gemini|gemma)-(\d+(?:\.\d+)?)/);
    const ver = verMatch ? parseFloat(verMatch[1]) : 0;
    const isFlash = /^gemini/.test(low) && /flash/.test(low);
    const isGemma = /^gemma-/.test(low);
    const tier = isFlash ? 2 : (isGemma ? 3 : 4);
    return { tier, metaIdx: 999, ver, isPreview: /preview|exp/.test(low) ? 1 : 0 };
  };

  return unique.sort((a, b) => {
    const sa = score(a);
    const sb = score(b);
    if (sa.tier !== sb.tier) return sa.tier - sb.tier;
    if (sa.tier <= 1 && sa.metaIdx !== sb.metaIdx) return sa.metaIdx - sb.metaIdx;
    if (sa.ver !== sb.ver) return sb.ver - sa.ver;
    if (sa.isPreview !== sb.isPreview) return sa.isPreview - sb.isPreview;
    return b.localeCompare(a);
  });
}

export function buildVisionPrompt(sourceLang, targetLang, translateSfx, imgW, imgH) {
  const srcDesc = sourceLang === 'auto'
    ? 'any foreign language (English, Korean, or Japanese)'
    : { en: 'English', ko: 'Korean', ja: 'Japanese' }[sourceLang] || 'English';
  const tgtDesc = targetLang === 'zh-TW' ? 'Traditional Chinese (繁體中文)' : 'Simplified Chinese (简体中文)';
  const sfxRule = translateSfx
    ? 'Also translate readable sound effects (SFX) and mark their type as "sfx".'
    : 'Skip pure sound effects (SFX) unless they carry plot meaning.';

  return [
    `You are a professional comic/webtoon translator and typesetter.`,
    `The image is a vertically stitched strip (${imgW}x${imgH} px) from a manhwa/manga/webtoon chapter.`,
    `Notice there may be semi-transparent website watermarks (such as red or outlined domain names) overlapping speech bubbles — completely ignore watermarks and logos; NEVER translate or transcribe watermarks.`,
    `Read every comic speech bubble, narration box, sign/note with meaningful text in ${srcDesc}, and translate it naturally into idiomatic ${tgtDesc} matching comic dialogue tone and context across the stitched strip.`,
    sfxRule,
    `Keep names/pronouns consistent across bubbles in this strip.`,
    `For each text region (one object per speech bubble or narration box, NOT one object per line), output:`,
    `- "box_2d": [ymin, xmin, ymax, xmax] normalized integers in 0..1000 tightly enclosing ALL text lines inside that bubble from the very top of line 1 to the very bottom of the last line (never cut off bottom lines, and do not include the outer drawing panel border).`,
    `- "type": "dialogue" | "narration" | "sfx".`,
    `- "translation": natural ${tgtDesc} translation.`,
    `Do NOT include the original source text (saves latency and output tokens).`,
    `If there is no readable comic text in the image, return {"items": []}.`,
    `Return ONLY valid JSON with shape {"items": [...]}.`
  ].join('\n');
}
