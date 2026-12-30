import { Popover } from './Popover';
import React, { Children, forwardRef } from 'react';
import { Field, CheckLabel } from './fields';
import { motion } from 'framer-motion';
import {
  Checkbox,
  Dialog as AriaDialog,
  Disclosure,
  DisclosurePanel,
  Pressable,
  Table,
  TableHeader,
  TableBody,
  Column,
  Row,
  Cell,
  RadioGroup,
  ToggleButton,
  Radio,
  Group,
  Button,
  ProgressBar,
  Toolbar,
  Form,
  Link,
  ListBox,
  ListBoxItem,
  Select,
  SelectValue,
  TextArea,
} from 'react-aria-components';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { t } from '../../i18n/index.js';

// React Aria hands no drag handler on: a file dragged over compose has to reach it.
const Dialog = forwardRef(function DropDialog(props, ref) {
  const drops = Object.entries(props).filter(([name]) => /^onDr(ag(Enter|Over|Leave)|op)/.test(name));
  if (!drops.length) return <AriaDialog {...props} ref={ref} />;
  return <AriaDialog {...props} ref={ref} render={(dom) => <section {...dom} {...Object.fromEntries(drops)} />} />;
});

export const dialog = Dialog;
export const animatedDialog = motion(Dialog);
// Folder rows contain a separate disclosure button, so a native nested
// button would be invalid. Pressable supplies keyboard and pointer handling.
export const pressable = forwardRef(function PressableRow({ onClick, onKeyDown, ...props }, ref) {
      return (
        <Pressable onClick={onClick} isDisabled={props.tabIndex == null}>
          <div {...props} ref={ref} />
        </Pressable>
      );
    });
export const input = Field;
export const form = Form;
export const toolbar = Toolbar;
export const panel = Dialog;
export const progress = forwardRef(function Progress(
      { 'aria-valuemin': min, 'aria-valuemax': max, 'aria-valuenow': value, role, ...props },
      ref,
    ) {
      return (
        <ProgressBar
          {...props}
          ref={ref}
          aria-label={props['aria-label'] || t('common.progress')}
          minValue={Number(min ?? 0)}
          maxValue={Number(max ?? 100)}
          value={Number(value ?? 0)}
          isIndeterminate={value == null}
        />
      );
    });
export const textarea = TextArea;
export const a = Link;

// Preserve the click event used by MailVault for currentTarget, modifiers
// and stopPropagation. The shared Button also passes native disabled.
export const button = forwardRef(function ReviewButton({ disabled, className = '', ...props }, ref) {
      // Keep the host tab/combobox roles and names. React Aria filters out
      // native title and role attributes when it constructs button props.
      if (props.role === 'checkbox') {
        const { role, type, onClick, 'aria-checked': checked, ...checkbox } = props;
        return (
          <Checkbox
            {...checkbox}
            ref={ref}
            className={className}
            isDisabled={disabled}
            isSelected={!!checked}
            onChange={onClick}
          />
        );
      }
      const pressed = props['aria-pressed'];
      const Control = pressed == null ? Button : ToggleButton;
      const metadata = Object.fromEntries(
        Object.entries(props).filter(
          ([name]) => name === 'role' || name === 'title' || name.startsWith('aria-'),
        ),
      );
      return (
        <Control
          {...props}
          {...(pressed == null ? {} : { isSelected: pressed === true || pressed === 'true' })}
          className={className}
          isDisabled={disabled}
          ref={ref}
          data-review-button=""
          render={(dom) => <button {...dom} {...metadata} />}
        />
      );
    });

