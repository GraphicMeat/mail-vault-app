import {
  accounts,
  freshInstall as base,
  extraMessages as existing,
} from '../../src/demo/aria/workspaceProfile.js';
import { DEFAULT_QUICK_ACTIONS } from '../../src/utils/quickActions';
import { withDirections } from './mobileIndex.js';
export { accounts };

// Sent mail, so opening a note, starring it, or moving it uses the usual mail workflows.
function note(account, uid, daysAgo, subject, text, file) {
  const { id, email } = account;
  return {
    accountId: id,
    mailbox: 'Sent',
    uid,
    daysAgo,
    subject,
    text,
    vault: true,
    from: { name: 'Rowan Marsh', address: email },
    to: email,
    flagged: uid === 801 || uid === 807,
    attachment: file && { name: file, mimeType: 'application/pdf', size: 589 },
  };
}
const [studio, personal, billing, family, travel] = accounts;
export const extraMessages = [
  ...existing.map(withDirections),
  note(
    studio,
    801,
    1,
    '#Studio Print deadline',
    'Send the warmer artwork to Nell by Thursday. Skewer starts printing on Friday.',
  ),
  note(
    studio,
    802,
    4,
    '#Studio Type samples',
    'Ask Priya for a condensed cut of Brisket Sans for the back label.',
  ),
  note(
    travel,
    803,
    2,
    'Copenhagen station map',
    'Meet by the west entrance. https://northline.example/stations/copenhagen',
  ),
  note(studio, 804, 7, 'Paper stock samples', 'Compare the uncoated options at https://skewer.example/paper'),
  note(
    billing,
    805,
    3,
    'Studio receipts',
    'Include the proofing costs in the next statement.',
    'proofing-receipt.pdf',
  ),
  note(studio, 806, 6, 'Approved artwork', 'Keep this copy with the print order.', 'round-three.pdf'),
  note(family, 807, 1, 'Sunday lunch', 'Bring bread and pick up the prints for Iris on the way.'),
  note(
    personal,
    808,
    5,
    'Library pickup',
    'Collect the reserved books from the front desk. Bring my library card.',
  ),
];
const configured = {
  ...base,
  settingsAdvanced: true,
  searchHistory: ['from:"Ana Brandt" has:attachment', 'Copenhagen', 'subject:invoice', 'is:starred'],
  recentSearchesCollapsed: false,
  quickActions: {
    ...DEFAULT_QUICK_ACTIONS,
    defaults: {
      ...DEFAULT_QUICK_ACTIONS.defaults,
      selection: {
        ...DEFAULT_QUICK_ACTIONS.defaults.selection,
        selectionActionLimit: 4,
        entries: [
          'markRead',
          'markUnread',
          'move',
          'deleteServer',
          'archive',
          'unarchive',
          'deleteEverywhere',
          'export',
          'snooze',
        ].map((action) => ({ id: action, action })),
      },
    },
  },
  sidebarAccounts: 'list',
  sidebarFolders: 'tree',
  sidebarStyle: 'list',
  sidebarDensity: 'compact',
  sidebarShortcutsAt: 'bottom',
  sidebarFooter: true,
  sidebarHidden: { links: true, version: true, progress: true },
  folderIconStyle: 'theme',
  foldedAccounts: {},
  collapsedAccountGroups: { Personal: true },
  sidebarBackupStatusLocation: 'hidden',
  accountRowMarks: { tint: false, bar: false, sidebar: true },
  listPreviewLines: 1,
  emailRowHighlight: 'selection',
  threadSortOrder: 'newest-first',
};

