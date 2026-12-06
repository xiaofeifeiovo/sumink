import { describe, expect, it } from 'vitest';
import { OpenAICompatibleClient, OpenAIError, type ChatStepMessage, type ChatStepOptions, type ChatStepResult, type FetchFn } from './openai';
import { ReferenceAccessError, type ReferenceQuerySource } from './referenceStore';
import { REFERENCE_TOOLS, isToolsUnsupportedError, referenceToolGuide, runReferenceToolLoop, type ToolLoopClient } from './toolHarness';
import { CancelledError } from './types';

type Step = ChatStepResult | Error | ((messages: readonly ChatStepMessage[]) => ChatStepResult | Promise<ChatStepResult>);

/** Scripted client: records a copy of every request and answers with the next scripted step. */
function scriptedClient(steps: Step[]) {
  const requests: Array<{ messages: ChatStepMessage[]; options: ChatStepOptions }> = [];
  const client: ToolLoopClient = {
    async sendChatStep(messages, options) {
      requests.push({ messages: structuredClone([...messages]), options: { ...options, signal: undefined } });
      const next = steps.shift();
      if (!next) throw new Error('no scripted step');
      if (next instanceof Error) throw next;
      return typeof next === 'function' ? next(messages) : next;
    },
  };
  return { client, requests };
}

let callSeq = 0;
const calls = (...list: Array<[string, Record<string, unknown>]>): ChatStepResult => {
  const toolCalls = list.map(([name, args]) => ({ id: `call_${++callSeq}`, name, arguments: JSON.stringify(args) }));
  return {
    text: '',
    toolCalls,
    assistantMessage: { role: 'assistant', content: null, tool_calls: toolCalls.map((c) => ({ id: c.id, type: 'function' as const, function: { name: c.name, arguments: c.arguments } })) },
  };
};
const answer = (text: string): ChatStepResult => ({ text, toolCalls: [], assistantMessage: { role: 'assistant', content: text } });

/** In-memory L2 source with one PDF and one Markdown file; counts renders. */
function fakeSource(options: { failRender?: boolean } = {}) {
  const renders: Array<[string, number]> = [];
  const known = new Set(['ref_1', 'ref_2']);
  const check = (refId: string) => {
    if (!known.has(refId)) throw new ReferenceAccessError(`未知的参考资料 refId：${refId}`);
  };
  const source: ReferenceQuerySource = {
    listRefs: () => [
      { refId: 'ref_1', name: 'paper.pdf', kind: 'pdf', pageCount: 10, available: true },
      { refId: 'ref_2', name: 'notes.md', kind: 'markdown', charCount: 900, available: true },
    ],
    async getOutline(refId) {
      check(refId);
      return [{ title: '定理 3.2', page: 4 }];
    },
    async searchText(query, refId) {
      if (refId) check(refId);
      return [{ refId: 'ref_1', name: 'paper.pdf', page: 4, offset: 120, snippet: `…${query}…`, score: 10 }];
    },
    async readTextSlice(refId, start, end) {
      check(refId);
      const text = 'x'.repeat(Math.max(0, end - start));
      return { refId, name: 'notes.md', start, end, total: 900, text };
    },
    async renderPdfPage(refId, page) {
      check(refId);
      renders.push([refId, page]);
      if (options.failRender) throw new Error('render failed');
      return { refId, name: 'paper.pdf', page, base64: `PNG${page}`, width: 10, height: 10 };
    },
  };
  return { source, renders };
}

const initial: ChatStepMessage[] = [
  { role: 'system', content: 'sys' },
  { role: 'user', content: '这一步为什么成立？' },
];

