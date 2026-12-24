/*
 * Sumink offline service worker.
 *
 * - Install: precaches the app shell plus every hashed build asset listed in `sw-manifest.json`
 *   (written by `vite.config.ts`), so lazily loaded chunks such as the pdf.js reader and its
 *   bundled `pdf.worker` work offline even before the first PDF is opened. All or nothing: a
 *   worker is only installed together with an `index.html` and the assets that page needs.
 * - Fetch: network-first for navigations; stale-while-revalidate for other same-origin GETs
 *   (pdf.js CMaps / standard fonts / decoder wasm under `pdfjs/` are cached on first use).
 * - Activate: deletes the caches of every older version. A new version waits until the pages of the
 *   old one are closed: those may still load chunks that only exist in the old cache.
 */

// The build replaces the placeholder with a digest of the shell and the precached assets, so every
// deployment changes this file and gets a cache of its own. Unreplaced (dev) it is a valid name too.
const CACHE = 'sumink-shell-__SUMINK_CACHE_VERSION__';
const SHELL = ['./', './index.html', './manifest.webmanifest', './favicon.svg', './icons/icon-192.svg', './icons/icon-512.svg'];
const MANIFEST = './sw-manifest.json';

/** Build assets from the manifest; none when the server has no manifest (dev). */
async function buildAssets() {
  const response = await fetch(MANIFEST, { cache: 'no-store' });
  if (!response.ok) return [];
  const list = await response.json().catch(() => null);
  if (!Array.isArray(list)) return [];
  return list.filter((u) => typeof u === 'string' && !u.includes('..')).map((u) => './' + u.replace(/^\.?\//, ''));
}

async function precache() {
  const assets = await buildAssets();
  const cache = await caches.open(CACHE);
  // The shell's names never change: past the HTTP cache, which may still hold the last version.
  await cache.addAll([...SHELL.map((url) => new Request(url, { cache: 'reload' })), ...assets]);
}

self.addEventListener('install', (event) => {
  event.waitUntil(precache());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key.startsWith('sumink-') && key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  // Partial content cannot be stored; let the browser handle it.
  if (request.headers.has('range')) return;
  if (url.pathname.endsWith('/sw-manifest.json')) return;

  // Navigations: network first so a new deploy shows up, falling back to the cached shell offline.
  // The page from the network is not cached: it may belong to a newer version, whose assets this
  // cache does not have. The newer worker precaches it with them.
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request).catch(async () => {
        const cache = await caches.open(CACHE);
        const pages = [await cache.match('./index.html'), await cache.match('./')];
        // Some hosts redirect `/index.html` to `/`; a redirected copy can't answer a navigation.
        return pages.find((page) => page && !page.redirected) || Response.error();
      }),
    );
    return;
  }

  // Hashed assets, wasm, pdf.js worker / CMaps / fonts, icons: cache first, refresh in the background.
  const isPage = url.pathname.endsWith('/') || url.pathname.endsWith('/index.html');
  event.respondWith(
    caches.open(CACHE).then((cache) =>
      cache.match(request).then((cached) => {
        const network = fetch(request)
          .then((response) => {
            if (response.ok && response.type === 'basic' && !isPage) cache.put(request, response.clone());
            return response;
          })
          .catch(() => cached || Response.error());
        if (cached) {
          event.waitUntil(network.catch(() => undefined));
          return cached;
        }
        return network;
      }),
    ),
  );
});
