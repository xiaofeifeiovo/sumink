/**
 * Sends the four AI modules' requests to their configured service (macOS `AITranscriber`):
 * 局部转换 (formula crop → LaTeX), 全局转换 (pages → Markdown, reusing unchanged fixed-page
 * transcriptions of 自动检查), 识别分块类型 / AI 识别分块 (tagged pages → labels / groups), and the
 * 自动检查 service. Settings are resolved per request, so each module can use its own service:
 *
 * - OpenAI-compatible API — `fetch` in a browser (optional CORS proxy), the Tauri
 *   `openai_http_request` IPC on the desktop (no CORS), or the Companion Bridge's
 *   `/v1/openai/proxy` when 「同时通过桥接转发 OpenAI API」 is on.
 * - ACP agent — the desktop's native ACP client over IPC, or the desktop's agents through the
 *   Companion Bridge from Web / PWA / iPadOS / Android.
 *
 * Backends are pooled per connection (and rebuilt when it changes).
 */
import type {
  AskTurnRecord,
  BlockGroupRecord,
  BlockLabelRecord,
  BoardState,
  InkEngineApi,
  LayoutOptions,
  LayoutResult,
  LabelingUnit,
  PageOptions,
  Rect,
} from '../wasm/contract';
import { boundsOfIds, geometryView, subsetBoard, type Board } from '../model/board';
import { insetRect } from '../model/rect';
import { WEB_PLATFORM_INFO } from '../platform';
import type { PlatformAdapter, PlatformInfo } from '../platform/types';
import { copy } from '../ui/copy';
import { AcpBackend, bridgeAcpTransport, nativeAcpTransport, type AcpTransport } from './acp';
import { BridgeClient, normalizeBridgeUrl } from './bridgeClient';
import { runCancellable } from './cancellable';
import { OpenAICompatibleClient, type ChatContentPart, type ChatStepMessage, type FetchFn, type OpenAiEnvelopeTransport } from './openai';
import { buildAskSystemPrompt, buildAskUserPrompt, buildReferenceContextPrompt, pageCaption } from './prompts';
import type { AiImageRenderer, RenderedImage } from './render';
import { splitL0, type FrozenReferenceSnapshot, type L1Source, type ReferenceQuerySource } from './referenceStore';
import { runReferenceToolLoop } from './toolHarness';
import {
  FORMULA_MAX_PIXELS,
  bridgeHost,
  connectionKey,
  isRouteConfigured,
  normalizeBaseUrl,
  pageOptions,
  providerById,
  type AIProvider,
  type AISettings,
} from './settings';
import {
  CancelledError,
  pngPart,
  raceAbort,
  textPart,
  type AIModule,
  type AutoCheckService,
  type CheckToolAccess,
  type ModelBackend,
  type ModelCatalog,
  type ModelConversation,
  type PromptPart,
} from './types';

export class AINotConfiguredError extends Error {
  constructor(readonly module: AIModule) {
    super(copy.toasts.aiNotConfigured);
    this.name = 'AINotConfiguredError';
  }
}

/** An ACP service was chosen where no agent can run (a browser without the Companion Bridge). */
export class AcpUnavailableError extends Error {
  constructor() {
    super(copy.settings.providers.acpUnavailableWebHint);
    this.name = 'AcpUnavailableError';
  }
}

export interface TranscriberOptions {
  engine: InkEngineApi;
  settings: () => AISettings;
  renderer: AiImageRenderer;
  fetchFn?: FetchFn;
  /** Runtime services (Tauri IPC); the browser adapter when omitted. */
  platform?: PlatformAdapter | null;
  platformInfo?: PlatformInfo;
  /** API key of a service (desktop: lazily from the keychain); `provider.apiKey` when omitted. */
  apiKey?: (providerId: string) => Promise<string>;
  /** Reference files are about to be copied into the ACP sandbox of `docHash`. */
  onSandboxFiles?: (docHash: string, sourcePaths: readonly string[]) => void;
}

export interface DocumentProgress {
  phase: 'rendering' | 'sending';
  /** 1-based page being rendered, or the page count while sending. */
  current: number;
  total: number;
}

