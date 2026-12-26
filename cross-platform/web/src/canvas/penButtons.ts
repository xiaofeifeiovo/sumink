/**
 * The eraser end and the side button of a pen. Pointer Events reports them as the mouse buttons 5 and
 * 2 (`buttons` bits 32 and 2) of the pointer that touches down.
 */
import type { PenBarrelAction, Preferences } from '../model/preferences';
import type { PlatformInfo } from '../platform/types';
import { detectMobileOs } from '../platform/webAdapter';

/** What a pen does with its eraser end or side button instead of the tool picked in the toolbar. */
export type PenTool = Exclude<PenBarrelAction, 'tip'>;

type PenButtonState = Pick<PointerEvent, 'pointerType' | 'button' | 'buttons'>;

const ERASER = { button: 5, mask: 32 } as const;
const BARREL = { button: 2, mask: 2 } as const;

const holds = (e: PenButtonState, which: { button: number; mask: number }) => e.button === which.button || (e.buttons & which.mask) !== 0;

/** The part of the pen in use, whatever it is set to do. */
export function penPart(e: PenButtonState): 'tip' | 'eraser' | 'barrel' {
  if (e.pointerType !== 'pen') return 'tip';
  return holds(e, ERASER) ? 'eraser' : holds(e, BARREL) ? 'barrel' : 'tip';
}

/** The temporary tool of a pen; null: the tool picked in the toolbar. */
export function penToolFor(e: PenButtonState, prefs: Pick<Preferences, 'penEraserTip' | 'penBarrel'>): PenTool | null {
  switch (penPart(e)) {
    case 'eraser':
      return prefs.penEraserTip ? 'eraser' : null;
    case 'barrel':
      return prefs.penBarrel === 'tip' ? null : prefs.penBarrel;
    default:
      return null;
  }
}

/**
 * Whether the app can tell these parts at all. Not in the macOS app, where WKWebView turns a tablet
 * pen into a plain mouse, nor on iPads: Apple Pencil has neither.
 */
export function supportsPenButtons(info: Pick<PlatformInfo, 'runtime' | 'os'>, device: { userAgent: string; maxTouchPoints: number } | null = typeof navigator === 'undefined' ? null : navigator): boolean {
  if (info.os === 'ios' || (info.runtime === 'tauri' && info.os === 'macos')) return false;
  // Safari on an iPad: the browser only reports 'web'.
  return !(info.runtime === 'web' && device && detectMobileOs(device) === 'ios');
}
