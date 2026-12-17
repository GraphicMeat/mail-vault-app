import { searchDemoMail } from './mailSearch';
import { hiddenView, link, verdicts } from './examples';
import { createDemoBackend as createBaseline } from '../backend.js';
import { createReviewCollections } from './collections.js';

export * from '../backend.js';

export function createDemoBackend(options) {
  if (new URLSearchParams(location.search).get('controls') === 'original')
    return createBaseline(options);
  const backend = createBaseline(options);
  const makeCollections = (saved) =>
    createReviewCollections(() => backend.snapshot().messages, saved);
  let collections = makeCollections();
  return {
    ...backend,
    // Upgrade existing review sessions once. Preserve any chosen colors and
    // allow subsequent resets to return to the app's normal color defaults.
    exportState() {
      return {
        ...backend.exportState(),
        reviewColors: true,
        reviewViews: collections('views.list'),
      };
    },
    restoreState(stored) {
      const state = stored.settings?.['mailvault-settings']?.state;
      if (state && !stored.reviewColors) {
        const defaults = options.initialSettings['mailvault-settings'].state.accountColors;
        state.accountColors = { ...defaults, ...state.accountColors };
      }
      if (!stored.reviewViews) {
        const extra = backend
          .exportState()
          .messages.filter(
            (row) =>
              [601, 602, 603].includes(row.uid) &&
              !stored.messages.some((m) => m.messageId === row.messageId),
          );
        stored.messages.push(...extra);
        if (state)
          state.sidebarHidden = {
            ...options.initialSettings['mailvault-settings'].state.sidebarHidden,
            ...state.sidebarHidden,
            views: false,
          };
        if (state && !state.hideViewMailViews) {
          state.hideViewMail = true;
          state.hideViewMailViews = [hiddenView];
        }
      }
      collections = makeCollections(stored.reviewViews);
      return backend.restoreState(stored);
    },
    async invoke(command, args = {}) {
      const rpc = command === 'daemon_rpc';
      const method = rpc ? args.method : command;
      if (method === 'mail_search_cancel') return null;
      if (method === 'mail_search_start') {
        const payload = searchDemoMail(backend.snapshot().messages, rpc ? args.params : args);
        return backend.invoke('demo_emit_event', {event:'mail-search-progress', payload});
      }
      if (
        command === 'imap_set_flags_batch' ||
        (command === 'daemon_rpc' && args.method === 'imap_set_flags_batch')
      ) {
        const batch = command === 'daemon_rpc' ? args.params : args;
        // The simulated backend only implements the single-message version.
        for (const uid of batch.uids) await backend.invoke('imap_set_flags', { ...batch, uid });
        return {
          success: true,
          simulated: true,
          written: batch.uids.length,
          done: batch.uids,
          skipped: [],
        };
      }
      if (command === 'daemon_rpc') {
        if (args.method === 'body.verdicts') return verdicts(args.params);
        if (
          args.method === 'body.scan' &&
          args.params?.links &&
          args.params.html?.includes(link.actualUrl)
        ) {
          const result = await backend.invoke(command, args);
          return { ...result, alerts: [link], maxAlertLevel: link.level };
        }
        const result = collections(args.method, args.params);
        if (result !== undefined) return result;
      }
      return backend.invoke(command, args);
    },
    reset() {
      collections = makeCollections();
      return backend.reset();
    },
  };
}