export interface DocumentResult {
  markdown: string;
  /** Leading fixed pages whose 自动检查 transcription was reused (not sent again). */
  reusedFixedPages: number;
  /** Reused pages + pages sent. */
  totalPages: number;
}

export interface LabelingRequest {
  units: LabelingUnit[];
  parts: PromptPart[];
}

interface Resolved {
  backend: ModelBackend;
  model: string;
  thoughtLevel: string;
}

/** A reference cited by an answer (a jump link in the popover). */
export interface AskCitation {
  refId: string;
  page?: number;
  section?: string;
}

export interface AskSelectionParams {
  board: Board;
  /** The current block layout (context crop); null when not computed. */
  layout: LayoutResult | null;
  selectionIds: ReadonlySet<string> | readonly string[];
  /** The new question ("" = answer the handwritten `?` / explain the selection). */
  question: string;
  /** Committed earlier turns (user / assistant, oldest first); empty for a new ask. */
  historyTurns: readonly AskTurnRecord[];
  /** 「对此块提问」 from a 自动检查 result. */
  fromAutoCheck?: { tag: string; summary: string };
  /** References pinned when the request started (null = none attached). */
  frozenRef: FrozenReferenceSnapshot | null;
  /** L2 allowed (设置 「局部提问使用参考资料工具」). */
  allowTools: boolean;
  /** Desktop ACP sandbox key of the document (`prepareAcpSandbox`); required for ACP L2. */
  docHash?: string | null;
  signal?: AbortSignal;
}

export interface AskAnswer {
  /** Markdown + LaTeX answer. */
  text: string;
  model: string;
  citations: AskCitation[];
  /** L1 evidence attached to the request. */
  sources: L1Source[];
  /** L2 actually available to this request (API tool loop or ACP sandbox). */
  usedTools: boolean;
}

/** Thrown when the selection holds nothing to send. */
export class AskEmptySelectionError extends Error {
  constructor() {
    super(copy.ask.toasts.noSelectionAsk);
    this.name = 'AskEmptySelectionError';
  }
}

/** 局部提问 image budget: total pixels (`renderAskImages` takes an area, not a side). */
export const ASK_MAX_SIDE = 1600;
/** Follow-ups resend at most this many earlier turns (and this many characters of each). */
const ASK_HISTORY_TURNS = 10;
const ASK_HISTORY_TURN_CHARS = 4000;

/** How ACP calls reach an agent here: the desktop's native client, the Bridge, or nowhere. */
export type AcpRoute = 'native' | 'bridge' | null;

/** The fields of a service a connection test needs (Stage 2 callers pass only the URL fields). */
export type ProviderConnection = Pick<AIProvider, 'baseUrl' | 'apiKey' | 'corsProxy'> & Partial<AIProvider>;

export class AITranscriber implements AutoCheckService {
  readonly engine: InkEngineApi;
  private readonly settings: () => AISettings;
  private readonly renderer: AiImageRenderer;
  private readonly fetchFn: FetchFn | undefined;
  private readonly platform: PlatformAdapter | null;
  private readonly platformInfo: PlatformInfo;
  private readonly apiKeyFn: ((providerId: string) => Promise<string>) | null;
  private readonly onSandboxFiles: TranscriberOptions['onSandboxFiles'];
  private readonly backends = new Map<string, ModelBackend>();
  private bridge: { key: string; client: BridgeClient } | null = null;

  constructor(options: TranscriberOptions) {
    this.engine = options.engine;
    this.settings = options.settings;
    this.renderer = options.renderer;
    this.fetchFn = options.fetchFn;
    this.platform = options.platform ?? null;
    this.platformInfo = options.platformInfo ?? WEB_PLATFORM_INFO;
    this.apiKeyFn = options.apiKey ?? null;
    this.onSandboxFiles = options.onSandboxFiles;
  }

  // MARK: - Routing

  /** ACP route of this runtime (desktop native client, else an enabled Companion Bridge). */
  acpRoute(): AcpRoute {
    if (this.platformInfo.supportsAcp && this.platform) return 'native';
    const bridge = this.settings().bridge;
    if (bridge.enabled && normalizeBridgeUrl(bridge.url)) return 'bridge';
    return null;
  }

