/**
 * Whether a keydown belongs to an input method (Enter commits the candidate, Esc drops it) and must
 * not trigger the app's own shortcut. WebKit (Safari, the macOS app) fires `compositionend` before
 * the keydown that ended the composition, so `isComposing` is already false there; such a keydown
 * still carries the legacy `keyCode` 229.
 */
export function isImeKeyEvent(event: Pick<KeyboardEvent, 'isComposing' | 'keyCode'>): boolean {
  return event.isComposing || event.keyCode === 229;
}

/** How long after an input-method key a native `cancel` still belongs to that key. */
export const IME_CANCEL_WINDOW_MS = 500;

export interface EscapeFilter {
  /** Whether this keydown closes the dialog. */
  keydown(event: Pick<KeyboardEvent, 'key' | 'isComposing' | 'keyCode'>): boolean;
  /** Whether the dialog's native `cancel` closes it (Android's back gesture, assistive tools). */
  cancel(): boolean;
}

/**
 * Tells an Esc meant for a modal dialog from one that only drops an input-method candidate. WebKit
 * sends the dialog a native `cancel` for the latter too, so a `cancel` right after an input-method
 * key is ignored; a real Esc never gets that far, its keydown closes the dialog first.
 */
export function createEscapeFilter(now: () => number = () => performance.now()): EscapeFilter {
  let imeKeyAt = -Infinity;
  return {
    keydown(event) {
      if (isImeKeyEvent(event)) {
        imeKeyAt = now();
        return false;
      }
      return event.key === 'Escape';
    },
    cancel: () => now() - imeKeyAt > IME_CANCEL_WINDOW_MS,
  };
}
