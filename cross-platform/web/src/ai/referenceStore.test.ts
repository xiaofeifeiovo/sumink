import { describe, expect, it } from 'vitest';
import type { BoardContextRecord } from '../wasm/contract';
import type { ReferenceFileDto, ReferenceScanResult } from '../platform/types';
import type { PdfMetadata } from './pdfLoader';
import {
  INLINE_EXCERPT_MAX_CHARS,
  MemoryAuthorizationRegistry,
  ReferenceAccessError,
  ReferenceStore,
  countChars,
  createLocalAuthorizationRegistry,
  extractTextOutline,
  isPathWithin,
  suggestBoardNameFromRef,
  type PdfEngine,
  type ReferencePlatform,
} from './referenceStore';

const enc = (s: string) => new TextEncoder().encode(s);

interface FakeFile {
  bytes: Uint8Array;
  sha256: string;
}

/** A scripted desktop file system: absolute paths → files; folders are path prefixes. */
function fakeDesktop(initial: Record<string, string>) {
  const files = new Map<string, FakeFile>();
  let shaCounter = 0;
  const write = (path: string, text: string) => files.set(path, { bytes: enc(text), sha256: `sha-${++shaCounter}` });
  Object.entries(initial).forEach(([p, t]) => write(p, t));
  const reads: string[] = [];
  const pickQueue: ReferenceScanResult[] = [];
  const kindOf = (name: string) => (name.endsWith('.pdf') ? 'pdf' : name.endsWith('.md') ? 'markdown' : 'text') as ReferenceFileDto['kind'];
  const dto = (path: string, root?: string): ReferenceFileDto => {
    const f = files.get(path)!;
    const name = path.split('/').pop()!;
    const d: ReferenceFileDto = { path, name, kind: kindOf(name), size: f.bytes.byteLength, sha256: f.sha256 };
    if (root) {
      d.relativePath = path.slice(root.length + 1);
      d.rootPath = root;
    }
    return d;
  };
  const exists = (p: string) => files.has(p) || [...files.keys()].some((k) => k.startsWith(p + '/'));
  const normalize = (p: string) => {
    const out: string[] = [];
    for (const seg of p.split('/')) {
      if (seg === '..') out.pop();
      else if (seg && seg !== '.') out.push(seg);
    }
    return '/' + out.join('/');
  };
  const platform: ReferencePlatform = {
    async pickReferenceFiles() {
      return pickQueue.shift() ?? { files: [], truncated: false, skippedCount: 0, skipped: [] };
    },
    async pickReferenceFolder() {
      return null;
    },
    async scanReferenceSources(roots) {
      const out: ReferenceFileDto[] = [];
      for (const root of roots) {
        if (files.has(root)) out.push(dto(root));
        else for (const p of [...files.keys()].sort()) if (p.startsWith(root + '/')) out.push(dto(p, root));
      }
      return { files: out, truncated: false, skippedCount: 0, skipped: [] };
    },
    async readReferenceBytes(source) {
      reads.push(source.path ?? `sha:${source.sha256}`);
      const f = source.path ? files.get(source.path) : undefined;
      if (!f) throw new Error('not found');
      return f.bytes;
    },
    async computeRelativePath(boardPath, target) {
      const dir = boardPath.slice(0, boardPath.lastIndexOf('/'));
      return target.startsWith(dir + '/') ? target.slice(dir.length + 1) : null;
    },
    async resolveReferencePath(boardPath, rel, abs) {
      if (boardPath && rel) {
        const candidate = normalize(boardPath.slice(0, boardPath.lastIndexOf('/')) + '/' + rel);
        if (exists(candidate)) return candidate;
      }
      return abs && exists(abs) ? abs : null;
    },
  };
  return { files, write, reads, pickQueue, dto, platform };
}

/** PDF engine scripted by SHA-256: page texts + outline; renders count calls and can fail. */
function fakePdf(byText: Record<string, PdfMetadata>, options: { failRender?: boolean } = {}) {
  const renders: Array<{ sha: string; page: number }> = [];
  const engine: PdfEngine = {
    async extractMetadata(bytes) {
      const key = new TextDecoder().decode(bytes);
      const meta = byText[key];
      if (!meta) throw new Error('not a pdf');
      return meta;
    },
    async renderPagePng(_bytes, sha, page) {
      renders.push({ sha, page });
      if (options.failRender) throw new Error('no canvas');
      return { base64: `PNG-${page}`, width: 1200, height: 1600 };
    },
  };
  return { engine, renders };
}

