/**
 * Glue between the document (`AppStore`), the AI settings, the transcriber and the 自动检查
 * scheduler — the web counterpart of the AI parts of macOS `MainWindowController`. Framework-free:
 * React reads `snapshot()` through `useSyncExternalStore`; the canvas reads marks / highlights.
 *
 * Board edits go to the checker through `store.onCommit` (only a new pen stroke advances the
 * writing tracker); checker state flows back through `store.setAutoCheckState` (never undo).
 */
import type { BoardContextRecord, BoardImageRecord, CheckUnit, InkBlockKind, LayoutResult, PinnedNoteRecord, Rect } from '../wasm/contract';
import { Change, type AppStore } from '../model/store';
import { geometryView } from '../model/board';
import { rasterizePinnedNotes, type RasterizeNotesOptions } from '../canvas/noteRasterizer';
import type { ImageCache } from '../canvas/imageCache';
import type { KeyValueStorage } from '../model/preferences';
import { createSettingsNavigator, type SettingsNavigator, type SettingsTarget } from '../model/settingsNavigator';
import { copy } from '../ui/copy';
import { AskManager, type FromAutoCheck } from './askManager';
import { AutoChecker, type AutoCheckMark, type CheckReferenceContext } from './autoChecker';
import { ReferenceStore, boardJoined, type FrozenReferenceSnapshot, type ReferenceRuntimeItem, type ReferenceSnapshot } from './referenceStore';
import { createCanvasAiRenderer, type AiImageRenderer } from './render';
import {
  AISettingsStore,
  activeAcpTargets,
  checkSignature,
  configuredAcpTargets,
  pageOptions,
  type AISettings,
  type SecretOperation,
  type SegmentationMode,
} from './settings';
import { AITranscriber, AINotConfiguredError, AcpUnavailableError, type DocumentResult } from './transcriber';
import { errorMessage, isCancelled, type AIModule } from './types';
import type { FetchFn } from './openai';
import { unitIds } from './sets';
import { loadTranscriptRecord, saveTranscriptRecord } from './transcriptRecords';
import { WEB_PLATFORM_INFO, createWebAdapter } from '../platform';
import type { ReferenceByteCache } from '../platform/referenceCache';
import type { CopyCleanupContext } from '../platform/storageUsage';
import { BRIDGE_TOKEN_ACCOUNT, REFERENCE_LIMITS, fileNameOfPath, type AcpPresetDto, type BridgeStartRequest, type BridgeStatusDto, type PlatformAdapter, type PlatformInfo } from '../platform/types';
import type { BridgeHealth } from './bridgeClient';

export type AiJobKind = 'formula' | 'document' | 'labeling' | 'segmentation';

export interface AiJob {
  kind: AiJobKind;
  message: string;
  /** The segmentation runs before switching 自动检查 on (AI 辅助 分块方式). */
  enablingAutoCheck: boolean;
}

export interface DetailsState {
  tag: string;
  /** The 详情 button, in client (viewport) px: the popover's anchor. */
  anchor: Rect;
}

export interface FlashState {
  rect: Rect;
  startedAt: number;
}

export interface AiSnapshot {
  version: number;
  job: AiJob | null;
  details: DetailsState | null;
  documentResult: { result: DocumentResult; name: string; savedTo: string | null } | null;
  autoCheckEnabled: boolean;
  /** Desktop: the embedded Companion Bridge server (null until first queried). */
  bridgeServer: BridgeStatusDto | null;
  /** Web / mobile: the last 测试桥接连接 result (null = never tested since the config changed). */
  bridgeConnection: BridgeConnectionState | null;
}

export type BridgeConnectionState =
  | { state: 'testing' }
  | { state: 'connected'; health: BridgeHealth; presets: AcpPresetDto[] }
  | { state: 'failed'; message: string };

export const FLASH_HOLD_MS = 1400;
export const FLASH_FADE_MS = 600;

const KIND_LABELS: Record<InkBlockKind, string> = copy.blockKinds;

export interface AiControllerOptions {
  store: AppStore;
  images: ImageCache;
  storage: KeyValueStorage | null;
  renderer?: AiImageRenderer;
  fetchFn?: FetchFn;
  /** Clipboard writer (injectable for tests). */
  writeClipboard?: (text: string) => Promise<void>;
  /** Runtime services (Tauri IPC / browser); the browser adapter when omitted. */
  platform?: PlatformAdapter;
  /** Resolved `platform.info()` (resolved before the controller is built). */
  platformInfo?: PlatformInfo;
  /** The app's 设置 window (a private one when omitted). */
  settingsNavigator?: SettingsNavigator;
  /** The board's references (tests inject one with a fake PDF engine / registry). */
  referenceStore?: ReferenceStore;
  /** Desktop: a running Bridge restarts this long after its access rules changed (ms). */
  bridgeRestartDelay?: number;
}

export type ReferenceToolsKind = 'ask' | 'check';

export class AiController {
  readonly store: AppStore;
  readonly settings: AISettingsStore;
  readonly transcriber: AITranscriber;
  readonly checker: AutoChecker;
  readonly platform: PlatformAdapter;
  readonly platformInfo: PlatformInfo;
  /** 参考资料 of the open board (reader panel, capsule, L0 / L1 / L2). */
  readonly referenceStore: ReferenceStore;
  /** 局部提问 scheduler (independent of `job`). */
  readonly askManager: AskManager;
  /** The app's 设置 window, shared with the menus and the canvas. */
  readonly settingsNavigator: SettingsNavigator;

  private snapshotCache: AiSnapshot | null = null;
  private listeners = new Set<() => void>();
  private version = 0;
  private job: AiJob | null = null;
  private jobController: AbortController | null = null;
  private details: DetailsState | null = null;
  private documentResult: AiSnapshot['documentResult'] = null;
  private flash: FlashState | null = null;
  private lastSignature: string;
  private lastPixels: number;
  private lastUseGroups: boolean;
  private readonly writeClipboard: (text: string) => Promise<void>;
  private disposers: Array<() => void> = [];
  private readonly storage: KeyValueStorage | null;
  private bridgeServer: BridgeStatusDto | null = null;
  /** The access rules the running Bridge was started with (null: not started from here). */
  private bridgeServerAccess: string | null = null;
  /** Bridge start / stop / restart run one after another. */
  private bridgeWork: Promise<unknown> = Promise.resolve();
  private bridgeRestartTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly bridgeRestartDelay: number;
  private lastBridgeAccess: string;
  private bridgeConnection: BridgeConnectionState | null = null;
  private lastBridgeKey: string;
  private lastAcpTargets: string;
  private lastToolsForAsk: boolean;
  private lastToolsForCheck: boolean;
  /**
   * ACP sandboxes prepared for this session's documents (cleaned on switch / revoke / dispose), with
   * the files copied into each. A file detached from the board stays listed: its copy, or an agent
   * that read it, may still be there.
   */
  private readonly sandboxFiles = new Map<string, Set<string>>();
  private docHashState: { epoch: number; path: string | null; hash: string } | null = null;
  /** `referenceStore` → `store.context` sync is off while a document's context is being loaded. */
  private loadingContext = 0;
  /** The current document's context load (user reference actions wait for it). */
  private contextLoad: Promise<void> = Promise.resolve();
  private lastFilePath: string | null;
  /**
   * `store.documentSerial` of the document `referenceStore` belongs to. The store announces a new
   * document's path before `onDocumentReplaced` runs; until then the references are the old one's
   * and must not be written into it.
   */
  private referenceDocument: number;

