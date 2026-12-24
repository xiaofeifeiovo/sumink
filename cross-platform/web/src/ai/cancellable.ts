import { newId } from '../model/ids';
import { CancelledError, raceAbort } from './types';

/**
 * One IPC call that can be cancelled. IPC promises can't be aborted: when `signal` aborts, the
 * caller stops waiting at once (`CancelledError`) and `cancel` tells the desktop to stop the work,
 * identified by the `requestId` the call was started with.
 */
export async function runCancellable<T>(
  start: (requestId: string) => Promise<T>,
  cancel: (requestId: string) => Promise<void>,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) throw new CancelledError();
  const requestId = newId();
  const onAbort = () => void cancel(requestId).catch(() => undefined);
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    return await raceAbort(start(requestId), signal);
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}
