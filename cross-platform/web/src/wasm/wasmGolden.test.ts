/**
 * End-to-end checks against the **compiled** Rust/WASM binary (`npm run build:wasm` first):
 *  1. the `.wasm` bytes are instantiated directly (`initSync`, no fetch) through `engine.ts`;
 *  2. the shared `InkEngineApi` contract suite runs on it (and on the TS dev bridge for parity);
 *  3. all five real `test/*.inkboard` samples go decode → analyzeLayout → assemblePages through the
 *     binary and must match `golden/fixtures/real-samples-golden.json` (exported from Swift);
 *  4. every Stage 2 vector of `golden/fixtures/stage2-vectors-golden.json` (MathML, cleanup, reply
 *     parsing, prompts, labeling / auto-check units, tracker, fixed / open pages) and the vector PDF
 *     export (real samples + embedded JPEG / PNG / RGBA pictures) run through the binary.
 */
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { beforeAll, describe, expect, it } from 'vitest';
import type {
  BlockCheckRecord,
  BoardState,
  CheckUnit,
  FixedPageRecord,
  InkBlock,
  InkEngineApi,
  InkPage,
  InkPoint,
  StrokeColor,
  StrokeRecord,
} from './contract';
import { PATH_CMD_CLOSE, PATH_CMD_CUBIC_TO, PATH_CMD_LINE_TO, PATH_CMD_MOVE_TO } from './contract';
import { defineEngineContractSuite } from './contractSuite';
import { loadWasmEngineFromBytes } from './engine';
import { createFallbackEngine } from './fallbackEngine';
import { decodedStream, objectHeader, objectStream, operators, parsePdf } from './pdfTestUtils';
import { createWasmEngine, missingBindings, STAGE2_BINDINGS, type SuminkWasmBindings } from './wasmAdapter';

const WASM_PATH = fileURLToPath(new URL('./pkg/sumink_wasm_bg.wasm', import.meta.url));
const PKG_JS_URL = new URL('./pkg/sumink_wasm.js', import.meta.url).href;
const GOLDEN_PATH = fileURLToPath(new URL('../../../golden/fixtures/real-samples-golden.json', import.meta.url));
const STAGE2_GOLDEN_PATH = fileURLToPath(new URL('../../../golden/fixtures/stage2-vectors-golden.json', import.meta.url));
const ADAPTER_PATH = fileURLToPath(new URL('./wasmAdapter.ts', import.meta.url));
const SAMPLES_DIR = fileURLToPath(new URL('../../../../test/', import.meta.url));
const SAMPLES = ['未命名.inkboard', 'test.inkboard', '多元统计分析.inkboard', 'FNO.inkboard', '指数函数线性组合表示幂函数.inkboard'];

let wasm: InkEngineApi | null = null;
const wasmEngine = (): InkEngineApi => {
  if (!wasm) throw new Error('WASM engine not loaded');
  return wasm;
};

beforeAll(async () => {
  if (!existsSync(WASM_PATH)) {
    throw new Error(`compiled core missing at ${WASM_PATH}; run \`npm run build:wasm\` first`);
  }
  wasm = await loadWasmEngineFromBytes(readFileSync(WASM_PATH));
});

