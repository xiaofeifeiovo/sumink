import { afterEach, describe, expect, it, vi } from 'vitest';
import { openSuminkDb } from './idb';

interface FakeDb {
  closed: boolean;
  close(): void;
  onclose: (() => void) | null;
  onversionchange: (() => void) | null;
  onabort: ((event: { target: unknown }) => void) | null;
}

/** The global `indexedDB`, as far as opening a database goes. */
function stubIndexedDb() {
  const opened: FakeDb[] = [];
  vi.stubGlobal('indexedDB', {
    open: () => {
      const request = { onsuccess: null as (() => void) | null, result: null as FakeDb | null };
      const db: FakeDb = {
        closed: false,
        close() {
          this.closed = true;
        },
        onclose: null,
        onversionchange: null,
        onabort: null,
      };
      queueMicrotask(() => {
        opened.push(db);
        request.result = db;
        request.onsuccess?.();
      });
      return request;
    },
  });
  return opened;
}

const open = async () => (await openSuminkDb()) as unknown as FakeDb;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('openSuminkDb: one connection per page, replaced when it is gone', () => {
  it('opens a new connection after the browser closed the old one', async () => {
    const opened = stubIndexedDb();
    const first = await open();
    expect(await open()).toBe(first);
    first.onclose!();
    const second = await open();
    expect(second).not.toBe(first);
    expect(await open()).toBe(second);
    first.onclose!(); // a late event of the old connection does not drop the new one
    expect(await open()).toBe(second);
    second.onclose!();
    expect(opened).toHaveLength(2);
  });

  it('an aborted transaction bubbling up keeps the connection; an abort of the database drops it', async () => {
    stubIndexedDb();
    const first = await open();
    first.onabort!({ target: { mode: 'readwrite' } });
    expect(await open()).toBe(first);
    first.onabort!({ target: first });
    const second = await open();
    expect(second).not.toBe(first);
    second.onclose!();
  });

  it('closes itself for another tab that upgrades', async () => {
    stubIndexedDb();
    const first = await open();
    first.onversionchange!();
    expect(first.closed).toBe(true);
    const second = await open();
    expect(second).not.toBe(first);
    second.onclose!();
  });
});
