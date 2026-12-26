import { useEffect, useId, useState } from 'react';
import { isNpx } from '../../ai/acp';
import type { AiController } from '../../ai/controller';
import { MAX_IMAGE_PIXELS, providerById, providerStatus, thoughtLevelsFor, type AIProvider, type AISettings } from '../../ai/settings';
import { AI_MODULES, type AIModule } from '../../ai/types';
import { copy } from '../copy';
import { ChevronDownIcon, MinusIcon, PlusIcon, RefreshIcon, ServerIcon } from '../icons';
import { useAiSettings } from '../useAi';
import { NumberField, SettingsCard } from './controls';
import { StatusDot, canFetch, kindBadge, providerLabel, refreshCatalog } from './services';

const S = copy.settings;
const M = copy.settings.modules;
const P = copy.settings.providers;
const CUSTOM = '\u0000custom';
/** How long a card reached through a link stays marked. */
const HIGHLIGHT_MS = 1800;

const cardId = (module: AIModule) => `settings-module-${module}`;

/** 功能与模型: one card per AI module. A deep link scrolls to its card and marks it for a moment. */
export function AiModulesPage({
  ai,
  module,
  request,
  onShowProvider,
}: {
  ai: AiController;
  /** The card a deep link asked for; `request` changes when it is asked for again. */
  module: AIModule | undefined;
  request: number;
  onShowProvider: (id: string) => void;
}) {
  const settings = useAiSettings(ai);
  const [highlighted, setHighlighted] = useState<AIModule | null>(null);

  useEffect(() => {
    if (!module) return;
    const card = document.getElementById(cardId(module));
    const pane = card?.closest<HTMLElement>('.settings__content');
    if (!card || !pane) return;
    pane.scrollTop += card.getBoundingClientRect().top - pane.getBoundingClientRect().top - 16;
    card.focus({ preventScroll: true });
    setHighlighted(module);
    const timer = setTimeout(() => setHighlighted(null), HIGHLIGHT_MS);
    return () => clearTimeout(timer);
  }, [module, request]);

  return (
    <div className="settings__cards">
      {AI_MODULES.map((m) => (
        <ModuleCard key={m} ai={ai} module={m} settings={settings} highlighted={highlighted === m} onShowProvider={onShowProvider} />
      ))}
    </div>
  );
}

