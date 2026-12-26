/**
 * AI settings (设置 → 功能与模型 / 服务连接): the services (OpenAI-compatible APIs and ACP agents) and
 * the route (service + model + thinking level) of each of the five modules, plus prompts, the
 * page-image limit, 分块方式, 自动重新检查 and the Local Companion Bridge. Mirrors macOS `AISettings`
 * (UserDefaults `ai.v2.config` / `ai.v2.modelCatalogs`) in `localStorage` under
 * `sumink.ai.v2.config` / `sumink.ai.v2.catalogs`.
 *
 * API keys: in a browser they stay in this browser's local storage (the dialog says so). On the
 * desktop (`keychain`), they live in the OS keychain under `provider:<id>`, are read lazily (when
 * a service is viewed or a request is sent) and are stripped from the saved JSON; keys saved by an
 * earlier browser-style run are moved into the keychain once.
 */
import type { PageOptions } from '../wasm/contract';
import type { KeyValueStorage } from '../model/preferences';
import { providerSecretAccount, type AcpPresetDto } from '../platform/types';
import { normalizeBridgeUrl } from './bridgeClient';
import { AI_MODULES, type AIModule } from './types';

export type ProviderKind = 'openAI' | 'acp';

export interface AIProvider {
  id: string;
  kind: ProviderKind;
  name: string;
  // OpenAI-compatible API
  baseUrl: string;
  apiKey: string;
  /** Optional CORS proxy prefix ("" = direct). Unused on the desktop and when the Bridge forwards. */
  corsProxy: string;
  // ACP agent
  command: string;
  arguments: string;
  /** Models from the last successful catalog fetch (persisted in the catalogs key). */
  cachedModels: string[];
  /** ACP: display names by model id. */
  modelNames: Record<string, string>;
  /** ACP: thinking levels per model. */
  modelThoughtLevels: Record<string, string[]>;
  /** Error of the last connection test; null when it succeeded or never ran. */
  lastError: string | null;
}

/** Stage 2 name, kept for existing imports. */
export type OpenAIProvider = AIProvider;

export interface ModuleRoute {
  providerId: string;
  model: string;
  /** "" = not sent (the model's default). */
  thoughtLevel: string;
}

export type SegmentationMode = 'geometric' | 'aiAssisted';

/** Local Companion Bridge: the client side (Web / mobile) and the desktop server preferences. */
export interface BridgeConfig {
  /** Web / mobile: use a Companion Bridge. */
  enabled: boolean;
  url: string;
  token: string;
  /** Also forward OpenAI-compatible requests through the bridge (no CORS). */
  routeOpenAi: boolean;
  /** Desktop server: preferred port and whether LAN devices may connect. */
  port: number;
  lan: boolean;
  /**
   * Desktop server open to the LAN: paired devices may also reach OpenAI-compatible services on this
   * computer and its private network (Ollama, LM Studio…). Always allowed while only local.
   */
  allowPrivateOpenai: boolean;
}

export interface AISettings {
  providers: AIProvider[];
  routes: Record<AIModule, ModuleRoute>;
  formulaPrompt: string;
  documentPrompt: string;
  maxImagePixels: number;
  segmentationMode: SegmentationMode;
  autoRecheck: boolean;
  bridge: BridgeConfig;
  /** Built-in ACP presets the user removed (not added back). */
  dismissedPresets: string[];
  /**
   * The ACP presets as this computer, or the one behind the Bridge, reported them last. Tells
   * commands taken over from there from ones the user typed, also after a relaunch.
   */
  hostPresets: HostPreset[];
  /**
   * L2 「按需深查」 for 局部提问: the API tool loop (OpenAI-compatible) and the per-document read-only
   * ACP sandbox (desktop). Default on.
   */
  referenceToolsForAsk: boolean;
  /** L2 for 自动检查 (frequent, automatic requests): default off. 全局转换 never uses tools. */
  referenceToolsForCheck: boolean;
  /** 自动检查 sends the page's pictures along as context, once per conversation. Default on. */
  pictureContextForCheck: boolean;
}

export const DEFAULT_REFERENCE_TOOLS_FOR_ASK = true;
export const DEFAULT_REFERENCE_TOOLS_FOR_CHECK = false;
export const DEFAULT_PICTURE_CONTEXT_FOR_CHECK = true;

export interface PromptDefaults {
  formulaPrompt: string;
  documentPrompt: string;
}

export const CONFIG_KEY = 'sumink.ai.v2.config';
export const CATALOGS_KEY = 'sumink.ai.v2.catalogs';
export const DEFAULT_PROVIDER_ID = 'openai-default';
export const DEFAULT_BASE_URL = 'https://api.openai.com/v1';
export const DEFAULT_BRIDGE_PORT = 18420;
export const MAX_IMAGE_PIXELS = { min: 800, max: 4000, step: 100, default: 2000 } as const;
/** Formula crops are small; this only caps a huge box (macOS `AISettings.formulaMaxPixels`). */
export const FORMULA_MAX_PIXELS = 1600;
/** `reasoning_effort` values offered for every OpenAI-compatible model ("" = not sent). */
export const THOUGHT_LEVELS = ['low', 'medium', 'high', 'xhigh'] as const;

