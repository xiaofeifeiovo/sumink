/**
 * Browser / PWA reference import: picks files or a folder (File System Access API, else a hidden
 * `<input>`), applies the same hard limits as the desktop scanner (`REFERENCE_LIMITS`: depth ≤ 3,
 * ≤ 40 files, ≤ 50 MB each, allowed extensions only, hidden / `.git` / `node_modules` ignored),
 * hashes each file and keeps a copy in IndexedDB (`referenceCache.ts`) — the web has no paths to
 * read again later.
 */
import { isAbortError, pickFilesWithInput } from '../model/fileIO';
import { sha256Hex, type ReferenceByteCache } from './referenceCache';
import { REFERENCE_EXTENSIONS, REFERENCE_LIMITS, referenceKindOfName, type ReferenceFileDto, type ReferenceScanResult } from './types';

/** One candidate file; `relativePath` is `/`-separated below the picked folder (folder picks only). */
export interface PickedWebFile {
  file: File;
  relativePath?: string;
}

export interface PickedWebFolder {
  name: string;
  files: PickedWebFile[];
  /** Entries already dropped while walking (too deep). */
  skipped: string[];
}

/** Injectable pickers (tests script them; the defaults open the browser dialogs). */
export interface WebReferencePickers {
  pickFiles(): Promise<File[]>;
  pickFolder(): Promise<PickedWebFolder | null>;
}

const IGNORED_DIRS = new Set(['.git', 'node_modules', '__pycache__']);
const MAX_SKIPPED_LISTED = 50;

const isIgnoredSegment = (segment: string) => segment.startsWith('.') || IGNORED_DIRS.has(segment);

export const REFERENCE_ACCEPT = REFERENCE_EXTENSIONS.map((e) => '.' + e).join(',');

// MARK: - Default pickers

interface FsaFileHandle {
  kind: 'file';
  name: string;
  getFile(): Promise<File>;
}
interface FsaDirectoryHandle {
  kind: 'directory';
  name: string;
  values(): AsyncIterable<FsaFileHandle | FsaDirectoryHandle>;
}
interface FsaWindow {
  showOpenFilePicker?: (options: unknown) => Promise<FsaFileHandle[]>;
  showDirectoryPicker?: (options?: unknown) => Promise<FsaDirectoryHandle>;
}

const fsaWindow = (): FsaWindow => (typeof window === 'undefined' ? {} : (window as unknown as FsaWindow));

async function defaultPickFiles(): Promise<File[]> {
  const picker = fsaWindow().showOpenFilePicker;
  if (picker) {
    try {
      const handles = await picker({
        multiple: true,
        types: [
          {
            description: '参考资料',
            accept: {
              'application/pdf': ['.pdf'],
              'text/markdown': ['.md', '.markdown'],
              'text/plain': ['.txt', '.tex'],
            },
          },
        ],
      });
      return Promise.all(handles.map((h) => h.getFile()));
    } catch (error) {
      if (isAbortError(error)) return [];
      throw error;
    }
  }
  return pickFilesWithInput(REFERENCE_ACCEPT, true);
}

/** Walks a directory handle (names sorted, depth-limited, hidden entries ignored). */
export async function walkDirectoryHandle(root: FsaDirectoryHandle): Promise<PickedWebFolder> {
  const files: PickedWebFile[] = [];
  const skipped: string[] = [];
  const walk = async (dir: FsaDirectoryHandle, prefix: string, depth: number): Promise<void> => {
    const children: Array<FsaFileHandle | FsaDirectoryHandle> = [];
    for await (const child of dir.values()) children.push(child);
    children.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const child of children) {
      if (isIgnoredSegment(child.name)) continue;
      const rel = prefix ? `${prefix}/${child.name}` : child.name;
      if (child.kind === 'directory') {
        if (depth >= REFERENCE_LIMITS.maxDepth) skipped.push(rel);
        else await walk(child, rel, depth + 1);
      } else if (referenceKindOfName(child.name)) {
        // Bounded: stop materializing far past the cap.
        if (files.length > REFERENCE_LIMITS.maxFiles * 2) continue;
        files.push({ file: await child.getFile(), relativePath: rel });
      }
    }
  };
  await walk(root, '', 0);
  return { name: root.name, files, skipped };
}

