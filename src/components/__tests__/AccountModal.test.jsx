// @vitest-environment jsdom

// Track B (B2): after a Google sign-in returns, the add used to sit waiting
// for a second click on "Add Account" — exchangeOAuth2Code resolving only
// filled the form, nothing submitted it. These specs drive the real
// handleOAuth2SignIn flow and check the add finishes on its own, and that a
// signed-in address that doesn't match what the user typed is caught before
// anything is saved (Q3: Google's id_token `email` claim vs the typed
// address). The daemon compares them (`oauth2_exchange` with `expectEmail`
// answers `emailMatches`); these specs hand the modal its answer.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/react';

vi.mock('lucide-react', () => {
  const icon = (name) => (props) => React.createElement('span', { 'data-icon': name, ...props });
  return new Proxy({}, {
    get: (_t, name) => (typeof name === 'symbol' || name === 'then' ? undefined : icon(String(name))),
    has: () => true,
  });
});

vi.mock('framer-motion', () => ({
  motion: new Proxy({}, {
    get: () => React.forwardRef(({ children, ...props }, ref) =>
      React.createElement('div', { ...props, ref }, children)),
  }),
  AnimatePresence: ({ children }) => children,
}));

// useT() (AccountModal, and ui/Dialog underneath it) subscribes to this for
// locale-change re-renders — a fixed epoch is all a render test needs.
const { setSendAsAddress, addAlias } = vi.hoisted(() => ({ setSendAsAddress: vi.fn(), addAlias: vi.fn() }));
vi.mock('../../stores/settingsStore', () => {
  const hook = (selector) => selector({ localeEpoch: 0 });
  hook.getState = () => ({ setSendAsAddress });
  return { useSettingsStore: hook };
});
vi.mock('../../services/aliases', () => ({ addAlias: (...a) => addAlias(...a) }));

const nativeBoundary=vi.hoisted(()=>({accounts:[],calls:[],reply:null}));
vi.mock('../../services/db',async()=>await import('../../services/db/accounts.js'));
vi.mock('../../services/transport.js',()=>({send:async(method,params)=>{
  nativeBoundary.calls.push([method,params]);if(method==='get_app_data_dir')return '/synthetic';
  if(method==='accounts.add')return nativeBoundary.reply || {ok:false,stage:'probe',error:'errors.conn.couldReachMailServerCheck',errorCode:'blocked_or_timeout',host:'mail.example.test',port:993};
  throw new Error('unexpected native boundary');
}}));
vi.mock('../../stores/mailStore',()=>({useMailStore:{getState:()=>({accounts:nativeBoundary.accounts}),setState:fn=>{nativeBoundary.accounts=fn({accounts:nativeBoundary.accounts}).accounts;}}}));

const mockAddAccount = vi.fn();
let nativeSignIn;
vi.mock('../../stores/accountStore', () => ({
  useAccountStore: () => ({ nativeSignIn, addAccount: (...a) => mockAddAccount(...a) }),
}));

const mockGetOAuth2AuthUrl = vi.fn();
const mockExchangeOAuth2Code = vi.fn();
const mockIsPersonalMicrosoftAccount = vi.fn(async () => false);
const mockGetGoogleClients = vi.fn(async () => ({ mailvault: false, default: 'thunderbird' }));
vi.mock('../../services/api', () => ({
  getOAuth2AuthUrl: (...a) => mockGetOAuth2AuthUrl(...a),
  getGoogleClients: (...a) => mockGetGoogleClients(...a),
  isPersonalMicrosoftAccount: (...a) => mockIsPersonalMicrosoftAccount(...a),
  exchangeOAuth2Code: (...a) => mockExchangeOAuth2Code(...a),
  testConnection: vi.fn(),
  resolveEmailSettings: vi.fn(),
}));

vi.mock('../../services/graphConfig', () => ({
  isPersonalMicrosoftEmail: vi.fn().mockReturnValue(false),
}));

const { AccountModal } = await import('../AccountModal');
const { t } = await import('../../i18n');

const TYPED_EMAIL = 'user@gmail.com';

// The modal asks the daemon which Google apps this build offers as soon as
// Gmail is picked, and re-renders when the answer lands. The framer-motion mock
// above makes a new component type per access, so a re-render replaces every
// node in the dialog: let the answer land before holding on to an input.
async function openGmailStep2(typed = TYPED_EMAIL) {
  render(<AccountModal onClose={vi.fn()} onSuccess={vi.fn()} />);
  fireEvent.click(screen.getByText('Gmail'));
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  const emailInput = await screen.findByLabelText('Email Address *');
  fireEvent.change(emailInput, { target: { name: 'email', value: typed } });
  return emailInput;
}

