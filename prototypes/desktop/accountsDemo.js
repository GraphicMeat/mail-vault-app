// The demo's native account bridge only handles its fictional records. Persist
// metadata through accounts.put, never a password or an OAuth access token.
export function accountProfile(row) {
  const provider =
    row.email === 'rowan.marsh@gmail.com'
      ? 'google'
      : row.email === 'trips@marsh.example'
        ? 'microsoft'
        : null;
  return provider && !row.oauth2Provider
    ? { ...row, authType: 'oauth2', oauth2Provider: provider, oauth2Transport: 'imap' }
    : row;
}

export async function accountPatch(backend, method, params) {
  const p = params.patch || params.params || params;
  const { account: prior } = await backend.invoke('accounts.get', { id: p.id });
  if (!prior) throw new Error('errors.accountNotFound');
  const { password, oauth2AccessToken, oauth2RefreshToken, ...fields } = p.fields;
  const entry = accountProfile({ ...prior, ...fields });
  if (password) entry.demoPasswordRevision = (prior.demoPasswordRevision || 0) + 1;
  if (method === 'accounts_switch_transport') entry.oauth2Transport = p.transport;
  for (const key of p.unset || []) entry[key] = null;
  if (
    method === 'accounts.update' &&
    ['imap', 'smtp'].some((leg) => {
      const host = entry[leg + 'Host'];
      const port = Number(entry[leg + 'Port']);
      return !host?.trim() || /offline/i.test(host) || !Number.isInteger(port) || port < 1 || port > 65535;
    })
  )
    throw new Error('Enter a reachable sample server and a valid port.');
  const { version } = await backend.invoke('accounts.put', { entry });
  const metadata = { version, credentialVersion: version, hostChanged: prior.imapHost !== entry.imapHost };
  return method === 'accounts.save'
    ? { ...metadata, accounts: [entry], accepted: [entry.id], skipped: {} }
    : { ...metadata, ok: true, account: entry, connectionCheck: null };
}

export function demoCredentials(accounts) {
  return Object.fromEntries(
    accounts.map((row) => {
      const profile = accountProfile(row);
      const credentials =
        profile.authType === 'oauth2'
          ? { oauth2AccessToken: 'demo-only', oauth2RefreshToken: 'demo-only', oauth2ExpiresAt: 4102444800 }
          : { password: profile.demoPasswordRevision ? 'demo-updated' : 'demo-only' };
      return [profile.id, JSON.stringify({ ...profile, ...credentials })];
    }),
  );
}

// One account has a sample Gravatar. The others show their own colors and
// initials, including when a lookup has no match. No addresses leave the demo.
export function demoPicture(email) {
  if (typeof document === 'undefined' || email !== 'rowan@primecut.studio') return {};
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 96;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#65379a';
  ctx.fillRect(0, 0, 96, 96);
  ctx.fillStyle = '#e2c4fa';
  ctx.beginPath();
  ctx.arc(48, 34, 17, 0, Math.PI * 2);
  ctx.arc(48, 92, 34, 0, Math.PI * 2);
  ctx.fill();
  return { image: canvas.toDataURL('image/png') };
}
