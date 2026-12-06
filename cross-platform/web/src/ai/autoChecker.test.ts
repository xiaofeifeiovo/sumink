import { describe, expect, it } from 'vitest';
import type { AutoCheckStateRecord, StrokeRecord } from '../wasm/contract';
import type { Board } from '../model/board';
import { AutoChecker, type CheckReferenceContext } from './autoChecker';
import type { FrozenReferenceSnapshot } from './referenceStore';
import { ERROR_ISSUE, ScriptedCheckService, WARNING_ISSUE, board, fakeRenderer, stroke, testEngine } from './testHarness';
import { pngPart, textPart, type CheckToolAccess, type ModelConversation, type PromptPart } from './types';
import { unitIds } from './sets';

const engine = testEngine();
const prompts = engine.aiPrompts().autoCheck;

function setup(options: { useGroups?: boolean; state?: AutoCheckStateRecord } = {}) {
  const service = new ScriptedCheckService(engine.aiPrompts);
  const checker = new AutoChecker({
    engine,
    service,
    renderer: fakeRenderer(),
    layoutOptions: () => ({ useGroups: options.useGroups ?? false }),
    pageOptions: () => ({ maxSide: 2000 }),
  });
  const states: AutoCheckStateRecord[] = [];
  let displays = 0;
  checker.onStateChange = (s) => states.push(s);
  checker.onDisplayChange = () => {
    displays += 1;
  };
  let current: Board = board([]);
  checker.load(current, options.state);
  const write = (s: StrokeRecord) => {
    current = { ...current, strokes: [...current.strokes, s] };
    checker.boardDidChange(current, s.id);
  };
  const edit = (next: Board) => {
    current = next;
    checker.boardDidChange(current, null);
  };
  return {
    service,
    checker,
    states,
    displays: () => displays,
    write,
    edit,
    get board() {
      return current;
    },
  };
}

const checkOf = (checker: AutoChecker, tag: string) => checker.state.checks.find((c) => c.tag === tag);

describe('AutoChecker: finishing blocks while writing', () => {
  it('sends a block once writing moves to another block, in one conversation', async () => {
    const t = setup();
    t.checker.setEnabled(true);
    await t.checker.waitUntilIdle();
    expect(t.service.requests).toHaveLength(0); // empty board: nothing to check

    t.write(stroke('a1', 0, 0));
    t.write(stroke('a2', 60, 0)); // same block A
    await t.checker.waitUntilIdle();
    expect(t.service.requests).toHaveLength(0);
    expect(t.checker.writingUnit?.strokeIds).toEqual(['a1', 'a2']);

    t.write(stroke('b1', 0, 200)); // block B: A is finished
    await t.checker.waitUntilIdle();
    expect(t.service.opened).toBe(1);
    expect(t.service.turns).toHaveLength(1);
    const turn = t.service.turns[0];
    expect(turn.texts[0]).toBe(prompts.conversationIntro);
    expect(turn.texts.at(-1)).toContain('新写完的块 B1');
    expect(turn.images).toEqual(['BLOCK:a1,a2']);
    expect(checkOf(t.checker, 'B1')).toMatchObject({ strokes: ['a1', 'a2'], reading: '读到 B1', dismissed: false });
    expect(t.states.at(-1)?.checks).toHaveLength(1);
  });

  it('erasing, moving or undoing never finishes a block', async () => {
    const t = setup();
    t.checker.setEnabled(true);
    await t.checker.waitUntilIdle();
    t.write(stroke('a1', 0, 0));
    t.edit(board([stroke('a1', 0, 0)])); // e.g. undo / move: no added stroke
    t.edit(board([stroke('a1', 0, 300)]));
    await t.checker.waitUntilIdle();
    expect(t.service.requests).toHaveLength(0);
  });

  it('"接着写": a block checked while being written is re-checked in the same conversation when it grows', async () => {
    const t = setup();
    t.checker.setEnabled(true);
    await t.checker.waitUntilIdle();
    t.write(stroke('a1', 0, 0));
    expect(t.checker.checkLatest()).toBe(true); // ⇧⌘K on the block being written
    await t.checker.waitUntilIdle();
    expect(checkOf(t.checker, 'B1')?.strokes).toEqual(['a1']);

    t.write(stroke('a2', 60, 0)); // writing on in the same block
    t.write(stroke('b1', 0, 200)); // finished
    await t.checker.waitUntilIdle();
    expect(t.service.opened).toBe(1);
    expect(t.service.turns).toHaveLength(2);
    expect(t.service.turns[1].texts.at(-1)).toContain('块 B1 已经修改或补充了内容');
    expect(checkOf(t.checker, 'B1')?.strokes).toEqual(['a1', 'a2']);
    expect(t.checker.state.nextTag).toBe(2); // the tag is kept, never renumbered
  });

  it('an edited block waits in 待重新检查 unless 自动重新检查 is on', async () => {
    const t = setup();
    t.checker.setEnabled(true);
    await t.checker.waitUntilIdle();
    t.write(stroke('a1', 0, 0));
    t.write(stroke('a2', 60, 0));
    t.write(stroke('b1', 0, 200));
    await t.checker.waitUntilIdle();
    const before = t.service.requests.length;

    t.edit(board([stroke('a1', 0, 0), stroke('b1', 0, 200)])); // erase a2
    t.write(stroke('b2', 60, 200)); // writing goes on elsewhere
    await t.checker.waitUntilIdle();
    expect(t.service.requests.length).toBe(before);
    expect(t.checker.modifiedUnits.map((u) => u.strokeIds)).toEqual([['a1']]);
  });
});

