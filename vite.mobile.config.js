import { defineConfig } from 'vite';
import desktop from './vite.config.js';
import { resolve, dirname } from 'node:path';
import tailwindcss from 'tailwindcss';
import autoprefixer from 'autoprefixer';
import { readFileSync } from 'node:fs';
import tailwindConfig from './tailwind.config.js';
import { hoverNeedsAPointer } from './postcss.config.js';

const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));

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

// The mobile shell's frontend (src-tauri-mobile): the desktop UI over the shell's own Rust engine and
// storage, with its own entry and output dir, so a mobile build never touches the desktop `dist`.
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
  server: { port: 5174, open: '/mobile.html' },
  build: {
    outDir: 'dist-mobile',
    // Same reason as vite.config.js: the CSP has `font-src 'self'`, so fonts ship as files.
    assetsInlineLimit: file => (/\.(woff2?|ttf|otf|eot)$/i.test(file) ? false : undefined),
    rollupOptions: { input: 'mobile.html' },
  },
  // `MV_APP_VERSION`: package.json's version, shown in Settings > About.
  // `MV_PERF_GATE`: '1' only in perf-gate builds (scripts/mobile-run.sh sets it for --features
  // perf-gate). phone.js loads the device hooks behind it, so a shipping bundle has none of them.
  define: {
    'import.meta.env.MV_APP_VERSION': JSON.stringify(version),
    'import.meta.env.MV_PERF_GATE': JSON.stringify(process.env.MV_PERF_GATE === '1' ? '1' : '0'),
    'import.meta.env.ARIA_PHONE': 'true',
  },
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

export default phoneConfig;
