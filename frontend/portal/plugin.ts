// The field app's installable parts. Vite only builds the page; this plugin adds, next to it in the output:
//   /portal/sw.js                the service worker, with the build's own hashed files listed so they are saved on the phone
//   /portal/manifest.webmanifest and /portal/icons/*   the install manifest and its icons
// The cache name changes with every build, so a phone that updates drops the old saved files cleanly.
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Plugin, Rollup } from 'vite';

type OutputBundle = Rollup.OutputBundle;
type OutputAsset = Rollup.OutputAsset;
type OutputChunk = Rollup.OutputChunk;

const STATIC = join(import.meta.dirname, 'static');
const CACHE_PREFIX = 'fieldline-field-shell-v4';

/** Every file the page needs: what its HTML references, then each chunk's imports, lazy imports, styles and assets. */
function shellFiles(bundle: OutputBundle): string[] {
  const html = bundle['portal/index.html'] as OutputAsset | undefined;
  if (!html) throw new Error('portal/index.html is not in the bundle');
  const files = new Set<string>();
  const add = (name: string): void => {
    if (files.has(name)) return;
    files.add(name);
    const item = bundle[name];
    if (item?.type !== 'chunk') return;
    const c = item as OutputChunk;
    for (const n of [...c.imports, ...c.dynamicImports]) add(n);
    const meta = (c as OutputChunk & { viteMetadata?: { importedCss: Set<string>; importedAssets: Set<string> } }).viteMetadata;
    for (const n of [...(meta?.importedCss ?? []), ...(meta?.importedAssets ?? [])]) add(n);
  };
  for (const m of String(html.source).matchAll(/(?:src|href)="\/(assets\/[^"#?]+)"/g)) add(m[1] as string);
  return [...files].sort();
}

export function portalFiles(): Plugin {
  return {
    name: 'fieldline-portal-files',
    apply: 'build',
    generateBundle: {
      order: 'post',
      handler(_options, bundle) {
        const shell = [
          '/portal/', '/portal/manifest.webmanifest',
          ...readdirSync(join(STATIC, 'icons')).filter((f) => /\.(png|svg)$/.test(f) && !f.includes('maskable')).sort().map((f) => `/portal/icons/${f}`),
          ...shellFiles(bundle).map((f) => `/${f}`),
        ];
        const template = readFileSync(join(STATIC, 'sw.js'), 'utf8');
        const hash = createHash('sha1').update(template).update(shell.join('\n')).digest('hex').slice(0, 10);
        const source = template.replace('__CACHE__', `${CACHE_PREFIX}-${hash}`).replace('__SHELL__', JSON.stringify(shell, null, 2));
        this.emitFile({ type: 'asset', fileName: 'portal/sw.js', source });
        this.emitFile({ type: 'asset', fileName: 'portal/manifest.webmanifest', source: readFileSync(join(STATIC, 'manifest.webmanifest')) });
        for (const f of readdirSync(join(STATIC, 'icons'))) this.emitFile({ type: 'asset', fileName: `portal/icons/${f}`, source: readFileSync(join(STATIC, 'icons', f)) });
      },
    },
  };
}
