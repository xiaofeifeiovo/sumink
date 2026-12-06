/**
 * Three stacked canvases, each repainted only when its content changes:
 *
 *  1. static  — white page, dot grid, pictures, resting ink (cached colour batches). A newly
 *               written stroke is filled on top of the existing pixels: no full redraw on pen-up.
 *  2. live    — only the stroke being written (`desynchronized` for low latency), painted
 *               synchronously from pointer events: finalised outline + provisional tail.
 *  3. overlay — selection, lasso / marquee, move / resize / insert-space previews, eraser ring,
 *               and the 显示分块 block & page visualisation.
 */
import type { InkEngineApi, InkPoint, Rect, ResizeCorner, StrokeRecord } from '../wasm/contract';
import { commandsToPath2D, type StrokePathCache } from '../wasm/path2d';
import type { AppStore } from '../model/store';
import { boundsOfIds, type Board } from '../model/board';
import { colorToCss } from '../model/color';
import { insetRect, intersection, offsetRect } from '../model/rect';
import { drawDotGrid, drawImage, drawImages, fillStrokes, fillStrokesWithColor, StrokeBatcher } from './draw';
import { drawLayoutOverlay } from './blocksOverlay';
import { drawAutoCheckOverlay } from './autoCheckOverlay';
import type { AiController } from '../ai/controller';
import type { ImageCache } from './imageCache';
import { staticExclusions, type DrawGesture, type InteractionState, type InsertSpaceGesture } from './interaction';

export const Layer = { static: 1, live: 2, overlay: 4, all: 7 } as const;

export const ACCENT = 'rgb(0 122 255)';
const ACCENT_FILL = 'rgb(0 122 255 / 0.06)';
const REMOVE_TINT = 'rgb(255 64 51 / 0.08)';
const ACCENT_TINT = 'rgb(0 122 255 / 0.08)';
export const HANDLE_SCREEN_SIZE = 9;
export const SELECTION_PAD_SCREEN = 6;
export const CORNERS: readonly ResizeCorner[] = ['topLeft', 'topRight', 'bottomLeft', 'bottomRight'];

export function cornerPoint(rect: Rect, corner: ResizeCorner): { x: number; y: number } {
  const left = corner === 'topLeft' || corner === 'bottomLeft';
  const top = corner === 'topLeft' || corner === 'topRight';
  return { x: left ? rect.x : rect.x + rect.width, y: top ? rect.y : rect.y + rect.height };
}

interface StaticKey {
  board: Board;
  x: number;
  y: number;
  scale: number;
  width: number;
  height: number;
  dpr: number;
  worldW: number;
  worldH: number;
  grid: boolean;
  exStrokes: ReadonlySet<string> | null;
  exImages: ReadonlySet<string> | null;
  imageEpoch: number;
}

export class CanvasRenderer {
  private readonly staticCtx: CanvasRenderingContext2D;
  private readonly liveCtx: CanvasRenderingContext2D;
  private readonly overlayCtx: CanvasRenderingContext2D;
  private readonly batcher: StrokeBatcher;
  private pending = 0;
  private raf = 0;
  private dpr = 1;
  private lastStatic: StaticKey | null = null;
  private imageEpoch = 0;
  private liveDirty = false;
  private disposed = false;

  constructor(
    private readonly canvases: { static: HTMLCanvasElement; live: HTMLCanvasElement; overlay: HTMLCanvasElement },
    private readonly store: AppStore,
    private readonly interaction: InteractionState,
    private readonly engine: InkEngineApi,
    private readonly images: ImageCache,
    private readonly paths: StrokePathCache,
    private readonly ai: AiController | null = null,
  ) {
    this.staticCtx = context(canvases.static, { alpha: true });
    // Low-latency path where supported (Chrome/Edge on desktop & Android, Safari ignores it).
    this.liveCtx = context(canvases.live, { alpha: true, desynchronized: true });
    this.overlayCtx = context(canvases.overlay, { alpha: true });
    this.batcher = new StrokeBatcher(paths);
    images.onDecoded = () => {
      this.imageEpoch += 1;
      this.invalidate(Layer.static | Layer.overlay);
    };
  }

