import { afterEach, describe, expect, it, vi } from 'vitest';
import { ImageCache } from '../canvas/imageCache';
import { emptyBoard } from '../model/board';
import { BLACK, colorToCss } from '../model/color';
import type { BoardState, InkBlock, Rect, StrokeRecord } from '../wasm/contract';
import { computeAskCropMetrics, createCanvasAiRenderer, roundedRectPerimeter } from './render';

const rect = (x: number, y: number, width: number, height: number): Rect => ({ x, y, width, height });
function stroke(id: string, bounds: Rect, width = 3): StrokeRecord {
  return { id, bounds, width, color: BLACK, points: [{ x: bounds.x, y: bounds.y, pressure: 0.5 }] };
}
function block(bounds: Rect, ...strokeIds: string[]): InkBlock {
  return { kind: 'formula', bounds, strokeIds, imageIds: [], lines: [], children: [] };
}
const boardWith = (...strokes: StrokeRecord[]): BoardState => ({ ...emptyBoard(), strokes });

describe('roundedRectPerimeter', () => {
  it('clamps both ends of the radius range', () => {
    expect(roundedRectPerimeter(80, 20, 0)).toBe(200);
    expect(roundedRectPerimeter(80, 20, -3)).toBe(200);
    expect(roundedRectPerimeter(80, 20, 1000)).toBeCloseTo(120 + 20 * Math.PI);
  });
  it('handles thin tracks and a collapsed side', () => {
    expect(roundedRectPerimeter(500, 2, 1)).toBeCloseTo(996 + 2 * Math.PI);
    expect(roundedRectPerimeter(0, 7, 5)).toBe(14);
  });
});

describe('computeAskCropMetrics', () => {
  it('measures only live selected members, including a partial layout block', () => {
    const board = boardWith(stroke('a', rect(0, 0, 10, 20), 2), stroke('b', rect(12, 0, 14, 20), 6),
      stroke('other', rect(15, 0, 400, 20), 30));
    const layout = { blocks: [block(rect(0, 0, 415, 20), 'a', 'b', 'other')], textHeight: 20 };
    expect(computeAskCropMetrics(board, new Set(['a', 'b', 'stale']), layout)).toMatchObject({
      selectionBounds: rect(0, 0, 26, 20), padding: 12, medianStrokeWidth: 4, scale: 2,
      coverageRatio: 1, isSparse: false, selectedStrokeIds: ['a', 'b'], selectedImageIds: [],
    });
  });

  it('detects separated clusters with and without layout, independent of board order', () => {
    const a = rect(0, 0, 10, 10);
    const b = rect(200, 0, 10, 10);
    const board = boardWith(stroke('b', b), stroke('a', a));
    for (const layout of [null, { textHeight: 20, blocks: [block(a, 'a'), block(b, 'b')] }]) {
      const metrics = computeAskCropMetrics(board, new Set(['a', 'b']), layout)!;
      expect(metrics.coverageRatio).toBeCloseTo(200 / 2100);
      expect(metrics.isSparse).toBe(true);
    }
  });

  it('detects a single thin stroke at the scaled resolution and widens its context', () => {
    const bounds = rect(0, 0, 4000, 12);
    const ids = new Set(['a']);
    const thin = computeAskCropMetrics(boardWith(stroke('a', bounds, 2)), ids)!;
    const thick = computeAskCropMetrics(boardWith(stroke('a', bounds, 12)), ids)!;
    expect(thin.padding).toBe(8);
    expect(thick.padding).toBe(24);
    expect(thin.coverageRatio).toBe(1);
    expect(thin.scale).toBeCloseTo(1600 / 4016);
    expect(thin.scale * thin.medianStrokeWidth).toBeLessThan(1.5);
    expect(thin.isSparse).toBe(true);
    expect(thick.isSparse).toBe(false);
    expect(thin.contextBounds.height).toBeGreaterThan(thick.contextBounds.height);
  });

  it('uses the area budget and image-only padding', () => {
    const board = boardWith(stroke('unselected', rect(0, 0, 50, 50)));
    const frame = rect(-20, -10, 200, 100);
    board.images.push({ id: 'im', frame, dataBase64: '' });
    const metrics = computeAskCropMetrics(board, new Set(['im']), null, 1000)!;
    expect(metrics).toMatchObject({ selectionBounds: frame, selectedStrokeIds: [], selectedImageIds: ['im'],
      padding: 16, medianStrokeWidth: 0, coverageRatio: 1, isSparse: false });
    expect(metrics.scale).toBeCloseTo(Math.sqrt(1000 / (232 * 132)));
  });

  it('returns null for empty or stale selection IDs', () => {
    const board = boardWith(stroke('a', rect(1, 1, 10, 10)));
    expect(computeAskCropMetrics(board, new Set())).toBeNull();
    expect(computeAskCropMetrics(board, new Set(['gone']))).toBeNull();
  });

  it('includes adjacent same-page derivations and clips oversized or distant blocks', () => {
    const target = rect(0, 0, 12, 20);
    const blocks = [block(rect(-30, -84, 40, 12), 'above'), block(target, 'selected'),
      block(rect(-30, 72, 1350, 12), 'below'), block(rect(0, 6000, 20, 12), 'far')];
    const { contextBounds: c } = computeAskCropMetrics(boardWith(stroke('selected', target)),
      new Set(['selected']), { blocks, textHeight: 24 })!;
    expect(c.y).toBeLessThanOrEqual(-84);
    expect(c.y + c.height).toBeGreaterThanOrEqual(84);
    expect(c.width).toBeLessThan(600);
    expect(c.y + c.height).toBeLessThan(200);
  });

  it('does not enlarge the window to follow a nearby block on the next page', () => {
    const target = rect(0, 0, 20, 20);
    const board = boardWith(stroke('a', target));
    const ids = new Set(['a', 'next-page']);
    // A stale selected ID still present in the next layout page must not pull that page into view.
    const blocks = [block(rect(0, -1050, 20, 10), 'top'), block(target, 'a'),
      block(rect(160, 70, 30, 15), 'next-page')];
    const layout = { blocks, textHeight: 24 };
    expect(computeAskCropMetrics(board, ids, layout)!.contextBounds)
      .toEqual(computeAskCropMetrics(board, ids)!.contextBounds);
  });
});

