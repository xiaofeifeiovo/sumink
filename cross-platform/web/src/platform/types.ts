/**
 * Runtime abstraction shared by the Web / PWA build and the Tauri v2 desktop & mobile shells.
 * Wire DTOs mirror `cross-platform/contracts/STAGE3_CONTRACT.md` §2 verbatim (JSON camelCase), so
 * the same shapes travel over Tauri IPC (`invoke`) and the Local Companion Bridge REST API.
 */
import type { PdfExportOptions } from '../wasm/contract';

// MARK: - Platform

export type PlatformRuntime = 'web' | 'tauri';
export type PlatformOs = 'macos' | 'windows' | 'linux' | 'ios' | 'android' | 'web';

export interface PlatformInfo {
  runtime: PlatformRuntime;
  os: PlatformOs;
  /** iPadOS / Android (Tauri mobile), or a touch-first mobile browser. */
  isMobile: boolean;
  /** Local ACP agents can be spawned by this runtime (Tauri desktop). */
  supportsAcp: boolean;
  /** API keys live in the OS keychain (never in `localStorage`). */
  supportsKeychain: boolean;
  /** This runtime can host the Local Companion Bridge (Tauri desktop). */
  supportsBridgeServer: boolean;
  /** Native open / save dialogs with real file paths (Tauri desktop). */
  supportsNativeFiles: boolean;
}

/** `platform_info` IPC reply (contract §4). */
export interface PlatformInfoDto {
  platform: 'macos' | 'windows' | 'linux' | 'ios' | 'android';
  isMobile: boolean;
  supportsAcp: boolean;
  supportsKeychain: boolean;
  supportsBridgeServer: boolean;
}

// MARK: - Wire DTOs (contract §2)

/** §2.1 — a prompt piece on the wire (the app's internal `PromptPart` uses `base64`). */
export type PromptPart = { type: 'text'; text: string } | { type: 'png'; dataBase64: string };

/** §2.2 */
export interface AcpConfigValue {
  value: string;
  name: string;
}

/** §2.2 */
export interface AcpModelCatalog {
  models: AcpConfigValue[];
  defaultModel?: string | null;
  thoughtLevels?: Record<string, AcpConfigValue[]>;
}

/** §2.3 */
export interface AcpPresetDto {
  id: string;
  name: string;
  command: string;
  arguments: string;
  available: boolean;
  resolvedPath?: string | null;
  isNpx: boolean;
}

/** §2.4 */
export interface AcpTargetRequest {
  command: string;
  arguments: string;
}

export interface AcpSendRequest extends AcpTargetRequest {
  model: string;
  thoughtLevel: string;
  parts: PromptPart[];
  /** Per-document read-only reference copy (`prepareAcpSandbox`); omitted / `null` = no file access. */
  sandboxDir?: string | null;
}

export interface AcpConversationOpenRequest extends AcpTargetRequest {
  model: string;
  thoughtLevel: string;
  /** Per-document read-only reference copy (`prepareAcpSandbox`); omitted / `null` = no file access. */
  sandboxDir?: string | null;
}

export interface AcpConversationSendRequest {
  conversationId: string;
  parts: PromptPart[];
}

/** §2.5 */
export interface OpenAiProxyRequest {
  baseUrl: string;
  path: string;
  method: 'GET' | 'POST';
  apiKey?: string | null;
  body?: unknown;
}

/** §2.5 — always delivered as HTTP 200 by the Bridge; `status` is the upstream status. */
export interface OpenAiProxyResponse {
  status: number;
  contentType?: string | null;
  body: string;
}

/** §2.6 */
export interface BridgeStartRequest {
  port: number;
  lan: boolean;
  token: string | null;
  /** The only agent commands paired devices may run (everything else answers 403). */
  allowedTargets?: AcpTargetRequest[];
  /**
   * Whether paired devices may reach OpenAI-compatible services on this computer or its private
   * network. `null` / omitted: only while `lan` is off.
   */
  allowPrivateOpenai?: boolean | null;
}

export interface BridgeStatusDto {
  running: boolean;
  bindAddress?: string | null;
  localUrl?: string | null;
  lanUrls: string[];
  lanEnabled: boolean;
  token?: string | null;
}

// MARK: - Files (contract §4)

export interface NativeFile {
  /** Absolute path on desktop; "" in the browser. */
  path: string;
  name: string;
  content: string;
  /** Browser File System Access handle ("保存" rewrites the same file), when available. */
  handle?: unknown;
}

