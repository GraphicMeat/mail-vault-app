// Lesson 22's live sample (src/data/tips.js `sample: 'groups'`): account groups, made in the sample.
// Beside the sidebar's own account list (AccountSections, AccountGroupHeader and ExpandedAccountRow
// over the person's own accounts) sits the Groups page of Settings (GroupsView: a new group, its
// name, icon and colour, the accounts in it), both over a copy of the person's groups that only the
// sample changes: the sidebar follows every change, and the group-row style option below it. Keep
// these groups (the owner's exception, as lesson 19's Make this view) writes the copy to the real
// settings with the store's own actions. A preview (`readOnly`) is inert and keeps nothing.
//
// GroupRowsPreview is the sample under each group-row option: the sidebar's own group row in the
// look that option offers, over the groups the sample above holds (the person's own until they
// change them) or, with none yet, an example group holding the person's accounts.
import React, { useEffect, useMemo, useState } from 'react';
import { create } from 'zustand';
import { AlertCircle, Check, Undo2 } from 'lucide-react';
import '../../styles/sidebar-navigation.css';
import '../../styles/groups-settings.css';
import { useT } from '../../i18n/index.js';
import { useMailStore } from '../../stores/mailStore';
import { AVATAR_COLORS, getAccountColor, getAccountInitial, useSettingsStore } from '../../stores/settingsStore';
import { allGroups, groupAccounts, isGroupColor, normalizeGroupIcon, normalizeGroupName } from '../../services/accountGroups';
import { deleteGroup, renameGroup } from '../../services/workflows/accountGroupEdits';
import { getGroupColor, groupColorKey } from '../../utils/accountAvatar';
import { compareNames } from '../../utils/collation';
import { usePrivacyActive } from '../../hooks/usePrivacy';
import { usePrivateAttr } from '../../hooks/usePrivacy';
import { AccountSections } from '../sidebar/AccountSections';
import { AccountGroupHeader } from '../sidebar/AccountGroupHeader';
import { ExpandedAccountRow } from '../sidebar/AccountRows';
import { FocusRing } from './MiniWorkspace';
import { GroupsView } from '../settings/views/GroupsView';
import { Button } from '../ui/Button';
import { useAccountImages } from '../../hooks/useAccountImages';

const MAX_GROUPS = 100;
// The option cards' group rows: this many groups, each with this many of its accounts.
const PREVIEW_GROUPS = 2;
const PREVIEW_ACCOUNTS = 2;
const noop = () => {};

// The sample's copy of the groups while lesson 22 is open, for the option cards under it to draw.
const useSampleCopy = create(() => ({ copy: null }));
const sameName = (a, b) => groupColorKey(a) === groupColorKey(b);
const withoutKey = (map, key) => Object.fromEntries(Object.entries(map).filter(([name]) => groupColorKey(name) !== key));

/**
 * The person's groups as the sample starts them (`ids`: every account's, a hidden one too): each account's group, every group name
 * (an empty one too), their colours and icons. `origin` names the saved group each sample group
 * started as, so a rename in the sample is a rename when kept.
 */
function savedGroups(liveIds) {
  const s = useSettingsStore.getState();
  const groups = Object.fromEntries(liveIds.filter((id) => s.accountGroups?.[id]).map((id) => [id, s.accountGroups[id]]));
  const names = allGroups(groups, s.accountGroupList).map((group) => group.name);
  return {
    groups, names,
    colors: { ...(s.accountGroupColors || {}) },
    icons: { ...(s.accountGroupIcons || {}) },
    origin: Object.fromEntries(names.map((name) => [groupColorKey(name), name])),
  };
}

/** A name no group has (`taken`: the lowercased names in use): `base` and a number. */
function freeName(taken, base) {
  for (let i = 1; ; i += 1) {
    const tail = ` ${i}`;
    const name = `${base.slice(0, 40 - tail.length)}${tail}`;
    if (!taken.has(groupColorKey(name))) return name;
  }
}

