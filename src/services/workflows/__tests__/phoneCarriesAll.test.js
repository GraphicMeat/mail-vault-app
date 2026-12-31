// The set-up code carries every choice the phone keeps: a new setting goes along, or is named here
// as the phone's own.
import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { PREF_DEFAULTS } from '../../../mobile/prefs';
import { PHONE_GLOBAL_KEYS, PHONE_SHARED_ACCOUNT_MAPS, PHONE_SHARED_KEYS, PHONE_SHARED_PREF_KEYS } from '../transferAccounts';

vi.mock('../../daemonClient', () => ({ daemonCall: vi.fn() }));
vi.mock('../../../mobile/transport', () => ({ daemonCall: vi.fn(), requestNotificationPermission: vi.fn() }));
const { SHARED_SETTINGS } = await import('../../../preview/storage');

// Sent in a shape of their own (phoneQr): the look, notifications, templates, quick actions,
// folder colours, groups, the lessons (their days, read and deleted), AI, the download window, and the accounts' order.
const OWN_SHAPE = ['theme', 'palette', 'customPalette', 'mailChime', 'notificationSound', 'importantSenders', 'templates', 'quickActions',
  'quickActionsReader', 'folderIconColors', 'accountGroups', 'tipsStartedAt', 'tipsDone', 'aiEnabled', 'aiEndpointUrl', 'aiEndpointModel', 'aiSkipPreview', 'fetchMode', 'accountOrder',
  'searchHistory', 'filterUsageHistory', 'lastComposeIdentity'];
// Of no use on the phone, or wrong there: how much its log says, where the explorer was left, the
// threads quick replies were dismissed on, sizes of a computer window's panes, labels that are tags
// now (tags travel), and the link and tracker marks, which the phone finds in each mail itself.
const NOT_SENT = ['logVerbosity', 'explorerPaths', 'dismissedQuickReplyThreads', 'listPaneSize', 'listPaneHeight', 'viewerPaneSize',
  'localMailLabels', 'localMailLabelAssignments', 'lessonLeaveAsked', 'linkAlerts', 'trackerAlerts',
  'bubblesLift' /* a height on this screen */, 'connectionAlertsShownAt' /* when this phone last asked */];

it('sends every phone setting, or names it as the phone\'s own', () => {
  const sent = [...PHONE_GLOBAL_KEYS, ...PHONE_SHARED_PREF_KEYS, ...PHONE_SHARED_KEYS, ...PHONE_SHARED_ACCOUNT_MAPS, ...OWN_SHAPE];
  const phone = [...Object.keys(PREF_DEFAULTS), ...SHARED_SETTINGS];
  expect(phone.filter(k => !sent.includes(k) && !NOT_SENT.includes(k))).toEqual([]);
  expect(NOT_SENT.filter(k => sent.includes(k) || !phone.includes(k))).toEqual([]);
  // A preference sent by its name is one the phone has.
  expect(PHONE_SHARED_PREF_KEYS.filter(k => !(k in PREF_DEFAULTS))).toEqual([]);
});

it('sends the shared choices the engine takes, and no other', () => {
  const table = readFileSync('src-mobile-engine/src/transfer.rs', 'utf8').match(/const SHARED_FROM_DESKTOP[^=]*= &\[([\s\S]*?)\n\];/)[1];
  const names = shape => [...table.matchAll(/\("(\w+)", Shape::(\w+)\)/g)].filter(m => (m[2] === 'ByAccount') === shape).map(m => m[1]).sort();
  expect(names(false)).toEqual([...PHONE_SHARED_KEYS].sort());
  expect(names(true)).toEqual([...PHONE_SHARED_ACCOUNT_MAPS].sort());
});
