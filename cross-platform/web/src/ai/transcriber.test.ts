import { describe, expect, it } from 'vitest';
import type { BoardState } from '../wasm/contract';
import type { FetchFn } from './openai';
import { defaultSettings, DEFAULT_PROVIDER_ID, type AISettings } from './settings';
import { AINotConfiguredError, AITranscriber, AcpUnavailableError, AskEmptySelectionError } from './transcriber';
import type { AiImageRenderer } from './render';
import type { FrozenReferenceSnapshot } from './referenceStore';
import { CancelledError, pngPart, textPart, type AIModule } from './types';
import { createWebAdapter } from '../platform/webAdapter';
import type { PlatformAdapter, PlatformInfo } from '../platform/types';
import { board, fakeRenderer, stroke, testEngine } from './testHarness';

const engine = testEngine();
const prompts = engine.aiPrompts();

interface Sent {
  model: string;
  texts: string[];
  images: string[];
  reasoning?: string;
}

function setup(replies: string[], configure: (s: AISettings) => AISettings = (s) => s) {
  const sent: Sent[] = [];
  const fetchFn: FetchFn = async (url, init) => {
    if (url.endsWith('/models')) return new Response(JSON.stringify({ data: [{ id: 'vision-1' }] }));
    const body = JSON.parse(String(init?.body));
    const content = body.messages[body.messages.length - 1].content as Array<Record<string, any>>;
    sent.push({
      model: body.model,
      reasoning: body.reasoning_effort,
      texts: content.filter((c) => c.type === 'text').map((c) => c.text),
      images: content.filter((c) => c.type === 'image_url').map((c) => String(c.image_url.url).replace('data:image/png;base64,', '')),
    });
    return new Response(JSON.stringify({ choices: [{ message: { content: replies.shift() ?? '' } }] }));
  };
  let settings = defaultSettings({ formulaPrompt: prompts.defaultFormula, documentPrompt: prompts.defaultDocument });
  settings = { ...settings, providers: [{ ...settings.providers[0], baseUrl: 'https://api.test/v1', apiKey: 'k' }] };
  for (const m of ['formula', 'document', 'segmentation', 'check'] as const) {
    settings.routes[m] = { providerId: DEFAULT_PROVIDER_ID, model: `${m}-model`, thoughtLevel: m === 'document' ? 'medium' : '' };
  }
  settings = configure(settings);
  const log: string[] = [];
  const transcriber = new AITranscriber({ engine, settings: () => settings, renderer: fakeRenderer(log), fetchFn });
  return { transcriber, sent, log, settings, fetchFn };
}

describe('AITranscriber: 局部转换', () => {
  it('sends the formula crop with the formula prompt and cleans the LaTeX', async () => {
    const t = setup(['```latex\n$$\\frac{a}{b}$$\n```']);
    const latex = await t.transcriber.transcribeFormula(board([stroke('s1', 10, 10)]), { x: 0, y: 0, width: 100, height: 100 });
    expect(latex).toBe('\\frac{a}{b}');
    expect(t.sent[0]).toMatchObject({ model: 'formula-model', texts: [prompts.defaultFormula], images: ['FORMULA:s1'] });
    expect(t.sent[0].reasoning).toBeUndefined();
  });

  it('returns null for an empty box and refuses when the module is not configured', async () => {
    const t = setup([]);
    expect(await t.transcriber.transcribeFormula(board([stroke('s1', 500, 500)]), { x: 0, y: 0, width: 100, height: 100 })).toBeNull();
    expect(t.sent).toHaveLength(0);
    const u = setup([], (s) => ({ ...s, routes: { ...s.routes, formula: { ...s.routes.formula, model: '' } } }));
    await expect(u.transcriber.transcribeFormula(board([stroke('s1', 10, 10)]), { x: 0, y: 0, width: 100, height: 100 })).rejects.toBeInstanceOf(
      AINotConfiguredError,
    );
    expect(u.transcriber.isConfigured('formula')).toBe(false);
    expect(u.transcriber.isConfigured('document')).toBe(true);
  });
});