describe('AutoChecker: 自动重新检查', () => {
  it('re-checks an erased block only after writing moves to another block', async () => {
    const t = setup();
    t.checker.autoRecheck = true;
    t.checker.setEnabled(true);
    await t.checker.waitUntilIdle();
    t.write(stroke('a1', 0, 0));
    t.write(stroke('a2', 60, 0));
    t.write(stroke('b1', 0, 200));
    await t.checker.waitUntilIdle();
    const before = t.service.requests.length;

    t.edit(board([stroke('a1', 0, 0), stroke('b1', 0, 200)])); // erase a2: not finished yet
    await t.checker.waitUntilIdle();
    expect(t.service.requests.length).toBe(before);

    t.write(stroke('c1', 0, 400)); // writing elsewhere finishes the edit
    await t.checker.waitUntilIdle();
    const recheck = t.service.turns.find((r) => r.texts.some((x) => x.includes('起各块的最新内容')));
    expect(recheck).toBeDefined();
    expect(t.service.opened).toBe(2); // a recheck rebuilds the conversation
    expect(checkOf(t.checker, 'B1')?.strokes).toEqual(['a1']);
    expect(t.checker.modifiedUnits).toHaveLength(0);
  });
});

describe('AutoChecker: pages', () => {
  it('fixes the current page (transcription) before checking a block on the next page', async () => {
    const t = setup();
    t.checker.setEnabled(true);
    await t.checker.waitUntilIdle();
    t.write(stroke('a1', 0, 0));
    t.write(stroke('b1', 0, 200)); // A finished (B1)
    t.write(stroke('c1', 0, 1100)); // next page: B finished (B2) — still page 0
    t.write(stroke('d1', 0, 1300)); // C finished: page 0 is fixed first
    await t.checker.waitUntilIdle();

    expect(t.checker.state.pages).toHaveLength(1);
    const page = t.checker.state.pages[0];
    expect(page.ids).toEqual(['a1', 'b1']);
    expect(page.tags).toEqual(['B1', 'B2']);
    expect(page.markdown).toContain('<!-- B1 -->');
    const transcription = t.service.independent.find((r) => r.texts.includes(prompts.transcriptionRequirements));
    expect(transcription?.texts[0]).toBe('DOCUMENT PROMPT');
    expect(transcription?.images).toEqual(['PAGE:B1,B2']);

    // A new conversation for page 1, with the fixed page as context.
    expect(t.service.opened).toBe(2);
    const first = t.service.turns.find((r) => r.conversation === 2)!;
    expect(first.texts).toContain(prompts.previousPagesHeading);
    expect(first.texts.at(-1)).toContain('B3');
    expect(checkOf(t.checker, 'B3')?.strokes).toEqual(['c1']);
  });

  it('switching on checks open pages: earlier pages with page requests (fixed), the last in a conversation', async () => {
    const t = setup();
    const b = board([stroke('a1', 0, 0), stroke('b1', 0, 200), stroke('c1', 0, 1100), stroke('d1', 0, 1300)]);
    t.edit(b);
    t.checker.setEnabled(true);
    await t.checker.waitUntilIdle();

    const pageRequest = t.service.independent.find((r) => r.texts[0] === prompts.pageRequestIntro)!;
    expect(pageRequest.texts.at(-1)).toContain('请只判断以下块：B1、B2');
    expect(t.checker.state.pages).toHaveLength(1);
    expect(t.checker.state.pages[0].markdown).toContain('内容 B1');
    const last = t.service.turns[0];
    expect(last.texts.at(-1)).toContain('请只判断以下块：B3、B4');
    expect(last.images).toEqual(['PAGE:B3,B4']);
    expect(t.checker.state.checks.map((c) => c.tag).sort()).toEqual(['B1', 'B2', 'B3', 'B4']);
    expect(t.checker.uncheckedUnits).toHaveLength(0);
  });

  it('asks for the transcription separately when a page answer has none', async () => {
    const t = setup();
    t.service.omitPageMarkdown = true;
    t.edit(board([stroke('a1', 0, 0), stroke('c1', 0, 1100)]));
    t.checker.setEnabled(true);
    await t.checker.waitUntilIdle();
    expect(t.service.independent.some((r) => r.texts.includes(prompts.transcriptionRequirements))).toBe(true);
    expect(t.checker.state.pages[0].markdown).toContain('内容 B1');
  });

  it('loading a document with 自动检查 on never starts a full check', async () => {
    const t = setup({ state: { enabled: true, nextTag: 1, checks: [], pages: [] } });
    t.checker.load(board([stroke('a1', 0, 0), stroke('b1', 0, 200)]), { enabled: true, nextTag: 1, checks: [], pages: [] });
    await t.checker.waitUntilIdle();
    expect(t.service.requests).toHaveLength(0);
    expect(t.checker.uncheckedUnits).toHaveLength(2);
  });
});

