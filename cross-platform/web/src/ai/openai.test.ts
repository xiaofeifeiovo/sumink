import { describe, expect, it } from 'vitest';
import { OpenAICompatibleClient, OpenAIError, applyCorsProxy, type ChatToolDefinition, type FetchFn } from './openai';
import { normalizeBaseUrl } from './settings';
import { CancelledError, pngPart, textPart } from './types';

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: Record<string, unknown> | null;
}

/** A scripted transport: records every call and answers with the next scripted response. */
function mockFetch(responses: Array<{ status?: number; json?: unknown; text?: string } | Error>) {
  const calls: Call[] = [];
  const fetchFn: FetchFn = async (url, init) => {
    calls.push({
      url,
      method: init?.method ?? 'GET',
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: init?.body ? JSON.parse(String(init.body)) : null,
    });
    const next = responses.shift();
    if (!next) throw new Error('no scripted response');
    if (next instanceof Error) throw next;
    const text = next.text ?? JSON.stringify(next.json);
    return new Response(text, { status: next.status ?? 200 });
  };
  return { calls, fetchFn };
}

const reply = (content: unknown, extra: Record<string, unknown> = {}) => ({
  json: { choices: [{ message: { role: 'assistant', content, ...extra }, finish_reason: 'stop' }] },
});

describe('normalizeBaseUrl', () => {
  it('accepts pasted endpoints and trailing slashes', () => {
    expect(normalizeBaseUrl('  https://api.openai.com/v1/  ')).toBe('https://api.openai.com/v1');
    expect(normalizeBaseUrl('https://api.example.com/v1/chat/completions')).toBe('https://api.example.com/v1');
    expect(normalizeBaseUrl('http://localhost:11434/v1/completions/')).toBe('http://localhost:11434/v1');
    expect(normalizeBaseUrl('https://x.test///')).toBe('https://x.test');
  });

  it('rejects non-http(s) or host-less URLs', () => {
    expect(normalizeBaseUrl('')).toBeNull();
    expect(normalizeBaseUrl('ftp://example.com/v1')).toBeNull();
    expect(normalizeBaseUrl('api.openai.com/v1')).toBeNull();
    expect(normalizeBaseUrl('file:///tmp')).toBeNull();
  });
});

