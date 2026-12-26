import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { platform } from '../../platform';
import { copy } from '../copy';
import { CheckIcon, CopyIcon, EyeIcon, EyeOffIcon } from '../icons';
import { isImeKeyEvent } from '../keyboard';

/** One titled group of settings. `id` makes it the target of a deep link. */
export function SettingsCard({
  id,
  title,
  description,
  aside,
  highlighted,
  className,
  children,
}: {
  id?: string;
  title: string;
  description?: string;
  /** Shown at the end of the title row (a status dot, a button). */
  aside?: ReactNode;
  highlighted?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const heading = useId();
  return (
    <section
      id={id}
      tabIndex={id ? -1 : undefined}
      className={`card${className ? ` ${className}` : ''}${highlighted ? ' is-highlighted' : ''}`}
      aria-labelledby={heading}
    >
      <header className="card__header">
        <div>
          <h4 id={heading}>{title}</h4>
          {description && <p className="card__description">{description}</p>}
        </div>
        {aside}
      </header>
      {children}
    </section>
  );
}

/** A name (and hint) with its control: beside it, or below when the pane is narrow. */
export function SettingRow({ label, hint, labelId, children }: { label: string; hint?: ReactNode; labelId?: string; children: ReactNode }) {
  return (
    <div className="setting-row">
      <div className="setting-row__text">
        <span id={labelId}>{label}</span>
        {hint && <small>{hint}</small>}
      </div>
      <div className="setting-row__control">{children}</div>
    </div>
  );
}

/** An on / off setting: the whole row is the switch. */
export function SwitchRow({
  label,
  hint,
  checked,
  disabled,
  onChange,
}: {
  label: string;
  hint?: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (value: boolean) => void;
}) {
  const id = useId();
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-labelledby={`${id}-label`}
      aria-describedby={hint ? `${id}-hint` : undefined}
      disabled={disabled}
      className="setting-row setting-row--switch"
      onClick={() => onChange(!checked)}
    >
      <span className="setting-row__text">
        <span id={`${id}-label`}>{label}</span>
        {hint && <small id={`${id}-hint`}>{hint}</small>}
      </span>
      <span className={`switch${checked ? ' is-on' : ''}`} aria-hidden="true">
        <span className="switch__knob">{checked && <CheckIcon size={10} />}</span>
      </span>
    </button>
  );
}

/** One of a few values, as a segmented control (native radio buttons, so the arrow keys work). */
export function ChoiceRow<T extends string | number>({
  label,
  hint,
  value,
  options,
  pairs,
  disabled,
  onChange,
}: {
  label: string;
  hint?: ReactNode;
  value: T;
  options: ReadonlyArray<{ value: T; label: string }>;
  /** Four long names: on a phone two rows of two instead of three and one. */
  pairs?: boolean;
  disabled?: boolean;
  onChange: (value: T) => void;
}) {
  const id = useId();
  return (
    <SettingRow label={label} hint={hint} labelId={id}>
      <div className={`choice${pairs ? ' choice--pairs' : ''}${disabled ? ' is-disabled' : ''}`} role="radiogroup" aria-labelledby={id}>
        {options.map((option) => (
          <label key={option.value} className={`choice__item${option.value === value ? ' is-active' : ''}`}>
            <input type="radio" name={id} checked={option.value === value} disabled={disabled} onChange={() => onChange(option.value)} />
            {option.label}
          </label>
        ))}
      </div>
    </SettingRow>
  );
}

/** What a typed whole number means; null when it is empty or no number (the old value stays). */
export function parseWholeNumber(text: string, range: { min: number; max: number }): number | null {
  const value = text.trim() === '' ? NaN : Number(text);
  return Number.isFinite(value) ? Math.min(range.max, Math.max(range.min, Math.round(value))) : null;
}

/**
 * Whole number field. What was typed is saved when the field loses the focus, on Enter, and when the
 * field goes away with something still in it (a shortcut or menu command that switches the page).
 */
export function NumberField({
  id,
  value,
  min,
  max,
  step,
  disabled,
  onCommit,
}: {
  id: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  disabled?: boolean;
  onCommit: (value: number) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  /** The same text for `commit`: closing the window blurs and unmounts the field in one go. */
  const typed = useRef<string | null>(null);
  const edit = (text: string | null) => {
    typed.current = text;
    setDraft(text);
  };
  const commit = () => {
    if (typed.current === null) return;
    const next = parseWholeNumber(typed.current, { min, max });
    edit(null);
    if (next !== null && next !== value) onCommit(next);
  };
  const commitRef = useRef(commit);
  commitRef.current = commit;
  useEffect(() => () => commitRef.current(), []);
  // The value changed elsewhere (the − / + buttons beside the field): show it.
  useEffect(() => edit(null), [value]);
  return (
    <input
      id={id}
      className="field field--number"
      type="number"
      inputMode="numeric"
      min={min}
      max={max}
      step={step}
      value={draft ?? String(value)}
      disabled={disabled}
      onChange={(e) => edit(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && !isImeKeyEvent(e.nativeEvent)) commit();
      }}
    />
  );
}

/** Password-style input with the eye toggle. */
export function SecretField({
  id,
  value,
  placeholder,
  disabled,
  onChange,
}: {
  id: string;
  value: string;
  placeholder: string;
  disabled?: boolean;
  onChange: (value: string) => void;
}) {
  const [shown, setShown] = useState(false);
  return (
    <div className="field-row">
      <input
        id={id}
        className="field"
        type={shown ? 'text' : 'password'}
        value={value}
        placeholder={placeholder}
        spellCheck={false}
        autoComplete="off"
        autoCapitalize="off"
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
      />
      <RevealButton shown={shown} onToggle={() => setShown((v) => !v)} />
    </div>
  );
}

/** The eye beside a secret. */
export function RevealButton({ shown, onToggle }: { shown: boolean; onToggle: () => void }) {
  const label = shown ? copy.settings.providers.hideApiKey : copy.settings.providers.showApiKey;
  return (
    <button type="button" className="icon-button" aria-label={label} title={label} aria-pressed={shown} onClick={onToggle}>
      {shown ? <EyeOffIcon size={16} /> : <EyeIcon size={16} />}
    </button>
  );
}

/** Native clipboard on Tauri, the browser API / `execCommand('copy')` elsewhere. */
async function writeClipboard(text: string): Promise<boolean> {
  try {
    await platform().writeClipboardText(text);
    return true;
  } catch (error) {
    console.warn('[sumink] clipboard write failed', error);
    return false;
  }
}

/** Copy button that briefly shows a check mark (or reports a failed copy through `onFailed`). */
export function CopyButton({ text, label, onCopied, onFailed }: { text: string; label: string; onCopied?: () => void; onFailed?: () => void }) {
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (!done) return;
    const timer = setTimeout(() => setDone(false), 1400);
    return () => clearTimeout(timer);
  }, [done]);
  return (
    <button
      type="button"
      className="icon-button"
      aria-label={label}
      title={label}
      disabled={!text}
      onClick={() =>
        void writeClipboard(text).then((ok) => {
          if (!ok) {
            onFailed?.();
            return;
          }
          setDone(true);
          onCopied?.();
        })
      }
    >
      {done ? <CheckIcon size={16} /> : <CopyIcon size={16} />}
    </button>
  );
}