const profile = globalThis.__MV_PROFILE__ || 'studio';
const regular = ['regular', 'empty', 'free'].includes(profile);
export const freshInstall = {
  ...(regular ? { ...base, settingsAdvanced: false, searchHistory: [], hideViewMail: false } : configured),
  ...(profile === 'migrated'
    ? { settingsAdvanced: undefined, sidebarDensity: 'comfortable', listPreviewLines: 2 }
    : {}),
  ...(profile === 'limit' ? { billingEmail: studio.email } : {}),
  ...(profile === 'delay' ? { sendDelay: 10, undoSendDelay: 10, undoSendEnabled: true } : {}),
  ...(globalThis.__MV_BILLING__ ? { billingProfile: globalThis.__MV_BILLING__ } : {}),
  // The help pages (scripts/help-shots.mjs) show what a new installation does.
  ...(globalThis.__MV_HELP__ ? { threadSortOrder: 'oldest-first', holdExternalContent: !!globalThis.__MV_PHONE__ } : {}),
  // Only the installation profile uses the native phone's one-tap delete default.
  confirmBeforeDelete: !((regular || globalThis.__MV_HELP__) && globalThis.__MV_PHONE__),
};
if (profile === 'media') {
  freshInstall.holdExternalContent = true;
  const from = { name: 'Nell Okafor', address: 'nell@smokehouse.design' };
  extraMessages.push(
    {
      accountId: studio.id,
      uid: 951,
      subject: 'Private proof · locked sample',
      text: 'Fictional encrypted message',
      threadId: 'locked',
      from,
      vault: true,
    },
    {
      accountId: studio.id,
      uid: 952,
      subject: 'Private proof · readable sample',
      text: 'This is the unlocked state of a fictional sample. The press proof is ready.',
      threadId: 'unlocked',
      from,
      vault: true,
    },
    {
      accountId: studio.id,
      uid: 953,
      subject: 'Studio image · permission request',
      text: 'Here is the print sample. Allow images to see the swatch.',
      threadId: 'external',
      from,
      vault: true,
      htmlContent:
        '<p>Allow images to see our new swatch. This example uses a local copy.</p><img width="160" height="90" alt="Studio swatch" src="https://studio.example/demo-swatch.png">',
      multipartAlternative: true,
    },
    {
      accountId: billing.id,
      uid: 954,
      subject: 'Proof estimate · revised',
      text: 'Can you approve the new estimate?',
      threadId: 'mixed',
      from,
      vault: true,
      messageId: '<mixed-account-1@studio.example>',
    },
    {
      accountId: billing.id,
      uid: 955,
      mailbox: 'Sent',
      subject: 'Re: Proof estimate · revised',
      text: 'Yes. Add it to the invoice.',
      to: from.address,
      threadId: 'mixed',
      from: { name: billing.name, address: billing.email },
      vault: true,
      inReplyTo: '<mixed-account-1@studio.example>',
      references: ['<mixed-account-1@studio.example>'],
    },
    {
      accountId: studio.id,
      uid: 956,
      subject: 'Proof estimate · revised',
      text: 'I sent the new estimate to accounts. Please check the final press date with them.',
      threadId: 'mixed',
      from,
      vault: true,
      inReplyTo: '<mixed-account-1@studio.example>',
      references: ['<mixed-account-1@studio.example>'],
    },
  );
  extraMessages.push({
    accountId: studio.id,
    uid: 950,
    daysAgo: 0,
    subject: 'København · Brød & café',
    text: 'Labas, Živile! 見本です。',
    htmlContent:
      '<p>Labas, Živile! 見本です。</p><p>Here is the print sample.</p><img width="80" height="80" alt="Apricot swatch" src="cid:proof-swatch"><blockquote>Could we try the warmer version?</blockquote><p>Thanks,<br>Ana</p>',
    threadId: 'media',
    multipartAlternative: true,
    vault: true,
    unread: true,
    from: { name: 'Ana Brandt', address: 'ana@sizzlemedia.co' },
    attachments: [
      {
        name: 'apricot.png',
        mimeType: 'image/png',
        size: 68,
        contentId: 'proof-swatch',
        isInline: true,
        contentBase64:
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4uq4SAAS4Ah2nqlsPAAAAAElFTkSuQmCC',
      },
    ],
  });
}
