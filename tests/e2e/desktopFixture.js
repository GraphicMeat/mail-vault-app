// Playwright injects this IPC stub before the unmodified desktop entry starts.
// This file must never be imported from a production entry.
import { demoBackend } from '../../src/demo/runtime.js';
import * as fs from '../../src/demo/tauri-fs.js';
import * as path from '../../src/demo/tauri-path.js';

let callback = 0;
async function invoke(command, args = {}) {
  if (command === 'plugin:event|listen') return ++callback;
  if (command.startsWith('plugin:event|')) return;
  if (command === 'plugin:fs|exists') return fs.exists(args.path);
  if (command === 'plugin:fs|read_text_file')
    return [...new TextEncoder().encode(await fs.readTextFile(args.path))];
  if (command === 'plugin:fs|read_dir') return fs.readDir(args.path);
  if (command === 'plugin:fs|mkdir') return;
  if (command === 'plugin:path|join') return path.join(...args.paths);
  if (command === 'plugin:path|resolve_directory') return '/demo/app-data';
  if (command === 'plugin:app|version') return '2.28.0';
  if (command === 'plugin:window|is_focused') return true;
  if (command.startsWith('plugin:window|')) return;
  return demoBackend.invoke(command, args);
}
window.__TAURI_INTERNALS__ = {
  invoke,
  metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
  transformCallback: () => ++callback,
  unregisterCallback() {},
  convertFileSrc: (s) => s,
};
window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
window.__TAURI__ = { core: { invoke }, invoke };
