/** Mirror of src-core `ai::endpoint_is_on_device`: the host is localhost, 127.0.0.0/8 or ::1. */
export function endpointIsOnDevice(url) {
  let parsed;
  try { parsed = new URL(String(url || '').trim()); } catch { return false; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  return host === 'localhost'
    || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
    || host === '[::1]'
    || /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/.test(host);
}
