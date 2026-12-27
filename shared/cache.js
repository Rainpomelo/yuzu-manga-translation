const DB_NAME = 'mct_translation_cache_v1';
const STORE_NAME = 'batches';
const DB_VERSION = 1;

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: 'key' });
        store.createIndex('createdAt', 'createdAt', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('无法打开缓存数据库'));
  });
}

export function buildCacheKey({ urls, sourceLang, targetLang, engine, translateSfx }) {
  // 同一组切图 URL + 语言 + 是否翻拟声词 组成稳定键
  const urlKey = urls.join('|');
  // 使用简短哈希避免 IndexedDB key 过长
  let h1 = 5381;
  let h2 = 52711;
  for (let i = 0; i < urlKey.length; i++) {
    const ch = urlKey.charCodeAt(i);
    h1 = ((h1 << 5) + h1) ^ ch;
    h2 = ((h2 << 5) + h2) ^ ch;
  }
  const hash = (h1 >>> 0).toString(36) + '_' + (h2 >>> 0).toString(36) + '_' + urlKey.length;
  return `${engine}:${sourceLang}:${targetLang}:${translateSfx ? 1 : 0}:${hash}`;
}

export async function getCachedBatch(key) {
  let db;
  try {
    db = await openDb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  } finally {
    db?.close();
  }
}

export async function setCachedBatch(entry) {
  let db;
  try {
    db = await openDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put({
        ...entry,
        createdAt: Date.now()
      });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db?.close();
  }
}

export async function getCacheStats() {
  let db;
  try {
    db = await openDb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const countReq = store.count();
      countReq.onsuccess = () => resolve({ count: countReq.result || 0 });
      countReq.onerror = () => reject(countReq.error);
    });
  } catch {
    return { count: 0 };
  } finally {
    db?.close();
  }
}

export async function clearCache() {
  let db;
  try {
    db = await openDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db?.close();
  }
}
