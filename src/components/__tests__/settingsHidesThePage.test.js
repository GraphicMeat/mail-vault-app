// Settings covers the page but does not replace it: VoiceOver still found Compose, Folders and the
// list under it. The page's parts leave the accessibility tree while Settings is up.
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const app = readFileSync('src/App.jsx', 'utf8');

it('takes the navigation, the mail and the pages over it out of the accessibility tree', () => {
  expect(app).toMatch(/const covered = \(showSettings && !settingsMinimized\) \|\| undefined;/);
  expect(app).toMatch(/<WorkspaceNavigation aria-hidden=\{covered\}/);
  expect(app).toMatch(/aria-hidden=\{overlayOpen \|\| covered\}/);
  expect(app).toMatch(/<div className="contents" aria-hidden=\{covered\}>\s*\{insightsOpen[\s\S]*?\{notesOpen[\s\S]*?\{contactsOpen[\s\S]*?<\/div>/);
});