describe('AITranscriber: 全局转换', () => {
  const strokes = [stroke('a1', 0, 0), stroke('b1', 0, 200), stroke('c1', 0, 1100)];

  it('sends every page in one request when nothing is fixed', async () => {
    const t = setup(['# 笔记\n\n正文']);
    const result = await t.transcriber.transcribeDocument({ ...board(strokes) }, {});
    expect(result).toEqual({ markdown: '# 笔记\n\n正文\n', reusedFixedPages: 0, totalPages: 2 });
    expect(t.sent[0].texts).toEqual([prompts.defaultDocument, '第 1/2 页：', '第 2/2 页：']);
    expect(t.sent[0].images).toEqual(['DOC:a1,b1', 'DOC:c1']);
    expect(t.sent[0]).toMatchObject({ model: 'document-model', reasoning: 'medium' });
  });

  it('reuses unchanged fixed-page transcriptions (without block comments) and sends only the rest', async () => {
    const fixed: BoardState = {
      ...board(strokes),
      autoCheck: {
        enabled: true,
        nextTag: 3,
        checks: [],
        pages: [{ ids: ['a1', 'b1'], rect: [-24, -24, 88, 268], tags: ['B1', 'B2'], markdown: '<!-- B1 -->\n第一段\n\n<!-- B2 -->\n第二段\n' }],
      },
    };
    const t = setup(['第三段']);
    const progress: string[] = [];
    const result = await t.transcriber.transcribeDocument(fixed, {}, { onProgress: (p) => progress.push(`${p.phase}:${p.current}/${p.total}`) });
    expect(result.reusedFixedPages).toBe(1);
    expect(result.totalPages).toBe(2);
    expect(result.markdown).toBe('第一段\n\n第二段\n\n第三段\n');
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0].images).toEqual(['DOC:c1']);
    expect(progress).toEqual(['rendering:1/1', 'sending:1/1']);
  });

  it('sends nothing when every page is a reusable fixed page', async () => {
    const t = setup([]);
    const result = await t.transcriber.transcribeDocument(
      {
        ...board(strokes.slice(0, 2)),
        autoCheck: { enabled: true, nextTag: 3, checks: [], pages: [{ ids: ['a1', 'b1'], rect: [-24, -24, 88, 268], tags: ['B1'], markdown: '<!-- B1 -->\n全部\n' }] },
      },
      {},
    );
    expect(result).toEqual({ markdown: '全部\n', reusedFixedPages: 1, totalPages: 1 });
    expect(t.sent).toHaveLength(0);
  });

  it('re-sends a modified fixed page and everything after it', async () => {
    const t = setup(['新的转写']);
    const modified: BoardState = {
      ...board([...strokes, stroke('a2', 60, 0)]),
      autoCheck: { enabled: true, nextTag: 3, checks: [], pages: [{ ids: ['a1', 'b1'], rect: [-24, -24, 88, 268], tags: ['B1'], markdown: '旧' }] },
    };
    const result = await t.transcriber.transcribeDocument(modified, {});
    expect(result.reusedFixedPages).toBe(0);
    expect(result.markdown).toBe('新的转写\n');
    expect(t.sent[0].images).toEqual(['DOC:a1,a2,b1', 'DOC:c1']);
  });
});

describe('AITranscriber: 识别分块', () => {
  const strokes = [stroke('a1', 0, 0), stroke('b1', 0, 200)];

  it('识别分块类型 sends tagged pages with the fixed prompt and parses labels', async () => {
    const t = setup(['```json\n{"l1": "formula", "L2": "drawing", "L9": "text"}\n```']);
    const labels = await t.transcriber.labelBlocks(board(strokes), {});
    expect(t.sent[0].texts).toEqual([prompts.blockLabeling, '第 1/1 页：']);
    expect(t.sent[0].model).toBe('segmentation-model');
    expect(t.log).toContain('labeling:L1,L2');
    // L2 is a line: "drawing" doesn't fit a line and is skipped; L9 is unknown.
    expect(labels).toEqual([{ strokes: ['a1'], kind: 'formula' }]);
  });

  it('AI 识别分块 groups units into blocks', async () => {
    const t = setup(['好的：{"blocks": [{"units": ["L1", "l2"], "kind": "formula"}, {"units": ["L1"], "kind": "text"}]}']);
    const groups = await t.transcriber.segmentBlocks(board(strokes), {});
    expect(t.sent[0].texts[0]).toBe(prompts.blockSegmentation);
    expect(groups).toEqual([{ strokes: ['a1', 'b1'], kind: 'formula' }]);
  });

  it('rejects an unreadable reply and skips the request on an empty board', async () => {
    const t = setup(['没有 JSON']);
    await expect(t.transcriber.segmentBlocks(board(strokes), {})).rejects.toThrow('模型的回答不是预期的 JSON 格式');
    expect(await t.transcriber.labelBlocks(board([]), {})).toEqual([]);
    expect(t.sent).toHaveLength(1);
  });
});

