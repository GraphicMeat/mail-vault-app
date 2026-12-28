import { expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// The phone set-up reads accounts with secrets through getAccounts, so like
// Export it opens in the MAIN window only: Settings (docked or detached) hands
// the action up, App.jsx renders the modal. Rendering App here is not
// practical, so these read the wiring off the sources.
const src = file => readFileSync(resolve(process.cwd(), file), 'utf8');

it('App.jsx renders PhoneQrModal in the main window, lazily, beside ExportModal', () => {
  const app = src('src/App.jsx');
  expect(app).toMatch(/lazy\(\(\) => import\('\.\/components\/transfer\/PhoneQrModal'\)/);
  expect(app).toMatch(/\{showPhoneQrModal && <PhoneQrModal onClose=\{backFrom\(setShowPhoneQrModal\)\} \/>\}/);
  // docked Settings closes itself, unsaved text asked about first, and opens the modal
  expect(app).toMatch(/onSetupPhone=\{leaveSettingsFor\(\{ tab: 'accounts', section: 'devices' \}, setShowPhoneQrModal\)\}/);
  // a detached Settings window hands the action over
  expect(app).toMatch(/event\.payload\.action === 'setup-phone'\) setShowPhoneQrModal\(true\)/);
  // no onboarding invitation on top of it
  expect(app).toMatch(/onboardingPromptReady = [^;]*!showPhoneQrModal/);
});

it('the detached Settings window hands the phone set-up to the main window', () => {
  expect(src('src/components/SettingsWindow.jsx')).toMatch(/onSetupPhone=\{\(\) => handoff\('setup-phone'\)\}/);
});

it('Settings passes onSetupPhone down to the accounts section', () => {
  expect(src('src/components/SettingsPage.jsx')).toMatch(/onSetupPhone=\{detour\(onSetupPhone\)\}/);
  expect(src('src/components/settings/AccountSettings.jsx')).toMatch(/<AccountTransfer [^>]*onSetupPhone=\{onSetupPhone\}/);
});

it('the settings code is shown and scanned in the main window, from either Settings', () => {
  const app = src('src/App.jsx');
  for (const [action, setter] of [['show-settings-code', 'setShowSettingsQr'], ['scan-settings-code', 'setShowSettingsScan']]) {
    expect(app).toContain(`event.payload.action === '${action}') ${setter}(true)`);
    expect(src('src/components/SettingsWindow.jsx')).toContain(`handoff('${action}')`);
  }
  expect(app).toMatch(/onboardingPromptReady = [^;]*!showSettingsQr && !showSettingsScan/);
  const settings = src('src/components/settings/AccountSettings.jsx');
  expect(settings).toMatch(/<AccountTransfer [^>]*onShowSettingsCode=\{onShowSettingsCode\} onScanSettingsCode=\{onScanSettingsCode\}/);
});

it('macOS lets the app ask for the camera', () => {
  expect(src('src-tauri/Info.plist')).toContain('<key>NSCameraUsageDescription</key>');
  for (const file of ['entitlements', 'entitlements-appstore']) {
    expect(src(`src-tauri/${file}.plist`)).toMatch(/<key>com\.apple\.security\.device\.camera<\/key>\s*<true\/>/);
  }
});
