import React, { useEffect, useRef, useState } from 'react';
import { Check, MousePointer2, Sparkles, Undo2 } from 'lucide-react';
import '../../styles/tips.css';
import { useLifecycleStore } from '../../stores/lifecycleStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { IS_APPSTORE_BUILD } from '../../utils/buildFlags';
import { PremiumOffer } from '../PremiumOffer';
import { useT } from '../../i18n/index.js';
import { DesktopViewEnv } from '../settings/DesktopViewEnv';
import { lessonSettingsRequest } from '../settings/settingsManifest';
import { Button } from '../ui/Button';
import { SettingsTabs } from '../ui/SettingsTabs';
import { TIP_SETTINGS, useTipContext, useTipValue } from './tipSettings';
import { TipPreview, useOwnPreviewData } from './TipPreview';
import { LessonPoints, LessonSigns } from './LessonExplainer';
import { LessonSample } from './LessonSamples';

// A sample that holds controls of its own (the real list rows of the app window samples, the play
// and replay buttons, the backup check) sits under the option's button rather than in it, so no
// button nests in another; a click on it picks the option too, save on a control of the sample.
const OUTSIDE_KINDS = ['sidebar', 'quickActions', 'pane', 'thread', 'theme', 'palette', 'customPalette', 'list',
  'swipe', 'markRead', 'undoSend', 'notification', 'sound', 'backup', 'buttonColours', 'groupRows'];
const OUTSIDE_THE_BUTTON = new Set(OUTSIDE_KINDS);
// The samples a person can use (play with the buttons, swipe a row, undo a send, play a sound, edit
// colours, open the folder panel, fold a conversation): they are not hidden from assistive
// technology as a picture is (their rows stay inert all the same).
const LIVE = new Set(['quickActions', 'swipe', 'sound', 'undoSend', 'customPalette', 'buttonColours', 'sidebar', 'thread']);
const GRID = { 2: 'grid grid-cols-2 gap-3', 3: 'grid grid-cols-3 gap-3' };

/** Sets a tip setting; a write that answers with a promise is done when it settles (the app icon). */
function run(action, onDone, onFail) {
  const result = action();
  if (typeof result?.then === 'function') result.then(onDone, onFail);
  else onDone();
}

const labelOf = (t, option) => (option.labelKey ? t(option.labelKey, option.labelVars) : option.label);
// A group is its setting's, or (lesson 24's Sender tab) only signs under its tab.
const groupId = (group) => group.setting || group.tabKey;

/** Whether a lesson has an option that needs Premium (`premium: true`): that decides its plans. */
export const hasPremiumOption = (tip) => !!tip.groups?.some((group) => group.options?.some((option) => option.premium));

/**
 * One group of a tip: its line above, and its options, each a full-width sample (`columns`: that
 * many to a row). `failed`: its last change could not be made (the setting's `errorKey` says so).
 */
