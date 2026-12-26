import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import type { AiController } from '../../ai/controller';
import { isCommaShortcut, isSlashShortcut } from '../../canvas/input';
import { PAGE_PREFERENCES, type Preferences } from '../../model/preferences';
import { SETTINGS_GROUPS, SETTINGS_SECTIONS, adjacentSection, type SettingsSection, type SettingsTarget } from '../../model/settingsNavigator';
import type { AppStore, UiSnapshot } from '../../model/store';
import { copy } from '../copy';
import { Dialog } from '../Dialog';
import { CloseIcon, ExportIcon, GridIcon, InfoIcon, KeyboardIcon, ModulesIcon, PenIcon, ServerIcon, StorageIcon } from '../icons';
import { isImeKeyEvent } from '../keyboard';
import { Toasts } from '../Toasts';
import { useSettingsNavigator } from '../useStore';
import { AboutPage } from './AboutPage';
import { removeAllProviders, resetModulesPage } from './actions';
import { AiModulesPage } from './AiModulesPage';
import { AiProvidersPage } from './AiProvidersPage';
import { CanvasPage } from './CanvasPage';
import { DocumentPage } from './DocumentPage';
import { InputPage } from './InputPage';
import { ShortcutsPage } from './ShortcutsPage';
import { StoragePage } from './StoragePage';

const S = copy.settings;

const ICONS: Record<SettingsSection, typeof PenIcon> = {
  input: PenIcon,
  canvas: GridIcon,
  document: ExportIcon,
  'ai-modules': ModulesIcon,
  'ai-providers': ServerIcon,
  shortcuts: KeyboardIcon,
  storage: StorageIcon,
  about: InfoIcon,
};

const tabId = (section: SettingsSection) => `settings-tab-${section}`;

/**
 * 「设置」: the pages in a sidebar (a tab strip when narrow), the selected one beside it. Which page is
 * shown lives in the `SettingsNavigator`, so menus, shortcuts and AI errors open exactly the page or
 * card they mean. Every change is saved at once; each page resets only what it shows.
 */