/**
 * The renames the sample made, written in two passes so that names that free and take each other
 * (B to C then A to B, or a swap) all land: each renamed group first takes a name no group has,
 * then its new one. The store's rename carries the accounts, colour, icon, fold and open inbox.
 * A group whose new name is taken by a group made elsewhere meanwhile goes back to its old name
 * (or, that one taken too, its new name and a number). Answers the new names that did not land.
 */
function keepRenames(sample) {
  const live = () => {
    const s = useSettingsStore.getState();
    return new Set(allGroups(s.accountGroups, s.accountGroupList).map((group) => groupColorKey(group.name)));
  };
  const renames = sample.names.map((name) => [sample.origin[groupColorKey(name)], name])
    .filter(([from, to]) => from && from !== to);
  const taken = live();
  const steps = renames.map(([from, to]) => {
    const temp = freeName(taken, '~keep');
    taken.add(groupColorKey(temp));
    return { from, to, temp, parked: renameGroup(from, temp) === 'ok' };
  });
  const missed = new Set(steps.filter((step) => !step.parked).map((step) => groupColorKey(step.to)));
  for (const step of steps) {
    if (!step.parked || renameGroup(step.temp, step.to) === 'ok') continue;
    missed.add(groupColorKey(step.to));
    if (renameGroup(step.temp, step.from) !== 'ok') renameGroup(step.temp, freeName(live(), step.to));
  }
  return missed;
}

/**
 * Writes to the real settings what the sample changed since `start` (the groups it started from),
 * and nothing else: a group made in Settings meanwhile, or an account that arrived since, stays as
 * it is. Deletions first, so a deleted group's name can go to another; then renames (a renamed group
 * keeps its colour, icon and open inbox), new groups, the accounts that moved, and the colours and
 * icons that changed. Answers whether every rename landed.
 */
function keepGroups(sample, start) {
  const s = () => useSettingsStore.getState();
  const kept = new Set(Object.values(sample.origin).map(groupColorKey));
  for (const name of start.names) if (!kept.has(groupColorKey(name))) deleteGroup(name);
  const missed = keepRenames(sample);
  // 'exists' is fine: a group the person already has.
  for (const name of sample.names) if (!sample.origin[groupColorKey(name)]) s().createAccountGroup(name);
  const liveIds = (useMailStore.getState().accounts || []).map((account) => account.id);
  for (const id of new Set([...Object.keys(start.groups), ...Object.keys(sample.groups)])) {
    const want = sample.groups[id] || '';
    // A rename that did not land: its accounts stay in their group, not in the one that took the name.
    if (want && missed.has(groupColorKey(want))) continue;
    if ((start.groups[id] || '') !== want) s().setAccountGroup(id, want, liveIds);
  }
  for (const name of sample.names) {
    const key = groupColorKey(name);
    // A rename that did not land: that name is another group's, its colour and icon too.
    if (missed.has(key)) continue;
    const was = groupColorKey(sample.origin[key] || name);
    const color = sample.colors[key] || null;
    if (color !== (start.colors[was] || null)) {
      if (color) s().setAccountGroupColor(name, color);
      else s().clearAccountGroupColor(name);
    }
    const icon = sample.icons[key] || null;
    if (icon !== (start.icons[was] || null)) s().setAccountGroupIcon(name, icon);
  }
  return missed.size === 0;
}

