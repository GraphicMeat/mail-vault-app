import { SenderPicker } from '../../ui/aria/SenderPicker';
import { NumberField } from 'react-aria-components';
import { ChevronUp } from 'lucide-react';
import { Spin as OriginalSpin } from '../../components/ui/SpinField.jsx?baseline';
import { Popover } from '../../ui/aria/Popover';
import React, { useState } from 'react';
import {
  Button,
  Calendar,
  CalendarCell,
  CalendarGrid,
  ComboBox,
  DatePicker,
  DateInput,
  DateSegment,
  Dialog,
  DialogTrigger,
  Group,
  Heading,
  Input,
  ListBox,
  ListBoxItem,
  Tag,
  TagGroup,
  TagList,
  Text,
} from 'react-aria-components';
import { CalendarClock, ChevronLeft, ChevronRight, ChevronDown, Info, Lock, X } from 'lucide-react';
import { parseDateTime } from '@internationalized/date';
import { wallClockAt } from '../../utils/scheduledTime';
import { usePrivateAttr } from '../../hooks/usePrivacy';
import { useT } from '../../i18n';
import { selectableRows } from '../../components/ui/emailSelectorModel';
import * as comboBase from '../../components/ui/Combobox.jsx?baseline';
import * as addressBase from '../../components/ui/EmailSelector.jsx?baseline';
import * as timeBase from '../../components/ui/DateTimePicker.jsx?baseline';
import * as infoBase from '../../components/ui/InfoPopover.jsx?baseline';
import * as chipsBase from '../../components/settings/views/TypeaheadChipsView.jsx?baseline';
import '../../ui/aria/screens.css';

const original = new URLSearchParams(location.search).get('controls') === 'original';
export { choiceFromKey } from '../../components/ui/SegmentedChoice.jsx?baseline';
export { useAccountSections } from '../../components/ui/EmailSelector.jsx?baseline';
export {
  SettingsCard,
  SettingsSection,
  SettingsPageLayout,
  SettingsField,
} from '../../components/ui/SettingsForm.jsx?baseline';

export {
  TabBar,
  SettingsTabs,
  SegmentedChoice,
  SegmentedControl,
  ChoiceCards,
} from '../../ui/aria/sharedControls';

export const InfoPopover = original
  ? infoBase.InfoPopover
  : function InfoPopover({ label, title, children, className = '', ...rest }) {
      return (
        <DialogTrigger>
          <Button {...rest} className={'review-info ' + className} aria-label={label}>
            <Info size={15} />
          </Button>
          <Popover className="review-popover review-info-panel">
            <Dialog aria-label={label}>
              <Heading slot="title">{title || label}</Heading>
              {children}
            </Dialog>
          </Popover>
        </DialogTrigger>
      );
    };

export const DateTimePicker = original
  ? timeBase.DateTimePicker
  : function DateTimePicker({ value, onChange, tz, ariaLabel, testId, className = '' }) {
      const now = parseDateTime(wallClockAt(Date.now(), tz));
      const date = value ? parseDateTime(value.slice(0, 16)) : null;
      return (
        <DatePicker
          className={'review-datetime ' + className}
          aria-label={ariaLabel}
          granularity="minute"
          value={date}
          minValue={now}
          placeholderValue={now.set({ hour: 8, minute: 0 })}
          onChange={(next) => onChange(next?.toString().slice(0, 16) || '')}
        >
          <Group className="review-date-field" data-value={value || ''}>
            <DateInput>{(segment) => <DateSegment segment={segment} />}</DateInput>
            <Button data-testid={testId} data-value={value || ''} aria-label={ariaLabel}>
              <CalendarClock size={16} />
            </Button>
          </Group>
          <Popover className="review-popover review-calendar">
            <Dialog aria-label={ariaLabel}>
              <Calendar>
                <header>
                  <Button slot="previous">
                    <ChevronLeft size={16} />
                  </Button>
                  <Heading />
                  <Button slot="next">
                    <ChevronRight size={16} />
                  </Button>
                </header>
                <CalendarGrid>{(day) => <CalendarCell date={day} />}</CalendarGrid>
              </Calendar>
            </Dialog>
          </Popover>
        </DatePicker>
      );
    };

export const Combobox = original
  ? comboBase.Combobox
  : function Combobox({
      options,
      value,
      onChange,
      ariaLabel,
      placeholder,
      testId,
      className = '',
      disabled,
      id,
      footer,
    }) {
      const t = useT();
      const current = options.findIndex((o) => o.value === value);
      const [query, setQuery] = useState(null);
      const active = options[current]?.label ?? String(value ?? '');
      const filtered = options
        .map((o, i) => ({ ...o, key: String(i) }))
        .filter(
          (o) =>
            !query ||
            [o.label, o.detail, ...(o.keywords || [])]
              .join(' ')
              .toLocaleLowerCase()
              .includes(query.toLocaleLowerCase()),
        );
      return (
        <ComboBox
          className={'review-combo ' + className}
          aria-label={ariaLabel}
          isDisabled={disabled}
          menuTrigger="focus"
          selectedKey={current < 0 ? null : String(current)}
          inputValue={query ?? active}
          onInputChange={setQuery}
          onOpenChange={(open) => {
            if (!open) setQuery(null);
          }}
          onSelectionChange={(key) => {
            if (key != null && options[key]) {
              onChange(options[key].value);
              setQuery(null);
            }
          }}
          items={filtered}
          allowsEmptyCollection
        >
          <Input
            id={id}
            placeholder={placeholder}
            data-testid={testId}
            onFocus={(e) => e.target.select()}
          />
          <Button aria-label={ariaLabel}>
            <ChevronDown size={14} />
          </Button>
          <Popover className="review-popover review-options">
            <ListBox renderEmptyState={() => t('common.noMatches')}>
              {(item) => (
                <ListBoxItem
                  id={item.key}
                  textValue={item.label}
                  data-kind={item.kind}
                  data-value={item.value}
                >
                  <Text>
                    {item.label}
                    {item.detail && <Text className="review-detail">{item.detail}</Text>}
                  </Text>
                  {item.locked && <Lock size={14} />}
                </ListBoxItem>
              )}
            </ListBox>
            {footer && (
              <Button data-testid={footer.testId} onPress={footer.onClick}>
                {footer.label}
              </Button>
            )}
          </Popover>
        </ComboBox>
      );
    };

