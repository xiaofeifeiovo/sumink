/**
 * Files dragged onto the app: the HTML5 events of a browser and the desktop shell's own, which carry
 * real paths. While a modal dialog is open, nothing underneath it takes them or lights up.
 * Framework-free (the React components only wire it up), so it can be tested without a DOM.
 */
import type { NativeDropEvent } from '../platform/types';
import type { Point } from '../wasm/contract';
import { isDialogOpen } from './modal';

/** The parts of a drag event used here. */
export interface FileDragEvent {
  readonly currentTarget: Pick<Node, 'contains'>;
  readonly relatedTarget: EventTarget | null;
  readonly dataTransfer: { readonly types: readonly string[]; readonly files: ArrayLike<File>; dropEffect: string };
  preventDefault(): void;
}

export interface DropTarget<Item, Where> {
  /** Shows or hides the drop frame. */
  highlight(active: boolean): void;
  drop(items: Item[], where: Where): void;
}

const hasFiles = (e: FileDragEvent) => Array.from(e.dataTransfer.types).includes('Files');

/**
 * Turns files away, on the dialog itself: a modal one gets the drags meant for the canvas below it.
 * Left alone, the browser would open the file, often in place of the app.
 */
export function refuseFiles(e: FileDragEvent): void {
  if (!hasFiles(e)) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = 'none';
}

/** The drag handlers of an element that takes files. */
export function fileDropHandlers<E extends FileDragEvent>(target: DropTarget<File, E>) {
  // On every `dragover` too: a dialog may open or close in the middle of a drag.
  const over = (e: E) => {
    if (!hasFiles(e)) return;
    const covered = isDialogOpen();
    e.preventDefault();
    e.dataTransfer.dropEffect = covered ? 'none' : 'copy';
    target.highlight(!covered);
  };
  return {
    onDragEnter: over,
    onDragOver: over,
    onDragLeave: (e: E) => {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) target.highlight(false);
    },
    onDrop: (e: E) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      target.highlight(false);
      const files = Array.from(e.dataTransfer.files);
      if (files.length > 0 && !isDialogOpen()) target.drop(files, e);
    },
  };
}

/** The same for the desktop shell, whose drag events cover the whole window (positions in CSS px). */
export function nativeDropHandler(target: DropTarget<string, Point>): (event: NativeDropEvent) => void {
  return (event) => {
    const covered = isDialogOpen();
    target.highlight(!covered && (event.type === 'enter' || event.type === 'over'));
    if (event.type === 'drop' && event.paths.length > 0 && !covered) target.drop(event.paths, event.position);
  };
}
