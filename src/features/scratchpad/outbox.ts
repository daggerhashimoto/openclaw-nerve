/**
 * Notes waiting for the server, kept in IndexedDB so they survive a reload and a closed app.
 *
 * Each call opens the database and closes it again. iOS drops a connection that sat in the
 * background, and a note is written too rarely for the few milliseconds to matter.
 */
import type { OutboxNote } from './types';

const DB_NAME = 'nerve-scratchpad';
const STORE = 'outbox';

export interface Outbox {
  all: () => Promise<OutboxNote[]>;
  put: (note: OutboxNote) => Promise<void>;
  /** False if another tab has already removed it. */
  markRefused: (id: string) => Promise<boolean>;
  remove: (id: string) => Promise<void>;
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE, { keyPath: 'id' });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('Device storage is busy'));
  });
}

async function run<T>(mode: IDBTransactionMode, act: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDb();
  try {
    return await new Promise<T>((resolve, reject) => {
      const transaction = db.transaction(STORE, mode, { durability: 'strict' });
      const request = act(transaction.objectStore(STORE));
      // Resolved when the transaction is complete: only then is the note really stored.
      transaction.oncomplete = () => resolve(request.result);
      transaction.onabort = () => reject(transaction.error);
      transaction.onerror = () => reject(transaction.error);
    });
  } finally {
    db.close();
  }
}

export const deviceOutbox: Outbox = {
  all: async () => (await run<OutboxNote[]>('readonly', (store) => store.getAll())).sort((a, b) => a.createdAt - b.createdAt),
  put: async (note) => { await run('readwrite', (store) => store.put(note)); },
  markRefused: async (id) => {
    const entry = await run<OutboxNote | undefined>('readwrite', (store) => {
      const request = store.get(id);
      request.onsuccess = () => {
        if (request.result) store.put({ ...request.result, refused: true });
      };
      return request;
    });
    return entry !== undefined;
  },
  remove: async (id) => { await run('readwrite', (store) => store.delete(id)); },
};