function TipGroup({ group, ctx, data, onApplied, failed, onFailed, readOnly }) {
  const t = useT();
  const entry = TIP_SETTINGS[group.setting];
  const value = useTipValue(group.setting);
  const hintVars = entry.hintVars?.(ctx, t);
  const apply = (option) => {
    // A preview of a tip shows its options; they change nothing.
    if (readOnly) return;
    onFailed(null);
    run(() => entry.write(option.value), () => onApplied(option), () => onFailed(group.setting));
  };
  return (
    <div data-testid="tip-group" data-setting={group.setting} className="mb-4">
      <LessonSigns points={group.points} />
      {group.introKey && <p className="mb-2 text-[13px] font-semibold text-mail-text">{t(group.introKey)}</p>}
      <div data-testid="tip-cards" className={GRID[group.columns] || 'flex flex-col gap-3'}>
        {group.options.map((option, index) => {
          const on = option.value === value;
          const refusal = entry.refusal?.(option.value, ctx) || null;
          const disabled = !!refusal;
          const outside = OUTSIDE_THE_BUTTON.has(option.preview);
          const preview = option.preview && (
            <span data-testid="tip-preview" data-kind={option.preview} aria-hidden={LIVE.has(option.preview) ? undefined : 'true'}
              className={`block px-1 pb-1 ${outside && !disabled ? 'cursor-pointer' : ''}${outside && group.columns ? ' mt-auto' : ''}`}
              onClick={outside && !disabled ? () => apply(option) : undefined}>
              <TipPreview kind={option.preview} setting={group.setting} value={option.value} disabled={disabled} data={data} ctx={ctx}
                hint={!!group.hint && index === 0} />
            </span>
          );
          return (
            <div key={String(option.value)} data-testid="tip-card"
              className={`rounded-[14px] border bg-mail-surface overflow-hidden transition-colors${group.columns ? ' flex flex-col' : ''}
                ${on ? 'border-mail-accent ring-1 ring-mail-accent' : `border-mail-border ${disabled ? 'opacity-50' : 'hover:border-mail-border-strong'}`}`}>
              <button type="button" data-testid="tip-option" data-setting={group.setting} data-value={String(option.value)}
                aria-pressed={on} disabled={disabled} onClick={() => apply(option)}
                className="block w-full text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-mail-accent disabled:cursor-default">
                {/* In a narrow column the hint goes under the name rather than squeezing it, and the
                    samples line up at the cards' feet. */}
                <span className={`flex items-baseline gap-x-2 px-3.5 py-2.5${group.columns ? ' flex-wrap' : ''}`}>
                  <b className="text-sm text-mail-text">{labelOf(t, option)}</b>
                  {option.premium && !ctx.premium && (
                    <span data-testid="tip-option-premium"
                      className="self-center inline-flex items-center gap-1 px-1.5 py-px rounded-full border border-mail-accent/40 bg-mail-accent-tint text-mail-accent-text text-[11px] font-semibold">
                      <Sparkles size={11} aria-hidden="true" />{t('common.premium')}
                    </span>
                  )}
                  {(refusal || option.hintKey) && (
                    <span className={`text-xs text-mail-text-muted${group.columns ? ' order-last basis-full' : ''}`}>{refusal ? t(refusal) : t(option.hintKey, hintVars)}</span>
                  )}
                  {on && <Check size={15} aria-hidden="true" className="ml-auto self-center shrink-0 text-mail-accent-text" />}
                </span>
                {!outside && preview}
              </button>
              {outside && preview}
            </div>
          );
        })}
      </div>
      {failed && entry.errorKey && <p role="alert" className="mt-2 text-xs text-mail-danger">{t(entry.errorKey)}</p>}
    </div>
  );
}

/**
 * A customization tip: one or more groups of options (src/data/tips.js
 * `groups`), each option a full-width sample drawn by the app's own preview
 * over the person's own mail. A click applies it at once; Reset puts every
 * setting the tip touches back to a new install's. An option the app cannot
 * take now is off and says why, its sample drawn as it would look (Settings
 * does the same). A tip with `tabs` shows its groups one at a time under the
 * tab bar (SettingsTabs), each group's `tabKey` its tab, with a line above it that invites a person
 * to try each tab. Open in the reader (`lessonId`, its row), the lesson tells the lifecycle store
 * whether a tab was switched yet, so leaving it untried asks once (`leaveLesson`), and the tab bar
 * is called out from then on until a tab is switched. `readOnly`: a preview of the
 * tip (TipPeekView), whose options and Reset change nothing. Above the options,
 * as the registry asks: what the tip is about (`whatKey`), a link to an earlier
 * tip's preview (`remind`), a gentle Premium line for a free user
 * (`premiumNudgeKey`) and a "try it" card (`tryKey`). A lesson with an option that needs Premium
 * (an option's `premium: true`) says "Premium feature" at the top; for a free user that option
 * carries a Premium badge and the plans sit under the options (Billing in the App Store build and on the phone).
 * A choice made before buying waits in `premium.pendingSetting` and turns on when billing
 * reports Premium (settingsStore). A lesson's live `sample` (LessonSamples: 18's mailbox, 19's
 * view) sits above the options' line, which then asks for the setting under it.
 */
