// @vitest-environment node
// What the phone app (src/preview/phone.js) reaches natively: only RPC methods and events the
// mobile engine has, and commands the mobile shell has. Desktop daemon calls and commands go through
// the bridge, which has its own test (src/preview/__tests__/bridgeCoverage.test.js).
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { analyzeSeam } from '../seam.js';

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const read = (p) => readFileSync(here(p), 'utf8');
const METHODS = JSON.parse(read('../../../src-mobile-engine/methods.json'));
const EVENTS = JSON.parse(read('../../../src-mobile-engine/events.json'));
const SHELL = read('../../../src-tauri-mobile/src/lib.rs').match(/generate_handler!\[([^\]]*)\]/)[1].match(/\bmobile_\w+/g);
// The camera: the official barcode scanner plugin's own commands (scanner.js), and nothing else of it.
const SCANNER = ['cancel', 'check_permissions', 'open_app_settings', 'request_permissions', 'scan'].map((c) => `plugin:barcode-scanner|${c}`);
// The haptics plugin's feedback commands (haptics.js), and not its raw vibrate.
const HAPTICS = ['impact', 'notification', 'selection'].map((c) => `plugin:haptics|${c}_feedback`);

let phone;
const seam = () => (phone ??= analyzeSeam(here('../../preview/phone.js')));
const mobile = (names) => names.filter((n) => n.startsWith('mobile.'));

describe('mobile seam', () => {
  it('every_engine_method_named_exists', async () => {
    const methods = mobile((await seam()).rpcMethods);
    expect(methods.length).toBeGreaterThan(0);
    expect(methods.filter((m) => !METHODS.includes(m))).toEqual([]);
  });

  it('every_engine_event_listened_to_is_emitted', async () => {
    const events = mobile((await seam()).listens);
    expect(events.length).toBeGreaterThan(0);
    expect(events.filter((n) => !EVENTS.includes(n))).toEqual([]);
  });

  it('every_shell_command_named_exists', async () => {
    const commands = (await seam()).invokes.filter((c) => c.startsWith('mobile_'));
    expect(commands).toContain('mobile_log');
    expect(commands.filter((c) => !SHELL.includes(c))).toEqual([]);
  });

  it('the_camera_and_the_haptics_are_reached_through_their_own_commands_only', async () => {
    const { invokes } = await seam();
    expect(invokes.filter((c) => c.startsWith('plugin:barcode-scanner'))).toEqual(SCANNER);
    expect(invokes.filter((c) => c.startsWith('plugin:haptics'))).toEqual(HAPTICS);
  });

  it('the_scan_sees_events_dynamic_calls_and_aliases', async () => {
    const events = await analyzeSeam(here('./fixtures/listenEvents.js'));
    expect(events.listens).toEqual(['mobile.nope', 'mobile.sync.state']);
    const dynamic = await analyzeSeam(here('./fixtures/dynamicCall.js'));
    expect(dynamic.dynamicCalls.length).toBeGreaterThan(0);
    const { dynamicCalls } = await analyzeSeam(here('./fixtures/aliasedCall.js'));
    for (const name of [/daemonCall/, /invoke/, /listen/]) expect(dynamicCalls.join('\n')).toMatch(name);
    expect(dynamicCalls.length).toBeGreaterThanOrEqual(4);
  });
});
