/**
 * Unified pressure resolution across Web / PWA and the macOS Tauri native bridge.
 *
 * Pressure sources (highest priority first):
 *  1. Native macOS `NSEvent` bridge (`window.__SUMINK_NATIVE_PRESSURE__`, pushed by Tauri's
 *     AppKit local event monitor): recovers real `tabletPoint` (Wacom / Huion / XP-Pen / Sidecar
 *     Apple Pencil) and `NSEventTypePressure` (Force Touch trackpad) readings that `WKWebView`
 *     otherwise flattens to `pointerType: 'mouse'` or constant `0.5` / `0`.
 *  2. Standard W3C `PointerEvent.pressure` for `'pen'` and `'touch'`, with fallback from a
 *     coalesced sub-event to its parent event (and previous stroke pressure) when a browser drops
 *     intermediate coalesced pressures to `0`. A touch at exactly `0.5` is kept as it is but counts
 *     as a constant: that is what the standard prescribes for a touchscreen without pressure.
 *  3. Safari / WebKit proprietary Force Touch (`webkitmouseforcechanged` → `event.webkitForce`)
 *     for `'mouse'` pointers on macOS browsers outside Tauri.
 *  4. Constant medium fallback (`0.6`, matching macOS native `CanvasView`) for plain mice.
 *
 * The user's 压感响应 (`applyPressureFeel`) then bends pressures that were really sampled; the bent
 * value is what the stroke stores, so boards look the same whatever the setting is later.
 */
import type { PressureFeel } from '../model/preferences';

export const MOUSE_PRESSURE = 0.6;
export const MIN_PEN_PRESSURE = 0.02;
export const DEFAULT_PEN_PRESSURE = 0.5;
/** What the Pointer Events standard has every contact report whose hardware measures no pressure. */
export const FLAT_TOUCH_PRESSURE = 0.5;

/**
 * Grace window (ms) after native `LeftMouseUp` (`down: false`) during which an in-flight
 * `pointermove` still keeps the stroke's last native pressure instead of snapping to `0.6`.
 */
export const NATIVE_UP_GRACE_MS = 250;

export type NativePressureSource = 'tablet' | 'trackpad' | 'mouse';

/** Where an ink pressure came from; `fallback` is a constant, the device reported nothing usable. */
export type PressureSource = 'tablet' | 'trackpad' | 'pointer' | 'webkitForce' | 'fallback';

/** The pressure of one sample before 压感响应 is applied. */
export interface SampledPressure {
  /** Normalised, `[0.02, 1]`. */
  pressure: number;
  source: PressureSource;
}

export interface NativePressureState {
  /** Normalised pressure in `[0.02, 1]`, or `null` for a plain mouse. */
  pressure: number | null;
  /** Origin of the latest macOS `NSEvent` reading. */
  source: NativePressureSource;
  /** Whether the native button / pen tip is currently pressed. */
  down: boolean;
  /** Monotonic sequence counter bumped on each native push. */
  seq: number;
  /** `performance.now()` timestamp recorded in JS when this update arrived. */
  updatedAt: number;
}

declare global {
  interface Window {
    __SUMINK_NATIVE_PRESSURE__?: NativePressureState;
  }
}

export interface WebKitForceMouseEvent extends MouseEvent {
  readonly webkitForce?: number;
}

/** Reads the latest native pressure state pushed by the macOS Tauri shell, if any. */
export function readNativePressure(): NativePressureState | null {
  if (typeof window === 'undefined') return null;
  const state = window.__SUMINK_NATIVE_PRESSURE__;
  if (!state || typeof state !== 'object') return null;
  return state;
}

/**
 * Maps WebKit's `event.webkitForce` (`stage + pressure`) to the same `[0.25, 1.0]` curve used by
 * native macOS `CanvasView.pressureChange(with:)`:
 *
 *  - stage 1 (`[downThreshold, forceThreshold)`): `0.25 + 0.6 * p` (`0.25 .. 0.85`)
 *  - stage 2+ (`>= forceThreshold`):              `0.85 + 0.15 * p` (`0.85 .. 1.00`)
 *
 * Returns `null` when `force < downThreshold` (resting / released, stage 0).
 */
export function normalizeWebkitForce(
  force: number,
  downThreshold = webkitForceThreshold('WEBKIT_FORCE_AT_MOUSE_DOWN', 1),
  forceThreshold = webkitForceThreshold('WEBKIT_FORCE_AT_FORCE_MOUSE_DOWN', 2),
): number | null {
  if (!Number.isFinite(force) || force < downThreshold) return null;
  const span = Math.max(1e-3, forceThreshold - downThreshold);
  if (force < forceThreshold) {
    const p = clamp01((force - downThreshold) / span);
    return 0.25 + 0.6 * p;
  }
  const p = clamp01((force - forceThreshold) / span);
  return 0.85 + 0.15 * p;
}

