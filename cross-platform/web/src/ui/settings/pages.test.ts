import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { PAGE_PREFERENCES, defaultPreferences, type PreferencePage, type Preferences } from '../../model/preferences';
import { AppStore } from '../../model/store';
import { WEB_PLATFORM_INFO, type PlatformInfo } from '../../platform';
import { createFallbackEngine } from '../../wasm/fallbackEngine';
import { copy } from '../copy';
import { CanvasPage } from './CanvasPage';
import { DocumentPage, autosaveFacts } from './DocumentPage';
import { InputPage } from './InputPage';
import { parseWholeNumber } from './controls';

const DESKTOP: PlatformInfo = { runtime: 'tauri', os: 'windows', isMobile: false, supportsAcp: true, supportsKeychain: true, supportsBridgeServer: true, supportsNativeFiles: true };
const store = new AppStore({ engine: createFallbackEngine() });
const onChange = () => undefined;

/** The markup of a page (server rendering: no effects, so no canvas either). */
function render(page: PreferencePage, patch: Partial<Preferences> = {}, platformInfo = DESKTOP): string {
  const prefs = { ...defaultPreferences(false), ...patch };
  switch (page) {
    case 'input':
      return renderToStaticMarkup(createElement(InputPage, { store, prefs, platformInfo, onChange }));
    case 'canvas':
      return renderToStaticMarkup(createElement(CanvasPage, { prefs, onChange, onShowSegmentation: onChange }));
    case 'document':
      return renderToStaticMarkup(createElement(DocumentPage, { prefs, platformInfo, memoryOnly: false, onChange }));
  }
}

describe('the pages of 通用', () => {
  const CHANGED: Omit<Preferences, 'useAiGroups'> = {
    palmRejection: true,
    pressureFeel: 'firm',
    penEraserTip: false,
    penBarrel: 'pan',
    penWidth: 4.5,
    penColor: { red: 220, green: 40, blue: 40, alpha: 255 },
    eraserRadius: 30,
    selectionMode: 'rectangle',
    showDotGrid: false,
    gridStyle: 'lines',
    gridSpacing: 32,
    showBlocks: true,
    pngScale: 4,
    pngPadding: 0,
    pngBackground: 'transparent',
    pdfPaper: 'letter',
    pdfLandscape: true,
    pdfMargin: 54,
    exportNotes: false,
    siblingMarkdown: false,
  };

  it('show every preference their reset puts back, and no other', () => {
    for (const page of ['input', 'canvas', 'document'] as const) {
      const normal = render(page);
      const own: readonly string[] = PAGE_PREFERENCES[page];
      for (const [name, value] of Object.entries(CHANGED)) {
        expect(render(page, { [name]: value }) !== normal, `${name} on ${page}`).toBe(own.includes(name));
      }
    }
  });

  it('offer the pen’s eraser end and side button only where the system reports them', () => {
    expect(render('input')).toContain(copy.settings.input.eraserTip);
    const mac = render('input', {}, { ...DESKTOP, os: 'macos' });
    expect(mac).not.toContain(copy.settings.input.eraserTip);
    expect(mac).not.toContain(copy.settings.input.barrelLabel);
  });

  it('offer the Markdown file beside the board only where there is a folder to put it in', () => {
    const { siblingMarkdown } = copy.settings.document;
    expect(render('document')).toContain(siblingMarkdown);
    expect(render('document', {}, WEB_PLATFORM_INFO)).not.toContain(siblingMarkdown);
  });
});

describe('autosaveFacts: what happens to the board here', () => {
  const D = copy.settings.document;
  const facts = (nativeFiles: boolean, fileHandles: boolean, memoryOnly = false) => autosaveFacts({ nativeFiles, fileHandles, memoryOnly });

  it('desktop, a browser with file access, and one that only downloads', () => {
    expect(facts(true, false)).toEqual([D.autosaveFile, D.autosaveDraft]);
    expect(facts(false, true)).toEqual([D.autosaveFile, D.autosaveReload, D.autosaveDraft]);
    expect(facts(false, false)).toEqual([D.autosaveDraft, D.autosaveDownloadOnly]);
  });

  it('never promises a draft that is not kept', () => {
    for (const [nativeFiles, fileHandles] of [[true, false], [false, true], [false, false]]) {
      expect(facts(nativeFiles, fileHandles, true)).not.toContain(D.autosaveDraft);
      expect(facts(nativeFiles, fileHandles, true)).toContain(D.autosaveMemoryOnly);
    }
  });
});

describe('parseWholeNumber: what a typed number means', () => {
  const port = { min: 1, max: 65535 };

  it('rounds, and keeps the value in range', () => {
    expect(parseWholeNumber(' 18420 ', port)).toBe(18420);
    expect(parseWholeNumber('1200.6', { min: 200, max: 4096 })).toBe(1201);
    expect(parseWholeNumber('0', port)).toBe(1);
    expect(parseWholeNumber('-5', port)).toBe(1);
    expect(parseWholeNumber('99999', port)).toBe(65535);
    expect(parseWholeNumber('1e3', port)).toBe(1000);
  });

  it('keeps the old value when nothing usable was typed', () => {
    for (const text of ['', '  ', '-', 'abc', '12px', 'Infinity', 'NaN']) expect(parseWholeNumber(text, port), text).toBeNull();
  });
});
