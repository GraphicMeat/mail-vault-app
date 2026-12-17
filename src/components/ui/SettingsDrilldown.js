import { createContext } from 'react';

// Only the compact Settings window provides a stack. Other tab surfaces keep their tabs.
export const SettingsDrilldown = createContext(null);

export function destinationDepth(page, section, advanced, hosted) {
  if (hosted) return 1;
  if (!section) return 0;
  if (page === 'accounts') {
    return ['groups', 'devices', 'accounts'].includes(section) ? 1 : 2;
  }
  return advanced && ['appearance', 'mail-preferences', 'backup'].includes(page) ? 1 : 0;
}
