import { describe, expect, it } from 'vitest';
import { isImeKeyEvent } from './keyboard';

describe('isImeKeyEvent', () => {
  it('recognizes keys that end a composition in Chromium and in WebKit', () => {
    expect(isImeKeyEvent({ isComposing: true, keyCode: 13 })).toBe(true);
    // WebKit: `compositionend` came first, only the legacy key code is left.
    expect(isImeKeyEvent({ isComposing: false, keyCode: 229 })).toBe(true);
    expect(isImeKeyEvent({ isComposing: false, keyCode: 13 })).toBe(false);
  });
});
