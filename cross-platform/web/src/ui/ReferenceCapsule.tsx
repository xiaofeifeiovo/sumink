/**
 * 参考资料 capsule beside the document pill: `📄 paper.pdf · P.5`, `📁 线性代数 (6)` or `+ 资料`
 * (amber when a file is missing). Its menu adds files / a folder, refreshes folder snapshots,
 * lists what is attached (relocate, show in folder, remove), opens the reader panel and holds the
 * L2 switches (局部提问 on, 自动检查 off by default). PDF / MD / TXT can be dropped on it.
 */
import { useCallback, useRef, useState } from 'react';
import type { AiController } from '../ai/controller';
import type { ReferenceRuntimeItem, ReferenceSnapshot } from '../ai/referenceStore';
import type { PlatformAdapter, PlatformInfo } from '../platform/types';
import { MenuItem, MenuToggle } from './AppMenu';
import { copy } from './copy';
import { FileTextIcon, FolderIcon, LocateIcon, OpenIcon, PanelIcon, PdfIcon, PlusIcon, RefreshIcon, SettingsIcon, TrashIcon, WarningIcon } from './icons';
import { Popover } from './Popover';
import { keepFocus } from './ToolPopovers';
import { useAiSettings, useReferences } from './useAi';

const R = copy.reference;
export const ALLOW_ACCESS_LABEL = R.popover.allowAccess;

export function referenceIcon(item: Pick<ReferenceRuntimeItem, 'kind'>, size = 16) {
  return item.kind === 'pdf' ? <PdfIcon size={size} /> : <FileTextIcon size={size} />;
}

/** The capsule's text: the active (or only) file with its page, a folder with its count, or `+ 资料`. */
export function capsuleLabel(refs: ReferenceSnapshot): { icon: 'add' | 'file' | 'folder'; text: string; count?: number } {
  const items = refs.items;
  if (items.length === 0) return { icon: 'add', text: R.chip.addLabel };
  const folders = refs.roots.filter((r) => r.kind === 'folder');
  if (refs.roots.length === 1 && folders.length === 1) return { icon: 'folder', text: folders[0].name, count: items.length };
  const active = items.find((i) => i.id === refs.activeRefId) ?? items[0];
  const page = active.id === refs.activeRefId && active.kind === 'pdf' ? refs.activePage : undefined;
  return { icon: 'file', text: page != null ? `${active.name} · P.${page}` : active.name, count: items.length > 1 ? items.length : undefined };
}

