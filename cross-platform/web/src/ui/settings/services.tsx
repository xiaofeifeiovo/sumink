/** What 功能与模型 and 服务连接 share: how a service is named, shown and asked for its models. */
import type { AiController } from '../../ai/controller';
import { isProviderConnectable, normalizeBaseUrl, type AIProvider, type ProviderStatus } from '../../ai/settings';
import { errorMessage, type ModelCatalog } from '../../ai/types';
import { copy } from '../copy';

const P = copy.settings.providers;

export function providerLabel(p: AIProvider): string {
  if (p.name.trim()) return p.name.trim();
  if (p.kind === 'acp') return [p.command, p.arguments].filter((s) => s.trim()).join(' ') || P.acpCommandPlaceholder;
  return normalizeBaseUrl(p.baseUrl) || p.baseUrl || P.namePlaceholder;
}

export const kindBadge = (p: AIProvider) => (p.kind === 'acp' ? P.kindBadgeAcp : P.kindBadgeApi);

/**
 * Reads the service's models and stores them (ACP: names, per-model thinking levels). An answer, or
 * an error, that arrives after the service was reconnected or removed (「移除全部服务连接…」 leaves an
 * empty one under the same id) is dropped, and null returned: it was about the old connection.
 */
export async function refreshCatalog(ai: AiController, provider: AIProvider): Promise<ModelCatalog | null> {
  const asked = ai.settings.connectionRevision(provider.id);
  const outdated = () => ai.settings.connectionRevision(provider.id) !== asked;
  try {
    const catalog = await ai.transcriber.fetchModels(provider);
    if (outdated()) return null;
    ai.settings.updateProvider(provider.id, {
      cachedModels: catalog.models,
      modelNames: catalog.modelNames ?? {},
      modelThoughtLevels: catalog.modelThoughtLevels ?? {},
      lastError: null,
    });
    return catalog;
  } catch (error) {
    if (!outdated()) ai.settings.updateProvider(provider.id, { lastError: errorMessage(error).split('\n')[0] });
    return null;
  }
}

/** Models are read only for services that can be reached here (never an `npx` agent implicitly). */
export function canFetch(ai: AiController, provider: AIProvider): boolean {
  if (!isProviderConnectable(provider)) return false;
  return provider.kind !== 'acp' || ai.acpAvailable;
}

export function statusText(status: ProviderStatus): string {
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

export function StatusDot({ status }: { status: ProviderStatus }) {
  const tone = status.kind === 'ready' ? 'ok' : status.kind === 'unchecked' || status.kind === 'unavailable' ? 'warn' : 'bad';
  return <span className={`status-dot status-dot--${tone}`} title={statusText(status)} aria-label={statusText(status)} />;
}
