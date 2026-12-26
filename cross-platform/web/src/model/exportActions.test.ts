import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ImageCache } from '../canvas/imageCache';
import { BLACK, fakeContext, inkRow, stubCanvasDom } from '../canvas/testHarness';
import type { SaveBinaryOptions, SavedFile } from '../platform/types';
import { copy } from '../ui/copy';
import { createFallbackEngine } from '../wasm/fallbackEngine';
import { StrokePathCache } from '../wasm/path2d';
import type { BoardImageRecord, PinnedNoteRecord } from '../wasm/contract';
import { exportPdf, exportPng, type ExportServices } from './exportActions';
import { defaultPreferences, type Preferences } from './preferences';
import { AppStore } from './store';

const NOTE: PinnedNoteRecord = { id: 'N1', x: 0, y: 0, width: 300, title: '便签', markdown: '一行', collapsed: false, createdAt: 1, updatedAt: 1 };
const NOTE_PICTURE: BoardImageRecord = { id: 'P1', frame: { x: 0, y: 0, width: 300, height: 80 }, dataBase64: 'UE5H' };
const PDF = new Uint8Array([37, 80, 68, 70]);

beforeEach(stubCanvasDom);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** A canvas as the browser hands it out; `patch` makes it refuse something. */
const canvas = (patch: object = {}) => ({
  width: 0,
  height: 0,
  getContext: () => fakeContext().ctx,
  toBlob: (done: (blob: Blob | null) => void) => done(new Blob(['png'])),
  toDataURL: () => 'data:image/png;base64,UE5H',
  ...patch,
});

function setup(options: { ink?: boolean; notes?: boolean; prefs?: Partial<Preferences>; canvas?: object; nativePdf?: boolean } = {}) {
  vi.stubGlobal('document', { createElement: () => canvas(options.canvas) });
  const store = new AppStore({ engine: createFallbackEngine(), initialPreferences: { ...defaultPreferences(false), ...options.prefs } });
  if (options.ink) store.addStroke(inkRow(100), 2.6, BLACK);
  if (options.notes) store.upsertNote(NOTE);
  const saved: SaveBinaryOptions[] = [];
  const services = {
    store,
    adapter: {
      saveBinaryFile: vi.fn(async (file: SaveBinaryOptions): Promise<SavedFile | null> => {
        saved.push(file);
        return { name: file.suggestedName, path: '' };
      }),
      exportPdfNative: vi.fn(async (): Promise<Uint8Array | null> => PDF),
    },
    nativePdf: options.nativePdf ?? false,
    paths: new StrokePathCache(store.engine),
    images: new ImageCache(),
    notePictures: vi.fn(async () => store.notes.map(() => NOTE_PICTURE)),
    openExportSettings: vi.fn(),
  } satisfies ExportServices;
  return { store, services, saved, messages: () => store.toasts.map((t) => t.message) };
}

const EXPORTS = [
  ['PNG', exportPng],
  ['PDF', exportPdf],
] as const;

describe.each(EXPORTS)('导出 %s with nothing in it', (_kind, run) => {
  it('says that the canvas is empty when it is', async () => {
    for (const exportNotes of [true, false]) {
      const t = setup({ prefs: { exportNotes } });
      await run(t.services);
      expect(t.store.toasts).toEqual([expect.objectContaining({ message: copy.toasts.emptyExport, tone: 'error' })]);
      expect(t.store.toasts[0].action).toBeUndefined();
      expect(t.saved).toEqual([]);
    }
  });

  it('says that the settings leave the notes out when there is nothing else, and leads to the switch', async () => {
    const t = setup({ notes: true, prefs: { exportNotes: false }, nativePdf: true });
    await run(t.services);
    expect(t.store.toasts).toEqual([expect.objectContaining({ message: copy.toasts.notesExcludedExport, tone: 'error' })]);
    expect(t.saved).toEqual([]);
    expect(t.services.adapter.exportPdfNative).not.toHaveBeenCalled();
    expect(t.services.openExportSettings).not.toHaveBeenCalled();
    t.store.toasts[0].action!.onClick();
    expect(t.services.openExportSettings).toHaveBeenCalledOnce();
    // Renaming the page or the switch must not leave the message pointing nowhere.
    expect(copy.toasts.notesExcludedExport).toContain(copy.settings.sections.document);
    expect(copy.toasts.notesExcludedExport).toContain(copy.settings.document.includeNotes);
  });
});

