import { describe, expect, it } from 'vitest';
import type { InkPoint } from '../wasm/contract';
import { createFallbackEngine } from '../wasm/fallbackEngine';
import { deriveAskGeometry } from '../model/board';
import { defaultPreferences } from '../model/preferences';
import { AppStore, NOTE_DEFAULT_WIDTH } from '../model/store';
import { AskManager, MAX_CONCURRENT_ASKS, NOTE_GAP, noteContent, type AskService } from './askManager';
import type { AskAnswer, AskSelectionParams } from './transcriber';
import { CancelledError } from './types';

const engine = createFallbackEngine();
const BLACK = { red: 0, green: 0, blue: 0, alpha: 255 };

function line(x0: number, y0: number, x1: number, y1: number, n = 20): InkPoint[] {
  return Array.from({ length: n }, (_, i) => ({ x: x0 + ((x1 - x0) * i) / (n - 1), y: y0 + ((y1 - y0) * i) / (n - 1), pressure: 0.6 }));
}

interface Call {
  params: AskSelectionParams;
  resolve: (text: string) => void;
  reject: (error: unknown) => void;
  aborted: boolean;
}

/** Every request waits until the test answers it (or it is aborted). */
class FakeAskService implements AskService {
  readonly calls: Call[] = [];
  latex: Array<{ resolve: (latex: string | null) => void; signal?: AbortSignal }> = [];

  askSelection(params: AskSelectionParams): Promise<AskAnswer> {
    return new Promise<AskAnswer>((resolve, reject) => {
      const call: Call = {
        params,
        aborted: false,
        resolve: (text) => resolve({ text, model: 'ask-model', citations: [], sources: [], usedTools: false }),
        reject,
      };
      params.signal?.addEventListener('abort', () => {
        call.aborted = true;
        reject(new CancelledError());
      });
      this.calls.push(call);
    });
  }

