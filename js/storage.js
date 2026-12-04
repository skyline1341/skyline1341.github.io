// IndexedDB: сохранение выбранных игроком треков (аудио-блоб + уже построенный
// чарт) и лучших рекордов. localStorage не подходит: не хранит бинарники и
// ограничен ~5 МБ. В приватном режиме Safari IndexedDB может быть недоступен —
// все вызовы обёрнуты в try/catch у вызывающего кода, ошибки не критичны.

const DB_NAME = 'piano-star';
const DB_VERSION = 2; // v2: records хранят лучший результат ПО КАЖДОЙ сложности

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  const p = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (ev) => {
      const db = req.result;
      // tracks: { id, name, type, lastModified, blob, onsets, addedAt }
      if (!db.objectStoreNames.contains('tracks')) {
        db.createObjectStore('tracks', { keyPath: 'id' });
      }
      // records: { id, diffs: { '0'..'3': { grade, score, date }, '?': старый } }
      if (!db.objectStoreNames.contains('records')) {
        db.createObjectStore('records', { keyPath: 'id' });
      }
      // миграция v1 → v2: единый «лучший на трек» без сложности переезжает
      // в колонку «?» (сложность старого заезда не записывалась)
      if (ev.oldVersion >= 1 && ev.oldVersion < 2) {
        const store = ev.target.transaction.objectStore('records');
        const cur = store.openCursor();
        cur.onsuccess = (e) => {
          const c = e.target.result;
          if (!c) return;
          const r = c.value;
          if (!r.diffs) {
            c.update({ id: r.id, diffs: { '?': { grade: r.grade, score: r.score, date: r.date } } });
          }
          c.continue();
        };
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('IndexedDB заблокирован'));
  });
  dbPromise = p;
  // транзиентный отказ (blocked и т.п.) не должен навсегда выключать хранилище
  p.catch(() => { if (dbPromise === p) dbPromise = null; });
  return p;
}

// одна транзакция по одному хранилищу; резолл — результатом запроса
function withStore(store, mode, fn) {
  return openDb().then((db) => new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const req = fn(t.objectStore(store));
    t.oncomplete = () => resolve(req ? req.result : undefined);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  }));
}

// id трека: для загруженного файла — имя+размер+mtime (совпадает с cacheKey
// sessionStorage, чтобы чарт из IDB прогревал кэш без повторного анализа);
// для готового трека из media/ — стабильный префикс media:
export function fileId(file) {
  return `${file.name}|${file.size}|${file.lastModified}`;
}
export function mediaId(mediaFile) {
  return `media:${mediaFile}`;
}

export function saveTrack(track) {
  return withStore('tracks', 'readwrite', (s) => s.put(track));
}
export function getTracks() {
  return withStore('tracks', 'readonly', (s) => s.getAll());
}
export function deleteTrack(id) {
  return withStore('tracks', 'readwrite', (s) => s.delete(id));
}

export function getRecords() {
  return withStore('records', 'readonly', (s) => s.getAll());
}

// лучший результат ПО СВОЕЙ СЛОЖНОСТИ diffId (0..3); get+put в одной
// readwrite-транзакции — иначе параллельные записи одного id потеряют рекорд
export function saveRecord(id, diffId, rec) {
  return openDb().then((db) => new Promise((resolve, reject) => {
    const t = db.transaction('records', 'readwrite');
    const store = t.objectStore('records');
    let final = null;
    const getReq = store.get(id);
    getReq.onsuccess = () => {
      const old = getReq.result;
      const diffs = { ...(old && old.diffs ? old.diffs : {}) };
      const key = String(diffId);
      const prev = diffs[key];
      if (!prev || rec.score > prev.score) diffs[key] = rec;
      final = { id, diffs };
      store.put(final);
    };
    t.oncomplete = () => resolve(final);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  }));
}
