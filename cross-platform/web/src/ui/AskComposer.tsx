/**
 * 「向 AI 提问」: the light question box anchored under the selection (or under the 自动检查 block
 * from 「对此块提问」). Four one-tap chips send at once; an empty box sends too (the model answers the
 * handwritten `?` in the selection, or explains and checks it). Enter sends, Shift+Enter breaks
 * the line, Esc closes the box only (the selection stays). Sending closes the box and clears the
 * lasso selection; the request runs in the background.
 */
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { Rect } from '../wasm/contract';
import type { AiController } from '../ai/controller';
import { Change, type AppStore } from '../model/store';
import { CanvasAnchor, revisionOf } from './CanvasAnchor';
import { copy } from './copy';
import { CloseIcon, SendIcon, SparkIcon } from './icons';
import { isImeKeyEvent } from './keyboard';
import { Popover } from './Popover';
import { useStoreChanges } from './useAi';

export type ComposerRequest = { kind: 'selection' } | { kind: 'autoCheck'; tag: string; rect: Rect };

export function AskComposer({
  ai,
  store,
  request,
  onClose,
  boundsRef,
}: {
  ai: AiController;
  store: AppStore;
  request: ComposerRequest | null;
  onClose: () => void;
  boundsRef: RefObject<HTMLElement | null>;
}) {
  useStoreChanges(store, Change.viewport | Change.selection | Change.board);
  const anchor = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const [text, setText] = useState('');
  const open = request !== null;
  const rect = !request ? null : request.kind === 'autoCheck' ? request.rect : store.selectionBounds();

  // A fresh box every time; the selection disappearing (tap elsewhere, delete) closes it.
  useEffect(() => {
    if (open) setText('');
  }, [open, request]);
  useEffect(() => {
    if (request?.kind === 'selection' && !rect) onClose();
  }, [request, rect, onClose]);
  useLayoutEffect(() => {
    if (!open) return;
    const t = setTimeout(() => inputRef.current?.focus({ preventScroll: true }), 30);
    return () => clearTimeout(t);
  }, [open, request]);
  // Grow with the text (up to ~5 lines).
  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(120, el.scrollHeight)}px`;
  }, [text, open]);

  const send = (question: string) => {
    if (!request) return;
    const id = request.kind === 'autoCheck' ? ai.askFromAutoCheck(request.tag, question.trim()) : ai.askSelection(question.trim());
    if (id) store.clearSelection();
    onClose();
  };

  const strings = copy.ask.composer;
  return (
    <>
      <CanvasAnchor ref={anchor} store={store} rect={rect} corner="bottomRight" />
      <Popover
        anchor={anchor}
        open={open && rect !== null}
        onClose={onClose}
        label={strings.title}
        align="end"
        className="ask-composer"
        boundsRef={boundsRef}
        revision={revisionOf(store, rect, 'bottomRight')}
      >
        <form
          className="ask-composer__form"
          onSubmit={(e) => {
            e.preventDefault();
            send(text);
          }}
        >
          <header className="ask-composer__header">
            <SparkIcon size={16} />
            <h3>{strings.title}</h3>
            <button type="button" className="mini-button" aria-label={strings.cancel} title={strings.cancel} onClick={onClose}>
              <CloseIcon size={15} />
            </button>
          </header>
          {request?.kind === 'autoCheck' && <p className="ask-composer__hint">{strings.fromAutoCheckHint(request.tag)}</p>}
          <div className="ask-composer__chips">
            {strings.quickChips.map((chip) => (
              <button key={chip} type="button" className="chip" onClick={() => send(chip)}>
                {chip}
              </button>
            ))}
          </div>
          <div className="ask-composer__row">
            <textarea
              ref={inputRef}
              className="field field--textarea ask-composer__input"
              rows={1}
              value={text}
              placeholder={strings.placeholder}
              aria-label={strings.title}
              spellCheck={false}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !isImeKeyEvent(e.nativeEvent)) {
                  e.preventDefault();
                  send(text);
                }
              }}
            />
            <button type="submit" className="button button--primary ask-composer__send" aria-label={strings.send} title={strings.send}>
              <SendIcon size={17} />
            </button>
          </div>
        </form>
      </Popover>
    </>
  );
}
