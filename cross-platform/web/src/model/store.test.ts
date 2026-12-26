import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AskRecord, AutoCheckStateRecord, BoardContextRecord, InkPoint, PinnedNoteRecord } from '../wasm/contract';
import { deriveAskGeometry, hasExportableContent, rectToTuple } from './board';
import { createFallbackEngine } from '../wasm/fallbackEngine';
import { eraseStrokes } from './erase';
import { PAGE_PREFERENCES, PREF_KEYS, defaultPreferences, savePreferences, type Preferences } from './preferences';
import { textDigest } from './hash';
import { MemoryStorage, type StoredDocument } from './storage';
import { saveIndicator } from '../ui/StatusBar';
import { copy } from '../ui/copy';
import { ALL_CHANGES, AppStore, Change, MIN_CANVAS, CANVAS_MARGIN, type AutoSaveFileTarget } from './store';

const engine = createFallbackEngine();
const BLACK = { red: 0, green: 0, blue: 0, alpha: 255 };
const BLUE = { red: 0x1d, green: 0x4e, blue: 0xd8, alpha: 255 };

function line(x0: number, y0: number, x1: number, y1: number, n = 30): InkPoint[] {
  return Array.from({ length: n }, (_, i) => ({ x: x0 + ((x1 - x0) * i) / (n - 1), y: y0 + ((y1 - y0) * i) / (n - 1), pressure: 0.6 }));
}

function makeStore(storage: MemoryStorage | null = null) {
  const store = new AppStore({ engine, storage, initialPreferences: defaultPreferences(false), autosaveDelay: 10 });
  store.setViewportSize(1000, 800);
  return store;
}

const PNG_1PX = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('AppStore editing & undo', () => {
  it('adds strokes as undoable steps', () => {
    const store = makeStore();
    const a = store.addStroke(line(10, 10, 100, 10), 2.6, BLACK)!;
    store.addStroke(line(10, 40, 100, 40), 4.5, BLUE);
    expect(store.board.strokes).toHaveLength(2);
    expect(a.id).toMatch(/^[0-9A-F-]{36}$/);
    expect(store.board.strokes[1].color).toEqual(BLUE);
    expect(store.undo()).toBe(true);
    expect(store.board.strokes).toHaveLength(1);
    expect(store.redo()).toBe(true);
    expect(store.board.strokes).toHaveLength(2);
    expect(store.fileDirty).toBe(true);
  });

  it('keeps autoCheck out of the undo stack', () => {
    const store = makeStore();
    const s = store.addStroke(line(0, 0, 50, 0), 2.6, BLACK)!;
    const autoCheck: AutoCheckStateRecord = {
      enabled: true,
      nextTag: 2,
      checks: [{ tag: 'B1', strokes: [s.id], reading: 'x', dismissed: false, issues: [] }],
      pages: [],
    };
    store.autoCheck = autoCheck;
    store.addStroke(line(0, 30, 50, 30), 2.6, BLACK);
    store.undo();
    store.undo();
    expect(store.board.strokes).toHaveLength(0);
    expect(store.autoCheck).toBe(autoCheck);
    store.redo();
    expect(JSON.parse(store.serialize()).autoCheck.checks[0].tag).toBe('B1');
  });

  it('deletes the selection and restores it on undo', () => {
    const store = makeStore();
    const a = store.addStroke(line(0, 0, 50, 0), 2.6, BLACK)!;
    store.addStroke(line(0, 30, 50, 30), 2.6, BLACK);
    store.setSelection([a.id]);
    expect(store.deleteSelection()).toBe(true);
    expect(store.board.strokes.map((s) => s.id)).not.toContain(a.id);
    expect(store.selection.size).toBe(0);
    store.undo();
    expect(store.board.strokes[0].id).toBe(a.id);
  });

  it('erases live and commits one undo step', () => {
    const store = makeStore();
    store.addStroke(line(0, 100, 200, 100, 200), 2.6, BLACK);
    const keep = store.addStroke(line(0, 300, 200, 300, 50), 2.6, BLACK)!;
    const before = store.board;
    const step = eraseStrokes(engine, store.board.strokes, { x: 100, y: 90 }, { x: 100, y: 110 }, 5, 10)!;
    expect(step).not.toBeNull();
    store.setBoardLive({ ...store.board, strokes: step.strokes });
    // The horizontal line is cut in two; the untouched stroke keeps its identity and Z-order.
    expect(store.board.strokes).toHaveLength(3);
    expect(store.board.strokes[2]).toBe(keep);
    store.recordUndo(before, 'erase');
    expect(store.history.undoDepth).toBe(3);
    store.undo();
    expect(store.board).toBe(before);
  });

  it('inserting images selects them and switches to the lasso', () => {
    const store = makeStore();
    const n = store.insertImages([{ dataBase64: PNG_1PX, width: 4000, height: 1000 }]);
    expect(n).toBe(1);
    expect(store.tool).toBe('lasso');
    const image = store.board.images[0];
    expect(store.selection.has(image.id)).toBe(true);
    // Fits 80% of the 1000×800 view.
    expect(image.frame.width).toBeCloseTo(800, 6);
    expect(image.frame.height).toBeCloseTo(200, 6);
    expect(store.resizableImage()?.id).toBe(image.id);
    store.undo();
    expect(store.board.images).toHaveLength(0);
  });

  it('switching away from the lasso clears the selection', () => {
    const store = makeStore();
    const s = store.addStroke(line(0, 0, 50, 0), 2.6, BLACK)!;
    store.setTool('lasso');
    store.setSelection([s.id]);
    store.setTool('pen');
    expect(store.selection.size).toBe(0);
  });
});

describe('AppStore viewport', () => {
  it('zooms around an anchor and clamps the range', () => {
    const store = makeStore();
    store.setViewport({ ...store.viewport, x: 200, y: 300 });
    const anchor = { x: 400, y: 300 };
    const before = store.screenToCanvas(anchor);
    store.zoomAt(2, anchor);
    const after = store.screenToCanvas(anchor);
    expect(after.x).toBeCloseTo(before.x, 6);
    expect(after.y).toBeCloseTo(before.y, 6);
    store.zoomAt(100);
    expect(store.viewport.scale).toBe(5);
    store.zoomAt(0.0001);
    expect(store.viewport.scale).toBe(0.25);
  });

  it('keeps the view inside the canvas, which grows with content', () => {
    const store = makeStore();
    store.panBy(500, 500);
    expect(store.viewport.x).toBe(0);
    expect(store.viewport.y).toBe(0);
    store.panBy(-1e6, -1e6);
    expect(store.viewport.x).toBe(MIN_CANVAS.width - 1000);
    expect(store.viewport.y).toBe(MIN_CANVAS.height - 800);
    store.addStroke(line(5000, 6000, 5100, 6000), 2.6, BLACK);
    expect(store.world.width).toBeGreaterThanOrEqual(5100 + CANVAS_MARGIN);
    expect(store.world.height).toBeGreaterThanOrEqual(6000 + CANVAS_MARGIN);
  });

  it('emits viewport changes without rebuilding the UI snapshot while panning', () => {
    const store = makeStore();
    const seen: number[] = [];
    store.subscribe((c) => seen.push(c));
    store.setViewport({ ...store.viewport, y: 100 });
    const snap = store.snapshot();
    store.panBy(0, -50);
    expect(seen.every((c) => c & Change.viewport)).toBe(true);
    expect(store.snapshot()).toBe(snap);
    store.zoomAt(1.5);
    expect(store.snapshot()).not.toBe(snap);
  });
});

