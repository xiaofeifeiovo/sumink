import { useCallback, useRef, useState, type ReactNode } from 'react';
import type { AppStore, UiSnapshot } from '../model/store';
import type { ToolId } from '../model/tools';
import { colorToCss, isLightColor } from '../model/color';
import { copy } from './copy';
import {
  ChevronDownIcon,
  EraserIcon,
  ImageIcon,
  InsertSpaceIcon,
  LassoIcon,
  MarqueeIcon,
  PalmIcon,
  PenIcon,
  RedoIcon,
  TrashIcon,
  UndoIcon,
} from './icons';
import { Popover } from './Popover';
import { EraserOptions, LassoOptions, PenOptions, keepFocus } from './ToolPopovers';

interface ToolbarProps {
  store: AppStore;
  ui: UiSnapshot;
  onInsertImage: () => void;
}

type PopoverTool = 'pen' | 'eraser' | 'lasso';

export function Toolbar({ store, ui, onInsertImage }: ToolbarProps) {
  const [openPopover, setOpenPopover] = useState<PopoverTool | null>(null);
  const close = useCallback(() => setOpenPopover(null), []);
  const toggle = (tool: PopoverTool) => setOpenPopover((current) => (current === tool ? null : tool));
  const shortcuts = copy.tools.shortcuts;
  const prefs = ui.prefs;

  const select = (tool: ToolId) => {
    if (ui.tool === tool && tool !== 'insertSpace') {
      toggle(tool as PopoverTool);
      return;
    }
    store.setTool(tool);
    setOpenPopover(null);
  };

  return (
    <div className="toolbar glass" role="toolbar" aria-label={copy.app.name}>
      <div className="toolbar__group">
        <IconButton label={copy.actions.undo} shortcut={shortcuts.undo} disabled={!ui.canUndo} onClick={() => store.undo()}>
          <UndoIcon />
        </IconButton>
        <IconButton label={copy.actions.redo} shortcut={shortcuts.redo} disabled={!ui.canRedo} onClick={() => store.redo()}>
          <RedoIcon />
        </IconButton>
      </div>

      <span className="toolbar__divider" aria-hidden="true" />

      <div className="toolbar__group toolbar__group--tools">
        <ToolSplitButton
          label={copy.tools.pen}
          shortcut={shortcuts.pen}
          active={ui.tool === 'pen'}
          open={openPopover === 'pen'}
          onSelect={() => select('pen')}
          onToggle={() => toggle('pen')}
          onClose={close}
          indicator={
            <span
              className={`ink-indicator${isLightColor(prefs.penColor) ? ' ink-indicator--light' : ''}`}
              style={{ background: colorToCss(prefs.penColor), height: Math.max(2.5, prefs.penWidth * 0.9) }}
            />
          }
          popover={<PenOptions prefs={prefs} onChange={(patch) => store.setToolOptions('pen', patch)} />}
        >
          <PenIcon />
        </ToolSplitButton>
        <ToolSplitButton
          label={copy.tools.eraser}
          shortcut={shortcuts.eraser}
          active={ui.tool === 'eraser'}
          open={openPopover === 'eraser'}
          onSelect={() => select('eraser')}
          onToggle={() => toggle('eraser')}
          onClose={close}
          popover={<EraserOptions prefs={prefs} onChange={(patch) => store.setToolOptions('eraser', patch)} />}
        >
          <EraserIcon />
        </ToolSplitButton>
        <ToolSplitButton
          label={copy.tools.lasso}
          shortcut={shortcuts.lasso}
          active={ui.tool === 'lasso'}
          open={openPopover === 'lasso'}
          onSelect={() => select('lasso')}
          onToggle={() => toggle('lasso')}
          onClose={close}
          popover={<LassoOptions prefs={prefs} onChange={(patch) => store.setToolOptions('lasso', patch)} />}
        >
          {prefs.selectionMode === 'rectangle' ? <MarqueeIcon /> : <LassoIcon />}
        </ToolSplitButton>
        <IconButton
          label={copy.tools.insertSpace}
          shortcut={shortcuts.insertSpace}
          active={ui.tool === 'insertSpace'}
          onClick={() => select('insertSpace')}
        >
          <InsertSpaceIcon />
        </IconButton>
      </div>

      <span className="toolbar__divider" aria-hidden="true" />

      <div className="toolbar__group">
        <IconButton label={copy.actions.insertImage} shortcut={shortcuts.pasteImage} onClick={onInsertImage}>
          <ImageIcon />
        </IconButton>
        <IconButton
          label={copy.view.palmRejection}
          hint={copy.view.palmRejectionHint}
          toggle
          pressed={prefs.palmRejection}
          onClick={() => store.setPalmRejection(!prefs.palmRejection)}
        >
          <PalmIcon />
        </IconButton>
        {ui.selectionCount > 0 && (
          <IconButton label={copy.actions.deleteSelected} shortcut={shortcuts.deleteSelection} danger onClick={() => store.deleteSelection()}>
            <TrashIcon />
          </IconButton>
        )}
      </div>
    </div>
  );
}

interface IconButtonProps {
  label: string;
  shortcut?: string;
  hint?: string;
  active?: boolean;
  pressed?: boolean;
  /** Mode switch (e.g. 防误触): styled as an on/off toggle driven by `pressed`, never like a selected tool. */
  toggle?: boolean;
  disabled?: boolean;
  danger?: boolean;
  onClick: () => void;
  children: ReactNode;
}

export function IconButton({ label, shortcut, hint, active, pressed, toggle, disabled, danger, onClick, children }: IconButtonProps) {
  const title = [shortcut ? `${label} (${shortcut})` : label, hint].filter(Boolean).join('\n');
  const classes = ['tool-button'];
  if (toggle) classes.push('tool-button--toggle');
  if (toggle ? pressed : active) classes.push(toggle ? 'is-on' : 'is-active');
  if (danger) classes.push('tool-button--danger');
  return (
    <button
      type="button"
      className={classes.join(' ')}
      aria-label={label}
      aria-pressed={pressed}
      title={title}
      disabled={disabled}
      onPointerDown={keepFocus}
      onClick={onClick}
    >
      {children}
    </button>
  );
}

interface SplitProps {
  label: string;
  shortcut: string;
  active: boolean;
  open: boolean;
  onSelect: () => void;
  onToggle: () => void;
  onClose: () => void;
  indicator?: ReactNode;
  popover: ReactNode;
  children: ReactNode;
}

/** Tool split button: the body picks the tool, the chevron opens its options (macOS `ToolSplitButton`). */
function ToolSplitButton({ label, shortcut, active, open, onSelect, onToggle, onClose, indicator, popover, children }: SplitProps) {
  const anchor = useRef<HTMLDivElement>(null);
  return (
    <div ref={anchor} className={`split-button${active ? ' is-active' : ''}${open ? ' is-open' : ''}`}>
      <button
        type="button"
        className="split-button__main"
        aria-label={label}
        aria-pressed={active}
        title={`${label} (${shortcut})`}
        onPointerDown={keepFocus}
        onClick={onSelect}
      >
        <span className={`split-button__icon${indicator ? ' split-button__icon--indicator' : ''}`}>
          {children}
          {indicator}
        </span>
      </button>
      <button
        type="button"
        className="split-button__menu"
        aria-label={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        onPointerDown={keepFocus}
        onClick={onToggle}
      >
        <ChevronDownIcon />
      </button>
      <Popover anchor={anchor} open={open} onClose={onClose} label={label}>
        {popover}
      </Popover>
    </div>
  );
}
