/**
 * Application state and every document-level action. Framework-free (React reads it through
 * `useStore`, the canvas through `subscribe` change flags), so it is fully unit-testable in Node.
 *
 * Undo keeps whole `Board` snapshots. `autoCheck` lives beside the board, out of the undo stack —
 * ⌘Z must undo the last stroke, never an AI check result (same rule as macOS Sumink). The same
 * holds for the other document metadata: `asks` (局部提问), `notes` (钉在画布上的便签) and
 * `context` (参考资料) — an answer arriving or a note pinned never clears the redo stack, and ⌘Z
 * never takes them back (删除便签 / 忽略 offer an undo toast instead).
 */
import type {
  AskRecord,
  AutoCheckStateRecord,
  BoardContextRecord,
  BoardImageRecord,
  BoardState,
  InkBlock,
  InkEngineApi,
  InkPage,
  PinnedNoteRecord,
  Point,
  Rect,
  StrokeColor,
  StrokeRecord,
} from '../wasm/contract';
import type { EngineKind } from '../wasm/engine';
import type { PressureSource } from '../canvas/pressure';
import { copy } from '../ui/copy';
import {
  boardIds,
  boundsOfIds,
  contentBounds,
  deriveAskGeometry,
  emptyBoard,
  geometryView,
  hasExportableContent,
  isBoardEmpty,
  rectToTuple,
  removeItems,
  type Board,
} from './board';
import { textDigest } from './hash';
import { UndoHistory } from './history';
import { newId } from './ids';
import {
  clearPreferences,
  defaultPreferences,
  formatPreference,
  loadPreferences,
  savePreferences,
  storedPreference,
  type KeyValueStorage,
  type PreferenceKey,
  type Preferences,
} from './preferences';
import { insetRect, maxX, maxY, unionRect } from './rect';
import type { DocumentStorage, OtherTabs, StoredDocument } from './storage';
import { clampEraserRadius, type ToolId } from './tools';
import type { FileHandleLike } from './fileIO';

/** Change flags passed to subscribers. */
export const Change = {
  board: 1,
  selection: 2,
  viewport: 4,
  prefs: 8,
  tool: 16,
  ui: 32,
  layout: 64,
  world: 128,
  images: 256,
  /** 自动检查 state or display (marks, menu) changed; never undoable. */
  autoCheck: 512,
  /** 局部提问 records changed (or the document epoch moved on); never undoable. */
  asks: 1024,
  /** Pinned notes changed; never undoable. */
  notes: 2048,
  /** Reference context (参考资料) changed; never undoable. */
  context: 4096,
} as const;
export const ALL_CHANGES = 0x1fff;

/** Width of a new pinned note (canvas units) and the gap to the ink it explains. */
export const NOTE_DEFAULT_WIDTH = 320;
export const NOTE_MIN_WIDTH = 200;
export const NOTE_MAX_WIDTH = 960;
/** Height assumed for a note when growing the canvas (its real height depends on the layout). */
const NOTE_ESTIMATED_HEIGHT = 240;

export const MIN_CANVAS = { width: 3000, height: 4000 } as const;
export const CANVAS_MARGIN = 1500;
export const ZOOM_RANGE = { min: 0.25, max: 5 } as const;

export interface Viewport {
  /** Canvas coordinate at the stage's top-left corner. */
  x: number;
  y: number;
  /** Screen px per canvas unit. */
  scale: number;
  /** Stage size in CSS px. */
  width: number;
  height: number;
}

export interface LayoutOverlay {
  blocks: InkBlock[];
  pages: InkPage[];
  /** Labels ("3", "3.1") of blocks built from an AI group (>50% of their ink in one `groups` entry). */
  aiLabels: Set<string>;
  textHeight: number;
}

export type SaveStatus = 'saved' | 'saving' | 'unsaved';
export type ToastTone = 'info' | 'success' | 'error';
export interface ToastAction {
  label: string;
  onClick: () => void;
}

export interface Toast {
  id: number;
  message: string;
  tone: ToastTone;
  /** Optional button (e.g. 「撤销」 after 删除便签 / 忽略). */
  action?: ToastAction;
}

/** A picture ready to place: encoded bytes plus natural size in canvas units. */
export interface PreparedImage {
  dataBase64: string;
  width: number;
  height: number;
}

/** What React renders; rebuilt once per emitted change. */
export interface UiSnapshot {
  tool: ToolId;
  prefs: Preferences;
  selectionCount: number;
  singleImageSelected: boolean;
  canUndo: boolean;
  canRedo: boolean;
  strokeCount: number;
  imageCount: number;
  blockCount: number | null;
  zoom: number;
  saveStatus: SaveStatus;
  docTitle: string;
  fileDirty: boolean;
  /** Edits autosave into a file on disk (desktop path or a writable File System Access handle). */
  hasBoundFile: boolean;
  /** IndexedDB is unavailable: drafts live in memory and are gone once the page closes. */
  draftMemoryOnly: boolean;
  isEmpty: boolean;
  engineKind: EngineKind;
  toasts: readonly Toast[];
  /** The board has pinned notes. */
  hasNotes: boolean;
  /** 局部提问 records (问答记录), dismissed and orphaned ones included. */
  askCount: number;
  /** Asks whose latest reply has not been opened yet. */
  unreadAskCount: number;
  /** Reference material is attached. */
  hasContext: boolean;
  /** Ink, pictures or notes to export (a board holding only notes exports too). */
  hasExportableContent: boolean;
}

/** Where a bound-file autosave writes (see `AppStoreOptions.autoSaveFile`). */
export interface AutoSaveFileTarget {
  /** Desktop: absolute path of the bound `.sumink` / `.inkboard`. */
  path: string | null;
  /** Browser: the writable File System Access handle (only when there is no `path`). */
  handle: FileHandleLike | null;
  content: string;
  suggestedName: string;
}

export interface MarkFileSavedOptions {
  /** `documentSerial` when the content was taken: another document is open now → nothing changes. */
  expectedSerial?: number;
  /** `editSeq` when the content was taken: newer edits keep the document dirty. */
  expectedEditSeq?: number;
  /** `textDigest` of the content written (default: of the current document). */
  syncedHash?: string;
}

