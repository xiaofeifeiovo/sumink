/**
 * Frozen TypeScript contract between `sumink-wasm` (Rust -> WASM) and `cross-platform/web`.
 * Coordinate system everywhere: canvas units, y-axis pointing downward (identical to Swift SuminkCore).
 * Includes Stage 1 core geometry/layout/ops/store AND Stage 2 AI core/MathML/vector PDF APIs.
 */

export interface Point {
  x: number;
  y: number;
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface StrokeColor {
  red: number;   // 0..255
  green: number; // 0..255
  blue: number;  // 0..255
  alpha: number; // 0..255
}

export interface InkPoint {
  x: number;
  y: number;
  /** Normalised pen pressure in [0, 1]. */
  pressure: number;
}

export interface StrokeRecord {
  id: string; // Uppercase UUID string matching Swift UUID.uuidString
  width: number;
  color: StrokeColor;
  points: InkPoint[];
  bounds: Rect;
}

export interface BoardImageRecord {
  id: string; // Uppercase UUID string
  frame: Rect;
  /** Base64-encoded PNG or JPEG bytes (exact `.sumink` v2 payload). */
  dataBase64: string;
}

export type InkBlockKind = 'text' | 'formula' | 'drawing' | 'diagram' | 'image' | 'figure';

export interface BlockLabelRecord {
  strokes: string[];
  kind: InkBlockKind;
}

export interface BlockGroupRecord {
  strokes: string[];
  kind: Exclude<InkBlockKind, 'image' | 'figure'>;
}

export type CheckSeverity = 'warning' | 'error';

export interface CheckIssueRecord {
  severity: CheckSeverity;
  summary: string;
  detail: string;
  related: string[];
}

export interface BlockCheckRecord {
  tag: string;
  strokes: string[];
  reading: string;
  dismissed: boolean;
  issues: CheckIssueRecord[];
}

export interface FixedPageRecord {
  ids: string[];
  rect: [number, number, number, number];
  tags: string[];
  markdown: string;
}

export interface AutoCheckStateRecord {
  enabled: boolean;
  nextTag: number;
  checks: BlockCheckRecord[];
  pages: FixedPageRecord[];
}

export type AskStatus = 'pending' | 'ready' | 'error' | 'interrupted';

export type ReferenceKind = 'pdf' | 'markdown' | 'text';

export type ReferenceSourceKind = 'file' | 'folder';

interface Citation {
  refId: string;
  page?: number;
  section?: string;
}

export interface AskTurnRecord {
  role: 'user' | 'assistant';
  content: string;
  createdAt: number;
  citations?: Citation[];
}

export interface AskRecord {
  id: string;
  strokeIds: string[];
  imageIds: string[];
  lastCompleteBounds: [number, number, number, number];
  status: AskStatus;
  dismissed: boolean;
  unread?: boolean;
  errorMessage?: string;
  model?: string;
  turns: AskTurnRecord[];
  createdAt: number;
  updatedAt: number;
}

export interface PinnedNoteRecord {
  id: string;
  askId?: string;
  x: number;
  y: number;
  width: number;
  title: string;
  markdown: string;
  collapsed: boolean;
  createdAt: number;
  updatedAt: number;
}

interface ReferenceOutline {
  title: string;
  page?: number;
  line?: number;
}

export interface ReferenceItemRecord {
  id: string;
  name: string;
  kind: ReferenceKind;
  sourceKind: ReferenceSourceKind;
  path?: string;
  relativePath?: string;
  sha256?: string;
  size?: number;
  pageCount?: number;
  charCount?: number;
  outline?: ReferenceOutline[];
}

interface ReferenceRoot {
  id: string;
  kind: ReferenceSourceKind;
  name: string;
  path?: string;
}

export interface BoardContextRecord {
  roots: ReferenceRoot[];
  items: ReferenceItemRecord[];
  activeRefId?: string;
  activePage?: number;
  activeAnchor?: string;
  panelOpen?: boolean;
  panelSide?: 'left' | 'right';
  panelWidth?: number;
}

export interface BoardExtensions {
  asks?: AskRecord[];
  notes?: PinnedNoteRecord[];
  context?: BoardContextRecord;
}

export interface BoardState extends BoardExtensions {
  strokes: StrokeRecord[];
  images: BoardImageRecord[];
  labels: BlockLabelRecord[];
  groups: BlockGroupRecord[];
  /** Out-of-band auto-check state (never undone by undo stack, preserved in `.sumink` v2). */
  autoCheck?: AutoCheckStateRecord;
}

export interface InkLine {
  bounds: Rect;
  strokeIds: string[];
  kind: 'text' | 'formula';
  hasFraction: boolean;
  hasEquals: boolean;
}

export interface InkBlock {
  kind: InkBlockKind;
  bounds: Rect;
  strokeIds: string[];
  imageIds: string[];
  lines: InkLine[];
  children: InkBlock[];
}

export interface LayoutOptions {
  textHeight?: number | null;
  useGroups?: boolean;
}

export interface LayoutResult {
  blocks: InkBlock[];
  textHeight: number;
}

export interface PageOptions {
  aspect?: number;   // default 1.414
  minWidth?: number; // default 800
  maxSide?: number;  // default 2000
  padding?: number;  // default 24
}

export interface InkPage {
  rect: Rect;
  blocks: InkBlock[];
  ids: string[];
}

export interface EraseOutcome {
  changed: boolean;
  strokes: StrokeRecord[];
  dirty: Rect | null;
}

export type ResizeCorner = 'topLeft' | 'topRight' | 'bottomLeft' | 'bottomRight';

// MARK: - Stage 2 Contract Types (Vector PDF, MathML, BlockLabeling, AutoCheck)

export interface PdfExportOptions {
  overlayImages?: BoardImageRecord[];
  pageWidth?: number;  // default 595.28 (A4 portrait)
  pageHeight?: number; // default 841.89
  margin?: number;     // default 36
  minWidth?: number;   // default 720
  padding?: number;    // default 8
  title?: string | null;
}

export interface LabelingUnit {
  /** "L1", "L2", ... for lines; "G1", "G2", ... for graphics. */
  tag: string;
  /** Stroke IDs belonging to this unit (sorted uppercase UUIDs). */
  ids: string[];
  bounds: Rect;
  isLine: boolean;
}

export interface CheckUnit {
  /** Stroke IDs in writing order. */
  strokeIds: string[];
  bounds: Rect;
  kind: InkBlockKind;
  /** Underlying image IDs when this unit is a figure child. */
  imageIds: string[];
  /** Index of the top-level block in `InkLayout.analyze().blocks`. */
  blockIndex: number;
}

export type CheckUnitStatus =
  | { kind: 'unchecked' }
  | { kind: 'checked'; tag: string }
  | { kind: 'modified'; tag: string };

export interface AutoCheckBlockResult {
  tag: string;
  reading: string;
  issues: CheckIssueRecord[];
}

export interface AutoCheckPageResult {
  checks: AutoCheckBlockResult[];
  markdown: string;
}

export interface AiPromptBundle {
  defaultFormula: string;
  defaultDocument: string;
  blockLabeling: string;
  blockSegmentation: string;
  pageMarker: string;
  autoCheck: {
    rules: string;
    checkAnswerFormat: string;
    conversationIntro: string;
    previousPagesHeading: string;
    checkedBlocksHeading: string;
    noVerdictNote: string;
    pageRequestIntro: string;
    transcriptionRequirements: string;
    recheckLaterIntro: string;
    readingsHeading: string;
  };
}

/**
 * Compact numeric path command stream emitted by `StrokeGeometry`:
 * - 0, x, y                               => moveTo(x, y)
 * - 1, x, y                               => lineTo(x, y)
 * - 2, c1x, c1y, c2x, c2y, x, y           => bezierCurveTo(c1x, c1y, c2x, c2y, x, y)
 * - 3                                     => closePath()
 * All subpaths are wound counter-clockwise so Canvas 2D `fill('nonzero')` renders cleanly.
 */
export const PATH_CMD_MOVE_TO = 0;
export const PATH_CMD_LINE_TO = 1;
export const PATH_CMD_CUBIC_TO = 2;
export const PATH_CMD_CLOSE = 3;

export interface LiveSmootherSession {
  /** Adds a raw sample and returns newly finalized dense points. */
  add(point: InkPoint): InkPoint[];
  /** Current finalized dense points. */
  output(): InkPoint[];
  /** Provisional tail points not yet curved. */
  tail(): InkPoint[];
  /** Encoded PathCommand Float64Array for the current live stroke (output + provisional tail). */
  livePathCommands(width: number): Float64Array;
  /** Finalises remaining segments and returns all dense points. */
  finish(): InkPoint[];
  /** Releases underlying WASM memory. */
  dispose(): void;
}

export interface InkEngineApi {
  readonly backend: 'wasm';
  /** Pressure -> radius in canvas units (exact StrokeGeometry.radius curve). */
  strokeRadius(pressure: number, width: number): number;
  /** Compute dense bounds for a stroke's points and nominal width. */
  strokeBounds(points: InkPoint[], width: number): Rect | null;
  /** Compute CCW non-zero fillable outline commands for a stroke. */
  strokeOutlineCommands(points: InkPoint[], width: number): Float64Array;
  /** Create an incremental Catmull-Rom smoother session for live ink capture. */
  createSmoother(spacing?: number, minInputDistance?: number, pressureSmoothing?: number): LiveSmootherSession;

