import { useCallback, useRef, useState, type ReactNode } from 'react';
import type { AppStore, UiSnapshot } from '../model/store';
import { copy } from './copy';
import {
  AppMark,
  BlocksIcon,
  FolderIcon,
  FileTextIcon,
  CheckIcon,
  ExportIcon,
  GridIcon,
  ImageIcon,
  KeyboardIcon,
  MoreIcon,
  NewIcon,
  OpenIcon,
  PalmIcon,
  PdfIcon,
  SaveIcon,
  SettingsIcon,
  SparkIcon,
  TrashIcon,
} from './icons';
import { Popover } from './Popover';
import { keepFocus } from './ToolPopovers';

export interface AppActions {
  newBoard(): void;
  /** 在文件夹中新建空白笔记… (save panel first, then an empty board bound to that file). */
  newInFolder(): void;
  /** 基于参考资料新建… */
  newFromReference(): void;
  openFile(): void;
  saveFile(saveAs: boolean): void;
  exportPng(): void;
  exportPdf(): void;
  openSettings(): void;
  insertImage(): void;
  clearBoard(): void;
  showShortcuts(): void;
}

const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent);
export const modKey = (key: string, shift = false) => (isMac ? `${shift ? '⇧' : ''}⌘${key}` : `Ctrl+${shift ? 'Shift+' : ''}${key}`);

