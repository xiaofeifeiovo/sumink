import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppStore } from '../model/store';
import { defaultPreferences } from '../model/preferences';
import { createFallbackEngine } from '../wasm/fallbackEngine';
import { InputController, isCommaShortcut, isInteractiveTarget, shortcutLetter, type InputCommands } from './input';
import { createInteractionState } from './interaction';
import type { CanvasRenderer } from './renderer';

// The few DOM pieces the controller touches (Vitest runs in Node, without a DOM).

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

class FakeElement extends FakeTarget {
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
const BLACK = { red: 0, green: 0, blue: 0, alpha: 255 };
const row = (y: number) => Array.from({ length: 30 }, (_, i) => ({ x: 100 + i * 5, y, pressure: 0.6 }));

let windowTarget: FakeTarget;

beforeEach(() => {
  windowTarget = new FakeTarget();
  vi.stubGlobal('window', windowTarget);
  vi.stubGlobal('document', { activeElement: null, body: null, querySelector: () => null });
  vi.stubGlobal('HTMLElement', FakeElement);
  vi.stubGlobal('Node', FakeElement);
  vi.stubGlobal('Path2D', FakePath2D);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function setup(options: { palmRejection?: boolean } = {}) {
  const store = new AppStore({ engine, initialPreferences: { ...defaultPreferences(false), palmRejection: options.palmRejection ?? true } });
  store.setViewportSize(1000, 800);
  const stage = new FakeElement('DIV');
  const interaction = createInteractionState();
  const renderer = { invalidate: () => undefined, drawLiveNow: () => undefined, clearLiveWithNextFrame: () => undefined } as unknown as CanvasRenderer;
  const log: string[] = [];
  const commands: InputCommands = {
    openFile: () => log.push('open'),
    saveFile: (saveAs) => log.push(saveAs ? 'saveAs' : 'save'),
    exportPng: () => log.push('png'),
    insertImageFiles: () => undefined,
    showShortcuts: () => log.push('shortcuts'),
    askSelection: () => log.push('ask'),
    openSettings: () => log.push('settings'),
    newBoard: () => log.push('new'),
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
  const pointer = (type: string, pointerType: 'pen' | 'touch' | 'mouse', pointerId: number, x: number, y: number) =>
    stage.fire(type, event({ pointerType, pointerId, clientX: x, clientY: y, button: 0, pressure: 0.6, target: stage }));
  const key = (type: 'keydown' | 'keyup', k: string, code: string, extra: object = {}) =>
    windowTarget.fire(type, event({ key: k, code, target: stage, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, repeat: false, ...extra }));
  return { store, interaction, controller, log, pointer, key };
}

describe('pen over a resting palm', () => {
  it('writes at once when the palm landed first and is panning', () => {
    const t = setup();
    t.pointer('pointerdown', 'touch', 1, 500, 500);
    expect(t.interaction.gesture?.kind).toBe('pan');
    t.pointer('pointerdown', 'pen', 2, 100, 100);
    expect(t.interaction.gesture).toMatchObject({ kind: 'draw', pointerId: 2 });
    const viewport = { ...t.store.viewport };
    for (let i = 1; i <= 20; i++) {
      t.pointer('pointermove', 'pen', 2, 100 + i * 5, 100);
      t.pointer('pointermove', 'touch', 1, 500 + i, 500 + i); // the palm keeps rolling
    }
    t.pointer('pointerup', 'touch', 1, 520, 520);
    t.pointer('pointerup', 'pen', 2, 200, 100);
    expect(t.store.board.strokes).toHaveLength(1);
    expect(t.store.viewport).toMatchObject({ x: viewport.x, y: viewport.y, scale: viewport.scale });
    expect(t.interaction.gesture).toBeNull();
  });

  it('takes over from a two-finger pinch too', () => {
    const t = setup();
    t.pointer('pointerdown', 'touch', 1, 400, 500);
    t.pointer('pointerdown', 'touch', 2, 600, 500);
    expect(t.interaction.gesture?.kind).toBe('pinch');
    t.pointer('pointerdown', 'pen', 3, 100, 100);
    expect(t.interaction.gesture).toMatchObject({ kind: 'draw', pointerId: 3 });
    const scale = t.store.viewport.scale;
    t.pointer('pointermove', 'touch', 2, 900, 500);
    t.pointer('pointermove', 'pen', 3, 160, 100);
    t.pointer('pointerup', 'pen', 3, 160, 100);
    expect(t.store.viewport.scale).toBe(scale);
    expect(t.store.board.strokes).toHaveLength(1);
  });

  it('a stroke started by the palm with 防误触 off is dropped, not kept beside the pen’s', () => {
    const t = setup({ palmRejection: false });
    t.pointer('pointerdown', 'touch', 1, 500, 500);
    t.pointer('pointermove', 'touch', 1, 540, 520);
    t.pointer('pointerdown', 'pen', 2, 100, 100);
    t.pointer('pointermove', 'pen', 2, 160, 100);
    t.pointer('pointerup', 'pen', 2, 160, 100);
    t.pointer('pointerup', 'touch', 1, 540, 520);
    expect(t.store.board.strokes).toHaveLength(1);
    expect(t.store.board.strokes[0].bounds!.x).toBeLessThan(200);
  });

  it('a pen never takes over from another pen or the mouse', () => {
    const t = setup();
    t.pointer('pointerdown', 'mouse', 1, 300, 300);
    t.pointer('pointerdown', 'pen', 2, 100, 100);
    expect(t.interaction.gesture).toMatchObject({ kind: 'draw', pointerId: 1 });
  });
});

describe('letter shortcuts follow the keyboard layout', () => {
  it('uses the typed character, and the key position only without a Latin letter', () => {
    expect(shortcutLetter({ key: 'z', code: 'KeyW' })).toBe('z'); // AZERTY
    expect(shortcutLetter({ key: 'Z', code: 'KeyZ' })).toBe('z');
    expect(shortcutLetter({ key: 'я', code: 'KeyZ' })).toBe('z'); // Russian
    expect(shortcutLetter({ key: 'Process', code: 'KeyS' })).toBe('s'); // input method
    expect(shortcutLetter({ key: ';', code: 'Semicolon' })).toBeNull();
    expect(shortcutLetter({ key: 'Enter', code: 'Enter' })).toBeNull();
  });

  it('AZERTY: ⌘Z undoes and ⌘W, on the QWERTY position of Z, does not', () => {
    const t = setup();
    t.store.addStroke(row(100), 2.6, BLACK);
    expect(t.key('keydown', 'w', 'KeyZ', { metaKey: true }).defaultPrevented).toBe(false);
    expect(t.store.board.strokes).toHaveLength(1);
    t.key('keydown', 'z', 'KeyW', { metaKey: true });
    expect(t.store.board.strokes).toHaveLength(0);
  });

  it('Dvorak: ⌘O opens and ⌘R, on the QWERTY position of O, stays with the browser', () => {
    const t = setup();
    t.key('keydown', 'r', 'KeyO', { ctrlKey: true });
    expect(t.log).toEqual([]);
    t.key('keydown', 'o', 'KeyS', { ctrlKey: true });
    expect(t.log).toEqual(['open']);
  });

  it('Cyrillic: shortcuts work by position', () => {
    const t = setup();
    t.key('keydown', 'ы', 'KeyS', { metaKey: true });
    t.key('keydown', 'Ы', 'KeyS', { metaKey: true, shiftKey: true });
    t.key('keydown', 'й', 'KeyQ');
    expect(t.log).toEqual(['save', 'saveAs', 'ask']);
  });

  it('comma: Dvorak’s W does not open 设置, a Cyrillic or full-width comma key does', () => {
    expect(isCommaShortcut({ key: 'w', code: 'Comma' })).toBe(false);
    expect(isCommaShortcut({ key: ',', code: 'KeyW' })).toBe(true);
    const t = setup();
    t.key('keydown', 'w', 'Comma', { metaKey: true });
    expect(t.log).toEqual([]);
    t.key('keydown', 'б', 'Comma', { metaKey: true });
    t.key('keydown', '，', 'Comma', { metaKey: true });
    expect(t.log).toEqual(['settings', 'settings']);
  });
});

describe('Space', () => {
  const button = () => new FakeElement('BUTTON');

  it('pans over the canvas until it is released', () => {
    const t = setup();
    expect(t.key('keydown', ' ', 'Space').defaultPrevented).toBe(true);
    expect(t.interaction.spaceDown).toBe(true);
    expect(t.key('keyup', ' ', 'Space').defaultPrevented).toBe(true);
    expect(t.interaction.spaceDown).toBe(false);
  });

  it('activates a control focused with the keyboard: neither key event is swallowed', () => {
    const t = setup();
    t.interaction.hover = { x: 10, y: 10 }; // even with the mouse resting over the canvas
    for (const target of [button(), new FakeElement('DIV', 'menuitem'), new FakeElement('SPAN', null, button())]) {
      expect(isInteractiveTarget(target as unknown as EventTarget)).toBe(true);
      expect(t.key('keydown', ' ', 'Space', { target }).defaultPrevented).toBe(false);
      expect(t.key('keyup', ' ', 'Space', { target }).defaultPrevented).toBe(false);
      expect(t.interaction.spaceDown).toBe(false);
    }
  });

  it('pans again after a toolbar button was clicked and the pointer is back over the canvas', () => {
    const t = setup();
    const target = button();
    target.focusVisible = false;
    expect(t.key('keydown', ' ', 'Space', { target }).defaultPrevented).toBe(false);
    t.pointer('pointermove', 'mouse', 1, 300, 300);
    expect(t.key('keydown', ' ', 'Space', { target }).defaultPrevented).toBe(true);
    expect(t.interaction.spaceDown).toBe(true);
    expect(t.key('keyup', ' ', 'Space', { target }).defaultPrevented).toBe(true);
  });

  it('is typed in text fields', () => {
    const t = setup();
    const target = new FakeElement('TEXTAREA');
    expect(t.key('keydown', ' ', 'Space', { target }).defaultPrevented).toBe(false);
    expect(t.key('keyup', ' ', 'Space', { target }).defaultPrevented).toBe(false);
  });

  it('a press released over a control that got the focus meanwhile still ends panning', () => {
    const t = setup();
    t.key('keydown', ' ', 'Space');
    t.key('keyup', ' ', 'Space', { target: button() });
    expect(t.interaction.spaceDown).toBe(false);
  });
});

describe('erasing while AI results arrive or the document changes', () => {
  function erasing() {
    const t = setup();
    const a = t.store.addStroke(row(100), 2.6, BLACK)!;
    const b = t.store.addStroke(row(400), 2.6, BLACK)!;
    t.store.setTool('eraser');
    t.pointer('pointerdown', 'pen', 1, 90, 100);
    t.pointer('pointermove', 'pen', 1, 260, 100);
    expect(t.store.board.strokes.map((s) => s.id)).toEqual([b.id]);
    return { ...t, a, b };
  }

  it('groups wait for the eraser, and undo restores the ink in one step', () => {
    const t = erasing();
    t.store.setGroups([{ strokes: [t.b.id], kind: 'formula' }]);
    expect(t.store.board.groups).toEqual([]);
    t.pointer('pointerup', 'pen', 1, 260, 100);
    expect(t.store.board.groups).toHaveLength(1);
    t.store.undo();
    expect(t.store.board.strokes).toHaveLength(1);
    t.store.undo();
    expect(t.store.board.strokes.map((s) => s.id)).toEqual([t.a.id, t.b.id]);
  });

  it('a cancelled eraser gives the ink back and still applies the groups', () => {
    const t = erasing();
    t.store.setGroups([{ strokes: [t.a.id, t.b.id], kind: 'formula' }]);
    t.controller.cancelGesture();
    expect(t.store.board.strokes.map((s) => s.id)).toEqual([t.a.id, t.b.id]);
    expect(t.store.board.groups).toHaveLength(1);
  });

  it('never puts ink of a replaced document into the new one', () => {
    const t = erasing();
    t.store.newBoard();
    t.pointer('pointermove', 'pen', 1, 280, 120);
    t.pointer('pointerup', 'pen', 1, 280, 120);
    expect(t.store.board.strokes).toEqual([]);
    expect(t.store.undo()).toBe(false);

    const other = erasing();
    other.store.newBoard();
    other.controller.cancelGesture();
    expect(other.store.board.strokes).toEqual([]);
  });
});