export function GroupsSample({ readOnly = false }) {
  const t = useT();
  const accounts = useMailStore((s) => s.accounts);
  const hiddenAccounts = useSettingsStore((s) => s.hiddenAccounts);
  const displayNames = useSettingsStore((s) => s.displayNames);
  const accountColors = useSettingsStore((s) => s.accountColors);
  const unreadPerAccount = useSettingsStore((s) => s.unreadPerAccount);
  const accountImages = useAccountImages(accounts);
  const ordered = useMemo(() => {
    const all = useSettingsStore.getState().getOrderedAccounts?.(accounts || []) || accounts || [];
    return all.filter((account) => !hiddenAccounts?.[account.id]);
  }, [accounts, hiddenAccounts]);
  const liveIds = useMemo(() => ordered.map((account) => account.id), [ordered]);
  // Every account, a hidden one too: its group is kept as it is.
  const allIds = useMemo(() => (accounts || []).map((account) => account.id), [accounts]);
  // The groups the sample started from (and Keep diffs against), and the sample's own copy.
  const [start, setStart] = useState(() => savedGroups(allIds));
  const [sample, setSample] = useState(start);
  const [collapsed, setCollapsed] = useState({});
  // null, or what Keep did: 'kept', or 'partly' when a rename could not land (its name was taken
  // by a group made elsewhere meanwhile).
  const [kept, setKept] = useState(null);
  const maskIcons = usePrivacyActive();
  // The option cards below draw the sample's groups; a preview's sample changes nothing, so they
  // read the saved ones then.
  useEffect(() => { if (!readOnly) useSampleCopy.setState({ copy: sample }); }, [sample, readOnly]);
  useEffect(() => () => useSampleCopy.setState({ copy: null }), []);
  const change = (fn) => { setSample((now) => fn(now)); setKept(null); };
  const labelOf = (account) => displayNames?.[account.id] || account.name || account.email || '';

  // GroupsView's callbacks, over the sample's copy: each answers as the store's own would.
  const onCreate = (raw) => {
    const name = normalizeGroupName(raw);
    if (!name) return 'invalid';
    if (sample.names.some((known) => sameName(known, name))) return 'exists';
    if (sample.names.length >= MAX_GROUPS) return 'limit';
    change((now) => ({ ...now, names: [...now.names, name] }));
    return 'ok';
  };
  const onRename = (rawOld, rawNew) => {
    const from = normalizeGroupName(rawOld);
    const to = normalizeGroupName(rawNew);
    if (!from || !to) return 'invalid';
    if (!sameName(from, to) && sample.names.some((known) => sameName(known, to))) return 'exists';
    const oldKey = groupColorKey(from);
    const newKey = groupColorKey(to);
    const move = (map) => {
      const out = withoutKey(map, oldKey);
      if (Object.hasOwn(map, oldKey)) out[newKey] = map[oldKey];
      return out;
    };
    change((now) => ({
      groups: Object.fromEntries(Object.entries(now.groups).map(([id, name]) => [id, sameName(name, from) ? to : name])),
      names: now.names.map((name) => (sameName(name, from) ? to : name)),
      colors: move(now.colors), icons: move(now.icons), origin: move(now.origin),
    }));
    return 'ok';
  };
  const onDelete = (name) => change((now) => ({
    groups: Object.fromEntries(Object.entries(now.groups).filter(([, value]) => !sameName(value, name))),
    names: now.names.filter((known) => !sameName(known, name)),
    colors: withoutKey(now.colors, groupColorKey(name)),
    icons: withoutKey(now.icons, groupColorKey(name)),
    origin: withoutKey(now.origin, groupColorKey(name)),
  }));
  const onIcon = (name, icon) => change((now) => {
    const key = groupColorKey(name);
    const clean = icon ? normalizeGroupIcon(icon) : null;
    return { ...now, icons: clean ? { ...now.icons, [key]: clean } : withoutKey(now.icons, key) };
  });
  const onColor = (name, color) => {
    if (isGroupColor(color)) change((now) => ({ ...now, colors: { ...now.colors, [groupColorKey(name)]: color.toLowerCase() } }));
  };
  const onResetColor = (name) => change((now) => ({ ...now, colors: withoutKey(now.colors, groupColorKey(name)) }));
  const onToggleMember = (name, accountId, member) => change((now) => {
    const groups = { ...now.groups };
    if (member) groups[accountId] = now.names.find((known) => sameName(known, name)) || name;
    else delete groups[accountId];
    return { ...now, groups };
  });

  const rows = useMemo(() => allGroups(sample.groups, sample.names).map(({ name, count }) => {
    const key = groupColorKey(name);
    const members = liveIds.filter((id) => sameName(sample.groups[id] || '', name));
    return {
      name, count, members,
      unread: members.reduce((sum, id) => sum + (unreadPerAccount?.[id] || 0), 0),
      color: getGroupColor(sample.colors, name),
      customColor: Object.hasOwn(sample.colors, key),
      icon: sample.icons[key] || null,
    };
  }).sort((a, b) => compareNames(a.name, b.name)), [sample, liveIds, unreadPerAccount]);
  const people = ordered.map((account) => ({
    id: account.id, name: labelOf(account),
    initial: getAccountInitial(account, displayNames?.[account.id]), color: getAccountColor(accountColors || {}, account),
    image: accountImages[account.id] || null,
  }));
  const sections = useMemo(() => groupAccounts(ordered, sample.groups), [ordered, sample.groups]);
  const unreadOf = (name) => liveIds.filter((id) => sameName(sample.groups[id] || '', name))
    .reduce((sum, id) => sum + (unreadPerAccount?.[id] || 0), 0);

  const keep = () => {
    if (readOnly) return;
    const renamed = keepGroups(sample, start);
    // From now on the kept groups are the ones the sample starts from.
    const now = savedGroups((useMailStore.getState().accounts || []).map((account) => account.id));
    setStart(now);
    setSample(now);
    setKept(renamed ? 'kept' : 'partly');
  };
  const reset = () => { setSample(start); setKept(null); };

  return (
    <div data-testid="lesson-groups" className="mb-3 rounded-xl border border-mail-border bg-mail-surface p-3.5" inert={readOnly ? '' : undefined}>
      <p className="mb-3 text-[13px] font-semibold">{t('tips.t22.sampleIntro')}</p>
      <div className="grid gap-3 sm:grid-cols-[15rem_minmax(0,1fr)] items-start">
        <div data-testid="lesson-groups-sidebar" className="rounded-[10px] border border-mail-border bg-mail-surface p-2 min-w-0">
          <div className="sidebar-section-heading"><h2>{t('workspace.accounts')}</h2></div>
          <AccountSections sections={sections} collapsed={collapsed} selectedGroup={null} unreadOf={unreadOf}
            onOpenGroup={noop} onToggleGroup={(name) => setCollapsed((now) => ({ ...now, [name]: !now[name] }))}
            groupColors={sample.colors} groupIcons={sample.icons}
            renderAccount={(account) => (
              <div key={account.id}>
                <ExpandedAccountRow account={account} label={labelOf(account)} isActive={false}
                  color={getAccountColor(accountColors || {}, account)} initial={getAccountInitial(account, displayNames?.[account.id])}
                  image={accountImages[account.id]} unifiedInbox={false} connectionStatus="connected" unreadCount={unreadPerAccount?.[account.id] || 0}
                  onActivate={noop} onActivateInbox={noop} onOpenBackup={noop} />
              </div>
            )} />
        </div>
        <div className="min-w-0">
          <GroupsView groups={rows} accounts={people} colors={AVATAR_COLORS} maskIcons={maskIcons}
            onRename={onRename} onCreate={onCreate} onDelete={onDelete} onIcon={onIcon} onColor={onColor}
            onResetColor={onResetColor} onToggleMember={onToggleMember} />
        </div>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Button variant="primary" size="sm" data-testid="lesson-groups-keep" onClick={keep}>{t('tips.t22.keep')}</Button>
        <Button variant="secondary" size="sm" data-testid="lesson-groups-reset" onClick={reset}>
          <Undo2 size={14} aria-hidden="true" />{t('tips.t6.resetSample')}
        </Button>
        {kept === 'kept' && (
          <span data-testid="lesson-groups-kept" role="status" className="inline-flex items-center gap-1.5 text-[13px] text-mail-success">
            <Check size={14} aria-hidden="true" />{t('tips.t22.kept')}
          </span>
        )}
        {kept === 'partly' && (
          <span data-testid="lesson-groups-partly" role="alert" className="inline-flex items-center gap-1.5 text-[13px] text-mail-danger">
            <AlertCircle size={14} aria-hidden="true" />{t('tips.t22.keptPartly')}
          </span>
        )}
      </div>
    </div>
  );
}

