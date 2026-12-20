import React, { useEffect, useState } from 'react';
import { BookOpen, Check, ChevronRight, List, MailCheck, MoveLeft, X } from 'lucide-react';
import { useT } from '../../i18n';
import { useSettingsStore } from '../../stores/settingsStore';
import { Button } from '../../components/ui/Button';
import { SettingRow } from '../../components/ui/SettingRow';
import { SettingsCard } from '../../components/ui/SettingsForm';
import { ToggleSwitch } from '../../components/ui/ToggleSwitch';
import { Sheet } from './Sheet';
import './mobileLearning.css';

const lessons = [
  {
    id: 'preview',
    titleKey: 'mobile.lessons.preview.title',
    icon: List,
    hintKey: 'mobile.lessons.preview.hint',
    options: [
      [0, 'mobile.lessons.preview.none'],
      [1, 'mobile.lessons.preview.oneLine'],
      [2, 'workspace.twoLineRows'],
    ],
    apply: (value) => useSettingsStore.getState().setListPreviewLines(value),
    saveKey: 'mobile.lessons.preview.save',
    savedKey: 'mobile.lessons.preview.saved',
  },
  {
    id: 'swipe',
    titleKey: 'mobile.lessons.swipe.title',
    icon: MoveLeft,
    hintKey: 'mobile.lessons.swipe.hint',
    options: [
      ['star', 'settings.behavior.swipe.star'],
      ['archive', 'common.archive'],
      ['toggleRead', 'settings.behavior.swipe.toggleRead'],
    ],
    apply: (value) => useSettingsStore.setState({ trackpadSwipeEnabled: true, swipeLeftAction: value }),
    saveKey: 'mobile.lessons.swipe.save',
    savedKey: 'mobile.lessons.swipe.saved',
  },
  {
    id: 'thread',
    titleKey: 'mobile.lessons.thread.title',
    icon: MailCheck,
    hintKey: 'mobile.lessons.thread.hint',
    saveKey: 'mobile.lessons.thread.save',
    savedKey: 'mobile.lessons.thread.saved',
  },
];
const sampleSender = 'Ana Brandt';
const empty = { enabled: false, completed: [], skipDay: null };
const progress = (state) => state.mobileLearning || empty;
const today = () => new Date().toDateString();
function changeProgress(patch) {
  useSettingsStore.setState((state) => ({
    mobileLearning: { ...progress(state), ...patch },
    ...(patch.enabled !== undefined && { tipMessages: patch.enabled }),
  }));
}
function TipSwitch() {
  const t = useT();
  const { enabled, completed } = useSettingsStore(progress);
  const finished = completed.length === lessons.length;
  return (
    <SettingRow
      label={t('tips.setting.label')}
      description={t(finished ? 'mobile.lessons.finished' : 'mobile.lessons.daily')}
    >
      <ToggleSwitch
        label={t('tips.setting.label')}
        active={enabled}
        testId="tips-setting-toggle"
        onClick={() => changeProgress({ ...(finished ? empty : {}), enabled: !enabled })}
      />
    </SettingRow>
  );
}
export function MobileTipsSetting() {
  return (
    <SettingsCard>
      <TipSwitch />
    </SettingsCard>
  );
}

function Practice({ lesson, next, close }) {
  const t = useT();
  const { completed } = useSettingsStore(progress);
  const [picked, setPicked] = useState([]);
  const [saved, setSaved] = useState(false);
  const thread = lesson.id === 'thread';
  const preview = lesson.id === 'preview';
  const messages = [
    ['Ana', 'mobile.lessons.sample.subject'],
    ['Nell', 'mobile.lessons.sample.deadline'],
    ['Rowan', 'mobile.lessons.sample.colors'],
  ];
  const finish = () => {
    if (!thread) lesson.apply(picked[0]);
    const ids = [...new Set([...completed, lesson.id])];
    changeProgress({
      completed: ids,
      skipDay: today(),
      ...(ids.length === lessons.length && { enabled: false }),
    });
    setSaved(true);
  };
  const upcoming = lessons.find((item) => !completed.includes(item.id));
  return (
    <div className="mobile-practice">
      <p>{t(lesson.hintKey)}</p>
      {thread ? (
        <div className="desk-group">
          {messages.map(([sender, subjectKey], index) =>
            saved && picked.includes(index) ? null : (
              <label key={index} className="desk-row">
                {!saved && (
                  <input
                    type="checkbox"
                    checked={picked.includes(index)}
                    onChange={(e) =>
                      setPicked(e.target.checked ? [...picked, index] : picked.filter((i) => i !== index))
                    }
                  />
                )}
                {sender} · {t(subjectKey)}
              </label>
            ),
          )}
        </div>
      ) : (
        <>
          {preview && (
            <div className="mobile-sample">
              <strong>{sampleSender}</strong>
              <span>{t('mobile.lessons.sample.subject')}</span>
              {picked[0] > 0 && <span>{t('mobile.lessons.sample.files')}</span>}
              {picked[0] > 1 && <span>{t('mobile.lessons.sample.checkColors')}</span>}
            </div>
          )}
          {!saved && (
            <div className="desk-group">
              {lesson.options.map(([value, labelKey]) => (
                <button
                  key={value}
                  type="button"
                  className="desk-row"
                  onClick={() => setPicked([value])}
                  aria-pressed={picked[0] === value}
                >
                  {t(labelKey)}
                  {picked[0] === value && <Check size={18} />}
                </button>
              ))}
            </div>
          )}
        </>
      )}
      {saved ? (
        <>
          <p role="status">{t(lesson.savedKey)}</p>
          <p>{t('mobile.lessons.progress', { completed: completed.length, total: lessons.length })}</p>
          {upcoming && (
            <Button variant="primary" size="touch" onClick={() => next(upcoming)}>
              {t('tips.thread.next')}
            </Button>
          )}
          <Button size="touch" onClick={close}>
            {t('common.done')}
          </Button>
        </>
      ) : (
        <Button variant="primary" size="touch" disabled={picked.length !== (thread ? 2 : 1)} onClick={finish}>
          {t(lesson.saveKey)}
        </Button>
      )}
    </div>
  );
}

