import { useEffect, useLayoutEffect, useState, type RefObject } from 'react';
import { Change, type AppStore } from '../model/store';

/**
 * Keeps `--s` (zoom), `--tx` / `--ty` (canvas → layer offset, px) on a DOM layer above the canvas,
 * written straight to its style on every viewport change — panning never re-renders React, and
 * the layer moves in the same frame as the canvas. Children place themselves with
 * `calc(var(--x) * var(--s) * 1px + var(--tx))`.
 */
export function useViewportVars(store: AppStore, ref: RefObject<HTMLElement | null>): void {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    let last = '';
    const apply = () => {
      const v = store.viewport;
      const key = `${v.scale}:${v.x}:${v.y}`;
      if (key === last) return;
      last = key;
      el.style.setProperty('--s', String(v.scale));
      el.style.setProperty('--tx', `${-v.x * v.scale}px`);
      el.style.setProperty('--ty', `${-v.y * v.scale}px`);
    };
    apply();
    return store.subscribe((changes) => {
      if (changes & (Change.viewport | Change.world)) apply();
    });
  }, [store, ref]);
}

/** The current zoom, re-rendering only when it changes (not while panning). */
export function useZoom(store: AppStore): number {
  const [scale, setScale] = useState(store.viewport.scale);
  useEffect(() => {
    setScale(store.viewport.scale);
    return store.subscribe((changes) => {
      if (changes & Change.viewport) setScale(store.viewport.scale);
    });
  }, [store]);
  return scale;
}

/** Canvas-anchored CSS custom properties (position in canvas units, scaled by the layer vars). */
export function canvasPos(x: number, y: number, extra: Record<string, string | number> = {}): Record<string, string | number> {
  return { '--x': x, '--y': y, ...extra };
}

/** Forwards a wheel / trackpad scroll from a floating card to the canvas below (keeps scrolling smooth). */
export function forwardWheel(e: React.WheelEvent<HTMLElement>): void {
  const stage = e.currentTarget.closest('.canvas-workspace')?.querySelector('.stage');
  if (!stage) return;
  const n = e.nativeEvent;
  stage.dispatchEvent(
    new WheelEvent('wheel', {
      deltaX: n.deltaX,
      deltaY: n.deltaY,
      deltaZ: n.deltaZ,
      deltaMode: n.deltaMode,
      clientX: n.clientX,
      clientY: n.clientY,
      ctrlKey: n.ctrlKey,
      metaKey: n.metaKey,
      shiftKey: n.shiftKey,
      altKey: n.altKey,
      bubbles: true,
      cancelable: true,
    }),
  );
}

/**
 * A palm resting on a floating button while the pen writes (防误触 on) must not press it: the
 * canvas marks the stage with the pointer type of the running gesture.
 */
export function isPalmWhileWriting(e: React.PointerEvent, store: AppStore): boolean {
  if (e.pointerType !== 'touch' || !store.prefs.palmRejection) return false;
  const stage = (e.currentTarget as HTMLElement).closest('.canvas-workspace')?.querySelector<HTMLElement>('.stage');
  return stage?.dataset.gesturePointer === 'pen' && !!stage.dataset.gesture;
}
