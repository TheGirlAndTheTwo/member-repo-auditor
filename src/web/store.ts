import type { Row } from '../shared/schema';

// Draft persistence in IndexedDB. The PAT is never passed here.
const DB = 'repo-auditor';
const STORE = 'kv';
const KEY = 'workspace';

function open(): Promise<IDBDatabase> {
  return new Promise((res, rej) => {
    const rq = indexedDB.open(DB, 1);
    rq.onupgradeneeded = () => rq.result.createObjectStore(STORE);
    rq.onsuccess = () => res(rq.result);
    rq.onerror = () => rej(rq.error);
  });
}

async function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await open();
  return new Promise((res, rej) => {
    const rq = fn(db.transaction(STORE, mode).objectStore(STORE));
    rq.onsuccess = () => res(rq.result);
    rq.onerror = () => rej(rq.error);
  });
}

export const saveDraft = (rows: Row[]) => tx('readwrite', (s) => s.put(rows, KEY)).then(() => undefined);
export const loadDraft = () => tx<Row[] | undefined>('readonly', (s) => s.get(KEY));
export const clearDraft = () => tx('readwrite', (s) => s.delete(KEY)).then(() => undefined);
