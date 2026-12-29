import { resolve } from 'node:path';

// Keep the app's four import steps and its multipart collector. A sample camera
// takes the place of the native scanner only in this browser preview.
export default {
  name: 'review-mobile-accounts',
  enforce: 'pre',
  resolveId(id) {
    if (id.endsWith('/ui/mail/MobileImport')) return resolve('prototypes/desktop/MobileImport.jsx');
    if (id === 'preview:settings-code') return resolve('prototypes/desktop/settingsCode.js');
  },
  transform(code, id) {
    const replace = (needle, value) => {
      const next = code.replace(needle, value);
      if (next === code) this.error('Mobile import entry changed in ' + id + ' at ' + needle);
      code = next;
    };
    if (id.endsWith('/src/mobile/ImportFromDesktop.jsx')) {
      replace(
        "import { useT, getMobileLocale } from './i18n.js';",
        "import { useT } from '../i18n/index.js';",
      );
      replace(
        'onImport, onDone, onCancel, translate, language }) {',
        `onImport, onDone, onCancel, translate, language, camera }) {`,
      );
      replace('<ScanStep ', '<ScanStep phone={camera} ');
      replace(
        "{label('mobile.import.lead')}",
        'Try a sample transfer from a computer. The demo uses fictional accounts and never accesses your camera.',
      );
      replace(
        '<ol className="mv-import__steps">',
        '<details><summary>How setup works on a computer</summary>$&',
      );
      replace(/<a className="mv-import__faq"[\s\S]*?<\/a>/, '</details>{camera.options}');
      replace(
        "{label('mobile.import.passwordHint')}",
        `<Button variant="link" size="touch" onClick={()=>setPassword('demo-transfer')}>Use sample password</Button>
         <strong>demo-transfer</strong>`,
      );
      replace("label('mobile.import.scanning')", "'Scanning a sample code'");
      return code;
    }
    if (id.endsWith('/src/mobile/ScanStep.jsx')) {
      replace('webcam = null,', 'webcam = null, phone,');
      replace('webcam || PHONE', 'webcam || phone');
      replace(/import .* from '\.\/scanner.js';/, '');
      replace(/const PHONE = .*/, '');
      replace("{label('mobile.import.openSettings')}", 'Allow sample camera');
      replace('settings().catch(() => {});', 'settings().then(start);');
      return code;
    }
    if (id.endsWith('/src/components/transfer/SettingsScanModal.jsx')) {
      replace('PHONE ? null : webcam || createWebcam()', 'sampleSettingsCamera()');
      replace(
        '<form className="space-y-4" onSubmit={unlock} noValidate>',
        '$&<p className="text-sm">Sample code only. Use <strong>demo-transfer</strong> to open it.</p>',
      );
      code = "import {sampleSettingsCamera} from 'preview:settings-code';\n" + code.replace(/import \{ createWebcam \}.*/, '');
      return code;
    }
  },
};
