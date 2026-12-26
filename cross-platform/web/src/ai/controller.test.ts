import { describe, expect, it, vi } from 'vitest';
import { AppStore } from '../model/store';
import { defaultPreferences } from '../model/preferences';
import { ImageCache } from '../canvas/imageCache';
import { AiController } from './controller';
import { CONFIG_KEY } from './settings';
import { fakeRenderer, testEngine } from './testHarness';
import type { FetchFn } from './openai';
import { MemoryReferenceCache } from '../platform/referenceCache';
import { createWebAdapter } from '../platform/webAdapter';
import type { AcpPresetDto, BridgeStartRequest, BridgeStatusDto, PlatformAdapter, PlatformInfo, ReferenceFileDto, ReferenceScanResult, SaveSiblingMarkdownOptions } from '../platform/types';
import type { BoardContextRecord } from '../wasm/contract';
import { MemoryAuthorizationRegistry, ReferenceStore, type ReferencePlatform } from './referenceStore';
import { copy } from '../ui/copy';
import { createSettingsNavigator } from '../model/settingsNavigator';

class MemoryKV {
  map = new Map<string, string>();
  getItem(key: string) {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    this.map.set(key, value);
  }
}

const reply = (content: string) => new Response(JSON.stringify({ choices: [{ message: { content } }] }));

function setup(fetchFn: FetchFn, platform?: { adapter: PlatformAdapter; info: PlatformInfo }) {
  const engine = testEngine();
  const store = new AppStore({ engine, initialPreferences: defaultPreferences(false) });
  const storage = new MemoryKV();
  const clipboard: string[] = [];
  const ai = new AiController({
    store,
    images: new ImageCache(),
    storage,
    renderer: fakeRenderer(),
    fetchFn,
    writeClipboard: async (text) => {
      clipboard.push(text);
    },
    platform: platform?.adapter,
    platformInfo: platform?.info,
  });
  ai.settings.updateProvider('openai-default', { baseUrl: 'https://api.test/v1' });
  for (const m of ['formula', 'document', 'segmentation', 'check'] as const) ai.settings.updateRoute(m, { model: 'm' });
  const point = (x: number, y: number) => [
    { x, y, pressure: 0.6 },
    { x: x + 40, y: y + 20, pressure: 0.6 },
  ];
  return { engine, store, storage, ai, clipboard, point };
}

describe('AiController', () => {
  it('feeds new strokes to 自动检查 and stores results out of the undo stack', async () => {
    const t = setup(async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      const texts = (body.messages.at(-1).content as Array<{ type: string; text?: string }>).filter((c) => c.type === 'text').map((c) => c.text!);
      const tag = /新写完的块 (B\d+)/.exec(texts.at(-1) ?? '')?.[1] ?? 'B1';
      return reply(JSON.stringify({ blocks: [{ id: tag, reading: 'x', issues: [{ severity: 'error', summary: 's', detail: '', related: [] }] }] }));
    });
    t.ai.toggleAutoCheck();
    await t.ai.checker.waitUntilIdle();
    expect(t.store.autoCheck?.enabled).toBe(true);

    t.store.addStroke(t.point(0, 0), 2.6, { red: 0, green: 0, blue: 0, alpha: 255 });
    t.store.addStroke(t.point(0, 200), 2.6, { red: 0, green: 0, blue: 0, alpha: 255 });
    await t.ai.checker.waitUntilIdle();
    expect(t.store.autoCheck?.checks.map((c) => c.tag)).toEqual(['B1']);
    expect(t.ai.marks).toHaveLength(1);
    expect(t.store.history.canUndo).toBe(true);

    // ⌘Z undoes the stroke, never the check result.
    t.store.undo();
    expect(t.store.autoCheck?.checks.map((c) => c.tag)).toEqual(['B1']);
    // The saved document carries the state.
    expect(JSON.parse(t.store.serialize()).autoCheck.checks[0].tag).toBe('B1');

    // 详情 highlights the block; 忽略 hides the box.
    t.ai.openDetails('B1', { x: 0, y: 0, width: 10, height: 10 });
    expect(t.ai.highlights.map((h) => h.tag)).toEqual(['B1']);
    t.ai.dismiss('B1');
    expect(t.ai.snapshot().details).toBeNull();
    expect(t.ai.marks).toHaveLength(0);
  });

  it('局部转换 copies cleaned LaTeX; 全局转换 opens the result', async () => {
    const replies = ['```\n$x^2$\n```', '# 标题'];
    const t = setup(async () => reply(replies.shift()!));
    t.store.addStroke(t.point(10, 10), 2.6, { red: 0, green: 0, blue: 0, alpha: 255 });
    expect(await t.ai.convertFormula({ x: 0, y: 0, width: 100, height: 100 })).toBe('x^2');
    expect(t.clipboard).toEqual(['x^2']);
    const result = await t.ai.convertDocument();
    expect(result?.markdown).toBe('# 标题\n');
    expect(t.ai.snapshot().documentResult?.result.markdown).toBe('# 标题\n');
    expect(t.ai.snapshot().job).toBeNull();
  });

  it('AI 识别分块 replaces groups as one undoable step', async () => {
    const t = setup(async () => reply('{"blocks": [{"units": ["L1", "L2"], "kind": "formula"}]}'));
    t.store.addStroke(t.point(0, 0), 2.6, { red: 0, green: 0, blue: 0, alpha: 255 });
    t.store.addStroke(t.point(0, 200), 2.6, { red: 0, green: 0, blue: 0, alpha: 255 });
    await t.ai.runSegmentation(false);
    expect(t.store.board.groups).toHaveLength(1);
    expect(t.store.board.groups[0].kind).toBe('formula');
    t.store.undo();
    expect(t.store.board.groups).toHaveLength(0);
  });

  it('keeps 分块方式 and the AI-groups preference in sync, and persists settings', () => {
    const t = setup(async () => reply(''));
    t.ai.settings.update((s) => ({ ...s, segmentationMode: 'aiAssisted' }));
    expect(t.store.prefs.useAiGroups).toBe(true);
    t.store.updatePrefs({ useAiGroups: false });
    expect(t.ai.settings.settings.segmentationMode).toBe('geometric');
    expect(JSON.parse(t.storage.getItem(CONFIG_KEY)!).segmentationMode).toBe('geometric');
  });

  it('refuses to switch 自动检查 on without a configured model and opens 设置 on its card', () => {
    const t = setup(async () => reply(''));
    t.ai.settings.updateRoute('check', { model: '' });
    expect(t.ai.settingsNavigator.snapshot().open).toBe(false);
    t.ai.toggleAutoCheck();
    expect(t.ai.checker.state.enabled).toBe(false);
    expect(t.ai.settingsNavigator.snapshot()).toMatchObject({ open: true, target: { section: 'ai-modules', module: 'check' } });
  });

  it('desktop 全局转换 also writes <name>.md next to a saved board', async () => {
    const saved: Array<{ boardPath: string; content: string }> = [];
    const pruned: unknown[] = [];
    const adapter: PlatformAdapter = {
      ...createWebAdapter({ storage: null }),
      acpPresets: async () => [],
      acpPrune: async (active) => void pruned.push(active),
      openAiRequest: async () => ({ status: 200, contentType: 'application/json', body: JSON.stringify({ choices: [{ message: { content: '# 笔记' } }] }) }),
      saveSiblingMarkdown: async (boardPath, content) => {
        saved.push({ boardPath, content });
        return { path: boardPath.replace(/\.sumink$/, '.md'), name: 'notes.md' };
      },
      getSecret: async () => null,
      setSecret: async () => undefined,
      deleteSecret: async () => undefined,
    };
    const info: PlatformInfo = { runtime: 'tauri', os: 'macos', isMobile: false, supportsAcp: true, supportsKeychain: true, supportsBridgeServer: true, supportsNativeFiles: true };
    const t = setup(async () => {
      throw new Error('fetch must not be used on the desktop');
    }, { adapter, info });
    t.store.addStroke(t.point(10, 10), 2.6, { red: 0, green: 0, blue: 0, alpha: 255 });
    t.store.markFileSaved('notes', null, '/Users/me/notes.sumink');
    const result = await t.ai.convertDocument();
    expect(result?.markdown).toBe('# 笔记\n');
    expect(saved).toEqual([{ boardPath: '/Users/me/notes.sumink', content: '# 笔记\n' }]);
    expect(t.ai.snapshot().documentResult?.savedTo).toBe('/Users/me/notes.md');
    expect(t.store.snapshot().toasts.some((toast) => toast.message.includes('notes.md'))).toBe(true);
    // Switched off in 设置 → 文档与导出: the result still opens, no file is written.
    t.store.updatePrefs({ siblingMarkdown: false });
    expect((await t.ai.convertDocument())?.markdown).toBe('# 笔记\n');
    expect(saved).toHaveLength(1);
    expect(t.ai.snapshot().documentResult?.savedTo).toBeNull();
    // Desktop lists the built-in ACP presets; routing a module to one prunes the other agents.
    expect(t.ai.settings.settings.providers.some((p) => p.id === 'acp.antigravity')).toBe(true);
    t.ai.settings.updateRoute('check', { providerId: 'acp.antigravity' });
    expect(pruned.at(-1)).toEqual([{ command: 'agy', arguments: 'acp' }]);
  });

  it('desktop Bridge server keeps its token in the keychain across restarts', async () => {
    const secrets = new Map<string, string>();
    const starts: BridgeStartRequest[] = [];
    const adapter: PlatformAdapter = {
      ...createWebAdapter({ storage: null }),
      getSecret: async (a) => secrets.get(a) ?? null,
      setSecret: async (a, s) => void secrets.set(a, s),
      bridgeStart: async (request) => {
        starts.push(request);
        return { running: true, bindAddress: '0.0.0.0:18421', localUrl: 'http://127.0.0.1:18421', lanUrls: ['http://192.168.1.10:18421'], lanEnabled: true, token: request.token ?? 'f'.repeat(64) };
      },
      bridgeStop: async () => ({ running: false, lanUrls: [], lanEnabled: false }),
    };
    const info: PlatformInfo = { runtime: 'tauri', os: 'windows', isMobile: false, supportsAcp: false, supportsKeychain: true, supportsBridgeServer: true, supportsNativeFiles: true };
    const t = setup(async () => reply(''), { adapter, info });
    t.ai.settings.updateBridge({ port: 18421, lan: true });
    await t.ai.startBridgeServer();
    expect(starts[0]).toEqual({ port: 18421, lan: true, token: null, allowedTargets: [], allowPrivateOpenai: false });
    expect(secrets.get('bridge:token')).toBe('f'.repeat(64));
    expect(t.ai.snapshot().bridgeServer?.running).toBe(true);
    await t.ai.stopBridgeServer();
    await t.ai.startBridgeServer();
    expect(starts[1].token).toBe('f'.repeat(64));
  });

  it('web 测试桥接连接 merges the host ACP presets and enables ACP routes', async () => {
    const presets: AcpPresetDto[] = [{ id: 'acp.claude-code', name: 'Claude Code (ACP)', command: 'claude-agent-acp', arguments: '', available: true, isNpx: false }];
    const t = setup(async (url, init) => {
      const path = new URL(url).pathname;
      if (path === '/health') return Response.json({ ok: true, name: 'Sumink Bridge', version: '0.1.0', requiresAuth: true });
      if (path === '/v1/presets') {
        const auth = (init?.headers as Record<string, string>).Authorization;
        return auth === 'Bearer good' ? Response.json({ presets }) : Response.json({ error: 'unauthorized' }, { status: 401 });
      }
      return reply('');
    });
    expect(t.ai.acpAvailable).toBe(false);
    t.ai.settings.updateBridge({ enabled: true, url: 'http://127.0.0.1:18420', token: 'bad' });
    expect(t.ai.acpAvailable).toBe(true);
    const failed = await t.ai.testBridgeConnection();
    expect(failed).toMatchObject({ state: 'failed' });
    expect(t.ai.settings.settings.providers.some((p) => p.kind === 'acp')).toBe(false);

    t.ai.settings.updateBridge({ token: 'good' });
    expect(t.ai.snapshot().bridgeConnection).toBeNull(); // a config change clears the last result
    expect(await t.ai.testBridgeConnection()).toMatchObject({ state: 'connected' });
    expect(t.ai.settings.settings.providers.find((p) => p.id === 'acp.claude-code')).toMatchObject({ kind: 'acp', command: 'claude-agent-acp' });
    expect(t.ai.settings.settings.providers.map((p) => p.id)).toContain('acp.antigravity');
  });
});

