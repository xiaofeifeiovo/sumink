import { useCallback, useRef, useState, type ReactNode } from 'react';
import type { CheckUnit } from '../wasm/contract';
import type { AiController } from '../ai/controller';
import { sameIds, unitIds } from '../ai/sets';
import { MenuItem } from './AppMenu';
import { copy } from './copy';
import { AutoCheckIcon, ChevronDownIcon, RefreshIcon, SettingsIcon, WarningIcon } from './icons';
import { Popover } from './Popover';
import { modKey } from './shortcuts';
import { keepFocus } from './ToolPopovers';
import { useAi, useAiSettings, useReferences } from './useAi';

export type AutoCheckVisual = 'off' | 'on' | 'busy' | 'error';

/** off / on / busy (a request or the pre-check segmentation runs) / error (paused). */
export function autoCheckVisual(ai: AiController): AutoCheckVisual {
  const snapshot = ai.snapshot();
  if (snapshot.job?.enablingAutoCheck) return 'busy';
  if (!ai.checker.state.enabled) return 'off';
  const activity = ai.checker.activity;
  if (activity.kind === 'failed') return 'error';
  if (activity.kind === 'working' || ai.checker.queuedCount > 0) return 'busy';
  return 'on';
}

const TOOLTIPS: Record<AutoCheckVisual, string> = {
  off: copy.autoCheck.tooltipOff,
  on: copy.autoCheck.tooltipOn,
  busy: copy.autoCheck.tooltipBusy,
  error: copy.autoCheck.tooltipError,
};

/** 自动检查 split button: the body switches it on / off, the chevron opens the status menu. */
export function AutoCheckButton({ ai }: { ai: AiController }) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);
  useAi(ai);
  const visual = autoCheckVisual(ai);
  const onMain = () => {
    if (visual === 'error') ai.checker.retry();
    else ai.toggleAutoCheck();
  };
  return (
    <div ref={anchor} className={`split-button autocheck autocheck--${visual}${open ? ' is-open' : ''}${visual !== 'off' ? ' is-active' : ''}`}>
      <button
        type="button"
        className="split-button__main"
        aria-label={copy.autoCheck.buttonTitle}
        aria-pressed={visual !== 'off'}
        title={TOOLTIPS[visual]}
        onPointerDown={keepFocus}
        onClick={onMain}
      >
        <span className="split-button__icon">
          <AutoCheckIcon state={visual} />
        </span>
      </button>
      <button
        type="button"
        className="split-button__menu"
        aria-label={copy.autoCheck.buttonTitle}
        aria-haspopup="menu"
        aria-expanded={open}
        onPointerDown={keepFocus}
        onClick={() => setOpen((v) => !v)}
      >
        <ChevronDownIcon />
      </button>
      <Popover anchor={anchor} open={open} onClose={close} label={copy.autoCheck.buttonTitle} align="end" className="popover--menu popover--autocheck">
        <AutoCheckMenu ai={ai} onDone={close} />
      </Popover>
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="menu__section" role="group" aria-label={title}>
      <div className="menu__heading">{title}</div>
      {children}
    </div>
  );
}

function Info({ children, tone }: { children: ReactNode; tone?: 'error' }) {
  return <div className={`menu__info${tone ? ` menu__info--${tone}` : ''}`}>{children}</div>;
}

