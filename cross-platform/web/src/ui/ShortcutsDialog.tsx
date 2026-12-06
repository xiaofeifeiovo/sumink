import { useEffect, useRef } from 'react';
import { copy } from './copy';
import type { AppCopy } from './copyTypes';
import { CloseIcon } from './icons';

type Group = AppCopy['shortcutsDialog']['items'][number]['group'];
const GROUPS: Group[] = ['tools', 'navigation', 'editing', 'files', 'ai'];

/** ⌘N / ⇧⌘N rows (browsers keep these keys for new windows: listed on the desktop only). */
const isNewBoardShortcut = (keys: string) => /\+\s*N$/i.test(keys.trim());

/** Native modal `<dialog>` listing the shortcuts, grouped (platform-accurate). */
export function ShortcutsDialog({ open, onClose, desktop = false }: { open: boolean; onClose: () => void; desktop?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      if (typeof dialog.showModal === 'function') dialog.showModal();
      else dialog.setAttribute('open', '');
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  // The native `cancel` event only follows trusted Escape presses (and not in every browser, nor
  // for the `setAttribute('open')` fallback), so Escape is handled explicitly while open. Capture
  // on window catches keydowns dispatched anywhere; preventDefault suppresses the native cancel
  // so the dialog closes exactly once, through React state.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open, onClose]);

  const dialog = copy.shortcutsDialog;
  return (
    <dialog
      ref={ref}
      className="shortcuts"
      aria-labelledby="shortcuts-title"
      onClose={onClose}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="shortcuts__panel">
        <header className="shortcuts__header">
          <h2 id="shortcuts-title">{dialog.title}</h2>
          <button type="button" className="mini-button" aria-label={dialog.close} title={dialog.close} onClick={onClose}>
            <CloseIcon size={18} />
          </button>
        </header>
        <div className="shortcuts__grid">
          {GROUPS.map((group) => {
            const items = dialog.items.filter((item) => item.group === group && (desktop || !isNewBoardShortcut(item.keys)));
            if (items.length === 0) return null;
            return (
              <section key={group} className="shortcuts__group">
                <h3>{dialog.groups[group]}</h3>
                <dl>
                  {items.map((item) => (
                    <div key={`${item.keys}-${item.description}`} className="shortcuts__row">
                      <dt>
                        {item.keys.split(' + ').map((part, i, parts) => (
                          <span key={`${part}-${i}`}>
                            <kbd>{part}</kbd>
                            {i < parts.length - 1 && <span className="shortcuts__plus">+</span>}
                          </span>
                        ))}
                      </dt>
                      <dd>{item.description}</dd>
                    </div>
                  ))}
                </dl>
              </section>
            );
          })}
        </div>
      </div>
    </dialog>
  );
}