export interface SavedFile {
  path: string;
  name: string;
  handle?: unknown;
}

/** Result of `saveSiblingMarkdown`; `sha256` is the digest of the bytes written. */
export interface SavedSiblingMarkdown extends SavedFile {
  sha256?: string;
}

export interface SaveSiblingMarkdownOptions {
  /** Files that must never be written, whatever their name (e.g. attached reference material). */
  avoidPaths?: string[];
  /** The transcript written last time: rewritten in place while its content is still `previousSha256`. */
  previousPath?: string | null;
  previousSha256?: string | null;
  /** Replace an existing `<board>.md` that Sumink did not write. */
  overwrite?: boolean;
}

export interface SaveBoardOptions {
  /** Existing file path (desktop) — written in place unless `saveAs`. */
  path?: string | null;
  /** Existing browser handle — written in place unless `saveAs`. */
  handle?: unknown;
  suggestedName: string;
  content: string;
  saveAs: boolean;
}

export interface SaveBinaryOptions {
  suggestedName: string;
  filterName: string;
  extensions: string[];
  bytes: Uint8Array;
  mimeType: string;
}

export interface SaveTextOptions {
  suggestedName: string;
  filterName: string;
  extensions: string[];
  content: string;
  mimeType: string;
}

export type MenuAction =
  | 'new'
  | 'new-in-folder'
  | 'new-from-reference'
  | 'open'
  | 'save'
  | 'save-as'
  | 'export-png'
  | 'export-pdf'
  | 'settings'
  | 'toggle-grid'
  | 'toggle-blocks'
  | 'toggle-reference-panel'
  /** 「选区转 LaTeX」(⇧⌘L): acts on the current selection. */
  | 'formula'
  /** 「对选区提问…」(⌘K). */
  | 'ask-selection'
  /** 「问答记录」. */
  | 'ask-history'
  | 'document'
  | 'segment'
  | 'toggle-autocheck'
  | 'shortcuts';

/** Every `MenuAction` (same set as `menu.rs` `MENU_ACTIONS`). */
export const MENU_ACTIONS: readonly MenuAction[] = [
  'new',
  'new-in-folder',
  'new-from-reference',
  'open',
  'save',
  'save-as',
  'export-png',
  'export-pdf',
  'settings',
  'toggle-grid',
  'toggle-blocks',
  'toggle-reference-panel',
  'formula',
  'ask-selection',
  'ask-history',
  'document',
  'segment',
  'toggle-autocheck',
  'shortcuts',
];

export interface PlatformEventHandlers {
  /** `sumink://open-file` — a `.sumink` or legacy `.inkboard` opened from Finder / Explorer while running. */
  openFile?(path: string): void;
  /** `sumink://menu-action` — a native menu command. */
  menuAction?(action: MenuAction): void;
  /**
   * `sumink://before-quit` — the desktop app waits (a few seconds at most) for `confirmQuitReady()`
   * so the last edits can be written.
   */
  beforeQuit?(): void;
}

export const OPEN_FILE_EVENT = 'sumink://open-file';
export const MENU_ACTION_EVENT = 'sumink://menu-action';
export const BEFORE_QUIT_EVENT = 'sumink://before-quit';

// MARK: - Reference material (参考资料)

export type ReferenceFileKind = 'pdf' | 'markdown' | 'text';

/** Hard limits shared with `apps/tauri/src-tauri/src/references.rs`. */
export const REFERENCE_LIMITS = {
  /** Folder levels walked below a picked root. */
  maxDepth: 3,
  maxFiles: 40,
  maxFileBytes: 50 * 1024 * 1024,
  /** One document's ACP sandbox copy. */
  maxSandboxBytes: 150 * 1024 * 1024,
} as const;

/** Allowed reference extensions (lower-case, no dot). */
export const REFERENCE_EXTENSIONS = ['pdf', 'md', 'markdown', 'txt', 'tex'] as const;

/** `pdf` / `markdown` / `text` for an allowed file name, else `null`. */
export function referenceKindOfName(name: string): ReferenceFileKind | null {
  const match = /\.([^./\\]+)$/.exec(name);
  const ext = match ? match[1].toLowerCase() : '';
  if (ext === 'pdf') return 'pdf';
  if (ext === 'md' || ext === 'markdown') return 'markdown';
  if (ext === 'txt' || ext === 'tex') return 'text';
  return null;
}

