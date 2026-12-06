/*
 * Sumink offline service worker.
 *
 * - Install: precaches the app shell plus every hashed build asset listed in `sw-manifest.json`
 *   (written by `vite.config.ts`), so lazily loaded chunks such as the pdf.js reader and its
 *   bundled `pdf.worker` work offline even before the first PDF is opened.
 * - Fetch: network-first for navigations; stale-while-revalidate for other same-origin GETs
 *   (pdf.js CMaps / standard fonts / decoder wasm under `pdfjs/` are cached on first use).
 * - Activate: deletes every older cache (`sumink-shell-v1`, …).
 */
const CACHE = 'sumink-shell-v2';
const SHELL = ['./', './index.html', './manifest.webmanifest', './favicon.svg', './icons/icon-192.svg', './icons/icon-512.svg'];
const MANIFEST = './sw-manifest.json';

/** Build assets from the manifest (best effort: a missing manifest, e.g. in dev, is fine). */
async function precacheBuildAssets(cache) {
  try {
    const response = await fetch(MANIFEST, { cache: 'no-store' });
    if (!response.ok) return;
    const list = await response.json();
    if (!Array.isArray(list)) return;
    const urls = list.filter((u) => typeof u === 'string' && !u.includes('..')).map((u) => './' + u.replace(/^\.?\//, ''));
    // One failing asset must not abort the install.
    await Promise.all(urls.map((url) => cache.add(url).catch(() => undefined)));
  } catch {
    // Offline install or no manifest.
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(SHELL).then(() => precacheBuildAssets(cache)))
      .then(() => self.skipWaiting()),
  );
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
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response.ok) {
            const copy = response.clone();
            caches.open(CACHE).then((cache) => cache.put('./index.html', copy));
          }
          return response;
        })
        .catch(() => caches.match('./index.html').then((hit) => hit || caches.match('./'))),
    );
    return;
  }

  // Hashed assets, wasm, pdf.js worker / CMaps / fonts, icons: cache first, refresh in the background.
  event.respondWith(
    caches.open(CACHE).then((cache) =>
      cache.match(request).then((cached) => {
        const network = fetch(request)
          .then((response) => {
            if (response.ok && response.type === 'basic') cache.put(request, response.clone());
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
