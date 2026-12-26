import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Preferences, PressureFeel } from '../model/preferences';
import { eraserCursor } from './cursors';
import { isCommaShortcut, isInteractiveTarget, isQuestionMark, isSlashShortcut, shortcutLetter } from './input';
import { penPart, supportsPenButtons } from './penButtons';
import { BLACK, FakeElement, canvasInput, inkRow, showDialog, stubCanvasDom, type CanvasInput } from './testHarness';

beforeEach(stubCanvasDom);

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('pen over a resting palm', () => {
  it('writes at once when the palm landed first and is panning', () => {
    const t = canvasInput({ prefs: { palmRejection: true } });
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
    const t = canvasInput({ prefs: { palmRejection: true } });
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
    const t = canvasInput();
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
    const t = canvasInput({ prefs: { palmRejection: true } });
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
    const t = canvasInput();
    t.store.addStroke(inkRow(100), 2.6, BLACK);
    expect(t.key('keydown', 'w', 'KeyZ', { metaKey: true }).defaultPrevented).toBe(false);
    expect(t.store.board.strokes).toHaveLength(1);
    t.key('keydown', 'z', 'KeyW', { metaKey: true });
    expect(t.store.board.strokes).toHaveLength(0);
  });

  it('Dvorak: ⌘O opens and ⌘R, on the QWERTY position of O, stays with the browser', () => {
    const t = canvasInput();
    t.key('keydown', 'r', 'KeyO', { ctrlKey: true });
    expect(t.log).toEqual([]);
    t.key('keydown', 'o', 'KeyS', { ctrlKey: true });
    expect(t.log).toEqual(['open']);
  });

  it('Cyrillic: shortcuts work by position', () => {
    const t = canvasInput();
    t.key('keydown', 'ы', 'KeyS', { metaKey: true });
    t.key('keydown', 'Ы', 'KeyS', { metaKey: true, shiftKey: true });
    t.key('keydown', 'й', 'KeyQ');
    expect(t.log).toEqual(['save', 'saveAs', 'ask']);
  });

  it('comma: Dvorak’s W does not open 设置, a Cyrillic or full-width comma key does', () => {
    expect(isCommaShortcut({ key: 'w', code: 'Comma' })).toBe(false);
    expect(isCommaShortcut({ key: ',', code: 'KeyW' })).toBe(true);
    const t = canvasInput();
    t.key('keydown', 'w', 'Comma', { metaKey: true });
    expect(t.log).toEqual([]);
    t.key('keydown', 'б', 'Comma', { metaKey: true });
    t.key('keydown', '，', 'Comma', { metaKey: true });
    expect(t.log).toEqual(['settings', 'settings']);
  });

  it('slash and question mark: wherever the layout types them, and by position in an input method', () => {
    expect(isSlashShortcut({ key: '/', code: 'Digit7', shiftKey: true })).toBe(true); // German
    expect(isSlashShortcut({ key: '-', code: 'Slash', shiftKey: false })).toBe(false); // the same key there
    expect(isSlashShortcut({ key: '、', code: 'Slash', shiftKey: false })).toBe(true); // Chinese punctuation
    expect(isSlashShortcut({ key: '?', code: 'Slash', shiftKey: true })).toBe(false); // ⌘? opens the macOS help menu
    expect(isSlashShortcut({ key: '？', code: 'Slash', shiftKey: true })).toBe(false);
    expect(isQuestionMark({ key: '?', code: 'Minus', shiftKey: true })).toBe(true); // German
    expect(isQuestionMark({ key: '？', code: 'Slash', shiftKey: true })).toBe(true);
    expect(isQuestionMark({ key: '、', code: 'Slash', shiftKey: false })).toBe(false);
    expect(isQuestionMark({ key: '_', code: 'Slash', shiftKey: true })).toBe(false);

    const t = canvasInput();
    expect(t.key('keydown', '/', 'Slash', { ctrlKey: true }).defaultPrevented).toBe(true); // Firefox would open its find bar
    expect(t.key('keydown', '？', 'Slash', { shiftKey: true }).defaultPrevented).toBe(true);
    expect(t.log).toEqual(['shortcuts', 'shortcuts']);
    expect(t.key('keydown', '?', 'Slash', { shiftKey: true, metaKey: true }).defaultPrevented).toBe(false);
    expect(t.key('keydown', '/', 'Slash').defaultPrevented).toBe(false);
    expect(t.log).toHaveLength(2);
  });
});

