/**
 * 自动检查: the scheduler — a faithful port of macOS `AutoChecker.swift` (docs/auto-check.md §3–§4).
 *
 * The app feeds it every committed board (and whether a new pen stroke was written); it finds
 * finished blocks (`WritingTracker`), queues them and sends them to the AI one request at a time,
 * in a multi-turn conversation per open page. Pages that no longer hold the block being checked
 * are transcribed and fixed first. 检查 / 重新检查, 忽略, switching on (a full check of what is not
 * checked yet) and off are handled here too. The document's part is `state` (reported through
 * `onStateChange`, never through undo); the canvas shows `marks`; the toolbar menu shows
 * `activity`, `checkingUnits`, `queuedUnits`, `fullCheck`, `writingUnit`, `modifiedUnits`,
 * `uncheckedUnits` (reported through `onDisplayChange`).
 *
 * Blocks are identified by their strokes; a queued block is found again, by shared strokes, when
 * its turn comes, so it is sent as it is then. All pure logic runs through `InkEngineApi`.
 */
import type {
  AutoCheckBlockResult,
  AutoCheckStateRecord,
  BlockCheckRecord,
  CheckSeverity,
  CheckUnit,
  CheckUnitStatus,
  FixedPageRecord,
  InkBlock,
  InkEngineApi,
  InkPage,
  LayoutOptions,
  PageOptions,
  Rect,
} from '../wasm/contract';
import { geometryView, type Board } from '../model/board';
import { integralRect, insetRect, rectsIntersect, unionRect } from '../model/rect';
import { isConversationGone } from './acp';
import * as P from './prompts';
import type { AiImageRenderer, TaggedBox } from './render';
import { splitL0, type FrozenReferenceSnapshot, type L0Context } from './referenceStore';
import { disjoint, intersects, isSubset, overlapCount, pageIds, sameIds, sortedIds, union, unitIds, checkIds } from './sets';
import {
  CancelledError,
  errorMessage,
  isCancelled,
  pngPart,
  textPart,
  type AutoCheckService,
  type CheckToolAccess,
  type ModelConversation,
  type PromptPart,
} from './types';
import { WritingTracker } from './writingTracker';

// MARK: - Public types

export type AutoCheckMark =
  | { kind: 'issue'; severity: CheckSeverity; ids: ReadonlySet<string>; bounds: Rect; tag: string }
  | { kind: 'modifiedBox'; ids: ReadonlySet<string>; bounds: Rect; tag: string };

export type AutoCheckStage =
  | { kind: 'block'; tag: string }
  | { kind: 'page'; tags: string[] }
  | { kind: 'transcribingPage' }
  | { kind: 'laterBlocks'; tags: string[] }
  | { kind: 'recheck'; tags: string[] }
  | { kind: 'starting' };

export type AutoCheckActivity =
  | { kind: 'idle' }
  | { kind: 'working'; stage: AutoCheckStage; queued: number }
  | { kind: 'failed'; message: string };

export interface FullCheckStatus {
  running: boolean;
  /** Units on open pages it has yet to judge (those being judged now included), in reading order. */
  units: CheckUnit[];
}

export function emptyAutoCheckState(): AutoCheckStateRecord {
  return { enabled: false, nextTag: 1, checks: [], pages: [] };
}

export function isAutoCheckStateEmpty(state: AutoCheckStateRecord): boolean {
  return !state.enabled && state.checks.length === 0 && state.pages.length === 0;
}

/** The most serious issue of a check; null when it has none. */
export function checkSeverity(check: BlockCheckRecord): CheckSeverity | null {
  if (check.issues.some((i) => i.severity === 'error')) return 'error';
  return check.issues.length > 0 ? 'warning' : null;
}

/**
 * The board's references as 自动检查 sees them (the app freezes the reference store per request).
 * `allowTools` is the 「自动检查使用参考资料工具」 switch (default off): when on, the frozen
 * 「不要调用任何工具」 rule is lifted, desktop ACP gets the read-only sandbox (`prepareSandbox`) and
 * an OpenAI-compatible single request runs the bounded tool loop.
 */
export interface CheckReferenceContext {
  frozen: FrozenReferenceSnapshot;
  allowTools: boolean;
  /** The 自动检查 route is an ACP agent. */
  isAcp?: boolean;
  /** Desktop native ACP only: builds the document's sandbox (null = unavailable → no tools). */
  prepareSandbox?: () => Promise<{ sandboxDir: string; sandboxPaths: string[] } | null>;
}

/** References resolved for one request or conversation. */
interface RequestReference {
  /** L0 map + L1 focus, inserted after the intro of the first turn / the page request. */
  parts: PromptPart[];
  allowTools: boolean;
  access: CheckToolAccess | undefined;
}

export interface AutoCheckerOptions {
  engine: InkEngineApi;
  service: AutoCheckService;
  renderer: AiImageRenderer;
  /** Attached references (null / absent = none). Read when a conversation or page request starts. */
  referenceContext?: () => CheckReferenceContext | null;
  /** 分块方式 (the app passes `{ useGroups }` from the AI settings). */
  layoutOptions?: () => LayoutOptions;
  /** How open pages are packed (the app passes the 全局转换 page options). */
  pageOptions?: () => PageOptions;
  state?: AutoCheckStateRecord;
}

// MARK: - Internal types

type JobKind = { type: 'unit'; ids: ReadonlySet<string> } | { type: 'fullCheck' };

interface Job {
  kind: JobKind;
  /** Sent automatically (a finished block): never for a block on a fixed page. */
  automatic: boolean;
  /** After it is sent, writing on in the same block re-checks it automatically ("接着写"). */
  continuable: boolean;
  /** 自动重新检查 of a finished edit: handled like 重新检查 (context rebuilt), fixed pages included. */
  recheck: boolean;
  rejudgingAll: boolean;
}

interface PageConversation {
  conversation: ModelConversation;
  /** Tags the conversation has seen, in the order they were first sent. */
  sent: string[];
  /** Turns sent so far; the first one carries the context. */
  turns: number;
  /**
   * References fixed when the conversation opened: sent once, with the first turn — browsing other
   * pages in the reader later never adds images to this conversation.
   */
  reference: RequestReference | null;
  /** Pictures the conversation has seen whole (attached, or on a page image). */
  pictures: Set<string>;
  /** Picture images attached as context so far (numbers the next ones). */
  attachedPictures: number;
}

/** Pictures to send as context: the message parts and the pictures they show. */
interface PictureContext {
  parts: PromptPart[];
  ids: string[];
}

function job(kind: JobKind, automatic: boolean, continuable: boolean, recheck = false, rejudgingAll = false): Job {
  return { kind, automatic, continuable, recheck, rejudgingAll };
}

const DEFAULT_PADDING = 24;

export class AutoChecker {
  // MARK: Output

  state: AutoCheckStateRecord;
  board: Board = { strokes: [], images: [], labels: [], groups: [] };
  blocks: InkBlock[] = [];
  units: CheckUnit[] = [];
  marks: AutoCheckMark[] = [];
  activity: AutoCheckActivity = { kind: 'idle' };
  modifiedUnits: CheckUnit[] = [];
  uncheckedUnits: CheckUnit[] = [];

  /** The state changed (save it and mark the document edited — never through undo). */
  onStateChange: ((state: AutoCheckStateRecord) => void) | null = null;
  /** `marks`, `activity` or what the menu lists changed. */
  onDisplayChange: (() => void) | null = null;

  /** 自动重新检查: a block edited since its check is re-checked once the edit is finished. */
  autoRecheck = false;

  /** 检查时附带贴图 (`setPictureContext`). */
  private pictureContext = true;

  readonly engine: InkEngineApi;
  readonly service: AutoCheckService;
  readonly renderer: AiImageRenderer;
  private readonly layoutOptions: () => LayoutOptions;
  private readonly pageOptionsFn: () => PageOptions;
  private readonly referenceContext: () => CheckReferenceContext | null;
  /** The running request has reference tools (revoking them cancels and re-queues it). */
  private toolsInFlight = false;
  /** Re-queue the job cancelled by `revokeReferenceTools`. */
  private requeueCancelled = false;

  // MARK: Internal state

  private tracker = new WritingTracker();
  private queue: Job[] = [];
  private runningJob: Job | null = null;
  private task: Promise<void> | null = null;
  private controller: AbortController | null = null;
  private run = 0;
  private paused = false;
  private failedMessage: string | null = null;
  private conversation: PageConversation | null = null;
  private conversationStale = false;
  private continuationTag: string | null = null;
  private busyIds: ReadonlySet<string> = new Set();
  private jobIds: ReadonlySet<string> = new Set();
  private fullCheckRunning = false;
  private provisionalTags = new Map<string, ReadonlySet<string>>();
  private editedIds = new Set<string>();
  private openPagesCache: { blocks: InkBlock[]; pages: FixedPageRecord[]; options: string; result: InkPage[] } | null = null;
  private lastEmitted = '';

