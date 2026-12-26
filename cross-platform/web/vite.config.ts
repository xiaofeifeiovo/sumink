/// <reference types="vitest/config" />
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { buildCommit } from './src/buildCommit';
import { cacheVersion, versionedServiceWorker } from './src/pwa/buildServiceWorker';

/** pdf.js resource folders the reader needs at runtime (served at `pdfjs/<folder>/…`). */
const PDFJS_ASSET_DIRS = ['cmaps', 'standard_fonts', 'wasm', 'iccs'] as const;

/**
 * Bundles pdf.js CMaps, standard fonts, decoder wasm and ICC profiles with the app (zero CDN):
 * served from `node_modules` in dev, emitted under `pdfjs/` in builds (`ai/pdfLoader.ts`).
 * Also writes `sw-manifest.json`, the hashed assets the service worker precaches, and `sw.js` with a
 * cache name of its own for this build (`src/pwa/buildServiceWorker.ts`).
 */
function pdfjsAssets(): Plugin {
  const root = dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));
  const files = (dir: string) => {
    const full = join(root, dir);
    return existsSync(full) ? readdirSync(full).filter((name) => statSync(join(full, name)).isFile() && !name.startsWith('LICENSE')) : [];
  };
  /** Files below `dir`, `/`-separated. */
  const walk = (dir: string, prefix = ''): string[] =>
    readdirSync(join(dir, prefix), { withFileTypes: true })
      .filter((entry) => !entry.name.startsWith('.'))
      .flatMap((entry) => (entry.isDirectory() ? walk(dir, `${prefix}${entry.name}/`) : entry.isFile() ? [prefix + entry.name] : []));
  let publicDir = '';
  return {
    name: 'sumink-pdfjs-assets',
    configResolved(config) {
      publicDir = config.publicDir;
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const match = /\/pdfjs\/([a-z_]+)\/([^/?#]+)/.exec(req.url ?? '');
        if (!match || !(PDFJS_ASSET_DIRS as readonly string[]).includes(match[1])) return next();
        const file = resolve(root, match[1], decodeURIComponent(match[2]));
        if (!file.startsWith(resolve(root, match[1]) + sep) || !existsSync(file)) return next();
        res.setHeader('Content-Type', file.endsWith('.wasm') ? 'application/wasm' : 'application/octet-stream');
        res.end(readFileSync(file));
      });
    },
    generateBundle: {
      order: 'post', // after Vite added `index.html`
      handler(_options, bundle) {
        // Hashed JS / CSS / wasm (lazy chunks and the pdf.js worker included) for the service
        // worker's install-time precache (`public/sw.js`); pdf.js resources are cached on use.
        const precache = JSON.stringify(
          Object.keys(bundle)
            .filter((name) => /\.(m?js|css|wasm)$/.test(name) && !name.startsWith('pdfjs/'))
            .sort(),
        );
        this.emitFile({ type: 'asset', fileName: 'sw-manifest.json', source: precache });

        const page = bundle['index.html'];
        if (page?.type !== 'asset') this.error('index.html is missing from the bundle: sw.js would not change with it');
        const version = cacheVersion([
          ['sw-manifest.json', precache],
          ['index.html', page.source],
          ...walk(publicDir).map((name) => [name, readFileSync(join(publicDir, name))] as const),
        ]);
        // Replaces the unversioned copy Vite takes from `public/`.
        const worker = versionedServiceWorker(readFileSync(join(publicDir, 'sw.js'), 'utf8'), version);
        this.emitFile({ type: 'asset', fileName: 'sw.js', source: worker });

        for (const dir of PDFJS_ASSET_DIRS) {
          for (const name of files(dir)) {
            this.emitFile({ type: 'asset', fileName: `pdfjs/${dir}/${name}`, source: readFileSync(join(root, dir, name)) });
          }
        }
      },
    },
  };
}

/** The version and commit 设置 → 关于与诊断 names (`src/buildInfo.ts`); no commit outside a checkout. */
function buildInfo(): { version: string; commit: string | null } {
  const here = dirname(fileURLToPath(import.meta.url));
  const { version } = JSON.parse(readFileSync(join(here, 'package.json'), 'utf8')) as { version: string };
  return { version, commit: buildCommit(here)?.slice(0, 8) ?? null };
}

export default defineConfig({
  plugins: [react(), pdfjsAssets()],
  define: { __SUMINK_BUILD__: JSON.stringify(buildInfo()) },
  // Relative base so the PWA can be hosted from any sub-path (GitHub Pages, intranet, file servers).
  base: './',
  build: {
    target: 'es2022',
    sourcemap: true,
  },
  server: {
    // Allow testing on an iPad / Android tablet on the same network.
    host: true,
  },
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
  },
});
