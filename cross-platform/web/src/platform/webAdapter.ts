/**
 * Browser / PWA adapter (desktop browsers, iPadOS Safari, Android Chrome). Files go through the
 * File System Access API where available, else an upload input and a download — and on mobile
 * browsers through the Web Share sheet (「存储到文件」/ Drive / AirDrop), falling back to an anchor
 * download when sharing is unavailable, refused or cancelled.
 *
 * Secrets fall back to `localStorage`; ACP and the Bridge server are not available here (the
 * Companion Bridge *client* lives in `ai/bridgeClient.ts`).
 */
import {
  downloadBlob,
  normalizeSuminkFileName,
  pickSuminkFile,
  saveSuminkFile,
  supportsFileSystemAccess,
  type FileHandleLike,
} from '../model/fileIO';
import type { KeyValueStorage } from '../model/preferences';
import { createReferenceCache, type ReferenceByteCache } from './referenceCache';
import {
  PlatformUnsupportedError,
  REFERENCE_LIMITS,
  type FetchLike,
  type NativeFile,
  type OpenAiProxyRequest,
  type OpenAiProxyResponse,
  type PlatformAdapter,
  type PlatformInfo,
  type SaveBoardOptions,
  type SavedFile,
} from './types';
import { defaultWebReferencePickers, importWebReferenceFiles, type WebReferencePickers } from './webReferences';

export const SECRET_PREFIX = 'sumink.secret.';

type SecretStorage = KeyValueStorage & { removeItem?(key: string): void };

/** What the adapter reads from `navigator` (injectable for tests). */
export interface WebEnvironment {
  userAgent: string;
  maxTouchPoints: number;
  share?: (data: { files?: File[]; title?: string }) => Promise<void>;
  canShare?: (data: { files?: File[] }) => boolean;
}

export interface WebAdapterOptions {
  storage?: SecretStorage | null;
  env?: WebEnvironment;
  download?: (blob: Blob, fileName: string) => void;
  fetchFn?: FetchLike;
  /** IndexedDB copies of imported reference files (default: the `sumink` database). */
  referenceCache?: ReferenceByteCache;
  /** File / folder pickers for references (default: browser dialogs). */
  referencePickers?: WebReferencePickers;
}

function browserEnvironment(): WebEnvironment {
  if (typeof navigator === 'undefined') return { userAgent: '', maxTouchPoints: 0 };
  const nav = navigator as Navigator & { canShare?: (data: ShareData) => boolean };
  return {
    userAgent: nav.userAgent ?? '',
    maxTouchPoints: nav.maxTouchPoints ?? 0,
    share: typeof nav.share === 'function' ? (data) => nav.share(data) : undefined,
    canShare: typeof nav.canShare === 'function' ? (data) => nav.canShare!(data) : undefined,
  };
}

function defaultStorage(): SecretStorage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

/** iPadOS (reports "Macintosh" with touch points), iPhone, Android. */
export function detectMobileOs(env: WebEnvironment): 'ios' | 'android' | null {
  if (/Android/i.test(env.userAgent)) return 'android';
  if (/iPad|iPhone|iPod/i.test(env.userAgent)) return 'ios';
  if (/Macintosh/i.test(env.userAgent) && env.maxTouchPoints > 1) return 'ios';
  return null;
}

