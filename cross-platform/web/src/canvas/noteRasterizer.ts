/**
 * Pinned notes → PNG pictures for export (PDF overlay images, whole-board PNG). Notes are stored as
 * Markdown + LaTeX source only; every export rasterizes them into a temporary snapshot that is
 * never written back into the document's `images`.
 *
 * Two levels, because WebKit (macOS `WKWebView`, iPadOS) may taint a canvas that drew an SVG
 * `<foreignObject>` (and then `toDataURL` throws a `SecurityError`):
 * 1. Main path — the note's Markdown rendered to HTML + native MathML (`renderMarkdownMath`), with
 *    100% inline styles and the system font stack, wrapped in an SVG `<foreignObject>` data URL,
 *    drawn onto a 2x offscreen canvas and read back inside `try/catch`.
 * 2. Fallback — a plain Canvas 2D card (rounded, soft lavender / off-white, thin border, title bar,
 *    wrapped body; formulas kept as monospace LaTeX). `onFallback` fires once so the UI can say so.
 *
 * A collapsed note exports as its title and the first line of its text.
 */
import type { BoardImageRecord, InkEngineApi, PinnedNoteRecord } from '../wasm/contract';
import { newId } from '../model/ids';
import { renderMarkdownMath, type LatexToMathMl } from '../ui/markdownMath';

// MARK: - Card style (canvas units; the PNG is `scale` px per unit)

export const NOTE_STYLE = {
  padding: 12,
  headerHeight: 32,
  fontSize: 13,
  lineHeight: 20,
  radius: 10,
  background: '#fbfaff',
  headerBackground: '#f1edff',
  border: '#d9d0fb',
  title: '#3b2f6b',
  text: '#1f2433',
  math: '#4c3d99',
  rule: '#e4defc',
  // Single quotes: these also go into `style="…"` attributes, which a double quote would end.
  fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', 'Noto Sans CJK SC', sans-serif",
  monoFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, 'Liberation Mono', monospace",
} as const;

const DEFAULT_SCALE = 2;
/** Half-width cells per character width at `fontSize` (a CJK character takes two cells). */
const CELL_EM = 0.55;

// MARK: - Pure layout (fallback card; also the height estimate)

export type FallbackLineKind = 'text' | 'heading' | 'math' | 'rule' | 'gap';

export interface FallbackLine {
  text: string;
  kind: FallbackLineKind;
}

export interface FallbackNoteLayout {
  width: number;
  height: number;
  collapsed: boolean;
  title: string;
  lines: FallbackLine[];
  padding: number;
  headerHeight: number;
  lineHeight: number;
  fontSize: number;
}

