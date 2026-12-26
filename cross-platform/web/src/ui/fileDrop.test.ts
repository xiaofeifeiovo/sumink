import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { showDialog } from '../canvas/testHarness';
import type { NativeDropEvent } from '../platform/types';
import { fileDropHandlers, nativeDropHandler, refuseFiles } from './fileDrop';

beforeEach(() => showDialog(false));

afterEach(() => {
  vi.unstubAllGlobals();
});

const PICTURE = new File(['png'], 'a.png', { type: 'image/png' });
const BOARD = new File(['{}'], 'b.sumink');
const child = {} as Node;

/** A drag of files over an element that contains `child`; `types` makes it a drag of something else. */
const drag = ({ files = [] as File[], types = ['Files'], relatedTarget = null as Node | null } = {}) => ({
  currentTarget: { contains: (node: Node | null) => node === child },
  relatedTarget,
  dataTransfer: { types, files, dropEffect: 'move' },
  defaultPrevented: false,
  preventDefault() {
    this.defaultPrevented = true;
  },
});

function element() {
  const highlight = vi.fn<(active: boolean) => void>();
  const drop = vi.fn();
  return { ...fileDropHandlers({ highlight, drop }), drop, lit: () => highlight.mock.lastCall?.[0] ?? false };
}

describe('files dragged over an element that takes them (browser)', () => {
  it('light it up until they leave, and are handed over with the event that says where', () => {
    const t = element();
    for (const over of [t.onDragEnter, t.onDragOver]) {
      const e = drag();
      over(e);
      expect(e).toMatchObject({ defaultPrevented: true, dataTransfer: { dropEffect: 'copy' } });
      expect(t.lit()).toBe(true);
    }
    t.onDragLeave(drag({ relatedTarget: child })); // on to something inside it
    expect(t.lit()).toBe(true);
    t.onDragLeave(drag());
    expect(t.lit()).toBe(false);

    t.onDragOver(drag());
    const e = drag({ files: [PICTURE, BOARD] });
    t.onDrop(e);
    expect(e.defaultPrevented).toBe(true);
    expect(t.lit()).toBe(false);
    expect(t.drop.mock.calls).toEqual([[[PICTURE, BOARD], e]]);
  });

  it('a drag without files stays with the browser', () => {
    const t = element();
    for (const handle of [t.onDragEnter, t.onDragOver, t.onDrop, refuseFiles]) {
      const e = drag({ types: ['text/plain'] });
      handle(e);
      expect(e).toMatchObject({ defaultPrevented: false, dataTransfer: { dropEffect: 'move' } });
    }
    expect(t.lit()).toBe(false);
    expect(t.drop).not.toHaveBeenCalled();
  });
});

describe('a modal dialog over the app (browser)', () => {
  it('nothing underneath lights up or gets the files, and the browser does not open them either', () => {
    const t = element();
    showDialog(true);
    // The last one is the dialog itself: a modal one gets the drag instead of the canvas.
    for (const over of [t.onDragEnter, t.onDragOver, refuseFiles]) {
      const e = drag();
      over(e);
      expect(e).toMatchObject({ defaultPrevented: true, dataTransfer: { dropEffect: 'none' } });
      expect(t.lit()).toBe(false);
    }
    for (const drop of [t.onDrop, refuseFiles]) {
      const e = drag({ files: [PICTURE, BOARD] });
      drop(e);
      expect(e.defaultPrevented).toBe(true);
    }
    expect(t.lit()).toBe(false);
    expect(t.drop).not.toHaveBeenCalled();
  });

  it('takes the drop frame away when it opens in the middle of a drag; once it is closed files land again', () => {
    const t = element();
    t.onDragEnter(drag());
    showDialog(true);
    t.onDragOver(drag());
    expect(t.lit()).toBe(false);
    showDialog(false);
    t.onDragOver(drag());
    expect(t.lit()).toBe(true);
    t.onDrop(drag({ files: [PICTURE] }));
    expect(t.drop).toHaveBeenCalledOnce();
  });
});

describe('files dragged over the desktop window', () => {
  const position = { x: 10, y: 20 };
  const enter: NativeDropEvent = { type: 'enter', paths: ['/a.png'], position };
  const over: NativeDropEvent = { type: 'over', position };
  const drop: NativeDropEvent = { type: 'drop', paths: ['/a.png', '/b.sumink', '/c.pdf'], position };
  const leave: NativeDropEvent = { type: 'leave' };

  function desktop() {
    const highlight = vi.fn<(active: boolean) => void>();
    const dropped = vi.fn();
    const handle = nativeDropHandler({ highlight, drop: dropped });
    /** Whether the window is lit up after each of these events. */
    const lit = (...events: NativeDropEvent[]) => events.map((event) => (handle(event), highlight.mock.lastCall![0]));
    return { lit, dropped };
  }

  it('light it up until they leave or are dropped', () => {
    const t = desktop();
    expect(t.lit(enter, over, leave)).toEqual([true, true, false]);
    expect(t.dropped).not.toHaveBeenCalled();
    expect(t.lit(enter, drop)).toEqual([true, false]);
    expect(t.dropped.mock.calls).toEqual([[['/a.png', '/b.sumink', '/c.pdf'], position]]);
    t.lit({ ...drop, paths: [] });
    expect(t.dropped).toHaveBeenCalledOnce();
  });

  it('go nowhere while a modal dialog is open, also when it opened in the middle of the drag', () => {
    const t = desktop();
    showDialog(true);
    expect(t.lit(enter, over, drop, leave)).toEqual([false, false, false, false]);
    showDialog(false);
    expect(t.lit(enter)).toEqual([true]);
    showDialog(true);
    expect(t.lit(over, drop)).toEqual([false, false]);
    expect(t.dropped).not.toHaveBeenCalled();
    showDialog(false);
    expect(t.lit(over, drop)).toEqual([true, false]);
    expect(t.dropped).toHaveBeenCalledOnce();
  });
});
