// The Gmail view conf: one Gmail-shaped mock account (tests/e2e/gmailViewFixture.js),
// a label model on the mock server and an All Mail too big to cache on open,
// for the delete-from-a-view specs. Runs on the Mac mini:
// `wdio run wdio.gmail.conf.js`.
import { config as base, configureMockAccounts } from './wdio.conf.js';
import { GMAIL_ACCOUNT_ID, GMAIL_EMAIL, gmailScenario } from './tests/e2e/gmailViewFixture.js';

// A loopback mock is never Google by its host: the debug daemon treats this
// account as Gmail (label twins share flags and deletes), as it would
// imap.gmail.com.
process.env.MAILVAULT_TEST_GMAIL_ACCOUNTS = GMAIL_ACCOUNT_ID;

configureMockAccounts([{ id: GMAIL_ACCOUNT_ID, email: GMAIL_EMAIL, inbox: 8, scenario: gmailScenario() }]);

const SPECS = ['./tests/e2e/connected-view-gmail-*.test.js'];

export const config = {
  ...base,
  exclude: [],
  specs: SPECS,
  suites: { gmail: SPECS },
  mochaOpts: { ...base.mochaOpts, timeout: 600000 },
};