/** How a restored draft bound to a file on disk is reconciled with that file (desktop). */
export interface RestoreAutosaveOptions {
  /** Reads the bound file; rejects when it is missing or unreadable. */
  readDiskFile?: (path: string) => Promise<{ name: string; content: string }>;
  /**
   * The file changed on disk while the draft has edits of its own. True: open the file and drop the
   * draft; anything else (no callback, a question that failed): keep the draft, no longer bound to
   * the file. Nothing is loaded before the answer.
   */
  confirmOverwriteDraft?: (name: string) => boolean | Promise<boolean>;
}

/** A committed board change: `addedStroke` is set only when a new pen stroke was written. */
export type CommitListener = (board: Board, addedStroke: string | null) => void;

export interface AppStoreOptions {
  engine: InkEngineApi;
  engineKind?: EngineKind;
  /** Why the Rust / WASM core could not be used (`LoadedEngine.fallbackReason`). */
  engineFallbackReason?: string;
  storage?: DocumentStorage | null;
  prefsStorage?: KeyValueStorage | null;
  /** Debounce for autosave (ms). */
  autosaveDelay?: number;
  initialPreferences?: Preferences;
  /**
   * Writes the document back to its bound file during autosave. Must never open a dialog;
   * throws when the file cannot be written. Without it, autosave only keeps the IndexedDB copy.
   */
  autoSaveFile?: (target: AutoSaveFileTarget) => Promise<void>;
}

export class AppStore {
  readonly engine: InkEngineApi;
  readonly engineKind: EngineKind;
  /** Shown by 关于与诊断 while the TypeScript engine stands in for the WASM core. */
  readonly engineFallbackReason: string | null;
  /** Where the pressure of the last stroke came from (关于与诊断); null before the first one. */
  lastPressureSource: PressureSource | null = null;

  board: Board = emptyBoard();
  autoCheck: AutoCheckStateRecord | undefined;
  /** 局部提问 records (out of the undo stack). */
  asks: readonly AskRecord[] = [];
  /** Pinned notes (out of the undo stack). */
  notes: readonly PinnedNoteRecord[] = [];
  /** Attached reference material (out of the undo stack). */
  context: BoardContextRecord | null = null;
  /**
   * Bumped whenever the document is replaced or cleared (open, new, restore, 清空画板): AI replies
   * tagged with an older epoch are dropped.
   */
  documentEpoch = 0;
  /**
   * Counts opened / created documents. Unlike `documentEpoch` it stays the same when the canvas is
   * cleared, so it tells "another document" from "the same one, saved under another path".
   */
  documentSerial = 0;
  selection: ReadonlySet<string> = new Set();
  tool: ToolId = 'pen';
  prefs: Preferences;
  viewport: Viewport = { x: 0, y: 0, scale: 1, width: 1024, height: 768 };
  /** Scrollable canvas area; only ever grows while a document is open (macOS behaviour). */
  world: { width: number; height: number } = { width: MIN_CANVAS.width, height: MIN_CANVAS.height };
  docName: string | null = null;
  fileHandle: FileHandleLike | null = null;
  /** Desktop (Tauri): the `.sumink` (or `.inkboard`) file's absolute path — 保存 rewrites it, 全局转换 writes a sibling `.md`. */
  filePath: string | null = null;
  fileDirty = false;
  /** `textDigest` of the file at `filePath` as last read or written; null when unbound or unknown. */
  lastSyncedHash: string | null = null;
  saveStatus: SaveStatus = 'saved';
  /**
   * Monotonic edit revision: bumped on every dirtying edit and whenever the document is loaded,
   * replaced or saved, so an autosave that finishes late can tell whether newer edits raced it.
   */
  editSeq = 0;
  layout: LayoutOverlay | null = null;
  toasts: Toast[] = [];
  /** Every committed change (commit, undo, redo, erase end) — the auto-checker listens here. */
  onCommit: CommitListener | null = null;
  /** The whole document was replaced (open, new, restore). */
  onDocumentReplaced: (() => void) | null = null;

  readonly history = new UndoHistory<Board>(100);

  private readonly storage: DocumentStorage | null;
  private readonly prefsStorage: KeyValueStorage | null;
  /** Preferences changed on this page (they count as the user's choice even if nothing can be stored). */
  private readonly touchedPrefs = new Set<PreferenceKey>();
  private readonly autosaveDelay: number;
  private autosaveTimer: ReturnType<typeof setTimeout> | null = null;
  private autoSaveFile: ((target: AutoSaveFileTarget) => Promise<void>) | null;
  /** The single running autosave loop (passes never overlap: no concurrent disk writes). */
  private flushLoop: Promise<void> | null = null;
  /** Another autosave pass is wanted after the current one. */
  private flushPending = false;
  private layoutTimer: ReturnType<typeof setTimeout> | null = null;
  private layoutBoard: Board | null = null;
  private layoutGroups: boolean | null = null;
  private listeners = new Set<(changes: number) => void>();
  private snapshotCache: UiSnapshot | null = null;
  private toastSeq = 0;
  /** Board edits arriving from outside while a gesture changes the board live (see `beginLiveGesture`). */
  private liveGesture: { epoch: number; deferred: Array<() => void> } | null = null;

  constructor(options: AppStoreOptions) {
    this.engine = options.engine;
    this.engineKind = options.engineKind ?? 'wasm';
    this.engineFallbackReason = options.engineFallbackReason ?? null;
    this.storage = options.storage ?? null;
    this.prefsStorage = options.prefsStorage ?? null;
    this.autosaveDelay = options.autosaveDelay ?? 600;
    this.autoSaveFile = options.autoSaveFile ?? null;
    this.prefs = options.initialPreferences ?? loadPreferences(this.prefsStorage);
  }

  // MARK: - Subscription