// MARK: - 局部提问 / 参考资料 / 便签导出

const BLACK = { red: 0, green: 0, blue: 0, alpha: 255 };
const settle = async (rounds = 6) => {
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

/** A desktop file system for the reference store: files exist at the given paths. */
function referencePlatform(existing: Record<string, string>): ReferencePlatform {
  const files = new Map(Object.entries(existing).map(([p, t]) => [p, new TextEncoder().encode(t)]));
  return {
    pickReferenceFiles: async () => ({ files: [], truncated: false, skippedCount: 0, skipped: [] }),
    pickReferenceFolder: async () => null,
    scanReferenceSources: async () => ({ files: [], truncated: false, skippedCount: 0, skipped: [] }),
    readReferenceBytes: async (source) => {
      const bytes = source.path ? files.get(source.path) : undefined;
      if (!bytes) throw new Error('not found');
      return bytes;
    },
    computeRelativePath: async () => null,
    resolveReferencePath: async (_board, _rel, abs) => (abs && files.has(abs) ? abs : null),
  };
}

const fileDto = (path: string, text: string): ReferenceFileDto => ({ path, name: path.split('/').pop()!, kind: 'markdown', size: text.length, sha256: `sha-${path}` });

function askSetup(options: { info?: PlatformInfo; adapter?: Partial<PlatformAdapter>; files?: Record<string, string> } = {}) {
  const requests: Array<{ texts: string[]; tools: boolean }> = [];
  const replies: string[] = [];
  const fetchFn: FetchFn = async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    const last = body.messages.at(-1).content;
    requests.push({ texts: Array.isArray(last) ? last.filter((c: { type: string }) => c.type === 'text').map((c: { text: string }) => c.text) : [String(last)], tools: !!body.tools });
    return reply(replies.shift() ?? '默认回答');
  };
  const engine = testEngine();
  const store = new AppStore({ engine, initialPreferences: defaultPreferences(false) });
  store.setViewportSize(1000, 800);
  const files = options.files ?? {};
  const referenceStore = new ReferenceStore({ platform: referencePlatform(files), supportsPaths: true, registry: new MemoryAuthorizationRegistry() });
  const adapter = { ...createWebAdapter({ storage: null }), ...options.adapter } as PlatformAdapter;
  const ai = new AiController({
    store,
    images: new ImageCache(),
    storage: new MemoryKV(),
    renderer: fakeRenderer(),
    fetchFn,
    writeClipboard: async () => undefined,
    platform: adapter,
    platformInfo: options.info,
    referenceStore,
  });
  ai.settings.updateProvider('openai-default', { baseUrl: 'https://api.test/v1' });
  for (const m of ['ask', 'formula', 'document', 'segmentation', 'check'] as const) ai.settings.updateRoute(m, { model: 'm' });
  const ink = (y: number) =>
    store.addStroke(
      [
        { x: 10, y, pressure: 0.6 },
        { x: 120, y: y + 20, pressure: 0.6 },
      ],
      2.6,
      BLACK,
    )!;
  return { store, ai, ink, requests, replies, referenceStore };
}

