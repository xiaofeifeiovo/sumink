/**
 * 局部提问 scheduler — independent of the controller's single `job` (全局转换 / 识别分块 never block
 * it and are never interrupted by it).
 *
 * - Up to `maxConcurrent` (3) asks run at once; more wait in a FIFO.
 * - Turns of one ask (the question, then follow-ups) run strictly one after another.
 * - Every request is bound to `documentEpoch + askId + turnIndex`: opening / creating / clearing a
 *   document aborts everything and late replies are dropped.
 * - Closing the popover never cancels a request; a reply landing while its ask is not open marks it
 *   `unread`. Only `cancelAsk` (the user's 取消) aborts.
 *
 * Records live in `AppStore.asks` (document metadata, never undone by ⌘Z); this class only keeps
 * runtime state (queues, abort controllers, the LaTeX preview bubble).
 */
import type { AskRecord, AskTurnRecord, LayoutResult, PinnedNoteRecord, Rect } from '../wasm/contract';
import { boundsOfIds, deriveAskGeometry, rectToTuple } from '../model/board';
import { newId } from '../model/ids';
import { NOTE_DEFAULT_WIDTH, type AppStore } from '../model/store';
import { copy } from '../ui/copy';
import type { FrozenReferenceSnapshot } from './referenceStore';
import type { AskAnswer, AskSelectionParams } from './transcriber';
import { errorMessage, isCancelled, raceAbort } from './types';

/** What the manager needs from the transcriber (tests pass a scripted fake). */
export interface AskService {
  askSelection(params: AskSelectionParams): Promise<AskAnswer>;
  convertSelectionFormula(board: AskSelectionParams['board'], selectionIds: ReadonlySet<string>, signal?: AbortSignal): Promise<string | null>;
}

export interface AskManagerOptions {
  store: AppStore;
  service: AskService;
  /** References frozen for a request starting now (null = none attached). */
  references?: () => FrozenReferenceSnapshot | null;
  /** 「局部提问使用参考资料工具」 (L2). */
  allowTools?: () => boolean;
  /** Desktop ACP sandbox key of the open document. */
  docHash?: () => string | null;
  /** Current block layout (context crop). */
  layout?: () => LayoutResult | null;
  maxConcurrent?: number;
  now?: () => number;
}

export interface FromAutoCheck {
  tag: string;
  summary: string;
}

export interface StartAskRequest {
  strokeIds: readonly string[];
  imageIds: readonly string[];
  question: string;
  fromAutoCheck?: FromAutoCheck;
}

export type LatexPreviewState = {
  /** Where to anchor the bubble (the selection, canvas units). */
  anchor: Rect;
  status: 'loading' | 'ready' | 'error';
  latex?: string;
  error?: string;
  epoch: number;
} | null;

export interface AskManagerSnapshot {
  version: number;
  /** The ask whose popover is open. */
  openAskId: string | null;
  /** Asks with a request running now. */
  runningAskIds: readonly string[];
  /** Asks waiting for a free slot or for their previous turn. */
  queuedAskIds: readonly string[];
  /** Follow-ups typed while an earlier turn of the same ask was still running (not yet in `turns`). */
  pendingFollowUps: Readonly<Record<string, readonly string[]>>;
  latexPreview: LatexPreviewState;
}

interface Task {
  askId: string;
  /** Index of this turn's user message in `turns`, fixed when the task starts. */
  turnIndex: number;
  /** The question of this turn. */
  question: string;
  epoch: number;
  /** The user turn is already in `turns` (first question, or a follow-up typed while idle). */
  userTurnAdded: boolean;
}

interface Running {
  task: Task;
  controller: AbortController;
  cancelledByUser: boolean;
}

export const MAX_CONCURRENT_ASKS = 3;
export const NOTE_GAP = 24;
const NOTE_TITLE_CHARS = 24;

export class AskManager {
  readonly store: AppStore;
  private readonly service: AskService;
  private readonly references: () => FrozenReferenceSnapshot | null;
  private readonly allowTools: () => boolean;
  private readonly docHash: () => string | null;
  private readonly layout: () => LayoutResult | null;
  private readonly maxConcurrent: number;
  private readonly now: () => number;

