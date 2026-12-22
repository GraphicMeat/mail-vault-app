import { Popover } from './Popover';
import React, { Children, forwardRef } from 'react';
import {
  Button,
  Checkbox,
  Calendar,
  CalendarCell,
  CalendarGrid,
  ColorArea,
  ColorField,
  ColorPicker,
  ColorSlider,
  ColorSwatch,
  ColorThumb,
  DateInput,
  DatePicker,
  DateSegment,
  Dialog,
  DialogTrigger,
  Group,
  Heading,
  Input,
  SearchField,
  NumberField,
  Slider,
  SliderFill,
  SliderThumb,
  SliderTrack,
  TimeField,
} from 'react-aria-components';
import { Check, CalendarDays, ChevronLeft, ChevronRight } from 'lucide-react';
import { parseDate, parseTime } from '@internationalized/date';

function parse(value, reader) {
  if (!value) return undefined;
  try {
    return reader(value);
  } catch {
    return undefined;
  }
}

// Preserve the value contracts used by the desktop forms. Text, password,
// file and named radio inputs keep their HTML form and label semantics
// through React Aria Input, including labels wrapping other interactive fields.
export const Field = forwardRef(function Field(props, ref) {
  const {
    type,
    value,
    onChange,
    min,
    max,
    step,
    name,
    disabled,
    className = '',
    id,
    title,
    ...rest
  } = props;
  const label = props['aria-label'] || title || name || props['data-testid'] || type;
  const base = {
    name,
    isDisabled: disabled,
    'aria-label': label,
    'aria-labelledby': props['aria-labelledby'],
  };
  const change = (next) => {
    const target = { name, type, value: next == null ? '' : String(next), valueAsNumber: Number(next) };
    onChange?.({ target, currentTarget: target });
  };
  if (type === 'search' && className === 'mv-search__input') {
    return (
      <SearchField {...base} className="review-search" value={value} onChange={change}>
        <Input {...rest} className={className} ref={ref} />
      </SearchField>
    );
  }
  if (type === 'checkbox') {
    const { checked, defaultChecked, readOnly, onClick, required, ...attributes } = rest;
    return (
      <Checkbox
        {...attributes}
        name={name}
        value={value}
        inputRef={ref}
        id={id}
        isSelected={checked}
        defaultSelected={defaultChecked}
        isDisabled={disabled}
        isReadOnly={readOnly}
        isRequired={required}
        isIndeterminate={props['aria-checked'] === 'mixed'}
        onChange={(next) => {
          const target = { name, checked: next, value };
          onChange?.({ target, currentTarget: target });
        }}
        className={'review-check ' + className.replace('custom-checkbox', '')}
        onClick={onClick}
      >
        <Check size={12} strokeWidth={3} aria-hidden />
      </Checkbox>
    );
  }
  if (type === 'range') {
    return (
      <Slider
        {...base}
        ref={ref}
        id={id}
        data-testid={props['data-testid']}
        value={Number(value)}
        minValue={Number(min ?? 0)}
        maxValue={Number(max ?? 100)}
        step={Number(step ?? 1)}
        className={'review-range ' + className}
        onChange={change}
      >
        <SliderTrack>
          <SliderFill />
          <SliderThumb />
        </SliderTrack>
      </Slider>
    );
  }
  if (type === 'color') {
    return (
      <ColorPicker
        value={value || '#000000'}
        onChange={(color) => change(color.toString('hex').toLowerCase())}
      >
        <DialogTrigger>
          <Button
            ref={ref}
            id={id}
            isDisabled={disabled}
            aria-label={label}
            data-testid={props['data-testid']}
            className={'review-color ' + className}
          >
            <ColorSwatch />
            {props.children}
          </Button>
          <Popover className="review-popover review-spectrum">
            <Dialog aria-label={label}>
              <ColorArea colorSpace="hsb" xChannel="saturation" yChannel="brightness">
                <ColorThumb />
              </ColorArea>
              <ColorSlider colorSpace="hsb" channel="hue">
                <SliderTrack>
                  <ColorThumb />
                </SliderTrack>
              </ColorSlider>
              <ColorField aria-label={label}>
                <Input />
              </ColorField>
            </Dialog>
          </Popover>
        </DialogTrigger>
      </ColorPicker>
    );
  }
  if (type === 'number' && value !== undefined && !rest.onKeyDown) {
    return (
      <NumberField
        {...base}
        value={value === '' ? NaN : Number(value)}
        onChange={(n) => change(Number.isNaN(n) ? '' : n)}
        minValue={min == null ? undefined : Number(min)}
        maxValue={max == null ? undefined : Number(max)}
        step={step && step !== 'any' ? Number(step) : 1}
        formatOptions={{ useGrouping: false }}
        className="review-number"
      >
        <Input ref={ref} id={id} {...rest} className={className} />
      </NumberField>
    );
  }
  if (type === 'date' || type === 'time') {
    const isDate = type === 'date';
    const reader = isDate ? parseDate : parseTime;
    const Picker = isDate ? DatePicker : TimeField;
    return (
      <Picker
        {...base}
        value={parse(value, reader) ?? null}
        minValue={parse(min, reader)}
        maxValue={parse(max, reader)}
        onChange={(v) => change(v?.toString().slice(0, isDate ? 10 : 5))}
        className="review-date"
        onKeyDown={rest.onKeyDown}
      >
        <Group
          className={'review-date-field ' + className}
          id={id}
          ref={ref}
          data-testid={rest['data-testid']}
        >
          <DateInput>{(s) => <DateSegment segment={s} />}</DateInput>
          {isDate && (
            <Button aria-label={label}>
              <CalendarDays size={14} />
            </Button>
          )}
        </Group>
        {isDate && (
          <Popover className="review-popover review-calendar">
            <Dialog aria-label={label}>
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
        )}
      </Picker>
    );
  }
  return <Input ref={ref} {...props} />;
});

// Lift the wrapping label along with its checkbox. A second label inside
// the first one would cause duplicate activation in Safari.
export function CheckLabel({ children, ...props }) {
  const parts = Children.toArray(children);
  const input = parts.find((c) => c.props?.type === 'checkbox');
  if (!input) return <label {...props}>{children}</label>;
  const { checked, defaultChecked, onChange, disabled, name, value, readOnly, required, ...rest } =
    input.props;
  return (
    <Checkbox
      {...props}
      name={name}
      value={value}
      inputRef={input.ref}
      isSelected={checked}
      defaultSelected={defaultChecked}
      isDisabled={disabled}
      isReadOnly={readOnly}
      isRequired={required}
      aria-label={rest['aria-label']}
      onChange={(next) => {
        const target = { name, checked: next, value };
        onChange?.({ target, currentTarget: target });
      }}
    >
      {({ isSelected }) =>
        parts.map((c) =>
          c === input ? (
            <span
              key="mark"
              data-testid={rest['data-testid']}
              aria-hidden
              className="review-check"
              data-selected={isSelected || undefined}
            >
              <Check size={12} />
            </span>
          ) : (
            c
          ),
        )
      }
    </Checkbox>
  );
}
