import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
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
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

interface FakeFile {
  bytes: Uint8Array;
  sha256: string;
}

/** A scripted desktop file system: absolute paths → files; folders are path prefixes. */
function fakeDesktop(initial: Record<string, string>) {
  const files = new Map<string, FakeFile>();
  const write = (path: string, text: string) => files.set(path, { bytes: enc(text), sha256: sha(text) });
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
    // ref_1 and ref_2 were the removed files: their ids are not used again.
    expect(pdf.refs[0]).toMatchObject({ refId: 'ref_3', kind: 'pdf', pageCount: 3 });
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
    expect(result).toEqual({ supported: true, added: 1, removed: 1, changed: 1, unavailable: [] });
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

    // The reader panel writes `L<line>`: the passage being read is sent, not the top of the file.
    fs.write('/course/long.md', Array.from({ length: 400 }, (_, i) => `第 ${i + 1} 行：一些足够长的正文内容。`).join('\n'));
    await store.refreshFolders();
    const long = store.snapshot().items.find((i) => i.name === 'long.md')!;
    store.setActiveView(long.id, undefined, 'L300');
    const deep = await store.buildL1Evidence({ preferActiveView: true });
    expect((deep.parts[0] as { text: string }).text).toContain('第 300 行');
    expect((deep.parts[0] as { text: string }).text).not.toContain('第 1 行：');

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
          sha256: sha('PAPER'),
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

  describe('撤销', () => {
    /** `localStorage`, and the store as it comes up on every start of the app. */
    function device(files: Record<string, string>) {
      const fs = fakeDesktop(files);
      const map = new Map<string, string>();
      let full = false;
      const storage = {
        getItem: (k: string) => map.get(k) ?? null,
        setItem: (k: string, v: string) => {
          if (full) throw new DOMException('full', 'QuotaExceededError');
          map.set(k, v);
        },
      };
      return {
        fs,
        saved: () => JSON.parse(map.get('sumink.references.authorized') ?? '[]') as string[],
        fill: () => (full = true),
        start: () => new ReferenceStore({ platform: fs.platform, supportsPaths: true, pdf: fakePdf({ PAPER: paperMeta }).engine, registry: createLocalAuthorizationRegistry(storage) }),
      };
    }

    it('forgets a folder in memory, in localStorage and for this session, and drops what was read', async () => {
      const d = device({ '/work/a.md': '# A', '/work/sub/b.pdf': 'PAPER', '/other/c.md': '# C' });
      const store = d.start();
      await store.attachFolder({ path: '/work', name: 'work' });
      await store.attachFiles(await d.fs.platform.scanReferenceSources(['/other/c.md']));
      expect(store.authorizedPathList()).toEqual(['/other/c.md', '/work']);
      expect((await store.readTextSlice('ref_1', 0, 10)).text).toBe('# A');
      await store.renderPdfPage('ref_2', 1);
      const request = store.freezeSnapshot(); // already under way
      expect(request.sandboxEntries().map((e) => e.refId)).toEqual(['ref_1', 'ref_2', 'ref_3']);
      const context = store.toContextRecord();

      expect(store.revokeAuthorization('/work')).toEqual({ lost: ['ref_1', 'ref_2'], saved: true });
      expect(store.item('ref_1')).toMatchObject({ needsAuthorization: true, missing: false, loadState: 'idle', outline: [{ title: 'A', line: 1 }] });
      expect(store.item('ref_3')).toMatchObject({ needsAuthorization: false });
      expect(store.authorizedPathList()).toEqual(['/other/c.md']);
      expect(d.saved()).toEqual(['/other/c.md']);
      expect(['/work', '/work/a.md', '/work/sub/b.pdf', '/other/c.md'].filter((p) => store.isAuthorized(p))).toEqual(['/other/c.md']);

      d.fs.reads.length = 0;
      await expect(store.readTextSlice('ref_1', 0, 10)).rejects.toThrow(/尚未在本机授权/);
      await expect(store.renderPdfPage('ref_2', 1)).rejects.toBeInstanceOf(ReferenceAccessError);
      await expect(request.readTextSlice('ref_1', 0, 10)).rejects.toBeInstanceOf(ReferenceAccessError);
      expect(request.sandboxEntries().map((e) => e.refId)).toEqual(['ref_3']);
      expect(d.fs.reads).toEqual([]);
      // The board itself is unchanged: the files stay attached, with their outline.
      expect(store.toContextRecord()).toEqual(context);

      // After a restart as well.
      const restarted = d.start();
      expect(restarted.isAuthorized('/work/a.md')).toBe(false);
      expect(restarted.isAuthorized('/other/c.md')).toBe(true);
      // 「允许访问」 gives back exactly the one file.
      expect(store.grantAccess('ref_1')).toBe(true);
      expect((await store.readTextSlice('ref_1', 0, 10)).text).toBe('# A');
      expect(d.saved()).toEqual(['/work/a.md', '/other/c.md']);
      expect(store.isAuthorized('/work/sub/b.pdf')).toBe(false);
    });

    it('a file being read while its access is revoked is not kept', async () => {
      const d = device({ '/work/a.md': '# A' });
      const store = d.start();
      await store.attachFiles(await d.fs.platform.scanReferenceSources(['/work/a.md']));
      const reading = store.loadText('ref_1');
      store.revokeAuthorization('/work/a.md');
      await reading.catch(() => undefined);
      expect(store.item('ref_1')).toMatchObject({ needsAuthorization: true, loadState: 'idle' });
      await expect(store.loadText('ref_1')).rejects.toBeInstanceOf(ReferenceAccessError);
    });

    it('takes back exactly one entry: another one may still cover a file', async () => {
      const d = device({ '/work/a.md': '# A', '/work/b.md': '# B' });
      const store = d.start();
      await store.attachFolder({ path: '/work', name: 'work' });
      await store.attachFiles(await d.fs.platform.scanReferenceSources(['/work/a.md']));
      expect(store.authorizedPathList()).toEqual(['/work/a.md', '/work']);
      expect(store.revokeAuthorization('/work/a.md')).toEqual({ lost: [], saved: true });
      expect(store.isAuthorized('/work/a.md')).toBe(true); // through its folder

      await store.attachFiles(await d.fs.platform.scanReferenceSources(['/work/a.md']));
      expect(store.revokeAuthorization('/work').lost).toEqual(['ref_2']);
      expect(store.authorizedPathList()).toEqual(['/work/a.md']);
      expect(store.isAuthorized('/work/a.md')).toBe(true); // on its own
      expect(store.isAuthorized('/work/b.md')).toBe(false);
    });

    it('lists and revokes what is allowed for this session only', async () => {
      const fs = fakeDesktop({ '/work/a.md': '# A' });
      const forgetful = new MemoryAuthorizationRegistry();
      forgetful.add = () => undefined; // no room left
      const store = makeStore(fs, undefined, forgetful);
      await store.attachFiles(await fs.platform.scanReferenceSources(['/work/a.md']));
      expect(store.authorizedPathList()).toEqual(['/work/a.md']);
      expect(store.revokeAuthorization('/work/a.md').lost).toEqual(['ref_1']);
      expect(store.authorizedPathList()).toEqual([]);
    });

    it('says so when the change could not be saved; access ends for this session all the same', async () => {
      const d = device({ '/work/a.md': '# A' });
      const store = d.start();
      await store.attachFiles(await d.fs.platform.scanReferenceSources(['/work/a.md']));
      d.fill();
      expect(store.revokeAuthorization('/work/a.md')).toEqual({ lost: ['ref_1'], saved: false });
      expect(store.isAuthorized('/work/a.md')).toBe(false);
      expect(d.saved()).toEqual(['/work/a.md']);
    });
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
    expect(await store.refreshFolders()).toEqual({ supported: false, added: 0, removed: 0, changed: 0, unavailable: [] });
  });
});