function LessonIndex({ open }) {
  const t = useT();
  const { completed } = useSettingsStore(progress);
  const [restart, setRestart] = useState('');
  return (
    <div className="mobile-lessons">
      <p data-testid="mobile-lesson-progress">
        {t('mobile.lessons.progress', { completed: completed.length, total: lessons.length })}
      </p>
      {lessons.map(({ id, titleKey, icon: Icon }, index) => (
        <button
          type="button"
          className="mobile-lesson-link"
          data-testid="lesson-row"
          key={id}
          onClick={() => {
            setRestart('');
            open(lessons[index]);
          }}
        >
          <Icon size={18} />
          <span>{t(titleKey)}</span>
          {completed.includes(id) ? (
            <Check size={18} aria-label={t('mobile.lessons.completed')} />
          ) : (
            <ChevronRight size={17} />
          )}
        </button>
      ))}
      <TipSwitch />
      {restart === 'confirm' ? (
        <>
          <p>
            {t('settings.lessons.restartConfirm')} {t('mobile.lessons.restartEnable')}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button size="touch" onClick={() => setRestart('')}>
              {t('common.cancel')}
            </Button>
            <Button
              size="touch"
              data-testid="lessons-restart-yes"
              variant="primary"
              onClick={() => {
                changeProgress({ ...empty, enabled: true });
                setRestart('done');
              }}
            >
              {t('settings.lessons.restartButton')}
            </Button>
          </div>
        </>
      ) : (
        <Button size="touch" data-testid="lessons-restart" onClick={() => setRestart('confirm')}>
          {t('settings.lessons.restart')}
        </Button>
      )}
      {restart === 'done' && (
        <p role="status" data-testid="lessons-restart-done">
          {t('mobile.lessons.restarted')}
        </p>
      )}
    </div>
  );
}

function LessonSheet({ initial, close, back }) {
  const t = useT();
  const [lesson, setLesson] = useState(initial);
  return (
    <Sheet
      title={t(lesson?.titleKey || 'settings.lessons.title')}
      onClose={close}
      onBack={back && lesson ? () => setLesson(null) : undefined}
    >
      {lesson ? (
        <Practice key={lesson.id} lesson={lesson} next={setLesson} close={close} />
      ) : (
        <LessonIndex open={setLesson} />
      )}
    </Sheet>
  );
}
export function WelcomeLessons() {
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button size="touch" variant="ghost" onClick={() => setOpen(true)}>
        {t('settings.lessons.title')}
      </Button>
      {open && <LessonSheet back close={() => setOpen(false)} />}
    </>
  );
}
export function MobileLessons({ children }) {
  const t = useT();
  const [lesson, setLesson] = useState(null);
  return (
    <SettingsCard icon={BookOpen} title={t('settings.lessons.title')} data-testid="settings-lessons">
      <LessonIndex open={setLesson} />
      {children}
      {lesson && <LessonSheet initial={lesson} close={() => setLesson(null)} />}
    </SettingsCard>
  );
}

export function MobileInboxTip() {
  const t = useT();
  const { enabled, completed, skipDay } = useSettingsStore(progress);
  const [day, setDay] = useState(today);
  const [lesson, setLesson] = useState(null);
  useEffect(() => {
    if (!enabled) return;
    const midnight = new Date();
    midnight.setHours(24, 0, 0, 0);
    const update = () => setDay(today());
    const timer = setTimeout(update, midnight.getTime() - Date.now());
    document.addEventListener('visibilitychange', update);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', update);
    };
  }, [enabled, day]);
  const tip = lessons.find((item) => !completed.includes(item.id));
  return (
    <>
      {enabled && skipDay !== day && tip && (
        <div className="mobile-inbox-tip" data-testid="mobile-daily-tip">
          <button type="button" onClick={() => setLesson(tip)}>
            <BookOpen size={17} />
            <span>{t(tip.titleKey)}</span>
          </button>
          <button
            type="button"
            aria-label={t('mobile.lessons.hide')}
            onClick={() => changeProgress({ skipDay: today() })}
          >
            <X size={16} />
          </button>
        </div>
      )}
      {lesson && <LessonSheet initial={lesson} close={() => setLesson(null)} />}
    </>
  );
}