describe('OpenAICompatibleClient', () => {
  it('lists models from GET /models, sorted, with the standard effort levels', async () => {
    const { calls, fetchFn } = mockFetch([{ json: { data: [{ id: 'gpt-b' }, { id: 'gpt-a' }, { nope: 1 }] } }]);
    const client = new OpenAICompatibleClient({ baseUrl: 'https://api.test/v1/', apiKey: 'sk-1', fetchFn });
    const catalog = await client.fetchModels();
    expect(catalog.models).toEqual(['gpt-a', 'gpt-b']);
    expect(catalog.thoughtLevels).toEqual(['low', 'medium', 'high', 'xhigh']);
    expect(calls[0]).toMatchObject({ url: 'https://api.test/v1/models', method: 'GET' });
    expect(calls[0].headers.Authorization).toBe('Bearer sk-1');
  });

  it('posts one multimodal user message and reads the reply', async () => {
    const { calls, fetchFn } = mockFetch([reply('x^2')]);
    const client = new OpenAICompatibleClient({ baseUrl: 'https://api.test/v1', apiKey: 'sk-2', fetchFn });
    const text = await client.send([textPart('prompt'), pngPart('AAAA')], { model: 'm1', thoughtLevel: 'high' });
    expect(text).toBe('x^2');
    expect(calls[0].url).toBe('https://api.test/v1/chat/completions');
    expect(calls[0].method).toBe('POST');
    expect(calls[0].headers['Content-Type']).toBe('application/json');
    expect(calls[0].body).toEqual({
      model: 'm1',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'prompt' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
          ],
        },
      ],
      reasoning_effort: 'high',
    });
  });

  it('omits reasoning_effort and the Authorization header when empty', async () => {
    const { calls, fetchFn } = mockFetch([reply('ok')]);
    const client = new OpenAICompatibleClient({ baseUrl: 'http://localhost:1234/v1', fetchFn });
    await client.send([textPart('hi')], { model: 'local', thoughtLevel: '' });
    expect(calls[0].body).not.toHaveProperty('reasoning_effort');
    expect(calls[0].headers).not.toHaveProperty('Authorization');
  });

  it('joins a list of text parts', async () => {
    const { fetchFn } = mockFetch([reply([{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }])]);
    const client = new OpenAICompatibleClient({ baseUrl: 'https://api.test/v1', fetchFn });
    expect(await client.send([textPart('x')], { model: 'm' })).toBe('ab');
  });

  it.each([
    [401, 'API 拒绝了请求（401），请检查 API Key。'],
    [403, 'API 拒绝了请求（403），请检查 API Key。'],
    [404, 'API 地址或模型不存在（404），请检查 Base URL 和模型名。'],
    [429, '请求太频繁或额度不足（429）。'],
    [500, 'API 返回错误（500）。'],
  ])('reports HTTP %i clearly', async (status, message) => {
    const { fetchFn } = mockFetch([{ status, json: { error: { message: 'detail here' } } }]);
    const client = new OpenAICompatibleClient({ baseUrl: 'https://api.test/v1', fetchFn });
    const error = await client.send([textPart('x')], { model: 'm' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OpenAIError);
    expect((error as OpenAIError).status).toBe(status);
    expect((error as Error).message).toBe(`${message}\n\ndetail here`);
  });

  it('reports refusals, content filtering, empty and malformed replies', async () => {
    const { fetchFn } = mockFetch([
      reply(null, { refusal: 'no' }),
      { json: { choices: [{ message: { content: 'x' }, finish_reason: 'content_filter' }] } },
      reply('   '),
      { text: 'not json' },
    ]);
    const client = new OpenAICompatibleClient({ baseUrl: 'https://api.test/v1', fetchFn });
    const kinds: string[] = [];
    for (let i = 0; i < 4; i++) {
      kinds.push(await client.send([textPart('x')], { model: 'm' }).then(() => 'ok', (e: OpenAIError) => e.kind));
    }
    expect(kinds).toEqual(['refused', 'refused', 'emptyReply', 'badResponse']);
  });

  it('needs a model and a valid base URL', async () => {
    const { calls, fetchFn } = mockFetch([]);
    const client = new OpenAICompatibleClient({ baseUrl: 'https://api.test/v1', fetchFn });
    await expect(client.send([textPart('x')], { model: ' ' })).rejects.toMatchObject({ kind: 'missingModel' });
    const bad = new OpenAICompatibleClient({ baseUrl: 'nope', fetchFn });
    await expect(bad.fetchModels()).rejects.toMatchObject({ kind: 'invalidBaseUrl' });
    expect(calls).toHaveLength(0);
  });

  it('turns transport failures into a CORS-aware network error, and aborts into cancellation', async () => {
    const { fetchFn } = mockFetch([new TypeError('Failed to fetch')]);
    const client = new OpenAICompatibleClient({ baseUrl: 'https://api.test/v1', fetchFn });
    await expect(client.send([textPart('x')], { model: 'm' })).rejects.toMatchObject({ kind: 'network' });

    const controller = new AbortController();
    controller.abort();
    await expect(client.send([textPart('x')], { model: 'm', signal: controller.signal })).rejects.toBeInstanceOf(CancelledError);
  });

  it('routes through a CORS proxy prefix', async () => {
    expect(applyCorsProxy('https://a.test/v1/models', '')).toBe('https://a.test/v1/models');
    expect(applyCorsProxy('https://a.test/v1/models', 'https://p.test/?url=')).toBe('https://p.test/?url=https%3A%2F%2Fa.test%2Fv1%2Fmodels');
    expect(applyCorsProxy('https://a.test/v1/models', 'https://p.test/fetch/')).toBe('https://p.test/fetch/https://a.test/v1/models');
    expect(applyCorsProxy('https://a.test/v1/models', 'https://p.test/{url}?x=1')).toBe('https://p.test/https%3A%2F%2Fa.test%2Fv1%2Fmodels?x=1');
    const { calls, fetchFn } = mockFetch([{ json: { data: [] } }]);
    await new OpenAICompatibleClient({ baseUrl: 'https://a.test/v1', corsProxy: 'https://p.test/', fetchFn }).fetchModels();
    expect(calls[0].url).toBe('https://p.test/https://a.test/v1/models');
  });
});

