import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const read = (path) => readFileSync(path, 'utf8');

it('offers the reader\'s keys only beside a pointer, not on a touch screen', () => {
  expect(read('src/components/EmailViewer.jsx')).toMatch(/className="reader-keys [^"]*"[\s\S]{0,400}workspace\.browseMessages/);
  expect(read('src/styles/app-main.css')).toMatch(/@media not all and \(any-pointer: fine\) \{\s*\.reader-keys \{ display: none; \}/);
});

it('keeps Import from computer off the edge of the provider card', () => {
  expect(read('src/ui/mail/MobileImport.jsx')).toMatch(/className="mobile-import-entry [^"]*"/);
  expect(read('src/ui/mail/mobileImport.css')).toMatch(/\.account-setup-window \.mobile-import-entry \{ margin: 12px; \}/);
});
