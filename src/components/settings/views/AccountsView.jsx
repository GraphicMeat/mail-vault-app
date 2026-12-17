// Settings > Accounts as views: the account list, one account's page (its name and status over the
// four sections as tabs) and each section: Profile, Connection and Advanced here, Aliases in
// AliasesView.jsx. Both apps feed them: desktop from its stores (AccountSettings.jsx), the phone
// from its engine (src/mobile/settings/Accounts.jsx). Whatever only one app can do arrives as a
// node (desktop's rich signature editor, account group, Microsoft transport and Google sign-in
// switches, download mode; the phone's server form) or is left out when its callback is absent.
import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { motion, AnimatePresence } from 'framer-motion';
import {
  User, Mail, FileText, Shield, Check, Trash2, Loader, RefreshCw, Key, AlertCircle, Plus, Eye, EyeOff, Server, HardDrive, Send,
  GripVertical, ChevronRight,
} from 'lucide-react';
import { groupAccounts, moveGroup, placeGroup, reorderWithinGroup } from '../../../utils/groupAccounts';
import { Button } from '../../ui/Button';
import { SettingsTabs } from '../../ui/SettingsTabs';
import { ReorderListView } from './ReorderListView';
import { ColorSwatches } from './ColorSwatches';
import { useT, useViewEnv } from './viewContext';
import '../../../styles/account-settings-navigation.css';
import { AccountAvatar } from '../../ui/AccountAvatar';
import { ToggleSwitch } from '../../ui/ToggleSwitch';
import { pictureFromFile } from '../../../utils/pictureFile';

/** The sub-sections of an account's settings, in tab order. */
export const ACCOUNT_SECTIONS = ['profile', 'aliases', 'connection', 'advanced'];

const FIELD = 'w-full px-4 py-2.5 bg-mail-bg border border-mail-border rounded-lg';

function SavedBadge({ visible }) {
  const t = useT();
  return (
    <AnimatePresence>
      {visible && (
        <motion.span
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          className="ml-auto flex items-center gap-1 text-xs font-normal text-mail-text-muted"
        >
          <Check size={13} />
          {t('settings.accounts.saved')}
        </motion.span>
      )}
    </AnimatePresence>
  );
}

/**
 * Dragging a group by its header grip: the pointer picks the named group it is dropped before
 * (null: last), measured from each `section[data-group-name]` in the account list. Ungrouped
 * accounts never move, so they are no target. `onDrop(name, beforeName)` runs on release.
 */
