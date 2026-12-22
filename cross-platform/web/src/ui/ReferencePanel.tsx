/**
 * Read-only reference reader of the split view (left by default, swappable to the right, a sliding
 * drawer on narrow screens). Toolbar: file switcher, outline, search, PDF zoom & paging, 框选插图,
 * dock side, collapse. PDFs render lazily with `pdfjs-dist` (local worker, sharp on HiDPI); MD is
 * typeset safely (`markdown-it`, raw HTML off) with native MathML; TXT keeps its line breaks.
 * The page / passage in view is the L1 focus of 局部提问 (`ai.setReferenceActiveView`).
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import type { AiController } from '../ai/controller';
import type { ReferenceBytes, ReferenceOutlineEntry, ReferenceRuntimeItem, ReferenceSearchHit, ReferenceSnapshot } from '../ai/referenceStore';
import type { AppStore } from '../model/store';
import { acquirePdfDocument, renderPdfPagePng, renderPdfPageToCanvas, type PdfLease } from '../ai/pdfLoader';
import { copy } from './copy';
import {
  ChevronLeftIcon,
  ChevronRightIcon,
  CloseIcon,
  CropIcon,
  FitIcon,
  FolderIcon,
  ListIcon,
  LocateIcon,
  MinusIcon,
  OpenIcon,
  PlusIcon,
  SearchIcon,
  SwapIcon,
  WarningIcon,
} from './icons';
import { isImeKeyEvent } from './keyboard';
import { renderMarkdownMath, renderPlainTextWithMath } from './markdownMath';
import { Popover } from './Popover';
import { ALLOW_ACCESS_LABEL, referenceIcon } from './ReferenceCapsule';

const P = copy.reference.panel;
const ZOOM_MIN = 0.4;
const ZOOM_MAX = 4;

export interface ReferencePanelProps {
  ai: AiController;
  store: AppStore;
  refs: ReferenceSnapshot;
  side: 'left' | 'right';
  narrow: boolean;
  width: number;
  onClose: () => void;
  onSwapSide: () => void;
  onDropFiles: (files: File[]) => void;
}

/** `L12` ↔ line 12 (Markdown / text reader anchors). */
export const lineAnchor = (line: number) => `L${line}`;
export const anchorLine = (anchor: string | undefined): number | null => {
  const m = anchor ? /^L(\d+)$/.exec(anchor) : null;
  return m ? Number(m[1]) : null;
};