  /** The Companion Bridge client for the current settings (null when disabled). */
  bridgeClient(): BridgeClient | null {
    const bridge = this.settings().bridge;
    if (!bridge.enabled || !normalizeBridgeUrl(bridge.url)) return null;
    const key = bridgeHost(bridge);
    if (this.bridge?.key !== key) this.bridge = { key, client: new BridgeClient({ url: bridge.url, token: bridge.token, fetchFn: this.fetchFn }) };
    return this.bridge.client;
  }

  /** CORS-free OpenAI route: Tauri IPC, or the Bridge when it forwards OpenAI; null = `fetch`. */
  private openAiEnvelope(): { key: string; transport: OpenAiEnvelopeTransport } | null {
    const platform = this.platform;
    if (this.platformInfo.runtime === 'tauri' && platform) {
      return {
        key: 'ipc',
        transport: (request, signal) =>
          runCancellable(
            (requestId) => platform.openAiRequest(request, undefined, requestId),
            (requestId) => platform.openAiCancel(requestId),
            signal,
          ),
      };
    }
    const bridge = this.settings().bridge;
    const client = bridge.routeOpenAi ? this.bridgeClient() : null;
    if (client) return { key: 'bridge:' + this.bridge!.key, transport: (request, signal) => client.openAiProxy(request, signal) };
    return null;
  }

  /** True when OpenAI-compatible requests skip the browser's CORS checks. */
  get openAiBypassesCors(): boolean {
    return this.openAiEnvelope() !== null;
  }

  private acpTransport(): { key: string; transport: AcpTransport } {
    const route = this.acpRoute();
    if (route === 'native') return { key: 'native', transport: nativeAcpTransport(this.platform!) };
    const client = route === 'bridge' ? this.bridgeClient() : null;
    if (!client) throw new AcpUnavailableError();
    return { key: 'bridge:' + this.bridge!.key, transport: bridgeAcpTransport(client) };
  }

  /** The pooled backend of a service (rebuilt when its connection, key or route changes). */
  backendFor(provider: ProviderConnection, apiKey = provider.apiKey): ModelBackend {
    if (provider.kind === 'acp') {
      const { key: via, transport } = this.acpTransport();
      const target = { command: provider.command ?? '', arguments: provider.arguments ?? '' };
      const key = JSON.stringify(['acp', target.command.trim(), target.arguments.trim(), via]);
      let backend = this.backends.get(key);
      if (!backend) {
        backend = new AcpBackend(target, transport);
        this.backends.set(key, backend);
      }
      return backend;
    }
    const envelope = this.openAiEnvelope();
    const key = JSON.stringify(['openAI', normalizeBaseUrl(provider.baseUrl) ?? provider.baseUrl, apiKey, envelope ? '' : provider.corsProxy, envelope?.key ?? 'fetch']);
    let backend = this.backends.get(key);
    if (!backend) {
      backend = new OpenAICompatibleClient({
        baseUrl: provider.baseUrl,
        apiKey,
        corsProxy: provider.corsProxy,
        fetchFn: this.fetchFn,
        envelope: envelope?.transport,
      });
      this.backends.set(key, backend);
    }
    return backend;
  }

  /** Stage 2 name: the OpenAI-compatible client of a service. */
  clientFor(provider: ProviderConnection): ModelBackend {
    return this.backendFor({ ...provider, kind: 'openAI' });
  }

  private async keyFor(provider: ProviderConnection): Promise<string> {
    if (provider.kind === 'acp') return '';
    if (provider.id && this.apiKeyFn) return this.apiKeyFn(provider.id);
    return provider.apiKey;
  }

  /** 测试连接并获取模型 / 刷新模型. */
  async fetchModels(provider: ProviderConnection, signal?: AbortSignal): Promise<ModelCatalog> {
    const apiKey = await this.keyFor(provider);
    return this.backendFor(provider, apiKey).fetchModels(signal);
  }

