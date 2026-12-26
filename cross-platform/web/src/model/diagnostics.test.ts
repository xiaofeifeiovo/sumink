import { describe, expect, it } from 'vitest';
import { AiController } from '../ai/controller';
import { MemoryAuthorizationRegistry, ReferenceStore, type ReferencePlatform } from '../ai/referenceStore';
import { fakeRenderer, testEngine } from '../ai/testHarness';
import { ImageCache } from '../canvas/imageCache';
import type { PlatformAdapter, PlatformInfo } from '../platform/types';
import { createWebAdapter } from '../platform/webAdapter';
import { copy } from '../ui/copy';
import {
  collectDiagnostics,
  diagnosticsRows,
  diagnosticsText,
  privateValues,
  redact,
  type Diagnostics,
  type DiagnosticsEnvironment,
} from './diagnostics';
import { defaultPreferences } from './preferences';
import { MemoryStorage } from './storage';
import { AppStore, type AppStoreOptions } from './store';

const A = copy.settings.about;

const DESKTOP: PlatformInfo = { runtime: 'tauri', os: 'macos', isMobile: false, supportsAcp: true, supportsKeychain: true, supportsBridgeServer: true, supportsNativeFiles: true };
const environment = (patch: Partial<DiagnosticsEnvironment> = {}): DiagnosticsEnvironment => ({
  userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)',
  installed: false,
  lowLatency: true,
  nativePressure: null,
  ...patch,
});

function setup(options: { info?: PlatformInfo; store?: Partial<AppStoreOptions> } = {}) {
  const store = new AppStore({ engine: testEngine(), initialPreferences: defaultPreferences(false), ...options.store });
  const platform: ReferencePlatform = {
    pickReferenceFiles: async () => ({
      files: [{ path: '/Users/li/课程/机密讲义.md', name: '机密讲义.md', kind: 'markdown', size: 4, sha256: 'a'.repeat(64) }],
      truncated: false,
      skippedCount: 0,
      skipped: [],
    }),
    pickReferenceFolder: async () => null,
    scanReferenceSources: async () => ({ files: [], truncated: false, skippedCount: 0, skipped: [] }),
    readReferenceBytes: async () => new TextEncoder().encode('# 1'),
    computeRelativePath: async () => null,
    resolveReferencePath: async (_board, _rel, abs) => abs ?? null,
  };
  const referenceStore = new ReferenceStore({ platform, supportsPaths: true, registry: new MemoryAuthorizationRegistry() });
  const adapter: PlatformAdapter = {
    ...createWebAdapter({ storage: null }),
    getSecret: async () => null,
    setSecret: async () => undefined,
    deleteSecret: async () => undefined,
  };
  const ai = new AiController({ store, images: new ImageCache(), storage: null, renderer: fakeRenderer(), platform: adapter, platformInfo: options.info, referenceStore });
  return { store, ai };
}

const value = (d: Diagnostics, id: string) => diagnosticsRows(d).find((row) => row.id === id)?.value;

