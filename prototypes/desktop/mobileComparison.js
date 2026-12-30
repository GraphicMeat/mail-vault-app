// The original mobile exceptions in the 202-entry desktop catalog. These
// are settings IDs, not feature IDs. Preserve the baseline even after a fix.
export const mobileComparison = {
  105: [
    'Receive on mobile',
    'The computer generates setup codes. The mobile app imports accounts by scanning them. The demo now offers Import from computer under Devices, during setup and when adding an account.',
    'src/mobile/ImportFromDesktop.jsx · src-mobile-engine/src/rpc.rs:291',
  ],
  112: [
    'Added',
    'The shared phone screen showed a desktop notice. The mobile index can include message bodies. Turn this off to keep subject and sender search while excluding text inside messages.',
    'src-mobile-engine/src/search.rs:291',
  ],
  113: [
    'Added',
    'The same notice hid Premium indexing of downloaded text and Office files. The demo uses a text file. PDF extraction remains unavailable on mobile. Image text has a separate setting on supported platforms.',
    'src-mobile-engine/src/search_attach.rs:1–35',
  ],
  115: [
    'Added',
    'The phone can rebuild its own search database from downloaded mail. The demo shows the rebuild progress and returns to the current offline message count.',
    'src-mobile-engine/src/rpc.rs:239–246',
  ],
  118: [
    'Added',
    'The shared form hid this inside desktop download modes. On mobile each account keeps 1, 3, 6 or 12 months, or all mail with Premium. The demo also offers background downloads and Download now.',
    'src-mobile-engine/src/offline.rs:38–95',
  ],

  10: [
    'Desktop only',
    'This switch controls the Linux window menu bar. Mobile uses the app’s navigation and action sheets.',
  ],
  17: [
    'Desktop only',
    'The badge reports the health of automatic desktop backups. Mobile offline downloads have their own progress indicator.',
    'src/components/settings/WorkspaceSettings.jsx · src/components/sidebar/AccountRows.jsx',
  ],
  37: [
    'Added to mobile',
    'The system chooses the app that opens email links. The app only opens its settings. On a device, registration depends on platform eligibility and system settings.',
    'src/ui/mail/MobileDefaultMail.jsx · src-tauri-mobile/native',
  ],
  38: [
    'Desktop only',
    'Windows and Linux can keep the app in the system tray after closing a window. A phone suspends the app through its own lifecycle.',
  ],
  53: [
    'Desktop only',
    'Desktop can open a separate Compose window. On mobile, Compose opens in the current screen and can be minimized.',
  ],
  59: [
    'Desktop only',
    'The desktop updater manages direct installations. The app store manages mobile updates.',
  ],
  60: [
    'Desktop only',
    'Desktop builds can choose an update channel. The mobile store determines which build is offered.',
  ],
  61: ['Desktop only', 'This runs the desktop updater. Use the mobile app store to check for releases.'],
  74: ['Desktop only', 'Automatic backups run on a computer, so the phone has nothing to report about them.'],
  75: ['Desktop only', 'Automatic backups run on a computer, so the phone has nothing to report about them.'],
  76: ['Desktop only', 'Automatic backups run on a computer, so the phone has nothing to report about them.'],
  80: ['Desktop only', 'The phone checks for mail in the background without keeping a list of its decisions.'],
  142: ['Desktop only', 'The phone has one AI provider, your own endpoint, so there is nothing to choose.'],
  62: [
    'Added to mobile',
    'The same daily lessons as desktop, less the four about a computer.',
    'src/data/tips.js · src-mobile-engine/src/lifecycle.rs',
  ],
  110: [
    'Desktop only',
    'The list shows the queue of the desktop background helper. The phone runs its engine inside the app, and shows a desktop notice here.',
    'src/components/settings/DaemonSettings.jsx',
  ],
  111: [
    'Desktop only',
    'This keeps the desktop helper running continuously. A phone schedules brief background work. Use Download in the background in Storage to control mail downloads.',
  ],
  114: [
    'Added to mobile',
    'Apple devices use Vision for supported images. Android image indexing is unavailable. The browser uses sample text on either system. With Premium and attachment indexing enabled, try “marigold” in Offline search.',
    'src-mobile-engine/src/search_attach.rs · src-mobile-engine/src/ocr.rs',
  ],
  116: [
    'Added to mobile',
    'Choose 1–5 mailboxes to search at once with Premium. The limit applies to offline and server searches. Free searches one mailbox at a time.',
    'src/preview/mobileSearch.js · src-mobile-engine/src/search.rs',
  ],
  117: [
    'Added to mobile',
    'Compare On Demand, Keep Recent, Search index only and Keep everything. Check the offline count and search results after each change.',
    'src/ui/mail/MobileStorage.jsx · src-mobile-engine/src/offline.rs',
  ],
  119: [
    'Desktop only',
    'Desktop can move the vault to a folder or USB drive. Mobile stores downloaded mail inside the app container. Use per-account time ranges or Clear offline mail to control space on this device.',
    'src/components/settings/settingsManifest.js · src/ui/mail/MobileStorage.jsx',
  ],
  120: [
    'Desktop only',
    'The desktop cleanup service runs rules for moving, archiving or deleting old mail. Mobile supports manual mail actions and has no cleanup service.',
  ],
  123: [
    'Added to mobile',
    'Clear local copies while keeping accounts or remove accounts from this device. Both actions require confirmation. In the demo they affect only fictional mail.',
    'src/ui/mail/MobileStorage.jsx · src-mobile-engine/src/offline.rs',
  ],
  136: [
    'Added to mobile',
    'The desktop lessons, opened in the reader. Four about a computer (reading pane, backups, keys, text in PDFs) are left out.',
    'src/data/tips.js · src-mobile-engine/src/lifecycle.rs',
  ],
  137: [
    'Added to mobile',
    'Restarting after confirmation delivers the first lesson again and enables daily tips. The settings you chose stay in place. Reset tour is a separate action.',
    'src/data/tips.js · src-mobile-engine/src/lifecycle.rs',
  ],
  160: [
    'Desktop only',
    'Shows data usage when the pointer rests on an account. A finger has no hover: on the phone the same numbers are in Settings, Data usage.',
  ],
  167: [
    'Desktop only',
    'This is the heading for desktop vault ZIP export and restore. Mobile account transfer carries account configuration, not the vault.',
  ],
  172: [
    'Desktop only',
    'This importer reads local Outlook or Thunderbird mail stores on a computer. The phone can add a mail account or receive setup from desktop.',
  ],
  173: [
    'Desktop only',
    'This shows the desktop vault location. The mobile app uses its private storage. See Storage for downloaded message counts and space used.',
  ],
  175: [
    'Desktop only',
    'The desktop backup job writes to a destination such as an external drive. The phone has no vault backup destination.',
  ],
  176: [
    'Desktop only',
    'The desktop helper schedules vault backups. Background downloads on mobile maintain a working copy of mail.',
  ],
  177: [
    'Desktop only',
    'This sets the interval for the desktop backup scheduler. There is no scheduled mobile backup job.',
  ],
  178: [
    'Desktop only',
    'This selects hours for a timed desktop backup. The phone decides when background downloads can run.',
  ],
  179: [
    'Desktop only',
    'This limits parallel mailbox work during a desktop backup. The phone does not run that job.',
  ],
  181: [
    'Desktop only',
    'The desktop operation verifies a vault copy before deleting server mail. A mobile offline copy cannot provide that guarantee. Moving mail to Archive is a separate action.',
  ],
  182: [
    'Desktop only',
    'These categories belong to the desktop cleanup classifier. Mobile tags and automatic tagging are available separately.',
  ],
  183: [
    'Desktop only',
    'These rules are learned by the desktop cleanup classifier. The mobile engine does not keep its learning history.',
  ],
  184: [
    'Desktop only',
    'Time Capsule records desktop vault snapshots. A mobile offline copy changes as the mailbox changes and has no version history.',
  ],
  194: [
    'Desktop only',
    'This shows past jobs from the desktop mailbox migration tool. Importing account settings on mobile does not migrate stored messages.',
  ],
};

export function mobileReason(id) {
  const number = Number(id.slice(1));
  if (!id.startsWith('S') || !Object.hasOwn(mobileComparison, number)) return;
  const [status, reason, source] = mobileComparison[number];
  const evidence =
    number < 167 && number !== 120
      ? 'src/components/settings/settingsManifest.js:484–505'
      : 'src/components/settings/settingsManifest.js:507–520 · src/preview/transport.js:490–507';
  return { status, reason, source: source || evidence };
}