  isConfigured(module: AIModule): boolean {
    const settings = this.settings();
    if (!isRouteConfigured(settings, module)) return false;
    const provider = providerById(settings, settings.routes[module].providerId);
    return provider?.kind !== 'acp' || this.acpRoute() !== null;
  }

  /** Backends of services no module uses any more are dropped (ACP processes: see `acp_prune`). */
  pruneBackends(): void {
    const settings = this.settings();
    const keep = new Set(settings.providers.map(connectionKey));
    for (const [key, backend] of this.backends) {
      const parsed = JSON.parse(key) as string[];
      const connection = backend.kind === 'acp' ? JSON.stringify(['acp', parsed[1], parsed[2]]) : JSON.stringify(['openAI', parsed[1]]);
      if (!keep.has(connection)) this.backends.delete(key);
    }
  }

  private async resolve(module: AIModule): Promise<Resolved> {
    const settings = this.settings();
    const route = settings.routes[module];
    const provider = providerById(settings, route.providerId);
    if (!provider || !isRouteConfigured(settings, module)) throw new AINotConfiguredError(module);
    const apiKey = await this.keyFor(provider);
    return { backend: this.backendFor(provider, apiKey), model: route.model.trim(), thoughtLevel: route.thoughtLevel };
  }

  /** Throws `AINotConfiguredError` / `AcpUnavailableError` before any rendering work. */
  private ensureReady(module: AIModule): void {
    const settings = this.settings();
    const route = settings.routes[module];
    const provider = providerById(settings, route.providerId);
    if (!provider || !isRouteConfigured(settings, module)) throw new AINotConfiguredError(module);
    if (provider.kind === 'acp' && this.acpRoute() === null) throw new AcpUnavailableError();
  }

  private async send(module: AIModule, parts: PromptPart[], signal?: AbortSignal): Promise<string> {
    const r = await this.resolve(module);
    return r.backend.send(parts, { model: r.model, thoughtLevel: r.thoughtLevel, signal });
  }

  // MARK: - 局部转换

  /** LaTeX (no delimiters) for the handwriting in `rect`; null when the box holds no ink. */
  async transcribeFormula(board: Board, rect: Rect, signal?: AbortSignal): Promise<string | null> {
    this.ensureReady('formula');
    const image = await this.renderer.formulaCrop(board, rect, FORMULA_MAX_PIXELS);
    if (!image) return null;
    checkAborted(signal);
    const reply = await this.send('formula', [textPart(this.settings().formulaPrompt), pngPart(image.base64)], signal);
    return this.engine.cleanLatex(reply);
  }

  /**
   * 选区转 LaTeX: only the selected strokes / pictures (`subsetBoard`, never neighbouring ink),
   * LaTeX without delimiters; null when the selection holds nothing to render.
   */
  async convertSelectionFormula(board: Board, selectionIds: ReadonlySet<string> | readonly string[], signal?: AbortSignal): Promise<string | null> {
    this.ensureReady('formula');
    const ids = new Set(selectionIds);
    if (ids.size === 0) return null;
    const side = Math.min(this.settings().maxImagePixels, FORMULA_MAX_PIXELS);
    let image: RenderedImage | null;
    if (this.renderer.renderSelectionFormula) {
      image = await this.renderer.renderSelectionFormula(board, ids, side * side);
    } else {
      const subset = subsetBoard(board, ids);
      const rect = boundsOfIds(subset, ids);
      image = rect ? await this.renderer.formulaCrop(subset, insetRect(rect, -12), side) : null;
    }
    if (!image) return null;
    checkAborted(signal);
    const reply = await this.send('formula', [textPart(this.settings().formulaPrompt), pngPart(image.base64)], signal);
    return this.engine.cleanLatex(reply);
  }

  // MARK: - 全局转换

