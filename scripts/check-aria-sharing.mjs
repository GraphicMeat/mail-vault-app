// Run from the repository root with node scripts/check-aria-sharing.mjs.
// Include code-split chunks. This measures source coverage, not which branch
// runs at a given viewport, and makes no claims about native engine builds.
import assert from 'node:assert/strict';
import { relative } from 'node:path';
import { build } from 'vite';

async function inventory(configFile, mode) {
  const bundle = await build({
    configFile, mode,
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
    const modules = bundle.output.flatMap(chunk => Object.keys(chunk.modules || {}));
    const phone = mode === 'mobile';
    assert(modules.some(path => path.endsWith(phone ? '/src/preview/phone.js' : '/src/main.jsx')), mode);
    assert.equal(modules.some(path => path.endsWith('/src/preview/transport.js')), phone);
    assert(bundle.output.some(chunk => chunk.fileName === (phone ? 'mobile.html' : 'app.html')), mode);
    for(const chunk of bundle.output){
      for(const path of Object.keys(chunk.modules||{})){
        assert(!path.includes('/src/demo/')&&!path.includes('/fixtures/mockEngine'),path);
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
  console.log(
    name,
    group.filter((path) => desktop.has(path) && phone.has(path)).length,
    '/',
    group.length,
  );
}
assert.deepEqual(phone, desktop, 'The two demo builds contain different UI modules');

const mac=await inventory('vite.config.js','desktop');
const ios=await inventory('vite.mobile.config.js','mobile');
const union=[...new Set([...mac,...ios])];
console.log('Native JSX shared',union.filter(path=>mac.has(path)&&ios.has(path)).length,'/',union.length);
for(const path of union) if(!mac.has(path)||!ios.has(path))console.log('Shell difference',path);
// The keychain unlock animation belongs to the desktop keychain flow.
const feature=path=>path==='src/components/StartupKeychainScreen.jsx'?false:path.startsWith('src/components/')||path.startsWith('src/features/')||path.startsWith('src/ui/')||path==='src/App.jsx';
// Every one, not the first: a list to decide on in one pass.
const missing=[...desktop].filter(path=>feature(path)&&!(mac.has(path)&&ios.has(path)));
assert.deepEqual(missing.map(path=>path+(mac.has(path)?'':' (desktop)')+(ios.has(path)?'':' (phone)')),[],'Missing native UI');
