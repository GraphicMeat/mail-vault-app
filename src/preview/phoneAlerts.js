// `alert()` on the phone. Its web view has no alert panel, so the app's failure messages (a refused
// password, a Sent folder that could not be made) showed nothing: here they stay on screen until
// dismissed. `confirm()` has no answer to give there either: ask with ConfirmDialog instead.
import { createElement } from 'react';
import { create } from 'zustand';
import { Toast } from '../components/Toast';

const useAlerts = create(() => ({ message: '' }));
const dismiss = () => useAlerts.setState({ message: '' });

export const installAlerts = () => { window.alert = message => useAlerts.setState({ message: String(message ?? '') }); };

export function PhoneAlerts() {
  const message = useAlerts(s => s.message);
  return message ? createElement(Toast, { type: 'info', duration: 0, message, onClose: dismiss }) : null;
}