  constructor(options: AiControllerOptions) {
    const store = options.store;
    this.store = store;
    const engine = store.engine;
    const prompts = engine.aiPrompts();
    this.platform = options.platform ?? createWebAdapter();
    this.platformInfo = options.platformInfo ?? WEB_PLATFORM_INFO;
    this.storage = options.storage;
    this.settingsNavigator = options.settingsNavigator ?? createSettingsNavigator();
    this.bridgeRestartDelay = options.bridgeRestartDelay ?? 800;
    const info = this.platformInfo;
    this.settings = new AISettingsStore(
      options.storage,
      { formulaPrompt: prompts.defaultFormula, documentPrompt: prompts.defaultDocument },
      {
        keychain: info.supportsKeychain ? this.platform : null,
        acpPresets: info.supportsAcp,
        onSecretError: (operation) => {
          const message = SECRET_ERRORS[operation];
          if (!store.toasts.some((toast) => toast.message === message)) store.toast(message, 'error', 6000);
        },
      },
    );
    // 分块方式 lives in both places (the 显示 menu toggle and the settings): the preference wins.
    const mode: SegmentationMode = store.prefs.useAiGroups ? 'aiAssisted' : 'geometric';
    if (this.settings.settings.segmentationMode !== mode) this.settings.update((s) => ({ ...s, segmentationMode: mode }));
    const renderer = options.renderer ?? createCanvasAiRenderer(engine, options.images);
    this.transcriber = new AITranscriber({
      engine,
      settings: () => this.settings.settings,
      renderer,
      fetchFn: options.fetchFn,
      platform: this.platform,
      platformInfo: info,
      apiKey: (id) => this.settings.apiKey(id),
      onSandboxFiles: (docHash, paths) => {
        const files = this.sandboxFiles.get(docHash) ?? new Set();
        paths.forEach((path) => files.add(path));
        this.sandboxFiles.set(docHash, files);
      },
    });
    this.referenceStore =
      options.referenceStore ?? new ReferenceStore({ platform: this.platform, supportsPaths: info.runtime === 'tauri' && info.supportsNativeFiles });
    this.checker = new AutoChecker({
      engine,
      service: this.transcriber,
      renderer,
      layoutOptions: () => ({ useGroups: this.store.prefs.useAiGroups }),
      pageOptions: () => pageOptions(this.settings.settings),
      referenceContext: () => this.checkReferenceContext(),
    });
    this.askManager = new AskManager({
      store,
      service: this.transcriber,
      references: () => this.frozenReferences(),
      allowTools: () => this.settings.settings.referenceToolsForAsk,
      docHash: () => this.sandboxKey(),
      layout: () => this.currentLayout(),
    });
    // Native clipboard on Tauri (WKWebView / WebView2 may refuse `navigator.clipboard`), with the
    // browser API and an `execCommand('copy')` fallback behind it.
    this.writeClipboard = options.writeClipboard ?? ((text) => this.platform.writeClipboardText(text));
    this.checker.autoRecheck = this.settings.settings.autoRecheck;
    this.checker.setPictureContext(this.settings.settings.pictureContextForCheck);
    this.lastSignature = checkSignature(this.settings.settings);
    this.lastPixels = this.settings.settings.maxImagePixels;
    this.lastUseGroups = store.prefs.useAiGroups;
    this.lastBridgeKey = bridgeKey(this.settings.settings);
    this.lastAcpTargets = JSON.stringify(activeAcpTargets(this.settings.settings));
    this.lastBridgeAccess = bridgeAccessKey(this.settings.settings);
    this.lastToolsForAsk = this.settings.settings.referenceToolsForAsk;
    this.lastToolsForCheck = this.settings.settings.referenceToolsForCheck;
    this.lastFilePath = store.filePath;
    this.referenceDocument = store.documentSerial;

    this.checker.onStateChange = (state) => store.setAutoCheckState(state);
    this.checker.onDisplayChange = () => {
      if (this.details && !this.checker.result(this.details.tag)) this.details = null;
      this.changed();
      store.emit(Change.autoCheck);
    };
    store.onCommit = (board, added) => this.checker.boardDidChange(board, added);
    store.onDocumentReplaced = () => {
      this.cancelJob();
      this.details = null;
      this.flash = null;
      this.askManager.documentReplaced();
      this.cleanupSandboxes();
      this.lastFilePath = store.filePath;
      this.referenceDocument = store.documentSerial;
      this.checker.load(store.board, store.autoCheck);
      this.contextLoad = this.loadReferences();
    };
    this.disposers.push(
      store.subscribe((changes) => {
        if (changes & Change.prefs && store.prefs.useAiGroups !== this.lastUseGroups) {
          this.lastUseGroups = store.prefs.useAiGroups;
          const next: SegmentationMode = this.lastUseGroups ? 'aiAssisted' : 'geometric';
          if (this.settings.settings.segmentationMode !== next) this.settings.update((s) => ({ ...s, segmentationMode: next }));
          this.checker.layoutDidChange();
          this.changed();
        }
        // The same document saved under a (new) path: board-relative reference paths follow.
        if (changes & Change.ui && store.filePath !== this.lastFilePath && store.documentSerial === this.referenceDocument) {
          this.lastFilePath = store.filePath;
          void this.boardPathChanged();
        }
      }),
      this.settings.subscribe(() => this.settingsChanged(this.settings.settings)),
      this.referenceStore.subscribe(() => this.referencesChanged()),
    );
    this.checker.load(store.board, store.autoCheck);
    this.contextLoad = this.loadReferences();
    if (info.supportsAcp) void this.refreshHostPresets();
  }

