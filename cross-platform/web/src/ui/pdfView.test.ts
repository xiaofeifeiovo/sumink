import type { PDFDocumentProxy } from 'pdfjs-dist';
import { describe, expect, it } from 'vitest';
import { defaultPreferences } from '../model/preferences';
import { AppStore } from '../model/store';
import { createFallbackEngine } from '../wasm/fallbackEngine';
import { ZOOM_MIN, insertPdfClip, showPdfPage, type PdfPageView } from './pdfView';

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

/** The reader's state, as `PdfView` keeps it. */
function reader(options: { pages?: number; width?: number; failPages?: number[] } = {}) {
  const state = { error: null as string | null, scale: 0, size: null as { width: number; height: number } | null, rendered: [] as number[] };
  const doc = {
    numPages: options.pages ?? 3,
    getPage: async (n: number) => {
      if (options.failPages?.includes(n)) throw new Error(`Bad page ${n}\n    at worker`);
      return { getViewport: () => ({ width: 600 }) };
    },
  } as unknown as PDFDocumentProxy;
  const show = (page: number, extra: Partial<PdfPageView> = {}) =>
    showPdfPage({
      doc,
      page,
      zoom: 'fit',
      containerWidth: options.width ?? 624,
      canvas: {} as HTMLCanvasElement,
      signal: new AbortController().signal,
      setError: (message) => (state.error = message),
      onScale: (scale) => (state.scale = scale),
      setSize: (size) => (state.size = size),
      render: async (_doc, n, _canvas, scale) => {
        state.rendered.push(n);
        return { width: 600 * scale, height: 800 * scale };
      },
      ...extra,
    });
  return { state, show };
}

describe('showPdfPage', () => {
  it('the error of one page goes away once another page is shown', async () => {
    const t = reader({ failPages: [2] });
    await t.show(1);
    expect(t.state).toMatchObject({ error: null, scale: 1, size: { width: 600, height: 800 } });
    await t.show(2);
    expect(t.state.error).toBe('Bad page 2'); // first line only
    const next = t.show(3);
    expect(t.state.error).toBeNull(); // at once, not after rendering
    await next;
    expect(t.state.error).toBeNull();
    expect(t.state.rendered).toEqual([1, 3]);
  });

  it('a page left while it was rendering reports nothing', async () => {
    const t = reader();
    const controller = new AbortController();
    await t.show(1, {
      signal: controller.signal,
      render: async () => {
        controller.abort();
        throw new Error('worker gone');
      },
    });
    expect(t.state).toMatchObject({ error: null, size: null });
    await t.show(1, { render: () => Promise.reject(Object.assign(new Error('Rendering cancelled'), { name: 'RenderingCancelledException' })) });
    expect(t.state.error).toBeNull();
  });

  it('keeps the page number inside the document and 适合宽度 readable', async () => {
    const t = reader({ width: 60 });
    await t.show(99);
    await t.show(0);
    expect(t.state.rendered).toEqual([3, 1]);
    expect(t.state.scale).toBe(ZOOM_MIN);
    await t.show(1, { zoom: 2 });
    expect(t.state.scale).toBe(2);
  });
});

describe('insertPdfClip', () => {
  function setup() {
    const store = new AppStore({ engine: createFallbackEngine(), initialPreferences: defaultPreferences(false) });
    store.setViewportSize(1000, 800);
    let finish!: () => void;
    const rendering = new Promise<{ base64: string }>((resolve) => (finish = () => resolve({ base64: PNG })));
    return { store, render: () => rendering, finish: () => finish() };
  }

  it('puts the piece on the board at its size on screen', async () => {
    const t = setup();
    const inserted = insertPdfClip(t.store, t.render, { width: 200, height: 90 });
    t.finish();
    expect(await inserted).toBe(true);
    expect(t.store.board.images[0]).toMatchObject({ dataBase64: PNG, frame: { width: 200, height: 90 } });
  });

  it('never lands in another document opened while the piece was rendered', async () => {
    const t = setup();
    const inserted = insertPdfClip(t.store, t.render, { width: 200, height: 90 });
    t.store.newBoard();
    t.finish();
    expect(await inserted).toBe(false);
    expect(t.store.board.images).toEqual([]);
    expect(t.store.fileDirty).toBe(false);
  });

  it('clearing the board meanwhile keeps the piece: it is the same document', async () => {
    const t = setup();
    const inserted = insertPdfClip(t.store, t.render, { width: 200, height: 90 });
    t.store.clearBoard();
    t.finish();
    expect(await inserted).toBe(true);
  });
});
