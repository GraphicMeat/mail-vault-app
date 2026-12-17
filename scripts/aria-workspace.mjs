import { sharedReviewModule } from '../src/ui/aria/resolve.js';
import { dirname, resolve } from 'node:path';
import react from '@vitejs/plugin-react';
import { reviewElements } from '../src/ui/aria/reviewElements.js';
const sharedControls = new Set(
  [
    'ui/SpinField',
    'ui/Combobox',
    'ui/EmailSelector',
    'ui/InfoPopover',
    'ui/DateTimePicker',
    'settings/views/TypeaheadChipsView',
  ].map((name) => resolve('src/components', name)),
);

export function ariaWorkspace({demo=false}={}) {
  return [
    react({ babel: { plugins: [reviewElements] } }),
    {
      name: 'mailvault-control-review',
      enforce: 'pre',
      resolveId(source, importer) {
        if (importer && source.startsWith('.')) {
          const file = resolve(dirname(importer), source.replace(/\.jsx$/, ''));
          if (demo && file === resolve('src/hooks/app/useWindowSize'))
            return resolve('src/demo/aria/windowSize.js');
          const shared = sharedReviewModule(file);
          if (shared) return shared;
          if (file === resolve('src/components/settings/views/ReorderListView'))
            return resolve('src/ui/workspace/Lists.jsx');
        }
        if (demo && source === './workspaceProfile.js' && dirname(importer) === resolve('src/demo')) {
          return resolve('src/demo/aria/workspaceProfile.js');
        }
        if (demo && source === './backend.js' && importer === resolve('src/demo/runtime.js')) {
          return resolve('src/demo/aria/backend.js');
        }
        if (
          importer &&
          source.startsWith('.') &&
          resolve(dirname(importer), source.replace(/\.jsx$/, '')) ===
            resolve('src/components/ui/Popover')
        ) {
          return resolve('src/ui/aria/panels.jsx');
        }
        if (
          importer &&
          source.startsWith('.') &&
          sharedControls.has(resolve(dirname(importer), source.replace(/\.jsx$/, '')))
        ) {
          return resolve('src/ui/workspace/screens.jsx');
        }
        if (
          importer &&
          source.endsWith('/primitives.js') &&
          resolve(dirname(importer), source) === resolve('src/components/ui/primitives.js')
        ) {
          return resolve('src/ui/workspace/controls.jsx');
        }
      },
    },
  ];
}
