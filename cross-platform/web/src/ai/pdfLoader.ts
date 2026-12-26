/**
 * Lazy PDF engine for reference documents (`pdfjs-dist`). Nothing is loaded until the first PDF is
 * opened (zero first-paint cost); the worker, CMaps, standard fonts and decoder wasm are served
 * from the app's own build (`vite.config.ts` copies them to `pdfjs/…`), never from a CDN, so the
 * reader keeps working offline (PWA) and inside Tauri.
 *
 * - Documents are shared per content key (`acquirePdfDocument`), a small LRU of idle ones is kept.
 *   A document in use is never destroyed: pdf.js requests pending on it would never settle.
 * - `extractPdfMetadata` gives page count, a flattened outline and per-page text (memory cache).
 * - `renderPdfPagePng` renders a whole page or a normalized crop to PNG base64 for AI evidence,
 *   cached in memory and in IndexedDB (`pdfRenders`). Without a canvas (Node tests) it throws
 *   `PdfRenderUnavailableError`, which callers treat as "fall back to text".
 */
import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist';
import { idbRequest, idbTransactionDone, openSuminkDb, PDF_RENDERS_STORE } from '../platform/idb';

type PdfJs = typeof import('pdfjs-dist');

export interface PdfOutlineEntry {
  title: string;
  /** 1-based page, when the destination resolves. */
  page?: number;
  /** Nesting depth (0 = top level). */
  level: number;
}

export interface PdfMetadata {
  pageCount: number;
  outline: PdfOutlineEntry[];
  /** Plain text of every page (index 0 = page 1). */
  pageTexts: string[];
}

export interface NormalizedRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PdfPngOptions {
  /** Long side of the produced image in pixels (default 1600). */
  maxLongSide?: number;
  /** Crop in page-relative units (0…1, origin top-left). */
  cropNormalized?: NormalizedRect;
}

export interface PdfPng {
  base64: string;
  width: number;
  height: number;
}

export class PdfRenderUnavailableError extends Error {
  constructor() {
    super('当前环境无法渲染 PDF 页面');
    this.name = 'PdfRenderUnavailableError';
  }
}

const MAX_OPEN_DOCUMENTS = 4;
const MAX_OUTLINE_ENTRIES = 600;
const MAX_TEXT_PAGES = 2000;
const MAX_MEMORY_PNGS = 24;
const MAX_STORED_PNGS = 48;
const DEFAULT_LONG_SIDE = 1600;
const MAX_RENDER_SCALE = 6;

// MARK: - Library

let pdfjsPromise: Promise<PdfJs> | null = null;

const hasDom = (): boolean => typeof window !== 'undefined' && typeof document !== 'undefined';

/** Directory URL of a copied pdf.js resource folder (`pdfjs/cmaps/` …), relative to the app base. */
function assetDir(name: string): string | undefined {
  if (!hasDom()) return undefined;
  try {
    return new URL(`${import.meta.env.BASE_URL ?? './'}pdfjs/${name}/`, document.baseURI).href;
  } catch {
    return undefined;
  }
}

/** Loads the `pdfjs-dist` legacy build once and points it at the locally bundled legacy worker. */
export function loadPdfJs(): Promise<PdfJs> {
  pdfjsPromise ??= (async () => {
    // Use the legacy build so ES2025/2026 helpers (`Promise.try`, `Uint8Array.prototype.toHex`, …)
    // are polyfilled on Node 22/24 LTS as well as older Safari / WebKitGTK / WebView2 runtimes.
    const pdfjs = (await import('pdfjs-dist/legacy/build/pdf.mjs')) as PdfJs;
    if (hasDom() && !pdfjs.GlobalWorkerOptions.workerSrc) {
      // `?url` makes Vite emit the worker as a hashed same-origin asset (a bare specifier inside
      // `new URL(…, import.meta.url)` is not resolved by Vite, so that form would 404 in builds).
      const worker = await import('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url');
      pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
    }
    return pdfjs;
  })();
  pdfjsPromise.catch(() => {
    pdfjsPromise = null;
  });
  return pdfjsPromise;
}

// MARK: - Documents

interface OpenDocument {
  promise: Promise<PDFDocumentProxy>;
  /** Leases not released yet; only a document without any may be destroyed. */
  uses: number;
}

/** Least recently used first. */
const documents = new Map<string, OpenDocument>();