export type AcpPresetHint = 'antigravity' | 'claudeCode' | 'codex';

export interface AcpPresetDefinition {
  id: string;
  name: string;
  command: string;
  arguments: string;
  hint: AcpPresetHint;
}

/**
 * Built-in ACP agents (macOS `AISettings.swift` ids). Claude Code / Codex fall back to `npx`; a
 * host that finds a locally installed adapter replaces the command (`mergeAcpPresets`).
 */
export const ACP_PRESETS: readonly AcpPresetDefinition[] = [
  { id: 'acp.antigravity', name: 'Antigravity (ACP)', command: 'agy', arguments: 'acp', hint: 'antigravity' },
  { id: 'acp.claude-code', name: 'Claude Code (ACP)', command: 'npx', arguments: '-y @agentclientprotocol/claude-agent-acp', hint: 'claudeCode' },
  { id: 'acp.codex', name: 'Codex (ACP)', command: 'npx', arguments: '-y @agentclientprotocol/codex-acp', hint: 'codex' },
];

export const acpPresetById = (id: string): AcpPresetDefinition | null => ACP_PRESETS.find((p) => p.id === id) ?? null;

/** The command a computer runs a built-in preset with (`acp_presets` / Bridge `GET /v1/presets`). */
export type HostPreset = Pick<AcpPresetDto, 'id' | 'command' | 'arguments'>;

function blankProvider(id: string, kind: ProviderKind): AIProvider {
  return {
    id,
    kind,
    name: '',
    baseUrl: '',
    apiKey: '',
    corsProxy: '',
    command: '',
    arguments: '',
    cachedModels: [],
    modelNames: {},
    modelThoughtLevels: {},
    lastError: null,
  };
}

export function defaultProvider(id = DEFAULT_PROVIDER_ID): AIProvider {
  return { ...blankProvider(id, 'openAI'), name: 'OpenAI 兼容 API', baseUrl: DEFAULT_BASE_URL };
}

export function presetProvider(preset: AcpPresetDefinition): AIProvider {
  return { ...blankProvider(preset.id, 'acp'), name: preset.name, command: preset.command, arguments: preset.arguments };
}

export function newOpenAiProvider(id = newProviderId()): AIProvider {
  return { ...defaultProvider(id), name: '' };
}

export function newAcpProvider(id = newProviderId()): AIProvider {
  return blankProvider(id, 'acp');
}

export function defaultBridgeConfig(): BridgeConfig {
  return { enabled: false, url: `http://127.0.0.1:${DEFAULT_BRIDGE_PORT}`, token: '', routeOpenAi: false, port: DEFAULT_BRIDGE_PORT, lan: false, allowPrivateOpenai: false };
}

export interface SettingsEnvironment {
  /** Offer the built-in ACP presets (desktop, or a browser connected to a Bridge). */
  acpPresets?: boolean;
}

/**
 * Every module routes to the OpenAI-compatible service, so the browser works out of the box; the
 * desktop lists the built-in ACP agents after it.
 */
export function defaultSettings(prompts: PromptDefaults, env: SettingsEnvironment = {}): AISettings {
  const route = (): ModuleRoute => ({ providerId: DEFAULT_PROVIDER_ID, model: '', thoughtLevel: '' });
  return {
    providers: [defaultProvider(), ...(env.acpPresets ? ACP_PRESETS.map(presetProvider) : [])],
    routes: { ask: route(), formula: route(), document: route(), segmentation: route(), check: route() },
    formulaPrompt: prompts.formulaPrompt,
    documentPrompt: prompts.documentPrompt,
    maxImagePixels: MAX_IMAGE_PIXELS.default,
    segmentationMode: 'geometric',
    autoRecheck: false,
    bridge: defaultBridgeConfig(),
    dismissedPresets: [],
    hostPresets: [],
    referenceToolsForAsk: DEFAULT_REFERENCE_TOOLS_FOR_ASK,
    referenceToolsForCheck: DEFAULT_REFERENCE_TOOLS_FOR_CHECK,
    pictureContextForCheck: DEFAULT_PICTURE_CONTEXT_FOR_CHECK,
  };
}

/**
 * 功能与模型 「恢复本页默认设置」: prompts, image limit, 分块方式, the feature switches and the thinking
 * levels. The services, the chosen services and models, API keys and the Bridge stay as they are.
 */
export function resetModuleOptions(settings: AISettings, prompts: PromptDefaults): AISettings {
  const defaults = defaultSettings(prompts);
  const routes = { ...settings.routes };
  for (const module of AI_MODULES) routes[module] = { ...routes[module], thoughtLevel: defaults.routes[module].thoughtLevel };
  return {
    ...settings,
    routes,
    formulaPrompt: defaults.formulaPrompt,
    documentPrompt: defaults.documentPrompt,
    maxImagePixels: defaults.maxImagePixels,
    segmentationMode: defaults.segmentationMode,
    autoRecheck: defaults.autoRecheck,
    referenceToolsForAsk: defaults.referenceToolsForAsk,
    referenceToolsForCheck: defaults.referenceToolsForCheck,
    pictureContextForCheck: defaults.pictureContextForCheck,
  };
}