/** Top-left document pill: app mark, title with an "edited" dot, and the main menu. */
export function AppMenu({
  store,
  ui,
  actions,
  desktopShortcuts = false,
}: {
  store: AppStore;
  ui: UiSnapshot;
  actions: AppActions;
  /** ⌘N / ⇧⌘N are bound (desktop shell); browsers keep them for new windows. */
  desktopShortcuts?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  const close = useCallback(() => setOpen(false), []);
  const run = (fn: () => void) => () => {
    setOpen(false);
    fn();
  };
  const prefs = ui.prefs;

  return (
    <div className="doc-pill glass">
      <span className="doc-pill__mark">
        <AppMark size={26} />
      </span>
      <span className="doc-pill__title" title={ui.docTitle}>
        {ui.docTitle}
      </span>
      {ui.fileDirty && <span className="doc-pill__dirty" aria-label={copy.status.unsavedChanges} title={copy.status.unsavedChanges} />}
      <button
        ref={anchor}
        type="button"
        className={`tool-button doc-pill__menu${open ? ' is-active' : ''}`}
        aria-label={copy.app.name}
        aria-haspopup="menu"
        aria-expanded={open}
        onPointerDown={keepFocus}
        onClick={() => setOpen((v) => !v)}
      >
        <MoreIcon />
      </button>
      <Popover anchor={anchor} open={open} onClose={close} label={copy.app.name} align="start" className="popover--menu">
        <div className="menu" role="menu">
          <MenuItem
            icon={<NewIcon size={18} />}
            label={copy.reference.newMenu.newBlank}
            shortcut={desktopShortcuts ? modKey('N') : undefined}
            onClick={run(actions.newBoard)}
          />
          <MenuItem icon={<FolderIcon size={18} />} label={copy.reference.newMenu.newInFolder} onClick={run(actions.newInFolder)} />
          <MenuItem
            icon={<FileTextIcon size={18} />}
            label={copy.reference.newMenu.newFromReference}
            shortcut={desktopShortcuts ? modKey('N', true) : undefined}
            onClick={run(actions.newFromReference)}
          />
          <div className="menu__separator" role="separator" />
          <MenuItem icon={<OpenIcon size={18} />} label={copy.actions.openFile} shortcut={modKey('O')} onClick={run(actions.openFile)} />
          <MenuItem icon={<SaveIcon size={18} />} label={copy.actions.saveFile} shortcut={modKey('S')} onClick={run(() => actions.saveFile(false))} />
          <MenuItem icon={<SaveIcon size={18} />} label={copy.actions.saveAs} shortcut={modKey('S', true)} onClick={run(() => actions.saveFile(true))} />
          <div className="menu__separator" role="separator" />
          <MenuItem icon={<ImageIcon size={18} />} label={copy.actions.insertImage} onClick={run(actions.insertImage)} />
          <MenuItem
            icon={<ExportIcon size={18} />}
            label={ui.selectionCount > 0 ? copy.actions.exportSelectionPng : copy.actions.exportPng}
            shortcut={modKey('E', true)}
            disabled={!ui.hasExportableContent}
            onClick={run(actions.exportPng)}
          />
          <MenuItem
            icon={<PdfIcon size={18} />}
            label={copy.actions.exportPdf}
            shortcut={modKey('P', true)}
            disabled={!ui.hasExportableContent}
            onClick={run(actions.exportPdf)}
          />
          <div className="menu__separator" role="separator" />
          <MenuToggle icon={<GridIcon size={18} />} label={copy.view.showDotGrid} checked={prefs.showDotGrid} onChange={(v) => store.updatePrefs({ showDotGrid: v })} />
          <MenuToggle icon={<BlocksIcon size={18} />} label={copy.view.showBlocks} checked={prefs.showBlocks} onChange={(v) => store.updatePrefs({ showBlocks: v })} />
          <MenuToggle icon={<SparkIcon size={18} />} label={copy.view.useAiGroups} checked={prefs.useAiGroups} onChange={(v) => store.updatePrefs({ useAiGroups: v })} />
          <MenuToggle
            icon={<PalmIcon size={18} />}
            label={copy.view.palmRejection}
            hint={copy.view.palmRejectionHint}
            checked={prefs.palmRejection}
            onChange={(v) => store.setPalmRejection(v)}
          />
          <div className="menu__separator" role="separator" />
          <MenuItem icon={<SettingsIcon size={18} />} label={copy.actions.openSettings} shortcut={modKey(',')} onClick={run(actions.openSettings)} />
          <MenuItem icon={<KeyboardIcon size={18} />} label={copy.actions.shortcutsHelp} shortcut="?" onClick={run(actions.showShortcuts)} />
          <MenuItem icon={<TrashIcon size={18} />} label={copy.actions.clearBoard} danger disabled={ui.isEmpty} onClick={run(actions.clearBoard)} />
        </div>
      </Popover>
    </div>
  );
}

export function MenuItem({
  icon,
  label,
  hint,
  shortcut,
  disabled,
  danger,
  checked,
  title,
  badge,
  badgeAccent,
  onClick,
}: {
  icon?: ReactNode;
  label: string;
  hint?: string;
  shortcut?: string;
  disabled?: boolean;
  danger?: boolean;
  checked?: boolean;
  title?: string;
  /** Small count at the end (问答记录 total); accent when something is unread. */
  badge?: string;
  badgeAccent?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role={checked === undefined ? 'menuitem' : 'menuitemcheckbox'}
      aria-checked={checked}
      className={`menu__item${danger ? ' menu__item--danger' : ''}`}
      disabled={disabled}
      title={title}
      onClick={onClick}
    >
      <span className="menu__icon">{icon ?? (checked ? <CheckIcon size={15} /> : null)}</span>
      <span className="menu__label">
        {label}
        {hint && <span className="menu__hint">{hint}</span>}
      </span>
      {badge && <span className={`badge menu__badge${badgeAccent ? ' badge--accent' : ''}`}>{badge}</span>}
      {shortcut && <kbd className="menu__shortcut">{shortcut}</kbd>}
    </button>
  );
}

export function MenuToggle({
  icon,
  label,
  hint,
  checked,
  onChange,
}: {
  icon: ReactNode;
  label: string;
  hint?: string;
  checked: boolean;
  onChange: (value: boolean) => void;
}) {
  return (
    <button type="button" role="menuitemcheckbox" aria-checked={checked} className="menu__item" onClick={() => onChange(!checked)}>
      <span className="menu__icon">{icon}</span>
      <span className="menu__label">
        {label}
        {hint && <span className="menu__hint">{hint}</span>}
      </span>
      <span className={`switch${checked ? ' is-on' : ''}`} aria-hidden="true">
        <span className="switch__knob">{checked && <CheckIcon size={10} />}</span>
      </span>
    </button>
  );
}
