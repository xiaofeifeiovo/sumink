import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pngExportOptions } from '../model/exportOptions';
import { defaultPreferences, type Preferences } from '../model/preferences';
import { AppStore } from '../model/store';
import { createFallbackEngine } from '../wasm/fallbackEngine';
import { StrokePathCache } from '../wasm/path2d';
import { renderBoardPng } from './exportPng';
import { ImageCache } from './imageCache';
import { BLACK, fakeContext, inkRow, stubCanvasDom } from './testHarness';

const engine = createFallbackEngine();

beforeEach(stubCanvasDom);

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Exports one stroke with these preferences; returns the picture's size and what was drawn on it. */
async function exported(patch: Partial<Preferences>) {
  const store = new AppStore({ engine, initialPreferences: { ...defaultPreferences(false), ...patch } });
  store.addStroke(inkRow(100), 2.6, BLACK);
  const context = fakeContext();
  const canvas = { width: 0, height: 0, getContext: () => context.ctx, toBlob: (done: (blob: Blob) => void) => done(new Blob(['png'])) };
  vi.stubGlobal('document', { createElement: () => canvas });
  const blob = await renderBoardPng(store.board, new StrokePathCache(engine), new ImageCache(), pngExportOptions(store.prefs));
  expect(blob).not.toBeNull();
  return { width: canvas.width, height: canvas.height, calls: context.calls };
}

describe('renderBoardPng', () => {
  it('is null when there is nothing to draw, and an error when the browser can’t make the picture', async () => {
    const store = new AppStore({ engine, initialPreferences: defaultPreferences(false) });
    const render = () => renderBoardPng(store.board, new StrokePathCache(engine), new ImageCache());
    const refusing = (patch: object) =>
      vi.stubGlobal('document', { createElement: () => ({ width: 0, height: 0, getContext: () => fakeContext().ctx, toBlob: (done: (blob: null) => void) => done(null), ...patch }) });
    refusing({});
    expect(await render()).toBeNull();
    store.addStroke(inkRow(100), 2.6, BLACK);
    await expect(render()).rejects.toThrow(/could not encode \d+ × \d+ px/);
    refusing({ getContext: () => null });
    await expect(render()).rejects.toThrow(/no 2D context/);
  });

  it('draws the ink on white paper, at 2 px per unit with 24 units around it', async () => {
    const picture = await exported({});
    const bounds = engine.strokeBounds(inkRow(100), 2.6)!;
    expect(Math.abs(picture.width - (bounds.width + 48) * 2)).toBeLessThanOrEqual(4);
    expect(Math.abs(picture.height - (bounds.height + 48) * 2)).toBeLessThanOrEqual(4);
    expect(picture.calls[0]).toEqual({ name: 'fillRect', args: [0, 0, picture.width, picture.height], fillStyle: '#ffffff' });
    expect(picture.calls.filter((c) => c.name === 'fill')).toHaveLength(1);
  });

  it('leaves the background out when it is transparent', async () => {
    const picture = await exported({ pngBackground: 'transparent' });
    expect(picture.calls.some((c) => c.name === 'fillRect')).toBe(false);
    expect(picture.calls.filter((c) => c.name === 'fill')).toHaveLength(1);
  });

  it('takes the scale and the padding of the settings', async () => {
    const normal = await exported({});
    const large = await exported({ pngScale: 4 });
    expect([large.width, large.height]).toEqual([normal.width * 2, normal.height * 2]);
    const tight = await exported({ pngPadding: 0 });
    expect(normal.width - tight.width).toBe(2 * 24 * 2);
    const wide = await exported({ pngPadding: 48 });
    expect(wide.width - normal.width).toBe(2 * 24 * 2);
  });

  it('never draws the grid, whatever the board shows', async () => {
    const plain = await exported({ showDotGrid: false });
    for (const patch of [{ gridStyle: 'dots' }, { gridStyle: 'squares', gridSpacing: 16 }, { gridStyle: 'lines' }] as const) {
      expect((await exported({ showDotGrid: true, ...patch })).calls).toEqual(plain.calls);
    }
  });
});
