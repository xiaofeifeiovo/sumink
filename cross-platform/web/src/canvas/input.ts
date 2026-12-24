/**
 * Unified PointerEvent pipeline for stylus, touch, mouse and trackpad, plus the canvas keyboard
 * shortcuts. Mirrors the macOS `CanvasView` gesture state machine:
 *
 *  - pen / mouse / (touch when 防误触 is off) drive the active tool;
 *  - with 防误触 on, one finger pans and a resting palm never inks while a pen is down;
 *  - two fingers pinch-zoom and pan everywhere; wheel scrolls, ⌃/⌘-wheel and trackpad pinch zoom;
 *  - Space + drag and the middle mouse button pan.
 *
 * High-rate samples come from `getCoalescedEvents()`; `getPredictedEvents()` extends only the
 * provisional live tail. Edits are committed on pointer-up as one undo step (eraser included).
 */
import type { InkEngineApi, InkPoint, Point, Rect, ResizeCorner } from '../wasm/contract';
import { commandsToPath2D } from '../wasm/path2d';
import { boundsOfIds, geometryView, translateItems } from '../model/board';
import { eraseStrokes } from '../model/erase';
import { offsetRect, rectContains } from '../model/rect';
import { Change, type AppStore } from '../model/store';
import { TOOL_KEYS } from '../model/tools';
import { eraserCursor, penCursor, resizeCursor } from './cursors';
import type { DrawGesture, Gesture, InteractionState } from './interaction';
import {
  normalizeWebkitForce,
  pointerPressure,
  readNativePressure,
  resolveSamplePressure,
  type WebKitForceMouseEvent,
} from './pressure';
import { CORNERS, HANDLE_SCREEN_SIZE, Layer, cornerPoint, selectionFrame, type CanvasRenderer } from './renderer';

export { pointerPressure };

/** App-level commands the keyboard can trigger (files live outside the canvas). */
export interface InputCommands {
  openFile(): void;
  saveFile(saveAs: boolean): void;
  exportPng(): void;
  insertImageFiles(files: File[], center?: Point): void;
  showShortcuts(): void;
  // Stage 2 (optional so the canvas also runs without the AI layer).
  exportPdf?(): void;
  /** ⇧⌘L: 选区转 LaTeX (no selection: lasso + hint). */
  convertSelectionLatex?(): void;
  /** Q / ⌘K: 对选区提问 (no selection: lasso + hint). */
  askSelection?(): void;
  /** ⌘N (desktop only; browsers reserve it). */
  newBoard?(): void;
  /** ⇧⌘N (desktop only). */
  newFromReference?(): void;
  /** A floating panel (提问框, 回答, 预览…) is open: Q stays a plain key. */
  isOverlayOpen?(): boolean;
  /** ⇧⌘K. */
  checkLatest?(): void;
  /** ⌘,. */
  openSettings?(): void;
  /** The 详情 button under a canvas point (hit-test priority over every tool). */
  autoCheckButtonAt?(point: Point): { tag: string; rect: Rect } | null;
  /** Opens 详情 anchored at the button (client px). */
  openAutoCheckDetails?(tag: string, anchor: Rect): void;
}

const MIN_IMAGE_SCREEN_SIDE = 16;
const TAP_SCREEN_EXTENT = 4;

interface TrackedTouch {
  x: number;
  y: number;
}

export function isTextInputTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag !== 'INPUT') return false;
  const type = (target as HTMLInputElement).type;
  return !['button', 'checkbox', 'radio', 'range', 'color', 'submit', 'reset', 'file'].includes(type);
}

const INTERACTIVE_SELECTOR = [
  'button',
  'a[href]',
  'summary',
  'select',
  'input',
  'textarea',
  ...['button', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'checkbox', 'switch', 'radio', 'tab', 'option', 'link'].map((r) => `[role="${r}"]`),
].join(',');

/** A focused control that the browser activates with Space (a button, menu item, checkbox…). */
export function isInteractiveTarget(target: EventTarget | null): boolean {
  const closest = (target as Element | null)?.closest;
  return typeof closest === 'function' && closest.call(target, INTERACTIVE_SELECTOR) !== null;
}

/** The control got its focus from a mouse click or tap, not from the keyboard. */
function isPointerFocused(target: EventTarget | null): boolean {
  try {
    return (target as Element).matches(':focus-visible') === false;
  } catch {
    return false;
  }
}

