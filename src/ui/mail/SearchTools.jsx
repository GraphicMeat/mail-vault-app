import React, { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { Check, ChevronDown, Clock, History, Search, Tag, X } from 'lucide-react';
import { addTags, commitText, formatTag, parseTag, pickOperator } from '../../utils/searchTags';
import { joinSenders, splitSenders } from '../../utils/queryGroups';
import { SEARCH_OPERATORS } from '../../utils/searchQuery';
import { useListRoom } from '../../hooks/useListRoom';
import { usePrivateAttr, usePrivateInputClass } from '../../hooks/usePrivacy';
import { getLocale, useT } from '../../i18n';
import { TypeaheadChipsView } from '../../components/settings/views/TypeaheadChipsView.jsx?baseline';
import { ChipLine } from './ChipLine';
import { Sheet } from './Sheet';
import { displayDay } from './SearchDateRange';
import { deskText } from './translate.js';

// Tom Select's searchable single choice: the pick shows in the field, the first tap lists every
// folder and typing narrows them. ?baseline: React Aria's list opens outside the modal sheet, under it.
// On a phone that first tap raises no keyboard (a read-only field gets none); a tap on the open
// field, or a connected keyboard, starts typing.
export function FolderSelect({ label, testId, value, options, onChange }) {
  const t = useT();
  const phone = document.documentElement.dataset.shell === 'mobile';
  const [text, setText] = useState('');
  const [visited, setVisited] = useState(false);
  const [typing, setTyping] = useState(false);
  const pressedOpen = useRef(false);
  const field = useListRoom(visited);
  const pickOnly = phone && !typing;
  const needle = text.trim().toLowerCase();
  const found = options.filter((option) => option.label.toLowerCase().includes(needle));
  return (
    <div
      ref={field}
      className="search-pick-field search-folder-field"
      onFocus={() => setVisited(true)}
      onBlur={() => {
        setVisited(false);
        setTyping(false);
      }}
      onPointerDownCapture={() => {
        pressedOpen.current = visited;
      }}
      onClickCapture={({ target }) => {
        if (!pickOnly || !pressedOpen.current || target.tagName !== 'INPUT') return;
        // iOS raises the keyboard for a field that takes the focus, not for one that has it.
        target.blur();
        flushSync(() => setTyping(true));
        target.focus();
      }}
      onKeyDownCapture={(event) => {
        if (pickOnly && event.key.length === 1) flushSync(() => setTyping(true));
      }}
    >
      <TypeaheadChipsView
        testId={testId}
        label={label}
        placeholder={options.find((option) => option.value === value)?.label ?? value}
        value={text}
        onChange={setText}
        readOnly={pickOnly}
        options={found}
        onPick={(option) => {
          onChange(option.value);
          if (phone) field.current.querySelector('input').blur();
        }}
        onBlur={() => setText('')}
      />
      {visited && pickOnly ? <Search size={16} aria-hidden="true" /> : <ChevronDown size={16} aria-hidden="true" />}
      {!found.length && <p role="status">{t('common.noMatches')}</p>}
    </div>
  );
}
const tagQuery = (name) => formatTag('tag', name);
const hasTag = (terms, name) =>
  terms.some((term) => {
    const part = parseTag(term);
    return part.key === 'tag' && part.value.toLowerCase() === name.toLowerCase();
  });

// Present local tags alongside the app's indexed terms and senders.
export function useTagChoices(draft, terms, suggestions, tags) {
  const text = draft.trim().toLowerCase();
  if (!text || text.startsWith('/')) return suggestions;
  const needle = text.replace(/^tag:"?/, '').replace(/"$/, '');
  const labels = tags.filter((tag) => !hasTag(terms, tag.name) && tag.name.toLowerCase().includes(needle));
  return [
    ...labels.map((tag) => ({
      kind: 'tag',
      key: 'tag:' + tag.id,
      tags: [tagQuery(tag.name)],
      label: tag.name,
      detail: deskText('Tag'),
    })),
    ...suggestions,
  ];
}

function TagName({ tag }) {
  const pa = usePrivateAttr();
  return (
    <>
      <Tag size={15} style={{ color: tag.color || 'var(--mail-accent-text)' }} />
      {pa(tag.name, 'text')}
    </>
  );
}

function NewTag({ onCreate }) {
  const t = useT();
  const [name, setName] = useState('');
  const [state, setState] = useState(null); // 'busy' | 'failed'
  const create = async (event) => {
    event.preventDefault();
    const typed = name.trim();
    if (!typed || state === 'busy') return;
    setState('busy');
    try {
      await onCreate(typed);
      setName('');
      setState(null);
    } catch {
      setState('failed');
    }
  };
  return (
    <>
      <form className="search-new-tag" onSubmit={create}>
        <input
          type="text"
          maxLength={80}
          aria-label={t('autoTag.newTagPlaceholder')}
          placeholder={t('autoTag.newTagPlaceholder')}
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
        <button type="submit" disabled={!name.trim() || state === 'busy'}>
          {t('autoTag.newTag')}
        </button>
      </form>
      {state === 'failed' && <p role="alert">{t('autoTag.newTagFailed')}</p>}
    </>
  );
}

export function SearchShortcuts({
  draft,
  tags,
  setDraft,
  searchActive,
  searchHistory,
  searchFilters,
  removeFilters,
  handleHistorySelect,
  removeSearchFromHistory,
  clearSearchHistory,
  handleTagsChange,
  inputRef,
  popular,
  labels,
  onCreateTag,
  onOpenHistory,
}) {
  const [sheet, setSheet] = useState(null);
  const [pending, setPending] = useState(tags);
  const searchWithin = useRef(null);
  const [filter, setFilter] = useState('');
  const phone = document.documentElement.dataset.shell === 'mobile';
  const committed = tags.join(' ');
  useEffect(() => {
    if (phone && committed && !draft && searchActive) inputRef.current?.blur();
  }, [phone, committed, draft, searchActive, inputRef]);
  const pa = usePrivateAttr();
  const privateClass = usePrivateInputClass();
  const t = useT();
  const close = () => {
    setSheet(null);
    setFilter('');
  };
  const apply = () => {
    handleTagsChange(pending);
    setDraft('');
    close();
    if (!phone) requestAnimationFrame(() => inputRef.current?.focus());
  };
  const fromHistory = sheet === 'history';
  const filterLabel = fromHistory ? deskText('Filter history') : deskText('Search tags');
  const emptyLabel = fromHistory ? deskText('No recent searches') : deskText('No tags yet');
  const matches = (text) => text.toLowerCase().includes(filter.trim().toLowerCase());
  const choices = fromHistory ? searchHistory.filter(matches) : labels.filter((tag) => matches(tag.name));
  const historyTitle = t('search.recentSearches');
  const tagTitle = deskText('Tags');
  const { dateFrom, dateTo, sender, hasAttachments, starred } = searchFilters;
  const active = [];
  splitSenders(sender).forEach((name, i, names) =>
    active.push([
      t('search.from', { filter: pa(name, 'email') }),
      { sender: joinSenders(names.filter((_, n) => n !== i)) },
    ]),
  );
  if (dateFrom || dateTo) {
    const text =
      dateFrom && dateTo
        ? new Intl.DateTimeFormat(getLocale(), { dateStyle: 'medium' }).formatRange(
            new Date(dateFrom + 'T12:00'),
            new Date(dateTo + 'T12:00'),
          )
        : (dateFrom ? t('common.from') : t('common.to')) + ' ' + displayDay(dateFrom || dateTo);
    active.push([text, { dateFrom: null, dateTo: null }]);
  }
  if (hasAttachments) active.push([t('search.hasAttachments'), { hasAttachments: false }]);
  if (starred) active.push([t('search.starred'), { starred: false }]);
  return (
    <div className="desk-search-shortcuts">
      {active.length > 0 && (
        <div className="desk-search-active">
          <ChipLine
            title={t('search.toolsFilters')}
            items={active.map(([label]) => label)}
            onRemove={(i) => removeFilters(active[i][1])}
            onClear={() => removeFilters(Object.assign({}, ...active.map(([, patch]) => patch), sender && { sender: '' }))}
          >
            {active.map(([label, patch], i) => (
              <button
                type="button"
                key={i}
                aria-label={deskText('Clear {label}', { label })}
                onClick={() => removeFilters(patch)}
              >
                <span>{label}</span> <X size={14} />
              </button>
            ))}
          </ChipLine>
        </div>
      )}
      <div className="desk-search-links">
        <button
          type="button"
          aria-haspopup="dialog"
          data-testid="search-tags-button"
          onClick={() => {
            const typed = commitText(draft).filter(
              (term) => parseTag(term).key !== 'tag' || labels.some((tag) => hasTag([term], tag.name)),
            );
            setPending(addTags(tags, typed));
            setSheet('tags');
          }}
        >
          <Tag size={16} aria-hidden="true" /> {tagTitle}
        </button>
        <button
          type="button"
          aria-haspopup="dialog"
          data-testid="search-history-button"
          onClick={() => {
            onOpenHistory?.();
            setSheet('history');
          }}
        >
          <History size={16} aria-hidden="true" /> {t('desk.recent')}
        </button>
      </div>
      {sheet && (
        <Sheet
          title={fromHistory ? historyTitle : tagTitle}
          onClose={close}
          footer={
            fromHistory
              ? searchHistory.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      clearSearchHistory();
                      close();
                    }}
                  >
                    {t('search.clearAll')}
                  </button>
                )
              : labels.length > 0 && (
                  <button type="button" className="desk-primary" onClick={apply}>
                    {t('common.done')}
                  </button>
                )
          }
        >
          <label className="search-sheet-field">
            <Search size={16} aria-hidden="true" />
            <input
              ref={searchWithin}
              className={privateClass}
              type="search"
              aria-label={filterLabel}
              value={filter}
              placeholder={filterLabel}
              onChange={(event) => setFilter(event.target.value)}
            />
          </label>
          <div className="desk-group">
            {fromHistory
              ? choices.map((query) => {
                  const title = pa(query, 'text');
                  return (
                    <div key={query} className="search-recent-entry">
                      <button
                        type="button"
                        className="desk-row"
                        data-testid="search-recent"
                        onClick={() => {
                          close();
                          handleHistorySelect(query);
                        }}
                      >
                        <Clock size={16} aria-hidden="true" />
                        <span>{title}</span>
                      </button>
                      <button
                        type="button"
                        className="desk-icon"
                        aria-label={deskText('Remove {query} from history', { query: title })}
                        onClick={() => {
                          searchWithin.current?.focus();
                          removeSearchFromHistory(query);
                        }}
                      >
                        <X size={15} />
                      </button>
                    </div>
                  );
                })
              : choices.map((tag) => {
                  const picked = hasTag(pending, tag.name);
                  return (
                    <button
                      type="button"
                      className="desk-row desk-pick-tag"
                      key={tag.id}
                      aria-pressed={picked}
                      onClick={() =>
                        setPending(
                          picked
                            ? pending.filter((term) => !hasTag([term], tag.name))
                            : addTags(pending, [tagQuery(tag.name)]),
                        )
                      }
                    >
                      <TagName tag={tag} />
                      <span className="desk-pick-check">{picked && <Check size={14} strokeWidth={3} />}</span>
                    </button>
                  );
                })}
          </div>
          {!choices.length && <p>{filter ? deskText('No matches') : emptyLabel}</p>}
          {!fromHistory && <NewTag onCreate={onCreateTag} />}
          {fromHistory && !filter && popular && (
            <div
              className="desk-popular-filters"
              data-testid="popular-filters"
              onClick={(event) => {
                if (event.target.closest('button')) close();
              }}
            >
              {popular}
            </div>
          )}
        </Sheet>
      )}
    </div>
  );
}

