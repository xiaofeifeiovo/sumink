import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BLACK, canvasInput, inkRow, stubCanvasDom, type CanvasInput } from '../canvas/testHarness';
import { copy } from './copy';
import {
  SHORTCUTS,
  SHORTCUT_GROUPS,
  chordParts,
  isAppleKeyboard,
  modKey,
  shortcutParts,
  visibleShortcuts,
  type Chord,
  type ShortcutId,
} from './shortcuts';

beforeEach(stubCanvasDom);

afterEach(() => {
  vi.unstubAllGlobals();
});

const NAMED_CODES: Record<string, string> = { ',': 'Comma', '/': 'Slash', '?': 'Slash', '+': 'Equal', '-': 'Minus', '0': 'Digit0' };

/** The modifier keys held for a chord. */
function modifiers(chord: Chord, apple: boolean) {
  return {
    metaKey: Boolean(chord.mod) && apple,
    ctrlKey: Boolean(chord.ctrl) || (Boolean(chord.mod) && !apple),
    // `?` and `+` are typed with Shift.
    shiftKey: Boolean(chord.shift) || chord.key === '?' || chord.key === '+',
  };
}

/** Does with a keyboard, wheel or fingers what a listed chord says. */
function perform(t: CanvasInput, chord: Chord, apple: boolean): void {
  const held = modifiers(chord, apple);
  switch (chord.key) {
    case 'pinch':
      t.pointer('pointerdown', 'touch', 1, 400, 400);
      t.pointer('pointerdown', 'touch', 2, 600, 400);
      t.pointer('pointermove', 'touch', 2, 800, 400);
      t.pointer('pointerup', 'touch', 2, 800, 400);
      return;
    case 'wheel':
      t.wheel({ ...held, deltaY: -40 });
      return;
    case 'Space':
      t.key('keydown', ' ', 'Space');
      t.pointer('pointerdown', 'mouse', 1, 500, 500);
      t.pointer('pointermove', 'mouse', 1, 450, 470);
      t.pointer('pointerup', 'mouse', 1, 450, 470);
      t.key('keyup', ' ', 'Space');
      return;
    default: {
      const letter = /^[a-z]$/.test(chord.key);
      const key = letter && chord.shift ? chord.key.toUpperCase() : chord.key;
      t.key('keydown', key, letter ? `Key${chord.key.toUpperCase()}` : (NAMED_CODES[chord.key] ?? chord.key), held);
      // Browsers turn ⌘V into a `paste` event of its own.
      if (chord.mod && chord.key === 'v') t.paste(1);
    }
  }
}

const write = (t: CanvasInput) => void t.store.addStroke(inkRow(100), 2.6, BLACK);
const writeAndSelect = (t: CanvasInput) => {
  write(t);
  t.store.selectAll();
};
const asks = (command: string) => ({ after: (t: CanvasInput) => expect(t.log).toEqual([command]) });
const picks = (tool: string, from: 'pen' | 'lasso' = 'pen') => ({
  before: (t: CanvasInput) => t.store.setTool(from),
  after: (t: CanvasInput) => expect(t.store.tool).toBe(tool),
});

/** What each listed shortcut has to do. */
const EFFECTS: Record<ShortcutId, { before?(t: CanvasInput): void; after(t: CanvasInput, chord: Chord): void }> = {
  toolPen: picks('pen', 'lasso'),
  toolEraser: picks('eraser'),
  toolLasso: picks('lasso'),
  toolInsertSpace: picks('insertSpace'),
  pan: {
    after: (t) => {
      expect(t.store.viewport).toMatchObject({ x: 50, y: 30 });
      expect(t.store.board.strokes).toEqual([]);
    },
  },
  zoomGesture: { after: (t) => expect(t.store.viewport.scale).toBeGreaterThan(1.2) },
  zoomInOut: { after: (t, chord) => expect(t.store.viewport.scale).toBeCloseTo(chord.key === '+' ? 1.25 : 0.8) },
  zoomActual: { before: (t) => t.store.setZoom(2), after: (t) => expect(t.store.viewport.scale).toBe(1) },
  undo: { before: write, after: (t) => expect(t.store.board.strokes).toEqual([]) },
  redo: {
    before: (t) => {
      write(t);
      t.store.undo();
    },
    after: (t) => expect(t.store.board.strokes).toHaveLength(1),
  },
  selectAll: { before: write, after: (t) => expect(t.store.selection.size).toBe(1) },
  deleteSelection: { before: writeAndSelect, after: (t) => expect(t.store.board.strokes).toEqual([]) },
  clearSelection: {
    before: writeAndSelect,
    after: (t) => {
      expect(t.store.selection.size).toBe(0);
      expect(t.store.board.strokes).toHaveLength(1);
    },
  },
  pasteImage: asks('images:1'),
  newBoard: asks('new'),
  newFromReference: asks('newFromReference'),
  openFile: asks('open'),
  saveFile: asks('save'),
  saveAs: asks('saveAs'),
  exportPng: asks('png'),
  exportPdf: asks('pdf'),
  askSelection: asks('ask'),
  convertLatex: asks('latex'),
  checkLatest: asks('check'),
  openSettings: asks('settings'),
  showShortcuts: asks('shortcuts'),
};

