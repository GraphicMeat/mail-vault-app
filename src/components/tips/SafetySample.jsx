// Lesson 24's live sample (src/data/tips.js `sample: 'safety'`): the warning signs, on made-up emails.
// One email per sign (safetyScenarios.js: a dangerous link, a redirect, an impersonated sender, a
// suspicious sender name, a Reply-To to another domain, trackers, and a clean one), each an Example
// row with the list's own signs after its sender. A click opens it in a reader drawn as the app's:
// the signs before the subject (SenderAlertIcon, ReplyToAlertIcon, LinkAlertIcon, TrackerAlertIcon,
// each with its own dialog), the sender and the body with its flagged links marked. A click on a
// link goes through the app's own rule (activateEmailLink) under the person's settings: Ask first
// shows the real LinkSafetyModal, whose Open anyway opens nothing here; any link that would open
// says so and opens nothing. Trackers read as blocked or loaded as the person has blocking, and Ask
// before loading holds the images back as the reader does. A preview (`readOnly`) is inert.
//
// The sample asks to be tried: a callout at its top, the first email's sign called out (a ring that
// pulses unless motion is reduced) until a sign, a link or a row is clicked, and a hint beside the
// first flagged link of the open email until a link is clicked.
import React, { useMemo, useState } from 'react';
import { MousePointer2, MousePointerClick } from 'lucide-react';
import '../../styles/tips.css';
import { useT } from '../../i18n/index.js';
import { isTrackerBlockingActive, useSettingsStore } from '../../stores/settingsStore';
import { activateEmailLink } from '../../utils/emailLinkActivation';
import { LinkAlertIcon } from '../LinkAlertIcon';
import { SenderAlertIcon } from '../SenderAlertIcon';
import { ReplyToAlertIcon } from '../ReplyToAlertIcon';
import { TrackerAlertIcon } from '../TrackerAlertIcon';
import { LinkSafetyModal } from '../LinkSafetyModal';
import { ExternalContentBar } from '../email/ExternalContentBar';
import { formatDateTime } from '../../utils/dateFormat';
import { ExampleRow, MiniWindow } from './MiniWorkspace';
import { useOwnRowLook } from './sampleRows';
import { useOwnPreviewData } from './TipPreview';
import { safetyBodyStyle, safetyScenarios } from './safetyScenarios';

// The open email under the list: its signs, subject, sender and a few lines with their links.
const READER_PX = 210;
const BODY = 'lesson-safety-body';
const noop = () => {};
const esc = (text) => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
// The first flagged link of a body (the scan's fixture, safetyScenarios.js): its anchor, whole.
const FLAGGED = /<a\b[^>]*\bdata-link-alert="[^"]*"[^>]*>[\s\S]*?<\/a>/;
// What a click on any of these means the person has tried the sample.
const TRIED = 'a[data-href], button, [data-testid="mini-row"]';

/** The body with a hint to try it after its first flagged link (`hint`: its text, or null for none). */
const withHint = (html, hint) => (hint
  ? html.replace(FLAGGED, (anchor) => `${anchor}<span data-testid="lesson-safety-link-hint" class="lesson-safety-link-hint">${esc(hint)}</span>`)
  : html);

/** The signs a row or the reader wears, in the order the list and the reader draw them. */
function Signs({ email, scan, blocked, size = 14, onOpenSettings }) {
  return (
    <>
      <SenderAlertIcon level={email._senderAlert} email={email} size={size} />
      <ReplyToAlertIcon mismatch={email._replyToMismatch} size={size} />
      <LinkAlertIcon level={email._linkAlert} size={size} alerts={scan.alerts} />
      <TrackerAlertIcon info={email._trackerInfo || scan.summary} trackers={scan.trackers} blocked={blocked} size={size}
        onOpenSettings={onOpenSettings} />
    </>
  );
}

function SafetyReader({ scenario, height, blocked, onLink, onOpenSettings, linkHint }) {
  const t = useT();
  const hold = useSettingsStore((s) => !!s.holdExternalContent);
  const [loaded, setLoaded] = useState(() => new Set());
  const { email, scan } = scenario;
  const replyTo = email.replyTo?.[0]?.address;
  const held = { ...scan, holdKey: `lesson-24:${scenario.id}`, holding: hold && !loaded.has(scenario.id) };
  const click = (event) => {
    const anchor = event.target.closest?.('a[data-href]');
    if (!anchor) return;
    event.preventDefault();
    event.stopPropagation();
    onLink(anchor);
  };
  const key = (event) => { if (event.key === 'Enter') click(event); };
  return (
    <div data-testid="lesson-safety-reader" className="flex-1 min-w-0 min-h-0 p-1 flex" style={{ height }}>
      <div className="relative flex-1 min-w-0 rounded-lg px-3 py-2 overflow-auto">
        <h4 className="m-0 mb-0.5 text-[14px] leading-snug font-semibold text-mail-text flex items-center gap-2">
          <Signs email={email} scan={scan} blocked={blocked} size={16} onOpenSettings={onOpenSettings} />
          <span className="min-w-0 break-words">{email.subject}</span>
          <span className="flex-none px-1.5 rounded-full border border-mail-border-strong text-[10.5px] leading-4 font-semibold text-mail-text-muted">
            {t('tips.t1.example')}
          </span>
        </h4>
        <div className="mb-2 text-[11px] text-mail-text-muted flex flex-wrap gap-x-1.5">
          <span className="min-w-0 break-all">{email.from.name} &lt;{email.from.address}&gt;</span>
          <span aria-hidden="true">·</span>
          <span>{formatDateTime(email.date)}</span>
          {replyTo && <span className="w-full">{t('email.header.reply')}: {replyTo}</span>}
        </div>
        <div onClickCapture={() => setLoaded((now) => new Set(now).add(scenario.id))}>
          <ExternalContentBar scan={held} className="mb-2" />
        </div>
        {/* The scan's body, a fixture of this file's own: its links carry no href. */}
        <div className={`${BODY} text-xs leading-relaxed text-mail-text`} onClick={click} onKeyDown={key}
          dangerouslySetInnerHTML={{ __html: withHint(scan.html, linkHint) }} />
      </div>
    </div>
  );
}