  /** Tasks per ask, oldest first (the head runs when a slot is free). */
  private readonly queues = new Map<string, Task[]>();
  /** Asks waiting for a slot, in arrival order. */
  private ready: string[] = [];
  private readonly running = new Map<string, Running>();
  private readonly fromAutoCheck = new Map<string, FromAutoCheck>();
  private epoch: number;
  private openAskId: string | null = null;
  private latexPreview: LatexPreviewState = null;
  private latexController: AbortController | null = null;
  private latexToken = 0;
  private version = 0;
  private cache: AskManagerSnapshot | null = null;
  private readonly listeners = new Set<() => void>();
  private readonly unsubscribe: () => void;

  constructor(options: AskManagerOptions) {
    this.store = options.store;
    this.service = options.service;
    this.references = options.references ?? (() => null);
    this.allowTools = options.allowTools ?? (() => false);
    this.docHash = options.docHash ?? (() => null);
    this.layout = options.layout ?? (() => null);
    this.maxConcurrent = Math.max(1, options.maxConcurrent ?? MAX_CONCURRENT_ASKS);
    this.now = options.now ?? (() => Date.now());
    this.epoch = this.store.documentEpoch;
    // Clearing / replacing the document moves the epoch on: everything in flight is dropped.
    this.unsubscribe = this.store.subscribe(() => {
      if (this.store.documentEpoch !== this.epoch) this.documentReplaced();
    });
  }

  dispose(): void {
    this.abortAll(false);
    this.unsubscribe();
    this.listeners.clear();
  }

  // MARK: - Observation

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  snapshot = (): AskManagerSnapshot => {
    if (!this.cache) {
      const pendingFollowUps: Record<string, string[]> = {};
      for (const [askId, tasks] of this.queues) {
        const typed = tasks.filter((t) => !t.userTurnAdded).map((t) => t.question);
        if (typed.length) pendingFollowUps[askId] = typed;
      }
      this.cache = {
        version: this.version,
        openAskId: this.openAskId,
        runningAskIds: [...this.running.keys()],
        queuedAskIds: [...this.queues.keys()].filter((id) => !this.running.has(id)),
        pendingFollowUps,
        latexPreview: this.latexPreview,
      };
    }
    return this.cache;
  };

  private changed(): void {
    this.version += 1;
    this.cache = null;
    for (const listener of [...this.listeners]) listener();
  }

  isBusy(askId: string): boolean {
    return this.running.has(askId) || (this.queues.get(askId)?.length ?? 0) > 0;
  }

  get activeCount(): number {
    return this.running.size;
  }

  // MARK: - Asking

  /**
   * A new ask about the given ink / pictures: the record (`pending`, framed at the selection's
   * bounds) is saved right away and its id returned; the request runs in the background. Null
   * when none of the ids is on the board.
   */
  startAsk(request: StartAskRequest): string | null {
    const board = this.store.board;
    const strokes = new Set(board.strokes.map((s) => s.id));
    const images = new Set(board.images.map((im) => im.id));
    const strokeIds = [...new Set(request.strokeIds)].filter((id) => strokes.has(id));
    const imageIds = [...new Set(request.imageIds)].filter((id) => images.has(id));
    const bounds = boundsOfIds(board, new Set([...strokeIds, ...imageIds]));
    if (!bounds) return null;
    const at = this.now();
    const record: AskRecord = {
      id: newId(),
      strokeIds,
      imageIds,
      lastCompleteBounds: rectToTuple(bounds),
      status: 'pending',
      dismissed: false,
      turns: [{ role: 'user', content: request.question.trim(), createdAt: at }],
      createdAt: at,
      updatedAt: at,
    };
    if (request.fromAutoCheck) this.fromAutoCheck.set(record.id, request.fromAutoCheck);
    this.store.upsertAsk(record);
    this.enqueue({ askId: record.id, turnIndex: 0, question: record.turns[0].content, epoch: this.epoch, userTurnAdded: true });
    return record.id;
  }