/**
 * 服务连接 「移除全部服务连接…」: back to the empty OpenAI-compatible service, plus the ACP presets where
 * ACP can run (`acpPresets`), with the host's resolved commands instead of the `npx` defaults.
 * Every module needs a model again; prompts, switches, thinking levels and the Bridge stay.
 */
export function withoutServices(settings: AISettings, options: { acpPresets: boolean }): AISettings {
  const routes = { ...settings.routes };
  for (const module of AI_MODULES) routes[module] = { ...routes[module], providerId: DEFAULT_PROVIDER_ID, model: '' };
  const cleared: AISettings = { ...settings, providers: [defaultProvider()], routes, dismissedPresets: [] };
  return options.acpPresets ? mergeAcpPresets(cleared, settings.hostPresets) : cleared;
}

/** `provider` running another agent: what was read from the previous one is dropped. */
function withCommand(provider: AIProvider, { command, arguments: args }: Pick<HostPreset, 'command' | 'arguments'>): AIProvider {
  return { ...provider, command, arguments: args, cachedModels: [], modelNames: {}, modelThoughtLevels: {}, lastError: null };
}

/**
 * Adds the built-in ACP presets that are missing (unless the user removed them) and, with host
 * presets (`acp_presets` / Bridge `GET /v1/presets`), adopts the host's resolved command for a
 * preset still on its built-in default (e.g. a locally installed `claude-agent-acp` over `npx`).
 * Returns `settings` itself when nothing changes.
 */
export function mergeAcpPresets(settings: AISettings, hostPresets: readonly HostPreset[] = []): AISettings {
  let changed = false;
  const providers = settings.providers.map((p) => {
    const preset = acpPresetById(p.id);
    const host = hostPresets.find((h) => h.id === p.id);
    if (!preset || !host || p.kind !== 'acp') return p;
    const onDefault = (p.command === preset.command && p.arguments === preset.arguments) || p.command.trim() === '';
    if (!onDefault || (p.command === host.command && p.arguments === host.arguments)) return p;
    changed = true;
    return withCommand(p, host);
  });
  for (const preset of ACP_PRESETS) {
    if (providers.some((p) => p.id === preset.id) || settings.dismissedPresets.includes(preset.id)) continue;
    const host = hostPresets.find((h) => h.id === preset.id);
    providers.push({ ...presetProvider(preset), ...(host ? { command: host.command, arguments: host.arguments } : {}) });
    changed = true;
  }
  return changed ? { ...settings, providers } : settings;
}

/**
 * Another Bridge is used from now on: presets still on the command the last computer reported go back
 * to their built-in one, so that they take over the next computer's. Commands the user typed stay.
 */
function withoutHostPresets(settings: AISettings): AISettings {
  const providers = settings.providers.map((p) => {
    const preset = acpPresetById(p.id);
    const host = settings.hostPresets.find((h) => h.id === p.id);
    const taken = p.kind === 'acp' && p.command === host?.command && p.arguments === host.arguments;
    return preset && taken ? withCommand(p, preset) : p;
  });
  return { ...settings, providers, hostPresets: [] };
}

/**
 * Accepts what people paste (spaces, trailing slashes, the full …/chat/completions endpoint).
 * Null unless it is an http(s) URL with a host (macOS `OpenAIConfiguration.normalizedBaseURL`).
 */
export function normalizeBaseUrl(raw: string): string | null {
  let text = raw.trim();
  while (text.endsWith('/')) text = text.slice(0, -1);
  for (const suffix of ['/chat/completions', '/completions']) {
    if (text.endsWith(suffix)) text = text.slice(0, -suffix.length);
  }
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !url.hostname) return null;
  return text;
}

export function clampMaxImagePixels(value: number): number {
  if (!Number.isFinite(value)) return MAX_IMAGE_PIXELS.default;
  return Math.min(MAX_IMAGE_PIXELS.max, Math.max(MAX_IMAGE_PIXELS.min, Math.round(value)));
}

export function clampPort(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_BRIDGE_PORT;
  return Math.min(65535, Math.max(1, Math.round(value)));
}

/** 全局转换 / 自动检查 page packing: the longest page side in canvas units is the pixel limit. */
export function pageOptions(settings: AISettings): PageOptions {
  return { maxSide: settings.maxImagePixels };
}

export function providerById(settings: AISettings, id: string): AIProvider | null {
  return settings.providers.find((p) => p.id === id) ?? null;
}

/** Modules routed to `providerId` (「当前用于」). */
export function modulesUsing(settings: AISettings, providerId: string): AIModule[] {
  return AI_MODULES.filter((m) => settings.routes[m].providerId === providerId);
}

/** Where a service's requests go (pooled clients, ACP processes): changes invalidate them. */
export function connectionKey(provider: AIProvider): string {
  return provider.kind === 'acp'
    ? JSON.stringify(['acp', provider.command.trim(), provider.arguments.trim()])
    : JSON.stringify(['openAI', normalizeBaseUrl(provider.baseUrl) ?? provider.baseUrl]);
}

/** Which computer is behind the Bridge (in a browser or a mobile app, agents run there). */
export function bridgeHost(bridge: Pick<BridgeConfig, 'url' | 'token'>): string {
  return JSON.stringify([normalizeBridgeUrl(bridge.url) ?? bridge.url.trim(), bridge.token.trim()]);
}

