/**
 * Facade that turns the raw `wasm-bindgen` exports of `crates/sumink-wasm` into the frozen
 * `InkEngineApi` contract. All computation happens in Rust (`sumink-core`); this file only packs
 * inputs and rebuilds contract-shaped outputs. That includes every Stage 2 method (vector PDF,
 * LaTeX → MathML, AI reply parsing, 自动检查 helpers, frozen prompts): nothing here depends on the
 * TypeScript dev bridge, so it is only ever downloaded when the WASM core cannot be loaded.
 *
 * Boards cross the boundary packed: every stroke's points go into one `Float64Array`
 * (`x, y, pressure` triples), so a call copies a few typed arrays instead of reflecting over one JS
 * object per sample. Packed strokes are cached per record and per strokes array; both are treated
 * as immutable throughout the app (edits always produce new records / arrays).
 */
import type {
  AiPromptBundle,
  AutoCheckBlockResult,
  AutoCheckPageResult,
  BlockCheckRecord,
  BlockGroupRecord,
  BlockLabelRecord,
  BoardExtensions,
  BoardImageRecord,
  BoardState,
  CheckUnit,
  CheckUnitStatus,
  EraseOutcome,
  InkBlock,
  InkEngineApi,
  InkPage,
  InkPoint,
  LayoutOptions,
  LabelingUnit,
  LayoutResult,
  LiveSmootherSession,
  PageOptions,
  PdfExportOptions,
  Point,
  Rect,
  ResizeCorner,
  StrokeColor,
  StrokeRecord,
} from './contract';

// MARK: - Raw bindings (mirrors `src/wasm/pkg/sumink_wasm.d.ts`)

type NumberArray = Float64Array | number[];
type WordArray = Uint32Array | number[];

export interface WasmBoardHandle {
  free(): void;
  setImageData(data: string[]): void;
}

export interface WasmSmootherHandle {
  free(): void;
  add(x: number, y: number, pressure: number): Float64Array;
  output(): Float64Array;
  tail(): Float64Array;
  livePathCommands(width: number): Float64Array;
  finish(): Float64Array;
}

/** The subset of the wasm-pack module the facade uses (structurally checked in the WASM tests). */
export interface SuminkWasmBindings {
  BoardHandle: new (
    strokeIds: string[],
    widths: NumberArray,
    colors: WordArray,
    pointCounts: WordArray,
    points: NumberArray,
    bounds: NumberArray,
    imageIds: string[],
    imageFrames: NumberArray,
    labels: unknown,
    groups: unknown,
  ) => WasmBoardHandle;
  WasmSmoother: new (spacing: number, minInputDistance: number, pressureSmoothing: number) => WasmSmootherHandle;
  strokeRadius(pressure: number, width: number): number;
  strokeBounds(points: NumberArray, width: number): Float64Array;
  strokeOutlineCommands(points: NumberArray, width: number): Float64Array;
  erase(
    strokeIds: string[],
    widths: NumberArray,
    colors: WordArray,
    pointCounts: WordArray,
    points: NumberArray,
    bounds: NumberArray,
    fromX: number,
    fromY: number,
    toX: number,
    toY: number,
    radius: number,
  ): unknown;
  selectLasso(board: WasmBoardHandle, polygon: NumberArray, threshold: number): string[];
  selectRect(board: WasmBoardHandle, rect: NumberArray, threshold: number): string[];
  hitTest(board: WasmBoardHandle, x: number, y: number, tolerance: number): string | undefined;
  translateBoard(board: WasmBoardHandle, ids: string[], dx: number, dy: number): unknown;
  resizeRect(frame: NumberArray, corner: string, toX: number, toY: number, minSide: number): Float64Array;
  itemsBelow(board: WasmBoardHandle, y: number): string[];
  minimumSpaceDelta(board: WasmBoardHandle, lineY: number, movingIds: string[]): number;
  analyzeLayout(board: WasmBoardHandle, options: unknown): unknown;
  assemblePages(blocks: unknown, options: unknown): unknown;
  decodeSuminkJson(json: string): unknown;
  encodeSuminkJson(board: WasmBoardHandle, autoCheck: unknown, extensions?: BoardExtensions): string;


