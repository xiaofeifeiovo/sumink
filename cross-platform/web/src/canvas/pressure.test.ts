import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PEN_PRESSURE,
  FLAT_TOUCH_PRESSURE,
  MIN_PEN_PRESSURE,
  MOUSE_PRESSURE,
  NATIVE_UP_GRACE_MS,
  applyPressureFeel,
  normalizeWebkitForce,
  pointerPressure,
  resolveSamplePressure,
  samplePressureOf,
  type NativePressureState,
} from './pressure';

describe('normalizeWebkitForce', () => {
  it('returns null below the click threshold or for non-finite input', () => {
    expect(normalizeWebkitForce(0, 1, 2)).toBeNull();
    expect(normalizeWebkitForce(0.99, 1, 2)).toBeNull();
    expect(normalizeWebkitForce(Number.NaN, 1, 2)).toBeNull();
  });

  it('matches the native macOS CanvasView piecewise linear curve', () => {
    expect(normalizeWebkitForce(1.0, 1, 2)).toBeCloseTo(0.25, 6);
    expect(normalizeWebkitForce(1.5, 1, 2)).toBeCloseTo(0.55, 6);
    expect(normalizeWebkitForce(2.0, 1, 2)).toBeCloseTo(0.85, 6);
    expect(normalizeWebkitForce(2.5, 1, 2)).toBeCloseTo(0.925, 6);
    expect(normalizeWebkitForce(3.0, 1, 2)).toBeCloseTo(1.0, 6);
    expect(normalizeWebkitForce(4.0, 1, 2)).toBeCloseTo(1.0, 6);
  });
});

describe('resolveSamplePressure', () => {
  it('uses WebKit Force Touch pressure for mouse pointers on macOS browsers', () => {
    const p = resolveSamplePressure({
      pointerType: 'mouse',
      samplePressure: 0.5,
      webkitForcePressure: 0.91,
    });
    expect(p).toBeCloseTo(0.91, 6);
  });

  it('keeps constant 0.6 for plain mice without Force Touch or native pressure', () => {
    expect(
      resolveSamplePressure({
        pointerType: 'mouse',
        samplePressure: 0.5,
      }),
    ).toBe(MOUSE_PRESSURE);
  });

  it('recovers macOS native tablet pressure even when WKWebView reports mouse or flat pen 0.5', () => {
    const nativeTablet: NativePressureState = {
      pressure: 0.22,
      source: 'tablet',
      down: true,
      seq: 1,
      updatedAt: 1000,
    };

    expect(
      resolveSamplePressure({
        pointerType: 'mouse',
        samplePressure: 0.5,
        nativeState: nativeTablet,
        isDownEvent: true,
        now: 1005,
      }),
    ).toBeCloseTo(0.22, 6);

    expect(
      resolveSamplePressure({
        pointerType: 'pen',
        samplePressure: 0.5,
        parentPressure: 0.5,
        nativeState: nativeTablet,
        isDownEvent: false,
        now: 1010,
      }),
    ).toBeCloseTo(0.22, 6);
  });

  it('uses macOS native Force Touch trackpad pressure on mouse pointers', () => {
    const nativeTrackpad: NativePressureState = {
      pressure: 0.88,
      source: 'trackpad',
      down: true,
      seq: 2,
      updatedAt: 2000,
    };

    expect(
      resolveSamplePressure({
        pointerType: 'mouse',
        samplePressure: 0.5,
        webkitForcePressure: 0.4,
        nativeState: nativeTrackpad,
        now: 2010,
      }),
    ).toBeCloseTo(0.88, 6);

    // Native trackpad reading does not override a genuine touch event.
    expect(
      resolveSamplePressure({
        pointerType: 'touch',
        samplePressure: 0.35,
        nativeState: nativeTrackpad,
        now: 2010,
      }),
    ).toBeCloseTo(0.35, 6);
  });

  it('keeps native pressure during the short post-up grace window for trailing moves only', () => {
    const lifted: NativePressureState = {
      pressure: 0.18,
      source: 'tablet',
      down: false,
      seq: 5,
      updatedAt: 5000,
    };

    // Trailing pointermove within grace window keeps the tapered pressure.
    expect(
      resolveSamplePressure({
        pointerType: 'mouse',
        samplePressure: 0.5,
        nativeState: lifted,
        isDownEvent: false,
        now: 5000 + NATIVE_UP_GRACE_MS - 10,
      }),
    ).toBeCloseTo(0.18, 6);

    // Brand new pointerdown ignores a lifted native state.
    expect(
      resolveSamplePressure({
        pointerType: 'mouse',
        samplePressure: 0.5,
        nativeState: lifted,
        isDownEvent: true,
        now: 5010,
      }),
    ).toBe(MOUSE_PRESSURE);

    // Expired post-up reading falls back cleanly.
    expect(
      resolveSamplePressure({
        pointerType: 'mouse',
        samplePressure: 0.5,
        nativeState: lifted,
        isDownEvent: false,
        now: 5000 + NATIVE_UP_GRACE_MS + 50,
      }),
    ).toBe(MOUSE_PRESSURE);
  });

  it('does not time out while native button/pen remains continuously held down', () => {
    const held: NativePressureState = {
      pressure: 0.77,
      source: 'tablet',
      down: true,
      seq: 3,
      updatedAt: 1000,
    };
    expect(
      resolveSamplePressure({
        pointerType: 'mouse',
        samplePressure: 0.5,
        nativeState: held,
        isDownEvent: false,
        now: 12_000,
      }),
    ).toBeCloseTo(0.77, 6);
  });

  it('falls back from zero coalesced pen samples to parent event pressure then lastPressure', () => {
    expect(
      resolveSamplePressure({
        pointerType: 'pen',
        samplePressure: 0,
        parentPressure: 0.64,
        lastPressure: 0.3,
      }),
    ).toBeCloseTo(0.64, 6);

    expect(
      resolveSamplePressure({
        pointerType: 'pen',
        samplePressure: 0,
        parentPressure: 0,
        lastPressure: 0.3,
      }),
    ).toBeCloseTo(0.3, 6);

    expect(
      resolveSamplePressure({
        pointerType: 'pen',
        samplePressure: 0,
        parentPressure: 0,
        lastPressure: null,
      }),
    ).toBe(DEFAULT_PEN_PRESSURE);
  });

  it('clamps pen pressure floor and preserves pointerPressure helper compatibility', () => {
    expect(pointerPressure('pen', 0.001)).toBe(MIN_PEN_PRESSURE);
    expect(pointerPressure('pen', 0)).toBe(DEFAULT_PEN_PRESSURE);
    expect(pointerPressure('touch', 0)).toBe(MOUSE_PRESSURE);
    expect(pointerPressure('mouse', 0.9)).toBe(MOUSE_PRESSURE);
  });
});

