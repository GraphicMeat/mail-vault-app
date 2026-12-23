import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  CalendarDays,
  Check,
  CheckSquare,
  ChevronRight,
  Cloud,
  EyeOff,
  HardDrive,
  Layers,
  List,
  Mail,
  Network,
  Paperclip,
  SlidersHorizontal,
  Star,
  Users,
  X,
} from 'lucide-react';
import { useMailStore } from '../../stores/mailStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { useViewStore, viewLabel } from '../../stores/viewStore';
import { useViewHideStore } from '../../stores/viewHideStore';
import { useAutoTagStore } from '../../stores/autoTagStore';
import { useTagStore } from '../../stores/tagStore';
import { useSnoozeStore, localSnoozeKeys } from '../../stores/snoozeStore';
import { deriveDisplayRows } from '../../stores/slices/messageListSlice';
import { spansMailboxes, selectionKey } from '../../stores/slices/unifiedHelpers';
import { filterUnread } from '../../utils/emailParser';
import { LEGEND_ENTRIES } from '../../components/email/stateLegend';
import { useT } from '../../i18n';
import { Sheet } from './Sheet';
import { deskText, useDeskText } from './translate.js';
import { mailboxLabel } from '../../utils/imapUtf7';
import { usePrivateAttr } from '../../hooks/usePrivacy';

const sources = [
  ['all', 'All mail', Layers],
  ['server', 'Server', Cloud],
  ['local', 'Vault', HardDrive],
];
const modes = [
  ['list', 'List', List],
  ['sender', 'Senders', Users],
  ['explorer', 'Explorer', Network],
];
const modeOf = (opts) =>
  opts.isExplorer
    ? 'explorer'
    : opts.emailListGrouping === 'sender'
      ? 'sender'
      : 'list';
const labelOf = (items, key) => items.find(([id]) => id === key)?.[1];
const empty = { starred: false, attachments: false };
function matching(rows, { starred, attachments }) {
  if (!starred && !attachments) return rows;
  return rows.filter(
    (m) =>
      (!starred || m.flags?.includes('\\Flagged')) &&
      (!attachments || m.hasAttachments || m.has_attachments || m.attachments?.length),
  );
}

export function useListFilters(loaded, hits, account, mailbox, view) {
  const [extra, setExtra] = useState(empty);
  useEffect(() => setExtra(empty), [account, mailbox, view]);
  const narrow = useCallback((rows) => matching(rows, extra), [extra]);
  const sortedEmails = useMemo(() => narrow(loaded), [loaded, narrow]);
  const searchResults = useMemo(() => narrow(hits), [hits, narrow]);
  return {
    extra,
    setExtra,
    narrow,
    sortedEmails,
    searchResults,
    limited: extra.starred || extra.attachments,
  };
}

export function DeskSelect({ active, toggle }) {
  const text = useDeskText();
  const label = text(active ? 'Clear selection' : 'Select messages');
  return (
    <button
      type="button"
      className="desk-icon"
      aria-label={label}
      title={label}
      aria-pressed={active}
      onClick={toggle}
    >
      {active ? <Check size={18} /> : <CheckSquare size={18} />}
    </button>
  );
}

export function ActiveFilters(props) {
  const {
    unreadOnly,
    toggleUnreadOnly,
    viewMode,
    extra,
    setExtra,
    showList,
    toggleTimelineVisible,
    setEmailListGrouping,
  } = props;
  const translate = useDeskText();
  const mode = modeOf(props);
  const items = [
    viewMode !== 'all' && [labelOf(sources, viewMode), () => useMailStore.getState().setViewMode('all')],
    unreadOnly && ['Unread', toggleUnreadOnly],
    extra.starred && ['Starred', () => setExtra({ ...extra, starred: false })],
    extra.attachments && ['Attachments', () => setExtra({ ...extra, attachments: false })],
    mode !== 'list' && [
      labelOf(modes, mode),
      () => {
        showList();
        setEmailListGrouping('chronological');
      },
    ],
    // Beside the list only: Senders and Explorer have no months to run along.
    mode === 'list' && !props.noTimeline && props.timelineVisible && ['Timeline', toggleTimelineVisible],
  ].filter(Boolean);
  return !items.length ? null : (
    <div className="desk-active">
      {items.map(([text, clear]) => (
        <button
          key={text}
          onClick={clear}
          aria-label={translate('Clear {label}', { label: translate(text) })}
          title={translate('Clear {label}', { label: translate(text) })}
        >
          {translate(text)} <X size={13} />
        </button>
      ))}
    </div>
  );
}

