// `alert()` as the app's own dialog with OK, in front of the page it comes from. The system's box
// looks like another program, and the phone's web view has none at all. It does not block: `await`
// it where something follows. For a question use ConfirmDialog.
import { createElement } from 'react';
import { create } from 'zustand';
import { Button } from './Button';
import { Dialog } from './Dialog';
import { useT } from '../../i18n';

const useAlerts = create(() => ({ queue: [] }));
const dismiss = () => { const [first, ...queue] = useAlerts.getState().queue; useAlerts.setState({ queue }); first?.done(); };

export const installAlerts = () => { window.alert = message => new Promise(done => useAlerts.setState(s => ({ queue: [...s.queue, { message: String(message ?? ''), done }] }))); };

export function AppAlerts() {
  const t = useT();
  const message = useAlerts(s => s.queue[0]?.message);
  return createElement(Dialog, {
    open: !!message, onClose: dismiss, role: 'alertdialog', size: 'sm', portal: true,
    footer: createElement(Button, { variant: 'primary', onClick: dismiss }, t('list.hideViewMailOk')),
  }, createElement('p', { className: 'text-sm text-mail-text whitespace-pre-line break-words' }, message));
}