/** Changes when the 自动检查 route changes in a way that invalidates its conversation. */
export function checkSignature(settings: AISettings): string {
  return routeSignature(settings, 'check');
}

/** A module's route identity (service connection, model, thinking level). */
export function routeSignature(settings: AISettings, module: AIModule): string {
  const route = settings.routes[module];
  const provider = providerById(settings, route.providerId);
  return JSON.stringify([route.providerId, provider ? connectionKey(provider) : '', route.model, route.thoughtLevel]);
}

/** Thinking levels offered for `model` on `provider` (ACP: the agent's per-model levels). */
export function thoughtLevelsFor(provider: AIProvider | null, model: string): string[] {
  if (!provider || provider.kind === 'openAI') return [...THOUGHT_LEVELS];
  return provider.modelThoughtLevels[model] ?? [];
}

export type ProviderStatus =
  | { kind: 'ready'; count: number }
  | { kind: 'unchecked' }
  | { kind: 'needsUrl' }
  | { kind: 'needsCommand' }
  | { kind: 'unavailable' }
  | { kind: 'error'; message: string };

/** `acpAvailable`: ACP can run here (desktop, or a browser with the Bridge enabled). */
export function providerStatus(provider: AIProvider, acpAvailable = true): ProviderStatus {
  if (provider.kind === 'acp') {
    if (!provider.command.trim()) return { kind: 'needsCommand' };
    if (!acpAvailable) return { kind: 'unavailable' };
  } else if (!normalizeBaseUrl(provider.baseUrl)) {
    return { kind: 'needsUrl' };
  }
  if (provider.lastError) return { kind: 'error', message: provider.lastError };
  if (provider.cachedModels.length > 0) return { kind: 'ready', count: provider.cachedModels.length };
  return { kind: 'unchecked' };
}

/** The service has what a request needs (a valid Base URL, or an agent command). */
export function isProviderConnectable(provider: AIProvider): boolean {
  return provider.kind === 'acp' ? provider.command.trim() !== '' : normalizeBaseUrl(provider.baseUrl) !== null;
}

/** A route that can send: its service is connectable and a model is chosen. */
export function isRouteConfigured(settings: AISettings, module: AIModule): boolean {
  const route = settings.routes[module];
  const provider = providerById(settings, route.providerId);
  return !!provider && isProviderConnectable(provider) && route.model.trim() !== '';
}

/** ACP targets some module routes to (`acp_prune` keeps only these agents running). */
export function activeAcpTargets(settings: AISettings): Array<{ command: string; arguments: string }> {
  const seen = new Map<string, { command: string; arguments: string }>();
  for (const module of AI_MODULES) {
    const provider = providerById(settings, settings.routes[module].providerId);
    if (provider?.kind === 'acp' && provider.command.trim()) {
      seen.set(connectionKey(provider), { command: provider.command.trim(), arguments: provider.arguments.trim() });
    }
  }
  return [...seen.values()];
}

/** Every configured agent command: what the desktop's Bridge lets paired devices run. */
export function configuredAcpTargets(settings: AISettings): Array<{ command: string; arguments: string }> {
  const seen = new Map<string, { command: string; arguments: string }>();
  for (const provider of settings.providers) {
    if (provider.kind !== 'acp' || !provider.command.trim()) continue;
    const target = { command: provider.command.trim(), arguments: provider.arguments.trim() };
    seen.set(JSON.stringify([target.command, target.arguments]), target);
  }
  return [...seen.values()];
}

export function newProviderId(): string {
  const random = typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : Math.random().toString(36).slice(2);
  return `provider-${random}`;
}

// MARK: - Persistence

interface StoredProvider {
  id: string;
  kind?: ProviderKind;
  name: string;
  baseUrl: string;
  apiKey?: string;
  corsProxy: string;
  command?: string;
  arguments?: string;
}

interface StoredConfig {
  version: 2;
  providers: StoredProvider[];
  routes: Record<AIModule, ModuleRoute>;
  formulaPrompt: string;
  documentPrompt: string;
  maxImagePixels: number;
  segmentationMode: SegmentationMode;
  autoRecheck: boolean;
  bridge?: Partial<BridgeConfig>;
  dismissedPresets?: string[];
  hostPresets?: HostPreset[];
  referenceToolsForAsk?: boolean;
  referenceToolsForCheck?: boolean;
  pictureContextForCheck?: boolean;
}

type StoredCatalogs = Record<
  string,
  { models: string[]; lastError?: string | null; updatedAt?: number; modelNames?: Record<string, string>; modelThoughtLevels?: Record<string, string[]> }
>;

