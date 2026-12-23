// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
import '../../../services/workflows/bindStoreActions';
import { useViewStore } from '../../../stores/viewStore';
import { useListScrollEffects } from '../useListScrollEffects';

vi.mock('../../../services/rowVerdicts', () => ({ backfillTrackerVerdicts: vi.fn() }));
afterEach(() => { cleanup(); useViewStore.setState({ reveal: null }); });

const row = uid => ({ type: 'email', email: { uid, _accountId: 'a', _mailbox: 'INBOX' } });

it('scrolls to the message a notification opened once its row is drawn, one time', () => {
  const virtualizer = { getVirtualItems: () => [], scrollToIndex: vi.fn() };
  const props = rows => ({ scrollContainerRef: { current: null }, virtualizer, threadedDisplay: rows, rowCount: rows.length,
    searchActive: true, isExplorer: false, ROW_HEIGHT_DEFAULT: 50 });
  const { rerender } = renderHook(p => useListScrollEffects(p), { initialProps: props([row(1)]) });
  act(() => useViewStore.setState({ reveal: 'a|INBOX|3' }));
  expect(virtualizer.scrollToIndex).not.toHaveBeenCalled();
  const thread = { type: 'thread', thread: { emails: [row(2).email, row(3).email] } };
  rerender(props([row(1), thread]));
  expect(virtualizer.scrollToIndex.mock.calls).toEqual([[1, { align: 'auto' }]]);
  rerender(props([row(4), row(1), thread]));
  expect(virtualizer.scrollToIndex).toHaveBeenCalledTimes(1);
});
