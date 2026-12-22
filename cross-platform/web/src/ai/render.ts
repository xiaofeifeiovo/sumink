/**
 * Images sent to vision models (macOS `InkImage`, `BlockLabeling` page rendering and
 * `AutoCheckRender`): black-on-white ink from `engine.strokeOutlineCommands` (non-zero fills,
 * batched by consecutive colour), pictures upright under the ink, never the dot grid. Red boxes
 * and white-on-red tags (`L1`, `G1`, `B1`) are drawn at a fixed pixel size so they stay readable
 * however much a page is scaled down.
 *
 * The scheduler and transcriber depend only on the `AiImageRenderer` interface; Node tests pass a
 * deterministic fake, the app passes `createCanvasAiRenderer` (OffscreenCanvas / <canvas>).
 */
import type { BoardState, CheckUnit, InkBlock, InkEngineApi, InkPage, LabelingUnit, LayoutResult, Rect } from '../wasm/contract';
import { assemblePages } from '../wasm/fallback/layout';
import { StrokePathCache } from '../wasm/path2d';
import { contentBounds, subsetBoard, type Board } from '../model/board';
import { insetRect, integralRect, intersection, rectsIntersect, unionRect } from '../model/rect';
import { bytesToBase64 } from '../canvas/base64';
import { drawImages, fillStrokes } from '../canvas/draw';
import type { ImageCache } from '../canvas/imageCache';

export interface RenderedImage {
  /** PNG bytes, base64 (no `data:` prefix). */
  base64: string;
  width: number;
  height: number;
  /** Canvas area covered by the image. */
  rect: Rect;
}

/** A unit on a tagged page image: its tag and where to draw its box. */
export interface TaggedBox {
  tag: string;
  bounds: Rect;
}

export interface AskRenderedImages {
  contextImage: RenderedImage;
  detailImage: RenderedImage | null;
  selectionBounds: Rect;
  isSparse: boolean;
}

interface SelectionImageRenderer {
  /** Both selection renderers take a total pixel area budget. */
  renderSelectionFormula(board: BoardState, selectionIds: ReadonlySet<string>, maxPixels: number): Promise<RenderedImage | null>;
  renderAskImages(board: BoardState, layout: LayoutResult | null, selectionIds: ReadonlySet<string>, maxPixels: number): Promise<AskRenderedImages | null>;
}

export interface AiImageRenderer extends Partial<SelectionImageRenderer> {
  formulaCrop(board: Board, rect: Rect, maxPixels?: number): Promise<RenderedImage | null>;
  documentPage(board: Board, page: InkPage, maxPixels: number): Promise<RenderedImage | null>;
  labelingPages(board: Board, units: readonly LabelingUnit[], pages: readonly InkPage[], maxPixels: number): Promise<RenderedImage[]>;
  blockImage(unit: CheckUnit, board: Board, padding?: number, maxPixels?: number): Promise<RenderedImage | null>;
  pageImage(board: Board, rect: Rect, ids: Iterable<string>, tagged: readonly TaggedBox[], maxPixels: number): Promise<RenderedImage | null>;
  /** Whole pictures without the ink or other pictures on them, one image per id; null = can't be decoded. */
  pictureImages(board: Board, ids: readonly string[], maxSide: number): Promise<(RenderedImage | null)[]>;
}

export const BLOCK_PADDING = 16;
export const BLOCK_MAX_PIXELS = 1600;
export const FORMULA_PADDING = 12;
/** Tag height in pixels of the sent image (before the model scales it). */
export const TAG_PIXELS = 18;
const TAG_RED = 'rgb(230 31 26)';

type Ctx2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
type AnyCanvas = HTMLCanvasElement | OffscreenCanvas;

const pathCaches = new WeakMap<object, StrokePathCache>();
function pathsFor(engine: Pick<InkEngineApi, 'strokeOutlineCommands'>): StrokePathCache {
  let cache = pathCaches.get(engine);
  if (!cache) {
    cache = new StrokePathCache(engine);
    pathCaches.set(engine, cache);
  }
  return cache;
}

