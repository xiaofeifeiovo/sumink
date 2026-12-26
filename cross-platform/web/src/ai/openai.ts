/**
 * OpenAI-compatible Chat Completions client (macOS `OpenAICompatibleBackend`): `POST
 * {base}/chat/completions` with one user message of text + `data:image/png;base64,…` images, and
 * `GET {base}/models`. The transport (`fetchFn`) is injectable, so tests run against a scripted
 * mock without network. An optional CORS proxy prefix routes requests through a user's proxy.
 */
import type { OpenAiProxyRequest, OpenAiProxyResponse } from '../platform/types';
import { normalizeBaseUrl, THOUGHT_LEVELS } from './settings';
import { CancelledError, raceAbort, type ModelBackend, type ModelCatalog, type ModelConversation, type PromptPart } from './types';

export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;
export type { ModelCatalog } from './types';

/**
 * A CORS-free route for the HTTP call: Tauri's `openai_http_request` IPC or the Bridge's
 * `/v1/openai/proxy`. Replies with the contract envelope (upstream status inside). `signal` also
 * aborts when the request times out, so the transport must stop the call it made.
 */
export type OpenAiEnvelopeTransport = (request: OpenAiProxyRequest, signal?: AbortSignal) => Promise<OpenAiProxyResponse>;

export interface OpenAIClientOptions {
  baseUrl: string;
  apiKey?: string;
  corsProxy?: string;
  fetchFn?: FetchFn;
  /** When set, requests go through it instead of `fetch` (the CORS proxy prefix is not used). */
  envelope?: OpenAiEnvelopeTransport;
  /** Per-request timeout (a whole board can take minutes). */
  timeoutMs?: number;
}

export type OpenAIErrorKind = 'missingModel' | 'invalidBaseUrl' | 'http' | 'badResponse' | 'refused' | 'emptyReply' | 'network';

export class OpenAIError extends Error {
  constructor(
    readonly kind: OpenAIErrorKind,
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'OpenAIError';
  }

  static http(status: number, detail: string): OpenAIError {
    const d = detail.trim();
    const extra = d ? '\n\n' + d : '';
    let message: string;
    if (status === 401 || status === 403) message = `API 拒绝了请求（${status}），请检查 API Key。` + extra;
    else if (status === 404) message = 'API 地址或模型不存在（404），请检查 Base URL 和模型名。' + extra;
    else if (status === 429) message = '请求太频繁或额度不足（429）。' + extra;
    else message = `API 返回错误（${status}）。` + extra;
    return new OpenAIError('http', message, status);
  }
}

type Json = Record<string, unknown>;
type ChatMessage = { role: 'user' | 'assistant'; content: unknown };

// MARK: - Tool calling (`sendChatStep`)

/** An OpenAI `tools[]` entry (function calling). */
export interface ChatToolDefinition {
  type: 'function';
  function: {
    name: string;
    description: string;
    /** JSON Schema of the arguments object. */
    parameters: Record<string, unknown>;
  };
}

/** One tool call requested by the model; `arguments` is the raw JSON string. */
export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
}

/** Content of a user message: text, or text + image parts (OpenAI content array). */
export type ChatContentPart = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } };

/** A Chat Completions message, tool turns included. */
export type ChatStepMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string | ChatContentPart[] }
  | { role: 'assistant'; content: string | null; tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }> }
  | { role: 'tool'; tool_call_id: string; content: string };

export interface ChatStepResult {
  /** Assistant text ("" when the model only called tools). */
  text: string;
  toolCalls: ToolCall[];
  /** The assistant turn to append to the history before the tool results. */
  assistantMessage: ChatStepMessage;
}

export interface ChatStepOptions {
  model: string;
  thoughtLevel?: string;
  /** Sent only when non-empty. */
  tools?: readonly ChatToolDefinition[];
  signal?: AbortSignal;
}

const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The user message for `parts` (text parts and PNG data URLs, in order). */
export function userMessage(parts: readonly PromptPart[]): ChatMessage {
  return {
    role: 'user',
    content: parts.map((part) =>
      part.type === 'text'
        ? { type: 'text', text: part.text }
        : { type: 'image_url', image_url: { url: 'data:image/png;base64,' + part.base64 } },
    ),
  };
}

/** `url` through the proxy: `{url}` placeholder, a `…=` query prefix, or a path prefix. */
export function applyCorsProxy(url: string, proxy: string | undefined): string {
  const p = (proxy ?? '').trim();
  if (!p) return url;
  if (p.includes('{url}')) return p.replace('{url}', encodeURIComponent(url));
  if (p.endsWith('=')) return p + encodeURIComponent(url);
  return p.replace(/\/+$/, '') + '/' + url;
}

