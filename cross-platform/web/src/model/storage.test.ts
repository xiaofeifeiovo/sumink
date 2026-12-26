import { describe, expect, it } from 'vitest';
import {
  DRAFT_SLOT_SESSION_KEY,
  IndexedDbStorage,
  LEGACY_DRAFT_KEY,
  MAX_CLEAN_DRAFTS,
  draftLockName,
  type LockManagerLike,
  type StoredDocument,
} from './storage';

/** The `documents` object store shared by every tab, as far as `IndexedDbStorage` uses IndexedDB. */
function fakeDatabase(initial: Record<string, unknown> = {}) {
  const records = new Map<string, unknown>(Object.entries(initial));
  const request = <T>(work: () => T) => {
    const req = { result: undefined as T | undefined, error: null, onsuccess: null as (() => void) | null, onerror: null };
    queueMicrotask(() => {
      req.result = work();
      req.onsuccess?.();
    });
    return req;
  };
  const sorted = () => [...records.keys()].sort();
  const db = {
    transaction: () => {
      const tx = {
        error: null,
        oncomplete: null as (() => void) | null,
        objectStore: () => ({
          get: (key: string) => request(() => structuredClone(records.get(key))),
          getAll: () => request(() => sorted().map((k) => structuredClone(records.get(k)))),
          getAllKeys: () => request(sorted),
          put: (value: unknown, key: string) => request(() => void records.set(key, structuredClone(value))),
          delete: (key: string) => request(() => void records.delete(key)),
        }),
      };
      setTimeout(() => tx.oncomplete?.(), 0);
      return tx;
    },
  };
  return { records, openDb: async () => db as unknown as IDBDatabase };
}

/** `navigator.locks` of one browser: exclusive locks, held until the callback settles or the tab closes. */
function fakeLocks() {
  const held = new Map<string, () => void>();
  const waiting: Array<{ name: string; grant: () => void }> = [];
  const release = (name: string) => {
    held.delete(name);
    const next = waiting.findIndex((w) => w.name === name);
    if (next >= 0) waiting.splice(next, 1)[0].grant();
  };
  /** The lock manager as one tab sees it; `close()` releases what the tab holds. */
  const tab = () => {
    const own = new Set<string>();
    const locks: LockManagerLike = {
      request: (name, options, callback) =>
        new Promise((resolve, reject) => {
          const grant = () => {
            held.set(name, () => release(name));
            own.add(name);
            Promise.resolve(callback({ name })).then((value) => {
              own.delete(name);
              release(name);
              resolve(value);
            }, reject);
          };
          if (!held.has(name)) return grant();
          if (options.ifAvailable) return void Promise.resolve(callback(null)).then(resolve, reject);
          const entry = { name, grant };
          waiting.push(entry);
          options.signal?.addEventListener('abort', () => {
            const i = waiting.indexOf(entry);
            if (i < 0) return;
            waiting.splice(i, 1);
            reject(new DOMException('aborted', 'AbortError'));
          });
        }),
      query: async () => ({ held: [...held.keys(), 'another app'].map((name) => ({ name })), pending: waiting.map(({ name }) => ({ name })) }),
    };
    const close = () => {
      for (const name of [...own]) release(name);
      own.clear();
    };
    return { locks, close };
  };
  return { held, tab };
}

function fakeSession(initial: Record<string, string> = {}) {
  const map = new Map(Object.entries(initial));
  return { map, getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v) };
}

const doc = (json: string, updatedAt: number, extra: Partial<StoredDocument> = {}): StoredDocument => ({ json, name: json, updatedAt, ...extra });