describe('AppStore documents & autosave', () => {
  it('loads .sumink JSON and notices autoCheck metadata', () => {
    const store = makeStore();
    const source = makeStore();
    const s = source.addStroke(line(0, 0, 80, 20), 2.6, BLUE)!;
    source.autoCheck = { enabled: false, nextTag: 3, checks: [{ tag: 'B2', strokes: [s.id], reading: 'a', dismissed: true, issues: [] }], pages: [] };
    const json = source.serialize();

    const seen: number[] = [];
    store.subscribe((c) => seen.push(c));
    const result = store.loadJson(json, 'notes');
    expect(result.hasAutoCheck).toBe(true);
    expect(seen).toContain(ALL_CHANGES);
    expect(store.board.strokes[0].color).toEqual(BLUE);
    expect(store.history.canUndo).toBe(false);
    expect(store.snapshot().docTitle).toBe('notes');
    expect(JSON.parse(store.serialize()).autoCheck.checks[0].dismissed).toBe(true);
  });

  it('throws on files that are not boards', () => {
    expect(() => makeStore().loadJson('{"hello":1}', 'x')).toThrow();
    expect(() => makeStore().loadJson('nope', 'x')).toThrow();
  });

  it('autosaves after edits and restores into a new store', async () => {
    vi.useFakeTimers();
    const storage = new MemoryStorage();
    const store = makeStore(storage);
    store.addStroke(line(0, 0, 80, 20), 2.6, BLACK);
    expect(store.saveStatus).toBe('unsaved');
    await vi.advanceTimersByTimeAsync(20);
    expect(store.saveStatus).toBe('saved');
    expect(storage.doc?.json).toContain('"version":2');
    vi.useRealTimers();

    const restored = makeStore(storage);
    expect(await restored.restoreAutosave()).toBe(true);
    expect(restored.board.strokes).toHaveLength(1);
    expect(restored.fileDirty).toBe(true);
  });

  it('newBoard resets document state', () => {
    const store = makeStore();
    store.addStroke(line(0, 0, 80, 20), 2.6, BLACK);
    store.newBoard();
    expect(store.board.strokes).toHaveLength(0);
    expect(store.history.canUndo).toBe(false);
    expect(store.fileDirty).toBe(false);
    expect(store.docName).toBeNull();
  });
});

