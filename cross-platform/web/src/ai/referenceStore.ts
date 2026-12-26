/**
 * Reference material (参考资料) of the open board: runtime state for the reader panel and the
 * reference capsule, byte loading and caching, and the three context layers sent to the AI.
 *
 * - **L0** (`buildL0Context`): a deterministic, local map — refIds, names, page / character
 *   counts and outlines (PDF outline, Markdown headings, TXT / TeX headings or a preview). It never
 *   calls a model. Only when the whole set is a single Markdown / text file under 4000 characters
 *   is its full text inlined.
 * - **L1** (`buildL1Evidence`): focused evidence — the page / passage the user is reading in the
 *   panel, else a light local keyword / theorem-number match against every reference.
 * - **L2** (`listRefs` / `getOutline` / `searchText` / `readTextSlice` / `renderPdfPage`): read-only
 *   queries for the tool loop. They take a `refId` from the list, never a path.
 *
 * Authorization boundary: a path is readable only when the user picked / dropped it (or its folder)
 * on this device — this session, or earlier on this device (`AuthorizationRegistry`). Paths stored
 * in a `.sumink` someone shared are *not* trusted: such items show as 「需要授权」 until the user
 * relocates them or explicitly allows access.
 */
import type { BoardContextRecord, ReferenceItemRecord, ReferenceKind, ReferenceSourceKind } from '../wasm/contract';
import { sha256Hex } from '../platform/referenceCache';
import { REFERENCE_LIMITS, type AcpSandboxEntry, type PlatformAdapter, type ReferenceFileDto, type ReferenceFolderDto, type ReferenceScanResult } from '../platform/types';
import { extractMarkdownOutline } from '../ui/markdownMath';
import type { PdfMetadata, PdfPng, PdfPngOptions } from './pdfLoader';
import { pngPart, textPart, type PromptPart } from './types';

// MARK: - Types

export type ReferenceRootRecord = BoardContextRecord['roots'][number];

export interface ReferenceOutlineEntry {
  title: string;
  page?: number;
  line?: number;
  /** Nesting depth (0 = top); runtime only, not persisted. */
  level?: number;
}

export interface ReferenceRuntimeItem extends ReferenceItemRecord {
  outline?: ReferenceOutlineEntry[];
  /** The root it was attached with (`null` when it cannot be inferred after a reload). */
  rootId: string | null;
  /** Absolute local path this device resolved (desktop); `null` on the web or when unresolved. */
  localPath: string | null;
  /** The file is gone (moved / deleted / not on this device): the cached outline stays readable. */
  missing: boolean;
  /** Found, but not authorized on this device (e.g. a shared board): 「允许访问」/「重新定位…」. */
  needsAuthorization: boolean;
  loadState: 'idle' | 'loading' | 'ready' | 'error';
  loadError?: string;
}

export interface ReferenceScanReport {
  truncated: boolean;
  skippedCount: number;
  skipped: string[];
}

export interface ReferenceSnapshot {
  roots: ReferenceRootRecord[];
  items: ReferenceRuntimeItem[];
  activeRefId?: string;
  activePage?: number;
  activeAnchor?: string;
  panelOpen: boolean;
  panelSide: 'left' | 'right';
  panelWidth?: number;
  boardPath: string | null;
  /** Limits hit by the last attach / refresh (for a toast). */
  lastScan: ReferenceScanReport | null;
  revision: number;
}

export interface L0Context {
  refs: Array<{
    refId: string;
    name: string;
    kind: ReferenceKind;
    pageCount?: number;
    charCount?: number;
    missing: boolean;
    outline: ReferenceOutlineEntry[];
  }>;
  /** Full text, only for a single Markdown / text reference under 4000 characters. */
  inlineExcerpt?: { refId: string; name: string; text: string };
  /** Prompt-ready Chinese text ("" without references). */
  text: string;
}

export interface L1Source {
  refId: string;
  name: string;
  kind: 'page-image' | 'text';
  page?: number;
  line?: number;
}

export interface L1Evidence {
  /** Text headers + snippets and PNG pages, ready to append to a prompt. */
  parts: PromptPart[];
  sources: L1Source[];
}

export interface ReferenceListing {
  refId: string;
  name: string;
  kind: ReferenceKind;
  pageCount?: number;
  charCount?: number;
  available: boolean;
}

export interface ReferenceSearchHit {
  refId: string;
  name: string;
  page?: number;
  line?: number;
  /** Character offset into the reference's text (`readTextSlice` coordinates). */
  offset: number;
  snippet: string;
  score: number;
}

export interface ReferenceTextSlice {
  refId: string;
  name: string;
  start: number;
  end: number;
  total: number;
  text: string;
}

export interface ReferencePageImage extends PdfPng {
  refId: string;
  name: string;
  page: number;
}

/** The read-only L2 primitives the tool loop uses (the store, or a frozen view of it). */
export interface ReferenceQuerySource {
  listRefs(): ReferenceListing[];
  getOutline(refId: string): Promise<ReferenceOutlineEntry[]>;
  searchText(query: string, refId?: string): Promise<ReferenceSearchHit[]>;
  readTextSlice(refId: string, start: number, end: number): Promise<ReferenceTextSlice>;
  renderPdfPage(refId: string, page: number): Promise<ReferencePageImage>;
}

/**
 * Everything one AI request needs from the references, pinned when it starts: the refIds listed
 * then, the reader focus (L1) then, and the sandbox entries then. References attached, removed
 * or browsed while the request is in flight do not leak into it.
 */
export interface FrozenReferenceSnapshot extends ReferenceQuerySource {
  /** Some reference was attached when the snapshot was taken. */
  hasItems(): boolean;
  /** L0 map (memoized: built once per snapshot). */
  buildL0Context(): Promise<L0Context>;
  /** L1 evidence for the reader focus captured at freeze time (or a local match of `queryHint`). */
  buildL1Evidence(options: { queryHint?: string; preferActiveView: boolean; signal?: AbortSignal }): Promise<L1Evidence>;
  /** Desktop ACP sandbox entries (authorized, present files) at freeze time. */
  sandboxEntries(): AcpSandboxEntry[];
}

/** Reader focus used by L1. */
interface ReaderFocus {
  activeRefId?: string;
  activePage?: number;
  activeAnchor?: string;
  panelOpen: boolean;
}

export class ReferenceAccessError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReferenceAccessError';
  }
}

/** Paths the user explicitly authorized on this device (persisted across launches). */
export interface AuthorizationRegistry {
  has(path: string): boolean;
  add(paths: readonly string[]): void;
  /** The authorized files and folders, the latest first. */
  list(): string[];
  /** Forgets exactly this entry; false when that couldn't be saved (it is back after a restart). */
  remove(path: string): boolean;
}

export interface PdfEngine {
  extractMetadata(bytes: Uint8Array, sha256: string): Promise<PdfMetadata>;
  renderPagePng(bytes: Uint8Array, sha256: string, page: number, options?: PdfPngOptions): Promise<PdfPng>;
}

export type ReferencePlatform = Pick<
  PlatformAdapter,
  'pickReferenceFiles' | 'pickReferenceFolder' | 'scanReferenceSources' | 'readReferenceBytes' | 'computeRelativePath' | 'resolveReferencePath'
>;

export interface ReferenceStoreOptions {
  platform: ReferencePlatform;
  /** Real file paths (Tauri desktop). Otherwise bytes are looked up by SHA-256 (browser copy). */
  supportsPaths: boolean;
  /** Default: the lazily loaded `pdfjs-dist` engine (`pdfLoader.ts`). */
  pdf?: PdfEngine;
  /** Default: `localStorage` key `sumink.references.authorized`. */
  registry?: AuthorizationRegistry;
}

// MARK: - Constants

export const INLINE_EXCERPT_MAX_CHARS = 4000;
const L1_TEXT_WINDOW = 2500;
const L1_MAX_TEXT_HITS = 2;
const L1_MIN_SCORE = 2;
const SLICE_MAX_CHARS = 4000;
const SEARCH_MAX_HITS = 8;
const SNIPPET_CHARS = 320;
const L0_OUTLINE_PER_REF = 40;
const L0_OUTLINE_TOTAL = 150;
const MAX_BYTES_CACHED = 3;
export const AUTHORIZED_PATHS_KEY = 'sumink.references.authorized';
const MAX_AUTHORIZED_PATHS = 400;

const DEFAULT_PANEL_SIDE: 'left' | 'right' = 'left';

// MARK: - Pure helpers

const REFERENCE_EXT_RE = /\.(pdf|md|markdown|txt|tex)$/i;