describe('AutoChecker: failures and conversation rebuild', () => {
  it('pauses on an error, shows it, and on retry rebuilds the context with earlier verdicts', async () => {
    const t = setup();
    t.service.issues.set('B1', [WARNING_ISSUE]);
    t.checker.setEnabled(true);
    await t.checker.waitUntilIdle();
    t.write(stroke('a1', 0, 0));
    t.write(stroke('b1', 0, 200));
    await t.checker.waitUntilIdle();

    t.service.failNext = ['服务暂时不可用'];
    t.write(stroke('c1', 0, 400)); // B finished → fails
    await t.checker.waitUntilIdle();
    expect(t.checker.activity).toEqual({ kind: 'failed', message: '服务暂时不可用' });
    expect(t.checker.failureMessage).toBe('服务暂时不可用');
    expect(t.checker.isPaused).toBe(true);

    t.checker.retry();
    await t.checker.waitUntilIdle();
    expect(t.checker.activity.kind).toBe('idle');
    expect(t.service.opened).toBe(2);
    const rebuilt = t.service.turns.at(-1)!;
    expect(rebuilt.conversation).toBe(2);
    expect(rebuilt.texts).toContain(prompts.checkedBlocksHeading);
    expect(rebuilt.texts.some((x) => x.startsWith('此块之前的检查结果：') && x.includes('漏写下标'))).toBe(true);
    expect(rebuilt.images).toEqual(['BLOCK:a1', 'BLOCK:b1']);
    expect(checkOf(t.checker, 'B2')?.strokes).toEqual(['b1']);
  });

  it('switching off cancels the running request and keeps results', async () => {
    const t = setup();
    t.checker.setEnabled(true);
    await t.checker.waitUntilIdle();
    t.write(stroke('a1', 0, 0));
    t.write(stroke('b1', 0, 200));
    await t.checker.waitUntilIdle();
    t.service.hold();
    t.write(stroke('c1', 0, 400));
    await new Promise((r) => setTimeout(r, 0));
    expect(t.checker.activity.kind).toBe('working');
    expect(t.checker.checkingUnits.map((u) => u.strokeIds)).toEqual([['b1']]);
    t.checker.setEnabled(false);
    t.service.release();
    await t.checker.waitUntilIdle();
    expect(t.checker.activity.kind).toBe('idle');
    expect(t.checker.state.checks.map((c) => c.tag)).toEqual(['B1']);
    expect(t.checker.marks).toHaveLength(0);
  });
});

