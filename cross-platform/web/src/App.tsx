import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { InkEngineApi, Point, Rect } from './wasm/contract';
import type { EngineKind } from './wasm/engine';
import { StrokePathCache } from './wasm/path2d';
import { AppStore } from './model/store';
import { emptyBoard } from './model/board';
import { browserStorage } from './model/preferences';
import { createDocumentStorage } from './model/storage';
import { baseName, isBoardFileName, pickFilesWithInput, writeBoardToHandle, type FileHandleLike } from './model/fileIO';
import {
  WEB_PLATFORM_INFO,
  fileNameOfPath,
  platform,
  referenceKindOfName,
  type MenuAction,
  type NativeDropEvent,
  type PlatformAdapter,
  type PlatformInfo,
  type ReferenceScanResult,
} from './platform';
import { importWebReferenceFiles } from './platform/webReferences';
import { createReferenceCache, type ReferenceByteCache } from './platform/referenceCache';
import { CanvasStage, type CanvasServices, type StageCommands } from './canvas/CanvasStage';
import { ImageCache } from './canvas/imageCache';
import { isImageFile, prepareImage } from './canvas/imageImport';
import { renderBoardPng } from './canvas/exportPng';
import { AppMenu, type AppActions } from './ui/AppMenu';
import { AiController } from './ai/controller';
import { suggestBoardNameFromRef } from './ai/referenceStore';
import { deriveAskGeometry, rectFromTuple } from './model/board';
import { AiMenu } from './ui/AiMenu';
import { AskComposer, type ComposerRequest } from './ui/AskComposer';
import { AskHistoryPanel } from './ui/AskHistoryPanel';
import { AskLayer } from './ui/AskLayer';
import { AskPopover, type CitationTarget } from './ui/AskPopover';
import { AutoCheckButton } from './ui/AutoCheckMenu';
import { AutoCheckPopover } from './ui/AutoCheckPopover';
import { DocumentDialog } from './ui/DocumentDialog';
import { LatexPreviewPopover } from './ui/LatexPreviewPopover';
import { NewFromReferenceDialog } from './ui/NewFromReferenceDialog';
import { NotesLayer } from './ui/NotesLayer';
import { ReferenceCapsule } from './ui/ReferenceCapsule';
import { ReferencePanel, lineAnchor } from './ui/ReferencePanel';
import { SettingsDialog } from './ui/SettingsDialog';
import { StatusBanner } from './ui/StatusBanner';
import { ShortcutsDialog } from './ui/ShortcutsDialog';
import { StatusBar } from './ui/StatusBar';
import { Toasts } from './ui/Toasts';
import { Toolbar } from './ui/Toolbar';
import { copy } from './ui/copy';
import { useAskManager, useReferences } from './ui/useAi';
import { useStore } from './ui/useStore';

interface LaunchParams {
  files: FileHandleLike[];
}
interface LaunchQueue {
  setConsumer(consumer: (params: LaunchParams) => void): void;
}

export function createAppStore(engine: InkEngineApi, kind: EngineKind): AppStore {
  return new AppStore({ engine, engineKind: kind, storage: createDocumentStorage(), prefsStorage: browserStorage() });
}

/**
 * Canvas services and the AI controller, one set per store. Kept outside React state so StrictMode's
 * double render / effect passes never create a second controller hooked into the store.
 */
const runtimes = new WeakMap<AppStore, { services: CanvasServices; ai: AiController }>();
function runtimeFor(store: AppStore, engine: InkEngineApi, adapter: PlatformAdapter, info: PlatformInfo) {
  let runtime = runtimes.get(store);
  if (!runtime) {
    const services: CanvasServices = { paths: new StrokePathCache(engine), images: new ImageCache() };
    const ai = new AiController({ store, images: services.images, storage: browserStorage(), platform: adapter, platformInfo: info });
    runtime = { services, ai };
    runtimes.set(store, runtime);
  }
  return runtime;
}

const errorText = (error: unknown) => String(error instanceof Error ? error.message : error);

/** Below this window width the reference panel slides over the canvas instead of splitting it. */
export const NARROW_LAYOUT = 820;
/** Split view limits (CSS px). */
export const PANEL_MIN = 280;
export const CANVAS_MIN = 360;
const HANDLE_WIDTH = 8;

