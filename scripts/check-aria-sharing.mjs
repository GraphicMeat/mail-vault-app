// Run from the repository root with node scripts/check-aria-sharing.mjs.
// Include code-split chunks. This measures source coverage, not which branch
// runs at a given viewport, and makes no claims about native engine builds.
import assert from 'node:assert/strict';
import { relative } from 'node:path';
import { build } from 'vite';
import { FEATURES } from '../src/mobile/featureParity.js';

async function inventory(configFile, mode) {
  const bundle = await build({
    configFile,
    mode,
    logLevel: 'error',
    build: {
      write: false,
      minify: false,
      reportCompressedSize: false,
    },
  });
  const files = new Set();
  for (const chunk of bundle.output) {
    for (const [id, info] of Object.entries(chunk.modules || {})) {
      if (!info.renderedLength || id.startsWith('\0')) continue;
      const path = relative(process.cwd(), id.split('?')[0]).replaceAll('\\', '/');
      if (/^src\/.*\.[jt]sx$/.test(path)) files.add(path);
    }
  }
  if (mode) {
    const modules = bundle.output.flatMap((chunk) => Object.keys(chunk.modules || {}));
    const phone = mode === 'mobile';
    assert(
      modules.some((path) => path.endsWith(phone ? '/src/preview/phone.js' : '/src/main.jsx')),
      mode,
    );
    assert.equal(
      modules.some((path) => path.endsWith('/src/preview/transport.js')),
      phone,
    );
    assert(
      bundle.output.some((chunk) => chunk.fileName === (phone ? 'mobile.html' : 'app.html')),
      mode,
    );
    for (const chunk of bundle.output) {
      for (const path of Object.keys(chunk.modules || {})) {
        assert(
          !path.includes('/src/demo/') &&
            !path.includes('/fixtures/mockEngine') &&
            !path.includes('/prototypes/') &&
            !path.includes('/tests/e2e/'),
          path,
        );
      }
    }
  }
  return files;
}
const desktop = await inventory('vite.aria.config.js');
const phone = await inventory('vite.mobile.aria.config.js');
for (const required of [
  'src/App.jsx',
  'src/components/SettingsPage.jsx',
  'src/components/Onboarding.jsx',
  'src/components/ComposeModal.jsx',
  'src/ui/aria/IOSListItem.jsx',
  'src/ui/workspace/MailGrid.jsx',
  'src/ui/workspace/ResponsiveNavigation.jsx',
]) {
  assert(desktop.has(required), required);
}
const all = [...new Set([...desktop, ...phone])];
for (const [name, pattern] of Object.entries({
  total: /.*/,
  settings: /\/(settings\/|SettingsPage\.jsx)/,
  views: /\/views\//,
  onboarding: /\/(onboarding\/|Onboarding\.jsx)/i,
})) {
  const group = all.filter((path) => pattern.test(path));
  console.log(name, group.filter((path) => desktop.has(path) && phone.has(path)).length, '/', group.length);
}
assert.deepEqual(phone, desktop, 'The two demo builds contain different UI modules');

const mac = await inventory('vite.config.js', 'desktop');
const ios = await inventory('vite.mobile.config.js', 'mobile');
for (const part of ['Reader', 'Sheet', 'ListTools', 'SearchTools', 'DateSelection', 'SearchDateRange']) {
  const component = 'src/ui/mail/' + part + '.jsx';
  for (const [platform, files] of Object.entries({ desktop: mac, phone: ios })) {
    assert(files.has(component), platform + ' has lost ' + component);
  }
}
for (const part of ['DuoBar', 'MobileImport', 'MobileStorage', 'MobileDefaultMail']) {
  assert(ios.has('src/ui/mail/' + part + '.jsx'), 'Missing phone UI ' + part);
}
const union = [...new Set([...mac, ...ios])];
console.log(
  'Native JSX shared',
  union.filter((path) => mac.has(path) && ios.has(path)).length,
  '/',
  union.length,
);
const alternatives = {
  DefaultMailApp: 'src/ui/mail/MobileDefaultMail.jsx',
  ComposeOpenMode: 'src/components/ComposeModal.jsx',
  SearchIndexSettings: 'src/ui/mail/MobileStorage.jsx',
  StorageFormatSettings: 'src/ui/mail/MobileStorage.jsx',
  PendingActionsSettings: 'src/components/settings/DaemonSettings.jsx',
  DaemonAlwaysOn: 'src/components/settings/DaemonSettings.jsx',
};
const replacements = new Map(
  Object.entries(alternatives).map(([name, phone]) => ['src/components/settings/' + name + '.jsx', phone]),
);

// Allow only reviewed one-sided modules. Compare the two real entrypoints
// even if a component is lazy-loaded and never imported in the gallery.
const desktopShell = new Set([
  'src/main.jsx',
  'src/components/StartupKeychainScreen.jsx',
  'src/components/WindowCaption.jsx',
  'src/components/ComposeWindow.jsx',
  'src/components/SettingsWindow.jsx',
  'src/components/OriginalMessageWindow.jsx',
  'src/components/export/ExportWindow.jsx',
  // Desktop-only optional GPU renderer. The mobile app uses WebView.
  ...[
    'text/TextLayer',
    'menu/BodyContextMenu',
    'BlitzTiles',
    'FailureBubble',
    'BlitzBody',
    'GpuRow',
    'SettingsRow',
  ].map((name) => 'src/features/blitz/' + name + '.jsx'),
]);
// The store's plans are also the Mac App Store build's, which this check does not build.
const phoneShell = new Set(['src/ui/mail/MobileDefaultMail.jsx', 'src/components/billing/StorePlans.jsx']);
const missing = [];
// A component removed from *both* builds cannot show up in the
// symmetric difference. Check feature destinations independently too.
function rendered(files, paths) {
  return paths.some((path) =>
    path.endsWith('/') ? [...files].some((file) => file.startsWith(path)) : files.has(path),
  );
}
for (const [key, feature] of Object.entries(FEATURES)) {
  if (feature.status !== 'on') continue;
  if (!rendered(mac, feature.desktop)) missing.push(key + ' (desktop destination)');
  if (!rendered(ios, feature.phone || feature.desktop)) missing.push(key + ' (mobile destination)');
}
for (const path of union) {
  if (!mac.has(path) && !phoneShell.has(path)) missing.push(path + ' (desktop)');
  if (!ios.has(path) && !desktopShell.has(path) && !replacements.has(path)) missing.push(path + ' (mobile)');
}
for (const [component, replacement] of replacements)
  if (mac.has(component) && !ios.has(replacement))
    missing.push(replacement + ' (mobile equivalent of ' + component + ')');
// Both production builds dropping a shared preview screen is also a regression.
for (const path of desktop) {
  if (!/^src\/(components|features|ui)\//.test(path) && path !== 'src/App.jsx') continue;
  if (!mac.has(path) && !phoneShell.has(path)) missing.push(path + ' (preview only)');
}
assert.deepEqual(
  missing,
  [],
  'Missing production UI. Add the other platform path or review a shell-specific exception and its E2E tests.',
);