describe('AutoChecker: menu actions', () => {
  it('重新检查已修改的块 re-judges the page from its first edited block in a new conversation', async () => {
    const t = setup();
    t.checker.setEnabled(true);
    await t.checker.waitUntilIdle();
    t.write(stroke('a1', 0, 0));
    t.write(stroke('a2', 60, 0));
    t.write(stroke('b1', 0, 200));
    t.write(stroke('c1', 0, 400));
    await t.checker.waitUntilIdle();
    expect(t.checker.state.checks.map((c) => c.tag)).toEqual(['B1', 'B2']);

    t.edit(board([stroke('a1', 0, 0), stroke('b1', 0, 200), stroke('c1', 0, 400)]));
    expect(t.checker.modifiedUnits).toHaveLength(1);
    expect(t.checker.recheckModified()).toBe(true);
    await t.checker.waitUntilIdle();
    const recheck = t.service.turns.at(-1)!;
    expect(recheck.texts.at(-1)).toBe('B2：'); // block labels follow the instruction
    expect(recheck.texts.some((x) => x.includes('当前页从 B1 起') && x.includes('其中 B1 在上次检查后修改过'))).toBe(true);
    expect(recheck.images).toEqual(['BLOCK:a1', 'BLOCK:b1']); // c1 is being written: left out
    expect(checkOf(t.checker, 'B1')?.strokes).toEqual(['a1']);
    expect(t.checker.modifiedUnits).toHaveLength(0);
  });

  it('检查未检查的块 checks every unchecked block', async () => {
    const state = { enabled: true, nextTag: 1, checks: [], pages: [] };
    const t = setup({ state });
    t.checker.load(board([stroke('a1', 0, 0), stroke('b1', 0, 200), stroke('c1', 0, 400)]), state);
    expect(t.checker.uncheckedUnits).toHaveLength(3);
    expect(t.checker.checkUnchecked()).toBe(true);
    expect(t.checker.uncheckedUnits).toHaveLength(0); // listed as queued now
    expect(t.checker.queuedUnits.length).toBeGreaterThan(0);
    await t.checker.waitUntilIdle();
    expect(t.checker.state.checks.map((c) => c.tag)).toEqual(['B1', 'B2', 'B3']);
    expect(t.checker.uncheckedUnits).toHaveLength(0);
  });

  it('全部重新检查 re-judges everything and keeps 忽略 when the issues are unchanged', async () => {
    const t = setup();
    t.service.issues.set('B1', [ERROR_ISSUE]);
    t.checker.setEnabled(true);
    await t.checker.waitUntilIdle();
    t.write(stroke('a1', 0, 0));
    t.write(stroke('b1', 0, 200));
    t.write(stroke('c1', 0, 400));
    await t.checker.waitUntilIdle();
    expect(t.checker.marks).toEqual([expect.objectContaining({ kind: 'issue', severity: 'error', tag: 'B1' })]);

    t.checker.dismiss('B1');
    expect(checkOf(t.checker, 'B1')?.dismissed).toBe(true);
    expect(t.checker.marks).toHaveLength(0);
    expect(t.states.at(-1)?.checks.find((c) => c.tag === 'B1')?.dismissed).toBe(true);

    expect(t.checker.recheckAll()).toBe(true);
    await t.checker.waitUntilIdle();
    const all = t.service.turns.at(-1)!;
    expect(all.texts.some((x) => x.includes('请结合上文重新判断 B1、B2、B3') || x.includes('重新判断 B1、B2'))).toBe(true);
    expect(checkOf(t.checker, 'B1')?.dismissed).toBe(true); // same issue: still dismissed

    t.service.issues.set('B1', [WARNING_ISSUE]);
    t.checker.recheckAll();
    await t.checker.waitUntilIdle();
    expect(checkOf(t.checker, 'B1')?.dismissed).toBe(false); // new issue: shown again
    expect(t.checker.marks).toEqual([expect.objectContaining({ kind: 'issue', severity: 'warning', tag: 'B1' })]);
  });
});

