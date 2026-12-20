// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { settingSearchGroups, MOBILE_SETTINGS, mobileSearchPages, onPhone } from '../settingsManifest';

describe('Groups page in settings search', () => {
  const groups = settingSearchGroups.find(group => group.id === 'accounts' && group.section === 'groups');
  it('has its own searchable section under Accounts', () => {
    expect(groups).toBeTruthy();
    expect(groups.sectionKey).toBe('settings.groups.tabGroups');
    const words = groups.settings.map(([, keywords]) => keywords).join(' ');
    for (const word of ['emoji', 'icon', 'hex', 'color', 'rename', 'delete']) expect(words, word).toContain(word);
  });
  it('the group colour is no longer found on the account profile', () => {
    const profile = settingSearchGroups.find(group => group.id === 'accounts' && group.section === 'profile');
    expect(profile.settings.map(([key]) => key)).not.toContain('settings.accounts.groupColor');
    expect(groups.settings.map(([key]) => key)).toContain('settings.accounts.groupColor');
  });
  it('routes group controls to Accounts on the shared phone workspace', () => {
    for (const [key] of groups.settings) {
      expect(onPhone(MOBILE_SETTINGS[key]), key).toBe(true);
      expect(mobileSearchPages).toContainEqual(expect.objectContaining({ id: 'accounts', section: 'groups', labelKey: key }));
    }
  });
});
