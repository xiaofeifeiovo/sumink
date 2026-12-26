import { useEffect, useId, useState } from 'react';
import { isNpx } from '../../ai/acp';
import type { AiController } from '../../ai/controller';
import { acpPresetById, modulesUsing, normalizeBaseUrl, providerById, providerStatus, type AIProvider, type AISettings } from '../../ai/settings';
import type { PlatformInfo } from '../../platform/types';
import { copy } from '../copy';
import { MinusIcon, PlusIcon, RefreshIcon, WarningIcon } from '../icons';
import { useAi, useAiSettings } from '../useAi';
import { removeProvider } from './actions';
import { BridgeCard } from './BridgeCard';
import { SecretField } from './controls';
import { StatusDot, canFetch, kindBadge, providerLabel, refreshCatalog, statusText } from './services';

const S = copy.settings;
const P = copy.settings.providers;
const B = copy.settings.bridge;

/** 服务连接: OpenAI-compatible APIs and ACP agents (list and detail), the Companion Bridge below them. */
export function AiProvidersPage({ ai, selected, onSelect }: { ai: AiController; selected: string; onSelect: (id: string) => void }) {
  const settings = useAiSettings(ai);
  return (
    <div className="settings__connections">
      <ProvidersPane ai={ai} settings={settings} selected={selected} onSelect={onSelect} />
      <BridgeCard ai={ai} settings={settings} />
    </div>
  );
}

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
        <h4 className="providers__heading">{S.sections['ai-providers']}</h4>
        <ul role="listbox" aria-label={S.sections['ai-providers']}>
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
              if (provider) void removeProvider(ai, provider);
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
      <SecretField id={`${id}-key`} value={provider.apiKey} placeholder={P.apiKeyPlaceholder} disabled={!keyLoaded} onChange={(apiKey) => onChange({ apiKey })} />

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
