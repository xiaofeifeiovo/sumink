/**
 * The app's single IndexedDB database `sumink`. Every object store is created here so all modules
 * open the same version (opening an older version than the one on disk fails with `VersionError`).
 *
 * v1: `documents` (autosave, `model/storage.ts`).
 * v2: `references` (browser copies of imported reference files, keyed by SHA-256).
 * v3: `pdfRenders` (rendered reference PDF page PNGs for AI evidence, index `storedAt` for pruning).
 */
export const SUMINK_DB_NAME = 'sumink';
export const SUMINK_DB_VERSION = 3;
export const DOCUMENTS_STORE = 'documents';
export const REFERENCES_STORE = 'references';
export const PDF_RENDERS_STORE = 'pdfRenders';

let shared: Promise<IDBDatabase> | null = null;

/** Opens (and upgrades) `sumink`; one connection per page, re-opened after a failure or `versionchange`. */
export function openSuminkDb(factory: IDBFactory = indexedDB): Promise<IDBDatabase> {
  if (shared && factory === indexedDB) return shared;
  const opening = new Promise<IDBDatabase>((resolve, reject) => {
    const req = factory.open(SUMINK_DB_NAME, SUMINK_DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(DOCUMENTS_STORE)) db.createObjectStore(DOCUMENTS_STORE);
      if (!db.objectStoreNames.contains(REFERENCES_STORE)) db.createObjectStore(REFERENCES_STORE);
      if (!db.objectStoreNames.contains(PDF_RENDERS_STORE)) db.createObjectStore(PDF_RENDERS_STORE).createIndex('storedAt', 'storedAt');
    };
    req.onsuccess = () => {
      const db = req.result;
      const forget = () => {
        if (shared === opening) shared = null;
      };
      // Another tab upgrading: close so it is not blocked; the next call re-opens.
      db.onversionchange = () => {
        db.close();
        forget();
      };
      // Closed by the browser (storage cleared, its database process gone): re-open next time.
      db.onclose = forget;
      // Aborted transactions bubble up here too; those leave the connection usable.
      db.onabort = (event) => {
        if (event.target === db) forget();
      };
      resolve(db);
    };
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('IndexedDB blocked'));
  });
  if (factory === indexedDB) {
    shared = opening;
    opening.catch(() => {
      if (shared === opening) shared = null;
    });
  }
  return opening;
}

export function idbRequest<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export function idbTransactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}