describe('压感响应 while writing', () => {
  type Sample = { pressure: number };
  /** Writes one stroke with a pen; `moves` lists the coalesced samples of each move event. */
  function write(feel: PressureFeel, down: number, moves: Sample[][] = [], pointerType: 'pen' | 'touch' | 'mouse' = 'pen') {
    const t = canvasInput({ prefs: { pressureFeel: feel } });
    const pressures: number[] = [];
    /** The (smoothed) ink pressure at the end of the stroke before each sample. */
    const inkBefore: (number | undefined)[] = [];
    const createSmoother = t.store.engine.createSmoother.bind(t.store.engine);
    const spy = vi.spyOn(t.store.engine, 'createSmoother').mockImplementation((...args) => {
      const session = createSmoother(...args);
      const add = session.add.bind(session);
      session.add = (point) => {
        const g = t.interaction.gesture;
        inkBefore.push(g?.kind === 'draw' ? g.lastCommitted?.pressure : undefined);
        pressures.push(point.pressure);
        return add(point);
      };
      return session;
    });
    t.pointer('pointerdown', pointerType, 1, 100, 100, { pressure: down });
    moves.forEach((samples, i) => {
      const at = (j: number) => 100 + (i + 1) * 40 + j * 10;
      t.pointer('pointermove', pointerType, 1, at(0), 100, {
        pressure: samples[samples.length - 1].pressure,
        getCoalescedEvents: () => samples.map((s, j) => ({ pointerType, clientX: at(j), clientY: 100, pressure: s.pressure })),
      });
    });
    t.pointer('pointerup', pointerType, 1, 100 + (moves.length + 1) * 40, 100);
    spy.mockRestore();
    return { ...t, pressures, inkBefore };
  }

  it('标准 writes the sampled pressure, 柔和 and 偏硬 bend it', () => {
    const moves = [[{ pressure: 0.3 }, { pressure: 0.5 }]];
    expect(write('standard', 0.2, moves).pressures).toEqual([0.2, 0.3, 0.5]);
    expect(write('soft', 0.2, moves).pressures).toEqual([0.2 ** 0.7, 0.3 ** 0.7, 0.5 ** 0.7]);
    expect(write('firm', 0.2, moves).pressures).toEqual([0.2 ** 1.4, 0.3 ** 1.4, 0.5 ** 1.4]);
  });

  it('关闭 writes everything at the medium pressure of a mouse, which no setting changes', () => {
    expect(write('off', 0.2, [[{ pressure: 0.9 }]]).pressures).toEqual([0.6, 0.6]);
    for (const feel of ['off', 'soft', 'standard', 'firm'] as const) {
      expect(write(feel, 0.5, [[{ pressure: 0.5 }]], 'mouse').pressures).toEqual([0.6, 0.6]);
    }
  });

  it('a sample that lost its pressure repeats the last one: the curve is applied once', () => {
    for (const [feel, exponent] of [['soft', 0.7], ['firm', 1.4]] as const) {
      const bent = 0.4 ** exponent;
      expect(write(feel, 0.4, [[{ pressure: 0 }, { pressure: 0 }], [{ pressure: 0 }]]).pressures).toEqual([bent, bent, bent, bent]);
    }
  });

  it('标准 fills such a gap with the ink pressure of the stroke, as it did before there was a setting', () => {
    const { pressures, inkBefore } = write('standard', 0.2, [[{ pressure: 0.8 }, { pressure: 0.6 }], [{ pressure: 0 }]]);
    expect(pressures.slice(0, 3)).toEqual([0.2, 0.8, 0.6]);
    expect(pressures[3]).toBe(inkBefore[3]);
    expect(pressures[3]).not.toBe(0.6);
  });

  it('a pen without any pressure keeps its constant, whatever the setting', () => {
    for (const feel of ['soft', 'firm'] as const) expect(write(feel, 0, [[{ pressure: 0 }]]).pressures).toEqual([0.5, 0.5]);
  });

  it('a finger on a screen without pressure is not made thinner or thicker', () => {
    const moves = [[{ pressure: 0.5 }, { pressure: 0.5 }], [{ pressure: 0 }, { pressure: 0.5 }]];
    for (const feel of ['soft', 'standard', 'firm'] as const) {
      const t = write(feel, 0.5, moves, 'touch');
      expect(t.pressures).toEqual([0.5, 0.5, 0.5, 0.5, 0.5]);
      expect(t.store.lastPressureSource).toBe('fallback');
    }
    expect(write('off', 0.5, moves, 'touch').pressures).toEqual([0.6, 0.6, 0.6, 0.6, 0.6]);
  });

  it('a finger whose force is measured is bent throughout, without a notch where it passes 0.5', () => {
    const { pressures, store } = write('firm', 0.4, [[{ pressure: 0.45 }, { pressure: 0.5 }], [{ pressure: 0.55 }]], 'touch');
    expect(pressures).toEqual([0.4 ** 1.4, 0.45 ** 1.4, 0.5 ** 1.4, 0.55 ** 1.4]);
    expect(store.lastPressureSource).toBe('pointer');
  });

  it('is read when the pen touches down: a change meanwhile waits for the next stroke', () => {
    const t = canvasInput({ prefs: { pressureFeel: 'firm' } });
    t.pointer('pointerdown', 'pen', 1, 100, 100, { pressure: 0.4 });
    t.store.updatePrefs({ pressureFeel: 'off' });
    expect(t.interaction.gesture).toMatchObject({ kind: 'draw', feel: 'firm', sampled: { pressure: 0.4, source: 'pointer' } });
    t.pointer('pointermove', 'pen', 1, 160, 100, { pressure: 0.4 });
    t.pointer('pointerup', 'pen', 1, 160, 100, { pressure: 0 });
    expect(t.store.board.strokes[0].points[0].pressure).toBeCloseTo(0.4 ** 1.4, 1);
    t.pointer('pointerdown', 'pen', 1, 100, 200, { pressure: 0.4 });
    expect(t.interaction.gesture).toMatchObject({ feel: 'off' });
  });

  it('remembers where the pressure of the last stroke came from', () => {
    expect(write('standard', 0.4).store.lastPressureSource).toBe('pointer');
    expect(write('standard', 0.5, [], 'mouse').store.lastPressureSource).toBe('fallback');
    const t = canvasInput();
    window.__SUMINK_NATIVE_PRESSURE__ = { pressure: 0.3, source: 'tablet', down: true, seq: 1, updatedAt: performance.now() };
    t.pointer('pointerdown', 'mouse', 1, 100, 100);
    t.pointer('pointerup', 'mouse', 1, 100, 100);
    expect(t.store.lastPressureSource).toBe('tablet');
  });
});

