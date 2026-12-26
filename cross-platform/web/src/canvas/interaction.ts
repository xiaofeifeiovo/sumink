/** Live gesture state shared by the input pipeline and the renderer (canvas coordinates). */
import type { InkPoint, LiveSmootherSession, Point, Rect, ResizeCorner, StrokeColor } from '../wasm/contract';
import type { Board } from '../model/board';
import type { PressureFeel } from '../model/preferences';
import type { ToolId } from '../model/tools';
import type { PenTool } from './penButtons';
import type { SampledPressure } from './pressure';

export interface DrawGesture {
  kind: 'draw';
  pointerId: number;
  session: LiveSmootherSession;
  width: number;
  color: StrokeColor;
  /** 压感响应 when the stroke began. */
  feel: PressureFeel;
  /**
   * The last sample before `feel` bent it. A sample that lost its pressure repeats this one, so the
   * curve is never applied twice.
   */
  sampled: SampledPressure | null;
  /** Outline of the finalised part, extended incrementally (never rebuilt while writing). */
  committed: Path2D;
  /** Last finalised dense point (start of the provisional tail). */
  lastCommitted: InkPoint | null;
  /** Predicted samples (`getPredictedEvents`), drawn only as part of the provisional tail. */
  predicted: InkPoint[];
  /** Screen-space bounds touched so far (for partial clears). */
  dirty: Rect | null;
}

export interface EraseGesture {
  kind: 'erase';
  pointerId: number;
  before: Board;
  /** `documentEpoch` of `before`: a document replaced mid-gesture is left alone. */
  epoch: number;
  last: Point;
  changed: boolean;
}

export interface LassoGesture {
  kind: 'lasso';
  pointerId: number;
  points: Point[];
}

export interface RectSelectGesture {
  kind: 'rect';
  pointerId: number;
  start: Point;
  current: Point;
}

export interface MoveGesture {
  kind: 'move';
  pointerId: number;
  start: Point;
  dx: number;
  dy: number;
}

export interface ResizeGesture {
  kind: 'resize';
  pointerId: number;
  id: string;
  corner: ResizeCorner;
  original: Rect;
  frame: Rect;
}

export interface InsertSpaceGesture {
  kind: 'insertSpace';
  pointerId: number;
  lineY: number;
  ids: Set<string>;
  minDelta: number;
  delta: number;
  movingBounds: Rect | null;
}

export interface PanGesture {
  kind: 'pan';
  pointerId: number;
  /** Last pointer position in screen px. */
  last: Point;
}

export interface PinchGesture {
  kind: 'pinch';
  /** Pointer ids of the two fingers. */
  ids: [number, number];
  center: Point;
  distance: number;
}

export type Gesture =
  | DrawGesture
  | EraseGesture
  | LassoGesture
  | RectSelectGesture
  | MoveGesture
  | ResizeGesture
  | InsertSpaceGesture
  | PanGesture
  | PinchGesture;

export interface InteractionState {
  gesture: Gesture | null;
  /** Pointer position over the canvas (canvas coordinates), null when outside. */
  hover: Point | null;
  /** Pointer type of the hovering / active pointer. */
  hoverType: string | null;
  spaceDown: boolean;
  /** The pen writes or hovers with its eraser end or side button: this tool instead of the picked one. */
  penTool: PenTool | null;
}

export function createInteractionState(): InteractionState {
  return { gesture: null, hover: null, hoverType: null, spaceDown: false, penTool: null };
}

/** The tool in effect, for the gesture as well as for the cursor and the eraser ring. */
export function effectiveTool(interaction: InteractionState, picked: ToolId): ToolId | 'pan' {
  return interaction.penTool ?? picked;
}

/**
 * Items the static layer leaves out because the overlay draws them: selected ink (accent colour)
 * at rest, and anything being moved, pushed or resized during a gesture. Sets keep their identity
 * across frames so the static stroke batches stay cached.
 */
export function staticExclusions(
  gesture: Gesture | null,
  selection: ReadonlySet<string>,
): { strokes: ReadonlySet<string> | null; images: ReadonlySet<string> | null } {
  const selected = selection.size > 0 ? selection : null;
  switch (gesture?.kind) {
    case 'insertSpace':
      return { strokes: gesture.ids, images: gesture.ids };
    case 'move':
      return { strokes: selected, images: selected };
    case 'resize':
      return { strokes: selected, images: selected };
    default:
      return { strokes: selected, images: null };
  }
}
