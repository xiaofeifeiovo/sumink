import type { AppStore, UiSnapshot } from '../model/store';
import { copy } from './copy';
import { FitIcon, MinusIcon, PlusIcon, WarningIcon } from './icons';
import { keepFocus } from './ToolPopovers';

const ZOOM_STEPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 2, 2.5, 3, 4, 5];

function nextZoom(current: number, direction: 1 | -1): number {
  if (direction > 0) return ZOOM_STEPS.find((z) => z > current + 1e-3) ?? ZOOM_STEPS[ZOOM_STEPS.length - 1];
  return [...ZOOM_STEPS].reverse().find((z) => z < current - 1e-3) ?? ZOOM_STEPS[0];
}

export type SaveIndicatorMode = 'saving' | 'unsaved' | 'draft' | 'memory' | 'saved';

/**
 * What the save dot says. Green 「已自动保存」 only when the edits really are in a file (or there is
 * nothing to save); an unbound board whose edits sit in the offline cache is a 「草稿」 (「仅暂存内存」
 * without IndexedDB: gone once the page closes), and a bound file with edits not yet written is
 * 「未保存」.
 */
export function saveIndicator(ui: Pick<UiSnapshot, 'saveStatus' | 'fileDirty' | 'hasBoundFile'> & Partial<Pick<UiSnapshot, 'draftMemoryOnly'>>): {
  mode: SaveIndicatorMode;
  text: string;
  title: string;
} {
  if (ui.saveStatus === 'saving') return { mode: 'saving', text: copy.status.savingLocal, title: copy.status.savingLocal };
  if (ui.saveStatus === 'unsaved' || (ui.hasBoundFile && ui.fileDirty)) {
    return { mode: 'unsaved', text: copy.status.unsavedChanges, title: copy.status.unsavedChanges };
  }
  if (!ui.hasBoundFile && ui.fileDirty) {
    if (ui.draftMemoryOnly) return { mode: 'memory', text: copy.status.memoryDraft, title: copy.status.memoryDraftHint };
    return { mode: 'draft', text: copy.status.savedDraft, title: copy.status.savedDraftHint };
  }
  return { mode: 'saved', text: copy.status.savedLocal, title: copy.status.savedLocal };
}

/** Bottom pill: zoom, counts and the save state; a way to 关于与诊断 only while the WASM core is missing. */
export function StatusBar({ store, ui, onShowDiagnostics }: { store: AppStore; ui: UiSnapshot; onShowDiagnostics: () => void }) {
  const save = saveIndicator(ui);
  return (
    // Not a live region: the counts change with every stroke.
    <div className="status glass" role="group" aria-label={copy.status.barLabel}>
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

      <span className="status__divider" aria-hidden="true" />

      <span className={`status__save status__save--${save.mode}`} title={save.title}>
        <span className="status__dot" aria-hidden="true" />
        <span className="status__save-text">{save.text}</span>
      </span>

      {ui.engineKind === 'fallback' && (
        <button type="button" className="status__alert" title={copy.status.engineFallbackHint} onPointerDown={keepFocus} onClick={onShowDiagnostics}>
          <WarningIcon size={14} />
          <span className="status__alert-text">{copy.status.engineFallbackChip}</span>
        </button>
      )}
    </div>
  );
}
