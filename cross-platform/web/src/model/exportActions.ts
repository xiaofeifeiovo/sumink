/**
 * 导出 PNG / 导出 PDF, as the menu, the shortcuts and the native menu run them: draw, let the user pick
 * a file, and say what came of it. Framework-free (the React app only wires them up), so they can be
 * tested without a DOM. The canvas stays usable meanwhile: what is exported is taken at the start.
 */
import type { StrokePathCache } from '../wasm/path2d';
import type { BoardImageRecord, PdfExportOptions } from '../wasm/contract';
import type { PlatformAdapter, SaveBinaryOptions } from '../platform/types';
import { renderBoardPng } from '../canvas/exportPng';
import type { ImageCache } from '../canvas/imageCache';
import { copy } from '../ui/copy';
import { hasExportableContent } from './board';
import { pdfExportOptions, pngExportOptions } from './exportOptions';
import type { AppStore } from './store';

export interface ExportServices {
  store: AppStore;
  adapter: Pick<PlatformAdapter, 'saveBinaryFile' | 'exportPdfNative'>;
  /** The native Rust PDF exporter is there (desktop). */
  nativePdf: boolean;
  /** Stroke outlines and decoded pictures, shared with the canvas. */
  paths: StrokePathCache;
  images: ImageCache;
  /** The pinned notes as pictures above the ink of the PDF (never saved in the board). */
  notePictures(): Promise<BoardImageRecord[]>;
  /** Opens 设置 → 文档与导出. */
  openExportSettings(): void;
}

/** False, after saying why, when an export would have nothing in it. */
function canExport({ store, openExportSettings }: ExportServices): boolean {
  if (hasExportableContent(store.board, store.prefs.exportNotes ? store.notes : [])) return true;
  if (store.notes.length > 0) offerSettings(store, copy.toasts.notesExcludedExport, openExportSettings);
  else store.toast(copy.toasts.emptyExport, 'error');
  return false;
}

const offerSettings = (store: AppStore, message: string, openExportSettings: () => void) =>
  store.toast(message, 'error', 8000, { label: copy.actions.goToSettings, onClick: openExportSettings });

/** The selection when there is one, else the whole board with its pinned notes. */
export async function exportPng(services: ExportServices): Promise<void> {
  if (!canExport(services)) return;
  const { store, paths, images } = services;
  const name = store.docName ?? copy.app.untitledBoard;
  let bytes: Uint8Array | null;
  let fellBack = false;
  try {
    const blob = await renderBoardPng(store.board, paths, images, {
      ...pngExportOptions(store.prefs),
      selection: store.selection,
      notes: store.prefs.exportNotes ? store.notes : [],
      engine: store.engine,
      onNoteFallback: () => (fellBack = true),
    });
    bytes = blob && new Uint8Array(await blob.arrayBuffer());
  } catch (error) {
    console.error('[sumink] PNG export failed', error);
    offerSettings(store, copy.toasts.pngExportFailed, services.openExportSettings);
    return;
  }
  if (!bytes) {
    store.toast(copy.toasts.emptyExport, 'error');
    return;
  }
  if (fellBack) store.toast(copy.ask.pinnedNote.fallbackRasterNotice.png, 'info', 4200);
  await save(services, { suggestedName: `${name}.png`, filterName: 'PNG', extensions: ['png'], bytes, mimeType: 'image/png' }, copy.toasts.exportedPng);
}

/** The whole board as a vector PDF. */
export async function exportPdf(services: ExportServices): Promise<void> {
  if (!canExport(services)) return;
  const { store, adapter } = services;
  const { board, engine, prefs } = store;
  const name = store.docName ?? copy.app.untitledBoard;
  const json = services.nativePdf ? store.serialize() : null;
  let overlayImages: BoardImageRecord[] = [];
  try {
    if (prefs.exportNotes) overlayImages = await services.notePictures();
  } catch (error) {
    console.warn('[sumink] note rasterization failed', error);
  }
  const options: PdfExportOptions = { title: name, ...pdfExportOptions(prefs), ...(overlayImages.length ? { overlayImages } : {}) };
  let bytes: Uint8Array | null = null;
  // Desktop: the native Rust exporter; the WASM / TS engine everywhere else (and as fallback).
  if (json !== null) {
    try {
      bytes = await adapter.exportPdfNative(json, options);
    } catch (error) {
      console.warn('[sumink] native PDF export failed, using the engine', error);
    }
  }
  if (!bytes) {
    try {
      bytes = engine.exportPdf(board, options);
    } catch (error) {
      console.error('[sumink] PDF export failed', error);
    }
  }
  if (!bytes) {
    store.toast(copy.toasts.pdfExportFailed, 'error', 4200);
    return;
  }
  await save(services, { suggestedName: `${name}.pdf`, filterName: 'PDF', extensions: ['pdf'], bytes, mimeType: 'application/pdf' }, copy.toasts.exportedPdf);
}

async function save({ store, adapter }: ExportServices, file: SaveBinaryOptions, done: string): Promise<void> {
  try {
    if (await adapter.saveBinaryFile(file)) store.toast(done, 'success');
  } catch (error) {
    store.toast(String(error instanceof Error ? error.message : error), 'error');
  }
}