function useGroupDrag(onDrop) {
  const pointerRef = useRef(null);
  const [drag, setDrag] = useState(null);
  const cancel = () => {
    pointerRef.current = null;
    setDrag(null);
  };
  useEffect(() => {
    const onKeyDown = event => {
      if (event.key === 'Escape' && pointerRef.current) {
        event.preventDefault();
        event.stopPropagation();
        cancel();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('blur', cancel);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('blur', cancel);
    };
  }, []);
  const start = (event, name) => {
    if (event.button !== 0 || event.isPrimary === false || pointerRef.current) return;
    event.preventDefault();
    event.currentTarget.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture?.(event.pointerId);
    pointerRef.current = {
      name, pointerId: event.pointerId, list: event.currentTarget.closest('.account-settings-list'),
      startX: event.clientX, startY: event.clientY, x: event.clientX, y: event.clientY,
    };
  };
  const move = event => {
    const pointer = pointerRef.current;
    if (!pointer || pointer.pointerId !== event.pointerId) return;
    pointer.x = event.clientX;
    pointer.y = event.clientY;
    pointer.active ||= Math.hypot(pointer.x - pointer.startX, pointer.y - pointer.startY) >= 5;
    if (!pointer.active || !pointer.list) return;
    const box = pointer.list.getBoundingClientRect();
    pointer.overList = pointer.x >= box.left && pointer.x <= box.right && pointer.y >= box.top && pointer.y <= box.bottom;
    pointer.beforeName = [...pointer.list.querySelectorAll('section[data-group-name]')].find(section => {
      const rect = section.getBoundingClientRect();
      return pointer.y < rect.top + rect.height / 2;
    })?.dataset.groupName ?? null;
    setDrag({ name: pointer.name, x: pointer.x, y: pointer.y, overList: pointer.overList, beforeName: pointer.beforeName });
  };
  const finish = event => {
    const pointer = pointerRef.current;
    if (!pointer || pointer.pointerId !== event.pointerId) return;
    move(event);
    if (pointer.active && pointer.overList) onDrop(pointer.name, pointer.beforeName);
    cancel();
  };
  return { drag, start, move, finish, cancel };
}

/**
 * The left column: every account (`{ id, email, name, initial, color, image, hidden, oauth, group }`),
 * the selected one pressed, in the sidebar's groups (ungrouped first, each group under its name).
 * `onReorder(ids)` makes the list orderable (desktop): accounts move within their group and a
 * group moves by dragging its header grip (or its arrow keys). `onAdd` shows "Add account"; `footer` sits under it
 * (desktop's phone setup and move to another computer); `style` and `listRef` reach the column.
 */
export function AccountListView({ accounts, drilldown = false, selectedId, onSelect, onReorder, onAdd, footer = null, style, listRef }) {
  const t = useT();
  const { Private, privateAttr: pa } = useViewEnv();
  const groupOf = Object.fromEntries(accounts.filter(account => account.group).map(account => [account.id, account.group]));
  const sections = groupAccounts(accounts, groupOf);
  const grouped = sections.some(section => section.name !== null);
  const reorderable = section => onReorder && (ids => onReorder(reorderWithinGroup(accounts, groupOf, section.name, ids)));
  const shiftGroup = (name, delta) => {
    const ids = moveGroup(accounts, groupOf, name, delta);
    if (ids) onReorder(ids);
  };
  const groupDrag = useGroupDrag((name, beforeName) => {
    const ids = placeGroup(accounts, groupOf, name, beforeName);
    if (ids) onReorder(ids);
  });
  const drag = groupDrag.drag;
  const row = account => (
    <button type="button" className="account-settings-account-button"
      aria-pressed={drilldown ? undefined : account.id === selectedId} onClick={() => onSelect(account.id)}>
      <AccountAvatar
        className={`w-8 h-8 shrink-0 rounded-full flex items-center justify-center text-white text-sm font-bold select-none${account.hidden ? ' opacity-40' : ''}`}
        color={account.color} initial={account.initial} image={account.image}
      />
      <div className="flex-1 min-w-0">
        <div className="text-sm font-medium text-mail-text truncate flex items-center gap-1.5">
          <Private kind="name">{account.name}</Private>
          {account.oauth && (
            <Shield size={12} className="text-mail-accent-text flex-shrink-0" />
          )}
          {account.hidden && (
            <EyeOff size={12} className="text-mail-text-muted flex-shrink-0" />
          )}
        </div>
        <div className="text-xs text-mail-text-muted truncate">
          <Private kind="email">{account.email}</Private>
        </div>
      </div>
      {drilldown && <ChevronRight size={17} aria-hidden="true" className="shrink-0 text-mail-text-muted" />}
    </button>
  );
  return (
    <div ref={listRef} className="account-settings-list" style={style}>
      <div className="p-4">
        <div className="text-sm font-medium text-mail-text-muted mb-3">
          {t('settings.accounts.accounts')}
        </div>
        {accounts.length === 0 ? (
          <div className="text-center py-8 text-mail-text-muted">
            <Mail size={32} className="mx-auto mb-3 opacity-30" />
            <p className="text-sm">{t('common.noAccountsConfigured')}</p>
          </div>
        ) : sections.map((section, index) => {
          const label = section.name === null ? t('settings.accounts.accounts') : pa(section.name, 'name');
          return <section key={section.name ?? ''} className={`account-settings-group${drag?.name === section.name ? ' is-dragging' : ''}`}
            data-group-name={section.name ?? undefined}
            data-group-drop-before={drag?.overList && section.name !== null && drag.beforeName === section.name || undefined}
            data-group-drop-end={drag?.overList && drag.beforeName === null && index === sections.length - 1 || undefined}>
            {section.name !== null && <div className="account-settings-group-header">
              {onReorder && sections.filter(other => other.name !== null).length > 1 && <button type="button" className="account-settings-drag-handle account-settings-group-grip"
                aria-label={t('settings.accounts.reorderGroup', { name: label })} title={t('settings.accounts.reorderGroupInstructions')}
                onPointerDown={event => groupDrag.start(event, section.name)} onPointerMove={groupDrag.move}
                onPointerUp={groupDrag.finish} onPointerCancel={groupDrag.cancel} onLostPointerCapture={groupDrag.cancel}
                onKeyDown={event => {
                  if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
                  event.preventDefault();
                  shiftGroup(section.name, event.key === 'ArrowUp' ? -1 : 1);
                }}>
                <GripVertical size={14} aria-hidden="true" />
              </button>}
              <span><Private kind="name">{section.name}</Private></span>
            </div>}
            {onReorder ? (
              <ReorderListView accounts={section.accounts} selectedAccountId={selectedId} onReorder={reorderable(section)}
                privateKind="email" labels={grouped ? { list: label } : undefined}>
                {row}
              </ReorderListView>
            ) : (
              <ol aria-label={label} className="account-settings-reorder-list">
                {section.accounts.map(account => (
                  <li key={account.id} data-account-id={account.id}
                    className={`account-settings-account ${account.id === selectedId ? 'account-settings-account-selected' : ''}`}>
                    {row(account)}
                  </li>
                ))}
              </ol>
            )}
          </section>;
        })}
        {drag && createPortal(<div className="account-settings-drag-preview" aria-hidden="true"
          style={{ left: drag.x + 12, top: drag.y + 12 }}>
          <GripVertical size={16} /><span><Private kind="name">{drag.name}</Private></span>
        </div>, document.body)}
        {onAdd && (
          <button
            onClick={onAdd}
            className="w-full mt-3 flex items-center justify-center gap-2 p-2.5 text-sm text-mail-text-muted
                      hover:text-mail-text hover:bg-mail-surface-hover border border-dashed border-mail-border
                      rounded-lg transition-all"
          >
            <Plus size={16} />
            {t('settings.accounts.addAccount')}
          </button>
        )}
        {footer}
      </div>
    </div>
  );
}

/**
 * The right column: the selected account's name, address and colour (`identity`: `{ name, email, image,
 * color, initial }`, null when none is selected), `saved` (the badge after a save), its `status`
 * line (`{ label, tone: 'error' | 'connected' | 'hidden' | 'idle', action: { label, disabled,
 * onClick } }`), and the four sections as tabs (`section`, `onSection`) holding `children`.
 */
/** `sections`: the section tabs shown (Regular leaves Aliases out); every one by default. */
/**
 * `compact`: the account list sits right above and already names the account (a narrow screen),
 * so only the connection status stays here, not a second name and address.
 */
export function AccountDetailView({ panelRef, identity, saved, status, section, onSection, sections = ACCOUNT_SECTIONS, compact = false, children }) {
  const t = useT();
  const { Private } = useViewEnv();
  return (
    <div ref={panelRef} className="account-settings-detail">
      {identity ? (
        <>
          <header className="account-settings-identity">
            {!compact && <div className="account-settings-identity-line">
              <AccountAvatar className="account-settings-avatar" aria-hidden="true"
                color={identity.color} initial={identity.initial} image={identity.image} />
              <div className="account-settings-identity-copy">
                <h3><Private kind="name">{identity.name}</Private></h3>
                <p><Private kind="email">{identity.email}</Private></p>
              </div>
              <SavedBadge visible={saved} />
            </div>}
            <div role="status" className={`account-settings-status ${status.tone === 'error' ? 'account-settings-status-error' : ''}`}>
              {status.tone === 'error' ? <AlertCircle size={15} aria-hidden="true" />
                : status.tone === 'connected' ? <Check size={15} aria-hidden="true" />
                : status.tone === 'hidden' ? <EyeOff size={15} aria-hidden="true" /> : <Mail size={15} aria-hidden="true" />}
              <span>{status.label}</span>
              {status.action && <Button variant="subtle" size="sm" disabled={status.action.disabled}
                onClick={status.action.onClick}>
                {status.action.label}
              </Button>}
            </div>
          </header>
          <SettingsTabs value={section} onChange={onSection} label={t('settings.accounts.preferences')}
            tabs={[
              { id: 'profile', label: t('settings.accounts.sectionProfile') },
              { id: 'aliases', label: t('settings.accounts.sectionAliases') },
              { id: 'connection', label: t('settings.accounts.sectionConnection') },
              { id: 'advanced', label: t('settings.accounts.sectionAdvanced') },
            ].filter(tab => sections.includes(tab.id))}>
            <p className="account-settings-section-intro">{t(`settings.accounts.${section}Intro`)}</p>
            {children}
          </SettingsTabs>
        </>
      ) : (
        <div className="flex items-center justify-center h-full text-mail-text-muted">
          <div className="text-center">
            <User size={48} className="mx-auto mb-4 opacity-30" />
            <p>{t('settings.accounts.selectAccountConfigure')}</p>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * Profile: the address (`emailLabel`, `email`), the name mail is sent with (`displayName`,
 * `onDisplayName`), `groupField` (desktop's account group), and the signature: on or off
 * (`signatureEnabled`, `onSignatureEnabled`) and its content, either `signatureEditor` (desktop's
 * rich editor with its hints) or a plain text field (`signatureText`, `onSignatureText`), with
 * `signatureExtra` under it (the phone's signature pictures).
 */
export function AccountProfileView({
  emailLabel, email, displayName, onDisplayName, groupField = null,
  signatureEnabled, onSignatureEnabled, signatureEditor, signatureText, onSignatureText, signatureExtra = null,
}) {
  const t = useT();
  const { privateAttr: pa, privateInputClass } = useViewEnv();
  return (
    <>
      {/* Account Info */}
      <div className="settings-section">
        <h4 className="font-semibold text-mail-text mb-4 flex items-center gap-2">
          <User size={18} className="text-mail-accent-text" />
          {t('settings.accounts.accountSettings')}
        </h4>

        <div className="space-y-4">
          <div>
            <label className="block text-sm font-medium text-mail-text mb-2">
              {emailLabel}
            </label>
            <input aria-label={emailLabel}
              type="text"
              value={pa(email, 'email')}
              disabled
              className={`${FIELD}
                        text-mail-text-muted cursor-not-allowed`}
            />
          </div>

          <div>
            <label className="block text-sm font-medium text-mail-text mb-2">
              {t('settings.accounts.displayName')}
            </label>
            <p className="text-sm text-mail-text-muted mb-2">
              {t('settings.accounts.nameShownFromFieldSending')}
            </p>
            <input aria-label={t('settings.accounts.displayName')}
              type="text"
              dir="auto"
              value={displayName}
              onChange={(e) => onDisplayName(e.target.value)}
              placeholder={t('settings.accounts.johnDoe')}
              className={`${privateInputClass} ${FIELD}
                        text-mail-text placeholder-mail-text-muted
                        focus:border-mail-accent transition-all`}
            />
          </div>
          {groupField}
        </div>
      </div>

      {/* Signature */}
      <div className="settings-section">
        <h4 className="font-semibold text-mail-text mb-4 flex items-center gap-2">
          <FileText size={18} className="text-mail-accent-text" />
          {t('settings.accounts.emailSignature')}
        </h4>

        <div className="space-y-4">
          <div className="account-settings-choice-row">
            <div>
              <div className="font-medium text-mail-text">{t('settings.accounts.enableSignature')}</div>
              <div className="text-sm text-mail-text-muted">
                {t('settings.accounts.automaticallyAddOutgoingEmails')}
              </div>
            </div>
            <div className="account-settings-choice-group" role="group" aria-label={t('settings.accounts.enableSignature')}>
              {[[true, 'yes'], [false, 'no']].map(([enabled, label]) => <button key={label} type="button"
                aria-pressed={!!signatureEnabled === enabled}
                onClick={() => onSignatureEnabled(enabled)}>{t(`views.tristate.${label}`)}</button>)}
            </div>
          </div>

          <div>
            <label className="block text-sm font-medium text-mail-text mb-2">
              {t('settings.accounts.signatureContent')}
            </label>
            {signatureEditor !== undefined ? signatureEditor : (
              <textarea aria-label={t('settings.accounts.signatureContent')}
                dir="auto"
                rows={5}
                value={signatureText}
                onChange={(e) => onSignatureText(e.target.value)}
                placeholder={t('settings.accounts.bestRegardsJohnDoe')}
                className={`${FIELD} text-mail-text placeholder-mail-text-muted focus:border-mail-accent transition-all resize-y`}
              />
            )}
            {signatureExtra}
          </div>
        </div>
      </div>
    </>
  );
}

/**
 * Connection: `errorDetails` (the last connection error, folded), then authentication and, for a
 * password account, its mail servers, then the Sent folder.
 *
 * - `auth`: `{ oauth, provider ('Google' | 'Microsoft'), token (a JMAP API token), stored (a
 *   password is kept) }`. OAuth: `onReconnect`, `reconnecting`, and `oauthExtra` (desktop's
 *   Microsoft transport and Google sign-in switches). Password: `editingPassword`,
 *   `onEditPassword(bool)`, `newPassword`, `onNewPassword`, `onSavePassword`, `replaceLabel` (what
 *   the button and field say: a JMAP secret, or a password), `passwordBusy`, `passwordError`.
 * - `server`: null (an OAuth account), or `{ jmap: { sessionUrl, token, username } }` or
 *   `{ imap: { host, port, security }, smtp: { host, port } }`; `onChangeServer` (desktop opens its
 *   server dialog; the phone shows `serverForm` in place of the summary while `serverForm` is set).
 * - `sent`: null (the server files Sent copies itself), or `{ value, options: [{ path, label }],
 *   autoLabel, savedOverride, onChange, onSave, saving, onAutoCreate?, autoCreating }`.
 */
export function AccountConnectionView({
  errorDetails = null, auth, onReconnect, reconnecting = false, oauthExtra = null,
  editingPassword, onEditPassword, newPassword, onNewPassword, onSavePassword, replaceLabel, passwordBusy = false, passwordError = null,
  server = null, onChangeServer, serverForm = null, serverNote = null, sent = null,
}) {
  const t = useT();
  const { privateAttr: pa } = useViewEnv();
  const secretLabel = auth.token ? t('account.jmapApiToken') : t('settings.accounts.password');
  return (
    <>
      {errorDetails && (
        <details className="account-settings-error-details">
          <summary>{t('settings.accounts.technicalDetails')}</summary>
          <p>{errorDetails}</p>
        </details>
      )}
      {/* Password / Authentication */}
      <div className="settings-section">
        <h4 className="font-semibold text-mail-text mb-4 flex items-center gap-2">
          <Key size={18} className="text-mail-accent-text" />
          {t('settings.accounts.authentication')}
        </h4>

        {/* Auth type badge */}
        <div className="flex items-center gap-2 mb-4">
          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium bg-mail-accent-tint text-mail-accent-text">
            {auth.oauth ? (
              <><Shield size={12} /> {t('settings.accounts.providerOauth2', { provider: auth.provider })}</>
            ) : (
              <><Key size={12} /> {secretLabel}</>
            )}
          </span>
        </div>

        {auth.oauth ? (
          <div className="space-y-4">
            <div className="flex items-center justify-between">
              <div>
                <div className="font-medium text-mail-text">{t('settings.accounts.providerAccount', { provider: auth.provider })}</div>
                <div className="text-sm text-mail-text-muted">
                  {t('settings.accounts.authenticatedViaOauth2TokensRefresh')}
                </div>
              </div>
              <button
                onClick={() => onReconnect()}
                disabled={reconnecting}
                className="px-4 py-2 bg-mail-surface-hover hover:bg-mail-border
                          text-mail-text rounded-lg transition-colors flex items-center gap-2
                          disabled:opacity-50"
              >
                {reconnecting ? (
                  <Loader size={16} className="animate-spin" />
                ) : (
                  <RefreshCw size={16} />
                )}
                {reconnecting ? t('settings.accounts.reconnecting') : t('settings.accounts.reconnect')}
              </button>
            </div>
            {oauthExtra}
          </div>
        ) : editingPassword ? (
          <div className="space-y-4">
            <div>
              <label className="block text-sm font-medium text-mail-text mb-2">
                {replaceLabel}
              </label>
              <input aria-label={replaceLabel}
                type="password"
                autoFocus
                value={newPassword}
                disabled={passwordBusy}
                onChange={(e) => onNewPassword(e.target.value)}
                placeholder={auth.token ? t('account.jmapEnterToken') : t('settings.accounts.enterEmailPassword')}
                className={`${FIELD}
                          text-mail-text placeholder-mail-text-muted
                          focus:border-mail-accent transition-all`}
              />
            </div>
            {passwordError && <p role="alert" className="text-sm text-mail-danger">{passwordError}</p>}
            <div className="flex gap-2">
              <button
                onClick={onSavePassword}
                disabled={!newPassword.trim() || passwordBusy}
                aria-busy={passwordBusy || undefined}
                className="px-4 py-2 bg-mail-accent-fill hover:bg-mail-accent-hover
                          text-white rounded-lg transition-colors disabled:opacity-50"
              >
                {auth.token ? t('account.jmapSaveToken') : t('settings.accounts.savePassword')}
              </button>
              <button
                onClick={() => onEditPassword(false)}
                disabled={passwordBusy}
                className="px-4 py-2 bg-mail-surface-hover hover:bg-mail-border
                          text-mail-text rounded-lg transition-colors"
              >
                {t('common.cancel')}
              </button>
            </div>
          </div>
        ) : (
          <div className="flex items-center justify-between">
            <div>
              <div className="font-medium text-mail-text">{secretLabel}</div>
              <div className="text-sm text-mail-text-muted">
                {auth.stored ? t('settings.accounts.storedSecurelySystemKeychain') : t('settings.accounts.configured')}
              </div>
            </div>
            {onEditPassword && <Button variant="subtle"
              onClick={() => onEditPassword(true)}
            >
              <Key size={16} />
              {auth.jmap ? t('account.jmapReplaceSecret')
                : auth.stored ? t('settings.accounts.update') : t('settings.accounts.setPassword')}
            </Button>}
          </div>
        )}
      </div>

      {/* Mail Server (password / IMAP accounts only) */}
      {server && (
        <div className="settings-section">
          <h4 className="font-semibold text-mail-text mb-4 flex items-center gap-2">
            <Server size={18} className="text-mail-accent-text" />
            {t('settings.accounts.mailServer')}
          </h4>

          <p className="text-sm text-mail-text-muted mb-4">
            {t('settings.accounts.changedHostingKeptSameAddress')}
          </p>

          {serverNote}
          {serverForm || (
            <div className="flex items-center justify-between">
              {server.jmap ? (
                <div className="text-sm text-mail-text-muted space-y-0.5 min-w-0" data-testid="jmap-server-details">
                  <div className="break-all">{t('account.jmapSessionUrl')} <code className="text-mail-text">{server.jmap.sessionUrl}</code></div>
                  <div>{server.jmap.token ? t('account.jmapApiToken') : t('settings.accounts.password')}</div>
                  {!server.jmap.token && (
                    <div>{t('account.jmapUsername')} <code className="text-mail-text">{pa(server.jmap.username, 'email')}</code></div>
                  )}
                </div>
              ) : (
                <div className="text-sm text-mail-text-muted space-y-0.5">
                  <div>
                    {t('settings.accounts.imap')} <code className="text-mail-text">{server.imap.host || '-'}:{server.imap.port || 993}</code>
                    {server.imap.security && server.imap.security !== 'ssl' && (
                      <span className="ml-1">({server.imap.security.toUpperCase()})</span>
                    )}
                  </div>
                  <div>{t('settings.accounts.smtp')} <code className="text-mail-text">{server.smtp.host || '-'}:{server.smtp.port || 587}</code></div>
                </div>
              )}
              <button
                onClick={onChangeServer}
                className="px-4 py-2 bg-mail-surface-hover hover:bg-mail-border text-mail-text
                          rounded-lg transition-colors flex items-center gap-2 text-sm"
              >
                <Server size={16} />
                {t('settings.accounts.changeServer')}
              </button>
            </div>
          )}
        </div>
      )}

      {/* Sent Folder */}
      {sent && (
        <div className="settings-section">
          <h4 className="font-semibold text-mail-text mb-4 flex items-center gap-2">
            <Send size={18} className="text-mail-accent-text" />
            {t('settings.accounts.sentFolder')}
          </h4>

          <p className="text-sm text-mail-text-muted mb-4">
            {t('settings.accounts.mailvaultAutoDetectsSentFolder')}
          </p>

          <div className="space-y-3">
            <div>
              <label className="block text-sm font-medium text-mail-text mb-2">
                {t('settings.accounts.sentFolder2')}
              </label>
              <select aria-label={t('settings.accounts.sentFolder2')}
                value={sent.value}
                onChange={(e) => sent.onChange(e.target.value)}
                className={`${FIELD}
                          text-mail-text focus:border-mail-accent transition-all`}
              >
                <option value="">
                  {sent.autoLabel}
                </option>
                {sent.options.map(m => (
                  <option key={m.path} value={m.path}>{m.label}</option>
                ))}
              </select>
              {sent.savedOverride && (
                <p className="text-xs text-mail-text-muted mt-2">
                  {t('settings.accounts.currentSavedOverride')} <code className="text-mail-text">{sent.savedOverride}</code>
                </p>
              )}
            </div>

            <div className="flex items-center gap-2 flex-wrap">
              <button
                onClick={sent.onSave}
                disabled={sent.saving || sent.value === (sent.savedOverride || '')}
                className="px-4 py-2 bg-mail-accent-fill hover:bg-mail-accent-hover
                          text-white rounded-lg transition-colors text-sm font-medium
                          disabled:opacity-50"
              >
                {sent.saving ? t('settings.accounts.saving') : t('settings.accounts.saveSentFolder')}
              </button>
              {sent.onAutoCreate && (
                <button
                  onClick={sent.onAutoCreate}
                  disabled={sent.autoCreating}
                  className="px-4 py-2 bg-mail-surface-hover hover:bg-mail-border
                            text-mail-text rounded-lg transition-colors text-sm font-medium
                            flex items-center gap-2 disabled:opacity-50"
                  title={t('settings.accounts.askServerAutoDetectCreate')}
                >
                  {sent.autoCreating ? <Loader size={14} className="animate-spin" /> : <RefreshCw size={14} />}
                  {sent.autoCreating ? t('settings.accounts.working') : t('settings.accounts.autoDetectCreate')}
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </>
  );
}

/**
 * The phone's mail server form (desktop changes servers in its own account dialog): the password
 * (blank keeps the saved one) and the IMAP and SMTP servers. `values`: `{ password, imapHost,
 * imapPort, security, smtpHost, smtpPort, smtpSecurity }`; `onChange(patch)`; `onSave`,
 * `onCancel`; `busy`; `note`: the outcome (`{ error, text }`).
 */
export function AccountServerFormView({ values, onChange, onSave, onCancel, busy = false, note = null }) {
  const t = useT();
  const digits = v => v.replace(/\D/g, '').slice(0, 5);
  const ready = values.imapHost.trim() && Number(values.imapPort) > 0 && values.smtpHost.trim() && Number(values.smtpPort) > 0;
  const text = (key, label, extra = {}) => (
    <div>
      <label className="block text-sm font-medium text-mail-text mb-2">{label}</label>
      <input aria-label={label} autoCapitalize="none" autoCorrect="off" spellCheck={false} value={values[key]} disabled={busy}
        onChange={e => onChange({ [key]: extra.inputMode === 'numeric' ? digits(e.target.value) : e.target.value })}
        className={`${FIELD} text-mail-text placeholder-mail-text-muted focus:border-mail-accent transition-all`} {...extra} />
    </div>
  );
  const pick = (key, label, options) => (
    <div>
      <label className="block text-sm font-medium text-mail-text mb-2">{label}</label>
      <select aria-label={label} value={values[key]} disabled={busy} onChange={e => onChange({ [key]: e.target.value })}
        className={`${FIELD} text-mail-text focus:border-mail-accent transition-all`}>
        {options.map(([v, k]) => <option key={v} value={v}>{t(k)}</option>)}
      </select>
    </div>
  );
  return (
    <div className="space-y-4" data-testid="account-server-form">
      {text('password', t('settings.accounts.password'), { type: 'password', autoComplete: 'current-password', placeholder: t('mobile.accounts.server.keepPassword') })}
      {text('imapHost', t('mobile.add.host'), { inputMode: 'url' })}
      {text('imapPort', t('mobile.add.port'), { inputMode: 'numeric' })}
      {pick('security', t('account.security'), [['ssl', 'account.sslTls'], ['starttls', 'account.starttls'], ['none', 'account.none']])}
      {text('smtpHost', t('mobile.add.smtpHost'), { inputMode: 'url' })}
      {text('smtpPort', t('mobile.add.smtpPort'), { inputMode: 'numeric' })}
      {pick('smtpSecurity', t('mobile.add.smtpSecurity'), [['ssl', 'account.sslTls'], ['starttls', 'account.starttls']])}
      {note && <p role={note.error ? 'alert' : 'status'} className={`text-sm ${note.error ? 'text-mail-danger' : 'text-mail-text-muted'}`}>{note.text}</p>}
      <div className="flex gap-2">
        <button onClick={onSave} disabled={busy || !ready} aria-busy={busy || undefined}
          className="px-4 py-2 bg-mail-accent-fill hover:bg-mail-accent-hover text-white rounded-lg transition-colors disabled:opacity-50">
          {busy ? t('mobile.add.signingIn') : t('mobile.accounts.server.save')}
        </button>
        <button onClick={onCancel} disabled={busy}
          className="px-4 py-2 bg-mail-surface-hover hover:bg-mail-border text-mail-text rounded-lg transition-colors">
          {t('common.cancel')}
        </button>
      </div>
    </div>
  );
}

/**
 * Advanced: the avatar colour (`colors`, `color`, `onColor`, `onResetColor` while a colour of its
 * own is set), `downloadMode` (desktop's per-account download mode), visible or hidden (`hidden`,
 * `onHidden(bool)`, `onEyeClick`), and Remove (`remove`: `{ confirming, onAsk, onCancel,
 * onConfirm, removing, error, question, warning, confirmLabel, revoke }`; `revoke` is true for
 * an account whose Google grant removal ends at Google (a grant of MailVault's own client, which
 * the daemon or phone engine always revokes), and the confirmation then says so).
 */
/**
 * The account's picture (`picture`, both apps): `{ color, initial, image }` the avatar as it shows
 * now, `own` whether a picture of the user's is set, `onChange(dataUrl | null)` keeps or removes
 * it (the file is cut to a small square here: utils/pictureFile.js, never its path), and
 * `gravatar: { on, onChange(on) }` the "Load account pictures from Gravatar" switch.
 */
function AccountPictureControl({ picture }) {
  const t = useT();
  const input = useRef(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const choose = async event => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    setError(null);
    setBusy(true);
    try {
      picture.onChange(await pictureFromFile(file));
    } catch {
      setError(t('settings.accounts.pictureFailed'));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="settings-section" data-testid="account-picture">
      <label className="block text-sm font-medium text-mail-text mb-2">{t('settings.accounts.picture')}</label>
      <p className="text-sm text-mail-text-muted mb-3">{t('settings.accounts.pictureHint')}</p>
      <div className="flex flex-wrap items-center gap-3">
        <AccountAvatar className="account-settings-avatar" aria-hidden="true"
          color={picture.color} initial={picture.initial} image={picture.image} />
        <input ref={input} type="file" accept="image/png,image/jpeg,image/webp" hidden
          data-testid="account-picture-input" onChange={choose} />
        <Button variant="secondary" size="sm" disabled={busy} onClick={() => input.current?.click()}>
          {t(picture.own ? 'settings.accounts.pictureChange' : 'settings.accounts.pictureChoose')}
        </Button>
        {picture.own && (
          <Button variant="secondary" size="sm" disabled={busy} onClick={() => { setError(null); picture.onChange(null); }}>
            {t('settings.accounts.pictureRemove')}
          </Button>
        )}
      </div>
      {error && <p className="text-xs text-mail-danger mt-2" role="alert">{error}</p>}
      {picture.gravatar && (
        <div className="account-settings-choice-row mt-4">
          <div>
            <div className="font-medium text-mail-text">{t('settings.accounts.gravatar')}</div>
            <div className="text-sm text-mail-text-muted">{t('settings.accounts.gravatarHint')}</div>
          </div>
          <ToggleSwitch testId="account-gravatar" active={!!picture.gravatar.on}
            onClick={() => picture.gravatar.onChange(!picture.gravatar.on)} label={t('settings.accounts.gravatar')} />
        </div>
      )}
    </div>
  );
}

export function AccountAdvancedView({ colors, color, onColor, onResetColor, picture = null, downloadMode = null, hidden, onHidden, onEyeClick, remove, copy = {} }) {
  const t = useT();
  return (
    <>
      {picture && <AccountPictureControl picture={picture} />}
      <div className="settings-section">
        {/* Avatar Color */}
        <div>
          <label className="block text-sm font-medium text-mail-text mb-2">
            {t('settings.accounts.avatarColor')}
          </label>
          <p className="text-sm text-mail-text-muted mb-2">
            {copy.colorHint ?? t('settings.accounts.colorUsedAccountAvatarSidebar')}
          </p>
          <ColorSwatches label={t('settings.accounts.avatarColor')} colors={colors} color={color} onColor={onColor} onReset={onResetColor} />
        </div>
      </div>
      {/* Download mode override (the default lives in Settings > Storage) */}
      {downloadMode && (
        <div className="settings-section">
          <h4 className="font-semibold text-mail-text mb-2 flex items-center gap-2">
            <HardDrive size={18} className="text-mail-accent-text" />
            {t('settings.storage.downloadMode')}
          </h4>
          <p className="text-sm text-mail-text-muted mb-3">{t('settings.accounts.downloadModeHint')}</p>
          {downloadMode}
        </div>
      )}
      {/* Hide Account */}
      <div className="settings-section">
        <div className="account-settings-choice-row">
          <div className="flex items-center gap-3">
            <span data-testid="account-visibility-eye" onClick={onEyeClick}>
              {hidden ? (
                <EyeOff size={18} className="text-mail-text-muted" />
              ) : (
                <Eye size={18} className="text-mail-accent-text" />
              )}
            </span>
            <div>
              <div className="font-medium text-mail-text">
                {hidden ? t('settings.accounts.accountHidden') : t('settings.accounts.accountVisible')}
              </div>
              <div className="text-sm text-mail-text-muted">
                {copy.hiddenHint ?? t('settings.accounts.hiddenAccountsRemovedSidebarStop')}
              </div>
            </div>
          </div>
          <div className="account-settings-choice-group" role="group" aria-label={t('settings.accounts.accountVisible')}>
            {[false, true].map(value => <button key={String(value)} type="button"
              aria-pressed={hidden === value}
              onClick={() => { if (hidden !== value) onHidden(value); }}>
              {t(value ? 'settings.accounts.accountHidden' : 'settings.accounts.accountVisible')}
            </button>)}
          </div>
        </div>
      </div>

      {/* Remove Account */}
      <div className="bg-mail-surface border border-mail-danger/30 rounded-xl p-5 mt-6">
        <h4 className="font-semibold text-mail-danger mb-4 flex items-center gap-2">
          <Trash2 size={18} />
          {t('settings.accounts.removeAccount')}
        </h4>

        <p className="text-sm text-mail-text-muted mb-4">
          {t('settings.accounts.removingDeletesEverythingLocal')}
        </p>
        <Button variant="dangerTint"
          onClick={remove.onAsk}
        >
          <Trash2 size={16} />
          {t('settings.accounts.removeAccount2')}
        </Button>

        <AnimatePresence>
          {remove.confirming && (
            <motion.div
              initial={{ opacity: 0, height: 0 }}
              animate={{ opacity: 1, height: 'auto' }}
              exit={{ opacity: 0, height: 0 }}
              className="overflow-hidden mt-4"
            >
              <div className="bg-mail-danger/5 border border-mail-danger/30 rounded-lg p-4" data-testid="account-remove-confirm">
                <p className="text-sm text-mail-text mb-1 font-medium">
                  {remove.question}
                </p>
                <p className="text-sm text-mail-text-muted mb-2">
                  {t('settings.accounts.removeAccountExplanation')}
                </p>
                {remove.warning && (
                  <p className="text-sm text-mail-warning mb-2">
                    {remove.warning}
                  </p>
                )}
                {remove.revoke && (
                  <p className="text-sm text-mail-text-muted mb-2" data-testid="account-remove-revokes-google">
                    {t('settings.accounts.removeEndsGoogleAccess')}
                  </p>
                )}
                <div className="flex items-center gap-2 mt-3">
                  <button
                    onClick={remove.onConfirm}
                    disabled={remove.removing}
                    className="px-4 py-2 bg-mail-danger hover:bg-mail-danger/80
                              text-white rounded-lg transition-colors text-sm font-medium"
                  >
                    {remove.confirmLabel}
                  </button>
                  <button
                    onClick={remove.onCancel}
                    disabled={remove.removing}
                    className="px-4 py-2 bg-mail-border hover:bg-mail-border/80
                              text-mail-text rounded-lg transition-colors text-sm"
                  >
                    {t('common.cancel')}
                  </button>
                </div>
                {remove.error && <p role="alert" className="mt-3 text-sm text-mail-danger">
                  {remove.error}
                </p>}
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </>
  );
}