function ModuleCard({
  ai,
  module,
  settings,
  highlighted,
  onShowProvider,
}: {
  ai: AiController;
  module: AIModule;
  settings: AISettings;
  highlighted: boolean;
  onShowProvider: (id: string) => void;
}) {
  const id = useId();
  const route = settings.routes[module];
  const provider = providerById(settings, route.providerId);
  const models = provider?.cachedModels ?? [];
  const [custom, setCustom] = useState(route.model !== '' && !models.includes(route.model));
  const [refreshing, setRefreshing] = useState(false);
  const strings = M[module];
  const update = (patch: Partial<AISettings['routes'][AIModule]>) => ai.settings.updateRoute(module, patch);
  const acpAvailable = ai.acpAvailable;
  const status = provider ? providerStatus(provider, acpAvailable) : null;
  const npx = provider?.kind === 'acp' && isNpx(provider.command);

  const refresh = async (target: AIProvider | null = provider) => {
    if (!target) return;
    setRefreshing(true);
    const catalog = await refreshCatalog(ai, target);
    setRefreshing(false);
    // An ACP agent reports its current model: use it when none is chosen yet.
    const current = ai.settings.settings.routes[module];
    if (catalog?.defaultModel && current.providerId === target.id && !current.model.trim()) {
      update({ model: catalog.defaultModel });
      setCustom(false);
    }
  };

  const pickProvider = (providerId: string) => {
    const next = providerById(settings, providerId);
    update({ providerId });
    // Read the models of a service picked for the first time — never auto-start an `npx` agent.
    if (next && next.cachedModels.length === 0 && canFetch(ai, next) && !(next.kind === 'acp' && isNpx(next.command))) void refresh(next);
  };

  const levels = thoughtLevelsFor(provider, route.model);
  const levelOptions = [...levels, ...(route.thoughtLevel && !levels.includes(route.thoughtLevel) ? [route.thoughtLevel] : [])];
  const modelLabel = (m: string) => provider?.modelNames[m] ?? m;
  const showInput = custom || models.length === 0;
  return (
    <SettingsCard
      id={cardId(module)}
      title={strings.title}
      description={strings.description}
      aside={status && <StatusDot status={status} />}
      highlighted={highlighted}
    >
      <div className="form-grid">
        <label htmlFor={`${id}-provider`}>{M.providerLabel}</label>
        <div className="field-row">
          <select id={`${id}-provider`} className="field" value={route.providerId} onChange={(e) => pickProvider(e.target.value)}>
            {settings.providers.map((p) => (
              <option key={p.id} value={p.id}>
                {`${providerLabel(p)} · ${kindBadge(p)}`}
              </option>
            ))}
          </select>
          {provider && (
            <button
              type="button"
              className="icon-button"
              title={S.sections['ai-providers']}
              aria-label={S.sections['ai-providers']}
              onClick={() => onShowProvider(provider.id)}
            >
              <ServerIcon size={16} />
            </button>
          )}
        </div>

        <label htmlFor={`${id}-model`}>{M.modelLabel}</label>
        <div className="field-row">
          {models.length > 0 && (
            <select
              id={showInput ? undefined : `${id}-model`}
              className="field"
              value={custom ? CUSTOM : models.includes(route.model) ? route.model : ''}
              onChange={(e) => {
                if (e.target.value === CUSTOM) {
                  setCustom(true);
                } else {
                  setCustom(false);
                  update({ model: e.target.value });
                }
              }}
            >
              {!models.includes(route.model) && !custom && <option value="">{M.modelPlaceholder}</option>}
              {models.map((m) => (
                <option key={m} value={m}>
                  {modelLabel(m)}
                </option>
              ))}
              <option value={CUSTOM}>{M.customModelOption}</option>
            </select>
          )}
          <button
            type="button"
            className="icon-button"
            title={refreshing ? M.refreshingModels : M.refreshModels}
            aria-label={refreshing ? M.refreshingModels : M.refreshModels}
            disabled={refreshing || !provider || !canFetch(ai, provider)}
            onClick={() => void refresh()}
          >
            <RefreshIcon size={16} className={refreshing ? 'spin' : undefined} />
          </button>
        </div>
        {showInput && (
          <>
            <span aria-hidden="true" />
            <input
              id={`${id}-model`}
              className="field"
              value={route.model}
              placeholder={M.modelPlaceholder}
              spellCheck={false}
              autoComplete="off"
              autoCapitalize="off"
              onChange={(e) => update({ model: e.target.value })}
            />
          </>
        )}
        {provider?.kind === 'acp' && !acpAvailable && (
          <>
            <span aria-hidden="true" />
            <p className="field-hint field-hint--warn">{P.acpUnavailableWebHint}</p>
          </>
        )}
        {npx && models.length === 0 && acpAvailable && (
          <>
            <span aria-hidden="true" />
            <p className="field-hint">{P.acpNpxHint}</p>
          </>
        )}

        <label htmlFor={`${id}-level`}>{M.thoughtLevelLabel}</label>
        <select id={`${id}-level`} className="field" value={route.thoughtLevel} onChange={(e) => update({ thoughtLevel: e.target.value })}>
          <option value="">{M.thoughtLevelDefault}</option>
          {levelOptions.map((l) => (
            <option key={l} value={l}>
              {l}
            </option>
          ))}
        </select>

        {(module === 'ask' || module === 'check') && (
          <CheckRow
            label={copy.reference.popover.toolsHeading}
            hint={copy.reference.popover.toolsHint}
            checked={module === 'ask' ? settings.referenceToolsForAsk : settings.referenceToolsForCheck}
            onChange={(on) => ai.toggleReferenceTools(module, on)}
          />
        )}
        {module === 'document' && (
          <>
            <span aria-hidden="true" />
            <p className="field-hint">{copy.reference.popover.toolsDocumentHint}</p>
            <ImagePixelsField ai={ai} settings={settings} />
          </>
        )}
        {module === 'segmentation' && <SegmentationModeField ai={ai} settings={settings} />}
        {module === 'check' && (
          <>
            <CheckRow
              label={copy.autoCheck.autoRecheckToggle}
              hint={copy.autoCheck.autoRecheckHint}
              checked={settings.autoRecheck}
              onChange={(on) => ai.setAutoRecheck(on)}
            />
            <CheckRow
              label={copy.autoCheck.pictureContextToggle}
              hint={copy.autoCheck.pictureContextHint}
              checked={settings.pictureContextForCheck}
              onChange={(on) => ai.setPictureContextForCheck(on)}
            />
          </>
        )}
      </div>

      {(module === 'formula' || module === 'document') && <PromptSection ai={ai} module={module} settings={settings} />}
    </SettingsCard>
  );
}