export function SettingTip({ tip, onOpenSettings, readOnly = false, lessonId = null }) {
  // Every Settings link a lesson has goes through lessonSettingsRequest: an Advanced-only page
  // opens in Advanced for that visit, Regular stays the saved choice.
  const openSettingsAt = (target) => onOpenSettings?.(lessonSettingsRequest(target, useSettingsStore.getState().settingsAdvanced));
  const t = useT();
  const ctx = useTipContext();
  const data = useOwnPreviewData();
  const [applied, setApplied] = useState(null);
  const [failed, setFailed] = useState(null);
  // A pending setting that is one of the lesson's own options (lesson 17: attachment search, on by
  // default) says "Saved" only once a Premium option of it was picked here: its value alone is
  // also what a person who chose nothing has. A pending store of its own (lesson 12's
  // `pendingBackupSchedule`) is set only by a pick, so its value is the pick.
  const [pickedPremium, setPickedPremium] = useState(false);
  const pendingSetting = tip.premium?.pendingSetting;
  const groups = tip.groups.filter((group) => !group.setting || (TIP_SETTINGS[group.setting].available?.(ctx) ?? true));
  const settingGroups = tip.groups.filter((group) => group.setting);
  const [tab, setTab] = useState(() => groups[0] && groupId(groups[0]));
  // With one setting, the option it has now; with several, the one last picked here.
  const first = useTipValue(settingGroups[0].setting);
  const named = tip.groups.length === 1 ? tip.groups[0].options.find((option) => option.value === first) : applied;
  const reset = () => {
    if (readOnly) return;
    setFailed(null);
    for (const group of settingGroups) run(() => TIP_SETTINGS[group.setting].reset(), () => {}, () => setFailed(group.setting));
    setApplied(null);
    setPickedPremium(false);
  };
  const onApplied = (group) => (option) => {
    setApplied(option);
    if (group.setting === pendingSetting) setPickedPremium(!!option?.premium);
  };
  const groupOf = (group) => (group.setting ? (
    <TipGroup key={group.setting} group={group} ctx={ctx} data={data} onApplied={onApplied(group)}
      failed={failed === group.setting} onFailed={setFailed} readOnly={readOnly} />
  ) : (
    <div key={groupId(group)} data-testid="tip-group" className="mb-4"><LessonSigns points={group.points} /></div>
  ));
  const open = groups.find((group) => groupId(group) === tab) || groups[0];
  // A delivered lesson with tabs, open in the reader: the leave question watches its tabs.
  const watching = !!(tip.tabs && lessonId && !readOnly);
  useEffect(() => {
    if (!watching) return undefined;
    useLifecycleStore.getState().watchLessonTabs(lessonId);
    return () => useLifecycleStore.getState().unwatchLessonTabs(lessonId);
  }, [watching, lessonId]);
  const called = useLifecycleStore((s) => watching && s.tabsCalled);
  const bar = useRef(null);
  // Called out where it cannot be seen helps nobody: it comes into view with the question. Only
  // the reader scrolls (scrollIntoView would move every scrolling ancestor, the app's frame too),
  // and only when the bar is out of its sight; smoothly unless motion is reduced.
  useEffect(() => {
    const el = bar.current;
    const reader = el?.closest('[data-testid="lifecycle-message"]');
    if (!called || !reader) return;
    const top = el.getBoundingClientRect().top - reader.getBoundingClientRect().top;
    if (top >= 0 && top + el.offsetHeight <= reader.clientHeight) return;
    const target = Math.max(0, reader.scrollTop + top - reader.clientHeight / 3);
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
    if (typeof reader.scrollTo === 'function') reader.scrollTo({ top: target, behavior: reduce ? 'auto' : 'smooth' });
    else reader.scrollTop = target;
  }, [called]);
  const pickTab = (id) => {
    if (id !== (open && groupId(open)) && watching) useLifecycleStore.getState().noteLessonTab();
    setTab(id);
  };
  const pendingValue = useSettingsStore((s) => (pendingSetting ? s[pendingSetting] : null));
  const pending = pendingValue && (!settingGroups.some((group) => group.setting === pendingSetting) || pickedPremium);
  // The option flags decide: a lesson with a Premium option sells it in place to a free user,
  // everywhere but where an app store sells it.
  const premiumOption = hasPremiumOption(tip);
  const storeSells = IS_APPSTORE_BUILD || !!import.meta.env.ARIA_PHONE;
  const plans = premiumOption && !ctx.premium && !storeSells;
  const choosePlan = (planId) => {
    if (readOnly) return;
    useSettingsStore.getState().chooseBillingPlan(planId);
    openSettingsAt({ tab: 'billing' });
  };
  return (
    <div data-testid="tip-options" className="text-sm text-mail-text leading-relaxed">
      {premiumOption && (
        <div className="mb-3">
          <span data-testid="tip-premium-badge"
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border border-mail-accent/40 bg-mail-accent-tint text-mail-accent-text text-[12px] font-semibold">
            <Sparkles size={13} aria-hidden="true" />{t('tips.premiumFeature')}
          </span>
        </div>
      )}
      {tip.whatKey && <p data-testid="tip-backup-what" className="mb-2">{t(tip.whatKey)}</p>}
      <LessonPoints tip={tip} testId="tip-explainer" />
      {tip.introKey && !tip.sample && <p className="mb-3">{t(tip.introKey)}</p>}
      {tip.remind && (
        <p className="mb-3 -mt-1">
          <button type="button" data-testid={`tip-remind-tip${tip.remind.n}`} onClick={() => useLifecycleStore.getState().peekTip(tip.remind.n)}
            className="text-[13px] text-mail-accent-text hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-mail-accent rounded">
            {t(tip.remind.labelKey)}
          </button>
        </p>
      )}
      {tip.premiumNudgeKey && !ctx.premium && (
        <div data-testid="tip-premium-nudge" className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border border-mail-accent/30 bg-mail-accent-tint/40 px-3.5 py-2.5 text-[13px]">
          <Sparkles size={15} aria-hidden="true" className="flex-none text-mail-accent-text" />
          <span className="flex-1 min-w-[12rem]">{t(tip.premiumNudgeKey)}</span>
          {/* With the plans in the tip, they are the way to Premium; without them, Billing. */}
          {!plans && (
            <Button variant="secondary" size="sm" data-testid="tip-see-premium" onClick={() => openSettingsAt({ tab: 'billing' })}>
              {t('tips.seePremium')}
            </Button>
          )}
        </div>
      )}
      {tip.tryKey && (
        <div data-testid="tip-try" className="mb-4 flex items-center gap-2.5 rounded-xl border border-dashed border-mail-accent/50 bg-mail-surface px-3.5 py-2.5 text-[13px]">
          <MousePointer2 data-testid="tip-try-pointer" size={16} aria-hidden="true" className="tip-try-pointer flex-none text-mail-accent-text" />
          <span>{t(tip.tryKey)}</span>
        </div>
      )}
      {/* A live sample (18's mailbox, 19's view) comes before the options' line, which then asks
          for the setting under it. */}
      {tip.sample && (
        <DesktopViewEnv><LessonSample tip={tip} readOnly={readOnly} onOpenSettings={openSettingsAt} /></DesktopViewEnv>
      )}
      {tip.introKey && tip.sample && <p className="mb-3">{t(tip.introKey)}</p>}
      <DesktopViewEnv>
        {tip.tabs && open ? (
          <div className="tip-tabs">
            <p data-testid="tip-tabs-try" className="mb-2 text-center text-[13px] text-mail-text-muted">{t('tips.tryTabs')}</p>
            <SettingsTabs tabs={groups.map((group) => ({ id: groupId(group), label: t(group.tabKey) }))} value={groupId(open)}
              onChange={pickTab} label={t(tip.titleKey)} highlight={called} barRef={bar}>
              {groupOf(open)}
            </SettingsTabs>
          </div>
        ) : groups.map(groupOf)}
      </DesktopViewEnv>
      {tip.premium && !ctx.premium && pending && (
        <p data-testid="tip-pending-schedule" className="-mt-1 mb-3 flex items-center gap-1.5 text-[13px] text-mail-accent-text">
          <Check size={14} aria-hidden="true" className="flex-none" />{t(tip.premium.pendingKey)}
        </p>
      )}
      {plans && (
        <div data-testid="tip-premium-plans" className="mb-4">
          <p className="mb-2 text-[13px] font-semibold">{t(tip.premium?.plansKey || 'tips.premiumPlansIntro')}</p>
          <PremiumOffer className="" onChoose={choosePlan} />
        </div>
      )}
      {/* An app store sells it: Billing, unless the nudge already leads there. */}
      {premiumOption && !ctx.premium && storeSells && !tip.premiumNudgeKey && (
        <div className="mb-4">
          <Button variant="secondary" size="sm" data-testid="tip-see-premium" onClick={() => openSettingsAt({ tab: 'billing' })}>
            {t('tips.seePremium')}
          </Button>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2.5 mt-2 mb-1 text-[12.5px]">
        {/* A Premium setting picked before buying is not on yet: its own line says when it will be. */}
        {named && !(tip.premium && !ctx.premium) && (
          <span data-testid="tip-applied" className="inline-flex items-center gap-1.5 text-mail-success">
            <Check size={14} aria-hidden="true" />{t('tips.isOn', { name: labelOf(t, named) })}
          </span>
        )}
        <Button variant="secondary" size="sm" data-testid="tip-reset" onClick={reset}>
          <Undo2 size={14} aria-hidden="true" />{t('common.reset')}
        </Button>
        {tip.settingsAt && (
          <Button variant="link" size="sm" data-testid="tip-more-settings" onClick={() => openSettingsAt(tip.settingsAt)}>
            {t('tips.moreInSettings')}
          </Button>
        )}
      </div>
      {tip.extraKey && <p data-testid="tip-extra" className="mt-3 text-[13px] text-mail-text-muted">{t(tip.extraKey)}</p>}
    </div>
  );
}
