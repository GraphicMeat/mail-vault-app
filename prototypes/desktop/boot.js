const query = new URLSearchParams(location.search);
const phone = query.get('layout') === 'phone' || query.has('screen');
const choices = ['studio', 'regular', 'migrated', 'free', 'expired', 'limit', 'empty', 'delay', 'media'];
const profile = choices.find((name) => name === query.get('profile')) || 'studio';
globalThis.__MV_PHONE__ = phone;
globalThis.__MV_MOBILE_OS__ = phone ? (query.get('os') === 'android' ? 'android' : 'ios') : null;
globalThis.__MV_PLATFORM__ = phone
  ? 'phone'
  : ['mac', 'windows', 'linux'].includes(query.get('platform'))
    ? query.get('platform')
    : navigator.platform?.startsWith('Win')
      ? 'windows'
      : navigator.platform?.startsWith('Mac')
        ? 'mac'
        : 'linux';
globalThis.__MV_STORE__ = query.get('channel') === 'store';
globalThis.__MV_GATE__ = globalThis.__MV_STORE__ && query.get('gate') === '1';
globalThis.__MV_PROFILE__ = profile;
globalThis.__MV_HELP__ = query.has('help');
globalThis.__MV_PROFILE_DB__ = '-review-7-' + (phone ? 'mobile-' : 'desktop-') + profile;
const clients = ['Studio Mac', 'Studio iPhone', 'Home computer'].map((clientName, i) => ({
  clientId: 'demo-' + i,
  clientName,
  platform: ['macos', 'ios', 'windows'][i],
  lastSeenAt: new Date().toISOString(),
}));
if (['free', 'expired', 'limit', 'empty'].includes(profile)) {
  const active =
    profile === 'limit' ? clients.filter((c) => !sessionStorage.getItem('demo-seat-' + c.clientId)) : [];
  globalThis.__MV_BILLING__ = {
    demo: true,
    hasSubscription: profile === 'limit' || profile === 'expired',
    status: profile === 'expired' ? 'canceled' : profile === 'limit' ? 'active' : 'none',
    currentPeriodEnd: profile === 'expired' ? '2025-01-01T00:00:00Z' : null,
    premiumAccess: profile === 'limit',
    clientAccessGranted: profile === 'limit',
    clientLimit: 3,
    activeClientCount: active.length,
    activeClients: active,
    currentClientId: profile === 'limit' ? 'demo-0' : 'browser-demo',
    interval: 'year',
    customerId: 'demo-customer',
  };
}