/** Display cells of a character: wide (CJK, full-width) = 2, others = 1. */
export function charCells(ch: string): number {
  const code = ch.codePointAt(0) ?? 0;
  if (
    (code >= 0x1100 && code <= 0x115f) ||
    (code >= 0x2e80 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe30 && code <= 0xfe4f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x1f300 && code <= 0x1faff) ||
    (code >= 0x20000 && code <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

/** Breaks `text` into lines of at most `cells` display cells (prefers breaking at spaces). */
export function wrapCells(text: string, cells: number): string[] {
  const max = Math.max(4, Math.floor(cells));
  const chars = Array.from(text);
  if (chars.length === 0) return [''];
  const lines: string[] = [];
  let line: string[] = [];
  let width = 0;
  let lastSpace = -1;
  for (const ch of chars) {
    const w = charCells(ch);
    if (width + w > max && line.length > 0) {
      if (ch !== ' ' && lastSpace > 0 && lastSpace >= line.length - 16) {
        lines.push(line.slice(0, lastSpace).join('').trimEnd());
        line = line.slice(lastSpace + 1);
      } else {
        lines.push(line.join('').trimEnd());
        line = [];
      }
      width = line.reduce((sum, c) => sum + charCells(c), 0);
      lastSpace = -1;
      if (ch === ' ' && line.length === 0) continue;
    }
    if (ch === ' ') lastSpace = line.length;
    line.push(ch);
    width += w;
  }
  if (line.length) lines.push(line.join('').trimEnd());
  return lines;
}

/** Light Markdown → plain text for one line (headings / list markers / emphasis removed). */
function plainInline(text: string): string {
  return text
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/__(.+?)__/g, '$1')
    .replace(/(^|[^*])\*(?!\s)(.+?)\*(?!\*)/g, '$1$2')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
}

/** Markdown source → logical lines (before wrapping). */
export function markdownToFallbackLines(markdown: string): FallbackLine[] {
  const out: FallbackLine[] = [];
  const source = markdown.replace(/\r\n?/g, '\n').split('\n');
  let inMath = false;
  let inCode = false;
  for (const raw of source) {
    const line = raw.trimEnd();
    const trimmed = line.trim();
    if (inMath) {
      const end = trimmed.indexOf('$$');
      if (end >= 0) {
        const before = trimmed.slice(0, end).trim();
        if (before) out.push({ text: before, kind: 'math' });
        inMath = false;
      } else if (trimmed) {
        out.push({ text: trimmed, kind: 'math' });
      }
      continue;
    }
    if (trimmed.startsWith('```')) {
      inCode = !inCode;
      continue;
    }
    if (inCode) {
      out.push({ text: line, kind: 'math' });
      continue;
    }
    if (trimmed.startsWith('$$') || trimmed.startsWith('\\[')) {
      const open = trimmed.startsWith('$$') ? '$$' : '\\[';
      const close = open === '$$' ? '$$' : '\\]';
      const rest = trimmed.slice(2);
      const end = rest.indexOf(close);
      if (end >= 0) {
        const body = rest.slice(0, end).trim();
        if (body) out.push({ text: body, kind: 'math' });
      } else {
        if (rest.trim()) out.push({ text: rest.trim(), kind: 'math' });
        inMath = open === '$$';
      }
      continue;
    }
    if (!trimmed) {
      if (out.length && out[out.length - 1].kind !== 'gap') out.push({ text: '', kind: 'gap' });
      continue;
    }
    if (/^([-*_])\1{2,}$/.test(trimmed)) {
      out.push({ text: '', kind: 'rule' });
      continue;
    }
    const heading = /^#{1,6}\s+(.*)$/.exec(trimmed);
    if (heading) {
      out.push({ text: plainInline(heading[1]), kind: 'heading' });
      continue;
    }
    const bullet = /^(\s*)[-*+]\s+(.*)$/.exec(line);
    if (bullet) {
      out.push({ text: `${'  '.repeat(Math.min(3, Math.floor(bullet[1].length / 2)))}• ${plainInline(bullet[2])}`, kind: 'text' });
      continue;
    }
    out.push({ text: plainInline(trimmed), kind: 'text' });
  }
  while (out.length && out[out.length - 1].kind === 'gap') out.pop();
  return out;
}

function truncateCells(text: string, cells: number): string {
  let width = 0;
  const kept: string[] = [];
  const chars = Array.from(text);
  for (const ch of chars) {
    const w = charCells(ch);
    if (width + w > cells - 1) {
      return kept.join('').trimEnd() + '…';
    }
    kept.push(ch);
    width += w;
  }
  return text;
}

/** First line of a note's text (collapsed cards and summaries). */
export function noteSummary(markdown: string): string {
  const first = markdownToFallbackLines(markdown).find((l) => l.kind !== 'gap' && l.kind !== 'rule' && l.text.trim());
  return first ? first.text.trim() : '';
}

/**
 * Card layout of the Canvas 2D fallback — pure, so Node tests cover it. `maxCharsPerLine` is the
 * line budget in half-width cells (a CJK character takes two); default: what fits the width.
 * Collapsed: the title bar and one summary line.
 */
export function measureFallbackNoteLayout(note: PinnedNoteRecord, maxCharsPerLine?: number): FallbackNoteLayout {
  const { padding, headerHeight, lineHeight, fontSize } = NOTE_STYLE;
  const width = Math.max(80, note.width);
  const cells = Math.max(8, Math.floor(maxCharsPerLine ?? (width - 2 * padding) / (fontSize * CELL_EM)));
  const title = truncateCells((note.title.trim() || 'AI 便签').replace(/\s+/g, ' '), cells - 2);
  let lines: FallbackLine[];
  if (note.collapsed) {
    const summary = noteSummary(note.markdown);
    lines = summary ? [{ text: truncateCells(summary, cells), kind: 'text' }] : [];
  } else {
    lines = [];
    for (const line of markdownToFallbackLines(note.markdown)) {
      if (line.kind === 'gap' || line.kind === 'rule') {
        lines.push(line);
        continue;
      }
      for (const part of wrapCells(line.text, cells)) lines.push({ text: part, kind: line.kind });
    }
  }
  const bodyHeight = lines.reduce((sum, l) => sum + (l.kind === 'gap' ? lineHeight / 2 : lineHeight), 0);
  const height = headerHeight + (lines.length ? padding + bodyHeight + padding : padding / 2);
  return { width, height: Math.ceil(height), collapsed: note.collapsed, title, lines, padding, headerHeight, lineHeight, fontSize };
}

// MARK: - Canvas plumbing

interface Ctx2DLike {
  fillStyle: string | CanvasGradient | CanvasPattern;
  strokeStyle: string | CanvasGradient | CanvasPattern;
  lineWidth: number;
  font: string;
  textBaseline: CanvasTextBaseline;
  setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void;
  beginPath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  arcTo(x1: number, y1: number, x2: number, y2: number, r: number): void;
  closePath(): void;
  fill(): void;
  stroke(): void;
  save(): void;
  restore(): void;
  clip(): void;
  fillRect(x: number, y: number, w: number, h: number): void;
  fillText(text: string, x: number, y: number): void;
  drawImage(image: CanvasImageSource, dx: number, dy: number, dw: number, dh: number): void;
}

/** The part of a canvas the rasterizer uses (`HTMLCanvasElement`, or a test double). */
export interface CanvasLike {
  width: number;
  height: number;
  getContext(kind: '2d'): Ctx2DLike | null;
  toDataURL(type?: string): string;
}

export interface RasterizeNotesOptions {
  /** Pixels per canvas unit (default 2). */
  scale?: number;
  /** Called once when at least one note used the Canvas 2D fallback. */
  onFallback?: () => void;
  /** Canvas factory (tests); `document.createElement('canvas')` by default. */
  createCanvas?: (width: number, height: number) => CanvasLike | null;
  /** Skip the SVG path (tests, or a WebKit known to taint). */
  forceFallback?: boolean;
}

function defaultCanvas(width: number, height: number): CanvasLike | null {
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas as unknown as CanvasLike;
}

/** `data:image/png;base64,…` → base64; throws on a tainted canvas (WebKit `SecurityError`). */
function readPng(canvas: CanvasLike): string {
  const url = canvas.toDataURL('image/png');
  const comma = url.indexOf(',');
  if (!url.startsWith('data:image/png') || comma < 0) throw new Error('canvas did not produce a PNG');
  const base64 = url.slice(comma + 1);
  if (!base64) throw new Error('empty PNG');
  return base64;
}

function roundedRect(ctx: Ctx2DLike, x: number, y: number, w: number, h: number, r: number): void {
  const radius = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.arcTo(x + w, y, x + w, y + radius, radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.arcTo(x + w, y + h, x + w - radius, y + h, radius);
  ctx.lineTo(x + radius, y + h);
  ctx.arcTo(x, y + h, x, y + h - radius, radius);
  ctx.lineTo(x, y + radius);
  ctx.arcTo(x, y, x + radius, y, radius);
  ctx.closePath();
}

/** The Canvas 2D card (fallback). */
export function drawFallbackNote(ctx: Ctx2DLike, layout: FallbackNoteLayout, scale: number): void {
  const s = NOTE_STYLE;
  const { width, height } = layout;
  ctx.setTransform(scale, 0, 0, scale, 0, 0);
  // Card.
  roundedRect(ctx, 0.5, 0.5, width - 1, height - 1, s.radius);
  ctx.fillStyle = s.background;
  ctx.fill();
  ctx.save();
  roundedRect(ctx, 0.5, 0.5, width - 1, height - 1, s.radius);
  ctx.clip();
  ctx.fillStyle = s.headerBackground;
  ctx.fillRect(0, 0, width, layout.headerHeight);
  ctx.restore();
  roundedRect(ctx, 0.5, 0.5, width - 1, height - 1, s.radius);
  ctx.strokeStyle = s.border;
  ctx.lineWidth = 1;
  ctx.stroke();
  // Title.
  ctx.textBaseline = 'middle';
  ctx.fillStyle = s.title;
  ctx.font = `600 ${s.fontSize}px ${s.fontFamily}`;
  ctx.fillText(`✦ ${layout.title}`, layout.padding, layout.headerHeight / 2);
  // Body.
  ctx.textBaseline = 'alphabetic';
  let y = layout.headerHeight + layout.padding;
  for (const line of layout.lines) {
    if (line.kind === 'gap') {
      y += layout.lineHeight / 2;
      continue;
    }
    if (line.kind === 'rule') {
      ctx.fillStyle = s.rule;
      ctx.fillRect(layout.padding, y + layout.lineHeight / 2, width - 2 * layout.padding, 1);
      y += layout.lineHeight;
      continue;
    }
    const baseline = y + layout.lineHeight * 0.72;
    if (line.kind === 'math') {
      ctx.font = `${s.fontSize - 1}px ${s.monoFamily}`;
      ctx.fillStyle = s.math;
    } else if (line.kind === 'heading') {
      ctx.font = `600 ${s.fontSize}px ${s.fontFamily}`;
      ctx.fillStyle = s.title;
    } else {
      ctx.font = `${s.fontSize}px ${s.fontFamily}`;
      ctx.fillStyle = s.text;
    }
    ctx.fillText(line.text, layout.padding, baseline);
    y += layout.lineHeight;
  }
}

function rasterizeFallback(note: PinnedNoteRecord, scale: number, createCanvas: RasterizeNotesOptions['createCanvas']): { base64: string; height: number } | null {
  const layout = measureFallbackNoteLayout(note);
  const canvas = (createCanvas ?? defaultCanvas)(Math.ceil(layout.width * scale), Math.ceil(layout.height * scale));
  if (!canvas) return null;
  canvas.width = Math.ceil(layout.width * scale);
  canvas.height = Math.ceil(layout.height * scale);
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  drawFallbackNote(ctx, layout, scale);
  try {
    return { base64: readPng(canvas), height: layout.height };
  } catch {
    return null;
  }
}

// MARK: - Main path (SVG foreignObject)

const escapeHtml = (text: string): string =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Inline styles for the elements `renderMarkdownMath` emits (no stylesheet reaches an SVG image). */
const ELEMENT_STYLES: Record<string, string> = {
  p: 'margin:0 0 8px 0;',
  h1: 'font-size:15px;font-weight:600;margin:4px 0 6px 0;',
  h2: 'font-size:14px;font-weight:600;margin:4px 0 6px 0;',
  h3: 'font-size:13px;font-weight:600;margin:4px 0 6px 0;',
  h4: 'font-size:13px;font-weight:600;margin:4px 0 6px 0;',
  ul: 'margin:0 0 8px 0;padding-left:18px;',
  ol: 'margin:0 0 8px 0;padding-left:20px;',
  li: 'margin:0 0 2px 0;',
  hr: `border:none;border-top:1px solid ${NOTE_STYLE.rule};margin:8px 0;`,
  pre: `margin:0 0 8px 0;padding:6px 8px;background:#f4f2fb;border-radius:6px;white-space:pre-wrap;font-family:${NOTE_STYLE.monoFamily};font-size:12px;`,
  code: `font-family:${NOTE_STYLE.monoFamily};font-size:12px;`,
  blockquote: 'margin:0 0 8px 0;padding-left:8px;border-left:3px solid #e4defc;color:#4b5563;',
  table: 'border-collapse:collapse;margin:0 0 8px 0;',
  th: 'border:1px solid #e4defc;padding:2px 6px;',
  td: 'border:1px solid #e4defc;padding:2px 6px;',
  a: 'color:#5b45c9;text-decoration:none;',
};

function inlineStyles(root: Element): void {
  for (const [tag, style] of Object.entries(ELEMENT_STYLES)) {
    root.querySelectorAll(tag).forEach((el) => el.setAttribute('style', style + (el.getAttribute('style') ?? '')));
  }
  root.querySelectorAll('math[display="block"]').forEach((el) => el.setAttribute('style', 'display:block;margin:6px 0;'));
}

/** One stable `latexToMathMl` per engine (`renderMarkdownMath` caches its parser per function). */
const mathFns = new WeakMap<object, LatexToMathMl>();
function mathFor(engine: Pick<InkEngineApi, 'latexToMathMl'>): LatexToMathMl {
  let fn = mathFns.get(engine);
  if (!fn) {
    fn = (latex, display) => engine.latexToMathMl(latex, display);
    mathFns.set(engine, fn);
  }
  return fn;
}

/** Control characters no XML document may contain (one of them would make the whole SVG unreadable). */
// eslint-disable-next-line no-control-regex
const XML_FORBIDDEN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g;

/** The note card as HTML; its own tags and attributes are also valid XML. */
export function cardHtml(note: PinnedNoteRecord, engine: Pick<InkEngineApi, 'latexToMathMl'>): string {
  const s = NOTE_STYLE;
  const markdown = note.markdown.replace(XML_FORBIDDEN, '');
  const title = escapeHtml((note.title.replace(XML_FORBIDDEN, '').trim() || 'AI 便签').replace(/\s+/g, ' '));
  const body = note.collapsed
    ? `<p style="margin:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(noteSummary(markdown))}</p>`
    : renderMarkdownMath(markdown, mathFor(engine));
  return (
    `<div style="box-sizing:border-box;width:${note.width}px;background:${s.background};border:1px solid ${s.border};border-radius:${s.radius}px;overflow:hidden;font-family:${s.fontFamily};color:${s.text};font-size:${s.fontSize}px;line-height:1.55;">` +
    `<div style="box-sizing:border-box;height:${s.headerHeight}px;line-height:${s.headerHeight}px;padding:0 ${s.padding}px;background:${s.headerBackground};color:${s.title};font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">✦ ${title}</div>` +
    `<div data-note-body="" style="box-sizing:border-box;padding:${s.padding}px;word-break:break-word;">${body}</div>` +
    `</div>`
  );
}

/** The SVG picture of a serialized (XHTML) card. */
export function cardSvg(xhtml: string, width: number, height: number): string {
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">` +
    `<foreignObject x="0" y="0" width="${width}" height="${height}">${xhtml}</foreignObject></svg>`
  );
}

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('SVG note image failed to load'));
    img.src = url;
  });
}

