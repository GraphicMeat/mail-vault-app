import { resolve } from 'node:path';

// Adapt the app's own controls only inside this Vite preview. Fail the
// build if a sensitive form changes and would start accepting real keys.
export default {
  name: 'desktop-settings-demo',
  enforce: 'pre',
  resolveId(id) {
    if (id === 'preview:portable') return resolve('prototypes/desktop/Portable.jsx');
    if (id === 'preview:settings-css') return resolve('prototypes/desktop/settingsDemo.css');
    if (id === 'preview:settings-scenario') return resolve('prototypes/desktop/SettingsScenario.jsx');
  },
  transform(code, id) {
    if (id.endsWith('/src/components/SettingsPage.jsx')) return "import 'preview:settings-css';\n" + code;
    const change = (needle, value) => {
      if (!code.includes(needle)) this.error('Settings preview needs an update in ' + id + ': ' + needle);
      code = code.replace(needle, value);
    };
    if (!id.includes('/src/components/settings/')) return;
    const scenario = () => {
      code = "import { SettingsScenario } from 'preview:settings-scenario';\n" + code;
    };
    if (id.endsWith('/DaemonSettings.jsx')) {
      change('{!isDemo && <DaemonAlwaysOn />}', '<DaemonAlwaysOn />');
      change(
        "{!isDemo && <PendingActionsSettings focus={initialSection === 'pending-actions'} />}",
        "<PendingActionsSettings focus={initialSection === 'pending-actions'} />",
      );
    } else if (id.endsWith('/DaemonAlwaysOn.jsx')) {
      change(
        '{state.needsApproval && (',
        `<button type="button" className="text-xs text-mail-accent-text py-2"
        onClick={() => sync('set_autostart', state.needsApproval ? {enabled:true} : {previewApproval:true})}>
        {state.needsApproval ? 'Approve in demo' : 'Preview a request for approval'}
      </button>
      {state.needsApproval && (`,
      );
    } else if (id.endsWith('/PortableSettings.jsx')) {
      code = "import { PortablePasswordSelect } from 'preview:portable';\n" + code;
      change(
        `const { open } = await import('@tauri-apps/plugin-dialog');
    const dir = await open({ directory: true, title: t('portable.chooseDrive') });`,
        "const dir='Studio USB';",
      );
      change("{t('portable.chooseDrive')}", 'Choose Studio USB');
      change(
        '<input id="portable-password" type="password" autoComplete="new-password"',
        '<PortablePasswordSelect id="portable-password"',
      );
      change(
        '<input id="portable-password-confirm" type="password" autoComplete="new-password"',
        '<PortablePasswordSelect id="portable-password-confirm"',
      );
      change(
        "{t('settings.transfer.passwordHint', { count: MIN_PASSWORD })}",
        'Sample drive only. No files or accounts will be copied or removed.',
      );
      change(
        '{result.removedFromHost && <Button size="sm" onClick={quit}><LogOut size={14} aria-hidden="true" />{t(\'portable.quit\')}</Button>}',
        `<Button size="sm" onClick={()=>window.dispatchEvent(new CustomEvent('demo-tests',{detail:'portable'}))}>Open sample drive</Button>`,
      );
    } else if (id.endsWith('/EncryptionSettings.jsx')) {
      scenario();
      change(
        '<EncryptionView keys={keys}',
        `<SettingsScenario label="Fictional keys only. Real key files and passwords are disabled." onRetry={()=>run(pgpListKeys)}>
      {empty => <EncryptionView keys={empty ? [] : keys}`,
      );
      change(
        'onChooseFile={() => fileRef.current?.click()}',
        'onChooseFile={() => setArmored("Sample key")}',
      );
      change(
        'fileInput={<input ref={fileRef} type="file" accept=".asc,.gpg,.key,.pgp,.txt" className="hidden" onChange={pickFile} data-testid="pgp-file-input" />} />',
        '/>}</SettingsScenario>',
      );
    } else if (id.endsWith('/SmimeSettings.jsx')) {
      change('onChoose={() => ownRef.current?.click()}', "onChoose={() => setPicked({ name: 'sample.p12', file: 'c2FtcGxl' })}");
      change('onAddContact={() => contactRef.current?.click()}', "onAddContact={() => run(() => smimeImportContact('c2FtcGxl'))}");
    } else if (id.endsWith('/views/SmimeView.jsx')) {
      change(
        `<input type="password" value={password} onChange={e => onPassword(e.target.value)} autoComplete="off" className="settings-input" />`,
        `<select aria-label="Sample certificate password" className="settings-input" value={password} onChange={e => onPassword(e.target.value)}>
            <option value="">Incorrect sample</option>
            <option value="sample">Matching sample</option>
          </select>`,
      );
      change("{t('smime.choose')}", 'Use sample certificate');
      change("{t('smime.addOther')}", 'Add sample contact');
    } else if (id.endsWith('/views/EncryptionView.jsx')) {
      change('<textarea', '<textarea readOnly');
      change(
        `<input
            type="password"
            value={passphrase}
            onChange={e => onPassphrase(e.target.value)}
            autoComplete="off"
            className="settings-input"
          />`,
        `<select aria-label="Sample passphrase" className="settings-input"
            value={passphrase} onChange={e => onPassphrase(e.target.value)}>
            <option value="">No passphrase</option>
            <option value="sample">Matching sample</option>
            <option value="wrong">Incorrect sample</option>
          </select>`,
      );
      change(
        "{t('pgp.passphraseHelp')}",
        '"Try importing with a matching or incorrect sample. This preview accepts no private information."',
      );
      change("{t('pgp.chooseFile')}", 'Use sample key');
      change("{t('pgp.keyPlaceholder')}", '"Choose the sample key below"');
    } else if (id.endsWith('/NetworkActivity.jsx')) {
      scenario();
      change(
        '<NetworkActivityView rows={rows} summary={summary} places={places}',
        `<SettingsScenario label="Sample connections only. No device traffic is recorded." onRetry={()=>store().setQuery({})}>
      {empty => <NetworkActivityView rows={empty ? [] : rows} summary={empty ? {hosts:0,sent:0,received:0,accounts:[]} : summary} places={empty ? [] : places}`,
      );
      change(
        'onOpenLink={url => openInBrowser(url).catch(() => {})} />',
        'onOpenLink={url => openInBrowser(url).catch(() => {})} />}</SettingsScenario>',
      );
    } else if (id.endsWith('/views/AutoTagsView.jsx')) {
      change(
        "{intro ?? t('autoTag.intro')}",
        "{intro ?? t('autoTag.intro')} This demo matches keywords locally.",
      );
    } else if (id.endsWith('/views/DeletedEmailsView.jsx')) {
      change('>{d.row?.date ?', " data-col={t('unsubscribe.colDate')}>{d.row?.date ?");
      change(
        '>{formatDateTime(d.deletedAt)}',
        " data-col={t('deletedBin.colDeleted')}>{formatDateTime(d.deletedAt)}",
      );
    } else if (id.endsWith('/views/UnsubscribeView.jsx')) {
      change('>{count(sender.count)}', " data-col={t('unsubscribe.colMessages')}>{count(sender.count)}");
    } else return;
    return code;
  },
};