describe('samplePressureOf', () => {
  const native = (source: NativePressureState['source'], pressure: number | null): NativePressureState => ({ pressure, source, down: true, seq: 1, updatedAt: 0 });

  it('names the source of the pressure', () => {
    expect(samplePressureOf({ pointerType: 'pen', samplePressure: 0.4 })).toEqual({ pressure: 0.4, source: 'pointer' });
    expect(samplePressureOf({ pointerType: 'mouse', samplePressure: 0.5, nativeState: native('tablet', 0.3) })).toEqual({ pressure: 0.3, source: 'tablet' });
    expect(samplePressureOf({ pointerType: 'mouse', samplePressure: 0.5, nativeState: native('trackpad', 0.7) })).toEqual({ pressure: 0.7, source: 'trackpad' });
    expect(samplePressureOf({ pointerType: 'mouse', samplePressure: 0.5, webkitForcePressure: 0.8 })).toEqual({ pressure: 0.8, source: 'webkitForce' });
    expect(samplePressureOf({ pointerType: 'mouse', samplePressure: 0.5, nativeState: native('mouse', null) })).toEqual({ pressure: MOUSE_PRESSURE, source: 'fallback' });
  });

  it('a constant that is repeated stays a constant', () => {
    const first = samplePressureOf({ pointerType: 'pen', samplePressure: 0 });
    expect(first).toEqual({ pressure: DEFAULT_PEN_PRESSURE, source: 'fallback' });
    expect(samplePressureOf({ pointerType: 'pen', samplePressure: 0, lastPressure: first.pressure, lastSource: first.source })).toEqual(first);
    expect(samplePressureOf({ pointerType: 'pen', samplePressure: 0, lastPressure: 0.3 }).source).toBe('pointer');
  });

  describe('a finger', () => {
    const flat = { pressure: FLAT_TOUCH_PRESSURE, source: 'fallback' };

    it('at exactly 0.5 is on a screen without pressure: the value is kept, but it is a constant', () => {
      const first = samplePressureOf({ pointerType: 'touch', samplePressure: 0.5, isDownEvent: true });
      expect(first).toEqual(flat);
      expect(samplePressureOf({ pointerType: 'touch', samplePressure: 0.5, lastPressure: first.pressure, lastSource: first.source })).toEqual(flat);
      // A coalesced sample may have lost even that.
      expect(samplePressureOf({ pointerType: 'touch', samplePressure: 0, parentPressure: 0.5 })).toEqual(flat);
      expect(samplePressureOf({ pointerType: 'touch', samplePressure: 0 })).toEqual({ pressure: MOUSE_PRESSURE, source: 'fallback' });
    });

    it('that presses with a varying force is really sampled, also on the way through 0.5', () => {
      for (const pressure of [0.02, 0.35, 0.499, 0.501, 1]) {
        expect(samplePressureOf({ pointerType: 'touch', samplePressure: pressure })).toEqual({ pressure, source: 'pointer' });
        expect(samplePressureOf({ pointerType: 'touch', samplePressure: 0, parentPressure: pressure })).toEqual({ pressure, source: 'pointer' });
      }
      expect(samplePressureOf({ pointerType: 'touch', samplePressure: 0.5, lastPressure: 0.47, lastSource: 'pointer' })).toEqual({ pressure: 0.5, source: 'pointer' });
    });

    it('does not change what 0.5 means for a pen, which is a pressure like any other', () => {
      expect(samplePressureOf({ pointerType: 'pen', samplePressure: 0.5, isDownEvent: true })).toEqual({ pressure: 0.5, source: 'pointer' });
      expect(samplePressureOf({ pointerType: 'pen', samplePressure: 0, parentPressure: 0.5 })).toEqual({ pressure: 0.5, source: 'pointer' });
    });
  });
});