type KeyLike = Pick<KeyboardEvent, 'key' | 'code'>;

/**
 * Shortcut letters follow the layout: the character the key types decides (⌘Z is the key labelled
 * Z on AZERTY and Dvorak too). Only a key that types no Latin letter (Cyrillic, Greek, an input
 * method's `Process`…) falls back to its position on a QWERTY keyboard.
 */
export function shortcutLetter(e: KeyLike): string | null {
  if (/^[a-z]$/i.test(e.key)) return e.key.toLowerCase();
  const match = /^Key([A-Z])$/.exec(e.code);
  return match ? match[1].toLowerCase() : null;
}

/** The comma key; its position counts only when it types no ASCII character (`б`, `，`…). */
export function isCommaShortcut(e: KeyLike): boolean {
  return e.key === ',' || (e.code === 'Comma' && !/^[\x20-\x7e]$/.test(e.key));
}

export class InputController {
  private rect: DOMRect;
  private touches = new Map<number, TrackedTouch>();
  private activeType: string | null = null;
  private lastCursor = '';
  private safariScale = 1;
  /** Active Force Touch trackpad pressure from WebKit's `webkitmouseforcechanged` (macOS browsers). */
  private webkitForcePressure: number | null = null;

  constructor(
    private readonly stage: HTMLElement,
    private readonly store: AppStore,
    private readonly engine: InkEngineApi,
    private readonly renderer: CanvasRenderer,
    private readonly interaction: InteractionState,
    private readonly commands: InputCommands,
  ) {
    this.rect = stage.getBoundingClientRect();
  }

  attach(): () => void {
    const stage = this.stage;
    const opts = { passive: false } as const;
    const on = <K extends keyof HTMLElementEventMap>(type: K, fn: (e: HTMLElementEventMap[K]) => void) => {
      stage.addEventListener(type, fn as EventListener, opts);
      return () => stage.removeEventListener(type, fn as EventListener);
    };
    const onWindow = <K extends keyof WindowEventMap>(type: K, fn: (e: WindowEventMap[K]) => void) => {
      window.addEventListener(type, fn as EventListener, opts);
      return () => window.removeEventListener(type, fn as EventListener);
    };
    const offs = [
      on('pointerdown', (e) => this.onPointerDown(e)),
      on('pointermove', (e) => this.onPointerMove(e)),
      on('pointerup', (e) => this.onPointerUp(e, false)),
      on('pointercancel', (e) => this.onPointerUp(e, true)),
      on('pointerleave', (e) => this.onPointerLeave(e)),
      on('wheel', (e) => this.onWheel(e)),
      on('contextmenu', (e) => e.preventDefault()),
      on('auxclick', (e) => e.preventDefault()),
      onWindow('keydown', (e) => this.onKeyDown(e)),
      onWindow('keyup', (e) => this.onKeyUp(e)),
      onWindow('blur', () => {
        this.setSpace(false);
        this.webkitForcePressure = null;
      }),
      onWindow('paste', (e) => this.onPaste(e)),
    ];
    // Safari / WebKit proprietary Force Touch trackpad events on macOS.
    const forceWillBegin = (e: Event) => {
      // Blocks Safari's Look Up / QuickLook popup on Force Click and opts into continuous force updates.
      e.preventDefault();
    };
    const forceChanged = (e: Event) => {
      const target = e.target;
      if (this.gesture?.kind !== 'draw' && !(target instanceof Node && stage.contains(target))) return;
      const force = (e as WebKitForceMouseEvent).webkitForce;
      const normalized = typeof force === 'number' ? normalizeWebkitForce(force) : null;
      if (normalized !== null) {
        this.webkitForcePressure = normalized;
      } else if (this.gesture?.kind !== 'draw') {
        this.webkitForcePressure = null;
      }
    };
    const forceUp = (e: Event) => {
      if (this.gesture?.kind === 'draw') return;
      const force = (e as WebKitForceMouseEvent).webkitForce;
      this.webkitForcePressure = typeof force === 'number' ? normalizeWebkitForce(force) : null;
    };
    stage.addEventListener('webkitmouseforcewillbegin', forceWillBegin, opts);
    stage.addEventListener('webkitmouseforcedown', forceWillBegin, opts);
    window.addEventListener('webkitmouseforcechanged', forceChanged, false);
    window.addEventListener('webkitmouseforceup', forceUp, false);
    offs.push(() => {
      stage.removeEventListener('webkitmouseforcewillbegin', forceWillBegin);
      stage.removeEventListener('webkitmouseforcedown', forceWillBegin);
      window.removeEventListener('webkitmouseforcechanged', forceChanged);
      window.removeEventListener('webkitmouseforceup', forceUp);
    });
    // Safari's proprietary trackpad pinch events.
    const gestureStart = (e: Event) => {
      e.preventDefault();
      this.safariScale = 1;
    };
    const gestureChange = (e: Event) => {
      e.preventDefault();
      const g = e as Event & { scale: number; clientX: number; clientY: number };
      const factor = g.scale / this.safariScale;
      this.safariScale = g.scale;
      this.store.zoomAt(factor, this.toScreen(g.clientX, g.clientY));
    };
    stage.addEventListener('gesturestart', gestureStart, opts);
    stage.addEventListener('gesturechange', gestureChange, opts);
    stage.addEventListener('gestureend', gestureStart, opts);
    offs.push(() => {
      stage.removeEventListener('gesturestart', gestureStart);
      stage.removeEventListener('gesturechange', gestureChange);
      stage.removeEventListener('gestureend', gestureStart);
    });
    this.updateCursor();
    return () => offs.forEach((off) => off());
  }