describe('Space', () => {
  const button = () => new FakeElement('BUTTON');

  it('pans over the canvas until it is released', () => {
    const t = canvasInput();
    expect(t.key('keydown', ' ', 'Space').defaultPrevented).toBe(true);
    expect(t.interaction.spaceDown).toBe(true);
    expect(t.key('keyup', ' ', 'Space').defaultPrevented).toBe(true);
    expect(t.interaction.spaceDown).toBe(false);
  });

  it('activates a control focused with the keyboard: neither key event is swallowed', () => {
    const t = canvasInput();
    t.interaction.hover = { x: 10, y: 10 }; // even with the mouse resting over the canvas
    for (const target of [button(), new FakeElement('DIV', 'menuitem'), new FakeElement('SPAN', null, button())]) {
      expect(isInteractiveTarget(target as unknown as EventTarget)).toBe(true);
      expect(t.key('keydown', ' ', 'Space', { target }).defaultPrevented).toBe(false);
      expect(t.key('keyup', ' ', 'Space', { target }).defaultPrevented).toBe(false);
      expect(t.interaction.spaceDown).toBe(false);
    }
  });

  it('pans again after a toolbar button was clicked and the pointer is back over the canvas', () => {
    const t = canvasInput();
    const target = button();
    target.focusVisible = false;
    expect(t.key('keydown', ' ', 'Space', { target }).defaultPrevented).toBe(false);
    t.pointer('pointermove', 'mouse', 1, 300, 300);
    expect(t.key('keydown', ' ', 'Space', { target }).defaultPrevented).toBe(true);
    expect(t.interaction.spaceDown).toBe(true);
    expect(t.key('keyup', ' ', 'Space', { target }).defaultPrevented).toBe(true);
  });

  it('is typed in text fields', () => {
    const t = canvasInput();
    const target = new FakeElement('TEXTAREA');
    expect(t.key('keydown', ' ', 'Space', { target }).defaultPrevented).toBe(false);
    expect(t.key('keyup', ' ', 'Space', { target }).defaultPrevented).toBe(false);
  });

  it('a press released over a control that got the focus meanwhile still ends panning', () => {
    const t = canvasInput();
    t.key('keydown', ' ', 'Space');
    t.key('keyup', ' ', 'Space', { target: button() });
    expect(t.interaction.spaceDown).toBe(false);
  });
});

