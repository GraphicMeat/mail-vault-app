import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { useSettingsStore, hasPremiumAccess, selectOwnAddresses } from '../../stores/settingsStore';
import { useAccountStore } from '../../stores/accountStore';
import { EmailSelector, useAccountSections } from '../ui/EmailSelector';
import { useBackupStore } from '../../stores/backupStore';
import { IS_APPSTORE_BUILD, storeSells } from '../../utils/buildFlags';
import {
  createPortalSession, fetchSubscriptionStatus, fetchPricing,
  unregisterBillingClient, getClientInfo, openInBrowser,
  isBillingRateLimited, getBillingRateLimitedUntil, BillingRateLimitError,
  signinStart, signinVerify,
} from '../../services/billingApi';
import { notify } from '../../stores/focusStore';
import { useSigninWait } from '../../hooks/useSigninWait';
import { startSigninWatch, stopSigninWatch, signinWatchStatus, claimSigninCode, onSigninWatch, newRequestRef } from '../../services/workflows/signinCodeWatch';
import { refreshAddressSignIn } from '../../services/workflows/billingSeat';
import { startCheckout } from '../../services/checkout';
import { manageUrl, storeName } from '../../services/storeBilling';
import { refreshStorePremium } from '../../hooks/storePremium';
import { PlanPicker, defaultPlanId, planCtaLabel } from '../billing/PlanPicker';
import { StorePlans } from '../billing/StorePlans';
import { ConfirmDialog } from '../ConfirmDialog';
import { PremiumFeaturesLink } from '../PremiumFeaturesLink';
import { PremiumFeatureList } from './PremiumFeatureList';
import { BillingIssuesDialog } from './BillingIssuesDialog';
import { Toast } from '../Toast';
import { formatDateLong, formatTime } from '../../utils/dateFormat';
import { pricingRecord } from '../../utils/pricing';
import {
  CreditCard,
  CheckCircle2,
  Gift,
  Loader,
  ExternalLink,
  RefreshCw,
  Clock,
  Shield,
  HardDrive,
  Mail,
  ArrowLeftRight,
  Trash2,
  ImageDown,
  Monitor,
  LogOut,
} from 'lucide-react';
import { t as tr, t, useT, getLocale } from '../../i18n/index.js';
import { usePrivateAttr } from '../../hooks/usePrivacy';
import { Private } from '../privacy/Private';
import { SettingsPageLayout } from '../ui/SettingsForm';
import { DesktopViewEnv } from './DesktopViewEnv';
import { BillingPlanView, BillingDevicesView, ManageSubscriptionButton } from './views/BillingViews';

// Cooldown constants
const AUTO_REFRESH_COOLDOWN = 60_000;  // 60s for focus/mount
const MANUAL_REFRESH_COOLDOWN = 10_000; // 10s for button clicks
const CODE_LIFETIME = 10 * 60_000;      // a mailed sign-in code works this long
const CHECKOUT_FRESH = 24 * 3600_000;    // opened this lately, a checkout may have been paid
const STALE_THRESHOLD = 3600_000;       // 1h before mount auto-refresh

function formatDate(dateStr) {
  if (!dateStr) return '--';
  return formatDateLong(dateStr) || '--';
}

/**
 * Why a sign-in that reached the server still left the user without premium.
 * Pure — the server always answers 200 for an unknown email, so this is the
 * only thing standing between "nothing happened" and an explanation.
 */
export function signInFailureNotice(result, { appStore = storeSells() } = {}) {
  if (!result) return null;
  // Where a store sells Premium, copy must not steer the user toward buying outside it.
  if (!result.hasSubscription) {
    if (appStore) {
      return result.customerId
        ? t('settings.billing.noActiveSubscriptionEmail')
        : t('settings.billing.noSubscriptionFoundEmailSign');
    }
    return result.customerId
      ? t('settings.billing.noActiveSubscriptionEmailPick')
      : t('settings.billing.noSubscriptionFoundEmailPick');
  }
  if (result.premiumAccess && result.clientAccessGranted === false) {
    return t('settings.billing.subscriptionActiveButDeviceCould');
  }
  switch (result.status) {
    case 'canceled':
      return appStore
        ? t('settings.billing.subscriptionEnded')
        : t('settings.billing.subscriptionEndedPickPlanBelow');
    case 'past_due':
    case 'unpaid':
      return appStore
        ? t('settings.billing.paymentFailedSubscriptionUpdatePayment')
        : t('settings.billing.paymentFailedSubscriptionUpdatePayment2');
    case 'incomplete':
    case 'incomplete_expired':
      return appStore
        ? t('settings.billing.checkoutWasNeverCompletedEmail')
        : t('settings.billing.checkoutWasNeverCompletedEmail2');
    default:
      return appStore
        ? t('settings.billing.subscriptionStatusDoesGrantPremium', { result: result.status || 'unknown' })
        : t('settings.billing.subscriptionStatusDoesGrantPremium2', { result: result.status || 'unknown' });
  }
}

/**
 * Why premium just stopped, for a refresh that used to grant it.
 *
 * A subscription can end between two refreshes — it lapses, payment fails, or
 * the device loses its seat to another machine. Before this, the app simply
 * re-rendered as Free: premium features stopped with no message anywhere, and
 * the only way to find out was to notice something missing (2026-08-27).
 *
 * `null` when there is nothing to announce — no access before, or access kept.
 */
export function premiumDropNotice(previous, next, { appStore = storeSells() } = {}) {
  if (!hasPremiumAccess(previous)) return null;
  if (hasPremiumAccess(next)) return null;
  const reason = signInFailureNotice(next, { appStore });
  return reason
    ? t('settings.billing.premiumAccessEndedDevice', { reason })
    : t('settings.billing.premiumAccessEndedDevice2');
}

function timeAgo(dateStr) {
  if (!dateStr) return 'never';
  const diff = Date.now() - new Date(dateStr).getTime();
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return t('settings.billing.justNow');
  if (mins < 60) return t('settings.billing.mAgo', { mins });
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return t('settings.billing.hAgo', { hrs });
  return t('settings.billing.dAgo', { Math: Math.floor(hrs / 24) });
}

