import { resolve } from 'node:path';
import { defineConfig } from 'vite';
import { ariaWorkspace } from './scripts/aria-workspace.mjs';
import { frameScripts } from './scripts/vite-frame-scripts.mjs';

const demo = path => resolve(process.cwd(), 'src/demo', path);

export default defineConfig({
  root: resolve(process.cwd(), 'src/demo'),
  base: '/demo/',
  // The same React Aria workspace the desktop and phone apps build (vite.config.js).
  plugins: [...ariaWorkspace({ demo: true }), frameScripts()],
  define: { 'import.meta.env.MAILVAULT_ARIA_DEMO': 'true' },
  // Same as vite.config.js: the Insights worker's graph holds a dynamic
  // import that rollup splits into a chunk, which an IIFE worker cannot.
  worker: {
    format: 'es',
  },
  resolve: {
    alias: {
      '@review/elements': resolve(process.cwd(), 'src/ui/aria/elements.jsx'),
      [resolve(process.cwd(), 'src/services/billingApi.js')]: demo('billingApi.js'),
      '@tauri-apps/api/core': demo('tauri-core.js'),
      '@tauri-apps/api/event': demo('tauri-event.js'),
      '@tauri-apps/api/path': demo('tauri-path.js'),
      '@tauri-apps/api/app': demo('tauri-app.js'),
      '@tauri-apps/plugin-fs': demo('tauri-fs.js'),
      '@tauri-apps/plugin-dialog': demo('tauri-dialog.js'),
      '@tauri-apps/plugin-shell': demo('tauri-shell.js'),
    },
  },
  build: {
    outDir: resolve(process.cwd(), 'website/demo'),
    emptyOutDir: true,
    // Same as vite.config.js: a small font would otherwise inline as data:.
    assetsInlineLimit: file => (/\.(woff2?|ttf|otf|eot)$/i.test(file) ? false : undefined),
    rollupOptions: {
      input: [resolve(process.cwd(), 'src/demo/index.html'), resolve(process.cwd(), 'src/demo/mobile.html')],
      output: {
        entryFileNames: 'assets/[name]-[hash].js',
        chunkFileNames: 'assets/[name]-[hash].js',
        assetFileNames: 'assets/[name]-[hash][extname]',
      },
    },
  },
});