describe('AccountModal — OAuth callback finishes the add', () => {
  beforeEach(() => {
    mockAddAccount.mockReset();
    mockGetOAuth2AuthUrl.mockReset().mockResolvedValue({ authUrl: 'https://accounts.google.com/o/oauth2/v2/auth?x=1', state: 'state-1' });
    mockExchangeOAuth2Code.mockReset();
    vi.spyOn(window, 'open').mockImplementation(() => {});
  });

  afterEach(() => {
    nativeSignIn = undefined;
    cleanup();
    vi.restoreAllMocks();
  });

  it('lets the phone engine finish sign-in without a duplicate account or desktop token exchange', async () => {
    nativeSignIn = vi.fn().mockResolvedValue({ ok: true });
    await openGmailStep2();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /Sign in with Google/i })));
    expect(nativeSignIn).toHaveBeenCalledWith('google', TYPED_EMAIL);
    expect(mockGetOAuth2AuthUrl).not.toHaveBeenCalled();
    expect(mockExchangeOAuth2Code).not.toHaveBeenCalled();
    expect(mockAddAccount).not.toHaveBeenCalled();
  });

  it('adds the account with no extra click once the sign-in resolves, carrying the typed email', async () => {
    mockExchangeOAuth2Code.mockResolvedValue({
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresAt: 1234567890,
      email: TYPED_EMAIL, // Google's id_token claim, matches what was typed
      emailMatches: true,
      clientId: 'own.apps.googleusercontent.com', // the OAuth client that issued the tokens
    });
    mockAddAccount.mockResolvedValue({ id: 'acct-1', email: TYPED_EMAIL });

    await openGmailStep2();

    fireEvent.click(screen.getByRole('button', { name: /Sign in with Google/i }));

    // Nothing else is clicked from here — addAccount firing, and the
    // "Connected!" success state appearing, is entirely the callback's doing.
    await waitFor(() => expect(mockAddAccount).toHaveBeenCalledTimes(1));
    expect(await screen.findByText('Connected!')).toBeTruthy();
    // The daemon is told what was typed, to compare the sign-in against.
    expect(mockExchangeOAuth2Code.mock.calls[0][1]).toBe(TYPED_EMAIL);

    const submitted = mockAddAccount.mock.calls[0][0];
    expect(submitted.email).toBe(TYPED_EMAIL);
    expect(submitted.authType).toBe('oauth2');
    expect(submitted.oauth2AccessToken).toBe('access-token');
    // Saved with the refresh token, so a later refresh goes out as this client.
    expect(submitted.oauth2RefreshToken).toBe('refresh-token');
    expect(submitted.oauth2ClientId).toBe('own.apps.googleusercontent.com');
  });

  it('blocks the add when the signed-in account does not match the typed address', async () => {
    mockExchangeOAuth2Code.mockResolvedValue({
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresAt: 1234567890,
      email: 'someone-else@gmail.com',
      emailMatches: false,
    });

    await openGmailStep2();

    fireEvent.click(screen.getByRole('button', { name: /Sign in with Google/i }));

    await screen.findByText(/You typed user@gmail\.com, but signed in as someone-else@gmail\.com/);
    expect(mockAddAccount).not.toHaveBeenCalled();

    // No tokens were kept under the typed address, so the fallback "Add
    // Account" button must not be usable as-is — oauthConnected never
    // flipped true.
    const submitButton = screen.getByRole('button', { name: /Add Account/i });
    expect(submitButton.disabled).toBe(true);
  });

  // Google keeps the OLD address as the id_token claim after a Gmail address
  // change. When the daemon cannot tell an alias from another account (the
  // send-as lookup was refused), the user sees both addresses and decides.
  it('asks before adding a changed Gmail address the daemon could not verify, then adds it as typed', async () => {
    mockExchangeOAuth2Code.mockResolvedValue({
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresAt: 1234567890,
      email: 'oldname@gmail.com',
      emailMatches: false,
      emailMaybeAlias: true,
      clientId: 'own.apps.googleusercontent.com',
    });
    mockAddAccount.mockResolvedValue({ id: 'acct-4', email: 'newname@gmail.com' });

    await openGmailStep2('newname@gmail.com');
    fireEvent.click(screen.getByRole('button', { name: /Sign in with Google/i }));

    const proceed = await screen.findByRole('button', { name: /Continue as newname@gmail\.com/ });
    expect(screen.getByText(/oldname@gmail\.com/)).toBeTruthy();
    expect(mockAddAccount).not.toHaveBeenCalled();

    fireEvent.click(proceed);
    await waitFor(() => expect(mockAddAccount).toHaveBeenCalledTimes(1));
    const submitted = mockAddAccount.mock.calls[0][0];
    expect(submitted.email).toBe('newname@gmail.com');
    expect(submitted.oauth2RefreshToken).toBe('refresh-token');
  });

  it('offers no way past a mismatch the daemon calls definite', async () => {
    mockExchangeOAuth2Code.mockResolvedValue({
      accessToken: 'access-token',
      email: 'oldname@gmail.com',
      emailMatches: false,
    });
    await openGmailStep2('newname@gmail.com');
    fireEvent.click(screen.getByRole('button', { name: /Sign in with Google/i }));
    await screen.findByText(/You typed newname@gmail\.com, but signed in as oldname@gmail\.com/);
    expect(screen.queryByRole('button', { name: /Continue as/ })).toBeNull();
    expect(mockAddAccount).not.toHaveBeenCalled();
  });

  // Fix round 1 (task-B2-review.md, Important): Google's id_token claim is
  // always the canonical, dot-free address — a user who typed dots into a
  // real Gmail address must not be told it's the wrong account.
  it('accepts a Gmail sign-in whose claim differs from the typed address only by dots', async () => {
    const dottedTyped = 'us.er@gmail.com';
    mockExchangeOAuth2Code.mockResolvedValue({
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresAt: 1234567890,
      email: 'user@gmail.com', // Google's canonical (dot-free) claim
      emailMatches: true, // the daemon's identity comparison
    });
    mockAddAccount.mockResolvedValue({ id: 'acct-3', email: dottedTyped });

    await openGmailStep2(dottedTyped);

    fireEvent.click(screen.getByRole('button', { name: /Sign in with Google/i }));

    await waitFor(() => expect(mockAddAccount).toHaveBeenCalledTimes(1));
    expect(mockAddAccount.mock.calls[0][0].email).toBe(dottedTyped);
  });

  it('skips the claim check when the provider returns no email claim (Microsoft today)', async () => {
    mockExchangeOAuth2Code.mockResolvedValue({
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresAt: 1234567890,
      // no `email` field at all
    });
    mockAddAccount.mockResolvedValue({ id: 'acct-2', email: TYPED_EMAIL });

    render(<AccountModal onClose={vi.fn()} onSuccess={vi.fn()} />);
    fireEvent.click(screen.getByText('Outlook / Microsoft 365'));
    const emailInput = await screen.findByLabelText('Email Address *');
    fireEvent.change(emailInput, { target: { name: 'email', value: TYPED_EMAIL } });

    fireEvent.click(screen.getByRole('button', { name: /Sign in with Microsoft/i }));

    await waitFor(() => expect(mockAddAccount).toHaveBeenCalledTimes(1));
  });
});

