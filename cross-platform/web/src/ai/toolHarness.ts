/**
 * L2 「按需深查」 for OpenAI-compatible services: a bounded, read-only tool loop over the board's
 * reference material. Five tools (`list_refs`, `get_outline`, `search_text`, `read_text_slice`,
 * `render_pdf_page`) accept only refIds from the reference list — never a path.
 *
 * Budgets (per request): at most `maxRounds` tool rounds (default 3), at most `maxRenderedPages`
 * page images (default 4, failed attempts included), at most `maxToolTextChars` characters of tool
 * output in total (default 16000). When a budget runs out the next request is sent **without**
 * `tools`, so the model must answer from the evidence it has.
 *
 * Page images: the `tool` result says 「已附上参考资料 … 第 N 页高清图像」 and one `user` message
 * with the PNGs follows that round's tool messages (many OpenAI-compatible servers reject images
 * inside `tool` messages).
 *
 * A service that rejects `tools` on the first request (HTTP 400 / 422, or an error mentioning
 * tools / function calling) is retried once without tools (`degraded: true`).
 */
import { OpenAIError, type ChatContentPart, type ChatStepMessage, type ChatStepOptions, type ChatStepResult, type ChatToolDefinition, type ToolCall } from './openai';
import type { ReferenceQuerySource } from './referenceStore';
import { CancelledError } from './types';

export interface ToolLoopClient {
  sendChatStep(messages: readonly ChatStepMessage[], options: ChatStepOptions): Promise<ChatStepResult>;
}

export interface ReferenceToolLoopOptions {
  client: ToolLoopClient;
  model: string;
  thoughtLevel?: string;
  initialMessages: readonly ChatStepMessage[];
  /** The store, or (preferably) `store.freeze()` taken when the request started. */
  store: ReferenceQuerySource;
  maxRounds?: number;
  maxRenderedPages?: number;
  maxToolTextChars?: number;
  signal?: AbortSignal;
}

export interface ToolCallRecord {
  name: string;
  arguments: string;
  ok: boolean;
}

export interface ReferenceToolLoopResult {
  text: string;
  /** Full transcript (initial messages, assistant tool turns, tool results, image messages). */
  messages: ChatStepMessage[];
  /** Tool rounds executed. */
  rounds: number;
  /** Page renders attempted (successful or not). */
  renderedPages: number;
  toolCalls: ToolCallRecord[];
  /** Pages the model looked at (for citations / jump links). */
  viewedPages: Array<{ refId: string; page: number }>;
  /** The service refused `tools`; answered in one plain step. */
  degraded: boolean;
}

export const TOOL_NAMES = ['list_refs', 'get_outline', 'search_text', 'read_text_slice', 'render_pdf_page'] as const;
export type ReferenceToolName = (typeof TOOL_NAMES)[number];

const refIdProp = { type: 'string', description: '参考资料清单中的 refId，例如 "ref_1"（不接受文件路径）' };

export const REFERENCE_TOOLS: readonly ChatToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'list_refs',
      description: '列出当前画板挂载的全部参考资料（refId、名称、类型、页数/字数、是否可读）。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_outline',
      description: '获取一份参考资料的目录（PDF 书签页码 / Markdown 标题行号）。',
      parameters: { type: 'object', properties: { refId: refIdProp }, required: ['refId'], additionalProperties: false },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_text',
      description: '在参考资料文本中检索关键词、定理号或公式号，返回命中位置（页码/行号/offset）与上下文片段。',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string', description: '检索词' }, refId: { ...refIdProp, description: '可选：只在这份资料中检索' } },
        required: ['query'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_text_slice',
      description: '读取参考资料文本的一段（按字符 offset，单次最多 4000 字；PDF 文本以「[第 N 页]」分页）。',
      parameters: {
        type: 'object',
        properties: { refId: refIdProp, start: { type: 'integer', minimum: 0 }, end: { type: 'integer', minimum: 0 } },
        required: ['refId', 'start', 'end'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'render_pdf_page',
      description: '把 PDF 参考资料的某一页渲染为高清图像附给你查看（公式、图表需要看原版式时使用；每次请求最多 4 页）。',
      parameters: {
        type: 'object',
        properties: { refId: refIdProp, page: { type: 'integer', minimum: 1, description: '1 起的页码' } },
        required: ['refId', 'page'],
        additionalProperties: false,
      },
    },
  },
];

