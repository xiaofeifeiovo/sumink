/**
 * Deterministic test doubles for the AI layer (used only by `*.test.ts`):
 *  - `testEngine`: the TS engine with a predictable layout — strokes group into a text block per
 *    (100-unit band, 500-unit column), or per `groups` entry with `useGroups`, every picture is a
 *    block of its own — and pages per 1000-unit band, so tests control blocks and page rollover
 *    exactly;
 *  - `fakeRenderer`: images whose "PNG" is a readable description (`BLOCK:id,id`, `PAGE:B1,B2`,
 *    `PICTURE:id`; pictures made with `picture(..., 'broken')` can't be decoded);
 *  - `ScriptedCheckService`: answers every request in the right format, records everything, and
 *    can be told to fail or to report issues for given tags.
 */
import type {
  BoardImageRecord,
  BoardState,
  CheckIssueRecord,
  InkBlock,
  InkEngineApi,
  InkPage,
  LayoutOptions,
  LayoutResult,
  PageOptions,
  Rect,
  StrokeRecord,
} from '../wasm/contract';
import { createFallbackEngine, createStage2Fallback } from '../wasm/fallbackEngine';
import type { Board } from '../model/board';
import type { AiImageRenderer, RenderedImage } from './render';
import { CancelledError, type AutoCheckService, type ModelConversation, type PromptPart } from './types';

const BLACK = { red: 0, green: 0, blue: 0, alpha: 255 };

export function stroke(id: string, x: number, y: number, width = 40, height = 20): StrokeRecord {
  return {
    id,
    width: 2.6,
    color: BLACK,
    points: [
      { x, y, pressure: 0.6 },
      { x: x + width, y: y + height, pressure: 0.6 },
    ],
    bounds: { x, y, width, height },
  };
}

export function picture(id: string, x: number, y: number, dataBase64 = ''): BoardImageRecord {
  return { id, frame: { x, y, width: 300, height: 80 }, dataBase64 };
}

export function board(strokes: StrokeRecord[], extra: Partial<Board> = {}): Board {
  return { strokes, images: [], labels: [], groups: [], ...extra };
}

function union(rects: Rect[]): Rect {
  const x = Math.min(...rects.map((r) => r.x));
  const y = Math.min(...rects.map((r) => r.y));
  const right = Math.max(...rects.map((r) => r.x + r.width));
  const bottom = Math.max(...rects.map((r) => r.y + r.height));
  return { x, y, width: right - x, height: bottom - y };
}

function block(strokes: StrokeRecord[]): InkBlock {
  const bounds = union(strokes.map((s) => s.bounds));
  const strokeIds = strokes.map((s) => s.id);
  return {
    kind: 'text',
    bounds,
    strokeIds,
    imageIds: [],
    lines: [{ bounds, strokeIds, kind: 'text', hasFraction: false, hasEquals: false }],
    children: [],
  };
}

export function fakeAnalyze(board: BoardState, options: LayoutOptions = {}): LayoutResult {
  const groups = options.useGroups ? board.groups : [];
  const grouped = new Map<number, StrokeRecord[]>();
  const keyed = new Map<string, StrokeRecord[]>();
  for (const s of board.strokes) {
    const g = groups.findIndex((group) => group.strokes.includes(s.id));
    if (g >= 0) grouped.set(g, [...(grouped.get(g) ?? []), s]);
    else {
      const key = `${Math.floor(s.bounds.y / 100)}:${Math.floor(s.bounds.x / 500)}`;
      keyed.set(key, [...(keyed.get(key) ?? []), s]);
    }
  }
  const pictures = board.images.map((im): InkBlock => ({ kind: 'image', bounds: im.frame, strokeIds: [], imageIds: [im.id], lines: [], children: [] }));
  const blocks = [...[...grouped.values(), ...keyed.values()].map(block), ...pictures];
  blocks.sort((a, b) => Math.floor(a.bounds.y / 100) - Math.floor(b.bounds.y / 100) || a.bounds.x - b.bounds.x);
  return { blocks, textHeight: 20 };
}

export function fakeAssemble(blocks: InkBlock[], options: PageOptions = {}): InkPage[] {
  const padding = options.padding ?? 24;
  const byPage = new Map<number, InkBlock[]>();
  for (const b of blocks) {
    const k = Math.floor(b.bounds.y / 1000);
    byPage.set(k, [...(byPage.get(k) ?? []), b]);
  }
  return [...byPage.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, members]) => {
      const r = union(members.map((m) => m.bounds));
      return {
        rect: { x: r.x - padding, y: r.y - padding, width: r.width + 2 * padding, height: r.height + 2 * padding },
        blocks: members,
        ids: members.flatMap((m) => [...m.strokeIds, ...m.imageIds]),
      };
    });
}

export function testEngine(): InkEngineApi {
  const base = createFallbackEngine();
  const core = { analyzeLayout: fakeAnalyze, assemblePages: fakeAssemble, strokeOutlineCommands: base.strokeOutlineCommands };
  return { ...base, analyzeLayout: fakeAnalyze, assemblePages: fakeAssemble, ...createStage2Fallback(core) };
}

const image = (base64: string, rect: Rect): RenderedImage => ({ base64, width: 10, height: 10, rect });

