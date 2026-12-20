import React, { useEffect, useState, useRef } from 'react';
import {
  ChevronRight,
  Check,
  ListChecks,
  Mail,
  SlidersHorizontal,
  FlaskConical,
  Users,
  ArrowUpRight,
  RotateCcw,
  Search,
  AlertCircle,
} from 'lucide-react';
import { Sheet } from './Sheet';
import { demoBackend, resetDemoSession, flushDemoPersistence } from '../../src/demo/runtime';
import { useScheduledStore } from '../../src/stores/scheduledStore';
import { features, settings, checks } from './catalog';
import { Setup } from './Setup';
import { Portable } from './Portable';
import { Recovery } from './Recovery';
import { Operations } from './Operations';
import './lab.css';

const query = new URLSearchParams(location.search);
const framed = parent !== window && new URL(document.referrer || location.href).origin === location.origin;
const host = framed ? parent : window;
const deviceNames = {
  desktop: 'Desktop',
  ipad: 'iPad',
  iphone: 'iPhone',
  'fold-open': 'Duo open',
  'fold-closed': 'Duo folded',
};
const currentDevice = () => {
  const d = new URLSearchParams(host.location.search).get('device');
  return Object.hasOwn(deviceNames, d) ? d : globalThis.__MV_PHONE__ ? 'iphone' : 'desktop';
};
function readStatus(device) {
  try {
    return JSON.parse(localStorage.getItem('mv-checks-' + device) || '{}') || {};
  } catch {
    return {};
  }
}
function exportChecks() {
  const devices = Object.keys(deviceNames);
  const columns = devices.map(readStatus);
  const records = [
    ['ID', 'Test', 'Location', ...Object.values(deviceNames)],
    ...[...checks, ...features, ...settings].map((row) => [
      row.id,
      row.title,
      row.context || '',
      ...columns.map((results) => results[row.id] || 'Pending'),
    ]),
  ];
  const csv = records
    .map((row) => row.map((field) => '"' + field.replaceAll('"', '""') + '"').join(','))
    .join('\r\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob(['\uFEFF', csv], { type: 'text/csv;charset=utf-8' }));
  a.download = 'MailVault-demo-results.csv';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

const profile = globalThis.__MV_PROFILE__;
const profiles = {
  studio: ['Studio', 'Advanced · five accounts · Premium'],
  regular: ['Regular', 'Installation defaults · empty history'],
  migrated: ['Upgraded', 'Older preferences brought forward'],
  free: ['Free', 'One account · limited features'],
  expired: ['Expired', 'Lapsed subscription'],
  limit: ['Device limit', 'Premium · all three slots in use'],
  empty: ['No accounts', 'First connection'],
  delay: ['Undo send', 'Ten-second delivery delay'],
  media: ['Rich email', 'UTF-8 source and inline images'],
};
const groups = {
  checks: ['Review checklist', ListChecks, checks],
  features: ['Features', Mail, features],
  settings: ['Settings', SlidersHorizontal, settings],
};
const labs = {
  schedule: 'Scheduled delivery',
  queue: 'Outbox and retry',
  offline: 'Offline selection',
  setup: 'Account setup',
  permissions: 'Access and keychain',
  transfer: 'Phone transfer',
  plans: 'Subscriptions',
  archive: 'Archive and delete',
  restore: 'Backup and migration',
  import: 'Mail import and export',
  portable: 'Portable drive',
  alerts: 'Notifications',
  files: 'Files and sharing',
  ai: 'AI writing',
  code: 'Sign-in code',
  system: 'Desktop and updates',
  renderer: 'Reader engine',
};
const known = (k) =>
  Object.hasOwn(labs, k) ||
  Object.hasOwn(groups, k) ||
  ['profiles', 'home', 'simulations', 'reset'].includes(k);
const active = [...checks, ...features, ...settings].find((x) => x.id === query.get('review'));
const rpc = (method, params = {}) => demoBackend.invoke('daemon_rpc', { method, params });

function ReaderWindow({ mail, close }) {
  const ref = useRef();
  const [large, resize] = useState(false);
  useEffect(() => {
    const el = ref.current;
    el.showModal();
    return () => el.close();
  }, []);
  return (
    <dialog
      ref={ref}
      className="lab-window"
      data-large={large}
      aria-label={mail.title}
      onKeyDown={(e) => e.stopPropagation()}
      onCancel={close}
    >
      <header>
        <div>
          <small>Demo window</small>
          <strong>{mail.title}</strong>
        </div>
        <button onClick={() => resize(!large)}>{large ? 'Restore' : 'Expand'}</button>
        <button onClick={close}>Close</button>
      </header>
      <iframe sandbox="allow-scripts" referrerPolicy="no-referrer" title={mail.title} srcDoc={mail.html} />
    </dialog>
  );
}

export function Lab() {
  const [page, set] = useState(() => (known(query.get('test')) ? query.get('test') : null));
  const [mail, show] = useState(null);
  const [find, search] = useState('');
  const [device, setDevice] = useState(currentDevice);
  const [status, record] = useState(() => readStatus(device));
  useEffect(() => {
    function change() {
      const name = currentDevice();
      setDevice(name);
      record(readStatus(name));
    }
    host.addEventListener('demo-device', change);
    return () => host.removeEventListener('demo-device', change);
  }, []);
  const nextTest =
    active &&
    Object.values(groups)
      .find((g) => g[2].includes(active))?.[2]
      .find((row) => row.id !== active.id && !status[row.id]);
  const [filter, only] = useState('all');
  const [expanded, expand] = useState(null);
  const current = groups[page];
  const simulation = Object.hasOwn(labs, page);
  const previous = simulation ? 'simulations' : 'home';
  const [checkUpdate, setCheckUpdate] = useState(false);
  const switchTo = (k) => {
    setCheckUpdate(k === 'check-update');
    if (k === 'check-update') k = 'system';
    set(k);
    search('');
    only('all');
    expand(null);
  };
  useEffect(() => {
    const open = (e) => switchTo(e.detail === 'check-update' || known(e.detail) ? e.detail : 'home');
    const read = (e) => show(e.detail);
    const key = (e) => {
      if (
        e.code === 'KeyT' &&
        e.altKey &&
        e.shiftKey &&
        !e.target.closest?.('input,textarea,[contenteditable=true]')
      ) {
        e.preventDefault();
        e.stopImmediatePropagation();
        switchTo('home');
      }
    };
    window.addEventListener('keydown', key, true);
    window.addEventListener('demo-tests', open);
    window.addEventListener('demo-reader', read);
    return () => {
      window.removeEventListener('keydown', key, true);
      window.removeEventListener('demo-tests', open);
      window.removeEventListener('demo-reader', read);
    };
  }, []);
  useEffect(() => {
    let running = false;
    const run = async () => {
      if (running) return;
      running = true;
      try {
        const now = Date.now();
        if (useScheduledStore.getState().rows.some((r) => r.status === 'queued' && r.fireAt <= now)) {
          await rpc('scheduled.demo_tick', { at: now });
          await useScheduledStore.getState().loadRows();
        }
      } finally {
        running = false;
      }
    };
    const timer = setInterval(run, 2000);
    return () => clearInterval(timer);
  }, []);
  const close = () => {
    switchTo(null);
    if (framed && host.location.search.includes('test=')) host.dispatchEvent(new CustomEvent('demo-closed'));
    for (const w of new Set([window, host])) {
      const u = new URL(w.location.href);
      if (!u.searchParams.has('test')) continue;
      u.searchParams.delete('test');
      w.history.replaceState(w.history.state, '', u.href);
    }
  };
  async function go(action, review = null) {
    const params = new URLSearchParams(action.replace(/^\?/, ''));
    const target = params.get('test');
    if (known(target) && params.size === 1 && !review) {
      switchTo(target);
      return;
    }
    const u = new URL(host.location.href);
    if (
      ['empty', 'limit', 'expired', 'free'].includes(profile) &&
      review &&
      !params.has('profile') &&
      !params.has('test')
    )
      params.set('profile', 'studio');
    for (const k of [...u.searchParams.keys()])
      if (
        ![
          'device',
          'rotate',
          'theme',
          'profile',
          'layout',
          'screen',
          'lang',
          'camera',
          'platform',
          'os',
        ].includes(k)
      )
        u.searchParams.delete(k);
    for (const [k, v] of params) u.searchParams.set(k, v);
    if (review) u.searchParams.set('review', review);
    await flushDemoPersistence();
    host.location.assign(u.href);
  }
  const mark = (id, value) => {
    const next = { ...status, [id]: status[id] === value ? undefined : value };
    record(next);
    try {
      localStorage.setItem('mv-checks-' + device, JSON.stringify(next));
    } catch {}
  };
  const marks = (id) => (
    <div className="lab-marks">
      {['Pass', 'Issue'].map((label) => (
        <button key={label} aria-pressed={status[id] === label} onClick={() => mark(id, label)}>
          {label}
        </button>
      ))}
    </div>
  );
  const menu = (label, fn, Icon = ChevronRight, caption = null) => (
    <button key={label} className="desk-row" onClick={fn}>
      <Icon size={18} />
      <span>
        {label}
        {caption && <small>{caption}</small>}
      </span>
      {Icon !== ChevronRight && <ChevronRight size={16} />}
    </button>
  );
  const title =
    current?.[0] ||
    labs[page] ||
    { home: 'Test center', simulations: 'Simulations', profiles: 'Demo profiles', reset: 'Reset profile?' }[
      page
    ];
  const rows = current?.[2].filter(
    (item) =>
      [item.id, item.title, item.context, item.detail]
        .join(' ')
        .toLowerCase()
        .includes(find.trim().toLowerCase()) &&
      (filter === 'all' || (status[item.id] || 'Pending') === filter),
  );
  const Simulator =
    page === 'portable'
      ? Portable
      : ['setup', 'permissions', 'plans', 'transfer'].includes(page)
        ? Setup
        : ['archive', 'restore', 'import'].includes(page)
          ? Recovery
          : Operations;
  return (
    <>
      {mail && <ReaderWindow mail={mail} close={() => show(null)} />}
      {page && (
        <Sheet title={title} onBack={page === 'home' ? null : () => switchTo(previous)} onClose={close}>
          <section className="lab-stack">
            {page === 'home' && (
              <>
                <div className="lab-caption">
                  {deviceNames[device]} · {profiles[profile][0]} profile
                </div>
                {active && (
                  <div className="lab-card">
                    <small>Current test · {active.id}</small>
                    <strong>{active.title}</strong>
                    <p>{active.detail}</p>
                    {marks(active.id)}
                    {status[active.id] && nextTest && (
                      <button className="lab-action" onClick={() => go(nextTest.action, nextTest.id)}>
                        Next · {nextTest.title}
                      </button>
                    )}
                    {active.sim && (
                      <button className="lab-action" onClick={() => switchTo(active.sim)}>
                        Try {labs[active.sim]}
                      </button>
                    )}
                  </div>
                )}
                <div className="desk-group">
                  {Object.entries(groups).map(([k, [name, Icon, list]]) =>
                    menu(
                      name,
                      () => switchTo(k),
                      Icon,
                      list.filter((i) => status[i.id] === 'Pass').length +
                        ' of ' +
                        list.length +
                        ' passed' +
                        (k === 'checks' ? ' · First six are blockers' : ''),
                    ),
                  )}
                </div>
                <div className="desk-group">
                  {menu(
                    'Simulations',
                    () => switchTo('simulations'),
                    FlaskConical,
                    'Delivery, storage, access and system events',
                  )}
                  {menu('Demo profiles', () => switchTo('profiles'), Users, profiles[profile][0])}
                </div>
                <div className="desk-group">
                  {menu(
                    'All devices',
                    () => {
                      host.location.href = new URL(
                        './mobile.html?device=' + device + '&profile=' + profile,
                        location.href,
                      ).href;
                    },
                    ArrowUpRight,
                  )}
                  {menu('Export results for all devices', exportChecks, ArrowUpRight, 'CSV download')}
                  {location.pathname.includes('/App/') &&
                    menu(
                      'Automated checks',
                      () => {
                        host.location.href = new URL('../Checks.html?device=' + device, location.href).href;
                      },
                      ArrowUpRight,
                      'Actions and outcomes for each device',
                    )}
                  {location.pathname.includes('/App/') &&
                    menu(
                      'Mobile settings comparison',
                      async () => {
                        await flushDemoPersistence();
                        host.location.href = new URL('../Mobile.html?device=' + device, location.href).href;
                      },
                      ArrowUpRight,
                      'Review mobile support and desktop-only settings',
                    )}
                  {menu('Reset this profile', () => switchTo('reset'), RotateCcw)}
                </div>
                <p>
                  Use fictional data only. Mail, purchases and device services stay in this browser. Checks
                  are saved separately for each device. Press Alt + Shift + T to return.
                </p>
              </>
            )}
            {page === 'profiles' && (
              <>
                <p>
                  Each profile has separate sample mail and preferences. Mobile layouts share one mobile
                  workspace. Regular uses one-tap delete on mobile. Delete everywhere always asks.
                </p>
                <div className="desk-group">
                  {Object.entries(profiles).map(([key, [name, caption]]) =>
                    menu(
                      name,
                      () =>
                        go(
                          'profile=' +
                            key +
                            ({
                              media: '&thread=media',
                              limit: '&settings=billing',
                              free: '&settings=billing',
                              expired: '&settings=billing',
                              delay: '&action=compose',
                              empty: '&test=setup',
                            }[key] || ''),
                        ),
                      profile === key ? Check : ChevronRight,
                      caption,
                    ),
                  )}
                </div>
                <button className="lab-action" onClick={() => go('profile=regular&onboarding=1')}>
                  First-run tour
                </button>
              </>
            )}
            {page === 'reset' && (
              <>
                <p>
                  Restore the {profiles[profile][0]} profile’s mail, drafts and preferences on{' '}
                  {globalThis.__MV_PHONE__ ? 'all mobile layouts' : 'desktop'}? Test results are kept.
                </p>
                <button className="lab-action" data-initial-focus onClick={close}>
                  Cancel
                </button>
                <button
                  className="lab-action primary"
                  onClick={async () => {
                    await resetDemoSession();
                    host.location.reload();
                  }}
                >
                  Reset {profiles[profile][0]}
                </button>
              </>
            )}
            {page === 'simulations' && (
              <>
                <p>
                  Try local examples of service responses and failures. Hardware and provider behavior still
                  need native testing.
                </p>
                <div className="desk-group">
                  {Object.entries(labs).map(([k, name]) => menu(name, () => switchTo(k)))}
                </div>
              </>
            )}
            {simulation && (
              <>
                <div className="lab-caption">Local simulation · fictional data</div>
                <Simulator key={page} kind={page} go={go} checkUpdate={checkUpdate} />
              </>
            )}
            {current && (
              <>
                <div className="lab-tools">
                  <label>
                    <Search size={16} />
                    <input
                      aria-label="Find test"
                      type="search"
                      placeholder={'Find in ' + current[0].toLowerCase()}
                      value={find}
                      onChange={(e) => search(e.target.value)}
                    />
                  </label>
                  <select aria-label="Result" value={filter} onChange={(e) => only(e.target.value)}>
                    <option value="all">All</option>
                    <option>Pending</option>
                    <option>Pass</option>
                    <option>Issue</option>
                  </select>
                </div>
                <p>
                  {rows.length} of {current[2].length} · {deviceNames[device]}
                  {page === 'settings'
                    ? ' · Phone labels follow the settings index. Check device notices in the app.'
                    : ''}
                </p>
                <div className="desk-group">
                  {rows.map((item) => (
                    <React.Fragment key={item.id}>
                      <button
                        className="desk-row lab-row"
                        aria-expanded={expanded === item.id}
                        onClick={() => expand(expanded === item.id ? null : item.id)}
                      >
                        <small>{item.id}</small>
                        <span>
                          {item.title}
                          {item.context && <small>{item.context}</small>}
                        </span>
                        {status[item.id] === 'Pass' ? (
                          <Check aria-label="Passed" size={17} />
                        ) : status[item.id] === 'Issue' ? (
                          <AlertCircle aria-label="Issue" size={17} />
                        ) : (
                          <ChevronRight size={16} />
                        )}
                      </button>
                      {expanded === item.id && (
                        <div className="lab-info">
                          <p>{item.detail}</p>
                          {!item.unavailable && (
                            <button className="lab-action primary" onClick={() => go(item.action, item.id)}>
                              Open{' '}
                              {item.action.includes('test=')
                                ? 'simulation'
                                : page === 'settings'
                                  ? 'setting'
                                  : 'demo'}
                            </button>
                          )}
                          {item.sim && (
                            <button className="lab-action" onClick={() => go('test=' + item.sim, item.id)}>
                              Try {labs[item.sim]}
                            </button>
                          )}
                          {item.desktop && globalThis.__MV_PHONE__ && (
                            <button
                              className="lab-action"
                              onClick={async () => {
                                await flushDemoPersistence();
                                host.location.href = new URL(
                                  './mobile.html?device=desktop&' + item.action + '&review=' + item.id,
                                  location.href,
                                ).href;
                              }}
                            >
                              Open desktop controls
                            </button>
                          )}
                          {marks(item.id)}
                        </div>
                      )}
                    </React.Fragment>
                  ))}
                </div>
                {!rows.length && <p>No matching tests. Change the search or result filter.</p>}
              </>
            )}
          </section>
        </Sheet>
      )}
    </>
  );
}
