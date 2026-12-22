import { expect, it } from 'vitest';
import { resolve } from 'node:path';
import { phoneConfig } from '../../../vite.mobile.config.js';

// The phone build points desktop code's `@tauri-apps/api/core` at the shell bridge, so a command
// desktop code invokes through the module (AppIconSettings' set_app_icon, ...) is answered there
// too. The bridge itself, and the Tauri packages' own imports, keep the real module.
const ports = phoneConfig.plugins.flat().find(p => p?.name === 'native-ports');
const bridge = resolve('src/preview/shell.js');

it('desktop code reaches the shell bridge; the bridge and node_modules reach the real module', () => {
  expect(ports.resolveId('@tauri-apps/api/core', resolve('src/utils/appIcon.js'))).toBe(bridge);
  expect(ports.resolveId('@tauri-apps/api/core', bridge)).toBeUndefined();
  expect(ports.resolveId('@tauri-apps/api/core', resolve('node_modules/@tauri-apps/api/event.js'))).toBeUndefined();
});

it('a link desktop code opens goes to the bridge: the phone shell has no shell plugin', () => {
  expect(ports.resolveId('@tauri-apps/plugin-shell', resolve('src/utils/emailLinkActivation.js'))).toBe(bridge);
});