/** System-prompt paragraph describing the tools and their limits. */
export function referenceToolGuide(maxRounds = 3, maxRenderedPages = 4): string {
  return [
    '你可以调用只读工具查阅参考资料：list_refs、get_outline、search_text、read_text_slice、render_pdf_page。',
    `工具只接受参考资料清单中的 refId（不接受文件路径）。最多 ${maxRounds} 轮工具调用、最多 ${maxRenderedPages} 张页图；只在确有必要时查阅，信息足够时直接回答。`,
    '引用参考资料时注明 refId 与页码或小节，不要编造不存在的页码、定理号或公式号。',
  ].join('\n');
}

const BUDGET_EXHAUSTED_NOTE = '（参考资料查阅次数已达上限。请不要再调用工具，直接基于已有信息给出最终回答。）';

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new CancelledError();
}

/** Resolves `promise`, or rejects with `CancelledError` as soon as `signal` aborts. */
function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  throwIfAborted(signal);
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

/** The first request failed because the service does not take `tools`. */
export function isToolsUnsupportedError(error: unknown): boolean {
  if (!(error instanceof OpenAIError) || error.kind !== 'http') return false;
  if (error.status === 400 || error.status === 422) return true;
  return /\btools?\b|function[ _-]?call/i.test(error.message);
}

interface ToolOutcome {
  content: string;
  ok: boolean;
  image?: { refId: string; name: string; page: number; base64: string };
}

const asRecord = (value: unknown): Record<string, unknown> => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {});

const errorText = (error: unknown): string => `错误：${error instanceof Error ? error.message : String(error)}`;

