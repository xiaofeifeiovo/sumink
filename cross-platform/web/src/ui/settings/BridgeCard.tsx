import { useEffect, useId, useState } from 'react';
import type { AiController } from '../../ai/controller';
import type { AISettings } from '../../ai/settings';
import { copy } from '../copy';
import { RefreshIcon, WarningIcon } from '../icons';
import { useAi } from '../useAi';
import { CopyButton, NumberField, RevealButton, SecretField, SettingsCard } from './controls';

const B = copy.settings.bridge;

/** Local Companion Bridge: the embedded server on the desktop, the connection to one elsewhere. */
export function BridgeCard({ ai, settings }: { ai: AiController; settings: AISettings }) {
  const server = ai.platformInfo.supportsBridgeServer;
  return (
    <SettingsCard className="bridge-card" title={B.sectionTitle} description={server ? B.desktopDescription : B.remoteDescription}>
      {server ? <BridgeServer ai={ai} settings={settings} /> : <BridgeRemote ai={ai} settings={settings} />}
    </SettingsCard>
  );
}

/** Desktop: the embedded bridge server. Viewing the page asks for its status, never starts it. */
function BridgeServer({ ai, settings }: { ai: AiController; settings: AISettings }) {
  const id = useId();
  const snapshot = useAi(ai);
  const status = snapshot.bridgeServer;
  const running = status?.running === true;
  const copyFailed = () => ai.store.toast(copy.toasts.copyFailed, 'error');
  const [busy, setBusy] = useState(false);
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
      <NumberField id={`${id}-port`} value={settings.bridge.port} min={1} max={65535} disabled={running} onCommit={(port) => ai.settings.updateBridge({ port })} />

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

      {running && status?.localUrl && <BridgeUrlRow label={B.localUrlLabel} url={status.localUrl} onFailed={copyFailed} />}
      {running &&
        status?.lanUrls.map((url, i) => <BridgeUrlRow key={url} label={i === 0 ? B.lanUrlLabel : ''} url={url} onFailed={copyFailed} />)}
      {running && status?.token && (
        <>
          <span className="form-grid__label">{B.tokenLabel}</span>
          <BridgeToken token={status.token} onCopied={() => ai.store.toast(copy.toasts.tokenCopied, 'success')} onFailed={copyFailed} />
        </>
      )}
    </div>
  );
}

function BridgeUrlRow({ label, url, onFailed }: { label: string; url: string; onFailed: () => void }) {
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

function BridgeToken({ token, onCopied, onFailed }: { token: string; onCopied: () => void; onFailed: () => void }) {
  const [shown, setShown] = useState(false);
  return (
    <div className="field-row">
      <code className="field field--code">{shown ? token : '•'.repeat(Math.min(token.length, 24))}</code>
      <RevealButton shown={shown} onToggle={() => setShown((v) => !v)} />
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
