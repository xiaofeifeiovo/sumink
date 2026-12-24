/**
 * Tauri v2 adapter (desktop: macOS / Windows / Linux; mobile: iPadOS / Android). Talks to the Rust
 * side through the IPC command names of STAGE3_CONTRACT §4.
 *
 * No `@tauri-apps/api` dependency: a tiny typed helper over `window.__TAURI_INTERNALS__` (the same
 * primitives `@tauri-apps/api/core#invoke` and `@tauri-apps/api/event#listen` use) keeps the Web
 * build free of Tauri code paths and avoids the tauri-cli JS ↔ Rust version-match check.
 *
 * Mobile shells have no native dialogs or keychain in the contract, so those calls fall back to the
 * web adapter (Web Share sheet, `localStorage`).
 */
import { normalizeSuminkFileName } from '../model/fileIO';
import type { PdfExportOptions } from '../wasm/contract';
import {
  type AcpSandboxEntry,
  type AcpSandboxResult,
  type CreateBoardFileOptions,
  type NativeDropEvent,
  type ReferenceByteSource,
  type ReferenceFolderDto,
  type ReferenceScanResult,
  MENU_ACTION_EVENT,
  MENU_ACTIONS,
  OPEN_FILE_EVENT,
  type AcpConversationOpenRequest,
  type AcpConversationSendRequest,
  type AcpModelCatalog,
  type AcpPresetDto,
  type AcpSendRequest,
  type AcpTargetRequest,
  BEFORE_QUIT_EVENT,
  type BridgeStartRequest,
  type BridgeStatusDto,
  type MenuAction,
  type NativeFile,
  type OpenAiProxyRequest,
  type OpenAiProxyResponse,
  type PlatformAdapter,
  type PlatformEventHandlers,
  type PlatformInfo,
  type PlatformInfoDto,
  type SaveBinaryOptions,
  type SaveBoardOptions,
  type SavedFile,
  type SavedSiblingMarkdown,
  type SaveSiblingMarkdownOptions,
  type SaveTextOptions,
} from './types';

// MARK: - IPC helper

export interface TauriIpc {
  invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>;
  /** Subscribes to an app-wide event; resolves with an unlisten function. */
  listen<T>(event: string, handler: (payload: T) => void): Promise<() => void>;
}

interface TauriInternals {
  invoke(command: string, args?: Record<string, unknown>, options?: unknown): Promise<unknown>;
  transformCallback(callback: (message: unknown) => void, once?: boolean): number;
  unregisterCallback?(id: number): void;
}

interface TauriWindow {
  __TAURI_INTERNALS__?: TauriInternals;
  __TAURI_EVENT_PLUGIN_INTERNALS__?: { unregisterListener?(event: string, eventId: number): void };
}

const tauriWindow = (): TauriWindow | null => (typeof window === 'undefined' ? null : (window as unknown as TauriWindow));

/** True inside a Tauri v2 webview (desktop or mobile). */
export function isTauriRuntime(): boolean {
  const w = tauriWindow();
  return !!w && '__TAURI_INTERNALS__' in w && !!w.__TAURI_INTERNALS__;
}

/** The IPC bridge of the current webview (throws outside Tauri). */
export function internalsIpc(): TauriIpc {
  const w = tauriWindow();
  const internals = w?.__TAURI_INTERNALS__;
  if (!w || !internals) throw new Error('Tauri runtime not available');
  return {
    invoke: <T>(command: string, args?: Record<string, unknown>) => internals.invoke(command, args ?? {}) as Promise<T>,
    async listen<T>(event: string, handler: (payload: T) => void) {
      const callbackId = internals.transformCallback((message) => handler((message as { payload: T }).payload));
      const eventId = (await internals.invoke('plugin:event|listen', { event, target: { kind: 'Any' }, handler: callbackId })) as number;
      return () => {
        w.__TAURI_EVENT_PLUGIN_INTERNALS__?.unregisterListener?.(event, eventId);
        void internals.invoke('plugin:event|unlisten', { event, eventId }).catch(() => undefined);
      };
    },
  };
}

// MARK: - Adapter

const SUMINK_FILTER = { filterName: 'Sumink', extensions: ['sumink'] };

/** Tauri v2 webview drag-and-drop events (`@tauri-apps/api` `TauriEvent.DRAG_*`). */
export const NATIVE_DRAG_EVENTS = {
  enter: 'tauri://drag-enter',
  over: 'tauri://drag-over',
  drop: 'tauri://drag-drop',
  leave: 'tauri://drag-leave',
} as const;

