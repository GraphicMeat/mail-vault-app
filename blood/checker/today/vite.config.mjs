// Builds today's page and the made-up-mail window with the app's own shipped plugins. Runs with the
// app's folder as the current one (its plugins look there) and writes only to $TODAY_OUT.
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const app = process.cwd();
const here = dirname(fileURLToPath(import.meta.url));
const { default: demo } = await import(pathToFileURL(resolve(app, 'vite.demo.config.js')));
const main = resolve(app, 'src/main.jsx');

const NAMES = /\b(primecut|mailvault(?=\.demo)|rackandrind|smokehouse|tenderloin|grilltheory|butchersledger|brineandboard|sizzlemedia|meatpad|cleavercloud)\.(?:studio|demo|com|design|type|co|app|io)\b(?!\/)/g;

const today = {
  name: 'today',
  enforce: 'pre',
  resolveId(source, importer) {
    // As if the app's own entry asked, so the shipped controls take the place of the files they replace.
    if (source.startsWith('@app/')) return this.resolve('./' + source.slice(5), main, { skipSelf: true });
    // The window alone, without the website's header around it.
    if (source === './DemoShell.jsx' && importer?.endsWith('/src/demo/main.jsx')) return resolve(here, 'bare.jsx');
    // The made-up helper program, with a note of everything asked of it.
    if (source === './backend.js' && importer?.endsWith('/src/demo/runtime.js')) return resolve(here, 'backend.js');
    if (importer?.startsWith(here) && !/^[./@\0]/.test(source)) return this.resolve(source, main, { skipSelf: true });
  },
  // Reserved domains only, in everything the made-up mail shows or sends.
  transform: (code, id) => (/\/src\/demo\//.test(id) && (code.includes('@gmail.com') || code.search(NAMES) >= 0)
    ? { code: code.replaceAll('@gmail.com', 'marsh@post.example').replace(NAMES, '$1.example'), map: null } : undefined),
};
const alias = { ...demo.resolve.alias, '@demo-backend': resolve(app, 'src/demo/aria/backend.js') };

export default {
  ...demo,
  root: here,
  base: '/',
  cacheDir: resolve(process.env.TODAY_OUT, '.cache'),
  logLevel: 'error',
  plugins: [today, ...demo.plugins],
  resolve: { ...demo.resolve, alias },
  publicDir: resolve(app, 'public'),
  css: { postcss: app },
  build: { ...demo.build, outDir: process.env.TODAY_OUT, emptyOutDir: false, minify: false, reportCompressedSize: false, rollupOptions: { input: [resolve(here, 'gallery.html'), resolve(here, 'window.html')] } },
};
