/**
 * The PNG and PDF defaults of 设置 → 文档与导出 as exporter options. A value at its default is left out:
 * the exporters then do what they always did, and the PDF stays the same byte for byte.
 */
import type { PngExportOptions } from '../canvas/exportPng';
import type { PdfExportOptions } from '../wasm/contract';
import type { PdfPaper, Preferences } from './preferences';

/** Portrait sizes in PDF points; A4 as in the exporter's own default. */
const PAPER_SIZES: Record<PdfPaper, readonly [width: number, height: number]> = {
  a4: [595.28, 841.89],
  a5: [419.53, 595.28],
  letter: [612, 792],
};

export function pngExportOptions(prefs: Pick<Preferences, 'pngScale' | 'pngPadding' | 'pngBackground'>): Pick<PngExportOptions, 'scale' | 'padding' | 'background'> {
  return {
    ...(prefs.pngScale !== 2 ? { scale: prefs.pngScale } : {}),
    ...(prefs.pngPadding !== 24 ? { padding: prefs.pngPadding } : {}),
    ...(prefs.pngBackground !== 'white' ? { background: prefs.pngBackground } : {}),
  };
}

export function pdfExportOptions(prefs: Pick<Preferences, 'pdfPaper' | 'pdfLandscape' | 'pdfMargin'>): Pick<PdfExportOptions, 'pageWidth' | 'pageHeight' | 'margin'> {
  const [short, long] = PAPER_SIZES[prefs.pdfPaper];
  const [pageWidth, pageHeight] = prefs.pdfLandscape ? [long, short] : [short, long];
  return {
    ...(prefs.pdfPaper !== 'a4' || prefs.pdfLandscape ? { pageWidth, pageHeight } : {}),
    ...(prefs.pdfMargin !== 36 ? { margin: prefs.pdfMargin } : {}),
  };
}