export function SettingsDialog({ ai, store, ui, desktop }: { ai: AiController; store: AppStore; ui: UiSnapshot; desktop: boolean }) {
  const navigator = ai.settingsNavigator;
  const { open, target, request } = useSettingsNavigator(navigator);
  const section = target.section;
  const selectedTab = useRef<HTMLButtonElement>(null);
  const focusTab = useRef(false);
  const close = useCallback(() => navigator.close(), [navigator]);
  const [providerId, selectProvider] = useSelectedProvider(target, request);

  // The focus goes along to the new tab, after a click too: WebKit does not focus a clicked button.
  // When the page stays, nothing would use the request up.
  const show = useCallback(
    (next: SettingsSection) => {
      focusTab.current = next !== navigator.snapshot().target.section;
      navigator.open({ section: next });
    },
    [navigator],
  );

  useEffect(() => {
    const tab = selectedTab.current;
    if (!open || !tab) return;
    if (focusTab.current) tab.focus();
    else tab.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    focusTab.current = false;
  }, [open, section]);

  // The canvas ignores the keyboard while a dialog is open, and the browser must not act instead.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || isImeKeyEvent(e)) return;
      if (isCommaShortcut(e) && !e.shiftKey) {
        e.preventDefault(); // already open
      } else if (isSlashShortcut(e)) {
        e.preventDefault();
        show('shortcuts');
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open, show]);

  const onTabKey = (e: ReactKeyboardEvent) => {
    // Both axes: the list is vertical in a wide window and a horizontal strip in a narrow one.
    let next: SettingsSection;
    if (e.key === 'ArrowDown' || e.key === 'ArrowRight') next = adjacentSection(section, 1);
    else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') next = adjacentSection(section, -1);
    else if (e.key === 'Home') next = SETTINGS_SECTIONS[0];
    else if (e.key === 'End') next = SETTINGS_SECTIONS[SETTINGS_SECTIONS.length - 1];
    else return;
    e.preventDefault();
    show(next);
  };

  const change = (patch: Partial<Preferences>) => store.updatePrefs(patch);
  const page = (): ReactNode => {
    switch (section) {
      case 'input':
        return <InputPage store={store} prefs={ui.prefs} platformInfo={ai.platformInfo} onChange={change} />;
      case 'canvas':
        return <CanvasPage prefs={ui.prefs} onChange={change} onShowSegmentation={() => navigator.open({ section: 'ai-modules', module: 'segmentation' })} />;
      case 'document':
        return <DocumentPage prefs={ui.prefs} platformInfo={ai.platformInfo} memoryOnly={ui.draftMemoryOnly} onChange={change} />;
      case 'ai-modules':
        return (
          <AiModulesPage
            ai={ai}
            module={target.section === 'ai-modules' ? target.module : undefined}
            request={request}
            onShowProvider={(id) => navigator.open({ section: 'ai-providers', providerId: id })}
          />
        );
      case 'ai-providers':
        return <AiProvidersPage ai={ai} selected={providerId} onSelect={selectProvider} />;
      case 'shortcuts':
        return <ShortcutsPage desktop={desktop} />;
      case 'storage':
        return <StoragePage ai={ai} store={store} memoryOnly={ui.draftMemoryOnly} />;
      case 'about':
        return <AboutPage ai={ai} store={store} />;
    }
  };

  return (
    <Dialog open={open} onClose={close} labelledBy="settings-title" className="sheet--settings" initialFocus={selectedTab}>
      <div className="sheet__panel settings">
        <header className="sheet__header">
          <h2 id="settings-title">{S.title}</h2>
          <button type="button" className="mini-button" aria-label={S.close} title={S.close} onClick={close}>
            <CloseIcon size={18} />
          </button>
        </header>
        <div className="settings__body">
          <div className="settings__sidebar">
            <div className="settings__nav" role="tablist" aria-orientation="vertical" aria-label={S.navLabel} onKeyDown={onTabKey}>
              {SETTINGS_GROUPS.map((group) => (
                <div key={group.id} className="settings__group" role="presentation">
                  <div className="settings__group-title" aria-hidden="true">
                    {S.groups[group.id]}
                  </div>
                  {group.sections.map((id) => {
                    const selected = id === section;
                    const Icon = ICONS[id];
                    return (
                      <button
                        key={id}
                        ref={selected ? selectedTab : undefined}
                        id={tabId(id)}
                        type="button"
                        role="tab"
                        aria-selected={selected}
                        aria-controls="settings-page"
                        tabIndex={selected ? 0 : -1}
                        className={`settings__tab${selected ? ' is-active' : ''}`}
                        onClick={() => show(id)}
                      >
                        <Icon size={17} />
                        {S.sections[id]}
                      </button>
                    );
                  })}
                </div>
              ))}
            </div>
            <div className="settings__saved">
              <span className="status__dot" aria-hidden="true" />
              {S.autoSavedHint}
            </div>
          </div>
          <div className="settings__main">
            {/* A page starts at its top. */}
            <div key={section} id="settings-page" className="settings__content" role="tabpanel" aria-labelledby={tabId(section)} tabIndex={0}>
              <h3 className="settings__page-title">{S.sections[section]}</h3>
              {page()}
            </div>
            <PageReset ai={ai} store={store} section={section} />
          </div>
        </div>
      </div>
      {/* The canvas copy is covered by the open dialog (and hidden while this one is shown). */}
      <Toasts store={store} toasts={ui.toasts} />
    </Dialog>
  );
}

/**
 * The service shown on 服务连接: the last one picked, or the one a link asked for since. A link counts
 * in the very render that opens the page, so no other service's API key is read on the way.
 */
function useSelectedProvider(target: SettingsTarget, request: number): [string, (id: string) => void] {
  const [picked, setPicked] = useState({ id: '', request: 0 });
  const linked = target.section === 'ai-providers' && picked.request < request ? target.providerId : undefined;
  useEffect(() => {
    if (linked) setPicked({ id: linked, request });
  }, [linked, request]);
  return [linked ?? picked.id, (id) => setPicked({ id, request })];
}

/** The reset of a page: exactly what the page shows, never the services when options are reset. */
function PageReset({ ai, store, section }: { ai: AiController; store: AppStore; section: SettingsSection }) {
  switch (section) {
    case 'input':
    case 'canvas':
    case 'document':
      return (
        <PageFooter
          label={S.resetPage}
          onClick={() => {
            store.resetPrefs(PAGE_PREFERENCES[section]);
            store.toast(copy.toasts.pageReset, 'success');
          }}
        />
      );
    case 'ai-modules':
      return <PageFooter label={S.resetPage} onClick={() => void resetModulesPage(ai, store)} />;
    case 'ai-providers':
      return <PageFooter danger label={S.providers.removeAll} hint={S.providers.removeAllHint} onClick={() => void removeAllProviders(ai)} />;
    default:
      return null;
  }
}

function PageFooter({ label, hint, danger, onClick }: { label: string; hint?: string; danger?: boolean; onClick: () => void }) {
  return (
    <footer className="sheet__footer settings__footer">
      {hint && <small>{hint}</small>}
      <button type="button" className={`button button--quiet${danger ? ' button--danger' : ''}`} onClick={onClick}>
        {label}
      </button>
    </footer>
  );
}
