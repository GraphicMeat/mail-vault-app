import { withDirections } from './mobileIndex.js';
import { withViews } from './views.js';
import { accountPatch, demoCredentials, demoPicture } from './accountsDemo.js';
import { withSettings } from './settingsDemo.js';
import { createDemoBackend as create } from '../../src/demo/aria/backend.js';
import { settingsCode } from './settingsCode.js';
import { enhanceCollections } from './collections.js';
export * from '../../src/demo/aria/backend.js';

// `?migration=partial`: a migration copies every folder but one.
const partialMigration = () =>
  new URLSearchParams(globalThis.location?.search).get('migration') === 'partial';

export function createDemoBackend(options) {
  const backend = withViews(withSettings(enhanceCollections(create(options))));
  let defaultMail = false;
  let hasDemoKey = false;
  // The phone's Default email app only opens the system settings.
  let defaultMailSettings = 0;
  return {
    ...backend,
    reset() {
      defaultMail = false;
      hasDemoKey = false;
      return backend.reset();
    },
    exportState() {
      return { ...backend.exportState(), desktopSearchSamples: true, defaultMail, hasDemoKey, defaultMailSettings };
    },
    restoreState(stored) {
      defaultMail = !!stored.defaultMail;
      hasDemoKey = !!stored.hasDemoKey;
      // Existing previews can have real search history. Do not overwrite
      // that history or restore cleared items on subsequent visits.
      const state = stored.settings?.['mailvault-settings']?.state;
      if (state && !stored.desktopSearchSamples && !state.searchHistory?.length) {
        state.searchHistory = options.initialSettings?.['mailvault-settings']?.state?.searchHistory || [];
      }
      // Keep older mobile review sessions testable without resetting mail or ratings.
      if (globalThis.__MV_PHONE__ && stored.messages) stored.messages = stored.messages.map(withDirections);
      return backend.restoreState(stored);
    },
    async invoke(command, args = {}) {
      const rpc = command === 'daemon_rpc';
      const method = rpc ? args.method : command;
      const params = rpc ? args.params || {} : args;
      if (
        (method === 'accounts.save' && params.patch) ||
        method === 'accounts.update' ||
        method === 'accounts_switch_transport'
      )
        return accountPatch(backend, method, params);
      if (method === 'start_migration' && partialMigration()) {
        const run = { ...params, refusedFolder: 'Clients/Skewer' };
        return backend.invoke(command, rpc ? { ...args, params: run } : run);
      }
      if (method === 'mobile_default_mail_settings') return void defaultMailSettings++;
      if (method === 'oauth2_google_clients') return { mailvault: true, default: 'thunderbird' };
      if (method === 'gravatar') return demoPicture(params.email);
      if (method === 'smtp_send_email' && /^rejected@/i.test(params.account?.fromEmail || ''))
        throw new Error('SendAsDenied');
      if (method === 'ai.providers')
        return [
          { provider: 'localGguf', available: true },
          {
            provider: 'appleFm',
            available: globalThis.__MV_PLATFORM__ === 'mac',
            reason: 'Only in the macOS example',
          },
          {
            provider: 'endpoint',
            available: !!params.endpointUrl && !/offline/i.test(params.endpointUrl),
            reason: params.endpointUrl ? 'E_AI_ENDPOINT_UNREACHABLE' : 'not configured',
          },
        ];
      if (method === 'ai.has_demo_key') return hasDemoKey;
      if (method === 'ai.set_endpoint_key') {
        hasDemoKey = params.key === 'demo';
        await backend.invoke('demo_emit_event', { event: 'demo:state', payload: { type: 'demo-key' } });
        return { simulated: true };
      }
      if (method === 'ai.generate') {
        if (params.provider?.type === 'appleFm' && globalThis.__MV_PLATFORM__ !== 'mac')
          throw new Error('Only in the macOS example');
        if (params.provider?.type === 'endpoint' && !params.provider.url)
          throw new Error('Enter a sample URL to test this provider.');
        if (params.provider?.type === 'endpoint' && /offline/i.test(params.provider.url))
          throw new Error('Sample provider offline');
        return {
          text: params.noMailContent
            ? 'Local simulation received the test.'
            : 'Thanks for the update. I’ll review the proof and send feedback by Thursday.',
          simulated: true,
        };
      }
      if (globalThis.__MV_PROFILE__ === 'media') {
        const request = rpc ? args.params || {} : args;
        if (method === 'body.scan' && request.html?.includes('https://studio.example/demo-swatch.png')) {
          const image =
            'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4uq4SAAS4Ah2nqlsPAAAAAElFTkSuQmCC';
          return {
            remote: 1,
            https: 1,
            simulated: true,
            html: request.html.replace('https://studio.example/demo-swatch.png', image),
          };
        }
        if (
          ['maildir_read', 'maildir_read_light', 'imap_fetch_email'].includes(method) &&
          [951, 952].includes(request.uid)
        ) {
          const row = await backend.invoke(command, args);
          if (row) return { ...row, pgp: row.uid === 951 ? 'locked' : 'decrypted' };
          return row;
        }
      }
      if (method === 'mailto_default_status' || method === 'mailto_make_default') {
        if (method === 'mailto_make_default') {
          defaultMail = true;
          await backend.invoke('demo_emit_event', {
            event: 'demo:state',
            payload: { type: 'desktop-settings' },
          });
        }
        return { isDefault: defaultMail, canSet: true, hint: '', simulated: true };
      }
      if (['set_update_track', 'set_menu_bar_visible'].includes(method)) return null;
      if (method === 'plugin:dialog|open' && args.options?.directory) return 'browser-downloads';
      if (method === 'attachment_export_start') {
        void import('./exportJob.js').then((m) => m.exportJob(backend, args));
        return { jobId: args.params.jobId };
      }
      if (['show_in_folder', 'storage.fetch_mode_changed'].includes(method)) return null;
      if (method === 'credentials.get' || method === 'get_credentials') {
        const result = await backend.invoke(command, args);
        const { accounts } = await backend.invoke('accounts.list');
        return { ...result, credentials: demoCredentials(accounts) };
      }
      if (method === 'open_email_window') {
        globalThis.dispatchEvent?.(new CustomEvent('demo-reader', { detail: rpc ? args.params : args }));
        return null;
      }
      if (method === 'scheduled.suggest_tz') {
        const address = (rpc ? args.params : args)?.address || '';
        return {
          rememberedTz: /ida|copenhagen/i.test(address)
            ? 'Europe/Copenhagen'
            : /ana|nell/i.test(address)
              ? 'America/New_York'
              : null,
        };
      }
      if (method === 'set_app_icon') return null;
      if (['transfer.settings_qr', 'transfer.settings_open', 'transfer.apply_config'].includes(method))
        return settingsCode(method, params, backend);
      if (method === 'load_email_cache_window') {
        // The desktop thread loader reads a date-ordered window of cached Sent headers.
        const params = rpc ? args.params : args;
        const rows = JSON.parse(await backend.invoke('load_email_cache', params));
        rows.sort((a, b) => Date.parse(b.date) - Date.parse(a.date));
        const emails = rows.filter((m, i) => i < params.minRows || Date.parse(m.date) >= params.sinceMs);
        return JSON.stringify({ emails, totalEmails: rows.length, totalCached: rows.length });
      }
      return backend.invoke(command, args);
    },
  };
}
