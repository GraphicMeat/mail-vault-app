export const hiddenView = 'demo-invoices';
export const examples = [
  { id: hiddenView, name: 'Invoices', icon: 'tag', def: { query: 'invoice' } },
  { id: 'demo-travel', name: 'Travel plans', icon: 'star', def: { query: 'Copenhagen' } },
].map((view, position) => ({ ...view, position, builtin: null }));

// All addresses and destinations in these two safety lessons are reserved.
export const link = {
  level: 'red',
  textContent: 'https://studio-bank.example',
  actualUrl: 'https://redirect.invalid/statement',
  reason: 'The displayed domain differs from the destination.',
};
export const warnings = [
  {
    uid: 601,
    from: { name: 'Statement delivery', address: 'statements@delivery.example' },
    subject: 'Your new statement is available',
    text: 'Open your statement using the secure portal.',
    htmlContent:
      '<p>Open your statement using the secure portal.</p><a href="' +
      link.actualUrl +
      '">' +
      link.textContent +
      '</a>',
    multipartAlternative: true,
  },
  {
    uid: 602,
    from: { name: 'studio-bank.example', address: 'account@unrelated.invalid' },
    subject: 'Please confirm your account details',
    text: 'We need to verify your billing information today.',
  },
];

export function verdicts({ rows = [], linkSafetyEnabled }) {
  const found = {};
  if (linkSafetyEnabled)
    for (const { id, from } of rows) {
      if (from?.address === warnings[0].from.address) found[id] = { _linkAlert: 'red' };
      if (from?.address === warnings[1].from.address) found[id] = { _senderAlert: 'yellow' };
    }
  return { rows: found, trackers: {}, simulated: true };
}
