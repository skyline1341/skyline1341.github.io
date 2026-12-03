// IndexedDB: сохранение выбранных игроком треков (аудио-блоб + уже построенный
// чарт) и лучших рекордов. localStorage не подходит: не хранит бинарники и
// ограничен ~5 МБ. В приватном режиме Safari IndexedDB может быть недоступен —
// все вызовы обёрнуты в try/catch у вызывающего кода, ошибки не критичны.

const DB_NAME = 'piano-star';
const DB_VERSION = 1;

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      // tracks: { id, name, type, lastModified, blob, onsets, addedAt }
      if (!db.objectStoreNames.contains('tracks')) {
        db.createObjectStore('tracks', { keyPath: 'id' });
      }
      // records: { id, grade, score, date } — лучший результат на трек
      if (!db.objectStoreNames.contains('records')) {
        db.createObjectStore('records', { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('IndexedDB заблокирован'));
  });
  return dbPromise;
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

// оставляем только лучший результат по очкам; возвращает итоговую запись
export function saveRecord(id, rec) {
  return withStore('records', 'readonly', (s) => s.get(id)).then((old) => {
    if (old && old.score >= rec.score) return old;
    const next = { ...rec, id };
    return withStore('records', 'readwrite', (s) => s.put(next)).then(() => next);
  });
}