  /** Matches backing stores to the stage size (CSS px) and device pixel ratio. */
  resize(width: number, height: number, dpr: number): void {
    this.dpr = Math.max(1, Math.min(dpr || 1, 3));
    for (const canvas of Object.values(this.canvases)) {
      const w = Math.max(1, Math.round(width * this.dpr));
      const h = Math.max(1, Math.round(height * this.dpr));
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
    }
    this.lastStatic = null;
    this.invalidate(Layer.all);
  }

  invalidate(layers: number): void {
    if (this.disposed) return;
    this.pending |= layers;
    if (!this.raf) this.raf = requestAnimationFrame(() => this.frame());
  }

  /** Paints the live stroke immediately (called from pointer handlers to skip a frame of latency). */
  drawLiveNow(): void {
    this.renderLive();
  }

  dispose(): void {
    this.disposed = true;
    if (this.raf) cancelAnimationFrame(this.raf);
    this.images.onDecoded = null;
  }

  private frame(): void {
    this.raf = 0;
    const layers = this.pending;
    this.pending = 0;
    if (layers & Layer.static) this.renderStatic();
    if (layers & Layer.live || this.liveDirty) this.renderLive();
    if (layers & Layer.overlay) this.renderOverlay();
  }

  /** Canvas → backing-store transform for the current viewport. */
  private worldTransform(ctx: CanvasRenderingContext2D): void {
    const v = this.store.viewport;
    const k = this.dpr * v.scale;
    ctx.setTransform(k, 0, 0, k, -v.x * k, -v.y * k);
  }

  // MARK: - Static layer