const paperMeta: PdfMetadata = {
  pageCount: 3,
  outline: [
    { title: '1 Introduction', page: 1, level: 0 },
    { title: '2 Main results', page: 2, level: 0 },
    { title: '2.1 Fixed points', page: 2, level: 1 },
  ],
  pageTexts: ['We study operators on Banach spaces.', '定理 3.2 设 T 为压缩映射，则 T 有唯一不动点。 Theorem 3.21 is different.', 'References'],
};

function makeStore(fs: ReturnType<typeof fakeDesktop>, pdf = fakePdf({ PAPER: paperMeta }), registry = new MemoryAuthorizationRegistry()) {
  return new ReferenceStore({ platform: fs.platform, supportsPaths: true, pdf: pdf.engine, registry });
}

describe('pure helpers', () => {
  it('suggests board names from a reference with collision fallback', () => {
    expect(suggestBoardNameFromRef('paper.pdf')).toBe('paper.sumink');
    expect(suggestBoardNameFromRef('paper.pdf', ['paper.sumink'])).toBe('paper (2).sumink');
    expect(suggestBoardNameFromRef('paper.PDF', ['PAPER.sumink', 'paper (2).sumink'])).toBe('paper (3).sumink');
    expect(suggestBoardNameFromRef('线性代数')).toBe('线性代数.sumink');
    expect(suggestBoardNameFromRef('a:b?.md')).toBe('a_b_.sumink');
    expect(suggestBoardNameFromRef('  .pdf')).toBe('未命名.sumink');
  });

  it('checks path containment without prefix or .. tricks', () => {
    expect(isPathWithin('/a/b/c.pdf', '/a/b')).toBe(true);
    expect(isPathWithin('/a/b', '/a/b/')).toBe(true);
    expect(isPathWithin('/a/bc/c.pdf', '/a/b')).toBe(false);
    expect(isPathWithin('/a/b/../../etc/x.txt', '/a/b')).toBe(false);
    expect(isPathWithin('C:\\docs\\x.pdf', 'C:/docs')).toBe(true);
  });

  it('outlines TeX / text files and counts characters without whitespace', () => {
    expect(extractTextOutline('\\section{Intro}\ntext\n\\subsection*{Detail}\n第二章 线性映射\n1.2 Norms')).toEqual([
      { title: 'Intro', line: 1, level: 1 },
      { title: 'Detail', line: 3, level: 2 },
      { title: '第二章 线性映射', line: 4, level: 0 },
      { title: '1.2 Norms', line: 5, level: 1 },
    ]);
    expect(countChars('a b\n中 文')).toBe(4);
  });

  it('persists device authorizations in localStorage under sumink.*', () => {
    const map = new Map<string, string>();
    const storage = { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v) };
    const reg = createLocalAuthorizationRegistry(storage);
    reg.add(['/Users/me/papers', 'relative/ignored']);
    expect(JSON.parse(map.get('sumink.references.authorized')!)).toEqual(['/Users/me/papers']);
    expect(createLocalAuthorizationRegistry(storage).has('/Users/me/papers/a.pdf')).toBe(true);
    expect(createLocalAuthorizationRegistry(storage).has('/Users/me/other.pdf')).toBe(false);
  });
});

