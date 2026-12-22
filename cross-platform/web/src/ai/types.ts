/** Shared AI types (macOS `PromptPart`, `ModelConversation`, `AutoCheckService`, `AIModule`). */
import type { ReferenceQuerySource } from './referenceStore';

/** One piece of a prompt: text, or a PNG image (base64, no `data:` prefix). */
export type PromptPart = { type: 'text'; text: string } | { type: 'png'; base64: string };

export const textPart = (text: string): PromptPart => ({ type: 'text', text });
export const pngPart = (base64: string): PromptPart => ({ type: 'png', base64 });

/** The independently configured AI features (局部提问 first: it is the one people use most). */
export type AIModule = 'ask' | 'formula' | 'document' | 'segmentation' | 'check';
export const AI_MODULES: readonly AIModule[] = ['ask', 'formula', 'document', 'segmentation', 'check'];

/**
 * A multi-turn conversation: each `send` adds a user turn and returns the reply, which joins the
 * history. Unusable once closed or after a failed turn (open a new one).
 */
export interface ModelConversation {
  send(parts: PromptPart[], signal?: AbortSignal): Promise<string>;
  readonly isUsable: boolean;
  close(): void;
}

/** Models a service offers (`GET /models`, or an ACP agent's `configOptions`). */
export interface ModelCatalog {
  models: string[];
  /** Thinking levels offered for every model (OpenAI-compatible: the usual `reasoning_effort`s). */
  thoughtLevels: string[];
  /** ACP: display names by model id. */
  modelNames?: Record<string, string>;
  /** ACP: thinking levels per model (a model missing here offers none). */
  modelThoughtLevels?: Record<string, string[]>;
  /** ACP: the agent's current default model. */
  defaultModel?: string | null;
}

/**
 * One AI service (macOS `ModelBackend`): an OpenAI-compatible API or an ACP agent reached through
 * the desktop's native IPC or the Local Companion Bridge.
 */
export interface ModelRequestOptions {
  model: string;
  thoughtLevel?: string;
  signal?: AbortSignal;
  /**
   * Desktop ACP only: the per-document read-only reference copy (`prepareAcpSandbox`). Ignored by
   * OpenAI-compatible services and never forwarded through the Companion Bridge (a desktop path
   * means nothing to — and must not be trusted from — a remote client).
   */
  sandboxDir?: string | null;
}

export interface ModelBackend {
  readonly kind: 'openAI' | 'acp';
  send(parts: readonly PromptPart[], options: ModelRequestOptions): Promise<string>;
  openConversation(options: ModelRequestOptions): ModelConversation | Promise<ModelConversation>;
  fetchModels(signal?: AbortSignal): Promise<ModelCatalog>;
}

/**
 * L2 reference access for one 自动检查 request / conversation (only when the user switched
 * 「自动检查使用参考资料工具」 on): desktop ACP gets the per-document read-only sandbox, an
 * OpenAI-compatible service the bounded tool loop over a frozen reference view.
 */
export interface CheckToolAccess {
  /** Desktop ACP: `prepareAcpSandbox` result (never sent through the Bridge). */
  sandboxDir?: string | null;
  /** OpenAI-compatible single requests: the tool loop's frozen reference view. */
  toolSource?: ReferenceQuerySource | null;
}

/** What `AutoChecker` needs from the AI (the transcriber implements it; tests script a fake). */
export interface AutoCheckService {
  openCheckConversation(signal?: AbortSignal, access?: CheckToolAccess): Promise<ModelConversation>;
  /** One independent request (a page request, a transcription, a text-only re-check). */
  sendCheckRequest(parts: PromptPart[], signal?: AbortSignal, access?: CheckToolAccess): Promise<string>;
  /** The 全局转换 prompt (from 设置): page transcriptions are built on it. */
  documentPrompt(): string;
}

/** Thrown when a run is cancelled (switched off, new document, user pressed 取消). */
export class CancelledError extends Error {
  constructor() {
    super('cancelled');
    this.name = 'CancelledError';
  }
}

/** Resolves `promise`, or rejects with `CancelledError` as soon as `signal` aborts. */
export function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new CancelledError());
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    // Attached in every case, so a late failure of `promise` is never an unhandled rejection.
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

export function isCancelled(error: unknown): boolean {
  return (
    error instanceof CancelledError ||
    (typeof error === 'object' && error !== null && (error as { name?: string }).name === 'AbortError')
  );
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
