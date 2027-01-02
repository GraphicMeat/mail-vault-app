// @vitest-environment jsdom
//
// UnifiedFolderList: the All Inboxes folders (Inbox, Sent, Drafts, ...). Picking
// one while a view is open must leave the view, like every other folder row,
// and no folder looks selected while the view is on screen.

import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { UnifiedFolderList } from '../UnifiedFolderList';
import { useMailStore } from '../../../stores/mailStore';
import { useViewStore } from '../../../stores/viewStore';
import { setLocale, t } from '../../../i18n';

const switchUnifiedFolder = vi.fn();
const closeView = vi.fn(() => useViewStore.setState({ activeViewId: null }));

beforeEach(() => {
  vi.clearAllMocks();
  useMailStore.setState({ unifiedFolder: 'INBOX', switchUnifiedFolder });
  useViewStore.setState({ activeViewId: 'view-1', closeView });
});
afterEach(cleanup);

const layouts = [
  ['list', {}],
  ['tag cloud', { tagCloud: true }],
  ['compact', { compact: true }],
];

describe('UnifiedFolderList with a view open', () => {
  it.each(layouts)('%s: picking a folder closes the view and opens the folder', (_name, props) => {
    const onOpenMail = vi.fn();
    render(<UnifiedFolderList {...props} onOpenMail={onOpenMail} />);
    fireEvent.click(screen.getByRole('button', { name: t('sidebar.drafts') }));
    expect(closeView).toHaveBeenCalledTimes(1);
    expect(onOpenMail).toHaveBeenCalled();
    expect(switchUnifiedFolder).toHaveBeenCalledWith(t('sidebar.drafts'));
  });

  it.each(layouts)('%s: no folder is marked current while the view is open', (_name, props) => {
    const { container } = render(<UnifiedFolderList {...props} />);
    expect(container.querySelector('[aria-current="true"]')).toBeNull();
  });

  it('marks the open folder current once no view is open', () => {
    useViewStore.setState({ activeViewId: null });
    const { container } = render(<UnifiedFolderList />);
    expect(container.querySelector('[aria-current="true"]')?.textContent).toBe(t('sidebar.inbox'));
  });

  it('does not close a view that is not open', () => {
    useViewStore.setState({ activeViewId: null });
    render(<UnifiedFolderList />);
    fireEvent.click(screen.getByRole('button', { name: t('list.sent') }));
    expect(closeView).not.toHaveBeenCalled();
  });
});

// The store resolves these ids to each account's folder by role (SPECIAL_USE_MAP), in any language.
describe('UnifiedFolderList in another language', () => {
  afterEach(() => setLocale('en'));

  it.each([['list.sent', 'Sent'], ['sidebar.drafts', 'Drafts'], ['settings.storage.trash', 'Trash'], ['common.archiveFolder', 'Archive']])(
    '%s opens the folder by its canonical id', async (key, id) => {
      await setLocale('de');
      render(<UnifiedFolderList />);
      fireEvent.click(screen.getByRole('button', { name: t(key) }));
      expect(switchUnifiedFolder).toHaveBeenCalledWith(id);
    });

  // The button that files mail away and the folder it goes to are two words in German.
  it('names the folder Archiv, not by the action', async () => {
    await setLocale('de');
    render(<UnifiedFolderList />);
    expect(screen.getByRole('button', { name: 'Archiv' })).toBeTruthy();
  });
});
