import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Plugin } from 'vite';
import { defineConfig } from 'vitest/config';

/**
 * `vite build --mode single` writes one self-contained HTML file (dist-single/osu-replay-ghost.html) that
 * works when opened straight from disk: scripts, styles, fonts, the favicon and the worker are inlined.
 */
function singleFile(): Plugin {
  // Keeps `<\/script` / `<!--` inside inline code from ending or confusing the HTML element.
  const escapeScript = (code: string) => code.replace(/<(\/script|!--)/gi, '<\\$1');
  // Every browser that runs this app reads woff2, so the inlined woff fallbacks would only add weight.
  const dropWoff = (css: string) => css.replace(/,\s*url\(data:font\/woff;base64,[^)]*\)\s*format\(["']?woff["']?\)/g, '');
  const favicon = `data:image/svg+xml;base64,${readFileSync(fileURLToPath(new URL('./public/favicon.svg', import.meta.url))).toString('base64')}`;
  return {
    name: 'single-file',
    apply: 'build',
    enforce: 'post',
    generateBundle(_, bundle) {
      const html = bundle['index.html'];
      if (!html || html.type !== 'asset') throw new Error('single-file: index.html missing from the bundle');
      let page = String(html.source);
      const take = (url: string) => {
        const name = url.replace(/^\.?\//, '');
        const file = bundle[name];
        if (!file) throw new Error(`single-file: ${name} missing from the bundle`);
        delete bundle[name];
        return file.type === 'chunk' ? file.code : String(file.source);
      };
      page = page.replace(/<script type="module" crossorigin src="([^"]+)"><\/script>/g,
        (_m, url: string) => `<script type="module">${escapeScript(take(url))}</script>`);
      page = page.replace(/<link rel="stylesheet" crossorigin href="([^"]+)">/g,
        (_m, url: string) => `<style>${dropWoff(take(url)).replace(/<\/style/gi, '<\\/style')}</style>`);
      page = page.replace(/href="\.\/favicon\.svg"/, `href="${favicon}"`);
      const left = Object.keys(bundle).filter((name) => name !== 'index.html');
      if (left.length) throw new Error(`single-file: files were not inlined: ${left.join(', ')}`);
      if (/(src|href)="\.?\/?assets\//.test(page)) throw new Error('single-file: the page still links to assets/');
      html.fileName = 'osu-replay-ghost.html';
      html.source = page;
    },
  };
}

export default defineConfig(({ mode }) => mode === 'single'
  ? {
    base: './',
    // Chrome refuses module workers from blob: URLs on file:// pages, so the inlined worker is a classic script.
    worker: { format: 'iife' },
    resolve: {
      alias: [{ find: /^\.\/engineWorker$/, replacement: fileURLToPath(new URL('./src/app/engineWorker.inline.ts', import.meta.url)) }],
    },
    plugins: [singleFile()],
    build: {
      outDir: 'dist-single',
      emptyOutDir: true,
      copyPublicDir: false,
      assetsInlineLimit: () => true,
      cssCodeSplit: false,
      modulePreload: false,
    },
  }
  : {
    worker: { format: 'es' },
    test: {
      include: ['tests/**/*.test.ts'],
      environment: 'node',
    },
  });