  /**
   * A follow-up on the same selection and context. Runs after the ask's earlier turns (never in
   * parallel with them). False for an unknown ask or an empty text.
   */
  sendFollowUp(askId: string, text: string): boolean {
    const question = text.trim();
    const record = this.store.ask(askId);
    if (!question || !record) return false;
    if (this.isBusy(askId)) {
      this.enqueue({ askId, turnIndex: -1, question, epoch: this.epoch, userTurnAdded: false });
      return true;
    }
    const turns: AskTurnRecord[] = [...record.turns, { role: 'user', content: question, createdAt: this.now() }];
    this.store.patchAsk(askId, { turns, status: 'pending', errorMessage: undefined, updatedAt: this.now() });
    this.enqueue({ askId, turnIndex: turns.length - 1, question, epoch: this.epoch, userTurnAdded: true });
    return true;
  }

  /**
   * The user's 取消: aborts the running turn and drops queued ones. A new ask without any answer is
   * removed; one with earlier answers keeps them (the unanswered question is dropped).
   */
  cancelAsk(askId: string): boolean {
    const running = this.running.get(askId);
    const queued = this.queues.get(askId);
    if (!running && !queued?.length) return false;
    this.queues.delete(askId);
    this.ready = this.ready.filter((id) => id !== askId);
    if (running) {
      running.cancelledByUser = true;
      running.controller.abort();
    }
    const record = this.store.ask(askId);
    if (record) {
      const lastAnswer = lastIndexOf(record.turns, 'assistant');
      if (lastAnswer < 0) {
        this.store.removeAsk(askId);
        this.fromAutoCheck.delete(askId);
        if (this.openAskId === askId) this.openAskId = null;
      } else {
        this.store.patchAsk(askId, { turns: record.turns.slice(0, lastAnswer + 1), status: 'ready', errorMessage: undefined, updatedAt: this.now() });
      }
    }
    this.store.toast(copy.ask.toasts.cancelled, 'info');
    this.changed();
    return true;
  }

  /**
   * 重新提问 of a stale / failed / interrupted ask (or a fresh answer to a finished one). A stale
   * ask starts over on the ink still there (and is no longer stale); a failed follow-up is retried;
   * otherwise the first question is asked again. False when nothing of it is left on the board.
   */
  reask(askId: string): boolean {
    const record = this.store.ask(askId);
    if (!record || this.isBusy(askId)) return false;
    const geometry = deriveAskGeometry(this.store.board, record);
    if (geometry.state === 'orphaned') return false;
    const at = this.now();
    const first = record.turns.find((t) => t.role === 'user') ?? { role: 'user' as const, content: '', createdAt: at };
    if (geometry.state === 'stale') {
      const index = new Set([...this.store.board.strokes.map((s) => s.id), ...this.store.board.images.map((im) => im.id)]);
      const strokeIds = record.strokeIds.filter((id) => index.has(id));
      const imageIds = record.imageIds.filter((id) => index.has(id));
      const bounds = boundsOfIds(this.store.board, new Set([...strokeIds, ...imageIds]))!;
      this.store.patchAsk(askId, {
        strokeIds,
        imageIds,
        lastCompleteBounds: rectToTuple(bounds),
        turns: [{ ...first, createdAt: at }],
        status: 'pending',
        errorMessage: undefined,
        unread: false,
        updatedAt: at,
      });
      this.enqueue({ askId, turnIndex: 0, question: first.content, epoch: this.epoch, userTurnAdded: true });
      return true;
    }
    const last = record.turns[record.turns.length - 1];
    if (last && last.role === 'user' && record.turns.length > 1) {
      // A follow-up that failed / was interrupted: try that turn again.
      this.store.patchAsk(askId, { status: 'pending', errorMessage: undefined, updatedAt: at });
      this.enqueue({ askId, turnIndex: record.turns.length - 1, question: last.content, epoch: this.epoch, userTurnAdded: true });
      return true;
    }
    this.store.patchAsk(askId, { turns: [{ ...first, createdAt: at }], status: 'pending', errorMessage: undefined, unread: false, updatedAt: at });
    this.enqueue({ askId, turnIndex: 0, question: first.content, epoch: this.epoch, userTurnAdded: true });
    return true;
  }

  // MARK: - Visibility

