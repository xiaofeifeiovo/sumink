import { describe, expect, it } from 'vitest';
import {
  PAGE_PREFERENCES,
  PREFERENCE_NAMES,
  PREF_KEYS,
  clearPreferences,
  defaultPreferences,
  loadPreferences,
  savePreferences,
  type KeyValueStorage,
  type Preferences,
} from './preferences';

class MemoryKV implements KeyValueStorage {
  map = new Map<string, string>();
  getItem(key: string) {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    this.map.set(key, value);
  }
}

describe('preferences', () => {
  it('defaults match macOS Sumink', () => {
    const d = defaultPreferences(false);
    expect(d.penWidth).toBe(2.6);
    expect(d.penColor).toEqual({ red: 0, green: 0, blue: 0, alpha: 255 });
    expect(d.eraserRadius).toBe(9);
    expect(d.selectionMode).toBe('freeform');
    expect(d.showDotGrid).toBe(true);
    expect(d.showBlocks).toBe(false);
    expect(d.palmRejection).toBe(false);
    expect(defaultPreferences(true).palmRejection).toBe(true);
  });

  it('new options keep what the app did before they existed', () => {
    expect(defaultPreferences(false)).toMatchObject({
      pressureFeel: 'standard',
      penEraserTip: true,
      penBarrel: 'tip',
      gridStyle: 'dots',
      gridSpacing: 24,
      pngScale: 2,
      pngPadding: 24,
      pngBackground: 'white',
      pdfPaper: 'a4',
      pdfLandscape: false,
      pdfMargin: 36,
      exportNotes: true,
      siblingMarkdown: true,
    });
  });

  it('round-trips every preference', () => {
    const kv = new MemoryKV();
    const prefs: Preferences = {
      penWidth: 4.5,
      penColor: { red: 0x1d, green: 0x4e, blue: 0xd8, alpha: 255 },
      eraserRadius: 16,
      selectionMode: 'rectangle',
      palmRejection: true,
      pressureFeel: 'firm',
      penEraserTip: false,
      penBarrel: 'pan',
      showDotGrid: false,
      gridStyle: 'lines',
      gridSpacing: 32,
      showBlocks: true,
      useAiGroups: true,
      pngScale: 4,
      pngPadding: 0,
      pngBackground: 'transparent',
      pdfPaper: 'letter',
      pdfLandscape: true,
      pdfMargin: 54,
      exportNotes: false,
      siblingMarkdown: false,
    };
    const defaults = defaultPreferences(false);
    for (const name of PREFERENCE_NAMES) expect(prefs[name], name).not.toEqual(defaults[name]);
    savePreferences(kv, prefs);
    expect(kv.getItem(PREF_KEYS.penColor)).toBe('#1D4ED8');
    expect(loadPreferences(kv, defaultPreferences(false))).toEqual(prefs);
  });

  it('falls back on invalid values and clamps the eraser', () => {
    const kv = new MemoryKV();
    kv.setItem(PREF_KEYS.penWidth, '3.3');
    kv.setItem(PREF_KEYS.penColor, 'not-a-colour');
    kv.setItem(PREF_KEYS.eraserRadius, '400');
    kv.setItem(PREF_KEYS.selectionMode, 'magic');
    kv.setItem(PREF_KEYS.showDotGrid, 'maybe');
    const unknown: Partial<Record<keyof Preferences, string>> = {
      pressureFeel: 'brutal',
      penEraserTip: '1',
      penBarrel: 'undo',
      gridStyle: 'hex',
      gridSpacing: '25',
      pngScale: '8',
      pngPadding: '-1',
      pngBackground: 'black',
      pdfPaper: 'a3',
      pdfLandscape: '',
      pdfMargin: '0',
      exportNotes: 'yes',
      siblingMarkdown: 'TRUE',
    };
    for (const [name, raw] of Object.entries(unknown)) kv.setItem(PREF_KEYS[name as keyof Preferences], raw);
    const prefs = loadPreferences(kv, defaultPreferences(false));
    const defaults = defaultPreferences(false);
    for (const name of Object.keys(unknown) as (keyof Preferences)[]) expect(prefs[name], name).toBe(defaults[name]);
    expect(prefs.penWidth).toBe(2.6);
    expect(prefs.penColor).toEqual({ red: 0, green: 0, blue: 0, alpha: 255 });
    expect(prefs.eraserRadius).toBe(40);
    expect(prefs.selectionMode).toBe('freeform');
    expect(prefs.showDotGrid).toBe(true);
  });

  it('forces pen ink opaque', () => {
    const kv = new MemoryKV();
    kv.setItem(PREF_KEYS.penColor, '#C81E1E80');
    expect(loadPreferences(kv, defaultPreferences(false)).penColor).toEqual({ red: 0xc8, green: 0x1e, blue: 0x1e, alpha: 255 });
  });

  it('survives a throwing storage', () => {
    const broken: KeyValueStorage = {
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('denied');
      },
    };
    expect(loadPreferences(broken, defaultPreferences(false))).toEqual(defaultPreferences(false));
    expect(() => savePreferences(broken, defaultPreferences(false))).not.toThrow();
  });
});

