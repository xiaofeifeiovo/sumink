/// <reference types="vitest/config" />
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { createRequire } from 'node:module';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

/** pdf.js resource folders the reader needs at runtime (served at `pdfjs/<folder>/…`). */
const PDFJS_ASSET_DIRS = ['cmaps', 'standard_fonts', 'wasm', 'iccs'] as const;

/**
 * Bundles pdf.js CMaps, standard fonts, decoder wasm and ICC profiles with the app (zero CDN):
 * served from `node_modules` in dev, emitted under `pdfjs/` in builds (`ai/pdfLoader.ts`).
 * Also writes `sw-manifest.json`, the hashed assets the service worker precaches.
 */
function pdfjsAssets(): Plugin {
  const root = dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));
  const files = (dir: string) => {
    const full = join(root, dir);
    return existsSync(full) ? readdirSync(full).filter((name) => statSync(join(full, name)).isFile() && !name.startsWith('LICENSE')) : [];
  };
  return {
    name: 'sumink-pdfjs-assets',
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
    generateBundle(_options, bundle) {
      // Hashed JS / CSS / wasm (lazy chunks and the pdf.js worker included) for the service
      // worker's install-time precache (`public/sw.js`); pdf.js resources are cached on use.
      const precache = Object.keys(bundle)
        .filter((name) => /\.(m?js|css|wasm)$/.test(name) && !name.startsWith('pdfjs/'))
        .sort();
      this.emitFile({ type: 'asset', fileName: 'sw-manifest.json', source: JSON.stringify(precache) });
      for (const dir of PDFJS_ASSET_DIRS) {
        for (const name of files(dir)) {
          this.emitFile({ type: 'asset', fileName: `pdfjs/${dir}/${name}`, source: readFileSync(join(root, dir, name)) });
        }
      }
    },
  };
}

export default defineConfig({
  plugins: [react(), pdfjsAssets()],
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
