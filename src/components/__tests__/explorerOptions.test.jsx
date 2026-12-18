// @vitest-environment jsdom
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MailListHeaderTools } from '../MailListHeaderTools';

vi.mock('../sidebar/FolderSelector', () => ({ MailSourceFilter: () => null }));
afterEach(cleanup);

// The header's Search opens the mailbox search from the Explorer too, as its "Search whole
// mailbox" does: focusing the small group filter read as Search doing nothing.
it('opens the mailbox search from the Explorer', () => {
  const searchMailbox = vi.fn();
  const toggle = vi.fn();
  render(<div className="mail-list"><MailListHeaderTools explorer showSearch={false} searchActive={false}
    onToggleSearch={toggle} onSearchMailbox={searchMailbox} /><input data-testid="explorer-search" /></div>);
  fireEvent.click(screen.getByTestId('mail-search-toggle'));
  expect(searchMailbox).toHaveBeenCalledTimes(1);
  expect(document.activeElement).not.toBe(screen.getByTestId('explorer-search'));
});
