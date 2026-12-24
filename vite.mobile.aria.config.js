// The phone preview uses the same workspace entry, routes and rendering
// modules. The frame constrains layout without faking a mobile user agent.
import { resolve } from 'node:path';
import shared from './vite.aria.config.js';

export default {
  ...shared,
  base: '/',
  build: {
    ...shared.build,
    outDir: resolve('node_modules/.cache/mailvault-mobile-aria'),
    rollupOptions: {
      ...shared.build.rollupOptions,
      input: [resolve('src/demo/index.html'), resolve('src/demo/mobile.html')],
    },
  },
  server: { port: 5190, host: '127.0.0.1' },
};