function webkitForceThreshold(
  name: 'WEBKIT_FORCE_AT_MOUSE_DOWN' | 'WEBKIT_FORCE_AT_FORCE_MOUSE_DOWN',
  fallback: number,
): number {
  if (typeof MouseEvent === 'undefined') return fallback;
  const value = (MouseEvent as unknown as Record<string, unknown>)[name];
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

function clamp01(v: number): number {
  return Math.min(1, Math.max(0, v));
}

function clampPen(v: number): number {
  return Math.max(MIN_PEN_PRESSURE, Math.min(1, v));
}

/** Legacy 2-argument helper kept for compatibility and simple pointer tests. */
export function pointerPressure(pointerType: string, pressure: number): number {
  if (pointerType === 'pen') return pressure > 0 ? clampPen(pressure) : DEFAULT_PEN_PRESSURE;
  if (pointerType === 'touch') return pressure > 0 ? Math.min(1, pressure) : MOUSE_PRESSURE;
  return MOUSE_PRESSURE;
}

export interface PressureSampleInput {
  pointerType: string;
  /** Pressure on the individual coalesced sample (or the event itself). */
  samplePressure: number;
  /** Pressure on the parent `PointerEvent` (fallback if a coalesced sub-event reports `0`). */
  parentPressure?: number;
  /** Last committed pressure in the active stroke (prevents transient `0` drops from spiking). */
  lastPressure?: number | null;
  /** Where the previous sample of the stroke came from: a repeated constant stays a constant. */
  lastSource?: PressureSource;
  /** Active Force Touch pressure from `webkitmouseforcechanged` (Safari / WebKit). */
  webkitForcePressure?: number | null;
  /** Latest macOS native `NSEvent` state pushed by Tauri, if running in Tauri macOS. */
  nativeState?: NativePressureState | null;
  /** True on `pointerdown`, false on `pointermove`. */
  isDownEvent?: boolean;
  /** Current `performance.now()` timestamp (injectable for tests). */
  now?: number;
}

function activeNative(
  state: NativePressureState | null | undefined,
  isDownEvent: boolean,
  now: number,
): NativePressureState | null {
  if (!state || typeof state.pressure !== 'number' || !Number.isFinite(state.pressure)) return null;
  if (state.down) return state;
  if (!isDownEvent && now - state.updatedAt <= NATIVE_UP_GRACE_MS) return state;
  return null;
}

/** Resolves the pressure of a single pointer sample and where it came from. */
export function samplePressureOf(input: PressureSampleInput): SampledPressure {
  const {
    pointerType,
    samplePressure,
    parentPressure = 0,
    lastPressure = null,
    lastSource,
    webkitForcePressure = null,
    nativeState = null,
    isDownEvent = false,
    now = typeof performance !== 'undefined' ? performance.now() : 0,
  } = input;

  if (pointerType !== 'touch') {
    const native = activeNative(nativeState, isDownEvent, now);
    if (native) {
      // macOS AppKit `tabletPoint` is authoritative even when WKWebView maps the stylus to
      // `'mouse'` or flattens `'pen'` pressure to constant `0.5` / `0`.
      if (native.source === 'tablet') return { pressure: clampPen(native.pressure!), source: 'tablet' };
      if (native.source === 'trackpad' && pointerType === 'mouse') return { pressure: clampPen(native.pressure!), source: 'trackpad' };
    }
  }

  if (pointerType === 'pen') {
    if (samplePressure > 0) return { pressure: clampPen(samplePressure), source: 'pointer' };
    if (parentPressure > 0) return { pressure: clampPen(parentPressure), source: 'pointer' };
    if (lastPressure !== null && Number.isFinite(lastPressure) && lastPressure > 0) return { pressure: clampPen(lastPressure), source: lastSource ?? 'pointer' };
    return { pressure: DEFAULT_PEN_PRESSURE, source: 'fallback' };
  }

  if (pointerType === 'touch') {
    const pressure = samplePressure > 0 ? samplePressure : parentPressure;
    if (!(pressure > 0)) return { pressure: MOUSE_PRESSURE, source: 'fallback' };
    // Once a stroke has reported anything but 0.5 the screen does measure pressure, and a 0.5 on the
    // way is a reading like its neighbours: treating it as a constant would put a notch in the stroke.
    const flat = pressure === FLAT_TOUCH_PRESSURE && lastSource !== 'pointer';
    return { pressure: Math.min(1, pressure), source: flat ? 'fallback' : 'pointer' };
  }

  if (webkitForcePressure !== null && Number.isFinite(webkitForcePressure)) {
    return { pressure: clampPen(webkitForcePressure), source: 'webkitForce' };
  }
  return { pressure: MOUSE_PRESSURE, source: 'fallback' };
}

/** Resolves the normalised `[0.02, 1]` ink pressure for a single pointer sample. */
export function resolveSamplePressure(input: PressureSampleInput): number {
  return samplePressureOf(input).pressure;
}

const FEEL_EXPONENTS: Record<Exclude<PressureFeel, 'off'>, number> = { soft: 0.7, standard: 1, firm: 1.4 };

/**
 * 压感响应: the ink pressure of a sample. `standard` returns the sampled value untouched; 柔和 and 偏硬
 * bend it, but never a constant that stands in for a missing pressure (a plain mouse stays at 0.6);
 * 关闭 writes every stroke at that same medium pressure.
 */
export function applyPressureFeel(sample: SampledPressure, feel: PressureFeel): number {
  if (feel === 'off') return MOUSE_PRESSURE;
  if (feel === 'standard' || sample.source === 'fallback') return sample.pressure;
  return clampPen(sample.pressure ** FEEL_EXPONENTS[feel]);
}