async function rasterizeSvg(
  note: PinnedNoteRecord,
  engine: Pick<InkEngineApi, 'latexToMathMl'>,
  scale: number,
  createCanvas: RasterizeNotesOptions['createCanvas'],
): Promise<{ base64: string; height: number }> {
  if (typeof document === 'undefined' || typeof Image === 'undefined' || typeof XMLSerializer === 'undefined') throw new Error('no DOM');
  // Build and measure the card in the live document (off screen), then serialize as XHTML.
  const host = document.createElement('div');
  host.setAttribute('style', 'position:fixed;left:-100000px;top:0;visibility:hidden;pointer-events:none;');
  host.innerHTML = cardHtml(note, engine);
  const card = host.firstElementChild as HTMLElement | null;
  if (!card) throw new Error('note card missing');
  inlineStyles(card);
  document.body.appendChild(host);
  let height: number;
  try {
    height = Math.ceil(card.getBoundingClientRect().height || card.offsetHeight || 0);
  } finally {
    host.remove();
  }
  if (!(height > 0)) height = measureFallbackNoteLayout(note).height;
  card.setAttribute('xmlns', 'http://www.w3.org/1999/xhtml');
  const xhtml = new XMLSerializer().serializeToString(card);
  const width = Math.ceil(note.width);
  const image = await loadImage('data:image/svg+xml;charset=utf-8,' + encodeURIComponent(cardSvg(xhtml, width, height)));
  const canvas = (createCanvas ?? defaultCanvas)(Math.ceil(width * scale), Math.ceil(height * scale));
  const ctx = canvas?.getContext('2d');
  if (!canvas || !ctx) throw new Error('no canvas');
  ctx.setTransform(scale, 0, 0, scale, 0, 0);
  ctx.drawImage(image, 0, 0, width, height);
  // WebKit: a tainted canvas throws here — the caller falls back to the Canvas 2D card.
  return { base64: readPng(canvas), height };
}

