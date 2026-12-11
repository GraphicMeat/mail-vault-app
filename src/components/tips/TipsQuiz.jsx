import React, { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Check, Undo2 } from 'lucide-react';
import { useT } from '../../i18n/index.js';
import { useSettingsStore } from '../../stores/settingsStore';
import { useThemeStore } from '../../stores/themeStore';
import '../../styles/tips.css';
import { QUIZ_ART, TIPS } from '../../data/tips.js';
import { Dialog } from '../ui/Dialog';
import { Button } from '../ui/Button';
import { DesktopViewEnv } from '../settings/DesktopViewEnv';
import { TipArt } from './TipArt';
import { sidebarOptionNeedsList, useTipContext } from './tipSettings';
import { TipPreview, useOwnPreviewData } from './TipPreview';

const settings = () => useSettingsStore.getState();

// Where someone comes from sets what that app does the same way: its quick
// actions (an existing preset), conversations and swipes. Apple Mail has no
// preset, so only its threads and swipes; "something else" changes nothing.
const FROM = {
  gmail: { preset: 'gmail', threadMode: 'grouped', swipeLeft: 'archive', swipeRight: 'toggleRead' },
  outlook: { preset: 'outlook', threadMode: 'expandable', swipeLeft: 'delete', swipeRight: 'toggleRead' },
  apple: { threadMode: 'expandable', swipeLeft: 'delete', swipeRight: 'toggleRead' },
  other: null,
};

/**
 * The six questions, in order: `read` is the answer the settings give now
 * (preselected), `apply` sets an answer, `watch` the values that answer
 * changes (to list what the quiz changed), `preview` the tips' own sample of
 * an answer (TipPreview's `kind`, for `setting`; `value`: the sample's value
 * for an answer, when it is not the answer itself).
 */
const QUESTIONS = [
  {
    id: 'folders', options: TIPS.flatMap((tip) => tip.groups || []).find((group) => group.setting === 'sidebarFolders').options,
    read: () => settings().sidebarFolders,
    // Tree needs the account list: off while the switcher is on, as in Settings.
    disabled: (value) => sidebarOptionNeedsList('sidebarFolders', value, settings().sidebarAccounts),
    apply: (value) => settings().setSidebarFolders(value),
    watch: ['sidebarFolders'],
    preview: { kind: 'sidebar', setting: 'sidebarFolders' },
  },
  {
    id: 'from',
    options: [
      { value: 'gmail', labelKey: 'quickActions.preset.gmail', hintKey: 'tips.quiz.from.gmailHint' },
      { value: 'outlook', labelKey: 'quickActions.preset.outlook', hintKey: 'tips.quiz.from.outlookHint' },
      { value: 'apple', labelKey: 'tips.quiz.from.apple', hintKey: 'tips.quiz.from.appleHint' },
      { value: 'other', labelKey: 'tips.quiz.from.other', hintKey: 'tips.quiz.from.otherHint' },
    ],
    read: () => 'other',
    apply: (value) => {
      const from = FROM[value];
      if (!from) return;
      const s = settings();
      if (from.preset) s.applyQuickActionPreset(from.preset);
      s.setThreadMode(from.threadMode);
      s.setSwipeAction('left', from.swipeLeft);
      s.setSwipeAction('right', from.swipeRight);
    },
    watch: ['quickActions', 'threadMode', 'swipeLeftAction', 'swipeRightAction'],
    // Tip 6's playground with that app's buttons; Apple Mail has none of its own, so the ones set now.
    preview: { kind: 'quickActions', setting: 'quickActionPreset', value: (value) => FROM[value]?.preset ?? null },
  },
  {
    id: 'reading',
    options: [
      { value: 'three-column', labelKey: 'tips.quiz.reading.beside', hintKey: 'tips.quiz.reading.besideHint' },
      { value: 'two-column', labelKey: 'tips.quiz.reading.below', hintKey: 'tips.quiz.reading.belowHint' },
    ],
    read: () => settings().layoutMode,
    apply: (value) => settings().setLayoutMode(value),
    watch: ['layoutMode'],
    preview: { kind: 'pane', setting: 'layoutMode' },
  },
  {
    // Light and dark only: the desktop theme has no "follow the system".
    id: 'colors',
    options: [
      { value: 'light', labelKey: 'settings.colors.light' },
      { value: 'dark', labelKey: 'settings.colors.dark' },
    ],
    read: () => useThemeStore.getState().theme,
    apply: (value) => useThemeStore.getState().setTheme(value),
    watch: ['theme'],
    preview: { kind: 'theme', setting: 'theme' },
  },
  {
    id: 'read',
    options: [
      { value: 'auto', labelKey: 'tips.quiz.read.auto' },
      { value: 'delay', labelKey: 'tips.quiz.read.delay' },
      { value: 'manual', labelKey: 'tips.quiz.read.manual' },
    ],
    read: () => settings().markAsReadMode,
    // A delay picked over another mode starts at 3 seconds; one already set keeps its own.
    apply: (value) => {
      const was = settings().markAsReadMode;
      settings().setMarkAsReadMode(value);
      if (value === 'delay' && was !== 'delay') settings().setMarkAsReadDelay(3);
    },
    watch: ['markAsReadMode', 'markAsReadDelay'],
    preview: { kind: 'markRead', setting: 'markAsReadMode' },
  },
  {
    id: 'notify',
    options: [
      { value: 'on', labelKey: 'tips.quiz.notify.on', hintKey: 'tips.quiz.notify.onHint' },
      { value: 'off', labelKey: 'tips.quiz.notify.off', hintKey: 'tips.quiz.notify.offHint' },
    ],
    read: () => (settings().notificationSettings?.enabled === false ? 'off' : 'on'),
    apply: (value) => settings().setNotificationEnabled(value === 'on'),
    watch: ['notifications'],
    preview: { kind: 'notification', setting: 'notifications' },
  },
];