export function createWebAdapter(options: WebAdapterOptions = {}): PlatformAdapter {
  const env = options.env ?? browserEnvironment();
  // Resolved lazily: touching `localStorage` can throw (privacy modes) or warn (Node tests).
  let resolvedStorage: SecretStorage | null | undefined = options.storage;
  const storage = () => (resolvedStorage === undefined ? (resolvedStorage = defaultStorage()) : resolvedStorage);
  const download = options.download ?? downloadBlob;
  const mobile = detectMobileOs(env) !== null;
  const unsupported = (capability: string) => Promise.reject(new PlatformUnsupportedError(capability));
  let resolvedCache: ReferenceByteCache | undefined = options.referenceCache;
  const referenceCache = () => (resolvedCache ??= createReferenceCache());
  const pickers = options.referencePickers ?? defaultWebReferencePickers;

  /** Mobile: the share sheet; elsewhere (or when it fails / is cancelled): an anchor download. */
  const deliver = async (blob: Blob, fileName: string): Promise<SavedFile> => {
    if (mobile && env.share && typeof File !== 'undefined') {
      const file = new File([blob], fileName, { type: blob.type });
      const shareable = env.canShare ? env.canShare({ files: [file] }) : false;
      if (shareable) {
        try {
          await env.share({ files: [file], title: fileName });
          return { path: '', name: fileName };
        } catch {
          // Cancelled, no user activation (after async work) or refused: download instead.
        }
      }
    }
    download(blob, fileName);
    return { path: '', name: fileName };
  };

  const saveBoardFile = async (opts: SaveBoardOptions): Promise<SavedFile | null> => {
    const fileName = normalizeSuminkFileName(opts.suggestedName);
    if (supportsFileSystemAccess()) {
      const result = await saveSuminkFile(opts.content, fileName, (opts.handle as FileHandleLike | null) ?? null, opts.saveAs);
      return result ? { path: '', name: result.name, handle: result.handle ?? undefined } : null;
    }
    return deliver(new Blob([opts.content], { type: 'application/json' }), fileName);
  };

  const info: PlatformInfo = {
    runtime: 'web',
    os: 'web',
    isMobile: mobile,
    supportsAcp: false,
    supportsKeychain: false,
    supportsBridgeServer: false,
    supportsNativeFiles: false,
  };

  return {
    info: async () => info,

    async getSecret(account) {
      try {
        return storage()?.getItem(SECRET_PREFIX + account) ?? null;
      } catch {
        return null;
      }
    },
    async setSecret(account, secret) {
      try {
        storage()?.setItem(SECRET_PREFIX + account, secret);
      } catch {
        // Quota / private mode.
      }
    },
    async deleteSecret(account) {
      try {
        storage()?.removeItem?.(SECRET_PREFIX + account);
      } catch {
        // Ignore.
      }
    },

    async openAiRequest(request: OpenAiProxyRequest, fetchFn?: FetchLike): Promise<OpenAiProxyResponse> {
      const send = fetchFn ?? options.fetchFn ?? ((input: string, init?: RequestInit) => globalThis.fetch(input, init));
      const headers: Record<string, string> = {};
      if (request.apiKey) headers.Authorization = `Bearer ${request.apiKey}`;
      const hasBody = request.method === 'POST' && request.body !== undefined;
      if (hasBody) headers['Content-Type'] = 'application/json';
      const url = `${request.baseUrl.replace(/\/+$/, '')}/${request.path.replace(/^\/+/, '')}`;
      const response = await send(url, { method: request.method, headers, body: hasBody ? JSON.stringify(request.body) : undefined });
      return { status: response.status, contentType: response.headers.get('content-type'), body: await response.text() };
    },

    acpPresets: async () => [],
    acpCatalog: () => unsupported('ACP'),
    acpSend: () => unsupported('ACP'),
    acpConversationOpen: () => unsupported('ACP'),
    acpConversationSend: () => unsupported('ACP'),
    acpConversationClose: async () => undefined,
    acpPrune: async () => undefined,

    bridgeStatus: async () => ({ running: false, lanUrls: [], lanEnabled: false }),
    bridgeStart: () => unsupported('Local Companion Bridge'),
    bridgeStop: async () => ({ running: false, lanUrls: [], lanEnabled: false }),

    async openBoardFile(): Promise<NativeFile | null> {
      const file = await pickSuminkFile();
      return file ? { path: '', name: file.name, content: file.text, handle: file.handle ?? undefined } : null;
    },
    readBoardPath: () => unsupported('file paths'),
    saveBoardFile,
    saveSiblingMarkdown: () => unsupported('sibling Markdown'),
    saveTextFile: (opts) => deliver(new Blob([opts.content], { type: opts.mimeType }), opts.suggestedName),
    saveBinaryFile: (opts) => deliver(new Blob([opts.bytes as BlobPart], { type: opts.mimeType }), opts.suggestedName),
    exportPdfNative: async () => null,
    takePendingOpenFiles: async () => [],
    subscribeEvents: () => () => undefined,

    async pickReferenceFiles() {
      const files = await pickers.pickFiles();
      return importWebReferenceFiles(
        files.map((file) => ({ file })),
        referenceCache(),
      );
    },
    async pickReferenceFolder() {
      const folder = await pickers.pickFolder();
      if (!folder) return null;
      const scan = await importWebReferenceFiles(folder.files, referenceCache(), { preSkipped: folder.skipped });
      return { path: '', name: folder.name, scan };
    },
    scanReferenceSources: () => unsupported('file paths'),
    async readReferenceBytes(source, maxBytes) {
      const key = source.sha256 ?? '';
      const cached = key ? await referenceCache().get(key) : null;
      if (!cached) throw new Error('本机没有这份参考资料的副本，请重新添加该文件');
      const limit = Math.min(maxBytes ?? REFERENCE_LIMITS.maxFileBytes, REFERENCE_LIMITS.maxFileBytes);
      if (cached.bytes.byteLength > limit) throw new Error(`「${cached.name}」超过大小上限`);
      return cached.bytes;
    },
    readImageBytes: () => unsupported('file paths'),
    async createBoardFile(opts) {
      return saveBoardFile({ suggestedName: opts.suggestedName.replace(/\.(pdf|md|markdown|txt|tex)$/i, ''), content: opts.content, saveAs: true });
    },
    prepareAcpSandbox: () => unsupported('ACP'),
    cleanupAcpSandbox: async () => undefined,
    computeRelativePath: async () => null,
    resolveReferencePath: async () => null,
    revealInFolder: () => unsupported('file paths'),
    subscribeNativeDrop: () => () => undefined,
    setMenuItemEnabled: async () => undefined,
  };
}
