/**
 * App-wide preferences persisted in `localStorage` (mirrors macOS `ToolPreferences` + 显示 menu toggles).
 *
 * Only keys the user really changed are stored: a missing (or blank, or invalid) value means "the
 * default", which for 防误触 depends on the device. Every write names its keys, so two tabs changing
 * different preferences never overwrite each other.
 */
import type { StrokeColor } from '../wasm/contract';
import { BLACK, colorToHex, parseHexColor } from './color';
import {
  DEFAULT_ERASER_RADIUS,
  DEFAULT_PEN_WIDTH,
  clampEraserRadius,
  penWidthPreset,
  type SelectionMode,
} from './tools';

/** How the sampled pen pressure maps to ink pressure (`canvas/pressure.ts`). */
export const PRESSURE_FEELS = ['off', 'soft', 'standard', 'firm'] as const;
export type PressureFeel = (typeof PRESSURE_FEELS)[number];
/** What the side button of a pen does while it is held during a stroke. */
export const PEN_BARREL_ACTIONS = ['tip', 'eraser', 'lasso', 'pan'] as const;
export type PenBarrelAction = (typeof PEN_BARREL_ACTIONS)[number];
export const GRID_STYLES = ['dots', 'squares', 'lines'] as const;
export type GridStyle = (typeof GRID_STYLES)[number];
/** Canvas units between two grid lines / dots. */
export const GRID_SPACINGS = [16, 24, 32] as const;
export type GridSpacing = (typeof GRID_SPACINGS)[number];
export const PNG_SCALES = [1, 2, 3, 4] as const;
export type PngScale = (typeof PNG_SCALES)[number];
export const PNG_PADDINGS = [0, 24, 48] as const;
export type PngPadding = (typeof PNG_PADDINGS)[number];
export const PNG_BACKGROUNDS = ['white', 'transparent'] as const;
export type PngBackground = (typeof PNG_BACKGROUNDS)[number];
export const PDF_PAPERS = ['a4', 'a5', 'letter'] as const;
export type PdfPaper = (typeof PDF_PAPERS)[number];
/** Page margins in PDF points. */
export const PDF_MARGINS = [18, 36, 54] as const;
export type PdfMargin = (typeof PDF_MARGINS)[number];

export interface Preferences {
  penWidth: number;
  penColor: StrokeColor;
  eraserRadius: number;
  selectionMode: SelectionMode;
  palmRejection: boolean;
  pressureFeel: PressureFeel;
  /** The eraser end of a pen erases, whatever tool is active. */
  penEraserTip: boolean;
  penBarrel: PenBarrelAction;
  /** Master switch of the background grid, whatever its style. */
  showDotGrid: boolean;
  gridStyle: GridStyle;
  gridSpacing: GridSpacing;
  showBlocks: boolean;
  /** Kept in step with the AI setting 分块方式 (`AISettings.segmentationMode`). */
  useAiGroups: boolean;
  pngScale: PngScale;
  pngPadding: PngPadding;
  pngBackground: PngBackground;
  pdfPaper: PdfPaper;
  pdfLandscape: boolean;
  pdfMargin: PdfMargin;
  /** PNG and PDF exports include the notes pinned on the canvas. */
  exportNotes: boolean;
  /** 全局转换 also writes `<board>.md` next to the board (desktop). */
  siblingMarkdown: boolean;
}

export type PreferenceKey = keyof Preferences;

/** Minimal `Storage` surface, so tests can inject an in-memory store. */
export type KeyValueStorage = Pick<Storage, 'getItem' | 'setItem'> & {
  /** Deletes a key; without it a reset stores a blank value, which counts as "not set". */
  removeItem?(key: string): void;
};

export const PREF_KEYS = {
  penWidth: 'sumink.tools.penWidth',
  penColor: 'sumink.tools.penColor',
  eraserRadius: 'sumink.tools.eraserRadius',
  selectionMode: 'sumink.tools.selectionMode',
  palmRejection: 'sumink.input.palmRejection',
  pressureFeel: 'sumink.input.pressureFeel',
  penEraserTip: 'sumink.input.penEraserTip',
  penBarrel: 'sumink.input.penBarrel',
  showDotGrid: 'sumink.canvas.showsDotGrid',
  gridStyle: 'sumink.canvas.gridStyle',
  gridSpacing: 'sumink.canvas.gridSpacing',
  showBlocks: 'sumink.canvas.showsBlocks',
  useAiGroups: 'sumink.layout.useAiGroups',
  pngScale: 'sumink.export.pngScale',
  pngPadding: 'sumink.export.pngPadding',
  pngBackground: 'sumink.export.pngBackground',
  pdfPaper: 'sumink.export.pdfPaper',
  pdfLandscape: 'sumink.export.pdfLandscape',
  pdfMargin: 'sumink.export.pdfMargin',
  exportNotes: 'sumink.export.includeNotes',
  siblingMarkdown: 'sumink.export.siblingMarkdown',
} as const satisfies Record<PreferenceKey, string>;

export const PREFERENCE_NAMES = Object.keys(PREF_KEYS) as PreferenceKey[];

/**
 * The preferences each settings page owns: 「恢复本页默认设置」 resets exactly these. `useAiGroups`
 * belongs to no page (resetting 画布与显示 must not silently change how blocks are recognized).
 */