async function openDocument(bytes: Uint8Array): Promise<PDFDocumentProxy> {
  const pdfjs = await loadPdfJs();
  const task = pdfjs.getDocument({
    // pdf.js transfers (detaches) the buffer it is given: always hand it a copy.
    data: bytes.slice(),
    cMapUrl: assetDir('cmaps'),
    cMapPacked: true,
    standardFontDataUrl: assetDir('standard_fonts'),
    wasmUrl: assetDir('wasm'),
    iccUrl: assetDir('iccs'),
    // No DOM fonts in Node.
    disableFontFace: !hasDom(),
  });
  return task.promise;
}

/** A document in use. `release()` it (once is enough, more is harmless) when done. */
export interface PdfLease {
  doc: PDFDocumentProxy;
  release(): void;
}

/** Opens `bytes` (or shares the open document of the same `key`, the identity of its content). */
export async function acquirePdfDocument(bytes: Uint8Array, key: string): Promise<PdfLease> {
  const entry: OpenDocument = documents.get(key) ?? { promise: openDocument(bytes), uses: 0 };
  // (Re)inserted last: most recently used.
  documents.delete(key);
  documents.set(key, entry);
  entry.uses += 1;
  closeIdleDocuments();
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    entry.uses -= 1;
    closeIdleDocuments();
  };
  try {
    return { doc: await entry.promise, release };
  } catch (error) {
    if (documents.get(key) === entry) documents.delete(key);
    release();
    throw error;
  }
}

/** Runs `work` on the document and releases it afterwards. */
async function withPdfDocument<T>(bytes: Uint8Array, key: string, work: (doc: PDFDocumentProxy) => Promise<T>): Promise<T> {
  const lease = await acquirePdfDocument(bytes, key);
  try {
    return await work(lease.doc);
  } finally {
    lease.release();
  }
}

/** Destroys the longest unused idle documents past the cap (more may be open while all are in use). */
function closeIdleDocuments(): void {
  for (const [key, entry] of documents) {
    if (documents.size <= MAX_OPEN_DOCUMENTS) return;
    if (entry.uses === 0) destroyDocument(key, entry);
  }
}

function destroyDocument(key: string, entry: OpenDocument): Promise<void> {
  documents.delete(key);
  // Failed loads have nothing to destroy.
  return entry.promise.then((doc) => doc.loadingTask.destroy()).catch(() => undefined);
}

// MARK: - Metadata

const metadataCache = new Map<string, Promise<PdfMetadata>>();

type OutlineNode = Awaited<ReturnType<PDFDocumentProxy['getOutline']>>[number];

async function resolveDestPage(doc: PDFDocumentProxy, dest: OutlineNode['dest']): Promise<number | undefined> {
  try {
    const explicit = typeof dest === 'string' ? await doc.getDestination(dest) : dest;
    if (!Array.isArray(explicit) || explicit.length === 0) return undefined;
    const target = explicit[0];
    if (typeof target === 'number') return target + 1;
    if (target && typeof target === 'object') return (await doc.getPageIndex(target)) + 1;
  } catch {
    // Broken destinations are common: keep the title without a page.
  }
  return undefined;
}

async function flattenOutline(doc: PDFDocumentProxy): Promise<PdfOutlineEntry[]> {
  let roots: OutlineNode[] | null = null;
  try {
    roots = await doc.getOutline();
  } catch {
    roots = null;
  }
  const out: PdfOutlineEntry[] = [];
  const walk = async (nodes: OutlineNode[], level: number): Promise<void> => {
    for (const node of nodes) {
      if (out.length >= MAX_OUTLINE_ENTRIES) return;
      const title = String(node.title ?? '').replace(/\s+/g, ' ').trim();
      if (title) {
        const entry: PdfOutlineEntry = { title, level };
        const page = await resolveDestPage(doc, node.dest);
        if (page !== undefined) entry.page = page;
        out.push(entry);
      }
      if (Array.isArray(node.items) && node.items.length) await walk(node.items as OutlineNode[], level + 1);
    }
  };
  if (roots) await walk(roots, 0);
  return out;
}

async function pageText(page: PDFPageProxy): Promise<string> {
  const content = await page.getTextContent();
  let text = '';
  for (const item of content.items) {
    if (!('str' in item)) continue;
    text += item.str;
    if (item.hasEOL) text += '\n';
    else if (item.str && !/\s$/.test(item.str)) text += ' ';
  }
  return text.replace(/[ \t]+\n/g, '\n').replace(/[ \t]{2,}/g, ' ').trim();
}