describe('runReferenceToolLoop', () => {
  it('runs several tool rounds and follows page images with a user message', async () => {
    const { source, renders } = fakeSource();
    const { client, requests } = scriptedClient([
      calls(['list_refs', {}], ['search_text', { query: '定理 3.2' }]),
      calls(['render_pdf_page', { refId: 'ref_1', page: 4 }], ['get_outline', { refId: 'ref_2' }]),
      answer('由 ref_1 第 4 页定理 3.2 可知……'),
    ]);
    const out = await runReferenceToolLoop({ client, model: 'm', thoughtLevel: 'low', initialMessages: initial, store: source });
    expect(out.text).toBe('由 ref_1 第 4 页定理 3.2 可知……');
    expect(out.rounds).toBe(2);
    expect(out.renderedPages).toBe(1);
    expect(out.viewedPages).toEqual([{ refId: 'ref_1', page: 4 }]);
    expect(out.degraded).toBe(false);
    expect(renders).toEqual([['ref_1', 4]]);
    expect(out.toolCalls.map((c) => [c.name, c.ok])).toEqual([
      ['list_refs', true],
      ['search_text', true],
      ['render_pdf_page', true],
      ['get_outline', true],
    ]);
    expect(requests).toHaveLength(3);
    expect(requests.every((r) => r.options.tools === REFERENCE_TOOLS)).toBe(true);
    expect(requests[0].options).toMatchObject({ model: 'm', thoughtLevel: 'low' });

    // Round 2 transcript: assistant(tool_calls) → tool → tool → user(image).
    const third = requests[2].messages;
    expect(third.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'tool', 'tool', 'assistant', 'tool', 'tool', 'user']);
    expect(third[6]).toMatchObject({ role: 'tool', content: '已附上参考资料 paper.pdf 第 4 页高清图像（见下一条消息）。' });
    const imageMessage = third[8] as { role: 'user'; content: Array<{ type: string; image_url?: { url: string }; text?: string }> };
    expect(imageMessage.content.filter((p) => p.type === 'image_url').map((p) => p.image_url!.url)).toEqual(['data:image/png;base64,PNG4']);
    expect(imageMessage.content[1].text).toBe('【ref_1 · paper.pdf 第 4 页】');
    // Every tool message answers the matching call id.
    const ids = (third[2] as { tool_calls: Array<{ id: string }> }).tool_calls.map((c) => c.id);
    expect([third[3], third[4]].map((m) => (m as { tool_call_id: string }).tool_call_id)).toEqual(ids);
  });

  it('refuses page images past the budget of 4 (failed renders count too)', async () => {
    const { source, renders } = fakeSource({ failRender: true });
    const { client, requests } = scriptedClient([
      calls(['render_pdf_page', { refId: 'ref_1', page: 1 }], ['render_pdf_page', { refId: 'ref_1', page: 2 }], ['render_pdf_page', { refId: 'ref_1', page: 3 }]),
      calls(['render_pdf_page', { refId: 'ref_1', page: 4 }], ['render_pdf_page', { refId: 'ref_1', page: 5 }]),
      answer('done'),
    ]);
    const out = await runReferenceToolLoop({ client, model: 'm', initialMessages: initial, store: source });
    expect(renders.map(([, p]) => p)).toEqual([1, 2, 3, 4]);
    expect(out.renderedPages).toBe(4);
    const last = requests[2].messages;
    const toolContents = last.filter((m) => m.role === 'tool').map((m) => (m as { content: string }).content);
    expect(toolContents.slice(0, 4).every((c) => c === '错误：render failed')).toBe(true);
    expect(toolContents[4]).toBe('错误：本次请求的参考页图已达上限（4 张），请改用 read_text_slice 或基于已有信息回答。');
    // No image message when every render failed.
    expect(last.some((m) => m.role === 'user' && Array.isArray(m.content))).toBe(false);
  });

  it('forces a final answer without tools after 3 rounds', async () => {
    const { source } = fakeSource();
    const { client, requests } = scriptedClient([
      calls(['list_refs', {}]),
      calls(['get_outline', { refId: 'ref_1' }]),
      calls(['search_text', { query: 'a' }]),
      answer('最终回答'),
    ]);
    const out = await runReferenceToolLoop({ client, model: 'm', initialMessages: initial, store: source });
    expect(out).toMatchObject({ text: '最终回答', rounds: 3 });
    expect(requests.map((r) => r.options.tools === REFERENCE_TOOLS)).toEqual([true, true, true, false]);
    expect(requests[3].options).not.toHaveProperty('tools');
    expect(requests[3].messages.at(-1)).toEqual({ role: 'user', content: '（参考资料查阅次数已达上限。请不要再调用工具，直接基于已有信息给出最终回答。）' });
  });

  it('stops offering tools once the tool text budget is spent', async () => {
    const { source } = fakeSource();
    const { client, requests } = scriptedClient([calls(['read_text_slice', { refId: 'ref_2', start: 0, end: 900 }]), answer('ok')]);
    const out = await runReferenceToolLoop({ client, model: 'm', initialMessages: initial, store: source, maxToolTextChars: 100 });
    expect(out.text).toBe('ok');
    const tool = requests[1].messages.find((m) => m.role === 'tool') as { content: string };
    expect(tool.content.endsWith('…（已截断：工具文本预算用完）')).toBe(true);
    expect(tool.content.length).toBeLessThan(140);
    expect(requests[1].options).not.toHaveProperty('tools');
  });

  it('answers bad refIds, paths, unknown tools and broken JSON with tool errors (no crash)', async () => {
    const { source, renders } = fakeSource();
    const { client, requests } = scriptedClient([
      {
        text: '',
        toolCalls: [
          { id: 'a', name: 'read_text_slice', arguments: '{"refId":"/etc/passwd","start":0,"end":10}' },
          { id: 'b', name: 'render_pdf_page', arguments: '{"refId":"ref_9","page":1}' },
          { id: 'c', name: 'delete_file', arguments: '{}' },
          { id: 'd', name: 'get_outline', arguments: '{not json' },
          { id: 'e', name: 'get_outline', arguments: '{}' },
        ],
        assistantMessage: { role: 'assistant', content: null },
      },
      answer('fine'),
    ]);
    const out = await runReferenceToolLoop({ client, model: 'm', initialMessages: initial, store: source });
    expect(out.text).toBe('fine');
    const tools = requests[1].messages.filter((m) => m.role === 'tool') as Array<{ tool_call_id: string; content: string }>;
    expect(tools.map((t) => t.tool_call_id)).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(tools[0].content).toBe('错误：未知的参考资料 refId：/etc/passwd');
    expect(tools[1].content).toBe('错误：未知的参考资料 refId：ref_9');
    expect(tools[2].content).toMatch(/^错误：未知工具 delete_file/);
    expect(tools[3].content).toBe('错误：工具参数不是合法的 JSON。');
    expect(tools[4].content).toBe('错误：缺少 refId。');
    expect(out.toolCalls.every((c) => !c.ok)).toBe(true);
    // The rejected render still used one page of the budget; nothing was rendered.
    expect(out.renderedPages).toBe(1);
    expect(renders).toEqual([]);
  });

  it('degrades to one plain request when the service rejects tools', async () => {
    const { source } = fakeSource();
    const { client, requests } = scriptedClient([OpenAIError.http(400, 'tools is not supported'), answer('plain answer')]);
    const out = await runReferenceToolLoop({ client, model: 'm', initialMessages: initial, store: source });
    expect(out).toMatchObject({ text: 'plain answer', degraded: true, rounds: 0 });
    expect(requests[0].options.tools).toBe(REFERENCE_TOOLS);
    expect(requests[1].options).not.toHaveProperty('tools');
    expect(requests[1].messages).toEqual(initial);

    expect(isToolsUnsupportedError(OpenAIError.http(422, ''))).toBe(true);
    expect(isToolsUnsupportedError(OpenAIError.http(500, 'function calling unavailable'))).toBe(true);
    expect(isToolsUnsupportedError(OpenAIError.http(401, 'bad key'))).toBe(false);
    expect(isToolsUnsupportedError(new Error('400'))).toBe(false);

    // Other errors (or a 400 after the first round) propagate.
    const auth = scriptedClient([OpenAIError.http(401, 'bad key')]);
    await expect(runReferenceToolLoop({ client: auth.client, model: 'm', initialMessages: initial, store: source })).rejects.toMatchObject({ status: 401 });
    const later = scriptedClient([calls(['list_refs', {}]), OpenAIError.http(400, 'context too long')]);
    await expect(runReferenceToolLoop({ client: later.client, model: 'm', initialMessages: initial, store: source })).rejects.toMatchObject({ status: 400 });
  });

  it('stops at once when cancelled', async () => {
    const { source } = fakeSource();
    const controller = new AbortController();
    const { client, requests } = scriptedClient([
      () => {
        controller.abort();
        return calls(['list_refs', {}]);
      },
      answer('never'),
    ]);
    await expect(runReferenceToolLoop({ client, model: 'm', initialMessages: initial, store: source, signal: controller.signal })).rejects.toBeInstanceOf(CancelledError);
    expect(requests).toHaveLength(1);

    // A slow tool is abandoned on abort.
    const slow = new AbortController();
    const hanging: ReferenceQuerySource = { ...source, getOutline: () => new Promise(() => undefined) };
    const run = runReferenceToolLoop({ client: scriptedClient([calls(['get_outline', { refId: 'ref_1' }])]).client, model: 'm', initialMessages: initial, store: hanging, signal: slow.signal });
    setTimeout(() => slow.abort(), 5);
    await expect(run).rejects.toBeInstanceOf(CancelledError);
  });

  it('works end to end with the real client over a scripted transport', async () => {
    const { source } = fakeSource();
    const bodies: Array<Record<string, unknown>> = [];
    const replies = [
      { choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 't1', type: 'function', function: { name: 'render_pdf_page', arguments: '{"refId":"ref_1","page":2}' } }] }, finish_reason: 'tool_calls' }] },
      { choices: [{ message: { role: 'assistant', content: '见 ref_1 第 2 页。' }, finish_reason: 'stop' }] },
    ];
    const fetchFn: FetchFn = async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify(replies.shift()), { status: 200 });
    };
    const client = new OpenAICompatibleClient({ baseUrl: 'https://api.test/v1', fetchFn });
    const out = await runReferenceToolLoop({ client, model: 'gpt', initialMessages: initial, store: source });
    expect(out.text).toBe('见 ref_1 第 2 页。');
    const messages = bodies[1].messages as Array<Record<string, unknown>>;
    expect(messages.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'tool', 'user']);
    expect(messages[2]).toEqual({ role: 'assistant', content: null, tool_calls: [{ id: 't1', type: 'function', function: { name: 'render_pdf_page', arguments: '{"refId":"ref_1","page":2}' } }] });
    expect(messages[3]).toEqual({ role: 'tool', tool_call_id: 't1', content: '已附上参考资料 paper.pdf 第 2 页高清图像（见下一条消息）。' });
    expect(JSON.stringify(messages[4])).toContain('data:image/png;base64,PNG2');
  });

  it('describes the tools for the system prompt', () => {
    expect(REFERENCE_TOOLS.map((t) => t.function.name)).toEqual(['list_refs', 'get_outline', 'search_text', 'read_text_slice', 'render_pdf_page']);
    expect(referenceToolGuide()).toContain('最多 3 轮工具调用、最多 4 张页图');
  });
});