function createCanvas(width: number, height: number): AnyCanvas {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(width, height);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

async function encodePng(canvas: AnyCanvas): Promise<string | null> {
  let blob: Blob | null;
  if ('convertToBlob' in canvas) blob = await canvas.convertToBlob({ type: 'image/png' });
  else blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (!blob) return null;
  return bytesToBase64(new Uint8Array(await blob.arrayBuffer()));
}

// MARK: - Tags

let measureCtx: Ctx2D | null = null;
function measuring(): Ctx2D {
  if (!measureCtx) {
    const ctx = createCanvas(1, 1).getContext('2d') as Ctx2D | null;
    if (!ctx) throw new Error('Canvas 2D is not available');
    measureCtx = ctx;
  }
  return measureCtx;
}

const tagFont = (size: number) => `bold ${size}px "Helvetica Neue", Helvetica, Arial, sans-serif`;

interface TagMetrics {
  width: number;
  height: number;
  ascent: number;
  pad: number;
}

function tagMetrics(text: string, fontSize: number): TagMetrics {
  const ctx = measuring();
  ctx.font = tagFont(fontSize);
  const m = ctx.measureText(text);
  const ascent = m.fontBoundingBoxAscent || fontSize * 0.77;
  const descent = m.fontBoundingBoxDescent || fontSize * 0.23;
  const pad = fontSize * 0.25;
  return { width: m.width + 2 * pad, height: ascent + descent + 2 * pad, ascent, pad };
}

/** A filled label with white text, top-left at `origin` (y-down canvas coordinates). */
function drawTag(ctx: Ctx2D, text: string, x: number, y: number, fontSize: number, color: string): void {
  const m = tagMetrics(text, fontSize);
  ctx.fillStyle = color;
  ctx.fillRect(x, y, m.width, m.height);
  ctx.font = tagFont(fontSize);
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = '#ffffff';
  ctx.fillText(text, x + m.pad, y + m.pad + m.ascent);
}

// MARK: - Core

/**
 * `InkRenderer.renderImage`: `area` (already integral) at `scale` px per canvas unit onto white,
 * then `overlay` in canvas coordinates.
 */
async function renderArea(
  board: Board,
  area: Rect,
  scale: number,
  engine: Pick<InkEngineApi, 'strokeOutlineCommands'>,
  images: ImageCache,
  overlay?: (ctx: Ctx2D, scale: number) => void,
): Promise<RenderedImage | null> {
  if (!(area.width > 0 && area.height > 0) || !(scale > 0)) return null;
  const width = Math.max(1, Math.floor(area.width * scale));
  const height = Math.max(1, Math.floor(area.height * scale));
  const visible = board.images.filter((im) => rectsIntersect(im.frame, area));
  await Promise.all(visible.map((im) => images.ensure(im)));
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d') as Ctx2D | null;
  if (!ctx) return null;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);
  ctx.setTransform(scale, 0, 0, scale, -area.x * scale, -area.y * scale);
  drawImages(ctx, visible, images, area, null, false);
  fillStrokes(ctx, board.strokes, pathsFor(engine), area);
  overlay?.(ctx, scale);
  const base64 = await encodePng(canvas);
  return base64 ? { base64, width, height, rect: area } : null;
}

/** `InkImage.render`: nil when no ink or picture touches `rect`. */
async function renderInk(
  board: Board,
  rect: Rect,
  maxPixels: number,
  engine: Pick<InkEngineApi, 'strokeOutlineCommands'>,
  images: ImageCache,
  maxScale = 2,
): Promise<RenderedImage | null> {
  const area = integralRect(rect);
  if (!(area.width > 0 && area.height > 0)) return null;
  const touched = board.strokes.some((s) => rectsIntersect(s.bounds, area)) || board.images.some((im) => rectsIntersect(im.frame, area));
  if (!touched) return null;
  const scale = Math.min(maxScale, maxPixels / Math.max(area.width, area.height));
  return renderArea(board, area, scale, engine, images);
}

