/**
 * Every keyboard shortcut and canvas gesture, as data: 设置 → 快捷键 renders it with the modifier
 * names of the user's keyboard, and `shortcuts.test.ts` sends each one through `InputController`,
 * so the list can't promise a key that does nothing. The descriptions live in `copy.ts`.
 */
export type ShortcutGroup = 'tools' | 'navigation' | 'editing' | 'files' | 'ai' | 'app';
export const SHORTCUT_GROUPS: readonly ShortcutGroup[] = ['tools', 'navigation', 'editing', 'files', 'ai', 'app'];

export type ShortcutId =
  | 'toolPen'
  | 'toolEraser'
  | 'toolLasso'
  | 'toolInsertSpace'
  | 'pan'
  | 'zoomGesture'
  | 'zoomInOut'
  | 'zoomActual'
  | 'selectAll'
  | 'deleteSelection'
  | 'clearSelection'
  | 'undo'
  | 'redo'
  | 'pasteImage'
  | 'newBoard'
  | 'newFromReference'
  | 'openFile'
  | 'saveFile'
  | 'saveAs'
  | 'exportPng'
  | 'exportPdf'
  | 'askSelection'
  | 'convertLatex'
  | 'checkLatest'
  | 'openSettings'
  | 'showShortcuts';

/** Keys with a name of their own in `copy.settings.shortcuts.keys`; every other key shows as typed. */
export type NamedKey = 'Space' | 'drag' | 'wheel' | 'pinch';

export interface Chord {
  /** ⌘ on Apple keyboards, Ctrl elsewhere. */
  mod?: boolean;
  /** The Control key on every keyboard (Ctrl+Y). */
  ctrl?: boolean;
  shift?: boolean;
  /** `KeyboardEvent.key` (letters in lower case), or the gesture made while the modifiers are held. */
  key: string;
}

export interface Shortcut {
  id: ShortcutId;
  group: ShortcutGroup;
  /** Alternatives, the usual one first. */
  chords: readonly Chord[];
  /** Bound in the desktop app only: browsers keep these keys for their own windows. */
  desktopOnly?: boolean;
}

const plain = (key: string): Chord => ({ key });
const mod = (key: string): Chord => ({ mod: true, key });
const shiftMod = (key: string): Chord => ({ shift: true, mod: true, key });

export const SHORTCUTS: readonly Shortcut[] = [
  { id: 'toolPen', group: 'tools', chords: [plain('p')] },
  { id: 'toolEraser', group: 'tools', chords: [plain('e')] },
  { id: 'toolLasso', group: 'tools', chords: [plain('l')] },
  { id: 'toolInsertSpace', group: 'tools', chords: [plain('s')] },
  { id: 'pan', group: 'navigation', chords: [{ key: 'Space' }] },
  { id: 'zoomGesture', group: 'navigation', chords: [{ key: 'pinch' }, { mod: true, key: 'wheel' }] },
  { id: 'zoomInOut', group: 'navigation', chords: [mod('+'), mod('-')] },
  { id: 'zoomActual', group: 'navigation', chords: [mod('0')] },
  { id: 'undo', group: 'editing', chords: [mod('z')] },
  { id: 'redo', group: 'editing', chords: [shiftMod('z'), { ctrl: true, key: 'y' }] },
  { id: 'selectAll', group: 'editing', chords: [mod('a')] },
  { id: 'deleteSelection', group: 'editing', chords: [plain('Backspace'), plain('Delete')] },
  { id: 'clearSelection', group: 'editing', chords: [plain('Escape')] },
  { id: 'pasteImage', group: 'editing', chords: [mod('v')] },
  { id: 'newBoard', group: 'files', chords: [mod('n')], desktopOnly: true },
  { id: 'newFromReference', group: 'files', chords: [shiftMod('n')], desktopOnly: true },
  { id: 'openFile', group: 'files', chords: [mod('o')] },
  { id: 'saveFile', group: 'files', chords: [mod('s')] },
  { id: 'saveAs', group: 'files', chords: [shiftMod('s')] },
  { id: 'exportPng', group: 'files', chords: [shiftMod('e')] },
  { id: 'exportPdf', group: 'files', chords: [shiftMod('p')] },
  { id: 'askSelection', group: 'ai', chords: [plain('q'), mod('k')] },
  { id: 'convertLatex', group: 'ai', chords: [shiftMod('l')] },
  { id: 'checkLatest', group: 'ai', chords: [shiftMod('k')] },
  { id: 'openSettings', group: 'app', chords: [mod(',')] },
  { id: 'showShortcuts', group: 'app', chords: [plain('?'), mod('/')] },
];

/** Extra part shown after the keys: Space pans while the pointer is dragged. */
const GESTURE_AFTER: Partial<Record<ShortcutId, NamedKey>> = { pan: 'drag' };

export function visibleShortcuts(options: { desktop: boolean }): readonly Shortcut[] {
  return options.desktop ? SHORTCUTS : SHORTCUTS.filter((s) => !s.desktopOnly);
}

/** Keyboards with a ⌘ key: Macs, and iPads / iPhones with a hardware keyboard. */
export function isAppleKeyboard(nav: Pick<Navigator, 'platform' | 'userAgent'> | null = typeof navigator === 'undefined' ? null : navigator): boolean {
  return nav !== null && /Mac|iPhone|iPad|iPod/i.test(nav.platform || nav.userAgent || '');
}

const APPLE_KEYS: Record<string, string> = { Backspace: '⌫', Delete: '⌦', Escape: 'Esc', '-': '−' };
const OTHER_KEYS: Record<string, string> = { Escape: 'Esc', '-': '−' };

export interface ChordLabelOptions {
  apple: boolean;
  /** Names of the keys and gestures that need a word (空格, 拖动, 滚轮, 双指捏合). */
  names: Record<NamedKey, string>;
}

/** The keycaps of one chord in reading order: `['⇧', '⌘', 'Z']` or `['Ctrl', 'Shift', 'Z']`. */
export function chordParts(chord: Chord, { apple, names }: ChordLabelOptions): string[] {
  const key = chord.key in names ? names[chord.key as NamedKey] : (apple ? APPLE_KEYS : OTHER_KEYS)[chord.key] ?? (chord.key.length === 1 ? chord.key.toUpperCase() : chord.key);
  const modifiers = apple
    ? [chord.ctrl && '⌃', chord.shift && '⇧', chord.mod && '⌘']
    : [(chord.mod || chord.ctrl) && 'Ctrl', chord.shift && 'Shift'];
  return [...modifiers.filter((m): m is string => typeof m === 'string'), key];
}

/** Every alternative of a shortcut as keycaps. */
export function shortcutParts(shortcut: Shortcut, options: ChordLabelOptions): string[][] {
  const after = GESTURE_AFTER[shortcut.id];
  return shortcut.chords.map((chord) => [...chordParts(chord, options), ...(after ? [options.names[after]] : [])]);
}

/** Menu and tooltip text of a ⌘ / Ctrl shortcut: `⇧⌘K`, `Ctrl+Shift+K`. */
export function modKey(key: string, shift = false, apple = isAppleKeyboard()): string {
  return apple ? `${shift ? '⇧' : ''}⌘${key}` : `Ctrl+${shift ? 'Shift+' : ''}${key}`;
}
