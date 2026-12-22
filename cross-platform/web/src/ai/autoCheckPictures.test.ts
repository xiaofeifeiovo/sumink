/**
 * 自动检查 with pictures on the real layout engine (compiled WASM, synthetic ink): what the scripted
 * layout of `autoChecker.test.ts` can't show — ink on a picture (a figure), overlapping pictures and
 * a picture too large to share a page with the ink under it.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import type { BoardImageRecord, InkEngineApi, StrokeRecord } from '../wasm/contract';
import { loadWasmEngineFromBytes } from '../wasm/engine';
import { AutoChecker } from './autoChecker';
import { ScriptedCheckService, board, fakeRenderer, stroke } from './testHarness';

const WASM_PATH = fileURLToPath(new URL('../wasm/pkg/sumink_wasm_bg.wasm', import.meta.url));
let engine: InkEngineApi;
beforeAll(async () => {
  engine = await loadWasmEngineFromBytes(readFileSync(WASM_PATH));
});

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`.toUpperCase();
const pictureAt = (n: number, x: number, y: number, width: number, height: number): BoardImageRecord => ({
  id: id(9000 + n),
  frame: { x, y, width, height },
  dataBase64: 'iVBORw0KGgo=',
});
/** A line of zigzag "letters". */
const line = (from: number, x: number, y: number, letters = 10): StrokeRecord[] =>
  Array.from({ length: letters }, (_, i) => stroke(id(from + i), x + i * 26, y, 18, 22));

/** Writes `lines` one after another over `images`, checking each block as it is finished. */
async function write(images: BoardImageRecord[], lines: StrokeRecord[][], pasted?: { after: number; image: BoardImageRecord }) {
  const service = new ScriptedCheckService(() => engine.aiPrompts());
  const checker = new AutoChecker({ engine, service, renderer: fakeRenderer(), pageOptions: () => ({ maxSide: 2000 }) });
  let strokes: StrokeRecord[] = [];
  let current = images;
  checker.load(board([], { images }), undefined);
  checker.setEnabled(true);
  await checker.waitUntilIdle(); // nothing written yet: no page image that would show the pictures
  for (const [i, added] of lines.entries()) {
    if (pasted && i === pasted.after) {
      current = [...current, pasted.image];
      checker.boardDidChange(board(strokes, { images: current }), null);
    }
    for (const s of added) {
      strokes = [...strokes, s];
      checker.boardDidChange(board(strokes, { images: current }), s.id);
      await checker.waitUntilIdle();
    }
  }
  checker.checkLatest();
  await checker.waitUntilIdle();
  const pictures = service.turns.map((r) => r.images.filter((i) => i.startsWith('PICTURE:')));
  return { checker, service, pictures };
}

describe('自动检查 with pictures on the real layout', () => {
  it('a picture beside the ink is no check unit, and goes with the first turn only', async () => {
    const im = pictureAt(1, 0, 0, 700, 200);
    const t = await write([im], [line(1, 0, 260), line(101, 0, 500), line(201, 0, 740)]);
    expect(t.checker.units.every((u) => u.imageIds.length === 0)).toBe(true);
    expect(t.pictures.length).toBeGreaterThan(1);
    expect(t.pictures[0]).toEqual([`PICTURE:${im.id}`]);
    expect(t.pictures.slice(1).flat()).toEqual([]);
  });

  it('ink on a picture: the picture is sent whole besides the crop under the ink', async () => {
    const im = pictureAt(1, 0, 0, 800, 600);
    const t = await write([im], [line(1, 40, 480)]);
    expect(t.checker.blocks.map((b) => b.kind)).toEqual(['figure']);
    expect(t.pictures).toEqual([[`PICTURE:${im.id}`]]);
  });

  it('overlapping pictures are sent whole, one image each: what one hides now may be uncovered later', async () => {
    const images = [pictureAt(1, 0, 0, 400, 200), pictureAt(2, 300, 100, 400, 200)];
    const t = await write(images, [line(1, 0, 400)]);
    expect(t.pictures).toEqual([images.map((im) => `PICTURE:${im.id}`)]);
  });

  it('a picture pasted over one already sent goes alone', async () => {
    const first = pictureAt(1, 0, 0, 400, 200);
    const second = pictureAt(2, 300, 100, 400, 200);
    const t = await write([first], [line(1, 0, 400), line(101, 0, 640), line(201, 0, 880)], { after: 2, image: second });
    expect(t.pictures.flat()).toEqual([`PICTURE:${first.id}`, `PICTURE:${second.id}`]);
    expect(t.service.opened).toBe(1);
  });

  it('a picture filling a page of its own goes with the ink under it', async () => {
    const im = pictureAt(1, 0, 0, 1400, 1950);
    const t = await write([im], [line(1, 0, 2000), line(101, 0, 2240)]);
    expect(t.checker.state.pages.map((p) => p.tags)).toEqual([[]]); // the picture's page, transcribed
    expect(t.pictures[0]).toEqual([`PICTURE:${im.id}`]);
    expect(t.pictures.slice(1).flat()).toEqual([]);
  });
});
