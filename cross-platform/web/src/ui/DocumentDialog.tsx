import { useCallback } from 'react';
import type { AiController } from '../ai/controller';
import { copy } from './copy';
import { Dialog } from './Dialog';
import { CloseIcon, CopyIcon, DownloadIcon } from './icons';
import { useAi } from './useAi';

/**
 * 全局转换 result: the Markdown, with copy and download (`<name>.md`) — a native save dialog on the
 * desktop, the share sheet on iPadOS / Android, else a browser download.
 */
export function DocumentDialog({ ai }: { ai: AiController }) {
  const snapshot = useAi(ai);
  const entry = snapshot.documentResult;
  const close = useCallback(() => ai.closeDocumentResult(), [ai]);
  const strings = copy.ai.documentDialog;

  // Native clipboard on Tauri (+ browser fallbacks); a failure shows 「复制失败」.
  const copyMarkdown = async () => {
    if (!entry) return;
    await ai.copyText(entry.result.markdown, copy.toasts.markdownCopied);
  };

  const download = async () => {
    if (!entry) return;
    try {
      const saved = await ai.platform.saveTextFile({
        suggestedName: `${entry.name}.md`,
        filterName: 'Markdown',
        extensions: ['md'],
        content: entry.result.markdown,
        mimeType: 'text/markdown;charset=utf-8',
      });
      if (saved) ai.store.toast(copy.toasts.markdownDownloaded(saved.name), 'success');
    } catch (error) {
      ai.store.toast(copy.toasts.aiRequestFailed(String(error instanceof Error ? error.message : error)), 'error');
    }
  };

  return (
    <Dialog open={entry !== null} onClose={close} labelledBy="document-dialog-title" className="sheet--document">
      {entry && (
        <div className="sheet__panel">
          <header className="sheet__header">
            <div className="sheet__titles">
              <h2 id="document-dialog-title">{strings.title}</h2>
              {entry.result.reusedFixedPages > 0 && <span className="badge badge--accent">{strings.reusedFixedPagesNote(entry.result.reusedFixedPages)}</span>}
            </div>
            <button type="button" className="mini-button" aria-label={strings.close} title={strings.close} onClick={close}>
              <CloseIcon size={18} />
            </button>
          </header>
          <pre className="markdown-preview" tabIndex={0}>
            {entry.result.markdown}
          </pre>
          <footer className="sheet__footer">
            <button type="button" className="button" onClick={() => void copyMarkdown()}>
              <CopyIcon size={16} />
              {strings.copyMarkdown}
            </button>
            <button type="button" className="button button--primary" onClick={() => void download()}>
              <DownloadIcon size={16} />
              {strings.downloadMarkdown}
            </button>
          </footer>
        </div>
      )}
    </Dialog>
  );
}