describe('AiController: the way to 设置', () => {
  type Setup = ReturnType<typeof askSetup>;
  /** Where the window is, once an attempt (or the button of its toast) opened it. */
  const target = (t: Setup) => {
    const { open, target: shown } = t.ai.settingsNavigator.snapshot();
    return open ? shown : null;
  };
  const unconfigured = (module: 'ask' | 'formula' | 'document' | 'segmentation' | 'check') => {
    const t = askSetup();
    const s = t.ink(0);
    t.store.setSelection([s.id]);
    t.ai.settings.updateRoute(module, { model: '' });
    return t;
  };

  it('「AI 设置…」 opens 功能与模型; a page or card can be named', () => {
    const t = askSetup();
    t.ai.openSettings();
    expect(target(t)).toEqual({ section: 'ai-modules' });
    t.ai.openSettings({ section: 'ai-providers', providerId: 'openai-default' });
    expect(target(t)).toEqual({ section: 'ai-providers', providerId: 'openai-default' });
  });

  it('shares the navigator of the app', () => {
    const settingsNavigator = createSettingsNavigator();
    const store = new AppStore({ engine: testEngine(), initialPreferences: defaultPreferences(false) });
    const ai = new AiController({ store, images: new ImageCache(), storage: null, renderer: fakeRenderer(), settingsNavigator });
    ai.openSettings({ section: 'about' });
    expect(settingsNavigator.snapshot()).toMatchObject({ open: true, target: { section: 'about' } });
  });

  it.each([
    ['ask', (t: Setup) => t.ai.askSelection()],
    ['formula', (t: Setup) => t.ai.convertSelectionLatex()],
    ['check', (t: Setup) => t.ai.toggleAutoCheck()],
  ] as const)('asking for %s without a model opens its card at once', async (module, attempt) => {
    const t = unconfigured(module);
    await attempt(t);
    expect(target(t)).toEqual({ section: 'ai-modules', module });
    expect(t.store.toasts.at(-1)?.message).toBe(copy.toasts.aiNotConfigured);
    expect(t.requests).toHaveLength(0);
  });

  it.each([
    ['formula', (t: Setup) => t.ai.convertFormula({ x: 0, y: 0, width: 200, height: 200 })],
    ['document', (t: Setup) => t.ai.convertDocument()],
    ['segmentation', (t: Setup) => t.ai.runLabeling()],
    ['segmentation', (t: Setup) => t.ai.runSegmentation(false)],
  ] as const)('a %s job without a model says so, with 「前往设置」 to its card', async (module, attempt) => {
    const t = unconfigured(module);
    await attempt(t);
    expect(target(t)).toBeNull(); // the toast must not interrupt the writing
    const toast = t.store.toasts.at(-1)!;
    expect(toast).toMatchObject({ message: copy.toasts.aiNotConfigured, tone: 'error', action: { label: copy.actions.goToSettings } });
    toast.action!.onClick();
    expect(target(t)).toEqual({ section: 'ai-modules', module });
  });

  it('an agent that cannot run here leads to its service', async () => {
    const t = askSetup();
    t.ink(0);
    const { id } = t.ai.settings.addProvider('acp');
    t.ai.settings.updateProvider(id, { command: 'some-agent' });
    t.ai.settings.updateRoute('document', { providerId: id, model: 'm' });
    expect(await t.ai.convertDocument()).toBeNull();
    t.store.toasts.at(-1)!.action!.onClick();
    expect(target(t)).toEqual({ section: 'ai-providers', providerId: id });
  });

  it('other failures offer no settings', async () => {
    const t = askSetup();
    t.ink(0);
    t.ai.transcriber.transcribeDocument = async () => {
      throw new Error('HTTP 500');
    };
    await t.ai.convertDocument();
    const toast = t.store.toasts.at(-1)!;
    expect(toast.message).toBe(copy.toasts.aiRequestFailed('HTTP 500'));
    expect(toast.action).toBeUndefined();
  });
});

describe('AiController: 移除全部服务连接', () => {
  it('leaves one unused service in a browser, keeps the Bridge and says so', async () => {
    const t = askSetup();
    t.ai.settings.addProvider('openAI');
    t.ai.settings.updateBridge({ url: 'http://127.0.0.1:18420', token: 'pair', enabled: false });
    await t.ai.removeAllProviders();
    const { providers, routes, bridge } = t.ai.settings.settings;
    expect(providers.map((p) => [p.id, p.baseUrl, p.apiKey])).toEqual([['openai-default', expect.any(String), '']]);
    expect(Object.values(routes).every((r) => r.model === '')).toBe(true);
    expect(bridge).toMatchObject({ url: 'http://127.0.0.1:18420', token: 'pair' });
    expect(t.store.toasts.at(-1)?.message).toBe(copy.toasts.providersRemoved);
  });

  it('asks the desktop for its agents again, without starting one', async () => {
    const calls: string[] = [];
    const preset: AcpPresetDto = { id: 'acp.claude-code', name: 'Claude Code (ACP)', command: '/opt/bin/claude-agent-acp', arguments: '', available: true, isNpx: false };
    const refuse = (name: string) => async (): Promise<never> => {
      calls.push(name);
      throw new Error('must not run');
    };
    const adapter: Partial<PlatformAdapter> = {
      acpPresets: async () => {
        calls.push('acpPresets');
        return [preset];
      },
      acpPrune: async () => undefined,
      acpCatalog: refuse('acpCatalog'),
      acpSend: refuse('acpSend'),
      acpConversationOpen: refuse('acpConversationOpen'),
      bridgeStart: refuse('bridgeStart'),
      getSecret: async () => null,
      setSecret: async () => undefined,
      deleteSecret: async () => undefined,
    };
    const info: PlatformInfo = { runtime: 'tauri', os: 'macos', isMobile: false, supportsAcp: true, supportsKeychain: true, supportsBridgeServer: true, supportsNativeFiles: true };
    const t = askSetup({ info, adapter });
    await settle();
    calls.length = 0;
    await t.ai.removeAllProviders();
    await settle();
    expect(calls).toEqual(['acpPresets']);
    expect(t.ai.settings.settings.providers.find((p) => p.id === 'acp.claude-code')?.command).toBe('/opt/bin/claude-agent-acp');
  });

  it('is done only when the keychain has deleted the keys; a refusal is reported as one', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const secrets = new Map<string, string>();
    let locked = false;
    let answer = Promise.resolve();
    const guard = async () => {
      await answer;
      if (locked) throw new Error('errSecInteractionNotAllowed');
    };
    const info: PlatformInfo = { runtime: 'tauri', os: 'macos', isMobile: false, supportsAcp: false, supportsKeychain: true, supportsBridgeServer: false, supportsNativeFiles: true };
    const t = askSetup({
      info,
      adapter: {
        getSecret: async (account) => secrets.get(account) ?? null,
        setSecret: async (account, secret) => void secrets.set(account, secret),
        deleteSecret: async (account) => {
          await guard();
          secrets.delete(account);
        },
      },
    });
    const messages = () => t.store.toasts.map((x) => [x.tone, x.message]);
    t.ai.settings.updateProvider('openai-default', { apiKey: 'sk-1' });
    await t.ai.settings.flushSecrets();

    locked = true;
    await t.ai.removeAllProviders();
    expect(messages()).toEqual([['error', copy.toasts.secretDeleteFailed]]);
    expect([...secrets.values()]).toEqual(['sk-1']);

    // Unlocked and tried again: said to be done when it is, not before.
    locked = false;
    let release!: () => void;
    answer = new Promise((resolve) => (release = resolve));
    const removing = t.ai.removeAllProviders();
    await settle();
    expect(messages()).toHaveLength(1);
    release();
    await removing;
    expect(messages().at(-1)).toEqual(['success', copy.toasts.providersRemoved]);
    expect(secrets.size).toBe(0);
    vi.restoreAllMocks();
  });

  it('in a browser, the presets of a Bridge that was replaced while it answered are ignored', async () => {
    const answers = new Map<string, (command: string) => void>();
    const t = setup(async (url) => {
      const { host, pathname } = new URL(String(url));
      if (!pathname.endsWith('/presets')) return reply('');
      const command = await new Promise<string>((resolve) => answers.set(host, resolve));
      return new Response(JSON.stringify({ presets: [{ id: 'acp.claude-code', name: 'Claude Code (ACP)', command, arguments: '', available: true, isNpx: false }] }));
    });
    const command = () => t.ai.settings.settings.providers.find((p) => p.id === 'acp.claude-code')?.command;
    t.ai.settings.updateBridge({ enabled: true, url: 'http://192.168.1.10:18420', token: 'a' });
    await t.ai.removeAllProviders();
    t.ai.settings.updateBridge({ url: 'http://192.168.1.20:18420' });
    answers.get('192.168.1.10:18420')!('claude-from-a');
    await settle();
    expect(command()).toBe('npx');
    await t.ai.removeAllProviders();
    answers.get('192.168.1.20:18420')!('claude-from-b');
    await settle();
    expect(command()).toBe('claude-from-b');
  });
});