export function DeskStorage({ vaultShare, vaultShareLabel, searchActive, dateRange, viewMode }) {
  const text = useDeskText();
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        className="desk-storage"
        onClick={() => setOpen(true)}
        title={text('Message location and backup')}
      >
        <HardDrive size={15} />
        {vaultShare && !searchActive && viewMode === 'all' ? vaultShareLabel : text('Message locations')}
        <ChevronRight size={15} />
      </button>
      {open && (
        <Sheet title={text('Message locations')} onClose={() => setOpen(false)}>
          {vaultShare && !searchActive && viewMode === 'all' && <p>{vaultShareLabel}</p>}
          <div className="desk-group">
            {LEGEND_ENTRIES().map((item) => (
              <div key={item.id} className="desk-row desk-information">
                {item.glyph}
                <span>
                  {item.text}
                  <small>{item.detail}</small>
                </span>
              </div>
            ))}
          </div>
          {dateRange && <p>{dateRange}</p>}
        </Sheet>
      )}
    </>
  );
}

function Switch({ icon: Icon, label, on, toggle }) {
  return (
    <button className="desk-row" role="switch" aria-checked={!!on} onClick={toggle}>
      <Icon size={19} />
      {label}
      <i className="desk-switch" />
    </button>
  );
}
function Choice({ icon: Icon, label, value, open }) {
  return (
    <button className="desk-row" onClick={() => open(label)}>
      <Icon size={19} />
      {deskText(label)}
      <span className="desk-value">{value}</span>
      <ChevronRight size={16} />
    </button>
  );
}

export function DeskFilters(props) {
  const [open, setOpen] = useState(false);
  const text = useDeskText();
  const hiding = useSettingsStore((s) => s.hideViewMail);
  return (
    <>
      <button
        type="button"
        title={text('Filters and view')}
        aria-label={text('Filters and view')}
        aria-haspopup="dialog"
        className="desk-icon"
        aria-expanded={open}
        data-hiding={hiding && props.hideToggleOffered}
        onClick={() => setOpen(true)}
      >
        <SlidersHorizontal size={19} />
      </button>
      {open && <FilterSheet {...props} close={() => setOpen(false)} />}
    </>
  );
}

