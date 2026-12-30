// A settings page whose feature is in MailVault on desktop only (the manifest's `desktopNotice`
// pages: Cleanup, Backup, Time Capsule, Migration): the page's own icon and name over one line,
// "<Feature> is available in MailVault on desktop". A link that names it opens this on the phone.
// `DesktopNoticeCard` is the same card for one section of a page the phone has, and
// `DesktopMoreView` the phone's list of all of them (`features`: `{ id, labelKey, icon }`).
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

export function DesktopMoreView({ title, features }) {
  const t = useT();
  return (
    <SettingsPageLayout>
      <SettingsCard icon={Monitor} title={title} headingClassName="mb-2" data-testid="desktop-more">
        <p className="text-sm text-mail-text-muted mb-4">{t('settings.desktopMore.hint')}</p>
        <ul className="space-y-3">
          {features.map(({ id, labelKey, icon: Icon }) => (
            <li key={id} className="flex items-center gap-3 text-sm text-mail-text">
              <Icon size={16} aria-hidden="true" className="text-mail-text-muted flex-shrink-0" />
              {t(labelKey)}
            </li>
          ))}
        </ul>
      </SettingsCard>
    </SettingsPageLayout>
  );
}

export function DesktopNoticeView(props) {
  return (
    <SettingsPageLayout>
      <DesktopNoticeCard {...props} />
    </SettingsPageLayout>
  );
}