export function BillingSettings({ onNavigate, onReportBug }) {
  const t = useT();
  // The phone's engine holds the website account (preview/billing.js): a profile there has no
  // customer id, and needs none.
  const onPhone = !!import.meta.env.ARIA_PHONE;
  // The app store sells Premium here: its plans, no website price and no website checkout.
  const inStore = storeSells();
  const pa = usePrivateAttr();
  const billingEmail = useSettingsStore(s => s.billingEmail);
  const billingProfile = useSettingsStore(s => s.billingProfile);
  const billingLastChecked = useSettingsStore(s => s.billingLastChecked);
  const setBillingEmail = useSettingsStore(s => s.setBillingEmail);
  const setBillingProfile = useSettingsStore(s => s.setBillingProfile);
  const accounts = useAccountStore(s => s.accounts);
  const aliases = useSettingsStore(s => s.aliases);
  const sendAsAddresses = useSettingsStore(s => s.sendAsAddresses);

  // Every account's own addresses (login first, then aliases), each address
  // under the first account that holds it.
  const accountGroups = useMemo(() => {
    const seen = new Set();
    return accounts
      .map(a => ({
        key: a.id || a.email,
        label: a.email,
        addresses: selectOwnAddresses({ aliases, sendAsAddresses }, a)
          .filter(e => { const lower = e.toLowerCase(); if (seen.has(lower)) return false; seen.add(lower); return true; }),
      }))
      .filter(g => g.addresses.length > 0);
  }, [accounts, aliases, sendAsAddresses]);
  const accountEmails = useMemo(() => accountGroups.flatMap(g => g.addresses), [accountGroups]);
  // Picker rows: an account's first own address is its row, the rest indent under it.
  const addressesOf = useCallback(a => accountGroups.find(g => g.key === (a.id || a.email))?.addresses || [], [accountGroups]);
  const firstAddress = useCallback(a => addressesOf(a)[0], [addressesOf]);
  const otherAddresses = useCallback(a => addressesOf(a).slice(1).map(email => ({ value: email, address: email, name: '' })), [addressesOf]);
  const addressedAccounts = useMemo(() => accounts.filter(a => addressesOf(a).length), [accounts, addressesOf]);
  const emailRows = useAccountSections(addressedAccounts, { valueFor: firstAddress, addressOf: firstAddress, aliasesOf: otherAddresses });

  // Selected email: the signed-in address, else the last one that held Premium,
  // else the first account.
  const owned = useCallback(e => !!e && accountEmails.some(a => a.toLowerCase() === e.toLowerCase()), [accountEmails]);
  const suggestedEmail = () => [billingEmail, useSettingsStore.getState().billingLastPremiumEmail].find(owned) || accountEmails[0] || '';
  const [selectedEmail, setSelectedEmail] = useState(suggestedEmail);

  // Keep selected email in sync if accounts change
  useEffect(() => {
    if (owned(selectedEmail)) return;
    const next = suggestedEmail();
    if (next) setSelectedEmail(next);
  }, [accountEmails]);

  const [syncing, setSyncing] = useState(false);
  const [syncError, setSyncError] = useState(null);      // transient: cleared on next successful refresh
  const [rateLimitMsg, setRateLimitMsg] = useState(null); // transient: cleared on next successful refresh or cooldown expiry
  const [showingCached, setShowingCached] = useState(false); // transient: true only while last request failed AND cached data exists
  const [checkoutLoading, setCheckoutLoading] = useState(null);
  const [chosenPlanId, setChosenPlanId] = useState(null); // null: the default plan
  // A plan picked in the free note arrives here chosen; the hand-off is used up.
  const billingPlanChoice = useSettingsStore(s => s.billingPlanChoice);
  useEffect(() => {
    if (!billingPlanChoice) return;
    setChosenPlanId(billingPlanChoice);
    useSettingsStore.getState().chooseBillingPlan(null);
  }, [billingPlanChoice]);
  const lifecycleMessages = useSettingsStore(s => s.lifecycleMessages);
  const setLifecycleMessages = useSettingsStore(s => s.setLifecycleMessages);
  const [checkoutError, setCheckoutError] = useState(null);
  // emailError removed — dropdown prevents invalid input
  const [replacedNotice, setReplacedNotice] = useState(null);
  const [removingClientId, setRemovingClientId] = useState(null);
  const [cooldownRemaining, setCooldownRemaining] = useState(0);
  const [pricing, setPricing] = useState(null); // { currency, currencySource, plans: [...] }
  // The server knows who had the trial already: offered only where it says so.
  const trialPlan = pricing?.plans?.find(p => p.trialEligible && p.trialDays);
  const [pricingLoading, setPricingLoading] = useState(false);
  const [pricingError, setPricingError] = useState(null);
  // Why the last sign-in granted nothing; on open, that a 2.25.0 address sign-in needs the code.
  const [signInNotice, setSignInNotice] = useState(() => (
    useSettingsStore.getState().billingCodeSignInNeeded ? t('settings.billing.codeSignInNeeded') : null
  ));
  // The browser takes the payment and nothing tells this app, so it says how the plan gets here.
  const [checkoutOpened, setCheckoutOpened] = useState(() => (
    !inStore && Date.now() - (useSettingsStore.getState().lifecycleCheckoutAt || 0) < CHECKOUT_FRESH
  ));
  // Email-code sign-in: the address the code went to (null = no code asked for yet).
  const [codeFor, setCodeFor] = useState(null);
  // The first live request for this address (its mail counts too) and the latest (the watch
  // runs 10 minutes from it). Only mail sent after the first is read for the code. `requests`:
  // this computer's live requests (`{id, at}`, the newest 3, each live 10 minutes from its own
  // start); their refs (`requestIds`) go to the watch, which reads only mail naming one, and to
  // verify, so the server never takes another device's code here.
  // Held in a ref: only the next request and the verify read it, never the render.
  const codeAskRef = useRef({ email: null, since: 0, startedAt: 0, requestIds: [], requests: [] });
  const setCodeAsk = useCallback((ask) => { codeAskRef.current = ask; }, []);
  const [waitFor, setWaitFor] = useState(null); // those refs, asked for in this window
  const [code, setCode] = useState('');
  // The daemon is still looking for the mail (false once its 10 minutes ran out or it stopped).
  const [codeLookingFor, setCodeLookingFor] = useState(false);
  const [codeBusy, setCodeBusy] = useState(false);
  const [codeError, setCodeError] = useState(null);

  const inflightRef = useRef(false);
  const refreshPromiseRef = useRef(null);
  const clientInfoRef = useRef(null);
  const lastRefreshRef = useRef(0);
  const visibleRef = useRef(true); // assume visible on mount

  const isPremium = hasPremiumAccess(billingProfile);
  // 'apple' or 'google' while Premium stands on a store subscription: the store manages it, and no
  // address is signed in.
  const soldBy = isPremium ? billingProfile?.store : null;
  const customerId = billingProfile?.customerId;
  const activeClients = billingProfile?.activeClients || [];
  const clientLimit = billingProfile?.clientLimit || 5;
  const activeClientCount = billingProfile?.activeClientCount || 0;
  const currentClientId = billingProfile?.currentClientId || clientInfoRef.current?.clientId;

  // Derived sign-in state — must be declared before any effects that reference it
  const isSignedIn = isPremium && !!billingEmail;
  const signInDisabled = syncing || !selectedEmail || cooldownRemaining > 0;
  const signInLabel = syncing ? t('settings.billing.signing')
    : cooldownRemaining > 0 ? t('settings.billing.waitS', { cooldownRemaining })
    : t('settings.billing.signPremium');
  const statusLabel = !billingProfile?.hasSubscription ? t('settings.billing.free')
    : billingProfile.status === 'active' ? t('settings.billing.premium', { billingProfile: billingProfile.interval === 'year' ? tr('settings.billing.yearly') : tr('settings.billing.monthly') })
    : billingProfile.status === 'trialing' ? t('settings.billing.premiumTrial')
    : billingProfile.status === 'past_due' ? t('settings.billing.premiumPastDue')
    : billingProfile.status === 'canceled' ? t('settings.billing.canceled')
    : billingProfile.status || t('insights.unknown');

  // Load client info once
  useEffect(() => { getClientInfo().then(info => { clientInfoRef.current = info; }); }, []);

  // A pricing answer can land after the screen is gone.
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  // Pass email/customerId so server can check trial eligibility
  const loadPricing = useCallback(async (email, id = customerId) => {
    setPricingLoading(true);
    setPricingError(null);
    try {
      const res = await fetchPricing({ email: email || billingEmail, customerId: id });
      if (mountedRef.current) setPricing(res);
      // Share the resolved currency with the feature overlays — they must never
      // quote a different one than the plan cards right here.
      const record = pricingRecord(res);
      if (record) useSettingsStore.getState().setPremiumPricing(record);
    } catch (e) {
      // The API answers 503 with a bare code (`pricing_unavailable`) and no prose.
      const msg = e.message || '';
      if (mountedRef.current) setPricingError(/\s/.test(msg) ? msg : t('settings.billing.billingServiceTemporarilyUnavailable'));
    } finally {
      if (mountedRef.current) setPricingLoading(false);
    }
  }, [billingEmail, customerId]);

  // Fetch pricing on mount (only when not premium — plan cards are hidden for premium users)
  useEffect(() => {
    if (!inStore && !isPremium && !pricing && !pricingLoading) loadPricing();
  }, [isPremium]);

  // Cooldown ticker — count down when rate-limited or in manual cooldown
  useEffect(() => {
    const id = setInterval(() => {
      const rlUntil = getBillingRateLimitedUntil();
      const cooldownUntil = lastRefreshRef.current + MANUAL_REFRESH_COOLDOWN;
      const until = Math.max(rlUntil, cooldownUntil);
      const remaining = Math.max(0, Math.ceil((until - Date.now()) / 1000));
      setCooldownRemaining(remaining);
      if (remaining === 0 && rateLimitMsg) setRateLimitMsg(null);
    }, 1000);
    return () => clearInterval(id);
  }, [rateLimitMsg]);

  // ── Billing API helpers ─────────────────────────────────────────────────────

  // Shared request logic — used by both sign-in and refresh paths
  // `fresh`: a sign-in with a customer id a code just proved. The code is spent, so no
  // cooldown or refresh already on its way may swallow it, and only it takes a device seat.
  const billingRequest = useCallback(async ({ email, customerId, manual = false, fresh = false }) => {
    if (!email && !customerId) return;

    const cooldown = manual ? MANUAL_REFRESH_COOLDOWN : AUTO_REFRESH_COOLDOWN;
    if (!fresh && Date.now() - lastRefreshRef.current < cooldown) return;
    if (!fresh && isBillingRateLimited()) return;
    if (!fresh && inflightRef.current && refreshPromiseRef.current) return refreshPromiseRef.current;

    inflightRef.current = true;
    setSyncing(true);
    setSyncError(null);

    const promise = (async () => {
      try {
        const clientInfo = clientInfoRef.current || await getClientInfo();
        clientInfoRef.current = clientInfo;

        const result = await fetchSubscriptionStatus({
          customerId, email,
          clientId: clientInfo.clientId,
          register: fresh,
          clientName: clientInfo.clientName,
          platform: clientInfo.platform,
          appVersion: clientInfo.appVersion,
          osVersion: clientInfo.osVersion,
        });

        lastRefreshRef.current = Date.now();
        setSyncError(null);
        setRateLimitMsg(null);
        setShowingCached(false);

        if (result.replacedClient) {
          setReplacedNotice(t('settings.billing.replacedDevice', { device: result.replacedClient.clientName || result.replacedClient.clientId }));
          setTimeout(() => setReplacedNotice(null), 8000);
        }

        return result;
      } catch (e) {
        if (e instanceof BillingRateLimitError) {
          setRateLimitMsg(e.message);
          setSyncError(null);
        } else {
          setSyncError(e.message || t('settings.billing.serverUnreachable'));
          setRateLimitMsg(null);
        }
        const currentProfile = useSettingsStore.getState().billingProfile;
        if (currentProfile?.hasSubscription != null) setShowingCached(true);
        return null;
      } finally {
        setSyncing(false);
        inflightRef.current = false;
        refreshPromiseRef.current = null;
      }
    })();

    refreshPromiseRef.current = promise;
    return promise;
  }, [setBillingProfile, setBillingEmail]);

  // Sign in: the customer id the mailed code proved, never the address alone (anyone can type
  // an address).
  const signInWithEmail = useCallback(async (email, customerId) => {
    setSignInNotice(null);
    const result = await billingRequest({ email, customerId, manual: true, fresh: !!customerId });
    if (!result) return; // network/rate-limit paths surface via syncError / rateLimitMsg

    setBillingProfile(result);

    // If the API resolved to a different canonical email, use that
    const resolvedEmail = result.customerEmail || email;
    setBillingEmail(resolvedEmail);
    setSelectedEmail(resolvedEmail);

    // If no premium access, clear the persisted identity so we stay signed out
    if (!hasPremiumAccess(result)) {
      setBillingEmail('');
      setSignInNotice(signInFailureNotice(result));
      // Re-price for this email — trial eligibility is per customer, and the
      // mount fetch ran before we knew who they were. A store has its own prices.
      if (!inStore) loadPricing(resolvedEmail, result.customerId);
    }
  }, [billingRequest, setBillingProfile, setBillingEmail, loadPricing]);

  // Refresh: uses stored billing identity (customerId + email) — only when signed in
  const refreshSignedIn = useCallback(async ({ manual = false } = {}) => {
    const cid = billingProfile?.customerId;
    const email = billingEmail;
    // A 2.25.0 address sign-in has no customer id: it refreshes through its device seat.
    if (!cid && !onPhone) {
      if (!billingProfile?.hasSubscription || !email) return;
      if (Date.now() - lastRefreshRef.current < (manual ? MANUAL_REFRESH_COOLDOWN : AUTO_REFRESH_COOLDOWN)) return;
      lastRefreshRef.current = Date.now();
      await refreshAddressSignIn();
      return;
    }

    const previous = billingProfile;
    const result = await billingRequest({ email, customerId: cid, manual });
    if (!result) return;

    setBillingProfile(result);

    const dropped = premiumDropNotice(previous, result);
    if (dropped) {
      // Same treatment as a sign-in that granted nothing: say why, and drop the
      // stored identity so the UI shows a signed-out state instead of a signed-in
      // one with no access. The OS notification is the half the user sees when
      // this lands while they are looking at anything but this tab.
      setSignInNotice(dropped);
      setBillingEmail('');
      notify(t('settings.billing.noLongerActive'), dropped);
      if (!inStore) loadPricing(result.customerEmail || email);
      return;
    }

    if (result.customerEmail && result.customerEmail !== email) {
      setBillingEmail(result.customerEmail);
    }
  }, [billingEmail, billingProfile, billingRequest, setBillingProfile, setBillingEmail, loadPricing]);

  // Focus refresh — only when signed in and Billing tab is visible
  useEffect(() => {
    const onFocus = () => {
      if (!visibleRef.current) return;
      if (isSignedIn) refreshSignedIn();
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [isSignedIn, refreshSignedIn]);

  // Mount refresh — only when signed in and data is stale
  useEffect(() => {
    if (isSignedIn && (!billingLastChecked || Date.now() - billingLastChecked > STALE_THRESHOLD)) {
      refreshSignedIn();
    }
  }, []);

  // Track visibility (IntersectionObserver for the component root)
  const rootRef = useRef(null);
  useEffect(() => {
    const el = rootRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    const obs = new IntersectionObserver(([entry]) => { visibleRef.current = entry.isIntersecting; }, { threshold: 0.1 });
    obs.observe(el);
    return () => obs.disconnect();
  }, []);

  const handleSignIn = async (address = selectedEmail) => {
    const email = (address || '').trim().toLowerCase();
    if (!email || codeBusy) return;
    setCodeBusy(true);
    setCodeError(null);
    setSignInNotice(null);
    const startedAt = Date.now();
    const asked = newRequestRef();
    try {
      const ref = (await signinStart(email, getLocale(), asked))?.ref ?? asked;
      const prev = codeAskRef.current;
      const live = prev.email === email ? (prev.requests || []).filter(r => startedAt - r.at < CODE_LIFETIME) : [];
      const requests = [...live, { id: ref, at: startedAt }].slice(-3);
      const ask = { email, startedAt, since: requests[0].at, requestIds: requests.map(r => r.id), requests };
      setCodeAsk(ask);
      setWaitFor(ask.requestIds);
      setCodeFor(email);
      setCode('');
      // The daemon looks for the mail from here on, also once this window is gone.
      setCodeLookingFor(!import.meta.env.ARIA_PHONE);
      void startSigninWatch(ask);
    } catch (e) {
      setCodeError(e instanceof BillingRateLimitError
        ? t('settings.billing.tooManyCodes', { minutes: Math.max(1, Math.ceil(e.retryAfterMs / 60000)) })
        : (e.message || t('errors.billingUnreachable')));
    } finally {
      setCodeBusy(false);
    }
  };

  const verifyCode = async (email, typed) => {
    setCodeBusy(true);
    setCodeError(null);
    try {
      const ask = codeAskRef.current;
      const cid = await signinVerify(email, typed.trim(), ask.email === email ? ask.requestIds : []);
      setCodeFor(null);
      setCode('');
      void stopSigninWatch();
      await signInWithEmail(email, cid);
    } catch (e) {
      setCodeError(e.code === 'code_expired' ? t('settings.billing.codeExpired')
        : e.code === 'code_wrong' ? t('settings.billing.codeWrong')
        : (e.message || t('errors.billingUnreachable')));
    } finally {
      setCodeBusy(false);
    }
  };
  // Or the mail's button was pressed, here or on another device.
  useSigninWait(codeFor ? waitFor : null, async (cid) => {
    const email = codeFor;
    setCodeFor(null);
    setCode('');
    void stopSigninWatch();
    await signInWithEmail(email, cid);
  });
  const verifyRef = useRef(verifyCode);
  verifyRef.current = verifyCode;

  const handleVerifyCode = async () => {
    if (!codeFor || codeBusy) return;
    await verifyCode(codeFor, code);
  };

  // While a code is on its way the daemon looks for it in Inbox and Spam (signinCodeWatch);
  // the moment it is found, this window takes it (once, across windows) and signs in.
  const codeForRef = useRef(codeFor);
  codeForRef.current = codeFor;
  const takeCode = useCallback(async (email) => {
    const found = await claimSigninCode(email);
    if (!found) return;
    setCode(found);
    await verifyRef.current(email, found);
  }, []);
  useEffect(() => onSigninWatch(({ email, state } = {}) => {
    if (!email || email !== codeForRef.current) return;
    if (state === 'found') void takeCode(email);
    // Out of time, or stopped from another window: the code can still be typed or asked again.
    if (state === 'expired' || state === 'stopped') setCodeLookingFor(false);
  }), [takeCode]);
  // A watch started in another window, or before Settings last closed, carries on here.
  useEffect(() => {
    let gone = false;
    void signinWatchStatus().then(watch => {
      if (gone || !watch?.email || !(watch.active || watch.found) || codeForRef.current) return;
      // The daemon keeps the refs (oldest first), not each one's age: the oldest counts from the
      // first request, the others from the latest.
      const requestIds = watch.requestIds || [];
      const requests = requestIds.map((id, i) => ({ id, at: i === 0 ? watch.since : watch.startedAt }));
      setCodeAsk({ email: watch.email, since: watch.since, startedAt: watch.startedAt, requestIds, requests });
      setCodeFor(watch.email);
      setCodeLookingFor(!!watch.active);
      codeForRef.current = watch.email;
      if (watch.found) void takeCode(watch.email);
    });
    return () => { gone = true; };
  }, [takeCode]);

  const handleCheckout = async (planId) => {
    setCheckoutError(null);
    setCheckoutLoading(planId);
    const result = await startCheckout({ email: selectedEmail, planId });
    if (result.code === 'already_subscribed') {
      void handleSignIn(selectedEmail);
      setSignInNotice(t('settings.billing.alreadySubscribed'));
    } else if (!result.ok) setCheckoutError(result.error);
    else setCheckoutOpened(true);
    setCheckoutLoading(null);
  };

  // Manage Subscription is where a trial or plan gets cancelled: ask first
  // whether something is wrong that we could fix.
  const [showIssues, setShowIssues] = useState(false);
  // Back from the store's own screen the plan may be cancelled or switched: ask the server at once,
  // not at the next daily check. The answer comes as the billing profile.
  const askOnReturn = useRef(false);
  useEffect(() => {
    const onReturn = () => {
      if (document.hidden || !askOnReturn.current) return;
      askOnReturn.current = false;
      if (onPhone) void fetchSubscriptionStatus({}).catch(() => {});
      else void refreshStorePremium({ now: true });
    };
    document.addEventListener('visibilitychange', onReturn);
    return () => document.removeEventListener('visibilitychange', onReturn);
  }, []);
  const handleManageBilling = async () => {
    setShowIssues(false);
    try {
      if (soldBy) {
        askOnReturn.current = true;
        await openInBrowser(manageUrl(soldBy));
        return;
      }
      const { url } = await createPortalSession(customerId, billingEmail);
      await openInBrowser(url);
    } catch (e) { setSyncError(e.message || t('settings.billing.portalFailed')); }
  };

  const [showLogoutConfirm, setShowLogoutConfirm] = useState(false);
  const [logoutLoading, setLogoutLoading] = useState(false);
  const [logoutToast, setLogoutToast] = useState(null); // { message, type }

  const handleBillingLogout = async () => {
    setLogoutLoading(true);
    let warning = null;
    try {
      const clientInfo = await getClientInfo();
      if ((customerId || onPhone) && billingEmail) {
        await unregisterBillingClient({ customerId, email: billingEmail, clientId: clientInfo.clientId });
      }
    } catch (e) {
      console.warn('[BillingSettings] Unregister failed during logout:', e.message);
      warning = t('settings.billing.seatNotReleased');
    }
    // Always clear local state regardless of server call success
    void stopSigninWatch();
    setCodeFor(null);
    setCode('');
    useSettingsStore.getState().clearBillingProfile();
    setSelectedEmail(suggestedEmail());
    setSyncError(null);
    setSignInNotice(null);
    setLogoutLoading(false);
    setShowLogoutConfirm(false);

    if (warning) {
      setLogoutToast({ message: warning, type: 'warning' });
    } else {
      setLogoutToast({ message: t('settings.billing.signedOutPremiumDevice'), type: 'success' });
    }
  };

  const handleRemoveClient = async (clientId) => {
    setRemovingClientId(clientId);
    try {
      const result = await unregisterBillingClient({ customerId, email: billingEmail, clientId });
      setBillingProfile({ ...billingProfile, ...result });
    } catch (e) { setSyncError(e.message || t('settings.billing.removeDeviceFailed')); }
    finally { setRemovingClientId(null); }
  };

  return (
    <DesktopViewEnv>
    <SettingsPageLayout ref={rootRef}>
      {/* Transient warning banners — cleared immediately on next successful refresh */}
      {rateLimitMsg && (
        <div className="p-3 rounded-lg bg-mail-warning-tint border border-mail-warning/20 text-xs text-mail-warning">
          {rateLimitMsg}
          {showingCached && <span className="block mt-1 text-mail-text-muted">{t('settings.billing.showingLastKnownBillingData')}</span>}
        </div>
      )}
      {!rateLimitMsg && showingCached && (
        <div className="p-3 rounded-lg bg-mail-surface border border-mail-border text-xs text-mail-text-muted">
          {t('settings.billing.showingCachedBillingDataWill')}
        </div>
      )}

      {inStore && !isPremium && (
        <StorePlans chosenPlanId={chosenPlanId} onChoose={setChosenPlanId}
          onPremium={message => setLogoutToast({ message, type: 'success' })} />
      )}

      {/* Current Plan */}
      <BillingPlanView isPremium={isPremium} statusLabel={statusLabel} lines={<>
            {billingProfile?.status === 'trialing' && !billingProfile.cancelAtPeriodEnd && billingProfile?.currentPeriodEnd && (
              <p className="text-xs text-mail-accent-text">
                {t('settings.billing.freeTrialEndsYearlyBilling', { date: formatDate(billingProfile.currentPeriodEnd) })}
              </p>
            )}
            {isPremium && (billingProfile?.status !== 'trialing' || billingProfile.cancelAtPeriodEnd) && billingProfile?.currentPeriodEnd && (
              <p className="text-xs text-mail-text-muted">
                {billingProfile.cancelAtPeriodEnd
                  ? t('settings.billing.accessUntil', { formatDate: formatDate(billingProfile.currentPeriodEnd) })
                  : t('settings.billing.renews', { formatDate: formatDate(billingProfile.currentPeriodEnd) })}
              </p>
            )}
            {billingProfile?.status === 'past_due' && (
              <p className="text-xs text-mail-warning">{t('settings.billing.paymentPastDuePleaseUpdate')}</p>
            )}
      </>}>
        {soldBy ? (
          <ManageSubscriptionButton onClick={() => setShowIssues(true)} hint={t('mobile.premium.manageHint', { store: storeName(soldBy) })} />
        ) : isSignedIn ? (
          /* Signed in: locked email + refresh + sign out */
          <div>
            <div className="flex items-center gap-2 mb-2">
              <div className="flex-1 px-3 py-2 text-sm bg-mail-bg border border-mail-border rounded-lg text-mail-text">
                <Private kind="email">{billingEmail}</Private>
              </div>
              <button onClick={() => refreshSignedIn({ manual: true })} disabled={syncing || cooldownRemaining > 0}
                className="p-2 text-sm text-mail-text-muted hover:text-mail-accent-text rounded-lg hover:bg-mail-accent/10 transition-colors disabled:opacity-50"
                title={t('settings.billing.refreshSubscriptionStatus')}>
                {syncing ? <Loader size={14} className="animate-spin" /> : <RefreshCw size={14} />}
              </button>
            </div>
            <button
              onClick={() => setShowLogoutConfirm(true)}
              disabled={logoutLoading}
              className="flex items-center gap-1.5 text-xs font-medium text-mail-danger hover:opacity-80 transition-colors disabled:opacity-50"
            >
              <LogOut size={12} />
              {t('settings.billing.signOutPremiumDevice')}
            </button>
          </div>
        ) : accountEmails.length === 0 ? (
          <p className="text-xs text-mail-text-muted">
            {t('settings.billing.addEmailAccountFirstSign')}
          </p>
        ) : (
          /* Signed out: account dropdown + sign in */
          <div className="flex flex-wrap gap-2">
            {inStore && <p className="w-full text-xs text-mail-text-muted">{t('mobile.premium.web.prompt')}</p>}
            {/* Like the compose From picker: each account's aliases indent under it. */}
            <div className="flex-1 min-w-[200px]">
              <EmailSelector testId="billing-email" ariaLabel={t('account.emailAddress')}
                value={accountEmails.find(e => e.toLowerCase() === selectedEmail.toLowerCase()) ?? selectedEmail}
                sections={emailRows}
                onChange={email => { setSelectedEmail(email); setSignInNotice(null); }} />
            </div>
            <button onClick={() => handleSignIn()} disabled={signInDisabled || codeBusy || !!codeFor}
              className={`min-w-[140px] px-4 py-2 text-sm font-medium rounded-lg transition-colors disabled:opacity-50 flex items-center justify-center gap-1.5
                ${inStore ? 'text-mail-accent-text border border-mail-border hover:border-mail-accent' : 'bg-mail-accent-fill text-white hover:bg-mail-accent/90'}`}>
              {syncing || (codeBusy && !codeFor) ? <Loader size={14} className="animate-spin" /> : <CreditCard size={14} />}
              <span>{signInLabel}</span>
            </button>
          </div>
        )}
        {codeFor && (!isSignedIn || (!customerId && !onPhone)) && (
          <form className="mt-3 space-y-2" data-testid="billing-code-form"
            onSubmit={e => { e.preventDefault(); handleVerifyCode(); }}>
            <p className="text-xs text-mail-text-muted">{t('gate.mailSent', { email: pa(codeFor, 'email') })}</p>
            {waitFor && <p className="text-xs text-mail-text-muted">{t('gate.thisDevice')} <strong className="font-mono tracking-wider text-mail-text">{waitFor.at(-1)}</strong></p>}
            {codeLookingFor && <p className="text-xs text-mail-text-muted">{t('settings.billing.codeLooking')}</p>}
            <div className="flex gap-2">
              <input type="text" inputMode="numeric" autoComplete="one-time-code" maxLength={12}
                aria-label={t('settings.billing.code')} placeholder={t('settings.billing.code')}
                value={code} onChange={e => setCode(e.target.value)} autoFocus
                className="flex-1 min-w-0 px-3 py-2 text-sm bg-mail-bg border border-mail-border rounded-lg text-mail-text focus:outline-none focus:ring-1 focus:ring-mail-accent" />
              <button type="submit" disabled={codeBusy || !code.trim()}
                className="min-w-[140px] px-4 py-2 text-sm font-medium bg-mail-accent-fill text-white rounded-lg hover:bg-mail-accent/90 transition-colors disabled:opacity-50 flex items-center justify-center gap-1.5">
                {codeBusy ? <Loader size={14} className="animate-spin" /> : null}
                <span>{t('settings.billing.verifyCode')}</span>
              </button>
            </div>
            <div className="flex gap-3">
              <button type="button" disabled={codeBusy} onClick={() => { const to = codeFor; setCodeFor(null); handleSignIn(to); }}
                className="text-xs text-mail-accent hover:underline disabled:opacity-50">{t('settings.billing.newCode')}</button>
              <button type="button" disabled={codeBusy} onClick={() => { setCodeFor(null); setCode(''); setCodeError(null); void stopSigninWatch(); }}
                className="text-xs text-mail-text-muted hover:underline disabled:opacity-50">{t('common.cancel')}</button>
            </div>
          </form>
        )}
        {codeError && !isSignedIn && <p className="text-xs text-mail-danger mt-2" role="alert">{codeError}</p>}
        {checkoutOpened && !signInNotice && !codeFor && !isSignedIn && (
          <p className="mt-3 p-3 rounded-lg bg-mail-accent-tint text-xs font-medium text-mail-text">{t('settings.billing.paidSignIn')}</p>
        )}
        {signInNotice && !isSignedIn && (
          <div className="mt-3 p-3 rounded-lg bg-mail-warning-tint border border-mail-warning/20">
            <p className="text-xs font-medium text-mail-warning">{signInNotice}</p>
            {selectedEmail && <p className="text-[11px] text-mail-text-muted mt-1">{t('settings.billing.checkedEmail', { email: pa(selectedEmail, 'email') })}</p>}
          </div>
        )}
        {syncError && <p className="text-xs text-mail-danger mt-2">{syncError}</p>}
        {billingLastChecked && isSignedIn && <p className="text-xs text-mail-text-muted mt-1">{t('settings.billing.lastSynced', { time: formatTime(billingLastChecked) })}</p>}
      </BillingPlanView>

      <PremiumFeatureList isPremium={isPremium} onNavigate={onNavigate} />

      {/* Early Bird Pricing: it pitches the web subscription, so not where a store sells */}
      {!inStore && !isPremium && (
        <div className="bg-mail-accent-tint border border-mail-accent/20 rounded-xl p-5">
          <div className="flex items-center gap-2 mb-2">
            <span className="text-lg">🐣</span>
            <h4 className="text-sm font-semibold text-mail-text">{t('settings.billing.earlyBirdFamilyPricing')}</h4>
          </div>
          <p className="text-xs text-mail-text-muted mb-3">
            {t('settings.billing.mailvaultEarlyAccessLockDiscounted')}
          </p>
          <div className="flex flex-wrap gap-3 text-xs">
            <div className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-mail-accent/10 text-mail-accent-text">
              <CheckCircle2 size={12} />
              <span>{t('settings.billing.earlyBirdRateLockedLife')}</span>
            </div>
            <div className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-mail-accent/10 text-mail-accent-text">
              <Monitor size={12} />
              <span>{t('settings.billing.up5DevicesPerSubscription')}</span>
            </div>
            {trialPlan && <div className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-mail-accent/10 text-mail-accent-text">
              <Shield size={12} />
              <span>{t(trialPlan.trialForNew ? 'settings.billing.trialNewCustomers' : 'settings.billing.fourteenDayFreeTrial', { days: trialPlan.trialDays })}</span>
            </div>}
          </div>
        </div>
      )}

      {/* Plan Cards — data-driven from /api/billing/pricing.
          A store build must not offer a purchase path outside the store (StorePlans
          above), so every plan surface below is the website's only. Existing
          subscribers still sign in above and keep premium. */}
      {!inStore && !isPremium && pricing?.plans && (() => {
        const planId = pricing.plans.some(p => p.planId === chosenPlanId) ? chosenPlanId : defaultPlanId(pricing.plans);
        const chosenPlan = pricing.plans.find(p => p.planId === planId);
        const mode = pricing.pricingMode;
        const showCurrencyHint = mode === 'fallback' || mode === 'adaptive';
        const hintText = mode === 'adaptive'
          ? t('settings.billing.pricesShownCheckoutConvertLocal', { pricing: pricing.currency.toUpperCase() })
          : mode === 'fallback'
          ? t('settings.billing.charged', { pricing: pricing.currency.toUpperCase() })
          : null;
        return (
          <>
            {showCurrencyHint && hintText && (
              <p className="text-xs text-mail-text-muted">{hintText}</p>
            )}
            <PlanPicker plans={pricing.plans} selectedId={planId} onSelect={setChosenPlanId} name="billing-plan" label={t('onboarding.ctaPlans')} />
            <button onClick={() => handleCheckout(planId)} disabled={!!checkoutLoading || !selectedEmail || !chosenPlan}
              data-testid="billing-checkout"
              className="w-full py-2.5 text-sm font-semibold bg-mail-accent-fill text-white rounded-lg hover:bg-mail-accent-hover transition-colors disabled:opacity-50 flex items-center justify-center gap-1.5">
              {checkoutLoading ? <Loader size={14} className="animate-spin" /> : <ExternalLink size={14} />}
              {planCtaLabel(chosenPlan)}
            </button>
          </>
        );
      })()}
      {!inStore && !isPremium && !pricing && pricingLoading && (
        <div className="flex items-center justify-center py-8 text-mail-text-muted text-xs gap-2">
          <Loader size={14} className="animate-spin" /> {t('settings.billing.loadingPlans')}
        </div>
      )}
      {/* Plans unreachable — never leave the user without a way to subscribe */}
      {!inStore && !isPremium && !pricing && !pricingLoading && pricingError && (
        <div className="settings-section" data-testid="billing-plans-unavailable">
          <h4 className="text-sm font-semibold text-mail-text mb-1">{t('settings.billing.plansCouldNotLoaded')}</h4>
          <p className="text-xs text-mail-text-muted mb-3">{pricingError}</p>
          <div className="flex gap-2">
            <button onClick={() => loadPricing()}
              className="px-4 py-2 text-sm font-medium bg-mail-accent-fill text-white rounded-lg hover:bg-mail-accent/90 transition-colors flex items-center gap-1.5">
              <RefreshCw size={14} /> {t('common.retry')}
            </button>
            <button onClick={() => openInBrowser('https://mailvaultapp.com/pricing.html?utm_source=app&utm_medium=upgrade_button').catch(() => {})}
              data-testid="billing-view-plans-browser"
              className="px-4 py-2 text-sm font-medium border border-mail-border rounded-lg hover:border-mail-accent transition-colors text-mail-text flex items-center gap-1.5">
              <ExternalLink size={14} /> {t('settings.billing.viewPlansBrowser')}
            </button>
          </div>
        </div>
      )}

      {checkoutError && <p className="text-xs text-mail-danger">{checkoutError}</p>}
      {/* emailError removed — dropdown prevents invalid input */}

      {/* Free alternative: share-to-unlock (not where a store sells, non-premium only) */}
      {!inStore && !isPremium && (
        <button
          onClick={() => useBackupStore.getState().setShareUnlock({ emailsBackedUp: 0 })}
          className="w-full flex items-center justify-center gap-2 py-2.5 text-sm font-medium text-mail-accent-text border border-mail-border rounded-lg hover:border-mail-accent transition-colors"
        >
          <Gift size={15} />
          {t('settings.billing.starShareUnlock')}
        </button>
      )}

      {/* Manage Billing — the Stripe portal can change or restart a plan, which
          makes it a purchase mechanism App Review will not accept in-app. */}
      {!IS_APPSTORE_BUILD && billingProfile?.hasSubscription && customerId && (
        <ManageSubscriptionButton onClick={() => setShowIssues(true)} />
      )}
      {/* Signed in by address on 2.25.0: Premium works, but the plan and the device list need
          the Stripe id, which only the emailed code gives. */}
      {!IS_APPSTORE_BUILD && !onPhone && isSignedIn && !customerId && !codeFor && (
        <div className="flex items-center justify-between gap-3 p-3 rounded-lg border border-mail-border">
          <p className="text-xs text-mail-text-muted">{t('settings.billing.manageNeedsCode')}</p>
          <button type="button" onClick={() => handleSignIn(billingEmail)} disabled={codeBusy}
            className="shrink-0 px-3 py-1.5 text-xs font-medium text-mail-accent-text border border-mail-accent/40 rounded-lg hover:bg-mail-accent/10 transition-colors disabled:opacity-50">
            {t('settings.billing.emailMeCode')}
          </button>
        </div>
      )}

      {/* Active Devices */}
      {isPremium && activeClients.length > 0 && (
        <BillingDevicesView count={activeClientCount} limit={clientLimit} notice={replacedNotice}
          removingKey={removingClientId} onRemove={handleRemoveClient}
          devices={activeClients.map(client => ({
            key: client.clientId,
            current: client.clientId === currentClientId,
            phone: client.platform === 'ios' || client.platform === 'android',
            name: client.clientName || client.platform || t('settings.billing.unknownDevice'),
            detail: `${[client.platform, client.appVersion && `v${client.appVersion}`].filter(Boolean).join(' · ')}${client.lastSeenAt ? ` · ${timeAgo(client.lastSeenAt)}` : ''}`,
          }))} />
      )}

      {/* The notes MailVault writes into the inbox about Premium. */}
      <label className="settings-section flex items-start gap-3 cursor-pointer" data-testid="billing-lifecycle-toggle">
        <input type="checkbox" className="custom-checkbox mt-0.5"
          checked={lifecycleMessages !== false}
          onChange={(e) => setLifecycleMessages(e.target.checked)} />
        <span>
          <span className="block text-sm font-semibold text-mail-text">{t('lifecycle.setting.label')}</span>
          <span className="block text-xs text-mail-text-muted">{t('lifecycle.setting.hint')}</span>
        </span>
      </label>

      {/* Feature comparison: where a free version exists. A store build has none (SubscriptionGate). */}
      {!inStore && <div className="settings-section">
        <h4 className="text-sm font-semibold text-mail-text mb-4">{t('settings.billing.whatSIncluded')}</h4>
        <div className="grid grid-cols-2 gap-6">
          <div>
            <p className="text-xs font-semibold text-mail-text-muted uppercase tracking-wide mb-2">{t('settings.billing.free')}</p>
            <ul className="space-y-2">
              {[[Mail, t('settings.billing.freeMail')], [HardDrive, t('settings.billing.freeVault')],
                [Shield, t('settings.billing.freeBackup')], [CreditCard, t('settings.billing.freeRest')]].map(([Icon, text]) => (
                <li key={text} className="flex items-start gap-2 text-xs text-mail-text">
                  <Icon size={12} className="text-mail-text-muted mt-0.5 flex-shrink-0" />{text}
                </li>
              ))}
            </ul>
          </div>
          <div>
            <p className="text-xs font-semibold text-mail-accent-text uppercase tracking-wide mb-2">{t('common.premium')}</p>
            <ul className="space-y-2">
              {[[Clock, t('premium.backupSchedule.title')], [CheckCircle2, t('premium.backupHealth.title')],
                [ArrowLeftRight, t('premium.migration.title')], [Trash2, t('premium.autoCleanup.title')],
                [ImageDown, t('premium.exportImage.title')]].map(([Icon, text]) => (
                <li key={text} className="flex items-start gap-2 text-xs text-mail-text">
                  <Icon size={12} className="text-mail-accent-text mt-0.5 flex-shrink-0" />{text}
                </li>
              ))}
            </ul>
          </div>
        </div>
        <div className="mt-4 pt-3 border-t border-mail-border">
          <PremiumFeaturesLink />
        </div>
      </div>}

      {showIssues && (
        <BillingIssuesDialog
          onClose={() => setShowIssues(false)}
          onContinue={handleManageBilling}
          onReportBug={onReportBug}
        />
      )}

      {/* Premium sign-out confirmation */}
      <ConfirmDialog
        isOpen={showLogoutConfirm}
        onClose={() => !logoutLoading && setShowLogoutConfirm(false)}
        onConfirm={handleBillingLogout}
        title={t('settings.billing.signOutPremium')}
        description={t('settings.billing.signOutHint')}
        confirmLabel={t('settings.billing.signOut')}
        destructive
        loading={logoutLoading}
      />

      {/* Post-logout feedback */}
      {logoutToast && (
        <Toast
          message={logoutToast.message}
          type={logoutToast.type}
          onClose={() => setLogoutToast(null)}
        />
      )}
    </SettingsPageLayout>
    </DesktopViewEnv>
  );
}
