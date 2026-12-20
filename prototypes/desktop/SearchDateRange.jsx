import React, { useEffect, useRef, useState } from 'react';
import { Calendar, CalendarCell, CalendarGrid, Button } from 'react-aria-components';
import { getLocalTimeZone, parseDate, today } from '@internationalized/date';
import { CalendarDays, ChevronDown, ChevronLeft, ChevronRight, X } from 'lucide-react';
import { getLocale, useT } from '../../src/i18n';
import { deskText } from './translate.js';

const periods = [
  ['week', 7],
  ['month', 30],
  ['threeMonths', 90],
  ['year', 365],
];

export const displayDay = (value) =>
  parseDate(value)
    .toDate(getLocalTimeZone())
    .toLocaleDateString(getLocale(), { year: 'numeric', month: 'short', day: 'numeric' });

function DateButton({ label, value, pressed, onPress, onClear }) {
  const t = useT();
  const text = value && displayDay(value);
  return (
    <div className="search-date-button">
      <button type="button" aria-expanded={pressed} onClick={onPress}>
        <span>{label}</span>
        <strong>{text || t('views.within.any')}</strong>
      </button>
      {value && (
        <button type="button" aria-label={deskText('Clear {label}', { label })} onClick={onClear}>
          <X size={15} />
        </button>
      )}
    </div>
  );
}

// Keep calendar navigation and keyboard handling inside the sheet. Use local
// calendar days for both ends so the whole last day counts in every zone.
export function SearchDateRange({ filters, onSetFilters }) {
  const t = useT();
  const { dateFrom: from, dateTo: to } = filters;
  const now = today(getLocalTimeZone());
  const [side, setSide] = useState(() =>
    new URLSearchParams(location.search).get('picker') === 'date' ? 'dateFrom' : null,
  );
  const [focus, setFocus] = useState(() => (from || to ? parseDate(from || to) : now));
  const group = useRef(null);
  const expand = (key) => {
    const next = side === key ? null : key;
    setSide(next);
    if (next) setFocus(parseDate(filters[next] || from || to || now.toString()));
  };
  useEffect(() => {
    if (side) group.current?.scrollIntoView({ block: 'nearest' });
  }, [side]);
  const choose = (date) => {
    onSetFilters({ [side]: date.toString() });
    setSide(side === 'dateFrom' && !to ? 'dateTo' : null);
  };
  const lower = side === 'dateTo' && from ? parseDate(from) : undefined;
  const upper = side === 'dateFrom' && to ? parseDate(to) : now;
  const selected = filters[side];
  const yearMin = lower?.year || 1900;
  const jump = (values) => {
    const date = focus.set(values);
    setFocus(date.compare(upper) > 0 ? upper : lower && date.compare(lower) < 0 ? lower : date);
  };
  return (
    <div ref={group} className="search-date-range">
      <div className="search-date-title">
        <CalendarDays size={16} /> {t('search.dateRange')}
        {(from || to) && (
          <button
            type="button"
            onClick={() => {
              onSetFilters({ dateFrom: null, dateTo: null });
              setSide(null);
            }}
          >
            {t('common.reset')}
          </button>
        )}
      </div>
      <div className="search-date-presets">
        {periods.map(([name, days]) => {
          const start = now.subtract({ days: days - 1 }).toString();
          const end = now.toString();
          return (
            <button
              type="button"
              key={name}
              aria-pressed={from === start && to === end}
              onClick={() => {
                onSetFilters({ dateFrom: start, dateTo: end });
                setSide(null);
              }}
            >
              {t('search.' + name)}
            </button>
          );
        })}
      </div>
      <div className="search-date-ends">
        {['dateFrom', 'dateTo'].map((key) => (
          <DateButton
            key={key}
            label={deskText(key === 'dateFrom' ? 'From date' : 'To date')}
            value={filters[key]}
            pressed={side === key}
            onPress={() => expand(key)}
            onClear={() => onSetFilters({ [key]: null })}
          />
        ))}
      </div>
      {side && (
        <Calendar
          className="search-calendar"
          aria-label={deskText(side === 'dateFrom' ? 'From date' : 'To date')}
          value={selected ? parseDate(selected) : null}
          minValue={lower}
          maxValue={upper}
          onChange={choose}
          focusedValue={focus}
          onFocusChange={setFocus}
        >
          <div className="search-calendar-bar">
            <label>
              <select
                aria-label={t('search.month')}
                value={focus.month}
                onChange={(event) => jump({ month: Number(event.target.value) })}
              >
                {Array.from({ length: 12 }, (_, i) => {
                  const month = focus.set({ month: i + 1, day: 1 });
                  return (
                    <option
                      key={i}
                      value={i + 1}
                      disabled={
                        month.compare(upper) > 0 || (lower && month.add({ months: 1 }).compare(lower) <= 0)
                      }
                    >
                      {month.toDate(getLocalTimeZone()).toLocaleDateString(getLocale(), { month: 'long' })}
                    </option>
                  );
                })}
              </select>
              <ChevronDown size={14} />
            </label>
            <label>
              <select
                aria-label={t('search.year')}
                value={focus.year}
                onChange={(event) => jump({ year: Number(event.target.value) })}
              >
                {Array.from({ length: upper.year - yearMin + 1 }, (_, i) => (
                  <option key={i} value={upper.year - i}>
                    {upper.year - i}
                  </option>
                ))}
              </select>
              <ChevronDown size={14} />
            </label>
            <Button slot="previous" aria-label={t('common.previousMonth')}>
              <ChevronLeft size={18} />
            </Button>
            <Button slot="next" aria-label={t('common.nextMonth')}>
              <ChevronRight size={18} />
            </Button>
          </div>
          <CalendarGrid>
            {(date) => {
              const iso = date.toString();
              return (
                <CalendarCell
                  date={date}
                  data-day={iso}
                  data-edge={iso === from || iso === to || undefined}
                  data-range={
                    from && to && from < to && iso >= from && iso <= to
                      ? iso === from
                        ? 'start'
                        : iso === to
                          ? 'end'
                          : 'inside'
                      : undefined
                  }
                />
              );
            }}
          </CalendarGrid>
        </Calendar>
      )}
    </div>
  );
}
