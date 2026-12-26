/** The buttons of 设置 that ask before they act (free of React, so a declined question can be tested). */
import type { AiController } from '../../ai/controller';
import type { AIProvider } from '../../ai/settings';
import type { AppStore } from '../../model/store';
import { confirmAction } from '../confirmAction';
import { copy } from '../copy';
import { providerLabel } from './services';

const S = copy.settings;

/** 功能与模型 「恢复本页默认设置」. */
export async function resetModulesPage(ai: AiController, store: AppStore): Promise<void> {
  if (!(await confirmAction(S.modules.confirmResetPage))) return;
  ai.settings.resetModules();
  store.toast(copy.toasts.pageReset, 'success');
}

/** 服务连接 「移除全部服务连接…」. */
export async function removeAllProviders(ai: AiController): Promise<void> {
  if (await confirmAction(S.providers.confirmRemoveAll)) await ai.removeAllProviders();
}

/** 服务连接 「删除服务」. Its API key goes at once too, so a keychain that refuses is shown right away. */
export async function removeProvider(ai: AiController, provider: AIProvider): Promise<void> {
  if (!(await confirmAction(S.providers.confirmRemoveProvider(providerLabel(provider))))) return;
  if (ai.settings.removeProvider(provider.id)) await ai.settings.flushSecrets();
}