const SETTING_KEYS = ['sidebarFolders', 'quickActions', 'threadMode', 'swipeLeftAction', 'swipeRightAction', 'layoutMode', 'markAsReadMode', 'markAsReadDelay'];

/** Every value the quiz can change, to compare and to put back. */
function snapshot() {
  const s = settings();
  return {
    ...Object.fromEntries(SETTING_KEYS.map((key) => [key, s[key]])),
    notifications: s.notificationSettings?.enabled !== false,
    theme: useThemeStore.getState().theme,
  };
}

function restore(before) {
  useSettingsStore.setState(Object.fromEntries(SETTING_KEYS.map((key) => [key, before[key]])));
  settings().setNotificationEnabled(before.notifications);
  useThemeStore.getState().setTheme(before.theme);
}

/**
 * One answer. `disabled`: the settings cannot take it now; it says why instead of its hint.
 * `onFocusAnswer(value | null)`: keyboard focus came to it or left it.
 */
function Choice({ option, on, disabled = false, onPick, onFocusAnswer }) {
  const t = useT();
  const hintKey = disabled ? 'workspace.sidebarFoldersNeedsList' : option.hintKey;
  return (
    <button type="button" data-testid="quiz-choice" data-value={option.value} aria-pressed={on} disabled={disabled}
      onClick={() => onPick(option.value)} onFocus={() => onFocusAnswer(option.value)} onBlur={() => onFocusAnswer(null)}
      className={`flex items-start gap-3 w-full text-left rounded-xl border px-3.5 py-3 transition-colors
        focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-mail-accent disabled:opacity-50 disabled:cursor-default
        ${on ? 'border-mail-accent bg-mail-accent-tint' : `border-mail-border bg-mail-bg ${disabled ? '' : 'hover:border-mail-border-strong'}`}`}>
      <span className="flex-1 min-w-0">
        <span className="block text-sm font-semibold text-mail-text">{t(option.labelKey)}</span>
        {hintKey && <span className="block text-xs text-mail-text-muted">{t(hintKey)}</span>}
      </span>
      {on && <Check size={16} aria-hidden="true" className="flex-none mt-0.5 text-mail-accent-text" />}
    </button>
  );
}

// Samples a person can play in are not hidden from assistive technology (SettingTip's LIVE).
const LIVE = new Set(['quickActions', 'sidebar']);
// The sample region's height, the same on every question: a taller sample is scaled down to it.
export const QUIZ_PREVIEW_PX = 340;

/**
 * Scales what it holds down to `height` when it is taller (never up), from its top centre. A
 * transform: the region never reflows, whatever the sample does inside. Every app window in it is
 * made as tall as the tallest (`--quiz-window-h`, styles/tips.css), so the answers of one question
 * draw one frame and a hover moves no edge.
 */
