// The desktop's Outlook IMAP help (src/components/OutlookImapHelp.jsx) on the phone: shown under an
// Add account failure the engine marked `imapDisabled` (Outlook.com accepted the sign-in but serves
// IMAP only once "Let devices and apps use IMAP" is on). Same copy, picture and links.
import React from 'react';
import { ExternalLink, HelpCircle } from 'lucide-react';
import { useT } from './i18n.js';
import { openExternal } from './settings/MobileViewEnv.jsx';
import { OUTLOOK_IMAP_SETTINGS_URL, OUTLOOK_IMAP_FAQ_URL } from '../utils/outlookImapLinks.js';
import outlookImapSetting from '../assets/help/outlook-imap-setting.webp';

export default function OutlookImapHelp() {
  const t = useT();
  return (
    <div className="mv-outlook-help" data-mv-outlook-help="">
      <p className="mv-outlook-help__title">{t('help.outlookImap.title')}</p>
      <p className="mv-outlook-help__steps">{t('help.outlookImap.steps')}</p>
      <img src={outlookImapSetting} alt={t('help.outlookImap.imageAlt')} width={1210} height={250}
        className="mv-outlook-help__image" />
      <div className="mv-outlook-help__links">
        <button type="button" className="mv-outlook-help__link" onClick={() => openExternal(OUTLOOK_IMAP_SETTINGS_URL)}>
          <ExternalLink size={14} aria-hidden="true" />
          {t('help.outlookImap.open')}
        </button>
        <button type="button" className="mv-outlook-help__link" onClick={() => openExternal(OUTLOOK_IMAP_FAQ_URL)}>
          <HelpCircle size={14} aria-hidden="true" />
          {t('help.outlookImap.faq')}
        </button>
      </div>
    </div>
  );
}
