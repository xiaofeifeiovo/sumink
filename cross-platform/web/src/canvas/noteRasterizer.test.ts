import { describe, expect, it, vi } from 'vitest';
import type { PinnedNoteRecord } from '../wasm/contract';
import { notesForExport } from './exportPng';
import { createFallbackEngine } from '../wasm/fallbackEngine';
import {
  NOTE_STYLE,
  cardHtml,
  cardSvg,
  charCells,
  markdownToFallbackLines,
  measureFallbackNoteLayout,
  noteSummary,
  rasterizePinnedNotes,
  wrapCells,
  type CanvasLike,
} from './noteRasterizer';

function note(patch: Partial<PinnedNoteRecord> = {}): PinnedNoteRecord {
  return {
    id: 'note-1',
    x: 100,
    y: 40,
    width: 320,
    title: '积分怎么算',
    markdown: '先换元：\n\n$$\\int_0^1 x^2\\,dx = \\frac13$$\n\n---\n\n## 结论\n\n- 答案是 **1/3**',
    collapsed: false,
    createdAt: 1,
    updatedAt: 1,
    ...patch,
  };
}

/** A canvas double: records every 2D call; `toDataURL` returns a fixed PNG (or throws). */
function fakeCanvasFactory(options: { taint?: boolean } = {}) {
  const created: { width: number; height: number; calls: string[] }[] = [];
  const createCanvas = (width: number, height: number): CanvasLike => {
    const record = { width, height, calls: [] as string[] };
    created.push(record);
    const ctx = new Proxy(
      {},
      {
        get: (_target, prop) => (...args: unknown[]) => {
          record.calls.push(`${String(prop)}(${args.length ? String(args[0]) : ''})`);
        },
        set: () => true,
      },
    );
    return {
      get width() {
        return record.width;
      },
      set width(v: number) {
        record.width = v;
      },
      get height() {
        return record.height;
      },
      set height(v: number) {
        record.height = v;
      },
      getContext: () => ctx as never,
      toDataURL: () => {
        if (options.taint) throw new Error('SecurityError');
        return 'data:image/png;base64,iVBORw0KGgo=';
      },
    };
  };
  return { created, createCanvas };
}

describe('noteRasterizer: pure fallback layout', () => {
  it('counts CJK characters as two cells and wraps by display width', () => {
    expect(charCells('a')).toBe(1);
    expect(charCells('积')).toBe(2);
    expect(charCells('，')).toBe(2);
    const lines = wrapCells('积分积分积分积分', 8);
    expect(lines).toEqual(['积分积分', '积分积分']);
    expect(wrapCells('alpha beta gamma', 11)).toEqual(['alpha beta', 'gamma']);
    expect(wrapCells('', 10)).toEqual(['']);
  });

  it('turns Markdown into typed lines (math kept as LaTeX source, rules, headings, bullets)', () => {
    const lines = markdownToFallbackLines(note().markdown);
    expect(lines).toEqual([
      { text: '先换元：', kind: 'text' },
      { text: '', kind: 'gap' },
      { text: '\\int_0^1 x^2\\,dx = \\frac13', kind: 'math' },
      { text: '', kind: 'gap' },
      { text: '', kind: 'rule' },
      { text: '', kind: 'gap' },
      { text: '结论', kind: 'heading' },
      { text: '', kind: 'gap' },
      { text: '• 答案是 1/3', kind: 'text' },
    ]);
    expect(markdownToFallbackLines('$$\na+b\n$$')).toEqual([{ text: 'a+b', kind: 'math' }]);
    expect(noteSummary('\n\n---\n**第一行**\n第二行')).toBe('第一行');
  });

  it('measures an expanded card taller than its collapsed form', () => {
    const expanded = measureFallbackNoteLayout(note());
    const collapsed = measureFallbackNoteLayout(note({ collapsed: true }));
    expect(expanded.width).toBe(320);
    expect(collapsed.collapsed).toBe(true);
    expect(collapsed.lines).toEqual([{ text: '先换元：', kind: 'text' }]);
    expect(collapsed.height).toBe(NOTE_STYLE.headerHeight + 2 * NOTE_STYLE.padding + NOTE_STYLE.lineHeight);
    expect(expanded.height).toBeGreaterThan(collapsed.height);
    expect(expanded.title).toBe('积分怎么算');
  });

  it('wraps long lines at the given cell budget and truncates long titles', () => {
    const layout = measureFallbackNoteLayout(note({ markdown: '一二三四五六七八九十', title: '很长很长很长很长很长的标题' }), 10);
    expect(layout.lines.map((l) => l.text)).toEqual(['一二三四五', '六七八九十']);
    expect(layout.title.endsWith('…')).toBe(true);
    const empty = measureFallbackNoteLayout(note({ markdown: '', title: '  ' }));
    expect(empty.title).toBe('AI 便签');
    expect(empty.lines).toEqual([]);
    expect(empty.height).toBe(NOTE_STYLE.headerHeight + NOTE_STYLE.padding / 2);
  });
});