  dispose(): void {
    this.cancelJob();
    if (this.bridgeRestartTimer) clearTimeout(this.bridgeRestartTimer);
    this.checker.shutdown();
    this.askManager.dispose();
    this.cleanupSandboxes();
    this.disposers.forEach((d) => d());
    if (this.store.onCommit) this.store.onCommit = null;
    if (this.store.onDocumentReplaced) this.store.onDocumentReplaced = null;
  }

  // MARK: - Observation

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  snapshot = (): AiSnapshot => {
    if (!this.snapshotCache) {
      this.snapshotCache = {
        version: this.version,
        job: this.job,
        details: this.details,
        documentResult: this.documentResult,
        autoCheckEnabled: this.checker.state.enabled,
        bridgeServer: this.bridgeServer,
        bridgeConnection: this.bridgeConnection,
      };
    }
    return this.snapshotCache;
  };

  private changed(): void {
    this.version += 1;
    this.snapshotCache = null;
    for (const listener of this.listeners) listener();
  }

  private settingsChanged(settings: AISettings): void {
    this.checker.autoRecheck = settings.autoRecheck;
    this.checker.setPictureContext(settings.pictureContextForCheck);
    const signature = checkSignature(settings);
    if (signature !== this.lastSignature) {
      this.lastSignature = signature;
      this.checker.settingsDidChange();
    }
    if (settings.maxImagePixels !== this.lastPixels) {
      this.lastPixels = settings.maxImagePixels;
      this.checker.pageOptionsDidChange();
    }
    const useGroups = settings.segmentationMode === 'aiAssisted';
    if (useGroups !== this.store.prefs.useAiGroups) this.store.updatePrefs({ useAiGroups: useGroups });
    const bridge = bridgeKey(settings);
    if (bridge !== this.lastBridgeKey) {
      this.lastBridgeKey = bridge;
      this.bridgeConnection = null;
    }
    // L2 switched off: revoke now (open 自动检查 conversations with sandbox access are closed).
    const toolsForCheckOff = this.lastToolsForCheck && !settings.referenceToolsForCheck;
    const toolsForAskOff = this.lastToolsForAsk && !settings.referenceToolsForAsk;
    this.lastToolsForCheck = settings.referenceToolsForCheck;
    this.lastToolsForAsk = settings.referenceToolsForAsk;
    if (toolsForCheckOff) this.checker.revokeReferenceTools();
    if ((toolsForCheckOff || toolsForAskOff) && !settings.referenceToolsForAsk && !settings.referenceToolsForCheck) this.cleanupSandboxes();
    const targets = JSON.stringify(activeAcpTargets(settings));
    if (targets !== this.lastAcpTargets) {
      this.lastAcpTargets = targets;
      this.transcriber.pruneBackends();
      // Desktop: stop agent processes no module routes to any more (macOS `pruneACPBackends`).
      if (this.platformInfo.supportsAcp) void this.platform.acpPrune(activeAcpTargets(settings)).catch(() => undefined);
    }
    const access = bridgeAccessKey(settings);
    if (access !== this.lastBridgeAccess) {
      this.lastBridgeAccess = access;
      this.scheduleBridgeRestart();
    }
    this.changed();
  }

  // MARK: - Local Companion Bridge

  /** Desktop: refreshes the embedded bridge server's status. */
  async refreshBridgeServer(): Promise<BridgeStatusDto | null> {
    if (!this.platformInfo.supportsBridgeServer) return null;
    try {
      this.bridgeServer = await this.platform.bridgeStatus();
    } catch (error) {
      console.warn('[sumink] bridge_status failed', error);
    }
    this.changed();
    return this.bridgeServer;
  }

  private runBridgeWork(work: () => Promise<void>): Promise<BridgeStatusDto | null> {
    if (!this.platformInfo.supportsBridgeServer) return Promise.resolve(null);
    const done = this.bridgeWork.then(work).then(
      () => undefined,
      (error) => {
        this.store.toast(copy.settings.bridge.connectionFailed(errorMessage(error).split('\n')[0]), 'error', 6000);
      },
    );
    this.bridgeWork = done;
    return done.then(() => {
      this.changed();
      return this.bridgeServer;
    });
  }

  private async launchBridge(server: Pick<BridgeStartRequest, 'port' | 'lan' | 'token'>): Promise<BridgeStatusDto> {
    const settings = this.settings.settings;
    const access = bridgeAccessKey(settings);
    const status = await this.platform.bridgeStart({
      ...server,
      allowedTargets: configuredAcpTargets(settings),
      allowPrivateOpenai: server.lan ? settings.bridge.allowPrivateOpenai : null,
    });
    this.bridgeServer = status;
    this.bridgeServerAccess = access;
    return status;
  }

  /** Desktop: starts the bridge with the saved port / LAN choice and the token kept in the keychain. */
  startBridgeServer(): Promise<BridgeStatusDto | null> {
    return this.runBridgeWork(async () => {
      const { port, lan } = this.settings.settings.bridge;
      const saved = await this.platform.getSecret(BRIDGE_TOKEN_ACCOUNT).catch(() => null);
      const status = await this.launchBridge({ port, lan, token: saved || null });
      if (status.token && status.token !== saved) await this.platform.setSecret(BRIDGE_TOKEN_ACCOUNT, status.token).catch(() => undefined);
      this.store.toast(copy.toasts.bridgeStarted(status.localUrl ?? status.bindAddress ?? ''), 'success');
    });
  }

  stopBridgeServer(): Promise<BridgeStatusDto | null> {
    return this.runBridgeWork(async () => {
      this.bridgeServer = await this.platform.bridgeStop();
      this.bridgeServerAccess = null;
      this.store.toast(copy.toasts.bridgeStopped, 'info');
    });
  }

  /**
   * The running Bridge only knows the agent commands and the private-network rule it was started
   * with: once 设置 changes them (typing settles first), it restarts on the same address and token.
   */
  private scheduleBridgeRestart(): void {
    if (!this.platformInfo.supportsBridgeServer) return;
    if (this.bridgeRestartTimer) clearTimeout(this.bridgeRestartTimer);
    this.bridgeRestartTimer = setTimeout(() => {
      this.bridgeRestartTimer = null;
      void this.runBridgeWork(() => this.restartBridge());
    }, this.bridgeRestartDelay);
  }