export function fakeRenderer(log: string[] = []): AiImageRenderer {
  return {
    formulaCrop: async (b, rect) => {
      const ids = b.strokes.filter((s) => s.bounds.x < rect.x + rect.width && rect.x < s.bounds.x + s.bounds.width).map((s) => s.id);
      if (ids.length === 0) return null;
      log.push(`formula:${ids.join(',')}`);
      return image(`FORMULA:${ids.join(',')}`, rect);
    },
    documentPage: async (_b, page) => {
      log.push(`document:${page.ids.join(',')}`);
      return image(`DOC:${page.ids.join(',')}`, page.rect);
    },
    labelingPages: async (_b, units, pages) => {
      log.push(`labeling:${units.map((u) => u.tag).join(',')}`);
      return pages.map((p) => image(`LABEL:${p.ids.join(',')}`, p.rect));
    },
    blockImage: async (unit) => image(`BLOCK:${unit.strokeIds.join(',')}`, unit.bounds),
    pageImage: async (_b, rect, _ids, tagged) => image(`PAGE:${tagged.map((t) => t.tag).join(',')}`, rect),
    pictureImages: async (b, ids) =>
      ids.map((id) => {
        const shown = b.images.find((im) => im.id === id && im.dataBase64 !== 'broken');
        return shown ? image(`PICTURE:${id}`, shown.frame) : null;
      }),
  };
}

// MARK: - Scripted 自动检查 service

export interface RecordedRequest {
  kind: 'turn' | 'request';
  conversation: number | null;
  texts: string[];
  images: string[];
}

const textsOf = (parts: PromptPart[]) => parts.flatMap((p) => (p.type === 'text' ? [p.text] : []));
const imagesOf = (parts: PromptPart[]) => parts.flatMap((p) => (p.type === 'png' ? [p.base64] : []));

export class ScriptedCheckService implements AutoCheckService {
  readonly requests: RecordedRequest[] = [];
  opened = 0;
  /** Issues reported for a tag (default: none). */
  issues = new Map<string, CheckIssueRecord[]>();
  /** The next N sends throw this message. */
  failNext: string[] = [];
  /** Omit the Markdown after the page marker (forces a separate transcription). */
  omitPageMarkdown = false;
  /** Holds every reply until `release()` (to observe in-flight state). */
  private gate: Promise<void> | null = null;
  private openGate: (() => void) | null = null;

  constructor(private readonly prompts: InkEngineApi['aiPrompts']) {}

  hold(): void {
    this.gate = new Promise((resolve) => (this.openGate = resolve));
  }

  release(): void {
    this.openGate?.();
    this.gate = null;
    this.openGate = null;
  }

  documentPrompt(): string {
    return 'DOCUMENT PROMPT';
  }

  async openCheckConversation(): Promise<ModelConversation> {
    const id = ++this.opened;
    let closed = false;
    return {
      get isUsable() {
        return !closed;
      },
      close: () => {
        closed = true;
      },
      send: async (parts) => {
        if (closed) throw new CancelledError();
        try {
          return await this.answer('turn', id, parts);
        } catch (error) {
          closed = true;
          throw error;
        }
      },
    };
  }

  sendCheckRequest(parts: PromptPart[]): Promise<string> {
    return this.answer('request', null, parts);
  }

  get turns(): RecordedRequest[] {
    return this.requests.filter((r) => r.kind === 'turn');
  }

  get independent(): RecordedRequest[] {
    return this.requests.filter((r) => r.kind === 'request');
  }

  private async answer(kind: RecordedRequest['kind'], conversation: number | null, parts: PromptPart[]): Promise<string> {
    const texts = textsOf(parts);
    this.requests.push({ kind, conversation, texts, images: imagesOf(parts) });
    if (this.gate) await this.gate;
    const failure = this.failNext.shift();
    if (failure) throw new Error(failure);
    const prompts = this.prompts().autoCheck;
    const pageTags = imagesOf(parts)
      .filter((i) => i.startsWith('PAGE:'))
      .flatMap((i) => i.slice(5).split(',').filter(Boolean));
    if (texts.includes(prompts.transcriptionRequirements)) {
      return pageTags.map((t) => `<!-- ${t} -->\n内容 ${t}`).join('\n\n');
    }
    // The instruction is the last text asking for JSON; answer every tag it names.
    const instruction = [...texts].reverse().find((t) => /JSON|blocks/.test(t) && /B\d+|\{"blocks": \[\]\}/.test(t)) ?? '';
    const tags = [...new Set(instruction.match(/B\d+/g) ?? [])].filter((t) => t !== 'B12');
    const json = JSON.stringify({
      blocks: tags.map((tag) => ({ id: tag, reading: `读到 ${tag}`, issues: this.issues.get(tag) ?? [] })),
    });
    if (texts.includes(prompts.pageRequestIntro)) {
      const markdown = this.omitPageMarkdown ? '' : pageTags.map((t) => `<!-- ${t} -->\n内容 ${t}`).join('\n\n');
      return `${json}\n${this.prompts().pageMarker}\n${markdown}`;
    }
    return json;
  }
}

export const ERROR_ISSUE: CheckIssueRecord = { severity: 'error', summary: '公式写错', detail: '第一行', related: [] };
export const WARNING_ISSUE: CheckIssueRecord = { severity: 'warning', summary: '漏写下标', detail: '', related: [] };
