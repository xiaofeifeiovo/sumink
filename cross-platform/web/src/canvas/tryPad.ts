/**
 * The 试写区 of 设置: a small canvas that samples, bends and smooths exactly like the board's pen
 * (`liveInk.ts`) but keeps its ink to itself. It is handed an engine and a pen, never the store, so it
 * cannot touch the document. Framework-free; the page writes the readings into the DOM directly.
 */
import type { InkEngineApi } from '../wasm/contract';
import { commandsToPath2D } from '../wasm/path2d';
import { colorToCss } from '../model/color';
import type { Preferences } from '../model/preferences';
import type { DrawGesture } from './interaction';
import { addInkSamples, beginInk, provisionalTail } from './liveInk';
import { penPart, penToolFor } from './penButtons';
import { MOUSE_PRESSURE, applyPressureFeel, type PressureSource } from './pressure';
import { WebkitForce } from './webkitForce';

export type TryPadPen = Pick<Preferences, 'penWidth' | 'penColor' | 'pressureFeel' | 'penEraserTip' | 'penBarrel'>;

/** What the last sample was, for the line under the pad. */
export interface TryPadReading {
  pointerType: string;
  /** The part of the pen in use, recognized or not set to do anything. */
  part: 'tip' | 'eraser' | 'barrel';
  source: PressureSource;
  /** As sampled. */
  pressure: number;
  /** After 压感响应: what a stroke on the board would store. */
  ink: number;
}

export interface TryPadOptions {
  engine: InkEngineApi;
  /** Read once when a stroke begins, as on the board. */
  pen(): TryPadPen;
  /** Called for every pointer event of a stroke (no React state here). */
  onReading(reading: TryPadReading): void;
  /** The first ink appeared (while it is still being written), or all of it is gone. */
  onInkChange(hasInk: boolean): void;
}

export class TryPad {
  private readonly ctx: CanvasRenderingContext2D | null;
  private readonly force: WebkitForce;
  private strokes: { path: Path2D; css: string }[] = [];
  private gesture: DrawGesture | null = null;
  private pointerType = '';
  private part: TryPadReading['part'] = 'tip';
  /** False while the eraser end or side button does something the pad has no use for. */
  private inking = false;
  private hasInk = false;
  private origin = { left: 0, top: 0 };
  private dpr = 1;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly options: TryPadOptions,
  ) {
    this.ctx = canvas.getContext('2d', { desynchronized: true }) ?? canvas.getContext('2d');
    this.force = new WebkitForce(canvas, () => this.gesture !== null);
  }

  attach(): () => void {
    const { canvas } = this;
    const on = <K extends keyof HTMLElementEventMap>(type: K, fn: (e: HTMLElementEventMap[K]) => void) => {
      canvas.addEventListener(type, fn as EventListener, { passive: false });
      return () => canvas.removeEventListener(type, fn as EventListener);
    };
    const offs = [
      on('pointerdown', (e) => this.down(e)),
      on('pointermove', (e) => this.move(e)),
      on('pointerup', (e) => this.up(e)),
      on('pointercancel', (e) => this.up(e)),
      on('contextmenu', (e) => e.preventDefault()),
      this.force.attach(),
    ];
    return () => {
      offs.forEach((off) => off());
      this.drop();
    };
  }

  resize(width: number, height: number, dpr: number): void {
    this.dpr = Math.max(1, Math.min(dpr || 1, 3));
    this.canvas.width = Math.max(1, Math.round(width * this.dpr));
    this.canvas.height = Math.max(1, Math.round(height * this.dpr));
    this.paint();
  }

  clear(): void {
    this.drop();
    this.strokes = [];
    this.paint();
    this.reportInk();
  }

  private down(e: PointerEvent): void {
    e.preventDefault();
    if (this.gesture) {
      // As on the board: the pen takes over from a palm that landed first.
      if (e.pointerType !== 'pen' || this.pointerType !== 'touch') return;
      this.drop();
    }
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    try {
      this.canvas.setPointerCapture(e.pointerId);
    } catch {
      // Synthetic events can't be captured.
    }
    const { left, top } = this.canvas.getBoundingClientRect();
    this.origin = { left, top };
    const pen = this.options.pen();
    this.pointerType = e.pointerType;
    this.part = penPart(e);
    this.inking = penToolFor(e, pen) === null;
    this.gesture = beginInk(this.options.engine, e.pointerId, { width: pen.penWidth, color: pen.penColor, feel: pen.pressureFeel }, 1);
    this.sample(this.gesture, e, true);
    this.reportInk();
  }

  private move(e: PointerEvent): void {
    if (this.gesture?.pointerId !== e.pointerId) return;
    e.preventDefault();
    this.sample(this.gesture, e, false);
  }

  private up(e: PointerEvent): void {
    const g = this.gesture;
    if (g?.pointerId !== e.pointerId) return;
    const points = g.session.finish();
    this.drop();
    if (this.inking && points.length > 0) {
      this.strokes.push({ path: commandsToPath2D(this.options.engine.strokeOutlineCommands(points, g.width)), css: colorToCss(g.color) });
    }
    this.paint();
    this.reportInk();
  }

  private sample(g: DrawGesture, e: PointerEvent, isDownEvent: boolean): void {
    addInkSamples(this.options.engine, g, e, {
      toSurface: (x, y) => ({ x: x - this.origin.left, y: y - this.origin.top }),
      webkitForcePressure: this.force.pressure,
      isDownEvent,
    });
    if (this.inking) this.paint();
    const sampled = g.sampled ?? { pressure: MOUSE_PRESSURE, source: 'fallback' as const };
    this.options.onReading({ pointerType: this.pointerType, part: this.part, ...sampled, ink: applyPressureFeel(sampled, g.feel) });
  }

  private reportInk(): void {
    const hasInk = this.strokes.length > 0 || (this.gesture !== null && this.inking);
    if (hasInk === this.hasInk) return;
    this.hasInk = hasInk;
    this.options.onInkChange(hasInk);
  }

  /** Ends the stroke going on without keeping it. */
  private drop(): void {
    this.gesture?.session.dispose();
    this.gesture = null;
    this.force.release();
  }

  private paint(): void {
    const { ctx, canvas } = this;
    if (!ctx) return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    for (const { path, css } of this.strokes) {
      ctx.fillStyle = css;
      ctx.fill(path, 'nonzero');
    }
    const g = this.gesture;
    if (!g || !this.inking) return;
    ctx.fillStyle = colorToCss(g.color);
    ctx.fill(g.committed, 'nonzero');
    const tail = provisionalTail(this.options.engine, g);
    if (tail) ctx.fill(tail, 'nonzero');
  }
}
