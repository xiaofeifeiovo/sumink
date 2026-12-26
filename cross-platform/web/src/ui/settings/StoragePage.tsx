import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { AiController } from '../../ai/controller';
import { clearPdfRenderCache } from '../../ai/pdfLoader';
import { errorMessage } from '../../ai/types';
import type { AppStore } from '../../model/store';
import { IndexedDbReferenceCache } from '../../platform/referenceCache';
import {
  cleanReferenceCopies,
  countDrafts,
  formatBytes,
  readDrafts,
  requestPersistentStorage,
  storagePersisted,
  storageUsage,
  type CopyCleanupRefusal,
  type UnusedCopy,
} from '../../platform/storageUsage';
import { confirmAction } from '../confirmAction';
import { copy } from '../copy';
import { RefreshIcon, WarningIcon } from '../icons';
import { useReferences } from '../useAi';
import { SettingRow, SettingsCard } from './controls';

const T = copy.settings.storage;

const REFUSALS: Record<CopyCleanupRefusal, string> = {
  otherTab: T.copiesOtherTab,
  tabsUnknown: T.copiesTabsUnknown,
  draftUnreadable: T.copiesDraftUnreadable,
};

const totalSize = (copies: readonly UnusedCopy[]) => formatBytes(copies.reduce((sum, c) => sum + c.size, 0));

/** 存储与数据: what this device keeps for Sumink, and what can safely go. Drafts can't be deleted here. */
export function StoragePage({ ai, store, memoryOnly }: { ai: AiController; store: AppStore; memoryOnly: boolean }) {
  const info = ai.platformInfo;
  const [changes, setChanges] = useState(0);
  const [busy, setBusy] = useState<'pdf' | 'copies' | null>(null);

  const clean = async (what: 'pdf' | 'copies', work: () => Promise<void>) => {
    setBusy(what);
    try {
      await work();
    } catch (error) {
      console.warn('[sumink] storage clean-up failed', error);
      store.toast(T.cleanupFailed(errorMessage(error).split('\n')[0]), 'error', 6000);
    }
    setBusy(null);
    setChanges((n) => n + 1);
  };

  const clearPdfCache = () =>
    clean('pdf', async () => {
      const pictures = await clearPdfRenderCache();
      store.toast(T.pdfCacheCleared(pictures), pictures > 0 ? 'success' : 'info');
    });

  const cleanCopies = () =>
    clean('copies', async () => {
      const result = await cleanReferenceCopies(ai.copyCleanupContext(new IndexedDbReferenceCache(), readDrafts), (copies) =>
        confirmAction(T.confirmCleanCopies(copies.length, totalSize(copies))),
      );
      if (!result) return;
      if (result.refused) store.toast(REFUSALS[result.refused], 'error', 6000);
      else if (result.copies.length === 0) store.toast(T.copiesNone, 'info');
      else store.toast(T.copiesCleaned(result.copies.length, totalSize(result.copies)), 'success');
    });

  return (
    <>
      <Overview changes={changes} store={store} memoryOnly={memoryOnly} web={info.runtime === 'web'} />
      <SettingsCard title={T.cleanupHeading}>
        <SettingRow label={T.pdfCacheLabel} hint={T.pdfCacheHint}>
          <CleanButton label={T.clearPdfCache} busy={busy === 'pdf'} disabled={busy !== null} onClick={() => void clearPdfCache()} />
        </SettingRow>
        {/* The desktop app reads references where they are. */}
        {!info.supportsNativeFiles && !memoryOnly && (
          <SettingRow label={T.copiesLabel} hint={T.copiesHint}>
            <CleanButton label={T.cleanCopies} busy={busy === 'copies'} disabled={busy !== null} onClick={() => void cleanCopies()} />
          </SettingRow>
        )}
      </SettingsCard>
      {info.supportsNativeFiles && <AuthorizedPaths ai={ai} />}
    </>
  );
}

function CleanButton({ label, busy, disabled, onClick }: { label: string; busy: boolean; disabled: boolean; onClick: () => void }) {
  return (
    <button type="button" className="button" disabled={disabled} onClick={onClick}>
      {busy && <RefreshIcon size={14} className="spin" />}
      {label}
    </button>
  );
}

