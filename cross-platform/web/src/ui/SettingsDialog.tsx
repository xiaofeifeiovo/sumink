import { useCallback, useEffect, useId, useState } from 'react';
import type { AiController } from '../ai/controller';
import { isNpx } from '../ai/acp';
import {
  MAX_IMAGE_PIXELS,
  acpPresetById,
  isProviderConnectable,
  modulesUsing,
  normalizeBaseUrl,
  providerById,
  providerStatus,
  thoughtLevelsFor,
  type AIProvider,
  type AISettings,
  type ProviderStatus,
} from '../ai/settings';
import { AI_MODULES, errorMessage, type AIModule, type ModelCatalog } from '../ai/types';
import { platform } from '../platform';
import type { PlatformInfo } from '../platform/types';
import { copy } from './copy';
import { Dialog } from './Dialog';
import {
  CheckIcon,
  ChevronDownIcon,
  CloseIcon,
  CopyIcon,
  EyeIcon,
  EyeOffIcon,
  MinusIcon,
  ModulesIcon,
  PlusIcon,
  RefreshIcon,
  ServerIcon,
  WarningIcon,
} from './icons';
import { useAi, useAiSettings } from './useAi';

type Tab = 'modules' | 'providers';
const S = copy.settings;
const P = copy.settings.providers;
const B = copy.settings.bridge;
const CUSTOM = '\u0000custom';

/**
 * 「AI 设置」: 功能与模型 (four module cards) and 服务连接 (OpenAI-compatible APIs and ACP agents,
 * master-detail, plus the Local Companion Bridge). Auto-saved.
 */
export function SettingsDialog({ ai }: { ai: AiController }) {
  const snapshot = useAi(ai);
  const settings = useAiSettings(ai);
  const [tab, setTab] = useState<Tab>('modules');
  const [selected, setSelected] = useState<string>(settings.providers[0]?.id ?? '');
  const close = useCallback(() => ai.closeSettings(), [ai]);

  useEffect(() => {
    if (!settings.providers.some((p) => p.id === selected)) setSelected(settings.providers[0]?.id ?? '');
  }, [settings.providers, selected]);

  const showProvider = (id: string) => {
    setSelected(id);
    setTab('providers');
  };

  return (
    <Dialog open={snapshot.settingsOpen} onClose={close} labelledBy="settings-title" className="sheet--settings">
      <div className="sheet__panel settings">
        <header className="sheet__header settings__header">
          <h2 id="settings-title">{S.title}</h2>
          <div className="segmented segmented--tabs" role="tablist" aria-label={S.title}>
            {(['modules', 'providers'] as const).map((t) => (
              <button
                key={t}
                type="button"
                role="tab"
                aria-selected={tab === t}
                className={`segmented__item${tab === t ? ' is-active' : ''}`}
                onClick={() => setTab(t)}
              >
                {t === 'modules' ? <ModulesIcon size={16} /> : <ServerIcon size={16} />}
                {S.tabs[t]}
              </button>
            ))}
          </div>
          <button type="button" className="mini-button" aria-label={S.close} title={S.close} onClick={close}>
            <CloseIcon size={18} />
          </button>
        </header>

        <div className="settings__content">
          {tab === 'modules' ? (
            <div className="settings__cards">
              {AI_MODULES.map((m) => (
                <ModuleCard key={m} ai={ai} module={m} settings={settings} onEditProvider={showProvider} />
              ))}
            </div>
          ) : (
            <div className="settings__connections">
              <ProvidersPane ai={ai} settings={settings} selected={selected} onSelect={setSelected} />
              <BridgeCard ai={ai} settings={settings} />
            </div>
          )}
        </div>

        <footer className="sheet__footer settings__footer">
          <span className="settings__saved">
            <span className="status__dot" aria-hidden="true" />
            {S.autoSavedHint}
          </span>
          <button
            type="button"
            className="button button--quiet"
            onClick={() => {
              if (window.confirm(S.confirmResetDefaults)) ai.settings.resetDefaults();
            }}
          >
            {S.resetDefaults}
          </button>
        </footer>
      </div>
    </Dialog>
  );
}