// MARK: - Requests

export function roundedRectPerimeter(width: number, height: number, radius: number): number {
  const r = Math.max(0, Math.min(radius, width / 2, height / 2));
  return 2 * (width + height - 4 * r) + 2 * Math.PI * r;
}

function selectionGeometry(selected: Board) {
  const selectionBounds = contentBounds(selected);
  if (!selectionBounds) return null;
  const widths = selected.strokes.map((stroke) => stroke.width).sort((a, b) => a - b);
  const mid = Math.floor(widths.length / 2);
  let medianStrokeWidth = widths[mid] ?? 0;
  if (widths.length > 0 && widths.length % 2 === 0) {
    medianStrokeWidth = (widths[mid - 1] + widths[mid]) / 2;
  }
  const padding = widths.length ? Math.min(24, Math.max(8, 3 * medianStrokeWidth)) : 16;
  return { selectionBounds, medianStrokeWidth, padding };
}

/** Split at empty horizontal or vertical gutters when layout membership is unavailable. */
function splitAtGutters(rects: Rect[], axis: 'x' | 'y', gap: number): Rect[][] {
  const extent = axis === 'x' ? 'width' : 'height';
  const groups: Rect[][] = [];
  let end = -Infinity;
  for (const rect of rects.sort((a, b) => a[axis] - b[axis])) {
    if (rect[axis] > end + gap) groups.push([]);
    groups[groups.length - 1].push(rect);
    end = Math.max(end, rect[axis] + rect[extent]);
  }
  return groups;
}

function selectionClusters(selected: Board, layout: LayoutResult | null | undefined, gap: number): Rect[] {
  const remaining = new Map<string, Rect>();
  for (const stroke of selected.strokes) remaining.set(stroke.id, stroke.bounds);
  for (const image of selected.images) remaining.set(image.id, image.frame);
  const clusters: Rect[] = [];
  function visit(block: InkBlock) {
    // Figure parents can repeat their children's IDs. Assign each member once, at the finest level.
    for (const child of block.children) visit(child);
    let bounds: Rect | null = null;
    for (const id of [...block.strokeIds, ...block.imageIds]) {
      const rect = remaining.get(id);
      if (rect) {
        bounds = unionRect(bounds, rect);
        remaining.delete(id);
      }
    }
    if (bounds) clusters.push(bounds);
  }
  layout?.blocks.forEach(visit);
  for (const row of splitAtGutters(Array.from(remaining.values()), 'y', gap)) {
    for (const group of splitAtGutters(row, 'x', gap)) {
      clusters.push(group.reduce((a, b) => unionRect(a, b)!));
    }
  }
  return clusters;
}

/** Leave room for nearby handwriting, and clip oversized neighboring blocks to a local window. */
function askContextBounds(bounds: Rect, ids: ReadonlySet<string>, layout: LayoutResult | null | undefined, sparse: boolean): Rect {
  const line = Math.max(16, Math.min(48, layout?.textHeight ?? 24));
  const reach = line * (sparse ? 2 : 1);
  let context = insetRect(bounds, -3 * reach, -2 * reach);
  if (!layout) return context;
  const window = insetRect(bounds, -10 * reach, -6 * reach);
  for (const page of assemblePages(layout.blocks)) {
    if (!page.ids.some((id) => ids.has(id))) continue;
    for (const block of page.blocks) {
      const near = intersection(insetRect(block.bounds, -line / 2), window);
      if (near) context = unionRect(context, near)!;
    }
  }
  return context;
}

function pixelScale(rect: Rect, budget: number): number {
  const side = Math.max(rect.width, rect.height);
  return Math.min(2, BLOCK_MAX_PIXELS / side, Math.sqrt(budget / (rect.width * rect.height)));
}