describe('OpenAICompatibleClient: giving up on a request', () => {
  /** A desktop / Bridge route that never answers; keeps the signal it was given. */
  function stuckEnvelope() {
    const signals: Array<AbortSignal | undefined> = [];
    return { signals, envelope: (_request: unknown, signal?: AbortSignal) => (signals.push(signal), new Promise<never>(() => undefined)) };
  }

  it('a timeout reaches the desktop / Bridge route, so the call stops there too', async () => {
    const t = stuckEnvelope();
    const client = new OpenAICompatibleClient({ baseUrl: 'https://api.test/v1', envelope: t.envelope, timeoutMs: 10 });
    await expect(client.send([textPart('x')], { model: 'm' })).rejects.toMatchObject({ kind: 'network', message: '请求超时，请稍后重试。' });
    expect(t.signals[0]?.aborted).toBe(true);
  });

  it('cancelling reaches the route as well, and is told apart from a timeout', async () => {
    const t = stuckEnvelope();
    const client = new OpenAICompatibleClient({ baseUrl: 'https://api.test/v1', envelope: t.envelope, timeoutMs: 10_000 });
    const controller = new AbortController();
    const pending = client.send([textPart('x')], { model: 'm', signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toBeInstanceOf(CancelledError);
    expect(t.signals[0]?.aborted).toBe(true);
  });

  /** Headers arrive at once, the body never ends. */
  const stalledBody = () => {
    const signals: Array<AbortSignal | null | undefined> = [];
    const fetchFn: FetchFn = async (_url, init) => {
      signals.push(init?.signal);
      return new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode('{"choices":')) }));
    };
    return { signals, fetchFn };
  };

  it('a reply whose body stalls times out', async () => {
    const t = stalledBody();
    const client = new OpenAICompatibleClient({ baseUrl: 'https://api.test/v1', fetchFn: t.fetchFn, timeoutMs: 10 });
    await expect(client.send([textPart('x')], { model: 'm' })).rejects.toMatchObject({ kind: 'network', message: '请求超时，请稍后重试。' });
    expect(t.signals[0]?.aborted).toBe(true);
  });

  it('a reply whose body stalls can be cancelled', async () => {
    const t = stalledBody();
    const client = new OpenAICompatibleClient({ baseUrl: 'https://api.test/v1', fetchFn: t.fetchFn, timeoutMs: 10_000 });
    const controller = new AbortController();
    const pending = client.send([textPart('x')], { model: 'm', signal: controller.signal });
    setTimeout(() => controller.abort(), 5);
    await expect(pending).rejects.toBeInstanceOf(CancelledError);
  });
});

describe('ChatConversation', () => {
  it('keeps the full user / assistant history and closes after a failure', async () => {
    const { calls, fetchFn } = mockFetch([reply('first'), reply('second'), { status: 500, json: { error: 'boom' } }]);
    const client = new OpenAICompatibleClient({ baseUrl: 'https://api.test/v1', fetchFn });
    const conversation = client.openConversation({ model: 'm', thoughtLevel: 'low' });
    expect(await conversation.send([textPart('one')])).toBe('first');
    expect(await conversation.send([textPart('two')])).toBe('second');
    const messages = calls[1].body!.messages as Array<{ role: string; content: unknown }>;
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(messages[1].content).toBe('first');
    expect(calls[1].body!.reasoning_effort).toBe('low');

    await expect(conversation.send([textPart('three')])).rejects.toBeInstanceOf(OpenAIError);
    expect(conversation.isUsable).toBe(false);
    await expect(conversation.send([textPart('four')])).rejects.toBeInstanceOf(CancelledError);
  });

  it('is unusable once closed', () => {
    const client = new OpenAICompatibleClient({ baseUrl: 'https://api.test/v1', fetchFn: mockFetch([]).fetchFn });
    const conversation = client.openConversation({ model: 'm' });
    expect(conversation.isUsable).toBe(true);
    conversation.close();
    expect(conversation.isUsable).toBe(false);
    expect(() => client.openConversation({ model: '' })).toThrow(OpenAIError);
  });
});