describe('AiController: 局部提问', () => {
  it('without a selection: switches to the lasso and asks to select first', () => {
    const t = askSetup();
    t.ink(0);
    expect(t.ai.askSelection()).toBeNull();
    expect(t.store.tool).toBe('lasso');
    expect(t.store.toasts.at(-1)?.message).toBe('请先圈选要提问的内容');
  });

  it('转 LaTeX without a selection asks to select a formula first', async () => {
    const t = askSetup();
    expect(await t.ai.convertSelectionLatex()).toBeNull();
    expect(t.store.toasts.at(-1)?.message).toBe('请先圈选要转换的公式');
  });

  it('asks about the selection in the background, then pins the answer as a note (undo toast on delete)', async () => {
    const t = askSetup();
    const s = t.ink(0);
    t.store.setTool('lasso');
    t.store.setSelection([s.id]);
    t.replies.push('这是 $x^2$ 的导数。');
    const id = t.ai.askSelection('为什么？')!;
    expect(t.store.ask(id)?.status).toBe('pending');
    await settle();
    expect(t.store.ask(id)).toMatchObject({ status: 'ready', unread: true });
    expect(t.requests[0].texts[0]).toBe('问题：为什么？');

    const note = t.ai.pinAsk(id)!;
    expect(t.store.notes).toHaveLength(1);
    expect(t.store.ask(id)!.dismissed).toBe(true);
    expect(t.store.snapshot().hasExportableContent).toBe(true);

    t.ai.removeNote(note.id);
    expect(t.store.notes).toHaveLength(0);
    t.store.toasts.at(-1)!.action!.onClick();
    expect(t.store.notes.map((n) => n.id)).toEqual([note.id]);
    expect(t.store.ask(id)!.dismissed).toBe(true);
  });

  it('「对此块提问」 asks about a checked block with its verdict as background', async () => {
    const t = askSetup();
    const s = t.ink(0);
    t.ai.checker.state = { enabled: false, nextTag: 2, checks: [{ tag: 'B1', strokes: [s.id], reading: 'x', dismissed: false, issues: [{ severity: 'error', summary: '符号写反', detail: '', related: [] }] }], pages: [] };
    const id = t.ai.askFromAutoCheck('B1')!;
    expect(t.store.selection.has(s.id)).toBe(true);
    await settle();
    expect(t.requests[0].texts[0]).toContain('背景：这是自动检查标注的块 B1，检查提示为「符号写反」');
    expect(t.store.ask(id)!.status).toBe('ready');
  });

  it('a new document aborts asks and drops their late replies', async () => {
    const t = askSetup();
    const s = t.ink(0);
    t.store.setSelection([s.id]);
    t.ai.askSelection();
    t.store.newBoard();
    await settle();
    expect(t.store.asks).toHaveLength(0);
  });
});

describe('AiController: 参考资料', () => {
  it('attaching references updates the document context (edited) and feeds 局部提问 with L0', async () => {
    const t = askSetup({ files: { '/docs/notes.md': '# 第一章\n定理 1：a=b' } });
    const added = await t.ai.attachReferenceFiles({ files: [fileDto('/docs/notes.md', '# 第一章\n定理 1：a=b')], truncated: false, skippedCount: 0, skipped: [] });
    expect(added.map((i) => i.id)).toEqual(['ref_1']);
    expect(t.store.context?.items.map((i) => i.id)).toEqual(['ref_1']);
    expect(t.store.fileDirty).toBe(true);
    expect(t.store.toasts.at(-1)?.message).toBe('已关联参考资料「notes.md」');

    const s = t.ink(0);
    t.store.setSelection([s.id]);
    t.ai.askSelection('定理 1 是什么');
    await settle(10);
    const all = t.requests[0].texts.join('\n');
    expect(all).toContain('<reference_context>');
    expect(all).toContain('ref_1 · notes.md');
    expect(t.requests[0].tools).toBe(true); // 局部提问 L2 default on
  });

  it('opening a board with a missing reference shows a gentle toast and keeps the outline', async () => {
    const t = askSetup({ files: {} });
    const source = new AppStore({ engine: testEngine(), initialPreferences: defaultPreferences(false) });
    source.setContext({ roots: [{ id: 'root_1', kind: 'file', name: 'gone.pdf', path: '/x/gone.pdf' }], items: [{ id: 'ref_1', name: 'gone.pdf', kind: 'pdf', sourceKind: 'file', path: '/x/gone.pdf', outline: [{ title: '引言', page: 1 }] }] });
    t.store.loadJson(source.serialize(), 'paper');
    await settle();
    expect(t.referenceStore.snapshot().items[0]).toMatchObject({ id: 'ref_1', missing: true });
    expect(t.store.toasts.some((x) => x.message.includes('gone.pdf'))).toBe(true);
    expect(t.store.fileDirty).toBe(false);
  });

  it('switching tools off revokes: 自动检查 conversations are closed and sandboxes cleaned', async () => {
    const cleaned: string[] = [];
    const prepared: string[] = [];
    const info: PlatformInfo = { runtime: 'tauri', os: 'macos', isMobile: false, supportsAcp: true, supportsKeychain: false, supportsBridgeServer: false, supportsNativeFiles: true };
    const t = askSetup({
      info,
      files: { '/docs/a.md': 'A' },
      adapter: {
        acpPresets: async () => [],
        prepareAcpSandbox: async (hash) => {
          prepared.push(hash);
          return { sandboxDir: `/tmp/Sumink-ACP/docs/${hash}/ref`, files: [{ refId: 'ref_1', relativePath: 'a.md', size: 1, sha256: 's' }], skipped: [], totalBytes: 1 };
        },
        cleanupAcpSandbox: async (hash) => {
          cleaned.push(hash);
        },
        acpSend: async () => '答',
      },
    });
    await t.ai.attachReferenceFiles({ files: [fileDto('/docs/a.md', 'A')], truncated: false, skippedCount: 0, skipped: [] });
    t.ai.settings.update((s) => ({
      ...s,
      providers: [...s.providers, { ...s.providers[0], id: 'acp.antigravity', kind: 'acp', name: 'Agy', baseUrl: '', command: 'agy', arguments: 'acp' }],
      routes: { ...s.routes, ask: { providerId: 'acp.antigravity', model: 'g', thoughtLevel: '' } },
    }));
    const s = t.ink(0);
    t.store.setSelection([s.id]);
    const id = t.ai.askSelection('?')!;
    await settle(10);
    expect(t.store.ask(id)?.status).toBe('ready');
    expect(prepared).toHaveLength(1);
    expect(prepared[0]).toMatch(/^doc-[0-9a-f]{16}$/);

    let revoked = 0;
    const original = t.ai.checker.revokeReferenceTools.bind(t.ai.checker);
    t.ai.checker.revokeReferenceTools = () => {
      revoked += 1;
      original();
    };
    t.ai.toggleReferenceTools('check', true);
    t.ai.toggleReferenceTools('check', false);
    expect(revoked).toBe(1);
    expect(cleaned).toEqual([]); // 局部提问 still uses its sandbox
    t.ai.toggleReferenceTools('ask', false);
    expect(cleaned).toEqual(prepared);

    // A new document cleans what the old one prepared.
    t.ai.toggleReferenceTools('ask', true);
    t.store.setSelection([s.id]);
    t.ai.askSelection('?');
    await settle(10);
    expect(prepared).toHaveLength(2);
    t.store.newBoard();
    expect(cleaned).toEqual(prepared);
  });
});

