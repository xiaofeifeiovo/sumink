import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AiController } from '../../ai/controller';
import { MemoryAuthorizationRegistry, ReferenceStore } from '../../ai/referenceStore';
import { fakeRenderer, testEngine } from '../../ai/testHarness';
import { ImageCache } from '../../canvas/imageCache';
import { defaultPreferences } from '../../model/preferences';
import { AppStore } from '../../model/store';
import type { PlatformAdapter, PlatformInfo } from '../../platform/types';
import { createWebAdapter } from '../../platform/webAdapter';
import { copy } from '../copy';
import { removeAllProviders, removeProvider, resetModulesPage } from './actions';

const DESKTOP: PlatformInfo = { runtime: 'tauri', os: 'macos', isMobile: false, supportsAcp: true, supportsKeychain: true, supportsBridgeServer: true, supportsNativeFiles: true };
const { confirmResetPage } = copy.settings.modules;
const { confirmRemoveAll, confirmRemoveProvider } = copy.settings.providers;

let asked: string[];
/** The dialogs of the Tauri app: `window.confirm` returns a promise there. */
const answer = (confirm: () => unknown) => vi.stubGlobal('window', { confirm: (message: string) => (asked.push(message), confirm()) });

beforeEach(() => {
  asked = [];
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** The desktop app with two services whose keys are in the keychain, which can be locked. */
async function desktop() {
  const secrets = new Map<string, string>();
  const state = { locked: false };
  const guard = () => {
    if (state.locked) throw new Error('errSecInteractionNotAllowed');
  };
  const adapter: PlatformAdapter = {
    ...createWebAdapter({ storage: null }),
    acpPresets: async () => [],
    acpPrune: async () => undefined,
    getSecret: async (account) => secrets.get(account) ?? null,
    setSecret: async (account, secret) => (guard(), void secrets.set(account, secret)),
    deleteSecret: async (account) => (guard(), void secrets.delete(account)),
  };
  const engine = testEngine();
  const store = new AppStore({ engine, initialPreferences: defaultPreferences(false) });
  const referenceStore = new ReferenceStore({ platform: adapter, supportsPaths: true, registry: new MemoryAuthorizationRegistry() });
  const ai = new AiController({ store, images: new ImageCache(), storage: null, renderer: fakeRenderer(), platform: adapter, platformInfo: DESKTOP, referenceStore });
  ai.settings.updateProvider('openai-default', { apiKey: 'sk-default' });
  const { id } = ai.settings.addProvider();
  ai.settings.updateProvider(id, { name: 'DeepSeek', apiKey: 'sk-ds' });
  ai.settings.updateRoute('ask', { providerId: id, model: 'ds-1', thoughtLevel: 'high' });
  ai.settings.update((s) => ({ ...s, formulaPrompt: 'mine' }));
  await ai.settings.flushSecrets();
  const service = ai.settings.settings.providers.find((p) => p.id === id)!;
  return {
    ai,
    store,
    state,
    service,
    keys: () => [...secrets.values()],
    messages: () => store.toasts.map((t) => t.message),
  };
}

describe('功能与模型 「恢复本页默认设置」', () => {
  it.each([['at once', () => false], ['later', async () => false]])('declined %s: nothing changes', async (_when, no) => {
    const t = await desktop();
    const before = t.ai.settings.settings;
    answer(no);
    await resetModulesPage(t.ai, t.store);
    expect(asked).toEqual([confirmResetPage]);
    expect(t.ai.settings.settings).toBe(before);
    expect(t.messages()).toEqual([]);
  });

  it('agreed: resets the options of the page only', async () => {
    const t = await desktop();
    answer(async () => true);
    await resetModulesPage(t.ai, t.store);
    expect(t.ai.settings.settings.formulaPrompt).toBe(t.ai.settings.promptDefaults.formulaPrompt);
    expect(t.ai.settings.settings.routes.ask).toEqual({ providerId: t.service.id, model: 'ds-1', thoughtLevel: '' });
    expect(t.keys()).toEqual(['sk-default', 'sk-ds']);
    expect(t.messages()).toEqual([copy.toasts.pageReset]);
  });
});

describe('服务连接 「删除服务」', () => {
  it('declined: the service and its key stay', async () => {
    const t = await desktop();
    answer(async () => false);
    await removeProvider(t.ai, t.service);
    await t.ai.settings.flushSecrets();
    expect(asked).toEqual([confirmRemoveProvider('DeepSeek')]);
    expect(t.ai.settings.settings.providers).toContain(t.service);
    expect(t.keys()).toEqual(['sk-default', 'sk-ds']);
  });

  it('agreed: both are gone when it is done', async () => {
    const t = await desktop();
    answer(async () => true);
    await removeProvider(t.ai, t.service);
    expect(t.ai.settings.settings.providers.some((p) => p.id === t.service.id)).toBe(false);
    expect(t.keys()).toEqual(['sk-default']);
    expect(t.messages()).toEqual([]);
  });

  it('says so when the keychain keeps the key, and deletes it before the app quits', async () => {
    const t = await desktop();
    answer(async () => true);
    t.state.locked = true;
    await removeProvider(t.ai, t.service);
    expect(t.messages()).toEqual([copy.toasts.secretDeleteFailed]);
    expect(t.keys()).toContain('sk-ds');
    t.state.locked = false;
    await t.ai.settings.flushSecrets(); // `before-quit`
    expect(t.keys()).toEqual(['sk-default']);
  });
});

describe('服务连接 「移除全部服务连接…」', () => {
  it('nothing is removed while the question is open, nor when it is declined', async () => {
    const t = await desktop();
    let decline!: (yes: boolean) => void;
    answer(() => new Promise<boolean>((resolve) => (decline = resolve)));
    const removing = removeAllProviders(t.ai);
    const twice = removeAllProviders(t.ai); // a double click asks once
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(asked).toEqual([confirmRemoveAll]);
    expect(t.ai.settings.settings.providers).toContain(t.service);
    decline(false);
    await Promise.all([removing, twice]);
    expect(t.ai.settings.settings.providers).toContain(t.service);
    expect(t.keys()).toEqual(['sk-default', 'sk-ds']);
    expect(t.messages()).toEqual([]);
  });

  it('agreed: the services and every key are gone', async () => {
    const t = await desktop();
    answer(async () => true);
    await removeAllProviders(t.ai);
    expect(t.ai.settings.settings.providers.some((p) => p.id === t.service.id || p.apiKey !== '')).toBe(false);
    expect(t.keys()).toEqual([]);
    expect(t.messages()).toEqual([copy.toasts.providersRemoved]);
  });
});