  private async restartBridge(): Promise<void> {
    // Unknown after a page reload: the server lives in the desktop process.
    if (!this.bridgeServer) this.bridgeServer = await this.platform.bridgeStatus().catch(() => null);
    const running = this.bridgeServer;
    if (!running?.running || this.bridgeServerAccess === bridgeAccessKey(this.settings.settings)) return;
    const token = running.token || (await this.platform.getSecret(BRIDGE_TOKEN_ACCOUNT).catch(() => null)) || null;
    const port = portOfUrl(running.localUrl) ?? this.settings.settings.bridge.port;
    try {
      await this.launchBridge({ port, lan: running.lanEnabled, token });
    } catch (error) {
      // The old server is gone either way; show what is true now.
      this.bridgeServer = await this.platform.bridgeStatus().catch(() => ({ running: false, lanUrls: [], lanEnabled: false }));
      throw error;
    }
  }

  /**
   * Web / mobile 测试桥接连接: health + an authenticated call. On success the host's built-in ACP
   * presets join the service list.
   */
  async testBridgeConnection(): Promise<BridgeConnectionState> {
    const client = this.transcriber.bridgeClient();
    if (!client) {
      this.bridgeConnection = { state: 'failed', message: '桥接地址无效，请填写如 http://192.168.1.10:18420 的地址。' };
      this.changed();
      return this.bridgeConnection;
    }
    this.bridgeConnection = { state: 'testing' };
    this.changed();
    const key = this.lastBridgeKey;
    let result: BridgeConnectionState;
    try {
      const { health, presets } = await client.verify();
      result = { state: 'connected', health, presets };
    } catch (error) {
      result = { state: 'failed', message: errorMessage(error).split('\n')[0] };
    }
    if (key !== bridgeKey(this.settings.settings)) return result; // config changed meanwhile
    this.bridgeConnection = result;
    if (result.state === 'connected') {
      this.settings.mergePresets(result.presets);
      this.store.toast(copy.toasts.bridgeConnected, 'success');
    }
    this.changed();
    return result;
  }

  /** ACP services can run here (desktop native client, or the Bridge is enabled). */
  get acpAvailable(): boolean {
    return this.transcriber.acpRoute() !== null;
  }

  /**
   * The ACP presets with the commands found on this computer (e.g. a local `claude-agent-acp`
   * instead of `npx`), or on the one behind the Bridge. Only asks: no agent is started.
   */
  private async refreshHostPresets(): Promise<void> {
    const local = this.platformInfo.supportsAcp;
    const bridge = this.lastBridgeKey;
    try {
      const presets = local ? await this.platform.acpPresets() : await this.transcriber.bridgeClient()?.presets();
      // Another Bridge was set up meanwhile: this is about a computer that is not used any more.
      if (presets && (local || bridge === this.lastBridgeKey)) this.settings.mergePresets(presets);
    } catch (error) {
      console.warn('[sumink] acp_presets failed', error);
    }
  }

  /**
   * 设置 → 服务连接 「移除全部服务连接…」: every service and its API key. The ACP presets come back only
   * where agents can run. Called done only once the keychain has deleted the keys; when it refused,
   * the message of `onSecretError` stands instead.
   */
  async removeAllProviders(): Promise<void> {
    const acpPresets = this.acpAvailable;
    const keysDeleted = this.settings.removeAllProviders({ acpPresets });
    if (acpPresets) void this.refreshHostPresets();
    if (await keysDeleted) this.store.toast(copy.toasts.providersRemoved, 'success', 4200);
  }

  // MARK: - Canvas data

  /** Marks shown on the canvas (none while 自动检查 is off). */
  get marks(): readonly AutoCheckMark[] {
    return this.checker.state.enabled ? this.checker.marks : [];
  }

  /** Blocks highlighted while 详情 is open: the block itself and its related blocks. */
  get highlights(): Array<{ tag: string; rect: Rect }> {
    const details = this.details;
    if (!details) return [];
    const check = this.checker.result(details.tag);
    if (!check) return [];
    const tags = [details.tag, ...new Set(check.issues.flatMap((i) => i.related))].filter((t, i, all) => all.indexOf(t) === i);
    return tags.flatMap((tag) => {
      const rect = this.checker.boundsOfTag(tag);
      return rect ? [{ tag, rect }] : [];
    });
  }

  /** The block picked in the menu, outlined and fading out (alpha 0…1), or null when done. */
  flashAt(now: number): { rect: Rect; alpha: number } | null {
    const flash = this.flash;
    if (!flash) return null;
    const t = now - flash.startedAt;
    if (t <= FLASH_HOLD_MS) return { rect: flash.rect, alpha: 1 };
    const alpha = 1 - (t - FLASH_HOLD_MS) / FLASH_FADE_MS;
    if (alpha <= 0) {
      this.flash = null;
      return null;
    }
    return { rect: flash.rect, alpha };
  }

  get isFlashing(): boolean {
    return this.flash !== null;
  }

  // MARK: - Details popover

  openDetails(tag: string, anchor: Rect): void {
    if (!this.checker.result(tag)) return;
    this.details = { tag, anchor };
    this.changed();
    this.store.emit(Change.autoCheck);
  }

  closeDetails(): void {
    if (!this.details) return;
    this.details = null;
    this.changed();
    this.store.emit(Change.autoCheck);
  }

  dismiss(tag: string): void {
    this.checker.dismiss(tag);
    this.closeDetails();
  }

  /** Scrolls to a block and outlines it for ~2 s (menu items, related tags). */
  revealUnit(unit: CheckUnit): void {
    const current = this.checker.unitSharing(unitIds(unit)) ?? unit;
    this.store.reveal(current.bounds);
    this.flash = { rect: current.bounds, startedAt: now() };
    this.changed();
    this.store.emit(Change.autoCheck);
  }

  revealTag(tag: string): void {
    const rect = this.checker.boundsOfTag(tag);
    if (!rect) return;
    this.store.reveal(rect);
    this.flash = { rect, startedAt: now() };
    this.changed();
    this.store.emit(Change.autoCheck);
  }

  /** 第 3 块 · 公式, plus the start of what the AI read (tags are never shown to the user). */
  blockTitle(unit: CheckUnit): { title: string; reading: string } {
    const title = copy.autoCheck.blockTitle(this.checker.position(unit), KIND_LABELS[unit.kind] ?? unit.kind);
    const status = this.checker.status(unit);
    const reading = status.kind === 'unchecked' ? '' : this.checker.result(status.tag)?.reading ?? '';
    const flat = reading.replace(/\s+/g, ' ').trim();
    return { title, reading: flat.length > 24 ? flat.slice(0, 24) + '…' : flat };
  }

  // MARK: - 自动检查

  hasUngroupedInk(): boolean {
    const grouped = new Set(this.store.board.groups.flatMap((g) => g.strokes));
    return this.store.board.strokes.some((s) => !grouped.has(s.id));
  }