describe('AutoChecker: marks', () => {
  it('shows red / yellow boxes and one dashed box for an edited flagged block split in two', async () => {
    const t = setup();
    t.service.issues.set('B1', [ERROR_ISSUE]);
    t.checker.setEnabled(true);
    await t.checker.waitUntilIdle();
    t.write(stroke('a1', 0, 0));
    t.write(stroke('a2', 100, 0));
    t.write(stroke('b1', 0, 200));
    await t.checker.waitUntilIdle();
    expect(t.checker.marks).toHaveLength(1);
    expect(t.checker.marks[0]).toMatchObject({ kind: 'issue', severity: 'error', tag: 'B1' });

    // Move a2 into another column: the block splits into two edited parts.
    t.edit(board([stroke('a1', 0, 0), stroke('a2', 600, 0), stroke('b1', 0, 200)]));
    const dashed = t.checker.marks.filter((m) => m.kind === 'modifiedBox');
    expect(dashed).toHaveLength(1);
    expect([...dashed[0].ids].sort()).toEqual(['a1', 'a2']);
    expect(dashed[0].bounds.width).toBeGreaterThan(600);
    expect(t.checker.modifiedUnits).toHaveLength(2);
    expect(t.checker.boundsOfTag('B1')).not.toBeNull();
  });
});

describe('AutoChecker: segmentation changes', () => {
  it('re-checks intact blocks merged by an AI regrouping (open page), keeping the lower tag', async () => {
    const t = setup({ useGroups: true });
    t.checker.setEnabled(true);
    await t.checker.waitUntilIdle();
    t.write(stroke('a1', 0, 0));
    t.write(stroke('b1', 0, 200));
    t.write(stroke('c1', 0, 400));
    await t.checker.waitUntilIdle();
    expect(t.checker.state.checks.map((c) => c.tag)).toEqual(['B1', 'B2']);
    const before = t.service.requests.length;

    // AI 识别分块 merges A and B (same strokes, new groups).
    t.edit({ ...t.board, groups: [{ strokes: ['a1', 'b1'], kind: 'formula' }] });
    await t.checker.waitUntilIdle();
    expect(t.service.requests.length).toBeGreaterThan(before);
    expect(t.checker.state.checks.map((c) => c.tag)).toEqual(['B1']);
    expect(checkOf(t.checker, 'B1')?.strokes).toEqual(['a1', 'b1']);
  });

  it('does not re-check regrouped blocks the user had edited', async () => {
    const t = setup({ useGroups: true });
    t.checker.setEnabled(true);
    await t.checker.waitUntilIdle();
    t.write(stroke('a1', 0, 0));
    t.write(stroke('a2', 60, 0));
    t.write(stroke('b1', 0, 200));
    t.write(stroke('c1', 0, 400));
    await t.checker.waitUntilIdle();
    t.edit(board([stroke('a1', 0, 0), stroke('b1', 0, 200), stroke('c1', 0, 400)])); // edit A
    const before = t.service.requests.length;
    t.edit({ ...t.board, groups: [{ strokes: ['a1', 'b1'], kind: 'text' }] });
    await t.checker.waitUntilIdle();
    expect(t.service.requests.length).toBe(before);
    expect(t.checker.modifiedUnits.map((u) => [...unitIds(u)].sort())).toEqual([['a1', 'b1']]);
  });
});

// MARK: - References (L0 + fixed L1, L2 switch and revocation)

