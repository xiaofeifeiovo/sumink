/**
 * The stroke being written: samples → pressure → smoothing → outline. The canvas and the 试写区 of
 * 设置 share it, so what one feels there is exactly what the pen does on the board. This is the
 * low-latency path: no React, and preferences are only read by `beginInk`.
 */
import type { InkEngineApi, InkPoint, Point, StrokeColor } from '../wasm/contract';
import { commandsToPath2D } from '../wasm/path2d';
import type { PressureFeel } from '../model/preferences';
import type { DrawGesture } from './interaction';
import { MOUSE_PRESSURE, applyPressureFeel, readNativePressure, samplePressureOf } from './pressure';

export interface InkPen {
  width: number;
  color: StrokeColor;
  feel: PressureFeel;
}

/** Starts a stroke; `scale` is the screen size of one unit of the surface. */
export function beginInk(engine: InkEngineApi, pointerId: number, pen: InkPen, scale: number): DrawGesture {
  return {
    kind: 'draw',
    pointerId,
    session: engine.createSmoother(Math.min(1, Math.max(0.25, 1 / scale)), 0.5 / scale),
    width: pen.width,
    color: { ...pen.color },
    feel: pen.feel,
    sampled: null,
    committed: new Path2D(),
    lastCommitted: null,
    predicted: [],
    dirty: null,
  };
}

export interface InkSampleContext {
  /** Client px → units of the surface. */
  toSurface(clientX: number, clientY: number): Point;
  /** See `WebkitForce`. */
  webkitForcePressure: number | null;
  /** True for the `pointerdown` that starts the stroke. */
  isDownEvent: boolean;
}

/** Feeds the coalesced samples of an event to the smoother and extends the outline incrementally. */
export function addInkSamples(engine: InkEngineApi, g: DrawGesture, e: PointerEvent, context: InkSampleContext): void {
  const nativeState = readNativePressure();
  const now = performance.now();
  // What a sample without pressure repeats: the stroke's own (smoothed) ink pressure, which is the
  // sampled one only while no curve is applied.
  let lastPressure = (g.feel === 'standard' ? g.lastCommitted?.pressure : g.sampled?.pressure) ?? null;
  let inkPressure = MOUSE_PRESSURE;
  for (const sample of coalescedEvents(e)) {
    const sampled = samplePressureOf({
      pointerType: sample.pointerType || e.pointerType,
      samplePressure: sample.pressure,
      parentPressure: e.pressure,
      lastPressure,
      lastSource: g.sampled?.source,
      webkitForcePressure: context.webkitForcePressure,
      nativeState,
      isDownEvent: context.isDownEvent,
      now,
    });
    g.sampled = sampled;
    lastPressure = sampled.pressure;
    inkPressure = applyPressureFeel(sampled, g.feel);
    const added = g.session.add({ ...context.toSurface(sample.clientX, sample.clientY), pressure: inkPressure });
    if (added.length > 0) {
      const segment = g.lastCommitted ? [g.lastCommitted, ...added] : added;
      g.committed.addPath(commandsToPath2D(engine.strokeOutlineCommands(segment, g.width)));
      g.lastCommitted = added[added.length - 1];
    }
  }
  const predicted = typeof e.getPredictedEvents === 'function' ? e.getPredictedEvents() : [];
  const pressure = g.lastCommitted?.pressure ?? inkPressure;
  g.predicted = predicted.slice(0, 3).map((p) => ({ ...context.toSurface(p.clientX, p.clientY), pressure }));
}

/** Provisional part: from the last finalised point through the raw tail and predicted samples. */
export function provisionalTail(engine: InkEngineApi, g: DrawGesture): Path2D | null {
  const points: InkPoint[] = [];
  if (g.lastCommitted) points.push(g.lastCommitted);
  for (const p of g.session.tail()) points.push(p);
  for (const p of g.predicted) points.push(p);
  if (points.length < 2) return null;
  return commandsToPath2D(engine.strokeOutlineCommands(points, g.width));
}

export function coalescedEvents(e: PointerEvent): PointerEvent[] {
  if (typeof e.getCoalescedEvents === 'function') {
    const events = e.getCoalescedEvents();
    if (events.length > 0) return events;
  }
  return [e];
}
