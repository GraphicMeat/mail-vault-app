// The files pdf.js fetches by name at run time (CMaps for CJK text, the 14 standard fonts, ICC
// profiles, wasm image decoders) as `<base>pdfjs/<dir>/<file>`: emitted into the bundle on build,
// served straight from node_modules in dev. No copy plugin dependency. See src/services/pdfjs.js.
import { createReadStream, readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, extname, join, normalize, sep } from 'node:path';

const DIRS = ['cmaps', 'standard_fonts', 'iccs', 'wasm'];
const TYPES = { '.wasm': 'application/wasm', '.js': 'text/javascript', '.mjs': 'text/javascript' };

function pdfjsRoot() {
  const require = createRequire(import.meta.url);
  return dirname(require.resolve('pdfjs-dist/package.json'));
}

export function pdfjsAssets() {
  let base = '/';
  return {
    name: 'mailvault-pdfjs-assets',
    configResolved(config) { base = config.base || '/'; },
    configureServer(server) {
      const root = pdfjsRoot();
      const prefix = `${base}pdfjs/`;
      server.middlewares.use((req, res, next) => {
        const url = (req.url || '').split('?')[0];
        if (!url.startsWith(prefix)) return next();
        const rel = normalize(decodeURIComponent(url.slice(prefix.length)));
        if (!DIRS.includes(rel.split(sep)[0]) || rel.includes('..')) return next();
        const file = join(root, rel);
        try {
          if (!statSync(file).isFile()) return next();
        } catch {
          return next();
        }
        res.setHeader('Content-Type', TYPES[extname(file)] || 'application/octet-stream');
        createReadStream(file).pipe(res);
      });
    },
    generateBundle() {
      const root = pdfjsRoot();
      for (const dir of DIRS) {
        for (const name of readdirSync(join(root, dir))) {
          // QuickJS runs PDF scripts, which the viewer never enables.
          if (name.startsWith('LICENSE') || name.startsWith('quickjs')) continue;
          const file = join(root, dir, name);
          if (!statSync(file).isFile()) continue;
          this.emitFile({ type: 'asset', fileName: `pdfjs/${dir}/${name}`, source: readFileSync(file) });
        }
      }
    },
  };
}