  /** Call when the stage moves or resizes. */
  measure(): void {
    this.rect = this.stage.getBoundingClientRect();
  }

  // MARK: - Coordinates

  private toScreen(clientX: number, clientY: number): Point {
    return { x: clientX - this.rect.left, y: clientY - this.rect.top };
  }

  private toCanvas(clientX: number, clientY: number): Point {
    return this.store.screenToCanvas(this.toScreen(clientX, clientY));
  }

  private get scale(): number {
    return this.store.viewport.scale;
  }

  private set gesture(g: Gesture | null) {
    this.interaction.gesture = g;
    // Exposed to the DOM layers above the canvas (selection capsule hides during a gesture; a
    // palm touching a floating button while the pen writes is ignored).
    const ds = this.stage.dataset;
    if (g) {
      ds.gesture = g.kind;
      ds.gesturePointer = this.activeType ?? '';
    } else {
      delete ds.gesture;
      delete ds.gesturePointer;
    }
  }

  private get gesture(): Gesture | null {
    return this.interaction.gesture;
  }

  // MARK: - Pointer down

  private onPointerDown(e: PointerEvent): void {
    this.measure();
    const active = document.activeElement;
    if (active instanceof HTMLElement && active !== document.body && !this.stage.contains(active)) active.blur();

    if (e.pointerType === 'touch') {
      this.touches.set(e.pointerId, this.toScreen(e.clientX, e.clientY));
      // A palm resting while the pen writes never does anything.
      if (this.gesture && this.activeType === 'pen') return;
      if (this.touches.size >= 2) {
        this.startPinch();
        e.preventDefault();
        return;
      }
    }
    // The palm often lands before the nib: the pen takes over from a touch pan / pinch at once. The
    // fingers still on the glass are ignored from here on (their pointer is no longer the gesture's).
    if (e.pointerType === 'pen' && this.gesture && this.activeType === 'touch') this.cancelGesture();
    if (this.gesture) return; // one gesture at a time
    if (e.pointerType === 'mouse' && e.button !== 0 && e.button !== 1) return;

    // 详情 buttons win over every tool (and over one-finger panning).
    if (e.button === 0 && !this.interaction.spaceDown && this.openDetailsAt(e.clientX, e.clientY)) {
      e.preventDefault();
      return;
    }

    e.preventDefault();
    try {
      this.stage.setPointerCapture(e.pointerId);
    } catch {
      // Synthetic events can't be captured.
    }
    this.activeType = e.pointerType;
    this.stage.dataset.gesturePointer = e.pointerType;
    const screen = this.toScreen(e.clientX, e.clientY);

    const panByTouch = e.pointerType === 'touch' && this.store.prefs.palmRejection;
    if (e.button === 1 || this.interaction.spaceDown || panByTouch) {
      this.gesture = { kind: 'pan', pointerId: e.pointerId, last: screen };
      this.updateCursor();
      return;
    }

    const p = this.store.screenToCanvas(screen);
    this.interaction.hover = p;
    this.interaction.hoverType = e.pointerType;
    this.startTool(e, p);
  }

