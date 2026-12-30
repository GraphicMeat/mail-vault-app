import { expect, it } from 'vitest';
import { withArchiveNote } from '../archiveNote';
import { useSettingsStore } from '../../stores/settingsStore';

it('says that archived copies stay, only when an account is in archive mode', () => {
  useSettingsStore.setState({ backupModes: { a: { onlyAllMail: true } } });
  expect(withArchiveNote('Delete?')).toBe('Delete?');
  useSettingsStore.setState({ backupModes: { a: { archive: true } } });
  expect(withArchiveNote('Delete?')).toBe('Delete? Copies in an archive backup stay on the backup drive.');
});
