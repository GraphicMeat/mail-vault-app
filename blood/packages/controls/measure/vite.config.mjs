// Serves the gallery with the app's own plugin and styles. Run from the app's folder; writes nothing there.
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const app = process.cwd();
const here = dirname(fileURLToPath(import.meta.url));
const { default: desktop } = await import(pathToFileURL(resolve(app, 'vite.config.js')));
const page = `<!doctype html><html lang="en" data-desk data-shell="desktop" data-palette="blue" data-theme="light"><body><div id="root"></div>
<script type="module" src="/@fs${here}/src/components/Gallery.jsx"></script></body></html>`;
const gallery = {
  name: 'controls-gallery',
  enforce: 'pre',
  // The gallery's own file lies outside the app: its packages and @app paths are the app's.
  resolveId(source, importer) {
    if (source === '@app/index-styles') return '\0app-styles.js';
    if (source.startsWith('@app/')) return this.resolve('./' + source.slice(5), resolve(app, 'src/main.jsx'), { skipSelf: true });
    if (importer?.startsWith(here) && !/^[./@]/.test(source)) return this.resolve(source, resolve(app, 'src/main.jsx'), { skipSelf: true });
  },
  // main.jsx's styles, in its order.
  load(id) {
    if (id === '\0app-styles.js') return `import '/src/styles/index.css'; import '/src/ui/mail/index.css'; import '/src/styles/sidebar-navigation.css';`;
  },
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
  cacheDir: process.env.CACHE || '/tmp/controls/vite',
  plugins: [gallery, ...desktop.plugins],
  optimizeDeps: { entries: [], include: ['react', 'react-dom/client', 'react/jsx-dev-runtime', 'lucide-react', 'react-aria-components', 'framer-motion', '@internationalized/date'] },
  server: { host: '127.0.0.1', port: Number(process.env.PORT || 5182), strictPort: true, open: false, watch: null, hmr: false, fs: { allow: [app, here] } },
};
