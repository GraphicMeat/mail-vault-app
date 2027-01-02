// Serves the gallery of MailVault's real overlays with the app's own plugins and styles.
// Run from the app's folder; nothing is written there.
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const app = process.cwd();
const here = dirname(fileURLToPath(import.meta.url));
const { default: desktop } = await import(pathToFileURL(resolve(app, 'vite.config.js')));
// The gallery is served as if it lay among the app's parts, so its imports and the app's JSX plugin work as they are.
const place = resolve(app, 'src/components/LayersGallery.jsx');
const page = `<!doctype html><html lang="en" data-desk data-shell="desktop" data-palette="blue" data-theme="light"><body><div id="root"></div>
<script type="module" src="/src/components/LayersGallery.jsx"></script></body></html>`;
const gallery = {
  name: 'layers-gallery',
  enforce: 'pre',
  resolveId(source) { if (source.endsWith('/LayersGallery.jsx')) return place; },
  load(id) { if (id === place) return readFileSync(resolve(here, 'Gallery.jsx'), 'utf8'); },
  configureServer(server) {
    server.middlewares.use('/gallery', async (req, res) => {
      res.setHeader('Content-Type', 'text/html');
      res.end(await server.transformIndexHtml('/gallery', page));
    });
  },
};
export default {
  ...desktop,
  root: app,
  cacheDir: process.env.CACHE || '/tmp/layers/vite',
  plugins: [gallery, ...desktop.plugins],
  optimizeDeps: { entries: [], include: ['react', 'react-dom', 'react-dom/client', 'react/jsx-dev-runtime', 'lucide-react', 'react-aria-components', 'framer-motion'] },
  server: { host: '127.0.0.1', port: Number(process.env.PORT || 5183), strictPort: true, open: false, watch: null, hmr: false, },
};
