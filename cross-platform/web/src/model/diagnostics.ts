/**
 * 设置 → 关于与诊断: the facts that explain how Sumink runs on this device. The page and the text of
 * 「复制诊断信息」 are made from the same rows, and `Diagnostics` lists everything they can contain: no
 * document, service or path is ever read into it. The two free texts in it (the engine's error and the
 * browser's identification) are cleaned on the way out as well, see `redact`.
 */
import type { AiController } from '../ai/controller';
import { BUILD_INFO, type BuildInfo } from '../buildInfo';
import { readNativePressure, type NativePressureState, type PressureSource } from '../canvas/pressure';
import type { PlatformInfo } from '../platform/types';
import { copy } from '../ui/copy';
import type { EngineKind } from '../wasm/engine';
import type { AppStore } from './store';

const A = copy.settings.about;

export interface Diagnostics {
  build: BuildInfo;
  runtime: keyof typeof A.runtimes;
  os: PlatformInfo['os'];
  engine: EngineKind;
  fallbackReason: string | null;
  /** Of the last stroke since the app was opened. */
  pressure: PressureSource | null;
  /** The macOS app's `NSEvent` bridge; null where there is none. */
  nativePressure: keyof typeof A.nativePressure | null;
  /** `desynchronized` canvas; null when the browser doesn't tell. */
  lowLatency: boolean | null;
  persistentStorage: boolean;
  acp: 'native' | 'bridge' | null;
  bridge: 'running' | 'stopped' | 'connected' | 'enabled' | 'off';
  keychain: boolean;
  userAgent: string;
}

/** What is asked of the browser (tests pass their own). */
export interface DiagnosticsEnvironment {
  userAgent: string;
  /** Opened as an installed web app. */
  installed: boolean;
  lowLatency: boolean | null;
  nativePressure: NativePressureState | null;
}

function lowLatencyCanvas(): boolean | null {
  try {
    const attributes = document.createElement('canvas').getContext('2d', { desynchronized: true })?.getContextAttributes?.();
    return attributes ? attributes.desynchronized === true : null;
  } catch {
    return null;
  }
}

/** The answers never change while the page is open. */
let lowLatency: boolean | null | undefined;

export function browserDiagnosticsEnvironment(): DiagnosticsEnvironment {
  const standalone = (navigator as Navigator & { standalone?: boolean }).standalone === true;
  return {
    userAgent: navigator.userAgent,
    installed: standalone || (typeof matchMedia === 'function' && matchMedia('(display-mode: standalone)').matches),
    lowLatency: lowLatency === undefined ? (lowLatency = lowLatencyCanvas()) : lowLatency,
    nativePressure: readNativePressure(),
  };
}

export function collectDiagnostics(
  ai: Pick<AiController, 'platformInfo' | 'transcriber' | 'settings' | 'snapshot'>,
  store: Pick<AppStore, 'engineKind' | 'engineFallbackReason' | 'lastPressureSource' | 'draftMemoryOnly'>,
  env: DiagnosticsEnvironment = browserDiagnosticsEnvironment(),
): Diagnostics {
  const info = ai.platformInfo;
  const snapshot = ai.snapshot();
  const pressure = store.lastPressureSource;
  const nativeBridge = info.runtime === 'tauri' && info.os === 'macos';
  const nativeSeen = typeof env.nativePressure?.pressure === 'number' || pressure === 'tablet' || pressure === 'trackpad';
  let bridge: Diagnostics['bridge'];
  if (info.supportsBridgeServer) bridge = snapshot.bridgeServer?.running ? 'running' : 'stopped';
  else if (!ai.settings.settings.bridge.enabled) bridge = 'off';
  else bridge = snapshot.bridgeConnection?.state === 'connected' ? 'connected' : 'enabled';
  return {
    build: BUILD_INFO,
    runtime: info.runtime === 'tauri' ? (info.isMobile ? 'tauriMobile' : 'tauriDesktop') : env.installed ? 'pwa' : 'browser',
    os: info.os,
    engine: store.engineKind,
    fallbackReason: store.engineFallbackReason,
    pressure,
    nativePressure: nativeBridge ? (nativeSeen ? 'active' : 'idle') : null,
    lowLatency: env.lowLatency,
    persistentStorage: !store.draftMemoryOnly,
    acp: ai.transcriber.acpRoute(),
    bridge,
    keychain: info.supportsKeychain,
    userAgent: env.userAgent,
  };
}

export interface DiagnosticsRow {
  id: keyof typeof A.labels;
  label: string;
  value: string;
}