describe('AITranscriber: 自动检查 service', () => {
  it('opens conversations and sends independent requests with the check route', async () => {
    const t = setup(['{"blocks": []}', '一', '二']);
    expect(await t.transcriber.sendCheckRequest([{ type: 'text', text: 'page' }])).toBe('{"blocks": []}');
    const conversation = await t.transcriber.openCheckConversation();
    await conversation.send([{ type: 'text', text: 'turn 1' }]);
    await conversation.send([{ type: 'text', text: 'turn 2' }]);
    expect(t.sent.map((s) => s.model)).toEqual(['check-model', 'check-model', 'check-model']);
    expect(t.transcriber.documentPrompt()).toBe(prompts.defaultDocument);
    const models = await t.transcriber.fetchModels({ baseUrl: 'https://api.test/v1', apiKey: '', corsProxy: '' });
    expect(models.models).toEqual(['vision-1']);
  });
});

describe('AITranscriber: mixed ACP + OpenAI routing (Stage 3)', () => {
  const desktopInfo: PlatformInfo = {
    runtime: 'tauri',
    os: 'macos',
    isMobile: false,
    supportsAcp: true,
    supportsKeychain: true,
    supportsBridgeServer: true,
    supportsNativeFiles: true,
  };

  function routed(base: AISettings, routes: Partial<Record<AIModule, string>>): AISettings {
    const next = { ...base, routes: { ...base.routes } };
    for (const [module, providerId] of Object.entries(routes) as Array<[AIModule, string]>) next.routes[module] = { ...next.routes[module], providerId };
    return next;
  }

  /** A desktop adapter recording ACP / OpenAI IPC calls. */
  function desktop() {
    const ipc: Array<{ command: string; payload: any }> = [];
    let conversation = 0;
    const adapter: PlatformAdapter = {
      ...createWebAdapter({ storage: null }),
      info: async () => desktopInfo,
      acpSend: async (request) => {
        ipc.push({ command: 'acp_send', payload: request });
        return 'acp reply';
      },
      acpConversationOpen: async (request) => {
        ipc.push({ command: 'acp_conversation_open', payload: request });
        return `c${++conversation}`;
      },
      acpConversationSend: async (request) => {
        ipc.push({ command: 'acp_conversation_send', payload: request });
        return 'acp turn';
      },
      acpCatalog: async (request) => {
        ipc.push({ command: 'acp_catalog', payload: request });
        return { models: [{ value: 'gemini', name: 'Gemini' }], defaultModel: 'gemini', thoughtLevels: {} };
      },
      openAiRequest: async (request) => {
        ipc.push({ command: 'openai_http_request', payload: request });
        return { status: 200, contentType: 'application/json', body: JSON.stringify({ choices: [{ message: { content: 'ipc reply' } }] }) };
      },
    };
    return { adapter, ipc };
  }

  const withAgent = (s: AISettings): AISettings => ({
    ...s,
    providers: [...s.providers, { ...s.providers[0], id: 'acp.antigravity', kind: 'acp', name: 'Antigravity', baseUrl: '', apiKey: '', command: 'agy', arguments: 'acp' }],
  });

  it('desktop: formula via the OpenAI IPC (no fetch, keychain key), 自动检查 via the native ACP client', async () => {
    const { adapter, ipc } = desktop();
    let fetched = 0;
    let settings = withAgent(setup([]).settings);
    settings = routed(settings, { check: 'acp.antigravity' });
    const keys: string[] = [];
    const transcriber = new AITranscriber({
      engine,
      settings: () => settings,
      renderer: fakeRenderer(),
      fetchFn: async () => {
        fetched += 1;
        return new Response('{}');
      },
      platform: adapter,
      platformInfo: desktopInfo,
      apiKey: async (id) => {
        keys.push(id);
        return 'sk-from-keychain';
      },
    });
    expect(transcriber.acpRoute()).toBe('native');
    expect(transcriber.openAiBypassesCors).toBe(true);

    const latex = await transcriber.transcribeFormula(board([stroke('s1', 10, 10)]), { x: 0, y: 0, width: 100, height: 100 });
    expect(latex).toBe('ipc reply');
    expect(fetched).toBe(0);
    expect(keys).toEqual([DEFAULT_PROVIDER_ID]);
    expect(ipc[0]).toMatchObject({ command: 'openai_http_request', payload: { baseUrl: 'https://api.test/v1', path: 'chat/completions', method: 'POST', apiKey: 'sk-from-keychain' } });
    expect(ipc[0].payload.body.model).toBe('formula-model');

    expect(await transcriber.sendCheckRequest([textPart('page')])).toBe('acp reply');
    expect(ipc[1]).toEqual({
      command: 'acp_send',
      payload: { command: 'agy', arguments: 'acp', model: 'check-model', thoughtLevel: '', parts: [{ type: 'text', text: 'page' }] },
    });
    const conversation = await transcriber.openCheckConversation();
    expect(await conversation.send([pngPart('QQ==')])).toBe('acp turn');
    expect(ipc.slice(2)).toEqual([
      { command: 'acp_conversation_open', payload: { command: 'agy', arguments: 'acp', model: 'check-model', thoughtLevel: '' } },
      { command: 'acp_conversation_send', payload: { conversationId: 'c1', parts: [{ type: 'png', dataBase64: 'QQ==' }] } },
    ]);
    const catalog = await transcriber.fetchModels(settings.providers[1]);
    expect(catalog).toMatchObject({ models: ['gemini'], defaultModel: 'gemini', modelNames: { gemini: 'Gemini' } });
  });

  it('desktop: cancelling a conversion cancels its OpenAI IPC request', async () => {
    const { adapter } = desktop();
    const started: Array<string | undefined> = [];
    const cancelled: string[] = [];
    adapter.openAiRequest = (_request, _fetchFn, requestId) => (started.push(requestId), new Promise(() => undefined));
    adapter.openAiCancel = async (requestId) => void cancelled.push(requestId);
    const { settings } = setup([]);
    const transcriber = new AITranscriber({ engine, settings: () => settings, renderer: fakeRenderer(), platform: adapter, platformInfo: desktopInfo, apiKey: async () => 'k' });
    const controller = new AbortController();
    const pending = transcriber.transcribeFormula(board([stroke('s1', 10, 10)]), { x: 0, y: 0, width: 100, height: 100 }, controller.signal);
    pending.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(started).toHaveLength(1);
    expect(cancelled).toEqual([]);
    controller.abort();
    await expect(pending).rejects.toBeInstanceOf(CancelledError);
    expect(cancelled).toEqual(started);
  });

  it('web without a Bridge: ACP routes are not configured and refuse with the web hint; OpenAI still works', async () => {
    const t = setup(['latex']);
    const settings = routed(withAgent(t.settings), { document: 'acp.antigravity' });
    const transcriber = new AITranscriber({ engine, settings: () => settings, renderer: fakeRenderer(), fetchFn: t.fetchFn });
    expect(transcriber.acpRoute()).toBeNull();
    expect(transcriber.isConfigured('document')).toBe(false);
    expect(transcriber.isConfigured('formula')).toBe(true);
    await expect(transcriber.transcribeDocument(board([stroke('a1', 0, 0)]), {})).rejects.toBeInstanceOf(AcpUnavailableError);
    expect(await transcriber.transcribeFormula(board([stroke('s1', 10, 10)]), { x: 0, y: 0, width: 100, height: 100 })).toBe('latex');
  });

  it('web with a Bridge: ACP through REST, OpenAI through the bridge proxy only when routed', async () => {
    const t = setup(['direct reply']);
    const bridgeCalls: Array<{ path: string; auth: string | undefined; body: any }> = [];
    const fetchFn: FetchFn = async (url, init) => {
      if (!url.startsWith('http://192.168.1.10:18420')) return t.fetchFn(url, init);
      const path = new URL(url).pathname;
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      bridgeCalls.push({ path, auth: (init?.headers as Record<string, string>).Authorization, body });
      if (path === '/v1/acp/send') return Response.json({ text: `bridge acp ${body.model}` });
      if (path === '/v1/openai/proxy') {
        return Response.json({ status: 200, contentType: 'application/json', body: JSON.stringify({ choices: [{ message: { content: 'proxied' } }] }) });
      }
      return Response.json({ error: 'x' }, { status: 404 });
    };
    let settings = routed(withAgent(t.settings), { segmentation: 'acp.antigravity' });
    settings = { ...settings, bridge: { ...settings.bridge, enabled: true, url: '192.168.1.10:18420', token: 'tok' } };
    const transcriber = new AITranscriber({ engine, settings: () => settings, renderer: fakeRenderer(), fetchFn });
    expect(transcriber.acpRoute()).toBe('bridge');
    expect(transcriber.isConfigured('segmentation')).toBe(true);

    const reply = await transcriber.labelBlocks(board([stroke('a1', 0, 0)]), {}).catch((e) => e);
    expect(bridgeCalls[0]).toMatchObject({ path: '/v1/acp/send', auth: 'Bearer tok' });
    expect(bridgeCalls[0].body).toMatchObject({ command: 'agy', arguments: 'acp', model: 'segmentation-model' });
    expect(bridgeCalls[0].body.parts.some((p: { type: string }) => p.type === 'png')).toBe(true);
    expect(reply).toBeInstanceOf(Error); // "bridge acp …" is not JSON — parsed by the engine like any reply

    // OpenAI goes direct until 「同时通过桥接转发 OpenAI API」 is on.
    expect(transcriber.openAiBypassesCors).toBe(false);
    expect(await transcriber.transcribeFormula(board([stroke('s1', 10, 10)]), { x: 0, y: 0, width: 100, height: 100 })).toBe('direct reply');
    settings = { ...settings, bridge: { ...settings.bridge, routeOpenAi: true } };
    expect(transcriber.openAiBypassesCors).toBe(true);
    expect(await transcriber.sendCheckRequest([textPart('x')])).toBe('proxied');
    expect(bridgeCalls.at(-1)).toMatchObject({ path: '/v1/openai/proxy', body: { baseUrl: 'https://api.test/v1', path: 'chat/completions', method: 'POST', apiKey: 'k' } });
  });
});