function FitBox({ height, children }) {
  const inner = useRef(null);
  const [scale, setScale] = useState(1);
  useLayoutEffect(() => {
    const el = inner.current;
    if (!el) return undefined;
    // Layout sizes are unscaled: offsetHeight is the samples' own height.
    const measure = () => {
      // The windows' own heights first, without the shared one, then the tallest for all of them.
      el.style.removeProperty('--quiz-window-h');
      const tallest = Math.max(0, ...[...el.querySelectorAll('[data-testid="mini-workspace"]')].map((win) => win.offsetHeight));
      el.style.setProperty('--quiz-window-h', `${tallest}px`);
      const natural = el.offsetHeight;
      setScale(natural > height ? height / natural : 1);
    };
    measure();
    if (typeof ResizeObserver !== 'function') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [height]);
  return (
    <div ref={inner} data-testid="quiz-fit" className="quiz-fit grid" style={{ transform: scale < 1 ? `scale(${scale})` : undefined, transformOrigin: 'top center' }}>
      {children}
    </div>
  );
}

/**
 * The samples of a question's answers, the tip's own (TipPreview) over the person's own mail, one
 * shown (`value`): an answer the settings cannot take now is drawn as it would look. Every answer's
 * sample is drawn, the others hidden in the same place, so a hover only swaps which shows. The region
 * is one height for the whole quiz (QUIZ_PREVIEW_PX), each question's samples scaled together to fit
 * it: neither a hover nor Next moves anything around it. What happens in a sample stays in it.
 */
function QuizPreview({ question, value, ctx, data }) {
  const { kind, setting, value: sampleOf } = question.preview;
  return (
    <div data-testid="quiz-preview" data-question={question.id} data-value={String(value)} className="mt-1"
      style={{ height: `${QUIZ_PREVIEW_PX}px`, overflow: 'hidden' }}>
      <FitBox key={question.id} height={QUIZ_PREVIEW_PX}>
      <DesktopViewEnv>
        {question.options.map((option) => {
          const shown = option.value === value;
          return (
            <div key={`${question.id}:${option.value}`} data-testid="quiz-sample" data-value={String(option.value)} data-shown={String(shown)}
              aria-hidden={shown && LIVE.has(kind) ? undefined : 'true'} inert={shown ? undefined : ''}
              style={{ gridArea: '1 / 1', visibility: shown ? 'visible' : 'hidden' }}>
              <TipPreview kind={kind} setting={setting} value={sampleOf ? sampleOf(option.value) : option.value}
                disabled={!!question.disabled?.(option.value)} data={data} ctx={ctx} />
            </div>
          );
        })}
      </DesktopViewEnv>
      </FitBox>
    </div>
  );
}

/**
 * "Set it all up now": the customization tips as six questions, one a screen,
 * each a big choice with the tips' own sample under the answers: the answer
 * pointed at or focused, else the one picked. Nothing changes until Finish,
 * which applies every answer at once and ends the daily tips (`tipsDone`); the
 * summary lists what changed, with one Reset all that puts back the values
 * from before.
 */
export function TipsQuiz({ onClose }) {
  const t = useT();
  const ctx = useTipContext();
  const data = useOwnPreviewData();
  const [step, setStepNow] = useState(0);
  const [answers, setAnswers] = useState(() => Object.fromEntries(QUESTIONS.map((q) => [q.id, q.read()])));
  const [hovered, setHovered] = useState(null);
  const [focused, setFocused] = useState(null);
  const [result, setResult] = useState(null);
  const total = QUESTIONS.length;
  const question = QUESTIONS[step];
  // Each question starts on its own answer.
  const setStep = (next) => { setHovered(null); setFocused(null); setStepNow(next); };
  const shown = hovered ?? focused ?? answers[question.id];

  const finish = () => {
    const before = snapshot();
    for (const q of QUESTIONS) {
      if (q.options.some((option) => option.value === answers[q.id])) q.apply(answers[q.id]);
    }
    settings().setTipsDone(true);
    const after = snapshot();
    const changed = QUESTIONS.filter((q) => q.watch.some((key) => JSON.stringify(before[key]) !== JSON.stringify(after[key])));
    setResult({ before, changed, undone: false });
  };

  const changes = useMemo(() => (result?.changed || []).map((q) => ({
    id: q.id,
    text: t('tips.quiz.change', {
      question: t(`tips.quiz.${q.id}.name`),
      answer: t(q.options.find((option) => option.value === answers[q.id]).labelKey),
    }),
  })), [result, answers, t]);

  return (
    <Dialog open onClose={onClose} title={t('tips.quiz.title')} size="xl" data-testid="tips-quiz">
      {result ? (
        <div data-testid="quiz-summary">
          <TipArt art={QUIZ_ART.done.art} still={QUIZ_ART.done.still} testId="quiz-done-art" />
          <h4 className="text-base font-semibold text-mail-text">{t('tips.quiz.done.title')}</h4>
          {changes.length ? (
            <>
              <p className="mt-1 text-sm text-mail-text-muted">{t('tips.quiz.done.changed')}</p>
              <ul className="mt-2 space-y-1">
                {changes.map((change) => (
                  <li key={change.id} data-testid="quiz-change" className="flex items-center gap-2 text-sm text-mail-text">
                    <Check size={14} aria-hidden="true" className="flex-none text-mail-success" />{change.text}
                  </li>
                ))}
              </ul>
            </>
          ) : (
            <p className="mt-1 text-sm text-mail-text-muted">{t(result.undone ? 'tips.quiz.resetDone' : 'tips.quiz.done.nothing')}</p>
          )}
          <p className="mt-3 text-xs text-mail-text-muted">{t('tips.quiz.done.tipsEnd')}</p>
          <div className="mt-5 flex justify-between gap-2">
            {changes.length ? (
              <Button variant="secondary" size="md" data-testid="quiz-reset-all"
                onClick={() => { restore(result.before); setResult({ ...result, changed: [], undone: true }); }}>
                <Undo2 size={14} aria-hidden="true" />{t('tips.quiz.resetAll')}
              </Button>
            ) : <span />}
            <Button variant="primary" size="md" data-testid="quiz-close" onClick={onClose}>{t('common.done')}</Button>
          </div>
        </div>
      ) : (
        <div>
          {/* The answers and the sample scroll; Back and Next stay in sight. One height on every
              question, so Next never resizes the dialog, and the scrollbar's room is kept whether it
              shows or not, so nothing narrows when it comes. */}
          <div data-testid="quiz-body" className="overflow-y-auto [scrollbar-gutter:stable] h-[min(760px,calc(100vh-15rem))] -mx-1 px-1">
            {step === 0 && <TipArt art={QUIZ_ART.intro.art} still={QUIZ_ART.intro.still} testId="quiz-art" />}
            <div data-testid="quiz-progress" className="flex gap-1 mb-4" aria-hidden="true">
              {QUESTIONS.map((q, i) => (
                <i key={q.id} data-done={i <= step ? 'true' : 'false'}
                  className={`flex-1 h-1 rounded ${i <= step ? 'bg-mail-accent-fill' : 'bg-mail-surface-hover'}`} />
              ))}
            </div>
            <div data-testid="quiz-step" className="text-xs text-mail-text-muted">{t('tips.quiz.step', { n: step + 1, total })}</div>
            <h4 data-testid="quiz-question" data-question={question.id} className="mt-1 text-lg font-semibold text-mail-text">
              {t(`tips.quiz.${question.id}.q`)}
            </h4>
            <div role="group" aria-label={t(`tips.quiz.${question.id}.q`)} className="grid gap-2 my-4">
              {question.options.map((option) => (
                // The pointer on an answer shows it, even one that cannot be picked now (a disabled button has no hover).
                <div key={option.value} onMouseEnter={() => setHovered(option.value)} onMouseLeave={() => setHovered(null)}>
                  <Choice option={option} on={answers[question.id] === option.value}
                    disabled={!!question.disabled?.(option.value)} onPick={(value) => setAnswers({ ...answers, [question.id]: value })}
                    onFocusAnswer={setFocused} />
                </div>
              ))}
            </div>
            <QuizPreview question={question} value={shown} ctx={ctx} data={data} />
          </div>
          <div className="flex justify-between mt-4">
            <Button variant="secondary" size="md" data-testid="quiz-back" disabled={step === 0} onClick={() => setStep(step - 1)}>
              {t('common.back')}
            </Button>
            <Button variant="primary" size="md" data-testid="quiz-next" onClick={() => (step < total - 1 ? setStep(step + 1) : finish())}>
              {step < total - 1 ? t('common.next') : t('tips.quiz.finish')}
            </Button>
          </div>
        </div>
      )}
    </Dialog>
  );
}
