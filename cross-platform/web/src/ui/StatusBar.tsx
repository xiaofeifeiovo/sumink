import type { AppStore, UiSnapshot } from '../model/store';
import { copy } from './copy';
import { FitIcon, KeyboardIcon, MinusIcon, PlusIcon } from './icons';
import { keepFocus } from './ToolPopovers';

const ZOOM_STEPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 2, 2.5, 3, 4, 5];

function nextZoom(current: number, direction: 1 | -1): number {
  if (direction > 0) return ZOOM_STEPS.find((z) => z > current + 1e-3) ?? ZOOM_STEPS[ZOOM_STEPS.length - 1];
  return [...ZOOM_STEPS].reverse().find((z) => z < current - 1e-3) ?? ZOOM_STEPS[0];
}

export type SaveIndicatorMode = 'saving' | 'unsaved' | 'draft' | 'saved';

/**
 * What the save dot says. Green 「已自动保存」 only when the edits really are in a file (or there is
 * nothing to save); an unbound board whose edits sit in the offline cache is a 「草稿」, and a bound
 * file with edits not yet written is 「未保存」.
 */
export function saveIndicator(ui: Pick<UiSnapshot, 'saveStatus' | 'fileDirty' | 'hasBoundFile'>): {
  mode: SaveIndicatorMode;
  text: string;
  title: string;
} {
  if (ui.saveStatus === 'saving') return { mode: 'saving', text: copy.status.savingLocal, title: copy.status.savingLocal };
  if (ui.saveStatus === 'unsaved' || (ui.hasBoundFile && ui.fileDirty)) {
    return { mode: 'unsaved', text: copy.status.unsavedChanges, title: copy.status.unsavedChanges };
  }
  if (!ui.hasBoundFile && ui.fileDirty) return { mode: 'draft', text: copy.status.savedDraft, title: copy.status.savedDraftHint };
  return { mode: 'saved', text: copy.status.savedLocal, title: copy.status.savedLocal };
}

/** Bottom pill: zoom, counts, engine and autosave state, shortcuts. */
export function StatusBar({ store, ui, onShowShortcuts }: { store: AppStore; ui: UiSnapshot; onShowShortcuts: () => void }) {
  const save = saveIndicator(ui);
  return (
    <div className="status glass" role="status">
      <div className="status__zoom">
        <button type="button" className="mini-button" aria-label={copy.actions.zoomOut} title={copy.actions.zoomOut} onPointerDown={keepFocus} onClick={() => store.setZoom(nextZoom(ui.zoom, -1))}>
          <MinusIcon size={16} />
        </button>
        <button
          type="button"
          className="status__percent"
          aria-label={copy.actions.resetZoom}
          title={copy.actions.resetZoom}
          onPointerDown={keepFocus}
          onClick={() => store.setZoom(1)}
        >
          {copy.status.zoomPercent(ui.zoom * 100)}
        </button>
        <button type="button" className="mini-button" aria-label={copy.actions.zoomIn} title={copy.actions.zoomIn} onPointerDown={keepFocus} onClick={() => store.setZoom(nextZoom(ui.zoom, 1))}>
          <PlusIcon size={16} />
        </button>
        <button type="button" className="mini-button" aria-label={copy.actions.fitContent} title={copy.actions.fitContent} onPointerDown={keepFocus} onClick={() => store.fitContent()}>
          <FitIcon size={16} />
        </button>
      </div>

      <span className="status__divider" aria-hidden="true" />

      <div className="status__counts">
        {ui.selectionCount > 0 ? (
          <span className="status__selected">{copy.status.selectedCount(ui.selectionCount)}</span>
        ) : (
          <>
            <span>{copy.status.strokesCount(ui.strokeCount)}</span>
            {ui.imageCount > 0 && <span>{copy.status.imagesCount(ui.imageCount)}</span>}
          </>
        )}
        {ui.blockCount !== null && <span className="status__blocks">{copy.status.blocksCount(ui.blockCount)}</span>}
      </div>

      <span className="status__divider status__optional" aria-hidden="true" />

      <span
        className={`status__engine status__optional status__engine--${ui.engineKind}`}
        title={ui.engineKind === 'wasm' ? copy.status.engineReady : copy.status.engineFallback}
      >
        <span className="status__dot" aria-hidden="true" />
        {ui.engineKind === 'wasm' ? copy.status.engineReady : copy.status.engineFallback}
      </span>

      <span className={`status__save status__optional status__save--${save.mode}`} title={save.title}>
        <span className="status__dot" aria-hidden="true" />
        {save.text}
      </span>

      <button type="button" className="mini-button" aria-label={copy.actions.shortcutsHelp} title={copy.actions.shortcutsHelp} onPointerDown={keepFocus} onClick={onShowShortcuts}>
        <KeyboardIcon size={17} />
      </button>
    </div>
  );
}