// MARK: - Shared helpers

function providerLabel(p: AIProvider): string {
  if (p.name.trim()) return p.name.trim();
  if (p.kind === 'acp') return [p.command, p.arguments].filter((s) => s.trim()).join(' ') || P.acpCommandPlaceholder;
  return normalizeBaseUrl(p.baseUrl) || p.baseUrl || P.namePlaceholder;
}

const kindBadge = (p: AIProvider) => (p.kind === 'acp' ? P.kindBadgeAcp : P.kindBadgeApi);

/** Reads the service's models and stores them (ACP: names, per-model thinking levels). */
async function refreshCatalog(ai: AiController, provider: AIProvider): Promise<ModelCatalog | null> {
  try {
    const catalog = await ai.transcriber.fetchModels(provider);
    ai.settings.updateProvider(provider.id, {
      cachedModels: catalog.models,
      modelNames: catalog.modelNames ?? {},
      modelThoughtLevels: catalog.modelThoughtLevels ?? {},
      lastError: null,
    });
    return catalog;
  } catch (error) {
    ai.settings.updateProvider(provider.id, { lastError: errorMessage(error).split('\n')[0] });
    return null;
  }
}

/** Models are read only for services that can be reached here (never an `npx` agent implicitly). */
function canFetch(ai: AiController, provider: AIProvider): boolean {
  if (!isProviderConnectable(provider)) return false;
  return provider.kind !== 'acp' || ai.acpAvailable;
}

function statusText(status: ProviderStatus): string {
  switch (status.kind) {
    case 'ready':
      return P.statusReady(status.count);
    case 'unchecked':
      return P.statusUnchecked;
    case 'needsUrl':
      return P.statusNeedsUrl;
    case 'needsCommand':
      return P.acpCommandPlaceholder;
    case 'unavailable':
      return P.acpUnavailableWebHint;
    case 'error':
      return P.statusError(status.message);
  }
}

