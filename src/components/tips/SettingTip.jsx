import React, { useMemo } from 'react';
import { Check, Undo2 } from 'lucide-react';
import { useT } from '../../i18n/index.js';
import { useMailStore } from '../../stores/mailStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { getAccountColor, getAccountInitial } from '../../utils/accountAvatar';
import { getRowParties } from '../../utils/emailParser';
import { displayText } from '../../utils/bidiText';
import { SidebarLayoutPreview } from '../settings/PreferencePreview';
import { SAMPLE_SIDEBAR_DATA } from '../settings/views/PreviewViews';
import { PartyNames } from '../EmailRow';
import { Private } from '../privacy/Private';
import { Button } from '../ui/Button';

// The store setter of each setting a tip changes.
const SETTERS = {
  sidebarFolders: (value) => useSettingsStore.getState().setSidebarFolders(value),
};

// System folders by their special use, as the samples name and draw them.
const ROLES = { '\\Sent': ['sent', 'list.sent'], '\\Drafts': ['drafts', 'sidebar.drafts'], '\\Archive': ['archive', 'common.archive'] };
const isInbox = (box) => String(box?.path ?? '').toLowerCase() === 'inbox' || box?.specialUse === '\\Inbox';

/**
 * The person's own sidebar for SidebarLayoutPreview: their accounts (names
 * and colours), the open account's folders and the inbox's three newest
 * messages, masked like the list in privacy mode. A part with nothing in it
 * yet keeps the sample, so a sample is never empty.
 */
function useOwnSidebarData() {
  const accounts = useMailStore((s) => s.accounts);
  const mailboxes = useMailStore((s) => s.mailboxes);
  const sortedEmails = useMailStore((s) => s.sortedEmails);
  const accountColors = useSettingsStore((s) => s.accountColors);
  const displayNames = useSettingsStore((s) => s.displayNames);
  const hiddenAccounts = useSettingsStore((s) => s.hiddenAccounts);
  return useMemo(() => {
    const ordered = useSettingsStore.getState().getOrderedAccounts?.(accounts || []) || accounts || [];
    const own = ordered.filter((account) => !hiddenAccounts?.[account.id]).slice(0, 4).map((account) => {
      const name = displayNames?.[account.id] || account.name || account.email || '';
      return {
        id: account.id,
        name: <Private kind="name">{name}</Private>,
        initial: getAccountInitial(account, displayNames?.[account.id]).slice(0, 1),
        color: getAccountColor(accountColors || {}, account),
      };
    });
    const boxes = (mailboxes || []).filter((box) => box && !(box.flags || []).includes('\\Noselect'));
    const folders = [
      ...boxes.filter(isInbox).slice(0, 1).map(() => ({ id: 'inbox', key: 'sidebar.inbox' })),
      ...boxes.filter((box) => !isInbox(box)).map((box) => {
        const role = ROLES[box.specialUse];
        return role ? { id: role[0], key: role[1] } : { id: box.path, name: box.name || box.path };
      }),
    ].slice(0, 6);
    // The list is newest first already: its first three rows are the newest.
    const messages = (sortedEmails || []).filter(Boolean).slice(0, 3)
      .map((email, index) => ({
        id: `${index}-${email.uid}`,
        sender: React.createElement(PartyNames, { parties: getRowParties(email) }),
        subject: React.createElement(Private, { kind: 'text' }, displayText(email.subject, '(No subject)')),
        unread: !email.flags?.includes('\\Seen'),
      }));
    return {
      accounts: own.length ? own : SAMPLE_SIDEBAR_DATA.accounts,
      folders: folders.length ? folders : SAMPLE_SIDEBAR_DATA.folders,
      messages: messages.length ? messages : SAMPLE_SIDEBAR_DATA.messages,
    };
  }, [accounts, mailboxes, sortedEmails, accountColors, displayNames, hiddenAccounts]);
}

/**
 * Whether `option` of a tip's setting cannot be chosen now: folders under the
 * account (the tree) need the account list, so it is off while the switcher is
 * on, as in Settings (WorkspaceView's SidebarPartRow) and the store refuses it.
 */
export function sidebarOptionNeedsList(setting, value, accountsMode) {
  return setting === 'sidebarFolders' && (value === 'nested' || value === 'tree') && accountsMode === 'switcher';
}

/**
 * A customization tip: each option a full-width sample drawn by the app's own
 * preview, over the person's own sidebar. A click applies it at once; Reset
 * puts back a new install's default. An option the sidebar cannot take now is
 * off and says why, its sample drawn as it would look (Settings does the same).
 */
export function SettingTip({ tip, onOpenSettings }) {
  const t = useT();
  const value = useSettingsStore((s) => s[tip.setting]);
  const accountsMode = useSettingsStore((s) => s.sidebarAccounts) === 'switcher' ? 'switcher' : 'list';
  const data = useOwnSidebarData();
  const apply = SETTERS[tip.setting];
  const current = tip.options.find((option) => option.value === value);
  return (
    <div data-testid="tip-options" className="text-sm text-mail-text leading-relaxed">
      {tip.introKey && <p className="mb-3">{t(tip.introKey)}</p>}
      <div className="flex flex-col gap-3">
        {tip.options.map((option) => {
          const on = option.value === value;
          const disabled = sidebarOptionNeedsList(tip.setting, option.value, accountsMode);
          return (
            <button key={option.value} type="button" data-testid="tip-option" data-value={option.value}
              aria-pressed={on} disabled={disabled} onClick={() => apply(option.value)}
              className={`block w-full text-left rounded-[14px] border bg-mail-surface overflow-hidden transition-colors
                focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-mail-accent disabled:opacity-50 disabled:cursor-default
                ${on ? 'border-mail-accent ring-1 ring-mail-accent' : `border-mail-border ${disabled ? '' : 'hover:border-mail-border-strong'}`}`}>
              <span className="flex items-baseline gap-2 px-3.5 py-2.5">
                <b className="text-sm text-mail-text">{t(option.labelKey)}</b>
                <span className="text-xs text-mail-text-muted">{t(disabled ? 'workspace.sidebarFoldersNeedsList' : option.hintKey)}</span>
                {on && <Check size={15} aria-hidden="true" className="ml-auto self-center text-mail-accent-text" />}
              </span>
              <span className="block px-1 pb-1">
                <SidebarLayoutPreview accounts={disabled ? 'list' : accountsMode} folders={option.value} data={data} />
              </span>
            </button>
          );
        })}
      </div>
      <div className="flex flex-wrap items-center gap-2.5 mt-2 mb-1 text-[12.5px]">
        {current && (
          <span data-testid="tip-applied" className="inline-flex items-center gap-1.5 text-mail-success">
            <Check size={14} aria-hidden="true" />{t('tips.isOn', { name: t(current.labelKey) })}
          </span>
        )}
        <Button variant="secondary" size="sm" data-testid="tip-reset" onClick={() => apply(tip.defaultValue)}>
          <Undo2 size={14} aria-hidden="true" />{t('common.reset')}
        </Button>
        {tip.settingsAt && (
          <Button variant="link" size="sm" data-testid="tip-more-settings" onClick={() => onOpenSettings?.(tip.settingsAt)}>
            {t('tips.moreInSettings')}
          </Button>
        )}
      </div>
    </div>
  );
}