type DragPayload = { paths?: unknown; position?: { x?: unknown; y?: unknown } } | null | undefined;

/**
 * Tauri labels every drag position "physical", but wry passes on whatever the OS view reports:
 * AppKit points on macOS and GTK widget coordinates on Linux are already logical pixels (= CSS
 * pixels); only WebView2 reports device pixels.
 */
export function dragPositionScale(os: PlatformInfo['os'], devicePixelRatio: number): number {
  return os === 'windows' ? devicePixelRatio : 1;
}

/** Drag position (in units of `1 / scale` CSS pixels) → CSS pixels of the webview. */
function cssPosition(payload: DragPayload, scale: number): { x: number; y: number } {
  const x = Number(payload?.position?.x);
  const y = Number(payload?.position?.y);
  const s = scale > 0 ? scale : 1;
  return { x: Number.isFinite(x) ? x / s : 0, y: Number.isFinite(y) ? y / s : 0 };
}

const stringPaths = (payload: DragPayload): string[] =>
  Array.isArray(payload?.paths) ? payload.paths.filter((p): p is string => typeof p === 'string') : [];

/** `read_reference_bytes` answers with an `ArrayBuffer` (raw IPC body); tolerate a JSON byte array. */
function bytesOf(value: ArrayBuffer | ArrayBufferView | number[] | null | undefined): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (Array.isArray(value)) return Uint8Array.from(value);
  return new Uint8Array();
}

function isMenuAction(value: unknown): value is MenuAction {
  return typeof value === 'string' && (MENU_ACTIONS as readonly string[]).includes(value);
}

export interface TauriAdapterOptions {
  ipc?: TauriIpc;
  /** Used for what a mobile shell has no native command for (dialogs, keychain). */
  fallback: PlatformAdapter;
  /** CSS-to-physical pixel ratio for native drop positions (default: `window.devicePixelRatio`). */
  devicePixelRatio?: () => number;
}