export function ReferenceCapsule({
  ai,
  adapter,
  platformInfo,
  panelOpen,
  onTogglePanel,
  onDropFiles,
}: {
  ai: AiController;
  adapter: PlatformAdapter;
  platformInfo: PlatformInfo;
  panelOpen: boolean;
  onTogglePanel: (open?: boolean) => void;
  /** HTML5 drop of PDF / MD / TXT files (web); the desktop shell uses native drops. */
  onDropFiles: (files: File[]) => void;
}) {
  const refs = useReferences(ai);
  const settings = useAiSettings(ai);
  const [open, setOpen] = useState(false);
  const [dropping, setDropping] = useState(false);
  const anchor = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);
  const run = (fn: () => void) => () => {
    setOpen(false);
    fn();
  };
  const label = capsuleLabel(refs);
  const missing = refs.items.filter((i) => i.missing || i.needsAuthorization);
  const hasFolder = refs.roots.some((r) => r.kind === 'folder');
  const P = R.popover;

  const openItem = (item: ReferenceRuntimeItem) => {
    ai.setReferenceActiveView(item.id, item.id === refs.activeRefId ? refs.activePage : item.kind === 'pdf' ? 1 : undefined);
    onTogglePanel(true);
  };

  const title = missing.length > 0 ? R.chip.missingTitle(missing.map((m) => m.name).join('、')) : label.icon === 'add' ? P.addFiles : label.text;
  return (
    <div
      ref={anchor}
      className={`reference-capsule glass${label.icon === 'add' ? ' reference-capsule--empty' : ''}${missing.length ? ' reference-capsule--missing' : ''}${dropping ? ' is-dropping' : ''}${open ? ' is-open' : ''}`}
      onDragEnter={(e) => {
        if (!Array.from(e.dataTransfer.types).includes('Files')) return;
        e.preventDefault();
        setDropping(true);
      }}
      onDragOver={(e) => {
        if (!Array.from(e.dataTransfer.types).includes('Files')) return;
        e.preventDefault();
        e.stopPropagation();
        e.dataTransfer.dropEffect = 'copy';
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropping(false);
      }}
      onDrop={(e) => {
        if (!Array.from(e.dataTransfer.types).includes('Files')) return;
        e.preventDefault();
        e.stopPropagation();
        setDropping(false);
        const files = Array.from(e.dataTransfer.files);
        if (files.length) onDropFiles(files);
      }}
    >
      <button
        type="button"
        className="reference-capsule__button"
        title={title}
        aria-haspopup="menu"
        aria-expanded={open}
        onPointerDown={keepFocus}
        onClick={() => setOpen((v) => !v)}
      >
        {missing.length > 0 ? (
          <WarningIcon size={16} />
        ) : label.icon === 'add' ? (
          <PlusIcon size={16} />
        ) : label.icon === 'folder' ? (
          <FolderIcon size={16} />
        ) : (
          <FileTextIcon size={16} />
        )}
        <span className="reference-capsule__text">{label.text}</span>
        {label.count != null && <span className="reference-capsule__count">{label.icon === 'folder' ? `(${label.count})` : R.chip.countBadge(label.count)}</span>}
      </button>
      {refs.items.length > 0 && (
        <button
          type="button"
          className={`reference-capsule__panel${panelOpen ? ' is-active' : ''}`}
          aria-pressed={panelOpen}
          aria-label={panelOpen ? P.closePanel : P.openPanel}
          title={panelOpen ? P.closePanel : P.openPanel}
          onPointerDown={keepFocus}
          onClick={() => onTogglePanel()}
        >
          <PanelIcon size={17} />
        </button>
      )}

      <Popover anchor={anchor} open={open} onClose={close} label={P.title} align="start" className="popover--menu reference-menu">
        <div className="menu" role="menu">
          <div className="menu__heading">{P.title}</div>
          {refs.items.length === 0 ? (
            <div className="menu__info">{P.empty}</div>
          ) : (
            <ul className="reference-menu__list">
              {refs.items.map((item) => (
                <ReferenceRow
                  key={item.id}
                  ai={ai}
                  adapter={adapter}
                  item={item}
                  active={item.id === refs.activeRefId}
                  canReveal={platformInfo.supportsNativeFiles}
                  onOpen={run(() => openItem(item))}
                />
              ))}
            </ul>
          )}
          <div className="menu__separator" role="separator" />
          <MenuItem icon={<OpenIcon size={18} />} label={P.addFiles} onClick={run(() => void ai.attachReferenceFiles())} />
          <MenuItem icon={<FolderIcon size={18} />} label={P.addFolder} onClick={run(() => void ai.attachReferenceFolder())} />
          {hasFolder && platformInfo.supportsNativeFiles && (
            <MenuItem icon={<RefreshIcon size={18} />} label={P.refreshFolder} onClick={run(() => void ai.refreshReferenceFolders())} />
          )}
          <MenuItem
            icon={<PanelIcon size={18} />}
            label={panelOpen ? P.closePanel : P.openPanel}
            onClick={run(() => onTogglePanel(!panelOpen))}
          />
          {refs.items.length > 0 && (
            <MenuItem icon={<TrashIcon size={18} />} label={P.clearAll} danger onClick={run(() => ai.clearReferences())} />
          )}
          <div className="menu__separator" role="separator" />
          <div className="menu__heading">{P.toolsHeading}</div>
          <MenuToggle
            icon={<SettingsIcon size={18} />}
            label={P.toolsAskLabel}
            checked={settings.referenceToolsForAsk}
            onChange={(v) => ai.toggleReferenceTools('ask', v)}
          />
          <MenuToggle
            icon={<SettingsIcon size={18} />}
            label={P.toolsCheckLabel}
            checked={settings.referenceToolsForCheck}
            onChange={(v) => ai.toggleReferenceTools('check', v)}
          />
          <div className="menu__info reference-menu__hint">{P.toolsHint}</div>
          <div className="menu__info reference-menu__hint">{P.toolsDocumentHint}</div>
          <div className="menu__info reference-menu__hint">{P.dropHint}</div>
        </div>
      </Popover>
    </div>
  );
}

function ReferenceRow({
  ai,
  adapter,
  item,
  active,
  canReveal,
  onOpen,
}: {
  ai: AiController;
  adapter: PlatformAdapter;
  item: ReferenceRuntimeItem;
  active: boolean;
  canReveal: boolean;
  onOpen: () => void;
}) {
  const P = R.popover;
  const broken = item.missing || item.needsAuthorization;
  const sub = item.relativePath && item.relativePath !== item.name ? item.relativePath : '';
  return (
    <li className={`reference-row${active ? ' is-active' : ''}${broken ? ' is-missing' : ''}`}>
      <button type="button" className="reference-row__main" onClick={onOpen} title={item.name}>
        <span className="reference-row__icon">{broken ? <WarningIcon size={16} /> : referenceIcon(item)}</span>
        <span className="reference-row__text">
          <span className="reference-row__name">{item.name}</span>
          {broken ? <span className="reference-row__sub reference-row__sub--warn">{P.missingStatus}</span> : sub && <span className="reference-row__sub">{sub}</span>}
        </span>
      </button>
      <span className="reference-row__actions">
        {item.needsAuthorization && !item.missing && (
          <button type="button" className="button button--small" onClick={() => ai.referenceStore.grantAccess(item.id)}>
            {P.allowAccess}
          </button>
        )}
        {broken && (
          <button type="button" className="mini-button" aria-label={P.relocate} title={P.relocate} onClick={() => void ai.relocateReferenceItem(item.id)}>
            <LocateIcon size={15} />
          </button>
        )}
        {canReveal && item.localPath && !item.missing && (
          <button type="button" className="mini-button" aria-label={P.reveal} title={P.reveal} onClick={() => void adapter.revealInFolder(item.localPath!).catch(() => undefined)}>
            <FolderIcon size={15} />
          </button>
        )}
        <button type="button" className="mini-button mini-button--danger" aria-label={P.remove} title={P.remove} onClick={() => ai.removeReferenceItem(item.id)}>
          <TrashIcon size={15} />
        </button>
      </span>
    </li>
  );
}