const spell = (chord: Chord) => `${chord.ctrl ? 'ctrl ' : ''}${chord.shift ? 'shift ' : ''}${chord.mod ? 'mod ' : ''}${chord.key}`;

describe('the keys 设置 → 快捷键 lists', () => {
  it.each(SHORTCUTS.flatMap((shortcut) => shortcut.chords.map((chord) => [shortcut.id, spell(chord), chord] as const)))(
    '%s: %s does it, with ⌘ and with Ctrl',
    (id, _name, chord) => {
      for (const apple of [true, false]) {
        const t = canvasInput();
        EFFECTS[id].before?.(t);
        perform(t, chord, apple);
        EFFECTS[id].after(t, chord);
      }
    },
  );

  it('are every key the canvas acts on', () => {
    const listed = new Set(SHORTCUTS.flatMap((s) => s.chords).map(spell));
    const letters = [...'abcdefghijklmnopqrstuvwxyz'];
    const unlisted: string[] = [];
    const tryKey = (chord: Chord, code: string) => {
      const t = canvasInput();
      writeAndSelect(t);
      const held = { metaKey: Boolean(chord.mod), ctrlKey: Boolean(chord.ctrl), shiftKey: Boolean(chord.shift) };
      const taken = t.key('keydown', chord.shift && /^[a-z]$/.test(chord.key) ? chord.key.toUpperCase() : chord.key, code, held).defaultPrevented;
      if (taken && !listed.has(spell(chord))) unlisted.push(spell(chord));
    };
    for (const letter of letters) {
      for (const held of [{}, { shift: true }, { mod: true }, { mod: true, shift: true }]) tryKey({ key: letter, ...held }, `Key${letter.toUpperCase()}`);
      // Ctrl on a Mac works like ⌘; only Ctrl+Y is a key of its own.
      tryKey({ key: letter, ctrl: true }, `Key${letter.toUpperCase()}`);
    }
    for (const [key, code] of [[',', 'Comma'], ['.', 'Period'], ['/', 'Slash'], [';', 'Semicolon'], ['=', 'Equal'], ['-', 'Minus'], ['0', 'Digit0'], ['1', 'Digit1'], ['Enter', 'Enter'], ['Tab', 'Tab']]) {
      for (const held of [{}, { mod: true }]) tryKey({ key, ...held }, code);
    }
    const ctrlLikeMod = SHORTCUTS.flatMap((s) => s.chords).filter((c) => c.mod && !c.shift && /^[a-z]$/.test(c.key)).map((c) => `ctrl ${c.key}`);
    expect(unlisted.filter((key) => !ctrlLikeMod.includes(key)).sort()).toEqual(
      [
        'mod =', // ⌘+ without Shift
        'shift mod a',
        'shift mod o',
        // The tool keys and Q don't mind Shift (or Caps Lock).
        ...['e', 'l', 'p', 'q', 's'].map((letter) => `shift ${letter}`),
      ].sort(),
    );
  });

  it('leave out what a browser keeps for itself', () => {
    const web = visibleShortcuts({ desktop: false }).map((s) => s.id);
    expect(SHORTCUTS.map((s) => s.id).filter((id) => !web.includes(id))).toEqual(['newBoard', 'newFromReference']);
    expect(visibleShortcuts({ desktop: true })).toEqual(SHORTCUTS);
    // Without the desktop commands ⌘N stays with the browser.
    const t = canvasInput({ commands: { newBoard: undefined, newFromReference: undefined } });
    expect(t.key('keydown', 'n', 'KeyN', { metaKey: true }).defaultPrevented).toBe(false);
    expect(t.key('keydown', 'N', 'KeyN', { metaKey: true, shiftKey: true }).defaultPrevented).toBe(false);
    expect(t.log).toEqual([]);
  });

  it('are listed once each, in a known group, with a description', () => {
    const ids = SHORTCUTS.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(Object.keys(copy.settings.shortcuts.items).sort()).toEqual([...ids].sort());
    const chords = SHORTCUTS.flatMap((s) => s.chords).map(spell);
    expect(new Set(chords).size).toBe(chords.length);
    for (const s of SHORTCUTS) expect(SHORTCUT_GROUPS).toContain(s.group);
    // Missing before: ⌘A, ⇧⌘S, ⌘N, Ctrl+Y, ?, ⌘/.
    expect(chords).toEqual(expect.arrayContaining(['mod a', 'shift mod s', 'mod n', 'ctrl y', '?', 'mod /']));
  });
});