  /**
   * Markdown for the whole board. Fixed pages of 自动检查 that are unchanged, from the first page
   * on, are not sent again: their transcription is reused (without block comments); only the rest
   * is rendered and sent, all pages in one request (macOS `conversionPlan`).
   */
  async transcribeDocument(
    board: BoardState,
    layoutOptions: LayoutOptions,
    options: {
      signal?: AbortSignal;
      onProgress?: (progress: DocumentProgress) => void;
      /** Attached references: their L0 map (目录 / 术语) joins the prompt; never tools (3A). */
      reference?: FrozenReferenceSnapshot | null;
    } = {},
  ): Promise<DocumentResult> {
    const settings = this.settings();
    const pageOpts = pageOptions(settings);
    const fixed = board.autoCheck?.pages ?? [];
    const blocks = this.engine.analyzeLayout(geometryView(board), layoutOptions).blocks;
    let count = 0;
    while (
      count < fixed.length &&
      fixed[count].markdown.trim() !== '' &&
      !this.engine.autoCheckIsFixedPageModified(fixed[count], count, blocks, fixed)
    ) {
      count += 1;
    }
    const reused = fixed
      .slice(0, count)
      .map((p) => this.engine.stripBlockComments(p.markdown).trim())
      .filter((m) => m !== '')
      .join('\n\n');
    const reusedText = reused ? reused + '\n' : '';
    const pages = this.engine.autoCheckOpenPages(blocks, fixed.slice(0, count), pageOpts);
    if (pages.length === 0) return { markdown: reusedText, reusedFixedPages: count, totalPages: count };

    this.ensureReady('document');
    const images: string[] = [];
    for (let i = 0; i < pages.length; i++) {
      options.onProgress?.({ phase: 'rendering', current: i + 1, total: pages.length });
      const image = await this.renderer.documentPage(board, pages[i], pageOpts.maxSide ?? settings.maxImagePixels);
      checkAborted(options.signal);
      if (image) images.push(image.base64);
    }
    if (images.length === 0) return { markdown: reusedText, reusedFixedPages: count, totalPages: count };
    const parts: PromptPart[] = [textPart(settings.documentPrompt)];
    const reference = options.reference;
    if (reference?.hasItems()) {
      const l0 = await raceAbort(reference.buildL0Context(), options.signal);
      if (l0.text.trim()) {
        const { manifestText, inlineExcerpt } = splitL0(l0);
        parts.push(textPart(buildReferenceContextPrompt({ manifestText, inlineExcerpt, allowTools: false, isAcp: false, mode: 'document' })));
      }
    }
    images.forEach((image, i) => parts.push(textPart(pageCaption(i, images.length)), pngPart(image)));
    options.onProgress?.({ phase: 'sending', current: images.length, total: images.length });
    const converted = this.engine.cleanMarkdown(await this.send('document', parts, options.signal));
    return {
      markdown: reusedText ? reusedText + '\n' + converted : converted,
      reusedFixedPages: count,
      totalPages: count + images.length,
    };
  }

  // MARK: - 识别分块类型 / AI 识别分块

  /** The tagged pages (`BlockLabeling.request`): units in reading order, pages with room for tags. */
  async labelingRequest(board: Board, layoutOptions: LayoutOptions, prompt: string, signal?: AbortSignal): Promise<LabelingRequest> {
    const settings = this.settings();
    const options: PageOptions = { ...pageOptions(settings) };
    options.padding = Math.max(options.padding ?? 24, 40); // room for the tags left of the lines
    const blocks = this.engine.analyzeLayout(geometryView(board), layoutOptions).blocks;
    const units = this.engine.labelingUnits(blocks);
    if (units.length === 0) return { units, parts: [] };
    const pages = this.engine.assemblePages(blocks, options);
    const images = await this.renderer.labelingPages(board, units, pages, options.maxSide ?? settings.maxImagePixels);
    checkAborted(signal);
    const parts: PromptPart[] = [textPart(prompt)];
    images.forEach((image, i) => parts.push(textPart(pageCaption(i, images.length)), pngPart(image.base64)));
    return { units, parts };
  }

  /** 识别分块类型: a type for every line / drawing, keyed by its strokes (`Board.labels`). */
  async labelBlocks(board: Board, layoutOptions: LayoutOptions, signal?: AbortSignal): Promise<BlockLabelRecord[]> {
    this.ensureReady('segmentation');
    const request = await this.labelingRequest(board, layoutOptions, this.engine.aiPrompts().blockLabeling, signal);
    if (request.units.length === 0) return [];
    const reply = await this.send('segmentation', request.parts, signal);
    return this.engine.parseBlockLabels(reply, request.units);
  }

