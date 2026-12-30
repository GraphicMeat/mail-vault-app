import { MobileImport } from '../ui/mail/MobileImport';
import React, { useState, useRef, useEffect, useId } from 'react';
import { useAccountStore } from '../stores/accountStore';
import { useSettingsStore } from '../stores/settingsStore';
import { usePhone } from './ui/SettingsPickers';
import { Dialog } from './ui/Dialog';
import { Button } from './ui/Button';
import { getOAuth2AuthUrl, exchangeOAuth2Code, testConnection, resolveEmailSettings } from '../services/api';
import { withOAuth2Exchange } from '../services/authUtils';
import { GOOGLE_CLIENT_THUNDERBIRD, googleClientErrorText, loadGoogleClients } from '../services/googleClient';
import { isPersonalMicrosoftEmail } from '../services/graphConfig';
import { motion } from 'framer-motion';
import { X, Mail, Lock, Server, Eye, EyeOff, Check, AlertCircle, Loader, Wand2, Shield, ChevronLeft, ChevronRight } from 'lucide-react';
import { describeConnectionError } from '../utils/connectionError';
import { OutlookImapHelp, OutlookImapHint } from './OutlookImapHelp';
import { formatCount } from '../utils/formatCount';
import { t as tr, t, useT   } from '../i18n/index.js';
import { Private } from './privacy/Private';
import { InfoPopover } from './ui/InfoPopover';
import { ExternalLink } from './ui/ExternalLink';
import { usePrivateAttr, usePrivateInputClass } from '../hooks/usePrivacy';
import { appLink } from '../services/appLink.js';
import { jmapSessionHost } from '../services/providerKind';
import { JmapFields, EMPTY_JMAP, jmapReady } from './account/JmapFields';
import { HOST_KEYBOARD } from './ui/field.js';

// Where the password is made. Apple's how-to page (support.apple.com/en-us/102654) is linked from the guide.
const APPLE_APP_PASSWORD_URL = 'https://account.apple.com';
const ICLOUD_GUIDE_URL = appLink('https://mailvaultapp.com/guides/add-icloud-mail-to-mailvault.html', 'icloud_app_password');

// An address placeholder, the same in every language.
const EXAMPLE_ADDRESS = 'you@example.com';

// Common email provider configurations
export const PROVIDER_CONFIGS = () => ({
  gmail: {
    name: 'Gmail',
    domains: ['gmail.com', 'googlemail.com'],
    imapHost: 'imap.gmail.com',
    imapPort: 993,
    smtpHost: 'smtp.gmail.com',
    smtpPort: 587,
    note: tr('account.signGoogleAccount'),
    supportsOAuth2: true,
    oauth2Provider: 'google'
  },
  outlook: {
    name: tr('account.outlookMicrosoft365'),
    domains: ['outlook.com', 'hotmail.com', 'live.com', 'msn.com'],
    imapHost: 'outlook.office365.com',
    imapPort: 993,
    smtpHost: 'smtp.office365.com',
    smtpPort: 587,
    note: tr('account.signMicrosoftAccount'),
    supportsOAuth2: true,
    oauth2Provider: 'microsoft'
  },
  yahoo: {
    name: tr('account.yahooMail'),
    domains: ['yahoo.com', 'yahoo.co.uk', 'yahoo.co.jp', 'yahoo.fr', 'yahoo.de', 'yahoo.it', 'yahoo.es', 'yahoo.com.br', 'yahoo.com.au', 'yahoo.ca', 'yahoo.in', 'ymail.com', 'rocketmail.com', 'myyahoo.com'],
    imapHost: 'imap.mail.yahoo.com',
    imapPort: 993,
    smtpHost: 'smtp.mail.yahoo.com',
    smtpPort: 587,
    note: tr('account.yahooRequiresAppPassword'),
    helpUrl: 'https://login.yahoo.com/myc/security/app-passwords',
    helpLabel: tr('account.generateAppPassword')
  },
  icloud: {
    name: 'iCloud Mail',
    domains: ['icloud.com', 'me.com', 'mac.com'],
    imapHost: 'imap.mail.me.com',
    imapPort: 993,
    smtpHost: 'smtp.mail.me.com',
    smtpPort: 587,
    note: tr('account.icloudRequiresAppPassword'),
    helpUrl: APPLE_APP_PASSWORD_URL,
    helpLabel: tr('account.generateAppSpecificPassword')
  },
  aol: {
    name: tr('account.aolMail'),
    domains: ['aol.com'],
    imapHost: 'imap.aol.com',
    imapPort: 993,
    smtpHost: 'smtp.aol.com',
    smtpPort: 587,
    note: tr('account.aolRequiresAppPassword'),
    helpUrl: 'https://help.aol.com/articles/Create-and-manage-app-password',
    helpLabel: tr('account.generateAppPassword')
  },
  zoho: {
    name: tr('account.zohoMail'),
    domains: ['zoho.com', 'zohomail.com'],
    imapHost: 'imap.zoho.com',
    imapPort: 993,
    smtpHost: 'smtp.zoho.com',
    smtpPort: 587,
    note: tr('account.enableImapZohoSettings')
  },
  // Bridge runs on a computer and answers at 127.0.0.1: a phone cannot reach it.
  ...(!import.meta.env.ARIA_PHONE && { protonmail: {
    name: 'Proton Mail Bridge',
    domains: ['protonmail.com', 'proton.me', 'pm.me'],
    imapHost: '127.0.0.1',
    imapPort: 1143,
    imapSecurity: 'starttls',
    smtpHost: '127.0.0.1',
    smtpPort: 1025,
    note: tr('account.mailvaultConnectsThroughProtonMail'),
    helpUrl: appLink('https://mailvaultapp.com/faq.html#proton-mail-bridge', 'account_setup'),
    helpLabel: tr('account.setupGuide')
  } }),
  fastmail: {
    name: 'Fastmail',
    domains: ['fastmail.com', 'fastmail.fm'],
    imapHost: 'imap.fastmail.com',
    imapPort: 993,
    smtpHost: 'smtp.fastmail.com',
    smtpPort: 587,
    note: tr('account.useAppPasswordSignFastmail'),
    // New adds speak JMAP with an API token: an app password does not sign
    // in to JMAP. "Use IMAP with an app password instead" keeps the path
    // above, and existing IMAP accounts are never converted.
    jmapSessionUrl: 'https://api.fastmail.com/jmap/session',
    jmapAuth: 'bearer',
    jmapHelpUrl: 'https://www.fastmail.help/hc/en-us/articles/5254602856719'
  }
});

// The JMAP form state a provider preset starts from. A token-only preset
// (Fastmail) hides the token switch and links to where tokens are made.
function presetJmap(config) {
  return {
    ...EMPTY_JMAP,
    sessionUrl: config.jmapSessionUrl,
    auth: config.jmapAuth === 'bearer' ? 'bearer' : 'basic',
    lockedAuth: config.jmapAuth === 'bearer',
    host: jmapSessionHost(config.jmapSessionUrl),
    helpUrl: config.jmapHelpUrl || null,
    discovered: true,
  };
}