export function createTauriAdapter(options: TauriAdapterOptions): PlatformAdapter {
  const ipc = options.ipc ?? internalsIpc();
  const web = options.fallback;
  let infoPromise: Promise<PlatformInfo> | null = null;

  const info = (): Promise<PlatformInfo> => {
    if (!infoPromise) {
      infoPromise = ipc.invoke<PlatformInfoDto>('platform_info').then(
        (dto): PlatformInfo => ({
          runtime: 'tauri',
          os: dto.platform,
          isMobile: dto.isMobile,
          supportsAcp: dto.supportsAcp,
          supportsKeychain: dto.supportsKeychain,
          supportsBridgeServer: dto.supportsBridgeServer,
          supportsNativeFiles: !dto.isMobile,
        }),
      );
      infoPromise.catch(() => {
        infoPromise = null;
      });
    }
    return infoPromise;
  };
  const keychain = async () => (await info()).supportsKeychain;
  const nativeFiles = async () => (await info()).supportsNativeFiles;
  /** `sumink://…` listeners still being registered (`takePendingOpenFiles` waits for them). */
  const pendingListeners = new Set<Promise<void>>();
  /** IPC arguments of a call that can be cancelled by `requestId` (sent beside `request`). */
  const cancellable = (request: object, requestId?: string): Record<string, unknown> => (requestId ? { request, requestId } : { request });
  const pixelRatio = options.devicePixelRatio ?? (() => (typeof window !== 'undefined' && window.devicePixelRatio) || 1);
  const toBytes = (value: number[] | Uint8Array | null): Uint8Array | null =>
    value === null || value === undefined ? null : value instanceof Uint8Array ? value : Uint8Array.from(value);

  return {
    info,

    async getSecret(account) {
      if (!(await keychain())) return web.getSecret(account);
      return (await ipc.invoke<string | null>('keychain_get', { account })) ?? null;
    },
    async setSecret(account, secret) {
      if (!(await keychain())) return web.setSecret(account, secret);
      await ipc.invoke<void>('keychain_set', { account, secret });
    },
    async deleteSecret(account) {
      if (!(await keychain())) return web.deleteSecret(account);
      await ipc.invoke<void>('keychain_delete', { account });
    },

    openAiRequest: (request: OpenAiProxyRequest, _fetchFn, requestId) =>
      ipc.invoke<OpenAiProxyResponse>('openai_http_request', cancellable(request, requestId)),
    openAiCancel: (requestId: string) => ipc.invoke<void>('openai_cancel', { requestId }),

    acpPresets: () => ipc.invoke<AcpPresetDto[]>('acp_presets'),
    acpCatalog: (request: AcpTargetRequest, requestId) => ipc.invoke<AcpModelCatalog>('acp_catalog', cancellable(request, requestId)),
    acpSend: (request: AcpSendRequest, requestId) => ipc.invoke<string>('acp_send', cancellable(request, requestId)),
    acpConversationOpen: (request: AcpConversationOpenRequest, requestId) =>
      ipc.invoke<string>('acp_conversation_open', cancellable(request, requestId)),
    acpConversationSend: (request: AcpConversationSendRequest, requestId) =>
      ipc.invoke<string>('acp_conversation_send', cancellable(request, requestId)),
    acpConversationClose: (conversationId: string) => ipc.invoke<void>('acp_conversation_close', { conversationId }),
    acpCancel: (requestId: string) => ipc.invoke<void>('acp_cancel', { requestId }),
    acpPrune: (active: AcpTargetRequest[]) => ipc.invoke<void>('acp_prune', { active }),

    bridgeStatus: () => ipc.invoke<BridgeStatusDto>('bridge_status'),
    bridgeStart: (request: BridgeStartRequest) => ipc.invoke<BridgeStatusDto>('bridge_start', { request }),
    bridgeStop: () => ipc.invoke<BridgeStatusDto>('bridge_stop'),

    async openBoardFile() {
      if (!(await nativeFiles())) return web.openBoardFile();
      return ipc.invoke<NativeFile | null>('file_open_dialog');
    },
    async readBoardPath(path) {
      return ipc.invoke<NativeFile>('file_read_path', { path });
    },
    async saveBoardFile(opts: SaveBoardOptions) {
      if (!(await nativeFiles())) return web.saveBoardFile(opts);
      const suggestedName = normalizeSuminkFileName(opts.suggestedName);
      return ipc.invoke<SavedFile | null>('file_save_text', {
        path: opts.saveAs ? null : opts.path ?? null,
        suggestedName,
        ...SUMINK_FILTER,
        content: opts.content,
      });
    },
    saveSiblingMarkdown: (boardPath: string, content: string, opts: SaveSiblingMarkdownOptions = {}) =>
      ipc.invoke<SavedSiblingMarkdown>('file_save_sibling_markdown', {
        boardPath,
        content,
        avoidPaths: opts.avoidPaths ?? [],
        previousPath: opts.previousPath ?? null,
        previousSha256: opts.previousSha256 ?? null,
        overwrite: opts.overwrite ?? false,
      }),
    async saveTextFile(opts: SaveTextOptions) {
      if (!(await nativeFiles())) return web.saveTextFile(opts);
      return ipc.invoke<SavedFile | null>('file_save_text', {
        path: null,
        suggestedName: opts.suggestedName,
        filterName: opts.filterName,
        extensions: opts.extensions,
        content: opts.content,
      });
    },
    async saveBinaryFile(opts: SaveBinaryOptions) {
      if (!(await nativeFiles())) return web.saveBinaryFile(opts);
      return ipc.invoke<SavedFile | null>('file_save_bytes', {
        suggestedName: opts.suggestedName,
        filterName: opts.filterName,
        extensions: opts.extensions,
        bytes: Array.from(opts.bytes),
      });
    },
    async exportPdfNative(boardJson: string, options?: PdfExportOptions) {
      return toBytes(await ipc.invoke<number[] | null>('export_pdf_native', { boardJson, options: options ?? null }));
    },
    async takePendingOpenFiles() {
      // The app starts sending window events (open-file, before-quit) once this command was called.
      await Promise.all(pendingListeners);
      return ipc.invoke<string[]>('take_pending_open_files');
    },
    confirmQuitReady: () => ipc.invoke<void>('confirm_quit_ready'),

    subscribeEvents(handlers: PlatformEventHandlers) {
      let disposed = false;
      const unlisteners: Array<() => void> = [];
      const add = (pending: Promise<() => void>) => {
        const registered: Promise<void> = pending
          .then(
            (off) => (disposed ? off() : void unlisteners.push(off)),
            (error) => console.warn('[sumink] tauri listen failed', error),
          )
          .finally(() => pendingListeners.delete(registered));
        pendingListeners.add(registered);
      };
      if (handlers.openFile) {
        const onOpen = handlers.openFile;
        add(ipc.listen<{ path?: unknown }>(OPEN_FILE_EVENT, (payload) => typeof payload?.path === 'string' && onOpen(payload.path)));
      }
      if (handlers.menuAction) {
        const onMenu = handlers.menuAction;
        add(ipc.listen<{ action?: unknown }>(MENU_ACTION_EVENT, (payload) => isMenuAction(payload?.action) && onMenu(payload.action)));
      }
      if (handlers.beforeQuit) {
        const onQuit = handlers.beforeQuit;
        add(ipc.listen<unknown>(BEFORE_QUIT_EVENT, () => onQuit()));
      }
      return () => {
        disposed = true;
        unlisteners.splice(0).forEach((off) => off());
      };
    },

    // MARK: Reference material

    async pickReferenceFiles() {
      if (!(await nativeFiles())) return web.pickReferenceFiles();
      return ipc.invoke<ReferenceScanResult>('pick_reference_files');
    },
    async pickReferenceFolder() {
      if (!(await nativeFiles())) return web.pickReferenceFolder();
      return ipc.invoke<ReferenceFolderDto | null>('pick_reference_folder');
    },
    scanReferenceSources: (roots: string[]) => ipc.invoke<ReferenceScanResult>('scan_reference_sources', { roots }),
    async readReferenceBytes(source: ReferenceByteSource, maxBytes?: number) {
      // Mobile shells import through the browser path (no file paths): bytes live in IndexedDB.
      if (!source.path) return web.readReferenceBytes(source, maxBytes);
      return bytesOf(await ipc.invoke<ArrayBuffer | number[]>('read_reference_bytes', { path: source.path, maxBytes: maxBytes ?? null }));
    },
    async readImageBytes(path: string, maxBytes?: number) {
      return bytesOf(await ipc.invoke<ArrayBuffer | number[]>('read_image_bytes', { path, maxBytes: maxBytes ?? null }));
    },
    async createBoardFile(opts: CreateBoardFileOptions) {
      if (!(await nativeFiles())) return web.createBoardFile(opts);
      return ipc.invoke<SavedFile | null>('create_board_file', {
        suggestedDir: opts.suggestedDir ?? null,
        suggestedName: opts.suggestedName,
        content: opts.content,
      });
    },
    prepareAcpSandbox: (docHash: string, entries: AcpSandboxEntry[]) => ipc.invoke<AcpSandboxResult>('prepare_acp_sandbox', { docHash, entries }),
    cleanupAcpSandbox: (docHash: string) => ipc.invoke<void>('cleanup_acp_sandbox', { docHash }),
    computeRelativePath: async (boardPath: string, targetPath: string) =>
      (await ipc.invoke<string | null>('compute_relative_path', { boardPath, targetPath })) ?? null,
    resolveReferencePath: async (boardPath: string | null, relPath: string | null, absPath: string | null) =>
      (await ipc.invoke<string | null>('resolve_reference_path', { boardPath, relPath, absPath })) ?? null,
    revealInFolder: (path: string) => ipc.invoke<void>('reveal_in_folder', { path }),
    setMenuItemEnabled: (action: MenuAction, enabled: boolean) => ipc.invoke<void>('menu_set_enabled', { action, enabled }),

    async writeClipboardText(text: string) {
      try {
        await ipc.invoke<void>('clipboard_write_text', { text });
      } catch (error) {
        console.warn('[sumink] native clipboard failed, using the webview', error);
        await web.writeClipboardText(text);
      }
    },

    subscribeNativeDrop(handler: (event: NativeDropEvent) => void) {
      let disposed = false;
      const unlisteners: Array<() => void> = [];
      // What a drag position means depends on the OS, so it is known before the first event arrives.
      const os = info().then(
        (value) => value.os,
        (): PlatformInfo['os'] => 'web',
      );
      const add = async <T>(event: string, map: (payload: T, position: { x: number; y: number }) => NativeDropEvent) => {
        try {
          const platformOs = await os;
          if (disposed) return;
          const off = await ipc.listen<T>(event, (payload) => {
            const position = cssPosition(payload as DragPayload, dragPositionScale(platformOs, pixelRatio()));
            if (!disposed) handler(map(payload, position));
          });
          if (disposed) off();
          else unlisteners.push(off);
        } catch (error) {
          console.warn('[sumink] tauri drag-drop listen failed', error);
        }
      };
      void add<DragPayload>(NATIVE_DRAG_EVENTS.enter, (p, position) => ({ type: 'enter', paths: stringPaths(p), position }));
      void add<DragPayload>(NATIVE_DRAG_EVENTS.over, (_p, position) => ({ type: 'over', position }));
      void add<DragPayload>(NATIVE_DRAG_EVENTS.drop, (p, position) => ({ type: 'drop', paths: stringPaths(p), position }));
      void add<DragPayload>(NATIVE_DRAG_EVENTS.leave, () => ({ type: 'leave' }));
      return () => {
        disposed = true;
        unlisteners.splice(0).forEach((off) => off());
      };
    },
  };
}
