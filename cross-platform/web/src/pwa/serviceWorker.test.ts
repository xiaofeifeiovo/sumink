import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { CACHE_VERSION_PLACEHOLDER, cacheVersion, versionedServiceWorker } from './buildServiceWorker';

const template = readFileSync(fileURLToPath(new URL('../../public/sw.js', import.meta.url)), 'utf8');
const ORIGIN = 'https://app.test';
const BASE = `${ORIGIN}/board/`;

describe('build step', () => {
  it('the version follows names and contents, not their order', () => {
    const version = cacheVersion([
      ['index.html', '<a>'],
      ['sw-manifest.json', '[]'],
    ]);
    expect(version).toMatch(/^[0-9a-f]{16}$/);
    expect(cacheVersion([['sw-manifest.json', '[]'], ['index.html', new TextEncoder().encode('<a>')]])).toBe(version);
    expect(cacheVersion([['index.html', '<b>'], ['sw-manifest.json', '[]']])).not.toBe(version);
    expect(cacheVersion([['index2.html', '<a>'], ['sw-manifest.json', '[]']])).not.toBe(version);
    // Contents can't run into each other.
    expect(cacheVersion([['a', 'xy'], ['b', '']])).not.toBe(cacheVersion([['a', 'x'], ['b', 'y']]));
  });

  it('puts the version into the real sw.js, and refuses one without the placeholder', () => {
    expect(template).toContain(CACHE_VERSION_PLACEHOLDER);
    const built = versionedServiceWorker(template, 'abc');
    expect(built).toContain("const CACHE = 'sumink-shell-abc';");
    expect(built).not.toContain(CACHE_VERSION_PLACEHOLDER);
    expect(() => versionedServiceWorker('const CACHE = "fixed";', 'abc')).toThrow('placeholder');
  });
});

/** The Cache Storage of one origin. */
class FakeCaches {
  readonly stores = new Map<string, Map<string, Response>>();
  constructor(private readonly network: (request: Request) => Promise<Response>) {}
  async keys() {
    return [...this.stores.keys()];
  }
  async delete(name: string) {
    return this.stores.delete(name);
  }
  async open(name: string) {
    const entries = this.stores.get(name) ?? new Map<string, Response>();
    this.stores.set(name, entries);
    const urlOf = (r: string | Request) => (typeof r === 'string' ? new URL(r, BASE).href : r.url);
    return {
      match: async (r: string | Request) => entries.get(urlOf(r))?.clone(),
      put: async (r: string | Request, response: Response) => void entries.set(urlOf(r), response),
      addAll: async (list: Array<string | Request>) => {
        const loaded = await Promise.all(
          list.map(async (r) => {
            const request = typeof r === 'string' ? new Request(new URL(r, BASE)) : r;
            const response = await this.network(request);
            if (!response.ok) throw new TypeError(`${request.url}: ${response.status}`);
            return [request.url, response] as const;
          }),
        );
        for (const [url, response] of loaded) entries.set(url, response);
      },
    };
  }
}

/** One deployment on a server, and the worker of a build running against it. */
function setup(version: string, shared?: { site: Map<string, string>; caches: FakeCaches; state: { online: boolean } }) {
  const site = shared?.site ?? new Map<string, string>();
  const state = shared?.state ?? { online: true };
  const network = async (request: Request): Promise<Response> => {
    if (!state.online) throw new TypeError('Failed to fetch');
    const body = site.get(new URL(request.url).pathname.replace('/board/', '') || 'index.html');
    const response = new Response(body ?? 'missing', { status: body === undefined ? 404 : 200 });
    Object.defineProperty(response, 'type', { value: 'basic' });
    return response;
  };
  const caches = shared?.caches ?? new FakeCaches(network);
  const handlers = new Map<string, (event: object) => void>();
  let claimed = 0;
  // Relative URLs resolve against the worker's own address.
  class WorkerRequest extends Request {
    constructor(input: string | URL | Request, init?: RequestInit) {
      super(typeof input === 'string' ? new URL(input, BASE) : input, init);
    }
  }
  const self = {
    location: new URL('sw.js', BASE),
    clients: { claim: async () => (claimed += 1) },
    addEventListener: (type: string, fn: (event: object) => void) => handlers.set(type, fn),
    skipWaiting: () => {
      throw new Error('open pages would lose their assets');
    },
  };
  const fetchFn = (r: string | Request, init?: RequestInit) => network(typeof r === 'string' ? new WorkerRequest(r, init) : r);
  vm.runInNewContext(versionedServiceWorker(template, version), { self, caches, fetch: fetchFn, Request: WorkerRequest, Response, URL, Promise });

  const lifecycle = async (type: 'install' | 'activate') => {
    const waits: Promise<unknown>[] = [];
    handlers.get(type)!({ waitUntil: (p: Promise<unknown>) => waits.push(p) });
    await Promise.all(waits);
  };
  /** The worker's answer, or null when it leaves the request to the browser. */
  const request = async (path: string, options: { navigate?: boolean; method?: string; range?: boolean } = {}): Promise<Response | null> => {
    let answer: Promise<Response> | null = null;
    const waits: Promise<unknown>[] = [];
    handlers.get('fetch')!({
      request: Object.assign(new Request(new URL(path, BASE), { method: options.method ?? 'GET', headers: options.range ? { range: 'bytes=0-1' } : {} }), {}) as Request,
      ...(options.navigate ? { request: navigation(path) } : {}),
      respondWith: (p: Promise<Response>) => (answer = p),
      waitUntil: (p: Promise<unknown>) => waits.push(p),
    });
    const response = answer ? await (answer as Promise<Response>) : null;
    await Promise.all(waits);
    return response;
  };
  return { site, caches, state, lifecycle, request, claimed: () => claimed, shared: { site, caches, state } };
}

