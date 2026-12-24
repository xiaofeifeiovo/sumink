import { afterEach, describe, expect, it, vi } from 'vitest';
import { AISettingsStore, CONFIG_KEY } from '../ai/settings';
import { baseName, isBoardFileName, normalizeSuminkFileName } from '../model/fileIO';
import { createPlatformAdapter, platform, resolvePlatformInfo, setPlatformAdapter, WEB_PLATFORM_INFO } from './index';
import { MemoryReferenceCache, sha256Hex } from './referenceCache';
import { NATIVE_DRAG_EVENTS, createTauriAdapter, internalsIpc, isTauriRuntime, type TauriIpc } from './tauriAdapter';
import {
  BEFORE_QUIT_EVENT,
  MENU_ACTIONS,
  MENU_ACTION_EVENT,
  OPEN_FILE_EVENT,
  REFERENCE_LIMITS,
  referenceKindOfName,
  type MenuAction,
  type NativeDropEvent,
  type PlatformInfoDto,
} from './types';
import { SECRET_PREFIX, createWebAdapter, detectMobileOs, execCommandCopy, type WebEnvironment } from './webAdapter';
import { folderFromRelativePaths, importWebReferenceFiles } from './webReferences';

class MemoryKV {
  map = new Map<string, string>();
  getItem(key: string) {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    this.map.set(key, value);
  }
  removeItem(key: string) {
    this.map.delete(key);
  }
}

const desktopInfo: PlatformInfoDto = { platform: 'macos', isMobile: false, supportsAcp: true, supportsKeychain: true, supportsBridgeServer: true };
const mobileInfo: PlatformInfoDto = { platform: 'android', isMobile: true, supportsAcp: false, supportsKeychain: false, supportsBridgeServer: false };

/** Scripted Tauri IPC: records every `invoke` and lets tests emit window events. */
function fakeIpc(info: PlatformInfoDto = desktopInfo, replies: Record<string, (args: any) => unknown> = {}) {
  const calls: Array<{ command: string; args: Record<string, unknown> | undefined }> = [];
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const keychain = new Map<string, string>();
  const defaults: Record<string, (args: any) => unknown> = {
    platform_info: () => info,
    keychain_get: (a) => keychain.get(a.account) ?? null,
    keychain_set: (a) => void keychain.set(a.account, a.secret),
    keychain_delete: (a) => void keychain.delete(a.account),
  };
  const ipc: TauriIpc = {
    async invoke<T>(command: string, args?: Record<string, unknown>) {
      calls.push({ command, args });
      const handler = replies[command] ?? defaults[command];
      return (handler ? handler(args ?? {}) : null) as T;
    },
    async listen<T>(event: string, handler: (payload: T) => void) {
      const set = listeners.get(event) ?? new Set();
      set.add(handler as (payload: unknown) => void);
      listeners.set(event, set);
      return () => set.delete(handler as (payload: unknown) => void);
    },
  };
  const emit = (event: string, payload: unknown) => listeners.get(event)?.forEach((h) => h(payload));
  return { ipc, calls, emit, keychain, listeners };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

afterEach(() => {
  delete (globalThis as { window?: unknown }).window;
  setPlatformAdapter(null);
  vi.restoreAllMocks();
});

describe('runtime detection', () => {
  it('uses the web adapter outside Tauri and the Tauri adapter when __TAURI_INTERNALS__ exists', async () => {
    expect(isTauriRuntime()).toBe(false);
    expect((await createPlatformAdapter().info()).runtime).toBe('web');

    const invoked: string[] = [];
    (globalThis as { window?: unknown }).window = {
      __TAURI_INTERNALS__: {
        invoke: async (command: string) => {
          invoked.push(command);
          return command === 'platform_info' ? desktopInfo : null;
        },
        transformCallback: () => 1,
      },
    };
    expect(isTauriRuntime()).toBe(true);
    const info = await createPlatformAdapter().info();
    expect(info).toEqual({
      runtime: 'tauri',
      os: 'macos',
      isMobile: false,
      supportsAcp: true,
      supportsKeychain: true,
      supportsBridgeServer: true,
      supportsNativeFiles: true,
    });
    expect(invoked).toEqual(['platform_info']);
  });

  it('setPlatformAdapter overrides detection; a failing platform_info falls back to web capabilities', async () => {
    const custom = createWebAdapter({ storage: null });
    setPlatformAdapter(custom);
    expect(platform()).toBe(custom);
    const { ipc } = fakeIpc(desktopInfo, {
      platform_info: () => {
        throw new Error('ipc down');
      },
    });
    const broken = createTauriAdapter({ ipc, fallback: custom });
    expect(await resolvePlatformInfo(broken)).toEqual(WEB_PLATFORM_INFO);
  });

  it('internalsIpc speaks the Tauri v2 invoke / event-plugin protocol', async () => {
    const invokes: Array<[string, unknown]> = [];
    const callbacks: Array<(message: unknown) => void> = [];
    const unregistered: Array<[string, number]> = [];
    (globalThis as { window?: unknown }).window = {
      __TAURI_INTERNALS__: {
        invoke: async (command: string, args: unknown) => {
          invokes.push([command, args]);
          return command === 'plugin:event|listen' ? 7 : 'ok';
        },
        transformCallback: (cb: (message: unknown) => void) => callbacks.push(cb) - 1,
      },
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: (event: string, id: number) => unregistered.push([event, id]) },
    };
    const ipc = internalsIpc();
    expect(await ipc.invoke('keychain_get', { account: 'provider:x' })).toBe('ok');
    const payloads: unknown[] = [];
    const off = await ipc.listen(MENU_ACTION_EVENT, (p) => payloads.push(p));
    expect(invokes[1]).toEqual(['plugin:event|listen', { event: MENU_ACTION_EVENT, target: { kind: 'Any' }, handler: 0 }]);
    callbacks[0]({ event: MENU_ACTION_EVENT, id: 7, payload: { action: 'save' } });
    expect(payloads).toEqual([{ action: 'save' }]);
    off();
    expect(unregistered).toEqual([[MENU_ACTION_EVENT, 7]]);
    expect(invokes.at(-1)).toEqual(['plugin:event|unlisten', { event: MENU_ACTION_EVENT, eventId: 7 }]);
  });
});