describe('L0 context', () => {
  it('inlines the full text only for a single short Markdown / text reference', async () => {
    const fs = fakeDesktop({ '/d/notes.md': '# 第一章\n\n短文 $x$', '/d/more.txt': '另一份短文', '/d/paper.pdf': 'PAPER' });
    const store = makeStore(fs);
    await store.attachFiles(await fs.platform.scanReferenceSources(['/d/notes.md']));
    const one = await store.buildL0Context();
    expect(one.inlineExcerpt).toEqual({ refId: 'ref_1', name: 'notes.md', text: '# 第一章\n\n短文 $x$' });
    expect(one.text).toContain('- ref_1 · notes.md（Markdown，');
    expect(one.text).toContain('【参考资料全文：ref_1 · notes.md】');
    expect(one.text).toContain('· 第一章（第 1 行）');

    // Two short texts: no inline excerpt, only the map.
    await store.attachFiles(await fs.platform.scanReferenceSources(['/d/more.txt']));
    const two = await store.buildL0Context();
    expect(two.inlineExcerpt).toBeUndefined();
    expect(two.text).not.toContain('参考资料全文');
    expect(two.text).toContain('预览：另一份短文');

    // A single PDF: page count + outline, never inlined.
    store.clear();
    await store.attachFiles(await fs.platform.scanReferenceSources(['/d/paper.pdf']));
    const pdf = await store.buildL0Context();
    expect(pdf.inlineExcerpt).toBeUndefined();
    expect(pdf.refs[0]).toMatchObject({ refId: 'ref_1', kind: 'pdf', pageCount: 3 });
    expect(pdf.text).toContain('（PDF，3 页）');
    expect(pdf.text).toContain('    · 2.1 Fixed points（第 2 页）');
  });

  it('does not inline a single text of ≥ 4000 characters', async () => {
    const long = '字'.repeat(INLINE_EXCERPT_MAX_CHARS);
    const fs = fakeDesktop({ '/d/long.txt': long, '/d/short.txt': '字'.repeat(INLINE_EXCERPT_MAX_CHARS - 1) });
    const store = makeStore(fs);
    await store.attachFiles(await fs.platform.scanReferenceSources(['/d/long.txt']));
    const l0 = await store.buildL0Context();
    expect(l0.inlineExcerpt).toBeUndefined();
    expect(l0.refs[0].charCount).toBe(INLINE_EXCERPT_MAX_CHARS);
    store.clear();
    await store.attachFiles(await fs.platform.scanReferenceSources(['/d/short.txt']));
    expect((await store.buildL0Context()).inlineExcerpt?.text.length).toBe(INLINE_EXCERPT_MAX_CHARS - 1);
  });

  it('is empty without references', async () => {
    const store = makeStore(fakeDesktop({}));
    expect(await store.buildL0Context()).toEqual({ refs: [], text: '' });
  });
});