  // Stage 2: vector PDF, LaTeX → MathML, AI parsing, auto-check helpers, prompts.
  exportPdf(board: WasmBoardHandle, options: unknown): Uint8Array | undefined;
  renderLatexHtml(text: string): string;
  latexToMathMl(latex: string, display: boolean): string;
  cleanLatex(reply: string): string;
  cleanMarkdown(reply: string): string;
  stripBlockComments(markdown: string): string;
  labelingUnits(blocks: unknown): unknown;
  parseBlockLabels(reply: string, units: unknown): unknown;
  parseBlockSegmentation(reply: string, units: unknown): unknown;
  autoCheckUnits(blocks: unknown): unknown;
  autoCheckStatus(unit: unknown, checks: unknown): unknown;
  autoCheckGrownFrom(unit: unknown, checks: unknown): unknown;
  autoCheckFixedPageIndex(block: unknown, fixed: unknown): number | undefined;
  autoCheckOpenPages(blocks: unknown, fixed: unknown, options: unknown): unknown;
  autoCheckIsFixedPageModified(page: unknown, index: number, blocks: unknown, fixed: unknown): boolean;
  autoCheckParseChecks(reply: string, expectedTags: string[]): unknown;
  autoCheckParsePageCheck(reply: string, expectedTags: string[]): unknown;
  aiPrompts(): unknown;
}

/** Every Stage 2 export the facade requires (checked when the engine is created). */
export const STAGE2_BINDINGS = [
  'exportPdf',
  'renderLatexHtml',
  'latexToMathMl',
  'cleanLatex',
  'cleanMarkdown',
  'stripBlockComments',
  'labelingUnits',
  'parseBlockLabels',
  'parseBlockSegmentation',
  'autoCheckUnits',
  'autoCheckStatus',
  'autoCheckGrownFrom',
  'autoCheckFixedPageIndex',
  'autoCheckOpenPages',
  'autoCheckIsFixedPageModified',
  'autoCheckParseChecks',
  'autoCheckParsePageCheck',
  'aiPrompts',
] as const satisfies readonly (keyof SuminkWasmBindings)[];

/** Names of required exports the loaded package lacks (an outdated `pkg/` → rebuild it). */
export function missingBindings(wasm: SuminkWasmBindings): string[] {
  return STAGE2_BINDINGS.filter((name) => typeof wasm[name] !== 'function');
}

/** Wire shapes produced by `sumink-wasm` (see `EraseReply` / `TranslateReply` in lib.rs). */
interface EraseReply {
  dirty: Rect;
  order: number[];
  fragments: StrokeRecord[];
}

interface TranslateReply {
  moved: number[];
  strokes: StrokeRecord[];
  imageFrames: Rect[];
}

// MARK: - Packing

interface PackedStrokes {
  ids: string[];
  widths: Float64Array;
  colors: Uint32Array;
  counts: Uint32Array;
  points: Float64Array;
  bounds: Float64Array;
}

const packedPoints = new WeakMap<StrokeRecord, Float64Array>();
const packedStrokeLists = new WeakMap<readonly StrokeRecord[], PackedStrokes>();

function flattenPoints(points: readonly InkPoint[]): Float64Array {
  const flat = new Float64Array(points.length * 3);
  for (let i = 0, j = 0; i < points.length; i++, j += 3) {
    const p = points[i];
    flat[j] = p.x;
    flat[j + 1] = p.y;
    flat[j + 2] = p.pressure;
  }
  return flat;
}

function strokePoints(stroke: StrokeRecord): Float64Array {
  let flat = packedPoints.get(stroke);
  if (!flat) {
    flat = flattenPoints(stroke.points);
    packedPoints.set(stroke, flat);
  }
  return flat;
}

function unflattenPoints(flat: Float64Array): InkPoint[] {
  const points: InkPoint[] = new Array(flat.length / 3);
  for (let i = 0, j = 0; i < points.length; i++, j += 3) {
    points[i] = { x: flat[j], y: flat[j + 1], pressure: flat[j + 2] };
  }
  return points;
}

function rgba(c: StrokeColor): number {
  return (((c.red & 255) << 24) | ((c.green & 255) << 16) | ((c.blue & 255) << 8) | (c.alpha & 255)) >>> 0;
}

function packStrokes(strokes: readonly StrokeRecord[]): PackedStrokes {
  const cached = packedStrokeLists.get(strokes);
  if (cached) return cached;
  const n = strokes.length;
  const ids: string[] = new Array(n);
  const widths = new Float64Array(n);
  const colors = new Uint32Array(n);
  const counts = new Uint32Array(n);
  const bounds = new Float64Array(n * 4);
  const parts: Float64Array[] = new Array(n);
  let total = 0;
  for (let i = 0; i < n; i++) {
    const s = strokes[i];
    ids[i] = s.id;
    widths[i] = s.width;
    colors[i] = rgba(s.color);
    const flat = strokePoints(s);
    parts[i] = flat;
    counts[i] = flat.length / 3;
    total += flat.length;
    const b = s.bounds;
    bounds.set([b.x, b.y, b.width, b.height], i * 4);
  }
  const points = new Float64Array(total);
  let offset = 0;
  for (const part of parts) {
    points.set(part, offset);
    offset += part.length;
  }
  const packed = { ids, widths, colors, counts, points, bounds };
  packedStrokeLists.set(strokes, packed);
  return packed;
}

