import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AskRecord, AutoCheckStateRecord, BoardContextRecord, InkPoint, PinnedNoteRecord } from '../wasm/contract';
import { deriveAskGeometry, hasExportableContent, rectToTuple } from './board';
import { createFallbackEngine } from '../wasm/fallbackEngine';
import { eraseStrokes } from './erase';
import { defaultPreferences } from './preferences';
import { MemoryStorage } from './storage';
import { ALL_CHANGES, AppStore, Change, MIN_CANVAS, CANVAS_MARGIN } from './store';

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
