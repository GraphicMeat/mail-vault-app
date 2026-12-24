import { SenderPicker } from '../../ui/aria/SenderPicker';
import { NumberField } from 'react-aria-components';
import { ChevronUp } from 'lucide-react';
import { Popover } from '../../ui/aria/Popover';
import React, { useState } from 'react';
import {
  Button,
  Calendar,
  CalendarCell,
  CalendarGrid,
  ComboBox,
  ComboBoxStateContext,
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
import { committingBlur } from '../../components/settings/views/chipBlur';
import '../../ui/aria/screens.css';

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

export const InfoPopover = function InfoPopover({ label, title, children, className = '', ...rest }) {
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

export const DateTimePicker = function DateTimePicker({ value, onChange, tz, ariaLabel, testId, className = '' }) {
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

// Focusing a picker may scroll it into view (the keyboard, a deep link). React
// Aria closes anchored popovers on scroll, so open once the view is still.
export function PickerInput(props) {
  const combo = React.useRef();
  combo.current = React.useContext(ComboBoxStateContext);
  const pending = React.useRef();
  React.useEffect(() => () => pending.current?.(), []);
  // A tapped choice takes the focus and gives it back: that focus must not open the list again.
  const closedAt = React.useRef(-Infinity);
  const isOpen = combo.current?.isOpen;
  React.useEffect(() => {
    if (!isOpen) return undefined;
    return () => { closedAt.current = performance.now(); pending.current?.(); };
  }, [isOpen]);
  return <Input {...props} onClick={() => {
    if (import.meta.env.ARIA_PHONE && !pending.current && !combo.current.isOpen) combo.current.open(null, 'manual');
  }} onFocus={event => {
    props.onFocus?.(event);
    // Picking a row hands React Aria's virtual focus back to a box that never
    // lost focus: not a new visit, so the list stays closed.
    if (combo.current.isFocused) return;
    const node = event.currentTarget;
    pending.current?.();
    if (performance.now() - closedAt.current < 500) return;
    const doc = node.ownerDocument;
    const viewport = doc.defaultView.visualViewport;
    const root = doc.getElementById('root');
    let timer, frame;
    const stop = () => {
      clearTimeout(timer);
      cancelAnimationFrame(frame);
      doc.removeEventListener('scroll', settle, true);
      viewport?.removeEventListener('resize', settle);
      node.removeEventListener('input', stop);
      pending.current = null;
      node.removeEventListener('blur', stop);
      node.removeEventListener('keydown', stop);
    };
    const open = () => {
      stop();
      if (node === doc.activeElement && !combo.current.isOpen)
        combo.current.open(null, 'manual');
    };
    const settle = () => {
      clearTimeout(timer);
      cancelAnimationFrame(frame);
      timer = setTimeout(() => {
        // A timer can fire before the keyboard resize has painted. Measure
        // against the same visible area as the popover and let any queued
        // scroll event run before installing React Aria's scroll listener.
        frame = requestAnimationFrame(() => {
          const visible = root?.getBoundingClientRect();
          const field = node.getBoundingClientRect();
          if (visible && (field.bottom > visible.bottom || field.top < visible.top))
            node.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
          frame = requestAnimationFrame(open);
        });
      }, 100);
    };
    pending.current = stop;
    node.addEventListener('blur', stop);
    node.addEventListener('keydown', stop);
    doc.addEventListener('scroll', settle, true);
    viewport?.addEventListener('resize', settle);
    node.addEventListener('input', stop);
    settle();
  }} />;
}

export const Combobox = function Combobox({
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
      const active = options[current]?.field ?? options[current]?.label ?? String(value ?? '');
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
          menuTrigger="input"
          selectedKey={current < 0 ? null : String(current)}
          inputValue={query ?? active}
          onInputChange={setQuery}
          onOpenChange={(open) => {
            if (!open) setQuery(null);
          }}
          onSelectionChange={(key) => {
            if (key != null && options[key]) {
              // Told again as the field is left: that is no new choice.
              if (options[key].value !== value) onChange(options[key].value);
              setQuery(null);
            }
          }}
          items={filtered}
          allowsEmptyCollection
        >
          <PickerInput id={id} placeholder={placeholder} data-testid={testId} data-value={value ?? ''} onFocus={(e) => e.target.select()} />
          <Button aria-label={ariaLabel}>
            <ChevronDown size={14} />
          </Button>
          <Popover boundaryElement={import.meta.env.ARIA_PHONE ? document.getElementById('root') : undefined}
            className="review-popover review-options">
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

export const EmailSelector = function EmailSelector({ sections, leading, lockedLabel, variant, ...props }) {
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
          field: import.meta.env.ARIA_PHONE && address || undefined,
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

export const TypeaheadChipsView = function TypeaheadChipsView({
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
                    <Button slot="remove" data-chip-remove="" data-testid={c.testId}>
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
            onBlur={committingBlur(onBlur)}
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
              boundaryElement={import.meta.env.ARIA_PHONE ? document.getElementById('root') : undefined}
            className="review-popover review-options review-typeahead"
              onScroll={(e) => {
                const el = e.currentTarget;
                if (el.scrollTop + el.clientHeight >= el.scrollHeight - 4) onLoadMore?.();
              }}
            >
              <ListBox>
                {(o) => (
                  <ListBoxItem id={o.value} textValue={o.label} data-testid={o.testId}>
                    <Text className="review-typeahead-text">
                      <Text>{o.label}</Text>
                      {o.detail && <Text className="review-detail">{o.detail}</Text>}
                    </Text>
                    {o.count != null && <Text className="review-typeahead-count">{o.count}</Text>}
                  </ListBoxItem>
                )}
              </ListBox>
            </Popover>
          </ComboBox>
        </Group>
      );
    };

export const Spin = function Spin({ value, label, onStep, onType, testId }) {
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
              // With no minimum (a step below 00 borrows from the hours) React Aria asks an
              // iPhone for letters, to have a minus sign.
              inputMode="numeric"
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