export async function runReferenceToolLoop(options: ReferenceToolLoopOptions): Promise<ReferenceToolLoopResult> {
  const { client, model, thoughtLevel, store, signal } = options;
  const maxRounds = Math.max(0, options.maxRounds ?? 3);
  const maxRenderedPages = Math.max(0, options.maxRenderedPages ?? 4);
  let textBudget = Math.max(0, options.maxToolTextChars ?? 16_000);

  const messages: ChatStepMessage[] = [...options.initialMessages];
  const toolCalls: ToolCallRecord[] = [];
  const viewedPages: Array<{ refId: string; page: number }> = [];
  let rounds = 0;
  let renderedPages = 0;

  const result = (text: string, degraded = false): ReferenceToolLoopResult => ({ text, messages, rounds, renderedPages, toolCalls, viewedPages, degraded });

  const execute = async (call: ToolCall): Promise<ToolOutcome> => {
    let args: Record<string, unknown>;
    try {
      args = asRecord(call.arguments.trim() ? JSON.parse(call.arguments) : {});
    } catch {
      return { content: '错误：工具参数不是合法的 JSON。', ok: false };
    }
    const refId = typeof args.refId === 'string' ? args.refId : undefined;
    try {
      switch (call.name as ReferenceToolName) {
        case 'list_refs':
          return { content: JSON.stringify(store.listRefs()), ok: true };
        case 'get_outline': {
          if (!refId) return { content: '错误：缺少 refId。', ok: false };
          const outline = await raceAbort(store.getOutline(refId), signal);
          return { content: JSON.stringify({ refId, outline: outline.slice(0, 200), truncated: outline.length > 200 }), ok: true };
        }
        case 'search_text': {
          const query = typeof args.query === 'string' ? args.query : '';
          if (!query.trim()) return { content: '错误：缺少 query。', ok: false };
          const hits = await raceAbort(store.searchText(query, refId), signal);
          return { content: JSON.stringify({ query, hits }), ok: true };
        }
        case 'read_text_slice': {
          if (!refId) return { content: '错误：缺少 refId。', ok: false };
          const slice = await raceAbort(store.readTextSlice(refId, Number(args.start), Number(args.end)), signal);
          return { content: JSON.stringify(slice), ok: true };
        }
        case 'render_pdf_page': {
          if (!refId) return { content: '错误：缺少 refId。', ok: false };
          if (renderedPages >= maxRenderedPages) {
            return { content: `错误：本次请求的参考页图已达上限（${maxRenderedPages} 张），请改用 read_text_slice 或基于已有信息回答。`, ok: false };
          }
          // Counted before rendering: failures use up the budget too.
          renderedPages += 1;
          const image = await raceAbort(store.renderPdfPage(refId, Number(args.page)), signal);
          viewedPages.push({ refId: image.refId, page: image.page });
          return {
            content: `已附上参考资料 ${image.name} 第 ${image.page} 页高清图像（见下一条消息）。`,
            ok: true,
            image: { refId: image.refId, name: image.name, page: image.page, base64: image.base64 },
          };
        }
        default:
          return { content: `错误：未知工具 ${call.name}。可用工具：${TOOL_NAMES.join('、')}。`, ok: false };
      }
    } catch (error) {
      if (error instanceof CancelledError || signal?.aborted) throw new CancelledError();
      return { content: errorText(error), ok: false };
    }
  };

  /** Charges tool text against the shared budget (truncating the overflow). */
  const charge = (content: string): string => {
    if (textBudget <= 0) return '错误：本次请求的工具返回文本预算已用完，请基于已有信息回答。';
    const kept = content.length > textBudget ? content.slice(0, textBudget) + '…（已截断：工具文本预算用完）' : content;
    textBudget -= Math.min(content.length, textBudget);
    return kept;
  };

  let forcedFinal = false;
  for (;;) {
    throwIfAborted(signal);
    const allowTools = rounds < maxRounds && textBudget > 0;
    if (!allowTools && rounds > 0 && !forcedFinal) {
      forcedFinal = true;
      messages.push({ role: 'user', content: BUDGET_EXHAUSTED_NOTE });
    }

    let step: ChatStepResult;
    try {
      step = await client.sendChatStep(messages, { model, thoughtLevel, ...(allowTools ? { tools: REFERENCE_TOOLS } : {}), signal });
    } catch (error) {
      if (signal?.aborted) throw new CancelledError();
      if (rounds === 0 && allowTools && isToolsUnsupportedError(error)) {
        const plain = await client.sendChatStep(messages, { model, thoughtLevel, signal });
        throwIfAborted(signal);
        return result(plain.text, true);
      }
      throw error;
    }
    throwIfAborted(signal);

    if (!allowTools || step.toolCalls.length === 0) {
      if (!step.text.trim()) throw new OpenAIError('emptyReply', '模型没有返回最终回答。');
      return result(step.text);
    }

    messages.push(step.assistantMessage);
    rounds += 1;
    const images: NonNullable<ToolOutcome['image']>[] = [];
    for (const call of step.toolCalls) {
      throwIfAborted(signal);
      const outcome = await execute(call);
      toolCalls.push({ name: call.name, arguments: call.arguments, ok: outcome.ok });
      messages.push({ role: 'tool', tool_call_id: call.id, content: charge(outcome.content) });
      if (outcome.image) images.push(outcome.image);
    }
    if (images.length) {
      const content: ChatContentPart[] = [{ type: 'text', text: '以下是 render_pdf_page 工具返回的参考资料页图像：' }];
      for (const image of images) {
        content.push({ type: 'text', text: `【${image.refId} · ${image.name} 第 ${image.page} 页】` });
        content.push({ type: 'image_url', image_url: { url: 'data:image/png;base64,' + image.base64 } });
      }
      messages.push({ role: 'user', content });
    }
  }
}