describe('Tauri adapter IPC payloads (STAGE3_CONTRACT §4)', () => {
  it('sends the contract command names and argument shapes', async () => {
    const { ipc, calls } = fakeIpc(desktopInfo, {
      openai_http_request: () => ({ status: 200, contentType: 'application/json', body: '{}' }),
      acp_presets: () => [],
      acp_send: () => 'text',
      acp_conversation_open: () => 'conv',
      bridge_start: () => ({ running: true, lanUrls: [], lanEnabled: false, token: 't' }),
      file_save_text: (a) => ({ path: '/tmp/' + a.suggestedName, name: a.suggestedName }),
      file_save_bytes: (a) => ({ path: '/tmp/' + a.suggestedName, name: a.suggestedName }),
      export_pdf_native: () => [37, 80, 68, 70],
      take_pending_open_files: () => ['/a/b.sumink'],
    });
    const adapter = createTauriAdapter({ ipc, fallback: createWebAdapter({ storage: null }) });
    await adapter.openAiRequest({ baseUrl: 'https://api.test/v1', path: 'models', method: 'GET', apiKey: 'k' });
    await adapter.acpSend({ command: 'agy', arguments: 'acp', model: 'm', thoughtLevel: '', parts: [] });
    await adapter.acpConversationOpen({ command: 'agy', arguments: 'acp', model: 'm', thoughtLevel: 'low' });
    await adapter.acpConversationSend({ conversationId: 'conv', parts: [{ type: 'text', text: 'x' }] });
    await adapter.acpConversationClose('conv');
    await adapter.acpPrune([{ command: 'agy', arguments: 'acp' }]);
    await adapter.bridgeStart({ port: 18420, lan: true, token: null });
    const saved = await adapter.saveBoardFile({ path: '/docs/a.sumink', suggestedName: 'a', content: '{}', saveAs: false });
    await adapter.saveBoardFile({ path: '/docs/a.sumink', suggestedName: 'a', content: '{}', saveAs: true });
    await adapter.saveBinaryFile({ suggestedName: 'a.png', filterName: 'PNG', extensions: ['png'], bytes: new Uint8Array([1, 2]), mimeType: 'image/png' });
    const pdf = await adapter.exportPdfNative('{"version":2}', { title: 'A' });
    expect(Array.from(pdf!)).toEqual([37, 80, 68, 70]);
    expect(await adapter.takePendingOpenFiles()).toEqual(['/a/b.sumink']);
    expect(saved).toEqual({ path: '/tmp/a.sumink', name: 'a.sumink' });

    const byCommand = (name: string) => calls.filter((c) => c.command === name).map((c) => c.args);
    expect(byCommand('openai_http_request')).toEqual([{ request: { baseUrl: 'https://api.test/v1', path: 'models', method: 'GET', apiKey: 'k' } }]);
    expect(byCommand('acp_send')[0]).toEqual({ request: { command: 'agy', arguments: 'acp', model: 'm', thoughtLevel: '', parts: [] } });
    expect(byCommand('acp_conversation_send')[0]).toEqual({ request: { conversationId: 'conv', parts: [{ type: 'text', text: 'x' }] } });
    expect(byCommand('acp_conversation_close')[0]).toEqual({ conversationId: 'conv' });
    expect(byCommand('acp_prune')[0]).toEqual({ active: [{ command: 'agy', arguments: 'acp' }] });
    expect(byCommand('bridge_start')[0]).toEqual({ request: { port: 18420, lan: true, token: null } });
    expect(byCommand('file_save_text')).toEqual([
      { path: '/docs/a.sumink', suggestedName: 'a.sumink', filterName: 'Sumink', extensions: ['sumink'], content: '{}' },
      { path: null, suggestedName: 'a.sumink', filterName: 'Sumink', extensions: ['sumink'], content: '{}' },
    ]);
    expect(byCommand('file_save_bytes')[0]).toEqual({ suggestedName: 'a.png', filterName: 'PNG', extensions: ['png'], bytes: [1, 2] });
    expect(byCommand('export_pdf_native')[0]).toEqual({ boardJson: '{"version":2}', options: { title: 'A' } });
  });

  it('dispatches menu and open-file events, ignoring malformed payloads, and unsubscribes', async () => {
    const { ipc, emit, listeners } = fakeIpc();
    const adapter = createTauriAdapter({ ipc, fallback: createWebAdapter({ storage: null }) });
    const actions: MenuAction[] = [];
    const opened: string[] = [];
    const off = adapter.subscribeEvents({ menuAction: (a) => actions.push(a), openFile: (p) => opened.push(p) });
    await flush();
    expect(OPEN_FILE_EVENT).toBe('sumink://open-file');
    expect(MENU_ACTION_EVENT).toBe('sumink://menu-action');
    emit(MENU_ACTION_EVENT, { action: 'export-pdf' });
    emit(MENU_ACTION_EVENT, { action: 'rm -rf' });
    emit(MENU_ACTION_EVENT, null);
    emit(OPEN_FILE_EVENT, { path: '/Users/me/notes.sumink' });
    emit(OPEN_FILE_EVENT, { path: '/Users/me/legacy.inkboard' });
    emit(OPEN_FILE_EVENT, { path: 42 });
    expect(actions).toEqual(['export-pdf']);
    expect(opened).toEqual(['/Users/me/notes.sumink', '/Users/me/legacy.inkboard']);
    off();
    expect([...listeners.values()].every((s) => s.size === 0)).toBe(true);
    emit(MENU_ACTION_EVENT, { action: 'save' });
    expect(actions).toEqual(['export-pdf']);
  });

  it('sends requestId beside `request`, and cancels by it', async () => {
    const { ipc, calls } = fakeIpc();
    const adapter = createTauriAdapter({ ipc, fallback: createWebAdapter({ storage: null }) });
    const openAi = { baseUrl: 'https://api.test/v1', path: 'models', method: 'GET' as const };
    const target = { command: 'agy', arguments: 'acp' };
    const open = { ...target, model: 'm', thoughtLevel: '' };
    await adapter.openAiRequest(openAi, undefined, 'r1');
    await adapter.acpCatalog(target, 'r2');
    await adapter.acpSend({ ...open, parts: [] }, 'r3');
    await adapter.acpConversationOpen(open, 'r4');
    await adapter.acpConversationSend({ conversationId: 'c', parts: [] }, 'r5');
    await adapter.openAiCancel('r1');
    await adapter.acpCancel('r3');
    expect(calls).toEqual([
      { command: 'openai_http_request', args: { request: openAi, requestId: 'r1' } },
      { command: 'acp_catalog', args: { request: target, requestId: 'r2' } },
      { command: 'acp_send', args: { request: { ...open, parts: [] }, requestId: 'r3' } },
      { command: 'acp_conversation_open', args: { request: open, requestId: 'r4' } },
      { command: 'acp_conversation_send', args: { request: { conversationId: 'c', parts: [] }, requestId: 'r5' } },
      { command: 'openai_cancel', args: { requestId: 'r1' } },
      { command: 'acp_cancel', args: { requestId: 'r3' } },
    ]);
    const web = createWebAdapter({ storage: null });
    await expect(Promise.all([web.openAiCancel('x'), web.acpCancel('x'), web.confirmQuitReady()])).resolves.toBeDefined();
  });

  it('passes what the sibling Markdown may and may not replace', async () => {
    const { ipc, calls } = fakeIpc(desktopInfo, { file_save_sibling_markdown: () => ({ path: '/w/a（转写）.md', name: 'a（转写）.md', sha256: 'abc' }) });
    const adapter = createTauriAdapter({ ipc, fallback: createWebAdapter({ storage: null }) });
    const options = { avoidPaths: ['/w/a.md'], previousPath: '/w/old.md', previousSha256: 'old' };
    expect(await adapter.saveSiblingMarkdown('/w/a.sumink', '# A', options)).toEqual({ path: '/w/a（转写）.md', name: 'a（转写）.md', sha256: 'abc' });
    expect(calls.at(-1)).toEqual({ command: 'file_save_sibling_markdown', args: { boardPath: '/w/a.sumink', content: '# A', ...options, overwrite: false } });
  });

  it('listens for before-quit, and asks for launch files only once every listener is registered', async () => {
    const { ipc, emit, calls } = fakeIpc(desktopInfo, { take_pending_open_files: () => ['/a.sumink'] });
    const listen = ipc.listen.bind(ipc);
    const registering: Array<() => void> = [];
    const registered: string[] = [];
    ipc.listen = async (event, handler) => {
      await new Promise<void>((resolve) => registering.push(resolve));
      registered.push(event);
      return listen(event, handler);
    };
    const adapter = createTauriAdapter({ ipc, fallback: createWebAdapter({ storage: null }) });
    let quits = 0;
    adapter.subscribeEvents({ openFile: () => undefined, menuAction: () => undefined, beforeQuit: () => (quits += 1) });
    const pending = adapter.takePendingOpenFiles();
    await flush();
    expect(calls.some((c) => c.command === 'take_pending_open_files')).toBe(false);
    registering.forEach((resolve) => resolve());
    expect(await pending).toEqual(['/a.sumink']);
    expect(registered).toContain(BEFORE_QUIT_EVENT);
    emit(BEFORE_QUIT_EVENT, null);
    expect(quits).toBe(1);
    await adapter.confirmQuitReady();
    expect(calls.at(-1)?.command).toBe('confirm_quit_ready');
  });

  it('a listener that cannot be registered never blocks the launch files', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { ipc } = fakeIpc(desktopInfo, { take_pending_open_files: () => [] });
    ipc.listen = () => Promise.reject(new Error('denied'));
    const adapter = createTauriAdapter({ ipc, fallback: createWebAdapter({ storage: null }) });
    adapter.subscribeEvents({ beforeQuit: () => undefined });
    expect(await adapter.takePendingOpenFiles()).toEqual([]);
  });

  it('mobile shells fall back to the web adapter for dialogs and secrets', async () => {
    const { ipc, calls } = fakeIpc(mobileInfo);
    const storage = new MemoryKV();
    const downloads: string[] = [];
    const fallback = createWebAdapter({ storage, env: { userAgent: 'Android', maxTouchPoints: 5 }, download: (_b, n) => downloads.push(n) });
    const adapter = createTauriAdapter({ ipc, fallback });
    const info = await adapter.info();
    expect(info).toMatchObject({ runtime: 'tauri', os: 'android', isMobile: true, supportsNativeFiles: false, supportsKeychain: false });
    expect(SECRET_PREFIX).toBe('sumink.secret.');
    await adapter.setSecret('provider:x', 's');
    expect(storage.getItem(SECRET_PREFIX + 'provider:x')).toBe('s');
    await adapter.saveBinaryFile({ suggestedName: 'a.pdf', filterName: 'PDF', extensions: ['pdf'], bytes: new Uint8Array([1]), mimeType: 'application/pdf' });
    expect(downloads).toEqual(['a.pdf']);
    expect(calls.map((c) => c.command)).toEqual(['platform_info']);
  });

  it('keeps .inkboard compatibility on open/in-place save and normalizes new saves to .sumink', async () => {
    expect(baseName('notes.sumink')).toBe('notes');
    expect(baseName('notes.inkboard')).toBe('notes');
    expect(baseName('NOTES.INKBOARD')).toBe('NOTES');
    expect(isBoardFileName('notes.sumink')).toBe(true);
    expect(isBoardFileName('notes.inkboard')).toBe(true);
    expect(isBoardFileName('notes.png')).toBe(false);
    expect(normalizeSuminkFileName('notes')).toBe('notes.sumink');
    expect(normalizeSuminkFileName('notes.sumink')).toBe('notes.sumink');
    expect(normalizeSuminkFileName('notes.SUMINK')).toBe('notes.SUMINK');
    expect(normalizeSuminkFileName('notes.inkboard')).toBe('notes.sumink');
    expect(normalizeSuminkFileName('notes.INKBOARD')).toBe('notes.sumink');

    const { ipc, calls } = fakeIpc(desktopInfo, {
      file_save_text: (a) => ({ path: a.path ?? '/tmp/' + a.suggestedName, name: a.suggestedName }),
    });
    const downloads: string[] = [];
    const web = createWebAdapter({ storage: null, env: { userAgent: 'Windows NT 10.0', maxTouchPoints: 0 }, download: (_b, n) => downloads.push(n) });
    const tauri = createTauriAdapter({ ipc, fallback: web });

    await tauri.saveBoardFile({ path: '/docs/old.inkboard', suggestedName: 'old.inkboard', content: '{}', saveAs: false });
    await tauri.saveBoardFile({ path: '/docs/old.inkboard', suggestedName: 'old.inkboard', content: '{}', saveAs: true });
    expect(calls.filter((c) => c.command === 'file_save_text').map((c) => c.args)).toEqual([
      { path: '/docs/old.inkboard', suggestedName: 'old.sumink', filterName: 'Sumink', extensions: ['sumink'], content: '{}' },
      { path: null, suggestedName: 'old.sumink', filterName: 'Sumink', extensions: ['sumink'], content: '{}' },
    ]);

    await web.saveBoardFile({ suggestedName: 'old.inkboard', content: '{}', saveAs: false });
    await web.saveBoardFile({ suggestedName: 'fresh', content: '{}', saveAs: false });
    expect(downloads).toEqual(['old.sumink', 'fresh.sumink']);
  });
});

