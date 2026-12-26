import { copy } from '../copy';
import { SHORTCUT_GROUPS, isAppleKeyboard, shortcutParts, visibleShortcuts } from '../shortcuts';

const K = copy.settings.shortcuts;

/** 快捷键: every key and gesture this device can use, with the names on its own keyboard. */
export function ShortcutsPage({ desktop }: { desktop: boolean }) {
  const shortcuts = visibleShortcuts({ desktop });
  const labels = { apple: isAppleKeyboard(), names: K.keys };
  return (
    <div className="shortcuts">
      {SHORTCUT_GROUPS.map((group) => (
        <section key={group} className="card shortcuts__group">
          <h4>{K.groups[group]}</h4>
          <dl>
            {shortcuts
              .filter((shortcut) => shortcut.group === group)
              .map((shortcut) => (
                <div key={shortcut.id} className="shortcuts__row">
                  <dt>{K.items[shortcut.id]}</dt>
                  <dd>
                    {shortcutParts(shortcut, labels).map((parts, i) => (
                      <span key={parts.join('+')} className="shortcuts__keys">
                        {i > 0 && <span className="shortcuts__or">{K.or}</span>}
                        {parts.map((part) => (
                          <kbd key={part}>{part}</kbd>
                        ))}
                      </span>
                    ))}
                  </dd>
                </div>
              ))}
          </dl>
        </section>
      ))}
    </div>
  );
}