function cleanStem(stem: string): string {
  const cleaned = Array.from(stem, (c) => (/[/\\:*?"<>|]/.test(c) || c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f ? '_' : c)).join('');
  const trimmed = cleaned.trim().replace(/^\.+|\.+$/g, '').trim();
  return trimmed || '未命名';
}

/**
 * Board name for a reference file or folder: `paper.pdf` → `paper.sumink`, `线性代数` →
 * `线性代数.sumink`; `paper (2).sumink`, `paper (3).sumink`, … while the name is taken
 * (case-insensitive). Mirrors `references.rs` `suggest_board_name`.
 */
export function suggestBoardNameFromRef(refName: string, existingNames: readonly string[] = []): string {
  const stem = cleanStem(refName.trim().replace(REFERENCE_EXT_RE, ''));
  const taken = new Set(existingNames.map((n) => n.toLowerCase()));
  const first = `${stem}.sumink`;
  if (!taken.has(first.toLowerCase())) return first;
  for (let n = 2; ; n++) {
    const name = `${stem} (${n}).sumink`;
    if (!taken.has(name.toLowerCase())) return name;
  }
}

const slash = (p: string): string => p.replace(/\\/g, '/').replace(/\/+$/, '');

export const isAbsolutePath = (p: string): boolean => /^(\/|[A-Za-z]:[\\/]|\\\\)/.test(p);

/** `child` equals `root` or lies below it (separator-aware; no `..` tricks). */
export function isPathWithin(child: string, root: string): boolean {
  const c = slash(child);
  const r = slash(root);
  if (!c || !r || c.split('/').includes('..')) return false;
  return c === r || c.startsWith(r + '/');
}

/** Visible characters (code points, whitespace excluded): the 「字数」 of a text. */
export const countChars = (text: string): number => Array.from(text.replace(/\s+/g, '')).length;

function decodeText(bytes: Uint8Array): string {
  let text = new TextDecoder('utf-8').decode(bytes);
  const bad = (text.match(/�/g) ?? []).length;
  if (bad > 0 && bad / Math.max(1, text.length) > 0.005) {
    try {
      text = new TextDecoder('gb18030').decode(bytes);
    } catch {
      // Keep the UTF-8 attempt.
    }
  }
  return text.replace(/^﻿/, '').replace(/\r\n?/g, '\n');
}

/** TXT / TeX outline: `\section{…}`-style commands, else 「第…章」/ numbered headings. */
export function extractTextOutline(text: string): ReferenceOutlineEntry[] {
  const out: ReferenceOutlineEntry[] = [];
  const lines = text.split('\n');
  const tex: Record<string, number> = { part: 0, chapter: 0, section: 1, subsection: 2, subsubsection: 3 };
  lines.forEach((raw, index) => {
    if (out.length >= 300) return;
    const line = raw.trim();
    const m = /^\\(part|chapter|section|subsection|subsubsection)\*?\s*\{(.+?)\}\s*$/.exec(line);
    if (m) {
      out.push({ title: m[2].trim(), line: index + 1, level: tex[m[1]] });
      return;
    }
    if (line.length > 60 || line.length < 2) return;
    if (/^第[一二三四五六七八九十百零〇\d]+[章节篇部]/.test(line)) out.push({ title: line, line: index + 1, level: /节$|节\s/.test(line) ? 1 : 0 });
    else if (/^(chapter|part)\s+\d+/i.test(line)) out.push({ title: line, line: index + 1, level: 0 });
    else if (/^\d+(\.\d+){0,2}\s+\S/.test(line) && !/[。，；,;:：]$/.test(line)) {
      const depth = (line.split(/\s/)[0].match(/\./g) ?? []).length;
      out.push({ title: line, line: index + 1, level: depth });
    }
  });
  return out;
}

// MARK: - Keyword matching (L1 / search fallback)

const CJK_STOP = new Set(['这个', '那个', '我们', '什么', '为什么', '怎么', '如何', '是否', '可以', '一个', '这里', '这一', '一步', '问题', '请问', '解释', '说明', '一下']);
const LATIN_STOP = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'what', 'why', 'how', 'is', 'are', 'of', 'to', 'in', 'on', 'a', 'an']);

interface QueryTerms {
  /** Theorem / equation numbers ("定理 3.2", "(2.5)", "Lemma 4") — normalized forms. */
  numbers: string[];
  words: string[];
  bigrams: string[];
}

const LABEL_WORDS = '定理|引理|命题|推论|定义|例题|例|习题|公式|式|方程|算法|性质|注|theorem|lemma|proposition|corollary|definition|example|exercise|equation|eq\\.?|algorithm|remark';

export function queryTerms(query: string): QueryTerms {
  const q = query.toLowerCase();
  const numbers = new Set<string>();
  const labelRe = new RegExp(`(${LABEL_WORDS})\\s*[（(]?\\s*(\\d+(?:[.\\-]\\d+){0,3})`, 'gi');
  for (const m of q.matchAll(labelRe)) numbers.add(m[2]);
  for (const m of q.matchAll(/[（(]\s*(\d+(?:\.\d+){1,3})\s*[)）]/g)) numbers.add(m[1]);
  const words = new Set<string>();
  for (const m of q.matchAll(/[a-z][a-z0-9\-]{1,}/g)) if (!LATIN_STOP.has(m[0]) && m[0].length >= 3) words.add(m[0]);
  const bigrams = new Set<string>();
  for (const run of q.match(/[㐀-鿿豈-﫿]+/g) ?? []) {
    const chars = Array.from(run);
    for (let i = 0; i + 1 < chars.length; i++) {
      const bi = chars[i] + chars[i + 1];
      if (!CJK_STOP.has(bi)) bigrams.add(bi);
    }
  }
  return { numbers: [...numbers], words: [...words], bigrams: [...bigrams] };
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Score of `chunk` for `terms` and the offset of its best (first number / word) match. */
export function scoreChunk(chunk: string, terms: QueryTerms): { score: number; at: number } {
  const lower = chunk.toLowerCase();
  let score = 0;
  let at = -1;
  const note = (i: number) => {
    if (i >= 0 && (at < 0 || i < at)) at = i;
  };
  for (const n of terms.numbers) {
    const re = new RegExp(`(?:${LABEL_WORDS})\\s*[（(]?\\s*${escapeRe(n)}(?![\\d.]*\\d)|[（(]\\s*${escapeRe(n)}\\s*[)）]`, 'i');
    const m = re.exec(lower);
    if (m) {
      score += 5;
      note(m.index);
    }
  }
  for (const w of terms.words) {
    const i = lower.indexOf(w);
    if (i >= 0) {
      score += 1;
      if (at < 0) note(i);
    }
  }
  let bigramHits = 0;
  for (const b of terms.bigrams) {
    const i = lower.indexOf(b);
    if (i >= 0) {
      bigramHits += 1;
      if (at < 0) note(i);
    }
  }
  score += bigramHits * 0.5;
  return { score, at };
}

function snippetAround(text: string, at: number, size = SNIPPET_CHARS): { start: number; text: string } {
  const start = Math.max(0, Math.min(text.length - size, at - Math.floor(size / 3)));
  const s = Math.max(0, start);
  return { start: s, text: text.slice(s, s + size).replace(/\s+/g, ' ').trim() };
}

function lineOfOffset(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

function offsetOfLine(text: string, line: number): number {
  if (line <= 1) return 0;
  let current = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      current++;
      if (current === line) return i + 1;
    }
  }
  return text.length;
}

// MARK: - Authorization registry

export class MemoryAuthorizationRegistry implements AuthorizationRegistry {
  readonly paths = new Set<string>();
  has(path: string): boolean {
    for (const p of this.paths) if (isPathWithin(path, p)) return true;
    return false;
  }
  add(paths: readonly string[]): void {
    for (const p of paths) if (p && isAbsolutePath(p)) this.paths.add(slash(p));
  }
  list(): string[] {
    return [...this.paths];
  }
  remove(path: string): boolean {
    this.paths.delete(slash(path));
    return true;
  }
}

/** `localStorage`-backed registry (most recent first, capped). */
export function createLocalAuthorizationRegistry(storage?: Pick<Storage, 'getItem' | 'setItem'> | null): AuthorizationRegistry {
  const memory = new MemoryAuthorizationRegistry();
  const store = (() => {
    if (storage !== undefined) return storage;
    try {
      return typeof localStorage !== 'undefined' ? localStorage : null;
    } catch {
      return null;
    }
  })();
  try {
    const raw = store?.getItem(AUTHORIZED_PATHS_KEY);
    const list = raw ? (JSON.parse(raw) as unknown) : [];
    if (Array.isArray(list)) memory.add(list.filter((p): p is string => typeof p === 'string'));
  } catch {
    // Corrupt entry: start empty.
  }
  const save = (): boolean => {
    try {
      store?.setItem(AUTHORIZED_PATHS_KEY, JSON.stringify(memory.list()));
      return true;
    } catch {
      return false; // Quota / private mode: this session only.
    }
  };
  return {
    has: (path) => memory.has(path),
    list: () => memory.list(),
    remove: (path) => memory.remove(path) && save(),
    add(paths) {
      const fresh = paths.filter((p) => p && isAbsolutePath(p)).map(slash);
      if (!fresh.length) return;
      const ordered = [...fresh, ...[...memory.paths].filter((p) => !fresh.includes(p))].slice(0, MAX_AUTHORIZED_PATHS);
      memory.paths.clear();
      memory.add(ordered);
      save();
    },
  };
}

// MARK: - Loaded content

/** Files read and parsed at the same time when a whole reference list is loaded. */
const MAX_PARALLEL_LOADS = 3;

/** The file changed: outline and counts are read again on next use. */
const RELOAD = { loadState: 'idle', loadError: undefined } as const;

/** Bytes of a reference and a key identifying exactly these bytes (SHA-256 where available). */
export interface ReferenceBytes {
  bytes: Uint8Array;
  key: string;
}

export interface ReferenceRefreshResult {
  /** False in the browser (no folder access after the pick). */
  supported: boolean;
  added: number;
  removed: number;
  changed: number;
  /** Names of folders that could not be read; their items were kept. */
  unavailable: string[];
}

interface LoadedContent {
  /** Whole text (`readTextSlice` coordinates). PDFs: pages joined with `[第 N 页]` headers. */
  text: string;
  /** PDFs: start offset of every page inside `text`. */
  pageOffsets?: number[];
  pageTexts?: string[];
}

const defaultPdfEngine: PdfEngine = {
  async extractMetadata(bytes, sha256) {
    const { extractPdfMetadata } = await import('./pdfLoader');
    return extractPdfMetadata(bytes, sha256);
  },
  async renderPagePng(bytes, sha256, page, options) {
    const { renderPdfPagePng } = await import('./pdfLoader');
    return renderPdfPagePng(bytes, sha256, page, options);
  },
};

const kindLabel: Record<ReferenceKind, string> = { pdf: 'PDF', markdown: 'Markdown', text: '文本' };

/** L0 text without the inlined full text, and that text on its own (`buildReferenceContextPrompt`). */
export function splitL0(l0: L0Context): { manifestText: string; inlineExcerpt?: string } {
  if (!l0.inlineExcerpt) return { manifestText: l0.text };
  const marker = `【参考资料全文：${l0.inlineExcerpt.refId}`;
  const at = l0.text.indexOf(marker);
  const manifestText = (at >= 0 ? l0.text.slice(0, at) : l0.text).trim();
  return { manifestText, inlineExcerpt: `${l0.inlineExcerpt.refId} · ${l0.inlineExcerpt.name}\n${l0.inlineExcerpt.text.trim()}` };
}

// MARK: - Store

export class ReferenceStore implements ReferenceQuerySource {
  private readonly platform: ReferencePlatform;
  private readonly supportsPaths: boolean;
  private readonly pdf: PdfEngine;
  private readonly registry: AuthorizationRegistry;
  private readonly listeners = new Set<(snapshot: ReferenceSnapshot) => void>();
  /** Absolute paths (files or folder roots) the user authorized during this session. */
  private readonly authorizedPaths = new Set<string>();
  private readonly contents = new Map<string, LoadedContent>();
  private readonly loading = new Map<string, Promise<LoadedContent>>();
  private readonly bytesCache = new Map<string, ReferenceBytes>();
  /** Board-relative paths of items / roots (desktop), recomputed when the board path changes. */
  private relPaths = new Map<string, string>();
  /**
   * Bumped whenever the whole list is replaced (`clear` / `loadContext`). refIds restart at `ref_1`
   * for every board, so anything that awaits must check it still belongs to the same list.
   */
  private generation = 0;
  /** Bumped per refId when its cached content is dropped (`forget`): older reads must not refill it. */
  private readonly contentVersions = new Map<string, number>();
  private state: ReferenceSnapshot = emptySnapshot(0);
  private nextRef = 1;
  private nextRoot = 1;

  constructor(options: ReferenceStoreOptions) {
    this.platform = options.platform;
    this.supportsPaths = options.supportsPaths;
    this.pdf = options.pdf ?? defaultPdfEngine;
    this.registry = options.registry ?? createLocalAuthorizationRegistry();
  }

  // MARK: Subscription

  subscribe(listener: (snapshot: ReferenceSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  snapshot(): ReferenceSnapshot {
    return this.state;
  }

  private update(patch: Partial<ReferenceSnapshot>): void {
    this.state = { ...this.state, ...patch, revision: this.state.revision + 1 };
    for (const listener of [...this.listeners]) listener(this.state);
  }

  private patchItem(refId: string, patch: Partial<ReferenceRuntimeItem>): void {
    if (!this.state.items.some((i) => i.id === refId)) return;
    this.update({ items: this.state.items.map((i) => (i.id === refId ? { ...i, ...patch } : i)) });
  }

  item(refId: string): ReferenceRuntimeItem | undefined {
    return this.state.items.find((i) => i.id === refId);
  }

  // MARK: Authorization

  /** Whether `path` lies inside something the user authorized on this device. */
  isAuthorized(path: string | null | undefined): boolean {
    if (!path || !isAbsolutePath(path)) return false;
    for (const p of this.authorizedPaths) if (isPathWithin(path, p)) return true;
    if (this.registry.has(path)) {
      this.authorizedPaths.add(slash(path));
      return true;
    }
    return false;
  }

  private authorize(paths: readonly string[]): void {
    const abs = paths.filter((p) => p && isAbsolutePath(p));
    abs.forEach((p) => this.authorizedPaths.add(slash(p)));
    this.registry.add(abs);
  }

  /** Everything Sumink may read on this device without asking again, the latest first. */
  authorizedPathList(): string[] {
    // Not in the registry (it is full): allowed until the app is closed.
    const session = [...this.authorizedPaths].filter((path) => !this.registry.has(path));
    return [...session.reverse(), ...this.registry.list()];
  }

  /**
   * 「撤销」: `path` (a folder: with everything in it) needs the user's permission again, unless another
   * entry of the list still covers it. Attached files keep their outline; what was read of them is
   * dropped. Never an edit of the board. Returns the attached files that can't be read any more, and
   * whether the change was saved.
   */
  revokeAuthorization(path: string): { lost: string[]; saved: boolean } {
    for (const p of [...this.authorizedPaths]) if (isPathWithin(p, path)) this.authorizedPaths.delete(p);
    const saved = this.registry.remove(path);
    const lost: string[] = [];
    const items = this.state.items.map((item) => {
      if (!item.localPath || item.needsAuthorization || this.isAuthorized(item.localPath)) return item;
      this.forget(item.id);
      lost.push(item.id);
      return { ...item, needsAuthorization: true, ...RELOAD };
    });
    this.update({ items });
    return { lost, saved };
  }

  /** Readable now: present and (desktop) authorized, or (browser) addressed by its SHA-256 copy. */
  isAccessible(item: ReferenceRuntimeItem): boolean {
    if (item.missing || item.needsAuthorization) return false;
    if (item.localPath) return this.isAuthorized(item.localPath);
    return !this.supportsPaths && !!item.sha256;
  }

  // MARK: Attaching

  /** Picks (or takes) reference files and attaches each as its own root. */
  async attachFiles(scan?: ReferenceScanResult): Promise<ReferenceRuntimeItem[]> {
    const generation = this.generation;
    const result = scan ?? (await this.platform.pickReferenceFiles());
    if (generation !== this.generation) return []; // another board was opened meanwhile
    this.authorize(result.files.map((f) => f.path));
    const added = this.mergeFiles(result.files, null);
    this.update({ lastScan: report(result) });
    await this.refreshRelativePaths();
    return added;
  }

  /** Picks (or takes) a folder; desktop folders are scanned (depth ≤ 3, ≤ 40 files). */
  async attachFolder(folder?: ReferenceFolderDto | null): Promise<ReferenceRuntimeItem[]> {
    const generation = this.generation;
    const picked = folder === undefined ? await this.platform.pickReferenceFolder() : folder;
    if (!picked) return [];
    let scan = picked.scan;
    if (!scan) {
      if (!picked.path) return [];
      this.authorize([picked.path]);
      scan = await this.platform.scanReferenceSources([picked.path]);
    }
    if (generation !== this.generation) return []; // another board was opened meanwhile
    const existing = picked.path ? this.state.roots.find((r) => r.kind === 'folder' && r.path && slash(r.path) === slash(picked.path)) : undefined;
    const root: ReferenceRootRecord = existing ?? { id: this.newRootId(), kind: 'folder', name: picked.name };
    if (!existing && picked.path) root.path = picked.path;
    if (!existing) this.update({ roots: [...this.state.roots, root] });
    // Files of the scan lie below the authorized root; the browser scan has no paths.
    const files = scan.files.filter((f) => !f.path || !picked.path || isPathWithin(f.path, picked.path));
    const added = this.mergeFiles(files, root.id);
    this.update({ lastScan: report(scan) });
    await this.refreshRelativePaths();
    return added;
  }

  /** Native drop (desktop): dropped files and folders become roots; the drop authorizes them. */
  async attachPaths(paths: readonly string[]): Promise<ReferenceRuntimeItem[]> {
    const abs = paths.filter(isAbsolutePath);
    if (!abs.length) return [];
    this.authorize(abs);
    const generation = this.generation;
    const scan = await this.platform.scanReferenceSources([...abs]);
    if (generation !== this.generation) return []; // another board was opened meanwhile
    const byRoot = new Map<string, ReferenceFileDto[]>();
    const loose: ReferenceFileDto[] = [];
    for (const f of scan.files) {
      if (f.rootPath) byRoot.set(f.rootPath, [...(byRoot.get(f.rootPath) ?? []), f]);
      else loose.push(f);
    }
    const added = this.mergeFiles(loose, null);
    for (const [rootPath, files] of byRoot) {
      const name = rootPath.split(/[\\/]/).filter(Boolean).pop() ?? rootPath;
      let root = this.state.roots.find((r) => r.kind === 'folder' && r.path && slash(r.path) === slash(rootPath));
      if (!root) {
        root = { id: this.newRootId(), kind: 'folder', name, path: rootPath };
        this.update({ roots: [...this.state.roots, root] });
      }
      added.push(...this.mergeFiles(files, root.id));
    }
    this.update({ lastScan: report(scan) });
    await this.refreshRelativePaths();
    return added;
  }

  /**
   * Adds scanned files (deduplicated by path, or by SHA-256 without paths). `rootId === null`:
   * one `file` root per file. Folder files keep their refId across refreshes (same relative path).
   */
  private mergeFiles(files: readonly ReferenceFileDto[], rootId: string | null): ReferenceRuntimeItem[] {
    const added: ReferenceRuntimeItem[] = [];
    let items = [...this.state.items];
    let roots = [...this.state.roots];
    for (const file of files) {
      const same = items.find((i) => (file.path ? i.localPath && slash(i.localPath) === slash(file.path) : !i.localPath && i.sha256 === file.sha256));
      if (same) {
        const changed = same.sha256 !== file.sha256;
        if (changed) this.forget(same.id);
        const updated: ReferenceRuntimeItem = { ...same, sha256: file.sha256, size: file.size, missing: false, needsAuthorization: false, ...(changed ? RELOAD : {}) };
        items = items.map((i) => (i.id === same.id ? updated : i));
        continue;
      }
      let itemRoot = rootId;
      if (itemRoot === null) {
        const root: ReferenceRootRecord = { id: this.newRootId(), kind: 'file', name: file.name };
        if (file.path) root.path = file.path;
        roots = [...roots, root];
        itemRoot = root.id;
      }
      const item: ReferenceRuntimeItem = {
        id: this.newRefId(),
        name: file.name,
        kind: file.kind,
        sourceKind: rootId === null ? 'file' : 'folder',
        sha256: file.sha256,
        size: file.size,
        rootId: itemRoot,
        localPath: file.path || null,
        missing: false,
        needsAuthorization: false,
        loadState: 'idle',
      };
      if (file.path) item.path = file.path;
      if (rootId !== null && file.relativePath) item.relativePath = file.relativePath;
      items = [...items, item];
      added.push(item);
    }
    this.update({ items, roots });
    return added;
  }

  /**
   * Rescans authorized desktop roots: same relative path keeps its refId, new files get one. An item
   * is only removed when the scan proves its file is gone; when its folder could not be read (an
   * ejected drive) it stays, marked missing, and past the file limit it stays as it was.
   */
  async refreshFolders(): Promise<ReferenceRefreshResult> {
    const none: ReferenceRefreshResult = { supported: true, added: 0, removed: 0, changed: 0, unavailable: [] };
    if (!this.supportsPaths) return { ...none, supported: false };
    const generation = this.generation;
    const roots = this.state.roots.filter((r) => r.path && this.isAuthorized(r.path));
    if (!roots.length) return none;
    // One scan per root, like attaching: the file limit applies to each folder, not to all of them.
    const scans = new Map<string, ReferenceScanResult>();
    for (const root of roots) {
      const scan = await this.platform.scanReferenceSources([root.path!]);
      if (generation !== this.generation) return none; // another board was opened meanwhile
      scans.set(root.id, scan);
    }
    let added = 0;
    let removed = 0;
    let changed = 0;
    const unavailable: string[] = [];
    let items = [...this.state.items];
    for (const root of roots) {
      const scan = scans.get(root.id)!;
      if (!this.state.roots.some((r) => r.id === root.id)) continue; // removed while scanning
      if (root.kind === 'file') {
        const file = scan.files.find((f) => slash(f.path) === slash(root.path!));
        items = items.map((i) => {
          if (i.rootId !== root.id) return i;
          if (!file) return { ...i, missing: true };
          const edited = file.sha256 !== i.sha256;
          if (edited) {
            changed++;
            this.forget(i.id);
          }
          return { ...i, missing: false, sha256: file.sha256, size: file.size, localPath: file.path, ...(edited ? RELOAD : {}) };
        });
        continue;
      }
      if (scan.skipped.some((p) => slash(p) === slash(root.path!))) unavailable.push(root.name);
      const files = scan.files.filter((f) => f.rootPath && slash(f.rootPath) === slash(root.path!));
      const seen = new Set<string>();
      let count = items.filter((i) => i.rootId === root.id).length;
      for (const file of files) {
        const rel = file.relativePath ?? file.name;
        seen.add(rel);
        const existing = items.find((i) => i.rootId === root.id && (i.relativePath ?? i.name) === rel);
        if (existing) {
          const edited = existing.sha256 !== file.sha256;
          if (edited) {
            changed++;
            this.forget(existing.id);
          }
          items = items.map((i) =>
            i.id === existing.id
              ? { ...i, sha256: file.sha256, size: file.size, localPath: file.path, path: file.path, missing: false, needsAuthorization: false, ...(edited ? RELOAD : {}) }
              : i,
          );
        } else if (!scan.truncated || count < REFERENCE_LIMITS.maxFiles) {
          added++;
          count++;
          items.push({
            id: this.newRefId(),
            name: file.name,
            kind: file.kind,
            sourceKind: 'folder',
            path: file.path,
            relativePath: rel,
            sha256: file.sha256,
            size: file.size,
            rootId: root.id,
            localPath: file.path,
            missing: false,
            needsAuthorization: false,
            loadState: 'idle',
          });
        }
      }
      const before = items.length;
      items = items.flatMap((i) => {
        const rel = i.relativePath ?? i.name;
        if (i.rootId !== root.id || seen.has(rel)) return [i];
        const verdict = unseenVerdict(joinPath(root.path!, rel), scan);
        if (verdict === 'unknown') return [i];
        const elsewhere = !!i.localPath && !isPathWithin(i.localPath, root.path!);
        if (verdict === 'unreadable') {
          // A copy found elsewhere (the board was moved together with the folder) is still readable.
          return [elsewhere ? i : { ...i, missing: true }];
        }
        // Not in this folder any more, but known somewhere else: the scan says nothing about it.
        if (elsewhere) return [i];
        this.forget(i.id);
        return [];
      });
      removed += before - items.length;
    }
    const active = items.some((i) => i.id === this.state.activeRefId) ? this.state.activeRefId : undefined;
    this.update({
      items,
      activeRefId: active,
      activePage: active ? this.state.activePage : undefined,
      activeAnchor: active ? this.state.activeAnchor : undefined,
      lastScan: report(mergeScans([...scans.values()])),
    });
    await this.refreshRelativePaths();
    return { supported: true, added, removed, changed, unavailable };
  }

  removeRoot(rootId: string): void {
    const gone = this.state.items.filter((i) => i.rootId === rootId);
    gone.forEach((i) => this.forget(i.id));
    const items = this.state.items.filter((i) => i.rootId !== rootId);
    const active = items.some((i) => i.id === this.state.activeRefId);
    this.update({
      roots: this.state.roots.filter((r) => r.id !== rootId),
      items,
      ...(active ? {} : { activeRefId: undefined, activePage: undefined, activeAnchor: undefined }),
    });
  }

  removeItem(refId: string): void {
    const item = this.item(refId);
    if (!item) return;
    this.forget(refId);
    const items = this.state.items.filter((i) => i.id !== refId);
    // A `file` root holds exactly one item.
    const roots = this.state.roots.filter((r) => !(r.kind === 'file' && r.id === item.rootId));
    const active = this.state.activeRefId === refId;
    this.update({ items, roots, ...(active ? { activeRefId: undefined, activePage: undefined, activeAnchor: undefined } : {}) });
  }

  /**
   * 「重新定位…」: the user picks the file again (or passes a scan); it replaces the item's
   * location, keeps its refId and is authorized. Returns false when cancelled. An item that now
   * lies outside its folder becomes a file of its own: 「刷新文件夹」 has no say in it any more.
   */
  async relocateItem(refId: string, scan?: ReferenceScanResult): Promise<boolean> {
    const item = this.item(refId);
    if (!item) return false;
    const generation = this.generation;
    const result = scan ?? (await this.platform.pickReferenceFiles());
    const file = result.files[0];
    if (!file || generation !== this.generation) return false;
    this.authorize([file.path]);
    if (file.sha256 !== item.sha256) this.forget(refId);
    const patch: Partial<ReferenceRuntimeItem> = {
      name: file.name,
      kind: file.kind,
      sha256: file.sha256,
      size: file.size,
      localPath: file.path || null,
      missing: false,
      needsAuthorization: false,
      loadState: 'idle',
      loadError: undefined,
    };
    if (file.path) patch.path = file.path;
    const root = this.state.roots.find((r) => r.id === item.rootId);
    const located = { name: file.name, ...(file.path ? { path: file.path } : {}) };
    let roots = this.state.roots;
    if (root?.kind === 'file') {
      roots = roots.map((r) => (r.id === root.id ? { ...r, ...located } : r));
    } else {
      const relativePath = root ? this.folderRelativePath(root, file.path, refId) : null;
      if (relativePath) {
        patch.relativePath = relativePath;
      } else {
        const own: ReferenceRootRecord = { id: this.newRootId(), kind: 'file', ...located };
        roots = [...roots, own];
        Object.assign(patch, { rootId: own.id, sourceKind: 'file', relativePath: undefined } satisfies Partial<ReferenceRuntimeItem>);
      }
    }
    this.update({ roots, items: this.state.items.map((i) => (i.id === refId ? { ...i, ...patch } : i)) });
    await this.refreshRelativePaths();
    return true;
  }

  /**
   * `path` below an attached folder, as a rescan of that folder reports it. Null when the scan would
   * not find it there (outside, or too deep), or when another item already stands for it.
   */
  private folderRelativePath(root: ReferenceRootRecord, path: string, refId: string): string | null {
    if (!root.path || !path || !isPathWithin(path, root.path)) return null;
    const relative = slash(path).slice(slash(root.path).replace(/\/+$/, '').length + 1);
    if (!relative || relative.split('/').length - 1 > REFERENCE_LIMITS.maxDepth) return null;
    const taken = this.state.items.some((i) => i.id !== refId && i.rootId === root.id && (i.relativePath ?? i.name) === relative);
    return taken ? null : relative;
  }

  /**
   * 「允许访问」 for an item of a shared board whose recorded path exists on this device: an explicit
   * user action (call only from a click), which authorizes exactly that resolved path.
   */
  grantAccess(refId: string): boolean {
    const item = this.item(refId);
    if (!item?.localPath || item.missing) return false;
    this.authorize([item.localPath]);
    this.patchItem(refId, { needsAuthorization: false });
    return true;
  }

  /**
   * Detaches everything. The board keeps its path (files attached later are still saved relative to
   * it), and ids go on counting: answers and requests may still cite `ref_1` of the old material.
   */
  clear(): void {
    this.generation += 1;
    this.contents.clear();
    this.loading.clear();
    this.bytesCache.clear();
    this.contentVersions.clear();
    this.relPaths = new Map();
    this.state = { ...emptySnapshot(this.state.revision), boardPath: this.state.boardPath, panelOpen: false };
    this.update({});
  }

  // MARK: Board context (persistence)

  /**
   * Restores a board's references. Recorded paths are resolved (board-relative first, then
   * absolute) but **not** trusted: unless this device authorized them before, they need the
   * user's 「允许访问」/「重新定位…」. Missing files keep their cached outline. A load overtaken by a
   * newer one (boards switched quickly) changes nothing.
   */
  async loadContext(context: BoardContextRecord | null | undefined, boardPath: string | null): Promise<void> {
    this.clear();
    // Another document: its ids start over, past the ones it already uses.
    this.nextRef = 1;
    this.nextRoot = 1;
    const generation = this.generation;
    this.state = { ...this.state, boardPath };
    if (!context) {
      this.update({});
      return;
    }
    const roots = (context.roots ?? []).filter((r) => r && typeof r.id === 'string').map((r) => ({ ...r }));
    const folderRoots = roots.filter((r) => r.kind === 'folder');
    const items: ReferenceRuntimeItem[] = [];
    for (const record of context.items ?? []) {
      if (!record || typeof record.id !== 'string' || typeof record.name !== 'string') continue;
      const root = roots.find((r) => r.id === inferRootId(record, roots, folderRoots, [boardJoined(boardPath, record.path)]));
      let localPath: string | null = null;
      let missing = false;
      let needsAuthorization = false;
      if (this.supportsPaths && (record.path || (root?.path && record.relativePath))) {
        const rel = record.path && !isAbsolutePath(record.path) ? record.path : null;
        const abs = record.path && isAbsolutePath(record.path) ? record.path : root?.path && record.relativePath ? joinPath(root.path, record.relativePath) : null;
        try {
          localPath = await this.platform.resolveReferencePath(boardPath, rel, abs);
        } catch {
          localPath = null;
        }
        if (generation !== this.generation) return;
        missing = !localPath;
        needsAuthorization = !!localPath && !this.isAuthorized(localPath);
      } else {
        // Desktop reads by path only; the browser by its SHA-256 copy (verified on first read).
        missing = this.supportsPaths || !record.sha256;
      }
      // The resolved location says most reliably which of several folders an item belongs to.
      const rootId = inferRootId(record, roots, folderRoots, [localPath, boardJoined(boardPath, record.path)]);
      items.push({ ...record, outline: record.outline?.map((o) => ({ ...o })), rootId, localPath, missing, needsAuthorization, loadState: 'idle' });
    }
    this.nextRef = 1 + Math.max(0, ...items.map((i) => numericSuffix(i.id)));
    this.nextRoot = 1 + Math.max(0, ...roots.map((r) => numericSuffix(r.id)));
    const active = items.some((i) => i.id === context.activeRefId) ? context.activeRefId : undefined;
    this.update({
      roots,
      items,
      activeRefId: active,
      activePage: active ? context.activePage : undefined,
      activeAnchor: active ? context.activeAnchor : undefined,
      panelOpen: !!context.panelOpen && items.length > 0,
      panelSide: context.panelSide === 'right' ? 'right' : DEFAULT_PANEL_SIDE,
      panelWidth: typeof context.panelWidth === 'number' && context.panelWidth > 0 ? context.panelWidth : undefined,
    });
    await this.refreshRelativePaths();
  }

  /** The board was saved under a (new) path: board-relative locations are recomputed. */
  async setBoardPath(boardPath: string | null): Promise<void> {
    if (boardPath === this.state.boardPath) return;
    this.update({ boardPath });
    await this.refreshRelativePaths();
  }

  /** Recomputes `relPaths`; subscribers hear about it (the saved paths changed) only when they differ. */
  private async refreshRelativePaths(): Promise<void> {
    const generation = this.generation;
    const board = this.state.boardPath;
    const next = new Map<string, string>();
    if (board && this.supportsPaths) {
      await Promise.all(
        this.state.items.map(async (item) => {
          if (!item.localPath) return;
          try {
            const rel = await this.platform.computeRelativePath(board, item.localPath);
            if (rel) next.set(item.id, rel);
          } catch {
            // Absolute path only.
          }
        }),
      );
      // Another board, or another path for this one: that change recomputes them itself.
      if (generation !== this.generation || board !== this.state.boardPath) return;
    }
    const same = next.size === this.relPaths.size && [...next].every(([id, rel]) => this.relPaths.get(id) === rel);
    if (same) return;
    this.relPaths = next;
    this.update({});
  }

  /** `.sumink` `context` (undefined when nothing is attached): no text, no bytes, outline only. */
  toContextRecord(): BoardContextRecord | undefined {
    const s = this.state;
    if (!s.items.length && !s.roots.length) return undefined;
    const items: ReferenceItemRecord[] = s.items.map((item) => {
      const record: ReferenceItemRecord = { id: item.id, name: item.name, kind: item.kind, sourceKind: item.sourceKind };
      // A file next to the board travels with it: prefer the board-relative path.
      const path = this.relPaths.get(item.id) ?? item.localPath ?? item.path;
      if (path) record.path = path;
      if (item.relativePath) record.relativePath = item.relativePath;
      if (item.sha256) record.sha256 = item.sha256;
      if (item.size !== undefined) record.size = item.size;
      if (item.pageCount !== undefined) record.pageCount = item.pageCount;
      if (item.charCount !== undefined) record.charCount = item.charCount;
      if (item.outline?.length) record.outline = item.outline.map(({ title, page, line }) => ({ title, ...(page !== undefined ? { page } : {}), ...(line !== undefined ? { line } : {}) }));
      return record;
    });
    const context: BoardContextRecord = { roots: s.roots.map((r) => ({ ...r })), items };
    if (s.activeRefId) context.activeRefId = s.activeRefId;
    if (s.activeRefId && s.activePage !== undefined) context.activePage = s.activePage;
    if (s.activeRefId && s.activeAnchor) context.activeAnchor = s.activeAnchor;
    if (s.panelOpen) context.panelOpen = true;
    if (s.panelSide !== DEFAULT_PANEL_SIDE) context.panelSide = s.panelSide;
    if (s.panelWidth !== undefined) context.panelWidth = s.panelWidth;
    return context;
  }

  // MARK: Reader focus / panel

  setActiveView(refId: string | undefined, page?: number, anchor?: string): void {
    if (refId !== undefined && !this.item(refId)) return;
    this.update({ activeRefId: refId, activePage: refId ? page : undefined, activeAnchor: refId ? anchor : undefined });
  }

  setPanelState(patch: { open?: boolean; side?: 'left' | 'right'; width?: number }): void {
    const next: Partial<ReferenceSnapshot> = {};
    if (patch.open !== undefined) next.panelOpen = patch.open;
    if (patch.side !== undefined) next.panelSide = patch.side;
    if (patch.width !== undefined && Number.isFinite(patch.width) && patch.width > 0) next.panelWidth = Math.round(patch.width);
    this.update(next);
  }

  // MARK: Loading

  private forget(refId: string): void {
    this.contents.delete(refId);
    this.loading.delete(refId);
    this.bytesCache.delete(refId);
    this.contentVersions.set(refId, (this.contentVersions.get(refId) ?? 0) + 1);
  }

  /** Whether `refId` still means the same file content as when this was called (see `generation`). */
  private contentGuard(refId: string): () => boolean {
    const generation = this.generation;
    const version = this.contentVersions.get(refId) ?? 0;
    return () => generation === this.generation && version === (this.contentVersions.get(refId) ?? 0);
  }

  private async readBytes(item: ReferenceRuntimeItem): Promise<ReferenceBytes> {
    const cached = this.bytesCache.get(item.id);
    if (cached) return cached;
    if (!this.isAccessible(item)) {
      if (item.needsAuthorization) throw new ReferenceAccessError(`「${item.name}」尚未在本机授权访问`);
      throw new ReferenceAccessError(`「${item.name}」不可用（文件缺失）`);
    }
    const current = this.contentGuard(item.id);
    let bytes: Uint8Array;
    try {
      bytes = await this.platform.readReferenceBytes({ path: item.localPath, sha256: item.sha256 ?? null });
    } catch (error) {
      if (current()) this.patchItem(item.id, { missing: true, loadState: 'error', loadError: messageOf(error) });
      throw new ReferenceAccessError(`无法读取「${item.name}」：${messageOf(error)}`);
    }
    // A file on disk may have changed since its SHA-256 was recorded: caches are keyed by what was
    // actually read, never by the record. (Browser copies are stored under their SHA-256.)
    let sha256: string | null = item.localPath ? null : (item.sha256 ?? null);
    if (sha256 === null) sha256 = await sha256Hex(bytes).catch(() => null);
    const result: ReferenceBytes = { bytes, key: sha256 ?? contentKey(bytes) };
    if (!current()) return result;
    if (sha256 !== null && sha256 !== this.item(item.id)?.sha256) {
      const known = this.contents.delete(item.id);
      this.patchItem(item.id, { sha256, size: bytes.byteLength, ...(known ? RELOAD : {}) });
    }
    this.bytesCache.set(item.id, result);
    while (this.bytesCache.size > MAX_BYTES_CACHED) this.bytesCache.delete(this.bytesCache.keys().next().value as string);
    return result;
  }

  /** Loads text / metadata of `refId` once (outline, page / character counts refreshed). */
  async ensureLoaded(refId: string): Promise<LoadedContent> {
    const hit = this.contents.get(refId);
    if (hit) return hit;
    const pending = this.loading.get(refId);
    if (pending) return pending;
    const item = this.item(refId);
    if (!item) throw new ReferenceAccessError(`未知的参考资料：${refId}`);
    const work = this.load(item);
    this.loading.set(refId, work);
    try {
      const content = await work;
      if (this.loading.get(refId) === work) this.contents.set(refId, content);
      return content;
    } finally {
      if (this.loading.get(refId) === work) this.loading.delete(refId);
    }
  }

  private async load(item: ReferenceRuntimeItem): Promise<LoadedContent> {
    const current = this.contentGuard(item.id);
    this.patchItem(item.id, { loadState: 'loading', loadError: undefined });
    try {
      const { bytes, key } = await this.readBytes(item);
      let content: LoadedContent;
      let patch: Partial<ReferenceRuntimeItem>;
      if (item.kind === 'pdf') {
        const meta = await this.pdf.extractMetadata(bytes, key);
        const pageOffsets: number[] = [];
        let text = '';
        meta.pageTexts.forEach((page, index) => {
          if (index > 0) text += '\n\n';
          pageOffsets.push(text.length);
          text += `[第 ${index + 1} 页]\n${page}`;
        });
        content = { text, pageOffsets, pageTexts: meta.pageTexts };
        patch = {
          pageCount: meta.pageCount,
          charCount: countChars(meta.pageTexts.join('')),
          outline: meta.outline.map((o) => ({ title: o.title, ...(o.page !== undefined ? { page: o.page } : {}), level: o.level })),
        };
      } else {
        const text = decodeText(bytes);
        content = { text };
        const outline = item.kind === 'markdown' ? extractMarkdownOutline(text).map((o) => ({ title: o.title, line: o.line, level: o.level - 1 })) : extractTextOutline(text);
        patch = { charCount: countChars(text), outline };
      }
      if (current()) this.patchItem(item.id, { ...patch, loadState: 'ready', missing: false });
      return content;
    } catch (error) {
      if (current() && this.item(item.id)?.loadState === 'loading') this.patchItem(item.id, { loadState: 'error', loadError: messageOf(error) });
      throw error;
    }
  }

  /** Raw bytes and their content key for the reader panel (PDF viewer). */
  async loadBytes(refId: string): Promise<ReferenceBytes> {
    const item = this.item(refId);
    if (!item) throw new ReferenceAccessError(`未知的参考资料：${refId}`);
    return this.readBytes(item);
  }

  /** Decoded text of a Markdown / text reference (reader panel). */
  async loadText(refId: string): Promise<string> {
    return (await this.ensureLoaded(refId)).text;
  }

  // MARK: L0

  async buildL0Context(): Promise<L0Context> {
    const items = this.state.items;
    if (!items.length) return { refs: [], text: '' };
    // Load what can be loaded (outline / counts); failures keep the cached outline.
    const toLoad = items.filter((i) => this.isAccessible(i) && (i.loadState !== 'ready' || !i.outline));
    await eachLimited(toLoad, MAX_PARALLEL_LOADS, (i) => this.ensureLoaded(i.id).catch(() => undefined));
    const current = this.state.items;
    const refs = current.map((i) => ({
      refId: i.id,
      name: i.name,
      kind: i.kind,
      ...(i.pageCount !== undefined ? { pageCount: i.pageCount } : {}),
      ...(i.charCount !== undefined ? { charCount: i.charCount } : {}),
      missing: !this.isAccessible(i),
      outline: i.outline ?? [],
    }));

    let inlineExcerpt: L0Context['inlineExcerpt'];
    if (current.length === 1 && current[0].kind !== 'pdf') {
      const only = current[0];
      const content = this.contents.get(only.id);
      if (content && countChars(content.text) < INLINE_EXCERPT_MAX_CHARS) inlineExcerpt = { refId: only.id, name: only.name, text: content.text };
    }

    const lines: string[] = [`【参考资料清单】共 ${refs.length} 份。引用参考资料时请注明 refId 与页码或小节，不要编造不存在的页码、定理号或公式号。`];
    let outlineBudget = L0_OUTLINE_TOTAL;
    for (const ref of refs) {
      const size = ref.kind === 'pdf' ? (ref.pageCount !== undefined ? `，${ref.pageCount} 页` : '') : ref.charCount !== undefined ? `，${ref.charCount} 字` : '';
      lines.push(`- ${ref.refId} · ${ref.name}（${kindLabel[ref.kind]}${size}${ref.missing ? '，文件当前不可读，仅目录可用' : ''}）`);
      const outline = ref.outline.slice(0, Math.min(L0_OUTLINE_PER_REF, outlineBudget));
      outlineBudget -= outline.length;
      if (outline.length) {
        lines.push('  目录：');
        for (const o of outline) {
          const where = o.page !== undefined ? `（第 ${o.page} 页）` : o.line !== undefined ? `（第 ${o.line} 行）` : '';
          lines.push(`  ${'  '.repeat(Math.min(4, o.level ?? 0))}· ${o.title}${where}`);
        }
        if (ref.outline.length > outline.length) lines.push(`  …… 另有 ${ref.outline.length - outline.length} 项目录未列出`);
      } else if (ref.kind !== 'pdf' && !inlineExcerpt) {
        const content = this.contents.get(ref.refId);
        const preview = content?.text.replace(/\s+/g, ' ').trim().slice(0, 160);
        if (preview) lines.push(`  预览：${preview}${content!.text.length > 160 ? '……' : ''}`);
      }
    }
    if (inlineExcerpt) lines.push('', `【参考资料全文：${inlineExcerpt.refId} · ${inlineExcerpt.name}】`, inlineExcerpt.text.trim());
    return { refs, ...(inlineExcerpt ? { inlineExcerpt } : {}), text: lines.join('\n') };
  }

  // MARK: L1

  async buildL1Evidence(options: { queryHint?: string; preferActiveView: boolean; signal?: AbortSignal }): Promise<L1Evidence> {
    return this.l1For(this.state, options);
  }

  private async l1For(s: ReaderFocus, options: { queryHint?: string; preferActiveView: boolean; signal?: AbortSignal }): Promise<L1Evidence> {
    const active = s.activeRefId ? this.item(s.activeRefId) : undefined;
    if (options.preferActiveView && s.panelOpen && active && this.isAccessible(active)) {
      const focused = await this.activeViewEvidence(active, s.activePage, s.activeAnchor).catch(() => null);
      if (focused) return focused;
    }
    const hint = (options.queryHint ?? '').trim();
    if (!hint) return { parts: [], sources: [] };
    return this.matchEvidence(hint, options.signal);
  }

  private async activeViewEvidence(item: ReferenceRuntimeItem, page: number | undefined, anchor: string | undefined): Promise<L1Evidence | null> {
    if (item.kind === 'pdf') {
      const pageNumber = Math.max(1, page ?? 1);
      const header = `【参考资料 ${item.id} · ${item.name} 第 ${pageNumber} 页（用户正在参考面板中阅读）】`;
      try {
        const image = await this.renderPdfPage(item.id, pageNumber);
        return { parts: [textPart(header), pngPart(image.base64)], sources: [{ refId: item.id, name: item.name, kind: 'page-image', page: pageNumber }] };
      } catch {
        const content = await this.ensureLoaded(item.id);
        const text = (content.pageTexts?.[pageNumber - 1] ?? '').slice(0, L1_TEXT_WINDOW);
        if (!text.trim()) return null;
        return { parts: [textPart(`${header}\n${text}`)], sources: [{ refId: item.id, name: item.name, kind: 'text', page: pageNumber }] };
      }
    }
    const content = await this.ensureLoaded(item.id);
    const line = anchorLine(anchor, item.outline);
    const at = line ? offsetOfLine(content.text, line) : 0;
    const start = Math.max(0, at - 500);
    const text = content.text.slice(start, start + L1_TEXT_WINDOW).trim();
    if (!text) return null;
    const startLine = lineOfOffset(content.text, start);
    return {
      parts: [textPart(`【参考资料 ${item.id} · ${item.name} 第 ${startLine} 行起（用户正在参考面板中阅读）】\n${text}`)],
      sources: [{ refId: item.id, name: item.name, kind: 'text', line: startLine }],
    };
  }

  private async matchEvidence(hint: string, signal?: AbortSignal): Promise<L1Evidence> {
    const hits = await this.rankChunks(hint, undefined, signal);
    const good = hits.filter((h) => h.score >= L1_MIN_SCORE);
    if (!good.length) return { parts: [], sources: [] };
    const best = good[0];
    const bestItem = this.item(best.refId);
    if (bestItem?.kind === 'pdf' && best.page !== undefined) {
      try {
        const image = await this.renderPdfPage(best.refId, best.page);
        return {
          parts: [textPart(`【参考资料 ${best.refId} · ${best.name} 第 ${best.page} 页（按提问内容本地匹配）】`), pngPart(image.base64)],
          sources: [{ refId: best.refId, name: best.name, kind: 'page-image', page: best.page }],
        };
      } catch {
        // Fall back to text snippets below.
      }
    }
    const parts: PromptPart[] = [];
    const sources: L1Source[] = [];
    for (const hit of good.slice(0, L1_MAX_TEXT_HITS)) {
      const content = this.contents.get(hit.refId);
      if (!content) continue;
      const start = Math.max(0, hit.offset - 300);
      const text = content.text.slice(start, start + Math.floor(L1_TEXT_WINDOW / L1_MAX_TEXT_HITS)).trim();
      const where = hit.page !== undefined ? `第 ${hit.page} 页` : `第 ${hit.line ?? lineOfOffset(content.text, start)} 行附近`;
      parts.push(textPart(`【参考资料 ${hit.refId} · ${hit.name} ${where}（按提问内容本地匹配）】\n${text}`));
      sources.push({ refId: hit.refId, name: hit.name, kind: 'text', ...(hit.page !== undefined ? { page: hit.page } : { line: hit.line }) });
    }
    return { parts, sources };
  }

  /** Keyword-scored chunks (PDF pages, ~800-character text windows), best first. */
  private async rankChunks(query: string, refId: string | undefined, signal?: AbortSignal): Promise<ReferenceSearchHit[]> {
    const terms = queryTerms(query);
    if (!terms.numbers.length && !terms.words.length && !terms.bigrams.length) return [];
    const hits: ReferenceSearchHit[] = [];
    for (const item of this.state.items) {
      if (refId && item.id !== refId) continue;
      if (!this.isAccessible(item)) continue;
      if (signal?.aborted) break;
      let content: LoadedContent;
      try {
        content = await this.ensureLoaded(item.id);
      } catch {
        continue;
      }
      for (const chunk of chunksOf(content)) {
        const { score, at } = scoreChunk(chunk.text, terms);
        if (score <= 0) continue;
        const offset = chunk.offset + Math.max(0, at);
        const snip = snippetAround(content.text, offset);
        hits.push({
          refId: item.id,
          name: item.name,
          ...(chunk.page !== undefined ? { page: chunk.page } : { line: lineOfOffset(content.text, offset) }),
          offset,
          snippet: snip.text,
          score,
        });
      }
    }
    return hits.sort((a, b) => b.score - a.score || a.offset - b.offset);
  }

  // MARK: L2 (refId only)

  private requireItem(refId: string): ReferenceRuntimeItem {
    if (typeof refId !== 'string') throw new ReferenceAccessError('refId 必须是参考资料清单中的字符串 ID');
    const item = this.item(refId.trim());
    if (!item) throw new ReferenceAccessError(`未知的参考资料 refId：${String(refId).slice(0, 80)}。请先调用 list_refs 查看可用的 refId。`);
    return item;
  }

  listRefs(): ReferenceListing[] {
    return this.state.items.map((i) => ({
      refId: i.id,
      name: i.name,
      kind: i.kind,
      ...(i.pageCount !== undefined ? { pageCount: i.pageCount } : {}),
      ...(i.charCount !== undefined ? { charCount: i.charCount } : {}),
      available: this.isAccessible(i),
    }));
  }

  async getOutline(refId: string): Promise<ReferenceOutlineEntry[]> {
    const item = this.requireItem(refId);
    if (this.isAccessible(item)) await this.ensureLoaded(item.id).catch(() => undefined);
    return (this.item(item.id)?.outline ?? []).map((o) => ({ ...o }));
  }

  /** Literal (case-insensitive) matches first; keyword-scored chunks when nothing matches literally. */
  async searchText(query: string, refId?: string): Promise<ReferenceSearchHit[]> {
    const q = String(query ?? '').trim();
    if (!q) return [];
    if (refId !== undefined) this.requireItem(refId);
    const literal: ReferenceSearchHit[] = [];
    const needle = q.toLowerCase();
    for (const item of this.state.items) {
      if (refId && item.id !== refId.trim()) continue;
      if (!this.isAccessible(item)) continue;
      let content: LoadedContent;
      try {
        content = await this.ensureLoaded(item.id);
      } catch {
        continue;
      }
      const lower = content.text.toLowerCase();
      let from = 0;
      while (literal.length < SEARCH_MAX_HITS * 4) {
        const at = lower.indexOf(needle, from);
        if (at < 0) break;
        const snip = snippetAround(content.text, at);
        const page = pageOfOffset(content, at);
        literal.push({ refId: item.id, name: item.name, ...(page !== undefined ? { page } : { line: lineOfOffset(content.text, at) }), offset: at, snippet: snip.text, score: 10 });
        from = at + needle.length;
      }
    }
    if (literal.length) return literal.slice(0, SEARCH_MAX_HITS);
    return (await this.rankChunks(q, refId?.trim())).slice(0, SEARCH_MAX_HITS);
  }

  async readTextSlice(refId: string, start: number, end: number): Promise<ReferenceTextSlice> {
    const item = this.requireItem(refId);
    const content = await this.ensureLoaded(item.id);
    const total = content.text.length;
    const s = clampInt(start, 0, total);
    const e = clampInt(end, s, Math.min(total, s + SLICE_MAX_CHARS));
    return { refId: item.id, name: item.name, start: s, end: e, total, text: content.text.slice(s, e) };
  }

  async renderPdfPage(refId: string, page: number): Promise<ReferencePageImage> {
    const item = this.requireItem(refId);
    if (item.kind !== 'pdf') throw new ReferenceAccessError(`「${item.name}」不是 PDF，请改用 read_text_slice`);
    const n = Math.floor(Number(page));
    if (!Number.isFinite(n) || n < 1 || (item.pageCount !== undefined && n > item.pageCount)) {
      throw new ReferenceAccessError(`页码无效：${String(page)}${item.pageCount !== undefined ? `（共 ${item.pageCount} 页）` : ''}`);
    }
    const { bytes, key } = await this.readBytes(item);
    const png = await this.pdf.renderPagePng(bytes, key, n, { maxLongSide: 1600 });
    return { ...png, refId: item.id, name: item.name, page: n };
  }

  /**
   * An L2 view pinned to the refIds listed when a request starts: references attached while it is
   * in flight are not reachable through it (and removed ones fail cleanly).
   */
  freeze(): ReferenceQuerySource {
    const ids = new Set(this.state.items.map((i) => i.id));
    const guard = (refId: string) => {
      if (typeof refId !== 'string' || !ids.has(refId.trim())) throw new ReferenceAccessError(`未知的参考资料 refId：${String(refId).slice(0, 80)}。请先调用 list_refs 查看可用的 refId。`);
    };
    const listing = this.listRefs();
    return {
      listRefs: () => listing.map((l) => ({ ...l })),
      getOutline: async (refId) => (guard(refId), this.getOutline(refId)),
      searchText: async (query, refId) => {
        if (refId !== undefined) guard(refId);
        return (await this.searchText(query, refId)).filter((h) => ids.has(h.refId));
      },
      readTextSlice: async (refId, start, end) => (guard(refId), this.readTextSlice(refId, start, end)),
      renderPdfPage: async (refId, page) => (guard(refId), this.renderPdfPage(refId, page)),
    };
  }

  /** `freeze()` plus L0 / L1 / sandbox entries pinned now (see `FrozenReferenceSnapshot`). */
  freezeSnapshot(): FrozenReferenceSnapshot {
    const query = this.freeze();
    const ids = new Set(this.state.items.map((i) => i.id));
    const focus: ReaderFocus = {
      activeRefId: this.state.activeRefId,
      activePage: this.state.activePage,
      activeAnchor: this.state.activeAnchor,
      panelOpen: this.state.panelOpen,
    };
    const entries = this.sandboxEntries();
    let l0: Promise<L0Context> | null = null;
    return {
      ...query,
      hasItems: () => ids.size > 0,
      buildL0Context: () => {
        if (ids.size === 0) return Promise.resolve({ refs: [], text: '' });
        if (!l0) l0 = this.buildL0Context();
        return l0;
      },
      buildL1Evidence: async (options) => {
        if (ids.size === 0) return { parts: [], sources: [] };
        const evidence = await this.l1For(focus, options);
        // Only references listed when the request started.
        const keep = evidence.sources.every((src) => ids.has(src.refId));
        return keep ? evidence : { parts: [], sources: [] };
      },
      // Access revoked while the request runs counts at once.
      sandboxEntries: () => entries.filter((e) => this.isAuthorized(e.sourcePath)).map((e) => ({ ...e })),
    };
  }

  // MARK: ACP sandbox

  /** Authorized, present desktop files for `prepareAcpSandbox` (unique `relativePath`s). */
  sandboxEntries(): AcpSandboxEntry[] {
    const used = new Set<string>();
    const entries: AcpSandboxEntry[] = [];
    for (const item of this.state.items) {
      if (!item.localPath || !this.isAccessible(item)) continue;
      const root = this.state.roots.find((r) => r.id === item.rootId);
      let rel = item.sourceKind === 'folder' && item.relativePath ? `${cleanStem(root?.name ?? 'folder')}/${item.relativePath}` : item.name;
      rel = rel.replace(/\\/g, '/').split('/').filter((seg) => seg && seg !== '.' && seg !== '..').join('/');
      if (!rel || used.has(rel.toLowerCase())) rel = `${item.id}/${item.name}`;
      used.add(rel.toLowerCase());
      entries.push({ refId: item.id, sourcePath: item.localPath, relativePath: rel });
    }
    return entries;
  }

  private newRefId(): string {
    const taken = new Set(this.state.items.map((i) => i.id));
    let id = `ref_${this.nextRef++}`;
    while (taken.has(id)) id = `ref_${this.nextRef++}`;
    return id;
  }

  private newRootId(): string {
    const taken = new Set(this.state.roots.map((r) => r.id));
    let id = `root_${this.nextRoot++}`;
    while (taken.has(id)) id = `root_${this.nextRoot++}`;
    return id;
  }
}

// MARK: - Internals

function emptySnapshot(revision: number): ReferenceSnapshot {
  return { roots: [], items: [], panelOpen: false, panelSide: DEFAULT_PANEL_SIDE, boardPath: null, lastScan: null, revision };
}

function report(scan: ReferenceScanResult): ReferenceScanReport | null {
  if (!scan.truncated && !scan.skippedCount) return null;
  return { truncated: scan.truncated, skippedCount: scan.skippedCount, skipped: [...scan.skipped] };
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const numericSuffix = (id: string): number => {
  const m = /_(\d+)$/.exec(id);
  return m ? Number(m[1]) : 0;
};

const clampInt = (v: number, lo: number, hi: number): number => {
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n)) return lo;
  return Math.min(hi, Math.max(lo, n));
};

function joinPath(root: string, rel: string): string {
  const sep = root.includes('\\') && !root.includes('/') ? '\\' : '/';
  return root.replace(/[\\/]+$/, '') + sep + rel.split('/').join(sep);
}

/** A board-relative recorded path as an absolute one (lexically; nothing is looked up). */
export function boardJoined(boardPath: string | null, path: string | undefined): string | null {
  if (!boardPath || !path || isAbsolutePath(path)) return null;
  const out = slash(boardPath).split('/').slice(0, -1);
  for (const segment of slash(path).split('/')) {
    if (segment === '..') out.pop();
    else if (segment && segment !== '.') out.push(segment);
  }
  return out.join('/');
}

/**
 * Which root a saved item belongs to (roots are not recorded per item). `located` are the places
 * the item is known or expected to be at; saved paths are usually relative to the board.
 */
function inferRootId(
  record: ReferenceItemRecord,
  roots: readonly ReferenceRootRecord[],
  folderRoots: readonly ReferenceRootRecord[],
  located: ReadonlyArray<string | null>,
): string | null {
  if (record.sourceKind === 'file') {
    const byPath = record.path ? roots.find((r) => r.kind === 'file' && r.path && (r.path === record.path || slash(r.path).endsWith('/' + slash(record.path!).replace(/^(\.\.\/)+/, '')))) : undefined;
    return (byPath ?? roots.find((r) => r.kind === 'file' && r.name === record.name))?.id ?? null;
  }
  if (folderRoots.length <= 1) return folderRoots[0]?.id ?? null;
  const paths = [record.path && isAbsolutePath(record.path) ? record.path : null, ...located].filter((p): p is string => !!p).map(slash);
  const rel = record.relativePath ? slash(record.relativePath) : null;
  for (const path of paths) {
    const inside = folderRoots.filter((r) => r.path && isPathWithin(path, r.path));
    // Nested folders: the one its relative path starts from.
    const exact = rel ? inside.find((r) => slash(joinPath(r.path!, rel)) === path) : undefined;
    const root = exact ?? inside.sort((a, b) => b.path!.length - a.path!.length)[0];
    if (root) return root.id;
  }
  // The folder moved together with the board: its recorded path is stale, its name is not.
  for (const path of paths) {
    if (!rel || !path.endsWith('/' + rel)) continue;
    const name = path.slice(0, -rel.length - 1).split('/').pop();
    const named = folderRoots.filter((r) => r.name === name);
    if (named.length === 1) return named[0].id;
  }
  return null;
}

/** What a scan that did not list `path` says about it. */
function unseenVerdict(path: string, scan: ReferenceScanResult): 'gone' | 'unreadable' | 'unknown' {
  // Stopped at the file limit: everything after it (listed as skipped or not) was never looked at.
  if (scan.truncated) return 'unknown';
  // Skipped: its folder (or itself) could not be read, is a symlink now, or is too large.
  if (scan.skipped.some((p) => isPathWithin(path, p))) return 'unreadable';
  // Not every skipped entry is listed.
  return scan.skippedCount > scan.skipped.length ? 'unknown' : 'gone';
}

function mergeScans(scans: readonly ReferenceScanResult[]): ReferenceScanResult {
  return {
    files: scans.flatMap((s) => s.files),
    truncated: scans.some((s) => s.truncated),
    skippedCount: scans.reduce((n, s) => n + s.skippedCount, 0),
    skipped: scans.flatMap((s) => s.skipped),
  };
}

/** Runs `work` over `items`, at most `limit` at a time. */
async function eachLimited<T>(items: readonly T[], limit: number, work: (item: T) => Promise<unknown>): Promise<void> {
  let next = 0;
  const lane = async (): Promise<void> => {
    while (next < items.length) await work(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
}

/** Content key without Web Crypto (not every WebView offers it): two 32-bit FNV-1a lanes + length. */
function contentKey(bytes: Uint8Array): string {
  let a = 0x811c9dc5;
  let b = 0xcbf29ce4;
  for (let i = 0; i < bytes.length; i++) {
    a = Math.imul(a ^ bytes[i], 0x01000193);
    b = Math.imul(b ^ bytes[i] ^ (i & 0xff), 0x01000193);
  }
  return `fnv-${(a >>> 0).toString(16)}${(b >>> 0).toString(16)}-${bytes.length}`;
}

/** `L42` (the reader panel's form) / `line:42` (1-based), or a heading title from the outline. */
function anchorLine(anchor: string | undefined, outline: ReferenceOutlineEntry[] | undefined): number | undefined {
  if (!anchor) return undefined;
  const m = /^(?:L|line:)(\d+)$/.exec(anchor.trim());
  if (m) return Number(m[1]);
  return outline?.find((o) => o.title === anchor && o.line !== undefined)?.line;
}

function pageOfOffset(content: LoadedContent, offset: number): number | undefined {
  if (!content.pageOffsets?.length) return undefined;
  let page = 1;
  content.pageOffsets.forEach((start, index) => {
    if (start <= offset) page = index + 1;
  });
  return page;
}

function* chunksOf(content: LoadedContent): Generator<{ text: string; offset: number; page?: number }> {
  if (content.pageOffsets && content.pageTexts) {
    for (let i = 0; i < content.pageOffsets.length; i++) {
      const start = content.pageOffsets[i];
      const end = i + 1 < content.pageOffsets.length ? content.pageOffsets[i + 1] : content.text.length;
      yield { text: content.text.slice(start, end), offset: start, page: i + 1 };
    }
    return;
  }
  const size = 800;
  const text = content.text;
  for (let start = 0; start < text.length; start += size - 100) {
    yield { text: text.slice(start, start + size), offset: start };
    if (start + size >= text.length) break;
  }
}

export type { ReferenceKind, ReferenceSourceKind };