export class OpenAICompatibleClient implements ModelBackend {
  readonly kind = 'openAI' as const;
  readonly baseUrl: string | null;
  private readonly apiKey: string;
  private readonly corsProxy: string;
  private readonly fetchFn: FetchFn;
  private readonly envelope: OpenAiEnvelopeTransport | null;
  private readonly timeoutMs: number;

  constructor(options: OpenAIClientOptions) {
    this.baseUrl = normalizeBaseUrl(options.baseUrl);
    this.apiKey = (options.apiKey ?? '').trim();
    this.corsProxy = options.corsProxy ?? '';
    this.fetchFn = options.fetchFn ?? ((input, init) => globalThis.fetch(input, init));
    this.envelope = options.envelope ?? null;
    this.timeoutMs = options.timeoutMs ?? 600_000;
  }

  /** `GET /models`: sorted ids; every model is offered the usual levels (the default sends none). */
  async fetchModels(signal?: AbortSignal): Promise<ModelCatalog> {
    const json = await this.call('models', null, signal);
    const data = Array.isArray(json.data) ? json.data : [];
    const models = data
      .map((m) => (isObject(m) && typeof m.id === 'string' ? m.id : null))
      .filter((m): m is string => m !== null)
      .sort();
    return { models, thoughtLevels: [...THOUGHT_LEVELS] };
  }

  async send(parts: readonly PromptPart[], options: { model: string; thoughtLevel?: string; signal?: AbortSignal }): Promise<string> {
    return this.reply([userMessage(parts)], options.model, options.thoughtLevel ?? '', options.signal);
  }

  /** A conversation keeping its own user / assistant history (sent whole every turn). */
  openConversation(options: { model: string; thoughtLevel?: string }): ModelConversation {
    if (!options.model.trim()) throw new OpenAIError('missingModel', missingModelMessage);
    return new ChatConversation(this, options.model, options.thoughtLevel ?? '');
  }

  /** @internal */
  async reply(messages: ChatMessage[], model: string, thoughtLevel: string, signal?: AbortSignal): Promise<string> {
    if (!model.trim()) throw new OpenAIError('missingModel', missingModelMessage);
    const body: Json = { model, messages };
    if (thoughtLevel) body.reasoning_effort = thoughtLevel;
    const json = await this.call('chat/completions', body, signal);
    const text = messageText(assistantMessageOf(json));
    if (!text.trim()) throw new OpenAIError('emptyReply', '模型没有返回任何文字。');
    return text;
  }

  /**
   * One Chat Completions step with optional `tools`. A reply holding only `tool_calls` (empty
   * content) is a normal result; `emptyReply` is thrown only when there is neither text nor a call.
   */
  async sendChatStep(messages: readonly ChatStepMessage[], options: ChatStepOptions): Promise<ChatStepResult> {
    if (!options.model.trim()) throw new OpenAIError('missingModel', missingModelMessage);
    const body: Json = { model: options.model, messages };
    if (options.thoughtLevel) body.reasoning_effort = options.thoughtLevel;
    if (options.tools?.length) body.tools = options.tools;
    const json = await this.call('chat/completions', body, options.signal);
    const message = assistantMessageOf(json);
    const text = messageText(message);
    const toolCalls = parseToolCalls(message.tool_calls);
    if (!text.trim() && toolCalls.length === 0) throw new OpenAIError('emptyReply', '模型没有返回任何文字。');
    const assistantMessage: ChatStepMessage = toolCalls.length
      ? {
          role: 'assistant',
          content: text || null,
          tool_calls: toolCalls.map((c) => ({ id: c.id, type: 'function' as const, function: { name: c.name, arguments: c.arguments } })),
        }
      : { role: 'assistant', content: text };
    return { text, toolCalls, assistantMessage };
  }

  private async call(path: string, body: Json | null, signal?: AbortSignal): Promise<Json> {
    if (!this.baseUrl) throw new OpenAIError('invalidBaseUrl', 'Base URL 无效，请填写 http(s) 开头的 API 地址。');
    if (signal?.aborted) throw new CancelledError();
    const { status, text } = this.envelope ? await this.viaEnvelope(this.baseUrl, path, body, signal) : await this.viaFetch(this.baseUrl, path, body, signal);
    return parseReply(status, text);
  }