  /** Pure editing operations (InkOps). */
  erase(strokes: StrokeRecord[], from: Point, to: Point, radius: number): EraseOutcome;
  selectLasso(board: BoardState, polygon: Point[], threshold?: number): string[];
  selectRect(board: BoardState, rect: Rect, threshold?: number): string[];
  hitTest(board: BoardState, point: Point, tolerance: number): string | null;
  translateBoard(board: BoardState, ids: string[], dx: number, dy: number): BoardState;
  resizeRect(frame: Rect, corner: ResizeCorner, to: Point, minSide: number): Rect;
  itemsBelow(board: BoardState, y: number): string[];
  minimumSpaceDelta(board: BoardState, lineY: number, movingIds: string[]): number;

  /** Layout & pagination (InkLayout + PageAssembler). */
  analyzeLayout(board: BoardState, options?: LayoutOptions): LayoutResult;
  assemblePages(blocks: InkBlock[], options?: PageOptions): InkPage[];

  /** .sumink / legacy .inkboard v1/v2 JSON persistence (BoardStore). */
  decodeSuminkJson(jsonText: string): BoardState;
  encodeSuminkJson(board: BoardState, autoCheck?: AutoCheckStateRecord, extensions?: BoardExtensions): string;

  // MARK: - Stage 2: Vector PDF, LaTeX->MathML, AI Parsing & AutoCheck Core

