// src/ -> dist/editor.html: one file, its script pinned by hash in the policy.
import * as esbuild from 'esbuild';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const path = file => fileURLToPath(new URL(file, import.meta.url));

export async function build() {
  const { outputFiles } = await esbuild.build({
    entryPoints: [path('src/page.js')],
    bundle: true, write: false, minify: true, format: 'iife', target: 'safari16', logLevel: 'warning',
    // editorLinks.openLink imports it; the page never calls that, so it is shaken out.
    external: ['@tauri-apps/plugin-shell'],
  });
  const script = outputFiles[0].text;
  if (/<\/script|<!--|@tauri-apps/i.test(script)) throw new Error('the script cannot be inlined as it is');
  const hash = createHash('sha256').update(script).digest('base64');
  const policy = `default-src 'none'; script-src 'sha256-${hash}'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'`;
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
${readFileSync(path('src/page.css'), 'utf8')}</style>
</head>
<body>
<div id="page"></div>
<script>${script}</script>
</body>
</html>
`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) writeFileSync(path('dist/editor.html'), await build());
