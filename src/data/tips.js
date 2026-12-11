// The daily tips, in the order they are delivered (one a day, from the day
// after a new install adds its first account; src-core/src/lifecycle_mail.rs
// decides when). A tip is `ready` once its text and art are approved; the
// daemon delivers only the leading run of ready tips (`TIPS_READY`), so an
// unapproved tip in the middle holds back every tip after it.
//
// `setting`, `options`, `defaultValue`: a customization tip's one setting,
// each option a value of it, `defaultValue` what Reset restores (a new
// install's default). `introKey`: the line above the options; `settingsAt`: the
// Settings page that holds more like it. `teaserKey`: how the tip before it
// announces it ("Tomorrow: ...").
import tip01 from '../assets/tips/tip-01-archive-vault.webp';
import tip01Still from '../assets/tips/tip-01-archive-vault-still.png';
import tip02 from '../assets/tips/tip-02-folders.webp';
import tip02Still from '../assets/tips/tip-02-folders-still.png';
import tip03 from '../assets/tips/tip-03-reading-pane.webp';
import tip03Still from '../assets/tips/tip-03-reading-pane-still.png';
import tip04 from '../assets/tips/tip-04-conversations.webp';
import tip04Still from '../assets/tips/tip-04-conversations-still.png';
import tip05 from '../assets/tips/tip-05-colors.webp';
import tip05Still from '../assets/tips/tip-05-colors-still.png';
import tip06 from '../assets/tips/tip-06-buttons.webp';
import tip06Still from '../assets/tips/tip-06-buttons-still.png';
import tip07 from '../assets/tips/tip-07-swipes.webp';
import tip07Still from '../assets/tips/tip-07-swipes-still.png';
import tip08 from '../assets/tips/tip-08-mark-read.webp';
import tip08Still from '../assets/tips/tip-08-mark-read-still.png';
import tip09 from '../assets/tips/tip-09-undo-send.webp';
import tip09Still from '../assets/tips/tip-09-undo-send-still.png';
import tip10 from '../assets/tips/tip-10-notifications.webp';
import tip10Still from '../assets/tips/tip-10-notifications-still.png';
import tip11 from '../assets/tips/tip-11-message-list.webp';
import tip11Still from '../assets/tips/tip-11-message-list-still.png';
import tip12 from '../assets/tips/tip-12-backups.webp';
import tip12Still from '../assets/tips/tip-12-backups-still.png';
import quizIntro from '../assets/tips/quiz-intro.webp';
import quizIntroStill from '../assets/tips/quiz-intro-still.png';
import quizDone from '../assets/tips/quiz-done.webp';
import quizDoneStill from '../assets/tips/quiz-done-still.png';

// `art` is an animated WebP; `still` its first frame, shown under reduced motion (TipArt).
export const TIPS = Object.freeze([
  { n: 1, id: 'archive-vault', art: tip01, still: tip01Still, titleKey: 'tips.t1.title', ready: true },
  {
    n: 2, id: 'folders', art: tip02, still: tip02Still, titleKey: 'tips.t2.title', teaserKey: 'tips.t2.teaser', ready: true,
    introKey: 'tips.t2.intro', settingsAt: { tab: 'appearance', section: 'sidebar' },
    setting: 'sidebarFolders', defaultValue: 'tabs',
    options: [
      { value: 'tabs', labelKey: 'tips.t2.tabs', hintKey: 'tips.t2.tabsHint' },
      { value: 'shared', labelKey: 'tips.t2.list', hintKey: 'tips.t2.listHint' },
      { value: 'tree', labelKey: 'tips.t2.tree', hintKey: 'tips.t2.treeHint' },
    ],
  },
  { n: 3, id: 'reading-pane', art: tip03, still: tip03Still, titleKey: 'tips.t3.title', ready: false },
  { n: 4, id: 'conversations', art: tip04, still: tip04Still, titleKey: 'tips.t4.title', ready: false },
  { n: 5, id: 'colors', art: tip05, still: tip05Still, titleKey: 'tips.t5.title', ready: false },
  { n: 6, id: 'buttons', art: tip06, still: tip06Still, titleKey: 'tips.t6.title', ready: false },
  { n: 7, id: 'swipes', art: tip07, still: tip07Still, titleKey: 'tips.t7.title', ready: false },
  { n: 8, id: 'mark-read', art: tip08, still: tip08Still, titleKey: 'tips.t8.title', ready: false },
  { n: 9, id: 'undo-send', art: tip09, still: tip09Still, titleKey: 'tips.t9.title', ready: false },
  { n: 10, id: 'notifications', art: tip10, still: tip10Still, titleKey: 'tips.t10.title', ready: false },
  { n: 11, id: 'message-list', art: tip11, still: tip11Still, titleKey: 'tips.t11.title', ready: false },
  { n: 12, id: 'backups', art: tip12, still: tip12Still, titleKey: 'tips.t12.title', ready: false },
]);

/** The quiz's art: its first screen and its summary. */
export const QUIZ_ART = Object.freeze({
  intro: { art: quizIntro, still: quizIntroStill },
  done: { art: quizDone, still: quizDoneStill },
});

/** How many tips, from tip 1, may be delivered: the leading run of ready ones. */
export const TIPS_READY = (() => {
  const gap = TIPS.findIndex(tip => !tip.ready);
  return gap < 0 ? TIPS.length : gap;
})();

/** The tip a lifecycle row (`tip:<n>`) shows, or null for one this app cannot show. */
export function tipForRow(row) {
  if (row?.kind !== 'tip') return null;
  const n = Number(String(row.id).slice('tip:'.length));
  return Number.isInteger(n) && n >= 1 && n <= TIPS_READY ? TIPS[n - 1] : null;
}

/** The tip that follows tip `n`, when it is ready to come tomorrow. */
export function nextTip(n) {
  return n < TIPS_READY ? TIPS[n] : null;
}
