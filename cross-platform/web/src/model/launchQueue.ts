import type { FileHandleLike } from './fileIO';

interface LaunchParams {
  files: FileHandleLike[];
}
/** `window.launchQueue`: files the OS opened with the installed PWA (manifest `file_handlers`). */
export interface LaunchQueue {
  setConsumer(consumer: (params: LaunchParams) => void): void;
}

export interface LaunchedFileActions {
  /** Settles what the open board still owes a file; false keeps that board. */
  confirmDiscard(): Promise<boolean>;
  load(text: string, fileName: string, handle: FileHandleLike): void;
  onError(error: unknown): void;
}

/**
 * Opens a launched file like any other 打开: at a cold start the autosaved draft is already on the
 * canvas, and replacing it also overwrites its only stored copy. The file is read first, so an
 * unreadable one never prompts and nothing can be drawn between the answer and the replacement.
 */
export async function openLaunchedFile({ files }: LaunchParams, actions: LaunchedFileActions): Promise<void> {
  const handle = files[0];
  if (!handle) return;
  try {
    const file = await handle.getFile();
    const text = await file.text();
    if (await actions.confirmDiscard()) actions.load(text, file.name, handle);
  } catch (error) {
    actions.onError(error);
  }
}