class RecordingCheckService extends ScriptedCheckService {
  readonly accesses: Array<CheckToolAccess | undefined> = [];
  readonly requestAccesses: Array<CheckToolAccess | undefined> = [];
  readonly conversations: ModelConversation[] = [];
  override async openCheckConversation(_signal?: AbortSignal, access?: CheckToolAccess): Promise<ModelConversation> {
    this.accesses.push(access);
    const conversation = await super.openCheckConversation();
    this.conversations.push(conversation);
    return conversation;
  }
  override sendCheckRequest(parts: PromptPart[], _signal?: AbortSignal, access?: CheckToolAccess): Promise<string> {
    this.requestAccesses.push(access);
    return super.sendCheckRequest(parts);
  }
}

/** References whose reader page moves on every L1 call (the student browsing the panel). */
function browsingReferences() {
  let page = 0;
  let l1Calls = 0;
  const frozen: FrozenReferenceSnapshot = {
    hasItems: () => true,
    buildL0Context: async () => ({ refs: [], text: '【参考资料清单】共 1 份。\n- ref_1 · book.pdf（PDF，9 页）' }),
    buildL1Evidence: async () => {
      l1Calls += 1;
      page += 1;
      return { parts: [textPart(`【参考资料 ref_1 第 ${page} 页】`), pngPart(`REFPAGE${page}`)], sources: [{ refId: 'ref_1', name: 'book.pdf', kind: 'page-image', page }] };
    },
    sandboxEntries: () => [{ refId: 'ref_1', sourcePath: '/b/book.pdf', relativePath: 'book.pdf' }],
    listRefs: () => [{ refId: 'ref_1', name: 'book.pdf', kind: 'pdf', available: true }],
    getOutline: async () => [],
    searchText: async () => [],
    readTextSlice: async () => ({ refId: 'ref_1', name: 'book.pdf', start: 0, end: 0, total: 0, text: '' }),
    renderPdfPage: async () => {
      throw new Error('unused');
    },
  };
  return { frozen, l1Calls: () => l1Calls };
}

function referenceSetup(context: () => CheckReferenceContext | null) {
  const service = new RecordingCheckService(engine.aiPrompts);
  const checker = new AutoChecker({ engine, service, renderer: fakeRenderer(), pageOptions: () => ({ maxSide: 2000 }), referenceContext: context });
  let current: Board = board([]);
  checker.load(current, undefined);
  const write = (s: StrokeRecord) => {
    current = { ...current, strokes: [...current.strokes, s] };
    checker.boardDidChange(current, s.id);
  };
  return { service, checker, write };
}