/**
 * The account a JMAP add saves (Task 3's shape). `imapHost` holds the session
 * host, read off the URL as it is at submit time (Advanced may have changed
 * it), so `accountLogicalKey` needs no JMAP branch; '' when the URL is not
 * https. The secret, password or token, lives in `password`. `jmapUsername`
 * only when a Basic login differs from the address.
 */
export function jmapAccountData(form, jmap) {
  const jmapSessionUrl = String(jmap?.sessionUrl || '').trim();
  const jmapAuth = jmap?.auth === 'bearer' ? 'bearer' : 'basic';
  const login = String(jmap?.username || '').trim();
  const data = {
    name: form.name,
    email: form.email,
    password: form.password,
    authType: 'password',
    jmapSessionUrl,
    jmapAuth,
    imapHost: jmapSessionHost(jmapSessionUrl),
  };
  if (jmapAuth === 'basic' && login && login.toLowerCase() !== String(form.email || '').trim().toLowerCase()) {
    data.jmapUsername = login;
  }
  return data;
}

function openExternal(url) {
  import('@tauri-apps/plugin-shell')
    .then(({ open }) => open(url))
    .catch(() => window.open(url, '_blank'));
}

// Try to detect provider from email domain
export function detectProvider(email) {
  const domain = email.split('@')[1]?.toLowerCase();
  if (!domain) return null;

  for (const [key, config] of Object.entries(PROVIDER_CONFIGS())) {
    if (config.domains?.includes(domain)) {
      return { key, config };
    }
  }

  return null;
}

// Fastmail signs in with the @fastmail.com address and sends from aliases,
// so its forms call the field what it is. Matched on the IMAP host (shared
// by custom-domain logins); the domain check covers the add form before a
// host is filled in.
export function isFastmailAccount({ email = '', imapHost = '', jmapSessionUrl = '' } = {}) {
  // A JMAP account signs in at its session host, with a token or a password
  // for the address: its host (api.fastmail.com) is no IMAP login.
  if (typeof jmapSessionUrl === 'string' && jmapSessionUrl.trim() !== '') return false;
  return /(^|\.)fastmail\.com$/i.test(imapHost) || detectProvider(email)?.key === 'fastmail';
}

// Try common server patterns for unknown domains
function guessServerSettings(email) {
  const domain = email.split('@')[1]?.toLowerCase();
  if (!domain) return null;

  return {
    // Common patterns for custom domains
    patterns: [
      { imapHost: `imap.${domain}`, smtpHost: `smtp.${domain}` },
      { imapHost: `mail.${domain}`, smtpHost: `mail.${domain}` },
      { imapHost: domain, smtpHost: domain }
    ],
    imapPort: 993,
    smtpPort: 587
  };
}