/** The person's visible accounts, in the sidebar's order. */
function useVisibleAccounts() {
  const accounts = useMailStore((s) => s.accounts);
  const hiddenAccounts = useSettingsStore((s) => s.hiddenAccounts);
  return useMemo(() => {
    const all = useSettingsStore.getState().getOrderedAccounts?.(accounts || []) || accounts || [];
    return all.filter((account) => !hiddenAccounts?.[account.id]);
  }, [accounts, hiddenAccounts]);
}

/**
 * A group-row option's sample (`value`: the look it offers): the sidebar's own group rows
 * (AccountGroupHeader) in that look with their accounts under them, over the groups the lesson's
 * sample holds (else the saved ones), or an example group holding the person's accounts when there
 * is no group yet. The group rows are outlined as what changes. A picture: nothing in it is
 * reachable, and a click on it picks the option (SettingTip).
 */
export function GroupRowsPreview({ value }) {
  const t = useT();
  const pa = usePrivateAttr();
  const ordered = useVisibleAccounts();
  const copy = useSampleCopy((s) => s.copy);
  const savedGroups = useSettingsStore((s) => s.accountGroups);
  const savedColors = useSettingsStore((s) => s.accountGroupColors);
  const savedIcons = useSettingsStore((s) => s.accountGroupIcons);
  const displayNames = useSettingsStore((s) => s.displayNames);
  const accountColors = useSettingsStore((s) => s.accountColors);
  const unreadPerAccount = useSettingsStore((s) => s.unreadPerAccount);
  const accountImages = useAccountImages(ordered);
  const groups = copy?.groups || savedGroups || {};
  const named = groupAccounts(ordered, groups).filter((section) => section.name !== null && section.accounts.length);
  const example = { name: t('workspace.groupRowsSample'), accounts: ordered };
  const sections = (named.length ? named : [example]).slice(0, PREVIEW_GROUPS)
    .map((section) => ({ ...section, accounts: section.accounts.slice(0, PREVIEW_ACCOUNTS) }));
  const unreadOf = (accounts) => accounts.reduce((sum, account) => sum + (unreadPerAccount?.[account.id] || 0), 0);
  return (
    <div data-testid="lesson-group-rows" inert="" className="rounded-[10px] border border-mail-border bg-mail-surface px-2 pb-2 pt-1 min-w-0">
      <div className="sidebar-section-heading"><h2>{t('workspace.accounts')}</h2></div>
      {sections.map((section, index) => (
        <div key={section.name} role="group" aria-label={pa(section.name, 'name')}>
          <div className="relative -mx-1 px-1 py-[3px]">
            <AccountGroupHeader name={section.name} collapsed={false} selected={false} unread={unreadOf(section.accounts)}
              onOpen={noop} onToggle={noop} colors={copy?.colors || savedColors} icons={copy?.icons || savedIcons} groupStyle={value} />
            <FocusRing part="group" at="above" label={index === 0} />
          </div>
          {section.accounts.map((account) => (
            <ExpandedAccountRow key={account.id} account={account} label={displayNames?.[account.id] || account.name || account.email || ''}
              isActive={false} color={getAccountColor(accountColors || {}, account)} initial={getAccountInitial(account, displayNames?.[account.id])}
              image={accountImages[account.id]} unifiedInbox={false} connectionStatus="connected" unreadCount={unreadPerAccount?.[account.id] || 0}
              onActivate={noop} onActivateInbox={noop} onOpenBackup={noop} />
          ))}
        </div>
      ))}
    </div>
  );
}