describe('API keys on the desktop live only in the keychain', () => {
  it('writes keys to the keychain and never to localStorage', async () => {
    const { ipc, keychain } = fakeIpc();
    const adapter = createTauriAdapter({ ipc, fallback: createWebAdapter({ storage: null }) });
    const storage = new MemoryKV();
    const store = new AISettingsStore(storage, { formulaPrompt: 'F', documentPrompt: 'D' }, { keychain: adapter, acpPresets: true, secretWriteDelay: 0 });
    const added = store.addProvider('openAI');
    store.updateProvider(added.id, { baseUrl: 'https://api.test/v1', apiKey: 'sk-secret-1' });
    store.updateProvider('openai-default', { apiKey: 'sk-secret-0' });
    await store.flushSecrets();

    expect(keychain.get(`provider:${added.id}`)).toBe('sk-secret-1');
    expect(keychain.get('provider:openai-default')).toBe('sk-secret-0');
    const saved = storage.getItem(CONFIG_KEY)!;
    expect(saved).not.toContain('sk-secret');
    expect(JSON.parse(saved).providers.every((p: Record<string, unknown>) => !('apiKey' in p))).toBe(true);
    // The built-in ACP presets are listed on the desktop.
    expect(store.settings.providers.filter((p) => p.kind === 'acp').map((p) => p.id)).toEqual(['acp.antigravity', 'acp.claude-code', 'acp.codex']);

    // Clearing a key deletes it; removing a service deletes its key.
    store.updateProvider('openai-default', { apiKey: '' });
    store.removeProvider(added.id);
    await store.flushSecrets();
    expect(keychain.size).toBe(0);
  });

  it('loads keys lazily and migrates a Stage 2 plaintext key on first desktop run', async () => {
    const { ipc, keychain, calls } = fakeIpc();
    const adapter = createTauriAdapter({ ipc, fallback: createWebAdapter({ storage: null }) });
    const storage = new MemoryKV();
    storage.setItem(
      CONFIG_KEY,
      JSON.stringify({ version: 2, providers: [{ id: 'openai-default', name: 'OpenAI', baseUrl: 'https://api.test/v1', apiKey: 'sk-legacy', corsProxy: '' }] }),
    );
    const store = new AISettingsStore(storage, { formulaPrompt: 'F', documentPrompt: 'D' }, { keychain: adapter, secretWriteDelay: 0 });
    await store.flushSecrets();
    expect(keychain.get('provider:openai-default')).toBe('sk-legacy');
    expect(storage.getItem(CONFIG_KEY)).not.toContain('sk-legacy');

    // A fresh run: nothing in memory until the key is needed, then one keychain read.
    const second = new AISettingsStore(storage, { formulaPrompt: 'F', documentPrompt: 'D' }, { keychain: adapter });
    expect(second.settings.providers[0].apiKey).toBe('');
    expect(second.isApiKeyLoaded('openai-default')).toBe(false);
    const before = calls.filter((c) => c.command === 'keychain_get').length;
    expect(await second.apiKey('openai-default')).toBe('sk-legacy');
    expect(await second.apiKey('openai-default')).toBe('sk-legacy');
    expect(calls.filter((c) => c.command === 'keychain_get').length - before).toBe(1);
    expect(second.settings.providers[0].apiKey).toBe('sk-legacy');
  });

  it('browsers keep the Stage 2 behaviour (key in the saved JSON)', () => {
    const storage = new MemoryKV();
    const store = new AISettingsStore(storage, { formulaPrompt: 'F', documentPrompt: 'D' });
    store.updateProvider('openai-default', { apiKey: 'sk-web' });
    expect(JSON.parse(storage.getItem(CONFIG_KEY)!).providers[0].apiKey).toBe('sk-web');
    expect(store.usesKeychain).toBe(false);
  });
});

