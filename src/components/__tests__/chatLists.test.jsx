// @vitest-environment jsdom
import { expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const read = (file) => readFileSync(resolve('src/components', file), 'utf8');

// text-overflow does nothing on a flex box: the text was cut mid-letter with no ellipsis.
it.each(['ChatSenderList.jsx', 'RestoreTray.jsx', 'settings/MigrationSettings.jsx', 'settings/views/AccountsView.jsx'])(
  '%s cuts long text with an ellipsis', (file) => {
    const both = read(file).match(/className="[^"]*"/g).filter((c) => /[" ]truncate[" ]/.test(c) && /[" ]flex[" ]/.test(c));
    expect(both).toEqual([]);
  },
);

it('leaves the person their name on a narrow topics header', () => {
  expect(read('ChatTopicsList.jsx')).toMatch(/<span className="hidden sm:inline">\{t\('workspace\.conversations'\)\}/);
  expect(read('ChatTopicsList.jsx')).toMatch(/text-right whitespace-nowrap/);
});