/** `new Request` can't be given `mode: 'navigate'`. */
function navigation(path: string): Request {
  const request = new Request(new URL(path, BASE));
  Object.defineProperty(request, 'mode', { value: 'navigate' });
  return request;
}

/** Publishes a build: the shell, one hashed script and the manifest naming it. */
function deploy(site: Map<string, string>, build: string) {
  site.clear();
  for (const name of ['manifest.webmanifest', 'favicon.svg', 'icons/icon-192.svg', 'icons/icon-512.svg']) site.set(name, `${name} ${build}`);
  site.set('index.html', `page ${build}`);
  site.set(`assets/index-${build}.js`, `script ${build}`);
  site.set('sw-manifest.json', JSON.stringify([`assets/index-${build}.js`]));
}

const text = async (response: Response | null) => (response ? response.text() : null);

describe('public/sw.js', () => {
  it('installs the page together with the assets it needs, in a cache of its own version', async () => {
    const t = setup('v1');
    deploy(t.site, 'one');
    await t.lifecycle('install');
    expect(await t.caches.keys()).toEqual(['sumink-shell-v1']);
    expect([...t.caches.stores.get('sumink-shell-v1')!.keys()].sort()).toEqual(
      ['', 'assets/index-one.js', 'favicon.svg', 'icons/icon-192.svg', 'icons/icon-512.svg', 'index.html', 'manifest.webmanifest'].map((p) => BASE + p),
    );
    t.state.online = false;
    expect(await text(await t.request('', { navigate: true }))).toBe('page one');
    expect(await text(await t.request('assets/index-one.js'))).toBe('script one');
  });

  it('does not install half a version: one missing asset fails it', async () => {
    const t = setup('v1');
    deploy(t.site, 'one');
    t.site.delete('assets/index-one.js');
    await expect(t.lifecycle('install')).rejects.toThrow('404');
    expect(t.caches.stores.get('sumink-shell-v1')!.size).toBe(0);
  });

  it('a new deployment never mixes with the old cache, and replaces it on activation', async () => {
    const old = setup('v1');
    deploy(old.site, 'one');
    await old.lifecycle('install');
    await old.lifecycle('activate');
    await old.caches.open('sumink-shell-v2'); // the fixed name earlier versions used
    await old.caches.open('someone-else');

    deploy(old.site, 'two');
    // The old worker still answers: the new page comes from the network and is not stored …
    expect(await text(await old.request('', { navigate: true }))).toBe('page two');
    old.state.online = false;
    // … so offline the old page still finds its own script.
    expect(await text(await old.request('', { navigate: true }))).toBe('page one');
    expect(await text(await old.request('assets/index-one.js'))).toBe('script one');
    old.state.online = true;

    const next = setup('v2-new', old.shared);
    await next.lifecycle('install');
    expect(await text(await old.request('assets/index-one.js'))).toBe('script one'); // until its pages are closed
    await next.lifecycle('activate');
    expect(await next.caches.keys()).toEqual(['someone-else', 'sumink-shell-v2-new']);
    expect(next.claimed()).toBe(1);
    next.state.online = false;
    expect(await text(await next.request('index.html', { navigate: true }))).toBe('page two');
  });

  it('offline, a redirected copy of index.html is not used for a navigation', async () => {
    const t = setup('v1');
    deploy(t.site, 'one');
    await t.lifecycle('install');
    const entries = t.caches.stores.get('sumink-shell-v1')!;
    const redirected = new Response('page one');
    Object.defineProperty(redirected, 'redirected', { value: true });
    redirected.clone = () => redirected;
    entries.set(`${BASE}index.html`, redirected);
    t.state.online = false;
    expect((await t.request('', { navigate: true }))!.redirected).toBe(false);
    entries.delete(BASE);
    expect((await t.request('', { navigate: true }))!.type).toBe('error');
  });

  it('caches other assets on first use, never pages, partial content or the manifest', async () => {
    const t = setup('v1');
    deploy(t.site, 'one');
    t.site.set('pdfjs/cmaps/a.bcmap', 'cmap');
    await t.lifecycle('install');
    expect(await text(await t.request('pdfjs/cmaps/a.bcmap'))).toBe('cmap');
    t.state.online = false;
    expect(await text(await t.request('pdfjs/cmaps/a.bcmap'))).toBe('cmap');
    expect((await t.request('missing.js'))!.type).toBe('error');
    t.state.online = true;
    expect(await t.request('pdfjs/cmaps/a.bcmap', { range: true })).toBeNull();
    expect(await t.request('sw-manifest.json')).toBeNull();
    expect(await t.request('x', { method: 'POST' })).toBeNull();
    // Fetched by a script rather than navigated to: still not refreshed on its own.
    deploy(t.site, 'two');
    await t.request('index.html');
    t.state.online = false;
    expect(await text(await t.request('', { navigate: true }))).toBe('page one');
  });
});
