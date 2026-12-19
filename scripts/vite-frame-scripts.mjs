// The reader frame's own scripts (src/utils/frameScriptSources.js) as files on the app's origin:
// `<base>frame/<name>`, emitted into the bundle on build, built on request in dev. A srcdoc frame
// inherits the app page's CSP, which allows no inline script on the phone; a file from 'self'
// carrying the frame's nonce passes both policies.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { FRAME_SCRIPT_DIR, FRAME_SCRIPTS } from '../src/utils/frameScriptSources.js';

function sources() {
  const require = createRequire(import.meta.url);
  return {
    darkReader: readFileSync(require.resolve('darkreader/darkreader.js'), 'utf8'),
    foldDetection: readFileSync(require.resolve('../src/utils/foldDetection.js'), 'utf8'),
  };
}

export function frameScripts() {
  let base = '/';
  return {
    name: 'mailvault-frame-scripts',
    configResolved(config) { base = config.base || '/'; },
    configureServer(server) {
      const prefix = `${base}${FRAME_SCRIPT_DIR}`;
      server.middlewares.use((req, res, next) => {
        const url = (req.url || '').split('?')[0];
        const build = url.startsWith(prefix) && Object.hasOwn(FRAME_SCRIPTS, url.slice(prefix.length)) && FRAME_SCRIPTS[url.slice(prefix.length)];
        if (!build) return next();
        res.setHeader('Content-Type', 'text/javascript');
        res.end(build(sources()));
      });
    },
    generateBundle() {
      const src = sources();
      for (const [name, build] of Object.entries(FRAME_SCRIPTS)) {
        this.emitFile({ type: 'asset', fileName: `${FRAME_SCRIPT_DIR}${name}`, source: build(src) });
      }
    },
  };
}