// Some groups contain a tree or a nested component with its own keyboard
// model. Only lift direct choices into a single RadioGroup.
export const radioGroup = function Options({ children, role, onKeyDown, ...props }) {
      const items = Children.toArray(children);
      const fields = items.flatMap((item) => {
        if (item.type !== 'label') return [];
        const children = Children.toArray(item.props.children);
        const input = children.find((c) => c.props?.type === 'radio');
        return input ? [{ item, children, input }] : [];
      });
      if (fields.length) {
        const selected = fields.findIndex((f) => f.input.props.checked);
        return (
          <RadioGroup
            {...props}
            aria-label={props['aria-label'] || fields[0].input.props.name}
            name={fields[0].input.props.name}
            value={String(selected)}
            onChange={(i) => {
              const target = { checked: true, value: fields[i].input.props.value };
              fields[i].input.props.onChange?.({ target, currentTarget: target });
            }}
          >
            {items.filter((item) => item.type !== 'label')}
            {fields.map(({ item, input, children }, i) => (
              <Radio
                {...item.props}
                key={item.key ?? i}
                value={String(i)}
                isDisabled={input.props.disabled}
                aria-label={input.props['aria-label']}
              >
                {children.map((c) =>
                  c === input ? (
                    input.props.className?.includes('sr-only') ? null : (
                      <span key="mark" aria-hidden className="review-radio-mark" />
                    )
                  ) : (
                    c
                  ),
                )}
              </Radio>
            ))}
          </RadioGroup>
        );
      }
      if (!items.every((item) => item.props?.role === 'radio')) {
        return (
          <Group {...props} role={role} onKeyDown={onKeyDown}>
            {children}
          </Group>
        );
      }
      const selected = items.findIndex((item) => item.props['aria-checked']);
      return (
        <RadioGroup {...props} value={String(selected)} onChange={(i) => items[i].props.onClick()}>
          {items.map(({ props: item, key }, i) => (
            <Radio
              key={key ?? i}
              value={String(i)}
              isDisabled={item.disabled}
              className={item.className}
              title={item.title}
              aria-label={item['aria-label']}
              {...Object.fromEntries(Object.entries(item).filter(([name]) => name.startsWith('data-')))}
            >
              {item.children}
            </Radio>
          ))}
        </RadioGroup>
      );
    };

export const details = function Details({ children, ...props }) {
      const [summary, ...body] = Children.toArray(children);
      return (
        <Disclosure {...props}>
          <Button slot="trigger" className={'review-summary ' + (summary.props.className || '')}>
            <ChevronRight size={14} aria-hidden />
            {summary.props.children}
          </Button>
          <DisclosurePanel>{body}</DisclosurePanel>
        </Disclosure>
      );
    };

function flattenOptions(children) {
  return Children.toArray(children).flatMap((option) => {
    if (option.type === 'option') return [option];
    return flattenOptions(option.props?.children);
  });
}

// Existing single-choice fields consume event.target.value. React Aria
// supplies a key instead; keep string conversion identical to an HTML select.
export const select = function ReviewSelect({
      value,
      defaultValue,
      onChange,
      children,
      disabled,
      className,
      name,
      title,
      'aria-label': label,
      'aria-labelledby': labelledBy,
      ...rest
    }) {
      const options = flattenOptions(children);
      const choices = options.map(({ props }) => ({
        key: String(props.value ?? props.children),
        ...props,
      }));
      const key = value == null ? undefined : String(value);
      const current = choices.find((o) => o.key === key) || choices[0];
      return (
        <Select
          aria-label={
            label ||
            title ||
            (labelledBy ? undefined : String(current?.children || name || t('common.options')))
          }
          aria-labelledby={labelledBy}
          selectedKey={key}
          isDisabled={disabled}
          name={name}
          defaultSelectedKey={
            key === undefined ? String(defaultValue ?? current?.key ?? '') : undefined
          }
          className="review-field"
          onSelectionChange={(next) => {
            const target = { name, value: next };
            onChange?.({ target, currentTarget: target });
          }}
        >
          <Button {...rest} title={title} className={className || 'review-field-button'}>
            <SelectValue />
            <ChevronDown size={14} />
          </Button>
          <Popover className="review-popover">
            <ListBox>
              {choices.map((o) => (
                <ListBoxItem
                  id={o.key}
                  key={o.key}
                  isDisabled={o.disabled}
                  textValue={String(o.children ?? '')}
                >
                  {o.children}
                </ListBoxItem>
              ))}
            </ListBox>
          </Popover>
        </Select>
      );
    };

// A label's `htmlFor` reaches these as it does the native fields they stand for (SettingRow).
for (const field of [input, select, textarea]) field.labelable = true;

export { actionMenu } from './panels';
export { segments } from './sharedControls';

export const checkLabel = CheckLabel;

export const tableRow = Row;
export const td = Cell;
export const tbody = TableBody;
export const table = function ReviewTable({ children, ...props }) {
      const [head, body] = Children.toArray(children);
      const headers = Children.toArray(head.props.children.props.children);
      return (
        <Table
          {...props}
          aria-label={
            props['aria-label'] ||
            headers
              .map((h) => h.props.children)
              .filter((s) => typeof s === 'string')
              .join(', ')
          }
        >
          <TableHeader className={head.props.className}>
            {headers.map((h, i) => (
              <Column {...h.props} key={i} isRowHeader={i === 0} />
            ))}
          </TableHeader>
          {body}
        </Table>
      );
    };
export { FolderStrip as folderStrip } from './FolderStrip';
export { Notice as notice } from './Notice';
