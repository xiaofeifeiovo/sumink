/**
 * `.sumink` (plus backward-compatible `.inkboard` open) and PNG download. Uses the File System Access API where available
 * (Chrome, Edge — "保存" then rewrites the same file), else `<input type="file">` and a Blob download
 * (Safari, Firefox, iPadOS, Android).
 */

interface FilePickerAcceptType {
  description?: string;
  accept: Record<string, string[]>;
}
interface WritableFileStream {
  write(data: Blob | string): Promise<void>;
  close(): Promise<void>;
}
export interface FileHandleLike {
  readonly name: string;
  getFile(): Promise<File>;
  createWritable?(): Promise<WritableFileStream>;
}
interface FsaWindow {
  showOpenFilePicker?: (options?: { types?: FilePickerAcceptType[]; multiple?: boolean; excludeAcceptAllOption?: boolean }) => Promise<FileHandleLike[]>;
  showSaveFilePicker?: (options?: { suggestedName?: string; types?: FilePickerAcceptType[] }) => Promise<FileHandleLike>;
}

export const SUMINK_EXTENSION = '.sumink';
export const LEGACY_BOARD_EXTENSIONS = ['.inkboard'] as const;
const SUMINK_OPEN_TYPES: FilePickerAcceptType[] = [
  {
    description: 'Sumink',
    accept: {
      'application/x-sumink+json': [SUMINK_EXTENSION],
      'application/x-inkboard+json': [...LEGACY_BOARD_EXTENSIONS],
    },
  },
];
const SUMINK_SAVE_TYPES: FilePickerAcceptType[] = [
  { description: 'Sumink', accept: { 'application/x-sumink+json': [SUMINK_EXTENSION] } },
];

const fsa = (): FsaWindow => (typeof window === 'undefined' ? {} : (window as unknown as FsaWindow));

export function supportsFileSystemAccess(): boolean {
  return typeof fsa().showOpenFilePicker === 'function' && typeof fsa().showSaveFilePicker === 'function';
}

export function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError';
}

/** True for `.sumink` and legacy `.inkboard` file names (case-insensitive). */
export function isBoardFileName(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  return lower.endsWith(SUMINK_EXTENSION) || LEGACY_BOARD_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

/** Normalizes a board file name to `.sumink` (keeps `.sumink`, replaces `.inkboard` with `.sumink`, else appends `.sumink`). */
export function normalizeSuminkFileName(suggestedName: string): string {
  const lower = suggestedName.toLowerCase();
  if (lower.endsWith(SUMINK_EXTENSION)) return suggestedName;
  for (const legacy of LEGACY_BOARD_EXTENSIONS) {
    if (lower.endsWith(legacy)) return suggestedName.slice(0, -legacy.length) + SUMINK_EXTENSION;
  }
  return suggestedName + SUMINK_EXTENSION;
}

/** "notes.sumink" / "notes.inkboard" → "notes". */
export function baseName(fileName: string): string {
  const lower = fileName.toLowerCase();
  for (const ext of [SUMINK_EXTENSION, ...LEGACY_BOARD_EXTENSIONS]) {
    if (lower.endsWith(ext)) return fileName.slice(0, -ext.length);
  }
  return fileName.replace(/\.[^.]+$/, '');
}

export interface OpenedFile {
  name: string;
  text: string;
  handle: FileHandleLike | null;
}

/** Lets the user pick a `.sumink` (or legacy `.inkboard`) file; null when cancelled. */
export async function pickSuminkFile(): Promise<OpenedFile | null> {
  const picker = fsa().showOpenFilePicker;
  if (picker) {
    try {
      const [handle] = await picker({ types: SUMINK_OPEN_TYPES, multiple: false });
      const file = await handle.getFile();
      return { name: file.name, text: await file.text(), handle };
    } catch (error) {
      if (isAbortError(error)) return null;
      throw error;
    }
  }
  const files = await pickFilesWithInput(`${SUMINK_EXTENSION},${LEGACY_BOARD_EXTENSIONS.join(',')},application/json`, false);
  if (files.length === 0) return null;
  return { name: files[0].name, text: await files[0].text(), handle: null };
}

/** Hidden `<input type="file">`; resolves with [] when the dialog is dismissed (where detectable). */
export function pickFilesWithInput(accept: string, multiple: boolean): Promise<File[]> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.multiple = multiple;
    input.style.display = 'none';
    let settled = false;
    const finish = (files: File[]) => {
      if (settled) return;
      settled = true;
      input.remove();
      resolve(files);
    };
    input.addEventListener('change', () => finish(Array.from(input.files ?? [])));
    input.addEventListener('cancel', () => finish([]));
    document.body.appendChild(input);
    input.click();
  });
}

export interface SaveResult {
  name: string;
  handle: FileHandleLike | null;
}

/**
 * Writes `json`. With a writable `handle` (and not `saveAs`) the same file is overwritten;
 * otherwise a save picker or a download is used. Null when the user cancelled.
 */
export async function saveSuminkFile(
  json: string,
  suggestedName: string,
  handle: FileHandleLike | null,
  saveAs: boolean,
): Promise<SaveResult | null> {
  const blob = new Blob([json], { type: 'application/json' });
  const fileName = normalizeSuminkFileName(suggestedName);
  try {
    let target = !saveAs ? handle : null;
    const savePicker = fsa().showSaveFilePicker;
    if (!target && savePicker) target = await savePicker({ suggestedName: fileName, types: SUMINK_SAVE_TYPES });
    if (target?.createWritable) {
      const stream = await target.createWritable();
      await stream.write(blob);
      await stream.close();
      return { name: target.name, handle: target };
    }
  } catch (error) {
    if (isAbortError(error)) return null;
    throw error;
  }
  downloadBlob(blob, fileName);
  return { name: fileName, handle: null };
}

/**
 * Rewrites the file behind an already-granted writable `handle` (autosave of a board bound to a
 * File System Access file). Never opens a picker and never falls back to a download: throws when
 * the handle cannot be written.
 */
export async function writeBoardToHandle(json: string, handle: FileHandleLike): Promise<void> {
  if (!handle.createWritable) throw new Error(`「${handle.name}」不可写入`);
  const stream = await handle.createWritable();
  await stream.write(new Blob([json], { type: 'application/json' }));
  await stream.close();
}

export function downloadBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}
