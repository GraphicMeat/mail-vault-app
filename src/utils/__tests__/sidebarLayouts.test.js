import { describe, expect, it } from 'vitest';
import { SIDEBAR_ACCOUNTS, SIDEBAR_FOLDERS, legacySidebarLayout, normalizeSidebarParts } from '../sidebarLayouts';

describe('sidebar accounts and folders', () => {
  it('lists the choices in the order Settings shows them', () => {
    expect(SIDEBAR_ACCOUNTS).toEqual(['list', 'switcher']);
    expect(SIDEBAR_FOLDERS).toEqual(['shared', 'separate', 'nested', 'pinned', 'smart', 'tabs', 'tree']);
  });

  // The old single choice maps to exactly the sidebar it drew: nobody's sidebar moves.
  it.each([
    ['stacked', 'list', 'shared'],
    ['split', 'list', 'separate'],
    ['switcher', 'switcher', 'separate'],
    ['nested', 'list', 'nested'],
    [undefined, 'list', 'shared'],
    ['obsolete', 'list', 'shared'],
  ])('reads the old layout %s as %s accounts and %s folders', (layout, sidebarAccounts, sidebarFolders) => {
    expect(legacySidebarLayout(layout)).toEqual({ sidebarAccounts, sidebarFolders });
  });

  it('keeps valid pairs and drops unknown values to the defaults', () => {
    expect(normalizeSidebarParts('switcher', 'shared')).toEqual({ sidebarAccounts: 'switcher', sidebarFolders: 'shared' });
    expect(normalizeSidebarParts('list', 'nested')).toEqual({ sidebarAccounts: 'list', sidebarFolders: 'nested' });
    expect(normalizeSidebarParts('grid', 'bogus')).toEqual({ sidebarAccounts: 'list', sidebarFolders: 'shared' });
  });

  it('gives folders their own section when there is no account list to sit under', () => {
    expect(normalizeSidebarParts('switcher', 'nested')).toEqual({ sidebarAccounts: 'switcher', sidebarFolders: 'separate' });
  });

  it('accepts new modes with list and switcher', () => {
    for (const folders of ['pinned', 'smart', 'tabs']) {
      expect(normalizeSidebarParts('list', folders)).toEqual({ sidebarAccounts: 'list', sidebarFolders: folders });
      expect(normalizeSidebarParts('switcher', folders)).toEqual({ sidebarAccounts: 'switcher', sidebarFolders: folders });
    }
  });

  it('the account tree needs the account list, like nested', () => {
    expect(normalizeSidebarParts('list', 'tree')).toEqual({ sidebarAccounts: 'list', sidebarFolders: 'tree' });
    expect(normalizeSidebarParts('switcher', 'tree')).toEqual({ sidebarAccounts: 'switcher', sidebarFolders: 'separate' });
  });

  it('switcher+nested still separate', () => {
    expect(normalizeSidebarParts('switcher', 'nested')).toEqual({ sidebarAccounts: 'switcher', sidebarFolders: 'separate' });
  });
});