describe('noteRasterizer: rasterizePinnedNotes', () => {
  const engine = { latexToMathMl: (latex: string) => `<math><mi>${latex}</mi></math>` };

  it('draws Canvas 2D cards at the notes’ places and reports the fallback once', async () => {
    const { created, createCanvas } = fakeCanvasFactory();
    const onFallback = vi.fn();
    const notes = [note(), note({ id: 'note-2', x: 500, y: 10, width: 240, collapsed: true })];
    const images = await rasterizePinnedNotes(notes, engine, { forceFallback: true, createCanvas, onFallback, scale: 2 });
    expect(images).toHaveLength(2);
    expect(onFallback).toHaveBeenCalledTimes(1);
    expect(new Set(images.map((i) => i.id)).size).toBe(2);
    for (const image of images) {
      expect(image.id).toMatch(/^[0-9a-f-]{36}$/i);
      expect(image.dataBase64).toBe('iVBORw0KGgo=');
    }
    expect(images[0].frame).toEqual({ x: 100, y: 40, width: 320, height: measureFallbackNoteLayout(notes[0]).height });
    expect(images[1].frame).toEqual({ x: 500, y: 10, width: 240, height: measureFallbackNoteLayout(notes[1]).height });
    // 2 px per canvas unit.
    expect(created[0].width).toBe(640);
    expect(created[0].height).toBe(Math.ceil(images[0].frame.height * 2));
    expect(created[0].calls.some((c) => c.startsWith('fillText(✦ 积分怎么算'))).toBe(true);
  });

  it('falls back to the Canvas 2D card when the SVG path is unavailable (no DOM in Node)', async () => {
    const { createCanvas } = fakeCanvasFactory();
    const onFallback = vi.fn();
    const images = await rasterizePinnedNotes([note()], engine, { createCanvas, onFallback });
    expect(images).toHaveLength(1);
    expect(onFallback).toHaveBeenCalledTimes(1);
  });

  it('leaves out notes it cannot draw and never reports a fallback for them', async () => {
    const onFallback = vi.fn();
    expect(await rasterizePinnedNotes([note()], engine, { forceFallback: true, onFallback })).toEqual([]);
    const tainted = fakeCanvasFactory({ taint: true });
    expect(await rasterizePinnedNotes([note()], engine, { forceFallback: true, createCanvas: tainted.createCanvas, onFallback })).toEqual([]);
    const ok = fakeCanvasFactory();
    expect(await rasterizePinnedNotes([note({ width: 0 }), note({ x: Number.NaN })], engine, { forceFallback: true, createCanvas: ok.createCanvas, onFallback })).toEqual([]);
    expect(onFallback).not.toHaveBeenCalled();
    expect(await rasterizePinnedNotes([], engine)).toEqual([]);
  });
});

/**
 * A strict check that `xml` is one well-formed element (there is no XML parser in Node): balanced
 * tags, quoted and unique attributes, no bare `&` or `<`, no characters XML forbids. Throws with
 * the place of the first problem; returns every attribute found.
 */
