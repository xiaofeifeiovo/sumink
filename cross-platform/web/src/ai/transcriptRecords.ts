/**
 * The Markdown file 全局转换 last wrote beside each board (desktop): where it is and the SHA-256 of
 * its content. The next conversion updates that file in place while it still holds exactly this
 * content; a file the user edited, or never came from Sumink, is not overwritten.
 */
import type { KeyValueStorage } from '../model/preferences';

export const TRANSCRIPTS_KEY = 'sumink.transcripts.v1';
/** Boards remembered; the ones converted longest ago are forgotten first. */
export const MAX_TRANSCRIPTS = 200;

export interface TranscriptRecord {
  path: string;
  sha256: string;
}

/** One key per board however its path is spelled (`\` or `/`, doubled separators, drive letter case). */
export function transcriptBoardKey(boardPath: string): string {
  const windows = /^([a-z]:|\\\\)/i.test(boardPath);
  const unified = windows ? boardPath.replace(/\\/g, '/').toLowerCase() : boardPath;
  return unified.replace(/(?!^)\/{2,}/g, '/').replace(/\/+$/, '');
}

function readAll(storage: KeyValueStorage | null): Array<[string, TranscriptRecord]> {
  try {
    const raw: unknown = JSON.parse(storage?.getItem(TRANSCRIPTS_KEY) ?? 'null');
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return [];
    return Object.entries(raw).filter((entry): entry is [string, TranscriptRecord] => {
      const record = entry[1] as Partial<TranscriptRecord> | null;
      return typeof record?.path === 'string' && typeof record.sha256 === 'string';
    });
  } catch {
    return [];
  }
}

export function loadTranscriptRecord(storage: KeyValueStorage | null, boardPath: string): TranscriptRecord | null {
  const key = transcriptBoardKey(boardPath);
  return readAll(storage).find(([k]) => k === key)?.[1] ?? null;
}

export function saveTranscriptRecord(storage: KeyValueStorage | null, boardPath: string, record: TranscriptRecord): void {
  if (!storage) return;
  const key = transcriptBoardKey(boardPath);
  const others = readAll(storage).filter(([k]) => k !== key);
  const kept = [...others, [key, record] as [string, TranscriptRecord]].slice(-MAX_TRANSCRIPTS);
  try {
    storage.setItem(TRANSCRIPTS_KEY, JSON.stringify(Object.fromEntries(kept)));
  } catch {
    // Quota / private mode: the next conversion writes a new file instead of updating this one.
  }
}
