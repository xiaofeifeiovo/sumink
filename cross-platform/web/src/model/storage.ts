import { DOCUMENTS_STORE, idbRequest, idbTransactionDone, openSuminkDb } from '../platform/idb';
import { newId } from './ids';

/**
 * IndexedDB autosave: the current board is kept as `.sumink` JSON (the same bytes a file save
 * writes, `autoCheck` included), so a refresh or a crashed tab restores it exactly.
 *
 * Every tab has its own draft slot, so two open boards never overwrite each other's draft:
 *  - the slot key is remembered in `sessionStorage` (a reload finds its own draft again);
 *  - a Web Lock per slot, held as long as the page lives, tells which drafts belong to a live tab;
 *  - a page without a slot takes over the latest draft nobody holds (a closed tab, the previous
 *    app launch, or the single `current` slot of earlier versions), else starts an empty one.
 * Without Web Locks (insecure origins, old browsers) ownership is unknown: a new page takes the
 * latest draft, as earlier versions did.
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
  /** `textDigest` of the file at `path` when Sumink last read or wrote it (detects outside changes). */
  syncedHash?: string;
}

const STORE = DOCUMENTS_STORE;
/** The only slot earlier versions had; still a valid slot key. */
export const LEGACY_DRAFT_KEY = 'current';
export const DRAFT_SLOT_SESSION_KEY = 'sumink.draftSlotId';
const DRAFT_PREFIX = 'draft:';
/** Drafts without unsaved changes kept for closed tabs. */
export const MAX_CLEAN_DRAFTS = 5;
/** How long a reloaded page waits for its previous self to let go of the slot. */
const RELOAD_LOCK_WAIT = 1500;

const DRAFT_LOCK_PREFIX = 'sumink-draft:';
export const draftLockName = (slot: string): string => DRAFT_LOCK_PREFIX + slot;

/** Whether Sumink is open in other tabs of this browser. */
export type OtherTabs = 'none' | 'open' | 'unknown';

export interface DocumentStorage {
  /** False: kept in memory only, so drafts are gone once the page closes. */
  readonly persistent?: boolean;
  load(): Promise<StoredDocument | null>;
  save(doc: StoredDocument): Promise<void>;
  clear(): Promise<void>;
  otherTabs?(): Promise<OtherTabs>;
}

/** The part of `navigator.locks` used here. */
export interface LockManagerLike {
  request(
    name: string,
    options: { ifAvailable?: boolean; signal?: AbortSignal },
    callback: (lock: unknown) => Promise<unknown> | undefined,
  ): Promise<unknown>;
  query?(): Promise<{ held?: Array<{ name?: string }>; pending?: Array<{ name?: string }> }>;
}

export interface DraftStorageOptions {
  /** The shared `sumink` database (`platform/idb.ts` owns the version and every store). */
  openDb?: () => Promise<IDBDatabase>;
  session?: Pick<Storage, 'getItem' | 'setItem'> | null;
  locks?: LockManagerLike | null;
  newSlotId?: () => string;
  reloadLockWait?: number;
}

type LockOutcome = 'held' | 'busy' | 'unsupported';

/** Takes a lock and keeps it until the page goes away. */
function holdLock(locks: LockManagerLike, name: string, waitMs: number): Promise<LockOutcome> {
  return new Promise((resolve) => {
    const controller = waitMs > 0 ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), waitMs) : null;
    const settle = (outcome: LockOutcome) => {
      if (timer) clearTimeout(timer);
      resolve(outcome);
    };
    try {
      locks
        .request(name, controller ? { signal: controller.signal } : { ifAvailable: true }, (lock) => {
          if (!lock) {
            settle('busy');
            return undefined;
          }
          settle('held');
          return new Promise<never>(() => undefined);
        })
        .catch(() => settle(controller?.signal.aborted ? 'busy' : 'unsupported'));
    } catch {
      settle('unsupported');
    }
  });
}

function isStoredDocument(value: unknown): value is StoredDocument {
  return !!value && typeof value === 'object' && typeof (value as StoredDocument).json === 'string';
}

export class IndexedDbStorage implements DocumentStorage {
  readonly persistent = true;
  private readonly openDb: () => Promise<IDBDatabase>;
  private readonly session: Pick<Storage, 'getItem' | 'setItem'> | null;
  private locks: LockManagerLike | null;
  private readonly newSlotId: () => string;
  private readonly reloadLockWait: number;
  private slotPromise: Promise<string> | null = null;

  constructor(options: DraftStorageOptions = {}) {
    this.openDb = options.openDb ?? (() => openSuminkDb());
    this.session = options.session === undefined ? browserSession() : options.session;
    this.locks = options.locks === undefined ? browserLocks() : options.locks;
    this.newSlotId = options.newSlotId ?? newId;
    this.reloadLockWait = options.reloadLockWait ?? RELOAD_LOCK_WAIT;
  }

  /** This tab's draft key, claimed once per page. */
  slot(): Promise<string> {
    if (!this.slotPromise) {
      const claiming = this.claimSlot();
      this.slotPromise = claiming;
      claiming.catch(() => {
        if (this.slotPromise === claiming) this.slotPromise = null;
      });
    }
    return this.slotPromise;
  }

