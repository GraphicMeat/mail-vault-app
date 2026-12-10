// Desktop's Report a bug or suggest a feature dialog (src/components/BugReportDialog.jsx) as a phone
// sheet, opened from Settings > Help. Same deflection ladder: the FAQ, existing Discussions, a new
// public GitHub thread, email to the developer (private), then a feature idea; Discord and X below.
// Email hands `onEmail` a plain-text prefill (bugReportPrefill) for a new message and starts a five
// minute cooldown on that row only, as desktop does. The phone stamps it when compose opens (it has
// no send hook for a report), kept in localStorage so a reopened sheet still counts down.
import React, { useEffect, useState } from 'react';
import { Github, HelpCircle, Lightbulb, Mail, MessagesSquare } from 'lucide-react';
import { useT, getMobileLocale } from './i18n.js';
import { faqUrl } from '../services/faqUrl.js';
import { DISCORD_INVITE, X_PROFILE } from '../utils/communityLinks.js';
import { DiscordLogo, XLogo } from '../components/ui/BrandGlyphs.jsx';
import { Button } from '../components/ui/Button.jsx';
import { openExternal } from './settings/MobileViewEnv.jsx';
import Sheet from './Sheet.jsx';

const GH_DISCUSSIONS = 'https://github.com/GraphicMeat/mail-vault-app/discussions';
const GH_NEW_BUG = `${GH_DISCUSSIONS}/new?category=bug-reports`;
const GH_NEW_IDEA = `${GH_DISCUSSIONS}/new?category=ideas`;
const DEVELOPER = 'prime@graphicmeat.com';
const COOLDOWN_MS = 300_000;
export const BUG_COOLDOWN_KEY = 'mv-bug-report-at';

const readStamp = () => {
  try {
    return Number(globalThis.localStorage?.getItem(BUG_COOLDOWN_KEY)) || 0;
  } catch {
    return 0;
  }
};
const writeStamp = (ms) => {
  try {
    globalThis.localStorage?.setItem(BUG_COOLDOWN_KEY, String(ms));
  } catch {
    // A locked-down WebView: the report still opens, only the cooldown is lost.
  }
};

function formatCountdown(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

/** The new message desktop's email row opens (useComposePrefills.js), as plain text. */
export function bugReportPrefill({ version = '', platform = '', accountCount = 0, provider = 'password' } = {}) {
  const os = platform || globalThis.navigator?.platform || globalThis.navigator?.userAgent || 'Unknown';
  const text = [
    ['System info (auto-collected)', `App version: ${version}`, `Platform: ${os}`, `Accounts: ${accountCount}`, `Active provider: ${provider}`],
    ['What happened?', ''],
    ['Steps to reproduce', '1.', '2.', '3.'],
    ['What you expected instead', ''],
  ].map((lines) => lines.join('\n')).join('\n\n');
  return { to: DEVELOPER, subject: `[Bug Report] MailVault v${version}`, text };
}

export default function BugReport({ version = '', accountCount = 0, provider = 'password', onEmail, onClose }) {
  const t = useT();
  const [, tick] = useState(0);
  const stamp = readStamp();
  // Clamped: a clock moved backwards must not lock the row for hours.
  const remaining = stamp ? Math.min(COOLDOWN_MS, Math.max(0, COOLDOWN_MS - (Date.now() - stamp))) : 0;
  const cooling = remaining > 0;
  useEffect(() => {
    if (!cooling) return undefined;
    const id = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(id);
  }, [cooling]);

  const openAndClose = (url) => () => { openExternal(url); onClose?.(); };
  const faq = faqUrl(getMobileLocale(), 'bug_report');
  const email = () => {
    writeStamp(Date.now());
    onEmail?.(bugReportPrefill({ version, accountCount, provider }));
  };
  const options = [
    { id: 'faq', icon: HelpCircle, title: t('settings.help.faq'), subtitle: t('settings.help.faqSubtitle'), action: t('common.open'), variant: 'subtle', url: faq, onClick: openAndClose(faq) },
    { id: 'discussions', icon: MessagesSquare, title: t('bugReport.browseDiscussions'), subtitle: t('bugReport.someoneMayReportedAskedAlready'), action: t('common.open'), variant: 'subtle', url: GH_DISCUSSIONS, onClick: openAndClose(GH_DISCUSSIONS) },
    { id: 'github', icon: Github, title: t('bugReport.reportGithub'), subtitle: t('bugReport.publicThreadSearchableGetNotified'), action: t('common.open'), variant: 'primary', url: GH_NEW_BUG, onClick: openAndClose(GH_NEW_BUG) },
    {
      id: 'email', icon: Mail, title: t('bugReport.emailDeveloper'),
      subtitle: cooling ? t('bugReport.availableAgainIn', { time: formatCountdown(remaining) }) : t('bugReport.privateAppAccountDetailsFilled'),
      action: t('sidebar.compose'), variant: 'subtle', onClick: email, disabled: cooling,
    },
    { id: 'idea', icon: Lightbulb, title: t('bugReport.suggestFeature'), subtitle: t('bugReport.thingWishMailvaultDidAsk'), action: t('common.open'), variant: 'subtle', url: GH_NEW_IDEA, onClick: openAndClose(GH_NEW_IDEA) },
  ];

  return (
    <Sheet kind="sheet" label={t('bugReport.reportBugSuggestFeature')} onClose={onClose}>
      <div data-mv-bug-report className="mv-bug">
        <div className="mv-sheet__grip" aria-hidden="true" />
        <h2 className="mv-sheet__title">{t('bugReport.reportBugSuggestFeature')}</h2>
        <p className="mv-bug__lead">{t('bugReport.description')}</p>
        <ul className="mv-bug__options">
          {options.map(({ id, icon: Icon, title, subtitle, action, variant, url, onClick, disabled }) => (
            <li key={id} className="mv-bug__option" data-mv-bug-option={id}>
              <Icon size={18} aria-hidden="true" />
              <div className="mv-bug__text">
                <strong>{title}</strong>
                <span>{subtitle}</span>
              </div>
              <Button variant={variant} size="touch" onClick={onClick} disabled={disabled} data-url={url} aria-label={`${action}: ${title}`}>{action}</Button>
            </li>
          ))}
        </ul>
        <p className="mv-bug__note">{t('bugReport.githubThreadIsPublic')}</p>
        <div className="mv-bug__social">
          <Button variant="subtle" size="touch" onClick={openAndClose(DISCORD_INVITE)} data-url={DISCORD_INVITE}>
            <DiscordLogo size={16} />
            {t('bugReport.joinDiscord')}
          </Button>
          <Button variant="subtle" size="touch" onClick={openAndClose(X_PROFILE)} data-url={X_PROFILE}>
            <XLogo size={16} />
            {t('bugReport.followX')}
          </Button>
        </div>
      </div>
    </Sheet>
  );
}