export function ReferencePanel({ ai, store, refs, side, narrow, width, onClose, onSwapSide, onDropFiles }: ReferencePanelProps) {
  const items = refs.items;
  const active = items.find((i) => i.id === refs.activeRefId) ?? items[0] ?? null;
  const [zoom, setZoom] = useState<'fit' | number>('fit');
  const [clipMode, setClipMode] = useState(false);
  const [pageCount, setPageCount] = useState<number | null>(null);
  const [effectiveScale, setEffectiveScale] = useState(1);
  const [outlineOpen, setOutlineOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<ReferenceSearchHit[] | null>(null);
  const [highlightLine, setHighlightLine] = useState<number | null>(null);
  const outlineAnchor = useRef<HTMLButtonElement>(null);
  const searchAnchor = useRef<HTMLFormElement>(null);
  const [dropping, setDropping] = useState(false);

  // Keep a valid reader focus (the first file when nothing / something removed is active).
  useEffect(() => {
    if (active && refs.activeRefId !== active.id) ai.setReferenceActiveView(active.id, active.kind === 'pdf' ? 1 : undefined);
  }, [ai, active, refs.activeRefId]);

  useEffect(() => {
    setClipMode(false);
    setHits(null);
    setHighlightLine(null);
    setPageCount(active?.pageCount ?? null);
  }, [active?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const page = active && active.kind === 'pdf' ? Math.max(1, refs.activeRefId === active.id ? refs.activePage ?? 1 : 1) : 1;
  const total = pageCount ?? active?.pageCount ?? null;
  const goPage = useCallback(
    (n: number) => {
      if (!active) return;
      const max = total ?? n;
      ai.setReferenceActiveView(active.id, Math.min(Math.max(1, n), Math.max(1, max)));
    },
    [ai, active, total],
  );
  const goLine = useCallback(
    (line: number) => {
      if (!active) return;
      ai.setReferenceActiveView(active.id, undefined, lineAnchor(line));
      setHighlightLine(line);
    },
    [ai, active],
  );
  const jump = (entry: { page?: number; line?: number }) => {
    if (entry.page != null) goPage(entry.page);
    else if (entry.line != null) goLine(entry.line);
  };

  const runSearch = async () => {
    const q = query.trim();
    if (!active || !q) {
      setHits(null);
      return;
    }
    try {
      setHits(await ai.referenceStore.searchText(q, active.id));
    } catch {
      setHits([]);
    }
  };

  const outline: ReferenceOutlineEntry[] = active?.outline ?? [];
  const broken = active && (active.missing || active.needsAuthorization);
  const isPdf = active?.kind === 'pdf' && !broken;

  return (
    <aside
      className={`reference-panel reference-panel--${side}${narrow ? ' reference-panel--drawer' : ''}${dropping ? ' is-dropping' : ''}`}
      style={narrow ? undefined : { width }}
      aria-label={P.title}
      onDragOver={(e) => {
        if (!Array.from(e.dataTransfer.types).includes('Files')) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
        setDropping(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropping(false);
      }}
      onDrop={(e) => {
        if (!Array.from(e.dataTransfer.types).includes('Files')) return;
        e.preventDefault();
        setDropping(false);
        const files = Array.from(e.dataTransfer.files);
        if (files.length) onDropFiles(files);
      }}
    >
      <header className="reference-panel__toolbar">
        <div className="reference-panel__row">
          {items.length > 0 ? (
            <select
              className="field reference-panel__select"
              value={active?.id ?? ''}
              aria-label={P.title}
              onChange={(e) => {
                const next = items.find((i) => i.id === e.target.value);
                if (next) ai.setReferenceActiveView(next.id, next.kind === 'pdf' ? 1 : undefined);
              }}
            >
              {items.map((i) => (
                <option key={i.id} value={i.id}>
                  {i.relativePath && i.relativePath !== i.name ? i.relativePath : i.name}
                </option>
              ))}
            </select>
          ) : (
            <span className="reference-panel__title">{P.title}</span>
          )}
          <button
            ref={outlineAnchor}
            type="button"
            className={`icon-button${outlineOpen ? ' is-active' : ''}`}
            aria-label={P.outlineHeading}
            title={P.outlineHeading}
            disabled={!active || !!broken}
            onClick={() => setOutlineOpen((v) => !v)}
          >
            <ListIcon size={17} />
          </button>
          <button type="button" className="icon-button" aria-label={P.switchSide} title={P.switchSide} onClick={onSwapSide} hidden={narrow}>
            <SwapIcon size={17} />
          </button>
          <button type="button" className="icon-button" aria-label={P.collapse} title={P.collapse} onClick={onClose}>
            <CloseIcon size={17} />
          </button>
        </div>
        {active && !broken && (
          <div className="reference-panel__row">
            <form
              ref={searchAnchor}
              className={`reference-panel__search${hits && hits.length === 0 ? ' is-empty' : ''}`}
              onSubmit={(e) => {
                e.preventDefault();
                void runSearch();
              }}
            >
              <SearchIcon size={15} />
              <input
                className="field"
                type="search"
                value={query}
                placeholder={P.searchPlaceholder}
                aria-label={P.searchPlaceholder}
                enterKeyHint="search"
                onChange={(e) => {
                  setQuery(e.target.value);
                  if (!e.target.value.trim()) setHits(null);
                }}
              />
            </form>
            {isPdf && (
              <>
                <div className="reference-panel__group" role="group" aria-label={P.fitWidth}>
                  <button
                    type="button"
                    className="icon-button"
                    aria-label={P.zoomOut}
                    title={P.zoomOut}
                    onClick={() => setZoom(Math.max(ZOOM_MIN, Math.round(effectiveScale * 0.8 * 100) / 100))}
                  >
                    <MinusIcon size={16} />
                  </button>
                  <button type="button" className={`icon-button${zoom === 'fit' ? ' is-active' : ''}`} aria-label={P.fitWidth} title={P.fitWidth} onClick={() => setZoom('fit')}>
                    <FitIcon size={16} />
                  </button>
                  <button
                    type="button"
                    className="icon-button"
                    aria-label={P.zoomIn}
                    title={P.zoomIn}
                    onClick={() => setZoom(Math.min(ZOOM_MAX, Math.round(effectiveScale * 1.25 * 100) / 100))}
                  >
                    <PlusIcon size={16} />
                  </button>
                </div>
                <button
                  type="button"
                  className={`button button--small reference-panel__clip${clipMode ? ' is-active' : ''}`}
                  aria-pressed={clipMode}
                  title={clipMode ? P.clipModeExit : P.clipHint}
                  onClick={() => setClipMode((v) => !v)}
                >
                  <CropIcon size={15} />
                  {clipMode ? P.clipModeExit : P.clipMode}
                </button>
              </>
            )}
          </div>
        )}
        {isPdf && (
          <div className="reference-panel__row reference-panel__pager">
            <button type="button" className="icon-button" aria-label={P.prevPage} title={P.prevPage} disabled={page <= 1} onClick={() => goPage(page - 1)}>
              <ChevronLeftIcon size={17} />
            </button>
            <PageInput page={page} total={total} onPage={goPage} />
            <button
              type="button"
              className="icon-button"
              aria-label={P.nextPage}
              title={P.nextPage}
              disabled={total != null && page >= total}
              onClick={() => goPage(page + 1)}
            >
              <ChevronRightIcon size={17} />
            </button>
            <span className="reference-panel__focus" title={P.activeAnchorHint}>
              <LocateIcon size={13} />
            </span>
          </div>
        )}
        {clipMode && <p className="reference-panel__hint">{P.clipHint}</p>}
      </header>

      <Popover anchor={outlineAnchor} open={outlineOpen} onClose={() => setOutlineOpen(false)} label={P.outlineHeading} align="start" className="popover--menu reference-outline">
        <div className="menu" role="menu">
          <div className="menu__heading">{P.outlineHeading}</div>
          {outline.length === 0 ? (
            <div className="menu__info">{P.noOutline}</div>
          ) : (
            outline.map((o, i) => (
              <button
                key={`${i}:${o.title}`}
                type="button"
                role="menuitem"
                className="menu__item reference-outline__item"
                style={{ paddingLeft: 10 + Math.min(4, o.level ?? 0) * 14 }}
                onClick={() => {
                  setOutlineOpen(false);
                  jump(o);
                }}
              >
                <span className="menu__label">{o.title}</span>
                {o.page != null && <kbd className="menu__shortcut">{o.page}</kbd>}
              </button>
            ))
          )}
        </div>
      </Popover>

      <Popover anchor={searchAnchor} open={!!hits && hits.length > 0} onClose={() => setHits(null)} label={P.searchPlaceholder} align="start" className="popover--menu reference-search">
        <div className="menu" role="menu">
          {hits?.map((hit, i) => (
            <button
              key={`${hit.offset}:${i}`}
              type="button"
              role="menuitem"
              className="menu__item reference-search__hit"
              onClick={() => {
                setHits(null);
                jump(hit);
              }}
            >
              <span className="menu__label">
                {hit.snippet}
                {hit.page != null && <span className="menu__hint">{P.pageLabel(hit.page, total ?? hit.page)}</span>}
              </span>
            </button>
          ))}
        </div>
      </Popover>

      <div className="reference-panel__content">
        {!active ? (
          <EmptyPanel ai={ai} />
        ) : broken ? (
          <BrokenItem ai={ai} item={active} />
        ) : active.kind === 'pdf' ? (
          <PdfView
            key={active.id}
            ai={ai}
            store={store}
            item={active}
            page={page}
            zoom={zoom}
            clipMode={clipMode}
            onClipDone={() => setClipMode(false)}
            onPageCount={setPageCount}
            onScale={setEffectiveScale}
            onPage={goPage}
          />
        ) : (
          <TextView key={active.id} ai={ai} item={active} anchor={refs.activeRefId === active.id ? refs.activeAnchor : undefined} highlightLine={highlightLine} />
        )}
      </div>
    </aside>
  );
}

function PageInput({ page, total, onPage }: { page: number; total: number | null; onPage: (n: number) => void }) {
  const [draft, setDraft] = useState(String(page));
  useEffect(() => setDraft(String(page)), [page]);
  return (
    <label className="reference-panel__page" title={P.pageLabel(page, total ?? page)}>
      <input
        className="field reference-panel__page-input"
        inputMode="numeric"
        value={draft}
        aria-label={P.pageLabel(page, total ?? page)}
        onChange={(e) => setDraft(e.target.value.replace(/[^\d]/g, ''))}
        onBlur={() => setDraft(String(page))}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !isImeKeyEvent(e.nativeEvent)) {
            const n = Number(draft);
            if (n > 0) onPage(n);
            (e.target as HTMLInputElement).blur();
          }
        }}
      />
      <span>{total != null ? `/ ${total}` : ''}</span>
    </label>
  );
}

function EmptyPanel({ ai }: { ai: AiController }) {
  const R = copy.reference.popover;
  return (
    <div className="reference-panel__empty">
      <p>{R.empty}</p>
      <button type="button" className="button" onClick={() => void ai.attachReferenceFiles()}>
        <OpenIcon size={16} />
        {R.addFiles}
      </button>
      <button type="button" className="button button--quiet" onClick={() => void ai.attachReferenceFolder()}>
        <FolderIcon size={16} />
        {R.addFolder}
      </button>
      <p className="reference-panel__hint">{R.dropHint}</p>
    </div>
  );
}

function BrokenItem({ ai, item }: { ai: AiController; item: ReferenceRuntimeItem }) {
  const R = copy.reference.popover;
  return (
    <div className="reference-panel__empty reference-panel__missing">
      <WarningIcon size={22} />
      <p>{copy.reference.chip.missingTitle(item.name)}</p>
      {item.loadError && <p className="reference-panel__hint">{item.loadError}</p>}
      <div className="reference-panel__missing-actions">
        {item.needsAuthorization && !item.missing && (
          <button type="button" className="button button--primary" onClick={() => ai.referenceStore.grantAccess(item.id)}>
            {ALLOW_ACCESS_LABEL}
          </button>
        )}
        <button type="button" className="button" onClick={() => void ai.relocateReferenceItem(item.id)}>
          <LocateIcon size={16} />
          {R.relocate}
        </button>
      </div>
    </div>
  );
}

function Loading() {
  return (
    <div className="reference-panel__loading" role="status">
      <span className="spinner" aria-hidden="true" />
      {P.loading}
    </div>
  );
}

function ErrorNote({ message }: { message: string }) {
  return (
    <p className="ask-notice ask-notice--error reference-panel__error" role="alert">
      <WarningIcon size={15} />
      {message}
    </p>
  );
}

// MARK: - PDF

type ClipDrag = { pointerId: number; x0: number; y0: number; x1: number; y1: number };

function PdfView({
  ai,
  store,
  item,
  page,
  zoom,
  clipMode,
  onClipDone,
  onPageCount,
  onScale,
  onPage,
}: {
  ai: AiController;
  store: AppStore;
  item: ReferenceRuntimeItem;
  page: number;
  zoom: 'fit' | number;
  clipMode: boolean;
  onClipDone: () => void;
  onPageCount: (n: number) => void;
  onScale: (s: number) => void;
  onPage: (n: number) => void;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const sourceRef = useRef<ReferenceBytes | null>(null);
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [containerWidth, setContainerWidth] = useState(0);
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  const [clip, setClip] = useState<ClipDrag | null>(null);
  const [clipping, setClipping] = useState(false);

  // Load the document once per file version (bytes from the desktop path or the browser's copy);
  // the lease keeps it open while it is shown.
  useEffect(() => {
    let alive = true;
    let lease: PdfLease | null = null;
    sourceRef.current = null;
    setDoc(null);
    setError(null);
    (async () => {
      try {
        const source = await ai.referenceStore.loadBytes(item.id);
        if (!alive) return;
        const opened = await acquirePdfDocument(source.bytes, source.key);
        if (!alive) return opened.release();
        lease = opened;
        sourceRef.current = source;
        setDoc(opened.doc);
        onPageCount(opened.doc.numPages);
        // Outline / page texts for search and L0 (background).
        void ai.referenceStore.ensureLoaded(item.id).catch(() => undefined);
      } catch (e) {
        if (alive) setError(copy.reference.toasts.readFailed(item.name, String(e instanceof Error ? e.message : e).split('\n')[0]));
      }
    })();
    return () => {
      alive = false;
      lease?.release();
    };
  }, [ai, item.id, item.sha256]); // eslint-disable-line react-hooks/exhaustive-deps

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => setContainerWidth(el.clientWidth));
    observer.observe(el);
    setContainerWidth(el.clientWidth);
    return () => observer.disconnect();
  }, []);

  // Render the current page (a newer page / zoom cancels the running render).
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!doc || !canvas || containerWidth <= 0) return;
    const controller = new AbortController();
    (async () => {
      try {
        const n = Math.min(Math.max(1, page), doc.numPages);
        const pdfPage = await doc.getPage(n);
        const base = pdfPage.getViewport({ scale: 1 }).width;
        const fit = Math.max(ZOOM_MIN, (containerWidth - 24) / base);
        const scale = zoom === 'fit' ? fit : zoom;
        onScale(scale);
        if (controller.signal.aborted) return;
        const result = await renderPdfPageToCanvas(doc, n, canvas, scale, controller.signal);
        if (!controller.signal.aborted) setSize(result);
      } catch (e) {
        if (!controller.signal.aborted && !(e instanceof Error && /cancel/i.test(e.name + e.message))) {
          setError(copy.reference.toasts.readFailed(item.name, String(e instanceof Error ? e.message : e).split('\n')[0]));
        }
      }
    })();
    return () => controller.abort();
  }, [doc, page, zoom, containerWidth]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: 0 });
  }, [page]);

  const clipRect = clip
    ? { left: Math.min(clip.x0, clip.x1), top: Math.min(clip.y0, clip.y1), width: Math.abs(clip.x1 - clip.x0), height: Math.abs(clip.y1 - clip.y0) }
    : null;

  const finishClip = async (drag: ClipDrag) => {
    const source = sourceRef.current;
    if (!size || !source) return;
    const r = {
      x: Math.min(drag.x0, drag.x1) / size.width,
      y: Math.min(drag.y0, drag.y1) / size.height,
      width: Math.abs(drag.x1 - drag.x0) / size.width,
      height: Math.abs(drag.y1 - drag.y0) / size.height,
    };
    if (r.width * size.width < 8 || r.height * size.height < 8) return;
    setClipping(true);
    try {
      const png = await renderPdfPagePng(source.bytes, source.key, page, { cropNormalized: r, maxLongSide: 2000 });
      // Inserted at the size it had on screen (canvas units), in the middle of the view.
      const width = r.width * size.width;
      const height = r.height * size.height;
      const count = store.insertImages([{ dataBase64: png.base64, width, height }]);
      if (count > 0) {
        store.toast(P.insertedClip, 'success');
        onClipDone();
      }
    } catch (e) {
      store.toast(copy.reference.toasts.readFailed(item.name, String(e instanceof Error ? e.message : e).split('\n')[0]), 'error');
    } finally {
      setClipping(false);
    }
  };

  return (
    <div
      ref={scrollRef}
      className="reference-pdf"
      onKeyDown={(e) => {
        if (e.key === 'ArrowLeft' || e.key === 'PageUp') onPage(page - 1);
        if (e.key === 'ArrowRight' || e.key === 'PageDown') onPage(page + 1);
      }}
      tabIndex={0}
    >
      {error && <ErrorNote message={error} />}
      {!doc && !error && <Loading />}
      <div className={`reference-pdf__page${clipMode ? ' is-clipping' : ''}`} style={size ? { width: size.width, height: size.height } : undefined} hidden={!doc}>
        <canvas ref={canvasRef} className="reference-pdf__canvas" />
        {clipMode && (
          <div
            className="reference-pdf__clip-layer"
            onPointerDown={(e) => {
              if (clipping) return;
              e.preventDefault();
              const box = e.currentTarget.getBoundingClientRect();
              const x = e.clientX - box.left;
              const y = e.clientY - box.top;
              try {
                e.currentTarget.setPointerCapture(e.pointerId);
              } catch {
                // ignore
              }
              setClip({ pointerId: e.pointerId, x0: x, y0: y, x1: x, y1: y });
            }}
            onPointerMove={(e) => {
              if (!clip || clip.pointerId !== e.pointerId) return;
              const box = e.currentTarget.getBoundingClientRect();
              setClip({ ...clip, x1: Math.min(box.width, Math.max(0, e.clientX - box.left)), y1: Math.min(box.height, Math.max(0, e.clientY - box.top)) });
            }}
            onPointerUp={(e) => {
              if (!clip || clip.pointerId !== e.pointerId) return;
              const done = clip;
              setClip(null);
              void finishClip(done);
            }}
            onPointerCancel={() => setClip(null)}
          >
            {clipRect && <div className="reference-pdf__clip" style={clipRect} />}
            {clipping && <Loading />}
          </div>
        )}
      </div>
    </div>
  );
}