/** One browser with a shared database; `tab()` opens a page in it. */
function browser(initial: Record<string, unknown> = {}, options: { locks?: boolean } = {}) {
  const database = fakeDatabase(initial);
  const lockManager = fakeLocks();
  let ids = 0;
  const tab = (session = fakeSession()) => {
    const { locks, close } = lockManager.tab();
    const storage = new IndexedDbStorage({
      openDb: database.openDb,
      session,
      locks: options.locks === false ? null : locks,
      newSlotId: () => `id${(ids += 1)}`,
      reloadLockWait: 30,
    });
    return { storage, session, close };
  };
  return { records: database.records, held: lockManager.held, tab };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

describe('IndexedDbStorage: whether other tabs are open', () => {
  it('sees them come and go', async () => {
    const b = browser({ 'draft:old': doc('closed long ago', 1) });
    const one = b.tab();
    expect(await one.storage.otherTabs()).toBe('none');
    const two = b.tab();
    await two.storage.load();
    expect(await one.storage.otherTabs()).toBe('open');
    expect(await two.storage.otherTabs()).toBe('open');
    two.close();
    expect(await one.storage.otherTabs()).toBe('none');
  });

  it('a duplicate that still waits for this tab’s draft counts', async () => {
    const b = browser();
    const one = b.tab();
    await one.storage.load();
    const copy = b.tab(fakeSession(Object.fromEntries(one.session.map)));
    const loading = copy.storage.load();
    await settle();
    expect(b.held.size).toBe(1);
    expect(await one.storage.otherTabs()).toBe('open');
    await loading;
    expect(await one.storage.otherTabs()).toBe('open');
  });

  it('says so when it can’t tell', async () => {
    expect(await browser({}, { locks: false }).tab().storage.otherTabs()).toBe('unknown');
    const locks: LockManagerLike = { request: async (_name, _options, callback) => callback({}) };
    const storage = (query?: LockManagerLike['query']) => new IndexedDbStorage({ openDb: fakeDatabase().openDb, session: null, locks: { ...locks, query } });
    expect(await storage().otherTabs()).toBe('unknown');
    expect(await storage(() => Promise.reject(new Error('denied'))).otherTabs()).toBe('unknown');
    // Not even this tab's own lock is listed.
    expect(await storage(async () => ({ held: [], pending: [] })).otherTabs()).toBe('unknown');
  });
});

describe('IndexedDbStorage: a draft slot per tab', () => {
  it('two tabs never see or overwrite each other’s draft', async () => {
    const b = browser();
    const one = b.tab();
    const two = b.tab();
    expect(await one.storage.load()).toBeNull();
    expect(await two.storage.load()).toBeNull();
    await one.storage.save(doc('A', 1));
    await two.storage.save(doc('B', 2));
    expect(await one.storage.load()).toMatchObject({ json: 'A' });
    expect(await two.storage.load()).toMatchObject({ json: 'B' });
    expect(await one.storage.slot()).toBe('draft:id1');
    expect(await two.storage.slot()).toBe('draft:id2');
    await one.storage.clear();
    expect(await two.storage.load()).toMatchObject({ json: 'B' });
  });

  it('a reload finds its own draft again, not the most recent one', async () => {
    const b = browser();
    const one = b.tab();
    const two = b.tab();
    await one.storage.save(doc('A', 1));
    await two.storage.save(doc('B', 2));
    one.close();
    const reloaded = b.tab(one.session);
    expect(await reloaded.storage.load()).toMatchObject({ json: 'A' });
  });

  it('a reload overlapping with the page it replaces waits for the slot', async () => {
    const b = browser();
    const one = b.tab();
    await one.storage.save(doc('A', 1));
    const reloaded = b.tab(one.session);
    const loading = reloaded.storage.load();
    setTimeout(() => one.close(), 10);
    expect(await loading).toMatchObject({ json: 'A' });
    expect(await reloaded.storage.slot()).toBe('draft:id1');
  });

  it('a duplicated tab (copied sessionStorage) gets a slot of its own', async () => {
    const b = browser();
    const one = b.tab();
    await one.storage.save(doc('A', 1));
    const copy = b.tab(fakeSession(Object.fromEntries(one.session.map)));
    expect(await copy.storage.load()).toBeNull();
    await copy.storage.save(doc('B', 2));
    expect(copy.session.getItem(DRAFT_SLOT_SESSION_KEY)).toBe('draft:id2');
    expect(await one.storage.load()).toMatchObject({ json: 'A' });
  });

  it('a new page takes over the latest draft nobody has open', async () => {
    const b = browser({ 'draft:x': doc('old', 1), 'draft:y': doc('newer', 5), 'draft:z': doc('open', 9) });
    const owner = b.tab(fakeSession({ [DRAFT_SLOT_SESSION_KEY]: 'draft:z' }));
    expect(await owner.storage.load()).toMatchObject({ json: 'open' });
    const next = b.tab();
    expect(await next.storage.load()).toMatchObject({ json: 'newer' });
    expect(next.session.getItem(DRAFT_SLOT_SESSION_KEY)).toBe('draft:y');
  });

  it('keeps the single draft of earlier versions, for one tab only', async () => {
    const b = browser({ [LEGACY_DRAFT_KEY]: doc('legacy', 1, { fileDirty: true }) });
    const one = b.tab();
    const two = b.tab();
    expect(await one.storage.load()).toMatchObject({ json: 'legacy', fileDirty: true });
    expect(await two.storage.load()).toBeNull();
    await one.storage.save(doc('edited', 2, { fileDirty: true }));
    await two.storage.save(doc('other', 3));
    one.close();
    expect(await b.tab(one.session).storage.load()).toMatchObject({ json: 'edited' });
    expect(b.records.size).toBe(2);
  });

  it('forgets the oldest clean drafts of closed tabs, never unsaved ones or open ones', async () => {
    const initial: Record<string, StoredDocument> = { 'draft:dirty': doc('unsaved', 1, { fileDirty: true }) };
    for (let i = 0; i < MAX_CLEAN_DRAFTS + 3; i++) initial[`draft:c${i}`] = doc(`c${i}`, 10 + i);
    const b = browser(initial);
    const open = b.tab(fakeSession({ [DRAFT_SLOT_SESSION_KEY]: 'draft:c0' }));
    await open.storage.load();
    await b.tab().storage.load(); // claims the newest (c7) and tidies up
    await settle();
    await settle();
    // c6…c2 are the five kept, c1 goes; c0 is the oldest but still open.
    expect([...b.records.keys()].sort()).toEqual(['draft:c0', 'draft:c2', 'draft:c3', 'draft:c4', 'draft:c5', 'draft:c6', 'draft:c7', 'draft:dirty']);
  });

  it('ignores damaged records and a slot whose draft is gone', async () => {
    const b = browser({ 'draft:bad': { nope: true }, 'draft:ok': doc('ok', 1) });
    expect(await b.tab().storage.load()).toMatchObject({ json: 'ok' });
    expect(await b.tab(fakeSession({ [DRAFT_SLOT_SESSION_KEY]: 'draft:gone' })).storage.load()).toBeNull();
  });

  it('without Web Locks a new page restores the latest draft, as before', async () => {
    const b = browser({ [LEGACY_DRAFT_KEY]: doc('legacy', 1) }, { locks: false });
    const one = b.tab();
    expect(await one.storage.load()).toMatchObject({ json: 'legacy' });
    await one.storage.save(doc('edited', 2));
    expect(await b.tab().storage.load()).toMatchObject({ json: 'edited' });
    expect(b.records.size).toBe(1);
  });

  it('a lock manager that refuses to work (opaque origin) is treated as missing', async () => {
    const database = fakeDatabase({ [LEGACY_DRAFT_KEY]: doc('legacy', 1) });
    const storage = new IndexedDbStorage({
      openDb: database.openDb,
      session: null,
      locks: { request: () => Promise.reject(new DOMException('denied', 'SecurityError')) },
    });
    expect(await storage.load()).toMatchObject({ json: 'legacy' });
    await storage.save(doc('edited', 2));
    expect(database.records.get(LEGACY_DRAFT_KEY)).toMatchObject({ json: 'edited' });
  });

  it('a database that fails to open is tried again next time', async () => {
    const database = fakeDatabase({ [LEGACY_DRAFT_KEY]: doc('legacy', 1) });
    let fail = true;
    const storage = new IndexedDbStorage({
      openDb: () => (fail ? Promise.reject(new Error('IndexedDB blocked')) : database.openDb()),
      session: null,
      locks: fakeLocks().tab().locks,
    });
    await expect(storage.load()).rejects.toThrow('IndexedDB blocked');
    fail = false;
    expect(await storage.load()).toMatchObject({ json: 'legacy' });
  });

  it('names its locks after the slot', async () => {
    const b = browser();
    const one = b.tab();
    const slot = await one.storage.slot();
    expect([...b.held.keys()]).toEqual([draftLockName(slot)]);
    one.close();
    expect(b.held.size).toBe(0);
  });
});
