import React, { useEffect, useRef } from 'react';
import { getAccountColor, getAccountInitial, useSettingsStore } from '../stores/settingsStore';
import { useMailStore } from '../stores/mailStore';
import { setHoveredAccount, clearHoveredAccount } from '../stores/accountHoverStore';
import { usePrivateAttr } from '../hooks/usePrivacy';
import { normalizeAccountRowMarks } from '../utils/accountRowMarks';
import { useAccountImage } from '../hooks/useAccountImages';
import { AccountAvatar } from './ui/AccountAvatar';

/**
 * The account a row's message lives in, drawn as the sidebar draws it: initial
 * on the account's colour. Shown on rows of a view that spans accounts.
 */
export function AccountBadge({ email, accountColors }) {
  const pa = usePrivateAttr();
  const displayName = useSettingsStore(s => s.displayNames?.[email._accountId]);
  const account = useMailStore(s => s.accounts?.find(a => a.id === email._accountId)) || { id: email._accountId, email: email._accountEmail };
  const image = useAccountImage(account);
  // A row tinted or barred in the account's colour already says whose it is.
  const { tint, bar } = normalizeAccountRowMarks(useSettingsStore(s => s.accountRowMarks));
  if (tint || bar) return null;
  return (
    <AccountAvatar
      data-testid="account-dot"
      data-account-id={email._accountId}
      className="w-4 h-4 rounded-full flex-shrink-0 flex items-center justify-center text-white text-[9px] font-bold leading-none select-none"
      color={getAccountColor(accountColors, { id: email._accountId, email: email._accountEmail })}
      initial={getAccountInitial(account, displayName)}
      image={image}
      title={pa(email._accountEmail, 'email')}
      aria-hidden="true"
    />
  );
}

/**
 * Pointer handlers for a row in a spanning view: point at the row, light its
 * account in the sidebar. `enabled` is false in a single-account view, and
 * the light is one of the account marks (Settings > Appearance > Message list).
 */
export function useAccountHover(accountId, enabled) {
  const mine = useRef(false);
  const sidebar = useSettingsStore(s => normalizeAccountRowMarks(s.accountRowMarks).sidebar);
  // Also when the mark is switched off: the handlers go with it, so no mouse-leave would come.
  useEffect(() => () => { if (mine.current) clearHoveredAccount(accountId); }, [accountId, sidebar]);
  if (!enabled || !sidebar || !accountId) return {};
  return {
    onMouseEnter: () => { mine.current = true; setHoveredAccount(accountId); },
    onMouseLeave: () => { mine.current = false; clearHoveredAccount(accountId); },
  };
}

/**
 * The row's own account marks, drawn behind its content: the ground tinted in
 * the account's colour and a thin bar in it down the left edge, each as the
 * settings ask. Neither moves the text: both are absolute, under the row's
 * content (workspace-rows.css). `email`: the row's message (a conversation's
 * newest); nothing in a single-account view (`enabled` false).
 */
export function AccountRowMarks({ email, accountColors, enabled }) {
  const marks = useSettingsStore(s => s.accountRowMarks);
  const { tint, bar } = normalizeAccountRowMarks(marks);
  if (!enabled || !email?._accountId || (!tint && !bar)) return null;
  const color = getAccountColor(accountColors || {}, { id: email._accountId, email: email._accountEmail || email._accountId });
  return <>
    {tint && <span data-testid="row-account-tint" className="row-account-tint" style={{ '--row-account': color }} aria-hidden="true" />}
    {bar && <span data-testid="row-account-bar" className="row-account-bar" style={{ backgroundColor: color }} aria-hidden="true" />}
  </>;
}
