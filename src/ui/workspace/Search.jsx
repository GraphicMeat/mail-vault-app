import React, { useRef } from 'react';
import {
  Button,
  ComboBox,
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

export const SearchControls =
  new URLSearchParams(location.search).get('controls') === 'original'
    ? null
    : function SearchControls({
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
          text: o.op
            ? o.op.syntax
            : pa(o.suggestion.label, o.suggestion.kind === 'sender' ? 'name' : 'text'),
        }));
        return (
          <Group aria-label={label} className="review-search">
            {leading}
            <div ref={rowRef} className="review-search-row">
              {tags.length > 0 && (
                <TagGroup
                  className="review-query-tags"
                  aria-label={label}
                  onRemove={(ids) => remove(Number([...ids][0]))}
                  ref={chipList}
                >
                  <TagList>
                    {tags.map((tag, i) =>
                      editing?.index === i ? null : (
                        <Tag
                          key={keys[i]}
                          id={String(i)}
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
              )}
              {editing && editChip('edit', editing)}
              <ComboBox
                className="review-search-box"
                aria-label={label}
                menuTrigger="focus"
                autoFocus={autoFocus}
                allowsCustomValue
                allowsEmptyCollection={!!header || hasRecent}
                inputValue={draft}
                selectedKey={null}
                onInputChange={onDraftChange}
                items={rows}
                onSelectionChange={(id) => {
                  if (id != null) choose(rows[Number(id)]);
                }}
              >
                <Input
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
                <Popover
                  className="review-popover review-suggestions"
                  placement="bottom start"
                  isNonModal
                >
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
                      onRemove={(ids) => onRemoveRecent?.(matchingRecent[Number([...ids][0])])}
                    >
                      <TagList>
                        {matchingRecent.map((query, i) => (
                          <Tag
                            key={i}
                            id={String(i)}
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
                            ? t('search.operators.' + o.op.id)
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
        );
      };
