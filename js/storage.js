// 작업 내용을 기기(IndexedDB)에 저장해서 앱을 닫았다 열어도 이어서 편집할 수 있게 한다.
const DB_NAME = 'travel-collage';
let dbp = null;

function open() {
  if (dbp) return dbp;
  dbp = new Promise((res, rej) => {
    const r = indexedDB.open(DB_NAME, 1);
    r.onupgradeneeded = () => {
      const db = r.result;
      db.createObjectStore('kv');
      db.createObjectStore('photos', { keyPath: 'id' });
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  return dbp;
}

async function tx(store, mode, fn) {
  const db = await open();
  return new Promise((res, rej) => {
    const t = db.transaction(store, mode);
    const s = t.objectStore(store);
    const req = fn(s);
    t.oncomplete = () => res(req && req.result);
    t.onerror = () => rej(t.error);
    t.onabort = () => rej(t.error);
  });
}

const safe = (p, fallback) => p.catch((e) => { console.warn('[storage]', e); return fallback; });

export const kvGet = (k) => safe(tx('kv', 'readonly', (s) => s.get(k)), undefined);
export const kvSet = (k, v) => safe(tx('kv', 'readwrite', (s) => s.put(v, k)));
export const putPhoto = (rec) => safe(tx('photos', 'readwrite', (s) => s.put(rec)));
export const deletePhoto = (id) => safe(tx('photos', 'readwrite', (s) => s.delete(id)));
export const getAllPhotos = () => safe(tx('photos', 'readonly', (s) => s.getAll()), []);
export async function clearAll() {
  await safe(tx('photos', 'readwrite', (s) => s.clear()));
  await safe(tx('kv', 'readwrite', (s) => s.clear()));
}

/** 사진 메타데이터(조정값)만 갱신 */
export async function updatePhotoTransform(id, t) {
  const db = await open().catch(() => null);
  if (!db) return;
  return safe(new Promise((res, rej) => {
    const tr = db.transaction('photos', 'readwrite');
    const s = tr.objectStore('photos');
    const g = s.get(id);
    g.onsuccess = () => { if (g.result) { g.result.t = t; s.put(g.result); } };
    tr.oncomplete = () => res();
    tr.onerror = () => rej(tr.error);
  }));
}