describe('compiled binary', () => {
  it('is the real Rust package, not the TS bridge', () => {
    const fallback = createFallbackEngine();
    expect(wasmEngine().erase).not.toBe(fallback.erase);
    expect(Object.keys(wasmEngine()).sort()).toEqual(Object.keys(fallback).sort());
    // Rust's StrokeSmoother clamps spacing to ≥ 0.05; a tiny spacing must not explode the output.
    const s = wasmEngine().createSmoother(1e-9, 0);
    s.add({ x: 0, y: 0, pressure: 0.5 });
    s.add({ x: 1, y: 0, pressure: 0.5 });
    expect(s.finish().length).toBe(21);
    s.dispose();
  });

  it('exports every Stage 2 binding, and the facade never touches the TS bridge', async () => {
    const pkg = (await import(/* @vite-ignore */ PKG_JS_URL)) as unknown as SuminkWasmBindings;
    expect(missingBindings(pkg)).toEqual([]);
    expect(STAGE2_BINDINGS.length).toBe(18);
    // The dev bridge must stay a lazy chunk: the facade may not import anything from it.
    expect(readFileSync(ADAPTER_PATH, 'utf8')).not.toMatch(/from '\.\/fallback/);
    // An outdated package (one missing a Stage 2 export) is rejected instead of half-working.
    const { exportPdf: _omitted, ...outdated } = pkg;
    expect(() => createWasmEngine(outdated as SuminkWasmBindings)).toThrow(/outdated.*exportPdf/);
  });

  it('serves every Stage 2 method from Rust', () => {
    const engine = wasmEngine();
    const points = Array.from({ length: 20 }, (_, i) => ({ x: i * 5, y: 10, pressure: 0.6 }));
    const stroke = {
      id: 'AAAAAAAA-0000-4000-8000-000000000001',
      width: 2.6,
      color: { red: 0, green: 0, blue: 0, alpha: 255 },
      points,
      bounds: engine.strokeBounds(points, 2.6)!,
    };
    const pdf = engine.exportPdf({ strokes: [stroke], images: [], labels: [], groups: [] }, { title: 'x' });
    expect(pdf && new TextDecoder().decode(pdf.slice(0, 8))).toBe('%PDF-1.4');
    // Rust deflates page contents (the TS bridge writes them raw).
    expect(parsePdf(pdf!).objects.some((o) => objectHeader(o).includes('/Filter /FlateDecode'))).toBe(true);
    expect(engine.renderLatexHtml('$x$')).toContain('<mi>x</mi>');
    expect(engine.aiPrompts().pageMarker).toBe('<!-- PAGE -->');
    const blocks = engine.analyzeLayout({ strokes: [stroke], images: [], labels: [], groups: [] }).blocks;
    expect(engine.autoCheckUnits(blocks).map((u) => u.strokeIds)).toEqual([[stroke.id]]);
    expect(engine.autoCheckOpenPages(blocks, []).length).toBe(1);
  });
});

defineEngineContractSuite('wasm', wasmEngine);
const fallback = createFallbackEngine();
defineEngineContractSuite('ts bridge', () => fallback);

// MARK: - Golden parity

/** Mirrors `crates/sumink-core/tests/golden_tests.rs::compare` (same tolerances). */
function compare(path: string, actual: unknown, expected: unknown): void {
  if (typeof expected === 'number') {
    expect(typeof actual, `${path} type`).toBe('number');
    const tol = /\/(bounds|rect)(\/|$)/.test(path) ? 1e-4 : /\/textHeight$/.test(path) ? 1e-6 : 1e-9;
    const err = Math.abs((actual as number) - expected);
    expect(err <= tol, `${path}: ${actual} vs ${expected} (error ${err}, tolerance ${tol})`).toBe(true);
  } else if (Array.isArray(expected)) {
    expect(Array.isArray(actual), `${path} is an array`).toBe(true);
    expect((actual as unknown[]).length, `${path} length`).toBe(expected.length);
    expected.forEach((v, i) => compare(`${path}/${i}`, (actual as unknown[])[i], v));
  } else if (expected !== null && typeof expected === 'object') {
    expect(actual !== null && typeof actual === 'object', `${path} is an object`).toBe(true);
    const a = actual as Record<string, unknown>;
    expect(Object.keys(a).sort(), `${path} keys`).toEqual(Object.keys(expected).sort());
    for (const [k, v] of Object.entries(expected)) compare(`${path}/${k}`, a[k], v);
  } else {
    expect(actual, path).toBe(expected);
  }
}

interface GoldenSample {
  file: string;
  counts: [number, number, number, number];
  autoCheck: { checks: number; pages: number; enabled: boolean; nextTag: number; issues: number };
  layout: unknown;
  pages: unknown;
}

describe('real samples through the WASM binary match the Swift golden', () => {
  const golden = JSON.parse(readFileSync(GOLDEN_PATH, 'utf8')) as GoldenSample[];

  it('covers all five samples', () => {
    expect(golden.map((g) => g.file).sort()).toEqual([...SAMPLES].sort());
    for (const name of SAMPLES) expect(existsSync(SAMPLES_DIR + name), `${name} present`).toBe(true);
  });

  for (const name of SAMPLES) {
    it(name, () => {
      const g = golden.find((s) => s.file === name)!;
      const e = wasmEngine();
      const board = e.decodeSuminkJson(readFileSync(SAMPLES_DIR + name, 'utf8'));
      expect([board.strokes.length, board.images.length, board.labels.length, board.groups.length]).toEqual(g.counts);

      const ac = board.autoCheck;
      expect({
        checks: ac?.checks.length ?? 0,
        pages: ac?.pages.length ?? 0,
        enabled: ac?.enabled ?? false,
        nextTag: ac?.nextTag ?? 1,
        issues: ac?.checks.reduce((n, c) => n + c.issues.length, 0) ?? 0,
      }).toEqual(g.autoCheck);

      // The app hands geometry calls a view without image bytes; parity must hold for it too.
      const view = { ...board, images: board.images.map((im) => ({ ...im, dataBase64: '' })) };
      const layout = e.analyzeLayout(view);
      compare(`${name}/layout`, layout, g.layout);
      const pages = e.assemblePages(layout.blocks);
      compare(`${name}/pages`, pages, g.pages);

      // Lossless persistence through the binary: encode → decode → encode is stable.
      const once = e.encodeSuminkJson(board);
      expect(e.encodeSuminkJson(e.decodeSuminkJson(once))).toBe(once);
    });
  }
});

// MARK: - Stage 2 golden parity (stage2-vectors-golden.json, exported from Swift)

interface Stage2Golden {
  math: { input: string; html: string; inline: string; display: string }[];
  cleanup: { input: string; latex: string; markdown: string }[];
  comments: { input: string; output: string }[];
  replies: { reply: string; checks: unknown; page: unknown }[];
  prompts: string[];
  synthetic: { blocks: InkBlock[]; checkUnits: CheckUnit[]; labelingUnits: unknown[] };
  labels: { reply: string; result: unknown }[];
  groups: { reply: string; result: unknown }[];
  samples: { file: string; checkUnits: CheckUnit[]; labelingUnits: unknown[] }[];
  tracker: { unit: CheckUnit; checks: BlockCheckRecord[]; status: unknown; grown: unknown }[];
  pages: { blocks: InkBlock[]; fixed: FixedPageRecord[]; indices: (number | null)[]; modified: boolean[]; open: InkPage[] }[];
}

/** `{ error: message }` for a thrown parse error, exactly like the Rust / Swift golden export. */
function outcome(body: () => unknown): unknown {
  try {
    return body();
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

describe('Stage 2 vectors through the WASM binary match the Swift golden', () => {
  const g = JSON.parse(readFileSync(STAGE2_GOLDEN_PATH, 'utf8')) as Stage2Golden;

  it('LaTeX → MathML: mixed prose HTML, inline and display (exact strings)', () => {
    const e = wasmEngine();
    expect(g.math.length).toBeGreaterThan(0);
    for (const v of g.math) {
      expect(e.renderLatexHtml(v.input), `html ${v.input}`).toBe(v.html);
      expect(e.latexToMathMl(v.input, false), `inline ${v.input}`).toBe(v.inline);
      expect(e.latexToMathMl(v.input, true), `display ${v.input}`).toBe(v.display);
    }
  });

  it('transcript cleanup and block-comment removal (exact strings)', () => {
    const e = wasmEngine();
    for (const v of g.cleanup) {
      expect(e.cleanLatex(v.input), `latex ${JSON.stringify(v.input)}`).toBe(v.latex);
      expect(e.cleanMarkdown(v.input), `markdown ${JSON.stringify(v.input)}`).toBe(v.markdown);
    }
    for (const v of g.comments) expect(e.stripBlockComments(v.input)).toBe(v.output);
  });

  it('auto-check replies: verdicts and page answers, including error messages', () => {
    const e = wasmEngine();
    const tags = ['B2'];
    expect(g.replies.some((v) => (v.checks as { error?: string }).error)).toBe(true);
    for (const v of g.replies) {
      expect(outcome(() => e.autoCheckParseChecks(v.reply, tags)), v.reply).toEqual(v.checks);
      expect(outcome(() => e.autoCheckParsePageCheck(v.reply, tags)), v.reply).toEqual(v.page);
    }
  });

  it('frozen prompt constants (exact strings)', () => {
    const p = wasmEngine().aiPrompts();
    const a = p.autoCheck;
    expect([
      p.defaultFormula,
      p.defaultDocument,
      p.blockLabeling,
      p.blockSegmentation,
      p.pageMarker,
      a.rules,
      a.checkAnswerFormat,
      a.conversationIntro,
      a.previousPagesHeading,
      a.checkedBlocksHeading,
      a.noVerdictNote,
      a.pageRequestIntro,
      a.transcriptionRequirements,
      a.recheckLaterIntro,
      a.readingsHeading,
    ]).toEqual(g.prompts);
    expect(Object.keys(a).length).toBe(10);
  });

  it('synthetic figure: auto-check units, labeling units, label and segmentation parsers', () => {
    const e = wasmEngine();
    const blocks = g.synthetic.blocks;
    compare('synthetic/checkUnits', e.autoCheckUnits(blocks), g.synthetic.checkUnits);
    const units = e.labelingUnits(blocks);
    compare('synthetic/labelingUnits', units, g.synthetic.labelingUnits);
    for (const v of g.labels) expect(outcome(() => e.parseBlockLabels(v.reply, units)), v.reply).toEqual(v.result);
    for (const v of g.groups) expect(outcome(() => e.parseBlockSegmentation(v.reply, units)), v.reply).toEqual(v.result);
  });

  for (const name of SAMPLES) {
    it(`real sample units: ${name}`, () => {
      const e = wasmEngine();
      const v = g.samples.find((s) => s.file === name);
      expect(v, `${name} in stage2 golden`).toBeDefined();
      const board = e.decodeSuminkJson(readFileSync(SAMPLES_DIR + name, 'utf8'));
      const blocks = e.analyzeLayout({ ...board, images: board.images.map((im) => ({ ...im, dataBase64: '' })) }).blocks;
      compare(`${name}/checkUnits`, e.autoCheckUnits(blocks), v!.checkUnits);
      compare(`${name}/labelingUnits`, e.labelingUnits(blocks), v!.labelingUnits);
    });
  }

  it('tracker: status and grown-from history', () => {
    const e = wasmEngine();
    for (const [i, v] of g.tracker.entries()) {
      expect(e.autoCheckStatus(v.unit, v.checks), `tracker ${i} status`).toEqual(v.status);
      expect(e.autoCheckGrownFrom(v.unit, v.checks), `tracker ${i} grown`).toEqual(v.grown);
    }
  });

  it('pages: fixed-page index, modified fixed pages and open pages', () => {
    const e = wasmEngine();
    for (const [i, v] of g.pages.entries()) {
      expect(v.blocks.map((b) => e.autoCheckFixedPageIndex(b, v.fixed)), `pages ${i} indices`).toEqual(v.indices);
      expect(v.fixed.map((p, k) => e.autoCheckIsFixedPageModified(p, k, v.blocks, v.fixed)), `pages ${i} modified`).toEqual(v.modified);
      compare(`pages/${i}/open`, e.autoCheckOpenPages(v.blocks, v.fixed), v.open);
    }
  });
});

// MARK: - Vector PDF through the WASM binary

/** Counts of each path command in the engine's outline stream. */
function commandCounts(cmds: Float64Array): { m: number; l: number; c: number; h: number } {
  const n = { m: 0, l: 0, c: 0, h: 0 };
  for (let i = 0; i < cmds.length; ) {
    const op = cmds[i];
    if (op === PATH_CMD_MOVE_TO) (n.m++, (i += 3));
    else if (op === PATH_CMD_LINE_TO) (n.l++, (i += 3));
    else if (op === PATH_CMD_CUBIC_TO) (n.c++, (i += 7));
    else if (op === PATH_CMD_CLOSE) (n.h++, (i += 1));
    else throw new Error(`unknown path command ${op}`);
  }
  return n;
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
/** Minimal 8-bit PNG (filter 0 rows) with the given colour type (2 = RGB, 6 = RGBA). */
function png(width: number, height: number, colorType: 2 | 6, pixels: number[]): string {
  const channels = colorType === 6 ? 4 : 3;
  const raw: number[] = [];
  for (let y = 0; y < height; y++) raw.push(0, ...pixels.slice(y * width * channels, (y + 1) * width * channels));
  const chunk = (type: string, data: Uint8Array): number[] => {
    const body = new Uint8Array([...new TextEncoder().encode(type), ...data]);
    const be = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
    return [...be(data.length), ...body, ...be(crc32(body))];
  };
  const ihdr = new Uint8Array([0, 0, 0, width, 0, 0, 0, height, 8, colorType, 0, 0, 0]);
  const bytes = new Uint8Array([
    137, 80, 78, 71, 13, 10, 26, 10,
    ...chunk('IHDR', ihdr),
    ...chunk('IDAT', new Uint8Array(deflateSync(new Uint8Array(raw)))),
    ...chunk('IEND', new Uint8Array()),
  ]);
  return Buffer.from(bytes).toString('base64');
}

const JPEG_2x3 =
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAADAAIDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABgf/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCtASg0f//Z';

interface GoldenPdfPage {
  rect: { x: number; y: number; width: number; height: number };
  scale: number;
  ids: string[];
}

describe('vector PDF export through the WASM binary', () => {
  const golden = JSON.parse(readFileSync(GOLDEN_PATH, 'utf8')) as (GoldenSample & { pdf: GoldenPdfPage[] })[];

  it('returns null for an empty board', () => {
    expect(wasmEngine().exportPdf({ strokes: [], images: [], labels: [], groups: [] })).toBeNull();
  });

  for (const name of SAMPLES) {
    it(`real sample: ${name}`, () => {
      const e = wasmEngine();
      const g = golden.find((s) => s.file === name)!;
      const board = e.decodeSuminkJson(readFileSync(SAMPLES_DIR + name, 'utf8'));
      const pdf = e.exportPdf(board);
      expect(pdf).toBeInstanceOf(Uint8Array);
      const parsed = parsePdf(pdf!); // validates %PDF-1.4, every xref offset and the trailer
      expect(parsed.pageCount).toBe(g.pdf.length);
      expect(parsed.pages.length).toBe(g.pdf.length);

      const strokes = new Map(board.strokes.map((s) => [s.id, s]));
      g.pdf.forEach((page, i) => {
        const stream = parsed.pages[i];
        // Page transform: margin 36 on A4 portrait, then the Swift page scale and rect.
        const head = stream.split('\n').slice(0, 5);
        expect(head[0]).toBe('q');
        expect(head[1]).toBe('1 0 0 1 36 805.89 cm');
        const [scale, , , negScale] = head[2].split(' ').map(Number);
        expect(Math.abs(scale - page.scale), `${name} page ${i} scale`).toBeLessThan(1e-9);
        expect(negScale).toBe(-scale);
        expect(head[4]).toMatch(/ re W n$/);
        const clip = head[4].split(' ').slice(0, 4).map(Number);
        const r = page.rect;
        [r.x, r.y, r.width, r.height].forEach((v, k) => expect(Math.abs(clip[k] - v), `${name} page ${i} rect`).toBeLessThan(1e-4));

        // Every stroke on the page is drawn as its exact vector outline.
        const expected = { m: 0, l: 0, c: 0, h: 0 };
        for (const id of page.ids) {
          const s = strokes.get(id);
          if (!s) continue;
          const n = commandCounts(e.strokeOutlineCommands(s.points, s.width));
          expected.m += n.m;
          expected.l += n.l;
          expected.c += n.c;
          expected.h += n.h;
        }
        const lines = stream.split('\n').map((l) => l.split(' ').pop());
        const count = (op: string) => lines.filter((x) => x === op).length;
        expect({ m: count('m'), l: count('l'), c: count('c'), h: count('h') }).toEqual(expected);
        const ops = operators(stream);
        for (const op of ['m', 'l', 'c', 'h', 'f', 'rg', 'cm', 'Q']) expect(ops.has(op), `${name} operator ${op}`).toBe(true);
      });
    }, 30_000);
  }

  it('embeds JPEG (DCTDecode), opaque PNG, RGBA PNG (SMask) under multi-colour strokes with a Chinese title', () => {
    const e = wasmEngine();
    const id = (n: number) => `AAAAAAAA-0000-4000-8000-${String(n).padStart(12, '0')}`;
    const stroke = (n: number, y: number, color: StrokeColor): StrokeRecord => {
      const points: InkPoint[] = Array.from({ length: 25 }, (_, i) => ({ x: 20 + i * 6, y, pressure: 0.6 }));
      return { id: id(n), width: 2.6, color, points, bounds: e.strokeBounds(points, 2.6)! };
    };
    const images = [JPEG_2x3, png(2, 1, 2, [255, 0, 0, 0, 0, 255]), png(2, 1, 6, [1, 2, 3, 127, 4, 5, 6, 255])].map(
      (dataBase64, i) => ({ id: id(100 + i), frame: { x: 20 + i * 50, y: 30, width: 40, height: 60 }, dataBase64 }),
    );
    const board: BoardState = {
      strokes: [
        stroke(1, 120, { red: 255, green: 0, blue: 0, alpha: 255 }),
        stroke(2, 140, { red: 29, green: 78, blue: 216, alpha: 255 }),
        stroke(3, 160, { red: 0, green: 128, blue: 0, alpha: 128 }),
        stroke(4, 180, { red: 0, green: 0, blue: 0, alpha: 255 }),
      ],
      images,
      labels: [],
      groups: [],
    };
    const pdf = parsePdf(e.exportPdf(board, { title: '中文', pageHeight: undefined })!);
    expect(pdf.pageCount).toBe(1);
    expect(pdf.text).toContain('/Creator (Sumink) /Title <FEFF4E2D6587>');
    expect(pdf.text).toContain('/MediaBox [0 0 595.28 841.89]');

    const imgs = pdf.objects.filter((o) => objectHeader(o).includes('/Subtype /Image'));
    expect(imgs.length).toBe(4); // JPEG, opaque PNG, RGBA alpha mask, RGBA colours
    const [jpeg, opaque, , rgba] = imgs;
    expect(objectHeader(jpeg)).toContain('/Width 2 /Height 3 /ColorSpace /DeviceRGB /Filter /DCTDecode');
    expect(Buffer.from(objectStream(jpeg)).toString('base64')).toBe(JPEG_2x3);
    expect(objectHeader(opaque)).toContain('/Filter /FlateDecode');
    expect(objectHeader(opaque)).not.toContain('/SMask');
    expect([...decodedStream(opaque)]).toEqual([255, 0, 0, 0, 0, 255]);
    const mask = Number(/\/SMask (\d+) 0 R/.exec(objectHeader(rgba))![1]);
    expect(objectHeader(pdf.objects[mask - 1])).toContain('/ColorSpace /DeviceGray');
    expect([...decodedStream(pdf.objects[mask - 1])]).toEqual([127, 255]);
    expect([...decodedStream(rgba)]).toEqual([1, 2, 3, 4, 5, 6]);

    const stream = pdf.pages[0];
    expect(stream.match(/ Do Q$/gm)?.length).toBe(3);
    expect(stream.lastIndexOf(' Do Q')).toBeLessThan(stream.indexOf(' rg')); // pictures under the ink
    expect(stream.split('\n').filter((l) => l.endsWith(' rg') || l.endsWith(' gs') || l === 'f')).toEqual([
      '1 0 0 rg',
      'f',
      `${29 / 255} ${78 / 255} ${216 / 255} rg`,
      'f',
      '/GSa128 gs',
      `0 ${128 / 255} 0 rg`,
      'f',
      '/GS1 gs',
      '0 0 0 rg',
      'f',
    ]);
    expect(pdf.text).toContain(`/ca ${128 / 255}`);
  });
});