  convertSelectionFormula(_board: unknown, _ids: ReadonlySet<string>, signal?: AbortSignal): Promise<string | null> {
    return new Promise((resolve, reject) => {
      signal?.addEventListener('abort', () => reject(new CancelledError()));
      this.latex.push({ resolve, signal });
    });
  }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function setup(maxConcurrent?: number) {
  const store = new AppStore({ engine, initialPreferences: defaultPreferences(false) });
  store.setViewportSize(1000, 800);
  const service = new FakeAskService();
  let clock = 1000;
  const manager = new AskManager({ store, service, maxConcurrent, now: () => ++clock });
  const ink = (y: number) => store.addStroke(line(10, y, 200, y + 20), 2.6, BLACK)!;
  return { store, service, manager, ink };
}

describe('AskManager: lifecycle', () => {
  it('creates a pending ask framed at the selection, answers it in the background and marks it unread', async () => {
    const t = setup();
    const a = t.ink(0);
    const b = t.ink(40);
    const id = t.manager.startAsk({ strokeIds: [a.id, b.id, 'GONE'], imageIds: [], question: ' 为什么？ ' })!;
    expect(id).toMatch(/^[0-9A-F-]{36}$/);
    const record = t.store.ask(id)!;
    expect(record).toMatchObject({ status: 'pending', dismissed: false, strokeIds: [a.id, b.id], imageIds: [] });
    expect(record.turns).toEqual([{ role: 'user', content: '为什么？', createdAt: expect.any(Number) }]);
    const geometry = deriveAskGeometry(t.store.board, record);
    expect(geometry.state).toBe('fresh');
    expect(record.lastCompleteBounds).toEqual([geometry.bounds!.x, geometry.bounds!.y, geometry.bounds!.width, geometry.bounds!.height]);

    await flush();
    expect(t.service.calls).toHaveLength(1);
    expect(t.service.calls[0].params).toMatchObject({ question: '为什么？', historyTurns: [], allowTools: false });
    expect(t.manager.snapshot().runningAskIds).toEqual([id]);
    t.service.calls[0].resolve('因为 $a=b$');
    await flush();
    expect(t.store.ask(id)).toMatchObject({ status: 'ready', unread: true, model: 'ask-model' });
    expect(t.store.ask(id)!.turns.at(-1)).toMatchObject({ role: 'assistant', content: '因为 $a=b$' });
    expect(t.store.snapshot().unreadAskCount).toBe(1);
    t.manager.setOpenAsk(id);
    expect(t.store.ask(id)!.unread).toBe(false);
  });

  it('returns null when none of the ids is on the board', () => {
    const t = setup();
    expect(t.manager.startAsk({ strokeIds: ['nope'], imageIds: [], question: '' })).toBeNull();
    expect(t.store.asks).toHaveLength(0);
  });

  it(`runs at most ${MAX_CONCURRENT_ASKS} asks at once; the rest wait in order`, async () => {
    const t = setup();
    const ids = [0, 40, 80, 120].map((y) => t.manager.startAsk({ strokeIds: [t.ink(y).id], imageIds: [], question: `q${y}` })!);
    await flush();
    expect(t.service.calls).toHaveLength(3);
    expect(t.manager.snapshot().runningAskIds).toEqual(ids.slice(0, 3));
    expect(t.manager.snapshot().queuedAskIds).toEqual([ids[3]]);
    t.service.calls[1].resolve('done');
    await flush();
    expect(t.service.calls).toHaveLength(4);
    expect(t.service.calls[3].params.question).toBe('q120');
  });

  it('取消 frees the slot even when the request is stuck and ignores its abort signal', async () => {
    const t = setup(1);
    t.service.askSelection = (params) => {
      t.service.calls.push({ params, aborted: false, resolve: () => undefined, reject: () => undefined });
      return new Promise(() => undefined);
    };
    const stuck = t.manager.startAsk({ strokeIds: [t.ink(0).id], imageIds: [], question: 'stuck' })!;
    const next = t.manager.startAsk({ strokeIds: [t.ink(40).id], imageIds: [], question: 'next' })!;
    await flush();
    expect(t.manager.snapshot().runningAskIds).toEqual([stuck]);
    t.manager.cancelAsk(stuck);
    await flush();
    expect(t.manager.snapshot().runningAskIds).toEqual([next]);
    expect(t.service.calls.map((c) => c.params.question)).toEqual(['stuck', 'next']);
  });

  it('follow-ups of one ask run strictly one after another, with the earlier turns as history', async () => {
    const t = setup();
    const id = t.manager.startAsk({ strokeIds: [t.ink(0).id], imageIds: [], question: '第一问' })!;
    await flush();
    expect(t.manager.sendFollowUp(id, '  追问一 ')).toBe(true);
    expect(t.manager.sendFollowUp(id, '追问二')).toBe(true);
    expect(t.manager.sendFollowUp(id, '   ')).toBe(false);
    await flush();
    expect(t.service.calls).toHaveLength(1); // serial: nothing in parallel
    expect(t.manager.snapshot().pendingFollowUps[id]).toEqual(['追问一', '追问二']);

    t.service.calls[0].resolve('答一');
    await flush();
    expect(t.service.calls).toHaveLength(2);
    expect(t.service.calls[1].params.question).toBe('追问一');
    expect(t.service.calls[1].params.historyTurns.map((x) => [x.role, x.content])).toEqual([
      ['user', '第一问'],
      ['assistant', '答一'],
    ]);
    t.service.calls[1].resolve('答二');
    await flush();
    t.service.calls[2].resolve('答三');
    await flush();
    expect(t.store.ask(id)!.turns.map((x) => x.content)).toEqual(['第一问', '答一', '追问一', '答二', '追问二', '答三']);
    expect(t.store.ask(id)!.status).toBe('ready');
  });

  it('closing the popover never cancels; a reply landing while closed is unread', async () => {
    const t = setup();
    const id = t.manager.startAsk({ strokeIds: [t.ink(0).id], imageIds: [], question: '' })!;
    t.manager.setOpenAsk(id);
    await flush();
    t.service.calls[0].resolve('a');
    await flush();
    expect(t.store.ask(id)!.unread).toBe(false); // open while it arrived

    t.manager.sendFollowUp(id, 'b?');
    await flush();
    t.manager.setOpenAsk(null); // closed mid-request
    expect(t.service.calls[1].aborted).toBe(false);
    t.service.calls[1].resolve('b!');
    await flush();
    expect(t.store.ask(id)).toMatchObject({ status: 'ready', unread: true });
  });

  it('cancelAsk aborts; a new ask without an answer is removed, an answered one keeps its answers', async () => {
    const t = setup();
    const fresh = t.manager.startAsk({ strokeIds: [t.ink(0).id], imageIds: [], question: 'x' })!;
    await flush();
    expect(t.manager.cancelAsk(fresh)).toBe(true);
    expect(t.service.calls[0].aborted).toBe(true);
    expect(t.store.ask(fresh)).toBeNull();

    const answered = t.manager.startAsk({ strokeIds: [t.ink(60).id], imageIds: [], question: 'y' })!;
    await flush();
    t.service.calls[1].resolve('答');
    await flush();
    t.manager.sendFollowUp(answered, '再问');
    await flush();
    t.manager.cancelAsk(answered);
    await flush();
    expect(t.store.ask(answered)!.turns.map((x) => x.content)).toEqual(['y', '答']);
    expect(t.store.ask(answered)!.status).toBe('ready');
    expect(t.manager.cancelAsk(answered)).toBe(false);
  });

  it('a failed request is an error with a message (retry with reask)', async () => {
    const t = setup();
    const id = t.manager.startAsk({ strokeIds: [t.ink(0).id], imageIds: [], question: 'x' })!;
    await flush();
    t.service.calls[0].reject(new Error('API 返回错误（500）。\nmore'));
    await flush();
    expect(t.store.ask(id)).toMatchObject({ status: 'error', errorMessage: 'API 返回错误（500）。', unread: true });
    expect(t.manager.reask(id)).toBe(true);
    await flush();
    expect(t.service.calls).toHaveLength(2);
    expect(t.service.calls[1].params.historyTurns).toEqual([]);
    t.service.calls[1].resolve('ok');
    await flush();
    expect(t.store.ask(id)!.status).toBe('ready');
    expect(t.store.ask(id)!.errorMessage).toBeUndefined();
  });
});

describe('AskManager: documents and epochs', () => {
  it('opening a new board aborts requests and drops late replies', async () => {
    const t = setup();
    const id = t.manager.startAsk({ strokeIds: [t.ink(0).id], imageIds: [], question: 'x' })!;
    await flush();
    const call = t.service.calls[0];
    t.store.newBoard();
    expect(call.aborted).toBe(true);
    call.resolve('late');
    await flush();
    expect(t.store.asks).toHaveLength(0);
    expect(t.store.ask(id)).toBeNull();
    expect(t.manager.snapshot().runningAskIds).toEqual([]);
  });

  it('a late reply after loading another document never lands there (same ask id included)', async () => {
    const t = setup();
    const id = t.manager.startAsk({ strokeIds: [t.ink(0).id], imageIds: [], question: 'x' })!;
    await flush();
    const json = t.store.serialize(); // the same document, reopened
    const call = t.service.calls[0];
    t.store.loadJson(json, 'again');
    expect(t.store.ask(id)?.status).toBe('interrupted');
    call.resolve('late');
    await flush();
    expect(t.store.ask(id)!.turns).toHaveLength(1);
  });

  it('清空画板 interrupts pending asks of the document (kept, orphaned)', async () => {
    const t = setup();
    const id = t.manager.startAsk({ strokeIds: [t.ink(0).id], imageIds: [], question: 'x' })!;
    await flush();
    t.store.clearBoard();
    expect(t.service.calls[0].aborted).toBe(true);
    expect(t.store.ask(id)!.status).toBe('interrupted');
    expect(deriveAskGeometry(t.store.board, t.store.ask(id)!).state).toBe('orphaned');
    t.store.undo();
    expect(deriveAskGeometry(t.store.board, t.store.ask(id)!).state).toBe('fresh');
    expect(t.manager.reask(id)).toBe(true);
    await flush();
    expect(t.service.calls).toHaveLength(2);
  });

  it('the LaTeX preview of the previous document is dropped', async () => {
    const t = setup();
    const s = t.ink(0);
    const anchor = { x: 0, y: 0, width: 10, height: 10 };
    const pending = t.manager.convertSelectionLatex([s.id], anchor);
    expect(t.manager.snapshot().latexPreview).toMatchObject({ status: 'loading', anchor });
    t.store.newBoard();
    expect(t.manager.snapshot().latexPreview).toBeNull();
    t.service.latex[0].resolve('x^2');
    expect(await pending).toBeNull();
    expect(t.manager.snapshot().latexPreview).toBeNull();

    const s2 = t.ink(0);
    const second = t.manager.convertSelectionLatex([s2.id], anchor);
    t.service.latex[1].resolve('\\frac{a}{b}');
    expect(await second).toBe('\\frac{a}{b}');
    expect(t.manager.snapshot().latexPreview).toMatchObject({ status: 'ready', latex: '\\frac{a}{b}' });
    t.manager.closeLatexPreview();
    expect(t.manager.snapshot().latexPreview).toBeNull();
  });
});

describe('AskManager: stale, dismiss, pin', () => {
  it('reask of a stale ask starts over on the surviving ink and is fresh again', async () => {
    const t = setup();
    const a = t.ink(0);
    const b = t.ink(40);
    const id = t.manager.startAsk({ strokeIds: [a.id, b.id], imageIds: [], question: '为什么' })!;
    await flush();
    t.service.calls[0].resolve('答');
    await flush();
    t.store.setSelection([b.id]);
    t.store.deleteSelection();
    expect(deriveAskGeometry(t.store.board, t.store.ask(id)!).state).toBe('stale');
    expect(t.manager.reask(id)).toBe(true);
    const record = t.store.ask(id)!;
    expect(record.strokeIds).toEqual([a.id]);
    expect(record.turns.map((x) => x.content)).toEqual(['为什么']);
    expect(deriveAskGeometry(t.store.board, record).state).toBe('fresh');
    await flush();
    expect(t.service.calls[1].params.selectionIds).toEqual([a.id]);
  });

  it('忽略 hides the frame with an undo toast; restore brings it back', () => {
    const t = setup();
    const id = t.manager.startAsk({ strokeIds: [t.ink(0).id], imageIds: [], question: '' })!;
    expect(t.manager.dismissAsk(id)).toBe(true);
    expect(t.store.ask(id)!.dismissed).toBe(true);
    const toast = t.store.toasts.at(-1)!;
    expect(toast.action?.label).toBe('撤销');
    toast.action!.onClick();
    expect(t.store.ask(id)!.dismissed).toBe(false);
  });

  it('pinning is idempotent per ask, hides the frame, and deleting the note keeps it hidden', async () => {
    const t = setup();
    const s = t.ink(0);
    const id = t.manager.startAsk({ strokeIds: [s.id], imageIds: [], question: '为什么成立？' })!;
    expect(t.manager.pinAsk(id)).toBeNull(); // no answer yet
    await flush();
    t.service.calls[0].resolve('因为 $x$');
    await flush();

    const note = t.manager.pinAsk(id)!;
    const bounds = deriveAskGeometry(t.store.board, t.store.ask(id)!).bounds!;
    expect(note).toMatchObject({ askId: id, x: bounds.x + bounds.width + NOTE_GAP, y: bounds.y, width: NOTE_DEFAULT_WIDTH, markdown: '因为 $x$', title: '为什么成立？', collapsed: false });
    expect(t.store.ask(id)!.dismissed).toBe(true);

    // Moved, then pinned again after a follow-up: the same note, updated, still where it was put.
    t.store.moveNote(note.id, 900, 50);
    t.manager.sendFollowUp(id, '再解释');
    await flush();
    t.service.calls[1].resolve('补充');
    await flush();
    const again = t.manager.pinAsk(id)!;
    expect(t.store.notes).toHaveLength(1);
    expect(again.id).toBe(note.id);
    expect(again).toMatchObject({ x: 900, y: 50 });
    expect(again.markdown).toContain('因为 $x$');
    expect(again.markdown).toContain('**追问：** 再解释');
    expect(again.markdown).toContain('补充');

    t.store.removeNote(note.id);
    expect(t.store.ask(id)!.dismissed).toBe(true); // 1A: stays hidden
  });

  it('noteContent: one round → the answer; several → condensed Q/A rounds', () => {
    expect(noteContent([{ role: 'user', content: '', createdAt: 1 }, { role: 'assistant', content: 'A', createdAt: 2 }])).toEqual({ title: 'AI 便签', markdown: 'A' });
    const multi = noteContent([
      { role: 'user', content: '一个很长很长很长很长很长很长很长很长很长很长很长的问题', createdAt: 1 },
      { role: 'assistant', content: 'A1', createdAt: 2 },
      { role: 'user', content: 'Q2', createdAt: 3 },
      { role: 'assistant', content: 'A2', createdAt: 4 },
      { role: 'user', content: 'unanswered', createdAt: 5 },
    ]);
    expect(multi.title.endsWith('…')).toBe(true);
    expect(multi.markdown).toBe('**问题：** 一个很长很长很长很长很长很长很长很长很长很长很长的问题\n\nA1\n\n---\n\n**追问：** Q2\n\nA2');
  });
});
