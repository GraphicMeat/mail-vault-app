import { sharedReviewModule } from './src/ui/aria/resolve.js';
// Isolated phone review. Keep the fixture engine out of native builds.
import { dirname, resolve } from 'node:path';
import react from '@vitejs/plugin-react';
import { deviceConfig as mobile } from './vite.mobile.config.js';
import { reviewElements } from './src/ui/aria/reviewElements.js';
import { frameScripts } from './scripts/vite-frame-scripts.mjs';

export default {
  ...mobile,
  plugins: [
    react({ babel: { plugins: [[reviewElements, { mobile: true }]] } }),
    frameScripts(),
    {
      name: 'mobile-aria-review',
      enforce: 'pre',
      resolveId(source, importer) {
        if (!importer || !source.startsWith('.')) return;
        const file = resolve(dirname(importer), source.replace(/\.jsx$/, ''));
        if (file === resolve('src/components/ui/ToggleSwitch'))
          return resolve('src/ui/aria/sharedControls.jsx');
        if (
          file === resolve('src/components/ui/primitives.js') &&
          importer.includes('/src/mobile/')
        )
          return resolve('src/demo/aria/mobileControls.js');
        if (file === resolve('src/mobile/compose/FromChip'))
          return resolve('src/demo/aria/MobileSender.jsx');
        if (file === resolve('src/mobile/Sheet')) return resolve('src/demo/aria/MobileSheet.jsx');
        return sharedReviewModule(file);
      },
      transformIndexHtml: {
        order: 'pre',
        handler: (html) => html.replace('/src/preview/phone.js', '/src/demo/aria/mobile.jsx'),
      },
    },
  ],
  resolve: { alias: { '@review/elements': resolve('src/ui/aria/elements.jsx') } },
  build: { ...mobile.build, outDir: resolve('node_modules/.cache/mailvault-device-aria') },
  server: { port: 5191, host: '127.0.0.1' },
};