  /** Pure Rust vector PDF 1.4 export (returns null on empty board). */
  exportPdf(board: BoardState, options?: PdfExportOptions): Uint8Array | null;

  /** Mixed prose + LaTeX -> safe HTML with native MathML elements. */
  renderLatexHtml(text: string): string;
  /** Single LaTeX expression -> namespaced `<math>` element. */
  latexToMathMl(latex: string, display: boolean): string;

  /** Transcript cleanup helpers. */
  cleanLatex(reply: string): string;
  cleanMarkdown(reply: string): string;
  stripBlockComments(markdown: string): string;

  /** Block labeling & AI segmentation core helpers. */
  labelingUnits(blocks: InkBlock[]): LabelingUnit[];
  parseBlockLabels(reply: string, units: LabelingUnit[]): BlockLabelRecord[];
  parseBlockSegmentation(reply: string, units: LabelingUnit[]): BlockGroupRecord[];

  /** AutoCheck pure tracking, pagination, and reply parsing helpers. */
  autoCheckUnits(blocks: InkBlock[]): CheckUnit[];
  autoCheckStatus(unit: CheckUnit, checks: BlockCheckRecord[]): CheckUnitStatus;
  autoCheckGrownFrom(unit: CheckUnit, checks: BlockCheckRecord[]): BlockCheckRecord[] | null;
  autoCheckFixedPageIndex(block: InkBlock, fixed: FixedPageRecord[]): number | null;
  autoCheckOpenPages(blocks: InkBlock[], fixed: FixedPageRecord[], options?: PageOptions): InkPage[];
  autoCheckIsFixedPageModified(
    page: FixedPageRecord,
    index: number,
    blocks: InkBlock[],
    fixed: FixedPageRecord[],
  ): boolean;
  autoCheckParseChecks(reply: string, expectedTags: string[]): AutoCheckBlockResult[];
  autoCheckParsePageCheck(reply: string, expectedTags: string[]): AutoCheckPageResult;

  /** Frozen Swift-parity prompt constants. */
  aiPrompts(): AiPromptBundle;
}
