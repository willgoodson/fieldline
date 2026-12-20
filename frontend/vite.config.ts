// Fieldline frontend: a Vite multi-page app. Every page keeps its URL (/signin/, /workorders/ ...): a page is a folder
// here with an index.html, and the build lands in ../internal/web/dist, which the Go binary embeds.
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vue from '@vitejs/plugin-vue';
import { defineConfig, type Plugin } from 'vite';
import { portalFiles } from './portal/plugin';

const root = import.meta.dirname;
const outDir = resolve(root, '../internal/web/dist');

/** Every folder next to this file with an index.html is a page. */
const ported = readdirSync(root, { withFileTypes: true })
  .filter((d) => d.isDirectory() && existsSync(resolve(root, d.name, 'index.html')))
  .map((d) => d.name)
  .sort();

/** The API's first path segments, from the contract, so the dev proxy cannot drift from the server (the Go list is web.APIPrefixes). */
function apiPrefixes(): string[] {
  const spec = JSON.parse(readFileSync(resolve(root, '../openapi/openapi.json'), 'utf8')) as { paths: Record<string, unknown> };
  const fromSpec = Object.keys(spec.paths).map((p) => p.split('/')[1] ?? '').filter(Boolean);
  // Served by the Go server but not described by the contract.
  return [...new Set([...fromSpec, 'health', 'ready', 'openapi.json', 'storage', 'calendar'])].filter((p) => !ported.includes(p));
}

/** Puts the theme script in every page's <head>, so the right colours apply before first paint. */
function themeInit(): Plugin {
  const code = readFileSync(resolve(root, 'src/shared/theme-init.js'), 'utf8');
  return {
    name: 'fieldline-theme-init',
    transformIndexHtml: () => [{ tag: 'script', children: code, injectTo: 'head-prepend' }],
  };
}

/** The build empties its folder; keep the placeholder that lets `go build` embed it before the first build. */
function keepPlaceholder(): Plugin {
  return { name: 'fieldline-keep-placeholder', apply: 'build', closeBundle: () => writeFileSync(resolve(outDir, '.gitkeep'), '') };
}

/** Page folders that the contract also uses as an API prefix. */
const apiShared = (() => {
  const spec = JSON.parse(readFileSync(resolve(root, '../openapi/openapi.json'), 'utf8')) as { paths: Record<string, unknown> };
  return ported.filter((d) => Object.keys(spec.paths).some((p) => p.startsWith(`/${d}/`)));
})();

const target = process.env.FE_API ?? 'http://127.0.0.1:57000';
const proxied = apiPrefixes();

export default defineConfig({
  root,
  base: '/',
  plugins: [vue(), themeInit(), portalFiles(), keepPlaceholder()],
  resolve: { alias: { '@': resolve(root, 'src') } },
  build: {
    outDir,
    emptyOutDir: true,
    rollupOptions: {
      input: Object.fromEntries(ported.map((p) => [p, resolve(root, p, 'index.html')])),
      // Code every page uses (Vue, the shared layer) is one cached file instead of a copy per page; Leaflet only loads
      // on pages with a map.
      output: {
        manualChunks: (id: string) => {
          if (id.includes('leaflet')) return 'leaflet';
          if (id.includes('node_modules/vue') || id.includes('node_modules/@vue')) return 'vue';
          return id.includes('/src/shared/') ? 'shared' : undefined;
        },
      },
    },
  },
  server: {
    host: '127.0.0.1',
    port: 57030,
    strictPort: true,
    // The API goes to the Go server (FE_API); the pages are served by Vite itself.
    proxy: {
      [`^/(${proxied.join('|')})(/|\\?|$)`]: { target, changeOrigin: false },
      // A page folder that is also an API prefix (/admin/ page, /admin/storage API): its sub-paths go to the API.
      ...(apiShared.length ? { [`^/(${apiShared.join('|')})/(?!$|index\\.html|\\?)`]: { target, changeOrigin: false } } : {}),
    },
  },
});
