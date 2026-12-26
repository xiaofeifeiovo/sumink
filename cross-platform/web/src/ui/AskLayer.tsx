/**
 * 局部提问 on the canvas: a DOM layer above the three canvases (never repaints them) holding
 *
 *  - one lavender frame per visible ask — a comet flowing at constant speed around the rounded
 *    rectangle while the answer is being written (arc-length driven by `roundedRectPerimeter`, so
 *    the speed is the same on every side and every frame size), a quiet frame with 「回答」 when it is
 *    ready, a grey dashed frame frozen at `lastCompleteBounds` when its ink changed, a dashed
 *    red-lavender one when it failed;
 *  - the selection capsule `[ ✦ 提问 | Σ 转 LaTeX | 🗑 ]` under the lasso selection.
 *
 * Positions follow the canvas through CSS variables written on every viewport change (no React
 * render while panning); only zoom re-renders (frame sizes in screen px).
 */
import { useEffect, useMemo, useReducer, useRef } from 'react';
import type { AskRecord, Rect } from '../wasm/contract';
import type { AiController } from '../ai/controller';
import { roundedRectPerimeter } from '../ai/render';
import { detailsButtonRect } from '../canvas/autoCheckOverlay';
import { selectionFrame } from '../canvas/renderer';
import { deriveAskGeometry } from '../model/board';
import { Change, type AppStore } from '../model/store';
import { rectsIntersect } from '../model/rect';
import { modKey } from './shortcuts';
import { copy } from './copy';
import { FormulaIcon, SparkIcon, TrashIcon } from './icons';
import { useAi, useAskManager, useStoreChanges } from './useAi';
import { forwardWheel, isPalmWhileWriting, useViewportVars, useZoom } from './viewportVars';

/** Gap between the ink and the frame (screen px). */
const FRAME_PAD = 6;
const FRAME_RADIUS = 9;
/** Comet speed along the frame (screen px per second). */
const COMET_SPEED = 230;
/** Estimated width of the badge row (screen px), for the 详情 collision test. */
const BADGE_WIDTH = 120;

export type AskVisual = 'thinking' | 'ready' | 'stale' | 'error';

export interface AskFrameView {
  ask: AskRecord;
  visual: AskVisual;
  bounds: Rect;
}

/** What the canvas shows for an ask (null = nothing: dismissed / orphaned). */
export function askVisual(ask: AskRecord, busy: boolean, geometryState: 'fresh' | 'stale' | 'orphaned'): AskVisual | null {
  if (geometryState === 'orphaned') return null;
  if (busy || ask.status === 'pending') return 'thinking';
  if (geometryState === 'stale') return 'stale';
  if (ask.status === 'error' || ask.status === 'interrupted') return 'error';
  return 'ready';
}

export interface AskLayerProps {
  ai: AiController;
  store: AppStore;
  /** ✦ 提问 in the capsule: open the composer on the selection. */
  onAsk: () => void;
  /** The ask briefly pulsing after 问答记录 → 定位. */
  flashAskId?: string | null;
}

export function AskLayer({ ai, store, onAsk, flashAskId = null }: AskLayerProps) {
  const ref = useRef<HTMLDivElement>(null);
  useViewportVars(store, ref);
  const scale = useZoom(store);
  useStoreChanges(store, Change.asks | Change.board | Change.autoCheck);
  useAi(ai);
  const manager = useAskManager(ai);

  const frames = useMemo(() => {
    const out: AskFrameView[] = [];
    for (const ask of store.asks) {
      if (ask.dismissed && ask.id !== flashAskId) continue;
      const geometry = deriveAskGeometry(store.board, ask);
      const visual = askVisual(ask, manager.runningAskIds.includes(ask.id) || manager.queuedAskIds.includes(ask.id), geometry.state);
      if (!visual || !geometry.bounds) continue;
      out.push({ ask, visual, bounds: geometry.bounds });
    }
    return out;
    // `store.asks` / `store.board` are replaced on every change (identity is the revision).
  }, [store.asks, store.board, manager, flashAskId]); // eslint-disable-line react-hooks/exhaustive-deps

  // 详情 buttons of 自动检查 boxes (canvas units) the badges must not cover.
  const detailButtons = ai.marks.flatMap((m) => {
    const r = detailsButtonRect(m, scale);
    return r ? [r] : [];
  });

  return (
    <div ref={ref} className="ask-layer" onWheel={forwardWheel}>
      {frames.map((f) => (
        <AskFrame
          key={f.ask.id}
          view={f}
          scale={scale}
          flashing={f.ask.id === flashAskId}
          open={manager.openAskId === f.ask.id}
          detailButtons={detailButtons}
          onOpen={() => ai.askManager.setOpenAsk(f.ask.id)}
          onReask={() => {
            if (ai.askConfigured) ai.askManager.reask(f.ask.id);
            else ai.openSettings({ section: 'ai-modules', module: 'ask' });
          }}
        />
      ))}
      <SelectionCapsule ai={ai} store={store} onAsk={onAsk} />
    </div>
  );
}