  constructor(options: AutoCheckerOptions) {
    this.engine = options.engine;
    this.service = options.service;
    this.renderer = options.renderer;
    this.layoutOptions = options.layoutOptions ?? (() => ({}));
    this.pageOptionsFn = options.pageOptions ?? (() => ({}));
    this.referenceContext = options.referenceContext ?? (() => null);
    this.state = cloneState(options.state ?? emptyAutoCheckState());
  }

  // MARK: - Input

  /** New document content (opening, new board, restore): forgets everything in flight. */
  load(board: Board, state: AutoCheckStateRecord | undefined): void {
    this.cancelAll();
    this.state = cloneState(state ?? emptyAutoCheckState());
    this.lastEmitted = JSON.stringify(this.state);
    this.provisionalTags = new Map();
    this.continuationTag = null;
    this.editedIds = new Set();
    this.tracker.reset();
    this.setBoard(board);
    this.displayChanged();
  }

  /**
   * After every committed change of the board (and undo / redo). `addedStroke`: the change was a
   * new pen stroke (only writing finishes blocks; erasing, moving or undoing doesn't). A change of
   * only the segmentation hints (`groups` / `labels`) with the same strokes is `layoutDidChange`.
   */
  boardDidChange(board: Board, addedStroke: string | null = null): void {
    if (
      addedStroke === null &&
      (!sameJson(board.groups, this.board.groups) || !sameJson(board.labels, this.board.labels)) &&
      board.strokes.length === this.board.strokes.length &&
      sameIds(new Set(board.strokes.map((s) => s.id)), new Set(this.board.strokes.map((s) => s.id)))
    ) {
      this.layoutDidChange(board);
      return;
    }
    const previous = this.units.map(unitIds);
    this.setBoard(board);
    if (this.state.enabled && addedStroke !== null) {
      // Usually one finished block; after a split, every part left behind.
      for (const unit of this.tracker.didWriteUnits(addedStroke, this.units)) this.blockFinished(unit);
      this.editsFinished(addedStroke);
    } else if (this.state.enabled) {
      // Erasing, undo, moving: blocks that changed and are no longer as checked.
      for (const unit of this.units) {
        if (previous.some((ids) => sameIds(ids, unitIds(unit)))) continue;
        if (this.status(unit).kind === 'modified') for (const id of unitIds(unit)) this.editedIds.add(id);
      }
    }
    this.displayChanged();
  }

  /** Writing went on: edits in other blocks are finished (re-checked with 自动重新检查). */
  private editsFinished(stroke: string): void {
    if (this.editedIds.size === 0) return;
    const writing = this.units.find((u) => unitIds(u).has(stroke)) ?? null;
    const finished = this.units.filter(
      (u) => !(writing && sameIds(unitIds(u), unitIds(writing))) && intersects(unitIds(u), this.editedIds),
    );
    this.editedIds = new Set();
    if (!this.autoRecheck) return;
    for (const unit of finished) {
      if (this.status(unit).kind === 'modified') this.enqueue(job({ type: 'unit', ids: unitIds(unit) }, true, false, true));
    }
  }

  /**
   * The segmentation changed while the ink did not (AI 识别分块 and its undo / redo, 识别分块类型,
   * another 分块方式). Intact checked blocks merged or split only by the regrouping are re-checked
   * automatically on open pages; blocks the user had edited keep waiting for 重新检查.
   */
  layoutDidChange(board?: Board): void {
    const intact = new Set(this.units.map((u) => this.tagIfChecked(u)).filter((t): t is string => t !== null));
    this.setBoard(board ?? this.board);
    if (this.state.enabled) {
      const writing = this.tracker.currentUnit(this.units);
      for (const unit of this.units) {
        if (this.status(unit).kind === 'checked') continue;
        const ids = unitIds(unit);
        const touched = this.state.checks.filter((c) => intersects(checkIds(c), ids));
        if (touched.length === 0 || !touched.every((c) => intact.has(c.tag)) || this.fixedPageIndexOf(unit) !== null) continue;
        const checkedInk = union(touched.map(checkIds));
        if (writing && sameIds(unitIds(writing), ids) && !isSubset(ids, checkedInk)) {
          // Joined to the block being written: checked once that block is finished.
          let best = touched[0];
          for (const c of touched) if (overlapCount(checkIds(c), ids) > overlapCount(checkIds(best), ids)) best = c;
          this.continuationTag = best.tag;
          continue;
        }
        this.enqueue(job({ type: 'unit', ids }, true, false));
      }
    }
    this.displayChanged();
  }

  /** The 自动检查 switch. On: checks what isn't checked yet, then every finished block. Off: stops everything. */
  setEnabled(on: boolean): void {
    if (on === this.state.enabled) return;
    this.cancelAll();
    this.tracker.reset();
    this.editedIds = new Set();
    this.state.enabled = on;
    if (on) this.setBoard(this.board);
    this.stateChanged();
    if (on) this.enqueue(job({ type: 'fullCheck' }, true, false));
    this.displayChanged();
  }

  /** 检查 / 重新检查 on a unit. Resumes after a failure. */
  check(ids: ReadonlySet<string>): void {
    if (!this.state.enabled || ids.size === 0) return;
    const writing = this.tracker.currentUnit(this.units);
    const continuable = writing ? intersects(unitIds(writing), ids) : false;
    this.resume();
    this.enqueue(job({ type: 'unit', ids }, false, continuable));
    this.displayChanged();
  }

  /** 检查最新的块 (⇧⌘K): false when there is nothing to check. */
  checkLatest(): boolean {
    const unit = this.latestUnit;
    if (!this.state.enabled || !unit) return false;
    if (this.status(unit).kind === 'checked' && !this.isPending(unit)) return false;
    this.check(unitIds(unit));
    return true;
  }

  /** The unit being written, or else the one holding the newest stroke. */
  get latestUnit(): CheckUnit | null {
    const current = this.tracker.currentUnit(this.units);
    if (current) return current;
    const last = this.board.strokes[this.board.strokes.length - 1]?.id;
    if (!last) return null;
    return this.units.find((u) => unitIds(u).has(last)) ?? null;
  }

  /** 忽略: hides the box until the block is checked again. */
  dismiss(tag: string): void {
    const check = this.state.checks.find((c) => c.tag === tag);
    if (!check || check.dismissed) return;
    this.setCheck({ ...check, dismissed: true });
    this.stateChanged();
    this.displayChanged();
  }

  /** Sends the job that failed again. */
  retry(): void {
    if (!this.state.enabled) return;
    this.resume();
    this.pump();
    this.displayChanged();
  }

  /** The 自动检查 AI settings changed: the conversation is not continued. */
  settingsDidChange(): void {
    if (!this.task) this.closeConversation();
    else this.conversationStale = true;
  }

  /**
   * 检查时附带贴图: whole pictures go with a conversation as context. Switched off, a conversation
   * holding some is not continued (its history would keep sending them); switched on, the next
   * block brings the pictures along.
   */
  setPictureContext(on: boolean): void {
    if (on === this.pictureContext) return;
    this.pictureContext = on;
    if (!on && this.conversation && this.conversation.attachedPictures > 0) this.settingsDidChange();
  }

  /**
   * 「自动检查使用参考资料工具」 was switched off (or the references were detached): every
   * conversation that may hold sandbox / tool access is closed now, and a request using them is
   * cancelled and queued again — the next check starts a conversation without tools.
   */
  revokeReferenceTools(): void {
    const hadTools = this.conversation?.reference?.allowTools === true;
    if (this.task && (this.toolsInFlight || hadTools)) {
      this.requeueCancelled = true;
      this.controller?.abort();
    }
    if (hadTools) this.closeConversation();
  }

  /** The references changed (attached / removed): the next conversation picks up the new map. */
  referencesDidChange(): void {
    if (!this.conversation?.reference && !this.referenceContext()?.frozen.hasItems()) return;
    if (!this.task) this.closeConversation();
    else this.conversationStale = true;
  }

  /** Page packing changed (单图最长边). */
  pageOptionsDidChange(): void {
    this.openPagesCache = null;
    this.displayChanged();
  }

  shutdown(): void {
    this.cancelAll();
  }

