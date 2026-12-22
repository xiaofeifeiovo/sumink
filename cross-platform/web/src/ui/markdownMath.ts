/**
 * Safe Markdown + native MathML rendering for reference documents (`.md`), Ask answers and pinned
 * notes. `markdown-it` runs with raw HTML disabled (`html: false`), links are limited to
 * `http(s):` / `mailto:` / in-page anchors and open in a new window, and math is recognised by
 * custom rules and handed to the WASM engine's `latexToMathMl` (zero-dependency MathML).
 *
 * Math delimiters: `$…$`, `$$…$$`, `\(…\)`, `\[…\]`. `\$` is a literal dollar. Code spans and
 * code blocks are tokenized by markdown-it's own rules first, so `$x$` inside them stays verbatim.
 * Inline `$` follows the Pandoc rule (no space after the opening `$`, no space before the closing
 * `$`, and no digit right after it), so prices like `$5 and $10` are left alone.
 */
import MarkdownIt, { type MarkdownIt as MarkdownItInstance } from 'markdown-it';

/** `engine.latexToMathMl`: one formula → `<math>…</math>`. */
export type LatexToMathMl = (latex: string, display: boolean) => string;
/** `engine.renderLatexHtml`: prose escaped, `$…$` / `$$…$$` / `\(…\)` / `\[…\]` as MathML, `\n` → `<br>`. */
export type RenderLatexHtml = (text: string) => string;

export interface MarkdownOutlineEntry {
  title: string;
  /** 1-based source line of the heading. */
  line: number;
  level: number;
}

// Local structural types (markdown-it's own typings are not needed for the rule bodies).
interface MdToken {
  type: string;
  tag: string;
  content: string;
  markup: string;
  block: boolean;
  map: [number, number] | null;
  children: MdToken[] | null;
  attrSet(name: string, value: string): void;
  attrGet(name: string): string | null;
}
interface InlineState {
  src: string;
  pos: number;
  posMax: number;
  push(type: string, tag: string, nesting: number): MdToken;
}
interface BlockState {
  src: string;
  bMarks: number[];
  eMarks: number[];
  tShift: number[];
  sCount: number[];
  blkIndent: number;
  line: number;
  push(type: string, tag: string, nesting: number): MdToken;
}

const escapeHtml = (text: string): string =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const isSpace = (ch: string | undefined): boolean => ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
const isDigit = (ch: string | undefined): boolean => ch !== undefined && ch >= '0' && ch <= '9';

/** Index of the first unescaped `needle` at or after `from` (backslash pairs skipped), or -1. */
function findClosing(src: string, from: number, end: number, needle: string): number {
  let i = from;
  while (i < end) {
    const ch = src[i];
    if (ch === '\\') {
      if (src.startsWith(needle, i)) return i;
      i += 2;
      continue;
    }
    if (src.startsWith(needle, i)) return i;
    i += 1;
  }
  return -1;
}

// MARK: - Inline math

/** `$…$` and `$$…$$` (registered after `backticks`, so code spans are consumed first). */
function mathInlineDollar(state: InlineState, silent: boolean): boolean {
  const { src, pos, posMax } = state;
  if (src[pos] !== '$') return false;
  const display = src[pos + 1] === '$';
  const start = pos + (display ? 2 : 1);
  if (start >= posMax) return false;

  if (display) {
    const close = findClosing(src, start, posMax, '$$');
    if (close < 0 || close === start) return false;
    if (!silent) {
      const token = state.push('math_inline_display', 'math', 0);
      token.markup = '$$';
      token.content = src.slice(start, close).trim();
    }
    state.pos = close + 2;
    return true;
  }

  // Pandoc rule for a single `$`: no whitespace right after the opener.
  if (isSpace(src[start])) return false;
  let i = start;
  while (i < posMax) {
    const ch = src[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '$') {
      // A valid closer: not preceded by whitespace, not followed by a digit (prices).
      if (!isSpace(src[i - 1]) && !isDigit(src[i + 1])) break;
      // `$5 and $10`: a `$` that cannot close never pairs with a later one.
      return false;
    }
    i += 1;
  }
  if (i >= posMax || i === start) return false;
  if (!silent) {
    const token = state.push('math_inline', 'math', 0);
    token.markup = '$';
    token.content = src.slice(start, i);
  }
  state.pos = i + 1;
  return true;
}

