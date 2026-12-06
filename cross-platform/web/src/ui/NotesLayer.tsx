/**
 * Pinned notes (钉在画布上的便签) as cards on the canvas, following pan / zoom through the layer's
 * CSS variables (each card is laid out at its canvas width and scaled by `--s`, exactly like the
 * export rasterizer). Only the title bar drags the card; the right edge resizes its width; the
 * body blocks pen, palm and finger input to the canvas but keeps text selectable for copying.
 */
import { useRef, useState } from 'react';
import type { PinnedNoteRecord } from '../wasm/contract';
import type { AiController } from '../ai/controller';
import { NOTE_MAX_WIDTH, NOTE_MIN_WIDTH, Change, type AppStore } from '../model/store';
import { deriveAskGeometry, rectFromTuple } from '../model/board';
import { noteSummary } from '../canvas/noteRasterizer';
import { MarkdownMath } from './AskPopover';
import { copy } from './copy';
import { ChevronDownIcon, CopyIcon, LocateIcon, PinIcon, TrashIcon } from './icons';
import { useStoreChanges } from './useAi';
import { forwardWheel, useViewportVars } from './viewportVars';

const N = copy.ask.pinnedNote;

export function NotesLayer({ ai, store, onLocateAsk }: { ai: AiController; store: AppStore; onLocateAsk: (askId: string) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useViewportVars(store, ref);
  useStoreChanges(store, Change.notes);
  return (
    <div ref={ref} className="notes-layer">
      {store.notes.map((note) => (
        <NoteCard key={note.id} ai={ai} store={store} note={note} onLocateAsk={onLocateAsk} />
      ))}
    </div>
  );
}

type Drag = { kind: 'move' | 'resize'; pointerId: number; startX: number; startY: number; x: number; y: number; width: number };

function NoteCard({ ai, store, note, onLocateAsk }: { ai: AiController; store: AppStore; note: PinnedNoteRecord; onLocateAsk: (askId: string) => void }) {
  const drag = useRef<Drag | null>(null);
  const [live, setLiveState] = useState<{ x: number; y: number; width: number } | null>(null);
  const liveRef = useRef<{ x: number; y: number; width: number } | null>(null);
  const setLive = (next: { x: number; y: number; width: number } | null) => {
    liveRef.current = next;
    setLiveState(next);
  };
  const x = live?.x ?? note.x;
  const y = live?.y ?? note.y;
  const width = live?.width ?? note.width;
  const askExists = !!note.askId && !!store.ask(note.askId);

  const begin = (kind: Drag['kind']) => (e: React.PointerEvent<HTMLElement>) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    if ((e.target as HTMLElement).closest('button') && kind === 'move') return;
    e.preventDefault();
    e.stopPropagation();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Synthetic events can't be captured.
    }
    drag.current = { kind, pointerId: e.pointerId, startX: e.clientX, startY: e.clientY, x: note.x, y: note.y, width: note.width };
    setLive({ x: note.x, y: note.y, width: note.width });
  };
  const move = (e: React.PointerEvent<HTMLElement>) => {
    const d = drag.current;
    if (!d || d.pointerId !== e.pointerId) return;
    e.stopPropagation();
    const s = store.viewport.scale;
    const dx = (e.clientX - d.startX) / s;
    const dy = (e.clientY - d.startY) / s;
    if (d.kind === 'move') setLive({ x: Math.max(0, d.x + dx), y: Math.max(0, d.y + dy), width: d.width });
    else setLive({ x: d.x, y: d.y, width: Math.min(NOTE_MAX_WIDTH, Math.max(NOTE_MIN_WIDTH, d.width + dx)) });
  };
  const end = (e: React.PointerEvent<HTMLElement>) => {
    const d = drag.current;
    if (!d || d.pointerId !== e.pointerId) return;
    e.stopPropagation();
    drag.current = null;
    const next = liveRef.current;
    setLive(null);
    if (!next || e.type === 'pointercancel') return;
    if (d.kind === 'move' && (next.x !== note.x || next.y !== note.y)) store.moveNote(note.id, next.x, next.y);
    if (d.kind === 'resize' && next.width !== note.width) store.resizeNote(note.id, next.width);
  };
  const dragHandlers = (kind: Drag['kind']) => ({
    onPointerDown: begin(kind),
    onPointerMove: move,
    onPointerUp: end,
    onPointerCancel: end,
  });

  const locate = () => {
    const askId = note.askId;
    if (!askId) return;
    const ask = store.ask(askId);
    if (!ask) return;
    const geometry = deriveAskGeometry(store.board, ask);
    store.reveal(geometry.bounds ?? rectFromTuple(ask.lastCompleteBounds));
    onLocateAsk(askId);
  };

  const summary = note.collapsed ? noteSummary(note.markdown) : '';
  return (
    <article
      className={`note-card${note.collapsed ? ' is-collapsed' : ''}${drag.current ? ' is-dragging' : ''}`}
      style={{ ['--x' as string]: x, ['--y' as string]: y, width }}
      aria-label={note.title || N.defaultTitle}
      onPointerDown={(e) => e.stopPropagation()}
      onWheel={forwardWheel}
    >
      <header className="note-card__header" {...dragHandlers('move')}>
        <PinIcon size={14} />
        <h4 className="note-card__title" title={note.title}>
          {note.title || N.defaultTitle}
        </h4>
        <div className="note-card__actions">
          <button
            type="button"
            className="note-card__button"
            aria-label={note.collapsed ? N.expand : N.collapse}
            title={note.collapsed ? N.expand : N.collapse}
            aria-expanded={!note.collapsed}
            onClick={() => store.toggleNoteCollapsed(note.id)}
          >
            <ChevronDownIcon size={14} />
          </button>
          <button type="button" className="note-card__button" aria-label={N.copy} title={N.copy} onClick={() => void ai.copyText(note.markdown)}>
            <CopyIcon size={14} />
          </button>
          {askExists && (
            <button type="button" className="note-card__button" aria-label={N.locateAsk} title={N.locateAsk} onClick={locate}>
              <LocateIcon size={14} />
            </button>
          )}
          <button type="button" className="note-card__button note-card__button--danger" aria-label={N.remove} title={N.remove} onClick={() => ai.removeNote(note.id)}>
            <TrashIcon size={14} />
          </button>
        </div>
      </header>
      {note.collapsed ? (
        summary && <p className="note-card__summary">{summary}</p>
      ) : (
        <MarkdownMath ai={ai} text={note.markdown} className="note-card__body" />
      )}
      <div className="note-card__resize" aria-hidden="true" {...dragHandlers('resize')} />
    </article>
  );
}
