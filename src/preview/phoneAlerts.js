// `alert()` on the phone. Its web view has no alert panel, so the app's failure messages (a refused
// password, a Sent folder that could not be made) showed nothing: here they are a dialog with OK, in
// front of the page they come from. `confirm()` has no answer to give there either: ask with
// ConfirmDialog instead.
import { createElement } from 'react';
import { create } from 'zustand';
import { Button } from '../components/ui/Button';
import { Dialog } from '../components/ui/Dialog';
import { useT } from '../i18n';

const useAlerts = create(() => ({ message: '' }));
const dismiss = () => useAlerts.setState({ message: '' });

export const installAlerts = () => { window.alert = message => useAlerts.setState({ message: String(message ?? '') }); };

export function PhoneAlerts() {
  const t = useT();
  const message = useAlerts(s => s.message);
  return createElement(Dialog, {
    open: !!message, onClose: dismiss, role: 'alertdialog', size: 'sm', portal: true,
    footer: createElement(Button, { variant: 'primary', onClick: dismiss }, t('list.hideViewMailOk')),
  }, createElement('p', { className: 'text-sm text-mail-text whitespace-pre-line break-words' }, message));
}