  /** 忽略: hides the frame and its badge (kept in 问答记录); offers 「撤销」 unless `toast: false`. */
  dismissAsk(askId: string, options: { toast?: boolean } = {}): boolean {
    const record = this.store.ask(askId);
    if (!record || record.dismissed) return false;
    this.store.patchAsk(askId, { dismissed: true, updatedAt: this.now() });
    if (this.openAskId === askId) this.setOpenAsk(null);
    if (options.toast !== false) {
      this.store.toast(copy.ask.toasts.dismissed, 'info', 5000, { label: copy.ask.toasts.undo, onClick: () => this.restoreAsk(askId) });
    }
    return true;
  }

  /** 恢复显示 (问答记录 or the undo toast). */
  restoreAsk(askId: string): boolean {
    const record = this.store.ask(askId);
    if (!record || !record.dismissed) return false;
    this.store.patchAsk(askId, { dismissed: false, updatedAt: this.now() });
    return true;
  }

  /** 问答记录 → 删除: forgets the record (a running request is aborted). */
  deleteAsk(askId: string): AskRecord | null {
    const running = this.running.get(askId);
    if (running) {
      running.cancelledByUser = true;
      running.controller.abort();
    }
    this.queues.delete(askId);
    this.ready = this.ready.filter((id) => id !== askId);
    this.fromAutoCheck.delete(askId);
    if (this.openAskId === askId) this.openAskId = null;
    const removed = this.store.removeAsk(askId);
    this.changed();
    return removed;
  }

  /** The popover shows `askId` (null = closed). Opening marks its reply read. */
  setOpenAsk(askId: string | null): void {
    if (askId === this.openAskId) {
      if (askId) this.markRead(askId);
      return;
    }
    this.openAskId = askId;
    if (askId) this.markRead(askId);
    this.changed();
  }

  markRead(askId: string): void {
    const record = this.store.ask(askId);
    if (record?.unread) this.store.patchAsk(askId, { unread: false });
  }

  // MARK: - 钉在画布上

  /**
   * Turns the ask into a pinned note, idempotently per ask: pinning again updates the same note.
   * One round → its answer; several → every round, condensed (2A). The note goes to the right of
   * the selection; the lavender frame is hidden afterwards (1A) — and stays hidden if the note is
   * deleted later. Null when there is no answer yet.
   */
  pinAsk(askId: string): PinnedNoteRecord | null {
    const record = this.store.ask(askId);
    if (!record || !record.turns.some((t) => t.role === 'assistant' && t.content.trim())) return null;
    const at = this.now();
    const { title, markdown } = noteContent(record.turns);
    const existing = this.store.notes.find((n) => n.askId === askId);
    let note: PinnedNoteRecord;
    if (existing) {
      note = { ...existing, title, markdown, updatedAt: at };
    } else {
      const geometry = deriveAskGeometry(this.store.board, record);
      const bounds = geometry.bounds ?? { x: record.lastCompleteBounds[0], y: record.lastCompleteBounds[1], width: record.lastCompleteBounds[2], height: record.lastCompleteBounds[3] };
      note = {
        id: newId(),
        askId,
        x: bounds.x + bounds.width + NOTE_GAP,
        y: bounds.y,
        width: NOTE_DEFAULT_WIDTH,
        title,
        markdown,
        collapsed: false,
        createdAt: at,
        updatedAt: at,
      };
    }
    this.store.upsertNote(note);
    if (!record.dismissed) this.store.patchAsk(askId, { dismissed: true, updatedAt: at });
    if (this.openAskId === askId) this.setOpenAsk(null);
    return note;
  }

  // MARK: - 选区转 LaTeX preview

  /**
   * LaTeX of the selection in a preview bubble at `anchor`. A newer request (or a document switch)
   * drops an older one's late reply.
   */
  async convertSelectionLatex(selectionIds: Iterable<string>, anchor: Rect): Promise<string | null> {
    const ids = new Set(selectionIds);
    this.latexController?.abort();
    const controller = new AbortController();
    this.latexController = controller;
    const token = ++this.latexToken;
    const epoch = this.epoch;
    this.latexPreview = { anchor, status: 'loading', epoch };
    this.changed();
    const current = () => token === this.latexToken && epoch === this.epoch && this.store.documentEpoch === epoch;
    try {
      const latex = await this.service.convertSelectionFormula(this.store.board, ids, controller.signal);
      if (!current()) return null;
      if (latex === null || !latex.trim()) {
        this.latexPreview = { anchor, status: 'error', error: copy.toasts.formulaEmptyBox, epoch };
        this.changed();
        return null;
      }
      this.latexPreview = { anchor, status: 'ready', latex, epoch };
      this.changed();
      return latex;
    } catch (error) {
      if (!current()) return null;
      if (isCancelled(error)) {
        this.latexPreview = null;
      } else {
        this.latexPreview = { anchor, status: 'error', error: errorMessage(error).split('\n')[0], epoch };
      }
      this.changed();
      return null;
    } finally {
      if (this.latexController === controller) this.latexController = null;
    }
  }