describe('keycaps', () => {
  const names = copy.settings.shortcuts.keys;
  const find = (id: ShortcutId) => SHORTCUTS.find((s) => s.id === id)!;

  it('follow the keyboard of the platform', () => {
    const apple = (id: ShortcutId) => shortcutParts(find(id), { apple: true, names });
    const other = (id: ShortcutId) => shortcutParts(find(id), { apple: false, names });
    expect(apple('saveAs')).toEqual([['⇧', '⌘', 'S']]);
    expect(other('saveAs')).toEqual([['Ctrl', 'Shift', 'S']]);
    expect(apple('redo')).toEqual([['⇧', '⌘', 'Z'], ['⌃', 'Y']]);
    expect(other('redo')).toEqual([['Ctrl', 'Shift', 'Z'], ['Ctrl', 'Y']]);
    expect(apple('deleteSelection')).toEqual([['⌫'], ['⌦']]);
    expect(other('deleteSelection')).toEqual([['Backspace'], ['Delete']]);
    expect(other('clearSelection')).toEqual([['Esc']]);
    expect(apple('showShortcuts')).toEqual([['?'], ['⌘', '/']]);
    expect(apple('pan')).toEqual([[names.Space, names.drag]]);
    expect(other('zoomGesture')).toEqual([[names.pinch], ['Ctrl', names.wheel]]);
    expect(chordParts({ mod: true, key: '-' }, { apple: true, names })).toEqual(['⌘', '−']);
  });

  it('never show ⌘ outside Apple keyboards, nor Ctrl for ⌘ on them', () => {
    const all = (apple: boolean) => SHORTCUTS.flatMap((s) => shortcutParts(s, { apple, names })).flat();
    expect(all(false).join('')).not.toMatch(/[⌘⇧⌥⌃⌫⌦]/);
    expect(all(true)).not.toContain('Ctrl');
    expect(all(true)).not.toContain('Shift');
  });

  it('recognize Macs, iPads and iPhones', () => {
    expect(isAppleKeyboard({ platform: 'MacIntel', userAgent: '' })).toBe(true);
    expect(isAppleKeyboard({ platform: 'iPhone', userAgent: '' })).toBe(true);
    expect(isAppleKeyboard({ platform: '', userAgent: 'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)' })).toBe(true);
    expect(isAppleKeyboard({ platform: 'Win32', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' })).toBe(false);
    expect(isAppleKeyboard({ platform: 'Linux armv8l', userAgent: 'Mozilla/5.0 (Linux; Android 15)' })).toBe(false);
    expect(isAppleKeyboard(null)).toBe(false);
  });

  it('spell menu hints the same way', () => {
    expect(modKey('K', true, true)).toBe('⇧⌘K');
    expect(modKey('K', true, false)).toBe('Ctrl+Shift+K');
    expect(modKey('/', false, true)).toBe('⌘/');
    expect(modKey('/', false, false)).toBe('Ctrl+/');
  });
});