export function SearchOperators({ onClose, apply, start }) {
  const t = useT();
  return (
    <Sheet title={t('search.operators.title')} onClose={onClose}>
      <p>{t('search.operators.slashTip')}</p>
      <div className="desk-group" data-testid="search-operators-panel">
        {SEARCH_OPERATORS.map((op) => (
          <div className="desk-row desk-operator" key={op.id}>
            <button
              type="button"
              onClick={() =>
                pickOperator(op).key ? start(op.syntax === '-word' ? '-' : op.syntax) : apply(op.syntax)
              }
            >
              <strong>{op.syntax}</strong>
              <small>{t(`search.operators.${op.id}`)}</small>
            </button>
            {op.example !== op.syntax && (
              <button type="button" className="desk-example" onClick={() => apply(op.example)}>
                {op.example}
              </button>
            )}
          </div>
        ))}
      </div>
    </Sheet>
  );
}

export function SearchFilterSheet({ children, onSearch, onClose }) {
  const t = useT();
  return (
    <Sheet
      title={t('search.searchFilters')}
      onClose={onClose}
      footer={
        <button
          type="button"
          className="desk-primary"
          onClick={() => {
            onClose();
            onSearch();
          }}
        >
          {t('search.search')}
        </button>
      }
    >
      <div
        data-filter-sheet=""
        className="desk-group desk-search-fields"
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.defaultPrevented && e.target.type === 'text' && !e.nativeEvent.isComposing) {
            e.preventDefault();
            onClose();
            onSearch();
          }
        }}
      >
        {children}
      </div>
    </Sheet>
  );
}