// MARK: - 选区转 LaTeX / 全局转换 L0 / 局部提问

/** A frozen reference view with scripted L0 / L1 / L2 answers. */
function fakeFrozen(options: { l1?: boolean; sandbox?: boolean } = {}): FrozenReferenceSnapshot & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    hasItems: () => true,
    buildL0Context: async () => {
      calls.push('l0');
      return { refs: [{ refId: 'ref_1', name: 'paper.pdf', kind: 'pdf', pageCount: 3, missing: false, outline: [] }], text: '【参考资料清单】共 1 份。\n- ref_1 · paper.pdf（PDF，3 页）' };
    },
    buildL1Evidence: async (opts) => {
      calls.push(`l1:${opts.queryHint ?? ''}`);
      return options.l1 === false
        ? { parts: [], sources: [] }
        : { parts: [textPart('【参考资料 ref_1 · paper.pdf 第 2 页（用户正在参考面板中阅读）】'), pngPart('REFPAGE2')], sources: [{ refId: 'ref_1', name: 'paper.pdf', kind: 'page-image', page: 2 }] };
    },
    sandboxEntries: () => (options.sandbox === false ? [] : [{ refId: 'ref_1', sourcePath: '/docs/paper.pdf', relativePath: 'paper.pdf' }]),
    listRefs: () => [{ refId: 'ref_1', name: 'paper.pdf', kind: 'pdf', pageCount: 3, available: true }],
    getOutline: async () => [],
    searchText: async (query) => {
      calls.push(`search:${query}`);
      return [{ refId: 'ref_1', name: 'paper.pdf', page: 2, offset: 0, snippet: '定理 3.1', score: 10 }];
    },
    readTextSlice: async () => ({ refId: 'ref_1', name: 'paper.pdf', start: 0, end: 0, total: 0, text: '' }),
    renderPdfPage: async () => {
      throw new Error('not used');
    },
  };
}

