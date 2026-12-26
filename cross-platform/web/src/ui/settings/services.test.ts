import { describe, expect, it } from 'vitest';
import { AiController } from '../../ai/controller';
import { MemoryAuthorizationRegistry, ReferenceStore } from '../../ai/referenceStore';
import { DEFAULT_PROVIDER_ID, providerById, type AIProvider } from '../../ai/settings';
import { fakeRenderer, testEngine } from '../../ai/testHarness';
import { ImageCache } from '../../canvas/imageCache';
import { defaultPreferences } from '../../model/preferences';
import { AppStore } from '../../model/store';
import { WEB_PLATFORM_INFO } from '../../platform';
import type { PlatformAdapter, PlatformInfo } from '../../platform/types';
import { createWebAdapter } from '../../platform/webAdapter';
import { refreshCatalog } from './services';

const DESKTOP: PlatformInfo = { runtime: 'tauri', os: 'macos', isMobile: false, supportsAcp: true, supportsKeychain: true, supportsBridgeServer: true, supportsNativeFiles: true };
const MODELS = JSON.stringify({ data: [{ id: 'gpt-a' }, { id: 'gpt-b' }] });

/** An app whose requests are answered when the test says so (the desktop sends them natively). */
function setup(info: PlatformInfo = WEB_PLATFORM_INFO, keychain: Record<string, string> = {}) {
  const requests: Array<{ key: string; reply: (status: number, body: string) => void }> = [];
  const send = (key: string) => new Promise<{ status: number; body: string }>((resolve) => requests.push({ key, reply: (status, body) => resolve({ status, body }) }));
  const adapter: PlatformAdapter = {
    ...createWebAdapter({ storage: null }),
    openAiRequest: (request) => send(request.apiKey ?? ''),
    acpPresets: async () => [],
    acpPrune: async () => undefined,
    getSecret: async (account) => keychain[account] ?? null,
    setSecret: async () => undefined,
    deleteSecret: async () => undefined,
  };
  const ai = new AiController({
    store: new AppStore({ engine: testEngine(), initialPreferences: defaultPreferences(false) }),
    images: new ImageCache(),
    storage: null,
    renderer: fakeRenderer(),
    fetchFn: async (_url, init) => {
      const { status, body } = await send((new Headers(init?.headers).get('Authorization') ?? '').replace('Bearer ', ''));
      return new Response(body, { status });
    },
    platform: adapter,
    platformInfo: info,
    referenceStore: new ReferenceStore({ platform: adapter, supportsPaths: false, registry: new MemoryAuthorizationRegistry() }),
  });
  const service = (id = DEFAULT_PROVIDER_ID): AIProvider | null => providerById(ai.settings.settings, id);
  /** Asks for the models; resolves once the request is on its way. */
  const ask = async (id = DEFAULT_PROVIDER_ID) => {
    const sent = requests.length;
    const result = refreshCatalog(ai, service(id)!);
    await expect.poll(() => requests.length, { interval: 1 }).toBe(sent + 1);
    return { result, reply: requests[sent].reply };
  };
  return { ai, requests, service, ask };
}

describe('refreshCatalog', () => {
  it('stores the models, or why they could not be read', async () => {
    const t = setup();
    const first = await t.ask();
    first.reply(200, MODELS);
    expect((await first.result)?.models).toEqual(['gpt-a', 'gpt-b']);
    expect(t.service()).toMatchObject({ cachedModels: ['gpt-a', 'gpt-b'], lastError: null });
    const second = await t.ask();
    second.reply(401, '{"error":{"message":"bad key"}}');
    expect(await second.result).toBeNull();
    expect(t.service()).toMatchObject({ cachedModels: ['gpt-a', 'gpt-b'], lastError: expect.stringContaining('401') });
  });

  it.each([
    ['the models', 200, MODELS],
    ['the error', 401, '{}'],
  ])('drops %s of the service that 「移除全部服务连接…」 emptied meanwhile', async (_what, status, body) => {
    const t = setup();
    t.ai.settings.updateProvider(DEFAULT_PROVIDER_ID, { apiKey: 'sk-old' });
    const { result, reply } = await t.ask();
    await t.ai.removeAllProviders();
    const emptied = t.service();
    expect(emptied).toMatchObject({ id: DEFAULT_PROVIDER_ID, apiKey: '' });
    reply(status, body);
    expect(await result).toBeNull();
    expect(t.service()).toBe(emptied);
  });

  it('also when the removed service had no key and the default address, so it looks the same', async () => {
    const t = setup();
    const { result, reply } = await t.ask();
    await t.ai.removeAllProviders();
    reply(200, MODELS);
    expect(await result).toBeNull();
    expect(t.service()?.cachedModels).toEqual([]);
  });

  it('drops an answer to the old address, key or proxy, not one after an unrelated change', async () => {
    const changes: Array<[Partial<AIProvider>, boolean]> = [
      [{ baseUrl: 'https://other.test/v1' }, false],
      [{ apiKey: 'sk-new' }, false],
      [{ corsProxy: 'https://proxy.test/' }, false],
      [{ name: '改名' }, true],
      [{ baseUrl: 'https://api.openai.com/v1/' }, true], // the same address, typed differently
    ];
    for (const [patch, kept] of changes) {
      const t = setup();
      const { result, reply } = await t.ask();
      t.ai.settings.updateProvider(DEFAULT_PROVIDER_ID, patch);
      reply(200, MODELS);
      expect((await result) !== null, JSON.stringify(patch)).toBe(kept);
      expect(t.service()?.cachedModels.length, JSON.stringify(patch)).toBe(kept ? 2 : 0);
    }
  });

  it('a service removed meanwhile stays removed', async () => {
    const t = setup();
    const { id } = t.ai.settings.addProvider();
    const { result, reply } = await t.ask(id);
    t.ai.settings.removeProvider(id);
    const after = t.ai.settings.settings;
    reply(200, MODELS);
    expect(await result).toBeNull();
    expect(t.ai.settings.settings).toBe(after);
  });

  it('desktop: reading the key from the keychain on the way is no change of the connection', async () => {
    const t = setup(DESKTOP, { [`provider:${DEFAULT_PROVIDER_ID}`]: 'sk-kept' });
    expect(t.service()?.apiKey).toBe('');
    const { result, reply } = await t.ask();
    expect(t.requests[0].key).toBe('sk-kept');
    expect(t.service()?.apiKey).toBe('sk-kept');
    reply(200, MODELS);
    expect((await result)?.models).toHaveLength(2);
    expect(t.service()?.cachedModels).toHaveLength(2);
  });
});