  private openDetailsAt(clientX: number, clientY: number): boolean {
    const hit = this.commands.autoCheckButtonAt?.(this.toCanvas(clientX, clientY));
    if (!hit || !this.commands.openAutoCheckDetails) return false;
    const a = this.store.canvasToScreen({ x: hit.rect.x, y: hit.rect.y });
    const s = this.scale;
    this.commands.openAutoCheckDetails(hit.tag, {
      x: a.x + this.rect.left,
      y: a.y + this.rect.top,
      width: hit.rect.width * s,
      height: hit.rect.height * s,
    });
    return true;
  }

  private startTool(e: PointerEvent, p: Point): void {
    const store = this.store;
    const scale = this.scale;
    switch (store.tool) {
      case 'pen': {
        store.clearSelection();
        const session = this.engine.createSmoother(Math.min(1, Math.max(0.25, 1 / scale)), 0.5 / scale);
        const gesture: DrawGesture = {
          kind: 'draw',
          pointerId: e.pointerId,
          session,
          width: store.prefs.penWidth,
          color: { ...store.prefs.penColor },
          committed: new Path2D(),
          lastCommitted: null,
          predicted: [],
          dirty: null,
        };
        this.gesture = gesture;
        this.addSamples(gesture, e, true);
        this.renderer.drawLiveNow();
        break;
      }
      case 'eraser': {
        store.clearSelection();
        this.gesture = { kind: 'erase', pointerId: e.pointerId, before: store.board, epoch: store.documentEpoch, last: p, changed: false };
        store.beginLiveGesture();
        this.eraseAlong(p, p);
        break;
      }
      case 'lasso': {
        const image = store.resizableImage();
        const corner = image ? this.cornerAt(image.frame, p) : null;
        if (image && corner) {
          this.gesture = { kind: 'resize', pointerId: e.pointerId, id: image.id, corner, original: image.frame, frame: image.frame };
          this.renderer.invalidate(Layer.static | Layer.overlay);
        } else if (store.selection.size > 0 && this.insideSelection(p)) {
          this.gesture = { kind: 'move', pointerId: e.pointerId, start: p, dx: 0, dy: 0 };
          this.renderer.invalidate(Layer.static | Layer.overlay);
        } else {
          store.clearSelection();
          this.gesture =
            store.prefs.selectionMode === 'rectangle'
              ? { kind: 'rect', pointerId: e.pointerId, start: p, current: p }
              : { kind: 'lasso', pointerId: e.pointerId, points: [p] };
        }
        break;
      }
      case 'insertSpace': {
        store.clearSelection();
        const view = geometryView(store.board);
        const ids = this.engine.itemsBelow(view, p.y);
        this.gesture = {
          kind: 'insertSpace',
          pointerId: e.pointerId,
          lineY: p.y,
          ids: new Set(ids),
          minDelta: this.engine.minimumSpaceDelta(view, p.y, ids),
          delta: 0,
          movingBounds: boundsOfIds(store.board, new Set(ids)),
        };
        this.renderer.invalidate(Layer.static | Layer.overlay);
        break;
      }
    }
    this.updateCursor();
    this.renderer.invalidate(Layer.overlay);
  }

  private startPinch(): void {
    // A finger that started inking / erasing / selecting is cancelled: two fingers mean navigation.
    this.cancelGesture();
    const [a, b] = [...this.touches.entries()].slice(0, 2);
    this.gesture = {
      kind: 'pinch',
      ids: [a[0], b[0]],
      center: { x: (a[1].x + b[1].x) / 2, y: (a[1].y + b[1].y) / 2 },
      distance: Math.max(1, Math.hypot(a[1].x - b[1].x, a[1].y - b[1].y)),
    };
    this.activeType = 'touch';
  }

  /** Abandons the current gesture without committing (live eraser changes are reverted). */
  cancelGesture(): void {
    const g = this.gesture;
    if (!g) return;
    if (g.kind === 'draw') {
      g.session.dispose();
      this.renderer.clearLiveWithNextFrame();
    } else if (g.kind === 'erase') {
      if (g.changed && g.epoch === this.store.documentEpoch) this.store.setBoardLive(g.before);
      this.store.endLiveGesture();
    }
    this.gesture = null;
    this.activeType = null;
    this.webkitForcePressure = null;
    this.renderer.invalidate(Layer.all);
    this.updateCursor();
  }

