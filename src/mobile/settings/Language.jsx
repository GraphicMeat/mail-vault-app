// Settings > Language on the phone: desktop's Language view (it is a tab of General there) as a
// page of its own beside Mail preferences. The nine languages (`mobile.settings.set` `language`,
// loaded at once) and the translation issue report, opened in the system browser.
import React, { useState } from 'react';
import { LanguageView, TranslationIssueReportView } from '../../components/settings/views/LanguageView';
import { translationReportUrl } from '../../utils/translationReport.js';
import { getMobileLocale, loadMobileLocale } from '../i18n.js';
import { daemonCall } from '../transport.js';
import { MobileViewEnv, openExternal } from './MobileViewEnv.jsx';

const APP_VERSION = import.meta.env?.MV_APP_VERSION || '';

export default function Language({ version = APP_VERSION }) {
  const [active, setActive] = useState(getMobileLocale());
  const pick = (code) => {
    setActive(code);
    // A failed write still switches this run; the next launch then follows the system.
    daemonCall('mobile.settings.set', { language: code }).catch(() => {});
    loadMobileLocale([code], code);
  };
  return (
    <MobileViewEnv>
      <LanguageView active={active} onPick={pick}>
        <TranslationIssueReportView initialLang={active}
          onSubmit={({ lang, wrong, fix, where }) => openExternal(translationReportUrl({ lang, version, wrong, fix, where }))} />
      </LanguageView>
    </MobileViewEnv>
  );
}
