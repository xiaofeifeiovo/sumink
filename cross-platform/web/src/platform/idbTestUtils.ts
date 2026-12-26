/**
 * An in-memory `indexedDB` for tests (Vitest runs in Node): the stores of the `sumink` database, as
 * far as the app uses them. Writing in a read-only transaction throws, as in a browser.
 */
import { vi } from 'vitest';
import { DOCUMENTS_STORE, PDF_RENDERS_STORE, REFERENCES_STORE } from './idb';

type StoreName = typeof DOCUMENTS_STORE | typeof REFERENCES_STORE | typeof PDF_RENDERS_STORE;

/** Stubs the global `indexedDB`. Call `close()` afterwards: the app keeps its connection. */
export function stubIndexedDb(initial: Partial<Record<StoreName, Record<string, unknown>>> = {}) {
  const records = Object.fromEntries(
    [DOCUMENTS_STORE, REFERENCES_STORE, PDF_RENDERS_STORE].map((name) => [name, new Map<string, unknown>(Object.entries(initial[name as StoreName] ?? {}))]),
  ) as Record<StoreName, Map<string, unknown>>;
  /** Stores that were opened for writing. */
  const written = new Set<string>();

  const transaction = (name: StoreName, mode: 'readonly' | 'readwrite' = 'readonly') => {
    if (mode === 'readwrite') written.add(name);
    const map = records[name];
    const tx = { error: null, oncomplete: null as (() => void) | null };
    let open = 0;
    const settle = () => {
      if (open === 0) tx.oncomplete?.();
    };
    const request = <T>(work: () => T) => {
      const req = { result: undefined as T | undefined, error: null, onsuccess: null as (() => void) | null };
      open += 1;
      setTimeout(() => {
        req.result = work();
        req.onsuccess?.();
        // As in a browser: requests made in reaction to this one still belong to the transaction.
        setTimeout(() => {
          open -= 1;
          settle();
        }, 0);
      }, 0);
      return req;
    };
    const write = <T>(work: () => T) => {
      if (mode !== 'readwrite') throw new DOMException(`${name} was opened read-only`, 'ReadOnlyError');
      return request(work);
    };
    const keys = () => [...map.keys()].sort();
    return Object.assign(tx, {
      objectStore: () => ({
        get: (key: string) => request(() => structuredClone(map.get(key))),
        getAll: () => request(() => keys().map((key) => structuredClone(map.get(key)))),
        getAllKeys: () => request(keys),
        count: () => request(() => map.size),
        put: (value: unknown, key: string) => write(() => void map.set(key, structuredClone(value))),
        delete: (key: string) => write(() => void map.delete(key)),
        clear: () => write(() => map.clear()),
      }),
    });
  };
  const db = { transaction, onclose: null as (() => void) | null, onversionchange: null, onabort: null, close: () => undefined };
  vi.stubGlobal('indexedDB', {
    open: () => {
      const req = { result: db, onsuccess: null as (() => void) | null };
      setTimeout(() => req.onsuccess?.(), 0);
      return req;
    },
  });
  return { records, written, close: () => db.onclose?.() };
}