describe('selection image rendering', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('keeps original ink and images, restricts the detail crop by ID and budgets both rasters', async () => {
    const red = { red: 255, green: 0, blue: 0, alpha: 255 };
    const selected = { ...stroke('target', rect(0, 0, 80, 60)), color: red };
    const board = boardWith(selected, stroke('overlapping', rect(10, 10, 10, 10)));
    for (const id of ['picture', 'background']) board.images.push({ id, frame: selected.bounds, dataBase64: '' });
    const ids = new Set(['target', 'picture']);
    const images = new ImageCache();
    const ensure = vi.spyOn(images, 'ensure').mockResolvedValue(null);
    const fills: string[] = [];
    const roundRect = vi.fn();
    vi.stubGlobal('Path2D', class { addPath() {} });
    vi.stubGlobal('OffscreenCanvas', class {
      getContext() {
        return {
          fillStyle: '', fill() { fills.push(this.fillStyle); },
          fillRect() {}, setTransform() {}, beginPath() {}, roundRect, setLineDash() {}, stroke() {},
        };
      }
      async convertToBlob() { return new Blob(['encoded']); }
    });
    const renderer = createCanvasAiRenderer({ strokeOutlineCommands: () => new Float64Array() }, images);
    const formula = await renderer.renderSelectionFormula(board, ids, 5000);
    expect(formula!.width * formula!.height).toBeLessThanOrEqual(5000);
    expect(fills).toEqual([colorToCss(red)]);
    expect(ensure.mock.calls.map(([im]) => im.id)).toEqual(['picture']);

    fills.length = 0;
    ensure.mockClear();
    const result = (await renderer.renderAskImages(board, null, ids, 5000))!;
    const detail = result.detailImage!;
    expect(detail.rect).toEqual(formula!.rect);
    expect(detail.width * detail.height + result.contextImage.width * result.contextImage.height).toBeLessThanOrEqual(5000);
    expect(fills).toEqual([colorToCss(red), colorToCss(red), colorToCss(BLACK), 'rgba(139, 92, 246, 0.06)']);
    expect(ensure.mock.calls.map(([im]) => im.id)).toEqual(['picture', 'picture', 'background']);
    expect(roundRect).toHaveBeenCalledOnce();

    const wide = boardWith(stroke('wide', rect(0, 0, 100000, 1)));
    const tiny = (await renderer.renderAskImages(wide, null, new Set(['wide']), 5))!;
    expect(tiny.detailImage!.width * tiny.detailImage!.height + tiny.contextImage.width * tiny.contextImage.height).toBeLessThanOrEqual(5);
    expect(await renderer.renderAskImages(board, null, ids, 1)).toMatchObject({ contextImage: { width: 1, height: 1 }, detailImage: null });
    expect(await renderer.renderAskImages(board, null, ids, 0)).toBeNull();
  });
});
