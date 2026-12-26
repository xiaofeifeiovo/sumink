import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SavedFile } from '../platform/types';
import { copy } from '../ui/copy';
import { createFallbackEngine } from '../wasm/fallbackEngine';
import { clearBoard, createBoundBoard, createDiscardGuard, createQuitHandler, dropPaths, saveDocument } from './documentActions';
import { textDigest } from './hash';
import { defaultPreferences } from './preferences';
import { AppStore, type AutoSaveFileTarget } from './store';

const engine = createFallbackEngine();
const BLACK = { red: 0, green: 0, blue: 0, alpha: 255 };

afterEach(() => {
  vi.restoreAllMocks();
});

function setup() {
  const store = new AppStore({ engine, storage: null, initialPreferences: defaultPreferences(false), autosaveDelay: 5 });
  store.setViewportSize(1000, 800);
  const ink = (y: number) => store.addStroke([{ x: 10, y, pressure: 0.6 }, { x: 90, y, pressure: 0.6 }], 2.6, BLACK);
  return { store, ink };
}

/** A promise settled from outside: a dialog or disk write that takes its time. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

/** A dialog the test answers when it likes, as the Tauri app shows them. */
function dialog() {
  const asked: string[] = [];
  let answers: Array<ReturnType<typeof deferred<boolean>>> = [];
  return {
    asked,
    confirm: (message: string) => {
      asked.push(message);
      const answer = deferred<boolean>();
      answers.push(answer);
      return answer.promise;
    },
    answer: (yes: boolean) => {
      for (const a of answers) a.resolve(yes);
      answers = [];
    },
  };
}

describe('createDiscardGuard (before 新建 / 打开 / 拖入画板)', () => {
  it('gives the user’s answer, and asks only about work that is in no file', async () => {
    const { store, ink } = setup();
    const d = dialog();
    const guard = createDiscardGuard(store, d.confirm);
    expect(await guard()).toBe(true); // nothing on the board
    ink(10);
    for (const yes of [false, true]) {
      const deciding = guard();
      await tick();
      d.answer(yes);
      expect(await deciding).toBe(yes);
    }
    expect(d.asked).toEqual([copy.actions.confirmDiscardChanges, copy.actions.confirmDiscardChanges]);
    store.markFileSaved('a', null, '/w/a.sumink');
    expect(await guard()).toBe(true);
    expect(d.asked).toHaveLength(2);
  });

  it('writes a bound file first; only what could not be written is asked about', async () => {
    const { store, ink } = setup();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const d = dialog();
    const guard = createDiscardGuard(store, d.confirm);
    let full = false;
    store.setAutoSaveFile(async () => {
      if (full) throw new Error('disk full');
    });
    store.markFileSaved('a', null, '/w/a.sumink');
    ink(10);
    expect(await guard()).toBe(true);
    expect(d.asked).toEqual([]);
    full = true;
    ink(40);
    const deciding = guard();
    await tick(5);
    expect(d.asked).toHaveLength(1);
    d.answer(false);
    expect(await deciding).toBe(false);
  });

  it('stays taken while the question is open: a second ⌘N neither asks again nor gets through', async () => {
    const { store, ink } = setup();
    ink(10);
    const d = dialog();
    const guard = createDiscardGuard(store, d.confirm);
    const first = guard();
    await tick(5);
    expect(await guard()).toBe(false);
    await tick(5);
    expect(await guard()).toBe(false);
    expect(d.asked).toHaveLength(1);
    d.answer(true);
    expect(await first).toBe(true);
    // Free again afterwards, also when the question failed.
    const again = guard();
    await tick();
    d.answer(false);
    expect(await again).toBe(false);
    const failing = createDiscardGuard(store, () => Promise.reject(new Error('no window')));
    await expect(failing()).rejects.toThrow('no window');
    await expect(failing()).rejects.toThrow('no window');
  });
});