describe('switching boards', () => {
  const board = (name: string): BoardContextRecord => ({
    roots: [{ id: 'root_1', kind: 'file', name, path: `/w/${name}` }],
    items: [{ id: 'ref_1', name, kind: 'markdown', sourceKind: 'file', path: `/w/${name}`, sha256: 'x' }],
  });
  const gate = () => {
    let open!: () => void;
    const promise = new Promise<void>((resolve) => (open = resolve));
    return { promise, open };
  };
  function authorized(...paths: string[]) {
    const registry = new MemoryAuthorizationRegistry();
    registry.add(paths);
    return registry;
  }

  it('a slow load of the previous board never lands in the next one', async () => {
    const fs = fakeDesktop({ '/w/A.md': '# A' });
    const slow = gate();
    const resolve = fs.platform.resolveReferencePath;
    fs.platform.resolveReferencePath = async (...args) => (await slow.promise, resolve(...args));
    const store = makeStore(fs);
    const first = store.loadContext(board('A.md'), '/w/A.sumink');
    await store.loadContext(null, '/w/B.sumink');
    slow.open();
    await first;
    expect(store.snapshot()).toMatchObject({ boardPath: '/w/B.sumink', items: [], roots: [] });
  });

  it('a file still being read for the previous board never fills the same refId of the next one', async () => {
    const fs = fakeDesktop({ '/w/A.md': '# 甲', '/w/B.md': '# 乙' });
    const slow = gate();
    const read = fs.platform.readReferenceBytes;
    fs.platform.readReferenceBytes = async (source) => {
      if (source.path === '/w/A.md') await slow.promise;
      return read(source);
    };
    const store = makeStore(fs, undefined, authorized('/w'));
    await store.loadContext(board('A.md'), '/w/A.sumink');
    const bytes = store.loadBytes('ref_1');
    const text = store.loadText('ref_1');
    await store.loadContext(board('B.md'), '/w/B.sumink');
    slow.open();
    await Promise.all([bytes, text]);
    expect(store.item('ref_1')).toMatchObject({ name: 'B.md', loadState: 'idle', sha256: 'x' });
    expect(store.item('ref_1')!.outline).toBeUndefined();
    expect(await store.loadText('ref_1')).toBe('# 乙');
    expect(new TextDecoder().decode((await store.loadBytes('ref_1')).bytes)).toBe('# 乙');
  });

  it('a folder still being scanned for the previous board is not attached to the next one', async () => {
    const fs = fakeDesktop({ '/c/x.md': 'x' });
    const slow = gate();
    const scan = fs.platform.scanReferenceSources;
    fs.platform.scanReferenceSources = async (roots) => (await slow.promise, scan(roots));
    const store = makeStore(fs);
    const attaching = [store.attachFolder({ path: '/c', name: 'c' }), store.attachPaths(['/c'])];
    await store.loadContext(null, '/w/B.sumink');
    slow.open();
    expect(await Promise.all(attaching)).toEqual([[], []]);
    expect(store.snapshot()).toMatchObject({ items: [], roots: [] });
  });

  it('全部移除 keeps the board path: files attached later are saved relative to the board', async () => {
    const fs = fakeDesktop({ '/w/refs/A.md': '# A' });
    const store = makeStore(fs);
    await store.loadContext(null, '/w/board.sumink');
    store.clear();
    let notified = 0;
    store.subscribe(() => (notified = store.toContextRecord()?.items?.[0].path === 'refs/A.md' ? notified + 1 : notified));
    await store.attachFiles(await fs.platform.scanReferenceSources(['/w/refs/A.md']));
    expect(store.toContextRecord()!.items![0].path).toBe('refs/A.md');
    // Subscribers (the board's saved context) hear about the relative path without another change.
    expect(notified).toBe(1);
  });
});

