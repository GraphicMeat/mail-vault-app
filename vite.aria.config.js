import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ariaWorkspace } from './scripts/aria-workspace.mjs';
import demo from './vite.demo.config.js';
import { frameScripts } from './scripts/vite-frame-scripts.mjs';

// Same app, translations and simulated backend as /demo/. Never overwrite
// the checked-in website demo when building the review version.
export default {
  ...demo,
  define: { ...demo.define, 'import.meta.env.MAILVAULT_ARIA_DEMO': 'true' },
  resolve: {
    alias: { ...demo.resolve.alias, '@review/elements': resolve('src/ui/aria/elements.jsx') },
  },
  plugins: [
    ...ariaWorkspace({demo:true}),
    frameScripts(),
    { name:'demo-html',
      transformIndexHtml: {
        order: 'pre',
        handler(html, ctx) {
          if (ctx.filename.endsWith('/mobile.html')) return html;
          // The local review has no website analytics.
          const launch = readFileSync(resolve('public/launch-theme.js'), 'utf8');
          return html
            .replace(
              'data-theme="dark" data-palette="graphite"',
              'data-shell="preview" data-palette="blue"',
            )
            .replace(
              '<head>',
              `<head><script>${launch}</script><style>html[data-theme="dark"]{background:#0a0a0f;color-scheme:dark}html[data-theme="light"]{background:#f1f7fe;color-scheme:light}</style>`,
            )
            .replace(
              /<script defer src="\/gm\.js"[^>]*><\/script>/,
              '<link rel="icon" href="data:,">',
            );
        },
      },
    },
  ],
  build: { ...demo.build, outDir: resolve('node_modules/.cache/mailvault-aria') },
};
