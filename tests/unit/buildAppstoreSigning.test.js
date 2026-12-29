/**
 * A standalone binary signed with app-sandbox and WITHOUT inherit aborts in
 * libsystem_secinit before main(). The MAS build must give the daemon exactly
 * app-sandbox + inherit, and never re-sign it with the app's entitlements via --deep.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

const script = readFileSync('scripts/build-appstore.sh', 'utf8');
const plist = readFileSync('src-daemon/entitlements-appstore.plist', 'utf8');

describe('MAS daemon signing', () => {
  it('the daemon plist holds exactly app-sandbox and inherit, both true', () => {
    const keys = [...plist.matchAll(/<key>([^<]+)<\/key>\s*<true\/>/g)].map((m) => m[1]).sort();
    expect(keys).toEqual(['com.apple.security.app-sandbox', 'com.apple.security.inherit']);
    expect([...plist.matchAll(/<key>/g)].length).toBe(2);
  });

  it('signs the daemon with its own plist, not the app entitlements', () => {
    const block = script.slice(script.indexOf('DAEMON_PATH='), script.indexOf('# Sign any frameworks'));
    expect(block).toContain('src-daemon/entitlements-appstore.plist');
    expect(block).not.toContain('"$ENTITLEMENTS"');
  });

  it('never signs with --deep', () => {
    expect(script).not.toMatch(/codesign[^\n]*--deep/);
  });

  it('fails the build when the signed daemon lacks inherit', () => {
    expect(script).toMatch(/codesign -d --entitlements - "\$DAEMON_PATH"[^\n]*\n?[^\n]*com\.apple\.security\.inherit/);
    expect(script).toMatch(/inherit[\s\S]{0,200}exit 1/);
  });

  // Tauri's CLI refuses cargo's own flags: they go after `--`.
  it('hands --no-default-features to cargo, not to tauri', () => {
    const build = script.slice(script.indexOf('npx tauri build')).split('\n\n')[0];
    expect(build).toMatch(/ -- --no-default-features$/);
    expect(build.match(/--no-default-features/g)).toHaveLength(1);
  });

  it('answers the encryption question before the app is signed', () => {
    const at = script.indexOf('ITSAppUsesNonExemptEncryption bool false');
    expect(at).toBeGreaterThan(0);
    expect(at).toBeLessThan(script.indexOf('Signing main app bundle'));
  });

  // Apple's upload refuses both (error 90285).
  it('asks for no entitlement macOS does not know', () => {
    const keys = [...readFileSync('src-tauri/entitlements-appstore.plist', 'utf8').matchAll(/<key>([^<]+)<\/key>/g)].map((m) => m[1]);
    expect(keys).toContain('com.apple.security.app-sandbox');
    expect(keys).not.toContain('com.apple.security.usernotifications.alerts');
    expect(keys).not.toContain('com.apple.security.keychain-access-groups');
  });
});
