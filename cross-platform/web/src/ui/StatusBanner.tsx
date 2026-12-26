import { useState } from 'react';
import type { AiController } from '../ai/controller';
import type { AppStore, UiSnapshot } from '../model/store';
import { copy } from './copy';
import { CloseIcon, RefreshIcon, WarningIcon } from './icons';
import { keepFocus } from './ToolPopovers';
import { useAi } from './useAi';

/**
 * Floating banners under the toolbar (never blocking alerts): the running AI job with its
 * progress and a 自动检查 failure with 重试 and the way to its settings.
 */
export function StatusBanner({ ai }: { ai: AiController; store?: AppStore; ui?: UiSnapshot }) {
  const snapshot = useAi(ai);
  const [hiddenFailure, setHiddenFailure] = useState<string | null>(null);
  const failure = ai.checker.failureMessage;
  const job = snapshot.job;

  return (
    <div className="banners" aria-live="polite">
      {job && (
        <div className="banner glass banner--progress" role="status">
          <span className="spinner" aria-hidden="true" />
          <span className="banner__text">{job.message}</span>
          <button
            type="button"
            className="mini-button"
            aria-label={copy.ai.cancelJob}
            title={copy.ai.cancelJob}
            onPointerDown={keepFocus}
            onClick={() => ai.cancelJob()}
          >
            <CloseIcon size={15} />
          </button>
        </div>
      )}

      {failure && failure !== hiddenFailure && (
        <div className="banner glass banner--error" role="alert">
          <WarningIcon size={17} />
          <span className="banner__text" title={failure}>
            {copy.autoCheck.bannerErrorPrefix}
            {failure.split('\n')[0]}
          </span>
          <button type="button" className="banner__button" onPointerDown={keepFocus} onClick={() => ai.checker.retry()}>
            <RefreshIcon size={14} />
            {copy.autoCheck.retry}
          </button>
          <button type="button" className="banner__button" onPointerDown={keepFocus} onClick={() => ai.openSettings({ section: 'ai-modules', module: 'check' })}>
            {copy.actions.goToSettings}
          </button>
          <button
            type="button"
            className="mini-button"
            aria-label={copy.autoCheck.dismissBanner}
            title={copy.autoCheck.dismissBanner}
            onPointerDown={keepFocus}
            onClick={() => setHiddenFailure(failure)}
          >
            <CloseIcon size={15} />
          </button>
        </div>
      )}
    </div>
  );
}
