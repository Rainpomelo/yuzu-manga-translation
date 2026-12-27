import { GOOGLE_SL_MAP, TESS_LANG_MAP } from '../shared/constants.js';

const stitchCache = new Map();
const MAX_STITCH_CACHE = 4;
const STITCH_TTL_MS = 180000;

let ocrWorker = null;
let ocrWorkerLang = '';
let ocrInitPromise = null;

function pruneStitchCache() {
  const now = Date.now();
  for (const [k, v] of stitchCache.entries()) {
    if (now - v.createdAt > STITCH_TTL_MS) {
      stitchCache.delete(k);
    }
  }
  while (stitchCache.size > MAX_STITCH_CACHE) {
    const oldestKey = stitchCache.keys().next().value;
    stitchCache.delete(oldestKey);
  }
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 12000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: ctrl.signal });
  } catch (err) {
    if (err?.name === 'AbortError') {
      throw new Error(`请求超时 (${Math.round(timeoutMs / 1000)}s)`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(fr.result);
    fr.onerror = () => reject(fr.error || new Error('图片编码失败'));
    fr.readAsDataURL(blob);
  });
}

async function fetchImageBlob(url, dataUrl) {
  if (dataUrl && dataUrl.startsWith('data:')) {
    const res = await fetch(dataUrl);
    return await res.blob();
  }
  try {
    const res = await fetchWithTimeout(url, { credentials: 'omit', mode: 'cors' }, 6000);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.blob();
  } catch (err) {
    // 已经是网络超时就不再翻倍重试拖垮整批预算
    if (/超时/.test(err?.message || '')) throw err;
    const res = await fetchWithTimeout(url, { credentials: 'include' }, 6000);
    if (!res.ok) throw new Error(`图片读取失败 HTTP ${res.status}`);
    return await res.blob();
  }
}

/**
 * 有限并发（并发 3）抓取切片：显著缩短拼图等待，同时避免打爆原网页图床 CDN
 */
async function stitchBatch({ urls, dataUrls = [], needRepairIndices = [], maxImageWidth = 960, jpegQuality = 0.86 }) {
  pruneStitchCache();
  const repairSet = new Set(needRepairIndices || []);
  const repairDataUrls = {};
  const results = new Array(urls.length).fill(null);
  let nextIdx = 0;
  let firstError = null;
  const concurrency = Math.min(3, Math.max(1, urls.length));

  const worker = async () => {
    while (true) {
      const i = nextIdx++;
      if (i >= urls.length) break;
      try {
        const blob = await fetchImageBlob(urls[i], dataUrls[i]);
        const bmp = await createImageBitmap(blob);
        let repairDataUrl = '';
        if (repairSet.has(i)) {
          try {
            repairDataUrl = await blobToDataUrl(blob);
          } catch {
            // 补图失败不影响翻译
          }
        }
        results[i] = { index: i, bmp, repairDataUrl };
      } catch (err) {
        if (!firstError) firstError = err;
      }
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => worker()));

  const bitmaps = [];
  const validIndices = [];
  for (const r of results) {
    if (!r) continue;
    bitmaps.push(r.bmp);
    validIndices.push(r.index);
    if (r.repairDataUrl) {
      repairDataUrls[r.index] = r.repairDataUrl;
    }
  }
  if (!bitmaps.length) {
    if (urls.length === 1 && firstError) throw firstError;
    throw new Error('该批图片全部下载失败或超时');
  }

  const maxNatW = Math.max(...bitmaps.map(b => b.width));
  const outW = Math.min(maxImageWidth, maxNatW);
  const scaledHeights = bitmaps.map(b => Math.max(1, Math.round(b.height * (outW / b.width))));
  let outH = scaledHeights.reduce((a, b) => a + b, 0);

  const MAX_CANVAS_H = 6000;
  let globalScale = 1;
  if (outH > MAX_CANVAS_H) {
    globalScale = MAX_CANVAS_H / outH;
  }
  const finalW = Math.max(1, Math.round(outW * globalScale));
  const finalHeights = scaledHeights.map(h => Math.max(1, Math.round(h * globalScale)));
  const finalH = finalHeights.reduce((a, b) => a + b, 0);

  const canvas = document.createElement('canvas');
  canvas.width = finalW;
  canvas.height = finalH;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, finalW, finalH);

  const sliceOffsets = [];
  let y = 0;
  for (let k = 0; k < bitmaps.length; k++) {
    const sh = finalHeights[k];
    ctx.drawImage(bitmaps[k], 0, y, finalW, sh);
    sliceOffsets.push({
      index: validIndices[k],
      y0: y,
      y1: y + sh,
      normY0: y / finalH,
      normY1: (y + sh) / finalH,
      naturalW: bitmaps[k].width,
      naturalH: bitmaps[k].height
    });
    y += sh;
    bitmaps[k].close();
  }

  const dataUrl = canvas.toDataURL('image/jpeg', jpegQuality);
  const base64 = dataUrl.split(',')[1];
  const stitchId = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  stitchCache.set(stitchId, { canvas, ctx, width: finalW, height: finalH, sliceOffsets, createdAt: Date.now() });

  return { stitchId, width: finalW, height: finalH, base64, mimeType: 'image/jpeg', sliceOffsets, repairDataUrls };
}

