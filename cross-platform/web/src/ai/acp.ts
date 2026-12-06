/**
 * ACP agent backend (macOS `ACPAgent`): the same `ModelBackend` / `ModelConversation` surface as
 * `OpenAICompatibleClient`, executed either through the Tauri desktop's native IPC (the Rust
 * `sumink-acp` client spawns the agent) or through the Local Companion Bridge from Web / PWA /
 * iPadOS / Android. The agent only returns text; nothing here touches files.
 */
import type { BridgeClient } from './bridgeClient';
import type {
  AcpConversationOpenRequest,
  AcpModelCatalog,
  AcpSendRequest,
  AcpTargetRequest,
  PlatformAdapter,
  PromptPart as WirePromptPart,
} from '../platform/types';
import { CancelledError, type ModelBackend, type ModelCatalog, type ModelConversation, type ModelRequestOptions, type PromptPart } from './types';

/** `npx`-launched agents may download a package on start: never start them implicitly. */
export function isNpx(command: string): boolean {
  // `command` is the program alone (arguments are separate), so a path may contain spaces.
  const program = command.trim().replace(/^"(.*)"$/, '$1');
  if (!program) return false;
  const base = (program.split(/[\\/]/).pop() ?? '').toLowerCase();
  return base === 'npx' || base === 'npx.cmd' || base === 'npx.exe';
}

/** App prompt parts → contract §2.1 wire parts (`base64` → `dataBase64`). */
export function toWireParts(parts: readonly PromptPart[]): WirePromptPart[] {
  return parts.map((p) => (p.type === 'text' ? { type: 'text', text: p.text } : { type: 'png', dataBase64: p.base64 }));
}

/** Contract §2.2 catalog → the app's catalog (ids, display names, per-model thinking levels). */
export function fromAcpCatalog(catalog: AcpModelCatalog): ModelCatalog {
  const models: string[] = [];
  const modelNames: Record<string, string> = {};
  for (const m of catalog.models ?? []) {
    if (!m || typeof m.value !== 'string' || !m.value) continue;
    models.push(m.value);
    if (typeof m.name === 'string' && m.name && m.name !== m.value) modelNames[m.value] = m.name;
  }
  const modelThoughtLevels: Record<string, string[]> = {};
  const all = new Set<string>();
  for (const [model, levels] of Object.entries(catalog.thoughtLevels ?? {})) {
    const values = (levels ?? []).map((l) => l?.value).filter((v): v is string => typeof v === 'string' && v !== '');
    modelThoughtLevels[model] = values;
    values.forEach((v) => all.add(v));
  }
  return { models, thoughtLevels: [...all], modelNames, modelThoughtLevels, defaultModel: catalog.defaultModel ?? null };
}

export class AcpError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AcpError';
  }

  /** Tauri rejects with the Rust error string; the Bridge client with an `Error`. */
  static from(error: unknown): Error {
    if (error instanceof CancelledError || error instanceof Error) return error;
    if (typeof error === 'string') return new AcpError(error);
    if (typeof error === 'object' && error !== null && typeof (error as { message?: unknown }).message === 'string') {
      return new AcpError((error as { message: string }).message);
    }
    return new AcpError(String(error));
  }
}

// MARK: - Transports

/** Where ACP calls execute. Implementations must reject with `CancelledError` once `signal` aborts. */
export interface AcpTransport {
  readonly via: 'native' | 'bridge';
  catalog(target: AcpTargetRequest, signal?: AbortSignal): Promise<AcpModelCatalog>;
  send(request: AcpSendRequest, signal?: AbortSignal): Promise<string>;
  open(request: AcpConversationOpenRequest, signal?: AbortSignal): Promise<string>;
  converse(conversationId: string, parts: WirePromptPart[], signal?: AbortSignal): Promise<string>;
  close(conversationId: string): Promise<void>;
}

/** IPC calls can't be aborted: the caller stops waiting (the conversation is closed afterwards). */
export function raceSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new CancelledError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new CancelledError());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

