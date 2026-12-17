// The mounted installer volume carries MailVault's (blue) app icon, not the generic disk.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

describe('installer DMG', () => {
  it('sets the volume icon from the app icon bundle', () => {
    const script = readFileSync(new URL('../../scripts/build-developer-id.sh', import.meta.url), 'utf8');
    expect(script).toMatch(/--volicon "\$PROJECT_DIR\/src-tauri\/icons\/icon\.icns"/);
  });
});
