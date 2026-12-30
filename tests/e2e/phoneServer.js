// The production phone entry over the mock engine (phoneFixture.js, or another fixture here), built once and served locally.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build, preview } from 'vite';
import { phoneConfig } from '../../vite.mobile.config.js';

/** Returns the page's address and what closes and removes it all. */
export async function servePhone(fixture = 'phoneFixture.js') {
  const outDir = await mkdtemp(join(tmpdir(), 'mailvault-phone-'));
  let server;
  const close = async () => {
    await server?.close();
    await rm(outDir, { recursive: true, force: true });
  };
  try {
    await build({
      ...phoneConfig,
      configFile: false,
      logLevel: 'error',
      build: { ...phoneConfig.build, outDir },
      plugins: [
        ...phoneConfig.plugins,
        {
          name: 'phone-e2e',
          transformIndexHtml: {
            order: 'pre',
            handler: (html) => html.replace('/src/preview/phone.js', `/tests/e2e/${fixture}`),
          },
        },
      ],
    });
    server = await preview({ configFile: false, build: { outDir }, preview: { host: '127.0.0.1', port: 0 } });
    return { url: new URL('mobile.html', server.resolvedUrls.local[0]).href, close };
  } catch (error) {
    await close();
    throw error;
  }
}