// Outlook.com and Hotmail work over IMAP with OAuth, which gives a better
// experience than Graph, so IMAP is the default for every Microsoft account.
// A personal account signed in under its own domain (an alias of an Outlook.com
// account) is no exception, and no lookup of whether Microsoft calls it
// personal is made any more: the address picks nothing.
describe('AccountModal: a Microsoft account under its own domain', () => {
  const CUSTOM = 'butcher@graphicmeat.example';
  const SIGNED_IN = { accessToken: 'access-token', refreshToken: 'refresh-token', expiresAt: 1234567890 };

  beforeEach(() => {
    mockAddAccount.mockReset().mockResolvedValue({ id: 'acct-3', email: CUSTOM });
    mockGetOAuth2AuthUrl.mockReset().mockResolvedValue({ authUrl: 'https://login.microsoftonline.com/x', state: 'state-1' });
    mockExchangeOAuth2Code.mockReset().mockResolvedValue(SIGNED_IN);
    mockIsPersonalMicrosoftAccount.mockReset();
    vi.spyOn(window, 'open').mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  async function signInWithMicrosoft() {
    render(<AccountModal onClose={vi.fn()} onSuccess={vi.fn()} />);
    fireEvent.click(screen.getByText('Outlook / Microsoft 365'));
    const emailInput = await screen.findByLabelText('Email Address *');
    fireEvent.change(emailInput, { target: { name: 'email', value: CUSTOM } });
    fireEvent.click(screen.getByRole('button', { name: /Sign in with Microsoft/i }));
    await waitFor(() => expect(mockAddAccount).toHaveBeenCalledTimes(1));
  }

  it('is added over IMAP even when Microsoft would call the domain personal, without asking', async () => {
    mockIsPersonalMicrosoftAccount.mockResolvedValue(true);
    await signInWithMicrosoft();
    expect(mockIsPersonalMicrosoftAccount).not.toHaveBeenCalled();
    expect(mockGetOAuth2AuthUrl.mock.calls[0][4]).toBe(false);
    expect(mockAddAccount.mock.calls[0][0].oauth2Transport).toBe('imap');
  });
});

// A pass says what it reached, under the form, in the moment before the modal
// closes: the server, how many messages the Inbox holds and the address mail
// will leave as. It never holds the flow up: onSuccess still fires on time.
describe('AccountModal: what the connection test reached', () => {
  const SIGNED_IN = { accessToken: 'access-token', refreshToken: 'refresh-token', expiresAt: 1234567890, email: TYPED_EMAIL };

  beforeEach(() => {
    mockAddAccount.mockReset();
    mockGetOAuth2AuthUrl.mockReset().mockResolvedValue({ authUrl: 'https://accounts.google.com/o/oauth2/v2/auth?x=1', state: 'state-1' });
    mockExchangeOAuth2Code.mockReset().mockResolvedValue(SIGNED_IN);
    vi.spyOn(window, 'open').mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  async function addWith(connectionCheck) {
    mockAddAccount.mockResolvedValue({ id: 'acct-9', email: TYPED_EMAIL, connectionCheck });
    await openGmailStep2();
    fireEvent.click(screen.getByRole('button', { name: /Sign in with Google/i }));
    await waitFor(() => expect(mockAddAccount).toHaveBeenCalledTimes(1));
    await screen.findByText('Connected!');
  }

  it('names the server, the Inbox count (grouped) and the send-as address', async () => {
    await addWith({ host: 'imap.gmail.com', messageCount: 1204, fromAddress: 'alias@example.test' });
    expect(screen.getByText(
      'Connected to imap.gmail.com. 1,204 messages in your Inbox. Mail will be sent as alias@example.test.'
    )).toBeTruthy();
  });

  it('says "message" for one', async () => {
    await addWith({ host: 'imap.gmail.com', messageCount: 1, fromAddress: TYPED_EMAIL });
    expect(screen.getByText(`Connected to imap.gmail.com. 1 message in your Inbox. Mail will be sent as ${TYPED_EMAIL}.`)).toBeTruthy();
  });

  it('leaves the count out when the test could not read it', async () => {
    await addWith({ host: 'imap.gmail.com', messageCount: null, fromAddress: TYPED_EMAIL });
    expect(screen.getByText(`Connected to imap.gmail.com. Mail will be sent as ${TYPED_EMAIL}.`)).toBeTruthy();
    expect(screen.queryByText(/in your Inbox/)).toBeNull();
  });

  it('shows no summary when the test reported none (Outlook through Graph)', async () => {
    await addWith(null);
    expect(screen.queryByText(/Connected to /)).toBeNull();
  });
});

// CASA 4.1.4 / 6.2.1: a failed add shows catalog text only. The backend's own
// words (TLS library state, a token endpoint's reply) stay out of the dialog.
describe('AccountModal: a failure shows no raw backend text', () => {
  const SIGNED_IN = { accessToken: 'access-token', refreshToken: 'refresh-token', expiresAt: 1234567890, email: TYPED_EMAIL };

  beforeEach(() => {
    mockAddAccount.mockReset();
    mockGetOAuth2AuthUrl.mockReset().mockResolvedValue({ authUrl: 'https://accounts.google.com/o/oauth2/v2/auth?x=1', state: 'state-1' });
    mockExchangeOAuth2Code.mockReset().mockResolvedValue(SIGNED_IN);
    vi.spyOn(window, 'open').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('a TLS failure reads as the certificate message, without the library detail', async () => {
    mockAddAccount.mockRejectedValue(Object.assign(
      new Error('TLS handshake with imap.gmail.com failed: invalid peer certificate: UnknownIssuer'),
      { errorCode: 'tls', host: 'imap.gmail.com', port: 993 },
    ));
    await openGmailStep2();
    fireEvent.click(screen.getByRole('button', { name: /Sign in with Google/i }));
    expect(await screen.findByText(t('errors.conn.serverSSecurityCertificateCould'), { exact: false })).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/UnknownIssuer|TLS handshake|invalid peer/);
  });

  it('a failed sign-in shows the catalog message, not the provider reply', async () => {
    mockExchangeOAuth2Code.mockReset().mockRejectedValue(new Error('Token exchange failed: 400 {"error":"invalid_grant","error_description":"Bad Request"}'));
    await openGmailStep2();
    fireEvent.click(screen.getByRole('button', { name: /Sign in with Google/i }));
    expect(await screen.findByText(t('account.oauthSignInFailed'))).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/invalid_grant|Token exchange|Bad Request/);
    expect(mockAddAccount).not.toHaveBeenCalled();
  });
});

describe('AccountModal — privacy mode', () => {
  afterEach(() => { cleanup(); vi.restoreAllMocks(); });

  it('hides the paint of the typed address and display name (ruling R14)', async () => {
    const { usePrivacyStore } = await import('../../stores/privacyStore');
    vi.spyOn(usePrivacyStore.persist, 'hasHydrated').mockReturnValue(true);
    usePrivacyStore.setState({ enabled: true });
    try {
      const emailInput = await openGmailStep2();
      expect(emailInput.className).toContain('mv-private-input');
      expect(screen.getByLabelText('Display Name (optional)').className).toContain('mv-private-input');
    } finally {
      usePrivacyStore.setState({ enabled: false });
    }
  });
});

// Gmail signs in through Thunderbird's Google app by default. When this build
// also has MailVault's own app, the user can pick it; the pick goes to the
// daemon with the auth-URL request.
describe('AccountModal: which Google app signs in', () => {
  const SIGNED_IN = { accessToken: 'access-token', refreshToken: 'refresh-token', expiresAt: 1234567890, email: TYPED_EMAIL };

  beforeEach(() => {
    mockAddAccount.mockReset().mockResolvedValue({ id: 'acct-g', email: TYPED_EMAIL });
    mockGetOAuth2AuthUrl.mockReset().mockResolvedValue({ authUrl: 'https://accounts.google.com/o/oauth2/v2/auth?x=1', state: 'state-1' });
    mockExchangeOAuth2Code.mockReset().mockResolvedValue(SIGNED_IN);
    mockGetGoogleClients.mockReset().mockResolvedValue({ mailvault: true, default: 'thunderbird' });
    vi.spyOn(window, 'open').mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('offers the choice with Thunderbird selected and the explanation under it', async () => {
    await openGmailStep2();
    const select = await screen.findByLabelText('Sign in through');
    expect(select.value).toBe('thunderbird');
    expect(screen.getByRole('option', { name: "Thunderbird's Google app (default)" })).toBeTruthy();
    expect(screen.getByRole('option', { name: "MailVault's own Google app (in Google review)" })).toBeTruthy();
    expect(screen.getByText(/MailVault signs in to Gmail through Thunderbird's Google app for now/)).toBeTruthy();
  });

  it('passes the chosen app to the auth-URL request', async () => {
    await openGmailStep2();
    fireEvent.change(await screen.findByLabelText('Sign in through'), { target: { value: 'mailvault' } });
    fireEvent.click(screen.getByRole('button', { name: /Sign in with Google/i }));
    await waitFor(() => expect(mockGetOAuth2AuthUrl).toHaveBeenCalledTimes(1));
    const args = mockGetOAuth2AuthUrl.mock.calls[0];
    expect(args[1]).toBe('google');
    expect(args[5]).toBe('mailvault');
  });

  it('passes Thunderbird when the choice was left alone', async () => {
    await openGmailStep2();
    await screen.findByLabelText('Sign in through');
    fireEvent.click(screen.getByRole('button', { name: /Sign in with Google/i }));
    await waitFor(() => expect(mockGetOAuth2AuthUrl).toHaveBeenCalledTimes(1));
    expect(mockGetOAuth2AuthUrl.mock.calls[0][5]).toBe('thunderbird');
  });

  it('shows nothing and sends no choice when this build lacks MailVault\'s own app', async () => {
    mockGetGoogleClients.mockResolvedValue({ mailvault: false, default: 'thunderbird' });
    await openGmailStep2();
    await waitFor(() => expect(mockGetGoogleClients).toHaveBeenCalled());
    expect(screen.queryByLabelText('Sign in through')).toBeNull();
    expect(screen.queryByText(/MailVault signs in to Gmail through Thunderbird/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Sign in with Google/i }));
    await waitFor(() => expect(mockGetOAuth2AuthUrl).toHaveBeenCalledTimes(1));
    expect(mockGetOAuth2AuthUrl.mock.calls[0][5]).toBeUndefined();
  });

  it('shows nothing for Microsoft', async () => {
    render(<AccountModal onClose={vi.fn()} onSuccess={vi.fn()} />);
    fireEvent.click(screen.getByText('Outlook / Microsoft 365'));
    await screen.findByLabelText('Email Address *');
    expect(screen.queryByLabelText('Sign in through')).toBeNull();
  });

  it('says why in the catalog text when the daemon refuses the choice', async () => {
    mockGetOAuth2AuthUrl.mockRejectedValue(new Error('E_GOOGLE_OWN_CLIENT_UNAVAILABLE: This build of MailVault does not include its own Google sign-in.'));
    await openGmailStep2();
    fireEvent.change(await screen.findByLabelText('Sign in through'), { target: { value: 'mailvault' } });
    fireEvent.click(screen.getByRole('button', { name: /Sign in with Google/i }));
    expect(await screen.findByText('This build of MailVault does not include its own Google sign-in.')).toBeTruthy();
    expect(mockAddAccount).not.toHaveBeenCalled();
  });
});

describe('AccountModal native workflow classification',()=>{
  it('shows an unknown OAuth source location without naming an IMAP destination', async () => {
    nativeBoundary.accounts=[]; nativeBoundary.calls=[];
    nativeBoundary.reply={ok:false,stage:'probe',error:'errors.conn.couldReachMailServerCheck',errorCode:'blocked_or_timeout',host:null,port:null};
    mockGetOAuth2AuthUrl.mockReset().mockResolvedValue({authUrl:'https://accounts.google.com/o/oauth2/v2/auth?x=1',state:'state-1'});
    mockGetGoogleClients.mockResolvedValue({mailvault:false,default:'thunderbird'}); mockAddAccount.mockReset();
    vi.stubGlobal('crypto',{randomUUID:()=> 'synthetic-modal-id'});
    const keychain=await import('../../services/db/keychain.js'); keychain.__resetKeychainForTests();
    const {addAccount}=await import('../../services/workflows/addAccount.js'); mockAddAccount.mockImplementation(addAccount);
    mockExchangeOAuth2Code.mockResolvedValue({accessToken:'synthetic-at',refreshToken:'synthetic-rt',expiresAt:1234567890,email:TYPED_EMAIL,emailMatches:true,clientId:'synthetic-client'});
    vi.spyOn(window,'open').mockImplementation(()=>{});
    try {
      await openGmailStep2(); fireEvent.click(screen.getByRole('button',{name:/Sign in with Google/i}));
      // The workflow, keychain and DB adapter load on first use; a cold Windows
      // runner takes over a second, and a timed-out wait leaks the add into the next test.
      expect(await screen.findByText(/The server did not answer in time\./,{},{timeout:10000})).toBeTruthy();
      expect(screen.queryByText(/Nothing answered on mail\.example\.test, port 993/)).toBeNull();
      expect(screen.queryByText('Connected!')).toBeNull(); expect(nativeBoundary.accounts).toEqual([]);
      expect(nativeBoundary.calls.filter(([name])=>name==='accounts.add')).toHaveLength(1);
    } finally {nativeBoundary.reply=null;cleanup();vi.restoreAllMocks();vi.unstubAllGlobals();}
  });

  it('keeps classified host/port through the actual workflow and DB adapter',async()=>{
    nativeBoundary.accounts=[];nativeBoundary.calls=[];nativeBoundary.reply=null;
    mockGetOAuth2AuthUrl.mockReset().mockResolvedValue({authUrl:'https://accounts.google.com/o/oauth2/v2/auth?x=1',state:'state-1'});mockGetGoogleClients.mockResolvedValue({mailvault:false,default:'thunderbird'});mockAddAccount.mockReset();
    vi.stubGlobal('crypto',{randomUUID:()=> 'synthetic-modal-id'});
    const keychain=await import('../../services/db/keychain.js');keychain.__resetKeychainForTests();
    const {addAccount}=await import('../../services/workflows/addAccount.js');mockAddAccount.mockImplementation(addAccount);
    mockExchangeOAuth2Code.mockResolvedValue({accessToken:'synthetic-at',refreshToken:'synthetic-rt',expiresAt:1234567890,email:TYPED_EMAIL,emailMatches:true,clientId:'synthetic-client'});
    vi.spyOn(window,'open').mockImplementation(()=>{});
    try {await openGmailStep2();fireEvent.click(screen.getByRole('button',{name:/Sign in with Google/i}));
      expect(await screen.findByText(/Nothing answered on mail\.example\.test, port 993/,{},{timeout:10000})).toBeTruthy();
      expect(screen.queryByText('Connected!')).toBeNull();expect(nativeBoundary.accounts).toEqual([]);expect(nativeBoundary.calls.filter(([name])=>name==='accounts.add')).toHaveLength(1);
    } finally {cleanup();vi.restoreAllMocks();vi.unstubAllGlobals();}
  });
});

// Microsoft fixed personal Outlook.com IMAP over OAuth: IMAP is the default for
// every Microsoft address, Graph stays one pick away and is never chosen by the
// domain.
describe('AccountModal: choosing Graph or IMAP for a Microsoft account', () => {
  const SIGNED_IN = { accessToken: 'access-token', refreshToken: 'refresh-token', expiresAt: 1234567890 };
  let personalByDomain;

  beforeEach(async () => {
    const graphConfig = await import('../../services/graphConfig');
    personalByDomain = vi.mocked(graphConfig.isPersonalMicrosoftEmail);
    mockAddAccount.mockReset().mockResolvedValue({ id: 'acct-9', email: 'x' });
    mockGetOAuth2AuthUrl.mockReset().mockResolvedValue({ authUrl: 'https://login.microsoftonline.com/x', state: 'state-1' });
    mockExchangeOAuth2Code.mockReset().mockResolvedValue(SIGNED_IN);
    mockIsPersonalMicrosoftAccount.mockReset().mockResolvedValue(false);
    vi.spyOn(window, 'open').mockImplementation(() => {});
  });

  afterEach(() => {
    personalByDomain.mockReturnValue(false);
    cleanup();
    vi.restoreAllMocks();
  });

  async function signIn(email, transport) {
    render(<AccountModal onClose={vi.fn()} onSuccess={vi.fn()} />);
    fireEvent.click(screen.getByText('Outlook / Microsoft 365'));
    const emailInput = await screen.findByLabelText('Email Address *');
    fireEvent.change(emailInput, { target: { name: 'email', value: email } });
    if (transport) fireEvent.change(screen.getByLabelText('Connect over'), { target: { value: transport } });
    fireEvent.click(screen.getByRole('button', { name: /Sign in with Microsoft/i }));
    await waitFor(() => expect(mockAddAccount).toHaveBeenCalledTimes(1));
  }

  it('offers IMAP and Microsoft Graph, IMAP first and selected', async () => {
    render(<AccountModal onClose={vi.fn()} onSuccess={vi.fn()} />);
    fireEvent.click(screen.getByText('Outlook / Microsoft 365'));
    const select = await screen.findByLabelText('Connect over');
    expect([...select.options].map(o => o.value)).toEqual(['imap', 'graph']);
    expect(select.value).toBe('imap');
  });

  it('by default an outlook.com address is added over IMAP, with Outlook.com SMTP', async () => {
    personalByDomain.mockReturnValue(true);
    await signIn('someone@outlook.com');
    expect(mockGetOAuth2AuthUrl.mock.calls[0][4]).toBe(false);
    const added = mockAddAccount.mock.calls[0][0];
    expect(added.oauth2Transport).toBe('imap');
    expect(added.smtpHost).toBe('smtp-mail.outlook.com');
  });

  it('by default a work address is added over IMAP', async () => {
    await signIn('someone@contoso.example');
    expect(mockAddAccount.mock.calls[0][0].oauth2Transport).toBe('imap');
  });

  it('by default the IMAP hint and FAQ link are on show', async () => {
    render(<AccountModal onClose={vi.fn()} onSuccess={vi.fn()} />);
    fireEvent.click(screen.getByText('Outlook / Microsoft 365'));
    await screen.findByLabelText('Connect over');
    expect(screen.getByTestId('outlook-imap-hint')).toBeTruthy();
  });

  it('Graph picked: an outlook.com address still signs in for Graph and is added over Graph', async () => {
    personalByDomain.mockReturnValue(true);
    await signIn('someone@outlook.com', 'graph');
    expect(mockGetOAuth2AuthUrl.mock.calls[0][4]).toBe(true);
    expect(mockAddAccount.mock.calls[0][0].oauth2Transport).toBe('graph');
  });

  it('IMAP picked: an outlook.com address signs in for IMAP scopes and is added over IMAP', async () => {
    personalByDomain.mockReturnValue(true);
    await signIn('someone@outlook.com', 'imap');
    expect(mockGetOAuth2AuthUrl.mock.calls[0][4]).toBe(false);
    expect(mockAddAccount.mock.calls[0][0].oauth2Transport).toBe('imap');
  });

  // Microsoft's Outlook.com settings: SMTP is smtp-mail.outlook.com:587;
  // smtp.office365.com is the Microsoft 365 (work) host.
  it('IMAP picked: an outlook.com address sends through Outlook.com SMTP', async () => {
    personalByDomain.mockReturnValue(true);
    await signIn('someone@outlook.com', 'imap');
    const added = mockAddAccount.mock.calls[0][0];
    expect(added.imapHost).toBe('outlook.office365.com');
    expect(added.smtpHost).toBe('smtp-mail.outlook.com');
    expect(added.smtpPort).toBe(587);
  });

  it('a work address over IMAP keeps the Microsoft 365 SMTP host', async () => {
    await signIn('someone@contoso.example', 'imap');
    expect(mockAddAccount.mock.calls[0][0].smtpHost).toBe('smtp.office365.com');
  });

  it('Graph picked: a work address signs in for Graph scopes and is added over Graph', async () => {
    await signIn('someone@contoso.example', 'graph');
    expect(mockIsPersonalMicrosoftAccount).not.toHaveBeenCalled();
    expect(mockGetOAuth2AuthUrl.mock.calls[0][4]).toBe(true);
    expect(mockAddAccount.mock.calls[0][0].oauth2Transport).toBe('graph');
  });
});

// Outlook.com over IMAP needs IMAP turned on in Outlook.com. Picking IMAP
// links the FAQ; a sign-in Outlook then refuses for that reason shows the
// steps instead of "check your password".
describe('AccountModal: Outlook.com over IMAP needs IMAP turned on', () => {
  const OFF = 'XOAUTH2 auth failed for someone@outlook.com: no response: code: None, info: Some("User is authenticated but not connected.")';

  beforeEach(() => {
    mockAddAccount.mockReset().mockResolvedValue({ id: 'acct-9', email: 'x' });
    mockGetOAuth2AuthUrl.mockReset().mockResolvedValue({ authUrl: 'https://login.microsoftonline.com/x', state: 'state-1' });
    mockExchangeOAuth2Code.mockReset().mockResolvedValue({ accessToken: 'a', refreshToken: 'r', expiresAt: 1 });
    vi.spyOn(window, 'open').mockImplementation(() => {});
  });
  afterEach(() => { cleanup(); vi.restoreAllMocks(); });

  async function pick(transport) {
    render(<AccountModal onClose={vi.fn()} onSuccess={vi.fn()} />);
    fireEvent.click(screen.getByText('Outlook / Microsoft 365'));
    const emailInput = await screen.findByLabelText('Email Address *');
    fireEvent.change(emailInput, { target: { name: 'email', value: 'someone@outlook.com' } });
    fireEvent.change(screen.getByLabelText('Connect over'), { target: { value: transport } });
  }

  it('IMAP picked: links the FAQ on turning IMAP on', async () => {
    await pick('imap');
    expect(screen.getByTestId('outlook-imap-hint').textContent).toContain(t('help.outlookImap.hint'));
    expect(screen.getByRole('button', { name: t('help.outlookImap.faq') })).toBeTruthy();
  });

  it('Graph picked: no IMAP hint', async () => {
    await pick('graph');
    expect(screen.queryByTestId('outlook-imap-hint')).toBeNull();
  });

  it('Outlook refusing the mailbox shows the IMAP steps, not a password error', async () => {
    mockAddAccount.mockRejectedValue(new Error(OFF));
    await pick('imap');
    fireEvent.click(screen.getByRole('button', { name: /Sign in with Microsoft/i }));
    expect(await screen.findByTestId('outlook-imap-help')).toBeTruthy();
    expect(screen.queryByText(t('errors.conn.problem.serverRejectedEmailAddressPassword'), { exact: false })).toBeNull();
  });

  it('through the real add workflow: the daemon\'s imap_disabled code shows the IMAP steps', async () => {
    nativeBoundary.accounts = []; nativeBoundary.calls = [];
    nativeBoundary.reply = { ok: false, stage: 'probe', error: 'errors.conn.couldReachMailServerCheck', errorCode: 'imap_disabled', host: null, port: null };
    vi.stubGlobal('crypto', { randomUUID: () => 'synthetic-modal-id' });
    const keychain = await import('../../services/db/keychain.js'); keychain.__resetKeychainForTests();
    const { addAccount } = await import('../../services/workflows/addAccount.js'); mockAddAccount.mockImplementation(addAccount);
    mockExchangeOAuth2Code.mockResolvedValue({ accessToken: 'synthetic-at', refreshToken: 'synthetic-rt', expiresAt: 1234567890, clientId: 'synthetic-client' });
    try {
      await pick('imap');
      fireEvent.click(screen.getByRole('button', { name: /Sign in with Microsoft/i }));
      expect(await screen.findByTestId('outlook-imap-help')).toBeTruthy();
      expect(nativeBoundary.accounts).toEqual([]);
    } finally { nativeBoundary.reply = null; vi.unstubAllGlobals(); }
  });
});

// A self-hosted server (Dovecot with system users) often signs in with a bare
// user name like "ian", not an address. The Other / Custom form takes one, and
// an optional address to send from, which goes out as the account's fromEmail.
describe('AccountModal: a user name instead of an address', () => {
  beforeEach(() => {
    mockAddAccount.mockReset().mockResolvedValue({ id: 'acct-u', email: 'ian' });
    addAlias.mockReset().mockResolvedValue({ ok: true });
    setSendAsAddress.mockReset();
  });
  afterEach(() => { cleanup(); vi.restoreAllMocks(); });

  async function openCustom() {
    render(<AccountModal onClose={vi.fn()} onSuccess={vi.fn()} />);
    fireEvent.click(screen.getByText(t('account.otherCustom')));
    return screen.findByLabelText(t('account.emailOrUsername'));
  }

  function fillServers() {
    fireEvent.change(screen.getByLabelText(t('account.imapHostRequired')), { target: { name: 'imapHost', value: 'mail.example.test' } });
    fireEvent.change(screen.getByLabelText(t('account.smtpHostRequired')), { target: { name: 'smtpHost', value: 'mail.example.test' } });
    fireEvent.change(screen.getByLabelText(t('account.passwordRequired')), { target: { name: 'password', value: 'secret' } });
  }

  it('lets a phone keyboard neither capitalise nor guess a server name, and shows an empty password as empty', async () => {
    await openCustom();
    fireEvent.click(screen.getByText(t('account.enterManualSettings')));
    for (const key of ['account.imapHostRequired', 'account.smtpHostRequired']) {
      const field = screen.getByLabelText(t(key));
      expect(field.getAttribute('autocapitalize')).toBe('none');
      expect(field.getAttribute('autocorrect')).toBe('off');
      expect(field.getAttribute('spellcheck')).toBe('false');
      expect(field.inputMode).toBe('url');
    }
    expect(screen.getByLabelText(t('account.passwordRequired')).placeholder).toBe('');
  });

  it('accepts a bare user name and adds the account with it as the login', async () => {
    const login = await openCustom();
    expect(login.type).toBe('text');
    fireEvent.change(login, { target: { name: 'email', value: 'ian' } });
    fireEvent.click(screen.getByText(t('account.enterManualSettings')));
    fillServers();
    fireEvent.change(screen.getByLabelText(t('account.sendFromAddressOptional')), { target: { name: 'fromEmail', value: 'ian@example.test' } });
    fireEvent.click(screen.getByRole('button', { name: t('settings.accounts.addAccount') }));
    await waitFor(() => expect(mockAddAccount).toHaveBeenCalledTimes(1));
    expect(mockAddAccount.mock.calls[0][0]).toMatchObject({ email: 'ian', imapHost: 'mail.example.test' });
    // Compose sends from the default From (Settings > Accounts > Aliases), so
    // the address lands there: an alias, picked as the default.
    expect(Object.hasOwn(mockAddAccount.mock.calls[0][0], 'fromEmail')).toBe(false);
    await waitFor(() => expect(setSendAsAddress).toHaveBeenCalledWith('acct-u', 'ian@example.test'));
    expect(addAlias).toHaveBeenCalledWith({ id: 'acct-u', email: 'ian' }, { address: 'ian@example.test' });
  });

  it('sends no fromEmail when the send-from address is left empty', async () => {
    const login = await openCustom();
    fireEvent.change(login, { target: { name: 'email', value: 'ian' } });
    fireEvent.click(screen.getByText(t('account.enterManualSettings')));
    fillServers();
    fireEvent.click(screen.getByRole('button', { name: t('settings.accounts.addAccount') }));
    await waitFor(() => expect(mockAddAccount).toHaveBeenCalledTimes(1));
    expect(mockAddAccount.mock.calls[0][0].email).toBe('ian');
    expect(Object.hasOwn(mockAddAccount.mock.calls[0][0], 'fromEmail')).toBe(false);
    expect(addAlias).not.toHaveBeenCalled();
    expect(setSendAsAddress).not.toHaveBeenCalled();
  });

  it('asks for no send-from address when the login is already an address', async () => {
    const login = await openCustom();
    fireEvent.change(login, { target: { name: 'email', value: 'ian@example.test' } });
    expect(screen.queryByLabelText(t('account.sendFromAddressOptional'))).toBeNull();
  });

  it('goes straight to the server fields when auto-detect has no domain to look up', async () => {
    const login = await openCustom();
    fireEvent.change(login, { target: { name: 'email', value: 'ian' } });
    fireEvent.change(screen.getByLabelText(t('account.passwordRequired')), { target: { name: 'password', value: 'secret' } });
    fireEvent.click(screen.getByText(t('account.autoDetectServerSettings')));
    expect(await screen.findByLabelText(t('account.imapHostRequired'))).toBeTruthy();
  });

  it('keeps the address-only field for a named provider', async () => {
    render(<AccountModal onClose={vi.fn()} onSuccess={vi.fn()} />);
    fireEvent.click(screen.getByText('iCloud Mail'));
    const field = await screen.findByLabelText(t('account.emailAddress') + '*');
    expect(field.type).toBe('email');
  });
});

const phoneLayout = vi.hoisted(() => vi.fn(() => false));
vi.mock('../ui/SettingsPickers', () => ({ usePhone: phoneLayout }));

it('keeps a single Back action beside the phone title and returns to the provider list', async () => {
  phoneLayout.mockReturnValue(true);
  try {
    render(<AccountModal onClose={vi.fn()} onSuccess={vi.fn()} />);
    fireEvent.click(screen.getByText('iCloud Mail'));
    const back = screen.getByRole('button', { name: t('common.back') });
    expect(screen.getByRole('heading', { name: t('settings.accounts.addAccount') }).parentElement.contains(back)).toBe(true);
    fireEvent.click(back);
    expect(screen.getByText('Gmail')).toBeTruthy();
    expect(screen.queryByRole('button', { name: t('common.back') })).toBeNull();
  } finally {
    phoneLayout.mockReturnValue(false);
  }
});

describe('AccountModal on the welcome screen', () => {
  afterEach(cleanup);

  // The welcome screen centres its text, and the dialog renders inside it.
  it('keeps its labels left-aligned inside a centred parent', () => {
    render(<AccountModal onClose={vi.fn()} onSuccess={vi.fn()} />);
    expect(document.querySelector('.account-setup-window').className).toContain('text-left');
  });

  it('does not suggest an Outlook address for Gmail', async () => {
    expect((await openGmailStep2()).placeholder).toBe('you@example.com');
  });
});

describe('AccountModal — going back for another provider', () => {
  afterEach(cleanup);
  it('leaves the typed password behind, and keeps it for the same provider', () => {
    render(<AccountModal onClose={vi.fn()} />);
    const password = () => document.querySelector('input[name="password"]');
    const again = name => { fireEvent.click(screen.getAllByRole('button', { name: t('common.back') })[0]); fireEvent.click(screen.getByText(name)); };
    fireEvent.click(screen.getByText('iCloud Mail'));
    fireEvent.change(password(), { target: { name: 'password', value: 'typed-here' } });
    again('iCloud Mail');
    expect(password().value).toBe('typed-here');
    again('Fastmail');
    expect(password().value).toBe('');
  });
});

// Proton Mail Bridge listens on the computer it runs on: a phone has nothing to reach at 127.0.0.1.
describe('AccountModal: Proton Mail Bridge', () => {
  afterEach(() => { cleanup(); vi.unstubAllEnvs(); });
  it.each([[false, 1], [true, 0]])('on a phone: %s, tiles: %i', (phone, tiles) => {
    if (phone) vi.stubEnv('ARIA_PHONE', true);
    render(<AccountModal onClose={vi.fn()} onSuccess={vi.fn()} />);
    expect(screen.queryAllByText(/^Proton/)).toHaveLength(tiles);
  });
});