/** A switch of the module, in the value column of the form. */
function CheckRow({ label, hint, checked, onChange }: { label: string; hint: string; checked: boolean; onChange: (on: boolean) => void }) {
  return (
    <>
      <span aria-hidden="true" />
      <label className="check-row">
        <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
        <span>
          {label}
          <small>{hint}</small>
        </span>
      </label>
    </>
  );
}

function ImagePixelsField({ ai, settings }: { ai: AiController; settings: AISettings }) {
  const id = useId();
  const pixels = settings.maxImagePixels;
  const set = (value: number) => ai.settings.update((s) => ({ ...s, maxImagePixels: value }));
  return (
    <>
      <label htmlFor={id}>{M.maxImagePixelsLabel}</label>
      <div className="field-row">
        <div className="stepper">
          <button
            type="button"
            className="icon-button"
            aria-label={M.maxImagePixelsDecrease}
            title={M.maxImagePixelsDecrease}
            disabled={pixels <= MAX_IMAGE_PIXELS.min}
            onClick={() => set(pixels - MAX_IMAGE_PIXELS.step)}
          >
            <MinusIcon size={15} />
          </button>
          <NumberField id={id} value={pixels} min={MAX_IMAGE_PIXELS.min} max={MAX_IMAGE_PIXELS.max} step={MAX_IMAGE_PIXELS.step} onCommit={set} />
          <button
            type="button"
            className="icon-button"
            aria-label={M.maxImagePixelsIncrease}
            title={M.maxImagePixelsIncrease}
            disabled={pixels >= MAX_IMAGE_PIXELS.max}
            onClick={() => set(pixels + MAX_IMAGE_PIXELS.step)}
          >
            <PlusIcon size={15} />
          </button>
        </div>
      </div>
      <span aria-hidden="true" />
      <p className="field-hint">{M.maxImagePixelsHint}</p>
    </>
  );
}

function SegmentationModeField({ ai, settings }: { ai: AiController; settings: AISettings }) {
  const name = useId();
  const modes = M.segmentationModes;
  return (
    <>
      <span className="form-grid__label">{M.segmentationModeLabel}</span>
      <div className="radio-list" role="radiogroup" aria-label={M.segmentationModeLabel}>
        {(['geometric', 'aiAssisted'] as const).map((mode) => (
          <label key={mode} className="radio">
            <input
              type="radio"
              name={name}
              checked={settings.segmentationMode === mode}
              onChange={() => ai.settings.update((s) => ({ ...s, segmentationMode: mode }))}
            />
            {modes[mode]}
          </label>
        ))}
        <label className="radio is-disabled">
          <input type="radio" name={name} disabled />
          {modes.modelDisabled}
        </label>
      </div>
    </>
  );
}

function PromptSection({ ai, module, settings }: { ai: AiController; module: 'formula' | 'document'; settings: AISettings }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const key = module === 'formula' ? 'formulaPrompt' : 'documentPrompt';
  const value = settings[key];
  const fallback = ai.settings.promptDefaults[key];
  const custom = value !== fallback;
  return (
    <div className={`prompt-section${open ? ' is-open' : ''}`}>
      <button type="button" className="disclosure" aria-expanded={open} aria-controls={id} onClick={() => setOpen((v) => !v)}>
        <ChevronDownIcon size={14} />
        {M.customPromptToggle}
        <span className={`badge${custom ? ' badge--accent' : ''}`}>{custom ? M.promptCustomBadge : M.promptDefaultBadge}</span>
      </button>
      {open && (
        <div id={id} className="prompt-section__body">
          <textarea
            className="field field--textarea"
            aria-label={M.customPromptToggle}
            rows={module === 'formula' ? 4 : 7}
            value={value}
            spellCheck={false}
            onChange={(e) => ai.settings.update((s) => ({ ...s, [key]: e.target.value }))}
          />
          {custom && (
            <button type="button" className="button button--quiet" onClick={() => ai.settings.update((s) => ({ ...s, [key]: fallback }))}>
              {M.resetPrompt}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