/** One picked / scanned reference file. */
export interface ReferenceFileDto {
  /** Absolute path on desktop; "" in the browser (bytes live in IndexedDB by `sha256`). */
  path: string;
  name: string;
  kind: ReferenceFileKind;
  size: number;
  sha256: string;
  /** `/`-separated path below the folder root (folder scans only). */
  relativePath?: string | null;
  /** The folder root it was found under (folder scans only). */
  rootPath?: string | null;
}

export interface ReferenceScanResult {
  files: ReferenceFileDto[];
  /** More eligible files existed than `REFERENCE_LIMITS.maxFiles`. */
  truncated: boolean;
  /** Symlinks, oversized / unreadable files, too-deep folders, missing roots, files past the cap. */
  skippedCount: number;
  /** Display paths of (the first) skipped entries. */
  skipped: string[];
}

export interface ReferenceFolderDto {
  /** Absolute path on desktop; "" in the browser. */
  path: string;
  name: string;
  /** Browser only: the folder is read once at pick time (no path to rescan later). */
  scan?: ReferenceScanResult;
}

/** What `readReferenceBytes` needs: a desktop path, or the browser cache key. */
export interface ReferenceByteSource {
  path?: string | null;
  sha256?: string | null;
}

export interface AcpSandboxEntry {
  refId: string;
  /** Absolute source path (must have been authorized by the user on this device). */
  sourcePath: string;
  /** Where the copy lands below `ref/` (`/`-separated, no `..`). */
  relativePath: string;
}

export interface AcpSandboxResult {
  /** Canonical `…/Sumink-ACP/docs/<doc-hash>/ref` — pass as `sandboxDir`. */
  sandboxDir: string;
  files: Array<{ refId: string; relativePath: string; size: number; sha256: string }>;
  skipped: string[];
  totalBytes: number;
}

export interface CreateBoardFileOptions {
  /** Folder the save panel opens in (desktop), e.g. the reference file's folder. */
  suggestedDir?: string | null;
  /** Default name; `paper.pdf` / `paper` → `paper.sumink` (`paper (2).sumink` on collision). */
  suggestedName: string;
  content: string;
}

/** A native (Tauri) drag-and-drop event; `position` is in CSS pixels of the webview. */
export type NativeDropEvent =
  | { type: 'enter'; paths: string[]; position: { x: number; y: number } }
  | { type: 'over'; position: { x: number; y: number } }
  | { type: 'drop'; paths: string[]; position: { x: number; y: number } }
  | { type: 'leave' };