function readJson(storage: KeyValueStorage | null, key: string): unknown {
  if (!storage) return null;
  try {
    const raw = storage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

const str = (v: unknown, fallback: string): string => (typeof v === 'string' ? v : fallback);
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function stringMap(v: unknown): Record<string, string> {
  if (!isRecord(v)) return {};
  return Object.fromEntries(Object.entries(v).filter((e): e is [string, string] => typeof e[1] === 'string'));
}

function levelsMap(v: unknown): Record<string, string[]> {
  if (!isRecord(v)) return {};
  return Object.fromEntries(
    Object.entries(v)
      .filter((e): e is [string, unknown[]] => Array.isArray(e[1]))
      .map(([k, list]) => [k, list.filter((x): x is string => typeof x === 'string')]),
  );
}

function loadBridge(raw: unknown): BridgeConfig {
  const d = defaultBridgeConfig();
  if (!isRecord(raw)) return d;
  return {
    enabled: raw.enabled === true,
    url: str(raw.url, d.url),
    token: str(raw.token, ''),
    routeOpenAi: raw.routeOpenAi === true,
    port: typeof raw.port === 'number' ? clampPort(raw.port) : d.port,
    lan: raw.lan === true,
    allowPrivateOpenai: raw.allowPrivateOpenai === true,
  };
}

const isHostPreset = (v: unknown): v is HostPreset =>
  isRecord(v) && typeof v.id === 'string' && typeof v.command === 'string' && typeof v.arguments === 'string';

/** Stage 2 configs have no `kind` (every service was OpenAI-compatible) and no `bridge`. */
export function loadSettings(storage: KeyValueStorage | null, prompts: PromptDefaults, env: SettingsEnvironment = {}): AISettings {
  const defaults = defaultSettings(prompts, env);
  const raw = readJson(storage, CONFIG_KEY) as Partial<StoredConfig> | null;
  const catalogs = (readJson(storage, CATALOGS_KEY) ?? {}) as StoredCatalogs;
  if (!raw || typeof raw !== 'object') return withCatalogs(defaults, catalogs);

  const providers: AIProvider[] = Array.isArray(raw.providers)
    ? raw.providers
        .filter((p): p is StoredProvider => isRecord(p) && typeof p.id === 'string')
        .map((p) => ({
          ...blankProvider(p.id, p.kind === 'acp' ? 'acp' : 'openAI'),
          name: str(p.name, ''),
          baseUrl: str(p.baseUrl, ''),
          apiKey: str(p.apiKey, ''),
          corsProxy: str(p.corsProxy, ''),
          command: str(p.command, ''),
          arguments: str(p.arguments, ''),
        }))
    : [];
  let settings: AISettings = {
    providers: providers.length > 0 ? providers : defaults.providers,
    routes: { ...defaults.routes },
    formulaPrompt: str(raw.formulaPrompt, defaults.formulaPrompt),
    documentPrompt: str(raw.documentPrompt, defaults.documentPrompt),
    maxImagePixels: clampMaxImagePixels(typeof raw.maxImagePixels === 'number' ? raw.maxImagePixels : defaults.maxImagePixels),
    segmentationMode: raw.segmentationMode === 'aiAssisted' ? 'aiAssisted' : 'geometric',
    autoRecheck: raw.autoRecheck === true,
    bridge: loadBridge(raw.bridge),
    dismissedPresets: Array.isArray(raw.dismissedPresets) ? raw.dismissedPresets.filter((x): x is string => typeof x === 'string') : [],
    hostPresets: Array.isArray(raw.hostPresets) ? raw.hostPresets.filter(isHostPreset) : [],
    referenceToolsForAsk: typeof raw.referenceToolsForAsk === 'boolean' ? raw.referenceToolsForAsk : DEFAULT_REFERENCE_TOOLS_FOR_ASK,
    referenceToolsForCheck: typeof raw.referenceToolsForCheck === 'boolean' ? raw.referenceToolsForCheck : DEFAULT_REFERENCE_TOOLS_FOR_CHECK,
    pictureContextForCheck: typeof raw.pictureContextForCheck === 'boolean' ? raw.pictureContextForCheck : DEFAULT_PICTURE_CONTEXT_FOR_CHECK,
  };
  for (const module of AI_MODULES) {
    const route = raw.routes?.[module];
    if (route && typeof route === 'object') {
      settings.routes[module] = {
        providerId: str(route.providerId, DEFAULT_PROVIDER_ID),
        model: str(route.model, ''),
        thoughtLevel: str(route.thoughtLevel, ''),
      };
    }
  }
  // Configs from before 局部提问: it starts on the 自动检查 route (service, model, thinking level).
  const storedAsk = raw.routes?.ask;
  if (!storedAsk || typeof storedAsk !== 'object') settings.routes.ask = { ...settings.routes.check };
  if (env.acpPresets) settings = mergeAcpPresets(settings);
  return withCatalogs(repairRoutes(settings), catalogs);
}

function withCatalogs(settings: AISettings, catalogs: StoredCatalogs): AISettings {
  return {
    ...settings,
    providers: settings.providers.map((p) => {
      const entry = catalogs[p.id];
      if (!entry) return p;
      return {
        ...p,
        cachedModels: Array.isArray(entry.models) ? entry.models.filter((m) => typeof m === 'string') : [],
        modelNames: stringMap(entry.modelNames),
        modelThoughtLevels: levelsMap(entry.modelThoughtLevels),
        lastError: typeof entry.lastError === 'string' ? entry.lastError : null,
      };
    }),
  };
}

/** Routes pointing at a removed service move to the first one (macOS `repairOrphanedRoutes`). */
export function repairRoutes(settings: AISettings): AISettings {
  const first = settings.providers[0]?.id ?? DEFAULT_PROVIDER_ID;
  const routes = { ...settings.routes };
  for (const module of AI_MODULES) {
    if (!settings.providers.some((p) => p.id === routes[module].providerId)) routes[module] = { ...routes[module], providerId: first };
  }
  return { ...settings, routes };
}

export interface SaveOptions {
  /** Desktop: API keys live in the keychain, never in the JSON. */
  stripApiKeys?: boolean;
  /** Services whose key stays in the JSON all the same (not in the keychain yet). */
  keepApiKeys?: ReadonlySet<string>;
}

export function saveSettings(storage: KeyValueStorage | null, settings: AISettings, options: SaveOptions = {}): void {
  if (!storage) return;
  const config: StoredConfig = {
    version: 2,
    providers: settings.providers.map((p) => {
      const stored: StoredProvider = { id: p.id, kind: p.kind, name: p.name, baseUrl: p.baseUrl, corsProxy: p.corsProxy, command: p.command, arguments: p.arguments };
      if (!options.stripApiKeys || (p.apiKey && options.keepApiKeys?.has(p.id))) stored.apiKey = p.apiKey;
      return stored;
    }),
    routes: settings.routes,
    formulaPrompt: settings.formulaPrompt,
    documentPrompt: settings.documentPrompt,
    maxImagePixels: settings.maxImagePixels,
    segmentationMode: settings.segmentationMode,
    autoRecheck: settings.autoRecheck,
    bridge: settings.bridge,
    dismissedPresets: settings.dismissedPresets,
    hostPresets: settings.hostPresets,
    referenceToolsForAsk: settings.referenceToolsForAsk,
    referenceToolsForCheck: settings.referenceToolsForCheck,
    pictureContextForCheck: settings.pictureContextForCheck,
  };
  const catalogs: StoredCatalogs = {};
  for (const p of settings.providers) {
    if (p.cachedModels.length > 0 || p.lastError) {
      catalogs[p.id] = { models: p.cachedModels, lastError: p.lastError };
      if (Object.keys(p.modelNames).length > 0) catalogs[p.id].modelNames = p.modelNames;
      if (Object.keys(p.modelThoughtLevels).length > 0) catalogs[p.id].modelThoughtLevels = p.modelThoughtLevels;
    }
  }
  try {
    storage.setItem(CONFIG_KEY, JSON.stringify(config));
    storage.setItem(CATALOGS_KEY, JSON.stringify(catalogs));
  } catch {
    // Quota / private mode: settings stay in memory for this session.
  }
}

/** The keychain side of `PlatformAdapter`. */
export interface SecretStore {
  getSecret(account: string): Promise<string | null>;
  setSecret(account: string, secret: string): Promise<void>;
  deleteSecret(account: string): Promise<void>;
}

export type SecretOperation = 'read' | 'write' | 'delete';

export interface AISettingsStoreOptions extends SettingsEnvironment {
  /** API keys in the OS keychain (desktop): lazily loaded, never written to `storage`. */
  keychain?: SecretStore | null;
  /** Debounce of keychain writes while typing a key (ms). */
  secretWriteDelay?: number;
  /**
   * The keychain refused to give a key (the next `apiKey()` tries again), or to store or delete one
   * (tried again with the next change and by `flushSecrets`).
   */
  onSecretError?: (operation: SecretOperation, error: unknown) => void;
}

interface PendingSecret {
  secret: string | null;
  edit: number;
}

/** Observable settings with persistence (React reads it through `useSyncExternalStore`). */
export class AISettingsStore {
  private current: AISettings;
  private listeners = new Set<() => void>();
  private readonly keychain: SecretStore | null;
  private readonly env: SettingsEnvironment;
  private readonly connectionRevisions = new Map<string, number>();
  /** Providers whose key is in memory (loaded from, or already written to, the keychain). */
  private readonly loadedKeys = new Set<string>();
  private readonly keyLoads = new Map<string, Promise<string>>();
  /** What the keychain has not taken over yet (null: a key to delete); a refused change stays here. */
  private readonly pendingSecrets = new Map<string, PendingSecret>();
  private secretEdits = 0;
  /** The newest edit of each key: an older change that fails late must not come back after it. */
  private readonly newestSecretEdit = new Map<string, number>();
  /** Plaintext keys of an earlier version, kept in `storage` until the keychain accepted them. */
  private readonly unmigratedKeys = new Set<string>();
  private secretTimer: ReturnType<typeof setTimeout> | null = null;
  private secretWrites: Promise<void> = Promise.resolve();
  private readonly secretWriteDelay: number;
  private readonly onSecretError: NonNullable<AISettingsStoreOptions['onSecretError']>;

  constructor(
    private readonly storage: KeyValueStorage | null,
    readonly promptDefaults: PromptDefaults,
    options: AISettingsStoreOptions = {},
  ) {
    this.keychain = options.keychain ?? null;
    this.env = { acpPresets: options.acpPresets };
    this.secretWriteDelay = options.secretWriteDelay ?? 400;
    this.onSecretError = options.onSecretError ?? (() => undefined);
    this.current = loadSettings(storage, promptDefaults, this.env);
    if (this.keychain) this.migrateKeysToKeychain();
  }

  get settings(): AISettings {
    return this.current;
  }

  /** API keys are kept in the OS keychain. */
  get usesKeychain(): boolean {
    return this.keychain !== null;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): AISettings => this.current;

  update(change: (settings: AISettings) => AISettings): void {
    const previous = this.current;
    const next = repairRoutes(change(previous));
    next.maxImagePixels = clampMaxImagePixels(next.maxImagePixels);
    if (next === previous) return;
    this.current = next;
    this.trackConnections(previous, next);
    if (this.keychain) this.syncSecrets(previous, next);
    this.persist();
    for (const listener of this.listeners) listener();
  }

  updateProvider(id: string, patch: Partial<AIProvider>): void {
    this.update((s) => ({ ...s, providers: s.providers.map((p) => (p.id === id ? { ...p, ...patch } : p)) }));
  }

  updateRoute(module: AIModule, patch: Partial<ModuleRoute>): void {
    this.update((s) => ({ ...s, routes: { ...s.routes, [module]: { ...s.routes[module], ...patch } } }));
  }

  /** Another address or token means another computer, whose agents and presets are its own. */
  updateBridge(patch: Partial<BridgeConfig>): void {
    this.update((s) => {
      const next = { ...s, bridge: { ...s.bridge, ...patch, port: clampPort(patch.port ?? s.bridge.port) } };
      return this.usesOtherHost(s, next) ? withoutHostPresets(next) : next;
    });
  }

  /** Agents run on another computer than before (never on the desktop, which has its own). */
  private usesOtherHost(previous: AISettings, next: AISettings): boolean {
    return !this.env.acpPresets && bridgeHost(previous.bridge) !== bridgeHost(next.bridge);
  }

  /**
   * Changes when requests to a service would go elsewhere or carry another key: its connection was
   * edited, or the service removed. An answer to a request sent before says nothing about it any more.
   * (Reading its key from the keychain does not change the connection.)
   */
  connectionRevision(providerId: string): number {
    return this.connectionRevisions.get(providerId) ?? 0;
  }

  private connectionChanged(providerId: string): void {
    this.connectionRevisions.set(providerId, this.connectionRevision(providerId) + 1);
  }

  private trackConnections(previous: AISettings, next: AISettings): void {
    const otherHost = this.usesOtherHost(previous, next);
    for (const p of previous.providers) {
      const now = providerById(next, p.id);
      const same = now && connectionKey(now) === connectionKey(p) && now.corsProxy === p.corsProxy && now.apiKey === p.apiKey;
      if (!same || (otherHost && p.kind === 'acp')) this.connectionChanged(p.id);
    }
  }

  /** Adds an OpenAI-compatible API (default) or an empty ACP agent. */
  addProvider(kind: ProviderKind = 'openAI'): AIProvider {
    const provider = kind === 'acp' ? newAcpProvider() : newOpenAiProvider();
    if (this.keychain) this.loadedKeys.add(provider.id);
    this.update((s) => ({ ...s, providers: [...s.providers, provider] }));
    return provider;
  }

  /** False when it is the last service (at least one must remain). */
  removeProvider(id: string): boolean {
    if (this.current.providers.length <= 1) return false;
    this.update((s) => ({
      ...s,
      providers: s.providers.filter((p) => p.id !== id),
      dismissedPresets: acpPresetById(id) && !s.dismissedPresets.includes(id) ? [...s.dismissedPresets, id] : s.dismissedPresets,
    }));
    return true;
  }

  /** Built-in ACP presets (desktop, or after a Bridge reported its host presets). */
  mergePresets(reported: readonly AcpPresetDto[] = []): void {
    const hostPresets = reported.map((p): HostPreset => ({ id: p.id, command: p.command, arguments: p.arguments }));
    this.update((s) => mergeAcpPresets(hostPresets.length > 0 ? { ...s, hostPresets } : s, hostPresets));
  }

  /** 功能与模型 「恢复本页默认设置」 (see `resetModuleOptions`). */
  resetModules(): void {
    this.update((s) => resetModuleOptions(s, this.promptDefaults));
  }

  /**
   * 「移除全部服务连接…」 (see `withoutServices`): also deletes every service's API key, including
   * keys the keychain holds but this session never read, and the default service's key even when
   * that service had been removed. The list is empty at once; resolves false when the keychain
   * refused to delete a key now or before (`onSecretError` was told, and it will be tried again).
   */
  async removeAllProviders(options: { acpPresets?: boolean } = {}): Promise<boolean> {
    const removed = new Set([DEFAULT_PROVIDER_ID, ...this.current.providers.map((p) => p.id)]);
    this.update((s) => withoutServices(s, { acpPresets: options.acpPresets ?? this.env.acpPresets === true }));
    // The default service may look the same as before, but it is a new, unused one.
    for (const id of removed) this.connectionChanged(id);
    if (!this.keychain) return true; // elsewhere the keys went with the saved JSON
    for (const id of removed) {
      this.queueSecret(id, null);
      // Known to be empty from now on: a read still under way must not bring the old key back.
      this.loadedKeys.add(id);
    }
    const asked = this.secretEdits;
    await this.flushSecrets();
    return ![...this.pendingSecrets.values()].some(({ secret, edit }) => secret === null && edit <= asked);
  }

  /**
   * The service's API key. Desktop: read from the keychain the first time (when the service is
   * viewed in 设置 or a request needs it), then kept in memory. When it can't be read (a locked
   * keychain) the answer is "" for now, and the next call reads again.
   */
  apiKey(providerId: string): Promise<string> {
    const provider = providerById(this.current, providerId);
    if (!provider) return Promise.resolve('');
    if (!this.keychain || this.loadedKeys.has(providerId)) return Promise.resolve(provider.apiKey);
    let load = this.keyLoads.get(providerId);
    if (!load) {
      const keychain = this.keychain;
      load = keychain
        .getSecret(providerSecretAccount(providerId))
        .then(
          (secret) => ({ secret, error: null }),
          (error: unknown) => ({ secret: null, error: error ?? new Error('keychain read failed') }),
        )
        .then(({ secret, error }) => {
          this.keyLoads.delete(providerId);
          if (this.loadedKeys.has(providerId)) return providerById(this.current, providerId)?.apiKey ?? '';
          if (error !== null) {
            console.warn('[sumink] keychain read failed', error);
            this.onSecretError('read', error);
            return '';
          }
          this.loadedKeys.add(providerId);
          const key = secret ?? '';
          if (key && providerById(this.current, providerId)) {
            this.current = { ...this.current, providers: this.current.providers.map((p) => (p.id === providerId ? { ...p, apiKey: key } : p)) };
            for (const listener of this.listeners) listener();
          }
          return key;
        });
      this.keyLoads.set(providerId, load);
    }
    return load;
  }

  isApiKeyLoaded(providerId: string): boolean {
    return !this.keychain || this.loadedKeys.has(providerId);
  }

  /** Writes pending keychain changes now, earlier failures included (tests, window close). */
  async flushSecrets(): Promise<void> {
    if (this.secretTimer) {
      clearTimeout(this.secretTimer);
      this.secretTimer = null;
    }
    await this.secretWrites; // a write in progress may fail and come back
    this.writePendingSecrets();
    await this.secretWrites;
  }

  private persist(): void {
    saveSettings(this.storage, this.current, { stripApiKeys: this.keychain !== null, keepApiKeys: this.unmigratedKeys });
  }

  /**
   * Keys saved in `localStorage` by an earlier run move into the keychain; each plaintext copy is
   * dropped from the JSON only once the keychain accepted it.
   */
  private migrateKeysToKeychain(): void {
    for (const p of this.current.providers) {
      if (p.apiKey === '') continue;
      this.loadedKeys.add(p.id);
      this.unmigratedKeys.add(p.id);
      this.queueSecret(p.id, p.apiKey);
    }
    this.writePendingSecrets();
  }

  private syncSecrets(previous: AISettings, next: AISettings): void {
    for (const p of next.providers) {
      const before = providerById(previous, p.id);
      if (before && before.apiKey === p.apiKey) continue;
      if (!before && p.apiKey === '') continue;
      this.loadedKeys.add(p.id);
      this.unmigratedKeys.delete(p.id); // a newly typed key is never written in plaintext
      this.queueSecret(p.id, p.apiKey === '' ? null : p.apiKey);
    }
    for (const p of previous.providers) {
      if (!providerById(next, p.id)) {
        this.loadedKeys.delete(p.id);
        this.unmigratedKeys.delete(p.id);
        this.queueSecret(p.id, null);
      }
    }
    this.scheduleSecretWrites();
  }

  private queueSecret(id: string, secret: string | null): void {
    const edit = ++this.secretEdits;
    this.newestSecretEdit.set(id, edit);
    this.pendingSecrets.set(id, { secret, edit });
  }

  private scheduleSecretWrites(): void {
    if (this.pendingSecrets.size === 0) return;
    if (this.secretTimer) clearTimeout(this.secretTimer);
    this.secretTimer = setTimeout(() => {
      this.secretTimer = null;
      this.writePendingSecrets();
    }, this.secretWriteDelay);
  }

  private writePendingSecrets(): void {
    const keychain = this.keychain;
    if (!keychain || this.pendingSecrets.size === 0) return;
    const batch = [...this.pendingSecrets];
    this.pendingSecrets.clear();
    this.secretWrites = this.secretWrites.then(async () => {
      const failures = new Map<SecretOperation, unknown>();
      let migrated = false;
      for (const [id, pending] of batch) {
        const account = providerSecretAccount(id);
        try {
          if (pending.secret === null) await keychain.deleteSecret(account);
          else await keychain.setSecret(account, pending.secret);
          if (this.unmigratedKeys.delete(id)) migrated = true;
        } catch (error) {
          const operation = pending.secret === null ? 'delete' : 'write';
          console.warn(`[sumink] keychain ${operation} failed`, error);
          // The key was edited since: only what becomes of the newer edit matters.
          if (this.newestSecretEdit.get(id) !== pending.edit) continue;
          this.pendingSecrets.set(id, pending); // tried again with the next change or flush
          if (!failures.has(operation)) failures.set(operation, error);
        }
      }
      if (migrated) this.persist();
      for (const [operation, error] of failures) this.onSecretError(operation, error);
    });
  }
}