  subscribe(listener: (changes: number) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(changes: number): void {
    const uiFlags =
      Change.board | Change.selection | Change.prefs | Change.tool | Change.ui | Change.layout | Change.asks | Change.notes | Change.context;
    // Panning doesn't touch the UI snapshot (only zoom does), so React stays idle while scrolling.
    if (changes & uiFlags || (changes & Change.viewport && this.snapshotCache?.zoom !== this.viewport.scale)) {
      this.snapshotCache = null;
    }
    if (changes & (Change.board | Change.prefs)) this.scheduleLayout();
    for (const listener of this.listeners) listener(changes);
  }

  snapshot(): UiSnapshot {
    if (!this.snapshotCache) {
      const selected = this.selection;
      const single = selected.size === 1 ? [...selected][0] : null;
      this.snapshotCache = {
        tool: this.tool,
        prefs: this.prefs,
        selectionCount: selected.size,
        singleImageSelected: single !== null && this.board.images.some((im) => im.id === single),
        canUndo: this.history.canUndo,
        canRedo: this.history.canRedo,
        strokeCount: this.board.strokes.length,
        imageCount: this.board.images.length,
        blockCount: this.prefs.showBlocks && this.layout ? this.layout.blocks.length : null,
        zoom: this.viewport.scale,
        saveStatus: this.saveStatus,
        docTitle: this.docName ?? copy.app.untitledBoard,
        fileDirty: this.fileDirty,
        hasBoundFile: this.hasBoundFile,
        draftMemoryOnly: this.draftMemoryOnly,
        isEmpty: isBoardEmpty(this.board),
        engineKind: this.engineKind,
        toasts: this.toasts,
        hasNotes: this.notes.length > 0,
        askCount: this.asks.length,
        unreadAskCount: this.asks.filter((a) => a.unread === true).length,
        hasContext: !!this.context && (this.context.items.length > 0 || this.context.roots.length > 0),
        hasExportableContent: hasExportableContent(this.board, this.notes),
      };
    }
    return this.snapshotCache;
  }

  // MARK: - Editing (undoable)

  /** Replaces the board as one undoable step. */
  commit(next: Board, actionName: string, selection?: ReadonlySet<string>, addedStroke: string | null = null): void {
    if (next === this.board) return;
    this.history.record(this.board, actionName);
    this.applyBoard(next, selection, addedStroke);
  }

  /** Live change without an undo step (eraser drag). Pair with `recordUndo` when the gesture ends. */
  setBoardLive(next: Board): void {
    this.board = next;
    this.growWorld();
    this.emit(Change.board);
  }

  /**
   * A gesture is about to change the board through `setBoardLive`. Until `endLiveGesture`, AI
   * results (`setLabels` / `setGroups`) wait: committed halfway, they would put the half-erased
   * board on the undo stack and be lost with the gesture's own step.
   */
  beginLiveGesture(): void {
    this.liveGesture = { epoch: this.documentEpoch, deferred: [] };
  }

  /** Call after `recordUndo` (or after reverting): waiting AI results become their own undo steps. */
  endLiveGesture(): void {
    const gesture = this.liveGesture;
    this.liveGesture = null;
    // Results for a document that was replaced meanwhile are dropped.
    if (!gesture || gesture.epoch !== this.documentEpoch) return;
    for (const apply of gesture.deferred) apply();
  }

  /** Registers `previous` as an undo step for changes already applied live. */
  recordUndo(previous: Board, actionName: string): void {
    if (previous === this.board) return;
    this.history.record(previous, actionName);
    this.applyBoard(this.board, undefined);
  }

  undo(): boolean {
    const entry = this.history.undo(this.board);
    if (!entry) return false;
    this.applyBoard(entry.state, undefined);
    return true;
  }

  redo(): boolean {
    const entry = this.history.redo(this.board);
    if (!entry) return false;
    this.applyBoard(entry.state, undefined);
    return true;
  }

  private applyBoard(next: Board, selection: ReadonlySet<string> | undefined, addedStroke: string | null = null): void {
    this.board = next;
    if (selection) {
      this.selection = selection;
    } else if (this.selection.size > 0) {
      const ids = boardIds(next);
      const kept = [...this.selection].filter((id) => ids.has(id));
      if (kept.length !== this.selection.size) this.selection = new Set(kept);
    }
    this.fileDirty = true;
    this.editSeq += 1;
    this.growWorld();
    const asksMoved = this.refreshAskBounds();
    this.scheduleAutosave();
    this.emit(Change.board | Change.selection | Change.ui | (asksMoved ? Change.asks : 0));
    this.onCommit?.(next, addedStroke);
  }

  /**
   * Asks whose original ink is all present get their `lastCompleteBounds` refreshed (moves,
   * inserted / removed space), so a later partial erase freezes the frame where it last was whole.
   */
  private refreshAskBounds(): boolean {
    if (this.asks.length === 0) return false;
    let changed = false;
    const next = this.asks.map((ask) => {
      const geometry = deriveAskGeometry(this.board, ask);
      if (geometry.state !== 'fresh') return ask;
      const tuple = rectToTuple(geometry.bounds);
      const old = ask.lastCompleteBounds;
      if (old[0] === tuple[0] && old[1] === tuple[1] && old[2] === tuple[2] && old[3] === tuple[3]) return ask;
      changed = true;
      return { ...ask, lastCompleteBounds: tuple };
    });
    if (changed) this.asks = next;
    return changed;
  }

  addStroke(points: StrokeRecord['points'], width: number, color: StrokeColor): StrokeRecord | null {
    if (points.length === 0) return null;
    const bounds = this.engine.strokeBounds(points, width);
    if (!bounds) return null;
    const stroke: StrokeRecord = { id: newId(), width, color: { ...color }, points, bounds };
    this.commit({ ...this.board, strokes: [...this.board.strokes, stroke] }, 'write', undefined, stroke.id);
    return stroke;
  }

  deleteSelection(): boolean {
    if (this.selection.size === 0) return false;
    this.commit(removeItems(this.board, this.selection), 'delete', new Set());
    return true;
  }

  /**
   * 清空画板: one undoable step. Asks and notes stay (asks become orphaned until ⌘Z brings their
   * ink back); requests in flight are dropped through the epoch.
   */
  clearBoard(): void {
    if (isBoardEmpty(this.board)) return;
    this.documentEpoch += 1;
    this.commit(emptyBoard(), 'clear', new Set());
    this.emit(Change.asks);
  }

  setSelection(ids: Iterable<string>): void {
    const next = new Set(ids);
    if (next.size === 0 && this.selection.size === 0) return;
    this.selection = next;
    this.emit(Change.selection);
  }

  clearSelection(): void {
    this.setSelection([]);
  }

  selectAll(): void {
    this.tool = 'lasso';
    this.selection = boardIds(this.board);
    this.emit(Change.selection | Change.tool);
  }

  selectionBounds(): Rect | null {
    return boundsOfIds(this.board, this.selection);
  }

  /** The selected picture when it is the whole selection (gets resize handles). */
  resizableImage(): BoardImageRecord | null {
    if (this.selection.size !== 1) return null;
    const id = [...this.selection][0];
    return this.board.images.find((im) => im.id === id) ?? null;
  }

  /**
   * Places pictures as one undoable step: natural size, scaled to fit 80% of the visible area,
   * cascaded, then selected with the lasso tool active (macOS `insertImages`).
   */
  insertImages(prepared: readonly PreparedImage[], center?: Point): number {
    if (prepared.length === 0) return 0;
    const visible = this.visibleRect();
    const fit = { width: visible.width * 0.8, height: visible.height * 0.8 };
    const step = 24 / this.viewport.scale;
    const c = center ? { ...center } : { x: visible.x + visible.width / 2, y: visible.y + visible.height / 2 };
    const added: BoardImageRecord[] = [];
    for (const item of prepared) {
      if (!(item.width > 0 && item.height > 0)) continue;
      const scale = Math.min(1, fit.width / item.width, fit.height / item.height);
      const width = item.width * scale;
      const height = item.height * scale;
      added.push({
        id: newId(),
        frame: { x: Math.max(0, c.x - width / 2), y: Math.max(0, c.y - height / 2), width, height },
        dataBase64: item.dataBase64,
      });
      c.x += step;
      c.y += step;
    }
    if (added.length === 0) return 0;
    this.tool = 'lasso';
    this.commit({ ...this.board, images: [...this.board.images, ...added] }, 'insertImage', new Set(added.map((im) => im.id)));
    this.emit(Change.tool | Change.images);
    return added.length;
  }

  // MARK: - Tools & preferences

  setTool(tool: ToolId): void {
    if (tool === this.tool) return;
    this.tool = tool;
    if (tool !== 'lasso' && this.selection.size > 0) this.selection = new Set();
    this.emit(Change.tool | Change.selection);
  }

  // MARK: - AI results (labels / groups are undoable board edits; auto-check state is not)

  /** 识别分块类型: replaces `labels` as one undoable step. */
  setLabels(labels: Board['labels'], actionName = 'labelBlocks'): void {
    if (this.liveGesture) {
      this.liveGesture.deferred.push(() => this.setLabels(labels, actionName));
      return;
    }
    this.commit({ ...this.board, labels }, actionName);
  }

  /** AI 识别分块: replaces `groups` as one undoable step. */
  setGroups(groups: Board['groups'], actionName = 'segmentBlocks'): void {
    if (this.liveGesture) {
      this.liveGesture.deferred.push(() => this.setGroups(groups, actionName));
      return;
    }
    this.commit({ ...this.board, groups }, actionName);
  }

  /**
   * Out-of-band 自动检查 state (results, fixed pages, switch). Never in the undo stack — ⌘Z must
   * undo the last stroke, not an AI result — but it marks the document edited and autosaves.
   */
  setAutoCheckState(state: AutoCheckStateRecord | undefined): void {
    const empty = !state || (!state.enabled && state.checks.length === 0 && state.pages.length === 0);
    this.autoCheck = empty ? undefined : state;
    this.fileDirty = true;
    this.editSeq += 1;
    this.scheduleAutosave();
    this.emit(Change.autoCheck | Change.ui);
  }

  // MARK: - Document metadata (局部提问 / 便签 / 参考资料: never undoable, autosaved)

  private metadataChanged(flag: number, markDirty = true): void {
    if (markDirty) {
      this.fileDirty = true;
      this.editSeq += 1;
    }
    this.scheduleAutosave();
    this.emit(flag | Change.ui);
  }

  setAsks(asks: readonly AskRecord[]): void {
    this.asks = [...asks];
    this.metadataChanged(Change.asks);
  }

  ask(id: string): AskRecord | null {
    return this.asks.find((a) => a.id === id) ?? null;
  }

  /** Inserts or replaces the ask with `ask.id` (new ones are appended). */
  upsertAsk(ask: AskRecord): void {
    const index = this.asks.findIndex((a) => a.id === ask.id);
    this.asks = index < 0 ? [...this.asks, ask] : this.asks.map((a, i) => (i === index ? ask : a));
    this.metadataChanged(Change.asks);
  }

  /** Applies `patch` to an existing ask; null when there is none. */
  patchAsk(id: string, patch: Partial<Omit<AskRecord, 'id'>>): AskRecord | null {
    const current = this.ask(id);
    if (!current) return null;
    const next = { ...current, ...patch };
    this.upsertAsk(next);
    return next;
  }

  /** Removes an ask record (问答记录 → 删除); returns it for an undo toast. */
  removeAsk(id: string): AskRecord | null {
    const removed = this.ask(id);
    if (!removed) return null;
    this.asks = this.asks.filter((a) => a.id !== id);
    this.metadataChanged(Change.asks);
    return removed;
  }

  setNotes(notes: readonly PinnedNoteRecord[]): void {
    this.notes = [...notes];
    this.growWorldForNotes();
    this.metadataChanged(Change.notes);
  }

  note(id: string): PinnedNoteRecord | null {
    return this.notes.find((n) => n.id === id) ?? null;
  }

  /** Inserts or replaces the note with `note.id` (new ones are appended, i.e. drawn on top). */
  upsertNote(note: PinnedNoteRecord): void {
    const index = this.notes.findIndex((n) => n.id === note.id);
    this.notes = index < 0 ? [...this.notes, note] : this.notes.map((n, i) => (i === index ? note : n));
    this.growWorldForNotes();
    this.metadataChanged(Change.notes);
  }

  private patchNote(id: string, patch: Partial<PinnedNoteRecord>): PinnedNoteRecord | null {
    const current = this.note(id);
    if (!current) return null;
    const next = { ...current, ...patch, updatedAt: Date.now() };
    this.upsertNote(next);
    return next;
  }

  /** Moves a note's top-left corner to (x, y) in canvas units (kept on the canvas). */
  moveNote(id: string, x: number, y: number): PinnedNoteRecord | null {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    return this.patchNote(id, { x: Math.max(0, x), y: Math.max(0, y) });
  }

  /** Sets a note's width (its height follows the content). */
  resizeNote(id: string, width: number): PinnedNoteRecord | null {
    if (!Number.isFinite(width)) return null;
    return this.patchNote(id, { width: clamp(width, NOTE_MIN_WIDTH, NOTE_MAX_WIDTH) });
  }

  toggleNoteCollapsed(id: string, collapsed?: boolean): PinnedNoteRecord | null {
    const current = this.note(id);
    if (!current) return null;
    return this.patchNote(id, { collapsed: collapsed ?? !current.collapsed });
  }

  /** Deletes a note; returns it so a 「撤销」 toast can put it back with `upsertNote`. */
  removeNote(id: string): PinnedNoteRecord | null {
    const removed = this.note(id);
    if (!removed) return null;
    this.notes = this.notes.filter((n) => n.id !== id);
    this.metadataChanged(Change.notes);
    return removed;
  }

  /**
   * The attached reference material (`null` = none). `markDirty: false` for reader-position-only
   * changes (page turns) that should be saved without flagging the file as edited.
   */
  setContext(context: BoardContextRecord | null | undefined, options: { markDirty?: boolean } = {}): void {
    const next = context ?? null;
    if (JSON.stringify(next) === JSON.stringify(this.context)) return;
    this.context = next;
    this.metadataChanged(Change.context, options.markDirty ?? true);
  }

  private growWorldForNotes(): void {
    let r: Rect | null = null;
    for (const n of this.notes) r = unionRect(r, { x: n.x, y: n.y, width: n.width, height: NOTE_ESTIMATED_HEIGHT });
    if (r) this.growWorld(unionRect(r, contentBounds(this.board)));
  }

  /**
   * Changes preferences and stores the changed ones only: an untouched 防误触 keeps following the
   * device, and tabs changing different preferences don't overwrite each other. Never an edit of
   * the document.
   */
  updatePrefs(patch: Partial<Preferences>): void {
    const next = { ...this.prefs, ...patch };
    next.eraserRadius = clampEraserRadius(next.eraserRadius);
    next.penColor = { ...next.penColor, alpha: 255 };
    const changed = (Object.keys(patch) as PreferenceKey[]).filter((name) => this.prefDiffers(name, next[name]));
    this.prefs = next;
    for (const name of changed) this.touchedPrefs.add(name);
    savePreferences(this.prefsStorage, next, changed);
    this.emit(Change.prefs);
  }

  /** The value differs from the current one, or from what another tab has stored meanwhile. */
  private prefDiffers<K extends PreferenceKey>(name: K, value: Preferences[K]): boolean {
    const text = formatPreference(name, value);
    if (text !== formatPreference(name, this.prefs[name])) return true;
    const stored = storedPreference(this.prefsStorage, name);
    return stored !== undefined && formatPreference(name, stored) !== text;
  }

  /** 「恢复本页默认设置」: forgets exactly the named preferences (防误触 follows the device again). */
  resetPrefs(names: readonly PreferenceKey[]): void {
    const defaults = defaultPreferences();
    const next = { ...this.prefs };
    const reset = <K extends PreferenceKey>(name: K) => {
      next[name] = defaults[name];
    };
    for (const name of names) {
      reset(name);
      this.touchedPrefs.delete(name);
    }
    this.prefs = next;
    clearPreferences(this.prefsStorage, names);
    this.emit(Change.prefs);
  }

  /** The user (here or in another tab) decided about this preference; it is not just the default. */
  isPrefExplicit(name: PreferenceKey): boolean {
    return this.touchedPrefs.has(name) || storedPreference(this.prefsStorage, name) !== undefined;
  }

  /** An option picked in a toolbar popover: its tool becomes the active one as well. */
  setToolOptions(tool: ToolId, patch: Partial<Preferences>): void {
    this.updatePrefs(patch);
    this.setTool(tool);
  }

  /** 防误触 only changes touch handling, so confirm every toggle with a toast (desktop users see no other effect). */
  setPalmRejection(on: boolean): void {
    this.updatePrefs({ palmRejection: on });
    this.toast(on ? copy.toasts.palmRejectionOn : copy.toasts.palmRejectionOff, 'info', 2800);
  }

  /**
   * A pen wrote on a touch screen: 防误触 turns on by itself, once, and only while the user never
   * decided about it. 「撤销」 (or turning it off later) is such a decision. True when it was turned on.
   *
   * Versions before December 2026 stored every preference with any change, so a `false` of theirs may
   * be the user's wish or just the default of the device. Nothing tells them apart: it counts as a
   * wish and is never overruled. 「恢复本页默认设置」 forgets it.
   */
  enablePalmRejectionForPen(): boolean {
    if (this.prefs.palmRejection || this.isPrefExplicit('palmRejection')) return false;
    this.updatePrefs({ palmRejection: true });
    this.toast(copy.toasts.palmRejectionAuto, 'info', 8000, {
      label: copy.actions.undo,
      onClick: () => this.updatePrefs({ palmRejection: false }),
    });
    return true;
  }

  // MARK: - Viewport

  visibleRect(): Rect {
    const v = this.viewport;
    return { x: v.x, y: v.y, width: v.width / v.scale, height: v.height / v.scale };
  }

  screenToCanvas(p: Point): Point {
    const v = this.viewport;
    return { x: v.x + p.x / v.scale, y: v.y + p.y / v.scale };
  }

  canvasToScreen(p: Point): Point {
    const v = this.viewport;
    return { x: (p.x - v.x) * v.scale, y: (p.y - v.y) * v.scale };
  }

  setViewportSize(width: number, height: number): void {
    if (width === this.viewport.width && height === this.viewport.height) return;
    this.setViewport({ ...this.viewport, width, height });
  }

  panBy(dxScreen: number, dyScreen: number): void {
    const v = this.viewport;
    this.setViewport({ ...v, x: v.x - dxScreen / v.scale, y: v.y - dyScreen / v.scale });
  }

  /** Zooms by `factor` keeping the canvas point under `anchor` (screen px) fixed. */
  zoomAt(factor: number, anchor?: Point): void {
    const v = this.viewport;
    const scale = clamp(v.scale * factor, ZOOM_RANGE.min, ZOOM_RANGE.max);
    if (scale === v.scale) return;
    const a = anchor ?? { x: v.width / 2, y: v.height / 2 };
    const focus = this.screenToCanvas(a);
    this.setViewport({ ...v, scale, x: focus.x - a.x / scale, y: focus.y - a.y / scale });
  }

  setZoom(scale: number, anchor?: Point): void {
    this.zoomAt(scale / this.viewport.scale, anchor);
  }

  /** Scales and scrolls so all content is visible (at most 100%). */
  fitContent(): void {
    const bounds = contentBounds(this.board);
    const v = this.viewport;
    if (!bounds) {
      this.setViewport({ ...v, scale: 1, x: 0, y: 0 });
      return;
    }
    const pad = insetRect(bounds, -48);
    const scale = clamp(Math.min(v.width / pad.width, v.height / pad.height, 1), ZOOM_RANGE.min, ZOOM_RANGE.max);
    this.setViewport({
      ...v,
      scale,
      x: pad.x + pad.width / 2 - v.width / scale / 2,
      y: pad.y + pad.height / 2 - v.height / scale / 2,
    });
  }

  /** Scrolls so `rect` is visible (keeps the current zoom). */
  reveal(rect: Rect): void {
    const visible = this.visibleRect();
    let { x, y } = this.viewport;
    if (rect.x < visible.x || maxX(rect) > maxX(visible)) x = rect.x + rect.width / 2 - visible.width / 2;
    if (rect.y < visible.y || maxY(rect) > maxY(visible)) y = rect.y + rect.height / 2 - visible.height / 2;
    this.setViewport({ ...this.viewport, x, y });
  }

  setViewport(next: Viewport): void {
    const clamped = this.clampViewport(next);
    const v = this.viewport;
    if (clamped.x === v.x && clamped.y === v.y && clamped.scale === v.scale && clamped.width === v.width && clamped.height === v.height) return;
    this.viewport = clamped;
    this.emit(Change.viewport);
  }

  /** Keeps the view inside the canvas; a canvas narrower than the view is centred horizontally. */
  clampViewport(v: Viewport): Viewport {
    const visW = v.width / v.scale;
    const visH = v.height / v.scale;
    const x = visW >= this.world.width ? -(visW - this.world.width) / 2 : clamp(v.x, 0, this.world.width - visW);
    const y = visH >= this.world.height ? 0 : clamp(v.y, 0, this.world.height - visH);
    return { ...v, x, y };
  }

  /** Grows the canvas so content keeps `CANVAS_MARGIN` to the right and below. */
  growWorld(extra?: Rect | null): void {
    const bounds = extra ?? contentBounds(this.board);
    if (!bounds) return;
    const width = Math.max(this.world.width, Math.ceil(maxX(bounds) + CANVAS_MARGIN));
    const height = Math.max(this.world.height, Math.ceil(maxY(bounds) + CANVAS_MARGIN));
    if (width !== this.world.width || height !== this.world.height) {
      this.world = { width, height };
      this.emit(Change.world);
    }
  }

  // MARK: - Documents

  /** The board plus every piece of document metadata (`autoCheck`, `asks`, `notes`, `context`). */
  documentState(): BoardState {
    return {
      ...this.board,
      ...(this.autoCheck ? { autoCheck: this.autoCheck } : {}),
      ...(this.asks.length ? { asks: [...this.asks] } : {}),
      ...(this.notes.length ? { notes: [...this.notes] } : {}),
      ...(this.context ? { context: this.context } : {}),
    };
  }

  /** `.sumink` JSON of the board plus the preserved `autoCheck`, `asks`, `notes` and `context`. */
  serialize(): string {
    const view = this.documentState();
    return this.engine.encodeSuminkJson(view, view.autoCheck, { asks: view.asks, notes: view.notes, context: view.context });
  }

  /** Replaces the document with parsed `.sumink` / legacy `.inkboard` JSON. Throws when it can't be read. */
  loadJson(
    jsonText: string,
    name: string | null,
    handle: FileHandleLike | null = null,
    markDirty = false,
    path: string | null = null,
  ): { hasAutoCheck: boolean } {
    const state = this.engine.decodeSuminkJson(jsonText);
    const { autoCheck, asks, notes, context, ...board } = state;
    this.board = board;
    this.autoCheck = autoCheck;
    // A request cannot survive a reload: `pending` comes back as `interrupted` (重试 offered).
    this.asks = (asks ?? []).map((a) => (a.status === 'pending' ? { ...a, status: 'interrupted' as const } : a));
    this.notes = notes ?? [];
    this.context = context ?? null;
    this.documentEpoch += 1;
    this.documentSerial += 1;
    this.selection = new Set();
    this.history.clear();
    this.docName = name;
    this.fileHandle = handle;
    this.filePath = path;
    this.fileDirty = markDirty;
    this.lastSyncedHash = path && !markDirty ? textDigest(jsonText) : null;
    this.editSeq += 1;
    this.world = { width: MIN_CANVAS.width, height: MIN_CANVAS.height };
    this.growWorld();
    if (this.notes.length) this.growWorld(this.notes.reduce<Rect | null>((r, n) => unionRect(r, { x: n.x, y: n.y, width: n.width, height: NOTE_ESTIMATED_HEIGHT }), null));
    this.layout = null;
    this.viewport = this.clampViewport({ ...this.viewport, x: 0, y: 0 });
    this.emit(ALL_CHANGES);
    this.onDocumentReplaced?.();
    return { hasAutoCheck: autoCheck !== undefined };
  }

  newBoard(): void {
    this.board = emptyBoard();
    this.autoCheck = undefined;
    this.asks = [];
    this.notes = [];
    this.context = null;
    this.documentEpoch += 1;
    this.documentSerial += 1;
    this.selection = new Set();
    this.history.clear();
    this.docName = null;
    this.fileHandle = null;
    this.filePath = null;
    this.fileDirty = false;
    this.lastSyncedHash = null;
    this.editSeq += 1;
    this.world = { width: MIN_CANVAS.width, height: MIN_CANVAS.height };
    this.layout = null;
    this.viewport = this.clampViewport({ ...this.viewport, x: 0, y: 0, scale: 1 });
    this.scheduleAutosave();
    this.emit(ALL_CHANGES);
    this.onDocumentReplaced?.();
  }

  /**
   * The document was just written to `path` / `handle` (保存 / 另存为 / 新建到文件夹). Clears the
   * dirty flag and refreshes the IndexedDB copy; the file itself is not written again.
   *
   * Dialogs and writes take time: pass what `documentSerial` / `editSeq` were when the content was
   * taken. If another document is open by now nothing changes (returns false); if this one was
   * edited meanwhile it is bound to the file but stays dirty, and autosave writes the newer edits.
   */
  markFileSaved(name: string, handle: FileHandleLike | null, path: string | null = null, options: MarkFileSavedOptions = {}): boolean {
    if (options.expectedSerial !== undefined && options.expectedSerial !== this.documentSerial) return false;
    const edited = options.expectedEditSeq !== undefined && options.expectedEditSeq !== this.editSeq;
    this.docName = name;
    this.fileHandle = handle;
    this.filePath = path;
    this.fileDirty = edited;
    this.lastSyncedHash = !path ? null : options.syncedHash ?? (edited ? null : textDigest(this.serialize()));
    this.editSeq += 1;
    this.scheduleAutosave();
    this.emit(Change.ui);
    return true;
  }

  /** Edits autosave into a file: a desktop path or a writable File System Access handle. */
  get hasBoundFile(): boolean {
    return Boolean(this.filePath) || Boolean(this.fileHandle?.createWritable);
  }

  /** Drafts are not kept beyond this page (IndexedDB unavailable). */
  get draftMemoryOnly(): boolean {
    return this.storage?.persistent === false;
  }

  /** Whether other tabs with drafts of their own are open. */
  async otherTabs(): Promise<OtherTabs> {
    return (await this.storage?.otherTabs?.()) ?? 'unknown';
  }

  /** Installs (or removes) the bound-file writer used by autosave. */
  setAutoSaveFile(fn: AppStoreOptions['autoSaveFile'] | null): void {
    this.autoSaveFile = fn ?? null;
  }

  // MARK: - Autosave

  /** Restores the autosaved board; false when there is none (or it can't be read). */
  async restoreAutosave(options: RestoreAutosaveOptions = {}): Promise<boolean> {
    if (!this.storage) return false;
    try {
      const doc = await this.storage.load();
      if (!doc) return false;
      if (doc.path && options.readDiskFile) {
        await this.restoreBoundDocument(doc, doc.path, options.readDiskFile, options.confirmOverwriteDraft);
      } else {
        this.restoreCached(doc, doc.path || null);
      }
      return true;
    } catch {
      return false;
    }
  }

  /** Loads the cached copy as it was left, bound to `path`. */
  private restoreCached(doc: StoredDocument, path: string | null): void {
    const dirty = doc.fileDirty === true;
    this.loadJson(doc.json, doc.name || null, null, dirty, path);
    if (path && doc.syncedHash) this.lastSyncedHash = doc.syncedHash;
    // A bound file whose last edits never reached the disk must not claim to be saved.
    this.saveStatus = dirty && path ? 'unsaved' : 'saved';
    this.emit(Change.ui);
  }

  /**
   * The cached document belongs to a file that may have changed, moved or gone since. The file
   * wins unless the draft has edits it lacks; a draft that no longer matches its file is kept
   * unbound, so autosave can never write it over the newer file.
   */
  private async restoreBoundDocument(
    doc: StoredDocument,
    path: string,
    readDiskFile: NonNullable<RestoreAutosaveOptions['readDiskFile']>,
    confirmOverwriteDraft: RestoreAutosaveOptions['confirmOverwriteDraft'],
  ): Promise<void> {
    const disk = await readDiskFile(path).catch(() => null);
    const name = doc.name || copy.app.untitledBoard;
    const keepUnbound = (message: string) => {
      this.restoreCached({ ...doc, fileDirty: true }, null);
      this.refreshCacheSoon();
      this.toast(message, 'info', 8000);
    };
    const askOverwrite = async (): Promise<boolean> => {
      try {
        return (await confirmOverwriteDraft?.(name)) === true;
      } catch {
        return false; // otherwise the restore would fail, and the draft with it
      }
    };
    const loadDisk = (content: string) => {
      this.loadJson(content, doc.name || null, null, false, path);
      this.saveStatus = 'saved';
      if (doc.fileDirty === true || content !== doc.json || doc.syncedHash !== this.lastSyncedHash) this.refreshCacheSoon();
      this.emit(Change.ui);
    };
    if (!disk || !this.isReadableBoard(disk.content)) {
      keepUnbound(copy.toasts.boundFileUnavailable(name));
    } else if (doc.syncedHash && textDigest(disk.content) === doc.syncedHash && disk.content !== doc.json) {
      // Untouched since: the cached copy is the file plus its unwritten edits (or, when it is
      // clean, plus quiet state such as the reader position).
      this.restoreCached(doc, path);
    } else if (doc.fileDirty !== true || disk.content === doc.json) {
      loadDisk(disk.content);
    } else if (await askOverwrite()) {
      loadDisk(disk.content);
    } else {
      keepUnbound(copy.toasts.draftKeptUnbound(name));
    }
  }

  private isReadableBoard(content: string): boolean {
    try {
      this.engine.decodeSuminkJson(content);
      return true;
    } catch {
      return false;
    }
  }

  /** Rewrites the IndexedDB copy after a restore that changed what it should say (status unchanged). */
  private refreshCacheSoon(): void {
    if (this.autosaveTimer) clearTimeout(this.autosaveTimer);
    this.autosaveTimer = setTimeout(() => void this.flushAutosave(), this.autosaveDelay);
  }

  private get canAutosave(): boolean {
    return this.storage !== null || this.autoSaveFile !== null;
  }

  scheduleAutosave(): void {
    if (!this.canAutosave) return;
    this.saveStatus = 'unsaved';
    if (this.autosaveTimer) clearTimeout(this.autosaveTimer);
    this.autosaveTimer = setTimeout(() => void this.flushAutosave(), this.autosaveDelay);
  }

  /**
   * Writes pending changes now (also called when the page is hidden, before a document is
   * replaced, and by the debounce timer). Passes run one at a time; edits arriving during a pass
   * queue exactly one more, and the returned promise resolves once the queue has drained.
   */
  async flushAutosave(): Promise<void> {
    if (!this.canAutosave) return;
    if (this.autosaveTimer) {
      clearTimeout(this.autosaveTimer);
      this.autosaveTimer = null;
      this.flushPending = true;
    } else if (!this.flushLoop && (this.saveStatus !== 'saved' || (this.fileDirty && this.hasBoundFile && this.autoSaveFile))) {
      // A failed earlier pass, a restored unsaved file, or a writer installed after the edits.
      this.flushPending = true;
    }
    if (!this.flushLoop) {
      if (!this.flushPending) return;
      this.flushLoop = this.runFlushLoop();
    }
    await this.flushLoop;
  }

  /**
   * Cancels a debounced autosave and waits for an in-flight pass, so a manual 保存 never races an
   * autosave on the same file. Call `scheduleAutosave()` afterwards if the manual save is cancelled.
   */
  async waitForAutosave(): Promise<void> {
    if (this.autosaveTimer) {
      clearTimeout(this.autosaveTimer);
      this.autosaveTimer = null;
    }
    this.flushPending = false;
    if (this.flushLoop) await this.flushLoop;
  }

  private async runFlushLoop(): Promise<void> {
    try {
      while (this.flushPending) {
        this.flushPending = false;
        await this.flushOnce();
      }
    } finally {
      // Runs in the same tick as the last `flushPending` check: a caller that queued a pass
      // either got it picked up above or finds no loop and starts a new one.
      this.flushLoop = null;
    }
  }

  /** One autosave pass: the bound file (when edited), then the IndexedDB crash-recovery copy. */
  private async flushOnce(): Promise<void> {
    const epoch = this.documentEpoch;
    const serial = this.documentSerial;
    const seq = this.editSeq;
    const wasDirty = this.fileDirty;
    const path = this.filePath;
    const handle = this.fileHandle;
    const name = this.docName ?? '';
    const writer = this.autoSaveFile;
    const json = this.serialize();
    this.saveStatus = 'saving';
    this.emit(Change.ui);

    let ok = true;
    let wroteFile = false;
    if (wasDirty && writer && this.hasBoundFile) {
      try {
        await writer({ path, handle: path ? null : handle, content: json, suggestedName: name || copy.app.untitledBoard });
        wroteFile = true;
        if (path && this.documentSerial === serial && this.filePath === path) this.lastSyncedHash = textDigest(json);
        // Edits that arrived while writing keep the document dirty (the next pass saves them).
        if (this.documentEpoch === epoch && this.editSeq === seq) this.fileDirty = false;
      } catch (error) {
        console.warn('[sumink] autosave to file failed', error);
        ok = false;
      }
    }
    // The document was replaced while the file was being written: its own pass takes over.
    if (this.documentEpoch !== epoch) return;

    if (this.storage) {
      try {
        await this.storage.save({
          json,
          name,
          updatedAt: Date.now(),
          // This snapshot matches the file on disk when it was just written.
          fileDirty: wasDirty && !wroteFile,
          ...(path ? { path } : {}),
          ...(path && this.filePath === path && this.lastSyncedHash ? { syncedHash: this.lastSyncedHash } : {}),
        });
      } catch {
        // Only the IndexedDB copy failed: a bound file written above is still saved.
        if (!wroteFile) ok = false;
      }
    }
    if (this.documentEpoch !== epoch) return;
    if (!ok) this.saveStatus = 'unsaved';
    else if (!this.autosaveTimer && !this.flushPending) this.saveStatus = 'saved';
    this.emit(Change.ui);
  }

  // MARK: - Layout overlay (显示分块)

  private scheduleLayout(): void {
    if (!this.prefs.showBlocks) {
      if (this.layout) {
        this.layout = null;
        this.layoutBoard = null;
        this.emit(Change.layout);
      }
      return;
    }
    if (this.layoutBoard === this.board && this.layoutGroups === this.prefs.useAiGroups) return;
    if (this.layoutTimer) return;
    // First computation runs right away; later ones are debounced so writing stays smooth.
    const delay = this.layout ? 120 : 0;
    this.layoutTimer = setTimeout(() => {
      this.layoutTimer = null;
      this.computeLayout();
    }, delay);
  }

  computeLayout(): LayoutOverlay | null {
    if (!this.prefs.showBlocks) return null;
    const board = this.board;
    const useGroups = this.prefs.useAiGroups;
    try {
      const view = geometryView(board);
      const result = this.engine.analyzeLayout(view, { useGroups });
      const pages = this.engine.assemblePages(result.blocks);
      const aiLabels = new Set<string>();
      if (useGroups) {
        result.blocks.forEach((block, i) => {
          if (isAiGrouped(block, board)) aiLabels.add(`${i + 1}`);
          block.children.forEach((child, j) => {
            if (isAiGrouped(child, board)) aiLabels.add(`${i + 1}.${j + 1}`);
          });
        });
      }
      this.layout = { blocks: result.blocks, pages, aiLabels, textHeight: result.textHeight };
    } catch (error) {
      console.error('[sumink] layout failed', error);
      this.layout = null;
    }
    this.layoutBoard = board;
    this.layoutGroups = useGroups;
    this.emit(Change.layout);
    return this.layout;
  }

  // MARK: - Toasts

  /** Shows a toast; `action` adds a button (e.g. 「撤销」) that also dismisses it. Returns its id. */
  toast(message: string, tone: ToastTone = 'info', duration = 2600, action?: ToastAction): number {
    const id = ++this.toastSeq;
    const toast: Toast = { id, message, tone };
    if (action) {
      toast.action = {
        label: action.label,
        onClick: () => {
          this.dismissToast(id);
          action.onClick();
        },
      };
    }
    this.toasts = [...this.toasts.slice(-2), toast];
    this.emit(Change.ui);
    setTimeout(() => this.dismissToast(id), duration);
    return id;
  }

  dismissToast(id: number): void {
    const next = this.toasts.filter((t) => t.id !== id);
    if (next.length === this.toasts.length) return;
    this.toasts = next;
    this.emit(Change.ui);
  }

  dispose(): void {
    if (this.autosaveTimer) clearTimeout(this.autosaveTimer);
    if (this.layoutTimer) clearTimeout(this.layoutTimer);
    this.listeners.clear();
  }
}

/** A block made from an AI group: more than half of its ink is in one `groups` entry. */
export function isAiGrouped(block: InkBlock, board: Board): boolean {
  if (block.imageIds.length > 0 || block.strokeIds.length === 0) return false;
  const ids = new Set(block.strokeIds);
  return board.groups.some((g) => g.strokes.filter((id) => ids.has(id)).length * 2 > ids.size);
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

export { isBoardEmpty };