// MARK: - Adapter

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface PlatformAdapter {
  info(): Promise<PlatformInfo>;

  // Secrets (Tauri → OS keychain; Web → localStorage fallback).
  getSecret(account: string): Promise<string | null>;
  setSecret(account: string, secret: string): Promise<void>;
  deleteSecret(account: string): Promise<void>;

  /**
   * One OpenAI-compatible HTTP call, returned as the contract envelope (never throws on 4xx/5xx).
   * `requestId` makes it cancellable through `openAiCancel`.
   */
  openAiRequest(request: OpenAiProxyRequest, fetchFn?: FetchLike, requestId?: string): Promise<OpenAiProxyResponse>;
  /** Drops a running `openAiRequest`; never fails for an unknown or finished id. */
  openAiCancel(requestId: string): Promise<void>;

  // ACP (desktop only). `requestId` makes a call cancellable through `acpCancel`.
  acpPresets(): Promise<AcpPresetDto[]>;
  acpCatalog(target: AcpTargetRequest, requestId?: string): Promise<AcpModelCatalog>;
  acpSend(request: AcpSendRequest, requestId?: string): Promise<string>;
  acpConversationOpen(request: AcpConversationOpenRequest, requestId?: string): Promise<string>;
  acpConversationSend(request: AcpConversationSendRequest, requestId?: string): Promise<string>;
  acpConversationClose(conversationId: string): Promise<void>;
  /** Stops a running ACP call (and its agent turn); never fails for an unknown or finished id. */
  acpCancel(requestId: string): Promise<void>;
  acpPrune(active: AcpTargetRequest[]): Promise<void>;

  // Local Companion Bridge server (desktop only).
  bridgeStatus(): Promise<BridgeStatusDto>;
  bridgeStart(request: BridgeStartRequest): Promise<BridgeStatusDto>;
  bridgeStop(): Promise<BridgeStatusDto>;

  // Files.
  openBoardFile(): Promise<NativeFile | null>;
  readBoardPath(path: string): Promise<NativeFile>;
  saveBoardFile(options: SaveBoardOptions): Promise<SavedFile | null>;
  /** Writes `<board>.md` beside the board; a file Sumink did not write is kept (a new name is used). */
  saveSiblingMarkdown(boardPath: string, content: string, options?: SaveSiblingMarkdownOptions): Promise<SavedSiblingMarkdown>;
  saveTextFile(options: SaveTextOptions): Promise<SavedFile | null>;
  saveBinaryFile(options: SaveBinaryOptions): Promise<SavedFile | null>;
  exportPdfNative(boardJson: string, options?: PdfExportOptions): Promise<Uint8Array | null>;
  /** Files the app was launched with. Call it after `subscribeEvents`: it waits for those listeners. */
  takePendingOpenFiles(): Promise<string[]>;
  subscribeEvents(handlers: PlatformEventHandlers): () => void;
  /** Answers `beforeQuit`: everything is written, the app may exit. */
  confirmQuitReady(): Promise<void>;

  // Reference material (参考资料).
  /** Multi-select `.pdf/.md/.markdown/.txt/.tex`; an empty `files` list when cancelled. */
  pickReferenceFiles(): Promise<ReferenceScanResult>;
  /** Folder picker; `null` when cancelled. The browser reads the folder at once (`scan`). */
  pickReferenceFolder(): Promise<ReferenceFolderDto | null>;
  /** Desktop: safe rescan of picked files / folders (symlinks skipped, depth ≤ 3, ≤ 40 files). */
  scanReferenceSources(roots: string[]): Promise<ReferenceScanResult>;
  /** Bytes of one reference (desktop path, or the browser's IndexedDB copy by `sha256`). */
  readReferenceBytes(source: ReferenceByteSource, maxBytes?: number): Promise<Uint8Array>;
  /** Desktop: bytes of a natively dropped picture (symlinks / non-images / > 25 MB refused). */
  readImageBytes(path: string, maxBytes?: number): Promise<Uint8Array>;
  /** Save panel → writes a new `.sumink` at once; `null` when cancelled. */
  createBoardFile(options: CreateBoardFileOptions): Promise<SavedFile | null>;
  /** Desktop: (re)builds the document's read-only ACP reference copy. */
  prepareAcpSandbox(docHash: string, entries: AcpSandboxEntry[]): Promise<AcpSandboxResult>;
  /** Deletes the document's ACP reference copy (no-op where unsupported). */
  cleanupAcpSandbox(docHash: string): Promise<void>;
  /** `target` relative to the board's folder (`../papers/a.pdf`); `null` when not expressible. */
  computeRelativePath(boardPath: string, targetPath: string): Promise<string | null>;
  /** First existing of (board folder + `relPath`, `absPath`); `null` when neither exists. */
  resolveReferencePath(boardPath: string | null, relPath: string | null, absPath: string | null): Promise<string | null>;
  /** Shows the file in Finder / Explorer. */
  revealInFolder(path: string): Promise<void>;
  /** Tauri native drag-and-drop (real paths); a no-op in the browser (use HTML5 drop there). */
  subscribeNativeDrop(handler: (event: NativeDropEvent) => void): () => void;
  /** Enables / disables a native menu item (e.g. 「选区转 LaTeX」 follows the selection). */
  setMenuItemEnabled(action: MenuAction, enabled: boolean): Promise<void>;

  /**
   * Plain text onto the system clipboard (Tauri: native `clipboard_write_text`, since WKWebView /
   * WebView2 may refuse `navigator.clipboard`; browser: async Clipboard API, then a hidden
   * `<textarea>` + `execCommand('copy')`). Rejects when nothing could be copied.
   */
  writeClipboardText(text: string): Promise<void>;
}

/** Thrown by an adapter for a capability its runtime does not have (e.g. ACP in a browser). */
export class PlatformUnsupportedError extends Error {
  constructor(readonly capability: string) {
    super(`当前运行环境不支持：${capability}`);
    this.name = 'PlatformUnsupportedError';
  }
}

/** Keychain account of a service's API key (macOS `APIKeychain`: `provider:<providerID>`). */
export const providerSecretAccount = (providerId: string): string => `provider:${providerId}`;
/** Keychain account of the desktop Bridge's Bearer token (kept so paired devices survive restarts). */
export const BRIDGE_TOKEN_ACCOUNT = 'bridge:token';

/** Board file name for a path ("/a/b/notes.sumink" → "notes.sumink"). */
export function fileNameOfPath(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}
