// One recipient list (To/Cc) as "Name <address>, ...". `pa` masks each part
// under privacy mode: the name as 'name', the address as 'email'.
const identity = value => value;

export function formatRecipientLine(list, pa = identity) {
  if (!Array.isArray(list)) return '';
  return list.map(({ name, address } = {}) => {
    if (!address) return pa(name || '', 'name');
    if (!name || name === address) return pa(address, 'email');
    return `${pa(name, 'name')} <${pa(address, 'email')}>`;
  }).filter(Boolean).join(', ');
}
