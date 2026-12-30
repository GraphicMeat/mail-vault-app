// @vitest-environment jsdom
// The phone's paperclip offered documents only (2026-12-30).
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { t } from '../../../i18n';

const pickAttachments = vi.fn();
vi.mock('../../../preview/compose', () => ({ pickAttachments: (...a) => pickAttachments(...a) }));
const { usePhoneAttach } = await import('../PhoneAttachMenu');

const setAttachments = vi.fn(); const setError = vi.fn();
function Harness() {
  const { openAttachMenu, attachMenu } = usePhoneAttach({ setAttachments, setError });
  return <><button onClick={openAttachMenu}>clip</button>{attachMenu}</>;
}
afterEach(() => { cleanup(); vi.clearAllMocks(); });

it('asks photos or files, and adds what was picked', async () => {
  pickAttachments.mockResolvedValueOnce([{ filename: 'a.jpg' }]).mockRejectedValueOnce(new Error('no'));
  render(<Harness />);
  fireEvent.click(screen.getByText('clip'));
  fireEvent.click(screen.getByRole('menuitem', { name: t('mobile.compose.pickPhotos') }));
  await waitFor(() => expect(setAttachments).toHaveBeenCalled());
  expect(pickAttachments).toHaveBeenLastCalledWith('photos');
  expect(setAttachments.mock.calls[0][0]([{ filename: 'b' }])).toEqual([{ filename: 'b' }, { filename: 'a.jpg' }]);
  await waitFor(() => expect(screen.queryByTestId('compose-attach-menu')).toBeNull());

  fireEvent.click(screen.getByText('clip'));
  fireEvent.click(screen.getByRole('menuitem', { name: t('mobile.compose.pickFiles') }));
  await waitFor(() => expect(setError).toHaveBeenCalledWith('no'));
  expect(pickAttachments).toHaveBeenLastCalledWith('files');
});
