import { supportsFileSystemAccess } from '../../model/fileIO';
import { PDF_MARGINS, PDF_PAPERS, PNG_BACKGROUNDS, PNG_PADDINGS, PNG_SCALES, type Preferences } from '../../model/preferences';
import type { PlatformInfo } from '../../platform/types';
import { copy } from '../copy';
import { ChoiceRow, SettingsCard, SwitchRow } from './controls';

const D = copy.settings.document;

/** What autosave does with the board on this device. */
export function autosaveFacts(env: { nativeFiles: boolean; fileHandles: boolean; memoryOnly: boolean }): string[] {
  const facts: string[] = [];
  if (env.nativeFiles || env.fileHandles) facts.push(D.autosaveFile);
  if (!env.nativeFiles && env.fileHandles) facts.push(D.autosaveReload);
  facts.push(env.memoryOnly ? D.autosaveMemoryOnly : D.autosaveDraft);
  if (!env.nativeFiles && !env.fileHandles) facts.push(D.autosaveDownloadOnly);
  return facts;
}

/** 文档与导出: how boards are saved, and the defaults of the PNG and PDF exports. */
export function DocumentPage({
  prefs,
  platformInfo,
  memoryOnly,
  onChange,
}: {
  prefs: Preferences;
  platformInfo: PlatformInfo;
  /** Drafts can't be stored on this device. */
  memoryOnly: boolean;
  onChange: (patch: Partial<Preferences>) => void;
}) {
  const facts = autosaveFacts({ nativeFiles: platformInfo.supportsNativeFiles, fileHandles: supportsFileSystemAccess(), memoryOnly });
  return (
    <>
      <SettingsCard title={D.autosaveHeading}>
        <ul className="facts">
          {facts.map((fact) => (
            <li key={fact}>{fact}</li>
          ))}
        </ul>
      </SettingsCard>
      <SettingsCard title={D.pngHeading}>
        <ChoiceRow
          label={D.pngScaleLabel}
          value={prefs.pngScale}
          options={PNG_SCALES.map((value) => ({ value, label: D.pngScale(value) }))}
          onChange={(pngScale) => onChange({ pngScale })}
        />
        <ChoiceRow
          label={D.pngPaddingLabel}
          value={prefs.pngPadding}
          options={PNG_PADDINGS.map((value) => ({ value, label: D.pngPaddings[value] }))}
          onChange={(pngPadding) => onChange({ pngPadding })}
        />
        <ChoiceRow
          label={D.pngBackgroundLabel}
          value={prefs.pngBackground}
          options={PNG_BACKGROUNDS.map((value) => ({ value, label: D.pngBackgrounds[value] }))}
          onChange={(pngBackground) => onChange({ pngBackground })}
        />
      </SettingsCard>
      <SettingsCard title={D.pdfHeading}>
        <ChoiceRow
          label={D.pdfPaperLabel}
          value={prefs.pdfPaper}
          options={PDF_PAPERS.map((value) => ({ value, label: D.pdfPapers[value] }))}
          onChange={(pdfPaper) => onChange({ pdfPaper })}
        />
        <ChoiceRow
          label={D.pdfOrientationLabel}
          value={prefs.pdfLandscape ? 'landscape' : 'portrait'}
          options={[
            { value: 'portrait', label: D.portrait },
            { value: 'landscape', label: D.landscape },
          ]}
          onChange={(orientation) => onChange({ pdfLandscape: orientation === 'landscape' })}
        />
        <ChoiceRow
          label={D.pdfMarginLabel}
          value={prefs.pdfMargin}
          options={PDF_MARGINS.map((value) => ({ value, label: D.pdfMargins[value] }))}
          onChange={(pdfMargin) => onChange({ pdfMargin })}
        />
      </SettingsCard>
      <SettingsCard title={D.contentHeading}>
        <SwitchRow label={D.includeNotes} hint={D.includeNotesHint} checked={prefs.exportNotes} onChange={(exportNotes) => onChange({ exportNotes })} />
      </SettingsCard>
      {platformInfo.supportsNativeFiles && (
        <SettingsCard title={D.conversionHeading}>
          <SwitchRow
            label={D.siblingMarkdown}
            hint={D.siblingMarkdownHint}
            checked={prefs.siblingMarkdown}
            onChange={(siblingMarkdown) => onChange({ siblingMarkdown })}
          />
        </SettingsCard>
      )}
    </>
  );
}
