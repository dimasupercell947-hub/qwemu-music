const DB_NAME = 'qwemu-music-library';
const DB_VERSION = 1;
const STORE = 'tracks';

function requestValue(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Ошибка чтения локальной медиатеки.'));
  });
}

function transactionDone(transaction) {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error || new Error('Операция с локальной медиатекой отменена.'));
    transaction.onerror = () => reject(transaction.error || new Error('Ошибка операции с локальной медиатекой.'));
  });
}

function normalize(record) {
  if (!record || typeof record.id !== 'string' || !record.id || !(record.blob instanceof Blob) || record.blob.size <= 0) return null;
  const name = typeof record.name === 'string' ? record.name.slice(0, 255) : 'audio-file';
  return {
    id: record.id, name,
    title: typeof record.title === 'string' && record.title.trim() ? record.title.slice(0, 180) : name.replace(/\\.[^.]+$/, ''),
    artist: typeof record.artist === 'string' ? record.artist.slice(0, 160) : 'Неизвестный исполнитель',
    album: typeof record.album === 'string' ? record.album.slice(0, 160) : 'Локальный файл',
    file: record.blob, size: Number(record.size) > 0 ? Number(record.size) : record.blob.size,
    lastModified: Number(record.lastModified) || 0, duration: Number(record.duration) > 0 ? Number(record.duration) : 0,
    addedAt: Number(record.addedAt) || 0
  };
}

function serialize(track) {
  if (!track || typeof track.id !== 'string' || !track.id || !(track.file instanceof Blob) || track.file.size <= 0) {
    throw new TypeError('Для сохранения нужен действительный локальный аудиофайл.');
  }
  return {
    id: track.id, name: String(track.name || 'audio-file').slice(0, 255),
    title: String(track.title || track.name || 'Без названия').slice(0, 180),
    artist: String(track.artist || 'Неизвестный исполнитель').slice(0, 160),
    album: String(track.album || 'Локальный файл').slice(0, 160),
    blob: track.file, size: Number(track.size) > 0 ? Number(track.size) : track.file.size,
    lastModified: Number(track.lastModified) || 0, duration: Number(track.duration) || 0, addedAt: Number(track.addedAt) || Date.now()
  };
}

export class LocalLibraryAdapter {
  constructor({ indexedDBImpl = globalThis.indexedDB, storageEstimate = globalThis.navigator?.storage } = {}) {
    this.indexedDB = indexedDBImpl;
    this.storageEstimate = storageEstimate;
    this.databasePromise = null;
  }

  open() {
    if (!this.indexedDB) return Promise.reject(new Error('IndexedDB недоступен в этом браузере или приватном режиме.'));
    if (this.databasePromise) return this.databasePromise;
    this.databasePromise = new Promise((resolve, reject) => {
      let settled = false;
      const rejectOnce = error => { if (settled) return; settled = true; reject(error); };
      const request = this.indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const database = request.result;
        if (!database.objectStoreNames.contains(STORE)) {
          const store = database.createObjectStore(STORE, { keyPath: 'id' });
          store.createIndex('addedAt', 'addedAt', { unique: false });
        }
      };
      request.onsuccess = () => {
        const database = request.result;
        if (settled) { database.close(); return; }
        settled = true;
        database.onversionchange = () => { database.close(); this.databasePromise = null; };
        resolve(database);
      };
      request.onerror = () => rejectOnce(request.error || new Error('Не удалось открыть локальную медиатеку.'));
      request.onblocked = () => rejectOnce(new Error('База занята другой вкладкой QWEMU. Закрой её и повтори.'));
    }).catch(error => { this.databasePromise = null; throw error; });
    return this.databasePromise;
  }

  async list() {
    const database = await this.open();
    const transaction = database.transaction(STORE, 'readonly');
    const done = transactionDone(transaction);
    const rows = await requestValue(transaction.objectStore(STORE).getAll());
    await done;
    return rows.map(normalize).filter(Boolean).sort((a, b) => a.addedAt - b.addedAt);
  }

  async putMany(tracks) {
    if (!Array.isArray(tracks) || tracks.length === 0) return;
    const records = tracks.map(serialize);
    const bytes = records.reduce((sum, item) => sum + item.blob.size, 0);
    if (this.storageEstimate && typeof this.storageEstimate.estimate === 'function') {
      try {
        const estimate = await this.storageEstimate.estimate();
        if (Number.isFinite(estimate.quota) && estimate.quota > 0 && (Number(estimate.usage) || 0) + bytes > estimate.quota * 0.95) {
          throw new Error('Недостаточно места в хранилище браузера. Освободи место и повтори импорт.');
        }
      } catch (error) {
        if (error instanceof Error && error.message.startsWith('Недостаточно места')) throw error;
      }
    }
    const database = await this.open();
    const transaction = database.transaction(STORE, 'readwrite');
    const done = transactionDone(transaction);
    for (const record of records) transaction.objectStore(STORE).put(record);
    await done;
  }

  async remove(id) {
    if (typeof id !== 'string' || !id) return;
    const database = await this.open();
    const transaction = database.transaction(STORE, 'readwrite');
    const done = transactionDone(transaction);
    transaction.objectStore(STORE).delete(id);
    await done;
  }

  async close() {
    if (!this.databasePromise) return;
    const database = await this.databasePromise.catch(() => null);
    database?.close();
    this.databasePromise = null;
  }
}
