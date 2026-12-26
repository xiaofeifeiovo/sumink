/**
 * What 设置 → 存储与数据 shows of this device's storage, and the clean-up of reference copies.
 *
 * Browsers and mobile apps keep a copy of every attached reference file (`referenceCache.ts`), and
 * nothing else ever deletes one. A copy goes only when neither the open board nor any draft names it.
 * Drafts are read here, never written or deleted: one may hold the only copy of someone's work.
 */
import type { OtherTabs } from '../model/storage';
import { DOCUMENTS_STORE, idbRequest, openSuminkDb } from './idb';
import type { ReferenceByteCache } from './referenceCache';

// MARK: - Overview

type BrowserStorage = Partial<Pick<StorageManager, 'estimate' | 'persist' | 'persisted'>>;

/** `navigator.storage`; null where the browser has none (or hides it on insecure pages). */
export function browserStorageManager(): BrowserStorage | null {
  return (typeof navigator !== 'undefined' && navigator.storage) || null;
}

/** Bytes this site or app occupies, everything included; null when the browser doesn't tell. */
export async function storageUsage(manager = browserStorageManager()): Promise<{ used: number; quota: number | null } | null> {
  const estimate = await manager?.estimate?.().catch(() => null);
  return typeof estimate?.usage === 'number' ? { used: estimate.usage, quota: estimate.quota || null } : null;
}

/** Whether the browser promised not to evict this site's data; null when it can't be asked for that. */
export async function storagePersisted(manager = browserStorageManager()): Promise<boolean | null> {
  if (!manager?.persist || !manager.persisted) return null;
  return manager.persisted().catch(() => null);
}

export async function requestPersistentStorage(manager = browserStorageManager()): Promise<boolean> {
  return (await manager?.persist?.().catch(() => false)) ?? false;
}

/** Everything in the `documents` store, whatever it is. */
export async function readDrafts(): Promise<unknown[]> {
  const db = await openSuminkDb();
  return idbRequest<unknown[]>(db.transaction(DOCUMENTS_STORE, 'readonly').objectStore(DOCUMENTS_STORE).getAll());
}

/** Drafts on this device, and those with changes that reached no file. */
export function countDrafts(drafts: readonly unknown[]): { total: number; unsaved: number } {
  return { total: drafts.length, unsaved: drafts.filter((draft) => (draft as { fileDirty?: unknown } | null)?.fileDirty === true).length };
}

/** `1.5 MB`: three digits at most, in units of 1024. */
export function formatBytes(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = Math.max(0, bytes);
  let unit = 0;
  // 1023.6 would round to 1024.
  while (Math.round(value) >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${unit > 0 && value < 99.95 ? Number(value.toFixed(1)) : Math.round(value)} ${units[unit]}`;
}

// MARK: - Reference copies

/** A copy this new may belong to files that are still being attached. */
export const RECENT_COPY_MS = 10 * 60_000;

export interface CopyCleanupContext {
  cache: ReferenceByteCache;
  drafts: () => Promise<unknown[]>;
  /** SHA-256 of the references of the open board, as of now. */
  openBoard: () => Iterable<string>;
  otherTabs: () => Promise<OtherTabs>;
  now?: () => number;
}

export interface UnusedCopy {
  sha256: string;
  size: number;
  storedAt: number;
}

/** Why nothing may be deleted at the moment. */
export type CopyCleanupRefusal = 'otherTab' | 'tabsUnknown' | 'draftUnreadable';

export type CopyCleanup = { refused: CopyCleanupRefusal } | { refused: null; copies: UnusedCopy[] };

/** The copies nothing on this device refers to any more. */
export async function findUnusedCopies({ cache, drafts, openBoard, otherTabs, now = Date.now }: CopyCleanupContext): Promise<CopyCleanup> {
  // Another tab may have attached files its draft does not name yet.
  const tabs = await otherTabs();
  if (tabs !== 'none') return { refused: tabs === 'open' ? 'otherTab' : 'tabsUnknown' };
  const texts: string[] = [];
  for (const draft of await drafts()) {
    const json = (draft as { json?: unknown } | null)?.json;
    if (typeof json !== 'string') return { refused: 'draftUnreadable' };
    texts.push(json);
  }
  const copies: UnusedCopy[] = [];
  for (const sha256 of await cache.keys()) {
    // Searched as text: that also covers a draft only a newer version understands.
    if (texts.some((json) => json.includes(sha256)) || new Set(openBoard()).has(sha256)) continue;
    const copy = await cache.get(sha256);
    if (copy && now() - copy.storedAt > RECENT_COPY_MS) copies.push({ sha256, size: copy.size, storedAt: copy.storedAt });
  }
  return { refused: null, copies };
}

/**
 * 「清理未使用的参考资料副本」: deletes the unused copies once `confirm` agreed to them, and returns the
 * deleted ones. Null when the user kept them. Nothing is deleted while the question is open.
 */
export async function cleanReferenceCopies(
  context: CopyCleanupContext,
  confirm: (copies: readonly UnusedCopy[]) => boolean | Promise<boolean>,
): Promise<CopyCleanup | null> {
  const offered = await findUnusedCopies(context);
  if (offered.refused || offered.copies.length === 0) return offered;
  if (!(await confirm(offered.copies))) return null;
  // The question may have been open for a while: look again before deleting.
  const found = await findUnusedCopies(context);
  if (found.refused) return found;
  const agreed = new Set(offered.copies.map((copy) => copy.sha256));
  const deleted: UnusedCopy[] = [];
  for (const copy of found.copies) {
    // A board opened in the meantime may use it.
    if (!agreed.has(copy.sha256) || new Set(context.openBoard()).has(copy.sha256)) continue;
    if (await context.cache.delete(copy.sha256, copy.storedAt)) deleted.push(copy);
  }
  return { refused: null, copies: deleted };
}