  // MARK: - Pointer move

  private onPointerMove(e: PointerEvent): void {
    if (e.pointerType === 'touch' && this.touches.has(e.pointerId)) {
      this.touches.set(e.pointerId, this.toScreen(e.clientX, e.clientY));
    }
    const g = this.gesture;

    if (g?.kind === 'pinch') {
      if (g.ids.includes(e.pointerId)) this.updatePinch(g);
      return;
    }

    if (!g || ('pointerId' in g && g.pointerId !== e.pointerId)) {
      // Hover (mouse, or a pen hovering above the screen).
      if (e.pointerType !== 'touch') {
        this.interaction.hover = this.toCanvas(e.clientX, e.clientY);
        this.interaction.hoverType = e.pointerType;
        if (this.store.tool === 'insertSpace' || this.store.tool === 'eraser') this.renderer.invalidate(Layer.overlay);
        this.updateCursor();
      }
      return;
    }

    e.preventDefault();
    const p = this.toCanvas(e.clientX, e.clientY);
    this.interaction.hover = p;
    this.interaction.hoverType = e.pointerType;

    switch (g.kind) {
      case 'draw':
        this.addSamples(g, e, false);
        this.renderer.drawLiveNow();
        break;
      case 'erase': {
        for (const sample of coalesced(e)) {
          const q = this.toCanvas(sample.clientX, sample.clientY);
          this.eraseAlong(g.last, q);
          g.last = q;
        }
        this.renderer.invalidate(Layer.overlay);
        break;
      }
      case 'lasso': {
        const last = g.points[g.points.length - 1];
        if (Math.hypot(p.x - last.x, p.y - last.y) * this.scale >= 2) {
          g.points.push(p);
          this.renderer.invalidate(Layer.overlay);
        }
        break;
      }
      case 'rect':
        g.current = p;
        this.renderer.invalidate(Layer.overlay);
        break;
      case 'move':
        g.dx = p.x - g.start.x;
        g.dy = p.y - g.start.y;
        this.renderer.invalidate(Layer.overlay);
        break;
      case 'resize':
        g.frame = this.engine.resizeRect(g.original, g.corner, p, MIN_IMAGE_SCREEN_SIDE / this.scale);
        this.renderer.invalidate(Layer.overlay);
        break;
      case 'insertSpace':
        g.delta = Math.max(g.minDelta, p.y - g.lineY);
        if (g.movingBounds) this.store.growWorld(offsetRect(g.movingBounds, 0, g.delta));
        this.renderer.invalidate(Layer.overlay);
        break;
      case 'pan': {
        const s = this.toScreen(e.clientX, e.clientY);
        this.store.panBy(s.x - g.last.x, s.y - g.last.y);
        g.last = s;
        break;
      }
    }
  }

  private updatePinch(g: Extract<Gesture, { kind: 'pinch' }>): void {
    const a = this.touches.get(g.ids[0]);
    const b = this.touches.get(g.ids[1]);
    if (!a || !b) return;
    const center = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    const distance = Math.max(1, Math.hypot(a.x - b.x, a.y - b.y));
    this.store.panBy(center.x - g.center.x, center.y - g.center.y);
    this.store.zoomAt(distance / g.distance, center);
    g.center = center;
    g.distance = distance;
  }

  /** Feeds coalesced samples to the smoother and extends the committed outline incrementally. */
  private addSamples(g: DrawGesture, e: PointerEvent, isDownEvent: boolean): void {
    const nativeState = readNativePressure();
    const now = performance.now();
    let lastPressure = g.lastCommitted?.pressure ?? null;
    for (const sample of coalesced(e)) {
      const c = this.toCanvas(sample.clientX, sample.clientY);
      const pressure = resolveSamplePressure({
        pointerType: sample.pointerType || e.pointerType,
        samplePressure: sample.pressure,
        parentPressure: e.pressure,
        lastPressure,
        webkitForcePressure: this.webkitForcePressure,
        nativeState,
        isDownEvent,
        now,
      });
      lastPressure = pressure;
      const point: InkPoint = { x: c.x, y: c.y, pressure };
      const added = g.session.add(point);
      if (added.length > 0) {
        const segment = g.lastCommitted ? [g.lastCommitted, ...added] : added;
        g.committed.addPath(commandsToPath2D(this.engine.strokeOutlineCommands(segment, g.width)));
        g.lastCommitted = added[added.length - 1];
      }
    }
    const predicted = typeof e.getPredictedEvents === 'function' ? e.getPredictedEvents() : [];
    const pressure =
      g.lastCommitted?.pressure ??
      lastPressure ??
      resolveSamplePressure({
        pointerType: e.pointerType,
        samplePressure: e.pressure,
        webkitForcePressure: this.webkitForcePressure,
        nativeState,
        isDownEvent,
        now,
      });
    g.predicted = predicted.slice(0, 3).map((p) => ({ ...this.toCanvas(p.clientX, p.clientY), pressure }));
  }

