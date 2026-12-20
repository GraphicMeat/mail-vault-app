import React, { useMemo, useState } from 'react';
import { Check } from 'lucide-react';
import { useSelectionStore } from '../../stores/selectionStore';
import { t, useT } from '../../i18n/index.js';
import { deskText } from './translate.js';
import { Sheet } from './Sheet';

const emailCount = (count) => t('common.emailCount', { count });
const recent = [
  ['bulk.ops.today', 0, 0],
  ['bulk.ops.yesterday', 1, 1],
  ['views.within.7', 6, 0],
  ['views.within.30', 29, 0],
  ['views.within.90', 89, 0],
];

// Date controls use local calendar days. Comparing day strings keeps both
// endpoints inclusive, including across daylight saving changes.
function dayOf(date) {
  const two = (n) => String(n).padStart(2, '0');
  return [date.getFullYear(), two(date.getMonth() + 1), two(date.getDate())].join('-');
}

function Choice({ label, count, on, choose }) {
  return (
    <button type="button" className="desk-row" aria-pressed={on} onClick={choose}>
      <span className="desk-date-check">{on && <Check size={14} strokeWidth={3} />}</span>
      <span>{label}</span>
      <span className="desk-value">{emailCount(count)}</span>
    </button>
  );
}

export function DateSelection({
  rows,
  selected,
  selKey,
  scope,
  dateRange,
  loaded,
  total,
  onLoadMore,
  loadingMore,
  onBulk,
  onClose,
}) {
  const t = useT();
  const replaceSelection = useSelectionStore((s) => s.setSelection);
  const selectRows = useSelectionStore((s) => s.setEmailsSelected);
  const [mode, setMode] = useState('Years');
  const [years, setYears] = useState([]);
  const [period, setPeriod] = useState('bulk.ops.today');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [add, setAdd] = useState(true);

  // Use the same filtered folder/search rows as Select shown, before the
  // reader groups conversations or adds context from Sent. A UID alone
  // can't distinguish identical numbers in two accounts or folders.
  const { messages, byYear } = useMemo(() => {
    const dated = new Map();
    const totals = new Map();
    for (const row of rows) {
      const key = selKey(row);
      if (dated.has(key)) continue;
      const timestamp = row.date || row.internalDate;
      if (timestamp == null) continue;
      const date = new Date(timestamp);
      if (Number.isNaN(date.getTime())) continue;
      const year = date.getFullYear();
      dated.set(key, { key, row, year, day: dayOf(date) });
      totals.set(year, (totals.get(year) || 0) + 1);
    }
    return { messages: [...dated.values()], byYear: [...totals].sort(([a], [b]) => b - a) };
  }, [rows, selKey]);

  const between = (start, end) =>
    messages.filter((m) => (!start || m.day >= start) && (!end || m.day <= end));
  const today = new Date();
  const ago = (n) => dayOf(new Date(today.getFullYear(), today.getMonth(), today.getDate() - n));
  const presets =
    mode === 'Recent' &&
    recent.map(([label, start, end]) => ({
      label,
      matches: between(ago(start), ago(end)),
    }));
  let matches = [];
  if (mode === 'Years') matches = messages.filter((m) => years.includes(m.year));
  else if (mode === 'Recent') matches = presets.find((p) => p.label === period).matches;
  else if (from || to) matches = between(from, to);
  const adding = selected.size > 0 && add;
  const pending = adding ? matches.filter((m) => !selected.has(m.key)) : matches;
  const action = adding
    ? t('contacts.review.add')
    : selected.size
      ? deskText('Replace with')
      : t('mobile.quickActions.select');
  function preview() {
    if (mode === 'Years' && !years.length) return deskText('Choose one or more years.');
    if (mode === 'Date range') {
      if (!from && !to) return deskText('Choose a start date, an end date or both.');
      if (from && to && from > to) return deskText('The end date must be on or after the start date.');
    }
    if (!matches.length) return deskText('No emails match these dates.');
    if (!adding) return t('common.selectedCount', { count: matches.length });
    if (!pending.length) return deskText('All matching emails are already selected.');
    return t('common.selectedCount', { count: selected.size + pending.length });
  }

  function apply() {
    const emails = pending.map((m) => m.row);
    if (adding) selectRows(emails, true);
    else
      replaceSelection(
        pending.map((m) => m.key),
        emails,
      );
    onClose();
  }

  return (
    <Sheet
      title={deskText('Select by date')}
      onClose={onClose}
      footer={
        <>
          <button type="button" onClick={onClose}>
            {t('common.cancel')}
          </button>
          <button type="button" className="desk-primary" disabled={!pending.length} onClick={apply}>
            {pending.length ? action + ' ' + emailCount(pending.length) : deskText('Select emails')}
          </button>
        </>
      }
    >
      <div className="desk-date-summary">
        <strong>
          {scope} · {deskText('{count} shown', { count: emailCount(rows.length) })}
        </strong>
        {dateRange && <span>{dateRange}</span>}
        {loaded < total && (
          <span role="status">{deskText('{count} of {total} loaded', { count: loaded, total })}</span>
        )}
        {onLoadMore && (
          <button className="desk-load-all" type="button" disabled={loadingMore} onClick={onLoadMore}>
            {t('explorer.loadMore')}
          </button>
        )}
        {onBulk && (
          <button
            type="button"
            className="desk-load-all"
            onClick={() => {
              onClose();
              onBulk();
            }}
          >
            {t('bulk.ops.bulkEmailOperations')}
          </button>
        )}
      </div>
      <div className="desk-scope" role="group" aria-label={deskText('Select by date')}>
        {['Years', 'Recent', 'Date range'].map((option) => (
          <button key={option} type="button" aria-pressed={mode === option} onClick={() => setMode(option)}>
            {option === 'Date range' ? t('search.dateRange') : deskText(option)}
          </button>
        ))}
      </div>
      {selected.size > 0 && (
        <div
          className="desk-scope"
          role="group"
          aria-label={t('common.selectedCount', { count: selected.size })}
        >
          <button type="button" aria-pressed={add} onClick={() => setAdd(true)}>
            {deskText('Add to {count} selected', { count: selected.size })}
          </button>
          <button type="button" aria-pressed={!add} onClick={() => setAdd(false)}>
            {deskText('Replace selection')}
          </button>
        </div>
      )}
      <div className={mode === 'Years' ? 'desk-date-years' : 'desk-group'}>
        {mode === 'Years' &&
          byYear.map(([year, count]) => (
            <Choice
              key={year}
              label={year}
              count={count}
              on={years.includes(year)}
              choose={() =>
                setYears((prev) => (prev.includes(year) ? prev.filter((y) => y !== year) : [...prev, year]))
              }
            />
          ))}
        {mode === 'Recent' &&
          presets.map(({ label, matches }) => (
            <Choice
              key={label}
              label={t(label)}
              count={matches.length}
              on={period === label}
              choose={() => setPeriod(label)}
            />
          ))}
        {mode === 'Date range' && (
          <>
            <label className="desk-row desk-date-field">
              {t('common.from')}
              <input type="date" value={from} onChange={(event) => setFrom(event.target.value)} />
            </label>
            <label className="desk-row desk-date-field">
              {t('common.to')}
              <input type="date" value={to} onChange={(event) => setTo(event.target.value)} />
            </label>
          </>
        )}
      </div>
      <p className="desk-date-preview" role="status">
        {preview()}
      </p>
      <p>{deskText('Dates apply only to the emails shown, including individual messages in threads.')}</p>
    </Sheet>
  );
}
