import { resolve } from 'node:path';

// Both review builds use the same presentation modules. Files importing their
// native fallback with ?baseline deliberately bypass these exact matches.
const replacements = new Map();
replacements.set(resolve('src/components/ui/SettingsPickers'), resolve('src/ui/aria/SettingsPickers.jsx'));
for (const name of ['SettingsTabs', 'SegmentedChoice', 'ChoiceCards', 'SettingsForm']) {
  replacements.set(resolve('src/components/ui', name), resolve('src/ui/aria/sharedControls.jsx'));
}
for (const name of ['FolderColorPalette', 'settings/views/ColorSwatches']) {
  replacements.set(resolve('src/components', name), resolve('src/ui/aria/Swatches.jsx'));
}
export function sharedReviewModule(file) {
  return replacements.get(file);
}