  private eraseAlong(a: Point, b: Point): void {
    const g = this.gesture;
    if (g?.kind !== 'erase' || g.epoch !== this.store.documentEpoch) return;
    const radius = this.store.prefs.eraserRadius / this.scale;
    const maxInk = this.engine.strokeRadius(1, 4.5) * 4; // generous: covers any preset or loaded width
    const step = eraseStrokes(this.engine, this.store.board.strokes, a, b, radius, maxInk);
    if (!step) return;
    g.changed = true;
    this.store.setBoardLive({ ...this.store.board, strokes: step.strokes });
  }

  // MARK: - Pointer up

  private onPointerUp(e: PointerEvent, cancelled: boolean): void {
    if (e.pointerType === 'touch') this.touches.delete(e.pointerId);
    const g = this.gesture;
    if (!g) return;

    if (g.kind === 'pinch') {
      if (!g.ids.includes(e.pointerId)) return;
      this.gesture = null;
      this.activeType = null;
      // The remaining finger may continue as a one-finger pan when palm rejection is on.
      this.updateCursor();
      return;
    }
    if (g.pointerId !== e.pointerId) return;
    this.gesture = null;
    this.activeType = null;
    this.webkitForcePressure = null;
    const store = this.store;
    const scale = this.scale;

    switch (g.kind) {
      case 'draw': {
        const points = g.session.finish();
        g.session.dispose();
        store.addStroke(points, g.width, g.color);
        this.renderer.clearLiveWithNextFrame();
        break;
      }
      case 'erase':
        // `before` belongs to the document the eraser started on.
        if (g.changed && g.epoch === store.documentEpoch) store.recordUndo(g.before, 'erase');
        store.endLiveGesture();
        break;
      case 'lasso': {
        if (cancelled) break;
        const xs = g.points.map((q) => q.x);
        const ys = g.points.map((q) => q.y);
        const extent = Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)) * scale;
        const view = geometryView(store.board);
        if (extent < TAP_SCREEN_EXTENT) {
          const hit = this.engine.hitTest(view, g.points[0], TAP_SCREEN_EXTENT / scale);
          store.setSelection(hit ? [hit] : []);
        } else {
          store.setSelection(this.engine.selectLasso(view, g.points));
        }
        break;
      }
      case 'rect': {
        if (cancelled) break;
        const r: Rect = {
          x: Math.min(g.start.x, g.current.x),
          y: Math.min(g.start.y, g.current.y),
          width: Math.abs(g.current.x - g.start.x),
          height: Math.abs(g.current.y - g.start.y),
        };
        const view = geometryView(store.board);
        if (Math.max(r.width, r.height) * scale < TAP_SCREEN_EXTENT) {
          const hit = this.engine.hitTest(view, g.start, TAP_SCREEN_EXTENT / scale);
          store.setSelection(hit ? [hit] : []);
        } else {
          store.setSelection(this.engine.selectRect(view, r));
        }
        break;
      }
      case 'move':
        if (!cancelled && (g.dx !== 0 || g.dy !== 0)) {
          store.commit(translateItems(this.engine, store.board, [...store.selection], g.dx, g.dy), 'move', store.selection);
        }
        break;
      case 'resize': {
        const f = g.frame;
        const o = g.original;
        if (!cancelled && (f.x !== o.x || f.y !== o.y || f.width !== o.width || f.height !== o.height)) {
          const images = store.board.images.map((im) => (im.id === g.id ? { ...im, frame: f } : im));
          store.commit({ ...store.board, images }, 'resizeImage', store.selection);
        }
        break;
      }
      case 'insertSpace':
        if (!cancelled && g.delta !== 0 && g.ids.size > 0) {
          store.commit(translateItems(this.engine, store.board, [...g.ids], 0, g.delta), g.delta > 0 ? 'insertSpace' : 'removeSpace');
        }
        break;
      case 'pan':
        break;
    }
    this.renderer.invalidate(Layer.static | Layer.overlay);
    this.updateCursor();
  }

  private onPointerLeave(e: PointerEvent): void {
    if (this.gesture) return;
    if (e.pointerType === 'touch') return;
    this.interaction.hover = null;
    this.renderer.invalidate(Layer.overlay);
  }

  // MARK: - Wheel & trackpad

  private onWheel(e: WheelEvent): void {
    e.preventDefault();
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? this.store.viewport.height : 1;
    if (e.ctrlKey || e.metaKey) {
      // Trackpad pinch arrives as ctrl+wheel with small deltas; mouse wheels jump by ~100.
      const d = Math.max(-50, Math.min(50, e.deltaY * unit));
      this.store.zoomAt(Math.exp(-d * 0.01), this.toScreen(e.clientX, e.clientY));
      return;
    }
    let dx = e.deltaX * unit;
    let dy = e.deltaY * unit;
    if (e.shiftKey && dx === 0) {
      dx = dy;
      dy = 0;
    }
    this.store.panBy(-dx, -dy);
  }

  // MARK: - Keyboard

  private onKeyDown(e: KeyboardEvent): void {
    if (e.defaultPrevented || isTextInputTarget(e.target)) return;
    if (document.querySelector('dialog[open]')) return;
    const store = this.store;
    const mod = e.metaKey || e.ctrlKey;
    const key = e.key.toLowerCase();
    const letter = shortcutLetter(e);

    if (mod && !e.altKey) {
      if (letter === 'z') {
        e.preventDefault();
        if (this.gesture) return;
        if (e.shiftKey) store.redo();
        else store.undo();
        return;
      }
      if (letter === 'y' && e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        if (!this.gesture) store.redo();
        return;
      }
      if (letter === 'o') {
        e.preventDefault();
        this.commands.openFile();
        return;
      }
      if (letter === 's') {
        e.preventDefault();
        this.commands.saveFile(e.shiftKey);
        return;
      }
      if (letter === 'e' && e.shiftKey) {
        e.preventDefault();
        this.commands.exportPng();
        return;
      }
      if (letter === 'p' && e.shiftKey && this.commands.exportPdf) {
        e.preventDefault();
        this.commands.exportPdf();
        return;
      }
      if (letter === 'l' && e.shiftKey && this.commands.convertSelectionLatex) {
        e.preventDefault();
        if (!this.gesture) this.commands.convertSelectionLatex();
        return;
      }
      if (letter === 'k' && e.shiftKey && this.commands.checkLatest) {
        e.preventDefault();
        this.commands.checkLatest();
        return;
      }
      // ⌘K (never ⇧⌘K, handled above): ask about the selection.
      if (letter === 'k' && !e.shiftKey && this.commands.askSelection) {
        e.preventDefault();
        if (!this.gesture) this.commands.askSelection();
        return;
      }
      if (letter === 'n' && this.commands.newBoard) {
        // Desktop only (the app passes these commands only where the browser does not own ⌘N).
        if (e.shiftKey && this.commands.newFromReference) {
          e.preventDefault();
          this.commands.newFromReference();
        } else if (!e.shiftKey) {
          e.preventDefault();
          this.commands.newBoard();
        }
        return;
      }
      if (isCommaShortcut(e) && !e.shiftKey && this.commands.openSettings) {
        e.preventDefault();
        this.commands.openSettings();
        return;
      }
      if (letter === 'a') {
        e.preventDefault();
        store.selectAll();
        return;
      }
      if (key === '=' || key === '+') {
        e.preventDefault();
        store.zoomAt(1.25);
        return;
      }
      if (key === '-' || key === '_') {
        e.preventDefault();
        store.zoomAt(0.8);
        return;
      }
      if (key === '0') {
        e.preventDefault();
        store.setZoom(1);
        return;
      }
      return; // ⌘V reaches the paste event; other combos belong to the browser.
    }
    if (e.altKey || mod) return;

    if (key === ' ' || e.code === 'Space') {
      // Space activates a focused control. A button that was merely clicked keeps the focus too: with
      // the pointer back over the canvas, Space means panning again.
      if (isInteractiveTarget(e.target) && !(this.interaction.hover && isPointerFocused(e.target))) return;
      e.preventDefault();
      if (!e.repeat) this.setSpace(true);
      return;
    }
    if (key === 'backspace' || key === 'delete') {
      if (store.selection.size > 0 && !this.gesture) {
        e.preventDefault();
        store.deleteSelection();
      }
      return;
    }
    if (key === 'escape') {
      if (this.gesture && (this.gesture.kind === 'lasso' || this.gesture.kind === 'rect')) this.cancelGesture();
      store.clearSelection();
      return;
    }
    if (key === '?') {
      this.commands.showShortcuts();
      return;
    }
    if (letter === 'q' && this.commands.askSelection) {
      if (e.repeat || this.gesture || this.commands.isOverlayOpen?.()) return;
      e.preventDefault();
      this.commands.askSelection();
      return;
    }
    const tool = letter ? TOOL_KEYS[letter] : undefined;
    if (tool && !e.repeat && !this.gesture) {
      e.preventDefault();
      store.setTool(tool);
    }
  }

  private onKeyUp(e: KeyboardEvent): void {
    // Buttons act on key-up: only a Space that was taken for panning is swallowed.
    if ((e.key === ' ' || e.code === 'Space') && this.interaction.spaceDown) {
      e.preventDefault();
      this.setSpace(false);
    }
  }

  private setSpace(down: boolean): void {
    if (this.interaction.spaceDown === down) return;
    this.interaction.spaceDown = down;
    this.updateCursor();
  }

  private onPaste(e: ClipboardEvent): void {
    if (isTextInputTarget(e.target)) return;
    const data = e.clipboardData;
    if (!data) return;
    const files: File[] = [];
    for (const item of Array.from(data.items ?? [])) {
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
    if (files.length === 0) return;
    e.preventDefault();
    this.commands.insertImageFiles(files);
  }

  // MARK: - Hit testing & cursor

  private cornerAt(frame: Rect, p: Point): ResizeCorner | null {
    const reach = HANDLE_SCREEN_SIZE / this.scale;
    for (const corner of CORNERS) {
      const c = cornerPoint(frame, corner);
      if (Math.abs(p.x - c.x) <= reach && Math.abs(p.y - c.y) <= reach) return corner;
    }
    return null;
  }

  private insideSelection(p: Point): boolean {
    const frame = selectionFrame(this.store.board, this.store.selection, this.scale);
    return frame !== null && rectContains(frame, p);
  }

  /** Recomputes the stage cursor for the tool, hover position and gesture. */
  updateCursor(): void {
    const store = this.store;
    const g = this.gesture;
    const hover = this.interaction.hover;
    let cursor: string;
    const overButton = !g && hover && this.commands.autoCheckButtonAt?.(hover);
    if (overButton) cursor = 'default';
    else if (g?.kind === 'pan' || g?.kind === 'move') cursor = 'grabbing';
    else if (g?.kind === 'resize') cursor = resizeCursor(g.corner);
    else if (this.interaction.spaceDown) cursor = 'grab';
    else if (store.tool === 'pen') cursor = penCursor(store.prefs.penColor);
    else if (store.tool === 'eraser') cursor = eraserCursor(store.prefs.eraserRadius);
    else if (store.tool === 'insertSpace') cursor = 'row-resize';
    else {
      cursor = 'crosshair';
      const image = store.resizableImage();
      const corner = image && hover ? this.cornerAt(image.frame, hover) : null;
      if (corner) cursor = resizeCursor(corner);
      else if (hover && store.selection.size > 0 && this.insideSelection(hover)) cursor = 'grab';
    }
    if (cursor !== this.lastCursor) {
      this.lastCursor = cursor;
      this.stage.style.cursor = cursor;
    }
  }

  /** Store changes that affect the cursor (tool, colour, radius, selection). */
  onStoreChange(changes: number): void {
    if (changes & (Change.tool | Change.prefs | Change.selection | Change.board | Change.autoCheck | Change.ui)) this.updateCursor();
  }
}

function coalesced(e: PointerEvent): PointerEvent[] {
  if (typeof e.getCoalescedEvents === 'function') {
    const events = e.getCoalescedEvents();
    if (events.length > 0) return events;
  }
  return [e];
}
