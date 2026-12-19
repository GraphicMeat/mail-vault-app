import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import demo from './vite.demo.config.js';

// The website demo (/demo/) for local review: launch theme, no analytics, its own
// output directory so a review build never overwrites website/demo.
export default {
  ...demo,
  plugins: [
    ...demo.plugins,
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