/** The renderer with the two selection entry points (records the pixel budgets). */
function selectionRenderer(log: string[]): AiImageRenderer {
  return {
    ...fakeRenderer(log),
    renderSelectionFormula: async (b, ids, maxPixels) => {
      const picked = b.strokes.filter((s) => ids.has(s.id)).map((s) => s.id);
      log.push(`selection:${picked.join(',')}@${maxPixels}`);
      return picked.length ? { base64: `SEL:${picked.join(',')}`, width: 10, height: 10, rect: { x: 0, y: 0, width: 1, height: 1 } } : null;
    },
    renderAskImages: async (b, _layout, ids, maxPixels) => {
      const picked = b.strokes.filter((s) => ids.has(s.id)).map((s) => s.id);
      log.push(`ask:${picked.join(',')}@${maxPixels}`);
      if (!picked.length) return null;
      const image = (base64: string) => ({ base64, width: 10, height: 10, rect: { x: 0, y: 0, width: 1, height: 1 } });
      return { detailImage: image(`DETAIL:${picked.join(',')}`), contextImage: image(`CONTEXT:${picked.join(',')}`), selectionBounds: { x: 0, y: 0, width: 1, height: 1 }, isSparse: false };
    },
  };
}

interface ChatBody {
  model: string;
  messages: Array<{ role: string; content: unknown; tool_calls?: unknown }>;
  tools?: unknown[];
}

