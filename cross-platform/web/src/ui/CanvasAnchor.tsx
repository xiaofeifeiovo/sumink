import { forwardRef } from 'react';
import type { Rect } from '../wasm/contract';
import type { AppStore } from '../model/store';
import { useStoreChanges } from './useAi';

/**
 * Invisible box over a canvas rectangle (inside `.canvas-workspace`, so its client rect is right
 * whatever the split view does) used as a `Popover` anchor. Re-renders on pan / zoom only while
 * mounted with a rect; `revisionOf` gives the matching `Popover.revision`.
 */
export const CanvasAnchor = forwardRef<HTMLDivElement, { store: AppStore; rect: Rect | null; corner?: 'bottomRight' | 'whole' }>(
  function CanvasAnchor({ store, rect, corner = 'whole' }, ref) {
    useStoreChanges(store);
    const r = screenRect(store, rect, corner);
    return <div ref={ref} className="popover-anchor" style={{ left: r.x, top: r.y, width: r.width, height: r.height }} aria-hidden="true" />;
  },
);

export function screenRect(store: AppStore, rect: Rect | null, corner: 'bottomRight' | 'whole' = 'whole'): Rect {
  if (!rect) return { x: -100, y: -100, width: 0, height: 0 };
  const scale = store.viewport.scale;
  const p = store.canvasToScreen({ x: rect.x, y: rect.y });
  const full = { x: p.x, y: p.y, width: rect.width * scale, height: rect.height * scale };
  if (corner === 'bottomRight') return { x: full.x + full.width - 1, y: full.y + full.height, width: 1, height: 1 };
  return full;
}

export function revisionOf(store: AppStore, rect: Rect | null, corner: 'bottomRight' | 'whole' = 'whole'): string {
  const r = screenRect(store, rect, corner);
  return `${Math.round(r.x)},${Math.round(r.y)},${Math.round(r.width)},${Math.round(r.height)}`;
}
