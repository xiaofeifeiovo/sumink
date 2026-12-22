/**
 * Whether a keydown belongs to an input method (Enter commits the candidate, Esc drops it) and must
 * not trigger the app's own shortcut. WebKit (Safari, the macOS app) fires `compositionend` before
 * the keydown that ended the composition, so `isComposing` is already false there; such a keydown
 * still carries the legacy `keyCode` 229.
 */
export function isImeKeyEvent(event: Pick<KeyboardEvent, 'isComposing' | 'keyCode'>): boolean {
  return event.isComposing || event.keyCode === 229;
}