/** The panel width actually used: saved (or ~36 %), kept between the panel and canvas minimums. */
export function clampPanelWidth(width: number | undefined, windowWidth: number): number {
  const max = Math.max(PANEL_MIN, windowWidth - CANVAS_MIN - HANDLE_WIDTH);
  const wanted = width ?? Math.round(windowWidth * 0.36);
  return Math.round(Math.min(max, Math.max(PANEL_MIN, wanted)));
}

let webReferenceCache: ReferenceByteCache | null = null;

/** Folder part of a desktop path ("/a/b/c.pdf" → "/a/b"). */
const IMAGE_MIME_BY_EXT: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  heic: 'image/heic',
  heif: 'image/heif',
  bmp: 'image/bmp',
  avif: 'image/avif',
  tif: 'image/tiff',
  tiff: 'image/tiff',
};

/** MIME of a dropped picture path by extension (`null` when not a picture). */
export function imageMimeOfPath(path: string): string | null {
  const ext = /\.([^./\\]+)$/.exec(path)?.[1]?.toLowerCase();
  return (ext && IMAGE_MIME_BY_EXT[ext]) || null;
}

function dirOf(path: string): string {
  const i = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  return i > 0 ? path.slice(0, i) : path;
}

export function App({ store, engine, platformInfo = WEB_PLATFORM_INFO }: { store: AppStore; engine: InkEngineApi; platformInfo?: PlatformInfo }) {
  const ui = useStore(store);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [composer, setComposer] = useState<ComposerRequest | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [newRefOpen, setNewRefOpen] = useState(false);
  const [flashAskId, setFlashAskId] = useState<string | null>(null);
  const [windowWidth, setWindowWidth] = useState(() => (typeof window === 'undefined' ? 1280 : window.innerWidth));
  const [dragWidth, setDragWidth] = useState<number | null>(null);
  const [nativeDrop, setNativeDrop] = useState(false);
  const workspaceRef = useRef<HTMLDivElement>(null);
  const adapter = platform();
  const { services, ai } = runtimeFor(store, engine, adapter, platformInfo);
  const refs = useReferences(ai);
  const askSnapshot = useAskManager(ai);
  const desktop = platformInfo.runtime === 'tauri' && !platformInfo.isMobile;

  // MARK: Split view

  useEffect(() => {
    const onResize = () => setWindowWidth(window.innerWidth);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  const narrow = windowWidth < NARROW_LAYOUT;
  const panelOpen = refs.panelOpen;
  const panelSide = refs.panelSide;
  const panelWidth = dragWidth ?? clampPanelWidth(refs.panelWidth, windowWidth);
  const layoutKey = `${panelOpen && !narrow}:${panelSide}:${panelOpen && !narrow ? panelWidth : 0}`;

  const togglePanel = useCallback((open?: boolean) => ai.setReferencePanelState({ open: open ?? !ai.references.panelOpen }), [ai]);

  const startPanelResize = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    e.preventDefault();
    const handle = e.currentTarget;
    try {
      handle.setPointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    const startX = e.clientX;
    const startWidth = panelWidth;
    const sign = panelSide === 'left' ? 1 : -1;
    let latest = startWidth;
    const move = (ev: PointerEvent) => {
      if (ev.pointerId !== e.pointerId) return;
      latest = clampPanelWidth(startWidth + sign * (ev.clientX - startX), window.innerWidth);
      setDragWidth(latest);
    };
    const up = (ev: PointerEvent) => {
      if (ev.pointerId !== e.pointerId) return;
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', up);
      handle.removeEventListener('pointercancel', up);
      setDragWidth(null);
      if (latest !== startWidth) ai.setReferencePanelState({ width: latest });
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up);
    handle.addEventListener('pointercancel', up);
  };

  // MARK: Documents

  // Autosave writes edits back into the bound file (desktop path / writable File System Access
  // handle) — never through a dialog or a download.
  useEffect(() => {
    store.setAutoSaveFile(async (target) => {
      if (platformInfo.supportsNativeFiles && target.path) {
        const saved = await adapter.saveBoardFile({
          path: target.path,
          handle: null,
          suggestedName: target.suggestedName,
          content: target.content,
          saveAs: false,
        });
        if (!saved) throw new Error(copy.status.unsavedChanges);
        return;
      }
      if (!platformInfo.supportsNativeFiles && target.handle?.createWritable) {
        await writeBoardToHandle(target.content, target.handle);
        return;
      }
      throw new Error(copy.status.unsavedChanges);
    });
    return () => store.setAutoSaveFile(null);
  }, [store, adapter, platformInfo.supportsNativeFiles]);

  /** True while a 新建 / 打开 is deciding whether the current board may be replaced. */
  const discarding = useRef(false);

  /**
   * Replacing the document (新建 / 打开 / 拖入画板): a bound file first gets its pending edits
   * written; whatever is still not in a file (unbound draft, failed write) asks before it is
   * dropped — that cannot be undone, unlike 清空画布. Resolves false when the user declines or
   * another replacement is already deciding (rapid ⌘N ⌘N).
   */
  const confirmDiscard = useCallback(async (): Promise<boolean> => {
    if (discarding.current) return false;
    discarding.current = true;
    try {
      if (store.hasBoundFile && (store.fileDirty || store.saveStatus !== 'saved')) await store.flushAutosave();
      const snap = store.snapshot();
      const empty = !snap.hasExportableContent && !snap.hasContext && snap.askCount === 0;
      if (empty || !store.fileDirty) return true;
      return window.confirm(copy.actions.confirmDiscardChanges);
    } finally {
      discarding.current = false;
    }
  }, [store]);

  const loadText = useCallback(
    (text: string, fileName: string, handle: FileHandleLike | null, path: string | null = null) => {
      try {
        const { hasAutoCheck } = store.loadJson(text, baseName(fileName), handle, false, path);
        store.scheduleAutosave();
        store.fitContent();
        store.toast(copy.toasts.openedFile(fileName), 'success');
        if (hasAutoCheck) store.toast(copy.toasts.autoCheckPreservedHint, 'info', 4200);
        return true;
      } catch (error) {
        console.error('[sumink] open failed', error);
        store.toast(copy.toasts.invalidFile, 'error');
        return false;
      }
    },
    [store],
  );

  /** Desktop: a `.sumink` (or legacy `.inkboard`) opened from Finder / Explorer (double-click, 打开方式, drag onto the icon). */
  const openPath = useCallback(
    async (path: string) => {
      if (!(await confirmDiscard())) return;
      try {
        const file = await adapter.readBoardPath(path);
        loadText(file.content, file.name, null, file.path || path);
      } catch (error) {
        console.error('[sumink] open path failed', error);
        store.toast(copy.toasts.invalidFile, 'error');
      }
    },
    [adapter, store, confirmDiscard, loadText],
  );

  const insertImageFiles = useCallback(
    async (files: File[], center?: Point) => {
      const prepared = (await Promise.all(files.map((f) => prepareImage(f)))).filter((p) => p !== null);
      const count = store.insertImages(prepared, center);
      if (count > 0) store.toast(copy.toasts.insertedImages(count), 'success');
      else store.toast(copy.toasts.invalidImage, 'error');
    },
    [store],
  );

  /** Browser files (dropped or picked) → cached reference copies attached to the board. */
  const attachWebReferenceFiles = useCallback(
    async (files: File[]) => {
      if (files.length === 0) return;
      let scan: ReferenceScanResult;
      try {
        scan = await importWebReferenceFiles(
          files.map((file) => ({ file })),
          (webReferenceCache ??= createReferenceCache()),
        );
      } catch (error) {
        store.toast(copy.reference.toasts.readFailed(files[0].name, errorText(error).split('\n')[0]), 'error');
        return;
      }
      if (scan.files.length === 0) return;
      const added = await ai.attachReferenceFiles(scan);
      if (added.length > 0) {
        ai.setReferenceActiveView(added[0].id, added[0].kind === 'pdf' ? 1 : undefined);
        togglePanel(true);
      }
    },
    [ai, store, togglePanel],
  );

  /**
   * Files dropped anywhere (canvas, capsule, panel): a board opens, pictures land at `center`,
   * PDF / MD / TXT are attached as references — a mixed drop is split by type.
   */
  const dropFiles = useCallback(
    async (files: File[], center?: Point) => {
      const board = files.find((f) => isBoardFileName(f.name));
      if (board) {
        if (!(await confirmDiscard())) return;
        if (!loadText(await board.text(), board.name, null)) return;
      }
      const images = files.filter(isImageFile);
      const references = files.filter((f) => !isBoardFileName(f.name) && referenceKindOfName(f.name));
      if (images.length) await insertImageFiles(images, center);
      if (references.length) await attachWebReferenceFiles(references);
    },
    [confirmDiscard, loadText, insertImageFiles, attachWebReferenceFiles],
  );

  /** A blank `.sumink` written at once to a folder the user picks (in-memory board bound to it). */
  const newInFolder = useCallback(async () => {
    if (!(await confirmDiscard())) return;
    try {
      const content = store.engine.encodeSuminkJson(emptyBoard(), undefined, {});
      const saved = await adapter.createBoardFile({
        suggestedDir: store.filePath ? dirOf(store.filePath) : null,
        suggestedName: `${copy.app.untitledBoard}.sumink`,
        content,
      });
      if (!saved) return;
      store.newBoard();
      store.markFileSaved(baseName(saved.name), (saved.handle as FileHandleLike | undefined) ?? null, saved.path || null);
      store.toast(copy.toasts.savedFile(saved.name), 'success');
    } catch (error) {
      console.error('[sumink] new in folder failed', error);
      store.toast(errorText(error), 'error');
    }
  }, [adapter, store, confirmDiscard]);

  /**
   * 基于参考资料新建: a board named after the material (`paper.sumink` / `<folder>.sumink`) with it
   * attached. Desktop writes the file next to the material at once; the browser keeps the board in
   * its offline storage (the material's copies in IndexedDB).
   */
  const newFromReference = useCallback(
    async (mode: 'files' | 'folder') => {
      try {
        let attach: () => Promise<unknown>;
        let refName: string;
        let refDir: string | null = null;
        if (mode === 'files') {
          const scan = await adapter.pickReferenceFiles();
          if (scan.files.length === 0) return;
          const first = scan.files[0];
          const parent = first.path ? dirOf(first.path) : '';
          refName = scan.files.length === 1 || !parent ? first.name : fileNameOfPath(parent);
          refDir = parent || null;
          attach = () => ai.attachReferenceFiles(scan);
        } else {
          const folder = await adapter.pickReferenceFolder();
          if (!folder) return;
          refName = folder.name;
          refDir = folder.path ? dirOf(folder.path) : null;
          attach = () => ai.attachReferenceFolder(folder);
        }
        if (!(await confirmDiscard())) return;
        const name = suggestBoardNameFromRef(refName);
        if (platformInfo.supportsNativeFiles) {
          const saved = await adapter.createBoardFile({
            suggestedDir: refDir,
            suggestedName: name,
            content: store.engine.encodeSuminkJson(emptyBoard(), undefined, {}),
          });
          if (!saved) return;
          store.newBoard();
          store.markFileSaved(baseName(saved.name), null, saved.path || null);
          await attach();
          // Write the attached context into the new file at once (after any autosave in flight).
          await store.waitForAutosave();
          const again = await adapter.saveBoardFile({ path: store.filePath, handle: null, suggestedName: saved.name, content: store.serialize(), saveAs: false });
          if (again) store.markFileSaved(baseName(again.name), null, again.path || null);
          store.toast(copy.reference.toasts.createdFromRef(saved.name), 'success');
        } else {
          store.newBoard();
          store.markFileSaved(baseName(name), null, null);
          await attach();
          store.toast(copy.reference.toasts.createdFromRef(name), 'success');
        }
        const first = ai.references.items[0];
        if (first) ai.setReferenceActiveView(first.id, first.kind === 'pdf' ? 1 : undefined);
        togglePanel(true);
      } catch (error) {
        console.error('[sumink] new from reference failed', error);
        if (store.fileDirty || store.saveStatus !== 'saved') store.scheduleAutosave();
        store.toast(errorText(error), 'error');
      }
    },
    [adapter, ai, store, platformInfo.supportsNativeFiles, confirmDiscard, togglePanel],
  );

  const actions = useMemo<AppActions>(
    () => ({
      newBoard: async () => {
        if (await confirmDiscard()) store.newBoard();
      },
      newInFolder: () => void newInFolder(),
      newFromReference: () => setNewRefOpen(true),
      openFile: async () => {
        if (!(await confirmDiscard())) return;
        try {
          const file = await adapter.openBoardFile();
          if (file) loadText(file.content, file.name, (file.handle as FileHandleLike | undefined) ?? null, file.path || null);
        } catch (error) {
          console.error('[sumink] open failed', error);
          store.toast(copy.toasts.invalidFile, 'error');
        }
      },
      saveFile: async (saveAs: boolean) => {
        // Never race an autosave writing the same file: drop the debounced pass, finish the running one.
        await store.waitForAutosave();
        try {
          const result = await adapter.saveBoardFile({
            path: store.filePath,
            handle: store.fileHandle,
            suggestedName: store.docName ?? copy.app.untitledBoard,
            content: store.serialize(),
            saveAs,
          });
          if (!result) {
            if (store.fileDirty || store.saveStatus !== 'saved') store.scheduleAutosave();
            return;
          }
          store.markFileSaved(baseName(result.name), (result.handle as FileHandleLike | undefined) ?? null, result.path || null);
          store.toast(copy.toasts.savedFile(result.name), 'success');
        } catch (error) {
          console.error('[sumink] save failed', error);
          if (store.fileDirty || store.saveStatus !== 'saved') store.scheduleAutosave();
          store.toast(errorText(error), 'error');
        }
      },
      exportPng: async () => {
        if (!store.snapshot().hasExportableContent) {
          store.toast(copy.toasts.emptyExport, 'error');
          return;
        }
        let fellBack = false;
        const blob = await renderBoardPng(store.board, services.paths, services.images, {
          selection: store.selection,
          notes: store.notes,
          engine,
          onNoteFallback: () => (fellBack = true),
        });
        if (!blob) {
          store.toast(copy.toasts.emptyExport, 'error');
          return;
        }
        if (fellBack) store.toast(copy.ask.pinnedNote.fallbackRasterNotice, 'info', 4200);
        try {
          const saved = await adapter.saveBinaryFile({
            suggestedName: `${store.docName ?? copy.app.untitledBoard}.png`,
            filterName: 'PNG',
            extensions: ['png'],
            bytes: new Uint8Array(await blob.arrayBuffer()),
            mimeType: 'image/png',
          });
          if (saved) store.toast(copy.toasts.exportedPng, 'success');
        } catch (error) {
          store.toast(errorText(error), 'error');
        }
      },
      exportPdf: async () => {
        if (!store.snapshot().hasExportableContent) {
          store.toast(copy.toasts.emptyExport, 'error');
          return;
        }
        const name = store.docName ?? copy.app.untitledBoard;
        // Pinned notes become temporary overlay pictures (drawn above the ink, never saved).
        let overlayImages: Awaited<ReturnType<AiController['preparePinnedNotesForExport']>> = [];
        try {
          overlayImages = await ai.preparePinnedNotesForExport();
        } catch (error) {
          console.warn('[sumink] note rasterization failed', error);
        }
        const options = { title: name, ...(overlayImages.length ? { overlayImages } : {}) };
        let bytes: Uint8Array | null = null;
        // Desktop: the native Rust exporter; the WASM / TS engine everywhere else (and as fallback).
        if (platformInfo.supportsNativeFiles) {
          try {
            bytes = await adapter.exportPdfNative(store.serialize(), options);
          } catch (error) {
            console.warn('[sumink] native PDF export failed, using the engine', error);
          }
        }
        if (!bytes) {
          try {
            bytes = engine.exportPdf(store.board, options);
          } catch (error) {
            console.error('[sumink] PDF export failed', error);
          }
        }
        if (!bytes) {
          store.toast(copy.toasts.emptyExport, 'error');
          return;
        }
        try {
          const saved = await adapter.saveBinaryFile({ suggestedName: `${name}.pdf`, filterName: 'PDF', extensions: ['pdf'], bytes, mimeType: 'application/pdf' });
          if (saved) store.toast(copy.toasts.exportedPdf, 'success');
        } catch (error) {
          store.toast(errorText(error), 'error');
        }
      },
      openSettings: () => ai.openSettings(),
      insertImage: async () => {
        const files = await pickFilesWithInput('image/*', true);
        if (files.length > 0) void insertImageFiles(files);
      },
      clearBoard: () => {
        if (window.confirm(copy.actions.confirmClearBoard)) store.clearBoard();
      },
      showShortcuts: () => setShortcutsOpen(true),
    }),
    [store, engine, ai, services, adapter, platformInfo, confirmDiscard, loadText, insertImageFiles, newInFolder],
  );

  // MARK: 局部提问

  /** Q / ⌘K / ✦ 提问: the question box on the selection (no selection: lasso + hint). */
  const openComposer = useCallback(() => {
    if (store.selection.size === 0) {
      store.setTool('lasso');
      store.toast(copy.ask.toasts.noSelectionAsk, 'info');
      return;
    }
    setComposer({ kind: 'selection' });
  }, [store]);
  const closeComposer = useCallback(() => setComposer(null), []);

  /** 问答记录 → 定位 / a note's 定位原墨迹: centre the ink, pulse its frame, open the answer. */
  const locateAsk = useCallback(
    (askId: string) => {
      const ask = store.ask(askId);
      if (!ask) return;
      const geometry = deriveAskGeometry(store.board, ask);
      if (geometry.bounds) {
        const visible = store.visibleRect();
        const b = geometry.bounds;
        store.setViewport({ ...store.viewport, x: b.x + b.width / 2 - visible.width / 2, y: b.y + b.height / 2 - visible.height / 2 });
        setFlashAskId(askId);
      } else {
        store.reveal(rectFromTuple(ask.lastCompleteBounds));
      }
      ai.askManager.setOpenAsk(askId);
    },
    [ai, store],
  );
  useEffect(() => {
    if (!flashAskId) return;
    const t = setTimeout(() => setFlashAskId(null), 2200);
    return () => clearTimeout(t);
  }, [flashAskId]);

  /** A citation in an answer: show that page / section in the reader. */
  const openCitation = useCallback(
    (target: CitationTarget) => {
      const item = ai.referenceStore.item(target.refId);
      if (!item) return;
      let anchor: string | undefined;
      let page = target.page;
      if (page == null && target.section) {
        const needle = target.section.trim().toLowerCase();
        const hit = item.outline?.find((o) => o.title.toLowerCase().includes(needle));
        if (hit?.page != null) page = hit.page;
        else if (hit?.line != null) anchor = lineAnchor(hit.line);
      }
      ai.setReferenceActiveView(item.id, item.kind === 'pdf' ? page ?? 1 : undefined, anchor);
      togglePanel(true);
    },
    [ai, togglePanel],
  );

  // Anything floating that owns the keyboard (Q stays a letter there).
  const overlayOpenRef = useRef(false);
  overlayOpenRef.current = composer !== null || historyOpen || newRefOpen || askSnapshot.openAskId !== null || askSnapshot.latexPreview !== null;

  const commands = useMemo<StageCommands>(
    () => ({
      openFile: () => void actions.openFile(),
      saveFile: (saveAs: boolean) => void actions.saveFile(saveAs),
      exportPng: () => void actions.exportPng(),
      exportPdf: () => void actions.exportPdf(),
      convertSelectionLatex: () => void ai.convertSelectionLatex(),
      askSelection: () => openComposer(),
      // ⌘N / ⇧⌘N only where the browser does not own them.
      ...(desktop ? { newBoard: () => actions.newBoard(), newFromReference: () => setNewRefOpen(true) } : {}),
      isOverlayOpen: () => overlayOpenRef.current,
      checkLatest: () => void ai.checkLatest(),
      openSettings: () => ai.openSettings(),
      insertImageFiles: (files: File[], center?: Point) => void insertImageFiles(files, center),
      showShortcuts: () => setShortcutsOpen(true),
      dropFiles: (files: File[], center: Point) => void dropFiles(files, center),
    }),
    [actions, ai, desktop, openComposer, insertImageFiles, dropFiles],
  );

  // Installed PWA: files opened from the OS (manifest `file_handlers`).
  useEffect(() => {
    const queue = (window as unknown as { launchQueue?: LaunchQueue }).launchQueue;
    queue?.setConsumer(async ({ files }) => {
      const handle = files[0];
      if (!handle) return;
      const file = await handle.getFile();
      loadText(await file.text(), file.name, handle);
    });
  }, [loadText]);

  // Desktop: native menu commands and files opened from the OS (while running, or at launch).
  const menuRef = useRef<(action: MenuAction) => void>(() => undefined);
  menuRef.current = (action: MenuAction) => {
    switch (action) {
      case 'new':
        return actions.newBoard();
      case 'new-in-folder':
        return actions.newInFolder();
      case 'new-from-reference':
        return setNewRefOpen(true);
      case 'open':
        return void actions.openFile();
      case 'save':
        return void actions.saveFile(false);
      case 'save-as':
        return void actions.saveFile(true);
      case 'export-png':
        return void actions.exportPng();
      case 'export-pdf':
        return void actions.exportPdf();
      case 'settings':
        return ai.openSettings();
      case 'toggle-grid':
        return store.updatePrefs({ showDotGrid: !store.prefs.showDotGrid });
      case 'toggle-blocks':
        return store.updatePrefs({ showBlocks: !store.prefs.showBlocks });
      case 'toggle-reference-panel':
        return togglePanel();
      case 'formula':
        return void ai.convertSelectionLatex();
      case 'ask-selection':
        return openComposer();
      case 'ask-history':
        return setHistoryOpen(true);
      case 'document':
        return void ai.convertDocument();
      case 'segment':
        return ai.recognizeBlocks();
      case 'toggle-autocheck':
        return ai.toggleAutoCheck();
      case 'shortcuts':
        return setShortcutsOpen(true);
    }
  };
  const openPathRef = useRef(openPath);
  openPathRef.current = openPath;
  useEffect(() => {
    if (platformInfo.runtime !== 'tauri') return;
    const off = adapter.subscribeEvents({
      openFile: (path) => void openPathRef.current(path),
      menuAction: (action) => menuRef.current(action),
    });
    let alive = true;
    adapter.takePendingOpenFiles().then(
      (paths) => {
        if (alive && paths.length > 0) void openPathRef.current(paths[paths.length - 1]);
      },
      (error) => console.warn('[sumink] take_pending_open_files failed', error),
    );
    return () => {
      alive = false;
      off();
    };
  }, [adapter, platformInfo.runtime]);

  // Desktop: native drag-and-drop (real paths). The drop point decides: the capsule / reader panel
  // attach references; the canvas opens boards and attaches PDF / MD / TXT / folders too.
  const nativeDropRef = useRef<(event: NativeDropEvent) => void>(() => undefined);
  /** Window CSS point → canvas point when it lies on the stage; `undefined` → viewport centre. */
  const nativeDropCenter = (position: { x: number; y: number }): Point | undefined => {
    const rect = document.querySelector('.stage')?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return undefined;
    const x = position.x - rect.left;
    const y = position.y - rect.top;
    if (!(x >= 0 && y >= 0 && x <= rect.width && y <= rect.height)) return undefined;
    return store.screenToCanvas({ x, y });
  };
  nativeDropRef.current = (event: NativeDropEvent) => {
    if (event.type === 'enter' || event.type === 'over') {
      setNativeDrop(true);
      return;
    }
    setNativeDrop(false);
    if (event.type !== 'drop' || event.paths.length === 0) return;
    void (async () => {
      const paths = event.paths;
      const board = paths.find((p) => isBoardFileName(fileNameOfPath(p)));
      if (board) await openPathRef.current(board);
      const images = paths.filter((p) => p !== board && imageMimeOfPath(p));
      if (images.length) {
        const files: File[] = [];
        for (const path of images) {
          try {
            const bytes = await adapter.readImageBytes(path);
            files.push(new File([bytes as BlobPart], fileNameOfPath(path), { type: imageMimeOfPath(path)! }));
          } catch (error) {
            console.warn('[sumink] read dropped image failed', path, error);
          }
        }
        if (files.length) await insertImageFiles(files, nativeDropCenter(event.position));
        else store.toast(copy.toasts.invalidImage, 'error');
      }
      const rest = paths.filter((p) => p !== board && !images.includes(p));
      if (rest.length === 0) return;
      try {
        const added = await ai.referenceStore.attachPaths(rest);
        if (added.length > 0) {
          store.toast(copy.reference.toasts.attached(added.length === 1 ? added[0].name : `${added[0].name} · ${copy.reference.chip.countBadge(added.length)}`), 'success');
          ai.setReferenceActiveView(added[0].id, added[0].kind === 'pdf' ? 1 : undefined);
          togglePanel(true);
        }
      } catch (error) {
        store.toast(copy.reference.toasts.readFailed(fileNameOfPath(rest[0]), errorText(error).split('\n')[0]), 'error');
      }
    })();
  };
  useEffect(() => {
    if (platformInfo.runtime !== 'tauri') return;
    return adapter.subscribeNativeDrop((event) => nativeDropRef.current(event));
  }, [adapter, platformInfo.runtime]);

  // Desktop: 「选区转 LaTeX」/「对选区提问…」 in the native menu follow the selection.
  const hasSelection = ui.selectionCount > 0;
  useEffect(() => {
    if (platformInfo.runtime !== 'tauri') return;
    void adapter.setMenuItemEnabled('formula', hasSelection).catch(() => undefined);
    void adapter.setMenuItemEnabled('ask-selection', hasSelection).catch(() => undefined);
  }, [adapter, platformInfo.runtime, hasSelection]);

  // Never lose the last strokes: flush autosave when the tab is hidden or closed.
  useEffect(() => {
    const flush = () => void store.flushAutosave();
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') flush();
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', flush);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', flush);
    };
  }, [store]);

  // A new document closes the floating ask UI of the previous one.
  useEffect(() => {
    setComposer(null);
    setFlashAskId(null);
  }, [store.documentEpoch]);

  useEffect(() => {
    document.title = `${ui.fileDirty ? '• ' : ''}${ui.docTitle} — ${copy.app.name}`;
  }, [ui.docTitle, ui.fileDirty]);

  const showPanel = panelOpen;
  const split = showPanel && !narrow;

  return (
    <div className={`app-shell app-shell--${panelSide}${split ? ' is-split' : ''}${showPanel && narrow ? ' is-drawer' : ''}`}>
      {showPanel && (
        <ReferencePanel
          ai={ai}
          store={store}
          refs={refs}
          side={panelSide}
          narrow={narrow}
          width={panelWidth}
          onClose={() => togglePanel(false)}
          onSwapSide={() => ai.setReferencePanelState({ side: panelSide === 'left' ? 'right' : 'left' })}
          onDropFiles={(files) => void dropFiles(files)}
        />
      )}
      {split && (
        <div
          className={`split-handle${dragWidth !== null ? ' is-dragging' : ''}`}
          role="separator"
          aria-orientation="vertical"
          aria-label={copy.reference.panel.title}
          aria-valuemin={PANEL_MIN}
          aria-valuenow={panelWidth}
          onPointerDown={startPanelResize}
          onDoubleClick={() => ai.setReferencePanelState({ width: Math.round(window.innerWidth * 0.36) })}
        />
      )}
      {showPanel && narrow && <div className="drawer-backdrop" onPointerDown={() => togglePanel(false)} aria-hidden="true" />}

      <div ref={workspaceRef} className={`app canvas-workspace${nativeDrop ? ' is-native-drop' : ''}`}>
        <CanvasStage store={store} engine={engine} services={services} commands={commands} ai={ai} layoutKey={layoutKey} />
        <NotesLayer ai={ai} store={store} onLocateAsk={locateAsk} />
        <AskLayer ai={ai} store={store} onAsk={openComposer} flashAskId={flashAskId} />

        {ui.isEmpty && !ui.hasNotes && (
          <div className="empty-hint" aria-hidden="true">
            <div className="empty-hint__title">{copy.status.emptyCanvasTitle}</div>
            <div className="empty-hint__text">{copy.status.emptyCanvasHint}</div>
          </div>
        )}

        {ui.tool === 'insertSpace' && <div className="mode-hint glass">{copy.status.insertSpaceHint}</div>}

        <header className="chrome chrome--top">
          <div className="chrome__start">
            <AppMenu store={store} ui={ui} actions={actions} desktopShortcuts={desktop} />
            <ReferenceCapsule
              ai={ai}
              adapter={adapter}
              platformInfo={platformInfo}
              panelOpen={panelOpen}
              onTogglePanel={togglePanel}
              onDropFiles={(files) => void dropFiles(files)}
            />
          </div>
          <Toolbar store={store} ui={ui} onInsertImage={() => void actions.insertImage()} />
          <div className="chrome__end">
            <div className="toolbar toolbar--ai glass" role="toolbar" aria-label={copy.ai.menuTitle}>
              <AutoCheckButton ai={ai} />
              <AiMenu ai={ai} store={store} ui={ui} onShowAskHistory={() => setHistoryOpen(true)} />
            </div>
          </div>
        </header>

        <StatusBanner ai={ai} store={store} ui={ui} />

        <footer className="chrome chrome--bottom">
          <StatusBar store={store} ui={ui} onShowShortcuts={() => setShortcutsOpen(true)} />
        </footer>

        <AskHistoryPanel ai={ai} store={store} open={historyOpen} onClose={() => setHistoryOpen(false)} onLocate={locateAsk} />
        <Toasts store={store} toasts={ui.toasts} />

        <AutoCheckPopover ai={ai} store={store} boundsRef={workspaceRef} onAskBlock={(tag: string, rect: Rect) => setComposer({ kind: 'autoCheck', tag, rect })} />
        <AskComposer ai={ai} store={store} request={composer} onClose={closeComposer} boundsRef={workspaceRef} />
        <AskPopover ai={ai} store={store} boundsRef={workspaceRef} onCitation={openCitation} />
        <LatexPreviewPopover ai={ai} store={store} boundsRef={workspaceRef} />
      </div>

      <ShortcutsDialog open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} desktop={desktop} />
      <NewFromReferenceDialog
        open={newRefOpen}
        onClose={() => setNewRefOpen(false)}
        onPickFiles={() => void newFromReference('files')}
        onPickFolder={() => void newFromReference('folder')}
      />
      <DocumentDialog ai={ai} />
      <SettingsDialog ai={ai} />
    </div>
  );
}