// MARK: - Entry point

/**
 * Every note as a picture at its place on the canvas (`frame` in canvas units, PNG at `scale` px
 * per unit), in note order — ready for `PdfExportOptions.overlayImages` or the PNG export. A note
 * that cannot be drawn at all (no canvas) is left out.
 */
export async function rasterizePinnedNotes(
  notes: readonly PinnedNoteRecord[],
  engine: Pick<InkEngineApi, 'latexToMathMl'>,
  options: RasterizeNotesOptions = {},
): Promise<BoardImageRecord[]> {
  const scale = Math.max(1, options.scale ?? DEFAULT_SCALE);
  const out: BoardImageRecord[] = [];
  let fellBack = false;
  for (const note of notes) {
    if (!(note.width > 0) || !Number.isFinite(note.x) || !Number.isFinite(note.y)) continue;
    let result: { base64: string; height: number } | null = null;
    if (!options.forceFallback) {
      try {
        result = await rasterizeSvg(note, engine, scale, options.createCanvas);
      } catch {
        result = null;
      }
    }
    if (!result) {
      result = rasterizeFallback(note, scale, options.createCanvas);
      if (result) fellBack = true;
    }
    if (!result) continue;
    out.push({ id: newId(), frame: { x: note.x, y: note.y, width: note.width, height: result.height }, dataBase64: result.base64 });
  }
  if (fellBack) options.onFallback?.();
  return out;
}
