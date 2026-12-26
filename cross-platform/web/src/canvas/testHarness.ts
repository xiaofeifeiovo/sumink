/**
 * A canvas for tests (used only by `*.test.ts`): Vitest runs in Node, so these are the few DOM pieces
 * the canvas code touches, a 2D context that records what is drawn, and an `InputController` wired to
 * a real `AppStore`.
 */
import { vi } from 'vitest';
import { defaultPreferences, type KeyValueStorage, type Preferences } from '../model/preferences';
import { AppStore } from '../model/store';
import { createFallbackEngine } from '../wasm/fallbackEngine';
import { InputController, type InputCommands } from './input';
import { createInteractionState } from './interaction';
import type { CanvasRenderer } from './renderer';

type Listener = (e: unknown) => void;

class FakeTarget {
  private listeners = new Map<string, Set<Listener>>();
  addEventListener(type: string, fn: Listener) {
    this.listeners.set(type, (this.listeners.get(type) ?? new Set()).add(fn));
  }
  removeEventListener(type: string, fn: Listener) {
    this.listeners.get(type)?.delete(fn);
  }
  fire(type: string, event: object) {
    for (const fn of this.listeners.get(type) ?? []) fn(event);
    return event as { defaultPrevented: boolean };
  }
}

export class FakeElement extends FakeTarget {
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  isContentEditable = false;
  /** Focused with the keyboard (`:focus-visible`). */
  focusVisible = true;
  constructor(
    readonly tagName: string,
    private readonly role: string | null = null,
    private readonly parent: FakeElement | null = null,
  ) {
    super();
  }
  getBoundingClientRect() {
    return { left: 0, top: 0, width: 1000, height: 800 };
  }
  setPointerCapture() {}
  contains() {
    return false;
  }
  blur() {}
  matches(selector: string) {
    if (selector !== ':focus-visible') throw new Error(selector);
    return this.focusVisible;
  }
  /** Supports the simple selector list of `isInteractiveTarget`. */
  closest(selectors: string): FakeElement | null {
    const own = selectors.split(',').some((s) => {
      const role = /^\[role="(.+)"\]$/.exec(s);
      return role ? role[1] === this.role : s === this.tagName.toLowerCase();
    });
    return own ? this : (this.parent?.closest(selectors) ?? null);
  }
}

class FakePath2D {
  addPath() {}
  moveTo() {}
  lineTo() {}
  bezierCurveTo() {}
  closePath() {}
}

const engine = createFallbackEngine();
export const BLACK = { red: 0, green: 0, blue: 0, alpha: 255 };
/** A horizontal line of ink at `y`, from x = 100 to 245. */
export const inkRow = (y: number) => Array.from({ length: 30 }, (_, i) => ({ x: 100 + i * 5, y, pressure: 0.6 }));

/** Opens or closes a modal `<dialog>` over the app; undone by `vi.unstubAllGlobals()`. */
export function showDialog(open: boolean): void {
  vi.stubGlobal('document', { activeElement: null, body: null, querySelector: (selector: string) => (open && selector === 'dialog[open]' ? {} : null) });
}

/** Call in `beforeEach`; undone by `vi.unstubAllGlobals()`. */
export function stubCanvasDom(): void {
  showDialog(false);
  vi.stubGlobal('HTMLElement', FakeElement);
  vi.stubGlobal('Node', FakeElement);
  vi.stubGlobal('Path2D', FakePath2D);
}

export interface CanvasCall {
  name: string;
  args: number[];
  fillStyle: unknown;
}

/** A 2D context that records what is called on it, and keeps the transform. */
export function fakeContext() {
  const calls: CanvasCall[] = [];
  let transform = { a: 1, d: 1, e: 0, f: 0 };
  const state: Record<string, unknown> = { canvas: { width: 1000, height: 800 }, getTransform: () => transform };
  const ctx = new Proxy(state, {
    get: (target, name: string) =>
      name in target
        ? target[name]
        : (...args: number[]) => {
            calls.push({ name, args, fillStyle: target.fillStyle });
            if (name === 'setTransform') transform = { a: args[0], d: args[3], e: args[4], f: args[5] };
          },
  });
  return { ctx: ctx as unknown as CanvasRenderingContext2D, calls, count: (name: string) => calls.filter((c) => c.name === name).length };
}

export interface CanvasInputOptions {
  prefs?: Partial<Preferences>;
  /** Preferences come from here instead of `prefs`. */
  prefsStorage?: KeyValueStorage;
  /** Replaces commands; `undefined` is a command the app does not offer (⌘N in a browser). */
  commands?: Partial<InputCommands>;
}

type PointerKind = 'pen' | 'touch' | 'mouse';
export type CanvasInput = ReturnType<typeof canvasInput>;

/** An `InputController` on a 1000 × 800 stage at 100 % in a window of its own, with helpers that send it events. */
export function canvasInput(options: CanvasInputOptions = {}) {
  const windowTarget = new FakeTarget();
  vi.stubGlobal('window', windowTarget);
  const store = new AppStore({
    engine,
    prefsStorage: options.prefsStorage,
    ...(options.prefsStorage ? {} : { initialPreferences: { ...defaultPreferences(false), ...options.prefs } }),
  });
  store.setViewportSize(1000, 800);
  const stage = new FakeElement('DIV');
  const interaction = createInteractionState();
  const renderer = { invalidate: () => undefined, drawLiveNow: () => undefined, clearLiveWithNextFrame: () => undefined } as unknown as CanvasRenderer;
  /** Every command the canvas asked the app for. */
  const log: string[] = [];
  const commands: InputCommands = {
    openFile: () => log.push('open'),
    saveFile: (saveAs) => log.push(saveAs ? 'saveAs' : 'save'),
    exportPng: () => log.push('png'),
    insertImageFiles: (files) => log.push(`images:${files.length}`),
    showShortcuts: () => log.push('shortcuts'),
    askSelection: () => log.push('ask'),
    openSettings: () => log.push('settings'),
    newBoard: () => log.push('new'),
    newFromReference: () => log.push('newFromReference'),
    exportPdf: () => log.push('pdf'),
    convertSelectionLatex: () => log.push('latex'),
    checkLatest: () => log.push('check'),
    ...options.commands,
  };
  const controller = new InputController(stage as unknown as HTMLElement, store, engine, renderer, interaction, commands);
  controller.attach();

  const event = (fields: object) => ({
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    ...fields,
  });
  return {
    store,
    interaction,
    controller,
    log,
    stage,
    pointer: (type: string, pointerType: PointerKind, pointerId: number, x: number, y: number, extra: object = {}) =>
      stage.fire(type, event({ pointerType, pointerId, clientX: x, clientY: y, button: 0, buttons: type === 'pointerup' ? 0 : 1, pressure: 0.6, target: stage, ...extra })),
    key: (type: 'keydown' | 'keyup', key: string, code: string, extra: object = {}) =>
      windowTarget.fire(type, event({ key, code, target: stage, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, repeat: false, ...extra })),
    wheel: (extra: object) => stage.fire('wheel', event({ deltaX: 0, deltaY: 0, deltaMode: 0, clientX: 500, clientY: 400, target: stage, ...extra })),
    /** Pastes `files` image files (⌘V reaches the canvas as a `paste` event). */
    paste: (files: number) =>
      windowTarget.fire('paste', event({ target: stage, clipboardData: { items: Array.from({ length: files }, () => ({ kind: 'file', type: 'image/png', getAsFile: () => ({}) })) } })),
  };
}