function chatSetup(replies: Array<Record<string, unknown>>) {
  const bodies: ChatBody[] = [];
  const fetchFn: FetchFn = async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    const message = replies.shift() ?? { content: '' };
    return new Response(JSON.stringify({ choices: [{ message }] }));
  };
  let settings = setup([]).settings;
  settings = { ...settings, routes: { ...settings.routes, ask: { providerId: DEFAULT_PROVIDER_ID, model: 'ask-model', thoughtLevel: 'high' } } };
  const log: string[] = [];
  const transcriber = new AITranscriber({ engine, settings: () => settings, renderer: selectionRenderer(log), fetchFn });
  return { transcriber, bodies, log, settings };
}

const textOf = (content: unknown): string[] =>
  Array.isArray(content) ? content.filter((c: { type: string }) => c.type === 'text').map((c: { text: string }) => c.text) : typeof content === 'string' ? [content] : [];
const imagesOf = (content: unknown): string[] =>
  Array.isArray(content) ? content.filter((c: { type: string }) => c.type === 'image_url').map((c: { image_url: { url: string } }) => c.image_url.url.replace('data:image/png;base64,', '')) : [];

describe('AITranscriber: 选区转 LaTeX', () => {
  it('renders only the selection with a total-pixel budget and cleans the LaTeX', async () => {
    const t = chatSetup([{ content: '```latex\n$x^2$\n```' }]);
    const b = board([stroke('s1', 0, 0), stroke('s2', 60, 0), stroke('other', 0, 300)]);
    const latex = await t.transcriber.convertSelectionFormula(b, ['s1', 's2']);
    expect(latex).toBe('x^2');
    // maxPixels is an area: min(maxImagePixels 2000, 1600)².
    expect(t.log).toEqual([`selection:s1,s2@${1600 * 1600}`]);
    expect(t.bodies[0].model).toBe('formula-model');
    expect(imagesOf(t.bodies[0].messages[0].content)).toEqual(['SEL:s1,s2']);
  });

  it('returns null for a selection without ink', async () => {
    const t = chatSetup([]);
    expect(await t.transcriber.convertSelectionFormula(board([stroke('s1', 0, 0)]), ['missing'])).toBeNull();
    expect(t.bodies).toHaveLength(0);
  });
});

