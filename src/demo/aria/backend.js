import { searchDemoMail } from './mailSearch';
import { hiddenView, link, verdicts } from './examples';
import { createDemoBackend as createBaseline } from '../backend.js';
import { createReviewCollections } from './collections.js';
import { createSearchTags } from './searchTags.js';

export * from '../backend.js';

export function createDemoBackend(options) {
  const backend = createBaseline(options);
  let tags;
  const makeCollections = (saved, savedTags) => {
    const messages = () => backend.snapshot().messages;
    tags = createSearchTags(messages(), savedTags);
    return createReviewCollections(messages, saved, tags);
  };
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
        reviewTags: tags.snapshot(),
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
      const result = backend.restoreState(stored);
      collections = makeCollections(stored.reviewViews, stored.reviewTags);
      return result;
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
        if (['tags.ensure', 'tags.assign', 'tags.unassign', 'views.save', 'views.delete'].includes(method)) {
          await backend.invoke('demo_emit_event', { event: 'demo:state', payload: { type: method } });
        }
        if (result !== undefined) return result;
      }
      return backend.invoke(command, args);
    },
    reset() {
      const result = backend.reset();
      collections = makeCollections();
      return result;
    },
  };
}