describe('collectDiagnostics', () => {
  it('names version, commit, platform, engine and storage', () => {
    const { store, ai } = setup({ info: DESKTOP, store: { storage: new MemoryStorage() } });
    const d = collectDiagnostics(ai, store, environment());
    expect(d).toMatchObject({ runtime: 'tauriDesktop', os: 'macos', engine: 'wasm', fallbackReason: null, persistentStorage: false, acp: 'native', bridge: 'stopped', keychain: true });
    expect(d.build.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(value(d, 'version')).toContain(d.build.version);
    expect(value(d, 'runtime')).toBe('桌面应用 · macOS');
    expect(value(d, 'storage')).toBe(A.storageMemory);
  });

  it('in a browser: no system name, no native pressure row, ACP only through a Bridge', () => {
    const { store, ai } = setup();
    const d = collectDiagnostics(ai, store, environment());
    expect(d).toMatchObject({ runtime: 'browser', nativePressure: null, acp: null, bridge: 'off', keychain: false });
    expect(value(d, 'runtime')).toBe(A.runtimes.browser);
    expect(value(d, 'nativePressure')).toBeUndefined();
    expect(collectDiagnostics(ai, store, environment({ installed: true })).runtime).toBe('pwa');
    ai.settings.updateBridge({ enabled: true, url: 'http://127.0.0.1:18420' });
    expect(collectDiagnostics(ai, store, environment())).toMatchObject({ acp: 'bridge', bridge: 'enabled' });
  });

  it('tells whether the macOS pressure bridge delivers', () => {
    const { store, ai } = setup({ info: DESKTOP });
    const native = (pressure: number | null) => environment({ nativePressure: { pressure, source: 'tablet', down: true, seq: 1, updatedAt: 0 } });
    expect(collectDiagnostics(ai, store, native(null)).nativePressure).toBe('idle');
    expect(collectDiagnostics(ai, store, native(0.4)).nativePressure).toBe('active');
    store.lastPressureSource = 'trackpad';
    const d = collectDiagnostics(ai, store, environment());
    expect(d.nativePressure).toBe('active');
    expect(value(d, 'pressure')).toBe(A.pressureSources.trackpad);
  });

  it('a stopped browser capability check stays "unknown"', () => {
    const { store, ai } = setup();
    expect(value(collectDiagnostics(ai, store, environment({ lowLatency: null })), 'lowLatency')).toBe(A.unknown);
    expect(value(collectDiagnostics(ai, store, environment({ lowLatency: false })), 'lowLatency')).toBe(A.unsupported);
  });
});

describe('复制诊断信息', () => {
  it('gives the reason of the fallback engine right after its state', () => {
    const { store, ai } = setup({ store: { engineKind: 'fallback', engineFallbackReason: 'WebAssembly is not defined' } });
    const lines = diagnosticsText(collectDiagnostics(ai, store, environment())).split('\n');
    const engine = lines.indexOf(`${A.labels.engine}：${A.engineFallback}`);
    expect(engine).toBeGreaterThan(0);
    expect(lines[engine + 1]).toBe(`${A.fallbackReasonLabel}：WebAssembly is not defined`);
  });

  it('never contains keys, tokens, addresses, paths, commands or titles, even inside an error text', async () => {
    const leaked = [
      'sk-live-0123456789',
      'pairing-token-42',
      'https://ai.example.internal/v1',
      'http://192.168.7.21:18420',
      '/Users/li/Documents/期末 复习.sumink',
      '期末 复习',
      '/Users/li/课程/机密讲义.md',
      '机密讲义.md',
      '/opt/tools/my-agent',
      '--profile private',
    ];
    const { store, ai } = setup({ info: { ...DESKTOP, supportsBridgeServer: false }, store: { engineKind: 'fallback', engineFallbackReason: `boom: ${leaked.join(' | ')}` } });
    ai.settings.updateProvider('openai-default', { baseUrl: leaked[2], apiKey: leaked[0] });
    const { id } = ai.settings.addProvider('acp');
    ai.settings.updateProvider(id, { command: leaked[8], arguments: leaked[9] });
    ai.settings.updateBridge({ enabled: true, url: leaked[3], token: leaked[1] });
    store.markFileSaved('期末 复习', null, leaked[4]);
    await ai.referenceStore.attachFiles();

    const text = diagnosticsText(collectDiagnostics(ai, store, environment()), privateValues(ai, store));
    for (const secret of leaked) expect(text).not.toContain(secret);
    for (const part of ['sk-live', 'pairing', 'example', '192.168', '/Users', '期末', '机密', 'my-agent', 'private']) expect(text).not.toContain(part);
    // The useful part is still there.
    expect(text).toContain('boom');
    expect(text).toContain(A.engineFallback);
    expect(text).toContain('AppleWebKit/605.1.15');
  });
});

describe('redact', () => {
  const hidden = A.redacted;

  it('hides addresses, paths, keys and tokens it was not told about', () => {
    const cases: [string, string][] = [
      ['fetch https://host.test:8443/a?key=1 failed', `fetch ${hidden} failed`],
      ['tauri://localhost/assets/core.wasm', hidden],
      ['open "/Users/li/My Boards/a.sumink": denied', `open "${hidden}": denied`],
      ['open C:\\Users\\li\\a.sumink', `open ${hidden}`],
      ['at \\\\server\\share\\a', `at ${hidden}`],
      ['read ~/notes/a.md', `read ${hidden}`],
      ['connect 192.168.1.20:18420 refused', `connect ${hidden} refused`],
      ['Authorization: Bearer abc.def', `Authorization: ${hidden}`],
      ['key sk-proj-12_34 rejected', `key ${hidden} rejected`],
      [`token ${'0f'.repeat(32)}`, `token ${hidden}`],
    ];
    for (const [text, expected] of cases) expect(redact(text), text).toBe(expected);
  });

  it('hides a path whatever comes before it', () => {
    const paths = [
      '/Users/li/My Boards/a.sumink',
      '/srv/li/a.sumink',
      '//nas/li/a.sumink',
      '~/li/a.sumink',
      'C:\\Users\\li\\a.sumink',
      'd:/li/a.sumink',
      '\\\\nas\\li\\a.sumink',
      'file:///Users/li/My Boards/a.sumink',
    ];
    for (const path of paths) {
      for (const before of ['', ' ', ':', '：', '=', '(', '「', '『', '“', '（', '【', '《', '[', '{', '<', '>', ',', '，', '、', ';', '|', '→', '@', '#', '!', '？', '…']) {
        expect(redact(`打开${before || ' '}${path}`), `${before}${path}`).toBe(`打开${before || ' '}${hidden}`);
        expect(redact(`${before}${path}`), `${before}${path}`).toBe(`${before}${hidden}`);
      }
    }
    // Written right after a word: only where it can't be a plain slash.
    for (const path of ['/Users/li/a.sumink', '/home/li/a.sumink', 'C:\\li\\a.sumink', '\\\\nas\\li']) expect(redact(`打开${path}`), path).toBe(`打开${hidden}`);
  });

  it('hides all of a path with quotes in it', () => {
    const path = "/srv/Li's “Mac”/a.sumink";
    expect(redact(`open ${path}`)).toBe(`open ${hidden}`);
    for (const quote of ['"', "'", '`']) expect(redact(`open ${quote}${path}${quote}: denied`)).toBe(`open ${quote}${hidden}${quote}: denied`);
    expect(redact(`open "${path}`)).toBe(`open "${hidden}`); // cut off
    expect(redact(`"${path}" → "${path}"\n"${path}": denied`)).toBe(`"${hidden}"\n"${hidden}": denied`);
  });

  it('leaves versions and ordinary text alone', () => {
    for (const text of [
      '输入/输出 and/or 1/2，2026/12/26，text/html，Rust/WASM；N/A',
      '核心引擎：Rust / WASM 核心就绪',
      '版本：1.0.0（c15d2b9f）',
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36',
      'Mozilla/5.0 (Linux; Android 14; SM-X910 Build/UP1A.231005.007; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.0.0 Safari/537.36',
      'Mozilla/5.0 (iPad; CPU OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
      'your server does not serve Wasm with `application/wasm` MIME type',
      'CompileError: WebAssembly.instantiate(): expected magic word 00 61 73 6d, found 3c 21 64 6f @+0',
    ]) {
      expect(redact(text)).toBe(text);
    }
  });

  it('replaces the longest secret first, so no part of it is left', () => {
    expect(redact('token abc-def', ['abc', 'abc-def'])).toBe(`token ${hidden}`);
  });
});
