// A settings page whose feature is in MailVault on desktop only (the manifest's `desktopNotice`
// pages: Cleanup, Backup, Time Capsule, Migration): the page's own icon and name over one line,
// "<Feature> is available in MailVault on desktop". The phone opens it in desktop's place.
// `DesktopNoticeCard` is the same card for one section of a page the phone has (Storage's
// auto-cleanup, Help's lessons), standing where the desktop-only control would be.
import React from 'react';
import { Monitor } from 'lucide-react';
import { SettingsPageLayout, SettingsCard } from '../../ui/SettingsForm';
import { useT } from './viewContext';

export function DesktopNoticeCard({ feature, icon = Monitor }) {
  const t = useT();
  return (
    <SettingsCard icon={icon} title={feature} headingClassName="mb-2" data-desktop-notice>
      <p className="text-sm text-mail-text-muted">{t('settings.desktopNotice', { feature })}</p>
    </SettingsCard>
  );
}

export function DesktopNoticeView(props) {
  return (
    <SettingsPageLayout>
      <DesktopNoticeCard {...props} />
    </SettingsPageLayout>
  );
}