export function SafetySample({ readOnly = false, onOpenSettings = null }) {
  const t = useT();
  const data = useOwnPreviewData();
  const look = useOwnRowLook();
  const blocked = useSettingsStore(isTrackerBlockingActive);
  const linkSafetyEnabled = useSettingsStore((s) => s.linkSafetyEnabled);
  const linkSafetyClickConfirm = useSettingsStore((s) => s.linkSafetyClickConfirm);
  // The made-up emails in the person's language, the tracking one as blocking leaves it.
  const scenarios = useMemo(() => safetyScenarios({ blocking: blocked }), [blocked, t]);
  const [openId, setOpenId] = useState(scenarios[0].id);
  const [alert, setAlert] = useState(null);
  const [note, setNote] = useState(null);
  // Whether the person has clicked a sign, a link or a row yet, and a link yet.
  const [tried, setTried] = useState(false);
  const [linkTried, setLinkTried] = useState(false);
  const open = scenarios.find((scenario) => scenario.id === openId) || scenarios[0];
  const settingsLink = readOnly ? noop : (target) => onOpenSettings?.(target);
  // The app's rule for a click on a link, under the person's settings; whatever would open opens
  // nothing here and says so.
  const onLink = (anchor) => {
    if (readOnly) return;
    setTried(true);
    setLinkTried(true);
    const result = activateEmailLink({
      href: anchor.getAttribute('data-href'), alert: anchor.getAttribute('data-link-alert'),
      title: anchor.getAttribute('title'), text: anchor.textContent,
    }, {
      accountId: null, linkSafetyEnabled, linkSafetyClickConfirm,
      openMailtoCompose: noop, setLinkSafetyAlert: (next) => { setNote(null); setAlert(next); }, openUrl: noop,
    });
    if (result === 'opened') setNote('tips.t24.sampleOpened');
  };
  const pick = (id) => { if (!readOnly) { setOpenId(id); setNote(null); setTried(true); } };
  const reader = (height) => (
    <SafetyReader key={open.id} scenario={open} height={height} blocked={blocked} onLink={onLink} onOpenSettings={settingsLink}
      linkHint={readOnly || linkTried ? null : t('tips.t24.tryLink')} />
  );
  return (
    <div data-testid="lesson-safety" className="mb-3 rounded-xl border border-mail-border bg-mail-surface p-3.5" inert={readOnly ? '' : undefined}
      onClickCapture={tried ? undefined : (event) => { if (event.target.closest?.(TRIED)) setTried(true); }}>
      <style>{safetyBodyStyle(BODY)}</style>
      <div data-testid="lesson-safety-callout"
        className="mb-3 flex items-start gap-2.5 rounded-lg border border-mail-accent/40 bg-mail-accent-tint px-3 py-2.5">
        <MousePointerClick size={18} aria-hidden="true" className="flex-none mt-px text-mail-accent-text" />
        <div className="min-w-0">
          <p className="m-0 text-[13.5px] leading-snug font-semibold text-mail-text">{t('tips.t24.callout')}</p>
          <p className="m-0 mt-0.5 text-[12px] leading-snug text-mail-text-muted">{t('tips.t24.calloutNote')}</p>
        </div>
      </div>
      <MiniWindow data={data} layout="below" look={look} rowsPx={scenarios.length * look.height} count={scenarios.length}
        readerPx={READER_PX} live={!readOnly} reader={reader} noSidebar>
        {scenarios.map(({ id, email, scan }, index) => {
          const signs = <Signs email={email} scan={scan} blocked={blocked} onOpenSettings={settingsLink} />;
          // The first email's sign is called out until the person tries the sample.
          const called = index === 0 && !tried && !readOnly;
          return (
            <ExampleRow key={id} data-scenario={id} look={look} sender={email.from.name} subject={email.subject} date={email.date}
              selected={id === open.id} onOpen={() => pick(id)}
              signs={called ? (
                <span className="flex-none inline-flex items-center gap-1">
                  <span data-testid="lesson-safety-pulse" className="lesson-safety-pulse">{signs}</span>
                  <MousePointer2 size={14} aria-hidden="true" fill="currentColor" className="tip-try-pointer flex-none text-mail-accent-text" />
                </span>
              ) : signs} />
          );
        })}
      </MiniWindow>
      <p data-testid="lesson-safety-note" role="status" className="mt-1.5 mb-0 px-0.5 text-[12px] text-mail-text-muted min-h-[18px]">
        {note ? t(note) : ''}
      </p>
      <LinkSafetyModal alert={alert} onCancel={() => setAlert(null)}
        onOpenAnyway={() => { setAlert(null); setNote('tips.t24.sampleOpened'); }} />
    </div>
  );
}