  closeLatexPreview(): void {
    this.latexController?.abort();
    this.latexController = null;
    this.latexToken += 1;
    if (!this.latexPreview) return;
    this.latexPreview = null;
    this.changed();
  }

  // MARK: - Document lifecycle

  /** The document was replaced or cleared: abort everything and drop late replies. */
  documentReplaced(): void {
    if (this.store.documentEpoch === this.epoch && this.running.size === 0 && this.queues.size === 0 && !this.latexPreview) return;
    this.abortAll(true);
    this.epoch = this.store.documentEpoch;
    this.changed();
  }

  /** Aborts every request; asks still on this document that were waiting become `interrupted`. */
  abortAll(markInterrupted: boolean): void {
    const touched = new Set([...this.running.keys(), ...this.queues.keys()]);
    for (const r of this.running.values()) r.controller.abort();
    this.running.clear();
    this.queues.clear();
    this.ready = [];
    this.fromAutoCheck.clear();
    this.openAskId = null;
    this.latexController?.abort();
    this.latexController = null;
    this.latexToken += 1;
    this.latexPreview = null;
    if (!markInterrupted) return;
    for (const askId of touched) {
      const record = this.store.ask(askId);
      if (record?.status === 'pending') this.store.patchAsk(askId, { status: 'interrupted', updatedAt: this.now() });
    }
  }

  // MARK: - Scheduling

  private enqueue(task: Task): void {
    const tasks = this.queues.get(task.askId);
    if (tasks) tasks.push(task);
    else this.queues.set(task.askId, [task]);
    if (!this.running.has(task.askId) && !this.ready.includes(task.askId)) this.ready.push(task.askId);
    this.changed();
    this.pump();
  }

  private pump(): void {
    while (this.running.size < this.maxConcurrent && this.ready.length > 0) {
      const askId = this.ready.shift()!;
      const tasks = this.queues.get(askId);
      const task = tasks?.shift();
      if (!task) {
        this.queues.delete(askId);
        continue;
      }
      if (tasks && tasks.length === 0) this.queues.delete(askId);
      void this.execute(task);
    }
  }

  /** The reply still belongs where it was asked: same document, same ask, same turn. */
  private isCurrent(task: Task): boolean {
    if (task.epoch !== this.epoch || this.store.documentEpoch !== task.epoch) return false;
    const record = this.store.ask(task.askId);
    if (!record) return false;
    const turn = record.turns[task.turnIndex];
    return !!turn && turn.role === 'user' && task.turnIndex === record.turns.length - 1;
  }