/** Page count, flattened outline and per-page text of a PDF (cached per `sha256`). */
export function extractPdfMetadata(bytes: Uint8Array, sha256: string): Promise<PdfMetadata> {
  const hit = metadataCache.get(sha256);
  if (hit) return hit;
  const work = withPdfDocument(bytes, sha256, async (doc) => {
    const pageCount = doc.numPages;
    const outline = await flattenOutline(doc);
    const pageTexts: string[] = [];
    for (let n = 1; n <= Math.min(pageCount, MAX_TEXT_PAGES); n++) {
      try {
        const page = await doc.getPage(n);
        pageTexts.push(await pageText(page));
        page.cleanup();
      } catch {
        pageTexts.push('');
      }
    }
    return { pageCount, outline, pageTexts };
  });
  metadataCache.set(sha256, work);
  work.catch(() => {
    if (metadataCache.get(sha256) === work) metadataCache.delete(sha256);
  });
  return work;
}

// MARK: - Rendering

const devicePixelRatio = (): number => (typeof window !== 'undefined' && window.devicePixelRatio > 0 ? window.devicePixelRatio : 1);

/**
 * Renders `pageNumber` (1-based) into a visible canvas at `scale` CSS pixels per PDF point,
 * sharp on HiDPI screens. Aborting `signal` cancels the render (fast page flips).
 */
export async function renderPdfPageToCanvas(
  doc: PDFDocumentProxy,
  pageNumber: number,
  canvas: HTMLCanvasElement,
  scale: number,
  signal?: AbortSignal,
): Promise<{ width: number; height: number }> {
  const page = await doc.getPage(pageNumber);
  const dpr = devicePixelRatio();
  const viewport = page.getViewport({ scale: scale * dpr });
  canvas.width = Math.max(1, Math.floor(viewport.width));
  canvas.height = Math.max(1, Math.floor(viewport.height));
  const width = viewport.width / dpr;
  const height = viewport.height / dpr;
  canvas.style.width = `${width}px`;
  canvas.style.height = `${height}px`;
  const task = page.render({ canvas, viewport });
  const onAbort = () => task.cancel();
  signal?.addEventListener('abort', onAbort);
  try {
    await task.promise;
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
  return { width, height };
}

// PNG caches (memory LRU + IndexedDB).
const pngMemory = new Map<string, PdfPng>();

const pngKey = (sha256: string, page: number, options: PdfPngOptions): string => {
  const c = options.cropNormalized;
  const crop = c ? [c.x, c.y, c.width, c.height].map((v) => v.toFixed(4)).join(',') : 'full';
  // `v2`: earlier entries may hold a page of an older version of the file under this SHA-256.
  return `v2:${sha256}:${page}:${options.maxLongSide ?? DEFAULT_LONG_SIDE}:${crop}`;
};

function rememberPng(key: string, png: PdfPng): void {
  pngMemory.delete(key);
  pngMemory.set(key, png);
  while (pngMemory.size > MAX_MEMORY_PNGS) pngMemory.delete(pngMemory.keys().next().value as string);
}

async function storedPng(key: string): Promise<PdfPng | null> {
  if (typeof indexedDB === 'undefined') return null;
  try {
    const db = await openSuminkDb();
    const value = (await idbRequest(db.transaction(PDF_RENDERS_STORE, 'readonly').objectStore(PDF_RENDERS_STORE).get(key))) as
      | (PdfPng & { storedAt: number })
      | undefined;
    return value && typeof value.base64 === 'string' ? { base64: value.base64, width: value.width, height: value.height } : null;
  } catch {
    return null;
  }
}

async function storePng(key: string, png: PdfPng): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  try {
    const db = await openSuminkDb();
    const tx = db.transaction(PDF_RENDERS_STORE, 'readwrite');
    const store = tx.objectStore(PDF_RENDERS_STORE);
    store.put({ ...png, storedAt: Date.now() }, key);
    // Prune the oldest renders past the cap.
    const count = await idbRequest(store.count());
    if (count > MAX_STORED_PNGS) {
      let excess = count - MAX_STORED_PNGS;
      const cursorReq = store.index('storedAt').openKeyCursor();
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (!cursor || excess <= 0) return;
        store.delete(cursor.primaryKey);
        excess -= 1;
        cursor.continue();
      };
    }
    await idbTransactionDone(tx);
  } catch {
    // Quota / private mode: memory cache only.
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  return btoa(binary);
}

type AnyCanvas = HTMLCanvasElement | OffscreenCanvas;

