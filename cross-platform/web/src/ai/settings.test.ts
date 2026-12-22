import { describe, expect, it } from 'vitest';
import {
  AISettingsStore,
  CATALOGS_KEY,
  CONFIG_KEY,
  DEFAULT_BASE_URL,
  DEFAULT_PROVIDER_ID,
  activeAcpTargets,
  checkSignature,
  clampMaxImagePixels,
  defaultBridgeConfig,
  defaultSettings,
  isRouteConfigured,
  loadSettings,
  mergeAcpPresets,
  modulesUsing,
  pageOptions,
  providerStatus,
  thoughtLevelsFor,
} from './settings';
import type { AcpPresetDto } from '../platform/types';

const prompts = { formulaPrompt: 'F', documentPrompt: 'D' };

class MemoryStorage {
  private map = new Map<string, string>();
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
}

describe('AI settings', () => {
  it('defaults: one OpenAI-compatible service, every module routed to it, Swift defaults', () => {
    const s = defaultSettings(prompts);
    expect(s.providers).toHaveLength(1);
    expect(s.providers[0]).toMatchObject({ id: DEFAULT_PROVIDER_ID, name: 'OpenAI 兼容 API', baseUrl: DEFAULT_BASE_URL, apiKey: '' });
    expect(Object.values(s.routes).every((r) => r.providerId === DEFAULT_PROVIDER_ID && r.model === '' && r.thoughtLevel === '')).toBe(true);
    expect(s).toMatchObject({ formulaPrompt: 'F', documentPrompt: 'D', maxImagePixels: 2000, segmentationMode: 'geometric', autoRecheck: false });
    expect(pageOptions(s)).toEqual({ maxSide: 2000 });
    expect(isRouteConfigured(s, 'formula')).toBe(false);
  });

  it('persists config and model catalogs under separate keys and loads them back', () => {
    const storage = new MemoryStorage();
    const store = new AISettingsStore(storage, prompts);
    const added = store.addProvider();
    store.updateProvider(added.id, { name: 'DeepSeek', baseUrl: 'https://api.deepseek.test/v1', apiKey: 'sk-x', cachedModels: ['ds-1'] });
    store.updateRoute('check', { providerId: added.id, model: 'ds-1', thoughtLevel: 'medium' });
    store.update((s) => ({ ...s, maxImagePixels: 3150, segmentationMode: 'aiAssisted', autoRecheck: true, formulaPrompt: 'custom' }));

    const config = JSON.parse(storage.getItem(CONFIG_KEY)!);
    expect(config.version).toBe(2);
    expect(config.providers[1]).not.toHaveProperty('cachedModels');
    expect(JSON.parse(storage.getItem(CATALOGS_KEY)!)[added.id].models).toEqual(['ds-1']);

    const loaded = loadSettings(storage, prompts);
    expect(loaded.providers[1]).toMatchObject({ name: 'DeepSeek', apiKey: 'sk-x', cachedModels: ['ds-1'], lastError: null });
    expect(loaded.routes.check).toEqual({ providerId: added.id, model: 'ds-1', thoughtLevel: 'medium' });
    expect(loaded).toMatchObject({ maxImagePixels: 3150, segmentationMode: 'aiAssisted', autoRecheck: true, formulaPrompt: 'custom', documentPrompt: 'D' });
    expect(isRouteConfigured(loaded, 'check')).toBe(true);
    expect(modulesUsing(loaded, added.id)).toEqual(['check']);
  });

  it('repairs routes of a removed service and keeps at least one service', () => {
    const store = new AISettingsStore(new MemoryStorage(), prompts);
    const added = store.addProvider();
    store.updateRoute('document', { providerId: added.id });
    expect(store.removeProvider(added.id)).toBe(true);
    expect(store.settings.routes.document.providerId).toBe(DEFAULT_PROVIDER_ID);
    expect(store.removeProvider(DEFAULT_PROVIDER_ID)).toBe(false);
    expect(store.settings.providers).toHaveLength(1);
  });

  it('clamps the page image limit to 800…4000 and survives corrupt storage', () => {
    expect(clampMaxImagePixels(100)).toBe(800);
    expect(clampMaxImagePixels(9999)).toBe(4000);
    expect(clampMaxImagePixels(Number.NaN)).toBe(2000);
    const storage = new MemoryStorage();
    storage.setItem(CONFIG_KEY, '{not json');
    expect(loadSettings(storage, prompts)).toEqual(defaultSettings(prompts));
    storage.setItem(CONFIG_KEY, JSON.stringify({ providers: [], maxImagePixels: 12, routes: { formula: { providerId: 'gone', model: 'm' } } }));
    const loaded = loadSettings(storage, prompts);
    expect(loaded.providers).toHaveLength(1);
    expect(loaded.maxImagePixels).toBe(800);
    expect(loaded.routes.formula).toEqual({ providerId: DEFAULT_PROVIDER_ID, model: 'm', thoughtLevel: '' });
  });

  it('notifies subscribers and resets to defaults', () => {
    const store = new AISettingsStore(new MemoryStorage(), prompts);
    let calls = 0;
    const off = store.subscribe(() => calls++);
    store.updateRoute('formula', { model: 'gpt-x' });
    store.resetDefaults();
    off();
    store.updateRoute('formula', { model: 'ignored' });
    expect(calls).toBe(2);
  });

  it('check signature changes only with the 自动检查 route', () => {
    const s = defaultSettings(prompts);
    const base = checkSignature(s);
    expect(checkSignature({ ...s, routes: { ...s.routes, formula: { ...s.routes.formula, model: 'x' } } })).toBe(base);
    expect(checkSignature({ ...s, routes: { ...s.routes, check: { ...s.routes.check, model: 'x' } } })).not.toBe(base);
    expect(checkSignature({ ...s, routes: { ...s.routes, check: { ...s.routes.check, thoughtLevel: 'high' } } })).not.toBe(base);
    const moved = { ...s, providers: [{ ...s.providers[0], baseUrl: 'https://other.test/v1' }] };
    expect(checkSignature(moved)).not.toBe(base);
    const slash = { ...s, providers: [{ ...s.providers[0], baseUrl: DEFAULT_BASE_URL + '/' }] };
    expect(checkSignature(slash)).toBe(base);
  });

  it('reports service status for the connection list', () => {
    const p = defaultSettings(prompts).providers[0];
    expect(providerStatus(p)).toEqual({ kind: 'unchecked' });
    expect(providerStatus({ ...p, baseUrl: 'x' })).toEqual({ kind: 'needsUrl' });
    expect(providerStatus({ ...p, cachedModels: ['a', 'b'] })).toEqual({ kind: 'ready', count: 2 });
    expect(providerStatus({ ...p, lastError: 'boom' })).toEqual({ kind: 'error', message: 'boom' });
  });
});

