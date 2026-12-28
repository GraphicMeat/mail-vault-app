import { usePrivateInputClass } from '../../hooks/usePrivacy';
import React, { useContext, useEffect, useRef } from 'react';
import {
  Button,
  ComboBox,
  ComboBoxStateContext,
  Group,
  Input,
  ListBox,
  ListBoxItem,
  Tag,
  TagGroup,
  TagList,
  Text,
} from 'react-aria-components';
import { X, ChevronRight, ChevronDown } from 'lucide-react';
import { useT } from '../../i18n';
import { usePrivateAttr } from '../../hooks/usePrivacy';
import { parseTag } from '../../utils/searchTags';
import { Popover } from '../../ui/aria/Popover';
import { ChipLine } from '../mail/ChipLine';

// React Aria opens the list as the text changes, but the index answers after
// that: once Escape has closed the list, or a phone's sheet has taken its focus
// (the field keeps the page's), only this opens it. Typed text alone does, so a
// recent search put in the field leaves its results in sight.
function OpenOnAnswer({ answered, draft, typed, inputRef }) {
  // None in the hidden pass React Aria reads its items from.
  const state = useContext(ComboBoxStateContext);
  useEffect(() => {
    if (!state || state.isOpen || !answered || typed.current !== draft) return;
    if (document.activeElement === inputRef.current) state.setFocused(true);
  }, [answered, draft]); // eslint-disable-line react-hooks/exhaustive-deps
  return null;
}