describe('web adapter: Web Share fallback', () => {
  const ipadEnv = (share: WebEnvironment['share'], canShare: WebEnvironment['canShare'] = () => true): WebEnvironment => ({
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15',
    maxTouchPoints: 5,
    share,
    canShare,
  });
  const png = { suggestedName: 'board.png', filterName: 'PNG', extensions: ['png'], bytes: new Uint8Array([137, 80]), mimeType: 'image/png' };

  it('detects iPadOS, iPhone and Android', () => {
    expect(detectMobileOs({ userAgent: 'Macintosh', maxTouchPoints: 5 })).toBe('ios');
    expect(detectMobileOs({ userAgent: 'Macintosh', maxTouchPoints: 0 })).toBeNull();
    expect(detectMobileOs({ userAgent: 'iPhone', maxTouchPoints: 5 })).toBe('ios');
    expect(detectMobileOs({ userAgent: 'Linux; Android 15', maxTouchPoints: 5 })).toBe('android');
  });

  it('shares files on mobile instead of downloading', async () => {
    const shared: File[][] = [];
    const downloads: string[] = [];
    const adapter = createWebAdapter({ storage: null, env: ipadEnv(async (data) => void shared.push(data.files ?? [])), download: (_b, n) => downloads.push(n) });
    expect((await adapter.info()).isMobile).toBe(true);
    expect(await adapter.saveBinaryFile(png)).toEqual({ path: '', name: 'board.png' });
    expect(shared[0][0].name).toBe('board.png');
    expect(shared[0][0].type).toBe('image/png');
    expect(downloads).toEqual([]);
    await adapter.saveTextFile({ suggestedName: 'notes.md', filterName: 'Markdown', extensions: ['md'], content: '# Hi', mimeType: 'text/markdown' });
    expect(await shared[1][0].text()).toBe('# Hi');
  });

  it('falls back to a download when sharing is cancelled, refused or unsupported', async () => {
    const downloads: string[] = [];
    const download = (_b: Blob, n: string) => void downloads.push(n);
    const cancelled = createWebAdapter({
      storage: null,
      env: ipadEnv(async () => {
        throw new DOMException('Share canceled', 'AbortError');
      }),
      download,
    });
    await cancelled.saveBinaryFile(png);
    const cannot = createWebAdapter({ storage: null, env: ipadEnv(async () => undefined, () => false), download });
    await cannot.saveBinaryFile({ ...png, suggestedName: 'b.png' });
    const desktop = createWebAdapter({ storage: null, env: { userAgent: 'Windows NT 10.0', maxTouchPoints: 0, share: async () => undefined, canShare: () => true }, download });
    await desktop.saveBinaryFile({ ...png, suggestedName: 'c.png' });
    expect(downloads).toEqual(['board.png', 'b.png', 'c.png']);
  });

  it('keeps secrets in localStorage and reports ACP / Bridge server as unsupported', async () => {
    const storage = new MemoryKV();
    const adapter = createWebAdapter({ storage, env: { userAgent: '', maxTouchPoints: 0 } });
    await adapter.setSecret('provider:a', 'k');
    expect(await adapter.getSecret('provider:a')).toBe('k');
    await adapter.deleteSecret('provider:a');
    expect(await adapter.getSecret('provider:a')).toBeNull();
    expect(await adapter.acpPresets()).toEqual([]);
    await expect(adapter.acpSend({ command: 'agy', arguments: '', model: 'm', thoughtLevel: '', parts: [] })).rejects.toMatchObject({ name: 'PlatformUnsupportedError' });
    expect(await adapter.bridgeStatus()).toEqual({ running: false, lanUrls: [], lanEnabled: false });
    expect(await adapter.exportPdfNative('{}')).toBeNull();
  });

  it('openAiRequest returns the contract envelope for direct fetches', async () => {
    const seen: Array<[string, RequestInit | undefined]> = [];
    const adapter = createWebAdapter({
      storage: null,
      fetchFn: async (url, init) => {
        seen.push([url, init]);
        return new Response('{"error":"nope"}', { status: 429, headers: { 'content-type': 'application/json' } });
      },
    });
    const reply = await adapter.openAiRequest({ baseUrl: 'https://api.test/v1/', path: '/chat/completions', method: 'POST', apiKey: 'k', body: { a: 1 } });
    expect(reply).toEqual({ status: 429, contentType: 'application/json', body: '{"error":"nope"}' });
    expect(seen[0][0]).toBe('https://api.test/v1/chat/completions');
    expect((seen[0][1]?.headers as Record<string, string>).Authorization).toBe('Bearer k');
  });
});