export const PAGE_PREFERENCES = {
  input: ['palmRejection', 'penWidth', 'penColor', 'eraserRadius', 'selectionMode', 'pressureFeel', 'penEraserTip', 'penBarrel'],
  canvas: ['showDotGrid', 'gridStyle', 'gridSpacing', 'showBlocks'],
  document: ['pngScale', 'pngPadding', 'pngBackground', 'pdfPaper', 'pdfLandscape', 'pdfMargin', 'exportNotes', 'siblingMarkdown'],
} as const satisfies Record<string, readonly PreferenceKey[]>;
export type PreferencePage = keyof typeof PAGE_PREFERENCES;

interface Codec<T> {
  /** The stored text as a value; undefined when it is blank or invalid (the default applies). */
  parse(raw: string): T | undefined;
  format(value: T): string;
}

const bool: Codec<boolean> = {
  parse: (raw) => (raw === 'true' ? true : raw === 'false' ? false : undefined),
  format: String,
};
const oneOf = <T extends string | number>(values: readonly T[]): Codec<T> => ({
  parse: (raw) => values.find((v) => String(v) === raw),
  format: String,
});

const CODECS: { [K in PreferenceKey]: Codec<Preferences[K]> } = {
  penWidth: { parse: (raw) => (raw.trim() ? penWidthPreset(Number(raw))?.value : undefined), format: String },
  // Pen ink is always opaque.
  penColor: {
    parse: (raw) => {
      const color = parseHexColor(raw);
      return color ? { ...color, alpha: 255 } : undefined;
    },
    format: (color) => colorToHex({ ...color, alpha: 255 }),
  },
  eraserRadius: {
    // `Number('')` is 0: a blank value must not become the smallest eraser.
    parse: (raw) => (raw.trim() && Number.isFinite(Number(raw)) ? clampEraserRadius(Number(raw)) : undefined),
    format: (radius) => String(clampEraserRadius(radius)),
  },
  selectionMode: oneOf(['freeform', 'rectangle']),
  palmRejection: bool,
  pressureFeel: oneOf(PRESSURE_FEELS),
  penEraserTip: bool,
  penBarrel: oneOf(PEN_BARREL_ACTIONS),
  showDotGrid: bool,
  gridStyle: oneOf(GRID_STYLES),
  gridSpacing: oneOf(GRID_SPACINGS),
  showBlocks: bool,
  useAiGroups: bool,
  pngScale: oneOf(PNG_SCALES),
  pngPadding: oneOf(PNG_PADDINGS),
  pngBackground: oneOf(PNG_BACKGROUNDS),
  pdfPaper: oneOf(PDF_PAPERS),
  pdfLandscape: bool,
  pdfMargin: oneOf(PDF_MARGINS),
  exportNotes: bool,
  siblingMarkdown: bool,
};

/** Coarse primary pointer (tablet / phone): palm rejection starts on. */
export function prefersPalmRejection(): boolean {
  try {
    return typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
  } catch {
    return false;
  }
}

export function defaultPreferences(touchDevice = prefersPalmRejection()): Preferences {
  return {
    penWidth: DEFAULT_PEN_WIDTH,
    penColor: { ...BLACK },
    eraserRadius: DEFAULT_ERASER_RADIUS,
    selectionMode: 'freeform',
    palmRejection: touchDevice,
    pressureFeel: 'standard',
    penEraserTip: true,
    penBarrel: 'tip',
    showDotGrid: true,
    gridStyle: 'dots',
    gridSpacing: 24,
    showBlocks: false,
    useAiGroups: false,
    pngScale: 2,
    pngPadding: 24,
    pngBackground: 'white',
    pdfPaper: 'a4',
    pdfLandscape: false,
    pdfMargin: 36,
    exportNotes: true,
    siblingMarkdown: true,
  };
}

/** The value stored for one preference; undefined when it is missing, blank or invalid. */
export function storedPreference<K extends PreferenceKey>(storage: KeyValueStorage | null, name: K): Preferences[K] | undefined {
  if (!storage) return undefined;
  try {
    const raw = storage.getItem(PREF_KEYS[name]);
    return raw === null ? undefined : (CODECS[name] as Codec<Preferences[K]>).parse(raw);
  } catch {
    return undefined;
  }
}

export function loadPreferences(storage: KeyValueStorage | null, defaults = defaultPreferences()): Preferences {
  const prefs = { ...defaults };
  const load = <K extends PreferenceKey>(name: K) => {
    const value = storedPreference(storage, name);
    if (value !== undefined) prefs[name] = value;
  };
  PREFERENCE_NAMES.forEach(load);
  return prefs;
}

/** The value as it is stored; two values with the same text are the same preference. */
export function formatPreference<K extends PreferenceKey>(name: K, value: Preferences[K]): string {
  return (CODECS[name] as Codec<Preferences[K]>).format(value);
}

/** Writes the named preferences only (all of them without `names`). */
export function savePreferences(storage: KeyValueStorage | null, prefs: Preferences, names: readonly PreferenceKey[] = PREFERENCE_NAMES): void {
  if (!storage) return;
  for (const name of names) {
    try {
      storage.setItem(PREF_KEYS[name], formatPreference(name, prefs[name]));
    } catch {
      // Private mode / quota: preferences are a convenience, never fatal.
    }
  }
}

/** Forgets the named preferences, so their defaults apply again. */
export function clearPreferences(storage: KeyValueStorage | null, names: readonly PreferenceKey[]): void {
  if (!storage) return;
  for (const name of names) {
    try {
      if (storage.removeItem) storage.removeItem(PREF_KEYS[name]);
      else storage.setItem(PREF_KEYS[name], '');
    } catch {
      // As above: never fatal.
    }
  }
}

/** `localStorage` when usable, else null. */
export function browserStorage(): KeyValueStorage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}