/** The 自动检查 menu (macOS `rebuildAutoCheckMenu`): always has content. */
export function AutoCheckMenu({ ai, onDone }: { ai: AiController; onDone: () => void }) {
  const snapshot = useAi(ai);
  const settings = useAiSettings(ai);
  const refs = useReferences(ai);
  const checker = ai.checker;
  // Attached material is used by every check (L0 map + the reader's page fixed per open page).
  const banner = refs.items.length > 0 ? <Info>{copy.reference.autoCheckBanner(refs.items.map((i) => i.name).join('、'))}</Info> : null;
  const act = (fn: () => void) => () => {
    fn();
    onDone();
  };
  const openSettings = (
    <MenuItem
      icon={<SettingsIcon size={18} />}
      label={copy.autoCheck.openSettings}
      onClick={act(() => ai.openSettings({ section: 'ai-modules', module: 'check' }))}
    />
  );
  const block = (unit: CheckUnit, key: string) => {
    const { title, reading } = ai.blockTitle(unit);
    return (
      <MenuItem key={key} label={title} hint={reading || undefined} onClick={act(() => ai.revealUnit(unit))} />
    );
  };

  if (snapshot.job?.enablingAutoCheck) {
    return (
      <div className="menu" role="menu">
        <Info>{copy.ai.segmentationWorking}</Info>
        <div className="menu__separator" role="separator" />
        <MenuItem label={copy.ai.cancelJob} onClick={act(() => ai.cancelJob())} />
      </div>
    );
  }
  if (!checker.state.enabled) {
    return (
      <div className="menu" role="menu">
        <Info>{copy.autoCheck.tooltipOff}</Info>
        <div className="menu__separator" role="separator" />
        <MenuItem icon={<AutoCheckIcon size={18} state="on" />} label={copy.autoCheck.turnOn} onClick={act(() => ai.toggleAutoCheck())} />
        {openSettings}
      </div>
    );
  }

  const checking = checker.checkingUnits;
  const queued = checker.queuedUnits;
  const fullCheck = checker.fullCheck;
  const failure = checker.failureMessage;
  const stage = checker.stage;
  const busy = [...checking, ...queued].map(unitIds);
  const notBusy = (u: CheckUnit) => !busy.some((ids) => sameIds(ids, unitIds(u)));
  const modified = checker.modifiedUnits.filter(notBusy);
  const unchecked = checker.uncheckedUnits.filter(notBusy);
  const writing = checker.writingUnit;
  const showWriting = !!writing && notBusy(writing) && checker.status(writing).kind !== 'checked';
  const queuedFull = fullCheck && !fullCheck.running ? fullCheck.units.length : 0;
  const fullLeft = fullCheck?.running ? fullCheck.units.filter(notBusy).length : 0;
  const nothing = !stage && queued.length === 0 && queuedFull === 0 && modified.length === 0 && unchecked.length === 0 && !failure && !showWriting;

  return (
    <div className="menu menu--autocheck" role="menu">
      {banner}
      {stage && (
        <Section title={copy.autoCheck.sectionChecking}>
          {stage.kind === 'transcribingPage' && <Info>{copy.autoCheck.fixingPageNote}</Info>}
          {stage.kind === 'laterBlocks' && <Info>{copy.autoCheck.recheckingLaterNote}</Info>}
          {stage.kind === 'recheck' && <Info>{copy.autoCheck.recheckingPageNote}</Info>}
          {stage.kind === 'starting' && checking.length === 0 && <Info>{copy.autoCheck.tooltipBusy}</Info>}
          {checking.map((u, i) => block(u, `c${i}`))}
          {fullLeft > 0 && <Info>{copy.autoCheck.fullCheckRemaining(fullLeft)}</Info>}
        </Section>
      )}

      {(queued.length > 0 || queuedFull > 0) && (
        <Section title={copy.autoCheck.sectionQueued(queued.length + queuedFull)}>
          {queued.map((u, i) => block(u, `q${i}`))}
          {queuedFull > 0 && (
            <Info>
              {copy.autoCheck.fullCheckQueued}
              <span className="menu__count">{queuedFull}</span>
            </Info>
          )}
        </Section>
      )}

      {showWriting && writing && (
        <Section title={copy.autoCheck.sectionWriting}>
          {block(writing, 'w')}
          <MenuItem icon={<AutoCheckIcon size={18} state="on" />} label={copy.autoCheck.checkLatest} shortcut={modKey('K', true)} onClick={act(() => ai.checkLatest())} />
        </Section>
      )}

      {modified.length > 0 && (
        <Section title={copy.autoCheck.sectionModified(modified.length)}>
          {modified.map((u, i) => block(u, `m${i}`))}
          <MenuItem
            icon={<RefreshIcon size={18} />}
            label={copy.autoCheck.recheckModified(modified.length)}
            onClick={act(() => checker.recheckModified())}
          />
        </Section>
      )}

      {unchecked.length > 0 && (
        <Section title={copy.autoCheck.sectionUnchecked(unchecked.length)}>
          {unchecked.map((u, i) => block(u, `u${i}`))}
          <MenuItem
            icon={<AutoCheckIcon size={18} state="on" />}
            label={copy.autoCheck.checkUnchecked(unchecked.length)}
            onClick={act(() => checker.checkUnchecked())}
          />
        </Section>
      )}

      {failure && (
        <Section title={copy.autoCheck.sectionError}>
          <Info tone="error">
            <WarningIcon size={15} /> {failure.length > 60 ? failure.slice(0, 60).replace(/\n/g, ' ') + '…' : failure.replace(/\n/g, ' ')}
          </Info>
          <MenuItem icon={<RefreshIcon size={18} />} label={copy.autoCheck.retry} onClick={act(() => checker.retry())} />
        </Section>
      )}

      {nothing && <Info>{copy.autoCheck.emptyMenuHint}</Info>}

      <div className="menu__separator" role="separator" />
      {checker.units.length > 0 && <MenuItem icon={<RefreshIcon size={18} />} label={copy.autoCheck.recheckAll} onClick={act(() => checker.recheckAll())} />}
      <MenuItem
        label={copy.autoCheck.autoRecheckToggle}
        hint={copy.autoCheck.autoRecheckHint}
        checked={settings.autoRecheck}
        onClick={() => ai.setAutoRecheck(!settings.autoRecheck)}
      />
      <MenuItem
        label={copy.autoCheck.pictureContextToggle}
        hint={copy.autoCheck.pictureContextHint}
        checked={settings.pictureContextForCheck}
        onClick={() => ai.setPictureContextForCheck(!settings.pictureContextForCheck)}
      />
      {openSettings}
      <MenuItem label={copy.autoCheck.turnOff} onClick={act(() => ai.toggleAutoCheck())} />
    </div>
  );
}
