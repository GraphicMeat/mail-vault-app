import { resolve } from 'node:path';

// The shipping Lessons teach desktop navigation. These practice steps are
// specific to the review build and available only in the mobile layouts.
export default {
  name: 'review-mobile-learning',
  enforce: 'pre',
  resolveId(id) {
    if (id === 'review:mobile-learning') return resolve('prototypes/desktop/MobileLearning.jsx');
  },
  transform(code, id) {
    const insert = (name, pattern, replacement) => {
      const next = code.replace(pattern, replacement);
      if (next === code) this.error('Mobile lessons entry changed in ' + id);
      return 'import { ' + name + " } from 'review:mobile-learning';\n" + next;
    };
    if (id.endsWith('/settings/LessonsCard.jsx'))
      return insert(
        'MobileLessons',
        /if \(import.meta.env.ARIA_PHONE\) return <>[\s\S]*?<\/>;/,
        'if (globalThis.__MV_PHONE__) return <MobileLessons>{children}</MobileLessons>;',
      );
    if (id.endsWith('/settings/DailyTipsSetting.jsx'))
      return insert(
        'MobileTipsSetting',
        /if \(import.meta.env.ARIA_PHONE\) return <DesktopNoticeCard .*?\/>;/,
        'if (globalThis.__MV_PHONE__) return <MobileTipsSetting />;',
      );
    if (id.endsWith('/onboarding/Splash.jsx'))
      return insert(
        'WelcomeLessons',
        '<OnboardingScreen className="onboarding-splash"',
        '$& secondary={globalThis.__MV_PHONE__ ? <WelcomeLessons /> : null}',
      );
    if (id.endsWith('/src/components/EmailList.jsx'))
      return insert(
        'MobileInboxTip',
        '<FollowUpPinnedRows hidden={searchActive} />',
        `$&
        {globalThis.__MV_PHONE__ && !searchActive && !showSearch && !activeViewId && !isExplorer &&
          !editingList && !selectedEmailIds.size && ['UNIFIED','INBOX'].includes(activeMailbox) && <MobileInboxTip />}`,
      );
  },
};
