// The app store of the preview: sample prices, and every purchase approved. Nothing is paid.
const id = (plan) => 'com.mailvault.app.premium.' + plan;
export const storeProducts = async () => [
  { id: id('monthly'), title: 'Monthly', price: '€7.99', priceMicros: 7990000, currency: 'EUR', period: 'P1M' },
  {
    id: id('yearly'),
    title: 'Yearly',
    price: '€59.99',
    priceMicros: 59990000,
    currency: 'EUR',
    period: 'P1Y',
    introOffer: { price: '€0.00', period: 'P2W', paymentMode: 'freeTrial', periodCount: 1 },
  },
];
const premium = { premium: true, source: 'apple', expiresMs: Date.now() + 14 * 86_400_000 };
export const storePurchase = async (productId) => {
  // Behind the subscribe screen the app waits for the plan itself, as a store build gets it.
  if (globalThis.__MV_GATE__) (await import('../../src/hooks/storePremium.js')).takeStoreStatus(premium);
  return { status: 'purchased', platform: 'apple', productId, premium };
};
export const storeRestore = async () => [];