export const SearchControls = function SearchControls({
  label,
  leading,
  trailing,
  rowRef,
  keys,
  tags,
  privateTag,
  editing,
  editChip,
  startEditing,
  remove,
  clear,
  draft,
  inputRef,
  inputTestId,
  placeholder,
  onDraftChange,
  onSubmit,
  onFocus,
  autoFocus,
  header,
  options,
  pick,
  menuOpen,
  matchingRecent,
  recentFolded,
  onClearRecent,
  onToggleRecent,
  onRemoveRecent,
}) {
  const t = useT(),
    pa = usePrivateAttr();
  const chipList = useRef(null);
  const typed = useRef('');
  const privateClass = usePrivateInputClass();
  const choices = options.filter((o) => o.type !== 'recent');
  const hasRecent = !menuOpen && matchingRecent.length > 0;
  const choose = (o) => {
    if (o) pick(o);
  };
  const edit = (i) => {
    const { key, value } = parseTag(tags[i]);
    startEditing({ key, text: key ? value : tags[i], index: i, isNew: false });
  };
  const rows = choices.map((o, i) => ({
    ...o,
    id: String(i),
    text: o.op ? o.op.syntax : pa(o.suggestion.label, o.suggestion.kind === 'sender' ? 'name' : 'text'),
  }));
  return (
    <>
      <Group aria-label={label} className="review-search">
        <span className="review-search-lead">{leading}</span>
        <div className="review-search-row">
          <ComboBox
            className="review-search-box"
            aria-label={label}
            menuTrigger="focus"
            autoFocus={autoFocus}
            allowsCustomValue
            allowsEmptyCollection={!!header || hasRecent}
            inputValue={draft}
            selectedKey={null}
            onInputChange={(text) => {
              typed.current = text;
              onDraftChange(text);
            }}
            items={rows}
            onSelectionChange={(id) => {
              if (id != null) choose(rows[Number(id)]);
            }}
          >
            <Input
              enterKeyHint="search"
              className={privateClass || undefined}
              ref={inputRef}
              data-testid={inputTestId}
              placeholder={placeholder}
              onFocus={onFocus}
              onKeyDownCapture={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === 'Enter' && !e.currentTarget.getAttribute('aria-activedescendant')) {
                  e.preventDefault();
                  e.stopPropagation();
                  if (menuOpen && rows.length) choose(rows[0]);
                  else onSubmit();
                }
                if (!draft && tags.length && ['ArrowLeft', 'Backspace'].includes(e.key)) {
                  e.preventDefault();
                  e.stopPropagation();
                  chipList.current?.querySelector('[role=row]:last-child')?.focus();
                }
              }}
            />
            <OpenOnAnswer answered={rows.length > 0} draft={draft} typed={typed} inputRef={inputRef} />
            <Popover className="review-popover review-suggestions" placement="bottom start" isNonModal>
              {!menuOpen && header}
              {hasRecent && (
                <Group aria-label={t('search.recentSearches')} className="review-history">
                  <Button
                    data-testid="search-recent-fold"
                    aria-expanded={!recentFolded}
                    onPress={onToggleRecent}
                  >
                    {recentFolded ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                    {t('search.recentSearches')}
                  </Button>
                  <Button onPress={onClearRecent}>{t('search.clearAll')}</Button>
                </Group>
              )}
              {hasRecent && !recentFolded && (
                <TagGroup
                  aria-label={t('search.recentSearches')}
                  onRemove={(ids) => onRemoveRecent?.([...ids][0])}
                >
                  <TagList>
                    {matchingRecent.map((query) => (
                      <Tag
                        key={query}
                        id={query}
                        className="review-tag"
                        data-testid="search-recent"
                        textValue={pa(query, 'text')}
                        onAction={() => choose({ type: 'recent', query })}
                      >
                        {pa(query, 'text')}
                        <Button
                          slot="remove"
                          aria-label={t('search.tags.remove', { tag: pa(query, 'text') })}
                        >
                          <X size={12} />
                        </Button>
                      </Tag>
                    ))}
                  </TagList>
                </TagGroup>
              )}
              <ListBox>
                {(o) => (
                  <ListBoxItem
                    id={o.id}
                    textValue={o.text}
                    data-operator={o.op?.id}
                    data-testid={o.op ? undefined : 'search-suggestion'}
                  >
                    <Text slot={null} className="truncate">
                      {o.text}
                    </Text>
                    <Text slot={null} className="text-xs text-mail-text-muted truncate">
                      {o.op
                        ? t(`search.operators.${o.op.id}`)
                        : o.suggestion.detail &&
                          pa(o.suggestion.detail, o.suggestion.kind === 'sender' ? 'email' : 'text')}
                    </Text>
                  </ListBoxItem>
                )}
              </ListBox>
              {!menuOpen && (
                <Text slot={null} className="text-xs text-mail-text-muted">
                  {t('search.operators.slashTip')}
                </Text>
              )}
            </Popover>
          </ComboBox>
        </div>
        {trailing}
      </Group>
      {(tags.length > 0 || editing) && (
        <div ref={rowRef} className="desk-selected-terms">
          {tags.length > 0 && (
            <ChipLine title={t('search.phrases')} items={tags.map(privateTag)} onRemove={remove} onClear={clear}>
              <TagGroup
                className="review-query-tags"
                aria-label={label}
                onRemove={(ids) => remove(keys.indexOf([...ids][0]))}
                ref={chipList}
              >
                <TagList>
                  {/* React Aria throws when a kept key gets another id, so a chip's id cannot be its place. */}
                  {tags.map((tag, i) =>
                    editing?.index === i ? null : (
                      <Tag
                        key={keys[i]}
                        id={keys[i]}
                        textValue={privateTag(tag)}
                        data-testid="search-tag"
                        className="review-tag"
                        onAction={() => edit(i)}
                      >
                        <Text slot={null} data-testid="search-tag-text">
                          {privateTag(tag)}
                        </Text>
                        <Button
                          slot="remove"
                          data-testid="search-tag-remove"
                          aria-label={t('search.tags.remove', { tag: privateTag(tag) })}
                        >
                          <X size={12} />
                        </Button>
                      </Tag>
                    ),
                  )}
                </TagList>
              </TagGroup>
            </ChipLine>
          )}
          {editing && editChip('edit', editing)}
        </div>
      )}
    </>
  );
};
