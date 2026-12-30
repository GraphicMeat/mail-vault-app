import React, { useRef } from 'react';
import { Calendar, Paperclip, Star, User, X } from 'lucide-react';
import { useT, useViewEnv } from './settings/views/viewContext';
import { TypeaheadChipsView } from './settings/views/TypeaheadChipsView.jsx?baseline';
import { useListRoom } from '../hooks/useListRoom';
import { joinSenders, splitSenders } from '../utils/queryGroups';

/**
 * The Search Filters panel's fields, as SearchFilterFields.jsx draws them (SearchBar's funnel, a
 * lesson's sample): pure props,
 * no store. The translator and the class that masks the From field under the privacy switch come
 * from the app's SettingsViewProvider (settings/views/viewContext). `folderField` (the list's folder pick, none in a lesson or on the
 * phone), From (sender: any of several names, each a chip, `senders` the
 * suggestions for `typedSender`), the date range with its Week, Month, 3 Months and Year presets and its
 * From and To, Has attachments, Starred, and Clear all filters. `onFilterChange(key, value)`: a
 * field changed; `onSetFilters(patch)`: a preset, a reset or Clear all filters.
 */
export function SearchFilterFieldsView({ filters, onFilterChange, onSetFilters, folderField = null, dateRange = null,
  senders = [], senderLabel = name => name, typedSender = '', onTypeSender }) {
  const t = useT();
  const privateInput = useViewEnv().privateInputClass;
  // One string holds every name. The last one is still the text being typed while it says the same;
  // a filter changed from elsewhere (Clear all, a chip under the search field) wins over the text.
  const names = splitSenders(filters.sender);
  const typing = !!typedSender.trim() && names.at(-1) === typedSender.trim();
  const kept = typing ? names.slice(0, -1) : names;
  const senderText = typing || !typedSender.trim() ? typedSender : '';
  const senderField = useListRoom(senders.length > 0);
  // The names kept so far, also between a pick and the empty text the field reports right after it.
  const live = useRef(kept);
  live.current = kept;
  const writeSender = (list, text) => {
    live.current = list;
    onTypeSender(text);
    onFilterChange('sender', joinSenders([...list, text.trim()].filter(Boolean)));
  };
  const keepSender = text => {
    const name = text.trim();
    if (!name) return;
    const known = live.current.some(other => other.toLowerCase() === name.toLowerCase());
    writeSender(known ? live.current : [...live.current, name], '');
  };
  const anySet = (filters.location || 'all') !== 'all' || (filters.folder || 'all') !== 'all' || !!filters.sender
    || !!filters.dateFrom || !!filters.dateTo || !!filters.hasAttachments || !!filters.starred;
  return (
    <div className="space-y-3">
      {folderField}

      {/* Sender */}
      <div ref={senderField} className="search-pick-field search-sender-field">
        <label className="text-xs text-mail-text-muted mb-1 flex items-center gap-1">
          <User size={12} />
          {t('search.fromSender')}
        </label>
        {/* ?baseline: React Aria's list opens outside the modal sheet, under it. */}
        <TypeaheadChipsView testId="search-sender" label={t('search.fromSender')} placeholder={t('search.emailName')}
          inputClassName={privateInput}
          chips={kept.map((name, i) => ({ key: `${name}#${i}`, label: senderLabel(name), i }))}
          onRemove={({ i }) => writeSender(live.current.filter((_, n) => n !== i), senderText)}
          value={senderText} onChange={text => writeSender(live.current, text)}
          options={senders.filter(({ value }) => !kept.includes(value))}
          onPick={({ value }) => keepSender(value)}
          onEnterText={keepSender} onBlur={() => keepSender(senderText)} />
      </div>

      {/* Date range */}
      {dateRange ?? <div>
        <div className="flex items-center justify-between mb-1">
          <label className="text-xs text-mail-text-muted flex items-center gap-1">
            <Calendar size={12} />
            {t('search.dateRange')}
          </label>
          {(filters.dateFrom || filters.dateTo) && (
            <button
              type="button"
              onClick={() => {
                onSetFilters({ dateFrom: null, dateTo: null });
              }}
              className="text-xs text-mail-text-muted hover:text-mail-accent-text transition-colors"
            >
              {t('common.reset')}
            </button>
          )}
        </div>

        {/* Quick presets */}
        <div className="flex gap-1 mb-2">
          {[
            { label: t('search.week'), days: 7 },
            { label: t('search.month'), days: 30 },
            { label: t('search.threeMonths'), days: 90 },
            { label: t('search.year'), days: 365 },
          ].map(preset => {
            const fromDate = new Date();
            fromDate.setDate(fromDate.getDate() - preset.days);
            const fromStr = fromDate.toISOString().split('T')[0];
            const toStr = new Date().toISOString().split('T')[0];
            const isActive = filters.dateFrom === fromStr && filters.dateTo === toStr;
            return (
              <button
                key={preset.days}
                type="button"
                onClick={() => {
                  onSetFilters({ dateFrom: fromStr, dateTo: toStr });
                }}
                className={`flex-1 px-1.5 py-1 text-[10px] rounded transition-colors ${
                  isActive
                    ? 'bg-mail-accent-fill text-white'
                    : 'bg-mail-bg border border-mail-border text-mail-text-muted hover:border-mail-accent hover:text-mail-text'
                }`}
              >
                {preset.label}
              </button>
            );
          })}
        </div>

        <div className="grid grid-cols-2 gap-2">
          <div className="relative">
            <input
              type="date"
              value={filters.dateFrom || ''}
              max={filters.dateTo || new Date().toISOString().split('T')[0]}
              onChange={(e) => onFilterChange('dateFrom', e.target.value || null)}
              className="w-full px-2 py-1.5 bg-mail-bg border border-mail-border rounded-lg
                        text-sm text-mail-text focus:border-mail-accent focus:outline-none"
            />
            {filters.dateFrom && (
              <button
                type="button"
                onClick={() => onFilterChange('dateFrom', null)}
                className="absolute right-7 top-1/2 -translate-y-1/2 p-0.5 hover:bg-mail-border rounded"
              >
                <X size={12} className="text-mail-text-muted" />
              </button>
            )}
          </div>
          <div className="relative">
            <input
              type="date"
              value={filters.dateTo || ''}
              min={filters.dateFrom || undefined}
              max={new Date().toISOString().split('T')[0]}
              onChange={(e) => onFilterChange('dateTo', e.target.value || null)}
              className="w-full px-2 py-1.5 bg-mail-bg border border-mail-border rounded-lg
                        text-sm text-mail-text focus:border-mail-accent focus:outline-none"
            />
            {filters.dateTo && (
              <button
                type="button"
                onClick={() => onFilterChange('dateTo', null)}
                className="absolute right-7 top-1/2 -translate-y-1/2 p-0.5 hover:bg-mail-border rounded"
              >
                <X size={12} className="text-mail-text-muted" />
              </button>
            )}
          </div>
        </div>
        <div className="flex justify-between mt-1 text-[10px] text-mail-text-muted">
          <span>{t('common.rangeFrom')}</span>
          <span>{t('common.rangeTo')}</span>
        </div>
      </div>}

      <div className="flex flex-wrap gap-x-5 gap-y-3">
        {/* Has attachments */}
        <label className="flex items-center gap-2 cursor-pointer">
          <input
            type="checkbox"
            checked={filters.hasAttachments}
            onChange={(e) => onFilterChange('hasAttachments', e.target.checked)}
            className="custom-checkbox"
          />
          <Paperclip size={12} className="text-mail-text-muted" />
          <span className="text-sm text-mail-text">{t('search.hasAttachments')}</span>
        </label>

        {/* Starred: the same as typing is:starred */}
        <label className="flex items-center gap-2 cursor-pointer">
          <input
            type="checkbox"
            checked={!!filters.starred}
            onChange={(e) => onFilterChange('starred', e.target.checked)}
            className="custom-checkbox"
          />
          <Star size={12} className="text-mail-text-muted" />
          <span className="text-sm text-mail-text">{t('search.starred')}</span>
        </label>
      </div>

      {/* Clear filters */}
      <button
        type="button"
        onClick={() => {
          onSetFilters({
            location: 'all',
            folder: 'all',
            sender: '',
            dateFrom: null,
            dateTo: null,
            hasAttachments: false,
            starred: false,
          });
        }}
        className={`w-full mt-2 px-3 py-1.5 text-sm hover:bg-mail-bg rounded-lg transition-colors ${
          anySet ? 'font-medium text-mail-danger' : 'text-mail-text-muted hover:text-mail-text'}`}
      >
        {t('search.clearAllFilters')}
      </button>
    </div>
  );
}
