import { useEffect } from 'react';
import type { AiController } from '../../ai/controller';
import { collectDiagnostics, diagnosticsRows, diagnosticsText, privateValues } from '../../model/diagnostics';
import type { AppStore } from '../../model/store';
import { copy } from '../copy';
import { CopyIcon, WarningIcon } from '../icons';
import { useAi } from '../useAi';
import { SettingsCard } from './controls';

const A = copy.settings.about;

/** 关于与诊断: which engine runs (and why not the WASM core), and what this device supports. */
export function AboutPage({ ai, store }: { ai: AiController; store: AppStore }) {
  useAi(ai); // the Bridge status arrives later
  useEffect(() => {
    if (ai.platformInfo.supportsBridgeServer) void ai.refreshBridgeServer();
  }, [ai]);
  const diagnostics = collectDiagnostics(ai, store);
  const fallback = diagnostics.engine === 'fallback';
  return (
    <>
      <SettingsCard title={A.engineHeading}>
        <p className={`engine-state engine-state--${diagnostics.engine}`}>
          {fallback ? <WarningIcon size={16} /> : <span className="status-dot status-dot--ok" aria-hidden="true" />}
          {fallback ? A.engineFallback : A.engineReady}
        </p>
        {fallback && (
          <>
            <p className="notice notice--warn">{A.engineFallbackDescription}</p>
            {diagnostics.fallbackReason && (
              <div className="engine-reason">
                <span>{A.fallbackReasonLabel}</span>
                <code>{diagnostics.fallbackReason}</code>
              </div>
            )}
          </>
        )}
      </SettingsCard>
      <SettingsCard title={A.environmentHeading}>
        <dl className="fact-list">
          {diagnosticsRows(diagnostics)
            .filter((row) => row.id !== 'engine')
            .map((row) => (
              <div key={row.id} className="fact-list__row">
                <dt>{row.label}</dt>
                <dd>{row.value}</dd>
              </div>
            ))}
        </dl>
        <div className="card__actions">
          <small>{A.copyHint}</small>
          <button
            type="button"
            className="button"
            onClick={() => void ai.copyText(diagnosticsText(collectDiagnostics(ai, store), privateValues(ai, store)), copy.toasts.diagnosticsCopied)}
          >
            <CopyIcon size={15} />
            {A.copyDiagnostics}
          </button>
        </div>
      </SettingsCard>
    </>
  );
}
