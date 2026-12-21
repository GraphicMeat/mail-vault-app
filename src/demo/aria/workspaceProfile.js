import { NEW_INSTALL_SIDEBAR_HIDDEN } from '../../utils/sidebarCustomize';
import { hiddenView, warnings } from './examples';
import { accounts as base } from '../workspaceProfile.js';

// Both sides of the comparison start with the same five simulated accounts.

const family = {
  id: '7f7d5d80-4bd3-4f67-9a1a-1d1c00100004',
  name: 'Family',
  email: 'family@marsh.example',
};
const travel = {
  id: '7f7d5d80-4bd3-4f67-9a1a-1d1c00100005',
  name: 'Travel',
  email: 'trips@marsh.example',
};
export const accounts = [...base, family, travel];
const [studio, rowan, billing] = base;
export const freshInstall = {
  sidebarHidden: { ...NEW_INSTALL_SIDEBAR_HIDDEN, views: false },
  hideViewMail: true,
  hideViewMailViews: [hiddenView],
  accountColors: {
    [studio.id]: '#6d28d9',
    [billing.id]: '#c2410c',
    [rowan.id]: '#1d4ed8',
    [family.id]: '#0f766e',
    [travel.id]: '#be123c',
  },
  accountGroupList: ['Personal', 'Work'],
  accountGroups: {
    [rowan.id]: 'Personal',
    [family.id]: 'Personal',
    [travel.id]: 'Personal',
    [studio.id]: 'Work',
    [billing.id]: 'Work',
  },
};

export const extraMessages = [
  ...warnings.map((row) => ({ ...row, accountId: family.id, unread: true, vault: true })),
  {
    accountId: billing.id,
    uid: 603,
    unread: true,
    vault: true,
    daysAgo: 1,
    from: { name: 'Print Studio', address: 'billing@printing.example' },
    subject: 'Invoice for December proofs',
    text: 'The final total includes delivery.',
  },
  {
    accountId: family.id,
    uid: 401,
    unread: true,
    from: { name: 'Alex Marsh', address: 'alex@marsh.example' },
    subject: 'Sunday lunch at ours',
    text: 'Can you bring the bread? We’ll sit down at one. Iris is making the apple cake.',
  },
  {
    accountId: family.id,
    uid: 402,
    daysAgo: 1,
    unread: true,
    from: { name: 'Riverside Library', address: 'loans@riverside.example' },
    subject: 'Your reserved books are ready',
    text: 'We’ve set aside both books at the front desk. Bring your library card when you collect them.',
  },
  {
    accountId: family.id,
    uid: 403,
    daysAgo: 4,
    vault: true,
    from: { name: 'Iris Marsh', address: 'iris@marsh.example' },
    subject: 'Photos from the lake',
    text: 'I finished sorting the summer photos. Let me know which ones you want printed for the album.',
  },
  {
    accountId: travel.id,
    uid: 501,
    unread: true,
    flagged: true,
    from: { name: 'Northline Rail', address: 'tickets@northline.example' },
    subject: 'Your train tickets to Copenhagen',
    text: 'Your seats are together in coach 4. You can show the tickets on your phone.',
    // The one signed message: Appearance > Reading > Signature Display has something to fold.
    htmlContent: '<p>Your seats are together in coach 4. You can show the tickets on your phone.</p><div class="gmail_signature">Northline Rail<br>Ticket office</div>',
  },
  {
    accountId: travel.id,
    uid: 502,
    daysAgo: 2,
    vault: true,
    from: { name: 'Harbour House', address: 'stay@harbourhouse.example' },
    subject: 'Check-in and luggage storage',
    text: 'Your room will be ready at three. You can leave your bags with reception from nine.',
  },
  {
    accountId: travel.id,
    uid: 503,
    daysAgo: 5,
    from: { name: 'Mara Chen', address: 'mara@post.example' },
    subject: 'A few places near the station',
    text: 'The bakery across the canal opens early. There’s also a bike rental shop next door.',
  },
];
