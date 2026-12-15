// New mail notifications start as Apple Mail's do: once an account is here, the system is asked
// one time (App.jsx), and a yes turns MailVault's notifications on (`mobile.settings.set`). The
// ask is remembered on the device, so a no, or a switch the user turned off later in Settings,
// stays as it is. Answers 'on' (on now or already), 'denied', 'asked' (asked before) or 'failed'.
import { daemonCall, requestNotificationPermission } from './transport.js';

export const ASKED_KEY = 'mv-notify-asked';

const asked = () => {
  try { return window.localStorage.getItem(ASKED_KEY) === '1'; } catch { return false; }
};
const markAsked = () => {
  try { window.localStorage.setItem(ASKED_KEY, '1'); } catch { /* private storage: asked again next launch */ }
};

export async function askNotificationsOnce() {
  try {
    const now = await daemonCall('mobile.settings.get');
    if (now?.notifications === 'on') return 'on';
    if (asked()) return 'asked';
    markAsked();
    const { granted } = await requestNotificationPermission();
    if (!granted) return 'denied';
    const next = await daemonCall('mobile.settings.set', { notifications: 'on' });
    return next?.notifications === 'on' ? 'on' : 'failed';
  } catch {
    return 'failed';
  }
}