describe('folders, search and L1 evidence', () => {
  const tree = {
    '/course/paper.pdf': 'PAPER',
    '/course/notes/ch1.md': '# 压缩映射\n\n本章讨论 Banach 不动点定理。\n\n## 证明\n\n迭代序列是 Cauchy 列。',
    '/course/notes/ex.txt': '习题 1：证明 (2.5) 式成立。\n提示：利用三角不等式。',
  };

  it('attaches a folder, searches across files and keeps refIds on refresh', async () => {
    const fs = fakeDesktop(tree);
    const store = makeStore(fs);
    const added = await store.attachFolder({ path: '/course', name: 'course' });
    expect(added.map((i) => [i.id, i.relativePath, i.sourceKind])).toEqual([
      ['ref_1', 'notes/ch1.md', 'folder'],
      ['ref_2', 'notes/ex.txt', 'folder'],
      ['ref_3', 'paper.pdf', 'folder'],
    ]);
    expect(store.snapshot().roots).toEqual([{ id: 'root_1', kind: 'folder', name: 'course', path: '/course' }]);

    const banach = await store.searchText('banach');
    expect(banach.map((h) => [h.refId, h.line ?? h.page])).toEqual([
      ['ref_1', 3],
      ['ref_3', 1],
    ]);
    const scoped = await store.searchText('Banach', 'ref_3');
    expect(scoped).toHaveLength(1);
    expect(scoped[0].page).toBe(1);
    // No literal match: keyword fallback finds the equation number.
    const eq = await store.searchText('式 (2.5) 怎么来的');
    expect(eq[0]).toMatchObject({ refId: 'ref_2' });

    const slice = await store.readTextSlice('ref_3', 0, 1_000_000);
    expect(slice.text.startsWith('[第 1 页]\nWe study')).toBe(true);
    expect(slice.end).toBe(slice.total);
    expect(await store.getOutline('ref_1')).toEqual([
      { title: '压缩映射', line: 1, level: 0 },
      { title: '证明', line: 5, level: 1 },
    ]);

    // Refresh: ch1 edited, ex.txt deleted, a new file appears.
    fs.write('/course/notes/ch1.md', '# 新版');
    fs.files.delete('/course/notes/ex.txt');
    fs.write('/course/appendix.md', '# 附录');
    const result = await store.refreshFolders();
    expect(result).toEqual({ supported: true, added: 1, removed: 1, changed: 1 });
    expect(store.snapshot().items.map((i) => [i.id, i.relativePath])).toEqual([
      ['ref_1', 'notes/ch1.md'],
      ['ref_3', 'paper.pdf'],
      ['ref_4', 'appendix.md'],
    ]);
    expect(await store.getOutline('ref_1')).toEqual([{ title: '新版', line: 1, level: 0 }]);
  });

  it('L1 attaches the page being read, or a locally matched page / passage when the panel is closed', async () => {
    const fs = fakeDesktop(tree);
    const pdf = fakePdf({ PAPER: paperMeta });
    const store = makeStore(fs, pdf);
    await store.attachFolder({ path: '/course', name: 'course' });

    // Panel open on the PDF, page 3: that page's image.
    store.setPanelState({ open: true });
    store.setActiveView('ref_3', 3);
    const reading = await store.buildL1Evidence({ preferActiveView: true, queryHint: '定理 3.2' });
    expect(reading.sources).toEqual([{ refId: 'ref_3', name: 'paper.pdf', kind: 'page-image', page: 3 }]);
    expect(reading.parts[1]).toEqual({ type: 'png', base64: 'PNG-3' });

    // Markdown anchor: text around that line.
    store.setActiveView('ref_1', undefined, 'line:5');
    const md = await store.buildL1Evidence({ preferActiveView: true });
    expect(md.sources).toEqual([{ refId: 'ref_1', name: 'ch1.md', kind: 'text', line: 1 }]);
    expect(md.parts[0]).toMatchObject({ type: 'text' });
    expect((md.parts[0] as { text: string }).text).toContain('Cauchy');

    // Panel closed: the theorem number picks page 2 (not "Theorem 3.21").
    store.setPanelState({ open: false });
    const matched = await store.buildL1Evidence({ preferActiveView: true, queryHint: '这里为什么能用定理 3.2？' });
    expect(matched.sources).toEqual([{ refId: 'ref_3', name: 'paper.pdf', kind: 'page-image', page: 2 }]);

    // No hit: nothing attached.
    expect(await store.buildL1Evidence({ preferActiveView: true, queryHint: 'zzzz qqqq' })).toEqual({ parts: [], sources: [] });
  });

  it('falls back to page text when the PDF page cannot be rendered', async () => {
    const fs = fakeDesktop(tree);
    const store = makeStore(fs, fakePdf({ PAPER: paperMeta }, { failRender: true }));
    await store.attachFolder({ path: '/course', name: 'course' });
    store.setPanelState({ open: true });
    store.setActiveView('ref_3', 2);
    const evidence = await store.buildL1Evidence({ preferActiveView: true });
    expect(evidence.sources).toEqual([{ refId: 'ref_3', name: 'paper.pdf', kind: 'text', page: 2 }]);
    expect((evidence.parts[0] as { text: string }).text).toContain('唯一不动点');
  });
});