/**
 * `\(…\)` and `\[…\]` inside a paragraph. Registered before `escape` (which would otherwise turn
 * `\(` into a literal `(`); it only fires on a backslash, so code spans are unaffected.
 */
function mathInlineBracket(state: InlineState, silent: boolean): boolean {
  const { src, pos, posMax } = state;
  if (src[pos] !== '\\') return false;
  const open = src[pos + 1];
  if (open !== '(' && open !== '[') return false;
  const closer = open === '(' ? '\\)' : '\\]';
  const start = pos + 2;
  const close = findClosing(src, start, posMax, closer);
  if (close < 0 || close === start) return false;
  if (!silent) {
    const token = state.push(open === '(' ? 'math_inline' : 'math_inline_display', 'math', 0);
    token.markup = open === '(' ? '\\(' : '\\[';
    token.content = src.slice(start, close).trim();
  }
  state.pos = close + 2;
  return true;
}

// MARK: - Block math

/** `$$ … $$` / `\[ … \]` starting a line (possibly spanning lines). Registered after `fence`. */
function mathBlock(state: BlockState, startLine: number, endLine: number, silent: boolean): boolean {
  let pos = state.bMarks[startLine] + state.tShift[startLine];
  let max = state.eMarks[startLine];
  // Indented code wins (4+ spaces).
  if (state.sCount[startLine] - state.blkIndent >= 4) return false;
  const line = state.src.slice(pos, max);
  let opener: string;
  let closer: string;
  if (line.startsWith('$$')) {
    opener = '$$';
    closer = '$$';
  } else if (line.startsWith('\\[')) {
    opener = '\\[';
    closer = '\\]';
  } else return false;

  pos += opener.length;
  const firstLine = state.src.slice(pos, max);
  let content = '';
  let nextLine = startLine;
  let found = false;

  // One-liner: `$$ x $$` (the closer must end the line).
  const trimmedFirst = firstLine.trimEnd();
  if (trimmedFirst.endsWith(closer) && trimmedFirst.length >= closer.length) {
    const inner = trimmedFirst.slice(0, trimmedFirst.length - closer.length);
    if (findClosing(inner, 0, inner.length, closer) < 0) {
      content = inner;
      found = true;
    }
  }

  // `$$a$$ and more text` is a paragraph with inline display math, not a block.
  if (!found && findClosing(firstLine, 0, firstLine.length, closer) >= 0) return false;

  if (!found) {
    // Multi-line: stop at the line whose trimmed text ends with the closer.
    const lines: string[] = [firstLine];
    for (nextLine = startLine + 1; nextLine < endLine; nextLine++) {
      pos = state.bMarks[nextLine] + state.tShift[nextLine];
      max = state.eMarks[nextLine];
      // A less-indented line ends a list / blockquote container.
      if (pos < max && state.sCount[nextLine] < state.blkIndent) break;
      const text = state.src.slice(pos, max).trimEnd();
      if (text.endsWith(closer)) {
        lines.push(text.slice(0, text.length - closer.length));
        found = true;
        break;
      }
      lines.push(state.src.slice(pos, max));
    }
    if (!found) return false;
    content = lines.join('\n');
  }

  if (silent) return true;
  state.line = nextLine + 1;
  const token = state.push('math_block', 'math', 0);
  token.block = true;
  token.content = content.trim();
  token.markup = opener;
  token.map = [startLine, state.line];
  return true;
}

// MARK: - Factory

