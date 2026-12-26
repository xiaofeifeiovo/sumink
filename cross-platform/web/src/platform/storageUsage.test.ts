import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OtherTabs } from '../model/storage';
import { stubIndexedDb } from './idbTestUtils';
import { IndexedDbReferenceCache } from './referenceCache';
import {
  RECENT_COPY_MS,
  cleanReferenceCopies,
  countDrafts,
  formatBytes,
  readDrafts,
  requestPersistentStorage,
  storagePersisted,
  storageUsage,
  type CopyCleanupContext,
} from './storageUsage';

const NOW = Date.UTC(2026, 11, 25);
const OLD = NOW - 24 * 60 * 60_000;
const sha = (digit: string) => digit.repeat(64);

const copyOf = (digit: string, storedAt = OLD, size = 1000) => ({ sha256: sha(digit), name: `${digit}.pdf`, kind: 'pdf', size, bytes: new Uint8Array(4).buffer, storedAt });
const draftWith = (digits: string[], extra: object = {}) => ({
  json: JSON.stringify({ version: 2, strokes: [], context: { roots: [], items: digits.map((d, i) => ({ id: `ref_${i + 1}`, name: `${d}.pdf`, kind: 'pdf', sourceKind: 'file', sha256: sha(d) })) } }),
  name: '草稿',
  updatedAt: OLD,
  ...extra,
});

let database: ReturnType<typeof stubIndexedDb> | null = null;

/** A device with these drafts and copies, and a board that is open on it. */
function device(options: { drafts?: Record<string, unknown>; copies?: string; openBoard?: string[]; tabs?: OtherTabs } = {}) {
  const db = stubIndexedDb({
    documents: options.drafts ?? {},
    references: Object.fromEntries([...(options.copies ?? '')].map((d) => [sha(d), copyOf(d)])),
    pdfRenders: { 'v2:page': { base64: 'x' } },
  });
  database = db;
  const state = { openBoard: options.openBoard ?? [], tabs: options.tabs ?? ('none' as OtherTabs) };
  const context: CopyCleanupContext = {
    cache: new IndexedDbReferenceCache(),
    drafts: readDrafts,
    openBoard: () => state.openBoard,
    otherTabs: async () => state.tabs,
    now: () => NOW,
  };
  const before = structuredClone(db.records.documents);
  return {
    db,
    state,
    left: () => [...db.records.references.keys()].map((key) => key[0]).join(''),
    clean: async (confirm: Parameters<typeof cleanReferenceCopies>[1] = () => true) => {
      const result = await cleanReferenceCopies(context, confirm);
      // Whatever happens to the copies, drafts are never even opened for writing.
      expect(db.written.has('documents')).toBe(false);
      expect(db.records.documents).toEqual(before);
      expect(db.records.pdfRenders.size).toBe(1);
      return result;
    },
  };
}

afterEach(() => {
  database?.close();
  database = null;
  vi.unstubAllGlobals();
});