describe('reference material: Tauri IPC payloads', () => {
  const scan = { files: [{ path: '/r/a.pdf', name: 'a.pdf', kind: 'pdf', size: 3, sha256: 'h' }], truncated: false, skippedCount: 0, skipped: [] };

  it('sends the reference / sandbox / path command names and argument shapes', async () => {
    const { ipc, calls } = fakeIpc(desktopInfo, {
      pick_reference_files: () => scan,
      pick_reference_folder: () => ({ path: '/r', name: 'r' }),
      scan_reference_sources: () => scan,
      read_reference_bytes: () => new Uint8Array([7, 8]).buffer,
      create_board_file: (a) => ({ path: `${a.suggestedDir}/${a.suggestedName}`, name: a.suggestedName }),
      prepare_acp_sandbox: () => ({ sandboxDir: '/tmp/Sumink-ACP/docs/abc/ref', files: [], skipped: [], totalBytes: 0 }),
      compute_relative_path: () => 'papers/a.pdf',
      resolve_reference_path: () => null,
    });
    const adapter = createTauriAdapter({ ipc, fallback: createWebAdapter({ storage: null }) });
    expect(await adapter.pickReferenceFiles()).toEqual(scan);
    expect(await adapter.pickReferenceFolder()).toEqual({ path: '/r', name: 'r' });
    await adapter.scanReferenceSources(['/r', '/x.md']);
    expect(Array.from(await adapter.readReferenceBytes({ path: '/r/a.pdf', sha256: 'h' }, 1024))).toEqual([7, 8]);
    expect(await adapter.createBoardFile({ suggestedDir: '/r', suggestedName: 'a.pdf', content: '{}' })).toEqual({ path: '/r/a.pdf', name: 'a.pdf' });
    const entries = [{ refId: 'ref_1', sourcePath: '/r/a.pdf', relativePath: 'a.pdf' }];
    expect((await adapter.prepareAcpSandbox('abc', entries)).sandboxDir).toBe('/tmp/Sumink-ACP/docs/abc/ref');
    await adapter.cleanupAcpSandbox('abc');
    expect(await adapter.computeRelativePath('/r/b.sumink', '/r/papers/a.pdf')).toBe('papers/a.pdf');
    expect(await adapter.resolveReferencePath('/r/b.sumink', 'papers/a.pdf', null)).toBeNull();
    await adapter.revealInFolder('/r/a.pdf');
    await adapter.setMenuItemEnabled('formula', false);

    const byCommand = (name: string) => calls.filter((c) => c.command === name).map((c) => c.args);
    expect(byCommand('scan_reference_sources')).toEqual([{ roots: ['/r', '/x.md'] }]);
    expect(byCommand('read_reference_bytes')).toEqual([{ path: '/r/a.pdf', maxBytes: 1024 }]);
    expect(byCommand('create_board_file')).toEqual([{ suggestedDir: '/r', suggestedName: 'a.pdf', content: '{}' }]);
    expect(byCommand('prepare_acp_sandbox')).toEqual([{ docHash: 'abc', entries }]);
    expect(byCommand('cleanup_acp_sandbox')).toEqual([{ docHash: 'abc' }]);
    expect(byCommand('compute_relative_path')).toEqual([{ boardPath: '/r/b.sumink', targetPath: '/r/papers/a.pdf' }]);
    expect(byCommand('resolve_reference_path')).toEqual([{ boardPath: '/r/b.sumink', relPath: 'papers/a.pdf', absPath: null }]);
    expect(byCommand('reveal_in_folder')).toEqual([{ path: '/r/a.pdf' }]);
    expect(byCommand('menu_set_enabled')).toEqual([{ action: 'formula', enabled: false }]);
  });

  it('reads natively dropped pictures through read_image_bytes', async () => {
    const { ipc, calls } = fakeIpc(desktopInfo, {
      read_image_bytes: (a) => (a.maxBytes === null ? new Uint8Array([0x89, 0x50]).buffer : [1, 2, 3]),
    });
    const adapter = createTauriAdapter({ ipc, fallback: createWebAdapter({ storage: null }) });
    expect(Array.from(await adapter.readImageBytes('/r/a.png'))).toEqual([0x89, 0x50]);
    expect(Array.from(await adapter.readImageBytes('/r/b.jpg', 2048))).toEqual([1, 2, 3]);
    expect(calls.filter((c) => c.command === 'read_image_bytes').map((c) => c.args)).toEqual([
      { path: '/r/a.png', maxBytes: null },
      { path: '/r/b.jpg', maxBytes: 2048 },
    ]);
    // Browsers have no file paths.
    await expect(createWebAdapter({ storage: null }).readImageBytes('/r/a.png')).rejects.toMatchObject({ name: 'PlatformUnsupportedError' });
  });

  it('tolerates a JSON byte array from read_reference_bytes and reads path-less refs from the browser cache', async () => {
    const cache = new MemoryReferenceCache();
    await cache.put({ sha256: 'cached', name: 'n.md', kind: 'markdown', size: 2, bytes: new Uint8Array([1, 2]), storedAt: 0 });
    const { ipc, calls } = fakeIpc(desktopInfo, { read_reference_bytes: () => [5, 6, 7] });
    const adapter = createTauriAdapter({ ipc, fallback: createWebAdapter({ storage: null, referenceCache: cache }) });
    expect(Array.from(await adapter.readReferenceBytes({ path: '/a.txt' }))).toEqual([5, 6, 7]);
    expect(Array.from(await adapter.readReferenceBytes({ path: '', sha256: 'cached' }))).toEqual([1, 2]);
    expect(calls.filter((c) => c.command === 'read_reference_bytes')).toHaveLength(1);
  });

  it('mobile shells pick and create files through the browser path', async () => {
    const { ipc, calls } = fakeIpc(mobileInfo);
    const picked = new File(['# hi'], 'm.md');
    const downloads: string[] = [];
    const fallback = createWebAdapter({
      storage: null,
      env: { userAgent: 'Windows NT 10.0', maxTouchPoints: 0 },
      download: (_b, n) => downloads.push(n),
      referenceCache: new MemoryReferenceCache(),
      referencePickers: { pickFiles: async () => [picked], pickFolder: async () => null },
    });
    const adapter = createTauriAdapter({ ipc, fallback });
    const result = await adapter.pickReferenceFiles();
    expect(result.files.map((f) => [f.name, f.kind, f.path])).toEqual([['m.md', 'markdown', '']]);
    expect(await adapter.pickReferenceFolder()).toBeNull();
    await adapter.createBoardFile({ suggestedName: 'paper.pdf', content: '{}' });
    expect(downloads).toEqual(['paper.sumink']);
    expect(calls.map((c) => c.command)).toEqual(['platform_info']);
  });

  it('maps native drag-and-drop events to CSS pixels and unsubscribes', async () => {
    // Only WebView2 (Windows) reports device pixels.
    const { ipc, emit, listeners } = fakeIpc({ ...desktopInfo, platform: 'windows' });
    const adapter = createTauriAdapter({ ipc, fallback: createWebAdapter({ storage: null }), devicePixelRatio: () => 2 });
    const events: NativeDropEvent[] = [];
    const off = adapter.subscribeNativeDrop((e) => events.push(e));
    await flush();
    emit(NATIVE_DRAG_EVENTS.enter, { paths: ['/a.pdf', 3], position: { x: 200, y: 100 } });
    emit(NATIVE_DRAG_EVENTS.over, { position: { x: 'bad', y: 50 } });
    emit(NATIVE_DRAG_EVENTS.drop, { paths: ['/a.pdf', '/folder'], position: { x: 20, y: 40 } });
    emit(NATIVE_DRAG_EVENTS.leave, null);
    expect(events).toEqual([
      { type: 'enter', paths: ['/a.pdf'], position: { x: 100, y: 50 } },
      { type: 'over', position: { x: 0, y: 25 } },
      { type: 'drop', paths: ['/a.pdf', '/folder'], position: { x: 10, y: 20 } },
      { type: 'leave' },
    ]);
    off();
    expect([...listeners.values()].every((set) => set.size === 0)).toBe(true);
    emit(NATIVE_DRAG_EVENTS.drop, { paths: ['/late.pdf'], position: { x: 0, y: 0 } });
    expect(events).toHaveLength(4);
    // Browsers: a no-op subscription.
    expect(typeof createWebAdapter({ storage: null }).subscribeNativeDrop(() => undefined)).toBe('function');
  });

  it.each(['macos', 'linux'] as const)('keeps drag positions as they are on %s: wry already reports logical pixels', async (os) => {
    const { ipc, emit } = fakeIpc({ ...desktopInfo, platform: os });
    const adapter = createTauriAdapter({ ipc, fallback: createWebAdapter({ storage: null }), devicePixelRatio: () => 2 });
    const events: NativeDropEvent[] = [];
    adapter.subscribeNativeDrop((e) => events.push(e));
    await flush();
    emit(NATIVE_DRAG_EVENTS.enter, { paths: ['/a.png'], position: { x: 200, y: 100 } });
    emit(NATIVE_DRAG_EVENTS.drop, { paths: ['/a.png'], position: { x: 640, y: 360 } });
    expect(events).toEqual([
      { type: 'enter', paths: ['/a.png'], position: { x: 200, y: 100 } },
      { type: 'drop', paths: ['/a.png'], position: { x: 640, y: 360 } },
    ]);
  });

  it('a drop subscription cancelled before the platform is known listens to nothing', async () => {
    const { ipc, listeners } = fakeIpc();
    const adapter = createTauriAdapter({ ipc, fallback: createWebAdapter({ storage: null }) });
    adapter.subscribeNativeDrop(() => undefined)();
    await flush();
    expect([...listeners.values()].every((set) => set.size === 0)).toBe(true);
  });

  it('lists the reference menu actions', () => {
    for (const action of ['new-in-folder', 'new-from-reference', 'toggle-reference-panel', 'ask-selection', 'ask-history'] as MenuAction[]) {
      expect(MENU_ACTIONS).toContain(action);
    }
  });
});

