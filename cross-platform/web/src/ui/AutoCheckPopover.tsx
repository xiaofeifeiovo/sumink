import { useCallback, useMemo, useRef, useState, type RefObject } from 'react';
import type { Rect } from '../wasm/contract';
import type { AiController } from '../ai/controller';
import { detailsButtonRect } from '../canvas/autoCheckOverlay';
import type { AppStore } from '../model/store';
import { copy } from './copy';
import { ChevronDownIcon, CloseIcon, SparkIcon } from './icons';
import { Popover } from './Popover';
import { useAi, useStoreChanges } from './useAi';

/** HTML from `engine.renderLatexHtml`: every text node escaped, math as native MathML. */
function MathText({ ai, text, className }: { ai: AiController; text: string; className?: string }) {
  const html = useMemo(() => ai.store.engine.renderLatexHtml(text), [ai, text]);
  return <div className={`math-text${className ? ` ${className}` : ''}`} dangerouslySetInnerHTML={{ __html: html }} />;
}

/**
 * 详情 of a red / yellow box, anchored to its button and following it while the canvas moves:
 * severity pills, issues (formulas rendered as MathML), related blocks (click to reveal them),
 * what the AI read, and 忽略 / 对此块提问 at the bottom. The block and its related blocks stay
 * highlighted. Positioned inside `.canvas-workspace` (never over the reference panel).
 */
export function AutoCheckPopover({
  ai,
  store,
  boundsRef,
  onAskBlock,
}: {
  ai: AiController;
  store: AppStore;
  boundsRef?: RefObject<HTMLElement | null>;
  /** 「对此块提问」: open the question box on the checked block (canvas bounds). */
  onAskBlock?: (tag: string, rect: Rect) => void;
}) {
  const snapshot = useAi(ai);
  useStoreChanges(store);
  const anchor = useRef<HTMLDivElement>(null);
  const [readingOpen, setReadingOpen] = useState(true);
  const close = useCallback(() => ai.closeDetails(), [ai]);
  const details = snapshot.details;
  const check = details ? ai.checker.result(details.tag) : null;

  // Follow the button through pans and zooms (fall back to where it was clicked, client px →
  // workspace px).
  const origin = boundsRef?.current?.getBoundingClientRect();
  let rect = details?.anchor
    ? { ...details.anchor, x: details.anchor.x - (origin?.left ?? 0), y: details.anchor.y - (origin?.top ?? 0) }
    : { x: -100, y: -100, width: 0, height: 0 };
  if (details) {
    const mark = ai.marks.find((m) => m.tag === details.tag && m.kind === 'issue');
    const button = mark ? detailsButtonRect(mark, store.viewport.scale) : null;
    if (button) {
      const p = store.canvasToScreen({ x: button.x, y: button.y });
      rect = { x: p.x, y: p.y, width: button.width * store.viewport.scale, height: button.height * store.viewport.scale };
    }
  }
  const strings = copy.autoCheck.detailsPopover;

  return (
    <>
      <div ref={anchor} className="popover-anchor" style={{ left: rect.x, top: rect.y, width: rect.width, height: rect.height }} aria-hidden="true" />
      <Popover anchor={anchor} open={!!details && !!check} onClose={close} label={details ? strings.title(details.tag) : ''} align="end" className="check-details" boundsRef={boundsRef} revision={`${rect.x},${rect.y},${rect.width}`}>
        {details && check && (
          <div className="check-details__body">
            <header className="check-details__header">
              <h3>{strings.title(details.tag)}</h3>
              <button type="button" className="mini-button" aria-label={strings.closeButton} title={strings.closeButton} onClick={close}>
                <CloseIcon size={15} />
              </button>
            </header>

            {check.issues.length === 0 ? (
              <p className="check-details__empty">{strings.noIssues}</p>
            ) : (
              <ol className="check-details__issues">
                {check.issues.map((issue, i) => (
                  <li key={i} className={`check-issue check-issue--${issue.severity}`}>
                    <div className="check-issue__head">
                      <span className={`pill pill--${issue.severity}`}>{issue.severity === 'error' ? strings.severityError : strings.severityWarning}</span>
                      <MathText ai={ai} text={issue.summary} className="check-issue__summary" />
                    </div>
                    {issue.detail && <MathText ai={ai} text={issue.detail} className="check-issue__detail" />}
                    {issue.related.length > 0 && (
                      <div className="check-issue__related">
                        <span>{strings.relatedPrefix}</span>
                        {issue.related.map((tag) => (
                          <button key={tag} type="button" className="tag-chip" onClick={() => ai.revealTag(tag)}>
                            {tag}
                          </button>
                        ))}
                      </div>
                    )}
                  </li>
                ))}
              </ol>
            )}

            {check.reading && (
              <section className={`check-details__reading${readingOpen ? ' is-open' : ''}`}>
                <button type="button" className="disclosure" aria-expanded={readingOpen} onClick={() => setReadingOpen((v) => !v)}>
                  <ChevronDownIcon size={14} />
                  {strings.readingHeading}
                </button>
                {readingOpen && <MathText ai={ai} text={check.reading} className="check-details__reading-text" />}
              </section>
            )}

            <footer className="check-details__footer">
              {onAskBlock && (
                <button
                  type="button"
                  className="button button--small"
                  onClick={() => {
                    const bounds = ai.checker.boundsOfTag(details.tag);
                    if (!bounds) return;
                    const tag = details.tag;
                    ai.closeDetails();
                    onAskBlock(tag, bounds);
                  }}
                >
                  <SparkIcon size={14} />
                  {copy.ask.autoCheckAskButton}
                </button>
              )}
              <button type="button" className="button button--quiet" onClick={() => ai.dismiss(details.tag)}>
                {strings.dismissButton}
              </button>
            </footer>
          </div>
        )}
      </Popover>
    </>
  );
}