function StatusDot({ status }: { status: ProviderStatus }) {
  const tone = status.kind === 'ready' ? 'ok' : status.kind === 'unchecked' || status.kind === 'unavailable' ? 'warn' : 'bad';
  return <span className={`status-dot status-dot--${tone}`} title={statusText(status)} aria-label={statusText(status)} />;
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
function CopyButton({ text, label, onCopied, onFailed }: { text: string; label: string; onCopied?: () => void; onFailed?: () => void }) {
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

/** Password-style input with the eye toggle. */
function SecretField({
  id,
  value,
  placeholder,
  showLabel,
  hideLabel,
  disabled,
  onChange,
}: {
  id: string;
  value: string;
  placeholder: string;
  showLabel: string;
  hideLabel: string;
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
      <button
        type="button"
        className="icon-button"
        aria-label={shown ? hideLabel : showLabel}
        title={shown ? hideLabel : showLabel}
        aria-pressed={shown}
        onClick={() => setShown((v) => !v)}
      >
        {shown ? <EyeOffIcon size={16} /> : <EyeIcon size={16} />}
      </button>
    </div>
  );
}

// MARK: - 功能与模型

function ModuleCard({
  ai,
  module,
  settings,
  onEditProvider,
}: {
  ai: AiController;
  module: AIModule;
  settings: AISettings;
  onEditProvider: (id: string) => void;
}) {
  const id = useId();
  const route = settings.routes[module];
  const provider = providerById(settings, route.providerId);
  const models = provider?.cachedModels ?? [];
  const [custom, setCustom] = useState(route.model !== '' && !models.includes(route.model));
  const [refreshing, setRefreshing] = useState(false);
  const strings = S.modules[module];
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
    <section className="card" aria-labelledby={`${id}-title`}>
      <header className="card__header">
        <div>
          <h3 id={`${id}-title`}>{strings.title}</h3>
          <p className="card__description">{strings.description}</p>
        </div>
        {status && <StatusDot status={status} />}
      </header>

      <div className="form-grid">
        <label htmlFor={`${id}-provider`}>{S.modules.providerLabel}</label>
        <div className="field-row">
          <select id={`${id}-provider`} className="field" value={route.providerId} onChange={(e) => pickProvider(e.target.value)}>
            {settings.providers.map((p) => (
              <option key={p.id} value={p.id}>
                {`${providerLabel(p)} · ${kindBadge(p)}`}
              </option>
            ))}
          </select>
          {provider && (
            <button type="button" className="icon-button" title={S.tabs.providers} aria-label={S.tabs.providers} onClick={() => onEditProvider(provider.id)}>
              <ServerIcon size={16} />
            </button>
          )}
        </div>

        <label htmlFor={`${id}-model`}>{S.modules.modelLabel}</label>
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
              {!models.includes(route.model) && !custom && <option value="">{S.modules.modelPlaceholder}</option>}
              {models.map((m) => (
                <option key={m} value={m}>
                  {modelLabel(m)}
                </option>
              ))}
              <option value={CUSTOM}>{S.modules.customModelOption}</option>
            </select>
          )}
          <button
            type="button"
            className="icon-button"
            title={refreshing ? S.modules.refreshingModels : S.modules.refreshModels}
            aria-label={refreshing ? S.modules.refreshingModels : S.modules.refreshModels}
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
              placeholder={S.modules.modelPlaceholder}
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

        <label htmlFor={`${id}-level`}>{S.modules.thoughtLevelLabel}</label>
        <select id={`${id}-level`} className="field" value={route.thoughtLevel} onChange={(e) => update({ thoughtLevel: e.target.value })}>
          <option value="">{S.modules.thoughtLevelDefault}</option>
          {levelOptions.map((l) => (
            <option key={l} value={l}>
              {l}
            </option>
          ))}
        </select>

        {(module === 'ask' || module === 'check') && (
          <>
            <span aria-hidden="true" />
            <label className="check-row">
              <input
                type="checkbox"
                checked={module === 'ask' ? settings.referenceToolsForAsk : settings.referenceToolsForCheck}
                onChange={(e) => ai.toggleReferenceTools(module, e.target.checked)}
              />
              <span>
                {copy.reference.popover.toolsHeading}
                <small>{copy.reference.popover.toolsHint}</small>
              </span>
            </label>
          </>
        )}
        {module === 'document' && (
          <>
            <span aria-hidden="true" />
            <p className="field-hint">{copy.reference.popover.toolsDocumentHint}</p>
          </>
        )}
        {module === 'document' && <ImagePixelsField ai={ai} settings={settings} />}
        {module === 'segmentation' && <SegmentationModeField ai={ai} settings={settings} />}
        {module === 'check' && (
          <>
            <span aria-hidden="true" />
            <label className="check-row">
              <input type="checkbox" checked={settings.autoRecheck} onChange={(e) => ai.setAutoRecheck(e.target.checked)} />
              <span>
                {copy.autoCheck.autoRecheckToggle}
                <small>{copy.autoCheck.autoRecheckHint}</small>
              </span>
            </label>
            <span aria-hidden="true" />
            <label className="check-row">
              <input type="checkbox" checked={settings.pictureContextForCheck} onChange={(e) => ai.setPictureContextForCheck(e.target.checked)} />
              <span>
                {copy.autoCheck.pictureContextToggle}
                <small>{copy.autoCheck.pictureContextHint}</small>
              </span>
            </label>
          </>
        )}
      </div>

      {(module === 'formula' || module === 'document') && <PromptSection ai={ai} module={module} settings={settings} />}
    </section>
  );
}