describe('reference material: browser import', () => {
  const file = (name: string, text: string, size?: number) => {
    const f = new File([text], name);
    if (size !== undefined) Object.defineProperty(f, 'size', { value: size });
    return f;
  };

  it('classifies reference extensions', () => {
    expect(['a.pdf', 'b.MD', 'c.markdown', 'd.txt', 'e.tex', 'f.docx', 'noext'].map(referenceKindOfName)).toEqual(['pdf', 'markdown', 'markdown', 'text', 'text', null, null]);
  });

  it('hashes, caches and limits picked files (depth, size, count, duplicates, hidden folders)', async () => {
    const cache = new MemoryReferenceCache();
    const candidates = [
      { file: file('a.md', 'A'), relativePath: 'a.md' },
      { file: file('dup.md', 'A'), relativePath: 'z/dup.md' },
      { file: file('deep.md', 'D'), relativePath: '1/2/3/4/deep.md' },
      { file: file('big.pdf', 'x', REFERENCE_LIMITS.maxFileBytes + 1), relativePath: 'big.pdf' },
      { file: file('secret.md', 'S'), relativePath: '.git/secret.md' },
      { file: file('skip.docx', 'W'), relativePath: 'skip.docx' },
      { file: file('ok.txt', 'T'), relativePath: '1/2/3/ok.txt' },
    ];
    const result = await importWebReferenceFiles(candidates, cache, { preSkipped: ['too/deep'], now: () => 42 });
    expect(result.files.map((f) => [f.relativePath, f.kind, f.path, f.rootPath])).toEqual([
      ['1/2/3/ok.txt', 'text', '', ''],
      ['a.md', 'markdown', '', ''],
    ]);
    expect(result.skipped).toEqual(['too/deep', '1/2/3/4/deep.md', 'big.pdf']);
    expect(result.skippedCount).toBe(3);
    expect(result.truncated).toBe(false);
    const sha = await sha256Hex(new TextEncoder().encode('A'));
    expect(result.files[1].sha256).toBe(sha);
    expect((await cache.get(sha))?.storedAt).toBe(42);
    expect(cache.entries.size).toBe(2);
  });

  it(`stops at ${REFERENCE_LIMITS.maxFiles} files and reports truncation`, async () => {
    const many = Array.from({ length: REFERENCE_LIMITS.maxFiles + 2 }, (_, i) => ({ file: file(`f${String(i).padStart(2, '0')}.md`, `n${i}`) }));
    const result = await importWebReferenceFiles(many, new MemoryReferenceCache());
    expect(result.files).toHaveLength(REFERENCE_LIMITS.maxFiles);
    expect(result.truncated).toBe(true);
    expect(result.skippedCount).toBe(2);
  });

  it('groups webkitdirectory files under their root and reads bytes back by SHA-256', async () => {
    const a = file('a.md', '# A');
    Object.defineProperty(a, 'webkitRelativePath', { value: '课程/笔记/a.md' });
    expect(folderFromRelativePaths([a])).toEqual({ name: '课程', files: [{ file: a, relativePath: '笔记/a.md' }], skipped: [] });

    const cache = new MemoryReferenceCache();
    const adapter = createWebAdapter({
      storage: null,
      referenceCache: cache,
      referencePickers: { pickFiles: async () => [], pickFolder: async () => ({ name: '课程', files: [{ file: a, relativePath: '笔记/a.md' }], skipped: [] }) },
    });
    const folder = await adapter.pickReferenceFolder();
    expect(folder?.name).toBe('课程');
    expect(folder?.path).toBe('');
    const dto = folder!.scan!.files[0];
    expect(new TextDecoder().decode(await adapter.readReferenceBytes({ sha256: dto.sha256 }))).toBe('# A');
    await expect(adapter.readReferenceBytes({ sha256: 'unknown' })).rejects.toThrow('本机没有这份参考资料的副本');
    await expect(adapter.readReferenceBytes({ sha256: dto.sha256 }, 1)).rejects.toThrow('超过大小上限');
    expect((await adapter.pickReferenceFiles()).files).toEqual([]);
    // Browsers have no paths: scanning / sandboxes are unsupported, path helpers answer null.
    await expect(adapter.scanReferenceSources(['/x'])).rejects.toMatchObject({ name: 'PlatformUnsupportedError' });
    await expect(adapter.prepareAcpSandbox('abc', [])).rejects.toMatchObject({ name: 'PlatformUnsupportedError' });
    await adapter.cleanupAcpSandbox('abc');
    expect(await adapter.computeRelativePath('/a/b.sumink', '/a/c.pdf')).toBeNull();
    expect(await adapter.resolveReferencePath('/a/b.sumink', 'c.pdf', '/a/c.pdf')).toBeNull();
  });
});