  private async execute(task: Task): Promise<void> {
    const controller = new AbortController();
    const entry: Running = { task, controller, cancelledByUser: false };
    this.running.set(task.askId, entry);

    let record = this.store.ask(task.askId);
    if (!record || task.epoch !== this.epoch) {
      this.finish(entry);
      return;
    }
    if (!task.userTurnAdded) {
      const turns: AskTurnRecord[] = [...record.turns, { role: 'user', content: task.question, createdAt: this.now() }];
      record = this.store.patchAsk(task.askId, { turns, status: 'pending', errorMessage: undefined, updatedAt: this.now() })!;
      task.userTurnAdded = true;
      task.turnIndex = turns.length - 1;
    } else if (record.status !== 'pending') {
      record = this.store.patchAsk(task.askId, { status: 'pending', errorMessage: undefined, updatedAt: this.now() })!;
    }
    this.changed();

    const board = this.store.board;
    const present = new Set([...board.strokes.map((s) => s.id), ...board.images.map((im) => im.id)]);
    const selectionIds = [...record.strokeIds, ...record.imageIds].filter((id) => present.has(id));
    try {
      if (selectionIds.length === 0) throw new Error(copy.ask.toasts.noSelectionAsk);
      // 取消 frees the slot at once, whatever step the request is in (rendering, reading references).
      const request = this.service.askSelection({
        board,
        layout: this.layout(),
        selectionIds,
        question: task.question,
        historyTurns: record.turns.slice(0, task.turnIndex),
        fromAutoCheck: this.fromAutoCheck.get(task.askId),
        frozenRef: this.references(),
        allowTools: this.allowTools(),
        docHash: this.docHash(),
        signal: controller.signal,
      });
      const answer = await raceAbort(request, controller.signal);
      if (entry.cancelledByUser || controller.signal.aborted || !this.isCurrent(task)) return;
      const current = this.store.ask(task.askId)!;
      const at = this.now();
      const reply: AskTurnRecord = { role: 'assistant', content: answer.text, createdAt: at };
      const citations = answer.citations.length ? answer.citations : answer.sources.map((s) => ({ refId: s.refId, ...(s.page !== undefined ? { page: s.page } : {}) }));
      if (citations.length) reply.citations = citations;
      this.store.patchAsk(task.askId, {
        turns: [...current.turns, reply],
        status: 'ready',
        errorMessage: undefined,
        model: answer.model,
        unread: this.openAskId !== task.askId,
        updatedAt: at,
      });
    } catch (error) {
      if (entry.cancelledByUser || !this.isCurrent(task)) return;
      const cancelled = isCancelled(error) || controller.signal.aborted;
      this.store.patchAsk(task.askId, {
        status: cancelled ? 'interrupted' : 'error',
        errorMessage: cancelled ? undefined : errorMessage(error).split('\n')[0],
        unread: !cancelled && this.openAskId !== task.askId ? true : this.store.ask(task.askId)?.unread,
        updatedAt: this.now(),
      });
      if (!cancelled && this.openAskId !== task.askId) this.store.toast(copy.ask.toasts.askFailed(errorMessage(error).split('\n')[0]), 'error', 5000);
    } finally {
      this.finish(entry);
    }
  }

  private finish(entry: Running): void {
    if (this.running.get(entry.task.askId) !== entry) return; // aborted by a document switch
    this.running.delete(entry.task.askId);
    if (this.queues.get(entry.task.askId)?.length && !this.ready.includes(entry.task.askId)) this.ready.push(entry.task.askId);
    this.changed();
    this.pump();
  }
}

// MARK: - Helpers

function lastIndexOf(turns: readonly AskTurnRecord[], role: AskTurnRecord['role']): number {
  for (let i = turns.length - 1; i >= 0; i--) if (turns[i].role === role) return i;
  return -1;
}

function questionLabel(question: string): string {
  return question.trim() || copy.ask.popover.defaultQuestionLabel;
}

/**
 * Note title and body: one round → its answer alone; several → every answered round as
 * 「问 / 追问」 + answer, separated by rules (unanswered trailing questions are left out).
 */
export function noteContent(turns: readonly AskTurnRecord[]): { title: string; markdown: string } {
  const rounds: Array<{ question: string; answer: string }> = [];
  let question: string | null = null;
  for (const turn of turns) {
    if (turn.role === 'user') question = turn.content;
    else if (turn.content.trim()) {
      rounds.push({ question: question ?? '', answer: turn.content.trim() });
      question = null;
    }
  }
  const first = rounds[0]?.question.trim() ?? '';
  const flat = first.replace(/\s+/g, ' ');
  const title = flat ? (Array.from(flat).length > NOTE_TITLE_CHARS ? Array.from(flat).slice(0, NOTE_TITLE_CHARS).join('') + '…' : flat) : copy.ask.pinnedNote.defaultTitle;
  if (rounds.length <= 1) return { title, markdown: rounds[0]?.answer ?? '' };
  const markdown = rounds
    .map((r, i) => `**${i === 0 ? copy.ask.pinnedNote.questionPrefix : copy.ask.pinnedNote.followUpPrefix}** ${questionLabel(r.question)}\n\n${r.answer}`)
    .join('\n\n---\n\n');
  return { title, markdown };
}