describe('AI settings: Stage 3 (ACP services, Bridge, migration)', () => {
  it('migrates a Stage 2 config (no kind, no bridge) to OpenAI-compatible services', () => {
    const storage = new MemoryStorage();
    storage.setItem(
      CONFIG_KEY,
      JSON.stringify({
        version: 2,
        providers: [{ id: 'openai-default', name: 'OpenAI', baseUrl: 'https://api.test/v1', apiKey: 'sk-1', corsProxy: 'https://proxy.test/' }],
        routes: { formula: { providerId: 'openai-default', model: 'gpt-x', thoughtLevel: 'low' } },
        formulaPrompt: 'mine',
      }),
    );
    storage.setItem(CATALOGS_KEY, JSON.stringify({ 'openai-default': { models: ['gpt-x'] } }));
    const loaded = loadSettings(storage, prompts);
    expect(loaded.providers).toEqual([
      {
        id: 'openai-default',
        kind: 'openAI',
        name: 'OpenAI',
        baseUrl: 'https://api.test/v1',
        apiKey: 'sk-1',
        corsProxy: 'https://proxy.test/',
        command: '',
        arguments: '',
        cachedModels: ['gpt-x'],
        modelNames: {},
        modelThoughtLevels: {},
        lastError: null,
      },
    ]);
    expect(loaded.bridge).toEqual(defaultBridgeConfig());
    expect(loaded.dismissedPresets).toEqual([]);
    expect(loaded.routes.formula).toEqual({ providerId: 'openai-default', model: 'gpt-x', thoughtLevel: 'low' });
    // The desktop adds the built-in ACP presets to a migrated config.
    expect(loadSettings(storage, prompts, { acpPresets: true }).providers.map((p) => p.id)).toEqual([
      'openai-default',
      'acp.antigravity',
      'acp.claude-code',
      'acp.codex',
    ]);
  });

  it('web defaults keep only the OpenAI-compatible service; desktop defaults list the ACP presets after it', () => {
    expect(defaultSettings(prompts).providers.map((p) => p.kind)).toEqual(['openAI']);
    const desktop = defaultSettings(prompts, { acpPresets: true });
    expect(desktop.providers.map((p) => `${p.id}:${p.command} ${p.arguments}`)).toEqual([
      'openai-default: ',
      'acp.antigravity:agy acp',
      'acp.claude-code:npx -y @agentclientprotocol/claude-agent-acp',
      'acp.codex:npx -y @agentclientprotocol/codex-acp',
    ]);
    expect(Object.values(desktop.routes).every((r) => r.providerId === DEFAULT_PROVIDER_ID)).toBe(true);
  });

  it('persists ACP services, their catalogs and the Bridge config', () => {
    const storage = new MemoryStorage();
    const store = new AISettingsStore(storage, prompts);
    const agent = store.addProvider('acp');
    store.updateProvider(agent.id, {
      name: 'My agent',
      command: 'claude-agent-acp',
      arguments: '',
      cachedModels: ['sonnet', 'opus'],
      modelNames: { sonnet: 'Sonnet' },
      modelThoughtLevels: { sonnet: ['low', 'high'] },
    });
    store.updateRoute('check', { providerId: agent.id, model: 'sonnet', thoughtLevel: 'high' });
    store.updateBridge({ enabled: true, url: 'http://192.168.1.10:18420', token: 'tok', routeOpenAi: true, port: 99999, lan: true });

    const loaded = loadSettings(storage, prompts);
    const restored = loaded.providers.find((p) => p.id === agent.id)!;
    expect(restored).toMatchObject({ kind: 'acp', command: 'claude-agent-acp', cachedModels: ['sonnet', 'opus'], modelNames: { sonnet: 'Sonnet' } });
    expect(thoughtLevelsFor(restored, 'sonnet')).toEqual(['low', 'high']);
    expect(thoughtLevelsFor(restored, 'opus')).toEqual([]);
    expect(thoughtLevelsFor(loaded.providers[0], 'x')).toEqual(['low', 'medium', 'high', 'xhigh']);
    expect(loaded.bridge).toEqual({ enabled: true, url: 'http://192.168.1.10:18420', token: 'tok', routeOpenAi: true, port: 65535, lan: true });
    expect(isRouteConfigured(loaded, 'check')).toBe(true);
    expect(activeAcpTargets(loaded)).toEqual([{ command: 'claude-agent-acp', arguments: '' }]);
  });

  it('merges host presets: adopts a resolved command over the npx default, keeps user edits and dismissals', () => {
    const host: AcpPresetDto[] = [
      { id: 'acp.claude-code', name: 'Claude Code (ACP)', command: 'claude-agent-acp', arguments: '', available: true, resolvedPath: '/opt/homebrew/bin/claude-agent-acp', isNpx: false },
      { id: 'acp.antigravity', name: 'Antigravity (ACP)', command: 'agy', arguments: 'acp', available: true, isNpx: false },
    ];
    const base = defaultSettings(prompts, { acpPresets: true });
    const custom = { ...base, providers: base.providers.map((p) => (p.id === 'acp.codex' ? { ...p, command: '/my/codex-acp', arguments: '' } : p)) };
    const merged = mergeAcpPresets(custom, [...host, { ...host[0], id: 'acp.codex', command: 'codex-acp' }]);
    expect(merged.providers.find((p) => p.id === 'acp.claude-code')).toMatchObject({ command: 'claude-agent-acp', arguments: '' });
    expect(merged.providers.find((p) => p.id === 'acp.codex')).toMatchObject({ command: '/my/codex-acp' });
    expect(mergeAcpPresets(merged, host)).toBe(merged); // nothing left to change

    const store = new AISettingsStore(new MemoryStorage(), prompts, { acpPresets: true });
    store.removeProvider('acp.codex');
    store.mergePresets(host);
    expect(store.settings.providers.some((p) => p.id === 'acp.codex')).toBe(false);
    expect(store.settings.dismissedPresets).toEqual(['acp.codex']);
  });

  it('ACP status, route readiness and the check signature follow the agent command', () => {
    const s = defaultSettings(prompts, { acpPresets: true });
    const agy = s.providers.find((p) => p.id === 'acp.antigravity')!;
    expect(providerStatus(agy)).toEqual({ kind: 'unchecked' });
    expect(providerStatus(agy, false)).toEqual({ kind: 'unavailable' });
    expect(providerStatus({ ...agy, command: ' ' })).toEqual({ kind: 'needsCommand' });
    expect(providerStatus({ ...agy, cachedModels: ['m'] })).toEqual({ kind: 'ready', count: 1 });

    const routed = { ...s, routes: { ...s.routes, check: { providerId: agy.id, model: 'gemini', thoughtLevel: '' } } };
    expect(isRouteConfigured(routed, 'check')).toBe(true);
    const base = checkSignature(routed);
    const moved = { ...routed, providers: routed.providers.map((p) => (p.id === agy.id ? { ...p, arguments: 'acp --beta' } : p)) };
    expect(checkSignature(moved)).not.toBe(base);
  });
});

