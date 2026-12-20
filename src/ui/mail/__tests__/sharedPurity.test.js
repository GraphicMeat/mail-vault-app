// CLAUDE.md: a shared component takes pure props, with no store import; the store adapter sits
// at the call site. A store is any state module: the desktop stores, the phone store, and the
// phone bridge's workspace and settings state. A file left out carries its reason.
import { expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';

const dir = resolve(__dirname, '..');
const ALLOWED = {
  'Reader.jsx': 'a dozen exports read selection and archive state; threading it through ThreadView, EmailViewer, DuoBar and DeleteConfirmModal is a redesign',
  'DuoBar.jsx': 'owns selection resolution, moves, folder lists and delete routing, and mounts Reader pieces that read the store',
  'ListTools.jsx': 'previews filter counts with deriveDisplayRows over eight stores (views, hide, tags, auto tags, snoozes, settings)',
  'MobileLearning.jsx': 'every component reads and writes lesson progress itself, and its four mounts (DailyTipsSetting, LessonsCard, Splash, EmailList) pass no props',
  'MobileImport.jsx': 'phone-only bridge with no desktop twin: the import runs in the phone store, then reloads the phone workspace and settings',
};
const STORE = /(from\s+|import\()\s*['"](\.\.\/)+(stores\/|mobile\/store['"/.]|preview\/(workspace|storage)['"/.])/;

it('no shared mail component imports a store', () => {
  const offenders = readdirSync(dir)
    .filter((f) => /\.jsx?$/.test(f) && !(f in ALLOWED))
    .filter((f) => STORE.test(readFileSync(resolve(dir, f), 'utf8')));
  expect(offenders).toEqual([]);
});

it('the allow-list names only files that still need it', () => {
  for (const f of Object.keys(ALLOWED)) {
    expect(readFileSync(resolve(dir, f), 'utf8'), f).toMatch(STORE);
  }
});