  /** AI 识别分块: units grouped into blocks with kinds (`Board.groups`). */
  async segmentBlocks(board: Board, layoutOptions: LayoutOptions, signal?: AbortSignal): Promise<BlockGroupRecord[]> {
    this.ensureReady('segmentation');
    const request = await this.labelingRequest(board, layoutOptions, this.engine.aiPrompts().blockSegmentation, signal);
    if (request.units.length === 0) return [];
    const reply = await this.send('segmentation', request.parts, signal);
    return this.engine.parseBlockSegmentation(reply, request.units);
  }

  // MARK: - 自动检查 (AutoCheckService)

  async openCheckConversation(signal?: AbortSignal, access?: CheckToolAccess): Promise<ModelConversation> {
    this.ensureReady('check');
    const r = await this.resolve('check');
    return r.backend.openConversation({ model: r.model, thoughtLevel: r.thoughtLevel, signal, sandboxDir: access?.sandboxDir ?? null });
  }

  /**
   * One 自动检查 request. With L2 on (`access`): desktop ACP reads its sandbox; an
   * OpenAI-compatible service runs the bounded tool loop over the frozen references.
   */
  async sendCheckRequest(parts: PromptPart[], signal?: AbortSignal, access?: CheckToolAccess): Promise<string> {
    const r = await this.resolve('check');
    if (access?.toolSource && r.backend instanceof OpenAICompatibleClient) {
      const result = await runReferenceToolLoop({
        client: r.backend,
        model: r.model,
        thoughtLevel: r.thoughtLevel || undefined,
        initialMessages: [{ role: 'user', content: chatContent(parts) }],
        store: access.toolSource,
        signal,
      });
      return result.text;
    }
    return r.backend.send(parts, { model: r.model, thoughtLevel: r.thoughtLevel, signal, sandboxDir: access?.sandboxDir ?? null });
  }

  /** The 自动检查 route goes to an ACP agent (prompts mention the sandbox instead of tools). */
  routeIsAcp(module: AIModule): boolean {
    const settings = this.settings();
    return providerById(settings, settings.routes[module].providerId)?.kind === 'acp';
  }

  /** The route reaches an agent through this desktop's own native client (sandbox possible). */
  routeIsNativeAcp(module: AIModule): boolean {
    return this.routeIsAcp(module) && this.acpRoute() === 'native';
  }

  // MARK: - 局部提问