/** Tauri desktop: the Rust ACP client behind `acp_*` commands. */
export function nativeAcpTransport(adapter: PlatformAdapter): AcpTransport {
  const wrap = <T>(promise: Promise<T>, signal?: AbortSignal) => raceSignal(promise, signal).catch((e) => Promise.reject(AcpError.from(e)));
  return {
    via: 'native',
    catalog: (target, signal) => wrap(adapter.acpCatalog(target), signal),
    send: (request, signal) => wrap(adapter.acpSend(request), signal),
    open: (request, signal) => wrap(adapter.acpConversationOpen(request), signal),
    converse: (conversationId, parts, signal) => wrap(adapter.acpConversationSend({ conversationId, parts }), signal),
    close: (conversationId) => adapter.acpConversationClose(conversationId).catch(() => undefined),
  };
}

/** Web / PWA / mobile: the desktop's agents through the Companion Bridge. */
export function bridgeAcpTransport(client: BridgeClient): AcpTransport {
  return {
    via: 'bridge',
    catalog: (target, signal) => client.acpCatalog(target, signal),
    send: (request, signal) => client.acpSend(request, signal),
    open: (request, signal) => client.acpConversationOpen(request, signal),
    converse: (conversationId, parts, signal) => client.acpConversationSend(conversationId, parts, signal),
    close: (conversationId) => client.acpConversationClose(conversationId).catch(() => undefined),
  };
}

// MARK: - Backend

const emptyReplyMessage = '模型没有返回任何文字。';

export class AcpBackend implements ModelBackend {
  readonly kind = 'acp' as const;

  constructor(
    readonly target: AcpTargetRequest,
    readonly transport: AcpTransport,
  ) {}

  get isNpx(): boolean {
    return isNpx(this.target.command);
  }

  async fetchModels(signal?: AbortSignal): Promise<ModelCatalog> {
    return fromAcpCatalog(await this.transport.catalog(this.targetRequest(), signal));
  }

  /** One independent request (the agent opens a session, answers, and closes it). */
  async send(parts: readonly PromptPart[], options: ModelRequestOptions): Promise<string> {
    const request: AcpSendRequest = {
      ...this.targetRequest(),
      model: options.model,
      thoughtLevel: options.thoughtLevel ?? '',
      parts: toWireParts(parts),
      ...this.sandbox(options.sandboxDir),
    };
    const reply = await this.transport.send(request, options.signal);
    if (!reply.trim()) throw new AcpError(emptyReplyMessage);
    return reply;
  }

  /** A session kept open on the agent; every `send` is one more `session/prompt`. */
  async openConversation(options: ModelRequestOptions): Promise<ModelConversation> {
    const request: AcpConversationOpenRequest = {
      ...this.targetRequest(),
      model: options.model,
      thoughtLevel: options.thoughtLevel ?? '',
      ...this.sandbox(options.sandboxDir),
    };
    const id = await this.transport.open(request, options.signal);
    return new AcpConversation(this.transport, id, request.sandboxDir ?? null);
  }

  /** Whether `sandboxDir` reaches the agent: only the desktop's own native client gets one. */
  get acceptsSandbox(): boolean {
    return this.transport.via === 'native';
  }

  /**
   * `{ sandboxDir }` for the native desktop client; nothing through the Bridge (remote ACP falls
   * back to L0 / L1 evidence sent inline; a local path is never handed to another device).
   */
  private sandbox(dir: string | null | undefined): { sandboxDir?: string } {
    const trimmed = typeof dir === 'string' ? dir.trim() : '';
    return this.acceptsSandbox && trimmed ? { sandboxDir: trimmed } : {};
  }

  private targetRequest(): AcpTargetRequest {
    return { command: this.target.command.trim(), arguments: this.target.arguments.trim() };
  }
}

/** Unusable after `close`, a failed turn or a cancelled one (the agent may still be answering). */
export class AcpConversation implements ModelConversation {
  private closed = false;

  constructor(
    private readonly transport: AcpTransport,
    readonly conversationId: string,
    /** The sandbox this session may read (null = no file access); closing it revokes that. */
    readonly sandboxDir: string | null = null,
  ) {}

  get isUsable(): boolean {
    return !this.closed;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    void this.transport.close(this.conversationId);
  }

  async send(parts: PromptPart[], signal?: AbortSignal): Promise<string> {
    try {
      if (this.closed || signal?.aborted) throw new CancelledError();
      const reply = await this.transport.converse(this.conversationId, toWireParts(parts), signal);
      if (this.closed || signal?.aborted) throw new CancelledError();
      if (!reply.trim()) throw new AcpError(emptyReplyMessage);
      return reply;
    } catch (error) {
      this.close();
      throw error;
    }
  }
}
