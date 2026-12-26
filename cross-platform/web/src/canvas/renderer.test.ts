import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GRID_SPACINGS, GRID_STYLES, defaultPreferences } from '../model/preferences';
import { AppStore } from '../model/store';
import { createFallbackEngine } from '../wasm/fallbackEngine';
import { StrokePathCache } from '../wasm/path2d';
import { drawGrid } from './draw';
import { ImageCache } from './imageCache';
import { createInteractionState } from './interaction';
import { CanvasRenderer, Layer } from './renderer';
import { BLACK, fakeContext, inkRow, stubCanvasDom } from './testHarness';

beforeEach(stubCanvasDom);

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('drawGrid', () => {
  const page = { x: 0, y: 0, width: 240, height: 120 };
  const marks = (style: (typeof GRID_STYLES)[number], spacing: number, scale = 1, dpr = 1, offset = 0) => {
    const { ctx, calls } = fakeContext();
    ctx.setTransform(dpr * scale, 0, 0, dpr * scale, offset, offset);
    drawGrid(ctx, page, scale, style, spacing);
    return calls.filter((c) => c.name === 'rect').map((c) => c.args);
  };

  it('dots every 24 units are what the board always showed', () => {
    const dots = marks('dots', 24);
    expect(dots[0]).toEqual([-0.8, -0.8, 1.6, 1.6]);
    expect(dots[1]).toEqual([-0.8, 24 - 0.8, 1.6, 1.6]);
    expect(dots).toHaveLength(12 * 7);
  });

  it('横线 are horizontal only, 方格 both ways, at the chosen distance', () => {
    for (const spacing of GRID_SPACINGS) {
      const lines = marks('lines', spacing);
      expect(lines.every(([x, , width, height]) => x === 0 && width === 240 && height === 1)).toBe(true);
      expect(lines[1][1] - lines[0][1]).toBe(spacing);
      const squares = marks('squares', spacing);
      const vertical = squares.filter(([, , , height]) => height === 120);
      expect(squares.length - vertical.length).toBe(lines.length);
      expect(vertical[1][0] - vertical[0][0]).toBe(spacing);
    }
  });

  it('thins out before the marks get too close on screen', () => {
    for (const style of GRID_STYLES) {
      for (const [scale, step] of [[1, 16], [0.8, 32], [0.25, 64]]) {
        const rects = marks(style, 16, scale);
        // Lines sit on whole pixels, so the distance may be off by less than one.
        expect(Math.abs(rects[1][1] - rects[0][1] - step) * scale, `${style} at ${scale}`).toBeLessThan(1);
      }
    }
  });

  it('puts lines on whole device pixels wherever the view is', () => {
    for (const [scale, dpr, offset] of [[1, 2, -0.37], [1.3, 2, -101.6], [0.9, 1.5, 3.21]]) {
      const k = scale * dpr;
      for (const [, y, , height] of marks('lines', 24, scale, dpr, offset)) {
        expect(Math.abs(y * k + offset - Math.round(y * k + offset))).toBeLessThan(1e-6);
        expect(Math.abs(height * k - Math.max(1, Math.round(dpr)))).toBeLessThan(1e-6);
      }
    }
  });
});

describe('the static layer', () => {
  function setup() {
    const engine = createFallbackEngine();
    const store = new AppStore({ engine, initialPreferences: defaultPreferences(false) });
    store.setViewportSize(1000, 800);
    const layers = { static: fakeContext(), live: fakeContext(), overlay: fakeContext() };
    const canvas = (layer: { ctx: CanvasRenderingContext2D }) => ({ getContext: () => layer.ctx, style: {}, width: 1000, height: 800 }) as unknown as HTMLCanvasElement;
    let frame: (() => void) | null = null;
    vi.stubGlobal('requestAnimationFrame', (fn: () => void) => ((frame = fn), 1));
    vi.stubGlobal('cancelAnimationFrame', () => undefined);
    const renderer = new CanvasRenderer(
      { static: canvas(layers.static), live: canvas(layers.live), overlay: canvas(layers.overlay) },
      store,
      createInteractionState(),
      engine,
      new ImageCache(),
      new StrokePathCache(engine),
    );
    /** Paints the static layer once and returns what it did. */
    const paint = () => {
      layers.static.calls.length = 0;
      renderer.invalidate(Layer.static);
      frame?.();
      return { full: layers.static.count('clearRect') > 0, marks: layers.static.count('rect') - 1 /* the clip */ };
    };
    return { store, paint };
  }

  it('adds a new stroke on top without repainting', () => {
    const t = setup();
    expect(t.paint().full).toBe(true);
    t.store.addStroke(inkRow(100), 2.6, BLACK);
    expect(t.paint().full).toBe(false);
  });

  it('repaints when the grid changed, also together with a new stroke', () => {
    const t = setup();
    const before = t.paint().marks;
    for (const patch of [{ gridSpacing: 32 }, { gridStyle: 'squares' }, { gridStyle: 'lines' }, { showDotGrid: false }] as const) {
      t.store.addStroke(inkRow(100), 2.6, BLACK);
      t.store.updatePrefs(patch);
      const after = t.paint();
      expect(after.full, JSON.stringify(patch)).toBe(true);
      expect(after.marks).toBeLessThan(before);
    }
  });
});
