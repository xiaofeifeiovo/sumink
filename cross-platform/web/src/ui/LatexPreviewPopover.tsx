/**
 * 「选区转 LaTeX」 bubble next to the selection: a loading state, then a native MathML preview of the
 * result, the LaTeX source (selectable, editable before copying) and three copy buttons —
 * 复制原文 · 复制 $…$ · 复制 $$…$$.
 */
import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type { AiController } from '../ai/controller';
import type { AppStore } from '../model/store';
import { CanvasAnchor, revisionOf } from './CanvasAnchor';
import { copy } from './copy';
import { CloseIcon, CopyIcon, FormulaIcon, WarningIcon } from './icons';
import { Popover } from './Popover';
import { useAskManager, useStoreChanges } from './useAi';

const S = copy.ask.latexPreview;

export function LatexPreviewPopover({ ai, store, boundsRef }: { ai: AiController; store: AppStore; boundsRef: RefObject<HTMLElement | null> }) {
  useStoreChanges(store);
  const { latexPreview: preview } = useAskManager(ai);
  const anchor = useRef<HTMLDivElement>(null);
  const [source, setSource] = useState('');
  const rect = preview?.anchor ?? null;

  useEffect(() => setSource(preview?.status === 'ready' ? (preview.latex ?? '').trim() : ''), [preview]);

  const html = useMemo(() => {
    if (!source.trim()) return '';
    try {
      return ai.store.engine.renderLatexHtml(`$$${source.trim()}$$`);
    } catch {
      return '';
    }
  }, [ai, source]);

  const close = () => ai.askManager.closeLatexPreview();
  const copyAs = (text: string) => void ai.copyText(text, S.copied);
  const latex = source.trim();

  return (
    <>
      <CanvasAnchor ref={anchor} store={store} rect={rect} />
      <Popover
        anchor={anchor}
        open={!!preview}
        onClose={close}
        label={S.title}
        align="end"
        className="latex-preview"
        boundsRef={boundsRef}
        trackSize
        revision={revisionOf(store, rect)}
      >
        {preview && (
          <div className="latex-preview__body">
            <header className="latex-preview__header">
              <FormulaIcon size={16} />
              <h3>{S.title}</h3>
              <button type="button" className="mini-button" aria-label={S.close} title={S.close} onClick={close}>
                <CloseIcon size={15} />
              </button>
            </header>
            {preview.status === 'loading' && (
              <div className="latex-preview__loading" role="status">
                <span className="spinner" aria-hidden="true" />
                {S.loading}
              </div>
            )}
            {preview.status === 'error' && (
              <p className="ask-notice ask-notice--error" role="alert">
                <WarningIcon size={15} />
                {preview.error}
              </p>
            )}
            {preview.status === 'ready' && (
              <>
                <div className="latex-preview__math math-text" dangerouslySetInnerHTML={{ __html: html }} />
                <textarea
                  className="field field--textarea latex-preview__source"
                  value={source}
                  rows={Math.min(6, Math.max(2, source.split('\n').length))}
                  spellCheck={false}
                  aria-label={S.title}
                  onChange={(e) => setSource(e.target.value)}
                />
                <div className="latex-preview__actions">
                  <button type="button" className="button button--small button--primary" disabled={!latex} onClick={() => copyAs(latex)}>
                    <CopyIcon size={14} />
                    {S.copyRaw}
                  </button>
                  <button type="button" className="button button--small" disabled={!latex} onClick={() => copyAs(`$${latex}$`)}>
                    {S.copyInline}
                  </button>
                  <button type="button" className="button button--small" disabled={!latex} onClick={() => copyAs(`$$${latex}$$`)}>
                    {S.copyDisplay}
                  </button>
                </div>
              </>
            )}
          </div>
        )}
      </Popover>
    </>
  );
}