  private async viaEnvelope(baseUrl: string, path: string, body: Json | null, signal?: AbortSignal): Promise<{ status: number; text: string }> {
    const request: OpenAiProxyRequest = { baseUrl, path, method: body ? 'POST' : 'GET', apiKey: this.apiKey || null };
    if (body) request.body = body;
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort);
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const reply = await raceAbort(this.envelope!(request, controller.signal), controller.signal);
      return { status: reply.status, text: reply.body };
    } catch (error) {
      if (signal?.aborted) throw new CancelledError();
      if (controller.signal.aborted) throw new OpenAIError('network', '请求超时，请稍后重试。');
      if (error instanceof Error) throw error;
      throw new OpenAIError('network', `无法连接到 API。\n\n${String(error)}`);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  private async viaFetch(baseUrl: string, path: string, body: Json | null, signal?: AbortSignal): Promise<{ status: number; text: string }> {
    const url = applyCorsProxy(`${baseUrl}/${path}`, this.corsProxy);
    const headers: Record<string, string> = {};
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
    if (body) headers['Content-Type'] = 'application/json';

    const controller = new AbortController();
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort);
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchFn(url, {
        method: body ? 'POST' : 'GET',
        headers,
        body: body ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
      // Inside the same guard: a reply whose body stalls can still be cancelled and times out.
      return { status: response.status, text: await raceAbort(response.text(), controller.signal) };
    } catch (error) {
      if (signal?.aborted) throw new CancelledError();
      if (controller.signal.aborted) throw new OpenAIError('network', '请求超时，请稍后重试。');
      const detail = error instanceof Error ? error.message : String(error);
      throw new OpenAIError(
        'network',
        `无法连接到 API（网络错误，或被浏览器的跨域策略拦截）。可在「服务连接」中检查 Base URL、配置 CORS 代理，或通过 Companion Bridge 转发。\n\n${detail}`,
      );
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }
}

function parseReply(status: number, text: string): Json {
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  if (status < 200 || status >= 300) {
    let message = text.slice(0, 500);
    if (isObject(json)) {
      if (isObject(json.error) && typeof json.error.message === 'string') message = json.error.message;
      else if (typeof json.error === 'string') message = json.error;
    }
    throw OpenAIError.http(status, message);
  }
  if (!isObject(json)) throw new OpenAIError('badResponse', 'API 返回的内容无法识别。\n\n' + text.slice(0, 300));
  return json;
}

const missingModelMessage = '还没有选择模型。请在「设置 › 功能与模型」中选择或填写模型。';

/** `choices[0].message`, after refusal / content-filter checks. */
function assistantMessageOf(json: Json): Json {
  const choice = Array.isArray(json.choices) ? json.choices[0] : undefined;
  const message = isObject(choice) ? choice.message : undefined;
  if (!isObject(choice) || !isObject(message)) throw new OpenAIError('badResponse', 'API 返回的内容无法识别。\n\n' + preview(json));
  if (typeof message.refusal === 'string' && message.refusal) {
    throw new OpenAIError('refused', '模型拒绝了这个请求。\n\n' + message.refusal);
  }
  if (choice.finish_reason === 'content_filter') throw new OpenAIError('refused', '模型拒绝了这个请求。');
  return message;
}

/** `content` is a string or (some servers) a list of text parts. */
function messageText(message: Json): string {
  if (typeof message.content === 'string') return message.content;
  if (Array.isArray(message.content)) {
    return message.content.map((p) => (isObject(p) && typeof p.text === 'string' ? p.text : '')).join('');
  }
  return '';
}

/** `tool_calls` of a reply (function calls only; a missing id gets a synthetic one). */
function parseToolCalls(raw: unknown): ToolCall[] {
  if (!Array.isArray(raw)) return [];
  const calls: ToolCall[] = [];
  raw.forEach((entry, index) => {
    if (!isObject(entry) || !isObject(entry.function)) return;
    const name = entry.function.name;
    if (typeof name !== 'string' || !name) return;
    const args = entry.function.arguments;
    calls.push({
      id: typeof entry.id === 'string' && entry.id ? entry.id : `call_${index}`,
      name,
      arguments: typeof args === 'string' ? args : args === undefined ? '{}' : JSON.stringify(args),
    });
  });
  return calls;
}

function preview(json: Json): string {
  return JSON.stringify(json).slice(0, 300);
}

/** History holds complete user / assistant pairs only; a failed turn closes the conversation. */
class ChatConversation implements ModelConversation {
  private closed = false;
  private history: ChatMessage[] = [];

  constructor(
    private readonly client: OpenAICompatibleClient,
    private readonly model: string,
    private readonly thoughtLevel: string,
  ) {}

  get isUsable(): boolean {
    return !this.closed;
  }

  close(): void {
    this.closed = true;
    this.history = [];
  }

  async send(parts: PromptPart[], signal?: AbortSignal): Promise<string> {
    try {
      if (this.closed || signal?.aborted) throw new CancelledError();
      const messages = [...this.history, userMessage(parts)];
      const reply = await this.client.reply(messages, this.model, this.thoughtLevel, signal);
      if (this.closed || signal?.aborted) throw new CancelledError();
      this.history = [...messages, { role: 'assistant', content: reply }];
      return reply;
    } catch (error) {
      this.closed = true;
      throw error;
    }
  }
}
