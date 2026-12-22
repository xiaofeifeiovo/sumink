import { useLayoutEffect, useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { isImeKeyEvent } from './keyboard';

interface PopoverProps {
  anchor: RefObject<HTMLElement | null>;
  open: boolean;
  onClose: () => void;
  children: ReactNode;
  label: string;
  /** Preferred horizontal alignment to the anchor. */
  align?: 'center' | 'start' | 'end';
  className?: string;
  /** Changes whenever the anchor moves (re-places an open popover). */
  revision?: string | number;
  /**
   * Closes on a press outside the panel and its anchor (default). `AskPopover` passes `false`: the
   * user keeps writing on the canvas while reading the answer; only × / Esc close it.
   */
  dismissOnOutsideClick?: boolean;
  /** Esc closes the popover (default true). */
  dismissOnEscape?: boolean;
  /**
   * The area the panel must stay inside (the `.canvas-workspace` for canvas-anchored popovers,
   * so they never cover the reference panel). The window when omitted.
   */
  boundsRef?: RefObject<HTMLElement | null>;
  /** Re-places the panel when its own size changes (streamed answers, loading → result). */
  trackSize?: boolean;
}

const MARGIN = 8;
const GAP = 10;

interface Bounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

function boundsOf(ref: RefObject<HTMLElement | null> | undefined): Bounds {
  const el = ref?.current;
  if (el) {
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
  }
  return { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
}

/**
 * Anchored floating panel: opens below its anchor (above when there's no room, e.g. a bottom
 * toolbar on phones), stays inside the window (or `boundsRef`), closes on outside press (unless
 * `dismissOnOutsideClick` is false), Escape or resize.
 */
export function Popover({
  anchor,
  open,
  onClose,
  children,
  label,
  align = 'center',
  className,
  revision,
  dismissOnOutsideClick = true,
  dismissOnEscape = true,
  boundsRef,
  trackSize = false,
}: PopoverProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number; arrow: number; above: boolean; maxHeight: number } | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useLayoutEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    const place = () => {
      const a = anchor.current?.getBoundingClientRect();
      const panel = panelRef.current;
      if (!a || !panel) return;
      const b = boundsOf(boundsRef);
      const w = panel.offsetWidth;
      const h = panel.offsetHeight;
      const center = a.left + a.width / 2;
      let left = align === 'start' ? a.left : align === 'end' ? a.right - w : center - w / 2;
      left = Math.max(b.left + MARGIN, Math.min(b.right - w - MARGIN, left));
      const below = a.bottom + GAP;
      const roomBelow = b.bottom - MARGIN - below;
      const roomAbove = a.top - GAP - (b.top + MARGIN);
      const above = h > roomBelow && roomAbove > roomBelow;
      const maxHeight = Math.max(160, Math.floor(above ? roomAbove : Math.max(roomBelow, b.bottom - b.top - 2 * MARGIN)));
      const shown = Math.min(h, maxHeight);
      const top = above ? Math.max(b.top + MARGIN, a.top - GAP - shown) : Math.min(below, Math.max(b.top + MARGIN, b.bottom - shown - MARGIN));
      setPos((prev) => {
        const arrow = Math.max(14, Math.min(w - 14, center - left));
        if (prev && prev.left === left && prev.top === top && prev.arrow === arrow && prev.above === above && prev.maxHeight === maxHeight) return prev;
        return { left, top, arrow, above, maxHeight };
      });
    };
    place();
    window.addEventListener('resize', place);
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(place);
      if (trackSize && panelRef.current) observer.observe(panelRef.current);
      if (boundsRef?.current) observer.observe(boundsRef.current);
    }
    return () => {
      window.removeEventListener('resize', place);
      observer?.disconnect();
    };
  }, [open, anchor, align, revision, boundsRef, trackSize]);

  useEffect(() => {
    if (!open) return;
    const onPointer = (e: PointerEvent) => {
      if (!dismissOnOutsideClick) return;
      const target = e.target as Node;
      if (panelRef.current?.contains(target) || anchor.current?.contains(target)) return;
      onCloseRef.current();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && dismissOnEscape && !isImeKeyEvent(e)) {
        // Another popover opened later (e.g. a menu over the answer) closes first.
        const panels = document.querySelectorAll('.popover');
        if (panels.length > 1 && panels[panels.length - 1] !== panelRef.current) return;
        e.stopPropagation();
        onCloseRef.current();
      }
    };
    window.addEventListener('pointerdown', onPointer, true);
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('pointerdown', onPointer, true);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [open, anchor, dismissOnOutsideClick, dismissOnEscape]);

  if (!open) return null;
  return createPortal(
    <div
      ref={panelRef}
      role="dialog"
      aria-label={label}
      className={`popover${pos?.above ? ' popover--above' : ''}${className ? ` ${className}` : ''}`}
      style={{
        left: pos?.left ?? -9999,
        top: pos?.top ?? -9999,
        visibility: pos ? 'visible' : 'hidden',
        ['--arrow-x' as string]: `${pos?.arrow ?? 0}px`,
        ['--popover-max-h' as string]: pos ? `${pos.maxHeight}px` : undefined,
      }}
    >
      {children}
    </div>,
    document.body,
  );
}