function median(arr) {
  if (!arr.length) return 255;
  const sorted = arr.slice().sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function rgbToHex(r, g, b) {
  const c = n => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
  return `#${c(r)}${c(g)}${c(b)}`;
}

function sampleBoxStyle(ctx, w, h, box2d, type) {
  if (!Array.isArray(box2d) || box2d.length !== 4) {
    return { bgColor: '#ffffff', textColor: '#111827', borderColor: '#1f2937', isNoisyBg: type === 'sfx' };
  }
  const [ymin, xmin, ymax, xmax] = box2d;
  const x0 = Math.max(0, Math.floor((xmin / 1000) * w));
  const y0 = Math.max(0, Math.floor((ymin / 1000) * h));
  const x1 = Math.min(w - 1, Math.ceil((xmax / 1000) * w));
  const y1 = Math.min(h - 1, Math.ceil((ymax / 1000) * h));
  const bw = Math.max(2, x1 - x0 + 1);
  const bh = Math.max(2, y1 - y0 + 1);

  const px0 = Math.max(0, x0 - 4);
  const py0 = Math.max(0, y0 - 4);
  const px1 = Math.min(w - 1, x1 + 4);
  const py1 = Math.min(h - 1, y1 + 4);
  const regW = px1 - px0 + 1;
  const regH = py1 - py0 + 1;
  const buf = ctx.getImageData(px0, py0, regW, regH).data;

  const rs = [], gs = [], bs = [], lums = [];
  const samplePixel = (sx, sy) => {
    const idx = ((sy - py0) * regW + (sx - px0)) * 4;
    const r = buf[idx], g = buf[idx + 1], b = buf[idx + 2];
    if (r - g > 38 && r - b > 38 && r > 140) return;
    rs.push(r); gs.push(g); bs.push(b);
    lums.push(0.299 * r + 0.587 * g + 0.114 * b);
  };

  const stepX = Math.max(1, Math.floor((px1 - px0) / 14));
  const stepY = Math.max(1, Math.floor((py1 - py0) / 10));
  for (let x = px0; x <= px1; x += stepX) {
    samplePixel(x, py0);
    samplePixel(x, py1);
  }
  for (let y = py0; y <= py1; y += stepY) {
    samplePixel(px0, y);
    samplePixel(px1, y);
  }

  const innerStepX = Math.max(2, Math.floor(bw / 6));
  const innerStepY = Math.max(2, Math.floor(bh / 4));
  const irs = [], igs = [], ibs = [], ilums = [];
  for (let y = y0; y <= y1; y += innerStepY) {
    for (let x = x0; x <= x1; x += innerStepX) {
      const idx = ((y - py0) * regW + (x - px0)) * 4;
      const r = buf[idx], g = buf[idx + 1], b = buf[idx + 2];
      if (r - g > 38 && r - b > 38 && r > 140) continue;
      irs.push(r); igs.push(g); ibs.push(b);
      ilums.push(0.299 * r + 0.587 * g + 0.114 * b);
    }
  }

  const useRs = rs.length >= 6 ? rs : irs;
  const useGs = gs.length >= 6 ? gs : igs;
  const useBs = bs.length >= 6 ? bs : ibs;
  const useLums = lums.length >= 6 ? lums : ilums;

  if (!useLums.length) {
    return { bgColor: '#ffffff', textColor: '#111827', borderColor: '#374151', isNoisyBg: type === 'sfx' };
  }

  const medR = median(useRs);
  const medG = median(useGs);
  const medB = median(useBs);
  const medLum = median(useLums);
  const meanLum = useLums.reduce((a, b) => a + b, 0) / useLums.length;
  const variance = useLums.reduce((a, b) => a + (b - meanLum) ** 2, 0) / useLums.length;
  const std = Math.sqrt(variance);
  const isNoisyBg = type === 'sfx' || std > 52;

  let bgR = medR, bgG = medG, bgB = medB;
  if (!isNoisyBg && medLum > 205 && Math.abs(medR - medG) < 20 && Math.abs(medG - medB) < 20) {
    bgR = 255; bgG = 255; bgB = 255;
  }

  const isLight = (0.299 * bgR + 0.587 * bgG + 0.114 * bgB) >= 135;
  return {
    bgColor: rgbToHex(bgR, bgG, bgB),
    textColor: isLight ? '#111827' : '#f9fafb',
    borderColor: isLight ? 'rgba(17, 24, 39, 0.16)' : 'rgba(255, 255, 255, 0.22)',
    isNoisyBg
  };
}

function attachStyles(stitchId, items) {
  const entry = stitchCache.get(stitchId);
  if (!entry) {
    return items.map(it => ({
      ...it,
      bgColor: '#ffffff',
      textColor: '#111827',
      borderColor: 'rgba(17,24,39,0.16)',
      isNoisyBg: it.type === 'sfx'
    }));
  }
  const { ctx, width, height } = entry;
  return items.map(it => ({
    ...it,
    ...sampleBoxStyle(ctx, width, height, it.box_2d, it.type)
  }));
}

async function getOcrWorker(lang) {
  if (ocrWorker && ocrWorkerLang === lang) return ocrWorker;
  if (ocrInitPromise) {
    await ocrInitPromise;
    if (ocrWorker && ocrWorkerLang === lang) return ocrWorker;
  }
  ocrInitPromise = (async () => {
    if (ocrWorker) {
      await ocrWorker.terminate().catch(() => {});
      ocrWorker = null;
    }
    const base = chrome.runtime.getURL('vendor/tesseract/');
    const worker = await globalThis.Tesseract.createWorker(lang, 1, {
      workerPath: base + 'worker.min.js',
      corePath: base + 'tesseract-core-simd-lstm.wasm.js',
      langPath: base + 'lang-data',
      workerBlobURL: false,
      gzip: true,
      logger: () => {}
    });
    await worker.setParameters({ tessedit_pageseg_mode: '11' });
    ocrWorker = worker;
    ocrWorkerLang = lang;
    return worker;
  })();
  try {
    return await ocrInitPromise;
  } finally {
    ocrInitPromise = null;
  }
}

function cleanComicText(text, sourceLang) {
  let t = text.replace(/\s+/g, ' ').replace(/[|¦]+/g, ' ').trim();
  if (sourceLang === 'en' || sourceLang === 'auto') {
    t = t
      .replace(/\bT['’]M\b/g, "I'M")
      .replace(/\b1['’]M\b/g, "I'M")
      .replace(/\b15\b(?=\s+(?:AN|A|THE|SO|NOT|MY|YOUR|OUR|VERY|REALLY|JUST|SUCH|TOO))/g, 'IS')
      .replace(/(?<=[A-Z]\s)1(?=\s[A-Z])/g, 'I')
      .replace(/\s+([,.!?…]+)/g, '$1')
      .trim();
  }
  return t;
}

function isWatermarkOrNoise(text) {
  if (!text) return true;
  if (/miwu|bakamh|toon|http:|https:|www\.|\.com\b|\.app\b|\.net\b|\.org\b/i.test(text)) return true;
  const stripped = text.replace(/^[^A-Za-z0-9\u3040-\u30ff\u4e00-\u9fff\uac00-\ud7af]+|[^A-Za-z0-9\u3040-\u30ff\u4e00-\u9fff\uac00-\ud7af]+$/g, '');
  const alnum = (stripped.match(/[A-Za-z0-9\u3040-\u30ff\u4e00-\u9fff\uac00-\ud7af]/g) || []).length;
  const shortAllowed = /^(HI|OH|NO|OK|GO|AH|UH|HA|HE|ME|WE|DO|UP|ON|IN|IT|IS|IF|OR|SO|BY|MY|YA|YO|EH|HM|HMM|YES|HEY|HUH|ACK|WOW|UGH|YEP|NAH|WHY|WHO)$/i;
  if (alnum < 2) return true;
  if (/^[A-Za-z]{2,3}$/.test(stripped) && !shortAllowed.test(stripped)) {
    return true;
  }
  if (/^[A-Z\s]{4,}$/.test(stripped) && !/[AEIOUY]/i.test(stripped)) return true;
  return false;
}

function clusterOcrLines(lines, w, h, sourceLang) {
  const valid = [];
  for (const l of lines) {
    const raw = (l.text || '').replace(/[^\x20-\x7E\u3040-\u30ff\u4e00-\u9fff\uac00-\ud7af]/g, ' ').trim();
    const text = cleanComicText(raw, sourceLang);
    const conf = Math.round(l.confidence || 0);
    // 漫画体与锯齿气泡置信度常在 50~70 之间，配合严格杂噪过滤把漏掉的对白抓回来
    if (conf < 48 || isWatermarkOrNoise(text)) continue;
    valid.push({
      text,
      conf,
      x0: l.bbox.x0,
      y0: l.bbox.y0,
      x1: l.bbox.x1,
      y1: l.bbox.y1
    });
  }
  valid.sort((a, b) => a.y0 - b.y0);

  const blocks = [];
  for (const ln of valid) {
    const target = blocks.find(b => {
      const yGap = ln.y0 - b.y1;
      const xOverlap = Math.min(b.x1, ln.x1) - Math.max(b.x0, ln.x0);
      const minW = Math.min(b.x1 - b.x0, ln.x1 - ln.x0);
      const closeX = Math.abs((b.x0 + b.x1) / 2 - (ln.x0 + ln.x1) / 2) < 135;
      return yGap >= -14 && yGap <= 40 && (xOverlap > Math.max(10, minW * 0.25) || closeX);
    });
    if (target) {
      target.text += (sourceLang === 'ja' ? '' : ' ') + ln.text;
      target.x0 = Math.min(target.x0, ln.x0);
      target.y0 = Math.min(target.y0, ln.y0);
      target.x1 = Math.max(target.x1, ln.x1);
      target.y1 = Math.max(target.y1, ln.y1);
      target.count += 1;
    } else {
      blocks.push({ ...ln, count: 1 });
    }
  }

  return blocks
    .filter(b => b.text.length >= 2 && (b.x1 - b.x0) < w * 0.92 && (b.y1 - b.y0) < h * 0.45)
    .map(b => ({
      box_2d: [
        Math.max(0, Math.round((b.y0 / h) * 1000)),
        Math.max(0, Math.round((b.x0 / w) * 1000)),
        Math.min(1000, Math.round((b.y1 / h) * 1000)),
        Math.min(1000, Math.round((b.x1 / w) * 1000))
      ],
      type: b.count === 1 && b.text.length <= 10 ? 'sfx' : 'dialogue',
      source: b.text.trim(),
      translation: ''
    }));
}

async function translateViaGoogleFree(text, sourceLang, targetLang) {
  const sl = GOOGLE_SL_MAP[sourceLang] || 'auto';
  const tl = targetLang === 'zh-TW' ? 'zh-TW' : 'zh-CN';
  const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${encodeURIComponent(sl)}&tl=${encodeURIComponent(tl)}&dt=t&q=${encodeURIComponent(text)}`;
  const res = await fetchWithTimeout(url, {}, 10000);
  if (!res.ok) throw new Error(`谷歌免费翻译 HTTP ${res.status}`);
  const json = await res.json();
  if (!Array.isArray(json?.[0])) throw new Error('翻译返回格式异常');
  return json[0].map(seg => seg?.[0] || '').join('').trim();
}

async function runFallbackOcr({ stitchId, sourceLang = 'auto', targetLang = 'zh-CN', translateSfx = true }) {
  const entry = stitchCache.get(stitchId);
  if (!entry) throw new Error('拼图缓存已过期，请重试');
  const { canvas, width, height } = entry;

  const binCanvas = document.createElement('canvas');
  binCanvas.width = width;
  binCanvas.height = height;
  const bctx = binCanvas.getContext('2d', { willReadFrequently: true });
  bctx.drawImage(canvas, 0, 0);
  const imgData = bctx.getImageData(0, 0, width, height);
  const d = imgData.data;
  for (let i = 0; i < d.length; i += 4) {
    const r = d[i], g = d[i + 1], b = d[i + 2];
    const isInk = (r < 125 && g < 115 && b < 115);
    const val = isInk ? 0 : 255;
    d[i] = val; d[i + 1] = val; d[i + 2] = val; d[i + 3] = 255;
  }
  bctx.putImageData(imgData, 0, 0);

  const tessLang = TESS_LANG_MAP[sourceLang] || 'eng';
  const worker = await getOcrWorker(tessLang);
  const result = await Promise.race([
    worker.recognize(binCanvas),
    new Promise((_, reject) => setTimeout(() => reject(new Error('离线 OCR 超时 (25s)')), 25000))
  ]);
  const lines = result?.data?.lines || [];
  let items = clusterOcrLines(lines, width, height, sourceLang);
  if (!translateSfx) {
    items = items.filter(it => it.type !== 'sfx');
  }

  if (items.length) {
    const SEP = '\n[[MCT_SPLIT]]\n';
    const joined = items.map(it => it.source).join(SEP);
    let translatedParts = null;
    try {
      const trAll = await translateViaGoogleFree(joined, sourceLang, targetLang);
      const split = trAll.split(/\[\[\s*MCT_SPLIT\s*\]\]/i).map(s => s.trim());
      if (split.length === items.length) {
        translatedParts = split;
      }
    } catch {
      translatedParts = null;
    }
    if (!translatedParts) {
      translatedParts = [];
      for (const it of items) {
        try {
          translatedParts.push(await translateViaGoogleFree(it.source, sourceLang, targetLang));
        } catch {
          translatedParts.push(it.source);
        }
      }
    }
    items = items.map((it, i) => ({ ...it, translation: translatedParts[i] || it.source }));
  }

  return attachStyles(stitchId, items);
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.target !== 'offscreen') return;
  (async () => {
    try {
      if (msg.type === 'STITCH_BATCH') {
        sendResponse({ ok: true, data: await stitchBatch(msg.payload) });
      } else if (msg.type === 'SAMPLE_STYLES') {
        sendResponse({ ok: true, data: attachStyles(msg.payload.stitchId, msg.payload.items) });
      } else if (msg.type === 'FALLBACK_OCR') {
        sendResponse({ ok: true, data: await runFallbackOcr(msg.payload) });
      } else if (msg.type === 'RELEASE_STITCH') {
        stitchCache.delete(msg.payload.stitchId);
        sendResponse({ ok: true });
      } else {
        sendResponse({ ok: false, error: '未知的 offscreen 指令' });
      }
    } catch (err) {
      sendResponse({ ok: false, error: err?.message || String(err) });
    }
  })();
  return true;
});