function ImagePixelsField({ ai, settings }: { ai: AiController; settings: AISettings }) {
  const id = useId();
  const [draft, setDraft] = useState(String(settings.maxImagePixels));
  useEffect(() => setDraft(String(settings.maxImagePixels)), [settings.maxImagePixels]);
  const set = (value: number) => ai.settings.update((s) => ({ ...s, maxImagePixels: value }));
  return (
    <>
      <label htmlFor={id}>{S.modules.maxImagePixelsLabel}</label>
      <div className="field-row">
        <div className="stepper">
          <button
            type="button"
            className="icon-button"
            aria-label={S.modules.maxImagePixelsDecrease}
            title={S.modules.maxImagePixelsDecrease}
            disabled={settings.maxImagePixels <= MAX_IMAGE_PIXELS.min}
            onClick={() => set(settings.maxImagePixels - MAX_IMAGE_PIXELS.step)}
          >
            <MinusIcon size={15} />
          </button>
          <input
            id={id}
            className="field field--number"
            type="number"
            inputMode="numeric"
            min={MAX_IMAGE_PIXELS.min}
            max={MAX_IMAGE_PIXELS.max}
            step={MAX_IMAGE_PIXELS.step}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={() => set(Number(draft))}
            onKeyDown={(e) => {
              if (e.key === 'Enter') set(Number(draft));
            }}
          />
          <button
            type="button"
            className="icon-button"
            aria-label={S.modules.maxImagePixelsIncrease}
            title={S.modules.maxImagePixelsIncrease}
            disabled={settings.maxImagePixels >= MAX_IMAGE_PIXELS.max}
            onClick={() => set(settings.maxImagePixels + MAX_IMAGE_PIXELS.step)}
          >
            <PlusIcon size={15} />
          </button>
        </div>
      </div>
      <span aria-hidden="true" />
      <p className="field-hint">{S.modules.maxImagePixelsHint}</p>
    </>
  );
}