/** Measured when the page opens and after every clean-up (`changes`). */
function Overview({ changes, store, memoryOnly, web }: { changes: number; store: AppStore; memoryOnly: boolean; web: boolean }) {
  const [usage, setUsage] = useState<string>(T.measuring);
  const [drafts, setDrafts] = useState<string>(T.measuring);
  useEffect(() => {
    void storageUsage().then((space) => setUsage(space ? T.usage(formatBytes(space.used), space.quota ? formatBytes(space.quota) : null) : T.unknown));
    if (memoryOnly) return;
    readDrafts().then(
      (stored) => {
        const { total, unsaved } = countDrafts(stored);
        setDrafts(T.drafts(total, unsaved));
      },
      (error) => {
        console.warn('[sumink] reading the drafts failed', error);
        setDrafts(T.unreadable);
      },
    );
  }, [memoryOnly, changes]);
  return (
    <SettingsCard title={T.overviewHeading}>
      <dl className="fact-list">
        <Fact label={T.typeLabel}>{memoryOnly ? T.typeMemory : T.typeIndexedDb}</Fact>
        <Fact label={T.usageLabel} hint={T.usageHint}>
          {usage}
        </Fact>
        {!memoryOnly && (
          <Fact label={T.draftsLabel} hint={T.draftsHint}>
            {drafts}
          </Fact>
        )}
      </dl>
      {memoryOnly && (
        <p className="notice notice--warn" role="note">
          <WarningIcon size={15} />
          {T.memoryWarning}
        </p>
      )}
      {web && !memoryOnly && <Persistence store={store} />}
    </SettingsCard>
  );
}

function Fact({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <div className="fact-list__row">
      <dt>{label}</dt>
      <dd>
        {children}
        {hint && <small>{hint}</small>}
      </dd>
    </div>
  );
}

/** Browsers may evict a site's data when space runs out, unless they agreed to keep it. */
function Persistence({ store }: { store: AppStore }) {
  const [persisted, setPersisted] = useState<boolean | null | undefined>(undefined);
  useEffect(() => {
    void storagePersisted().then(setPersisted);
  }, []);
  const request = async () => {
    const granted = await requestPersistentStorage();
    setPersisted(granted);
    if (!granted) store.toast(T.persistDenied, 'info', 5200);
  };
  return (
    <SettingRow label={T.persistLabel} hint={T.persistHint}>
      {persisted === false ? (
        <button type="button" className="button" onClick={() => void request()}>
          {T.persistRequest}
        </button>
      ) : (
        <span className="setting-row__value">{persisted === undefined ? T.measuring : persisted ? T.persistGranted : T.persistUnsupported}</span>
      )}
    </SettingRow>
  );
}

/** Desktop: the files and folders references are read from without asking again. */
function AuthorizedPaths({ ai }: { ai: AiController }) {
  useReferences(ai); // access allowed or revoked
  const paths = ai.referenceStore.authorizedPathList();
  const list = useRef<HTMLUListElement>(null);
  const revoked = useRef<number | null>(null);
  // The button went away with its row: the keyboard goes on with the next one.
  useEffect(() => {
    if (revoked.current === null) return;
    const buttons = list.current?.querySelectorAll('button') ?? [];
    const next = buttons[Math.min(revoked.current, buttons.length - 1)] ?? document.getElementById('settings-page');
    revoked.current = null;
    next?.focus();
  });
  return (
    <SettingsCard title={T.authorizedHeading} description={T.authorizedHint}>
      {paths.length === 0 ? (
        <p className="notice notice--muted">{T.authorizedEmpty}</p>
      ) : (
        <ul ref={list} className="path-list">
          {paths.map((path, index) => (
            <li key={path}>
              <span>{path}</span>
              <button
                type="button"
                className="button button--quiet"
                aria-label={T.revokeLabel(path)}
                onClick={() => {
                  revoked.current = index;
                  ai.revokeReferencePath(path);
                }}
              >
                {T.revoke}
              </button>
            </li>
          ))}
        </ul>
      )}
    </SettingsCard>
  );
}