describe('AiController: 存储与数据', () => {
  const info: PlatformInfo = { runtime: 'tauri', os: 'macos', isMobile: false, supportsAcp: true, supportsKeychain: false, supportsBridgeServer: false, supportsNativeFiles: true };
  const scan = (...files: ReferenceFileDto[]): ReferenceScanResult => ({ files, truncated: false, skippedCount: 0, skipped: [] });

  /** A desktop with these files attached whose 局部提问 goes to an agent, which reads them in a sandbox. */
  async function withAgent(...names: string[]) {
    const paths = names.map((name) => `/docs/${name}`);
    const sandboxes = new Map<string, string[]>();
    const t = askSetup({
      info,
      files: Object.fromEntries(paths.map((path) => [path, `# ${path}`])),
      adapter: {
        acpPresets: async () => [],
        prepareAcpSandbox: async (hash, entries) => {
          sandboxes.set(hash, entries.map((e) => e.sourcePath));
          return { sandboxDir: `/tmp/Sumink-ACP/docs/${hash}/ref`, files: entries.map((e) => ({ ...e, size: 1, sha256: 's' })), skipped: [], totalBytes: 1 };
        },
        cleanupAcpSandbox: async (hash) => void sandboxes.delete(hash),
        acpSend: async () => '答',
      },
    });
    const { id } = t.ai.settings.addProvider('acp');
    t.ai.settings.updateProvider(id, { command: 'agy', arguments: 'acp' });
    t.ai.settings.updateRoute('ask', { providerId: id, model: 'g' });
    await t.ai.attachReferenceFiles(scan(...paths.map((path) => fileDto(path, `# ${path}`))));
    const revoked = vi.spyOn(t.ai.checker, 'revokeReferenceTools');
    return {
      ...t,
      toolsRevoked: () => revoked.mock.calls.length,
      /** The files agents have a copy of now. */
      copies: () => [...sandboxes.values()].flat(),
      ask: async () => {
        t.store.setSelection([t.ink(0).id]);
        const ask = t.ai.askSelection('?')!;
        await settle(10);
        expect(t.store.ask(ask)?.status).toBe('ready');
      },
    };
  }

  it('撤销 an authorized path: agents lose their copies, and the board is not edited', async () => {
    const t = await withAgent('a.md', 'b.md');
    await t.ask();
    t.store.markFileSaved('notes', null, '/docs/notes.sumink');
    expect(t.copies()).toEqual(['/docs/a.md', '/docs/b.md']);
    const before = { editSeq: t.store.editSeq, fileDirty: t.store.fileDirty, context: t.store.context };
    expect(before.fileDirty).toBe(false);

    t.ai.revokeReferencePath('/docs/a.md');
    expect(t.store.toasts.at(-1)).toMatchObject({ message: copy.settings.storage.revoked, tone: 'success' });
    expect(t.copies()).toEqual([]);
    expect(t.toolsRevoked()).toBe(1);
    expect(t.referenceStore.item('ref_1')).toMatchObject({ needsAuthorization: true });
    expect(t.referenceStore.authorizedPathList()).toEqual(['/docs/b.md']);
    expect({ editSeq: t.store.editSeq, fileDirty: t.store.fileDirty, context: t.store.context }).toEqual(before);

    // The next question goes on with what is still allowed.
    await t.ask();
    expect(t.copies()).toEqual(['/docs/b.md']);
  });

  it('撤销 also takes back a file that was detached from the board after an agent got it', async () => {
    const t = await withAgent('a.md', 'b.md');
    await t.ask();
    t.ai.removeReferenceItem('ref_2');
    expect(t.copies()).toEqual(['/docs/a.md', '/docs/b.md']); // nothing else takes it away
    t.ai.revokeReferencePath('/docs/b.md');
    expect(t.copies()).toEqual([]);
    expect(t.toolsRevoked()).toBe(1);
    await t.ask();
    expect(t.copies()).toEqual(['/docs/a.md']);
  });

  it('撤销 of a path no agent ever got anything from disturbs nothing that runs', async () => {
    const t = await withAgent('a.md', 'b.md');
    t.ai.removeReferenceItem('ref_2');
    await t.ask();
    t.ai.revokeReferencePath('/docs/b.md');
    expect(t.store.toasts.at(-1)).toMatchObject({ message: copy.settings.storage.revoked, tone: 'success' });
    expect(t.copies()).toEqual(['/docs/a.md']);
    expect(t.toolsRevoked()).toBe(0);
  });

  it('says when a revocation could not be saved', async () => {
    const t = askSetup({ info, files: { '/docs/a.md': '# A' }, adapter: { acpPresets: async () => [] } });
    t.referenceStore.revokeAuthorization = () => ({ lost: [], saved: false });
    t.ai.revokeReferencePath('/docs/a.md');
    expect(t.store.toasts.at(-1)).toMatchObject({ message: copy.settings.storage.revokedForNow, tone: 'error' });
  });

  it('the clean-up of reference copies knows what the open board refers to, also while it loads', async () => {
    const cache = new MemoryReferenceCache();
    const t = askSetup({ files: {} });
    const context = t.ai.copyCleanupContext(cache, async () => []);
    expect([...context.openBoard()]).toEqual([]);
    const source = new AppStore({ engine: testEngine(), initialPreferences: defaultPreferences(false) });
    source.setContext({
      roots: [{ id: 'root_1', kind: 'file', name: 'a.md' }, { id: 'root_2', kind: 'file', name: 'b.md' }],
      items: [{ id: 'ref_1', name: 'a.md', kind: 'markdown', sourceKind: 'file', sha256: 'aaa' }, { id: 'ref_2', name: 'b.md', kind: 'markdown', sourceKind: 'file' }],
    });
    t.store.loadJson(source.serialize(), 'paper');
    expect([...context.openBoard()]).toContain('aaa');
    await settle();
    expect(new Set(context.openBoard())).toEqual(new Set(['aaa']));
    // A browser may have more tabs; what its drafts say about them decides.
    expect(await context.otherTabs()).toBe('unknown');
    t.store.otherTabs = async () => 'open';
    expect(await context.otherTabs()).toBe('open');
    // The mobile app has one window, whatever its WebView supports.
    const mobile = askSetup({ info: { ...info, os: 'ios', isMobile: true, supportsAcp: false, supportsNativeFiles: false } });
    expect(await mobile.ai.copyCleanupContext(cache, async () => []).otherTabs()).toBe('none');
  });
});

