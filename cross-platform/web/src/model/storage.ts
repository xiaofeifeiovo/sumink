import { DOCUMENTS_STORE, openSuminkDb } from '../platform/idb';

/**
 * IndexedDB autosave: the current board is kept as `.sumink` JSON (the same bytes a file save
 * writes, `autoCheck` included), so a refresh or a crashed tab restores it exactly.
 */
export interface StoredDocument {
  /** `.sumink` JSON. */
  json: string;
  /** Display name (file name without extension, or the untitled title). */
  name: string;
  updatedAt: number;
  /** Changes not yet written to a file (keeps the "edited" dot across reloads). */
  fileDirty?: boolean;
  /** Desktop: the `.sumink` file's path, so 保存 after a relaunch rewrites the same file. */
  path?: string;
}

const STORE = DOCUMENTS_STORE;
const CURRENT_KEY = 'current';

export interface DocumentStorage {
  load(): Promise<StoredDocument | null>;
  save(doc: StoredDocument): Promise<void>;
  clear(): Promise<void>;
}

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

class IndexedDbStorage implements DocumentStorage {
  /** The shared `sumink` database (`platform/idb.ts` owns the version and every store). */
  private open(): Promise<IDBDatabase> {
    return openSuminkDb();
  }

  async load(): Promise<StoredDocument | null> {
    const db = await this.open();
    const value = await request(db.transaction(STORE, 'readonly').objectStore(STORE).get(CURRENT_KEY));
    if (!value || typeof value !== 'object' || typeof (value as StoredDocument).json !== 'string') return null;
    return value as StoredDocument;
  }

  async save(doc: StoredDocument): Promise<void> {
    const db = await this.open();
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put(doc, CURRENT_KEY);
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  }

  async clear(): Promise<void> {
    const db = await this.open();
    await request(db.transaction(STORE, 'readwrite').objectStore(STORE).delete(CURRENT_KEY));
  }
}

/** In-memory storage (tests, or browsers with IndexedDB disabled). */
export class MemoryStorage implements DocumentStorage {
  doc: StoredDocument | null = null;
  async load() {
    return this.doc;
  }
  async save(doc: StoredDocument) {
    this.doc = doc;
  }
  async clear() {
    this.doc = null;
  }
}

export function createDocumentStorage(): DocumentStorage {
  try {
    if (typeof indexedDB !== 'undefined') return new IndexedDbStorage();
  } catch {
    // Some privacy modes throw on access.
  }
  return new MemoryStorage();
}