function parseXml(xml: string): Array<{ tag: string; name: string; value: string }> {
  const attributes: Array<{ tag: string; name: string; value: string }> = [];
  const open: string[] = [];
  const fail = (at: number, what: string): never => {
    throw new Error(`${what} at ${at}: …${xml.slice(Math.max(0, at - 40), at + 40)}…`);
  };
  const text = (from: number, to: number, value: string) => {
    if (/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);)/i.test(value)) fail(from, 'bare &');
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f￾￿]/.test(value)) fail(to, 'forbidden character');
  };
  let i = 0;
  let roots = 0;
  while (i < xml.length) {
    const lt = xml.indexOf('<', i);
    const until = lt < 0 ? xml.length : lt;
    text(i, until, xml.slice(i, until));
    if (open.length === 0 && xml.slice(i, until).trim()) fail(i, 'text outside the root');
    if (lt < 0) break;
    const closing = /^<\/([A-Za-z][\w:-]*)\s*>/.exec(xml.slice(lt));
    if (closing) {
      if (open.pop() !== closing[1]) fail(lt, `unexpected </${closing[1]}>`);
      i = lt + closing[0].length;
      continue;
    }
    const start = /^<([A-Za-z][\w:-]*)((?:\s+[A-Za-z_][\w:.-]*="[^"<]*")*)\s*(\/?)>/.exec(xml.slice(lt)) ?? fail(lt, 'malformed tag');
    const names = new Set<string>();
    for (const [, name, value] of start[2].matchAll(/([\w:.-]+)="([^"]*)"/g)) {
      if (names.has(name)) fail(lt, `duplicate attribute ${name}`);
      names.add(name);
      text(lt, lt, value);
      attributes.push({ tag: start[1], name, value });
    }
    if (open.length === 0 && (roots += 1) > 1) fail(lt, 'second root');
    if (!start[3]) open.push(start[1]);
    i = lt + start[0].length;
  }
  if (open.length) fail(xml.length, `unclosed <${open.join('><')}>`);
  return attributes;
}

/** What `XMLSerializer` does to HTML's void elements after the browser parsed the card. */
const closeVoidTags = (html: string) => html.replace(/<(br|hr|img|input|col)\b([^>]*?)\s*\/?>/g, '<$1$2/>');

describe('noteRasterizer: the SVG card is well-formed', () => {
  const engine = createFallbackEngine();
  const cards: Array<[string, PinnedNoteRecord]> = [
    ['math, rule, heading, list', note()],
    ['collapsed', note({ collapsed: true })],
    ['title and text with markup', note({ title: '<b>"A" & \'B\'</b>', markdown: '1 < 2 & "x" > \'y\' <script>alert(1)</script>\n第二行  \n第三行' })],
    ['code, table, link', note({ markdown: '`a<b & "c"`\n\n```js\nif (a && b < c) {}\n```\n\n| a | b |\n|:--|--:|\n| 1 | "2" |\n\n[链接](https://a.test/?x=1&y="2" "t")' })],
    ['control characters from an answer', note({ title: 'a\u0000b\u001f', markdown: 'x\u0008y\u000bz￿' })],
  ];

  it('the font lists contain no double quote: they are used inside style="…"', () => {
    expect(NOTE_STYLE.fontFamily).not.toContain('"');
    expect(NOTE_STYLE.monoFamily).not.toContain('"');
    expect(NOTE_STYLE.fontFamily).toContain("'PingFang SC'");
  });

  it.each(cards)('%s', (_what, record) => {
    const html = cardHtml(record, engine);
    const svg = cardSvg(closeVoidTags(html), 320, 200);
    const attributes = parseXml(svg);
    expect(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg" width="320" height="200"')).toBe(true);
    // The whole font list is one attribute value, with the declarations after it.
    const root = attributes.find((a) => a.tag === 'div' && a.name === 'style')!;
    expect(root.value).toContain(`font-family:${NOTE_STYLE.fontFamily};color:${NOTE_STYLE.text};`);
    expect(attributes.filter((a) => a.name === 'style').every((a) => !a.value.includes('"'))).toBe(true);
  });

  it('the check itself notices what used to break the picture', () => {
    expect(() => parseXml('<div style="font-family:"Segoe UI";">x</div>')).toThrow('malformed tag');
    expect(() => parseXml('<div>a & b</div>')).toThrow('bare &');
    expect(() => parseXml('<div><br></div>')).toThrow('unexpected </div>');
    expect(() => parseXml('<div>\u0000</div>')).toThrow('forbidden character');
  });
});

describe('exportPng: notesForExport', () => {
  const notes = [note({ id: 'a' }), note({ id: 'b' })];

  it('takes every note for the whole board and only selected notes for a selection', () => {
    expect(notesForExport(notes, null).map((n) => n.id)).toEqual(['a', 'b']);
    expect(notesForExport(notes, new Set()).map((n) => n.id)).toEqual(['a', 'b']);
    expect(notesForExport(notes, new Set(['stroke-1']))).toEqual([]);
    expect(notesForExport(notes, new Set(['stroke-1', 'b'])).map((n) => n.id)).toEqual(['b']);
    expect(notesForExport(undefined, null)).toEqual([]);
  });
});
