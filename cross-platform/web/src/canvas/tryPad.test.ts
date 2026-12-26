import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultPreferences, type Preferences } from '../model/preferences';
import { createFallbackEngine } from '../wasm/fallbackEngine';
import { FakeElement, canvasInput, stubCanvasDom } from './testHarness';
import { TryPad, type TryPadReading } from './tryPad';

beforeEach(() => {
  stubCanvasDom();
  vi.stubGlobal('window', new FakeElement('WINDOW'));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Counts the strokes painted by the last repaint. */
class FakeCanvas extends FakeElement {
  width = 0;
  height = 0;
  fills: string[] = [];
  private readonly ctx = {
    fillStyle: '',
    setTransform: () => undefined,
    clearRect: () => void (this.fills = []),
    fill: () => void this.fills.push(this.ctx.fillStyle),
  };
  getContext() {
    return this.ctx;
  }
}

function setup(patch: Partial<Preferences> = {}) {
  const prefs = { ...defaultPreferences(false), ...patch };
  const canvas = new FakeCanvas('CANVAS');
  const readings: TryPadReading[] = [];
  const ink: boolean[] = [];
  const pad = new TryPad(canvas as unknown as HTMLCanvasElement, {
    engine: createFallbackEngine(),
    pen: () => prefs,
    onReading: (r) => readings.push(r),
    onInkChange: (hasInk) => ink.push(hasInk),
  });
  const detach = pad.attach();
  const send = (type: string, pointerType: string, pointerId: number, x: number, pressure: number, extra: object = {}) =>
    canvas.fire(type, { pointerType, pointerId, clientX: x, clientY: 50, button: 0, buttons: 1, pressure, target: canvas, preventDefault: () => undefined, ...extra });
  const write = (pointerType: string, pressure: number, extra: object = {}) => {
    send('pointerdown', pointerType, 1, 20, pressure, extra);
    for (let x = 30; x <= 120; x += 10) send('pointermove', pointerType, 1, x, pressure, extra);
    send('pointerup', pointerType, 1, 120, 0, { ...extra, buttons: 0 });
  };
  return { prefs, canvas, pad, detach, readings, ink, send, write };
}

describe('试写区', () => {
  it('shows pointer, source, sampled pressure and what 压感响应 makes of it', () => {
    const t = setup({ pressureFeel: 'soft' });
    t.write('pen', 0.4);
    expect(t.readings[0]).toEqual({ pointerType: 'pen', part: 'tip', source: 'pointer', pressure: 0.4, ink: 0.4 ** 0.7 });
    t.prefs.pressureFeel = 'off';
    t.write('pen', 0.4);
    expect(t.readings.at(-1)).toMatchObject({ pressure: 0.4, ink: 0.6 });
    t.write('mouse', 0.5);
    expect(t.readings.at(-1)).toMatchObject({ pointerType: 'mouse', source: 'fallback', pressure: 0.6, ink: 0.6 });
  });

  it('says that a touchscreen without pressure gives a constant, which 压感响应 leaves alone', () => {
    const t = setup({ pressureFeel: 'firm' });
    t.write('touch', 0.5);
    expect(t.readings.at(-1)).toMatchObject({ pointerType: 'touch', source: 'fallback', pressure: 0.5, ink: 0.5 });
    t.write('touch', 0.7);
    expect(t.readings.at(-1)).toMatchObject({ pointerType: 'touch', source: 'pointer', pressure: 0.7, ink: 0.7 ** 1.4 });
  });

  it('bends the pressure exactly as the board does', () => {
    const pad = setup({ pressureFeel: 'firm' });
    pad.write('pen', 0.5);
    const board = canvasInput({ prefs: { pressureFeel: 'firm' } });
    board.pointer('pointerdown', 'pen', 1, 20, 50, { pressure: 0.5 });
    for (let x = 30; x <= 120; x += 10) board.pointer('pointermove', 'pen', 1, x, 50, { pressure: 0.5 });
    board.pointer('pointerup', 'pen', 1, 120, 50, { pressure: 0 });
    const stored = board.store.board.strokes[0].points.map((p) => p.pressure);
    expect(Math.max(...stored) - pad.readings.at(-1)!.ink).toBeCloseTo(0, 2);
  });

  it('keeps finished strokes until they are cleared', () => {
    const t = setup();
    t.write('pen', 0.4);
    t.write('pen', 0.4);
    expect(t.canvas.fills).toHaveLength(2);
    t.pad.resize(300, 100, 2);
    expect(t.canvas).toMatchObject({ width: 600, height: 200 });
    expect(t.canvas.fills).toHaveLength(2);
    t.pad.clear();
    expect(t.canvas.fills).toEqual([]);
    expect(t.ink).toEqual([true, false]);
    t.pad.clear();
    expect(t.ink).toEqual([true, false]);
  });

  it('reports ink from the first touch of the pen, once', () => {
    const t = setup();
    t.send('pointerdown', 'pen', 1, 20, 0.4);
    expect(t.ink).toEqual([true]);
    t.send('pointermove', 'pen', 1, 60, 0.4);
    t.send('pointerup', 'pen', 1, 60, 0);
    t.write('pen', 0.4);
    expect(t.ink).toEqual([true]);
  });

  it('names the eraser end and side button; with a job of their own they leave no ink', () => {
    const t = setup({ penBarrel: 'pan' });
    t.write('pen', 0.4, { button: 5, buttons: 32 });
    expect(t.readings.at(-1)?.part).toBe('eraser');
    t.write('pen', 0.4, { button: 2, buttons: 2 });
    expect(t.readings.at(-1)?.part).toBe('barrel');
    expect(t.canvas.fills).toEqual([]);
    expect(t.ink).toEqual([]);
    t.prefs.penBarrel = 'tip';
    t.write('pen', 0.4, { button: 2, buttons: 2 });
    expect(t.readings.at(-1)?.part).toBe('barrel');
    expect(t.canvas.fills).toHaveLength(1);
  });

  it('follows one pointer; a pen takes over from the palm, which leaves nothing', () => {
    const t = setup();
    t.send('pointerdown', 'touch', 1, 20, 0.5);
    t.send('pointermove', 'touch', 1, 60, 0.5);
    t.send('pointerdown', 'touch', 2, 200, 0.5);
    t.send('pointerdown', 'pen', 3, 20, 0.3);
    t.send('pointermove', 'pen', 3, 90, 0.3);
    t.send('pointermove', 'touch', 1, 80, 0.5);
    t.send('pointerup', 'touch', 1, 80, 0);
    t.send('pointerup', 'pen', 3, 90, 0);
    expect(t.readings.at(-1)).toMatchObject({ pointerType: 'pen', pressure: 0.3 });
    expect(t.canvas.fills).toHaveLength(1);
    t.send('pointerdown', 'mouse', 4, 20, 0.5, { button: 2, buttons: 2 }); // a right click writes nothing
    t.send('pointerup', 'mouse', 4, 20, 0, { button: 2, buttons: 0 });
    expect(t.canvas.fills).toHaveLength(1);
  });

  it('stops listening when the page closes', () => {
    const t = setup();
    t.send('pointerdown', 'pen', 1, 20, 0.3);
    t.detach();
    t.send('pointermove', 'pen', 1, 90, 0.3);
    expect(t.readings).toHaveLength(1);
    expect(t.ink).toEqual([true]);
  });
});