  /** The toolbar switch. AI 辅助 分块方式: AI 识别分块 runs first when some ink has no group. */
  toggleAutoCheck(): void {
    if (this.job?.enablingAutoCheck) {
      this.cancelJob();
      return;
    }
    const on = !this.checker.state.enabled;
    if (on && !this.transcriber.isConfigured('check')) {
      this.askToConfigure('check');
      return;
    }
    if (on && this.settings.settings.segmentationMode === 'aiAssisted' && this.hasUngroupedInk() && !this.job && this.transcriber.isConfigured('segmentation')) {
      void this.runSegmentation(true);
      return;
    }
    this.checker.setEnabled(on);
    this.changed();
  }

  setAutoCheckEnabled(on: boolean): void {
    if (on !== this.checker.state.enabled) this.toggleAutoCheck();
  }

  setAutoRecheck(on: boolean): void {
    this.settings.update((s) => ({ ...s, autoRecheck: on }));
  }

  setPictureContextForCheck(on: boolean): void {
    this.settings.update((s) => ({ ...s, pictureContextForCheck: on }));
  }

  checkLatest(): boolean {
    const done = this.checker.checkLatest();
    this.changed();
    return done;
  }

  // MARK: - Jobs (局部转换, 全局转换, 识别分块)

  private startJob(kind: AiJobKind, message: string, enablingAutoCheck = false): AbortSignal | null {
    if (this.job) return null;
    this.jobController = new AbortController();
    this.job = { kind, message, enablingAutoCheck };
    this.changed();
    return this.jobController.signal;
  }

  private updateJob(message: string): void {
    if (!this.job) return;
    this.job = { ...this.job, message };
    this.changed();
  }

  private endJob(signal: AbortSignal): void {
    if (this.jobController?.signal !== signal) return;
    this.job = null;
    this.jobController = null;
    this.changed();
  }

  cancelJob(): void {
    if (!this.job) return;
    this.jobController?.abort();
    this.job = null;
    this.jobController = null;
    this.changed();
  }

  /** An error a settings page can fix: 「前往设置」 opens exactly that page. */
  private toastWithSettings(message: string, target: SettingsTarget): void {
    this.store.toast(message, 'error', 6000, { label: copy.actions.goToSettings, onClick: () => this.openSettings(target) });
  }

  /** `module` has no service or model yet. */
  private notConfigured(module: AIModule): void {
    this.toastWithSettings(copy.toasts.aiNotConfigured, { section: 'ai-modules', module });
  }

  /** The user just asked for `module`, which is not configured: 设置 opens on its card at once. */
  private askToConfigure(module: AIModule): void {
    this.store.toast(copy.toasts.aiNotConfigured, 'error', 4200);
    this.openSettings({ section: 'ai-modules', module });
  }

  private fail(error: unknown, module: AIModule): void {
    if (isCancelled(error)) return;
    if (error instanceof AINotConfiguredError) {
      this.notConfigured(error.module);
      return;
    }
    if (error instanceof AcpUnavailableError) {
      this.toastWithSettings(error.message, { section: 'ai-providers', providerId: this.settings.settings.routes[module].providerId });
      return;
    }
    this.store.toast(copy.toasts.aiRequestFailed(errorMessage(error).split('\n')[0]), 'error', 6000);
  }

  /** 局部转换: LaTeX of the formula in `rect`, copied to the clipboard. */
  async convertFormula(rect: Rect): Promise<string | null> {
    if (!this.transcriber.isConfigured('formula')) {
      this.notConfigured('formula');
      return null;
    }
    const signal = this.startJob('formula', copy.ai.formulaWorking);
    if (!signal) return null;
    try {
      const latex = await this.transcriber.transcribeFormula(this.store.board, rect, signal);
      if (signal.aborted) return null;
      if (latex === null) {
        this.store.toast(copy.toasts.formulaEmptyBox, 'info');
        return null;
      }
      let copied = true;
      await this.writeClipboard(latex).catch((error) => {
        console.warn('[sumink] clipboard write failed', error);
        copied = false;
      });
      const preview = latex.length > 48 ? latex.slice(0, 48) + '…' : latex;
      if (copied) this.store.toast(copy.toasts.formulaCopied(preview), 'success', 4200);
      else this.store.toast(copy.toasts.copyFailed, 'error');
      return latex;
    } catch (error) {
      this.fail(error, 'formula');
      return null;
    } finally {
      this.endJob(signal);
    }
  }

  /** 全局转换: Markdown of the whole board, shown in the result dialog. */
  async convertDocument(): Promise<DocumentResult | null> {
    if (this.store.snapshot().isEmpty) {
      this.store.toast(copy.toasts.emptyExport, 'error');
      return null;
    }
    const signal = this.startJob('document', copy.ai.documentWorking(1, 1));
    if (!signal) return null;
    try {
      const board = { ...this.store.board, ...(this.store.autoCheck ? { autoCheck: this.store.autoCheck } : {}) };
      const result = await this.transcriber.transcribeDocument(board, { useGroups: this.store.prefs.useAiGroups }, {
        signal,
        onProgress: (p) => this.updateJob(copy.ai.documentWorking(p.current, p.total)),
        reference: this.frozenReferences(),
      });
      if (signal.aborted) return null;
      // Desktop: a saved board also gets `<name>.md` next to it (macOS behaviour; 设置 can switch it off).
      let savedTo: string | null = null;
      const path = this.store.filePath;
      if (path && this.store.prefs.siblingMarkdown && this.platformInfo.supportsNativeFiles && result.markdown.trim()) {
        try {
          // The transcript of the last run is updated in place; attached material is never touched.
          const previous = loadTranscriptRecord(this.storage, path);
          const saved = await this.platform.saveSiblingMarkdown(path, result.markdown, {
            avoidPaths: this.attachedReferencePaths(),
            previousPath: previous?.path ?? null,
            previousSha256: previous?.sha256 ?? null,
          });
          savedTo = saved.path;
          if (saved.path && saved.sha256) saveTranscriptRecord(this.storage, path, { path: saved.path, sha256: saved.sha256 });
          this.store.toast(copy.toasts.markdownSavedSibling(saved.name || fileNameOfPath(saved.path)), 'success');
        } catch (error) {
          this.store.toast(copy.toasts.aiRequestFailed(errorMessage(error).split('\n')[0]), 'error', 6000);
        }
      }
      this.documentResult = { result, name: this.store.docName ?? copy.app.untitledBoard, savedTo };
      if (!savedTo) this.store.toast(copy.toasts.documentConverted, 'success');
      this.changed();
      return result;
    } catch (error) {
      this.fail(error, 'document');
      return null;
    } finally {
      this.endJob(signal);
    }
  }

