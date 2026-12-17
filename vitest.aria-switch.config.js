// Run the same desktop and phone interaction tests against the approval
// switch. The native build uses a button and the Aria build uses a checkbox.
import { resolve } from 'node:path';
import base from './vitest.config.js';

export default {
  ...base,
  resolve: {
    alias: [{
      find: /^.*\/ui\/ToggleSwitch(?:\.jsx)?$/,
      replacement: resolve('src/ui/aria/sharedControls.jsx'),
    }],
  },
  test: {
    ...base.test,
    include: [
      'src/components/__tests__/{settingsLessonAdvanced,settingsRegularMode}.test.jsx',
      'src/components/export/__tests__/SocialExportPanel.test.jsx',
      'src/components/settings/__tests__/{DataUsageAccountCard,SecuritySettingsExternalContent,quickActionsSimple,mboxImportDialog,lessonSettingsLanding}.test.jsx',
      'src/components/settings/views/__tests__/AppearanceView.test.jsx',
      'src/mobile/__tests__/{settingsControls,settingsParityRender}.test.jsx',
    ],
  },
};