describe('AppStore bound-file autosave', () => {
  /** A controllable bound-file writer: every call waits until `release()` (or resolves at once). */
  function fileWriter(options: { manual?: boolean; fail?: boolean } = {}) {
    const writes: AutoSaveFileTarget[] = [];
    const pending: Array<() => void> = [];
    let active = 0;
    let maxActive = 0;
    const write = vi.fn(async (target: AutoSaveFileTarget) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      try {
        if (options.manual) await new Promise<void>((resolve) => pending.push(resolve));
        if (options.fail) throw new Error('disk full');
        writes.push(target);
      } finally {
        active -= 1;
      }
    });
    return {
      write,
      writes,
      get maxActive() {
        return maxActive;
      },
      release: () => pending.splice(0).forEach((resolve) => resolve()),
      get waiting() {
        return pending.length;
      },
    };
  }

  function boundStore(storage: MemoryStorage | null, write: (t: AutoSaveFileTarget) => Promise<void>) {
    const store = makeStore(storage);
    store.setAutoSaveFile(write);
    store.markFileSaved('notes', null, '/Users/me/notes.sumink');
    return store;
  }

  it('writes edits back into the bound file, clears fileDirty and shows saved', async () => {
    vi.useFakeTimers();
    const storage = new MemoryStorage();
    const file = fileWriter();
    const store = boundStore(storage, file.write);
    await vi.advanceTimersByTimeAsync(20);
    // markFileSaved refreshes IndexedDB only: the file was just written by the caller.
    expect(file.write).not.toHaveBeenCalled();
    expect(store.hasBoundFile).toBe(true);
    expect(store.snapshot().hasBoundFile).toBe(true);

    store.addStroke(line(0, 0, 80, 20), 2.6, BLACK);
    expect(store.fileDirty).toBe(true);
    expect(store.saveStatus).toBe('unsaved');
    await vi.advanceTimersByTimeAsync(20);

    expect(file.write).toHaveBeenCalledTimes(1);
    expect(file.writes[0].path).toBe('/Users/me/notes.sumink');
    expect(file.writes[0].handle).toBeNull();
    expect(file.writes[0].suggestedName).toBe('notes');
    expect(engine.decodeSuminkJson(file.writes[0].content).strokes).toHaveLength(1);
    expect(store.fileDirty).toBe(false);
    expect(store.saveStatus).toBe('saved');
    expect(store.snapshot().fileDirty).toBe(false);
    expect(storage.doc?.fileDirty).toBe(false);
    expect(storage.doc?.path).toBe('/Users/me/notes.sumink');

    // Nothing new: another flush writes nothing.
    await store.flushAutosave();
    expect(file.write).toHaveBeenCalledTimes(1);
  });

  it('serializes passes: edits during an in-flight write are saved right after, never concurrently', async () => {
    const storage = new MemoryStorage();
    const file = fileWriter({ manual: true });
    const store = boundStore(storage, file.write);
    await store.flushAutosave(); // markFileSaved's IndexedDB refresh (no file write)

    store.addStroke(line(0, 0, 80, 20), 2.6, BLACK);
    const first = store.flushAutosave();
    await vi.waitFor(() => expect(file.waiting).toBe(1));
    expect(store.saveStatus).toBe('saving');

    // More ink while the first write is still on its way.
    store.addStroke(line(0, 40, 80, 60), 2.6, BLACK);
    store.addStroke(line(0, 80, 80, 100), 2.6, BLACK);
    const second = store.flushAutosave();
    let secondDone = false;
    void second.then(() => (secondDone = true));

    file.release();
    // The first pass finished, but newer edits raced it: still dirty, a second pass follows.
    await vi.waitFor(() => expect(file.waiting).toBe(1));
    expect(file.writes).toHaveLength(1);
    expect(engine.decodeSuminkJson(file.writes[0].content).strokes).toHaveLength(1);
    expect(store.fileDirty).toBe(true);
    expect(secondDone).toBe(false);

    file.release();
    await Promise.all([first, second]);
    expect(file.maxActive).toBe(1);
    expect(file.writes).toHaveLength(2);
    expect(engine.decodeSuminkJson(file.writes[1].content).strokes).toHaveLength(3);
    expect(store.fileDirty).toBe(false);
    expect(store.saveStatus).toBe('saved');
    expect(engine.decodeSuminkJson(storage.doc!.json).strokes).toHaveLength(3);
    expect(storage.doc?.fileDirty).toBe(false);
  });

  it('a failed file write keeps the board dirty, shows unsaved and still keeps a crash copy', async () => {
    const storage = new MemoryStorage();
    const file = fileWriter({ fail: true });
    const store = boundStore(storage, file.write);
    await store.flushAutosave();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    store.addStroke(line(0, 0, 80, 20), 2.6, BLACK);
    await store.flushAutosave();
    expect(file.write).toHaveBeenCalledTimes(1);
    expect(store.fileDirty).toBe(true);
    expect(store.saveStatus).toBe('unsaved');
    expect(storage.doc?.fileDirty).toBe(true);
    expect(engine.decodeSuminkJson(storage.doc!.json).strokes).toHaveLength(1);

    // The next flush retries the write (no new edit needed).
    await store.flushAutosave();
    expect(file.write).toHaveBeenCalledTimes(2);
    expect(store.saveStatus).toBe('unsaved');
  });

  it('an unbound board only keeps an IndexedDB draft: still dirty, no file write', async () => {
    const storage = new MemoryStorage();
    const file = fileWriter();
    const store = makeStore(storage);
    store.setAutoSaveFile(file.write);
    store.addStroke(line(0, 0, 80, 20), 2.6, BLACK);
    await store.flushAutosave();
    expect(file.write).not.toHaveBeenCalled();
    expect(store.hasBoundFile).toBe(false);
    expect(store.snapshot().hasBoundFile).toBe(false);
    expect(store.fileDirty).toBe(true);
    expect(store.saveStatus).toBe('saved');
    expect(storage.doc?.fileDirty).toBe(true);
  });

  it('a writable File System Access handle counts as a bound file and is passed to the writer', async () => {
    const file = fileWriter();
    const store = makeStore(new MemoryStorage());
    store.setAutoSaveFile(file.write);
    const handle = { name: 'web.sumink', getFile: async () => new File([], 'web.sumink'), createWritable: async () => ({ write: async () => undefined, close: async () => undefined }) };
    store.markFileSaved('web', handle, null);
    expect(store.hasBoundFile).toBe(true);
    store.addStroke(line(0, 0, 80, 20), 2.6, BLACK);
    await store.flushAutosave();
    expect(file.writes[0].path).toBeNull();
    expect(file.writes[0].handle).toBe(handle);
    expect(store.fileDirty).toBe(false);

    // A read-only handle (no createWritable) is not a bound file.
    store.markFileSaved('ro', { name: 'ro.sumink', getFile: async () => new File([], 'ro.sumink') }, null);
    expect(store.hasBoundFile).toBe(false);
  });

  it('a document replaced during a write never gets the old document cached over it', async () => {
    const storage = new MemoryStorage();
    const file = fileWriter({ manual: true });
    const store = boundStore(storage, file.write);
    await store.flushAutosave();
    store.addStroke(line(0, 0, 80, 20), 2.6, BLACK);
    const flushing = store.flushAutosave();
    await vi.waitFor(() => expect(file.waiting).toBe(1));
    store.newBoard();
    file.release();
    await flushing;
    await store.flushAutosave();
    expect(file.writes).toHaveLength(1);
    expect(engine.decodeSuminkJson(storage.doc!.json).strokes).toHaveLength(0);
    expect(storage.doc?.path).toBeUndefined();
    expect(store.fileDirty).toBe(false);
  });

  it('waitForAutosave drops the debounced pass and waits for the running one', async () => {
    vi.useFakeTimers();
    const file = fileWriter();
    const store = boundStore(new MemoryStorage(), file.write);
    await vi.advanceTimersByTimeAsync(20);
    store.addStroke(line(0, 0, 80, 20), 2.6, BLACK);
    await store.waitForAutosave();
    await vi.advanceTimersByTimeAsync(50);
    expect(file.write).not.toHaveBeenCalled();
    expect(store.saveStatus).toBe('unsaved');
    store.markFileSaved('notes', null, '/Users/me/notes.sumink');
    await vi.advanceTimersByTimeAsync(20);
    expect(file.write).not.toHaveBeenCalled();
    expect(store.fileDirty).toBe(false);
    expect(store.saveStatus).toBe('saved');
  });

  it('restoring a bound file with unwritten edits shows unsaved, a clean one saved', async () => {
    const storage = new MemoryStorage();
    const source = makeStore();
    source.addStroke(line(0, 0, 80, 20), 2.6, BLACK);
    await storage.save({ json: source.serialize(), name: 'notes', updatedAt: 1, fileDirty: true, path: '/Users/me/notes.sumink' });
    const restored = makeStore(storage);
    expect(await restored.restoreAutosave()).toBe(true);
    expect(restored.fileDirty).toBe(true);
    expect(restored.hasBoundFile).toBe(true);
    expect(restored.saveStatus).toBe('unsaved');

    await storage.save({ json: source.serialize(), name: 'notes', updatedAt: 2, fileDirty: false, path: '/Users/me/notes.sumink' });
    const clean = makeStore(storage);
    expect(await clean.restoreAutosave()).toBe(true);
    expect(clean.saveStatus).toBe('saved');

    // An unbound draft restores as saved (to the cache) but dirty.
    await storage.save({ json: source.serialize(), name: '', updatedAt: 3, fileDirty: true });
    const draft = makeStore(storage);
    expect(await draft.restoreAutosave()).toBe(true);
    expect(draft.saveStatus).toBe('saved');
    expect(draft.fileDirty).toBe(true);
    expect(draft.hasBoundFile).toBe(false);
  });

  it('bumps editSeq on edits and document changes but not on quiet metadata', () => {
    const store = makeStore();
    const seq0 = store.editSeq;
    store.addStroke(line(0, 0, 80, 20), 2.6, BLACK);
    const seq1 = store.editSeq;
    expect(seq1).toBeGreaterThan(seq0);
    store.setAutoCheckState({ enabled: true, nextTag: 1, checks: [], pages: [] });
    expect(store.editSeq).toBeGreaterThan(seq1);
    const seq2 = store.editSeq;
    store.markFileSaved('a', null, '/a.sumink');
    expect(store.editSeq).toBeGreaterThan(seq2);
    const seq3 = store.editSeq;
    store.newBoard();
    expect(store.editSeq).toBeGreaterThan(seq3);
  });
});