describe('applyPressureFeel', () => {
  const pen = (pressure: number) => ({ pressure, source: 'pointer' as const });
  const range = Array.from({ length: 50 }, (_, i) => 0.02 + (i * 0.98) / 49);

  it('标准 changes nothing, bit for bit', () => {
    for (const p of range) expect(applyPressureFeel(pen(p), 'standard')).toBe(p);
  });

  it('柔和 is never lighter and 偏硬 never heavier than 标准; both keep the order and the range', () => {
    let soft = 0;
    let firm = 0;
    for (const p of range) {
      const s = applyPressureFeel(pen(p), 'soft');
      const f = applyPressureFeel(pen(p), 'firm');
      expect(s).toBeGreaterThanOrEqual(p);
      expect(f).toBeLessThanOrEqual(Math.max(p, MIN_PEN_PRESSURE));
      expect(s).toBeGreaterThan(soft);
      expect(f).toBeGreaterThanOrEqual(firm);
      for (const v of [s, f]) {
        expect(v).toBeGreaterThanOrEqual(MIN_PEN_PRESSURE);
        expect(v).toBeLessThanOrEqual(1);
      }
      [soft, firm] = [s, f];
    }
    expect(applyPressureFeel(pen(1), 'soft')).toBe(1);
    expect(applyPressureFeel(pen(1), 'firm')).toBe(1);
    expect(applyPressureFeel(pen(0.5), 'soft')).toBeCloseTo(0.6156, 4);
    expect(applyPressureFeel(pen(0.5), 'firm')).toBeCloseTo(0.3789, 4);
  });

  it('关闭 is always 0.6; a constant without a real pressure is never bent', () => {
    for (const p of [0.02, 0.5, 1]) expect(applyPressureFeel(pen(p), 'off')).toBe(MOUSE_PRESSURE);
    for (const feel of ['off', 'soft', 'standard', 'firm'] as const) {
      expect(applyPressureFeel({ pressure: MOUSE_PRESSURE, source: 'fallback' }, feel)).toBe(MOUSE_PRESSURE);
    }
    const finger = samplePressureOf({ pointerType: 'touch', samplePressure: 0.5 });
    for (const feel of ['soft', 'standard', 'firm'] as const) expect(applyPressureFeel(finger, feel)).toBe(FLAT_TOUCH_PRESSURE);
    expect(applyPressureFeel(finger, 'off')).toBe(MOUSE_PRESSURE);
  });
});
