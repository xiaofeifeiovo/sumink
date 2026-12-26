import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { App, createAppStore } from './App';
import type { AppStore } from './model/store';
import type { InkEngineApi } from './wasm/contract';
import { loadInkEngineWithInfo } from './wasm/engine';
import { platform, resolvePlatformInfo, type PlatformInfo } from './platform';
import { AppMark } from './ui/icons';
import { confirmAction } from './ui/confirmAction';
import { copy } from './ui/copy';
import './styles/app.css';

type Boot =
  | { state: 'loading' }
  | { state: 'ready'; store: AppStore; engine: InkEngineApi; platformInfo: PlatformInfo }
  | { state: 'error'; message: string };

/** One store per page load, shared across StrictMode's double effects. */
let booting: Promise<{ store: AppStore; engine: InkEngineApi; platformInfo: PlatformInfo }> | null = null;

function boot() {
  if (!booting) {
    booting = (async () => {
      const [{ engine, kind, fallbackReason }, platformInfo] = await Promise.all([loadInkEngineWithInfo(), resolvePlatformInfo()]);
      document.documentElement.dataset.runtime = platformInfo.runtime;
      document.documentElement.dataset.os = platformInfo.os;
      const store = createAppStore(engine, kind, fallbackReason);
      // Desktop: the bound file may have changed since the cached copy was written.
      await store.restoreAutosave(
        platformInfo.supportsNativeFiles
          ? {
              readDiskFile: (path) => platform().readBoardPath(path),
              confirmOverwriteDraft: (name) => confirmAction(copy.actions.confirmDiskConflict(name)),
            }
          : {},
      );
      return { store, engine, platformInfo };
    })();
  }
  return booting;
}

function Root() {
  const [status, setStatus] = useState<Boot>({ state: 'loading' });
  useEffect(() => {
    let alive = true;
    boot().then(
      ({ store, engine, platformInfo }) => alive && setStatus({ state: 'ready', store, engine, platformInfo }),
      (error: unknown) => alive && setStatus({ state: 'error', message: error instanceof Error ? error.message : String(error) }),
    );
    return () => {
      alive = false;
    };
  }, []);

  if (status.state === 'ready') return <App store={status.store} engine={status.engine} platformInfo={status.platformInfo} />;
  return (
    <div className="splash" role="status">
      <AppMark size={56} />
      <div className="splash__name">{copy.app.name}</div>
      <div className={`splash__status${status.state === 'error' ? ' splash__status--error' : ''}`}>
        {status.state === 'error' ? copy.status.engineError : copy.status.engineLoading}
      </div>
      {status.state === 'error' && <code className="splash__detail">{status.message}</code>}
    </div>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Root />
  </StrictMode>,
);

// The service worker is for the installable PWA; inside Tauri the app is already local.
if ('serviceWorker' in navigator && import.meta.env.PROD && !('__TAURI_INTERNALS__' in window)) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch((error) => console.warn('[sumink] service worker', error));
  });
}
