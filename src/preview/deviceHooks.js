// Perf-gate builds only (phone.js imports this behind MV_PERF_GATE): what the simulator scripts ask
// for through mobile.html's query, on the seed mail.
//   perf=1                run the perf probe (perf.js); the engine logs its report
//   probe=host:port       the engine resolves and handshakes through core's TLS seam, then sets,
//                         reads and deletes a dummy secret (booleans only, never the value)
//   ui=list|viewer|compose|search|settings|premium   open that screen for a store screenshot, then log
//                         `{"screen"}`; `&q=word` is what search looks for
import { daemonCall } from '../mobile/transport';
import { useMailStore } from '../stores/mailStore';
import { useSettingsStore } from '../stores/settingsStore';
import { useSearchStore } from '../stores/searchStore';
import { openCompose } from '../utils/composeOpener';
import { openSearch } from '../components/tips/LessonSamples';
import { runPerfGate } from './perf.js';

const until = async (ready) => {
  while (!ready()) await new Promise((resolve) => { setTimeout(resolve, 100); });
};
const settings = (tab) => useMailStore.getState().requestSettingsTab(tab);

const SCREENS = {
  list() {},
  viewer() {
    const { emails: [first], selectEmail } = useMailStore.getState();
    return selectEmail(first.uid, null, first._mailbox, { accountId: first._accountId, mailbox: first._mailbox, uid: first.uid, header: first });
  },
  compose: () => until(() => openCompose({ initialData: {} })),
  async search(query) {
    openSearch();
    useSearchStore.getState().setSearchQuery(query.get('q') || '');
    await useSearchStore.getState().performSearch();
  },
  settings: () => settings(),
  premium: () => settings('billing'),
};

async function probe(target) {
  const at = target.lastIndexOf(':');
  const ask = (method, params) => daemonCall(method, params).catch((error) => ({ error: { code: error.code, message: error.message } }));
  return {
    ...await ask('mobile.debug.probe', { host: target.slice(0, at), port: Number(target.slice(at + 1)) }),
    secrets: await ask('mobile.debug.secretsRoundTrip'),
  };
}

export async function runDeviceHooks(query, log) {
  if (query.has('probe')) return log({ probe: await probe(query.get('probe')) });
  // The seed is a fresh install: its first-run tour would cover the list.
  useSettingsStore.setState({ onboardingComplete: true });
  if (query.get('perf') === '1') {
    const report = await runPerfGate().catch((error) => ({ pass: false, reasons: [`probe failed: ${error.message}`], webview: navigator.userAgent }));
    return daemonCall('mobile.perf.report', report);
  }
  const screen = query.get('ui');
  if (!Object.hasOwn(SCREENS, screen)) return undefined;
  await until(() => useMailStore.getState().emails.length > 0 && document.querySelector('[data-testid=email-row]'));
  await SCREENS[screen](query);
  // Its data and its opening animation.
  await new Promise((resolve) => { setTimeout(resolve, 2000); });
  return log({ screen });
}
