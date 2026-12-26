/**
 * PNG export (macOS `InkRenderer.renderImage`): white (or no) background, never the grid, 2 px per
 * canvas unit, content bounds plus 24 units of padding — only the selection when there is one.
 *
 * Pinned notes: the whole-board export includes every note (rasterized like for the PDF), drawn in
 * this order — pictures, then ink, then note cards on top (ink never shows through a card). A
 * board holding only notes exports too. A selection export leaves notes out unless a note's id is
 * part of the selection.
 */
import type { BoardImageRecord, InkEngineApi, PinnedNoteRecord, Rect } from '../wasm/contract';
import type { StrokePathCache } from '../wasm/path2d';
import { contentBounds, subsetBoard, type Board } from '../model/board';
import type { PngBackground } from '../model/preferences';
import { insetRect, integralRect, unionRect } from '../model/rect';
import { drawImages, fillStrokes } from './draw';
import type { ImageCache } from './imageCache';
import { rasterizePinnedNotes } from './noteRasterizer';

/** Browsers refuse canvases much beyond ~16k px a side or ~268M px in total. */
const MAX_SIDE = 16384;
const MAX_AREA = 120_000_000;

export interface PngExportOptions {
  selection?: ReadonlySet<string> | null;
  padding?: number;
  scale?: number;
  /** Default: white paper. */
  background?: PngBackground;
  /** Pinned notes of the board (drawn above the ink). */
  notes?: readonly PinnedNoteRecord[];
  /** Needed to render the notes' formulas (MathML); without it notes are left out. */
  engine?: Pick<InkEngineApi, 'latexToMathMl'>;
  /** A note used the plain Canvas 2D card (show `copy.ask.pinnedNote.fallbackRasterNotice.png`). */
  onNoteFallback?: () => void;
}

/** Notes that take part in the export: all of them, or (selection) only those selected. */
export function notesForExport(notes: readonly PinnedNoteRecord[] | undefined, selection: ReadonlySet<string> | null | undefined): PinnedNoteRecord[] {
  if (!notes?.length) return [];
  if (selection && selection.size > 0) return notes.filter((n) => selection.has(n.id));
  return [...notes];
}

/**
 * The picture; null when there is nothing to draw. Rejects when the browser can't make it, usually
 * because the canvas is larger than this device allows (iPads stop far below `MAX_AREA`).
 */
export async function renderBoardPng(
  board: Board,
  paths: StrokePathCache,
  images: ImageCache,
  options: PngExportOptions = {},
): Promise<Blob | null> {
  const selection = options.selection && options.selection.size > 0 ? options.selection : null;
  const target = selection ? subsetBoard(board, selection) : board;
  let scale = options.scale ?? 2;

  const notes = options.engine ? notesForExport(options.notes, selection) : [];
  const noteImages: BoardImageRecord[] = notes.length
    ? await rasterizePinnedNotes(notes, options.engine!, { scale: Math.max(2, scale), onFallback: options.onNoteFallback })
    : [];

  let bounds: Rect | null = contentBounds(target);
  for (const im of noteImages) bounds = unionRect(bounds, im.frame);
  if (!bounds) {
    if (notes.length) throw new Error('no note could be drawn');
    return null;
  }
  const area: Rect = integralRect(insetRect(bounds, -(options.padding ?? 24)));
  scale = Math.min(scale, MAX_SIDE / area.width, MAX_SIDE / area.height, Math.sqrt(MAX_AREA / (area.width * area.height)));
  const width = Math.max(1, Math.floor(area.width * scale));
  const height = Math.max(1, Math.floor(area.height * scale));

  await Promise.all([...target.images, ...noteImages].map((im) => images.ensure(im)));

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error(`no 2D context for ${width} × ${height} px`);
  if (options.background !== 'transparent') {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
  }
  ctx.setTransform(scale, 0, 0, scale, -area.x * scale, -area.y * scale);
  drawImages(ctx, target.images, images, area, null, false);
  fillStrokes(ctx, target.strokes, paths, area);
  if (noteImages.length) drawImages(ctx, noteImages, images, area, null, false);
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (!blob) throw new Error(`could not encode ${width} × ${height} px`);
  return blob;
}
