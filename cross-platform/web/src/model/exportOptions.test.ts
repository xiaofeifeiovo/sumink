import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import type { BoardState, InkEngineApi, StrokeRecord } from '../wasm/contract';
import { loadWasmEngineFromBytes } from '../wasm/engine';
import { createFallbackEngine } from '../wasm/fallbackEngine';
import { objectHeader, parsePdf } from '../wasm/pdfTestUtils';
import { pdfExportOptions, pngExportOptions } from './exportOptions';
import { PDF_MARGINS, PDF_PAPERS, PNG_PADDINGS, PNG_SCALES, defaultPreferences, type Preferences } from './preferences';

const prefs = (patch: Partial<Preferences> = {}): Preferences => ({ ...defaultPreferences(false), ...patch });

const fallback = createFallbackEngine();

/** `rows` strokes so far apart that each is a block of its own. */
function boardOf(rows: number): BoardState {
  const strokes = Array.from({ length: rows }, (_, row): StrokeRecord => {
    const points = Array.from({ length: 20 }, (_, i) => ({ x: 100 + i * 10, y: 100 + row * 300 + (i % 3) * 8, pressure: 0.6 }));
    return {
      id: `00000000-0000-4000-8000-${String(row + 1).padStart(12, '0')}`,
      color: { red: 0, green: 0, blue: 0, alpha: 255 },
      width: 3,
      points,
      bounds: fallback.strokeBounds(points, 3)!,
    };
  });
  return { strokes, images: [], labels: [], groups: [] };
}
const board = boardOf(1);

describe('PNG defaults', () => {
  it('passes nothing at the defaults', () => {
    expect(pngExportOptions(prefs())).toEqual({});
  });

  it('passes only what was changed', () => {
    for (const scale of PNG_SCALES) expect(pngExportOptions(prefs({ pngScale: scale }))).toEqual(scale === 2 ? {} : { scale });
    for (const padding of PNG_PADDINGS) expect(pngExportOptions(prefs({ pngPadding: padding }))).toEqual(padding === 24 ? {} : { padding });
    expect(pngExportOptions(prefs({ pngBackground: 'transparent' }))).toEqual({ background: 'transparent' });
  });
});

describe('PDF defaults', () => {
  it('passes nothing at the defaults', () => {
    expect(pdfExportOptions(prefs())).toEqual({});
  });

  it('passes only what was changed', () => {
    expect(pdfExportOptions(prefs({ pdfMargin: 54 }))).toEqual({ margin: 54 });
    expect(pdfExportOptions(prefs({ pdfPaper: 'letter' }))).toEqual({ pageWidth: 612, pageHeight: 792 });
    expect(pdfExportOptions(prefs({ pdfPaper: 'a5', pdfMargin: 18 }))).toEqual({ pageWidth: 419.53, pageHeight: 595.28, margin: 18 });
  });

  it('横向 swaps the sides of every paper', () => {
    for (const pdfPaper of PDF_PAPERS) {
      const landscape = pdfExportOptions(prefs({ pdfPaper, pdfLandscape: true }));
      expect(landscape.pageWidth, pdfPaper).toBeGreaterThan(landscape.pageHeight!);
    }
    expect(pdfExportOptions(prefs({ pdfLandscape: true }))).toEqual({ pageWidth: 841.89, pageHeight: 595.28 });
  });
});

describe('PDF files', () => {
  const engines: Record<string, InkEngineApi> = {};
  beforeAll(async () => {
    engines.wasm = await loadWasmEngineFromBytes(readFileSync(fileURLToPath(new URL('../wasm/pkg/sumink_wasm_bg.wasm', import.meta.url))));
    engines['ts bridge'] = fallback;
  });

  const mediaBoxes = (pdf: Uint8Array) =>
    parsePdf(pdf)
      .objects.map((object) => /\/MediaBox \[([^\]]*)\]/.exec(objectHeader(object))?.[1])
      .filter((box) => box !== undefined);

  for (const name of ['wasm', 'ts bridge']) {
    it(`${name}: is the same byte for byte while the settings are untouched`, () => {
      const plain = engines[name].exportPdf(board, { title: '样例' })!;
      const withDefaults = engines[name].exportPdf(board, { title: '样例', ...pdfExportOptions(prefs()) })!;
      expect(Buffer.compare(Buffer.from(plain), Buffer.from(withDefaults))).toBe(0);
      expect(mediaBoxes(plain)).toEqual(['0 0 595.28 841.89']);
    });

    it(`${name}: takes the paper, the orientation and the margin`, () => {
      const landscape = engines[name].exportPdf(board, { title: 'x', ...pdfExportOptions(prefs({ pdfLandscape: true })) })!;
      expect(mediaBoxes(landscape)).toEqual(['0 0 841.89 595.28']);
      const letter = engines[name].exportPdf(board, { title: 'x', ...pdfExportOptions(prefs({ pdfPaper: 'letter', pdfLandscape: true })) })!;
      expect(mediaBoxes(letter)).toEqual(['0 0 792 612']);
      for (const pdfMargin of PDF_MARGINS) {
        const page = parsePdf(engines[name].exportPdf(board, { title: 'x', ...pdfExportOptions(prefs({ pdfPaper: 'a5', pdfMargin })) })!).pages[0];
        // The first matrix puts the origin at the top left corner of the printed area.
        const [x, y] = /^\S+ 0 0 \S+ (\S+) (\S+) cm$/m.exec(page)!.slice(1).map(Number);
        expect(x).toBeCloseTo(pdfMargin, 2);
        expect(y).toBeCloseTo(595.28 - pdfMargin, 2);
      }
    });

    it(`${name}: breaks a long board into more pages in landscape`, () => {
      const long = boardOf(12);
      const pages = (pdfLandscape: boolean) => parsePdf(engines[name].exportPdf(long, { title: 'x', ...pdfExportOptions(prefs({ pdfLandscape })) })!).pageCount;
      expect(pages(true)).toBeGreaterThan(pages(false));
    });
  }
});