describe('several folders', () => {
  it('reopened items keep their folder, so refreshing does not attach them twice', async () => {
    const fs = fakeDesktop({ '/w/x/a.md': 'xa', '/w/y/a.md': 'ya', '/w/x/sub/b.md': 'xb' });
    const registry = new MemoryAuthorizationRegistry();
    const first = makeStore(fs, undefined, registry);
    await first.loadContext(null, '/w/board.sumink');
    await first.attachFolder({ path: '/w/x/sub', name: 'sub' });
    await first.attachFolder({ path: '/w/x', name: 'x' });
    await first.attachFolder({ path: '/w/y', name: 'y' });
    const membership = (s: ReferenceStore) => s.snapshot().items.map((i) => [i.id, i.localPath, i.rootId]);
    const attached = membership(first);
    expect(attached).toEqual([
      ['ref_1', '/w/x/sub/b.md', 'root_1'],
      ['ref_2', '/w/x/a.md', 'root_2'],
      ['ref_3', '/w/y/a.md', 'root_3'],
    ]);
    const saved = first.toContextRecord()!;
    expect(saved.items!.map((i) => i.path)).toEqual(['x/sub/b.md', 'x/a.md', 'y/a.md']);

    const reopened = makeStore(fs, undefined, registry);
    await reopened.loadContext(saved, '/w/board.sumink');
    expect(membership(reopened)).toEqual(attached);

    // The whole folder moved: recorded folder paths are stale, their names still tell them apart.
    const moved = fakeDesktop({ '/new/x/a.md': 'xa', '/new/y/a.md': 'ya', '/new/x/sub/b.md': 'xb' });
    const elsewhere = makeStore(moved);
    await elsewhere.loadContext(saved, '/new/board.sumink');
    expect(membership(elsewhere).map(([, path, root]) => [path, root])).toEqual([
      ['/new/x/sub/b.md', 'root_1'],
      ['/new/x/a.md', 'root_2'],
      ['/new/y/a.md', 'root_3'],
    ]);
  });

  it('refreshing two reopened folders finds nothing new', async () => {
    const fs = fakeDesktop({ '/w/x/a.md': 'xa', '/w/y/a.md': 'ya' });
    const registry = new MemoryAuthorizationRegistry();
    const first = makeStore(fs, undefined, registry);
    await first.loadContext(null, '/w/board.sumink');
    await first.attachFolder({ path: '/w/x', name: 'x' });
    await first.attachFolder({ path: '/w/y', name: 'y' });
    const reopened = makeStore(fs, undefined, registry);
    await reopened.loadContext(first.toContextRecord(), '/w/board.sumink');
    expect(await reopened.refreshFolders()).toEqual({ supported: true, added: 0, removed: 0, changed: 0, unavailable: [] });
    expect(reopened.snapshot().items.map((i) => i.id)).toEqual(['ref_1', 'ref_2']);
  });

  it('keeps the items of a folder that cannot be read, and restores them when it is back', async () => {
    const fs = fakeDesktop({ '/ext/papers/a.md': 'a', '/ext/papers/b.md': 'b', '/w/y/c.md': 'c' });
    const store = makeStore(fs);
    await store.attachFolder({ path: '/ext/papers', name: 'papers' });
    await store.attachFolder({ path: '/w/y', name: 'y' });
    const scan = fs.platform.scanReferenceSources;
    fs.platform.scanReferenceSources = async (roots) => (roots[0].startsWith('/ext') ? { files: [], truncated: false, skippedCount: 1, skipped: [...roots] } : scan(roots));
    fs.files.delete('/w/y/c.md');
    expect(await store.refreshFolders()).toEqual({ supported: true, added: 0, removed: 1, changed: 0, unavailable: ['papers'] });
    expect(store.snapshot().items.map((i) => [i.id, i.missing])).toEqual([
      ['ref_1', true],
      ['ref_2', true],
    ]);
    fs.platform.scanReferenceSources = scan;
    expect(await store.refreshFolders()).toMatchObject({ added: 0, removed: 0, unavailable: [] });
    expect(store.snapshot().items.map((i) => [i.id, i.missing])).toEqual([
      ['ref_1', false],
      ['ref_2', false],
    ]);
  });

  it('a scan cut off at the file limit, or with an unreadable subfolder, removes nothing it did not see', async () => {
    const fs = fakeDesktop({ '/c/a.md': 'a', '/c/sub/b.md': 'b', '/c/z.md': 'z' });
    const store = makeStore(fs);
    await store.attachFolder({ path: '/c', name: 'c' });
    const files = [fs.dto('/c/a.md', '/c')];
    fs.platform.scanReferenceSources = async () => ({ files, truncated: true, skippedCount: 1, skipped: ['/c/sub/b.md'] });
    expect(await store.refreshFolders()).toMatchObject({ removed: 0, unavailable: [] });
    expect(store.snapshot().items.every((i) => !i.missing)).toBe(true);

    fs.platform.scanReferenceSources = async () => ({ files, truncated: false, skippedCount: 1, skipped: ['/c/sub'] });
    expect(await store.refreshFolders()).toMatchObject({ removed: 1, unavailable: [] });
    expect(store.snapshot().items.map((i) => [i.relativePath, i.missing])).toEqual([
      ['a.md', false],
      ['sub/b.md', true],
    ]);
  });
});

