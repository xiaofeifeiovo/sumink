import { afterEach, describe, expect, it, vi } from 'vitest';
import { stubIndexedDb } from '../platform/idbTestUtils';
import { PdfRenderUnavailableError, acquirePdfDocument, clearPdfRenderCache, extractPdfMetadata, renderPdfPagePng, resetPdfCachesForTests } from './pdfLoader';

/** A minimal text PDF with `pages` pages saying 「<tag> page N」. */
function pdf(tag: string, pages: number): Uint8Array {
  const kids = Array.from({ length: pages }, (_, i) => `${4 + i * 2} 0 R`).join(' ');
  const objects = ['<</Type/Catalog/Pages 2 0 R>>', `<</Type/Pages/Kids[${kids}]/Count ${pages}>>`, '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>'];
  for (let i = 0; i < pages; i++) {
    const content = `BT /F1 12 Tf 20 100 Td (${tag} page ${i + 1}) Tj ET`;
    objects.push(
      `<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Resources<</Font<</F1 3 0 R>>>>/Contents ${5 + i * 2} 0 R>>`,
      `<</Length ${content.length}>>stream\n${content}\nendstream`,
    );
  }
  let out = '%PDF-1.4\n';
  const offsets = objects.map((body, i) => {
    const at = out.length;
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
    return at;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer<</Size ${objects.length + 1}/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF`;
  return new TextEncoder().encode(out);
}

describe('open PDF documents', () => {
  afterEach(() => resetPdfCachesForTests());

  it('reads more documents at once than are kept open', async () => {
    const all = await Promise.all(Array.from({ length: 9 }, (_, i) => extractPdfMetadata(pdf(`doc${i}`, 12), `many-${i}`)));
    all.forEach((meta, i) => {
      expect(meta.pageCount).toBe(12);
      expect(meta.pageTexts.map((t) => t.trim())).toEqual(Array.from({ length: 12 }, (_, n) => `doc${i} page ${n + 1}`));
    });
  }, 20_000);

  it('keeps a document open while it is leased, and shares it', async () => {
    const reader = await acquirePdfDocument(pdf('reader', 2), 'reader');
    for (let i = 0; i < 6; i++) await extractPdfMetadata(pdf(`other${i}`, 1), `other-${i}`);
    const again = await acquirePdfDocument(pdf('reader', 2), 'reader');
    expect(again.doc).toBe(reader.doc);
    again.release();
    again.release();
    expect((await reader.doc.getPage(2)).pageNumber).toBe(2);
    // Released: closed once enough newer ones are open.
    reader.release();
    for (let i = 6; i < 12; i++) await extractPdfMetadata(pdf(`other${i}`, 1), `other-${i}`);
    expect(reader.doc.loadingTask.destroyed).toBe(true);
  }, 20_000);

  it('a broken file fails without staying around', async () => {
    const broken = new TextEncoder().encode('not a pdf');
    await expect(acquirePdfDocument(broken, 'broken')).rejects.toThrow();
    const fixed = await acquirePdfDocument(pdf('ok', 1), 'broken');
    expect(fixed.doc.numPages).toBe(1);
    fixed.release();
  }, 20_000);
});

describe('clearPdfRenderCache', () => {
  afterEach(async () => {
    await resetPdfCachesForTests();
    vi.unstubAllGlobals();
  });

  it('forgets the rendered pages, in memory and in the database, and nothing else', async () => {
    const page = { base64: 'UE5H', width: 10, height: 20, storedAt: 1 };
    const db = stubIndexedDb({
      documents: { 'draft:a': { json: '{}', name: 'a', updatedAt: 1 } },
      references: { abc: { sha256: 'abc' } },
      pdfRenders: { 'v2:paper:1:1600:full': page, 'v2:paper:2:1600:full': page, 'v2:book:7:1600:full': page },
    });
    const paper = pdf('paper', 2);
    // Read from the database once, then from memory: counted once.
    expect(await renderPdfPagePng(paper, 'paper', 1)).toEqual({ base64: 'UE5H', width: 10, height: 20 });
    expect(await clearPdfRenderCache()).toBe(3);
    expect(db.records.pdfRenders.size).toBe(0);
    expect([...db.written]).toEqual(['pdfRenders']);
    expect(db.records.documents.size).toBe(1);
    expect(db.records.references.size).toBe(1);
    // Drawn again on next use (which takes a canvas, so not here).
    await expect(renderPdfPagePng(paper, 'paper', 1)).rejects.toThrow(PdfRenderUnavailableError);
    expect(await clearPdfRenderCache()).toBe(0);
    db.close();
  }, 20_000);

  it('never closes a document in use, only idle ones', async () => {
    const reader = await acquirePdfDocument(pdf('reader', 2), 'reader');
    const idle = await acquirePdfDocument(pdf('idle', 1), 'idle');
    const outline = reader.doc.getOutline(); // on its way while the cache is cleared
    idle.release();
    expect(await clearPdfRenderCache()).toBe(0);
    expect(idle.doc.loadingTask.destroyed).toBe(true);
    expect(reader.doc.loadingTask.destroyed).toBe(false);
    expect(await outline).toBeNull();
    expect((await reader.doc.getPage(2)).pageNumber).toBe(2);
    // Still shared, and closed like any other once released.
    const again = await acquirePdfDocument(pdf('reader', 2), 'reader');
    expect(again.doc).toBe(reader.doc);
    again.release();
    reader.release();
    await clearPdfRenderCache();
    expect(reader.doc.loadingTask.destroyed).toBe(true);
    const reopened = await acquirePdfDocument(pdf('idle', 1), 'idle');
    expect(reopened.doc.numPages).toBe(1);
    reopened.release();
  }, 20_000);
});
