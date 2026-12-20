import React, { useRef, useState } from 'react';
import { QrCode } from 'lucide-react';
import { Button } from '../../src/components/ui/Button';
import { useT } from '../../src/i18n';
import ImportFromDesktop from '../../src/mobile/ImportFromDesktop';
import { useMailStore } from '../../src/stores/mailStore';
import { useSettingsStore } from '../../src/stores/settingsStore';
import { demoCredentials } from './accountsDemo';
import { Sheet } from './Sheet';
import './mobileImport.css';

function sampleCamera() {
  let mode = 'ready';
  let index = 0;
  const normal = ['MVQR1:abcd1234:2/3:second', 'MVQR1:abcd1234:1/3:first', 'MVQR1:abcd1234:3/3:last'];
  let frames;
  return {
    options: (
      <>
        <label>
          Sample camera
          <select
            aria-describedby="sample-settings"
            className="settings-input"
            defaultValue={mode}
            onChange={(e) => {
              mode = e.target.value;
            }}
          >
            <option value="ready">Setup code</option>
            <option value="settings">Setup code with settings</option>
            <option value="denied">Camera access denied</option>
            <option value="failed">Camera unavailable once</option>
            <option value="expired">Expired code, then a new code</option>
            <option value="mixed">Unrelated and repeated frames</option>
          </select>
        </label>
        <p className="mv-add__lead" id="sample-settings">
          Only “Setup code with settings” switches the message list to Compact and sets offline mail to six
          months for{' '}
          {window.__MAILVAULT_DEMO__.backend.accounts
            .slice(0, 2)
            .map((a) => a.email)
            .join(' and ')}
          . Notifications stay unchanged.
        </p>
      </>
    ),
    async cameraAccess() {
      const selected = mode;
      mode = 'ready';
      if (selected === 'denied') return 'denied';
      index = 0;
      frames =
        selected === 'settings'
          ? [normal[0], 'MVQR1:abcd1234:1/3:settings', normal[2]]
          : selected === 'mixed'
            ? ['another QR', normal[0], normal[0], normal[1], normal[2]]
            : selected === 'expired'
              ? ['MVQR1:dead0000:1/1:expired']
              : normal;
      return selected === 'failed' ? 'failed' : 'granted';
    },
    async scanQr() {
      const frame = frames[index++];
      await new Promise((resolve) => setTimeout(resolve, 420));
      return frame;
    },
    // The mobile component tracks cancelled runs, discarding any late frame.
    cancelScan() {},
    async openCameraSettings() {
      mode = 'ready';
    },
  };
}

function Receive({ close, onAdded }) {
  const t = useT();
  const [camera] = useState(sampleCamera);
  const [settingsImported, setSettingsImported] = useState(false);
  const added = useRef([]);
  const busy = useRef(false);
  const receive = async ({ frames, password }) => {
    if (frames.length !== 3) return { ok: false, code: 'INVALID' };
    if (password !== 'demo-transfer') return { ok: false, code: 'BAD_PASSWORD' };
    busy.current = true;
    try {
      const demo = window.__MAILVAULT_DEMO__;
      const { accounts } = await demo.backend.invoke('accounts.list');
      const samples = demo.backend.accounts.slice(0, 2);
      const exists = (item) => accounts.some((a) => a.id === item.id || a.email === item.email);
      const entries = samples.filter((a) => !exists(a));
      if (entries.length) {
        await demo.backend.invoke('accounts.put', { entries, ifAbsent: true });
        added.current = Object.values(demoCredentials(entries)).map((row) => JSON.parse(row));
      }
      const withSettings = frames[0].endsWith(':settings');
      if (withSettings) {
        // Settings on the code apply to existing and newly added accounts alike.
        useSettingsStore.setState((state) => {
          const windows = { ...state.demoOfflineWindows };
          for (const sample of samples) {
            const existing = accounts.find((a) => a.id === sample.id || a.email === sample.email);
            windows[existing?.id ?? sample.id] = '6m';
          }
          return { listDensity: 'compact', demoOfflineWindows: windows };
        });
      }
      if (entries.length || withSettings) await demo.flush();
      setSettingsImported(withSettings);
      return {
        ok: true,
        imported: entries.map((a) => a.email),
        existing: samples.filter(exists).map((a) => a.email),
        skipped: [{ email: 'unsigned@example.test', reason: 'no-secret' }],
      };
    } finally {
      busy.current = false;
    }
  };
  const finish = () => {
    if (busy.current) return;
    close();
    if (!added.current.length) return;
    const first = added.current[0].id;
    useMailStore.setState((state) => ({ accounts: [...state.accounts, ...added.current] }));
    onAdded?.();
    useMailStore.getState().activateAccount(first, 'INBOX');
  };
  // Keep the sheet still until a tap on Show, Back or Import has finished.
  // Moving focus on pointer down hides the simulated keyboard mid-tap.
  function keepKeyboard(event) {
    if (event.target.closest('button') && document.activeElement?.id === 'mv-import-password')
      event.preventDefault();
  }
  return (
    <Sheet title={t('mobile.import.entry')} onClose={finish}>
      <div className="review-mobile-import" onPointerDownCapture={keepKeyboard}>
        {settingsImported && (
          <p role="status" className="mv-add__lead">
            Applied Compact list spacing and six months of offline mail for both accounts.
          </p>
        )}
        <ImportFromDesktop camera={camera} onImport={receive} onDone={finish} />
      </div>
    </Sheet>
  );
}

export function MobileImport({ onAdded }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  if (!globalThis.__MV_PHONE__) return null;
  return (
    <div className="col-span-full my-2">
      <Button size="touch" onClick={() => setOpen(true)}>
        <QrCode size={18} aria-hidden="true" />
        {t('mobile.import.entry')}
      </Button>
      {open && <Receive onAdded={onAdded} close={() => setOpen(false)} />}
    </div>
  );
}