describe('clearBoard (清空画布)', () => {
  it('clears nothing until the user agreed', async () => {
    const { store, ink } = setup();
    ink(10);
    const d = dialog();
    const declined = clearBoard(store, d.confirm);
    await tick(5);
    expect(store.board.strokes).toHaveLength(1);
    d.answer(false);
    await declined;
    expect(store.board.strokes).toHaveLength(1);

    const agreed = clearBoard(store, d.confirm);
    await tick(5);
    expect(store.board.strokes).toHaveLength(1);
    d.answer(true);
    await agreed;
    expect(store.board.strokes).toHaveLength(0);
    expect(d.asked).toEqual([copy.actions.confirmClearBoard, copy.actions.confirmClearBoard]);
    store.undo();
    expect(store.board.strokes).toHaveLength(1);
  });

  it('never clears a board opened while the question was up', async () => {
    const { store, ink } = setup();
    ink(10);
    const d = dialog();
    const clearing = clearBoard(store, d.confirm);
    store.newBoard();
    ink(20);
    d.answer(true);
    await clearing;
    expect(store.board.strokes).toHaveLength(1);
  });
});

describe('saveDocument (保存 / 另存为)', () => {
  it('binds the document to the written file and remembers what is on disk', async () => {
    const { store, ink } = setup();
    ink(10);
    const contents: string[] = [];
    const saved = await saveDocument(store, { saveBoardFile: async (r) => (contents.push(r.content), { path: '/w/a.sumink', name: 'a.sumink' }) }, false);
    expect(saved).toEqual({ path: '/w/a.sumink', name: 'a.sumink' });
    expect(store).toMatchObject({ docName: 'a', filePath: '/w/a.sumink', fileDirty: false });
    expect(store.lastSyncedHash).toBe(textDigest(contents[0]));
  });

  it('strokes drawn while the dialog is up stay unsaved, and autosave writes them to the new file', async () => {
    const { store, ink } = setup();
    const written: AutoSaveFileTarget[] = [];
    store.setAutoSaveFile(async (target) => void written.push(target));
    ink(10);
    const dialog = deferred<SavedFile | null>();
    const saving = saveDocument(store, { saveBoardFile: () => dialog.promise }, false);
    await tick();
    ink(40);
    dialog.resolve({ path: '/w/a.sumink', name: 'a.sumink' });
    await saving;
    expect(store).toMatchObject({ filePath: '/w/a.sumink', fileDirty: true });
    await tick(20);
    await store.waitForAutosave();
    expect(written.at(-1)).toMatchObject({ path: '/w/a.sumink' });
    expect(JSON.parse(written.at(-1)!.content).strokes).toHaveLength(2);
    expect(store.fileDirty).toBe(false);
  });

  it('a file written for the previous document never binds the one opened meanwhile', async () => {
    const { store, ink } = setup();
    ink(10);
    const dialog = deferred<SavedFile | null>();
    const saving = saveDocument(store, { saveBoardFile: () => dialog.promise }, true);
    await tick();
    store.newBoard();
    ink(20);
    dialog.resolve({ path: '/w/old.sumink', name: 'old.sumink' });
    expect(await saving).toMatchObject({ path: '/w/old.sumink' }); // it was written
    expect(store).toMatchObject({ docName: null, filePath: null, fileDirty: true, lastSyncedHash: null });
  });

  it('cancelled or failed: nothing is bound and autosave goes on', async () => {
    const { store, ink } = setup();
    ink(10);
    const resume = vi.spyOn(store, 'scheduleAutosave');
    expect(await saveDocument(store, { saveBoardFile: async () => null }, true)).toBeNull();
    expect(resume).toHaveBeenCalledTimes(1);
    await expect(saveDocument(store, { saveBoardFile: () => Promise.reject(new Error('disk full')) }, true)).rejects.toThrow('disk full');
    expect(resume).toHaveBeenCalledTimes(2);
    expect(store).toMatchObject({ filePath: null, fileDirty: true });
  });
});