export function AccountModal({ onClose, onSuccess }) {
  const t = useT();
  const pa = usePrivateAttr();
  const privateInput = usePrivateInputClass();
  const titleId = useId();
  const { addAccount, nativeSignIn, cancelNativeSignIn } = useAccountStore();

  const phone = usePhone();
  const [step, setStep] = useState(1);
  const [provider, setProvider] = useState(null);
  const [showPassword, setShowPassword] = useState(false);
  const [testing, setTesting] = useState(false);
  const [autoDetecting, setAutoDetecting] = useState(false);
  const [error, setError] = useState(null);
  const [success, setSuccess] = useState(false);
  // What the connection test reached ({ host, messageCount, fromAddress }),
  // shown with the success line; null for an Outlook account through Graph.
  const [connectionCheck, setConnectionCheck] = useState(null);
  const [detectedProvider, setDetectedProvider] = useState(null);
  const [showManualConfig, setShowManualConfig] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);
  // Microsoft only: 'imap' (the default) or 'graph'.
  const [msTransport, setMsTransport] = useState('imap');
  // 'imap' | 'jmap'. JMAP is on offer for a preset that has it (Fastmail),
  // after autodetect found a session, and on "Other" for a URL typed by hand.
  const [protocol, setProtocol] = useState('imap');
  const [jmap, setJmap] = useState(EMPTY_JMAP);
  const patchJmap = (patch) => setJmap(prev => ({ ...prev, ...patch }));

  // OAuth2 state
  const [authType, setAuthType] = useState('password'); // 'password' | 'oauth2'
  const [oauthLoading, setOauthLoading] = useState(false);
  // Which Google app a Gmail sign-in goes through. The choice is offered only
  // when this build includes MailVault's own app (`googleClients.mailvault`).
  const [googleClients, setGoogleClients] = useState(null);
  const [googleClient, setGoogleClient] = useState(GOOGLE_CLIENT_THUNDERBIRD);
  const googleClientId = useId();
  const isGoogleProvider = !!provider && PROVIDER_CONFIGS()[provider]?.oauth2Provider === 'google';
  useEffect(() => {
    if (nativeSignIn || !isGoogleProvider || googleClients) return undefined;
    let live = true;
    loadGoogleClients().then(clients => { if (live) setGoogleClients(clients); });
    return () => { live = false; };
  }, [isGoogleProvider, googleClients, nativeSignIn]);
  const [oauthConnected, setOauthConnected] = useState(false);
  // A Google sign-in whose address differs from the typed one in a way the
  // daemon cannot judge (see `emailMaybeAlias`): held until the user decides.
  const [aliasConfirm, setAliasConfirm] = useState(null);
  const oauthAbortRef = useRef(null);

  const [showDiscardConfirm, setShowDiscardConfirm] = useState(false);

  const [formData, setFormData] = useState({
    name: '',
    email: '',
    fromEmail: '',
    password: '',
    imapHost: '',
    imapPort: 993,
    imapSecure: true,
    imapSecurity: 'ssl',
    smtpHost: '',
    smtpPort: 587,
    smtpSecure: false,
    // OAuth2 fields
    authType: 'password',
    oauth2Provider: null,
    oauth2RefreshToken: '',
    oauth2AccessToken: '',
    oauth2ExpiresAt: null,
    oauth2CustomClientId: '',
    oauth2TenantId: '',
    oauth2Transport: ''
  });

  const isDirty = () => {
    if (step === 1) return false;
    return !!(
      formData.email.trim() ||
      formData.name.trim() ||
      formData.password.trim() ||
      oauthConnected
    );
  };


  const handleClose = () => {
    if (isDirty()) {
      setShowDiscardConfirm(true);
    } else {
      onClose();
    }
  };

  const handleProviderSelect = (key) => {
    const config = key === 'custom'
      ? { imapHost: '', imapPort: 993, smtpHost: '', smtpPort: 587 }
      : PROVIDER_CONFIGS()[key];

    setProvider(key);
    setFormData(prev => ({
      ...prev,
      // A password typed for one provider is not the next one's.
      password: key === provider ? prev.password : '',
      imapHost: config.imapHost,
      imapPort: config.imapPort,
      imapSecurity: config.imapSecurity || 'ssl',
      smtpHost: config.smtpHost,
      smtpPort: config.smtpPort
    }));

    // Reset auth type when selecting a new provider
    if (config.supportsOAuth2) {
      setAuthType('oauth2');
    } else {
      setAuthType('password');
    }

    if (config.jmapSessionUrl) {
      setProtocol('jmap');
      setJmap(presetJmap(config));
    } else {
      setProtocol('imap');
      setJmap(EMPTY_JMAP);
    }

    if (key === 'custom') {
      setShowManualConfig(false);
    }

    setStep(2);
  };

  const handleInputChange = (e) => {
    const { name, value, type, checked } = e.target;
    // Ports must stay numbers: the Rust side takes u16, so a typed-in port
    // arriving as a string fails the connection test before it ever dials.
    // An empty field falls back to the provider default rather than 0.
    const parse = () => {
      if (type === 'checkbox') return checked;
      if (type === 'number') return value === '' ? undefined : Number(value);
      return value;
    };
    setFormData(prev => ({
      ...prev,
      [name]: parse()
    }));
    setError(null);

    // Auto-detect provider when email changes
    if (name === 'email' && value.includes('@')) {
      const detected = detectProvider(value);
      setDetectedProvider(detected);
    }
  };

  // ssl -> starttls/none moves the default IMAP port from 993 to 143 (and back).
  // Only follow that default if the user hasn't typed a custom port already.
  const SECURITY_DEFAULT_PORTS = { ssl: 993, starttls: 143, none: 143 };
  const handleSecurityChange = (e) => {
    const nextSecurity = e.target.value;
    setFormData(prev => {
      const prevDefaultPort = SECURITY_DEFAULT_PORTS[prev.imapSecurity] ?? 993;
      const portIsDefault = Number(prev.imapPort) === prevDefaultPort;
      return {
        ...prev,
        imapSecurity: nextSecurity,
        imapPort: portIsDefault ? SECURITY_DEFAULT_PORTS[nextSecurity] : prev.imapPort
      };
    });
  };

  const handleAutoDetect = async () => {
    console.log('[AccountModal] handleAutoDetect called');
    if (!formData.email || !formData.password) {
      setError(t('account.enterEmailAddressPasswordFirst'));
      return;
    }

    // A bare user name has no domain to look anything up by.
    if (!formData.email.includes('@')) {
      setError(null);
      setShowManualConfig(true);
      return;
    }

    setAutoDetecting(true);
    setError(null);

    // First check if we know this provider
    const detected = detectProvider(formData.email);
    console.log('[AccountModal] detectProvider result:', detected?.key || 'none');
    if (detected) {
      setFormData(prev => ({
        ...prev,
        imapHost: detected.config.imapHost,
        imapPort: detected.config.imapPort,
        smtpHost: detected.config.smtpHost,
        smtpPort: detected.config.smtpPort
      }));
      if (detected.config.jmapSessionUrl) {
        setProtocol('jmap');
        setJmap(presetJmap(detected.config));
      }
      setDetectedProvider(detected);
      setAutoDetecting(false);
      return;
    }

    // Try DNS-based detection (SRV, autoconfig, MX)
    try {
      const domain = formData.email.split('@')[1]?.toLowerCase();
      if (domain) {
        console.log('[AccountModal] Trying DNS resolution for %s', domain);
        const dnsResult = await resolveEmailSettings(domain);
        // JMAP discovery rides along with the IMAP answer, and can be the
        // only answer (source "jmap", no IMAP fields), so it is read before
        // the IMAP guard below. An SRV-only hit is offered with IMAP still
        // preselected; a preset or well-known hit preselects JMAP. The
        // Fastmail session (by MX, for a custom domain) gets the token preset.
        const jmapFound = !!dnsResult?.jmapSessionUrl;
        if (jmapFound) {
          const fastmail = PROVIDER_CONFIGS().fastmail;
          setJmap(dnsResult.jmapSessionUrl === fastmail.jmapSessionUrl ? presetJmap(fastmail) : {
            ...EMPTY_JMAP,
            sessionUrl: dnsResult.jmapSessionUrl,
            host: dnsResult.jmapHost || jmapSessionHost(dnsResult.jmapSessionUrl),
            needsHostConfirmation: !!dnsResult.jmapNeedsHostConfirmation,
            discovered: true,
          });
          setProtocol(dnsResult.jmapSource === 'srv' ? 'imap' : 'jmap');
        }
        if (dnsResult && (dnsResult.imapHost || dnsResult.smtpHost)) {
          console.log('[AccountModal] DNS resolved: %s (source: %s)', dnsResult.imapHost, dnsResult.source);
          setFormData(prev => ({
            ...prev,
            imapHost: dnsResult.imapHost || prev.imapHost,
            imapPort: dnsResult.imapPort || prev.imapPort,
            smtpHost: dnsResult.smtpHost || prev.smtpHost,
            smtpPort: dnsResult.smtpPort || prev.smtpPort,
          }));
          setDetectedProvider({ key: 'custom', config: { name: dnsResult.provider || domain } });
          setAutoDetecting(false);
          return;
        }
        if (jmapFound) {
          // JMAP only: no IMAP guessing with the password. The IMAP fields
          // stay one click away on the protocol row.
          setDetectedProvider({ key: 'custom', config: { name: dnsResult.provider || domain } });
          setShowManualConfig(true);
          setAutoDetecting(false);
          return;
        }
      }
    } catch (e) {
      console.log('[AccountModal] DNS resolution failed, falling back to pattern guessing: %s', e.message);
    }

    // Try common patterns by actually testing connections
    const guess = guessServerSettings(formData.email);
    if (guess) {
      let foundWorking = false;

      for (const pattern of guess.patterns) {
        try {
          const testAccount = {
            email: formData.email,
            password: formData.password,
            imapHost: pattern.imapHost,
            imapPort: guess.imapPort,
            imapSecure: true,
            smtpHost: pattern.smtpHost,
            smtpPort: guess.smtpPort,
            smtpSecure: false
          };

          // Actually test the connection
          console.log('[AccountModal] Testing pattern: %s:%d', pattern.imapHost, guess.imapPort);
          const result = await testConnection(testAccount);
          console.log('[AccountModal] Pattern result:', result.success ? 'SUCCESS' : 'FAILED');

          if (result.success) {
            setFormData(prev => ({
              ...prev,
              imapHost: pattern.imapHost,
              imapPort: guess.imapPort,
              smtpHost: pattern.smtpHost,
              smtpPort: guess.smtpPort
            }));
            setDetectedProvider({
              key: 'auto',
              config: {
                name: t('account.autoDetected', { pattern: pattern.imapHost }),
                ...pattern,
                imapPort: guess.imapPort,
                smtpPort: guess.smtpPort
              }
            });
            foundWorking = true;
            break;
          }
        } catch (e) {
          console.log('[AccountModal] Pattern %s failed: %s', pattern.imapHost, e.message);
          // Connection failed, try next pattern
          continue;
        }
      }

      if (!foundWorking) {
        // No pattern worked, show manual config with first guess
        setFormData(prev => ({
          ...prev,
          imapHost: guess.patterns[0].imapHost,
          imapPort: guess.imapPort,
          smtpHost: guess.patterns[0].smtpHost,
          smtpPort: guess.smtpPort
        }));
        setError(t('account.noSettingsFoundDomainProvider'));
      }

      setShowManualConfig(true);
    }

    setAutoDetecting(false);
  };

  const handleOAuth2SignIn = async () => {
    setOauthLoading(true);
    setError(null);
    setAliasConfirm(null);

    // Create an abort signal so the user can cancel the waiting state
    let cancelled = false;
    oauthAbortRef.current = () => { cancelled = true; cancelNativeSignIn?.(); };

    // Capture the email before async operations (user may have typed it)
    const userEnteredEmail = formData.email;

    const currentProvider = providerConfig?.oauth2Provider || 'microsoft';

    // IMAP is the default for every Microsoft account (Outlook.com and Hotmail
    // included): it gives a better experience than Graph, which stays one pick
    // away. The address never decides the transport.
    const isPersonalMs = currentProvider === 'microsoft' && msTransport === 'graph';

    try {
      if (nativeSignIn) {
        const result = await nativeSignIn(currentProvider, userEnteredEmail.trim());
        if (cancelled || result.code === 'CANCELLED') return;
        if (result.ok) (onSuccess || onClose)();
        else setError(t('account.oauthSignInFailed'));
        return;
      }
      // Step 1: Get the auth URL from the server (pass email as login_hint + provider)
      const { authUrl, state } = await getOAuth2AuthUrl(
        userEnteredEmail,
        currentProvider,
        formData.oauth2CustomClientId || undefined,
        formData.oauth2TenantId || undefined,
        isPersonalMs,
        // Only when the choice was on offer; otherwise the daemon's default.
        currentProvider === 'google' && googleClients?.mailvault ? googleClient : undefined
      );

      // Step 2: Open the auth URL in the default browser
      if (window.__TAURI__) {
        const { open } = await import('@tauri-apps/plugin-shell');
        await open(authUrl);
      } else {
        window.open(authUrl, '_blank');
      }

      // Step 3: Wait for the callback — exchange endpoint blocks until user completes sign-in
      const tokenData = await exchangeOAuth2Code(state, userEnteredEmail);

      if (cancelled) return; // User cancelled while waiting

      // Google's id_token carries the `email` claim once `openid email` is
      // requested (src-core/src/oauth2.rs); Microsoft returns no id_token
      // today, so the daemon has no `emailMatches` answer there and this
      // check is skipped: a typo'd Microsoft address has no guard yet (Track
      // B, Q3 concern). A mismatch means the user signed into a different
      // mailbox than the one they typed: stop before the account is ever
      // saved, and don't store these tokens under the typed (wrong) address.
      //
      // The daemon compares by identity, not bytes (`normalize_identity`):
      // dots, a `+tag`, or googlemail.com vs gmail.com all point at the same
      // Gmail inbox, and the claim is always the canonical dot-free address.
      if (tokenData.emailMatches === false) {
        // Gmail's address change: Google keeps handing apps the OLD address,
        // and the daemon could not look the typed one up as an alias. Show
        // both and let the user continue as typed; any other mismatch is final.
        if (tokenData.emailMaybeAlias) {
          setAliasConfirm({ typed: userEnteredEmail, signedIn: tokenData.email, tokenData, currentProvider, isPersonalMs });
          return;
        }
        setError(t('account.oauthEmailMismatch', { typed: pa(userEnteredEmail, 'email'), signedIn: pa(tokenData.email, 'email') }));
        return;
      }

      finishOAuthAdd(tokenData, userEnteredEmail, currentProvider, isPersonalMs);
    } catch (err) {
      if (cancelled) return; // User cancelled — don't show error
      console.error('[AccountModal] OAuth2 sign-in failed:', err);
      // Catalog text only: the provider's or the daemon's own words (token
      // endpoint replies, library errors) stay in the log line above.
      setError(googleClientErrorText(err, t, t('account.oauthSignInFailed')));
    } finally {
      if (!cancelled) setOauthLoading(false);
      oauthAbortRef.current = null;
    }
  };

  // The tail of a finished sign-in: the exchange matched (or the user
  // confirmed the address), so fill in the tokens and add the account.
  const finishOAuthAdd = (tokenData, userEnteredEmail, currentProvider, isPersonalMs) => {
      // Step 4: Update form data with the OAuth2 tokens and finish the add
      // ourselves — no extra click needed. `next` is handed straight to
      // submitAccount instead of being read back out of `formData`, which
      // React has not applied yet at this point in the same tick.
      // The tokens travel with the OAuth client that issued them
      // (oauth2ClientId), so a later refresh goes out as the same client.
      const next = withOAuth2Exchange({
        ...formData,
        authType: 'oauth2',
        oauth2Provider: currentProvider,
        oauth2Transport: isPersonalMs ? 'graph' : 'imap',
        // Outlook.com over IMAP sends through Outlook.com's SMTP host, not
        // Microsoft 365's (Microsoft's published Outlook.com settings).
        ...(currentProvider === 'microsoft' && !isPersonalMs && isPersonalMicrosoftEmail(userEnteredEmail)
          ? { smtpHost: 'smtp-mail.outlook.com', smtpPort: 587 } : {}),
        password: '' // Clear password — not needed for OAuth2
      }, tokenData);
      setFormData(next);
      setOauthConnected(true);

      // Fire-and-forget: submitAccount owns its own testing/success/error
      // state, and the "Add Account" button (enabled now that oauthConnected
      // is true, using the same tokens via `formData`) stays as a manual
      // fallback if this fails.
      submitAccount(next);
  };

  const handleOAuth2Cancel = () => {
    if (oauthAbortRef.current) oauthAbortRef.current();
    setOauthLoading(false);
    setError(null);
    setAliasConfirm(null);
  };

  // Split out of handleSubmit (Track B) so a completed OAuth sign-in can
  // finish the add itself, without a synthetic form event and without
  // reading formData back before React has applied the tokens just set —
  // the caller hands over the exact data to submit.
  const submitAccount = async (formDataToSubmit) => {
    console.log('[AccountModal] submitAccount called');
    setError(null);
    const jmapAccount = protocol === 'jmap' ? jmapAccountData(formDataToSubmit, jmap) : null;
    // The button is disabled until the foreign host is ticked, but a submit
    // that skips the button (Enter in a field) must not carry the secret there.
    if (jmapAccount && !jmapReady(jmap)) return;
    if (jmapAccount && !jmapAccount.imapHost) {
      setError(t('account.jmapSessionUrlInvalid'));
      return;
    }
    setTesting(true);

    try {
      const accountData = jmapAccount || { ...formDataToSubmit };
      // The send-from address only exists for a bare user name login.
      const fromEmail = String(accountData.email || '').includes('@') ? '' : String(accountData.fromEmail || '').trim();
      delete accountData.fromEmail;

      // Set the auth type properly
      if (authType === 'oauth2') {
        accountData.authType = 'oauth2';
        accountData.oauth2Provider = providerConfig?.oauth2Provider || 'microsoft';
      } else {
        accountData.authType = 'password';
      }

      console.log('[AccountModal] Calling addAccount with:', {
        email: accountData.email,
        imapHost: accountData.imapHost,
        imapPort: accountData.imapPort,
        authType: accountData.authType || 'password'
      });
      const added = await addAccount(accountData);
      console.log('[AccountModal] addAccount completed successfully');
      // Compose sends from the default From, so the send-from address is an
      // alias picked as the default (Settings > Accounts > Aliases).
      if (fromEmail && added?.id) {
        const { addAlias } = await import('../services/aliases');
        const alias = await addAlias({ id: added.id, email: accountData.email }, { address: fromEmail });
        if (alias?.ok) useSettingsStore.getState().setSendAsAddress(added.id, fromEmail);
      }
      setConnectionCheck(added?.connectionCheck || null);
      setSuccess(true);
      setTimeout(() => {
        // A caller that wants to know the account actually landed passes
        // onSuccess; everyone else keeps the old close-only behaviour.
        if (onSuccess) onSuccess();
        else onClose();
      }, 1500);
    } catch (err) {
      console.error('[AccountModal] addAccount failed:', err);
      // Never the raw backend string as the whole message: this is the first
      // thing someone sees when setup fails, and "Connection test failed:
      // AUTHENTICATIONFAILED (Failure)" names no problem they can act on.
      setError(describeConnectionError(err));
    } finally {
      setTesting(false);
    }
  };

  const handleSubmit = (e) => {
    e.preventDefault();
    return submitAccount(formData);
  };

  const providerConfig = provider && PROVIDER_CONFIGS()[provider];
  const showOAuth2Option = providerConfig?.supportsOAuth2;
  const isFastmail = provider === 'fastmail' || isFastmailAccount(formData);
  const isJmap = protocol === 'jmap';
  // Other / Custom over IMAP may sign in with a bare user name (Dovecot with
  // system users); every named provider signs in with an address.
  const allowsUsername = provider === 'custom' && !isJmap;
  const loginIsUsername = allowsUsername && !!formData.email.trim() && !formData.email.includes('@');
  const loginLabel = isFastmail ? t('account.loginAddress') : allowsUsername ? t('account.emailOrUsername') : t('account.emailAddress');
  const jmapOffered = !!providerConfig?.jmapSessionUrl
    || (provider === 'custom' && (showManualConfig || !!detectedProvider));
  const protocolOption = (value, label) => (
    <label
      className={`flex-1 flex items-center justify-center gap-2 px-3 py-2 rounded-lg border text-sm cursor-pointer transition-all
                  ${protocol === value ? 'border-mail-accent bg-mail-accent/10 text-mail-text' : 'border-mail-border text-mail-text-muted hover:text-mail-text'}`}
    >
      <input type="radio" name="account-protocol" value={value} checked={protocol === value}
        onChange={() => { setProtocol(value); setError(null); }} className="sr-only" />
      {label}
    </label>
  );

  const backToProviders = () => {
    setStep(1);
    setError(null);
    setShowManualConfig(false);
    setDetectedProvider(null);
    setAuthType('password');
    setOauthConnected(false);
    setOauthLoading(false);
    setProtocol('imap');
    setJmap(EMPTY_JMAP);
  };

  return (
    <Dialog
      open
      onClose={handleClose}
      size={step === 1 ? 'xl' : 'lg'}
      padded={false}
      panelBg="bg-mail-surface"
      aria-labelledby={titleId}
      panelClassName="account-setup-window text-left overflow-hidden max-h-[90vh] flex flex-col"
    >
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-mail-border">
          {step !== 1 && phone && (
            <Button data-nav-back="" data-fold-slot="rail-bottom-2" className="account-provider-back" variant="ghost" icon onClick={backToProviders} aria-label={t('common.back')}>
              <ChevronLeft size={20} />
            </Button>
          )}
          <h2 id={titleId} className="text-lg font-semibold text-mail-text">
            {step === 1 ? t('account.chooseEmailProvider') : t('settings.accounts.addAccount')}
          </h2>
          <Button variant="ghost" icon size="xs" data-fold-slot="rail-bottom" onClick={handleClose} aria-label={t('common.close')}>
            <X size={20} />
          </Button>
        </div>

        {/* Content */}
        <div className="p-6 overflow-y-auto">
          {step === 1 ? (
            <div className="grid grid-cols-2 gap-2">
              {import.meta.env.ARIA_PHONE && <MobileImport onAdded={onSuccess} />}
              {Object.entries(PROVIDER_CONFIGS()).map(([key, config]) => (
                <button
                  key={key}
                  data-autofocus={key === 'gmail' ? true : undefined}
                  onClick={() => handleProviderSelect(key)}
                  className="flex items-center gap-3 p-3 rounded-xl border border-mail-border
                            hover:border-mail-accent/50 hover:bg-mail-surface-hover
                            transition-all text-left group"
                >
                  <div className="w-9 h-9 flex-shrink-0 bg-mail-accent/10 rounded-lg flex items-center
                                justify-center group-hover:bg-mail-accent/20 transition-colors">
                    <Mail size={18} className="text-mail-accent-text" />
                  </div>
                  <div className="min-w-0">
                    <div className="font-medium text-mail-text text-sm">{config.name}</div>
                    <div className="text-xs text-mail-text-muted truncate">{config.jmapSessionUrl ? jmapSessionHost(config.jmapSessionUrl) : config.imapHost}</div>
                  </div>
                </button>
              ))}

              <button
                onClick={() => handleProviderSelect('custom')}
                className="flex items-center gap-3 p-3 rounded-xl border border-mail-border
                          hover:border-mail-accent/50 hover:bg-mail-surface-hover
                          transition-all text-left group"
              >
                <div className="w-9 h-9 flex-shrink-0 bg-mail-accent/10 rounded-lg flex items-center
                              justify-center group-hover:bg-mail-accent/20 transition-colors">
                  <Server size={18} className="text-mail-accent-text" />
                </div>
                <div className="min-w-0">
                  <div className="font-medium text-mail-text text-sm">{t('account.otherCustom')}</div>
                  <div className="text-xs text-mail-text-muted truncate">{t('account.autoDetectManualConfig')}</div>
                </div>
              </button>
            </div>
          ) : (
            <form onSubmit={handleSubmit} className="space-y-4">
              {/* Provider Note */}
              {provider && providerConfig?.note && !isJmap && (
                <div className="flex items-start gap-3 p-3 bg-mail-accent/10 rounded-lg text-sm">
                  <AlertCircle size={16} className="text-mail-accent-text mt-0.5 flex-shrink-0" />
                  <div className="text-mail-text">
                    <span>{providerConfig.note}</span>
                    {providerConfig.helpUrl && (
                      <button
                        type="button"
                        className="ml-2 text-mail-accent-text hover:underline font-medium"
                        onClick={() => {
                          import('@tauri-apps/plugin-shell').then(({ open }) => {
                            open(providerConfig.helpUrl);
                          }).catch(() => {
                            window.open(providerConfig.helpUrl, '_blank');
                          });
                        }}
                      >
                        {providerConfig.helpLabel || t('common.learnMore')} &rarr;
                      </button>
                    )}
                  </div>
                </div>
              )}

              {/* JMAP token note (Fastmail): which scopes, and where tokens are made */}
              {isJmap && jmap.helpUrl && (
                <div className="flex items-start gap-3 p-3 bg-mail-accent/10 rounded-lg text-sm" data-testid="jmap-token-note">
                  <AlertCircle size={16} className="text-mail-accent-text mt-0.5 flex-shrink-0" />
                  <div className="text-mail-text">
                    <span>{t('account.jmapFastmailToken')}</span>
                    <button
                      type="button"
                      className="ml-2 text-mail-accent-text hover:underline font-medium"
                      onClick={() => openExternal(jmap.helpUrl)}
                    >
                      {t('account.jmapTokenHelp')} &rarr;
                    </button>
                  </div>
                </div>
              )}

              {/* Detected Provider Note */}
              {provider === 'custom' && detectedProvider && (
                <div className="flex items-start gap-3 p-3 bg-mail-success/10 rounded-lg text-sm">
                  <Check size={16} className="text-mail-success mt-0.5 flex-shrink-0" />
                  <span className="text-mail-text">
                    {t('account.detectedSettingsAutofilled', { provider: detectedProvider.config.name })}
                  </span>
                </div>
              )}

              {/* Email — shown first for OAuth2 so user enters it before sign-in */}
              {showOAuth2Option && authType === 'oauth2' && (
                <div>
                  <label className="block text-sm text-mail-text-muted mb-1.5">
                    {t('account.emailAddressRequired')}
                  </label>
                  <div className="relative">
                    <Mail size={18} className="absolute left-3 top-1/2 -translate-y-1/2 text-mail-text-muted" />
                    <input aria-label={t('account.emailAddressRequired')}
                      type="email"
                      name="email"
                      autoFocus
                      value={formData.email}
                      onChange={handleInputChange}
                      placeholder={t(providerConfig?.oauth2Provider === 'google' ? 'settings.sendAs.exampleCom' : 'account.outlookCom')}
                      required
                      className={`${privateInput} w-full pl-10 pr-4 py-2.5 bg-mail-bg border border-mail-border rounded-lg
                                text-mail-text placeholder-mail-text-muted
                                focus:border-mail-accent focus:ring-1 focus:ring-mail-accent
                                transition-all`}
                    />
                  </div>
                </div>
              )}

              {/* OAuth2 vs Password selector for supported providers */}
              {showOAuth2Option && (
                <div className="space-y-3">
                  {/* Sign in with Microsoft button */}
                  {authType === 'oauth2' && !oauthConnected && (
                    <>
                      <button
                        type="button"
                        onClick={handleOAuth2SignIn}
                        disabled={oauthLoading || !formData.email?.includes('@')}
                        className={`w-full flex items-center justify-center gap-3 px-4 py-3
                                  text-white rounded-lg transition-all font-medium
                                  ${oauthLoading || !formData.email?.includes('@')
                                    ? 'bg-mail-accent-fill/50 cursor-not-allowed'
                                    : 'bg-mail-accent-fill hover:bg-mail-accent-hover'}`}
                      >
                        {oauthLoading ? (
                          <>
                            <Loader size={18} className="animate-spin" />
                            {t('account.waitingForProviderSignIn', { provider: ({ google: 'Google', microsoft: 'Microsoft', yahoo: 'Yahoo' }[providerConfig?.oauth2Provider] || providerConfig?.name || 'provider') })}
                          </>
                        ) : (
                          <>
                            <Shield size={18} />
                            {t('account.signInWithProvider', { provider: { google: 'Google', microsoft: 'Microsoft', yahoo: 'Yahoo' }[providerConfig?.oauth2Provider] || providerConfig?.name || t('account.providerFallback') })}
                          </>
                        )}
                      </button>
                      {oauthLoading && (
                        <button
                          type="button"
                          onClick={handleOAuth2Cancel}
                          className="w-full text-sm text-mail-text-muted hover:text-mail-text
                                     py-1.5 transition-colors"
                        >
                          {t('common.cancel')}
                        </button>
                      )}
                    </>
                  )}

                  {/* Which Google app signs in: offered only when this build has MailVault's own */}
                  {authType === 'oauth2' && !oauthConnected && providerConfig?.oauth2Provider === 'google' && googleClients?.mailvault && (
                    <div className="mt-2 space-y-1.5">
                      <label htmlFor={googleClientId} className="block text-xs text-mail-text-muted">
                        {t('googleClient.signInThrough')}
                      </label>
                      <select
                        id={googleClientId}
                        value={googleClient}
                        onChange={e => setGoogleClient(e.target.value)}
                        disabled={oauthLoading}
                        className="w-full px-3 py-1.5 text-xs bg-mail-bg border border-mail-border rounded text-mail-text"
                      >
                        <option value="thunderbird">{t('googleClient.thunderbird')}</option>
                        <option value="mailvault">{t('googleClient.mailvault')}</option>
                      </select>
                      <p className="text-xs text-mail-text-muted">{t('googleClient.explain')}</p>
                    </div>
                  )}

                  {/* Advanced (Corporate) section for Microsoft OAuth2 */}
                  {!nativeSignIn && authType === 'oauth2' && providerConfig?.oauth2Provider === 'microsoft' && (
                    <div className="mt-2">
                      <label className="flex items-center justify-between gap-2 mb-2 text-xs text-mail-text-muted">
                        {t('account.msTransport')}
                        <select
                          value={msTransport}
                          onChange={e => setMsTransport(e.target.value)}
                          disabled={oauthLoading || oauthConnected}
                          className="px-2 py-1 text-xs bg-mail-bg border border-mail-border rounded text-mail-text"
                        >
                          <option value="imap">{t('account.msTransportImap')}</option>
                          <option value="graph">{t('account.msTransportGraph')}</option>
                        </select>
                      </label>
                      {msTransport === 'imap' && <div className="mb-2"><OutlookImapHint /></div>}
                      <button
                        type="button"
                        onClick={() => setShowAdvanced(!showAdvanced)}
                        aria-expanded={showAdvanced}
                        className="text-xs text-mail-text-muted hover:text-mail-text flex items-center gap-1"
                      >
                        <ChevronRight size={12} className={`transition-transform ${showAdvanced ? 'rotate-90' : ''}`} />
                        {t('account.advancedCorporate')}
                      </button>
                      {showAdvanced && (
                        <div className="mt-2 space-y-2">
                          <input
                            type="text"
                            aria-label={t('account.customClientIdOptional')}
                            placeholder={t('account.customClientIdOptional')}
                            value={formData.oauth2CustomClientId}
                            onChange={e => setFormData(prev => ({ ...prev, oauth2CustomClientId: e.target.value }))}
                            className="w-full px-3 py-1.5 text-xs bg-mail-bg border border-mail-border rounded text-mail-text placeholder-mail-text-muted"
                          />
                          <input
                            type="text"
                            aria-label={t('account.tenantIdOptionalEG')}
                            placeholder={t('account.tenantIdOptionalEG')}
                            value={formData.oauth2TenantId}
                            onChange={e => setFormData(prev => ({ ...prev, oauth2TenantId: e.target.value }))}
                            className="w-full px-3 py-1.5 text-xs bg-mail-bg border border-mail-border rounded text-mail-text placeholder-mail-text-muted"
                          />
                        </div>
                      )}
                    </div>
                  )}

                  {/* OAuth2 connected state */}
                  {oauthConnected && (
                    <div className="flex items-center gap-3 p-3 bg-mail-success/10 border border-mail-success/20 rounded-lg text-sm">
                      <Check size={16} className="text-mail-success flex-shrink-0" />
                      <div>
                        <span className="text-mail-text font-medium">{t('account.providerAccountConnected', { provider: ({ google: 'Google', microsoft: 'Microsoft', yahoo: 'Yahoo' }[providerConfig?.oauth2Provider] || providerConfig?.name || 'provider') })}</span>
                        {formData.email && (
                          <span className="text-mail-text-muted ml-1">(<Private kind="email">{formData.email}</Private>)</span>
                        )}
                      </div>
                    </div>
                  )}

                </div>
              )}

              {/* Protocol: JMAP or IMAP, wherever JMAP is on offer */}
              {jmapOffered && (
                <div role="radiogroup" aria-label={t('account.protocol')} className="flex gap-2" data-testid="account-protocol">
                  {protocolOption('jmap', t('account.protocolJmap'))}
                  {protocolOption('imap', t('account.protocolImap'))}
                </div>
              )}

              {/* Display Name — always shown */}
              <div>
                <label className="block text-sm text-mail-text-muted mb-1.5">
                  {t('account.displayNameOptional')}
                </label>
                <input aria-label={t('account.displayNameOptional')}
                  type="text"
                  name="name"
                  value={formData.name}
                  onChange={handleInputChange}
                  placeholder={t('account.johnDoe')}
                  className={`${privateInput} w-full px-4 py-2.5 bg-mail-bg border border-mail-border rounded-lg
                            text-mail-text placeholder-mail-text-muted
                            focus:border-mail-accent focus:ring-1 focus:ring-mail-accent
                            transition-all`}
                />
              </div>

              {/* Email — for non-OAuth2 flows (password auth or non-Outlook providers) */}
              {!(showOAuth2Option && authType === 'oauth2') && (
                <div>
                  <label className="block text-sm text-mail-text-muted mb-1.5">
                    {loginLabel} *
                  </label>
                  <div className="relative">
                    <Mail size={18} className="absolute left-3 top-1/2 -translate-y-1/2 text-mail-text-muted" />
                    <input aria-label={isFastmail || allowsUsername ? loginLabel : loginLabel + "*"}
                      type={allowsUsername ? 'text' : 'email'}
                      autoCapitalize="none"
                      autoCorrect="off"
                      spellCheck={false}
                      name="email"
                      autoFocus
                      value={formData.email}
                      onChange={handleInputChange}
                      placeholder={isFastmail ? 'you@fastmail.com' : EXAMPLE_ADDRESS}
                      required
                      className={`${privateInput} w-full pl-10 pr-4 py-2.5 bg-mail-bg border border-mail-border rounded-lg
                                text-mail-text placeholder-mail-text-muted
                                focus:border-mail-accent focus:ring-1 focus:ring-mail-accent
                                transition-all`}
                    />
                  </div>
                </div>
              )}

              {loginIsUsername && (
                <div>
                  <label className="block text-sm text-mail-text-muted mb-1.5">
                    {t('account.sendFromAddressOptional')}
                  </label>
                  <input aria-label={t('account.sendFromAddressOptional')}
                    type="email"
                    name="fromEmail"
                    value={formData.fromEmail}
                    onChange={handleInputChange}
                    placeholder={EXAMPLE_ADDRESS}
                    className={`${privateInput} w-full px-4 py-2.5 bg-mail-bg border border-mail-border rounded-lg
                              text-mail-text placeholder-mail-text-muted
                              focus:border-mail-accent focus:ring-1 focus:ring-mail-accent
                              transition-all`}
                  />
                  <p className="text-xs text-mail-text-muted mt-1">{t('account.sendFromAddressHint')}</p>
                </div>
              )}

              {/* Password — only show for password auth */}
              {authType === 'password' && (
                <div>
                  <div className="flex items-center gap-1 mb-1.5">
                    <label className="block text-sm text-mail-text-muted">
                      {isJmap && jmap.auth === 'bearer' ? <>{t('account.jmapApiToken')} *</> : t('account.passwordRequired')}
                    </label>
                    {provider === 'icloud' && (
                      <InfoPopover label={t('account.appleAppPasswordInfoLabel')} data-testid="icloud-app-password-info">
                        <p className="text-mail-text-muted mb-3">{t('account.appleAppPasswordInfoSteps')}</p>
                        <div className="flex flex-col gap-1.5">
                          <ExternalLink href={APPLE_APP_PASSWORD_URL} className="text-mail-accent-text hover:underline font-medium">
                            {t('account.appleAppPasswordInfoCreate')} &rarr;
                          </ExternalLink>
                          <ExternalLink href={ICLOUD_GUIDE_URL} className="text-mail-accent-text hover:underline font-medium">
                            {t('account.appleAppPasswordInfoGuide')} &rarr;
                          </ExternalLink>
                        </div>
                      </InfoPopover>
                    )}
                  </div>
                  <div className="relative">
                    <Lock size={18} className="absolute left-3 top-1/2 -translate-y-1/2 text-mail-text-muted" />
                    <input aria-label={isJmap && jmap.auth === 'bearer' ? t('account.jmapApiToken') : t('account.passwordRequired')}
                      type={showPassword ? 'text' : 'password'}
                      name="password"
                      value={formData.password}
                      onChange={handleInputChange}
                      required={authType === 'password'}
                      className="w-full pl-10 pr-12 py-2.5 bg-mail-bg border border-mail-border rounded-lg
                                text-mail-text placeholder-mail-text-muted
                                focus:border-mail-accent focus:ring-1 focus:ring-mail-accent
                                transition-all"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword(!showPassword)}
                      aria-label={t(showPassword ? 'account.hidePassword' : 'account.showPassword')}
                      aria-pressed={showPassword}
                      className="absolute right-3 top-1/2 -translate-y-1/2 text-mail-text-muted
                                hover:text-mail-text transition-colors"
                    >
                      {showPassword ? <EyeOff size={18} /> : <Eye size={18} />}
                    </button>
                  </div>
                  {isJmap && jmap.lockedAuth && (
                    <Button variant="link" size="sm" className="mt-1.5" onClick={() => { setProtocol('imap'); setError(null); }}>
                      <ChevronRight size={14} />{t('account.jmapUseImapInstead')}
                    </Button>
                  )}
                </div>
              )}

              {/* JMAP: token switch, host confirmation, session URL and login */}
              {isJmap && (
                <JmapFields value={jmap} onChange={patchJmap} email={formData.email} />
              )}

              {/* Auto-detect button for custom provider */}
              {provider === 'custom' && !showManualConfig && (
                <button
                  type="button"
                  onClick={handleAutoDetect}
                  disabled={autoDetecting || !formData.email}
                  className="w-full flex items-center justify-center gap-2 px-4 py-2.5
                            bg-mail-surface-hover hover:bg-mail-border
                            text-mail-text rounded-lg transition-all disabled:opacity-50"
                >
                  {autoDetecting ? (
                    <>
                      <Loader size={18} className="animate-spin" />
                      {t('account.detectingSettings')}
                    </>
                  ) : (
                    <>
                      <Wand2 size={18} />
                      {t('account.autoDetectServerSettings')}
                    </>
                  )}
                </button>
              )}

              {provider === 'custom' && !showManualConfig && !detectedProvider && (
                <Button variant="link" size="sm" onClick={() => setShowManualConfig(true)}>
                  <ChevronRight size={14} />{t('account.enterManualSettings')}
                </Button>
              )}

              {/* Server Settings (for custom provider or after auto-detect) */}
              {(provider === 'custom' && !isJmap && (showManualConfig || detectedProvider)) && (
                <>
                  <div className="border-t border-mail-border pt-4 mt-4">
                    <h3 className="text-sm font-medium text-mail-text mb-3 flex items-center gap-2">
                      <Server size={16} />
                      {t('account.serverSettings')}
                    </h3>
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="block text-sm text-mail-text-muted mb-1.5">
                        {t('account.imapHostRequired')}
                      </label>
                      <input aria-label={t('account.imapHostRequired')}
                        type="text" {...HOST_KEYBOARD}
                        name="imapHost"
                        value={formData.imapHost}
                        onChange={handleInputChange}
                        placeholder={t('account.imapExampleCom')}
                        required
                        className="w-full px-3 py-2 bg-mail-bg border border-mail-border rounded-lg
                                  text-mail-text placeholder-mail-text-muted text-sm
                                  focus:border-mail-accent transition-all"
                      />
                    </div>
                    <div>
                      <label className="block text-sm text-mail-text-muted mb-1.5">
                        {t('account.imapPort')}
                      </label>
                      <input aria-label={t('account.imapPort')}
                        type="number"
                        name="imapPort"
                        value={formData.imapPort}
                        onChange={handleInputChange}
                        className="w-full px-3 py-2 bg-mail-bg border border-mail-border rounded-lg
                                  text-mail-text text-sm focus:border-mail-accent transition-all"
                      />
                    </div>
                  </div>

                  <div>
                    <label className="block text-sm text-mail-text-muted mb-1.5">
                      {t('account.security')}
                    </label>
                    <select aria-label={t('account.security')}
                      name="imapSecurity"
                      value={formData.imapSecurity}
                      onChange={handleSecurityChange}
                      className="w-full px-3 py-2 bg-mail-bg border border-mail-border rounded-lg
                                text-mail-text text-sm focus:border-mail-accent transition-all"
                    >
                      <option value="ssl">{t('account.sslTls')}</option>
                      <option value="starttls">{t('account.starttls')}</option>
                      <option value="none">{t('account.none')}</option>
                    </select>
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="block text-sm text-mail-text-muted mb-1.5">
                        {t('account.smtpHostRequired')}
                      </label>
                      <input aria-label={t('account.smtpHostRequired')}
                        type="text" {...HOST_KEYBOARD}
                        name="smtpHost"
                        value={formData.smtpHost}
                        onChange={handleInputChange}
                        placeholder={t('account.smtpExampleCom')}
                        required
                        className="w-full px-3 py-2 bg-mail-bg border border-mail-border rounded-lg
                                  text-mail-text placeholder-mail-text-muted text-sm
                                  focus:border-mail-accent transition-all"
                      />
                    </div>
                    <div>
                      <label className="block text-sm text-mail-text-muted mb-1.5">
                        {t('account.smtpPort')}
                      </label>
                      <input aria-label={t('account.smtpPort')}
                        type="number"
                        name="smtpPort"
                        value={formData.smtpPort}
                        onChange={handleInputChange}
                        className="w-full px-3 py-2 bg-mail-bg border border-mail-border rounded-lg
                                  text-mail-text text-sm focus:border-mail-accent transition-all"
                      />
                    </div>
                  </div>
                </>
              )}

              {/* Error Message */}
              {error && (
                <motion.div
                  initial={{ opacity: 0, y: -10 }}
                  animate={{ opacity: 1, y: 0 }}
                  className="flex items-center gap-2 p-3 bg-mail-danger/10 border border-mail-danger/20
                            rounded-lg text-sm text-mail-danger"
                >
                  <AlertCircle size={16} className="flex-shrink-0 self-start mt-0.5" />
                  <div className="min-w-0">
                    {/* Catalog text only, never the raw backend detail (CASA 4.1.4). */}
                    <p>{typeof error === 'string' ? error : error.message}</p>
                  </div>
                </motion.div>
              )}
              {error?.outlookImap && <OutlookImapHelp />}

              {aliasConfirm && (
                <div className="p-3 bg-mail-warning/10 border border-mail-warning/20 rounded-lg text-sm text-mail-text">
                  <p>{t('account.oauthEmailAlias', { typed: pa(aliasConfirm.typed, 'email'), signedIn: pa(aliasConfirm.signedIn, 'email') })}</p>
                  <Button
                    variant="primary"
                    size="sm"
                    className="mt-2"
                    onClick={() => {
                      const held = aliasConfirm;
                      setAliasConfirm(null);
                      finishOAuthAdd(held.tokenData, held.typed, held.currentProvider, held.isPersonalMs);
                    }}
                  >
                    {t('account.oauthEmailAliasContinue', { typed: pa(aliasConfirm.typed, 'email') })}
                  </Button>
                </div>
              )}

              {/* Success Message */}
              {success && (
                <motion.div
                  initial={{ opacity: 0, y: -10 }}
                  animate={{ opacity: 1, y: 0 }}
                  className="flex items-center gap-2 p-3 bg-mail-success/10 border border-mail-success/20
                            rounded-lg text-sm text-mail-success"
                >
                  <Check size={16} className="flex-shrink-0 self-start mt-0.5" />
                  <div className="min-w-0">
                    <p>{t('account.accountAddedSuccessfully')}</p>
                    {connectionCheck?.host && (
                      <p className="mt-1 text-xs text-mail-text-muted break-words">
                        {typeof connectionCheck.messageCount === 'number'
                          ? t('account.connectionSummaryWithCount', {
                            count: connectionCheck.messageCount,
                            messages: formatCount(connectionCheck.messageCount),
                            host: connectionCheck.host,
                            address: pa(connectionCheck.fromAddress, 'email'),
                          })
                          : t('account.connectionSummary', { host: connectionCheck.host, address: pa(connectionCheck.fromAddress, 'email') })}
                      </p>
                    )}
                  </div>
                </motion.div>
              )}

              {/* Actions */}
              <div className="flex gap-3 pt-2">
                {!phone && (
                  <button type="button" data-nav-back="" onClick={backToProviders}
                    className="px-4 py-2.5 text-mail-text-muted hover:text-mail-text transition-colors">
                    {t('common.back')}
                  </button>
                )}
                <Button
                  type="submit"
                  variant="primary"
                  size="lg"
                  className="flex-1"
                  disabled={testing || success || (authType === 'oauth2' && !oauthConnected) || (isJmap && !jmapReady(jmap))}
                  loading={testing}
                >
                  {testing ? t('account.testingConnection') : success ? (
                    <>
                      <Check size={18} />
                      {t('account.connected')}
                    </>
                  ) : (
                    t('settings.accounts.addAccount')
                  )}
                </Button>
              </div>
            </form>
          )}
        </div>

        <Dialog open={showDiscardConfirm} onClose={() => setShowDiscardConfirm(false)} portal
          role="alertdialog" size="sm" title={t('account.discardChanges')}
          description={t('account.allEnteredDetailsWillLost')}
          footer={<div className="flex gap-3 w-full">
            <Button variant="secondary" className="flex-1" data-autofocus onClick={() => setShowDiscardConfirm(false)}>
              {t('account.keepEditing')}
            </Button>
            <Button variant="danger" className="flex-1" onClick={onClose}>{t('common.discard')}</Button>
          </div>} />
    </Dialog>
  );
}
