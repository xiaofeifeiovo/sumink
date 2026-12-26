/**
 * Document workflows that wait for dialogs, disk writes or the app shell. The canvas stays usable
 * meanwhile, so each one checks afterwards that it still acts on the document it started with.
 * Framework-free (the React app only wires them up), so they can be tested without a DOM.
 */
import { fileNameOfPath, type PlatformAdapter, type SavedFile } from '../platform/types';
import { copy } from '../ui/copy';
import { emptyBoard } from './board';
import { baseName, isBoardFileName, type FileHandleLike } from './fileIO';
import { textDigest } from './hash';
import type { AppStore } from './store';

const handleOf = (saved: SavedFile): FileHandleLike | null => (saved.handle as FileHandleLike | undefined) ?? null;

/** Asks before something is lost (`ui/confirmAction.ts`); the answer may take its time. */
export type Confirm = (message: string) => Promise<boolean>;

/**
 * The question before the document is replaced (新建 / 打开 / 拖入画板 / 从系统打开): a bound file first gets
 * its pending edits written; whatever is still not in a file (unbound draft, failed write) asks
 * before it is dropped, since that cannot be undone, unlike 清空画布. Resolves false when the user
 * declines, or while another replacement is still deciding (rapid ⌘N ⌘N), which lasts until its
 * question is answered.
 */
export function createDiscardGuard(store: AppStore, confirm: Confirm): () => Promise<boolean> {
  let deciding = false;
  return async () => {
    if (deciding) return false;
    deciding = true;
    try {
      if (store.hasBoundFile && (store.fileDirty || store.saveStatus !== 'saved')) await store.flushAutosave();
      const snap = store.snapshot();
      const empty = !snap.hasExportableContent && !snap.hasContext && snap.askCount === 0;
      if (empty || !store.fileDirty) return true;
      return await confirm(copy.actions.confirmDiscardChanges); // without `await`, `finally` would not wait
    } finally {
      deciding = false;
    }
  };
}

/** 清空画布. A board opened while the question was up is not the one the user agreed to clear. */
export async function clearBoard(store: AppStore, confirm: Confirm): Promise<void> {
  const serial = store.documentSerial;
  if ((await confirm(copy.actions.confirmClearBoard)) && store.documentSerial === serial) store.clearBoard();
}

/** Edits that a cancelled or failed manual save left waiting go back to autosave. */
function resumeAutosave(store: AppStore): void {
  if (store.fileDirty || store.saveStatus !== 'saved') store.scheduleAutosave();
}

/**
 * 保存 / 另存为. The document is bound to the written file only if it is still the open one, and
 * stays dirty when it was edited during the dialog or the write. Null when cancelled; rejects when
 * the file can't be written.
 */
export async function saveDocument(
  store: AppStore,
  adapter: Pick<PlatformAdapter, 'saveBoardFile'>,
  saveAs: boolean,
): Promise<SavedFile | null> {
  // Never race an autosave writing the same file: drop the debounced pass, finish the running one.
  await store.waitForAutosave();
  try {
    const expectedSerial = store.documentSerial;
    const expectedEditSeq = store.editSeq;
    const content = store.serialize();
    const saved = await adapter.saveBoardFile({
      path: store.filePath,
      handle: store.fileHandle,
      suggestedName: store.docName ?? copy.app.untitledBoard,
      content,
      saveAs,
    });
    if (!saved) {
      resumeAutosave(store);
      return null;
    }
    store.markFileSaved(baseName(saved.name), handleOf(saved), saved.path || null, {
      expectedSerial,
      expectedEditSeq,
      syncedHash: textDigest(content),
    });
    return saved;
  } catch (error) {
    resumeAutosave(store);
    throw error;
  }
}

/**
 * Writes a blank board where the user picks and opens it. `opened` is false when the file was
 * created but the open document must stay: another one was opened while the dialog was up, or this
 * one got new edits the user does not want to drop. Null when cancelled.
 */
export async function createBoundBoard(
  store: AppStore,
  adapter: Pick<PlatformAdapter, 'createBoardFile'>,
  options: { suggestedDir: string | null; suggestedName: string; confirmDiscard: () => Promise<boolean> },
): Promise<{ file: SavedFile; opened: boolean } | null> {
  const serial = store.documentSerial;
  const editSeq = store.editSeq;
  const content = store.engine.encodeSuminkJson(emptyBoard(), undefined, {});
  const file = await adapter.createBoardFile({ suggestedDir: options.suggestedDir, suggestedName: options.suggestedName, content });
  if (!file) return null;
  if (store.editSeq !== editSeq && store.documentSerial === serial && !(await options.confirmDiscard())) return { file, opened: false };
  if (store.documentSerial !== serial) return { file, opened: false };
  store.newBoard();
  store.markFileSaved(baseName(file.name), handleOf(file), file.path || null, { syncedHash: textDigest(content) });
  return { file, opened: true };
}

/**
 * Files dropped on the desktop window: a board opens first, pictures and references then join it.
 * When the board does not open (the user keeps the current one, or it can't be read), the rest of
 * the drop was not meant for the board on screen and is ignored.
 */
export async function dropPaths(
  paths: readonly string[],
  actions: {
    isImage(path: string): boolean;
    openBoard(path: string): Promise<boolean>;
    insertImages(paths: string[]): Promise<void>;
    attachReferences(paths: string[]): Promise<void>;
  },
): Promise<void> {
  const board = paths.find((p) => isBoardFileName(fileNameOfPath(p)));
  if (board && !(await actions.openBoard(board))) return;
  const images = paths.filter((p) => p !== board && actions.isImage(p));
  if (images.length) await actions.insertImages(images);
  const rest = paths.filter((p) => p !== board && !images.includes(p));
  if (rest.length) await actions.attachReferences(rest);
}

/**
 * Handler of the desktop's `before-quit` event: writes what is pending, then always reports ready
 * (a failed write must not keep the app open). Repeated events while it runs share one flush.
 */
export function createQuitHandler(flushes: Array<() => Promise<unknown>>, confirmReady: () => Promise<void>): () => Promise<void> {
  let running: Promise<void> | null = null;
  const run = async () => {
    try {
      const results = await Promise.allSettled(flushes.map(async (flush) => flush()));
      for (const r of results) if (r.status === 'rejected') console.warn('[sumink] flush before quit failed', r.reason);
    } finally {
      await confirmReady().catch(() => undefined);
    }
  };
  return () =>
    (running ??= run().finally(() => {
      running = null;
    }));
}
