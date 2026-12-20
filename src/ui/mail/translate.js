import { getLocale, t, useT } from '../../i18n/index.js';
import { selectionText } from './translateSelection.js';

// The mail workspace names catalog keys by their English text. Controls that
// already exist elsewhere reuse the app's key.
const app = {
  'All mail': 'sidebar.allMail',
  Server: 'search.location.server',
  Vault: 'search.location.vault',
  List: 'explorer.list',
  Senders: 'workspace.senders',
  Timeline: 'list.timeline',
  Explorer: 'explorer.name',
  Unread: 'views.filter.unread',
  Starred: 'views.filter.starred',
  Attachments: 'views.builtin.attachments',
  'Clear selection': 'selection.clearSelection',
  Paused: 'abd.pause.user',
  None: 'account.none',
  'Search history': 'settings.behavior.searchHistory',
  'See all': 'search.operators.hintShow',
  Tags: 'views.filter.tags',
  Tag: 'autoTag.tag',
};

const keys = {
  View: 'desk.view',
  'Select messages': 'desk.selectMessages',
  'Clear {label}': 'desk.clearLabel',
  'Message location and backup': 'desk.messageLocationAndBackup',
  'Message locations': 'desk.messageLocations',
  'Filters and view': 'desk.filtersAndView',
  'Show {emails}': 'desk.showEmails',
  'Show only': 'desk.showOnly',
  'With attachments': 'desk.withAttachments',
  Location: 'desk.location',
  'Hide from inbox': 'desk.hideFromInbox',
  'Hide saved views': 'desk.hideSavedViews',
  'Restore saved layout': 'desk.restoreSavedLayout',
  '{count} views': 'desk.countViews',
  'Paused. Your choices are saved when you apply.': 'desk.pausedYourChoicesAreSavedWhen',
  'Follows {parent}. Changes here override that choice.': 'desk.followsParentChangesHereOverrideThat',
  'Hidden emails stay in their saved views. Each message counts once per folder.': 'desk.hiddenEmailsStayInTheirSaved',
  'All mail counts a message once when both the vault and the server have a copy.': 'desk.allMailCountsAMessageOnce',
  'Remove {query} from history': 'desk.removeQueryFromHistory',
  History: 'desk.history',
  'Browse tags': 'desk.browseTags',
  'Filter history': 'desk.filterHistory',
  'Search tags': 'desk.searchTags',
  'No matches': 'common.noMatches',
  'No tags yet': 'desk.noTagsYet',
  'No recent searches': 'desk.noRecentSearches',
  'From date': 'desk.fromDate',
  'To date': 'desk.toDate',
  ...selectionText,
};

export function deskText(key, values = {}) {
  if (!key) return '';
  if (Object.hasOwn(app, key)) return t(app[key], values);
  const locale = getLocale();
  const vars = Object.fromEntries(
    Object.entries(values).map(([name, value]) => [name, typeof value === 'number' ? value.toLocaleString(locale) : value]),
  );
  if (Object.hasOwn(keys, key)) return t(keys[key], vars);
  return key.replace(/\{(\w+)\}/g, (original, name) => vars[name] ?? original);
}

export function useDeskText() {
  useT();
  return deskText;
}
