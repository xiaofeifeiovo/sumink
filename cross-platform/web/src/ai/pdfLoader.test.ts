import { afterEach, describe, expect, it } from 'vitest';
import { acquirePdfDocument, extractPdfMetadata, resetPdfCachesForTests } from './pdfLoader';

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
