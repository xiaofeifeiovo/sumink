import { describe, expect, it, vi } from 'vitest';
import { SETTINGS_SECTIONS, adjacentSection, createSettingsNavigator } from './settingsNavigator';

describe('settings navigator', () => {
  it('starts closed and opens 书写与输入 first', () => {
    const nav = createSettingsNavigator();
    expect(nav.snapshot()).toMatchObject({ open: false, request: 0 });
    nav.open();
    expect(nav.snapshot()).toEqual({ open: true, target: { section: 'input' }, request: 1 });
  });

  it('returns to the page shown last, without repeating its deep link', () => {
    const nav = createSettingsNavigator();
    nav.open({ section: 'ai-modules', module: 'check' });
    nav.close();
    nav.open();
    expect(nav.snapshot().target).toEqual({ section: 'ai-modules' });

    // Pages picked in the sidebar count too.
    nav.open({ section: 'storage' });
    nav.close();
    nav.open();
    expect(nav.snapshot().target).toEqual({ section: 'storage' });
  });

  it('counts every request, so the same card is scrolled to again', () => {
    const nav = createSettingsNavigator();
    const listener = vi.fn();
    nav.subscribe(listener);
    nav.open({ section: 'ai-modules', module: 'ask' });
    const first = nav.snapshot();
    nav.open({ section: 'ai-modules', module: 'ask' });
    const second = nav.snapshot();
    expect(second.target).toEqual(first.target);
    expect(second.request).toBe(first.request + 1);
    expect(second).not.toBe(first);
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('closes once and keeps a stable snapshot between changes', () => {
    const nav = createSettingsNavigator();
    const listener = vi.fn();
    const off = nav.subscribe(listener);
    nav.close();
    expect(listener).not.toHaveBeenCalled();
    nav.open({ section: 'about' });
    expect(nav.snapshot()).toBe(nav.snapshot());
    nav.close();
    nav.close();
    expect(listener).toHaveBeenCalledTimes(2);
    expect(nav.snapshot()).toMatchObject({ open: false, target: { section: 'about' }, request: 1 });
    off();
    nav.open();
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('walks the sidebar with wrap-around', () => {
    expect(SETTINGS_SECTIONS).toEqual(['input', 'canvas', 'document', 'ai-modules', 'ai-providers', 'shortcuts', 'storage', 'about']);
    expect(adjacentSection('input', 1)).toBe('canvas');
    expect(adjacentSection('document', 1)).toBe('ai-modules');
    expect(adjacentSection('input', -1)).toBe('about');
    expect(adjacentSection('about', 1)).toBe('input');
  });
});
