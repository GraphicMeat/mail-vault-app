import {
  CalendarClock, ShieldCheck, Sparkles, Clock, EyeOff,
  Trash2, ArrowLeftRight, Server, Image, Timer, AlarmClock, Monitor, FileSearch, Gauge, HardDrive, Usb, Paperclip, Bell, DatabaseBackup,
  Shield, Archive, FolderInput, ScrollText,
} from 'lucide-react';
import { IS_APPSTORE_BUILD } from '../utils/buildFlags.js';

/**
 * Every premium feature, once. The onboarding gallery, the Billing list, the
 * Help gallery and the catalog tests all read this array — before it existed
 * the Billing tab listed nothing at all and tracker removal was sold only on
 * the website.
 *
 * `tab` is a `SettingsPage` TAB id and is what the Open button navigates to.
 * `null` means the feature has no settings surface: export-as-image lives in
 * the email viewer, Scheduled Send in Compose, and the device allowance is a
 * property of the plan itself.
 * `shot` is the basename under `src/assets/premium/<locale>/`. `section`: the tab of `tab` the
 * feature lives on, so Open lands there (and peeks in Regular when that page leaves it out).
 * `phone: false`: the phone app does not have it, so the phone does not sell it.
 * `releasedAfter`: the feature is in the app but not in a release newer than that version
 * yet, so the website catalog (scripts/generate-premium-web.py) leaves it out until
 * bump-version.sh stamps a later version. Harmless to leave once released.
 * `inApp`: the words the app uses where they differ from the website's.
 */
export const PREMIUM_FEATURES = Object.freeze([
  { id: 'backup-schedule',  icon: CalendarClock,  titleKey: 'premium.backupSchedule.title',  blurbKey: 'premium.backupSchedule.blurb',  shot: 'premium-backup-schedule',  tab: 'backup', section: 'schedule', phone: false },
  { id: 'backup-health',    icon: ShieldCheck,    titleKey: 'premium.backupHealth.title',    blurbKey: 'premium.backupHealth.blurb',    shot: 'premium-backup-health',    tab: 'backup', section: 'config', phone: false },
  { id: 'external-backup',  icon: DatabaseBackup, titleKey: 'premium.externalBackup.title',  blurbKey: 'premium.externalBackup.blurb',  shot: null,                       tab: 'backup', section: 'config', phone: false },
  { id: 'records-archive',  icon: ScrollText,     titleKey: 'premium.recordsArchive.title',  blurbKey: 'premium.recordsArchive.blurb',  shot: null,                       tab: 'backup', section: 'config', releasedAfter: '2.28.2', phone: false },
  { id: 'cleanup',          icon: Sparkles,       titleKey: 'premium.cleanup.title',         blurbKey: 'premium.cleanup.blurb',         shot: 'premium-cleanup',          tab: 'cleanup', phone: false },
  { id: 'time-capsule',     icon: Clock,          titleKey: 'premium.timeCapsule.title',     blurbKey: 'premium.timeCapsule.blurb',     shot: 'premium-time-capsule',     tab: 'time-capsule', phone: false },
  { id: 'tracker-blocking', icon: EyeOff,         titleKey: 'premium.trackerBlocking.title', blurbKey: 'premium.trackerBlocking.blurb', shot: 'premium-tracker-blocking', tab: 'tracking' },
  { id: 'privacy-mode',     icon: Shield,         titleKey: 'premium.privacyMode.title',     blurbKey: 'premium.privacyMode.blurb',     shot: null,                       tab: null },
  { id: 'auto-cleanup',     icon: Trash2,         titleKey: 'premium.autoCleanup.title',     blurbKey: 'premium.autoCleanup.blurb',     shot: 'premium-auto-cleanup',     tab: 'storage', phone: false },
  { id: 'archive-delete',   icon: Archive,        titleKey: 'premium.archiveDelete.title',   blurbKey: 'premium.archiveDelete.blurb',   shot: null,                       tab: 'backup', section: 'abd', phone: false },
  { id: 'migration',        icon: ArrowLeftRight, titleKey: 'premium.migration.title',       blurbKey: 'premium.migration.blurb',       shot: 'premium-migration',        tab: 'migration', phone: false },
  { id: 'mail-import',      icon: FolderInput,    titleKey: 'premium.mailImport.title',      blurbKey: 'premium.mailImport.blurb',      shot: null,                       tab: 'backup', section: 'restore', releasedAfter: '2.27.0', phone: false },
  { id: 'server-change',    icon: Server,         titleKey: 'premium.serverChange.title',    blurbKey: 'premium.serverChange.blurb',    shot: 'premium-server-change',    tab: 'accounts', phone: false },
  { id: 'export-image',     icon: Image,          titleKey: 'premium.exportImage.title',     blurbKey: 'premium.exportImage.blurb',     shot: 'premium-export-image',     tab: null },
  { id: 'focus-session',    icon: Timer,          titleKey: 'premium.focusSession.title',    blurbKey: 'premium.focusSession.blurb',    shot: 'premium-focus-session',    tab: null },
  { id: 'scheduled-send',   icon: AlarmClock,     titleKey: 'premium.scheduledSend.title',   blurbKey: 'premium.scheduledSend.blurb',   shot: 'premium-scheduled-send',   tab: null },
  { id: 'follow-up-reminder', icon: Bell,       titleKey: 'premium.followUpReminder.title', blurbKey: 'premium.followUpReminder.blurb', shot: null,                    tab: null },
  { id: 'attachment-reminder', icon: Paperclip,   titleKey: 'premium.attachmentReminder.title', blurbKey: 'premium.attachmentReminder.blurb', shot: null,                    tab: 'mail-preferences', section: 'behavior' },
  { id: 'devices',          icon: Monitor,        titleKey: 'premium.devices.title',         blurbKey: 'premium.devices.blurb',         shot: null,                       tab: null },
  { id: 'attachment-search', icon: FileSearch,    titleKey: 'premium.attachmentSearch.title', blurbKey: 'premium.attachmentSearch.blurb', shot: null,                       tab: 'storage' },
  { id: 'fast-multi-folder-search', icon: Gauge, titleKey: 'premium.fastMultiFolderSearch.title', blurbKey: 'premium.fastMultiFolderSearch.blurb', shot: null, tab: 'storage' },
  { id: 'hoarder',          icon: HardDrive,      titleKey: 'premium.hoarder.title',          blurbKey: 'premium.hoarder.blurb',          shot: null,                       tab: 'storage',
    inApp: { titleKey: 'settings.storage.modeHoarder', blurbKey: 'settings.storage.hoarderInApp' } },
  // Not sold in the App Store build, which cannot run from a drive.
  ...(IS_APPSTORE_BUILD ? [] : [
    { id: 'portable',       icon: Usb,            titleKey: 'premium.portable.title',        blurbKey: 'premium.portable.blurb',        shot: null,                       tab: 'portable', phone: false },
  ]),
]);

/** What this app sells: on the phone, only what works there. */
export const soldFeatures = () => PREMIUM_FEATURES.filter((f) => !import.meta.env.ARIA_PHONE || f.phone !== false).map((f) => ({ ...f, ...f.inApp }));