describe('重新定位 and folders', () => {
  async function folderStore() {
    const fs = fakeDesktop({ '/w/x/a.md': 'xa', '/w/x/b.md': 'xb', '/other/a.md': 'new a' });
    const store = makeStore(fs);
    await store.attachFolder({ path: '/w/x', name: 'x' });
    const relocate = async (refId: string, path: string) => store.relocateItem(refId, await fs.platform.scanReferenceSources([path]));
    return { fs, store, relocate };
  }

  it('a file picked outside the folder becomes a file of its own, which refreshing the folder keeps', async () => {
    const { fs, store, relocate } = await folderStore();
    fs.files.delete('/w/x/a.md');
    expect(await relocate('ref_1', '/other/a.md')).toBe(true);
    const item = store.item('ref_1')!;
    expect(item).toMatchObject({ sourceKind: 'file', localPath: '/other/a.md', path: '/other/a.md', missing: false });
    expect(item.relativePath).toBeUndefined();
    expect(item.rootId).toBe('root_2');
    expect(store.toContextRecord()!.roots).toEqual([
      expect.objectContaining({ id: 'root_1', kind: 'folder' }),
      expect.objectContaining({ id: 'root_2', kind: 'file', path: '/other/a.md', name: 'a.md' }),
    ]);
    expect(await store.refreshFolders()).toMatchObject({ added: 0, removed: 0 });
    expect(store.snapshot().items.map((i) => [i.id, i.localPath])).toEqual([
      ['ref_1', '/other/a.md'],
      ['ref_2', '/w/x/b.md'],
    ]);
    // Removing the folder leaves the relocated file attached.
    store.removeRoot('root_1');
    expect(store.snapshot().items.map((i) => i.id)).toEqual(['ref_1']);
  });

  it('a file renamed inside its folder stays in it and is not attached twice', async () => {
    const { fs, store, relocate } = await folderStore();
    fs.files.delete('/w/x/a.md');
    fs.write('/w/x/sub/renamed.md', 'xa');
    expect(await relocate('ref_1', '/w/x/sub/renamed.md')).toBe(true);
    expect(store.item('ref_1')).toMatchObject({ rootId: 'root_1', sourceKind: 'folder', relativePath: 'sub/renamed.md' });
    expect(await store.refreshFolders()).toMatchObject({ added: 0, removed: 0, changed: 0 });
    expect(store.snapshot().items.map((i) => i.id)).toEqual(['ref_1', 'ref_2']);
  });

  it('a path that only starts like the folder is outside of it', async () => {
    const { fs, store, relocate } = await folderStore();
    fs.write('/w/x-old/a.md', 'xa');
    await relocate('ref_1', '/w/x-old/a.md');
    expect(store.item('ref_1')).toMatchObject({ rootId: 'root_2', sourceKind: 'file' });
  });

  it('refreshing keeps an entry that is gone from the folder but found next to the moved board', async () => {
    const fs = fakeDesktop({ '/w/x/a.md': 'xa', '/w/x/b.md': 'xb' });
    const registry = new MemoryAuthorizationRegistry();
    const first = makeStore(fs, undefined, registry);
    await first.loadContext(null, '/w/board.sumink');
    await first.attachFolder({ path: '/w/x', name: 'x' });
    const saved = first.toContextRecord()!;
    // The board was copied elsewhere with `a.md`; the recorded folder still exists without it.
    fs.files.delete('/w/x/a.md');
    fs.write('/copy/x/a.md', 'xa');
    registry.add(['/copy']);
    const copy = makeStore(fs, undefined, registry);
    await copy.loadContext(saved, '/copy/board.sumink');
    expect(copy.item('ref_1')).toMatchObject({ localPath: '/copy/x/a.md', missing: false });
    expect(await copy.refreshFolders()).toMatchObject({ removed: 0 });
    expect(copy.item('ref_1')).toMatchObject({ localPath: '/copy/x/a.md', missing: false });
  });
});