  /**
   * One 局部提问 turn (new ask or follow-up) on the `ask` route.
   *
   * Images: the exact selection (true colours) and the surrounding context with the target framed
   * in lavender (`renderAskImages`); a follow-up sends the first turn's images again with the
   * earlier turns as text, never a new selection image. References: L0 map + L1 focus always (when
   * attached); L2 only with `allowTools` — the API tool loop (OpenAI-compatible), the per-document
   * sandbox (desktop ACP); through the Bridge an agent gets L0 + L1 only.
   */
  async askSelection(params: AskSelectionParams): Promise<AskAnswer> {
    this.ensureReady('ask');
    const { signal } = params;
    const settings = this.settings();
    const ids = new Set(params.selectionIds);
    const side = Math.min(settings.maxImagePixels, ASK_MAX_SIDE);
    const images = await this.askImages(params.board, params.layout, ids, side);
    if (images.length === 0) throw new AskEmptySelectionError();
    checkAborted(signal);

    const r = await this.resolve('ask');
    const isAcp = r.backend.kind === 'acp';
    const frozen = params.frozenRef && params.frozenRef.hasItems() ? params.frozenRef : null;

    // L2 availability for this backend.
    let allowTools = params.allowTools && !!frozen;
    let sandbox: { sandboxDir: string; sandboxPaths: string[] } | null = null;
    if (allowTools && isAcp) {
      sandbox = this.routeIsNativeAcp('ask') && params.docHash ? await this.prepareSandbox(params.docHash, frozen!) : null;
      allowTools = sandbox !== null;
    } else if (allowTools && !(r.backend instanceof OpenAICompatibleClient)) {
      allowTools = false;
    }
    checkAborted(signal);

    // L0 + L1.
    const referenceParts: PromptPart[] = [];
    let sources: L1Source[] = [];
    if (frozen) {
      const latestQuestion = params.question.trim() || (params.historyTurns.find((t) => t.role === 'user')?.content ?? '');
      const [l0, l1] = await Promise.all([
        frozen.buildL0Context(),
        frozen.buildL1Evidence({ queryHint: latestQuestion || params.fromAutoCheck?.summary, preferActiveView: true, signal }).catch(() => ({ parts: [], sources: [] })),
      ]);
      checkAborted(signal);
      const { manifestText, inlineExcerpt } = splitL0(l0);
      referenceParts.push(
        textPart(
          buildReferenceContextPrompt({
            manifestText,
            inlineExcerpt,
            sandboxPaths: sandbox?.sandboxPaths,
            allowTools,
            isAcp,
            mode: 'ask',
          }),
        ),
        ...l1.parts,
      );
      sources = l1.sources;
    }

    const system = buildAskSystemPrompt({ allowTools, hasReference: !!frozen, isAcp });
    const history = trimHistory(params.historyTurns);
    const firstQuestion = history.length > 0 ? history[0].content : params.question;
    const firstPrompt = buildAskUserPrompt(firstQuestion, params.fromAutoCheck ? { fromAutoCheck: params.fromAutoCheck } : undefined);
    // Selection images first (the system prompt names them 「第一张 / 第二张」), then the references.
    const firstParts: PromptPart[] = [textPart(firstPrompt), ...images.map((b) => pngPart(b)), ...referenceParts];
    const followUps = history.length > 0 ? [...history.slice(1), { role: 'user' as const, content: params.question, createdAt: 0 }] : [];

    let text: string;
    if (r.backend instanceof OpenAICompatibleClient) {
      const messages: ChatStepMessage[] = [{ role: 'system', content: system }, { role: 'user', content: chatContent(firstParts) }];
      for (const turn of followUps) {
        messages.push(turn.role === 'assistant' ? { role: 'assistant', content: turn.content } : { role: 'user', content: buildAskUserPrompt(turn.content) });
      }
      if (allowTools && frozen) {
        const result = await runReferenceToolLoop({
          client: r.backend,
          model: r.model,
          thoughtLevel: r.thoughtLevel || undefined,
          initialMessages: messages,
          store: frozen,
          signal,
        });
        text = result.text;
        for (const page of result.viewedPages) {
          const name = frozen.listRefs().find((l) => l.refId === page.refId)?.name ?? page.refId;
          if (!sources.some((src) => src.refId === page.refId && src.page === page.page)) sources = [...sources, { refId: page.refId, name, kind: 'page-image', page: page.page }];
        }
      } else {
        text = (await r.backend.sendChatStep(messages, { model: r.model, thoughtLevel: r.thoughtLevel || undefined, signal })).text;
      }
    } else {
      // ACP (and any other backend): one self-contained request, earlier turns as a transcript.
      const parts: PromptPart[] = [textPart(system), ...firstParts];
      if (followUps.length > 0) {
        const transcript = followUps
          .slice(0, -1)
          .map((t) => (t.role === 'assistant' ? `【你之前的回答】\n${t.content}` : `【用户追问】\n${t.content}`))
          .join('\n\n');
        if (transcript) parts.push(textPart(transcript));
        parts.push(textPart(`【本轮追问】\n${buildAskUserPrompt(params.question)}`));
      }
      text = await r.backend.send(parts, { model: r.model, thoughtLevel: r.thoughtLevel, signal, sandboxDir: sandbox?.sandboxDir ?? null });
    }
    checkAborted(signal);
    if (!text.trim()) throw new Error('模型没有返回任何文字。');
    return {
      text: text.trim(),
      model: r.model,
      citations: frozen ? parseCitations(text, frozen) : [],
      sources,
      usedTools: allowTools,
    };
  }

