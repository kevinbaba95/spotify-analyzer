// Tiny IndexedDB key/value store so imported data survives page reloads.
// Everything stays in this browser; nothing is uploaded anywhere.

const DB_NAME = 'listening-history';
const STORE = 'kv';

function open() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx(mode, fn) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const store = t.objectStore(STORE);
    const req = fn(store);
    t.oncomplete = () => { db.close(); resolve(req?.result); };
    t.onerror = () => { db.close(); reject(t.error); };
    t.onabort = () => { db.close(); reject(t.error); };
  });
}

export const dbGet = key => tx('readonly', s => s.get(key)).catch(() => undefined);
export const dbSet = (key, value) => tx('readwrite', s => s.put(value, key));
export const dbClear = () => tx('readwrite', s => s.clear());