describe('sendChatStep (tool calling)', () => {
  const tool: ChatToolDefinition = {
    type: 'function',
    function: { name: 'list_refs', description: 'List references', parameters: { type: 'object', properties: {} } },
  };
  const toolReply = (calls: unknown[], content: unknown = null) => reply(content, { tool_calls: calls });

  it('sends tools only when non-empty and returns tool calls without throwing emptyReply', async () => {
    const { calls, fetchFn } = mockFetch([
      toolReply([{ id: 'call_a', type: 'function', function: { name: 'list_refs', arguments: '{}' } }], ''),
      reply('final'),
    ]);
    const client = new OpenAICompatibleClient({ baseUrl: 'https://api.test/v1', fetchFn });
    const step = await client.sendChatStep([{ role: 'system', content: 'sys' }, { role: 'user', content: 'q' }], { model: 'm', thoughtLevel: 'low', tools: [tool] });
    expect(step.text).toBe('');
    expect(step.toolCalls).toEqual([{ id: 'call_a', name: 'list_refs', arguments: '{}' }]);
    expect(step.assistantMessage).toEqual({
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'call_a', type: 'function', function: { name: 'list_refs', arguments: '{}' } }],
    });
    expect(calls[0].body).toEqual({
      model: 'm',
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'q' },
      ],
      reasoning_effort: 'low',
      tools: [tool],
    });

    const done = await client.sendChatStep(
      [{ role: 'user', content: 'q' }, step.assistantMessage, { role: 'tool', tool_call_id: 'call_a', content: '[]' }],
      { model: 'm', tools: [] },
    );
    expect(done).toEqual({ text: 'final', toolCalls: [], assistantMessage: { role: 'assistant', content: 'final' } });
    expect(calls[1].body).not.toHaveProperty('tools');
    expect((calls[1].body!.messages as unknown[])[2]).toEqual({ role: 'tool', tool_call_id: 'call_a', content: '[]' });
  });

  it('tolerates object arguments and missing ids; rejects replies with neither text nor calls', async () => {
    const { fetchFn } = mockFetch([
      toolReply([{ function: { name: 'search_text', arguments: { query: 'x' } } }, { function: {} }, 'junk']),
      reply('  ', { tool_calls: [] }),
      { status: 400, json: { error: { message: 'tools not supported' } } },
    ]);
    const client = new OpenAICompatibleClient({ baseUrl: 'https://api.test/v1', fetchFn });
    const step = await client.sendChatStep([{ role: 'user', content: 'q' }], { model: 'm', tools: [tool] });
    expect(step.toolCalls).toEqual([{ id: 'call_0', name: 'search_text', arguments: '{"query":"x"}' }]);
    await expect(client.sendChatStep([{ role: 'user', content: 'q' }], { model: 'm' })).rejects.toMatchObject({ kind: 'emptyReply' });
    await expect(client.sendChatStep([{ role: 'user', content: 'q' }], { model: 'm', tools: [tool] })).rejects.toMatchObject({ kind: 'http', status: 400 });
  });

  it('needs a model and honours cancellation', async () => {
    const { calls, fetchFn } = mockFetch([]);
    const client = new OpenAICompatibleClient({ baseUrl: 'https://api.test/v1', fetchFn });
    await expect(client.sendChatStep([{ role: 'user', content: 'q' }], { model: '' })).rejects.toMatchObject({ kind: 'missingModel' });
    const controller = new AbortController();
    controller.abort();
    await expect(client.sendChatStep([{ role: 'user', content: 'q' }], { model: 'm', signal: controller.signal })).rejects.toBeInstanceOf(CancelledError);
    expect(calls).toHaveLength(0);
  });
});