// MARK: - Markdown / text

function TextView({ ai, item, anchor, highlightLine }: { ai: AiController; item: ReferenceRuntimeItem; anchor: string | undefined; highlightLine: number | null }) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const lastAnchor = useRef<string | undefined>(undefined);
  const scrollTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    let alive = true;
    setText(null);
    setError(null);
    ai.referenceStore.loadText(item.id).then(
      (t) => alive && setText(t),
      (e) => alive && setError(copy.reference.toasts.readFailed(item.name, String(e instanceof Error ? e.message : e).split('\n')[0])),
    );
    return () => {
      alive = false;
    };
  }, [ai, item.id, item.name, item.sha256]);

  const html = useMemo(() => {
    if (text === null) return '';
    const engine = ai.store.engine;
    try {
      return item.kind === 'markdown'
        ? renderMarkdownMath(text, (latex, display) => engine.latexToMathMl(latex, display))
        : renderPlainTextWithMath(text, (t) => engine.renderLatexHtml(t));
    } catch {
      return '';
    }
  }, [ai, item.kind, text]);

  // Scroll to an anchor set from outside (outline, search, a citation), never to our own.
  useEffect(() => {
    const line = anchorLine(anchor);
    const root = scrollRef.current;
    if (!root || line === null || !html || anchor === lastAnchor.current) return;
    lastAnchor.current = anchor;
    const target = blockAtLine(root, line);
    if (target) root.scrollTo({ top: target.offsetTop - 12, behavior: 'smooth' });
  }, [anchor, html]);

  useEffect(() => {
    const root = scrollRef.current;
    if (!root || highlightLine === null) return;
    const target = blockAtLine(root, highlightLine);
    if (!target) return;
    target.classList.add('is-highlighted');
    const t = setTimeout(() => target.classList.remove('is-highlighted'), 1800);
    return () => clearTimeout(t);
  }, [highlightLine, html]);

  // The passage at the top of the view is the reader focus (debounced; no save storm).
  const onScroll = () => {
    if (scrollTimer.current) clearTimeout(scrollTimer.current);
    scrollTimer.current = setTimeout(() => {
      const root = scrollRef.current;
      if (!root) return;
      const blocks = root.querySelectorAll<HTMLElement>('[data-line]');
      let line: number | null = null;
      for (const b of blocks) {
        if (b.offsetTop + b.offsetHeight >= root.scrollTop + 8) {
          line = Number(b.dataset.line);
          break;
        }
      }
      if (line === null) return;
      const next = lineAnchor(line);
      if (next === lastAnchor.current) return;
      lastAnchor.current = next;
      ai.setReferenceActiveView(item.id, undefined, next);
    }, 400);
  };
  useEffect(() => () => {
    if (scrollTimer.current) clearTimeout(scrollTimer.current);
  }, []);

  return (
    <div ref={scrollRef} className={`reference-text reference-text--${item.kind}`} onScroll={onScroll}>
      <div className="reference-text__file">
        {referenceIcon(item, 15)}
        {item.name}
      </div>
      {error && <ErrorNote message={error} />}
      {text === null && !error && <Loading />}
      {text !== null && <div className="reference-text__body markdown-math" dangerouslySetInnerHTML={{ __html: html }} />}
    </div>
  );
}

/** The last block starting at or before `line`. */
function blockAtLine(root: HTMLElement, line: number): HTMLElement | null {
  let best: HTMLElement | null = null;
  let bestLine = -1;
  root.querySelectorAll<HTMLElement>('[data-line]').forEach((el) => {
    const l = Number(el.dataset.line);
    if (l <= line && l > bestLine) {
      best = el;
      bestLine = l;
    }
  });
  return best;
}
