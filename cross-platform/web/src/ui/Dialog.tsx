import { useCallback, useEffect, useLayoutEffect, useRef, type ReactNode, type RefObject } from 'react';
import { refuseFiles } from './fileDrop';
import { createEscapeFilter } from './keyboard';

/** Open dialogs, topmost last: Esc closes only that one. */
const openDialogs: object[] = [];

/**
 * Native modal `<dialog>` driven by React state. Escape is caught explicitly while open so the
 * dialog closes exactly once, through `onClose`, and never for an Esc that belongs to an input
 * method. Fields that save when they lose the focus are committed before the dialog closes.
 */
export function Dialog({
  open,
  onClose,
  labelledBy,
  className,
  initialFocus,
  children,
}: {
  open: boolean;
  onClose: () => void;
  labelledBy: string;
  className?: string;
  /** Focused once the dialog is shown (default: the browser's choice, its first control). */
  initialFocus?: RefObject<HTMLElement | null>;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const escape = useRef(createEscapeFilter());
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // A layout effect: the content's own effects (scrolling to a card, focusing it) find it shown.
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      if (typeof dialog.showModal === 'function') dialog.showModal();
      else dialog.setAttribute('open', '');
      initialFocus?.current?.focus({ preventScroll: true });
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open, initialFocus]);

  const requestClose = useCallback(() => {
    const active = document.activeElement;
    if (active instanceof HTMLElement && ref.current?.contains(active)) active.blur();
    onCloseRef.current();
  }, []);

  useEffect(() => {
    if (!open) return;
    const self = {};
    openDialogs.push(self);
    const onKey = (e: KeyboardEvent) => {
      if (openDialogs[openDialogs.length - 1] !== self || !escape.current.keydown(e)) return;
      e.preventDefault();
      e.stopPropagation();
      requestClose();
    };
    window.addEventListener('keydown', onKey, true);
    return () => {
      openDialogs.splice(openDialogs.indexOf(self), 1);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [open, requestClose]);

  return (
    <dialog
      ref={ref}
      className={`sheet${className ? ` ${className}` : ''}`}
      aria-labelledby={labelledBy}
      onClose={() => {
        // The event arrives late: the dialog may already be open again.
        if (!ref.current?.open) onCloseRef.current();
      }}
      onCancel={(e) => {
        if (e.target !== e.currentTarget) return; // a file picker inside, dismissed
        e.preventDefault();
        if (escape.current.cancel()) requestClose();
      }}
      onPointerDown={(e) => {
        // A press on the backdrop (the dialog element itself, outside the panel) closes it.
        if (e.target === e.currentTarget) requestClose();
      }}
      onDragEnter={refuseFiles}
      onDragOver={refuseFiles}
      onDrop={refuseFiles}
    >
      {open && children}
    </dialog>
  );
}