export const EmailSelector = original
  ? addressBase.EmailSelector
  : function EmailSelector({ sections, leading, lockedLabel, variant, ...props }) {
      const pa = usePrivateAttr();
      const options = selectableRows(leading, sections).map((row) => {
        const address = pa(row.address || '', 'email');
        const name = pa(row.name || '', 'name');
        const locked = row.kind === 'account' && row.item.locked;
        const hint = locked && (typeof lockedLabel === 'function' ? lockedLabel(row) : lockedLabel);
        return {
          value: row.value,
          name,
          address,
          color: row.item?.color,
          image: row.item?.image,
          initial: row.item?.initial,
          label: row.label || [name, address].filter(Boolean).join(' · '),
          kind: row.kind,
          locked,
          detail: hint || undefined,
          group: row.section ?? null,
        };
      });
      if (props.testId === 'compose-from') return <SenderPicker {...props} options={options} />;
      return (
        <Combobox
          {...props}
          options={options}
          className={'review-address ' + (props.className || '')}
        />
      );
    };

export const TypeaheadChipsView = original
  ? chipsBase.TypeaheadChipsView
  : function TypeaheadChipsView({
      id,
      testId,
      label,
      placeholder,
      describedBy,
      value,
      onChange,
      options,
      onPick,
      chips = [],
      onRemove,
      onEnterText,
      onBackspaceEmpty,
      onBlur,
      onLoadMore,
      inputClassName,
    }) {
      const pick = (option) => {
        onPick(option);
        onChange('');
      };
      return (
        <Group className="typeahead-chips">
          {!!chips.length && (
            <TagGroup
              aria-label={label}
              onRemove={(keys) =>
                chips.filter((c) => keys.has(c.key)).forEach((c) => onRemove?.(c))
              }
            >
              <TagList>
                {chips.map((c) => (
                  <Tag
                    key={c.key}
                    id={c.key}
                    textValue={c.label}
                    className="view-query-key typeahead-chip"
                  >
                    {c.label}
                    <Button slot="remove" data-testid={c.testId}>
                      <X size={12} />
                    </Button>
                  </Tag>
                ))}
              </TagList>
            </TagGroup>
          )}
          <ComboBox
            menuTrigger="focus"
            className="typeahead-field"
            aria-label={label}
            inputValue={value}
            onInputChange={onChange}
            selectedKey={null}
            allowsCustomValue
            items={options}
            onBlur={onBlur}
            onSelectionChange={(key) => {
              const option = options.find((o) => o.value === key);
              if (option) pick(option);
            }}
          >
            <Input
              id={id}
              data-testid={testId}
              aria-describedby={describedBy}
              maxLength={200}
              placeholder={placeholder}
              className={inputClassName}
              onKeyDown={(e) => {
                if (e.key === 'Backspace' && !value) {
                  if (onBackspaceEmpty) onBackspaceEmpty();
                  else if (chips.length) onRemove?.(chips.at(-1));
                }
                if (
                  e.key === 'Enter' &&
                  value.trim() &&
                  !e.currentTarget.getAttribute('aria-activedescendant')
                ) {
                  e.preventDefault();
                  if (onEnterText) onEnterText(value);
                  else if (options.length) pick(options[0]);
                }
              }}
            />
            <Popover
              className="review-popover review-options"
              onScroll={(e) => {
                const el = e.currentTarget;
                if (el.scrollTop + el.clientHeight >= el.scrollHeight - 4) onLoadMore?.();
              }}
            >
              <ListBox>
                {(o) => (
                  <ListBoxItem id={o.value} textValue={o.label} data-testid={o.testId}>
                    {o.label}
                    {o.detail && <Text className="review-detail">{o.detail}</Text>}
                  </ListBoxItem>
                )}
              </ListBox>
            </Popover>
          </ComboBox>
        </Group>
      );
    };

export const Spin = original
  ? OriginalSpin
  : function Spin({ value, label, onStep, onType, testId }) {
      return (
        <NumberField
          aria-label={label}
          value={value}
          formatOptions={{ minimumIntegerDigits: 2, useGrouping: false }}
          onChange={(n) => {
            if (Number.isFinite(n))
              Math.abs(n - value) === 1 ? onStep(n - value) : onType(Math.abs(n) % 100);
          }}
        >
          <Group className="flex items-center gap-0.5">
            <Input
              data-testid={testId}
              onFocus={(e) => e.target.select()}
              className="w-11 h-9 text-center text-lg tabular-nums text-mail-text bg-mail-bg border border-mail-border rounded-md"
            />
            <Group className="flex flex-col">
              <Button slot="increment" data-testid={testId + '-up'}>
                <ChevronUp size={12} />
              </Button>
              <Button slot="decrement" data-testid={testId + '-down'}>
                <ChevronDown size={12} />
              </Button>
            </Group>
          </Group>
        </NumberField>
      );
    };