function askMetrics(selected: Board, layout: LayoutResult | null | undefined, budget: number) {
  const geometry = selectionGeometry(selected);
  if (!geometry) return null;
  const { selectionBounds, medianStrokeWidth, padding } = geometry;
  const clusters = selectionClusters(selected, layout, 2 * padding);
  const area = selectionBounds.width * selectionBounds.height;
  const covered = clusters.reduce((sum, rect) => sum + rect.width * rect.height, 0);
  const coverageRatio = area > 0 ? Math.min(1, covered / area) : 1;
  const scale = pixelScale(insetRect(selectionBounds, -padding), budget);
  const isSparse = (clusters.length > 1 && coverageRatio < 0.25) || (medianStrokeWidth > 0 && scale * medianStrokeWidth < 1.5);
  const selectedStrokeIds = selected.strokes.map((stroke) => stroke.id);
  const selectedImageIds = selected.images.map((image) => image.id);
  const ids = new Set([...selectedStrokeIds, ...selectedImageIds]);
  return {
    ...geometry, coverageRatio, scale, isSparse,
    contextBounds: askContextBounds(selectionBounds, ids, layout, isSparse),
    selectedStrokeIds, selectedImageIds,
  };
}

export function computeAskCropMetrics(board: BoardState, selectionIds: ReadonlySet<string>, layout?: LayoutResult | null, maxPixels = BLOCK_MAX_PIXELS ** 2) {
  return askMetrics(subsetBoard(board, selectionIds), layout, maxPixels);
}

/** Account for renderArea's one-pixel minimum on the short axis of a very thin crop. */
function rasterScale(rect: Rect, budget: number): number {
  if (!(budget >= 1)) return 0;
  return Math.min(pixelScale(rect, budget), Math.floor(budget) / Math.max(rect.width, rect.height));
}

function selectionFrame(ctx: Ctx2D, scale: number, bounds: Rect, padding: number, sparse: boolean): void {
  const box = insetRect(bounds, -padding / 2);
  ctx.beginPath();
  ctx.roundRect(box.x, box.y, box.width, box.height, Math.min(padding, box.width / 2, box.height / 2));
  ctx.fillStyle = 'rgba(139, 92, 246, 0.06)';
  ctx.fill();
  ctx.strokeStyle = 'rgb(139 92 246)';
  ctx.lineWidth = (sparse ? 3 : 2) / scale;
  ctx.setLineDash([6 / scale, 4 / scale]);
  ctx.stroke();
}

/**
 * 局部转换: the ink touching the capture box, cropped to that ink (plus a little padding) inside
 * the box. Strokes only — pictures under a formula are not sent (macOS behaviour).
 */
export async function renderFormulaCrop(
  board: Board,
  rect: Rect,
  engine: Pick<InkEngineApi, 'strokeOutlineCommands'>,
  images: ImageCache,
  maxPixels = BLOCK_MAX_PIXELS,
): Promise<RenderedImage | null> {
  const strokes = board.strokes.filter((s) => rectsIntersect(s.bounds, rect));
  let ink: Rect | null = null;
  for (const s of strokes) ink = unionRect(ink, s.bounds);
  if (!ink) return null;
  const area = intersection(insetRect(ink, -FORMULA_PADDING), rect) ?? rect;
  return renderInk({ strokes, images: [], labels: [], groups: [] }, area, maxPixels, engine, images);
}

/** 全局转换: one page with only its own blocks. */
export function renderDocumentPage(
  board: Board,
  page: InkPage,
  engine: Pick<InkEngineApi, 'strokeOutlineCommands'>,
  images: ImageCache,
  maxPixels: number,
): Promise<RenderedImage | null> {
  return renderInk(subsetBoard(board, new Set(page.ids)), page.rect, maxPixels, engine, images);
}