function rectArray(r: Rect): Float64Array {
  return new Float64Array([r.x, r.y, r.width, r.height]);
}

function rectFrom(v: ArrayLike<number>): Rect {
  return { x: v[0], y: v[1], width: v[2], height: v[3] };
}

function pointArray(points: readonly Point[]): Float64Array {
  const flat = new Float64Array(points.length * 2);
  points.forEach((p, i) => {
    flat[2 * i] = p.x;
    flat[2 * i + 1] = p.y;
  });
  return flat;
}

/** Drops `undefined` / `null` keys so Rust's `#[serde(default)]` fills them in. */
function definedKeys<T extends object>(options: T | undefined): Partial<T> | undefined {
  if (!options) return undefined;
  const out: Partial<T> = {};
  for (const [key, value] of Object.entries(options)) {
    if (value !== undefined && value !== null) (out as Record<string, unknown>)[key] = value;
  }
  return out;
}

const SMOOTHER_DEFAULTS = { spacing: 1, minInputDistance: 0.5, pressureSmoothing: 0.45 } as const;
const DEFAULT_THRESHOLD = 0.5;

// MARK: - Engine

export function createWasmEngine(wasm: SuminkWasmBindings): InkEngineApi {
  const missing = missingBindings(wasm);
  if (missing.length) {
    throw new Error(`wasm package is outdated (missing ${missing.join(', ')}); run \`npm run build:wasm\``);
  }
  /** Builds a short-lived Rust board; it is always freed before returning. */
  function withBoard<T>(board: BoardState, body: (handle: WasmBoardHandle) => T, imageData = false): T {
    const s = packStrokes(board.strokes);
    const images: readonly BoardImageRecord[] = board.images;
    const frames = new Float64Array(images.length * 4);
    images.forEach((im, i) => frames.set([im.frame.x, im.frame.y, im.frame.width, im.frame.height], i * 4));
    const handle = new wasm.BoardHandle(
      s.ids,
      s.widths,
      s.colors,
      s.counts,
      s.points,
      s.bounds,
      images.map((im) => im.id),
      frames,
      board.labels ?? [],
      board.groups ?? [],
    );
    try {
      if (imageData) handle.setImageData(images.map((im) => im.dataBase64 ?? ''));
      return body(handle);
    } finally {
      handle.free();
    }
  }

  function createSmoother(
    spacing: number = SMOOTHER_DEFAULTS.spacing,
    minInputDistance: number = SMOOTHER_DEFAULTS.minInputDistance,
    pressureSmoothing: number = SMOOTHER_DEFAULTS.pressureSmoothing,
  ): LiveSmootherSession {
    let handle: WasmSmootherHandle | null = new wasm.WasmSmoother(spacing, minInputDistance, pressureSmoothing);
    const live = (): WasmSmootherHandle => {
      if (!handle) throw new Error('smoother session already disposed');
      return handle;
    };
    return {
      add: (p) => unflattenPoints(live().add(p.x, p.y, p.pressure)),
      output: () => unflattenPoints(live().output()),
      tail: () => unflattenPoints(live().tail()),
      livePathCommands: (width) => live().livePathCommands(width),
      finish: () => unflattenPoints(live().finish()),
      dispose: () => {
        handle?.free();
        handle = null;
      },
    };
  }

  const engine: InkEngineApi = {
    backend: 'wasm',

    strokeRadius: (pressure, width) => wasm.strokeRadius(pressure, width),

    strokeBounds(points, width) {
      const r = wasm.strokeBounds(flattenPoints(points), width);
      return r.length === 4 ? rectFrom(r) : null;
    },

    strokeOutlineCommands: (points, width) => wasm.strokeOutlineCommands(flattenPoints(points), width),

    createSmoother,

    erase(strokes, from, to, radius): EraseOutcome {
      const s = packStrokes(strokes);
      const reply = wasm.erase(s.ids, s.widths, s.colors, s.counts, s.points, s.bounds, from.x, from.y, to.x, to.y, radius) as
        | EraseReply
        | undefined;
      if (!reply) return { changed: false, strokes, dirty: null };
      // Kept strokes come back as indices so callers keep their records (and render caches).
      const result = reply.order.map((k) => (k >= 0 ? strokes[k] : reply.fragments[-1 - k]));
      return { changed: true, strokes: result, dirty: reply.dirty };
    },

    selectLasso: (board, polygon, threshold = DEFAULT_THRESHOLD) =>
      withBoard(board, (h) => wasm.selectLasso(h, pointArray(polygon), threshold)),

    selectRect: (board, rect, threshold = DEFAULT_THRESHOLD) =>
      withBoard(board, (h) => wasm.selectRect(h, rectArray(rect), threshold)),

    hitTest: (board, point, tolerance) => withBoard(board, (h) => wasm.hitTest(h, point.x, point.y, tolerance) ?? null),

    translateBoard(board, ids, dx, dy): BoardState {
      const reply = withBoard(board, (h) => wasm.translateBoard(h, ids, dx, dy)) as TranslateReply;
      const strokes = board.strokes.slice();
      reply.moved.forEach((index, k) => {
        strokes[index] = reply.strokes[k];
      });
      const images = board.images.map((im, i) => {
        const f = reply.imageFrames[i];
        const same = f.x === im.frame.x && f.y === im.frame.y && f.width === im.frame.width && f.height === im.frame.height;
        return same ? im : { ...im, frame: f };
      });
      return { ...board, strokes, images, labels: [], groups: [] };
    },

    resizeRect: (frame: Rect, corner: ResizeCorner, to: Point, minSide: number) =>
      rectFrom(wasm.resizeRect(rectArray(frame), corner, to.x, to.y, minSide)),

    itemsBelow: (board, y) => withBoard(board, (h) => wasm.itemsBelow(h, y)),

    minimumSpaceDelta: (board, lineY, movingIds) => withBoard(board, (h) => wasm.minimumSpaceDelta(h, lineY, movingIds)),

    analyzeLayout: (board, options?: LayoutOptions) =>
      withBoard(board, (h) => wasm.analyzeLayout(h, definedKeys(options)) as LayoutResult),

    assemblePages: (blocks: InkBlock[], options?: PageOptions) => wasm.assemblePages(blocks, definedKeys(options)) as InkPage[],

    decodeSuminkJson: (jsonText) => wasm.decodeSuminkJson(jsonText) as BoardState,

    encodeSuminkJson(board, autoCheck = board.autoCheck, extensions = board) {
      const { asks, notes, context } = extensions;
      return withBoard(board, (h) => wasm.encodeSuminkJson(h, autoCheck, definedKeys({ asks, notes, context })), true);
    },

    // MARK: Stage 2 (all in Rust)

    // Image bytes go along (`setImageData`) so pictures are embedded in the PDF.
    exportPdf: (board, options?: PdfExportOptions) =>
      withBoard(board, (h) => wasm.exportPdf(h, definedKeys(options)), true) ?? null,

    renderLatexHtml: (text) => wasm.renderLatexHtml(text),
    latexToMathMl: (latex, display) => wasm.latexToMathMl(latex, display),
    cleanLatex: (reply) => wasm.cleanLatex(reply),
    cleanMarkdown: (reply) => wasm.cleanMarkdown(reply),
    stripBlockComments: (markdown) => wasm.stripBlockComments(markdown),

    labelingUnits: (blocks) => wasm.labelingUnits(blocks) as LabelingUnit[],
    parseBlockLabels: (reply, units) => wasm.parseBlockLabels(reply, units) as BlockLabelRecord[],
    parseBlockSegmentation: (reply, units) => wasm.parseBlockSegmentation(reply, units) as BlockGroupRecord[],

    autoCheckUnits: (blocks) => wasm.autoCheckUnits(blocks) as CheckUnit[],
    autoCheckStatus: (unit, checks) => wasm.autoCheckStatus(unit, checks) as CheckUnitStatus,
    autoCheckGrownFrom: (unit, checks) => (wasm.autoCheckGrownFrom(unit, checks) as BlockCheckRecord[] | null) ?? null,
    autoCheckFixedPageIndex: (block, fixed) => wasm.autoCheckFixedPageIndex(block, fixed) ?? null,
    autoCheckOpenPages: (blocks, fixed, options?: PageOptions) =>
      wasm.autoCheckOpenPages(blocks, fixed, definedKeys(options)) as InkPage[],
    autoCheckIsFixedPageModified: (page, index, blocks, fixed) => wasm.autoCheckIsFixedPageModified(page, index, blocks, fixed),
    autoCheckParseChecks: (reply, expectedTags) => wasm.autoCheckParseChecks(reply, expectedTags) as AutoCheckBlockResult[],
    autoCheckParsePageCheck: (reply, expectedTags) => wasm.autoCheckParsePageCheck(reply, expectedTags) as AutoCheckPageResult,

    aiPrompts: () => wasm.aiPrompts() as AiPromptBundle,
  };

  return engine;
}
