// Keep native pickers, helper tasks and diagnostics entirely within this demo.
import { resolve } from 'node:path';
import { patch } from './patch.mjs';

export default {
  name: 'desktop-systemFix',
  enforce: 'pre',
  resolveId(id) {
    if (id === 'preview:settings-policy') return resolve('prototypes/desktop/settingsPolicy.js');
  },
  transform(code, id) {
    if (
      !id.includes('/src/components/settings/') &&
      !id.endsWith('/src/components/SettingsPage.jsx') &&
      !id.endsWith('/src/demo/backend.js')
    )
      return;
    const change = (from, to) => {
      if (!code.includes(from)) this.error('Demo settings adapter needs updating in ' + id + ': ' + from);
      code = code.replace(from, to);
    };
    if (id.endsWith('/src/demo/backend.js')) {
      // Exercise the app scheduler's existing terminal receipt and progress paths.
      change(
        `const executionId = runId;
            const rows = messages.filter(row => row.accountId === p.accountId && row.serverPresent);`,
        `const executionId=runId;
        if(p.previewPaused){
          const receipt = {accountId:p.accountId,runId,executionId,status:'limit_reached',message:'Sample backup paused at the daily download limit.'};
          backupRequests[p.requestId]=receipt;
          emit('backup-schedule-changed',backupView());
          return receipt;
        }
        const rows=messages.filter(row=>row.accountId===p.accountId
          && (!p.previewFolders || p.previewFolders.includes(row.mailbox))
          && (p.previewArchivedOnly?row.vaultPresent:row.serverPresent));`,
      );
    } else if (id.endsWith('/src/components/SettingsPage.jsx')) {
      change(
        '<BackupSettings initialAccountId=',
        '<BackupSettings onShowProgress={onMinimize} initialAccountId=',
      );
    } else if (id.endsWith('/BackupSettings.jsx')) {
      change('function BackupSettings({', 'function BackupSettings({ onShowProgress,');
      change('<AbdSection onUpgrade=', '<AbdSection onShowProgress={onShowProgress} onUpgrade=');
    } else if (id.endsWith('/abd/AbdSection.jsx')) {
      // The progress dock lives in the inbox, behind the Settings modal.
      change('function AbdSection({ onUpgrade })', 'function AbdSection({ onUpgrade, onShowProgress })');
      change('onStarted={() => setSetup(null)}', 'onStarted={() => {setSetup(null);onShowProgress?.();}}');
      change(
        'onClick={() => useAbdStore.getState().openPanel(account.id)}',
        'onClick={() => {useAbdStore.getState().openPanel(account.id);onShowProgress?.();}}',
      );
    } else if (id.endsWith('/DataUsageAccountCard.jsx')) {
      // The demo persists the workspace in IndexedDB and does not have the
      // daemon's settings-changed event. Recompute from each local change.
      change(
        "import { useAccountPolicy } from '../../services/accountPolicy';",
        "import {transferPolicy} from 'preview:settings-policy';",
      );
      change(
        'const shown = useAccountPolicy(account)?.transfer;',
        'const shown=transferPolicy(config, account.imapHost, stats?.today);',
      );
      change('Math.round(bytes / (1024 * 1024))', 'Number((bytes / (1024 * 1024)).toFixed(4))');
      change(
        'const mb = trimmed',
        "if(Number(trimmed)<0)e.target.value='';\n    const mb = Number(trimmed)<0 ? null : trimmed",
      );
      change(
        'downLimit={downLimit} upLimit={upLimit}',
        `downLimit={downLimit} upLimit={upLimit}
      notice={shown?.capEnabled && shown.down.limitBytes!=null && shown.today.down>=shown.down.limitBytes
        ? <p role="status" className="text-xs text-mail-warning">Sample background downloads are paused at the daily limit.</p>
        : shown?.warning && <p role="status" className="text-xs text-mail-warning">Daily {shown.warning.direction} usage is {Math.round(shown.warning.fraction*100)}% of the limit.</p>}`,
      );
    } else if (id.endsWith('/views/DataUsageView.jsx')) {
      code = patch(code, id, ['type="number"', 'type="number" step="any"', 'all']);
    } else if (id.endsWith('/LogsSettings.jsx')) {
      change(
        "const { ask } = await import('@tauri-apps/plugin-dialog');",
        'const ask = (message) => window.confirm(message);',
      );
      change(
        'if (invoke) {\n                const { save }',
        'if (!window.__MAILVAULT_DEMO__) {\n                const { save }',
      );
      change(
        "daemonCall('logs.set_verbosity', { verbosity }).catch",
        "daemonCall('logs.set_verbosity', { verbosity }).then(loadLogs).catch",
      );
    } else if (id.endsWith('/StorageSettings.jsx')) {
      change("setSupportsFileSystem('showDirectoryPicker' in window)", 'setSupportsFileSystem(true)');
      change(
        `const dirHandle = await window.showDirectoryPicker({
        mode: 'readwrite'
      });

      const newPath = dirHandle.name;`,
        `const newPath = localStoragePath ? '' : 'Studio USB / MailVault';
      await invoke(newPath ? 'vault_move_to' : 'vault_move_to_default',{path:newPath});`,
      );
      change(
        "{movingStorage ? t('moveTo.moving') : t('settings.storage.browse')}",
        "{movingStorage ? t('moveTo.moving') : localStoragePath ? 'Use default' : 'Choose Studio USB'}",
      );
      change(
        "{t('settings.storage.chooseWhereVaultLivesAny')}",
        'Try a sample folder. No files are read or moved.',
      );
      change(
        'try { localStorage.clear(); } catch { /* sandbox may block */ }',
        'await window.__MAILVAULT_DEMO__.flush();',
      );
    } else if (id.endsWith('/MailStorageLocation.jsx')) {
      change(
        'api.openPath(vaultStatus.displayPath).catch(e => setError(String(e?.message || e)));',
        `const files = window.__MAILVAULT_DEMO__.backend.exportState().messages.filter(m => m.vaultPresent);
          const folders = new Set(files.map(m => m.accountId + '/' + m.mailbox));
          setNotice(vaultStatus.displayPath + ' · ' + files.length + ' saved messages in ' + folders.size + ' sample mailboxes.');`,
      );
      change(
        'return open({ directory: true, title });',
        "return title.startsWith('Choose') ? 'Studio USB / MailVault' : 'Travel USB / MailVault';",
      );
    } else if (id.endsWith('/BackupRestore.jsx')) {
      change(
        "t('settings.backup.restore.demoBackupHint')",
        '"Download a ZIP of the messages in your demo vault. Import restores a fictional sample into this browser."',
      );
      change(
        'The browser demo downloads a JSON sample containing fictional vault messages. The desktop app writes a ZIP; this route never uses native file paths.',
        'The ZIP contains a message list and copies of the messages saved in your demo vault.',
      );
    } else return;
    return code;
  },
};
