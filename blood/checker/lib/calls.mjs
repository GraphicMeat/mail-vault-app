/** A call as it is kept and compared: no secrets, and long lists and texts by their size only. */
export function short(value, name = '') {
  if (/^(password|token|secret|accessToken|refreshToken)$/i.test(name)) return '(secret)';
  if (Array.isArray(value)) return value.length > 8 ? `(${value.length} items)` : value.map(v => short(v));
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(k => [k, short(value[k], k)]));
  if (typeof value === 'string' && value.length > 200) return `(${value.length} letters)`;
  // A moment in time, in milliseconds: no two runs have the same.
  if (typeof value === 'number' && value > 1e12) return '(time)';
  return value;
}

/** Programs in Blood reach the daemon only, so `shell` calls are kept apart: each needs a daemon call or a reason. */
export const keep = calls => calls.map(({ via, method, params }) => ({ via: via || 'daemon', method, params: short(params) }));
export const callLines = actions => '{\n' + Object.entries(actions).map(([name, calls]) => `  ${JSON.stringify(name)}: [${calls.map(c => '\n    ' + JSON.stringify(c)).join(',')}]`).join(',\n') + '\n}\n';
