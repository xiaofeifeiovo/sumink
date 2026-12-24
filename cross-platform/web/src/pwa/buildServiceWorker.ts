/**
 * Build step of the service worker (used by `vite.config.ts`, never bundled into the app).
 *
 * Browsers install a new service worker only when the bytes of `sw.js` change. Its cache name
 * therefore carries a digest of everything it precaches: every deployment gets a new worker with a
 * cache of its own, holding an `index.html` that matches the hashed assets next to it.
 */
import { createHash } from 'node:crypto';

export const CACHE_VERSION_PLACEHOLDER = '__SUMINK_CACHE_VERSION__';

/** Digest of named contents (independent of their order). */
export function cacheVersion(files: ReadonlyArray<readonly [name: string, content: string | Uint8Array]>): string {
  const hash = createHash('sha256');
  for (const [name, content] of [...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    hash.update(`${name}\0${typeof content === 'string' ? Buffer.byteLength(content) : content.byteLength}\0`);
    hash.update(content);
  }
  return hash.digest('hex').slice(0, 16);
}

/** `public/sw.js` with its cache name set. Throws when the placeholder is gone, so a build can't lose it silently. */
export function versionedServiceWorker(template: string, version: string): string {
  if (!template.includes(CACHE_VERSION_PLACEHOLDER)) throw new Error(`sw.js has no ${CACHE_VERSION_PLACEHOLDER} placeholder`);
  return template.replaceAll(CACHE_VERSION_PLACEHOLDER, version);
}