  /** Where the attached references are on disk: as resolved here, and as recorded in the document. */
  private attachedReferencePaths(): string[] {
    const { items, boardPath } = this.referenceStore.snapshot();
    const paths = items.flatMap((item) => [item.localPath, boardJoined(boardPath, item.path) ?? item.path]);
    return [...new Set(paths.filter((p): p is string => typeof p === 'string' && p.trim() !== ''))];
  }

  closeDocumentResult(): void {
    this.documentResult = null;
    this.changed();
  }

  /** The 转换 menu item: 识别分块类型 (本地计算) or AI 识别分块 (AI 辅助). */
  recognizeBlocks(): void {
    if (this.settings.settings.segmentationMode === 'aiAssisted') void this.runSegmentation(false);
    else void this.runLabeling();
  }

  async runLabeling(): Promise<void> {
    if (!this.transcriber.isConfigured('segmentation')) {
      this.notConfigured('segmentation');
      return;
    }
    const signal = this.startJob('labeling', copy.ai.segmentationWorking);
    if (!signal) return;
    try {
      const board = this.store.board;
      const labels = await this.transcriber.labelBlocks(board, { useGroups: this.store.prefs.useAiGroups }, signal);
      if (signal.aborted) return;
      this.store.setLabels(labels);
      this.store.toast(copy.toasts.labelsApplied(labels.length), 'success');
    } catch (error) {
      this.fail(error, 'segmentation');
    } finally {
      this.endJob(signal);
    }
  }

  async runSegmentation(enablingAutoCheck: boolean): Promise<void> {
    if (!this.transcriber.isConfigured('segmentation')) {
      this.notConfigured('segmentation');
      return;
    }
    const signal = this.startJob('segmentation', copy.ai.segmentationWorking, enablingAutoCheck);
    if (!signal) return;
    try {
      // AI segmentation always starts from the geometric units (groups replace the old ones).
      const groups = await this.transcriber.segmentBlocks(this.store.board, { useGroups: false }, signal);
      if (signal.aborted) return;
      this.store.setGroups(groups);
      this.store.toast(copy.toasts.groupsApplied(groups.length), 'success');
    } catch (error) {
      if (!isCancelled(error) && !signal.aborted) this.fail(error, 'segmentation');
    } finally {
      const cancelled = signal.aborted;
      this.endJob(signal);
      // Cancelled: 自动检查 stays off. Failed: switched on with local segmentation.
      if (enablingAutoCheck && !cancelled) {
        this.checker.setEnabled(true);
        this.changed();
      }
    }
  }

  // MARK: - 局部提问

  /** Asks can be sent (the `ask` route is configured and reachable). */
  get askConfigured(): boolean {
    return this.transcriber.isConfigured('ask');
  }

  private ensureAskReady(): boolean {
    if (this.transcriber.isConfigured('ask')) return true;
    this.askToConfigure('ask');
    return false;
  }

  /** The selected strokes / pictures, split by kind (empty when nothing is selected). */
  private selectedTargets(): { strokeIds: string[]; imageIds: string[] } {
    const selection = this.store.selection;
    if (selection.size === 0) return { strokeIds: [], imageIds: [] };
    return {
      strokeIds: this.store.board.strokes.filter((s) => selection.has(s.id)).map((s) => s.id),
      imageIds: this.store.board.images.filter((im) => selection.has(im.id)).map((im) => im.id),
    };
  }

  /** Nothing selected: switch to the lasso and say what to do. */
  private requireSelection(message: string): boolean {
    if (this.store.selection.size > 0) return true;
    this.store.setTool('lasso');
    this.store.toast(message, 'info');
    return false;
  }

  /**
   * ✦ 提问 / Q / ⌘K on the current selection. Returns the new ask's id (the request runs in the
   * background), or null (nothing selected, or AI not configured).
   */
  askSelection(question = ''): string | null {
    if (!this.requireSelection(copy.ask.toasts.noSelectionAsk)) return null;
    if (!this.ensureAskReady()) return null;
    const targets = this.selectedTargets();
    const id = this.askManager.startAsk({ ...targets, question });
    if (!id) this.store.toast(copy.ask.toasts.noSelectionAsk, 'info');
    return id;
  }

  /** 「对此块提问」 in the 自动检查 details: the checked block, with its verdict as background. */
  askFromAutoCheck(tag: string, question = ''): string | null {
    const check = this.checker.result(tag);
    if (!check) return null;
    if (!this.ensureAskReady()) return null;
    const present = new Set(this.store.board.strokes.map((s) => s.id));
    const strokeIds = check.strokes.filter((id) => present.has(id));
    if (strokeIds.length === 0) return null;
    const issue = check.issues[0];
    const fromAutoCheck: FromAutoCheck = { tag, summary: issue ? issue.summary : check.reading };
    const id = this.askManager.startAsk({ strokeIds, imageIds: [], question, fromAutoCheck });
    if (id) {
      if (this.store.tool !== 'lasso') this.store.setTool('lasso');
      this.store.setSelection(strokeIds);
      this.closeDetails();
    }
    return id;
  }

  /** Σ 转 LaTeX / ⇧⌘L on the current selection: the preview bubble (`askManager.snapshot().latexPreview`). */
  async convertSelectionLatex(): Promise<string | null> {
    if (!this.requireSelection(copy.ask.toasts.noSelectionLatex)) return null;
    if (!this.transcriber.isConfigured('formula')) {
      this.askToConfigure('formula');
      return null;
    }
    const anchor = this.store.selectionBounds();
    if (!anchor) return null;
    return this.askManager.convertSelectionLatex(this.store.selection, anchor);
  }

  /** 钉在画布上: the note (created or updated), with a confirmation toast. */
  pinAsk(askId: string): PinnedNoteRecord | null {
    const note = this.askManager.pinAsk(askId);
    if (note) this.store.toast(copy.ask.toasts.pinned, 'success');
    return note;
  }

  /** 删除便签, with 「撤销」 (the ask's frame stays hidden either way — 1A). */
  removeNote(noteId: string): PinnedNoteRecord | null {
    const removed = this.store.removeNote(noteId);
    if (removed) {
      const document = this.store.documentSerial;
      const undo = () => {
        // The toast may outlive the document the note was on.
        if (document === this.store.documentSerial) this.store.upsertNote(removed);
      };
      this.store.toast(copy.ask.toasts.noteDeleted, 'info', 5000, { label: copy.ask.toasts.undo, onClick: undo });
    }
    return removed;
  }