describe('AiController: 切换文稿与参考资料', () => {
  const dirOf = (p: string) => p.slice(0, p.lastIndexOf('/'));
  const none: ReferenceScanResult = { files: [], truncated: false, skippedCount: 0, skipped: [] };

  /** A desktop with board files, reference files and the bound-file autosave. */
  function desktop(paths: string[]) {
    const written: Array<{ path: string; json: { context?: BoardContextRecord } }> = [];
    let scan = async (_roots: string[]): Promise<ReferenceScanResult> => none;
    const platform: ReferencePlatform = {
      ...referencePlatform(Object.fromEntries(paths.map((p) => [p, `# ${p}`]))),
      scanReferenceSources: (roots) => scan(roots),
      computeRelativePath: async (board, target) => (target.startsWith(dirOf(board) + '/') ? target.slice(dirOf(board).length + 1) : `../${target.split('/').slice(-2).join('/')}`),
      resolveReferencePath: async (board, rel, abs) => {
        await new Promise((resolve) => setTimeout(resolve, 0));
        const beside = board && rel ? `${dirOf(board)}/${rel}` : null;
        return [beside, abs].find((p) => p && paths.includes(p)) ?? null;
      },
    };
    const engine = testEngine();
    const store = new AppStore({
      engine,
      initialPreferences: defaultPreferences(false),
      autosaveDelay: 0,
      autoSaveFile: async (file) => void written.push({ path: store.filePath!, json: JSON.parse(file.content) }),
    });
    const registry = new MemoryAuthorizationRegistry();
    registry.add(['/']);
    const referenceStore = new ReferenceStore({ platform, supportsPaths: true, registry });
    const ai = new AiController({ store, images: new ImageCache(), storage: new MemoryKV(), renderer: fakeRenderer(), platform: createWebAdapter({ storage: null }), referenceStore });
    const boardJson = (name: string) => {
      const source = new AppStore({ engine, initialPreferences: defaultPreferences(false) });
      source.setContext({
        roots: [{ id: 'root_1', kind: 'file', name, path: `/w/${name}` }],
        items: [{ id: 'ref_1', name, kind: 'markdown', sourceKind: 'file', path: name, sha256: 'x' }],
      });
      return source.serialize();
    };
    const names = () => referenceStore.snapshot().items.map((i) => i.name);
    return { store, ai, referenceStore, written, boardJson, names, setScan: (fn: typeof scan) => (scan = fn) };
  }
  const dto = (path: string): ReferenceScanResult => ({ ...none, files: [fileDto(path, 'x')] });

  it('opening another saved board keeps its references, in the panel and in the file', async () => {
    const t = desktop(['/w/A.md', '/w/B.md']);
    for (const name of ['A', 'B', 'A']) {
      t.store.loadJson(t.boardJson(`${name}.md`), name, null, false, `/w/${name}.sumink`);
      await settle(12);
      expect(t.names()).toEqual([`${name}.md`]);
      expect(t.store.context?.items.map((i) => i.name)).toEqual([`${name}.md`]);
      expect(t.store.fileDirty).toBe(false);
    }
    expect(t.written).toEqual([]);
    // Opened in one go (a double-click while the last board is still being restored).
    t.store.loadJson(t.boardJson('A.md'), 'A', null, false, '/w/A.sumink');
    t.store.loadJson(t.boardJson('B.md'), 'B', null, false, '/w/B.sumink');
    await settle(12);
    expect(t.names()).toEqual(['B.md']);
    expect(t.store.context?.items.map((i) => i.name)).toEqual(['B.md']);
  });

  it('a new board starts without the references of the previous one', async () => {
    const t = desktop(['/w/A.md', '/w/N.md']);
    t.store.loadJson(t.boardJson('A.md'), 'A', null, false, '/w/A.sumink');
    await settle(12);
    t.store.newBoard();
    // 新建到文件夹 / 基于参考资料新建: bound to its file at once, then the material is attached.
    t.store.markFileSaved('N', null, '/w/N.sumink');
    await t.ai.attachReferenceFiles(dto('/w/N.md'));
    await settle(12);
    expect(t.names()).toEqual(['N.md']);
    expect(t.written.at(-1)).toMatchObject({ path: '/w/N.sumink', json: { context: { items: [{ id: 'ref_1', name: 'N.md', path: 'N.md' }] } } });
    expect(t.written.every((w) => w.path === '/w/N.sumink')).toBe(true);
  });

  it('另存为 into another folder rewrites the new file with paths relative to it', async () => {
    const t = desktop(['/w/A.md']);
    t.store.loadJson(t.boardJson('A.md'), 'A', null, false, '/w/A.sumink');
    await settle(12);
    t.store.addStroke([{ x: 0, y: 0, pressure: 0.5 }, { x: 40, y: 20, pressure: 0.5 }], 2.6, BLACK);
    t.store.clearBoard(); // still the same document
    t.ai.setReferencePanelState({ open: true });
    await settle(12);
    expect(t.written.at(-1)).toMatchObject({ path: '/w/A.sumink', json: { context: { items: [{ path: 'A.md' }] } } });
    t.store.markFileSaved('A', null, '/elsewhere/A.sumink');
    await settle(12);
    expect(t.names()).toEqual(['A.md']);
    expect(t.written.at(-1)).toMatchObject({ path: '/elsewhere/A.sumink', json: { context: { items: [{ path: '../w/A.md' }] } } });
    expect(t.store.fileDirty).toBe(false);
  });

  it('files dropped together with a board join its own references', async () => {
    const t = desktop(['/w/A.md', '/w/N.md']);
    t.setScan(async () => dto('/w/N.md'));
    t.store.loadJson(t.boardJson('A.md'), 'A', null, false, '/w/A.sumink');
    await t.ai.attachReferencePaths(['/w/N.md']);
    expect(t.names()).toEqual(['A.md', 'N.md']);
  });

  it('刷新文件夹 says when a folder cannot be read', async () => {
    const t = desktop([]);
    t.setScan(async () => ({ ...none, files: [{ ...fileDto('/ext/a.md', 'a'), rootPath: '/ext', relativePath: 'a.md' }] }));
    await t.ai.attachReferenceFolder({ path: '/ext', name: 'ext' });
    expect(await t.ai.refreshReferenceFolders()).toBe(true);
    expect(t.store.toasts.at(-1)?.message).toBe(copy.reference.toasts.refreshed);
    t.setScan(async (roots) => ({ ...none, skippedCount: 1, skipped: roots }));
    await t.ai.refreshReferenceFolders();
    expect(t.store.toasts.at(-1)?.message).toBe(copy.reference.toasts.folderUnavailable('ext'));
    expect(t.store.context?.items).toHaveLength(1);
  });

  it('撤销 of a deleted note does nothing once another document is open', () => {
    const t = desktop([]);
    t.store.upsertNote({ id: 'C0000000-0000-4000-8000-000000000005', x: 0, y: 0, width: 300, title: '便签', markdown: 'x', collapsed: false, createdAt: 1, updatedAt: 1 });
    t.ai.removeNote('C0000000-0000-4000-8000-000000000005');
    const undo = t.store.toasts.at(-1)!.action!.onClick;
    t.store.newBoard();
    undo();
    expect(t.store.notes).toEqual([]);
  });
});