describe('AITranscriber: 全局转换 with references (3A)', () => {
  it('adds the L0 map to the first prompt, without tools', async () => {
    const t = setup(['# 笔记']);
    const frozen = fakeFrozen();
    await t.transcriber.transcribeDocument(board([stroke('a1', 0, 0)]), {}, { reference: frozen });
    const texts = t.sent[0].texts;
    expect(texts[0]).toBe(prompts.defaultDocument);
    expect(texts[1]).toContain('<reference_context>');
    expect(texts[1]).toContain('ref_1 · paper.pdf');
    expect(texts[1]).toContain('不要调用任何工具');
    expect(frozen.calls).toEqual(['l0']); // no L1, no tools
    expect(t.sent[0].images).toEqual(['DOC:a1']);
  });
});

describe('AITranscriber: 局部提问', () => {
  const b = board([stroke('s1', 0, 0), stroke('s2', 60, 0)]);

  it('OpenAI-compatible: system prompt, detail + context images, L0 / L1, and the L2 tool loop', async () => {
    const t = chatSetup([
      { content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'search_text', arguments: '{"query":"定理 3.1"}' } }] },
      { content: '由定理 3.1 [ref_1, P.2] 可得 $a=b$。' },
    ]);
    const frozen = fakeFrozen();
    const answer = await t.transcriber.askSelection({ board: b, layout: null, selectionIds: ['s1', 's2'], question: '为什么？', historyTurns: [], frozenRef: frozen, allowTools: true });
    expect(answer).toMatchObject({ text: '由定理 3.1 [ref_1, P.2] 可得 $a=b$。', model: 'ask-model', usedTools: true });
    expect(answer.citations).toEqual([{ refId: 'ref_1', page: 2 }]);
    expect(t.log).toEqual([`ask:s1,s2@${1600 * 1600}`]);
    expect(t.bodies).toHaveLength(2);
    const first = t.bodies[0];
    expect(first.model).toBe('ask-model');
    expect(first.tools).toHaveLength(5);
    expect(first.messages[0].role).toBe('system');
    expect(String(first.messages[0].content)).toContain('参考资料工具');
    const user = first.messages[1];
    expect(textOf(user.content)[0]).toBe('问题：为什么？');
    expect(textOf(user.content).some((x) => x.includes('<reference_context>'))).toBe(true);
    expect(imagesOf(user.content)).toEqual(['DETAIL:s1,s2', 'CONTEXT:s1,s2', 'REFPAGE2']);
    expect(frozen.calls).toContain('search:定理 3.1');
    expect(t.bodies[1].messages.some((m) => m.role === 'tool')).toBe(true);
  });

  it('without tools: one plain step, the no-tools rule, no tools field', async () => {
    const t = chatSetup([{ content: '解释。' }]);
    const answer = await t.transcriber.askSelection({ board: b, layout: null, selectionIds: ['s1'], question: '', historyTurns: [], frozenRef: fakeFrozen({ l1: false }), allowTools: false });
    expect(answer.usedTools).toBe(false);
    expect(t.bodies[0].tools).toBeUndefined();
    expect(String(t.bodies[0].messages[0].content)).toContain('不要调用任何工具');
    expect(textOf(t.bodies[0].messages[1].content)[0]).toContain('手写问号');
  });

  it('follow-ups resend the first turn images and earlier turns as text, never a new selection image', async () => {
    const t = chatSetup([{ content: '继续推导。' }]);
    await t.transcriber.askSelection({
      board: b,
      layout: null,
      selectionIds: ['s1', 's2'],
      question: '下一步呢？',
      historyTurns: [
        { role: 'user', content: '为什么？', createdAt: 1 },
        { role: 'assistant', content: '因为 A。', createdAt: 2 },
      ],
      frozenRef: null,
      allowTools: true,
    });
    const messages = t.bodies[0].messages;
    expect(messages.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'user']);
    expect(textOf(messages[1].content)[0]).toBe('问题：为什么？');
    expect(imagesOf(messages[1].content)).toEqual(['DETAIL:s1,s2', 'CONTEXT:s1,s2']);
    expect(messages[2].content).toBe('因为 A。');
    expect(messages[3].content).toBe('问题：下一步呢？');
    expect(t.bodies[0].tools).toBeUndefined(); // no references → no tools
  });

  it('an empty selection is refused before any request', async () => {
    const t = chatSetup([]);
    await expect(
      t.transcriber.askSelection({ board: b, layout: null, selectionIds: ['gone'], question: '', historyTurns: [], frozenRef: null, allowTools: false }),
    ).rejects.toBeInstanceOf(AskEmptySelectionError);
    expect(t.bodies).toHaveLength(0);
  });

  const desktopInfo: PlatformInfo = { runtime: 'tauri', os: 'macos', isMobile: false, supportsAcp: true, supportsKeychain: true, supportsBridgeServer: true, supportsNativeFiles: true };
  const agent = (s: AISettings): AISettings => ({
    ...s,
    providers: [...s.providers, { ...s.providers[0], id: 'acp.antigravity', kind: 'acp', name: 'Antigravity', baseUrl: '', apiKey: '', command: 'agy', arguments: 'acp' }],
    routes: { ...s.routes, ask: { providerId: 'acp.antigravity', model: 'gemini', thoughtLevel: '' } },
  });

  it('desktop ACP: prepares the document sandbox and passes sandboxDir with the sandbox paths in the prompt', async () => {
    const ipc: Array<{ command: string; payload: any }> = [];
    const adapter: PlatformAdapter = {
      ...createWebAdapter({ storage: null }),
      prepareAcpSandbox: async (docHash, entries) => {
        ipc.push({ command: 'prepare_acp_sandbox', payload: { docHash, entries } });
        return { sandboxDir: '/tmp/Sumink-ACP/docs/doc-1/ref', files: [{ refId: 'ref_1', relativePath: 'paper.pdf', size: 3, sha256: 'x' }], skipped: [], totalBytes: 3 };
      },
      acpSend: async (request) => {
        ipc.push({ command: 'acp_send', payload: request });
        return '见 [ref_1, 第2页]。';
      },
    };
    const settings = agent(setup([]).settings);
    const transcriber = new AITranscriber({ engine, settings: () => settings, renderer: selectionRenderer([]), platform: adapter, platformInfo: desktopInfo });
    const answer = await transcriber.askSelection({ board: b, layout: null, selectionIds: ['s1'], question: 'q', historyTurns: [], frozenRef: fakeFrozen(), allowTools: true, docHash: 'doc-1' });
    expect(answer.usedTools).toBe(true);
    expect(answer.citations).toEqual([{ refId: 'ref_1', page: 2 }]);
    expect(ipc[0]).toEqual({ command: 'prepare_acp_sandbox', payload: { docHash: 'doc-1', entries: [{ refId: 'ref_1', sourcePath: '/docs/paper.pdf', relativePath: 'paper.pdf' }] } });
    expect(ipc[1].payload.sandboxDir).toBe('/tmp/Sumink-ACP/docs/doc-1/ref');
    const texts = ipc[1].payload.parts.filter((p: { type: string }) => p.type === 'text').map((p: { text: string }) => p.text).join('\n');
    expect(texts).toContain('/tmp/Sumink-ACP/docs/doc-1/ref/paper.pdf');
    expect(texts).toContain('沙箱');
  });

  it('ACP through the Bridge: no sandbox, L0 + L1 only', async () => {
    const bodies: any[] = [];
    const fetchFn: FetchFn = async (url, init) => {
      bodies.push({ path: new URL(url).pathname, body: JSON.parse(String(init?.body)) });
      return Response.json({ text: '回答' });
    };
    let settings = agent(setup([]).settings);
    settings = { ...settings, bridge: { ...settings.bridge, enabled: true, url: '192.168.1.10:18420', token: 't' } };
    const transcriber = new AITranscriber({ engine, settings: () => settings, renderer: selectionRenderer([]), fetchFn });
    const answer = await transcriber.askSelection({ board: b, layout: null, selectionIds: ['s1'], question: 'q', historyTurns: [], frozenRef: fakeFrozen(), allowTools: true, docHash: 'doc-1' });
    expect(answer.usedTools).toBe(false);
    expect(bodies[0].path).toBe('/v1/acp/send');
    expect(bodies[0].body).not.toHaveProperty('sandboxDir');
    const texts = bodies[0].body.parts.filter((p: { type: string }) => p.type === 'text').map((p: { text: string }) => p.text).join('\n');
    expect(texts).toContain('不要调用任何工具');
    expect(bodies[0].body.parts.some((p: { type: string; dataBase64?: string }) => p.dataBase64 === 'REFPAGE2')).toBe(true);
  });
});