  async load(): Promise<StoredDocument | null> {
    const slot = await this.slot();
    const db = await this.openDb();
    const value = await idbRequest<unknown>(db.transaction(STORE, 'readonly').objectStore(STORE).get(slot));
    return isStoredDocument(value) ? value : null;
  }

  async save(doc: StoredDocument): Promise<void> {
    const slot = await this.slot();
    const db = await this.openDb();
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put(doc, slot);
    await idbTransactionDone(tx);
  }

  async clear(): Promise<void> {
    await this.remove(await this.slot());
    await this.pruneCleanDrafts(0);
  }

  /**
   * Every live tab holds the lock of its draft (a starting one may still wait for it). Unknown
   * without Web Locks, and when this tab's own lock isn't listed: another tab's may be missing too.
   */
  async otherTabs(): Promise<OtherTabs> {
    const own = draftLockName(await this.slot());
    const state = await this.locks?.query?.().catch(() => null);
    if (!state) return 'unknown';
    const names = (locks: Array<{ name?: string }> = []) => locks.map((lock) => lock.name ?? '').filter((name) => name.startsWith(DRAFT_LOCK_PREFIX));
    const held = names(state.held);
    if (names(state.pending).length > 0 || held.some((name) => name !== own)) return 'open';
    return held.includes(own) ? 'none' : 'unknown';
  }

  // MARK: - Slots

  private async claimSlot(): Promise<string> {
    const remembered = this.readSession();
    if (remembered && (await this.take(remembered, this.reloadLockWait))) return remembered;

    for (const { slot } of await this.drafts()) {
      if (slot !== remembered && (await this.take(slot))) {
        this.writeSession(slot);
        void this.pruneCleanDrafts(MAX_CLEAN_DRAFTS).catch(() => undefined);
        return slot;
      }
    }
    const slot = DRAFT_PREFIX + this.newSlotId();
    await this.take(slot);
    this.writeSession(slot);
    return slot;
  }

  /** False when another live tab owns the slot. */
  private async take(slot: string, waitMs = 0): Promise<boolean> {
    if (!this.locks) return true;
    let outcome = await holdLock(this.locks, draftLockName(slot), 0);
    // A reload can overlap with the page it replaces; a duplicated tab keeps being refused.
    if (outcome === 'busy' && waitMs > 0) outcome = await holdLock(this.locks, draftLockName(slot), waitMs);
    if (outcome === 'unsupported') this.locks = null;
    return outcome !== 'busy';
  }

  /** Every stored draft, the most recently updated first. */
  private async drafts(): Promise<Array<{ slot: string; doc: StoredDocument }>> {
    const db = await this.openDb();
    const store = db.transaction(STORE, 'readonly').objectStore(STORE);
    const [keys, values] = await Promise.all([idbRequest(store.getAllKeys()), idbRequest<unknown[]>(store.getAll())]);
    return keys
      .map((key, i) => ({ slot: key, doc: values[i] }))
      .filter((d): d is { slot: string; doc: StoredDocument } => typeof d.slot === 'string' && isStoredDocument(d.doc))
      .sort((a, b) => (b.doc.updatedAt || 0) - (a.doc.updatedAt || 0));
  }

  private async remove(slot: string): Promise<void> {
    const db = await this.openDb();
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).delete(slot);
    await idbTransactionDone(tx);
  }

  /**
   * Deletes the oldest drafts of closed tabs beyond `keep`. A draft with changes that never reached
   * a file is never deleted, nor anything while the owner of a slot can't be determined.
   */
  private async pruneCleanDrafts(keep: number): Promise<void> {
    const locks = this.locks;
    if (!locks) return;
    const own = await this.slot();
    const clean = (await this.drafts()).filter((d) => d.slot !== own && d.doc.fileDirty !== true);
    for (const { slot } of clean.slice(keep)) {
      await locks.request(draftLockName(slot), { ifAvailable: true }, async (lock) => {
        if (lock) await this.remove(slot);
      });
    }
  }

  private readSession(): string | null {
    try {
      return this.session?.getItem(DRAFT_SLOT_SESSION_KEY) || null;
    } catch {
      return null;
    }
  }

  private writeSession(slot: string): void {
    try {
      this.session?.setItem(DRAFT_SLOT_SESSION_KEY, slot);
    } catch {
      // Private mode: the slot lasts as long as the page.
    }
  }
}

function browserSession(): Storage | null {
  try {
    return typeof sessionStorage !== 'undefined' ? sessionStorage : null;
  } catch {
    return null;
  }
}

function browserLocks(): LockManagerLike | null {
  try {
    return typeof navigator !== 'undefined' && navigator.locks ? (navigator.locks as unknown as LockManagerLike) : null;
  } catch {
    return null;
  }
}

/** In-memory storage (tests, or browsers with IndexedDB disabled). */
export class MemoryStorage implements DocumentStorage {
  readonly persistent = false;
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
