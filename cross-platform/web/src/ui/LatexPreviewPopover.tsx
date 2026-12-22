/**
 * 「选区转 LaTeX」 bubble next to the selection: a loading state, then a native MathML preview of the
 * result, the LaTeX source (selectable, editable before copying) and three copy buttons —
 * 复制原文 · 复制 $…$ · 复制 $$…$$.
 */
import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type { AiController } from '../ai/controller';
import type { LatexPreviewState } from '../ai/askManager';
import type { AppStore } from '../model/store';
import { CanvasAnchor, revisionOf } from './CanvasAnchor';
import { copy } from './copy';
import { CheckIcon, CloseIcon, CopyIcon, FormulaIcon, WarningIcon } from './icons';
import { Popover } from './Popover';
import { useAskManager, useStoreChanges } from './useAi';

const S = copy.ask.latexPreview;

type CopyKind = 'raw' | 'inline' | 'display';
/** How long a copy button shows its ✓ after a successful copy (ms). */
const COPIED_FLASH_MS = 1400;

export function LatexPreviewPopover({ ai, store, boundsRef }: { ai: AiController; store: AppStore; boundsRef: RefObject<HTMLElement | null> }) {
  useStoreChanges(store);
  const { latexPreview: preview } = useAskManager(ai);
  const anchor = useRef<HTMLDivElement>(null);
  const rect = preview?.anchor ?? null;
  // The recognized LaTeX is derived during render (no empty first frame with disabled buttons);
  // user edits in the textarea are kept for as long as the same result is shown.
  const recognized = preview?.status === 'ready' ? (preview.latex ?? '').trim() : '';
  const [edit, setEdit] = useState<{ preview: LatexPreviewState; text: string } | null>(null);
  const source = edit && edit.preview === preview ? edit.text : recognized;
  const setSource = (text: string) => setEdit({ preview, text });

  const [copied, setCopied] = useState<{ preview: LatexPreviewState; kind: CopyKind } | null>(null);
  const copiedKind = copied && copied.preview === preview ? copied.kind : null;
  const flashTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (flashTimer.current) clearTimeout(flashTimer.current);
    },
    [],
  );

  const html = useMemo(() => {
    if (!source.trim()) return '';
    try {
      return ai.store.engine.renderLatexHtml(`$$${source.trim()}$$`);
    } catch {
      return '';
    }
  }, [ai, source]);

  const close = () => ai.askManager.closeLatexPreview();
  const latex = source.trim();
  const copyAs = (kind: CopyKind, text: string) => {
    const shown = preview;
    void ai.copyText(text, S.copied).then((ok) => {
      if (!ok) return;
      setCopied({ preview: shown, kind });
      if (flashTimer.current) clearTimeout(flashTimer.current);
      flashTimer.current = setTimeout(() => setCopied(null), COPIED_FLASH_MS);
    });
  };
  const copyButton = (kind: CopyKind, label: string, text: string, primary = false) => {
    const done = copiedKind === kind;
    return (
      <button
        type="button"
        className={`button button--small${primary ? ' button--primary' : ''}${done ? ' button--copied' : ''}`}
        disabled={!latex}
        aria-label={done ? `${label} · ${S.copied}` : undefined}
        onClick={() => copyAs(kind, text)}
      >
        {done ? <CheckIcon size={14} /> : primary ? <CopyIcon size={14} /> : null}
        {label}
      </button>
    );
  };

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
                  {copyButton('raw', S.copyRaw, latex, true)}
                  {copyButton('inline', S.copyInline, `$${latex}$`)}
                  {copyButton('display', S.copyDisplay, `$$${latex}$$`)}
                </div>
              </>
            )}
          </div>
        )}
      </Popover>
    </>
  );
}