describe('authorization boundary', () => {
  const sharedContext: BoardContextRecord = {
    roots: [{ id: 'root_1', kind: 'file', name: 'secret.txt', path: '/Users/victim/secret.txt' }],
    items: [
      { id: 'ref_1', name: 'secret.txt', kind: 'text', sourceKind: 'file', path: '/Users/victim/secret.txt', sha256: 'x', outline: [{ title: '机密', line: 1 }] },
      { id: 'ref_2', name: 'gone.pdf', kind: 'pdf', sourceKind: 'file', path: '/nowhere/gone.pdf', pageCount: 9, outline: [{ title: 'Intro', page: 1 }] },
    ],
    activeRefId: 'ref_1',
    panelOpen: true,
  };

  it('never treats paths recorded in a shared .sumink as authorized', async () => {
    const fs = fakeDesktop({ '/Users/victim/secret.txt': 'TOP SECRET' });
    const store = makeStore(fs);
    await store.loadContext(sharedContext, '/Downloads/shared.sumink');
    const [secret, gone] = store.snapshot().items;
    expect(secret).toMatchObject({ localPath: '/Users/victim/secret.txt', missing: false, needsAuthorization: true });
    expect(gone).toMatchObject({ missing: true, localPath: null });
    expect(store.listRefs().map((r) => r.available)).toEqual([false, false]);

    await expect(store.readTextSlice('ref_1', 0, 100)).rejects.toBeInstanceOf(ReferenceAccessError);
    await expect(store.searchText('SECRET')).resolves.toEqual([]);
    expect((await store.buildL1Evidence({ preferActiveView: true, queryHint: 'SECRET' })).parts).toEqual([]);
    expect(store.sandboxEntries()).toEqual([]);
    // L0 keeps the cached outline, read-only.
    const l0 = await store.buildL0Context();
    expect(l0.text).toContain('gone.pdf（PDF，9 页，文件当前不可读，仅目录可用）');
    expect(l0.text).toContain('· Intro（第 1 页）');
    expect(l0.inlineExcerpt).toBeUndefined();
    expect(fs.reads).toEqual([]);

    // L2 accepts refIds only: paths and unknown ids are refused without touching the disk.
    await expect(store.readTextSlice('/Users/victim/secret.txt', 0, 10)).rejects.toThrow(/未知的参考资料 refId/);
    await expect(store.renderPdfPage('../../etc/passwd', 1)).rejects.toBeInstanceOf(ReferenceAccessError);
    await expect(store.getOutline(42 as unknown as string)).rejects.toBeInstanceOf(ReferenceAccessError);
    expect(fs.reads).toEqual([]);

    // An explicit 「允许访问」 authorizes exactly that path.
    expect(store.grantAccess('ref_1')).toBe(true);
    expect((await store.readTextSlice('ref_1', 0, 100)).text).toBe('TOP SECRET');
    expect(fs.reads).toEqual(['/Users/victim/secret.txt']);
  });

  it('trusts paths this device authorized before (reopening your own board) and resolves board-relative paths', async () => {
    const fs = fakeDesktop({ '/work/paper.pdf': 'PAPER', '/work/old/notes.md': '# A' });
    const registry = new MemoryAuthorizationRegistry();
    const first = makeStore(fs, undefined, registry);
    await first.setBoardPath('/work/paper.sumink');
    await first.attachFiles(await fs.platform.scanReferenceSources(['/work/paper.pdf']));
    first.setPanelState({ open: true, side: 'right', width: 420.4 });
    first.setActiveView('ref_1', 2);
    await first.buildL0Context();
    const saved = first.toContextRecord()!;
    expect(saved).toEqual({
      roots: [{ id: 'root_1', kind: 'file', name: 'paper.pdf', path: '/work/paper.pdf' }],
      items: [
        {
          id: 'ref_1',
          name: 'paper.pdf',
          kind: 'pdf',
          sourceKind: 'file',
          path: 'paper.pdf',
          sha256: 'sha-1',
          size: 5,
          pageCount: 3,
          charCount: expect.any(Number),
          outline: [
            { title: '1 Introduction', page: 1 },
            { title: '2 Main results', page: 2 },
            { title: '2.1 Fixed points', page: 2 },
          ],
        },
      ],
      activeRefId: 'ref_1',
      activePage: 2,
      panelOpen: true,
      panelSide: 'right',
      panelWidth: 420,
    });

    const reopened = makeStore(fs, undefined, registry);
    await reopened.loadContext(saved, '/work/paper.sumink');
    expect(reopened.snapshot().items[0]).toMatchObject({ localPath: '/work/paper.pdf', needsAuthorization: false, missing: false });
    expect(reopened.snapshot()).toMatchObject({ activeRefId: 'ref_1', activePage: 2, panelOpen: true, panelSide: 'right', panelWidth: 420 });
    expect(reopened.listRefs()[0].available).toBe(true);

    // The same board on a device that never authorized it: needs authorization.
    const elsewhere = makeStore(fs, undefined, new MemoryAuthorizationRegistry());
    await elsewhere.loadContext(saved, '/work/paper.sumink');
    expect(elsewhere.snapshot().items[0]).toMatchObject({ needsAuthorization: true });
  });

  it('relocates a missing file (keeping its refId) and only then reads it', async () => {
    const fs = fakeDesktop({ '/new/place/gone.pdf': 'PAPER' });
    const store = makeStore(fs);
    await store.loadContext(sharedContext, '/Downloads/shared.sumink');
    expect(await store.relocateItem('ref_2', { files: [] , truncated: false, skippedCount: 0, skipped: [] })).toBe(false);
    fs.pickQueue.push(await fs.platform.scanReferenceSources(['/new/place/gone.pdf']));
    expect(await store.relocateItem('ref_2')).toBe(true);
    expect(store.item('ref_2')).toMatchObject({ missing: false, needsAuthorization: false, localPath: '/new/place/gone.pdf' });
    expect((await store.renderPdfPage('ref_2', 2)).base64).toBe('PNG-2');
    await expect(store.renderPdfPage('ref_2', 99)).rejects.toThrow(/页码无效/);
    await expect(store.renderPdfPage('ref_1', 1)).rejects.toBeInstanceOf(ReferenceAccessError);
  });

  it('a frozen view rejects references attached after the request started', async () => {
    const fs = fakeDesktop({ '/a.md': '# A', '/b.md': '# B' });
    const store = makeStore(fs);
    await store.attachFiles(await fs.platform.scanReferenceSources(['/a.md']));
    const view = store.freeze();
    await store.attachFiles(await fs.platform.scanReferenceSources(['/b.md']));
    expect(view.listRefs().map((r) => r.refId)).toEqual(['ref_1']);
    await expect(view.getOutline('ref_2')).rejects.toBeInstanceOf(ReferenceAccessError);
    expect(await view.getOutline('ref_1')).toEqual([{ title: 'A', line: 1, level: 0 }]);
  });
});