describe('AppStore: a manual save finishing late', () => {
  it('ignores a file written for a document that is no longer open', () => {
    const store = makeStore();
    store.addStroke(line(0, 0, 80, 20), 2.6, BLACK);
    const expectedSerial = store.documentSerial;
    store.newBoard();
    const seq = store.editSeq;
    expect(store.markFileSaved('old', null, '/w/old.sumink', { expectedSerial })).toBe(false);
    expect(store).toMatchObject({ docName: null, filePath: null, editSeq: seq });
  });

  it('stays dirty when the document was edited since the content was taken', () => {
    const store = makeStore();
    store.addStroke(line(0, 0, 80, 20), 2.6, BLACK);
    const taken = { expectedSerial: store.documentSerial, expectedEditSeq: store.editSeq, syncedHash: textDigest(store.serialize()) };
    store.addStroke(line(0, 40, 80, 60), 2.6, BLACK);
    expect(store.markFileSaved('a', null, '/w/a.sumink', taken)).toBe(true);
    expect(store).toMatchObject({ docName: 'a', filePath: '/w/a.sumink', fileDirty: true, lastSyncedHash: taken.syncedHash });
    // Without the written content the file's state is unknown, never guessed.
    store.markFileSaved('a', null, '/w/a.sumink', { expectedEditSeq: -1 });
    expect(store.lastSyncedHash).toBeNull();
  });

  it('clearing the board does not make it another document', () => {
    const store = makeStore();
    store.addStroke(line(0, 0, 80, 20), 2.6, BLACK);
    const taken = { expectedSerial: store.documentSerial, expectedEditSeq: store.editSeq };
    store.clearBoard();
    expect(store.markFileSaved('a', null, '/w/a.sumink', taken)).toBe(true);
    expect(store.fileDirty).toBe(true);
  });
});