describe('reference ids', () => {
  it('are not reused after 全部移除: an old citation can never point at new material', async () => {
    const fs = fakeDesktop({ '/w/a.md': 'a', '/w/b.md': 'b', '/w/x/c.md': 'c' });
    const store = makeStore(fs);
    await store.attachFiles(await fs.platform.scanReferenceSources(['/w/a.md']));
    const frozen = store.freeze();
    store.clear();
    await store.attachFiles(await fs.platform.scanReferenceSources(['/w/b.md']));
    await store.attachFolder({ path: '/w/x', name: 'x' });
    expect(store.snapshot().items.map((i) => [i.id, i.rootId])).toEqual([
      ['ref_2', 'root_2'],
      ['ref_3', 'root_3'],
    ]);
    expect(store.item('ref_1')).toBeUndefined();
    await expect(frozen.readTextSlice('ref_1', 0, 10)).rejects.toThrow();
  });

  it('start over in another document, past the ones it uses', async () => {
    const fs = fakeDesktop({ '/w/a.md': 'a', '/w/b.md': 'b' });
    const store = makeStore(fs);
    await store.attachFiles(await fs.platform.scanReferenceSources(['/w/a.md', '/w/b.md']));
    await store.loadContext(null, '/w/new.sumink');
    await store.attachFiles(await fs.platform.scanReferenceSources(['/w/a.md']));
    expect(store.snapshot().items.map((i) => [i.id, i.rootId])).toEqual([['ref_1', 'root_1']]);
    await store.loadContext({ roots: [{ id: 'root_4', kind: 'file', name: 'a.md', path: '/w/a.md' }], items: [{ id: 'ref_7', name: 'a.md', kind: 'markdown', sourceKind: 'file', path: '/w/a.md' }] }, '/w/old.sumink');
    await store.attachFiles(await fs.platform.scanReferenceSources(['/w/b.md']));
    expect(store.snapshot().items.map((i) => i.id)).toEqual(['ref_7', 'ref_8']);
  });
});

