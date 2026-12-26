/**
 * Browser / PWA copies of imported reference files (no file paths on the web): the bytes are kept
 * in the IndexedDB `sumink` database, store `references`, keyed by SHA-256, so a reload or an
 * offline PWA can reopen the reader panel and the AI evidence without re-picking the file.
 */
import { idbRequest, idbTransactionDone, openSuminkDb, REFERENCES_STORE } from './idb';
import type { ReferenceFileKind } from './types';

export interface CachedReference {
  sha256: string;
  name: string;
  kind: ReferenceFileKind;
  size: number;
  bytes: Uint8Array;
  storedAt: number;
}

export interface ReferenceByteCache {
  put(entry: CachedReference): Promise<void>;
  get(sha256: string): Promise<CachedReference | null>;
  /** SHA-256 of every copy. */
  keys(): Promise<string[]>;
  /** Deletes the copy stored at `storedAt`; one stored again since then stays (false). */
  delete(sha256: string, storedAt: number): Promise<boolean>;
}

/** In-memory cache (tests, or browsers with IndexedDB disabled). */
export class MemoryReferenceCache implements ReferenceByteCache {
  readonly entries = new Map<string, CachedReference>();
  async put(entry: CachedReference) {
    this.entries.set(entry.sha256, { ...entry, bytes: entry.bytes.slice() });
  }
  async get(sha256: string) {
    return this.entries.get(sha256) ?? null;
  }
  async keys() {
    return [...this.entries.keys()];
  }
  async delete(sha256: string, storedAt: number) {
    return this.entries.get(sha256)?.storedAt === storedAt && this.entries.delete(sha256);
  }
}

export class IndexedDbReferenceCache implements ReferenceByteCache {
  async put(entry: CachedReference): Promise<void> {
    const db = await openSuminkDb();
    const tx = db.transaction(REFERENCES_STORE, 'readwrite');
    // Stored as an ArrayBuffer (structured clone of a view keeps its whole buffer).
    const bytes = entry.bytes.slice().buffer;
    tx.objectStore(REFERENCES_STORE).put({ ...entry, bytes }, entry.sha256);
    await idbTransactionDone(tx);
  }

  async get(sha256: string): Promise<CachedReference | null> {
    const db = await openSuminkDb();
    const value = (await idbRequest(db.transaction(REFERENCES_STORE, 'readonly').objectStore(REFERENCES_STORE).get(sha256))) as
      | (Omit<CachedReference, 'bytes'> & { bytes: ArrayBuffer | Uint8Array })
      | undefined;
    if (!value || typeof value !== 'object' || !value.bytes) return null;
    return { ...value, bytes: value.bytes instanceof Uint8Array ? value.bytes : new Uint8Array(value.bytes) };
  }

  async keys(): Promise<string[]> {
    const db = await openSuminkDb();
    const keys = await idbRequest(db.transaction(REFERENCES_STORE, 'readonly').objectStore(REFERENCES_STORE).getAllKeys());
    return keys.filter((key): key is string => typeof key === 'string');
  }

  async delete(sha256: string, storedAt: number): Promise<boolean> {
    const db = await openSuminkDb();
    const tx = db.transaction(REFERENCES_STORE, 'readwrite');
    const done = idbTransactionDone(tx);
    const store = tx.objectStore(REFERENCES_STORE);
    // Looked at and deleted in one transaction: nothing can be stored in between.
    const current = await idbRequest<Partial<CachedReference> | undefined>(store.get(sha256));
    const same = current?.storedAt === storedAt;
    if (same) store.delete(sha256);
    await done;
    return same;
  }
}

export function createReferenceCache(): ReferenceByteCache {
  try {
    if (typeof indexedDB !== 'undefined') return new IndexedDbReferenceCache();
  } catch {
    // Some privacy modes throw on access.
  }
  return new MemoryReferenceCache();
}

/** Lower-case hex SHA-256 (Web Crypto). */
export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes as BufferSource);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}