describe('cleanReferenceCopies', () => {
  it('deletes only copies neither the open board nor any draft refers to', async () => {
    const d = device({
      copies: '0123456',
      openBoard: [sha('1')],
      drafts: { 'draft:open': draftWith(['2']), 'draft:closed': draftWith(['3', '4']), current: draftWith(['5'], { fileDirty: true }) },
    });
    const asked: string[] = [];
    const result = await d.clean((copies) => (asked.push(copies.map((c) => c.sha256[0]).join('')), true));
    expect(asked).toEqual(['06']);
    expect(result).toEqual({ refused: null, copies: [expect.objectContaining({ sha256: sha('0'), size: 1000 }), expect.objectContaining({ sha256: sha('6'), size: 1000 })] });
    expect(d.left()).toBe('12345');
  });

  it('leaves everything alone when the user declines, or when there is nothing to delete', async () => {
    const d = device({ copies: '01', drafts: { a: draftWith(['0']) } });
    expect(await d.clean(() => false)).toBeNull();
    expect(await d.clean(async () => false)).toBeNull(); // the dialog of the iPad app
    expect(d.left()).toBe('01');
    d.state.openBoard = [sha('1')];
    const confirm = vi.fn(() => true);
    expect(await d.clean(confirm)).toEqual({ refused: null, copies: [] });
    expect(confirm).not.toHaveBeenCalled();
    expect(d.left()).toBe('01');
  });

  it('deletes nothing before the answer', async () => {
    const d = device({ copies: '01', drafts: { a: draftWith(['0']) } });
    let answer!: (yes: boolean) => void;
    const cleaning = d.clean(() => new Promise((resolve) => (answer = resolve)));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(d.left()).toBe('01');
    answer(true);
    expect(await cleaning).toMatchObject({ refused: null, copies: [{ sha256: sha('1') }] });
    expect(d.left()).toBe('0');
  });

  it('refuses while another tab is open, or when that can’t be told', async () => {
    for (const [tabs, refused] of [['open', 'otherTab'], ['unknown', 'tabsUnknown']] as const) {
      const d = device({ copies: '01', tabs });
      const confirm = vi.fn(() => true);
      expect(await d.clean(confirm)).toEqual({ refused });
      expect(confirm).not.toHaveBeenCalled();
      expect(d.left()).toBe('01');
      d.db.close();
    }
  });

  it('looks again after the question: a tab, a board or a new copy may have appeared', async () => {
    const tab = device({ copies: '01' });
    expect(await tab.clean(() => ((tab.state.tabs = 'open'), true))).toEqual({ refused: 'otherTab' });
    expect(tab.left()).toBe('01');
    tab.db.close();

    const board = device({ copies: '01' });
    expect(await board.clean(() => ((board.state.openBoard = [sha('0')]), true))).toMatchObject({ copies: [{ sha256: sha('1') }] });
    expect(board.left()).toBe('0');
    board.db.close();

    const attached = device({ copies: '01' });
    const again = copyOf('0', NOW);
    expect(await attached.clean(() => (attached.db.records.references.set(again.sha256, again), true))).toMatchObject({ copies: [{ sha256: sha('1') }] });
    expect(attached.left()).toBe('0');
  });

  it('keeps copies of files that may still be on their way to the board', async () => {
    const d = device();
    d.db.records.references.set(sha('0'), copyOf('0', NOW - RECENT_COPY_MS + 1));
    d.db.records.references.set(sha('1'), copyOf('1', NOW + 60_000)); // the clock was set back
    d.db.records.references.set(sha('2'), copyOf('2', NOW - RECENT_COPY_MS - 1));
    await d.clean();
    expect(d.left()).toBe('01');
  });

  it('a draft it can’t read stops it; one it can’t parse still protects its copies', async () => {
    const unreadable = device({ copies: '01', drafts: { a: draftWith(['0']), b: { blob: 'from a newer version' } } });
    expect(await unreadable.clean()).toEqual({ refused: 'draftUnreadable' });
    expect(unreadable.left()).toBe('01');
    unreadable.db.close();

    const torn = device({ copies: '01', drafts: { a: { json: draftWith(['0']).json.slice(0, -3), updatedAt: OLD } } });
    await torn.clean();
    expect(torn.left()).toBe('0');
  });

  it('a copy stored again just before it is deleted stays', async () => {
    const d = device({ copies: '0' });
    const cache = new IndexedDbReferenceCache();
    d.db.records.references.set(sha('0'), copyOf('0', NOW));
    expect(await cache.delete(sha('0'), OLD)).toBe(false);
    expect(d.left()).toBe('0');
    expect(await cache.delete(sha('0'), NOW)).toBe(true);
    expect(d.left()).toBe('');
  });
});

describe('the overview', () => {
  it('counts drafts, and those with changes that reached no file', async () => {
    const d = device({ drafts: { a: draftWith([]), b: draftWith([], { fileDirty: true }), c: draftWith([], { fileDirty: false }) } });
    expect(countDrafts(await readDrafts())).toEqual({ total: 3, unsaved: 1 });
    expect(d.db.written.size).toBe(0);
    expect(countDrafts([])).toEqual({ total: 0, unsaved: 0 });
  });

  it('tells the space used, when the browser does', async () => {
    expect(await storageUsage(null)).toBeNull();
    expect(await storageUsage({ estimate: async () => ({}) })).toBeNull();
    expect(await storageUsage({ estimate: () => Promise.reject(new Error('denied')) })).toBeNull();
    expect(await storageUsage({ estimate: async () => ({ usage: 0, quota: 0 }) })).toEqual({ used: 0, quota: null });
    expect(await storageUsage({ estimate: async () => ({ usage: 5, quota: 100 }) })).toEqual({ used: 5, quota: 100 });
  });

  it('asks for persistent storage only where there is such a thing', async () => {
    expect(await storagePersisted(null)).toBeNull();
    expect(await storagePersisted({ estimate: async () => ({}) })).toBeNull();
    expect(await storagePersisted({ persist: async () => true, persisted: async () => false })).toBe(false);
    expect(await requestPersistentStorage(null)).toBe(false);
    expect(await requestPersistentStorage({ persist: async () => true })).toBe(true);
    expect(await requestPersistentStorage({ persist: () => Promise.reject(new Error('denied')) })).toBe(false);
  });

  it('writes sizes with a fitting unit', () => {
    const sizes: Array<[number, string]> = [
      [0, '0 B'],
      [1023, '1023 B'],
      [1024, '1 KB'],
      [1536, '1.5 KB'],
      [99.97 * 1024, '100 KB'],
      [1023.7 * 1024, '1 MB'],
      [12.34 * 1024 ** 2, '12.3 MB'],
      [250 * 1024 ** 3, '250 GB'],
      [5000 * 1024 ** 4, '5000 TB'],
    ];
    for (const [bytes, text] of sizes) expect(formatBytes(bytes)).toBe(text);
  });
});