describe('AiController: notes export', () => {
  it('rasterizes notes for the PDF (Canvas 2D fallback announced once)', async () => {
    const t = askSetup();
    t.store.upsertNote({ id: 'C0000000-0000-4000-8000-000000000003', x: 10, y: 20, width: 300, title: '便签', markdown: '一行\n\n$$x^2$$', collapsed: false, createdAt: 1, updatedAt: 1 });
    t.store.upsertNote({ id: 'C0000000-0000-4000-8000-000000000004', x: 400, y: 20, width: 260, title: '折叠', markdown: '摘要\n更多', collapsed: true, createdAt: 1, updatedAt: 1 });
    const images = await t.ai.preparePinnedNotesForExport({ createCanvas: () => fakeCanvas() });
    expect(images).toHaveLength(2);
    expect(images[0].frame).toMatchObject({ x: 10, y: 20, width: 300 });
    expect(images[1].frame.height).toBeLessThan(images[0].frame.height);
    expect(images.every((im) => im.dataBase64 === 'UE5H')).toBe(true);
    expect(t.store.toasts.filter((x) => x.message === '部分公式已按纯文本格式导出到 PDF')).toHaveLength(1);
    expect(t.store.board.images).toHaveLength(0); // never written into the document
  });
});

/** A canvas double for Node: records nothing, returns a fixed PNG. */
function fakeCanvas() {
  const ctx = new Proxy({}, { get: (_t, key) => (key === 'canvas' ? undefined : () => undefined), set: () => true });
  return { width: 0, height: 0, getContext: () => ctx as never, toDataURL: () => 'data:image/png;base64,UE5H' };
}

describe('AiController: the Markdown written beside a board', () => {
  const info: PlatformInfo = { runtime: 'tauri', os: 'macos', isMobile: false, supportsAcp: false, supportsKeychain: false, supportsBridgeServer: false, supportsNativeFiles: true };

  function desktop(files: Record<string, string> = {}) {
    const saves: Array<{ boardPath: string; options: SaveSiblingMarkdownOptions | undefined }> = [];
    const t = askSetup({
      info,
      files,
      adapter: {
        openAiRequest: async () => ({ status: 200, contentType: 'application/json', body: JSON.stringify({ choices: [{ message: { content: '# 笔记' } }] }) }),
        saveSiblingMarkdown: async (boardPath, _content, options) => {
          saves.push({ boardPath, options });
          return { path: `${boardPath}.${saves.length}.md`, name: 'x.md', sha256: `sha-${saves.length}` };
        },
      },
    });
    t.ink(10);
    return { ...t, saves };
  }

  it('is updated in place next time: its path and hash are remembered per board', async () => {
    const t = desktop();
    t.store.markFileSaved('a', null, '/w/a.sumink');
    await t.ai.convertDocument();
    await t.ai.convertDocument();
    t.store.markFileSaved('b', null, '/w/b.sumink');
    await t.ai.convertDocument();
    expect(t.saves).toEqual([
      { boardPath: '/w/a.sumink', options: { avoidPaths: [], previousPath: null, previousSha256: null } },
      { boardPath: '/w/a.sumink', options: { avoidPaths: [], previousPath: '/w/a.sumink.1.md', previousSha256: 'sha-1' } },
      { boardPath: '/w/b.sumink', options: { avoidPaths: [], previousPath: null, previousSha256: null } },
    ]);
  });

  it('never lands on an attached reference, however its path was recorded', async () => {
    const t = desktop({ '/w/a.md': '# 参考', '/other/b.md': '# 参考' });
    t.store.markFileSaved('a', null, '/w/a.sumink');
    await t.ai.attachReferenceFiles({ files: [fileDto('/w/a.md', '# 参考'), fileDto('/other/b.md', '# 参考')], truncated: false, skippedCount: 0, skipped: [] });
    await t.ai.convertDocument();
    expect([...t.saves[0].options!.avoidPaths!].sort()).toEqual(['/other/b.md', '/w/a.md']);
  });

  it('a reference not found on this device is protected where the document says it is', async () => {
    const t = desktop();
    const source = new AppStore({ engine: testEngine(), initialPreferences: defaultPreferences(false) });
    source.setContext({ roots: [{ id: 'root_1', kind: 'file', name: 'a.md', path: 'a.md' }], items: [{ id: 'ref_1', name: 'a.md', kind: 'markdown', sourceKind: 'file', path: 'a.md' }] });
    t.store.loadJson(source.serialize(), 'a', null, false, '/w/a.sumink');
    t.ink(10);
    await settle();
    await t.ai.convertDocument();
    expect(t.saves[0].options!.avoidPaths).toEqual(['/w/a.md']);
  });
});