/** `<input webkitdirectory>`: `webkitRelativePath` is `root/sub/file.md`. */
function pickFolderWithInput(): Promise<PickedWebFolder | null> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    (input as HTMLInputElement & { webkitdirectory: boolean }).webkitdirectory = true;
    input.style.display = 'none';
    let settled = false;
    const finish = (list: File[]) => {
      if (settled) return;
      settled = true;
      input.remove();
      if (list.length === 0) return resolve(null);
      resolve(folderFromRelativePaths(list));
    };
    input.addEventListener('change', () => finish(Array.from(input.files ?? [])));
    input.addEventListener('cancel', () => finish([]));
    document.body.appendChild(input);
    input.click();
  });
}

/** Groups `webkitRelativePath` files under their root folder (depth / hidden rules applied later). */
export function folderFromRelativePaths(list: File[]): PickedWebFolder {
  const first = (list[0] as File & { webkitRelativePath?: string }).webkitRelativePath ?? '';
  const name = first.split('/')[0] || '文件夹';
  const files = list.map((file) => {
    const full = (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
    const parts = full.split('/');
    return { file, relativePath: parts.length > 1 ? parts.slice(1).join('/') : full };
  });
  return { name, files, skipped: [] };
}

async function defaultPickFolder(): Promise<PickedWebFolder | null> {
  const picker = fsaWindow().showDirectoryPicker;
  if (picker) {
    try {
      return await walkDirectoryHandle(await picker({ mode: 'read' }));
    } catch (error) {
      if (isAbortError(error)) return null;
      throw error;
    }
  }
  return pickFolderWithInput();
}

export const defaultWebReferencePickers: WebReferencePickers = {
  pickFiles: defaultPickFiles,
  pickFolder: defaultPickFolder,
};

// MARK: - Import

/**
 * Applies the limits, hashes and caches the accepted files. Folder-relative paths deeper than
 * `maxDepth` folders, hidden segments and other extensions are dropped (the first two counted as
 * skipped); duplicates (same SHA-256) are listed once.
 */
export async function importWebReferenceFiles(
  candidates: PickedWebFile[],
  cache: ReferenceByteCache,
  options: { preSkipped?: string[]; now?: () => number } = {},
): Promise<ReferenceScanResult> {
  const result: ReferenceScanResult = { files: [], truncated: false, skippedCount: 0, skipped: [] };
  const skip = (label: string) => {
    result.skippedCount += 1;
    if (result.skipped.length < MAX_SKIPPED_LISTED) result.skipped.push(label);
  };
  for (const label of options.preSkipped ?? []) skip(label);
  const seen = new Set<string>();
  const ordered = [...candidates].sort((a, b) => {
    const ka = a.relativePath ?? a.file.name;
    const kb = b.relativePath ?? b.file.name;
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
  for (const { file, relativePath } of ordered) {
    const label = relativePath ?? file.name;
    const kind = referenceKindOfName(file.name);
    if (!kind) continue;
    if (relativePath) {
      const segments = relativePath.split('/');
      if (segments.some(isIgnoredSegment)) continue;
      if (segments.length - 1 > REFERENCE_LIMITS.maxDepth) {
        skip(label);
        continue;
      }
    }
    if (file.size > REFERENCE_LIMITS.maxFileBytes) {
      skip(label);
      continue;
    }
    if (result.files.length >= REFERENCE_LIMITS.maxFiles) {
      result.truncated = true;
      skip(label);
      continue;
    }
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await file.arrayBuffer());
    } catch {
      skip(label);
      continue;
    }
    const sha256 = await sha256Hex(bytes);
    if (seen.has(sha256)) continue;
    seen.add(sha256);
    await cache.put({ sha256, name: file.name, kind, size: bytes.byteLength, bytes, storedAt: (options.now ?? Date.now)() });
    const dto: ReferenceFileDto = { path: '', name: file.name, kind, size: bytes.byteLength, sha256 };
    if (relativePath) {
      dto.relativePath = relativePath;
      dto.rootPath = '';
    }
    result.files.push(dto);
  }
  return result;
}
