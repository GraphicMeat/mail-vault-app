// The phone preview uses the same workspace entry, routes and rendering
// modules. The frame constrains layout without faking a mobile user agent.
// --mode device is the separate native-engine integration harness.
import { resolve } from 'node:path';
import shared from './vite.aria.config.js';
import device from './vite.device.aria.config.js';

export default ({ mode }) =>
  mode === 'device'
    ? device
    : {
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
