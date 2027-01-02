import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Node 25+ exposes a storage getter without a backing file. Let jsdom own
    // storage in each isolated worker, as it does under the CI version of Node.
    ...(Number(process.versions.node.split('.')[0]) >= 25 ? { execArgv: ['--no-experimental-webstorage'] } : {}),
    testTimeout: 60000,
    hookTimeout: 60000,
    setupFiles: ['./vitest.setup.js'],
    // Straight to the terminal. Vitest passes each line on without waiting for the answer, and on a
    // busy machine a file that closed first failed a run in which every test had passed.
    disableConsoleIntercept: true,
    // tests/integration/** drives the mock IMAP server through imapflow —
    // hermetic but needs a cargo build, so it runs as its own tier:
    // `npm run test:integration`.
    // The frozen backup capture generator imports its original coordinator.
    // Run only from its documented capture commit; ordinary tests verify bytes.
    // Other checkouts and archived source snapshots are not active tests.
    exclude: ['src-core/tests/fixtures/gen/backup-schedule-cases.test.js', 'tests/e2e/**', 'tests/integration/**', 'docs/archive/**', 'blood/**', '**/node_modules/**', '**/.claude/**', '**/.worktrees/**'],
    environmentMatchGlobs: [
      ['src/components/**', 'jsdom'],
    ],
  },
});