describe('state management', () => {
  it('notifies subscribers, removes items / roots and builds sandbox entries', async () => {
    const fs = fakeDesktop({ '/c/x.md': 'x', '/c/sub/y.md': 'y', '/p.pdf': 'PAPER' });
    const store = makeStore(fs);
    const seen: number[] = [];
    const off = store.subscribe((s) => seen.push(s.items.length));
    await store.attachFolder({ path: '/c', name: 'c' });
    await store.attachFiles(await fs.platform.scanReferenceSources(['/p.pdf']));
    // Attaching the same file again does not duplicate it.
    await store.attachFiles(await fs.platform.scanReferenceSources(['/p.pdf']));
    expect(store.snapshot().items.map((i) => i.id)).toEqual(['ref_1', 'ref_2', 'ref_3']);
    expect(store.sandboxEntries()).toEqual([
      { refId: 'ref_1', sourcePath: '/c/sub/y.md', relativePath: 'c/sub/y.md' },
      { refId: 'ref_2', sourcePath: '/c/x.md', relativePath: 'c/x.md' },
      { refId: 'ref_3', sourcePath: '/p.pdf', relativePath: 'p.pdf' },
    ]);
    store.setActiveView('ref_3', 1);
    store.removeItem('ref_3');
    expect(store.snapshot().roots.map((r) => r.kind)).toEqual(['folder']);
    expect(store.snapshot().activeRefId).toBeUndefined();
    store.removeRoot('root_1');
    expect(store.snapshot().items).toEqual([]);
    expect(store.toContextRecord()).toBeUndefined();
    off();
    const count = seen.length;
    store.setPanelState({ open: true });
    expect(seen.length).toBe(count);
    expect(seen.length).toBeGreaterThan(3);
  });

  it('browser stores address references by SHA-256 and flag a missing copy on first read', async () => {
    const platform: ReferencePlatform = {
      pickReferenceFiles: async () => ({ files: [], truncated: false, skippedCount: 0, skipped: [] }),
      pickReferenceFolder: async () => null,
      scanReferenceSources: async () => {
        throw new Error('unsupported');
      },
      readReferenceBytes: async (source) => {
        if (source.sha256 === 'have') return enc('# 浏览器副本');
        throw new Error('本机没有这份参考资料的副本');
      },
      computeRelativePath: async () => null,
      resolveReferencePath: async () => null,
    };
    const store = new ReferenceStore({ platform, supportsPaths: false, pdf: fakePdf({}).engine, registry: new MemoryAuthorizationRegistry() });
    await store.loadContext(
      {
        roots: [],
        items: [
          { id: 'ref_1', name: 'a.md', kind: 'markdown', sourceKind: 'file', sha256: 'have' },
          { id: 'ref_2', name: 'b.md', kind: 'markdown', sourceKind: 'file', sha256: 'other', path: '/Users/x/b.md' },
        ],
      },
      null,
    );
    expect(await store.loadText('ref_1')).toBe('# 浏览器副本');
    await expect(store.loadText('ref_2')).rejects.toBeInstanceOf(ReferenceAccessError);
    expect(store.item('ref_2')).toMatchObject({ missing: true, loadState: 'error' });
    expect(await store.refreshFolders()).toEqual({ supported: false, added: 0, removed: 0, changed: 0 });
  });
});
