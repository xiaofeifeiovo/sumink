import { describe, expect, it } from 'vitest';
import type { FileHandleLike } from './fileIO';
import { openLaunchedFile, type LaunchedFileActions } from './launchQueue';

const handleOf = (name: string, read: () => Promise<string> = async () => `json of ${name}`): FileHandleLike => ({
  name,
  getFile: async () => ({ name, text: read }) as unknown as File,
});

function recorder(answer: boolean) {
  const calls: unknown[][] = [];
  const actions: LaunchedFileActions = {
    confirmDiscard: async () => {
      calls.push(['confirm']);
      return answer;
    },
    load: (...args) => void calls.push(['load', ...args]),
    onError: (error) => void calls.push(['error', (error as Error).message]),
  };
  return { calls, actions };
}

describe('files opened from the OS (installed PWA)', () => {
  it('asks before replacing the open board, then loads the file with its handle', async () => {
    const { calls, actions } = recorder(true);
    const handle = handleOf('b.sumink');
    await openLaunchedFile({ files: [handle] }, actions);
    expect(calls).toEqual([['confirm'], ['load', 'json of b.sumink', 'b.sumink', handle]]);
  });

  it('keeps the open board when the user declines', async () => {
    const { calls, actions } = recorder(false);
    await openLaunchedFile({ files: [handleOf('b.sumink')] }, actions);
    expect(calls).toEqual([['confirm']]);
  });

  it('reports an unreadable file without asking anything', async () => {
    const { calls, actions } = recorder(true);
    const broken = handleOf('b.sumink', async () => {
      throw new Error('gone');
    });
    await openLaunchedFile({ files: [broken] }, actions);
    expect(calls).toEqual([['error', 'gone']]);
  });

  it('ignores a launch without files', async () => {
    const { calls, actions } = recorder(true);
    await openLaunchedFile({ files: [] }, actions);
    expect(calls).toEqual([]);
  });
});
