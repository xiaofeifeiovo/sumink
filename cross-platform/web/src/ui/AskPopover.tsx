/**
 * The answer of a 局部提问, anchored to its lavender frame. It does NOT close on a press outside
 * (the user writes on the canvas while reading) — only × or Esc; closing never cancels a running
 * follow-up (the reply lands later and lights the frame's unread dot).
 *
 * Shows the question, every round (Markdown + native MathML), clickable reference citations,
 * stale / interrupted / failed notices with 重新提问 / 重试 / 取消提问, a one-line follow-up box,
 * and 钉在画布上 · 复制 · 忽略.
 */
import { memo, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type { AskRecord, AskTurnRecord } from '../wasm/contract';
import type { AiController } from '../ai/controller';
import { noteContent } from '../ai/askManager';
import { deriveAskGeometry, rectFromTuple } from '../model/board';
import { Change, type AppStore } from '../model/store';
import { CanvasAnchor, revisionOf } from './CanvasAnchor';
import { copy } from './copy';
import { CloseIcon, CopyIcon, PinIcon, RefreshIcon, SendIcon, SparkIcon, WarningIcon } from './icons';
import { renderMarkdownMath } from './markdownMath';
import { Popover } from './Popover';
import { useAskManager, useStoreChanges } from './useAi';

export type CitationTarget = { refId: string; page?: number; section?: string };

const S = copy.ask.popover;

/** Markdown + MathML of an answer (markdown-it with raw HTML off, math by the WASM engine). */
export const MarkdownMath = memo(function MarkdownMath({ ai, text, className }: { ai: AiController; text: string; className?: string }) {
  const html = useMemo(() => {
    const engine = ai.store.engine;
    try {
      return renderMarkdownMath(text, (latex, display) => engine.latexToMathMl(latex, display));
    } catch {
      return engine.renderLatexHtml(text);
    }
  }, [ai, text]);
  return <div className={`markdown-math${className ? ` ${className}` : ''}`} dangerouslySetInnerHTML={{ __html: html }} />;
});

/** Plain-text copy of an ask: the answer (one round) or every round, condensed. */
export function askCopyText(ask: AskRecord): string {
  return noteContent(ask.turns).markdown;
}

export function AskPopover({
  ai,
  store,
  boundsRef,
  onCitation,
}: {
  ai: AiController;
  store: AppStore;
  boundsRef: RefObject<HTMLElement | null>;
  onCitation: (target: CitationTarget) => void;
}) {
  useStoreChanges(store, Change.viewport | Change.asks | Change.board);
  const manager = useAskManager(ai);
  const anchor = useRef<HTMLDivElement>(null);
  const ask = manager.openAskId ? store.ask(manager.openAskId) : null;
  const geometry = ask ? deriveAskGeometry(store.board, ask) : null;
  const rect = ask ? geometry?.bounds ?? rectFromTuple(ask.lastCompleteBounds) : null;
  const close = () => ai.askManager.setOpenAsk(null);

  return (
    <>
      <CanvasAnchor ref={anchor} store={store} rect={rect} />
      <Popover
        anchor={anchor}
        open={!!ask && !!rect}
        onClose={close}
        label={S.title}
        align="end"
        className="ask-popover"
        dismissOnOutsideClick={false}
        boundsRef={boundsRef}
        trackSize
        revision={revisionOf(store, rect)}
      >
        {ask && (
          <AskPopoverBody
            key={ask.id}
            ai={ai}
            ask={ask}
            stale={geometry?.state === 'stale'}
            busy={manager.runningAskIds.includes(ask.id) || manager.queuedAskIds.includes(ask.id)}
            pendingFollowUps={manager.pendingFollowUps[ask.id] ?? []}
            onClose={close}
            onCitation={onCitation}
          />
        )}
      </Popover>
    </>
  );
}

function AskPopoverBody({
  ai,
  ask,
  stale,
  busy,
  pendingFollowUps,
  onClose,
  onCitation,
}: {
  ai: AiController;
  ask: AskRecord;
  stale: boolean;
  busy: boolean;
  pendingFollowUps: readonly string[];
  onClose: () => void;
  onCitation: (target: CitationTarget) => void;
}) {
  const [followUp, setFollowUp] = useState('');
  const scrollRef = useRef<HTMLDivElement>(null);
  const turns = ask.turns;
  const firstQuestion = turns.find((t) => t.role === 'user')?.content.trim() ?? '';
  const rest = turns.slice(turns.findIndex((t) => t.role === 'user') + 1);
  const hasAnswer = turns.some((t) => t.role === 'assistant' && t.content.trim());
  const failed = !busy && (ask.status === 'error' || ask.status === 'interrupted');

  // New content scrolls into view (a reply arriving, a follow-up sent).
  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [turns.length, pendingFollowUps.length, busy]);

  const sendFollowUp = () => {
    const text = followUp.trim();
    if (!text) return;
    if (!ai.askConfigured) {
      ai.openSettings({ section: 'ai-modules', module: 'ask' });
      return;
    }
    if (ai.askManager.sendFollowUp(ask.id, text)) setFollowUp('');
  };

  const reask = () => {
    if (!ai.askConfigured) ai.openSettings({ section: 'ai-modules', module: 'ask' });
    else ai.askManager.reask(ask.id);
  };

  return (
    <div className="ask-popover__body">
      <header className="ask-popover__header">
        <SparkIcon size={16} />
        <h3>{S.title}</h3>
        {ask.model && <span className="ask-popover__model" title={`${S.modelPrefix}${ask.model}`}>{ask.model}</span>}
        <button type="button" className="mini-button" aria-label={S.closeButton} title={S.closeButton} onClick={onClose}>
          <CloseIcon size={15} />
        </button>
      </header>

      <div ref={scrollRef} className="ask-popover__scroll">
        <p className="ask-popover__question">
          <span className="ask-popover__question-label">{S.questionPrefix}</span>
          {firstQuestion || S.defaultQuestionLabel}
        </p>

        {stale && (
          <p className="ask-notice ask-notice--stale">
            <WarningIcon size={15} />
            {S.staleNotice}
          </p>
        )}
        {failed && (
          <p className="ask-notice ask-notice--error" role="alert">
            <WarningIcon size={15} />
            {ask.status === 'interrupted' ? S.interruptedNotice : copy.ask.toasts.askFailed(ask.errorMessage ?? '')}
          </p>
        )}

        {rest.map((turn, i) => (
          <Turn key={`${i}:${turn.createdAt}`} ai={ai} turn={turn} onCitation={onCitation} />
        ))}
        {pendingFollowUps.map((q, i) => (
          <div key={`pending-${i}`} className="ask-turn ask-turn--user is-queued">
            {q}
          </div>
        ))}
        {busy && (
          <div className="ask-turn ask-turn--thinking" role="status">
            <span className="spinner" aria-hidden="true" />
            {rest.some((t) => t.role === 'user') || pendingFollowUps.length > 0 ? S.followUpThinking : copy.ask.badge.pending}
          </div>
        )}
      </div>

      {(stale || failed || busy) && (
        <div className="ask-popover__status-actions">
          {(stale || failed) && (
            <button type="button" className="button button--small" onClick={reask}>
              <RefreshIcon size={14} />
              {failed && !stale ? copy.ask.badge.retry : S.reaskButton}
            </button>
          )}
          {busy && (
            <button type="button" className="button button--small button--quiet" onClick={() => ai.askManager.cancelAsk(ask.id)}>
              {S.cancelButton}
            </button>
          )}
        </div>
      )}

      <form
        className="ask-popover__followup"
        onSubmit={(e) => {
          e.preventDefault();
          sendFollowUp();
        }}
      >
        <input
          className="field"
          type="text"
          value={followUp}
          placeholder={S.followUpPlaceholder}
          aria-label={S.followUpSend}
          enterKeyHint="send"
          onChange={(e) => setFollowUp(e.target.value)}
        />
        <button type="submit" className="button button--primary button--small" disabled={!followUp.trim()} aria-label={S.followUpSend} title={S.followUpSend}>
          <SendIcon size={15} />
          <span className="ask-popover__send-label">{S.followUpSend}</span>
        </button>
      </form>

      <footer className="ask-popover__footer">
        <button type="button" className="button button--small" disabled={!hasAnswer} onClick={() => ai.pinAsk(ask.id)}>
          <PinIcon size={15} />
          {S.pinButton}
        </button>
        <button type="button" className="button button--small button--quiet" disabled={!hasAnswer} onClick={() => void ai.copyText(askCopyText(ask))}>
          <CopyIcon size={15} />
          {S.copyButton}
        </button>
        <span className="ask-popover__spacer" />
        <button type="button" className="button button--small button--quiet" onClick={() => ai.askManager.dismissAsk(ask.id)}>
          {S.dismissButton}
        </button>
      </footer>
    </div>
  );
}

function Turn({ ai, turn, onCitation }: { ai: AiController; turn: AskTurnRecord; onCitation: (target: CitationTarget) => void }) {
  if (turn.role === 'user') return <div className="ask-turn ask-turn--user">{turn.content}</div>;
  const citations = turn.citations ?? [];
  return (
    <div className="ask-turn ask-turn--assistant">
      <MarkdownMath ai={ai} text={turn.content} />
      {citations.length > 0 && (
        <div className="ask-citations">
          <span className="ask-citations__label">{S.citationsPrefix}</span>
          {citations.map((c, i) => {
            const item = ai.referenceStore.item(c.refId);
            const name = item?.name ?? c.refId;
            const where = c.page != null ? ` · P.${c.page}` : c.section ? ` · ${c.section}` : '';
            return (
              <button
                key={`${c.refId}:${c.page ?? ''}:${c.section ?? ''}:${i}`}
                type="button"
                className="tag-chip ask-citation"
                disabled={!item}
                title={copy.reference.chip.activeTitle(name, c.page)}
                onClick={() => onCitation(c)}
              >
                {name}
                {where}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