  /** Copies text (an answer, a note, LaTeX) and confirms. */
  async copyText(text: string, message: string = copy.ask.toasts.copiedAnswer): Promise<boolean> {
    try {
      await this.writeClipboard(text);
      this.store.toast(message, 'success');
      return true;
    } catch (error) {
      console.warn('[sumink] clipboard write failed', error);
      this.store.toast(copy.toasts.copyFailed, 'error');
      return false;
    }
  }

  /** The current block layout (context crop of 局部提问). */
  private currentLayout(): LayoutResult | null {
    const overlay = this.store.layout;
    if (overlay) return { blocks: overlay.blocks, textHeight: overlay.textHeight };
    try {
      return this.store.engine.analyzeLayout(geometryView(this.store.board), { useGroups: this.store.prefs.useAiGroups });
    } catch {
      return null;
    }
  }

  // MARK: - 参考资料

  /** References frozen for a request starting now (null when none is attached). */
  frozenReferences(): FrozenReferenceSnapshot | null {
    return this.referenceStore.snapshot().items.length > 0 ? this.referenceStore.freezeSnapshot() : null;
  }

  private checkReferenceContext(): CheckReferenceContext | null {
    const frozen = this.frozenReferences();
    if (!frozen) return null;
    const allowTools = this.settings.settings.referenceToolsForCheck;
    const isAcp = this.transcriber.routeIsAcp('check');
    const native = this.transcriber.routeIsNativeAcp('check');
    return {
      frozen,
      allowTools,
      isAcp,
      ...(allowTools && native
        ? {
            prepareSandbox: () => {
              const hash = this.sandboxKey();
              return hash ? this.transcriber.prepareSandbox(hash, frozen) : Promise.resolve(null);
            },
          }
        : {}),
    };
  }

  /**
   * The ACP sandbox key of the open document: stable for a saved board (its path), per document
   * otherwise. Every sandbox prepared under one is cleaned up on switch / revoke / dispose.
   */
  docHash(): string {
    const epoch = this.store.documentEpoch;
    const path = this.store.filePath;
    const state = this.docHashState;
    if (state && state.path === path && (path !== null || state.epoch === epoch)) return state.hash;
    const seed = path ?? `untitled:${epoch}:${Date.now()}:${Math.random()}`;
    const hash = `doc-${fnv1a(seed)}${fnv1a(seed + '#')}`;
    this.docHashState = { epoch, path, hash };
    return hash;
  }

  /** `docHash` where agents run on this computer; null elsewhere. */
  private sandboxKey(): string | null {
    return this.platformInfo.supportsAcp ? this.docHash() : null;
  }

  private cleanupSandboxes(): void {
    if (this.sandboxFiles.size === 0) return;
    const hashes = [...this.sandboxFiles.keys()];
    this.sandboxFiles.clear();
    this.docHashState = null;
    for (const hash of hashes) void this.platform.cleanupAcpSandbox(hash).catch(() => undefined);
  }

  /** The new document's references (missing files get a gentle toast, nothing blocks opening). */
  private async loadReferences(): Promise<void> {
    const document = this.store.documentSerial;
    this.loadingContext += 1;
    try {
      await this.referenceStore.loadContext(this.store.context, this.store.filePath);
    } catch (error) {
      console.warn('[sumink] loading references failed', error);
    } finally {
      this.loadingContext -= 1;
    }
    if (document !== this.store.documentSerial) return;
    const missing = this.referenceStore.snapshot().items.filter((i) => i.missing);
    if (missing.length > 0) this.store.toast(copy.reference.toasts.missing(missing.map((i) => i.name).join('、')), 'info', 5200);
    this.changed();
  }

  /** The file just written still holds paths relative to its old location: `referencesChanged` marks it. */
  private async boardPathChanged(): Promise<void> {
    const document = this.store.documentSerial;
    await this.contextLoad;
    if (document === this.store.documentSerial) await this.referenceStore.setBoardPath(this.store.filePath);
  }

  private referencesChanged(): void {
    if (this.loadingContext > 0 || this.referenceDocument !== this.store.documentSerial) return;
    this.syncContext();
    this.changed();
  }

  /**
   * `referenceStore` → `store.context` (saved in `.sumink`). Attaching, removing or moving references
   * (or new content in one) flags the file as edited. Reader position, panel state and what was only
   * read out of the files (outline, page and character counts) are saved without flagging it.
   */
  private syncContext(): void {
    const next = this.referenceStore.toContextRecord() ?? null;
    const previous = this.store.context;
    const materialChange = attachedMaterial(previous) !== attachedMaterial(next);
    if (materialChange) this.checker.referencesDidChange();
    this.store.setContext(next, { markDirty: materialChange });
  }

  private referenceFailed(error: unknown): void {
    if (isCancelled(error)) return;
    this.store.toast(copy.reference.toasts.readFailed(copy.reference.popover.title, errorMessage(error).split('\n')[0]), 'error', 5200);
  }

  private reportAttached(added: readonly ReferenceRuntimeItem[]): void {
    const scan = this.referenceStore.snapshot().lastScan;
    if (scan?.truncated) this.store.toast(copy.reference.toasts.folderTruncated(REFERENCE_LIMITS.maxFiles), 'info', 5200);
    if (added.length === 1) this.store.toast(copy.reference.toasts.attached(added[0].name), 'success');
    else if (added.length > 1) this.store.toast(copy.reference.toasts.attached(`${added[0].name} 等 ${added.length} 份`), 'success');
  }

  /** 添加文件 (picker, or files dropped on the desktop / chosen elsewhere). */
  async attachReferenceFiles(scan?: Parameters<ReferenceStore['attachFiles']>[0]): Promise<ReferenceRuntimeItem[]> {
    try {
      await this.contextLoad;
      const added = await this.referenceStore.attachFiles(scan);
      this.reportAttached(added);
      return added;
    } catch (error) {
      this.referenceFailed(error);
      return [];
    }
  }

  /** 添加文件夹 (desktop: scanned with the depth / count / size limits). */
  async attachReferenceFolder(folder?: Parameters<ReferenceStore['attachFolder']>[0]): Promise<ReferenceRuntimeItem[]> {
    try {
      await this.contextLoad;
      const added = await this.referenceStore.attachFolder(folder);
      this.reportAttached(added);
      return added;
    } catch (error) {
      this.referenceFailed(error);
      return [];
    }
  }

  /** Native drop (desktop): dropped files and folders. */
  async attachReferencePaths(paths: readonly string[]): Promise<ReferenceRuntimeItem[]> {
    try {
      // A board dropped together with its material is still restoring its own references.
      await this.contextLoad;
      const added = await this.referenceStore.attachPaths(paths);
      this.reportAttached(added);
      return added;
    } catch (error) {
      this.referenceFailed(error);
      return [];
    }
  }