  /** Waits until nothing is queued or running (or the queue is paused by a failure). */
  async waitUntilIdle(): Promise<void> {
    for (let guard = 0; guard < 100_000; guard++) {
      if (!this.task && !(this.state.enabled && !this.paused && this.queue.length > 0)) return;
      if (this.task) await this.task.catch(() => undefined);
      else await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  // MARK: - Queries (canvas & menu)

  result(tag: string): BlockCheckRecord | null {
    return this.state.checks.find((c) => c.tag === tag) ?? null;
  }

  /** Where the block with this tag is now (for related-block highlights). */
  boundsOfTag(tag: string): Rect | null {
    const check = this.result(tag);
    if (!check) return null;
    let best: CheckUnit | null = null;
    let bestCount = 0;
    for (const unit of this.units) {
      const count = overlapCount(unitIds(unit), checkIds(check));
      if (count > bestCount) {
        best = unit;
        bestCount = count;
      }
    }
    return best ? best.bounds : null;
  }

  status(unit: CheckUnit): CheckUnitStatus {
    return this.engine.autoCheckStatus(unit, this.state.checks);
  }

  get queuedCount(): number {
    return this.queue.length;
  }

  get isPaused(): boolean {
    return this.paused;
  }

  /** The unit sharing most strokes with `ids` (a menu item's block, found again after edits). */
  unitSharing(ids: ReadonlySet<string>): CheckUnit | null {
    return this.resolve(ids);
  }

  get stage(): AutoCheckStage | null {
    return this.activity.kind === 'working' ? this.activity.stage : null;
  }

  /** Units judged by the running request, in reading order (empty while a page is only transcribed). */
  get checkingUnits(): CheckUnit[] {
    if (!this.task || this.busyIds.size === 0) return [];
    return this.units.filter((u) => intersects(unitIds(u), this.busyIds));
  }

  /** Units waiting for their turn, in queue order; units being checked are not repeated. */
  get queuedUnits(): CheckUnit[] {
    const checking = this.checkingUnits.map(unitIds);
    const result: CheckUnit[] = [];
    let running: ReadonlySet<string>[] = this.task && this.jobIds.size > 0 ? [this.jobIds] : [];
    if (this.stage?.kind === 'laterBlocks') running = [];
    const waiting = this.queue.flatMap((j) => (j.kind.type === 'unit' ? [j.kind.ids] : []));
    for (const ids of [...running, ...waiting]) {
      for (const unit of this.units) {
        if (!intersects(unitIds(unit), ids)) continue;
        if (checking.some((c) => sameIds(c, unitIds(unit))) || result.some((r) => sameIds(unitIds(r), unitIds(unit)))) continue;
        result.push(unit);
      }
    }
    return result;
  }

  get fullCheck(): FullCheckStatus | null {
    const queued = this.queue.some((j) => j.kind.type === 'fullCheck');
    if (!this.state.enabled || !(this.fullCheckRunning || queued)) return null;
    return { running: this.fullCheckRunning, units: this.fullCheckUnits() };
  }

  /** The block being written (as of the last pen stroke); null while 自动检查 is off. */
  get writingUnit(): CheckUnit | null {
    return this.state.enabled ? this.tracker.currentUnit(this.units) : null;
  }

  get failureMessage(): string | null {
    return this.activity.kind === 'failed' ? this.activity.message : null;
  }

  /** Reading-order position (1-based) of a unit among all units. */
  position(unit: CheckUnit): number {
    const i = this.units.findIndex((u) => sameIds(unitIds(u), unitIds(unit)));
    return (i < 0 ? 0 : i) + 1;
  }

  // MARK: - Board

  private setBoard(board: Board): void {
    this.board = board;
    if (!this.state.enabled) {
      // Off: nothing is shown or scheduled; the layout is computed when switched on.
      this.blocks = [];
      this.units = [];
      return;
    }
    this.blocks = this.engine.analyzeLayout(geometryView(board), this.layoutOptions()).blocks;
    this.units = this.engine.autoCheckUnits(this.blocks);
  }

  private pageOptions(): PageOptions {
    return this.pageOptionsFn();
  }

  /** Open pages of whole blocks (a paragraph taller than a page gets a page of its own). */
  private openPages(): InkPage[] {
    const options = JSON.stringify(this.pageOptions());
    const cache = this.openPagesCache;
    if (cache && cache.blocks === this.blocks && cache.pages === this.state.pages && cache.options === options) return cache.result;
    const whole = this.blocks.map((b) => ({ ...b, lines: [] }));
    const result = this.engine.autoCheckOpenPages(whole, this.state.pages, this.pageOptions());
    this.openPagesCache = { blocks: this.blocks, pages: this.state.pages, options, result };
    return result;
  }

  private fixedPageIndexOf(unit: CheckUnit): number | null {
    const block = this.blocks[unit.blockIndex];
    if (!block) return null;
    return this.engine.autoCheckFixedPageIndex(block, this.state.pages);
  }

  private resolve(ids: ReadonlySet<string>): CheckUnit | null {
    let best: CheckUnit | null = null;
    let bestCount = 0;
    for (const unit of this.units) {
      const count = overlapCount(unitIds(unit), ids);
      if (count > bestCount) {
        best = unit;
        bestCount = count;
      }
    }
    return best;
  }

  private unitsOn(page: InkPage): CheckUnit[] {
    const ids = pageIds(page);
    return this.units.filter((u) => intersects(unitIds(u), ids));
  }

  // MARK: - Finished blocks

  private blockFinished(unit: CheckUnit): void {
    // Content of fixed pages is only sent when the user asks.
    if (this.fixedPageIndexOf(unit) !== null) return;
    const status = this.status(unit);
    if (status.kind === 'unchecked') {
      this.enqueue(job({ type: 'unit', ids: unitIds(unit) }, true, true));
    } else if (status.kind === 'modified') {
      // Writing on in the block checked last re-checks it; other edits wait for 重新检查
      // (or are re-checked right away with 自动重新检查).
      if (this.continues(unit)) this.enqueue(job({ type: 'unit', ids: unitIds(unit) }, true, true));
      else if (this.autoRecheck) this.enqueue(job({ type: 'unit', ids: unitIds(unit) }, true, false, true));
    }
  }

  /** "接着写": the unit only grew from checks including the block sent last. */
  private continues(unit: CheckUnit): boolean {
    const tag = this.continuationTag;
    if (!tag) return false;
    const grown = this.engine.autoCheckGrownFrom(unit, this.state.checks);
    return !!grown && grown.some((c) => c.tag === tag);
  }

  private enqueue(next: Job): void {
    if (next.kind.type === 'unit') {
      const ids = next.kind.ids;
      const i = this.queue.findIndex((j) => j.kind.type === 'unit' && intersects(j.kind.ids, ids));
      if (i >= 0) {
        const q = this.queue[i];
        this.queue[i] = {
          kind: { type: 'unit', ids },
          automatic: q.automatic && next.automatic,
          continuable: q.continuable || next.continuable,
          rejudgingAll: q.rejudgingAll || next.rejudgingAll,
          recheck: q.recheck || next.recheck,
        };
        this.pump();
        return;
      }
    } else if (this.queue.some((j) => j.kind.type === 'fullCheck')) {
      return;
    }
    this.queue.push(next);
    this.pump();
  }

  private resume(): void {
    this.paused = false;
    this.failedMessage = null;
  }

  // MARK: - Running jobs

  private pump(): void {
    if (!this.state.enabled || this.task || this.paused || this.queue.length === 0) {
      this.updateActivity();
      return;
    }
    const next = this.queue.shift()!;
    this.runningJob = next;
    this.run += 1;
    const run = this.run;
    const controller = new AbortController();
    this.controller = controller;
    if (next.kind.type === 'fullCheck') this.fullCheckRunning = true;
    else {
      this.busyIds = next.kind.ids;
      this.jobIds = next.kind.ids;
    }
    // Deferred like a Swift Task: the job starts after `pump` returns.
    this.task = Promise.resolve()
      .then(() => this.perform(next, run))
      .then(
        () => this.finished(next, run, null),
        (error: unknown) => this.finished(next, run, error ?? new Error('unknown error')),
      );
    this.updateActivity();
  }

  private finished(done: Job, run: number, error: unknown): void {
    if (run !== this.run) return; // cancelled: a newer run owns the state
    this.task = null;
    this.controller = null;
    this.runningJob = null;
    this.busyIds = new Set();
    this.jobIds = new Set();
    this.fullCheckRunning = false;
    this.toolsInFlight = false;
    if (this.conversationStale) this.closeConversation();
    if (error && isCancelled(error) && this.requeueCancelled) this.queue.unshift(done);
    this.requeueCancelled = false;
    if (error && !isCancelled(error)) {
      this.closeConversation();
      this.queue.unshift(done);
      this.paused = true;
      this.failedMessage = errorMessage(error);
    }
    this.pump();
    this.displayChanged();
  }

  private cancelAll(): void {
    this.run += 1;
    this.controller?.abort();
    this.controller = null;
    this.task = null;
    this.runningJob = null;
    this.queue = [];
    this.busyIds = new Set();
    this.jobIds = new Set();
    this.fullCheckRunning = false;
    this.toolsInFlight = false;
    this.requeueCancelled = false;
    this.resume();
    this.closeConversation();
    this.activity = { kind: 'idle' };
  }

  private closeConversation(): void {
    this.conversation?.conversation.close();
    this.conversation = null;
    this.conversationStale = false;
  }

  /** Throws when the run was cancelled (switched off, new content) while awaiting. */
  private ensureCurrent(run: number): void {
    if (run !== this.run || this.controller?.signal.aborted) throw new CancelledError();
  }

  private get signal(): AbortSignal | undefined {
    return this.controller?.signal;
  }

  private async perform(current: Job, run: number): Promise<void> {
    this.ensureCurrent(run);
    try {
      await this.performOnce(current, run);
    } catch (error) {
      // An agent session expires after a while without use (writing paused, the desktop restarted).
      // That is no failure to stop at: the job picks up in a new conversation, once.
      if (!isConversationGone(error)) throw error;
      this.ensureCurrent(run);
      this.closeConversation();
      this.toolsInFlight = false;
      await this.performOnce(current, run);
    }
  }

  private async performOnce(current: Job, run: number): Promise<void> {
    if (current.kind.type === 'fullCheck') await this.runFullCheck(run);
    else await this.checkUnit(current.kind.ids, current, run);
  }

  private setStage(stage: AutoCheckStage, busy: ReadonlySet<string>): void {
    this.busyIds = busy;
    this.activity = { kind: 'working', stage, queued: this.queue.length };
    this.displayChanged();
  }

  private updateActivity(): void {
    if (this.failedMessage !== null && this.paused) this.activity = { kind: 'failed', message: this.failedMessage };
    else if (!this.task) this.activity = { kind: 'idle' };
    else if (this.activity.kind === 'working') this.activity = { ...this.activity, queued: this.queue.length };
    else this.activity = { kind: 'working', stage: { kind: 'starting' }, queued: this.queue.length };
  }

  private async openConversation(run: number): Promise<PageConversation> {
    const reference = await this.prepareReference(true);
    this.ensureCurrent(run);
    if (reference?.allowTools) this.toolsInFlight = true;
    const opened = await this.service.openCheckConversation(this.signal, reference?.access);
    if (run !== this.run) {
      opened.close();
      throw new CancelledError();
    }
    return { conversation: opened, sent: [], turns: 0, reference, pictures: new Set(), attachedPictures: 0 };
  }

  /**
   * L0 + a fixed L1 snapshot (the reader focus right now), and tool access when allowed. In a
   * conversation only ACP can use tools (an OpenAI-compatible conversation has no tool loop).
   */
  private async prepareReference(conversation: boolean): Promise<RequestReference | null> {
    let ctx: CheckReferenceContext | null;
    try {
      ctx = this.referenceContext();
    } catch {
      ctx = null;
    }
    if (!ctx || !ctx.frozen.hasItems()) return null;
    const isAcp = ctx.isAcp === true;
    let allowTools = ctx.allowTools && !(conversation && !isAcp);
    let sandbox: { sandboxDir: string; sandboxPaths: string[] } | null = null;
    if (allowTools && isAcp) {
      sandbox = ctx.prepareSandbox ? await ctx.prepareSandbox().catch(() => null) : null;
      allowTools = sandbox !== null;
    }
    const signal = this.signal;
    const l0 = await ctx.frozen.buildL0Context().catch((): L0Context => ({ refs: [], text: '' }));
    const l1 = await ctx.frozen.buildL1Evidence({ preferActiveView: true, signal }).catch(() => ({ parts: [], sources: [] }));
    if (signal?.aborted) throw new CancelledError();
    const { manifestText, inlineExcerpt } = splitL0(l0);
    const prompt = P.buildReferenceContextPrompt({
      manifestText,
      inlineExcerpt,
      sandboxPaths: sandbox?.sandboxPaths,
      allowTools,
      isAcp,
      mode: 'check',
    });
    const access: CheckToolAccess | undefined = allowTools ? (isAcp ? { sandboxDir: sandbox!.sandboxDir } : { toolSource: ctx.frozen }) : undefined;
    return { parts: [textPart(prompt), ...l1.parts], allowTools, access };
  }

  /** With tools allowed, the frozen prompts' 「不要调用任何工具」 is lifted. */
  private finalParts(parts: PromptPart[], reference: RequestReference | null): PromptPart[] {
    if (!reference?.allowTools) return parts;
    return parts.map((p) => (p.type === 'text' ? textPart(P.stripNoToolsRule(p.text)) : p));
  }

  // MARK: Checking one block

  private async checkUnit(ids: ReadonlySet<string>, current: Job, run: number): Promise<void> {
    // Split while it waited: every part is checked (the others go first in the queue).
    const parts = this.units.filter((u) => intersects(unitIds(u), ids));
    const main = parts.length > 1 ? this.resolve(ids) : null;
    if (main) {
      const queued = this.queue.flatMap((j) => (j.kind.type === 'unit' ? [j.kind.ids] : []));
      const others = parts
        .filter((p) => !sameIds(unitIds(p), unitIds(main)) && !queued.some((q) => intersects(q, unitIds(p))))
        .map((p) => job({ type: 'unit', ids: unitIds(p) }, current.automatic, false));
      this.queue.unshift(...others);
    }
    for (;;) {
      const unit = this.resolve(ids);
      if (!unit) return; // erased meanwhile
      if (current.automatic && this.status(unit).kind === 'checked') return; // checked meanwhile
      const index = this.fixedPageIndexOf(unit);
      if (index !== null) {
        if (current.automatic && !current.recheck) return;
        await this.recheckFixedPage(index, unit, current.rejudgingAll, run);
        return;
      }
      const pages = this.openPages();
      const k = pages.findIndex((p) => intersects(pageIds(p), unitIds(unit)));
      if (k < 0) return;
      let page = pages[0];
      if (k > 0) {
        const writing = this.tracker.currentUnit(this.units);
        if (writing && intersects(pageIds(pages[0]), unitIds(writing))) {
          // The current page is still being written on: it stays open; the block joins its conversation.
          page = pages[k];
        } else {
          // The block starts a new page: the current one is transcribed and fixed first.
          if (!(await this.fixPage(pages[0], run))) return;
          continue;
        }
      }
      // 重新检查 (or 自动重新检查) of a block that has a check, other than writing on in the block
      // sent last: the page from its first edited block on, in a new conversation.
      if (current.recheck || (!current.automatic && !this.isNew(unit) && !(current.continuable && this.continues(unit)))) {
        await this.recheckPage(unitIds(unit), current.continuable, current.rejudgingAll, run);
        return;
      }
      if (!this.conversation || !this.conversation.conversation.isUsable || this.conversationStale || this.conversationLostContext()) {
        this.closeConversation();
        this.setStage({ kind: 'starting' }, unitIds(unit));
        this.conversation = await this.openConversation(run);
        continue; // the board may have changed while opening
      }
      await this.sendBlock(unit, page, current.continuable, run);
      return;
    }
  }

  /** A block or picture the conversation has seen was erased: the AI would still take it as context. */
  private conversationLostContext(): boolean {
    const conv = this.conversation;
    if (!conv) return false;
    if (this.pictureContext && conv.pictures.size > 0) {
      const pictures = new Set(this.board.images.map((im) => im.id));
      if (!isSubset(conv.pictures, pictures)) return true;
    }
    const present = new Set(this.board.strokes.map((s) => s.id));
    return conv.sent.some((tag) => {
      const check = this.result(tag);
      return !!check && disjoint(checkIds(check), present);
    });
  }

  private isChecked(unit: CheckUnit): boolean {
    return this.status(unit).kind === 'checked';
  }

  private isNew(unit: CheckUnit): boolean {
    return this.status(unit).kind === 'unchecked';
  }

  private async image(unit: CheckUnit): Promise<string | null> {
    return (await this.renderer.blockImage(unit, this.board))?.base64 ?? null;
  }

  // MARK: Pictures as context

  /**
   * The pictures that go with a page: those on it, and those of the pages right before it that hold
   * no ink to check (a large picture gets a page of its own). `ids`: what an open page holds;
   * `fixedIndex`: a fixed page instead. Ink stays on the page it was transcribed with, but a picture
   * counts where it is now — replaced on a fixed page, or dragged beside the current writing.
   */
  private picturesFor(ids: ReadonlySet<string>, fixedIndex: number | null = null): Set<string> {
    const images = new Set(this.board.images.map((im) => im.id));
    if (images.size === 0) return images;
    const fixed = this.state.pages.map((p) => ({ ...p, ids: p.ids.filter((id) => !images.has(id)) }));
    const pictures = this.blocks.filter((b) => b.imageIds.length > 0);
    const homes = pictures.map((b) => this.engine.autoCheckFixedPageIndex(b, fixed));
    const inked = new Set(this.units.map((u) => this.fixedPageIndexOf(u)));
    const whole = this.blocks.map((b) => ({ ...b, lines: [] }));
    const pages = [
      ...fixed.map((p, i) => ({
        ids: new Set(pictures.flatMap((b, k) => (homes[k] === i ? b.imageIds : []))) as ReadonlySet<string>,
        hasInk: p.tags.length > 0 && inked.has(i),
        isTarget: i === fixedIndex,
      })),
      ...this.engine.autoCheckOpenPages(whole, fixed, this.pageOptions()).map((p) => ({
        ids: pageIds(p),
        hasInk: this.unitsOn(p).length > 0,
        isTarget: fixedIndex === null && intersects(pageIds(p), ids),
      })),
    ];
    const first = pages.findIndex((p) => p.isTarget);
    const found = pages.filter((p) => p.isTarget).map((p) => p.ids);
    for (let i = first - 1; i >= 0 && !pages[i].hasInk; i--) found.push(pages[i].ids);
    return new Set([...union(found)].filter((id) => images.has(id)));
  }

  /** The pictures among `ids` not in `seen`, whole, in reading order; numbered on in `conv`. */
  private async pictureParts(ids: ReadonlySet<string>, seen: ReadonlySet<string>, conv: PageConversation | null): Promise<PictureContext> {
    const none: PictureContext = { parts: [], ids: [] };
    if (!this.pictureContext) return none;
    const unseen = this.blocks.flatMap((b) => b.imageIds.filter((id) => ids.has(id) && !seen.has(id)));
    if (unseen.length === 0) return none;
    const images = await this.renderer.pictureImages(this.board, unseen, this.maxSide());
    if (!this.pictureContext) return none; // switched off meanwhile
    const shown = unseen.flatMap((id, i) => {
      const image = images[i];
      return image ? [{ id, image }] : [];
    });
    if (shown.length === 0) return none;
    const first = (conv?.attachedPictures ?? 0) + 1;
    if (conv) conv.attachedPictures += shown.length;
    return {
      parts: [
        textPart(P.picturesIntro(shown.length, conv !== null && conv.turns > 0)),
        ...shown.flatMap(({ image }, i) => [textPart(P.pictureLabel(first + i)), pngPart(image.base64)]),
      ],
      ids: shown.map(({ id }) => id),
    };
  }

  /**
   * Blocks of the page shown as context when a conversation starts, in reading order: a checked
   * block with its verdict; one edited since its check as it is now, without one. Blocks never
   * checked and the block being written are left out. `checked`: tags with verdicts.
   */
  private async contextParts(others: CheckUnit[]): Promise<{ parts: PromptPart[]; checked: string[] }> {
    const writing = this.tracker.currentUnit(this.units);
    const nextTag = this.state.nextTag;
    const prompts = this.engine.aiPrompts().autoCheck;
    const parts: PromptPart[] = [];
    const checked: string[] = [];
    for (const other of others) {
      const status = this.status(other);
      if (status.kind === 'checked') {
        const check = this.result(status.tag);
        if (!check) continue;
        const image = await this.image(other);
        if (!image) continue;
        parts.push(textPart(P.blockLabel(status.tag)), pngPart(image), textPart(P.previousVerdict(verdictJson(check))));
        checked.push(status.tag);
      } else if (status.kind === 'modified' && !(writing && sameIds(unitIds(other), unitIds(writing)))) {
        const image = await this.image(other);
        if (!image) continue;
        parts.push(textPart(P.blockLabel(this.tagFor(other))), pngPart(image), textPart(prompts.noVerdictNote));
      }
    }
    if (parts.length > 0) parts.unshift(textPart(prompts.checkedBlocksHeading));
    if (this.state.nextTag !== nextTag) this.stateChanged(); // a tag handed out to a split-off edited part
    return { parts, checked };
  }

  /**
   * 重新检查 on an open page (docs/auto-check.md §4.4): a new conversation whose context is the page
   * up to its first block without a valid verdict; from there to the end of the page every block
   * is judged again in one turn. The block being written is left out unless it is the target.
   */
  private async recheckPage(ids: ReadonlySet<string>, continuable: boolean, rejudgingAll: boolean, run: number): Promise<void> {
    this.closeConversation();
    this.setStage({ kind: 'starting' }, ids);
    const conv = await this.openConversation(run);
    this.conversation = conv;
    const target = this.resolve(ids);
    if (!target || this.fixedPageIndexOf(target) !== null) return;
    const page = this.openPages().find((p) => intersects(pageIds(p), unitIds(target)));
    if (!page) return;
    const writing = this.tracker.currentUnit(this.units);
    const isTarget = (u: CheckUnit) => sameIds(unitIds(u), unitIds(target));
    const isWriting = (u: CheckUnit) => !!writing && sameIds(unitIds(u), unitIds(writing));
    const pageUnits = this.unitsOn(page).filter((u) => isTarget(u) || !isWriting(u) || (rejudgingAll && !this.isNew(u)));
    const start = pageUnits.findIndex((u) => isTarget(u) || !this.isChecked(u));
    if (start < 0) return;
    const judge = pageUnits.slice(start);
    const unchanged = judge.map((u) => (rejudgingAll || !isTarget(u)) && this.isChecked(u));
    const tags = judge.map((u) => this.tagFor(u));
    const changed = judge.flatMap((u, i) => (this.isChecked(u) ? [] : [tags[i]]));
    this.stateChanged(); // tags handed out

    const prompts = this.engine.aiPrompts().autoCheck;
    const context = await this.contextParts(pageUnits.slice(0, start));
    const judged: PromptPart[] = [];
    for (let i = 0; i < judge.length; i++) {
      const image = await this.image(judge[i]);
      if (!image) continue;
      judged.push(textPart(P.blockLabel(tags[i])), pngPart(image));
    }
    this.ensureCurrent(run);
    // Last, so that switching 检查时附带贴图 off while the blocks render still counts.
    const pictures = await this.pictureParts(this.picturesFor(pageIds(page)), conv.pictures, conv);
    this.ensureCurrent(run);
    const parts: PromptPart[] = [
      textPart(prompts.conversationIntro),
      ...(conv.reference?.parts ?? []),
      ...this.previousPagesParts(this.state.pages),
      ...pictures.parts,
      ...context.parts,
      textPart(P.recheckFrom(tags, changed)),
      ...judged,
    ];
    if (continuable) {
      const i = judge.findIndex(isTarget);
      if (i >= 0) this.continuationTag = tags[i];
    }
    this.setStage({ kind: 'recheck', tags }, union(judge.map(unitIds)));
    const reply = await conv.conversation.send(this.finalParts(parts, conv.reference), this.signal);
    this.ensureCurrent(run);

    const results = this.engine.autoCheckParseChecks(reply, tags);
    if (!tags.every((t) => results.some((r) => r.tag === t))) throw unreadable(reply);
    judge.forEach((unit, k) => {
      const result = results.find((r) => r.tag === tags[k]);
      if (!result) return;
      if (unchanged[k]) this.updateVerdict(result, false);
      else this.setVerdict(result, unitIds(unit));
    });
    conv.sent = [...context.checked, ...tags];
    for (const id of pictures.ids) conv.pictures.add(id);
    conv.turns = 1;
    this.stateChanged();
  }

  /** One turn of the page conversation about `unit` (docs/auto-check.md §4). */
  private async sendBlock(unit: CheckUnit, page: InkPage, continuable: boolean, run: number): Promise<void> {
    const conv = this.conversation;
    if (!conv) return;
    const tag = this.tagFor(unit);
    const image = await this.image(unit);
    if (!image) return;
    this.ensureCurrent(run);
    const hadCheck = this.result(tag) !== null;
    const prompts = this.engine.aiPrompts().autoCheck;
    const parts: PromptPart[] = [];
    let later: string[] = [];
    let sent = conv.sent;
    const isUnit = (u: CheckUnit) => sameIds(unitIds(u), unitIds(unit));
    const context = conv.turns === 0 ? await this.contextParts(this.unitsOn(page).filter((u) => !isUnit(u))) : { parts: [], checked: [] };
    this.ensureCurrent(run);
    // Pictures of the page: all of them with the first turn, later only those pasted since. Rendered
    // last, so that switching 检查时附带贴图 off while the blocks render still counts.
    const pictures = await this.pictureParts(this.picturesFor(pageIds(page)), conv.pictures, conv);
    this.ensureCurrent(run);

    if (conv.turns === 0) {
      // Context: the fixed pages' Markdown, this page's pictures and its other blocks.
      parts.push(textPart(prompts.conversationIntro), ...(conv.reference?.parts ?? []), ...this.previousPagesParts(this.state.pages));
      parts.push(...pictures.parts, ...context.parts);
      sent = context.checked;
      if (hadCheck) {
        // Blocks after it in reading order may depend on it.
        const pageUnits = this.unitsOn(page);
        const position = Math.max(0, pageUnits.findIndex(isUnit));
        const after = new Set(
          pageUnits
            .slice(Math.min(position + 1, pageUnits.length))
            .map((u) => this.tagIfChecked(u))
            .filter((t): t is string => t !== null),
        );
        later = sent.filter((t) => after.has(t));
      }
    } else {
      parts.push(...pictures.parts);
      if (conv.sent.includes(tag)) {
        // Checked blocks after it on the page that this conversation has seen.
        const pageUnits = this.unitsOn(page);
        const found = pageUnits.findIndex(isUnit);
        const position = found < 0 ? pageUnits.length : found;
        const seen = new Set(conv.sent);
        later = pageUnits
          .slice(Math.min(position + 1, pageUnits.length))
          .map((u) => this.tagIfChecked(u))
          .filter((t): t is string => t !== null && t !== tag && seen.has(t));
      }
    }
    if (hadCheck && (later.length > 0 || sent.includes(tag))) parts.push(textPart(P.recheckBlock(tag, later)));
    else parts.push(textPart(P.checkBlock(tag)));
    parts.push(pngPart(image));
    conv.sent = sent;

    if (continuable) this.continuationTag = tag;
    const laterIds = union(later.map((t) => this.result(t)).filter((c): c is BlockCheckRecord => !!c).map(checkIds));
    this.setStage({ kind: 'block', tag }, union([unitIds(unit), laterIds]));
    const reply = await conv.conversation.send(this.finalParts(parts, conv.reference), this.signal);
    this.ensureCurrent(run);

    const results = this.engine.autoCheckParseChecks(reply, [tag, ...later]);
    const own = results.find((r) => r.tag === tag);
    if (!own) throw unreadable(reply);
    this.setVerdict(own, unitIds(unit));
    for (const result of results) if (result.tag !== tag) this.updateVerdict(result, false);
    if (!conv.sent.includes(tag)) conv.sent = [...conv.sent, tag];
    for (const id of pictures.ids) conv.pictures.add(id);
    conv.turns += 1;
    this.stateChanged();
  }

  // MARK: Pages

  /** Transcribes the current page and fixes it; blocks on it never checked are judged too. */
  private async fixPage(page: InkPage, run: number): Promise<boolean> {
    const pageUnits = this.unitsOn(page);
    const unchecked = pageUnits.filter((u) => this.isNew(u));
    if (unchecked.length > 0) {
      const fixed = await this.pageRequest(pageIds(page), page.rect, pageUnits, unchecked, [], null, false, run);
      this.closeConversation();
      return fixed;
    }
    const tagged: TaggedBox[] = pageUnits.map((u) => ({ tag: this.tagFor(u), bounds: u.bounds }));
    this.stateChanged(); // tags handed out
    const image = await this.renderer.pageImage(this.board, page.rect, page.ids, tagged, this.maxSide());
    if (!image) return false;
    this.ensureCurrent(run);
    const prompt = this.service.documentPrompt();
    this.setStage({ kind: 'transcribingPage' }, new Set());
    const reply = await this.service.sendCheckRequest(
      [textPart(prompt), textPart(this.engine.aiPrompts().autoCheck.transcriptionRequirements), pngPart(image.base64)],
      this.signal,
    );
    this.ensureCurrent(run);
    this.state.pages = [
      ...this.state.pages,
      { ids: sortedIds(pageIds(page)), rect: rectTuple(page.rect), tags: tagged.map((t) => t.tag), markdown: this.engine.cleanMarkdown(reply) },
    ];
    this.closeConversation();
    this.stateChanged();
    return true;
  }

  /** Checks `judge` on a page image and transcribes the page in one request; `replacing` a fixed page or appending. */
  private async pageRequest(
    ids: ReadonlySet<string>,
    rect: Rect,
    pageUnits: CheckUnit[],
    judge: CheckUnit[],
    modified: string[],
    replacing: number | null,
    preserveUnchanged: boolean,
    run: number,
  ): Promise<boolean> {
    const tags = pageUnits.map((u) => this.tagFor(u));
    this.stateChanged();
    const judgeTags = judge.map((u) => this.tagFor(u));
    const tagged = pageUnits.map((u, i) => ({ tag: tags[i], bounds: u.bounds }));
    const image = await this.renderer.pageImage(this.board, rect, ids, tagged, this.maxSide());
    if (!image) return false;
    this.ensureCurrent(run);
    const prompts = this.engine.aiPrompts();
    const reference = await this.prepareReference(false);
    this.ensureCurrent(run);
    const pictures = await this.pictureParts(this.picturesFor(ids, replacing), ids, null); // not those on the page image
    this.ensureCurrent(run);
    const parts: PromptPart[] = [
      textPart(prompts.autoCheck.pageRequestIntro),
      ...(reference?.parts ?? []),
      ...this.previousPagesParts(this.state.pages.slice(0, replacing ?? this.state.pages.length)),
      ...pictures.parts,
      textPart(P.checkAndTranscribePage(judgeTags, modified, prompts)),
      pngPart(image.base64),
    ];
    this.setStage({ kind: 'page', tags: judgeTags }, union(judge.map(unitIds)));
    if (reference?.allowTools) this.toolsInFlight = true;
    const reply = await this.service.sendCheckRequest(this.finalParts(parts, reference), this.signal, reference?.access);
    this.toolsInFlight = this.conversation?.reference?.allowTools === true;
    this.ensureCurrent(run);

    const answer = this.engine.autoCheckParsePageCheck(reply, judgeTags);
    // A page is fixed only when every block asked about was answered.
    if (!judgeTags.every((t) => answer.checks.some((c) => c.tag === t))) throw unreadable(reply);
    for (const result of answer.checks) {
      const k = judgeTags.indexOf(result.tag);
      if (k < 0) continue;
      const unit = judge[k];
      const existing = this.result(result.tag);
      if (preserveUnchanged && existing && sameIds(checkIds(existing), unitIds(unit))) this.updateVerdict(result, false);
      else this.setVerdict(result, unitIds(unit));
    }
    let markdown = answer.markdown;
    if (!markdown.trim()) {
      // No transcription after the JSON: ask for it on its own.
      this.stateChanged();
      this.setStage({ kind: 'transcribingPage' }, new Set());
      const text = await this.service.sendCheckRequest(
        [textPart(this.service.documentPrompt()), textPart(prompts.autoCheck.transcriptionRequirements), pngPart(image.base64)],
        this.signal,
      );
      this.ensureCurrent(run);
      markdown = this.engine.cleanMarkdown(text);
    }
    const page: FixedPageRecord = { ids: sortedIds(ids), rect: rectTuple(rect), tags, markdown };
    if (replacing !== null && replacing >= 0 && replacing < this.state.pages.length) {
      this.state.pages = this.state.pages.map((p, i) => (i === replacing ? page : p));
    } else {
      this.state.pages = [...this.state.pages, page];
    }
    this.stateChanged();
    return true;
  }

  /** 检查 / 重新检查 of a block on a fixed page: the page again, then later blocks from their transcriptions. */
  private async recheckFixedPage(index: number, target: CheckUnit, rejudgingAll: boolean, run: number): Promise<void> {
    const fixed = this.state.pages;
    const onPage = this.blocks.filter((b) => this.engine.autoCheckFixedPageIndex(b, fixed) === index);
    const ids = union(onPage.map((b) => new Set([...b.strokeIds, ...b.imageIds])));
    const pageUnits = this.units.filter((u) => intersects(unitIds(u), ids));
    let content: Rect | null = null;
    for (const b of onPage) content = unionRect(content, b.bounds);
    if (!content) return;
    const pad = this.pageOptions().padding ?? DEFAULT_PADDING;
    const rect = integralRect(insetRect(content, -pad));
    const isTarget = (u: CheckUnit) => sameIds(unitIds(u), unitIds(target));

    // From the first changed unit on: blocks before it keep their context and verdict.
    let first = pageUnits.findIndex((u) => isTarget(u) || this.status(u).kind !== 'checked');
    if (first < 0) first = 0;
    const judge = pageUnits.slice(first);
    const changed: string[] = [];
    for (const unit of judge) {
      if (isTarget(unit) && (!rejudgingAll || !this.isChecked(unit))) {
        changed.push(this.tagFor(unit));
        continue;
      }
      const status = this.status(unit);
      if (status.kind === 'modified') changed.push(status.tag);
    }
    if (!(await this.pageRequest(ids, rect, pageUnits, judge, changed, index, rejudgingAll, run))) return;
    if (rejudgingAll) {
      // Subsequent pages have their own requests with fresh ink images.
      this.closeConversation();
      return;
    }

    // Later blocks: on the fixed pages after this one, and on the open pages.
    const later: string[] = [];
    const readings: string[] = [];
    for (const unit of this.units) {
      const status = this.status(unit);
      if (status.kind !== 'checked') continue;
      const page = this.fixedPageIndexOf(unit);
      if (page !== null) {
        if (page > index) later.push(status.tag);
      } else {
        later.push(status.tag);
        readings.push(`${status.tag}：${this.result(status.tag)?.reading ?? ''}`);
      }
    }
    if (later.length > 0) {
      const prompts = this.engine.aiPrompts().autoCheck;
      const parts: PromptPart[] = [textPart(prompts.recheckLaterIntro), ...this.previousPagesParts(this.state.pages)];
      if (readings.length > 0) parts.push(textPart(prompts.readingsHeading), textPart(readings.join('\n')));
      parts.push(textPart(P.recheckLater(later, changed)));
      const laterIds = union(later.map((t) => this.result(t)).filter((c): c is BlockCheckRecord => !!c).map(checkIds));
      this.setStage({ kind: 'laterBlocks', tags: later }, laterIds);
      const reply = await this.service.sendCheckRequest(parts, this.signal);
      this.ensureCurrent(run);
      for (const result of this.engine.autoCheckParseChecks(reply, later)) this.updateVerdict(result, true);
      this.stateChanged();
    }
    this.closeConversation();
  }

  /** Switching on: every open page but the last is checked and fixed; the last one opens the conversation. */
  private async runFullCheck(run: number): Promise<void> {
    this.closeConversation();
    for (;;) {
      const pages = this.openPages();
      const first = pages[0];
      if (!first) return;
      const pageUnits = this.unitsOn(first);
      const judge = pageUnits.filter((u) => this.status(u).kind !== 'checked');
      if (pages.length > 1) {
        let fixed: boolean;
        if (judge.length === 0) {
          fixed = await this.fixPage(first, run);
        } else {
          const modified = judge.flatMap((u) => {
            const s = this.status(u);
            return s.kind === 'modified' ? [s.tag] : [];
          });
          fixed = await this.pageRequest(pageIds(first), first.rect, pageUnits, judge, modified, null, false, run);
        }
        if (!fixed) return;
        this.closeConversation();
        continue;
      }
      if (judge.length === 0) return;
      if (!this.conversation) {
        this.setStage({ kind: 'starting' }, new Set());
        this.conversation = await this.openConversation(run);
        continue; // the board may have changed while opening
      }
      await this.checkLastPage(first, pageUnits, judge, run);
      return;
    }
  }

  private async checkLastPage(page: InkPage, pageUnits: CheckUnit[], judge: CheckUnit[], run: number): Promise<void> {
    const conv = this.conversation;
    if (!conv) return;
    const tags = pageUnits.map((u) => this.tagFor(u));
    const judgeTags = judge.map((u) => this.tagFor(u));
    this.stateChanged();
    const tagged = pageUnits.map((u, i) => ({ tag: tags[i], bounds: u.bounds }));
    // The pictures the page image shows whole; one under another picture goes along by itself.
    const onImage = this.board.images
      .filter((im, i, all) => pageIds(page).has(im.id) && !all.slice(i + 1).some((above) => rectsIntersect(im.frame, above.frame)))
      .map((im) => im.id);
    const image = await this.renderer.pageImage(this.board, page.rect, page.ids, tagged, this.maxSide());
    if (!image) return;
    this.ensureCurrent(run);
    const pictures = await this.pictureParts(this.picturesFor(pageIds(page)), union([conv.pictures, new Set(onImage)]), conv);
    this.ensureCurrent(run);
    const prompts = this.engine.aiPrompts().autoCheck;
    const parts: PromptPart[] = [
      textPart(prompts.conversationIntro),
      ...(conv.turns === 0 ? conv.reference?.parts ?? [] : []),
      ...this.previousPagesParts(this.state.pages),
      ...pictures.parts,
      textPart(P.checkPage(judgeTags)),
      pngPart(image.base64),
    ];
    this.setStage({ kind: 'page', tags: judgeTags }, union(judge.map(unitIds)));
    const reply = await conv.conversation.send(this.finalParts(parts, conv.reference), this.signal);
    this.ensureCurrent(run);

    const results = this.engine.autoCheckParseChecks(reply, judgeTags);
    if (!judgeTags.every((t) => results.some((r) => r.tag === t))) throw unreadable(reply);
    for (const result of results) {
      const k = judgeTags.indexOf(result.tag);
      if (k >= 0) this.setVerdict(result, unitIds(judge[k]));
    }
    conv.sent = tags;
    for (const id of [...onImage, ...pictures.ids]) conv.pictures.add(id);
    conv.turns += 1;
    this.conversation = conv;
    // Writing on at the end of the page continues its last block.
    this.continuationTag = tags[tags.length - 1] ?? null;
    this.stateChanged();
  }

  private previousPagesParts(pages: readonly FixedPageRecord[]): PromptPart[] {
    const markdown = pages.map((p) => p.markdown).filter((m) => m.trim() !== '');
    if (markdown.length === 0) return [];
    return [textPart(this.engine.aiPrompts().autoCheck.previousPagesHeading), textPart(markdown.join('\n\n'))];
  }

  private maxSide(): number {
    return this.pageOptions().maxSide ?? 2000;
  }

  // MARK: Tags and results

  /** The unit's tag: its check's, a tag it was given before, or a new one. */
  private tagFor(unit: CheckUnit): string {
    const status = this.status(unit);
    if (status.kind === 'checked') return status.tag;
    if (status.kind === 'modified') {
      // After a split only one part keeps the tag: the one holding most of its strokes.
      const check = this.result(status.tag);
      const primary = check ? this.primaryUnit(check) : null;
      if (primary && sameIds(unitIds(primary), unitIds(unit))) return status.tag;
    }
    return this.provisionalTag(unit);
  }

  private primaryUnit(check: BlockCheckRecord): CheckUnit | null {
    let best: CheckUnit | null = null;
    let bestCount = 0;
    for (const unit of this.units) {
      const count = overlapCount(unitIds(unit), checkIds(check));
      if (count > bestCount) {
        best = unit;
        bestCount = count;
      }
    }
    return best;
  }

  private provisionalTag(unit: CheckUnit): string {
    let best: string | null = null;
    let bestCount = 0;
    const ids = unitIds(unit);
    for (const [tag, tagIds] of this.provisionalTags) {
      const count = overlapCount(tagIds, ids);
      const lower = (tagNumber(tag) ?? 0) < (best !== null ? tagNumber(best) ?? Infinity : Infinity);
      if (count > bestCount || (count === bestCount && count > 0 && lower)) {
        best = tag;
        bestCount = count;
      }
    }
    if (best !== null) {
      this.provisionalTags.set(best, ids);
      return best;
    }
    const tag = `B${this.state.nextTag}`;
    this.state.nextTag += 1;
    this.provisionalTags.set(tag, ids);
    return tag;
  }

  private tagIfChecked(unit: CheckUnit): string | null {
    const status = this.status(unit);
    return status.kind === 'checked' ? status.tag : null;
  }

  private setCheck(check: BlockCheckRecord): void {
    const i = this.state.checks.findIndex((c) => c.tag === check.tag);
    this.state.checks = i >= 0 ? this.state.checks.map((c, k) => (k === i ? check : c)) : [...this.state.checks, check];
  }

  /** The verdict on a block sent with `ids`: replaces its check and the checks merged into it. */
  private setVerdict(result: AutoCheckBlockResult, ids: ReadonlySet<string>): void {
    const present = new Set(this.board.strokes.map((s) => s.id));
    this.state.checks = this.state.checks.filter((other) => {
      if (other.tag === result.tag) return true;
      const surviving = new Set(other.strokes.filter((id) => present.has(id)));
      return !(surviving.size > 0 && isSubset(surviving, ids));
    });
    this.setCheck({ tag: result.tag, strokes: sortedIds(ids), reading: result.reading, dismissed: false, issues: result.issues });
    this.provisionalTags.delete(result.tag);
  }

  /** A new verdict on a block that was not re-sent: its strokes stay as they were checked. */
  private updateVerdict(result: AutoCheckBlockResult, keepReading: boolean): void {
    const check = this.result(result.tag);
    if (!check) return;
    const next = { ...check, issues: result.issues };
    if (!sameJson(check.issues, result.issues)) next.dismissed = false;
    if (!keepReading && result.reading) next.reading = result.reading;
    this.setCheck(next);
  }

  // MARK: - Display

  private isPending(unit: CheckUnit): boolean {
    const ids = unitIds(unit);
    return (
      intersects(ids, this.busyIds) ||
      intersects(ids, this.jobIds) ||
      this.queue.some((j) => j.kind.type === 'unit' && intersects(j.kind.ids, ids))
    );
  }

  /** Units on open pages that are not checked as they are: what a full check will judge. */
  private fullCheckUnits(): CheckUnit[] {
    return this.openPages().flatMap((page) => this.unitsOn(page).filter((u) => this.status(u).kind !== 'checked'));
  }

  /** Units on `job`'s page that a page-level re-check will judge (excluded from the batch lists). */
  private pendingRecheckIds(j: Job, open: InkPage[], writing: CheckUnit | null): Set<string> {
    if (j.kind.type !== 'unit') return new Set();
    const target = this.resolve(j.kind.ids);
    if (!target) return new Set();
    const isTarget = (u: CheckUnit) => sameIds(unitIds(u), unitIds(target));
    const index = this.fixedPageIndexOf(target);
    if (index !== null) {
      if (!(j.recheck || !j.automatic)) return new Set();
      const onPage = this.blocks.filter((b) => this.engine.autoCheckFixedPageIndex(b, this.state.pages) === index);
      const ids = union(onPage.map((b) => new Set([...b.strokeIds, ...b.imageIds])));
      const pageUnits = this.units.filter((u) => intersects(unitIds(u), ids));
      let first = pageUnits.findIndex((u) => isTarget(u) || !this.isChecked(u));
      if (first < 0) first = 0;
      return union(pageUnits.slice(first).map(unitIds));
    }
    if (!(j.recheck || (!j.automatic && !this.isNew(target) && !(j.continuable && this.continues(target))))) return new Set();
    const page = open.find((p) => intersects(pageIds(p), unitIds(target)));
    if (!page) return new Set();
    const isWriting = (u: CheckUnit) => !!writing && sameIds(unitIds(u), unitIds(writing));
    const pageUnits = this.unitsOn(page).filter((u) => isTarget(u) || !isWriting(u) || (j.rejudgingAll && !this.isNew(u)));
    const start = pageUnits.findIndex((u) => isTarget(u) || !this.isChecked(u));
    if (start < 0) return new Set();
    return union(pageUnits.slice(start).map(unitIds));
  }

  private schedulePages(candidates: CheckUnit[], individuallyOnOpenPages = false, rejudgingAll = false): void {
    const byFixed = new Map<number | null, CheckUnit[]>();
    for (const unit of candidates) {
      const index = this.fixedPageIndexOf(unit);
      byFixed.set(index, [...(byFixed.get(index) ?? []), unit]);
    }
    const schedule = (unit: CheckUnit, recheck: boolean) =>
      this.enqueue(job({ type: 'unit', ids: unitIds(unit) }, false, false, recheck, rejudgingAll));
    this.state.pages.forEach((_, index) => {
      const first = byFixed.get(index)?.[0];
      if (first) schedule(first, true);
    });
    let remaining = byFixed.get(null) ?? [];
    for (const page of this.openPages()) {
      const ids = pageIds(page);
      const members = remaining.filter((u) => intersects(unitIds(u), ids));
      if (individuallyOnOpenPages) for (const unit of members) schedule(unit, false);
      else if (members[0]) schedule(members[0], true);
      remaining = remaining.filter((u) => !intersects(unitIds(u), ids));
    }
    for (const unit of remaining) schedule(unit, !individuallyOnOpenPages);
  }

  /** 重新检查已修改的块: from each page's first edited block on. */
  recheckModified(): boolean {
    if (!this.state.enabled || this.modifiedUnits.length === 0) return false;
    this.resume();
    this.schedulePages(this.modifiedUnits);
    this.displayChanged();
    return true;
  }

  /** 检查未检查的块. */
  checkUnchecked(): boolean {
    if (!this.state.enabled || this.uncheckedUnits.length === 0) return false;
    this.resume();
    this.schedulePages(this.uncheckedUnits, true);
    this.displayChanged();
    return true;
  }

  /** 全部重新检查: every page from the start (e.g. after an AI misreading). */
  recheckAll(): boolean {
    if (!this.state.enabled || this.units.length === 0) return false;
    this.resume();
    // Let the current request finish before retiring its conversation.
    if (!this.task) this.closeConversation();
    else this.conversationStale = true;
    const writing = this.writingUnit;
    this.schedulePages(
      this.units.filter(
        (u) =>
          this.units.length === 1 ||
          !(writing && sameIds(unitIds(u), unitIds(writing))) ||
          !this.isNew(u) ||
          this.fixedPageIndexOf(u) !== null,
      ),
      false,
      true,
    );
    this.displayChanged();
    return true;
  }

  private refreshMarks(): void {
    this.modifiedUnits = [];
    this.uncheckedUnits = [];
    this.marks = [];
    if (!this.state.enabled) return;
    const writing = this.writingUnit;
    const running = this.stage?.kind === 'laterBlocks' ? [] : this.runningJob ? [this.runningJob] : [];
    const activeJobs = [...running, ...this.queue];
    const needsPagesForJobs = activeJobs.some((j) => j.kind.type === 'unit' && (j.recheck || !j.automatic));
    // Switching on (fullCheck) and queued / running page re-checks: everything they will judge.
    const waiting = new Set<string>();
    if (this.fullCheckRunning || this.queue.some((j) => j.kind.type === 'fullCheck')) {
      for (const unit of this.fullCheckUnits()) for (const id of unitIds(unit)) waiting.add(id);
    }
    if (needsPagesForJobs) {
      const open = this.openPages();
      for (const j of activeJobs) for (const id of this.pendingRecheckIds(j, open, writing)) waiting.add(id);
    }

    const dashed = new Map<string, number>();
    for (const unit of this.units) {
      const ids = unitIds(unit);
      const busy = this.isPending(unit) || intersects(ids, waiting);
      const isWriting = !!writing && sameIds(ids, unitIds(writing));
      const status = this.status(unit);
      if (status.kind === 'unchecked') {
        if (!busy && !isWriting) this.uncheckedUnits.push(unit);
      } else if (status.kind === 'checked') {
        const check = this.result(status.tag);
        const severity = check ? checkSeverity(check) : null;
        if (check && severity && !check.dismissed) {
          this.marks.push({ kind: 'issue', severity, ids, bounds: unit.bounds, tag: status.tag });
        }
      } else {
        if (busy || (isWriting && this.engine.autoCheckGrownFrom(unit, this.state.checks) !== null)) continue;
        this.modifiedUnits.push(unit);
        const check = this.result(status.tag);
        if (!check || !checkSeverity(check) || check.dismissed) continue;
        const index = dashed.get(status.tag);
        if (index !== undefined) {
          const mark = this.marks[index];
          this.marks[index] = { ...mark, ids: union([mark.ids, ids]), bounds: unionRect(mark.bounds, unit.bounds)! };
        } else {
          dashed.set(status.tag, this.marks.length);
          this.marks.push({ kind: 'modifiedBox', ids, bounds: unit.bounds, tag: status.tag });
        }
      }
    }
  }

  private stateChanged(): void {
    const json = JSON.stringify(this.state);
    if (json === this.lastEmitted) return;
    this.lastEmitted = json;
    this.onStateChange?.(cloneState(this.state));
  }

  private displayChanged(): void {
    this.updateActivity();
    this.refreshMarks();
    this.onDisplayChange?.();
  }
}

// MARK: - Helpers

function cloneState(state: AutoCheckStateRecord): AutoCheckStateRecord {
  return { enabled: state.enabled, nextTag: state.nextTag, checks: [...state.checks], pages: [...state.pages] };
}

function rectTuple(r: Rect): [number, number, number, number] {
  return [r.x, r.y, r.width, r.height];
}

function sameJson(a: unknown, b: unknown): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

function tagNumber(tag: string): number | null {
  const t = tag.trim().toUpperCase();
  return /^B[0-9]+$/.test(t) && Number(t.slice(1)) > 0 ? Number(t.slice(1)) : null;
}

/** A check in the answer format, keys sorted (macOS `verdictJSON`). */
export function verdictJson(check: BlockCheckRecord): string {
  return JSON.stringify({
    id: check.tag,
    issues: check.issues.map((i) => ({ detail: i.detail, related: i.related, severity: i.severity, summary: i.summary })),
    reading: check.reading,
  });
}

export class AutoCheckReplyError extends Error {
  constructor(readonly reply: string) {
    super('模型的回答不是预期的 JSON 格式：\n\n' + Array.from(reply).slice(0, 300).join(''));
    this.name = 'AutoCheckReplyError';
  }
}

function unreadable(reply: string): AutoCheckReplyError {
  return new AutoCheckReplyError(reply);
}
