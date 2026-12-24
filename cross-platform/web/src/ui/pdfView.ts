/** What the PDF reader does with a page, apart from React (so it can be tested without a DOM). */
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { renderPdfPageToCanvas } from '../ai/pdfLoader';
import type { AppStore } from '../model/store';

/** Smallest zoom of the reader (also of 适合宽度 in a narrow panel). */
export const ZOOM_MIN = 0.4;

export interface PdfPageView {
  doc: PDFDocumentProxy;
  page: number;
  zoom: number | 'fit';
  containerWidth: number;
  canvas: HTMLCanvasElement;
  /** Aborted when a newer page / zoom replaces this one. */
  signal: AbortSignal;
  /** The error banner: cleared when the page starts rendering, set (raw error text) when it fails. */
  setError(message: string | null): void;
  onScale(scale: number): void;
  setSize(size: { width: number; height: number }): void;
  render?: typeof renderPdfPageToCanvas;
}

/** Renders one page into the reader's canvas. */
export async function showPdfPage(view: PdfPageView): Promise<void> {
  const { doc, canvas, signal } = view;
  // An earlier page's error says nothing about this one.
  view.setError(null);
  try {
    const n = Math.min(Math.max(1, view.page), doc.numPages);
    const pdfPage = await doc.getPage(n);
    const base = pdfPage.getViewport({ scale: 1 }).width;
    const fit = Math.max(ZOOM_MIN, (view.containerWidth - 24) / base);
    const scale = view.zoom === 'fit' ? fit : view.zoom;
    if (signal.aborted) return;
    view.onScale(scale);
    const size = await (view.render ?? renderPdfPageToCanvas)(doc, n, canvas, scale, signal);
    if (!signal.aborted) view.setSize(size);
  } catch (e) {
    if (signal.aborted || (e instanceof Error && /cancel/i.test(e.name + e.message))) return;
    view.setError(String(e instanceof Error ? e.message : e).split('\n')[0]);
  }
}

/**
 * Puts a clipped piece of a page on the board, `size` in canvas units, in the middle of the view.
 * False when nothing was inserted — also when another document was opened while the piece was being
 * rendered: it must not land there.
 */
export async function insertPdfClip(
  store: Pick<AppStore, 'documentSerial' | 'insertImages'>,
  render: () => Promise<{ base64: string }>,
  size: { width: number; height: number },
): Promise<boolean> {
  const serial = store.documentSerial;
  const png = await render();
  if (store.documentSerial !== serial) return false;
  return store.insertImages([{ dataBase64: png.base64, ...size }]) > 0;
}