  /** Detail (exact selection) first, then context (target framed); PNG base64 list. */
  private async askImages(board: Board, layout: LayoutResult | null, ids: ReadonlySet<string>, side: number): Promise<string[]> {
    if (this.renderer.renderAskImages) {
      const rendered = await this.renderer.renderAskImages(board, layout, ids, side * side);
      if (!rendered) return [];
      return [rendered.detailImage?.base64, rendered.contextImage.base64].filter((b): b is string => !!b);
    }
    const subset = subsetBoard(board, ids);
    const rect = boundsOfIds(subset, ids);
    const crop = rect ? await this.renderer.formulaCrop(subset, insetRect(rect, -12), side) : null;
    return crop ? [crop.base64] : [];
  }

  /** Desktop ACP L2: the document's read-only reference copy; null (L0 / L1 only) on failure. */
  async prepareSandbox(docHash: string, frozen: FrozenReferenceSnapshot): Promise<{ sandboxDir: string; sandboxPaths: string[] } | null> {
    const platform = this.platform;
    const entries = frozen.sandboxEntries();
    if (!platform || !this.platformInfo.supportsAcp || entries.length === 0) return null;
    this.onSandboxFiles?.(docHash, entries.map((e) => e.sourcePath));
    try {
      const result = await platform.prepareAcpSandbox(docHash, entries);
      if (!result.sandboxDir || result.files.length === 0) return null;
      const dir = result.sandboxDir.replace(/[\\/]+$/, '');
      return { sandboxDir: dir, sandboxPaths: result.files.map((f) => `${f.refId}：${dir}/${f.relativePath}`) };
    } catch (error) {
      console.warn('[sumink] prepare_acp_sandbox failed', error);
      return null;
    }
  }

  documentPrompt(): string {
    return this.settings().documentPrompt;
  }
}

function checkAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new CancelledError();
}

/** Prompt parts → an OpenAI user content array (text + PNG data URLs, in order). */
export function chatContent(parts: readonly PromptPart[]): ChatContentPart[] {
  return parts.map((p) => (p.type === 'text' ? { type: 'text', text: p.text } : { type: 'image_url', image_url: { url: 'data:image/png;base64,' + p.base64 } }));
}

/** Earlier turns to resend: the first user turn always, then the most recent ones (trimmed). */
function trimHistory(turns: readonly AskTurnRecord[]): AskTurnRecord[] {
  if (turns.length === 0) return [];
  const clip = (t: AskTurnRecord): AskTurnRecord =>
    t.content.length > ASK_HISTORY_TURN_CHARS ? { ...t, content: t.content.slice(0, ASK_HISTORY_TURN_CHARS) + '…' } : t;
  const first = turns[0];
  const rest = turns.slice(1);
  const recent = rest.length > ASK_HISTORY_TURNS ? rest.slice(rest.length - ASK_HISTORY_TURNS) : rest;
  // Keep user / assistant alternation after the first turn: start the tail on an assistant turn.
  while (recent.length > 0 && recent[0].role === first.role) recent.shift();
  return [clip(first), ...recent.map(clip)];
}

/** `[ref_1, P.12]`, `[ref_2, 第 3 页]`, `[ref_1, 第2节]` → citations of refIds the request knew. */
export function parseCitations(text: string, refs: Pick<ReferenceQuerySource, 'listRefs'>): AskCitation[] {
  const known = new Set(refs.listRefs().map((r) => r.refId));
  const seen = new Set<string>();
  const out: AskCitation[] = [];
  for (const m of text.matchAll(/[\[【]\s*(ref_\d+)\s*(?:[,，、·]\s*([^\]】]{1,60}))?[\]】]/g)) {
    const refId = m[1];
    if (!known.has(refId)) continue;
    const where = (m[2] ?? '').trim();
    const page = /^(?:P\.?|p\.?|第)\s*(\d+)\s*页?$/.exec(where);
    const citation: AskCitation = page ? { refId, page: Number(page[1]) } : where ? { refId, section: where } : { refId };
    const key = JSON.stringify(citation);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(citation);
  }
  return out;
}
