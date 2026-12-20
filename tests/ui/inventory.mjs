// Read the actual settings and feature registries. The approval CSV assigns stable IDs
// to the original scenarios only. Adding UI does not require hand-editing that CSV.
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { parse } from '@babel/parser';
import { FEATURES } from '../../src/mobile/featureParity.js';

export const layouts = ['desktop', 'iphone', 'ipad', 'fold-closed', 'fold-open'];

export async function catalog(phone) {
  const { outputFiles } = await build({
    entryPoints: ['prototypes/desktop/catalog.js'],
    loader: { '.csv': 'text' },
    define: { 'globalThis.__MV_PHONE__': String(phone), 'import.meta.env': '{}' },
    bundle: true,
    format: 'esm',
    write: false,
  });
  const { features, settings } = await import(
    'data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64')
  );
  return [...features, ...settings];
}

async function settingsManifest() {
  const bundle = await build({
    entryPoints: ['src/components/settings/settingsManifest.js'],
    packages: 'external',
    platform: 'node',
    format: 'cjs',
    write: false,
    bundle: true,
    define: { 'import.meta.env': '{}' },
  });
  const mod = { exports: {} };
  new Function('module', 'require', bundle.outputFiles[0].text)(mod, createRequire(import.meta.url));
  return mod.exports;
}

export async function registry() {
  const {
    allTabs,
    MOBILE_PAGES,
    MOBILE_LABELS,
    MOBILE_SETTINGS,
    MOBILE_SETTINGS_DUPLICATES,
    mobileSearchPages,
    searchPages,
    settingSearchGroups,
  } = await settingsManifest();
  const items = new Map(),
    problems = [];
  function register(id, path, mobile) {
    if (items.has(id)) problems.push('Duplicate UI item ' + id);
    if (!path) problems.push(id + ' has no desktop path');
    if (mobile !== true && !String(mobile || '').trim())
      problems.push(id + ' needs a phone path or a reason');
    items.set(id, path);
  }
  for (const [key, feature] of Object.entries(FEATURES)) {
    const mobile =
      feature.status === 'on' ? (feature.shippingPhone || feature.phone)?.length > 0 : feature.why;
    register('feature/' + key, feature.desktop?.join(', '), mobile);
  }
  for (const page of allTabs) register('page/' + page.id, page.id, MOBILE_PAGES[page.id]);
  for (const group of settingSearchGroups) {
    for (const [key] of group.settings) {
      register(
        'setting/' + key,
        items.has('page/' + group.id) &&
          new URLSearchParams({
            settings: group.id,
            ...(group.section && { section: group.section }),
          }).toString(),
        MOBILE_SETTINGS[key],
      );
    }
  }
  for (const key of MOBILE_SETTINGS_DUPLICATES) problems.push('Conflicting phone decisions for ' + key);
  for (const [platform, pages] of [
    ['desktop', searchPages],
    ['mobile', mobileSearchPages],
  ]) {
    const destinations = new Set(pages.filter((p) => p.keywords).map((p) => p.settingKey || p.labelKey));
    for (const [key, status] of Object.entries(MOBILE_SETTINGS)) {
      if ((platform === 'desktop' || status === true) !== destinations.has(key))
        problems.push('Incorrect ' + platform + ' settings destination for ' + key);
    }
  }
  for (const name of Object.keys(MOBILE_SETTINGS))
    if (!items.has('setting/' + name)) problems.push('Stale phone decision ' + name);
  return { items, problems, mobileSettings: MOBILE_SETTINGS, mobileLabels: MOBILE_LABELS };
}

// Count each instance, including repeated unnamed controls. Ignore whitespace, CSS,
// non-interactive icons and handler bodies. Keep the identity of labels and handlers.
export function controls(source) {
  const ast = parse(source, { sourceType: 'module', plugins: ['jsx', 'typescript', 'importAttributes'] });
  const found = [];
  const text = (node) => node && source.slice(node.start, node.end).replace(/\s+/g, ' ');
  function visit(node) {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'JSXOpeningElement') {
      const tag = text(node.name);
      const attrs = node.attributes.filter((a) => a.name);
      const events = attrs.filter((a) => /^on[A-Z]/.test(a.name.name));
      if (
        events.length ||
        /^(a|button|input|textarea|select|option|summary)$|(?:Button|Toggle|Switch|Picker|Select|MenuItem|Radio|Checkbox|Slider|Link|Action|Tab|Input|SettingRow|Dialog|Sheet|Screen|View)$/.test(
          tag,
        )
      ) {
        const labels = attrs
          .filter((a) =>
            /^(data-testid|testId|aria-label|label|name|title|role|type|href|id|placeholder)$/.test(
              a.name.name,
            ),
          )
          .map((a) => text(a));
        const handlers = events.map((a) => [
          a.name.name,
          a.value?.expression?.type === 'Identifier' ? text(a.value) : '',
        ]);
        found.push(JSON.stringify([tag, labels.sort(), handlers.sort()]));
      }
    }
    for (const [key, child] of Object.entries(node)) {
      if (!['loc', 'extra', 'comments', 'leadingComments', 'trailingComments', 'innerComments'].includes(key))
        visit(child);
    }
  }
  visit(ast.program);
  return found.sort();
}

export function fingerprints() {
  const result = {};
  function scan(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    )) {
      if (entry.name.startsWith('__') || ['demo', 'fixtures', 'test', 'tests'].includes(entry.name)) continue;
      const path = dir + '/' + entry.name;
      if (entry.isDirectory()) {
        scan(path);
        continue;
      }
      if (!/\.[jt]sx?$/.test(path) || /\.(test|spec)\./.test(path)) continue;
      const source = readFileSync(path, 'utf8');
      if (!/<[A-Za-z]/.test(source)) continue;
      const tokens = controls(source);
      if (tokens.length)
        result[path] =
          tokens.length + '-' + createHash('sha256').update(tokens.join('\n')).digest('hex').slice(0, 20);
    }
  }
  scan('src');
  return result;
}

export function differences(known, current) {
  return Object.entries(current)
    .filter(([id, value]) => known[id] !== value)
    .map(([id]) => id);
}