  /** 刷新文件夹: a new atomic snapshot of every attached folder. */
  async refreshReferenceFolders(): Promise<boolean> {
    try {
      await this.contextLoad;
      const document = this.store.documentSerial;
      const result = await this.referenceStore.refreshFolders();
      if (!result.supported || document !== this.store.documentSerial) return false;
      if (result.unavailable.length > 0) this.store.toast(copy.reference.toasts.folderUnavailable(result.unavailable.join('、')), 'error', 5200);
      else this.store.toast(copy.reference.toasts.refreshed, 'success');
      return true;
    } catch (error) {
      this.referenceFailed(error);
      return false;
    }
  }

  removeReferenceRoot(rootId: string): void {
    const root = this.referenceStore.snapshot().roots.find((r) => r.id === rootId);
    this.referenceStore.removeRoot(rootId);
    if (root) this.store.toast(copy.reference.toasts.removed(root.name), 'info');
  }

  removeReferenceItem(refId: string): void {
    const item = this.referenceStore.item(refId);
    this.referenceStore.removeItem(refId);
    if (item) this.store.toast(copy.reference.toasts.removed(item.name), 'info');
  }

  /** 重新定位…: binds a missing / unauthorized reference to a file the user picks. */
  async relocateReferenceItem(refId: string, scan?: Parameters<ReferenceStore['relocateItem']>[1]): Promise<boolean> {
    try {
      await this.contextLoad;
      return await this.referenceStore.relocateItem(refId, scan);
    } catch (error) {
      this.referenceFailed(error);
      return false;
    }
  }

  /** Detaches every reference (and revokes any sandbox built from them). */
  clearReferences(): void {
    this.referenceStore.clear();
    this.checker.revokeReferenceTools();
    this.cleanupSandboxes();
  }

  /**
   * 「撤销」 of an authorized path. Agents lose the copies they were given of its files too, also of
   * files that have been detached from the board since.
   */
  revokeReferencePath(path: string): void {
    const { lost, saved } = this.referenceStore.revokeAuthorization(path);
    const copied = [...this.sandboxFiles.values()].flatMap((files) => [...files]);
    if (lost.length > 0 || copied.some((file) => !this.referenceStore.isAuthorized(file))) {
      this.checker.revokeReferenceTools();
      this.cleanupSandboxes();
    }
    if (saved) this.store.toast(copy.settings.storage.revoked, 'success');
    else this.store.toast(copy.settings.storage.revokedForNow, 'error', 6000);
  }

  /** What the clean-up of reference copies has to know about the open board and other tabs. */
  copyCleanupContext(cache: ReferenceByteCache, drafts: () => Promise<unknown[]>): CopyCleanupContext {
    return {
      cache,
      drafts,
      // `store.context` as well: the references may still be loading.
      openBoard: () => [...this.referenceStore.snapshot().items, ...(this.store.context?.items ?? [])].flatMap((item) => item.sha256 ?? []),
      // The mobile app has one window.
      otherTabs: () => (this.platformInfo.runtime === 'tauri' ? Promise.resolve('none') : this.store.otherTabs()),
    };
  }

  /** The reader shows `refId` at `page` / `anchor` (the L1 focus). */
  setReferenceActiveView(refId: string | undefined, page?: number, anchor?: string): void {
    this.referenceStore.setActiveView(refId, page, anchor);
  }

  setReferencePanelState(patch: { open?: boolean; side?: 'left' | 'right'; width?: number }): void {
    this.referenceStore.setPanelState(patch);
  }

  get references(): ReferenceSnapshot {
    return this.referenceStore.snapshot();
  }

  /** The L2 switch of 局部提问 / 自动检查 (switching off revokes immediately). */
  toggleReferenceTools(kind: ReferenceToolsKind, on?: boolean): void {
    const key = kind === 'ask' ? 'referenceToolsForAsk' : 'referenceToolsForCheck';
    const next = on ?? !this.settings.settings[key];
    if (next === this.settings.settings[key]) return;
    this.settings.update((s) => ({ ...s, [key]: next }));
  }

  // MARK: - Export

  /**
   * The board's notes as temporary pictures for 导出 PDF (`PdfExportOptions.overlayImages`) — never
   * written into the document. The Canvas 2D fallback is announced once per export.
   */
  async preparePinnedNotesForExport(options: Omit<RasterizeNotesOptions, 'onFallback'> = {}): Promise<BoardImageRecord[]> {
    const notes = this.store.notes;
    if (notes.length === 0) return [];
    let fellBack = false;
    const images = await rasterizePinnedNotes(notes, this.store.engine, { ...options, onFallback: () => (fellBack = true) });
    if (fellBack) this.store.toast(copy.ask.pinnedNote.fallbackRasterNotice.pdf, 'info', 4200);
    return images;
  }

  // MARK: - Settings window

  /** Opens 设置 (功能与模型 unless a page or card is named). */
  openSettings(target: SettingsTarget = { section: 'ai-modules' }): void {
    this.settingsNavigator.open(target);
  }
}

const SECRET_ERRORS: Record<SecretOperation, string> = {
  read: copy.toasts.secretReadFailed,
  write: copy.toasts.secretWriteFailed,
  delete: copy.toasts.secretDeleteFailed,
};

/** The Bridge client configuration (a change invalidates the last connection test). */
function bridgeKey(settings: AISettings): string {
  const b = settings.bridge;
  return JSON.stringify([b.enabled, b.url.trim(), b.token.trim(), b.routeOpenAi]);
}

/** The attached files and folders themselves, without what is derived from reading them. */
function attachedMaterial(context: BoardContextRecord | null): string {
  return JSON.stringify([
    (context?.roots ?? []).map((r) => [r.id, r.kind, r.path, r.name]),
    (context?.items ?? []).map((i) => [i.id, i.kind, i.sourceKind, i.path, i.relativePath, i.sha256, i.size, i.name]),
  ]);
}

/**
 * What the desktop's Bridge lets paired devices do: the agent commands (as a set) and, when open to
 * the LAN, private OpenAI-compatible hosts. A change means the running server must restart.
 */
function bridgeAccessKey(settings: AISettings): string {
  const targets = configuredAcpTargets(settings).map((t) => JSON.stringify([t.command, t.arguments]));
  return JSON.stringify([targets.sort(), settings.bridge.allowPrivateOpenai]);
}

function portOfUrl(url: string | null | undefined): number | null {
  try {
    return url ? Number(new URL(url).port) || null : null;
  } catch {
    return null;
  }
}

const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

/** 32-bit FNV-1a, 8 hex digits (sandbox keys: `[A-Za-z0-9_-]` only). */
function fnv1a(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}