describe('files changed on disk', () => {
  afterEach(() => vi.unstubAllGlobals());

  const recorded = (text: string): BoardContextRecord => ({
    roots: [{ id: 'root_1', kind: 'file', name: 'p.pdf', path: '/w/p.pdf' }],
    items: [{ id: 'ref_1', name: 'p.pdf', kind: 'pdf', sourceKind: 'file', path: '/w/p.pdf', sha256: sha(text), pageCount: 1, outline: [{ title: '旧目录', page: 1 }] }],
  });
  const registry = () => {
    const r = new MemoryAuthorizationRegistry();
    r.add(['/w']);
    return r;
  };

  it('caches rendered pages under the content actually read, not under the recorded hash', async () => {
    const fs = fakeDesktop({ '/w/p.pdf': 'PAPER' });
    const pdf = fakePdf({ PAPER: paperMeta });
    const store = makeStore(fs, pdf, registry());
    await store.loadContext(recorded('OLD VERSION'), '/w/b.sumink');
    await store.buildL0Context();
    expect(store.item('ref_1')).toMatchObject({ sha256: sha('PAPER'), pageCount: 3, loadState: 'ready' });
    await store.renderPdfPage('ref_1', 2);
    expect(pdf.renders).toEqual([{ sha: sha('PAPER'), page: 2 }]);
    expect((await store.loadBytes('ref_1')).key).toBe(sha('PAPER'));
  });

  it('refreshing reads the outline of an edited file again', async () => {
    const fs = fakeDesktop({ '/c/a.md': '# 旧' });
    const store = makeStore(fs);
    await store.attachFolder({ path: '/c', name: 'c' });
    expect((await store.buildL0Context()).text).toContain('旧');
    fs.write('/c/a.md', '# 新');
    await store.refreshFolders();
    const l0 = await store.buildL0Context();
    expect(l0.text).toContain('新');
    expect(l0.text).not.toContain('旧');
  });

  it('still tells versions apart without Web Crypto', async () => {
    vi.stubGlobal('crypto', {});
    const fs = fakeDesktop({ '/w/p.pdf': 'PAPER' });
    const store = makeStore(fs, undefined, registry());
    await store.loadContext(recorded('OLD VERSION'), '/w/b.sumink');
    const { key } = await store.loadBytes('ref_1');
    expect(key).toMatch(/^fnv-/);
    fs.write('/w/p.pdf', 'PAPES');
    await store.refreshFolders();
    expect((await store.loadBytes('ref_1')).key).not.toBe(key);
  });
});

it('loads a long reference list a few files at a time', async () => {
  const fs = fakeDesktop(Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`/c/${i}.md`, `# ${i}`])));
  const read = fs.platform.readReferenceBytes;
  let active = 0;
  let peak = 0;
  fs.platform.readReferenceBytes = async (source) => {
    peak = Math.max(peak, ++active);
    await new Promise((resolve) => setTimeout(resolve, 1));
    active--;
    return read(source);
  };
  const store = makeStore(fs);
  await store.attachFolder({ path: '/c', name: 'c' });
  const l0 = await store.buildL0Context();
  expect(l0.refs.every((r) => r.outline.length === 1)).toBe(true);
  expect(peak).toBe(3);
});