describe('AppStore: relaunch with a file that may have changed on disk', () => {
  const PATH = '/w/notes.sumink';

  /** `.sumink` text of a board with `n` strokes. */
  function boardText(n: number): string {
    const store = makeStore();
    for (let i = 0; i < n; i++) store.addStroke(line(0, i * 40, 80, i * 40 + 10), 2.6, BLACK);
    return store.serialize();
  }

  const [ONE, TWO, THREE] = [boardText(1), boardText(2), boardText(3)];

  type Answer = boolean | Promise<boolean>;
  async function relaunch(cached: Partial<StoredDocument>, disk: string | null, confirm?: Answer | (() => Answer)) {
    const storage = new MemoryStorage();
    await storage.save({ json: ONE, name: 'notes', updatedAt: 1, path: PATH, ...cached });
    const store = makeStore(storage);
    const written: AutoSaveFileTarget[] = [];
    store.setAutoSaveFile(async (target) => void written.push(target));
    const asked: string[] = [];
    const restored = await store.restoreAutosave({
      readDiskFile: async (path) => {
        expect(path).toBe(PATH);
        if (disk === null) throw new Error('No such file');
        return { name: 'notes.sumink', content: disk };
      },
      ...(confirm === undefined ? {} : { confirmOverwriteDraft: (name: string) => (asked.push(name), typeof confirm === 'function' ? confirm() : confirm) }),
    });
    expect(restored).toBe(true);
    // Whatever was restored, the cache settles without anyone editing.
    await new Promise((resolve) => setTimeout(resolve, 30));
    await store.flushAutosave();
    return { store, storage, written, asked, strokes: store.board.strokes.length };
  }

  it('clean copy, newer file: opens the file', async () => {
    const t = await relaunch({ fileDirty: false, syncedHash: textDigest(ONE) }, TWO);
    expect(t.strokes).toBe(2);
    expect(t.store).toMatchObject({ filePath: PATH, docName: 'notes', fileDirty: false, saveStatus: 'saved', lastSyncedHash: textDigest(TWO) });
    expect(t.storage.doc).toMatchObject({ json: TWO, syncedHash: textDigest(TWO), fileDirty: false });
    expect(t.written).toEqual([]);
  });

  it('a clean copy of an earlier version (no hash) follows the file too', async () => {
    const t = await relaunch({ fileDirty: false }, TWO);
    expect(t.strokes).toBe(2);
    expect(t.store.filePath).toBe(PATH);
  });

  it('unwritten edits, file untouched: the draft goes on and is written back', async () => {
    const t = await relaunch({ json: TWO, fileDirty: true, syncedHash: textDigest(ONE) }, ONE, true);
    expect(t.asked).toEqual([]);
    expect(t.strokes).toBe(2);
    expect(t.written).toMatchObject([{ path: PATH, content: TWO }]);
    expect(t.store).toMatchObject({ filePath: PATH, fileDirty: false, lastSyncedHash: textDigest(TWO) });
  });

  it('the last write reached the file but not the cache: nothing to ask', async () => {
    const t = await relaunch({ json: TWO, fileDirty: true, syncedHash: textDigest(ONE) }, TWO, true);
    expect(t.asked).toEqual([]);
    expect(t.store).toMatchObject({ filePath: PATH, fileDirty: false });
    expect(t.storage.doc).toMatchObject({ fileDirty: false, syncedHash: textDigest(TWO) });
  });

  // `window.confirm` answers with a promise in the Tauri app.
  const agreements: Array<[string, () => Answer]> = [
    ['at once', () => true],
    ['later', async () => true],
  ];
  it.each(agreements)('both changed: 「打开磁盘上的版本」 (%s) drops the draft', async (_when, confirm) => {
    const t = await relaunch({ json: TWO, fileDirty: true, syncedHash: textDigest(ONE) }, THREE, confirm);
    expect(t.asked).toEqual(['notes']);
    expect(t.strokes).toBe(3);
    expect(t.store).toMatchObject({ filePath: PATH, fileDirty: false });
    expect(t.written).toEqual([]);
  });

  const refusals: Array<[string, (() => Answer) | undefined]> = [
    ['no', () => false],
    ['no, later', async () => false],
    ['the question failed', () => Promise.reject(new Error('dialog.message not allowed'))],
    ['nobody to ask', undefined],
  ];
  it.each(refusals)('both changed, draft kept (%s): it is unbound and never written over the file', async (_why, confirm) => {
    const t = await relaunch({ json: TWO, fileDirty: true, syncedHash: textDigest(ONE) }, THREE, confirm);
    expect(t.strokes).toBe(2);
    expect(t.store).toMatchObject({ filePath: null, fileDirty: true, lastSyncedHash: null });
    expect(t.store.toasts.map((x) => x.message)).toEqual([copy.toasts.draftKeptUnbound('notes')]);
    t.store.addStroke(line(0, 200, 80, 220), 2.6, BLACK);
    await t.store.flushAutosave();
    expect(t.written).toEqual([]);
    expect(t.storage.doc).not.toHaveProperty('path');
    expect(t.storage.doc).not.toHaveProperty('syncedHash');
  });

  it('both changed: nothing is loaded, cached or written while the question is open', async () => {
    let answer!: (open: boolean) => void;
    const storage = new MemoryStorage();
    const cached = { json: TWO, name: 'notes', updatedAt: 1, path: PATH, fileDirty: true, syncedHash: textDigest(ONE) };
    await storage.save(cached);
    const store = makeStore(storage);
    const written: AutoSaveFileTarget[] = [];
    store.setAutoSaveFile(async (target) => void written.push(target));
    const restoring = store.restoreAutosave({
      readDiskFile: async () => ({ name: 'notes.sumink', content: THREE }),
      confirmOverwriteDraft: () => new Promise((resolve) => (answer = resolve)),
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(store.board.strokes).toHaveLength(0);
    expect(storage.doc).toMatchObject(cached);
    answer(false);
    expect(await restoring).toBe(true);
    expect(store.board.strokes).toHaveLength(2);
    await store.flushAutosave();
    expect(written).toEqual([]);
  });

  it.each([
    ['missing', null],
    ['damaged', '{"version":2,"strokes":'],
  ])('file %s: the cached copy is kept as an unbound draft', async (_what, disk) => {
    const t = await relaunch({ fileDirty: false, syncedHash: textDigest(ONE) }, disk, true);
    expect(t.asked).toEqual([]);
    expect(t.strokes).toBe(1);
    expect(t.store).toMatchObject({ filePath: null, fileDirty: true });
    expect(t.store.toasts.map((x) => x.message)).toEqual([copy.toasts.boundFileUnavailable('notes')]);
    expect(t.storage.doc).toMatchObject({ fileDirty: true });
    expect(t.storage.doc).not.toHaveProperty('path');
    expect(t.written).toEqual([]);
  });

  it('a draft never saved to a file does not touch the disk', async () => {
    const storage = new MemoryStorage();
    await storage.save({ json: ONE, name: '', updatedAt: 1, fileDirty: true });
    const store = makeStore(storage);
    const readDiskFile = vi.fn();
    expect(await store.restoreAutosave({ readDiskFile })).toBe(true);
    expect(readDiskFile).not.toHaveBeenCalled();
    expect(store.fileDirty).toBe(true);
  });

  it('the cache records what the file holds: updated by a written autosave, kept by a failed one', async () => {
    const storage = new MemoryStorage();
    const store = makeStore(storage);
    let fail = false;
    store.setAutoSaveFile(async () => {
      if (fail) throw new Error('disk full');
    });
    store.loadJson(ONE, 'notes', null, false, PATH);
    expect(store.lastSyncedHash).toBe(textDigest(ONE));
    store.addStroke(line(0, 200, 80, 220), 2.6, BLACK);
    await store.flushAutosave();
    const synced = textDigest(store.serialize());
    expect(storage.doc).toMatchObject({ syncedHash: synced, fileDirty: false });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    fail = true;
    store.addStroke(line(0, 300, 80, 320), 2.6, BLACK);
    await store.flushAutosave();
    expect(storage.doc).toMatchObject({ syncedHash: synced, fileDirty: true });
    expect(textDigest(storage.doc!.json)).not.toBe(synced);
  });
});

describe('AppStore: AI results arriving during an erase', () => {
  const group = (ids: string[]) => [{ strokes: ids, kind: 'formula' as const }];

  it('wait for the gesture and become undo steps of their own', () => {
    const store = makeStore();
    const a = store.addStroke(line(0, 0, 80, 0), 2.6, BLACK)!;
    const b = store.addStroke(line(0, 200, 80, 200), 2.6, BLACK)!;
    const before = store.board;
    store.beginLiveGesture();
    store.setBoardLive({ ...before, strokes: before.strokes.filter((s) => s.id !== a.id) });
    store.setGroups(group([b.id]));
    store.setLabels([{ strokes: [b.id], kind: 'text' }] as never);
    expect(store.board.groups).toEqual([]);
    store.recordUndo(before, 'erase');
    store.endLiveGesture();
    expect(store.board.groups).toHaveLength(1);
    expect(store.board.labels).toHaveLength(1);
    store.undo(); // labels
    store.undo(); // groups
    expect(store.board.groups).toEqual([]);
    expect(store.board.strokes.map((s) => s.id)).toEqual([b.id]);
    store.undo(); // the erase, whole
    expect(store.board.strokes.map((s) => s.id)).toEqual([a.id, b.id]);
  });

  it('are dropped when another document replaced the board meanwhile', () => {
    const store = makeStore();
    const a = store.addStroke(line(0, 0, 80, 0), 2.6, BLACK)!;
    store.beginLiveGesture();
    store.setGroups(group([a.id]));
    store.newBoard();
    store.endLiveGesture();
    expect(store.board.groups).toEqual([]);
    expect(store.snapshot().canUndo).toBe(false);
    store.setGroups(group([])); // and nothing is held back afterwards
    expect(store.snapshot().canUndo).toBe(true);
  });
});

describe('AppStore layout overlay', () => {
  it('computes blocks and pages when 显示分块 is on', () => {
    const store = makeStore();
    for (let i = 0; i < 6; i++) store.addStroke(line(20 + i * 30, 20, 40 + i * 30, 44, 12), 2.6, BLACK);
    store.updatePrefs({ showBlocks: true });
    const layout = store.computeLayout()!;
    expect(layout.blocks.length).toBeGreaterThan(0);
    expect(layout.pages.length).toBe(1);
    expect(store.snapshot().blockCount).toBe(layout.blocks.length);
    store.updatePrefs({ showBlocks: false });
    expect(store.layout).toBeNull();
  });

  it('marks AI-grouped blocks', () => {
    const store = makeStore();
    const ids = [0, 1, 2].map((i) => store.addStroke(line(20 + i * 30, 20, 40 + i * 30, 44, 12), 2.6, BLACK)!.id);
    store.commit({ ...store.board, groups: [{ strokes: ids, kind: 'formula' }] }, 'groups');
    store.updatePrefs({ showBlocks: true, useAiGroups: true });
    const layout = store.computeLayout()!;
    expect(layout.blocks[0].kind).toBe('formula');
    expect(layout.aiLabels.has('1')).toBe(true);
  });
});

// MARK: - Document metadata: asks / notes / context

function ask(id: string, strokeIds: string[], bounds: [number, number, number, number], extra: Partial<AskRecord> = {}): AskRecord {
  return {
    id,
    strokeIds,
    imageIds: [],
    lastCompleteBounds: bounds,
    status: 'ready',
    dismissed: false,
    turns: [
      { role: 'user', content: '为什么？', createdAt: 1 },
      { role: 'assistant', content: '因为 $a^2$', createdAt: 2 },
    ],
    createdAt: 1,
    updatedAt: 2,
    ...extra,
  };
}

function note(id: string, extra: Partial<PinnedNoteRecord> = {}): PinnedNoteRecord {
  return { id, x: 400, y: 20, width: 320, title: '笔记', markdown: '$$x^2$$', collapsed: false, createdAt: 1, updatedAt: 1, ...extra };
}

const CONTEXT: BoardContextRecord = {
  roots: [{ id: 'root_1', kind: 'file', name: 'paper.pdf', path: '/docs/paper.pdf' }],
  items: [{ id: 'ref_1', name: 'paper.pdf', kind: 'pdf', sourceKind: 'file', path: '/docs/paper.pdf', pageCount: 3 }],
  activeRefId: 'ref_1',
  activePage: 2,
};

const ASK_ID = 'A0000000-0000-4000-8000-000000000001';
const NOTE_ID = 'B0000000-0000-4000-8000-000000000002';

describe('AppStore document metadata', () => {
  it('round-trips asks, notes and context through .sumink (pending reloads as interrupted)', () => {
    const source = makeStore();
    const s = source.addStroke(line(0, 0, 80, 20), 2.6, BLACK)!;
    source.setAsks([ask(ASK_ID, [s.id], rectToTuple(s.bounds), { status: 'pending', turns: [{ role: 'user', content: '', createdAt: 1 }] })]);
    source.setNotes([note(NOTE_ID, { askId: ASK_ID })]);
    source.setContext(CONTEXT);
    const json = source.serialize();
    const parsed = JSON.parse(json);
    expect(parsed.version).toBe(2);
    expect(parsed.notes[0].id).toBe(NOTE_ID);
    expect(parsed.context.items[0].id).toBe('ref_1');

    const store = makeStore();
    const epoch = store.documentEpoch;
    const seen: number[] = [];
    store.subscribe((c) => seen.push(c));
    store.loadJson(json, 'notes');
    expect(store.documentEpoch).toBe(epoch + 1);
    expect(seen).toContain(ALL_CHANGES);
    expect(store.asks).toHaveLength(1);
    expect(store.asks[0].status).toBe('interrupted');
    expect(store.asks[0].strokeIds).toEqual([s.id]);
    expect(store.notes[0]).toMatchObject({ id: NOTE_ID, askId: ASK_ID, markdown: '$$x^2$$' });
    expect(store.context?.activePage).toBe(2);
    const snap = store.snapshot();
    expect(snap).toMatchObject({ askCount: 1, hasNotes: true, hasContext: true, hasExportableContent: true });
  });

  it('a board without extensions keeps its bytes (no empty asks / notes / context)', () => {
    const store = makeStore();
    store.addStroke(line(0, 0, 80, 20), 2.6, BLACK);
    const parsed = JSON.parse(store.serialize());
    expect(parsed).not.toHaveProperty('asks');
    expect(parsed).not.toHaveProperty('notes');
    expect(parsed).not.toHaveProperty('context');
  });

  it('keeps asks / notes / context out of the undo stack (and never clears redo)', () => {
    const store = makeStore();
    const a = store.addStroke(line(0, 0, 80, 20), 2.6, BLACK)!;
    store.addStroke(line(0, 40, 80, 60), 2.6, BLACK);
    store.undo();
    expect(store.history.canRedo).toBe(true);
    store.upsertAsk(ask(ASK_ID, [a.id], rectToTuple(a.bounds)));
    store.upsertNote(note(NOTE_ID));
    store.setContext(CONTEXT);
    // Metadata changes are saved, never undone, and leave the redo stack alone.
    expect(store.history.canRedo).toBe(true);
    expect(store.fileDirty).toBe(true);
    store.undo();
    expect(store.board.strokes).toHaveLength(0);
    expect(store.asks).toHaveLength(1);
    expect(store.notes).toHaveLength(1);
    expect(store.context).toEqual(CONTEXT);
    store.redo();
    store.redo();
    expect(store.board.strokes).toHaveLength(2);
  });

  it('a partial erase freezes the frame at lastCompleteBounds; ⌘Z makes it fresh again', () => {
    const store = makeStore();
    const left = store.addStroke(line(0, 100, 200, 100, 200), 2.6, BLACK)!;
    const right = store.addStroke(line(300, 100, 400, 100, 50), 2.6, BLACK)!;
    const whole = { ...left.bounds };
    store.upsertAsk(ask(ASK_ID, [left.id, right.id], [0, 0, 1, 1]));

    // Moving the ink refreshes lastCompleteBounds (all ids present).
    const moved = store.board.strokes.map((s) => ({ ...s, bounds: { ...s.bounds, y: s.bounds.y + 10 } }));
    store.commit({ ...store.board, strokes: moved }, 'move');
    const fresh = deriveAskGeometry(store.board, store.asks[0]);
    expect(fresh.state).toBe('fresh');
    expect(store.asks[0].lastCompleteBounds).toEqual(rectToTuple(fresh.bounds!));
    const frozen = [...store.asks[0].lastCompleteBounds];
    expect(frozen[1]).toBeCloseTo(whole.y + 10, 6);

    // Erase across the left stroke: it is cut into new ids, the right one stays.
    const before = store.board;
    const step = eraseStrokes(engine, store.board.strokes, { x: 100, y: 95 }, { x: 100, y: 125 }, 5, 10)!;
    store.setBoardLive({ ...store.board, strokes: step.strokes });
    store.recordUndo(before, 'erase');
    const stale = deriveAskGeometry(store.board, store.asks[0]);
    expect(stale.state).toBe('stale');
    // Frozen where it was last whole — not shrunk to the surviving half.
    expect(rectToTuple(stale.bounds!)).toEqual(frozen);
    expect(store.asks[0].lastCompleteBounds).toEqual(frozen);

    store.undo();
    const back = deriveAskGeometry(store.board, store.asks[0]);
    expect(back.state).toBe('fresh');

    // Everything gone: orphaned (hidden on the canvas, kept in the records).
    store.setSelection([left.id, right.id]);
    store.deleteSelection();
    expect(deriveAskGeometry(store.board, store.asks[0])).toEqual({ state: 'orphaned', bounds: null });
    expect(store.asks).toHaveLength(1);
  });

  it('notes: move, resize (clamped), collapse, remove returns the record', () => {
    const store = makeStore();
    store.upsertNote(note(NOTE_ID));
    expect(store.moveNote(NOTE_ID, 900, -5)).toMatchObject({ x: 900, y: 0 });
    expect(store.resizeNote(NOTE_ID, 50)?.width).toBe(200);
    expect(store.toggleNoteCollapsed(NOTE_ID)?.collapsed).toBe(true);
    expect(store.toggleNoteCollapsed(NOTE_ID, false)?.collapsed).toBe(false);
    const removed = store.removeNote(NOTE_ID);
    expect(removed?.id).toBe(NOTE_ID);
    expect(store.notes).toHaveLength(0);
    store.upsertNote(removed!);
    expect(store.notes).toHaveLength(1);
    expect(store.removeNote('missing')).toBeNull();
  });

  it('a board holding only notes is exportable', () => {
    const store = makeStore();
    expect(store.snapshot().hasExportableContent).toBe(false);
    store.upsertNote(note(NOTE_ID));
    expect(store.snapshot().isEmpty).toBe(true);
    expect(store.snapshot().hasExportableContent).toBe(true);
    expect(hasExportableContent(store.board, store.notes)).toBe(true);
    expect(hasExportableContent({ ...store.board, notes: [] })).toBe(false);
  });

  it('counts unread asks and moves the epoch on new / clear', () => {
    const store = makeStore();
    const s = store.addStroke(line(0, 0, 80, 20), 2.6, BLACK)!;
    store.setAsks([ask(ASK_ID, [s.id], rectToTuple(s.bounds), { unread: true })]);
    expect(store.snapshot().unreadAskCount).toBe(1);
    store.patchAsk(ASK_ID, { unread: false });
    expect(store.snapshot().unreadAskCount).toBe(0);
    const epoch = store.documentEpoch;
    store.clearBoard();
    expect(store.documentEpoch).toBe(epoch + 1);
    expect(store.asks).toHaveLength(1); // cleared ink: the ask is orphaned, not deleted
    store.newBoard();
    expect(store.documentEpoch).toBe(epoch + 2);
    expect(store.asks).toHaveLength(0);
    expect(store.notes).toHaveLength(0);
    expect(store.context).toBeNull();
  });

  it('toasts can carry an action that dismisses them', () => {
    const store = makeStore();
    let undone = 0;
    store.toast('已删除便签', 'info', 10_000, { label: '撤销', onClick: () => (undone += 1) });
    expect(store.toasts).toHaveLength(1);
    store.toasts[0].action!.onClick();
    expect(undone).toBe(1);
    expect(store.toasts).toHaveLength(0);
  });

  it('autosave restores asks, notes and context', async () => {
    vi.useFakeTimers();
    const storage = new MemoryStorage();
    const store = makeStore(storage);
    const s = store.addStroke(line(0, 0, 80, 20), 2.6, BLACK)!;
    store.upsertAsk(ask(ASK_ID, [s.id], rectToTuple(s.bounds)));
    store.upsertNote(note(NOTE_ID));
    store.setContext(CONTEXT);
    await vi.advanceTimersByTimeAsync(20);
    vi.useRealTimers();
    const restored = makeStore(storage);
    expect(await restored.restoreAutosave()).toBe(true);
    expect(restored.asks.map((a) => a.id)).toEqual([ASK_ID]);
    expect(restored.notes.map((n) => n.id)).toEqual([NOTE_ID]);
    expect(restored.context?.items[0].id).toBe('ref_1');
  });
});

describe('status bar save indicator', () => {
  it('only shows 已自动保存 when the edits are really in a file', () => {
    expect(saveIndicator({ saveStatus: 'saving', fileDirty: true, hasBoundFile: true }).mode).toBe('saving');
    expect(saveIndicator({ saveStatus: 'unsaved', fileDirty: false, hasBoundFile: false }).mode).toBe('unsaved');
    // Bound file whose edits have not reached the disk (no writer, or not written yet).
    expect(saveIndicator({ saveStatus: 'saved', fileDirty: true, hasBoundFile: true })).toMatchObject({ mode: 'unsaved', text: copy.status.unsavedChanges });
    // Unbound board cached in IndexedDB only: a draft, with the explanatory tooltip.
    expect(saveIndicator({ saveStatus: 'saved', fileDirty: true, hasBoundFile: false })).toEqual({
      mode: 'draft',
      text: copy.status.savedDraft,
      title: copy.status.savedDraftHint,
    });
    expect(saveIndicator({ saveStatus: 'saved', fileDirty: false, hasBoundFile: true })).toMatchObject({ mode: 'saved', text: copy.status.savedLocal });
    expect(saveIndicator({ saveStatus: 'saved', fileDirty: false, hasBoundFile: false }).mode).toBe('saved');
  });

  it('never calls a draft stored that only lives in memory', () => {
    const memory = saveIndicator({ saveStatus: 'saved', fileDirty: true, hasBoundFile: false, draftMemoryOnly: true });
    expect(memory).toEqual({ mode: 'memory', text: copy.status.memoryDraft, title: copy.status.memoryDraftHint });
    // Edits written to a file are safe without IndexedDB.
    expect(saveIndicator({ saveStatus: 'saved', fileDirty: false, hasBoundFile: true, draftMemoryOnly: true }).mode).toBe('saved');
    expect(saveIndicator({ saveStatus: 'saving', fileDirty: true, hasBoundFile: false, draftMemoryOnly: true }).mode).toBe('saving');

    expect(makeStore(new MemoryStorage()).snapshot().draftMemoryOnly).toBe(true);
    const persistent = Object.assign(new MemoryStorage(), { persistent: true });
    expect(makeStore(persistent).snapshot().draftMemoryOnly).toBe(false);
  });
});

describe('AppStore preferences', () => {
  class MemoryKV {
    readonly map = new Map<string, string>();
    getItem = (key: string) => this.map.get(key) ?? null;
    setItem = (key: string, value: string) => void this.map.set(key, value);
    removeItem = (key: string) => void this.map.delete(key);
  }
  const open = (prefsStorage: MemoryKV, storage: MemoryStorage | null = null) => new AppStore({ engine, prefsStorage, storage, autosaveDelay: 10 });
  /** As on a tablet, where 防误触 starts on. */
  const onTouchDevice = () => vi.stubGlobal('matchMedia', () => ({ matches: true }));
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('stores what was changed and nothing else', () => {
    const kv = new MemoryKV();
    const store = open(kv);
    store.updatePrefs({ showDotGrid: false });
    store.updatePrefs({ showDotGrid: false, penWidth: store.prefs.penWidth });
    expect([...kv.map]).toEqual([[PREF_KEYS.showDotGrid, 'false']]);
    // 防误触 was never touched: it still follows the device.
    onTouchDevice();
    expect(open(kv).prefs).toMatchObject({ showDotGrid: false, palmRejection: true });
  });

  it('two tabs changing different preferences keep both changes', () => {
    const kv = new MemoryKV();
    const [a, b] = [open(kv), open(kv)];
    a.updatePrefs({ penWidth: 4.5 });
    b.updatePrefs({ gridStyle: 'lines' });
    a.updatePrefs({ eraserRadius: 16 });
    expect(open(kv).prefs).toMatchObject({ penWidth: 4.5, gridStyle: 'lines', eraserRadius: 16 });
    // Choosing here what this tab already shows still wins over the other tab's older choice.
    b.updatePrefs({ penWidth: 2.6 });
    expect(open(kv).prefs.penWidth).toBe(2.6);
  });

  it('resets exactly the preferences of a page', () => {
    const kv = new MemoryKV();
    const store = open(kv);
    const changes: Partial<Preferences> = { penWidth: 4.5, palmRejection: true, pressureFeel: 'firm', penBarrel: 'pan', gridStyle: 'lines', showBlocks: true, useAiGroups: true, pngScale: 4, siblingMarkdown: false };
    store.updatePrefs(changes);
    store.resetPrefs(PAGE_PREFERENCES.input);
    expect(store.prefs).toEqual({ ...defaultPreferences(false), gridStyle: 'lines', showBlocks: true, useAiGroups: true, pngScale: 4, siblingMarkdown: false });
    expect([...kv.map.keys()].sort()).toEqual([PREF_KEYS.gridStyle, PREF_KEYS.pngScale, PREF_KEYS.showBlocks, PREF_KEYS.siblingMarkdown, PREF_KEYS.useAiGroups].sort());
    store.resetPrefs(PAGE_PREFERENCES.canvas);
    expect(store.prefs).toMatchObject({ gridStyle: 'dots', showBlocks: false, useAiGroups: true, pngScale: 4 });
    store.resetPrefs(PAGE_PREFERENCES.document);
    expect(store.prefs).toEqual({ ...defaultPreferences(false), useAiGroups: true });
    expect([...kv.map.keys()]).toEqual([PREF_KEYS.useAiGroups]);
  });

  it('after a reset 防误触 follows the device again', () => {
    onTouchDevice();
    const store = open(new MemoryKV());
    store.updatePrefs({ palmRejection: false });
    expect(store.isPrefExplicit('palmRejection')).toBe(true);
    store.resetPrefs(PAGE_PREFERENCES.input);
    expect(store.prefs.palmRejection).toBe(true);
    expect(store.isPrefExplicit('palmRejection')).toBe(false);
  });

  it('a pen turns 防误触 on once, unless the user ever decided about it', () => {
    const kv = new MemoryKV();
    const store = open(kv);
    expect(store.enablePalmRejectionForPen()).toBe(true);
    expect(store.prefs.palmRejection).toBe(true);
    const toast = store.toasts.at(-1)!;
    expect(toast).toMatchObject({ message: copy.toasts.palmRejectionAuto, action: { label: copy.actions.undo } });
    toast.action!.onClick();
    expect(store.prefs.palmRejection).toBe(false);
    // 「撤销」 is a decision, in this session and after a restart.
    expect(store.enablePalmRejectionForPen()).toBe(false);
    expect(open(kv).enablePalmRejectionForPen()).toBe(false);

    const decided = open(new MemoryKV());
    decided.setPalmRejection(true);
    decided.setPalmRejection(false);
    expect(decided.enablePalmRejectionForPen()).toBe(false);
    expect(decided.prefs.palmRejection).toBe(false);

    // Without any storage the decision holds for the session.
    const unsaved = new AppStore({ engine });
    unsaved.updatePrefs({ palmRejection: true });
    unsaved.updatePrefs({ palmRejection: false });
    expect(unsaved.enablePalmRejectionForPen()).toBe(false);
  });

  it('防误触 off as an earlier version left it is kept: it may be what the user wanted', () => {
    // That version stored all of its preferences whenever one of them changed, here the pen width.
    const kv = new MemoryKV();
    const earlier = ['penWidth', 'penColor', 'eraserRadius', 'selectionMode', 'showDotGrid', 'showBlocks', 'useAiGroups', 'palmRejection'] as const;
    savePreferences(kv, { ...defaultPreferences(false), penWidth: 4.5 }, earlier);
    expect(kv.getItem(PREF_KEYS.palmRejection)).toBe('false');

    const store = open(kv);
    expect(store.enablePalmRejectionForPen()).toBe(false);
    expect(store.prefs.palmRejection).toBe(false);
    expect(store.toasts).toEqual([]);
    // 「恢复本页默认设置」 is the way back to deciding by the device and the pen.
    store.resetPrefs(PAGE_PREFERENCES.input);
    expect(store.enablePalmRejectionForPen()).toBe(true);
  });

  it('no setting is an edit of the document', async () => {
    vi.useFakeTimers();
    const storage = new MemoryStorage();
    const save = vi.spyOn(storage, 'save');
    const store = open(new MemoryKV(), storage);
    store.addStroke(line(0, 0, 100, 0), 2.6, BLACK);
    await vi.advanceTimersByTimeAsync(50);
    store.markFileSaved('a', null, '/tmp/a.sumink');
    await vi.advanceTimersByTimeAsync(50);
    save.mockClear();
    const before = { editSeq: store.editSeq, fileDirty: store.fileDirty, saveStatus: store.saveStatus, undo: store.history.canUndo, board: store.board, epoch: store.documentEpoch };

    const all: Partial<Preferences> = {
      penWidth: 4.5, penColor: BLUE, eraserRadius: 16, selectionMode: 'rectangle', palmRejection: true, pressureFeel: 'soft', penEraserTip: false, penBarrel: 'lasso',
      showDotGrid: false, gridStyle: 'squares', gridSpacing: 16, showBlocks: true, useAiGroups: true, pngScale: 3, pngPadding: 48, pngBackground: 'transparent',
      pdfPaper: 'a5', pdfLandscape: true, pdfMargin: 18, exportNotes: false, siblingMarkdown: false,
    };
    expect(Object.keys(all).sort()).toEqual(Object.keys(PREF_KEYS).sort());
    for (const [name, value] of Object.entries(all)) store.updatePrefs({ [name]: value });
    store.setToolOptions('eraser', { eraserRadius: 30 });
    store.resetPrefs(PAGE_PREFERENCES.input);
    store.resetPrefs(PAGE_PREFERENCES.canvas);
    store.resetPrefs(PAGE_PREFERENCES.document);
    await vi.advanceTimersByTimeAsync(2000);

    expect({ editSeq: store.editSeq, fileDirty: store.fileDirty, saveStatus: store.saveStatus, undo: store.history.canUndo, board: store.board, epoch: store.documentEpoch }).toEqual(before);
    expect(store.fileDirty).toBe(false);
    expect(save).not.toHaveBeenCalled();
  });

  it('a tool option from the toolbar also picks its tool, one from 设置 does not', () => {
    const store = open(new MemoryKV());
    store.updatePrefs({ eraserRadius: 16 });
    expect(store.tool).toBe('pen');
    store.setToolOptions('eraser', { eraserRadius: 30 });
    expect(store.tool).toBe('eraser');
    expect(store.prefs.eraserRadius).toBe(30);
  });
});