function SegmentationModeField({ ai, settings }: { ai: AiController; settings: AISettings }) {
  const name = useId();
  const modes = S.modules.segmentationModes;
  return (
    <>
      <span className="form-grid__label">{S.modules.segmentationModeLabel}</span>
      <div className="radio-list" role="radiogroup" aria-label={S.modules.segmentationModeLabel}>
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
        {S.modules.customPromptToggle}
        <span className={`badge${custom ? ' badge--accent' : ''}`}>{custom ? S.modules.promptCustomBadge : S.modules.promptDefaultBadge}</span>
      </button>
      {open && (
        <div id={id} className="prompt-section__body">
          <textarea
            className="field field--textarea"
            rows={module === 'formula' ? 4 : 7}
            value={value}
            spellCheck={false}
            onChange={(e) => ai.settings.update((s) => ({ ...s, [key]: e.target.value }))}
          />
          {custom && (
            <button type="button" className="button button--quiet" onClick={() => ai.settings.update((s) => ({ ...s, [key]: fallback }))}>
              {S.modules.resetPrompt}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

// MARK: - 服务连接

function ProvidersPane({
  ai,
  settings,
  selected,
  onSelect,
}: {
  ai: AiController;
  settings: AISettings;
  selected: string;
  onSelect: (id: string) => void;
}) {
  const provider = providerById(settings, selected) ?? settings.providers[0];
  const canRemove = settings.providers.length > 1;
  const acpAvailable = ai.acpAvailable;
  return (
    <div className="providers">
      <aside className="providers__list">
        <h3 className="providers__heading">{S.tabs.providers}</h3>
        <ul role="listbox" aria-label={S.tabs.providers}>
          {settings.providers.map((p) => {
            const status = providerStatus(p, acpAvailable);
            return (
              <li key={p.id}>
                <button
                  type="button"
                  role="option"
                  aria-selected={p.id === provider?.id}
                  className={`provider-row${p.id === provider?.id ? ' is-selected' : ''}`}
                  onClick={() => onSelect(p.id)}
                >
                  <StatusDot status={status} />
                  <span className="provider-row__text">
                    <span className="provider-row__name">{providerLabel(p)}</span>
                    <span className="provider-row__status">{statusText(status)}</span>
                  </span>
                  <span className={`badge badge--kind${p.kind === 'acp' ? ' badge--acp' : ''}`}>{kindBadge(p)}</span>
                </button>
              </li>
            );
          })}
        </ul>
        <div className="providers__actions">
          <button type="button" className="button button--small" onClick={() => onSelect(ai.settings.addProvider('openAI').id)}>
            <PlusIcon size={14} />
            {P.addOpenAiProvider}
          </button>
          <button type="button" className="button button--small" onClick={() => onSelect(ai.settings.addProvider('acp').id)}>
            <PlusIcon size={14} />
            {P.addAcpProvider}
          </button>
          <button
            type="button"
            className="icon-button providers__remove"
            aria-label={P.removeProvider}
            title={canRemove ? P.removeProvider : P.cannotRemoveLast}
            disabled={!canRemove || !provider}
            onClick={() => {
              if (provider && window.confirm(P.confirmRemoveProvider(providerLabel(provider)))) ai.settings.removeProvider(provider.id);
            }}
          >
            <MinusIcon size={16} />
          </button>
        </div>
      </aside>
      {provider && <ProviderDetail key={provider.id} ai={ai} settings={settings} provider={provider} />}
    </div>
  );
}

function ProviderDetail({ ai, settings, provider }: { ai: AiController; settings: AISettings; provider: AIProvider }) {
  const id = useId();
  const [testing, setTesting] = useState(false);
  const acpAvailable = ai.acpAvailable;
  const status = providerStatus(provider, acpAvailable);
  const usedBy = modulesUsing(settings, provider.id);
  const update = (patch: Partial<AIProvider>) => ai.settings.updateProvider(provider.id, patch);
  const connectionChanged = (patch: Partial<AIProvider>) => update({ ...patch, cachedModels: [], modelNames: {}, modelThoughtLevels: {}, lastError: null });

  const test = async () => {
    setTesting(true);
    await refreshCatalog(ai, provider);
    setTesting(false);
  };

  return (
    <section className="providers__detail" aria-label={providerLabel(provider)}>
      <div className="used-by">
        <span className={`badge badge--kind${provider.kind === 'acp' ? ' badge--acp' : ''}`}>{kindBadge(provider)}</span>
        <span className="used-by__label">{P.usedByHeading}</span>
        {usedBy.length === 0 ? (
          <span className="used-by__none">{P.notUsed}</span>
        ) : (
          usedBy.map((m) => (
            <span key={m} className="badge badge--accent">
              {S.modules[m].title}
            </span>
          ))
        )}
      </div>

      <div className="form-grid">
        <label htmlFor={`${id}-name`}>{P.nameLabel}</label>
        <input id={`${id}-name`} className="field" value={provider.name} placeholder={P.namePlaceholder} onChange={(e) => update({ name: e.target.value })} />
        {provider.kind === 'acp' ? (
          <AcpFields id={id} provider={provider} onChange={connectionChanged} />
        ) : (
          <OpenAiFields id={id} ai={ai} provider={provider} onChange={connectionChanged} />
        )}
      </div>

      <div className="connection-test">
        <button type="button" className="button button--primary" disabled={testing || !canFetch(ai, provider)} onClick={() => void test()}>
          <RefreshIcon size={15} className={testing ? 'spin' : undefined} />
          {testing ? S.modules.refreshingModels : provider.kind === 'acp' ? S.modules.refreshModels : P.testAndFetchModels}
        </button>
        <span className={`connection-test__status connection-test__status--${status.kind}`}>
          <StatusDot status={status} />
          {statusText(status)}
        </span>
      </div>

      {provider.kind === 'acp' ? <AcpNotices ai={ai} provider={provider} /> : <OpenAiNotices info={ai.platformInfo} />}
    </section>
  );
}

function OpenAiFields({ id, ai, provider, onChange }: { id: string; ai: AiController; provider: AIProvider; onChange: (patch: Partial<AIProvider>) => void }) {
  // Desktop: the key is read from the keychain only now that the service is being viewed.
  const [keyLoaded, setKeyLoaded] = useState(() => ai.settings.isApiKeyLoaded(provider.id));
  useEffect(() => {
    if (keyLoaded) return;
    let alive = true;
    void ai.settings.apiKey(provider.id).then(() => alive && setKeyLoaded(true));
    return () => {
      alive = false;
    };
  }, [ai, provider.id, keyLoaded]);
  const bypassesCors = ai.transcriber.openAiBypassesCors;
  const viaBridge = bypassesCors && ai.platformInfo.runtime !== 'tauri';

  return (
    <>
      <label htmlFor={`${id}-url`}>{P.baseUrlLabel}</label>
      <input
        id={`${id}-url`}
        className={`field${provider.baseUrl && !normalizeBaseUrl(provider.baseUrl) ? ' field--invalid' : ''}`}
        value={provider.baseUrl}
        placeholder={P.baseUrlPlaceholder}
        spellCheck={false}
        autoComplete="off"
        autoCapitalize="off"
        inputMode="url"
        onChange={(e) => onChange({ baseUrl: e.target.value })}
      />

      <label htmlFor={`${id}-key`}>{P.apiKeyLabel}</label>
      <SecretField
        id={`${id}-key`}
        value={provider.apiKey}
        placeholder={P.apiKeyPlaceholder}
        showLabel={P.showApiKey}
        hideLabel={P.hideApiKey}
        disabled={!keyLoaded}
        onChange={(apiKey) => onChange({ apiKey })}
      />

      {/* A CORS proxy only matters for a browser's direct requests. */}
      {!bypassesCors && (
        <>
          <label htmlFor={`${id}-proxy`}>{P.corsProxyLabel}</label>
          <input
            id={`${id}-proxy`}
            className="field"
            value={provider.corsProxy}
            placeholder={P.corsProxyPlaceholder}
            spellCheck={false}
            autoComplete="off"
            autoCapitalize="off"
            onChange={(e) => onChange({ corsProxy: e.target.value })}
          />
          <span aria-hidden="true" />
          <p className="field-hint">{P.corsProxyHint}</p>
        </>
      )}
      {viaBridge && (
        <>
          <span aria-hidden="true" />
          <p className="field-hint">{B.routeOpenAiViaBridge}</p>
        </>
      )}
    </>
  );
}

function OpenAiNotices({ info }: { info: PlatformInfo }) {
  return (
    <>
      <p className="notice">{info.supportsKeychain ? P.desktopKeychainNote : P.privacyNote}</p>
      {!info.supportsAcp && <p className="notice notice--muted">{P.acpDesktopOnlyNote}</p>}
    </>
  );
}

function AcpFields({ id, provider, onChange }: { id: string; provider: AIProvider; onChange: (patch: Partial<AIProvider>) => void }) {
  return (
    <>
      <label htmlFor={`${id}-command`}>{P.acpCommandLabel}</label>
      <input
        id={`${id}-command`}
        className={`field${provider.command.trim() ? '' : ' field--invalid'}`}
        value={provider.command}
        placeholder={P.acpCommandPlaceholder}
        spellCheck={false}
        autoComplete="off"
        autoCapitalize="off"
        onChange={(e) => onChange({ command: e.target.value })}
      />
      <label htmlFor={`${id}-args`}>{P.acpArgumentsLabel}</label>
      <input
        id={`${id}-args`}
        className="field"
        value={provider.arguments}
        placeholder={P.acpArgumentsPlaceholder}
        spellCheck={false}
        autoComplete="off"
        autoCapitalize="off"
        onChange={(e) => onChange({ arguments: e.target.value })}
      />
    </>
  );
}

function AcpNotices({ ai, provider }: { ai: AiController; provider: AIProvider }) {
  const preset = acpPresetById(provider.id);
  const route = ai.transcriber.acpRoute();
  const bridgeConnected = useAi(ai).bridgeConnection?.state === 'connected';
  return (
    <>
      {route === null && (
        <p className="notice notice--warn">
          <WarningIcon size={15} />
          {P.acpUnavailableWebHint}
        </p>
      )}
      {route === 'bridge' && bridgeConnected && <p className="notice">{P.acpBridgeConnectedHint}</p>}
      {preset && <p className="notice notice--muted">{P.acpPresetHints[preset.hint]}</p>}
      {isNpx(provider.command) && <p className="notice notice--muted">{P.acpNpxHint}</p>}
    </>
  );
}

// MARK: - Local Companion Bridge

function BridgeCard({ ai, settings }: { ai: AiController; settings: AISettings }) {
  return (
    <section className="card bridge-card" aria-labelledby="bridge-title">
      <header className="card__header">
        <div>
          <h3 id="bridge-title">{B.sectionTitle}</h3>
          <p className="card__description">{ai.platformInfo.supportsBridgeServer ? B.desktopDescription : B.remoteDescription}</p>
        </div>
      </header>
      {ai.platformInfo.supportsBridgeServer ? <BridgeServer ai={ai} settings={settings} /> : <BridgeRemote ai={ai} settings={settings} />}
    </section>
  );
}

/** Desktop: the embedded bridge server. */
function BridgeServer({ ai, settings }: { ai: AiController; settings: AISettings }) {
  const id = useId();
  const snapshot = useAi(ai);
  const status = snapshot.bridgeServer;
  const running = status?.running === true;
  const copyFailed = () => ai.store.toast(copy.toasts.copyFailed, 'error');
  const [busy, setBusy] = useState(false);
  const [portDraft, setPortDraft] = useState(String(settings.bridge.port));
  useEffect(() => setPortDraft(String(settings.bridge.port)), [settings.bridge.port]);
  useEffect(() => {
    void ai.refreshBridgeServer();
  }, [ai]);

  const toggle = async () => {
    setBusy(true);
    if (running) await ai.stopBridgeServer();
    else await ai.startBridgeServer();
    setBusy(false);
  };

  return (
    <div className="form-grid">
      <span aria-hidden="true" />
      <div className="field-row bridge-status">
        <span className={`pill${running ? ' pill--ok' : ''}`}>
          <span className={`status-dot status-dot--${running ? 'ok' : 'warn'}`} aria-hidden="true" />
          {running ? B.statusRunning : B.statusStopped}
        </span>
        <button type="button" className={`button${running ? '' : ' button--primary'}`} disabled={busy} onClick={() => void toggle()}>
          {busy && <RefreshIcon size={14} className="spin" />}
          {running ? B.stopServer : B.startServer}
        </button>
      </div>

      <label htmlFor={`${id}-port`}>{B.portLabel}</label>
      <input
        id={`${id}-port`}
        className="field field--number"
        type="number"
        inputMode="numeric"
        min={1}
        max={65535}
        value={portDraft}
        disabled={running}
        onChange={(e) => setPortDraft(e.target.value)}
        onBlur={() => ai.settings.updateBridge({ port: Number(portDraft) })}
        onKeyDown={(e) => {
          if (e.key === 'Enter') ai.settings.updateBridge({ port: Number(portDraft) });
        }}
      />

      <span aria-hidden="true" />
      <label className="check-row">
        <input type="checkbox" checked={settings.bridge.lan} disabled={running} onChange={(e) => ai.settings.updateBridge({ lan: e.target.checked })} />
        <span>
          {B.lanToggleLabel}
          <small>{B.lanToggleHint}</small>
        </span>
      </label>
      {(settings.bridge.lan || status?.lanEnabled) && (
        <>
          <span aria-hidden="true" />
          <p className="notice notice--warn" role="note">
            <WarningIcon size={15} />
            {B.lanSecurityWarning}
          </p>
          <span aria-hidden="true" />
          <label className="check-row">
            <input
              type="checkbox"
              checked={settings.bridge.allowPrivateOpenai}
              onChange={(e) => ai.settings.updateBridge({ allowPrivateOpenai: e.target.checked })}
            />
            <span>
              {B.allowPrivateOpenaiLabel}
              <small>{B.allowPrivateOpenaiHint}</small>
            </span>
          </label>
        </>
      )}

      {running && status?.localUrl && (
        <>
          <span className="form-grid__label">{B.localUrlLabel}</span>
          <div className="field-row">
            <code className="field field--code">{status.localUrl}</code>
            <CopyButton text={status.localUrl} label={B.copyUrl} onFailed={copyFailed} />
          </div>
        </>
      )}
      {running &&
        status?.lanUrls.map((url, i) => (
          <BridgeUrlRow key={url} label={i === 0 ? B.lanUrlLabel : ''} url={url} onFailed={copyFailed} />
        ))}
      {running && status?.token && (
        <>
          <span className="form-grid__label">{B.tokenLabel}</span>
          <BridgeToken token={status.token} onCopied={() => ai.store.toast(copy.toasts.tokenCopied, 'success')} onFailed={copyFailed} />
        </>
      )}
    </div>
  );
}

function BridgeUrlRow({ label, url, onFailed }: { label: string; url: string; onFailed?: () => void }) {
  return (
    <>
      <span className="form-grid__label">{label}</span>
      <div className="field-row">
        <code className="field field--code">{url}</code>
        <CopyButton text={url} label={B.copyUrl} onFailed={onFailed} />
      </div>
    </>
  );
}

function BridgeToken({ token, onCopied, onFailed }: { token: string; onCopied: () => void; onFailed?: () => void }) {
  const [shown, setShown] = useState(false);
  return (
    <div className="field-row">
      <code className="field field--code">{shown ? token : '•'.repeat(Math.min(token.length, 24))}</code>
      <button
        type="button"
        className="icon-button"
        aria-label={shown ? P.hideApiKey : P.showApiKey}
        title={shown ? P.hideApiKey : P.showApiKey}
        aria-pressed={shown}
        onClick={() => setShown((v) => !v)}
      >
        {shown ? <EyeOffIcon size={16} /> : <EyeIcon size={16} />}
      </button>
      <CopyButton text={token} label={B.copyToken} onCopied={onCopied} onFailed={onFailed} />
    </div>
  );
}

/** Web / iPadOS / Android: connect to a desktop's bridge. */
function BridgeRemote({ ai, settings }: { ai: AiController; settings: AISettings }) {
  const id = useId();
  const snapshot = useAi(ai);
  const bridge = settings.bridge;
  const connection = snapshot.bridgeConnection;
  const testing = connection?.state === 'testing';
  const connected = connection?.state === 'connected';

  return (
    <div className="form-grid">
      <span aria-hidden="true" />
      <label className="check-row">
        <input type="checkbox" checked={bridge.enabled} onChange={(e) => ai.settings.updateBridge({ enabled: e.target.checked })} />
        <span>{B.remoteEnabledLabel}</span>
      </label>

      <label htmlFor={`${id}-url`}>{B.remoteUrlLabel}</label>
      <input
        id={`${id}-url`}
        className="field"
        value={bridge.url}
        placeholder={B.remoteUrlPlaceholder}
        spellCheck={false}
        autoComplete="off"
        autoCapitalize="off"
        inputMode="url"
        disabled={!bridge.enabled}
        onChange={(e) => ai.settings.updateBridge({ url: e.target.value })}
      />

      <label htmlFor={`${id}-token`}>{B.remoteTokenLabel}</label>
      <SecretField
        id={`${id}-token`}
        value={bridge.token}
        placeholder={B.remoteTokenPlaceholder}
        showLabel={P.showApiKey}
        hideLabel={P.hideApiKey}
        disabled={!bridge.enabled}
        onChange={(token) => ai.settings.updateBridge({ token })}
      />

      <span aria-hidden="true" />
      <label className="check-row">
        <input
          type="checkbox"
          checked={bridge.routeOpenAi}
          disabled={!bridge.enabled}
          onChange={(e) => ai.settings.updateBridge({ routeOpenAi: e.target.checked })}
        />
        <span>
          {B.routeOpenAiViaBridge}
          <small>{B.routeOpenAiViaBridgeHint}</small>
        </span>
      </label>

      <span aria-hidden="true" />
      <div className="connection-test">
        <button type="button" className="button button--primary" disabled={!bridge.enabled || testing} onClick={() => void ai.testBridgeConnection()}>
          <RefreshIcon size={15} className={testing ? 'spin' : undefined} />
          {testing ? B.testingConnection : B.testConnection}
        </button>
        {bridge.enabled && (
          <span className={`pill${connected ? ' pill--ok' : ''}`}>
            <span className={`status-dot status-dot--${connected ? 'ok' : connection?.state === 'failed' ? 'bad' : 'warn'}`} aria-hidden="true" />
            {connected ? B.connectedBadge : B.disconnectedBadge}
          </span>
        )}
      </div>
      {connection?.state === 'failed' && (
        <>
          <span aria-hidden="true" />
          <p className="field-hint field-hint--warn">{B.connectionFailed(connection.message)}</p>
        </>
      )}
    </div>
  );
}
