/**
 * 「问答记录」: every 局部提问 of the document, newest first, with its state (思考中 / 失败 / 已中断 /
 * 已修改 / 已钉为便签 / 已忽略). Clicking a record centres the canvas on it, pulses its frame and
 * opens the answer; dismissed records can be shown again, any record deleted.
 */
import { useEffect, useRef } from 'react';
import type { AskRecord } from '../wasm/contract';
import type { AiController } from '../ai/controller';
import { deriveAskGeometry } from '../model/board';
import { Change, type AppStore } from '../model/store';
import { copy } from './copy';
import { CloseIcon, EyeIcon, HistoryIcon, LocateIcon, TrashIcon } from './icons';
import { isImeKeyEvent } from './keyboard';
import { useAskManager, useStoreChanges } from './useAi';

const H = copy.ask.history;

interface Tag {
  label: string;
  tone: 'accent' | 'muted' | 'error' | 'ok';
}

function tagsOf(ask: AskRecord, busy: boolean, pinned: boolean, geometryState: 'fresh' | 'stale' | 'orphaned'): Tag[] {
  const tags: Tag[] = [];
  if (busy || ask.status === 'pending') tags.push({ label: H.pendingTag, tone: 'accent' });
  else if (ask.status === 'error') tags.push({ label: H.errorTag, tone: 'error' });
  else if (ask.status === 'interrupted') tags.push({ label: H.interruptedTag, tone: 'error' });
  if (geometryState !== 'fresh') tags.push({ label: H.staleTag, tone: 'muted' });
  if (pinned) tags.push({ label: H.pinnedTag, tone: 'ok' });
  else if (ask.dismissed) tags.push({ label: H.dismissedTag, tone: 'muted' });
  return tags;
}

function timeLabel(at: number): string {
  try {
    const d = new Date(at);
    const now = new Date();
    const sameDay = d.toDateString() === now.toDateString();
    return sameDay
      ? d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
      : d.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

export function AskHistoryPanel({
  ai,
  store,
  open,
  onClose,
  onLocate,
}: {
  ai: AiController;
  store: AppStore;
  open: boolean;
  onClose: () => void;
  /** Centre the canvas on the ask, pulse its frame and open its answer. */
  onLocate: (askId: string) => void;
}) {
  useStoreChanges(store, Change.asks | Change.notes | Change.board);
  const manager = useAskManager(ai);
  const panelRef = useRef<HTMLElement>(null);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || isImeKeyEvent(e) || document.querySelector('.popover')) return;
      e.stopPropagation();
      onClose();
    };
    window.addEventListener('keydown', onKey, true);
    panelRef.current?.focus({ preventScroll: true });
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open, onClose]);

  if (!open) return null;
  const asks = [...store.asks].sort((a, b) => b.createdAt - a.createdAt);
  const pinnedAsks = new Set(store.notes.map((n) => n.askId).filter((id): id is string => !!id));

  return (
    <aside ref={panelRef} className="ask-history glass" aria-label={H.title} tabIndex={-1} onPointerDown={(e) => e.stopPropagation()}>
      <header className="ask-history__header">
        <HistoryIcon size={17} />
        <h3>{H.title}</h3>
        <span className="badge">{asks.length}</span>
        <button type="button" className="mini-button" aria-label={copy.shortcutsDialog.close} title={copy.shortcutsDialog.close} onClick={onClose}>
          <CloseIcon size={15} />
        </button>
      </header>
      {asks.length === 0 ? (
        <p className="ask-history__empty">{H.empty}</p>
      ) : (
        <ol className="ask-history__list">
          {asks.map((ask) => {
            const geometry = deriveAskGeometry(store.board, ask);
            const busy = manager.runningAskIds.includes(ask.id) || manager.queuedAskIds.includes(ask.id);
            const question = ask.turns.find((t) => t.role === 'user')?.content.trim() || copy.ask.popover.defaultQuestionLabel;
            const answer = [...ask.turns].reverse().find((t) => t.role === 'assistant')?.content.replace(/\s+/g, ' ').trim() ?? '';
            const tags = tagsOf(ask, busy, pinnedAsks.has(ask.id), geometry.state);
            const canLocate = geometry.state !== 'orphaned';
            return (
              <li key={ask.id} className={`ask-history__item${ask.dismissed ? ' is-dismissed' : ''}`}>
                <button type="button" className="ask-history__main" onClick={() => onLocate(ask.id)} title={canLocate ? H.jump : undefined}>
                  <span className="ask-history__question">
                    {question}
                    {ask.unread && <span className="ask-badge__dot" aria-hidden="true" />}
                  </span>
                  {answer && <span className="ask-history__answer">{answer.length > 80 ? answer.slice(0, 80) + '…' : answer}</span>}
                  <span className="ask-history__meta">
                    <span className="ask-history__time">{timeLabel(ask.createdAt)}</span>
                    {tags.map((t) => (
                      <span key={t.label} className={`ask-tag ask-tag--${t.tone}`}>
                        {t.label}
                      </span>
                    ))}
                  </span>
                </button>
                <div className="ask-history__actions">
                  {canLocate && (
                    <button type="button" className="mini-button" aria-label={H.jump} title={H.jump} onClick={() => onLocate(ask.id)}>
                      <LocateIcon size={15} />
                    </button>
                  )}
                  {ask.dismissed && (
                    <button type="button" className="mini-button" aria-label={H.restore} title={H.restore} onClick={() => ai.askManager.restoreAsk(ask.id)}>
                      <EyeIcon size={15} />
                    </button>
                  )}
                  <button type="button" className="mini-button mini-button--danger" aria-label={H.delete} title={H.delete} onClick={() => ai.askManager.deleteAsk(ask.id)}>
                    <TrashIcon size={15} />
                  </button>
                </div>
              </li>
            );
          })}
        </ol>
      )}
    </aside>
  );
}