const BRIDGE_TEXT: Record<Diagnostics['bridge'], string> = {
  running: A.bridgeRunning,
  stopped: A.bridgeStopped,
  connected: A.bridgeConnected,
  enabled: A.bridgeEnabled,
  off: A.bridgeOff,
};

export function diagnosticsRows(d: Diagnostics): DiagnosticsRow[] {
  const row = (id: DiagnosticsRow['id'], value: string): DiagnosticsRow => ({ id, label: A.labels[id], value });
  const runtime = A.runtimes[d.runtime];
  return [
    row('version', A.version(d.build.version, d.build.commit)),
    // A browser hides which system it runs on; `userAgent` below is the better hint.
    row('runtime', d.os === 'web' ? runtime : `${runtime} · ${A.systems[d.os]}`),
    row('engine', d.engine === 'wasm' ? A.engineReady : A.engineFallback),
    row('pressure', d.pressure ? A.pressureSources[d.pressure] : A.pressureNone),
    ...(d.nativePressure ? [row('nativePressure', A.nativePressure[d.nativePressure])] : []),
    row('lowLatency', d.lowLatency === null ? A.unknown : d.lowLatency ? A.supported : A.unsupported),
    row('storage', d.persistentStorage ? A.storageIndexedDb : A.storageMemory),
    row('acp', d.acp === 'native' ? A.acpNative : d.acp === 'bridge' ? A.acpBridge : A.unavailable),
    row('bridge', BRIDGE_TEXT[d.bridge]),
    row('keychain', d.keychain ? A.available : A.unavailable),
    row('userAgent', d.userAgent),
  ];
}

/** The text 「复制诊断信息」 puts on the clipboard. */
export function diagnosticsText(d: Diagnostics, secrets: readonly string[] = []): string {
  const lines = diagnosticsRows(d).map(({ label, value }) => `${label}：${value}`);
  if (d.engine === 'fallback' && d.fallbackReason) lines.splice(3, 0, `${A.fallbackReasonLabel}：${d.fallbackReason}`);
  return [`${copy.app.name} ${copy.settings.sections.about}`, ...lines.map((line) => redact(line, secrets))].join('\n');
}

/**
 * Everything private the app knows about at the moment: API keys, the Bridge token, addresses, agent
 * commands, and the names and paths of the board and its references.
 */
export function privateValues(ai: Pick<AiController, 'settings' | 'snapshot' | 'referenceStore'>, store: Pick<AppStore, 'docName' | 'filePath'>): string[] {
  const { providers, bridge } = ai.settings.settings;
  const server = ai.snapshot().bridgeServer;
  const references = ai.referenceStore.snapshot();
  return [
    ...providers.flatMap((p) => [p.apiKey, p.baseUrl, p.corsProxy, p.command, p.arguments]),
    bridge.token,
    bridge.url,
    server?.token,
    server?.localUrl,
    ...(server?.lanUrls ?? []),
    store.docName,
    store.filePath,
    ...references.items.flatMap((item) => [item.name, item.path, item.localPath]),
    ...references.roots.flatMap((root) => [root.name, root.path]),
  ].filter((value): value is string => typeof value === 'string' && value.trim().length > 1);
}

/**
 * Removes `secrets` and anything that looks like a key, an address or a path on this computer.
 * Paths may contain spaces and quotes, so one is taken up to the end of the line, or up to the last
 * quote on it of the kind the path starts after.
 */
export function redact(text: string, secrets: readonly string[] = []): string {
  let out = text;
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) out = out.split(secret).join(A.redacted);
  return out
    .replace(/\b(?!file:)[a-z][a-z0-9+.-]*:\/\/[^\s"'`<>]+/gi, A.redacted)
    .replace(/(["'`])(?:~?\/+(?=[^\s/])|\\\\|[a-z]:[\\/]|file:)[^\n]*\1/gi, `$1${A.redacted}$1`)
    // Drives, network shares and the folders of users, whatever comes before (「打开/Users/…」).
    .replace(/(?:\b[a-z]:[\\/]|\bfile:|\\\\|~?\/(?:Users|home|root|Volumes|mnt|media|run|storage|sdcard|data|private|var|tmp|opt)\/)[^\n]*/gi, A.redacted)
    // Any other absolute path, unless the slash belongs to a word or number (`Rust/WASM`, `1/2`).
    .replace(/(^|[^\p{L}\p{N}_./\\~-])~?\/+(?=[^\s/])[^\n]*/gu, `$1${A.redacted}`)
    .replace(/(^|[^\w/.])\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/g, `$1${A.redacted}`)
    .replace(/\bBearer\s+\S+/gi, A.redacted)
    .replace(/\bsk-[\w-]+/g, A.redacted)
    .replace(/\b[0-9a-f]{32,}\b/gi, A.redacted);
}
