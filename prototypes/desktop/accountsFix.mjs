import { resolve } from 'node:path';

// Only the review build substitutes the native credentials and transfer services.
export default {
  name: 'desktop-account-review',
  enforce: 'pre',
  resolveId(id) {
    if (id === 'preview:transfer') return resolve('prototypes/desktop/accountsTransfer.js');
  },
  transform(code, id) {
    const replace = (needle, content) => {
      const next = code.replace(needle, content);
      if (next === code) this.error('Account preview no longer matches ' + id + ' at ' + needle);
      code = next;
    };
    if (id.endsWith('/src/demo/backend.js')) {
      // The envelope can use an alias even when delivery is through the
      // account's normal SMTP server. Keep that identity in Sent.
      replace(
        'name: ACCOUNTS.find(row => row.id === targetAccount)?.name',
        'name: args.account?.name || ACCOUNTS.find(row => row.id === targetAccount)?.name',
      );
      replace(
        'address: ACCOUNTS.find(row => row.id === targetAccount)?.email',
        "address: args.account?.fromEmail || (typeof email.from==='string' && email.from) || ACCOUNTS.find(row => row.id === targetAccount)?.email",
      );
    } else if (id.endsWith('/settings/AccountSettings.jsx')) {
      // Reuse the account-switching and save logic. Never leave the browser
      // for sign-in or ask the user to type a real provider credential.
      replace(
        /const \{ authUrl, state \} = await getOAuth2AuthUrl\([\s\S]*?const tokenData = await exchangeOAuth2Code\(state\);/,
        "const tokenData = {clientId:googleClient === GOOGLE_CLIENT_MAILVAULT ? 'demo-mailvault' : undefined};",
      );
      replace(
        /const \{ authUrl, state \} = await getOAuth2AuthUrl\([\s\S]*?const grant = withOAuth2Exchange\(\{\}, await exchangeOAuth2Code\(state\)\);/,
        'const grant = {};',
      );
      replace('loadGoogleClients().then', 'Promise.resolve({mailvault:true}).then');
      replace(
        '<AccountConnectionView key={selectedAccountId}',
        `<>
        <div className="settings-section">
          <label className="text-sm">Sample connection
            <select className="settings-input" aria-label="Sample connection" value={selectedAccountId} onChange={event=>setSelectedAccountId(event.target.value)}>
              {accounts.map(a=><option key={a.id} value={a.id}>{a.name} · {a.oauth2Provider === 'google' ? 'Google' : a.oauth2Provider === 'microsoft' ? 'Microsoft' : 'Password'}</option>)}
            </select>
          </label>
          <p className="text-xs text-mail-text-muted mt-2">Demo only. Sign-in and server checks stay in this browser.</p>
        </div><AccountConnectionView key={selectedAccountId}`,
      );
      replace(/(onAutoCreate:[\s\S]*?\/>)(\s*\) : \(\s*<AccountAdvancedView)/, '$1</>$2');
    } else if (id.endsWith('/settings/views/AccountsView.jsx')) {
      replace(
        "{t('settings.accounts.gravatarHint')}",
        'The demo includes a local picture for Prime Cut Studio. No lookup is sent to Gravatar.',
      );
      replace(
        /<input aria-label=\{replaceLabel\}[\s\S]*?\/>/,
        `<select aria-label={replaceLabel} value={newPassword} className="settings-input" onChange={e=>onNewPassword(e.target.value)}>
          <option value="">Choose sample password</option><option value="demo">New demo password</option>
        </select>`,
      );
    } else if (id.endsWith('/components/ChangeServerModal.jsx')) {
      replace(
        /<input aria-label=\{jmapAccount && jmap.auth === 'bearer'[\s\S]*?\/>/,
        `<select aria-label="Password" className={inputClass} value={form.password} onChange={e=>setForm({...form,password:e.target.value})}>
        <option value="">Choose sample password</option><option value="demo">New demo password</option>
      </select>`,
      );
    } else if (id.endsWith('/settings/AiProvidersSettings.jsx')) {
      replace(
        "const [keyInput, setKeyInput] = useState('');",
        `$&
        const [hasDemoKey, setHasDemoKey] = useState(false);
        React.useEffect(() => { window.__MAILVAULT_DEMO__.backend.invoke('ai.has_demo_key').then(setHasDemoKey); }, []);
        const removeDemoKey = async () => {
          await setEndpointKey('');
          setHasDemoKey(false);setKeyInput('');setKeyStatus(null);
        };`,
      );
      replace("setKeyStatus('saved');", "setHasDemoKey(true);setKeyStatus('saved');");
      replace('keyInput={keyInput}', 'hasKey={hasDemoKey} onRemoveKey={removeDemoKey} keyInput={keyInput}');
    } else if (id.endsWith('/settings/AutoTagSettings.jsx')) {
      // The list switch should only toggle enabled. Converting to the form
      // here also changes true/false filters to the strings "yes"/"no".
      replace('{ ...ruleToForm(rule), enabled: !rule.enabled }', '{ ...rule, enabled: !rule.enabled }');
    } else if (id.endsWith('/ui/workspace/controls.jsx')) {
      replace(
        'else if (create && text && !choices.some((o) => o.label === text)) onChange(text);',
        'else if (create && text) onChange(choices.find(o=>o.label===text)?.value ?? text);',
      );
    } else if (id.endsWith('/settings/TranslationIssueReport.jsx')) {
      replace('return (', 'const [draft,setDraft]=React.useState(null);return (');
      replace(
        /onSubmit=\{\(\{ lang,[^\n]*?\/>/,
        `onSubmit={fields => setDraft(new URL(translationReportUrl({...fields,version})).searchParams.get('body'))} />
        {draft && <section role="status" className="settings-section">
          <strong>Report preview</strong><p>No report has been sent.</p>
          <pre className="whitespace-pre-wrap break-words text-sm">{draft}</pre>
          <button type="button" className="lab-action" onClick={()=>setDraft(null)}>Close preview</button>
        </section>}`,
      );
    } else if (id.endsWith('/settings/AccountTransfer.jsx')) {
      replace(
        ': <View {...props} />',
        ": <View {...props} onSetupPhone={()=>window.dispatchEvent(new CustomEvent('demo-tests',{detail:'transfer'}))} />",
      );
    } else if (id.endsWith('/transfer/ExportModal.jsx')) {
      replace(
        /if \(import.meta.env.ARIA_PHONE\) \{[\s\S]*?setPassword\(''\);/,
        `storeDemoTransfer(accountIds,includeAppSettings);
      setPassword('');`,
      );
      replace(
        '<DesktopViewEnv>',
        `<DesktopViewEnv><p className="text-sm mb-3">Sample transfer only. Use <strong>demo-transfer</strong> in both fields. No file or password is saved.</p>`,
      );
      replace('password === confirm;', "password === confirm && password === 'demo-transfer';");
      code = "import {storeDemoTransfer} from 'preview:transfer';\n" + code;
    } else if (id.endsWith('/transfer/ImportModal.jsx')) {
      replace(
        /const \{ open \} = await import\('@tauri-apps\/plugin-dialog'\);[\s\S]*?if \(picked\) setPath\(picked\);/,
        "setPath('Sample.mvtransfer');",
      );
      replace(
        /const data = await window\.__TAURI__[\s\S]*?const plan = planImport\(decrypted, await getAccounts\(\)\);/,
        `const decrypted = readDemoTransfer(password);
        const plan = planDemoImport(decrypted,await getAccounts());`,
      );
      replace('await applyImport(bundle,', 'await applyDemoImport(bundle,');
      replace(
        '<Button size="sm" onClick={chooseFile}',
        `<p className="text-sm">Sample transfer only. Use <strong>demo-transfer</strong> to unlock.</p><Button size="sm" onClick={chooseFile}`,
      );
      code = "import {readDemoTransfer,planDemoImport,applyDemoImport} from 'preview:transfer';\n" + code;
    } else return;
    return code;
  },
};