describe('createBoundBoard (新建到文件夹 / 从参考资料新建)', () => {
  const options = { suggestedDir: '/w', suggestedName: 'b', confirmDiscard: async () => true };

  it('opens the new, clean, bound board', async () => {
    const { store, ink } = setup();
    ink(10);
    const requests: unknown[] = [];
    const result = await createBoundBoard(store, { createBoardFile: async (r) => (requests.push(r), { path: '/w/b.sumink', name: 'b.sumink' }) }, options);
    expect(result).toEqual({ file: { path: '/w/b.sumink', name: 'b.sumink' }, opened: true });
    expect(requests).toEqual([{ suggestedDir: '/w', suggestedName: 'b', content: expect.stringContaining('"version"') }]);
    expect(store.board.strokes).toHaveLength(0);
    expect(store).toMatchObject({ docName: 'b', filePath: '/w/b.sumink', fileDirty: false });
    expect(store.lastSyncedHash).toBe(textDigest((requests[0] as { content: string }).content));
  });

  it('asks again before dropping strokes drawn while the dialog was up', async () => {
    const { store, ink } = setup();
    ink(10);
    const confirmDiscard = vi.fn(async () => false);
    const createBoardFile = async () => {
      ink(40);
      return { path: '/w/b.sumink', name: 'b.sumink' };
    };
    expect(await createBoundBoard(store, { createBoardFile }, { ...options, confirmDiscard })).toMatchObject({ opened: false });
    expect(confirmDiscard).toHaveBeenCalledTimes(1);
    expect(store.board.strokes).toHaveLength(2);
    expect(store.filePath).toBeNull();
    expect(await createBoundBoard(store, { createBoardFile }, options)).toMatchObject({ opened: true });
    expect(store.board.strokes).toHaveLength(0);
  });

  it('leaves a document opened meanwhile alone; cancelling changes nothing', async () => {
    const { store, ink } = setup();
    const other = engine.encodeSuminkJson({ strokes: [], images: [], labels: [], groups: [] }, undefined, {});
    const createBoardFile = async () => {
      store.loadJson(other, 'other', null, false, '/w/other.sumink');
      return { path: '/w/b.sumink', name: 'b.sumink' };
    };
    expect(await createBoundBoard(store, { createBoardFile }, options)).toMatchObject({ opened: false });
    expect(store).toMatchObject({ docName: 'other', filePath: '/w/other.sumink' });
    ink(10);
    expect(await createBoundBoard(store, { createBoardFile: async () => null }, options)).toBeNull();
    expect(store.board.strokes).toHaveLength(1);
  });
});

describe('dropPaths (files dropped on the window)', () => {
  function actions(opens: boolean) {
    const log: string[] = [];
    return {
      log,
      isImage: (p: string) => p.endsWith('.png'),
      openBoard: async (p: string) => (log.push(`open ${p}`), opens),
      insertImages: async (p: string[]) => void log.push(`images ${p.join(' ')}`),
      attachReferences: async (p: string[]) => void log.push(`refs ${p.join(' ')}`),
    };
  }

  it('opens the board first, then adds pictures and references to it', async () => {
    const a = actions(true);
    await dropPaths(['/1.png', '/a.sumink', '/r.pdf', '/folder'], a);
    expect(a.log).toEqual(['open /a.sumink', 'images /1.png', 'refs /r.pdf /folder']);
  });

  it('keeps the rest of the drop off the current board when the user declines to open the new one', async () => {
    const a = actions(false);
    await dropPaths(['/a.inkboard', '/1.png', '/r.pdf'], a);
    expect(a.log).toEqual(['open /a.inkboard']);
  });

  it('without a board everything goes to the current one', async () => {
    const a = actions(false);
    await dropPaths(['/1.png', '/r.pdf'], a);
    expect(a.log).toEqual(['images /1.png', 'refs /r.pdf']);
  });
});

describe('createQuitHandler (before-quit)', () => {
  it('reports ready only after every flush finished; repeated events share one run', async () => {
    const log: string[] = [];
    const disk = deferred<void>();
    const quit = createQuitHandler(
      [() => disk.promise.then(() => log.push('board')), async () => log.push('secrets')],
      async () => void log.push('ready'),
    );
    const first = quit();
    const second = quit();
    await tick();
    expect(log).toEqual(['secrets']);
    disk.resolve();
    await Promise.all([first, second]);
    expect(log).toEqual(['secrets', 'board', 'ready']);
    await quit(); // the user cancelled the quit and quits again later
    expect(log.filter((l) => l === 'ready')).toHaveLength(2);
  });

  it('a failed flush (even a synchronous throw) never keeps the app open', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const ready = vi.fn(async () => undefined);
    await createQuitHandler(
      [
        () => {
          throw new Error('sync');
        },
        () => Promise.reject(new Error('disk full')),
      ],
      ready,
    )();
    expect(ready).toHaveBeenCalledTimes(1);
    await expect(createQuitHandler([], () => Promise.reject(new Error('gone')))()).resolves.toBeUndefined();
  });
});