  private renderStatic(): void {
    const ctx = this.staticCtx;
    const store = this.store;
    const v = store.viewport;
    const board = store.board;
    const ex = staticExclusions(this.interaction.gesture, store.selection);
    const key: StaticKey = {
      board,
      x: v.x,
      y: v.y,
      scale: v.scale,
      width: v.width,
      height: v.height,
      dpr: this.dpr,
      worldW: store.world.width,
      worldH: store.world.height,
      grid: store.prefs.showDotGrid,
      exStrokes: ex.strokes,
      exImages: ex.images,
      imageEpoch: this.imageEpoch,
    };
    const visible = store.visibleRect();
    const appended = this.appendedStrokes(this.lastStatic, key);
    this.lastStatic = key;

    if (appended) {
      // Pen-up fast path: the new stroke is the topmost item, so painting it over the cached
      // pixels is exactly what a full redraw would produce.
      this.worldTransform(ctx);
      fillStrokes(ctx, appended, this.paths, visible, ex.strokes);
      return;
    }

    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
    this.worldTransform(ctx);
    const page = intersection(visible, { x: 0, y: 0, width: store.world.width, height: store.world.height });
    if (!page) return;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(page.x, page.y, page.width, page.height);
    if (store.prefs.showDotGrid) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(page.x, page.y, page.width, page.height);
      ctx.clip();
      drawDotGrid(ctx, page, v.scale);
      ctx.restore();
    }
    drawImages(ctx, board.images, this.images, visible, ex.images);
    this.batcher.draw(ctx, board.strokes, ex.strokes, visible);
  }

  /** Strokes appended since `prev` when nothing else that affects the static layer changed. */
  private appendedStrokes(prev: StaticKey | null, next: StaticKey): StrokeRecord[] | null {
    if (!prev) return null;
    const a = prev.board;
    const b = next.board;
    if (
      a === b ||
      a.images !== b.images ||
      prev.x !== next.x || prev.y !== next.y || prev.scale !== next.scale ||
      prev.width !== next.width || prev.height !== next.height || prev.dpr !== next.dpr ||
      prev.worldW !== next.worldW || prev.worldH !== next.worldH || prev.grid !== next.grid ||
      prev.exStrokes !== next.exStrokes || prev.exImages !== next.exImages || prev.imageEpoch !== next.imageEpoch ||
      b.strokes.length <= a.strokes.length
    ) {
      return null;
    }
    for (let i = a.strokes.length - 1; i >= 0; i--) if (a.strokes[i] !== b.strokes[i]) return null;
    return b.strokes.slice(a.strokes.length);
  }

  // MARK: - Live layer

  private renderLive(): void {
    const ctx = this.liveCtx;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
    this.liveDirty = false;
    const gesture = this.interaction.gesture;
    if (gesture?.kind !== 'draw') return;
    this.worldTransform(ctx);
    ctx.fillStyle = colorToCss(gesture.color);
    ctx.fill(gesture.committed, 'nonzero');
    const tail = this.tailPath(gesture);
    if (tail) ctx.fill(tail, 'nonzero');
  }

  /** Provisional part: from the last finalised point through the raw tail and predicted samples. */
  private tailPath(g: DrawGesture): Path2D | null {
    const points: InkPoint[] = [];
    if (g.lastCommitted) points.push(g.lastCommitted);
    for (const p of g.session.tail()) points.push(p);
    for (const p of g.predicted) points.push(p);
    if (points.length < 2) return null;
    return commandsToPath2D(this.engine.strokeOutlineCommands(points, g.width));
  }

  /** Clears the live layer together with the next static repaint (no flicker on pen-up). */
  clearLiveWithNextFrame(): void {
    this.liveDirty = true;
    this.invalidate(Layer.static | Layer.live);
  }

  // MARK: - Overlay layer

  private renderOverlay(): void {
    const ctx = this.overlayCtx;
    const store = this.store;
    const scale = store.viewport.scale;
    const gesture = this.interaction.gesture;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
    this.worldTransform(ctx);
    const visible = store.visibleRect();

    if (store.prefs.showBlocks && store.layout) drawLayoutOverlay(ctx, store.layout, scale);

    // 自动检查 boxes, 详情 buttons, highlights; keep repainting while a menu flash fades out.
    if (this.ai && drawAutoCheckOverlay(ctx, this.ai, scale, visible, performance.now())) this.invalidate(Layer.overlay);

    if (gesture?.kind === 'insertSpace') this.drawInsertSpace(ctx, gesture, visible, scale);

    // Selection: accent ink, outlined pictures, dashed frame or (lone picture) corner handles.
    const selection = store.selection;
    if (selection.size > 0) {
      const dx = gesture?.kind === 'move' ? gesture.dx : 0;
      const dy = gesture?.kind === 'move' ? gesture.dy : 0;
      ctx.save();
      ctx.translate(dx, dy);
      const board = store.board;
      for (const image of board.images) {
        if (!selection.has(image.id)) continue;
        const frame = gesture?.kind === 'resize' && gesture.id === image.id ? gesture.frame : image.frame;
        if (gesture?.kind === 'move' || gesture?.kind === 'resize') drawImage(ctx, image, frame, this.images, null);
        ctx.strokeStyle = ACCENT;
        ctx.lineWidth = 2 / scale;
        ctx.strokeRect(frame.x - 1 / scale, frame.y - 1 / scale, frame.width + 2 / scale, frame.height + 2 / scale);
      }
      fillStrokesWithColor(ctx, board.strokes.filter((s) => selection.has(s.id)), this.paths, ACCENT);
      const lone = store.resizableImage();
      if (lone) {
        drawHandles(ctx, gesture?.kind === 'resize' ? gesture.frame : lone.frame, scale);
      } else {
        const frame = selectionFrame(board, selection, scale);
        if (frame) {
          ctx.strokeStyle = ACCENT;
          ctx.lineWidth = 1 / scale;
          ctx.setLineDash([5 / scale, 4 / scale]);
          ctx.strokeRect(frame.x, frame.y, frame.width, frame.height);
          ctx.setLineDash([]);
        }
      }
      ctx.restore();
    }

    if (gesture?.kind === 'lasso' && gesture.points.length > 1) {
      ctx.beginPath();
      ctx.moveTo(gesture.points[0].x, gesture.points[0].y);
      for (let i = 1; i < gesture.points.length; i++) ctx.lineTo(gesture.points[i].x, gesture.points[i].y);
      ctx.closePath();
      ctx.fillStyle = ACCENT_FILL;
      ctx.fill();
      ctx.strokeStyle = ACCENT;
      ctx.lineWidth = 1.2 / scale;
      ctx.setLineDash([4 / scale, 3 / scale]);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    if (gesture?.kind === 'rect') {
      const r = {
        x: Math.min(gesture.start.x, gesture.current.x),
        y: Math.min(gesture.start.y, gesture.current.y),
        width: Math.abs(gesture.current.x - gesture.start.x),
        height: Math.abs(gesture.current.y - gesture.start.y),
      };
      ctx.fillStyle = ACCENT_FILL;
      ctx.fillRect(r.x, r.y, r.width, r.height);
      ctx.strokeStyle = ACCENT;
      ctx.lineWidth = 1.2 / scale;
      ctx.setLineDash([4 / scale, 3 / scale]);
      ctx.strokeRect(r.x, r.y, r.width, r.height);
      ctx.setLineDash([]);
    }

    const hover = this.interaction.hover;
    if (!gesture && store.tool === 'insertSpace' && hover) {
      horizontalLine(ctx, hover.y, visible, ACCENT, 1 / scale, [6 / scale, 4 / scale]);
    }

    // Eraser ring for pens and fingers (the mouse gets a matching CSS cursor instead).
    const erasing = gesture?.kind === 'erase';
    if (store.tool === 'eraser' && hover && (erasing || this.interaction.hoverType === 'pen') && this.interaction.hoverType !== 'mouse') {
      const r = store.prefs.eraserRadius / scale;
      ctx.beginPath();
      ctx.arc(hover.x, hover.y, r, 0, Math.PI * 2);
      ctx.fillStyle = 'rgb(255 255 255 / 0.45)';
      ctx.fill();
      ctx.strokeStyle = 'rgb(77 77 77 / 0.95)';
      ctx.lineWidth = 1 / scale;
      ctx.stroke();
    }
  }

  private drawInsertSpace(ctx: CanvasRenderingContext2D, g: InsertSpaceGesture, visible: Rect, scale: number): void {
    if (g.delta !== 0) {
      ctx.fillStyle = g.delta > 0 ? ACCENT_TINT : REMOVE_TINT;
      ctx.fillRect(visible.x, Math.min(g.lineY, g.lineY + g.delta), visible.width, Math.abs(g.delta));
      horizontalLine(ctx, g.lineY + g.delta, visible, ACCENT, 1 / scale, [6 / scale, 4 / scale]);
    }
    horizontalLine(ctx, g.lineY, visible, ACCENT, 1.5 / scale, null);
    // Pushed items, translated (pictures first, ink on top).
    const board = this.store.board;
    ctx.save();
    ctx.translate(0, g.delta);
    const shifted = offsetRect(visible, 0, -g.delta);
    drawImages(ctx, board.images.filter((im) => g.ids.has(im.id)), this.images, shifted);
    fillStrokes(ctx, board.strokes.filter((s) => g.ids.has(s.id)), this.paths, shifted);
    ctx.restore();
  }
}