/** 识别分块类型 / AI 识别分块: each page with its units boxed and tagged (`BlockLabeling.render`). */
export async function renderLabelingPages(
  board: Board,
  units: readonly LabelingUnit[],
  pages: readonly InkPage[],
  engine: Pick<InkEngineApi, 'strokeOutlineCommands'>,
  images: ImageCache,
  maxPixels: number,
): Promise<RenderedImage[]> {
  const out: RenderedImage[] = [];
  for (const page of pages) {
    const ids = new Set(page.ids);
    const marked = units.filter((u) => u.ids.every((id) => ids.has(id)));
    const area = integralRect(page.rect);
    if (!(area.width > 0 && area.height > 0)) continue;
    const scale = Math.min(2, maxPixels / Math.max(area.width, area.height));
    const image = await renderArea(subsetBoard(board, ids), area, scale, engine, images, (ctx, s) => {
      for (const unit of marked) {
        const box = insetRect(unit.bounds, -2 / s);
        ctx.strokeStyle = TAG_RED;
        ctx.lineWidth = 1.5 / s;
        ctx.strokeRect(box.x, box.y, box.width, box.height);
        // Lines: tag in the margin to the left; drawings: inside the top-left corner.
        const size = TAG_PIXELS / s;
        const tag = tagMetrics(unit.tag, size);
        let x = unit.isLine ? box.x - tag.width - 2 / s : box.x;
        const y = unit.isLine ? box.y + box.height / 2 - tag.height / 2 : box.y;
        if (x < area.x) x = box.x;
        drawTag(ctx, unit.tag, x, y, size, TAG_RED);
      }
    });
    if (image) out.push(image);
  }
  return out;
}

/** 自动检查: one unit with a margin — its strokes and the pictures under it. */
export function renderAutoCheckBlockImage(
  unit: CheckUnit,
  board: Board,
  engine: Pick<InkEngineApi, 'strokeOutlineCommands'>,
  images: ImageCache,
  padding = BLOCK_PADDING,
  maxPixels = BLOCK_MAX_PIXELS,
): Promise<RenderedImage | null> {
  const ids = new Set([...unit.strokeIds, ...unit.imageIds]);
  return renderInk(subsetBoard(board, ids), insetRect(unit.bounds, -padding), maxPixels, engine, images);
}

/**
 * 自动检查: whole pictures as context, one image each — also when they overlap, so no part of one is
 * missing. The ink on them is left out: the blocks' own images show it. Together they take at most the
 * pixels of one page image (`maxSide`²); a picture that can't be decoded is null, never a blank.
 */
export async function renderAutoCheckPictures(
  board: Board,
  ids: readonly string[],
  engine: Pick<InkEngineApi, 'strokeOutlineCommands'>,
  images: ImageCache,
  maxSide: number,
): Promise<(RenderedImage | null)[]> {
  const items = await Promise.all(
    ids.map(async (id) => {
      const picture = board.images.find((im) => im.id === id);
      if (!picture || (await images.ensure(picture)) === null) return null;
      const { frame } = picture;
      const longest = Math.max(frame.width, frame.height);
      const scale = longest > 0 ? Math.min(2, Math.min(BLOCK_MAX_PIXELS, maxSide) / longest) : 0;
      return { picture, frame, longest, scale };
    }),
  );
  let total = 0;
  for (const item of items) if (item) total += item.frame.width * item.frame.height * item.scale ** 2;
  const shrink = total > maxSide ** 2 ? maxSide / Math.sqrt(total) : 1;
  return Promise.all(
    items.map((item) =>
      item
        ? renderInk({ strokes: [], images: [item.picture], labels: [], groups: [] }, item.frame, item.longest * item.scale * shrink, engine, images)
        : null,
    ),
  );
}

/**
 * 自动检查: the page `rect` with only `ids` drawn, every tagged unit boxed in red with its tag above
 * the box's top-left corner; the area grows where a tag would stick out (`AutoCheckRender.pageImage`).
 */