describe('clipboard (复制 buttons)', () => {
  const desktopEnv: WebEnvironment = { userAgent: 'Mozilla/5.0 (Macintosh)', maxTouchPoints: 0 };

  it('Tauri writes through the native clipboard_write_text command', async () => {
    const webCopies: string[] = [];
    const web = { ...createWebAdapter({ storage: null, env: { ...desktopEnv, clipboardWriteText: async (t) => void webCopies.push(t) } }) };
    const { ipc, calls } = fakeIpc(desktopInfo, { clipboard_write_text: () => null });
    const adapter = createTauriAdapter({ ipc, fallback: web });
    await adapter.writeClipboardText('\\frac{a}{b}');
    expect(calls).toEqual([{ command: 'clipboard_write_text', args: { text: '\\frac{a}{b}' } }]);
    expect(webCopies).toEqual([]);
  });

  it('Tauri falls back to the webview clipboard when the native command fails', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const webCopies: string[] = [];
    const web = createWebAdapter({ storage: null, env: { ...desktopEnv, clipboardWriteText: async (t) => void webCopies.push(t) } });
    const { ipc } = fakeIpc(desktopInfo, {
      clipboard_write_text: () => {
        throw new Error('plugin missing');
      },
    });
    await createTauriAdapter({ ipc, fallback: web }).writeClipboardText('$x^2$');
    expect(webCopies).toEqual(['$x^2$']);

    // Both fail → the caller sees the rejection (and can show 「复制失败」).
    const broken = createWebAdapter({ storage: null, env: { ...desktopEnv, execCopy: () => false } });
    await expect(createTauriAdapter({ ipc, fallback: broken }).writeClipboardText('x')).rejects.toThrow();
  });

  it('web uses navigator.clipboard first, then execCommand(copy) when it is missing or refused', async () => {
    const legacy: string[] = [];
    const execCopy = (t: string) => {
      legacy.push(t);
      return true;
    };
    const api: string[] = [];
    await createWebAdapter({ storage: null, env: { ...desktopEnv, clipboardWriteText: async (t) => void api.push(t), execCopy } }).writeClipboardText('a');
    expect(api).toEqual(['a']);
    expect(legacy).toEqual([]);

    const refused = createWebAdapter({
      storage: null,
      env: { ...desktopEnv, clipboardWriteText: () => Promise.reject(new DOMException('denied', 'NotAllowedError')), execCopy },
    });
    await refused.writeClipboardText('b');
    expect(legacy).toEqual(['b']);

    await createWebAdapter({ storage: null, env: { ...desktopEnv, execCopy } }).writeClipboardText('c');
    expect(legacy).toEqual(['b', 'c']);

    const nothing = createWebAdapter({
      storage: null,
      env: { ...desktopEnv, clipboardWriteText: () => Promise.reject(new Error('denied')), execCopy: () => false },
    });
    await expect(nothing.writeClipboardText('d')).rejects.toThrow('denied');
    await expect(createWebAdapter({ storage: null, env: desktopEnv }).writeClipboardText('e')).rejects.toThrow('clipboard unavailable');
  });

  it('execCommandCopy copies through a temporary textarea and restores focus and selection', () => {
    expect(execCommandCopy('x')).toBe(false); // no document in Node

    const appended: Array<{ value: string; removed: boolean }> = [];
    const focused: string[] = [];
    const range = { id: 'r1' };
    const restored: unknown[] = [];
    const button = { focus: () => focused.push('button') };
    const fakeDocument = {
      body: {
        appendChild: (el: { value: string; removed: boolean }) => appended.push(el),
      },
      activeElement: button,
      getSelection: () => ({
        rangeCount: 1,
        getRangeAt: () => range,
        removeAllRanges: () => restored.splice(0),
        addRange: (r: unknown) => restored.push(r),
      }),
      createElement: () => {
        const el = {
          value: '',
          removed: false,
          style: {} as Record<string, string>,
          setAttribute: () => undefined,
          focus: () => focused.push('textarea'),
          select: () => undefined,
          setSelectionRange: () => undefined,
          remove: () => (el.removed = true),
        };
        return el;
      },
      execCommand: vi.fn((command: string) => command === 'copy' && appended.at(-1)?.value === '$$\\int$$'),
    };
    (globalThis as { document?: unknown }).document = fakeDocument;
    try {
      expect(execCommandCopy('$$\\int$$')).toBe(true);
      expect(fakeDocument.execCommand).toHaveBeenCalledWith('copy');
      expect(appended).toHaveLength(1);
      expect(appended[0].removed).toBe(true);
      expect(focused).toEqual(['textarea', 'button']);
      expect(restored).toEqual([range]);
    } finally {
      delete (globalThis as { document?: unknown }).document;
    }
  });
});
