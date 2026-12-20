import React, { useState } from 'react';
import { Check, Mail } from 'lucide-react';
import { Button } from '../../src/components/ui/Button';
import { SettingsCard } from '../../src/components/ui/SettingsForm';
import { useT } from '../../src/i18n';
import { useSettingsStore } from '../../src/stores/settingsStore';
import { parseMailto } from '../../src/utils/mailtoPolicy';
import { Sheet } from './Sheet';

// Use the app's mailto decoder, but never ask the browser to follow this link.
const sample = parseMailto('mailto:ana@studio.example?subject=Artwork%20review');

export function MobileDefaultMail() {
  const t = useT();
  const android = globalThis.__MV_MOBILE_OS__ === 'android';
  const tablet = new URLSearchParams(location.search).get('screen') === '820x1180';
  const system = android ? 'Android' : tablet ? 'iPadOS' : 'iOS';
  const initial = android ? '' : 'Mail';
  const handler = useSettingsStore((s) => s.demoEmailHandlers?.[system] ?? initial);
  const [sheet, show] = useState('');
  const [choice, choose] = useState('');
  const close = () => show('');
  const title = t('settings.behavior.defaultMail.title');

  // The demo store persists with the current profile and clears on profile reset.
  function save(value) {
    useSettingsStore.setState((s) => ({
      demoEmailHandlers: { ...s.demoEmailHandlers, [system]: value },
    }));
  }
  function testLink() {
    choose(handler);
    show(handler ? 'preview' : 'picker');
  }
  function settings() {
    choose(handler);
    show(android ? 'clear' : 'picker');
  }
  function confirm() {
    save(choice);
    show(android ? 'preview' : '');
  }
  return (
    <SettingsCard title={title} icon={Mail}>
      <p className="text-sm text-mail-text-muted mb-3">{system} simulation · Your device stays unchanged.</p>
      <div className="flex flex-wrap gap-2 items-center justify-between">
        <strong data-testid="mobile-mail-handler" className="text-sm">
          {handler || 'Ask every time'}
        </strong>
        <div className="flex flex-wrap gap-2">
          {handler && (
            <Button size="touch" variant="subtle" onClick={settings}>
              Open settings
            </Button>
          )}
          <Button size="touch" onClick={testLink}>
            Test email link
          </Button>
        </div>
      </div>

      {sheet === 'picker' && (
        <Sheet
          title={android ? 'Open with' : title}
          onClose={close}
          footer={
            <>
              <button type="button" onClick={close}>
                {t('common.cancel')}
              </button>
              {android && (
                <button type="button" disabled={!choice} onClick={() => show('preview')}>
                  Just once
                </button>
              )}
              <button type="button" className="desk-primary" disabled={!choice} onClick={confirm}>
                {android ? 'Always' : t('common.done')}
              </button>
            </>
          }
        >
          <p>{system} simulation</p>
          <p>
            {android
              ? 'Choose an app to open the email link to ' + sample.to
              : 'Settings › Apps › Default Apps › Email'}
          </p>
          <div className="desk-group">
            {[android ? 'Gmail' : 'Mail', 'MailVault'].map((app) => (
              <button
                type="button"
                key={app}
                className="desk-row"
                aria-pressed={choice === app}
                onClick={() => choose(app)}
              >
                <Mail size={18} aria-hidden="true" />
                {app}
                {choice === app && <Check className="ml-auto" size={18} aria-hidden="true" />}
              </button>
            ))}
          </div>
        </Sheet>
      )}
      {sheet === 'clear' && (
        <Sheet title="Open by default" onClose={close}>
          <p>Android simulation</p>
          <p>Settings › Apps › {handler} › Open by default</p>
          <p>Clear this choice to pick an app the next time you open an email link.</p>
          <Button
            size="touch"
            fullWidth
            onClick={() => {
              save('');
              close();
            }}
          >
            Clear default preferences
          </Button>
        </Sheet>
      )}
      {sheet === 'preview' && (
        <Sheet
          title={'New message in ' + choice}
          onClose={close}
          footer={
            <button className="desk-primary" type="button" onClick={close}>
              {t('common.done')}
            </button>
          }
        >
          <p>{system} simulation · Nothing was sent or saved.</p>
          <dl className="desk-group" data-testid="mobile-mailto-preview">
            <div className="flex flex-wrap gap-2 p-3">
              <dt className="text-mail-text-muted">To</dt>
              <dd>{sample.to}</dd>
            </div>
            <div className="flex flex-wrap gap-2 p-3">
              <dt className="text-mail-text-muted">Subject</dt>
              <dd>{sample.subject}</dd>
            </div>
          </dl>
        </Sheet>
      )}
    </SettingsCard>
  );
}