export function renderAutoCheckPageImage(
  board: Board,
  rect: Rect,
  ids: Iterable<string>,
  tagged: readonly TaggedBox[],
  engine: Pick<InkEngineApi, 'strokeOutlineCommands'>,
  images: ImageCache,
  maxPixels: number,
): Promise<RenderedImage | null> {
  if (!(rect.width > 0 && rect.height > 0)) return Promise.resolve(null);
  // First guess of the scale, to size the tags; then grow the area to hold them.
  let scale = Math.min(2, maxPixels / Math.max(rect.width, rect.height));
  let area = rect;
  for (let pass = 0; pass < 2; pass++) {
    area = rect;
    for (const unit of tagged) {
      const box = insetRect(unit.bounds, -3 / scale);
      const tag = tagMetrics(unit.tag, TAG_PIXELS / scale);
      area = unionRect(area, { x: box.x, y: box.y - tag.height, width: tag.width, height: tag.height })!;
      area = unionRect(area, box)!;
    }
    area = integralRect(area);
    scale = Math.min(2, maxPixels / Math.max(area.width, area.height));
  }
  const finalArea = area;
  return renderArea(subsetBoard(board, new Set(ids)), finalArea, scale, engine, images, (ctx, s) => {
    for (const unit of tagged) {
      const box = insetRect(unit.bounds, -3 / s);
      ctx.strokeStyle = TAG_RED;
      ctx.lineWidth = 2 / s;
      ctx.strokeRect(box.x, box.y, box.width, box.height);
      const size = TAG_PIXELS / s;
      const tag = tagMetrics(unit.tag, size);
      // Above the box's top-left corner; inside it when that would leave the image.
      let x = box.x;
      let y = box.y - tag.height;
      if (y < finalArea.y) y = box.y;
      if (x + tag.width > finalArea.x + finalArea.width) x = finalArea.x + finalArea.width - tag.width;
      drawTag(ctx, unit.tag, x, y, size, TAG_RED);
    }
  });
}

/** The browser renderer used by the app. */
export function createCanvasAiRenderer(engine: Pick<InkEngineApi, 'strokeOutlineCommands'>, images: ImageCache): AiImageRenderer & SelectionImageRenderer {
  return {
    async renderSelectionFormula(board, ids, maxPixels) {
      const selected = subsetBoard(board, ids);
      const geometry = selectionGeometry(selected);
      if (!geometry) return null;
      const crop = insetRect(geometry.selectionBounds, -geometry.padding);
      return renderArea(selected, crop, rasterScale(crop, maxPixels), engine, images);
    },
    async renderAskImages(board, layout, ids, maxPixels) {
      const budget = Math.floor(maxPixels);
      if (!(budget >= 1)) return null;
      const selected = subsetBoard(board, ids);
      const metrics = askMetrics(selected, layout, budget);
      if (!metrics) return null;
      const { selectionBounds, contextBounds, padding, isSparse } = metrics;
      const crop = insetRect(selectionBounds, -padding);
      const detailImage = await renderArea(selected, crop, rasterScale(crop, Math.floor(budget / 2)), engine, images);
      const remaining = budget - (detailImage ? detailImage.width * detailImage.height : 0);
      const contextImage = await renderArea(board, contextBounds, rasterScale(contextBounds, remaining), engine, images,
        (ctx, scale) => selectionFrame(ctx, scale, selectionBounds, padding, isSparse));
      return contextImage && { contextImage, detailImage, selectionBounds, isSparse };
    },
    formulaCrop: (board, rect, maxPixels) => renderFormulaCrop(board, rect, engine, images, maxPixels),
    documentPage: (board, page, maxPixels) => renderDocumentPage(board, page, engine, images, maxPixels),
    labelingPages: (board, units, pages, maxPixels) => renderLabelingPages(board, units, pages, engine, images, maxPixels),
    blockImage: (unit, board, padding, maxPixels) => renderAutoCheckBlockImage(unit, board, engine, images, padding, maxPixels),
    pageImage: (board, rect, ids, tagged, maxPixels) => renderAutoCheckPageImage(board, rect, ids, tagged, engine, images, maxPixels),
    pictureImages: (board, ids, maxSide) => renderAutoCheckPictures(board, ids, engine, images, maxSide),
  };
}