describe('导出 PNG', () => {
  it('saves the picture under the name of the board', async () => {
    const t = setup({ ink: true });
    t.store.docName = '笔记';
    await exportPng(t.services);
    expect(t.saved).toEqual([{ suggestedName: '笔记.png', filterName: 'PNG', extensions: ['png'], bytes: new Uint8Array(Buffer.from('png')), mimeType: 'image/png' }]);
    expect(t.messages()).toEqual([copy.toasts.exportedPng]);
  });

  it('of a board with notes only works while they are included', async () => {
    const t = setup({ notes: true });
    await exportPng(t.services);
    expect(t.saved).toHaveLength(1);
    expect(t.messages()).toEqual([copy.ask.pinnedNote.fallbackRasterNotice.png, copy.toasts.exportedPng]);
  });

  it('says once that formulas became plain text, and that it was in a PNG', async () => {
    const t = setup({ notes: true });
    t.store.upsertNote({ ...NOTE, id: 'N2', y: 200, markdown: '$$x^2$$' });
    await exportPng(t.services);
    expect(t.messages()).toEqual(['部分公式已按纯文本格式导出到 PNG 图片', copy.toasts.exportedPng]);
  });

  it.each([
    ['no PNG of a canvas this large', { toBlob: (done: (blob: null) => void) => done(null) }],
    ['no context for it', { getContext: () => null }],
    [
      'a canvas it does not let us read',
      {
        toBlob: () => {
          throw new Error('SecurityError');
        },
      },
    ],
  ])('the browser gives %s: says so, never that the canvas is empty', async (_name, refusal) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const t = setup({ ink: true, canvas: refusal });
    await exportPng(t.services);
    expect(t.store.toasts).toEqual([expect.objectContaining({ message: copy.toasts.pngExportFailed, tone: 'error' })]);
    expect(t.saved).toEqual([]);
    expect(log).toHaveBeenCalledOnce();
    t.store.toasts[0].action!.onClick();
    expect(t.services.openExportSettings).toHaveBeenCalledOnce();
    expect(copy.toasts.pngExportFailed).toContain(copy.settings.sections.document);
    expect(copy.toasts.pngExportFailed).toContain(copy.settings.document.pngScaleLabel);
  });

  it('notes that can’t be drawn are a failure too', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const t = setup({ notes: true, canvas: { getContext: () => null } });
    await exportPng(t.services);
    expect(t.messages()).toEqual([copy.toasts.pngExportFailed]);
  });

  it('is silent when the user cancels the dialog, and shows why a file was not written', async () => {
    const t = setup({ ink: true });
    t.services.adapter.saveBinaryFile.mockResolvedValueOnce(null);
    await exportPng(t.services);
    expect(t.messages()).toEqual([]);
    t.services.adapter.saveBinaryFile.mockRejectedValueOnce(new Error('磁盘已满'));
    await exportPng(t.services);
    expect(t.messages()).toEqual(['磁盘已满']);
  });
});

describe('导出 PDF', () => {
  it('uses the native exporter where there is one, else the engine', async () => {
    const native = setup({ ink: true, nativePdf: true });
    const engine = vi.spyOn(native.store.engine, 'exportPdf');
    await exportPdf(native.services);
    expect(native.services.adapter.exportPdfNative).toHaveBeenCalledWith(native.store.serialize(), { title: copy.app.untitledBoard });
    expect(engine).not.toHaveBeenCalled();
    expect(native.saved).toEqual([{ suggestedName: `${copy.app.untitledBoard}.pdf`, filterName: 'PDF', extensions: ['pdf'], bytes: PDF, mimeType: 'application/pdf' }]);
    expect(native.messages()).toEqual([copy.toasts.exportedPdf]);

    const web = setup({ ink: true });
    vi.spyOn(web.store.engine, 'exportPdf').mockReturnValue(PDF);
    await exportPdf(web.services);
    expect(web.services.adapter.exportPdfNative).not.toHaveBeenCalled();
    expect(web.saved[0].bytes).toBe(PDF);
  });

  it('takes the notes along while they are included', async () => {
    for (const exportNotes of [true, false]) {
      const t = setup({ ink: true, notes: true, prefs: { exportNotes } });
      const engine = vi.spyOn(t.store.engine, 'exportPdf').mockReturnValue(PDF);
      await exportPdf(t.services);
      expect(engine.mock.calls[0][1]?.overlayImages).toEqual(exportNotes ? [NOTE_PICTURE] : undefined);
      expect(t.services.notePictures).toHaveBeenCalledTimes(exportNotes ? 1 : 0);
    }
  });

  it('falls back to the engine; when that fails too it says so, never that the canvas is empty', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const t = setup({ ink: true, nativePdf: true });
    t.services.adapter.exportPdfNative.mockRejectedValue(new Error('native'));
    const engine = vi.spyOn(t.store.engine, 'exportPdf').mockReturnValueOnce(PDF);
    await exportPdf(t.services);
    expect(t.saved).toHaveLength(1);

    engine.mockReturnValueOnce(null);
    await exportPdf(t.services);
    engine.mockImplementationOnce(() => {
      throw new Error('out of memory');
    });
    await exportPdf(t.services);
    expect(t.saved).toHaveLength(1);
    expect(t.messages()).toEqual([copy.toasts.exportedPdf, copy.toasts.pdfExportFailed, copy.toasts.pdfExportFailed]);
  });

  it('exports the board it was asked for, whatever is opened meanwhile', async () => {
    const t = setup({ ink: true, notes: true, nativePdf: true });
    t.store.docName = '原来的';
    const json = t.store.serialize();
    t.services.notePictures.mockImplementation(async () => {
      t.store.newBoard();
      return [NOTE_PICTURE];
    });
    await exportPdf(t.services);
    expect(t.services.adapter.exportPdfNative).toHaveBeenCalledWith(json, { title: '原来的', overlayImages: [NOTE_PICTURE] });
    expect(t.saved[0].suggestedName).toBe('原来的.pdf');
  });
});
