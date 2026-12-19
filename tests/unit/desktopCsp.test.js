import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// The desktop page runs no inline script, like the phone: an injected <script> or `on…=` handler
// in the app's own document never runs. The reader frame's scripts are files under frame/
// (utils/frameScriptTag.js), and every app window loads app.html.
const conf = JSON.parse(readFileSync(resolve('src-tauri/tauri.conf.json'), 'utf8'));
const directive = (csp, name) => csp.split(';').map((d) => d.trim().split(/\s+/)).find(([n]) => n === name)?.slice(1) ?? [];

describe('desktop app CSP', () => {
  it('allows scripts from the app only, no inline', () => {
    expect(directive(conf.app.security.csp, 'script-src')).toEqual(["'self'", "'wasm-unsafe-eval'"]);
  });

  it('app.html carries no inline script and no inline event handler', () => {
    const html = readFileSync(resolve('app.html'), 'utf8');
    const inline = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)].filter(([, attrs, body]) => !/\bsrc=/.test(attrs) && body.trim());
    expect(inline.map(([tag]) => tag.slice(0, 60))).toEqual([]);
    expect(html.match(/\son[a-z]+\s*=/gi)).toBeNull();
  });
});