export function selectionFrame(board: Board, selection: ReadonlySet<string>, scale: number): Rect | null {
  const b = boundsOfIds(board, selection);
  return b ? insetRect(b, -SELECTION_PAD_SCREEN / scale) : null;
}

function drawHandles(ctx: CanvasRenderingContext2D, frame: Rect, scale: number): void {
  const side = HANDLE_SCREEN_SIZE / scale;
  ctx.save();
  ctx.setLineDash([]);
  ctx.lineWidth = 1 / scale;
  ctx.fillStyle = '#ffffff';
  ctx.strokeStyle = ACCENT;
  for (const corner of CORNERS) {
    const c = cornerPoint(frame, corner);
    ctx.beginPath();
    ctx.rect(c.x - side / 2, c.y - side / 2, side, side);
    ctx.fill();
    ctx.stroke();
  }
  ctx.restore();
}

function horizontalLine(
  ctx: CanvasRenderingContext2D,
  y: number,
  visible: Rect,
  color: string,
  width: number,
  dash: number[] | null,
): void {
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  if (dash) ctx.setLineDash(dash);
  ctx.beginPath();
  ctx.moveTo(visible.x, y);
  ctx.lineTo(visible.x + visible.width, y);
  ctx.stroke();
  ctx.restore();
}

function context(canvas: HTMLCanvasElement, options: CanvasRenderingContext2DSettings): CanvasRenderingContext2D {
  const ctx = canvas.getContext('2d', options) ?? canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D is not available');
  return ctx;
}