describe('AI settings: 局部提问 route and L2 reference tools', () => {
  it('defaults: an ask route like the others, tools on for 局部提问 and off for 自动检查', () => {
    const s = defaultSettings(prompts);
    expect(s.routes.ask).toEqual({ providerId: DEFAULT_PROVIDER_ID, model: '', thoughtLevel: '' });
    expect(s.referenceToolsForAsk).toBe(true);
    expect(s.referenceToolsForCheck).toBe(false);
    expect(s.pictureContextForCheck).toBe(true);
    expect(modulesUsing(s, DEFAULT_PROVIDER_ID)).toContain('ask');
  });

  it('an older config without an ask route inherits the 自动检查 route; missing switches get their defaults', () => {
    const storage = new MemoryStorage();
    storage.setItem(
      CONFIG_KEY,
      JSON.stringify({
        version: 2,
        providers: [
          { id: 'openai-default', name: 'OpenAI', baseUrl: 'https://api.test/v1', corsProxy: '' },
          { id: 'acp.antigravity', kind: 'acp', name: 'Agy', baseUrl: '', corsProxy: '', command: 'agy', arguments: 'acp' },
        ],
        routes: {
          formula: { providerId: 'openai-default', model: 'gpt-x', thoughtLevel: '' },
          check: { providerId: 'acp.antigravity', model: 'gemini', thoughtLevel: 'high' },
        },
      }),
    );
    const loaded = loadSettings(storage, prompts);
    expect(loaded.routes.ask).toEqual({ providerId: 'acp.antigravity', model: 'gemini', thoughtLevel: 'high' });
    expect(loaded.referenceToolsForAsk).toBe(true);
    expect(loaded.referenceToolsForCheck).toBe(false);
    expect(loaded.pictureContextForCheck).toBe(true);
  });

  it('a stored ask route and the switches persist', () => {
    const storage = new MemoryStorage();
    const store = new AISettingsStore(storage, prompts);
    store.updateRoute('ask', { model: 'ask-model', thoughtLevel: 'low' });
    store.updateRoute('check', { model: 'check-model' });
    store.update((s) => ({ ...s, referenceToolsForAsk: false, referenceToolsForCheck: true, pictureContextForCheck: false }));
    const saved = JSON.parse(storage.getItem(CONFIG_KEY)!);
    expect(saved.referenceToolsForAsk).toBe(false);
    expect(saved.referenceToolsForCheck).toBe(true);
    expect(saved.pictureContextForCheck).toBe(false);
    const reloaded = loadSettings(storage, prompts);
    expect(reloaded.routes.ask).toEqual({ providerId: DEFAULT_PROVIDER_ID, model: 'ask-model', thoughtLevel: 'low' });
    expect(reloaded.routes.check.model).toBe('check-model');
    expect(reloaded.referenceToolsForAsk).toBe(false);
    expect(reloaded.referenceToolsForCheck).toBe(true);
    expect(reloaded.pictureContextForCheck).toBe(false);
    expect(isRouteConfigured(reloaded, 'ask')).toBe(true);
  });

  it('the ask route of a removed service is repaired like the others', () => {
    const storage = new MemoryStorage();
    storage.setItem(CONFIG_KEY, JSON.stringify({ providers: [{ id: 'x', name: 'X', baseUrl: 'https://x.test/v1', corsProxy: '' }], routes: { ask: { providerId: 'gone', model: 'm' } } }));
    expect(loadSettings(storage, prompts).routes.ask.providerId).toBe('x');
  });
});
