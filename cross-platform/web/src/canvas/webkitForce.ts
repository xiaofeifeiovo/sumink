import { normalizeWebkitForce, type WebKitForceMouseEvent } from './pressure';

/** Force Touch trackpad pressure from Safari's proprietary mouse events (macOS browsers). */
export class WebkitForce {
  /** Pressure of the press going on; null without one. */
  pressure: number | null = null;

  constructor(
    private readonly surface: HTMLElement,
    private readonly isDrawing: () => boolean,
  ) {}

  attach(): () => void {
    const surface = this.surface;
    const opts = { passive: false } as const;
    const willBegin = (e: Event) => {
      // Blocks Safari's Look Up / QuickLook popup on Force Click and opts into continuous force updates.
      e.preventDefault();
    };
    const changed = (e: Event) => {
      const target = e.target;
      if (!this.isDrawing() && !(target instanceof Node && surface.contains(target))) return;
      const force = (e as WebKitForceMouseEvent).webkitForce;
      const normalized = typeof force === 'number' ? normalizeWebkitForce(force) : null;
      if (normalized !== null) {
        this.pressure = normalized;
      } else if (!this.isDrawing()) {
        this.pressure = null;
      }
    };
    const up = (e: Event) => {
      if (this.isDrawing()) return;
      const force = (e as WebKitForceMouseEvent).webkitForce;
      this.pressure = typeof force === 'number' ? normalizeWebkitForce(force) : null;
    };
    surface.addEventListener('webkitmouseforcewillbegin', willBegin, opts);
    surface.addEventListener('webkitmouseforcedown', willBegin, opts);
    window.addEventListener('webkitmouseforcechanged', changed, false);
    window.addEventListener('webkitmouseforceup', up, false);
    return () => {
      surface.removeEventListener('webkitmouseforcewillbegin', willBegin);
      surface.removeEventListener('webkitmouseforcedown', willBegin);
      window.removeEventListener('webkitmouseforcechanged', changed);
      window.removeEventListener('webkitmouseforceup', up);
    };
  }

  /** The press ended (or the window lost the focus, so its end may never be reported). */
  release(): void {
    this.pressure = null;
  }
}
