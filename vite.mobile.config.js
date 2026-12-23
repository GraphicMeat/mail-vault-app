import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import desktop from './vite.config.js';
import { frameScripts } from './scripts/vite-frame-scripts.mjs';
import { resolve, dirname } from 'node:path';
import tailwindcss from 'tailwindcss';
import autoprefixer from 'autoprefixer';
import { readFileSync } from 'node:fs';
import tailwindConfig from './tailwind.config.js';
import { hoverNeedsAPointer } from './postcss.config.js';
import { MOBILE_TAILWIND_CONTENT } from './src/mobile/tailwindContent.js';

const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));

// The desktop components the phone renders (src/components/settings/views, src/components/ui) are
// drawn for Tailwind's preflight. The phone app's own CSS is not, so preflight (tailwind-base.css,
// and only that file) is scoped to elements inside `.mv-shared-ui` (the settings shell).
// `:where()` adds no specificity, so each rule weighs what it did on desktop.
const SCOPE = '.mv-shared-ui';
function scopeSelector(selector) {
  const s = selector.trim();
  if (s === 'html' || s === ':host' || s === 'body') return `:where(${SCOPE})`;
  const at = s.indexOf('::');
  const subject = (at < 0 ? s : s.slice(0, at)) || '*';
  const pseudo = at < 0 ? '' : s.slice(at);
  return `:where(${SCOPE}) ${subject}${pseudo}`;
}
function scopePreflight() {
  return {
    postcssPlugin: 'mv-scope-preflight',
    OnceExit(root) {
      if (!root.source?.input?.file?.endsWith('tailwind-base.css')) return;
      root.walkRules((rule) => {
        if (rule.parent?.type === 'atrule' && /keyframes$/i.test(rule.parent.name)) return;
        rule.selectors = rule.selectors.map(scopeSelector);
      });
    },
  };
}
scopePreflight.postcss = true;

// "Text size" sets the root font size on the phone (src/preview/phone.js): the phone has no window
// zoom to scale the px sizes the shared components carry, so the phone's build gives them in rem.
// At 100% (16px) every size is what it was.
function textInRem() {
  return {
    postcssPlugin: 'mv-text-in-rem',
    OnceExit(root) {
      root.walkDecls(/^(font-size|line-height)$/, (decl) => {
        if (/(^|,)\s*(html|:root)\s*(,|$)/.test(decl.parent.selector || '')) return;
        decl.value = decl.value.replace(/(\d*\.?\d+)px/g, (_, px) => `${px / 16}rem`);
      });
    },
  };
}
textInRem.postcss = true;

// The mobile shell's frontend (src-tauri-mobile). Mirrors vite.config.js with the mobile entry
// and its own output dir, so a mobile build never touches the desktop `dist`.
export const deviceConfig = defineConfig({
  plugins: [react(), frameScripts(), {
    name: 'device-probe-entry',
    transformIndexHtml: {
      order: 'pre',
      handler: html => html.replace('/src/preview/phone.js', '/src/mobile/main.jsx'),
    },
  }],
  css: {
    postcss: {
      plugins: [
        // Only what the phone renders (src/mobile/tailwindContent.js), not desktop's whole src/.
        // hover: only where the pointer can hover: iOS keeps :hover on the last thing tapped, so
        // a Button's hover fill would stick after a tap. The stylesheets' own :hover rules get the
        // same from hoverNeedsAPointer.
        tailwindcss({ ...tailwindConfig, content: [...MOBILE_TAILWIND_CONTENT], future: { ...tailwindConfig.future, hoverOnlyWhenSupported: true } }),
        scopePreflight(),
        autoprefixer(),
        hoverNeedsAPointer(),
      ],
    },
  },
  // A build constant: '1' only in perf-gate builds (scripts/mobile-run.sh sets MV_PERF_GATE=1 for
  // --features perf-gate). App.jsx loads the scripted viewer probe behind it, so a shipping bundle
  // does not contain the probe at all.
  // `MV_APP_VERSION`: package.json's version, shown in Settings > About.
  define: {
    'import.meta.env.MV_APP_VERSION': JSON.stringify(version),
    'import.meta.env.MV_PERF_GATE': JSON.stringify(process.env.MV_PERF_GATE === '1' ? '1' : '0'),
  },
  root: '.',
  worker: {
    format: 'es'
  },
  build: {
    outDir: 'dist-mobile',
    // Same reason as vite.config.js: the CSP has `font-src 'self'`, so fonts ship as files.
    assetsInlineLimit: file => (/\.(woff2?|ttf|otf|eot)$/i.test(file) ? false : undefined),
    rollupOptions: {
      input: 'mobile.html'
    }
  },
  server: {
    port: 5174,
    open: '/mobile.html'
  }
});

// The production shell keeps mobile.html and its own Rust engine and storage.
const ports = new Map([
  ['stores/safeStorage', 'storage'],
  ['services/transport', 'transport'],
  ['services/daemonClient', 'transport'],
  ['hooks/app/useStartupLoad', 'startup'],
  ['hooks/usePipelineCoordinator', 'startup'],
  ['hooks/useEmailScheduler', 'startup'],
  ['hooks/useSearchIndexConfig', 'startup'],
].map(([source, target]) => [resolve('src', source), resolve('src/preview', target + '.js')]));

const SHELL_BRIDGE = resolve('src/preview/shell.js');

export const phoneConfig = defineConfig({
  ...desktop,
  server: deviceConfig.server,
  build: deviceConfig.build,
  define: { ...deviceConfig.define, 'import.meta.env.ARIA_PHONE': 'true' },
  css: { postcss: { plugins: [
    tailwindcss({ ...tailwindConfig, future: { ...tailwindConfig.future, hoverOnlyWhenSupported: true } }),
    textInRem(),
    autoprefixer(),
    hoverNeedsAPointer(),
  ] } },
  plugins: [
    ...desktop.plugins,
    {
      name: 'native-ports',
      enforce: 'pre',
      resolveId(source, importer) {
        // Desktop code's shell commands go through the phone's shell bridge (preview/shell.js),
        // which itself imports the real module.
        if (source === '@tauri-apps/api/core' && importer?.startsWith(resolve('src')) && importer !== SHELL_BRIDGE) return SHELL_BRIDGE;
        if (source === '@tauri-apps/plugin-shell' && importer?.startsWith(resolve('src'))) return SHELL_BRIDGE;
        if (!importer || !source.startsWith('.')) return;
        return ports.get(resolve(dirname(importer), source.replace(/\.js$/, '')));
      },
    },
  ],
});

export default process.env.MV_PERF_GATE === '1' ? deviceConfig : phoneConfig;