function prefersReducedMotion(): boolean {
  try {
    return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

function AskFrame({
  view,
  scale,
  flashing,
  open,
  detailButtons,
  onOpen,
  onReask,
}: {
  view: AskFrameView;
  scale: number;
  flashing: boolean;
  open: boolean;
  detailButtons: Rect[];
  onOpen: () => void;
  onReask: () => void;
}) {
  const { ask, visual, bounds } = view;
  const svgRef = useRef<SVGSVGElement>(null);
  const w = Math.max(8, bounds.width * scale + 2 * FRAME_PAD);
  const h = Math.max(8, bounds.height * scale + 2 * FRAME_PAD);
  const inset = 1.25;
  const rw = Math.max(1, w - 2 * inset);
  const rh = Math.max(1, h - 2 * inset);
  const perimeter = roundedRectPerimeter(rw, rh, FRAME_RADIUS);
  const thinking = visual === 'thinking';

  // Comet + 2 fading trails, all heads at the same point, moving at COMET_SPEED px/s.
  const head = Math.min(96, Math.max(28, perimeter * 0.16));
  const comets = [
    { length: head, opacity: 0.95, width: 2.4 },
    { length: Math.min(perimeter * 0.45, head * 1.9), opacity: 0.42, width: 2.4 },
    { length: Math.min(perimeter * 0.7, head * 3), opacity: 0.16, width: 2.4 },
  ];

  useEffect(() => {
    const svg = svgRef.current;
    if (!thinking || !svg || prefersReducedMotion()) return;
    const duration = Math.min(12000, Math.max(1400, (perimeter / COMET_SPEED) * 1000));
    const now = typeof performance !== 'undefined' ? performance.now() : 0;
    const animations: Animation[] = [];
    svg.querySelectorAll<SVGRectElement>('.ask-frame__comet').forEach((el, i) => {
      if (typeof el.animate !== 'function') return;
      const start = comets[i].length - comets[0].length;
      const anim = el.animate([{ strokeDashoffset: `${start}` }, { strokeDashoffset: `${start - perimeter}` }], { duration, iterations: Infinity, easing: 'linear' });
      // Same phase for every frame (and roughly kept across zoom steps).
      anim.currentTime = now % duration;
      animations.push(anim);
    });
    return () => animations.forEach((a) => a.cancel());
    // comets derive from perimeter.
  }, [thinking, perimeter]); // eslint-disable-line react-hooks/exhaustive-deps

  // Badge row: right-aligned under the frame; moved left of a 自动检查 「详情」 button it would cover.
  const badgeTop = bounds.y + bounds.height + FRAME_PAD / scale;
  const badgeRight = bounds.x + bounds.width + FRAME_PAD / scale;
  const badgeRect: Rect = { x: badgeRight - BADGE_WIDTH / scale, y: badgeTop, width: BADGE_WIDTH / scale, height: 30 / scale };
  const blocker = detailButtons.find((r) => rectsIntersect(r, badgeRect));
  const right = blocker ? blocker.x - 6 / scale : badgeRight;

  const unread = ask.unread === true && visual !== 'thinking';
  const badges = (() => {
    switch (visual) {
      case 'thinking':
        return (
          <button type="button" className="ask-badge ask-badge--thinking" onClick={onOpen}>
            <span className="ask-badge__spinner" aria-hidden="true" />
            {copy.ask.badge.pending}
          </button>
        );
      case 'ready':
        return (
          <button type="button" className="ask-badge" onClick={onOpen} aria-label={unread ? `${copy.ask.badge.answer}（未读）` : copy.ask.badge.answer}>
            <SparkIcon size={13} />
            {copy.ask.badge.answer}
            {unread && <span className="ask-badge__dot" aria-hidden="true" />}
          </button>
        );
      case 'stale':
        return (
          <>
            <button type="button" className="ask-badge ask-badge--muted" onClick={onOpen}>
              {copy.ask.badge.stale}
              {unread && <span className="ask-badge__dot" aria-hidden="true" />}
            </button>
            <button type="button" className="ask-badge ask-badge--action" onClick={onReask}>
              {copy.ask.popover.reaskButton}
            </button>
          </>
        );
      case 'error':
        return (
          <>
            <button type="button" className="ask-badge ask-badge--error" onClick={onOpen}>
              {ask.status === 'interrupted' ? copy.ask.badge.interrupted : copy.ask.history.errorTag}
            </button>
            <button type="button" className="ask-badge ask-badge--action" onClick={onReask}>
              {copy.ask.badge.retry}
            </button>
          </>
        );
    }
  })();

  return (
    <>
      <div
        className={`ask-frame ask-frame--${visual}${flashing ? ' ask-frame--flash' : ''}${open ? ' is-open' : ''}`}
        style={{ ['--x' as string]: bounds.x, ['--y' as string]: bounds.y, width: w, height: h }}
        aria-hidden="true"
      >
        <svg ref={svgRef} className="ask-frame__svg" width={w} height={h} viewBox={`0 0 ${w} ${h}`}>
          <rect className="ask-frame__base" x={inset} y={inset} width={rw} height={rh} rx={FRAME_RADIUS} ry={FRAME_RADIUS} />
          {thinking &&
            comets.map((c, i) => (
              <rect
                key={i}
                className="ask-frame__comet"
                x={inset}
                y={inset}
                width={rw}
                height={rh}
                rx={FRAME_RADIUS}
                ry={FRAME_RADIUS}
                style={{
                  strokeDasharray: `${c.length} ${Math.max(0, perimeter - c.length)}`,
                  strokeDashoffset: c.length - comets[0].length,
                  strokeOpacity: c.opacity,
                  strokeWidth: c.width,
                }}
              />
            ))}
        </svg>
      </div>
      <div
        className="ask-badges"
        style={{ ['--x' as string]: right, ['--y' as string]: badgeTop }}
        onPointerDown={(e) => e.stopPropagation()}
      >
        {badges}
      </div>
    </>
  );
}

// MARK: - Selection capsule

/** Where the capsule goes (layer px): under the selection's bottom-right, flipped above near the bottom edge. */
function capsulePlacement(store: AppStore): { left: number; top: number; above: boolean } | null {
  if (store.selection.size === 0) return null;
  const scale = store.viewport.scale;
  const frame = selectionFrame(store.board, store.selection, scale);
  if (!frame) return null;
  const tl = store.canvasToScreen({ x: frame.x, y: frame.y });
  const br = store.canvasToScreen({ x: frame.x + frame.width, y: frame.y + frame.height });
  const v = store.viewport;
  const height = 44;
  const width = 236;
  const gap = 12;
  // Leave room for the bottom status bar / phone toolbar.
  const above = br.y + gap + height > v.height - 72 && tl.y - gap - height > 8;
  const left = Math.min(v.width - 8, Math.max(width + 8, br.x));
  const top = above ? tl.y - gap : Math.min(br.y + gap, v.height - height - 8);
  if (br.x < -width || tl.x > v.width + width || br.y < -200 || tl.y > v.height + 200) return null;
  return { left, top, above };
}

function SelectionCapsule({ ai, store, onAsk }: { ai: AiController; store: AppStore; onAsk: () => void }) {
  const [, bump] = useReducer((n: number) => n + 1, 0);
  const shownRef = useRef(false);
  const palmRef = useRef(false);
  useEffect(
    () =>
      store.subscribe((changes) => {
        if (!(changes & (Change.selection | Change.board | Change.viewport | Change.tool | Change.world))) return;
        // Pans re-render only while a selection is shown.
        if (store.selection.size > 0 || shownRef.current) bump();
      }),
    [store],
  );
  const place = capsulePlacement(store);
  shownRef.current = place !== null;
  if (!place) return null;

  const guard = (fn: () => void) => ({
    onPointerDown: (e: React.PointerEvent) => {
      e.stopPropagation();
      // Keep focus where it was (no focus ring flash on the canvas).
      e.preventDefault();
    },
    onClick: (e: React.MouseEvent) => {
      e.stopPropagation();
      fn();
    },
  });

  return (
    <div
      className={`selection-capsule glass${place.above ? ' selection-capsule--above' : ''}`}
      style={{ left: place.left, top: place.top }}
      role="toolbar"
      aria-label={copy.ask.capsule.ask}
      onPointerDownCapture={(e) => {
        palmRef.current = isPalmWhileWriting(e, store);
        if (palmRef.current) {
          e.preventDefault();
          e.stopPropagation();
        }
      }}
      onClickCapture={(e) => {
        if (!palmRef.current) return;
        palmRef.current = false;
        e.preventDefault();
        e.stopPropagation();
      }}
    >
      <button type="button" className="selection-capsule__button" title={copy.ask.capsule.askTitle(`Q / ${modKey('K')}`)} {...guard(onAsk)}>
        <SparkIcon size={16} />
        {copy.ask.capsule.ask}
      </button>
      <span className="selection-capsule__divider" aria-hidden="true" />
      <button
        type="button"
        className="selection-capsule__button"
        title={copy.ask.capsule.latexTitle(modKey('L', true))}
        {...guard(() => void ai.convertSelectionLatex())}
      >
        <FormulaIcon size={16} />
        {copy.ask.capsule.toLatex}
      </button>
      <span className="selection-capsule__divider" aria-hidden="true" />
      <button
        type="button"
        className="selection-capsule__button selection-capsule__button--icon"
        aria-label={copy.ask.capsule.delete}
        title={copy.ask.capsule.delete}
        {...guard(() => store.deleteSelection())}
      >
        <TrashIcon size={17} />
      </button>
    </div>
  );
}
