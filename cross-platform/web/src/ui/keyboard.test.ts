import { describe, expect, it } from 'vitest';
import { IME_CANCEL_WINDOW_MS, createEscapeFilter, isImeKeyEvent } from './keyboard';

describe('isImeKeyEvent', () => {
  it('recognizes keys that end a composition in Chromium and in WebKit', () => {
    expect(isImeKeyEvent({ isComposing: true, keyCode: 13 })).toBe(true);
    // WebKit: `compositionend` came first, only the legacy key code is left.
    expect(isImeKeyEvent({ isComposing: false, keyCode: 229 })).toBe(true);
    expect(isImeKeyEvent({ isComposing: false, keyCode: 13 })).toBe(false);
  });
});

describe('createEscapeFilter', () => {
  const key = (name: string, ime: 'composing' | 'webkit' | false = false) => ({ key: name, isComposing: ime === 'composing', keyCode: ime === 'webkit' ? 229 : 27 });
  function filter() {
    let time = 1000;
    const escape = createEscapeFilter(() => time);
    return { ...escape, wait: (ms: number) => (time += ms) };
  }

  it('closes on Esc, and on a cancel that comes without a key (the back gesture)', () => {
    const f = filter();
    expect(f.keydown(key('Escape'))).toBe(true);
    expect(f.keydown(key('Enter'))).toBe(false);
    expect(f.cancel()).toBe(true);
  });

  it('leaves the dialog open when Esc only drops an input-method candidate', () => {
    for (const ime of ['composing', 'webkit'] as const) {
      const f = filter();
      expect(f.keydown(key('Escape', ime))).toBe(false);
      expect(f.cancel()).toBe(false); // the cancel WebKit sends along
      f.wait(IME_CANCEL_WINDOW_MS + 1);
      expect(f.keydown(key('Escape'))).toBe(true);
      expect(f.cancel()).toBe(true);
    }
  });
});