describe('AutoChecker: reference context', () => {
  it('fixes L0 + one L1 snapshot in the first turn; later turns never add reference pages', async () => {
    const refs = browsingReferences();
    const t = referenceSetup(() => ({ frozen: refs.frozen, allowTools: false }));
    t.checker.setEnabled(true);
    await t.checker.waitUntilIdle();
    t.write(stroke('a1', 0, 0));
    t.write(stroke('b1', 0, 200)); // A finished → first turn
    await t.checker.waitUntilIdle();
    t.write(stroke('c1', 0, 400)); // B finished → second turn, same conversation
    await t.checker.waitUntilIdle();

    expect(t.service.opened).toBe(1);
    const [first, second] = t.service.turns;
    expect(first.texts[0]).toBe(prompts.conversationIntro);
    expect(first.texts[1]).toContain('<reference_context>');
    expect(first.texts[1]).toContain('不要调用任何工具');
    expect(first.images).toEqual(['REFPAGE1', 'BLOCK:a1']);
    expect(second.texts.some((x) => x.includes('<reference_context>'))).toBe(false);
    expect(second.images).toEqual(['BLOCK:b1']);
    expect(refs.l1Calls()).toBe(1);
    expect(t.service.accesses).toEqual([undefined]);
  });

  it('page requests (whole-page check) carry the references too', async () => {
    const refs = browsingReferences();
    const t = referenceSetup(() => ({ frozen: refs.frozen, allowTools: false }));
    t.write(stroke('a1', 0, 0));
    t.write(stroke('b1', 0, 1200)); // two pages: the first is checked and fixed by a page request
    t.checker.setEnabled(true);
    await t.checker.waitUntilIdle();
    const page = t.service.independent.find((r) => r.texts.includes(prompts.pageRequestIntro))!;
    expect(page.texts[1]).toContain('<reference_context>');
    expect(page.images[0]).toMatch(/^REFPAGE/);
  });

  it('with tools on (ACP): the sandbox opens the conversation and 「不要调用任何工具」 is lifted', async () => {
    const refs = browsingReferences();
    let prepared = 0;
    const t = referenceSetup(() => ({
      frozen: refs.frozen,
      allowTools: true,
      isAcp: true,
      prepareSandbox: async () => {
        prepared += 1;
        return { sandboxDir: '/tmp/Sumink-ACP/docs/d/ref', sandboxPaths: ['ref_1：/tmp/Sumink-ACP/docs/d/ref/book.pdf'] };
      },
    }));
    t.checker.setEnabled(true);
    await t.checker.waitUntilIdle();
    t.write(stroke('a1', 0, 0));
    t.write(stroke('b1', 0, 200));
    await t.checker.waitUntilIdle();
    expect(prepared).toBe(1);
    expect(t.service.accesses).toEqual([{ sandboxDir: '/tmp/Sumink-ACP/docs/d/ref' }]);
    const first = t.service.turns[0];
    expect(first.texts.join('\n')).not.toContain('不要调用任何工具');
    expect(first.texts[1]).toContain('/tmp/Sumink-ACP/docs/d/ref/book.pdf');
  });

  it('with tools on (API): conversations stay tool-free, page requests get the tool loop source', async () => {
    const refs = browsingReferences();
    const t = referenceSetup(() => ({ frozen: refs.frozen, allowTools: true, isAcp: false }));
    t.write(stroke('a1', 0, 0));
    t.write(stroke('b1', 0, 1200));
    t.checker.setEnabled(true);
    await t.checker.waitUntilIdle();
    expect(t.service.requestAccesses[0]).toEqual({ toolSource: refs.frozen });
    expect(t.service.accesses.every((a) => a === undefined)).toBe(true);
  });

  it('revoking tools closes the sandboxed conversation now; the next check starts without tools', async () => {
    const refs = browsingReferences();
    let allowTools = true;
    const t = referenceSetup(() => ({
      frozen: refs.frozen,
      allowTools,
      isAcp: true,
      prepareSandbox: async () => ({ sandboxDir: '/tmp/Sumink-ACP/docs/d/ref', sandboxPaths: [] }),
    }));
    t.checker.setEnabled(true);
    await t.checker.waitUntilIdle();
    t.write(stroke('a1', 0, 0));
    t.write(stroke('b1', 0, 200));
    await t.checker.waitUntilIdle();
    expect(t.service.conversations[0].isUsable).toBe(true);

    allowTools = false;
    t.checker.revokeReferenceTools();
    expect(t.service.conversations[0].isUsable).toBe(false);

    t.write(stroke('c1', 0, 400));
    await t.checker.waitUntilIdle();
    expect(t.service.opened).toBe(2);
    expect(t.service.accesses[1]).toBeUndefined();
    const latest = t.service.turns.at(-1)!;
    expect(latest.texts[1]).toContain('不要调用任何工具');
  });

  it('revoking while a sandboxed request is running cancels it and checks again without tools', async () => {
    const refs = browsingReferences();
    let allowTools = true;
    const t = referenceSetup(() => ({
      frozen: refs.frozen,
      allowTools,
      isAcp: true,
      prepareSandbox: async () => ({ sandboxDir: '/tmp/Sumink-ACP/docs/d/ref', sandboxPaths: [] }),
    }));
    t.checker.setEnabled(true);
    await t.checker.waitUntilIdle();
    t.service.hold();
    t.write(stroke('a1', 0, 0));
    t.write(stroke('b1', 0, 200));
    await new Promise((r) => setTimeout(r, 0));
    expect(t.service.turns).toHaveLength(1);
    allowTools = false;
    t.checker.revokeReferenceTools();
    t.service.release();
    await t.checker.waitUntilIdle();
    expect(t.service.opened).toBe(2);
    expect(t.service.accesses[1]).toBeUndefined();
    expect(checkOf(t.checker, 'B1')?.strokes).toEqual(['a1']);
  });
});
