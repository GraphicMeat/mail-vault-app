// The phone runs the desktop's screens, so what it can show names no computer and no pointer.
import { describe, expect, it } from 'vitest';
import en from '../locales/en.json';

// Shown on the desktop alone: local folders, the backup drive, tooltips, the portable copy,
// the fonts installed on it (TextSettings leaves their button out on the phone),
// and what talks about another computer on purpose.
const DESKTOP = new RegExp(`^(${[
  'portable', 'records', 'errors\\.recordsLocked', 'menu', 'tips', 'mobile', 'mailImport', 'abd', 'bulk', 'blitz', 'keychainGate', 'referral', 'lifecycle', 'premium', 'timeCapsule',
  'unsubscribe', 'app\\.import', 'chat\\.bubble', 'editor\\.spellcheck', 'email\\.attachments\\.clickOpen', 'errors\\.E_NOT_LOCAL_FOLDER',
  'settings\\.(transfer|phoneSetup|backup|mailLocation)', 'settings\\.behavior\\.defaultMail', 'settings\\.notifications\\.newEmailSound',
  'settings\\.text\\.localFonts', 'fonts\\.local',
  'settings\\.dataUsage\\.showUsageHover', 'settings\\.appearance\\.rowHighlightHover', 'settings\\.security\\.clickConfirmation',
  'settings\\.accounts\\.(tokenExpired|removeEndsGoogleAccess)',
  'sidebar\\.(onThisComputer|deleteLocalFolder|neverBackedUp|backup)', 'viewer\\.localFolder',
].join('|')})`);

describe('what a phone can show', () => {
  const shown = Object.entries(en).filter(([key, value]) => typeof value === 'string' && !DESKTOP.test(key));

  it('says device, not computer', () => {
    expect(shown.filter(([, v]) => /\bcomputers?\b|\b(this|your) (Mac|PC)\b/i.test(v))).toEqual([]);
  });

  it('asks for a choice, not a click', () => {
    expect(shown.filter(([, v]) => /\b(double-|right-)?click(s|ed|ing)?\b|\bhover\b|\bmouse\b/i.test(v))).toEqual([]);
  });
});
