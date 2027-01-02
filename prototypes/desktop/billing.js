// No account or payment request crosses the preview boundary.
export {
  getClientInfo,
  getBillingRateLimitedUntil,
  isBillingRateLimited,
  BillingRateLimitError,
} from '../../src/demo/billingApi.js';
function plans() {
  window.dispatchEvent(new CustomEvent('demo-tests', { detail: 'plans' }));
}
export async function fetchPricing() {
  return {
    currency: 'eur',
    demo: true,
    plans: [
      {
        planId: 'demo-year',
        interval: 'year',
        amount: 2500,
        formattedAmount: '€25',
        monthlyEquivalent: '€2.08',
        trialEligible: true,
        trialDays: 7,
        // Nobody known asks on Free: the trial is named, not promised (website/api/server.js).
        ...(globalThis.__MV_PROFILE__ === 'free' ? { trialForNew: true } : {}),
      },
      { planId: 'demo-month', interval: 'month', amount: 400, formattedAmount: '€4' },
    ],
  };
}
export async function fetchSubscriptionStatus() {
  return (
    globalThis.__MV_BILLING__ || {
      customerId: 'demo-customer',
      premiumAccess: true,
      hasSubscription: true,
      status: 'active',
      interval: 'year',
      demo: true,
    }
  );
}
export async function openInBrowser(url) {
  if (url === 'demo:plans') return plans();
  await window.__MAILVAULT_DEMO__?.backend.invoke('demo_emit_event', {
    event: 'demo:state',
    payload: { type: 'external-link' },
  });
}
export async function createCheckoutSession() {
  return { url: 'demo:plans' };
}
export async function createPortalSession() {
  return { url: 'demo:plans' };
}
export async function unregisterBillingClient({ clientId }) {
  const profile = await fetchSubscriptionStatus();
  const activeClients = (profile.activeClients || []).filter((c) => c.clientId !== clientId);
  if (activeClients.length < profile.activeClients?.length)
    sessionStorage.setItem('demo-seat-' + clientId, 'released');
  return (globalThis.__MV_BILLING__ = { ...profile, activeClients, activeClientCount: activeClients.length });
}
export async function signinStart() {
  plans();
  return { demo: true };
}
export async function signinWait() {
  return null;
}
export async function signinVerify() {
  plans();
  return fetchSubscriptionStatus();
}
export async function redeemActivation() {
  plans();
  return fetchSubscriptionStatus();
}
