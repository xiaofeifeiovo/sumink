/**
 * 「基于参考资料新建…」: pick reference files or a folder; the app then creates `paper.sumink` /
 * `<folder>.sumink` (desktop: next to the material, via the save panel) with the material attached.
 */
import { Dialog } from './Dialog';
import { copy } from './copy';
import { CloseIcon, FolderIcon, OpenIcon } from './icons';

const D = copy.reference.newDialog;

export function NewFromReferenceDialog({
  open,
  onClose,
  onPickFiles,
  onPickFolder,
}: {
  open: boolean;
  onClose: () => void;
  onPickFiles: () => void;
  onPickFolder: () => void;
}) {
  return (
    <Dialog open={open} onClose={onClose} labelledBy="new-from-reference-title" className="sheet--new-ref">
      <div className="sheet__panel new-ref">
        <header className="sheet__header new-ref__header">
          <h2 id="new-from-reference-title">{D.title}</h2>
          <button type="button" className="mini-button" aria-label={copy.shortcutsDialog.close} title={copy.shortcutsDialog.close} onClick={onClose}>
            <CloseIcon size={18} />
          </button>
        </header>
        <div className="new-ref__choices">
          <button
            type="button"
            className="new-ref__choice"
            onClick={() => {
              onClose();
              onPickFiles();
            }}
          >
            <OpenIcon size={22} />
            <span>{D.pickFiles}</span>
          </button>
          <button
            type="button"
            className="new-ref__choice"
            onClick={() => {
              onClose();
              onPickFolder();
            }}
          >
            <FolderIcon size={22} />
            <span>{D.pickFolder}</span>
          </button>
        </div>
        <p className="new-ref__hint">{D.hint}</p>
      </div>
    </Dialog>
  );
}
