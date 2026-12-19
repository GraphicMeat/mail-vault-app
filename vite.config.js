import { defineConfig } from 'vite';
import { ariaWorkspace } from './scripts/aria-workspace.mjs';
import { resolve } from 'node:path';
import { pdfjsAssets } from './scripts/vite-pdfjs-assets.mjs';
import { frameScripts } from './scripts/vite-frame-scripts.mjs';

export default defineConfig({
  plugins: [...ariaWorkspace(), pdfjsAssets(), frameScripts()],
  resolve: { alias: { '@review/elements': resolve('src/ui/aria/elements.jsx') } },
  define: { 'import.meta.env.ARIA_PHONE': 'false' },
  root: '.',
  // The Insights worker is created as a module worker, and its import graph
  // holds a dynamic import that rollup splits into a chunk: IIFE cannot split.
  worker: {
    format: 'es'
  },
  build: {
    // The CSP has `font-src 'self'` (no data:), so a font under the 4KB inline
    // limit would be inlined into the CSS and blocked. Ship fonts as files.
    assetsInlineLimit: file => (/\.(woff2?|ttf|otf|eot)$/i.test(file) ? false : undefined),
    rollupOptions: {
      input: 'app.html'
    }
  },
  server: {
    port: 5173,
    open: '/app.html',
    proxy: {
      '/api': {
        target: 'http://localhost:3001',
        changeOrigin: true
      }
    }
  }
});