describe('AiController: the desktop Bridge follows 设置', () => {
  const info: PlatformInfo = { runtime: 'tauri', os: 'macos', isMobile: false, supportsAcp: true, supportsKeychain: true, supportsBridgeServer: true, supportsNativeFiles: true };
  const wait = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));

  function desktop(options: { running?: BridgeStatusDto } = {}) {
    const starts: BridgeStartRequest[] = [];
    const secrets = new Map<string, string>();
    const state = { status: options.running ?? ({ running: false, lanUrls: [], lanEnabled: false } as BridgeStatusDto), fail: false };
    const adapter: PlatformAdapter = {
      ...createWebAdapter({ storage: null }),
      acpPresets: async () => [],
      acpPrune: async () => undefined,
      getSecret: async (a) => secrets.get(a) ?? null,
      setSecret: async (a, s) => void secrets.set(a, s),
      deleteSecret: async (a) => void secrets.delete(a),
      bridgeStatus: async () => state.status,
      bridgeStart: async (request) => {
        starts.push(request);
        if (state.fail) {
          state.status = { running: false, lanUrls: [], lanEnabled: false };
          throw 'address already in use';
        }
        state.status = { running: true, localUrl: `http://127.0.0.1:${request.port}`, lanUrls: [], lanEnabled: request.lan, token: request.token ?? 'T' };
        return state.status;
      },
      bridgeStop: async () => (state.status = { running: false, lanUrls: [], lanEnabled: false }),
    };
    const store = new AppStore({ engine: testEngine(), initialPreferences: defaultPreferences(false) });
    const ai = new AiController({ store, images: new ImageCache(), storage: new MemoryKV(), renderer: fakeRenderer(), platform: adapter, platformInfo: info, bridgeRestartDelay: 5 });
    const agent = (command: string) => ai.settings.updateProvider('acp.antigravity', { command });
    return { ai, store, starts, state, agent };
  }

  const commands = (request: BridgeStartRequest) => request.allowedTargets!.map((t) => t.command);

  it('only runs the configured agents; the private-host rule is sent for a LAN server only', async () => {
    const t = desktop();
    await t.ai.startBridgeServer();
    expect(t.starts[0]).toMatchObject({ lan: false, allowPrivateOpenai: null });
    expect(commands(t.starts[0])).toEqual(['agy', 'npx', 'npx']);
    t.ai.settings.updateBridge({ lan: true });
    await t.ai.startBridgeServer();
    expect(t.starts[1]).toMatchObject({ lan: true, allowPrivateOpenai: false });
    t.ai.settings.updateBridge({ allowPrivateOpenai: true });
    await wait();
    expect(t.starts[2]).toMatchObject({ lan: true, allowPrivateOpenai: true, token: 'T' });
  });

  it('a changed agent command restarts the running server once, on the same port, LAN choice and token', async () => {
    const t = desktop();
    t.ai.settings.updateBridge({ port: 18500, lan: true });
    await t.ai.startBridgeServer();
    t.ai.settings.updateBridge({ port: 18600, lan: false }); // applies when the user starts it again
    for (const typed of ['/o', '/opt', '/opt/agy']) t.agent(typed);
    await wait();
    expect(t.starts).toHaveLength(2);
    expect(t.starts[1]).toMatchObject({ port: 18500, lan: true, token: 'T' });
    expect(commands(t.starts[1])).toContain('/opt/agy');
    expect(t.ai.snapshot().bridgeServer?.running).toBe(true);
  });

  it('leaves the server alone when nothing it was told changed', async () => {
    const t = desktop();
    await t.ai.startBridgeServer();
    t.ai.settings.updateProvider('acp.antigravity', { name: 'Renamed' });
    t.ai.settings.updateRoute('check', { model: 'other' });
    t.agent('other');
    t.agent('agy'); // changed back before the restart
    await wait();
    expect(t.starts).toHaveLength(1);
  });

  it('never starts a server that is not running', async () => {
    const t = desktop();
    t.agent('/opt/agy');
    await wait();
    expect(t.starts).toEqual([]);
    await t.ai.startBridgeServer();
    await t.ai.stopBridgeServer();
    t.agent('/opt/agy2');
    await wait();
    expect(t.starts).toHaveLength(1);
  });

  it('updates a server that kept running while the page was reloaded', async () => {
    const t = desktop({ running: { running: true, localUrl: 'http://127.0.0.1:18777', lanUrls: [], lanEnabled: false, token: 'kept' } });
    t.agent('/opt/agy');
    await wait();
    expect(t.starts).toHaveLength(1);
    expect(t.starts[0]).toMatchObject({ port: 18777, lan: false, token: 'kept' });
  });

  it('a restart that fails says so and shows the server as stopped', async () => {
    const t = desktop();
    await t.ai.startBridgeServer();
    t.state.fail = true;
    t.agent('/opt/agy');
    await wait();
    expect(t.store.toasts.at(-1)).toMatchObject({ tone: 'error', message: copy.settings.bridge.connectionFailed('address already in use') });
    expect(t.ai.snapshot().bridgeServer?.running).toBe(false);
  });
});

describe('AiController: keychain trouble', () => {
  it('is shown once per kind while the message is up', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { secretReadFailed, secretWriteFailed, secretDeleteFailed } = copy.toasts;
    const denied = () => Promise.reject(new Error('denied'));
    const info: PlatformInfo = { runtime: 'tauri', os: 'macos', isMobile: false, supportsAcp: false, supportsKeychain: true, supportsBridgeServer: false, supportsNativeFiles: true };
    const t = askSetup({ info, adapter: { getSecret: denied, setSecret: denied, deleteSecret: denied } });
    await t.ai.settings.apiKey('openai-default');
    await t.ai.settings.apiKey('openai-default');
    expect(t.store.toasts.map((x) => x.message)).toEqual([secretReadFailed]);
    t.ai.settings.updateProvider('openai-default', { apiKey: 'sk-1' });
    await t.ai.settings.flushSecrets();
    await t.ai.settings.flushSecrets();
    expect(t.store.toasts.map((x) => x.message)).toEqual([secretReadFailed, secretWriteFailed]);
    t.ai.settings.updateProvider('openai-default', { apiKey: '' });
    await t.ai.settings.flushSecrets();
    await t.ai.settings.flushSecrets();
    expect(t.store.toasts.map((x) => x.message)).toEqual([secretReadFailed, secretWriteFailed, secretDeleteFailed]);
    vi.restoreAllMocks();
  });
});

describe('AiController: what counts as a change to the references', () => {
  it('reading outlines and page counts of attached files does not mark the board as edited', async () => {
    const t = askSetup({ files: { '/docs/notes.md': '# 第一章\n正文' } });
    t.store.markFileSaved('a', null, '/docs/a.sumink');
    let changed = 0;
    const original = t.ai.checker.referencesDidChange.bind(t.ai.checker);
    t.ai.checker.referencesDidChange = () => {
      changed += 1;
      original();
    };
    const context = (extra: object): BoardContextRecord => ({
      roots: [{ id: 'root_1', kind: 'file', name: 'notes.md', path: '/docs/notes.md' }],
      items: [{ id: 'ref_1', name: 'notes.md', kind: 'markdown', sourceKind: 'file', path: '/docs/notes.md', sha256: 'recorded', ...extra }],
    });
    const source = new AppStore({ engine: testEngine(), initialPreferences: defaultPreferences(false) });
    source.setContext(context({}));
    t.store.loadJson(source.serialize(), 'a', null, false, '/docs/a.sumink');
    await settle(12);
    const items = () => t.store.context?.items ?? [];
    // What reading a file does to its entry (`ensureLoaded`), without a PDF engine.
    const patch = (found: object) => (t.referenceStore as unknown as { patchItem(id: string, patch: object): void }).patchItem('ref_1', found);
    changed = 0;
    patch({ outline: [{ title: '第一章', page: 1 }], pageCount: 9 });
    expect(items()[0]).toMatchObject({ outline: [{ title: '第一章' }], pageCount: 9 });
    expect(t.store.fileDirty).toBe(false);
    expect(changed).toBe(0);
    // New content, another place or another file does count.
    patch({ sha256: 'edited' });
    expect(changed).toBe(1);
    expect(t.store.fileDirty).toBe(true);
    t.store.markFileSaved('a', null, '/docs/a.sumink');
    t.referenceStore.removeItem('ref_1');
    expect(changed).toBe(2);
    expect(t.store.fileDirty).toBe(true);
  });
});

describe('copyText (复制 buttons)', () => {
  function clipboardSetup(writeClipboardText: (text: string) => Promise<void>) {
    const store = new AppStore({ engine: testEngine(), initialPreferences: defaultPreferences(false) });
    const adapter: PlatformAdapter = { ...createWebAdapter({ storage: null }), writeClipboardText };
    const ai = new AiController({ store, images: new ImageCache(), storage: new MemoryKV(), renderer: fakeRenderer(), platform: adapter });
    return { store, ai };
  }

  it('writes through platform.writeClipboardText by default and confirms with a toast', async () => {
    const copied: string[] = [];
    const { store, ai } = clipboardSetup(async (text) => void copied.push(text));
    expect(await ai.copyText('\\frac{a}{b}', '已复制 LaTeX')).toBe(true);
    expect(copied).toEqual(['\\frac{a}{b}']);
    expect(store.toasts.at(-1)).toMatchObject({ message: '已复制 LaTeX', tone: 'success' });
  });

  it('reports a failed copy with an error toast instead of failing silently', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { store, ai } = clipboardSetup(() => Promise.reject(new Error('NotAllowedError')));
    expect(await ai.copyText('x^2')).toBe(false);
    expect(store.toasts.at(-1)).toMatchObject({ message: copy.toasts.copyFailed, tone: 'error' });
    vi.restoreAllMocks();
  });
});
