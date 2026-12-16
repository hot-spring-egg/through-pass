// IndexedDB を簡単に使うための小さな関数（データはこの端末の中だけに置く）

export type StoreDef = { name: string; keyPath?: string; indexes?: string[] };

export function openDb(name: string, version: number, stores: StoreDef[]): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name, version);
    req.onupgradeneeded = () => {
      for (const s of stores) {
        if (req.result.objectStoreNames.contains(s.name)) continue;
        const os = req.result.createObjectStore(s.name, s.keyPath ? { keyPath: s.keyPath } : undefined);
        for (const i of s.indexes ?? []) os.createIndex(i, i);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export function request<T>(db: IDBDatabase, store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = db.transaction(store, mode);
    const r = fn(t.objectStore(store));
    t.oncomplete = () => resolve(r.result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

export function putMany(db: IDBDatabase, store: string, values: unknown[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, "readwrite");
    const s = t.objectStore(store);
    for (const v of values) s.put(v);
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error);
  });
}

export function deleteWhere(db: IDBDatabase, store: string, index: string, value: IDBValidKey): Promise<void> {
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, "readwrite");
    const req = t.objectStore(store).index(index).openCursor(IDBKeyRange.only(value));
    req.onsuccess = () => {
      const c = req.result;
      if (c) {
        c.delete();
        c.continue();
      }
    };
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error);
  });
}