describe('writing and forgetting single preferences', () => {
  const changed = (patch: Partial<Preferences>): Preferences => ({ ...defaultPreferences(false), ...patch });

  it('writes the named keys only', () => {
    const kv = new MemoryKV();
    savePreferences(kv, changed({ gridStyle: 'squares', penWidth: 4.5 }), ['gridStyle']);
    expect([...kv.map]).toEqual([[PREF_KEYS.gridStyle, 'squares']]);
    savePreferences(kv, changed({}), []);
    expect(kv.map.size).toBe(1);
  });

  it('forgets the named keys only; the device default applies again', () => {
    const kv = new MemoryKV();
    const storage = { getItem: (k: string) => kv.getItem(k), setItem: (k: string, v: string) => kv.setItem(k, v), removeItem: (k: string) => void kv.map.delete(k) };
    savePreferences(storage, changed({ palmRejection: false, pngScale: 4 }), ['palmRejection', 'pngScale']);
    clearPreferences(storage, ['palmRejection']);
    expect([...kv.map.keys()]).toEqual([PREF_KEYS.pngScale]);
    expect(loadPreferences(storage, defaultPreferences(true))).toMatchObject({ palmRejection: true, pngScale: 4 });
  });

  it('also without `removeItem`: a blank value is no value', () => {
    const kv = new MemoryKV();
    savePreferences(kv, changed({ eraserRadius: 30, penWidth: 4.5, palmRejection: false }));
    clearPreferences(kv, PREFERENCE_NAMES);
    expect(loadPreferences(kv, defaultPreferences(true))).toEqual(defaultPreferences(true));
  });

  it('survives a storage that refuses', () => {
    const broken: KeyValueStorage = {
      getItem: () => null,
      setItem: () => undefined,
      removeItem: () => {
        throw new Error('denied');
      },
    };
    expect(() => clearPreferences(broken, PREFERENCE_NAMES)).not.toThrow();
    expect(() => clearPreferences(null, PREFERENCE_NAMES)).not.toThrow();
  });
});

describe('PAGE_PREFERENCES', () => {
  it('gives every preference to exactly one page, except the block grouping no page reset may change', () => {
    const owned = Object.values(PAGE_PREFERENCES).flat();
    expect(new Set(owned).size).toBe(owned.length);
    expect(PREFERENCE_NAMES.filter((name) => !(owned as string[]).includes(name))).toEqual(['useAiGroups']);
  });

  it('stores under one key each', () => {
    expect(new Set(Object.values(PREF_KEYS)).size).toBe(PREFERENCE_NAMES.length);
    for (const key of Object.values(PREF_KEYS)) expect(key).toMatch(/^sumink\.(tools|input|canvas|layout|export)\./);
  });
});