function FilterSheet(props) {
  const { extra, close, searchActive, viewConfig, unreadOnly, viewMode, hideToggleOffered } = props;
  const [page, show] = useState('');
  const [draft, setDraft] = useState({
    ...extra,
    unread: unreadOnly,
    source: viewMode,
    mode: modeOf(props),
    timeline: !!props.timelineVisible,
  });
  const change = (patch) => setDraft((current) => ({ ...current, ...patch }));
  const views = useViewStore((s) => s.views);
  const members = useViewStore((s) => s.pickerMembers);
  // What the preview count reads, subscribed so the count follows it while open.
  const hideKeys = useViewHideStore((s) => s.keys);
  const tagRules = useAutoTagStore((s) => s.rules);
  const tagsByRow = useTagStore((s) => s.byRow);
  const snoozeRows = useSnoozeStore((s) => s.rows);
  const settings = useSettingsStore.getState();
  const t = useT();
  const count = (n) => t('common.emailCount', { count: n });
  const state = useMailStore.getState();
  const account = state.unifiedInbox ? null : state.activeAccountId;
  const box = account && !spansMailboxes(state) ? state.activeMailbox : null;
  const canHide = hideToggleOffered && !searchActive;
  const [picks, setPicks] = useState({
    enabled: settings.hideViewMail,
    all: settings.hideViewMailViews || [],
    account: settings.hideViewMailByAccount[account] ?? null,
    folder: settings.hideViewMailByMailbox[account]?.[box] ?? null,
  });
  const [scope, setScope] = useState(picks.folder ? 'folder' : picks.account ? 'account' : 'all');
  const pa = usePrivateAttr();
  const accountName = (id) => {
    const current = state.accounts.find((a) => a.id === id);
    return pa(settings.displayNames?.[id] || current?.name || current?.email || id, 'name');
  };
  const namesByScope = {
    all: t('list.hideViewMailScopeAll'),
    account: account && accountName(account),
    folder: box === 'INBOX' ? t('sidebar.inbox') : box && mailboxLabel(box),
  };
  const parent = scope === 'folder' && picks.account ? namesByScope.account : namesByScope.all;
  const follow =
    scope === 'folder' && picks.account
      ? t('list.hideViewMailFollowAccount', { account: namesByScope.account })
      : t('list.hideViewMailFollowDefault');
  const effective = (id, mailbox) =>
    (id === account && mailbox === box ? picks.folder : settings.hideViewMailByMailbox[id]?.[mailbox]) ??
    (id === account ? picks.account : settings.hideViewMailByAccount[id]) ??
    picks.all;
  const selected =
    scope === 'all'
      ? picks.all
      : scope === 'account'
        ? (picks.account ?? picks.all)
        : effective(account, box);
  const hidden = views.filter((v) => effective(account, box).includes(v.id));
  const names =
    !picks.enabled && hidden.length
      ? deskText('Paused')
      : hidden.length > 1
        ? deskText('{count} views', { count: hidden.length })
        : hidden.length === 1
          ? viewLabel(hidden[0], t)
          : deskText('None');
  useEffect(() => {
    if (!canHide) return;
    // A view made in the Settings window since this one loaded its list must be pickable. A failed
    // ask keeps the list it has.
    useViewStore.getState().loadViews().catch(() => {});
    useViewStore.getState().loadPickerMembers();
  }, [canHide]);
  // One message can be in several selected views. Count it once per mailbox,
  // and resolve all overrides even if that mailbox isn't the current one.
  // `effective` reads only picks, account, box and settings.
  const { viewHidden, impact, held } = useMemo(() => {
    const viewHidden = new Set();
    const impact = new Map();
    const held = {};
    if (members) {
      for (const [view, accounts] of Object.entries(members)) {
        for (const [id, boxes] of Object.entries(accounts)) {
          for (const [folder, uids] of Object.entries(boxes)) {
            if (scope === 'all' || (id === account && (scope === 'account' || folder === box)))
              held[view] = (held[view] || 0) + uids.length;
            if (!effective(id, folder).includes(view)) continue;
            for (const uid of uids) {
              const key = [id, folder, uid].join('|');
              if (viewHidden.has(key)) continue;
              viewHidden.add(key);
              impact.set(id, (impact.get(id) || 0) + 1);
            }
          }
        }
      }
    }
    return { viewHidden, impact, held };
  }, [members, scope, picks, account, box, settings]); // eslint-disable-line react-hooks/exhaustive-deps
  const available = views.map((v) => v.id).filter((id) => !members || held[id] || selected.includes(id));
  const selectViews = (ids) => setPicks({ ...picks, enabled: picks.enabled || !!ids?.length, [scope]: ids });
  // Each source is counted once per change of what the count reads, not on every render.
  const preview = useMemo(() => {
    const counts = new Map();
    return (source) => {
      if (counts.has(source)) return counts.get(source);
      // The app annotates row objects in place. A draft can count copies without
      // changing the list or which messages the selection bar acts on.
      const rows = searchActive
        ? props.hits
        : deriveDisplayRows({
            ...state,
            viewMode: source,
            emails: state.emails.map((m) => ({ ...m })),
            localEmails: state.localEmails.map((m) => ({ ...m })),
            viewHidden: !picks.enabled ? null : members ? viewHidden : hideKeys,
            hiddenTagIds: useAutoTagStore.getState().hiddenTagIds(),
            tagsByRow,
            localSnoozes: localSnoozeKeys(snoozeRows),
          });
      const count = filterUnread(
        matching(rows, draft),
        draft.unread,
        state.selectedEmailId,
        (row) => selectionKey(row, state),
        unreadOnly ? state.unreadKeep : null,
      ).length;
      counts.set(source, count);
      return count;
    };
  }, [searchActive, props.hits, state, picks.enabled, members, viewHidden, draft, unreadOnly, hideKeys, tagRules, tagsByRow, snoozeRows]);
  function apply() {
    if (canHide) {
      if (
        picks.all !== settings.hideViewMailViews &&
        (picks.all.length || picks.enabled || settings.hideViewMailViews)
      )
        settings.setHideViewMailViews(picks.all);
      if (account && picks.account !== (settings.hideViewMailByAccount[account] ?? null))
        settings.setHideViewMailForAccount(account, picks.account);
      if (box && picks.folder !== (settings.hideViewMailByMailbox[account]?.[box] ?? null))
        settings.setHideViewMailForMailbox(account, box, picks.folder);
      const current = useSettingsStore.getState();
      const live = (ids) => views.some((v) => ids.includes(v.id));
      const hasPicks =
        live(picks.all) ||
        Object.values(current.hideViewMailByAccount).some(live) ||
        Object.values(current.hideViewMailByMailbox).some((boxes) => Object.values(boxes).some(live));
      settings.setHideViewMail(picks.enabled && !!hasPicks);
    }
    if (!searchActive && draft.source !== viewMode) state.setViewMode(draft.source);
    if (draft.unread !== unreadOnly) props.toggleUnreadOnly();
    props.setExtra({ starred: draft.starred, attachments: draft.attachments });
    if (draft.mode !== modeOf(props)) {
      props.switchMode(draft.mode === 'explorer' ? 'explorer' : 'list');
      props.setEmailListGrouping(draft.mode === 'sender' ? 'sender' : 'chronological');
    }
    if (draft.timeline !== !!props.timelineVisible) props.toggleTimelineVisible();
    close();
  }
  function reset() {
    setDraft({ ...empty, unread: false, source: searchActive ? viewMode : 'all', mode: 'list', timeline: false });
    setPicks({ ...picks, enabled: false });
  }
  const main = !page;
  const choosingSource = page === 'Location';
  const field = choosingSource ? 'source' : 'mode';
  return (
    <Sheet
      title={deskText(page || 'Filters and view')}
      onClose={close}
      onBack={main ? null : () => show('')}
      footer={
        <>
          {main && <button onClick={reset}>{t('common.reset')}</button>}
          <button className="desk-primary" onClick={apply} aria-live="polite">
            {deskText('Show {emails}', { emails: count(preview(draft.source)) })}
          </button>
        </>
      }
    >
      {main ? (
        <>
          <h3>{deskText('Show only')}</h3>
          <div className="desk-group">
            <Switch
              icon={Mail}
              label={deskText('Unread')}
              on={draft.unread}
              toggle={() => change({ unread: !draft.unread })}
            />
            <Switch
              icon={Star}
              label={deskText('Starred')}
              on={draft.starred}
              toggle={() => change({ starred: !draft.starred })}
            />
            <Switch
              icon={Paperclip}
              label={deskText('With attachments')}
              on={draft.attachments}
              toggle={() => change({ attachments: !draft.attachments })}
            />
          </div>
          <div className="desk-group">
            {!searchActive && (
              <Choice
                icon={Layers}
                label="Location"
                value={deskText(labelOf(sources, draft.source))}
                open={show}
              />
            )}
            <Choice icon={List} label="View" value={deskText(labelOf(modes, draft.mode))} open={show} />
            {draft.mode === 'list' && !props.noTimeline && (
              <Switch
                icon={CalendarDays}
                label={deskText('Timeline')}
                on={draft.timeline}
                toggle={() => change({ timeline: !draft.timeline })}
              />
            )}
            {canHide && (
              <Choice
                icon={EyeOff}
                label={
                  state.activeMailbox === 'INBOX' || state.activeMailbox === 'UNIFIED'
                    ? 'Hide from inbox'
                    : 'Hide saved views'
                }
                value={names}
                open={show}
              />
            )}
          </div>
          {viewConfig?.overridden && (
            <button
              className="desk-row"
              onClick={() => {
                props.resetView();
                close();
              }}
            >
              {deskText('Restore saved layout')}
            </button>
          )}
        </>
      ) : page.startsWith('Hide') ? (
        <>
          <div className="desk-group">
            <Switch
              label={t('list.hideViewMail')}
              icon={EyeOff}
              on={picks.enabled}
              toggle={() => setPicks({ ...picks, enabled: !picks.enabled })}
            />
          </div>
          {!picks.enabled && <p>{deskText('Paused. Your choices are saved when you apply.')}</p>}
          {account && (
            <>
              <h3>{t('list.hideViewMailScope')}</h3>
              <div className="desk-scope desk-hide-scope">
                {['all', 'account', ...(box ? ['folder'] : [])].map((key) => (
                  <button
                    type="button"
                    key={key}
                    aria-pressed={scope === key}
                    data-testid={'hide-view-mail-scope-' + key}
                    onClick={() => setScope(key)}
                  >
                    {key === 'folder'
                      ? t('list.hideViewMailScopeFolder', { folder: namesByScope[key] })
                      : namesByScope[key]}
                  </button>
                ))}
              </div>
            </>
          )}
          {scope !== 'all' && (
            <p>
              {picks[scope] === null ? (
                deskText('Follows {parent}. Changes here override that choice.', { parent })
              ) : (
                <button
                  type="button"
                  data-testid="hide-view-mail-follow-default"
                  className="desk-hide-action"
                  onClick={() => selectViews(null)}
                >
                  {follow}
                </button>
              )}
            </p>
          )}
          <div className="desk-hide-heading">
            <h3>{t('list.hideViewMailConfigure')}</h3>
            <button
              type="button"
              className="desk-hide-action"
              data-testid="hide-view-mail-all"
              disabled={available.every((id) => selected.includes(id))}
              onClick={() => selectViews(available)}
            >
              {t('list.hideViewMailSelectAll')}
            </button>
            <button
              type="button"
              className="desk-hide-action"
              data-testid="hide-view-mail-clear"
              disabled={!selected.length}
              onClick={() => selectViews([])}
            >
              {t('list.hideViewMailClearAll')}
            </button>
          </div>
          <div className="desk-group">
            {views.map((v) => {
              const chosen = selected.includes(v.id);
              const total = members ? held[v.id] || 0 : null;
              const disabled = !chosen && total === 0;
              return (
                <button
                  type="button"
                  key={v.id}
                  className="desk-row desk-hide-pick"
                  aria-pressed={chosen}
                  data-testid="hide-view-mail-pick"
                  data-view-id={v.id}
                  disabled={disabled}
                  title={
                    disabled ? t('list.hideViewMailViewEmptyIn', { place: namesByScope[scope] }) : undefined
                  }
                  onClick={() =>
                    selectViews(chosen ? selected.filter((id) => id !== v.id) : [...selected, v.id])
                  }
                >
                  <span>{viewLabel(v, t)}</span>
                  <span className="desk-value" data-testid="hide-view-mail-pick-count">
                    {total === null ? '…' : t('common.emailCount', { count: total })}
                  </span>
                  <Check size={18} visibility={chosen ? 'visible' : 'hidden'} />
                </button>
              );
            })}
          </div>
          {members && !available.length && (
            <p>{t('list.hideViewMailNoneIn', { place: namesByScope[scope] })}</p>
          )}
          {members && picks.enabled && (
            <div data-testid="hide-view-mail-summary" aria-live="polite">
              <h3>
                {impact.size
                  ? t('list.hideViewMailSummary', { count: impact.size })
                  : t('list.hideViewMailSummaryNone')}
              </h3>
              {state.accounts
                .filter((a) => impact.has(a.id))
                .map((a) => (
                  <div key={a.id} className="desk-hide-account">
                    <span>{accountName(a.id)}</span>
                    <span>{t('common.emailCount', { count: impact.get(a.id) })}</span>
                  </div>
                ))}
            </div>
          )}
          <p>{deskText('Hidden emails stay in their saved views. Each message counts once per folder.')}</p>
        </>
      ) : (
        <>
          <div className="desk-group">
            {(choosingSource ? sources : modes).map(([id, label, Icon]) => (
              <button
                key={id}
                className="desk-row"
                aria-pressed={draft[field] === id}
                onClick={() => {
                  change({ [field]: id });
                  show('');
                }}
              >
                <Icon size={19} />
                {deskText(label)}
                <span className="desk-value">{choosingSource && count(preview(id))}</span>
                {draft[field] === id && <Check size={19} />}
              </button>
            ))}
          </div>
          {choosingSource && (
            <p>
              {deskText('All mail counts a message once when both the vault and the server have a copy.')}
            </p>
          )}
        </>
      )}
    </Sheet>
  );
}