const LINE_TAGGED = new Set(['heading_open', 'paragraph_open', 'list_item_open', 'blockquote_open', 'table_open', 'fence', 'code_block']);
const SAFE_LINK_RE = /^(https?:|mailto:|#)/i;
const INLINE_IMAGE_RE = /^data:image\/(png|jpe?g|gif|webp);/i;

function createMarkdown(latexToMathMl: LatexToMathMl): MarkdownItInstance {
  const md = new MarkdownIt({ html: false, linkify: true, breaks: false });
  const anyMd = md as unknown as {
    inline: { ruler: { after(a: string, n: string, fn: unknown): void; before(a: string, n: string, fn: unknown): void } };
    block: { ruler: { after(a: string, n: string, fn: unknown, o?: unknown): void } };
    core: { ruler: { push(n: string, fn: unknown): void } };
    renderer: { rules: Record<string, unknown>; renderToken(tokens: MdToken[], idx: number, options: unknown): string };
    validateLink(url: string): boolean;
  };

  anyMd.inline.ruler.after('backticks', 'math_inline_dollar', mathInlineDollar);
  anyMd.inline.ruler.before('escape', 'math_inline_bracket', mathInlineBracket);
  anyMd.block.ruler.after('fence', 'math_block', mathBlock, { alt: ['paragraph', 'reference', 'blockquote', 'list'] });

  // Links: http(s) / mailto / anchors only; images: also inline raster data URLs (see `image` below).
  anyMd.validateLink = (url: string) => {
    const u = url.trim();
    if (!u) return false;
    if (/^data:/i.test(u)) return INLINE_IMAGE_RE.test(u);
    if (/^[a-z][a-z0-9+.-]*:/i.test(u)) return SAFE_LINK_RE.test(u);
    // Relative paths would navigate the app's own webview: allow only in-page anchors.
    return u.startsWith('#');
  };

  // `data-line` (1-based) on block tokens, so readers can scroll to an outline entry / anchor.
  anyMd.core.ruler.push('sumink_data_line', (state: { tokens: MdToken[] }) => {
    for (const token of state.tokens) {
      if (token.map && LINE_TAGGED.has(token.type)) {
        token.attrSet('data-line', String(token.map[0] + 1));
      }
    }
  });

  const render = (latex: string, display: boolean): string => {
    try {
      return latexToMathMl(latex, display);
    } catch {
      return `<code class="md-math-error">${escapeHtml(latex)}</code>`;
    }
  };
  const rules = anyMd.renderer.rules;
  rules.math_inline = (tokens: MdToken[], idx: number) => render(tokens[idx].content, false);
  rules.math_inline_display = (tokens: MdToken[], idx: number) => `<span class="md-math-display">${render(tokens[idx].content, true)}</span>`;
  rules.math_block = (tokens: MdToken[], idx: number) => {
    const t = tokens[idx];
    const line = t.map ? ` data-line="${t.map[0] + 1}"` : '';
    return `<div class="md-math-block"${line}>${render(t.content, true)}</div>\n`;
  };
  // Only inline images are shown. A remote one is a plain link: loading it by itself would tell its
  // server that (and, through the URL, what) the user is reading — the text comes from an AI answer
  // or a document, either of which may be steered by someone else.
  const inlineImage = rules.image as (tokens: MdToken[], idx: number, options: unknown, env: unknown, self: unknown) => string;
  rules.image = (tokens: MdToken[], idx: number, options: unknown, env: unknown, self: unknown) => {
    const token = tokens[idx];
    const src = token.attrGet('src') ?? '';
    if (INLINE_IMAGE_RE.test(src.trim())) return inlineImage(tokens, idx, options, env, self);
    const label = escapeHtml(`🖼 ${token.content.trim() || src}`);
    // Inside `[![…](…)](…)` the surrounding link stays the only one.
    const linked = tokens.slice(0, idx).reduce((depth, t) => depth + (t.type === 'link_open' ? 1 : t.type === 'link_close' ? -1 : 0), 0) > 0;
    return linked ? label : `<a href="${escapeHtml(src)}" target="_blank" rel="noopener noreferrer">${label}</a>`;
  };
  rules.link_open = (tokens: MdToken[], idx: number, options: unknown) => {
    const token = tokens[idx];
    const href = token.attrGet('href') ?? '';
    if (!href.startsWith('#')) {
      token.attrSet('target', '_blank');
      token.attrSet('rel', 'noopener noreferrer');
    }
    return anyMd.renderer.renderToken(tokens, idx, options);
  };
  return md;
}

const cache = new WeakMap<LatexToMathMl, MarkdownItInstance>();
let outlineParser: MarkdownItInstance | null = null;

function markdownFor(latexToMathMl: LatexToMathMl): MarkdownItInstance {
  let md = cache.get(latexToMathMl);
  if (!md) {
    md = createMarkdown(latexToMathMl);
    cache.set(latexToMathMl, md);
  }
  return md;
}

/** Markdown (no raw HTML) → HTML with native MathML formulas. */
export function renderMarkdownMath(md: string, latexToMathMl: LatexToMathMl): string {
  return markdownFor(latexToMathMl).render(md.replace(/\r\n?/g, '\n'));
}

/**
 * Plain text (`.txt` / `.tex`) → HTML: paragraphs (blank-line separated) keep their line breaks,
 * no Markdown syntax is interpreted, only math delimiters become MathML (`renderLatexHtml`
 * escapes everything else). A `$$ … $$` spanning a blank line stays in one paragraph.
 */
export function renderPlainTextWithMath(text: string, renderLatexHtml: RenderLatexHtml): string {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const paragraphs: Array<{ line: number; text: string }> = [];
  let current: string[] = [];
  let startLine = 1;
  let openDisplay = false;
  const countDisplay = (line: string) => (line.replace(/\\\$/g, '').match(/\$\$/g) ?? []).length;
  lines.forEach((line, index) => {
    if (!line.trim() && !openDisplay) {
      if (current.length) paragraphs.push({ line: startLine, text: current.join('\n') });
      current = [];
      return;
    }
    if (!current.length) startLine = index + 1;
    current.push(line);
    if (countDisplay(line) % 2 === 1) openDisplay = !openDisplay;
  });
  if (current.length) paragraphs.push({ line: startLine, text: current.join('\n') });
  return paragraphs.map((p) => `<p class="txt-para" data-line="${p.line}">${renderLatexHtml(p.text)}</p>`).join('\n');
}

function inlineTitle(token: MdToken | undefined): string {
  if (!token) return '';
  if (!token.children) return token.content.trim();
  let out = '';
  for (const child of token.children) {
    if (child.type === 'text' || child.type === 'code_inline') out += child.content;
    else if (child.type === 'math_inline') out += `$${child.content}$`;
    else if (child.type === 'math_inline_display') out += `$$${child.content}$$`;
    else if (child.type === 'softbreak' || child.type === 'hardbreak') out += ' ';
  }
  return out.replace(/\s+/g, ' ').trim();
}

/** Headings (ATX and setext) with 1-based lines; `#` lines inside code blocks are not headings. */
export function extractMarkdownOutline(md: string): MarkdownOutlineEntry[] {
  outlineParser ??= createMarkdown(() => '');
  const tokens = outlineParser.parse(md.replace(/\r\n?/g, '\n'), {}) as unknown as MdToken[];
  const outline: MarkdownOutlineEntry[] = [];
  tokens.forEach((token, index) => {
    if (token.type !== 'heading_open' || !token.map) return;
    const level = Number(token.tag.slice(1)) || 1;
    const title = inlineTitle(tokens[index + 1]);
    if (title) outline.push({ title, line: token.map[0] + 1, level });
  });
  return outline;
}