describe('a modal dialog over the canvas', () => {
  it('a pasted picture does not land on the canvas underneath; once it is closed it does', () => {
    const t = canvasInput();
    showDialog(true);
    expect(t.paste(1).defaultPrevented).toBe(false);
    expect(t.log).toEqual([]);
    showDialog(false);
    expect(t.paste(2).defaultPrevented).toBe(true);
    expect(t.log).toEqual(['images:2']);
  });

  it('keeps the keyboard to itself', () => {
    const t = canvasInput();
    t.store.addStroke(inkRow(100), 2.6, BLACK);
    showDialog(true);
    for (const [key, code, extra] of [['z', 'KeyZ', { metaKey: true }], ['a', 'KeyA', { metaKey: true }], ['e', 'KeyE', {}], [' ', 'Space', {}]] as const) {
      expect(t.key('keydown', key, code, extra).defaultPrevented).toBe(false);
    }
    expect(t.store.board.strokes).toHaveLength(1);
    expect(t.store.selection.size).toBe(0);
    expect(t.store.tool).toBe('pen');
    expect(t.interaction.spaceDown).toBe(false);
  });
});

describe('erasing while AI results arrive or the document changes', () => {
  function erasing() {
    const t = canvasInput();
    const a = t.store.addStroke(inkRow(100), 2.6, BLACK)!;
    const b = t.store.addStroke(inkRow(400), 2.6, BLACK)!;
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

describe('the eraser end and side button of a pen', () => {
  const ERASER = { button: 5, buttons: 32 };
  const BARREL = { button: 2, buttons: 2 };
  /** One pen gesture over the ink at y = 100; `held` is the part of the pen in use. */
  function gesture(t: CanvasInput, held: object, to = { x: 260, y: 100 }) {
    t.pointer('pointerdown', 'pen', 1, 90, 100, held);
    const during = { kind: t.interaction.gesture?.kind, penTool: t.interaction.penTool, cursor: t.stage.style.cursor };
    t.pointer('pointermove', 'pen', 1, to.x, to.y, { ...held, button: -1 });
    t.pointer('pointerup', 'pen', 1, to.x, to.y, { ...held, buttons: 0 });
    return during;
  }
  const withInk = (prefs: Partial<Preferences> = {}) => {
    const t = canvasInput({ prefs });
    t.store.addStroke(inkRow(100), 2.6, BLACK);
    return t;
  };

  it('the eraser end erases for one gesture, as one undo step; the picked tool stays', () => {
    const t = withInk();
    const during = gesture(t, ERASER);
    // Ring and cursor follow the tool in effect.
    expect(during).toMatchObject({ kind: 'erase', penTool: 'eraser' });
    expect(during.cursor).toBe(eraserCursor(t.store.prefs.eraserRadius));
    expect(t.store.board.strokes).toEqual([]);
    expect(t.store.tool).toBe('pen');
    expect(t.interaction.penTool).toBeNull();
    t.store.undo();
    expect(t.store.board.strokes).toHaveLength(1);
    // Turned around again, the pen writes.
    expect(gesture(t, { button: 0, buttons: 1 }).kind).toBe('draw');
    expect(t.store.board.strokes).toHaveLength(2);
  });

  it('works whatever tool is picked, and writes like the tip when switched off', () => {
    const lasso = withInk();
    lasso.store.setTool('lasso');
    expect(gesture(lasso, ERASER).kind).toBe('erase');
    const off = withInk({ penEraserTip: false });
    expect(gesture(off, ERASER)).toMatchObject({ kind: 'draw', penTool: null });
    expect(off.store.board.strokes).toHaveLength(2);
  });

  it.each([
    ['tip', 'draw'],
    ['eraser', 'erase'],
    ['lasso', 'lasso'],
    ['pan', 'pan'],
  ] as const)('the side button set to %s starts a %s gesture', (penBarrel, kind) => {
    const t = withInk({ penBarrel });
    expect(gesture(t, BARREL).kind).toBe(kind);
    expect(t.store.tool).toBe('pen');
    // Some systems report the tip and the held button together.
    expect(gesture(withInk({ penBarrel }), { button: 0, buttons: 3 }).kind).toBe(kind);
  });

  it('a selection made with the side button can be moved with it, and the tip writes on', () => {
    const t = withInk({ penBarrel: 'lasso', selectionMode: 'rectangle' });
    t.pointer('pointerdown', 'pen', 1, 80, 60, BARREL);
    t.pointer('pointermove', 'pen', 1, 300, 140, BARREL);
    t.pointer('pointerup', 'pen', 1, 300, 140, BARREL);
    expect(t.store.selection.size).toBe(1);
    t.pointer('pointerdown', 'pen', 1, 150, 100, BARREL);
    expect(t.interaction.gesture?.kind).toBe('move');
    t.pointer('pointermove', 'pen', 1, 150, 150, BARREL);
    t.pointer('pointerup', 'pen', 1, 150, 150, BARREL);
    expect(t.store.board.strokes[0].bounds!.y).toBeGreaterThan(140);
    t.pointer('pointerdown', 'pen', 1, 150, 300);
    expect(t.interaction.gesture?.kind).toBe('draw');
    expect(t.store.selection.size).toBe(0);
  });

  it('is decided when the pen touches down: a button pressed or a setting changed later waits', () => {
    const t = withInk({ penBarrel: 'eraser' });
    t.pointer('pointerdown', 'pen', 1, 90, 300);
    t.pointer('pointermove', 'pen', 1, 120, 300, { button: 2, buttons: 3 });
    expect(t.interaction.gesture?.kind).toBe('draw');
    t.pointer('pointerup', 'pen', 1, 150, 300);
    expect(t.store.board.strokes).toHaveLength(2);

    t.pointer('pointerdown', 'pen', 1, 90, 100, ERASER);
    t.store.updatePrefs({ penEraserTip: false });
    t.pointer('pointermove', 'pen', 1, 260, 100, ERASER);
    t.pointer('pointerup', 'pen', 1, 260, 100, ERASER);
    expect(t.store.board.strokes).toHaveLength(1);
  });

  it('a hovering pen shows what its held button will do; leaving or cancelling forgets it', () => {
    const t = withInk({ penBarrel: 'pan' });
    t.pointer('pointermove', 'pen', 1, 200, 200, { button: -1, buttons: 2 });
    expect(t.interaction.penTool).toBe('pan');
    expect(t.stage.style.cursor).toBe('grab');
    t.pointer('pointermove', 'pen', 1, 210, 200, { button: -1, buttons: 0 });
    expect(t.interaction.penTool).toBeNull();
    t.pointer('pointermove', 'pen', 1, 200, 200, { button: -1, buttons: 2 });
    t.pointer('pointerleave', 'pen', 1, 200, 0, { button: -1, buttons: 2 });
    expect(t.interaction.penTool).toBeNull();

    t.pointer('pointerdown', 'pen', 1, 90, 100, ERASER);
    // The mouse moving meanwhile doesn't take the ring away.
    t.pointer('pointermove', 'mouse', 9, 500, 500, { buttons: 0 });
    expect(t.interaction.penTool).toBe('eraser');
    t.controller.cancelGesture();
    expect(t.interaction.penTool).toBeNull();
  });

  it('only concerns pens: a right click still does nothing', () => {
    const t = withInk({ penBarrel: 'eraser' });
    t.pointer('pointerdown', 'mouse', 1, 90, 100, BARREL);
    expect(t.interaction.gesture).toBeNull();
    expect(penPart({ pointerType: 'mouse', button: 2, buttons: 2 })).toBe('tip');
    expect(penPart({ pointerType: 'touch', button: 0, buttons: 1 })).toBe('tip');
  });

  it('is offered where the parts can be told apart', () => {
    const mac = { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', maxTouchPoints: 0 };
    const ipad = { ...mac, maxTouchPoints: 5 };
    const windows = { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', maxTouchPoints: 10 };
    const android = { userAgent: 'Mozilla/5.0 (Linux; Android 15; Tablet)', maxTouchPoints: 10 };
    expect(supportsPenButtons({ runtime: 'tauri', os: 'macos' }, mac)).toBe(false);
    expect(supportsPenButtons({ runtime: 'tauri', os: 'ios' }, ipad)).toBe(false);
    expect(supportsPenButtons({ runtime: 'web', os: 'web' }, ipad)).toBe(false);
    expect(supportsPenButtons({ runtime: 'web', os: 'web' }, mac)).toBe(true);
    expect(supportsPenButtons({ runtime: 'web', os: 'web' }, windows)).toBe(true);
    expect(supportsPenButtons({ runtime: 'tauri', os: 'windows' }, windows)).toBe(true);
    expect(supportsPenButtons({ runtime: 'tauri', os: 'linux' }, null)).toBe(true);
    expect(supportsPenButtons({ runtime: 'tauri', os: 'android' }, android)).toBe(true);
  });
});

describe('防误触 turning itself on for a pen', () => {
  const stroke = (t: CanvasInput, type: 'pen' | 'mouse' = 'pen', end: 'pointerup' | 'pointercancel' = 'pointerup') => {
    t.pointer('pointerdown', type, 1, 100, 100);
    expect(t.store.prefs.palmRejection).toBe(false); // never in the middle of a stroke
    t.pointer('pointermove', type, 1, 200, 100);
    t.pointer(end, type, 1, 200, 100);
  };
  const touchScreen = (maxTouchPoints: number) => vi.stubGlobal('navigator', { maxTouchPoints });

  it('after the first stroke of a pen on a touch screen, with 「撤销」', () => {
    touchScreen(10);
    const t = canvasInput();
    stroke(t);
    expect(t.store.board.strokes).toHaveLength(1);
    expect(t.store.prefs.palmRejection).toBe(true);
    expect(t.store.toasts).toHaveLength(1);
    t.store.toasts[0].action!.onClick();
    stroke(t);
    expect(t.store.prefs.palmRejection).toBe(false);
  });

  it('not without a touch screen, for a mouse, or for a stroke the system took away', () => {
    touchScreen(0);
    const tablet = canvasInput();
    stroke(tablet);
    expect(tablet.store.prefs.palmRejection).toBe(false);
    touchScreen(10);
    const mouse = canvasInput();
    stroke(mouse, 'mouse');
    stroke(mouse, 'pen', 'pointercancel');
    expect(mouse.store.prefs.palmRejection).toBe(false);
    expect(mouse.store.toasts).toEqual([]);
  });

  it('not against a decision stored earlier', () => {
    touchScreen(10);
    const stored = new Map([['sumink.input.palmRejection', 'false']]);
    const t = canvasInput({ prefsStorage: { getItem: (k) => stored.get(k) ?? null, setItem: (k, v) => void stored.set(k, v) } });
    stroke(t);
    expect(t.store.prefs.palmRejection).toBe(false);
    expect(t.store.toasts).toEqual([]);
  });
});
