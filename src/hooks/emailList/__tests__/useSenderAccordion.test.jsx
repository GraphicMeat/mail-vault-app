// @vitest-environment jsdom
// The keyboard in the list grouped by sender found a mail by its uid alone: of two that share one in
// two folders it stopped at the first, opened that one, and never closed what it had opened.
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
import { selectionKey } from '../../../stores/slices/unifiedHelpers';
import { useMailStore } from '../../../stores/mailStore';
import { useSenderAccordion } from '../useSenderAccordion';

afterEach(cleanup);
const mail = (uid, mailbox) => ({ uid, _accountId: 'a', _mailbox: mailbox });
const first = mail(5, 'Kunden');
const second = mail(5, 'Kunden/A');
const last = mail(6, 'Kunden');
const senderGroups = [{ senderEmail: 's@x.y', topics: [{ topicId: 't', emails: [first, second, last] }] }];
const keyOf = (email) => selectionKey(email, useMailStore.getState());

it('steps through and opens the mail it is on, whatever uid another folder gave its neighbour', () => {
  const selectEmailRow = vi.fn();
  const { result } = renderHook(() => useSenderAccordion({ senderGroups, isExplorer: false, emailListGrouping: 'sender', selectEmailRow }));
  const press = (...keys) => keys.forEach((key) => act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key, cancelable: true })); }));
  press('j', 'Enter', 'j', 'Enter', 'j', 'j', 'Enter');
  expect(selectEmailRow).toHaveBeenCalledExactlyOnceWith(keyOf(second), second);
  expect(result.current.expandedEmail).toBe(keyOf(second));
  press('Enter');
  expect(result.current.expandedEmail).toBeNull();
  press('j', 'Enter');
  expect(selectEmailRow).toHaveBeenLastCalledWith(keyOf(last), last);
});