function makeCanvas(width: number, height: number): AnyCanvas {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(width, height);
  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    return canvas;
  }
  throw new PdfRenderUnavailableError();
}

async function canvasPngBase64(canvas: AnyCanvas): Promise<string> {
  if (typeof OffscreenCanvas !== 'undefined' && canvas instanceof OffscreenCanvas) {
    const blob = await canvas.convertToBlob({ type: 'image/png' });
    return bytesToBase64(new Uint8Array(await blob.arrayBuffer()));
  }
  const url = (canvas as HTMLCanvasElement).toDataURL('image/png');
  return url.slice(url.indexOf(',') + 1);
}

const clamp01 = (v: number): number => (Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0);

/**
 * PNG (base64, no `data:` prefix) of a whole page or a normalized crop, its long side scaled to
 * `maxLongSide`. Cached per (sha256, page, size, crop) in memory and IndexedDB.
 */
export async function renderPdfPagePng(bytes: Uint8Array, sha256: string, pageNumber: number, options: PdfPngOptions = {}): Promise<PdfPng> {
  const key = pngKey(sha256, pageNumber, options);
  const memory = pngMemory.get(key);
  if (memory) {
    rememberPng(key, memory);
    return memory;
  }
  const stored = await storedPng(key);
  if (stored) {
    rememberPng(key, stored);
    return stored;
  }
  if (typeof OffscreenCanvas === 'undefined' && typeof document === 'undefined') throw new PdfRenderUnavailableError();

  const png = await withPdfDocument(bytes, sha256, (doc) => drawPagePng(doc, pageNumber, options));
  rememberPng(key, png);
  void storePng(key, png);
  return png;
}

async function drawPagePng(doc: PDFDocumentProxy, pageNumber: number, options: PdfPngOptions): Promise<PdfPng> {
  if (pageNumber < 1 || pageNumber > doc.numPages) throw new RangeError(`页码超出范围（共 ${doc.numPages} 页）`);
  const page = await doc.getPage(pageNumber);
  const base = page.getViewport({ scale: 1 });
  const crop = options.cropNormalized;
  const cx = crop ? clamp01(crop.x) : 0;
  const cy = crop ? clamp01(crop.y) : 0;
  const cw = crop ? Math.max(0.001, Math.min(1 - cx, clamp01(crop.width))) : 1;
  const ch = crop ? Math.max(0.001, Math.min(1 - cy, clamp01(crop.height))) : 1;
  const regionLong = Math.max(cw * base.width, ch * base.height);
  const scale = Math.min(MAX_RENDER_SCALE, (options.maxLongSide ?? DEFAULT_LONG_SIDE) / Math.max(1, regionLong));
  const viewport = page.getViewport({ scale });
  const width = Math.max(1, Math.round(cw * viewport.width));
  const height = Math.max(1, Math.round(ch * viewport.height));
  const canvas = makeCanvas(width, height);
  const context = canvas.getContext('2d') as CanvasRenderingContext2D | null;
  if (!context) throw new PdfRenderUnavailableError();
  // White paper under transparent PDFs.
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, width, height);
  const transform = [1, 0, 0, 1, -cx * viewport.width, -cy * viewport.height];
  await page.render({ canvas: null, canvasContext: context, viewport, transform }).promise;
  page.cleanup();
  return { base64: await canvasPngBase64(canvas), width, height };
}

/**
 * 「清除 PDF 页面渲染缓存」: deletes the rendered pages, in memory and in IndexedDB, and closes the
 * documents nobody uses. A document in use stays open. Returns how many pictures there were.
 */
export async function clearPdfRenderCache(): Promise<number> {
  const pictures = new Set<IDBValidKey>(pngMemory.keys());
  pngMemory.clear();
  await Promise.all([...documents].filter(([, entry]) => entry.uses === 0).map(([key, entry]) => destroyDocument(key, entry)));
  if (typeof indexedDB !== 'undefined') {
    const db = await openSuminkDb();
    const tx = db.transaction(PDF_RENDERS_STORE, 'readwrite');
    const done = idbTransactionDone(tx);
    const store = tx.objectStore(PDF_RENDERS_STORE);
    for (const key of await idbRequest(store.getAllKeys())) pictures.add(key);
    store.clear();
    await done;
  }
  return pictures.size;
}

/** @internal Test hook: forget every cached document, metadata and PNG. */
export async function resetPdfCachesForTests(): Promise<void> {
  pngMemory.clear();
  metadataCache.clear();
  await Promise.all([...documents].map(([key, entry]) => destroyDocument(key, entry)));
}
